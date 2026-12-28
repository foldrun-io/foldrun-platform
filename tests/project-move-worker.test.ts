import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fsBlobStore } from "../../foldrun-core/src/blob-store.ts";
import { packSnapshot } from "../../foldrun-core/src/snapshot-archive.ts";
import { blobKey } from "../../foldrun-core/src/storage.ts";
import { readAll } from "../../foldrun-core/src/blob-types.ts";
import { blobObjectKey, canonicalManifest, EMPTY_MANIFEST_ID, manifestId, manifestObjectKey, sha256Hex } from "../../foldrun-core/src/manifest.ts";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import type { MoveOffer } from "../src/project-move-offers.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

test("copy checks both the source bytes and an existing destination object", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "move-copy-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { copyMoveObject } = await import("../src/project-move-worker.ts");
  const store = fsBlobStore(dir);
  const body = Buffer.from("verified");
  const sha = sha256Hex(body);
  await store.putIfAbsent("source", body);
  await copyMoveObject(store, "source", "target", sha, body.length);
  await copyMoveObject(store, "source", "target", sha, body.length);
  assert.deepEqual(await readAll(store, "target"), body);
  await store.putIfAbsent("corrupt", Buffer.from("bad-byte"));
  await assert.rejects(copyMoveObject(store, "source", "corrupt", sha, body.length), { code: "move_checksum" });
  await assert.rejects(copyMoveObject(store, "corrupt", "untouched", sha, body.length), { code: "move_checksum" });
  assert.equal(await store.head("untouched"), null);
});

