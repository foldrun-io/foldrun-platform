// What is known of a flow before it has ever worked, and what its people
// were told about it.
//
// "Unproven" is a flow known never to have completed a run. Only such a flow
// is held for missing secrets or switched off by itself after the same
// failure three times: one that worked once is its owner's to judge
// (disable_after:).
//
// Run records are pruned (runs.retention_days), so their silence proves
// nothing: a quarterly flow may have worked for years. A flow counts as
// unproven only when its whole history was seen: it is watched from its first
// run (flow-first), or it ran before that and nothing of it can have been
// pruned. Anything else counts as proven, and is as it was. Either answer is
// kept as a mark, so the question is asked once per flow.

import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { callbackIdentity } from "../../foldrun-core/src/flow-identity.ts";
import { lastTryError, platformStepFailure } from "../../foldrun-core/src/failure.ts";
import { isQuietFlow } from "../../foldrun-core/src/notify.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { listRunSummaries, readRun, runFromSummary, type RunRecord, type RunSummary } from "../../foldrun-core/src/store.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { writeFileWhole } from "./data-lock.ts";
import { getCursor, type FlowCursor } from "./flow-state.ts";
import { runRetentionCutoff } from "./retention.ts";

/** flow-proven: it completed once, or may have. flow-first: every run of it
 *  since `at` was watched, and none before it was missed. flow-failing,
 *  flow-off, flow-secrets: what its owner has been told since it last worked. */
export type FlowMark = "flow-proven" | "flow-first" | "flow-failing" | "flow-off" | "flow-secrets";
const KINDS: readonly FlowMark[] = ["flow-proven", "flow-first", "flow-failing", "flow-off", "flow-secrets"];
export type FlowMarks = Partial<Record<FlowMark, Record<string, unknown>>>;

const keyOf = (tenant: string, workspace: string, flow: string) => `${workspace}/${callbackIdentity(tenant, workspace, flow)}`;
const rowsOf = async <T>(q: ReturnType<typeof sql>): Promise<T[]> => (await ormRequired().execute(q)).rows as T[];

