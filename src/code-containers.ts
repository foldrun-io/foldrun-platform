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

/** Seconds with no call before a container's pod is deleted (Anthropic: "about 5 minutes"). */
export const CONTAINER_IDLE_S = 300;
/** The longest one pod lives, outside the guest (activeDeadlineSeconds): past it the container ends. */
export const CONTAINER_POD_LIFE_S = 4 * 3600;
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
  token_sealed: string | null; busy_job: string | null; last_end_at: Date | string | null; created_at: Date | string; expires_at: Date | string; ended_at: Date | string | null;
};
const ms = (d: Date | string) => new Date(d).getTime();
const fromRow = (r: Row): CodeContainer => ({
  id: r.id, tenant: r.tenant, keyId: r.key_id, customer: r.customer, size: r.size, state: r.state, podName: r.pod_name, podIp: r.pod_ip, tokenSealed: r.token_sealed,
  busyJob: r.busy_job, lastEndAt: r.last_end_at ? ms(r.last_end_at) : null, createdAt: ms(r.created_at), expiresAt: ms(r.expires_at), endedAt: r.ended_at ? ms(r.ended_at) : null,
});

/** A new container, with no pod yet: the first call makes it. */
export async function createCodeContainer(o: { tenant: string; keyId: string | null; customer: string | null; size: CodeSize }, now = Date.now()): Promise<{ id: string; expiresAt: number }> {
  const id = newContainerId();
  if (!databaseEnabled()) {
    const expiresAt = now + CONTAINER_DAYS * 86_400_000;
    mem.set(id, { id, tenant: o.tenant, keyId: o.keyId, customer: o.customer, size: o.size, state: "live", podName: null, podIp: null, tokenSealed: null, busyJob: null, lastEndAt: null, createdAt: now, expiresAt, endedAt: null });
    return { id, expiresAt };
  }
  const r = await ormRequired().execute(sql`
    INSERT INTO code_containers (id, tenant, key_id, customer, size, state, created_at, expires_at)
    VALUES (${id}, ${o.tenant}, ${o.keyId}, ${o.customer}, ${JSON.stringify(o.size)}::jsonb, 'live', now(), now() + make_interval(days => ${CONTAINER_DAYS}))
    RETURNING expires_at`);
  return { id, expiresAt: ms((r.rows as { expires_at: Date }[])[0]!.expires_at) };
}

/** A team's container, as a request's `container` names it: null when it is not this team's or does not exist. */
export async function getCodeContainer(tenant: string, id: string): Promise<{ id: string; state: ContainerState; expiresAt: number; size: CodeSize } | null> {
  const c = await readContainer(id);
  if (!c || c.tenant !== tenant) return null;
  // Past its expiry it is ended whatever the sweep has done yet.
  return { id: c.id, state: c.state === "live" && c.expiresAt > Date.now() ? "live" : "ended", expiresAt: c.expiresAt, size: c.size };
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
    c.busyJob = job.id;
    return { take: true, hasPod: !!c.podName };
  }
  const q = t ?? ormRequired();
  const r = await q.execute(sql`SELECT *, expires_at <= now() AS expired FROM code_containers WHERE id = ${job.containerId} FOR UPDATE`);
  const row = (r.rows as (Row & { expired: boolean })[])[0];
  if (!row || row.tenant !== job.tenant) return { gone: "no such container" };
  if (row.state !== "live" || row.expired) return { gone: "the container has ended or expired" };
  if (row.busy_job && row.busy_job !== job.id) return { wait: true };
  await q.execute(sql`UPDATE code_containers SET busy_job = ${job.id} WHERE id = ${job.containerId}`);
  return { take: true, hasPod: !!row.pod_name };
}

/** A call's token for the container's pod: a fresh one for a new pod, sealed for its row. */
export function newContainerToken(tenant: string, id: string): { token: string; sealed: string } {
  const token = crypto.randomBytes(24).toString("base64url");
  return { token, sealed: sealFor(tenant, id, token) };
}
export function openContainerToken(c: Pick<CodeContainer, "tenant" | "id" | "tokenSealed">): string | null {
  if (!c.tokenSealed) return null;
  try {
    return openFor<string>(c.tenant, c.id, c.tokenSealed);
  } catch (err) {
    opsError("code_container.token_unopened", err, { tenant: c.tenant });
    return null;
  }
}

