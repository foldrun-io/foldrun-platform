// Between a thing happening and a run existing.
//
// Every trigger in the format answers "what starts this flow". None of them
// answered "how many of those starts are real", and the answer was always
// "all of them": a webhook delivered twice ran twice, a watched page that
// flapped ran on every flap, and a nightly desk that had failed all week
// kept failing on schedule, spending money and sending mail each time.
//
// Four gates, all declared in the flow file, all literals:
//
//   idempotency: x-github-delivery   the same delivery twice is one run
//   throttle: 15m                    at most one run per window
//   debounce: 2m                     a burst becomes one run, once it stops
//   disable_after: 5                 stop firing a flow that only fails
//
// They are checked in that order, because that is the order in which they
// get cheaper to be wrong about: a duplicate delivery should never have
// been an event at all, while a quarantine is a judgement about a flow.
//
// State: one row per flow in the database (flow-state.ts) — the throttle's
// floor, the burst a debounce holds, when disable_after switched it off —
// or data/triggers.json on an install without one. Delivery ids live in
// Redis where there is one, so every pod answers "seen it" the same way.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { records } from "../../foldrun-core/src/records.ts";
import { markerPresent, workspaceDir, type FlowInfo, type RunRecord } from "../../foldrun-core/src/store.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { failedOutcome, recordTriggerEvent, type TriggerOutcome } from "../../foldrun-core/src/trigger-log.ts";
import { matchFilter } from "../../foldrun-core/src/trigger-filter.ts";
import { cacheClient } from "./cache.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled } from "./db.ts";
import { adminState, pauseOf } from "./admin.ts";
import { markClaim, marksInDatabase } from "./marks.ts";
import {
  getCursor,
  patchCursor,
  heldBursts,
  readTriggerFile,
  writeTriggerFile,
  resetFlowState,
  keyOf,
  mergeBurst,
  takeBurst,
  type Seen,
  type FlowCursor,
  type Pending,
  sealBurst,
  restoreLastRun,
  liveBurst,
  BURST_KEYS_MAX,
} from "./flow-state.ts";
export { quarantinedFlows } from "./flow-state.ts";
export type { Pending } from "./flow-state.ts";

/** How long a delivery id is remembered. Long enough to cover every retry
 *  policy a sender plausibly has, short enough that the store stays small.
 *  A duplicate arriving after this is genuinely a new event as far as
 *  anyone can tell. */
const IDEMPOTENCY_TTL_MS = 24 * 3600_000;

/** The most deliveries remembered at once, oldest dropped first. A bound,
 *  not a policy: without one, a busy hook grows the list forever. */
const IDEMPOTENCY_MAX = 5000;

// ---- delivery ids, without Redis.
//
// The file when the install has no database (one process, one file); this
// process's memory when it has a database but no Redis — dedup then holds
// within a pod, which is the most a pod can promise without a shared
// atomic store, and the boot log says so.
let memorySeen: Seen[] = [];
let warnedNoRedis = false;

function loadSeen(): Seen[] {
  if (!databaseEnabled()) return readTriggerFile().seen ?? [];
  if (!warnedNoRedis) {
    warnedNoRedis = true;
    console.warn("[triggers] no Redis: delivery ids are remembered per pod, not across the fleet");
  }
  return memorySeen;
}

function storeSeen(seen: Seen[]): void {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    f.seen = seen;
    writeTriggerFile(f);
    return;
  }
  memorySeen = seen;
}


// "Have we seen this?" has to be answered atomically across pods, or two
// web pods receiving the same retried delivery both look, both see nothing,
// and both start a run — defeating idempotency exactly when it matters,
// because senders retry in parallel on a timeout. Redis SET NX is that
// answer when the install has Redis; the file is the fallback for one box,
// where there is one process to race with and it is this one.
/** Redis is configured but did not answer: the claim falls to the file, which
 *  another web pod may not share — logged, so a duplicate run has a trail. */
function cacheMissed(op: string, err: unknown): void {
  opsLog("warn", "trigger_gate.cache_unavailable", { op, error: err instanceof Error ? err.message : String(err) });
}

async function seenBefore(h: string, now: number, runId?: string, tenant?: string): Promise<{ dup: boolean; runId?: string }> {
  // cacheClient, not cache(): the client queues nothing while it connects, so
  // the first claim on a pod that has just started fell to the file (17 Nov 2026).
  const c = await cacheClient();
  // The fallback is read first and written too, whichever store claims: a
  // key claimed while Redis was away stays claimed when it is back, and one
  // claimed in Redis stays claimed if it goes (Codex r10).
  const before = pruneSeen(loadSeen(), now).find((s) => s.h === h);
  if (before) return { dup: true, runId: before.runId ?? "" };
  if (c) {
    const k = `idem:${h}`;
    try {
      const taken = await c.set(k, runId ?? "", "PX", IDEMPOTENCY_TTL_MS, "NX");
      if (taken === "OK") {
        try {
          const seen = pruneSeen(loadSeen(), now);
          if (!seen.some((s) => s.h === h)) storeSeen([...seen, { h, at: now, ...(tenant ? { t: tenant } : {}), ...(runId ? { runId } : {}) }]);
        } catch (err) {
          // The mirror could not be written: the claim is given back, so the
          // caller's failure leaves nothing that answers its retry (Codex r11).
          await c.del(k).catch(() => {});
          throw err;
        }
        return { dup: false };
      }
      return { dup: true, runId: (await c.get(k)) ?? "" };
    } catch (err) {
      // Redis unreachable: fall through to the file rather than admit
      // everything or refuse everything.
      cacheMissed("claim", err);
    }
  }
  // Check and claim in one synchronous step: no other start in this process
  // runs between them (Codex r9).
  const seen = pruneSeen(loadSeen(), now);
  const hit = seen.find((s) => s.h === h);
  if (hit) return { dup: true, runId: hit.runId ?? "" };
  storeSeen([...seen, { h, at: now, ...(tenant ? { t: tenant } : {}), ...(runId ? { runId } : {}) }]);
  return { dup: false };
}

