// The records contract (core tests/records-contract.ts) against real Postgres:
// the same cases the in-memory reference passes. DB-gated like
// postgres-live.test.ts: FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import { recordsContract } from "../../foldrun-core/tests/records-contract.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("records contract on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;

  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { closePgSync } = await import("../src/pg-sync.ts");
    const { closeRecordsReads } = await import("../src/records-pg.ts");
    await closeRecordsReads();
    await closePgSync();
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  recordsContract("postgres", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    pgSyncOne("DELETE FROM run_step_state WHERE tenant IN ('acme', 'someone')");
    pgSyncOne("DELETE FROM run_records WHERE tenant IN ('acme', 'someone')");
    pgSyncOne("DELETE FROM trigger_events WHERE tenant IN ('acme', 'someone')");
    pgSyncOne("DELETE FROM workspace_files WHERE tenant IN ('acme', 'someone')");
    pgSyncOne("DELETE FROM workspace_docs WHERE tenant IN ('acme', 'someone')");
    pgSyncOne("DELETE FROM workspace_logs WHERE tenant IN ('acme', 'someone')");
    // The port itself, every workspace in the database: where a workspace's
    // records live (records-routing.ts) is tested in records-import.test.ts.
    return { port: pgRecords({ routed: false }), done() {} };
  });

  test("[postgres] stepClaim: one winner per key, even when every claim is sent at once (FOL-669 budget answers)", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    pgSyncOne("DELETE FROM run_step_state WHERE tenant = 'claim'");
    const port = pgRecords({ routed: false });
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, n) => port.async!.stepClaim!("claim", "desk", "run-1", "budget-answer", "bg-1", { id: `ba-${n}` })),
    );
    const ids = new Set(claims.map((c) => (c as { id: string }).id));
    assert.equal(ids.size, 1, "every caller is told the same answer");
    assert.deepEqual(await port.async!.stepGet!("claim", "desk", "run-1", "budget-answer", "bg-1"), claims[0]);
    // Another gate is its own key.
    assert.deepEqual(await port.async!.stepClaim!("claim", "desk", "run-1", "budget-answer", "bg-2", { id: "other" }), { id: "other" });
    pgSyncOne("DELETE FROM run_step_state WHERE tenant = 'claim'");
  });

  test("[postgres] runPutIf writes only over the copy it read: a write in between wins (FOL-669)", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    const { summarizeRun } = await import("../../foldrun-core/src/store.ts");
    pgSyncOne("DELETE FROM run_records WHERE tenant = 'cas'");
    const port = pgRecords({ routed: false });
    const at = "2026-12-03T00:00:00.000Z";
    const rec = { id: "run-cas", flow: "f", status: "awaiting-approval", startedAt: at, finishedAt: null, steps: [{ agent: "a", instruction: "x", group: 1, optional: false, status: "awaiting-approval", events: [], costUsd: null }] } as never;
    port.runPut("cas", "desk", rec, summarizeRun(rec), true);
    const read = (await port.async!.runGetStamped!("cas", "desk", "run-cas"))!;
    // A stop lands between the read and the write.
    const stopped = { ...(read.run as object), status: "failed", stopRequested: true } as never;
    port.runPut("cas", "desk", stopped, summarizeRun(stopped), false);
    const answered = { ...(read.run as object), status: "running" } as never;
    assert.equal(await port.async!.runPutIf!("cas", "desk", answered, summarizeRun(answered), true, read.stamp), false, "the stale copy is refused");
    assert.equal((await port.async!.runGet("cas", "desk", "run-cas"))!.stopRequested, true, "the stop stands");
    const again = (await port.async!.runGetStamped!("cas", "desk", "run-cas"))!;
    assert.equal(await port.async!.runPutIf!("cas", "desk", again.run, summarizeRun(again.run), false, again.stamp), true, "over the current copy it writes");
    pgSyncOne("DELETE FROM run_records WHERE tenant = 'cas'");
  });

  test("[postgres] the conversation list past its window (Codex round 10): an older conversation still comes when the newest runs are all one", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    const { registerPlatform } = await import("../../foldrun-core/src/platform.ts");
    const { writeRun } = await import("../../foldrun-core/src/store.ts");
    const { listSessions, contextKey } = await import("../../foldrun-core/src/conversation.ts");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-sessions-window-"));
    fs.mkdirSync(path.join(process.env.FOLDRUN_DATA, "win", "workspaces", "desk"), { recursive: true });
    pgSyncOne("DELETE FROM run_records WHERE tenant = 'win'");
    registerPlatform({ records: pgRecords({ routed: false }) } as never);
    const run = (id: string, at: string, ctx: string) => ({ id, flow: "adhoc:a", status: "completed", startedAt: at, finishedAt: at, context: { id: ctx, key: contextKey(ctx) }, steps: [{ agent: "a", instruction: "x", group: 1, optional: false, status: "completed", events: [], costUsd: null }] });
    writeRun("win", "desk", run("b1", "2026-11-01T00:00:00.000Z", "old-b") as never);
    for (let i = 0; i < 3; i++) writeRun("win", "desk", run(`a${i}`, `2026-11-02T0${i}:00:00.000Z`, "busy-a") as never);
    process.env.FOLDRUN_SESSIONS_SCAN = "2";
    try {
      assert.deepEqual(listSessions("win", "desk", 2).map((x) => [x.context, x.turns]), [["busy-a", 3], ["old-b", 1]]);
      // The fallback adds to what the window found, never replaces it: one key looked at, the window's still listed (Codex round 12).
      process.env.FOLDRUN_SESSIONS_KEYS = "1";
      assert.ok(listSessions("win", "desk", 2).some((x) => x.context === "busy-a"));
      delete process.env.FOLDRUN_SESSIONS_KEYS;
      // A count past its cap is said as at least that many.
      process.env.FOLDRUN_SESSIONS_TURNS_MAX = "2";
      const capped = listSessions("win", "desk", 2);
      assert.deepEqual([capped[0]!.turns, capped[0]!.turnsMore], [2, true]);
      assert.equal(capped[1]!.turnsMore, undefined);
    } finally {
      delete process.env.FOLDRUN_SESSIONS_SCAN;
      delete process.env.FOLDRUN_SESSIONS_KEYS;
      delete process.env.FOLDRUN_SESSIONS_TURNS_MAX;
      pgSyncOne("DELETE FROM run_records WHERE tenant = 'win'");
    }
  });

}
