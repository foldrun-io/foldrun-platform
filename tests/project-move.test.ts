import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SKILL_HISTORY_PREFIX } from "../../foldrun-core/src/history.ts";
import { fsBlobStore } from "../../foldrun-core/src/blob-store.ts";
import { localRevisionStore } from "../../foldrun-core/src/revision-store.ts";
import { setMirrorGate } from "../../foldrun-core/src/mirror-base.ts";
import { deleteWorkspacePath, workspaceDir, writeWorkspaceFile } from "../../foldrun-core/src/store.ts";
import { flushRevisions, resetJournalForTests, setRevisionBackend, syncFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";
import { inventoryProjectMove } from "../src/project-move.ts";

test("project move inventory summarizes held records and reports blockers without changing files", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "foldrun-move-platform-"));
  const old = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  t.after(async () => {
    if (old === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = old;
    await fs.rm(root, { recursive: true, force: true });
  });
  const seeded = new Map<string, string>();
  async function seed(file: string, body: unknown) {
    const full = path.join(root, file);
    const text = typeof body === "string" ? body : JSON.stringify(body);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, text);
    seeded.set(full, text);
  }

  const prefix = "source/workspaces/desk/";
  await seed(prefix + "AGENTS.md", "---\nsecrets: [TEAM_TOKEN, NEEDS_SETUP]\n---\nproject body");
  await seed(prefix + "flows/callback.md", "---\ntrigger: webhook\na2a: { publish: true }\n---\n");
  await seed(prefix + "flows/nightly.md", "---\ntrigger: schedule\nschedule: '0 0 * * *'\n---\n");
  await seed(prefix + "flows/example/flow.md", "---\ntrigger: webhook\n---");
  await seed(prefix + "agents/writer/flows/local.md", "---\ntrigger: schedule\n---");
  await seed(prefix + "state/cursor.json", { cursor: 9 });
  await seed(prefix + "memory/notes.md", "project memory");
  await seed(prefix + "assets/icon.png", "asset bytes");
  await seed(prefix + "skills/review/SKILL.md", "review");
  await seed(prefix + "runs/queued.json", { id: "queued", status: "queued" });
  await seed(prefix + "runs/parked.json", { id: "parked", status: "awaiting-approval" });
  await seed(prefix + "runs/done.json", { id: "done", status: "completed" });
  await seed(prefix + "runs/done/outputs/writer/report.txt", "artifact bytes");
  await seed(prefix + ".repo.json", { provider: "github", repo: "example/repo", connectionId: "conn", repoId: "1", branch: "main", linkedBy: "actor", linkedAt: "recent" });
  await seed(prefix + "secrets.json", { PROJECT_TOKEN: { value: "vault-canary" }, SIGN_IN: { kind: "oauth2", value: "oauth-canary" } });
  await seed("source/secrets.json", { TEAM_TOKEN: { value: "team-canary", workspaces: ["desk"] } });
  await seed("source/AGENTS.md", "---\nnotify: { email: notify-canary@example.test, url: https://notify-canary.example.test }\n---");
  await seed("source/workspaces/.desk.deployed", { commit: "receipt-canary", at: "2026-12-19" });
  await seed(prefix + "storage/public-urls.json", { held: "share-canary" });
  await seed("source/.history/desk/one.json", { id: "one", message: SKILL_HISTORY_PREFIX + JSON.stringify({
    directory: "review", id: "skill_" + "a".repeat(32), title: null, at: new Date().toISOString(), flat: false,
    action: "publish", release: { version: "1", name: "review", description: "a skill", digest: "a".repeat(64) },
  }) });
  await seed("source/files/desk/index.json", {
    version: 1, files: [{ path: ".foldrun/run-inputs/done/held", size: 30, sha: "a".repeat(64) }, { path: "held", size: 30, sha: "a".repeat(64) }],
    uploads: { ticket: { expiresAt: Date.now() + 60_000 } },
  });
  await seed("source/snapshots.json", [{ workspace: "desk", compressedBytes: 42 }, { workspace: "other", compressedBytes: 9999 }]);
  await seed("source/oauth-connections.json", { "desk/SIGN_IN": { token: "oauth-connection-canary" } });
  await seed("source/unsettled/done.json", { workspace: "desk" });
  await seed(".webhook-deliveries/source.json", { deliveries: {
    a: { workspace: "desk", status: "pending", body: "notify-canary" },
    b: { workspace: "other", status: "pending" },
  } });
  await seed("keys.json", [
    { tenant: "source", workspaces: ["desk"], prefix: "key-prefix", hash: "key-hash-canary" },
    { tenant: "source", a2a: { workspace: "desk" }, prefix: "a2a-prefix" },
    { tenant: "source", workspaces: ["desk", "other"], prefix: "shared-prefix" },
    { tenant: "unrelated", workspaces: ["desk"], prefix: "foreign-canary" },
  ]);
  await seed("service-accounts.json", [{ tenant: "source", workspace: "desk", id: "service" }]);
  await seed("users.json", [{ tenant: "source", workspaces: ["desk"] }]);
  await seed("shares.json", [{ tenant: "source", workspace: "desk", token: "share-canary" }]);

  const preview = await inventoryProjectMove("source", "desk");
  assert.ok(preview);
  const item = (kind: string, disposition: string) => preview.impact.find((row) => row.kind === kind && row.disposition === disposition);
  assert.deepEqual(preview.blockers, [
    { code: "live_runs", count: 2 }, { code: "unsettled_charges", count: 1 }, { code: "pending_deliveries", count: 1 },
  ]);
  assert.equal(item("storage_objects", "moves")?.bytes, 30);
  assert.equal(item("storage_paths", "moves")?.count, 2);
  assert.deepEqual(item("vault_secrets", "moves")?.names, ["PROJECT_TOKEN"]);
  assert.deepEqual(item("vault_secrets", "reconnect")?.names, ["SIGN_IN"]);
  assert.deepEqual(item("inherited_secrets", "stays")?.names, ["TEAM_TOKEN"]);
  assert.deepEqual(item("unresolved_secrets", "reconnect")?.names, ["NEEDS_SETUP"]);
  for (const [kind, disposition] of [
    ["source_revisions", "moves"], ["state", "moves"], ["memory", "moves"], ["run_artifacts", "moves"],
    ["schedules", "moves"], ["inbound_endpoints", "reconnect"], ["a2a_publications", "revoked"], ["assets", "moves"],
    ["snapshots", "moves"], ["notify_history", "moves"], ["member_grants", "revoked"], ["repo_link", "reconnect"],
    ["oauth_connections", "reconnect"], ["skill_publications", "moves"], ["skill_versions", "moves"], ["service_accounts", "moves"], ["upload_tickets", "revoked"],
    ["api_keys", "revoked"], ["a2a_keys", "revoked"], ["api_key_grants", "revoked"], ["public_links", "revoked"],
    ["deploy_receipt", "stays"], ["notify_config", "reconnect"],
  ]) assert.equal(item(kind, disposition)?.count, 1, kind);
  assert.doesNotMatch(JSON.stringify(preview), /canary|project body|artifact bytes/);
  for (const [file, body] of seeded) assert.equal(await fs.readFile(file, "utf8"), body);
  await assert.rejects(fs.stat(path.join(root, prefix, "runs/.index.json")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(root, "source/storage")), { code: "ENOENT" });

  await seed(prefix + "agents/reviewer/agent.md", "---\ntools: [{shared-tool: ask}]\nskills: review, lint\n---");
  await seed("source/library/tools/shared-tool.md", "---\ncommand: echo shared\n---");
  await seed("source/library/skills/review/SKILL.md", "---\nname: review\n---");
  await seed("source/library/skills/lint/SKILL.md", "---\nname: lint\n---");
  await seed(prefix + "tools/email.md", '---\ncommand: echo ${FLAT_TOOL_KEY}\n---');
  await seed(prefix + "hooks/audit/hook.md", "---\non: run.after\nsecrets: [HOOK_KEY]\n---");
  await seed(prefix + "hooks/audit/run.mjs", "export {}");
  await seed(prefix + "runs/imported.json.imported-2026-12-19-2", { status: "queued" });
  await seed(prefix + "trigger-log.jsonl.imported-2026-12-19", "{}\n");
  const withArchives = await inventoryProjectMove("source", "desk");
  assert.ok(withArchives);
  assert.deepEqual(withArchives.blockers, preview.blockers);
  assert.equal(withArchives.impact.find((row) => row.kind === "imported_record_archives" && row.disposition === "stays")?.count, 2);
  assert.ok(withArchives.storageBytes !== null);
  assert.deepEqual(withArchives.impact.find((row) => row.kind === "unresolved_secrets")?.names?.sort(),
    ["FLAT_TOOL_KEY", "HOOK_KEY", "NEEDS_SETUP"]);
  assert.equal(withArchives.impact.find((row) => row.kind === "runs")?.count, 3);
  assert.deepEqual(withArchives.impact.find((row) => row.kind === "inherited_library")?.names?.sort(),
    ["lint", "review", "shared-tool"]);

  await seed("shares.json", []);
  await seed(prefix + "storage/public-urls.json", {});
  await seed(prefix + "project.md", "---\nnotify: override-canary@example.test\n---");
  await seed(prefix + "AGENTS.md", "---\nnotify: false\n---");
  const disabled = await inventoryProjectMove("source", "desk");
  assert.ok(disabled && !disabled.impact.some(({ kind }) => kind === "public_links" || kind === "notify_config"));
  await seed(prefix + "AGENTS.md", "---\nnotify: project-canary@example.test\n---");
  const override = await inventoryProjectMove("source", "desk");
  assert.deepEqual(override?.impact.find(({ kind }) => kind === "notify_config"), {
    kind: "notify_config", disposition: "reconnect", count: 1,
  });

  for (const [file, contents, kind] of [
    [".assistant-queue/claimed/a.json", { tenant: "source", workspace: "desk" }, "assistant_jobs"],
    ["source/extract/jobs/xj-1234567890.json", { tenant: "source", workspace: "desk", status: "running", finishedAt: null }, "extract_jobs"],
    [".a2a-tasks/source.json", { v: 1, tasks: [{ tenant: "source", workspace: "desk", state: "admitting" }] }, "a2a_tasks"],
  ] as const) {
    await seed(file, contents);
    const report = await inventoryProjectMove("source", "desk");
    assert.ok(report?.blockers.some(({ code }) => code === "active_work"), kind);
    assert.equal(report.impact.find((row) => row.kind === kind)?.count, 1);
    await fs.unlink(path.join(root, file));
  }
  await fs.unlink(path.join(root, "source/unsettled/done.json"));
  await seed("source/reservations.json", [{ workspace: "desk" }, { workspace: "other" }]);
  const held = await inventoryProjectMove("source", "desk");
  assert.equal(held?.impact.find((row) => row.kind === "billing_holds" && row.disposition === "stays")?.count, 1);
  assert.equal(held?.blockers.find(({ code }) => code === "unsettled_charges")?.count, 1);

  await seed("source/files/desk/index.json", "null");
  const malformed = await inventoryProjectMove("source", "desk");
  assert.ok(malformed?.blockers.some(({ code }) => code === "inventory_unavailable"));
  assert.equal(malformed?.storageBytes, null);

  await seed(prefix + "runs/stray.json.stray-2026-12-19", { status: "completed" });
  const unknown = await inventoryProjectMove("source", "desk");
  assert.ok(unknown?.blockers.some(({ code }) => code === "unclassified_records"));
  assert.equal(unknown?.storageBytes, null);
  assert.equal(await inventoryProjectMove("source", "absent"), null);
});