/** Was this hash claimed by the gate before FOL-686 (an `idem:` key or the
 *  file's entry, still inside its 24 hours)? Read only: a delivery claimed
 *  by the version before this one is a duplicate through its window. */
async function claimedBefore(h: string, now: number): Promise<boolean> {
  return (await claimOf(h, now)) !== null;
}

/** The claim's value (the run id it names, or "" for none), or null if unclaimed. */
async function claimOf(h: string, now: number): Promise<string | null> {
  const c = await cacheClient();
  if (c) {
    try {
      const v = await c.get(`idem:${h}`);
      if (v !== null) return v;
    } catch (err) {
      cacheMissed("legacy", err);
    }
  }
  const hit = pruneSeen(loadSeen(), now).find((s) => s.h === h);
  return hit ? (hit.runId ?? "") : null;
}

/** Keyed deliveries folded into a burst: each answered from now on by the
 *  burst's run. With the database, a made request row per delivery naming the
 *  run (run-requests.ts; kept as long as the run is); without one, the file's
 *  idempotency entries, for 24 hours (FOL-686, Codex r10). */
async function recordHeard(tenant: string, workspace: string, flow: string, requests: readonly string[], runId: string, now: number): Promise<void> {
  if (!requests.length) return;
  const { requestRowsKept, markRequestsHeard } = await import("./run-requests.ts");
  if (requestRowsKept()) {
    await markRequestsHeard(tenant, workspace, requests, runId, flow);
    return;
  }
  const seen = pruneSeen(loadSeen(), now);
  const have = new Set(seen.map((s) => s.h));
  const add = requests.map((r) => hash(`heard/${tenant}/${workspace}/${r}`)).filter((h) => !have.has(h));
  if (add.length) storeSeen([...seen, ...add.map((h) => ({ h, at: now, t: tenant, runId }))]);
}

async function heardBefore(tenant: string, workspace: string, request: string): Promise<boolean> {
  // Both stores: a mark that fell to the fallback while Redis was away still counts.
  return claimedBefore(hash(`heard/${tenant}/${workspace}/${request}`), Date.now());
}


/** Drop what has expired, then bound each tenant to its own newest
 *  IDEMPOTENCY_MAX. A single ring across accounts let one busy hook push
 *  every other account's keys out inside their twenty-four hours. */
function pruneSeen(seen: Seen[] | undefined, now: number): Seen[] {
  const live = (seen ?? []).filter((s) => now - s.at < IDEMPOTENCY_TTL_MS);
  const perTenant = new Map<string, number>();
  const kept: Seen[] = [];
  // Newest first, so the first MAX of each tenant are the ones to keep.
  for (const s of [...live].reverse()) {
    const t = s.t ?? "";
    const n = (perTenant.get(t) ?? 0) + 1;
    perTenant.set(t, n);
    if (n <= IDEMPOTENCY_MAX) kept.push(s);
  }
  return kept.reverse();
}

const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 32);

export type Admission =
  /** `request`: with an idempotency key, the delivery's request id — start
   *  its run through startDelivery(), which makes it at most once. */
  | { admit: true; request?: string }
  /** Dropped. `reason` is what the caller tells the sender, and what goes in
   *  the log — a hook that answers 200 with no explanation looks broken. */
  | { admit: false; reason: "duplicate" | "throttled" | "quarantined" | "paused" | "halted" | "filtered" | "fenced"; detail: string }
  /** Held. It will fire from the scheduler's tick when the burst stops. */
  | { admit: false; reason: "debounced"; detail: string; firesAt: number };

/**
 * Should this trigger become a run?
 *
 * `deliveryKey` is the value the flow's `idempotency:` field named, already
 * read off the request by whoever received it — this module never sees a
 * request, only the identifier one carried.
 *
 * `body` is the task the run would have been given, kept only when the flow
 * debounces, because that is the one case where the event has to survive
 * until later.
 *
 * A manual run never comes here. Someone clicking Run has decided, and a
 * throttle that argued with them would be a bug, not a policy.
 */
