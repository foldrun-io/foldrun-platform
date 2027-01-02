import { withSchedulerFence } from "../../foldrun-core/src/flow-rename-state.ts";
import { recoverSchedulerChange } from "../../foldrun-core/src/deploy-journal.ts";
// Cron scheduler for flows with `trigger: schedule`.
//
// A single interval ticks every 30s, scans every tenant's flows, and starts
// any flow whose cron expression matched since its last fire. Last-fire
// times are the platform's cursor on each flow (flow-state.ts: a row per
// flow, or data/schedule.json without a database) so restarts don't replay
// history.
//
// Deliberately dependency-free: a 5-field cron parser is ~40 lines and this
// avoids pulling a scheduling library into the platform for one feature.

import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { maybeRunJanitor, warmWorkspace } from "./runtime-warm.ts";
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { normalizeZone } from "../../foldrun-core/src/clock.ts";
import { DOW_NAMES, cronCanFire, parseCron, type Cron } from "../../foldrun-core/src/cron.ts";
import { schedulerMoveFences } from "./project-move-fence.ts";
import { deletingOrganizations } from "./organization-deletion.ts";
import { finishOccurrence, pendingOccurrences, type Occurrence, loadScheduleState, saveScheduleState, type ScheduleState } from "./flow-state.ts";
import { listWorkspaces, listFlows, listTenants, debouncesKeyedDeliveries, KEYED_DEBOUNCE_PROBLEM, type FlowInfo } from "../../foldrun-core/src/store.ts";
import { reconcileAllRuns } from "../../foldrun-core/src/runner.ts";
import { inProcessClaimRefusal } from "./in-process-trust.ts";
import { enqueueFlowRun, liveClaimedRunsOrThrow, afterReconciled } from "./queue.ts";
import { databaseEnabled } from "./db.ts";
import { cache, cacheEnabled, releaseLease, takeLease } from "./cache.ts";
import { closeAllSocketTriggers, reconcileSocketTriggers, type WantedSocket } from "./socket-triggers.ts";
import { accountDir, flowHasLiveRun, parseFlow, readFlow, resolveOwner, workspaceDir } from "../../foldrun-core/src/store.ts";
import { readAgentsMdKeys } from "../../foldrun-core/src/agents-md.ts";
import { sweepFinishedRunPods, reapOrphanRunPods } from "./run-k8s.ts";
import { listRunSummaries, readRun } from "../../foldrun-core/src/store.ts";

/** Every run's state by id, read once per sweep: live, over, or unknown.
 *  Off the run index — but "over" is what lets a pod be deleted, so before
 *  answering it for a run the record itself is read: a stale row must never
 *  kill a live step. Only the runs a sweep asks about (those with pods) are
 *  read, once each. */
export function runStateById(): (runId: string) => "live" | "over" | "unknown" {
  const where = new Map<string, { tenant: string; workspace: string; state: "live" | "over" | "checked-over" }>();
  for (const tenant of listTenants()) {
    for (const ws of listWorkspaces(tenant)) {
      for (const r of listRunSummaries(tenant, ws.name)) {
        where.set(r.id, { tenant, workspace: ws.name, state: isLive(r) ? "live" : "over" });
      }
    }
  }
  return (id) => {
    const w = where.get(id);
    if (!w) return "unknown";
    if (w.state === "live") return "live";
    if (w.state === "over") {
      const run = readRun(w.tenant, w.workspace, id);
      if (!run) {
        where.delete(id);
        return "unknown";
      }
      w.state = isLive(run) ? "live" : "checked-over";
      if (w.state === "live") return "live";
    }
    return "over";
  };
}

const isLive = (r: { status: string; stopRequested?: boolean }) =>
  (r.status === "running" || r.status === "queued" || r.status === "awaiting-approval") && !r.stopRequested;
import { reapIdleSearchPods, fundSearchPods } from "./search-k8s.ts";
import { busyAccountSegments, segmentIndex, settleOwedPods } from "./account-pod.ts";
import { withHousekeeping } from "./housekeeping.ts";
import { reapIdleBrowserPods, fundBrowserPods } from "./browser-k8s.ts";
import { sweepBrowseJobPods, sweepOrphanBrowsePods } from "./browse-service.ts";
import { liveBrowseJobIds, sweepBrowseJobs } from "./browse-jobs.ts";
import { sweepMediaReads } from "./media-reads.ts";
import { withTask } from "../../foldrun-core/src/triggers.ts";
import { auditStartRefused, startError, startVerdict } from "./start-check.ts";
import { flowStartHooks, startHooksBusy, START_LIMITS, UnreadableHooks } from "../../foldrun-core/src/start-hooks.ts";
import type { TriggerWindow } from "../../foldrun-core/src/platform.ts";
import { admitTrigger, rollbackTrigger, dueDebounced, fireBurst, dropBurst, startDelivery, TriggerRefused, doorRevisionNow } from "./trigger-gate.ts";
import { selectorRevision } from "../../foldrun-core/src/delivery-revision.ts";
import { arrivalNow } from "../../foldrun-core/src/arrival.ts";
import { admitFlowRun } from "./flow-admission.ts";
import { failedOutcome, recordTriggerEvent, refusalCode, type TriggerOutcome } from "../../foldrun-core/src/trigger-log.ts";
import { adminState, pauseWindows } from "./admin.ts";
import { allowedOf, enforcedLimits, minScheduleMinutes } from "./plan-limits.ts";
import { sweepGatesAndSlas } from "./watchdog.ts";
import { rescanPass } from "./rescan.ts";
import { gradePass, setAfterGrades, setEachAccount } from "./grade-pass.ts";
import { improveWorkspace, settleAccount } from "./improve.ts";

// After a workspace is graded: settle its drafting proposals and open one for
// each grader whose failures are due (improve.ts).
setAfterGrades(async (tenant, workspace, graders, now) => {
  await improveWorkspace(tenant, workspace, graders, now);
});
// Every account, graders or not: drafts copied in before their job files are swept.
setEachAccount((tenant, now) => settleAccount(tenant, now));
import { maybeSampleStatus } from "./status.ts";
import crypto from "node:crypto";
import { fetchPublic } from "./ssrf.ts";
import { sweepWebhookDeliveries } from "./webhook-deliveries.ts";
import { sweepSnapshots } from "./snapshots.ts";
import { settingsEnv } from "./settings.ts";

// FOLDRUN_SCHEDULER_TICK_MS shortens it for an end-to-end test (FOL-686); never under 1 s.
const TICK_MS = Math.max(1_000, Number(process.env.FOLDRUN_SCHEDULER_TICK_MS) || 30_000);

// How often the same interval also closes out abandoned runs. Reconciliation
// used to happen only when the server booted, which assumed the only way to
// abandon a run was for the process to die. It isn't: a step can stop
// emitting — a container that never exits, a model call that never settles —
// while the server carries on serving pages, and nothing then closes the run.
// One was found five hours idle and still rendering as live.
//
// It reads every run file, so it does not belong on the 30s tick. A tenth of
// them is every five minutes, well inside the 30-minute idle window.
export const RECONCILE_EVERY = 10;
let ticksSinceReconcile = 0;
/** Set by the reconcile pass and consumed by the tick that ran it: the
 *  gate/SLA sweep rides the same cadence for the same reason. */
let sweepDue = false;

/** How far back a `once` flow's `at:` may lie at first sighting and still
 *  fire. A deploy of a flow whose moment passed last week is a stale file,
 *  not a request; a platform that was down for an hour is a missed fire. */
const ONCE_CATCHUP_MS = 6 * 3600_000;
const WATCH_DEFAULT_SECS = 15 * 60;
const WATCH_MAX_BYTES = 200_000;
/** The most a watched page may be, read, before its first WATCH_MAX_BYTES
 *  are kept: a large page is still watched, an endless one is not read. */
const WATCH_FETCH_MAX_BYTES = 8 * 1024 * 1024;

/** A watched page that could not be read, and why, in words for the flow's trigger log. */
export type Unreadable = { unreadable: string };

/** Watched pages that did not open, by flow: until when each is left alone, and whether its trigger log says so.
 *  In this process only: after a restart a page still down is read again and said once more. */
const unread = new Map<string, { url: string; tries: number; nextAt: number; said: boolean }>();

/** A page read before may be down for a moment: it is said from this many misses in a row. One never read, at once. */
const WATCH_MISSES_SAID = 3;

/**
 * `trigger: watch` — read the URL when it is due and say whether it changed.
 * Exported for the test; the tick calls it with a real fetch.
 */
