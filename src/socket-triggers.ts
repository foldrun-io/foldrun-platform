import { withDeliveryFence } from "../../foldrun-core/src/flow-rename-state.ts";
import { callbackIdentity } from "../../foldrun-core/src/flow-identity.ts";
// `trigger: websocket` (FOL-686): the connections the platform holds open,
// one per deployed flow, and the runs their messages start.
//
// Who holds them: the process that holds the scheduler's lease, from its
// tick (scheduler.ts) — the same process that polls `trigger: watch` pages.
// Each connection also takes a lease of its own (`socket-trigger:<flow>`),
// renewed every tick: a pod that took over the scheduler opens a flow's
// connection only once the pod before has let go of it (at its next tick,
// when it finds the scheduler is not its own, or when its lease runs out),
// so one copy holds a flow's connection, never two.
//
// What it opens: a WebSocket with the WebSocket tool's own client
// (core websocket-client.ts, FOL-681) over the platform's SSRF-guarded
// connection (ws-connect.ts), or, for `protocol: sse`, an event stream read
// through fetchPublic, resumed with Last-Event-ID. `${SECRET}` in headers:,
// query: and send: is filled here from the vault — a secret bound to sites
// only for a url: on one of them (the vault's sites are a ceiling), and only
// over wss:// or https:// — and every value is masked out of what the page
// shows.
//
// What a message does: what a webhook delivery does — `filter:`,
// idempotency:, throttle:, debounce:, disable_after: (admitTrigger), then
// `overlap:` and a run with the message as its body. Bounded per connection
// (SOCKET_TRIGGER_LIMITS): a message's size, starts and messages a minute.
//
// What it costs: a held connection is an always-on worker, priced per
// connection-hour by the operator (billing().socketHourPrice, the console's
// pricing.trigger_socket_hour). Unset on a platform that bills: not for
// sale, nothing is opened, and the flow's page says so. Open time is put on
// the ledger in slices (billing().socketSession), the runs as any run.

import { cloudPayerMark } from "./wallet-only.ts";
import { sayToTeamOrAsIs } from "./brand-words.ts";
import { flowStartHooks } from "../../foldrun-core/src/start-hooks.ts";
import { auditStartRefused, startError, startVerdict } from "./start-check.ts";
import crypto from "node:crypto";
import { deliveryRevision } from "../../foldrun-core/src/delivery-revision.ts";
import fs from "node:fs";
import path from "node:path";
import { openWebSocket, type WsConnection, type CloseInfo } from "../../foldrun-core/src/websocket-client.ts";
import { SOCKET_TRIGGER_LIMITS, socketTriggerProblems, shownSocketUrl, type SocketTriggerSpec } from "../../foldrun-core/src/socket-trigger.ts";
import { installKey } from "../../foldrun-core/src/webhook.ts";
import { arrivalNow } from "../../foldrun-core/src/arrival.ts";
import { secretWithSites, vaultReadable, materializeSecrets, isRecipeValue, isTokenExchangeValue, credentialIdentity } from "../../foldrun-core/src/secrets.ts";
import { siteCovers } from "../../foldrun-core/src/network.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { flowHasLiveRun, listFlows, type FlowInfo } from "../../foldrun-core/src/store.ts";
import { recordTriggerEvent, refusalCode, failedOutcome } from "../../foldrun-core/src/trigger-log.ts";
import { webhookFilterPayload } from "../../foldrun-core/src/trigger-filter.ts";
import { withTask, deliveryKey } from "../../foldrun-core/src/triggers.ts";
import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { billing } from "./billing.ts";
import { cache, cacheEnabled, releaseLease, renewLease, takeLease } from "./cache.ts";
import { connectPublic } from "./ws-connect.ts";
import { fetchPublic } from "./ssrf.ts";

// ------------------------------------------------------------------ state

/** What the flow's page, the Triggers page and `foldrun triggers` show. */
export interface SocketState {
  flow: string;
  protocol: "websocket" | "sse";
  /** scheme, host and path only: never the query, never a credential. */
  url: string;
  /** connecting · connected · reconnecting (nextTryAt) · refused (why) · closed */
  state: "connecting" | "connected" | "reconnecting" | "refused" | "closed";
  /** For refused: not-priced | no-funds | config | secret | held-elsewhere | suspended | limit. */
  reason?: string;
  /** When it entered this state. */
  since: string;
  /** reconnecting: the next try. */
  nextTryAt?: string;
  /** The last thing that went wrong, masked and cut short. */
  lastError?: string;
  lastErrorAt?: string;
  /** Messages received and runs started on the current connection. */
  messages?: number;
  started?: number;
  /** The last event id an SSE stream gave (resumed with Last-Event-ID). */
  lastEventId?: string;
  /** When the holder last wrote this: a state not refreshed for a while is
   *  from a holder that stopped. */
  updatedAt: string;
}

/** A state older than this was written by a holder that stopped. */
export const SOCKET_STATE_STALE_MS = 3 * 60_000;
const STATE_KEY = (tenant: string) => `socket-trigger:state:${tenant}`;
const stateField = (workspace: string, flow: string) => `${workspace}\t${flow}`;
const stateFile = (tenant: string) => path.join(dataRoot(), "socket-triggers", `${encodeURIComponent(tenant)}.json`);

/** A holder's write to a shared hash, only while the flow's lease is still
 *  this process's: the compare and the write one script, so a holder whose
 *  lease lapsed (and was taken) never writes over its successor (FOL-686, r6). */
const FENCED_HSET = `if redis.call("get", KEYS[2]) ~= ARGV[1] then return 0 end
if ARGV[3] == "" then redis.call("hdel", KEYS[1], ARGV[2]) else redis.call("hset", KEYS[1], ARGV[2], ARGV[3]); redis.call("pexpire", KEYS[1], ARGV[4]) end
return 1`;
const leaseKeyOf = (tenant: string, workspace: string, flow: string) => `lease:socket-trigger:${tenant}/${workspace}/${flow}`;
/** Without Redis there is one holder: the process with the scheduler's file
 *  lease, read fresh. */
async function fileLeaseHeld(): Promise<boolean> {
  const until = (await import("./scheduler.ts")).schedulerFileLeaseUntil();
  return typeof until === "number" && until > Date.now();
}

async function writeState(tenant: string, workspace: string, flow: string, s: SocketState | null, fenced = false): Promise<void> {
  const field = stateField(workspace, flow);
  const c = cacheEnabled() ? cache() : null;
  if (c) {
    try {
      if (fenced) {
        await c.eval(FENCED_HSET, 2, STATE_KEY(tenant), leaseKeyOf(tenant, workspace, flow), OWNER, field, s ? JSON.stringify(s) : "", String(24 * 3600_000));
        // A held stream's cursor lives as long as it is held, however quiet
        // the stream: the holder's state writes keep it (Codex r13).
        if (s) await c.pexpire(CURSOR_KEY(tenant), 7 * 24 * 3600_000).catch(() => 0);
      } else if (s) {
        await c.hset(STATE_KEY(tenant), field, JSON.stringify(s));
        await c.pexpire(STATE_KEY(tenant), 24 * 3600_000);
      } else await c.hdel(STATE_KEY(tenant), field);
      return;
    } catch {
      // Redis away: the page shows nothing for a while; the connection is unaffected
      return;
    }
  }
  if (fenced && !(await fileLeaseHeld())) return;
  try {
    const file = stateFile(tenant);
    let all: Record<string, SocketState> = {};
    try {
      all = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // none yet
    }
    if (s) all[field] = s;
    else delete all[field];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all));
    fs.renameSync(tmp, file);
  } catch {
    // diagnostics, best effort
  }
}

const CURSOR_KEY = (tenant: string) => `socket-trigger:cursor:${tenant}`;
/** Without Redis, one folder per flow, one file per lease owner, named by
 *  when that owner took the scheduler's lease: the newest owner's file is the
 *  cursor. A holder that stalled and was replaced still writes only its own,
 *  older file, so it can never put back an earlier cursor over its
 *  successor's (FOL-686, Codex r8). */
const cursorDir = (tenant: string, workspace: string, flow: string) =>
  path.join(dataRoot(), "socket-triggers", "cursors", encodeURIComponent(tenant), crypto.createHash("sha256").update(stateField(workspace, callbackIdentity(tenant, workspace, flow))).digest("hex").slice(0, 32));
const EPOCH_FILE = /^(\d{16})\.json$/;
const epochName = (epoch: number) => `${String(Math.max(0, Math.floor(epoch))).padStart(16, "0")}.json`;

/** Where an event stream got to. `v: 2`: written since a stream's identity
 *  includes its headers (FOL-729); a cursor without it was stored by the
 *  version before, under the address and query alone. */
export interface StreamCursor {
  stream: string;
  id: string;
  v?: 2;
  /** Who the stream was opened as when the cursor was written (the
   *  credentials' identity): a stream opened as someone else starts afresh,
   *  its event ids may be another account's (In/Out S3). */
  who?: string;
}




