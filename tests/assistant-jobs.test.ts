// Assistant replies as queued work: a job is claimed once, at most
// accountCap() of one account run at once, a job whose worker went away is
// ended with an error rather than run again (it may already have spent),
// and a follower sees queued → started → … → done. File queue here; the
// Postgres queue is the same API with SKIP LOCKED.
//
//   node --test tests/assistant-jobs.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-assistant-jobs-"));
process.env.FOLDRUN_DATA = DATA;
delete process.env.FOLDRUN_DATABASE_URL;

const jobs = await import("../src/assistant/jobs.ts");
const engine = await import("../src/assistant/engine.ts");
const conversations = await import("../src/assistant/conversations.ts");
const docs = await import("../src/assistant/docs.ts");

docs.registerDocsSource(() => ({ "flows.md": "# Flows\n\n## Routing\n\n`when: rows of <path>` runs a step only if the CSV has a data row.\n" }));

const T = "acme";
const ws = path.join(DATA, T, "workspaces", "desk");
fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\n\nWrite.\n");

fs.mkdirSync(path.join(DATA, "solo", "workspaces", "desk"), { recursive: true });
fs.writeFileSync(path.join(DATA, "solo", "workspaces", "desk", "AGENTS.md"), "---\nname: desk\n---\n");

const job = (over: Partial<import("../src/assistant/jobs.ts").AssistantJob> = {}) => ({
  id: jobs.newJobId(),
  tenant: T,
  workspace: "desk",
  owner: "user:u1",
  conversation: null,
  request: { messages: [{ role: "user" as const, content: "how do I skip a step?" }] },
  ...over,
});

test("claimed once, oldest first, and no more than the account's cap at a time", async () => {
  const a = job();
  const b = job();
  await jobs.enqueueAssistantJob(a);
  await new Promise((r) => setTimeout(r, 2));
  await jobs.enqueueAssistantJob(b);
  const first = await jobs.claimAssistantJob();
  assert.equal(first?.id, a.id, "oldest first");
  const second = await jobs.claimAssistantJob();
  assert.equal(second?.id, b.id);
  assert.equal(await jobs.claimAssistantJob(), null, "nothing claimed twice");

  // Fill the account to its cap; the next of ITS jobs waits, another account's does not.
  const extra = [];
  for (let i = 2; i < jobs.accountCap() + 1; i++) {
    const j = job();
    await jobs.enqueueAssistantJob(j);
    extra.push(await jobs.claimAssistantJob());
  }
  const waiting = job();
  await jobs.enqueueAssistantJob(waiting);
  const otherAccount = job({ tenant: "other" });
  await jobs.enqueueAssistantJob(otherAccount);
  const next = await jobs.claimAssistantJob();
  assert.equal(next?.id, otherAccount.id, "the capped account is stepped over");
});

test("a reply runs to done, writes its events and keeps the conversation", async () => {
  assert.throws(() => engine.parseAssistantRequest({ ...job().request, model: "invalid model" }));
  engine.setAssistantRunner(async ({ tools, onText, model }) => {
    assert.equal(model, "bedrock/example");
    await tools.find((t) => t.name === "search_docs")!.run({ query: "when rows of" });
    onText("Use ");
    onText("`when: rows of`.");
    return { text: "Use `when: rows of`.", costUsd: 0, supply: "mock" };
  });
  const j = job({ tenant: "solo", request: engine.parseAssistantRequest({ ...job().request, model: "bedrock/example" }) });
  await jobs.enqueueAssistantJob(j);
  const seen: string[] = [];
  const following = jobs.followJob("solo", j.id, (e) => seen.push(e.type), { pollMs: 10, timeoutMs: 10_000 });
  const claimed = await jobs.claimAssistantJob();
  assert.equal(claimed?.id, j.id);
  await jobs.runAssistantJob(claimed!);
  const end = await following;
  assert.equal(end?.type, "done");
  assert.deepEqual(seen.filter((t, i) => seen.indexOf(t) === i), ["queued", "started", "status", "text", "done"]);
  const conv = (end as { conversation: string }).conversation;
  const kept = await conversations.getConversation("solo", "user:u1", conv);
  assert.equal(kept?.messages.length, 2);
  assert.equal(kept?.messages[1].content, "Use `when: rows of`.");
  assert.equal(await jobs.claimAssistantJob(), null, "released when done");
  engine.setAssistantRunner(null);
});

test("a job whose worker went away ends with an error and is never run again", async () => {
  const j = job({ tenant: "crash" });
  await jobs.enqueueAssistantJob(j);
  const claimed = await jobs.claimAssistantJob();
  assert.equal(claimed?.id, j.id);
  // The worker died holding it: age the claim past the file store's limit.
  const claimFile = path.join(DATA, ".assistant-queue", "claimed", `${j.id}.json`);
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(claimFile, old, old);
  assert.equal(await jobs.reapStaleAssistantJobs(), 1);
  const { events } = await jobs.readJobEvents("crash", j.id);
  const last = events[events.length - 1];
  assert.equal(last.type, "error");
  assert.match((last as { error: string }).error, /went away/);
  assert.equal(await jobs.claimAssistantJob(), null, "not put back in line");
});

