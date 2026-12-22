import { callbackIdentity } from "../../foldrun-core/src/flow-identity.ts";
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

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { commitDataFiles, withDataLock, writeFileWhole } from "./data-lock.ts";
import type { IssueRun } from "../../foldrun-core/src/issues.ts";
import type { DueFlow, checkWatches } from "./scheduler.ts";
import { platformMarks, flowState } from "./schema.ts";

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
  occurrences?: Record<string, Occurrence>;
  missed?: Record<string, IssueRun & { tenant: string }>;
  /** `trigger: watch` — when each URL was last read and what it hashed to. */
  watches?: Record<string, { checkedAt: string; hash: string }>;
}

type WatchChange = Awaited<ReturnType<typeof checkWatches>>[number];
export type Occurrence = { createdAt?: number } & ({ id: string; kind: "schedule"; item: DueFlow } | { id: string; kind: "watch"; item: WatchChange });
const occurrenceKind = "schedule-occurrence";

export async function pendingOccurrences(tenant?: string): Promise<Occurrence[]> {
  if (!databaseEnabled()) return withDataLock(() => Object.values(readScheduleFile().occurrences ?? {}).filter(o => !tenant || o.item.tenant === tenant));
  const rows = await ormRequired().select({ data: platformMarks.data }).from(platformMarks)
    .where(and(eq(platformMarks.kind, occurrenceKind), tenant ? eq(platformMarks.tenant, tenant) : undefined));
  return rows.map(row => row.data as Occurrence);
}

const missedKind = "expired-schedule-start";
export async function missedStarts(tenant: string): Promise<IssueRun[]> {
  if (!databaseEnabled()) return withDataLock(() => Object.values(readScheduleFile().missed ?? {}).filter(issue => issue.tenant === tenant));
  const rows = await ormRequired().select({ data: platformMarks.data }).from(platformMarks)
    .where(and(eq(platformMarks.tenant, tenant), eq(platformMarks.kind, missedKind)));
  return rows.map(r => r.data as IssueRun);
}

export async function finishOccurrence(occurrence: Occurrence, issue?: IssueRun): Promise<boolean> {
  if (!databaseEnabled()) return withDataLock(() => {
    const state = readScheduleFile();
    if (!state.occurrences?.[occurrence.id]) return false;
    if (issue) (state.missed ??= {})[occurrence.id] = { ...issue, tenant: occurrence.item.tenant };
    delete state.occurrences[occurrence.id];
    writeScheduleFile(state);
    return true;
  });
  const mine = and(eq(platformMarks.kind, occurrenceKind), eq(platformMarks.key, occurrence.id), eq(platformMarks.tenant, occurrence.item.tenant));
  const db = ormRequired();
  const changed = issue
    ? await db.update(platformMarks).set({ kind: missedKind, data: issue }).where(mine).returning({ key: platformMarks.key })
    : await db.delete(platformMarks).where(mine).returning({ key: platformMarks.key });
  return changed.length > 0;
}

const scheduleFile = () => path.join(dataRoot(), "schedule.json");

const recoveryFile = () => path.join(dataRoot(), ".schedule-recovery.json");

function readScheduleFile(): ScheduleState {
  for (const file of [scheduleFile(), recoveryFile()]) {
    let raw: string;
    try { raw = fs.readFileSync(/*turbopackIgnore: true*/ file, "utf8"); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    let state: ScheduleState;
    try { state = JSON.parse(raw); }
    catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      fs.renameSync(file, file + ".corrupt-" + Date.now() + "-" + crypto.randomUUID());
      opsError("scheduler.schedule_corrupt", err);
      continue;
    }
    if (file !== scheduleFile()) writeFileWhole(scheduleFile(), raw);
    return state;
  }
  return { lastFired: {} };
}

function writeScheduleFile(state: ScheduleState) {
  const data = JSON.stringify(state, null, 2);
  commitDataFiles(new Map([["schedule.json", data], [".schedule-recovery.json", data]]));
}

/** The whole schedule state. On the database this is every row's fire and
 *  watch columns — one query a tick, which is what the file cost too. */