async function readCursor(tenant: string, workspace: string, flow: string): Promise<StreamCursor | null> {
  try {
    const c = cacheEnabled() ? cache() : null;
    let v: unknown;
    if (c) {
      const raw = await c.hget(CURSOR_KEY(tenant), stateField(workspace, callbackIdentity(tenant, workspace, flow)));
      v = typeof raw === "string" && raw !== "" ? JSON.parse(raw) : null;
    } else {
      const dir = cursorDir(tenant, workspace, flow);
      const newest = fs.readdirSync(dir).filter((f) => EPOCH_FILE.test(f)).sort().pop();
      v = newest ? JSON.parse(fs.readFileSync(path.join(dir, newest), "utf8")) : null;
    }
    const o = v as { stream?: unknown; id?: unknown; v?: unknown; who?: unknown } | null;
    if (o === null) return null; // removed on purpose (written null), or none yet
    if (typeof o.stream === "string" && typeof o.id === "string") return { stream: o.stream, id: o.id, ...(o.v === 2 ? { v: 2 as const } : {}), ...(typeof o.who === "string" ? { who: o.who } : {}) };
    throw new Error("the stored cursor is not one this platform wrote");
  } catch (err) {
    // No cursor yet (no folder) is a first connection; a store that did not
    // answer, or a cursor it cannot read, is not: the caller waits for the
    // next tick rather than opening at the stream's live edge and skipping
    // what came during a handover (Codex r12, r13). Written whole (a rename,
    // or one hash field), a cursor is never torn.
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/** Only the flow's holder moves its cursor: fenced on the lease in the store. */
async function writeCursor(tenant: string, workspace: string, flow: string, cur: StreamCursor | null): Promise<void> {
  const field = stateField(workspace, callbackIdentity(tenant, workspace, flow));
  try {
    const c = cacheEnabled() ? cache() : null;
    if (c) {
      await c.eval(FENCED_HSET, 2, CURSOR_KEY(tenant), leaseKeyOf(tenant, workspace, flow), OWNER, field, cur ? JSON.stringify(cur) : "", String(7 * 24 * 3600_000));
      return;
    }
    const epoch = (await import("./scheduler.ts")).schedulerFileLeaseEpoch();
    if (epoch === null) return;
    const dir = cursorDir(tenant, workspace, flow);
    fs.mkdirSync(dir, { recursive: true });
    const mine = epochName(epoch);
    const file = path.join(dir, mine);
    // A removal is written too (null), so an older owner's file never shows again.
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cur));
    fs.renameSync(tmp, file);
    // Older owners' files only: a newer one is never touched.
    for (const f of fs.readdirSync(dir)) if (EPOCH_FILE.test(f) && f < mine) fs.rmSync(path.join(dir, f), { force: true });
  } catch (err) {
    // Thrown: the holder asks again (Held.checkpoint), so the stored cursor
    // never stays behind an event already handled (Codex r14).
    opsLog("warn", "socket_trigger.cursor_write_failed", { tenant, workspace, flow, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

/** Each `trigger: websocket` flow's connection in a project, as its holder
 *  last wrote it. A state the holder has not refreshed within
 *  SOCKET_STATE_STALE_MS is shown as `stale: true`. */
export async function readSocketStates(tenant: string, workspace: string, now = Date.now()): Promise<(SocketState & { stale?: true })[]> {
  let raw: Record<string, string | SocketState> = {};
  const c = cacheEnabled() ? cache() : null;
  if (c) {
    try {
      raw = await c.hgetall(STATE_KEY(tenant));
    } catch {
      return [];
    }
  } else {
    try {
      raw = JSON.parse(fs.readFileSync(stateFile(tenant), "utf8"));
    } catch {
      return [];
    }
  }
  // Only flows that still ask for a connection: a state left behind (a flow
  // refused, then removed, before any holder cleaned it up) is not shown.
  let live: Set<string> | null = null;
  try {
    live = new Set(listFlows(tenant, workspace).filter((f) => f.trigger === "websocket" && f.steps.length > 0 && f.socket).map((f) => f.name));
  } catch {
    live = null;
  }
  const out: (SocketState & { stale?: true })[] = [];
  for (const [field, v] of Object.entries(raw)) {
    if (!field.startsWith(`${workspace}\t`)) continue;
    if (live && !live.has(field.slice(workspace.length + 1))) continue;
    let s: SocketState;
    try {
      s = typeof v === "string" ? JSON.parse(v) : v;
    } catch {
      continue;
    }
    const stale = now - new Date(s.updatedAt).getTime() > SOCKET_STATE_STALE_MS;
    out.push(stale ? { ...s, stale: true } : s);
  }
  return out.sort((a, b) => a.flow.localeCompare(b.flow));
}

// -------------------------------------------------------------- the seams

/** A message as it arrived: text, or bytes. */
export interface SocketMessage {
  text: string;
  /** An SSE event's id, when it had one. */
  id?: string;
  /** An SSE event's type, when it had one. */
  event?: string;
  /** From an event stream: filter: sees {event, id, data}. */
  sse?: boolean;
  /** From an event stream: which stream (its URL and query), so an event id
   *  is a delivery key only within the stream that numbered it. */
  stream?: string;
}

/** One open connection, whatever its protocol. */
interface Opened {
  close(): void;
  /** Start reading, once the holder has it as its connection. */
  begin?(): void;
  /** Gone at once, no closing handshake: before the lease is handed on. */
  destroy?(): void;
}

/** What the holder needs from the world — real by default, replaced by tests. */
export interface SocketDeps {
  /** USD per connection-hour; null: not for sale; undefined: an install that
   *  bills nothing (held free). */
  price(): number | null | undefined;
  /** Why a suspended account holds none (the operator's lever), or null. */
  halted(tenant: string): Promise<string | null>;
  /** Why this account may not hold one now (out of funds), or null. `ask`:
   *  what the connection may cost until it is next asked about (FOL-784) —
   *  held from top-ups once plan credit pays Claude only. */
  funds(tenant: string, ask?: { workspace: string; key: string; usd: number; /** The rule the work it holds for is under (its slices'); absent: the rule now. */ claudeOnly?: boolean }): Promise<string | null>;
  /** The connection stopped: its funded interval is let go (FOL-784). */
  release(tenant: string, key: string): Promise<void>;
  /** The payer rule a slice beginning now is under (FOL-784): true, plan
   *  credit pays Claude only, the slice is the top-ups'; undefined: an
   *  install with no such rule. */
  /** The payer rule for this team now: the switch, or the cloud's (S8). */
  claudeOnly(tenant: string): boolean | undefined;
  /** One slice of open time on the ledger. */
  meter(tenant: string, s: { workspace: string; flow: string; protocol: "websocket" | "sse"; id: string; from: string; secs: number; perHour?: number; claudeOnly?: boolean }): Promise<void>;
  /** The flow's own lease: false, or held — true (for leaseMs from the ask)
   *  or the time it runs out, when that is known (a file lease). */
  takeLease(key: string): Promise<boolean | number>;
  /** Extend it only if still ours — never take it back once let go. */
  renewLease(key: string): Promise<boolean | number>;
  releaseLease(key: string): Promise<void>;
  /** A message became (or did not become) a run. */
  deliver(tenant: string, workspace: string, flow: FlowInfo, msg: SocketMessage, conn: string, stillHeld?: () => boolean, print?: string, at?: number): Promise<"started" | "dropped" | "lost">;
  /** The socket to the url's host: SSRF-guarded on the platform. */
  connect(url: string, opts: { timeoutMs: number; bound: boolean }): Promise<import("node:net").Socket>;
  /** fetch for an event stream: SSRF-guarded on the platform. */
  fetch: (url: string, init: RequestInit, opts: { bound: boolean }) => Promise<Response>;
  /** Persist the state the pages read. */
  /** fenced: a holder's write, made only while its lease is still its own. */
  writeState(tenant: string, workspace: string, flow: string, s: SocketState | null, fenced?: boolean): Promise<void>;
  /** An event stream's resume point, kept apart from the state the pages
   *  show, so a new holder (a handover, a rotation) resumes where the last
   *  one stopped — for the same stream only. */
  readCursor(tenant: string, workspace: string, flow: string): Promise<StreamCursor | null>;
  writeCursor(tenant: string, workspace: string, flow: string, c: StreamCursor | null): Promise<void>;
  /** How long a flow's lease lasts; it is renewed every third of that, on a
   *  timer of its own (not the scheduler's tick, which can run long). */
  leaseMs: number;
  /** Timings, shortened by tests. */
  limits: typeof SOCKET_TRIGGER_LIMITS;
  /** How often an open connection's time is put on the ledger. */
  meterSliceMs: number;
}

/** The most connections one account holds at once, across its projects: past
 *  it a flow is refused (reason `limit`), so an account cannot fan out into
 *  every socket this process can open. Those already held keep their place. */
export const MAX_HELD_PER_ACCOUNT = 20;

export const OWNER = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const LEASE_MS = 90_000;

const realDeps: SocketDeps = {
  halted: async (tenant) => {
    try {
      const h = await (await import("./admin.ts")).accountHalt(tenant);
      return h?.kind === "suspended" ? h.message : null;
    } catch {
      return null; // unreadable: the funds and delivery checks still stand
    }
  },
  price: () => {
    const b = billing();
    if (!b.socketHourPrice) return undefined;
    const p = b.socketHourPrice();
    return typeof p === "number" && Number.isFinite(p) && p >= 0 ? p : null;
  },
  funds: async (tenant, ask) => {
    try {
      // A socket's open time is compute: paid from top-ups once plan credit
      // pays Claude only (billing().planClaudeOnly). Its next interval is
      // HELD there before it is opened or kept (FOL-784: reservations.ts
      // holdInterval), so other work sees it and the slice cannot settle
      // past the top-ups; refused, the connection closes.
      // By the rule the work it holds for is under: a slice begun while the
      // switch was on still owes the top-ups after it goes off (Codex review).
      const rule = ask?.claudeOnly ?? (billing().planClaudeOnly?.() === true || cloudPayerMark(tenant).topUpsOnly === true);
      if (rule) {
        if (ask) {
          const { holdInterval } = await import("./reservations.ts");
          const no = await holdInterval(tenant, ask.workspace, ask.key, ask.usd);
          return no ? await sayToTeamOrAsIs(no.message, tenant) : null;
        }
        await billing().assertFunds(tenant, { heldUsd: 0, inFlight: 0, expectedUsd: 0, balance: await billing().balanceUsd(tenant), compute: true, claudeOnly: true });
        return null;
      }
      // Off: the older call, unchanged (no balance read; Codex review); a
      // hold left from while it was on goes.
      if (ask) await (await import("./reservations.ts")).releaseInterval(tenant, ask.key).catch(() => {});
      await billing().assertFunds(tenant);
      return null;
    } catch (err) {
      // Kept as the connection's last error, which its page shows.
      return await sayToTeamOrAsIs(err instanceof Error ? err.message : String(err), tenant);
    }
  },
  release: async (tenant, key) => (await import("./reservations.ts")).releaseInterval(tenant, key),
  // The cloud pays from credits (owner, 16 Dec 2026; S8): a connection of a
  // cloud payer is the top-ups' whatever the switch says (Codex).
  claudeOnly: (tenant) => (billing().claudeOnlyAt ? billing().planClaudeOnly?.() === true || cloudPayerMark(tenant).topUpsOnly === true : undefined),
  meter: async (tenant, s) => {
    const entry = await billing().socketSession?.(tenant, s);
    if (entry) await billing().afterCharge(tenant, entry).catch(() => {});
  },
  // Without Redis there is one scheduler (its file lease), so one holder.
  // Without Redis there is one scheduler, by its file lease: a flow's lease
  // is that one, read fresh, so a scheduler that stalled and was replaced
  // lets go of its connections.
  takeLease: async (key) => (cacheEnabled() ? (await takeLease(key, OWNER, deps.leaseMs)).held : (await import("./scheduler.ts")).schedulerFileLeaseUntil() ?? false),
  renewLease: async (key) => (cacheEnabled() ? renewLease(key, OWNER, deps.leaseMs) : (await import("./scheduler.ts")).schedulerFileLeaseUntil() ?? false),
  releaseLease: async (key) => (cacheEnabled() ? releaseLease(key, OWNER) : undefined),
  deliver: (tenant, workspace, flow, msg, conn, stillHeld, print, at) => deliverSocketMessage(tenant, workspace, flow, msg, conn, stillHeld, print, at),
  connect: (url, opts) => connectPublic(url, opts),
  fetch: (url, init, opts) => fetchPublic(url, init, { maxBytes: Infinity, bound: opts.bound }),
  writeState,
  readCursor,
  writeCursor,
  leaseMs: LEASE_MS,
  limits: SOCKET_TRIGGER_LIMITS,
  meterSliceMs: 15 * 60_000,
};

/** For tests: the money check itself, whose refusal is kept as a connection's last error. */
export const socketFundsForTests = (tenant: string) => realDeps.funds(tenant);
let deps: SocketDeps = realDeps;
/** Tests: replace some of the seams; null puts the real ones back. */
export function setSocketDepsForTest(d: Partial<SocketDeps> | null): void {
  deps = d ? { ...realDeps, ...d } : realDeps;
}

// ---------------------------------------------------------------- delivery

/** How long a message that could not be handled waits before it is tried
 *  again, when there is no earlier event to reopen the stream from. */
const LOST_RETRY_MS = 5_000;

/** The tag a socket message is handed to the first step in. */
export const SOCKET_TAG = "socket_message";

/**
 * One message, as a webhook delivery is handled: overlap: skip first (as
 * the scheduler's own fires), then the gates (filter:, idempotency: — an SSE
 * event's id is its `last-event-id` —, throttle:, debounce:,
 * disable_after:), then a run whose first step is handed the message.
 */
export async function deliverSocketMessage(
  tenant: string,
  workspace: string,
  flow: FlowInfo,
  msg: SocketMessage,
  conn: string,
  stillHeld: () => boolean = () => true,
  /** Who the connection the message came in on was opened as: a debounced burst keeps it (In/Out S3). */
  print?: string,
  /** When the holder received it (ms): a burst's newest event is by this. */
  at?: number,
): Promise<"started" | "dropped" | "lost"> {
  const { admitTrigger, rollbackTrigger, startDelivery, TriggerRefused, unwrittenFailure } = await import("./trigger-gate.ts");
  const { admitFlowRun, AdmissionRefused } = await import("./flow-admission.ts");
  const overlapSkipped = () =>
    recordTriggerEvent(tenant, workspace, { t: new Date().toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "overlap-skipped", detail: "overlap: skip — a run of this flow is still live, so this message started nothing" });
  // An event id is numbered by its stream: the same id from another stream
  // (the flow moved to a new URL) is another event, so the key carries the
  // stream it came from (Codex cut review).
  const key = deliveryKey(flow.idempotency, (n) => (n.toLowerCase() === "last-event-id" && msg.id ? (msg.stream ? `${msg.stream}:${msg.id}` : msg.id) : null), msg.text);
  // A keyed event-stream message can be read again safely: its run is made
  // at most once under its request id. So a failure that may pass (a store
  // that did not answer, the account's waiting line full) reads it again
  // from the last handled event rather than moving past it (Codex r9). A
  // refusal with a status (no funds, a paused project) is final.
  const replayable = Boolean(key && flow.idempotency && msg.sse);
  const passing = (err: unknown) => {
    const status = (err as { status?: unknown } | null)?.status;
    // A store that did not answer (billing_unreadable is a 503) passes too (Codex r10).
    return typeof status !== "number" || status >= 500 || status === 429 || refusalCode(err) === "waiting_cap";
  };
  let gate: Awaited<ReturnType<typeof admitTrigger>>;
  let gating = false;
  try {
    // Read inside the retry boundary: a runs store that did not answer is a
    // failure that may pass, never a message moved past (Codex r10).
    if (flow.overlap === "skip" && flowHasLiveRun(tenant, workspace, flow.name)) {
      overlapSkipped();
      return "dropped";
    }
    gating = true;
    gate = await admitTrigger(tenant, workspace, flow, {
      deliveryKey: key,
      body: msg.text,
      tag: SOCKET_TAG,
      fence: stillHeld,
      // What this message passed: the flow's door settings and the stream it came from (address,
      // headers, the credentials it was opened with). A held burst is dropped at fire if they differ.
      ...(flow.debounce && print !== undefined ? { deliveryRevision: socketDeliveryRevision(flow, print) } : {}),
      ...(at !== undefined ? { arrivedAt: at } : {}),
      // A throttled flow's window starts with its run (FOL-729).
      startsThroughGate: true,
      ...(flow.filter != null ? { fields: msg.sse ? sseFilterPayload(msg) : webhookFilterPayload(msg.text) } : {}),
    });
  } catch (err) {
    opsLog("warn", "socket_trigger.gate_failed", { tenant, workspace, flow: flow.name, detail: conn, error: err instanceof Error ? err.message : String(err) });
    // A gate that failed before it wrote anything (its first reads) left
    // nothing to fold twice: an event stream reads the event again rather
    // than moving past it, keyed or not (Codex cut review).
    return replayable || (msg.sse && (!gating || unwrittenFailure(err))) ? "lost" : "dropped";
  }
  if (!gate.admit) {
    // This holder let go before writing a burst: not handled here, so the
    // next holder reads it again (FOL-686).
    if (gate.reason === "fenced") return "lost";
    return "dropped";
  }
  try {
    // Through the same admission as a manual or A2A start: overlap: skip is
    // read and the run written under one lock, so no other start races it;
    // and the holder's ownership is asked under that lock, just before the
    // run is written, so a holder that let go while it waited starts nothing.
    // In/Out S3: the run.before hooks, under admission's lock once this is a new
    // run (a keyed copy already made is answered by startDelivery first).
    // A refusal is final for the message (403); busy (503) is tried again
    // where the stream can replay it.
    const beforeCreate = async () => {
      const v = await startVerdict({ tenant, workspace, door: "stream", target: { kind: "flow", name: flow.name }, targetHooks: flowStartHooks(flow), caller: { kind: "unattributed" }, task: msg.text });
      if (!v.allow) {
        await auditStartRefused({ tenant, workspace, door: "stream", target: { kind: "flow", name: flow.name } }, v);
        throw startError(v);
      }
    };
    const start = (id?: string) => admitFlowRun({ tenant, workspace, flow, steps: withTask(flow.steps, SOCKET_TAG, msg.text), tags: ["websocket"], fence: stillHeld, beforeCreate, ...(id && gate.request ? { id, request: gate.request } : {}) });
    if (gate.request) {
      // A keyed message: at most one run under its request id, whichever
      // holder (old or new, mid-handover) gets there; a copy that finds it
      // made is a duplicate (FOL-686, Codex r8).
      const r = await startDelivery(tenant, workspace, flow, gate.request, (id) => start(id), key);
      if ("pending" in r) return msg.sse ? "lost" : "dropped";
      if (!("made" in r)) return "dropped";
    } else {
      // An unkeyed message whose run.before hooks were busy: nothing was made, and
      // a reconnect could replay earlier unkeyed messages (Codex S3 r4), so it
      // is tried again here, with backoff, while this holder keeps the
      // connection — then dropped like any other start that could not go.
      for (let attempt = 0; ; attempt++) {
        try {
          await start();
          break;
        } catch (err) {
          const busy = (err as { code?: unknown } | null)?.code === "start_hooks_busy";
          // Let go mid-retry: the next holder replays it, so it is "lost", never dropped (Codex S3 r5).
          if (busy && !stillHeld()) throw new AdmissionRefused(`${flow.name}: the stream's holder let go while its run.before hooks were busy — nothing started`, 409, "fenced");
          if (!busy || attempt >= BUSY_RETRIES) throw err;
          await new Promise((r) => setTimeout(r, Math.min(BUSY_BACKOFF_MS * 2 ** attempt, 4_000)));
        }
      }
    }
  } catch (err) {
    if (err instanceof TriggerRefused) return "dropped"; // throttled at the start: written down, nothing made
    await rollbackTrigger(tenant, workspace, flow, { deliveryKey: key, reason: err instanceof Error ? err.message : String(err), code: refusalCode(err), ...(gate.admit && gate.window ? { window: gate.window } : {}) });
    // Not handled here: the next holder (an event stream) sees it again —
    // the holder let go, or something failed that was not a refusal.
    // Only a fence is: it is asked before the run is written, so nothing
    // exists to start twice. Any other failure is final for this message,
    // as it is for a webhook delivery — replaying it could make a second
    // run beside one half-made (Codex r5).
    if ((err instanceof AdmissionRefused && err.code === "fenced") || refusalCode(err) === "fenced") return "lost";
    if (replayable && passing(err)) {
      opsLog("warn", "socket_trigger.start_failed", { tenant, workspace, flow: flow.name, detail: conn, error: err instanceof Error ? err.message : String(err) });
      return "lost";
    }
    if (err instanceof AdmissionRefused && err.code === "overlap") overlapSkipped();
    else opsLog("info", "socket_trigger.not_started", { tenant, workspace, flow: flow.name, outcome: failedOutcome(refusalCode(err)), detail: conn });
    return "dropped";
  }
  return "started";
}

/** In/Out S3: how often, and from how long a wait, an unkeyed message whose run.before hooks were busy is tried again. */
const BUSY_RETRIES = 4;
const BUSY_BACKOFF_MS = Number(process.env.FOLDRUN_SOCKET_BUSY_BACKOFF_MS) || 500;

/** What filter: sees of an SSE event: {event, id, data}, data read as JSON
 *  when it is JSON. */
export function sseFilterPayload(msg: SocketMessage): Record<string, unknown> {
  let data: unknown = msg.text;
  try {
    data = JSON.parse(msg.text);
  } catch {
    // plain text stays text
  }
  return { event: msg.event ?? "message", ...(msg.id !== undefined ? { id: msg.id } : {}), data };
}

// ---------------------------------------------------------- event streams

/** One text/event-stream event (WHATWG HTML §9.2). */
export interface SseEvent {
  data: string;
  id?: string;
  event?: string;
}

/**
 * An incremental text/event-stream reader. Bounded: an event whose data
 * passes `maxBytes` is dropped whole (`onTooLarge`), and a line past it is
 * skipped to its end, so a stream with no newline cannot fill memory.
 */
export class SseParser {
  private line = "";
  private skipping = false;
  private data: string[] = [];
  private dataBytes = 0;
  private tooLarge = false;
  private event: string | undefined;
  private id: string | undefined;
  /** The id the stream last set, carried across events (for Last-Event-ID). */
  lastEventId: string | undefined;
  /** retry: the stream asked for, in ms. */
  retryMs: number | undefined;
  private sawCr = false;
  private readonly maxBytes: number;
  private readonly onEvent: (e: SseEvent) => void;
  private readonly onTooLarge: () => void;
  private readonly onId: (id: string) => void;

  constructor(maxBytes: number, onEvent: (e: SseEvent) => void, onTooLarge: () => void = () => {}, onId: (id: string) => void = () => {}) {
    this.maxBytes = maxBytes;
    this.onEvent = onEvent;
    this.onTooLarge = onTooLarge;
    this.onId = onId;
  }

  feed(chunk: string): void {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk.charCodeAt(i);
      if (ch !== 10 && ch !== 13) continue;
      // CRLF: the LF after a CR ends nothing new.
      if (ch === 10 && this.sawCr && i === start) {
        this.sawCr = false;
        start = i + 1;
        continue;
      }
      this.append(chunk.slice(start, i));
      this.endLine();
      this.sawCr = ch === 13;
      start = i + 1;
    }
    if (start < chunk.length) {
      this.sawCr = false;
      this.append(chunk.slice(start));
    }
  }

  private append(part: string): void {
    if (this.skipping || !part) return;
    if (this.line.length + part.length > this.maxBytes + 64) {
      this.line = "";
      this.skipping = true;
      this.tooLarge = true;
      return;
    }
    this.line += part;
  }

  private endLine(): void {
    const line = this.line;
    const skipped = this.skipping;
    this.line = "";
    this.skipping = false;
    if (skipped) return;
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.dataBytes += Buffer.byteLength(value, "utf8") + 1;
      if (this.dataBytes > this.maxBytes) this.tooLarge = true;
      else this.data.push(value);
    } else if (field === "event") this.event = value;
    else if (field === "id") {
      if (!value.includes("\0")) this.id = value;
    } else if (field === "retry") {
      if (/^\d+$/.test(value)) this.retryMs = Number(value);
    }
  }

  private dispatch(): void {
    const tooLarge = this.tooLarge;
    const data = this.data.join("\n");
    const hadData = this.data.length > 0;
    const idSet = this.id !== undefined;
    if (this.id !== undefined) this.lastEventId = this.id;
    const id = this.lastEventId;
    const event = this.event;
    this.data = [];
    this.dataBytes = 0;
    this.tooLarge = false;
    this.event = undefined;
    this.id = undefined;
    if (tooLarge) return this.onTooLarge();
    if (!hadData) {
      if (idSet) this.onId(this.lastEventId!);
      return;
    }
    this.onEvent({ data, ...(id !== undefined ? { id } : {}), ...(event ? { event } : {}) });
  }
}

// ---------------------------------------------------------------- secrets

/** What a stream's credentials are as stored (no token made live): their
 *  values and one fingerprint of them, a token exchange's subject included,
 *  so another account's subject is another stream (Codex). A secret not set
 *  or not bound to the stream's host refuses. */
function storedSocketInputs(tenant: string, workspace: string, spec: SocketTriggerSpec, host: string): { stored: Record<string, string>; fingerprint: string; delivery: string; who: string; subjectValues: Record<string, { value: string; sites: string[] }> } | { refuse: string } {
  const stored: Record<string, string> = {};
  // Where each value is stored: a grant from before consent ids is told
  // apart by its record (credentialIdentity).
  const scopeOf: Record<string, string> = {};
  // Value, scope and sites from one read of one record, never paired across
  // two reads a write could land between (Codex).
  const sitesOf: Record<string, string[]> = {};
  for (const name of spec.secrets) {
    const s = secretWithSites(tenant, name, workspace);
    if (!s) return { refuse: `${name} is not set — \`foldrun secrets set ${name}\`` };
    stored[name] = s.value;
    scopeOf[name] = s.scope;
    sitesOf[name] = s.sites;
  }
  const sites = Object.fromEntries(Object.entries(sitesOf).filter(([, l]) => l.length));
  for (const [name, list] of Object.entries(sites)) {
    if (!list.some((site) => siteCovers(site, host))) return { refuse: `${name} is bound to ${list.join(", ")}, not to ${host} — the vault's sites are where a secret may go` };
  }
  const subjects: [string, string | null, string[]][] = [];
  // Each vault-only subject as read for the fingerprint: the exchange is
  // made with this same value, never a second read (Codex).
  const subjectValues: Record<string, { value: string; sites: string[] }> = {};
  for (const [name, v] of Object.entries(stored)) {
    if (!isTokenExchangeValue(v)) continue;
    let subject: unknown;
    try {
      subject = (JSON.parse(v.slice(v.indexOf("{"))) as { subject_secret?: unknown }).subject_secret;
    } catch {
      subject = null;
    }
    // The subject, and where it may be sent: a narrowed binding refuses the
    // exchange, so it is another stream (Codex).
    if (typeof subject === "string") {
      // Every subject, declared beside it or not, with its record's bindings
      // from this one read: the exchange takes these alone (Codex).
      let value = stored[subject] ?? subjectValues[subject]?.value;
      let where = [...(sitesOf[subject] ?? subjectValues[subject]?.sites ?? [])].sort();
      // (One read per subject: every exchange naming it takes that one (Codex).)
      if (value === undefined) {
        const sv = secretWithSites(tenant, subject, workspace);
        // Missing at this read: refused here, never filled in by a later read
        // the fingerprint did not see (Codex).
        if (!sv) return { refuse: `${name}: its subject ${subject} is not set — \`foldrun secrets set ${subject}\`` };
        value = sv.value;
        scopeOf[subject] = sv.scope;
        where = [...sv.sites].sort();
      }
      subjectValues[subject] = { value, sites: where };
      subjects.push([`${name}>${subject}`, value, where]);
    }
  }
  // A changed stored value (a rotation) is a changed fingerprint: the
  // connection is replaced. Live tokens refresh under it without one.
  // (Without a token exchange, the form it always had: no held connection is replaced by this change.)
  const byName = (a: readonly unknown[], b: readonly unknown[]) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0);
  subjects.sort(byName);
  // Where each may go, in one order (any site that matches allows it).
  const bound = Object.entries(sites).map(([n, list]) => [n, [...list].sort()] as const).sort(byName);
  // A changed binding is a changed connection too: a held message carries
  // who it was opened as, so the connection is opened again (Codex).
  // (Without a token exchange or a binding, the form it always had.)
  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(subjects.length || bound.length ? [Object.entries(stored).sort(), subjects, bound] : Object.entries(stored).sort()))
    .digest("hex");
  // Who the stream is opened as, for a held message (In/Out S3): each
  // credential by identity (a provider's refresh-token rotation is the same
  // one), each exchange's subject and its binding, the sites each may go to.
  // Keyed with the install's key: it is stored with a stream's cursor, and
  // a plain hash of a weak credential could be tested offline (Codex).
  // `who`: the account the stream is opened as (credentials by identity,
  // each exchange's subject), for its cursor and event keys; `delivery`:
  // that and where each may be sent, for a held message's door (Codex).
  const who = crypto
    .createHmac("sha256", installKey())
    .update("foldrun socket account v1\0")
    .update(JSON.stringify([Object.entries(stored).map(([n, v]) => [n, credentialIdentity(v, scopeOf[n])]).sort(byName), subjects.map(([k, v]) => [k, v === null ? null : credentialIdentity(v, scopeOf[k.slice(k.indexOf(">") + 1)])])]))
    .digest("hex");
  const delivery = crypto
    .createHmac("sha256", installKey())
    .update("foldrun socket identity v1\0")
    .update(JSON.stringify([who, subjects.map(([k, , where]) => [k, where]), bound]))
    .digest("hex");
  return { stored, fingerprint, delivery, who, subjectValues };
}