export async function checkWatches(
  now: Date,
  state: ScheduleState,
  tenants: string[],
  read: (url: string) => Promise<string | null | Unreadable> = fetchText,
  source: FlowSource = scanSource,
): Promise<{ tenant: string; workspace: string; flow: FlowInfo; body: string; key?: string; prev?: { checkedAt: string; hash: string } }[]> {
  state.watches ??= {};
  const watches = state.watches;
  const todo: { tenant: string; workspace: string; flow: FlowInfo; key: string }[] = [];
  for (const tenant of tenants) {
    for (const workspace of source(tenant)) {
      for (const flow of workspace.flows) {
        if (flow.trigger !== "watch" || !flow.url || flow.steps.length === 0) continue;
        if (!/^https?:\/\//.test(flow.url)) continue;
        const key = `${tenant}/${workspace.workspace}/${flow.name}`;
        const every = (flow.every ?? WATCH_DEFAULT_SECS) * 1000;
        const prev = watches[key];
        if (prev && now.getTime() - new Date(prev.checkedAt).getTime() < every) continue;
        const missed = unread.get(key);
        if (missed?.url === flow.url && now.getTime() < missed.nextAt) continue;
        todo.push({ tenant, workspace: workspace.workspace, flow, key });
      }
    }
  }
  // Several at once: one at a time, a tick with thirty watches behind an
  // 8-second timeout each outran its own 30-second interval. Results keep
  // the order the watches were found in, whichever answers first.
  const results: ({ tenant: string; workspace: string; flow: FlowInfo; body: string; key?: string; prev?: { checkedAt: string; hash: string } } | null)[] = new Array(todo.length).fill(null);
  let next = 0;
  const lane = async () => {
    for (let i = next++; i < todo.length; i = next++) {
      const t = todo[i];
      const prev = watches[t.key];
      const body = await read(t.flow.url!);
      if (body === null || typeof body === "object") {
        // Unreachable this time; try again next interval, and tell the flow's log once.
        const before = unread.get(t.key);
        const same = before?.url === t.flow.url ? before : undefined;
        const every = t.flow.every ?? WATCH_DEFAULT_SECS;
        const missed = { url: t.flow.url!, tries: (same?.tries ?? 0) + 1, nextAt: now.getTime() + every * 1000, said: same?.said ?? false };
        unread.set(t.key, missed);
        if (!missed.said && (!prev || missed.tries >= WATCH_MISSES_SAID)) {
          missed.said = true;
          recordTriggerEvent(t.tenant, t.workspace, { t: now.toISOString(), flow: t.flow.name, trigger: "watch", outcome: "failed",
            detail: `url: ${t.flow.url!.split(/[?#]/)[0].slice(0, 200)} could not be read (${body?.unreadable ?? "no answer"}), so a change there starts nothing. It is tried again every ${every} seconds.` });
        }
        continue;
      }
      unread.delete(t.key);
      const hash = crypto.createHash("sha256").update(body).digest("hex");
      watches[t.key] = { checkedAt: now.toISOString(), hash };
      // First sighting records, never fires: "it exists" is not a change.
      if (prev && prev.hash !== hash) results[i] = { tenant: t.tenant, workspace: t.workspace, flow: t.flow, body, key: t.key, prev };
    }
  };
  await Promise.all(Array.from({ length: Math.min(WATCH_PARALLEL, todo.length) }, lane));
  return results.filter((r): r is NonNullable<typeof r> => r !== null);
}

/** Watch URLs read at once in a tick. */
const WATCH_PARALLEL = 8;

/**
 * How long after its minute a scheduled flow is let into the queue:
 * FOLDRUN_SCHEDULE_SPREAD_SEC (unset is 0, at once). The same offset for
 * the same flow every time — a hash, not a die roll — so an 8:00 desk is an
 * 8:00:23 desk every morning, and fifty desks that all say 8:00 arrive over
 * the minute instead of in one instant behind the same slots.
 */
export function scheduleSpreadMs(key: string, env = settingsEnv()): number {
  const spread = Number(env.FOLDRUN_SCHEDULE_SPREAD_SEC);
  if (!Number.isFinite(spread) || spread <= 0) return 0;
  const window = Math.round(spread * 1000);
  if (window <= 0) return 0; // under a millisecond: no spread, and never h % 0
  const h = crypto.createHash("sha256").update(key).digest().readUInt32BE(0);
  return h % window;
}

async function fetchText(url: string): Promise<string | Unreadable> {
  try {
    const res = await fetchPublic(url, { signal: AbortSignal.timeout(8000), headers: { "user-agent": "foldrun-watch" } }, { maxBytes: WATCH_FETCH_MAX_BYTES });
    if (!res.ok) return { unreadable: `the site answered ${res.status}` };
    const text = await res.text();
    return text.slice(0, WATCH_MAX_BYTES);
  } catch (err) {
    return { unreadable: (err as Error)?.name === "TimeoutError" ? "no answer within 8 seconds" : "the site could not be reached" };
  }
}

// ---- the catalogue ----
//
// What a tick reads. It used to walk the disk: every tenant, every
// workspace (with its description and run count), every flow file, every
// 30 seconds. On one box with six desks that is nothing; on a shared
// filesystem with thousands of accounts it is thousands of round trips a
// tick, and the tick outruns its own interval. So the flows live here, in
// the process that holds the lease: rebuilt in full on a slow rescan, and
// patched the moment a workspace changes — every write, deploy, push and
// delete goes through core, and core tells the platform (workspaceChanged),
// which marks the workspace dirty. Across pods the mark travels through
// Redis; in one process a set is enough. The rescan is the safety net for
// a path that forgot to say so: bounded staleness, never a lost schedule.
export interface WorkspaceFlows {
  workspace: string;
  flows: FlowInfo[];
}
export type FlowSource = (tenant: string) => WorkspaceFlows[];

const RESCAN_MS = Number(process.env.FOLDRUN_SCHEDULE_RESCAN_MS) || 5 * 60_000;
const DIRTY_KEY = "sched:dirty";
const catalogue = new Map<string, Map<string, FlowInfo[]>>();
let catalogueBuiltAt = 0;
const dirtyLocal = new Set<string>();

/** Read one workspace's flows off the disk. */
function readWorkspaceFlows(tenant: string, workspace: string): FlowInfo[] {
  return listFlows(tenant, workspace);
}

/** The disk, as a source — what the catalogue is built from, and what the
 *  tests and a local install read directly. */
export const scanSource: FlowSource = (tenant) =>
  listWorkspaces(tenant).map((w) => ({ workspace: w.name, flows: readWorkspaceFlows(tenant, w.name) }));

/** Mark a workspace as changed, from any process. Called through the
 *  platform hook; safe to call from a web pod with no scheduler in it. */
export function markScheduleDirty(tenant: string, workspace: string): void {
  const key = `${tenant}\t${workspace}`;
  dirtyLocal.add(key);
  const c = cache();
  if (c) void c.sadd(DIRTY_KEY, key).catch(() => {});
}

async function takeDirty(): Promise<string[]> {
  const keys = new Set(dirtyLocal);
  dirtyLocal.clear();
  const c = cache();
  if (c) {
    try {
      // Everything marked since the last tick, atomically: SPOP with a count
      // hands them over and removes them in one step.
      for (const k of await c.spop(DIRTY_KEY, 1000)) keys.add(k);
    } catch {
      // Redis away: the local set and the rescan still cover it
    }
  }
  return [...keys];
}

/** Bring the catalogue up to date: a full rebuild when it is stale or
 *  empty, otherwise only the workspaces marked dirty since the last tick.
 *  Returns the tenants to tick over. */
export async function refreshCatalogue(now: number, tenants: string[]): Promise<string[]> {
  // Once a day at most, behind any warm in progress: prune the shared runtime
  // layer of entries nobody has used or built for (runtime-warm.ts).
  try {
    maybeRunJanitor(now);
  } catch (err) {
    opsError("scheduler.runtime_janitor_failed", err, {}, "warn");
  }
  if (catalogue.size === 0 || now - catalogueBuiltAt >= RESCAN_MS) {
    catalogue.clear();
    for (const tenant of tenants) {
      const m = new Map<string, FlowInfo[]>();
      for (const w of scanSource(tenant)) m.set(w.workspace, w.flows);
      catalogue.set(tenant, m);
    }
    catalogueBuiltAt = now;
    // Whatever was marked is in the rebuild — but a rebuild does not build
    // runtimes, so a workspace marked in the same window must still be
    // warmed. Dropping them here lost every deploy that landed in a rescan
    // tick, and the first tick of a freshly rolled worker is always one.
    for (const key of await takeDirty()) {
      const [tenant, workspace] = key.split("\t");
      if (tenant && workspace) warmSafely(tenant, workspace);
    }
    return tenants;
  }
  for (const key of await takeDirty()) {
    const [tenant, workspace] = key.split("\t");
    if (!tenant || !workspace) continue;
    const m = catalogue.get(tenant) ?? new Map<string, FlowInfo[]>();
    catalogue.set(tenant, m);
    try {
      m.set(workspace, readWorkspaceFlows(tenant, workspace));
    } catch {
      m.delete(workspace); // gone, or unreadable — the rescan will say which
    }
    warmSafely(tenant, workspace);
  }
  return [...catalogue.keys()];
}

/**
 * A changed workspace may need an environment its steps have never had:
 * build it now, behind the tick, so the first scheduled step finds it ready
 * and a package that will not install is known at deploy time. Never throws,
 * never waits (runtime-warm.ts). Injectable for the test that proves both
 * paths through refreshCatalogue reach it.
 */
let warm: (tenant: string, workspace: string) => void = warmWorkspace;
export function setWarmForTest(fn: ((tenant: string, workspace: string) => void) | null): void {
  warm = fn ?? warmWorkspace;
}
function warmSafely(tenant: string, workspace: string): void {
  try {
    warm(tenant, workspace);
  } catch (err) {
    opsError("scheduler.runtime_warm_failed", err, { tenant, workspace }, "warn");
  }
}

/** The catalogue as a source: what the tick reads. */
const catalogueSource: FlowSource = (tenant) =>
  [...(catalogue.get(tenant) ?? new Map<string, FlowInfo[]>()).entries()].map(([workspace, flows]) => ({ workspace, flows }));

/** For a test that changed the disk and wants the next tick to see it. */
export function resetCatalogue(): void {
  catalogue.clear();
  catalogueBuiltAt = 0;
  dirtyLocal.clear();
}

// ---- cron ----
//
// The parser lives in core (cron.ts) so `foldrun check` and the deploy read a
// schedule with the same function this scheduler runs.

export { cronCanFire, parseCron, type Cron };

// Wall-clock fields for a date in a flow's timezone.
// One formatter per zone, kept.
//
// Constructing an Intl.DateTimeFormat is expensive — far more so than using
// one — and this function is called once per minute examined. The scheduler
// asks it for every flow on every tick, and the settings page walks forty
// days a minute at a time to preview the next fire: 57,600 formatters per
// flow, twice, which took tens of seconds and blocked the event loop long
// enough that a pooled database connection timed out underneath it. The
// formatter for a zone never changes, so there is nothing to invalidate.
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = FORMATTERS.get(timeZone);
  if (cached) return cached;
  const name = normalizeZone(timeZone)?.name ?? "UTC";
  let fmt = FORMATTERS.get(name);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: name,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hour12: false,
    });
    FORMATTERS.set(name, fmt);
  }
  return fmt;
}

function wall(date: Date, timeZone: string) {
  const fmt = formatterFor(timeZone);
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour) % 24,
    dom: Number(parts.day),
    month: Number(parts.month),
    dow: DOW_NAMES.indexOf(parts.weekday.toLowerCase().slice(0, 3)),
  };
}

/**
 * When a cron next fires after `from`, or null when it does not within
 * `maxDays`. Walks hours, not minutes: a day and hour that cannot match are
 * skipped in one step, and only a matching hour is examined a minute at a
 * time — a few thousand formatter reads for two months, not ninety thousand.
 */
export function nextFire(cron: Cron, from: Date, timeZone = "UTC", maxDays = 60): Date | null {
  // A day the calendar never has (the 30th of February) is answered from
  // the fields, not by walking the whole window to find nothing (30 Oct 2026).
  if (!cronCanFire(cron)) return null;
  const start = new Date(from);
  start.setUTCSeconds(0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + 1);
  const end = start.getTime() + maxDays * 24 * 60 * 60 * 1000;
  // The first (partial) hour from `start`, then whole hours from the top.
  let hourStart = new Date(start);
  while (hourStart.getTime() < end) {
    const hourEnd = new Date(hourStart);
    hourEnd.setUTCMinutes(60, 0, 0);
    // A fixed offset can put the local hour boundary at any UTC minute.
    // Probe both ends so even a one-minute slice of a matching hour is seen.
    let hourOk = false;
    const lastMinute = (hourEnd.getTime() - hourStart.getTime()) / 60_000 - 1;
    for (const offset of [0, 15, 30, 45, lastMinute]) {
      if (offset > lastMinute) continue;
      const at = new Date(hourStart.getTime() + offset * 60_000);
      const probe = wall(at, timeZone);
      if (cron.hour.has(probe.hour) && cron.month.has(probe.month) && domDowMatch(cron, probe.dom, probe.dow)) {
        hourOk = true;
        break;
      }
    }
    // A skipped hour's fire lands at the first instant after the gap, in an
    // hour the cron does not name; ask the probes that, too. The first,
    // partial hour is not aligned to the probes, so it is simply walked.
    if (!hourOk && cron.fixedTime) {
      hourOk = hourStart.getUTCMinutes() !== 0;
      for (const offset of [0, 15, 30, 45]) {
        const at = new Date(hourStart.getTime() + offset * 60_000);
        if (hourOk || at.getTime() >= hourEnd.getTime()) break;
        hourOk = skippedFire(cron, at, wall(at, timeZone), timeZone);
      }
    }
    if (hourOk) {
      for (let t = new Date(hourStart); t.getTime() < hourEnd.getTime(); t.setUTCMinutes(t.getUTCMinutes() + 1)) {
        if (cronMatches(cron, t, timeZone)) return new Date(t);
      }
    }
    hourStart = hourEnd;
  }
  return null;
}

/**
 * Does the cron fire at this instant?
 *
 * Daylight saving, as Vixie cron does it, for a job at a time of day
 * (neither minute nor hour a wildcard): a time the clocks skip fires once,
 * at the first instant after the gap — 02:30 on the Sunday Sydney springs
 * from 02:00 to 03:00 fires at 03:00 — and a time the clocks repeat fires
 * once, the first time. Matching wall clock alone did neither: the skipped
 * 02:30 never fired and the repeated one fired twice. A wildcard job
 * (every fifteen minutes, every hour) follows the clock as it is, which is
 * already right for it.
 */
export function cronMatches(cron: Cron, date: Date, timeZone = "UTC"): boolean {
  const t = wall(date, timeZone);
  if (cron.minute.has(t.minute) && cron.hour.has(t.hour) && cron.month.has(t.month) && domDowMatch(cron, t.dom, t.dow)) {
    return !(cron.fixedTime && repeatedWallTime(date, t, timeZone));
  }
  return cron.fixedTime && skippedFire(cron, date, t, timeZone);
}

type Wall = ReturnType<typeof wall>;

/** This wall-clock minute already happened earlier today: the clocks went
 *  back over it. Zones step by thirty minutes, an hour, or (rarely) two. */
