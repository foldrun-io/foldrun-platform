import { setting } from "./settings.ts";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { accountDir, ensureAccountFiles, isPlatformPath, isRuntimeDataPath, listWorkspaceNames, listWorkspaceFiles, workspaceDir } from "../../foldrun-core/src/store.ts";
import { readRevisionLocal, snapshotAtLocal } from "../../foldrun-core/src/history.ts";
import { pgSync } from "./pg-sync.ts";
import { isSourcePath } from "../../foldrun-core/src/deploy.ts";
import { deployGeneration } from "../../foldrun-core/src/deploy-journal.ts";
import { deployFile, type DeployFile, fileBytes, isSkillAsset } from "../../foldrun-core/src/deploy-file.ts";
import { entriesNoFollow } from "../../foldrun-core/src/paths.ts";
import { LIBRARY_KINDS, LIBRARY_TEXT_EXT } from "../../foldrun-core/src/library.ts";
import { readRevisionDetail, snapshotFiles, syncTenantFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";
import { readPlain } from "../../foldrun-core/src/safe-open.ts";
import { ormRequired, tx } from "./db.ts";
import { platformMarks, organizationRepos, repoPushJobs, organizationRepoOutbox as outbox } from "./schema.ts";
import { gitLimit, PrivateGit, withGit } from "./git-rpc.ts";
import { organizationRepo, publishBundle, readBundle, type RepoHead } from "./organization-repo.ts";

function projectSource(rel: string) {
  return isSourcePath(rel) && !isPlatformPath(rel) && !isRuntimeDataPath(rel);
}

type Entry = { path: string; bytes: Buffer; executable?: boolean };
function* seedEntries(tenant: string): Generator<Entry> {
  const generation = deployGeneration(accountDir(tenant));
  ensureAccountFiles(tenant);
  const account = accountDir(tenant);
  const agents = fs.existsSync(path.join(account, "AGENTS.md")) ? "AGENTS.md" : "project.md";
  const read = (root: string, rel: string) => readPlain(path.join(root, rel), { root, noParentLinks: true, maxBytes: gitLimit("repo_bytes") });
  yield { path: "AGENTS.md", bytes: read(account, agents) };
  for (const kind of LIBRARY_KINDS) {
    const prefix = "library/" + kind;
    yield { path: prefix + "/.gitkeep", bytes: Buffer.alloc(0) };
    for (const rel of entriesNoFollow(path.join(account, prefix))) {
      const file = path.join(prefix, rel);
      if (!fs.lstatSync(path.join(account, file)).isFile() || (!LIBRARY_TEXT_EXT.test(rel) && !isSkillAsset(kind + "/" + rel))) continue;
      yield { path: file, bytes: read(account, file) };
    }
  }
  for (const project of listWorkspaceNames(tenant)) {
    const dir = workspaceDir(tenant, project);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid Project directory");
    const projectGeneration = deployGeneration(dir);
    const files = listWorkspaceFiles(tenant, project, { skillAssets: true, retiredScripts: "readable" }).filter(projectSource);
    if (!files.length) yield { path: "projects/" + project + "/.gitkeep", bytes: Buffer.alloc(0) };
    for (const rel of files) yield { path: "projects/" + project + "/" + rel, bytes: read(dir, rel), executable: !!(fs.statSync(path.join(dir, rel)).mode & 0o111) };
    if (projectGeneration !== deployGeneration(dir)) throw new Error("Project source changed while seeding");
  }
  if (generation !== deployGeneration(account)) throw new Error("Organization source changed while seeding");
}

async function stage(git: PrivateGit, entries: Iterable<Entry>) {
  const records: string[] = [];
  let bytes = 0;
  for (const entry of entries) {
    bytes += entry.bytes.length;
    if (bytes > gitLimit("repo_bytes") || records.length >= 100000) throw new Error("Source exceeds repository limits");
    const oid = (await git.command(["hash-object", "-w", "--stdin"], entry.bytes)).toString().trim();
    records.push((entry.executable ? "100755 " : "100644 ") + oid + "\t" + entry.path + "\0");
  }
  await git.command(["update-index", "-z", "--index-info"], Buffer.from(records.join("")));
}

async function commitIndex(git: PrivateGit, base: RepoHead, author: string, message: string) {
  const tree = (await git.command(["write-tree"])).toString().trim();
  const name = author.replace(/[<>\x00-\x1f\x7f]/g, " ").trim() || "Foldrun";
  const email = /^[^\s<>@]+@[^\s<>@]+$/.test(name) ? name : "git@localhost";
  const sha = (await git.command(["-c", "user.name=" + name, "-c", "user.email=" + email, "commit-tree", tree,
    ...(base.mainSha ? ["-p", base.mainSha] : []), "-m", message])).toString().trim();
  await git.command(["update-ref", "refs/heads/main", sha]);
  return sha;
}

// Built-in Git was off while Projects changed (organization-git-behind): queue
// each Project's head, and the removal of a folder whose Project is gone,
// behind anything already waiting, so the outbox worker brings main up to date.
async function catchUpMain(git: PrivateGit, base: RepoHead) {
  const tenant = base.tenant;
  const [behind] = await ormRequired().select({ tenant: platformMarks.tenant }).from(platformMarks)
    .where(and(eq(platformMarks.tenant, tenant), eq(platformMarks.kind, "organization-git-behind")));
  if (!behind) return;
  if ((await syncTenantFromHeads(tenant)).failed) throw new Error("Organization source unavailable");
  const live = new Set(listWorkspaceNames(tenant));
  const gone = (await git.command(["ls-tree", "-z", "--name-only", base.mainSha!, "projects/"])).toString().split("\0")
    .filter(Boolean).map(entry => entry.slice("projects/".length)).filter(project => !live.has(project));
  await tx(async db => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-source:" + tenant}, 0))`);
    const claimed = await db.delete(platformMarks).where(and(eq(platformMarks.tenant, tenant), eq(platformMarks.kind, "organization-git-behind"))).returning();
    if (!claimed.length) return;
    if (gone.length) await db.insert(outbox).values(gone.map(project => ({ tenant, project, revision: "move-away:" + randomUUID(), author: "system" })));
    await db.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
      SELECT tenant, workspace, revision_id, 'system' FROM workspace_heads WHERE tenant=${tenant} AND scope='workspace'
      ON CONFLICT (revision) DO NOTHING`);
  });
}

export async function loadOrganizationMain(git: PrivateGit, tenant: string) {
  let base = await organizationRepo(tenant);
  if (base.mainSha) {
    await git.restore(await readBundle(base, git.signal), base.mainSha);
    if (setting("git.enabled")) await catchUpMain(git, base);
  } else {
    if ((await syncTenantFromHeads(tenant)).failed) throw new Error("Organization source unavailable");
    await stage(git, seedEntries(tenant));
    const sha = await commitIndex(git, base, "Foldrun", "Initialize Organization repository");
    base = await publishBundle(base, sha, await git.bundle(), { actor: "Foldrun", projects: [] }, git.signal);
  }
  return base;
}

/** On a database install serving history from disk, save the exact source
 * with the outbox entry while the revision writer still holds its lock.
 * The receipt survives acknowledgment so replay of an intent stays idempotent. */
export function enqueueLocalRevision(tenant: string, project: string, id: string, by: string) {
  if (!setting("git.enabled")) return;
  const revision = "local:" + JSON.stringify([tenant, project, id]);
  const snapshot = snapshotAtLocal(tenant, project, id);
  if (!snapshot) throw new Error("Local source revision unavailable");
  const files = project === "@library" ? snapshot.map(f => ({ ...f, path: "library/" + f.path })) : snapshot.filter(f => projectSource(f.path));
  if (project === "@library") {
    const dir = accountDir(tenant);
    const file = path.join(dir, "AGENTS.md");
    if (fs.existsSync(file)) files.push(deployFile("AGENTS.md", readPlain(file, { root: dir, noParentLinks: true })));
  }
  const detail = readRevisionLocal(tenant, project, id);
  if (!detail) throw new Error("Local source revision unavailable");
  const changed = localChangedPaths(project, detail);
  pgSync([
    { text: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", values: ["organization-source:" + tenant] },
    { text: `WITH receipt AS (
        INSERT INTO platform_marks (tenant, kind, key, data) VALUES ($1,'organization-git-local',$3,$5::jsonb)
        ON CONFLICT DO NOTHING RETURNING key)
      INSERT INTO organization_repo_outbox (tenant,project,revision,author) SELECT $1,$2,key,$4 FROM receipt`,
      values: [tenant, project, revision, by, JSON.stringify({ files, changed })] },
  ]);
}

function localChangedPaths(project: string, detail: { files: { path: string }[] }) {
  return detail.files.map(f => project === "@library" && f.path !== "AGENTS.md" ? "library/" + f.path : f.path);
}

type SourceRevision = { files: DeployFile[]; changed?: string[] };
async function sourceFiles(tenant: string, project: string, revision: string, pendingPush: boolean): Promise<SourceRevision | null> {
  if (!revision.startsWith("local:")) {
    const files = await snapshotFiles(tenant, project, revision);
    if (!files) return null;
    if (!pendingPush) return { files };
    const detail = await readRevisionDetail(tenant, project, revision);
    if (!detail) throw new Error("Source revision unavailable");
    return { files, changed: detail.files.map(f => f.path) };
  }
  const [receipt] = await ormRequired().select({ data: platformMarks.data }).from(platformMarks).where(and(
    eq(platformMarks.tenant, tenant), eq(platformMarks.kind, "organization-git-local"), eq(platformMarks.key, revision)));
  const data = receipt?.data;
  // Older queued receipts carry only the snapshot. Recover the change list
  // from the recorded revision when an unapplied push needs it.
  if (Array.isArray(data)) {
    if (!pendingPush) return { files: data as DeployFile[] };
    const localId = JSON.parse(revision.slice("local:".length))[2];
    const detail = readRevisionLocal(tenant, project, localId);
    if (!detail) throw new Error("Local source revision unavailable");
    return { files: data as DeployFile[], changed: localChangedPaths(project, detail) };
  }
  if (!data || typeof data !== "object" || !("files" in data) || !Array.isArray(data.files)) return null;
  return data as SourceRevision;
}

// A queued push is already on main but absent from the live snapshot. Apply
// only the revision's edits to that tree, preserving unrelated pushed paths.
export async function stageSourceRevision(git: PrivateGit, project: string, files: DeployFile[], movedAway: boolean, changed?: string[]) {
  const prefix = project === "@library" ? "library/" : "projects/" + project + "/";
  await git.command(["read-tree", "refs/heads/main"]);
  const old = await git.command(["ls-files", "-z", "--", prefix, ...(project === "@library" ? ["AGENTS.md"] : [])]);
  const tracked = old.toString().split("\0").filter(Boolean);
  const edits = changed ? new Set(changed) : null;
  const relevant = (p: string) => !edits || edits.has(project === "@library" ? p : p.slice(prefix.length));
  const removals = tracked.filter(p => relevant(p) && (movedAway || project === "@library" || p === prefix + ".gitkeep" || projectSource(p.slice(prefix.length)))).map(p => "0 " + "0".repeat(40) + "\t" + p + "\0");
  await git.command(["update-index", "-z", "--index-info"], Buffer.from(removals.join("")));
  const entries = files.filter(f => !edits || edits.has(f.path)).filter(f => project === "@library" ? f.path === "AGENTS.md" || f.path.startsWith("library/") : projectSource(f.path)).map(f => ({
    path: project === "@library" && f.path === "AGENTS.md" ? f.path : prefix + (project === "@library" ? f.path.replace(/^library\//, "") : f.path), bytes: fileBytes(f), executable: /(?:^|\/)scripts\//.test(f.path) || /^(?:library\/)?tools\//.test(f.path) && !f.path.endsWith(".md"),
  }));
  if (!entries.length && !movedAway && !tracked.some(p => !relevant(p))) entries.push({ path: prefix + ".gitkeep", bytes: Buffer.alloc(0), executable: false });
  await stage(git, entries);
}

// Keep a temporarily unavailable Organization in order without stalling other Organizations.
const retryAfter = new Map<string, number>();
export async function commitNextSource() {
  if (!setting("git.enabled")) return;
  for (const [tenant, at] of retryAfter) if (at <= Date.now()) retryAfter.delete(tenant);
  const waiting = [...retryAfter.keys()];
  const [entry] = await ormRequired().select().from(outbox).where(waiting.length ? notInArray(outbox.tenant, waiting) : undefined).orderBy(asc(outbox.id)).limit(1);
  if (!entry) {
    const [empty] = await ormRequired().select({ tenant: organizationRepos.tenant }).from(organizationRepos).where(eq(organizationRepos.generation, 0)).limit(1);
    if (empty) await withGit(null, new AbortController().signal, git => loadOrganizationMain(git, empty.tenant));
    return;
  }
  await withGit(null, new AbortController().signal, async git => {
    const base = await loadOrganizationMain(git, entry.tenant);
    const movedAway = entry.revision.startsWith("move-away:");
    const [waiting] = await ormRequired().select({ id: repoPushJobs.id }).from(repoPushJobs).where(and(
      eq(repoPushJobs.tenant, entry.tenant), eq(repoPushJobs.project, entry.project), eq(repoPushJobs.repoId, base.id),
      eq(repoPushJobs.provider, "foldrun"), inArray(repoPushJobs.status, ["queued", "in_progress"]))).limit(1);
    const source: SourceRevision | null = movedAway ? { files: [] } : await sourceFiles(entry.tenant, entry.project, entry.revision, !!waiting);
    if (!source) throw new Error("Source revision unavailable");
    await stageSourceRevision(git, entry.project, source.files, movedAway, waiting ? source.changed : undefined);
    const sha = await commitIndex(git, base, entry.author, "Update " + entry.project + " from revision " + entry.revision);
    await publishBundle(base, sha, await git.bundle(), { actor: entry.author, projects: [], outboxId: entry.id, localReceipt: entry.revision.startsWith("local:") ? entry.revision : undefined }, git.signal);
  }).catch(error => { retryAfter.set(entry.tenant, Date.now() + 5000); throw error; });
}

export { pendingSource } from "./organization-repo.ts";
