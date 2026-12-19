// Deleting an account revokes its API keys, in the same transaction, and says
// so on the key channel (FOL-490). Another account's keys, and a key revoked
// earlier, are left as they were.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/tenant-delete-keys-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-delkeys-"));

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
  delete process.env.FOLDRUN_PG_LISTEN;
}

test("deleting an account revokes every key it had, and only its keys", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const k = await import("../src/api-keys-db.ts");
  const { deleteTenant } = await import("../src/tenant-delete.ts");
  const { listen, listening, stopListening } = await import("../src/pg-listen.ts");
  const n = Date.now();
  const gone = `delkeys${n}`, kept = `keepkeys${n}`;
  const row = (id: string, tenant: string, revokedAt: string | null = null) =>
    ({ id, hash: `h-${id}`, prefix: "mda_x", label: "ci", tenant, createdAt: new Date().toISOString(), revokedAt, role: "editor", workspaces: null }) as Parameters<typeof k.insertApiKeyDb>[0];
  const earlier = new Date(Date.now() - 86_400_000).toISOString();
  await k.insertApiKeyDb(row(`a-${n}`, gone));
  await k.insertApiKeyDb(row(`b-${n}`, gone));
  await k.insertApiKeyDb(row(`c-${n}`, gone, earlier));
  await k.insertApiKeyDb(row(`d-${n}`, kept));
  const heard: string[] = [];
  listen(k.API_KEY_CHANNEL, (id) => heard.push(id));
  for (let i = 0; i < 50 && !listening(k.API_KEY_CHANNEL); i++) await new Promise((r) => setTimeout(r, 40));
  try {
    const r = await deleteTenant(gone, { confirm: gone, by: "test" });
    assert.equal(r.keysRevoked, 2, "the two live keys; the one revoked earlier is not counted");
    const mine = await k.listApiKeysDb(gone);
    assert.equal(mine.length, 3);
    assert.ok(mine.every((x) => x.revokedAt), "every key of the deleted account is revoked");
    assert.equal(mine.find((x) => x.id === `c-${n}`)?.revokedAt?.slice(0, 19), earlier.slice(0, 19), "an earlier revocation keeps its date");
    assert.equal((await k.listApiKeysDb(kept)).find((x) => x.id === `d-${n}`)?.revokedAt, null, "another account's key is untouched");
    for (let i = 0; i < 50 && heard.length < 2; i++) await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual([...heard].sort(), [`a-${n}`, `b-${n}`], "each revocation was announced");
  } finally {
    await k.deleteApiKeyDb(kept, `d-${n}`);
    await stopListening();
  }
});

test("full deletion commits the completion audit and releases its checkpoint", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const tenant = "del-complete-" + Date.now();
  const db = ormRequired();
  const { cliLogins } = await import("../src/schema.ts");
  await db.insert(cliLogins).values({ id: tenant, code: tenant, hostname: "test", status: "approved", grant: { tenant }, expiresAt: new Date(Date.now() + 60_000) });
  await (await import("../src/tenant-delete.ts")).deleteTenant(tenant, { confirm: tenant, by: "test" });
  assert.equal((await db.execute(sql`select 1 from cli_logins where id = ${tenant}`)).rows.length, 0);
  assert.equal((await db.execute(sql`select 1 from organization_deletions where tenant = ${tenant}`)).rows.length, 0);
  assert.equal((await db.execute(sql`select 1 from audit_log where tenant = ${tenant} and action = 'tenant.deleted'`)).rows.length, 1);
});
