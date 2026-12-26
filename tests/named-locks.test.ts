// Every named lock in a process lives on ONE database connection (FOL-478): however many callers, names,
// waiters or locks inside locks, the process holds one lock connection — before, each caller opened its own
// and waited on it, so a burst took as many connections as there were callers. Needs Postgres
// (FOLDRUN_TEST_DATABASE_URL); CI has it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const skip = !url && "needs FOLDRUN_TEST_DATABASE_URL";
type Db = typeof import("../src/db.ts");
let db: Db;
let watch: import("pg").Client;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  if (!url) return;
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `postgres://${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  db = await import("../src/db.ts");
  const { default: pg } = await import("pg");
  watch = new pg.Client({ connectionString: url });
  await watch.connect();
});
after(async () => {
  if (!url) return;
  await db.dropLockConnectionForTest();
  await watch.end();
});

// This process's lock connections (test files run in parallel processes against one database).
const backends = async () =>
  Number((await watch.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [`foldrun-locks:${process.pid}`])).rows[0].n);

test("thirty callers on thirty names, some taking a lock inside a lock, hold one connection between them", { skip }, async () => {
  await db.dropLockConnectionForTest();
  const base = 0;
  let most = 0;
  await Promise.all(Array.from({ length: 30 }, (_, i) =>
    db.withNamedLock(`fol478-many-${i}`, async () => {
      most = Math.max(most, (await backends()) - base);
      if (i % 3 === 0) await db.withNamedLock(`fol478-inner-${i}`, async () => { most = Math.max(most, (await backends()) - base); }, 5_000);
      await sleep(20);
    }, 10_000),
  ));
  assert.equal(most, 1, `held ${most} connections for locks at once`);
  assert.deepEqual(db.namedLocksForTest(), { open: true, held: 0, names: 0 });
});

test("one name in one process: one holder at a time, in order of arrival", { skip }, async () => {
  const order: string[] = [];
  await Promise.all([0, 1, 2, 3, 4].map((i) =>
    db.withNamedLock("fol478-order", async () => {
      order.push(`in${i}`);
      await sleep(15);
      order.push(`out${i}`);
    }, 5_000),
  ));
  assert.deepEqual(order, ["in0", "out0", "in1", "out1", "in2", "out2", "in3", "out3", "in4", "out4"]);
});

test("a lock another session holds is waited for, and given up with a lock timeout (55P03) after waitMs", { skip }, async () => {
  const { default: pg } = await import("pg");
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await other.query("SELECT pg_advisory_lock(hashtext('fol478-other'))");
    const t = performance.now();
    await assert.rejects(db.withNamedLock("fol478-other", async () => 1, 300), (e: any) => e.code === "55P03" && /lock timeout/.test(e.message));
    assert.ok(performance.now() - t >= 280, "it waited");
    setTimeout(() => other.query("SELECT pg_advisory_unlock(hashtext('fol478-other'))"), 150);
    assert.equal(await db.withNamedLock("fol478-other", async () => 7, 5_000), 7, "taken once the other session let go");
  } finally {
    await other.end();
  }
});

test("held here, it excludes another session; let go, the other gets it", { skip }, async () => {
  const { default: pg } = await import("pg");
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await db.withNamedLock("fol478-excl", async () => {
      assert.equal((await other.query("SELECT pg_try_advisory_lock(hashtext('fol478-excl')) AS ok")).rows[0].ok, false);
    });
    assert.equal((await other.query("SELECT pg_try_advisory_lock(hashtext('fol478-excl')) AS ok")).rows[0].ok, true);
  } finally {
    await other.end();
  }
});

test("wide: the 64-bit key a transaction lock of the same name uses; it waits for that transaction to end", { skip }, async () => {
  const { default: pg } = await import("pg");
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await other.query("BEGIN");
    await other.query("SELECT pg_advisory_xact_lock(hashtextextended('fol478-wide', 0))");
    let got = false;
    const p = db.withNamedLock("fol478-wide", async () => { got = true; }, 5_000, { wide: true });
    await sleep(150);
    assert.equal(got, false, "held off by the transaction lock");
    await other.query("COMMIT");
    await p;
    assert.equal(got, true);
  } finally {
    await other.end();
  }
});

test("a waiter behind a holder in this process times out without breaking the line: the next one still waits for the holder", { skip }, async () => {
  const order: string[] = [];
  const holder = db.withNamedLock("fol478-line", async () => { order.push("a-in"); await sleep(400); order.push("a-out"); }, 5_000);
  await sleep(20);
  await assert.rejects(db.withNamedLock("fol478-line", async () => { order.push("b-in"); }, 100), (e: any) => e.code === "55P03");
  // C arrives after B gave up, while A still holds the name: it must wait for A, not enter beside it.
  const c = db.withNamedLock("fol478-line", async () => { order.push("c-in"); }, 5_000);
  await Promise.all([holder, c]);
  assert.deepEqual(order, ["a-in", "a-out", "c-in"]);
  await sleep(5);
  assert.deepEqual(db.namedLocksForTest(), { open: true, held: 0, names: 0 });
});

test("a holder's query runs on the lock's own connection, and is refused once the lock was lost", { skip }, async () => {
  await db.withNamedLock("fol478-q", async (lock) => {
    const r = await lock.query("SELECT current_setting('application_name') AS app");
    assert.equal(r.rows[0].app, `foldrun-locks:${process.pid}`);
    assert.equal(lock.live(), true);
    // Cut by the database, as a restart or a failover does.
    await watch.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [`foldrun-locks:${process.pid}`]);
    await sleep(100);
    assert.equal(lock.live(), false);
    await assert.rejects(lock.query("SELECT 1"), /lost with its connection/);
  });
});

test("a name held for long is left to another process that waits for it, and only then; the caller has its answer meanwhile", { skip }, async () => {
  const hold = () => db.withNamedLock("fair-turns", () => sleep(30), 10_000);
  const alone = Date.now();
  for (let i = 0; i < 10; i++) await hold();
  assert.ok(Date.now() - alone < 700, `ten holds of 30 ms, nobody waiting: ${Date.now() - alone} ms`);
  // Another process, whose callers follow one another as ours do.
  const { spawn } = await import("node:child_process");
  const other = spawn(process.execPath, ["--input-type=module", "-e", `
    const db = await import(${JSON.stringify(new URL("../src/db.ts", import.meta.url).href)});
    const took = [];
    for (let i = 0; i < 10; i++) { const t = Date.now(); await db.withNamedLock("fair-turns", () => new Promise((r) => setTimeout(r, 30)), 10_000); took.push(Date.now() - t - 30); }
    console.log(JSON.stringify(took)); process.exit(0);`], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  other.stdout.on("data", (d) => (out += d));
  let done = false;
  const closed = new Promise<void>((r) => other.on("close", () => { done = true; r(); }));
  let slowest = 0;
  // Two callers here, so that one always waits as the other lets go.
  await Promise.all([0, 1].map(async () => {
    while (!done) { const t = Date.now(); await hold(); slowest = Math.max(slowest, Date.now() - t); }
  }));
  await closed;
  const took = JSON.parse(out) as number[];
  assert.equal(took.length, 10);
  assert.ok(Math.max(...took) < 600, `the other process waited ${took.join(", ")} ms`);
  assert.ok(slowest < 2_000, `ours waited ${slowest} ms`);
});

test("lock.query is refused once the lock is let go, and a statement that waits on a row fails alone (5 s), keeping the connection", { skip }, async () => {
  let kept: import("../src/db.ts").HeldLock | undefined;
  await db.withNamedLock("fol478-after", async (lock) => { kept = lock; });
  await assert.rejects(kept!.query("SELECT 1"), /no longer held/);

  const { default: pg } = await import("pg");
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    await other.query("CREATE TABLE IF NOT EXISTS fol478_rows (id int primary key)");
    await other.query("INSERT INTO fol478_rows VALUES (1) ON CONFLICT DO NOTHING");
    await other.query("BEGIN");
    await other.query("SELECT * FROM fol478_rows WHERE id = 1 FOR UPDATE");
    const gen = db.namedLocksForTest();
    await db.withNamedLock("fol478-slow", async (lock) => {
      const t = Date.now();
      await assert.rejects(lock.query("DELETE FROM fol478_rows WHERE id = 1"), /statement timeout|canceling statement/i);
      assert.ok(Date.now() - t < 9_000, "the server's limit, not the watchdog");
      assert.equal(db.namedLocksForTest().open, true, "the connection, and every other lock on it, stays");
      assert.equal((await lock.query("SELECT current_setting('statement_timeout') AS st")).rows[0].st, "5s", "inside its own transaction");
    }, 20_000);
    assert.equal(gen.open, true);
    await other.query("ROLLBACK");
  } finally {
    await other.query("DROP TABLE IF EXISTS fol478_rows").catch(() => {});
    await other.end();
  }
});

test("a lock taken past the caller's wait is not entered, and is let go", { skip }, async () => {
  const { default: pg } = await import("pg");
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    let entered = false;
    // Another holder's 300 ms statement holds the lock connection's line; this caller's try waits behind it
    // and its 100 ms are over before it could be sent: it is never sent, never entered.
    const slow = db.withNamedLock("fol478-slow-line", (lock) => lock.query("SELECT pg_sleep(0.3)"), 5_000);
    await sleep(30);
    await assert.rejects(db.withNamedLock("fol478-late", async () => { entered = true; }, 100), (e: any) => e.code === "55P03");
    await slow;
    assert.equal(entered, false);
    assert.equal((await other.query("SELECT pg_try_advisory_lock(hashtext('fol478-late')) AS ok")).rows[0].ok, true, "not left held");
  } finally {
    await other.end();
  }
});

test("a one-shot script that takes a lock runs its callback and exits by itself", { skip }, async () => {
  const { execFileSync } = await import("node:child_process");
  const u = new URL(url!);
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
    const db = await import(${JSON.stringify(new URL("../src/db.ts", import.meta.url).href)});
    await db.withNamedLock("fol478-script", async () => { console.log("ran"); });
  `], {
    env: { ...process.env, FOLDRUN_DATABASE_URL: `postgres://${u.username}@${u.host}${u.pathname}`, FOLDRUN_DATABASE_PASSWORD: decodeURIComponent(u.password) },
    timeout: 20_000,
  }).toString();
  assert.match(out, /ran/);
});

test("the lock connection dropped: the next lock opens a new one and works; the old holder's unlock is not sent to it", { skip }, async () => {
  await db.withNamedLock("fol478-drop", async () => {
    await db.dropLockConnectionForTest();
  });
  assert.equal(db.namedLocksForTest().open, false);
  assert.equal(await db.withNamedLock("fol478-drop", async () => 3, 5_000), 3);
  assert.equal(db.namedLocksForTest().open, true);
});

test("a lock another session lets go is had at once by a waiter, whichever way it waits: a late one loses its turn to the next holder", { skip }, async () => {
  const { sql } = await import("drizzle-orm");
  for (const take of [
    (done: () => void) => db.txLocked(["fair-lock"], async (t) => { await t.execute(sql`SELECT 1`); done(); }),
    (done: () => void) => db.withNamedLock("fair-lock", async () => done()),
  ]) {
    await watch.query("SELECT pg_advisory_lock(hashtext('fair-lock'))");
    let had = 0;
    const waiter = take(() => { had = Date.now(); });
    await sleep(700);
    const free = Date.now();
    await watch.query("SELECT pg_advisory_unlock(hashtext('fair-lock'))");
    await waiter;
    assert.ok(had - free < 200, `had it ${had - free} ms after it was free`);
  }
});
