import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrateProject } from "../scripts/migrate-agent-compute.ts";
import { fsBlobStore } from "../../foldrun-core/src/blob-store.ts";
import { entryId, MODE_FILE, sha256Hex } from "../../foldrun-core/src/manifest.ts";
import { readMirrorBase, setLocalDiskGate, setMirrorGate } from "../../foldrun-core/src/mirror-base.ts";
import { manifestsOf, publish } from "../../foldrun-core/src/publish.ts";
import { localRevisionStore } from "../../foldrun-core/src/revision-store.ts";
import { workspaceDir } from "../../foldrun-core/src/store.ts";
import { flushRevisions, pendingRevisions, readAtHead, resetJournalForTests, setRevisionBackend, syncFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";

const ws = { tenant: "acme", workspace: "desk" };
const agent = "agents/a/agent.md";
const legacy = "---\nsize: large\n---\n\nPrompt\n";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-migrate-compute-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const dir = workspaceDir(ws.tenant, ws.workspace);
  fs.mkdirSync(dir, { recursive: true });
  const backend = { blobs: fsBlobStore(path.join(root, "blobs")), revisions: localRevisionStore(path.join(root, "revisions")) };
  setRevisionBackend(backend, { journal: () => true, read: () => true });
  setMirrorGate(() => true);
  t.after(() => {
    setMirrorGate(null);
    setLocalDiskGate(null);
    setRevisionBackend(null);
    resetJournalForTests();
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
  let seq = 0;
  const remoteWrite = async (rel: string, text: string) => {
    const head = await backend.revisions.head({ ...ws, scope: "workspace" });
    const { authored } = await manifestsOf(backend, ws.tenant, head);
    const bytes = Buffer.from(text);
    const entry = authored.files[rel];
    return publish(backend, {
      ws, opId: `remote-write-${++seq}`, by: "agent:worker", message: "Remote edit",
      changes: { [rel]: { op: "put", base: entry ? entryId(entry) : null, sha: sha256Hex(bytes), size: bytes.length, mode: MODE_FILE } },
      bytesOf: async () => bytes,
    });
  };
  return { backend, dir, remoteWrite };
}

test("dry run reads the newer head without syncing or publishing local edits", async (t) => {
  const { backend, dir, remoteWrite } = fixture(t);
  await remoteWrite(agent, "---\ncompute: {vcpu: 1}\n---\nPrompt\n");
  await syncFromHeads(ws.tenant, ws.workspace);
  await flushRevisions(ws);
  const local = "---\ncompute: {vcpu: 2}\n---\nLocal edit\n";
  fs.writeFileSync(path.join(dir, agent), local);
  const remote = await remoteWrite(agent, legacy);
  const commit = t.mock.method(backend.revisions, "commit");
  const mirror = readMirrorBase(ws.tenant, ws.workspace);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend), { count: 1, conflicts: [] });
  assert.equal(fs.readFileSync(path.join(dir, agent), "utf8"), local);
  assert.deepEqual(readMirrorBase(ws.tenant, ws.workspace), mirror);
  assert.equal(pendingRevisions(), 0);
  assert.equal(commit.mock.callCount(), 0);
  assert.equal((await backend.revisions.head({ ...ws, scope: "workspace" }))?.id, remote.revision?.id);
});

test("apply refuses a stale pod-local source when mirroring is off", async (t) => {
  const { backend, dir, remoteWrite } = fixture(t);
  await remoteWrite(agent, legacy);
  await syncFromHeads(ws.tenant, ws.workspace);
  setMirrorGate(() => false);
  setLocalDiskGate(() => true);
  const newer = legacy.replace("Prompt", "New prompt");
  await remoteWrite(agent, newer);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend), { count: 0, conflicts: [agent] });
  assert.equal(fs.readFileSync(path.join(dir, agent), "utf8"), legacy);
  assert.equal((await readAtHead(ws.tenant, ws.workspace, agent))?.toString(), newer);
});

test("apply uses the source entry even if a newer head arrives before the journal runs", async (t) => {
  const { backend, dir, remoteWrite } = fixture(t);
  await remoteWrite(agent, legacy);
  await syncFromHeads(ws.tenant, ws.workspace);
  setMirrorGate(() => false);
  setLocalDiskGate(() => true);
  const head = backend.revisions.head.bind(backend.revisions);
  const newer = legacy.replace("Prompt", "New prompt before the journal");
  const mock = t.mock.method(backend.revisions, "head", async (...args: Parameters<typeof head>) => {
    const result = await head(...args);
    mock.mock.restore();
    await remoteWrite(agent, newer);
    return result;
  });

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend), { count: 0, conflicts: [agent] });
  assert.equal((await readAtHead(ws.tenant, ws.workspace, agent))?.toString(), newer);
  assert.equal(fs.readFileSync(path.join(dir, agent), "utf8"), newer);
});

