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
    for (const t of ["code_sessions", "session_trust", "session_messages"]) await db()!.query(`DELETE FROM ${t} WHERE tenant=$1`, [T]);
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
}