function repeatedWallTime(date: Date, t: Wall, timeZone: string): boolean {
  for (const back of [30, 60, 120]) {
    const p = wall(new Date(date.getTime() - back * 60_000), timeZone);
    if (p.minute === t.minute && p.hour === t.hour && p.dom === t.dom && p.month === t.month) return true;
  }
  return false;
}

/** This instant is the first after the clocks skipped forward, and a time
 *  the cron names fell in the skipped stretch. Transitions happen on a
 *  quarter hour of UTC, so any other minute is answered without a lookup. */
function skippedFire(cron: Cron, date: Date, t: Wall, timeZone: string): boolean {
  if (date.getUTCMinutes() % 15 !== 0) return false;
  const p = wall(new Date(date.getTime() - 60_000), timeZone);
  // Minutes of the day, the previous minute's counted back from midnight
  // when the gap straddles it, so everything skipped lies on t's day.
  const prev = p.hour * 60 + p.minute - (p.dom !== t.dom ? 1440 : 0);
  const now = t.hour * 60 + t.minute;
  if (now - prev <= 1 || !cron.month.has(t.month) || !domDowMatch(cron, t.dom, t.dow)) return false;
  for (let m = Math.max(0, prev + 1); m < now; m++) {
    if (cron.hour.has(Math.floor(m / 60)) && cron.minute.has(m % 60)) return true;
  }
  return false;
}

// Standard cron: when both day fields are restricted, either may match.
function domDowMatch(cron: Cron, dom: number, dow: number): boolean {
  const domOk = cron.dom.has(dom);
  const dowOk = cron.dow.has(dow);
  if (cron.domRestricted && cron.dowRestricted) return domOk || dowOk;
  if (cron.domRestricted) return domOk;
  if (cron.dowRestricted) return dowOk;
  return true;
}

// The LAST minute in (after, now] this cron matched, or null. Bounded to 24h
// of catch-up so a long downtime doesn't fire hundreds of runs.
//
// The last rather than the first, and a time rather than a boolean, because
// `catchup:` needs to know HOW LATE the fire it is about to make is. A cron
// that matched four minutes ago is this tick running slightly behind; one
// that matched at 05:00 and is being noticed at 11:00 is a make-up run for
// an outage, and some flows would rather skip that than run it at lunchtime.
export function lastFireIn(cron: Cron, after: Date, now: Date, timeZone: string): Date | null {
  const start = Math.max(after.getTime(), now.getTime() - 24 * 60 * 60_000);
  let hit: Date | null = null;
  for (let t = Math.floor(start / 60_000) * 60_000 + 60_000; t <= now.getTime(); t += 60_000) {
    if (cronMatches(cron, new Date(t), timeZone)) hit = new Date(t);
  }
  return hit;
}

/** How late a fire may be and still count as "now" rather than a make-up
 *  run. Ten minutes: a tick that ran long behind a dozen slow watched URLs,
 *  a pod that rolled, a lease that failed over — none of those are an
 *  outage, and `catchup: none` is about the 07:00 report noticed at 11:00,
 *  not at 07:02. */
const ON_TIME_MS = 10 * 60_000;

/**
 * A window around the model credential's refresh in which scheduled runs
 * are not started. The box refreshes its Claude OAuth token every four hours
 * and Anthropic revokes the old one the moment the new one is minted, so a
 * step mid-turn at that minute gets a 401 (every 4-hourly refresh on
 * 2026-09-18..23 failed the step it landed on). A run that has not started
 * yet cannot be caught out, so the 08:00 desks start at 08:12 instead.
 *
 * Only `trigger: schedule` is held: a person, a webhook or a rerun asked for
 * a run now and gets it now. Configured by the host, not hard-coded, because
 * the refresh is the host's timer:
 *
 *   FOLDRUN_SCHEDULE_HOLD_CRON    when the refresh fires ("7 0,4,8,12,16,20 * * *")
 *   FOLDRUN_SCHEDULE_HOLD_TZ      its zone (default UTC)
 *   FOLDRUN_SCHEDULE_HOLD_BEFORE  minutes held before it (default 17)
 *   FOLDRUN_SCHEDULE_HOLD_AFTER   minutes held after it (default 5: the
 *                                 timer's 60s jitter and the ~60s the kubelet
 *                                 takes to deliver the new token)
 *
 * Returns when the hold ends, or null when `at` is outside every window.
 */
export function scheduleHold(at: Date, env: NodeJS.ProcessEnv = process.env): Date | null {
  const expr = env.FOLDRUN_SCHEDULE_HOLD_CRON?.trim();
  if (!expr) return null;
  const cron = parseCron(expr);
  if (!cron) return null;
  const minutes = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : d);
  const before = minutes(env.FOLDRUN_SCHEDULE_HOLD_BEFORE, 17) * 60_000;
  const after = minutes(env.FOLDRUN_SCHEDULE_HOLD_AFTER, 5) * 60_000;
  // The refresh this instant could belong to: the first one after
  // (at - after), which is either just behind `at` or still ahead of it.
  const refresh = nextFire(cron, new Date(at.getTime() - after - 60_000), env.FOLDRUN_SCHEDULE_HOLD_TZ || "UTC", 1);
  if (!refresh) return null;
  const from = refresh.getTime() - before;
  const until = refresh.getTime() + after;
  return at.getTime() >= from && at.getTime() < until ? new Date(until) : null;
}
const heldNoted = new Set<string>();

/** What an account's plan allows the scheduler (FOL-713 step 6), read
 *  once a tick per account with schedules: how many scheduled flows fire
 *  (null: no limit) and the shortest gap in minutes (null: none). */
export interface SchedulePlan {
  maxFlows: number | null;
  minMinutes: number | null;
}

/** The plan's figures for one account, or null when nothing limits it.
 *  Throws when the plan cannot be read: the tick then leaves that account's
 *  scheduled flows for the next one (Codex r1 #9). */
export async function schedulePlanOf(tenant: string): Promise<SchedulePlan | null> {
  const a = await enforcedLimits(tenant, { only: "schedule_min_minutes" });
  if (!a) return null;
  const max = allowedOf(a, "scheduled_flows");
  return { maxFlows: typeof max === "number" ? max : null, minMinutes: minScheduleMinutes(a) };
}

/** The scheduled flows of an account that its plan lets fire: the first
 *  `max` of its whole catalogue in project, then flow, order (not only
 *  those due now), as `workspace/flow`. Null: every one. */
export function scheduledAllowed(flows: WorkspaceFlows[], max: number | null): Set<string> | null {
  if (max === null) return null;
  const keys: [string, string][] = [];
  for (const { workspace, flows: fs } of flows) {
    for (const f of fs) if (f.trigger === "schedule" && f.schedule && f.steps.length > 0 && parseCron(f.schedule)) keys.push([workspace, f.name]);
  }
  // Project, then flow, each compared whole: "a" before "a-b" (Codex code r1 #13).
  const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  keys.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  return new Set(keys.slice(0, Math.max(0, max)).map(([w, f]) => `${w}/${f}`));
}

/** The latest fire in (after, now] that the plan's shortest gap lets
 *  through: the first fire of its window (plan-limits.ts firstInWindow),
 *  found in one pass, so a late tick picks the 10:00 fire over a held
 *  10:05 one rather than losing both (Codex r2 #5). `raw` says whether
 *  any fire fell in the span at all. */
export function lastEligibleFireIn(cron: Cron, after: Date, now: Date, timeZone: string, minMinutes: number): { fire: Date | null; raw: boolean } {
  const w = minMinutes * 60_000;
  const start = Math.max(after.getTime(), now.getTime() - 24 * 60 * 60_000);
  const first = Math.floor(start / 60_000) * 60_000 + 60_000;
  let windowSeen = -1;
  let fire: Date | null = null;
  let raw = false;
  // From the start of the first fire's window, so a fire before `after` in
  // the same window holds the ones after it.
  for (let t = Math.floor(first / w) * w; t <= now.getTime(); t += 60_000) {
    if (!cronMatches(cron, new Date(t), timeZone)) continue;
    const win = Math.floor(t / w);
    const firstOfWindow = win !== windowSeen;
    windowSeen = win;
    if (t < first) continue;
    raw = true;
    if (firstOfWindow) fire = new Date(t);
  }
  return { fire, raw };
}

/** When an account's flow past its plan's count was last said to be held,
 *  so the trigger log says it once an hour, not every minute. */
const heldTold = new Map<string, number>();
/** The same for a flow whose schedule is closer than its plan allows, once a day. */
const gapTold = new Map<string, number>();

export interface DueFlow {
  tenant: string;
  workspace: string;
  flow: FlowInfo;
  /** FOL-796: the schedule state's key, what it held before this fire
   *  consumed it (undefined: nothing), and the occurrence's own instant — so
   *  a start its run.before hooks were too busy to ask about can be put back
   *  and asked again on the next tick, for a while. */
  key?: string;
  prev?: string;
  fire?: string;
}