export async function admitTrigger(
  tenant: string,
  workspace: string,
  flow: FlowInfo,
  opts: { deliveryKey?: string | null; body?: string; tag?: string; fields?: unknown; now?: number; fence?: () => boolean } = {},
): Promise<Admission> {
  const now = opts.now ?? Date.now();
  const cursor = await getCursor(tenant, workspace, flow.name);

  // Every decision is written down, admits included: the page that answers
  // "why did nothing run" needs the ratio, not just the refusals.
  const note = (outcome: TriggerOutcome, detail: string) =>
    recordTriggerEvent(tenant, workspace, {
      t: new Date(now).toISOString(),
      flow: flow.name,
      trigger: flow.trigger,
      outcome,
      detail,
    });

  // ---- halted: the account or the workspace is paused by its people (the
  // kill switch). First, before a delivery is remembered or a window
  // started: nothing about this fire happened except that it was refused.
  const halt = pauseOf(await adminState(tenant), workspace);
  if (halt) {
    const detail = `${halt.scope === "account" ? "the account" : "this workspace"} is paused by ${halt.by}${halt.reason ? ` — ${halt.reason}` : ""}; resume it to run again`;
    note("halted", detail);
    return { admit: false, reason: "halted", detail };
  }

  // ---- filter: a delivery the flow's own file says is not for it. After
  // the kill switch (a paused account is told so, whatever arrives), before
  // a delivery is remembered or a window started: an event that does
  // not match is not one of this flow's events, so it counts toward no
  // idempotency key, throttle, debounce or disable_after. Written down all
  // the same — "the hook fired and nothing ran" is this page's question.
  if (flow.filter != null && opts.fields !== undefined) {
    const v = matchFilter(flow.filter, opts.fields);
    if (!v.match) {
      const detail = `filter: ${v.reason} — no run started`;
      note("filtered", detail);
      return { admit: false, reason: "filtered", detail };
    }
  }

  // ---- idempotency: the same delivery is one event, however many times
  // the sender says it.
  // The delivery's run is the claim (FOL-686): its request id is derived
  // from the key, and startDelivery() makes at most one run under it, under
  // the request's fenced lock (run-requests.ts, FOL-482). Here only a quick
  // look, so a redelivery is told so before it counts toward any window;
  // the lock is what decides.
  const request = flow.idempotency && opts.deliveryKey ? deliveryRequest(flow.name, opts.deliveryKey) : undefined;
  if (request) {
    const handled = await deliveryHandled(tenant, workspace, flow.name, opts.deliveryKey!, request, cursor);
    if (handled) {
      const detail = `already handled this ${flow.idempotency}${handled !== true ? ` (run ${handled})` : ""} — no run started`;
      note("duplicate", detail);
      return { admit: false, reason: "duplicate", detail };
    }
  }

  // ---- disable_after: a flow that only fails stops being fired.
  const quarantine = quarantineReason(tenant, workspace, flow);
  if (quarantine) {
    // Told once per outage, whichever trigger tripped it — a webhook flow
    // switching itself off used to be silent, because the notice lived in
    // the cron loop.
    const announce = !cursor.quarantinedAt;
    if (announce) await patchCursor(tenant, workspace, flow.name, { quarantinedAt: now });
    note("quarantined", quarantine);
    if (announce) {
      void import("../../foldrun-core/src/notify.ts")
        .then(({ sendPlainNotification }) =>
          sendPlainNotification(tenant, workspace, {
            event: "quarantined",
            headline: `\u26d4 ${flow.name} has been switched off`,
            detail: quarantine,
            flow: flow.name,
          }),
        )
        .catch(() => false);
    }
    return { admit: false, reason: "quarantined", detail: quarantine };
  }
  // ---- pause_when: a flow whose work is finished stops being fired.
  const pause = pauseReason(tenant, workspace, flow);
  if (pause) {
    note("paused", pause.detail);
    // Told once per finish: keyed by the run that said so, so the same
    // pause is not re-announced on every tick, and a later finish is.
    if (claimPauseNotice(tenant, workspace, flow.name, pause.runId)) {
      void import("../../foldrun-core/src/notify.ts")
        .then(({ sendPlainNotification }) =>
          sendPlainNotification(tenant, workspace, {
            event: "paused",
            headline: `\u23f8 ${flow.name} has paused itself: its work is done`,
            detail: pause.detail,
            flow: flow.name,
            runId: pause.runId,
          }),
        )
        .catch(() => false);
    }
    return { admit: false, reason: "paused", detail: pause.detail };
  }

  // Not quarantined any more — forget that it ever was, so the next outage
  // is announced as its own rather than swallowed as a repeat. Cleared here
  // rather than when a run completes, because "is it still off" is asked
  // exactly here and nowhere else.
  let dirty = false;
  if (cursor.quarantinedAt) {
    delete cursor.quarantinedAt;
    dirty = true;
  }

  // ---- throttle: a floor between two runs.
  if (flow.throttle) {
    const last = cursor.lastRunAt ?? 0;
    const wait = last + flow.throttle * 1000 - now;
    if (wait > 0) {
      if (dirty) await patchCursor(tenant, workspace, flow.name, { quarantinedAt: null });
      const detail = `throttle: ${flow.throttle}s — the last run of this flow started ${Math.round((now - last) / 1000)}s ago`;
      note("throttled", detail);
      return { admit: false, reason: "throttled", detail };
    }
  }

  // ---- debounce: wait for the burst to stop, then fire once.
  if (flow.debounce) {
    // A held connection's holder that let go writes no burst (FOL-686).
    if (opts.fence && !opts.fence()) return { admit: false, reason: "fenced", detail: "the connection that asked is no longer held here — nothing written" };
    if (dirty) await patchCursor(tenant, workspace, flow.name, { quarantinedAt: null });
    // FOL-595: a burst merges events from any number of causes, so the run
    // it becomes is unattributed — never one member's by a race. Folded in
    // atomically, with a keyed delivery's request id in the same write: held
    // is handled, so a redelivery is a duplicate (FOL-686, Codex r9).
    const merge = (fence?: { name: string; token: number }) =>
      mergeBurst(tenant, workspace, flow.name, {
        firesAt: now + flow.debounce! * 1000,
        body: (opts.body ?? "").slice(0, 20_000),
        tag: opts.tag ?? "event",
        ...(request ? { key: request } : {}),
      }, fence);
    let merged: Awaited<ReturnType<typeof mergeBurst>>;
    if (request) {
      // A keyed delivery is looked up and folded in under its request's lock:
      // two copies at once are one fold, and a copy whose burst already fired
      // finds its key answered by the burst's run (fireBurst writes those
      // answers before it takes the burst) — never a second count or burst
      // (Codex r10).
      const { withRequestLock } = await import("./run-requests.ts");
      const out = await withRequestLock(tenant, workspace, request, async () => {
        const handled = await deliveryHandled(tenant, workspace, flow.name, opts.deliveryKey!, request, await getCursor(tenant, workspace, flow.name), true);
        if (handled) return { handled };
        // Written under the lock's fence: a holder that lost the lock while
        // it waited writes nothing (Codex r11).
        const { heldFence } = await import("./records-pg.ts");
        const fence = heldFence();
        const m = await merge(fence ? { name: fence.name, token: fence.token } : undefined);
        // A burst already carrying its most ids folds in nothing more: the
        // sender is asked to try again once it has fired (Codex r11).
        if (!m.held) throw Object.assign(new Error(`debounce: ${flow.name}'s burst holds its most ${BURST_KEYS_MAX} deliveries — try again once it has fired`), { status: 503, code: "burst_full", retryAfter: flow.debounce });
        await markLegacy(tenant, workspace, flow.name, opts.deliveryKey!, "");
        return { merged: m };
      });
      if ("handled" in out) {
        const detail = `already handled this ${flow.idempotency}${out.handled !== true ? ` (run ${out.handled})` : ""} — no run started`;
        note("duplicate", detail);
        return { admit: false, reason: "duplicate", detail };
      }
      merged = out.merged!;
    } else merged = await merge();
    cursor.pending = merged.pending;
    const detail = `debounce: ${flow.debounce}s — held, and fires once the events stop`;
    note("debounced", detail);
    return { admit: false, reason: "debounced", detail, firesAt: cursor.pending.firesAt };
  }

  // A keyed delivery's window starts when its run is made (noteRunStarted),
  // not here: a start that died after admission would otherwise throttle
  // its own retry and drop it (FOL-686, Codex r8).
  if (!request || dirty) await patchCursor(tenant, workspace, flow.name, { ...(request ? {} : { lastRunAt: now }), ...(dirty ? { quarantinedAt: null } : {}) });
  note("started", "");
  return request ? { admit: true, request } : { admit: true };
}


