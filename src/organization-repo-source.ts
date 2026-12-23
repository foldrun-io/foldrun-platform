import { setting } from "./settings.ts";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { accountDir, ensureAccountFiles, isPlatformPath, isRuntimeDataPath, listWorkspaceNames, listWorkspaceFiles, workspaceDir } from "../../foldrun-core/src/store.ts";
import { readRevisionLocal, snapshotAtLocal } from "../../foldrun-core/src/history.ts";
import { pgSync } from "./pg-sync.ts";
import { isSourcePath } from "../../foldrun-core/src/deploy.ts";
import { deployGeneration } from "../../foldrun-core/src/deploy-journal.ts";
import { deployFile, type DeployFile, fileBytes, isSkillAsset } from "../../foldrun-core/src/deploy-file.ts";
import { entriesNoFollow } from "../../foldrun-core/src/paths.ts";
import { LIBRARY_KINDS, LIBRARY_TEXT_EXT } from "../../foldrun-core/src/library.ts";
import { readRevisionDetail, revisionJournalOn, snapshotFiles, syncTenantFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";
import { readPlain } from "../../foldrun-core/src/safe-open.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { ormRequired, tx } from "./db.ts";
import { platformMarks, organizationRepos, repoPushJobs, organizationRepoOutbox as outbox } from "./schema.ts";
import { gitLimit, PrivateGit, withGit } from "./git-rpc.ts";
import { organizationRepo, publishBundle, readBundle, type RepoHead } from "./organization-repo.ts";

function projectSource(rel: string) {
  return isSourcePath(rel) && !isPlatformPath(rel) && !isRuntimeDataPath(rel);
}

type Entry = { path: string; bytes: Buffer; executable?: boolean };
function* seedEntries(tenant: string, scope?: string): Generator<Entry> {
  const generation = deployGeneration(accountDir(tenant));
  const account = accountDir(tenant);
  const read = (root: string, rel: string) => readPlain(path.join(root, rel), { root, noParentLinks: true, maxBytes: gitLimit("repo_bytes") });
  if (!scope || scope === "@library") {
    ensureAccountFiles(tenant);
    const agents = fs.existsSync(path.join(account, "AGENTS.md")) ? "AGENTS.md" : "project.md";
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
  }
  const projects = scope === "@library" ? [] : scope ? [scope] : listWorkspaceNames(tenant);
  for (const project of projects) yield* projectEntries(tenant, project);
  if (generation !== deployGeneration(account)) throw new Error("Organization source changed while seeding");
}

function* projectEntries(tenant: string, project: string): Generator<Entry> {
  const dir = workspaceDir(tenant, project);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid Project directory");
  const read = (rel: string) => readPlain(path.join(dir, rel), { root: dir, noParentLinks: true, maxBytes: gitLimit("repo_bytes") });
  const projectGeneration = deployGeneration(dir);
  const files = listWorkspaceFiles(tenant, project, { skillAssets: true, retiredScripts: "readable" }).filter(projectSource);
  if (!files.length) yield { path: "projects/" + project + "/.gitkeep", bytes: Buffer.alloc(0) };
  for (const rel of files) yield { path: "projects/" + project + "/" + rel, bytes: read(rel), executable: !!(fs.statSync(path.join(dir, rel)).mode & 0o111) };
  if (projectGeneration !== deployGeneration(dir)) throw new Error("Project source changed while seeding");
}

/** With built-in Git off nothing is committed back, so the Organization
 * repository would keep handing out an old snapshot. One commit of the
 * Project's files as they are now, in this scratch repository only: no
 * Organization repository is created or read. */
export async function currentProjectCommit(git: PrivateGit, tenant: string, project: string) {
  if ((await syncTenantFromHeads(tenant)).failed) throw new Error("Organization source unavailable");
  await stage(git, projectEntries(tenant, project));
  const tree = (await git.command(["write-tree"])).toString().trim();
  return (await git.command(["-c", "user.name=Foldrun", "-c", "user.email=git@localhost", "commit-tree", tree, "-m", "Project " + project + " as it is now"])).toString().trim();
}

async function stage(git: PrivateGit, entries: Iterable<Entry>) {
  // One git process for all the files, each handed over under a numbered name
  // of our own (24 Dec 2026): one process a file took minutes for a Project of
  // thousands, and a source path never reaches the command.
  const dir = fs.mkdtempSync(path.join(git.home, "stage-"));
  try {
    const staged: { path: string; executable?: boolean }[] = [];
    let bytes = 0;
    for (const entry of entries) {
      bytes += entry.bytes.length;
      if (bytes > gitLimit("repo_bytes") || staged.length >= 100000) throw new Error("Source exceeds repository limits");
      git.signal.throwIfAborted();
      await fs.promises.writeFile(path.join(dir, String(staged.length)), entry.bytes, { flag: "wx", mode: 0o600 });
      staged.push({ path: entry.path, executable: entry.executable });
    }
    if (!staged.length) return;
    const names = staged.map((_, i) => path.join(dir, String(i)) + "\n").join("");
    const oids = (await git.command(["hash-object", "-w", "--no-filters", "--stdin-paths"], Buffer.from(names))).toString().trim().split("\n");
    if (oids.length !== staged.length || oids.some(oid => !/^[0-9a-f]{40}$/.test(oid))) throw new Error("Git did not store every source file");
    const records = staged.map((entry, i) => (entry.executable ? "100755 " : "100644 ") + oids[i] + "\t" + entry.path + "\0");
    await git.command(["update-index", "-z", "--index-info"], Buffer.from(records.join("")));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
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

// After Git comes back on, restore skipped revisions, then bring up to date
// only the folders a mark names (`scope:<project>`, `disk:<project>`): what
// changed while Git was off. A folder no mark names stays as main has it — it
// may have been removed from main on purpose while its Project lives on — and
// a Project with a push waiting for its deployment is never touched here:
// main already holds that push, and its own revisions are restored one by one.
async function catchUpMain(git: PrivateGit, base: RepoHead) {
  const tenant = base.tenant;
  const [behind] = await ormRequired().select({ tenant: platformMarks.tenant }).from(platformMarks)
    .where(and(eq(platformMarks.tenant, tenant), eq(platformMarks.kind, "organization-git-behind"))).limit(1);
  if (!behind) return;
  if ((await syncTenantFromHeads(tenant)).failed) throw new Error("Organization source unavailable");
  const folders = new Set((await git.command(["ls-tree", "-z", "--name-only", base.mainSha!, "projects/"])).toString().split("\0")
    .filter(Boolean).map(entry => entry.slice("projects/".length)));
  await tx(async db => {
    await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-source:" + tenant}, 0))`);
    const live = new Set(listWorkspaceNames(tenant));
    // Restore deferred entries in their original order. A deleted revision
    // has no history row, while disk history has its own snapshot receipt.
    const claimed = await db.execute<{ key: string; project: string | null }>(sql`WITH marks AS (
      DELETE FROM platform_marks WHERE tenant=${tenant} AND kind='organization-git-behind' RETURNING key, data
    ), restored AS (
      INSERT INTO organization_repo_outbox (id, tenant, project, revision, author)
      SELECT (m.data->>'id')::bigint, ${tenant}, coalesce(r.workspace, m.data->>'project'), m.key, coalesce(r.by, m.data->>'author')
      FROM marks m LEFT JOIN workspace_revisions r ON r.tenant=${tenant} AND r.id=m.key
      WHERE r.id IS NOT NULL OR m.key LIKE 'move-away:%' OR (m.key LIKE 'local:%' AND m.data->>'project' = ANY(${sql.param([...live, "@library"])}::text[]))
      ON CONFLICT (revision) DO NOTHING
    ) SELECT key, data->>'project' AS project FROM marks`);
    const scopes = new Set<string>();
    // A folder taken out of main while Git was off (move-away) whose Project
    // is live again (renamed back, or recreated) is put back from its current
    // files, even with a push waiting for it: nothing else would.
    const refill = new Set<string>();
    for (const { key, project } of claimed.rows) {
      const scope = /^(?:scope|disk):(.+)$/.exec(key)?.[1];
      if (scope) scopes.add(scope);
      if (key.startsWith("move-away:") && project) { scopes.add(project); refill.add(project); }
    }
    if (!scopes.size) return;
    const waiting = await db.execute<{ project: string }>(sql`SELECT DISTINCT project FROM repo_push_jobs WHERE tenant=${tenant}
      AND repo_id=${base.id} AND provider='foldrun' AND status IN ('queued','in_progress')`);
    const pushed = new Set(waiting.rows.map(row => row.project));
    // A folder whose Project is gone leaves main even with a push waiting for
    // it: that push is then superseded, as with Git on. Only a live Project's
    // folder is kept as the push left it.
    const gone = [...scopes].filter(project => project !== "@library" && !live.has(project) && folders.has(project));
    const touched = [...scopes].filter(project => !pushed.has(project) || refill.has(project));
    if (gone.length) await db.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
      SELECT ${tenant}, project, 'move-away:' || gen_random_uuid()::text, 'system'
      FROM unnest(${sql.param(gone)}::text[]) AS folders(project)
      WHERE NOT EXISTS (SELECT 1 FROM workspace_heads WHERE tenant=${tenant} AND scope='workspace' AND workspace=project)`);
    // A refilled folder is written whole after its move-away: its head may
    // already be queued ahead of that move-away, restored from its own mark.
    // With the journal on it is the head as committed (refill:), with it off
    // the files themselves (disk:), which are then the source.
    const back = [...refill].filter(project => live.has(project));
    const kind = revisionJournalOn() ? "refill:" : "disk:";
    if (back.length) await db.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
      SELECT ${tenant}, project, ${kind} || gen_random_uuid()::text, 'system'
      FROM unnest(${sql.param(back)}::text[]) AS folders(project)`);
    if (!revisionJournalOn()) {
      const disk = touched.filter(project => (project === "@library" || live.has(project)) && !back.includes(project));
      if (disk.length) await db.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
        SELECT ${tenant}, project, 'disk:' || gen_random_uuid()::text, 'system'
        FROM unnest(${sql.param(disk)}::text[]) AS folders(project)`);
      return;
    }
    const projects = touched.filter(project => live.has(project) && !back.includes(project));
    if (projects.length) await db.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
      SELECT tenant, workspace, revision_id, 'system' FROM workspace_heads WHERE tenant=${tenant} AND scope='workspace'
        AND workspace = ANY(${sql.param(projects)}::text[])
      ON CONFLICT (revision) DO NOTHING`);
  });
}

export async function loadOrganizationMain(git: PrivateGit, tenant: string) {
  let base = await organizationRepo(tenant);
  if (base.mainSha) {
    await git.restore(await readBundle(base, git.signal), base.mainSha);
  } else {
    if ((await syncTenantFromHeads(tenant)).failed) throw new Error("Organization source unavailable");
    await stage(git, seedEntries(tenant));
    const sha = await commitIndex(git, base, "Foldrun", "Initialize Organization repository");
    base = await publishBundle(base, sha, await git.bundle(), { actor: "Foldrun", projects: [] }, git.signal);
  }
  if (setting("git.enabled")) await catchUpMain(git, base);
  return base;
}

/** On a database install serving history from disk, save the exact source
 * with the outbox entry while the revision writer still holds its lock.
 * The receipt survives acknowledgment so replay of an intent stays idempotent. */
export function enqueueLocalRevision(tenant: string, project: string, id: string, by: string) {
  const enabled = setting("git.enabled");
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
    // Without a pending push, one dirty scope suffices. A repository
    // that does not exist yet will seed directly from current files.
    { text: `WITH pending AS (
        SELECT 1 FROM repo_push_jobs j JOIN organization_repos r ON r.id=j.repo_id AND r.tenant=j.tenant
        WHERE j.tenant=$1 AND j.project=$2 AND j.provider='foldrun' AND j.status IN ('queued','in_progress')
      ), receipt AS (
        INSERT INTO platform_marks (tenant, kind, key, data)
        SELECT $1,'organization-git-local',$3,$5::jsonb WHERE $6 OR EXISTS (SELECT 1 FROM pending)
        ON CONFLICT DO NOTHING RETURNING key)
      ${enabled ? "INSERT INTO organization_repo_outbox (tenant,project,revision,author) SELECT $1,$2,key,$4 FROM receipt"
        : `INSERT INTO platform_marks (tenant,kind,key,data)
           SELECT $1,'organization-git-behind',key,
             jsonb_build_object('id',nextval('organization_repo_outbox_id_seq'),'project',$2::text,'author',$4::text) FROM receipt
           UNION ALL SELECT $1,'organization-git-behind','disk:' || $2,'true'::jsonb FROM organization_repos
             WHERE tenant=$1 AND NOT EXISTS (SELECT 1 FROM pending)
           ON CONFLICT DO NOTHING`}`,
      values: [tenant, project, revision, by, JSON.stringify({ files, changed }), enabled] },
  ]);
}

