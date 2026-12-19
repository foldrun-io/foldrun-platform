// Git push delivery and fan-out are a single commit. Serialize receipt per
// connection so the job sequence is also the order pushes were accepted.
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { listWorkspaceNames } from "../../foldrun-core/src/store.ts";
import { databaseEnabled, ormRequired, tx, tryNamedLock } from "./db.ts";
import { repoConnections, gitlabRepoHooks as hooks, repoDeliveries, repoPushJobs as jobs } from "./schema.ts";
import type { RepoConnection } from "./repo-connections.ts";
import { readRepoLink, type RepoLink } from "./repo-links.ts";
import { setting } from "./settings.ts";

export type PushJob = typeof jobs.$inferSelect;
export const RUN_WAIT_MS = 30 * 60_000;
export interface Push {
  repoId: string;
  repo: string;
  ref: string;
  sha: string;
  pusher: string;
  delivery: string;
  fingerprint: string;
}
export function requirePushDatabase() {
  if (!databaseEnabled()) throw Object.assign(new Error("Deploy on push requires Postgres on this install"), { status: 409 });
}
export function samePushLink(job: PushJob, link: RepoLink | null) {
  return !!link && link.connectionId === job.connectionId && link.repoId === job.repoId && link.linkedAt === job.linkedAt
    && link.branch === job.branch && (link.path ?? "") === job.folder && (job.manual || link.deployOnPush !== false);
}
export async function receivePush(conn: RepoConnection, push: Push) {
  const branch = push.ref.startsWith("refs/heads/") ? push.ref.slice(11) : null;
  const deleted = /^0+$/.test(push.sha);
  const targets = branch && !conn.suspendedAt ? listWorkspaceNames(conn.tenant).flatMap(name => {
    const link = readRepoLink(conn.tenant, name);
    return link?.connectionId === conn.id && link.repoId === push.repoId && link.branch === branch && link.deployOnPush !== false ? [{ name, link }] : [];
  }) : [];
  if (targets.length && !deleted) requirePushDatabase();
  if (!databaseEnabled()) {
    const { recordRepoDelivery } = await import("./repo-connections.ts");
    const first = await recordRepoDelivery({ key: push.delivery, tenant: conn.tenant, connectionId: conn.id, event: "push", action: null, repo: push.repo, sha: push.sha, ref: push.ref });
    return { duplicate: !first, queued: 0, ...(deleted && { reason: "branch deleted" }) };
  }
  return tx(async db => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"repo-push:" + conn.id}, 0))`);
    const first = await db.insert(repoDeliveries).values({ key: push.delivery, fingerprint: conn.id + ":" + push.fingerprint, tenant: conn.tenant, connectionId: conn.id, event: "push", repo: push.repo, sha: push.sha, ref: push.ref }).onConflictDoNothing().returning({ key: repoDeliveries.key });
    if (!first.length) return { duplicate: true, queued: 0 };
    const rows = targets.map(({ name, link }) => ({
      tenant: conn.tenant, project: name, connectionId: conn.id, provider: conn.provider, repoId: link.repoId, repo: push.repo,
      status: deleted ? "ignored" : "queued", reason: deleted ? "Branch deleted" : null,
      branch: link.branch, folder: link.path ?? "", linkedAt: link.linkedAt, sha: push.sha, pusher: push.pusher, delivery: push.delivery,
    }));
    const inserted = rows.length ? await db.insert(jobs).values(rows).onConflictDoNothing().returning({ id: jobs.id }) : [];
    return { queued: deleted ? 0 : inserted.length, ...(deleted && { reason: "branch deleted" }) };
  });
}
export async function projectPushes(tenant: string, project: string) {
  requirePushDatabase();
  const link = readRepoLink(tenant, project);
  if (!link) return ormRequired().select().from(jobs).where(and(eq(jobs.tenant, tenant), eq(jobs.project, project), eq(jobs.provider, "foldrun"))).orderBy(desc(jobs.id)).limit(30);
  return ormRequired().select().from(jobs).where(and(eq(jobs.tenant, tenant), eq(jobs.project, project), eq(jobs.linkedAt, link.linkedAt))).orderBy(desc(jobs.id)).limit(30);
}
export async function retryPush(tenant: string, project: string, id: number, confirmDeletes: boolean) {
  requirePushDatabase();
  const db = ormRequired();
  const [prior] = await db.select().from(jobs).where(and(eq(jobs.tenant, tenant), eq(jobs.project, project), eq(jobs.id, id)));
  // Built-in git switched off (git.enabled): its pushes are not retried.
  if (prior?.provider === "foldrun" && !setting("git.enabled")) throw Object.assign(new Error("Built-in git is not enabled here"), { status: 409 });
  if (!prior || prior.status === "ignored" || !(prior.provider === "foldrun" ? !readRepoLink(tenant, project) : samePushLink({ ...prior, manual: true }, readRepoLink(tenant, project)))) throw Object.assign(new Error("No such commit on the current repository link"), { status: 404 });
  let confirmedRemoved: string[] | null = null;
  if (confirmDeletes) {
    let removed: unknown;
    try { removed = JSON.parse(prior.reason ?? "{}").removed; } catch { /* No deletion list. */ }
    if (!Array.isArray(removed) || !removed.every(p => typeof p === "string")) throw Object.assign(new Error("Retry once to review the current deletion list before confirming it"), { status: 409 });
    confirmedRemoved = removed;
  }
  const { id: _id, createdAt: _time, ...values } = prior;
  const [job] = await db.insert(jobs).values({ ...values, manual: true, status: "queued", waitingSince: null, retryAt: null, providerCheckId: null, reason: null, confirmedRemoved }).returning();
  return job;
}
export async function newerPush(job: PushJob, db: import("./db.ts").Db = ormRequired()) {
  if (job.manual) return false;
  const [row] = await db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.tenant, job.tenant), eq(jobs.project, job.project),
    eq(jobs.linkedAt, job.linkedAt), eq(jobs.manual, false), gt(jobs.id, job.id))).limit(1);
  return !!row;
}
// Receipt takes the same lock. The final authority check and synchronous
// swap linearize before or after a concurrent delivery, even across pods.
export async function applyCurrentPush<T>(job: PushJob, stale: Error, write: () => T): Promise<T> {
  return tx(async db => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"repo-push:" + job.connectionId}, 0))`);
    const [conn] = await db.select({ suspended: repoConnections.suspendedAt }).from(repoConnections)
      .where(and(eq(repoConnections.tenant, job.tenant), eq(repoConnections.id, job.connectionId))).for("share");
    const [claim] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, job.id)).for("update");
    if (!conn || conn.suspended || claim?.status !== "in_progress" || await newerPush(job, db)
      || !samePushLink(job, readRepoLink(job.tenant, job.project))) throw stale;
    return write();
  });
}
export async function saveProviderCheck(job: PushJob, id: number) {
  await ormRequired().update(jobs).set({ providerCheckId: String(id) }).where(eq(jobs.id, job.id));
}
export async function workPush(run: (job: PushJob) => Promise<{ status: string; reason?: string; sourceRace?: boolean; reportPending?: boolean }>) {
  const db = ormRequired();
  // Only a project's oldest job may run. Omit sleeping heads before the batch
  // limit, unless a newer automatic delivery can supersede one immediately.
  const heads = db.selectDistinctOn([jobs.tenant, jobs.project]).from(jobs)
    .where(sql`${jobs.status} IN ('queued','in_progress')`)
    .orderBy(jobs.tenant, jobs.project, jobs.id).as("heads");
  // With built-in git off (git.enabled), its queued pushes wait, in order,
  // until it is on again: paused, never dropped or run.
  const builtInPaused = !setting("git.enabled");
  const pending = await db.select({ id: heads.id, tenant: heads.tenant, project: heads.project }).from(heads)
    .where(sql`(${builtInPaused ? sql`${heads.provider} <> 'foldrun'` : sql`TRUE`}) AND (${heads.retryAt} IS NULL OR ${heads.retryAt} <= now() OR
      (NOT ${heads.manual} AND EXISTS (SELECT 1 FROM ${jobs} WHERE ${jobs.tenant} = ${heads.tenant}
        AND ${jobs.project} = ${heads.project} AND ${jobs.linkedAt} = ${heads.linkedAt}
        AND NOT ${jobs.manual} AND ${jobs.id} > ${heads.id})))`).orderBy(heads.id).limit(32);
  for (const { id, tenant, project } of pending) {
    const worked = await tryNamedLock("repo-deploy:" + JSON.stringify([tenant, project]), async lock => {
      const [job] = await db.select().from(jobs).where(and(eq(jobs.tenant, tenant), eq(jobs.project, project),
        sql`${jobs.status} IN ('queued','in_progress')`)).orderBy(jobs.id).limit(1);
      if (!job || job.id !== id) return;
      if (job.retryAt && job.retryAt.getTime() > Date.now() && !await newerPush(job)) return;
      // A lost process may have finished the filesystem swap. Never automatically
      // run its hooks or swap again. An editor can retry the recorded commit.
      if (job.status === "queued") await lock.query("UPDATE repo_push_jobs SET status = 'in_progress', retry_at = NULL WHERE id = $1", [job.id]);
      // A thrown error may follow a successful swap. Keep the durable claim
      // until a worker can read the revision and decide the outcome.
      let outcome;
      try { outcome = await run(job); }
      catch (err) {
        opsError("repo_push.job_failed", err, { tenant, project, job: job.id });
        return;
      }
      if (outcome.status === "queued") {
        // Start the budget on the first refusal. Space attempts 5–60 seconds
        // apart, and wake by the deadline even if the next interval is longer.
        await lock.query(`WITH wait AS (
          SELECT CASE WHEN reason = $2 THEN coalesce(waiting_since, now()) ELSE now() END AS since
          FROM repo_push_jobs WHERE id = $1
        ) UPDATE repo_push_jobs SET status = 'queued', reason = $2, waiting_since = wait.since,
          retry_at = least(CASE WHEN NOT $4 THEN wait.since + $3 * interval '1 millisecond' END,
            now() + least(interval '60 seconds', interval '5 seconds' + (now() - wait.since)))
          FROM wait WHERE id = $1`, [job.id, outcome.reason, RUN_WAIT_MS, !!outcome.sourceRace]);
        return true;
      }
      await lock.query("UPDATE repo_push_jobs SET status = $2, reason = $3, retry_at = CASE WHEN $4 THEN now() + interval '1 minute' END WHERE id = $1",
        [job.id, outcome.status, outcome.reason ?? null, !!outcome.reportPending]);
      return true;
    });
    if (worked) return;
  }
}

