// What is known of a flow before it has ever worked, and what its people
// were told about it.
//
// "Unproven" is a flow with no completed run at all. Only such a flow is
// held for missing secrets or switched off by itself after the same failure
// three times: one that worked once is its owner's to judge (disable_after:).
//
// A completed run is remembered as a mark, because run records are pruned
// and a flow must not become unproven when its good run ages out.

import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { callbackIdentity } from "../../foldrun-core/src/flow-identity.ts";
import { lastTryError, platformStepFailure } from "../../foldrun-core/src/failure.ts";
import { isQuietFlow } from "../../foldrun-core/src/notify.ts";
import { flowHasCompletedRun, type RunRecord } from "../../foldrun-core/src/store.ts";
import { writeFileWhole } from "./data-lock.ts";
import { markClaim, markDelete, markGet, marksInDatabase } from "./marks.ts";

/** flow-proven: it completed once. flow-failing, flow-off, flow-secrets:
 *  what its owner has been told since it last worked. */
export type FlowMark = "flow-proven" | "flow-failing" | "flow-off" | "flow-secrets";

const keyOf = (tenant: string, workspace: string, flow: string) => `${workspace}/${callbackIdentity(tenant, workspace, flow)}`;

// Without a database: one small file per organization, one process.
const file = (tenant: string) => path.join(dataRoot(), tenant, ".flow-marks.json");
function readMarks(tenant: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file(tenant), "utf8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

export function flowMark<T>(tenant: string, workspace: string, flow: string, mark: FlowMark): T | undefined {
  const key = keyOf(tenant, workspace, flow);
  return marksInDatabase() ? markGet<T>(tenant, mark, key) : (readMarks(tenant)[`${mark}:${key}`] as T | undefined);
}

/** Set a mark: true for the one caller that changed it, however many workers ask. */
export function claimFlowMark(tenant: string, workspace: string, flow: string, mark: FlowMark, data: unknown): boolean {
  const key = keyOf(tenant, workspace, flow);
  if (marksInDatabase()) return markClaim(tenant, mark, key, data);
  const all = readMarks(tenant);
  if (JSON.stringify(all[`${mark}:${key}`]) === JSON.stringify(data)) return false;
  all[`${mark}:${key}`] = data;
  writeFileWhole(file(tenant), JSON.stringify(all));
  return true;
}

export function dropFlowMark(tenant: string, workspace: string, flow: string, mark: FlowMark): void {
  const key = keyOf(tenant, workspace, flow);
  if (marksInDatabase()) return markDelete(tenant, mark, key);
  const all = readMarks(tenant);
  if (!(`${mark}:${key}` in all)) return;
  delete all[`${mark}:${key}`];
  writeFileWhole(file(tenant), JSON.stringify(all));
}

/** Has this flow ever completed? What cannot be read counts as yes, so a
 *  database blink never holds a flow back. */
export function flowProven(tenant: string, workspace: string, flow: string): boolean {
  try {
    if (flowMark(tenant, workspace, flow, "flow-proven")) return true;
    if (!flowHasCompletedRun(tenant, workspace, callbackIdentity(tenant, workspace, flow))) return false;
    claimFlowMark(tenant, workspace, flow, "flow-proven", { completed: true });
    return true;
  } catch {
    return true;
  }
}

/** Started by a trigger, not by a person, a test or an outside agent. */
export function automaticRun(run: Pick<RunRecord, "startedBy" | "test" | "trigger" | "flow">): boolean {
  return !run.startedBy && !run.test && run.trigger !== "a2a" && !isQuietFlow(run.flow);
}

/** An error without what differs from run to run: ids, temp paths, numbers. */
export function normalError(text: string): string {
  return text
    .toLowerCase()
    .replace(/(?:\/private)?\/(?:tmp|var\/tmp|var\/folders)\/[^\s"'`:,)]+/g, "<tmp>")
    .replace(/\brun-[a-z0-9-]+/g, "<id>")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
    .replace(/\b(?=[a-z]*\d)[0-9a-f]{8,}\b/g, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

/** Which step failed and how, comparable between runs. Null when there is no
 *  failed step, or the failure is not the flow's: the platform's own fault,
 *  or an empty wallet, which a top-up ends. */
export function failureSignature(run: RunRecord): string | null {
  if (run.billingRefused) return null;
  const i = (run.steps ?? []).findIndex((s) => s.status === "failed");
  if (i < 0 || platformStepFailure(run.steps[i])) return null;
  return `${i}|${run.steps[i].agent}|${normalError(lastTryError(run.steps[i]) ?? "")}`;
}
