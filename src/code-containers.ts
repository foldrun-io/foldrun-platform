// Containers of Anthropic's code_execution (plan: foldrun-infra docs/code-execution-compat-plan.md, S1).
//
// A container is one code pod (code-pods.ts) that serves many calls, one at a
// time, from any worker copy. Its row says which pod is its own and holds the
// pod's call token sealed under the team's key (repo-connections.ts sealFor),
// bound to the team and the container: only a worker that can open it can
// call the pod.
//
//   created      no pod yet (createCodeContainer, the gateway)
//   first call   the worker makes the pod and writes it here (setContainerPod)
//   each call    claimed with busy_job set (one at a time), sent with its own
//                id (code-service.mjs), then busy_job cleared, last_end_at set
//   idle         five minutes with no call: the pod is deleted, the container
//                ended (S3 will park it instead); also when its pod is lost,
//                past its life, or past its expiry
//
// Money (owner, 16 Dec 2026): the pod holds its size the whole time it is up,
// so a call is charged its command's seconds AND the idle seconds since the
// container's last call ended (at most CONTAINER_IDLE_S), at the size given.
// Background processes a command starts live on between calls (owner, 16 Dec
// 2026); they end with the pod.
//
// Without a database (tests, one process) the rows live in this process.

import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { openFor, sealFor } from "./repo-connections.ts";
import type { CodeSize } from "./code-jobs.ts";
// The charge of a call's idle after it (code-jobs.ts imports this module too: used only when called).
import { chargeTail, codeAtOnce, expireLateCodeJobs, isFinal, liveOneCallJobs, memFinishedAt, memJob, memSentAt } from "./code-jobs.ts";

/** Seconds with no call before a container's pod is deleted (Anthropic: "about 5 minutes"). */
export const CONTAINER_IDLE_S = 300;
/** The longest one pod lives, outside the guest (activeDeadlineSeconds): past it the container ends. */
export const CONTAINER_POD_LIFE_S = 4 * 3600;
/** A pod this close to its life takes no new call, and once free the sweep ends its container: past the longest
 *  command (900 s) and a sweep's tick, so no call is ever cut by the cluster's deadline. */
export const CONTAINER_POD_RETIRE_S = 20 * 60;
/** A busy container whose job has been over this long is lost (its worker never freed it). */
export const LOST_GRACE_S = 120;
/** A container's life from its creation (Anthropic: 30 days). */
export const CONTAINER_DAYS = 30;

export type ContainerState = "live" | "ended";

export interface CodeContainer {
  id: string;
  tenant: string;
  keyId: string | null;
  customer: string | null;
  size: CodeSize;
  state: ContainerState;
  podName: string | null;
  podIp: string | null;
  tokenSealed: string | null;
  podAt: number | null;
  /** The last call whose idle after it is still being counted (closed at the next take, or the container's end). */
  tailJob: string | null;
  busyJob: string | null;
  lastEndAt: number | null;
  createdAt: number;
  expiresAt: number;
  endedAt: number | null;
}

const mem = new Map<string, CodeContainer>();
export function resetCodeContainersForTests(): void {
  mem.clear();
}

export const newContainerId = () => `container_${crypto.randomBytes(12).toString("hex")}`;
const ID = /^container_[A-Za-z0-9]{8,64}$/;
export const isContainerId = (id: unknown): id is string => typeof id === "string" && ID.test(id);

type Row = {
  id: string; tenant: string; key_id: string | null; customer: string | null; size: CodeSize; state: ContainerState; pod_name: string | null; pod_ip: string | null;
  token_sealed: string | null; pod_at: Date | string | null; tail_job?: string | null; busy_job: string | null; last_end_at: Date | string | null; created_at: Date | string; expires_at: Date | string; ended_at: Date | string | null;
};
const ms = (d: Date | string) => new Date(d).getTime();
const fromRow = (r: Row): CodeContainer => ({
  id: r.id, tenant: r.tenant, keyId: r.key_id, customer: r.customer, size: r.size, state: r.state, podName: r.pod_name, podIp: r.pod_ip, tokenSealed: r.token_sealed, podAt: r.pod_at ? ms(r.pod_at) : null, tailJob: r.tail_job ?? null,
  busyJob: r.busy_job, lastEndAt: r.last_end_at ? ms(r.last_end_at) : null, createdAt: ms(r.created_at), expiresAt: ms(r.expires_at), endedAt: r.ended_at ? ms(r.ended_at) : null,
});

/** Whether a live row can still take a call (as the claim judges it): busy, or free and neither idle past
 *  CONTAINER_IDLE_S nor with a pod near its life; never past expiry. Such a container holds a "code_run at once" place. */
function usable(c: CodeContainer, now: number): boolean {
  if (c.state !== "live" || c.expiresAt <= now) return false;
  if (c.busyJob) return true;
  if ((c.lastEndAt ?? c.createdAt) < now - CONTAINER_IDLE_S * 1000) return false;
  return !(c.podAt && c.podAt <= now - (CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S) * 1000);
}
/** The same, in SQL over code_containers (alias c). */
export const USABLE_SQL = sql`c.state = 'live' AND c.expires_at > now() AND (c.busy_job IS NOT NULL OR (
  coalesce(c.last_end_at, c.created_at) >= now() - make_interval(secs => ${CONTAINER_IDLE_S})
  AND (c.pod_at IS NULL OR c.pod_at > now() - make_interval(secs => ${CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S}))))`;

/** Under the admission's global lock: how many of a team's containers hold a "code_run at once" place. Never waits
 *  on a row (so it never holds the global lock over a claim, a sweep or a deletion): the usable rows it can share-lock
 *  are counted as they are, and a row someone else holds for update (a claim taking it, a sweep ending it) is counted
 *  as in use — the safe side; a claim it locks out meanwhile skips the row and comes back after this commits. */