test("with journaling off, dry run and apply use the folder even with a historical head", async (t) => {
  const { backend, dir, remoteWrite } = fixture(t);
  const remote = await remoteWrite(agent, "---\ncompute: {vcpu: 1}\n---\nHistorical prompt\n");
  setRevisionBackend(backend, { journal: () => false, read: () => true });
  setMirrorGate(() => false);
  const file = path.join(dir, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, legacy);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend), { count: 1, conflicts: [] });
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend), { count: 1, conflicts: [] });
  assert.match(fs.readFileSync(file, "utf8"), /compute:/);
  assert.equal((await backend.revisions.head({ ...ws, scope: "workspace" }))?.id, remote.revision?.id);
});

test("a folder-backed symlinked agent is reported during dry run and apply", async (t) => {
  const { dir } = fixture(t);
  setRevisionBackend(null);
  setMirrorGate(() => false);
  const file = path.join(dir, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(dir, "definition.md"), legacy);
  fs.symlinkSync("../../definition.md", file);
  for (const apply of [false, true]) {
    await assert.rejects(migrateProject(ws.tenant, ws.workspace, apply, null), /agents\/a\/agent\.md: migration skipped a symlinked agent/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
});

test("apply verifies the canonical head even when the local agent is already migrated", async (t) => {
  const { backend, dir, remoteWrite } = fixture(t);
  await remoteWrite(agent, legacy);
  await syncFromHeads(ws.tenant, ws.workspace);
  const local = "---\ncompute: {vcpu: 2}\n---\nLocal edit\n";
  fs.writeFileSync(path.join(dir, agent), local);
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend), { count: 0, conflicts: [agent] });
  assert.equal(fs.readFileSync(path.join(dir, agent), "utf8"), local);
  assert.equal((await readAtHead(ws.tenant, ws.workspace, agent))?.toString(), legacy);
});

test("apply counts a canonical migration and excludes a conflict copy after the journal drains", async (t) => {
  const previous = process.env.FOLDRUN_RUNNER_CPUS;
  process.env.FOLDRUN_RUNNER_CPUS = "0.25";
  t.after(() => {
    if (previous === undefined) delete process.env.FOLDRUN_RUNNER_CPUS;
    else process.env.FOLDRUN_RUNNER_CPUS = previous;
  });
  const { backend, remoteWrite } = fixture(t);
  const second = "agents/b/agent.md";
  await remoteWrite(agent, legacy);
  await remoteWrite(second, legacy);
  const commit = backend.revisions.commit.bind(backend.revisions);
  const concurrent = legacy.replace("Prompt", "New prompt from a running step");
  const mock = t.mock.method(backend.revisions, "commit", async (...args: Parameters<typeof commit>) => {
    mock.mock.restore();
    await remoteWrite(agent, concurrent);
    return commit(...args);
  });

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend), { count: 1, conflicts: [agent] });
  assert.equal((await readAtHead(ws.tenant, ws.workspace, agent))?.toString(), concurrent);
  const migrated = (await readAtHead(ws.tenant, ws.workspace, second))!.toString();
  assert.match(migrated, /compute:/);
  assert.doesNotMatch(migrated, /vcpu:/, "the install's quarter-core default remains inherited");
  const { authored } = await manifestsOf(backend, ws.tenant, await backend.revisions.head({ ...ws, scope: "workspace" }));
  assert.ok(Object.keys(authored.files).some(rel => rel.startsWith("agents/a/agent.conflict-")));
});

