// A person's passkeys (FOL-766): challenges used once, for five minutes;
// a credential registered once across the install; the counter only moves
// forward; removal is the owner's alone. The same on Postgres when
// FOLDRUN_TEST_DATABASE_URL is set.
//
//     node --test tests/passkeys.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
delete process.env.FOLDRUN_DATABASE_URL;
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-passkeys-"));

const pk = await import("../src/passkeys.ts");

async function behaves(tag: string) {
  const u1 = `${tag}-u1-${Date.now()}`;
  const u2 = `${tag}-u2-${Date.now()}`;

  // A challenge is taken once, for its own purpose only.
  const c = await pk.issuePasskeyChallenge({ challenge: "abcDEF123_-", purpose: "signin", binding: "b1", rpId: "dash.example.test" });
  const taken = await pk.takePasskeyChallenge(c.id, "signin");
  assert.equal(taken?.challenge, "abcDEF123_-");
  assert.equal(taken?.binding, "b1");
  assert.equal(await pk.takePasskeyChallenge(c.id, "signin"), null, "a replayed challenge is gone");
  const r = await pk.issuePasskeyChallenge({ challenge: "reg123", purpose: "register", userId: u1, binding: "sess", rpId: "dash.example.test" });
  assert.equal(await pk.takePasskeyChallenge(r.id, "signin"), null, "another purpose's challenge is refused…");
  assert.equal(await pk.takePasskeyChallenge(r.id, "register"), null, "…and spent by the try");
  // Past its five minutes it is refused.
  const old = await pk.issuePasskeyChallenge({ challenge: "old123", purpose: "signin", binding: "b", rpId: "dash.example.test" }, Date.now() - pk.CHALLENGE_TTL_MS - 1000);
  assert.equal(await pk.takePasskeyChallenge(old.id, "signin"), null);
  assert.equal(await pk.takePasskeyChallenge("not-an-id", "signin"), null);

  // A credential is kept once, whoever asks again.
  const cred = `cred${tag}${Date.now()}`;
  const made = await pk.addPasskey({ userId: u1, credentialId: cred, publicKey: "pubKEY", counter: 5, transports: ["internal", "bogus"], rpId: "dash.example.test", name: "  My\tMac  " });
  assert.equal(made.name, "My Mac");
  assert.deepEqual(made.transports, ["internal"]);
  await assert.rejects(pk.addPasskey({ userId: u2, credentialId: cred, publicKey: "x", counter: 0, transports: [], rpId: "dash.example.test", name: "theirs" }), (e: { status?: number }) => e.status === 409);
  await assert.rejects(pk.addPasskey({ userId: u1, credentialId: "c2", publicKey: "x", counter: 0, transports: [], rpId: "r", name: "" }), (e: { status?: number }) => e.status === 400);
  assert.equal((await pk.findPasskeyByCredential(cred))?.userId, u1);
  assert.equal(await pk.findPasskeyByCredential("../x"), null);

  // The counter only moves forward, from the value read.
  assert.equal(await pk.usePasskey(made.id, 5, 4), false, "a counter that went back is refused");
  assert.equal(await pk.usePasskey(made.id, 5, 5), false, "a counter that did not move is refused");
  assert.equal(await pk.usePasskey(made.id, 5, 6), true);
  assert.equal(await pk.usePasskey(made.id, 5, 7), false, "a use that read the old value loses to the one before it");
  const after = await pk.findPasskeyByCredential(cred);
  assert.equal(after?.counter, 6);
  assert.ok(after?.lastUsedAt);
  // An authenticator with no counter answers 0 every time.
  const zero = await pk.addPasskey({ userId: u1, credentialId: `${cred}z`, publicKey: "p", counter: 0, transports: [], rpId: "dash.example.test", name: "key" });
  assert.equal(await pk.usePasskey(zero.id, 0, 0), true);

  // Removed only by its owner.
  assert.equal(await pk.removePasskey(u2, made.id), null);
  assert.equal((await pk.removePasskey(u1, made.id))?.id, made.id);
  assert.equal(await pk.findPasskeyByCredential(cred), null);
  assert.deepEqual((await pk.passkeysOf(u1)).map((p) => p.id), [zero.id]);
  assert.equal(await pk.removeAllPasskeys(u1), 1);
  assert.deepEqual(await pk.passkeysOf(u1), []);
}

test("files: challenges once, credentials once, the counter forward, removal by the owner", async () => {
  await behaves("f");
});

test("files: a person keeps at most MAX_PASSKEYS", async () => {
  const u = `cap-${Date.now()}`;
  for (let i = 0; i < pk.MAX_PASSKEYS; i++) await pk.addPasskey({ userId: u, credentialId: `cap${i}${u}`, publicKey: "p", counter: 0, transports: [], rpId: "r", name: `k${i}` });
  await assert.rejects(pk.addPasskey({ userId: u, credentialId: `capX${u}`, publicKey: "p", counter: 0, transports: [], rpId: "r", name: "one more" }), (e: { status?: number }) => e.status === 409);
  assert.equal(await pk.removeAllPasskeys(u), pk.MAX_PASSKEYS);
});

test("a passkey's name is one line of at most 64 characters", () => {
  assert.equal(pk.passkeyName("a\nb"), "a b");
  assert.equal(pk.passkeyName(""), null);
  assert.equal(pk.passkeyName("x".repeat(65)), null);
  assert.equal(pk.passkeyName(7), null);
});

test("Postgres: the same, and the migration made the tables", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
  try {
    const { migrate } = await import("../src/db.ts");
    await migrate();
    await behaves("p");
    // Two uses at once that read the same counter: exactly one wins.
    const made = await pk.addPasskey({ userId: `race-${Date.now()}`, credentialId: `race${Date.now()}`, publicKey: "p", counter: 1, transports: [], rpId: "r", name: "race" });
    const wins = await Promise.all([pk.usePasskey(made.id, 1, 2), pk.usePasskey(made.id, 1, 3), pk.usePasskey(made.id, 1, 4)]);
    assert.equal(wins.filter(Boolean).length, 1);
  } finally {
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});
