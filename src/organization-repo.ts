import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { s3Config, s3Request } from "../../foldrun-core/src/storage.ts";
import { ormRequired, tx, type Db } from "./db.ts";
import { setting } from "./settings.ts";
import { platformMarks, auditLog, organizationRepos as repos, organizationRepoOutbox as outbox, repoPushJobs } from "./schema.ts";

export type RepoHead = typeof repos.$inferSelect;
export async function organizationRepo(tenant: string): Promise<RepoHead> {
  const db = ormRequired();
  await db.insert(repos).values({ tenant, id: randomUUID() }).onConflictDoNothing();
  const [row] = await db.select().from(repos).where(eq(repos.tenant, tenant));
  if (!row) throw new Error("Organization repository unavailable");
  return row;
}

/** Every Organization has its repository (owner, 22 Dec 2026). Signup makes
 *  it; this makes it, at boot, for every Organization made before. The list is
 *  the database's (every Organization has a tenant key), never this pod's
 *  folders: a fresh pod's mirror is still empty at boot (22 Dec 2026, prod had
 *  43 Organizations and 0 repositories after the first backfill). One being
 *  deleted gets none. Returns how many were made. */
export async function ensureEveryOrganizationRepo(): Promise<number> {
  const made = await ormRequired().execute(sql`INSERT INTO organization_repos (tenant, id)
    SELECT k.tenant, gen_random_uuid()::text FROM tenant_keys k
    WHERE NOT EXISTS (SELECT 1 FROM organization_deletions d WHERE d.tenant = k.tenant)
    ON CONFLICT DO NOTHING`);
  return made.rowCount ?? 0;
}

function storage() {
  if (process.env.FOLDRUN_STORAGE_DRIVER !== "s3") return null;
  const cfg = s3Config();
  if (!cfg) throw new Error("Repository object storage unavailable");
  return { ...cfg, bucket: cfg.bucket + "-git" };
}

// An uploaded candidate must never make the live database pin noncurrent.
const bundleKey = (repo: RepoHead, file: string) => `organization-repos/${repo.id}/${file}.bundle`;
const retirement = (tenant: string, key: string) => ({ tenant, kind: "organization-git-retire", key });
function pinnedObject(repo: RepoHead) {
  const pin = repo.bundleVersion!;
  const split = /^object:([a-f0-9-]{36}):(.+)$/.exec(pin);
  return { key: bundleKey(repo, split?.[1] ?? "main"), version: split?.[2] ?? pin };
}

// DELETE without a version ID leaves the bytes as a noncurrent version.
// The database intent survives a crash or storage outage and is retried.
export async function retireGitBundles() {
  const cfg = storage();
  if (!cfg) return;
  await tx(async db => {
    const records = await db.select().from(platformMarks).where(and(eq(platformMarks.kind, "organization-git-retire"),
      lt(platformMarks.updatedAt, new Date(Date.now() - 60_000)))).limit(20).for("update", { skipLocked: true });
    for (const row of records) {
      const res = await s3Request(cfg, "DELETE", row.key, undefined, undefined, {}, AbortSignal.timeout(10000));
      if (!res.ok) throw new Error("Could not retire Git bundle");
      await db.delete(platformMarks).where(and(eq(platformMarks.kind, row.kind), eq(platformMarks.tenant, row.tenant), eq(platformMarks.key, row.key)));
    }
  });
}

// An organization deleted takes its Git history with it: its live pin is
// retired like a superseded one (its pending retirements are kept by
// deleteTenantMarks). On disk, rollback keeps the folder ID for a retry.
export async function deleteOrganizationRepos(tenant: string) {
  const cfg = storage();
  await tx(async db => {
    const rows = await db.delete(repos).where(eq(repos.tenant, tenant)).returning();
    await db.delete(outbox).where(eq(outbox.tenant, tenant));
    for (const repo of rows) {
      if (!cfg) await fs.rm(path.join(dataRoot(), ".organization-repos", repo.id), { recursive: true, force: true });
      if (cfg && repo.bundleVersion) await db.insert(platformMarks).values({ ...retirement(tenant, pinnedObject(repo).key), data: true }).onConflictDoNothing();
    }
  });
}

