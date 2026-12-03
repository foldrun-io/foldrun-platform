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

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openWebSocket, type WsConnection, type CloseInfo } from "../../foldrun-core/src/websocket-client.ts";
import { SOCKET_TRIGGER_LIMITS, socketTriggerProblems, shownSocketUrl, type SocketTriggerSpec } from "../../foldrun-core/src/socket-trigger.ts";
import { getSecret, secretSites, materializeSecrets, isRecipeValue } from "../../foldrun-core/src/secrets.ts";
import { siteCovers } from "../../foldrun-core/src/network.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { flowHasLiveRun, type FlowInfo } from "../../foldrun-core/src/store.ts";
import { recordTriggerEvent, refusalCode, failedOutcome } from "../../foldrun-core/src/trigger-log.ts";
import { webhookFilterPayload } from "../../foldrun-core/src/trigger-filter.ts";
import { withTask, deliveryKey } from "../../foldrun-core/src/triggers.ts";
import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { billing } from "./billing.ts";
import { cache, cacheEnabled, releaseLease, takeLease } from "./cache.ts";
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
  /** For refused: not-priced | no-funds | config | secret | held-elsewhere. */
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

async function writeState(tenant: string, workspace: string, flow: string, s: SocketState | null): Promise<void> {
  const field = stateField(workspace, flow);
  const c = cacheEnabled() ? cache() : null;
  if (c) {
    try {
      if (s) {
        await c.hset(STATE_KEY(tenant), field, JSON.stringify(s));
        await c.pexpire(STATE_KEY(tenant), 24 * 3600_000);
      } else await c.hdel(STATE_KEY(tenant), field);
      return;
    } catch {
      // Redis away: the page shows nothing for a while; the connection is unaffected
      return;
    }
  }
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
  const out: (SocketState & { stale?: true })[] = [];
  for (const [field, v] of Object.entries(raw)) {
    if (!field.startsWith(`${workspace}\t`)) continue;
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
}

/** One open connection, whatever its protocol. */
interface Opened {
  close(): void;
}

/** What the holder needs from the world — real by default, replaced by tests. */
export interface SocketDeps {
  /** USD per connection-hour; null: not for sale; undefined: an install that
   *  bills nothing (held free). */
  price(): number | null | undefined;
  /** Why this account may not hold one now (out of funds), or null. */
  funds(tenant: string): Promise<string | null>;
  /** One slice of open time on the ledger. */
  meter(tenant: string, s: { workspace: string; flow: string; protocol: "websocket" | "sse"; id: string; from: string; secs: number }): Promise<void>;
  /** The flow's own lease: true while this process holds it. */
  takeLease(key: string): Promise<boolean>;
  releaseLease(key: string): Promise<void>;
  /** A message became (or did not become) a run. */
  deliver(tenant: string, workspace: string, flow: FlowInfo, msg: SocketMessage, conn: string): Promise<"started" | "dropped">;
  /** The socket to the url's host: SSRF-guarded on the platform. */
  connect(url: string, opts: { timeoutMs: number; bound: boolean }): Promise<import("node:net").Socket>;
  /** fetch for an event stream: SSRF-guarded on the platform. */
  fetch: (url: string, init: RequestInit, opts: { bound: boolean }) => Promise<Response>;
  /** Persist the state the pages read. */
  writeState(tenant: string, workspace: string, flow: string, s: SocketState | null): Promise<void>;
  /** Timings, shortened by tests. */
  limits: typeof SOCKET_TRIGGER_LIMITS;
  /** How often an open connection's time is put on the ledger. */
  meterSliceMs: number;
}

export const OWNER = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
const LEASE_MS = 90_000;

const realDeps: SocketDeps = {
  price: () => {
    const b = billing();
    if (!b.socketHourPrice) return undefined;
    const p = b.socketHourPrice();
    return typeof p === "number" && Number.isFinite(p) && p >= 0 ? p : null;
  },
  funds: async (tenant) => {
    try {
      await billing().assertFunds(tenant);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  },
  meter: async (tenant, s) => {
    const entry = await billing().socketSession?.(tenant, s);
    if (entry) await billing().afterCharge(tenant, entry).catch(() => {});
  },
  // Without Redis there is one scheduler (its file lease), so one holder.
  takeLease: async (key) => (cacheEnabled() ? (await takeLease(key, OWNER, LEASE_MS)).held : true),
  releaseLease: async (key) => (cacheEnabled() ? releaseLease(key, OWNER) : undefined),
  deliver: (tenant, workspace, flow, msg, conn) => deliverSocketMessage(tenant, workspace, flow, msg, conn),
  connect: (url, opts) => connectPublic(url, opts),
  fetch: (url, init, opts) => fetchPublic(url, init, { maxBytes: Infinity, bound: opts.bound }),
  writeState,
  limits: SOCKET_TRIGGER_LIMITS,
  meterSliceMs: 15 * 60_000,
};

let deps: SocketDeps = realDeps;
/** Tests: replace some of the seams; null puts the real ones back. */
export function setSocketDepsForTest(d: Partial<SocketDeps> | null): void {
  deps = d ? { ...realDeps, ...d } : realDeps;
}

// ---------------------------------------------------------------- delivery

/** The tag a socket message is handed to the first step in. */
export const SOCKET_TAG = "socket_message";

/**
 * One message, as a webhook delivery is handled: overlap: skip first (as
 * the scheduler's own fires), then the gates (filter:, idempotency: — an SSE
 * event's id is its `last-event-id` —, throttle:, debounce:,
 * disable_after:), then a run whose first step is handed the message.
 */
export async function deliverSocketMessage(tenant: string, workspace: string, flow: FlowInfo, msg: SocketMessage, conn: string): Promise<"started" | "dropped"> {
  const { admitTrigger, rollbackTrigger } = await import("./trigger-gate.ts");
  const { enqueueFlowRun } = await import("./queue.ts");
  if (flow.overlap === "skip" && flowHasLiveRun(tenant, workspace, flow.name)) {
    recordTriggerEvent(tenant, workspace, { t: new Date().toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "overlap-skipped", detail: "overlap: skip — a run of this flow is still live, so this message started nothing" });
    return "dropped";
  }
  const key = deliveryKey(flow.idempotency, (n) => (n.toLowerCase() === "last-event-id" ? (msg.id ?? null) : null), msg.text);
  const gate = await admitTrigger(tenant, workspace, flow, {
    deliveryKey: key,
    body: msg.text,
    tag: SOCKET_TAG,
    ...(flow.filter != null ? { fields: webhookFilterPayload(msg.text) } : {}),
  });
  if (!gate.admit) return "dropped";
  try {
    await enqueueFlowRun(tenant, workspace, withTask(flow.steps, SOCKET_TAG, msg.text), flow.name, flow.model, ["websocket"]);
  } catch (err) {
    await rollbackTrigger(tenant, workspace, flow, { deliveryKey: key, reason: err instanceof Error ? err.message : String(err), code: refusalCode(err) });
    opsLog("info", "socket_trigger.not_started", { tenant, workspace, flow: flow.name, outcome: failedOutcome(refusalCode(err)), detail: conn });
    return "dropped";
  }
  return "started";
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

  constructor(maxBytes: number, onEvent: (e: SseEvent) => void, onTooLarge: () => void = () => {}) {
    this.maxBytes = maxBytes;
    this.onEvent = onEvent;
    this.onTooLarge = onTooLarge;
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
    if (this.id !== undefined) this.lastEventId = this.id;
    const id = this.lastEventId;
    const event = this.event;
    this.data = [];
    this.dataBytes = 0;
    this.tooLarge = false;
    this.event = undefined;
    this.id = undefined;
    if (tooLarge) return this.onTooLarge();
    if (!hadData) return;
    this.onEvent({ data, ...(id !== undefined ? { id } : {}), ...(event ? { event } : {}) });
  }
}

// ---------------------------------------------------------------- secrets

/** The secrets a spec names, made live, or why not. A secret bound to sites
 *  is filled only for a url: on one of them. */
export async function socketSecrets(tenant: string, workspace: string, spec: SocketTriggerSpec): Promise<{ values: Record<string, string>; fingerprint: string } | { refuse: string }> {
  if (!spec.secrets.length) return { values: {}, fingerprint: "" };
  let host: string;
  try {
    host = new URL(spec.url).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return { refuse: "url: is not an address" };
  }
  const stored: Record<string, string> = {};
  for (const name of spec.secrets) {
    const s = getSecret(tenant, name, workspace);
    if (!s) return { refuse: `${name} is not set — \`foldrun secrets set ${name}\`` };
    stored[name] = s.value;
  }
  const sites = secretSites(tenant, spec.secrets, workspace);
  for (const [name, list] of Object.entries(sites)) {
    if (!list.some((site) => siteCovers(site, host))) return { refuse: `${name} is bound to ${list.join(", ")}, not to ${host} — the vault's sites are where a secret may go` };
  }
  // A changed stored value (a rotation) is a changed fingerprint: the
  // connection is replaced. Live tokens refresh under it without one.
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify(Object.entries(stored).sort())).digest("hex");
  let live: Record<string, string>;
  try {
    live = await materializeSecrets(stored, { tenant, workspace });
  } catch (err) {
    return { refuse: err instanceof Error ? err.message : String(err) };
  }
  for (const [name, v] of Object.entries(live)) {
    if (isRecipeValue(v)) return { refuse: `${name} is a file, SSH, API or certificate secret — a socket trigger fills a value or a token only` };
  }
  return { values: live, fingerprint };
}

/** `${NAME}` filled from `values`. */
function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (m, n: string) => (n in values ? values[n]! : m));
}

