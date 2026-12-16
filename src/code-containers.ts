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
import { chargeTail, codeAtOnce, expireLateCodeJobs, getCodeJob, isFinal, liveOneCallJobs, memSentAt } from "./code-jobs.ts";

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
  const refused = (n: number) => ({ refused: { status: 429 as const, code: "too_many_requests" as const, limit: cap, message: `this team may hold ${cap} code sandbox${cap === 1 ? "" : "es"} at once (code_run at once: ${n} in use) — reuse a container, or wait for one to end` } });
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
    if (c && c.busyJob === job && !c.tailJob) Object.assign(c, { busyJob: null, lastEndAt: Date.now(), tailJob: job });
    return;
  }
  await ormRequired().execute(sql`UPDATE code_containers SET busy_job = NULL, last_end_at = now(), tail_job = ${job} WHERE id = ${id} AND busy_job = ${job} AND tail_job IS NULL`);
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
export async function endContainer(id: string): Promise<string | null> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || c.state !== "live") return null;
    const pod = c.podName;
    Object.assign(c, { state: "ended", busyJob: null, endedAt: idleEndMem(c), podName: null, podIp: null, tokenSealed: null, podAt: null });
    return pod;
  }
  // Its end, for its last call's idle (closeEndedTails): a call sent into it ended that idle at its send — the
  // boundary kept in the same write that clears the busy call, so the idle never runs over the next call's run.
  const r = await ormRequired().execute(sql`
    WITH old AS (SELECT pod_name FROM code_containers WHERE id = ${id} AND state = 'live' FOR UPDATE)
    UPDATE code_containers c SET state = 'ended', busy_job = NULL, ended_at = ${IDLE_END_SQL}, pod_name = NULL, pod_ip = NULL, token_sealed = NULL, pod_at = NULL
    FROM old WHERE c.id = ${id} RETURNING old.pod_name`);
  return (r.rows as { pod_name: string | null }[])[0]?.pod_name ?? null;
}

/** The sweep: a container ends, and its pod is deleted, when it is past its expiry; free and idle past
 *  CONTAINER_IDLE_S with a pod; free with a pod near its life (CONTAINER_POD_RETIRE_S); or busy with a job that is over
 *  (its worker lost; the code_jobs sweep ended the job). Each is decided and ended in one statement under the row's
 *  lock, so a call that takes the container meanwhile is never cut. `jobLive` is for the in-process rows alone.
 *  Returns how many ended. */
