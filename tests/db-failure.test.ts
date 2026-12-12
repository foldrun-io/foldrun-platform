// FOL-797: tick_failed said only where it failed. It now carries a word for why.
import { test } from "node:test";
import assert from "node:assert/strict";

const { dbFailureReason } = await import("../src/db-failure.ts");

const drizzle = (sql: string, cause: Error) => Object.assign(new Error(`Failed query: ${sql}\nparams: s3cret-token`), { cause });

test("a driver or pooler phrase gives its word, through drizzle's wrapper", () => {
  const cases: Array<[string, string]> = [
    ["timeout exceeded when trying to connect", "checkout_timeout"],
    ["Connection terminated unexpectedly", "connection_lost"],
    ["server login has been failing, cached error: connect failed (server_login_retry)", "pooler_login_failing"],
    ["no more connections allowed (max_client_conn)", "too_many_clients"],
    ["the database system is starting up", "database_restarting"],
    ["read ECONNRESET", "socket_reset"],
    ["connect ECONNREFUSED 10.0.0.1:6432", "refused"],
    ["something nobody planned for", "other"],
  ];
  for (const [msg, word] of cases) assert.equal(dbFailureReason(drizzle("SELECT 1", new Error(msg))), word, msg);
});

test("the query text and its parameters are never read, and the answer is always a short word", () => {
  // The SQL itself names a phrase that would match; only the cause counts.
  const e = drizzle("SELECT 'connection terminated unexpectedly' FROM t WHERE k='s3cret-token'", new Error("weird"));
  assert.equal(dbFailureReason(e), "other");
  for (const x of [e, null, undefined, "text", 42, { message: "ECONNRESET s3cret-token" }, Object.assign(new Error("x"), { cause: new Error("y") })]) {
    assert.match(dbFailureReason(x), /^[a-z][a-z_]{0,31}$/);
  }
});
