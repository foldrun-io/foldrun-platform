// FOL-479: a web copy that cannot get a database connection at boot (Postgres
// 53300 "too many connections", 28 Nov 2026) waits and tries again instead of
// failing its start; a failure that is not about reaching the database is
// still fatal.

import { test } from "node:test";
import assert from "node:assert/strict";
import { transientDatabaseError, transientReason, retryWhileTransient, bootComplete, markBooted, databaseWaitAt } from "../src/boot.ts";
import { DrizzleQueryError } from "drizzle-orm/errors";

const pgError = (code: string, message = "boom") => Object.assign(new Error(message), { code });

test("which errors mean the database is full or out of reach", () => {
  for (const code of ["53300", "57P03", "08006", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND"]) {
    assert.equal(transientDatabaseError(pgError(code)), true, code);
  }
  assert.equal(transientDatabaseError(new Error("timeout exceeded when trying to connect")), true);
  assert.equal(transientDatabaseError(new Error("Connection terminated unexpectedly")), true);
  assert.equal(transientDatabaseError(new Error("timeout expired")), true, "a direct connection (new Client) that did not answer in time");
  assert.equal(transientDatabaseError(new Error("sorry, too many clients already")), true);
});

test("the pooler's own errors and a migration lock that waited too long are transient, with a reason (FOL-742)", () => {
  // Dev, 5 Dec 2026: Postgres restarted under PgBouncer, which answers every client with its cached login error.
  for (const m of [
    "pooler error: server login has been failing, cached error: the database system is shutting down (server_login_retry)",
    "server login has been failing, cached error: connect failed (server_login_retry)",
    "pooler error: query_wait_timeout",
    "no more connections allowed (max_client_conn)",
    "server conn crashed?",
  ]) {
    assert.equal(transientReason(new Error(m)), "pooler", m);
  }
  // The pooler's cached error may itself be an authentication failure while the secret and the server catch up.
  assert.equal(transientDatabaseError(new Error("pooler error: server login has been failing, cached error: password authentication failed")), true);
  assert.equal(transientReason(pgError("55P03", "canceling statement due to lock timeout")), "lock_wait");
  assert.equal(transientReason(new Error("migration 0083_x.sql failed: canceling statement due to lock timeout")), "lock_wait");
  assert.equal(transientReason(pgError("53300")), "database_full");
  assert.equal(transientReason(new Error("timeout expired")), "connect");
  assert.equal(transientReason(new Error("syntax error")), null);
});

test("a pooler refusal under a drizzle query is transient: the reason is found on the error it wraps (11 Dec 2026)", () => {
  // What recoverQueue threw at boot after the RDS restart: drizzle's wrapper,
  // no code, the driver's 08P01 as its cause.
  const pooler = (message: string) => Object.assign(new Error(message), { code: "08P01", severity: "ERROR" });
  for (const m of [
    "server login has been failing, cached error: connect failed (server_login_retry)",
    "no more connections allowed (max_client_conn)",
    "pgbouncer cannot connect to server",
  ]) {
    const wrapped = new DrizzleQueryError("select * from jobs where claimed_by is not null", [], pooler(m));
    assert.equal(transientReason(wrapped), "pooler", m);
  }
  assert.equal(transientReason(new Error("Query read timeout")), "connect", "boot's pooled probe: a pooler that took the connection and never answered (Codex r1)");
  const reset = new DrizzleQueryError("select 1", [], Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }));
  assert.equal(transientReason(reset), "connect", "a connection reset under a query");
  // A real SQL fault under drizzle stays fatal.
  const sql = new DrizzleQueryError("select nope", [], Object.assign(new Error('column "nope" does not exist'), { code: "42703", severity: "ERROR" }));
  assert.equal(transientReason(sql), null);
});

test("the worker's boot waits out a drizzle-wrapped pooler refusal instead of exiting", async () => {
  let calls = 0;
  const got = await retryWhileTransient(
    async () => {
      calls++;
      if (calls < 3) throw new DrizzleQueryError("select 1", [], Object.assign(new Error("server login has been failing, cached error: connect failed (server_login_retry)"), { code: "08P01" }));
      return "loops started";
    },
    () => 1,
  );
  assert.equal(got, "loops started");
  assert.equal(calls, 3);
  assert.ok(Date.now() - databaseWaitAt() < 5_000, "the wait is recorded, for liveness's stuck-boot clock");
});

