// FOL-660 on Postgres: a run's finished calls with the step meter that made
// them, read in one query; open calls left out. The file store's half is
// run-call-money.test.ts.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/run-call-money-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const live = { skip: !url ? "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" : false };
takeTurnsOnLiveDb(url);

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-call-money-db-"));
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

test("runCallRows on Postgres: meter, margin, covered and settlement key of each finished call; open calls and other accounts left out", live, async () => {
  const { migrate, orm } = await import("../src/db.ts");
  await migrate();
  // A tenant of its own: the shared test database holds other files' rows (lesson 729).
  const T = `fol660-${Date.now()}`;
  const usage = await import("../src/model-usage.ts");
  const base = { tenant: T, kind: "run" as const, provider: "anthropic", model: "claude-x", priceVersion: 1 };
  const a = await usage.reserveCall({ ...base, runId: "r1", step: 0, meter: "m-a", estimateUsd: 1, margin: 1.2 }, 0);
  const b = await usage.reserveCall({ ...base, runId: "r1", step: 1, meter: "m-b", estimateUsd: 2, margin: 1, covered: true }, 0);
  const open = await usage.reserveCall({ ...base, runId: "r1", step: 1, meter: "m-b", estimateUsd: 5, margin: 1.2 }, 0);
  const old = await usage.reserveCall({ ...base, runId: "r1", step: 2, estimateUsd: 0.3, margin: 1.2 }, 0);
  assert.ok(a.ok && b.ok && open.ok && old.ok);
  await usage.closeCall(a.id, { tokens: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5 });
  await usage.closeCall(b.id, { estimated: true });
  await usage.closeCall(old.id, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.25 });
  assert.equal(await usage.markSettled([a.id], "model:k1"), 1);
  const rows = (await usage.runCallRows(T, ["r1", "r-none"])).sort((x, y) => x.costUsd - y.costUsd);
  assert.ok(rows.every((r) => Math.abs(Date.now() - Date.parse(r.createdAt!)) < 600_000), "each says when its call began");
  assert.deepEqual(rows.map(({ createdAt: _at, ...r }) => r), [
    { runId: "r1", meter: null, settledKey: null, covered: false, costUsd: 0.25, margin: 1.2 },
    { runId: "r1", meter: "m-a", settledKey: "model:k1", covered: false, costUsd: 0.5, margin: 1.2 },
    { runId: "r1", meter: "m-b", settledKey: null, covered: true, costUsd: 2, margin: 1 },
  ]);
  assert.deepEqual(await usage.runCallRows(`${T}-other`, ["r1"]), []);
  assert.equal((await usage.callsOfRun(T, "r1")).find((r) => r.id === a.id)?.meter, "m-a", "the whole row reads its meter too");
  await orm()!.execute(`DELETE FROM model_usage WHERE tenant = '${T}'`);
});
