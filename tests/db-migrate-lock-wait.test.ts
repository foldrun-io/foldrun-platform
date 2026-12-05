// FOL-742: a replica that waits on the migration lock another one holds gives up after FOLDRUN_MIGRATION_LOCK_WAIT_MS
// with a transient error (boot retries with its backoff and says why), instead of waiting silently with no limit.
// Needs Postgres (FOLDRUN_TEST_DATABASE_URL).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("a migration lock held elsewhere is waited for a bounded time (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const strip = (s: string) => {
    const x = new URL(s);
    x.password = "";
    return x.toString();
  };
  before(() => {
    process.env.FOLDRUN_DATABASE_URL = strip(url);
    process.env.FOLDRUN_DATABASE_DIRECT_URL = strip(url);
    process.env.FOLDRUN_DATABASE_PASSWORD = new URL(url).password;
  });
  after(async () => {
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  test("a migration lock held elsewhere is waited for a bounded time, then a transient error, then it goes through", async () => {
    const { migrate, db, migrationFiles } = await import("../src/db.ts");
    const { transientReason } = await import("../src/boot.ts");
    await migrate();
    // A pending migration forces the direct path (the pooled read answers "nothing to do" otherwise).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-migrations-"));
    for (const m of migrationFiles()) fs.writeFileSync(path.join(dir, `${m.name}.sql`), m.sql);
    fs.writeFileSync(path.join(dir, "9998_lockwait_probe.sql"), "CREATE TABLE IF NOT EXISTS lockwait_probe (id int);");
    process.env.FOLDRUN_MIGRATIONS_DIR = dir;
    process.env.FOLDRUN_MIGRATION_LOCK_WAIT_MS = "400";
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(727314159)");
      const t0 = Date.now();
      const err = await migrate().then(() => null, (e: unknown) => e);
      const waited = Date.now() - t0;
      assert.ok(err, "gave up instead of waiting for ever");
      assert.equal(transientReason(err), "lock_wait", String((err as Error).message));
      assert.ok(waited >= 350 && waited < 5000, `waited ${waited} ms`);
      await holder.query("SELECT pg_advisory_unlock(727314159)");
      assert.deepEqual(await migrate(), ["9998_lockwait_probe"], "the lock free again: it goes through");
    } finally {
      delete process.env.FOLDRUN_MIGRATIONS_DIR;
      delete process.env.FOLDRUN_MIGRATION_LOCK_WAIT_MS;
      await holder.end().catch(() => {});
      await db()!.query("DROP TABLE IF EXISTS lockwait_probe");
      await db()!.query("DELETE FROM schema_migrations WHERE name = '9998_lockwait_probe'");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