export async function sweepCodeContainers(deletePod: (pod: string) => Promise<void>, jobLive: (id: string) => boolean, now = Date.now(), podStates?: () => Promise<Map<string, { phase: string; stoppedAt: number | null }> | null>): Promise<number> {
  const pods: (string | null)[] = [];
  // Pods that died between calls first (each sweep, the tick's and housekeeping's): their containers end when the
  // pod stopped, so idle is charged only while a pod lived. One cluster listing, only when a container holds a pod.
  // First: the last call's idle in each container whose next call is over is closed (to its send), so a lost one is
  // judged below with nothing open behind it.
  await closeSentTails().catch((err) => opsError("code_container.tail_failed", err));
  // The cluster not answering: the sweep goes on (at most the idle allowance is charged, as without the check). The
  // check failing on what the cluster said: the sweep stops for this pass, so a pod known dead is never ended late.
  let reconciled = 0;
  if (podStates && [...(await liveContainerPods()).values()].some((c) => c.pod)) {
    const asOf = Date.now();
    const states = await podStates().catch(() => null);
    if (states) {
      let stop = false;
      reconciled = await reconcileContainerPods(states, deletePod, asOf).catch((err) => {
        opsError("code_container.reconcile_failed", err);
        stop = true;
        return Number((err as { ended?: number }).ended ?? 0);
      });
      if (stop) return reconciled;
    }
  }
  if (!databaseEnabled()) {
    for (const c of [...mem.values()]) {
      // Ended containers are kept a day (a late request naming one is told it ended), then gone.
      if (c.state === "ended" && !c.tailJob && (c.endedAt ?? 0) < now - 86_400_000) mem.delete(c.id);
      if (c.state !== "live") continue;
      const free = !c.busyJob;
      // Idle with a pod or none (made and never called, or its pod dropped): either way it holds a place.
      const idle = free && (c.lastEndAt ?? c.createdAt) < now - CONTAINER_IDLE_S * 1000;
      const old = free && c.podAt && c.podAt <= now - (CONTAINER_POD_LIFE_S - CONTAINER_POD_RETIRE_S) * 1000;
      const lost = c.busyJob && !jobLive(c.busyJob);
      // A container whose last call's idle is still open behind a sent call waits for it to be closed (above).
      if (c.busyJob && c.tailJob && c.tailJob !== c.busyJob && (await getCodeJob(c.busyJob).catch(() => null))?.sentAt) continue;
      if (lost) {
        // Its worker wrote the outcome and was lost before freeing it: the idle since that call ended is charged to it.
        const j = await getCodeJob(c.busyJob!).catch(() => null);
        if (j?.state === "done" && j.settledAt === null && j.finishedAt && j.result && !j.cancelRequested && !(j.result as { cut?: boolean }).cut) Object.assign(c, { tailJob: j.id, lastEndAt: j.finishedAt });
      }
      if (idle || old || lost || c.expiresAt <= now) pods.push(await endContainer(c.id).catch((err) => (opsError("code_container.end_failed", err), null)));
    }
  } else {
    // Ended containers are kept a day (a late request naming one is told it ended), then gone.
    await ormRequired().execute(sql`DELETE FROM code_containers WHERE state = 'ended' AND tail_job IS NULL AND ended_at < now() - interval '1 day'`).catch((err) => opsError("code_container.prune_failed", err));
    const r = await ormRequired().execute(sql`
      WITH due AS (
        SELECT c.id, c.pod_name, bj.id AS done_job, bj.finished_at AS done_at FROM code_containers c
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
          OR (c.busy_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM code_jobs j WHERE j.id = c.busy_job
                AND (j.state IN ('holding', 'queued', 'running', 'sent') OR j.finished_at > now() - make_interval(secs => ${LOST_GRACE_S})))))
        ORDER BY c.id LIMIT 500 FOR UPDATE OF c SKIP LOCKED)
      UPDATE code_containers c SET state = 'ended', busy_job = NULL, ended_at = now(), pod_name = NULL, pod_ip = NULL, token_sealed = NULL, pod_at = NULL,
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
  return pods.length + reconciled;
}

/** Free containers whose pod died between calls (OOM-killed, crashed, deleted): ended, at the moment it stopped, so
 *  the last call's idle is charged only while the pod lived. A pod the cluster no longer lists at all ends its
 *  container at its last call's end (no idle charged: when it went is unknown). `pods`: the cluster's listing, read at
 *  `asOf`; a pod named less than a minute before it is not judged (it may not be listed yet). Returns how many ended. */
export async function reconcileContainerPods(pods: Map<string, { phase: string; stoppedAt: number | null }>, deletePod: (pod: string) => Promise<void>, asOf = Date.now()): Promise<number> {
  const dead = (pod: string): { at: number | null } | null => {
    const p = pods.get(pod);
    if (!p) return { at: null };
    if (p.phase === "Failed" || p.phase === "Succeeded" || p.stoppedAt !== null) return { at: p.stoppedAt ?? asOf };
    return null;
  };
  const gone: string[] = [];
  // Free containers, and those whose call's worker was lost (its call over a while ago, no idle still open behind it):
  // a lost one's call becomes its last (its idle from its end, as the sweep's lost path does), bounded by the stop.
  const lostMem = async (c: CodeContainer) => {
    if (!c.busyJob || c.tailJob) return null;
    const j = await getCodeJob(c.busyJob).catch(() => null);
    return j && isFinal(j.state) && j.finishedAt && j.finishedAt < Date.now() - LOST_GRACE_S * 1000 ? j : null;
  };
  const rows = !databaseEnabled()
    ? [...mem.values()].filter((c) => c.state === "live" && c.podName && c.podAt && c.podAt < asOf - 60_000).map((c) => ({ id: c.id, pod: c.podName! }))
    : ((await ormRequired().execute(sql`
        SELECT c.id, c.pod_name AS pod FROM code_containers c
        WHERE c.state = 'live' AND c.pod_name IS NOT NULL AND c.pod_at < ${new Date(asOf - 60_000)}
          AND (c.busy_job IS NULL OR (c.tail_job IS NULL AND EXISTS (SELECT 1 FROM code_jobs j WHERE j.id = c.busy_job
            AND j.state NOT IN ('holding', 'queued', 'running', 'sent') AND j.finished_at < now() - make_interval(secs => ${LOST_GRACE_S}))))`)).rows as { id: string; pod: string }[]);
  let failed: unknown = null;
  for (const { id, pod } of rows) {
    if (failed) break;
    const d = dead(pod);
    if (!d) continue;
    // The end: when it stopped, never before the last call's end nor after now; unknown → the last call's end.
    if (!databaseEnabled()) {
      const c0 = mem.get(id);
      const lost = c0?.busyJob ? await lostMem(c0) : null;
      const c = mem.get(id);
      if (!c || c.state !== "live" || c.podName !== pod || (c.busyJob && (!lost || c.busyJob !== lost.id))) continue;
      const idleAfter = !!lost && lost.state === "done" && lost.settledAt === null && !!lost.result && !lost.cancelRequested && !(lost.result as { cut?: boolean }).cut;
      const from = lost?.finishedAt ?? c.lastEndAt ?? c.createdAt;
      Object.assign(c, { state: "ended", busyJob: null, endedAt: Math.min(Date.now(), Math.max(from, d.at ?? from)), podName: null, podIp: null, tokenSealed: null, podAt: null },
        lost ? { lastEndAt: lost.finishedAt, tailJob: idleAfter ? lost.id : c.tailJob } : {});
      gone.push(pod);
      continue;
    }
    const at = d.at === null ? null : new Date(d.at);
    const r = await ormRequired().execute(sql`
      WITH b AS (
        SELECT j.id, j.finished_at, (j.state = 'done' AND j.settled_at IS NULL AND j.result IS NOT NULL AND NOT j.cancel_requested
          AND NOT coalesce((j.result->>'cut')::boolean, false)) AS idle_after
        FROM code_containers c JOIN code_jobs j ON j.id = c.busy_job WHERE c.id = ${id}),
      base AS (SELECT coalesce((SELECT finished_at FROM b), c.last_end_at, c.created_at) AS t FROM code_containers c WHERE c.id = ${id})
      UPDATE code_containers c SET state = 'ended', busy_job = NULL, pod_name = NULL, pod_ip = NULL, token_sealed = NULL, pod_at = NULL,
        tail_job = CASE WHEN coalesce((SELECT idle_after FROM b), false) THEN (SELECT id FROM b) ELSE c.tail_job END,
        last_end_at = coalesce((SELECT finished_at FROM b), c.last_end_at),
        ended_at = least(now(), greatest((SELECT t FROM base), coalesce(${at}::timestamptz, (SELECT t FROM base))))
      WHERE c.id = ${id} AND c.state = 'live' AND c.pod_name = ${pod}
        AND (c.busy_job IS NULL OR (c.tail_job IS NULL AND EXISTS (SELECT 1 FROM code_jobs j WHERE j.id = c.busy_job
          AND j.state NOT IN ('holding', 'queued', 'running', 'sent') AND j.finished_at < now() - make_interval(secs => ${LOST_GRACE_S}))))`).catch((err) => ((failed = err), { rowCount: 0 }));
    if ((r.rowCount ?? 0) === 1) gone.push(pod);
  }
  // Those ended before a failure are finished all the same (their pods and charges): ended, they are not found again.
  // Eight at a time (as the sweep): a slow cluster never holds the rest of the sweep for minutes. Not deleted: the pod
  // sweep deletes it (its container no longer live).
  const todo = gone.filter((p) => pods.has(p));
  await Promise.all(Array.from({ length: Math.min(8, todo.length) }, async () => {
    for (let p = todo.shift(); p; p = todo.shift()) await deletePod(p).catch((err) => opsError("code_container.pod_delete_failed", err));
  }));
  if (gone.length) await closeEndedTails().catch((err) => opsError("code_container.tail_failed", err));
  if (failed) throw Object.assign(failed instanceof Error ? failed : new Error(String(failed)), { ended: gone.length });
  return gone.length;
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

/** Whether a container still names this job as the one running in it. */
export async function busyContainerOf(jobId: string): Promise<boolean> {
  if (!databaseEnabled()) return [...mem.values()].some((c) => c.busyJob === jobId);
  const r = await ormRequired().execute(sql`SELECT 1 FROM code_containers WHERE busy_job = ${jobId} LIMIT 1`);
  return r.rows.length > 0;
}

/** An ended container's tail (the idle after its last call, to the container's end): charged to that call, then
 *  cleared. Locks the tail's job row first, then the container's, the order a team's deletion takes them in, so the
 *  two never deadlock. The tail's id, or null when there was nothing to close. */
async function closeTail(id: string): Promise<string | null> {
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
    await t.execute(sql`SELECT 1 FROM code_jobs WHERE id = ${tail} FOR UPDATE`);
    const r = await t.execute(sql`
      SELECT tail_job, state, extract(epoch FROM coalesce(ended_at, now()) - last_end_at)::float8 AS idle_s
      FROM code_containers WHERE id = ${id} FOR UPDATE`);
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
export async function closeTailBeforeNext(id: string, onlyOver: boolean, busy: string | null = null): Promise<string | null> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || !c.tailJob || !c.busyJob || c.busyJob === c.tailJob || !c.lastEndAt || (busy !== null && c.busyJob !== busy)) return null;
    const next = await getCodeJob(c.busyJob);
    if (!next?.sentAt || (onlyOver && !isFinal(next.state))) return null;
    const tail = c.tailJob;
    c.tailJob = null;
    await chargeTail(tail, (next.sentAt - c.lastEndAt) / 1000);
    return tail;
  }
  return ormRequired().transaction(async (t): Promise<string | null> => {
    const peek = (await t.execute(sql`SELECT tail_job FROM code_containers WHERE id = ${id} AND busy_job IS NOT NULL AND busy_job IS DISTINCT FROM tail_job`)).rows as { tail_job: string | null }[];
    const tail = peek[0]?.tail_job;
    if (!tail) return null;
    await t.execute(sql`SELECT 1 FROM code_jobs WHERE id = ${tail} FOR UPDATE`);
    const r = await t.execute(sql`
      SELECT c.tail_job, extract(epoch FROM (b.sent_at - c.last_end_at))::float8 AS idle_s FROM code_containers c
      JOIN code_jobs b ON b.id = c.busy_job AND b.sent_at IS NOT NULL AND (NOT ${onlyOver} OR b.state IN ('done', 'failed', 'unknown', 'cancelled'))
      WHERE c.id = ${id} AND c.busy_job IS DISTINCT FROM c.tail_job AND (${busy}::text IS NULL OR c.busy_job = ${busy}) FOR UPDATE OF c`);
    const row = (r.rows as { tail_job: string | null; idle_s: number | null }[])[0];
    if (!row || row.tail_job !== tail) return null;
    await chargeTail(tail, Number(row.idle_s ?? 0), t);
    await t.execute(sql`UPDATE code_containers SET tail_job = NULL WHERE id = ${id}`);
    return tail;
  });
}

/** Containers busy with a call that went out and is over (its worker lost, or between its outcome and its release)
 *  whose last call's idle is still named: closed. A call still running keeps it named until it ends. */
export async function closeSentTails(): Promise<number> {
  const ids = !databaseEnabled()
    ? [...mem.values()].filter((c) => c.tailJob && c.busyJob && c.tailJob !== c.busyJob).map((c) => c.id)
    : ((await ormRequired().execute(sql`
        SELECT c.id FROM code_containers c JOIN code_jobs b ON b.id = c.busy_job
        WHERE c.tail_job IS NOT NULL AND c.tail_job <> c.busy_job AND b.sent_at IS NOT NULL AND b.state IN ('done', 'failed', 'unknown', 'cancelled') LIMIT 500`)).rows as { id: string }[]).map((x) => x.id);
  let n = 0;
  for (const id of ids) if (await closeTailBeforeNext(id, true).catch((err) => (opsError("code_container.tail_failed", err), null))) n++;
  return n;
}

/** Ended containers whose last call's idle is not charged yet: charged to it, from that call's end to the container's
 *  end (at most CONTAINER_IDLE_S), once each. */
export async function closeEndedTails(): Promise<number> {
  let n = 0;
  const ids = !databaseEnabled()
    ? [...mem.values()].filter((c) => c.state === "ended" && c.tailJob).map((c) => c.id)
    : ((await ormRequired().execute(sql`SELECT id FROM code_containers WHERE state = 'ended' AND tail_job IS NOT NULL LIMIT 500`)).rows as { id: string }[]).map((x) => x.id);
  for (const id of ids) if (await closeTail(id).catch((err) => (opsError("code_container.tail_failed", err), null))) n++;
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