export async function teamContainersInUse(t: Q, tenant: string): Promise<number> {
  const got = new Set(((await t.execute(sql`SELECT id FROM code_containers WHERE tenant = ${tenant} AND state = 'live' FOR SHARE SKIP LOCKED`)).rows as { id: string }[]).map((x) => x.id));
  const all = (await t.execute(sql`SELECT c.id, (${USABLE_SQL}) AS usable FROM code_containers c WHERE c.tenant = ${tenant} AND c.state = 'live'`)).rows as { id: string; usable: boolean }[];
  return all.filter((x) => x.usable || !got.has(x.id)).length;
}

/** In-process only, and synchronous (no await between a check and its insert): a team's usable containers. */
export function liveContainerCountMem(tenant: string, now = Date.now()): number {
  return [...mem.values()].filter((c) => c.tenant === tenant && usable(c, now)).length;
}

/** A new container, with no pod yet: the first call makes it. Refused (429) when the team already holds as many code
 *  sandboxes as its "code_run at once" (owner, 16 Dec 2026): live one-call code_run calls and live containers. */
export async function createCodeContainer(o: { tenant: string; keyId: string | null; customer: string | null; size: CodeSize }, now = Date.now()): Promise<{ id: string; expiresAt: number } | { refused: { status: 429; code: "too_many_requests"; message: string; limit: number } }> {
  const id = newContainerId();
  const cap = codeAtOnce();
  const refused = (n: number) => ({ refused: { status: 429 as const, code: "too_many_requests" as const, limit: cap, message: `this organization may hold ${cap} code sandbox${cap === 1 ? "" : "es"} at once (code_run at once: ${n} in use) — reuse a container, or wait for one to end` } });
  if (!databaseEnabled()) {
    // Synchronous from the count to the insert: two at once never both take the last place.
    const n = liveContainerCountMem(o.tenant, now) + liveOneCallJobs(o.tenant);
    if (n >= cap) return refused(n);
    const expiresAt = now + CONTAINER_DAYS * 86_400_000;
    mem.set(id, { id, tenant: o.tenant, keyId: o.keyId, customer: o.customer, size: o.size, state: "live", podName: null, podIp: null, tokenSealed: null, podAt: null, tailJob: null, busyJob: null, lastEndAt: null, createdAt: now, expiresAt, endedAt: null });
    return { id, expiresAt };
  }
  // Counted and inserted under the code queue's lock, so two at once never both take the last place (a container a
  // claim is taking meanwhile is counted in use: teamContainersInUse).
  return ormRequired().transaction(async (t) => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('code-jobs'))`);
    // One-call jobs that can no longer start are failed first (as a code_run's admission does): they hold no place.
    await expireLateCodeJobs(t);
    const boxes = await teamContainersInUse(t, o.tenant);
    const c = await t.execute(sql`
      SELECT (${boxes}::int
        + (SELECT count(*) FROM code_jobs WHERE tenant = ${o.tenant} AND container_id IS NULL AND state IN ('holding', 'queued', 'running', 'sent')))::int AS n`);
    const n = Number((c.rows as { n: number }[])[0]?.n ?? 0);
    if (n >= cap) return refused(n);
    const r = await t.execute(sql`
      INSERT INTO code_containers (id, tenant, key_id, customer, size, state, created_at, expires_at)
      VALUES (${id}, ${o.tenant}, ${o.keyId}, ${o.customer}, ${JSON.stringify(o.size)}::jsonb, 'live', now(), now() + make_interval(days => ${CONTAINER_DAYS}))
      RETURNING expires_at`);
    return { id, expiresAt: ms((r.rows as { expires_at: Date }[])[0]!.expires_at) };
  });
}

/** A team's container, as a request's `container` names it: null when it is not this team's or does not exist. */
export async function getCodeContainer(tenant: string, id: string): Promise<{ id: string; state: ContainerState; expiresAt: number; size: CodeSize } | null> {
  const c = await readContainer(id);
  if (!c || c.tenant !== tenant) return null;
  // Ended as a claim would find it, whatever the sweep has done yet: past its expiry; free and idle past five minutes
  // with a pod; free with a pod near its life. A call running in it is never idle. On the database's clock, the one
  // the claim and the sweep read.
  const now = databaseEnabled() ? await dbNow() : Date.now();
  const free = !c.busyJob;
  const idle = free && (c.lastEndAt ?? c.createdAt) < now - CONTAINER_IDLE_S * 1000;
  const old = free && !!c.podAt && c.podAt <= now - (CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S) * 1000;
  const live = c.state === "live" && c.expiresAt > now && !idle && !old;
  return { id: c.id, state: live ? "live" : "ended", expiresAt: c.expiresAt, size: c.size };
}

async function dbNow(): Promise<number> {
  const r = await ormRequired().execute(sql`SELECT now() AS now`);
  return ms((r.rows as { now: Date | string }[])[0]!.now);
}

/** The whole row, for the worker. */
export async function readContainer(id: string): Promise<CodeContainer | null> {
  if (!isContainerId(id)) return null;
  if (!databaseEnabled()) {
    const c = mem.get(id);
    return c ? structuredClone(c) : null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM code_containers WHERE id = ${id}`);
  const row = (r.rows as Row[])[0];
  return row ? fromRow(row) : null;
}

type Q = { execute: ReturnType<typeof ormRequired>["execute"] };

/** Inside a claim's transaction: the container a job runs in, locked, and whether the job may take it now.
 *  `take`: it is now the job's (busy_job set; `hasPod` says whether its pod is up, so its room is already held);
 *  `wait`: another call is running in it; `gone`: it cannot run there (ended, expired, another team's). */