function localChangedPaths(project: string, detail: { files: { path: string }[] }) {
  return detail.files.map(f => project === "@library" && f.path !== "AGENTS.md" ? "library/" + f.path : f.path);
}

type SourceRevision = { files: DeployFile[]; changed?: string[] };
async function sourceFiles(tenant: string, project: string, revision: string, pendingPush: boolean): Promise<SourceRevision | null> {
  if (revision.startsWith("disk:")) {
    const prefix = project === "@library" ? "" : "projects/" + project + "/";
    return { files: Array.from(seedEntries(tenant, project), entry => deployFile(entry.path.slice(prefix.length), entry.bytes)) };
  }
  // A refill (catchUpMain) is the Project's head when it is committed, read
  // from the revision store: a pod's mirrored folder may still lag the heads.
  if (revision.startsWith("refill:")) {
    const head = await ormRequired().execute<{ revision_id: string }>(sql`SELECT revision_id FROM workspace_heads
      WHERE tenant=${tenant} AND workspace=${project} AND scope='workspace'`);
    // No head: a live Project with no revisions yet, an empty folder. (One
    // gone since has had this entry removed with its other queued rows.)
    if (!head.rows[0]) return { files: [] };
    const files = await snapshotFiles(tenant, project, head.rows[0].revision_id);
    return files ? { files } : null;
  }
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
  const db = ormRequired();
  const [queued] = await db.select({ tenant: outbox.tenant }).from(outbox)
    .where(waiting.length ? notInArray(outbox.tenant, waiting) : undefined).orderBy(asc(outbox.id)).limit(1);
  const behind = db.select({ tenant: platformMarks.tenant }).from(platformMarks).where(eq(platformMarks.kind, "organization-git-behind"));
  const pick = (when: SQL | undefined) => db.select({ tenant: organizationRepos.tenant }).from(organizationRepos)
    .where(and(waiting.length ? notInArray(organizationRepos.tenant, waiting) : undefined, when)).limit(1).then(rows => rows[0]);
  // An Organization still behind goes first: catch-up only queues work, and
  // until it has, its pushes and deploys wait (pendingSource).
  const repo = await pick(inArray(organizationRepos.tenant, behind)) ?? queued ?? await pick(eq(organizationRepos.generation, 0));
  if (!repo) return;
  const { tenant } = repo;
  let project: string | undefined;
  await withGit(null, new AbortController().signal, async git => {
    const base = await loadOrganizationMain(git, tenant);
    // Catch-up can restore work older than the entry that woke the worker.
    const [entry] = await db.select().from(outbox).where(eq(outbox.tenant, tenant)).orderBy(asc(outbox.id)).limit(1);
    if (!entry) return;
    project = entry.project;
    const movedAway = entry.revision.startsWith("move-away:");
    const [waiting] = await ormRequired().select({ id: repoPushJobs.id }).from(repoPushJobs).where(and(
      eq(repoPushJobs.tenant, entry.tenant), eq(repoPushJobs.project, entry.project), eq(repoPushJobs.repoId, base.id),
      eq(repoPushJobs.provider, "foldrun"), inArray(repoPushJobs.status, ["queued", "in_progress"]))).limit(1);
    const source: SourceRevision | null = movedAway ? { files: [] } : await sourceFiles(entry.tenant, entry.project, entry.revision, !!waiting);
    if (!source) throw new Error("Source revision unavailable");
    await stageSourceRevision(git, entry.project, source.files, movedAway, waiting ? source.changed : undefined);
    const sha = await commitIndex(git, base, entry.author, "Update " + entry.project + " from revision " + entry.revision);
    await publishBundle(base, sha, await git.bundle(), { actor: entry.author, projects: [], outboxId: entry.id, localReceipt: entry.revision.startsWith("local:") ? entry.revision : undefined }, git.signal);
  }).catch(error => {
    retryAfter.set(tenant, Date.now() + 5000);
    // Whose commit it was: the worker's own line says only that one failed.
    opsError("repo_source.commit_failed", error, { tenant, workspace: project });
    throw error;
  });
}

export { pendingSource } from "./organization-repo.ts";
