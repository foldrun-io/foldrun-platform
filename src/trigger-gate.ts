import { withDeliveryFence } from "../../foldrun-core/src/flow-rename-state.ts";
import { callbackIdentity, recordedFlowName } from "../../foldrun-core/src/flow-identity.ts";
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
// Redis where there is one, and in the database (or the file) beside it, so
// every pod answers "seen it" the same way.

import type { TriggerWindow } from "../../foldrun-core/src/platform.ts";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { records } from "../../foldrun-core/src/records.ts";
import { markerPresent, readFlow, workspaceDir, debouncesKeyedDeliveries, KEYED_DEBOUNCE_PROBLEM, type FlowInfo, type RunRecord } from "../../foldrun-core/src/store.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { failedOutcome, recordTriggerEvent, type TriggerOutcome } from "../../foldrun-core/src/trigger-log.ts";
import { matchFilter } from "../../foldrun-core/src/trigger-filter.ts";
import { emailDeliveryRevisionNow, selectorRevision, webhookDeliveryRevisionNow } from "../../foldrun-core/src/delivery-revision.ts";
import { libraryDir } from "../../foldrun-core/src/library.ts";
import { cacheClient } from "./cache.ts";
import { sayToTeamOrAsIs } from "./brand-words.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled } from "./db.ts";
import { adminState, pauseOf } from "./admin.ts";
import { markClaim, marksInDatabase } from "./marks.ts";
import { claimFlowMark, dropFlowMarks, flowStanding, noteFirstStart, sameFailures, type FlowStanding } from "./flow-proof.ts";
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
  type Pending,
  sealBurst,
  restoreLastRun,
  liveBurst,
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

// ---- delivery ids, without Redis (or while it does not answer).
//
// The file when the install has no database (one process, one file); a row
// per id in platform_marks when it has one (tenant "", kind "idem"), so every
// pod answers "seen it" the same way: each pod kept its own list in memory,
// and two pods could both admit one key (FOL-729).

/** Where an id is remembered when Redis is not the answer. */
interface SeenStore {
  /** The id's entry while it is live (its 24 hours), or undefined. */
  get(h: string, now: number): Promise<Seen | undefined>;
  /** Claim it unless it is live already: atomic across every pod. */
  claim(h: string, now: number, tenant?: string, runId?: string): Promise<{ dup: false } | { dup: true; runId: string }>;
  /** Remember it, whatever was there. */
  put(h: string, now: number, tenant: string, runId: string): Promise<void>;
  /** Name the run a claim started, if it has none yet. */
  setRun(h: string, runId: string): Promise<void>;
  /** Give back a claim that never got a run. */
  release(h: string): Promise<void>;
}

const fileSeen: SeenStore = {
  async get(h, now) {
    return pruneSeen(readTriggerFile().seen, now).find((s) => s.h === h);
  },
  // Check and claim in one synchronous step: no other start in this process
  // runs between them (Codex r9).
  async claim(h, now, tenant, runId) {
    const f = readTriggerFile();
    const seen = pruneSeen(f.seen, now);
    const hit = seen.find((s) => s.h === h);
    if (hit) return { dup: true, runId: hit.runId ?? "" };
    f.seen = [...seen, { h, at: now, ...(tenant ? { t: tenant } : {}), ...(runId ? { runId } : {}) }];
    writeTriggerFile(f);
    return { dup: false };
  },
  async put(h, now, tenant, runId) {
    const f = readTriggerFile();
    const seen = pruneSeen(f.seen, now);
    if (seen.some((s) => s.h === h)) return;
    f.seen = [...seen, { h, at: now, t: tenant, ...(runId ? { runId } : {}) }];
    writeTriggerFile(f);
  },
  async setRun(h, runId) {
    const f = readTriggerFile();
    const hit = (f.seen ?? []).find((s) => s.h === h);
    if (!hit || hit.runId) return;
    hit.runId = runId;
    writeTriggerFile(f);
  },
  async release(h) {
    const f = readTriggerFile();
    const seen = f.seen ?? [];
    const i = seen.findIndex((s) => s.h === h && !s.runId);
    if (i === -1) return;
    seen.splice(i, 1);
    writeTriggerFile(f);
  },
};

