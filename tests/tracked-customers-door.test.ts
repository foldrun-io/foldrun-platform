// The gateway's one adapter for every customer door's refusal (plan limits
// slice 1b, gateway-door.ts customerFail): a new end customer past the plan
// is 402 in Anthropic's shape with `planLimit` inside `error`; the account's
// first sightings past their minute 429 with Retry-After; a sighting that
// could not be recorded 503; a block as before.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-tracked-door-"));
delete process.env.FOLDRUN_DATABASE_URL;
const door = await import("../src/gateway-door.ts");
const { PlanLimitRefused } = await import("../src/plan-limits.ts");
const { TooManyNewCustomers, TrackingUnavailable } = await import("../src/tracked-customers.ts");
const { CustomerRefused } = await import("../src/customers.ts");

async function answer(err: unknown): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: { type: string; error: Record<string, unknown> } }> {
  const server = http.createServer((_req, res) => door.customerFail(res, err, "c-1"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/`);
    return { status: res.status, headers: Object.fromEntries(res.headers) as http.IncomingHttpHeaders, body: (await res.json()) as { type: string; error: Record<string, unknown> } };
  } finally {
    server.close();
  }
}

const answerOf = {
  on: true,
  tier: "starter" as const,
  table: { wallet: {}, starter: { end_customers: 10 }, pro: { end_customers: 100 }, max: { end_customers: "unlimited" } } as never,
  forSale: ["starter", "pro", "max"] as ("starter" | "pro" | "max")[],
  planUrl: "https://dash.example/dashboard/billing/plans",
};

test("a new end customer past the plan: 402 billing_error, code plan_limit, planLimit inside error, no count", async () => {
  const r = await answer(new PlanLimitRefused(answerOf, "end_customers", null, { allowed: 10, needed: 11, what: "the Starter plan includes 10 end customers, and this one is new" }));
  assert.equal(r.status, 402);
  assert.equal(r.body.type, "error");
  assert.equal(r.body.error.type, "billing_error");
  assert.equal(r.body.error.code, "plan_limit");
  const pl = r.body.error.planLimit as { limit: string; current: unknown; allowed: number; upgrade: { plan: string } };
  assert.equal(pl.limit, "end_customers");
  assert.equal(pl.current, null);
  assert.equal(pl.allowed, 10);
  assert.equal(pl.upgrade.plan, "pro");
});

test("first sightings past the account's minute: 429 with Retry-After; not recorded: 503; blocked: 403 as before", async () => {
  const many = await answer(new TooManyNewCustomers(17));
  assert.equal(many.status, 429);
  assert.equal(many.headers["retry-after"], "17");
  assert.equal(many.body.error.code, "customer_new_rate");
  const lost = await answer(new TrackingUnavailable("c-1"));
  assert.equal(lost.status, 503);
  assert.equal(lost.body.error.code, "customer_unrecorded");
  const blocked = await answer(new CustomerRefused(403, "customer_blocked", "customer c-1 is blocked by this account"));
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "customer_blocked");
  const other = await answer(new Error("boom"));
  assert.equal(other.status, 503);
  assert.match(String(other.body.error.message), /block list/);
});
