// FOL-592 on Postgres: the sweep ages an open call from its last sign of life.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun node --test tests/model-usage-live-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url); // postgres-live.test.ts drops every table of this database
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-live-db-"));
// The password goes in FOLDRUN_DATABASE_PASSWORD, as db.ts reads it.
if (url) {
  const u = new URL(url);
  if (u.password) process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.href;
} else delete process.env.FOLDRUN_DATABASE_URL;

const MIN = 60_000;

test("a streaming call with a recent sign of life is not swept; a silent one is; a close lands", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const usage = await import("../src/model-usage.ts");
  const start = new Date();
  const open = async (run: string) => {
    const r = await usage.reserveCall({ tenant: "live-db", kind: "run", runId: run, provider: "anthropic", model: "m", estimateUsd: 0.5, priceVersion: 1 }, 0, start);
    assert.ok(r.ok);
    return r.id;
  };
  const silent = await open("s");
  const live = await open("l");
  const now = start.getTime() + 40 * MIN;
  await usage.touchCall(live, new Date(now - MIN));
  const mine = async (at: number) => (await usage.unsettledCalls(1000, 15 * MIN, at)).filter((r) => r.tenant === "live-db").map((r) => r.id);
  assert.deepEqual(await mine(now), [silent]);
  assert.deepEqual((await mine(now + 15 * MIN)).sort(), [silent, live].sort());
  const [row] = await usage.callsOfRun("live-db", "l");
  assert.ok(row.lastSeenAt, "the sign of life is read back");
  await usage.closeUntilLanded(live, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 });
  assert.equal((await usage.callsOfRun("live-db", "l"))[0].costUsd, 0, "a failed call is free");
  await usage.touchCall(live, new Date(now));
  assert.equal((await usage.callsOfRun("live-db", "l"))[0].status, "closed", "a closed call is not touched back open");
});
