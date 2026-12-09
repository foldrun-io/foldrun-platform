// A records call that fails at its COMMIT may have applied (Codex r9 on the
// cloudhost burst fix, 9 Dec 2026): the error says so, so a timeout there is
// a RecordsTimeout with outcome "unknown" and the API tells the caller to
// read it back before sending it again. Against Postgres:
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/records-commit-outcome.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const live = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

test("an error at COMMIT is marked as such; one at the statement is not", live, () => {
  const u = new URL(url!);
  const mod = JSON.stringify(path.resolve("src/records-pg.ts"));
  const t = `commit_probe_${process.pid}`;
  // A deferred constraint trigger fails at COMMIT, never at the INSERT.
  const code = `const R = await import(${mod});
await R.readWithDeadline("CREATE TABLE IF NOT EXISTS ${t} (n int)", []);
await R.readWithDeadline("CREATE OR REPLACE FUNCTION ${t}_f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''late''; END'", []);
await R.readWithDeadline("DROP TRIGGER IF EXISTS ${t}_t ON ${t}", []);
await R.readWithDeadline("CREATE CONSTRAINT TRIGGER ${t}_t AFTER INSERT ON ${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${t}_f()", []);
const atCommit = await R.readWithDeadline("INSERT INTO ${t} VALUES (1)", []).then(() => "none", (e) => e.atCommit === true ? "commit" : "statement");
const atStatement = await R.readWithDeadline("SELECT 1/0", []).then(() => "none", (e) => e.atCommit === true ? "commit" : "statement");
await R.readWithDeadline("DROP TABLE ${t}", []);
await R.readWithDeadline("DROP FUNCTION ${t}_f()", []);
console.log("OUT", atCommit, atStatement);
process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FOLDRUN_DATABASE_URL: `${u.protocol}//${u.username}@${u.host}${u.pathname}${u.search}`, FOLDRUN_DATABASE_PASSWORD: decodeURIComponent(u.password), FOLDRUN_DATABASE_DIRECT_URL: "" },
    timeout: 30_000,
    encoding: "utf8",
  });
  assert.match(r.stdout ?? "", /OUT commit statement/, `stderr: ${(r.stderr ?? "").slice(-400)}`);
});