/** A terminal job with retry_at set is its own pending provider notification. */
export async function retryPushReports(send: (job: PushJob) => Promise<void>) {
  if (!databaseEnabled()) return;
  const db = ormRequired();
  const pending = sql`${jobs.status} NOT IN ('queued','in_progress') AND ${jobs.retryAt} <= now()`;
  const due = await db.select({ id: jobs.id }).from(jobs).where(pending).orderBy(jobs.retryAt).limit(8);
  for (const { id } of due) await tryNamedLock("push-report:" + id, async lock => {
    const [job] = await db.select().from(jobs).where(and(eq(jobs.id, id), pending));
    if (!job) return;
    try { await send(job); }
    catch {
      await lock.query("UPDATE repo_push_jobs SET retry_at = now() + interval '5 minutes' WHERE id=$1", [id]);
      return;
    }
    await lock.query("UPDATE repo_push_jobs SET retry_at=NULL WHERE id=$1", [id]);
  });
}

export async function hooksForConnection(connectionId: string) {
  return ormRequired().select().from(hooks).where(eq(hooks.connectionId, connectionId));
}
export async function hookById(id: string) {
  const [row] = await ormRequired().select().from(hooks).where(eq(hooks.id, id));
  return row;
}
export async function forgetHook(id: string) {
  await ormRequired().delete(hooks).where(eq(hooks.id, id));
}
export async function saveHook(row: typeof hooks.$inferInsert) {
  await ormRequired().insert(hooks).values(row).onConflictDoUpdate({ target: hooks.id, set: { hookId: row.hookId } });
}