/** A delivery's request id: derived from the flow and the key, so every copy
 *  of one delivery names the same run (run-requests.ts). Scoped to the
 *  project by the request's own key. */
export function deliveryRequest(flow: string, deliveryKey: string): string {
  return `dlv.${crypto.createHash("sha256").update(`${flow}\n${deliveryKey}`).digest("hex").slice(0, 40)}`;
}

/** Already handled: held in a burst, folded into one that fired, or its run
 *  made (the run id, when known). A read error is not "absent": it throws,
 *  and the delivery fails rather than starting a second run. */
async function deliveryHandled(tenant: string, workspace: string, flow: string, deliveryKey: string, request: string, cursor: FlowCursor, locked = false): Promise<string | true | null> {
  if (cursor.pending?.keys?.includes(request) || cursor.pending?.firing?.keys?.includes(request)) return true;
  if (await heardBefore(tenant, workspace, request)) return true;
  // Claimed by the gate as it was before FOL-686, inside its 24 hours.
  const legacy = await claimOf(hash(`${keyOf(tenant, workspace, flow)}/${deliveryKey}`), Date.now());
  if (legacy !== null) return legacy || true;
  const { requestRowsKept, requestRow } = await import("./run-requests.ts");
  // Without the database the run records are the only answer, and a record
  // is visible before its run is queued (and taken back if that fails): only
  // startOnce, under the request's lock, may read them (Codex r9).
  // Under the request's lock (a debounced delivery's fold) they may.
  if (!requestRowsKept()) {
    if (!locked) return null;
    const { runOfRequest } = await import("./run-lookup.ts");
    return runOfRequest(tenant, workspace, request)?.id ?? null;
  }
  const row = await requestRow(tenant, workspace, request);
  // Reserved and not made is a start in progress (or one that died): the
  // start's own lock decides, so it is not answered here — unless this is
  // that lock, where a row whose run exists is a start of this delivery.
  // An unmade row counts only if its run's record exists: a reservation
  // whose start died before the record answers nothing (Codex r11).
  if (locked && row && !row.made) {
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    return readRun(tenant, workspace, row.runId) ? row.runId : null;
  }
  return row?.made ? row.runId : null;
}

