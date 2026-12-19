// Run against an isolated test database. The worker scans the global queue.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { inArray, sql } from "drizzle-orm";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import { migrate, ormRequired } from "../src/db.ts";
import { repoPushJobs } from "../src/schema.ts";
import { retryPush, retryPushReports, workPush } from "../src/repo-push.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const skip = !url && "needs FOLDRUN_TEST_DATABASE_URL";
takeTurnsOnLiveDb(url);
const tenants = ["worker-a-" + process.pid, "worker-b-" + process.pid];
before(async () => {
  if (!url) return;
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  await migrate();
  await Promise.all(tenants.map(() => ormRequired().execute(sql`SELECT pg_sleep(0.05)`)));
});
afterEach(async () => {
  if (url) await ormRequired().delete(repoPushJobs).where(inArray(repoPushJobs.tenant, tenants));
});

async function enqueue(tenant: string, delivery: string, provider = "github") {
  const [job] = await ormRequired().insert(repoPushJobs).values({
    tenant, project: "site", connectionId: "conn", provider, repoId: "42", repo: "org/repo",
    folder: "", branch: "main", linkedAt: "now", sha: "a".repeat(40), pusher: "dev", delivery,
  }).returning();
  return job;
}

test("a busy organization's project neither blocks another deploy nor rejects the worker tick", { skip }, async () => {
  const a = await enqueue(tenants[0], "first");
  const b = await enqueue(tenants[1], "second");
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const first = workPush(async job => {
    entered.resolve();
    assert.equal(job.id, a.id);
    await gate.promise;
    return { status: "success" };
  });
  let second;
  let timer;
  try {
    await entered.promise;
    const ran: number[] = [];
    second = workPush(async job => { ran.push(job.id); return { status: "success" }; });
    await Promise.race([second, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("second tick waited for the busy project")), 1500);
    })]);
    assert.deepEqual(ran, [b.id]);
    const [done] = await ormRequired().select().from(repoPushJobs).where(inArray(repoPushJobs.id, [b.id]));
    assert.equal(done.status, "success");
    await workPush(async () => assert.fail("only the busy project remains"));
  } finally {
    clearTimeout(timer);
    gate.resolve();
    await Promise.all([first, second]);
  }
});

test("waiting backs off across ticks, keeps project order and yields to a newer push", { skip }, async () => {
  const first = await enqueue(tenants[0], "waiting");
  const second = await enqueue(tenants[1], "ready");
  await workPush(async () => ({ status: "queued", reason: "Waiting for runs" }));
  const seen: number[] = [];
  const tick = () => workPush(async job => { seen.push(job.id); return { status: "success" }; });
  await tick();
  await tick();
  assert.deepEqual(seen, [second.id]);
  const [waiting] = await ormRequired().select().from(repoPushJobs).where(inArray(repoPushJobs.id, [first.id]));
  assert.equal(waiting.reason, "Waiting for runs");
  assert.ok(waiting.retryAt && waiting.waitingSince && waiting.retryAt > waiting.waitingSince);
  await ormRequired().update(repoPushJobs).set({ retryAt: new Date(0) }).where(inArray(repoPushJobs.id, [first.id]));
  await workPush(async job => {
    seen.push(job.id);
    assert.equal(job.waitingSince?.getTime(), waiting.waitingSince!.getTime());
    return { status: "queued", reason: "Waiting for runs" };
  });
  assert.deepEqual(seen, [second.id, first.id]);
  const latest = await enqueue(tenants[0], "newer");
  await workPush(async job => {
    seen.push(job.id);
    return { status: "superseded" };
  });
  await tick();
  assert.deepEqual(seen, [second.id, first.id, first.id, latest.id]);
});

test("terminal provider reports survive a failed retry without running deploy again", { skip }, async () => {
  const job = await enqueue(tenants[0], "report");
  const sameJob = inArray(repoPushJobs.id, [job.id]);
  const due = () => ormRequired().update(repoPushJobs).set({ retryAt: new Date(0) }).where(sameJob);
  await workPush(async () => ({ status: "success", reportPending: true }));
  await due();
  await retryPushReports(async () => { throw new Error("provider unavailable"); });
  const [waiting] = await ormRequired().select().from(repoPushJobs).where(sameJob);
  assert.ok(waiting.retryAt && waiting.retryAt.getTime() > Date.now());
  await due();
  const reported: number[] = [];
  const send = async (row: typeof job) => { assert.equal(row.status, "success"); reported.push(row.id); };
  await retryPushReports(send);
  await retryPushReports(send);
  await workPush(async () => assert.fail("terminal deploy ran again"));
  assert.deepEqual(reported, [job.id]);
});

test("a thrown deploy leaves its claim for recovery and another project runs", { skip }, async () => {
  const a = await enqueue(tenants[0], "throws");
  const b = await enqueue(tenants[1], "ready");
  const seen: number[] = [];
  await workPush(async job => {
    seen.push(job.id);
    if (job.id === a.id) throw Error("receipt unavailable");
    return { status: "success" };
  });
  assert.deepEqual(seen, [a.id, b.id]);
});

test("built-in git off: its queued pushes wait in order and are not retried; a linked repo's still run", { skip }, async () => {
  const before = process.env.FOLDRUN_GIT_ENABLED;
  process.env.FOLDRUN_GIT_ENABLED = "false";
  try {
    const own = await enqueue(tenants[0], "builtin", "foldrun");
    const linked = await enqueue(tenants[1], "linked");
    const ran: number[] = [];
    await workPush(async job => { ran.push(job.id); return { status: "success" }; });
    assert.deepEqual(ran, [linked.id], "only the linked repository's push ran");
    const [waiting] = await ormRequired().select().from(repoPushJobs).where(inArray(repoPushJobs.id, [own.id]));
    assert.equal(waiting.status, "queued");
    await assert.rejects(retryPush(tenants[0], "site", own.id, false), (err: Error & { status?: number }) => err.status === 409);
    process.env.FOLDRUN_GIT_ENABLED = "true";
    await workPush(async job => { ran.push(job.id); return { status: "success" }; });
    assert.deepEqual(ran, [linked.id, own.id], "switched back on, it runs");
  } finally {
    if (before === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = before;
  }
});
