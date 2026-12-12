// FOL-797 (dev, 12 Dec 2026): the pooler's pods were replaced, then Postgres
// restarted. The worker's pool kept clients whose sockets were dead; every
// claim failed or hung, nothing dropped the pool, and only the liveness probe
// ended it 8 minutes later. The queue worker's tick now runs through
// backoffTick, which drops the pool on the third failure in a row.
import { test, after } from "node:test";
import assert from "node:assert/strict";

const { backoffTick } = await import("../src/backoff-tick.ts");

const alive = setInterval(() => undefined, 1_000);
after(() => clearInterval(alive));

// A "pool" that is wedged until it is dropped, the way the worker's was: the
// first calls hang on a dead socket, then fail, and only a new pool answers.
function wedgedPool() {
  let generation = 0;
  return {
    drop: () => void (generation += 1),
    claim: (): Promise<boolean> => (generation === 0 ? new Promise<boolean>(() => undefined) : Promise.resolve(true)),
    generation: () => generation,
  };
}

test("a tick that hangs on a dead pool drops the pool on the third failure and the next tick answers", async () => {
  const pool = wedgedPool();
  const log: string[] = [];
  const { tick } = backoffTick(() => pool.claim(), {
    deadlineMs: 10,
    resetEvery: 3,
    failed: (_e, tries) => log.push(`failed ${tries}`),
    recovered: (tries) => log.push(`recovered ${tries}`),
    reset: (tries) => {
      log.push(`reset ${tries}`);
      pool.drop();
    },
  });
  const t0 = Date.now();
  // The loop's interval calls tick() every second; backoff skips the calls inside its wait.
  while (!log.some((l) => l.startsWith("recovered")) && Date.now() - t0 < 20_000) {
    await tick();
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(log.filter((l) => !l.startsWith("failed")), ["reset 3", "recovered 3"]);
  assert.equal(pool.generation(), 1);
  // Under the 60 s the dev check asks for, with room: waits are 0.6 + 1.2 s here.
  assert.ok(Date.now() - t0 < 10_000, `recovered in ${Date.now() - t0} ms`);
});

test("the default still resets every fifth failure (assistant loop)", async () => {
  const log: number[] = [];
  const { tick } = backoffTick(() => Promise.reject(new Error("down")), {
    deadlineMs: 10,
    failed: () => undefined,
    recovered: () => undefined,
    reset: (n) => log.push(n),
  });
  const t0 = Date.now();
  while (log.length === 0 && Date.now() - t0 < 30_000) {
    await tick();
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual(log, [5]);
});
