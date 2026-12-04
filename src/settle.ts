// Settling a run's bill: the one write that must not be lost.
//
// The worker used to call recordRunCost and move on. A database that blinked
// at that moment, or a disk that refused the append, became an unhandled
// rejection in a log nobody reads — and the run was never billed, with no
// record anywhere that it had not been. That is the worst shape a billing
// failure can take: silent, and indistinguishable from a free run.
//
// Now the settle is awaited, retried a bounded number of times, and when it
// still fails it leaves two marks: an `unsettled/<runId>.json` under the
// account (what the hourly pass re-drives, and what the metrics count) and
// an error line on the run record's own trail (what a person reading the run
// sees). Nothing is charged twice for it — recordRunCost is idempotent by
// run id — so re-driving is always safe.

import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import { accountDir, listTenants, readRun, writeRunAsync, runListMeter, meteredSteps, type RunRecord } from "../../foldrun-core/src/store.ts";
import { recordRunCost, type LedgerEntry } from "./ledger.ts";
import { releaseReservation } from "./reservations.ts";
import { billing } from "./billing.ts";
import { markDelete, markGet, markList, markPut, marksInDatabase } from "./marks.ts";
import { jobQueuedDb } from "./queue-db.ts";
import { drivingRuns } from "../../foldrun-core/src/runner.ts";

export interface Unsettled {
  tenant: string;
  workspace: string;
  runId: string;
  /** When the settle gave up. */
  at: string;
  /** The last error, for the person and the alert. */
  error: string;
  /** How many settles have failed in all, across re-drives. */
  attempts: number;
}

const dir = (tenant: string) => path.join(accountDir(tenant), "unsettled");
const file = (tenant: string, runId: string) => path.join(dir(tenant), `${runId}.json`);

/** What settling calls to charge; injectable so the failure path is testable
 *  without breaking a database. `run` null: the record is gone (only the
 *  billing edition's own settlement can charge such a run). */
export type Charge = (tenant: string, workspace: string, runId: string, run: RunRecord | null) => Promise<LedgerEntry | null>;

const chargeRun: Charge = async (tenant, workspace, runId, run) => {
  // A run whose money is the plan pot's (FOL-713 B3b-3) is settled by the
  // billing edition: its executions' closes, its one final line and every
  // hold it lands, in one transaction. Any other run: recordRunCost.
  const pot = await billing().settleRun?.(tenant, workspace, runId, run);
  if (pot) return pot.entry;
  if (!run) return null;
  return recordRunCost(
    tenant,
    workspace,
    runId,
    // The same meter the run's estimate prices (FOL-660).
    runListMeter(run),
    // What this cost is only half the question; which desk and which agent
    // it cost it on is the half that decides anything. Stamped on the line,
    // so it survives the run record being pruned. At the prices the run
    // was admitted under, when it was stamped with them.
    // And who pays (FOL-595): the member the run was admitted for.
    // The steps as the meter read them (saved goes a dead worker never wrote as rows included, FOL-713 B3b-4).
    { flow: run.flow, steps: meteredSteps(run), pricing: run.pricing ?? null, ...(run.payer ? { payer: run.payer } : {}) },
  );
};

/** Short, so a worker slot is not held for long over a database that is
 *  down — the hourly pass is the long retry. Overridable for tests. */
const BACKOFF_MS = [200, 800, 2000];

async function trail(tenant: string, workspace: string, run: RunRecord, type: "info" | "error", text: string): Promise<void> {
  const step = run.steps[run.steps.length - 1] ?? run.steps[0];
  if (!step) return;
  step.events.push({ t: new Date().toISOString(), type, text });
  await writeRunAsync(tenant, workspace, run);
}

/**
 * Charge a finished run, or record that it could not be charged.
 *
 * Returns the ledger line, null when there was nothing to bill (or it was
 * billed already), and `false` when every attempt failed and the run is
 * now marked unsettled. Never throws: the worker calls this in its settle
 * path and a billing failure must not be mistaken for a run failure.
 */
