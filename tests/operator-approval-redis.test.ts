// FOL-796: a hook-ask decision saved after the call's wait reads "expired",
// never "approved" — over a real Redis, where the refusal is a Lua script
// (operator-approval.test.ts runs the same rule over the in-memory store).
//
//   FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 node --test tests/operator-approval-redis.test.ts

import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REDIS = process.env.FOLDRUN_TEST_REDIS_URL;
if (REDIS) process.env.FOLDRUN_REDIS_URL = REDIS;
delete process.env.FOLDRUN_DATABASE_URL;
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-approval-redis-"));
const opts = { skip: REDIS ? false : "set FOLDRUN_TEST_REDIS_URL to run against a Valkey" };
after(async () => {
  const { cache } = await import("../src/cache.ts");
  cache()?.disconnect();
});

const APPROVAL = { tool: "Bash", hooks: ["gate"] };
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();

async function store() {
  const { cacheConnected } = await import("../src/cache.ts");
  assert.equal(await cacheConnected(5_000), true, "Redis connected");
  return import("../src/operator-store.ts");
}

test("a decision after the deadline is refused expired in Redis: the record reads expired, leaves the open list, and no later decision turns it into approved", opts, async () => {
  const s = await store();
  const tenant = `exp${crypto.randomBytes(4).toString("hex")}`;
  const q = await s.postQuestion(tenant, "run-1", { question: "Approve?", approval: APPROVAL, deadlineAt: iso(-1_000) });
  assert.equal((await s.openQuestions(tenant)).length, 1, "open until decided");

  const late = await s.decideApprovalQuestion(tenant, "run-1", q.id, { decision: "approve", by: "ada" });
  assert.equal(late.ok, false);
  assert.equal(!late.ok && late.why, "expired");

  const stored = await s.getQuestion(tenant, "run-1", q.id);
  assert.equal(stored?.answer, "expired", "what the waiting call reads");
  assert.equal(stored?.closed, true);
  assert.equal(stored?.decision, undefined, "no decision kept");
  assert.equal((await s.openQuestions(tenant)).length, 0, "off the open list");

  // Again, even by a reject: first outcome stands, still refused, never approved.
  const again = await s.decideApprovalQuestion(tenant, "run-1", q.id, { decision: "approve", by: "grace" });
  assert.equal(again.ok, false);
  assert.notEqual((await s.getQuestion(tenant, "run-1", q.id))?.answer, "approved");
});

test("a decision inside the deadline stands in Redis, and a later one after the deadline cannot undo it", opts, async () => {
  const s = await store();
  const tenant = `exp${crypto.randomBytes(4).toString("hex")}`;
  const q = await s.postQuestion(tenant, "run-2", { question: "Approve?", approval: APPROVAL, deadlineAt: iso(300) });
  const ok = await s.decideApprovalQuestion(tenant, "run-2", q.id, { decision: "approve", by: "ada" });
  assert.equal(ok.ok, true);
  assert.equal((await s.getQuestion(tenant, "run-2", q.id))?.answer, "approved");

  // The deadline passes; a second decision is refused, and the answer stays.
  await new Promise((r) => setTimeout(r, 400));
  const late = await s.decideApprovalQuestion(tenant, "run-2", q.id, { decision: "reject", by: "grace" });
  assert.equal(late.ok, false);
  assert.equal((await s.getQuestion(tenant, "run-2", q.id))?.answer, "approved");
});

test("two late decisions at once both read expired, and a question with no deadline never expires", opts, async () => {
  const s = await store();
  const tenant = `exp${crypto.randomBytes(4).toString("hex")}`;
  const q = await s.postQuestion(tenant, "run-3", { question: "Approve?", approval: APPROVAL, deadlineAt: iso(-5_000) });
  const both = await Promise.all([
    s.decideApprovalQuestion(tenant, "run-3", q.id, { decision: "approve", by: "ada" }),
    s.decideApprovalQuestion(tenant, "run-3", q.id, { decision: "approve", by: "grace" }),
  ]);
  for (const r of both) assert.equal(!r.ok && r.why, "expired");
  assert.equal((await s.getQuestion(tenant, "run-3", q.id))?.answer, "expired");

  const none = await s.postQuestion(tenant, "run-4", { question: "Approve?", approval: APPROVAL });
  const ok = await s.decideApprovalQuestion(tenant, "run-4", none.id, { decision: "approve", by: "ada" });
  assert.equal(ok.ok, true, "an older sandbox sends no timeoutSec: no deadline");
});
