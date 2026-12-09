// One caller, one connection (9 Dec 2026): a caller holding a transaction
// lends it to what it awaits (db.ts onConnection), so the pool is never asked
// for a second connection while the first is held. Against Postgres:
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/db-lend.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const live = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

/** Runs `body` in a fresh process with a pool of `pool`; answers its stdout. */
function inProcess(pool: number, body: string): { out: string; err: string } {
  const u = new URL(url!);
  const db = JSON.stringify(path.resolve("src/db.ts"));
  const code = `const D = await import(${db}); const { sql } = await import("drizzle-orm");\n${body}\nprocess.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FOLDRUN_DATABASE_URL: `${u.protocol}//${u.username}@${u.host}${u.pathname}`, FOLDRUN_DATABASE_PASSWORD: u.password, FOLDRUN_DATABASE_POOL: String(pool) },
    timeout: 30_000,
    encoding: "utf8",
  });
  return { out: r.stdout ?? "", err: (r.stderr ?? "").slice(-400) };
}

test("a read inside a held transaction asks the pool for a second connection and waits out its timeout — unless the transaction is lent", live, () => {
  const r = inProcess(1, `
    const t0 = Date.now();
    // As reserveAdmission held it: a transaction, and a helper that reads through the ORM.
    const nested = await D.tx(async () => D.orm().execute(sql\`SELECT 1\`).then(() => "ok", (e) => (e.cause ?? e).message)).catch((e) => (e.cause ?? e).message);
    console.log("NESTED", JSON.stringify(nested), Date.now() - t0 >= 4_500 ? "slow" : "fast");
    const t1 = Date.now();
    const lent = await D.tx(async (t) => D.onConnection(t, async () => {
      const [pid] = (await D.orm().execute(sql\`SELECT pg_backend_pid() AS p\`)).rows;
      const [own] = (await t.execute(sql\`SELECT pg_backend_pid() AS p\`)).rows;
      // A tx() inside is a savepoint of the lent one, not a second connection.
      const inner = await D.tx(async (u) => (await u.execute(sql\`SELECT 2 AS n\`)).rows[0].n);
      return pid.p === own.p && inner === 2 ? "same" : "other";
    }));
    console.log("LENT", lent, Date.now() - t1 < 4_500 ? "fast" : "slow");`);
  assert.match(r.out, /NESTED "timeout exceeded when trying to connect" slow/, `the unlent read waits for the pool (stderr: ${r.err})`);
  assert.match(r.out, /LENT same fast/, `the lent read is on the held connection (stderr: ${r.err})`);
});

test("work that outlives the lend goes back to the pool, never to the handed-back connection", live, () => {
  const r = inProcess(2, `
    let late;
    await D.tx(async (t) => D.onConnection(t, async () => {
      late = new Promise((res) => setTimeout(() => res(D.orm()), 50));
    }));
    const after = await late;
    console.log("AFTER", after === D.orm() ? "pool" : "lent");
    const [r] = (await after.execute(sql\`SELECT 3 AS n\`)).rows;
    console.log("READ", r.n);`);
  assert.match(r.out, /AFTER pool/, `stderr: ${r.err}`);
  assert.match(r.out, /READ 3/, `stderr: ${r.err}`);
});