export async function takeContainerForJob(job: { id: string; tenant: string; containerId: string }, t?: Q, now = Date.now()): Promise<{ take: true; hasPod: boolean } | { wait: true } | { gone: string }> {
  if (!databaseEnabled()) {
    const c = mem.get(job.containerId);
    if (!c || c.tenant !== job.tenant) return { gone: "no such container" };
    if (c.state !== "live" || c.expiresAt <= now) return { gone: "the container has ended or expired" };
    if (c.busyJob && c.busyJob !== job.id) return { wait: true };
    if (c.podAt && c.podAt <= now - (CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S) * 1000) return { gone: "the container's sandbox reached its longest life" };
    if ((c.lastEndAt ?? c.createdAt) < now - CONTAINER_IDLE_S * 1000) return { gone: "the container has ended or expired (idle past five minutes)" };
    c.busyJob = job.id;
    return { take: true, hasPod: !!c.podName };
  }
  const q = t ?? ormRequired();
  // Locked first, then judged on the clock now (clock_timestamp, not the transaction's start): an admission that
  // counted it out while this waited is never contradicted by an older clock.
  // Not waited for when another holds it (a claim of another call to it in its room check, an admission counting the
  // team, a sweep): this call comes back a moment later, and no worker's drain stalls on it.
  const mine = await q.execute(sql`SELECT 1 FROM code_containers WHERE id = ${job.containerId} FOR UPDATE SKIP LOCKED`);
  if (!mine.rows.length) {
    const there = await q.execute(sql`SELECT tenant FROM code_containers WHERE id = ${job.containerId}`);
    const owner = (there.rows as { tenant: string }[])[0]?.tenant;
    if (owner !== job.tenant) return { gone: "no such container" };
    return { wait: true };
  }
  const r = await q.execute(sql`
    SELECT *, expires_at <= clock_timestamp() AS expired, coalesce(pod_at <= clock_timestamp() - make_interval(secs => ${CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S}), false) AS old,
      (coalesce(last_end_at, created_at) < clock_timestamp() - make_interval(secs => ${CONTAINER_IDLE_S})) AS idle
    FROM code_containers WHERE id = ${job.containerId}`);
  const row = (r.rows as (Row & { expired: boolean; old: boolean; idle: boolean })[])[0];
  if (!row || row.tenant !== job.tenant) return { gone: "no such container" };
  if (row.state !== "live" || row.expired) return { gone: "the container has ended or expired" };
  if (row.busy_job && row.busy_job !== job.id) return { wait: true };
  if (row.old) return { gone: "the container's sandbox reached its longest life" };
  // Idle past five minutes: its pod is due to go (the sweep, every tick, ends it and deletes the pod by name) and its
  // idle is no longer charged, so no call runs in it.
  if (row.idle && !row.busy_job) return { gone: "the container has ended or expired (idle past five minutes)" };
  // The last call's idle goes on until this call is sent (its sent_at), and stays named on the container until then is
  // charged (closeTailBeforeNext): a call taken but never sent leaves it counting, as the pod is still held.
  await q.execute(sql`UPDATE code_containers SET busy_job = ${job.id} WHERE id = ${job.containerId}`);
  return { take: true, hasPod: !!row.pod_name };
}

/** A call's token for the container's pod: a fresh one for a new pod, sealed for its row. */
export function newContainerToken(tenant: string, id: string): { token: string; sealed: string } {
  const token = crypto.randomBytes(24).toString("base64url");
  return { token, sealed: sealFor(tenant, id, token) };
}
/** The container pod's token: `{token}`; `{retry}` when this worker has not loaded the team's key yet (a moment
 *  later it will); null when it can never be opened (damaged, another team's or container's). */
export function openContainerToken(c: Pick<CodeContainer, "tenant" | "id" | "tokenSealed">): { token: string } | { retry: true } | null {
  if (!c.tokenSealed) return null;
  try {
    return { token: openFor<string>(c.tenant, c.id, c.tokenSealed) };
  } catch (err) {
    if ((err as { status?: number }).status === 503) return { retry: true };
    opsError("code_container.token_unopened", err, { tenant: c.tenant });
    return null;
  }
}

/** The pod just made for a container: written only while the job still holds it and it is live with no pod. */
export async function setContainerPod(id: string, job: string, pod: { name: string; ip: string; sealed: string }): Promise<boolean> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || c.state !== "live" || c.busyJob !== job || c.podName) return false;
    Object.assign(c, { podName: pod.name, podIp: pod.ip, tokenSealed: pod.sealed, podAt: Date.now() });
    return true;
  }
  const r = await ormRequired().execute(sql`
    UPDATE code_containers SET pod_name = ${pod.name}, pod_ip = ${pod.ip}, token_sealed = ${pod.sealed}, pod_at = now()
    WHERE id = ${id} AND state = 'live' AND busy_job = ${job} AND pod_name IS NULL`);
  return (r.rowCount ?? 0) === 1;
}

/** The idle seconds a call is charged: from the container's last call's end to now (this call's start), at most
 *  CONTAINER_IDLE_S; none for a container's first call (its pod's start is never charged, FOL-718). Read on the
 *  database's clock, the one last_end_at was written on. */
export async function idleSecondsBefore(id: string, now = Date.now()): Promise<number> {
  let secs: number;
  if (!databaseEnabled()) {
    const c = mem.get(id);
    secs = c?.lastEndAt ? (now - c.lastEndAt) / 1000 : 0;
  } else {
    const r = await ormRequired().execute(sql`SELECT extract(epoch FROM now() - last_end_at)::float8 AS idle FROM code_containers WHERE id = ${id} AND last_end_at IS NOT NULL`);
    secs = Number((r.rows as { idle: number }[])[0]?.idle ?? 0);
  }
  return Math.max(0, Math.min(CONTAINER_IDLE_S, Math.floor(Number.isFinite(secs) ? secs : 0)));
}

