// The platform's cursor on each customer flow.
//
// A flow is a file in the workspace and stays one — this is the folder
// platform. What the platform has to REMEMBER about a flow is not the
// customer's and does not belong in their tree: when its cron last fired
// (a restart must not replay it), what its watched URL last hashed to, when
// a trigger last started a run (the throttle's floor), the burst a debounce
// is holding, and when disable_after switched it off.
//
// On one box those lived in two files, data/schedule.json and
// data/triggers.json, rewritten whole on every change. Every web pod writes
// the trigger state (a webhook is a write), so on a fleet two hooks at once
// were a lost update: one pod's rename landed over the other's. With a
// database each flow is a row, and a change to one flow touches one row.
//
// Without a database the two files remain, exactly as they were: a laptop
// has one process and the file is a fine record store for it.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { flowState } from "./schema.ts";

// ------------------------------------------------------------------ keys

/** `tenant/workspace/flow` — the flow part may itself contain `/` or `@at`. */
export const keyOf = (tenant: string, workspace: string, flow: string) => `${tenant}/${workspace}/${flow}`;

export function splitKey(key: string): { tenant: string; workspace: string; flow: string } | null {
  const [tenant, workspace, ...rest] = key.split("/");
  if (!tenant || !workspace || rest.length === 0) return null;
  return { tenant, workspace, flow: rest.join("/") };
}

// ------------------------------------------------------- the schedule side

/** What the scheduler's tick reads and writes back: the shape schedule.json
 *  always had, so findDueFlows and its tests are untouched. */
export interface ScheduleState {
  /** key → ISO timestamp of the last fire (or first sighting). */
  lastFired: Record<string, string>;
  /** `trigger: watch` — when each URL was last read and what it hashed to. */
  watches?: Record<string, { checkedAt: string; hash: string }>;
}

const scheduleFile = () => path.join(dataRoot(), "schedule.json");

function readScheduleFile(): ScheduleState {
  if (!fs.existsSync(scheduleFile())) return { lastFired: {} };
  try {
    return JSON.parse(fs.readFileSync(scheduleFile(), "utf8"));
  } catch {
    return { lastFired: {} };
  }
}

function writeScheduleFile(state: ScheduleState) {
  fs.mkdirSync(path.dirname(scheduleFile()), { recursive: true });
  fs.writeFileSync(scheduleFile(), JSON.stringify(state, null, 2));
}

/** The whole schedule state. On the database this is every row's fire and
 *  watch columns — one query a tick, which is what the file cost too. */
export async function loadScheduleState(): Promise<ScheduleState> {
  if (!databaseEnabled()) return readScheduleFile();
  const rows = await ormRequired()
    .select({
      tenant: flowState.tenant,
      workspace: flowState.workspace,
      flow: flowState.flow,
      lastFiredAt: flowState.lastFiredAt,
      watchCheckedAt: flowState.watchCheckedAt,
      watchHash: flowState.watchHash,
    })
    .from(flowState)
    .where(sql`${flowState.lastFiredAt} IS NOT NULL OR ${flowState.watchHash} IS NOT NULL`);
  const state: ScheduleState = { lastFired: {}, watches: {} };
  for (const r of rows) {
    const key = keyOf(r.tenant, r.workspace, r.flow);
    if (r.lastFiredAt) state.lastFired[key] = r.lastFiredAt.toISOString();
    if (r.watchCheckedAt && r.watchHash) state.watches![key] = { checkedAt: r.watchCheckedAt.toISOString(), hash: r.watchHash };
  }
  return state;
}

/** Write back what changed since `before`. Only the touched rows are
 *  upserted, so a tick that fired two flows writes two rows, not the
 *  history of every flow on the install. */
