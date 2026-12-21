// Public egress checks for older leases that route Claude through a login.

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FOLDRUN_EDITION = "self-hosted";
delete process.env.FOLDRUN_BILLING;
process.env.FOLDRUN_MODEL_SUPPLY = "1";
process.env.FOLDRUN_EGRESS_URL = "http://proxy.example.com";
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_REDIS_URL;
delete process.env.REDIS_URL;

const { PH, subscriptionRunFixture } = await import("./subscription-runs-fixture.ts");

test("a login lease only grants Claude's model routes, with the placeholder in x-api-key", async (t) => {
  const { call, upstream } = await subscriptionRunFixture(t);
  assert.equal((await call("/v1/messages", { authorization: `Bearer ${PH}` })).status, 403);
  const other = await call("/v1/files");
  assert.equal(other.status, 403);
  assert.match(other.text, /serves? POST \/v1\/messages/);
  assert.equal(upstream.length, 0);
});

test("a full pool without an API key asks the run to retry", async (t) => {
  const { call, upstream } = await subscriptionRunFixture(t, { busy: true, legacy: true });
  const res = await call();
  assert.equal(res.status, 503, res.text);
  assert.ok(Number(res.headers["retry-after"]) >= 60);
  assert.equal(JSON.parse(res.text).error.message, "Claude is busy right now. Please try again.");
  assert.match(res.text, /supply_busy/);
  assert.equal(upstream.length, 0);
});