/** A call is over and its pod is still good: the container is free again, its idle clock started. */
export async function containerCallEnded(id: string, job: string): Promise<void> {
  // The last call's idle, to this call's send, is charged first: it is never overwritten uncharged. Not closed (a
  // failed write): the container stays busy, so its idle stays named, and the sweep closes it and frees it.
  // Only while this call still holds it: a retried release that lands after another worker took the container never
  // closes that worker's idle at a send it may still take back.
  await closeTailBeforeNext(id, false, job);
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (c && c.busyJob === job && !c.tailJob) Object.assign(c, { busyJob: null, lastEndAt: memFinishedAt(job) ?? Date.now(), tailJob: job });
    return;
  }
  // Its idle starts at its recorded end (not when this write lands, after the last call's close and any retries).
  await ormRequired().execute(sql`
    UPDATE code_containers SET busy_job = NULL, tail_job = ${job},
      last_end_at = coalesce((SELECT finished_at FROM code_jobs WHERE id = ${job}), now())
    WHERE id = ${id} AND busy_job = ${job} AND tail_job IS NULL`);
}

/** A call before which nothing ran (no pod made, past its start deadline): the container is free again, its idle
 *  clock where it was. */
export async function containerCallReleased(id: string, job: string): Promise<void> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (c && c.busyJob === job) c.busyJob = null;
    return;
  }
  await ormRequired().execute(sql`UPDATE code_containers SET busy_job = NULL WHERE id = ${id} AND busy_job = ${job}`);
}

/** The pod made for a call that never ran it (cancelled, past its start deadline) was deleted: the container is free
 *  again with no pod, its next call makes one; its idle clock where it was. */
export async function containerPodDropped(id: string, job: string, pod: string | null): Promise<void> {
  // The row's pod is cleared only if it is that pod (its write may have landed unseen); any other stays.
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (c && c.busyJob === job) Object.assign(c, { busyJob: null }, c.podName === pod ? { podName: null, podIp: null, tokenSealed: null, podAt: null } : {});
    return;
  }
  await ormRequired().execute(sql`
    UPDATE code_containers SET busy_job = NULL,
      pod_name = CASE WHEN pod_name = ${pod} THEN NULL ELSE pod_name END, pod_ip = CASE WHEN pod_name = ${pod} THEN NULL ELSE pod_ip END,
      token_sealed = CASE WHEN pod_name = ${pod} THEN NULL ELSE token_sealed END, pod_at = CASE WHEN pod_name = ${pod} THEN NULL ELSE pod_at END
    WHERE id = ${id} AND busy_job = ${job}`);
}

/** When an ending container's last call's idle ended: the send of the call it is busy with (that idle's next call),
 *  else now. Read from the row's values before the end's write (SET sees the old row). */
const IDLE_END_SQL = sql.raw(`CASE WHEN c.tail_job IS NOT NULL AND c.tail_job IS DISTINCT FROM c.busy_job THEN coalesce((SELECT s.sent_at FROM code_jobs s WHERE s.id = c.busy_job), now()) ELSE now() END`);
function idleEndMem(c: CodeContainer): number {
  if (!c.tailJob || !c.busyJob || c.tailJob === c.busyJob) return Date.now();
  return memSentAt(c.busyJob) ?? Date.now();
}

/** The container ends (its pod lost, broken, idle, past its life or expiry): nothing runs in it again. Its pod's name,
 *  for the caller to delete; null when it had none or was already ended. */
export async function endContainer(id: string, stoppedAt: number | null = null, lockWaitMs: number | null = null): Promise<string | null> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || c.state !== "live") return null;
    const pod = c.podName;
    const bound = idleEndMem(c);
    const endedAt = stoppedAt === null ? bound : Math.min(bound, Math.max(c.lastEndAt ?? c.createdAt, stoppedAt));
    Object.assign(c, { state: "ended", busyJob: null, endedAt, podName: null, podIp: null, tokenSealed: null, podAt: null });
    return pod;
  }
  // Its end, for its last call's idle (closeEndedTails): a call sent into it ended that idle at its send — the
  // boundary kept in the same write that clears the busy call, so the idle never runs over the next call's run.
  // `lockWaitMs`: a held row fails this write after that long (the worker retries), never waits on it unbounded.
  const r = await ormRequired().transaction(async (t) => {
    if (lockWaitMs !== null) await t.execute(sql.raw(`SET LOCAL lock_timeout = '${Math.max(1, Math.floor(lockWaitMs))}ms'`));
    return t.execute(sql`
      WITH old AS (SELECT pod_name FROM code_containers WHERE id = ${id} AND state = 'live' FOR UPDATE)
      UPDATE code_containers c SET state = 'ended', busy_job = NULL, pod_name = NULL, pod_ip = NULL, token_sealed = NULL, pod_at = NULL,
        -- Its pod's stop, when the cluster told one earlier (a pod that died before this call reached it).
        ended_at = least(${IDLE_END_SQL}, greatest(coalesce(c.last_end_at, c.created_at), coalesce(${stoppedAt === null ? null : new Date(stoppedAt)}::timestamptz, ${IDLE_END_SQL})))
      FROM old WHERE c.id = ${id} RETURNING old.pod_name`);
  });
  return (r.rows as { pod_name: string | null }[])[0]?.pod_name ?? null;
}