/** Every secret value (and its URL encoding) out of a text the page shows,
 *  longest first, one pass. */
function masker(values: Record<string, string>): (t: string) => string {
  const pairs: [string, string][] = [];
  for (const [n, v] of Object.entries(values)) {
    if (v.length < 4) continue;
    pairs.push([v, `[${n}]`]);
    const enc = encodeURIComponent(v);
    if (enc !== v) pairs.push([enc, `[${n}]`]);
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (t: string) => {
    if (!pairs.length) return t;
    const esc = pairs.map(([v]) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(esc.join("|"), "g");
    const map = new Map(pairs);
    return t.replace(re, (m) => map.get(m) ?? "[secret]");
  };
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
const keyOfFlow = (tenant: string, workspace: string, flow: string) => `${tenant}/${workspace}/${flow}`;

/** What one held connection is, to compare with what the flow file says now. */
function specPrint(spec: SocketTriggerSpec, secretsPrint: string): string {
  return crypto.createHash("sha256").update(JSON.stringify([spec, secretsPrint])).digest("hex");
}

class Held {
  readonly tenant: string;
  readonly workspace: string;
  flow: FlowInfo;
  readonly spec: SocketTriggerSpec;
  readonly print: string;
  readonly key: string;
  private values: Record<string, string>;
  private mask: (t: string) => string;
  private opened: Opened | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | undefined;
  private connId = "";
  private connectedAt = 0;
  private meteredFrom = 0;
  private window = { at: 0, messages: 0, starts: 0 };
  private lastEventId: string | undefined;
  private retryMs: number | undefined;
  state: SocketState;

  constructor(tenant: string, workspace: string, flow: FlowInfo, values: Record<string, string>, print: string) {
    this.tenant = tenant;
    this.workspace = workspace;
    this.flow = flow;
    this.spec = flow.socket!;
    this.values = values;
    this.mask = masker(values);
    this.print = print;
    this.key = keyOfFlow(tenant, workspace, flow.name);
    this.state = { flow: flow.name, protocol: this.spec.protocol, url: shownSocketUrl(this.spec), state: "connecting", since: new Date().toISOString(), updatedAt: new Date().toISOString() };
  }

  private set(patch: Partial<SocketState>): void {
    const now = new Date().toISOString();
    const moved = patch.state && patch.state !== this.state.state;
    this.state = { ...this.state, ...patch, ...(moved ? { since: now } : {}), updatedAt: now };
    if (patch.state && patch.state !== "reconnecting") delete this.state.nextTryAt;
    void deps.writeState(this.tenant, this.workspace, this.flow.name, this.state).catch(() => {});
  }

  /** Written again each tick, so a page can tell a live holder from one that stopped. */
  touch(): void {
    this.set({});
  }

  start(): void {
    void this.open();
  }

  private failed(err: unknown): void {
    const text = this.mask(err instanceof Error ? err.message : String(err)).slice(0, 300);
    this.set({ lastError: text, lastErrorAt: new Date().toISOString() });
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    this.connId = crypto.randomBytes(6).toString("hex");
    this.window = { at: Date.now(), messages: 0, starts: 0 };
    this.set({ state: "connecting", messages: 0, started: 0 });
    try {
      this.opened = this.spec.protocol === "sse" ? await this.openSse() : await this.openWs();
    } catch (err) {
      this.failed(err);
      return this.retry();
    }
    if (this.stopped) {
      this.opened.close();
      return;
    }
  }

  private connected(): void {
    this.connectedAt = Date.now();
    this.meteredFrom = this.connectedAt;
    this.set({ state: "connected" });
    opsLog("info", "socket_trigger.connected", { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name, kind: this.spec.protocol });
  }

  private async openWs(): Promise<Opened> {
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
      cancelled: () => this.stopped,
    });
    ws.unref();
    ws.on("message", (data: Buffer, binary: boolean) => this.onMessage({ text: binary ? data.toString("base64") : data.toString("utf8") }));
    ws.on("close", (info: CloseInfo) => this.ended(`closed ${info.code}${info.reason ? ` ${info.reason}` : ""} (${info.by})`));
    for (const m of this.spec.send) {
      try {
        await ws.send(fill(m, this.values));
      } catch (err) {
        ws.close(1011, "send failed");
        throw err;
      }
    }
    this.connected();
    return { close: () => ws.close(1000, "trigger closed") };
  }

  private async openSse(): Promise<Opened> {
    const url = addressOf(this.spec, this.values);
    const headers: Record<string, string> = Object.fromEntries(Object.entries(this.spec.headers).map(([k, v]) => [k, fill(v, this.values)]));
    headers.accept = "text/event-stream";
    headers["cache-control"] = "no-cache";
    if (this.lastEventId !== undefined) headers["last-event-id"] = this.lastEventId;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`no answer within ${Math.round(deps.limits.openTimeoutMs / 1000)}s`)), deps.limits.openTimeoutMs);
    let res: Response;
    try {
      res = await deps.fetch(url, { headers, signal: ctl.signal, redirect: "error" }, { bound: this.spec.secrets.length > 0 });
    } finally {
      clearTimeout(timer);
    }
    const type = res.headers.get("content-type") ?? "";
    if (res.status !== 200 || !/^text\/event-stream\b/i.test(type)) {
      const body = await res.text().catch(() => "");
      ctl.abort();
      throw new Error(`${new URL(url).host} answered ${res.status}${type ? ` ${type.split(";")[0]}` : ""}${body.trim() ? ` — ${this.mask(body.slice(0, 2000)).trim().slice(0, 200)}` : ""}`);
    }
    const parser = new SseParser(
      deps.limits.maxMessageBytes,
      (e) => this.onMessage({ text: e.data, ...(e.id !== undefined ? { id: e.id } : {}), ...(e.event ? { event: e.event } : {}) }),
      () => this.failed(new Error(`an event over ${deps.limits.maxMessageBytes} bytes was dropped`)),
    );
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    this.connected();
    void (async () => {
      let why = "the stream ended";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.feed(decoder.decode(value, { stream: true }));
          if (parser.lastEventId !== undefined && parser.lastEventId !== this.lastEventId) {
            this.lastEventId = parser.lastEventId;
            this.state.lastEventId = this.lastEventId.slice(0, 200);
          }
          if (parser.retryMs !== undefined) this.retryMs = parser.retryMs;
          if (this.stopped) break;
        }
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
      this.ended(why);
    })();
    return {
      close: () => {
        ctl.abort();
        void reader.cancel().catch(() => {});
      },
    };
  }

  private onMessage(msg: SocketMessage): void {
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
    if (Buffer.byteLength(msg.text, "utf8") > deps.limits.maxMessageBytes) return; // the client closes the socket (1009)
    if (this.window.starts >= deps.limits.startsPerMinute) {
      recordTriggerEvent(this.tenant, this.workspace, { t: new Date().toISOString(), flow: this.flow.name, trigger: "websocket", outcome: "throttled", detail: `more than ${deps.limits.startsPerMinute} runs a minute from one connection — this message started nothing` });
      return;
    }
    this.window.starts++;
    void deps
      .deliver(this.tenant, this.workspace, this.flow, msg, this.connId)
      .then((r) => {
        if (r === "started") this.state.started = (this.state.started ?? 0) + 1;
        else this.window.starts--;
      })
      .catch((err) => {
        this.window.starts--;
        opsError("socket_trigger.deliver_failed", err, { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name });
      });
  }

  private ended(why: string): void {
    if (!this.opened && !this.connectedAt) return;
    const wasUp = this.connectedAt ? Date.now() - this.connectedAt : 0;
    void this.meterNow(true);
    this.opened = null;
    this.connectedAt = 0;
    if (this.stopped) return;
    if (wasUp >= deps.limits.stableAfterMs) this.attempt = 0;
    this.failed(new Error(why));
    this.retry();
  }

  private retry(): void {
    if (this.stopped) return;
    const first = this.retryMs ?? deps.limits.backoffFirstMs;
    const cap = Math.min(deps.limits.backoffMaxMs, first * 2 ** Math.min(this.attempt, 20));
    // Equal jitter: half the window fixed, half at random — every flow
    // dropped by one outage does not come back in the same second.
    const wait = Math.max(1, Math.round(cap / 2 + Math.random() * (cap / 2)));
    this.attempt++;
    this.set({ state: "reconnecting", nextTryAt: new Date(Date.now() + wait).toISOString() });
    this.timer = setTimeout(() => void this.open(), wait);
    this.timer.unref?.();
  }

  /** Put the open time since the last slice on the ledger. */
  async meterNow(all = false): Promise<void> {
    if (!this.connectedAt) return;
    const now = Date.now();
    const secs = (now - this.meteredFrom) / 1000;
    if (!all && now - this.meteredFrom < deps.meterSliceMs) return;
    if (!(secs > 0)) return;
    const from = new Date(this.meteredFrom).toISOString();
    this.meteredFrom = now;
    try {
      await deps.meter(this.tenant, { workspace: this.workspace, flow: this.flow.name, protocol: this.spec.protocol, id: this.connId, from, secs: Math.round(secs * 1000) / 1000 });
    } catch (err) {
      opsError("socket_trigger.meter_failed", err, { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name });
    }
  }

  /** Close for good: the flow changed, went away, or another copy holds it. */
  async stop(why: string, state: SocketState["state"] | null = "closed", reason?: string): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    await this.meterNow(true);
    this.connectedAt = 0;
    this.opened?.close();
    this.opened = null;
    opsLog("info", "socket_trigger.closed", { tenant: this.tenant, workspace: this.workspace, flow: this.flow.name, detail: why });
    if (state) this.set({ state, ...(reason ? { reason } : {}), lastError: why, lastErrorAt: new Date().toISOString() });
  }
}