export function findDueFlows(
  now: Date,
  state: ScheduleState,
  tenants: string[],
  live?: ReadonlySet<string>,
  source: FlowSource = scanSource,
  /** Was this fire inside a pause its people set (admin.ts pauseWindows)?
   *  Such a fire is consumed and logged as halted — never made up after a
   *  resume, never called missed. */
  paused: (tenant: string, workspace: string, at: number) => boolean = () => false,
  /** Count this pass toward the install-wide reconcile. False for one
   *  account's pass (tick's `tenant`), which must not drive install work. */
  reconcile = true,
  /** May the reconcile resume runs (in-process trust allows code here)? The
   *  chores keep their cadence either way (Codex r3). */
  mayResume = true,
  /** Each account's plan (FOL-713 step 6): undefined or null, no limit;
   *  "unreadable", its scheduled flows wait for the next tick unconsumed. */
  plans: (tenant: string) => SchedulePlan | "unreadable" | null | undefined = () => null,
): DueFlow[] {
  const due: DueFlow[] = [];
  for (const tenant of tenants) {
    const plan = plans(tenant);
    const sourced = source(tenant);
    const allowed = plan && plan !== "unreadable" ? scheduledAllowed(sourced, plan.maxFlows) : null;
    for (const { workspace: wsName, flows } of sourced) {
      const workspace = { name: wsName };
      for (const flow of flows) {
        // trigger: once — a single instant. Fires on the first tick at or
        // after it, and the record of having fired is what stops a second.
        if (flow.trigger === "once") {
          if (!flow.at || flow.steps.length === 0) continue;
          const key = `${tenant}/${workspace.name}/${flow.name}@${flow.at}`;
          if (state.lastFired[key]) continue;
          const at = new Date(flow.at).getTime();
          if (now.getTime() < at) continue;
          state.lastFired[key] = now.toISOString();
          if (now.getTime() - at > ONCE_CATCHUP_MS) {
            opsLog("info", "scheduler.once_too_late", { tenant, workspace: workspace.name, flow: flow.name, outcome: "recorded" });
            continue;
          }
          if (paused(tenant, workspace.name, at)) {
            const detail = `its moment (${flow.at}) fell while the ${workspace.name} project or its organization was paused, so it is not run`;
            opsLog("info", "scheduler.not_fired", { tenant, workspace: workspace.name, flow: flow.name, reason: "paused" });
            recordTriggerEvent(tenant, workspace.name, { t: now.toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "halted", detail });
            continue;
          }
          due.push({ tenant, workspace: workspace.name, flow, key, fire: new Date(at).toISOString() });
          continue;
        }
        if (flow.trigger !== "schedule" || !flow.schedule || flow.steps.length === 0) continue;
        const cron = parseCron(flow.schedule);
        if (!cron) continue;
        // The account's plan could not be read this tick: nothing consumed,
        // the next tick that reads it fires what fell due (Codex r1 #9).
        if (plan === "unreadable") continue;
        const key = `${tenant}/${workspace.name}/${flow.name}`;
        const last = state.lastFired[key];
        // First sighting: record now, don't backfire.
        if (!last) {
          state.lastFired[key] = now.toISOString();
          continue;
        }
        const tz = flow.timezone ?? "UTC";
        const minMinutes = plan ? plan.minMinutes : null;
        const eligible = minMinutes ? lastEligibleFireIn(cron, new Date(last), now, tz, minMinutes) : null;
        const fired = eligible ? eligible.fire : lastFireIn(cron, new Date(last), now, tz);
        // Past the plan's count (an account that moved down): consumed, said
        // once an hour, never made up (FOL-713 step 6).
        if (allowed && !allowed.has(`${workspace.name}/${flow.name}`)) {
          if (fired || eligible?.raw) {
            state.lastFired[key] = now.toISOString();
            const told = heldTold.get(key) ?? 0;
            if (now.getTime() - told >= 60 * 60_000) {
              heldTold.set(key, now.getTime());
              opsLog("info", "scheduler.not_fired", { tenant, workspace: workspace.name, flow: flow.name, reason: "plan_limit" });
              recordTriggerEvent(tenant, workspace.name, { t: now.toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "halted", detail: `the organization's plan fires ${allowed.size} scheduled flows, and this one is past them (in project, then flow, order) — it runs again when the plan allows more, or another schedule is removed` });
            }
          }
          continue;
        }
        // Fires the plan's shortest gap holds back are consumed, never made
        // up late (Codex r1 #8).
        if (!fired && eligible?.raw) {
          state.lastFired[key] = now.toISOString();
          // Said once a day: its person sees why it runs less often.
          if (now.getTime() - (gapTold.get(key) ?? 0) >= 24 * 60 * 60_000) {
            gapTold.set(key, now.getTime());
            opsLog("info", "scheduler.not_fired", { tenant, workspace: workspace.name, flow: flow.name, reason: "plan_schedule_gap" });
            recordTriggerEvent(tenant, workspace.name, { t: now.toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "halted", detail: `its schedule (${flow.schedule}) is closer together than the organization's ${minMinutes} minutes between scheduled runs, so only the first fire of each ${minMinutes} minutes runs — to start work the moment something happens, use trigger: storage or webhook` });
          }
          continue;
        }
        if (fired) {
          // Held around the credential refresh: the tick is NOT consumed, so
          // the first tick after the window finds the same fire and starts it.
          const hold = scheduleHold(now);
          if (hold) {
            const note = `${key}@${fired.toISOString()}`;
            if (!heldNoted.has(note)) {
              heldNoted.add(note);
              opsLog("info", "scheduler.held", { tenant, workspace: workspace.name, flow: flow.name, reason: "credential_refresh" });
            }
            continue;
          }
          if (paused(tenant, workspace.name, fired.getTime())) {
            const detail = `its ${fired.toISOString()} fire fell while the ${workspace.name} project or its organization was paused, so it is not run`;
            opsLog("info", "scheduler.not_fired", { tenant, workspace: workspace.name, flow: flow.name, reason: "paused" });
            recordTriggerEvent(tenant, workspace.name, { t: now.toISOString(), flow: flow.name, trigger: flow.trigger, outcome: "halted", detail });
            state.lastFired[key] = now.toISOString();
            continue;
          }
          // A fire that fell inside a hold is due from the end of that hold,
          // not from its cron minute, or catchup: none would drop it.
          const dueFrom = Math.max(fired.getTime(), scheduleHold(fired)?.getTime() ?? 0);
          // catchup: none — a fire the platform slept through is dropped
          // rather than made up. The tick is consumed either way: the flow
          // waits for its next real occurrence.
          if (flow.catchup === "none" && now.getTime() - dueFrom > ON_TIME_MS) {
            const detail = `catchup: none — its ${fired.toISOString()} fire was missed while nothing was running, so it waits for the next`;
            opsLog("info", "scheduler.not_fired", { tenant, workspace: workspace.name, flow: flow.name, reason: "catchup_none" });
            recordTriggerEvent(tenant, workspace.name, {
              t: now.toISOString(),
              flow: flow.name,
              trigger: flow.trigger,
              outcome: "missed",
              detail,
            });
            state.lastFired[key] = now.toISOString();
            continue;
          }
          // overlap: skip — a cron refiring while yesterday's run is still
          // going almost never means "run two". The tick is consumed either
          // way: when the long run finally ends, the flow waits for its next
          // scheduled time rather than firing a stale make-up run.
          if (flow.overlap === "skip" && flowHasLiveRun(tenant, workspace.name, flow.name)) {
            const detail = "overlap: skip — a run of this flow is still live, so this occurrence was consumed";
            opsLog("info", "scheduler.not_fired", { tenant, workspace: workspace.name, flow: flow.name, reason: "overlap_skip" });
            recordTriggerEvent(tenant, workspace.name, {
              t: now.toISOString(),
              flow: flow.name,
              trigger: flow.trigger,
              outcome: "overlap-skipped",
              detail,
            });
            state.lastFired[key] = now.toISOString();
            continue;
          }
          due.push({ tenant, workspace: workspace.name, flow, key, prev: last, fire: fired.toISOString() });
          state.lastFired[key] = now.toISOString();
        }
      }
    }
  }
  if (reconcile && ++ticksSinceReconcile >= RECONCILE_EVERY) {
    ticksSinceReconcile = 0;
    // The chores ride this cadence too — from tick(), under their own lease.
    sweepDue = true;
    try {
      if (mayResume) for (const closed of reconcileAllRuns(now.getTime(), live, afterReconciled)) {
        opsLog("info", "reconcile.closed_abandoned_run", { tenant: closed.tenant, workspace: closed.workspace, runId: closed.runId, count: closed.interrupted.length });
      }
    } catch (err) {
      // A run that cannot be reconciled must not stop flows from firing.
      opsError("scheduler.reconcile_failed", err);
    }
  }

  return due;
}

// One scheduler per data directory, however many processes share it. The
// lease is a file naming its holder; a holder renews by rewriting it, and
// anyone finding it stale (no renewal for three tick intervals) takes over.
// The take-over race is a read-then-write and deliberately so: the worst
// case is two processes firing one tick together, once, during a handover —
// a bounded duplicate, not a corruption — and a lock that could deadlock a
// fleet to prevent it would be the worse trade.
const LEASE_STALE_MS = 90_000;
const OWNER = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

function leaseFile() {
  return path.join(dataRoot(), ".scheduler-lease");
}

function holdsLease(now: number): boolean {
  const file = leaseFile();
  let since: number | undefined;
  try {
    const current = JSON.parse(fs.readFileSync(file, "utf8")) as {
      owner: string;
      renewedAt: number;
      since?: number;
    };
    if (current.owner !== OWNER && now - current.renewedAt < LEASE_STALE_MS) return false;
    if (current.owner === OWNER && typeof current.since === "number") since = current.since;
  } catch {
    // no lease yet, or unreadable — claimable
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${OWNER}`;
  // `since`: when this owner took it — later for every new owner, so what an
  // owner writes can be ordered after its predecessor's (FOL-686).
  fs.writeFileSync(tmp, JSON.stringify({ owner: OWNER, renewedAt: now, since: since ?? now }));
  fs.renameSync(tmp, file);
  return true;
}

/** Without Redis: when this process's hold on the scheduler's file lease
 *  runs out, or null if it does not hold it. Read only, no renewal — what a
 *  held trigger connection's lease is on a single-node install, so a
 *  scheduler that stalled past the lease and was replaced lets go of its
 *  connections, at the lease's own end (FOL-686). */
export function schedulerFileLeaseUntil(now = Date.now()): number | null {
  try {
    const current = JSON.parse(fs.readFileSync(leaseFile(), "utf8")) as { owner: string; renewedAt: number };
    const until = current.renewedAt + LEASE_STALE_MS;
    return current.owner === OWNER && now < until ? until : null;
  } catch {
    return null;
  }
}

/** Without Redis: when this process took the scheduler's file lease, while
 *  it still holds it, else null. Each new owner's is later than the last's:
 *  a write stamped with it is ordered after its predecessor's (FOL-686). */
export function schedulerFileLeaseEpoch(now = Date.now()): number | null {
  try {
    const current = JSON.parse(fs.readFileSync(leaseFile(), "utf8")) as { owner: string; renewedAt: number; since?: number };
    return current.owner === OWNER && now < current.renewedAt + LEASE_STALE_MS ? (current.since ?? current.renewedAt) : null;
  } catch {
    return null;
  }
}

/** Redis when the install has one — `SET NX PX` has no read-then-write
 *  window, so two pods can never both think they hold it; the file
 *  otherwise. Same shape as the worker's. */
async function holdsSchedulerLease(now: number): Promise<boolean> {
  if (cacheEnabled()) return (await takeLease("scheduler", OWNER, LEASE_STALE_MS)).held;
  return holdsLease(now);
}

/** Hand it back on a clean shutdown so the next pod ticks at once. */
export async function releaseSchedulerLease(): Promise<void> {
  if (cacheEnabled()) await releaseLease("scheduler", OWNER);
}

let sweepingWebhooks = false;
let sweepingContainers = false;
/** One reconcile of the held trigger connections at a time (FOL-686). */
let reconcilingSockets = false;

/** Every flow in the catalogue that asks for a held connection. */
export function wantedSockets(tenants: string[], source: FlowSource = catalogueSource): WantedSocket[] {
  const out: WantedSocket[] = [];
  for (const tenant of tenants) {
    for (const w of source(tenant)) {
      for (const flow of w.flows) if (flow.trigger === "websocket" && flow.socket && flow.steps.length > 0) out.push({ tenant, workspace: w.workspace, flow });
    }
  }
  return out;
}
/** The daily security rescan (rescan.ts): a pass every ten minutes at most,
 *  off the tick's path, one at a time. */
let rescanning = false;
let lastRescanPass = 0;
const RESCAN_PASS_EVERY_MS = 10 * 60_000;
/** The grade pass (grade-pass.ts): graders holding a sample of finished
 *  runs to their checks, every five minutes at most, one pass at a time. */
let grading = false;
let lastGradePass = 0;
const GRADE_PASS_EVERY_MS = 5 * 60_000;

/**
 * One scheduler pass. With `opts.tenant`, that account's alone (30 Oct
 * 2026): POST /v1/schedule ("Run scheduler now") is an account admin's
 * button, and it ran the install's whole pass — every account's due flows,
 * every watch URL, the debounced bursts, the reconcile and the chores — on
 * each press. Now a scoped pass fires that account's due cron, `once:` and
 * watch flows and nothing else; the catalogue is still refreshed for every
 * account, so a scoped pass never leaves the next full tick a partial one.
 */
/** In/Out S3: the most one tick spends in debounced bursts' run.before hooks; the rest wait for the next tick, so slow hooks never hold up schedules (Codex S3 r2). */
const BURST_HOOK_BUDGET_MS = 10_000;

/** FOL-796: the most one tick spends in the run.before hooks of its schedules'
 *  and watches' starts; past it the rest are busy (asked again next tick),
 *  so slow hooks never hold up the minute's other flows. */
let AUTO_HOOK_BUDGET_MS = 10_000;

/** Tests: the tick's budget for automatic starts' hooks (0: every one is busy), or back to 10 s. */
export function setAutoHookBudgetForTests(ms: number | null): void {
  AUTO_HOOK_BUDGET_MS = ms ?? 10_000;
}

/** Tests: how a watched page is read (null: the real fetch). */
let watchReadForTests: ((url: string) => Promise<string | null | Unreadable>) | null = null;
export function setWatchReadForTests(read: ((url: string) => Promise<string | null | Unreadable>) | null): void {
  watchReadForTests = read;
}

/** FOL-796: how long an occurrence (a schedule's fire, a watched page's
 *  change) whose run.before hooks were too busy to be asked is asked again,
 *  a tick at a time; past it, it is written down as not started. Under
 *  ON_TIME_MS, so a `catchup: none` flow's retry is never called missed. */
export const START_BUSY_RETRY_MS = 5 * 60_000;

/** When each schedule's or watch's start was first found busy (FOL-796),
 *  by its state key, and for a watch the reading it was busy for: retries
 *  are bounded by START_BUSY_RETRY_MS from then (a schedule's also from its
 *  fire; a page that changed again starts afresh), and a start asked again
 *  is not written down as admitted twice.
 *  Kept in this process only, on purpose: when the scheduler's lease moves
 *  to another copy mid-retry (a rollout, a failover), the new holder starts
 *  without it. A schedule's window still runs from its fire there; a watch's
 *  starts again from the new holder's first busy answer (at most five more
 *  minutes), the retried start is written as started a second time in the
 *  flow's history, and a fire first found again past its window, with room,
 *  is made rather than given up. Bounded, and rare; persisting it would be
 *  new flow_state columns (Codex review, judged not worth it). */
const startBusySince = new Map<string, { since: number; hash?: string }>();

/** FOL-796: an automatic start's flow as deployed now, read once for both
 *  the steps it runs and the run.before hooks asked about it — never the
 *  catalogue's copy a deploy may have moved past: a hook added since is
 *  asked, and a step removed since (with the hook that guarded it) is not
 *  run (Codex). Null: the deployed flow no longer fires this way (another
 *  trigger, schedule, moment or address, or no steps), so this occurrence is
 *  not its own. A flow no longer on disk keeps the copy (it is about to go
 *  from the catalogue); one that cannot be read keeps the copy with unknown
 *  hooks, so its start is refused (fail-closed, as a flow whose frontmatter
 *  does not parse). */
function deployedStart(tenant: string, workspace: string, listed: FlowInfo): { flow: FlowInfo; hooks: unknown } | null {
  let flow: FlowInfo;
  try {
    flow = deployedFlow(tenant, workspace, listed.name, listed.file) ?? listed;
  } catch (err) {
    return { flow: listed, hooks: new UnreadableHooks(`the flow could not be read just now (${err instanceof Error ? err.message : String(err)}), so its run.before hooks are unknown`) };
  }
  const same =
    flow.trigger === listed.trigger &&
    flow.steps.length > 0 &&
    (flow.trigger === "schedule" ? flow.schedule === listed.schedule && (flow.timezone ?? null) === (listed.timezone ?? null)
      : flow.trigger === "once" ? flow.at === listed.at
      : flow.trigger === "watch" ? flow.url === listed.url
      : true);
  if (!same) return null;
  try {
    return { flow, hooks: flowStartHooks(flow) };
  } catch (err) {
    return { flow, hooks: new UnreadableHooks(`the flow's run.before hooks could not be read (${err instanceof Error ? err.message : String(err)})`) };
  }
}