/** The sweep: a container ends, and its pod is deleted, when it is past its expiry; free and idle past
 *  CONTAINER_IDLE_S; free with a pod near its life (CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S); busy with a job
 *  that is over (its worker lost; the code_jobs sweep ended the job); or free (or lost) with a pod that died — the
 *  cluster's listing (`podStates`) says it stopped, or no longer lists it. Each is decided and ended in ONE statement
 *  under the rows' locks (one clock for every cutoff), so a call that takes the container meanwhile is never cut. Its
 *  end, for the last call's idle: when its pod stopped if it died (no idle past it; a pod the cluster no longer lists
 *  charges none), else now. `jobLive`: for the in-process rows (a job still live in this process is never lost).
 *  Returns how many ended. */
export async function sweepCodeContainers(deletePod: (pod: string) => Promise<void>, jobLive: (id: string) => boolean, now = Date.now(), podStates?: () => Promise<Map<string, { phase: string; stoppedAt: number | null }> | null>): Promise<number> {
  const pods: (string | null)[] = [];
  // One cluster listing (each sweep, the tick's and housekeeping's), only when a container holds a pod. The cluster
  // not answering: no pod is judged (at most the idle allowance is charged, as without it). A pod named less than a
  // minute before the listing is not judged (it may not be listed yet).
  let listing: Map<string, { phase: string; stoppedAt: number | null }> | null = null;
  let asOf = Date.now();
  if (podStates && [...(await liveContainerPods()).values()].some((c) => c.pod)) {
    // Taken on the database's clock (pod_at is written on it): a scheduler clock ahead never makes a new pod look old.
    asOf = databaseEnabled() ? new Date(((await ormRequired().execute(sql`SELECT clock_timestamp() AS t`)).rows[0] as { t: Date | string }).t).getTime() : Date.now();
    listing = await podStates().catch(() => null);
  }
  // Each listed pod: its stop (ms), or -1 while it runs; a pod not in it is gone.
  const stopOf = (p: { phase: string; stoppedAt: number | null }) => (p.phase === "Failed" || p.phase === "Succeeded" || p.stoppedAt !== null ? p.stoppedAt ?? asOf : -1);
  // Then the last call's idle in each container whose next call is over is closed (to that call's send, or its pod's
  // stop if earlier), so a lost one is judged below with nothing open behind it.
  const stops = listing ? Object.fromEntries([...listing].map(([k, v]) => [k, stopOf(v)])) : null;
  await closeSentTails(stops, listing ? asOf - 60_000 : null).catch((err) => opsError("code_container.tail_failed", err));
  if (!databaseEnabled()) {
    for (const c of [...mem.values()]) {
      // Ended containers are kept a day (a late request naming one is told it ended), then gone.
      if (c.state === "ended" && !c.tailJob && (c.endedAt ?? 0) < now - 86_400_000) mem.delete(c.id);
      if (c.state !== "live") continue;
      const free = !c.busyJob;
      // Read at this moment (no await between it and the container's own fields: a release, a new call, cannot slip in).
      const busy = c.busyJob ? memJob(c.busyJob) : null;
      // A container whose last call's idle is still open behind a sent call waits for it to be closed (above).
      if (c.busyJob && c.tailJob && c.tailJob !== c.busyJob && busy?.sentAt) continue;
      // Idle with a pod or none (made and never called, or its pod dropped): either way it holds a place.
      const idle = free && (c.lastEndAt ?? c.createdAt) < now - CONTAINER_IDLE_S * 1000;
      const old = free && c.podAt && c.podAt <= now - (CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S) * 1000;
      // Lost: its job is over (read now, not from a list made before the listing) and no worker here runs it.
      const lost = !!c.busyJob && !jobLive(c.busyJob) && (!busy || isFinal(busy.state));
      // A pod the cluster says stopped is judged at once; one it does not list, only a minute after it was named.
      const listed = listing && c.podName ? listing.get(c.podName) : undefined;
      const dead = !!listing && !!c.podName && (free || lost) && (listed ? stopOf(listed) >= 0 : !!c.podAt && c.podAt < asOf - 60_000);
      if (!(idle || old || lost || dead || c.expiresAt <= now)) continue;
      const done = lost && busy?.state === "done" && busy.settledAt === null && busy.finishedAt && busy.result && !busy.cancelRequested && !(busy.result as { cut?: boolean }).cut ? busy : null;
      if (done) Object.assign(c, { tailJob: done.id, lastEndAt: done.finishedAt });
      // The named idle's start: the lost call's end only when it became the last (done), else where it began.
      const base = c.lastEndAt ?? c.createdAt;
      const stopAt = dead ? (listed ? stopOf(listed) : base) : null;
      // The stop bound goes in with the end itself (no moment where the end is seen unbounded).
      pods.push(await endContainer(c.id, stopAt).catch((err) => (opsError("code_container.end_failed", err), null)));
    }
  } else {
    // Ended containers are kept a day (a late request naming one is told it ended), then gone.
    await ormRequired().execute(sql`DELETE FROM code_containers WHERE state = 'ended' AND tail_job IS NULL AND ended_at < now() - interval '1 day'`).catch((err) => opsError("code_container.prune_failed", err));
    const L = listing ? JSON.stringify(Object.fromEntries([...listing].map(([k, v]) => [k, stopOf(v)]))) : null;
    const lostSql = sql`(c.busy_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM code_jobs j WHERE j.id = c.busy_job
                AND (j.state IN ('holding', 'queued', 'running', 'sent') OR j.finished_at > now() - make_interval(secs => ${LOST_GRACE_S}))))`;
    // A pod the cluster says stopped is judged at once; one it does not list, only a minute after it was named.
    const deadSql = sql`(${L}::jsonb IS NOT NULL AND c.pod_name IS NOT NULL
                AND (CASE WHEN ${L}::jsonb ? c.pod_name THEN (${L}::jsonb ->> c.pod_name)::float8 >= 0 ELSE c.pod_at < ${new Date(asOf - 60_000)} END))`;
    const r = await ormRequired().execute(sql`
      WITH due AS (
        SELECT c.id, c.pod_name, bj.id AS done_job, bj.finished_at AS done_at,
          -- Its pod died (free, or its worker lost): its end is the pod's stop; a pod no longer listed, its last end.
          ((c.busy_job IS NULL OR ${lostSql}) AND ${deadSql}) AS dead,
          CASE WHEN ${L}::jsonb ? c.pod_name THEN to_timestamp((${L}::jsonb ->> c.pod_name)::float8 / 1000) END AS stop_at,
          -- The idle being charged began at the lost call's end only when that call becomes the last (done_job); else
          -- where the named idle began (a call lost before it sent never moves it).
          coalesce(bj.finished_at, c.last_end_at, c.created_at) AS base,
          -- A lost call that never sent but learned where the idle ended (its pod's stop, kept with its outcome when the
          -- container's own end could not be written): that bound, before any guess.
          CASE WHEN ${lostSql} THEN (SELECT k.idle_end_at FROM code_jobs k WHERE k.id = c.busy_job AND k.sent_at IS NULL) END AS kept_end
        FROM code_containers c
        -- A lost worker's call that is done (its outcome written, the container never freed): its idle since is charged.
        -- Not a cut one (its pod was deleted when its stream broke, so no idle came after it), nor a cancelled one (its
        -- output, and with it whether it was cut, is not kept).
        LEFT JOIN code_jobs bj ON bj.id = c.busy_job AND bj.state = 'done' AND bj.settled_at IS NULL
          AND bj.result IS NOT NULL AND NOT bj.cancel_requested AND NOT coalesce((bj.result->>'cut')::boolean, false)
        WHERE c.state = 'live'
          -- Its last call's idle still open behind a sent call: closed first (closeSentTails), never ended over it.
          AND NOT (c.tail_job IS NOT NULL AND c.tail_job <> c.busy_job AND EXISTS (SELECT 1 FROM code_jobs s WHERE s.id = c.busy_job AND s.sent_at IS NOT NULL))
          AND (
          c.expires_at <= now()
          OR (c.busy_job IS NULL AND coalesce(c.last_end_at, c.created_at) < now() - make_interval(secs => ${CONTAINER_IDLE_S}))
          OR (c.busy_job IS NULL AND c.pod_at <= now() - make_interval(secs => ${CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S}))
          -- Lost: its job is over and a while ago (a worker writes the outcome, then frees the container, in two steps).
          OR ${lostSql}
          OR ((c.busy_job IS NULL OR ${lostSql}) AND ${deadSql}))
        ORDER BY c.id LIMIT 500 FOR UPDATE OF c SKIP LOCKED)
      UPDATE code_containers c SET state = 'ended', busy_job = NULL, pod_name = NULL, pod_ip = NULL, token_sealed = NULL, pod_at = NULL,
        ended_at = CASE WHEN due.kept_end IS NOT NULL THEN least(now(), greatest(due.base, due.kept_end))
          WHEN due.dead THEN least(now(), greatest(due.base, coalesce(due.stop_at, due.base))) ELSE now() END,
        tail_job = coalesce(due.done_job, c.tail_job), last_end_at = coalesce(due.done_at, c.last_end_at)
      FROM due WHERE c.id = due.id RETURNING due.pod_name`).catch((err) => (opsError("code_container.sweep_failed", err), { rows: [] }));
    for (const row of r.rows as { pod_name: string | null }[]) pods.push(row.pod_name);
  }
  // Eight at a time: a slow delete never holds the rest. Not deleted: the pod sweep deletes it (its container is no
  // longer live) on its next pass. First: the charges below are fixed by each container's end, the pods are not.
  const todo = pods.filter((p): p is string => !!p);
  await Promise.all(Array.from({ length: Math.min(8, todo.length) }, async () => {
    for (let p = todo.shift(); p; p = todo.shift()) await deletePod(p).catch((err) => opsError("code_container.pod_delete_failed", err));
  }));
  // The idle after each ended container's last call, to its end: charged to that call (and any left by a crash).
  await closeEndedTails().catch((err) => opsError("code_container.tail_failed", err));
  return pods.length;
}