// A pin written before immutable objects names a version of main.bundle; a
// later write made it noncurrent, and the retention rule would expire it.
// Copy that version to its own object and repin, or retire the copy when a
// writer moved the row meanwhile. main.bundle itself is retired.
export async function repinLegacyBundle(repo: RepoHead, signal?: AbortSignal): Promise<"repinned" | "moved"> {
  if (!storage() || !repo.bundleVersion || repo.bundleVersion.startsWith("object:")) throw new Error("Not a legacy object storage pin");
  const bytes = await readBundle(repo, signal);
  const file = randomUUID();
  const copy = retirement(repo.tenant, bundleKey(repo, file));
  await ormRequired().insert(platformMarks).values({ ...copy, data: true });
  return tx(async db => {
    // The worker skips locked marks. A moved head leaves the copy for retirement.
    const intent = and(eq(platformMarks.tenant, copy.tenant), eq(platformMarks.kind, copy.kind), eq(platformMarks.key, copy.key));
    const [held] = await db.select({ key: platformMarks.key }).from(platformMarks).where(intent).for("update");
    if (!held) throw new RepoRace();
    const version = await writeBundle(repo, bytes, signal, file);
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-main:" + repo.tenant}, 0))`);
    const updated = await db.update(repos).set({ bundleVersion: version }).where(and(eq(repos.id, repo.id),
      eq(repos.generation, repo.generation), eq(repos.bundleVersion, repo.bundleVersion!))).returning({ id: repos.id });
    if (!updated.length) return "moved";
    await db.delete(platformMarks).where(intent);
    await db.insert(platformMarks).values({ ...retirement(repo.tenant, pinnedObject(repo).key), data: true }).onConflictDoNothing();
    return "repinned";
  });
}

export async function writeBundle(repo: RepoHead, bytes: Buffer, signal?: AbortSignal, objectId = randomUUID()) {
  const cfg = storage();
  if (cfg) {
    const result = await s3Request(cfg, "PUT", bundleKey(repo, objectId), bytes, "application/octet-stream", {}, signal);
    const version = result.headers.get("x-amz-version-id");
    if (!result.ok || !version || version === "null") throw new Error("Repository bundle needs versioned object storage");
    return "object:" + objectId + ":" + version;
  }
  const dir = path.join(dataRoot(), ".organization-repos", repo.id);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const version = randomUUID();
  const file = await fs.open(path.join(dir, version), "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally { await file.close(); }
  const parent = await fs.open(dir, "r");
  try { await parent.sync(); } finally { await parent.close(); }
  return version;
}

export async function readBundle(repo: RepoHead, signal?: AbortSignal) {
  if (!repo.bundleVersion || !repo.mainSha) throw new Error("Repository has no pinned bundle");
  const cfg = storage();
  if (!cfg) return fs.readFile(path.join(dataRoot(), ".organization-repos", repo.id, repo.bundleVersion));
  const { key, version } = pinnedObject(repo);
  const res = await s3Request(cfg, "GET", key, undefined, undefined, {}, signal, { query: { versionId: version } });
  if (!res.ok || res.headers.get("x-amz-version-id") !== version) throw new Error("Pinned repository bundle unavailable");
  return Buffer.from(await res.arrayBuffer());
}

/** Whether source is still on its way into main: queued outbox work, journal
 *  entries not yet applied, or — with Git on — edits made while it was off
 *  that catch-up has not queued yet (organization-git-behind). A push, land,
 *  fetch or linked-branch seed waits for all of them, so none is built on, or
 *  deploys over, a main that is behind. */
export async function pendingSource(tenant: string, db: Db = ormRequired()) {
  const behind = setting("git.enabled") ? sql`EXISTS (SELECT 1 FROM platform_marks WHERE tenant=${tenant} AND kind='organization-git-behind') OR` : sql``;
  const result = await db.execute<{ pending: boolean }>(sql`SELECT ${behind}
    EXISTS (SELECT 1 FROM organization_repo_outbox WHERE tenant=${tenant}) OR
    EXISTS (SELECT 1 FROM revision_journal WHERE tenant=${tenant} AND NOT aside
      AND NOT (entry ? 'baseRev') AND NOT (entry @> '{"fromOrganizationGit":true}'::jsonb)) AS pending`);
  return result.rows[0].pending;
}

export class RepoRace extends Error {
  constructor() { super("Organization main changed. Pull first, then retry."); }
}

// The caller holds the scope's source lock. Serialize the final head check
// and filesystem swap with publication of pushes and commit-backs.
export function withOrganizationMain<T>(base: RepoHead, apply: (db: Db) => Promise<T>) {
  return tx(async db => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-main:" + base.tenant}, 0))`);
    const [head] = await db.select().from(repos).where(eq(repos.tenant, base.tenant));
    if (head?.id !== base.id || head.generation !== base.generation || await pendingSource(base.tenant, db)) throw new RepoRace();
    return apply(db);
  });
}

export type ConflictPath = { path: string; base: string | null; ours: string | null; theirs: string | null };
export type LandAnswer = { sha: string; main: string; conflicts?: ConflictPath[] };
export interface LandRecord { ref: string; owner: string; answer: LandAnswer }

function mark(base: RepoHead, kind: string, ...parts: string[]) {
  return { tenant: base.tenant, kind, key: JSON.stringify([base.id, ...parts]) };
}

async function readMark(key: ReturnType<typeof mark>) {
  const [row] = await ormRequired().select({ data: platformMarks.data }).from(platformMarks).where(and(
    eq(platformMarks.tenant, key.tenant), eq(platformMarks.kind, key.kind), eq(platformMarks.key, key.key)));
  return row?.data;
}