export async function settleRun(
  tenant: string,
  workspace: string,
  runId: string,
  opts: { charge?: Charge; backoffMs?: number[]; log?: (line: string) => void; afterCharge?: (tenant: string, entry: LedgerEntry | null) => unknown } = {},
): Promise<LedgerEntry | null | false> {
  const backoff = opts.backoffMs ?? BACKOFF_MS;
  const log = opts.log;
  const run = readRun(tenant, workspace, runId);
  // A record that is gone has nothing to charge from — unless the billing
  // edition settles the run from what its executions stored (B3b-3): only
  // a run it says is its own and owed goes on; any other is as before (no
  // charge, nothing released, its hold left to the sweep) — and so is a
  // check that failed: the hourly redrive asks again (Codex on B3b-3, r2).
  // An ownership check that fails is no answer: the edition decides inside
  // the retries below, and "not mine" there is a failure, not a settlement.
  if (!run && !(billing().settleRun && (await billing().runOwed?.(tenant, runId).catch(() => null)) !== false)) return null;
  // With no record only the edition settles it, and an answer of "not
  // mine" now is a failure to settle, never a settlement (Codex on B3b-3,
  // round 4): the marker stays, and the next pass decides again.
  const charge: Charge = run
    ? (opts.charge ?? chargeRun)
    : async (t, w, id) => {
        const pot = await billing().settleRun!(t, w, id, null);
        if (!pot) throw new Error("the run's record is gone and its settlement could not be decided");
        return pot.entry;
      };
  let lastError = "";
  for (let attempt = 0; attempt <= backoff.length; attempt++) {
    try {
      const entry = await charge(tenant, workspace, runId, run);
      // Settled, or nothing to settle: the run's hold on the caps is over.
      await releaseReservation(tenant, runId).catch(() => {});
      // A charge that took the balance across the warning line starts the
      // wallet guard now — auto top-up or the email — instead of at the
      // next hourly sweep. Not awaited: a card charge is no reason to hold
      // a worker slot, and the guard never throws.
      // A run settled step by step (B3b-3) may have most of its money on
      // step lines a boundary booked: the guard hears the whole run.
      const heard = entry && entry.runTotalUsd !== undefined && entry.runTotalUsd > -entry.usd ? { ...entry, usd: -entry.runTotalUsd } : entry;
      void (opts.afterCharge ?? ((t: string, e: LedgerEntry | null) => billing().afterCharge(t, e)))(tenant, heard);
      return entry;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt < backoff.length) await new Promise((r) => setTimeout(r, backoff[attempt]));
    }
  }
  const previous = readUnsettled(tenant, runId);
  const mark: Unsettled = {
    tenant,
    workspace,
    runId,
    at: new Date().toISOString(),
    error: lastError,
    attempts: (previous?.attempts ?? 0) + backoff.length + 1,
  };
  // A row; and when the database is what failed the charge, the file — the
  // marker is the only thing that makes the hourly reconcile try again, so
  // it is never lost to the same outage (Codex review). listUnsettled reads both.
  let kept = false;
  if (marksInDatabase()) {
    try {
      markPut(tenant, "unsettled", runId, mark);
      kept = true;
    } catch (err) {
      opsError("billing.unsettled_row_failed", err, { tenant, workspace, runId });
    }
  }
  if (!kept) {
    fs.mkdirSync(dir(tenant), { recursive: true });
    fs.writeFileSync(file(tenant, runId), JSON.stringify(mark, null, 2));
  }
  // On the record as it is now: never an older copy written back.
  const current = readRun(tenant, workspace, runId);
  if (!previous && current) {
    await trail(tenant, workspace, current, "error", `billing: the charge could not be recorded after ${backoff.length + 1} attempts (${lastError}) — marked unsettled; the hourly reconcile re-drives it`);
  }
  if (log) log(`[foldrun] billing: run ${tenant}/${workspace}/${runId} unsettled after ${mark.attempts} attempt(s): ${lastError}`);
  else opsLog("error", "billing.run_unsettled", { tenant, workspace, runId, attempt: mark.attempts });
  return false;
}

function readUnsettled(tenant: string, runId: string): Unsettled | null {
  if (marksInDatabase()) {
    try {
      const row = markGet<Unsettled>(tenant, "unsettled", runId);
      if (row) return row;
    } catch {
      /* the database is down: the file, if any, still counts the attempts */
    }
  }
  try {
    return JSON.parse(fs.readFileSync(file(tenant, runId), "utf8")) as Unsettled;
  } catch {
    return null;
  }
}

/** Every run marked unsettled, for one tenant or all. */
export function listUnsettled(tenant?: string): Unsettled[] {
  const tenants = tenant ? [tenant] : safeTenants();
  const out: Unsettled[] = [];
  // Rows (marks.ts), then any file an older release left that has no row:
  // a run owed a charge is never missed whichever wrote it.
  const seen = new Set<string>();
  if (marksInDatabase()) {
    try {
      for (const m of markList<Unsettled>(tenant ?? null, "unsettled")) {
        seen.add(`${m.tenant}/${m.key}`);
        out.push(m.data);
      }
    } catch (err) {
      // The files alone this time; the next pass sees the rows again.
      opsError("billing.unsettled_rows_unread", err, {});
    }
  }
  for (const t of tenants) {
    const d = dir(t);
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) {
      if (!name.endsWith(".json") || seen.has(`${t}/${name.replace(/\.json$/, "")}`)) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(d, name), "utf8")) as Unsettled);
      } catch {
        // a torn marker is re-driven by name on the next pass
        out.push({ tenant: t, workspace: "", runId: name.replace(/\.json$/, ""), at: "", error: "unreadable marker", attempts: 0 });
      }
    }
  }
  return out;
}

