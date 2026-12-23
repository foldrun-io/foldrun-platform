// A person's GitHub / GitLab sign-in links (FOL-539): found by the provider's
// id, never moved to another person, forgotten on request; the same on
// Postgres when FOLDRUN_TEST_DATABASE_URL is set.
//
//     node --test tests/sign-in-identities.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
delete process.env.FOLDRUN_DATABASE_URL;
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-sign-in-identities-"));

const ids = await import("../src/sign-in-identities.ts");

async function behaves(tag: string) {
  const subject = `${tag}${Date.now()}`;
  assert.equal(await ids.findSignInIdentity("github", subject), null);
  const linked = await ids.linkSignInIdentity("github", subject, "u1", "octo");
  assert.equal(linked.userId, "u1");
  assert.equal((await ids.findSignInIdentity("github", subject))?.login, "octo");
  // Linking again to the same person is fine and keeps the new login name.
  assert.equal((await ids.linkSignInIdentity("github", subject, "u1", "octo2")).login, "octo2");
  // Never moved to another person.
  await assert.rejects(ids.linkSignInIdentity("github", subject, "u2", "x"), (e: Error & { status?: number }) => e.status === 409 && /external sign-in identity is already linked/.test(e.message));
  assert.equal((await ids.findSignInIdentity("github", subject))?.userId, "u1");
  // Each GitLab is its own namespace of ids.
  assert.equal(await ids.findSignInIdentity("gitlab:gitlab.com", subject), null);
  await ids.linkSignInIdentity("gitlab:gitlab.com", subject, "u2", null);
  assert.deepEqual((await ids.signInIdentitiesOf("u1")).map((r) => r.provider), ["github"]);
  await ids.unlinkSignInIdentity("github", subject);
  assert.equal(await ids.findSignInIdentity("github", subject), null);
  // A person removes only their own (FOL-767): another's id is not theirs to remove.
  const own = `${subject}o`;
  await ids.linkSignInIdentity("github", own, "u3", "three");
  await ids.linkSignInIdentity("gitlab:gitlab.com", own, "u3", "three");
  assert.equal(await ids.unlinkOwnSignInIdentity("u1", "github", own, { keepOne: false }), false);
  assert.equal((await ids.findSignInIdentity("github", own))?.userId, "u3");
  // With keepOne, one goes while another is left, the last is kept (409).
  assert.equal(await ids.unlinkOwnSignInIdentity("u3", "github", own, { keepOne: true }), true);
  await assert.rejects(ids.unlinkOwnSignInIdentity("u3", "gitlab:gitlab.com", own, { keepOne: true }), (e: { status?: number }) => e.status === 409);
  assert.equal((await ids.signInIdentitiesOf("u3")).filter((r) => r.subject === own).length, 1);
  // Two removals at once with keepOne: one goes, one is refused, never both.
  await ids.linkSignInIdentity("github", own, "u3", "three");
  const both = await Promise.allSettled([ids.unlinkOwnSignInIdentity("u3", "github", own, { keepOne: true }), ids.unlinkOwnSignInIdentity("u3", "gitlab:gitlab.com", own, { keepOne: true })]);
  assert.equal(both.filter((r) => r.status === "fulfilled" && r.value === true).length, 1, "exactly one removed");
  assert.equal((await ids.signInIdentitiesOf("u3")).filter((r) => r.subject === own).length, 1, "one left");
  // Without keepOne (codes can be mailed) the last one goes too.
  const left = (await ids.signInIdentitiesOf("u3")).find((r) => r.subject === own)!;
  assert.equal(await ids.unlinkOwnSignInIdentity("u3", left.provider, own, { keepOne: false }), true);
  // Anything not a provider or an id is refused before the store is touched.
  await assert.rejects(ids.findSignInIdentity("bitbucket", "1"));
  await assert.rejects(ids.findSignInIdentity("github", "../x"));
}

test("files: a link is found by the provider's id, never moved, and forgotten", async () => {
  await behaves("f");
});

test("Postgres: the same, and the migration made the table", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
  try {
    const { migrate } = await import("../src/db.ts");
    await migrate();
    // A warm pool, so the two removals below really overlap (lessons, FOL-688).
    const { ormRequired } = await import("../src/db.ts");
    const { sql } = await import("drizzle-orm");
    await Promise.all([1, 2, 3, 4].map(() => ormRequired().execute(sql`SELECT pg_sleep(0.05)`)));
    await behaves("p");
  } finally {
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});

test("unlinkAllSignInIdentities forgets every link of one person, and no one else's (file store)", async () => {
  const { linkSignInIdentity, unlinkAllSignInIdentities, signInIdentitiesOf } = await import("../src/sign-in-identities.ts");
  await linkSignInIdentity("github", "901", "u-all-1", "a");
  await linkSignInIdentity("gitlab:gitlab.com", "902", "u-all-1", "a");
  await linkSignInIdentity("github", "903", "u-all-2", "b");
  assert.equal(await unlinkAllSignInIdentities("u-all-1"), 2);
  assert.deepEqual(await signInIdentitiesOf("u-all-1"), []);
  assert.equal((await signInIdentitiesOf("u-all-2")).length, 1);
  assert.equal(await unlinkAllSignInIdentities("u-all-1"), 0);
});