/** The secrets a spec names, made live, or why not. A secret bound to sites
 *  is filled only for a url: on one of them. */
export async function socketSecrets(tenant: string, workspace: string, spec: SocketTriggerSpec): Promise<{ values: Record<string, string>; fingerprint: string; delivery: string; who: string } | { refuse: string }> {
  if (!spec.secrets.length) return { values: {}, fingerprint: "", delivery: "", who: "" };
  let host: string;
  try {
    host = new URL(spec.url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return { refuse: "url: is not an address" };
  }
  const inputs = storedSocketInputs(tenant, workspace, spec, host);
  if ("refuse" in inputs) return inputs;
  const { stored, fingerprint, delivery, who, subjectValues } = inputs;
  let live: Record<string, string>;
  try {
    // The subjects as read above: looked up by their exchange only, never
    // read again nor made live on their own (Codex).
    live = await materializeSecrets(stored, { tenant, workspace, subjects: subjectValues });
  } catch (err) {
    // A token refresh's own error text can carry what it was sent: only its
    // class goes on the page and in the log.
    return { refuse: `${spec.secrets.join(", ")}: could not be made live (${err instanceof Error ? err.name : "error"}) — check the secret in the vault` };
  }
  for (const [name, v] of Object.entries(live)) {
    // Too short to tell apart in what the far end sends back, so it could
    // not be kept out of a run or the log.
    if (v.length < 4) return { refuse: `${name} is shorter than 4 characters — too short for a socket trigger to keep out of its messages` };
    if (isRecipeValue(v)) return { refuse: `${name} is a file, SSH, API or certificate secret — a socket trigger fills a value or a token only` };
  }
  return { values: live, fingerprint, delivery, who };
}

/** `${NAME}` filled from `values`. */
function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (m, n: string) => (n in values ? values[n]! : m));
}

