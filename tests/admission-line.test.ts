// The run-start door's short line (9 Dec 2026): cloudhost started 16 runs at
// once. With the door at 2 starts per account, 14 were told 429 at once; with
// the line they wait (at most `admission.run_start_waiting`, at most
// `admission.wait_seconds`) and go in oldest first as starts finish. Valkey
// only — without it a full door refuses at once, as before:
//   FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 node --test tests/admission-line.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cache, cacheClient } from "../src/cache.ts";
import { admit, holding, resetLocalAdmission, waitingHere, Busy, TAKE_OR_WAIT_FOR_TESTS } from "../src/admission.ts";

const REDIS = process.env.FOLDRUN_TEST_REDIS_URL;
if (REDIS) process.env.FOLDRUN_REDIS_URL = REDIS;
else delete process.env.FOLDRUN_REDIS_URL;
const live = { skip: REDIS ? false : "set FOLDRUN_TEST_REDIS_URL to run against Valkey" };

function limits(over: Record<string, string>) {
  for (const k of Object.keys(process.env)) if (k.startsWith("FOLDRUN_ADMISSION")) delete process.env[k];
  Object.assign(process.env, over);
  resetLocalAdmission();
}
// A web pod's client has long been connected; this one connects first (a
// client still connecting answers nothing, and the door then counts locally).
before(async () => {
  if (REDIS) await cacheClient();
});
after(() => {
  cache()?.disconnect();
});
const who = () => `acct-${Math.random().toString(36).slice(2)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `n` starts of one account at once, each holding its permit `holdMs` (a start's own work). */
async function burst(n: number, active: number, holdMs: number, waitS = 3, line = 14) {
  limits({ FOLDRUN_ADMISSION_RUN_START: String(active), FOLDRUN_ADMISSION_RUN_START_WAITING: String(line), FOLDRUN_ADMISSION_WAIT_SECONDS: String(waitS) });
  const a = who();
  const t0 = Date.now();
  const out = await Promise.allSettled(
    Array.from({ length: n }, async () => {
      const p = await admit("run_start", a);
      await sleep(holdMs);
      await p.release();
      return Date.now() - t0;
    }),
  );
  return { a, ok: out.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<number>).value), refused: out.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason as Busy) };
}

test("16 starts at once, 2 at a time, each 100 ms: every one goes in, none is refused", live, async () => {
  const { a, ok, refused } = await burst(16, 2, 100);
  assert.equal(refused.length, 0, `refused: ${refused.map((e) => e.message).join("; ")}`);
  assert.equal(ok.length, 16);
  assert.ok(Math.max(...ok) < 3_000, `the last went in by ${Math.max(...ok)} ms`);
  assert.equal(await holding("run_start", a), 0);
  assert.equal(waitingHere(), 0, "nobody left standing");
});

test("past the line's length: the rest are told 429 with Retry-After at once", live, async () => {
  const t0 = Date.now();
  const { ok, refused } = await burst(20, 2, 100, 3, 14);
  assert.equal(ok.length, 16, "2 in, 14 waited and went in");
  assert.equal(refused.length, 4);
  for (const e of refused) assert.ok(e instanceof Busy && e.status === 429 && e.code === "busy_account" && e.retryAfter >= 1);
  assert.ok(Date.now() - t0 < 3_000);
});

test("a wait that outlasts the deadline is a 429 with Retry-After; the permit holders keep theirs", live, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "1", FOLDRUN_ADMISSION_RUN_START_WAITING: "5", FOLDRUN_ADMISSION_WAIT_SECONDS: "1" });
  const a = who();
  const held = await admit("run_start", a);
  const t0 = Date.now();
  await assert.rejects(admit("run_start", a), (e: Busy) => e instanceof Busy && e.status === 429);
  const waited = Date.now() - t0;
  assert.ok(waited >= 950 && waited < 2_000, `waited ${waited} ms`);
  assert.equal(await holding("run_start", a), 1, "the refused one took nothing");
  assert.equal(waitingHere(), 0);
  // It left the line: the next start is not behind a ghost.
  await held.release();
  const next = await admit("run_start", a);
  await next.release();
});

test("oldest first: a start that came later never goes in ahead of one waiting", live, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "1", FOLDRUN_ADMISSION_RUN_START_WAITING: "5", FOLDRUN_ADMISSION_WAIT_SECONDS: "3" });
  const a = who();
  const first = await admit("run_start", a);
  const order: string[] = [];
  const w1 = admit("run_start", a).then(async (p) => { order.push("w1"); await sleep(50); await p.release(); });
  await sleep(30);
  const w2 = admit("run_start", a).then(async (p) => { order.push("w2"); await sleep(50); await p.release(); });
  await sleep(30);
  await first.release();
  await Promise.all([w1, w2]);
  assert.deepEqual(order, ["w1", "w2"]);
});

test("another account is never held in this account's line", live, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "1", FOLDRUN_ADMISSION_RUN_START_WAITING: "5", FOLDRUN_ADMISSION_WAIT_SECONDS: "2" });
  const noisy = who();
  const quiet = who();
  const held = await admit("run_start", noisy);
  const waiting = admit("run_start", noisy).catch((e) => e);
  const t0 = Date.now();
  const q = await admit("run_start", quiet);
  assert.ok(Date.now() - t0 < 200, "the quiet account's start went straight in");
  await q.release();
  await held.release();
  const w = await waiting;
  if (!(w instanceof Error)) await w.release();
});

// The measurement asked for (1, 2 and 4 starts at a time): 16 starts, each
// holding its permit as long as a real start holds it on a busy pod.
for (const active of [1, 2, 4]) {
  test(`measure: 16 starts, ${active} at a time, 150 ms each`, live, async () => {
    const { ok, refused } = await burst(16, active, 150);
    console.log(`# active=${active}: ${ok.length} in, ${refused.length} refused, last in by ${ok.length ? Math.max(...ok) : 0} ms`);
    assert.equal(ok.length + refused.length, 16);
  });
}

