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
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    const { db } = await import("../src/db.ts");
    await db()?.query(`DELETE FROM queue WHERE tenant=$1`, [T]);
    await db()?.end();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sm = () => import("../src/session-messages.ts");
  const send = async (context: string) => (await sm()).sendSessionMessage({ tenant: T, workspace: "desk", context, sender: "user:ana", senderName: "Ana", fromContext: "code-a", text: "hello" });
  const lapse = async (id: string) => {
    const { db } = await import("../src/db.ts");
    await db()!.query(`UPDATE session_messages SET claimed_at = now() - interval '11 minutes' WHERE id=$1`, [id]);
  };

  /** Starts a real turn carrying the message, killed at `at`: after the claim, or once bound and about to be recorded. */
  const killedStart = (at: "claimed" | "before-record", context: string, id: string, runId: string) => {
    const src = `
      const { claimSessionMessages, asRunMessage } = await import(${JSON.stringify(new URL("../src/session-messages.ts", import.meta.url).href)});
      const { enqueueFlowRun } = await import(${JSON.stringify(new URL("../src/queue.ts", import.meta.url).href)});
      const { runContext } = await import(${JSON.stringify(new URL("../../foldrun-core/src/conversation.ts", import.meta.url).href)});
      const die = () => { process.kill(process.pid, "SIGKILL"); return new Promise(() => {}); };
      const got = await claimSessionMessages(${JSON.stringify(T)}, "desk", ${JSON.stringify(context)}, [${JSON.stringify(id)}], "claim-killed-${runId}");
      if (got.taken.length !== 1) process.exit(3);
      if (${JSON.stringify(at)} === "claimed") await die();
      await enqueueFlowRun(${JSON.stringify(T)}, "desk", [{ agent: "coder", instruction: "go", group: 1, optional: false }], "adhoc:coder", undefined, [], null, {
        id: ${JSON.stringify(runId)}, conversation: { context: runContext(${JSON.stringify(context)}), input: { text: "go" } },
        sessionMessages: { claim: "claim-killed-${runId}", messages: got.taken.map(asRunMessage) }, beforeAdmit: die });
      process.exit(4);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { env: process.env, encoding: "utf8", timeout: 120_000 });
    assert.equal(r.signal, "SIGKILL", `killed at ${at}: exit ${r.status} ${r.stderr.slice(-800)}`);
  };

  test("killed after the claim: no run exists, so once the claim lapses exactly one later turn gets the message", async () => {
    const { claimSessionMessages } = await sm();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const m = await send("code-k1");
    killedStart("claimed", "code-k1", m.id, "run-k1-aaaa");
    assert.equal(readRun(T, "desk", "run-k1-aaaa"), null);
    assert.deepEqual((await claimSessionMessages(T, "desk", "code-k1", [m.id], "t-soon")).refused, [m.id], "still held");
    await lapse(m.id);
    const two = await Promise.all(["t-1", "t-2"].map((t) => claimSessionMessages(T, "desk", "code-k1", [m.id], t)));
    assert.equal(two.reduce((n, r) => n + r.taken.length, 0), 1, "one turn only");
  });

  test("killed after the bind, before the run's record: no other turn ever gets it; the same start, made again, does", async () => {
    const { claimSessionMessages, bindSessionMessages, freeSessionMessages } = await sm();
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    const m = await send("code-k2");
    killedStart("before-record", "code-k2", m.id, "run-k2-aaaa");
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
}
