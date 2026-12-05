// A rotation's grace brings the old key's end forward, never back — in the
// database as in keys.json (foldrun-web server/auth.ts shortenExpiry). The
// table version set whatever it was given, so rotating a key that ended in
// ten minutes with a 24h grace gave it another day.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/api-keys-expiry-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

test("setApiKeyExpiryDb shortens a key's life and never extends it", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const k = await import("../src/api-keys-db.ts");
  const id = `exp-${Date.now()}`;
  const soon = new Date(Date.now() + 10 * 60_000);
  await k.insertApiKeyDb({ id, hash: `h-${id}`, prefix: "mda_x", label: "ci", tenant: "acme", createdAt: new Date().toISOString(), revokedAt: null, role: "editor", workspaces: null, expiresAt: soon.toISOString() });
  const endOf = async () => (await k.listApiKeysDb("acme")).find((r) => r.id === id)?.expiresAt;

  assert.equal(await k.setApiKeyExpiryDb("acme", id, new Date(Date.now() + 24 * 3600_000)), true, "still this account's key");
  assert.equal(Date.parse((await endOf())!), soon.getTime(), "a later end is not applied");

  const sooner = new Date(Date.now() + 60_000);
  await k.setApiKeyExpiryDb("acme", id, sooner);
  assert.equal(Date.parse((await endOf())!), sooner.getTime(), "an earlier end is");

  const open = `open-${Date.now()}`;
  await k.insertApiKeyDb({ id: open, hash: `h-${open}`, prefix: "mda_y", label: "ci", tenant: "acme", createdAt: new Date().toISOString(), revokedAt: null, role: "editor", workspaces: null });
  const end = new Date(Date.now() + 3600_000);
  await k.setApiKeyExpiryDb("acme", open, end);
  assert.equal(Date.parse((await k.listApiKeysDb("acme")).find((r) => r.id === open)!.expiresAt!), end.getTime(), "a key with no end gets one");

  assert.equal(await k.setApiKeyExpiryDb("beta", id, new Date()), false, "not another account's");
});

// A rotated key names the key that replaced it, and is claimed once: a second
// rotation of the same old key is refused (foldrun-web rotateApiKey answers 409).
test("markApiKeyReplacedDb records the replacement once, and only on a live key of this account", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const k = await import("../src/api-keys-db.ts");
  const id = `rot-${Date.now()}`;
  await k.insertApiKeyDb({ id, hash: `h-${id}`, prefix: "mda_r", label: "ci", tenant: "acme", createdAt: new Date().toISOString(), revokedAt: null, role: "editor", workspaces: null });
  assert.equal((await k.listApiKeysDb("acme")).find((r) => r.id === id)?.replacedBy, null, "a fresh key replaced by nothing");
  assert.equal(await k.markApiKeyReplacedDb("beta", id, "new-1"), false, "not another account's");
  assert.equal(await k.markApiKeyReplacedDb("acme", id, "new-1"), true);
  assert.equal(await k.markApiKeyReplacedDb("acme", id, "new-2"), false, "a second claim loses");
  assert.equal((await k.listApiKeysDb("acme")).find((r) => r.id === id)?.replacedBy, "new-1");
  assert.equal((await k.findApiKeyByHashDb(`h-${id}`))?.replacedBy, "new-1");
});

// A project's name leaves the keys that name it when it is deleted or renamed
// (FOL-237): a key left with no project has an EMPTY list, never NULL (every
// project), and a key for every project is never touched.
test("retargetKeyWorkspacesDb drops or moves a project's name; an emptied list stays empty, a null list stays null", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const k = await import("../src/api-keys-db.ts");
  const t = `rt-${Date.now()}`;
  const mk = (name: string, workspaces: string[] | null, over: Record<string, unknown> = {}) =>
    k.insertApiKeyDb({ id: `${t}-${name}`, hash: `h-${t}-${name}`, prefix: "mda_t", label: name, tenant: t, createdAt: new Date().toISOString(), revokedAt: null, role: "editor", workspaces, ...over } as never);
  await mk("only", ["desk"]);
  await mk("two", ["keep", "desk"]);
  await mk("all", null);
  await mk("other", ["keep"]);
  await mk("a2a", ["desk"], { purpose: "a2a", a2a: { workspace: "desk", flows: ["f"], principal: "a2a", maxTasks: 1 } });
  const scope = async (name: string) => (await k.listApiKeysDb(t)).find((r) => r.id === `${t}-${name}`);

  assert.deepEqual((await k.retargetKeyWorkspacesDb(t, "desk", "desk2")).sort(), ["a2a", "only", "two"].map((n) => `${t}-${n}`));
  assert.deepEqual((await scope("only"))?.workspaces, ["desk2"], "a rename follows");
  assert.deepEqual((await scope("two"))?.workspaces, ["keep", "desk2"], "in place");
  assert.equal((await scope("a2a"))?.a2a?.workspace, "desk2");
  assert.equal((await scope("a2a"))?.revokedAt, null);

  await k.retargetKeyWorkspacesDb(t, "desk2", null);
  assert.deepEqual((await scope("only"))?.workspaces, [], "emptied, not null");
  assert.deepEqual((await scope("two"))?.workspaces, ["keep"]);
  assert.notEqual((await scope("a2a"))?.revokedAt, null, "an A2A key for a deleted project is revoked");
  assert.equal((await scope("all"))?.workspaces, null, "every project stays every project");
  assert.deepEqual((await scope("other"))?.workspaces, ["keep"]);
  assert.deepEqual(await k.retargetKeyWorkspacesDb(t, "nothing-here", null), [], "nothing named, nothing changed");
});

// A key made by a `foldrun login` key (or by one of its descendants) is marked
// "cli-minted" (FOL-237): the password sweep reaches it, and it is counted and
// warned about as any ordinary key.
test("a cli-minted origin is stored, read back, and counted against the plan like an ordinary key", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const k = await import("../src/api-keys-db.ts");
  const t = `cm-${Date.now()}`;
  const row = (name: string, origin?: "cli-login" | "cli-minted") => ({ id: `${t}-${name}`, hash: `h-${t}-${name}`, prefix: "mda_c", label: name, tenant: t, createdAt: new Date().toISOString(), revokedAt: null, role: "editor" as const, workspaces: null, ...(origin ? { origin } : {}) });
  await k.insertApiKeyDb(row("login", "cli-login"));
  await k.insertApiKeyDb(row("minted", "cli-minted"));
  await k.insertApiKeyDb(row("plain"));
  const origins = Object.fromEntries((await k.listApiKeysDb(t)).map((r) => [r.label, r.origin ?? null]));
  assert.deepEqual(origins, { login: "cli-login", minted: "cli-minted", plain: null });
  assert.equal(await k.liveKeyCountDb(t), 2, "a login key is never counted; a minted one and a plain one are");
});
