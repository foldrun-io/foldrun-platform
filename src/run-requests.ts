// One start per request id in a project (FOL-482). A client makes the id
// before it sends a start (a koder cloud turn or cloud job), so a start whose
// answer was lost on the way back is found again, never made twice and never
// billed twice. The answer is the platform's own record, not a cache: with the
// database, a run_requests row written BEFORE the run exists, under the
// request's admission lock, naming the run id chosen for it; without one (a
// self-hosted single machine), the run records themselves (run-lookup.ts) and the note core deleteRun leaves.
//
//   no row                 → a new start: reserve(), make the run, made()
//   row, made, run there   → the same start again: answer with that run
//   row, made, no run      → its run was deleted or is past the runs' window:
//                            gone (410), never a fresh run in its place
//   row, not made          → the start stopped between the reservation and
//                            the run's record (a crash, a lost lock): made
//                            now under the same run id. A refusal releases
//                            the unmade row; the queue's own rollback frees
//                            it with the record (deleteRun {undone}).
//
// The lock is FENCED (withRequestLock: the records port's lock, fenced-lock.ts).
// Taking it bumps a token that every run-record write made under it checks in
// its own transaction, so a holder that lost its lock (a stalled pod, a dropped
// connection) has its run's first write refused once a recovery took over: two
// makers of one run id cannot both write it.
//
// Session messages bound to the run id by a start that crashed before its record
// are taken again by its recovery, which names that run id (claimSessionMessages
// forRun, FOL-467); no other turn gets them while the row is open. A row still
// not made a day later is given up with them (giveUpRequest).
//
// Known limits. A workspace
// whose records are still files (its import pending) writes them unfenced.
// File mode (no database) reads the run records and the note of deleted
// ones (30 days); past that a deleted run's id is unused again there.

import { captureBeforePrune } from "./tracked-customers.ts";
import type { PoolClient } from "pg";
import { db, databaseEnabled } from "./db.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { requestLockName, runOfRequest } from "./run-lookup.ts";
import { withAdmissionLock } from "./flow-admission.ts";
import { heldFence } from "./records-pg.ts";
import { StaleFence } from "./pg-sync.ts";
import { readRun, deletedRequestRun, type RunRecord } from "../../foldrun-core/src/store.ts";
import { newRunId } from "../../foldrun-core/src/runner.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";

export interface RunRequestRow {
  runId: string;
  flow: string;
  contextId: string | null;
  test: boolean;
  customer: string | null;
  made: boolean;
  left: string[];
  createdAt: string;
}

/** Run `fn` as the only start under this request id, on every pod: the records
 *  port's fenced lock when the install has one (writes of the run's record
 *  made inside refuse a stale holder), else the admission lock. One waiter per
 *  id per process at a time holds a connection (a local queue first). */
const local = new Map<string, Promise<unknown>>();
export async function withRequestLock<T>(tenant: string, workspace: string, request: string, fn: () => Promise<T>): Promise<T> {
  const name = requestLockName(tenant, workspace, request);
  const port = records();
  if (!port) return withAdmissionLock(name, fn);
  const prev = local.get(name) ?? Promise.resolve();
  const turn = prev.catch(() => undefined).then(() => port.lock(name, fn));
  local.set(name, turn);
  try {
    return await turn;
  } finally {
    if (local.get(name) === turn) local.delete(name);
  }
}

/** True while this workspace's records are still files under a database
 *  install (its import pending): its run writes are not fenced. */
export function recordsOnFiles(tenant: string, workspace: string): boolean {
  return Boolean(records()) && !records(tenant, workspace);
}

/** The run a request id started in a workspace still on files, read from its
 *  records alone (nothing written), or null. */
export function filesRunOfRequest(tenant: string, workspace: string, request: string) {
  return recordsOnFiles(tenant, workspace) ? runOfRequest(tenant, workspace, request) : null;
}

/** A workspace whose records are still files while the install has a
 *  database (its import pending): a run started under a request id there has
 *  no row yet. Found from its record and given its row, or null. */
export async function adoptFilesRun(tenant: string, workspace: string, request: string): Promise<RunRequestRow | null> {
  const run = filesRunOfRequest(tenant, workspace, request);
  if (!run) return null;
  const row = await reserveRequest(tenant, workspace, request, run.id, { flow: run.flow, contextId: run.context?.id ?? null, test: run.test === true, customer: run.customer ?? null });
  if (row.runId === run.id) await markRequestMade(tenant, workspace, request, run.id);
  return requestRow(tenant, workspace, request);
}