/** The live containers' pods, for the pod sweep (a container's pod carries the container's id as its code-job label):
 *  a pod is kept only when its container is live and names it, or names none and is busy (its pod being made). */
export async function liveContainerPods(): Promise<Map<string, { pod: string | null; busy: boolean }>> {
  if (!databaseEnabled()) return new Map([...mem.values()].filter((c) => c.state === "live").map((c) => [c.id, { pod: c.podName, busy: !!c.busyJob }]));
  const r = await ormRequired().execute(sql`SELECT id, pod_name, busy_job FROM code_containers WHERE state = 'live'`);
  return new Map((r.rows as { id: string; pod_name: string | null; busy_job: string | null }[]).map((x) => [x.id, { pod: x.pod_name, busy: !!x.busy_job }]));
}
export const keepContainerPod = (boxes: Map<string, { pod: string | null; busy: boolean }>, label: string, name: string): boolean => {
  const c = boxes.get(label);
  return !!c && (c.pod === name || (c.busy && c.pod === null));
};

/** A team's live containers that hold a pod's room: with a pod, or busy (making one). */
export async function containersHoldingRoom(tenant: string, q?: Q): Promise<{ id: string; size: CodeSize; pod: string | null; podAt: number | null }[]> {
  if (!databaseEnabled()) return [...mem.values()].filter((c) => c.tenant === tenant && c.state === "live" && (c.podName || c.busyJob)).map((c) => ({ id: c.id, size: c.size, pod: c.podName, podAt: c.podAt }));
  const r = await (q ?? ormRequired()).execute(sql`SELECT id, size, pod_name AS pod, pod_at FROM code_containers WHERE tenant = ${tenant} AND state = 'live' AND (pod_name IS NOT NULL OR busy_job IS NOT NULL)`);
  return (r.rows as { id: string; size: CodeSize; pod: string | null; pod_at: Date | string | null }[]).map((x) => ({ id: x.id, size: x.size, pod: x.pod, podAt: x.pod_at ? ms(x.pod_at) : null }));
}

