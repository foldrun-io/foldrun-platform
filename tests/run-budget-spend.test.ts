// FOL-669: what a run's budget reads on the platform. budgetSpend counts
// every step's tokens whoever pays (runSpend, the bill, leaves out what the
// gateway meters and an account's own key), keeps a step's compute when a
// loop winds it back to pending, and a re-run starts from nothing: the
// source run's attempts, second-model cost and budget gates are not carried.
//
//   node --test tests/run-budget-spend.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-budget-spend-"));
const { installPlatform } = await import("../src/index.ts");
const { platform } = await import("../../foldrun-core/src/platform.ts");
const { writeRun } = await import("../../foldrun-core/src/store.ts");
const { rerunFrom } = await import("../src/queue.ts");
installPlatform();

const step = (over: Record<string, unknown>) => ({ agent: "writer", instruction: "draft", group: 1, optional: false, events: [], ...over });

test("budgetSpend counts every step's tokens and second model, carried steps excluded", () => {
  const run = {
    id: "r1", flow: "f", status: "running", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null,
    steps: [
      step({ status: "completed", costUsd: 0.5, sideCostUsd: 0.1 }),
      step({ status: "completed", costUsd: 9, carriedFrom: "run-src" }),
      step({ status: "failed", costUsd: 0.25 }),
    ],
  } as never;
  assert.ok(platform.budgetSpend, "the platform registers budgetSpend");
  const spent = platform.budgetSpend!(run);
  assert.ok(spent >= 0.85 - 1e-9 && spent < 9, `counted ${spent}`);
});

test("a step a loop wound back to pending keeps counting its compute", () => {
  const ran = { id: "r2", flow: "f", status: "running", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null, steps: [step({ status: "completed", costUsd: 0.2, computeSecs: 600 })] };
  const rewound = { ...ran, steps: [step({ status: "pending", costUsd: 0.2, computeSecs: 600 })] };
  assert.equal(platform.budgetSpend!(rewound as never), platform.budgetSpend!(ran as never));
});

test("a re-run starts from nothing: no source attempts, side cost or budget gate", async () => {
  const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\n\nWrite.\n");
  writeRun("acme", "desk", {
    id: "run-src", flow: "f", status: "failed", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: "2026-12-03T00:10:00.000Z",
    steps: [
      step({ status: "completed", costUsd: 0.5, result: "ok" }),
      step({
        group: 2, status: "skipped", costUsd: 0.4, sideCostUsd: 0.3,
        tries: [{ n: 1, status: "failed", costUsd: 0.4 }],
        budgetGate: { id: "bg-x", at: "2026-12-03T00:05:00.000Z", spentUsd: 0.5, ceilingUsd: 0.4, steps: 1 },
      }),
    ],
  } as never);
  const rerun = await rerunFrom("acme", "desk", "run-src", { step: 2 });
  const fresh = rerun.steps[1]!;
  assert.equal(fresh.status, "pending");
  assert.equal(fresh.sideCostUsd, undefined);
  assert.equal(fresh.tries, undefined);
  assert.equal(fresh.budgetGate, undefined);
});
