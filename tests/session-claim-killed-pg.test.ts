// A process killed between taking session messages and its turn's start (FOL-467): no second turn ever gets a message
// a run may still carry, and the same start, made again, gets its own back. The starts run in a child process that
// kills itself (SIGKILL: no handler, no clean-up) at the point under test.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun node --test tests/session-claim-killed-pg.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("pg killed claims (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `sk-${Date.now().toString(36)}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-session-killed-"));
  process.env.FOLDRUN_DATA = root;
  before(async () => {
    const ws = path.join(root, T, "workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/coder"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/coder/agent.md"), "---\nname: coder\n---\nCode.\n");
    const { migrate } = await import("../src/db.ts");
    await migrate();
    // Run records are rows, as on every install with a database once its files are imported.
    const { registerPlatform } = await import("../../foldrun-core/src/platform.ts");
    const { pgRecords } = await import("../src/records-pg.ts");
    registerPlatform({ records: pgRecords({ routed: false }) });
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    const { db } = await import("../src/db.ts");
    await db()?.query(`DELETE FROM queue WHERE tenant=$1`, [T]);
    await db()?.query(`DELETE FROM run_records WHERE tenant=$1`, [T]);
    await db()?.query(`DELETE FROM run_requests WHERE tenant=$1`, [T]);
    await db()?.end();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sm = () => import("../src/session-messages.ts");
  const send = async (context: string) => (await sm()).sendSessionMessage({ tenant: T, workspace: "desk", context, sender: "user:ana", senderName: "Ana", fromContext: "code-a", text: "hello" });
  const lapse = async (id: string) => {
    const { db } = await import("../src/db.ts");
    await db()!.query(`UPDATE session_messages SET claimed_at = now() - interval '11 minutes' WHERE id=$1`, [id]);
  };

  /** Starts a real turn carrying the message, killed once it is bound and about to be recorded. */
  const killedStart = (context: string, id: string, runId: string) => {
    const src = `
      const { claimSessionMessages, asRunMessage } = await import(${JSON.stringify(new URL("../src/session-messages.ts", import.meta.url).href)});
      const { enqueueFlowRun } = await import(${JSON.stringify(new URL("../src/queue.ts", import.meta.url).href)});
      const { runContext } = await import(${JSON.stringify(new URL("../../foldrun-core/src/conversation.ts", import.meta.url).href)});
      const die = () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => {}); };
      const got = await claimSessionMessages(${JSON.stringify(T)}, "desk", ${JSON.stringify(context)}, [${JSON.stringify(id)}], "claim-killed-${runId}");
      if (got.taken.length !== 1) process.exit(3);
      await enqueueFlowRun(${JSON.stringify(T)}, "desk", [{ agent: "coder", instruction: "go", group: 1, optional: false }], "adhoc:coder", undefined, [], null, {
        id: ${JSON.stringify(runId)}, conversation: { context: runContext(${JSON.stringify(context)}), input: { text: "go" } },
        sessionMessages: { claim: "claim-killed-${runId}", messages: got.taken.map(asRunMessage) }, beforeAdmit: die });
      process.exit(4);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { env: process.env, encoding: "utf8", timeout: 120_000 });
    assert.equal(r.signal, "SIGKILL", `killed: exit ${r.status} ${r.stderr.slice(-800)}`);
  };

  test("killed after the bind, before the run's record: no other turn ever gets it; the same start, made again, does", async () => {
    const { claimSessionMessages, bindSessionMessages, freeSessionMessages } = await sm();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const m = await send("code-k2");
    killedStart("code-k2", m.id, "run-k2-aaaa");
    assert.equal(readRun(T, "desk", "run-k2-aaaa"), null, "the run was never recorded");
    await lapse(m.id);
    assert.deepEqual((await claimSessionMessages(T, "desk", "code-k2", [m.id], "t-other")).refused, [m.id], "another turn: refused, however late");
    assert.deepEqual((await claimSessionMessages(T, "desk", "code-k2", [m.id], "t-other", "run-other-bbbb")).refused, [m.id], "another run's recovery: refused");
    const again = await claimSessionMessages(T, "desk", "code-k2", [m.id], "t-again", "run-k2-aaaa");
    assert.deepEqual(again.taken.map((x) => x.id), [m.id], "the same turn, made again, still has its message");
    // The first attempt, were it only slow and not dead, can no longer bind or free what is now the second's.
    await freeSessionMessages(T, "claim-killed-run-k2-aaaa", { bound: true });
    await bindSessionMessages(T, "t-again", "run-k2-aaaa", 1);
    assert.deepEqual((await claimSessionMessages(T, "desk", "code-k2", [m.id], "t-late")).refused, [m.id]);
  });

  test("the hourly upkeep: a message bound to a run that never came to be waits again; one a run had, still has or may yet have does not", async () => {
    const { bindSessionMessages, claimSessionMessages, freeStrandedMessages, listSessionMessages } = await sm();
    const { deleteRun, readRun } = await import("../../foldrun-core/src/store.ts");
    const { enqueueFlowRun } = await import("../src/queue.ts");
    const { runContext } = await import("../../foldrun-core/src/conversation.ts");
    const { asRunMessage } = await sm();
    const { reserveRequest, markRequestMade } = await import("../src/run-requests.ts");
    const { db } = await import("../src/db.ts");
    const C = "code-k3";
    const [dead, open, kept, deleted, asked, older] = [await send(C), await send(C), await send(C), await send(C), await send(C), await send(C)];
    const start = async (id: string, runId: string) => {
      const got = await claimSessionMessages(T, "desk", C, [id], `claim-${runId}`);
      return enqueueFlowRun(T, "desk", [{ agent: "coder", instruction: "go", group: 1, optional: false }], "adhoc:coder", undefined, [], null, {
        id: runId, conversation: { context: runContext(C), input: { text: "go" } }, sessionMessages: { claim: `claim-${runId}`, messages: got.taken.map(asRunMessage) } });
    };
    killedStart(C, dead.id, "run-k3-dead");
    killedStart(C, open.id, "run-k3-open");
    await reserveRequest(T, "desk", "req-k3-open", "run-k3-open", who(C));
    await start(kept.id, "run-k3-kept");
    await start(deleted.id, "run-k3-deleted");
    assert.ok(deleteRun(T, "desk", "run-k3-deleted"));
    // Its run was made under a request id and is gone in a way that left only the request's row.
    await claimSessionMessages(T, "desk", C, [asked.id], "claim-asked");
    await bindSessionMessages(T, "claim-asked", "run-k3-asked", 1);
    await reserveRequest(T, "desk", "req-k3-asked", "run-k3-asked", who(C));
    await markRequestMade(T, "desk", "req-k3-asked", "run-k3-asked");
    // Bound by a release that did not mark what it bound: nothing says whether its run was there once.
    await claimSessionMessages(T, "desk", C, [older.id], "claim-older");
    await db()!.query(`UPDATE session_messages SET claimed_run='run-k3-older' WHERE id=$1`, [older.id]);
    const waiting = async () => (await listSessionMessages(T, "desk", C, { waiting: true })).map((m) => m.id);
    await freeStrandedMessages();
    assert.deepEqual(await waiting(), [], "a start still going is left alone for an hour");
    const hour = () => db()!.query(`UPDATE session_messages SET claimed_at = now() - interval '61 minutes' WHERE tenant=$1 AND context_id=$2 AND claimed_run IS NOT NULL`, [T, C]);
    await hour();
    await freeStrandedMessages();
    assert.deepEqual(await waiting(), [dead.id]);
    // A run deleted long after it was seen recorded: still used.
    assert.ok(readRun(T, "desk", "run-k3-kept"));
    assert.ok(deleteRun(T, "desk", "run-k3-kept"));
    await hour();
    await freeStrandedMessages();
    assert.deepEqual(await waiting(), [dead.id], "its request is not a day old: it may yet be made");
    await aged([open.id], "25 hours");
    assert.equal(await freeStrandedMessages(), 1);
    assert.deepEqual((await waiting()).sort(), [dead.id, open.id].sort());
    assert.equal((await db()!.query(`SELECT 1 FROM run_requests WHERE tenant=$1 AND request='req-k3-open'`, [T])).rowCount, 0, "and its request with it");
  });

  const aged = async (ids: string[], by: string) => {
    const { db } = await import("../src/db.ts");
    await db()!.query(`UPDATE session_messages SET claimed_at = now() - $2::interval WHERE id = ANY($1)`, [ids, by]);
  };
  const who = (contextId: string) => ({ flow: "adhoc:coder", contextId, test: false, customer: null });
  /** The start as the run route makes it: the messages taken for the run id its request names, then the run. */
  const make = async (context: string, message: string, id: string, request?: string) => {
    const { claimSessionMessages, freeSessionMessages, asRunMessage } = await sm();
    const { enqueueFlowRun } = await import("../src/queue.ts");
    const { runContext } = await import("../../foldrun-core/src/conversation.ts");
    const token = `claim-made-${id}`;
    const got = await claimSessionMessages(T, "desk", context, [message], token, id);
    if (got.refused.length) {
      await freeSessionMessages(T, token);
      throw new Error("no longer waiting");
    }
    return enqueueFlowRun(T, "desk", [{ agent: "coder", instruction: "go", group: 1, optional: false }], "adhoc:coder", undefined, [], null, {
      id, ...(request ? { request } : {}), conversation: { context: runContext(context), input: { text: "go" } }, sessionMessages: { claim: token, messages: got.taken.map(asRunMessage) } });
  };

  test("a start a day old is given up while its recovery comes: the recovery first, it keeps its message and no other turn gets it", async () => {
    const { claimSessionMessages, freeStrandedMessages, listSessionMessages } = await sm();
    const { reserveRequest, startOnce } = await import("../src/run-requests.ts");
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const m = await send("code-k4");
    killedStart("code-k4", m.id, "run-k4-dead");
    await reserveRequest(T, "desk", "req-k4-late", "run-k4-dead", who("code-k4"));
    await aged([m.id], "25 hours");
    const [entered, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const recovery = startOnce(T, "desk", "req-k4-late", who("code-k4"), async (id) => {
      entered.resolve();
      await go.promise;
      return make("code-k4", m.id, id, "req-k4-late");
    });
    await entered.promise;
    const upkeep = freeStrandedMessages();
    await new Promise((r) => setTimeout(r, 400));
    const other = await claimSessionMessages(T, "desk", "code-k4", [m.id], "t-between");
    go.resolve();
    assert.deepEqual(other.refused, [m.id], "the upkeep waits for the recovery, and gives nothing away meanwhile");
    const got = await recovery;
    assert.ok("made" in got && got.made.id === "run-k4-dead");
    assert.equal(await upkeep, 0);
    assert.deepEqual(readRun(T, "desk", "run-k4-dead")!.sessionMessages!.map((x) => x.id), [m.id]);
    assert.deepEqual((await listSessionMessages(T, "desk", "code-k4")).map((x) => x.run), ["run-k4-dead"]);
    await aged([m.id], "25 hours");
    assert.equal(await freeStrandedMessages(), 0);
  });

  test("a start a day old is given up and its recovery comes after: another turn has the message, so the recovery starts nothing", async () => {
    const { freeStrandedMessages, listSessionMessages } = await sm();
    const { reserveRequest, requestRow, startOnce } = await import("../src/run-requests.ts");
    const { readRun, listRunSummaries } = await import("../../foldrun-core/src/store.ts");
    const m = await send("code-k5");
    killedStart("code-k5", m.id, "run-k5-dead");
    await reserveRequest(T, "desk", "req-k5-late", "run-k5-dead", who("code-k5"));
    await aged([m.id], "25 hours");
    assert.equal(await freeStrandedMessages(), 1);
    const next = await make("code-k5", m.id, "run-k5-next");
    const runs = listRunSummaries(T, "desk").length;
    await assert.rejects(startOnce(T, "desk", "req-k5-late", who("code-k5"), (id) => make("code-k5", m.id, id, "req-k5-late")), /no longer waiting/);
    assert.equal(readRun(T, "desk", "run-k5-dead"), null);
    assert.equal(listRunSummaries(T, "desk").length, runs);
    assert.equal(await requestRow(T, "desk", "req-k5-late"), null, "and holds no request id");
    assert.deepEqual((await listSessionMessages(T, "desk", "code-k5")).map((x) => x.run), [next.id]);
  });

  test("a rename that stopped half way: a run found under the project's other name keeps its message, there or deleted since", async () => {
    const { freeStrandedMessages, listSessionMessages } = await sm();
    const { deleteRun } = await import("../../foldrun-core/src/store.ts");
    const { db } = await import("../src/db.ts");
    const [a, b] = [await send("code-k6"), await send("code-k6")];
    await make("code-k6", a.id, "run-k6-done");
    await make("code-k6", b.id, "run-k6-gone");
    await db()!.query(`UPDATE session_messages SET workspace='desk-renamed' WHERE id = ANY($1)`, [[a.id, b.id]]);
    assert.ok(deleteRun(T, "desk", "run-k6-gone"));
    await aged([a.id, b.id], "25 hours");
    assert.equal(await freeStrandedMessages(), 0);
    assert.deepEqual(await listSessionMessages(T, "desk-renamed", "code-k6", { waiting: true }), []);
  });
}
