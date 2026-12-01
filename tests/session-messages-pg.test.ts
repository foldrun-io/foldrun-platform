// Session messages on Postgres (session-messages.ts): send, list, claim by
// one turn only, bind, free, a lapsed claim, the waiting cap, deletes.
// Runs only when a database is offered:
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun npm test
//
// The table comes from the migrations (drizzle/0067).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("pg session messages (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `sm-${Date.now().toString(36)}`;
  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    await deleteTenantSessionMessages(`${T}-b`);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });
  const sm = () => import("../src/session-messages.ts");
  const send = async (context: string, text: string, workspace = "desk", tenant = T) =>
    (await sm()).sendSessionMessage({ tenant, workspace, context, sender: "user:ana", senderName: "Ana", fromContext: "code-a", text });

  test("a message waits for its conversation only; listed oldest first", async () => {
    const a = await send("code-b", "first");
    const b = await send("code-b", "second");
    await send("code-c", "not yours");
    await send("code-b", "other project", "desk2");
    await send("code-b", "other account", "desk", `${T}-b`);
    const { listSessionMessages } = await sm();
    const waiting = await listSessionMessages(T, "desk", "code-b", { waiting: true });
    assert.deepEqual(waiting.map((m) => m.id), [a.id, b.id]);
    assert.equal(waiting[0]!.from, "Ana");
    assert.equal(waiting[0]!.fromContext, "code-a");
    assert.equal(waiting[0]!.run, undefined);
  });

  test("the thread between two conversations, both ways, oldest first; what one sent (FOL-307)", async () => {
    const { sendSessionMessage, listSessionThread, listSentSessionMessages } = await sm();
    const say = (context: string, fromContext: string, text: string, workspace = "desk") =>
      sendSessionMessage({ tenant: T, workspace, context, sender: "user:ana", senderName: "Ana", fromContext, text });
    const a1 = await say("th-y", "th-x", "x asks y");
    const b1 = await say("th-x", "th-y", "y answers x");
    await say("th-z", "th-x", "x tells z");
    await say("th-x", "th-z", "z tells x");
    await say("th-y", "th-x", "another project", "desk2");
    const a2 = await say("th-y", "th-x", "x again");
    const fromX = await listSessionThread(T, "desk", "th-x", "th-y");
    assert.deepEqual(fromX.map((m) => [m.id, m.direction]), [[a1.id, "out"], [b1.id, "in"], [a2.id, "out"]]);
    const fromY = await listSessionThread(T, "desk", "th-y", "th-x");
    assert.deepEqual(fromY.map((m) => [m.id, m.direction]), [[a1.id, "in"], [b1.id, "out"], [a2.id, "in"]]);
    assert.deepEqual((await listSessionThread(T, "desk", "th-x", "th-y", { limit: 2 })).map((m) => m.id), [b1.id, a2.id], "the newest, oldest first");
    const sent = await listSentSessionMessages(T, "desk", "th-x");
    assert.deepEqual(sent.map((m) => [m.text, m.context]), [["x asks y", "th-y"], ["x tells z", "th-z"], ["x again", "th-y"]]);
  });

  test("claim: one turn takes a message; a second claim of it is refused; bind makes it the run's; free puts it back", async () => {
    const { claimSessionMessages, bindSessionMessages, freeSessionMessages, listSessionMessages } = await sm();
    const m1 = await send("code-d", "one");
    const m2 = await send("code-d", "two");
    const other = await send("code-e", "elsewhere");
    const [x, y] = await Promise.all([
      claimSessionMessages(T, "desk", "code-d", [m1.id, m2.id, other.id, "sm-nope"], "tok-x"),
      claimSessionMessages(T, "desk", "code-d", [m1.id], "tok-y"),
    ]);
    const takenTotal = x.taken.length + y.taken.length;
    assert.equal(takenTotal, 2, "each message is taken once, by one turn");
    assert.ok(x.refused.includes(other.id), "another conversation's message is refused");
    assert.ok(x.refused.includes("sm-nope"));
    assert.deepEqual(await listSessionMessages(T, "desk", "code-d", { waiting: true }), [], "claimed ones do not wait");
    await bindSessionMessages(T, "tok-x", "run-x");
    await freeSessionMessages(T, "tok-y");
    const all = await listSessionMessages(T, "desk", "code-d");
    for (const m of all) {
      if (x.taken.some((t) => t.id === m.id)) {
        assert.equal(m.run, "run-x");
        assert.ok(m.usedAt);
      }
    }
    // A freed claim (tok-y's, if it took m1) waits again; a bound one never is freed.
    await freeSessionMessages(T, "tok-x");
    const waitingAgain = await listSessionMessages(T, "desk", "code-d", { waiting: true });
    assert.deepEqual(waitingAgain.map((m) => m.id), y.taken.map((m) => m.id));
  });

  test("free by ids puts back only those; a bound claim is freed only with bound (its run was undone); claimedRunOf names the run", async () => {
    const { claimSessionMessages, bindSessionMessages, freeSessionMessages, listSessionMessages, claimedRunOf } = await sm();
    const a = await send("code-i", "a");
    const b = await send("code-i", "b");
    await claimSessionMessages(T, "desk", "code-i", [a.id, b.id], "tok-i");
    await freeSessionMessages(T, "tok-i", { ids: [b.id] });
    assert.deepEqual((await listSessionMessages(T, "desk", "code-i", { waiting: true })).map((m) => m.id), [b.id], "only the one that did not fit waits again");
    assert.equal(await claimedRunOf(T, "tok-i"), null);
    await bindSessionMessages(T, "tok-i", "run-i");
    assert.equal(await claimedRunOf(T, "tok-i"), "run-i");
    await freeSessionMessages(T, "tok-i");
    assert.equal((await listSessionMessages(T, "desk", "code-i", { waiting: true })).length, 1, "bound: a plain free leaves it the run's");
    await freeSessionMessages(T, "tok-i", { bound: true });
    assert.deepEqual((await listSessionMessages(T, "desk", "code-i", { waiting: true })).map((m) => m.id), [a.id, b.id], "the run was undone: both wait again");
  });

  test("bind refuses when a lapsed claim lost a message to another turn", async () => {
    const { claimSessionMessages, bindSessionMessages, ClaimLost } = await sm();
    const { db } = await import("../src/db.ts");
    const a = await send("code-j", "a");
    const b = await send("code-j", "b");
    await claimSessionMessages(T, "desk", "code-j", [a.id, b.id], "tok-slow");
    await db()!.query(`UPDATE session_messages SET claimed_at = now() - interval '11 minutes' WHERE id=$1`, [b.id]);
    const other = await claimSessionMessages(T, "desk", "code-j", [b.id], "tok-fast");
    assert.deepEqual(other.taken.map((m) => m.id), [b.id]);
    await assert.rejects(bindSessionMessages(T, "tok-slow", "run-slow", 2), ClaimLost);
  });

  test("a claim neither bound nor freed lapses after 10 minutes", async () => {
    const { claimSessionMessages, listSessionMessages } = await sm();
    const { db } = await import("../src/db.ts");
    const m = await send("code-f", "stuck");
    await claimSessionMessages(T, "desk", "code-f", [m.id], "tok-dead");
    assert.equal((await listSessionMessages(T, "desk", "code-f", { waiting: true })).length, 0);
    await db()!.query(`UPDATE session_messages SET claimed_at = now() - interval '11 minutes' WHERE id=$1`, [m.id]);
    assert.deepEqual((await listSessionMessages(T, "desk", "code-f", { waiting: true })).map((x) => x.id), [m.id]);
    const again = await claimSessionMessages(T, "desk", "code-f", [m.id], "tok-live");
    assert.deepEqual(again.taken.map((x) => x.id), [m.id]);
  });

  test("at most WAITING_MAX wait for one conversation; text is checked", async () => {
    const { WAITING_MAX, TooManyWaiting, messageTextProblem } = await sm();
    const { db } = await import("../src/db.ts");
    // Fill to the cap in one statement, then one more is refused.
    await db()!.query(
      `INSERT INTO session_messages (id, tenant, workspace, context_key, context_id, sender, sender_name, text)
       SELECT 'sm-fill-' || g, $1, 'desk', $2, 'code-g', 'user:ana', 'Ana', 'x' FROM generate_series(1, $3) g`,
      [T, (await import("../../foldrun-core/src/conversation.ts")).contextKey("code-g"), WAITING_MAX],
    );
    await assert.rejects(send("code-g", "one too many"), TooManyWaiting);
    assert.match(messageTextProblem("") ?? "", /non-empty/);
    assert.match(messageTextProblem("x".repeat(5000)) ?? "", /at most/);
    assert.equal(messageTextProblem("fine"), null);
  });

  test("deleting a project deletes its messages; renaming one moves them", async () => {
    const { deleteWorkspaceSessionMessages, listSessionMessages } = await sm();
    await send("code-h", "to go", "gone");
    await deleteWorkspaceSessionMessages(T, "gone");
    assert.deepEqual(await listSessionMessages(T, "gone", "code-h"), []);
    // A send checks the project under the lock a delete holds: gone, refused.
    await assert.rejects(
      (await sm()).sendSessionMessage({ tenant: T, workspace: "gone", context: "code-h", sender: "user:ana", senderName: "Ana", text: "late", stillThere: () => false }),
      (e: Error & { status?: number }) => e.status === 404,
    );
    assert.deepEqual(await listSessionMessages(T, "gone", "code-h"), []);
    const { renameWorkspaceSessionMessages } = await sm();
    await send("code-h", "moves", "old-name");
    await renameWorkspaceSessionMessages(T, "old-name", "new-name");
    assert.deepEqual(await listSessionMessages(T, "old-name", "code-h"), []);
    assert.deepEqual((await listSessionMessages(T, "new-name", "code-h")).map((m) => m.text), ["moves"]);
    // The folder's own change failing rolls the messages back.
    await assert.rejects(renameWorkspaceSessionMessages(T, "new-name", "third", async () => { throw new Error("folder would not move"); }), /would not move/);
    assert.deepEqual((await listSessionMessages(T, "new-name", "code-h")).map((m) => m.text), ["moves"], "still under the name the folder kept");
    const { deleteWorkspaceSessionMessages: del } = await sm();
    await assert.rejects(del(T, "new-name", async () => { throw new Error("store down"); }), /store down/);
    assert.equal((await listSessionMessages(T, "new-name", "code-h")).length, 0, "messages go before the folder: a delete that then fails has still removed them");
  });

  test("hold and use (FOL-236): a turn on a computer holds what its person said yes to — no other turn takes it; used once it reached the model, freed if it did not", async () => {
    const { holdSessionMessages, spendHeldSessionMessages, freeHeldSessionMessages, claimSessionMessages, listSessionMessages } = await sm();
    const a = await send("code-t", "one");
    const b = await send("code-t", "two");
    const held = await holdSessionMessages(T, "desk", "code-t", [a.id, b.id, "sm-none"], "lt-1");
    assert.deepEqual(held.taken.map((m) => m.id), [a.id, b.id]);
    assert.deepEqual(held.refused, ["sm-none"]);
    assert.deepEqual((await claimSessionMessages(T, "desk", "code-t", [a.id], "tok-cloud")).refused, [a.id], "a cloud turn cannot take a held one");
    assert.equal(await spendHeldSessionMessages(T, "other", "code-t", "lt-1"), 0, "not through another project");
    assert.equal(await spendHeldSessionMessages(T, "desk", "code-x", "lt-1"), 0, "nor another conversation");
    assert.equal(await spendHeldSessionMessages(T, "desk", "code-t", "lt-1"), 2);
    const used = (await listSessionMessages(T, "desk", "code-t")).find((m) => m.id === a.id)!;
    assert.equal(used.usedLocally, true);
    assert.equal(used.run, undefined, "no run id is made up");
    assert.ok(used.usedAt);
    assert.equal(await freeHeldSessionMessages(T, "desk", "code-t", "lt-1"), 0);
    assert.deepEqual(await listSessionMessages(T, "desk", "code-t", { waiting: true }), [], "a used one is not freed back");
    const c = await send("code-t", "three");
    await holdSessionMessages(T, "desk", "code-t", [c.id], "lt-2");
    assert.equal(await freeHeldSessionMessages(T, "other", "code-t", "lt-2"), 0, "not through another project");
    assert.equal(await freeHeldSessionMessages(T, "desk", "code-t", "lt-2"), 1);
    assert.deepEqual((await listSessionMessages(T, "desk", "code-t", { waiting: true })).map((m) => m.id), [c.id], "a turn that never reached the model frees them");
  });


  test("the upgrade records every id messages used before owners as legacy, with core's key (FOL-461, migration 0082)", async () => {
    const fs = await import("node:fs");
    const { db } = await import("../src/db.ts");
    const { contextKey } = await import("../../foldrun-core/src/conversation.ts");
    const { sendSessionMessage } = await sm();
    const odd = `old"one\\${Date.now().toString(36)}`;
    await sendSessionMessage({ tenant: T, workspace: "lg", context: "old-to", sender: "user:ana", senderName: "Ana", fromContext: odd, text: "before owners" });
    const sql = fs.readFileSync(new URL("../drizzle/0083_session_owners.sql", import.meta.url), "utf8")
      .split("--> statement-breakpoint").map((x) => x.trim()).find((x) => /^(--[^\n]*\n)*INSERT INTO "session_legacy"/.test(x));
    assert.ok(sql, "the backfill is in the migration");
    await db()!.query(`DELETE FROM session_legacy WHERE tenant=$1`, [T]);
    await db()!.query(sql!);
    const got = (await db()!.query(`SELECT context_key, context_id FROM session_legacy WHERE tenant=$1 AND workspace='lg' ORDER BY context_id`, [T])).rows;
    assert.deepEqual(got.map((r: any) => [r.context_id, r.context_key]).sort(), [[odd, contextKey(odd)], ["old-to", contextKey("old-to")]].sort());
    await db()!.query(`DELETE FROM session_legacy WHERE tenant=$1`, [T]);
  });
  test("taken in without asking is one condition, read by the waiting list and enforced in the claim's own statement: enforcing, granted in, granted out, clean (FOL-461, Codex)", async () => {
    const own = await import("../src/session-owners.ts");
    const { sendSessionMessage, listSessionMessages, claimSessionMessages, holdSessionMessages, freeSessionMessages } = await sm();
    const W = "admit";
    const base = { tenant: T, workspace: W, owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const };
    await own.registerSession({ ...base, context: "code-in", enforces: true });
    await own.registerSession({ ...base, context: "code-from", enforces: true });
    const grant = (context: string, other: string, direction: "in" | "out", on: boolean) => own.setTrust({ tenant: T, workspace: W, context, other, direction, by: "user:ana", on });
    await grant("code-in", "code-from", "in", true);
    await grant("code-from", "code-in", "out", true);
    const say = (text: string, outside = false) => sendSessionMessage({ tenant: T, workspace: W, context: "code-in", sender: "user:ana", senderName: "Ana", fromContext: "code-from", outside, checkOutbound: true, text });
    const clean = await say("clean");
    const dirty = await say("read the web", true);
    const asked = await sendSessionMessage({ tenant: T, workspace: W, context: "code-in", sender: "user:bo", senderName: "Bo", text: "no session" });
    const admit = async () => Object.fromEntries((await listSessionMessages(T, W, "code-in", { waiting: true })).map((m) => [m.id, m.autoAdmit]));
    assert.deepEqual(await admit(), { [clean.id]: true, [dirty.id]: false, [asked.id]: false }, "the list says it");
    let n = 0;
    const claim = (ids: string[], trusted: string[], allOrNone = true) => claimSessionMessages(T, W, "code-in", ids, `claim-admit-${++n}`, { trusted, allOrNone });
    // All four hold: taken.
    const ok = await claim([clean.id, asked.id], [clean.id]);
    assert.deepEqual([ok.taken.map((m) => m.id).sort(), ok.refused, ok.untrusted], [[clean.id, asked.id].sort(), [], []]);
    await freeSessionMessages(T, `claim-admit-${n}`);
    // Outside content: never by a grant; all or none takes nothing, the one said yes to waits too.
    const out = await claim([dirty.id, asked.id], [dirty.id]);
    assert.deepEqual([out.taken, out.untrusted], [[], [dirty.id]]);
    // The receiving session no longer keeps the rules, its grant still on: refused (the two read together).
    await own.registerSession({ ...base, context: "code-in", enforces: false });
    assert.equal((await admit())[clean.id], false);
    assert.deepEqual((await claim([clean.id], [clean.id])).untrusted, [clean.id]);
    await own.registerSession({ ...base, context: "code-in", enforces: true });
    // The in grant taken back: refused; a hold (a turn on a computer) takes the rest and leaves it out.
    await grant("code-in", "code-from", "in", false);
    assert.deepEqual((await claim([clean.id], [clean.id])).untrusted, [clean.id]);
    const held = await holdSessionMessages(T, W, "code-in", [clean.id, asked.id], "lt-admit-hold", { trusted: [clean.id] });
    assert.deepEqual([held.taken.map((m) => m.id), held.refused, held.untrusted], [[asked.id], [], [clean.id]]);
    await freeSessionMessages(T, "lt-admit-hold");
    // The same message, not named trusted (its person said yes): taken.
    const yes = await claim([clean.id], []);
    assert.deepEqual(yes.taken.map((m) => m.id), [clean.id]);
    await freeSessionMessages(T, `claim-admit-${n}`);
    // The out grant taken back after it was sent: what it was sent with stands (outbound_granted), the in grant
    // decides now; given again, it is taken.
    await grant("code-in", "code-from", "in", true);
    assert.deepEqual((await claim([clean.id], [clean.id])).taken.map((m) => m.id), [clean.id]);
    // In another turn now, and its grant then taken back: refused (taken), never "left waiting" (Codex round 16).
    await grant("code-in", "code-from", "in", false);
    const late = await claim([clean.id, asked.id], [clean.id], false);
    assert.deepEqual([late.refused, late.untrusted], [[clean.id], []]);
    await freeSessionMessages(T, `claim-admit-${n}`);
    // Whether the client keeps the rules and its grants, read in one statement for the handoff's check.
    await grant("code-in", "code-from", "in", true);
    assert.deepEqual(await own.trustAndEnforces(T, W, "code-in").then((k) => k && [k.enforces, k.trust.map((g) => [g.other, g.direction])]), [true, [["code-from", "in"]]]);
    await own.registerSession({ ...base, context: "code-in", enforces: false });
    assert.equal((await own.trustAndEnforces(T, W, "code-in"))?.enforces, false);
    assert.deepEqual(await own.trustAndEnforces(T, W, "code-nobody"), null, "not registered");
    assert.deepEqual((await own.trustAndEnforces(T, W, "code-from"))?.trust.map((g) => g.direction), ["out"]);
    const { db } = await import("../src/db.ts");
    for (const t of ["session_trust", "code_sessions", "session_messages"]) await db()!.query(`DELETE FROM ${t} WHERE tenant=$1 AND workspace=$2`, [T, W]);
  });
  test("a project gone under its lock gets no owner, legacy mark or grant (FOL-461, Codex)", async () => {
    const own = await import("../src/session-owners.ts");
    const gone = () => false;
    const base = { tenant: T, workspace: "gone", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await assert.rejects(own.registerSession({ ...base, context: "code-g1", stillThere: gone }), (e: any) => e.status === 404);
    await assert.rejects(own.markSessionUsed(T, "gone", "code-g2", gone), (e: any) => e.status === 404);
    await own.registerSession({ ...base, context: "code-g3" });
    await assert.rejects(own.setTrust({ tenant: T, workspace: "gone", context: "code-g3", other: "code-g1", direction: "in", by: "user:ana", on: true, stillThere: gone }), (e: any) => e.status === 404);
    assert.equal(await own.ownerOf(T, "gone", "code-g1"), null);
    assert.equal(await own.hasHistory(T, "gone", "code-g2"), false, "not marked legacy");
    assert.deepEqual(await own.listTrust(T, "gone", "code-g3"), []);
    // A rename holds the lock alone: a registration waits for it, then finds the old name gone.
    const { renameWorkspaceSessionMessages } = await sm();
    let there = true;
    let reg: Promise<unknown> | undefined;
    await renameWorkspaceSessionMessages(T, "gone", "moved", async () => {
      reg = own.registerSession({ ...base, context: "code-g4", stillThere: () => there });
      await new Promise((r) => setTimeout(r, 200));
      there = false;
    });
    await assert.rejects(reg!, (e: any) => e.status === 404);
    assert.equal(await own.ownerOf(T, "gone", "code-g4"), null);
    assert.ok(await own.ownerOf(T, "moved", "code-g3"), "what was there moved with it");
  });
  test("an automatic send and a revocation of its out grant have one order: the send waits for the revocation, then is refused (FOL-461, Codex)", async () => {
    const own = await import("../src/session-owners.ts");
    const { sendSessionMessage, listSessionMessages } = await sm();
    const { db } = await import("../src/db.ts");
    const base = { tenant: T, workspace: "race", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await own.registerSession({ ...base, context: "code-r1" });
    await own.registerSession({ ...base, context: "code-r2" });
    await own.setTrust({ tenant: T, workspace: "race", context: "code-r1", other: "code-r2", direction: "out", by: "user:ana", on: true });
    // A revocation under way: its UPDATE holds the grant's row, not yet committed.
    const revoker = await db()!.connect();
    try {
      await revoker.query("BEGIN");
      await revoker.query(`UPDATE session_trust SET revoked_at=now() WHERE tenant=$1 AND workspace='race' AND direction='out' AND revoked_at IS NULL`, [T]);
      let settled = false;
      const sending = sendSessionMessage({ tenant: T, workspace: "race", context: "code-r2", sender: "user:ana", senderName: "Ana", fromContext: "code-r1", requireOutbound: true, text: "auto answer" }).finally(() => (settled = true));
      sending.catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(settled, false, "the send waits on the grant's row");
      await revoker.query("COMMIT");
      await assert.rejects(sending, /may not write to code-r2 unasked/);
    } finally {
      revoker.release();
    }
    assert.deepEqual(await listSessionMessages(T, "race", "code-r2"), [], "nothing stored after the grant went");
  });
  test("a turn admitted after its project was deleted writes nothing: no legacy mark, refused 404 (FOL-461, Codex round 30 #4)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const own = await import("../src/session-owners.ts");
    const { tx, db } = await import("../src/db.ts");
    const prev = process.env.FOLDRUN_DATA;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-admit-"));
    process.env.FOLDRUN_DATA = root;
    try {
      const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
      fs.mkdirSync(workspaceDir(T, "admit-there"), { recursive: true });
      await tx((t) => own.admitTurnIn(t, T, "admit-there", "code-k1", null, 0));
      const legacy = async (ws: string, id: string) => (await db()!.query(`SELECT 1 FROM session_legacy WHERE tenant=$1 AND workspace=$2 AND context_id=$3`, [T, ws, id])).rowCount;
      assert.equal(await legacy("admit-there", "code-k1"), 1, "there: an unregistered id is marked legacy");
      // The delete won: the folder is gone before admission takes the project's lock.
      await assert.rejects(tx((t) => own.admitTurnIn(t, T, "admit-gone", "code-d1", null, 0)), (e: any) => e instanceof own.ProjectGone && e.status === 404);
      assert.equal(await legacy("admit-gone", "code-d1"), 0, "nothing a project made again under the name would inherit");
      // Deleted and made again under the name before the start was admitted (Codex round 31 #3): the folder is there,
      // but the name's epoch moved on with the delete — refused, and nothing marked in the new project.
      fs.mkdirSync(workspaceDir(T, "admit-again"), { recursive: true });
      const { projectEpoch, CLOSE_WORKSPACE_SESSIONS_SQL } = own;
      const before = await projectEpoch(T, "admit-again");
      await db()!.query(CLOSE_WORKSPACE_SESSIONS_SQL, [T, "admit-again"]);
      assert.equal(await projectEpoch(T, "admit-again"), before + 1);
      await assert.rejects(tx((t) => own.admitTurnIn(t, T, "admit-again", "code-a1", null, before)), (e: any) => e instanceof own.ProjectGone);
      assert.equal(await legacy("admit-again", "code-a1"), 0, "no legacy mark in the project made again");
      await tx((t) => own.admitTurnIn(t, T, "admit-again", "code-a1", null, before + 1));
      assert.equal(await legacy("admit-again", "code-a1"), 1, "a start read after it is admitted");
      // Recovery ended the turn while its start waited (Codex round 31 #2): not admitted, nothing marked.
      const { writeRun } = await import("../../foldrun-core/src/store.ts");
      writeRun(T, "admit-there", { id: "run-ended", flow: "f", tags: [], status: "failed", startedAt: new Date().toISOString(), finishedAt: null, steps: [] } as never);
      await assert.rejects(tx((t) => own.admitTurnIn(t, T, "admit-there", "code-k9", null, 0, "run-ended")), (e: any) => e instanceof own.TurnEnded);
      assert.equal(await legacy("admit-there", "code-k9"), 0);
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  test("a send holds its sender's enforcement until it commits: a heartbeat turning it off waits for the send (FOL-461, Codex round 30 #6)", async () => {
    const own = await import("../src/session-owners.ts");
    const { sendSessionMessage, listSessionMessages } = await sm();
    const { db } = await import("../src/db.ts");
    const base = { tenant: T, workspace: "hold", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await own.registerSession({ ...base, context: "code-h1" });
    await own.registerSession({ ...base, context: "code-h2" });
    const reg = (await own.ownerOf(T, "hold", "code-h1"))!.reg;
    await own.setTrust({ tenant: T, workspace: "hold", context: "code-h1", other: "code-h2", direction: "out", by: "user:ana", on: true });
    // The grant's row held elsewhere: the send stops after reading its sender, before reading the grant.
    const holder = await db()!.connect();
    const beat = await db()!.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM session_trust WHERE tenant=$1 AND workspace='hold' AND direction='out' FOR UPDATE`, [T]);
      const sending = sendSessionMessage({ tenant: T, workspace: "hold", context: "code-h2", sender: "user:ana", senderName: "Ana", fromContext: "code-h1", fromReg: reg, claimsClean: true, text: "clean" });
      sending.catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
      // A heartbeat saying it no longer enforces, while the send is between its two reads: it must wait.
      await beat.query("BEGIN");
      await beat.query("SET LOCAL lock_timeout = '300ms'");
      await assert.rejects(beat.query(`UPDATE code_sessions SET enforces=false WHERE tenant=$1 AND workspace='hold'`, [T]), /lock timeout/);
      await beat.query("ROLLBACK");
      await holder.query("COMMIT");
      const sent = await sending;
      assert.equal(sent.outside, false, "enforcing when sent, and still so at commit");
    } finally {
      holder.release();
      beat.release();
    }
    assert.equal((await listSessionMessages(T, "hold", "code-h2")).length, 1);
  });
  test("a grant checked against sessions that were replaced meanwhile (the project deleted and made again under its name) writes nothing; checked against the ones there, it is written (FOL-461, Codex)", async () => {
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages } = await sm();
    const base = { tenant: T, workspace: "again", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await own.registerSession({ ...base, context: "code-a1" });
    await own.registerSession({ ...base, context: "code-a2" });
    const was = (r: any) => ({ reg: r.reg });
    const old1 = was(await own.ownerOf(T, "again", "code-a1"));
    const old2 = was(await own.ownerOf(T, "again", "code-a2"));
    // Gone, and made again under the same name: the same ids, registered anew.
    await deleteWorkspaceSessionMessages(T, "again", async () => {});
    await new Promise((r) => setTimeout(r, 5));
    await own.registerSession({ ...base, context: "code-a1" });
    await own.registerSession({ ...base, context: "code-a2" });
    const grant = (expect: any, on = true) => own.setTrust({ tenant: T, workspace: "again", context: "code-a1", other: "code-a2", direction: "in", by: "user:ana", on, expect });
    const now1 = was(await own.ownerOf(T, "again", "code-a1"));
    const now2 = was(await own.ownerOf(T, "again", "code-a2"));
    await assert.rejects(grant({ session: old1, other: old2 }), (e: any) => e.status === 409 && /code-a1 changed meanwhile/.test(e.message));
    await assert.rejects(grant({ session: now1, other: old2 }), (e: any) => e.status === 409 && /code-a2 changed meanwhile/.test(e.message), "the session it names too");
    await assert.rejects(grant({ session: { reg: "reg-other-owner-1" }, other: now2 }), (e: any) => e.status === 409, "another registration");
    assert.notEqual(old1.reg, now1.reg, "a registration made again has its own id, even in the same millisecond");
    assert.deepEqual(await own.listTrust(T, "again", "code-a1"), [], "nothing written");
    await grant({ session: now1, other: now2 });
    assert.equal((await own.listTrust(T, "again", "code-a1")).length, 1, "written against the sessions there");
    // Taking it back checks this session only; an old one still writes nothing.
    await assert.rejects(grant({ session: old1, other: null }, false), (e: any) => e.status === 409);
    assert.equal((await own.listTrust(T, "again", "code-a1")).length, 1);
    await grant({ session: now1, other: null }, false);
    assert.deepEqual(await own.listTrust(T, "again", "code-a1"), []);
  });
  test("a private read or claim is guarded by the registration the caller was checked on, in its own statement: a project made again gives the old owner nothing and holds nothing (FOL-461, Codex)", async () => {
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages, sendSessionMessage, listSessionMessages, listSentSessionMessages, listSessionThread, claimSessionMessages } = await sm();
    const base = { tenant: T, workspace: "reg", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await own.registerSession({ ...base, context: "code-r1" });
    await own.registerSession({ ...base, context: "code-r2" });
    const r1 = (await own.ownerOf(T, "reg", "code-r1"))!.reg;
    const r2 = (await own.ownerOf(T, "reg", "code-r2"))!.reg;
    const say = (context: string, fromContext: string, fromReg: string | null, text: string) => sendSessionMessage({ tenant: T, workspace: "reg", context, sender: "user:ana", senderName: "Ana", fromContext, fromReg, text });
    const m1 = await say("code-r1", "code-r2", r2, "to r1");
    await say("code-r2", "code-r1", r1, "to r2");
    // The registration it was checked on: everything is read, and a claim holds.
    assert.equal((await listSessionMessages(T, "reg", "code-r1", { reg: r1 })).length, 1);
    assert.equal((await listSentSessionMessages(T, "reg", "code-r1", { reg: r1 })).length, 1);
    assert.equal((await listSessionThread(T, "reg", "code-r1", "code-r2", { reg: r1 })).length, 2);
    // Another registration, or "nobody's" for a registered id: nothing.
    for (const wrong of ["reg-not-this-one-0000", null]) {
      assert.equal((await listSessionMessages(T, "reg", "code-r1", { reg: wrong })).length, 0, `list ${wrong}`);
      assert.equal((await listSentSessionMessages(T, "reg", "code-r1", { reg: wrong })).length, 0, `sent ${wrong}`);
      assert.equal((await listSessionThread(T, "reg", "code-r1", "code-r2", { reg: wrong })).length, 0, `thread ${wrong}`);
      const c = await claimSessionMessages(T, "reg", "code-r1", [m1.id], `lt-${"a".repeat(24)}`, { reg: wrong });
      assert.deepEqual([c.taken.length, c.untrusted.length], [0, 0], `claim ${wrong} takes nothing`);
    }
    assert.equal((await listSessionMessages(T, "reg", "code-r1", { waiting: true })).length, 1, "no guard asked: as before; and the wrong claims left no hold");
    const held = await claimSessionMessages(T, "reg", "code-r1", [m1.id], `lt-${"b".repeat(24)}`, { reg: r1 });
    assert.equal(held.taken.length, 1, "the right registration holds");
    // A session nobody registered: guarded as "nobody's" until someone registers it.
    await say("code-r1", "code-r2", r2, "again");
    assert.equal((await listSessionMessages(T, "reg", "code-legacy", { reg: null })).length, 0);
    await sendSessionMessage({ tenant: T, workspace: "reg", context: "code-legacy", sender: "user:ana", senderName: "Ana", text: "to a legacy id" });
    assert.equal((await listSessionMessages(T, "reg", "code-legacy", { reg: null })).length, 1, "nobody's: read as before");
    await own.registerSession({ ...base, context: "code-legacy2" });
    // Gone and made again: the old registration reads and holds nothing; the new one is the new owner's.
    await deleteWorkspaceSessionMessages(T, "reg", async () => {});
    await own.registerSession({ ...base, ownerName: "Bo", owner: "user:bo", context: "code-r1" });
    await sendSessionMessage({ tenant: T, workspace: "reg", context: "code-r1", sender: "user:cy", senderName: "Cy", text: "for the new owner" });
    const fresh = (await own.ownerOf(T, "reg", "code-r1"))!.reg;
    assert.notEqual(fresh, r1);
    assert.equal((await listSessionMessages(T, "reg", "code-r1", { reg: r1 })).length, 0, "the old owner reads none of the new owner's messages");
    const stolen = await claimSessionMessages(T, "reg", "code-r1", [(await listSessionMessages(T, "reg", "code-r1", { reg: fresh }))[0]!.id], `lt-${"c".repeat(24)}`, { reg: r1 });
    assert.equal(stolen.taken.length, 0, "and holds none");
    assert.equal((await listSessionMessages(T, "reg", "code-r1", { reg: fresh, waiting: true })).length, 1, "no hold was left on it");
    // Grants are read under the registration too.
    assert.deepEqual(await own.listTrust(T, "reg", "code-r1", r1), []);
    assert.equal(await own.trustAndEnforces(T, "reg", "code-r1", r1), null);
    assert.ok(await own.trustAndEnforces(T, "reg", "code-r1", fresh));
  });
  test("a send as a session is checked against its registration inside the send, and what it stamps comes from that row (FOL-461, Codex)", async () => {
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages, sendSessionMessage, listSessionMessages } = await sm();
    const base = { tenant: T, workspace: "from", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const };
    await own.registerSession({ ...base, context: "code-f1", enforces: true });
    await own.registerSession({ ...base, context: "code-f2", enforces: false });
    await own.registerSession({ ...base, context: "code-f3", enforces: true });
    const reg = async (c: string) => (await own.ownerOf(T, "from", c))!.reg;
    const to = (context: string, fromContext: string, fromReg: string | null, extra: object = {}) => sendSessionMessage({ tenant: T, workspace: "from", context, sender: "user:ana", senderName: "Ana", fromContext, fromReg, text: "hi", ...extra });
    // From the row: local, and outside unless an enforcing session says it read nothing from outside.
    const clean = await to("code-f3", "code-f1", await reg("code-f1"), { claimsClean: true });
    assert.deepEqual([clean.fromPlace, clean.outside], ["local", false]);
    const notClean = await to("code-f3", "code-f1", await reg("code-f1"));
    assert.equal(notClean.outside, true);
    const lax = await to("code-f3", "code-f2", await reg("code-f2"), { claimsClean: true });
    assert.equal(lax.outside, true, "believed only of a session whose client keeps the rules");
    // A registration that is not the one there now, or a legacy claim for a registered id: nothing stored.
    const before = (await listSessionMessages(T, "from", "code-f3")).length;
    await assert.rejects(to("code-f3", "code-f1", "reg-an-earlier-one-1"), (e: any) => e.status === 409 && /changed meanwhile/.test(e.message));
    await assert.rejects(to("code-f3", "code-f1", null), (e: any) => e.status === 409);
    await assert.rejects(to("code-f3", "code-nobody", await reg("code-f1")), (e: any) => e.status === 409);
    assert.equal((await listSessionMessages(T, "from", "code-f3")).length, before, "nothing stored");
    // The project made again: the old registration of the sender sends nothing.
    const oldF1 = await reg("code-f1");
    await deleteWorkspaceSessionMessages(T, "from", async () => {});
    await own.registerSession({ ...base, owner: "user:bo", ownerName: "Bo", context: "code-f1", enforces: true });
    await assert.rejects(to("code-f3", "code-f1", oldF1, { claimsClean: true }), (e: any) => e.status === 409);
    assert.equal((await listSessionMessages(T, "from", "code-f3")).length, 0);
    // A sender nobody registered (legacy): unverified, outside, no place.
    const legacy = await to("code-f3", "code-never", null, { claimsClean: true });
    assert.deepEqual([legacy.fromPlace, legacy.outside], [undefined, true]);
  });
  test("a project delete closes its sessions to everyone before its records and folder go; a removal that fails leaves them closed, never open; one that works removes them (FOL-461, Codex round 30 #1)", async () => {
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages } = await sm();
    const base = { tenant: T, workspace: "kept", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await own.registerSession({ ...base, context: "code-k1" });
    await own.registerSession({ ...base, context: "code-k2" });
    const reg0 = (await own.ownerOf(T, "kept", "code-k1"))!.reg;
    await own.setTrust({ tenant: T, workspace: "kept", context: "code-k1", other: "code-k2", direction: "in", by: "user:ana", on: true });
    await own.markSessionUsed(T, "kept", "code-k-old");
    // The removal (its records first) fails: what survives is no one's, the old owner's neither.
    let during: any = null;
    await assert.rejects(
      deleteWorkspaceSessionMessages(T, "kept", async () => {
        during = await own.ownerOf(T, "kept", "code-k1");
        throw new Error("the records could not be dropped");
      }),
      /could not be dropped/,
    );
    assert.ok(during && own.sessionClosed(during), "closed, and committed, before the removal began");
    const after = (await own.ownerOf(T, "kept", "code-k1"))!;
    assert.ok(after, "still a row: the session never reads as one nobody registered");
    assert.ok(own.sessionClosed(after) && after.owner !== "user:ana", "no one owns it, so every owner check refuses and its text stays hidden");
    assert.notEqual(after.reg, reg0, "every guard holding the old registration refuses");
    assert.deepEqual(await own.listTrust(T, "kept", "code-k1"), [], "its grants went");
    assert.equal(await own.hasHistory(T, "kept", "code-k-old"), true, "an id used before stays legacy");
    // Nor does an admission or a registration under it go through.
    const { tx } = await import("../src/db.ts");
    await assert.rejects(tx((t) => own.admitTurnIn(t, T, "kept", "code-k1", reg0, 0)), (e: any) => e.status === 409 || e.status === 404);
    // The delete tried again, and working: the rows go.
    await deleteWorkspaceSessionMessages(T, "kept", async () => {});
    assert.equal(await own.ownerOf(T, "kept", "code-k1"), null);
    assert.equal(await own.hasHistory(T, "kept", "code-k-old"), false);
  });
  test("a project delete whose removal fails AFTER its folder is gone leaves no owner for a new project of the name (FOL-461, Codex round 29 #2)", async () => {
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages } = await sm();
    const base = { tenant: T, workspace: "late", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
    await own.registerSession({ ...base, context: "code-l1" });
    await own.registerSession({ ...base, context: "code-l2" });
    await own.setTrust({ tenant: T, workspace: "late", context: "code-l1", other: "code-l2", direction: "in", by: "user:ana", on: true });
    await assert.rejects(
      deleteWorkspaceSessionMessages(T, "late", async () => {
        throw new Error("a cleanup after the folder went failed");
      }),
      /after the folder went/,
    );
    const left = (await own.ownerOf(T, "late", "code-l1"))!;
    assert.ok(own.sessionClosed(left) && left.owner !== "user:ana", "a new project of the name inherits no owner");
    assert.deepEqual(await own.listTrust(T, "late", "code-l1"), [], "nor a grant");
    assert.equal((await own.listRegisteredSessions(T, "late")).length, 0, "nor a session in its list");
  });
  test("a project delete needs no pooled connection while it holds the project's lock, even with every pooled connection held by writers waiting for it (FOL-461, Codex round 29 #1, round 30 #3)", async () => {
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages } = await sm();
    await own.registerSession({ tenant: T, workspace: "full", owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local", enforces: true, context: "code-f1" });
    const { db } = await import("../src/db.ts");
    const pool = db()! as any;
    const max = Number(pool.options?.max ?? 8);
    let waiters: Promise<unknown>[] = [];
    const done = deleteWorkspaceSessionMessages(T, "full", async () => {
      // Every pooled connection taken by a writer that now waits for this delete's lock.
      waiters = Array.from({ length: max }, () =>
        pool.connect().then(async (c: any) => {
          try {
            await c.query("BEGIN");
            await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [own.projectLock(T, "full")]);
            await c.query("COMMIT");
          } finally {
            c.release();
          }
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(pool.idleCount, 0, "no pooled connection is free");
    });
    const stalled = new Promise((_, no) => setTimeout(() => no(new Error("stalled: the delete waited for a pooled connection")), 8_000).unref());
    await Promise.race([done, stalled]);
    await Promise.all(waiters);
    assert.equal(await own.ownerOf(T, "full", "code-f1"), null);
  });

  test("a delete that stopped after its folder went is finished: the rows go, and a project made again may register those ids; one whose folder stayed stays closed (FOL-461, Codex round 31 #6)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages, finishClosedProjects } = await sm();
    const prev = process.env.FOLDRUN_DATA;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-finish-"));
    process.env.FOLDRUN_DATA = root;
    try {
      const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
      const base = { tenant: T, owner: "user:ana", ownerName: "Ana", client: "client-0001", place: "local" as const, enforces: true };
      for (const ws of ["crashed", "stayed"]) {
        fs.mkdirSync(workspaceDir(T, ws), { recursive: true });
        await own.registerSession({ ...base, workspace: ws, context: `code-${ws}` });
        await own.markSessionUsed(T, ws, `code-${ws}-old`);
      }
      // The folder went, then the process stopped before the sessions' rows did.
      await assert.rejects(
        deleteWorkspaceSessionMessages(T, "crashed", async () => {
          fs.rmSync(workspaceDir(T, "crashed"), { recursive: true, force: true });
          throw new Error("stopped after the folder went");
        }),
        /after the folder went/,
      );
      // The removal failed with the folder still there.
      await assert.rejects(deleteWorkspaceSessionMessages(T, "stayed", async () => { throw new Error("records down"); }), /records down/);
      assert.ok(own.sessionClosed((await own.ownerOf(T, "crashed", "code-crashed"))!), "left closed");
      assert.ok((await finishClosedProjects()) >= 1, "the one whose folder is gone (and what other tests here left)");
      assert.equal(await own.ownerOf(T, "crashed", "code-crashed"), null);
      assert.equal(await own.hasHistory(T, "crashed", "code-crashed-old"), false, "its legacy marks went too");
      assert.ok(own.sessionClosed((await own.ownerOf(T, "stayed", "code-stayed"))!), "a project whose folder stayed stays closed");
      assert.equal(await finishClosedProjects(), 0, "finished once");
      // A project made again under the name registers the id its old session had.
      fs.mkdirSync(workspaceDir(T, "crashed"), { recursive: true });
      await own.registerSession({ ...base, workspace: "crashed", context: "code-crashed" });
      assert.equal((await own.ownerOf(T, "crashed", "code-crashed"))?.owner, "user:ana");
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("a project's epoch is read under its lock (never a new epoch with the old folder), a rename starts both names again, and a turn ended unadmitted is no history (FOL-461, Codex round 32 #3, #7)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const own = await import("../src/session-owners.ts");
    const { deleteWorkspaceSessionMessages, renameWorkspaceSessionMessages } = await sm();
    const { tx } = await import("../src/db.ts");
    const prev = process.env.FOLDRUN_DATA;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-epoch-"));
    process.env.FOLDRUN_DATA = root;
    try {
      const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
      // A delete in progress (its folder still there, the epoch already moved): the read waits for it, and then the
      // project is gone — refused, not the new epoch with the old project's files.
      fs.mkdirSync(workspaceDir(T, "ep-del"), { recursive: true });
      let removing!: () => void;
      const inRemoval = new Promise<void>((r) => (removing = r));
      const deleting = deleteWorkspaceSessionMessages(T, "ep-del", async () => {
        removing();
        await new Promise((r) => setTimeout(r, 300));
        fs.rmSync(workspaceDir(T, "ep-del"), { recursive: true, force: true });
      });
      await inRemoval;
      await assert.rejects(own.projectEpoch(T, "ep-del"), (e: any) => e instanceof own.ProjectGone);
      await deleting;
      // A rename: the old name and the new one each start a new lifetime.
      fs.mkdirSync(workspaceDir(T, "ren-a"), { recursive: true });
      const a0 = await own.projectEpoch(T, "ren-a");
      await renameWorkspaceSessionMessages(T, "ren-a", "ren-b", async () => fs.renameSync(workspaceDir(T, "ren-a"), workspaceDir(T, "ren-b")));
      fs.mkdirSync(workspaceDir(T, "ren-a"), { recursive: true });
      assert.equal(await own.projectEpoch(T, "ren-a"), a0 + 1, "a project made under the old name is a new lifetime");
      await assert.rejects(tx((t) => own.admitTurnIn(t, T, "ren-a", "code-r1", null, a0)), (e: any) => e instanceof own.ProjectGone);
      // A turn's record that was ended unadmitted is no history; one that ran is.
      const { db } = await import("../src/db.ts");
      const { contextKey } = await import("../../foldrun-core/src/conversation.ts");
      const put = (id: string, ctx: string, extra: object) =>
        db()!.query(
          `INSERT INTO run_records (tenant, workspace, run_id, flow, status, live, started_at, summary, record, updated_at) VALUES ($1,'ren-b',$2,'f','failed',false,now(),$3,'{}',now())`,
          [T, id, JSON.stringify({ id, context: { id: ctx, key: contextKey(ctx), ...extra } })],
        );
      await put("run-un", "code-un", { unadmitted: true });
      await put("run-ran", "code-ran", {});
      assert.equal(await own.hasHistory(T, "ren-b", "code-un"), false, "ended unadmitted: no history");
      assert.equal(await own.hasHistory(T, "ren-b", "code-ran"), true);
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

}
