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

/** The run's own save to storage/. */
export const STORAGE_KEY = "storage";

/** A step by what it was asked, so it is the same one after a worker's death,
 *  whether its sandbox was still there or it began again. */
export function stepKey(input: { agentRel: string; prompt: string; command?: string; commandStdin?: string }): string {
  return crypto.createHash("sha256").update(JSON.stringify([input.agentRel, input.prompt, input.command ?? "", input.commandStdin ?? ""])).digest("hex").slice(0, 16);
}

/** Never what stops a step: without the note a crash is only not counted. */
export async function markCollecting(runId: string | undefined, key: string, on: boolean): Promise<void> {
  const claim = runId && claims.get(runId);
  if (!claim) return;
  await markCollectingDb(runId, claim, key, on).catch((err) => opsError("worker.collect_mark_failed", err, { runId }, "warn"));
}