/**
 * Start an admitted delivery's run at most once (FOL-686). `create(id)` makes
 * the run under that id, carrying `request`. Made → a new run; replayed or
 * gone → this delivery already made its run (a duplicate); pending → still
 * being started elsewhere, ask again.
 */
export async function startDelivery(
  tenant: string,
  workspace: string,
  flow: FlowInfo,
  request: string,
  create: (id: string) => Promise<RunRecord>,
  deliveryKey?: string | null,
): Promise<import("./run-requests.ts").StartOnce> {
  const { startOnce } = await import("./run-requests.ts");
  const r = await startOnce(
    tenant,
    workspace,
    request,
    { flow: flow.name, contextId: null, test: false, customer: null },
    flow.throttle ? (id) => withinThrottle(tenant, workspace, flow, () => create(id)) : create,
    // A copy admitted before the flow began to debounce, racing one folded
    // into a burst since: the burst has it, under this same lock (Codex r12).
    async () => {
      const p = (await getCursor(tenant, workspace, flow.name)).pending;
      if (p?.keys?.includes(request) || p?.firing?.keys?.includes(request)) return { gone: "" };
      // A burst that already fired with it (its run carries the burst's
      // request, not this one, so the run lookup cannot find it), or a pod
      // still on the version before FOL-686 that claimed it first (Codex r13).
      if (await heardBefore(tenant, workspace, request)) return { gone: "" };
      if (deliveryKey) {
        const legacy = await claimOf(hash(`${keyOf(tenant, workspace, flow.name)}/${deliveryKey}`), Date.now());
        if (legacy !== null) return { gone: legacy };
      }
      return null;
    },
  );
  if (deliveryKey && ("made" in r || "replayed" in r)) await markLegacy(tenant, workspace, flow.name, deliveryKey, "made" in r ? r.made.id : r.replayed.id);
  return r;
}

/** The delivery as the gate before FOL-686 claimed it (its `idem:` key, or
 *  the file's entry), for 24 hours: a pod still on that version during a
 *  rolling deploy then answers its copy as a duplicate, and a single machine
 *  keeps a deleted run's delivery handled for its window, as it did (Codex
 *  r12). Best effort: the run or the burst is the claim. */
async function markLegacy(tenant: string, workspace: string, flow: string, deliveryKey: string, runId: string): Promise<void> {
  const h = hash(`${keyOf(tenant, workspace, flow)}/${deliveryKey}`);
  try {
    const c = await cacheClient();
    if (c) {
      try {
        await c.set(`idem:${h}`, runId, "PX", IDEMPOTENCY_TTL_MS);
        // With a database the run_requests row outlives this; without one the
        // file is the record a Redis outage still reads (Codex r13).
        if (databaseEnabled()) return;
      } catch (err) {
        cacheMissed("legacy-mark", err);
      }
    }
    const now = Date.now();
    const seen = pruneSeen(loadSeen(), now);
    if (!seen.some((s) => s.h === h)) storeSeen([...seen, { h, at: now, t: tenant, ...(runId ? { runId } : {}) }]);
  } catch (err) {
    opsLog("warn", "trigger_gate.legacy_mark_failed", { tenant, workspace, flow, error: err instanceof Error ? err.message : String(err) });
  }
}

/** A keyed delivery the gate let through, refused at its start: nothing was
 *  made, and the sender is told why as for any gate refusal (a 200). */
export class TriggerRefused extends Error {
  readonly reason: "throttled";
  readonly detail: string;
  constructor(reason: "throttled", detail: string) {
    super(detail);
    this.reason = reason;
    this.detail = detail;
  }
}

/** A keyed delivery's start under its flow's throttle: the window is read,
 *  started and the run made under one lock per
 *  flow, across pods, so two deliveries with different keys cannot both start
 *  inside one window (FOL-686, Codex r9). */
async function withinThrottle(tenant: string, workspace: string, flow: FlowInfo, make: () => Promise<RunRecord>): Promise<RunRecord> {
  const { withAdmissionLock } = await import("./flow-admission.ts");
  return withAdmissionLock(JSON.stringify(["throttle", tenant, workspace, flow.name]), async () => {
    const last = (await getCursor(tenant, workspace, flow.name)).lastRunAt ?? 0;
    const now = Date.now();
    if (last + flow.throttle! * 1000 > now) {
      const detail = `throttle: ${flow.throttle}s — the last run of this flow started ${Math.round((now - last) / 1000)}s ago`;
      recordTriggerEvent(tenant, workspace, { t: new Date(now).toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "throttled", detail });
      throw new TriggerRefused("throttled", detail);
    }
    // The window is started before the run is made, under the lock, and put
    // back if the make fails: never a made run whose window a lost write left
    // open (Codex r10).
    await patchCursor(tenant, workspace, flow.name, { lastRunAt: now });
    try {
      return await make();
    } catch (err) {
      await restoreLastRun(tenant, workspace, flow.name, now, last || null).catch((e) => cacheMissed("throttle-restore", e));
      throw err;
    }
  });
}

