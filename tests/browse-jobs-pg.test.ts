// Browse jobs on a real Postgres (FOL-718): the start deadline in SQL (claim,
// the conditional send, the counts, the sweep), a row of before FOL-718 kept
// whole, and an unstartable queued job ended before its slot is reused.
// DB-gated like the other *-pg tests: FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { sql } from "drizzle-orm";

import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("browse jobs on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const made: string[] = [];
  const tenant = () => {
    const t = `bj${crypto.randomBytes(4).toString("hex")}`;
    made.push(t);
    return t;
  };
  let bj: typeof import("../src/browse-jobs.ts");
  let orm: () => ReturnType<typeof import("../src/db.ts").ormRequired>;

  before(async () => {
    const db = await import("../src/db.ts");
    await db.migrate();
    orm = db.ormRequired;
    bj = await import("../src/browse-jobs.ts");
  });
  after(async () => {
    for (const t of made) await orm().execute(sql`DELETE FROM browse_jobs WHERE tenant = ${t}`);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  const line = (o: object) => JSON.stringify(o);
  const OK = [line({ t: "start" }), line({ t: "out", d: Buffer.from("# Page").toString("base64") }), line({ t: "exit", code: 0 })];
  const input = () => (bj.checkBrowseInput({ url: "https://example.com/" }) as { input: import("../src/browse-jobs.ts").BrowseInput }).input;
  const deps = (o: { podDelayMs?: number } = {}) => {
    const calls: unknown[] = [];
    const jobs: string[] = [];
    const d: import("../src/browse-jobs.ts").BrowseJobDeps = {
      lease: async () => ({ token: "tok", release: async () => {} }),
      ensurePod: async (p) => {
        jobs.push(p.job);
        if (o.podDelayMs) await new Promise((r) => setTimeout(r, o.podDelayMs));
        return { pod: `pod-${p.job}` };
      },
      deletePod: async () => 1,
      call: async (c) => (calls.push(c.body), OK),
      programSha: () => "sha",
    };
    return { d, calls, jobs };
  };
  const state = async (id: string) => ((await orm().execute(sql`SELECT state FROM browse_jobs WHERE id = ${id}`)).rows as { state: string }[])[0]?.state;
  /** A row written as SQL, `ageMs` old, with its deadline `lifeMs` after its creation. */
  const insert = async (t: string, keyId: string, st: string, ageMs: number, lifeMs: number) => {
    const id = `bj-${crypto.randomBytes(6).toString("hex")}`;
    const created = new Date(Date.now() - ageMs);
    await orm().execute(sql`INSERT INTO browse_jobs (id, tenant, key_id, input, state, deadline, created_at, worker)
      VALUES (${id}, ${t}, ${keyId}, ${JSON.stringify(input())}::jsonb, ${st}, ${new Date(created.getTime() + lifeMs).toISOString()}, ${created.toISOString()}, ${st === "queued" ? null : "old-worker"})`);
    return id;
  };

  test("a new job: start allowance plus call, claimed, sent and answered through the SQL", async () => {
    const t = tenant();
    const job = await bj.queueBrowseJob({ tenant: t, keyId: "k1", input: input() });
    assert.equal(job.deadline - job.createdAt, bj.LIMITS.startMs + bj.LIMITS.deadlineMs);
    const { d, calls } = deps();
    await bj.drainBrowseJobs(d);
    const answer = await bj.waitBrowseJob(job.id);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(calls.length, 1);
  });

  test("a row of before FOL-718 (one 45 s deadline) is claimed and sent within it, as then", async () => {
    const t = tenant();
    // 10 s old: past a 45 s row's "start" if it were read as a new row, inside its whole deadline.
    const id = await insert(t, "k1", "queued", 10_000, 45_000);
    const job = (await bj.getBrowseJob(id))!;
    assert.equal(bj.sendBy(job), job.deadline, "timestamps round-trip exactly: the legacy row is recognised");
    const { d, calls } = deps();
    await bj.drainBrowseJobs(d);
    for (let i = 0; i < 50 && (await state(id)) !== "done"; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(await state(id), "done");
    assert.equal(calls.length, 1);
  });

  test("a queued job past its start deadline is ended before its key's slot is reused; never claimed", async () => {
    const t = tenant();
    const stale = await insert(t, "k1", "queued", bj.LIMITS.startMs + 1_000, bj.LIMITS.startMs + bj.LIMITS.deadlineMs);
    const fresh = await bj.queueBrowseJob({ tenant: t, keyId: "k1", input: input() });
    assert.equal(await state(stale), "failed");
    assert.equal(await state(fresh.id), "queued");
  });

  test("a running row past its start deadline keeps its slot to its deadline (an older worker may still send it)", async () => {
    const t = tenant();
    await insert(t, "k1", "running", bj.LIMITS.startMs + 1_000, bj.LIMITS.startMs + bj.LIMITS.deadlineMs);
    await assert.rejects(bj.queueBrowseJob({ tenant: t, keyId: "k1", input: input() }), (e: unknown) => (e as { code?: string }).code === "too_many_requests");
  });

  test("the sweep ends a queued or running row 10 s past its start deadline, and leaves a sent one to its deadline", async () => {
    const t = tenant();
    const life = bj.LIMITS.startMs + bj.LIMITS.deadlineMs;
    const q = await insert(t, "k1", "queued", bj.LIMITS.startMs + 11_000, life);
    const r = await insert(t, "k2", "running", bj.LIMITS.startMs + 11_000, life);
    const s = await insert(t, "k3", "sent", bj.LIMITS.startMs + 11_000, life);
    await bj.sweepBrowseJobs();
    assert.equal(await state(q), "failed");
    assert.equal(await state(r), "failed");
    assert.equal(await state(s), "sent", "a sent call has its own time left");
  });

  test("plan limits, slice 2: two claims at once never both take an account's last browser", async () => {
    const t = tenant();
    bj.setBrowserCapForTests(async (x) => (x === t ? 1 : null));
    try {
      for (let round = 0; round < 5; round++) {
        await orm().execute(sql`DELETE FROM browse_jobs WHERE tenant = ${t}`);
        await bj.queueBrowseJob({ tenant: t, keyId: "k1", input: input() });
        await bj.queueBrowseJob({ tenant: t, keyId: "k2", input: input() });
        const got = await Promise.all([bj.claimBrowseJobForTests(), bj.claimBrowseJobForTests()]);
        assert.equal(got.filter((j) => j && j.tenant === t).length, 1, `round ${round}: one claim takes the one browser`);
        const running = ((await orm().execute(sql`SELECT count(*)::int AS n FROM browse_jobs WHERE tenant = ${t} AND state = 'running'`)).rows as { n: number }[])[0]!.n;
        assert.equal(running, 1);
        assert.equal(await bj.runningBrowseCount(t), 1);
        // The one waiting is claimed once the first is over.
        await orm().execute(sql`UPDATE browse_jobs SET state = 'done' WHERE tenant = ${t} AND state = 'running'`);
        const next = await bj.claimBrowseJobForTests();
        assert.equal(next?.tenant, t);
      }
    } finally {
      bj.setBrowserCapForTests(null);
      await orm().execute(sql`DELETE FROM browse_jobs WHERE tenant = ${t}`);
    }
  });

  test("a claim never takes a queued row past its start deadline", async () => {
    const t = tenant();
    const id = await insert(t, "k9", "queued", bj.LIMITS.startMs + 500, bj.LIMITS.startMs + bj.LIMITS.deadlineMs);
    const { d, jobs } = deps();
    await bj.drainBrowseJobs(d);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await state(id), "queued", "not claimed (the sweep or an admission ends it)");
    assert.ok(!jobs.includes(id), "no pod started for it");
  });
}
