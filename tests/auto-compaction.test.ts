// Compaction of a conversation (compaction plan, part B): a finished agent
// run whose history left turns out lines up ONE compaction run — an ordinary
// agent run with `context.compaction` — and a compaction run, a test run or
// an outside caller's conversation never does. A re-run of a compaction with
// another instruction is an ordinary turn.
//
//   node --test tests/auto-compaction.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

for (const k of ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_PASSWORD", "FOLDRUN_TEST_DATABASE_URL", "FOLDRUN_REDIS_URL"]) delete process.env[k];
const VARS = ["FOLDRUN_DATA", "FOLDRUN_BILLING", "FOLDRUN_DATABASE_URL", "FOLDRUN_REDIS_URL"] as const;

/** `files`: the file backend; otherwise a records adapter with conversationWindow (the database), the only place checkpoints live. */
async function withData(body: () => Promise<void>, files = false) {
  const { registerPlatform, resetPlatform } = await import("../../foldrun-core/src/platform.ts");
  const { fakeRecords } = await import("../../foldrun-core/tests/fake-records.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-autocmp-"));
  const prev = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  for (const k of VARS) delete process.env[k];
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\nbudget: 50\n---\n");
    fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\nWrite.\n");
    if (!files) registerPlatform({ records: fakeRecords() });
    await body();
  } finally {
    resetPlatform();
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v as string);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const { enqueueFlowRun, queueCompactionAfter, rerunFrom } = await import("../src/queue.ts");
const { readRun, writeRun, listRunSummaries } = await import("../../foldrun-core/src/store.ts");
const { runContext } = await import("../../foldrun-core/src/conversation.ts");

const STEP = { agent: "writer", instruction: "go on", group: 1, optional: false };

/** An agent run of a conversation, finished, whose block left `omitted` turns out. */
async function finishedTurn(opts: { omitted?: number; compaction?: boolean; test?: boolean; a2a?: boolean; payer?: string; by?: string } = {}) {
  const context = opts.a2a ? runContext("chat", "key-a") : runContext("chat", undefined, opts.compaction);
  const run = await enqueueFlowRun("acme", "desk", [STEP], "adhoc:writer", undefined, opts.compaction ? ["compaction"] : [], opts.by ?? null, {
    test: opts.test,
    conversation: { context, input: { text: "go on" } },
    ...(opts.payer ? { payer: opts.payer } : {}),
  });
  const r = readRun("acme", "desk", run.id)!;
  r.status = "completed";
  r.finishedAt = new Date().toISOString();
  r.steps[0]!.status = "completed";
  r.steps[0]!.history = { context: "chat", runs: ["a"], omitted: opts.omitted ?? 0, truncated: 0, chars: 1, hash: "h" };
  writeRun("acme", "desk", r);
  await new Promise((res) => setTimeout(res, 5)); // a later trigger's cutoff is strictly after this turn (the in-memory adapter is fast)
  return r;
}
/** n finished earlier turns of the "chat" conversation, written straight to the store (a minute apart, long ago). */
function earlierTurns(n: number, tag = "e", year = 2020) {
  const ctx = runContext("chat");
  for (let i = 0; i < n; i++) {
    const at = new Date(Date.UTC(year, 0, 1, 0, i)).toISOString();
    writeRun("acme", "desk", {
      id: `${tag}-${String(i).padStart(3, "0")}`, flow: "adhoc:writer", status: "completed", startedAt: at, finishedAt: new Date(Date.UTC(year, 0, 1, 0, i, 30)).toISOString(),
      context: ctx, input: { text: `q${i}` },
      steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: "completed", events: [], result: `a${i}`, costUsd: null }],
    });
  }
}
/** A finished checkpoint of the "chat" conversation that started at `startedAt`. */
function checkpointAt(id: string, startedAt: string) {
  writeRun("acme", "desk", {
    id, flow: "adhoc:writer", status: "completed", startedAt, finishedAt: new Date(Date.parse(startedAt) + 60_000).toISOString(),
    context: runContext("chat", undefined, true), input: { text: "" },
    steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: "completed", conversationTurn: true, events: [], result: "SUMMARY", costUsd: null,
      history: { context: "chat", runs: [], omitted: 0, truncated: 0, chars: 1, hash: "h", lost: 0, seen: [], historyOk: true } }],
  });
}
const compactions = () => listRunSummaries("acme", "desk").filter((s) => s.context?.compaction === true);