/**
 * Has this exact request already been handled?
 *
 * For the manual run API, where the caller supplies the key rather than a
 * delivery carrying one. A client that retries a start call — a dropped
 * response, a proxy timeout, a CI step run twice — otherwise gets two runs
 * and pays for both, and the second one is invisible until the bill.
 *
 * Returns the run id already started, or null for a request nobody has seen.
 * Claiming and answering are one call so two simultaneous retries cannot
 * both find nothing.
 */
export async function claimRequestKey(
  tenant: string,
  workspace: string,
  scope: string,
  key: string,
  runId: string,
  now = Date.now(),
): Promise<string | null> {
  const h = hash(`${tenant}/${workspace}/${scope}/${key}`);
  const seen = await seenBefore(h, now, runId, tenant);
  if (seen.dup) return seen.runId ?? "";
  return null;
}

/** Fill in which run a claimed key started. Claiming happens before the run
 *  exists — so two simultaneous retries cannot both win — and this closes
 *  the loop, so a later retry is answered with the run rather than a bare
 *  "duplicate". */
export async function noteRequestRun(
  tenant: string,
  workspace: string,
  scope: string,
  key: string,
  runId: string,
): Promise<void> {
  try {
    const h = hash(`${tenant}/${workspace}/${scope}/${key}`);
    const c = await cacheClient();
    if (c) {
      try {
        // Only if still claimed: XX, so a claim that was released meanwhile
        // is not resurrected.
        await c.set(`idem:${h}`, runId, "PX", IDEMPOTENCY_TTL_MS, "XX");
      } catch (err) {
        // fall through to the file
        cacheMissed("note-run", err);
      }
    }
    const seen = loadSeen();
    const hit = seen.find((s) => s.h === h);
    if (!hit || hit.runId) return;
    hit.runId = runId;
    storeSeen(seen);
  } catch {
    // best effort: the claim already stopped the second run, which is the job
  }
}

/** Give a claim back. For the caller whose start failed AFTER claiming —
 *  a budget refusal, a queue error — where leaving the key claimed would
 *  answer every retry for a day with "duplicate" and no run at all. Only a
 *  claim that never got a run is released: one that did has done its job. */
export async function releaseRequestKey(tenant: string, workspace: string, scope: string, key: string): Promise<void> {
  try {
    const h = hash(`${tenant}/${workspace}/${scope}/${key}`);
    const c = await cacheClient();
    if (c) {
      try {
        // Release only a claim that never got a run. A Lua script would be
        // exact; a GET then DEL is close enough for a window this narrow.
        if (((await c.get(`idem:${h}`)) ?? "") === "") await c.del(`idem:${h}`);
      } catch (err) {
        // fall through
        cacheMissed("release", err);
      }
    }
    const seen = loadSeen();
    const i = seen.findIndex((s) => s.h === h && !s.runId);
    if (i === -1) return;
    seen.splice(i, 1);
    storeSeen(seen);
  } catch {
    // best effort
  }
}

/**
 * An admitted trigger whose run never started. The admission recorded the
 * delivery as seen and started the throttle window; if the start then
 * threw — out of funds, over budget — a sender's retry would be answered
 * "duplicate" for a day and the flow's window would be counting from a run
 * that does not exist. Undo both, and record that it was the start that
 * failed rather than the gate that refused.
 */
export async function rollbackTrigger(
  tenant: string,
  workspace: string,
  flow: FlowInfo,
  opts: { deliveryKey?: string | null; reason?: string; code?: string } = {},
): Promise<void> {
  try {
    // Nothing to release for a keyed delivery: its run is the claim, a start
    // that failed left no run (queue.ts undoes one it could not queue), and
    // its admission started no window (noteRunStarted does, once made).
    if (!(flow.idempotency && opts.deliveryKey)) {
      await patchCursor(tenant, workspace, flow.name, { lastRunAt: null });
    }
    recordTriggerEvent(tenant, workspace, {
      t: new Date().toISOString(),
      flow: flow.name,
      trigger: flow.trigger,
      // The account's waiting cap is its own outcome (FOL-100): the page
      // says "too many runs waiting", not "could not start".
      outcome: failedOutcome(opts.code),
      detail: opts.reason ?? "the run could not be started",
    });
  } catch {
    // best effort
  }
}

/** A burst whose quiet window has passed, as read (dueDebounced). */
export interface DueBurst {
  tenant: string;
  workspace: string;
  flow: string;
  body: string;
  tag: string;
  count: number;
  pending: Pending;
  /** Taken already, by a tick that stopped before letting it go. */
  firing?: boolean;
}

