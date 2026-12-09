// billing_unreadable says when to ask again, and why it happened is logged
// (9 Dec 2026: cloudhost's burst got a 503 with no Retry-After, and the pool
// timeout behind it was in no log line).
//
//   node --test tests/entitlement-unreadable.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { BillingRefusal, BILLING_UNREADABLE, BILLING_UNREADABLE_RETRY_AFTER, refusalOf } from "../src/entitlement.ts";

test("an unreadable subscription is a 503 that says when to come back; the other refusals carry no retry", () => {
  const r = refusalOf({ kind: "unreadable" })!;
  assert.ok(r instanceof BillingRefusal);
  assert.equal(r.status, 503);
  assert.equal(r.code, BILLING_UNREADABLE);
  assert.equal(r.retryAfter, BILLING_UNREADABLE_RETRY_AFTER);
  assert.ok(BILLING_UNREADABLE_RETRY_AFTER >= 1);
  assert.equal(refusalOf({ kind: "none" })!.retryAfter, undefined, "no subscription is not a matter of waiting");
});