/** Whether a finished call's idle after it is still being counted (its hold not to be settled yet). */
export async function isTailPending(jobId: string): Promise<boolean> {
  if (!databaseEnabled()) return [...mem.values()].some((c) => c.tailJob === jobId);
  const r = await ormRequired().execute(sql`SELECT 1 FROM code_containers WHERE tail_job = ${jobId} LIMIT 1`);
  return r.rows.length > 0;
}

/** In-process only, synchronous: whether any container names this job, as running in it or as its last call. */
export function containerHoldsJobMem(jobId: string): boolean {
  return [...mem.values()].some((c) => c.busyJob === jobId || c.tailJob === jobId);
}

/** Whether a container still names this job as the one running in it. */
export async function busyContainerOf(jobId: string): Promise<boolean> {
  if (!databaseEnabled()) return [...mem.values()].some((c) => c.busyJob === jobId);
  const r = await ormRequired().execute(sql`SELECT 1 FROM code_containers WHERE busy_job = ${jobId} LIMIT 1`);
  return r.rows.length > 0;
}

/** An ended container's tail (the idle after its last call, to the container's end): charged to that call, then
 *  cleared. Locks the tail's job row first, then the container's, the order a team's deletion takes them in, so the
 *  two never deadlock. The tail's id, or null when there was nothing to close. */
async function closeTail(id: string, skipLocked = false): Promise<string | null> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || !c.tailJob || c.state !== "ended") return null;
    const tail = c.tailJob;
    c.tailJob = null;
    await chargeTail(tail, c.lastEndAt ? ((c.endedAt ?? Date.now()) - c.lastEndAt) / 1000 : 0);
    return tail;
  }
  return ormRequired().transaction(async (t): Promise<string | null> => {
    const peek = (await t.execute(sql`SELECT tail_job FROM code_containers WHERE id = ${id}`)).rows as { tail_job: string | null }[];
    const tail = peek[0]?.tail_job;
    if (!tail) return null;
    // The sweep's: a row someone holds is left for the next pass, never waited on.
    const lock = sql.raw(skipLocked ? "FOR UPDATE SKIP LOCKED" : "FOR UPDATE");
    if (!(await t.execute(sql`SELECT 1 FROM code_jobs WHERE id = ${tail} ${lock}`)).rows.length) return null;
    const r = await t.execute(sql`
      SELECT tail_job, state, extract(epoch FROM coalesce(ended_at, now()) - last_end_at)::float8 AS idle_s
      FROM code_containers WHERE id = ${id} ${lock}`);
    const row = (r.rows as { tail_job: string | null; state: ContainerState; idle_s: number | null }[])[0];
    if (!row || row.tail_job !== tail || row.state !== "ended") return null;
    await chargeTail(tail, Number(row.idle_s ?? 0), t);
    await t.execute(sql`UPDATE code_containers SET tail_job = NULL WHERE id = ${id}`);
    return tail;
  });
}

/** The container's busy call went out (its sent_at; with `onlyOver`, only once that call is over, when its send can
 *  no longer be taken back — the worker's own calls pass false, after its decision): the idle after the last call ended
 *  there, charged to that call, which is then no longer named (and is settled). The idle is measured on the database's
 *  clock from that call's end to this one's send, so a call taken back before it went never moves it. Locks the tail's
 *  job row first, then the container's (a team's deletion's order). The tail's id, or null when none was due. */
