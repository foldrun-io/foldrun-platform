// FOL-742: a replica that waits on the migration lock another one holds gives up after FOLDRUN_MIGRATION_LOCK_WAIT_MS
// with a transient error (boot retries with its backoff and says why), instead of waiting silently with no limit.
// Needs Postgres (FOLDRUN_TEST_DATABASE_URL). In a database of its own: these tests take applied steps back, and in the
// shared one another file's boot applies them again in between.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";

const shared = process.env.FOLDRUN_TEST_DATABASE_URL;

if (!shared) {
  test("a migration lock held elsewhere is waited for a bounded time (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const strip = (s: string) => {
    const x = new URL(s);
    x.password = "";
    return x.toString();
  };
  const name = `foldrun_lockwait_${process.pid}_${Date.now()}`;
  const url = Object.assign(new URL(shared), { pathname: `/${name}` }).toString();
  const onShared = async (sql: string) => {
    const c = new pg.Client({ connectionString: shared });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  };
  before(async () => {
    await onShared(`CREATE DATABASE ${name}`);
    process.env.FOLDRUN_DATABASE_URL = strip(url);
    process.env.FOLDRUN_DATABASE_DIRECT_URL = strip(url);
    process.env.FOLDRUN_DATABASE_PASSWORD = new URL(url).password;
  });
  after(async () => {
    const { db } = await import("../src/db.ts");
    await db()?.end();
    await onShared(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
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
      const t0 = performance.now();
      const err = await migrate().then(() => null, (e: unknown) => e);
      const waited = performance.now() - t0;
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

  // One wallet's column and index on model_usage: every model call writes there, so neither may queue calls behind it for long.
  test("a busy model_usage: its column waits 5 seconds at most, then boot tries again; its index is a step of its own", async () => {
    const { migrate, db } = await import("../src/db.ts");
    const { transientReason } = await import("../src/boot.ts");
    await migrate();
    const names = ["0129_model_usage_sub_period", "0131_model_usage_uncovered_idx"];
    await db()!.query("DROP INDEX model_usage_uncovered_idx");
    await db()!.query("ALTER TABLE model_usage DROP COLUMN sub_period");
    await db()!.query("DELETE FROM schema_migrations WHERE name = ANY($1)", [names]);
    const reader = new pg.Client({ connectionString: url });
    await reader.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SELECT 1 FROM model_usage LIMIT 1");
      const t0 = Date.now();
      const err = await migrate().then(() => null, (e: unknown) => e);
      assert.equal(transientReason(err), "lock_wait", String((err as Error)?.message));
      assert.ok(Date.now() - t0 < 9_000, "calls behind it wait seconds, not for the reader");
    } finally {
      await reader.end();
      assert.deepEqual(await migrate(), names);
    }
    // Made by hand first (CONCURRENTLY, on a big table), the step finds it there.
    await db()!.query("DELETE FROM schema_migrations WHERE name = $1", [names[1]]);
    assert.deepEqual(await migrate(), [names[1]]);
  });
}
