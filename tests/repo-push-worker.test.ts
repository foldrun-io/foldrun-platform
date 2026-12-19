// Run against an isolated test database. The worker scans the global queue.
import { test, before, afterEach } from "node:test";
import assert from "node:assert/strict";
import { inArray, sql } from "drizzle-orm";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import { migrate, ormRequired } from "../src/db.ts";
import { repoPushJobs } from "../src/schema.ts";
import { workPush } from "../src/repo-push.ts";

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

async function enqueue(tenant: string, delivery: string) {
  const [job] = await ormRequired().insert(repoPushJobs).values({
    tenant, project: "site", connectionId: "conn", provider: "github", repoId: "42", repo: "org/repo",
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
