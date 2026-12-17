// The assistant reads only the asking account's files: a link inside a
// workspace — at the end of the path or anywhere on the way — never leads
// it into another account.
//
//   node --test tests/assistant-read-scope.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-assistant-read-"));
delete process.env.FOLDRUN_DATABASE_URL;

const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
const { readReadable } = await import("../src/assistant/engine.ts");

test("a workspace's own files read; a link to another account's does not", () => {
  const mine = workspaceDir("acme", "desk");
  const theirs = workspaceDir("rival", "desk");
  fs.mkdirSync(path.join(mine, "knowledge"), { recursive: true });
  fs.mkdirSync(path.join(theirs, "knowledge"), { recursive: true });
  fs.writeFileSync(path.join(mine, "knowledge", "own.md"), "ours");
  fs.writeFileSync(path.join(theirs, "knowledge", "secret.md"), "theirs");
  fs.symlinkSync(path.join(theirs, "knowledge"), path.join(mine, "knowledge", "linked-dir"));
  fs.symlinkSync(path.join(theirs, "knowledge", "secret.md"), path.join(mine, "knowledge", "linked.md"));

  fs.mkdirSync(path.join(mine, "scripts"));
  fs.writeFileSync(path.join(mine, "scripts/report.py"), "print(1)");
  assert.equal(readReadable("acme", "desk", "scripts/report.py"), "print(1)");
  assert.equal(readReadable("acme", "desk", "knowledge/own.md"), "ours");
  assert.equal(readReadable("acme", "desk", "Knowledge/own.md"), null);
  fs.writeFileSync(path.join(mine, "hooks.json"), "{}");
  assert.equal(readReadable("acme", "desk", "HOOKS.json"), null);
  assert.equal(readReadable("acme", "desk", "knowledge/linked.md"), null);
  assert.equal(readReadable("acme", "desk", "knowledge/linked-dir/secret.md"), null);
  assert.equal(readReadable("acme", "desk", "../../rival/workspaces/desk/knowledge/secret.md"), null);
  assert.equal(readReadable("acme", "other", "knowledge/own.md"), null);
});

test("a model address outside the assistant's allowed hosts is named, not dialled", async () => {
  const { unreachableModelHost } = await import("../src/assistant/engine.ts");
  const hosts = "api.anthropic.com";
  assert.equal(unreachableModelHost({}, hosts), null);
  assert.equal(unreachableModelHost({ ANTHROPIC_BASE_URL: "https://api.anthropic.com" }, hosts), null);
  assert.equal(unreachableModelHost({ ANTHROPIC_BASE_URL: "https://gateway.example.com/v1" }, hosts), "gateway.example.com");
  assert.equal(unreachableModelHost({ ANTHROPIC_BASE_URL: "https://gateway.example.com/v1" }, ""), null);
  assert.equal(unreachableModelHost({ ANTHROPIC_BASE_URL: "https://gateway.example.com/v1" }, undefined), null);
});

test("project tools list all pages and continue a UTF-8 file at a byte boundary", async () => {
  const { assistantTools, ASSISTANT_LIMITS } = await import("../src/assistant/engine.ts");
  const dir = path.join(workspaceDir("acme", "pages"), "state");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i <= 100; i++) fs.writeFileSync(path.join(dir, String(i).padStart(3, "0")), "");
  const prefix = "a".repeat(ASSISTANT_LIMITS.workspaceRead - 1);
  fs.writeFileSync(path.join(dir, "100"), prefix + "🐦tail");
  const tools = assistantTools("acme", "pages", new Map(), new Map(), () => {}, { current: null });
  const list = tools.find(t => t.name === "list_workspace")!;
  assert.match(await list.run({}), /Next offset: 100/);
  fs.writeFileSync(path.join(dir, "000-before"), "inserted after the first page");
  assert.equal(await list.run({ offset: "100" }), "state/100 (" + Buffer.byteLength(prefix + "🐦tail") + " bytes)");
  const propose = tools.find(t => t.name === "propose_file")!;
  await propose.run({ path: "flows/new.md", content: "flow" });
  assert.match(await list.run({}), /flows\/new.md .*\(proposed\)/);
  await tools.find(t => t.name === "drop_file")!.run({ path: "flows/new.md" });
  assert.doesNotMatch(await list.run({}), /flows\/new.md|000-before/);
  const read = tools.find(t => t.name === "read_workspace_file")!;
  assert.ok((await read.run({ path: "state/100" })).includes("Next byte offset: " + prefix.length));
  assert.match(await read.run({ path: "state/100", offset: String(prefix.length) }), /🐦tail/);
  fs.renameSync(dir, path.join(path.dirname(dir), "State"));
  assert.match(await read.run({ path: "state/100" }), /not a file you can read/);
});