test("a finished agent run with omitted turns queues one compaction: same agent, context, payer and starter", async () => {
  await withData(async () => {
    earlierTurns(25);
    const turn = await finishedTurn({ omitted: 4, payer: "u_ana", by: "ana@acme.test" });
    const made = await queueCompactionAfter("acme", "desk", turn);
    assert.ok(made);
    const rec = readRun("acme", "desk", made!.id)!;
    assert.equal(rec.context?.compaction, true);
    assert.equal(rec.context?.key, turn.context!.key);
    assert.equal(rec.flow, "adhoc:writer");
    assert.equal(rec.steps.length, 1);
    assert.equal(rec.steps[0]!.agent, "writer");
    assert.equal(rec.steps[0]!.conversationTurn, true);
    assert.match(rec.steps[0]!.instruction, /checkpoint summary/);
    assert.equal(rec.payer, "u_ana");
    assert.equal(rec.startedBy, "ana@acme.test");
    assert.match(rec.request ?? "", /^compact-[0-9a-f]{32}$/);
    assert.equal(compactions().length, 1);
  });
});

test("the project's shared conversation is never compacted in the background: it runs only through its turns (FOL-690, Codex r1)", async () => {
  await withData(async () => {
    earlierTurns(25);
    const turn = await finishedTurn({ omitted: 4, payer: "u_ana", by: "ana@acme.test" });
    // The same turn, in the shared conversation: only the flag differs from the case above that queues one.
    const shared = { ...turn, context: { ...turn.context!, shared: true as const } };
    writeRun("acme", "desk", shared);
    assert.equal(await queueCompactionAfter("acme", "desk", shared), null);
    assert.equal(compactions().length, 0, "no background run of the shared conversation");
  });
});

test("a turn that needs a feature this release does not hold queues no compaction (FOL-703, Codex r2)", async () => {
  await withData(async () => {
    earlierTurns(25);
    const turn = await finishedTurn({ omitted: 4 });
    const refused = { ...turn, status: "failed" as const, needs: ["hosts-v2"] };
    writeRun("acme", "desk", refused);
    assert.equal(await queueCompactionAfter("acme", "desk", refused), null);
    assert.equal(compactions().length, 0);
  });
});

test("two triggers make one compaction, keyed by the newest checkpoint and the newest uncovered turn; one waiting blocks every other trigger", async () => {
  await withData(async () => {
    earlierTurns(25);
    const turn = await finishedTurn({ omitted: 2 });
    const [a, b] = await Promise.all([queueCompactionAfter("acme", "desk", turn), queueCompactionAfter("acme", "desk", turn)]);
    assert.equal([a, b].filter(Boolean).length, 1);
    assert.equal(compactions().length, 1);
    const other = await finishedTurn({ omitted: 2 });
    assert.equal(await queueCompactionAfter("acme", "desk", other), null, "one is still waiting for this conversation");
    assert.equal(compactions().length, 1);
  });
});

test("the key is the context, the newest checkpoint and the newest uncovered turn, not the triggering run: another trigger over the same set is the same compaction", async () => {
  await withData(async () => {
    earlierTurns(25);
    const t1 = await finishedTurn({ omitted: 1 });
    const first = await queueCompactionAfter("acme", "desk", t1);
    assert.ok(first);
    // the compaction is gone from the way (finished), but the uncovered set is the same: no second one with a new key
    const rec = readRun("acme", "desk", first!.id)!;
    rec.status = "failed";
    rec.finishedAt = new Date().toISOString();
    writeRun("acme", "desk", rec);
    const again = await queueCompactionAfter("acme", "desk", t1);
    assert.equal(again, null, "same context + same uncovered ids = the same request key, already used");
    assert.equal(compactions().length, 1);
  });
});

test("nothing would be left out now (the checkpoint caught up, or too few turns): nothing is queued", async () => {
  await withData(async () => {
    earlierTurns(5);
    assert.equal(await queueCompactionAfter("acme", "desk", await finishedTurn({ omitted: 3 })), null, "the trigger said 3, but now 6 turns all fit");
    assert.equal(compactions().length, 0);
  });
});

test("a checkpoint that started after the turns covers them: a stale trigger queues nothing; a later pile of turns queues again, under a new key", async () => {
  await withData(async () => {
    earlierTurns(25);
    checkpointAt("ckpt-1", "2021-01-01T00:00:00.000Z");
    const stale = await finishedTurn({ omitted: 5 });
    assert.equal(await queueCompactionAfter("acme", "desk", stale), null, "the 25 are covered by time; only the new turn is left, and it fits");
    assert.equal(compactions().filter((s) => s.status !== "completed").length, 0);
    earlierTurns(25, "f", 2022);
    const made = await queueCompactionAfter("acme", "desk", stale);
    assert.ok(made, "25 turns after the checkpoint do not all fit");
    assert.match(made!.request ?? "", /^compact-/);
  });
});

