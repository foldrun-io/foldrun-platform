// FOL-713 step 6: the plan's API key count is held where the key is written.
// Two keys made at once at the last slot: the advisory lock taken in the
// insert's transaction lets exactly one land (a row lock does not serialise
// inserts, FOL-683). Revoked, deleted, expired and `foldrun login` keys do
// not count. Needs Postgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const live = { skip: !url ? "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" : false };
takeTurnsOnLiveDb(url);

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-key-limit-"));
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

const TENANT = "key-limit-test";
let n = 0;
const row = (over: Record<string, unknown> = {}) => {
  n++;
  return { id: `kl${n}${Date.now().toString(36)}`, hash: `h-${n}-${Math.random()}`, prefix: "fr_api_x", label: "k", tenant: TENANT, createdAt: new Date().toISOString(), role: "editor" as const, workspaces: null, revokedAt: null, expiresAt: null, ...over };
};
const room = (max: number) => (live: number) => {
  if (live + 1 > max) throw Object.assign(new Error(`full at ${live}`), { status: 402, code: "plan_limit" });
};

test("keys at the last slot: of two made at once, exactly one lands", live, async () => {
  const { migrate, orm } = await import("../src/db.ts");
  await migrate();
  const db = await import("../src/api-keys-db.ts");
  await orm()!.execute(`DELETE FROM api_keys WHERE tenant = '${TENANT}'`);
  // Not counted: revoked, expired, deleted, and a `foldrun login` key.
  await db.insertApiKeyDb(row({ revokedAt: new Date().toISOString() }) as never);
  await db.insertApiKeyDb(row({ expiresAt: new Date(Date.now() - 60_000).toISOString() }) as never);
  await db.insertApiKeyDb(row({ origin: "cli-login" }) as never);
  // A key a rotation replaced, in its grace: the chain counts once while
  // the replacement lives, and the predecessor counts once it is gone.
  const next = row({ origin: "cli-login" });
  await db.insertApiKeyDb(next as never);
  await db.insertApiKeyDb(row({ replacedBy: next.id }) as never);
  assert.equal(await db.liveKeyCountDb(TENANT), 0);
  const orphan = row({ replacedBy: "a-key-that-is-gone" });
  await db.insertApiKeyDb(orphan as never);
  assert.equal(await db.liveKeyCountDb(TENANT), 1);
  await db.revokeApiKeyDb(TENANT, orphan.id);
  // A → B (grace) → C (no grace, B revoked): A and C are one chain (Codex code r3 #4).
  const c = row({ origin: "cli-login" });
  const b = row({ replacedBy: c.id, origin: "cli-login" });
  await db.insertApiKeyDb(c as never);
  await db.insertApiKeyDb(b as never);
  await db.revokeApiKeyDb(TENANT, b.id);
  const a = row({ replacedBy: b.id });
  await db.insertApiKeyDb(a as never);
  assert.equal(await db.liveKeyCountDb(TENANT), 0);
  await db.revokeApiKeyDb(TENANT, a.id);
  // A successor past its expiry hides nothing (Codex code r4 #1).
  const expired = row({ expiresAt: new Date(Date.now() - 60_000).toISOString(), origin: "cli-login" });
  await db.insertApiKeyDb(expired as never);
  const pred = row({ replacedBy: expired.id });
  await db.insertApiKeyDb(pred as never);
  assert.equal(await db.liveKeyCountDb(TENANT), 1);
  await db.revokeApiKeyDb(TENANT, pred.id);
  const gone = row();
  await db.insertApiKeyDb(gone as never);
  await db.deleteApiKeyDb(TENANT, gone.id);
  await db.insertApiKeyDb(row() as never, undefined, room(2));
  assert.equal(await db.liveKeyCountDb(TENANT), 1);
  for (let round = 0; round < 5; round++) {
    // Back to one live key (the first counted one); the uncounted kinds stay.
    const live1 = `tenant = '${TENANT}' AND origin IS NULL AND revoked_at IS NULL AND expires_at IS NULL AND replaced_by IS NULL`;
    await orm()!.execute(`DELETE FROM api_keys WHERE ${live1} AND id NOT IN (SELECT id FROM api_keys WHERE ${live1} ORDER BY created_at, id LIMIT 1)`);
    assert.equal(await db.liveKeyCountDb(TENANT), 1);
    const results = await Promise.allSettled([db.insertApiKeyDb(row() as never, undefined, room(2)), db.insertApiKeyDb(row() as never, undefined, room(2))]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, `round ${round}`);
    assert.equal(await db.liveKeyCountDb(TENANT), 2);
  }
  await orm()!.execute(`DELETE FROM api_keys WHERE tenant = '${TENANT}'`);
});