test("a fenced move resumes from checkpoints and switches revision ownership exactly once", { skip: !url && "set FOLDRUN_TEST_DATABASE_URL" }, async (t) => {
  const parsed = new URL(url!);
  process.env.FOLDRUN_DATABASE_PASSWORD = parsed.password;
  parsed.password = "";
  process.env.FOLDRUN_DATABASE_URL = parsed.toString();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "move-worker-"));
  process.env.FOLDRUN_DATA = path.join(dir, "data");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { db, migrate, ormRequired, resetPool } = await import("../src/db.ts");
  const { createMove, readMove, saveMove } = await import("../src/project-move-offers.ts");
  const { advanceProjectMove, switchMove } = await import("../src/project-move-worker.ts");
  const { assertProjectMoveAccess, projectMoveGeneration, projectMoveNames, schedulerMoveFences } = await import("../src/project-move-fence.ts");
  const { pgBlobPins } = await import("../src/blob-pins.ts");
  await migrate();
  const pool = db()!;
  const source = `source-${randomUUID()}`;
  const target = `target-${randomUUID()}`;
  const revision = randomUUID();
  const move: MoveOffer = {
    id: `pm_${randomUUID().replaceAll("-", "")}`, source, target, project: "desk", targetProject: "new-desk",
    status: "moving", sourceActor: "sender", sourceInstance: revision, sourceStay: null,
    acceptedBy: "receiver", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), revision: 0,
    notices: [], sendFingerprint: "fingerprint", decisions: {},
    execution: { phase: "reserved", startedAt: Date.now(), roster: [["receiver", "owner"]] },
  };
  t.after(async () => {
    try {
      await pool.query("DELETE FROM project_moves WHERE source=$1", [source]);
      for (const table of ["workspace_heads", "workspace_revisions", "ledger", "blob_pins", "audit_log", "operator_accounts", "flow_state", "run_records", "run_step_state", "run_outputs", "code_sessions", "shared_agents", "shared_turns", "session_messages", "snapshots", "webhook_deliveries", "platform_marks", "vault_scopes", "workspace_files"]) {
        await pool.query(`DELETE FROM ${table} WHERE tenant IN ($1,$2)`, [source, target]);
      }
    } finally {
      await resetPool();
    }
  });

  const store = { ...fsBlobStore(dir), kind: "s3" as const };
  const contents = Buffer.from("source contents");
  const sha = sha256Hex(contents);
  const manifest = { v: 1 as const, files: { "AGENTS.md": { sha, size: contents.length, mode: 0o644 } } };
  const ref = manifestId(manifest);
  await store.putIfAbsent(blobObjectKey(source, sha), contents);
  await store.putIfAbsent(manifestObjectKey(source, ref), Buffer.from(canonicalManifest(manifest)));
  await pool.query(`
    INSERT INTO workspace_revisions (id,tenant,workspace,seq,authored,state,"by",message,op_id)
    VALUES ($1,$2,'desk',1,$3,$4,'original-author','deploy','op')
  `, [revision, source, ref, EMPTY_MANIFEST_ID]);
  await pool.query("INSERT INTO workspace_heads (tenant,workspace,revision_id,seq) VALUES ($1,'desk',$2,1)", [source, revision]);
  await pgBlobPins().pinManifests(source, [ref], { kind: "revision", id: revision });
  await pool.query(`
    INSERT INTO ledger (tenant,workspace,at,kind,usd,run_id,payer)
    VALUES ($1,'desk',now(),'run',-2,'old-run','original-payer')
  `, [source]);
  await pool.query(`
    INSERT INTO run_records (tenant,workspace,run_id,status,started_at,summary,record)
    VALUES ($1,'desk','retained','completed','2026-12-01','{}',
      '{"payer":"original-payer","startedBy":"original-actor","steps":[{"agent":"a","status":"completed","computeSecs":8,"executionId":"exec-a","supplyProvider":"anthropic","retryModels":["one","two"],"costEstimated":true,"tries":[{"n":1,"execution":"exec-a","attempt":2,"costUsd":0.3,"costEstimated":true,"result":"private reply"}],"instruction":"private prompt"}]}')
  `, [source]);
  await pool.query(`INSERT INTO run_outputs (tenant,workspace,run_id,agent,manifest,files,bytes)
    VALUES ($1,'desk','retained','a',$2,1,$3)`, [source, ref, contents.length]);
  await pool.query(`INSERT INTO run_step_state (tenant,workspace,run_id,kind,ref,data)
    VALUES ($1,'desk','retained','call','0',jsonb_build_object('sha',$2::text,'size',$3::int))`, [source, sha, contents.length]);
  await pool.query(`INSERT INTO code_sessions (tenant,workspace,context_key,context_id,owner,client)
    VALUES ($1,'desk','eligible','eligible','receiver','client'),($1,'desk','former','former','former','client')`, [source]);
  const snapshot = packSnapshot([{ path: "README.md", content: Buffer.from("archive"), mode: 0o644 }]);
  await store.putIfAbsent(`snapshots/${source}/${snapshot.sha256}.tar.gz`, snapshot.archive);
  await pool.query(`INSERT INTO snapshots (tenant,workspace,sha256,files,bytes,compressed_bytes,expires_at,run_ids)
    VALUES ($1,'desk',$2,1,$3,$4,now()+interval '1 day','{retained}')`, [source, snapshot.sha256, snapshot.bytes, snapshot.archive.length]);
  await pool.query(`INSERT INTO shared_agents (tenant,workspace,revision,snapshot) VALUES ($1,'desk',1,$2)`, [source, snapshot.sha256]);
  await pool.query(`INSERT INTO platform_marks (tenant,kind,key,data) VALUES ($1,'avatar','workspace-desk',
    '{"ext":"png","b64":"iVBORw0KGgo=","at":1}')`, [source]);
  await pool.query(`INSERT INTO webhook_deliveries (id,tenant,workspace,event,status,body,destination,attempt_log)
    VALUES ($1,$2,'desk','completed','delivered','private payload','private destination','[{"body":"secret","statusCode":200}]')`, [move.id, source]);
  assert.ok(await createMove(move));
  assert.equal(await createMove({ ...move, id: `${move.id}-collision`, project: "other" }), undefined);

  assert.deepEqual((await projectMoveNames(target)).reserved, new Set(["new-desk"]));
  await assertProjectMoveAccess(source, "desk", false);
  await assert.rejects(assertProjectMoveAccess(source, "desk", true), { status: 409 });
  await assert.rejects(assertProjectMoveAccess(target, "new-desk", false), { status: 404 });
  await assert.rejects(pool.query("UPDATE workspace_heads SET seq=2 WHERE tenant=$1", [source]), { code: "FR409" });

  const { loadScheduleState, saveScheduleState } = await import("../src/flow-state.ts");
  const before = await loadScheduleState();
  const sourceKey = `${source}/desk/cron`;
  const unrelated = `${target}/unrelated/cron`;
  const after = structuredClone(before);
  after.lastFired[unrelated] = after.lastFired[sourceKey] = new Date().toISOString();
  assert.deepEqual(await saveScheduleState(before, after), new Set([sourceKey]));
  assert.equal((await loadScheduleState()).lastFired[unrelated], after.lastFired[unrelated]);
  assert.equal((await loadScheduleState()).lastFired[sourceKey], undefined);

  let interrupted = true;
  const hooks = {
    verify: async () => {},
    cutover: async (accepted: MoveOffer) => {
      if (interrupted) {
        interrupted = false;
        throw new Error("worker interrupted before commit");
      }
      await ormRequired().transaction((tx) => switchMove(tx, accepted));
    },
  };
  await advanceProjectMove(move.id, hooks, store);
  assert.equal((await readMove(move.id))?.execution?.phase, "copying");
  assert.equal(await pgBlobPins().guardDelete(source, "blob", sha, async () => store.delete(blobObjectKey(source, sha))), false);
  const transientStore = {
    ...store,
    putSourceIfAbsent: async (...args: Parameters<typeof store.putSourceIfAbsent>) => {
      if (args[0] === blobObjectKey(target, sha)) throw new Error("worker interrupted after copying the manifest");
      return store.putSourceIfAbsent(...args);
    },
  };
  await assert.rejects(advanceProjectMove(move.id, hooks, transientStore), /interrupted after copying the manifest/);
  const copying = (await readMove(move.id))!;
  assert.equal(copying.execution?.manifest?.copied, 0);
  assert.ok(await store.head(manifestObjectKey(target, ref)));
  await saveMove(copying, { execution: { ...copying.execution!, retryAt: 0 } });
  await advanceProjectMove(move.id, hooks, store);
  assert.equal((await readMove(move.id))?.execution?.phase, "verified");
  assert.equal(await pgBlobPins().guardDelete(target, "blob", sha, async () => store.delete(blobObjectKey(target, sha))), false);
  await assert.rejects(advanceProjectMove(move.id, hooks, store), /interrupted before commit/);
  const pending = (await readMove(move.id))!;
  assert.equal(pending.status, "moving");
  const { verifyProjectMoveRestore } = await import("../src/project-move-restore.ts");
  await verifyProjectMoveRestore(store);
  await saveMove(pending, { execution: { ...pending.execution!, retryAt: 0 } });
  await advanceProjectMove(move.id, hooks, store);
  await advanceProjectMove(move.id, hooks, store);

  const receipt = await readMove(move.id);
  assert.equal(receipt?.status, "moved");
  assert.deepEqual(receipt.execution?.checklist, ["secrets", "schedules", "notifications", "connections"]);
  assert.equal(receipt.notices.filter(({ action }) => action === "moved").length, 1);
  assert.deepEqual((await projectMoveNames(target)).reserved, new Set());
  await assert.rejects(assertProjectMoveAccess(source, "desk", false), { status: 404 });
  await assert.rejects(pool.query("INSERT INTO workspace_heads (tenant,workspace,revision_id,seq) VALUES ($1,'desk','other',1)", [source]), { code: "FR409" });
  await assertProjectMoveAccess(target, "new-desk", false);
  const { rows } = await pool.query("SELECT tenant,workspace,\"by\" FROM workspace_revisions WHERE id=$1", [revision]);
  assert.deepEqual(rows, [{ tenant: target, workspace: "new-desk", by: "original-author" }]);
  assert.deepEqual(await readAll(store, blobObjectKey(target, sha)), contents);
  const ledger = await pool.query("SELECT tenant,workspace,payer FROM ledger WHERE tenant IN ($1,$2)", [source, target]);
  assert.deepEqual(ledger.rows, [{ tenant: source, workspace: "desk", payer: "original-payer" }]);
  const history = await pool.query("SELECT record FROM run_records WHERE tenant=$1 AND workspace='new-desk' AND run_id='retained'", [target]);
  assert.equal(history.rows[0].record.billingOrigin, source);
  assert.equal(history.rows[0].record.startedBy, "original-actor");
  const accounting = await pool.query("SELECT data->'run' AS run FROM platform_marks WHERE tenant=$1 AND kind='project-move-usage' AND key='retained'", [source]);
  assert.equal(accounting.rows[0].run.steps[0].executionId, "exec-a");
  assert.equal(accounting.rows[0].run.steps[0].computeSecs, 8);
  assert.equal(accounting.rows[0].run.steps[0].instruction, undefined);
  assert.equal(accounting.rows[0].run.steps[0].supplyProvider, "anthropic");
  assert.deepEqual(accounting.rows[0].run.steps[0].tries, [{ n: 1, execution: "exec-a", attempt: 2, costUsd: 0.3, costEstimated: true }]);
  assert.equal(accounting.rows[0].run.steps[0].costEstimated, true);
  const sessions = await pool.query("SELECT owner,client,archived FROM code_sessions WHERE tenant=$1 ORDER BY owner", [target]);
  assert.deepEqual(sessions.rows, [{ owner: "former", client: null, archived: true }, { owner: "receiver", client: null, archived: false }]);
  assert.deepEqual(await readAll(store, `snapshots/${target}/${snapshot.sha256}.tar.gz`), snapshot.archive);
  assert.equal((await pool.query("SELECT snapshot FROM shared_agents WHERE tenant=$1", [target])).rows[0].snapshot, snapshot.sha256);
  assert.deepEqual((await pool.query("SELECT body,destination,attempt_log FROM webhook_deliveries WHERE tenant=$1", [target])).rows,
    [{ body: "{}", destination: null, attempt_log: [{ statusCode: 200 }] }]);
  assert.equal((await pool.query("SELECT data->>'ext' AS ext FROM platform_marks WHERE tenant=$1 AND key='workspace-new-desk'", [target])).rows[0].ext, "png");

  assert.equal(await assertProjectMoveAccess(target, "new-desk", false), "moved_target");
  const { assertNotPaused } = await import("../src/admin.ts");
  await assert.rejects(assertNotPaused(target, "new-desk"), { status: 423 });
  const { pgVaultStore } = await import("../src/vault-pg.ts");
  assert.equal(pgVaultStore(() => false, () => true).on(target, "new-desk"), true);
  assert.equal(pgVaultStore(() => false, () => true).on(target, "unrelated"), false);
  await saveMove(receipt!, { execution: { ...receipt!.execution!, phase: "done" } });
  assert.equal(await assertProjectMoveAccess(source, "desk", true, true), "recreate_source");
  await pool.query("INSERT INTO workspace_heads (tenant,workspace,revision_id,seq) VALUES ($1,'desk','new-head',1)", [source]);
  assert.equal(await assertProjectMoveAccess(source, "desk", false), "moved_target");

  const failed: MoveOffer = { ...move, id: move.id + "-failed", project: "storage",
    targetProject: "staged", execution: { phase: "reserved", startedAt: Date.now() } };
  const storageRows = [
    ["new-object", Buffer.from("written by staging")],
    ["existing-object", Buffer.from("present before staging")],
    ["indexed-object", Buffer.from("now named by a destination index")],
  ] as const;
  for (const [file, body] of storageRows) {
    const hash = sha256Hex(body);
    await store.putIfAbsent(blobKey(source, failed.project, hash), body);
    if (file === "existing-object") await store.putIfAbsent(blobKey(target, failed.targetProject!, hash), body);
    await pool.query(`INSERT INTO workspace_files (tenant,workspace,path,sha,size,mime,updated_at,by)
      VALUES ($1,$2,$3,$4,$5,'text/plain',now(),'test')`, [source, failed.project, file, hash, body.length]);
  }
  assert.ok(await createMove(failed));
  const { MoveExecutionError } = await import("../src/project-move-worker.ts");
  const rejecting = { verify: async () => {}, cutover: async () => { throw new MoveExecutionError("target_changed", "test rejection"); } };
  await advanceProjectMove(failed.id, rejecting, store);
  const stagedSha = sha256Hex(storageRows[0][1]);
  const stagedKey = blobKey(target, failed.targetProject!, stagedSha);
  const failAfterPut = {
    ...store,
    putSourceIfAbsent: async (...args: Parameters<typeof store.putSourceIfAbsent>) => {
      const result = await store.putSourceIfAbsent(...args);
      if (args[0] === stagedKey) throw new Error("copy interrupted after writing staged storage");
      return result;
    },
  };
  await assert.rejects(advanceProjectMove(failed.id, rejecting, failAfterPut), /after writing staged storage/);
  const retrying = (await readMove(failed.id))!;
  assert.ok(retrying.execution?.manifest?.createdStorage?.includes(stagedSha));
  assert.ok(await store.head(stagedKey));
  await saveMove(retrying, { execution: { ...retrying.execution!, retryAt: 0 } });
  await advanceProjectMove(failed.id, rejecting, store);
  const indexed = storageRows[2][1];
  const indexedSha = sha256Hex(indexed);
  await ormRequired().transaction(async (tx) => {
    const { sql } = await import("drizzle-orm");
    await tx.execute(sql`SELECT set_config('foldrun.project_move', ${failed.id}, true)`);
    await tx.execute(sql`INSERT INTO workspace_files (tenant,workspace,path,sha,size,mime,updated_at,by)
      VALUES (${target},${failed.targetProject!},'keep',${indexedSha},${indexed.length},'text/plain',now(),'test')`);
  });
  await advanceProjectMove(failed.id, rejecting, store);
  await advanceProjectMove(failed.id, rejecting, store);
  assert.equal((await readMove(failed.id))?.execution?.phase, "done");
  const [staged, preexisting, referenced] = storageRows.map(([, body]) => blobKey(target, failed.targetProject!, sha256Hex(body)));
  assert.equal(await store.head(staged), null);
  assert.ok(await store.head(preexisting));
  assert.ok(await store.head(referenced));

  // Rename the first arrival and move a second project into the freed name.
  const { confirmMoveSetup, moveSetup } = await import("../src/project-move-setup.ts");
  const { pgRevisionStore } = await import("../src/revision-store-pg.ts");
  const movedGeneration = projectMoveGeneration(target, "new-desk");
  assert.ok(movedGeneration);
  assert.ok((await schedulerMoveFences()).has(`${target}/new-desk`));
  const revisions = pgRevisionStore();
  await revisions.move(target, "new-desk", "renamed");
  assert.equal(projectMoveGeneration(target, "renamed"), movedGeneration);
  assert.ok((await schedulerMoveFences()).has(`${target}/renamed`));
  assert.notEqual(projectMoveGeneration(target, "new-desk"), movedGeneration);

  // An unrelated replacement at the old name receives its own generation
  // even though the most recent receipt is still the first move.
  const replacement = randomUUID();
  const addHead = async (tenant: string, name: string, id: string) => {
    await pool.query(`INSERT INTO workspace_revisions (id,tenant,workspace,seq,authored,state,"by",message,op_id)
      VALUES ($1,$2,$3,1,$4,$4,'test','deploy','op')`, [id, tenant, name, EMPTY_MANIFEST_ID]);
    await pool.query("INSERT INTO workspace_heads (tenant,workspace,revision_id,seq) VALUES ($1,$2,$3,1)", [tenant, name, id]);
  };
  await addHead(target, "new-desk", replacement);
  assert.notEqual(projectMoveGeneration(target, "new-desk"), movedGeneration);
  assert.equal(moveSetup(target, "new-desk"), undefined);
  await revisions.drop({ tenant: target, workspace: "new-desk" });

  // Give the second move its own empty destination layout in the database.
  await pool.query("UPDATE vault_scopes SET workspace='renamed' WHERE tenant=$1 AND workspace='new-desk'", [target]);
  for (const table of ["run_records", "run_step_state", "run_outputs", "code_sessions", "shared_agents", "shared_turns",
    "snapshots", "webhook_deliveries", "flow_state", "workspace_docs", "workspace_logs", "records_routing"]) {
    await pool.query(`UPDATE ${table} SET workspace='renamed' WHERE tenant=$1 AND workspace='new-desk'`, [target]);
  }
  const second = { ...move, id: move.id + "-second", project: "second", sourceInstance: randomUUID() };
  await addHead(source, second.project, second.sourceInstance);
  await createMove(second);
  for (let i = 0; i < 3; i++) await advanceProjectMove(second.id, hooks, store);
  assert.equal((await readMove(second.id))?.status, "moved");
  assert.equal(moveSetup(target, "renamed")?.moveId, move.id);
  assert.equal(moveSetup(target, "new-desk")?.moveId, second.id);
  await ormRequired().transaction((tx) => confirmMoveSetup(tx, target, "renamed"));
  const schedulerFences = await schedulerMoveFences();
  assert.equal(schedulerFences.has(`${target}/renamed`), false);
  assert.equal(schedulerFences.has(`${target}/new-desk`), true);

  const audit = await pool.query("SELECT tenant FROM audit_log WHERE detail->>'moveId'=$1", [move.id]);
  assert.deepEqual(new Set(audit.rows.map(({ tenant }) => tenant)), new Set([source, target]));
});