test("a trigger that was deleted, left the conversation or lost its agent queues nothing", async () => {
  await withData(async () => {
    earlierTurns(25);
    const gone = await finishedTurn({ omitted: 3 });
    fs.rmSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/runs", `${gone.id}.json`), { force: true });
    const { deleteRun } = await import("../../foldrun-core/src/store.ts");
    deleteRun("acme", "desk", gone.id);
    assert.equal(await queueCompactionAfter("acme", "desk", gone), null);
    const moved = await finishedTurn({ omitted: 3 });
    const m = readRun("acme", "desk", moved.id)!;
    m.context = runContext("elsewhere");
    writeRun("acme", "desk", m);
    assert.equal(await queueCompactionAfter("acme", "desk", moved), null);
    const kept = await finishedTurn({ omitted: 3 });
    fs.rmSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/agents/writer"), { recursive: true });
    assert.equal(await queueCompactionAfter("acme", "desk", kept), null, "the agent is gone");
    assert.equal(compactions().length, 0);
  });
});

test("only top-level steps count: a run that delegated to helpers is still an agent run", async () => {
  await withData(async () => {
    earlierTurns(25);
    const turn = await finishedTurn({ omitted: 3 });
    turn.steps.push({ ...turn.steps[0]!, agent: "helper", subagentOf: "writer", history: undefined });
    writeRun("acme", "desk", turn);
    assert.ok(await queueCompactionAfter("acme", "desk", turn));
    // two top-level steps are not an agent run
    const two = await finishedTurn({ omitted: 3 });
    two.steps.push({ ...two.steps[0]!, history: undefined });
    assert.equal(await queueCompactionAfter("acme", "desk", two), null);
  });
});

test("no omitted turns, a compaction run, a test run, an outside caller's conversation or a stopped run queue none", async () => {
  await withData(async () => {
    assert.equal(await queueCompactionAfter("acme", "desk", await finishedTurn({ omitted: 0 })), null);
    assert.equal(await queueCompactionAfter("acme", "desk", await finishedTurn({ omitted: 5, compaction: true })), null, "a compaction never queues one");
    assert.equal(await queueCompactionAfter("acme", "desk", await finishedTurn({ omitted: 5, test: true })), null);
    assert.equal(await queueCompactionAfter("acme", "desk", await finishedTurn({ omitted: 5, a2a: true })), null);
    earlierTurns(25);
    const stopped = await finishedTurn({ omitted: 5 });
    stopped.stopRequested = true;
    assert.equal(await queueCompactionAfter("acme", "desk", stopped), null);
    assert.equal(compactions().filter((s) => s.test !== true && !s.context?.a2a).length, 1, "the one is the compaction-flagged fixture itself; none was queued");
  });
});

test("a compaction re-run with an edited instruction is an ordinary turn; without one it stays a compaction", async () => {
  await withData(async () => {
    const cmp = await finishedTurn({ omitted: 0, compaction: true });
    const same = await rerunFrom("acme", "desk", cmp.id, { step: 1 });
    assert.equal(readRun("acme", "desk", same.id)!.context?.compaction, true);
    const edited = await rerunFrom("acme", "desk", cmp.id, { step: 1 }, null, { instruction: "just say hi" });
    const rec = readRun("acme", "desk", edited.id)!;
    assert.equal(rec.context?.compaction, undefined);
    assert.equal(rec.context?.id, "chat");
    assert.equal(rec.steps[0]!.instruction, "just say hi");
    assert.ok(!(rec.tags ?? []).includes("compaction"), "the compaction tag goes with the flag");
    assert.ok((readRun("acme", "desk", same.id)!.tags ?? []).includes("compaction"), "unedited, it stays a compaction, tag included");
  });
});

test("a records adapter without checkpoint support (no conversationWindow) never auto-queues; with it, the same trigger does", async () => {
  const { registerPlatform, resetPlatform } = await import("../../foldrun-core/src/platform.ts");
  const { fakeRecords } = await import("../../foldrun-core/tests/fake-records.ts");
  await withData(async () => {
    const rec = fakeRecords();
    const { conversationWindow, ...bare } = rec;
    assert.ok(conversationWindow);
    try {
      // the file backend: no checkpoints, so never
      resetPlatform();
      earlierTurns(25);
      const filesTurn = await finishedTurn({ omitted: 4 });
      assert.equal(await queueCompactionAfter("acme", "desk", filesTurn), null, "the file backend: never");
      assert.equal(compactions().length, 0);
      registerPlatform({ records: bare as never });
      earlierTurns(25);
      const turn = await finishedTurn({ omitted: 4 });
      assert.equal(await queueCompactionAfter("acme", "desk", turn), null, "no conversationWindow: never");
      assert.equal(compactions().length, 0);
      registerPlatform({ records: rec });
      assert.ok(await queueCompactionAfter("acme", "desk", readRun("acme", "desk", turn.id)!), "with it: queued");
    } finally {
      resetPlatform();
    }
  }, true);
});
