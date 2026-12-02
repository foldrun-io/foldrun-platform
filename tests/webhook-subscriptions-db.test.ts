// Account webhook subscriptions (FOL-683) on Postgres: the scenario of
// webhook-subscriptions.test.ts against the real tables, and the limit held
// by two creates at once.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/webhook-subscriptions-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-webhook-subs-db-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

test("the whole life of a subscription, on Postgres", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const { installPlatform } = await import("../src/index.ts");
  installPlatform();
  const { scenario } = await import("./webhook-subscriptions-scenario.ts");
  await scenario(`ws${Date.now()}`, root);
});

test("two creates at once cannot pass the limit", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const subs = await import("../src/webhook-subscriptions.ts");
  const tenant = `wl${Date.now()}`;
  for (let i = 0; i < subs.MAX_SUBSCRIPTIONS - 1; i++) await subs.createSubscription(tenant, { url: `https://x.example/${i}`, events: ["failed"] }, null);
  const both = await Promise.allSettled([0, 1].map((i) => subs.createSubscription(tenant, { url: `https://y.example/${i}`, events: ["failed"] }, null)));
  assert.equal(both.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await subs.listSubscriptions(tenant)).length, subs.MAX_SUBSCRIPTIONS);
  const wd = await import("../src/webhook-deliveries.ts");
  await wd.deleteTenantDeliveries(tenant);
});
