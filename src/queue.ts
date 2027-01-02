import { recordedFlowName, runFlowIdentities } from "../../foldrun-core/src/flow-identity.ts";
import { syncDirectory } from "../../foldrun-core/src/sync-directory.ts";
import { accountNameRetired, retiredNameError } from "./retired-names.ts";
import { cleanupRecordOwner, writeFileWhole } from "./data-lock.ts";
import { readCompute } from "../../foldrun-core/src/resources.ts";
import { capRefusal, resolveCaps } from "../../foldrun-core/src/caps.ts";
import { launchBudgetOf, runBudgetOverride } from "../../foldrun-core/src/run-budget.ts";
// The run queue. A job is a file; claiming it is renaming it. That is the
// whole mechanism, and it is chosen to match how everything else here works:
// the run record on disk is already the source of truth for a run's state,
// so the queue only has to remember one thing the record cannot — that
// nobody is driving this run yet.
//
// Layout, under dataRoot():
//
//   queue/
//   ├── pending/<startedMs>-<tenant>.json     waiting for a worker
//   └── claimed/<startedMs>-<tenant>.json     a worker is driving it
//
// rename() within one filesystem is atomic, so two workers racing for the
// same job cannot both win: one rename succeeds, the other throws ENOENT and
// moves on. There are no locks, no leases and no heartbeats — this queue
// serves one host, and on that host a claimed job whose worker died is
// recovered by the only sweep that can be wrong about it: the one at boot,
// before any worker has started. (Multi-host is a different product tier and
// a different queue.)
//
// The timestamp prefix makes a plain directory listing FIFO. The tenant in
// the name is cosmetic — the job body is authoritative.