// Without a database: one small file per organization, one process.
const file = (tenant: string) => path.join(dataRoot(), tenant, ".flow-marks.json");
function readFileMarks(tenant: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file(tenant), "utf8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

/** Every mark of one flow, in one read. */
export async function flowMarks(tenant: string, workspace: string, flow: string): Promise<FlowMarks> {
  const key = keyOf(tenant, workspace, flow);
  if (databaseEnabled()) {
    const rows = await rowsOf<{ kind: FlowMark; data: Record<string, unknown> }>(sql`
      SELECT kind, data FROM platform_marks WHERE tenant = ${tenant} AND kind IN (${sql.join(KINDS.map((k) => sql`${k}`), sql`, `)}) AND key = ${key}`);
    return Object.fromEntries(rows.map((r) => [r.kind, r.data]));
  }
  const all = readFileMarks(tenant);
  return Object.fromEntries(KINDS.flatMap((k) => (all[`${k}:${key}`] ? [[k, all[`${k}:${key}`]]] : [])));
}

/** Set a mark: true for the one caller that changed it, however many workers ask. */
export async function claimFlowMark(tenant: string, workspace: string, flow: string, mark: FlowMark, data: Record<string, unknown>): Promise<boolean> {
  const key = keyOf(tenant, workspace, flow);
  if (databaseEnabled()) {
    const rows = await rowsOf(sql`
      INSERT INTO platform_marks (tenant, kind, key, data) VALUES (${tenant}, ${mark}, ${key}, ${JSON.stringify(data)}::jsonb)
      ON CONFLICT (tenant, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
        WHERE platform_marks.data IS DISTINCT FROM EXCLUDED.data
      RETURNING 1 AS changed`);
    return rows.length > 0;
  }
  const all = readFileMarks(tenant);
  if (JSON.stringify(all[`${mark}:${key}`]) === JSON.stringify(data)) return false;
  all[`${mark}:${key}`] = data;
  writeFileWhole(file(tenant), JSON.stringify(all));
  return true;
}

export async function dropFlowMarks(tenant: string, workspace: string, flow: string, marks: FlowMark[]): Promise<void> {
  if (!marks.length) return;
  const key = keyOf(tenant, workspace, flow);
  if (databaseEnabled()) {
    await rowsOf(sql`DELETE FROM platform_marks WHERE tenant = ${tenant} AND kind IN (${sql.join(marks.map((k) => sql`${k}`), sql`, `)}) AND key = ${key}`);
    return;
  }
  const all = readFileMarks(tenant);
  for (const m of marks) delete all[`${m}:${key}`];
  writeFileWhole(file(tenant), JSON.stringify(all));
}

/** The newest finished runs of a flow since `since`, from their index rows:
 *  the record itself holds every event and is not read. */
const RECENT = 20;
async function recentRuns(tenant: string, workspace: string, flow: string, since: string): Promise<RunRecord[]> {
  const identity = callbackIdentity(tenant, workspace, flow);
  const rows = databaseEnabled() && records(tenant, workspace)
    ? (await rowsOf<{ summary: RunSummary }>(sql`
        SELECT summary FROM run_records
        WHERE tenant = ${tenant} AND workspace = ${workspace} AND started_at >= ${since} AND status IN ('completed', 'failed')
          AND coalesce(summary->>'flowIdentity', flow) = ${identity}
        ORDER BY started_at DESC, run_id DESC LIMIT ${RECENT}`)).map((r) => r.summary)
    : listRunSummaries(tenant, workspace)
        .filter((r) => (r.flowIdentity ?? r.flow) === identity && r.startedAt >= since && (r.status === "completed" || r.status === "failed"))
        .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
        .slice(0, RECENT);
  return rows.map(runFromSummary);
}

/** What is on record of a flow's whole past: asked once, before its marks
 *  exist. `gone`: a run was charged and its record is no longer there (the
 *  ledger is never pruned). */
async function visiblePast(tenant: string, workspace: string, flow: string): Promise<{ completed: boolean; first: string | null; last: string | null; gone: boolean }> {
  const identity = callbackIdentity(tenant, workspace, flow);
  if (databaseEnabled() && records(tenant, workspace)) {
    const [r] = await rowsOf<{ completed: boolean | null; first: string | null; last: string | null; gone: boolean }>(sql`
      SELECT bool_or(status = 'completed') AS completed, min(started_at) AS first, max(started_at) AS last,
        EXISTS (SELECT 1 FROM ledger l WHERE l.tenant = ${tenant} AND l.workspace = ${workspace} AND l.flow = ${flow} AND l.run_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM run_records k WHERE k.tenant = l.tenant AND k.workspace = l.workspace AND k.run_id = l.run_id)) AS gone
      FROM run_records
      WHERE tenant = ${tenant} AND workspace = ${workspace} AND coalesce(summary->>'flowIdentity', flow) = ${identity}`);
    return { completed: r?.completed === true, first: r?.first ?? null, last: r?.last ?? null, gone: r?.gone === true };
  }
  const runs = listRunSummaries(tenant, workspace).filter((r) => (r.flowIdentity ?? r.flow) === identity);
  const at = runs.map((r) => r.startedAt).sort();
  return { completed: runs.some((r) => r.status === "completed"), first: at[0] ?? null, last: at.at(-1) ?? null, gone: false };
}

/** Could runs of this organization have been pruned already? No when nothing
 *  is pruned here, or when it is younger than the window and no project was
 *  moved into it. Not known counts as yes. */
async function mayHavePruned(tenant: string, now: number): Promise<boolean> {
  const cutoff = runRetentionCutoff(now);
  if (cutoff === null) return false;
  if (!databaseEnabled()) return true;
  const at = new Date(cutoff).toISOString();
  const [r] = await rowsOf<{ young: boolean }>(sql`
    SELECT (EXISTS (SELECT 1 FROM users WHERE tenant = ${tenant}) OR EXISTS (SELECT 1 FROM memberships WHERE tenant = ${tenant}))
      AND NOT EXISTS (SELECT 1 FROM users WHERE tenant = ${tenant} AND created_at <= ${at}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM memberships WHERE tenant = ${tenant} AND created_at <= ${at}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM workspace_revisions WHERE tenant = ${tenant} AND created_at <= ${at}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM ledger WHERE tenant = ${tenant} AND at <= ${at}::timestamptz)
      AND NOT EXISTS (SELECT 1 FROM platform_marks WHERE tenant = ${tenant} AND kind = 'project-move-setup') AS young`);
  return r?.young !== true;
}

// How far a run's own start may lie from the cursor's note of it.
const SLACK_MS = 10 * 60_000;

/** The first look at a flow. True when it completed or may have: a run is
 *  known (the gates' cursor, which every start moves, or a record) and its
 *  history is not whole. Which run is missing cannot be told from the
 *  cursor, whose last start may be newer than a good run that was pruned. */
async function decide(tenant: string, workspace: string, flow: string, now: number, started: number | undefined): Promise<{ proven: boolean; at: string }> {
  const past = await visiblePast(tenant, workspace, flow);
  if (past.completed || past.gone) return { proven: true, at: "" };
  const at = past.first ?? new Date(now).toISOString();
  if (!started) {
    // Every start is noted there, so with none noted a record can only be the
    // run being started now, unless it is older than that.
    if (!past.first || now - Date.parse(past.first) < SLACK_MS) return { proven: false, at };
  } else if (!past.last || started - Date.parse(past.last) > SLACK_MS) {
    return { proven: true, at }; // a run was noted and its record is gone
  }
  return { proven: await mayHavePruned(tenant, now), at };
}

export interface FlowStanding { proven: boolean; marks: FlowMarks; recent: RunRecord[] }

/** Has this flow ever completed, and what is known of it. One read for a
 *  proven flow, two for another. What cannot be read counts as proven, so a
 *  database blink never holds a flow back. `cursor`: when the caller has read it. */
export async function flowStanding(tenant: string, workspace: string, flow: string, now = Date.now(), cursor?: FlowCursor): Promise<FlowStanding> {
  try {
    const marks = await flowMarks(tenant, workspace, flow);
    if (marks["flow-proven"]) return { proven: true, marks, recent: [] };
    if (!marks["flow-first"]) {
      const d = await decide(tenant, workspace, flow, now, (cursor ?? (await getCursor(tenant, workspace, flow))).lastRunAt);
      const [kind, data] = d.proven ? (["flow-proven", { completed: true }] as const) : (["flow-first", { at: d.at }] as const);
      await claimFlowMark(tenant, workspace, flow, kind, data);
      marks[kind] = data;
      if (d.proven) return { proven: true, marks, recent: [] };
    }
    const recent = await recentRuns(tenant, workspace, flow, String(marks["flow-first"]!.at));
    // Its mark is written when a run ends; a worker that died before it is seen here.
    if (!recent.some((r) => r.status === "completed")) return { proven: false, marks, recent };
    await claimFlowMark(tenant, workspace, flow, "flow-proven", { completed: true });
    return { proven: true, marks, recent: [] };
  } catch {
    return { proven: true, marks: {}, recent: [] };
  }
}

/** A run of this flow is about to be noted as its latest. At its very first
 *  start the watch begins, so a flow first run by hand in an old
 *  organization is known from the start. Never throws. */
export async function noteFirstStart(tenant: string, workspace: string, flow: string): Promise<void> {
  try {
    if (isQuietFlow(flow)) return;
    const cursor = await getCursor(tenant, workspace, flow);
    if (!cursor.lastRunAt) await flowStanding(tenant, workspace, flow, Date.now(), cursor);
  } catch {
    // Not watched: it then counts as proven, as before.
  }
}

/** A run completed: the flow is proven and what was told is forgotten. Writes only what changes. */
export async function noteFlowCompleted(tenant: string, workspace: string, flow: string): Promise<void> {
  const marks = await flowMarks(tenant, workspace, flow);
  if (!marks["flow-proven"]) await claimFlowMark(tenant, workspace, flow, "flow-proven", { completed: true });
  await dropFlowMarks(tenant, workspace, flow, (["flow-failing", "flow-off", "flow-secrets"] as const).filter((m) => marks[m]));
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
    .slice(0, 300); // an index row keeps the first 500 characters: end well before that cut
}

/** Which step failed and how, comparable between runs. Null when there is no
 *  failed step, or the failure is the platform's own fault. */
export function failureSignature(run: RunRecord): string | null {
  const i = (run.steps ?? []).findIndex((s) => s.status === "failed");
  if (i < 0 || platformStepFailure(run.steps[i])) return null;
  return `${i}|${run.steps[i].agent}|${normalError(lastTryError(run.steps[i]) ?? "")}`;
}

const SAME_FAILURES = 3;

/** An unproven flow whose last three automatic runs failed at the same step
 *  with the same error: why it is switched off, and the newest of them. */
export async function sameFailures(tenant: string, workspace: string, standing: FlowStanding): Promise<{ detail: string; run: RunRecord } | null> {
  if (standing.proven) return null;
  const same: RunRecord[] = [];
  let first: string | null = null;
  for (const run of standing.recent) {
    if (run.stopRequested || !automaticRun(run)) continue;
    const signature = failureSignature(run);
    if (signature === null || (first !== null && signature !== first)) return null;
    first = signature;
    same.push(run);
    if (same.length === SAME_FAILURES) break;
  }
  if (same.length < SAME_FAILURES || (await anyUnpaid(tenant, workspace, same.map((r) => r.id)))) return null;
  return {
    run: same[0],
    detail: `this flow has never completed, and its last ${SAME_FAILURES} runs failed at the same step with the same error; fix it and run it once by hand — it starts by itself again when a run completes`,
  };
}

/** Did an empty balance end one of these runs? A top-up ends that, not a fix.
 *  Only the record says it, so it is asked of the three that match. */
async function anyUnpaid(tenant: string, workspace: string, ids: string[]): Promise<boolean> {
  if (databaseEnabled() && records(tenant, workspace)) {
    return (await rowsOf(sql`
      SELECT 1 FROM run_records WHERE tenant = ${tenant} AND workspace = ${workspace}
        AND run_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) AND coalesce(record->>'billingRefused', '') <> '' LIMIT 1`)).length > 0;
  }
  return ids.some((id) => Boolean(readRun(tenant, workspace, id)?.billingRefused));
}
