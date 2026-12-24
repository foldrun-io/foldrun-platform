// When the model calls are charged (settle-turns.ts): how soon the next pass
// comes, how often lost claims are looked for, and one worker at a time.
//
//   node --test tests/settle-turns.test.ts   (the last case needs FOLDRUN_TEST_DATABASE_URL)

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { holdLiveDb, LIVE_DB_WAIT_MS } from "./live-db-lock.ts";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-settle-turns-"));
delete process.env.FOLDRUN_DATABASE_URL;
const { settleTurns } = await import("../src/settle-turns.ts");
const { releaseHousekeeping, takeHousekeeping } = await import("../src/housekeeping.ts");
const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const MIN = 60_000;

test("the next pass comes at once with work left, in a minute while there is much, else in five; lost claims every five minutes", async () => {
  let now = 0;
  let did: { lines: number; calls: number; more?: boolean } | Error = { lines: 0, calls: 0 };
  const recover: unknown[] = [];
  const turn = settleTurns(async (o) => { recover.push(o?.recover); if (did instanceof Error) throw did; return did; }, () => now);
  assert.equal(await turn(), 5 * MIN);
  now += 1 * MIN;
  did = { lines: 3, calls: 70_000, more: true };
  assert.equal(await turn(), 2_000);
  did = { lines: 3, calls: 2_000 };
  assert.equal(await turn(), MIN);
  did = new Error("the database went away");
  now += 4 * MIN;
  assert.equal(await turn(), MIN, "a pass that failed is tried again soon, and never rejects");
  did = { lines: 1, calls: 1 };
  assert.equal(await turn(), 5 * MIN);
  assert.deepEqual(recover, [true, false, false, true, true], "a search that failed is made again");
});

test("on Postgres one worker settles at a time, the other chores go on beside it, and it can tell that its lock was lost", { skip: !url && "needs FOLDRUN_TEST_DATABASE_URL", timeout: LIVE_DB_WAIT_MS }, async (t) => {
  t.after(await holdLiveDb(url));
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `postgres://${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  const { dropLockConnectionForTest } = await import("../src/db.ts");
  let passes = 0;
  let held: (() => Promise<unknown>) | undefined;
  let end!: () => void;
  const first = settleTurns(async (o) => { passes++; held = o?.held; await new Promise<void>((r) => (end = r)); return { lines: 0, calls: 0 }; })();
  while (!held) await new Promise((r) => setTimeout(r, 5));
  assert.equal(await settleTurns(async () => { passes++; return { lines: 0, calls: 0 }; })(), MIN, "asked again in a minute");
  assert.equal(passes, 1);
  assert.equal(await takeHousekeeping(), true, "the lease the other chores take is free");
  await releaseHousekeeping();
  await held();
  await dropLockConnectionForTest();
  await assert.rejects(held(), /lost with its connection/);
  end();
  await first;
  await dropLockConnectionForTest();
  delete process.env.FOLDRUN_DATABASE_URL;
});