/** The rows: the database's clock keeps the 24 hours, and the primary key decides a claim. */
const LIVE = `updated_at > now() - interval '${IDEMPOTENCY_TTL_MS / 1000} seconds'`;
let lastIdemPrune = 0;
async function idemQuery(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
  const { db } = await import("./db.ts");
  const pool = db();
  if (!pool) throw new Error("trigger gate: no database");
  return pool.query(text, values);
}
/** Expired marks go, at most every ten minutes per process. */
function pruneIdem(now: number): void {
  if (now - lastIdemPrune <= 10 * 60_000) return;
  lastIdemPrune = now;
  void idemQuery(`DELETE FROM platform_marks WHERE tenant = '' AND kind = 'idem' AND NOT (${LIVE})`, []).catch((err) => cacheMissed("idem-prune", err));
}
const dbSeen: SeenStore = {
  async get(h) {
    const r = await idemQuery(`SELECT data FROM platform_marks WHERE tenant = '' AND kind = 'idem' AND key = $1 AND ${LIVE}`, [h]);
    if (!r.rows[0]) return undefined;
    const d = r.rows[0].data as { runId?: string; t?: string };
    return { h, at: 0, ...(d.t ? { t: d.t } : {}), ...(d.runId ? { runId: d.runId } : {}) };
  },
  async claim(h, now, tenant, runId) {
    // An expired row is taken over as a new claim; a live one answers.
    const r = await idemQuery(
      `INSERT INTO platform_marks (tenant, kind, key, data) VALUES ('', 'idem', $1, $2::jsonb)
       ON CONFLICT (tenant, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
         WHERE NOT (platform_marks.${LIVE})
       RETURNING 1 AS made`,
      [h, JSON.stringify({ ...(tenant ? { t: tenant } : {}), ...(runId ? { runId } : {}) })],
    );
    pruneIdem(now);
    if (r.rows.length) return { dup: false };
    return { dup: true, runId: (await dbSeen.get(h, now))?.runId ?? "" };
  },
  async put(h, now, tenant, runId) {
    // Every way a mark is written prunes: a webhook-only install writes
    // only here (FOL-729, Codex r1).
    pruneIdem(now);
    await idemQuery(
      `INSERT INTO platform_marks (tenant, kind, key, data) VALUES ('', 'idem', $1, $2::jsonb)
       ON CONFLICT (tenant, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [h, JSON.stringify({ t: tenant, ...(runId ? { runId } : {}) })],
    );
  },
  async setRun(h, runId) {
    await idemQuery(
      `UPDATE platform_marks SET data = jsonb_set(data, '{runId}', to_jsonb($2::text)) WHERE tenant = '' AND kind = 'idem' AND key = $1 AND COALESCE(data->>'runId', '') = ''`,
      [h, runId],
    );
  },
  async release(h) {
    await idemQuery(`DELETE FROM platform_marks WHERE tenant = '' AND kind = 'idem' AND key = $1 AND COALESCE(data->>'runId', '') = ''`, [h]);
  },
};

const seenStore = (): SeenStore => (databaseEnabled() ? dbSeen : fileSeen);

// "Have we seen this?" has to be answered atomically across pods, or two
// web pods receiving the same retried delivery both look, both see nothing,
// and both start a run — defeating idempotency exactly when it matters,
// because senders retry in parallel on a timeout. Redis SET NX is that
// answer when the install has Redis; the database's primary key (or, on one
// box, the file this one process writes) when it has not.
/** Redis is configured but did not answer: the claim falls to the database
 *  or the file — logged, so a duplicate run has a trail. */
function cacheMissed(op: string, err: unknown): void {
  opsLog("warn", "trigger_gate.cache_unavailable", { op, error: err instanceof Error ? err.message : String(err) });
}

async function seenBefore(h: string, now: number, runId?: string, tenant?: string): Promise<{ dup: boolean; runId?: string }> {
  // cacheClient, not cache(): the client queues nothing while it connects, so
  // the first claim on a pod that has just started fell to the file (17 Nov 2026).
  const c = await cacheClient();
  const store = seenStore();
  // The fallback is read first and written too, whichever store claims: a
  // key claimed while Redis was away stays claimed when it is back, and one
  // claimed in Redis stays claimed if it goes (Codex r10).
  const before = await store.get(h, now);
  if (before) return { dup: true, runId: before.runId ?? "" };
  if (c) {
    const k = `idem:${h}`;
    try {
      const taken = await c.set(k, runId ?? "", "PX", IDEMPOTENCY_TTL_MS, "NX");
      if (taken === "OK") {
        let mirrored: Awaited<ReturnType<SeenStore["claim"]>>;
        try {
          mirrored = await store.claim(h, now, tenant, runId);
        } catch (err) {
          // The mirror could not be written: the claim is given back, so the
          // caller's failure leaves nothing that answers its retry (Codex r11).
          await c.del(k).catch(() => {});
          throw err;
        }
        // A pod that could not reach Redis claimed it in the database or the
        // file since this one looked: that claim stands, and Redis answers
        // with its run from now on (FOL-729, Codex r1).
        if (mirrored.dup) {
          await c.set(k, mirrored.runId, "PX", IDEMPOTENCY_TTL_MS).catch((err) => cacheMissed("claim-mirror", err));
          return mirrored;
        }
        return { dup: false };
      }
      return { dup: true, runId: (await c.get(k)) ?? "" };
    } catch (err) {
      // Redis unreachable: fall through to the database or the file rather
      // than admit everything or refuse everything.
      cacheMissed("claim", err);
    }
  }
  return store.claim(h, now, tenant, runId);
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
  const hit = await seenStore().get(h, now);
  return hit ? (hit.runId ?? "") : null;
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
   *  its run through startDelivery(), which makes it at most once.
   *  `window`: the throttle window this admission started, for its own
   *  rollbackTrigger when the start fails (FOL-729, Codex r1). */
  | { admit: true; request?: string; window?: TriggerWindow }
  /** Dropped. `reason` is what the caller tells the sender, and what goes in
   *  the log — a hook that answers 200 with no explanation looks broken. */
  | { admit: false; reason: "duplicate" | "throttled" | "quarantined" | "missing-secrets" | "paused" | "halted" | "filtered" | "fenced"; detail: string }
  /** Held. It will fire from the scheduler's tick when the burst stops. */
  | { admit: false; reason: "debounced"; detail: string; firesAt: number };

const UNWRITTEN = Symbol("unwritten");

/** The doors whose held events carry a fingerprint of what they passed. */
const SELECTOR_TAGS = new Set(["previous_run", "storage_event", "watched_content"]);
const DOOR_TAGS = new Set(["webhook_payload", "email", "socket_message", "previous_run", "storage_event", "watched_content"]);

/** A read admitTrigger makes before it writes anything: its failure is
 *  marked, so a caller that can read the delivery again knows nothing was
 *  remembered of it. */
async function beforeAnyWrite<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (err && typeof err === "object") (err as { [UNWRITTEN]?: true })[UNWRITTEN] = true;
    throw err;
  }
}

/** Did admitTrigger fail before writing anything about this delivery? */
export function unwrittenFailure(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { [UNWRITTEN]?: true })[UNWRITTEN]);
}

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
  opts: { occurrenceId?: string; deliveryKey?: string | null; body?: string; tag?: string; fields?: unknown; now?: number; fence?: () => boolean; startsThroughGate?: boolean; /** In/Out S3: the flow's own hooks the door took as run.before hooks, kept with a debounced burst. */ startHooks?: string[]; /** deliveryRevision() of what the door checked; a door's held delivery without one is refused. */ deliveryRevision?: string; /** When the door received it (ms): a burst's newest event is by this. */ arrivedAt?: number; /** FOL-796: the same occurrence asked again after busy run.before hooks: its admission was written down the first time. */ again?: boolean; } = {},
): Promise<Admission> {
  const now = opts.now ?? Date.now();
  const cursor = await beforeAnyWrite(getCursor(tenant, workspace, flow.name));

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
  const halt = pauseOf(await beforeAnyWrite(adminState(tenant)), workspace);
  if (halt) {
    const detail = `${halt.scope === "account" ? "the organization" : "this project"} is paused by ${halt.by}${halt.reason ? ` — ${halt.reason}` : ""}; resume it to run again`;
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
    const v = matchFilter(flow.filter, opts.fields, flow.trigger);
    if (!v.match) {
      const detail = `filter: ${v.reason} — no run started`;
      note("filtered", detail);
      return { admit: false, reason: "filtered", detail };
    }
  }

  // ---- a flow that dedupes and debounces is refused (FOL-686,
  // config/idempotency-with-debounce): check and the deploy refuse it too,
  // so only a copy deployed before the rule gets here. Nothing is folded or
  // started; the sender is told why.
  if (debouncesKeyedDeliveries({ idempotency: flow.idempotency ?? false, debounce: flow.debounce })) {
    note("failed", KEYED_DEBOUNCE_PROBLEM);
    return { admit: false, reason: "quarantined", detail: KEYED_DEBOUNCE_PROBLEM };
  }

  // ---- idempotency: the same delivery is one event, however many times
  // the sender says it.
  // The delivery's run is the claim (FOL-686): its request id is derived
  // from the key, and startDelivery() makes at most one run under it, under
  // the request's fenced lock (run-requests.ts, FOL-482). Here only a quick
  // look, so a redelivery is told so before it counts toward any window;
  // the lock is what decides.
  const keyed = flow.idempotency && opts.deliveryKey ? deliveryRequest(callbackIdentity(tenant, workspace, flow.name), opts.deliveryKey) : undefined;
  // A throttled flow whose caller starts it through startDelivery gets a
  // request of its own: its window is started under the flow's throttle
  // lock with the run, never at admission before the run exists (FOL-729).
  const request = keyed ?? (flow.throttle && !flow.debounce && opts.startsThroughGate ? `thr.${crypto.randomBytes(12).toString("hex")}` : undefined);
  if (keyed) {
    const handled = await deliveryHandled(tenant, workspace, flow.name, opts.deliveryKey!, keyed);
    if (handled) {
      const detail = `already handled this ${flow.idempotency}${handled !== true ? ` (run ${handled})` : ""} — no run started`;
      note("duplicate", detail);
      return { admit: false, reason: "duplicate", detail };
    }
  }

  // ---- disable_after: a flow that only fails stops being fired.
  // Without one, a flow that has never worked stops after the same failure
  // three times.
  const standing = await flowStanding(tenant, workspace, flow.name, now, cursor);
  // Never a once: its one moment is already consumed, a refusal would lose it.
  const same = flow.disableAfter || flow.trigger === "once" ? null : await sameFailures(tenant, workspace, standing).catch(() => null);
  const quarantine = quarantineReason(tenant, workspace, flow) ?? same?.detail ?? null;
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
            fa: { headline: `⛔ فلو «${flow.name}» خاموش شد`, detail: "این فلو چند بار پشت سر هم ناموفق بود و دیگر خودکار اجرا نمی‌شود. مشکل را برطرف کنید و یک بار خودتان اجرایش کنید؛ اگر کامل شود، دوباره خودکار اجرا می‌شود." },
            flow: flow.name,
          }),
        )
        .catch(() => false);
    }
    // Its three failures may be from before this rule, or from a worker that
    // died: the owner is mailed here too, once by the same mark. Not only when
    // announced: a mail that was refused drops the mark and is tried again.
    if (same && !standing.marks["flow-off"]) void import("./failure-mail.ts").then(({ mailFlowOff }) => mailFlowOff(tenant, workspace, flow, same.run)).catch(() => false);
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
            fa: { headline: `⏸ فلو «${flow.name}» کارش را تمام کرد و متوقف شد`, detail: "شرطی که برای پایان این فلو گذاشته‌اید (pause_when) برقرار شد. برای همین دیگر خودکار اجرا نمی‌شود. هر وقت کار تازه‌ای بود، یک بار خودتان اجرایش کنید؛ اگر این بار آن شرط برقرار نشود، دوباره خودکار اجرا می‌شود." },
            flow: flow.name,
            runId: pause.runId,
          }),
        )
        .catch(() => false);
    }
    return { admit: false, reason: "paused", detail: pause.detail };
  }

  // ---- secrets: a flow that has never worked is not started without the
  // keys it says it needs; the run could only fail. One that worked once
  // starts as before: a secret it lacks may be one it does without.
  const missing = await missingSecrets(tenant, workspace, flow, standing);
  if (missing.length) {
    note("missing-secrets", `not started: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set. Add ${missing.length === 1 ? "it" : "them"} in the project's secrets and it starts at its next trigger`);
    // Told once per set of names, by one worker, never per tick.
    let announce = false;
    try {
      announce = await claimFlowMark(tenant, workspace, flow.name, "flow-secrets", { missing });
    } catch {
      // Not told this time; the trigger log and the flow's page say it.
    }
    if (announce) {
      void Promise.all([
        import("../../foldrun-core/src/notify.ts").then(({ sendPlainNotification }) =>
          sendPlainNotification(tenant, workspace, {
            event: "quarantined",
            headline: `\u26d4 ${flow.name} is not starting: secrets are missing`,
            detail: `${missing.join(", ")} not set; add ${missing.length === 1 ? "it" : "them"} in the project's secrets and it starts at its next trigger`,
            fa: { headline: `⛔ فلو «${flow.name}» اجرا نمی‌شود: سکرت کم دارد`, detail: `این سکرت‌ها ثبت نشده‌اند:\n\n${missing.map((n) => `  ${n}`).join("\n")}\n\nآن‌ها را در سکرت‌های پروژه ثبت کنید تا فلو در نوبت بعدی اجرا شود.` },
            flow: flow.name,
          }),
        ),
        import("./failure-mail.ts").then(({ mailMissingSecrets }) => mailMissingSecrets(tenant, workspace, flow, missing, now)),
      ]).catch(() => false);
    }
    // The sender may be anyone with the hook's URL: no names.
    return { admit: false, reason: "missing-secrets", detail: "this flow needs secrets that are not set yet — no run started" };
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

  // ---- throttle: a floor between two runs. Read under the flow's throttle
  // lock, which a start made through the gate holds until its run is made or
  // refused (withinThrottle): a delivery that arrives meanwhile waits for
  // that answer, never reading a window whose run may not come (FOL-729).
  // A caller that starts the run itself has its window started here, under
  // the same lock, so two admissions at once cannot both pass.
  let claimed: TriggerWindow | null = null;
  if (flow.throttle) {
    const claims = !request && !flow.debounce;
    // Only the window's own write may have landed: a lock that was not
    // taken, or a read under it that failed, wrote nothing, and is marked so
    // an event stream reads the event again (FOL-729, Codex r1).
    let writing = false;
    const last = await underThrottleLock(tenant, workspace, flow.name, async () => {
      const last = (await getCursor(tenant, workspace, flow.name)).lastRunAt ?? 0;
      if (last + flow.throttle! * 1000 - now > 0) return last;
      if (claims) {
        writing = true;
        await patchCursor(tenant, workspace, flow.name, { lastRunAt: now });
        claimed = { wrote: now, prev: last || null };
      }
      return null;
    }).catch((err: unknown) => {
      if (!writing && err && typeof err === "object") (err as { [UNWRITTEN]?: true })[UNWRITTEN] = true;
      throw err;
    });
    if (last !== null) {
      if (dirty) await patchCursor(tenant, workspace, flow.name, { quarantinedAt: null });
      const detail = `throttle: ${flow.throttle}s — the last run of this flow started ${Math.round((now - last) / 1000)}s ago`;
      note("throttled", detail);
      return { admit: false, reason: "throttled", detail };
    }
  }

  // ---- debounce: wait for the burst to stop, then fire once.
  if (flow.debounce) {
    if (dirty) await patchCursor(tenant, workspace, flow.name, { quarantinedAt: null });
    // FOL-595: a burst merges events from any number of causes, so the run
    // it becomes is unattributed — never one member's by a race. Folded in
    // atomically (Codex r9). Never a keyed delivery: a flow that dedupes
    // does not debounce (config/idempotency-with-debounce, refused above).
    // A held connection's holder that let go writes no burst (FOL-686): its
    // fence is asked by the write itself, after every await (FOL-729).
    // A delivery checked against a door a deploy (or a rotation) has since
    // changed must not join the burst: as the newest event it would replace
    // a delivery that passed the new door, and the scheduler would drop both
    // (Codex). The sender is asked to send it again, to the door as it is now.
    // A chained, storage or watched delivery: its selectors are the flow it was matched to.
    if (!opts.deliveryRevision && SELECTOR_TAGS.has(opts.tag ?? "")) opts = { ...opts, deliveryRevision: selectorRevision(flow) };
    if (DOOR_TAGS.has(opts.tag ?? "")) {
      // No record of what it passed: held, it would replace a checked
      // delivery and the scheduler would drop both (Codex). Asked again.
      if (!opts.deliveryRevision) {
        const err = Object.assign(new Error(`${flow.name}: this delivery carries no record of the door checks it passed — send it again`), { status: 503, code: "door_changed" });
        (err as { [UNWRITTEN]?: true })[UNWRITTEN] = true;
        throw err;
      }
      let current: Awaited<ReturnType<typeof doorRevisionNow>> | null = null;
      try {
        const deployed = readFlow(tenant, workspace, flow.name);
        current = deployed ? await doorRevisionNow(tenant, workspace, deployed, opts.tag!) : null;
      } catch {
        current = null;
      }
      if (!current || !("revision" in current) || current.revision !== opts.deliveryRevision) {
        const err = Object.assign(new Error(`${flow.name}: the flow's door changed while this delivery was checked — send it again`), { status: 503, code: "door_changed" });
        (err as { [UNWRITTEN]?: true })[UNWRITTEN] = true;
        throw err;
      }
    }
    const merged = await mergeBurst(tenant, workspace, flow.name, {
      firesAt: now + flow.debounce * 1000,
      // When the door received it, before its own checks awaited (Codex).
      // (A reading from the future is a broken clock: now instead.)
      arrivedAt: typeof opts.arrivedAt === "number" && Number.isFinite(opts.arrivedAt) && opts.arrivedAt <= now + 1000 ? opts.arrivedAt : now,
      body: (opts.body ?? "").slice(0, 20_000),
      tag: opts.tag ?? "event",
      ...(opts.startHooks ? { startHooks: opts.startHooks } : {}),
      // Each door hands the fingerprint of the checks it ran, never worked
      // out here after them (Codex). A burst without one is refused at fire.
      ...(opts.deliveryRevision ? { deliveryRevision: opts.deliveryRevision } : {}),
    }, opts.fence, opts.occurrenceId);
    if (!merged) return { admit: false, reason: "fenced", detail: "the connection that asked is no longer held here — nothing written" };
    cursor.pending = merged.pending;
    const detail = `debounce: ${flow.debounce}s — held, and fires once the events stop`;
    note("debounced", detail);
    return { admit: false, reason: "debounced", detail, firesAt: cursor.pending.firesAt };
  }

  // A keyed delivery's window starts when its run is made (noteRunStarted),
  // not here: a start that died after admission would otherwise throttle
  // its own retry and drop it (FOL-686, Codex r8).
  const opens = !request && !claimed;
  if (opens || dirty) await patchCursor(tenant, workspace, flow.name, { ...(opens ? { lastRunAt: now } : {}), ...(dirty ? { quarantinedAt: null } : {}) });
  if (!opts.again) note("started", "");
  if (request) return { admit: true, request };
  // The window this admission started, for its own rollback alone (Codex r1).
  const window: TriggerWindow = claimed ?? { wrote: now, prev: cursor.lastRunAt ?? null };
  return { admit: true, window };
}


/** A delivery's request id: derived from the flow and the key, so every copy
 *  of one delivery names the same run (run-requests.ts). Scoped to the
 *  project by the request's own key. */
export function deliveryRequest(flow: string, deliveryKey: string): string {
  return `dlv.${crypto.createHash("sha256").update(`${flow}\n${deliveryKey}`).digest("hex").slice(0, 40)}`;
}

/** Already handled: its run made (the run id, when known), or claimed by the
 *  gate as it was before FOL-686. A read error is not "absent": it throws,
 *  and the delivery fails rather than starting a second run. */
async function deliveryHandled(tenant: string, workspace: string, flow: string, deliveryKey: string, request: string): Promise<string | true | null> {
  // Claimed by the gate as it was before FOL-686 (or by markLegacy), inside its 24 hours.
  const legacy = await claimOf(hash(`${keyOf(tenant, workspace, callbackIdentity(tenant, workspace, flow))}/${deliveryKey}`), Date.now());
  // This delivery's own start in progress (holdLegacy) is decided under its lock.
  if (legacy !== null && legacy !== makingMark(request)) return legacy || true;
  const { requestRowsKept, requestRow } = await import("./run-requests.ts");
  // Without the database the run records are the only answer, and a record
  // is visible before its run is queued (and taken back if that fails): only
  // startOnce, under the request's lock, may read them (Codex r9).
  if (!requestRowsKept()) return null;
  const row = await requestRow(tenant, workspace, request);
  // Reserved and not made is a start in progress (or one that died): the
  // start's own lock decides, so it is not answered here.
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
  // A throttled start with no key of its own (`thr.<random>`): no copy of it
  // can come again under this id, so there is nothing to look up — its run
  // is made under the throttle lock alone, never after a scan of the
  // workspace's run history (FOL-729, Codex r1).
  if (request.startsWith("thr.") && !deliveryKey && flow.throttle) {
    const { newRunId } = await import("../../foldrun-core/src/runner.ts");
    return { made: await withinThrottle(tenant, workspace, flow, () => create(newRunId())) };
  }
  const { startOnce } = await import("./run-requests.ts");
  let held = false;
  let r: import("./run-requests.ts").StartOnce;
  try {
    r = await startOnce(
      tenant,
      workspace,
      request,
      { flow: flow.name, contextId: null, test: false, customer: null },
      flow.throttle ? (id) => withinThrottle(tenant, workspace, flow, () => create(id)) : create,
      // A pod still on the version before FOL-686 that claimed it first, read
      // again under the lock (Codex r13) — and claimed here in the same step,
      // so one that asks while this run is being made is told it is taken
      // (FOL-729: it could win its SET NX after this check).
      async () => {
        if (deliveryKey) {
          const legacy = await holdLegacy(tenant, workspace, flow.name, deliveryKey, request);
          if (legacy !== null) return { gone: legacy };
          held = true;
        }
        return null;
      },
    );
  } catch (err) {
    // A start that left its run for the reconciler (queue.ts runLeftBy):
    // the key names that run. Otherwise the hold stays as it is — never
    // deleted: a failed start may still be made by its recovery, and a
    // retry under the same request may hold the same mark by now (Codex
    // r1). New pods take the mark as their own; an old pod starts nothing.
    const left = (err as { runLeft?: unknown } | null)?.runLeft;
    if (held && deliveryKey && typeof left === "string" && left) await markLegacy(tenant, workspace, flow.name, deliveryKey, left);
    throw err;
  }
  if (deliveryKey && ("made" in r || "replayed" in r)) await markLegacy(tenant, workspace, flow.name, deliveryKey, "made" in r ? r.made.id : r.replayed.id);
  return r;
}

/** The `idem:` value a start in progress holds: not a run id, and its own
 *  request's, so a recovery of the same start takes it as its own. A pod
 *  before FOL-686 reads any value as "seen" and starts nothing. */
const makingMark = (request: string) => `making:${request}`;

/** Claim the delivery's `idem:` key (Redis) for this start, as the gate before
 *  FOL-686 would: null when it is ours now, else the value another holds (a
 *  run id, or "" for a claim with none). Without Redis, the read alone: a pod
 *  before FOL-686 kept its claims in its own memory or this box's file, and
 *  neither is shared with a rolling deploy's other pods. */
async function holdLegacy(tenant: string, workspace: string, flow: string, deliveryKey: string, request: string): Promise<string | null> {
  const h = hash(`${keyOf(tenant, workspace, callbackIdentity(tenant, workspace, flow))}/${deliveryKey}`);
  const mark = makingMark(request);
  const c = await cacheClient();
  if (c) {
    try {
      const k = `idem:${h}`;
      if ((await c.set(k, mark, "PX", IDEMPOTENCY_TTL_MS, "NX")) === "OK") {
        // The fallback store may still hold an old claim made while Redis was away.
        const before = await seenStore().get(h, Date.now()).catch(() => undefined);
        if (!before) return null;
        await c.del(k).catch(() => {});
        return before.runId ?? "";
      }
      const v = await c.get(k);
      if (v === mark) return null;
      if (v !== null) return v;
    } catch (err) {
      cacheMissed("legacy-hold", err);
    }
  }
  const legacy = await claimOf(h, Date.now());
  return legacy === mark ? null : legacy;
}


/** The delivery as the gate before FOL-686 claimed it (its `idem:` key, or
 *  the file's entry), for 24 hours: a pod still on that version during a
 *  rolling deploy then answers its copy as a duplicate, and a single machine
 *  keeps a deleted run's delivery handled for its window, as it did (Codex
 *  r12). Best effort: the run or the burst is the claim. */
async function markLegacy(tenant: string, workspace: string, flow: string, deliveryKey: string, runId: string): Promise<void> {
  const h = hash(`${keyOf(tenant, workspace, callbackIdentity(tenant, workspace, flow))}/${deliveryKey}`);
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
    await seenStore().put(h, Date.now(), tenant, runId);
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
  return underThrottleLock(tenant, workspace, flow.name, async () => {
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
      // A start that left its run for the reconciler (queue.ts runLeftBy)
      // keeps its window: that run will go, and a retry inside the window is
      // throttled rather than made a second time (FOL-729, Codex r1).
      const left = (err as { runLeft?: unknown } | null)?.runLeft;
      if (!(typeof left === "string" && left)) await restoreLastRun(tenant, workspace, flow.name, now, last || null).catch((e) => cacheMissed("throttle-restore", e));
      throw err;
    }
  });
}

/** One flow's throttle decisions, one at a time across pods (flow-admission.ts). */
async function underThrottleLock<T>(tenant: string, workspace: string, flow: string, fn: () => Promise<T>): Promise<T> {
  const { withAdmissionLock } = await import("./flow-admission.ts");
  return withAdmissionLock(JSON.stringify(["throttle", tenant, workspace, flow]), fn);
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
    await seenStore().setRun(h, runId);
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
    await seenStore().release(h);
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
  opts: { deliveryKey?: string | null; reason?: string; code?: string; window?: TriggerWindow; /** FOL-796: false for a start that will be asked again (busy hooks): its window is given back, nothing is written to its history yet. */ record?: false } = {},
): Promise<void> {
  try {
    // Nothing to release for a start made through the gate (a keyed
    // delivery, a throttled one): its run is the claim, a start that failed
    // left no run (queue.ts undoes one it could not queue), and its window
    // was given back under the throttle lock (withinThrottle). Otherwise the
    // window the failed admission started (its own token, never another's:
    // Codex r1) is put back as it was, and only while it is still the one it
    // wrote: a newer run's floor stays (FOL-729; it was cleared outright).
    const claim = opts.window;
    if (claim && !(flow.idempotency && opts.deliveryKey)) {
      await restoreLastRun(tenant, workspace, flow.name, claim.wrote, claim.prev);
    }
    if (opts.record === false) return;
    recordTriggerEvent(tenant, workspace, {
      t: new Date().toISOString(),
      flow: flow.name,
      trigger: flow.trigger,
      // The account's waiting cap is its own outcome (FOL-100): the page
      // says "too many runs waiting", not "could not start".
      outcome: failedOutcome(opts.code),
      // Read on the triggers page, in the organization's brand. A run.before hook's reason is the customer's own words.
      detail: opts.reason === undefined ? "the run could not be started" : opts.code === "start_refused" ? opts.reason : await sayToTeamOrAsIs(opts.reason, tenant),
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
/** What a delivery to `flow` through the door named by `tag` is checked
 *  against now (In/Out S3): the webhook door's full fingerprint, delivery
 *  hooks and run.before/webhook.before split included; the email and stream doors'
 *  own settings. Compared at fire with what a burst's delivery passed. */
export async function doorRevisionNow(tenant: string, workspace: string, flow: FlowInfo, tag: string): Promise<{ revision: string } | { unreadable: string }> {
  if (tag === "webhook_payload") return webhookDeliveryRevisionNow(tenant, workspace, workspaceDir(tenant, workspace), libraryDir(tenant), flow);
  if (tag === "email") return { revision: emailDeliveryRevisionNow(tenant, workspace, flow) };
  if (tag === "socket_message") return { revision: await (await import("./socket-triggers.ts")).socketRevisionNow(tenant, workspace, flow) };
  if (tag === "previous_run" || tag === "storage_event" || tag === "watched_content") return { revision: selectorRevision(flow) };
  return { unreadable: `no door for ${tag}` };
}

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
 * (`brst.<id>`, run-requests.ts startOnce). Then it is let go. A tick that stops at any point leaves the
 * taken burst to the next, which makes nothing twice and credits only what
 * the run was made from; events folded in meanwhile are the next burst.
 * "skipped": another tick took it, or another is still being started.
 * "pending": the project's records are still files mid-import.
 */
export async function fireBurst(
  b: DueBurst,
  create: (id: string, request: string, burst: { body: string; tag: string; count: number; startHooks?: string[] | null; deliveryRevision?: string | null }) => Promise<RunRecord>,
  now = Date.now(),
): Promise<"made" | "replayed" | "gone" | "pending" | "skipped"> {
  const taken = b.firing ? b.pending : await sealBurst(b.tenant, b.workspace, b.flow, b.pending, now);
  if (!taken?.id) return "skipped";
  const { startOnce } = await import("./run-requests.ts");
  const request = `brst.${taken.id}`;
  let r: Awaited<ReturnType<typeof startOnce>>;
  try {
    r = await startOnce(
      b.tenant,
      b.workspace,
      request,
      { flow: b.flow, contextId: null, test: false, customer: null },
      (id) => create(id, request, { body: taken.body, tag: taken.tag, count: taken.count, ...(taken.startHooks ? { startHooks: taken.startHooks } : {}), ...(taken.deliveryRevision ? { deliveryRevision: taken.deliveryRevision } : {}) }),
      // Still the burst being started, read again under its lock: a stalled
      // tick never starts one another tick has let go meanwhile (Codex r14).
      async () => ((await getCursor(b.tenant, b.workspace, b.flow)).pending?.firing?.id === taken.id ? null : { gone: "" }),
    );
  } catch (err) {
    // What was taken, for a caller that drops it on a final refusal (dropBurst).
    if (err && typeof err === "object") (err as { burst?: Pending }).burst = taken;
    throw err;
  }
  if ("pending" in r) return "pending";
  await takeBurst(b.tenant, b.workspace, b.flow, taken);
  return "made" in r ? "made" : "replayed" in r ? "replayed" : "gone";
}

/** Let go of a burst that will not be started (its flow is gone, or its
 *  start was refused): taken first, so what it held is said in one place. */
export async function dropBurst(b: DueBurst, taken?: Pending): Promise<boolean> {
  // Taken by this tick's fireBurst (the refusal carries it) or an earlier one: let go by its id.
  if (taken && (await takeBurst(b.tenant, b.workspace, b.flow, taken))) return true;
  if (await takeBurst(b.tenant, b.workspace, b.flow, b.pending)) return true;
  // Only the burst as read: one that gained an event since waits a tick.
  const sealed = await sealBurst(b.tenant, b.workspace, b.flow, b.pending, Date.now(), true);
  return sealed ? takeBurst(b.tenant, b.workspace, b.flow, sealed) : false;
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

/** The secrets an unproven flow lacks. Empty when it is proven, when the vault
 *  or a file could not be read (it starts, as before), and for `trigger:
 *  once`: its one moment is spent by asking, so it would never run. */
async function missingSecrets(tenant: string, workspace: string, flow: FlowInfo, standing: FlowStanding): Promise<string[]> {
  if (standing.proven || flow.trigger === "once") return [];
  const { flowSecretsReader } = await import("../../foldrun-core/src/runner.ts");
  const missing = flowSecretsReader(tenant, workspace)(flow)?.missing;
  // Told again if the same names go missing again.
  if (missing && !missing.length && standing.marks["flow-secrets"]) await dropFlowMarks(tenant, workspace, flow.name, ["flow-secrets"]).catch(() => {});
  return missing ?? [];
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
    const identity = callbackIdentity(tenant, workspace, flow);
    if (port) return port.runRecent(tenant, workspace, identity, RECENT_FILES, true);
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
      if (out.length >= RECENT_FILES || (cached !== undefined && cached !== identity)) continue;
      let run: RunRecord;
      try {
        run = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as RunRecord;
      } catch {
        continue; // mid-write or torn: not remembered, read again next time
      }
      const id = run.flowIdentity ?? run.flow;
      seen.set(name, id);
      if (id === identity) out.push(run);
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
export async function noteRunStarted(tenant: string, workspace: string, run: string | RunRecord, now = Date.now()): Promise<void> {
  await withDeliveryFence(tenant, workspace, async () => {
    const flow = typeof run === "string" ? run : recordedFlowName(tenant, workspace, run);
    if (flow === null) return;
    await noteFirstStart(tenant, workspace, flow);
    await patchCursor(tenant, workspace, flow, { lastRunAt: now });
  });
}

/** For tests: nothing remembered about any flow. */
export async function resetTriggerState(): Promise<void> {
  await resetFlowState();
}