/** The pod just made for a container: written only while the job still holds it and it is live with no pod. */
export async function setContainerPod(id: string, job: string, pod: { name: string; ip: string; sealed: string }): Promise<boolean> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || c.state !== "live" || c.busyJob !== job || c.podName) return false;
    Object.assign(c, { podName: pod.name, podIp: pod.ip, tokenSealed: pod.sealed });
    return true;
  }
  const r = await ormRequired().execute(sql`
    UPDATE code_containers SET pod_name = ${pod.name}, pod_ip = ${pod.ip}, token_sealed = ${pod.sealed}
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
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (c && c.busyJob === job) Object.assign(c, { busyJob: null, lastEndAt: Date.now() });
    return;
  }
  await ormRequired().execute(sql`UPDATE code_containers SET busy_job = NULL, last_end_at = now() WHERE id = ${id} AND busy_job = ${job}`);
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

/** The container ends (its pod lost, broken, idle, past its life or expiry): nothing runs in it again. Its pod's name,
 *  for the caller to delete; null when it had none or was already ended. */
export async function endContainer(id: string): Promise<string | null> {
  if (!databaseEnabled()) {
    const c = mem.get(id);
    if (!c || c.state !== "live") return null;
    const pod = c.podName;
    Object.assign(c, { state: "ended", busyJob: null, endedAt: Date.now(), podName: null, podIp: null, tokenSealed: null });
    return pod;
  }
  const r = await ormRequired().execute(sql`
    WITH old AS (SELECT pod_name FROM code_containers WHERE id = ${id} AND state = 'live' FOR UPDATE)
    UPDATE code_containers c SET state = 'ended', busy_job = NULL, ended_at = now(), pod_name = NULL, pod_ip = NULL, token_sealed = NULL
    FROM old WHERE c.id = ${id} RETURNING old.pod_name`);
  return (r.rows as { pod_name: string | null }[])[0]?.pod_name ?? null;
}

/** The sweep: containers idle past CONTAINER_IDLE_S with a pod, past their pod's life, or past their expiry, end and
 *  their pods are deleted; a container whose busy job is over (its worker lost) ends too, its pod's state unknown.
 *  `jobLive`: whether a job id is still live. Returns how many ended. */
export async function sweepCodeContainers(deletePod: (pod: string) => Promise<void>, jobLive: (id: string) => boolean, now = Date.now()): Promise<number> {
  const due: string[] = [];
  if (!databaseEnabled()) {
    for (const c of mem.values()) {
      if (c.state !== "live") continue;
      const idle = !c.busyJob && c.podName && (c.lastEndAt ?? c.createdAt) < now - CONTAINER_IDLE_S * 1000;
      const lost = c.busyJob && !jobLive(c.busyJob);
      if (idle || lost || c.expiresAt <= now) due.push(c.id);
    }
  } else {
    const r = await ormRequired().execute(sql`
      SELECT id, busy_job FROM code_containers WHERE state = 'live' AND (
        expires_at <= now()
        OR (busy_job IS NULL AND pod_name IS NOT NULL AND coalesce(last_end_at, created_at) < now() - make_interval(secs => ${CONTAINER_IDLE_S}))
        OR busy_job IS NOT NULL) LIMIT 500`);
    for (const row of r.rows as { id: string; busy_job: string | null }[]) {
      // A busy container is due only when its job is over (the sweep of code_jobs ended a lost worker's job).
      if (row.busy_job && jobLive(row.busy_job)) continue;
      due.push(row.id);
    }
  }
  // Ended containers are kept a day (a late request naming one is told it ended), then gone.
  if (databaseEnabled()) await ormRequired().execute(sql`DELETE FROM code_containers WHERE state = 'ended' AND ended_at < now() - interval '1 day'`).catch((err) => opsError("code_container.prune_failed", err));
  let n = 0;
  for (const id of due) {
    const pod = await endContainer(id).catch((err) => (opsError("code_container.end_failed", err), null));
    n++;
    // Not deleted: the pod sweep deletes it (its container is no longer live) on its next pass.
    if (pod) await deletePod(pod).catch((err) => opsError("code_container.pod_delete_failed", err));
  }
  return n;
}

/** The ids of live containers, for the pod sweep (a container's pod carries its id as its code-job label). */
export async function liveCodeContainerIds(): Promise<Set<string>> {
  if (!databaseEnabled()) return new Set([...mem.values()].filter((c) => c.state === "live").map((c) => c.id));
  const r = await ormRequired().execute(sql`SELECT id FROM code_containers WHERE state = 'live'`);
  return new Set((r.rows as { id: string }[]).map((x) => x.id));
}

/** An account being deleted: its containers end (its pods go with the account's code pods). */
export async function endTenantContainers(tenant: string, q?: Q): Promise<void> {
  if (!databaseEnabled()) {
    for (const c of mem.values()) if (c.tenant === tenant && c.state === "live") Object.assign(c, { state: "ended", busyJob: null, endedAt: Date.now(), podName: null, podIp: null, tokenSealed: null });
    return;
  }
  await (q ?? ormRequired()).execute(sql`
    UPDATE code_containers SET state = 'ended', busy_job = NULL, ended_at = now(), pod_name = NULL, pod_ip = NULL, token_sealed = NULL
    WHERE tenant = ${tenant} AND state = 'live'`);
}

/** For tests: change a container's row as time or a lost worker would. */
export function patchContainerForTests(id: string, patch: Partial<CodeContainer>): void {
  const c = mem.get(id);
  if (c) Object.assign(c, patch);
}
