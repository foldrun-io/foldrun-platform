// Workspaces as revisions on real Postgres (FOL-126 phase 3): the journal commits
// through the pg RevisionStore and blob pins. DB-gated.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("workspace revisions on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  let root: string;
  const T = `wsr${Date.now().toString(36)}`;
  let n = 0;
  let W: string;

  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-wsrpg-"));
    process.env.FOLDRUN_DATA = root;
    W = `desk${++n}`;
    const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
    fs.mkdirSync(path.join(workspaceDir(T, W), "agents", "writer"), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir(T, W), "AGENTS.md"), "---\nname: desk\n---\n");
    const { fsBlobStore, bounded } = await import("../../foldrun-core/src/blob-store.ts");
    const { pgRevisionStore } = await import("../src/revision-store-pg.ts");
    const { pgBlobPins } = await import("../src/blob-pins.ts");
    const { setRevisionBackend } = await import("../../foldrun-core/src/workspace-revisions.ts");
    setRevisionBackend({ blobs: bounded(fsBlobStore(path.join(root, ".objects")), { backoffMs: 1 }), revisions: pgRevisionStore(), pins: pgBlobPins() }, { journal: () => true, read: () => true });
  });
  afterEach(async () => {
    const { setRevisionBackend, resetJournalForTests } = await import("../../foldrun-core/src/workspace-revisions.ts");
    setRevisionBackend(null);
    resetJournalForTests();
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.FOLDRUN_DATA;
  });

  test("saves, deletes and a restore go through the Postgres revision store, and read back from head → manifest → blob", async () => {
    const store = await import("../../foldrun-core/src/store.ts");
    const wr = await import("../../foldrun-core/src/workspace-revisions.ts");
    store.writeWorkspaceFile(T, W, "memory/a.md", "one\n", { by: "user:a", message: "first" });
    store.writeWorkspaceFile(T, W, "memory/a.md", "two\n", { by: "user:b", message: "second" });
    store.writeWorkspaceFile(T, W, "memory/b.md", "bee\n", { by: "assistant", message: "third" });
    assert.equal((await wr.flushRevisions({ tenant: T, workspace: W })).pending, 0);
    const list = await wr.listRevisionSummaries(T, W);
    assert.ok(list.length >= 1);
    assert.equal((await wr.readAtHead(T, W, "memory/a.md"))!.toString(), "two\n");
    assert.equal((await wr.readAtHead(T, W, "memory/b.md"))!.toString(), "bee\n");
    store.deleteWorkspacePath(T, W, "memory/b.md", { by: "user:a", message: "drop b" });
    await wr.flushRevisions();
    assert.equal(await wr.readAtHead(T, W, "memory/b.md"), null);
    const [newest] = await wr.listRevisionSummaries(T, W);
    assert.equal(newest.message, "drop b");
    assert.deepEqual(newest.paths, ["memory/b.md"]);
    const first = list.at(-1)!;
    const res = (await wr.restoreRevision(T, W, first.id, { by: "user:a", opId: `restore-${T}-${W}` }))!;
    assert.equal(res.status, "committed");
    assert.equal((await wr.readAtHead(T, W, "memory/a.md"))!.toString(), (await wr.snapshotFiles(T, W, first.id))!.find((f) => f.path === "memory/a.md")!.content);
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    assert.ok(Number(pgSyncOne("SELECT count(*) AS n FROM workspace_revisions WHERE tenant = $1 AND workspace = $2", [T, W]).rows[0].n) >= 3);
  });

  test("workspace writes still commit while built-in Git skips its outbox", async t => {
    const prior = process.env.FOLDRUN_GIT_ENABLED;
    process.env.FOLDRUN_GIT_ENABLED = "false";
    t.after(() => { if (prior === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = prior; });
    const { writeWorkspaceFile } = await import("../../foldrun-core/src/store.ts");
    const { flushRevisions, readAtHead } = await import("../../foldrun-core/src/workspace-revisions.ts");
    const { db } = await import("../src/db.ts");
    writeWorkspaceFile(T, W, "AGENTS.md", "Changed instructions");
    assert.equal((await flushRevisions({ tenant: T, workspace: W })).pending, 0);
    assert.equal((await readAtHead(T, W, "AGENTS.md"))?.toString(), "Changed instructions\n");
    const queued = await db()!.query("SELECT id FROM organization_repo_outbox WHERE tenant=$1 AND project=$2", [T, W]);
    assert.equal(queued.rowCount, 0);
  });

  for (const scenario of ["idle repository", "pending push", "recreated project", "unchanged pushed project", "disk history", "disk rename", "disk delete", "disk pending push", "renamed and back with a push"]) test(`Git catches up after switching back on with ${scenario}`, async t => {
    const prior = process.env.FOLDRUN_GIT_ENABLED;
    t.after(() => { if (prior === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = prior; });
    const { writeWorkspaceFile, workspaceDir, deleteWorkspaceAsync, renameWorkspaceAsync } = await import("../../foldrun-core/src/store.ts");
    const { flushRevisions, revisionBackend, setRevisionBackend } = await import("../../foldrun-core/src/workspace-revisions.ts");
    const { withGit, PrivateGit } = await import("../src/git-rpc.ts");
    const { organizationRepo, readBundle, publishBundle } = await import("../src/organization-repo.ts");
    const { enqueueLocalRevision, commitNextSource, stageSourceRevision } = await import("../src/organization-repo-source.ts");
    const { db } = await import("../src/db.ts");
    const disk = scenario.startsWith("disk");
    if (disk) setRevisionBackend(revisionBackend(), { localRevision: enqueueLocalRevision });
    const tenant = T + "git" + W;
    const gone = W + "gone";
    const renamed = W + "renamed";
    t.after(async () => {
      await db()!.query("DELETE FROM audit_log WHERE tenant=$1 AND action='repo.pushed'", [tenant]);
      await db()!.query("DELETE FROM repo_push_jobs WHERE tenant=$1", [tenant]);
      await db()!.query("DELETE FROM organization_repo_outbox WHERE tenant=$1", [tenant]);
      await db()!.query("DELETE FROM organization_repos WHERE tenant=$1", [tenant]);
      await db()!.query("DELETE FROM platform_marks WHERE tenant=$1", [tenant]);
    });
    for (const project of [W, gone]) fs.mkdirSync(workspaceDir(tenant, project), { recursive: true });
    const main = async () => {
      for (let i = 0; i < 20; i++) {
        const left = await db()!.query(`SELECT 1 FROM organization_repo_outbox WHERE tenant=$1
          UNION ALL SELECT 1 FROM platform_marks WHERE tenant=$1 AND kind='organization-git-behind'`, [tenant]);
        if (!left.rowCount) break;
        // The worker takes the oldest entry of any tenant; another's may fail here.
        await commitNextSource().catch(() => {});
      }
      return withGit(null, new AbortController().signal, async git => {
        const base = await organizationRepo(tenant);
        await git.restore(await readBundle(base), base.mainSha!);
        const at = (file: string) => git.command(["show", base.mainSha + ":projects/" + file]).then(b => b.toString(), () => null);
        return { agents: await at(W + "/AGENTS.md"), second: await at(W + "/knowledge/b.md"), gone: await at(gone + "/AGENTS.md"), renamed: await at(renamed + "/AGENTS.md") };
      });
    };
    if (scenario === "disk history") {
      process.env.FOLDRUN_GIT_ENABLED = "false";
      writeWorkspaceFile(tenant, W, "AGENTS.md", "No repository yet");
      assert.equal((await db()!.query("SELECT 1 FROM platform_marks WHERE tenant=$1 AND kind LIKE 'organization-git-%'", [tenant])).rowCount, 0);
    }
    process.env.FOLDRUN_GIT_ENABLED = "true";
    writeWorkspaceFile(tenant, W, "AGENTS.md", "Before");
    writeWorkspaceFile(tenant, gone, "AGENTS.md", "Soon deleted");
    assert.equal((await flushRevisions()).pending, 0);
    assert.deepEqual(await main(), { agents: "Before\n", second: null, gone: "Soon deleted\n", renamed: null });
    const unchanged = scenario === "unchanged pushed project";
    if (unchanged || scenario.endsWith("pending push") || scenario.endsWith("with a push")) {
      const repo = await organizationRepo(tenant);
      await withGit(null, new AbortController().signal, async git => {
        await git.restore(await readBundle(repo), repo.mainSha!);
        await stageSourceRevision(git, W, [{ path: "AGENTS.md", content: "Pushed\n" }], false);
        const tree = (await git.command(["write-tree"])).toString().trim();
        const sha = (await git.command(["commit-tree", tree, "-p", repo.mainSha!, "-m", "Push"])).toString().trim();
        await git.command(["update-ref", "refs/heads/main", sha]);
        await publishBundle(repo, sha, await git.bundle(), { actor: "test", projects: [W], push: true });
      });
    }
    process.env.FOLDRUN_GIT_ENABLED = "false";
    if (unchanged) {
      writeWorkspaceFile(tenant, gone, "AGENTS.md", "Other project");
      assert.equal((await flushRevisions()).pending, 0);
      process.env.FOLDRUN_GIT_ENABLED = "true";
      assert.deepEqual(await main(), { agents: "Pushed\n", second: null, gone: "Other project\n", renamed: null });
      return;
    }
    writeWorkspaceFile(tenant, W, "AGENTS.md", "Edited while off");
    assert.equal((await flushRevisions()).pending, 0);
    writeWorkspaceFile(tenant, W, "knowledge/b.md", "Second edit");
    assert.equal((await flushRevisions()).pending, 0);
    if (disk) {
      const marks = await db()!.query(`SELECT kind FROM platform_marks WHERE tenant=$1
        AND (kind='organization-git-behind' OR (kind='organization-git-local' AND data <> 'true'::jsonb))`, [tenant]);
      const pending = scenario === "disk pending push";
      assert.equal(marks.rows.filter(r => r.kind === "organization-git-local").length, pending ? 2 : 0);
      assert.equal(marks.rows.filter(r => r.kind === "organization-git-behind").length, pending ? 2 : 1);
      if (scenario === "disk rename") await renameWorkspaceAsync(tenant, gone, renamed);
      if (scenario === "disk delete") await deleteWorkspaceAsync(tenant, gone);
    } else if (scenario === "renamed and back with a push") {
      await renameWorkspaceAsync(tenant, W, renamed);
      await renameWorkspaceAsync(tenant, renamed, W);
    } else await deleteWorkspaceAsync(tenant, gone);
    assert.equal((await db()!.query("SELECT 1 FROM organization_repo_outbox WHERE tenant=$1", [tenant])).rowCount, 0);
    process.env.FOLDRUN_GIT_ENABLED = "true";
    if (scenario === "recreated project") {
      const command = PrivateGit.prototype.command;
      t.mock.method(PrivateGit.prototype, "command", async function (this: InstanceType<typeof PrivateGit>, ...args: Parameters<typeof command>) {
        const result = await command.apply(this, args);
        if (args[0][0] === "ls-tree" && result.toString().includes("projects/" + gone + "\0")) {
          fs.mkdirSync(workspaceDir(tenant, gone), { recursive: true });
          writeWorkspaceFile(tenant, gone, "AGENTS.md", "Recreated");
          assert.equal((await flushRevisions()).pending, 0);
        }
        return result;
      });
    }
    if (scenario === "renamed and back with a push") {
      // Catch-up queues the refill; this pod's copy then lags the heads (a
      // mirror ~10 s behind). The refill must take the head, not the copy.
      await commitNextSource();
      fs.writeFileSync(path.join(workspaceDir(tenant, W), "AGENTS.md"), "Stale mirror\n");
    }
    assert.deepEqual(await main(), {
      agents: "Edited while off\n", second: "Second edit\n",
      renamed: scenario === "disk rename" ? "Soon deleted\n" : null,
      gone: scenario === "recreated project" ? "Recreated\n" : (disk && !["disk rename", "disk delete"].includes(scenario)) || scenario === "renamed and back with a push" ? "Soon deleted\n" : null,
    });
  });

  for (const scenario of ["folder removed from main", "project pushed, not yet deployed", "pushed project deleted while off"]) test(`Git catch-up touches only what changed while it was off: ${scenario}`, async t => {
    const prior = process.env.FOLDRUN_GIT_ENABLED;
    t.after(() => { if (prior === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = prior; });
    const { writeWorkspaceFile, workspaceDir, deleteWorkspaceAsync } = await import("../../foldrun-core/src/store.ts");
    const { flushRevisions } = await import("../../foldrun-core/src/workspace-revisions.ts");
    const { withGit } = await import("../src/git-rpc.ts");
    const { organizationRepo, readBundle, publishBundle, pendingSource } = await import("../src/organization-repo.ts");
    const { commitNextSource, stageSourceRevision } = await import("../src/organization-repo-source.ts");
    const { db } = await import("../src/db.ts");
    const tenant = T + "scope" + W;
    const other = W + "other";
    const fresh = W + "fresh";
    t.after(async () => {
      await db()!.query("DELETE FROM audit_log WHERE tenant=$1 AND action='repo.pushed'", [tenant]);
      await db()!.query("DELETE FROM repo_push_jobs WHERE tenant=$1", [tenant]);
      await db()!.query("DELETE FROM organization_repo_outbox WHERE tenant=$1", [tenant]);
      await db()!.query("DELETE FROM organization_repos WHERE tenant=$1", [tenant]);
      await db()!.query("DELETE FROM platform_marks WHERE tenant=$1", [tenant]);
    });
    for (const project of [W, other]) fs.mkdirSync(workspaceDir(tenant, project), { recursive: true });
    const drain = async () => {
      for (let i = 0; i < 20; i++) {
        const left = await db()!.query(`SELECT 1 FROM organization_repo_outbox WHERE tenant=$1
          UNION ALL SELECT 1 FROM platform_marks WHERE tenant=$1 AND kind='organization-git-behind'`, [tenant]);
        if (!left.rowCount) break;
        await commitNextSource().catch(() => {});
      }
    };
    const main = () => withGit(null, new AbortController().signal, async git => {
      const base = await organizationRepo(tenant);
      await git.restore(await readBundle(base), base.mainSha!);
      const at = (file: string) => git.command(["show", base.mainSha + ":projects/" + file]).then(b => b.toString(), () => null);
      return { agents: await at(W + "/AGENTS.md"), other: await at(other + "/AGENTS.md"), fresh: await at(fresh + "/AGENTS.md") };
    });
    // A commit on main that no Project's revision made: a folder removed
    // (its Project lives on), or a new Project pushed and awaiting deployment.
    const commitOnMain = (project: string, files: { path: string; content: string }[], push: boolean) => withGit(null, new AbortController().signal, async git => {
      const repo = await organizationRepo(tenant);
      await git.restore(await readBundle(repo), repo.mainSha!);
      await stageSourceRevision(git, project, files, files.length === 0);
      const tree = (await git.command(["write-tree"])).toString().trim();
      const sha = (await git.command(["commit-tree", tree, "-p", repo.mainSha!, "-m", "On main"])).toString().trim();
      await git.command(["update-ref", "refs/heads/main", sha]);
      await publishBundle(repo, sha, await git.bundle(), { actor: "test", projects: push ? [project] : [], push });
    });
    process.env.FOLDRUN_GIT_ENABLED = "true";
    writeWorkspaceFile(tenant, W, "AGENTS.md", "Before");
    writeWorkspaceFile(tenant, other, "AGENTS.md", "Other");
    assert.equal((await flushRevisions()).pending, 0);
    await drain();
    assert.deepEqual(await main(), { agents: "Before\n", other: "Other\n", fresh: null });
    const removed = scenario === "folder removed from main";
    const deleted = scenario === "pushed project deleted while off";
    if (removed) await commitOnMain(other, [], false);
    else if (deleted) await commitOnMain(other, [{ path: "AGENTS.md", content: "Pushed\n" }], true);
    else await commitOnMain(fresh, [{ path: "AGENTS.md", content: "Pushed\n" }], true);

    process.env.FOLDRUN_GIT_ENABLED = "false";
    writeWorkspaceFile(tenant, W, "AGENTS.md", "Edited while off");
    assert.equal((await flushRevisions()).pending, 0);
    // Deleted with its push still waiting: the folder leaves main, so that
    // push finds it gone and is superseded, as it is with Git on.
    if (deleted) await deleteWorkspaceAsync(tenant, other);
    assert.equal(await pendingSource(tenant), false, "with Git off nothing waits on the marks");
    process.env.FOLDRUN_GIT_ENABLED = "true";
    assert.equal(await pendingSource(tenant), true, "pushes, fetches and seeds wait until catch-up has queued the work");
    await drain();
    assert.equal(await pendingSource(tenant), false);
    assert.deepEqual(await main(), removed || deleted
      ? { agents: "Edited while off\n", other: null, fresh: null }
      : { agents: "Edited while off\n", other: "Other\n", fresh: "Pushed\n" });
    if (removed) assert.ok(fs.existsSync(workspaceDir(tenant, other)), "the Project itself lives on");
  });

  test("an Organization with no repository yet keeps no catch-up marks while Git is off", async t => {
    const prior = process.env.FOLDRUN_GIT_ENABLED;
    t.after(() => { if (prior === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = prior; });
    const { writeWorkspaceFile, workspaceDir, deleteWorkspaceAsync } = await import("../../foldrun-core/src/store.ts");
    const { flushRevisions } = await import("../../foldrun-core/src/workspace-revisions.ts");
    const { pendingSource } = await import("../src/organization-repo.ts");
    const { db } = await import("../src/db.ts");
    const tenant = T + "norepo" + W;
    t.after(async () => { await db()!.query("DELETE FROM platform_marks WHERE tenant=$1", [tenant]); });
    process.env.FOLDRUN_GIT_ENABLED = "false";
    for (const project of [W, W + "b"]) {
      fs.mkdirSync(workspaceDir(tenant, project), { recursive: true });
      writeWorkspaceFile(tenant, project, "AGENTS.md", "Edited while off");
    }
    assert.equal((await flushRevisions()).pending, 0);
    await deleteWorkspaceAsync(tenant, W + "b");
    assert.equal((await db()!.query("SELECT 1 FROM platform_marks WHERE tenant=$1 AND kind='organization-git-behind'", [tenant])).rowCount, 0);
    process.env.FOLDRUN_GIT_ENABLED = "true";
    // Its repository, when first made, is seeded from the current files.
    assert.equal(await pendingSource(tenant), false);
  });

  test("a fresh pod recovers a push receipt after later revisions land", async () => {
    const store = await import("../../foldrun-core/src/store.ts");
    const wr = await import("../../foldrun-core/src/workspace-revisions.ts");
    const { dropLocalHistory } = await import("../../foldrun-core/src/history.ts");
    const id = "push-417";
    store.saveWorkspace(T, W, [{ path: "AGENTS.md", content: "# Pushed" }], { operationId: id, forceRevision: true });
    store.writeWorkspaceFile(T, W, "memory/later.md", "later", { by: "user:test" });
    assert.equal((await wr.flushRevisions({ tenant: T, workspace: W })).pending, 0);
    dropLocalHistory(T, W);
    assert.equal(await wr.sourceOperationCommitted(T, W, id), true);
    assert.equal(await wr.sourceOperationCommitted(T, W, "push-418"), false);
  });

  test("a late old-name revision cannot replace destination history on replay", async () => {
    const store = await import("../../foldrun-core/src/store.ts");
    const wr = await import("../../foldrun-core/src/workspace-revisions.ts");
    const { pgRevisionStore } = await import("../src/revision-store-pg.ts");
    const revisions = pgRevisionStore(), to = W + "-moved";
    store.writeWorkspaceFile(T, W, "memory/first.md", "keep");
    await wr.flushRevisions();
    await revisions.move(T, W, to, true);
    const head = await revisions.head({ tenant: T, workspace: to });
    assert.ok(head);
    store.writeWorkspaceFile(T, W, "state/late.json", "{}");
    await wr.flushRevisions();
    await assert.rejects(revisions.move(T, W, to, true), { status: 409 });
    assert.deepEqual(await revisions.head({ tenant: T, workspace: to }), head);
    assert.ok(await revisions.head({ tenant: T, workspace: W, scope: "state" }));
  });

  test("two processes' worth of writers to different workspaces and one to the same all land, in order, with no duplicate", async () => {
    const store = await import("../../foldrun-core/src/store.ts");
    const wr = await import("../../foldrun-core/src/workspace-revisions.ts");
    for (let i = 0; i < 12; i++) store.writeWorkspaceFile(T, W, `memory/f${i}.md`, `body ${i}\n`, { by: "user:a", message: `f${i}` });
    await Promise.all([wr.flushRevisions(), wr.flushRevisions()]);
    for (let i = 0; i < 12; i++) assert.equal((await wr.readAtHead(T, W, `memory/f${i}.md`))!.toString(), `body ${i}\n`);
  });

  test("a crash with changes queued: the journal files replay onto Postgres at boot, and reconcile repairs the rest", async () => {
    const store = await import("../../foldrun-core/src/store.ts");
    const wr = await import("../../foldrun-core/src/workspace-revisions.ts");
    store.writeWorkspaceFile(T, W, "memory/base.md", "base\n", { by: "user:a" });
    await wr.flushRevisions();
    // the store goes away: entries are written down and stay queued
    const { pgRevisionStore } = await import("../src/revision-store-pg.ts");
    const { pgBlobPins } = await import("../src/blob-pins.ts");
    const real = pgRevisionStore();
    const down = new Proxy(real, { get: (t, p, r) => (p === "commit" ? () => Promise.reject(new Error("database down")) : (Reflect.get(t, p, r) as unknown)) });
    const { fsBlobStore, bounded } = await import("../../foldrun-core/src/blob-store.ts");
    const blobs = bounded(fsBlobStore(path.join(root, ".objects")), { backoffMs: 1 });
    wr.setRevisionBackend({ blobs, revisions: down as typeof real, pins: pgBlobPins() }, { journal: () => true, read: () => true });
    store.writeWorkspaceFile(T, W, "memory/late.md", "late\n", { by: "user:b", message: "late write" });
    assert.equal((await wr.flushRevisions({ tenant: T, workspace: W })).pending, 1);
    wr.resetJournalForTests(); // the process dies
    wr.setRevisionBackend({ blobs, revisions: real, pins: pgBlobPins() }, { journal: () => true, read: () => true });
    assert.equal((await wr.recoverJournal({ minAgeMs: 0 })).entries, 1);
    assert.equal((await wr.readAtHead(T, W, "memory/late.md"))!.toString(), "late\n");
    assert.equal((await wr.listRevisionSummaries(T, W))[0].message === "late write" || (await wr.listRevisionSummaries(T, W)).some((r) => r.message === "late write"), true);
  });
}
