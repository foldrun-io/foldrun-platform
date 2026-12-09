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
    env: { ...process.env, FOLDRUN_DATABASE_URL: `${u.protocol}//${u.username}@${u.host}${u.pathname}${u.search}`, FOLDRUN_DATABASE_PASSWORD: decodeURIComponent(u.password), FOLDRUN_DATABASE_DIRECT_URL: "", FOLDRUN_DATABASE_POOL: String(pool) },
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
    const lent = await D.txHolding(async (t, c) => D.onConnection(c, async () => {
      const [pid] = (await D.orm().execute(sql\`SELECT pg_backend_pid() AS p\`)).rows;
      const [own] = (await t.execute(sql\`SELECT pg_backend_pid() AS p\`)).rows;
      return pid.p === own.p ? "same" : "other";
    }));
    console.log("LENT", lent, Date.now() - t1 < 4_500 ? "fast" : "slow");`);
  assert.match(r.out, /NESTED "timeout exceeded when trying to connect" slow/, `the unlent read waits for the pool (stderr: ${r.err})`);
  assert.match(r.out, /LENT same fast/, `the lent read is on the held connection (stderr: ${r.err})`);
});

test("work that outlives the lend goes back to the pool; a handle kept from it sends nothing", live, () => {
  const r = inProcess(2, `
    let late, kept;
    await D.txHolding(async (t, c) => D.onConnection(c, async () => {
      kept = D.orm();
      late = new Promise((res) => setTimeout(() => res(D.orm()), 50));
    }));
    const after = await late;
    console.log("AFTER", after === D.orm() ? "pool" : "lent");
    const [r] = (await after.execute(sql\`SELECT 3 AS n\`)).rows;
    console.log("READ", r.n);
    console.log("KEPT", await kept.execute(sql\`SELECT 4\`).then(() => "sent", (e) => (e.cause ?? e).message.includes("has ended") ? "refused" : e.message));`);
  assert.match(r.out, /AFTER pool/, `stderr: ${r.err}`);
  assert.match(r.out, /READ 3/, `stderr: ${r.err}`);
  assert.match(r.out, /KEPT refused/, `stderr: ${r.err}`);
});

test("a lent read that fails and is caught leaves the holder's transaction usable; a tx() inside is refused", live, () => {
  const r = inProcess(1, `
    const out = await D.txHolding(async (t, c) => {
      const [x] = (await t.execute(sql\`SELECT txid_current() AS x\`)).rows;
      const caught = await D.onConnection(c, async () => D.orm().execute(sql\`SELECT 1/0\`).then(() => "no error", () => "caught"));
      const [after] = (await t.execute(sql\`SELECT 5 AS n\`)).rows;
      const nested = await D.onConnection(c, async () => D.tx(async (u) => u.execute(sql\`SELECT 1\`)).then(() => "ran", (e) => (e.cause ?? e).message.includes("transaction control") ? "refused" : e.message));
      const hidden = await D.onConnection(c, async () => D.orm().execute(sql.raw("/* x */ -- y\\n COMMIT")).then(() => "ran", (e) => (e.cause ?? e).message.includes("transaction control") ? "refused" : e.message));
      const nestedComment = await D.onConnection(c, async () => D.orm().execute(sql.raw("/* a /* b */ c */ COMMIT")).then(() => "ran", (e) => (e.cause ?? e).message.includes("transaction control") ? "refused" : e.message));
      const crComment = await D.onConnection(c, async () => D.orm().execute(sql.raw("-- x\\r COMMIT")).then(() => "ran", (e) => (e.cause ?? e).message.includes("transaction control") ? "refused" : e.message));
      const two = await D.onConnection(c, async () => D.orm().execute(sql.raw("SELECT 1; COMMIT")).then(() => "ran", () => "refused"));
      const [still] = (await t.execute(sql\`SELECT 6 AS n, txid_current_if_assigned() AS x\`)).rows;
      // Still the holder's transaction: "SELECT 1; COMMIT" did not commit it (r3 #1).
      return [caught, after.n, nested, hidden, nestedComment, crComment, two, still.n, String(still.x) === String(x.x) ? "same-tx" : "committed"].join(" ");
    });
    console.log("OUT", out);`);
  assert.match(r.out, /OUT caught 5 refused refused refused refused refused 6 same-tx/, `stderr: ${r.err}`);
});

test("a connection the database refuses when a held transaction opens is the database layer's fault, marked so (Codex r4 #4)", live, () => {
  const u = new URL(url!);
  const db = JSON.stringify(path.resolve("src/db.ts"));
  const code = `const D = await import(${db});\nconst e = await D.txHolding(async () => 1).then(() => null, (e) => e);\nconsole.log("ERR", e?.code, e?.database === true ? "marked" : "bare");\nprocess.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, FOLDRUN_DATABASE_URL: `postgres://${u.username}@127.0.0.1:1${u.pathname}`, FOLDRUN_DATABASE_PASSWORD: "x", FOLDRUN_DATABASE_DIRECT_URL: "", FOLDRUN_DATABASE_POOL: "1" },
    timeout: 30_000,
    encoding: "utf8",
  });
  assert.match(r.stdout ?? "", /ERR ECONNREFUSED marked/, `stderr: ${(r.stderr ?? "").slice(-400)}`);
});
