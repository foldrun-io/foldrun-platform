// `npm test` gives a live-Postgres file its own migrated database (live-db-own.mjs), and one that uses the shared Redis
// the shared one: were the copy to stop being made, the suite would still pass, an hour slower.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const loaded = process.execArgv.some((a) => a.includes("live-db-own.mjs"));

test("this file has a database of its own, already migrated", { skip: url && loaded ? false : "set FOLDRUN_TEST_DATABASE_URL and run through npm test" }, async () => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const { rows } = await c.query("SELECT current_database() AS name, (SELECT count(*)::int FROM schema_migrations) AS migrations");
    assert.match(rows[0].name, new RegExp(`_own${process.ppid}_${process.pid}$`));
    assert.ok(rows[0].migrations > 100, "copied from the migrated template");
  } finally {
    await c.end();
  }
});