test("without Valkey the line is off: a full door refuses at once, as before", { skip: REDIS ? "this run is against Valkey" : false }, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "1", FOLDRUN_ADMISSION_RUN_START_WAITING: "14", FOLDRUN_ADMISSION_WAIT_SECONDS: "3" });
  const a = who();
  const held = await admit("run_start", a);
  const t0 = Date.now();
  await assert.rejects(admit("run_start", a), (e: Busy) => e instanceof Busy && e.status === 429);
  assert.ok(Date.now() - t0 < 200, "no wait in a line nobody else can see");
  await held.release();
});

// Codex r1 on the line's script (#3-#6), each against Valkey itself.
const keys = (a: string) => [`adm:run_start:${a}`, "adm:install", `adm:run_start:${a}:line`, `adm:run_start:${a}:line:due`, `adm:run_start:${a}:line:seq`];
const look = (a: string, id: string, o: { limit?: number; cap?: number; deadline?: number; line?: number } = {}) =>
  cache()!.eval(TAKE_OR_WAIT_FOR_TESTS, 5, ...keys(a), String(Date.now()), "60000", String(o.limit ?? 1), String(o.cap ?? 0), id, String(o.deadline ?? Date.now() + 3_000), String(o.line ?? 5)).then(Number);

test("a look replayed after its answer was lost is granted again, never queued behind itself", live, async () => {
  const a = who();
  assert.equal(await look(a, "p1"), 0);
  assert.equal(await look(a, "p1"), 0, "the same id: its own permit");
  assert.equal(await cache()!.zcard(keys(a)[0]), 1, "one permit, not two");
  await cache()!.del(...keys(a));
});

test("arrival order survives any counter value (r2 #3)", live, async () => {
  const a = who();
  await cache()!.set(keys(a)[4], "998");
  const deadline = Date.now() + 3_000;
  assert.equal(await look(a, "holder"), 0);
  assert.equal(await look(a, "first", { deadline }), 3);
  assert.equal(await look(a, "second", { deadline }), 3);
  await cache()!.zrem(keys(a)[0], "holder");
  assert.equal(await look(a, "second", { deadline }), 3);
  assert.equal(await look(a, "first", { deadline }), 0);
  await cache()!.del(...keys(a));
});

test("a look past its deadline is never granted, even with room", live, async () => {
  const a = who();
  assert.equal(await look(a, "late", { deadline: Date.now() - 2_000 }), 1, "refused, as the account's wait (no install cap here: never a 503)");
  assert.equal(await cache()!.zcard(keys(a)[0]), 0);
});

test("two arrivals in one millisecond keep their order in the line", live, async () => {
  const a = who();
  const deadline = Date.now() + 3_000;
  assert.equal(await look(a, "holder"), 0);
  // Same deadline; "zz" first, "aa" second: by member alone "aa" would lead.
  assert.equal(await look(a, "zz", { deadline }), 3);
  assert.equal(await look(a, "aa", { deadline }), 3);
  await cache()!.zrem(keys(a)[0], "holder");
  assert.equal(await look(a, "aa", { deadline }), 3, "the later arrival waits");
  assert.equal(await look(a, "zz", { deadline }), 0, "the first goes in");
  await cache()!.del(...keys(a));
});

test("the install's last slot goes to the oldest waiter of the account, not a later one", live, async () => {
  const a = who();
  const other = `other-${a}`;
  await cache()!.del("adm:install");
  // Another account holds the install's only slot.
  assert.equal(await look(other, "o1", { limit: 2, cap: 1 }), 0);
  assert.equal(await look(a, "A", { limit: 2, cap: 1 }), 4, "standing: the install is full");
  assert.equal(await look(a, "B", { limit: 2, cap: 1 }), 4);
  await cache()!.zrem("adm:install", "o1");
  assert.equal(await look(a, "B", { limit: 2, cap: 1 }), 4, "B is behind A for the one slot");
  assert.equal(await look(a, "A", { limit: 2, cap: 1 }), 0);
  await cache()!.del(...keys(a), ...keys(other), "adm:install");
});
