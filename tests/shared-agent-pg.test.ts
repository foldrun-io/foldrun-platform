// The project's shared coding agent on Postgres (shared-agent.ts, FOL-550):
// one turn at a time, a retry of the same start answers the same turn, a
// turn's end is counted once however many finish it, the code moves only
// for a completed turn that changed something by a starter who is still an
// editor, a stale publish is refused, and the agent goes with its project.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("pg shared agent (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `sa-${Date.now().toString(36)}`;
  const SHA = (n: number) => n.toString(16).padStart(64, "0");
  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });
  const sa = () => import("../src/shared-agent.ts");

  /** A finisher over runs held in a map, with editors in a set. */
  const finisher = (runs: Map<string, { status: string; answer: string | null; stopped?: boolean }>, editors: Set<string>, stopped: string[] = []) => ({
    run: (id: string) => {
      const r = runs.get(id);
      return r ? { status: r.status, answer: r.answer, stopped: r.stopped === true } : null;
    },
    stillEditor: async (a: string) => editors.has(a),
    stop: async (id: string) => {
      stopped.push(id);
    },
  });

  test("two starts at once: one turn holds the agent, the other is told who; a retry answers the same turn", async () => {
    const { reserveSharedTurn, SharedAgentBusy, readSharedAgent } = await sa();
    const W = "busy";
    const results = await Promise.allSettled([
      reserveSharedTurn(T, W, { author: "ana", prompt: "add a test", runId: "run-a", request: "req-a" }),
      reserveSharedTurn(T, W, { author: "ben", prompt: "fix the bug", runId: "run-b", request: "req-b" }),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.ok(lost[0]!.reason instanceof SharedAgentBusy);
    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof reserveSharedTurn>>>).value;
    assert.equal((lost[0]!.reason as InstanceType<typeof SharedAgentBusy>).busy.author, winner.turn.author);
    // The winner's retry, same request id: the same turn, no second one.
    const again = await reserveSharedTurn(T, W, { author: winner.turn.author, prompt: winner.turn.prompt!, runId: "run-z", request: winner.turn.author === "ana" ? "req-a" : "req-b" });
    assert.equal(again.replay, true);
    assert.equal(again.turn.id, winner.turn.id);
    const state = await readSharedAgent(T, W);
    assert.equal(state.turns.length, 1);
    assert.equal(state.busy?.runId, winner.turn.runId);
  });

  test("a completed turn that changed the code makes the next revision, once, however many finish it", async () => {
    const { reserveSharedTurn, recordSharedAfter, finishSharedTurns, readSharedAgent } = await sa();
    const W = "advance";
    const runs = new Map<string, { status: string; answer: string | null }>();
    const editors = new Set(["ana", "ben"]);
    const t = await reserveSharedTurn(T, W, { author: "ana", prompt: "write hello.txt", runId: "run-1" });
    assert.equal(t.revision, 0);
    // Still running: nothing moves.
    runs.set("run-1", { status: "running", answer: null });
    await finishSharedTurns(T, W, finisher(runs, editors));
    assert.equal((await readSharedAgent(T, W)).busy?.runId, "run-1");
    await recordSharedAfter(T, W, "run-1", { snapshot: SHA(1) });
    runs.set("run-1", { status: "completed", answer: "wrote hello.txt" });
    // Three finishers at once (a worker restart, two readers): one revision.
    await Promise.all([1, 2, 3].map(() => finishSharedTurns(T, W, finisher(runs, editors))));
    const s = await readSharedAgent(T, W);
    assert.equal(s.revision, 1);
    assert.equal(s.snapshot, SHA(1));
    assert.equal(s.busy, null);
    assert.equal(s.turns[0]!.status, "done");
    assert.equal(s.turns[0]!.revision, 1);
    assert.equal(s.turns[0]!.answer, "wrote hello.txt");
    // Ben's turn starts from revision 1, Ana's code, with her laptop closed.
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "extend it", runId: "run-2" });
    assert.equal(b.revision, 1);
    assert.equal(b.snapshot, SHA(1));
  });

  test("the code does not move for a failed turn, a turn that changed nothing, or a starter who lost the role", async () => {
    const { reserveSharedTurn, recordSharedAfter, finishSharedTurns, readSharedAgent } = await sa();
    const W = "nomove";
    const runs = new Map<string, { status: string; answer: string | null; stopped?: boolean }>();
    const editors = new Set(["ana"]);
    const stopped: string[] = [];
    // Failed.
    await reserveSharedTurn(T, W, { author: "ana", prompt: "p1", runId: "f-1" });
    await recordSharedAfter(T, W, "f-1", { snapshot: SHA(2) });
    runs.set("f-1", { status: "failed", answer: null, stopped: true });
    await finishSharedTurns(T, W, finisher(runs, editors));
    let s = await readSharedAgent(T, W);
    assert.equal(s.revision, 0);
    assert.equal(s.turns.at(-1)!.status, "stopped");
    // Changed nothing (the tree it left is the code it started from: none yet, so the same as an unchanged one).
    await reserveSharedTurn(T, W, { author: "ana", prompt: "p2", runId: "f-2" });
    runs.set("f-2", { status: "completed", answer: "nothing to do" });
    await finishSharedTurns(T, W, finisher(runs, editors));
    s = await readSharedAgent(T, W);
    assert.equal(s.revision, 0);
    assert.match(s.turns.at(-1)!.note ?? "", /could not be kept|changed no code/);
    // The starter is downgraded mid-run: the turn is stopped, and its code does not become a revision.
    await reserveSharedTurn(T, W, { author: "ana", prompt: "p3", runId: "f-3" });
    runs.set("f-3", { status: "running", answer: null });
    editors.delete("ana");
    await finishSharedTurns(T, W, finisher(runs, editors, stopped));
    assert.deepEqual(stopped, ["f-3"]);
    await recordSharedAfter(T, W, "f-3", { snapshot: SHA(3) });
    runs.set("f-3", { status: "completed", answer: "done anyway" });
    await finishSharedTurns(T, W, finisher(runs, editors, stopped));
    s = await readSharedAgent(T, W);
    assert.equal(s.revision, 0);
    assert.match(s.turns.at(-1)!.note ?? "", /no longer an editor/);
  });

  test("a revision published from a person's copy: only on the revision it started from, never while a turn runs", async () => {
    const { reserveSharedTurn, publishSharedRevision, recordSharedAfter, finishSharedTurns, SharedRevisionStale, SharedAgentBusy, readSharedAgent } = await sa();
    const W = "publish";
    const first = await publishSharedRevision(T, W, { author: "ana", snapshot: SHA(10), base: 0, note: "the start" });
    assert.equal(first.revision, 1);
    // The same code again: nothing new.
    assert.equal((await publishSharedRevision(T, W, { author: "ana", snapshot: SHA(10), base: 1 })).turn, null);
    // Ben pulled revision 1 and works locally; a cloud turn makes revision 2 meanwhile.
    const runs = new Map<string, { status: string; answer: string | null }>();
    await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: "p-1" });
    await assert.rejects(publishSharedRevision(T, W, { author: "ben", snapshot: SHA(11), base: 1 }), SharedAgentBusy);
    await recordSharedAfter(T, W, "p-1", { snapshot: SHA(12) });
    runs.set("p-1", { status: "completed", answer: "ok" });
    await finishSharedTurns(T, W, finisher(runs, new Set(["ana"])));
    assert.equal((await readSharedAgent(T, W)).revision, 2);
    // Ben's result based on revision 1 is refused; on 2 it goes in.
    await assert.rejects(publishSharedRevision(T, W, { author: "ben", snapshot: SHA(11), base: 1 }), (e: unknown) => e instanceof SharedRevisionStale && e.current === 2);
    assert.equal((await publishSharedRevision(T, W, { author: "ben", snapshot: SHA(11), base: 2 })).revision, 3);
  });

  test("a tree the worker records between the finish's first read and its lock still moves the code (review)", async () => {
    const { reserveSharedTurn, recordSharedAfter, finishSharedTurns, readSharedAgent } = await sa();
    const W = "race";
    await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: "r-1" });
    // The run is read as completed only after the first read; the worker records its tree in that gap.
    const f = {
      run: () => {
        void recordSharedAfter(T, W, "r-1", { snapshot: SHA(30) });
        return { status: "completed", answer: "ok", stopped: false };
      },
      stillEditor: async () => {
        await new Promise((r) => setTimeout(r, 50));
        return true;
      },
      stop: async () => {},
    };
    await finishSharedTurns(T, W, f);
    const s = await readSharedAgent(T, W);
    assert.equal(s.revision, 1);
    assert.equal(s.snapshot, SHA(30));
  });

  test("a turn whose run was never made is let go after a while, not at once", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, SHARED_ORPHAN_MS } = await sa();
    const W = "orphan";
    await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: "o-1" });
    const none = finisher(new Map(), new Set(["ana"]));
    await finishSharedTurns(T, W, none);
    assert.equal((await readSharedAgent(T, W)).busy?.runId, "o-1");
    await finishSharedTurns(T, W, none, Date.now() + SHARED_ORPHAN_MS + 1000);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy, null);
    assert.equal(s.turns[0]!.status, "failed");
  });

  test("the agent moves with a renamed project and goes with a deleted one; a new project of the name starts empty", async () => {
    const { publishSharedRevision, readSharedAgent } = await sa();
    const { renameWorkspaceSessionMessages, deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    const { db } = await import("../src/db.ts");
    const q = (sql: string, v: unknown[]) => db()!.query(sql, v);
    // The snapshot holding the code, as saveSnapshot records it (held for years once it is the shared code).
    await q(`INSERT INTO snapshots (tenant, workspace, sha256, files, bytes, compressed_bytes, expires_at) VALUES ($1, 'old', $2, 1, 10, 10, now() + interval '3650 days')`, [T, SHA(20)]);
    await publishSharedRevision(T, "old", { author: "ana", snapshot: SHA(20), base: 0 });
    await renameWorkspaceSessionMessages(T, "old", "new");
    const where = await q(`SELECT workspace, expires_at > now() + interval '3000 days' AS held FROM snapshots WHERE tenant=$1 AND sha256=$2`, [T, SHA(20)]);
    assert.deepEqual(where.rows, [{ workspace: "new", held: true }], "the code's snapshot moved with the project, still held");
    assert.equal((await readSharedAgent(T, "old")).revision, 0);
    const moved = await readSharedAgent(T, "new");
    assert.equal(moved.revision, 1);
    assert.equal(moved.turns.length, 1);
    await deleteWorkspaceSessionMessages(T, "new");
    const after = await q(`SELECT expires_at <= now() AS ended FROM snapshots WHERE tenant=$1 AND sha256=$2`, [T, SHA(20)]);
    assert.deepEqual(after.rows, [{ ended: true }], "a deleted project's code is no longer held");
    const gone = await readSharedAgent(T, "new");
    assert.equal(gone.revision, 0);
    assert.equal(gone.turns.length, 0);
  });
}