/** What one start is, to tell a retry of it from another start reusing its id. */
export interface RunRequestIdentity {
  flow: string;
  contextId: string | null;
  test: boolean;
  customer: string | null;
}

/** Whether this install keeps request rows (the database), or reads the run records. */
export function requestRowsKept(): boolean {
  return databaseEnabled();
}

async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pool = db();
  if (!pool) throw new Error("run requests: no database");
  const c = await pool.connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

/** A write of a request row. Under the request's fenced lock it runs in a
 *  transaction that first checks the fence, as a run-record write does: a
 *  holder taken over while stalled cannot reserve, mark or release a row the
 *  start that took over now owns. */
async function fencedWrite(text: string, values: unknown[]): Promise<number> {
  const fence = heldFence();
  return withClient(async (c) => {
    if (!fence) return (await c.query(text, values)).rowCount ?? 0;
    await c.query("BEGIN");
    try {
      const f = await c.query("SELECT token FROM lock_fences WHERE name = $1 FOR SHARE", [fence.name]);
      if (!f.rows[0] || Number(f.rows[0].token) !== fence.token) throw new StaleFence(fence.name);
      const n = (await c.query(text, values)).rowCount ?? 0;
      await c.query("COMMIT");
      return n;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

const asRow = (r: Record<string, unknown>): RunRequestRow => ({
  runId: String(r.run_id),
  flow: String(r.flow),
  contextId: (r.context_id as string | null) ?? null,
  test: r.test === true,
  customer: (r.customer as string | null) ?? null,
  made: r.made === true,
  left: Array.isArray(r.left_ids) ? (r.left_ids as unknown[]).filter((x): x is string => typeof x === "string") : [],
  createdAt: new Date(r.created_at as string).toISOString(),
});

/** The row for this request id, or null when no start used it. */
export async function requestRow(tenant: string, workspace: string, request: string): Promise<RunRequestRow | null> {
  const r = await withClient((c) => c.query(`SELECT * FROM run_requests WHERE tenant=$1 AND workspace=$2 AND request=$3`, [tenant, workspace, request]));
  return r.rows[0] ? asRow(r.rows[0]) : null;
}

/**
 * Reserve the request id for a start whose run will be `runId`. Answers the
 * row that holds the id afterwards: this one, or the one another start wrote
 * first (the primary key decides, whatever the lock did).
 */
export async function reserveRequest(tenant: string, workspace: string, request: string, runId: string, who: RunRequestIdentity): Promise<RunRequestRow> {
  await fencedWrite(
    `INSERT INTO run_requests (tenant, workspace, request, run_id, flow, context_id, test, customer)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
    [tenant, workspace, request, runId, who.flow, who.contextId, who.test, who.customer],
  );
  return (await requestRow(tenant, workspace, request))!;
}

/** The run's record is written: from now on the row answers with it, and
 *  with the messages the start left waiting. False when no row named this
 *  run any more (it was released meanwhile): the caller says so. */
export async function markRequestMade(tenant: string, workspace: string, request: string, runId: string, left?: readonly string[]): Promise<boolean> {
  const n =
    left === undefined
      ? await fencedWrite(`UPDATE run_requests SET made=true WHERE tenant=$1 AND workspace=$2 AND request=$3 AND run_id=$4`, [tenant, workspace, request, runId])
      : await fencedWrite(`UPDATE run_requests SET made=true, left_ids=$5::jsonb WHERE tenant=$1 AND workspace=$2 AND request=$3 AND run_id=$4`, [tenant, workspace, request, runId, JSON.stringify(left)]);
  return n > 0;
}

/** The start was refused before its run existed (a 402, a paused project, a
 *  message taken meanwhile): the id is free again, so a retry can start. Only
 *  a row whose run was never made is released, never a tombstone. Fenced like
 *  every write here. (A run the queue takes back before queueing frees its
 *  row in the same delete: deleteRun {undone}.) */
export async function releaseRequest(tenant: string, workspace: string, request: string, runId: string): Promise<void> {
  await fencedWrite(`DELETE FROM run_requests WHERE tenant=$1 AND workspace=$2 AND request=$3 AND run_id=$4 AND made=false`, [tenant, workspace, request, runId]);
}

/**
 * A start that stopped before its run's record and was not made again (freeStrandedMessages): its unmade row and its
 * hold on the session messages it had bound go in one statement, under the start's own lock. A recovery of it either
 * came first, and its run is there: nothing changes; or comes after, finds no row, and is a start like any other, which
 * takes only messages still waiting. Answers how many messages wait again.
 */
export async function giveUpRequest(tenant: string, workspace: string, request: string, runId: string, boundTokens: string): Promise<number> {
  return withRequestLock(tenant, workspace, request, () =>
    fencedWrite(
      `WITH gone AS (
         DELETE FROM run_requests r WHERE r.tenant=$1 AND r.workspace=$2 AND r.request=$3 AND r.run_id=$4 AND NOT r.made
           AND NOT EXISTS (SELECT 1 FROM run_records x WHERE x.tenant=$1 AND x.run_id=$4) RETURNING r.run_id)
       UPDATE session_messages m SET claim_token=NULL, claimed_at=NULL, claimed_run=NULL FROM gone
        WHERE m.tenant=$1 AND m.claimed_run=gone.run_id AND m.claim_token LIKE $5 AND m.claimed_at < now() - interval '1 day'`,
      [tenant, workspace, request, runId, boundTokens],
    ),
  );
}

/** Why a retry under this row is not the same start, or null when it is. */
export function identityMismatch(row: Pick<RunRequestRow, keyof RunRequestIdentity>, who: RunRequestIdentity): string | null {
  if (row.flow !== who.flow) return "another agent's run";
  if (row.contextId !== who.contextId) return "another conversation's turn";
  if (row.test !== who.test) return row.test ? "a test run" : "a run that was not a test";
  if (row.customer !== who.customer) return "a run for another end customer";
  return null;
}

/**
 * Rows go with the runs they named: a row older than the runs' window is
 * deleted only once its run is gone (`runExists` reads the run store, files or
 * database), so a run that finished late, or waited long for approval, keeps
 * its request id for as long as the run itself is kept. Until then a deleted
 * run's row answers 410. At most `batch` rows are looked at per pass.
 */
export async function pruneRunRequests(cutoffMs: number, runExists: (tenant: string, workspace: string, runId: string) => boolean, batch = 1000, maxBatches = 20): Promise<number> {
  if (!databaseEnabled()) return 0;
  let gone = 0;
  // Keyset over the old rows, so rows kept (their run still there) at the
  // front never stop later ones from being looked at.
  let after: [string, string, string, string] = ["-infinity", "", "", ""];
  for (let n = 0; n < maxBatches; n++) {
    const old = await withClient((c) =>
      c.query(
        `SELECT tenant, workspace, request, run_id, made, customer, created_at::text AS at FROM run_requests
         WHERE created_at < $1 AND (created_at, tenant, workspace, request) > ($2::timestamptz, $3, $4, $5)
         ORDER BY created_at, tenant, workspace, request LIMIT $6`,
        [new Date(cutoffMs), ...after, batch],
      ),
    );
    for (const r of old.rows) {
      const there = (): boolean => {
        try {
          return runExists(r.tenant, r.workspace, r.run_id);
        } catch {
          return true; // not known: kept, looked at again next pass
        }
      };
      const drop = () => fencedWrite(`DELETE FROM run_requests WHERE tenant=$1 AND workspace=$2 AND request=$3 AND run_id=$4 AND made=$5`, [r.tenant, r.workspace, r.request, r.run_id, r.made]);
      if (r.made) {
        // A made row is never touched by a start again (its run, or 410).
        // Its end customer is recorded first, while the plan's import may
        // still need it (plan limits slice 1b); a failure keeps the row.
        if (!there()) {
          await captureBeforePrune(null, [{ tenant: r.tenant, customer: r.customer ?? null, at: r.at }]);
          gone += await drop();
        }
      } else {
        // Not made: a recovery may be making its run now, so looked at and
        // dropped under the start's own lock.
        gone += await withRequestLock(r.tenant, r.workspace, r.request, async () => (there() ? 0 : await drop()));
      }
    }
    if (old.rows.length < batch) break;
    const last = old.rows[old.rows.length - 1];
    after = [last.at, last.tenant, last.workspace, last.request];
  }
  return gone;
}

/** A replayed run lined up if its start stopped before the queue; one that
 *  could not be lined up now fails this start (a 503), so it is not answered
 *  as made and the next copy tries again (Codex r11). */
async function linedUp(tenant: string, workspace: string, runId: string): Promise<void> {
  const { lineUpStranded } = await import("./queue.ts");
  if (!(await lineUpStranded(tenant, workspace, runId))) {
    throw Object.assign(new Error(`run ${runId} could not be lined up yet — try again`), { status: 503, code: "not_lined_up" });
  }
}

/** What one start under a request id came to (startOnce). */
export type StartOnce =
  /** Made now: a new start, or the recovery of one that stopped before its record. */
  | { made: RunRecord }
  /** The same start already made this run. */
  | { replayed: RunRecord }
  /** Its run was made and is no longer kept (deleted, or past the runs' window). */
  | { gone: string }
  /** Still being started while the workspace's records are files: ask again. */
  | { pending: string };

/**
 * One run per request id, for a caller with no answer of its own to shape
 * (a trigger's delivery, FOL-686): the lookup, the reservation and the create
 * under the request's fenced lock, exactly as the agent run route does it
 * (FOL-482). `create(id)` makes the run under that id carrying `request`; a
 * create that throws with no record left frees the reservation, so a retry
 * starts again, and one that left its record is answered with it.
 */
export async function startOnce(
  tenant: string,
  workspace: string,
  request: string,
  who: RunRequestIdentity,
  create: (id: string) => Promise<RunRecord>,
  /** Asked first, under the lock: an answer other than null is the start's
   *  (a delivery a pod on the version before FOL-686 claimed, Codex r13). */
  before?: () => Promise<StartOnce | null>,
): Promise<StartOnce> {
  const mark = async (runId: string) => {
    if (!(await markRequestMade(tenant, workspace, request, runId))) {
      opsLog("error", "run_request.mark_lost", { tenant, workspace, request, runId });
    }
  };
  const makeUnder = async (id: string): Promise<RunRecord> => {
    let run: RunRecord;
    try {
      run = await create(id);
    } catch (err) {
      if (!readRun(tenant, workspace, id)) await releaseRequest(tenant, workspace, request, id).catch(() => {});
      throw err;
    }
    await mark(id);
    return run;
  };
  return withRequestLock(tenant, workspace, request, async (): Promise<StartOnce> => {
    const first = before ? await before() : null;
    if (first) return first;
    if (!requestRowsKept()) {
      // A single machine without the database: the run records answer.
      const existing = runOfRequest(tenant, workspace, request);
      if (existing) {
        await linedUp(tenant, workspace, existing.id);
        return { replayed: existing };
      }
      // Made once and deleted since: gone, never made again (FOL-729).
      const deleted = deletedRequestRun(tenant, workspace, request);
      if (deleted) return { gone: deleted };
      return { made: await create(newRunId()) };
    }
    let row = (await requestRow(tenant, workspace, request)) ?? (await adoptFilesRun(tenant, workspace, request));
    if (!row) {
      const id = newRunId();
      row = await reserveRequest(tenant, workspace, request, id, who);
      if (row.runId === id) return { made: await makeUnder(id) };
    }
    const what = identityMismatch(row, who);
    if (what) throw new Error(`request ${request} already started ${row.runId}, ${what}`);
    const run = readRun(tenant, workspace, row.runId);
    if (run) {
      if (run.request !== request) throw new Error(`run ${row.runId} does not carry request ${request}`);
      if (!row.made) {
        // Its record is there but its start may have stopped before the queue
        // (a crash, a lost answer): lined up now, under the lock, before it is
        // answered as made (Codex r10). A no-op for a run already lined up.
        await linedUp(tenant, workspace, run.id);
        await mark(row.runId);
      }
      return { replayed: run };
    }
    // Read the row again: a run deleted after the first read is gone, never made again.
    const again = await requestRow(tenant, workspace, request);
    if (!(again && again.runId === row.runId && !again.made)) return { gone: row.runId };
    // Reserved, not made: the start that reserved it stopped (a crash, a lost
    // lock). Made now under the same id; the fenced lock refuses a stale holder.
    if (recordsOnFiles(tenant, workspace)) return { pending: row.runId };
    return { made: await makeUnder(row.runId) };
  });
}