test("a job that waited long in line is not reaped once claimed", async (t) => {
  const j = job({ tenant: "queued-long" });
  await jobs.enqueueAssistantJob(j);
  // Queued past the file store's limit while every worker was busy.
  const queued = path.join(DATA, ".assistant-queue", "pending");
  const old = new Date(Date.now() - 3_600_000);
  for (const n of fs.readdirSync(queued)) fs.utimesSync(path.join(queued, n), old, old);
  // Run the reaper as soon as the rename makes the claim visible.
  const rename = fs.renameSync;
  let reaped: Promise<number> | undefined;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    reaped = jobs.reapStaleAssistantJobs();
  }, { times: 1 });
  assert.equal((await jobs.claimAssistantJob())?.id, j.id);
  assert.equal(await reaped, 0, "claimed now, so alive now");
  const { events } = await jobs.readJobEvents("queued-long", j.id);
  assert.ok(!events.some((e) => e.type === "error"));
});

test("a failed heartbeat refresh leaves the pending job available for retry", async (t) => {
  const j = job({ tenant: "retry-refresh" });
  await jobs.enqueueAssistantJob(j);
  t.mock.method(fs, "utimesSync", () => {
    throw new Error("timestamp update failed");
  }, { times: 1 });
  assert.equal(await jobs.claimAssistantJob(), null);
  assert.equal((await jobs.claimAssistantJob())?.id, j.id);
});

test("a follower that times out gets an error, and a stop ends it quietly", async () => {
  const j = job({ tenant: "slow" });
  await jobs.enqueueAssistantJob(j);
  const timedOut = await jobs.followJob("slow", j.id, () => undefined, { pollMs: 5, timeoutMs: 30 });
  assert.equal(timedOut?.type, "error");
  const stop = new AbortController();
  const following = jobs.followJob("slow", j.id, () => undefined, { pollMs: 5, signal: stop.signal });
  stop.abort();
  assert.equal(await following, null);
  assert.equal((await jobs.readJobEvents("slow", "../../etc/passwd")).events.length, 0, "an id is a shape, not a path");
});

test("a reply no worker took in time is ended unrun, charged nothing, and never claimed after", async () => {
  engine.setAssistantRunner(async () => assert.fail("an expired reply must not run"));
  const j = job({ tenant: "late" });
  await jobs.enqueueAssistantJob(j);
  assert.equal(await jobs.expireWaitingAssistantJobs(), 0, "fresh: it waits");
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(await jobs.expireWaitingAssistantJobs(1) >= 1, "this one (and any other test's left in line)");
  const { events } = await jobs.readJobEvents("late", j.id);
  const last = events[events.length - 1] as { type: string; error: string; status: number };
  assert.equal(last.type, "error");
  assert.match(last.error, /nothing was charged/);
  assert.equal(last.status, 503);
  assert.equal(await jobs.claimAssistantJob(), null, "no worker runs it later");
  engine.setAssistantRunner(null);
});

test("a worker that comes back ends a reply left waiting too long before it could run it", async (t) => {
  let ran = false;
  engine.setAssistantRunner(async () => {
    ran = true;
    return { text: "late", costUsd: 0.5, supply: "mock" };
  });
  const j = job({ tenant: "down" });
  // Put in line 11 minutes ago, while no worker was up.
  const pending = path.join(DATA, ".assistant-queue", "pending");
  fs.mkdirSync(pending, { recursive: true });
  const file = path.join(pending, `${(Date.now() - 11 * 60_000).toString().padStart(15, "0")}-${j.id}.json`);
  fs.writeFileSync(file, JSON.stringify(j));
  await jobs.appendJobEvent("down", j.id, { type: "queued" });
  const read = t.mock.method(fs, "readFileSync");
  assert.equal(await jobs.claimAssistantJob(), null, "an overdue job cannot be claimed between sweeps");
  assert.ok(!read.mock.calls.some((call) => call.arguments[0] === file), "claims skip expired payloads");
  read.mock.restore();
  const worker = jobs.startAssistantWorker({ pollMs: 10 });
  await new Promise((r) => setTimeout(r, 150));
  await worker.stop();
  assert.equal(ran, false, "never run, so never charged");
  const last = (await jobs.readJobEvents("down", j.id)).events.at(-1) as { type: string; error: string };
  assert.equal(last.type, "error");
  assert.match(last.error, /nothing was charged/);
  engine.setAssistantRunner(null);
});

test("a reply that expires while reading its payload stays pending for expiry", async (t) => {
  const j = job({ tenant: "stalled" });
  const now = Date.now();
  const read = t.mock.method(fs, "readFileSync");
  t.mock.method(Date, "now", () => read.mock.calls.some((call) => String(call.arguments[0]).endsWith(`-${j.id}.json`))
    ? now + jobs.QUEUE_WAIT_MS + 1 : now);
  await jobs.enqueueAssistantJob(j);
  assert.equal(await jobs.claimAssistantJob(), null);
  assert.equal(await jobs.expireWaitingAssistantJobs(), 1);
  assert.equal(jobs.readJobEnd(j.tenant, j.id)?.type, "error");
});