export async function closeTailBeforeNext(id: string, onlyOver: boolean, busy: string | null = null, stops: Record<string, number> | null = null, skipLocked = false, missingBefore: number | null = null): Promise<string | null> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || !c.tailJob || !c.busyJob || c.busyJob === c.tailJob || !c.lastEndAt || (busy !== null && c.busyJob !== busy)) return null;
    // Read at this moment, with the container's fields above (an end recorded meanwhile cannot be overtaken).
    const next = memJob(c.busyJob);
    if (!next?.sentAt || (onlyOver && !isFinal(next.state))) return null;
    const tail = c.tailJob;
    c.tailJob = null;
    // A pod the cluster says stopped before that send: the idle ended at its stop. One it no longer lists (named before
    // `missingBefore`): gone, when unknown — no idle charged past the last call's end.
    const listedStop = stops && c.podName ? stops[c.podName] : undefined;
    // A next call that ran (its result kept) proves the pod alive at its send: no fallback then.
    // A stop (whole seconds, another clock) never cuts the idle before a call that ran.
    const stop = listedStop !== undefined ? (listedStop >= 0 && !next.result ? listedStop : Infinity)
      : stops && c.podName && missingBefore !== null && c.podAt !== null && c.podAt < missingBefore && !next.result ? c.lastEndAt : Infinity;
    await chargeTail(tail, (Math.min(next.sentAt, Math.max(c.lastEndAt, stop)) - c.lastEndAt) / 1000);
    return tail;
  }
  const S = stops ? JSON.stringify(stops) : null;
  return ormRequired().transaction(async (t): Promise<string | null> => {
    const peek = (await t.execute(sql`SELECT tail_job FROM code_containers WHERE id = ${id} AND busy_job IS NOT NULL AND busy_job IS DISTINCT FROM tail_job`)).rows as { tail_job: string | null }[];
    const tail = peek[0]?.tail_job;
    if (!tail) return null;
    // The sweep's: a row someone holds (a deletion, a worker) is left for the next pass, never waited on.
    const got = await t.execute(skipLocked ? sql`SELECT 1 FROM code_jobs WHERE id = ${tail} FOR UPDATE SKIP LOCKED` : sql`SELECT 1 FROM code_jobs WHERE id = ${tail} FOR UPDATE`);
    if (!got.rows.length) return null;
    const r = await t.execute(sql`
      SELECT c.tail_job, extract(epoch FROM (least(b.sent_at, greatest(c.last_end_at,
          -- The boundary the next call's worker learned and kept with its outcome comes first.
          coalesce(b.idle_end_at, CASE
            -- A stop (whole seconds, another clock) never cuts the idle before a call that ran (seconds charged).
            WHEN ${S}::jsonb ? c.pod_name THEN CASE WHEN (${S}::jsonb ->> c.pod_name)::float8 >= 0 AND b.result IS NULL AND coalesce(b.charged_secs, 0) = 0
              THEN to_timestamp((${S}::jsonb ->> c.pod_name)::float8 / 1000) END
            -- Not listed, and named before the listing's minute: gone, when unknown (no idle past the last call's end).
            -- (Unless the next call ran — seconds charged, a cancelled one's too, whose output is not kept: the pod was
            -- alive at its send.)
            WHEN ${S}::jsonb IS NOT NULL AND c.pod_name IS NOT NULL AND c.pod_at < ${missingBefore === null ? null : new Date(missingBefore)}::timestamptz AND b.result IS NULL AND coalesce(b.charged_secs, 0) = 0 THEN c.last_end_at
          END, b.sent_at))) - c.last_end_at))::float8 AS idle_s
        FROM code_containers c
      JOIN code_jobs b ON b.id = c.busy_job AND b.sent_at IS NOT NULL AND (NOT ${onlyOver} OR b.state IN ('done', 'failed', 'unknown', 'cancelled'))
      WHERE c.id = ${id} AND c.busy_job IS DISTINCT FROM c.tail_job AND (${busy}::text IS NULL OR c.busy_job = ${busy}) FOR UPDATE OF c ${sql.raw(skipLocked ? "SKIP LOCKED" : "")}`);
    const row = (r.rows as { tail_job: string | null; idle_s: number | null }[])[0];
    if (!row || row.tail_job !== tail) return null;
    await chargeTail(tail, Number(row.idle_s ?? 0), t);
    await t.execute(sql`UPDATE code_containers SET tail_job = NULL WHERE id = ${id}`);
    return tail;
  });
}

/** Containers busy with a call that went out and is over (its worker lost, or between its outcome and its release)
 *  whose last call's idle is still named: closed. A call still running keeps it named until it ends. */
export async function closeSentTails(stops: Record<string, number> | null = null, missingBefore: number | null = null): Promise<number> {
  const ids = !databaseEnabled()
    ? [...mem.values()].filter((c) => c.tailJob && c.busyJob && c.tailJob !== c.busyJob).map((c) => c.id)
    : ((await ormRequired().execute(sql`
        SELECT c.id FROM code_containers c JOIN code_jobs b ON b.id = c.busy_job
        WHERE c.tail_job IS NOT NULL AND c.tail_job <> c.busy_job AND b.sent_at IS NOT NULL AND b.state IN ('done', 'failed', 'unknown', 'cancelled') LIMIT 500`)).rows as { id: string }[]).map((x) => x.id);
  let n = 0;
  for (const id of ids) if (await closeTailBeforeNext(id, true, null, stops, true, missingBefore).catch((err) => (opsError("code_container.tail_failed", err), null))) n++;
  return n;
}

/** Ended containers whose last call's idle is not charged yet: charged to it, from that call's end to the container's
 *  end (at most CONTAINER_IDLE_S), once each. */
export async function closeEndedTails(): Promise<number> {
  let n = 0;
  const ids = !databaseEnabled()
    ? [...mem.values()].filter((c) => c.state === "ended" && c.tailJob).map((c) => c.id)
    : ((await ormRequired().execute(sql`SELECT id FROM code_containers WHERE state = 'ended' AND tail_job IS NOT NULL LIMIT 500`)).rows as { id: string }[]).map((x) => x.id);
  for (const id of ids) if (await closeTail(id, true).catch((err) => (opsError("code_container.tail_failed", err), null))) n++;
  return n;
}

/** The ids of live containers. */
export async function liveCodeContainerIds(): Promise<Set<string>> {
  if (!databaseEnabled()) return new Set([...mem.values()].filter((c) => c.state === "live").map((c) => c.id));
  const r = await ormRequired().execute(sql`SELECT id FROM code_containers WHERE state = 'live'`);
  return new Set((r.rows as { id: string }[]).map((x) => x.id));
}

/** An account being deleted: its containers end (its pods go with the account's code pods). */
export async function endTenantContainers(tenant: string, q?: Q): Promise<void> {
  if (!databaseEnabled()) {
    for (const c of mem.values()) if (c.tenant === tenant && c.state === "live") Object.assign(c, { state: "ended", busyJob: null, endedAt: idleEndMem(c), podName: null, podIp: null, tokenSealed: null, podAt: null });
    return;
  }
  await (q ?? ormRequired()).execute(sql`
    UPDATE code_containers c SET state = 'ended', busy_job = NULL, ended_at = ${IDLE_END_SQL}, pod_name = NULL, pod_ip = NULL, token_sealed = NULL, pod_at = NULL
    WHERE tenant = ${tenant} AND state = 'live'`);
}

/** For tests: change a container's row as time or a lost worker would. */
export function patchContainerForTests(id: string, patch: Partial<CodeContainer>): void {
  const c = mem.get(id);
  if (c) Object.assign(c, patch);
}
