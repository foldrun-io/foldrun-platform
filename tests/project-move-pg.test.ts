// Uses the same disposable PostgreSQL database as the other live DB tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

test("Postgres move inventory scopes row counts, blocks live work and detects unknown kinds", { skip: !url && "set FOLDRUN_TEST_DATABASE_URL" }, async (t) => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "foldrun-move-db-"));
  process.env.FOLDRUN_DATA = root;
  const { db, migrate } = await import("../src/db.ts");
  const { inventoryProjectMove, moveTargetStorage } = await import("../src/project-move.ts");
  await migrate();
  const pool = db()!;
  const hosted = (await pool.query("SELECT to_regclass('run_executions') AS table")).rows[0].table !== null;
  const { setVaultStore } = await import("../../foldrun-core/src/secrets.ts");
  const { pgVaultStore } = await import("../src/vault-pg.ts");
  let serveVault = true;
  setVaultStore(pgVaultStore(() => serveVault));
  const tenant = `move-${randomBytes(5).toString("hex")}`;
  const tables = [
    "records_routing", "shared_agents", "shared_turns", "session_turns", "workspace_docs", "workspace_logs", "run_records",
    "reservations", "flow_state", "workspace_files", "vault_scopes", "api_keys", "service_accounts", "oauth_connections",
    "repo_push_jobs", "gitlab_repo_hooks", "snapshots", "webhook_deliveries", "a2a_tasks", "trigger_events", "model_usage", ...(hosted ? ["run_executions"] : []),
  ];
  t.after(async () => {
    setVaultStore(null);
    for (const table of tables) await pool.query(`DELETE FROM ${table} WHERE tenant=$1`, [tenant]);
    await pool.end();
    await fs.rm(root, { recursive: true, force: true });
  });

  const project = path.join(root, tenant, "projects", "desk");
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, "AGENTS.md"), "---\nsecrets: [STALE_PROJECT, STALE_GRANT, FILE_ONLY]\n---\nDesk");
  await fs.writeFile(path.join(project, "secrets.json"), JSON.stringify({ STALE_PROJECT: { value: "mirror-canary" } }));
  await fs.writeFile(path.join(root, tenant, "secrets.json"), JSON.stringify({ STALE_GRANT: { workspaces: ["desk"] } }));
  const seed = (statement: string) => pool.query(statement, [tenant]);

  await seed(`INSERT INTO repo_push_jobs (tenant,project,connection_id,provider,repo_id,repo,branch,folder,linked_at,sha,pusher,delivery,status)
    SELECT $1,project,'conn','gitlab','1','org/repo','main','','now','sha','user',$1||delivery,status
    FROM (VALUES ('desk','a','success'),('desk','b','queued'),('other','c','in_progress')) jobs(project,delivery,status)`);
  await seed(`INSERT INTO gitlab_repo_hooks (id,tenant,connection_id,repo_id,hook_id,sealed) VALUES ($1,$1,$1,'1','hook','sealed')`);
  await seed(`INSERT INTO records_routing (tenant,workspace,state,gen)
    VALUES ($1,'desk','database',0)`);
  await seed(`INSERT INTO run_records (tenant,workspace,run_id,flow,status,live,started_at,summary,record)
    VALUES ($1,'desk',$1||'-queued','daily','queued',true,now()::text,'{}','{}'),
           ($1,'desk',$1||'-parked','daily','awaiting-approval',true,now()::text,'{}','{}'),
           ($1,'other',$1||'-foreign','daily','running',true,now()::text,'{}','{}')`);
  await seed(`INSERT INTO shared_agents (tenant,workspace,busy_run,busy_turn)
    VALUES ($1,'desk',$1||'-queued',$1||'-turn')`);
  await seed(`INSERT INTO shared_turns (id,tenant,workspace,kind,author,status,base_revision)
    VALUES ($1||'-turn',$1,'desk','turn','author','running',0)`);
  await seed(`INSERT INTO reservations (id,tenant,workspace,flow,run_id,usd,created_at)
    VALUES ($1,$1,'desk','daily',$1||'-queued',1,now())`);
  await seed(`INSERT INTO flow_state (tenant,workspace,flow,pending) VALUES ($1,'desk','daily','{"body":"payload-canary"}')`);
  await seed(`INSERT INTO workspace_files (tenant,workspace,path,sha,size,mime,updated_at,by)
    VALUES ($1,'desk','one',repeat('a',64),12,'text/plain',now(),'seed'), ($1,'desk','two',repeat('a',64),12,'text/plain',now(),'seed')`);
  await seed(`INSERT INTO vault_scopes (tenant,workspace,records)
    VALUES ($1,'desk','{"ONLY_NAME":{"value":"vault-canary"},"OAUTH_NAME":{"kind":"oauth2","value":"oauth-canary"}}')`);
  await seed(`INSERT INTO workspace_docs (tenant,workspace,kind,key,data)
    VALUES ($1,'desk','session-name','name','{}'), ($1,'desk','new-record-kind','new','{}'),
           ($1,'other','new-foreign-kind','new','{}')`);
  await seed(`INSERT INTO workspace_logs (tenant,workspace,kind,data)
    VALUES ($1,'desk','hook-delivery','{}')`);
  await seed(`INSERT INTO oauth_connections (tenant,key,record)
    VALUES ($1,'desk/OAUTH_NAME','{"token":"oauth-canary"}')`);
  await seed(`INSERT INTO api_keys (id,hash,prefix,label,tenant,created_at,workspaces)
    VALUES ($1,$1||'hash-canary','key-prefix','Project key',$1,now(),'["desk","other"]')`);

  if (hosted) {
    await seed(`INSERT INTO run_executions (tenant,execution_id,run_id,workspace,hold,seq,state,closed_at)
      VALUES ($1,$1||'-exec',$1||'-queued','desk','test',1,'closed',now())`);
  }
  await seed(`INSERT INTO vault_scopes (tenant,workspace,records)
    VALUES ($1,'','{"STALE_GRANT":{"workspaces":["other"]}}')`);
  const preview = await inventoryProjectMove(tenant, "desk");
  assert.ok(preview);
  for (const [code, count] of [["active_work", 1], ["live_runs", 2], ["shared_turns", 1], ["pending_deliveries", 1], ["unsettled_charges", 1], ["unclassified_records", 1]]) {
    assert.equal(preview.blockers.find((blocker) => blocker.code === code)?.count, count, String(code));
  }
  for (const [kind, count] of [["repo_push_jobs", 2], ["gitlab_repo_hooks", 1]] as const) {
    const item = preview.impact.find((row) => row.kind === kind);
    assert.equal(item?.count, count);
    assert.equal(item.disposition, "stays");
  }
  assert.equal(preview.impact.find((item) => item.kind === "storage_objects")?.bytes, 12);
  assert.equal(preview.impact.find((item) => item.kind === "api_key_grants")?.count, 1);
  assert.ok(preview.impact.some((item) => item.kind === "vault_secrets" && item.names?.includes("ONLY_NAME")));
  assert.doesNotMatch(JSON.stringify(preview), /canary|new-record-kind|new-foreign-kind/);
  if (hosted) assert.equal(preview.impact.find(({ kind }) => kind === "run_executions")?.disposition, "stays");
  assert.deepEqual(preview.impact.find(({ kind }) => kind === "unresolved_secrets")?.names?.sort(),
    ["FILE_ONLY", "STALE_GRANT", "STALE_PROJECT"]);
  assert.ok(!preview.impact.some(({ kind }) => kind === "secret_grants"));
  assert.equal((await pool.query("SELECT status FROM shared_turns WHERE id=$1", [tenant + "-turn"])).rows[0].status, "running");

  await seed("UPDATE vault_scopes SET records='{}' WHERE tenant=$1 AND workspace='desk'");
  const emptyVault = await inventoryProjectMove(tenant, "desk");
  assert.ok(emptyVault && !emptyVault.impact.some(({ kind }) => kind === "vault_secrets"));
  serveVault = false;
  const fileVault = await inventoryProjectMove(tenant, "desk");
  assert.deepEqual(fileVault?.impact.find(({ kind }) => kind === "vault_secrets")?.names, ["STALE_PROJECT"]);
  assert.deepEqual(fileVault?.impact.find(({ kind }) => kind === "inherited_secrets")?.names, ["STALE_GRANT"]);

  serveVault = true;
  await seed("DELETE FROM vault_scopes WHERE tenant=$1 AND workspace=''");
  const unimportedVault = await inventoryProjectMove(tenant, "desk");
  assert.deepEqual(unimportedVault?.impact.find(({ kind }) => kind === "inherited_secrets")?.names, ["STALE_GRANT"]);
  assert.equal((await seed("SELECT 1 FROM vault_scopes WHERE tenant=$1 AND workspace=''")).rowCount, 0);

  await fs.writeFile(path.join(project, "..", ".desk.deployed"), JSON.stringify({ commit: "file-commit", at: "2026-12-18" }));
  const fileReceipt = await inventoryProjectMove(tenant, "desk");
  assert.equal(fileReceipt?.impact.find(({ kind }) => kind === "deploy_receipt")?.count, 1);
  await seed(`INSERT INTO workspace_docs (tenant,workspace,kind,key,data)
    VALUES ($1,'desk','deployed','commit','{"commit":"row-commit","at":"2026-12-19"}')`);
  const bothReceipts = await inventoryProjectMove(tenant, "desk");
  assert.equal(bothReceipts?.impact.find(({ kind }) => kind === "deploy_receipt")?.count, 1);

  await seed("DELETE FROM flow_state WHERE tenant=$1 AND workspace='desk'");
  for (const dir of [".webhook-deliveries", ".webhook-subscriptions"]) {
    await fs.mkdir(path.join(root, dir));
    await fs.writeFile(path.join(root, dir, tenant + ".json"), JSON.stringify({
      deliveries: { old: { workspace: "desk", status: "pending" } },
    }));
  }
  await fs.writeFile(path.join(root, "triggers.json"), JSON.stringify({ pending: { [`${tenant}/desk/daily`]: {} } }));
  const staleQueues = await inventoryProjectMove(tenant, "desk");
  assert.ok(staleQueues && !staleQueues.blockers.some(({ code }) => code === "pending_deliveries"));

  await seed("UPDATE records_routing SET state='files' WHERE tenant=$1 AND workspace='desk'");
  await seed("DELETE FROM reservations WHERE tenant=$1 AND workspace='desk'");
  await seed(`INSERT INTO trigger_events (tenant,workspace,t,flow,trigger,outcome)
    VALUES ($1,'desk','today','daily','schedule','fired'), ($1,'desk','now','hourly','schedule','fired')`);
  await fs.mkdir(path.join(project, "runs"));
  await fs.writeFile(path.join(project, "runs", "done.json"), JSON.stringify({ id: "done", status: "completed" }));
  await fs.writeFile(path.join(project, "trigger-log.jsonl"), "{}\n");
  await seed(`INSERT INTO model_usage (id,tenant,day,kind,run_id,provider,model,cost_usd,status,price_version,settled_key)
    VALUES ($1||'-file-usage',$1,'2026-12-19','run','done','test','test',1,'closed',1,NULL),
           ($1||'-row-usage',$1,'2026-12-19','run',$1||'-queued','test','test',1,'closed',1,'settled'),
           ($1||'-foreign-usage',$1,'2026-12-19','run',$1||'-foreign','test','test',1,'closed',1,NULL)`);
  const fileRecords = await inventoryProjectMove(tenant, "desk");
  assert.ok(fileRecords);
  assert.ok(!fileRecords.blockers.some(({ code }) => code === "live_runs"));
  assert.equal(fileRecords.impact.find(({ kind }) => kind === "runs")?.count, 1);
  assert.equal(fileRecords.impact.find(({ kind }) => kind === "trigger_history")?.count, 2, "one file event and one hook delivery");
  assert.equal(fileRecords.impact.find(({ kind }) => kind === "model_usage")?.count, 1);
  assert.equal(fileRecords.blockers.find(({ code }) => code === "unsettled_charges")?.count, 1);

  const storage = path.join(root, tenant, "storage", "desk");
  await fs.mkdir(storage, { recursive: true });
  await fs.writeFile(path.join(storage, "index.json"), JSON.stringify({
    version: 1, files: [{ path: "latest", sha: "b".repeat(64), size: 100 }],
  }));
  const fileTotal = await moveTargetStorage(tenant, ["desk"]);
  await seed("UPDATE records_routing SET state='database' WHERE tenant=$1 AND workspace='desk'");
  const rowRecords = await inventoryProjectMove(tenant, "desk");
  assert.equal(rowRecords?.impact.find(({ kind }) => kind === "model_usage")?.count, 1);
  assert.ok(rowRecords && !rowRecords.blockers.some(({ code }) => code === "unsettled_charges"));
  const dbTotal = await moveTargetStorage(tenant, ["desk"]);
  assert.ok(fileTotal !== null && dbTotal !== null);
  assert.equal(fileTotal - dbTotal, 100 - 24);

  const beforeDefault = (await pool.query("SELECT state FROM records_routing WHERE tenant='*' AND workspace='*'")).rows[0];
  try {
    await seed("DELETE FROM records_routing WHERE tenant=$1 AND workspace='desk'");
    await pool.query(`INSERT INTO records_routing (tenant,workspace,state,gen) VALUES ('*','*','database',0)
      ON CONFLICT (tenant,workspace) DO UPDATE SET state='database'`);
    assert.equal(await moveTargetStorage(tenant, ["desk"]), dbTotal);
  } finally {
    if (beforeDefault) await pool.query("UPDATE records_routing SET state=$1 WHERE tenant='*' AND workspace='*'", [beforeDefault.state]);
    else await pool.query("DELETE FROM records_routing WHERE tenant='*' AND workspace='*'");
  }
});
