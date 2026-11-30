// FOL-592: the settlement sweep leaves a call that is still streaming alone,
// and a close write that fails is retried until it lands (a call the
// provider refused is free).
//
//   node --test tests/model-usage-live.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-live-"));
delete process.env.FOLDRUN_DATABASE_URL;

const usage = await import("../src/model-usage.ts");

const MIN = 60_000;
const open = async (at: Date, id = "r1") => {
  const held = await usage.reserveCall({ tenant: "t1", kind: "run", runId: id, provider: "anthropic", model: "m", estimateUsd: 0.5, priceVersion: 1 }, 0, at);
  assert.ok(held.ok);
  return held.id;
};
const ids = async (now: number) => (await usage.unsettledCalls(100, 15 * MIN, now)).map((r) => r.id);

test("an open call older than 15 minutes is swept at its estimate; one with a recent sign of life is not", async () => {
  usage.resetModelUsageForTests();
  const start = new Date("2026-11-30T10:00:00Z");
  const silent = await open(start, "a");
  const live = await open(start, "b");
  const now = start.getTime() + 40 * MIN;
  await usage.touchCall(live, new Date(now - MIN)); // still streaming a minute ago
  assert.deepEqual(await ids(now), [silent], "only the call with no sign of life is a lost one");
  // It stops: 15 minutes after its last sign of life it is a lost one too.
  assert.deepEqual((await ids(now + 15 * MIN)).sort(), [silent, live].sort());
  // Before its start + 15 minutes nothing is swept, touched or not.
  assert.deepEqual(await ids(start.getTime() + 10 * MIN), []);
});

test("a touch moves only a call still open and unsettled", async () => {
  usage.resetModelUsageForTests();
  const start = new Date("2026-11-30T10:00:00Z");
  const id = await open(start);
  await usage.closeCall(id, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.01 });
  await usage.touchCall(id, new Date(start.getTime() + 5 * MIN));
  const [row] = await usage.callsOfRun("t1", "r1");
  assert.equal(row.lastSeenAt, undefined, "a closed call is not touched");
});

test("a failed close is retried until it lands: a refused call costs nothing, not its estimate", async () => {
  usage.resetModelUsageForTests();
  const id = await open(new Date());
  let tries = 0;
  const flaky: typeof usage.closeCall = async (i, o, n) => {
    if (++tries <= 2) throw new Error("connection reset");
    return usage.closeCall(i, o, n);
  };
  const free = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 };
  const first = await usage.closeUntilLanded(id, free, { close: flaky, firstDelayMs: 5, maxDelayMs: 10 });
  assert.equal(first.landed, false, "the first write failed; the caller is not held up");
  for (let i = 0; i < 100 && tries < 3; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  const [row] = await usage.callsOfRun("t1", "r1");
  assert.equal(tries, 3, "retried until the third write");
  assert.equal(row.status, "closed");
  assert.equal(row.costUsd, 0, "the refused call is free");
});

test("a close that never lands stops after the give-up time, and a landed one does not retry", async () => {
  usage.resetModelUsageForTests();
  const id = await open(new Date());
  let tries = 0;
  const never: typeof usage.closeCall = async () => {
    tries++;
    throw new Error("down");
  };
  await usage.closeUntilLanded(id, { estimated: true }, { close: never, firstDelayMs: 5, maxDelayMs: 5, giveUpMs: 60 });
  await new Promise((r) => setTimeout(r, 200));
  const stopped = tries;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(tries, stopped, "gave up");
  assert.ok(stopped > 2);
  const ok = await usage.closeUntilLanded(id, { estimated: true });
  assert.equal(ok.landed, true);
});