test("--revert on the folder puts resources: back, the same figures, and the migration takes it forward again", async (t) => {
  const { backend } = fixture(t);
  const heavy = "---\nsize: heavy\n---\n\nPrompt\n";
  const fixtureWrite = async (text: string) => {
    fs.mkdirSync(path.dirname(path.join(workspaceDir(ws.tenant, ws.workspace), agent)), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir(ws.tenant, ws.workspace), agent), text);
  };
  setRevisionBackend(backend, { journal: () => false, read: () => true });
  setMirrorGate(() => false);
  await fixtureWrite(heavy);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false), { count: 1, conflicts: [] });
  const moved = fs.readFileSync(path.join(workspaceDir(ws.tenant, ws.workspace), agent), "utf8");
  assert.match(moved, /compute:/);
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend, false, true), { count: 1, conflicts: [] }, "a dry run of the way back counts it");
  assert.equal(fs.readFileSync(path.join(workspaceDir(ws.tenant, ws.workspace), agent), "utf8"), moved, "and changes nothing");
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false, true), { count: 1, conflicts: [] });
  const back = fs.readFileSync(path.join(workspaceDir(ws.tenant, ws.workspace), agent), "utf8");
  assert.doesNotMatch(back, /compute:/);
  assert.match(back, /resources:[\s\S]*cpu: 4[\s\S]*memory: 8Gi[\s\S]*disk: 20Gi/);
  assert.match(back, /\n\nPrompt\n$/);
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false, true), { count: 0, conflicts: [] }, "nothing left to put back");
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false), { count: 1, conflicts: [] }, "a roll forward migrates it again");
  assert.equal(fs.readFileSync(path.join(workspaceDir(ws.tenant, ws.workspace), agent), "utf8"), moved);
});

test("--revert through the revision journal publishes one revision at the head", async (t) => {
  const { backend, remoteWrite } = fixture(t);
  await remoteWrite(agent, "---\ncompute: {vcpu: 4, memory: 8Gi}\n---\nPrompt\n");
  await syncFromHeads(ws.tenant, ws.workspace);
  await flushRevisions(ws);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, true, true), { count: 1, conflicts: [] });
  const head = (await readAtHead(ws.tenant, ws.workspace, agent))?.toString() ?? "";
  assert.match(head, /resources:/);
  assert.doesNotMatch(head, /compute:/);
});

test("an agent on a retired model word is renamed to its family in the same pass (prod, 22 Dec 2026)", async (t) => {
  const { backend, dir } = fixture(t);
  setRevisionBackend(backend, { journal: () => false, read: () => true });
  setMirrorGate(() => false);
  const file = path.join(dir, agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "---\nmodel: max\n---\n\nPrompt\n");

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend, false), { count: 1, conflicts: [] });
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false), { count: 1, conflicts: [] });
  assert.equal(fs.readFileSync(file, "utf8"), "---\nmodel: opus\n---\n\nPrompt\n");
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend, false), { count: 0, conflicts: [] });
});

test("an eval on a retired model word is renamed to its family; --revert leaves it (prod, 22 Dec 2026)", async (t) => {
  const { backend, dir } = fixture(t);
  setRevisionBackend(backend, { journal: () => false, read: () => true });
  setMirrorGate(() => false);
  const file = path.join(dir, "evals/writer-quality.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = "---\ndescription: Writer quality\nmodel: fast\n---\n\n- judge: it is two sentences\n";
  fs.writeFileSync(file, before);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend, false), { count: 1, conflicts: [] });
  assert.equal(fs.readFileSync(file, "utf8"), before, "a dry run changes nothing");
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false), { count: 1, conflicts: [] });
  const after = before.replace("model: fast", "model: haiku");
  assert.equal(fs.readFileSync(file, "utf8"), after);
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false), { count: 0, conflicts: [] }, "a second run has nothing to do");
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend, false, true), { count: 0, conflicts: [] }, "the way back leaves a family");
  assert.equal(fs.readFileSync(file, "utf8"), after);
});

test("an eval migrated through the revision journal lands at the head, with an agent in the same revision", async (t) => {
  const { backend, remoteWrite } = fixture(t);
  const evalFile = "evals/score.md";
  await remoteWrite(agent, legacy);
  await remoteWrite(evalFile, "---\nmodel: default\n---\n\n- judge: the score is above 7\n");
  await syncFromHeads(ws.tenant, ws.workspace);
  await flushRevisions(ws);

  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend), { count: 2, conflicts: [] });
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, true, backend), { count: 2, conflicts: [] });
  assert.equal((await readAtHead(ws.tenant, ws.workspace, evalFile))?.toString(), "---\nmodel: sonnet\n---\n\n- judge: the score is above 7\n");
  assert.match((await readAtHead(ws.tenant, ws.workspace, agent))?.toString() ?? "", /compute:/);
  assert.deepEqual(await migrateProject(ws.tenant, ws.workspace, false, backend), { count: 0, conflicts: [] });
});