/** An occurrence given up on after START_BUSY_RETRY_MS of busy hooks: in its
 *  trigger history (as rollbackTrigger writes a refused start) and the
 *  account's audit history. */
async function busyGivenUp(tenant: string, workspace: string, flow: FlowInfo, door: "schedule" | "watch", window?: TriggerWindow): Promise<void> {
  const reason = `its run.before hooks were too busy to be asked for ${START_BUSY_RETRY_MS / 60_000} minutes, so this ${door === "schedule" ? "fire" : "change"} was not started`;
  await rollbackTrigger(tenant, workspace, flow, { reason, code: "start_hooks_busy", ...(window ? { window } : {}) });
  await auditStartRefused({ tenant, workspace, door, target: { kind: "flow", name: flow.name } }, { allow: false, hook: "(busy)", reason, failed: true });
}

/** How long a held burst whose webhook.before hooks cannot be read waits past its due time before it is refused. */
const UNREADABLE_DOOR_WAIT_MS = 10 * 60_000;

/** What a webhook burst's run depends on: a changed one is a different deploy. */
const flowRevision = (f: FlowInfo) =>
  JSON.stringify({ trigger: f.trigger, hooks: f.hooks ?? null, steps: f.steps, overlap: f.overlap ?? null, model: f.model ?? null, effort: f.effort ?? null, debounce: f.debounce ?? null, idempotency: f.idempotency ?? null });

/** The flow as deployed on disk. Undefined only when its folder is confirmed
 *  there and the flow is not in it; a folder that cannot be read throws, so
 *  the burst waits instead of being dropped as undeployed (Codex S3 r9).
 *  `file`, the catalogue's file for it, is read first: readFlow parses the
 *  project's flows until one has the name, and a tick of N due flows in one
 *  project read N² files (Codex). A file gone or since renamed falls back to
 *  that walk. */
