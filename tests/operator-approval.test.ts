// FOL-167: a tool.before hook's ask, end to end over the real egress proxy —
// core's httpChannel (what the pod runs) against /ask, with the store's
// decideApprovalQuestion standing in for the approve route.
import { test } from "node:test";
import assert from "node:assert/strict";
import { egressHooks, startEgressProxy, stopEgressProxy } from "../src/egress-proxy.ts";
import {
  answerQuestion, closeAttempt, decideApprovalQuestion, getQuestion, openQuestions, postQuestion, resetOperatorMemory, QUESTIONS_PER_STEP,
} from "../src/operator-store.ts";
import { httpChannel } from "../../foldrun-core/src/operator.ts";

async function withProxy<R>(fn: (base: string) => Promise<R>): Promise<R> {
  resetOperatorMemory();
  const proxy = await startEgressProxy(0);
  const prev = process.env.FOLDRUN_EGRESS_URL;
  const prevAttempt = process.env.FOLDRUN_STEP_ATTEMPT_ID;
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  process.env.FOLDRUN_STEP_ATTEMPT_ID = "go-1";
  try {
    return await fn(process.env.FOLDRUN_EGRESS_URL);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_EGRESS_URL;
    else process.env.FOLDRUN_EGRESS_URL = prev;
    if (prevAttempt === undefined) delete process.env.FOLDRUN_STEP_ATTEMPT_ID;
    else process.env.FOLDRUN_STEP_ATTEMPT_ID = prevAttempt;
    await stopEgressProxy();
  }
}

const lease = (runId: string, step = 0) => egressHooks.lease({ tenant: "acme-fol167", runId, grant: { secrets: {} }, step } as never);
const APPROVAL = { tool: "Bash", hooks: ["gate"] };

test("an approval: posted as one, decided by the approve path only, read back as a decision", async () => {
  await withProxy(async () => {
    const l = (await lease("run-a"))!;
    const ch = httpChannel(l.url)!;
    const posted = await ch.askApproval!("Approve this Bash call?\nrun: deploy", APPROVAL);
    assert.equal(posted.approval, true, "the proxy says the kind back");
    const q = await getQuestion("acme-fol167", "run-a", posted.id);
    assert.equal(q?.kind, "approval");
    assert.deepEqual(q?.approval, APPROVAL);
    assert.equal(q?.attempt, "go-1");
    assert.equal((await openQuestions("acme-fol167")).length, 1, "it is listed for people");
    assert.equal(await ch.pollApproval!(posted.id, 100), null, "nobody has decided");

    // Typed text never settles it.
    const typed = await answerQuestion("acme-fol167", "run-a", posted.id, "approve", "dev@example.com");
    assert.equal(typed?.approval, true);
    assert.equal((await getQuestion("acme-fol167", "run-a", posted.id))?.answer, undefined);

    const waiting = ch.pollApproval!(posted.id, 10_000);
    setTimeout(() => void decideApprovalQuestion("acme-fol167", "run-a", posted.id, { decision: "approve", by: "ana@example.com" }), 200);
    assert.deepEqual(await waiting, { decision: "approve", by: "ana@example.com", reason: null });
    assert.deepEqual(await openQuestions("acme-fol167"), []);
    const again = await decideApprovalQuestion("acme-fol167", "run-a", posted.id, { decision: "reject", by: "bo@example.com" });
    assert.equal(again.ok, false);
    assert.equal((again as { why: string }).why, "already");
    assert.equal((await getQuestion("acme-fol167", "run-a", posted.id))?.decision, "approve", "the first decision stands");
    await l.release();
  });
});

test("a rejection carries its reason back; a plain question is not decided as an approval", async () => {
  await withProxy(async () => {
    const l = (await lease("run-r"))!;
    const ch = httpChannel(l.url)!;
    const { id } = await ch.askApproval!("Approve?", APPROVAL);
    await decideApprovalQuestion("acme-fol167", "run-r", id, { decision: "reject", by: "ana@example.com", reason: "not on a Friday" });
    assert.deepEqual(await ch.pollApproval!(id, 100), { decision: "reject", by: "ana@example.com", reason: "not on a Friday" });
    const plain = await ch.ask("Which list?");
    const wrong = await decideApprovalQuestion("acme-fol167", "run-r", plain.id, { decision: "approve", by: "ana@example.com" });
    assert.equal((wrong as { why: string }).why, "not-approval");
    await l.release();
  });
});