export async function agentOwner(base: RepoHead, ref: string) {
  return await readMark(mark(base, "git-agent-owner", ref)) as string | undefined;
}

export async function submittedRef(base: RepoHead, owner: string, sha: string) {
  return await readMark(mark(base, "git-agent-sha", owner, sha)) as string | undefined;
}

export async function landReceipt(base: RepoHead, owner: string, sha: string) {
  return await readMark(mark(base, "git-land", owner, sha)) as LandAnswer | undefined;
}

export async function publishBundle(base: RepoHead, sha: string, bytes: Buffer, change: {
  actor: string; projects: string[]; outboxId?: number; localReceipt?: string; push?: boolean; proposal?: { ref: string; owner: string; sha: string }; land?: LandRecord;
}, signal?: AbortSignal) {
  const file = randomUUID();
  const candidate = storage() && retirement(base.tenant, bundleKey(base, file));
  if (candidate) await ormRequired().insert(platformMarks).values({ ...candidate, data: true });
  let version: string | undefined;
  const next = { generation: base.generation + 1, mainSha: sha, bytes: bytes.length };
  try {
    await tx(async db => {
      if (candidate) {
        // Hold the cleanup intent until commit. Rollback leaves it for the worker.
        const taken = await db.delete(platformMarks).where(and(eq(platformMarks.tenant, candidate.tenant),
          eq(platformMarks.kind, candidate.kind), eq(platformMarks.key, candidate.key))).returning({ key: platformMarks.key });
        if (!taken.length) throw new RepoRace();
        version = await writeBundle(base, bytes, signal, file);
      }
      // Deploy journals can acquire organization-source while applying a tree.
      // Take the publication lock first so a publisher cannot block that journal.
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-main:" + base.tenant}, 0))`);
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-source:" + base.tenant}, 0))`);
      if ((change.push || change.proposal || change.land) && await pendingSource(base.tenant, db)) throw new RepoRace();
      if (!candidate) {
        // Deletion takes the same row lock before removing the directory.
        const [live] = await db.select({ id: repos.id }).from(repos).where(eq(repos.id, base.id)).for("update");
        if (!live) throw new RepoRace();
        version = await writeBundle(base, bytes, signal, file);
      }
      const updated = await db.update(repos).set({ ...next, bundleVersion: version }).where(and(eq(repos.id, base.id),
        eq(repos.generation, base.generation), base.mainSha ? eq(repos.mainSha, base.mainSha) : isNull(repos.mainSha),
        base.bundleVersion ? eq(repos.bundleVersion, base.bundleVersion) : isNull(repos.bundleVersion))).returning({ id: repos.id });
      if (!updated.length) throw new RepoRace();
      if (candidate && base.bundleVersion) await db.insert(platformMarks).values({
        ...retirement(base.tenant, pinnedObject(base).key), data: true,
      });
      if (change.outboxId !== undefined) {
        const taken = await db.delete(outbox).where(and(eq(outbox.tenant, base.tenant), eq(outbox.id, change.outboxId))).returning({ id: outbox.id });
        if (!taken.length) throw new RepoRace();
        if (change.localReceipt) await db.update(platformMarks).set({ data: true }).where(and(eq(platformMarks.tenant, base.tenant), eq(platformMarks.kind, "organization-git-local"), eq(platformMarks.key, change.localReceipt)));
      }
      if (change.proposal) {
        const { ref, owner, sha: proposed } = change.proposal;
        await db.insert(platformMarks).values([
          { ...mark(base, "git-agent-owner", ref), data: owner },
          { ...mark(base, "git-agent-sha", owner, proposed), data: ref },
        ]).onConflictDoNothing();
      }
      if (change.land) {
        const { owner, answer } = change.land;
        await db.insert(platformMarks).values({ ...mark(base, "git-land", owner, answer.sha), data: answer });
      }
      if (change.push) {
        const delivery = (change.land ? "foldrun-land:" : "foldrun:") + base.id + ":" + next.generation;
        if (change.projects.length) await db.insert(repoPushJobs).values(change.projects.map(project => ({
          tenant: base.tenant, project, connectionId: base.id, provider: "foldrun", repoId: base.id,
          repo: base.tenant, branch: "main", folder: project === "@library" ? "" : "projects/" + project,
          linkedAt: base.id, sha, pusher: change.actor, delivery,
        })));
        await db.insert(auditLog).values({ tenant: base.tenant, actor: change.actor, action: change.land ? "repo.landed" : "repo.pushed",
          subject: base.tenant, detail: { source: "git", provider: "foldrun", sha, version, projects: change.projects } });
      }
    });
  } catch (err) {
    if (err instanceof RepoRace) throw err;
    const [current] = await ormRequired().select().from(repos).where(eq(repos.id, base.id));
    if (!version || current?.bundleVersion !== version) throw err;
  }
  return { ...base, ...next, bundleVersion: version! };
}