export async function saveScheduleState(before: ScheduleState, after: ScheduleState): Promise<void> {
  if (!databaseEnabled()) {
    if (JSON.stringify(before) !== JSON.stringify(after)) writeScheduleFile(after);
    return;
  }
  const patches = new Map<string, { lastFiredAt?: Date; watchCheckedAt?: Date; watchHash?: string }>();
  for (const [key, at] of Object.entries(after.lastFired)) {
    if (before.lastFired[key] !== at) patches.set(key, { ...patches.get(key), lastFiredAt: new Date(at) });
  }
  for (const [key, w] of Object.entries(after.watches ?? {})) {
    const prev = before.watches?.[key];
    if (!prev || prev.hash !== w.hash || prev.checkedAt !== w.checkedAt) {
      patches.set(key, { ...patches.get(key), watchCheckedAt: new Date(w.checkedAt), watchHash: w.hash });
    }
  }
  for (const [key, patch] of patches) {
    const k = splitKey(key);
    if (!k) continue;
    await upsertFlowRow(k, patch);
  }
}

// -------------------------------------------------------- the trigger side

export interface Pending {
  /** When the quiet window ends and this becomes a run. */
  firesAt: number;
  /** The task text of the LAST event in the burst. */
  body: string;
  tag: string;
  /** How many events collapsed into this one. */
  count: number;
  /** The request ids of the deliveries folded in (an `idempotency:` key's,
   *  FOL-686): written with the burst, so a redelivery is known held. */
  keys?: string[];
  /** This burst's own id, given when its first event is folded in: the run
   *  it becomes is started under it (request `brst.<id>`), so a tick that
   *  stopped part way starts it again at most once (FOL-686, Codex r10). */
  id?: string;
}

/** A new burst's id. */
export const newBurstId = () => crypto.randomBytes(12).toString("hex");

/** The gates' memory of one flow. `undefined` fields are "nothing recorded". */
export interface FlowCursor {
  /** When a trigger last started a run — the throttle measures from here. */
  lastRunAt?: number;
  /** The burst a debounce is holding. */
  pending?: Pending;
  /** When disable_after switched the flow off and the notice was sent. */
  quarantinedAt?: number;
}

/** A delivery id already handled — the file fallback for idempotency when
 *  there is no Redis. sha256 of tenant/workspace/flow/key, never the key. */
export interface Seen {
  h: string;
  at: number;
  t?: string;
  runId?: string;
}

/** The file's shape, kept so an install without a database changes nothing. */
export interface TriggerFile {
  lastRun?: Record<string, number>;
  pending?: Record<string, Pending>;
  seen?: Seen[];
  quarantined?: Record<string, number>;
}

const triggerFile = () => path.join(dataRoot(), "triggers.json");

export function readTriggerFile(): TriggerFile {
  try {
    return JSON.parse(fs.readFileSync(triggerFile(), "utf8")) as TriggerFile;
  } catch {
    return {};
  }
}

