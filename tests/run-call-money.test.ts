// FOL-660: what a run's finished calls cost and which step made them, and a
// run line split by step that sums to the line.
//
//   node --test tests/run-call-money.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-call-money-"));
delete process.env.FOLDRUN_DATABASE_URL;

const usage = await import("../src/model-usage.ts");
const { splitMicro, attributeToSteps } = await import("../src/ledger.ts");

const base = { tenant: "acme", kind: "run" as const, provider: "anthropic", model: "claude-x", priceVersion: 1 };

test("runCallRows: a run's finished calls with their step meter, margin and settlement key; open calls left out", async () => {
  usage.resetModelUsageForTests();
  const a = await usage.reserveCall({ ...base, runId: "r1", step: 0, meter: "m-a", estimateUsd: 1, margin: 1.2 }, 0);
  const b = await usage.reserveCall({ ...base, runId: "r1", step: 1, meter: "m-b", estimateUsd: 2, margin: 1, covered: true }, 0);
  const open = await usage.reserveCall({ ...base, runId: "r1", step: 1, meter: "m-b", estimateUsd: 5, margin: 1.2 }, 0);
  const other = await usage.reserveCall({ ...base, runId: "r2", step: 0, estimateUsd: 3, margin: 1.2 }, 0);
  assert.ok(a.ok && b.ok && open.ok && other.ok);
  await usage.closeCall(a.id, { tokens: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.5 });
  await usage.closeCall(b.id, { estimated: true });
  await usage.closeCall(other.id, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.1 });
  assert.equal(await usage.markSettled([a.id], "model:k1"), 1);
  const rows = (await usage.runCallRows("acme", ["r1"])).sort((x, y) => x.costUsd - y.costUsd);
  assert.ok(rows.every((r) => Math.abs(Date.now() - Date.parse(r.createdAt!)) < 600_000), "each says when its call began");
  assert.deepEqual(rows.map(({ createdAt: _at, ...r }) => r), [
    { runId: "r1", meter: "m-a", settledKey: "model:k1", covered: false, costUsd: 0.5, margin: 1.2 },
    { runId: "r1", meter: "m-b", settledKey: null, covered: true, costUsd: 2, margin: 1 },
  ]);
  assert.equal((await usage.runCallRows("acme", ["r1", "r2"])).length, 3);
  assert.deepEqual(await usage.runCallRows("acme", []), []);
  const page = await usage.runCallRowsFor(new Map([["acme", ["r1"]], ["other", ["r2"]]]));
  assert.deepEqual(page.map(r => r.runId), ["r1", "r1"], "each payer is restricted to its own requested runs");
  assert.deepEqual(await usage.runCallRows("other", ["r1"]), [], "another account's rows are never read");
});

test("runCallRows: a call store that cannot be read throws, so the estimate falls back rather than read it as no calls (Codex r3)", async () => {
  usage.resetModelUsageForTests();
  const held = await usage.reserveCall({ ...base, runId: "r9", step: 0, meter: "m", estimateUsd: 1, margin: 1 }, 0);
  assert.ok(held.ok);
  const f = fs.readdirSync(process.env.FOLDRUN_DATA!, { recursive: true }).map(String).find((p) => /model-usage.*\.json$/.test(p));
  assert.ok(f, "the file store's file");
  fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, f), "{not json");
  await assert.rejects(() => usage.runCallRows("acme", ["r9"]));
  usage.resetModelUsageForTests();
  assert.deepEqual(await usage.runCallRows("acme", ["r9"]), [], "no file at all is no calls");
});

test("splitMicro sums to the amount in whole micro-dollars and never goes negative", () => {
  // Four equal weights sharing two micro-dollars: rounding each then taking
  // the difference from the largest would give one of them -1 (Codex).
  const four = splitMicro(0.000002, [1, 1, 1, 1]);
  assert.deepEqual(four.map((n) => Math.round(n * 1e6)).sort(), [0, 0, 1, 1]);
  assert.ok(four.every((n) => n >= 0));
  const thirds = splitMicro(1, [1, 1, 1]);
  assert.equal(Math.round(thirds.reduce((a, b) => a + b, 0) * 1e6), 1_000_000);
  assert.deepEqual(splitMicro(1, [0, 0]), [0, 0], "nothing weighs: tied to no step");
  assert.deepEqual(splitMicro(0, [1, 2]), [0, 0]);
});

test("attributeToSteps: by what each step's billed tokens and seconds list at; carried and unrun steps weigh nothing", () => {
  const steps = [
    { status: "completed", costUsd: 1, supply: "operator" as const, computeSecs: 10 },
    { status: "completed", costUsd: 3, supply: "operator" as const, computeSecs: 10 },
    { status: "completed", costUsd: 50, supply: "operator" as const, computeSecs: 10, carriedFrom: "run-before" },
    { status: "skipped", costUsd: 0 },
  ];
  const parts = attributeToSteps(steps, 0.4);
  assert.equal(parts.length, 4);
  assert.equal(parts[2], 0);
  assert.equal(parts[3], 0);
  assert.ok(Math.abs(parts[0]! + parts[1]! - 0.4) < 1e-12);
  assert.ok(parts[1]! > parts[0]!, "the heavier step takes more");
});
