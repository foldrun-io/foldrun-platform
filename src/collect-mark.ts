// What a worker is collecting of a run, noted on the run's claim before it
// starts: files too much for the worker's memory kill it with no time to say
// so, and the next worker would take the run and die the same way (24 Dec
// 2026). The dead-claim pass counts what was noted (queue-db.ts LOST_CLAIM);
// at COLLECT_DEATHS_MAX the run is failed (queue.ts failUncollectable).

import crypto from "node:crypto";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { processState } from "../../foldrun-core/src/process-state.ts";
import { markCollectingDb } from "./queue-db.ts";

/** run → the claim this process drives it under. */
const claims = processState("collect-claims", () => new Map<string, string>());

export function drivenUnder(runId: string, claim: string | undefined): void {
  if (claim) claims.set(runId, claim);
}
export function notDriven(runId: string, claim: string | undefined): void {
  if (claims.get(runId) === claim) claims.delete(runId);
}

/** The run's own saves, by what they save (core platform.ts savingFiles). */
export type SaveKey = "storage" | "outputs";

/** A step by what it was asked, so it is the same one after a worker's death,
 *  whether its sandbox was still there or it began again. */
export function stepKey(input: { agentRel: string; prompt: string; command?: string; commandStdin?: string }): string {
  return crypto.createHash("sha256").update(JSON.stringify([input.agentRel, input.prompt, input.command ?? "", input.commandStdin ?? ""])).digest("hex").slice(0, 16);
}

/** A database that does not answer holds a finished step up no longer. */
const WAIT_MS = 5_000;
/** run and key → its last note, still being made: one that comes late must not
 *  land after the one that clears it. */
const making = processState("collect-notes", () => new Map<string, Promise<void>>());

/** Never what stops a step: without the note a crash is only not counted. */
export async function markCollecting(runId: string | undefined, key: string, on: boolean, waitMs = WAIT_MS): Promise<void> {
  const claim = runId && claims.get(runId);
  if (!claim) return;
  const id = `${runId}\0${key}`;
  const failed = (err: unknown) => opsError("worker.collect_mark_failed", err, { runId }, "warn");
  const note = (making.get(id) ?? Promise.resolve()).then(() => markCollectingDb(runId, claim, key, on)).catch(failed);
  making.set(id, note);
  void note.then(() => { if (making.get(id) === note) making.delete(id); });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<true>((done) => { timer = setTimeout(done, waitMs, true); });
  if (await Promise.race([note, late])) failed(new Error(`the database did not answer in ${waitMs / 1000}s`));
  clearTimeout(timer);
}
