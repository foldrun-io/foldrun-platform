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
  /** A folder this project was sent: a publish names only one that is there. */
  const sent = async (workspace: string, ...ids: string[]) => {
    for (const id of ids)
      await (await import("../src/db.ts")).db()!.query(`INSERT INTO snapshots (tenant, workspace, sha256, files, bytes, compressed_bytes, expires_at) VALUES ($1,$2,$3,1,1,1,now()+interval '7 days') ON CONFLICT DO NOTHING`, [T, workspace, id]);
  };
  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
    // A shared turn's run is written in the database with its job (FOL-690, Codex r2): the records are there.
    const { registerPlatform } = await import("../../foldrun-core/src/platform.ts");
    const { pgRecords } = await import("../src/records-pg.ts");
    registerPlatform({ records: pgRecords({ routed: false }) });
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    const { db } = await import("../src/db.ts");
    for (const t of [T, `${T}k`]) {
      await db()?.query(`DELETE FROM users WHERE tenant=$1`, [t]);
      await db()?.query(`DELETE FROM queue WHERE tenant=$1`, [t]);
      await db()?.query(`DELETE FROM run_records WHERE tenant=$1`, [t]);
      await db()?.query(`DELETE FROM shared_turns WHERE tenant=$1`, [t]);
      await db()?.query(`DELETE FROM shared_agents WHERE tenant=$1`, [t]);
    }
    const { setSharedStartFaultForTests } = await import("../src/queue.ts");
    setSharedStartFaultForTests(null);
    await db()?.end();
  });
  const sa = () => import("../src/shared-agent.ts");

  type Start = import("../src/shared-agent.ts").SharedStart;
  /** A finisher over runs held in a map, with editors in a set; waiting turns "start" into `started` (no real run). */
  const finisher = (
    runs: Map<string, { status: string; answer: string | null; stopped?: boolean }>,
    editors: Set<string>,
    stopped: string[] = [],
    started: Start[] = [],
    start?: (s: Start) => Promise<{ ok: true } | { ok: false; code: "not_started"; message: string }>,
  ) => ({
    run: (id: string) => {
      const r = runs.get(id);
      return r ? { status: r.status, answer: r.answer, stopped: r.stopped === true } : null;
    },
    stillEditor: async (a: string) => editors.has(a),
    stop: async (id: string) => {
      stopped.push(id);
    },
    name: async (a: string) => `${a}@example.com`,
    start: async (s: Start) => {
      started.push(s);
      if (start) return start(s);
      runs.set(s.runId, { status: "running", answer: null });
      return { ok: true as const };
    },
  });

  /** People of T in the platform's store (the fence reads them in its own transaction): an owner, then editors. */
  const people = async (...ids: string[]) => {
    const { db } = await import("../src/db.ts");
    const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
    await db()!.query(`INSERT INTO users (id, email, tenant, salt, hash, created_at, owner) VALUES ($1, $2, $3, 'x', 'x', $4, true) ON CONFLICT (id) DO NOTHING`, [`own-${T}`, `own@${T}.test`, T, at(0)]);
    for (const [i, id] of ids.entries()) {
      await db()!.query(`INSERT INTO users (id, email, tenant, salt, hash, created_at, role) VALUES ($1, $2, $3, 'x', 'x', $4, 'editor') ON CONFLICT (id) DO UPDATE SET role='editor', tenant=EXCLUDED.tenant, email=EXCLUDED.email, created_at=EXCLUDED.created_at`, [id, `${id}@example.com`, T, at(i + 1)]);
    }
  };
  /** A project folder with the coder agent, as a shared turn needs. */
  const coderProject = async (W: string) => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
    const { SHARED_AGENT_NAME } = await sa();
    fs.mkdirSync(path.join(workspaceDir(T, W), "agents", SHARED_AGENT_NAME), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir(T, W), "agents", SHARED_AGENT_NAME, "agent.md"), "---\nname: coder\n---\nYou code.\n");
  };
  const jobOf = async (runId: string) => {
    const { db } = await import("../src/db.ts");
    return (await db()!.query(`SELECT run_id FROM queue WHERE run_id=$1`, [runId])).rows.length > 0;
  };
  /** A shared run's record, queued, as a start writes it (no job). */
  const queuedRecord = async (W: string, runId: string) => {
    const { writeRun } = await import("../../foldrun-core/src/store.ts");
    writeRun(T, W, {
      id: runId, flow: "adhoc:coder", status: "queued", startedAt: new Date().toISOString(), finishedAt: null, context: { id: "shared", key: "k", shared: true },
      steps: [{ agent: "coder", instruction: "x", group: 1, optional: false, status: "pending", events: [], result: null, costUsd: null }],
    } as never);
  };
  /** Holds the project's agent row locked on its own connection until `release` (as a finisher mid-write would). */
  const holdAgentRow = async (W: string) => {
    const { db } = await import("../src/db.ts");
    const c = await db()!.connect();
    await c.query("BEGIN");
    await c.query(`SELECT 1 FROM shared_agents WHERE tenant=$1 AND workspace=$2 FOR UPDATE`, [T, W]);
    return {
      c,
      release: async () => {
        await c.query("COMMIT");
        c.release();
      },
    };
  };
  /** Until some statement waits on a row lock taken FOR UPDATE OF a (the fence). */
  const fenceWaits = async () => {
    const { db } = await import("../src/db.ts");
    for (let i = 0; i < 200; i++) {
      const r = await db()!.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE OF a%'`);
      if (r.rows[0].n > 0) return;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error("the start never reached the fence");
  };

  test("two starts at once: one turn holds the agent, the other waits; a retry answers the same turn, waiting or started", async () => {
    const { reserveSharedTurn, readSharedAgent, finishSharedTurns } = await sa();
    const W = "busy";
    const results = await Promise.all([
      reserveSharedTurn(T, W, { author: "ana", prompt: "add a test", runId: "run-a", request: "req-a" }),
      reserveSharedTurn(T, W, { author: "ben", prompt: "fix the bug", runId: "run-b", request: "req-b" }),
    ]);
    const running = results.filter((r) => !r.queued);
    const waiting = results.filter((r) => r.queued);
    assert.equal(running.length, 1);
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0]!.position, 1);
    assert.equal(waiting[0]!.turn.status, "waiting");
    assert.equal(waiting[0]!.turn.runId, null);
    const winner = running[0]!;
    const req = (t: { author: string }) => (t.author === "ana" ? "req-a" : "req-b");
    // The winner's retry, same request id: the same turn, no second one.
    const again = await reserveSharedTurn(T, W, { author: winner.turn.author, prompt: winner.turn.prompt!, runId: "run-z", request: req(winner.turn) });
    assert.equal(again.replay, true);
    assert.equal(again.queued, false);
    assert.equal(again.turn.id, winner.turn.id);
    // The waiting one's retry: the same waiting turn, still waiting.
    const w = waiting[0]!.turn;
    const wAgain = await reserveSharedTurn(T, W, { author: w.author, prompt: w.prompt!, runId: "run-y", request: req(w) });
    assert.deepEqual([wAgain.replay, wAgain.queued, wAgain.position, wAgain.turn.id], [true, true, 1, w.id]);
    let state = await readSharedAgent(T, W);
    assert.equal(state.turns.length, 2);
    assert.equal(state.busy?.runId, winner.turn.runId);
    assert.deepEqual(state.waiting.map((t) => t.id), [w.id]);
    // The winner ends; the waiting turn starts. Its retry now answers it running.
    const runs = new Map([[winner.turn.runId!, { status: "completed", answer: "ok" }]]);
    await finishSharedTurns(T, W, finisher(runs, new Set(["ana", "ben"])));
    const after = await reserveSharedTurn(T, W, { author: w.author, prompt: w.prompt!, runId: "run-x", request: req(w) });
    assert.deepEqual([after.replay, after.queued, after.turn.status], [true, false, "running"]);
    state = await readSharedAgent(T, W);
    assert.equal(state.waiting.length, 0);
    assert.equal(state.busy?.turn, w.id);
  });

  test("a finished turn starts the oldest waiting one exactly once, on the code as it is then, however many finish at once", async () => {
    const { reserveSharedTurn, recordSharedAfter, finishSharedTurns, readSharedAgent } = await sa();
    const W = "queue-once";
    const runs = new Map<string, { status: string; answer: string | null }>();
    const editors = new Set(["ana", "ben", "cy"]);
    await reserveSharedTurn(T, W, { author: "ana", prompt: "first", runId: "q-1" });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "second", runId: "unused-b" });
    const c = await reserveSharedTurn(T, W, { author: "cy", prompt: "third", runId: "unused-c" });
    assert.deepEqual([b.queued, b.position, c.queued, c.position], [true, 1, true, 2]);
    // Still running: nothing starts.
    runs.set("q-1", { status: "running", answer: null });
    const started: Start[] = [];
    await finishSharedTurns(T, W, finisher(runs, editors, [], started));
    assert.equal(started.length, 0);
    await recordSharedAfter(T, W, "q-1", { snapshot: SHA(40) });
    runs.set("q-1", { status: "completed", answer: "done" });
    // Four finishers at once (a worker, the stream, two reads): Ben's turn starts once, Cy's still waits.
    await Promise.all([1, 2, 3, 4].map(() => finishSharedTurns(T, W, finisher(runs, editors, [], started))));
    assert.equal(started.length, 1, "one run made");
    assert.equal(started[0]!.turn, b.turn.id);
    assert.equal(started[0]!.author, "ben");
    assert.equal(started[0]!.authorName, "ben@example.com");
    assert.equal(started[0]!.prompt, "second");
    assert.equal(started[0]!.snapshot, SHA(40), "on the code Ana's turn left");
    assert.equal(started[0]!.revision, 1);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.turn, b.turn.id);
    assert.equal(s.busy?.runId, started[0]!.runId);
    const ben = s.turns.find((t) => t.id === b.turn.id)!;
    assert.deepEqual([ben.status, ben.runId, ben.baseRevision], ["running", started[0]!.runId, 1]);
    assert.deepEqual(s.waiting.map((t) => t.id), [c.turn.id]);
  });

  test("waiting turns are capped: 10 in a project, 3 of one person", async () => {
    const { reserveSharedTurn, SharedQueueFull, SHARED_WAITING_MAX, SHARED_WAITING_PER_PERSON } = await sa();
    const W = "caps";
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "c-0" });
    // Its run made: a turn past admission no longer counts against the caps (one being admitted does, Codex r3).
    await queuedRecord(W, "c-0");
    for (let i = 0; i < SHARED_WAITING_PER_PERSON; i++) assert.equal((await reserveSharedTurn(T, W, { author: "ben", prompt: `b${i}`, runId: `x${i}` })).queued, true);
    await assert.rejects(reserveSharedTurn(T, W, { author: "ben", prompt: "one too many", runId: "x9" }), (e: unknown) => e instanceof SharedQueueFull && e.scope === "person" && e.limit === 3);
    const people = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
    for (const p of people) await reserveSharedTurn(T, W, { author: p, prompt: "wait", runId: `y-${p}` });
    await assert.rejects(reserveSharedTurn(T, W, { author: "zed", prompt: "eleventh", runId: "z" }), (e: unknown) => e instanceof SharedQueueFull && e.scope === "project" && e.limit === SHARED_WAITING_MAX);
  });

  test("a waiting turn is taken back by its sender or an admin, never by another editor; nothing else is", async () => {
    const { reserveSharedTurn, cancelWaitingTurn, readSharedAgent, SharedTurnNotYours, SharedTurnNotWaiting } = await sa();
    const W = "cancel";
    const run = await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "k-0" });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    const c = await reserveSharedTurn(T, W, { author: "cy", prompt: "cy's", runId: "_" });
    await assert.rejects(cancelWaitingTurn(T, W, b.turn.id, { author: "cy", admin: false }), SharedTurnNotYours);
    const mine = await cancelWaitingTurn(T, W, b.turn.id, { author: "ben", admin: false });
    assert.equal(mine.status, "stopped");
    await assert.rejects(cancelWaitingTurn(T, W, b.turn.id, { author: "ben", admin: false }), (e: unknown) => e instanceof SharedTurnNotWaiting && e.status === "stopped");
    await assert.rejects(cancelWaitingTurn(T, W, run.turn.id, { author: "ana", admin: true }), (e: unknown) => e instanceof SharedTurnNotWaiting && e.status === "running");
    await assert.rejects(cancelWaitingTurn(T, W, "st-nope", { author: "ana", admin: true }), (e: unknown) => e instanceof SharedTurnNotWaiting && e.status === null);
    assert.equal((await cancelWaitingTurn(T, W, c.turn.id, { author: "ana", admin: true })).status, "stopped");
    const s = await readSharedAgent(T, W);
    assert.equal(s.waiting.length, 0);
    assert.equal(s.busy?.turn, run.turn.id);
  });

  test("a waiting turn whose sender lost the role ends failed with a note, and the next one starts instead", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent } = await sa();
    const W = "demoted";
    const runs = new Map<string, { status: string; answer: string | null }>();
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "d-0" });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    const c = await reserveSharedTurn(T, W, { author: "cy", prompt: "cy's", runId: "_" });
    runs.set("d-0", { status: "completed", answer: "ok" });
    const started: Start[] = [];
    await finishSharedTurns(T, W, finisher(runs, new Set(["ana", "cy"]), [], started));
    assert.deepEqual(started.map((s) => s.turn), [c.turn.id]);
    const s = await readSharedAgent(T, W);
    const ben = s.turns.find((t) => t.id === b.turn.id)!;
    assert.equal(ben.status, "failed");
    assert.equal(ben.runId, null, "no run, so nothing was charged");
    assert.match(ben.note ?? "", /no longer an editor/);
    assert.equal(s.busy?.turn, c.turn.id);
  });

  test("a waiting turn whose run cannot be made fails, the agent is let go, and the next is tried", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, releaseSharedTurn } = await sa();
    const W = "startfail";
    const runs = new Map<string, { status: string; answer: string | null }>();
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "s-0" });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    const c = await reserveSharedTurn(T, W, { author: "cy", prompt: "cy's", runId: "_" });
    runs.set("s-0", { status: "completed", answer: "ok" });
    const started: Start[] = [];
    // Ben's start fails as startSharedRun fails one: the turn released (failed), so the loop goes on to Cy's.
    const f = finisher(runs, new Set(["ana", "ben", "cy"]), [], started, async (s) => {
      if (s.author === "ben") {
        await releaseSharedTurn(T, W, s.turn, s.runId, "the wallet is empty");
        return { ok: false, code: "not_started", message: "the wallet is empty" };
      }
      runs.set(s.runId, { status: "running", answer: null });
      return { ok: true };
    });
    await finishSharedTurns(T, W, f);
    assert.deepEqual(started.map((s) => s.turn), [b.turn.id, c.turn.id]);
    const s = await readSharedAgent(T, W);
    assert.equal(s.turns.find((t) => t.id === b.turn.id)!.status, "failed");
    assert.equal(s.busy?.turn, c.turn.id);
  });

  test("a publish is refused while turns wait, even with none running", async () => {
    const { reserveSharedTurn, publishSharedRevision, cancelWaitingTurn, releaseSharedTurn, SharedAgentBusy } = await sa();
    const W = "pub-wait";
    const run = await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "pw-0" });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    // Free the agent without starting the next (a released start), so only the waiting turn is left.
    await releaseSharedTurn(T, W, run.turn.id, "pw-0", "test");
    await assert.rejects(publishSharedRevision(T, W, { author: "cy", snapshot: SHA(50), base: 0 }), (e: unknown) => e instanceof SharedAgentBusy && e.waiting === 1 && e.busy.runId === "");
    await cancelWaitingTurn(T, W, b.turn.id, { author: "ben", admin: false });
    await sent(W, SHA(50));
    assert.equal((await publishSharedRevision(T, W, { author: "cy", snapshot: SHA(50), base: 0 })).revision, 1);
  });

  test("every write tells the project's watchers (pg_notify at commit), and only that project's", async () => {
    const { reserveSharedTurn } = await sa();
    const { watchShared, sharedNotifyLive } = await import("../src/shared-notify.ts");
    const W = "notify";
    let woken = 0;
    let other = 0;
    const stop = watchShared(T, W, () => woken++);
    const stop2 = watchShared(T, "elsewhere", () => other++);
    for (let i = 0; i < 100 && !sharedNotifyLive(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(sharedNotifyLive(), true);
    woken = 0;
    other = 0;
    await reserveSharedTurn(T, W, { author: "ana", prompt: "hi", runId: "n-0" });
    for (let i = 0; i < 100 && woken === 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(woken >= 1, "the watcher was woken");
    assert.equal(other, 0);
    stop();
    stop2();
    const { stopListening } = await import("../src/pg-listen.ts");
    await stopListening();
  });

  test("waiting turns go with a deleted project, and none starts in it afterwards", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent } = await sa();
    const { deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    const { db } = await import("../src/db.ts");
    const W = "del-wait";
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "dw-0" });
    await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    await deleteWorkspaceSessionMessages(T, W);
    const left = await db()!.query(`SELECT count(*)::int AS n FROM shared_turns WHERE tenant=$1 AND workspace=$2`, [T, W]);
    assert.equal(left.rows[0].n, 0);
    const started: Start[] = [];
    await finishSharedTurns(T, W, finisher(new Map([["dw-0", { status: "completed", answer: "ok" }]]), new Set(["ana", "ben"]), [], started));
    assert.equal(started.length, 0);
    const s = await readSharedAgent(T, W);
    assert.deepEqual([s.busy, s.waiting.length, s.turns.length], [null, 0, 0]);
  });

  test("a turn from the queue gets its run from startSharedRun, as a direct one: the sender named and paying, the shared conversation, the code as it is", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, SHARED_AGENT_NAME } = await sa();
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { workspaceDir, readRun } = await import("../../foldrun-core/src/store.ts");
    const W = "real-start";
    await people("ana", "ben-id");
    fs.mkdirSync(path.join(workspaceDir(T, W), "agents", SHARED_AGENT_NAME), { recursive: true });
    fs.writeFileSync(path.join(workspaceDir(T, W), "agents", SHARED_AGENT_NAME, "agent.md"), "---\nname: coder\n---\nYou code.\n");
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "rs-0" });
    const b = await reserveSharedTurn(T, W, { author: "ben-id", prompt: "add a README", runId: "_" });
    const f = { ...finisher(new Map([["rs-0", { status: "completed", answer: "ok" }]]), new Set(["ana", "ben-id"])), start: undefined };
    await finishSharedTurns(T, W, f);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.turn, b.turn.id);
    const run = readRun(T, W, s.busy!.runId)!;
    assert.ok(run, "the run was made under the id the turn holds");
    assert.equal(run.context?.shared, true);
    assert.equal(run.payer, "ben-id");
    assert.equal(run.startedBy, "ben-id@example.com");
    assert.match(run.steps[0]!.instruction ?? "", /sent by ben-id@example\.com/);
    assert.match(run.steps[0]!.instruction ?? "", /add a README$/);
    assert.ok(run.snapshot, "it runs on a snapshot (an empty one before any code)");
  });

  test("a queued turn in a project whose coder agent is gone fails with a note, never a run", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent } = await sa();
    const W = "no-coder";
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: "nc-0" });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "p", runId: "_" });
    await finishSharedTurns(T, W, { ...finisher(new Map([["nc-0", { status: "completed", answer: "ok" }]]), new Set(["ana", "ben"])), start: undefined });
    const s = await readSharedAgent(T, W);
    const t = s.turns.find((x) => x.id === b.turn.id)!;
    assert.equal(t.status, "failed");
    assert.match(t.note ?? "", /no coder agent/);
    assert.equal(s.busy, null);
  });

  test("a start whose claim moved while it waited on the agent row writes nothing: no record, no job; the new holder untouched (Codex r1, r2)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent } = await sa();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const W = "fence-claim";
    await people("ana", "ben");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `fc-a-${T}` });
    const held = await holdAgentRow(W);
    const going = startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "p", snapshot: null, revision: 0 });
    await fenceWaits();
    // Meanwhile (as an orphan let go and another start): the turn failed, the agent held by another run.
    await held.c.query(`UPDATE shared_turns SET status='failed', ended_at=now() WHERE id=$1`, [a.turn.id]);
    await held.c.query(`UPDATE shared_agents SET busy_run='other-run', busy_turn='st-other' WHERE tenant=$1 AND workspace=$2`, [T, W]);
    await held.release();
    const out = await going;
    assert.equal(out.ok, false);
    assert.equal(await jobOf(a.turn.runId!), false, "no queue job");
    assert.equal(readRun(T, W, a.turn.runId!), null, "no record: it is written in the transaction the claim check refused");
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.runId, "other-run", "the new holder is untouched");
  });

  test("a sender demoted while the start waited on the agent row: no job, the turn failed with a note, the agent free (Codex r1)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent } = await sa();
    const { db } = await import("../src/db.ts");
    const W = "fence-demote";
    await people("ana", "dee");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "dee", prompt: "p", runId: `fd-a-${T}` });
    const held = await holdAgentRow(W);
    const going = startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "dee", authorName: "dee@example.com", prompt: "p", snapshot: null, revision: 0 });
    await fenceWaits();
    await db()!.query(`UPDATE users SET role='viewer' WHERE id='dee'`);
    await held.release();
    const out = await going;
    assert.equal(out.ok, false);
    assert.equal(await jobOf(a.turn.runId!), false, "no queue job, nothing to charge");
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy, null);
    const t = s.turns.find((x) => x.id === a.turn.id)!;
    assert.equal(t.status, "failed");
    assert.match(t.note ?? "", /no longer an editor/);
  });

  test("a starter paused past the orphan rule makes no job when it resumes; the turn started meanwhile keeps the agent (Codex r1)", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, startSharedRun, SHARED_ORPHAN_MS } = await sa();
    const W = "stale-starter";
    await people("ana", "ben", "cy");
    await coderProject(W);
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: `ss-0-${T}` });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    const c = await reserveSharedTurn(T, W, { author: "cy", prompt: "cy's", runId: "_" });
    const runs = new Map<string, { status: string; answer: string | null }>([[`ss-0-${T}`, { status: "completed", answer: "ok" }]]);
    let resume!: () => void;
    const gate = new Promise<void>((r) => (resume = r));
    let paused: Start | null = null;
    let staleOut: Awaited<ReturnType<typeof startSharedRun>> | null = null;
    // Finisher 1 claims Ben's turn, then stalls before making its run.
    const f1 = finisher(runs, new Set(["ana", "ben", "cy"]), [], [], async (s) => {
      paused = s;
      await gate;
      staleOut = await startSharedRun(T, W, s);
      return staleOut.ok ? { ok: true } : { ok: false, code: "not_started", message: staleOut.message };
    });
    const first = finishSharedTurns(T, W, f1);
    for (let i = 0; i < 200 && !paused; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(paused, "finisher 1 claimed Ben's turn");
    // Ten minutes on, finisher 2 lets the orphan go and starts Cy's.
    const started: Start[] = [];
    await finishSharedTurns(T, W, finisher(runs, new Set(["ana", "ben", "cy"]), [], started), Date.now() + SHARED_ORPHAN_MS + 1000);
    assert.deepEqual(started.map((x) => x.turn), [c.turn.id]);
    // Finisher 1 resumes: no job for Ben's stale run, and Cy keeps the agent.
    resume();
    await first;
    assert.equal(staleOut!.ok, false);
    assert.equal(await jobOf(paused!.runId), false);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.turn, c.turn.id);
    assert.equal(s.turns.find((t) => t.id === b.turn.id)!.status, "failed");
  });

  test("once the run's job is written, a failure after it does not fail the turn or free the agent (Codex r1)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent } = await sa();
    const { db } = await import("../src/db.ts");
    const W = "after-queued";
    await people("ana");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `aq-a-${T}` });
    // noteRunStarted (after the job) fails for this project.
    await db()!.query(`CREATE OR REPLACE FUNCTION fol690_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.workspace = 'after-queued' THEN RAISE EXCEPTION 'flow_state is down'; END IF; RETURN NEW; END $$`);
    await db()!.query(`DROP TRIGGER IF EXISTS fol690_refuse ON flow_state`);
    await db()!.query(`CREATE TRIGGER fol690_refuse BEFORE INSERT OR UPDATE ON flow_state FOR EACH ROW EXECUTE FUNCTION fol690_refuse()`);
    try {
      const out = await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "p", snapshot: null, revision: 0 });
      assert.equal(out.ok, true);
    } finally {
      await db()!.query(`DROP TRIGGER IF EXISTS fol690_refuse ON flow_state`);
      await db()!.query(`DROP FUNCTION IF EXISTS fol690_refuse()`);
    }
    assert.equal(await jobOf(a.turn.runId!), true);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.runId, a.turn.runId);
    assert.equal(s.turns.find((t) => t.id === a.turn.id)!.status, "running");
  });

  /** A gate a start's fault hook waits on at one point: `reached` resolves when the start is there, `open()` lets it on. */
  const pauseAt = async (point: string) => {
    const { setSharedStartFaultForTests } = await import("../src/queue.ts");
    let open!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const there = new Promise<void>((r) => (reached = r));
    setSharedStartFaultForTests(async (at) => {
      if (at !== point) return;
      reached();
      await gate;
    });
    return { reached: there, open: () => open(), done: () => setSharedStartFaultForTests(null) };
  };
  const recordOf = async (W: string, runId: string) => {
    const { db } = await import("../src/db.ts");
    return (await db()!.query(`SELECT 1 FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [T, W, runId])).rows.length > 0;
  };
  const holdOf = async (runId: string) => {
    const { db } = await import("../src/db.ts");
    return (await db()!.query(`SELECT count(*)::int AS n FROM reservations WHERE run_id=$1`, [runId])).rows[0].n as number;
  };

  test("a starter that dies at any point before COMMIT leaves nothing: no record, no job, no hold; recovery lines up nothing; the agent is freed only after the orphan time (Codex r2)", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, SHARED_ORPHAN_MS, SHARED_AGENT_NAME } = await sa();
    const { enqueueSharedRun, setSharedStartFaultForTests, recoverQueue } = await import("../src/queue.ts");
    const { sharedRunContext } = await import("../../foldrun-core/src/conversation.ts");
    const { saveSnapshot } = await import("../src/snapshots.ts");
    const { packSnapshot } = await import("../../foldrun-core/src/snapshot-archive.ts");
    for (const point of ["claim", "record", "hold", "pin", "job", "commit"]) {
      const W = `die-${point}`;
      await people("ana");
      await coderProject(W);
      const a = await reserveSharedTurn(T, W, { author: "ana", prompt: `p ${point}`, runId: `die-${point}-${T}` });
      const snapshot = (await saveSnapshot(T, W, packSnapshot([]).archive)).snapshotId;
      setSharedStartFaultForTests((at) => {
        if (at === point) throw new Error(`the starter died at ${point}`);
      });
      // The start as the starter runs it, without its catch: a process that died there runs no clean-up.
      const fence = (await import("../src/shared-agent.ts")).fenceForTests;
      const s = { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: `p ${point}`, snapshot, revision: 0 };
      await assert.rejects(
        () => enqueueSharedRun(T, W, { agent: SHARED_AGENT_NAME, instruction: "x", group: 1, optional: false }, `adhoc:${SHARED_AGENT_NAME}`, "ana@example.com", { id: s.runId, snapshot, conversation: { context: sharedRunContext(W), input: { text: s.prompt } }, payer: "ana", within: (t) => fence(t, T, W, s) }),
        new RegExp(`died at ${point}`),
      );
      setSharedStartFaultForTests(null);
      assert.equal(await recordOf(W, s.runId), false, `${point}: no record`);
      assert.equal(await jobOf(s.runId), false, `${point}: no job`);
      assert.equal(await holdOf(s.runId), 0, `${point}: nothing held for it`);
      const recovered = await recoverQueue();
      assert.ok(!recovered.requeued.includes(s.runId), `${point}: recovery lines nothing up`);
      const none = finisher(new Map(), new Set(["ana"]));
      await finishSharedTurns(T, W, none);
      assert.equal((await readSharedAgent(T, W)).busy?.runId, s.runId, `${point}: the claim stays before the orphan time`);
      await finishSharedTurns(T, W, none, Date.now() + SHARED_ORPHAN_MS + 1000);
      const after = await readSharedAgent(T, W);
      assert.equal(after.busy, null, `${point}: freed after it`);
      assert.equal(after.turns.find((t) => t.id === a.turn.id)!.status, "failed");
    }
  });

  test("a COMMIT whose answer is lost after the job exists: the turn stays running and keeps the agent, past the orphan time too (Codex r2)", async () => {
    const { reserveSharedTurn, startSharedRun, finishSharedTurns, readSharedAgent, SHARED_ORPHAN_MS } = await sa();
    const { setSharedStartFaultForTests } = await import("../src/queue.ts");
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const W = "ack-lost";
    await people("ana");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `al-${T}` });
    // Committed, and the answer never comes back (simulated: the throw right after the commit is read as a lost answer).
    setSharedStartFaultForTests((at) => {
      if (at === "acknowledged") throw new Error("Connection terminated unexpectedly");
    });
    try {
      const out = await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "p", snapshot: null, revision: 0 });
      assert.equal(out.ok, true, "an unknown outcome is not a failure");
    } finally {
      setSharedStartFaultForTests(null);
    }
    assert.equal(await jobOf(a.turn.runId!), true);
    assert.equal((await readSharedAgent(T, W)).busy?.runId, a.turn.runId);
    // A finisher past the orphan time, with the run still queued: the record exists, so the turn is running.
    const real = { run: (id: string) => { const r = readRun(T, W, id); return r ? { status: r.status, answer: null, stopped: false } : null; } };
    await finishSharedTurns(T, W, { ...finisher(new Map(), new Set(["ana"])), ...real }, Date.now() + SHARED_ORPHAN_MS + 1000);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.runId, a.turn.runId);
    assert.equal(s.turns.find((t) => t.id === a.turn.id)!.status, "running");
  });

  test("a finisher that read 'no run' before a start committed it does not free the agent: the orphan rule reads again under the row lock (Codex r2)", async () => {
    const { reserveSharedTurn, startSharedRun, finishSharedTurns, readSharedAgent, SHARED_ORPHAN_MS } = await sa();
    const { db } = await import("../src/db.ts");
    const W = "orphan-race";
    await people("ana");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `or-${T}` });
    await db()!.query(`UPDATE shared_agents SET busy_since = now() - interval '11 minutes' WHERE tenant=$1 AND workspace=$2`, [T, W]);
    // B stalls inside its transaction after the claim check, holding the agent row, its record written, not committed.
    const gate = await pauseAt("job");
    const b = startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "p", snapshot: null, revision: 0 });
    await gate.reached;
    // A reads "no run" (its finisher's look sees nothing) and waits on the row.
    const aDone = finishSharedTurns(T, W, finisher(new Map(), new Set(["ana"])), Date.now() + SHARED_ORPHAN_MS);
    await new Promise((r) => setTimeout(r, 300));
    gate.open();
    assert.equal((await b).ok, true);
    gate.done();
    await aDone;
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.runId, a.turn.runId, "B's turn keeps the agent");
    assert.equal(s.turns.find((t) => t.id === a.turn.id)!.status, "running");
    assert.equal(await jobOf(a.turn.runId!), true);
  });

  test("a demotion cannot commit inside the start: it waits for the start's commit, which then stands (Codex r2)", async () => {
    const { reserveSharedTurn, startSharedRun } = await sa();
    const { db } = await import("../src/db.ts");
    const { PEOPLE_LOCK } = await import("../src/users-db.ts");
    const W = "demote-inside";
    await people("ana", "dee");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "dee", prompt: "p", runId: `di-${T}` });
    // The start stalls after its role read (dee still an editor), before its commit.
    const gate = await pauseAt("record");
    const going = startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "dee", authorName: "dee@example.com", prompt: "p", snapshot: null, revision: 0 });
    await gate.reached;
    // A demotion, as users.ts makes one: under the people lock.
    let demoted = false;
    const demotion = (async () => {
      const c = await db()!.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT pg_advisory_xact_lock($1)`, [PEOPLE_LOCK]);
        await c.query(`UPDATE users SET role='viewer' WHERE id='dee'`);
        await c.query("COMMIT");
        demoted = true;
      } finally {
        c.release();
      }
    })();
    await new Promise((r) => setTimeout(r, 400));
    const waited = !demoted;
    gate.open();
    assert.ok(waited, "the demotion waits while the start that read the role is open");
    assert.equal((await going).ok, true, "the start read an editor and commits as one");
    gate.done();
    await demotion;
    assert.equal(demoted, true);
  });

  test("a start refused in a project deleted and made again under the name leaves the old prompt nowhere in the new project (Codex r2)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent } = await sa();
    const { deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    const { listRunSummaries, readRun } = await import("../../foldrun-core/src/store.ts");
    const W = "remade";
    await people("ana", "ben");
    await coderProject(W);
    const old = await reserveSharedTurn(T, W, { author: "ana", prompt: "the old project's secret plan", runId: `rm-old-${T}` });
    // The old starter stalls in its transaction before the claim check.
    const gate = await pauseAt("claim");
    const going = startSharedRun(T, W, { turn: old.turn.id, runId: old.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "the old project's secret plan", snapshot: null, revision: 0 });
    await gate.reached;
    // The project goes, and a new one of the name gets its own turn.
    await deleteWorkspaceSessionMessages(T, W);
    await coderProject(W);
    const fresh = await reserveSharedTurn(T, W, { author: "ben", prompt: "new work", runId: `rm-new-${T}` });
    gate.open();
    assert.equal((await going).ok, false);
    gate.done();
    assert.equal(readRun(T, W, old.turn.runId!), null, "no record of the old start");
    assert.ok(!JSON.stringify(listRunSummaries(T, W)).includes("secret plan"));
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.turn, fresh.turn.id, "the new project's turn is untouched");
  });

  test("Stop pressed while the starter is inside its transaction, before the claim check: the turn ends stopped, nothing is made or held (review r3)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent, stopSharedTurn } = await sa();
    const W = "stop-early";
    await people("ana");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `se-${T}` });
    const gate = await pauseAt("claim");
    const going = startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "p", snapshot: null, revision: 0 });
    await gate.reached;
    assert.equal(await stopSharedTurn(T, W, a.turn.runId!), "stopped");
    gate.open();
    assert.equal((await going).ok, false);
    gate.done();
    assert.equal(await recordOf(W, a.turn.runId!), false, "no record");
    assert.equal(await jobOf(a.turn.runId!), false, "no job");
    assert.equal(await holdOf(a.turn.runId!), 0, "nothing held, nothing charged");
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy, null);
    assert.equal(s.turns.find((t) => t.id === a.turn.id)!.status, "stopped");
  });

  test("Stop pressed while the start holds the agent row: it waits for the commit, then finds the run and stops that (review r3)", async () => {
    const { reserveSharedTurn, startSharedRun, stopSharedTurn } = await sa();
    const W = "stop-late";
    await people("ana");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `sl-${T}` });
    const gate = await pauseAt("job");
    const going = startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "p", snapshot: null, revision: 0 });
    await gate.reached;
    const stopping = stopSharedTurn(T, W, a.turn.runId!);
    await new Promise((r) => setTimeout(r, 300));
    gate.open();
    assert.equal((await going).ok, true);
    gate.done();
    assert.equal(await stopping, "run", "the run committed: it is stopped through the queue, not left running unseen");
  });

  test("a shared run left queued with no job past the orphan time is failed under the lock, its hold let go, and the next turn starts (review r3)", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, SHARED_ORPHAN_MS } = await sa();
    const { writeRun, readRun } = await import("../../foldrun-core/src/store.ts");
    const { db } = await import("../src/db.ts");
    const W = "stranded";
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `st-run-${T}` });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "next", runId: "_" });
    writeRun(T, W, {
      id: a.turn.runId!, flow: "adhoc:coder", status: "queued", startedAt: new Date().toISOString(), finishedAt: null, context: { id: "shared", key: "k", shared: true },
      steps: [{ agent: "coder", instruction: "x", group: 1, optional: false, status: "pending", events: [], result: null, costUsd: null }],
    } as never);
    const real = (id: string) => { const r = readRun(T, W, id); return r ? { status: r.status, answer: null, stopped: false } : null; };
    const started: Start[] = [];
    const f = { ...finisher(new Map(), new Set(["ana", "ben"]), [], started), run: real };
    // Inside the orphan time: a queued run waits for a worker as any run does.
    await finishSharedTurns(T, W, f);
    assert.equal((await readSharedAgent(T, W)).busy?.runId, a.turn.runId);
    // A job for it, past the orphan time: still a run on its way.
    await db()!.query(`UPDATE shared_agents SET busy_since = now() - interval '11 minutes' WHERE tenant=$1 AND workspace=$2`, [T, W]);
    await db()!.query(`INSERT INTO queue (tenant, workspace, run_id, seq) VALUES ($1, $2, $3, 1)`, [T, W, a.turn.runId]);
    await finishSharedTurns(T, W, f, Date.now() + SHARED_ORPHAN_MS);
    assert.equal((await readSharedAgent(T, W)).busy?.runId, a.turn.runId, "with a job it is not stranded");
    await db()!.query(`DELETE FROM queue WHERE run_id=$1`, [a.turn.runId]);
    // No job, past the orphan time: failed, and Ben's turn goes.
    await finishSharedTurns(T, W, f, Date.now() + SHARED_ORPHAN_MS);
    const s = await readSharedAgent(T, W);
    assert.equal(s.turns.find((t) => t.id === a.turn.id)!.status, "failed");
    assert.match(s.turns.find((t) => t.id === a.turn.id)!.note ?? "", /queued with no job/);
    assert.equal(readRun(T, W, a.turn.runId!)?.status, "failed");
    assert.deepEqual(started.map((x) => x.turn), [b.turn.id]);
  });

  test("a start refused for now (runs paused) leaves the turn waiting, first in line; it starts once there is room again (review r3: room wait, no fail)", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent } = await sa();
    const { setPaused } = await import("../src/admin.ts");
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const W = "room-wait";
    await people("ana", "ben");
    await coderProject(W);
    await reserveSharedTurn(T, W, { author: "ana", prompt: "running", runId: `rw-0-${T}` });
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    await setPaused(T, W, { pause: { by: "test" } });
    const runs = new Map([[`rw-0-${T}`, { status: "completed", answer: "ok" }]]);
    const real = (id: string) => runs.get(id) ?? ((r) => (r ? { status: r.status, answer: null, stopped: false } : null))(readRun(T, W, id));
    const f = { ...finisher(runs, new Set(["ana", "ben"])), run: real, start: undefined };
    try {
      await finishSharedTurns(T, W, f);
      const held = await readSharedAgent(T, W);
      assert.equal(held.busy, null, "nothing holds the agent");
      assert.deepEqual(held.waiting.map((w) => w.id), [b.turn.id], "Ben's turn still waits, first");
    } finally {
      // Resuming tries the waiting turns itself: no run's end or read is needed (Codex r3).
      await setPaused(T, W, { resume: { by: "test" } });
    }
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.turn, b.turn.id, "it starts once there is room, with no finish called by hand");
    assert.ok(await jobOf(s.busy!.runId));
  });

  test("a sender demoted while the run's job waits for a worker, past the orphan time: the next finish deletes the job, fails the record and turn, lets the hold go; no worker can take it (Codex r3)", async () => {
    const { reserveSharedTurn, startSharedRun, kickSharedAfterRun, readSharedAgent } = await sa();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const { claimNextDb, releaseDb } = await import("../src/queue-db.ts");
    const { db } = await import("../src/db.ts");
    const W = "demoted-backlog";
    await people("ana", "ben");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "ana's", runId: `db-${T}` });
    const out = await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "ana's", snapshot: null, revision: 0 });
    assert.deepEqual(out, { ok: true });
    assert.ok(await jobOf(a.turn.runId!), "its job waits for a worker");
    await db()!.query(`INSERT INTO reservations (id, tenant, workspace, flow, run_id, usd) VALUES ($1, $2, $3, 'adhoc:coder', $4, 1)`, [`rsv-${a.turn.runId}`, T, W, a.turn.runId]);
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    // Backed up past the orphan time, and Ana demoted meanwhile.
    await db()!.query(`UPDATE shared_agents SET busy_since = now() - interval '11 minutes' WHERE tenant=$1 AND workspace=$2`, [T, W]);
    await db()!.query(`UPDATE users SET role='viewer' WHERE id='ana'`);
    try {
      await kickSharedAfterRun(T, W);
      assert.equal(await jobOf(a.turn.runId!), false, "her job is gone");
      assert.equal(readRun(T, W, a.turn.runId!)?.status, "failed", "her run's record failed");
      assert.equal(await holdOf(a.turn.runId!), 0, "nothing held for it");
      const s = await readSharedAgent(T, W);
      const t = s.turns.find((x) => x.id === a.turn.id)!;
      assert.equal(t.status, "failed");
      assert.match(t.note ?? "", /no longer an editor/);
      assert.equal(s.busy?.turn, b.turn.id, "Ben's turn starts next");
      // Capacity comes back: a worker takes every job there is, and hers is not one of them.
      const took: string[] = [];
      for (let job = await claimNextDb("test-worker"); job; job = await claimNextDb("test-worker")) {
        took.push(job.runId);
        await releaseDb(job.runId, "test-worker");
      }
      assert.ok(!took.includes(a.turn.runId!), "no worker runs it");
    } finally {
      await db()!.query(`UPDATE users SET role='editor' WHERE id='ana'`);
    }
  });

  test("a sender demoted after the job was queued, and the worker claims it first: refused at the claim, nothing runs or is held, the next turn starts (Codex r4)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent } = await sa();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const { claimNext } = await import("../src/queue.ts");
    const { db } = await import("../src/db.ts");
    const W = "demoted-claim";
    await people("ana", "ben");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "ana's", runId: `dc-${T}` });
    assert.deepEqual(await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "ana's", snapshot: null, revision: 0 }), { ok: true });
    await db()!.query(`INSERT INTO reservations (id, tenant, workspace, flow, run_id, usd) VALUES ($1, $2, $3, 'adhoc:coder', $4, 1)`, [`rsv-${a.turn.runId}`, T, W, a.turn.runId]);
    const b = await reserveSharedTurn(T, W, { author: "ben", prompt: "ben's", runId: "_" });
    // Demoted, and no finisher runs before the worker: the claim is the first to look.
    await db()!.query(`UPDATE users SET role='viewer' WHERE id='ana'`);
    try {
      const took: string[] = [];
      for (let claim = await claimNext(); claim; claim = await claimNext()) {
        took.push(claim.job.runId);
        if (claim.job.runId !== a.turn.runId) await claim.release();
      }
      assert.ok(!took.includes(a.turn.runId!), "the worker never gets her job to drive");
      assert.equal(await jobOf(a.turn.runId!), false);
      assert.equal(readRun(T, W, a.turn.runId!)?.status, "failed");
      assert.equal(await holdOf(a.turn.runId!), 0);
      const s = await readSharedAgent(T, W);
      const t = s.turns.find((x) => x.id === a.turn.id)!;
      assert.equal(t.status, "failed");
      assert.match(t.note ?? "", /no longer an editor/);
      assert.equal(s.busy?.turn ?? s.turns.find((x) => x.id === b.turn.id)?.id, b.turn.id, "Ben's turn was kicked");
      assert.notEqual(s.turns.find((x) => x.id === b.turn.id)?.status, "waiting");
    } finally {
      await db()!.query(`UPDATE users SET role='editor' WHERE id='ana'`);
    }
  });

  test("a tagged shared job runs only on affirmative admission: an agent claim moved, a turn no longer running, a record gone — each refused at the claim and never driven", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent } = await sa();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const { claimNext } = await import("../src/queue.ts");
    const { db } = await import("../src/db.ts");
    await people("ana");
    const cases: Record<string, (W: string, runId: string, turn: string) => Promise<void>> = {
      "agent-moved": async (W) => {
        await db()!.query(`UPDATE shared_agents SET busy_run='someone-else' WHERE tenant=$1 AND workspace=$2`, [T, W]);
      },
      "turn-not-running": async (W, _runId, turn) => {
        await db()!.query(`UPDATE shared_turns SET status='stopped' WHERE tenant=$1 AND workspace=$2 AND id=$3`, [T, W, turn]);
      },
      "record-gone": async (W, runId) => {
        await db()!.query(`DELETE FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [T, W, runId]);
      },
    };
    for (const [name, mismatch] of Object.entries(cases)) {
      const W = `affirm-${name}`;
      await coderProject(W);
      const a = await reserveSharedTurn(T, W, { author: "ana", prompt: name, runId: `af-${name}-${T}` });
      assert.deepEqual(await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: name, snapshot: null, revision: 0 }), { ok: true }, name);
      await db()!.query(`INSERT INTO reservations (id, tenant, workspace, flow, run_id, usd) VALUES ($1, $2, $3, 'adhoc:coder', $4, 1)`, [`rsv-${a.turn.runId}`, T, W, a.turn.runId]);
      await mismatch(W, a.turn.runId!, a.turn.id);
      const took: string[] = [];
      for (let claim = await claimNext(); claim; claim = await claimNext()) {
        took.push(claim.job.runId);
        await claim.release();
      }
      assert.ok(!took.includes(a.turn.runId!), `${name}: never driven`);
      assert.equal(await jobOf(a.turn.runId!), false, `${name}: no job`);
      assert.equal(await holdOf(a.turn.runId!), 0, `${name}: nothing held`);
      const rec = readRun(T, W, a.turn.runId!);
      assert.ok(rec === null || rec.status === "failed", `${name}: record ${rec?.status}`);
      const s = await readSharedAgent(T, W);
      if (name === "agent-moved") assert.equal(s.busy?.runId, "someone-else", "the new holder untouched");
      else assert.equal(s.busy, null, `${name}: the agent let go`);
    }
  });

  test("a worker that lost its claim touches nothing: A claims and stalls, its lease runs out, B claims, A resumes and leaves B's run alone (Codex r5)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent, admitSharedClaim } = await sa();
    const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
    const { claimNextDb } = await import("../src/queue-db.ts");
    const { db } = await import("../src/db.ts");
    await people("ana");
    for (const state of ["queued", "running"] as const) {
      const W = `lost-claim-${state}`;
      await coderProject(W);
      const a = await reserveSharedTurn(T, W, { author: "ana", prompt: state, runId: `lc-${state}-${T}` });
      assert.deepEqual(await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: state, snapshot: null, revision: 0 }), { ok: true });
      await db()!.query(`INSERT INTO reservations (id, tenant, workspace, flow, run_id, usd) VALUES ($1, $2, $3, 'adhoc:coder', $4, 1)`, [`rsv-${a.turn.runId}`, T, W, a.turn.runId]);
      if (state === "running") writeRun(T, W, { ...readRun(T, W, a.turn.runId!)!, status: "running" });
      // Ana demoted too: were A to judge, it would refuse — yet the claim is no longer A's.
      await db()!.query(`UPDATE users SET role='viewer' WHERE id='ana'`);
      try {
        // A claims (only this job: the others are claimed by a bystander first and kept).
        await db()!.query(`UPDATE queue SET claimed_at=now(), claimed_by='bystander' WHERE claimed_at IS NULL AND run_id<>$1`, [a.turn.runId]);
        const byA = await claimNextDb("worker-A");
        assert.equal(byA?.runId, a.turn.runId);
        // A's lease runs out: the job is handed back, and B claims it.
        await db()!.query(`UPDATE queue SET claimed_at=NULL, claimed_by=NULL WHERE run_id=$1`, [a.turn.runId]);
        const byB = await claimNextDb("worker-B");
        assert.equal(byB?.runId, a.turn.runId);
        // A resumes: refused for itself, and nothing of B's is touched.
        assert.equal(await admitSharedClaim(byA!, "worker-A"), "refused");
        const job = (await db()!.query(`SELECT claimed_by FROM queue WHERE run_id=$1`, [a.turn.runId])).rows[0];
        assert.equal(job?.claimed_by, "worker-B", `${state}: B's claim stands`);
        const rec = readRun(T, W, a.turn.runId!)!;
        assert.equal(rec.status, state, `${state}: the record untouched`);
        assert.notEqual(rec.stopRequested, true, `${state}: no stop asked`);
        assert.equal(await holdOf(a.turn.runId!), 1, `${state}: the hold kept`);
        const s = await readSharedAgent(T, W);
        assert.equal(s.busy?.runId, a.turn.runId, `${state}: the agent still held`);
        assert.equal(s.turns.find((t) => t.id === a.turn.id)?.status, "running");
      } finally {
        await db()!.query(`UPDATE users SET role='editor' WHERE id='ana'`);
        await db()!.query(`DELETE FROM queue WHERE claimed_by IN ('bystander', 'worker-B')`);
      }
    }
  });

  test("a refusal's stop is durable: a worker that dies between the job's deletion and the stop leaves a stop that recovery or the next finisher makes (Codex r5)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent, setSharedClaimFaultForTests, kickSharedAfterRun } = await sa();
    const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
    const { claimNext, recoverQueue } = await import("../src/queue.ts");
    const { db } = await import("../src/db.ts");
    await people("ana");
    for (const by of ["recovery", "finisher"] as const) {
      const W = `durable-stop-${by}`;
      await coderProject(W);
      const a = await reserveSharedTurn(T, W, { author: "ana", prompt: by, runId: `ds-${by}-${T}` });
      assert.deepEqual(await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: by, snapshot: null, revision: 0 }), { ok: true });
      // Started, then handed back (a deploy): its record running, its job unclaimed. Ana demoted meanwhile.
      writeRun(T, W, { ...readRun(T, W, a.turn.runId!)!, status: "running" });
      await db()!.query(`UPDATE users SET role='viewer' WHERE id='ana'`);
      setSharedClaimFaultForTests(() => {
        throw new Error("the worker died after its commit");
      });
      try {
        for (let claim = await claimNext(); claim; claim = await claimNext()) {
          assert.notEqual(claim.job.runId, a.turn.runId, "never driven");
          await claim.release();
        }
        setSharedClaimFaultForTests(null);
        assert.equal(await jobOf(a.turn.runId!), false, "its job is gone");
        const owed = readRun(T, W, a.turn.runId!)!;
        assert.equal(owed.status, "running", "not stopped yet: the worker died first");
        assert.equal(owed.stopRequested, true, "the stop is owed, in the record");
        // Ana an editor again: the owed stop is made because it is owed, not because of her role now.
        await db()!.query(`UPDATE users SET role='editor' WHERE id='ana'`);
        if (by === "recovery") await recoverQueue();
        else await kickSharedAfterRun(T, W);
        const done = readRun(T, W, a.turn.runId!)!;
        assert.equal(done.status, "failed", `${by}: stopped`);
        // The finisher sees it stopped and settles the turn on its next pass.
        await kickSharedAfterRun(T, W);
        const s = await readSharedAgent(T, W);
        assert.equal(s.turns.find((t) => t.id === a.turn.id)?.status, "stopped", `${by}: the turn settled`);
        assert.equal(s.busy, null);
      } finally {
        setSharedClaimFaultForTests(null);
        await db()!.query(`UPDATE users SET role='editor' WHERE id='ana'`);
      }
    }
  });

  test("the worker's pass tries the least recently tried projects first: 60 busy ones are all tried within two passes of 50; passes never overlap (Codex r4)", async () => {
    const { kickWaitingShared } = await sa();
    const { writeRun } = await import("../../foldrun-core/src/store.ts");
    const { db } = await import("../src/db.ts");
    const K = `${T}k`;
    const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
    await db()!.query(`INSERT INTO users (id, email, tenant, salt, hash, created_at, owner) VALUES ($1, $2, $3, 'x', 'x', $4, true) ON CONFLICT (id) DO NOTHING`, [`own-${K}`, `own@${K}.test`, K, at(0)]);
    await db()!.query(`INSERT INTO users (id, email, tenant, salt, hash, created_at, role) VALUES ($1, $2, $3, 'x', 'x', $4, 'editor') ON CONFLICT (id) DO NOTHING`, [`kay-${K}`, `kay@${K}.test`, K, at(1)]);
    // Sixty projects, each with a turn whose run a worker has (claimed, its sender still an editor) and a turn
    // waiting: a pass moves nothing in them. The oldest-touched fifty would be the same fifty every time.
    for (let i = 0; i < 60; i++) {
      const ws = `k${i}`;
      const run = `kr${i}-${K}`;
      await db()!.query(
        `INSERT INTO shared_agents (tenant, workspace, busy_run, busy_turn, busy_since, updated_at) VALUES ($1, $2, $3, $4, now() - interval '11 minutes', now() - make_interval(mins => $5))`,
        [K, ws, run, `kt${i}-${K}`, 120 - i],
      );
      await db()!.query(`INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, run_id, base_revision) VALUES ($1, $2, $3, 'turn', $4, 'p', 'running', $5, 0)`, [`kt${i}-${K}`, K, ws, `kay-${K}`, run]);
      await db()!.query(`INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, run_id, base_revision) VALUES ($1, $2, $3, 'turn', $4, 'w', 'waiting', NULL, 0)`, [`kw${i}-${K}`, K, ws, `kay-${K}`]);
      writeRun(K, ws, {
        id: run, flow: "adhoc:coder", status: "queued", startedAt: new Date().toISOString(), finishedAt: null, context: { id: "shared", key: "k", shared: true },
        steps: [{ agent: "coder", instruction: "x", group: 1, optional: false, status: "pending", events: [], result: null, costUsd: null }],
      } as never);
      await db()!.query(`INSERT INTO queue (tenant, workspace, run_id, seq, claimed_at, claimed_by) VALUES ($1, $2, $3, 1, now(), 'another-worker')`, [K, ws, run]);
    }
    assert.equal(await kickWaitingShared({ tenant: K, limit: 50 }), 50);
    assert.equal(await kickWaitingShared({ tenant: K, limit: 50 }), 50);
    const tried = (await db()!.query(`SELECT count(*)::int AS n FROM shared_agents WHERE tenant=$1 AND last_kicked IS NOT NULL`, [K])).rows[0].n;
    assert.equal(tried, 60, "every project tried within two passes");
    // Nothing moved in them: still busy, still waiting.
    assert.equal((await db()!.query(`SELECT count(*)::int AS n FROM shared_turns WHERE tenant=$1 AND status='waiting'`, [K])).rows[0].n, 60);
    // One install-wide pass at a time: a second one while the first runs is skipped.
    const [, second] = await Promise.all([kickWaitingShared({ limit: 1 }), kickWaitingShared({ limit: 1 })]);
    assert.equal(second, 0);
  });

  test("a stranded run's clean-up is one transaction: when part of it fails, the turn still holds the agent and nothing is half done (Codex r3)", async () => {
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, SHARED_ORPHAN_MS } = await sa();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const { db } = await import("../src/db.ts");
    const W = "stranded-atomic";
    const runId = `sa1-${T}`;
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId });
    await queuedRecord(W, runId);
    await db()!.query(`INSERT INTO reservations (id, tenant, workspace, flow, run_id, usd) VALUES ($1, $2, $3, 'adhoc:coder', $4, 1)`, [`rsv-${runId}`, T, W, runId]);
    await db()!.query(`UPDATE shared_agents SET busy_since = now() - interval '11 minutes' WHERE tenant=$1 AND workspace=$2`, [T, W]);
    const real = (id: string) => { const r = readRun(T, W, id); return r ? { status: r.status, answer: null, stopped: false } : null; };
    const f = { ...finisher(new Map(), new Set(["ana"])), run: real };
    // The hold's release fails (as a process dying there would): nothing of the clean-up may stand.
    await db()!.query(`CREATE OR REPLACE FUNCTION fol690_block() RETURNS trigger AS $$ BEGIN IF OLD.run_id = '${runId}' THEN RAISE EXCEPTION 'blocked'; END IF; RETURN OLD; END $$ LANGUAGE plpgsql`);
    await db()!.query(`CREATE TRIGGER fol690_block BEFORE DELETE ON reservations FOR EACH ROW EXECUTE FUNCTION fol690_block()`);
    try {
      await finishSharedTurns(T, W, f, Date.now() + SHARED_ORPHAN_MS).catch(() => {});
      const s = await readSharedAgent(T, W);
      assert.equal(s.turns.find((x) => x.id === a.turn.id)!.status, "running", "the turn was not settled alone");
      assert.equal(s.busy?.runId, runId, "it still holds the agent, so the next finish tries again");
      assert.equal(readRun(T, W, runId)?.status, "queued");
      assert.equal(await holdOf(runId), 1);
    } finally {
      await db()!.query(`DROP TRIGGER IF EXISTS fol690_block ON reservations`);
    }
    await finishSharedTurns(T, W, f, Date.now() + SHARED_ORPHAN_MS);
    const s = await readSharedAgent(T, W);
    assert.equal(s.turns.find((x) => x.id === a.turn.id)!.status, "failed");
    assert.equal(readRun(T, W, runId)?.status, "failed");
    assert.equal(await holdOf(runId), 0);
  });

  test("recovery settles a shared record left queued with no job and no turn holding it; one its turn still holds is left to the finisher (Codex r3)", async () => {
    const { reserveSharedTurn } = await sa();
    const { recoverQueue } = await import("../src/queue.ts");
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const { db } = await import("../src/db.ts");
    const W = "lone-record";
    await coderProject(W);
    const lone = `lone-${T}`;
    await queuedRecord(W, lone);
    await db()!.query(`INSERT INTO reservations (id, tenant, workspace, flow, run_id, usd) VALUES ($1, $2, $3, 'adhoc:coder', $4, 1)`, [`rsv-${lone}`, T, W, lone]);
    const held = await reserveSharedTurn(T, W, { author: "ana", prompt: "p", runId: `held-${T}` });
    await queuedRecord(W, held.turn.runId!);
    // Recovery waits for a record to sit still; make both old enough.
    await db()!.query(`UPDATE run_records SET updated_at = now() - interval '1 hour' WHERE tenant=$1 AND workspace=$2`, [T, W]);
    await recoverQueue();
    assert.equal(readRun(T, W, lone)?.status, "failed", "the lone record failed");
    assert.equal(await holdOf(lone), 0, "its hold let go");
    assert.equal(await jobOf(lone), false, "never lined up");
    assert.equal(readRun(T, W, held.turn.runId!)?.status, "queued", "the held one is the finisher's");
    assert.equal(await jobOf(held.turn.runId!), false);
  });

  test("a turn being admitted counts against both caps, so its return after a refusal never takes the line past them (Codex r3)", async () => {
    const { reserveSharedTurn, startSharedRun, readSharedAgent, SharedQueueFull, SHARED_WAITING_MAX, SHARED_WAITING_PER_PERSON } = await sa();
    const { setPaused } = await import("../src/admin.ts");
    const W = "caps-admit";
    await people("ana", "ben");
    await coderProject(W);
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "first", runId: `ca-${T}` });
    // While Ana's turn is being admitted, others fill the line: her place is kept for her.
    let ana = 0;
    for (let i = 0; i < SHARED_WAITING_PER_PERSON; i++) {
      try {
        await reserveSharedTurn(T, W, { author: "ana", prompt: `a${i}`, runId: "_" });
        ana++;
      } catch (e) {
        assert.ok(e instanceof SharedQueueFull && e.scope === "person");
      }
    }
    assert.equal(ana, SHARED_WAITING_PER_PERSON - 1, "her running turn counts as one of her three");
    let all = ana;
    for (let i = 0; all < SHARED_WAITING_MAX + 2; i++) {
      try {
        await reserveSharedTurn(T, W, { author: `p${i}`, prompt: "w", runId: "_" });
        all++;
      } catch (e) {
        assert.ok(e instanceof SharedQueueFull && e.scope === "project");
        break;
      }
    }
    assert.equal(all, SHARED_WAITING_MAX - 1, "the turn being admitted holds the tenth place");
    await setPaused(T, W, { pause: { by: "test" } });
    try {
      const out = await startSharedRun(T, W, { turn: a.turn.id, runId: a.turn.runId!, author: "ana", authorName: "ana@example.com", prompt: "first", snapshot: null, revision: 0 });
      assert.equal(out.ok ? "ok" : out.code, "deferred");
      const s = await readSharedAgent(T, W);
      assert.equal(s.waiting.length, SHARED_WAITING_MAX, "back in line, and the line within its cap");
      assert.equal(s.waiting.filter((w) => w.author === "ana").length, SHARED_WAITING_PER_PERSON);
      assert.equal(s.waiting[0]!.id, a.turn.id, "first: it was there first");
    } finally {
      await setPaused(T, W, { resume: { by: "test" } });
    }
  });

  test("a turn refused for now starts from the worker's periodic pass once admission reopens, with no finish called by hand (Codex r3)", async () => {
    const { reserveSharedTurn, holdBackSharedTurn, kickWaitingShared, readSharedAgent } = await sa();
    const W = "kick-waiting";
    await people("ana");
    await coderProject(W);
    // A turn put back to waiting by a refusal: no run, nothing holds the agent.
    const a = await reserveSharedTurn(T, W, { author: "ana", prompt: "later", runId: `kw-${T}` });
    await holdBackSharedTurn(T, W, a.turn.id, a.turn.runId!);
    assert.equal((await readSharedAgent(T, W)).busy, null);
    // A top-up or a plan change touches nothing here; the worker's pass finds the project and starts it.
    assert.ok((await kickWaitingShared({ tenant: T })) >= 1);
    const s = await readSharedAgent(T, W);
    assert.equal(s.busy?.turn, a.turn.id);
    assert.ok(await jobOf(s.busy!.runId));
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
    await sent(W, SHA(10), SHA(11));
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
      name: async () => "",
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

  test("a turn's work is kept however full the organization is; what the shared code replaced makes room, and nothing else does (FOL-646)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const zlib = await import("node:zlib");
    const { reserveSharedTurn, finishSharedTurns, readSharedAgent, keepSharedTree } = await sa();
    const snaps = await import("../src/snapshots.ts");
    const { packSnapshot } = await import("../../foldrun-core/src/snapshot-archive.ts");
    const { db } = await import("../src/db.ts");
    const W = "full";
    const Q = `${T}k`;
    const tree = (text: string) => packSnapshot([{ path: "a.txt", mode: 0o644, content: Buffer.from(text) }]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-full-"));
    const runs = new Map<string, { status: string; answer: string | null }>();
    const turn = async (n: number) => {
      const runId = `full-${n}-${T}`;
      await reserveSharedTurn(Q, W, { author: "ana", prompt: `t${n}`, runId });
      runs.set(runId, { status: "completed", answer: "done" });
      const before = (await readSharedAgent(Q, W)).snapshot;
      if (before) await snaps.pinSnapshotToRun(Q, W, before, runId);
      const file = path.join(dir, `${n}.tar`);
      fs.writeFileSync(file, zlib.gunzipSync(tree(`revision ${n}`).archive));
      await keepSharedTree(Q, W, runId, file);
      await finishSharedTurns(Q, W, finisher(runs, new Set(["ana"])));
      return readSharedAgent(Q, W);
    };
    const q = { ...snaps.SNAPSHOT_QUOTA };
    try {
      // Another project's folder that no run used, and one a person's own run keeps: neither may be taken for room.
      await snaps.saveSnapshot(Q, "own", tree("loose").archive);
      await snaps.saveSnapshot(Q, "own", tree("used").archive);
      await snaps.pinSnapshotToRun(Q, "own", tree("used").sha256, "run-own");
      snaps.SNAPSHOT_QUOTA.count = 1;
      snaps.SNAPSHOT_QUOTA.bytes = 1;
      for (let n = 1; n <= 3; n++) {
        const s = await turn(n);
        assert.equal(s.revision, n, `turn ${n} moved the code though the organization is full`);
        assert.equal(s.snapshot, tree(`revision ${n}`).sha256);
        assert.equal(s.turns.at(-1)!.note, null);
      }
      const kept = async () => ((await db()!.query(`SELECT workspace, sha256 FROM snapshots WHERE tenant=$1`, [Q])).rows as { workspace: string; sha256: string }[]).map((r) => `${r.workspace}/${r.sha256}`).sort();
      const id = (w: string, t: string) => `${w}/${tree(t).sha256}`;
      assert.deepEqual(await kept(), [id(W, "revision 1"), id(W, "revision 2"), id(W, "revision 3"), id("own", "loose"), id("own", "used")].sort(), "just replaced: left alone for an hour");
      await db()!.query(`UPDATE snapshots SET expires_at = expires_at - interval '2 hours' WHERE tenant=$1 AND workspace=$2 AND expires_at < now() + interval '30 days'`, [Q, W]);
      // A replaced revision a run outside the shared session also uses is kept.
      await snaps.pinSnapshotToRun(Q, W, tree("revision 2").sha256, "run-own-2");
      assert.equal((await turn(4)).revision, 4);
      assert.deepEqual(await kept(), [id(W, "revision 2"), id(W, "revision 3"), id(W, "revision 4"), id("own", "loose"), id("own", "used")].sort(), "the oldest replaced revision went; the code of the turn that just ended, and everything else, stayed");
      await assert.rejects(snaps.getSnapshot(Q, W, tree("revision 1").sha256).then((r) => assert.ok(r)));
      // A new upload is still refused, before anything runs. Revision 3 is old enough to go, but that would not make the
      // room (one unused folder is already the most): nothing goes for an upload that is refused all the same.
      await db()!.query(`UPDATE snapshots SET expires_at = now() + interval '5 days' WHERE tenant=$1 AND workspace=$2 AND sha256=$3`, [Q, W, tree("revision 3").sha256]);
      const all = await kept();
      await assert.rejects(snaps.saveSnapshot(Q, "own", tree("one more").archive), snaps.SnapshotRefused);
      assert.deepEqual(await kept(), all, "every record is still there");
      for (const n of [2, 3, 4]) assert.equal((await snaps.snapshotEntries(Q, W, tree(`revision ${n}`).sha256)).length, 1, `and revision ${n}'s archive`);
      // Were the bytes all that is short, and it enough, it goes and the upload is stored.
      snaps.SNAPSHOT_QUOTA.count = 50;
      snaps.SNAPSHOT_QUOTA.bytes = (await snaps.getSnapshot(Q, "own", tree("loose").sha256))!.bytes + (await snaps.getSnapshot(Q, "own", tree("used").sha256))!.bytes + (await snaps.getSnapshot(Q, W, tree("revision 2").sha256))!.bytes + tree("enough").bytes;
      await snaps.saveSnapshot(Q, "own", tree("enough").archive);
      assert.deepEqual(await kept(), [...all.filter((x) => x !== id(W, "revision 3")), id("own", "enough")].sort());
      await db()!.query(`DELETE FROM snapshots WHERE tenant=$1 AND workspace='own' AND sha256=$2`, [Q, tree("enough").sha256]);
      snaps.SNAPSHOT_QUOTA.count = 2;
      snaps.SNAPSHOT_QUOTA.bytes = 1000;
      await db()!.query(`DELETE FROM snapshots WHERE tenant=$1 AND workspace=$2 AND sha256=ANY($3)`, [Q, W, [tree("revision 2").sha256, tree("revision 3").sha256]]);
      await snaps.saveSnapshot(Q, "own", tree("one more").archive);
      assert.ok(await snaps.getSnapshot(Q, "own", tree("one more").sha256), "the current shared code takes no place in the count");
    } finally {
      Object.assign(snaps.SNAPSHOT_QUOTA, q);
      await snaps.deleteTenantSnapshots(Q);
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