test("move preview honors head deletions on a stale mirror and retains local additions", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "foldrun-move-mirror-"));
  const old = process.env.FOLDRUN_DATA;
  setRevisionBackend({ blobs: fsBlobStore(path.join(root, "blobs")), revisions: localRevisionStore(path.join(root, "revisions")) },
    { journal: () => true, read: () => true });
  setMirrorGate(() => true);
  t.after(async () => {
    setRevisionBackend(null);
    setMirrorGate(null);
    resetJournalForTests();
    if (old === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = old;
    await fs.rm(root, { recursive: true, force: true });
  });

  const writer = path.join(root, "writer");
  const mirror = path.join(root, "mirror");
  process.env.FOLDRUN_DATA = writer;
  await fs.mkdir(path.join(writer, "source", "projects", "desk"), { recursive: true });
  const config = "Desk\n";
  const deleted = "---\ntrigger: webhook\na2a: { publish: true }\n---\n";
  const local = "---\ntrigger: schedule\n---\n";
  writeWorkspaceFile("source", "desk", "AGENTS.md", config);
  writeWorkspaceFile("source", "desk", "flows/deleted.md", deleted);
  await flushRevisions();
  process.env.FOLDRUN_DATA = mirror;
  assert.equal(await syncFromHeads("source", "desk"), "synced");
  process.env.FOLDRUN_DATA = writer;
  deleteWorkspacePath("source", "desk", "flows/deleted.md");
  await flushRevisions();

  process.env.FOLDRUN_DATA = mirror;
  const flows = path.join(workspaceDir("source", "desk"), "flows");
  await fs.writeFile(path.join(flows, "local.md"), local);
  const report = await inventoryProjectMove("source", "desk");
  assert.ok(report);
  assert.equal(report.meteredBytes, Buffer.byteLength(config + local));
  assert.equal(report.impact.find(({ kind }) => kind === "schedules")?.count, 1);
  assert.ok(!report.impact.some(({ kind }) => kind === "inbound_endpoints" || kind === "a2a_publications"));
  assert.equal(await fs.readFile(path.join(flows, "deleted.md"), "utf8"), deleted);
});