const held = new Map<string, Held>();

/** A flow the catalogue says wants a connection. */
export interface WantedSocket {
  tenant: string;
  workspace: string;
  flow: FlowInfo;
}

/** Refused before anything is opened: written down, so the page says why. */
async function refuse(w: WantedSocket, reason: string, why: string): Promise<void> {
  const now = new Date().toISOString();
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
  const want = new Map<string, WantedSocket>();
  for (const w of wanted) if (w.flow.trigger === "websocket" && w.flow.steps.length > 0 && w.flow.socket) want.set(keyOfFlow(w.tenant, w.workspace, w.flow.name), w);

  // Gone from the catalogue (undeployed, deleted, trigger changed): closed,
  // and its state removed so the page stops showing it.
  for (const [k, h] of held) {
    if (want.has(k)) continue;
    held.delete(k);
    await h.stop("the flow no longer asks for a connection", null);
    await deps.releaseLease(LEASE_PREFIX + k);
    await deps.writeState(h.tenant, h.workspace, h.flow.name, null).catch(() => {});
  }

  const price = deps.price();
  for (const [k, w] of want) {
    const spec = w.flow.socket!;
    const current = held.get(k);
    const close = async (why: string, reason: string) => {
      if (current) {
        held.delete(k);
        await current.stop(why, null);
      }
      await deps.releaseLease(LEASE_PREFIX + k);
      await refuse(w, reason, why);
    };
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
    if ("refuse" in secrets) {
      await close(secrets.refuse, "secret");
      continue;
    }
    const print = specPrint(spec, secrets.fingerprint);
    if (current && current.print === print && price !== undefined && price > 0) {
      // An account that ran out while connected stops paying for one.
      const no = await deps.funds(w.tenant);
      if (no) {
        await close(`the account cannot pay for a held connection now: ${no}`, "no-funds");
        continue;
      }
    }
    if (current && current.print === print) {
      // Still ours? A copy that lost the lease lets go at once.
      if (!(await deps.takeLease(LEASE_PREFIX + k))) {
        held.delete(k);
        await current.stop("another copy of the platform holds this connection now", null);
        continue;
      }
      current.flow = w.flow; // steps, filter:, overlap: as the file says now
      await current.meterNow();
      current.touch();
      continue;
    }
    if (price !== undefined && price > 0) {
      const no = await deps.funds(w.tenant);
      if (no) {
        await close(`the account cannot pay for a held connection now: ${no}`, "no-funds");
        continue;
      }
    }
    if (!(await deps.takeLease(LEASE_PREFIX + k))) {
      // Another copy still holds it (a handover in progress): asked again next tick.
      if (current) {
        held.delete(k);
        await current.stop("another copy of the platform holds this connection now", null);
      }
      continue;
    }
    if (current) {
      held.delete(k);
      await current.stop("the flow or one of its secrets changed — opened again with the new one", null);
    }
    const h = new Held(w.tenant, w.workspace, w.flow, secrets.values, print);
    held.set(k, h);
    h.start();
  }
}

/** Close every connection this process holds: it is not the scheduler any
 *  more, or it is shutting down. Leases are handed back so the next holder
 *  opens them at once. */
export async function closeAllSocketTriggers(why: string): Promise<void> {
  const all = [...held.entries()];
  held.clear();
  await Promise.all(all.map(async ([k, h]) => {
    await h.stop(why, null);
    await deps.releaseLease(LEASE_PREFIX + k).catch(() => {});
  }));
}

/** The connections this process holds, for tests and the ops log. */
export function heldSocketTriggers(): { key: string; state: SocketState }[] {
  return [...held.entries()].map(([key, h]) => ({ key, state: h.state }));
}
