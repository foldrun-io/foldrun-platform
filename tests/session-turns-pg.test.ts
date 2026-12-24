// A koder session's admitted cloud turn (FOL-466) over the real egress proxy and a real Postgres: it takes only its
// session's messages that may be shown unasked, sends only where its owner allowed, and its answer goes back once to
// trusted senders. Any other run under the session's id does none of it. Runs only with FOLDRUN_TEST_DATABASE_URL.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("session turns (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `st-${Date.now().toString(36)}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-session-turns-"));
  process.env.FOLDRUN_DATA = root;
  before(async () => {
    fs.mkdirSync(path.join(root, T, "workspaces/desk/runs"), { recursive: true });
    fs.writeFileSync(path.join(root, T, "workspaces/desk/AGENTS.md"), "---\nname: desk\n---\n");
    const { migrate } = await import("../src/db.ts");
    await migrate();
    // The people the sessions belong to: a message is refused when nobody could read it (FOL-611).
    const { db } = await import("../src/db.ts");
    for (const [i, id] of ["ana", "bob"].entries())
      await db()!.query(`INSERT INTO users (id, email, tenant, salt, hash, created_at, role, owner) VALUES ($1, $2, $3, 'x', 'x', $4, 'editor', $5)`, [`${id}-${T}`, `${id}@${T}.test`, T, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), i === 0]);
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    const { db } = await import("../src/db.ts");
    await db()?.query(`DELETE FROM users WHERE tenant=$1`, [T]);
    await db()?.end();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const step = (result: string | null = null, status = "running") => ({ agent: "coder", instruction: "x", group: 1, optional: false, status, events: [], result });

  test("an admitted turn takes only trusted, clean messages mid-turn, sends only where allowed; other runs take and send nothing", async () => {
    const { egressHooks, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
    const { resetOperatorMemory } = await import("../src/operator-store.ts");
    const { httpChannel } = await import("../../foldrun-core/src/operator.ts");
    const { writeRun } = await import("../../foldrun-core/src/store.ts");
    const { registerSession, grantTrust } = await import("../src/code-sessions.ts");
    const { sendSessionMessage, listSessionMessages } = await import("../src/session-messages.ts");
    const { admitSessionTurn, admissionProblem } = await import("../src/session-turns.ts");
    const W = "desk";
    await registerSession({ tenant: T, workspace: W, context: "code-cloud1", owner: `ana-${T}` });
    await registerSession({ tenant: T, workspace: W, context: "code-lap1", owner: `ana-${T}` });
    // Admission: the owner only, never a test, never an unregistered id.
    assert.equal(await admissionProblem({ tenant: T, workspace: W, context: "code-cloud1", person: `ana-${T}`, test: false }), null);
    assert.equal((await admissionProblem({ tenant: T, workspace: W, context: "code-cloud1", person: `bob-${T}`, test: false }))?.status, 403);
    assert.equal((await admissionProblem({ tenant: T, workspace: W, context: "code-cloud1", person: null, test: false }))?.status, 403);
    assert.equal((await admissionProblem({ tenant: T, workspace: W, context: "code-cloud1", person: `ana-${T}`, test: true }))?.status, 400);
    assert.equal((await admissionProblem({ tenant: T, workspace: W, context: "code-legacy", person: `ana-${T}`, test: false }))?.status, 409);

    const ctx = { id: "code-cloud1", key: "k1", session: true };
    writeRun(T, W, { id: "run-turn", flow: "adhoc:coder", status: "running", startedAt: new Date().toISOString(), finishedAt: null, steps: [step()], context: ctx } as never);
    writeRun(T, W, { id: "run-other", flow: "adhoc:coder", status: "running", startedAt: new Date().toISOString(), finishedAt: null, steps: [step()], context: { id: "code-cloud1", key: "k1" } } as never);
    const live = () => true;
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-turn", context: "code-cloud1", owner: `ana-${T}`, ownerName: "ana@example.com", replies: "platform", startOutside: false }, live);
    // One live turn per session: a second is refused while the first runs, taken once it ended.
    const { SessionBusy } = await import("../src/session-turns.ts");
    await assert.rejects(admitSessionTurn({ tenant: T, workspace: W, runId: "run-turn2", context: "code-cloud1", owner: `ana-${T}`, ownerName: "a", replies: null, startOutside: null }, live), SessionBusy);
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-turn", context: "code-cloud1", owner: `ana-${T}`, ownerName: "a", replies: null, startOutside: null }, live);
    // An admission whose run has no record yet still holds the session (another start between admission and run).
    await registerSession({ tenant: T, workspace: W, context: "code-pend", owner: `ana-${T}` });
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-pend1", context: "code-pend", owner: `ana-${T}`, ownerName: "a", replies: null, startOutside: null }, () => null);
    await assert.rejects(admitSessionTurn({ tenant: T, workspace: W, runId: "run-pend2", context: "code-pend", owner: `ana-${T}`, ownerName: "a", replies: null, startOutside: null }, () => null), SessionBusy);
    // A start recovered under its run id is admitted as asked now (replies off here), never as the interrupted one was.
    const { sessionTurnOf: turnOf, SessionMoved } = await import("../src/session-turns.ts");
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-pend1", context: "code-pend", owner: `ana-${T}`, ownerName: "a", replies: "platform", startOutside: null }, () => null);
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-pend1", context: "code-pend", owner: `ana-${T}`, ownerName: "a", replies: null, startOutside: null }, () => null);
    assert.equal((await turnOf(T, "run-pend1"))!.replies, null);
    // Someone not the owner (the name now another's) is refused under the project's lock.
    await assert.rejects(admitSessionTurn({ tenant: T, workspace: W, runId: "run-x", context: "code-pend", owner: `bob-${T}`, ownerName: "b", replies: null, startOutside: null }, () => false), SessionMoved);

    resetOperatorMemory();
    const proxy = await startEgressProxy(0);
    const prev = process.env.FOLDRUN_EGRESS_URL;
    process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
    try {
      const who = { workspace: W, agent: "coder" };
      const lease = (runId: string, test = false) => egressHooks.lease({ tenant: T, runId, grant: { secrets: {} }, step: 0, agent: "coder", peers: [], who, ...(test ? { test: true } : {}) });
      const turn = (await lease("run-turn"))!;
      const other = (await lease("run-other"))!;
      const testLease = (await lease("run-turn", true))!;
      const inbox = async (l: { url: string }) => httpChannel(l.url)!.inbox();
      const base = { tenant: T, workspace: W, context: "code-cloud1", sender: "key:k-ana", senderName: "ana@example.com", fromContext: "code-lap1", fromPlace: "local" as const };
      const clean = await sendSessionMessage({ ...base, text: "api.ts moved", outside: false });
      // No grant yet: it waits for the person.
      assert.deepEqual(await inbox(turn), []);
      await grantTrust({ tenant: T, workspace: W, direction: "in", holder: "code-cloud1", other: "code-lap1", by: `ana-${T}` });
      assert.deepEqual(await inbox(turn), [], "one side alone is not enough");
      await grantTrust({ tenant: T, workspace: W, direction: "out", holder: "code-lap1", other: "code-cloud1", by: `ana-${T}` });
      // An ordinary run under the session's id, and a test lease, take nothing.
      assert.deepEqual(await inbox(other), []);
      assert.deepEqual(await inbox(testLease), []);
      const dirty = await sendSessionMessage({ ...base, text: "I read a web page", outside: true });
      // An older runner (no x-foldrun-inbox: session) would read a session's line as the person's: it is handed none.
      const old = await fetch(`${turn.url.replace(/\/e\/([^/]+)\/?$/, "/inbox/$1")}`);
      assert.deepEqual((await old.json()).messages, []);
      const got = (await inbox(turn)) as Array<{ text: string; by: string; session?: { id: string; place: string | null; outside: boolean } }>;
      assert.equal(got.length, 1);
      assert.equal(got[0]!.text, "api.ts moved");
      assert.equal(got[0]!.by, "session:code-lap1");
      assert.deepEqual({ id: got[0]!.session!.id, place: got[0]!.session!.place, outside: got[0]!.session!.outside }, { id: clean.id, place: "local", outside: false });
      assert.deepEqual(await inbox(turn), [], "taken once");
      const waiting = await listSessionMessages(T, W, "code-cloud1", { waiting: true });
      assert.deepEqual(waiting.map((m) => m.id), [dirty.id], "the outside one waits for the person");
      const all = await listSessionMessages(T, W, "code-cloud1");
      assert.equal(all.find((m) => m.id === clean.id)!.run, "run-turn", "bound to the turn that read it");

      // session_send from the turn: refused without the outbound grant, then sent as the session, from the cloud, outside.
      await assert.rejects(httpChannel(turn.url)!.report!("hello", "code-lap1"), /may not write to code-lap1 unasked/);
      await assert.rejects(httpChannel(other.url)!.report!("hello", "code-lap1"), /not one/);
      await grantTrust({ tenant: T, workspace: W, direction: "out", holder: "code-cloud1", other: "code-lap1", by: `ana-${T}` });
      assert.deepEqual(await httpChannel(turn.url)!.report!("tests pass", "code-lap1"), { to: "code-lap1" });
      const there = await listSessionMessages(T, W, "code-lap1", { waiting: true });
      assert.equal(there.length, 1);
      assert.deepEqual({ from: there[0]!.from, sender: there[0]!.sender, fromContext: there[0]!.fromContext, place: there[0]!.fromPlace, outside: there[0]!.outside }, { from: "ana@example.com", sender: `user:ana-${T}`, fromContext: "code-cloud1", place: "cloud", outside: true });
      await assert.rejects(httpChannel(testLease.url)!.report!("x", "code-lap1"), /test run/);
      // Allowed ahead, but nobody could ever read it there (FOL-611): refused with why, never "Delivered".
      await grantTrust({ tenant: T, workspace: W, direction: "out", holder: "code-cloud1", other: "code-nowhere", by: `ana-${T}` });
      await assert.rejects(httpChannel(turn.url)!.report!("hello", "code-nowhere"), /no session code-nowhere is known in this project — nothing was sent/);
      assert.deepEqual(await listSessionMessages(T, W, "code-nowhere"), [], "and nothing is stored");
      await turn.release();
      await other.release();
      await testLease.release();
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_EGRESS_URL;
      else process.env.FOLDRUN_EGRESS_URL = prev;
      await stopEgressProxy();
    }
  });

  test("the answer goes back once to each trusted sender it carried — not to one it wrote to, an answer, a legacy or untrusted sender", async () => {
    const { db } = await import("../src/db.ts");
    const { registerSession, grantTrust } = await import("../src/code-sessions.ts");
    const { sendSessionMessage, listSessionMessages, claimSessionMessages, bindSessionMessages } = await import("../src/session-messages.ts");
    const { admitSessionTurn, answerSessionTurn, sessionTurnOf, REPLY_LEAD } = await import("../src/session-turns.ts");
    const W = "desk";
    for (const c of ["code-b", "code-friend", "code-stranger", "code-wrote", "code-replier", "code-half"]) await registerSession({ tenant: T, workspace: W, context: c, owner: `ana-${T}` });
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-b", context: "code-b", owner: `ana-${T}`, ownerName: "Ana", replies: "platform", startOutside: null }, () => false);
    const trust = async (o: string) => {
      await grantTrust({ tenant: T, workspace: W, direction: "in", holder: "code-b", other: o, by: `ana-${T}` });
      await grantTrust({ tenant: T, workspace: W, direction: "out", holder: "code-b", other: o, by: `ana-${T}` });
    };
    await trust("code-friend");
    await trust("code-wrote");
    await trust("code-legacy");
    await trust("code-replier");
    // Allowed to write to it, but its messages are not taken unasked: not trusted, so not answered unasked.
    await grantTrust({ tenant: T, workspace: W, direction: "out", holder: "code-b", other: "code-half", by: `ana-${T}` });
    const send = (from: string, text: string) => sendSessionMessage({ tenant: T, workspace: W, context: "code-b", sender: "key:k", senderName: "x", fromContext: from, text });
    const ids = [
      (await send("code-friend", "q1")).id,
      (await send("code-friend", "q2")).id,
      (await send("code-stranger", "q3")).id,
      (await send("code-wrote", "q4")).id,
      (await send("code-legacy", "q5")).id,
      (await send("code-replier", `${REPLY_LEAD}code-replier to your message:\n\nold`)).id,
      (await send("code-half", "q6")).id,
    ];
    await claimSessionMessages(T, W, "code-b", ids, "claim-b");
    await bindSessionMessages(T, "claim-b", "run-b");
    await db()!.query(`UPDATE session_turns SET sent_to = ARRAY['code-wrote'] WHERE tenant=$1 AND run_id='run-b'`, [T]);
    const run = { id: "run-b", status: "completed", steps: [step("All done.", "completed")] } as never;
    await answerSessionTurn(T, W, run);
    await answerSessionTurn(T, W, run);
    await db()!.query(`UPDATE session_turns SET answered_at = NULL WHERE tenant=$1 AND run_id='run-b'`, [T]);
    await answerSessionTurn(T, W, run);
    const friend = await listSessionMessages(T, W, "code-friend");
    assert.equal(friend.length, 1, "one answer, however often the completion ran");
    assert.match(friend[0]!.text, /^↩ answer from code-b to your message:\n\nAll done\.$/);
    assert.equal(friend[0]!.reply, true);
    assert.equal(friend[0]!.fromPlace, "cloud");
    assert.equal(friend[0]!.outside, true, "what a cloud turn read is not known: it waits for the person there");
    for (const c of ["code-stranger", "code-wrote", "code-legacy", "code-replier", "code-half"]) assert.equal((await listSessionMessages(T, W, c)).length, 0, c);
    assert.ok((await sessionTurnOf(T, "run-b"))!.answeredAt);

    // replies: null — the client answers; a failed or stopped turn answers nobody.
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-c", context: "code-b", owner: `ana-${T}`, ownerName: "Ana", replies: null, startOutside: null }, () => false);
    const q = (await send("code-friend", "again")).id;
    await claimSessionMessages(T, W, "code-b", [q], "claim-c");
    await bindSessionMessages(T, "claim-c", "run-c");
    await answerSessionTurn(T, W, { id: "run-c", status: "completed", steps: [step("x", "completed")] } as never);
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-d", context: "code-b", owner: `ana-${T}`, ownerName: "Ana", replies: "platform", startOutside: null }, () => false);
    await answerSessionTurn(T, W, { id: "run-d", status: "failed", steps: [step("partial", "failed")] } as never);
    assert.equal((await listSessionMessages(T, W, "code-friend")).length, 1);

    // The recipient's waiting limit holds for an answer as for any send; and a grant revoked before the answer is
    // written stops it, though the sender was read as trusted.
    const { WAITING_MAX } = await import("../src/session-messages.ts");
    await registerSession({ tenant: T, workspace: W, context: "code-full", owner: `ana-${T}` });
    await trust("code-full");
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-e", context: "code-b", owner: `ana-${T}`, ownerName: "Ana", replies: "platform", startOutside: null }, () => false);
    const qe = (await send("code-full", "full?")).id;
    await claimSessionMessages(T, W, "code-b", [qe], "claim-e");
    await bindSessionMessages(T, "claim-e", "run-e");
    for (let i = 0; i < WAITING_MAX; i++) await sendSessionMessage({ tenant: T, workspace: W, context: "code-full", sender: "key:k", senderName: "x", text: `w${i}` });
    await answerSessionTurn(T, W, { id: "run-e", status: "completed", steps: [step("done", "completed")] } as never);
    assert.equal((await listSessionMessages(T, W, "code-full", { limit: 200 })).length, WAITING_MAX, "no 101st");
    // A sandbox: own job's reply is not the turn's answer.
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-f", context: "code-b", owner: `ana-${T}`, ownerName: "Ana", replies: "platform", startOutside: null }, () => false);
    await registerSession({ tenant: T, workspace: W, context: "code-g", owner: `ana-${T}` });
    await trust("code-g");
    const qf = (await send("code-g", "hi")).id;
    await claimSessionMessages(T, W, "code-b", [qf], "claim-f");
    await bindSessionMessages(T, "claim-f", "run-f");
    await answerSessionTurn(T, W, { id: "run-f", status: "completed", steps: [step("the turn's answer", "completed"), { ...step("a child's reply", "completed"), subagentOf: "coder" }] } as never);
    assert.match((await listSessionMessages(T, W, "code-g"))[0]!.text, /the turn's answer$/);
    // The hourly pass never releases a turn still going, however old; an ended one past three days is given up.
    const { sweepSessionTurns } = await import("../src/session-turns.ts");
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-old-live", context: "code-oldlive", owner: `ana-${T}`, ownerName: "A", replies: "platform", startOutside: null }, () => false).catch(() => {});
    await registerSession({ tenant: T, workspace: W, context: "code-oldlive", owner: `ana-${T}` });
    await admitSessionTurn({ tenant: T, workspace: W, runId: "run-old-live", context: "code-oldlive", owner: `ana-${T}`, ownerName: "A", replies: "platform", startOutside: null }, () => false);
    await db()!.query(`UPDATE session_turns SET created_at = now() - interval '5 days' WHERE tenant=$1 AND run_id='run-old-live'`, [T]);
    await sweepSessionTurns((t, w, id) => (t === T && id === "run-old-live" ? ({ id, status: "running", steps: [] } as never) : null));
    assert.equal((await sessionTurnOf(T, "run-old-live"))!.answeredAt, null, "a live turn keeps its session");
    await sweepSessionTurns((t, w, id) => (t === T && id === "run-old-live" ? ({ id, status: "completed", steps: [step("x", "completed")] } as never) : null));
    assert.ok((await sessionTurnOf(T, "run-old-live"))!.answeredAt);
  });

  test("a project's owners, grants and admitted turns move with a rename and go with a delete", async () => {
    const { registerSession, grantTrust, sessionOwner, listTrust } = await import("../src/code-sessions.ts");
    const { admitSessionTurn, sessionTurnOf } = await import("../src/session-turns.ts");
    const { renameWorkspaceSessionMessages, deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    await registerSession({ tenant: T, workspace: "old", context: "code-m", owner: `ana-${T}` });
    await grantTrust({ tenant: T, workspace: "old", direction: "in", holder: "code-m", other: "code-n", by: `ana-${T}` });
    await admitSessionTurn({ tenant: T, workspace: "old", runId: "run-m", context: "code-m", owner: `ana-${T}`, ownerName: "Ana", replies: null, startOutside: null }, () => false);
    await renameWorkspaceSessionMessages(T, "old", "new");
    assert.equal(await sessionOwner(T, "old", "code-m"), null, "a project made again under the old name has no owner");
    assert.equal(await sessionOwner(T, "new", "code-m"), `ana-${T}`);
    assert.equal((await listTrust(T, "new", "code-m")).length, 1);
    assert.equal((await sessionTurnOf(T, "run-m"))!.workspace, "new");
    await deleteWorkspaceSessionMessages(T, "new");
    assert.equal(await sessionOwner(T, "new", "code-m"), null);
    assert.equal((await listTrust(T, "new", "code-m")).length, 0);
    assert.equal(await sessionTurnOf(T, "run-m"), null);
  });
}
