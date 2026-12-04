// Plan limits, slice 2 (FOL-713 step 6): work at once. Runs at once is the
// plan's `concurrency` lever (the queue already holds a run past it); the
// cloud koder turns and the cloud browsers at once are levers of their own,
// read only where the install charges, and a turn past its figure waits in
// the queue (queue.ts), never fails. No figure is written in code: each
// test brings its own.
//
//   node --test tests/plan-limits-at-once.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-at-once-"));
process.env.FOLDRUN_DATA = root;
delete process.env.FOLDRUN_DATABASE_URL;

const { accountBrowsers, accountCodeSessions, accountConcurrency, isCodeTurn } = await import("../src/limits.ts");
const { countRunningCodeTurns, runningWorkCounts } = await import("../src/queue.ts");
const { billing } = await import("../src/billing.ts");
const { writeRun } = await import("../../foldrun-core/src/store.ts");
type RunRecord = import("../../foldrun-core/src/store.ts").RunRecord;

for (const ws of ["desk", "other"]) {
  const dir = path.join(root, "acme/workspaces", ws);
  fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), `---\nname: ${ws}\n---\n`);
}
const step = { agent: "coder", instruction: "x", group: 1, optional: false, status: "pending", events: [], result: null } as unknown as RunRecord["steps"][number];
const put = (ws: string, id: string, status: RunRecord["status"], extra: Partial<RunRecord> = {}) =>
  writeRun("acme", ws, { id, flow: "adhoc:coder", status, startedAt: new Date().toISOString(), finishedAt: null, steps: [step], ...extra } as RunRecord);

/** billing() with its methods swapped for the test, put back after. */
async function withBilling(over: Partial<ReturnType<typeof billing>>, body: () => Promise<void>) {
  const b = billing() as unknown as Record<string, unknown>;
  const prev = Object.fromEntries(Object.keys(over).map((k) => [k, b[k]]));
  Object.assign(b, over);
  try {
    await body();
  } finally {
    Object.assign(b, prev);
  }
}

test("a cloud koder turn: a run on a snapshot of the folder, or a session's own turn; nothing else", () => {
  assert.equal(isCodeTurn({ snapshot: { id: "a".repeat(64) } }), true);
  assert.equal(isCodeTurn({ context: { id: "s1", key: "s1", session: true } as RunRecord["context"] }), true);
  assert.equal(isCodeTurn({ context: { id: "s1", key: "s1" } as RunRecord["context"] }), false, "a conversation's turn that is not the session's own");
  assert.equal(isCodeTurn({}), false);
  // A cloud job sent with no folder: its conversation is named for the job (foldrun-cli cloudJobContext; Codex r1 #3).
  assert.equal(isCodeTurn({ context: { id: "code-0123456789abcdef.job2-a1b2c3", key: "k" } as RunRecord["context"] }), true);
  assert.equal(isCodeTurn({ context: { id: "support-chat-42", key: "k" } as RunRecord["context"] }), false);
  // A caller's own conversation that only ends like a job is not one (Codex r2 #4).
  assert.equal(isCodeTurn({ context: { id: "invoice.job2-a1b2c3", key: "k" } as RunRecord["context"] }), false);
});

test("the levers are the plan's, read only where the install charges; a missing, zero or fractional one is none", async () => {
  await withBilling({ enabled: () => true, plan: async () => ({ concurrency: 2, codeSessions: 1, browsers: 3 }) }, async () => {
    assert.equal(await accountCodeSessions("acme"), 1);
    assert.equal(await accountBrowsers("acme"), 3);
  });
  await withBilling({ enabled: () => false, plan: async () => ({ codeSessions: 1, browsers: 3 }) }, async () => {
    assert.equal(await accountCodeSessions("acme"), null, "self-hosted: no plan holds it");
    assert.equal(await accountBrowsers("acme"), null);
  });
  await withBilling({ enabled: () => true, plan: async () => ({ codeSessions: 0, browsers: 1.5 }) }, async () => {
    assert.equal(await accountCodeSessions("acme"), null);
    assert.equal(await accountBrowsers("acme"), null);
  });
  await withBilling({ enabled: () => true, plan: async () => ({ browsersUnlimited: true as const }) }, async () => {
    assert.equal(await accountBrowsers("acme"), "unlimited");
  });
  await withBilling({ enabled: () => true, plan: async () => null }, async () => {
    assert.equal(await accountCodeSessions("acme"), null);
  });
});

test("what holds a slot: running runs, and the cloud koder turns among them, across projects, one run left out", async () => {
  put("desk", "r-koder-1", "running", { snapshot: { id: "b".repeat(64) } } as Partial<RunRecord>);
  put("other", "r-koder-2", "running", { context: { id: "s2", key: "s2", session: true } } as Partial<RunRecord>);
  put("desk", "r-plain", "running");
  put("desk", "r-koder-done", "completed", { snapshot: { id: "c".repeat(64) } } as Partial<RunRecord>);
  put("desk", "r-koder-queued", "queued", { snapshot: { id: "d".repeat(64) } } as Partial<RunRecord>);
  assert.equal(await countRunningCodeTurns("acme", ""), 2);
  assert.equal(await countRunningCodeTurns("acme", "r-koder-1"), 1, "the run asking is not counted against itself");
  assert.deepEqual(await runningWorkCounts("acme"), { runs: 3, codeTurns: 2 });
});

test("the account's own concurrency: lowers the plan's runs at once, never raises it (Codex r1 #13)", async () => {
  const file = path.join(root, "acme/AGENTS.md");
  await withBilling({ enabled: () => true, plan: async () => ({ concurrency: 5 }) }, async () => {
    fs.writeFileSync(file, "---\nconcurrency: 2\n---\n");
    assert.deepEqual(await accountConcurrency("acme"), { cap: 2, source: "account" });
    fs.writeFileSync(file, "---\nconcurrency: 9\n---\n");
    assert.deepEqual(await accountConcurrency("acme"), { cap: 5, source: "plan" });
  });
  fs.rmSync(file, { force: true });
});
