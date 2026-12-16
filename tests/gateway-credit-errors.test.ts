// Exercise the meter and both tool doors without sockets (owner, 16 Dec 2026).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { CreditError } from "../src/billing.ts";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-credit-errors-"));
process.env.FOLDRUN_EDITION = "hosted";
process.env.FOLDRUN_MODEL_SUPPLY = "1";
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_REDIS_URL;
delete process.env.REDIS_URL;

const { billing } = await import("../src/billing.ts");
const door = await import("../src/gateway-door.ts");
const gw = await import("../src/model-gateway.ts");
const { resetModelUsageForTests } = await import("../src/model-usage.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
const { hop_ } = await import("../src/ssrf.ts");

const message = { model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "news?" }] };
function creditError(claude: boolean): CreditError {
  return {
    type: claude ? "subscription_credit_used" : "credits_empty",
    needs: { name: "claude-x", balance: claude ? "subscription_credit" : "credits" },
    balances: { credits: 0, subscription_credit: claude ? 0 : 17 },
    plan_adds: { credits: 300, subscription_credit: 50000 },
    top_up_url: "https://example.com/top-up", message: "Top up to continue.",
  };
}

function setup(t: TestContext, deps: Partial<import("../src/model-gateway.ts").GatewayDeps>) {
  resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  const b = billing();
  const saved = { enabled: b.enabled, creditError: b.creditError, toolPrice: b.toolPrice };
  b.enabled = () => true;
  b.toolPrice = () => 0;
  b.creditError = async (_tenant, _name, claude) => creditError(!!claude);
  gw.setGatewayDepsForTests({
    key: () => "test-key-0000", host: () => "api.example.com",
    price: () => ({ version: 1, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 }),
    balance: async () => 10, meterPot: async () => null,
    entitlement: async () => ({ kind: "active", source: "subscription", plan: "pro", paidThrough: "2027-01-10T00:00:00.000Z", renews: true }),
    ...deps,
  });
  door.setGatewayAccountRouteForTests(() => ({ kind: "supply", provider: "anthropic" }));
  door.setGatewayKeyLookupForTests(async (hash) => ({ id: "k1", tenant: "acme", hash, purpose: "gateway", gateway: { capUsd: 5, dailyUsd: null } }) as never);
  door.setGatewayTouchForTests(async () => {});
  t.after(async () => {
    await door.drainDirectTools(5000);
    door.setGatewayAccountRouteForTests(null);
    door.setGatewayKeyLookupForTests(null);
    door.setGatewayTouchForTests(null);
    door.setServerToolRunnersForTests(null);
    gw.setGatewayDepsForTests(null);
    Object.assign(b, saved);
  });
}

async function request(url: string, body?: object) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method: body ? "POST" : "GET", url, complete: true,
    headers: { "x-api-key": "mda_test", "anthropic-version": "2023-06-01", "content-type": "application/json" },
  });
  const res = new door.GatewayResponseForTests();
  const reply = text(res.out);
  await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
  return { ...await res.head, body: JSON.parse(await reply) };
}

test("only direct Claude messages can need subscription credit, never an end customer's call", async (t) => {
  setup(t, { balance: async () => 0, planCover: async () => ({ kind: "wallet", creditUsed: true }) });
  for (const customer of ["shopper", undefined]) {
    const who = { tenant: "acme", kind: "coding" as const, ...(customer ? { customer, planCover: false as const } : {}) };
    const r = await gw.admitCall(who, "anthropic", "POST", "/v1/messages", Buffer.from(JSON.stringify(message)));
    assert.ok("refuse" in r);
    assert.deepEqual(r.refuse.creditError, creditError(!customer));
  }
});

const debate = { input: { topic: "news" }, options: { model: "anthropic/claude-x", against: "openai" } };
// Without the hosted overlay the same call goes through extraUsageRoom.
const noRoom = async () => ({ status: 402, code: "wallet_only_unfunded", message: "already held" });

test("a debate refused at the second model keeps the original credit error in a 402 and a detached result", async (t) => {
  setup(t, { walletOnlyRoom: noRoom, extraUsageRoom: noRoom });
  let reads = 0;
  billing().creditError = async () => ({ ...creditError(false), message: `snapshot ${++reads}` });
  const sync = await request("/v1/debate", debate);
  assert.equal(sync.status, 402, JSON.stringify(sync.body));
  assert.deepEqual(sync.body.error, { ...creditError(false), message: "snapshot 1" });
  const pending = await request("/v1/debate?wait=0", debate);
  assert.equal(pending.status, 202);
  assert.ok(await door.drainDirectTools(5000));
  const poll = await request(pending.headers.location!);
  assert.equal(poll.status, 200);
  assert.equal(poll.body.status, "failed");
  assert.deepEqual(poll.body.error, { ...creditError(false), message: "snapshot 2" });
  assert.equal(reads, 2);
});

test("a debate keeps the structured refusal when the wait expires during the balance read", async (t) => {
  setup(t, { walletOnlyRoom: noRoom, extraUsageRoom: noRoom });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  billing().creditError = async () => {
    t.mock.timers.tick(1000);
    return creditError(true);
  };
  const pending = await request("/v1/debate?wait=1", debate);
  assert.equal(pending.status, 202);
  assert.ok(await door.drainDirectTools(5000));
  const poll = await request(pending.headers.location!);
  assert.equal(poll.status, 200);
  assert.deepEqual(poll.body.error, creditError(true));
});

for (const commit of [false, true]) {
  test(`a non-streaming tool turn reports a middle round paid from credits in the ${commit ? "body after keepalive" : "header"}`, async (t) => {
    let round = 0;
    setup(t, { planCover: async () => round === 1 ? { kind: "wallet", creditUsed: true } : { kind: "covered" } });
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    t.mock.method(hop_, "fetch", async () => {
      const tool = ++round < 3;
      const block = tool ? { type: "tool_use", name: "web_search", id: "t" + round, input: { query: "news " + round } } : { type: "text", text: "done" };
      return Response.json({ id: "m", type: "message", role: "assistant", model: "claude-x", content: [block], stop_reason: tool ? "tool_use" : "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
    });
    door.setServerToolRunnersForTests(() => ({
      search: async () => {
        if (commit && round === 1) t.mock.timers.tick(door.JSON_COMMIT_MS + 5000);
        return { results: [], via: "fake" };
      },
      fetchPage: async () => ({ error: "unavailable" }),
    }));
    const r = await request("/v1/messages", { ...message, tools: [{ type: "web_search_20250305", name: "web_search" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(round, 3, JSON.stringify(r.body));
    assert.equal(r.headers["foldrun-paid-from"], commit ? undefined : "credits");
    assert.equal(r.body.paid_from, commit ? "credits" : undefined);
    assert.equal(r.body.content.at(-1).text, "done");
  });
}