test("a failure that is not about reaching the database stays fatal", () => {
  assert.equal(transientDatabaseError(new Error("migration 0042_x.sql failed: syntax error at or near")), false);
  assert.equal(transientDatabaseError(new Error("no migration files at /app/drizzle")), false);
  assert.equal(transientDatabaseError(pgError("42P01", 'relation "x" does not exist')), false);
  assert.equal(transientDatabaseError(pgError("28P01", "password authentication failed")), false);
  assert.equal(transientDatabaseError(null), false);
  assert.equal(transientDatabaseError("53300"), false);
});

test("it keeps trying while the database is full, resets before each new try, and returns the answer", async () => {
  let calls = 0;
  let resets = 0;
  const pauses: number[] = [];
  const got = await retryWhileTransient(
    async () => {
      calls++;
      if (calls < 4) throw pgError("53300", "sorry, too many clients already");
      return "booted";
    },
    (n) => {
      pauses.push(n);
      return 1;
    },
    () => resets++,
  );
  assert.equal(got, "booted");
  assert.equal(calls, 4);
  assert.equal(resets, 3);
  assert.deepEqual(pauses, [1, 2, 3], "the pause is asked for with the attempt number, so it can grow");
});

test("a migration that failed in SQL is thrown at the first attempt, not retried", async () => {
  let calls = 0;
  await assert.rejects(
    retryWhileTransient(
      async () => {
        calls++;
        throw new Error("migration 0042_x.sql failed: syntax error");
      },
      () => 1,
    ),
    /migration 0042_x.sql failed/,
  );
  assert.equal(calls, 1);
});

test("booted only goes one way, and every copy of the module sees it", async () => {
  // Next.js gives instrumentation.ts and the routes their own copies of boot.ts.
  const other = (await import(`../src/boot.ts?copy=${Date.now()}`)) as typeof import("../src/boot.ts");
  assert.notEqual(other.markBooted, markBooted, "a second module instance");
  assert.equal(bootComplete(), false);
  assert.equal(other.bootComplete(), false);
  markBooted();
  assert.equal(bootComplete(), true);
  assert.equal(other.bootComplete(), true, "the copy /readyz imports sees the hook's mark");
});

test("the error a direct connection throws when it does not answer is the one boot waits out", async () => {
  // withDirectClient (the migration) uses `new Client` with a connection
  // timeout; its error is not the Pool's "timeout exceeded when trying to
  // connect", and was fatal: a database slow for a few seconds crash-looped
  // every pod of a rollout (1 Dec 2026, dev).
  const net = await import("node:net");
  const { Client } = await import("pg");
  const open: import("node:net").Socket[] = [];
  const silent = net.createServer((sock) => { open.push(sock); });
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const { port } = silent.address() as import("node:net").AddressInfo;
  const client = new Client({ host: "127.0.0.1", port, user: "x", database: "x", connectionTimeoutMillis: 200 });
  client.on("error", () => {});
  try {
    await client.connect();
    assert.fail("connected to a server that never answers");
  } catch (err) {
    assert.equal(transientDatabaseError(err), true, String((err as Error).message));
  } finally {
    await client.end().catch(() => {});
    for (const sock of open) sock.destroy();
    silent.close();
  }
});

test("a migration that could not reach the database yet is a warning, not an error (7 Dec 2026)", async () => {
  // Every deploy's new pod failed its first connection in its first seconds and
  // healed on the retry; logged as db.migration_failed it filled the platform's
  // error alarm. Only a failure the retry does not cover stays an error.
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/boot.ts", import.meta.url), "utf8");
  const at = src.indexOf("const applied = await migrate();");
  const block = src.slice(at, src.indexOf("throw err;", at));
  assert.match(block, /if \(transientReason\(err\)\) opsLog\("warn", "db\.migration_deferred"/);
  assert.match(block, /else opsError\("db\.migration_failed", err\)/);
  assert.equal(transientReason(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" })), "connect");
});