import { WORKSPACES_DIRS } from "../../foldrun-core/src/layout.ts";
import { SWEEP_PER_CALL, sweepExpiredApiFiles } from "../../foldrun-core/src/api-files.ts";
import { flowStartHooks, type AutoStart } from "../../foldrun-core/src/start-hooks.ts";
import { autoStartCheck } from "./start-check.ts";
import { runInsertOn, workspaceOnFiles } from "./records-pg.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { inProcessClaimRefusal } from "./in-process-trust.ts";
import { assertProjectMoveAccess } from "./project-move-fence.ts";
import { assertAccountActive, assertNotPaused, adminState, pauseOf } from "./admin.ts";
import { noteNewHosts } from "./host-watch.ts";
import { exportRunTrace } from "./otel-export.ts";
import { pruneRunEvents, recordClaimed, recordEnqueued, recordRunEnded, sweepRunEvents } from "./run-events.ts";
import { answerSessionTurn, sweepSessionTurns } from "./session-turns.ts";
import { ensureBaseline, headRevision } from "../../foldrun-core/src/history.ts";
import { syncFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";
import { mirrorOn } from "../../foldrun-core/src/mirror-base.ts";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { resolveAgentPath } from "../../foldrun-core/src/confine.ts";
import { compactionNow, conversationSummariesSupported, type RunContext, type RunInput, type SessionMessage } from "../../foldrun-core/src/conversation.ts";
import { holdRunInputs, sweepHeldInputs, MissingInput, type RunInputFile } from "../../foldrun-core/src/storage.ts";
import { admitCustomerStart, withinOpenRuns } from "./customers.ts";
import { pinSnapshotToRun, SnapshotRefused } from "./snapshots.ts";
import {
  accountDir,
  workspaceDir,
  listTenants,
  listWorkspaces,
  listRunSummaries,
  listFlows as listWorkspaceFlows,
  REMOVED_SETTINGS,
  readRun,
  runStamp,
  writeRunIfUnchanged,
  deleteRun,
  runUpdatedMs,
  writeRun,
  writeRunAsync,
  summarizeRun,
  type FlowStep,
  type RunRecord,
  isSplicedRecord, rewindReachableSteps,
  markerPresent,
  whenRowsPath,
} from "../../foldrun-core/src/store.ts";
import {
  loadFlow, createFlowRun, buildFlowRun, launchCaps, launchAllowedHosts, launchBudgetCeiling, newRunId, driveRun, drivingRuns, runNeedsOf, unknownRunNeeds, disarmRunLengthTimers,
  saysUntilMarker,
} from "../../foldrun-core/src/runner.ts";
import { killRunSandboxes } from "../../foldrun-core/src/run-container.ts";
import { drivenUnder, notDriven } from "./collect-mark.ts";
import { deleteRunPodsAsync, detachFromRunPods, killRunPods } from "./run-k8s.ts";
import { beginSettlement, redriveUnsettled, settleRun } from "./settle.ts";
import { pruneAuditLog, pruneRunHistory, runRetentionCutoff } from "./retention.ts";
import { forgetStaleWaitlistOrigins } from "./signup-seats.ts";
import { withHousekeeping } from "./housekeeping.ts";
import { SETTLE_EVERY_MS, settleAlone, settleTurns } from "./settle-turns.ts";
import { billingMetrics } from "./billing-metrics.ts";
import { egressUrl, renewEgressLeases, startEgressProxy } from "./egress-proxy.ts";
import { sendRunNotification } from "../../foldrun-core/src/notify.ts";
import { noteFlowRunEnd } from "./failure-mail.ts";
import { fireChainedFlows } from "../../foldrun-core/src/triggers.ts";
import { accountCodeSessions, accountCompute, accountConcurrency, accountPriority, accountWeight, assertWaitingRoom, isCodeTurn, priorityWeight } from "./limits.ts";
import { billing } from "./billing.ts";
import { abortReservation, bindReservation, bindReservationOn, heldUsd, releaseReservation, reserveAdmission, sweepReservations } from "./reservations.ts";
import { sayToTeam } from "./brand-words.ts";
import { BillingRefusal, dispatchRefusal } from "./entitlement.ts";
import { accountUsage } from "./usage.ts";
import { noteRunStarted } from "./trigger-gate.ts";
import { databaseEnabled, orm, tx, poolStats, resetPool, type Db } from "./db.ts";
import { activeBatchCalls, tickMessageBatches } from "./message-batches.ts";
import { backoffTick } from "./backoff-tick.ts";
import { dbFailureReason } from "./db-failure.ts";
import { queue as queueTable } from "./schema.ts";
import { anyLeaseHeld, cacheEnabled, leaseHeld, leaseOwner, releaseLease, takeLease } from "./cache.ts";
import os from "node:os";
import crypto from "node:crypto";
import { lockFileForProcess } from "../../foldrun-core/src/secrets.ts";
import { COLLECT_DEATHS_MAX, deadClaimBackDb,
  claimNextDb,
  accountQueueTopDb,
  topOf,
  type AccountQueueTop,
  claimedCountDb,
  claimedRunsDb,
  setWaitingCapDb,
  waitingCapsDb,
  jobCountDb,
  queuedRunIdsDb,
  touchClaimDb,
  claimedRowsDb,
  enqueueDb,
  handBackDb,
  lineUpDb,
  recoverStaleDb,
  releaseDb,
  removeDb,
  statsDb,
  takeJobDb,
  jobExistsDb,
} from "./queue-db.ts";
import { setting, settingText } from "./settings.ts";
import { pruneA2aTasks } from "./a2a-tasks.ts";
import { pruneRunRequests, withRequestLock } from "./run-requests.ts";
import { runOfRequest } from "./run-lookup.ts";
import { markGet, markPut, markDelete, marksInDatabase } from "./marks.ts";
import { bindSessionMessages, freeStrandedMessages } from "./session-messages.ts";
import { pruneInboxReads } from "./code-sessions.ts";

export interface QueueJob {
  tenant: string;
  workspace: string;
  runId: string;
  modelOverride?: string | null;
  tags?: string[];
  /** Claimable only from this ISO time — how a `wait:` parks in the queue
   *  instead of in a process. */
  notBefore?: string;
  /** On a claimed job: workers that died in a row collecting its files. */
  collectDeaths?: number;
}

/** A refusal the API answers with its own status (errorStatus reads
 *  `status`): a missing run is a 404 and a run in the wrong state a 409,
 *  as the sibling routes answer — not every refusal a 400 (30 Oct 2026). */
function refusal(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/** FOL-695: a held run is queued only while the operator's switch is on
 *  (runs.held_hosts) — every way in: a start, a start from a later step, a
 *  re-run, a compaction turn. Off, a worker from before held runs may be
 *  serving, and would run it unheld (Codex r4). */
export class HeldRunsOff extends Error {
  readonly status = 409;
  readonly code = "held_runs_off";
  constructor() {
    super("allowedHosts: this install has not turned on runs held to their own hosts (admin console → Runs held to their own hosts) — nothing was started");
  }
}
function assertHeldRunsOn(list: string[] | undefined): void {
  if (list !== undefined && setting("runs.held_hosts") !== true) throw new HeldRunsOff();
}

function queueDir(state: "pending" | "claimed") {
  return path.join(dataRoot(), "queue", state);
}

// Two enqueues in the same millisecond used to sort by the run id's random
// suffix, so "first in, first out" was a coin toss on a fast box — the deploy
// gate caught it, the dev laptop never had. A per-process sequence after the
// milliseconds settles the tie in the order the calls were made. Nothing
// parses the prefix (readers match `-${runId}.json`; claiming sorts the
// names), so it is wider and nothing else changes. Across processes a
// same-millisecond order was never defined and still is not.
let enqueueSeq = 0;
function jobFileName(job: QueueJob) {
  // Millisecond prefix for FIFO ordering, sequence for ties, runId for
  // uniqueness (it already carries its own randomness). Re-enqueueing the
  // same run overwrites any pending file for it — see await enqueue().
  enqueueSeq = (enqueueSeq + 1) % 1_000_000;
  const ms = Date.now().toString().padStart(14, "0");
  return `${ms}${String(enqueueSeq).padStart(6, "0")}-${job.runId}.json`;
}

/**
 * Runs of this tenant executing right now, not counting the one asking.
 * On the database: its claimed rows, one indexed count — a claim IS a run
 * being driven, on whichever worker. On the file store: status running on
 * disk, which is the record the one process agrees with itself on. This
 * used to parse every run file of the account on every claim.
 */
async function countRunning(tenant: string, exceptRunId: string): Promise<number> {
  if (databaseEnabled()) return claimedCountDb(tenant, exceptRunId);
  let n = 0;
  for (const ws of listWorkspaces(tenant)) {
    for (const r of listRunSummaries(tenant, ws.name)) if (r.status === "running" && r.id !== exceptRunId) n += 1;
  }
  return n;
}

/** The account's cloud koder turns that hold a slot now, other than one
 *  run (FOL-713 step 6, slice 2): claimed jobs on Postgres, as countRunning
 *  counts them; running records without a database. */
export async function countRunningCodeTurns(tenant: string, exceptRunId: string): Promise<number> {
  let n = 0;
  if (databaseEnabled()) {
    for (const j of await claimedRunsDb(tenant, exceptRunId)) {
      const r = readRun(tenant, j.workspace, j.runId);
      if (r && isCodeTurn(r)) n += 1;
    }
    return n;
  }
  for (const ws of listWorkspaces(tenant)) {
    for (const s of listRunSummaries(tenant, ws.name)) {
      if (s.status !== "running" || s.id === exceptRunId) continue;
      const r = readRun(tenant, ws.name, s.id);
      if (r && isCodeTurn(r)) n += 1;
    }
  }
  return n;
}

/** What the account runs now, as the work-at-once limits count it (the
 *  plan limits' "in use"): its runs holding a slot, and the cloud koder
 *  turns among them. */
export async function runningWorkCounts(tenant: string): Promise<{ runs: number; codeTurns: number }> {
  return { runs: await countRunning(tenant, ""), codeTurns: await countRunningCodeTurns(tenant, "") };
}

/** How much of the balance is held against runs admitted and not settled:
 *  the sum of their reservations. The number the wallet shows as "held",
 *  so a balance lower than the last top-up has a reason. */
export async function heldForRunsUsd(tenant: string): Promise<number> {
  return Number((await heldUsd(tenant)).usd.toFixed(2));
}

/**
 * The money gate, the account's `budget:` and the workspace's, judged and
 * HELD in one transaction (reservations.ts) — then the record, then the
 * hold bound to it. If the record cannot be written the hold is dropped,
 * so a crash between the two never keeps an account's money for a run
 * that does not exist. `assertAccountActive` stays outside: a suspended
 * account is refused before any money is read.
 */
async function admit<T extends RunRecord>(tenant: string, workspace: string, flow: string | null | undefined, create: () => T, customer?: string, payer?: string | null, beforeAdmit?: () => Promise<void>): Promise<T> {
  // FOL-168: a run for an end customer is admitted only while that customer
  // has room (its open runs, counted from the records under one lock).
  if (customer) return withinOpenRuns(tenant, customer, () => admitNow(tenant, workspace, flow, create, payer ?? null, beforeAdmit));
  return admitNow(tenant, workspace, flow, create, payer ?? null, beforeAdmit);
}

async function admitNow<T extends RunRecord>(tenant: string, workspace: string, flow: string | null | undefined, create: () => T, payer: string | null = null, beforeAdmit?: () => Promise<void>): Promise<T> {
  // The account's most runs waiting (FOL-100): refused before any money is
  // held or any record written. Every new run comes through here — a
  // person's, a key's, a schedule's, a hook's, a chain's, an eval's, a
  // re-run; a run already admitted coming back to the queue (a resume, a
  // hand-back) never does.
  await assertWaitingRoom(tenant, databaseEnabled() ? () => jobCountDb(tenant) : undefined);
  // The prices it starts under (30 Oct 2026), taken before its hold, so the
  // payer rule stamped on it (FOL-784) is the one the hold was judged by,
  // not one a settings change made while a run.before hook ran (Codex review).
  // Stamped with the cloud's payer rule for this team (S8, cloudPayerMark).
  const snapshot = billing().priceSnapshot?.(tenant) ?? null;
  // FOL-595: the member it is admitted for, on the hold (recorded only).
  const hold = await reserveAdmission(tenant, workspace, flow, payer, billing().claudeOnlyAt?.(snapshot));
  let run: T;
  try {
    // In/Out S3: the run.before hooks, after every refusal of foldrun's own (a
    // suspended account, a paused project, a full waiting room, overlap, no
    // funds or a spent budget — the hold just taken) and before the record
    // is written: customer code never runs for a start that could not go,
    // and a refusal lets the hold go below (Codex S3 r3).
    if (beforeAdmit) await beforeAdmit();
    run = create();
  } catch (err) {
    await abortReservation(tenant, hold, null).catch(() => {});
    throw err;
  }
  // The prices taken above: stamped and written before it is bound or
  // queued, so its settlement and its `budget:` read the figures in force at
  // admission — an operator's price change reaches the next run, never one
  // already going.
  try {
    if (snapshot) run.pricing = snapshot;
    if (snapshot) await writeRunAsync(tenant, workspace, run);
    await bindReservation(tenant, hold, run.id);
  } catch (err) {
    // Not admitted after all: the record goes with its hold, so no run is
    // left that nothing will queue — a start either makes a queued run or
    // leaves none (FOL-686, Codex r8).
    if (!(await undoAdmitted(tenant, workspace, run.id, () => abortReservation(tenant, hold, run.id)))) throw leftRun(err, run.id);
    throw err;
  }
  return run;
}

/** A claimed job's hand-back that failed, tried again until it lands or the
 *  claim is no longer this worker's (FOL-713 B3b-4c): the job stays claimed
 *  meanwhile, never deleted. Stops when the worker stops. */
async function handBackUntilDone(job: QueueJob, token: string | undefined, waitMs = Number(process.env.FOLDRUN_HANDBACK_RETRY_MS) || 5_000): Promise<void> {
  if (!token) return;
  for (let i = 0; i < 10_000 && started; i++) {
    await new Promise((r) => setTimeout(r, Math.min(60_000, waitMs * 2 ** Math.min(i, 4))));
    try {
      await dispatchFaults.beforeHandBack?.();
      await handBack(job, token);
      return;
    } catch {
      // still unreachable: try again
    }
  }
}

/** For tests: a fault before a refused dispatch's hand-back (FOL-713 B3b-4c). */
export const dispatchFaults: { beforeHandBack?: () => Promise<void>; beforeMoveLookup?: (job: QueueJob) => Promise<void> } = {};

/** Take back a run admitted but not queued: its money first, then its record
 *  (deleteRun {undone}: a request id that named it is free again). */
async function undoAdmitted(tenant: string, workspace: string, runId: string, release: () => Promise<unknown> = () => abortReservation(tenant, null, runId)): Promise<boolean> {
  const done = await release().catch(() => null);
  if (done !== undefined && done !== "aborted" && done !== "released") return false;
  try {
    deleteRun(tenant, workspace, runId, { pruned: true, undone: true });
    return true;
  } catch (err) {
    opsLog("error", "queue.undo_failed", { tenant, workspace, runId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** Queued and never begun: nothing a worker did shows on it. */
function untouched(run: RunRecord | null): boolean {
  return Boolean(run && run.status === "queued" && run.steps.every((st) => st.status === "pending"));
}

/**
 * A run whose start may have stopped between its record and its queue (a
 * crash, a lost answer): lined up now if it is still queued, untouched and
 * has no job, its snapshot and inputs held again first (FOL-686, Codex r10).
 * Called under the run's request lock (run-requests.ts startOnce), so no
 * other start of it is in flight. A run with a job, or begun, is left alone.
 * False: it could not be lined up now and is still queued with no job.
 */
export async function lineUpStranded(tenant: string, workspace: string, runId: string): Promise<boolean> {
  const run = readRun(tenant, workspace, runId);
  if (!untouched(run)) return true;
  if (databaseEnabled() ? await jobExistsDb(runId) : fileJobExists(runId)) return true;
  if (!(await snapshotKeptOrFailed(tenant, workspace, runId))) {
    // Failed for good (its snapshot or inputs are gone): settled, as it says.
    // Not lined up for a reason that may pass: the caller must not answer it
    // as made, so the next copy tries again (Codex r11).
    return readRun(tenant, workspace, runId)?.status !== "queued";
  }
  await enqueue({ tenant, workspace, runId, tags: run!.tags ?? [] }, { first: true });
  opsLog("warn", "queue.stranded_lined_up", { tenant, workspace, runId });
  return true;
}

/** Is a job for this run in the file queue? A queue folder that is not a
 *  folder holds no job; any other read error throws. */
function fileJobExists(runId: string): boolean {
  try {
    return Boolean(pendingFileFor(runId) || claimedFileFor(runId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOTDIR" || (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** A claimed job for this run, if one exists (file queue). */
function claimedFileFor(runId: string): string | null {
  const dir = queueDir("claimed");
  if (!fs.existsSync(dir)) return null;
  const hit = fs.readdirSync(dir).find((f) => f.endsWith(`-${runId}.json`));
  return hit ? path.join(dir, hit) : null;
}

/** A pending job for this run, if one exists. Claimed jobs don't count — the
 *  run is being driven, which is not a state enqueueing should duplicate. */
function pendingFileFor(runId: string): string | null {
  const dir = queueDir("pending");
  if (!fs.existsSync(dir)) return null;
  const hit = fs.readdirSync(dir).find((f) => f.endsWith(`-${runId}.json`));
  return hit ? path.join(dir, hit) : null;
}

async function enqueue(job: QueueJob, opts: { first?: boolean } = {}) {
  // One pending job per run, ever. Approving two steps in quick succession, or
  // reconcile racing the approval API, must not line the same run up twice —
  // driveRun on an already-finished record would find no pending steps and
  // mark everything skipped. The file queue got this from a filename check;
  // the table gets it from a unique index, which cannot race.
  //
  // A CLAIMED row is not "lined up" on the table, though: its worker
  // deletes it on release. lineUpDb flags it instead, and the release puts
  // it back — the approval that lands as a run parks is not lost. The file
  // queue records the same wake-up on the token-specific claimed file.
  if (databaseEnabled()) {
    const lined = { ...job, ...(await laneOf(job)) };
    if (opts.first) {
      // A new run's first job: its wide event's queue facts in the same
      // transaction (run-events.ts), so no claim can come before the row.
      await tx(async (t) => {
        await lineUpDb(lined, t);
        await recordEnqueued(t, job);
      });
      return;
    }
    await lineUpDb(lined);
    return;
  }

  underQueueLock(() => publishPending(job));
}

function underQueueLock<T>(fn: () => T): T {
  fs.mkdirSync(dataRoot(), { recursive: true });
  const unlock = lockFileForProcess(path.join(dataRoot(), ".queue"));
  try { return fn(); } finally { unlock(); }
}

export function deleteTenantQueueFiles(tenant: string): number {
  return underQueueLock(() => {
    let removed = 0;
    for (const state of ["pending", "claimed"] as const) {
      const dir = queueDir(state);
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(dir, name);
        if (cleanupRecordOwner(file) === tenant) { fs.unlinkSync(file); removed++; }
      }
      syncDirectory(dir);
    }
    return removed;
  });
}

function publishPending(job: QueueJob) {
  if (accountNameRetired(job.tenant)) throw retiredNameError(job.tenant);
  const dir = queueDir("pending");
  fs.mkdirSync(dir, { recursive: true });
  const existing = pendingFileFor(job.runId);
  if (existing) return;
  const claim = claimedFileFor(job.runId);
  if (claim) {
    writeFileWhole(claim, JSON.stringify({ ...job, requeue: true }));
    return;
  }

  const file = path.join(dir, jobFileName(job));
  const tmp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { flag: "wx", flush: true });
    fs.linkSync(tmp, file);
    syncDirectory(dir);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Put a job this worker HOLDS back in the queue — deferred by overlap: or
 * the plan cap, or parked on a wait: with its deadline.
 *
 * Not enqueue(): its "already lined up" guard sees the very row this worker
 * has claimed and does nothing, the row stays claimed, and the finally's
 * release then deletes it — the run sat `queued` with an empty queue, and
 * on Postgres every wait: step did exactly that. The upsert is the right
 * verb here: it clears the claim, keeps the run's original position, and
 * sets the not-before. The file store renames the token-specific
 * claim back to pending after recording its deadline.
 */
async function handBack(job: QueueJob, token?: string) {
  if (databaseEnabled()) {
    // From inside a claim: only while this worker still holds it (FOL-713
    // B3b-4c) — a claim handed back and taken by another worker is never
    // cleared by a late hand-back of the first.
    if (token) {
      await handBackDb(job.runId, token, job.notBefore ?? null);
      return;
    }
    // With its lane, cap and weight, read now — the claimed row read back
    // carries none of them, and the upsert wrote NULL and 0, so a deferred
    // fast-lane run came back as a normal one with no cap. Read now, not
    // copied from when it was first lined up: a plan the operator changed
    // meanwhile applies to the run's next turn.
    await enqueueDb({ ...job, ...(await laneOf(job)) });
    return;
  }
  underQueueLock(() => {
    const claim = token ? path.join(queueDir("claimed"), token) : null;
    if (claim && !fs.existsSync(claim)) return;
    if (!claim) return publishPending(job);
    writeFileWhole(claim, JSON.stringify(job));
    moveClaimToPending(claim, job);
  });
}

/**
 * Is this run a test run? Only when asked for outright. (A branch preview's
 * runs were test runs by default; previews went with the platform's own git
 * on 17 Oct 2026, and come back with a connected GitHub.)
 */
export function isTestRun(_tenant: string, _workspace: string, _flowName: string, opts: { test?: boolean }): boolean {
  return opts.test ?? false;
}

/**
 * A snapshot run keeps its folder (Part B3): pinned to the run BEFORE any
 * worker can see the run, so the sweep cannot take the folder between the
 * check and the start (Codex). A folder that is gone undoes the run.
 */
async function pinBeforeQueued(tenant: string, workspace: string, snapshot: string, runId: string): Promise<void> {
  try {
    await pinSnapshotToRun(tenant, workspace, snapshot, runId);
  } catch (err) {
    // Undo all of admit(): the record, and the room it reserved for the run (Codex).
    // Its record goes only once its money is settled; else it is left, and said so.
    if (!settledAbort(await abortReservation(tenant, null, runId).catch(() => null))) throw leftRun(err, runId);
    deleteRun(tenant, workspace, runId, { pruned: true, undone: true });
    throw err;
  }
}

/**
 * A run with inputs holds their bytes (FOL-163) BEFORE any worker can see
 * it: from here no overwrite or delete changes what it reads. Bytes gone
 * between the resolve and the hold undo the run, as a lost snapshot does.
 */
async function holdBeforeQueued(tenant: string, workspace: string, inputs: RunInputFile[], runId: string): Promise<void> {
  try {
    await holdRunInputs(tenant, workspace, runId, inputs);
  } catch (err) {
    // Its record goes only once its money is settled; else it is left, and said so.
    if (!settledAbort(await abortReservation(tenant, null, runId).catch(() => null))) throw leftRun(err, runId);
    deleteRun(tenant, workspace, runId, { pruned: true, undone: true });
    throw err;
  }
}

/**
 * A queued run found with no job (its admitting process died between the
 * record and the queue): a snapshot run's pin may be what was lost, so it is
 * made again before the run is lined up — a no-op when it is there (Codex).
 * A folder gone by now fails the run, saying why, instead of starting it.
 */
async function snapshotKeptOrFailed(tenant: string, workspace: string, runId: string): Promise<boolean> {
  const run = readRun(tenant, workspace, runId);
  // Its held inputs too (FOL-163): made again — a hold that is there is
  // rewritten as it was — and a run whose files' bytes are gone fails.
  if (run?.inputs?.length) {
    try {
      await holdRunInputs(tenant, workspace, runId, run.inputs);
    } catch (err) {
      if (!(err instanceof MissingInput)) {
        opsError("queue.inputs_hold_failed", err, { tenant, workspace, runId }, "warn");
        return false;
      }
      const why = `not started: its input file ${(err as MissingInput).path} is gone`;
      const money = await abortReservation(tenant, null, runId).catch(() => null);
      if (!settledAbort(money)) return false;
      writeRun(tenant, workspace, {
        ...run,
        status: "failed",
        finishedAt: new Date().toISOString(),
        steps: run.steps.map((st, i) => (i === 0 ? { ...st, status: "failed" as const, result: why } : st)),
      });
      opsLog("warn", "queue.inputs_gone", { tenant, workspace, runId });
      return false;
    }
  }
  if (!run?.snapshot) return true;
  try {
    await pinSnapshotToRun(tenant, workspace, run.snapshot.id, runId);
    return true;
  } catch (err) {
    // Only a folder confirmed gone ends the run; a database or disk that
    // failed just now leaves it queued for the next recovery pass (Codex).
    if (!(err instanceof SnapshotRefused)) {
      opsError("queue.snapshot_pin_failed", err, { tenant, workspace, runId }, "warn");
      return false;
    }
    const why = `not started: its snapshot is gone (${(err as Error).message})`;
    const money = await abortReservation(tenant, null, runId).catch(() => null);
    if (!settledAbort(money)) return false;
    writeRun(tenant, workspace, {
      ...run,
      status: "failed",
      finishedAt: new Date().toISOString(),
      steps: run.steps.map((st, i) => (i === 0 ? { ...st, status: "failed" as const, result: why } : st)),
    });
    opsLog("warn", "queue.snapshot_gone", { tenant, workspace, runId });
    return false;
  }
}

/**
 * A queued run the billing refuses at dispatch (entitlement.ts
 * dispatchRefusal): failed before any compute, saying why, its hold given
 * back. Nothing was started, so nothing is charged.
 */
async function notStartedForBilling(tenant: string, workspace: string, run: RunRecord, why: BillingRefusal): Promise<boolean> {
  // Kept on the record, and from there on the run's page, its webhook and its
  // mail. A brand that cannot be read throws: the run waits, as for a write.
  const text = `not started: ${await sayToTeam(why.message, tenant)}`;
  // Release the reservation only after the failed record is durable.
  const stamp = runStamp(tenant, workspace, run.id);
  {
    const now = readRun(tenant, workspace, run.id);
    if (!stamp || !now || !neverStarted(now)) return false;
    run = now;
  }
  // The first step that has not run carries why (a run started from a later
  // step keeps the steps before it as they are).
  const at = run.steps.findIndex((st) => st.status === "pending");
  const failed: RunRecord = {
    ...run,
    status: "failed",
    finishedAt: new Date().toISOString(),
    steps: run.steps.map((st, i) => (i === (at < 0 ? 0 : at) ? { ...st, status: "failed" as const, result: text } : st)),
  };
  if (!(await writeRunIfUnchanged(tenant, workspace, failed, stamp))) return false;
  await releaseReservation(tenant, run.id).catch(() => {});
  opsLog("warn", "queue.not_started_billing", { tenant, workspace, runId: run.id, code: why.code });
  return true;
}

/**
 * A run whose files took COLLECT_DEATHS_MAX workers down in a row, each with
 * every other run it was driving (24 Dec 2026: 1.2 GB of files, one worker out
 * of memory after another). It is failed, saying why, and goes on to the same
 * end as any failed run: pods deleted, bill settled, people told. False when
 * the record changed meanwhile (a person's stop): look again.
 */
export async function failUncollectable(tenant: string, workspace: string, runId: string, deaths: number): Promise<boolean> {
  const stamp = runStamp(tenant, workspace, runId);
  const run = readRun(tenant, workspace, runId);
  if (!stamp || !run) return false;
  if (run.status === "completed" || run.status === "failed") return true;
  const why = `the run was stopped: saving its files took the server down ${deaths} times. ` +
    `Files this run wrote, those of its finished steps too, may not have been saved. ` +
    `Write less or smaller files in one step, or delete the ones no later step needs, then run it again`;
  const now = new Date().toISOString();
  // The step whose files it was: the one still running, else the last that ran.
  const live = run.steps.some((st) => st.status === "running");
  const last = run.steps.findLastIndex((st) => st.status !== "pending" && st.status !== "skipped" && !st.carriedFrom);
  const failed: RunRecord = {
    ...run,
    status: "failed",
    finishedAt: now,
    steps: run.steps.map((st, i) => {
      if (live ? st.status === "running" : i === Math.max(0, last))
        return { ...st, status: "failed" as const, result: why, finishedAt: now, events: [...st.events, { t: now, type: "error" as const, text: why }] };
      return st.status === "pending" ? { ...st, status: "skipped" as const } : st;
    }),
  };
  if (!(await writeRunIfUnchanged(tenant, workspace, failed, stamp))) return false;
  opsLog("error", "queue.run_uncollectable", { tenant, workspace, runId, count: deaths });
  return true;
}

/** Queued and never begun here (FOL-713 B3b-4c): no step of this run ran —
 *  each is pending, or carried from the run it was re-run from, or skipped
 *  before any worker (a start from a later step). */
function neverStarted(run: RunRecord): boolean {
  return run.status === "queued" && !run.parkedAt && run.steps.every((st) => st.status === "pending" || ((st.carriedFrom || st.status === "skipped") && st.executionRun !== run.id && !st.attemptPending));
}

/** An abort's answer that lets a record go: its money settled (FOL-713 B3b-4). */
function settledAbort(answer: unknown): boolean {
  return answer === "aborted" || answer === "released";
}

/**
 * Create a `queued` run and line it up for a worker. The record exists on
 * disk before the job does, so a claimed job always finds its run.
 */
export async function checkLaunchCaps(
  tenant: string, workspace: string, steps: Parameters<typeof launchCaps>[2],
  flow: Parameters<typeof launchCaps>[3], raw: unknown, inherited?: Record<string, unknown>,
) {
  const result = launchCaps(tenant, workspace, steps, flow, raw, inherited);
  if (result?.compute !== undefined && process.env.FOLDRUN_RUN_ISOLATION !== "k8s") {
    throw capRefusal("compute", "an executor that enforces a run compute pool");
  }
  if (raw && typeof raw === "object" && "compute" in raw) {
    const { vcpu, memGiB, diskGiB } = await accountCompute(tenant);
    const { raised } = resolveCaps([
      { source: "account", values: { vcpu, memGiB, diskGiB } },
      { source: "run", values: { ...readCompute(raw.compute).value } },
    ]);
    const first = raised[0];
    if (first) throw capRefusal(`compute.${first.key}`, first.ceiling);
  }
  return result;
}

export async function enqueueFlowRun(
  tenant: string,
  workspace: string,
  steps: FlowStep[],
  flowName: string,
  modelOverride?: string | null,
  tags: string[] = [],
  startedBy: string | null = null,
  opts: {
    test?: boolean;
    /** FOL-668: every reuse: step runs fresh; its answers are still kept. */
    fresh?: boolean;
    notBefore?: string;
    /** The flow effort at admission, including the absence of a default. */
    effortOverride?: string | null;
    a2a?: { task: string; key: string };
    snapshot?: string;
    /** FOL-162: the conversation this run is a turn of, and what it was asked. */
    conversation?: { context: RunContext; input?: RunInput };
    /** FOL-163: the files it is handed, resolved (storage resolveRunInputs);
     *  held for it before it is queued. */
    inputs?: RunInputFile[];
    /** FOL-168: which of the partner's own users it is for — refused here
     *  when blocked or past its starts a minute (customers.ts). */
    customer?: string;
    /** Plan limits slice 1b: automatic compaction carrying its run's
     *  customer into the same conversation — not a new sighting, so not
     *  tracked or refused by the plan (its block and throttles still hold).
     *  Set by queueCompactionAfter alone, never from a request. */
    inheritedCustomer?: true;
    /** Plan limits slice 1b: when the request that starts it was let in (an
     *  account deleted after it never has the customer recorded). */
    authorizedAt?: number;
    /** Session messages (session-messages.ts) the caller included and
     *  claimed for this turn under `claim` — on the record from its first
     *  write, and bound to the run before it is queued, so nothing after
     *  can free them for a second turn (Codex, 19 Nov 2026). */
    sessionMessages?: { claim: string; messages: SessionMessage[] };
    /** In/Out S3: asked after foldrun's own refusals, before the run's money is held or its record written (the run.before hooks). */
    beforeAdmit?: () => Promise<void>;
    /** FOL-796: an automatic start (a schedule, a watch, a chained or storage
     *  run, an eval case): its run.before hooks are asked as beforeAdmit is,
     *  with the run's own test flag; refused 403 start_refused (and in the
     *  audit history), busy 503 start_hooks_busy. Never with beforeAdmit. */
    start?: AutoStart;
    /** The caller's own budget for `start`'s hooks (the scheduler's tick). */
    startBudget?: { mayRun?: () => boolean; spent?: (ms: number) => void };
    /** FOL-482: the id the caller gave this start before sending it, on the
     *  record from its first write; the route checks runOfRequest first,
     *  under the same lock (run-lookup.ts). */
    request?: string;
    /** FOL-482: the run's id, chosen by the caller first (newRunId) — the id
     *  its request row names before the record exists. */
    id?: string;
    /** FOL-595: the member who pays (a user id): the person who started
     *  it. Unset for automation — unattributed. Recorded only. */
    payer?: string | null;
    /** FOL-695: the hosts the run is held to (RunRecord.allowedHosts). */
    allowedHosts?: string[];
    /** A budget in USD at or below the target's configured ceiling. */
    budget?: number | null;
    policyFlow?: string;
    caps?: unknown;
    /** FOL-686: asked at the last moment, just before the record is written:
     *  false and no run is made (a held trigger connection's holder let go). */
    fence?: () => boolean;
  } = {},
): Promise<RunRecord> {
  // Money is checked where work is added, and only where work is added —
  // resuming a parked run skips this on purpose. No-op unless the install
  // enforces billing (FOLDRUN_BILLING=1).
  await assertAccountActive(tenant);
  await assertProjectMoveAccess(tenant, workspace, true);
  await assertNotPaused(tenant, workspace);
  assertHeldRunsOn(opts.allowedHosts);
  if (opts.caps !== undefined) {
    const policy = loadFlow(tenant, workspace, opts.policyFlow ?? flowName);
    await checkLaunchCaps(tenant, workspace, steps, policy, opts.caps);
  }
  if (opts.customer) await admitCustomerStart(tenant, opts.customer, opts.inheritedCustomer ? { inherited: true } : opts.authorizedAt !== undefined ? { authorizedAt: opts.authorizedAt } : {});
  // Session messages are bound to the run's id before its record exists:
  // no crash after this leaves them claimable by a second turn — at worst
  // they are the turn's that never ran, and say so (Codex, 19 Nov 2026).
  // A run that is then not made frees them (the route: claimedRunOf).
  const sm = opts.sessionMessages?.messages.length && opts.conversation?.context ? opts.sessionMessages : undefined;
  const chosenId = opts.id ?? (sm ? newRunId() : undefined);
  if (sm && chosenId) await bindSessionMessages(tenant, sm.claim, chosenId, sm.messages.length);
  if (opts.start && opts.beforeAdmit) throw new Error("enqueueFlowRun: start and beforeAdmit are one or the other");
  const beforeAdmit = opts.start ? autoStartCheck(tenant, workspace, opts.start, isTestRun(tenant, workspace, flowName, opts), opts.startBudget) : opts.beforeAdmit;
  const run = await admit(tenant, workspace, flowName, () => {
    if (opts.fence && !opts.fence()) throw Object.assign(new Error(`${flowName}: the connection that asked is no longer held here — nothing started`), { status: 409, code: "fenced" });
    return createFlowRun(
      tenant, workspace, steps, flowName, "queued", tags, startedBy,
      { test: isTestRun(tenant, workspace, flowName, opts), ...(opts.fresh ? { fresh: true } : {}), effortOverride: opts.effortOverride, policyFlow: opts.policyFlow, caps: opts.caps, computeAdmission: true },
      // An A2A task's correlation (flow-admission.ts): on the record from
      // its first write, so no worker can see the run without it.
      opts.a2a,
      // The folder a snapshot run works on (Part B3), likewise.
      opts.snapshot,
      // Its conversation (FOL-162), likewise.
      opts.conversation,
      // Its inputs (FOL-163), likewise; held below, before the queue.
      opts.inputs?.length ? opts.inputs : undefined,
      // Its end customer (FOL-168), likewise.
      opts.customer,
      // The session messages this turn includes, likewise.
      sm?.messages,
      chosenId,
      // Its request id (FOL-482), likewise.
      opts.request,
      // Who pays (FOL-595), likewise.
      opts.payer ?? undefined,
      // The hosts it is held to (FOL-695), likewise — before any worker sees it.
      opts.allowedHosts,
      // Its own budget (FOL-669), likewise.
      opts.budget,
      // The flow's model (FOL-729), likewise: a job lined up again without
      // one (recovery, a stranded start, a resume) drives with the record's.
      modelOverride,
    );
  },
    opts.customer,
    opts.payer ?? null,
    beforeAdmit,
  );
  if (opts.inputs?.length) await holdBeforeQueued(tenant, workspace, opts.inputs, run.id);
  if (opts.snapshot) await pinBeforeQueued(tenant, workspace, opts.snapshot, run.id);
  try {
    await enqueue({ tenant, workspace, runId: run.id, modelOverride, tags, ...(opts.notBefore ? { notBefore: opts.notBefore } : {}) }, { first: true });
  } catch (err) {
    await enqueueFailed(tenant, workspace, run.id, err);
  }
  // `throttle:` measures from the last run of this flow however it started.
  // A person's run resets the window too: the window is about how often the
  // work happens, not about who asked for it. Best effort: the run is queued,
  // and a lost note only lets the next trigger come sooner.
  await noteRunStarted(tenant, workspace, run).catch((err) => opsLog("warn", "queue.throttle_note_failed", { tenant, workspace, flow: flowName, error: err instanceof Error ? err.message : String(err) }));
  return run;
}

/**
 * A start's job write failed. Did it land? A commit whose answer was lost is
 * queued all the same: the run goes ahead, never undone under a worker that
 * has it (Codex r9) — returns. A question that cannot be answered leaves the
 * record as it is (the boot reconciler lines it up) and fails the start,
 * saying which run it left. No job and a run no worker has touched: taken
 * back, and the start fails.
 */
async function enqueueFailed(tenant: string, workspace: string, runId: string, err: unknown): Promise<void> {
  let landed: boolean;
  try {
    landed = databaseEnabled() ? await jobExistsDb(runId) : fileJobExists(runId);
  } catch {
    throw leftRun(err, runId);
  }
  if (landed) return;
  // No job is not enough: a worker that took the job and finished (or
  // parked) the run has let its row go too. Only a run no worker has
  // touched — still queued, no step begun — is taken back (Codex r10).
  // A record that cannot be read now is left as it is, and named (Codex r13).
  let record: RunRecord | null;
  try {
    record = readRun(tenant, workspace, runId);
  } catch {
    throw leftRun(err, runId);
  }
  if (untouched(record)) {
    // Not queued: the record is taken back with its money, as a lost input
    // or snapshot does. A queued run with no job was lined up only by a
    // worker's boot, so a failed start must not leave one (FOL-686, Codex r8).
    if (!(await undoAdmitted(tenant, workspace, runId))) throw leftRun(err, runId);
    throw err;
  }
  throw leftRun(err, runId);
}

/**
 * A failed start that left its run record (FOL-729): the boot reconciler lines
 * it up, so whoever holds the start's Idempotency-Key binds it to this run
 * instead of handing it back — a retry would start a second run.
 */
function leftRun(err: unknown, runId: string): unknown {
  if (err && typeof err === "object") {
    try {
      Object.defineProperty(err, "runLeft", { value: runId, configurable: true, enumerable: false });
    } catch {
      /* a frozen error: the key is handed back as before */
    }
  }
  return err;
}

/** The run a failed start left behind for the reconciler, if any (FOL-729). */
export function runLeftBy(err: unknown): string | undefined {
  const v = err && typeof err === "object" ? (err as { runLeft?: unknown }).runLeft : undefined;
  return typeof v === "string" && v ? v : undefined;
}

/**
 * A shared-agent turn's start (FOL-690) could not be confirmed: its
 * transaction's COMMIT was sent and no answer came (a connection lost). The
 * run may exist. Never a reason to fail the turn or free the agent: the
 * finisher decides under the agent's row lock, by whether the record exists.
 */
export class SharedStartUnknown extends Error {
  constructor(cause: unknown) {
    super(`the shared turn's start could not be confirmed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/**
 * A shared-agent turn's start refused by the account's or project's admission
 * for now (FOL-690, review r3: "room wait, no fail"): nothing of the run was
 * made, and the turn waits for a later finisher to try again. `cause` is the
 * refusal as it was (a billing refusal carries its offer).
 */
export class SharedStartDeferred extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

let sharedStartFault: ((at: string) => void | Promise<void>) | null = null;
/** For tests: called (and awaited) at each point of a shared start; a throw there is the starter failing there, a wait a stall. */
export function setSharedStartFaultForTests(f: ((at: string) => void | Promise<void>) | null): void {
  sharedStartFault = f;
}

/**
 * A shared-agent turn's run, made in ONE transaction (FOL-690, Codex r2):
 * `within` first (the turn's claim, checked and locked there), then the run's
 * record, its hold bound to it, its snapshot pinned to it and its queue job,
 * all committed together or not at all — so no queued record ever waits
 * without a job, no record of a refused start exists, and nothing is held for
 * a run that is not. Needs the database and the records in it (refused before
 * anything is held otherwise). What cannot be in the transaction is done
 * before it and is harmless if it then refuses: the admission hold (unbound,
 * dropped here; else swept within the hour), the snapshot itself (unpinned, it
 * expires). A COMMIT whose answer is lost throws SharedStartUnknown.
 */
export async function enqueueSharedRun(
  tenant: string,
  workspace: string,
  step: FlowStep,
  flowName: string,
  startedBy: string | null,
  opts: { id: string; snapshot: string; conversation: { context: RunContext; input?: RunInput }; payer: string; within: (t: Db) => Promise<void> },
): Promise<RunRecord> {
  if (!databaseEnabled() || records(tenant, workspace) === null) throw new Error(SHARED_NEEDS_RECORDS);
  // The account's and project's admission: a refusal here is for now (a full waiting room, runs paused, an empty
  // wallet, a suspension), never the turn's fault. It says so (SharedStartDeferred): the turn waits, never fails.
  let hold: string | null;
  // The prices, and the payer rule its hold is judged by (FOL-784), taken
  // before the hold, as admitNow does.
  const pricing = billing().priceSnapshot?.(tenant) ?? null;
  try {
    await assertAccountActive(tenant);
    await assertProjectMoveAccess(tenant, workspace, true);
    await assertNotPaused(tenant, workspace);
    await assertWaitingRoom(tenant, () => jobCountDb(tenant));
    hold = await reserveAdmission(tenant, workspace, flowName, opts.payer, billing().claudeOnlyAt?.(pricing));
  } catch (err) {
    throw new SharedStartDeferred(err);
  }
  let sent = false;
  try {
    const run = buildFlowRun(tenant, workspace, [step], flowName, "queued", ["shared-agent"], startedBy, {}, undefined, opts.snapshot, opts.conversation, undefined, undefined, undefined, opts.id, undefined, opts.payer);
    if (pricing) run.pricing = pricing;
    const job: QueueJob = { tenant, workspace, runId: run.id, tags: ["shared-agent"] };
    const lined = { ...job, ...(await laneOf(job, flowName)) };
    await tx(async (t) => {
      await sharedStartFault?.("claim");
      await opts.within(t);
      await sharedStartFault?.("record");
      await runInsertOn(t, tenant, workspace, run, summarizeRun(run), true);
      await sharedStartFault?.("hold");
      await bindReservationOn(t, hold, run.id);
      await sharedStartFault?.("pin");
      await pinSnapshotToRun(tenant, workspace, opts.snapshot, run.id, new Date(), t);
      await sharedStartFault?.("job");
      await lineUpDb(lined, t);
      await recordEnqueued(t, job);
      await sharedStartFault?.("commit");
      sent = true;
    });
    await sharedStartFault?.("acknowledged");
    // The run is real from here: what follows is bookkeeping, never a reason to undo it.
    await noteRunStarted(tenant, workspace, run).catch((err) => opsError("queue.note_started_failed", err, { tenant, workspace, runId: run.id }));
    return run;
  } catch (err) {
    if (sent) throw new SharedStartUnknown(err);
    await abortReservation(tenant, hold, null).catch(() => {});
    throw err;
  }
}

/** Why a shared turn cannot start without the records in the database. */
export const SHARED_NEEDS_RECORDS = "the project's shared agent needs the platform's database with the project's runs in it — nothing was started";

/**
 * Automatic compaction. A finished agent run of a conversation whose block
 * left earlier turns out (`history.omitted`) lines up ONE compaction run for
 * that conversation: an ordinary agent run of the same agent, the same
 * context, payer, starter and customer, through the normal queue — billed,
 * metered and budgeted like any run (nothing is paid on the side).
 *
 * What decides is read at the moment of queueing, under the conversation's
 * lock, not from what the triggering run saw: the triggering run is read
 * again (still there, still in this conversation) and its agent must still
 * exist; the conversation's block is worked out again as an ordinary turn
 * made now would read it (the newest checkpoint, then the turns after it),
 * and when nothing is left out nothing is queued; nothing is queued while a
 * compaction of the conversation is queued, running or parked. The
 * idempotency key is the conversation, the newest checkpoint (or none) and
 * the newest turn after it — not the triggering run — so two turns finishing
 * at once, or one trigger twice, make one. Only top-level steps count: a run
 * that delegated to helpers (their steps are `subagentOf`) is still an agent
 * run. A compaction run, a test run, an outside agent's (A2A) conversation
 * and a run that was stopped never queue one.
 * Returns the run it queued, else null. Never throws: a failure is logged.
 */
export async function queueCompactionAfter(tenant: string, workspace: string, run: RunRecord): Promise<RunRecord | null> {
  try {
    const ctx = run.context;
    if (!ctx || ctx.compaction === true || ctx.a2a === true || run.a2a || run.test === true || run.stopRequested) return null;
    // The project's shared conversation (FOL-690) runs only through its turns, one at a time under the shared
    // agent's claim: a background run of it here would hold no claim, make no turn and run beside the next one.
    // Not compacted automatically (a limit, for now).
    if (ctx.shared === true) return null;
    if (run.status !== "completed" && run.status !== "failed") return null;
    // FOL-703: a run that needs a feature this release does not hold (it was
    // refused for it) starts no compaction, which would carry only what this
    // release knows to copy (Codex r2).
    if (unknownRunNeeds(run).length) return null;
    // An agent run: the one top-level step of the agents route (flow `adhoc:<agent>`).
    const agent = run.flow.startsWith("adhoc:") ? run.flow.slice("adhoc:".length) : null;
    const top = run.steps.filter((s) => !s.subagentOf);
    if (!agent || top.length !== 1 || top[0]!.agent !== agent) return null;
    if (!((top[0]!.history?.omitted ?? 0) > 0)) return null;
    // Only where checkpoints are supported: a records adapter with conversationWindow (the database).
    if (!conversationSummariesSupported(tenant, workspace)) return null;
    const lock = `compact-ctx-${ctx.key}`;
    return await withRequestLock(tenant, workspace, lock, async () => {
      // The triggering run, read again: it may have been deleted, or be no longer of this conversation.
      const fresh = readRun(tenant, workspace, run.id);
      if (!fresh || fresh.context?.key !== ctx.key || fresh.context.compaction === true || fresh.stopRequested) return null;
      if (!fs.existsSync(path.join(workspaceDir(tenant, workspace), "agents", agent, "agent.md"))) return null;
      // One at a time for the conversation: any compaction of it still queued, running or parked.
      const waiting = listRunSummaries(tenant, workspace).some(
        (s) => s.context?.key === ctx.key && s.context.compaction === true && s.test !== true && s.status !== "completed" && s.status !== "failed",
      );
      if (waiting) return null;
      // What an ordinary turn made now would leave out: the two queries again.
      const now = compactionNow(tenant, workspace, ctx);
      if (now.omitted <= 0 || !now.newest) return null;
      const request = `compact-${crypto.createHash("sha256").update(JSON.stringify([ctx.key, now.checkpoint, now.newest])).digest("hex").slice(0, 32)}`;
      if (runOfRequest(tenant, workspace, request)) return null;
      return enqueueFlowRun(
        tenant, workspace,
        [{ agent, instruction: "", group: 1, optional: false }],
        run.flow, undefined, ["compaction"], run.startedBy ?? null,
        {
          request,
          conversation: { context: { ...ctx, compaction: true }, input: { text: "" } },
          ...(run.customer ? { customer: run.customer, inheritedCustomer: true as const } : {}),
          ...(run.payer ? { payer: run.payer } : {}),
          // FOL-695: a turn of a held run's conversation is held the same.
          ...(run.allowedHosts ? { allowedHosts: run.allowedHosts } : {}),
        },
      );
    });
  } catch (err) {
    opsError("queue.compaction_not_queued", err, { tenant, workspace, runId: run.id });
    return null;
  }
}

/**
 * Line an existing run back up — the approval API calls this for a parked
 * run once a decision lands. driveRun re-enters on the record as saved, so
 * the job carries no model override: a resumed step's model was already
 * resolved onto the record's events the first time through, and the
 * override, if any, came from the flow file which is re-read regardless.
 */
export async function enqueueResume(tenant: string, workspace: string, runId: string) {
  await enqueue({ tenant, workspace, runId });
}

/**
 * Stop a run a person no longer wants.
 *
 * Three things, in the order that makes them true: drop any queued job so
 * nothing picks it up next, destroy the sandbox any in-flight step is
 * burning money in, and mark the record. A stop that only set a flag would
 * be a promise to stop *eventually* — a browser step can have fifteen
 * minutes left, and the pod is the thing actually spending.
 *
 * `stopRequested` stays on the record beside the failed status, because
 * "failed" and "someone stopped it" are different facts. The driver reads
 * it at the next group boundary and skips the rest, which is what stops a
 * multi-step flow rather than just its current step.
 *
 * The steps already finished keep their results and their costs: they ran,
 * and they are billed. Who bills them depends on whether anyone is driving
 * the run. A driver (a claim, this process's own loop, a record that says
 * `running`) finishes its drive, sees the stop, and settles as it always
 * does — settling here first would close the run's one ledger line before
 * the killed step's cost reached the record. A run nobody is driving — one
 * parked on an approval or a `wait:`, one still queued — has no worker left
 * to settle it once its job is gone, so it is settled here. Settling is
 * once per run id either way (recordRunCost), so the two can never both
 * charge.
 */
export function stopRun(
  tenant: string,
  workspace: string,
  runId: string,
  /** Who is stopping it, when not a person: `by` is how the trail names
   *  them ("A2A caller lead-bot"), and the trail then says "cancelled by …".
   *  Unsaid, "stopped by a person", as always. */
  opts: { by?: string } = {},
): RunRecord {
  const by = typeof opts.by === "string" && opts.by.trim() ? opts.by.trim().slice(0, 120) : null;
  const run = readRun(tenant, workspace, runId);
  if (!run) throw refusal(`run ${runId} not found`, 404);
  if (run.status === "completed" || run.status === "failed") {
    throw refusal(`run ${runId} already ${run.status} — nothing to stop`, 409);
  }
  let driven = run.status === "running" || drivingRuns.has(runId);

  // The record above is this account's and this workspace's; what follows
  // matches on more than the run id too (30 Oct 2026, defence in depth): a
  // queue file names its job's tenant and workspace, and a run pod carries
  // its account and workspace labels. Run ids are server-minted, so a match
  // on the id alone was never reachable across accounts — but the box-wide
  // queue and the cluster are the last place to rely on that.
  const pending = pendingFileFor(runId);
  if (pending && jobFileIsFor(pending, tenant, workspace)) fs.rmSync(pending, { force: true });
  for (const state of ["pending", "claimed"] as const) {
    const dir = queueDir(state);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(`-${runId}.json`)) continue;
      if (!jobFileIsFor(path.join(dir, name), tenant, workspace)) continue;
      if (state === "claimed") driven = true;
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }

  let killed = 0;
  try {
    killed =
      process.env.FOLDRUN_RUN_ISOLATION === "k8s"
        ? killRunPods(runId, { tenant, workspace })
        : killRunSandboxes(runId);
  } catch {
    // A sandbox we cannot reach must not stop us from stopping the run.
  }

  const now = new Date().toISOString();
  for (const step of run.steps) {
    if (step.status === "pending" || step.status === "running" || step.status === "awaiting-approval") {
      if (step.status === "running") {
        step.events.push({ t: now, type: "error", text: by ? `cancelled by ${by} — sandbox destroyed` : "stopped by a person — sandbox destroyed" });
      }
      step.status = "skipped";
      step.skipReason = "run stopped";
    }
  }
  run.status = "failed";
  run.stopRequested = true;
  // The runner's own lines ("run stopped by … between groups") read this.
  if (by) run.stoppedBy = by;
  run.parkedAt = null;
  run.finishedAt = now;
  const said = by ? `run cancelled by ${by}` : "run stopped";
  run.steps[0]?.events.push({
    t: now,
    type: "info",
    text: killed ? `${said} — ${killed} sandbox(es) destroyed` : said,
  });
  beginSettlement(tenant, workspace, runId);
  writeRun(tenant, workspace, run);
  // The record says stopped from here on; the rest does not have to finish
  // before the person hears so, and settleRun never throws.
  void settleStopped(tenant, workspace, runId, driven).catch((err) =>
    opsError("queue.stop_settle_failed", err, { runId }),
  );
  return run;
}

/**
 * Whether a queue file is a job of this tenant's workspace — false only when
 * it reads as someone else's. A file that cannot be read names this run and
 * nothing else, and is removed as before.
 */
export function jobFileIsFor(file: string, tenant: string, workspace: string): boolean {
  let job: Partial<QueueJob>;
  try {
    job = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<QueueJob>;
  } catch {
    return true;
  }
  return job.tenant === tenant && job.workspace === workspace;
}

/**
 * The half of a stop that talks to the stores. The queue row goes (the
 * file queue's job was removed above; the table's was not, and a claim
 * left in it counted against the account's cap until recovery dropped
 * it). Then the bill: a driven run's worker settles it; otherwise it is
 * settled here — which also lets go of its hold on the caps. A driven
 * run's hold is let go now, as before: its worker settles it, and the
 * hourly sweep is the backstop.
 */
async function settleStopped(tenant: string, workspace: string, runId: string, driven: boolean): Promise<void> {
  if (databaseEnabled()) {
    const removed = await takeJobDb(runId, { tenant, workspace });
    if (removed?.claimed) driven = true;
  }
  if (driven) {
    await releaseReservation(tenant, runId).catch(() => {});
    return;
  }
  await settleRun(tenant, workspace, runId);
  // A run stopped while parked never returns through the worker, so its
  // trace leaves from here (a driven one's leaves when the driver ends).
  const stopped = readRun(tenant, workspace, runId);
  if (stopped) {
    await recordRunEnded(tenant, workspace, stopped);
    void exportRunTrace(tenant, workspace, stopped);
  }
}

/** A shared-agent turn ended (FOL-690): shared-agent.ts kickSharedAfterRun, imported when needed (it imports this file). */
async function kickSharedAfter(tenant: string, workspace: string): Promise<void> {
  try {
    const { kickSharedAfterRun } = await import("./shared-agent.ts");
    await kickSharedAfterRun(tenant, workspace);
  } catch (err) {
    opsError("shared_agent.kick_failed", err, { tenant, workspace });
  }
}

/**
 * What the worker does when a run it drove ends, for a run that ended
 * without it — closed by reconcile after its process died, or resumed by
 * reconcile and driven to its end. Settled (billed), told, its new sites
 * noted, its trace sent and its chained flows started. Each part is safe to
 * repeat: the ledger takes one run once, the trace is claimed once.
 */
export async function afterReconciled(tenant: string, workspace: string, runId: string): Promise<void> {
  const run = readRun(tenant, workspace, runId);
  if (!run || (run.status !== "completed" && run.status !== "failed")) return;
  await settleRun(tenant, workspace, runId);
  await noteNewHosts(tenant, workspace, run);
  await recordRunEnded(tenant, workspace, run);
  if (run.context?.shared === true) await kickSharedAfter(tenant, workspace);
  // A koder session's admitted cloud turn (FOL-466): its answer goes back to its trusted senders. Never throws.
  if (run.context?.session === true) await answerSessionTurn(tenant, workspace, run);
  void exportRunTrace(tenant, workspace, run);
  await noteFlowRunEnd(tenant, workspace, run);
  await sendRunNotification(tenant, workspace, run);
  await fireChainedFlows(tenant, workspace, run);
  await queueCompactionAfter(tenant, workspace, run);
}

/**
 * Start a flow from one of its steps, fresh — the current flow file, not a
 * recorded run. The steps before the starting point are marked skipped with
 * the reason on them: they did not run in THIS run, and pretending
 * otherwise would put results in the record that nothing produced. Later
 * steps find their inputs where these flows actually keep them — files/ —
 * which is what makes a partial start meaningful at all.
 *
 * This is also the cheap way to iterate on a late step: fixture runs, with
 * the workspace's own files as the fixtures, without paying for the steps
 * that produce them.
 */
export async function startFlowFromStep(
  tenant: string,
  workspace: string,
  flowName: string,
  fromStep: number, // the step number as the flow file numbers it — a GROUP,
  //                   so "from step 3" keeps all of step 3's parallel agents
  startedBy: string | null = null,
  opts: { test?: boolean; /** FOL-668 */ fresh?: boolean; customer?: string; /** Plan limits slice 1b: when the request was let in. */ authorizedAt?: number; /** FOL-595: who pays (a user id). */ payer?: string | null; /** FOL-695: RunRecord.allowedHosts. */ allowedHosts?: string[]; /** FOL-669: the start's own budget. */ budget?: number | null; caps?: unknown; /** In/Out S3: the run.before hooks, as enqueueFlowRun's. */ beforeAdmit?: () => Promise<void>; /** The flow as the caller read it (and asked its run.before hooks about): run as is, never read again (Codex S3 r3). */ flow?: ReturnType<typeof listWorkspaceFlows>[number] } = {},
): Promise<RunRecord> {
  assertHeldRunsOn(opts.allowedHosts);
  if (opts.customer) await admitCustomerStart(tenant, opts.customer, opts.authorizedAt !== undefined ? { authorizedAt: opts.authorizedAt } : {});
  const flow = opts.flow?.name === flowName ? opts.flow : listWorkspaceFlows(tenant, workspace).find((f) => f.name === flowName);
  if (!flow) throw new Error(`flow ${flowName} not found`);
  const maxGroup = Math.max(...flow.steps.map((s) => s.group));
  if (fromStep < 1 || fromStep > maxGroup) {
    throw new Error(`flow ${flowName} has no step ${fromStep} (it has ${maxGroup})`);
  }
  await assertAccountActive(tenant);
  await assertProjectMoveAccess(tenant, workspace, true);
  await assertNotPaused(tenant, workspace);
  if (opts.caps !== undefined) await checkLaunchCaps(tenant, workspace, rewindReachableSteps(flow.steps, step => step.group >= fromStep), flow, opts.caps);
  // Who asked, same as a plain start: a person who starts a gated flow from
  // step 2 is still the person who started it, and the gate's "not your own
  // run" rule has to see that.
  const run = await admit(tenant, workspace, flowName, () => {
    return createFlowRun(tenant, workspace, flow.steps, flowName, "queued", [], startedBy, {
      test: isTestRun(tenant, workspace, flowName, opts), fresh: opts.fresh, effortOverride: flow.effort,
      caps: opts.caps, computeAdmission: true, fromGroup: fromStep,
    }, undefined, undefined, undefined, undefined, opts.customer, undefined, undefined, undefined, opts.payer ?? undefined, opts.allowedHosts, opts.budget, flow.model);
  }, opts.customer, opts.payer ?? null, opts.beforeAdmit);
  try {
    await enqueue({ tenant, workspace, runId: run.id }, { first: true });
  } catch (err) {
    // As a start from the first step does (FOL-729, Codex r1): it left a
    // queued record with no job and a key handed back.
    await enqueueFailed(tenant, workspace, run.id, err);
  }
  return run;
}

function withoutCompaction(c: RunContext): RunContext {
  const { compaction: _dropped, ...rest } = c;
  return rest;
}

/**
 * Re-run a finished flow from one of its steps, as a new run.
 *
 * The old record is never mutated — it is history, its outputs are archived
 * under its id, and its ledger line already paid for it. Instead the steps
 * before the chosen one are *carried*: copied with their results so later
 * steps read the same context they would have, marked `carriedFrom` so the
 * meter never bills them twice, their per-step costs zeroed because those
 * dollars are on the original run's line. Everything from the chosen step
 * on is reset to pending and simply runs.
 *
 * Everything after, not just the step itself, because a later step consumed
 * the earlier one's result — an emailer re-sent against a stale extraction
 * is the bug this exists to fix, not a feature.
 *
 * Fan-out instances in the reset range are dropped and their template step
 * restored, so the fan-out re-expands against the fresh result.
 */
/** What a re-run's start check is told (rerunFrom's beforeCreate). */
export interface RerunStart {
  target: { kind: "flow" | "agent"; name: string };
  /** The flow's `hooks:` as the flow reads now (undefined for an agent's run, or a flow deleted since). */
  flowHooks?: unknown;
  rerunOf: string;
  /** The step (1-based, in the trace) it starts from. */
  from: number;
  /** The edited instruction for that step, when one was given. */
  instruction: string | null;
  /** What that step will be told: the edit, else the flow's instruction now, else the recorded one. */
  task: string;
  /** The storage paths the source run was handed, which the re-run is handed again. */
  inputs: string[];
  test: boolean;
  customer?: string;
}

export async function rerunFrom(
  tenant: string,
  workspace: string,
  runId: string,
  from: { agent?: string; step?: number },
  startedBy: string | null = null,
  /** `instruction`: what the step it starts from is told this once, in
   *  place of the flow's (FOL-72 step 6) — try a fix before writing it in. */
  opts: {
    instruction?: string;
    budget?: unknown;
    caps?: unknown;
    allowedHosts?: unknown;
    /** FOL-595: who pays for the re-run (a user id): whoever asked for it,
     *  never the source run's payer. Unset: unattributed. */
    payer?: string | null;
    /** Plan limits slice 1b: when the request that re-runs it was let in. */
    authorizedAt?: number;
    /** In/Out S3: asked once the re-run is resolved and every native check
     *  passed, before anything is written — the door's run.before hooks. Throws
     *  to refuse; nothing is made. */
    beforeCreate?: (start: RerunStart) => Promise<void>;
  } = {},
): Promise<RunRecord> {
  const edited = typeof opts.instruction === "string" && opts.instruction.trim() ? opts.instruction.trim().slice(0, 20_000) : null;
  const source = readRun(tenant, workspace, runId);
  if (!source) throw refusal(`run ${runId} not found`, 404);
  // A shared-agent turn (FOL-550) is never re-run: a copy would join the shared conversation outside the one-at-a-time
  // rule and the published history. Every door re-runs through here (…/rerun, …/runs/bulk, the dashboard).
  if (source.context?.shared === true) {
    throw refusal(`run ${runId} is a turn of the project's shared agent — take the next turn instead (POST …/shared-agent)`, 409);
  }
  if (source.status !== "completed" && source.status !== "failed") {
    throw refusal(`run ${runId} is ${source.status} — only a finished run can be re-run`, 409);
  }
  // A step is a number in the trace, 1-based. 1.5 used to pass the bounds
  // check below and throw a TypeError on steps[0.5] — a 500 (30 Oct 2026).
  if (from.step !== undefined && !Number.isInteger(from.step)) {
    throw refusal(`step is a step's number in the trace, a whole number from 1 — not ${String(from.step)}`, 400);
  }

  const idx =
    typeof from.step === "number"
      ? from.step - 1 // 1-based on the API, because the trace numbers steps from 1
      : source.steps.findIndex((s) => s.agent === from.agent && !s.item && !isSplicedRecord(s));
  if (idx < 0 || idx >= source.steps.length) {
    throw new Error(
      from.agent
        ? `no step in run ${runId} runs agent "${from.agent}"`
        : `run ${runId} has no step ${from.step}`,
    );
  }
  if (isSplicedRecord(source.steps[idx])) {
    const s = source.steps[idx];
    throw new Error(
      s.subagentOf
        ? `step ${idx + 1} of run ${runId} is a job ${s.subagentOf} handed to ${s.agent}, not a step of the flow — re-run from ${s.subagentOf}'s step`
        : `step ${idx + 1} of run ${runId} is an on-fail rescue, not a step of the flow — re-run from the step it took over`,
    );
  }

  await assertAccountActive(tenant);
  await assertProjectMoveAccess(tenant, workspace, true);
  await assertNotPaused(tenant, workspace);
  // A blocked end customer's run is not re-run either (FOL-168).
  if (source.customer) await admitCustomerStart(tenant, source.customer, opts.authorizedAt !== undefined ? { authorizedAt: opts.authorizedAt } : {});
  // Nor a held one while held runs are off (FOL-695).

  // FOL-703: nor one that needs a feature this release does not hold — the
  // re-run would drop what it does not know to copy and run wider.
  const unknownNeeds = unknownRunNeeds(source);
  if (unknownNeeds.length) throw refusal(`run ${runId} needs ${unknownNeeds.join(", ")}, which this release does not hold — it cannot be re-run here; nothing was started`, 409);

  // Re-runs exist to iterate: fix the flow, re-run the step. So the reset
  // steps take their orders from the flow file as it reads *now*, not as it
  // read when the source run started — a re-run that replays a stale
  // instruction re-fails for the exact reason the author just fixed. That is
  // the instruction AND the step's options: a re-run that kept the old
  // `verify:` re-failed a fixed check (outreach, 2026-09-24), and one that
  // kept no `on-fail:` could not hand a BAD verifier to the rescuer just
  // added for it (medium-desk run-mv76fk77-ok5d, 2026-10-14). Matched
  // positionally over the run's template steps (fan-out instances aside) and
  // only where the agent still agrees; a reshaped flow falls back to the
  // recorded step, because guessing at alignment would rewrite the wrong
  // step's orders. Carried steps keep their history either way — they ran.
  const flows = listWorkspaceFlows(tenant, workspace);
  const flowName = recordedFlowName(tenant, workspace, source) ?? source.flow;
  const policyName = recordedFlowName(tenant, workspace, source, true);
  const policyFlow = flows.find(f => f.name === policyName);
  let expandedPolicy = policyFlow ?? null;
  if (policyFlow?.steps.some(step => step.subflow)) {
    try {
      expandedPolicy = loadFlow(tenant, workspace, policyFlow.name);
    } catch {
      // The parent still supplies policy when the recorded steps supply the layout.
      expandedPolicy = null;
    }
  }
  const currentFlow = source.policyFlow ? null : expandedPolicy;
  const budgetCeiling = resolveCaps([
    { source: "source run", values: { budget: launchBudgetOf(source) } },
    { source: "current flow", values: { budget: policyFlow?.budget ?? (/^(adhoc|cli|eval):/.test(source.flow) && !source.policyFlow ? launchBudgetCeiling(tenant, workspace, source.flow, source.steps[idx].agent) : null) } },
  ]).values.budget ?? null;
  const budget = runBudgetOverride(opts.budget, budgetCeiling);

  const templates = source.steps.filter((st) => !st.item && !isSplicedRecord(st) && !st.pickOf);
  const freshStep = (runIdx: number, flow = currentFlow) => {
    if (!flow || templates.length !== flow.steps.length) return null;
    const tIdx = templates.indexOf(source.steps[runIdx]);
    const now_ = flow.steps[tIdx];
    return now_ && now_.agent === source.steps[runIdx].agent ? now_ : null;
  };
  // Every option a flow step carries onto its run record (createRun in core),
  // so a fresh step replaces all of them — an option deleted from the flow
  // is deleted from the re-run too, not inherited from the source.
  const freshOptions = (f: NonNullable<ReturnType<typeof freshStep>>) => ({
    instruction: f.instruction,
    optional: f.optional ?? false,
    retryModels: f.retryModels, retryEffort: f.retryEffort, flowModel: f.flowModel, flowEffort: f.flowEffort,
    ignoredSettings: f[REMOVED_SETTINGS] ? Object.keys(f[REMOVED_SETTINGS]).filter(k => k !== "models") : undefined,
    approve: f.approve,
    when: f.when, case: f.case, else: f.else,
    retry: f.retry, timeout: f.timeout, verify: f.verify,
    loop: f.loop, until: f.until,
    each: f.each, eachPath: f.eachPath, max: f.max,
    onFail: f.onFail, waitSecs: f.waitSecs, waitTill: f.waitTill, waitFor: f.waitFor, ask: f.ask,
    preview: f.preview, delegate: f.delegate, output: f.output,
    schema: f.schema, schemaPath: f.schemaPath, parallel: f.parallel,
    maxTurns: f.maxTurns, limits: f.limits, nestedCaps: f.nestedCaps,
    // FOL-668: what the step is handed and whether it may reuse, as the flow says now.
    context: f.context, inputs: f.inputs, reuse: f.reuse,
    // FOL-708: the command as the flow says now, never the source run's (a fixed run: must run fixed).
    run: f.run,
  });

  // In/Out S3: what its run.before hooks are told, asked inside admit (after the waiting room, before money is held).
  const adhoc = source.flow.startsWith("adhoc:") ? source.flow.slice("adhoc:".length) : null;
  // One instance of a fan-out re-expands from its template: the task that runs is the template's (Codex S3 r2).
  const runsAt = source.steps[idx].item ? Math.max(0, source.steps.findIndex((st) => st.group === source.steps[idx]!.group && !st.item && !isSplicedRecord(st))) : idx;
  const rerunStart: RerunStart = {
    target: adhoc ? { kind: "agent", name: adhoc } : { kind: "flow", name: policyName ?? flowName },
    // A flow deleted since: its hooks are gone with it; the account's and the project's still apply.
    flowHooks: !adhoc && policyFlow ? flowStartHooks(policyFlow) : undefined,
    rerunOf: source.id,
    from: idx + 1,
    instruction: edited,
    // What the step it starts from will be told (the edit, else the flow's now, else the recorded one), and what
    // the source was handed: the run is made with both (Codex S3 r1).
    task: edited ?? freshStep(runsAt)?.instruction ?? source.steps[runsAt]!.instruction ?? "",
    inputs: (source.inputs ?? []).map((f) => f.path),
    test: source.test === true,
    ...(source.customer ? { customer: source.customer } : {}),
  };
  // Asked once the new run's steps are built (inside admit): the task is the first step that will run, as
  // built — never an edit or an instance that the rebuild skipped (Codex S3 r3).
  const beforeAdmit = opts.beforeCreate
    ? () => opts.beforeCreate!({ ...rerunStart, task: steps.find((st) => st.status === "pending")?.instruction ?? rerunStart.task })
    : undefined;
  const now = new Date().toISOString();
  type Step = RunRecord["steps"][number];
  const steps: Step[] = [];
  const rebuilt = new Map<Step, Step>();
  // sandbox: own jobs sit at the end of the record, whatever step asked for
  // them: those of a carried step are carried with it.
  // FOL-668: the chooser a delegate pick (pickOf) came from — same agent, a delegate: list, same group, nearest before.
  const chooserOf = (i: number) => {
    let j = i - 1;
    while (j >= 0 && !(source.steps[j]!.agent === source.steps[i]!.pickOf && source.steps[j]!.delegate?.length && source.steps[j]!.group === source.steps[i]!.group)) j--;
    return j;
  };
  // Choosers that run again and whose picks are marked: those picks are dropped and the chooser picks afresh. A run
  // from before picks were marked keeps its picks and its chooser stays expanded, as before (Codex r4).
  const rePickers = new Set(source.steps.flatMap((st, i) => (st.pickOf && chooserOf(i) >= idx ? [chooserOf(i)] : [])));
  // A chooser that picked nobody has no picks to drop: it chooses again too (its own event says so) (Codex r5).
  source.steps.forEach((st, i) => {
    if (i >= idx && st.delegated && (st.pickedNone || st.events?.some((e) => e.text?.startsWith("delegate: chose nobody")))) rePickers.add(i);
  });
  const carriedJobs = new Set(source.steps.slice(0, idx).flatMap((st) => (st.delegations ?? []).map((d) => d.id)));
  for (let i = 0; i < source.steps.length; i++) {
    const s = source.steps[i];
    const nestedCaps = [...(s.nestedCaps ?? [])];
    const current = freshStep(s.pickOf ? chooserOf(i) : i, expandedPolicy);
    for (const front of current?.nestedCaps ?? []) {
      if (!nestedCaps.some(previous => isDeepStrictEqual(previous, front))) nestedCaps.push(front);
    }
    const heldNestedCaps = nestedCaps.length ? nestedCaps : undefined;
    if (i < idx || (s.subagentOf && s.delegation && carriedJobs.has(s.delegation))) {
      steps.push({
        ...s,
        nestedCaps: heldNestedCaps,
        // Its events are replaced below: an empty choice recorded only as an event (before pickedNone) moves onto the record.
        ...(s.delegated && !s.pickedNone && s.events?.some((e) => e.text?.startsWith("delegate: chose nobody")) ? { pickedNone: true } : {}),
        carriedFrom: runId,
        ...(s.loopNotes ? { loopNotes: { ...s.loopNotes, sourceRun: s.loopNotes.sourceRun ?? source.id } } : {}),
        // Its goes in waiting were the source run's (FOL-713 B3b-4).
        goes: undefined,
        // Its bytes are the source run's; any it moves again here, its own.
        traffic: null,
        proxyTraffic: null,
        meterId: undefined,
        costUsd: null,
        // Its side-model spend too: kept, it counted against this run's budget for that agent (Codex FOL-668 r3).
        sideCostUsd: undefined,
        computeSecs: null,
        startupSecs: null,
        // Ran there: its model calls are on that run, like its events.
        calls: undefined,
        events: [
          { t: now, type: "info", text: `carried from ${runId} — ran there, shown here as context` },
        ],
      });
      continue;
    }
    if (s.item) continue; // an instance of a fan-out that will re-expand
    // A delegate pick whose chooser runs again: the chooser picks afresh (Codex FOL-668 r3). A pick whose chooser is
    // carried stays, and runs again as asked.
    if (s.pickOf && rePickers.has(chooserOf(i))) continue;
    // An on-fail rescue in the reset range is not work of the flow: its step
    // is reset to pending and will be rescued afresh if it fails again. Copied,
    // it ran as an ordinary step (21 Oct 2026: blog-desk rerun
    // run-mvho48lc-l1cd started with 77 fixers pending). Rescues BEFORE the
    // chosen step are kept, carried like the rest: they ran, and the step
    // they took over shows their result, so the trace stays truthful.
    if (isSplicedRecord(s)) continue;
    const fresh = freshStep(i);
    const step = { ...(fresh ? { ...s, ...freshOptions(fresh) } : s), ...(i === idx && edited ? { instruction: edited } : {}) };
    steps.push({
      ...step,
      nestedCaps: heldNestedCaps,
      // Resolve settings afresh even if the flow changed shape and this step could not be matched.
      model: undefined, models: undefined, effort: undefined, modelSource: undefined, effortSource: undefined,
      requestModel: undefined, requestEffort: undefined, requestedEffort: undefined,
      status: "pending",
      events: [],
      result: null,
      costUsd: null,
      computeSecs: null,
      startupSecs: null,
      // The source run's model calls are that run's (FOL-54 step 4).
      calls: undefined,
      attempts: 0,
      skipReason: undefined,
      // The time it waited for was read from the source run: read again, or a
      // re-run with a later time would start at the old one.
      ...(step.waitTill !== undefined ? { waitUntil: undefined } : {}),
      approvedAt: undefined,
      // The source run's answer is not this run's (Codex r2): the new approval says its own, or nothing.
      approvalNote: undefined,
      // FOL-669: a budget gate's answer was the source run's; the new run's
      // budget is read afresh (tries and sideCostUsd are cleared below).
      budgetGate: undefined,
      // FOL-793/794: and so was the opening a person answered, and their yes
      // to its agent.before hooks: the new run's start is asked about again.
      gate: undefined,
      startApprovals: undefined,
      item: undefined,
      // A fresh loop budget, not none: the runner reads an unset
      // loopRemaining as zero, so `undefined` here exhausted every critic
      // loop on its first cycle and no re-run ever sent a draft back to
      // its writer (2026-09-22: three desks, "failed after 3 cycles" with
      // the validator run exactly once).
      loopRemaining: step.loop,
      loopNotes: undefined,
      // The source step's sandbox is that run's, and long gone: carrying the
      // ref made the runner try to re-attach ("sandbox foldrun-run-… is
      // gone — the step cannot be resumed") instead of renting a fresh one.
      sandbox: null,
      launchBudgetReservationUsd: undefined,
      carriedFrom: undefined,
      // So are the bytes its sandboxes moved: this run's goes add their own
      // (Codex, 3 Dec 2026 — copied, a re-run billed the source's again).
      traffic: undefined,
      actual: undefined,
      // The proxy's receipt was that run's: this run's step gets its own.
      proxyTraffic: undefined,
      meterId: undefined,
      // Its jobs were that run's; this run's are its own.
      delegations: undefined,
      // What that run's store would not keep is that run's (FOL-496).
      outputsRefused: undefined,
      outputsRefusedCount: undefined,
      // So are its attempt rows: recordAttempt sums them into the step's cost and compute, and copied they billed
      // the source run's attempts again in this one (Codex, FOL-668 review, 3 Dec 2026).
      tries: undefined,
      // And its goes in waiting (FOL-713 B3b-4).
      goes: undefined,
      attemptId: undefined,
      // FOL-668: a reused answer, its evidence and why it was not kept were that run's.
      reusedFrom: undefined,
      reuseEvidence: undefined,
      reuseSpoiled: undefined,
      reuseTried: undefined,
      pinnedRun: undefined,
      // A chooser running again expands its new picks (its old ones were dropped above).
      delegated: rePickers.has(i) ? undefined : s.delegated,
      pickedNone: rePickers.has(i) ? undefined : s.pickedNone,
      // Side-model spend and data were that run's too: inherited, side spend counted against this run's budget, and a
      // no-data answer here would sit beside the old data (Codex FOL-668 r2).
      sideCostUsd: undefined,
      data: undefined,
      // FOL-162: a re-run of a conversation turn reads the conversation at
      // the first step it runs — from step 1 that is the step the task
      // reaches; from a later one, the history would otherwise reach no
      // step at all. What that step was given is written when it starts.
      conversationTurn: source.context && i === idx ? true : undefined,
      history: undefined,
      // FOL-163: likewise the inputs — what the source was handed, held
      // again for this run below.
      inputsTurn: source.inputs?.length && i === idx ? true : undefined,
    });
    rebuilt.set(s, steps.at(-1)!);
  }

  // The rerun keeps the recorded groups but takes the current flow's options.
  // The review must follow the writer in both layouts, including any dispatch
  // that could run between their groups.
  const sourceWriter = source.steps[idx];
  const notes = sourceWriter.loopNotes;
  if (notes?.criticGroup !== undefined && (!notes.sourceRun || notes.sourceRun === source.id) && currentFlow) {
    const sourceCritics = templates.filter((s) =>
      s.group === notes.criticGroup && s.agent === notes.from && s.loop && s.until);
    const sourceCritic = sourceCritics[0];
    const criticIndex = sourceCritics.length === 1 ? source.steps.indexOf(sourceCritic) : -1;
    const writer = rebuilt.get(sourceWriter);
    const critic = criticIndex > idx ? rebuilt.get(sourceCritic) : undefined;
    const currentWriter = freshStep(idx);
    const currentCritic = critic ? freshStep(criticIndex) : null;
    const matchingSteps = sourceCritic?.each ? source.steps.filter((s) =>
      s.agent === sourceCritic.agent && s.group === sourceCritic.group && !isSplicedRecord(s) && !s.pickOf) : [];
    const instances = matchingSteps.filter((s) => s.item);
    const issuer = !sourceCritic?.each ? sourceCritic
      : matchingSteps.length === 2 && instances.length === 1 ? instances[0] : undefined;
    const sameFanOut = (reviewer: FlowStep) => reviewer.each === sourceCritic.each
      && (!reviewer.each || (reviewer.eachPath === sourceCritic.eachPath && reviewer.max === sourceCritic.max));
    // The rewind clears the reviewer's output. The trace records the actual
    // decision and the receiving writer, even if the run ends before another pass.
    const sentBack = issuer?.loop && issuer.until
      && (issuer.status === "skipped" || (issuer.status === "pending" && source.status === "failed"))
      && !saysUntilMarker(issuer.result ?? null, issuer.until)
      && issuer.events.slice(issuer.tryEventsFrom ?? 0).some((e) =>
        e.type === "info" && e.text?.startsWith(`loop: result does not say "${issuer.until}" on a line of its own — winding back one group`))
      && sourceWriter.events.findLast((e) => e.type === "info" && e.text?.startsWith("loop: sent back"))
        ?.text === `loop: sent back with [[${notes.from}]]'s notes (round ${notes.round} of ${notes.of})`;
    const workspaceRoot = workspaceDir(tenant, workspace);
    const csvWithinWorkspace = (agent: string, raw: string) =>
      resolveAgentPath(workspaceRoot, path.join(workspaceRoot, "agents", agent), raw)
        .startsWith(path.resolve(workspaceRoot) + path.sep);
    const reviewFollows = <T extends FlowStep>(
      layout: T[], worker: T, reviewer: T, original: (step: T, index: number) => Step | undefined,
    ) => {
      if (worker.run !== undefined || worker.each || worker.context === "inputs"
        || !reviewer.loop || !reviewer.until || !sameFanOut(reviewer) || reviewer.group <= worker.group) return false;
      const reviewerIndex = layout.indexOf(reviewer);
      const fallbackMarker = reviewer.else && reviewer.when && whenRowsPath(reviewer.when) === null
        ? reviewer.when : undefined;
      const route = reviewer.case ?? fallbackMarker;
      return !layout.some((s, i) => {
        if (s.group === worker.group && s.delegate?.length) return true;
        if (s.group > worker.group && s.group < reviewer.group) return true;
        if (s.group !== reviewer.group) return false;
        // Earlier matching cases win over a case reviewer. A matching case
        // anywhere in the group suppresses a fallback reviewer.
        if (route && (!reviewer.case || i < reviewerIndex) && s.case && markerPresent(route, s.case)) {
          // The rerun writer can populate a CSV before the group expands or checks its conditions.
          const whenPath = s.when ? whenRowsPath(s.when) : null;
          if (whenPath !== null && !csvWithinWorkspace(s.agent, whenPath)) return false;
          if (s.each === "rows" && s.eachPath) return csvWithinWorkspace(s.agent, s.eachPath);
          if ((!s.each || s.each === "lines")
            && (!s.when || s.when === reviewer.when || whenPath !== null)) return true;
        }
        if (i >= reviewerIndex || !s.loop || !s.until) return false;
        // The recorded critic was first to complete on that pass. An earlier
        // conditional reviewer may have run on a later pass of the same loop.
        const before = original(s, i);
        return !(before?.loop && before.until && before.group === sourceCritic.group
          && source.steps.indexOf(before) < criticIndex && (s.when || s.case || s.else) && !s.each && !before.each
          && reviewer.when === sourceCritic.when && reviewer.case === sourceCritic.case && reviewer.else === sourceCritic.else
          && before.when === s.when && before.case === s.case && before.else === s.else);
      });
    };
    const originals = new Map([...rebuilt].map(([before, after]) => [after, before]));
    if (sentBack && writer && critic && currentWriter && currentCritic
      && !steps.some((s) => s.pickOf && s.group === writer.group)
      && reviewFollows(currentFlow.steps, currentWriter, currentCritic, (_, i) => templates[i])
      && reviewFollows(steps, writer, critic, (s) => originals.get(s))) {
      writer.loopNotes = { ...notes, sourceRun: notes.sourceRun ?? source.id };
    }
  }

  const runnable = rewindReachableSteps(steps, step => step.status === "pending");
  const inheritedFlowCaps = [...(source.inheritedFlowCaps ?? [])];
  if (source.flowCaps && !isDeepStrictEqual(source.flowCaps, policyFlow?.caps) &&
      !inheritedFlowCaps.some(front => isDeepStrictEqual(front, source.flowCaps))) inheritedFlowCaps.push(source.flowCaps);
  const ceilingCompute = resolveCaps([
    { source: "source run", values: { ...source.compute } },
    { source: "current flow", values: { ...policyFlow?.compute } },
  ]).values;
  const capPolicy = { caps: policyFlow?.caps, inheritedFlowCaps, compute: ceilingCompute };
  if (opts.allowedHosts === null && source.allowedHosts) {
    throw capRefusal("allowedHosts", source.allowedHosts.join(", ") || "no hosts");
  }
  const allowedHosts = opts.allowedHosts === undefined ? source.allowedHosts :
    launchAllowedHosts(tenant, workspace, runnable, capPolicy, opts.allowedHosts);
  if (source.allowedHosts && allowedHosts?.some(host => !source.allowedHosts!.includes(host))) {
    throw capRefusal("allowedHosts", source.allowedHosts.join(", ") || "no hosts");
  }
  assertHeldRunsOn(allowedHosts);
  const runCaps = await checkLaunchCaps(tenant, workspace, runnable, capPolicy, opts.caps, source.runCaps);
  const compute = resolveCaps([
    { source: "flow", values: ceilingCompute },
    { source: "run", values: { ...readCompute(runCaps?.compute).value } },
  ]).values;

  const run = await admit(tenant, workspace, flowName, () => {
    const r: RunRecord = {
      id: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      flow: flowName,
      ...runFlowIdentities(tenant, workspace, flowName, source.policyFlow ? policyName ?? source.policyFlow : undefined),
      ...(currentFlow ? { modelOverride: currentFlow.model, effortOverride: currentFlow.effort }
        : { modelOverride: source.modelOverride, effortOverride: source.effortOverride }),
      // An edited compaction turn is an ordinary turn: it drops the compaction tag with the flag.
      tags: edited && source.context?.compaction ? source.tags?.filter((t) => t !== "compaction") : source.tags,
      status: "queued",
      startedAt: now,
      finishedAt: null,
      // The re-run is a new run and the person re-running it is who started
      // it — not whoever started the source. Without this a person could
      // re-run their own failed gated flow and approve the gate themselves.
      ...(startedBy ? { startedBy: startedBy.trim().toLowerCase() } : {}),
      // A test run's re-run is a test run: the carried steps' results came
      // from a run that sent nothing, and the fresh steps must not be the
      // first to act on them for real.
      ...(source.test ? { test: true } : {}),
      // FOL-668: "re-run from here" runs the steps it names: a reuse: step among them is not answered from a kept
      // answer (it is still kept, for later runs).
      fresh: true,
      // A snapshot run's re-run works on the same folder (Part B3).
      ...(source.snapshot ? { snapshot: { id: source.snapshot.id } } : {}),
      // A turn of a conversation is re-run as a turn of the same one (FOL-162):
      // the earlier turns it reads are those before the re-run was made.
      // Except a compaction turn re-run with another instruction: that is
      // no longer a checkpoint request, so it is an ordinary turn.
      ...(source.context ? { context: edited && source.context.compaction ? withoutCompaction(source.context) : source.context } : {}),
      ...(source.input ? { input: source.input } : {}),
      // Session messages the source turn included are part of what it was
      // asked: the re-run reads the same ones (they stay the source's).
      ...(source.context && source.sessionMessages?.length ? { sessionMessages: source.sessionMessages } : {}),
      ...(source.inputs?.length ? { inputs: source.inputs } : {}),
      // FOL-168: for the same end customer.
      ...(source.customer ? { customer: source.customer } : {}),
      // FOL-695: held to the same hosts — a re-run never runs wider.
      ...(source.policyFlow ? { policyFlow: policyName ?? source.policyFlow } : {}),
      ...(runCaps ? { runCaps } : {}),
      ...(Object.keys(compute).length ? { compute } : {}),
      ...(capPolicy.caps ? { flowCaps: capPolicy.caps } : {}),
      ...(inheritedFlowCaps.length ? { inheritedFlowCaps } : {}),
      launchBudgetUsd: budget ?? budgetCeiling,
      budgetUsd: budget ?? budgetCeiling,
      ...(budget !== undefined ? { budgetFrom: "run" as const, budgetAsked: budget }
        : budgetCeiling !== null ? { budgetFrom: source.budgetFrom ?? "flow" } : {}),
      ...(allowedHosts ? { allowedHosts } : {}),
      // FOL-703: and needs what the source needed, and what it carries.
      ...(runNeedsOf(source).length ? { needs: runNeedsOf(source) } : {}),
      // FOL-595: who asked for the re-run pays for it, as they started it.
      ...(opts.payer ? { payer: opts.payer } : {}),
      rerunOf: { run: runId, step: idx + 1, ...(edited ? { instruction: edited } : {}) },
      steps,
    };
    writeRun(tenant, workspace, r);
    return r;
  }, source.customer, opts.payer ?? null, beforeAdmit);
  if (run.inputs?.length) await holdBeforeQueued(tenant, workspace, run.inputs, run.id);
  if (run.snapshot) await pinBeforeQueued(tenant, workspace, run.snapshot.id, run.id);
  try {
    await enqueue({ tenant, workspace, runId: run.id }, { first: true });
  } catch (err) {
    // As every other start does (FOL-729): a run no worker touched is taken
    // back; one that cannot be is named on the error (runLeft), so the API
    // answers with it and a keyed retry does not start a second (Codex r11, r12).
    await enqueueFailed(tenant, workspace, run.id, err);
  }
  return run;
}

/** Claim the oldest pending job, or null. Loses every race gracefully. */
/**
 * Order the pending queue FAIRLY across accounts, not by arrival alone.
 *
 * A plain `readdir().sort()` is FIFO by the timestamp in each filename, which
 * is correct for one account and wrong the moment there are two: an account
 * enqueuing five hundred jobs puts every other customer behind all five
 * hundred of them. That is the difference between "the platform is slow" and
 * "that account is slow", and it is the complaint you cannot answer once you
 * have it.
 *
 * So: round-robin by account, FIFO within each. Every account's oldest job
 * before anyone's second, every account's second before anyone's third. A busy
 * account still finishes all its work and still takes more of the queue than a
 * quiet one — it simply cannot make the quiet one wait behind its whole
 * backlog.
 *
 * A round counts what is already running (`claimed`, per account): a job's
 * turn is its account's claimed jobs plus its place in the account's queue,
 * as the Postgres claim does (queue-db.ts claimNextDb). Without it the order
 * was fair within one snapshot and unfair across claims — each claim
 * recomputed it and took the first, and the account whose oldest job was
 * oldest went first every time, so a quiet account's one job still waited
 * behind a flood's whole backlog (Codex review, FOL-123).
 *
 * The tenant comes from the job BODY, not the filename: the name is
 * `<ms>-<runId>.json` and every runId begins `run-`, so a name-derived tenant
 * would put every account in one bucket and silently degrade to the FIFO this
 * replaces. claimNext already reads each candidate for its notBefore, so this
 * costs the same reads, done once.
 */
export function fairOrder(entries: { name: string; tenant: string }[], claimed: ReadonlyMap<string, number> = new Map()): string[] {
  const byTenant = new Map<string, string[]>();
  for (const e of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const list = byTenant.get(e.tenant);
    if (list) list.push(e.name);
    else byTenant.set(e.tenant, [e.name]);
  }
  // Within a turn, accounts in the order their OLDEST job arrived, so
  // round-robin does not quietly become alphabetical-by-account.
  const queues = [...byTenant.entries()].sort((a, b) => a[1][0].localeCompare(b[1][0]));
  const turns: { name: string; turn: number; account: number }[] = [];
  queues.forEach(([tenant, names], account) => {
    const running = tenant ? claimed.get(tenant) ?? 0 : 0;
    names.forEach((name, i) => turns.push({ name, turn: running + i, account }));
  });
  return turns.sort((a, b) => a.turn - b.turn || a.account - b.account).map((t) => t.name);
}

/** How many claimed jobs each account has in the file queue right now. */
function claimedByTenant(): Map<string, number> {
  const out = new Map<string, number>();
  const dir = queueDir("claimed");
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const job = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as QueueJob;
      if (job.tenant) out.set(job.tenant, (out.get(job.tenant) ?? 0) + 1);
    } catch {
      // mid-write or mid-release: not counted this claim
    }
  }
  return out;
}

/** Pending jobs with the tenant each belongs to, unreadable ones last so a
 *  file caught mid-write is retried rather than dropped from the ordering. */
function pendingWithTenant(dir: string): { name: string; tenant: string }[] {
  const out: { name: string; tenant: string }[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const job = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as QueueJob;
      // Held by its own deadline: not a candidate, and not counted against
      // its account's share either.
      if (job.notBefore && new Date(job.notBefore).getTime() > Date.now()) continue;
      if (!accountNameRetired(job.tenant) && !claimedFileFor(job.runId)) out.push({ name, tenant: job.tenant });
    } catch {
      out.push({ name, tenant: "" }); // mid-write; the claim path settles it
    }
  }
  return out;
}

/**
 * Take the next job, or null.
 *
 * `release` replaces the claimed FILE the caller used to delete: with a
 * database the claim is a row, and handing back a closure means the worker
 * does not have to know which store it is talking to — the one place that
 * could get "finished with this job" wrong is here, not at every call site.
 * `touch` is the heartbeat's, for the same reason.
 *
 * On the table a claim is signed with its own token, the worker's name and
 * a sequence: `<host>:<pid>-<rand>/<n>`. Signed with the worker's name
 * alone, a slot that handed a run back (overlap:, the plan cap, a wait:)
 * and was slow to reach its finally could release — delete — the row a
 * second slot of the SAME worker had just claimed for that run, since both
 * carried one owner. The token makes a release and a heartbeat this
 * claim's and no other's.
 */
/**
 * The run's workspace brought level with the heads before the worker runs it
 * (14 Nov 2026, read-your-writes): with revisions.mirror on, this pod's copy
 * is refreshed every few seconds, so a run started right after a deploy on
 * another pod would have run the agent as it was — or not found it. Bounded
 * (FRESH_RUN_MS); a sync that fails or is slow leaves the copy as it is,
 * as the poll would.
 */
const FRESH_RUN_MS = 5_000;
async function freshBeforeRun(tenant: string, workspace: string): Promise<void> {
  if (!mirrorOn()) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    syncFromHeads(tenant, workspace).catch((err) => opsError("revisions.fresh_run_failed", err, { tenant, workspace }, "warn")),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FRESH_RUN_MS);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function claimNext(): Promise<
  { job: QueueJob; release: () => Promise<void>; touch: () => Promise<boolean>; token?: string } | null
> {
  if (databaseEnabled()) {
    let job: Awaited<ReturnType<typeof claimNextDb>> = null;
    let token = "";
    // A shared turn whose sender lost the role since it was queued is refused at the claim, before anything of it
    // runs (Codex r4): its job is gone then, and the next claim is tried.
    for (let tries = 0; tries < 10; tries++) {
      claimSeq = (claimSeq + 1) % 1_000_000_000;
      token = `${WORKER_OWNER}/${claimSeq}`;
      // Each attempt is its own decision: in-process trust can move while an
      // earlier attempt was being admitted (Codex r3).
      if (tries > 0 && (await inProcessClaimRefusal())) return null;
      job = await claimNextDb(token, defaultAccountCap());
      if (!job) return null;
      const { admitSharedClaim } = await import("./shared-agent.ts");
      const claimed = job;
      const said = await admitSharedClaim(claimed, token).catch(async (err) => {
        // Not known: the claim goes back, nothing of it runs now; the next pass looks again.
        opsError("queue.shared_claim_check_failed", err, { runId: claimed.runId });
        await handBackDb(claimed.runId, token).catch(() => false);
        return "unknown" as const;
      });
      if (said === "go") break;
      if (said === "unknown") return null;
      job = null;
    }
    if (!job) return null;
    await recordClaimed(job.tenant, job.workspace, job.runId);
    await freshBeforeRun(job.tenant, job.workspace);
    return {
      job: job as QueueJob,
      release: () => releaseDb(job.runId, token),
      touch: () => touchClaimDb(job.runId, token),
      // The claim's own token: a dispatch refusal proves it holds the run (FOL-713 B3b-4).
      token,
    };
  }

  return underQueueLock(claimFileJob);
}

function moveClaimToPending(claim: string, job: QueueJob) {
  if (pendingFileFor(job.runId)) return fs.unlinkSync(claim); // existing installations with a pending wake-up
  fs.mkdirSync(queueDir("pending"), { recursive: true });
  fs.renameSync(claim, path.join(queueDir("pending"), jobFileName(job)));
  syncDirectory(queueDir("pending"));
  syncDirectory(queueDir("claimed"));
}

function claimFileJob() {
  const pending = queueDir("pending");
  if (!fs.existsSync(pending)) return null;
  // A job with an unexpired notBefore stays where it is: a wait: is a deadline
  // in the queue, and skipping is cheaper than claim-and-repark. That filter
  // now lives in pendingWithTenant, which has to open each job anyway.
  for (const name of fairOrder(pendingWithTenant(pending), claimedByTenant())) {
    const from = path.join(pending, name);
    const token = crypto.randomUUID() + "~" + name;
    const to = path.join(queueDir("claimed"), token);
    fs.mkdirSync(queueDir("claimed"), { recursive: true });
    try {
      fs.renameSync(from, to);
    } catch {
      continue; // someone else claimed it between readdir and rename
    }
    syncDirectory(queueDir("claimed"));
    syncDirectory(pending);
    try {
      const job = JSON.parse(fs.readFileSync(to, "utf8")) as QueueJob & { requeue?: boolean };
      if (job.requeue) {
        delete job.requeue;
        writeFileWhole(to, JSON.stringify(job));
      }
      return {
        job, token,
        release: async () => underQueueLock(() => {
          if (!fs.existsSync(to)) return;
          const record = JSON.parse(fs.readFileSync(to, "utf8")) as QueueJob & { requeue?: boolean };
          if (record.requeue) moveClaimToPending(to, record);
          else {
            fs.unlinkSync(to);
            syncDirectory(queueDir("claimed"));
          }
        }),
        touch: async () => {
          try {
            const now = new Date();
            fs.utimesSync(to, now, now);
            return true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw err;
          }
        },
      };
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      fs.rmSync(to, { force: true }); // unreadable job — drop it, the run
      continue; //                       record survives for reconcile to see
    }
  }
  return null;
}

/** How long a `queued` record with no job row must have sat unchanged
 *  before recovery lines it up (the Postgres queue; see recoverQueue). */
const QUEUED_GRACE_MS = Number(process.env.FOLDRUN_QUEUED_GRACE_MS) || 2 * 60_000;

export interface QueueRecovery {
  requeued: string[];
  dropped: string[];
}

/**
 * Boot-time sweep, before any worker starts. Two repairs:
 *
 * - claimed/ is emptied back into pending/. On a single host, a claimed job
 *   with no live worker process is an interrupted one; re-driving is safe
 *   because driveRun continues a partly-finished record rather than
 *   restarting it. (reconcileRuns will separately have failed the steps that
 *   were mid-flight, which is correct — their processes are gone.)
 *
 * - every `queued` run with no job file gets one. The record is authority;
 *   a lost queue directory must not strand runs in `queued` forever.
 *
 * Also drops pending jobs whose run is already terminal — the inverse
 * orphan, from an approval decided while its resume job still sat pending.
 */
export async function recoverQueue(): Promise<QueueRecovery> {
  const requeued: string[] = [];
  const dropped: string[] = [];

  if (databaseEnabled()) {
    // Two differences from the file path, and both are the point of the move.
    //
    // A claim carries WHEN it was made, so an abandoned one is recoverable at
    // any time rather than only at boot before any worker starts — which is
    // what lets a second worker pick up after a first is killed, instead of the
    // run waiting for someone to restart the platform.
    //
    // And a run that finished while its job sat there is dropped by asking the
    // record, exactly as before: the queue's one fact is "nobody is driving
    // this yet", and the record is still the source of truth for the rest.
    const dead = await recoverDeadClaims();
    if (dead.length) requeued.push(`${dead.length} claim(s) of dead worker(s)`);
    const stale = await recoverStaleDb(CLAIM_STALE_MS);
    if (stale) requeued.push(`${stale} stale claim(s)`);
    const q = orm();
    if (q) {
      const rows = await q.select({ runId: queueTable.runId, tenant: queueTable.tenant, workspace: queueTable.workspace, claimedAt: queueTable.claimedAt }).from(queueTable);
      for (const r of rows) {
        // A claim still held (the stale and dead ones were handed back above)
        // is a live driver's: it may have saved its run's end and still owe
        // its last save, which the claim fence refuses once the row is gone.
        // Its own release drops the row.
        if (r.claimedAt) continue;
        const run = readRun(r.tenant, r.workspace, r.runId);
        // A workspace still on its files (its records could not all be moved at
        // boot) that answers "no such run" may simply have a file this process
        // cannot read: its job is kept, never dropped on that evidence.
        if (!run && workspaceOnFiles(r.tenant, r.workspace)) {
          opsLog("warn", "queue.recovery_skipped_on_files", { tenant: r.tenant, workspace: r.workspace, runId: r.runId });
          continue;
        }
        if (!run || run.status === "completed" || run.status === "failed") {
          await removeDb(r.runId);
          dropped.push(r.runId);
        }
      }
      // And the file path's second repair: a `queued` run with no row gets
      // one. Only once its record has sat still for a while — this boot is
      // one pod of several, and a run another pod admitted a moment ago has
      // its record written before its row (enqueueFlowRun), so a young
      // record is an enqueue in flight, not a stranded run.
      const lined = await queuedRunIdsDb();
      const now = Date.now();
      for (const tenant of listTenants()) {
        for (const workspace of listWorkspaces(tenant)) {
          for (const summary of listRunSummaries(tenant, workspace.name)) {
            // A shared run refused at its claim after it had started owes a stop (its record asks for it, written with
            // its job's deletion, Codex r5): a worker that died before making it left its sandbox alive. Made here.
            if (summary.status === "running" && summary.context?.shared === true && !lined.has(summary.id)) {
              const run = readRun(tenant, workspace.name, summary.id);
              if (run?.status === "running" && run.stopRequested === true) {
                try {
                  stopRun(tenant, workspace.name, summary.id, { by: "the shared agent's admission" });
                  dropped.push(summary.id);
                } catch (err) {
                  opsError("queue.recovery_shared_stop_failed", err, { tenant, workspace: workspace.name, runId: summary.id });
                }
              }
              continue;
            }
            if (summary.status !== "queued" || lined.has(summary.id)) continue;
            // A shared-agent turn's record is written with its job, in one transaction (FOL-690): one without a job
            // was never started under the agent's claim, so it is never lined up here (the finisher settles it).
            // One whose turn no longer holds the agent (a finisher died between settling the turn and the run) is failed
            // and its hold let go there, under the agent row lock (Codex r3).
            if (summary.context?.shared === true) {
              const { settleLoneSharedRun } = await import("./shared-agent.ts");
              const settled = await settleLoneSharedRun(tenant, workspace.name, summary.id).catch((err) => {
                opsError("queue.recovery_shared_failed", err, { tenant, workspace: workspace.name, runId: summary.id });
                return false;
              });
              if (settled) dropped.push(summary.id);
              else opsLog("warn", "queue.recovery_skipped_shared", { tenant, workspace: workspace.name, runId: summary.id });
              continue;
            }
            const touched = runUpdatedMs(tenant, workspace.name, summary.id);
            if (touched === null) continue;
            const age = now - touched;
            if (age < QUEUED_GRACE_MS) continue;
            if (!(await snapshotKeptOrFailed(tenant, workspace.name, summary.id))) continue;
            await enqueue({ tenant, workspace: workspace.name, runId: summary.id, tags: summary.tags });
            requeued.push(summary.id);
          }
        }
      }
    }
    return { requeued, dropped };
  }

  underQueueLock(() => {
    const claimed = queueDir("claimed");
    if (fs.existsSync(claimed)) {
      for (const name of fs.readdirSync(claimed)) {
        if (!name.endsWith(".json")) continue;
        fs.mkdirSync(queueDir("pending"), { recursive: true });
        try {
          const source = path.join(claimed, name);
          const job: QueueJob = JSON.parse(fs.readFileSync(source, "utf8"));
          if (pendingFileFor(job.runId)) fs.unlinkSync(source);
          else fs.renameSync(source, path.join(queueDir("pending"), name.slice(name.lastIndexOf("~") + 1)));
          requeued.push(name);
        } catch {
          // a racing recovery already moved it
        }
      }
    }

    const pending = queueDir("pending");
    if (fs.existsSync(pending)) {
      for (const name of fs.readdirSync(pending)) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(pending, name);
        try {
          const job = JSON.parse(fs.readFileSync(file, "utf8")) as QueueJob;
          const run = readRun(job.tenant, job.workspace, job.runId);
          if (!run || run.status === "completed" || run.status === "failed") {
            fs.rmSync(file, { force: true });
            dropped.push(name);
          }
        } catch {
          fs.rmSync(file, { force: true });
          dropped.push(name);
        }
      }
    }
  });

  for (const tenant of listTenants()) {
    for (const workspace of listWorkspaces(tenant)) {
      for (const summary of listRunSummaries(tenant, workspace.name)) {
        if (summary.status !== "queued") continue;
        if (pendingFileFor(summary.id) || claimedFileFor(summary.id)) continue;
        if (!(await snapshotKeptOrFailed(tenant, workspace.name, summary.id))) continue;
        underQueueLock(() => {
          if (pendingFileFor(summary.id) || claimedFileFor(summary.id)) return;
          publishPending({ tenant, workspace: workspace.name, runId: summary.id, tags: summary.tags });
          requeued.push(summary.id);
        });
      }
    }
  }

  return { requeued, dropped };
}

/** When a run that parked goes back to the queue to be claimed again: its
 *  earliest `wait:` deadline still ahead, or — parked for room (27 Oct
 *  2026) — FOLDRUN_ROOM_RECHECK_SEC from now, whichever is sooner. Null for
 *  a run that is not parked on either (a gate's park waits for its answer). */
export function parkedNotBefore(run: Pick<RunRecord, "status" | "parkedAt" | "steps">, now = Date.now()): string | null {
  if (run.status !== "queued" || !run.parkedAt) return null;
  const due = run.steps
    .filter((st) => st.status === "pending" && st.waitUntil)
    .map((st) => new Date(st.waitUntil!).getTime())
    .filter((t) => t > now);
  if (run.steps.some((st) => st.status === "pending" && st.roomWait)) due.push(now + roomRecheckMs());
  return due.length ? new Date(Math.min(...due)).toISOString() : null;
}

/** How long a run parked for room waits in the queue before it is claimed
 *  to look again: FOLDRUN_ROOM_RECHECK_SEC, default 20 s. */
function roomRecheckMs() {
  const n = Number(process.env.FOLDRUN_ROOM_RECHECK_SEC);
  return Number.isFinite(n) && n > 0 ? n * 1000 : 20_000;
}

// How many runs drive at once. A run is mostly waiting on a model, so this
// is about memory and fairness, not CPU. Overridable per install.
function concurrency() {
  const n = Number(process.env.FOLDRUN_CONCURRENCY);
  return Number.isInteger(n) && n > 0 ? n : 2;
}

/** The install's default for how many runs ONE account may have in flight
 *  across the whole fleet, for an account with no cap of its own.
 *  FOLDRUN_CONCURRENCY is a pod's slots; this is a tenant's share of all of
 *  them, enforced at claim time in the database, so it holds however many
 *  worker pods there are. Unset is no cap — right for a single-account box,
 *  wrong for a platform, where a fan-out flow would otherwise take every
 *  slot in the fleet until it finished. */
function defaultAccountCap() {
  const n = Number(settingText("FOLDRUN_ACCOUNT_CONCURRENCY"));
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Where the job stands: the account's lane plus the flow's own. A run
 *  with no flow (an ad-hoc agent run) carries the account's alone. */
async function priorityFor(tenant: string, workspace: string, flowName: string | null | undefined): Promise<number> {
  let flowLevel: unknown = null;
  if (flowName) {
    try {
      flowLevel = loadFlow(tenant, workspace, flowName)?.priority ?? null;
    } catch {
      // an unreadable flow is not a reason to refuse the run; it queues at normal
    }
  }
  return (await accountPriority(tenant)) + priorityWeight(flowLevel);
}

/** Where a job stands in the queue: its account's cap, its lane and its
 *  account's weight — what every row a worker writes must carry. */
async function laneOf(job: QueueJob, flow?: string) {
  return {
    accountCap: await accountCapFor(job.tenant),
    // The flow is passed when its record is not written yet (a shared turn's start writes both in one transaction).
    priority: await priorityFor(job.tenant, job.workspace, flow ?? readRun(job.tenant, job.workspace, job.runId)?.flow),
    accountWeight: await accountWeight(job.tenant),
  };
}

/** The cap to carry on a job: the account's own number, or the plan's when
 *  billing is on — the same rule the run-start check applies. */
async function accountCapFor(tenant: string): Promise<number | null> {
  const limit = await accountConcurrency(tenant);
  if (limit && (limit.source === "account" || billing().enabled())) return limit.cap;
  return null;
}

/** How often the worker gives waiting jobs the run cap their account's plan
 *  says now (FOL-713 step 6, slice 2): a job carries the cap it was lined up
 *  with, and the claim's SQL steps over it at that cap, so without this a
 *  plan bought while runs wait would not let them start until one ended. */
const CAP_REFRESH_MS = 30_000;
let capsRefreshedAt = 0;
let capsRefreshing = false;
export async function refreshWaitingCaps(now = Date.now()): Promise<number> {
  // One pass at a time, and the next one a full interval after this one ends (Codex r2 #5).
  if (!databaseEnabled() || capsRefreshing || now - capsRefreshedAt < CAP_REFRESH_MS) return 0;
  capsRefreshing = true;
  try {
    return await refreshPass();
  } finally {
    capsRefreshing = false;
    capsRefreshedAt = Date.now();
  }
}
async function refreshPass(): Promise<number> {
  let changed = 0;
  const seen = new Map<string, (number | null)[]>();
  for (const r of await waitingCapsDb()) seen.set(r.tenant, [...(seen.get(r.tenant) ?? []), r.cap]);
  for (const [tenant, caps] of seen) {
    try {
      const cap = await accountCapFor(tenant);
      if (caps.some((c) => c !== cap)) changed += await setWaitingCapDb(tenant, cap);
    } catch (err) {
      // One account's plan that cannot be read leaves its rows as they are.
      opsError("worker.cap_refresh_failed", err, { tenant });
    }
  }
  return changed;
}
/** Tests: the next refresh runs at once. */
export function resetCapRefreshForTests(): void {
  capsRefreshedAt = 0;
}

const POLL_MS = 1000;
/** How often the worker tries shared-agent turns that wait with nothing to start them (kickWaitingShared). */
const SHARED_KICK_MS = Number(process.env.FOLDRUN_SHARED_KICK_MS) || 30_000;

type FileSweepCursor = { tenant: string; project: string };

const FILE_SWEEP_PROJECTS = 100;

/** Directory order varies between pods. Keep only the next page in name order
 *  across both layouts, yielding the event loop between directory buffers. */
async function fileProjectPage(tenants: string[], after?: FileSweepCursor): Promise<FileSweepCursor[]> {
  const page: FileSweepCursor[] = [];
  for (const tenant of tenants) {
    if (after && tenant < after.tenant) continue;
    const limit = FILE_SWEEP_PROJECTS - page.length;
    let names = new Set<string>();
    for (const layout of WORKSPACES_DIRS) {
      const dir = path.join(accountDir(tenant), layout);
      try {
        for await (const entry of await fs.promises.opendir(dir)) {
          const name = entry.name;
          if (name.startsWith(".") || (after?.tenant === tenant && name <= after.project)) continue;
          if (!entry.isDirectory()) {
            if (!entry.isSymbolicLink()) continue;
            const target = await fs.promises.stat(path.join(dir, name)).catch(() => null);
            if (!target?.isDirectory()) continue;
          }
          names.add(name);
          if (names.size >= 2 * limit) names = new Set([...names].sort().slice(0, limit));
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") opsError("storage.expired_files_sweep_failed", err, { tenant });
      }
    }
    for (const project of [...names].sort().slice(0, limit)) page.push({ tenant, project });
    if (page.length === FILE_SWEEP_PROJECTS) break;
  }
  return page;
}

export async function sweepProjectFiles(tenants: string[]): Promise<void> {
  const file = path.join(dataRoot(), ".file-expiry-cursor");
  const db = databaseEnabled();
  let after: FileSweepCursor | undefined;
  if (db) {
    after = markGet<FileSweepCursor>("", "file-expiry");
  } else {
    try {
      after = JSON.parse(await fs.promises.readFile(file, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  let projects = await fileProjectPage(tenants, after);
  if (!projects.length && after) projects = await fileProjectPage(tenants);
  let remaining = 100;
  const now = Date.now();
  let last: FileSweepCursor | undefined;
  for (const cursor of projects) {
    last = cursor;
    const { tenant, project } = cursor;
    try {
      while (remaining > 0) {
        const batch = Math.min(SWEEP_PER_CALL, remaining);
        const n = await sweepExpiredApiFiles(tenant, project, now, batch);
        remaining -= n;
        if (n < batch) break;
      }
    } catch (err) {
      opsError("storage.expired_files_sweep_failed", err, { tenant, workspace: project });
    }
    if (!remaining) break;
  }
  if (last && (remaining === 0 || projects.length === FILE_SWEEP_PROJECTS)) {
    if (db) markPut("", "file-expiry", "", last);
    else {
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(last));
      await fs.promises.rename(tmp, file);
    }
  } else if (after) {
    if (db) markDelete("", "file-expiry", "");
    else await fs.promises.rm(file, { force: true });
  }
}

/**
 * The worker's hourly pass over every account.
 *
 * The engine's half runs on every install: holds a spend budget no longer
 * needs (a run stopped, deleted or never written), run costs that could not
 * be recorded when the run finished, and the history window
 * (FOLDRUN_RETENTION_DAYS). Billing's half — the wallet guard, dunning, a
 * hand-placed plan's renewal, the daily lines and expired credit — runs
 * only where this install charges for runs (billing.ts). Until 25 Oct 2026
 * the whole pass sat behind that check, so an install without billing never
 * released an orphaned budget hold, never re-drove a run's cost and never
 * pruned old runs.
 */
export async function hourlyHousekeeping(): Promise<void> {
  const money = billing().enabled();
  const cutoff = runRetentionCutoff();
  const day = new Date().toISOString().slice(0, 10);
  const guarded: Record<string, number> = {};
  const tenants = listTenants();
  await sweepProjectFiles(tenants).catch(err => opsError("storage.expired_files_sweep_failed", err));
  for (const tenant of tenants) {
    try {
      // Holds whose run is over some other way — stopped, deleted, a
      // driver that died — and holds whose run never came to exist.
      const freed = await sweepReservations(tenant);
      if (freed) opsLog("info", "billing.reservations_released", { tenant, count: freed });
      // Runs whose charge could not be recorded when they finished: the
      // marker is the promise, this is where it is kept.
      const owed = await redriveUnsettled(tenant);
      if (owed.settled.length) opsLog("info", "billing.redrive_settled", { tenant, count: owed.settled.length });
      // The wallet guard, dunning and a hand-placed plan's renewal:
      // billing's hourly look at this account (billing.ts).
      if (money) {
        const guard = await billing().hourly(tenant);
        if (guard) guarded[guard] = (guarded[guard] ?? 0) + 1;
      }
      // The daily lines and the retention prune read every run file of
      // the account (accountUsage sums them; the prune walks them). They
      // are idempotent per day, so they run ONCE per day per account —
      // the marker below — and the other twenty-three sweeps skip them.
      // A day that errored is not marked and is retried next hour.
      if (accruedToday(tenant) === day) continue;
      if (money) {
        const usage = await accountUsage(tenant);
        // The daily lines and credit that expired unused (billing.ts).
        await billing().daily(tenant, usage.totals.storageBytes);
      }
      // The history window (retention.ts): finished runs past it, deleted.
      if (cutoff !== null) {
        // Each run's end customer is recorded before the run goes (plan
        // limits slice 1b): a failure here prunes nothing this hour.
        await import("./tracked-customers.ts").then((m) => m.captureRunHistory(tenant, cutoff));
        const pruned = pruneRunHistory(tenant, cutoff);
        if (pruned) opsLog("info", "runs.pruned", { tenant, count: pruned });
      }
      // Held inputs whose run is gone (FOL-163): a run's delete releases its
      // own; this finds what a crash in between left behind.
      for (const ws of listWorkspaces(tenant)) {
        const swept = await sweepHeldInputs(tenant, ws.name, (id) => readRun(tenant, ws.name, id) !== null);
        if (swept) opsLog("info", "storage.held_inputs_swept", { tenant, workspace: ws.name, runs: swept });
      }
      markAccruedToday(tenant, day);
    } catch (err) {
      opsError("billing.accrual_failed", err, { tenant });
    }
  }
  // The audit log's window, across every row at once (retention.ts).
  await pruneAuditLog().catch((err) => opsError("audit.prune_failed", err));
  // Where waiting-list entries joined from, once joined or past the window.
  await forgetStaleWaitlistOrigins().catch((err) => opsError("signup.waitlist_origin_prune_failed", err));
  // The runs' wide events (run-events.ts): a run that ended without its end
  // write is finished from its record, a trace still to send is sent, and
  // rows past the run-history window go with the runs they describe.
  await sweepRunEvents();
  // Admitted koder cloud turns whose answer was not sent back at their end (FOL-466).
  await sweepSessionTurns(readRun);
  // Session messages bound to a run that never came to be wait again (FOL-467).
  await freeStrandedMessages()
    .then((n) => n && opsLog("info", "session_messages.stranded_freed", { count: n }))
    .catch((err) => opsError("session_messages.stranded_failed", err));
  await pruneInboxReads().catch((err) => opsError("session_messages.reads_prune_failed", err));
  if (cutoff !== null) {
    const n = await pruneRunEvents(cutoff);
    if (n) opsLog("info", "run_events.pruned", { count: n });
    // Request rows (FOL-482) go with the runs they named.
    await pruneRunRequests(cutoff, (t, w, id) => readRun(t, w, id) !== null)
      .then((gone) => gone && opsLog("info", "run_requests.pruned", { count: gone }))
      .catch((err) => opsError("run_requests.prune_failed", err));
  }
  // A2A tasks that ended more than 90 days ago (a2a-tasks.ts): the runs
  // they served have their own retention; the protocol's map need not
  // outlive the window a caller could still ask about. Each task's stored
  // state is first brought up to its run's, so one nobody polled after its
  // run ended is ended too, and goes with the rest.
  await pruneA2aTasks()
    .then((n) => n && opsLog("info", "a2a.tasks_pruned", { count: n }))
    .catch((err) => opsError("a2a.task_prune_failed", err));
  // One line an hour that says the guard looked, and at what: the proof
  // on the box that it runs hourly and not once a day.
  if (money) opsLog("info", "wallet.guard_checked", { count: tenants.length, tries: Object.values(guarded).reduce((a, n) => a + n, 0) });
  const { unsettledRuns, reservedUsd, reservedCount } = await billingMetrics();
  opsLog("info", "billing.summary", { count: unsettledRuns, usd: Number(reservedUsd.toFixed(2)), tries: reservedCount });
}

/** The day the account's daily lines were last written, or null. */
function accruedToday(tenant: string): string | null {
  // A row first (marks.ts); the file an older release wrote after it.
  if (marksInDatabase()) {
    const row = markGet<{ day: string }>(tenant, "accrued");
    if (row?.day) return row.day;
  }
  try {
    return fs.readFileSync(path.join(accountDir(tenant), ".accrued"), "utf8").trim() || null;
  } catch {
    return null;
  }
}
function markAccruedToday(tenant: string, day: string): void {
  if (marksInDatabase()) return markPut(tenant, "accrued", "", { day });
  fs.mkdirSync(accountDir(tenant), { recursive: true });
  fs.writeFileSync(path.join(accountDir(tenant), ".accrued"), day);
}

/** How long a claim may go unrenewed before another worker may take the job.
 *  Checked at boot only (recoverQueue), never while a worker is live — which
 *  is what makes it safe for a step with no `timeout:` to run for hours. */
const CLAIM_STALE_MS = Number(process.env.FOLDRUN_CLAIM_STALE_MS) || 30 * 60_000;
/** How often a driving worker renews its claim. */
export const CLAIM_RENEW_MS = Math.max(10_000, Math.floor(CLAIM_STALE_MS / 3));

// One worker per data directory, enforced at runtime rather than by a YAML
// comment. Same shape as the scheduler's lease: a file naming its holder,
// renewed each tick, stale after three missed renewals, takeover by
// read-then-write. The worst case is one bounded double-claim attempt during
// a handover — and claimNext's rename already makes a double-claim lose
// cleanly. What this prevents is the quiet catastrophe: a second worker
// replica double-DRIVING every run on shared storage.
// Observed 2026-08-28: Next bundles this module more than once, each bundle
// runs its own worker loop, and they share the lease file — one holds it and
// drains, the others defer. When the holder's interval dies (its bundle was
// torn down) the queue sits idle until the lease goes stale and a surviving
// loop takes over. At 90s that handover window read as a stalled platform —
// runs queued for minutes with healthz green. 30s is still thirty missed
// renewals (the tick is 1s), far beyond jitter, and it bounds the outage a
// dead holder can cause to half a minute.
const WORKER_LEASE_STALE_MS = 30_000;
// The hostname first, because it is also the worker lease's key: a claim
// signed `<host>:<pid>-<rand>` names the lease that proves its driver is
// alive, which is what lets a dead worker's claims be handed back at once
// instead of after CLAIM_STALE_MS (2026-09-15: a worker roll with three runs
// in flight parked them for half an hour).
const WORKER_OWNER = `${os.hostname()}:${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
/** The per-claim part of a claim's token (claimNext). */
let claimSeq = 0;

/**
 * Is a claim's driver gone? `holder` is who holds the worker lease under the
 * claimant's hostname right now (null: nobody). The claimant is alive only
 * if it is that very holder — the worker, so a claim's `/<n>` is set aside
 * before comparing. A claim with no hostname in it predates this shape and
 * is left to the stale window. Pure, so the rule is testable.
 */
export function claimOwnerDead(claimedBy: string | null, holder: string | null, self = WORKER_OWNER): boolean {
  if (!claimedBy) return false;
  const worker = claimedBy.split("/")[0];
  if (worker === self) return false;
  const host = worker.split(":")[0];
  if (!host || host === worker) return false;
  return holder !== worker;
}

/**
 * Hand back every claim whose worker is dead. Postgres queue with Redis
 * only: that is where more than one worker exists and where the lease can
 * be asked. Elsewhere the stale window in recoverQueue still applies.
 */
export async function recoverDeadClaims(): Promise<string[]> {
  if (!databaseEnabled() || !cacheEnabled()) return [];
  const back: string[] = [];
  for (const row of await claimedRowsDb()) {
    if (!row.claimedBy) continue;
    const host = row.claimedBy.split(":")[0];
    if (!host || host === row.claimedBy) continue;
    const holder = await leaseOwner(`worker:${host}`);
    if (holder === undefined) continue; // Redis unreadable: decide nothing
    if (!claimOwnerDead(row.claimedBy, holder)) continue;
    if (await deadClaimBackDb(row.runId, row.claimedBy)) {
      back.push(row.runId);
      opsLog("error", "queue.claim_handed_back", { runId: row.runId, worker: row.claimedBy });
    }
  }
  return back;
}

// What the lease is scoped to. On the file queue there can only ever be one
// driver per data directory, so the lease is global. On the Postgres queue
// a claim is `FOR UPDATE SKIP LOCKED` and heartbeated, so N pods may each
// drive their own runs — and the global lease was the one thing left
// serialising them: with three worker replicas, two idled. What a lease
// still has to prevent there is the in-process case (Next bundles this
// module more than once, each bundle runs its own loop), and that is per
// pod: the hostname. A worker HPA becomes real capacity instead of standby.
function workerLeaseKey(): string {
  return databaseEnabled() ? `worker:${os.hostname()}` : "worker";
}

function workerLeaseFile() {
  return path.join(dataRoot(), ".worker-lease");
}

/**
 * True when this process holds (or just took) the worker lease.
 *
 * Redis when there is one, the file otherwise. The difference is not
 * cosmetic: the file version reads, decides, then writes, so two workers can
 * both read "stale" and both write — its own comment admits the worst case is
 * one bounded double-claim during a handover. `SET NX PX` has no such window,
 * which is what makes more than one worker replica safe at all.
 */
export async function holdsWorkerLease(now = Date.now()): Promise<boolean> {
  if (cacheEnabled()) {
    const state = await takeLease(workerLeaseKey(), WORKER_OWNER, WORKER_LEASE_STALE_MS);
    return state.held;
  }

  return underQueueLock(() => renewFileWorkerLease(now));
}

function renewFileWorkerLease(now: number): boolean {
  const file = workerLeaseFile();
  try {
    const current = JSON.parse(fs.readFileSync(file, "utf8")) as { owner: string; renewedAt: number };
    if (current.owner !== WORKER_OWNER && now - current.renewedAt < WORKER_LEASE_STALE_MS) return false;
  } catch {
    // no lease yet, or unreadable — claimable
  }
  // A takeover — the previous holder stopped renewing. Say so: a queue that
  // sat idle through a handover window is otherwise indistinguishable from
  // one that never had work, and this line is how the next stall gets a
  // timestamped trail instead of a shrug.
  try {
    const prev = JSON.parse(fs.readFileSync(file, "utf8")) as { owner: string; renewedAt: number };
    if (prev.owner !== WORKER_OWNER) {
      opsLog("error", "worker.lease_taken_over", { worker: prev.owner, secs: Math.round((now - prev.renewedAt) / 1000) });
    }
  } catch {
    /* no previous lease — first boot */
  }
  const tmp = `${file}.${WORKER_OWNER}`;
  fs.writeFileSync(tmp, JSON.stringify({ owner: WORKER_OWNER, renewedAt: now }));
  fs.renameSync(tmp, file);
  return true;
}

/**
 * Runs that have, or are about to have, a driver — for a reconcile that
 * must not close them. Any row in the queue: a claimed one is being driven
 * by some worker, a pending one (a hand-back from a rolled worker, a
 * parked run whose wait ended) will be claimed within a second. On the
 * file queue there is one worker, whose own drivingRuns set says what it
 * holds; its pending files are read the same way.
 */
// A read that failed is thrown, never an empty set: a reconcile closes every
// run not in this set, so "the database did not answer" read as "nothing is
// live" would fail runs other workers are driving (Codex review, 11 Dec 2026:
// boot retries while the database is out and the scheduler ticks through an
// outage now that liveness leaves the worker running).
export async function liveClaimedRunsOrThrow(): Promise<Set<string>> {
  if (!databaseEnabled()) return new Set();
  return queuedRunIdsDb();
}

/** Hand the lease back on a clean shutdown, so the next worker starts driving
 *  immediately instead of waiting out the TTL. */
export async function releaseWorkerLease(): Promise<void> {
  if (cacheEnabled()) await releaseLease(workerLeaseKey(), WORKER_OWNER);
}

/**
 * Whether a LIVE worker holds the lease on this data directory — a pure
 * read that never writes (a probe taking a stale lease would hold it while
 * running no worker, quietly stopping every run). Deliberately not "is it
 * me": Next bundles this module separately for routes and for the worker's
 * process hook, so identity comparison across bundles always said false.
 * The operational question is that a worker exists, not which copy asked.
 */
export async function peekWorkerLease(now = Date.now()): Promise<boolean> {
  if (cacheEnabled()) return databaseEnabled() ? anyLeaseHeld("worker:") : leaseHeld("worker");
  try {
    const current = JSON.parse(fs.readFileSync(workerLeaseFile(), "utf8")) as { renewedAt: number };
    return now - current.renewedAt < WORKER_LEASE_STALE_MS;
  } catch {
    return false;
  }
}

let started = false;
/** Set by startWorker: stops its timers (tests only — production stops on a signal). */
let stopTimers: (() => void) | null = null;
/** For tests: stop the worker started in this process, so its polling no
 *  longer keeps the database pool (and the process) alive. */
export function stopWorkerForTests(): void {
  stopTimers?.();
  stopTimers = null;
  started = false;
}

/**
 * The worker loop: claim → drive → delete the job. One per process, started
 * beside the scheduler. Parked and finished runs both end with the job file
 * deleted — for a parked run the *approval* mints the next job, so a job in
 * claimed/ always means "a driver is (or died) on it", never "waiting".
 */
/**
 * Refuse to serve more than one tenant without step isolation.
 *
 * Without FOLDRUN_RUN_ISOLATION, a step runs in the platform's own process:
 * correct on a laptop, where there is nothing to isolate from, and
 * catastrophic for a multi-tenant install, where one tenant's agent would run
 * with the platform's filesystem, its vault and every other tenant's data in
 * reach. Nothing used to refuse that configuration — a missing or misspelled
 * env var degraded silently from "sandboxed" to "shared", and the only symptom
 * was a run trace nobody was reading.
 *
 * So it is a boot condition now, not a footnote. A single-tenant install (the
 * CLI, a developer's box) is unaffected; the moment a second account exists,
 * or FOLDRUN_MULTI_TENANT=1 says one is coming, isolation must be configured.
 */
export function assertIsolationSafe(): void {
  const isolation = process.env.FOLDRUN_RUN_ISOLATION;
  // On a cluster the sandbox is the RuntimeClass (gVisor). Without it a pod
  // is built on plain runc (FOL-237): no tenant count to wait for, it is wrong
  // the first time a step runs.
  if (isolation === "k8s" && !process.env.FOLDRUN_RUNNER_RUNTIME?.trim()) {
    throw new Error("refusing to start: FOLDRUN_RUN_ISOLATION is k8s but FOLDRUN_RUNNER_RUNTIME (the gVisor RuntimeClass) is not set. Run pods would start on the node's own kernel.");
  }
  if (isolation === "container" || isolation === "k8s") return;

  const declared = process.env.FOLDRUN_MULTI_TENANT === "1";
  let tenants: string[] = [];
  try {
    tenants = listTenants();
  } catch (err) {
    // Unreadable is not "one account": without isolation that is refused
    // (in-process trust, 2 Dec 2026). It used to boot as if single-account.
    throw new Error(`refusing to start: the organization list could not be read (${err instanceof Error ? err.message : String(err)}), and FOLDRUN_RUN_ISOLATION is unset, so steps would run in this process. Set FOLDRUN_RUN_ISOLATION=k8s or =container, or fix the data directory.`);
  }
  if (!declared && tenants.length <= 1) return;

  const why = declared
    ? "FOLDRUN_MULTI_TENANT=1 is set"
    : `${tenants.length} organizations exist (${tenants.slice(0, 4).join(", ")}${tenants.length > 4 ? ", …" : ""})`;
  throw new Error(
    `refusing to start: ${why}, but FOLDRUN_RUN_ISOLATION is ` +
      `${isolation ? `"${isolation}", which is not a recognised mode` : "unset"}. ` +
      `Steps would run in this process, sharing the platform's filesystem, vault and ` +
      `every organization's data. Set FOLDRUN_RUN_ISOLATION=k8s (a cluster) or =container ` +
      `(one box). Single-account installs may run without it.`,
  );
}

/**
 * Take a slot, then claim; give the slot back when nothing was claimed or
 * the claim threw. A claim that threw (the database or its pooler refusing,
 * 11 Dec 2026) kept its slot for good, so a worker that rode out an outage
 * came back with every slot taken and never claimed again.
 */
export async function claimInSlot<T>(slot: { take(): void; give(): void }, claim: () => Promise<T | null>): Promise<T | null> {
  slot.take();
  let got: T | null;
  try {
    got = await claim();
  } catch (err) {
    slot.give();
    throw err;
  }
  if (!got) slot.give();
  return got;
}

/** Each claim this process drives: when it was last renewed (or taken). */
const claimRenewals = new Set<{ at: number; active: boolean }>();

/** When the least recently renewed claim this process drives was last
 *  renewed; 0 when it drives none. A database out of reach stops the
 *  renewals, and past FOLDRUN_CLAIM_STALE_MS a booting worker hands such a
 *  claim out by age, so liveness restarts this worker before that (Codex
 *  review, 11 Dec 2026: the claims' own clock, not the health check's). The
 *  time, not an age: the probe thread ages it with its own clock, so a held
 *  main loop cannot freeze it. */
export function oldestClaimRenewedAt(): number {
  let oldest = 0;
  for (const r of claimRenewals) if (r.active && (oldest === 0 || r.at < oldest)) oldest = r.at;
  return oldest;
}

/** When this process last finished a queue tick. A worker whose event
 *  loop is blocked — a stalled NFS read inside a sync fs call, on
 *  2026-09-25 — keeps its lease and its health endpoint's "ok" while
 *  driving nothing; the health endpoint reads this and says so. */
let lastTickAt = 0;

/** Milliseconds since the last completed tick; 0 before the worker starts. */
export function workerTickAge(now = Date.now()): number {
  return started && lastTickAt ? now - lastTickAt : 0;
}

export function startWorker() {
  if (started || process.env.FOLDRUN_DISABLE_WORKER === "1") return;
  started = true;
  lastTickAt = Date.now();

  // The egress proxy lives with the worker: the process that drives a step
  // is the one holding that step's lease. Listens only when pods have been
  // told where to find it; otherwise steps materialise secrets as before.
  // FOLDRUN_EGRESS_IN_WORKER=0: the proxy runs as its own pods (egress.ts,
  // FOLDRUN_ROLE=egress) and the Service routes there, so a worker restart
  // no longer cuts every step's model call (6 Oct 2026). Leases are in
  // Redis either way, so the worker still writes and renews them.
  if (egressUrl() && process.env.FOLDRUN_EGRESS_IN_WORKER !== "0") {
    startEgressProxy()
      .then(({ port }) => opsLog("info", "egress.listening", { port }))
      .catch((err) => opsError("egress.start_failed", err));
  }

  let inFlight = 0;
  // The jobs this process is driving, so a shutdown can hand them back.
  const driving = new Map<string, { job: QueueJob; token?: string }>();

  let stopping = false;
  let batchPolls = 0;
  const tickOnce = async (abandoned: () => boolean) => {
    // Not the holder → not a worker this tick. A web replica pointed at the
    // same data, or a second worker from a misapplied manifest, idles here
    // instead of double-driving runs.
    if (!(await holdsWorkerLease()) || stopping || abandoned()) return;
    if (databaseEnabled()) void batchTick();
    void refreshWaitingCaps().catch((err) => opsError("worker.cap_refresh_failed", err));
    while (!stopping && !abandoned() && inFlight < concurrency()) {
      // In-process only: who may write an agent can change after boot without
      // a guarded write (in-process-trust.ts). Asked fresh before each claim;
      // while refused, claim nothing. Capacity is read again after the wait.
      if (await inProcessClaimRefusal()) return;
      if (stopping || abandoned() || inFlight >= concurrency()) return;
      // Reserve the slot BEFORE awaiting the claim. The await yields, and a
      // second tick arriving in that window would read the same inFlight and
      // claim past the concurrency cap — the file queue never showed this
      // because its claim was synchronous.
      const claim = await claimInSlot(
        {
          take: () => void (inFlight += 1),
          give: () => void (inFlight -= 1),
        },
        claimNext,
      );
      if (!claim) return;

      driving.set(claim.job.runId, { job: claim.job, token: claim.token });
      drivenUnder(claim.job.runId, claim.token);
      void (async () => {
        // Set while this worker must not let the job go (FOL-713 B3b-4c).
        let keepClaim = false;
        // Every deferral of this claimed job: back to pending under this
        // claim, never the clearing upsert; and never deleted by the release
        // below — a hand-back that fails is retried in the background until
        // it lands or the claim is someone else's, so a funded hold is never
        // stranded or dropped (FOL-713 B3b-4c, Codex r5).
        const defer = async (job: QueueJob) => {
          // The file queue's hand-back writes a fresh pending file: its
          // claimed one is still the release's to remove.
          keepClaim = true;
          try {
            await dispatchFaults.beforeHandBack?.();
            await handBack(job, claim.token);
          } catch (err) {
            opsError("worker.hand_back_failed", err, { runId: job.runId });
            void handBackUntilDone(job, claim.token);
          }
        };
        // Renew the claim for as long as this run is driven. recoverStaleDb
        // hands back any claim older than the stale window, and nothing used
        // to renew one — so a run longer than that window was handed to the
        // next worker to boot while this one was still driving it, and both
        // drove. No-op on the file queue, where a claim is a renamed file.
        // The same beat renews the run's egress leases: a step's
        // credentials stay reachable for exactly as long as it is driven,
        // however long that is — the platform sets no clock on user work.
        // This claim's own renewal record: only a renewal that updated the
        // row this worker still owns counts, and a heartbeat that answers after
        // the run ended changes nothing (Codex r12).
        const renewal = { at: Date.now(), active: true };
        claimRenewals.add(renewal);
        const heartbeat = setInterval(() => {
          void claim.touch().then((renewed) => { if (renewed && renewal.active) renewal.at = Date.now(); }).catch(() => {});
          void renewEgressLeases(claim.job.runId).catch(() => {});
        }, CLAIM_RENEW_MS);
        heartbeat.unref?.();
        try {
          const { tenant, workspace, runId, modelOverride, tags } = claim.job;
          const run = readRun(tenant, workspace, runId);
          if (run && (run.status === "completed" || run.status === "failed") && !drivingRuns.has(runId)) {
            return;
          }
          if (run && drivingRuns.has(runId)) {
            // Already being driven in this process: reconcile resumes an
            // idle parked run directly, outside the queue, and this job was
            // minted for the same resume while every slot was busy. Two
            // loops on one record run every remaining step twice. The live
            // driver re-enqueues the run if it parks again, so the job is
            // simply dropped.
            opsLog("info", "worker.duplicate_job_dropped", { runId });
            return;
          }
          // Drive anything not finished and not still waiting on a person.
          // `queued` and (via boot recovery) `running` trivially qualify; a
          // parked run qualifies once no step is still asking — and if one
          // still is, dropping the job is right, because the decision that
          // resolves it will enqueue a fresh one. The run's own status is asked
          // too: an agent held by a hook's question (FOL-794) waits while the
          // run still works or waits for room for the others of its group, and
          // that work has only this job.
          const stillAsking = run?.status === "awaiting-approval" && run.steps.some((s) => s.status === "awaiting-approval");
          // The kill switch: a run lined up before its account or workspace
          // was paused, and not begun, waits out the pause instead of
          // starting (Codex review — a backlog drained past the switch).
          // A minute, not at once: a paused queue would otherwise spin.
          // A run already under way goes on; `stop` is for that.
          // "Not begun" is queued and never parked: a run parked on a `wait:`
          // carries parkedAt, and a rerun's copied step times say nothing
          // about whether the new run itself ever ran.
          try {
            await dispatchFaults.beforeMoveLookup?.(claim.job);
            await assertProjectMoveAccess(tenant, workspace, true);
          } catch (err) {
            if ((err as { code?: string }).code === "project_not_found") return;
            opsError("worker.move_lookup_failed", err, { runId });
            await defer({ ...claim.job, notBefore: new Date(Date.now() + 5_000).toISOString() });
            return;
          }
          if (run && run.status === "queued" && !run.parkedAt && pauseOf(await adminState(tenant), workspace)) {
            await defer({ ...claim.job, notBefore: new Date(Date.now() + 60_000).toISOString() });
            return;
          }
          // The subscription again, before compute is taken (23 Nov 2026):
          // a run admitted while the plan was live — a schedule, a backlog —
          // does not start after it ended, past a filled allowance, or past
          // extra usage's limit. A run already under way goes on.
          if (run && run.status === "queued" && !run.parkedAt) {
            const no = await dispatchRefusal(tenant, undefined, run.pricing ?? null);
            if (no === "retry") {
              await defer({ ...claim.job, notBefore: new Date(Date.now() + 60_000).toISOString() });
              return;
            }
            if (no) {
              // Not failed (its money could not be settled now, or the claim
              // was lost): back to the queue while this worker still holds
              // it, never dropped with a funded hold (FOL-713 B3b-4c).
              const failed = await notStartedForBilling(tenant, workspace, run, no).catch((err) => {
                opsError("queue.not_started_write_failed", err, { runId: run.id });
                return false;
              });
              if (!failed) {
                await defer({ ...claim.job, notBefore: new Date(Date.now() + 60_000).toISOString() });
              }
              return;
            }
          }
          // overlap: queue — one run of this flow at a time; later ones keep
          // their place and start when the live one finishes. Same shape as
          // the plan cap below: back to the tail, when not whether.
          const flowInfo = run
            ? listWorkspaceFlows(tenant, workspace).find((f) => f.name === run.flow)
            : null;
          if (
            run && run.status === "queued" && flowInfo?.overlap === "queue" &&
            listRunSummaries(tenant, workspace).some(
              (r) => r.flow === run.flow && r.id !== run.id && r.status === "running",
            )
          ) {
            // The finally below removes the claim file and gives the slot
            // back — doing either here double-counted: every deferral
            // leaked inFlight downward, quietly raising real concurrency.
            await defer(claim.job);
            return;
          }

          // The account's parallelism, enforced where a run would actually
          // start. At the cap, the job returns to the queue's tail rather
          // than running — admission was already paid for at enqueue; this
          // only decides when, never whether. `concurrency:` on the account
          // beats the install's plan number, and applies whether or not
          // billing is on: an operator who wrote it meant it.
          // An account's own number always applies; the plan's only where
          // billing is on, as before — a self-hoster's install is not a plan.
          const limit = await accountConcurrency(tenant);
          const capApplies = limit !== null && (limit.source === "account" || billing().enabled());
          if (
            run && run.status !== "completed" && run.status !== "failed" && !stillAsking &&
            capApplies && (await countRunning(tenant, runId)) >= limit!.cap
          ) {
            // The finally below removes the claim file and gives the slot
            // back — doing either here double-counted: every deferral
            // leaked inFlight downward, quietly raising real concurrency.
            await defer(claim.job);
            return;
          }
          // Cloud koder turns at once (FOL-713 step 6, slice 2): the plan's
          // figure, beside runs at once. A turn past it waits for one of the
          // account's own to end, never fails. Two claimed at the last slot
          // both see each other and both go back, each after its own short
          // wait, so one of them takes the slot next time.
          if (run && run.status !== "completed" && run.status !== "failed" && !stillAsking && isCodeTurn(run)) {
            // A count or a plan that cannot be read now: the turn goes back to
            // wait a little, never dropped from the queue (Codex r2 #2).
            const full = await (async () => {
              const codeCap = await accountCodeSessions(tenant);
              return codeCap !== null && (await countRunningCodeTurns(tenant, runId)) >= codeCap;
            })().catch((err) => {
              opsError("worker.code_turn_cap_unreadable", err, { tenant, runId }, "warn");
              return true;
            });
            if (full) {
              await defer({ ...claim.job, notBefore: new Date(Date.now() + 2_000 + Math.floor(Math.random() * 4_000)).toISOString() });
              return;
            }
          }
          // Handed back while the checks above were awaited (a rollout):
          // the next driver owns the run now; driving it here would race it.
          if (detached) return;
          if (run && run.status !== "completed" && run.status !== "failed" && !stillAsking) {
            beginSettlement(tenant, workspace, runId);
            let superseded = false;
            // Its files took down one worker after another: ended here, and the
            // rest below (pods, bill, notices) is any failed run's.
            const deaths = claim.job.collectDeaths ?? 0;
            if (deaths >= COLLECT_DEATHS_MAX) {
              if (!(await failUncollectable(tenant, workspace, runId, deaths))) {
                await defer({ ...claim.job, notBefore: new Date(Date.now() + 5_000).toISOString() });
                return;
              }
            } else await driveRun(tenant, workspace, run, modelOverride, tags ?? run.tags ?? [], {
              parkOnApproval: true,
              onSuperseded: () => void (superseded = true),
              // The claim fence: the drive's saves land only while this claim
              // still holds the run's row, so a drive stalled past the stale
              // window cannot write over the worker that took the run over.
              ...(databaseEnabled() && claim.token ? { claim: claim.token } : {}),
            });
            // Superseded (a fence refused this drive's save): the run was
            // ended or taken over by someone else, and the rest below is
            // theirs — told, chained and handed back once, not twice. Only the
            // settle, idempotent by run id, is made here too.
            if (superseded) {
              const now = readRun(tenant, workspace, runId);
              if (now && (now.status === "completed" || now.status === "failed")) await settleRun(tenant, workspace, runId);
              return;
            }
            // Settle the bill once the run is genuinely over. Idempotent by
            // run id, so a parked run settling on its *final* drive is safe
            // even if an earlier drive raced it.
            const settled = readRun(tenant, workspace, runId);
            // A run that parked on a wait: goes back to the queue carrying
            // the earliest deadline — without notBefore this would busy-loop
            // claim → park → claim until the wait expired.
            // A run parked for room (27 Oct 2026) goes back the same way and
            // looks again after FOLDRUN_ROOM_RECHECK_SEC; its row keeps its
            // seq, so its place in line is the one it had.
            const notBefore = settled ? parkedNotBefore(settled) : null;
            if (notBefore) {
              // Cleanup is the finally's; see the gates above.
              await defer({ ...claim.job, notBefore });
              return;
            }
            if (settled && (settled.status === "completed" || settled.status === "failed")) {
              // Retry any missed step deletes, including a failed on-fail step.
              if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") {
                await deleteRunPodsAsync(runId, { tenant, workspace }).catch((err) => opsError("worker.pod_cleanup_failed", err, { runId }));
              }
              // Awaited, retried, and marked unsettled if it still fails:
              // a database blink here used to be an unhandled rejection
              // and a run that was never billed (settle.ts).
              await settleRun(tenant, workspace, runId);
              // alerts: new_host — the sites its agents reached, against before.
              await noteNewHosts(tenant, workspace, settled);
              // The run's wide event (run-events.ts): its funnel and how it
              // ended, and its ops trace when one is asked for. Never throws.
              await recordRunEnded(tenant, workspace, settled);
              // A turn of the project's shared agent (FOL-690): finish it and start the next waiting turn now, not
              // at the next read (reads stay the safety net). Never throws.
              if (settled.context?.shared === true) await kickSharedAfter(tenant, workspace);
              // A koder session's admitted cloud turn (FOL-466): its answer goes back to the trusted sessions whose
              // messages it carried, from here, so it does not wait for the person's laptop. Never throws.
              if (settled.context?.session === true) await answerSessionTurn(tenant, workspace, settled);
              // telemetry: — the run as an OpenTelemetry trace, to the account's
              // collector. Not awaited: a slow collector must not hold the
              // chained flows below (it never throws, and times out at 10s).
              void exportRunTrace(tenant, workspace, settled);
            }
            // The owner's own mail, when no notify: would tell anyone. Never throws.
            if (settled) await noteFlowRunEnd(tenant, workspace, settled);
            // Tell whoever asked to be told. Terminal states and parks alike
            // — "waiting for your approval" is the one message that cannot
            // wait for someone to happen to open the dashboard.
            if (settled) await sendRunNotification(tenant, workspace, settled);
            // trigger: flow — whatever chains on this run starts now, from
            // the same settle that told a person about it.
            if (settled) await fireChainedFlows(tenant, workspace, settled);
            // Conversation compaction: a finished turn whose history left
            // turns out lines up one compaction run (never throws).
            if (settled) await queueCompactionAfter(tenant, workspace, settled);
          }
        } catch (err) {
          opsError("worker.run_threw", err, { runId: claim.job.runId });
        } finally {
          driving.delete(claim.job.runId);
          notDriven(claim.job.runId, claim.token);
          renewal.active = false;
          claimRenewals.delete(renewal);
          clearInterval(heartbeat);
          // A detached run was handed back already; releasing it here would
          // delete the job the next driver is about to claim (release is by
          // owner, and the hand-back cleared ours — but say it outright).
          if (!detached && !keepClaim) {
            // Whichever store this came from knows how to let it go.
            await claim.release().catch((err) =>
              opsError("worker.release_failed", err, { runId: claim.job.runId }),
            );
          }
          inFlight -= 1;
        }
      })();
    }
  };

  // The tick runs through backoffTick, as the assistant loop's does: a pooled
  // query has no server deadline, so after the pooler's pods were replaced and
  // Postgres restarted (dev, 12 Dec 2026, FOL-797) the pool's two clients sat on
  // dead sockets, every tick failed or hung for good, and only liveness ended it
  // (8 min). Now one tick runs at a time, a tick past its deadline counts as a
  // failure, failures wait longer each time, and the third in a row drops the pool.
  // Written out per loop: every ops event is a literal (the console-call test reads them).
  const workerRecovery: Parameters<typeof backoffTick>[1] = {
    deadlineMs: 20_000,
    resetEvery: 3,
    skip: () => stopping,
    failed: (err, tries, ms) => opsError("worker.tick_failed", err, { tries, ms, reason: dbFailureReason(err), ...poolStats() }),
    recovered: (tries) => opsLog("info", "worker.tick_recovered", { tries }),
    reset: (tries) => {
      opsLog("warn", "worker.pool_reset", { tries });
      void resetPool();
    },
  };
  const batchRecovery: Parameters<typeof backoffTick>[1] = {
    deadlineMs: 20_000,
    resetEvery: 3,
    skip: () => stopping,
    failed: (err, tries, ms) => opsError("worker.batch.tick_failed", err, { tries, ms, reason: dbFailureReason(err), ...poolStats() }),
    recovered: (tries) => opsLog("info", "worker.batch.tick_recovered", { tries }),
    reset: (tries) => {
      opsLog("warn", "worker.batch.pool_reset", { tries });
      void resetPool();
    },
  };
  const { tick: batchTick } = backoffTick(async abandoned => {
    batchPolls++;
    try {
      const { runBatchMessage } = await import("./gateway-door.ts");
      await tickMessageBatches(CLAIM_STALE_MS, runBatchMessage, () => stopping || abandoned());
      return true;
    } finally { batchPolls--; }
  }, batchRecovery);
  const { tick: guardedTick } = backoffTick(async abandoned => {
    await tickOnce(abandoned);
    lastTickAt = Date.now();
    return true;
  }, workerRecovery);
  const tick = async () => {
    await guardedTick();
  };
  const ticker = setInterval(() => void tick().catch((err) => opsError("worker.tick_failed", err)), POLL_MS);
  // A surviving worker takes over a dead peer's runs within a lease window,
  // not a stale window: every 30s, hand back claims whose owner's lease is gone.
  const undertaker = setInterval(
    () => void recoverDeadClaims().catch((err) => opsError("worker.dead_claim_pass_failed", err)),
    WORKER_LEASE_STALE_MS,
  );
  undertaker.unref?.();
  // Shared-agent turns refused for now (paused, wallet, plan) wait with no run whose end would start them; a top-up
  // or a plan change happens in many places, so every pass tries a bounded few (Codex r3). Idempotent across workers.
  const sharedKicker = setInterval(() => {
    void import("./shared-agent.ts").then((m) => m.kickWaitingShared()).catch((err) => opsError("worker.shared_kick_failed", err));
  }, SHARED_KICK_MS);
  sharedKicker.unref?.();
  ticker.unref();
  stopTimers = () => {
    stopping = true;
    clearInterval(ticker);
    clearInterval(undertaker);
    clearInterval(sharedKicker);
  };
  void tick().catch((err) => opsError("worker.tick_failed", err));

  // Shutdown: stop claiming, then HAND BACK what is in flight rather than
  // waiting for it. A run's step is a pod that outlives this process and
  // carries its own log; the record says which pod and how far we got. So
  // the job goes back to the queue unclaimed, this process stops reading,
  // and the next worker — seconds away in a rollout — claims it and
  // re-attaches (run-k8s.ts resume). Before this, a deploy waited 25 s and
  // then abandoned the rest to a thirty-minute stale-claim sweep that
  // re-ran their steps from the start; the deploy guard existed for that.
  // A short grace first, for a step that is a second from its done line.
  let detached = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    clearInterval(ticker);
    opsLog("info", "worker.stopping", { signal, count: inFlight + activeBatchCalls() });
    const started = Date.now();
    const graceMs = Number(process.env.FOLDRUN_SHUTDOWN_GRACE_MS) || 3_000;
    const poll = setInterval(async () => {
      if ((inFlight || activeBatchCalls() || batchPolls) && Date.now() - started < graceMs) return;
      clearInterval(poll);
      if (inFlight > 0) {
        detached = true;
        detachFromRunPods();
        // Each run's deadline (plan limits slice 4) is the next driver's now.
        disarmRunLengthTimers();
        for (const { job, token } of driving.values()) {
          try {
            // Under its own claim (FOL-713 B3b-4c): a job another worker
            // has taken since is never cleared from here.
            await handBack(job, token);
            opsLog("info", "worker.handed_back", { runId: job.runId });
          } catch (err) {
            opsError("worker.hand_back_failed", err, { runId: job.runId });
          }
        }
      }
      await releaseWorkerLease().catch(() => {});
      opsLog("info", "worker.lease_released");
      // Held trigger connections (FOL-686): their last open time onto the
      // ledger and their leases back before the process goes — bounded, so
      // a slow ledger cannot hold a rollout.
      await Promise.race([
        import("./socket-triggers.ts").then((m) => m.closeAllSocketTriggers("the platform is shutting down", { forGood: true })),
        new Promise((r) => setTimeout(r, 5_000).unref()),
      ]).catch(() => {});
      process.exit(0);
    }, 250);
    poll.unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));

  // The hourly housekeeping (hourlyHousekeeping below), under the lease:
  // one worker's hour, however many run.
  const accrue = () => withHousekeeping("hourly-accrual", hourlyHousekeeping, { tries: 3 });
  setInterval(() => void accrue().catch((err) => opsError("billing.hourly_accrual_failed", err)), 60 * 60 * 1000).unref();
  accrue().catch((err) => opsError("billing.startup_accrual_failed", err));

  // End customers tracked (plan limits slice 1b, tracked-customers.ts): the
  // import of every id already in use, every 10 minutes from boot (the
  // short-lived sources are read before they are deleted), one worker at a
  // time under its own named lock; a run held elsewhere is skipped.
  const customersImport = () =>
    void import("./tracked-customers.ts")
      .then((m) => m.customerImportRun())
      .catch((err) => (err as { code?: string })?.code === "55P03" ? undefined : opsError("customers.import_failed", err));
  setTimeout(customersImport, 30_000).unref();
  setInterval(customersImport, 10 * 60 * 1000).unref();

  // foldrun's models: the calls the model gateway metered, charged into the
  // ledger every five minutes, sooner while there are many (settle-turns.ts).
  const hostedBilling = billing();
  if (hostedBilling.settleModelCalls) {
    const turn = settleTurns((opts) => hostedBilling.settleModelCalls!(opts));
    const next = (ms: number) => void setTimeout(() => void turn().then(next), ms).unref();
    next(SETTLE_EVERY_MS);
  }
  // The plan-covered calls again every minute (FOL-741): their line and the plan's allowance follow the call within a
  // minute, not five. Only timing: the same claim and line the five-minute sweep writes, for calls whose amount does not
  // depend on how a run's calls are split (settleCoveredCalls in the billing edition says which).
  if (hostedBilling.settleCoveredCalls) {
    const settleCovered = () =>
      settleAlone("covered-settle", async (held) => {
        const r = await hostedBilling.settleCoveredCalls!({ held });
        if (r.lines) opsLog("info", "billing.covered_calls_charged", { count: r.calls, tries: r.lines });
      });
    setInterval(() => void settleCovered().catch((err) => opsError("billing.covered_settle_failed", err)), 60 * 1000).unref();
  }

  // Every workspace and library a point to restore to (core history.ts
  // ensureBaseline): history moved off git on 17 Oct 2026 and started fresh,
  // and a scope no save has touched since has no snapshot until one exists.
  // Once per boot, under the lease; a no-op for a scope that has one.
  void withHousekeeping("history-baseline", async () => {
    let made = 0;
    for (const tenant of listTenants()) {
      for (const scope of [...listWorkspaces(tenant).map((w) => w.name), "@library"]) {
        try {
          const before = await headRevision(tenant, scope);
          if (!before && (await ensureBaseline(tenant, scope))) made += 1;
        } catch (err) {
          opsError("history.baseline_failed", err, { tenant, workspace: scope });
        }
      }
    }
    if (made) opsLog("info", "history.baselines_recorded", { count: made });
  }, { tries: 3 }).catch((err) => opsError("history.baseline_pass_failed", err));
}

/** The queue, described: what /healthz and the metrics endpoint report.
 *  Cheap enough to call per-scrape — two readdirs and a stat each. */
/** The busiest accounts in the queue, by rank (queue-db.ts AccountQueueTop):
 *  for /v1/metrics, which carries no account's name. */
export async function accountQueueTop(n = 5): Promise<AccountQueueTop> {
  if (databaseEnabled()) return accountQueueTopDb(n);
  const now = Date.now();
  const per = new Map<string, { pending: number; claimed: number; oldest: number | null }>();
  const row = (t: string) => per.get(t) ?? (per.set(t, { pending: 0, claimed: 0, oldest: null }), per.get(t)!);
  for (const state of ["pending", "claimed"] as const) {
    const dir = queueDir(state);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const file = path.join(dir, name);
        const job = JSON.parse(fs.readFileSync(file, "utf8")) as QueueJob;
        const r = row(job.tenant);
        if (state === "claimed") r.claimed++;
        else if (!(job.notBefore && new Date(job.notBefore).getTime() > now)) {
          r.pending++;
          const age = Math.round((now - fs.statSync(file).mtimeMs) / 1000);
          r.oldest = Math.max(r.oldest ?? 0, age);
        }
      } catch {
        // mid-write or mid-claim — the next scrape counts it
      }
    }
  }
  return topOf([...per.values()], n);
}

export async function queueStats(): Promise<{
  pending: number;
  /** Jobs waiting on a wait: deadline rather than a free slot. */
  scheduledAhead: number;
  claimed: number;
  oldestPendingSecs: number | null;
  /** Seconds since the least recently renewed claim was renewed (27 Oct
   *  2026): a live driver renews every CLAIM_RENEW_MS, so past two of those
   *  the claim is stuck — however busy the queue. Null with no claim, and on
   *  the file queue, whose claims are never renewed. */
  oldestClaimSecs: number | null;
}> {
  if (databaseEnabled()) return statsDb();
  const now = Date.now();
  let pending = 0;
  let scheduledAhead = 0;
  let oldest: number | null = null;
  const dir = queueDir("pending");
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const file = path.join(dir, name);
        const job = JSON.parse(fs.readFileSync(file, "utf8")) as QueueJob;
        if (job.notBefore && new Date(job.notBefore).getTime() > now) {
          scheduledAhead += 1;
          continue; // waiting on its own deadline, not on us
        }
        pending += 1;
        const age = now - fs.statSync(file).mtimeMs;
        if (oldest === null || age > oldest) oldest = age;
      } catch {
        // mid-write or mid-claim — count nothing, next scrape settles it
      }
    }
  }
  const claimedDir = queueDir("claimed");
  const claimed = fs.existsSync(claimedDir)
    ? fs.readdirSync(claimedDir).filter((f) => f.endsWith(".json")).length
    : 0;
  return {
    pending,
    scheduledAhead,
    claimed,
    oldestPendingSecs: oldest === null ? null : Math.round(oldest / 1000),
    oldestClaimSecs: null,
  };
}


/**
 * Move any jobs still sitting in the file queue into the database, once.
 *
 * Called at boot before the worker starts. Without it, switching an install to
 * Postgres makes every in-flight job invisible in the same instant — the runs
 * stay `queued` on disk forever with nobody driving them, which looks like the
 * platform quietly stopping rather than like a migration.
 *
 * Claimed files come across as unclaimed: whatever was driving them died with
 * the old process, which is exactly what boot recovery already assumed.
 * Idempotent, because enqueueDb upserts on run_id.
 */
export async function importQueueToDatabase(): Promise<number> {
  if (!databaseEnabled()) return 0;
  let moved = 0;
  for (const state of ["claimed", "pending"] as const) {
    const dir = queueDir(state);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      try {
        const job = JSON.parse(fs.readFileSync(file, "utf8")) as QueueJob;
        await enqueueDb(job);
        fs.rmSync(file, { force: true });
        moved += 1;
      } catch {
        // An unreadable job is dropped exactly as recoverQueue would drop it:
        // the run record survives, and reconcile is what closes it out.
        fs.rmSync(file, { force: true });
      }
    }
  }
  return moved;
}