test("a failed expiration notice does not silence the rest of the batch", async () => {
  const pending = path.join(DATA, ".assistant-queue", "pending");
  fs.mkdirSync(pending, { recursive: true });
  for (const j of [job(), job()]) {
    fs.writeFileSync(path.join(pending, `000000000000000-${j.id}.json`), JSON.stringify(j));
  }
  // Block both writes for the first job in the directory's own order.
  const [first, second] = fs.readdirSync(pending).map((name) => JSON.parse(fs.readFileSync(path.join(pending, name), "utf8")));
  fs.mkdirSync(jobs.eventsFile(T, first.id), { recursive: true });
  fs.mkdirSync(jobs.endFile(T, first.id), { recursive: true });
  assert.equal(await jobs.expireWaitingAssistantJobs(), 2);
  const end = jobs.readJobEnd(T, second.id);
  assert.ok(end?.type === "error");
  assert.match(end.error, /nothing was charged/);
});

test("fresh work starts during expiry retries and stop drains the batch", async () => {
  const pending = path.join(DATA, ".assistant-queue", "pending");
  fs.mkdirSync(pending, { recursive: true });
  const expired = Array.from({ length: 9 }, () => job());
  for (const j of expired) {
    fs.writeFileSync(path.join(pending, `000000000000000-${j.id}.json`), JSON.stringify(j));
    fs.mkdirSync(jobs.eventsFile(T, j.id), { recursive: true });
  }
  const fresh = job({ tenant: "solo" });
  await jobs.enqueueAssistantJob(fresh);
  // Only the fresh reply can unblock the retries.
  engine.setAssistantRunner(async () => {
    for (const j of expired) fs.rmdirSync(jobs.eventsFile(T, j.id));
    return { text: "fresh", costUsd: 0, supply: "mock" };
  });
  const worker = jobs.startAssistantWorker({ pollMs: 10 });
  try {
    const end = await jobs.followJob("solo", fresh.id, () => {}, { pollMs: 10, timeoutMs: 2000 });
    assert.equal(end?.type, "done");
  } finally {
    await worker.stop();
    engine.setAssistantRunner(null);
  }
  assert.equal(fs.readdirSync(pending).length, 1, "the next sweep takes the overflow");
  const notified = expired.filter((j) => jobs.readJobEnd(T, j.id));
  assert.equal(notified.length, 8);
  for (const j of notified) {
    assert.equal((await jobs.readJobEvents(T, j.id)).events[0]?.type, "error", "stop waited for the retry");
  }
  assert.equal(await jobs.expireWaitingAssistantJobs(), 1);
});

test("a lost started event still leaves time for execution and settlement", async (t) => {
  const id = jobs.newJobId();
  await jobs.appendJobEvent(T, id, { type: "queued" });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const following = jobs.followJob(T, id, (e) => {
    if (e.type === "queued") {
      now += jobs.QUEUE_WAIT_MS + engine.ASSISTANT_LIMITS.wallSeconds * 1000 + 30_000;
      setImmediate(() => void jobs.appendJobEvent(T, id, { type: "error", error: "reply ended", status: 500 }));
    }
  }, { pollMs: 5 });
  const end = await following;
  assert.ok(end?.type === "error");
  assert.equal(end.status, 500);
});

test("a follower waits out a reply that has started, past its own deadline", async () => {
  const id = jobs.newJobId();
  await jobs.appendJobEvent("long", id, { type: "queued" });
  await jobs.appendJobEvent("long", id, { type: "started" });
  // The reply ends well after the follower's 30 ms: no 504 while it runs.
  setTimeout(() => void jobs.appendJobEvent("long", id, { type: "error", error: "x", status: 500 }), 120);
  const end = await jobs.followJob("long", id, () => undefined, { pollMs: 5, timeoutMs: 30 });
  assert.equal(end?.type, "error");
  assert.equal((end as { status: number }).status, 500, "the reply's own end, not the follower's timeout");
});

test("the end is found from the end file even when the log never got it", async () => {
  const id = jobs.newJobId();
  await jobs.appendJobEvent("lossy", id, { type: "queued" });
  // As if the log write of the end failed: only the end file has it.
  fs.mkdirSync(path.dirname(jobs.endFile("lossy", id)), { recursive: true });
  fs.writeFileSync(jobs.endFile("lossy", id), JSON.stringify({ type: "error", error: "x", status: 500 }));
  const end = await jobs.followJob("lossy", id, () => undefined, { pollMs: 5, timeoutMs: 5_000 });
  assert.equal(end?.type, "error");
  // And appendJobEvent writes the end file for every last event.
  const id2 = jobs.newJobId();
  await jobs.appendJobEvent("lossy", id2, { type: "error", error: "y", status: 503 });
  assert.equal(jobs.readJobEnd("lossy", id2)?.type, "error");
});
