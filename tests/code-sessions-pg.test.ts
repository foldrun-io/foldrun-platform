// The session registry and trust on Postgres (code-sessions.ts): one owner for good, grants by the holder's owner,
// the delivery rule. Runs only with FOLDRUN_TEST_DATABASE_URL (as session-messages-pg.test.ts).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("pg code sessions (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `cs-${Date.now().toString(36)}`;
  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { db } = await import("../src/db.ts");
    for (const t of ["code_sessions", "session_trust", "session_messages", "users"]) await db()!.query(`DELETE FROM ${t} WHERE tenant=$1`, [T]);
    await db()?.end();
  });
  const cs = () => import("../src/code-sessions.ts");

  test("the first registration fixes the owner; another person cannot take it, and a legacy id has none", async () => {
    const { registerSession, sessionOwner, mayUseSession, NotOwner } = await cs();
    assert.deepEqual(await registerSession({ tenant: T, workspace: "desk", context: "code-a", owner: "ana" }), { created: true });
    assert.deepEqual(await registerSession({ tenant: T, workspace: "desk", context: "code-a", owner: "ana" }), { created: false });
    await assert.rejects(registerSession({ tenant: T, workspace: "desk", context: "code-a", owner: "bob" }), NotOwner);
    assert.equal(await sessionOwner(T, "desk", "code-a"), "ana");
    assert.equal(await mayUseSession(T, "desk", "code-a", "ana"), true);
    assert.equal(await mayUseSession(T, "desk", "code-a", "bob"), false);
    assert.equal(await sessionOwner(T, "desk", "never-registered"), null);
    assert.equal(await mayUseSession(T, "desk", "never-registered", "ana"), false);
    assert.equal(await sessionOwner(T, "other", "code-a"), null, "an owner is per project");
  });

  test("a grant is the holder's owner's alone; revoked it stops at delivery; unasked delivery needs both sides, not outside, an enforcing receiver", async () => {
    const { registerSession, grantTrust, revokeTrust, waitReason, NotOwner } = await cs();
    await registerSession({ tenant: T, workspace: "desk", context: "code-r", owner: "ana" });
    await registerSession({ tenant: T, workspace: "desk", context: "code-s", owner: "ana" });
    const m = { tenant: T, workspace: "desk", receiver: "code-r", sender: "code-s", outside: false, receiverEnforces: true };
    assert.match(await waitReason(m), /may not write/);
    await assert.rejects(grantTrust({ tenant: T, workspace: "desk", direction: "out", holder: "code-s", other: "code-r", by: "bob" }), NotOwner);
    await grantTrust({ tenant: T, workspace: "desk", direction: "out", holder: "code-s", other: "code-r", by: "ana" });
    assert.match(await waitReason(m), /takes no unasked/, "one side alone is not enough");
    const a = await grantTrust({ tenant: T, workspace: "desk", direction: "in", holder: "code-r", other: "code-s", by: "ana" });
    assert.deepEqual(await grantTrust({ tenant: T, workspace: "desk", direction: "in", holder: "code-r", other: "code-s", by: "ana" }), a, "granting twice is one grant");
    assert.equal(await waitReason(m), "");
    assert.match(await waitReason({ ...m, outside: true }), /outside content/);
    assert.match(await waitReason({ ...m, receiverEnforces: false }), /does not check trust/);
    assert.equal(await revokeTrust({ tenant: T, workspace: "desk", direction: "in", holder: "code-r", other: "code-s", by: "ana" }), 1);
    assert.match(await waitReason(m), /takes no unasked/, "revoked at delivery");
  });

  test("a message carries the place it was stamped with, and counts as outside unless said otherwise", async () => {
    const { sendSessionMessage, listSessionMessages } = await import("../src/session-messages.ts");
    const base = { tenant: T, workspace: "desk", context: "code-m", sender: "user:ana", senderName: "Ana", fromContext: "code-a" };
    await sendSessionMessage({ ...base, text: "plain" });
    await sendSessionMessage({ ...base, text: "clean", fromPlace: "local", outside: false });
    const [a, b] = await listSessionMessages(T, "desk", "code-m", { waiting: true });
    assert.equal(a!.fromPlace, undefined);
    assert.equal(a!.outside, true);
    assert.equal(b!.fromPlace, "local");
    assert.equal(b!.outside, false);
  });

  test("who would read a message: the owner while they may, whoever continues a known conversation, else a refusal that tells nothing of other projects (FOL-611)", async () => {
    const { registerSession, recipientOf, listRegistered, NoRecipient } = await cs();
    const { sendSessionMessage } = await import("../src/session-messages.ts");
    const { db } = await import("../src/db.ts");
    const [ana, bob] = [`ana-${T}`, `bob-${T}`];
    for (const [i, id] of [ana, bob].entries())
      await db()!.query(`INSERT INTO users (id, email, tenant, salt, hash, created_at, role, owner) VALUES ($1, $2, $3, 'x', 'x', $4, 'editor', $5)`, [id, `${id}@example.com`, T, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), i === 0]);
    const refusal = async (workspace: string, context: string, tenant = T) => {
      const err = await recipientOf(tenant, workspace, context).then(() => null, (e) => e);
      assert.ok(err instanceof NoRecipient, `${context} is refused`);
      return err;
    };
    await registerSession({ tenant: T, workspace: "talk", context: "code-of-bob", owner: bob });
    await registerSession({ tenant: T, workspace: "elsewhere", context: "code-hidden", owner: bob });
    assert.deepEqual(await recipientOf(T, "talk", "code-of-bob"), { owner: bob });
    const none = await refusal("talk", "code-never");
    const hidden = await refusal("talk", "code-hidden");
    assert.equal(none.status, 404);
    assert.equal(hidden.message.replaceAll("code-hidden", "X"), none.message.replaceAll("code-never", "X"), "a session of another project answers as one that does not exist");
    assert.equal((await refusal("talk", "code-of-bob", `${T}x`)).code, "session_unknown", "nor another organization's");
    // An outside agent's return address: known here once it has sent, never registered.
    await refusal("talk", "claude-desk-k3x9");
    await sendSessionMessage({ tenant: T, workspace: "talk", context: "code-of-bob", sender: "key:k", senderName: "k", fromContext: "claude-desk-k3x9", text: "hi" });
    assert.deepEqual(await recipientOf(T, "talk", "claude-desk-k3x9"), { owner: null });
    // A message waiting for an id proves nothing about anyone reading it.
    await sendSessionMessage({ tenant: T, workspace: "talk", context: "code-typo", sender: "key:k", senderName: "k", text: "lost" });
    await refusal("talk", "code-typo");
    // Someone who may start runs here reads its inbox (a client that never registered): a message to it can arrive.
    const { noteInboxRead, pruneInboxReads } = await cs();
    await noteInboxRead(T, "talk", "code-older-cli");
    assert.deepEqual(await recipientOf(T, "talk", "code-older-cli"), { owner: null });
    assert.equal((await refusal("elsewhere", "code-older-cli")).code, "session_unknown", "read in this project, not in another");
    const { renameWorkspaceSessionMessages, deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    await renameWorkspaceSessionMessages(T, "talk", "talk-2");
    assert.deepEqual(await recipientOf(T, "talk-2", "code-older-cli"), { owner: null }, "it goes with a rename");
    await refusal("talk", "code-older-cli");
    await renameWorkspaceSessionMessages(T, "talk-2", "talk");
    await noteInboxRead(T, "gone", "code-older-cli");
    await deleteWorkspaceSessionMessages(T, "gone");
    await refusal("gone", "code-older-cli");
    await db()!.query(`UPDATE platform_marks SET updated_at = now() - interval '31 days' WHERE tenant=$1 AND kind='session-read'`, [T]);
    await refusal("talk", "code-older-cli");
    await pruneInboxReads();
    assert.equal((await db()!.query(`SELECT 1 FROM platform_marks WHERE tenant=$1 AND kind='session-read'`, [T])).rowCount, 0);
    // The owner lost the right to take messages here: said, not stored for nobody.
    await db()!.query(`UPDATE users SET role='viewer' WHERE id=$1`, [bob]);
    assert.equal((await refusal("talk", "code-of-bob")).code, "session_owner_gone");
    await registerSession({ tenant: T, workspace: "talk", context: "code-of-ana", owner: ana });
    assert.deepEqual((await listRegistered(T, "talk")).map((x) => [x.context, x.owner]), [["code-of-ana", ana]], "one nobody can be reached at is not listed");
    await db()!.query(`UPDATE users SET role='editor' WHERE id=$1`, [bob]);
    assert.deepEqual((await listRegistered(T, "talk", 1)).map((x) => x.context), ["code-of-ana"]);
    assert.equal((await listRegistered(T, "talk")).length, 2);
  });
}
