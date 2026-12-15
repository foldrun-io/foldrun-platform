// A team whose brand sells no plan (owner, 15 Dec 2026: only CloudAgent
// sells subscriptions) is told to top up, never to choose a plan: the
// refusal's code and words, and the fix the error catalog gives for it.
//
//   node --test tests/entitlement-top-up.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { noEntitlement, refusalOf, SUBSCRIPTION_REQUIRED, TOP_UP_REQUIRED } from "../src/entitlement.ts";
import { foldrunError } from "../src/error-catalog.ts";

test("no entitlement where plans are not sold: top_up_required, in words that name the wallet and no plan", () => {
  const e = noEntitlement({ kind: "none", plansSold: false });
  assert.equal(e.code, TOP_UP_REQUIRED);
  assert.match(e.message, /top up/);
  assert.doesNotMatch(e.message, /subscription|plan/);
  const r = refusalOf({ kind: "none", plansSold: false })!;
  assert.equal(r.code, TOP_UP_REQUIRED);
  assert.equal(r.status, 402);
});

test("no entitlement where plans are sold: subscription_required, as before", () => {
  assert.equal(noEntitlement({ kind: "none" }).code, SUBSCRIPTION_REQUIRED);
  assert.equal(refusalOf({ kind: "none" })!.code, SUBSCRIPTION_REQUIRED);
});

test("the error catalog's fix for top_up_required is a top-up", () => {
  const f = foldrunError(TOP_UP_REQUIRED, 402);
  assert.ok(f);
  assert.match(JSON.stringify(f), /billing top-up/);
});

test("the catalog's pay_as_you_go_off fix names no plan, and a direct tool refusal keeps top_up_required (Codex)", async () => {
  assert.doesNotMatch(JSON.stringify(foldrunError("pay_as_you_go_off", 402)), /plan/);
  const { toolRefusalCode } = await import("../src/wallet-only.ts");
  assert.equal(toolRefusalCode(TOP_UP_REQUIRED), TOP_UP_REQUIRED);
  assert.equal(toolRefusalCode("subscription_required"), "tool_refused");
  assert.ok(foldrunError("plan_ended", 402));
  assert.ok(foldrunError("login_key_retired", 403));
});

test("a run whose plan is gone mid-run, where plans are not sold: run it again, or top up; elsewhere the old words (Codex)", async () => {
  const { runPlanGone } = await import("../src/entitlement.ts");
  assert.equal(runPlanGone({ kind: "none", plansSold: false })?.code, TOP_UP_REQUIRED);
  assert.equal(runPlanGone({ kind: "active", plan: "wallet", source: "wallet", paidThrough: null, renews: false, plansSold: false })?.code, "plan_ended");
  assert.equal(runPlanGone({ kind: "none" }), null);
  assert.ok(foldrunError("login_key_unfunded", 403));
});