/**
 * Bursts to start: every burst taken but not yet started (a tick that
 * stopped part way), then those whose quiet window has passed. Read only:
 * the scheduler starts each with fireBurst().
 */
export async function dueDebounced(now = Date.now()): Promise<DueBurst[]> {
  const out: DueBurst[] = [];
  for (const { tenant, workspace, flow, pending: p } of await heldBursts()) {
    if (p.firing) out.push({ tenant, workspace, flow, body: p.firing.body, tag: p.firing.tag, count: p.firing.count, pending: p.firing, firing: true });
    if (liveBurst(p) && p.firesAt <= now) {
      const { firing: _f, ...live } = p;
      out.push({ tenant, workspace, flow, body: p.body, tag: p.tag, count: p.count, pending: live });
    }
  }
  return out;
}

/**
 * Start a burst's run at most once (FOL-686, Codex r10/r11). A gathering
 * burst is first taken whole (sealBurst: what is stored now, moved aside as
 * `firing`), and the run is made from exactly that, under its id
 * (`brst.<id>`, run-requests.ts startOnce). Then its deliveries are answered
 * by the run, and it is let go. A tick that stops at any point leaves the
 * taken burst to the next, which makes nothing twice and credits only what
 * the run was made from; events folded in meanwhile are the next burst.
 * "skipped": another tick took it, or another is still being started.
 * "pending": the project's records are still files mid-import.
 */
export async function fireBurst(
  b: DueBurst,
  create: (id: string, request: string, burst: { body: string; tag: string; count: number }) => Promise<RunRecord>,
  now = Date.now(),
): Promise<"made" | "replayed" | "gone" | "pending" | "skipped"> {
  const taken = b.firing ? b.pending : await sealBurst(b.tenant, b.workspace, b.flow, b.pending, now);
  if (!taken?.id) return "skipped";
  const { startOnce } = await import("./run-requests.ts");
  const request = `brst.${taken.id}`;
  let r: Awaited<ReturnType<typeof startOnce>>;
  try {
    r = await startOnce(b.tenant, b.workspace, request, { flow: b.flow, contextId: null, test: false, customer: null }, (id) =>
      create(id, request, { body: taken.body, tag: taken.tag, count: taken.count }),
    );
  } catch (err) {
    // What was taken, for a caller that drops it on a final refusal (dropBurst).
    if (err && typeof err === "object") (err as { burst?: Pending }).burst = taken;
    throw err;
  }
  if ("pending" in r) return "pending";
  const runId = "made" in r ? r.made.id : "replayed" in r ? r.replayed.id : r.gone;
  await recordHeard(b.tenant, b.workspace, b.flow, taken.keys ?? [], runId, now);
  await takeBurst(b.tenant, b.workspace, b.flow, taken);
  return "made" in r ? "made" : "replayed" in r ? "replayed" : "gone";
}

/** Let go of a burst that will not be started (its flow is gone, or its
 *  start was refused): taken first, so what it held is said in one place. */
export async function dropBurst(b: DueBurst, taken?: Pending): Promise<void> {
  // Taken by this tick's fireBurst (the refusal carries it) or an earlier one: let go by its id.
  if (taken && (await takeBurst(b.tenant, b.workspace, b.flow, taken))) return;
  if (await takeBurst(b.tenant, b.workspace, b.flow, b.pending)) return;
  const sealed = await sealBurst(b.tenant, b.workspace, b.flow, b.pending);
  if (sealed) await takeBurst(b.tenant, b.workspace, b.flow, sealed);
}

/**
 * Why this flow is quarantined, or null.
 *
 * Derived from the runs themselves rather than stored as a flag, so it is
 * self-healing: one successful run — a person clicking Run after a fix —
 * clears it, with nothing to remember to un-set. A flag would need a button,
 * and a button nobody knows about is a flow that never runs again.
 *
 * A run someone started by hand counts only when it succeeds: that is the
 * evidence the fix works, and the one thing that should clear a quarantine.
 * A hand-started failure is a test and never extends the streak.
 */
export function quarantineReason(tenant: string, workspace: string, flow: FlowInfo): string | null {
  if (!flow.disableAfter) return null;
  let consecutive = 0;
  for (const run of recentRuns(tenant, workspace, flow.name)) {
    // A run a person stopped is recorded as failed, and is not evidence of
    // anything about the flow. Bulk-stopping forty runs after a bad deploy
    // must not switch off every flow that has a disable_after:.
    if (run.stopRequested) continue;
    // A run a person started: its success is exactly the evidence that
    // clears a quarantine — the owner fixed it and clicked Run — and its
    // failure is a test, not a verdict on the schedule. So a success by
    // anyone breaks the streak, and only automatic failures extend it.
    if (run.status === "completed") break;
    if (run.status === "failed" && !run.startedBy) consecutive++;
    else continue; // a person's failed test, or queued/running/parked
    if (consecutive >= flow.disableAfter) {
      return `disable_after: ${flow.disableAfter} — the last ${consecutive} runs of this flow failed; it will not fire again until one succeeds`;
    }
  }
  return null;
}