/** Every secret value (and its URL encoding) out of a text the page shows,
 *  longest first, one pass. */
export function masker(values: Record<string, string>): ((t: string) => string) & { none?: true } {
  const pairs: [string, string][] = [];
  for (const [n, v] of Object.entries(values)) {
    if (v.length < 4) continue;
    pairs.push([v, `[${n}]`]);
    const enc = encodeURIComponent(v);
    if (enc !== v) pairs.push([enc, `[${n}]`]);
    // As it reads inside a JSON string, so a parsed message cannot rebuild it.
    const json = JSON.stringify(v).slice(1, -1);
    if (json !== v) pairs.push([json, `[${n}]`]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  if (!pairs.length) return Object.assign((t: string) => t, { none: true as const });
  return (t: string) => {
    if (!pairs.length) return t;
    const esc = pairs.map(([v]) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(esc.join("|"), "g");
    const map = new Map(pairs);
    return t.replace(re, (m) => map.get(m) ?? "[secret]");
  };
}

/** The same, over bytes read as latin1: each secret as its UTF-8 bytes. */
export function byteMasker(values: Record<string, string>): (t: string) => string {
  const asBytes: Record<string, string> = {};
  for (const [n, v] of Object.entries(values)) asBytes[n] = Buffer.from(v, "utf8").toString("latin1");
  return masker(asBytes);
}

/** A JSON message masked as it will be read: every string (key or value)
 *  after parsing, whatever escapes spelled it. Re-written only if a secret
 *  was in it; otherwise the text as it came. */
export function maskJson(text: string, mask: ((t: string) => string) & { none?: true }): string {
  if (mask.none) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  // Iterative, so a deeply nested message cannot exhaust the stack.
  let changed = false;
  const m = (v: string) => {
    const out = mask(v);
    if (out !== v) changed = true;
    return out;
  };
  const root: { v: unknown } = { v: parsed };
  const stack: [Record<string, unknown> | unknown[], string | number][] = [[root as unknown as Record<string, unknown>, "v"]];
  while (stack.length) {
    const [box, at] = stack.pop()!;
    const v = (box as Record<string | number, unknown>)[at];
    if (typeof v === "string") (box as Record<string | number, unknown>)[at] = m(v);
    else if (Array.isArray(v)) for (let i = 0; i < v.length; i++) stack.push([v, i]);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) {
        const mk = m(k);
        if (mk !== k) {
          o[mk] = o[k];
          delete o[k];
        }
        stack.push([o, mk]);
      }
    }
  }
  return changed ? jsonText(root.v) : text;
}

/** JSON.stringify for a parsed JSON value, without recursion: Node 22's
 *  JSON.stringify recurses and threw "Maximum call stack size exceeded" on a
 *  message 20,000 arrays deep (Linux CI, FOL-686); a message from an outside
 *  socket must never crash masking. Same text as JSON.stringify gives for
 *  what JSON.parse returns (same key order, same number and string forms). */
export function jsonText(value: unknown): string {
  type Frame = { a: unknown[]; i: number } | { o: Record<string, unknown>; keys: string[]; i: number };
  const out: string[] = [];
  const stack: Frame[] = [];
  const put = (v: unknown) => {
    if (v === null || typeof v !== "object") out.push(JSON.stringify(v) ?? "null");
    else if (Array.isArray(v)) {
      out.push("[");
      stack.push({ a: v, i: 0 });
    } else {
      out.push("{");
      stack.push({ o: v as Record<string, unknown>, keys: Object.keys(v), i: 0 });
    }
  };
  put(value);
  while (stack.length) {
    const f = stack[stack.length - 1]!;
    if ("a" in f) {
      if (f.i >= f.a.length) {
        out.push("]");
        stack.pop();
        continue;
      }
      if (f.i > 0) out.push(",");
      put(f.a[f.i++]);
    } else {
      if (f.i >= f.keys.length) {
        out.push("}");
        stack.pop();
        continue;
      }
      if (f.i > 0) out.push(",");
      const k = f.keys[f.i++]!;
      out.push(JSON.stringify(k), ":");
      put(f.o[k]);
    }
  }
  return out.join("");
}

/** The url: with query: added, each value filled, then encoded once. */
export function addressOf(spec: Pick<SocketTriggerSpec, "url" | "query">, values: Record<string, string>): string {
  const u = new URL(spec.url);
  const extra = Object.entries(spec.query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(fill(v, values))}`).join("&");
  const search = u.search ? (extra ? `${u.search}&${extra}` : u.search) : extra ? `?${extra}` : "";
  return `${u.protocol}//${u.host}${u.pathname}${search}`;
}

// -------------------------------------------------------------- the holder

const LEASE_PREFIX = "socket-trigger:";
/** When a lease answer runs out: a file lease says; a Redis one is leaseMs
 *  from when it was asked. */
const leaseDeadline = (r: boolean | number, asked: number): number | null => (r === false ? null : typeof r === "number" ? Math.min(r, asked + deps.leaseMs) : asked + deps.leaseMs);
const keyOfFlow = (tenant: string, workspace: string, flow: string) => `${tenant}/${workspace}/${flow}`;

/** What one held connection is, to compare with what the flow file says now. */
/** The door fingerprint of a message from a stream, by who the connection it came in on was opened as. */
export function socketDeliveryRevision(flow: FlowInfo, credentials: string): string {
  return deliveryRevision(flow, [], [], { socket: credentials });
}

/** What a message to `flow` would be checked against now: the stream it
 *  would come in on, with the credentials as stored now. */
export async function socketRevisionNow(tenant: string, workspace: string, flow: FlowInfo): Promise<string> {
  if (!flow.socket) return "no-stream";
  // Stored inputs only: a token is never refreshed for a comparison, so a
  // provider that is down for a while reads as nothing changed (Codex).
  let host = "";
  try {
    host = new URL(flow.socket.url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return "refused:url";
  }
  // A vault that fails to answer is a passing fault (asked again), never a credential removed (Codex).
  if (flow.socket.secrets.length && (!vaultReadable(tenant) || !vaultReadable(tenant, workspace))) throw new Error("the vault could not be read");
  const inputs = flow.socket.secrets.length ? storedSocketInputs(tenant, workspace, flow.socket, host) : { delivery: "" };
  if ("refuse" in inputs) return `refused:${inputs.refuse}`;
  // The stream itself is in the flow's settings, compared in one order; its
  // credentials by who they open it as.
  return socketDeliveryRevision(flow, inputs.delivery);
}

function specPrint(spec: SocketTriggerSpec, secretsPrint: string): string {
  return crypto.createHash("sha256").update(JSON.stringify([spec, secretsPrint])).digest("hex");
}

/** Which stream an SSE cursor belongs to: the address, its query and its
 *  headers as written (secrets as their names), so a rotated secret keeps
 *  the cursor and a new destination drops it. A header can pick the stream
 *  (an account, a channel), so a changed one is another stream (FOL-729);
 *  header names are compared without case or order. A flow with no headers
 *  keeps the identity it had, so its stored cursor still matches. */
function streamOf(spec: SocketTriggerSpec): string {
  const headers = Object.entries(spec.headers ?? {})
    .map(([k, v]) => [k.toLowerCase(), v] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: unknown[] = headers.length ? [spec.url, spec.query, headers] : [spec.url, spec.query];
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

/** Is a stored cursor this stream's? Its own identity; or, for a cursor the
 *  version before FOL-729 stored (no `v`), the address and query that
 *  version's identity was made of, so a flow with headers keeps its place
 *  across the upgrade (Codex r1). Rewritten under its own identity at the
 *  next checkpoint. */
function sameStream(c: StreamCursor, spec: SocketTriggerSpec): boolean {
  if (c.stream === streamOf(spec)) return true;
  return c.v === undefined && c.stream === crypto.createHash("sha256").update(JSON.stringify([spec.url, spec.query])).digest("hex").slice(0, 32);
}

/** An event id that can go back as a Last-Event-ID header: printable ASCII,
 *  bounded. Anything else is not kept, so it cannot break every reconnect. */
const resumable = (id: string | undefined): id is string => typeof id === "string" && id.length <= 1024 && /^[\x20-\x7e]*$/.test(id);

/** A stretch of open time to put on the ledger: fixed once cut, so a retry
 *  sends exactly the same slice under the same key. */
interface Slice { id: string; from: number; until: number; perHour: number | undefined; /** The payer rule it began under (FOL-784). */ claudeOnly?: boolean }

class Held {
  readonly tenant: string;
  readonly workspace: string;
  flow: FlowInfo;
  readonly spec: SocketTriggerSpec;
  readonly print: string;
  readonly key: string;
  readonly identity: string;
  private values: Record<string, string>;
  private mask: (t: string) => string;
  private opened: Opened | null = null;
  /** The attempt in progress, cancelled at once by stop(). */
  private opening: AbortController | null = null;
  private openingDone: Promise<void> | null = null;
  /** The lease was handed on: nothing this holder does is written any more. */
  private released = false;
  /** The event now in admission, for the cursor's order. */
  private active: { cursor?: string } | null = null;
  /** The last event id this holder handled: where it resumes after a failure it could not hand on. */
  private handledId: string | undefined;
  /** Cursor writes: one at a time, the newest wins. */
  private cursorWant: string | undefined;
  private cursorWriting = false;
  private stopped = false;
  private attempt = 0;
  private opens = 0;
  private timer: NodeJS.Timeout | undefined;
  private connId = "";
  private connectedAt = 0;
  private meteredFrom = 0;
  /** The console's price when the current slice began (undefined: an
   *  install that bills nothing). */
  private perHour: number | undefined;
  /** The payer rule the current slice began under (FOL-784): a slice that
   *  began before plan credit paid Claude only settles by the older rule. */
  private claudeOnly: boolean | undefined;
  /** Its own funded interval's key (FOL-784): one per holder, so a holder
   *  retired for a successor (a changed file, a lease handover) lets go of
   *  its own hold only (Codex review). */
  holdKey = "";
  /** When its interval was last held (ms), 0 for never. */
  fundedAt = 0;
  /** The price its open slice runs at. */
  get pricePerHour(): number | undefined {
    return this.perHour;
  }
  /** Rate windows outlive a reconnect: a flapping stream does not earn a
   *  fresh allowance each time it opens. */
  private window = { at: Date.now(), messages: 0, starts: 0 };
  private pending: { msg?: SocketMessage; window?: { starts: number }; cursor?: string; print?: string; at?: number }[] = [];
  /** Who the connection open now was opened as: what a message it receives came in on (In/Out S3). */
  private openDelivery: string;
  /** The account the connection open now was opened as: its cursor and event keys. */
  private openWho: string;
  /** Who it is open as now: a holder opened as another is replaced (Codex). */
  get who(): string {
    return this.openWho;
  }
  private draining: Promise<void> | null = null;
  /** Slices cut and not yet taken by the ledger, oldest first; one write at a time. */
  private slices: Slice[] = [];
  private settling: Promise<void> | null = null;
  private lastEventId: string | undefined;
  private retryMs: number | undefined;
  /** Past this the lease may be someone else's: nothing more is delivered
   *  or reopened until a renewal says it is still ours. */
  leaseUntil: number;
  state: SocketState;

  constructor(tenant: string, workspace: string, flow: FlowInfo, values: Record<string, string>, print: string, perHour: number | undefined, cursor: string | undefined, delivery = "", who = "") {
    this.identity = callbackIdentity(tenant, workspace, flow.name);
    this.openWho = who;
    this.tenant = tenant;
    this.workspace = workspace;
    this.flow = flow;
    this.spec = flow.socket!;
    this.values = values;
    this.mask = masker(values);
    this.print = print;
    this.openDelivery = delivery;
    this.perHour = perHour;
    this.lastEventId = resumable(cursor) ? cursor : undefined;
    this.handledId = this.lastEventId;
    this.key = keyOfFlow(tenant, workspace, flow.name);
    this.leaseUntil = Date.now() + deps.leaseMs;
    this.state = { flow: flow.name, protocol: this.spec.protocol, url: shownSocketUrl(this.spec), state: "connecting", since: new Date().toISOString(), updatedAt: new Date().toISOString() };
  }

  currentIdentity(): boolean {
    return callbackIdentity(this.tenant, this.workspace, this.flow.name) === this.identity;
  }

  private leaseOk(): boolean {
    return Date.now() < this.leaseUntil;
  }

  private set(patch: Partial<SocketState>, final = false): void {
    // A stopped holder writes nothing but its last word: a late callback from
    // an attempt that was cancelled must not bring back a removed flow's state.
    if (this.stopped && !final) return;
    const now = new Date().toISOString();
    const moved = patch.state && patch.state !== this.state.state;
    this.state = { ...this.state, ...patch, ...(moved ? { since: now } : {}), updatedAt: now };
    if (patch.state && patch.state !== "reconnecting") delete this.state.nextTryAt;
    void deps.writeState(this.tenant, this.workspace, this.flow.name, this.state, true).catch(() => {});
  }

  /** Written again each tick, so a page can tell a live holder from one that stopped. */
  touch(): void {
    this.set({});
  }

  start(): void {
    this.openingDone = this.open();
  }

  private failed(err: unknown): void {
    const text = this.mask(err instanceof Error ? err.message : String(err)).slice(0, 300);
    this.set({ lastError: text, lastErrorAt: new Date().toISOString() });
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    // Not sure the lease is still ours: wait a backoff and ask again — the
    // renewal either extends it or stops this holder.
    if (!this.leaseOk()) return this.retry();
    this.connId = crypto.randomBytes(6).toString("hex");
    this.set({ state: "connecting", messages: 0, started: 0 });
    const attempt = new AbortController();
    this.opening = attempt;
    try {
      // A token (OAuth) is made live again for each open after the first, so
      // a reconnect never offers one that expired.
      if (this.opens++ > 0 && this.spec.secrets.length) {
        const fresh = await socketSecrets(this.tenant, this.workspace, this.spec);
        if ("refuse" in fresh) throw new Error(fresh.refuse);
        // Another account since this holder chose its cursor: not reopened
        // here with the old one's Last-Event-ID. The changed credentials
        // replace this holder at the next reconcile, which picks its own (Codex).
        if (fresh.who !== this.openWho) throw new Error("its credentials now open it as another organization — waiting to be replaced");
        this.values = fresh.values;
        this.mask = masker(fresh.values);
        this.openDelivery = fresh.delivery;
      }
      if (attempt.signal.aborted) return;
      const opened = this.spec.protocol === "sse" ? await this.openSse(attempt) : await this.openWs(attempt);
      if (attempt.signal.aborted || this.stopped) {
        opened.close();
        return;
      }
      this.opened = opened;
      this.connected();
      opened.begin?.();
    } catch (err) {
      if (attempt.signal.aborted || this.stopped) return;
      this.failed(err);
      return this.retry();
    } finally {
      if (this.opening === attempt) this.opening = null;
    }
  }

  private connected(): void {
    if (this.stopped) return;
    this.connectedAt = Date.now();
    this.meteredFrom = this.connectedAt;
    this.claudeOnly = deps.claudeOnly(this.tenant);
    // Opened (or reopened) under the rule with no top-up hold yet — the
    // switch went on since it was last asked: asked now, not at the next
    // reconcile (Codex r4).
    if (this.claudeOnly === true && this.perHour !== undefined && this.perHour > 0 && this.holdKey && Date.now() - this.fundedAt > 1_000) {
      this.fundOnClock(this.perHour, (no) => {
        if (held.get(this.key) !== this) return;
        held.delete(this.key);
        track(this.stop(`the organization cannot pay for a held connection now: ${no}`, "refused", "no-funds"));
      });
    }
    this.set({ state: "connected" });
    opsLog("info", "socket_trigger.connected", { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name, kind: this.spec.protocol });
  }

  private async openWs(attempt: AbortController): Promise<Opened> {
    const url = addressOf(this.spec, this.values);
    const headers = Object.fromEntries(Object.entries(this.spec.headers).map(([k, v]) => [k, fill(v, this.values)]));
    const bound = this.spec.secrets.length > 0;
    const ws: WsConnection = await openWebSocket({
      url,
      headers,
      protocols: this.spec.protocols,
      timeoutMs: deps.limits.openTimeoutMs,
      maxMessageBytes: deps.limits.maxMessageBytes,
      mask: this.mask,
      socket: () => deps.connect(url, { timeoutMs: deps.limits.openTimeoutMs, bound }),
      cancelled: () => this.stopped || attempt.signal.aborted,
    });
    const shut = () => ws.destroy(1001, "trigger closed");
    if (attempt.signal.aborted) {
      shut();
      throw new Error("cancelled");
    }
    attempt.signal.addEventListener("abort", shut, { once: true });
    ws.unref();
    ws.on("message", (data: Buffer, binary: boolean) => {
      if (attempt.signal.aborted) return;
      // The client already held the wire message to maxMessageBytes; a binary
      // one is handed on as base64, which is longer, and is not cut again —
      // masked as bytes first, so an echoed secret is not in it, encoded.
      try {
        const text = binary ? Buffer.from(byteMasker(this.values)(data.toString("latin1")), "latin1").toString("base64") : data.toString("utf8");
        this.onMessage({ text, ...(binary ? { masked: true } : {}) }, data.length);
      } catch (err) {
        // One bad message is dropped; the connection and the process go on.
        this.failed(err);
      }
    });
    ws.on("close", (info: CloseInfo) => {
      if (attempt.signal.aborted && this.opened === null) return;
      this.ended(`closed ${info.code}${info.reason ? ` ${info.reason}` : ""} (${info.by})`);
    });
    for (const m of this.spec.send) {
      if (attempt.signal.aborted) {
        shut();
        throw new Error("cancelled");
      }
      try {
        await ws.send(fill(m, this.values));
      } catch (err) {
        ws.close(1011, "send failed");
        throw err;
      }
    }
    return { close: () => { attempt.abort(); ws.close(1000, "trigger closed"); }, destroy: () => { attempt.abort(); shut(); } };
  }

  private async openSse(attempt: AbortController): Promise<Opened> {
    const url = addressOf(this.spec, this.values);
    // Names without case before the defaults go in: a configured Accept is
    // replaced as accept is, never sent beside it (Codex).
    const headers: Record<string, string> = Object.fromEntries(Object.entries(this.spec.headers).map(([k, v]) => [k.toLowerCase(), fill(v, this.values)]));
    headers.accept = "text/event-stream";
    headers["cache-control"] = "no-cache";
    if (resumable(this.lastEventId) && this.lastEventId !== "") headers["last-event-id"] = this.lastEventId;
    // Its own timeout, apart from the attempt: a timeout is a failure to try
    // again, a cancelled attempt is not.
    const slow = new AbortController();
    const timer = setTimeout(() => slow.abort(new Error(`no answer within ${Math.round(deps.limits.openTimeoutMs / 1000)}s`)), deps.limits.openTimeoutMs);
    let res: Response;
    try {
      res = await deps.fetch(url, { headers, signal: AbortSignal.any([attempt.signal, slow.signal]), redirect: "error" }, { bound: this.spec.secrets.length > 0 });
    } finally {
      clearTimeout(timer);
    }
    const type = res.headers.get("content-type") ?? "";
    if (res.status !== 200 || !/^text\/event-stream\b/i.test(type)) {
      // Not read: a refusal's body may be endless, or echo what it was sent.
      void res.body?.cancel().catch(() => {});
      throw new Error(`${new URL(url).host} answered ${res.status}${type ? ` ${type.split(";")[0]}` : ""}, not an event stream`);
    }
    const parser = new SseParser(
      deps.limits.maxMessageBytes,
      (e) => this.onMessage({ text: e.data, sse: true, stream: streamOf(this.spec), ...(e.id !== undefined ? { id: e.id } : {}), ...(e.event ? { event: e.event } : {}) }, Buffer.byteLength(e.data, "utf8"), e.id),
      () => this.failed(new Error(`an event over ${deps.limits.maxMessageBytes} bytes was dropped`)),
      // An id with no data (a reset, often an empty one) moves the resume
      // point too, in order with the events before it.
      (id) => this.idOnly(id),
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const read = async () => {
      let why = "the stream ended";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || this.stopped || attempt.signal.aborted) break;
          parser.feed(decoder.decode(value, { stream: true }));
          // What this holder resumes from on its own reconnect: its waiting
          // line goes with it. What a new holder resumes from (the stored
          // cursor) moves only as each event is handled — drain().
          if (resumable(parser.lastEventId) && parser.lastEventId !== this.lastEventId) {
            this.lastEventId = parser.lastEventId;
            this.state.lastEventId = this.mask(this.lastEventId).slice(0, 200);
          }
          if (parser.retryMs !== undefined) this.retryMs = parser.retryMs;
        }
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
      if (attempt.signal.aborted && this.opened === null) return;
      this.ended(why);
    };
    return {
      close: () => {
        attempt.abort();
        void reader.cancel().catch(() => {});
      },
      begin: () => void read(),
    };
  }

  private onMessage(msg: SocketMessage & { masked?: boolean }, bytes: number, cursor?: string): void {
    if (this.stopped) return;
    const now = Date.now();
    if (now - this.window.at >= 60_000) this.window = { at: now, messages: 0, starts: 0 };
    this.window.messages++;
    this.state.messages = (this.state.messages ?? 0) + 1;
    if (this.window.messages > deps.limits.messagesPerMinute) {
      this.failed(new Error(`more than ${deps.limits.messagesPerMinute} messages in a minute — closed, and opened again after the backoff`));
      this.opened?.close();
      return;
    }
    if (bytes > deps.limits.maxMessageBytes) return; // the WebSocket client has closed it (1009)
    const throttled = (why: string) => {
      recordTriggerEvent(this.tenant, this.workspace, { t: new Date().toISOString(), flow: this.flow.name, trigger: "websocket", outcome: "throttled", detail: why });
      // Handled (dropped by a bound): a new holder need not see it again.
      if (cursor === undefined) return;
      const last = this.pending[this.pending.length - 1] ?? this.active;
      if (last) last.cursor = cursor; // once what is ahead of it is handled
      else this.checkpoint(cursor);
    };
    if (this.window.starts >= deps.limits.startsPerMinute) return throttled(`more than ${deps.limits.startsPerMinute} runs a minute from one connection — this message started nothing`);
    if (this.pending.length >= deps.limits.pendingDeliveries) return throttled(`${deps.limits.pendingDeliveries} messages already waiting to become runs — this one started nothing`);
    // A secret the far end echoes back never reaches a run, the filter's notes or the log.
    const { masked, ...plain } = msg;
    const safe: SocketMessage = {
      ...plain,
      text: masked ? plain.text : maskJson(this.mask(plain.text), this.mask),
      ...(plain.id !== undefined ? { id: this.mask(plain.id) } : {}),
      ...(plain.event !== undefined ? { event: this.mask(plain.event) } : {}),
    };
    const window = this.window;
    window.starts++;
    this.pending.push({ msg: safe, window, print: this.openDelivery, at: arrivalNow(), ...(cursor !== undefined ? { cursor } : {}) });
    this.kick();
  }

  /** An SSE id with no event: queued behind what is waiting, so the stored
   *  cursor moves in the stream's order. */
  private idOnly(id: string): void {
    if (this.stopped || !resumable(id)) return;
    this.lastEventId = id;
    if (!this.pending.length && !this.active) return this.checkpoint(id);
    // Coalesced: consecutive id-only blocks are one place in the line.
    const last = this.pending[this.pending.length - 1];
    if (last && !last.msg) last.cursor = id;
    else if (this.pending.length < deps.limits.pendingDeliveries) this.pending.push({ cursor: id });
    // Full: the reset takes effect once the last waiting event is handled.
    else if (last) last.cursor = id;
    this.kick();
  }

  private kick(): void {
    if (!this.draining) this.draining = this.drain().finally(() => (this.draining = null));
  }

  /** One message at a time per flow: overlap: skip, throttle: and debounce:
   *  are decided against the run the last one started, never raced. The
   *  stored cursor moves past an event only once it is handled — a run, a
   *  filter's no, a bound — never past one a holder that let go gave up. */
  private async drain(): Promise<void> {
    for (let next = this.pending.shift(); next; next = this.pending.shift()) {
      if (this.stopped || !this.leaseOk()) {
        // Not sure it is still ours: given up exactly as a fenced one is.
        this.pending.unshift(next);
        this.giveUp();
        break;
      }
      const message = next.msg;
      if (!message) {
        if (next.cursor !== undefined) this.checkpoint(next.cursor);
        continue;
      }
      this.active = next;
      let handled = true;
      try {
        const r = await withDeliveryFence(this.tenant, this.workspace, async () => {
          if (!this.currentIdentity()) return "lost";
          const result = await deps.deliver(this.tenant, this.workspace, this.flow, message, this.connId, () => !this.stopped && this.leaseOk(), next.print ?? this.openDelivery, next.at);
          if (result !== "lost" && next.cursor !== undefined) {
            this.checkpoint(next.cursor);
            await this.cursorFlush;
          }
          return result;
        });
        if (r === "started") this.state.started = (this.state.started ?? 0) + 1;
        else next.window!.starts--;
        if (r === "lost") handled = false;
      } catch (err) {
        // Final for this message (a gate's own failure): written down, not replayed.
        next.window!.starts--;
        opsError("socket_trigger.deliver_failed", err, { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name });
        if (next.cursor !== undefined) this.checkpoint(next.cursor);
      } finally {
        this.active = null;
      }
      if (!handled) {
        // No event handled yet on this stream: there is no id to reopen
        // from, and a stream that starts new readers at its live edge would
        // skip this one. Kept in hand and tried again shortly, while the
        // flow is still ours (Codex r13).
        if (this.spec.protocol === "sse" && !this.handledId && !this.stopped && this.leaseOk()) {
          next.window!.starts++;
          this.pending.unshift(next);
          const t = setTimeout(() => {
            if (!this.stopped) this.kick();
          }, LOST_RETRY_MS);
          t.unref?.();
          break;
        }
        this.giveUp();
        break;
      }
    }
  }

  /** Not handled: the waiting line and the one in hand are read again —
   *  each hands back its start, to its own minute, and the stream reopens
   *  from the last event handled. */
  private giveUp(): void {
    for (const e of this.pending) if (e.window) e.window.starts--;
    this.pending = [];
    if (this.spec.protocol !== "sse" || this.stopped) return;
    this.lastEventId = this.handledId;
    if (this.opened) this.opened.close();
    else if (this.opening) {
      // A reopen already asking with a later id: cancelled, and asked again from here.
      this.opening.abort();
      this.retry();
    }
  }

  /** The cursor write in progress, for a stop to wait on. */
  private cursorFlush: Promise<void> | null = null;

  private checkpoint(id: string): void {
    if (this.spec.protocol !== "sse" || !resumable(id)) return;
    this.handledId = id;
    this.cursorWant = id;
    if (this.cursorWriting) return;
    this.cursorWriting = true;
    this.cursorFlush = (async () => {
      try {
        while (this.cursorWant !== undefined) {
          const want = this.cursorWant;
          this.cursorWant = undefined;
          // Only while this holder owns the flow: a retired one never
          // writes over its successor's progress. A stopping one still
          // holds the lease and writes what it handled, or its successor
          // runs that event again (FOL-729).
          if (this.released || !this.leaseOk() || !this.currentIdentity()) break;
          try {
            await deps.writeCursor(this.tenant, this.workspace, this.flow.name, { stream: streamOf(this.spec), id: want, v: 2, who: this.openWho });
          } catch {
            // Not written: asked again shortly, unless a later id is waiting
            // already (Codex r14). A cursor left behind replays events after it.
            this.cursorWant ??= want;
            if (this.stopped) break;
            const t = setTimeout(() => {
              if (this.cursorWant !== undefined && !this.cursorWriting) this.checkpoint(this.cursorWant);
            }, LOST_RETRY_MS);
            t.unref?.();
            break;
          }
        }
      } finally {
        this.cursorWriting = false;
      }
    })();
  }

  private ended(why: string): void {
    if (!this.opened && !this.connectedAt) return;
    const wasUp = this.connectedAt ? Date.now() - this.connectedAt : 0;
    this.cut(Date.now());
    void this.settle();
    this.opened = null;
    this.connectedAt = 0;
    if (this.stopped) return;
    if (wasUp >= deps.limits.stableAfterMs) this.attempt = 0;
    this.failed(new Error(why));
    this.retry();
  }

  private retry(): void {
    if (this.stopped) return;
    // A server's retry: is honoured, never below the platform's own first wait.
    const first = Math.max(deps.limits.backoffFirstMs, this.retryMs ?? 0);
    const cap = Math.min(deps.limits.backoffMaxMs, first * 2 ** Math.min(this.attempt, 20));
    // Equal jitter: half the window fixed, half at random — every flow
    // dropped by one outage does not come back in the same second.
    const wait = Math.max(1, Math.round(cap / 2 + Math.random() * (cap / 2)));
    this.attempt++;
    clearTimeout(this.timer);
    this.set({ state: "reconnecting", nextTryAt: new Date(Date.now() + wait).toISOString() });
    this.timer = setTimeout(() => void (this.openingDone = this.open()), wait);
    this.timer.unref?.();
  }

  /** The console's price moved: the time so far is cut at the old one, and
   *  the next slice begins at the new one — whatever the ledger says. */
  async repriced(perHour: number | undefined): Promise<void> {
    if (perHour === this.perHour) return;
    this.cut(Date.now());
    this.perHour = perHour;
    await this.settle();
  }

  /** Close the open slice at `until`: fixed from here on. */
  private cut(until: number): void {
    if (!this.connectedAt || !(until > this.meteredFrom)) return;
    this.slices.push({ id: this.connId, from: this.meteredFrom, until, perHour: this.perHour, ...(this.claudeOnly !== undefined ? { claudeOnly: this.claudeOnly } : {}) });
    this.meteredFrom = until;
    // The next slice is under the rule as it is now.
    this.claudeOnly = deps.claudeOnly(this.tenant);
  }

  /** Each cut slice onto the ledger, oldest first, one write at a time; a
   *  failed one stays first in line and goes again, the same slice under
   *  the same key, on the next settle. */
  settle(): Promise<void> {
    if (this.settling) return this.settling;
    this.settling = (async () => {
      while (this.slices.length) {
        const sl = this.slices[0]!;
        try {
          await deps.meter(this.tenant, {
            workspace: this.workspace,
            flow: this.flow.name,
            protocol: this.spec.protocol,
            id: sl.id,
            from: new Date(sl.from).toISOString(),
            secs: Math.round(sl.until - sl.from) / 1000,
            ...(sl.perHour !== undefined ? { perHour: sl.perHour } : {}),
            ...(sl.claudeOnly !== undefined ? { claudeOnly: sl.claudeOnly } : {}),
          });
          this.slices.shift();
        } catch (err) {
          opsError("socket_trigger.meter_failed", err, { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name });
          break;
        }
      }
    })().finally(() => (this.settling = null));
    return this.settling;
  }

  /** A slice is due (or `all`: whatever is open now): cut it and settle. */
  async meterNow(all = false, until = Date.now()): Promise<void> {
    if (this.connectedAt && (all || until - this.meteredFrom >= deps.meterSliceMs)) this.cut(until);
    if (this.slices.length) await this.settle();
  }

  /** Close for good: the flow changed, went away, or another copy holds it.
   *  The transport goes first, then the ledger; the caller hands the lease
   *  back after. */
  private stopping: Promise<void> | null = null;
  stop(why: string, state: SocketState["state"] | null = "closed", reason?: string): Promise<void> {
    if (!this.stopping) this.stopping = this.stopOnce(why, state, reason);
    return this.stopping;
  }

  private async stopOnce(why: string, state: SocketState["state"] | null, reason?: string): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.pending = [];
    this.opening?.abort();
    const until = Date.now();
    // Gone at once, no closing handshake to wait out: the next holder may
    // open the moment the lease is handed on.
    (this.opened?.destroy ?? this.opened?.close)?.call(this.opened);
    this.opened = null;
    this.cut(until);
    this.connectedAt = 0;
    const settled = this.settle();
    // An attempt still opening, and a message in admission (fenced, so it
    // starts nothing now), finish before the caller hands the lease on —
    // bounded, so neither can hold it.
    const bound = (p: Promise<unknown> | null, ms: number) => (p ? Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, ms).unref())]) : null);
    // The ledger gets a moment, not a veto: what it has not taken by then
    // goes on without this holder, the same slices under the same keys.
    await Promise.all([bound(this.openingDone, deps.limits.openTimeoutMs), bound(this.draining, 5_000), bound(settled, 2_000)]);
    // The last event handled goes into the stored cursor while the lease is
    // still ours: the next holder resumes after it rather than running it
    // again (FOL-729). Bounded too; one write still on its way is given its
    // moment, then the one the drain asked for last.
    await bound(this.cursorFlush, 2_000);
    if (this.cursorWant !== undefined && !this.cursorWriting) {
      this.checkpoint(this.cursorWant);
      await bound(this.cursorFlush, 2_000);
    }
    // Its funded interval goes with it (FOL-784) once what it used is on the
    // ledger: slices still on their way keep it, and the orphan queue lets
    // it go when the last of them lands (Codex review). Who owns the hold is
    // settled before a late funding answer can look (Codex r5).
    const orphaned = this.slices.length > 0;
    this.holdOrphaned = orphaned;
    this.released = true;
    // A funding ask in flight lands first, so its write cannot outlive this release.
    if (this.funding) await Promise.race([this.funding.catch(() => null), new Promise((r) => setTimeout(r, 5_000).unref())]);
    if (orphaned) orphanSlices(this, this.slices.splice(0), this.holdKey || undefined);
    if (this.holdKey && !orphaned) await deps.release(this.tenant, this.holdKey).catch((err) => opsError("socket_trigger.release_failed", err, { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name }));
    opsLog("info", "socket_trigger.closed", { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name, detail: why });
    if (state) this.set({ state, ...(reason ? { reason } : {}), lastError: why, lastErrorAt: new Date().toISOString() }, true);
  }

  /** Seconds of open time not yet on the ledger: slices cut and waiting,
   *  and the slice open now (FOL-784: what its funded interval must cover). */
  owedSecs(now = Date.now()): number {
    const cut = this.slices.reduce((n, sl) => n + Math.max(0, sl.until - sl.from), 0);
    return (cut + (this.connectedAt ? Math.max(0, now - this.meteredFrom) : 0)) / 1000;
  }

  /** What that open time will be charged, each slice at the price it began
   *  under (Codex review: a price change must not under-hold what is owed). */
  owedUsd(now = Date.now(), topUpsOnly = false): number {
    const cut = this.slices.reduce((n, sl) => n + (topUpsOnly && sl.claudeOnly !== true ? 0 : (Math.max(0, sl.until - sl.from) / 3_600_000) * (sl.perHour ?? 0)), 0);
    const open = this.connectedAt && !(topUpsOnly && this.claudeOnly !== true) ? (Math.max(0, now - this.meteredFrom) / 3_600_000) * (this.perHour ?? 0) : 0;
    return cut + open;
  }

  /** Its next interval asked for (FOL-784), under its own key: what it owes
   *  the top-ups (each slice by its own price and rule — Codex review) and
   *  the next slice if that is theirs too. Null: held (or nothing to hold). */
  async fund(price: number): Promise<string | null> {
    if (this.stopped) return null;
    if (!this.holdKey) this.holdKey = intervalKey(this.key); // opened while free: held from now on
    // A slice ahead while the slice open now is the top-ups' (it runs on
    // under the rule it began with until it is cut, whatever the switch
    // says now; Codex r3) or the next one will be.
    const ahead = this.claudeOnly === true || deps.claudeOnly(this.tenant) === true;
    const usd = this.owedUsd(Date.now(), true) + (ahead ? (deps.meterSliceMs / 3_600_000) * price : 0);
    const key = this.holdKey;
    this.funding = (async () => {
      const no = await deps.funds(this.tenant, { workspace: this.workspace, key, usd, claudeOnly: usd > 0 });
      if (!no) this.fundedAt = Date.now();
      return no;
    })();
    try {
      const no = await this.funding;
      // Stopped while it was asked: the hold it may have just written goes
      // too, after the stop's own release (Codex r3).
      // Not when the orphan queue owns it: its last slice lets it go.
      if (this.stopped && this.released && !this.holdOrphaned) await deps.release(this.tenant, key).catch(() => {});
      return no;
    } finally {
      this.funding = null;
    }
  }

  /** Its hold passed to the orphan queue with its unsettled slices. */
  private holdOrphaned = false;
  /** The funding in flight, if any: a stop waits for it before letting go. */
  private funding: Promise<string | null> | null = null;
  /** Asked on the lease clock: one at a time, never on the renewal's own path. */
  private fundingOnClock = false;
  fundOnClock(price: number, onRefused: (why: string) => void): void {
    if (this.fundingOnClock || this.stopped) return;
    this.fundingOnClock = true;
    void this.fund(price)
      .then((no) => {
        if (no && !this.stopped) onRefused(no);
      })
      .catch(() => {})
      .finally(() => (this.fundingOnClock = false));
  }

  /** Free now (repriced to nothing) and nothing owed: its hold goes (Codex review). */
  async unfundIfSettled(): Promise<void> {
    if (!this.holdKey || this.owedUsd() > 0) return;
    const key = this.holdKey;
    this.holdKey = "";
    this.fundedAt = 0;
    await deps.release(this.tenant, key).catch(() => {});
  }

  /** For the orphan queue: what a slice is billed under. */
  meterTarget(): { tenant: string; workspace: string; flow: string; protocol: "websocket" | "sse" } {
    return { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name, protocol: this.spec.protocol };
  }
}

