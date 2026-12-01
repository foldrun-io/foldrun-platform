// FOL-489: a pooled FOLDRUN_DATABASE_URL with no FOLDRUN_DATABASE_DIRECT_URL
// is refused at boot, so LISTEN cannot silently go deaf behind PgBouncer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { poolerWithoutDirectUrl, assertDirectUrlForPooler } from "../src/db.ts";

const url = (host: string, port = "5432") => `postgres://foldrun@${host}:${port}/foldrun`;

test("a pooler-looking URL without a direct URL is found", () => {
  assert.match(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("foldrun-pgbouncer", "6432") })!, /6432/);
  assert.match(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("db.internal", "6432") })!, /6432/);
  assert.match(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("my-pgbouncer.ns.svc") })!, /pgbouncer/);
  assert.match(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("app.proxy-abc.us-east-2.rds.amazonaws.com") })!, /proxy/);
});

test("a direct URL, a plain database or no database is fine", () => {
  assert.equal(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("foldrun-pgbouncer", "6432"), FOLDRUN_DATABASE_DIRECT_URL: url("foldrun-postgres") }), null);
  assert.equal(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("foldrun-postgres") }), null);
  assert.equal(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("x.abc.us-east-2.rds.amazonaws.com") }), null);
  assert.equal(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: url("spooler-db.internal") }), null, "a name that only contains the word is not a pooler");
  assert.equal(poolerWithoutDirectUrl({}), null);
  assert.equal(poolerWithoutDirectUrl({ FOLDRUN_DATABASE_URL: "not a url" }), null);
});

test("boot refuses it, saying what to set; setting the same URL is the way out", () => {
  const pooled = { FOLDRUN_DATABASE_URL: url("foldrun-pgbouncer", "6432") };
  assert.throws(() => assertDirectUrlForPooler(pooled), /FOLDRUN_DATABASE_DIRECT_URL is not set/);
  assert.doesNotThrow(() => assertDirectUrlForPooler({ ...pooled, FOLDRUN_DATABASE_DIRECT_URL: pooled.FOLDRUN_DATABASE_URL }));
});