test("an approval whose attempt ended is refused, even before the sweep closed it; the poll says closed at once", async () => {
  await withProxy(async () => {
    const l = (await lease("run-c"))!;
    const ch = httpChannel(l.url)!;
    const { id } = await ch.askApproval!("Approve?", APPROVAL);
    // The attempt is marked over: decideApprovalQuestion checks the mark atomically.
    const { attemptClosed } = await import("../src/operator-store.ts");
    await closeAttempt("acme-fol167", "run-c", "go-1");
    assert.equal(await attemptClosed("acme-fol167", "run-c", "go-1"), true);
    const late = await decideApprovalQuestion("acme-fol167", "run-c", id, { decision: "approve", by: "ana@example.com" });
    assert.equal((late as { why: string }).why, "closed");
    const t0 = Date.now();
    assert.deepEqual(await ch.pollApproval!(id, 10_000), { closed: true });
    assert.ok(Date.now() - t0 < 3_000, "closed is said now, not at the long-poll's end");
    await l.release();
  });
});

test("the attempt marker alone refuses a decision: the attempt ended before the sweep reached its question", async () => {
  resetOperatorMemory();
  // Marked first, then posted: the sweep never saw this question, so only
  // decideApprovalQuestion's own check of the marker stands in the way.
  await closeAttempt("acme-fol167", "run-m", "go-9");
  const q = await postQuestion("acme-fol167", "run-m", { question: "Approve?", step: 0, attempt: "go-9", approval: APPROVAL });
  assert.equal((await getQuestion("acme-fol167", "run-m", q.id))?.closed, undefined, "still open: no sweep closed it");
  const out = await decideApprovalQuestion("acme-fol167", "run-m", q.id, { decision: "approve", by: "ana@example.com" });
  assert.equal(out.ok, false);
  assert.equal((out as { why: string }).why, "closed");
  assert.equal((await getQuestion("acme-fol167", "run-m", q.id))?.decision, undefined);
  assert.equal((await openQuestions("acme-fol167")).some((x) => x.id === q.id), false, "and it leaves the open list");
});

test("a closed plain question keeps the long poll (ask_person reads closed as nothing yet)", async () => {
  await withProxy(async () => {
    const l = (await lease("run-p"))!;
    const ch = httpChannel(l.url)!;
    const { id } = await ch.ask("Still there?");
    await ch.close!(id);
    const t0 = performance.now();
    assert.equal(await ch.poll(id, 1_500), null);
    assert.ok(performance.now() - t0 >= 1_000, "it waited, rather than answering at once and being asked again");
    await l.release();
  });
});

test("another step of the run cannot wait on, or close, a step's approval", async () => {
  await withProxy(async (base) => {
    const mine = (await lease("run-s", 0))!;
    const sibling = (await lease("run-s", 1))!;
    const { id } = await httpChannel(mine.url)!.askApproval!("Approve?", APPROVAL);
    const tok = sibling.url.split("/e/")[1];
    assert.equal((await fetch(`${base}/ask/${tok}/${id}?wait=0`)).status, 404);
    assert.equal((await fetch(`${base}/ask/${tok}/${id}`, { method: "DELETE" })).status, 404);
    assert.equal((await getQuestion("acme-fol167", "run-s", id))?.closed, undefined, "still open for its own step");
    await mine.release();
    await sibling.release();
  });
});

