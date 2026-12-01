// A turn of a project's shared agent is never re-run (FOL-550): a copy would
// join the shared conversation outside the one-at-a-time rule and the
// published history. rerunFrom refuses it, so every door (…/rerun,
// …/runs/bulk, the dashboard) does. An ordinary agent run still re-runs.
//
//   node --test tests/shared-rerun.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

for (const k of ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_PASSWORD", "FOLDRUN_TEST_DATABASE_URL", "FOLDRUN_REDIS_URL"]) delete process.env[k];
const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-shared-rerun-"));
process.env.FOLDRUN_DATA = root;
const ws = path.join(root, "acme/workspaces/desk");
fs.mkdirSync(path.join(ws, "agents/coder"), { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
fs.writeFileSync(path.join(ws, "agents/coder/agent.md"), "---\nname: coder\n---\nCode.\n");

const { enqueueFlowRun, rerunFrom } = await import("../src/queue.ts");
const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
const { sharedRunContext, runContext } = await import("../../foldrun-core/src/conversation.ts");

const STEP = { agent: "coder", instruction: "do it", group: 1, optional: false };

async function finished(context: ReturnType<typeof runContext>) {
  const r = await enqueueFlowRun("acme", "desk", [STEP], "adhoc:coder", undefined, [], null, { conversation: { context, input: { text: "do it" } } });
  const done = readRun("acme", "desk", r.id)!;
  done.status = "completed";
  done.finishedAt = new Date().toISOString();
  done.steps[0]!.status = "completed";
  writeRun("acme", "desk", done);
  return r.id;
}

test("a shared-agent turn is refused a re-run; an ordinary conversation turn is not", async () => {
  try {
    const shared = await finished(sharedRunContext("desk"));
    await assert.rejects(rerunFrom("acme", "desk", shared, { step: 1 }), (e: unknown) => /shared agent/.test(String((e as Error).message)) && (e as { status?: number }).status === 409);
    const plain = await finished(runContext("code-1"));
    const again = await rerunFrom("acme", "desk", plain, { step: 1 });
    assert.ok(again.id && again.id !== plain);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
