// A boot with nothing to migrate opens no direct connection (FOL-478): every replica of a rollout used to open
// one and queue on the migration lock, a connection each past the database's budget.
// Needs Postgres (FOLDRUN_TEST_DATABASE_URL).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("a boot with nothing to migrate opens no direct connection (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  // The password goes to FOLDRUN_DATABASE_PASSWORD, as db-pooler.test.ts does.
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

  test("a boot with nothing to migrate opens no direct connection; a pending migration still needs it", async () => {
    const { migrate, db, migrationFiles } = await import("../src/db.ts");
    await migrate(); // brings the database up to date (or finds it so)
    // The direct URL now points at nothing: only a path that needs a direct client can fail.
    const dead = new URL(strip(url));
    dead.hostname = "127.0.0.1";
    dead.port = "1";
    process.env.FOLDRUN_DATABASE_DIRECT_URL = dead.toString();
    assert.deepEqual(await migrate(), [], "nothing pending: answered from the pool");
    // A release that ships a migration: now a direct client is needed, and the dead URL is refused.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-migrations-"));
    for (const m of migrationFiles()) fs.writeFileSync(path.join(dir, `${m.name}.sql`), m.sql);
    fs.writeFileSync(path.join(dir, "9999_fastpath_probe.sql"), "CREATE TABLE IF NOT EXISTS fastpath_probe (id int);");
    process.env.FOLDRUN_MIGRATIONS_DIR = dir;
    try {
      await assert.rejects(migrate(), /ECONNREFUSED|connect/i);
      process.env.FOLDRUN_DATABASE_DIRECT_URL = strip(url);
      assert.deepEqual(await migrate(), ["9999_fastpath_probe"], "only the new one is applied");
      assert.deepEqual(await migrate(), [], "and the next boot is the pooled read again");
    } finally {
      delete process.env.FOLDRUN_MIGRATIONS_DIR;
      process.env.FOLDRUN_DATABASE_DIRECT_URL = strip(url);
      await db()!.query("DROP TABLE IF EXISTS fastpath_probe");
      await db()!.query("DELETE FROM schema_migrations WHERE name = '9999_fastpath_probe'");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