/** Slices a stopped holder could not get onto the ledger: tried again on
 *  each renewal and reconcile, the same slice under the same key, until
 *  taken. Lost only if the process dies first (at most a slice). */
const orphans: { target: ReturnType<Held["meterTarget"]>; slice: Slice; /** The holder's funded interval, let go with its last slice (FOL-784). */ holdKey?: string }[] = [];
let settlingOrphans: Promise<void> | null = null;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<T>((_r, no) => { t = setTimeout(() => no(new Error(`no answer in ${ms} ms`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

function orphanSlices(h: Held, slices: Slice[], holdKey?: string): void {
  const target = h.meterTarget();
  for (const slice of slices) orphans.push({ target, slice, ...(holdKey ? { holdKey } : {}) });
}

function settleOrphans(): Promise<void> {
  if (settlingOrphans || !orphans.length) return settlingOrphans ?? Promise.resolve();
  settlingOrphans = (async () => {
    // Each flow on its own, all at once: in order within a flow, and one
    // that fails or stalls does not hold up the rest.
    const byFlow = new Map<string, typeof orphans>();
    for (const o of orphans) {
      const who = `${o.target.tenant}/${o.target.workspace}/${o.target.flow}`;
      byFlow.set(who, [...(byFlow.get(who) ?? []), o]);
    }
    await Promise.all([...byFlow.values()].map(async (line) => {
      for (const o of line) {
        try {
          // Bounded: a write that never answers counts as failed (and goes
          // again under the same key, so a late landing is not charged twice).
          await withTimeout(deps.meter(o.target.tenant, {
            workspace: o.target.workspace,
            flow: o.target.flow,
            protocol: o.target.protocol,
            id: o.slice.id,
            from: new Date(o.slice.from).toISOString(),
            secs: Math.round(o.slice.until - o.slice.from) / 1000,
            ...(o.slice.perHour !== undefined ? { perHour: o.slice.perHour } : {}),
            ...(o.slice.claudeOnly !== undefined ? { claudeOnly: o.slice.claudeOnly } : {}),
          }), 4_000);
          orphans.splice(orphans.indexOf(o), 1);
          if (o.holdKey && !orphans.some((x) => x.holdKey === o.holdKey)) await deps.release(o.target.tenant, o.holdKey).catch(() => {});
        } catch (err) {
          opsError("socket_trigger.meter_failed", err, { tenant: o.target.tenant, workspace: o.target.workspace, flow: o.target.flow });
          return;
        }
      }
    }));
  })().finally(() => (settlingOrphans = null));
  return settlingOrphans;
}

/** The funded interval of a held connection (FOL-784), by its flow's key. */
const intervalKey = (k: string) => `socket:${k}:${crypto.randomBytes(6).toString("hex")}`;

const held = new Map<string, Held>();
/** Flows refused here, so a refused flow that is then removed loses its state too. */
const refused = new Map<string, { tenant: string; workspace: string; flow: string }>();
/** Bumped when this process lets go of everything: a reconcile that started
 *  before stops where it is and opens nothing. */
let generation = 0;
let renewTimer: NodeJS.Timeout | undefined;

/** Each flow's lease, renewed on its own timer: a scheduler tick that runs
 *  long cannot let it lapse while the connection still delivers. A renewal
 *  that fails closes the connection at once. */
function ensureRenewal(): void {
  if (renewTimer || held.size === 0) return;
  renewTimer = setInterval(() => void renewAll(), Math.max(50, Math.floor(deps.leaseMs / 3)));
  renewTimer.unref?.();
}

let renewing = false;
async function renewAll(): Promise<void> {
  if (renewing) return;
  if (held.size === 0) {
    clearInterval(renewTimer);
    renewTimer = undefined;
    return;
  }
  renewing = true;
  const gen = generation;
  try {
    for (const [k, h] of [...held]) {
      // Let go of everything since, or this one replaced: not ours to renew.
      if (gen !== generation || held.get(k) !== h) continue;
      const asked = Date.now();
      const until = leaseDeadline(await deps.renewLease(LEASE_PREFIX + k), asked);
      if (until !== null) {
        if (held.get(k) === h) h.leaseUntil = until;
        // Open time goes on the ledger on this clock too — off the renewal's
        // path, so a slow ledger cannot let another flow's lease lapse.
        void h.meterNow();
        // And its interval is asked for again on this clock when half a
        // slice has passed since it was last held, so a stalled reconcile
        // cannot let it run past what it was funded for (Codex review).
        const price = h.pricePerHour;
        if (held.get(k) === h && h.holdKey && price !== undefined && price > 0 && Date.now() - h.fundedAt > deps.meterSliceMs / 2) {
          h.fundOnClock(price, (no) => {
            if (held.get(k) !== h) return;
            held.delete(k);
            track(h.stop(`the organization cannot pay for a held connection now: ${no}`, "refused", "no-funds"));
          });
        }
      } else if (held.get(k) === h) {
        held.delete(k);
        track(h.stop("another copy of the platform holds this connection now", null));
      }
    }
  } finally {
    renewing = false;
  }
  void settleOrphans();
}

/** Every stop in progress, so a shutdown waits for the ones a reconcile or
 *  a renewal began as well as its own. */
const teardowns = new Set<Promise<unknown>>();
function track(p: Promise<unknown>): Promise<unknown> {
  const t = p.catch(() => {}).finally(() => teardowns.delete(t));
  teardowns.add(t);
  return t;
}
/** Set at shutdown: no reconcile opens anything after it. */
let shutDown = false;

/** A flow the catalogue says wants a connection. */
export interface WantedSocket {
  tenant: string;
  workspace: string;
  flow: FlowInfo;
}

/** Refused before anything is opened: written down, so the page says why. */
async function refuse(w: WantedSocket, reason: string, why: string): Promise<void> {
  const now = new Date().toISOString();
  refused.set(keyOfFlow(w.tenant, w.workspace, w.flow.name), { tenant: w.tenant, workspace: w.workspace, flow: w.flow.name });
  await deps.writeState(w.tenant, w.workspace, w.flow.name, {
    flow: w.flow.name,
    protocol: w.flow.socket?.protocol ?? "websocket",
    url: w.flow.socket ? shownSocketUrl(w.flow.socket) : "",
    state: "refused",
    reason,
    since: now,
    lastError: why.slice(0, 300),
    lastErrorAt: now,
    updatedAt: now,
  }).catch(() => {});
}

/**
 * Bring the held connections in line with the flows that want one: open
 * what is new, replace what changed (the file, or a secret's stored value),
 * close what went away, renew each flow's lease and put open time on the
 * ledger. Called from the scheduler's tick, by the process that holds it.
 */
export async function reconcileSocketTriggers(wanted: WantedSocket[]): Promise<void> {
  if (shutDown) return;
  const gen = generation;
  const moved = () => gen !== generation;
  void settleOrphans();
  const want = new Map<string, WantedSocket & {identity: string}>();
  for (const w of wanted) {
    if (w.flow.trigger === "websocket" && w.flow.steps.length > 0 && w.flow.socket)
      want.set(keyOfFlow(w.tenant, w.workspace, w.flow.name), {...w, identity: callbackIdentity(w.tenant, w.workspace, w.flow.name)});
  }

  // Gone from the catalogue (undeployed, deleted, trigger changed): closed,
  // and its state removed so the page stops showing it.
  // All of them at once, so none keeps delivering while another's ledger is slow.
  const gone: Promise<unknown>[] = [];
  for (const [k, h] of [...held]) {
    if (want.has(k)) continue;
    held.delete(k);
    // Owned cleanup first (the cursor, the state), the lease handed on last;
    // tracked, so a shutdown waits for it. The deletes only while the lease
    // is still this holder's, so a successor's cursor is never removed.
    gone.push(track((async () => {
      await h.stop("the flow no longer asks for a connection", null);
      if (Date.now() < h.leaseUntil && h.currentIdentity()) await deps.writeCursor(h.tenant, h.workspace, h.flow.name, null).catch(() => {});
      if (Date.now() < h.leaseUntil) await deps.writeState(h.tenant, h.workspace, h.flow.name, null, true).catch(() => {});
      await deps.releaseLease(LEASE_PREFIX + k);
    })()));
  }
  await Promise.all(gone);
  for (const [k, r] of refused) {
    if (want.has(k)) continue;
    refused.delete(k);
    await deps.writeState(r.tenant, r.workspace, r.flow, null).catch(() => {});
  }

  // At most MAX_HELD_PER_ACCOUNT an account: the ones already held first,
  // then the rest by name, so the same flows win every tick.
  const overCap = new Set<string>();
  const perAccount = new Map<string, number>();
  for (const k of [...want.keys()].sort((a, b) => Number(held.has(b)) - Number(held.has(a)) || (a < b ? -1 : a > b ? 1 : 0))) {
    const t = want.get(k)!.tenant;
    const n = (perAccount.get(t) ?? 0) + 1;
    perAccount.set(t, n);
    if (n > MAX_HELD_PER_ACCOUNT) overCap.add(k);
  }

  const price = deps.price();
  for (const [k, w] of want) {
    if (moved()) return;
    const spec = w.flow.socket!;
    const current = held.get(k);
    const close = async (why: string, reason: string) => {
      const mine = current && held.get(k) === current ? current : null;
      if (mine) held.delete(k);
      await track((async () => {
        if (mine) await mine.stop(why, null);
        await deps.releaseLease(LEASE_PREFIX + k);
        await refuse(w, reason, why);
      })());
    };
    // A suspended account holds no connection: it starts no runs either.
    const suspended = await deps.halted(w.tenant);
    if (moved()) return;
    if (suspended) {
      await close(`${suspended} — nothing is held open for it`, "suspended");
      continue;
    }
    if (overCap.has(k)) {
      await close(`this organization already holds ${MAX_HELD_PER_ACCOUNT} connections — close one (undeploy a flow) to open this`, "limit");
      continue;
    }
    // Not for sale on this platform: never opened.
    if (price === null) {
      await close("this platform has not priced a held connection yet (console: pricing.trigger_socket_hour), so trigger: websocket is not for sale here — nothing is opened", "not-priced");
      continue;
    }
    const problems = socketTriggerProblems({ trigger: "websocket", protocol: spec.protocol, url: spec.url, headers: spec.headers, query: spec.query, ...(spec.protocols.length ? { protocols: spec.protocols } : {}), ...(spec.send.length ? { send: spec.send } : {}) });
    if (problems.length) {
      await close(problems[0]!, "config");
      continue;
    }
    const secrets = await socketSecrets(w.tenant, w.workspace, spec);
    if (moved()) return;
    if ("refuse" in secrets) {
      await close(secrets.refuse, "secret");
      continue;
    }
    const print = specPrint(spec, secrets.fingerprint);
    if (price !== undefined && price > 0) {
      // An account that cannot pay holds none: not opened, or closed if it ran out while connected.
      // Its next interval is asked for (FOL-784): what it has used and not
      // settled, and one slice ahead, at the price in force.
      // A connection held on is asked for its next interval here, under its
      // own key: what it has used and not settled (each slice at its own
      // price), and one slice ahead at the price in force. A new one is
      // checked here and held below, once the lease is this copy's.
      const renewing = !!current && held.get(k) === current && current.identity === w.identity && current.print === print && current.who === secrets.who;
      const no = renewing ? await current!.fund(price) : await deps.funds(w.tenant);
      if (moved()) return;
      if (no) {
        await close(`the organization cannot pay for a held connection now: ${no}`, "no-funds");
        continue;
      }
    }
    // Free now: a paid hold left once its slices are settled goes.
    else if (current && held.get(k) === current) await current.unfundIfSettled();
    // The renewal may have stopped it while the checks above waited.
    if (current && held.get(k) !== current) continue;
    if (current && current.identity === w.identity && current.print === print && current.who === secrets.who) {
      // Still ours? Renewed, never taken back: a copy that lost the lease lets go at once.
      const asked = Date.now();
      const until = leaseDeadline(await deps.renewLease(LEASE_PREFIX + k), asked);
      if (held.get(k) !== current) continue;
      if (until === null) {
        held.delete(k);
        await track(current.stop("another copy of the platform holds this connection now", null));
        continue;
      }
      current.leaseUntil = until;
      current.flow = w.flow; // steps, filter:, overlap: as the file says now
      void current.repriced(price);
      void current.meterNow();
      current.touch();
      continue;
    }
    const asked = Date.now();
    let until = leaseDeadline(current ? await deps.renewLease(LEASE_PREFIX + k) : await deps.takeLease(LEASE_PREFIX + k), asked);
    if (current && held.get(k) !== current) continue; // the renewal retired it meanwhile
    if (until === null) {
      // Another copy still holds it (a handover in progress): asked again next tick.
      if (current) {
        held.delete(k);
        await track(current.stop("another copy of the platform holds this connection now", null));
      }
      continue;
    }
    if (current) {
      held.delete(k);
      await track(current.stop("the flow or one of its secrets changed — opened again with the new one", null));
    }
    // An event stream resumes where the last holder stopped, if it is the same stream.
    let cursor: string | undefined;
    if (spec.protocol === "sse") {
      let c: Awaited<ReturnType<typeof deps.readCursor>>;
      try {
        c = await deps.readCursor(w.tenant, w.workspace, w.flow.name);
      } catch (err) {
        opsLog("warn", "socket_trigger.cursor_unreadable", { tenant: w.tenant, workspace: w.workspace, flow: w.flow.name, error: err instanceof Error ? err.message : String(err) });
        await deps.releaseLease(LEASE_PREFIX + k);
        continue;
      }
      // Opened as someone else since (a new consent, another subject): afresh.
      // A cursor from before identities (no `who`) is still resumed: not
      // resuming would replay every credentialed stream's history into runs
      // at the upgrade, a certain harm against an unlikely one. (Event keys:
      // the account's own, and the older one for a day — handleMessage.)
      if (c && sameStream(c, spec) && (c.who === undefined || c.who === secrets.who)) cursor = c.id;
    }
    if (moved()) {
      await deps.releaseLease(LEASE_PREFIX + k);
      return;
    }
    // Still ours after those waits? Asked again just before installing.
    // Tracked from before the ask until installed or released, so a shutdown
    // that lands in between waits for it and the lease is not left held.
    let install!: () => void;
    let h!: Held;
    const installing = new Promise<void>((r) => (install = r));
    track(installing);
    const again = Date.now();
    try {
      until = leaseDeadline(await deps.renewLease(LEASE_PREFIX + k), again);
      if (until !== null && (moved() || held.has(k))) {
        if (moved()) await deps.releaseLease(LEASE_PREFIX + k);
        continue;
      }
      if (until === null) continue;
      if (callbackIdentity(w.tenant, w.workspace, w.flow.name) !== w.identity) {
        await deps.releaseLease(LEASE_PREFIX + k);
        continue;
      }
      h = new Held(w.tenant, w.workspace, w.flow, secrets.values, print, price, cursor, secrets.delivery, secrets.who);
      if (price !== undefined && price > 0) {
        // Its first interval, held now the lease is ours and before it opens
        // (FOL-784, Codex review: never for a connection another copy holds),
        // still inside the tracked install, so a shutdown waits for it (r5).
        const no = await h.fund(price);
        if (no || moved() || held.has(k)) {
          await deps.release(w.tenant, h.holdKey).catch(() => {});
          await deps.releaseLease(LEASE_PREFIX + k);
          if (no && !moved()) await refuse(w, "no-funds", `the organization cannot pay for a held connection now: ${no}`);
          if (moved()) return;
          continue;
        }
      }
    } finally {
      install();
    }
    refused.delete(k);
    h.leaseUntil = until;
    held.set(k, h);
    ensureRenewal();
    h.start();
  }
}

/** Close every connection this process holds: it is not the scheduler any
 *  more, or it is shutting down. Leases are handed back so the next holder
 *  opens them at once. A reconcile in flight stops where it is. */
let closing: Promise<unknown> = Promise.resolve();
export async function closeAllSocketTriggers(why: string, opts: { forGood?: boolean } = {}): Promise<void> {
  generation++;
  if (opts.forGood) shutDown = true;
  const all = [...held.entries()];
  held.clear();
  refused.clear();
  clearInterval(renewTimer);
  renewTimer = undefined;
  // A second call (the scheduler's SIGTERM, then the worker's shutdown)
  // waits for the first one's ledger writes as well as its own, and for
  // stops a reconcile or a renewal began.
  const now = Promise.all(all.map(async ([k, h]) => {
    await h.stop(why, null);
    await deps.releaseLease(LEASE_PREFIX + k).catch(() => {});
  }));
  closing = Promise.all([closing, now, ...teardowns]).then(() => settleOrphans()).catch(() => {});
  await closing;
}

/** Tests: a fresh module state after a shutdown test. */
export function resetSocketTriggersForTest(): void {
  shutDown = false;
  orphans.length = 0;
}

/** The connections this process holds, for tests and the ops log. */
export function heldSocketTriggers(): { key: string; state: SocketState }[] {
  return [...held.entries()].map(([key, h]) => ({ key, state: h.state }));
}

/** Tests: the stored cursor as a new holder reads it, and where it lives without Redis. */
export const readSocketCursorForTest = readCursor;
export const cursorDirForTest = cursorDir;