test("an approval must name its attempt, a malformed one is refused, and one step may post only so many, whatever attempt it names", async () => {
  await withProxy(async (base) => {
    const l = (await lease("run-k"))!;
    const tok = l.url.split("/e/")[1];
    const post = (body: unknown, attempt?: string) => fetch(`${base}/ask/${tok}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(attempt ? { "x-foldrun-attempt": attempt } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal((await post({ kind: "approval", question: "q", approval: APPROVAL })).status, 400, "no attempt");
    assert.equal((await post({ kind: "approval", question: "q", approval: { tool: "Bash", hooks: ["../x"] } }, "go-2")).status, 400);
    assert.equal((await post({ kind: "other", question: "q", approval: APPROVAL }, "go-2")).status, 400);
    assert.equal((await post({ kind: "approval", question: "q", approval: { tool: "Bash", hooks: ["gate", "../x"] } }, "go-2")).status, 400, "one bad name refuses the post, not a shorter list");
    // A new attempt id on every post does not reset the count: it is the lease's step's.
    for (let i = 0; i < QUESTIONS_PER_STEP; i++) assert.equal((await post({ kind: "approval", question: `q${i}`, approval: APPROVAL }, `go-${i}`)).status, 200);
    const over = await post({ kind: "approval", question: "one more", approval: APPROVAL }, "go-2");
    assert.equal(over.status, 429);
    await l.release();
  });
});

test("a lease with no step cannot post an approval, and does not reach a step's question", async () => {
  await withProxy(async (base) => {
    const stepless = (await egressHooks.lease({ tenant: "acme-fol167", runId: "run-n", grant: { secrets: {} } }))!;
    const tok = stepless.url.split("/e/")[1];
    const res = await fetch(`${base}/ask/${tok}`, { method: "POST", headers: { "content-type": "application/json", "x-foldrun-attempt": "go-1" }, body: JSON.stringify({ kind: "approval", question: "q", approval: APPROVAL }) });
    assert.equal(res.status, 400);
    const q = await postQuestion("acme-fol167", "run-n", { question: "Approve?", step: 0, attempt: "go-1", approval: APPROVAL });
    assert.equal((await fetch(`${base}/ask/${tok}/${q.id}?wait=0`)).status, 404);
    await stepless.release();
  });
});

test("FOL-796: a decision saved after the call's wait reads expired, never approved; one inside it stands", async () => {
  await withProxy(async () => {
    const l = (await lease("run-late"))!;
    const ch = httpChannel(l.url)!;
    const inTime = await ch.askApproval!("Approve this Bash call?", APPROVAL, undefined, 60);
    assert.ok((await getQuestion("acme-fol167", "run-late", inTime.id))?.deadlineAt, "the gate keeps the deadline the sandbox said");
    const ok = await decideApprovalQuestion("acme-fol167", "run-late", inTime.id, { decision: "approve", by: "ana@example.com" });
    assert.equal(ok.ok, true);

    const late = await ch.askApproval!("Approve this Bash call?", APPROVAL, undefined, 1);
    await new Promise((r) => setTimeout(r, 1_150));
    const out = await decideApprovalQuestion("acme-fol167", "run-late", late.id, { decision: "approve", by: "ana@example.com" });
    assert.equal(out.ok, false);
    assert.equal((out as { why: string }).why, "expired");
    const stored = await getQuestion("acme-fol167", "run-late", late.id);
    assert.equal(stored?.answer, "expired");
    assert.equal(stored?.decision, undefined, "no decision is kept");
    assert.deepEqual(await openQuestions("acme-fol167"), [], "it is off the list for people");
    const again = await decideApprovalQuestion("acme-fol167", "run-late", late.id, { decision: "approve", by: "bo@example.com" });
    assert.equal(again.ok, false);
    await l.release();
  });
});

test("the approval hooks' lines ride the decision and the answer onto the asking agent's trail, with their records", async () => {
  await withProxy(async () => {
    const l = (await lease("run-hl"))!;
    const ch = httpChannel(l.url)!;
    const { id } = await ch.askApproval!("Approve?", APPROVAL);
    const line = { text: "hook audit (approval.after): approve by ana", hook: { hook: "audit", event: "approval.after", did: "note", reason: "approve by ana", ms: 3 } };
    await decideApprovalQuestion("acme-fol167", "run-hl", id, { decision: "approve", by: "ana@example.com", hookLines: [line] });
    assert.deepEqual(await ch.pollApproval!(id, 100), { decision: "approve", by: "ana@example.com", reason: null });
    // A second poll (a lost answer, a retry) hands the decision again and lays nothing again (Codex).
    assert.deepEqual(await ch.pollApproval!(id, 100), { decision: "approve", by: "ana@example.com", reason: null });
    const plain = await ch.ask("Which list?");
    await answerQuestion("acme-fol167", "run-hl", plain.id, "the May list", "ana@example.com", [{ ...line, text: "hook audit (approval.after): answered" }]);
    assert.equal((await ch.poll(plain.id, 100))?.answer, "the May list");
    assert.equal((await ch.poll(plain.id, 100))?.answer, "the May list");
    const drained = (await l.drainLog()).flatMap((x) => (typeof x !== "string" && "hook" in x ? [`${x.text} | ${x.hook.event} ${x.hook.did}`] : []));
    assert.deepEqual(drained, ["hook audit (approval.after): approve by ana | approval.after note", "hook audit (approval.after): answered | approval.after note"]);
    await l.release();
  });
});

test("a hook line is held by one poll while it is laid, let go when laying it failed, and never laid twice once laid (Codex r2)", async () => {
  const { hookLineStore } = await import("../src/operator-store.ts");
  assert.equal(await hookLineStore.claim("acme", "run-lines", "q1", 0), true);
  assert.equal(await hookLineStore.claim("acme", "run-lines", "q1", 0), false, "another poll waits while it is held");
  assert.equal(await hookLineStore.claim("acme", "run-lines", "q1", 1), true, "each line on its own");
  await hookLineStore.settle("acme", "run-lines", "q1", 0, false);
  assert.equal(await hookLineStore.claim("acme", "run-lines", "q1", 0), true, "an append that failed is laid by a later poll");
  await hookLineStore.settle("acme", "run-lines", "q1", 0, true);
  assert.equal(await hookLineStore.claim("acme", "run-lines", "q1", 0), false, "laid once");
});
