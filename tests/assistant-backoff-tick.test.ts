// The assistant loop's tick against a failing database (prod alarm,
// 5 Dec 2026: one staging pod failed 36,000 times in 3 hours at 3 a second).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

process.env.FOLDRUN_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-backoff-tick-"));
const { backoffTick } = await import("../src/assistant/jobs.ts");

// The tick's deadline timer is unref'd on purpose (it must never hold a pod open). A test whose query never
// answers has nothing else keeping the event loop alive: on Node 22 the file then ends with every test
// "cancelled by parent" (CI, 6 Dec 2026), on newer Node it ran. This keeps the loop up for the file's length.
const alive = setInterval(() => undefined, 1_000);
after(() => clearInterval(alive));

function recorder() {
  const log: string[] = [];
  return {
    log,
    o: {
      failed: (err: unknown, tries: number, ms: number) => log.push(`failed ${tries} ${ms} ${(err as { opsReason?: string }).opsReason ?? ""}`.trim()),
      recovered: (tries: number) => log.push(`recovered ${tries}`),
      reset: (tries: number) => log.push(`reset ${tries}`),
    },
  };
}

test("a tick that hangs is given up at its deadline, counted as a failure, and the loop goes on", async () => {
  const r = recorder();
  let calls = 0;
  const { tick } = backoffTick(() => {
    calls += 1;
    return new Promise<boolean>(() => undefined); // a query that never answers
  }, { ...r.o, deadlineMs: 20 });
  await tick();
  assert.deepEqual(r.log, ["failed 1 600 tick_timeout"]);
  assert.equal(calls, 1);
});

test("one tick at a time: a tick while one runs does nothing", async () => {
  const r = recorder();
  let calls = 0;
  let release!: (v: boolean) => void;
  const { tick } = backoffTick(() => {
    calls += 1;
    return new Promise<boolean>((res) => (release = res));
  }, r.o);
  const first = tick();
  await tick();
  assert.equal(calls, 1);
  release(true);
  await first;
});

test("failures in a row wait longer each time, and every 5th resets the pool", async (t) => {
  const r = recorder();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let calls = 0;
  const { tick } = backoffTick(async () => {
    calls += 1;
    throw new Error("connection refused");
  }, r.o);
  for (let i = 0; i < 5; i++) {
    await tick();
    await tick(); // inside the wait: not run
    t.mock.timers.tick(30_000);
  }
  assert.equal(calls, 5);
  assert.deepEqual(r.log, ["failed 1 600", "failed 2 1200", "failed 3 2400", "failed 4 4800", "failed 5 9600", "reset 5"]);
});

test("recovery is said only after a database call answered, not on a tick that asked nothing", async (t) => {
  const r = recorder();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const answers: (boolean | Error)[] = [new Error("down"), false, true];
  const { tick } = backoffTick(async () => {
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  }, r.o);
  await tick();
  t.mock.timers.tick(30_000);
  await tick(); // full, nothing due: no database call
  assert.deepEqual(r.log, ["failed 1 600"]);
  await tick();
  assert.deepEqual(r.log, ["failed 1 600", "recovered 1"]);
});

test("skip() stops a tick before it runs", async () => {
  const r = recorder();
  let calls = 0;
  const { tick } = backoffTick(async () => {
    calls += 1;
    return true;
  }, { ...r.o, skip: () => true });
  await tick();
  assert.equal(calls, 0);
});

test("a tick given up is told so, and its timeout is class timeout", async () => {
  const { errorFields } = await import("../../foldrun-core/src/ops-log.ts");
  let seen: unknown;
  let abandonedSeen = false;
  let release!: () => void;
  const { tick } = backoffTick(async (abandoned) => {
    await new Promise<void>((res) => (release = res));
    abandonedSeen = abandoned();
    return true;
  }, { failed: (err) => (seen = err), recovered: () => undefined, reset: () => undefined, deadlineMs: 20 });
  await tick();
  release();
  await new Promise((res) => setImmediate(res));
  assert.equal(abandonedSeen, true, "the body learns it was given up, and claims no more");
  assert.equal(errorFields(seen).errorClass, "timeout");
});

test("settled() waits for a body that is still running, up to the deadline", async () => {
  let release!: () => void;
  let done = false;
  const { tick, settled } = backoffTick(async () => {
    await new Promise<void>((res) => (release = res));
    done = true;
    return true;
  }, { failed: () => undefined, recovered: () => undefined, reset: () => undefined, deadlineMs: 200 });
  const t = tick();
  const s = settled();
  setTimeout(() => release(), 10);
  await s;
  assert.equal(done, true);
  await t;
});