test("neither a direct read nor the inventory exposes staged credentials or vault files", async () => {
  const ws = workspaceDir("acme", "private");
  const { assistantTools } = await import("../src/assistant/engine.ts");
  for (const rel of ["agents/a/.secret-files/key", "state/secrets.json", "state/browser/login.json", "secrets.json", "agents/a/.env", "storage/private.txt", "files/marked.txt", "State/Browser/auth.JSON", "HOOKS.JSON", "agents/a/Secrets.JSON"]) {
    fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws, rel), "private fixture");
    assert.equal(readReadable("acme", "private", rel), null);
    const tools = assistantTools("acme", "private", new Map(), new Map(), () => {}, { current: null });
    assert.ok(!(await tools.find(t => t.name === "list_workspace")!.run({})).includes(rel));
  }
});

test("stored files use the artifact index, the byte range and the secret mark", async () => {
  const { harvestFiles, putFile } = await import("../../foldrun-core/src/storage.ts");
  const { assistantTools } = await import("../src/assistant/engine.ts");
  const ws = workspaceDir("acme", "stored");
  fs.mkdirSync(path.join(ws, "storage"), { recursive: true });
  await putFile("acme", "stored", "note.txt", Buffer.from("public text"), "run:fixture");
  fs.writeFileSync(path.join(ws, "storage", "marked.txt"), "private text");
  await harvestFiles("acme", "stored", "run:fixture", { check: async () => "contains a secret" });
  const tools = assistantTools("acme", "stored", new Map(), new Map(), () => {}, { current: null });
  const list = await tools.find(t => t.name === "list_workspace")!.run({});
  assert.match(list, /storage\/note.txt/);
  assert.doesNotMatch(list, /marked.txt/);
  const read = tools.find(t => t.name === "read_workspace_file")!;
  assert.match(await read.run({ path: "storage/note.txt", offset: "7" }), /\ntext\n/);
  const indexFile = path.join(process.env.FOLDRUN_DATA!, "acme/storage/stored/index.json");
  const index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  const note = index.files.find((f: { path: string }) => f.path === "note.txt");
  note.size = 3;
  fs.writeFileSync(indexFile, JSON.stringify(index));
  assert.match(await read.run({ path: "storage/note.txt", offset: "7" }), /\ntext\n/);
  note.size = 100;
  fs.writeFileSync(indexFile, JSON.stringify(index));
  assert.doesNotMatch(await read.run({ path: "storage/note.txt" }), /Next byte offset/);
  assert.doesNotMatch(await read.run({ path: "storage/marked.txt" }), /private text/);
});

test("a draft distinguishes unread agent and flow definitions from missing targets", async () => {
  const { mergedIssues } = await import("../src/assistant/shared.ts");
  const { CHECK_LIMITS } = await import("../../foldrun-core/src/workspace-check.ts");
  const root = workspaceDir("acme", "partial");
  for (const rel of [".claude/agents/review.md", "flows/sub.md"]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), "");
    fs.truncateSync(path.join(root, rel), CHECK_LIMITS.maxDefinitionFileBytes + 1);
  }
  const issues = mergedIssues("acme", "partial", [{ path: "flows/main.md", content: "1. [[review]]\n2. [[flow:sub]]\n3. [[ghost]]" }]);
  assert.ok(issues.some(i => i.where === "workspace" && i.level === "warn"));
  assert.ok(issues.some(i => i.level === "error" && i.message.includes("ghost")));
  assert.ok(!issues.some(i => i.level === "error" && /review|flow:sub/.test(i.message)));
});

test("the assistant lists only retained paths and reports an incomplete inventory", async t => {
  const { CHECK_LIMITS } = await import("../../foldrun-core/src/workspace-check.ts");
  const { assistantTools } = await import("../src/assistant/engine.ts");
  const { mergedIssues } = await import("../src/assistant/shared.ts");
  const saved = CHECK_LIMITS.maxInventoryFiles;
  t.after(() => Object.assign(CHECK_LIMITS, { maxInventoryFiles: saved }));
  Object.assign(CHECK_LIMITS, { maxInventoryFiles: 1 });
  const root = workspaceDir("acme", "bounded");
  fs.mkdirSync(root, { recursive: true });
  for (const name of ["one.md", "two.md"]) fs.writeFileSync(path.join(root, name), "x");
  const tools = assistantTools("acme", "bounded", new Map(), new Map(), () => {}, { current: null });
  const list = await tools.find(t => t.name === "list_workspace")!.run({});
  assert.equal(list.match(/(?:one|two)\.md/g)?.length, 1);
  assert.match(list, /Partial project inventory.*omitted paths: 1/);
  assert.ok(mergedIssues("acme", "bounded", []).some(i => i.level === "warn" && i.message.includes("1 of 2")));
});