test("the object store keeps a cutover witness independently of a restored database", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "move-restore-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { rememberMoveCutover, verifyProjectMoveRestore } = await import("../src/project-move-restore.ts");
  const store = { ...fsBlobStore(dir), kind: "s3" as const };
  const move: MoveOffer = {
    id: "pm-test", source: "source", project: "desk", sourceActor: "admin", sourceStay: null, sourceInstance: "old-head",
    target: "target", status: "moving", expiresAt: new Date().toISOString(), revision: 0, notices: [],
    sendFingerprint: "test", decisions: {}, execution: { phase: "verified", startedAt: 100 },
  };
  await rememberMoveCutover(store, move);
  await assert.rejects(verifyProjectMoveRestore(store, async () => undefined), /disagree/);
  await verifyProjectMoveRestore(store, async () => move);
  await assert.rejects(verifyProjectMoveRestore(store, async () => ({ ...move, status: "accepted", execution: undefined })), /disagree/);
  await assert.rejects(verifyProjectMoveRestore(store, async () => ({ ...move, execution: { phase: "reserved", startedAt: 100 } })), /disagree/);
  await assert.rejects(verifyProjectMoveRestore(store, async () => ({ ...move, execution: { phase: "verified", startedAt: 200 } })), /identity/);
  await assert.rejects(verifyProjectMoveRestore(store, async () => ({ ...move, status: "moved", sourceInstance: "other-head" })), /identity/);
  await verifyProjectMoveRestore(store, async () => ({ ...move, status: "moved" }));
});