export function writeTriggerFile(state: TriggerFile): void {
  fs.mkdirSync(path.dirname(triggerFile()), { recursive: true });
  // pid AND a random suffix: containers give node the same pid in every
  // pod, and two pods sharing one temp path on the volume tear the file.
  const tmp = `${triggerFile()}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, triggerFile());
}

/** For tests: the file, emptied (and the table, when there is one). */
export async function resetFlowState(): Promise<void> {
  try {
    fs.rmSync(triggerFile(), { force: true });
    fs.rmSync(scheduleFile(), { force: true });
  } catch {
    /* nothing to clear */
  }
  if (databaseEnabled()) await ormRequired().delete(flowState);
}

export async function getCursor(tenant: string, workspace: string, flow: string): Promise<FlowCursor> {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const key = keyOf(tenant, workspace, flow);
    const c: FlowCursor = {};
    if (f.lastRun?.[key]) c.lastRunAt = f.lastRun[key];
    if (f.pending?.[key]) c.pending = f.pending[key];
    if (f.quarantined?.[key]) c.quarantinedAt = f.quarantined[key];
    return c;
  }
  const [r] = await ormRequired()
    .select({ lastRunAt: flowState.lastRunAt, pending: flowState.pending, quarantinedAt: flowState.quarantinedAt })
    .from(flowState)
    .where(and(eq(flowState.tenant, tenant), eq(flowState.workspace, workspace), eq(flowState.flow, flow)));
  const c: FlowCursor = {};
  if (r?.lastRunAt) c.lastRunAt = r.lastRunAt.getTime();
  if (r?.pending) c.pending = r.pending as Pending;
  if (r?.quarantinedAt) c.quarantinedAt = r.quarantinedAt.getTime();
  return c;
}

/** Replace the gates' memory of one flow. A field left undefined is cleared. */
export async function setCursor(tenant: string, workspace: string, flow: string, c: FlowCursor): Promise<void> {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const key = keyOf(tenant, workspace, flow);
    f.lastRun ??= {};
    f.pending ??= {};
    f.quarantined ??= {};
    if (c.lastRunAt) f.lastRun[key] = c.lastRunAt;
    else delete f.lastRun[key];
    if (c.pending) f.pending[key] = c.pending;
    else delete f.pending[key];
    if (c.quarantinedAt) f.quarantined[key] = c.quarantinedAt;
    else delete f.quarantined[key];
    writeTriggerFile(f);
    return;
  }
  await upsertFlowRow(
    { tenant, workspace, flow },
    {
      lastRunAt: c.lastRunAt ? new Date(c.lastRunAt) : null,
      pending: c.pending ?? null,
      quarantinedAt: c.quarantinedAt ? new Date(c.quarantinedAt) : null,
    },
  );
}

/** Every burst being held, for the tick that fires the ones whose window passed. */
export async function heldBursts(): Promise<{ tenant: string; workspace: string; flow: string; pending: Pending }[]> {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const out: { tenant: string; workspace: string; flow: string; pending: Pending }[] = [];
    for (const [key, pending] of Object.entries(f.pending ?? {})) {
      const k = splitKey(key);
      if (k) out.push({ ...k, pending });
    }
    return out;
  }
  const rows = await ormRequired()
    .select({ tenant: flowState.tenant, workspace: flowState.workspace, flow: flowState.flow, pending: flowState.pending })
    .from(flowState)
    .where(isNotNull(flowState.pending));
  return rows.map((r) => ({ tenant: r.tenant, workspace: r.workspace, flow: r.flow, pending: r.pending as Pending }));
}

/** Every flow currently switched off, for the operator's health page. */
export async function quarantinedFlows(): Promise<{ tenant: string; workspace: string; flow: string; since: string }[]> {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const out: { tenant: string; workspace: string; flow: string; since: string }[] = [];
    for (const [key, at] of Object.entries(f.quarantined ?? {})) {
      const k = splitKey(key);
      if (k) out.push({ ...k, since: new Date(at).toISOString() });
    }
    return out;
  }
  const rows = await ormRequired()
    .select({ tenant: flowState.tenant, workspace: flowState.workspace, flow: flowState.flow, at: flowState.quarantinedAt })
    .from(flowState)
    .where(isNotNull(flowState.quarantinedAt));
  return rows.map((r) => ({ tenant: r.tenant, workspace: r.workspace, flow: r.flow, since: r.at!.toISOString() }));
}

// ------------------------------------------------------------------ rows

type Patch = Partial<{
  lastFiredAt: Date | null;
  watchCheckedAt: Date | null;
  watchHash: string | null;
  lastRunAt: Date | null;
  pending: unknown;
  quarantinedAt: Date | null;
}>;

/** Insert or update one flow's row, touching only the columns given. */
async function upsertFlowRow(k: { tenant: string; workspace: string; flow: string }, patch: Patch): Promise<void> {
  const set = { ...patch, updatedAt: new Date() };
  await ormRequired()
    .insert(flowState)
    .values({ ...k, ...patch })
    .onConflictDoUpdate({ target: [flowState.tenant, flowState.workspace, flowState.flow], set });
}

/** The two files into rows, once. A row already there is kept: it is newer. */
export async function importFlowStateFiles(): Promise<number> {
  if (!databaseEnabled()) return 0;
  let n = 0;
  const day = new Date().toISOString().slice(0, 10);
  if (fs.existsSync(scheduleFile())) {
    const s = readScheduleFile();
    for (const key of new Set([...Object.keys(s.lastFired), ...Object.keys(s.watches ?? {})])) {
      const k = splitKey(key);
      if (!k) continue;
      const at = s.lastFired[key];
      const w = s.watches?.[key];
      await ormRequired()
        .insert(flowState)
        .values({ ...k, lastFiredAt: at ? new Date(at) : null, watchCheckedAt: w ? new Date(w.checkedAt) : null, watchHash: w?.hash ?? null })
        .onConflictDoNothing();
      n++;
    }
    fs.renameSync(scheduleFile(), `${scheduleFile()}.imported-${day}`);
  }
  if (fs.existsSync(triggerFile())) {
    const t = readTriggerFile();
    const keys = new Set([...Object.keys(t.lastRun ?? {}), ...Object.keys(t.pending ?? {}), ...Object.keys(t.quarantined ?? {})]);
    for (const key of keys) {
      const k = splitKey(key);
      if (!k) continue;
      const patch: Patch = {
        lastRunAt: t.lastRun?.[key] ? new Date(t.lastRun[key]) : null,
        pending: t.pending?.[key] ?? null,
        quarantinedAt: t.quarantined?.[key] ? new Date(t.quarantined[key]) : null,
      };
      // The gate columns are the only ones this file knows; a row the
      // schedule import just made keeps its fire columns.
      await ormRequired()
        .insert(flowState)
        .values({ ...k, ...patch })
        .onConflictDoUpdate({ target: [flowState.tenant, flowState.workspace, flowState.flow], set: patch });
      n++;
    }
    fs.renameSync(triggerFile(), `${triggerFile()}.imported-${day}`);
  }
  return n;
}

/** Everything the platform remembered about an account's flows. */
export async function deleteFlowState(tenant: string): Promise<number> {
  if (!databaseEnabled()) return 0;
  return (await ormRequired().delete(flowState).where(eq(flowState.tenant, tenant)).returning({ flow: flowState.flow })).length;
}

/** The most delivery ids one burst carries (Pending.keys). */
export const BURST_KEYS_MAX = 1000;

/**
 * Fold one event into a flow's burst, in one atomic step (FOL-686, Codex r9):
 * the count goes up from what is stored now, not from a read taken earlier,
 * so two events at once are both counted and neither key is lost. Answers
 * whether `key` is held in the burst (false: the burst was full).
 */
export async function mergeBurst(
  tenant: string,
  workspace: string,
  flow: string,
  next: { firesAt: number; body: string; tag: string; key?: string },
): Promise<{ held: boolean; pending: Pending }> {
  if (!databaseEnabled()) {
    // One process, synchronous: nothing else runs between the read and the write.
    const f = readTriggerFile();
    const k = keyOf(tenant, workspace, flow);
    const prev = f.pending?.[k];
    const keys = [...(prev?.keys ?? [])];
    const held = !next.key || keys.includes(next.key) || (keys.length < BURST_KEYS_MAX && keys.push(next.key) > 0);
    const pending: Pending = { firesAt: next.firesAt, body: next.body, tag: next.tag, count: (prev?.count ?? 0) + 1, ...(keys.length ? { keys } : {}), id: prev?.id ?? newBurstId() };
    f.pending ??= {};
    f.pending[k] = pending;
    writeTriggerFile(f);
    return { held, pending };
  }
  const key = next.key ?? null;
  const id = newBurstId();
  const r = await ormRequired().execute<{ pending: Pending }>(sql`
    INSERT INTO flow_state (tenant, workspace, flow, pending, updated_at)
    VALUES (${tenant}, ${workspace}, ${flow},
      jsonb_build_object('firesAt', ${next.firesAt}::bigint, 'body', ${next.body}::text, 'tag', ${next.tag}::text, 'count', 1,
        'keys', CASE WHEN ${key}::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(${key}::text) END, 'id', ${id}::text),
      now())
    ON CONFLICT (tenant, workspace, flow) DO UPDATE SET
      pending = jsonb_build_object('firesAt', ${next.firesAt}::bigint, 'body', ${next.body}::text, 'tag', ${next.tag}::text,
        'id', COALESCE(flow_state.pending->>'id', ${id}::text),
        'count', COALESCE((flow_state.pending->>'count')::int, 0) + 1,
        'keys', CASE
          WHEN ${key}::text IS NULL
            OR COALESCE(flow_state.pending->'keys', '[]'::jsonb) ? ${key}::text
            OR jsonb_array_length(COALESCE(flow_state.pending->'keys', '[]'::jsonb)) >= ${BURST_KEYS_MAX}
          THEN COALESCE(flow_state.pending->'keys', '[]'::jsonb)
          ELSE COALESCE(flow_state.pending->'keys', '[]'::jsonb) || jsonb_build_array(${key}::text) END),
      updated_at = now()
    RETURNING pending`);
  const pending = r.rows[0].pending;
  return { held: !key || (pending.keys ?? []).includes(key), pending };
}

/**
 * Take this burst once its run is made: cleared, and the throttle's window
 * started. One that grew since it was read (same id, more events) keeps what
 * came after: its other keys and count, under a new id, to fire as its own
 * burst at its own deadline (FOL-686, Codex r10). False when the burst is no
 * longer stored (taken already). A burst written before ids is taken only if
 * it is exactly as read.
 */
export async function takeBurst(tenant: string, workspace: string, flow: string, expected: Pending, now: number): Promise<boolean> {
  const rest = (cur: Pending): Pending | null => {
    if (JSON.stringify(cur) === JSON.stringify(expected)) return null;
    const keys = (cur.keys ?? []).filter((k) => !(expected.keys ?? []).includes(k));
    return { ...cur, count: Math.max(1, cur.count - expected.count), ...(keys.length ? { keys } : { keys: [] }), id: newBurstId() };
  };
  const same = (cur: Pending | undefined | null): cur is Pending =>
    Boolean(cur) && (expected.id ? cur!.id === expected.id : JSON.stringify(cur) === JSON.stringify(expected));
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const k = keyOf(tenant, workspace, flow);
    const cur = f.pending?.[k];
    if (!same(cur)) return false;
    const left = rest(cur);
    if (left) f.pending![k] = left;
    else delete f.pending![k];
    f.lastRun ??= {};
    f.lastRun[k] = now;
    writeTriggerFile(f);
    return true;
  }
  return ormRequired().transaction(async (t) => {
    const r = await t.execute<{ pending: Pending | null }>(sql`
      SELECT pending FROM flow_state WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow} FOR UPDATE`);
    const cur = r.rows[0]?.pending ?? null;
    if (!same(cur)) return false;
    const left = rest(cur);
    await t.execute(sql`
      UPDATE flow_state SET pending = ${left ? JSON.stringify(left) : null}::jsonb, last_run_at = ${new Date(now)}, updated_at = now()
      WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow}`);
    return true;
  });
}

/** Set only these of a flow's gate fields (null clears one), leaving its
 *  burst as stored: a write of the whole cursor from an earlier read would
 *  put back a burst as it was before an event folded in (FOL-686, Codex r9). */
export async function patchCursor(tenant: string, workspace: string, flow: string, p: { lastRunAt?: number | null; quarantinedAt?: number | null }): Promise<void> {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const k = keyOf(tenant, workspace, flow);
    if (p.lastRunAt !== undefined) {
      f.lastRun ??= {};
      if (p.lastRunAt) f.lastRun[k] = p.lastRunAt;
      else delete f.lastRun[k];
    }
    if (p.quarantinedAt !== undefined) {
      f.quarantined ??= {};
      if (p.quarantinedAt) f.quarantined[k] = p.quarantinedAt;
      else delete f.quarantined[k];
    }
    writeTriggerFile(f);
    return;
  }
  const patch: Patch = {};
  if (p.lastRunAt !== undefined) patch.lastRunAt = p.lastRunAt ? new Date(p.lastRunAt) : null;
  if (p.quarantinedAt !== undefined) patch.quarantinedAt = p.quarantinedAt ? new Date(p.quarantinedAt) : null;
  if (Object.keys(patch).length) await upsertFlowRow({ tenant, workspace, flow }, patch);
}
