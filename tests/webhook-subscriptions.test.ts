// Account webhook subscriptions (FOL-683) on the file stores: made with a
// secret shown once, every event notify: sends published to the ones that
// take it, signed with their own secret, retried, redelivered, tested,
// turned off, switched off, deleted. The input checks too.
// webhook-subscriptions-db.test.ts runs the same scenario on Postgres.
//
//   node --test tests/webhook-subscriptions.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-webhook-subs-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_SECRET_KEY ??= "webhook-subs-test-key";
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
delete process.env.FOLDRUN_DATABASE_URL;

await import("../src/index.ts");
const { installPlatform } = await import("../src/index.ts");
installPlatform();
const { scenario } = await import("./webhook-subscriptions-scenario.ts");
const subs = await import("../src/webhook-subscriptions.ts");

test("the whole life of a subscription, on the files", async () => {
  await scenario("acme", root);
  // Its own file: the notify: deliveries file is never written by it.
  assert.equal(fs.existsSync(path.join(root, ".webhook-deliveries", "acme.json")), false);
});

test("what a create or a patch may say", () => {
  const ok = { url: "https://hooks.example.com/in", events: ["failed", "asking", "*"] };
  assert.equal(subs.subscriptionProblem(ok, { partial: false }), null);
  assert.match(subs.subscriptionProblem({ events: ["failed"] }, { partial: false }) ?? "", /url/);
  assert.match(subs.subscriptionProblem({ ...ok, url: "ftp://x" }, { partial: false }) ?? "", /http/);
  assert.match(subs.subscriptionProblem({ ...ok, url: "https://u:p@x.example/" }, { partial: false }) ?? "", /user or password/);
  assert.match(subs.subscriptionProblem({ ...ok, events: [] }, { partial: false }) ?? "", /events is a list/);
  assert.match(subs.subscriptionProblem({ ...ok, events: ["running"] }, { partial: false }) ?? "", /unknown event: running/);
  assert.match(subs.subscriptionProblem({ ...ok, events: ["test"] }, { partial: false }) ?? "", /unknown event: test/);
  assert.match(subs.subscriptionProblem({ ...ok, workspaces: ["../x"] }, { partial: false }) ?? "", /workspace names/);
  assert.match(subs.subscriptionProblem({ ...ok, secret: "mine" }, { partial: false }) ?? "", /unknown field: secret/);
  assert.equal(subs.subscriptionProblem({ enabled: false }, { partial: true }), null);
  assert.match(subs.subscriptionProblem({ enabled: "no" }, { partial: true }) ?? "", /true or false/);
  assert.match(subs.subscriptionProblem([], { partial: true }) ?? "", /JSON object/);
});

test("a guarded install takes https only, and never a private address", async () => {
  delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  try {
    assert.match((await subs.urlProblem("http://hooks.example.com/in")) ?? "", /https/);
    assert.ok(await subs.urlProblem("https://127.0.0.1/in"), "a loopback address is refused");
    assert.ok(await subs.urlProblem("https://169.254.169.254/latest"), "the metadata address is refused");
  } finally {
    process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  }
});

test("the secret is sealed at rest", async () => {
  const made = await subs.createSubscription("sealed", { url: "https://hooks.example.com/x", events: ["failed"] }, null);
  const raw = fs.readFileSync(path.join(root, ".webhook-subscriptions", "sealed.json"), "utf8");
  assert.ok(!raw.includes(made.secret.slice(6)), "the file never holds the secret in the clear");
  assert.equal((await subs.subscriptionWithSecret("sealed", made.subscription.id))?.secret, made.secret);
});