function safeTenants(): string[] {
  try {
    return listTenants();
  } catch {
    return [];
  }
}

/**
 * Try again, once per marked run. The hourly pass calls this per tenant;
 * a marker whose run no longer exists is dropped with a log line, because
 * there is nothing left to charge and nothing to charge it to.
 */
export async function redriveUnsettled(
  tenant: string,
  opts: { charge?: Charge; log?: (line: string) => void; busy?: () => Promise<Set<string>> } = {},
): Promise<{ settled: string[]; still: string[] }> {
  const log = opts.log;
  const settled: string[] = [];
  const still: string[] = [];
  for (const u of listUnsettled(tenant)) {
    const run = u.workspace ? readRun(tenant, u.workspace, u.runId) : null;
    // A record that is gone still owes what its executions stored, when its
    // money is the plan pot's (B3b-3): settled from them, never dropped. A
    // check that fails keeps the marker for the next pass.
    // A check that fails decides nothing: the marker stays for the next pass.
    const owned = u.workspace ? await (billing().runOwed?.(tenant, u.runId) ?? Promise.resolve(false)).catch(() => null) : false;
    if (owned === null) {
      still.push(u.runId);
      continue;
    }
    const owed = owned === true;
    if (!run && !owed) {
      dropUnsettled(tenant, u.runId);
      if (log) log(`[foldrun] billing: unsettled run ${tenant}/${u.workspace}/${u.runId} has no record any more — marker dropped`);
      else opsLog("info", "billing.unsettled_marker_dropped", { tenant, workspace: u.workspace, runId: u.runId });
      continue;
    }
    // A pot run is settled only once no worker holds it, as below (Codex on
    // B3b-3, round 1): a marker's run may have a live driver again.
    if (owed && (await heldByWorker(u.runId, run, opts.busy))) {
      still.push(u.runId);
      continue;
    }
    const result = await settleRun(tenant, u.workspace, u.runId, { charge: opts.charge, backoffMs: [], log });
    if (result === false) {
      still.push(u.runId);
      continue;
    }
    dropUnsettled(tenant, u.runId);
    // The record as it is now: never an older copy written over a newer one.
    const now = readRun(tenant, u.workspace, u.runId);
    if (now) await trail(tenant, u.workspace, now, "info", `billing: settled by the hourly reconcile${result ? ` — $${(-result.usd).toFixed(4)}` : " — nothing to charge"}`);
    settled.push(u.runId);
  }
  // Runs whose pot settlement is owed with no marker at all (B3b-3): a
  // stopped run whose driver died, a worker that died before it settled.
  // Each is settled once no worker holds it — none has its job in the queue
  // (a claim kept for its driver, or a job about to be claimed) or drives it
  // here — and its record, if it has one, says it is over.
  const owed = (await billing().owedRuns?.(tenant).catch(() => [])) ?? [];
  if (owed.length) {
    for (const o of owed) {
      if (settled.includes(o.runId) || still.includes(o.runId)) continue;
      const run = readRun(tenant, o.workspace, o.runId);
      if (await heldByWorker(o.runId, run, opts.busy)) continue;
      const result = await settleRun(tenant, o.workspace, o.runId, { charge: opts.charge, backoffMs: [], log });
      if (result === false) still.push(o.runId);
      else settled.push(o.runId);
    }
  }
  return { settled, still };
}

/** Whether a worker may still be driving the run, so its pot settlement
 *  waits: its record not over, its job in the queue (a claim, or one about
 *  to be claimed), or driven here — and when the queue cannot be read, yes. */
async function heldByWorker(runId: string, run: RunRecord | null, busy?: () => Promise<Set<string>>): Promise<boolean> {
  if (run && run.status !== "completed" && run.status !== "failed") return true;
  if (drivingRuns.has(runId)) return true;
  // One run's job, looked up by itself (Codex on B3b-3, round 7).
  const queued = busy ? await busy().then((s) => s.has(runId)).catch(() => null) : await jobQueuedDb(runId).catch(() => null);
  return queued === null || queued;
}

/** A run's charge is recorded (or there is nothing left to charge): its marker goes, row and file. */
function dropUnsettled(tenant: string, runId: string): void {
  // The file first: a row that cannot be dropped now is dropped next pass
  // (its run settles to nothing new: the charge is keyed by the run).
  fs.rmSync(file(tenant, runId), { force: true });
  if (marksInDatabase()) markDelete(tenant, "unsettled", runId);
}

/** For /v1/metrics: how many runs are owed a charge right now. */
export function unsettledCount(): number {
  return listUnsettled().length;
}
