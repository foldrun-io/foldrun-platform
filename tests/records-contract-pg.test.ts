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
    pgSyncOne("DELETE FROM queue WHERE tenant IN ('acme', 'someone')");
    // The port itself, every workspace in the database: where a workspace's
    // records live (records-routing.ts) is tested in records-import.test.ts.
    return {
      port: pgRecords({ routed: false }),
      // The claim is the run's queue row's claimed_by, as claimNextDb writes it.
      holdClaim(runId, claim) {
        pgSyncOne("DELETE FROM queue WHERE run_id = $1", [runId]);
        if (claim) pgSyncOne("INSERT INTO queue (run_id, tenant, workspace, seq, claimed_at, claimed_by) VALUES ($1, 'acme', 'desk', 1, now(), $2)", [runId, claim]);
      },
      done() {},
    };
  });

  // Two live drivers of one run (the claim fence, after core #597): the
  // queue as the workers use it. A claims the run and saves; A stalls past
  // the stale window, the sweep hands its claim back and B claims the run.
  // A's next save is refused although the run has not ended; B's lands.
  // A stop (the job dropped) refuses both, as their stop merge expects.
  test("[postgres] a driver whose stale claim another worker took is refused at its next save", async (t) => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { orm } = await import("../src/db.ts");
    const q = await import("../src/queue-db.ts");
    const port = pgRecords({ routed: false });
    const tenant = "claim-fence", workspace = "desk", runId = "run-claim-fence";
    await orm()!.execute("TRUNCATE queue");
    t.after(async () => {
      await orm()!.execute("TRUNCATE queue");
      port.runDelete(tenant, workspace, runId);
    });
    const at = "2026-12-22T00:00:00.000Z";
    const rec = (summary: string, status = "running") =>
      ({ id: runId, flow: "f", status, startedAt: at, finishedAt: null, summary, steps: [] }) as unknown as Parameters<typeof port.runPut>[2];
    const sum = (summary: string) => ({ id: runId, flow: "f", status: "running", startedAt: at, summary }) as unknown as Parameters<typeof port.runPut>[3];
    const put = (claim: string, summary: string, status = "running") => port.runPutClaimed!(tenant, workspace, rec(summary, status), sum(summary), true, claim, true);

    port.runPut(tenant, workspace, rec("queued"), sum("queued"), true);
    await q.enqueueDb({ runId, tenant, workspace });
    const a = await q.claimNextDb("worker-a/1");
    assert.equal(a?.runId, runId);
    assert.equal(put("worker-a/1", "A step 1"), true, "the holder's save lands");

    // A stalls; its claim is past the stale window and B takes the run.
    assert.equal(await q.recoverStaleDb(0), 1);
    const b = await q.claimNextDb("worker-b/1");
    assert.equal(b?.runId, runId);
    assert.equal(put("worker-b/1", "B step 1"), true);

    assert.equal(put("worker-a/1", "A's stale step 2"), false, "A is refused while the run is live");
    assert.equal(put("worker-a/1", "A's stale end", "completed"), false);
    assert.equal(port.runGet(tenant, workspace, runId)!.summary, "B step 1");
    assert.equal(await q.touchClaimDb(runId, "worker-a/1"), false, "A's heartbeat says the same");

    // A hand-back under A's old token changes nothing: B still holds it.
    assert.equal(await q.handBackDb(runId, "worker-a/1"), false);
    assert.equal(put("worker-b/1", "B step 2"), true);

    // A stop drops the job: no claim holds the run, every claimed save is refused.
    await q.takeJobDb(runId);
    assert.equal(put("worker-b/1", "B after the stop"), false);
    assert.equal(port.runGet(tenant, workspace, runId)!.summary, "B step 2");
  });

  test("[postgres] upload publication, ticket and event commit together", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const port = pgRecords({ routed: false });
    const tenant = "atomic-upload", workspace = "desk";
    const file = { path: "a.txt", sha: "first", size: 1, mime: "text/plain", updatedAt: new Date().toISOString(), by: "test" };
    const ticket = { kind: "tickets", key: "ticket", data: { consumed: true } };
    const event = { kind: "storage-upload-events", key: "event", data: { path: file.path } };
    try {
      port.filePut(tenant, workspace, file, ticket, event);
      assert.deepEqual(port.docs!.get(tenant, workspace, event.kind, event.key), event.data);
      assert.deepEqual(port.docs!.get(tenant, workspace, ticket.kind, ticket.key), ticket.data);
      // Fail the last SQL statement after the replacement file and event writes.
      assert.throws(() => port.filePut(tenant, workspace, { ...file, sha: "second" },
        { ...ticket, kind: null as unknown as string }, { ...event, key: "failed" }));
      assert.equal(port.fileList(tenant, workspace)[0].sha, "first");
      assert.ok(!port.docs!.get(tenant, workspace, event.kind, "failed"));
    } finally { port.workspaceDrop(tenant, workspace); }
  });

  test("[postgres] a pending rename reserves both names through phase changes", async () => {
    const { saveProjectOperation, finishProjectOperation, projectOperation } = await import("../src/project-lifecycle.ts");
    const { assertProjectMoveAccess, projectMoveNames, schedulerMoveFences } = await import("../src/project-move-fence.ts");
    const op = { id: "rename-test", tenant: "atomic-project", project: "from", to: "dest", actor: "test", phase: "prepare", webhookFlows: [] };
    try {
      saveProjectOperation(op);
      for (const name of [op.project, op.to]) {
        await assert.rejects(assertProjectMoveAccess(op.tenant, name, true), { status: 409 });
        assert.ok((await projectMoveNames(op.tenant)).cleaning.has(name));
        assert.ok((await schedulerMoveFences()).has(op.tenant + "/" + name));
      }
      saveProjectOperation({ ...op, phase: "references" });
      assert.equal(projectOperation(op.tenant, op.to)?.phase, "references");
      await assertProjectMoveAccess(op.tenant, op.project, true, false, op.id);
    } finally { finishProjectOperation(op); }
    await assertProjectMoveAccess(op.tenant, op.to, true);
  });

  test("[postgres] prepared records transfer retains both generations of logs and destination documents", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const port = pgRecords({ routed: false, docsOn: () => true });
    const tenant = "atomic-rename-replay";
    try {
      port.docs!.put(tenant, "old", "sample", "first", { value: 1 });
      port.docs!.append(tenant, "old", "log", { value: 1 }, 0);
      port.workspaceMove(tenant, "old", "new", true);
      port.docs!.put(tenant, "old", "sample", "first", { value: 0 });
      port.docs!.put(tenant, "old", "sample", "late", { value: 2 });
      port.docs!.append(tenant, "old", "log", { value: 2 }, 0);
      port.workspaceMove(tenant, "old", "new", true);
      assert.deepEqual(port.docs!.get(tenant, "new", "sample", "first"), { value: 1 });
      assert.deepEqual(port.docs!.get(tenant, "new", "sample", "late"), { value: 2 });
      assert.equal(port.docs!.tail(tenant, "new", "log", 10).length, 2);
    } finally {
      port.workspaceDrop(tenant, "old");
      port.workspaceDrop(tenant, "new");
    }
  });

  test("[postgres] attachment lookup isolates tenant, project and file ID", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { apiFilePath, newFileId } = await import("../../foldrun-core/src/api-files.ts");
    const port = pgRecords({ routed: false });
    const wanted = newFileId();
    const record = { path: apiFilePath(wanted, "notes.txt"), sha: "abc", size: 5, mime: "text/plain", updatedAt: new Date().toISOString(), by: "user:test", secret: "marked" };
    const other = { ...record, path: apiFilePath(newFileId(), "other.txt") };
    const fixtures = [
      ["file-lookup", "desk", record], ["file-lookup", "desk", other],
      ["file-lookup", "elsewhere", record], ["file-lookup-other", "desk", record],
    ] as const;
    try {
      for (const [tenant, project, row] of fixtures) port.filePut(tenant, project, row);
      const rows = await port.async!.fileRecordsForIds!("file-lookup", "desk", [wanted], new AbortController().signal);
      assert.deepEqual(rows, [record]);
    } finally {
      for (const [tenant, project, row] of fixtures) port.fileDelete(tenant, project, row.path);
    }
  });

  test("[postgres] the attachment lookup indexes the requested IDs within the project", async () => {
    const { FILE_RECORDS_FOR_IDS } = await import("../src/records-pg.ts");
    const { db } = await import("../src/db.ts");
    const client = await db()!.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO workspace_files (tenant, workspace, path, sha, size, mime, updated_at, "by")
        SELECT 'file-index-plan', 'desk', 'api-files/file_' || n || '/notes.txt', 'abc', 1, 'text/plain', now(), 'test'
        FROM generate_series(1, 4000) n`);
      await client.query("ANALYZE workspace_files");
      const result = await client.query(`EXPLAIN (COSTS OFF) ${FILE_RECORDS_FOR_IDS}`, ["file-index-plan", "desk", ["file_1", "file_4000"]]);
      const plan = result.rows.map(r => r["QUERY PLAN"]).join("\n");
      assert.match(plan, /workspace_files_api_id_idx/);
      assert.match(plan, /Index Cond:.*split_part.*ANY/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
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

  test("[postgres] a run driver's fenced write is refused in the statement itself once the run has ended: nothing of the row changes", async () => {
    const { pgRecords } = await import("../src/records-pg.ts");
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    const { summarizeRun } = await import("../../foldrun-core/src/store.ts");
    pgSyncOne("DELETE FROM run_records WHERE tenant = 'fence'");
    const port = pgRecords({ routed: false });
    const at = "2026-12-22T00:00:00.000Z";
    const rec = (status: string, summary: string) => ({ id: "run-fence", flow: "f", status, startedAt: at, finishedAt: null, summary, steps: [] }) as never;
    assert.equal(port.runPutUnlessEnded!("fence", "desk", rec("running", "A"), summarizeRun(rec("running", "A")), true), true, "a new run is written");
    assert.equal(port.runPutUnlessEnded!("fence", "desk", rec("running", "A2"), summarizeRun(rec("running", "A2")), true), true, "a live run is written over");
    port.runPut("fence", "desk", rec("completed", "B"), summarizeRun(rec("completed", "B")), false);
    const before = port.runStamp("fence", "desk", "run-fence");
    assert.equal(port.runPutUnlessEnded!("fence", "desk", rec("running", "stale"), summarizeRun(rec("running", "stale")), true), false);
    assert.equal(port.runPutUnlessEnded!("fence", "desk", rec("failed", "stale"), summarizeRun(rec("failed", "stale")), false), false);
    const row = pgSyncOne("SELECT status, live, record->>'summary' AS summary FROM run_records WHERE tenant = 'fence' AND run_id = 'run-fence'").rows[0];
    assert.deepEqual({ status: row.status, live: row.live, summary: row.summary }, { status: "completed", live: false, summary: "B" }, "the row, its columns and its record are B's");
    assert.equal(port.runStamp("fence", "desk", "run-fence"), before, "nothing was written");
    pgSyncOne("DELETE FROM run_records WHERE tenant = 'fence'");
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
