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
import { writeFileWhole } from "./data-lock.ts";
import path from "node:path";
import { executionTries, accountDir, listTenants, listWorkspaces, readRun, writeRunAsync, runListMeter, meteredSteps, type RunRecord } from "../../foldrun-core/src/store.ts";
import { recordRunCost, type LedgerEntry } from "./ledger.ts";
import { releaseReservation } from "./reservations.ts";
import { billing } from "./billing.ts";
import { markDelete, markGet, markList, markPut, marksInDatabase } from "./marks.ts";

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
    { flow: run.flow, uncharged: billing().enabled() && !!billing().refundTries && run.steps.some(s => executionTries(s).some(t => t.ours)), steps: meteredSteps(run), pricing: run.pricing ?? null, ...(run.payer ? { payer: run.payer } : {}), startedAt: run.startedAt, endedAt: run.finishedAt },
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
  if (!run) return null;
  beginSettlement(tenant, workspace, runId);
  const charge = opts.charge ?? chargeRun;
  let lastError = "";
  let written: LedgerEntry | null = null;
  for (let attempt = 0; attempt <= backoff.length; attempt++) {
    try {
      const entry = (written = await charge(tenant, workspace, runId, run) ?? written);
      // Before the wallet guard below: no card is charged over money about to come back.
      const callsLeft = await billing().refundTries?.(tenant, run);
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
      // Keep the existing retry obligation while a call still has no charge.
      if (!callsLeft) dropUnsettled(tenant, runId);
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
  keepObligation(mark);
  // On the record as it is now: never an older copy written back.
  const current = readRun(tenant, workspace, runId);
  if (!previous?.attempts && current) {
    await trail(tenant, workspace, current, "error", `billing: the charge could not be recorded after ${backoff.length + 1} attempts (${lastError}) — marked unsettled; the hourly reconcile re-drives it`);
  }
  if (log) log(`[foldrun] billing: run ${tenant}/${workspace}/${runId} unsettled after ${mark.attempts} attempt(s): ${lastError}`);
  else opsLog("error", "billing.run_unsettled", { tenant, workspace, runId, attempt: mark.attempts });
  return false;
}

function keepObligation(mark: Unsettled): void {
  const { tenant, workspace, runId } = mark;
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
    writeFileWhole(file(tenant, runId), JSON.stringify(mark, null, 2), true);
  }
}

/** Record before a worker can publish completion, so recovery owns its bill. */
export function beginSettlement(tenant: string, workspace: string, runId: string): void {
  if (!readUnsettled(tenant, runId)?.workspace) keepObligation({
    tenant, workspace, runId, at: new Date().toISOString(), attempts: 0, error: "",
  });
}

export function readUnsettled(tenant: string, runId: string): Unsettled | null {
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

/** How long the hourly pass leaves a run just stopped to the worker that drove it, which books the last cost. */
const STOPPED_GRACE_MS = 180_000;

/**
 * Try again, once per marked run. The hourly pass calls this per tenant;
 * a marker whose run no longer exists in any project is dropped with a log line, because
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
    // No name on a torn marker; and the old one after the project was renamed, whose run is under the new.
    // One read decides: a rename landing between two would drop the marker of a run that is still there.
    let run = u.workspace ? readRun(tenant, u.workspace, u.runId) : null;
    if (!run) {
      const matches = listWorkspaces(tenant).filter(w => readRun(tenant, w.name, u.runId));
      if (matches.length > 1 || (!u.workspace && matches.length === 0)) {
        still.push(u.runId);
        continue;
      }
      if (matches.length) {
        u.workspace = matches[0].name;
        run = readRun(tenant, u.workspace, u.runId);
        if (!run) { still.push(u.runId); continue; } // moved again meanwhile: the next pass
      }
    }
    if (!run) {
      dropUnsettled(tenant, u.runId);
      if (log) log(`[foldrun] billing: unsettled run ${tenant}/${u.workspace}/${u.runId} has no record any more — marker dropped`);
      else opsLog("info", "billing.unsettled_marker_dropped", { tenant, workspace: u.workspace, runId: u.runId });
      continue;
    }
    if (run.status !== "completed" && run.status !== "failed") { still.push(u.runId); continue; }
    // Stopped a moment ago: its worker may still be writing what the last call cost, and a run is charged once.
    if (run.stopRequested && !u.attempts && Date.now() - Date.parse(run.finishedAt ?? "") < STOPPED_GRACE_MS) { still.push(u.runId); continue; }
    const result = await settleRun(tenant, u.workspace, u.runId, { charge: opts.charge, backoffMs: [], log });
    if (result === false || readUnsettled(tenant, u.runId)) {
      still.push(u.runId);
      continue;
    }
    // The record as it is now: never an older copy written over a newer one.
    const now = readRun(tenant, u.workspace, u.runId);
    if (now) await trail(tenant, u.workspace, now, "info", `billing: settled by the hourly reconcile${result ? ` — $${(-result.usd).toFixed(4)}` : " — nothing to charge"}`);
    settled.push(u.runId);
  }
  return { settled, still };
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
  return listUnsettled().filter(m => m.attempts > 0 || !m.workspace || ["completed", "failed"].includes(readRun(m.tenant, m.workspace, m.runId)?.status ?? "")).length;
}