/**
 * Why this flow is paused, or null: its latest finished run — started by the
 * schedule or by a person, but not a test run and not one a person stopped —
 * has a step whose reply leads a line with the `pause_when:` marker.
 *
 * Derived, like quarantineReason, so nothing has to be un-set: when there is
 * work again, a person runs the flow once, that run's planner no longer says
 * DONE, and the schedule resumes from the next tick. A run still going is
 * looked through — it has not said anything yet.
 */
export function pauseReason(
  tenant: string,
  workspace: string,
  flow: FlowInfo,
): { detail: string; runId: string } | null {
  if (!flow.pauseWhen) return null;
  for (const run of recentRuns(tenant, workspace, flow.name)) {
    if (run.status !== "completed" && run.status !== "failed") continue;
    if (run.stopRequested || run.test) continue;
    const said = (run.steps ?? []).some((s) => markerPresent(s.result, flow.pauseWhen!));
    if (!said) return null;
    return {
      runId: run.id,
      detail:
        `pause_when: ${flow.pauseWhen} — run ${run.id} reported ${flow.pauseWhen}, so the schedule is paused. ` +
        `Run the flow once by hand when there is new work; a run that does not say ${flow.pauseWhen} resumes it.`,
    };
  }
  return null;
}

/** True the first time a given run's pause is seen, false after: one notice
 *  per finish. A small file per account, beside the runs it refers to. */
function claimPauseNotice(tenant: string, workspace: string, flow: string, runId: string): boolean {
  if (marksInDatabase()) {
    // One row per flow, changed by exactly one caller per finish, however
    // many schedulers tick. A notice an older release told (its file) counts.
    if (legacyPauseNotice(tenant, `${workspace}/${flow}`) === runId) return false;
    try {
      return markClaim(tenant, "pause-notice", `${workspace}/${flow}`, { runId });
    } catch {
      return true; // a repeated notice, never a missed pause
    }
  }
  const file = path.join(dataRoot(), tenant, ".paused-notices.json");
  let seen: Record<string, string> = {};
  try {
    seen = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    seen = {};
  }
  const key = `${workspace}/${flow}`;
  if (seen[key] === runId) return false;
  seen[key] = runId;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(seen));
  } catch {
    // an unwritable file means a repeated notice, never a missed pause
  }
  return true;
}

function legacyPauseNotice(tenant: string, key: string): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(path.join(dataRoot(), tenant, ".paused-notices.json"), "utf8")) as Record<string, string>)[key];
  } catch {
    return undefined;
  }
}

/**
 * This flow's recent runs, newest first.
 *
 * NOT listRuns: that parses every run file in the workspace, and this is
 * called on every delivery to a hook with `disable_after:` set — a busy
 * hook on a workspace with a few thousand runs would parse a few thousand
 * files per POST. Run ids are `run-<base36 time>-<random>`, so sorting the
 * file names sorts them by time, and only the newest handful need opening.
 *
 * The newest handful OF THIS FLOW. The window used to be the workspace's
 * newest sixty files, whatever flow they were — so sixty runs of a busy
 * neighbour pushed the deciding run out, and a quarantine or a pause lifted
 * by itself. Which flow a run belongs to never changes, so it is learnt
 * once per file (FLOW_OF) and the walk skips other flows' files unopened.
 */
const RECENT_FILES = 60;

/** Run file name → its flow, per runs directory. Pruned to the directory's
 *  current listing on every read, so a pruned run is forgotten too. */
const FLOW_OF = new Map<string, Map<string, string>>();

function recentRuns(tenant: string, workspace: string, flow: string): RunRecord[] {
  try {
    const port = records(tenant, workspace);
    if (port) return port.runRecent(tenant, workspace, flow, RECENT_FILES);
    const dir = path.join(workspaceDir(tenant, workspace), "runs");
    const names = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .sort()
      .reverse();
    const known = FLOW_OF.get(dir) ?? new Map<string, string>();
    const seen = new Map<string, string>();
    const out: RunRecord[] = [];
    for (const name of names) {
      const cached = known.get(name);
      if (cached !== undefined) seen.set(name, cached);
      if (out.length >= RECENT_FILES || (cached !== undefined && cached !== flow)) continue;
      let run: RunRecord;
      try {
        run = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as RunRecord;
      } catch {
        continue; // mid-write or torn: not remembered, read again next time
      }
      seen.set(name, run.flow);
      if (run.flow === flow) out.push(run);
    }
    FLOW_OF.set(dir, seen);
    return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  } catch {
    return [];
  }
}

/** Record that a run of this flow started, so `throttle:` has a floor to
 *  measure from. Called for admitted triggers and for manual runs alike —
 *  a person's run still resets the window, because the window is about how
 *  often the work happens, not about who asked. */
export async function noteRunStarted(tenant: string, workspace: string, flow: string, now = Date.now()): Promise<void> {
  await patchCursor(tenant, workspace, flow, { lastRunAt: now });
}

/** For tests: nothing remembered about any flow. */
export async function resetTriggerState(): Promise<void> {
  memorySeen = [];
  await resetFlowState();
}
