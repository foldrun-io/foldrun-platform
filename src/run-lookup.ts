// Finding the one run a start already made, by a correlation its record
// carries from its first write: an A2A task (a2a-tasks.ts) or a start's
// request id (FOL-482, the agent and flow run routes). Both answer the
// same question before a second, billable run is made, so both read the
// same way, and fail the same way.

import fs from "node:fs";
import path from "node:path";
import { records } from "../../foldrun-core/src/records.ts";
import { listRunSummaries, readRun, workspaceDir, type RunRecord, type RunSummary } from "../../foldrun-core/src/store.ts";

/**
 * The run whose record `matches`, or null when none was ever made.
 *
 * No catch (Codex review, 1 Nov 2026): a run that cannot be READ (an EFS
 * ESTALE past readRun's retries, a listing that fails) is not an absent one;
 * the error goes to the caller, so an admission fails closed instead of
 * starting a second, billable run. A record that is genuinely not there is
 * still null.
 *
 * Not in the listing is not "not there": the file listing silently leaves out
 * a record it could not parse and had no row for (index updates are
 * best-effort), and that record may be the one. Every run file the listing
 * does not account for is read; one that cannot be read means whose run it
 * is cannot be told, so this throws (`what` names the correlation in the
 * error). In the database the listing is complete.
 */
export function runMatching(
  tenant: string,
  workspace: string,
  matches: (r: Pick<RunSummary, "a2a" | "request">) => boolean,
  what: string,
): RunRecord | null {
  const rows = listRunSummaries(tenant, workspace);
  const row = rows.find(matches);
  if (row) return readRun(tenant, workspace, row.id);
  if (records(tenant, workspace)) return null;
  const dir = path.join(workspaceDir(tenant, workspace), "runs");
  if (!fs.existsSync(dir)) return null;
  const known = new Set(rows.map((r) => r.id));
  for (const f of fs.readdirSync(dir)) {
    // The listing's own filter: run records only (not the index, not runs/<id>/).
    if (!f.endsWith(".json") || f.startsWith(".")) continue;
    const id = f.slice(0, -".json".length);
    if (known.has(id)) continue;
    let run: RunRecord | null;
    try {
      run = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RunRecord | null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // removed since the listing
      throw Object.assign(new Error(`run record ${id} in ${workspace} cannot be read, so it cannot be told whether it is the run of ${what} — not starting another`), { cause: err });
    }
    if (run && matches(run)) return run;
  }
  return null;
}

/** The longest request id a start may carry, and what it may hold: an id
 *  the client made (a UUID is the usual), safe in a path, a log and a URL. */
export const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

/** Why `v` cannot be a start's request id, or null when it can. */
export function requestIdProblem(v: unknown): string | null {
  if (typeof v !== "string" || !REQUEST_ID.test(v)) return "request: an id you made for this start before sending it (a UUID), 8–128 letters, digits, '.', '_' or '-'";
  return null;
}

/** The run a start under this request id already made in this project (FOL-482). */
export function runOfRequest(tenant: string, workspace: string, request: string): RunRecord | null {
  return runMatching(tenant, workspace, (r) => r.request === request, `request ${request}`);
}

/** The lock a start under this request id is admitted under (flow-admission.ts
 *  withAdmissionLock): one id, one start at a time, across every pod. */
export function requestLockName(tenant: string, workspace: string, request: string): string {
  return JSON.stringify(["run-request", tenant, workspace, request]);
}