function deployedFlow(tenant: string, workspace: string, name: string, file?: string): FlowInfo | undefined {
  const dir = path.join(workspaceDir(tenant, workspace), "flows");
  try {
    fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // the project is gone
    throw err; // EACCES, EIO…: not an answer
  }
  if (file && file.endsWith(".md") && path.basename(file) === file) {
    let raw: string | null = null;
    try {
      raw = fs.readFileSync(path.join(dir, file), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // not an answer: the caller waits
    }
    const flow = raw === null ? null : parseFlow(file, raw);
    if (flow && flow.name === name) {
      // The owner down the cascade, as readFlow fills it.
      return flow.owner ? flow : { ...flow, ...resolveOwner(undefined, readAgentsMdKeys(workspaceDir(tenant, workspace)).owner, readAgentsMdKeys(accountDir(tenant)).owner) };
    }
  }
  // Any error here (a file a deploy removed mid-read) throws: the burst waits.
  return readFlow(tenant, workspace, name) ?? undefined;
}

let seenFlowChange = "";

async function occurrenceExpired(occurrence: Occurrence, now: Date): Promise<boolean> {
  const { tenant, workspace, flow } = occurrence.item;
  const legacyAt = occurrence.kind === "schedule" ? occurrence.item.fire : occurrence.item.prev?.checkedAt;
  const since = occurrence.createdAt ?? Date.parse(legacyAt ?? "");
  if (now.getTime() - since < START_BUSY_RETRY_MS) return false;
  const reason = "The scheduler could not dispatch this occurrence within its retry window.";
  const finished = await finishOccurrence(occurrence, {
    workspace, id: occurrence.id, what: flow.name, outcome: "failed", missed: true,
    startedAt: occurrence.kind === "schedule" && occurrence.item.fire
      ? occurrence.item.fire : new Date(Number.isFinite(since) ? since : now.getTime()).toISOString(),
    headline: reason,
  });
  if (finished) opsLog("error", "scheduler.occurrence_expired", { tenant, workspace, flow: flow.name, kind: occurrence.kind });
  return true;
}

export async function tick(now = new Date(), opts: { tenant?: string } = {}): Promise<DueFlow[]> {
  return withSchedulerFence(async () => {
    const generation = await recoverSchedulerChange();
    if (generation !== seenFlowChange) {
      resetCatalogue();
      seenFlowChange = generation;
    }
    return tickUnderFence(now, opts);
  });
}

async function tickUnderFence(now = new Date(), opts: { tenant?: string } = {}): Promise<DueFlow[]> {
  if (!(await holdsSchedulerLease(now.getTime()))) {
    // trigger: websocket (FOL-686): the connections go with the scheduler.
    // A pod that lost it lets them go, and their leases, for the new holder.
    if (started) void closeAllSocketTriggers("this copy of the platform is not the scheduler any more").catch((err) => opsError("scheduler.socket_close_failed", err));
    return [];
  }
  const scoped = opts.tenant !== undefined;
  const state = await loadScheduleState();
  const before = structuredClone(state);
  // The tenant list is a directory read; the flows come from the catalogue,
  // rebuilt in full every RESCAN_MS and patched per dirty workspace between.
  const deleting = await deletingOrganizations();
  const allTenants = (await refreshCatalogue(now.getTime(), listTenants().filter(t => !deleting.has(t)))).filter(t => !deleting.has(t));
  // The same gate controls run discovery, sockets and watch network reads.
  const moveFences = await schedulerMoveFences();
  const available: FlowSource = (tenant) => catalogueSource(tenant).filter(({ workspace }) => !moveFences.has(tenant + "/" + workspace));
  // trigger: websocket (FOL-686): the held connections follow the catalogue
  // — opened, replaced when a flow or a secret changed, closed when a flow
  // went — off the tick's path, one pass at a time. Only from the running
  // loop: a test calling tick() opens nothing.
  if (!scoped && started && !reconcilingSockets) {
    reconcilingSockets = true;
    void reconcileSocketTriggers(wantedSockets(allTenants, available))
      .catch((err) => opsError("scheduler.socket_reconcile_failed", err))
      .finally(() => { reconcilingSockets = false; });
  }
  const tenants = scoped ? allTenants.filter((t) => t === opts.tenant) : allTenants;
  // Runs other worker pods are driving, so the reconcile inside leaves them
  // alone. Asked only when there is a database to ask — on the file queue
  // this process is the only driver, and the call stays synchronous.
  // A read that failed skips this tick rather than reading as "nothing is
  // live": the reconcile below would close runs other workers are driving.
  // A worker now rides out a database outage instead of being restarted, so
  // this tick runs all through one (Codex review, 11 Dec 2026).
  let live: Set<string> | undefined;
  if (databaseEnabled()) {
    try {
      live = await liveClaimedRunsOrThrow();
    } catch (err) {
      opsError("scheduler.live_claims_unreadable", err, {}, "warn");
      return [];
    }
  }
  if (!scoped) sweepDue = false;
  // Each account's pause windows, read once a tick: findDueFlows is
  // synchronous, and a fire inside a pause is not one to make up.
  const pauses = new Map<string, Awaited<ReturnType<typeof adminState>>>();
  for (const t of tenants) pauses.set(t, await adminState(t).catch(() => ({})));
  // Reconciling may resume a run (driveRun): in-process, only while the trust
  // rule allows code here (in-process-trust.ts; Codex r2). Fires still queue:
  // the worker's claim gate holds them.
  const mayResume = scoped ? false : !(await inProcessClaimRefusal());
  // Each account's plan, read once a tick and only for an account with a
  // schedule; one that cannot be read waits alone (FOL-713 step 6).
  const plans = new Map<string, SchedulePlan | "unreadable" | null>();
  for (const t of tenants) {
    if (!available(t).some((w) => w.flows.some((f) => f.trigger === "schedule"))) continue;
    plans.set(t, await schedulePlanOf(t).catch((err) => {
      opsError("scheduler.plan_unreadable", err, { tenant: t }, "warn");
      return "unreadable" as const;
    }));
  }
  const due = findDueFlows(now, state, tenants, live, available, (t, ws, at) =>
    pauseWindows(pauses.get(t) ?? {}, ws).some((w) => at >= w.from && (w.to === null || at <= w.to)),
    !scoped,
    mayResume,
    (t) => plans.get(t),
  );
  const requestFor = (key: string | undefined, at: string | undefined) =>
    "sched." + crypto.createHash("sha256").update(JSON.stringify([key, at])).digest("hex").slice(0, 32);
  const scheduled: Occurrence[] = due.map(item => ({ kind: "schedule", createdAt: now.getTime(), item, id: requestFor(item.key, item.fire) }));
  const fenced = await saveScheduleState(before, state, scheduled);
  // FOL-796: what this tick has spent in its schedules' and watches'
  // run.before hooks (bounded: past it the rest are busy, asked next tick).
  let autoHookMs = 0;
  const autoBudget = { mayRun: () => autoHookMs + START_LIMITS.budgetMs <= AUTO_HOOK_BUDGET_MS, spent: (ms: number) => { autoHookMs += ms; } };
  // Fires whose hooks were busy: put back below, so the next tick finds them due again.
  const busyFires: DueFlow[] = [];
  const putBackFires: Occurrence[] = [];
  for (const occurrence of await pendingOccurrences(opts.tenant)) {
    if (occurrence.kind !== "schedule") continue;
    const d = occurrence.item;
    if (deleting.has(d.tenant) || moveFences.has(d.tenant + "/" + d.workspace) || (d.key && fenced.has(d.key))) continue;
    let handled = true;
    try {
      // One read of the flow as deployed: its steps and its hooks (Codex).
      if (await occurrenceExpired(occurrence, now)) { handled = false; continue; }
      const deployed = deployedStart(d.tenant, d.workspace, d.flow);
      if (!deployed) {
        if (d.key) startBusySince.delete(d.key);
        opsLog("info", "scheduler.due_not_started", { tenant: d.tenant, workspace: d.workspace, flow: d.flow.name, reason: "redeployed" });
        continue;
      }
      const flow = deployed.flow;
      // A fire put back for busy hooks and found again past its window is
      // given up before it is admitted: a later tick with room never makes
      // it late (Codex). Timed as the busy answer below times it.
      const busySince = d.key ? startBusySince.get(d.key) : undefined;
      if (busySince && d.key && d.fire && now.getTime() - Math.min(Date.parse(d.fire), busySince.since) >= START_BUSY_RETRY_MS) {
        startBusySince.delete(d.key);
        await busyGivenUp(d.tenant, d.workspace, flow, "schedule");
        continue;
      }
      const gate = await admitTrigger(d.tenant, d.workspace, flow, { occurrenceId: occurrence.id, tag: "schedule", startsThroughGate: true, ...(d.key && startBusySince.has(d.key) ? { again: true } : {}) });
      if (!gate.admit) {
        if (d.key) startBusySince.delete(d.key);
        opsLog("info", "scheduler.due_not_started", { tenant: d.tenant, workspace: d.workspace, flow: flow.name, reason: gate.reason });
        continue;
      }
      // Spread over FOLDRUN_SCHEDULE_SPREAD_SEC, the same offset each time.
      const spread = scheduleSpreadMs(`${d.tenant}/${d.workspace}/${flow.name}`);
      // Through the queue, not straight to driveRun — the scheduler shares a
      // process with the worker, and firing five flows at one minute past
      // midnight should respect the same concurrency cap as everything else.
      const make = (id?: string) =>
        enqueueFlowRun(d.tenant, d.workspace, flow.steps, flow.name, flow.model, [], null, {
          effortOverride: flow.effort,
          ...(spread ? { notBefore: new Date(now.getTime() + spread).toISOString() } : {}),
          id, request: occurrence.id,
          // FOL-796: a new run, so its run.before hooks are asked (door schedule).
          start: { door: "schedule", target: { kind: "flow", name: flow.name }, targetHooks: deployed.hooks, task: "" },
          startBudget: autoBudget,
        });
      try {
        // A throttled flow: its window starts with its run (FOL-729).
        const delivery = await startDelivery(d.tenant, d.workspace, flow, occurrence.id, make);
        if ("pending" in delivery) { handled = false; continue; }
        if (d.key) startBusySince.delete(d.key);
      } catch (err) {
        if (err instanceof TriggerRefused) {
          if (d.key) startBusySince.delete(d.key);
          continue; // throttled at the start: written down, nothing made
        }
        const window = gate.admit && gate.window ? { window: gate.window } : {};
        // Busy hooks: the fire is put back (below) and asked again next tick,
        // for START_BUSY_RETRY_MS from its own instant (or from the first busy
        // answer, if earlier: a later fire of the same schedule does not
        // start the clock again); then written down.
        if (startHooksBusy(err) && d.key && d.fire) {
          const since = Math.min(Date.parse(d.fire), startBusySince.get(d.key)?.since ?? Infinity);
          if (now.getTime() - since < START_BUSY_RETRY_MS) {
            if (!startBusySince.has(d.key)) startBusySince.set(d.key, { since: now.getTime() });
            await rollbackTrigger(d.tenant, d.workspace, flow, { ...window, record: false });
            handled = false;
            putBackFires.push(occurrence);
            busyFires.push(d);
            opsLog("info", "scheduler.start_hooks_busy", { tenant: d.tenant, workspace: d.workspace, flow: flow.name, kind: "schedule" });
          } else {
            startBusySince.delete(d.key);
            await busyGivenUp(d.tenant, d.workspace, flow, "schedule", gate.admit ? gate.window : undefined);
          }
          continue;
        }
        if (d.key) startBusySince.delete(d.key);
        await rollbackTrigger(d.tenant, d.workspace, flow, { reason: err instanceof Error ? err.message : String(err), code: refusalCode(err), ...window });
        if (refusalCode(err) === "start_refused") continue;
        throw err;
      }
      opsLog("info", "scheduler.queued", { tenant: d.tenant, workspace: d.workspace, flow: flow.name, kind: "schedule", secs: spread ? Math.round(spread / 1000) : 0 });
    } catch (err) {
      handled = false;
      opsError("scheduler.queue_failed", err, { tenant: d.tenant, workspace: d.workspace, flow: d.flow.name });
    } finally {
      if (handled) await finishOccurrence(occurrence);
    }
  }
  // FOL-796: busy fires put back as they were, and written now, so the next
  // tick finds them due again (a `once:` fire is unmarked) — each only while
  // the schedule still holds what this tick wrote: a tick that outlived its
  // lease never puts a newer holder's fire back (Codex).
  if (busyFires.length) {
    const latest = await loadScheduleState();
    const after = structuredClone(latest);
    for (const d of busyFires) {
      const key = d.key!;
      if (latest.lastFired[key] === state.lastFired[key]) {
        if (d.prev === undefined) delete after.lastFired[key];
        else after.lastFired[key] = d.prev;
      }
      // This tick's copy, and what it started from, follow what is kept, so
      // its later save writes neither this fire nor the put-back again.
      const kept = after.lastFired[key];
      for (const copy of [state, before]) {
        if (kept === undefined) delete copy.lastFired[key];
        else copy.lastFired[key] = kept;
      }
    }
    await saveScheduleState(latest, after, [], putBackFires);
  }
  // trigger: watch — network reads, so after the cron pass is queued: a
  // slow URL must not delay a schedule. (They used to be read first, and a
  // tick of unreachable sites held the 8:00 desks back.)
  const beforeWatches = structuredClone(state);
  let changed: Awaited<ReturnType<typeof checkWatches>> = [];
  try {
    changed = await checkWatches(now, state, tenants, watchReadForTests ?? fetchText, available);
  } catch (err) {
    opsError("scheduler.watch_check_failed", err);
  }
  // Only what moved: a tick that fired two flows writes two rows.
  const watches: Occurrence[] = changed.map(item => ({
    kind: "watch", createdAt: now.getTime(), item: { ...item, body: item.body.slice(0, 20_000) },
    id: requestFor(item.key, item.key && state.watches?.[item.key]?.checkedAt),
  }));
  const fencedWatches = await saveScheduleState(beforeWatches, state, watches);
  // A watch's busy retry belongs to the reading it was busy for (Codex): a
  // page read this tick as anything else (a newer change, or back to what
  // it was) clears it, so a new change is a new start in its history and
  // a stale clock never gives up a later one.
  for (const [key, busy] of startBusySince) {
    const read = busy.hash === undefined ? undefined : state.watches?.[key];
    if (read && read.checkedAt === now.toISOString() && read.hash !== busy.hash) startBusySince.delete(key);
  }
  // Busy hooks restore their previous reading. Other dispatch failures keep
  // the original occurrence and its retry deadline.
  const putBackWatches: Occurrence[] = [];
  const restore: { key: string; ours: { checkedAt: string; hash: string }; prev: { checkedAt: string; hash: string } }[] = [];
  for (const occurrence of await pendingOccurrences(opts.tenant)) {
    if (occurrence.kind !== "watch") continue;
    const w = occurrence.item;
    if (deleting.has(w.tenant) || moveFences.has(w.tenant + "/" + w.workspace) || (w.key && fencedWatches.has(w.key))) continue;
    let handled = true;
    try {
      // One read of the flow as deployed: its steps and its hooks (Codex).
      if (await occurrenceExpired(occurrence, now)) { handled = false; continue; }
      const deployed = deployedStart(w.tenant, w.workspace, w.flow);
      if (!deployed) {
        if (w.key) startBusySince.delete(w.key);
        opsLog("info", "scheduler.watch_not_started", { tenant: w.tenant, workspace: w.workspace, flow: w.flow.name, reason: "redeployed" });
        continue;
      }
      const flow = deployed.flow;
      // The same reading put back for busy hooks and read again past its
      // window: given up before it is admitted (Codex).
      const busySince = w.key ? startBusySince.get(w.key) : undefined;
      if (busySince && w.key && busySince.hash === state.watches?.[w.key]?.hash && now.getTime() - busySince.since >= START_BUSY_RETRY_MS) {
        startBusySince.delete(w.key);
        await busyGivenUp(w.tenant, w.workspace, flow, "watch");
        continue;
      }
      const body = w.body.slice(0, 20_000);
      // A page that flaps between two versions is a burst; `debounce:` is
      // what turns it back into one run.
      // Held, it carries the address it was fetched from: a flow since moved
      // to another one does not run on this content (Codex).
      const gate = await admitTrigger(w.tenant, w.workspace, flow, { occurrenceId: occurrence.id, body, tag: "watched_content", startsThroughGate: true, ...(flow.debounce ? { deliveryRevision: selectorRevision(flow), arrivedAt: arrivalNow() } : {}), ...(w.key && startBusySince.has(w.key) && startBusySince.get(w.key)!.hash === state.watches?.[w.key]?.hash ? { again: true } : {}) });
      if (!gate.admit) {
        if (w.key) startBusySince.delete(w.key);
        opsLog("info", "scheduler.watch_not_started", { tenant: w.tenant, workspace: w.workspace, flow: flow.name, reason: gate.reason });
        continue;
      }
      const make = (id?: string) =>
        enqueueFlowRun(w.tenant, w.workspace, withTask(flow.steps, "watched_content", body), flow.name, flow.model, ["watch"], null, {
          effortOverride: flow.effort,
          id, request: occurrence.id,
          // FOL-796: a new run, so its run.before hooks are asked (door watch).
          start: { door: "watch", target: { kind: "flow", name: flow.name }, targetHooks: deployed.hooks, task: body },
          startBudget: autoBudget,
        });
      try {
        // A throttled flow: its window starts with its run (FOL-729).
        const delivery = await startDelivery(w.tenant, w.workspace, flow, occurrence.id, make);
        if ("pending" in delivery) { handled = false; continue; }
        if (w.key) startBusySince.delete(w.key);
      } catch (err) {
        if (err instanceof TriggerRefused) {
          if (w.key) startBusySince.delete(w.key);
          continue; // throttled at the start: written down, nothing made
        }
        const window = gate.admit && gate.window ? { window: gate.window } : {};
        // Busy hooks: the page's last reading is put back (below), so the
        // next tick reads it again and, still changed, asks again — for
        // START_BUSY_RETRY_MS from the first busy answer; then written down.
        if (startHooksBusy(err) && w.key) {
          // Timed from the first busy answer for this reading of the page.
          const ours = state.watches?.[w.key];
          const was = startBusySince.get(w.key);
          const since = was && was.hash === ours?.hash ? was.since : now.getTime();
          if (now.getTime() - since < START_BUSY_RETRY_MS && w.prev && ours) {
            startBusySince.set(w.key, { since, hash: ours.hash });
            await rollbackTrigger(w.tenant, w.workspace, flow, { ...window, record: false });
            handled = false;
            putBackWatches.push(occurrence);
            restore.push({ key: w.key, ours, prev: w.prev });
            opsLog("info", "scheduler.start_hooks_busy", { tenant: w.tenant, workspace: w.workspace, flow: flow.name, kind: "watch" });
          } else {
            startBusySince.delete(w.key);
            await busyGivenUp(w.tenant, w.workspace, flow, "watch", gate.admit ? gate.window : undefined);
          }
          continue;
        }
        if (w.key) startBusySince.delete(w.key);
        await rollbackTrigger(w.tenant, w.workspace, flow, { reason: err instanceof Error ? err.message : String(err), code: refusalCode(err), ...window });
        if (refusalCode(err) === "start_refused") continue;
        throw err;
      }
      // Never the watched URL: its query can be a credential.
      opsLog("info", "scheduler.queued", { tenant: w.tenant, workspace: w.workspace, flow: flow.name, kind: "watch" });
    } catch (err) {
      handled = false;
      opsError("scheduler.watch_failed", err, { tenant: w.tenant, workspace: w.workspace, flow: w.flow.name });
    } finally {
      if (handled) await finishOccurrence(occurrence);
    }
  }
  // Only this watch, and only while it still holds this tick's reading: a
  // newer one (another tick) is never put back (Codex).
  if (restore.length) {
    const latest = await loadScheduleState();
    const after = structuredClone(latest);
    for (const r of restore) {
      const now = latest.watches?.[r.key];
      if (now && now.hash === r.ours.hash && now.checkedAt === r.ours.checkedAt) (after.watches ??= {})[r.key] = r.prev;
    }
    await saveScheduleState(latest, after, [], putBackWatches);
  }
  // The rest is the install's — every account's bursts, and the chores.
  if (scoped) return due;
  // Bursts whose quiet window has passed. Each is started under its own
  // request id and taken only once its run is made (fireBurst): a failure
  // here leaves it for the next tick, never a second run (FOL-686, Codex r10).
  // In/Out S3: what this tick has spent in debounced bursts' run.before hooks (bounded below).
  let burstHookMs = 0;
  for (const b of await dueDebounced(now.getTime())) {
    if (deleting.has(b.tenant)) continue;
    const listed = catalogueSource(b.tenant).find((w) => w.workspace === b.workspace)?.flows.find((f) => f.name === b.flow);
    // In/Out S3: a webhook burst is fired from the flow as it is on disk, the
    // one whose run.before hooks are asked and whose steps run — never the
    // catalogue's copy, which a missed refresh can leave a deploy behind
    // (Codex S3 r6–r7). Gone from disk: dropped, below, like one gone from the catalogue.
    // Gone from disk, or no longer a webhook flow: dropped. A read that fails
    // leaves only this burst for the next tick (Codex S3 r8).
    // Every door's burst (webhook, email, stream) is fired from disk: its
    // delivery's door checks are compared with the flow's as deployed (below).
    // A chained or storage burst too: where its events had to come from
    // (after:/on:, path:) is compared the same way.
    const doorTrigger = ({ webhook_payload: "webhook", email: "email", socket_message: "websocket", previous_run: "flow", storage_event: "storage", watched_content: "watch" } as Record<string, string>)[b.tag];
    const fromDisk = Boolean(listed && doorTrigger);
    let flow: FlowInfo | undefined;
    try {
      flow = fromDisk ? deployedFlow(b.tenant, b.workspace, b.flow, listed?.file) : listed;
    } catch (err) {
      opsError("scheduler.debounced_read_failed", err, { tenant: b.tenant, workspace: b.workspace, flow: b.flow });
      continue;
    }
    if (fromDisk && flow && flow.trigger !== doorTrigger) flow = undefined;
    const stamp = (outcome: TriggerOutcome, detail: string) =>
      recordTriggerEvent(b.tenant, b.workspace, { t: now.toISOString(), flow: b.flow, trigger: flow?.trigger ?? b.tag, outcome, detail });
    if (!flow || flow.steps.length === 0) {
      // The burst was held and its flow is gone, or is somewhere the
      // scheduler does not look (a preview). Written down: a burst that
      // vanishes with no record is the one thing this page must not do.
      // Written down once it is let go: a burst that gained an event since
      // the read is left for the next tick, and is not said to be dropped.
      if (await dropBurst(b).catch((err) => (opsError("scheduler.debounced_drop_failed", err, { tenant: b.tenant, workspace: b.workspace, flow: b.flow }), false))) stamp("failed", `${b.count} debounced event(s) dropped — the flow is not deployed any more`);
      continue;
    }
    if (debouncesKeyedDeliveries({ idempotency: flow.idempotency ?? false, debounce: flow.debounce })) {
      // Held before FOL-686 refused a flow that dedupes and debounces
      // (config/idempotency-with-debounce): the gate refuses its deliveries
      // now, and a burst stored before the upgrade is not started under it
      // either (FOL-729). Written down, then let go.
      // Written down once it is let go: a burst that gained an event since
      // the read is left for the next tick, and is not said to be dropped.
      if (await dropBurst(b).catch((err) => (opsError("scheduler.debounced_drop_failed", err, { tenant: b.tenant, workspace: b.workspace, flow: b.flow }), false))) stamp("failed", `${b.count} debounced event(s) dropped — ${KEYED_DEBOUNCE_PROBLEM}`);
      continue;
    }
    try {
      // FOL-595: unattributed — a burst merges events from any number of
      // causes, so it is nobody's to pay for (trigger-gate.ts). Made from the
      // burst as taken, which may hold events folded in after this read.
      let count = b.count;
      const fired = await fireBurst(b, async (id, request, burst) => {
        // Sealed with a newer event of another kind than the tick read (a
        // redeploy changed the flow's trigger): which flow and which checks
        // apply were chosen for the other. It waits a tick, and is judged
        // then by the tag it was sealed with (Codex).
        if (burst.tag !== b.tag) throw startError({ allow: false, busy: true });
        count = burst.count;
        const body = burst.count > 1 ? `${burst.body}\n\n(${burst.count} events collapsed by debounce: ${flow.debounce}s)` : burst.body;
        // In/Out S3: a debounced webhook's, email's or stream's run.before hooks are
        // asked here, when the run is made from the sealed burst — never for
        // a burst a tick already made (startOnce answers it first) — and
        // inside admission, after overlap and foldrun's own refusals (Codex
        // S3 r2). Nobody is waiting on the line: a refusal is final for the
        // burst (403), busy is tried again next tick (503). One tick spends at
        // most BURST_HOOK_BUDGET_MS in them; past it, the rest wait a tick.
        // FOL-796: a watch's, a chained flow's and a storage flow's burst too,
        // asked once when it fires with its final task and how many it collapsed.
        const door = ({ webhook_payload: "webhook", email: "email", socket_message: "stream", watched_content: "watch", previous_run: "flow", storage_event: "storage" } as const)[burst.tag as "webhook_payload"] ?? null;
          // Admission may have waited: the revision read above must still be
          // the deployed one, or this burst waits a tick and fires from the new.
          // Asked again after the hooks: a deploy while one ran is caught too.
          const sameRevision = async () => {
            if (!fromDisk) return;
            let again: FlowInfo | undefined;
            try {
              again = deployedFlow(b.tenant, b.workspace, flow.name, flow.file);
            } catch {
              again = undefined;
            }
            if (!again || flowRevision(again) !== flowRevision(flow)) throw startError({ allow: false, busy: true });
            // What the burst's delivery passed at its door must be what this
            // flow checks now (signature and its secret, filter:, idempotency:,
            // webhook.before hooks and their code, the run.before/webhook.before split): if not,
            // the delivery never passed this flow's door, and never will.
            const doorChanged = (why: string) =>
              Object.assign(new Error(`${flow.name}: ${why} — nothing was started`), { status: 409, code: "door_changed" });
            // Held by a copy from before fingerprints (a rollout): what it
            // passed cannot be confirmed, so it is not run (Codex).
            // A watch's from before fingerprints is the platform's own fetch,
            // with no door to have passed: fired as it was, never lost.
            if (!burst.deliveryRevision && burst.tag === "watched_content") return;
            if (!burst.deliveryRevision) throw doorChanged(`held without a record of the checks ${burst.count > 1 ? "its deliveries" : "its delivery"} passed`);
            let now: Awaited<ReturnType<typeof doorRevisionNow>>;
            try {
              now = await doorRevisionNow(b.tenant, b.workspace, again, burst.tag);
            } catch {
              throw startError({ allow: false, busy: true });
            }
            if ("unreadable" in now) {
              // Maybe a passing fault: waited for, but not for ever (a broken
              // hook would hold the firing slot): refused once well past due.
              if (Date.now() - b.pending.firesAt < UNREADABLE_DOOR_WAIT_MS) throw startError({ allow: false, busy: true });
              throw doorChanged(`its webhook.before hooks could not be read for ${UNREADABLE_DOOR_WAIT_MS / 60_000} minutes (${now.unreadable})`);
            }
            if (now.revision !== burst.deliveryRevision) {
              throw doorChanged(`the flow's door checks changed since ${burst.count > 1 ? "these deliveries" : "this delivery"} arrived (signature or its secret, filter, idempotency, the token, the stream, where its events come from, or webhook.before hooks): ${burst.count > 1 ? "they" : "it"} never passed the new ones`);
            }
          };
        const beforeAdmit = door
          ? async () => {
              const t0 = Date.now();
              await sameRevision();
              try {
                // A webhook burst's flow was read from disk above, so the hooks
                // compared here are the ones of the steps that will run; a
                // classification that differs refuses the burst for good.
                const v = await startVerdict({ tenant: b.tenant, workspace: b.workspace, door, target: { kind: "flow", name: flow.name }, targetHooks: flowStartHooks(flow), caller: { kind: "unattributed" }, task: body, collapsed: burst.count, ...(door === "webhook" && Array.isArray(burst.startHooks) ? { expectTargetStart: burst.startHooks, onTargetChange: "refuse" as const } : {}), mayRun: () => burstHookMs + START_LIMITS.budgetMs <= BURST_HOOK_BUDGET_MS });
                // A deploy while the hooks ran makes their answer stale, allow or refuse alike.
                await sameRevision();
                if (!v.allow) {
                  await auditStartRefused({ tenant: b.tenant, workspace: b.workspace, door, target: { kind: "flow", name: flow.name } }, v);
                  throw startError(v);
                }
              } finally {
                burstHookMs += Date.now() - t0;
              }
            }
          : fromDisk
            ? sameRevision
            : undefined;
        // overlap: skip is held here too, under the flow's admission lock, as
        // every other start of it is (Codex r13): a refusal drops the burst.
        if (flow.overlap === "skip") return admitFlowRun({ tenant: b.tenant, workspace: b.workspace, flow, steps: withTask(flow.steps, burst.tag, body), tags: ["debounced"], id, request, ...(beforeAdmit ? { beforeCreate: beforeAdmit } : {}) });
        return enqueueFlowRun(b.tenant, b.workspace, withTask(flow.steps, burst.tag, body), flow.name, flow.model, ["debounced"], null, { id, request, effortOverride: flow.effort, ...(beforeAdmit ? { beforeAdmit } : {}) });
      }, now.getTime());
      if (fired !== "made") continue; // made on an earlier tick (said then), another's, or ask again
      stamp("started", count > 1 ? `${count} events collapsed by debounce:` : "");
      opsLog("info", "scheduler.queued", { tenant: b.tenant, workspace: b.workspace, flow: b.flow, kind: "debounced", count });
    } catch (err) {
      stamp(failedOutcome(refusalCode(err)), err instanceof Error ? err.message : String(err));
      opsError("scheduler.debounced_failed", err, { tenant: b.tenant, workspace: b.workspace, flow: b.flow });
      // A refusal (a status: no funds, a paused project) is final for the
      // burst, as it was; anything else (a store that did not answer, the
      // account's waiting line full) is tried again on the next tick.
      const status = (err as { status?: unknown } | null)?.status;
      if (typeof status === "number" && status < 500 && status !== 429 && refusalCode(err) !== "waiting_cap") {
        await dropBurst(b, (err as { burst?: import("./flow-state.ts").Pending }).burst).catch((e) => opsError("scheduler.debounced_drop_failed", e, { tenant: b.tenant, workspace: b.workspace, flow: b.flow }));
      }
    }
  }
  // The chores, on the reconcile's cadence and under the HOUSEKEEPING
  // lease, not the scheduler's: whichever pod holds that runs them, once,
  // and a pod that just took over the scheduler does not run them a second
  // time over a pass still finishing elsewhere. Fire-and-forget from the
  // tick — a cluster that cannot be reached is not a reason to stop firing
  // flows.
  // notify: webhooks whose next attempt is due (webhook-deliveries.ts).
  // Off the tick's path, one pass at a time: a receiver that takes its full
  // timeout must not hold back the next minute's flows.
  if (started && !sweepingWebhooks) {
    sweepingWebhooks = true;
    void sweepWebhookDeliveries(now.getTime())
      .catch((err) => opsError("scheduler.webhook_retries_failed", err))
      .finally(() => { sweepingWebhooks = false; });
  }
  if (sweepDue) {
    void withHousekeeping("reconcile-pass", () => housekeepingPass(now.getTime())).catch((err) => opsError("scheduler.housekeeping_failed", err));
  }
  // code_execution's containers idle past five minutes go every tick (and their last calls are settled), not at the five-minute housekeeping pass: a
  // pod held past its charged idle is room no one pays for. One SQL statement; off the tick's path.
  if (started && !sweepingContainers) {
    sweepingContainers = true;
    void (async () => {
      const jobs = await import("./code-jobs.ts");
      const deps = await jobs.codeJobDeps();
      const boxes = await import("./code-containers.ts");
      const n = await boxes.sweepCodeContainers(deps.deletePod, () => true, Date.now(), (await import("./code-pods.ts")).codePodStates);
      if (n) opsLog("info", "scheduler.code_containers_ended", { count: n });
      // Container calls whose idle after them is over (closed at the next call's take or the container's end) are
      // settled at their whole charge.
      await jobs.settleContainerJobs(deps.settle);
    })()
      .catch((err) => opsError("scheduler.code_container_sweep_failed", err))
      .finally(() => { sweepingContainers = false; });
  }
  // FOL-58: the daily security rescan. Off the tick: a tenant's slow MCP
  // server or OSV must never hold back the next minute's flows. It asks
  // before each workspace whether this pod is still the scheduler.
  if (started && !rescanning && now.getTime() - lastRescanPass >= RESCAN_PASS_EVERY_MS && process.env.FOLDRUN_RESCAN !== "0") {
    rescanning = true;
    lastRescanPass = now.getTime();
    void rescanPass(now.getTime(), () => holdsSchedulerLease(Date.now()))
      .catch((err) => opsError("scheduler.rescan_failed", err))
      .finally(() => {
        rescanning = false;
      });
  }
  // Grading live runs. Off the tick for the same reason as the rescan: a
  // judge is a model call, and the next minute's flows must not wait on it.
  if (started && !grading && now.getTime() - lastGradePass >= GRADE_PASS_EVERY_MS && process.env.FOLDRUN_GRADES !== "0") {
    grading = true;
    lastGradePass = now.getTime();
    void gradePass(now.getTime(), () => holdsSchedulerLease(Date.now()))
      .then((r) => {
        // Counts only: a grade that could not be made says why in words a
        // judge wrote (FOL-107), which belong to the eval, not to our log.
        if (r.graded || r.errors.length) opsLog("info", "scheduler.grade_pass", { count: r.graded, tries: r.errors.length, outcome: r.stopped ? "stopped" : "done" });
      })
      .catch((err) => opsError("scheduler.grade_pass_failed", err))
      .finally(() => {
        grading = false;
      });
  }
  // The status page's five-minute sample, from the pod holding this lease —
  // so a stale sample is itself the sign that the scheduler stopped. Only
  // from the running loop: a test calling tick() probes nothing.
  if (started) void maybeSampleStatus(now.getTime()).catch((err) => opsError("scheduler.status_sample_failed", err));
  return due;
}

/**
 * Everything the platform tidies that is not a flow firing. One pod list
 * per kind per pass — the reapers take the run-pod listing they are
 * handed rather than asking the cluster once per pod.
 */
export async function housekeepingPass(now: number): Promise<void> {
  // Terminated run pods whose driver died with the process that created them.
  await sweepFinishedRunPods()
    .then((n) => n && opsLog("info", "scheduler.run_pods_swept", { count: n }))
    .catch((err) => opsError("scheduler.run_pod_sweep_failed", err));
  // Running pods whose run is already over — stopped from a process that
  // could not reach the cluster, or orphaned by a driver that died.
  await reapOrphanRunPods(runStateById())
    .then((pods) => pods.length && opsLog("info", "scheduler.orphan_run_pods_reaped", { count: pods.length }))
    .catch((err) => opsError("scheduler.orphan_reap_failed", err));
  // Account pods nobody has used for the idle window: deleted, and their
  // seconds and bytes put on the account's ledger. The label on the pod
  // is a DNS-shaped form of the tenant; map it back through the tenants
  // that exist — by exact segment, computed once for the pass — so a pod
  // is billed to a real account or not at all. The run pods are listed
  // once and shared by both kinds.
  const tenantOfSeg = segmentIndex(listTenants());
  const busy = await busyAccountSegments();
  await reapIdleSearchPods(tenantOfSeg, busy)
    .then((n) => n && opsLog("info", "scheduler.search_pods_reaped", { count: n }))
    .catch((err) => opsError("scheduler.search_pod_reap_failed", err));
  await reapIdleBrowserPods(tenantOfSeg, busy)
    .then((n) => n && opsLog("info", "scheduler.browser_pods_reaped", { count: n }))
    .catch((err) => opsError("scheduler.browser_pod_reap_failed", err));
  // Pods whose time is the top-ups' (plan credit pays Claude only, FOL-784):
  // held again for their next interval, or stopped and charged when the
  // top-ups can no longer fund it.
  for (const [kind, fund] of [["search", fundSearchPods], ["browser", fundBrowserPods]] as const) {
    await fund(tenantOfSeg)
      .then((n) => n && opsLog("info", "scheduler.unfunded_pods_stopped", { kind, count: n }))
      .catch((err) => opsError("scheduler.pod_funding_failed", err, { kind }));
  }
  // A step's browse pod (FOL-128 phase 2) whose run pod is gone: its worker
  // died before its finally. Deleted and billed.
  await sweepOrphanBrowsePods(tenantOfSeg)
    .then((n) => n && opsLog("info", "scheduler.browse_pods_swept", { count: n }))
    .catch((err) => opsError("scheduler.browse_pod_sweep_failed", err));
  await settleOwedPods()
    .then((n) => n && opsLog("info", "scheduler.owed_pods_charged", { count: n }))
    .catch((err) => opsError("scheduler.owed_pods_failed", err));
  // Browse jobs (FOL-313) past their deadline — a worker lost them — and the
  // job pods of jobs that are over. Never billed: the call is priced per call.
  await sweepMediaReads()
    .then((n) => n && opsLog("info", "scheduler.media_reads_swept", { count: n }))
    .catch((err) => opsError("scheduler.media_read_sweep_failed", err));
  await sweepBrowseJobs()
    .then(async (n) => {
      if (n) opsLog("info", "scheduler.browse_jobs_swept", { count: n });
      const live = await liveBrowseJobIds();
      const pods = await sweepBrowseJobPods((job) => live.has(job));
      if (pods) opsLog("info", "scheduler.browse_job_pods_swept", { count: pods });
    })
    .catch((err) => opsError("scheduler.browse_job_sweep_failed", err));
  // code_run jobs (FOL-303) past their deadline (free), holds a worker did not
  // settle, holds no job took (closed at zero), live jobs' holds kept alive,
  // and the pods of jobs that are over.
  await import("./code-jobs.ts")
    .then(async (m) => {
      const deps = await m.codeJobDeps();
      const n = await m.sweepCodeJobs(deps.settle);
      if (n) opsLog("info", "scheduler.code_jobs_swept", { count: n });
      const live = await m.liveCodeJobIds();
      // code_execution's containers (code-containers.ts): idle past five minutes, past their pod's life or expiry, or
      // whose call's worker was lost, end and their pods go. After the jobs' sweep, which ends a lost worker's job.
      const boxes = await import("./code-containers.ts");
      const ended = await boxes.sweepCodeContainers(deps.deletePod, (job) => live.has(job), Date.now(), (await import("./code-pods.ts")).codePodStates);
      if (ended) opsLog("info", "scheduler.code_containers_ended", { count: ended });
      const asOf = Date.now();
      const liveBoxes = await boxes.liveContainerPods();
      // Read again after the container sweep (its pod deletions take time): a job started meanwhile is kept.
      const liveNow = await m.liveCodeJobIds();
      // A container's pod carries its container's id as its code-job label: kept while the container is live and
      // names it (or is busy making it); a pod of a live container that names another is no one's.
      const pods = await (await import("./code-pods.ts")).sweepCodePods((job, pod) => liveNow.has(job) || boxes.keepContainerPod(liveBoxes, job, pod), 60_000, asOf);
      if (pods) opsLog("info", "scheduler.code_job_pods_swept", { count: pods });
    })
    .catch((err) => opsError("scheduler.code_job_sweep_failed", err));
  // Snapshots no run keeps any more, past their seven days (snapshots.ts).
  await sweepSnapshots(new Date(now))
    .then((n) => n && opsLog("info", "scheduler.snapshots_swept", { count: n }))
    .catch((err) => opsError("scheduler.snapshot_sweep_failed", err));
  // Gates that ran out of time and runs that have outlived their `sla:`.
  await sweepGatesAndSlas(now).catch((err) => opsError("scheduler.gate_sweep_failed", err));
}



// Started once per server process from instrumentation.ts.
let started = false;

export function startScheduler() {
  if (started || process.env.FOLDRUN_DISABLE_SCHEDULER === "1") return;
  started = true;
  // One tick at a time. A tick's `trigger: watch` pass fetches every watched
  // URL serially, up to 8s each, and lastFired is only written back at the
  // end — so a tick that outran the 30s interval overlapped the next one,
  // which read the OLD state and enqueued every due cron flow a second time.
  let ticking = false;
  setInterval(() => {
    if (ticking) return;
    ticking = true;
    // The tick is async now (enqueueing can be a database write), so its
    // failure is a rejected promise rather than a throw a try/catch here would
    // ever see — an unhandled one takes the process down.
    void tick()
      .catch((err) => opsError("scheduler.tick_failed", err))
      .finally(() => { ticking = false; });
  }, TICK_MS).unref?.();
  // A clean stop puts each held connection's last open time on the ledger
  // and hands its lease back, so the next scheduler opens it at once.
  process.once("SIGTERM", () => void closeAllSocketTriggers("the platform is shutting down", { forGood: true }).catch(() => {}));
  console.log("[scheduler] started (30s tick)");
}

// ------------------------------------------------------------- what is next
//
// "What runs next, and when" is the question a person with scheduled desks
// asks most and could not answer without reading every flow file's cron by
// hand. The answer is a read: every scheduled and one-shot flow, its next
// fire in its own zone, sorted.

export interface UpcomingRun {
  workspace: string;
  flow: string;
  /** ISO instant of the next fire. */
  at: string;
  /** The cron or the `at:`, as written. */
  schedule: string;
  timezone: string;
  trigger: "schedule" | "once";
  /** A run of this flow is live now, and the flow says what happens then. */
  overlap: "skip" | "queue" | null;
  liveNow: boolean;
}

/** The next `count` fires across an account's workspaces, soonest first. */
export function upcomingRuns(tenant: string, count = 5, now = new Date()): UpcomingRun[] {
  const out: UpcomingRun[] = [];
  for (const ws of listWorkspaces(tenant)) {
    let flows: FlowInfo[];
    try {
      flows = listFlows(tenant, ws.name);
    } catch {
      continue;
    }
    for (const flow of flows) {
      if (flow.steps.length === 0) continue;
      if (flow.trigger === "schedule" && flow.schedule) {
        const cron = parseCron(flow.schedule);
        if (!cron) continue;
        const at = nextFire(cron, now, flow.timezone ?? "UTC", 60);
        if (!at) continue;
        out.push({
          workspace: ws.name,
          flow: flow.name,
          at: at.toISOString(),
          schedule: flow.schedule,
          timezone: flow.timezone ?? "UTC",
          trigger: "schedule",
          overlap: flow.overlap,
          liveNow: flow.overlap ? flowHasLiveRun(tenant, ws.name, flow.name) : false,
        });
      } else if (flow.trigger === "once" && flow.at && new Date(flow.at) > now) {
        out.push({ workspace: ws.name, flow: flow.name, at: flow.at, schedule: flow.at, timezone: flow.timezone ?? "UTC", trigger: "once", overlap: null, liveNow: false });
      }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, count);
}