export async function loadScheduleState(): Promise<ScheduleState> {
  if (!databaseEnabled()) return withDataLock(readScheduleFile);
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
export async function saveScheduleState(before: ScheduleState, after: ScheduleState, occurrences: Occurrence[] = [], putBack: Occurrence[] = []): Promise<Set<string>> {
  const fenced = new Set<string>();
  const patches = new Map<string, { lastFiredAt?: Date | null; watchCheckedAt?: Date; watchHash?: string }>();
  for (const [key, at] of Object.entries(after.lastFired)) {
    if (before.lastFired[key] !== at) patches.set(key, { ...patches.get(key), lastFiredAt: new Date(at) });
  }
  // A fire unmarked (FOL-796: a `once:` start put back for its busy hooks):
  // its row forgets it, as the file does.
  for (const key of Object.keys(before.lastFired)) {
    if (!(key in after.lastFired)) patches.set(key, { ...patches.get(key), lastFiredAt: null });
  }
  for (const [key, w] of Object.entries(after.watches ?? {})) {
    const prev = before.watches?.[key];
    if (!prev || prev.hash !== w.hash || prev.checkedAt !== w.checkedAt) {
      patches.set(key, { ...patches.get(key), watchCheckedAt: new Date(w.checkedAt), watchHash: w.hash });
    }
  }
  const pending = new Map(occurrences.map(o => [o.item.key, o]));
  const retried = new Map(putBack.map(o => [o.item.key, o]));
  if (!databaseEnabled()) {
    if (patches.size) await withDataLock(() => {
      const state = readScheduleFile();
      for (const [key, patch] of patches) {
        if ("lastFiredAt" in patch) {
          if (state.lastFired[key] !== before.lastFired[key]) { fenced.add(key); continue; }
          if (patch.lastFiredAt) state.lastFired[key] = patch.lastFiredAt.toISOString();
          else delete state.lastFired[key];
        }
        if (patch.watchCheckedAt && patch.watchHash) {
          if (state.watches?.[key]?.checkedAt !== before.watches?.[key]?.checkedAt) { fenced.add(key); continue; }
          (state.watches ??= {})[key] = { checkedAt: patch.watchCheckedAt.toISOString(), hash: patch.watchHash };
        }
        const retry = retried.get(key);
        if (retry && state.occurrences) delete state.occurrences[retry.id];
        const o = pending.get(key);
        if (o) (state.occurrences ??= {})[o.id] = o;
      }
      writeScheduleFile(state);
    });
    return fenced;
  }
  for (const [key, patch] of patches) {
    const k = splitKey(key);
    if (!k) continue;
    try {
      await ormRequired().transaction(async t => {
        await t.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"schedule-cursor:" + key}, 0))`);
        const [row] = await t.select().from(flowState).where(and(eq(flowState.tenant, k.tenant),
          eq(flowState.workspace, k.workspace), eq(flowState.flow, k.flow)));
        if (("lastFiredAt" in patch && row?.lastFiredAt?.toISOString() !== before.lastFired[key]) ||
          (patch.watchCheckedAt && row?.watchCheckedAt?.toISOString() !== before.watches?.[key]?.checkedAt)) {
          fenced.add(key);
          return;
        }
        const o = pending.get(key);
        await upsertFlowRow(k, patch, t);
        const retry = retried.get(key);
        if (retry) await t.delete(platformMarks).where(and(eq(platformMarks.tenant, k.tenant), eq(platformMarks.kind, occurrenceKind), eq(platformMarks.key, retry.id)));
        if (o) await t.insert(platformMarks).values({ tenant: k.tenant, kind: occurrenceKind, key: o.id, data: o }).onConflictDoNothing();
      });
    } catch (err) {
      const cause = (err as { code?: string; cause?: { code?: string } });
      if (![cause.code, cause.cause?.code].some(code => code === "FR409" || code === "FR410")) throw err;
      fenced.add(key);
    }
  }
  return fenced;
}

// -------------------------------------------------------- the trigger side

export interface Pending {
  /** When the quiet window ends and this becomes a run. */
  firesAt: number;
  /** The task text of the LAST event in the burst. */
  body: string;
  tag: string;
  /** In/Out S3: which of the flow's own hooks the door took as run.before hooks
   *  (not webhook.before hooks) for that last event — asked again at fire, and the
   *  burst waits if they resolve differently then (a deploy in between). */
  startHooks?: string[] | null;
  /** deliveryRevision() of the newest event's door checks: at fire, a flow
   *  whose own differs drops the burst (its delivery never passed them). */
  deliveryRevision?: string | null;
  /** When the newest event arrived (ms): body, tag and revision follow it,
   *  not the deadline, which a shortened debounce: can move earlier (Codex). */
  arrivedAt?: number;
  /** How many events collapsed into this one. */
  count: number;
  /** This burst's own id, given when its first event is folded in: the run
   *  it becomes is started under it (request `brst.<id>`), so a tick that
   *  stopped part way starts it again at most once (FOL-686, Codex r10). */
  id?: string;
  /** A burst taken to be started, exactly as it was taken (FOL-686, Codex
   *  r11): its run is made from this and from nothing else, under its id, so
   *  a tick that stopped after making it credits only these events. Events
   *  that arrive meanwhile start the next burst beside it. While only this is
   *  stored, the other fields are absent. */
  firing?: Pending;
}

/** A stored burst that is gathering events (not only one being started). */
export const liveBurst = (p: Pending | null | undefined): p is Pending => typeof p?.count === "number" && p.count > 0;

/** A new burst's id. */
export const newBurstId = () => crypto.randomBytes(12).toString("hex");

/** A taken burst's id: what it holds, hashed, so a copy of the same burst is
 *  taken under the same id (and its run's request) however it came back. */
function takenId(tenant: string, workspace: string, flow: string, p: Pending): string {
  // The flow is in it: two flows' bursts may hold the same events at the
  // same deadline, and a request id is the project's (Codex r2).
  const what = JSON.stringify(["taken", tenant, workspace, callbackIdentity(tenant, workspace, flow), p.id ?? null, p.firesAt, p.body, p.tag, p.count]);
  return crypto.createHash("sha256").update(what).digest("hex").slice(0, 24);
}

/**
 * A row's two burst columns as the one Pending every reader works with (FOL-730).
 * In the database a taken burst lives in its own `firing` column, because a
 * web pod from before FOL-686 rewrites `pending` whole when it folds an event
 * in, and a taken burst kept inside `pending` was lost with that write during
 * a rolling deploy. A `pending.firing` written by a copy that kept it there
 * (main between FOL-686 and FOL-730, never deployed) is read when the column
 * is empty. The file, one process, keeps the combined shape.
 */
function joinBurst(pending: unknown, firing: unknown): Pending | undefined {
  const p = pending && typeof pending === "object" ? (pending as Pending) : null;
  const { firing: legacy, ...gathering } = p ?? ({} as Pending);
  const fire = (firing && typeof firing === "object" ? (firing as Pending) : null) ?? legacy ?? null;
  const live = liveBurst(gathering as Pending) ? (gathering as Pending) : null;
  if (!live && !fire) return undefined;
  return { ...(live ?? {}), ...(fire ? { firing: fire } : {}) } as Pending;
}

/** A file entry's bursts as columns to import. `firing` only when the file
 *  holds one: an import retried after a crash (the file not yet renamed) must
 *  not write null over a burst taken since (FOL-730, Codex r1). */
function importedBurst(p: Pending | undefined): { pending: Pending | null; firing?: Pending } {
  const cols = splitBurst(p);
  return { pending: cols.pending, ...(cols.firing ? { firing: cols.firing } : {}) };
}

/** The Pending as its two columns: the gathering burst, and the taken one. */
function splitBurst(p: Pending | null | undefined): { pending: Pending | null; firing: Pending | null } {
  if (!p) return { pending: null, firing: null };
  const { firing, ...gathering } = p;
  return { pending: liveBurst(gathering as Pending) ? (gathering as Pending) : null, firing: firing ?? null };
}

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
  mergedOccurrences?: Record<string, true>;
  lastRun?: Record<string, number>;
  pending?: Record<string, Pending>;
  seen?: Seen[];
  quarantined?: Record<string, number>;
}

const triggerFile = () => path.join(dataRoot(), "triggers.json");

/** The file as stored; none yet is empty. Any other failure (an EIO, a file
 *  that does not parse) throws: read as empty, a passing error let a burst
 *  go as "not there any more", and the next write would have stored the
 *  empty read over everything (FOL-729). */
export function readTriggerFile(): TriggerFile {
  let text: string;
  try {
    text = fs.readFileSync(triggerFile(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return {};
    throw err;
  }
  return JSON.parse(text) as TriggerFile;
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
    fs.rmSync(recoveryFile(), { force: true });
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
    .select({ lastRunAt: flowState.lastRunAt, pending: flowState.pending, firing: flowState.firing, quarantinedAt: flowState.quarantinedAt })
    .from(flowState)
    .where(and(eq(flowState.tenant, tenant), eq(flowState.workspace, workspace), eq(flowState.flow, flow)));
  const c: FlowCursor = {};
  if (r?.lastRunAt) c.lastRunAt = r.lastRunAt.getTime();
  const burst = joinBurst(r?.pending, r?.firing);
  if (burst) c.pending = burst;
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
      // The gathering burst only: a taken one is let go by takeBurst alone.
      pending: splitBurst(c.pending).pending,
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
    .select({ tenant: flowState.tenant, workspace: flowState.workspace, flow: flowState.flow, pending: flowState.pending, firing: flowState.firing })
    .from(flowState)
    .where(or(isNotNull(flowState.pending), isNotNull(flowState.firing)));
  const out: { tenant: string; workspace: string; flow: string; pending: Pending }[] = [];
  for (const r of rows) {
    const pending = joinBurst(r.pending, r.firing);
    if (pending) out.push({ tenant: r.tenant, workspace: r.workspace, flow: r.flow, pending });
  }
  return out;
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
  firing: unknown;
  quarantinedAt: Date | null;
}>;

/** Insert or update one flow's row, touching only the columns given. */
async function upsertFlowRow(k: { tenant: string; workspace: string; flow: string }, patch: Patch, on: import("./db.ts").Db = ormRequired()): Promise<void> {
  const set = { ...patch, updatedAt: new Date() };
  await on
    .insert(flowState)
    .values({ ...k, ...patch })
    .onConflictDoUpdate({ target: [flowState.tenant, flowState.workspace, flowState.flow], set });
}

/** The two files into rows, once. A row already there is kept: it is newer. */
export async function importFlowStateFiles(): Promise<number> {
  if (!databaseEnabled()) return 0;
  let n = 0;
  const day = new Date().toISOString().slice(0, 10);
  if (fs.existsSync(scheduleFile()) || fs.existsSync(recoveryFile())) {
    const s = await withDataLock(readScheduleFile);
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
    for (const o of Object.values(s.occurrences ?? {})) {
      await ormRequired().insert(platformMarks).values({ tenant: o.item.tenant, kind: occurrenceKind, key: o.id, data: o }).onConflictDoNothing();
    }
    for (const [key, issue] of Object.entries(s.missed ?? {})) {
      await ormRequired().insert(platformMarks).values({ tenant: issue.tenant, kind: missedKind, key, data: issue }).onConflictDoNothing();
      n++;
    }
    fs.rmSync(recoveryFile(), { force: true });
    if (fs.existsSync(scheduleFile())) fs.renameSync(scheduleFile(), `${scheduleFile()}.imported-${day}`);
  }
  if (fs.existsSync(triggerFile())) {
    const t = readTriggerFile();
    const keys = new Set([...Object.keys(t.lastRun ?? {}), ...Object.keys(t.pending ?? {}), ...Object.keys(t.quarantined ?? {})]);
    for (const key of keys) {
      const k = splitKey(key);
      if (!k) continue;
      const patch: Patch = {
        lastRunAt: t.lastRun?.[key] ? new Date(t.lastRun[key]) : null,
        ...importedBurst(t.pending?.[key]),
        quarantinedAt: t.quarantined?.[key] ? new Date(t.quarantined[key]) : null,
      };
      // The gate columns are the only ones this file knows; a row the
      // schedule import just made keeps its fire columns. A burst already in
      // the row is newer than the file's: an import retried after a crash
      // (the file not yet renamed) never writes over one (FOL-730, Codex r2).
      await ormRequired()
        .insert(flowState)
        .values({ ...k, ...patch })
        .onConflictDoUpdate({
          target: [flowState.tenant, flowState.workspace, flowState.flow],
          set: {
            ...patch,
            pending: sql`COALESCE(${flowState.pending}, excluded.pending)`,
            firing: sql`COALESCE(${flowState.firing}, excluded.firing)`,
          },
        });
      n++;
    }
    fs.renameSync(triggerFile(), `${triggerFile()}.imported-${day}`);
  }
  return n;
}

/** Everything the platform remembered about an account's flows. */
export async function deleteFlowState(tenant: string): Promise<number> {
  if (!databaseEnabled()) return withDataLock(() => {
    const state = readScheduleFile();
    let removed = 0;
    const prefix = tenant + "/";
    for (const [id, occurrence] of Object.entries(state.occurrences ?? {})) {
      if (occurrence.item.tenant === tenant) { delete state.occurrences![id]; removed++; }
    }
    for (const [id, issue] of Object.entries(state.missed ?? {})) {
      if (issue.tenant === tenant) { delete state.missed![id]; removed++; }
    }
    for (const cursors of [state.lastFired, state.watches ?? {}]) {
      for (const key of Object.keys(cursors)) if (key.startsWith(prefix)) { delete cursors[key]; removed++; }
    }
    if (removed) writeScheduleFile(state);
    return removed;
  });
  return (await ormRequired().delete(flowState).where(eq(flowState.tenant, tenant)).returning({ flow: flowState.flow })).length;
}

/**
 * Fold one event into a flow's burst, in one atomic step (FOL-686, Codex r9):
 * the count goes up from what is stored now, not from a read taken earlier,
 * so two events at once are both counted. A burst being started (`firing`)
 * is carried as it is.
 */
export async function mergeBurst(
  tenant: string,
  workspace: string,
  flow: string,
  next: { firesAt: number; body: string; tag: string; startHooks?: string[]; deliveryRevision?: string; arrivedAt?: number },
  /** Asked just before the write, after every await: false writes nothing
   *  and answers null (a held connection's holder that let go, FOL-729). */
  fence?: () => boolean,
  occurrenceId?: string,
): Promise<{ pending: Pending } | null> {
  const mergeFile = () => {
    // One process, synchronous: nothing else runs between the read and the write.
    if (fence && !fence()) return null;
    const f = readTriggerFile();
    if (occurrenceId) {
      const pending = readScheduleFile().occurrences ?? {};
      if (!pending[occurrenceId] || f.mergedOccurrences?.[occurrenceId]) return null;
      const seen = f.mergedOccurrences ??= {};
      for (const id of Object.keys(seen)) if (!pending[id]) delete seen[id];
      seen[occurrenceId] = true;
    }
    const k = keyOf(tenant, workspace, flow);
    const prev = f.pending?.[k];
    const live = liveBurst(prev) ? prev : undefined;
    // The newest event wins, by when it arrived (else, for a burst from
    // before arrivedAt, its deadline), not by when its write landed (FOL-729).
    // The burst fires at the later deadline.
    // A held payload with no record of its checks (from before fingerprints)
    // never stands over one that has a record: it would be dropped at fire.
    const newer =
      !live ||
      (next.deliveryRevision && !live.deliveryRevision) ||
      (next.arrivedAt !== undefined && live.arrivedAt !== undefined ? next.arrivedAt >= live.arrivedAt : next.firesAt >= live.firesAt);
    const newest = newer ? next.arrivedAt : live.arrivedAt;
    const pending: Pending = {
      firesAt: live ? Math.max(next.firesAt, live.firesAt) : next.firesAt,
      ...(newest !== undefined ? { arrivedAt: newest } : {}),
      body: newer ? next.body : live.body,
      tag: newer ? next.tag : live.tag,
      ...((newer ? next.startHooks : live.startHooks) ? { startHooks: newer ? next.startHooks : live.startHooks } : {}),
      ...((newer ? next.deliveryRevision : live.deliveryRevision) ? { deliveryRevision: newer ? next.deliveryRevision : live.deliveryRevision } : {}),
      count: (live?.count ?? 0) + 1,
      id: live?.id ?? newBurstId(),
      ...(prev?.firing ? { firing: prev.firing } : {}),
    };
    f.pending ??= {};
    f.pending[k] = pending;
    writeTriggerFile(f);
    return { pending };
  };
  if (!databaseEnabled()) return occurrenceId ? withDataLock(mergeFile) : mergeFile();
  const id = newBurstId();
  const hooksJson = next.startHooks ? JSON.stringify(next.startHooks) : null;
  const revision = next.deliveryRevision ?? null;
  const arrived = next.arrivedAt ?? null;
  const orm = ormRequired();
  if (fence && !fence()) return null;
  const statement = sql`
    INSERT INTO flow_state (tenant, workspace, flow, pending, updated_at)
    VALUES (${tenant}, ${workspace}, ${flow},
      jsonb_strip_nulls(jsonb_build_object('firesAt', ${next.firesAt}::bigint, 'arrivedAt', ${arrived}::double precision, 'body', ${next.body}::text, 'tag', ${next.tag}::text, 'startHooks', ${hooksJson}::jsonb, 'deliveryRevision', ${revision}::text, 'count', 1, 'id', ${id}::text)),
      now())
    ON CONFLICT (tenant, workspace, flow) DO UPDATE SET
      pending = CASE
          -- A late write of an older event (it arrived earlier; for a burst
          -- from before arrivedAt, an earlier deadline) is counted, but the
          -- newer event's body, tag and revision stand (FOL-729). The burst
          -- fires at the later deadline either way.
          WHEN (flow_state.pending->>'count')::int > 0 AND NOT (${revision}::text IS NOT NULL AND NOT (flow_state.pending ? 'deliveryRevision')) AND (CASE
              WHEN flow_state.pending ? 'arrivedAt' AND ${arrived}::double precision IS NOT NULL THEN (flow_state.pending->>'arrivedAt')::double precision > ${arrived}::double precision
              ELSE (flow_state.pending->>'firesAt')::bigint > ${next.firesAt}::bigint END)
            THEN jsonb_strip_nulls(jsonb_build_object('firesAt', GREATEST((flow_state.pending->>'firesAt')::bigint, ${next.firesAt}::bigint), 'arrivedAt', flow_state.pending->'arrivedAt', 'body', flow_state.pending->'body', 'tag', flow_state.pending->'tag', 'startHooks', flow_state.pending->'startHooks', 'deliveryRevision', flow_state.pending->'deliveryRevision'))
          ELSE jsonb_strip_nulls(jsonb_build_object('firesAt', CASE WHEN (flow_state.pending->>'count')::int > 0 THEN GREATEST((flow_state.pending->>'firesAt')::bigint, ${next.firesAt}::bigint) ELSE ${next.firesAt}::bigint END, 'arrivedAt', ${arrived}::double precision, 'body', ${next.body}::text, 'tag', ${next.tag}::text, 'startHooks', ${hooksJson}::jsonb, 'deliveryRevision', ${revision}::text))
        END
        || jsonb_build_object(
          'id', COALESCE(flow_state.pending->>'id', ${id}::text),
          'count', COALESCE((flow_state.pending->>'count')::int, 0) + 1)
        || jsonb_strip_nulls(jsonb_build_object('firing', flow_state.pending->'firing')),
      updated_at = now()
    RETURNING pending`;
  const merge = async (on: import("./db.ts").Db) => {
    const r = await on.execute<{ pending: Pending }>(statement);
    return { pending: r.rows[0].pending };
  };
  if (!occurrenceId) return merge(orm);
  return orm.transaction(async t => {
    const taken = await t.delete(platformMarks).where(and(eq(platformMarks.kind, occurrenceKind),
      eq(platformMarks.tenant, tenant), eq(platformMarks.key, occurrenceId))).returning({ key: platformMarks.key });
    return taken.length ? merge(t) : null;
  });
}

/**
 * Take a due burst to be started: the burst as stored NOW (every event folded
 * in so far, not only those the tick read) moves to `firing` under an id of
 * its own, and the flow gathers its next burst afresh.
 * Answers what was taken, or null when it is not stored any more, or another
 * is still being started. The run is made from the answer alone.
 */
export async function sealBurst(tenant: string, workspace: string, flow: string, expected: Pending, now = Date.now(), exact = false): Promise<Pending | null> {
  // Still due as stored now: an event folded in since the tick read it moved
  // its deadline, and it waits for that (Codex r12). `exact`: only the burst
  // as read, no event folded in since (a drop, never a start).
  const same = (cur: Pending | null | undefined): cur is Pending =>
    liveBurst(cur) && !cur.firing && cur.firesAt <= now && (expected.id ? cur.id === expected.id && (!exact || cur.count === expected.count) : JSON.stringify(cur) === JSON.stringify(expected));
  // (A burst being started is let go before the next is taken: one at a time.)
  const seal = (cur: Pending): { firing: Pending } => {
    const { firing: _f, ...taken } = cur;
    // An id of its own, never a gathering one's, so nothing made before the
    // take can be credited with events it did not hold. Derived from exactly
    // what was taken (FOL-730, Codex r1): a web pod from before FOL-686 that
    // writes back a cursor it read before the take restores this very burst,
    // and taking that copy again names the same request, so its run is never
    // made twice. A burst that gained an event since differs in count.
    return { firing: { ...taken, id: takenId(tenant, workspace, flow, taken) } };
  };
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const k = keyOf(tenant, workspace, flow);
    const cur = f.pending?.[k];
    if (!same(cur)) return null;
    f.pending![k] = seal(cur) as Pending;
    writeTriggerFile(f);
    return f.pending![k].firing!;
  }
  return ormRequired().transaction(async (t) => {
    const r = await t.execute<{ pending: Pending | null; firing: Pending | null }>(sql`
      SELECT pending, firing FROM flow_state WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow} FOR UPDATE`);
    const cur = joinBurst(r.rows[0]?.pending, r.rows[0]?.firing);
    if (!same(cur)) return null;
    const next = seal(cur);
    // The taken burst into its own column; `pending` gathers the next afresh.
    await t.execute(sql`
      UPDATE flow_state SET pending = NULL, firing = ${JSON.stringify(next.firing)}::jsonb, updated_at = now()
      WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow}`);
    return next.firing;
  });
}

/**
 * Let go of a burst: the one being started (`firing`, matched by id) once its
 * run is made or it was refused, or a gathering one (matched by id, or as
 * read when written before ids) whose flow is gone. What else is stored is
 * kept. False when it was not there.
 */
export async function takeBurst(tenant: string, workspace: string, flow: string, expected: Pending, _now?: number): Promise<boolean> {
  const drop = (cur: Pending | null | undefined): Pending | null | false => {
    if (!cur) return false;
    if (cur.firing && expected.id && cur.firing.id === expected.id) {
      const { firing: _f, ...rest } = cur;
      return liveBurst(rest) ? rest : null;
    }
    // A gathering burst that gained an event since it was read is not this
    // one any more (its newest event may be one the flow takes now): left
    // for the next tick to judge again (Codex).
    if (liveBurst(cur) && (expected.id ? cur.id === expected.id && cur.count === expected.count : JSON.stringify(cur) === JSON.stringify(expected))) {
      return cur.firing ? ({ firing: cur.firing } as Pending) : null;
    }
    return false;
  };
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const k = keyOf(tenant, workspace, flow);
    const next = drop(f.pending?.[k]);
    if (next === false) return false;
    if (next) f.pending![k] = next;
    else delete f.pending![k];
    writeTriggerFile(f);
    return true;
  }
  return ormRequired().transaction(async (t) => {
    const r = await t.execute<{ pending: Pending | null; firing: Pending | null }>(sql`
      SELECT pending, firing FROM flow_state WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow} FOR UPDATE`);
    const next = drop(joinBurst(r.rows[0]?.pending, r.rows[0]?.firing));
    if (next === false) return false;
    const cols = splitBurst(next || null);
    await t.execute(sql`
      UPDATE flow_state SET pending = ${cols.pending ? JSON.stringify(cols.pending) : null}::jsonb,
        firing = ${cols.firing ? JSON.stringify(cols.firing) : null}::jsonb, updated_at = now()
      WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow}`);
    return true;
  });
}

/** Put back the throttle's floor a failed start moved, only if it is still
 *  the one that start wrote: a newer start's floor is never undone (Codex r11). */
export async function restoreLastRun(tenant: string, workspace: string, flow: string, wrote: number, prev: number | null): Promise<void> {
  if (!databaseEnabled()) {
    const f = readTriggerFile();
    const k = keyOf(tenant, workspace, flow);
    if (f.lastRun?.[k] !== wrote) return;
    if (prev) f.lastRun[k] = prev;
    else delete f.lastRun[k];
    writeTriggerFile(f);
    return;
  }
  await ormRequired().execute(sql`
    UPDATE flow_state SET last_run_at = ${prev ? new Date(prev) : null}, updated_at = now()
    WHERE tenant = ${tenant} AND workspace = ${workspace} AND flow = ${flow} AND last_run_at = ${new Date(wrote)}`);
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
