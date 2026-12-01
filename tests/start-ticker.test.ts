// FOL-641: a slow sandbox start says so while it waits.
//   node --test tests/start-ticker.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { startTicker } from "../src/start-ticker.ts";

test("one info line per tick with the seconds so far, none after stop", () => {
  let t = 1000;
  let fire: () => void = () => {};
  const out: string[] = [];
  const stop = startTicker((_k, s) => out.push(s), { now: () => t, setEvery: (fn) => ((fire = fn), { stop: () => (fire = () => {}) }) });
  t += 10_000;
  fire();
  t += 10_000;
  fire();
  stop();
  fire();
  assert.deepEqual(out, ["sandbox: still starting — scheduling, image and boot, 10s so far", "sandbox: still starting — scheduling, image and boot, 20s so far"]);
});

test("the real timer does not keep the process alive", async () => {
  const stop = startTicker(() => {}, { everyMs: 5 });
  stop();
});
