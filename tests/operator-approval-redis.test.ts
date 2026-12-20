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

test("a browser opening fences take, handback, cancellation and late answers", opts, async t => {
  process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER = "1";
  const s = await store(), redis = (await (await import("../src/cache.ts")).cacheClient())!;
  const { browserOpening, HANDBACK } = await import("../src/browser-ask.ts");
  const { liveControls: api, digest } = await import("../src/live-control.ts");
  t.mock.method(api, "audit", async () => {});
  const tenant = crypto.randomUUID(), scope = { tenant, project: "desk", runId: "r", sessionId: "one" };
  const frame = { sessionId: "one", generation: 1, frameId: "old", pageEpoch: 1, viewport: { width: 400, height: 200 }, contentRect: { width: 400, height: 200, x: 0, y: 0 } };
  const index = "live-sessions:" + digest(JSON.stringify([tenant, "desk", "r"]));
  await redis.sadd(index, "one");
  await redis.expire(index, 60);
  await api.open(scope, { ...frame, at: Date.now(), validUntil: Date.now()+15000, hardEnd: Date.now()+60000, busy: false,
    pod: "pod", publicKey: "unused", agent: "scout", credential: digest("controller"), lease: digest("lease"), attempt: "try", step: 0, waitSec: 30 });
  const open = async (ms = 5000) => s.postQuestion(tenant, "r", { question: "Help?", step: 0, attempt: "try",
    opening: await browserOpening(scope, 0, "try", "lease", Date.now()+ms) });
  // A failed compare-and-set must not charge the shared question allowance.
  const stale = await browserOpening(scope, 0, "try", "lease", Date.now() + 5000);
  const q = await open(), clientId = "client-1234567890";
  await assert.rejects(s.postQuestion(tenant, "r", { question: "Stale?", step: 0, attempt: "try", opening: stale }), /changed/);
  const take = { sessionId: "one", generation: 1, action: "take", epoch: 1, acknowledged: true, clientId };
  const held = await api.write(scope, "me", take, 300);
  assert.equal(held.holder!.deadline, Date.parse(q.browser!.deadlineAt));
  const ack = (ack: string, epoch: number) => api.controller(scope, "controller", digest("lease"), { generation: 1, epoch, busy: false, action: ack }, { ...frame, frameId: "new" });
  await ack("idle", 2);
  const reply = { actor: "me", handback: true };
  assert.ok((await s.answerQuestion(tenant, "r", q.id, "x", "other", [], { actor: "other" }))?.conflict);
  assert.ok((await s.answerQuestion(tenant, "r", q.id, HANDBACK, "me", [], reply))?.conflict);
  await api.write(scope, "me", { sessionId: "one", generation: 1, clientId, controlId: held.holder!.id, epoch: 2, action: "release", mode: "handback" }, 0);
  await ack("released", 3);
  assert.ok((await s.answerQuestion(tenant, "r", q.id, "x", "other", [], { actor: "other" }))?.conflict);
  assert.equal((await s.answerQuestion(tenant, "r", q.id, HANDBACK, "me", [], reply))?.question.answer, HANDBACK);
  const first = await open();
  const answer = (id: string) => s.answerQuestion(tenant, "r", id, "guide", "me", [], { actor: "me" });
  assert.equal((await answer(first.id))?.question.answer, "guide");
  await assert.rejects(api.write(scope, "me", { ...take, epoch: 5 }, 300), { status: 409, reason: "stale" });
  const next = await open();
  // Only the three successful openings count.
  for (let i = 3; i < s.QUESTIONS_PER_STEP; i++) assert.ok(await s.claimQuestionSlot(tenant, "r", 0));
  assert.equal(await s.claimQuestionSlot(tenant, "r", 0), false);
  const clock = t.mock.method(Date, "now", () => Date.parse(next.browser!.deadlineAt));
  assert.ok((await answer(next.id))?.conflict, "no answer at or after the deadline");
  clock.mock.restore();
  const registered = await api.read(scope);
  await Promise.all([s.closeQuestion(tenant, "r", next.id), answer(next.id)]);
  const final = (await s.getQuestion(tenant, "r", next.id))!;
  assert.notEqual(!!final.closed, !!final.answer);
  if (final.closed) {
    await api.open(scope, registered);
    const closed = await api.read(scope);
    assert.equal(closed.state, "closed");
    assert.ok(closed.epoch > registered.epoch);
    assert.equal(closed.ask, undefined);
  }
  assert.ok((await answer(next.id))?.closed || final.answer);
  assert.deepEqual(await s.openQuestions(tenant), []);
});
