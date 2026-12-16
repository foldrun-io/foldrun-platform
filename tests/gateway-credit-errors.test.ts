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
  const head = await res.head;
  if (head.headers["content-type"]?.startsWith("text/event-stream")) return { ...head, body: await reply };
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

const fastMessage = { ...message, speed: "fast" };

function pooledClaude(t: TestContext, deps: Partial<import("../src/model-gateway.ts").GatewayDeps> = {}) {
  const rate = { version: 1, inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.4, cacheWritePerMTok: 5, maxOutputTokens: 8000 };
  const picks: boolean[] = [];
  const records: (boolean | undefined)[] = [];
  const holds: number[] = [];
  setup(t, {
    price: (_provider, id) => id === "fast:claude-x" ? { ...rate, inputPerMTok: 8, outputPerMTok: 40 } : id.startsWith("fast:") ? null : rate,
    planCover: async () => assert.fail("fast mode must never draw on subscription credit"),
    walletOnlyRoom: async (_tenant, usd) => { holds.push(usd); return null; },
    ...deps,
  });
  const b = billing();
  const oldCharge = b.modelChargeOf;
  b.modelChargeOf = (usd) => usd * 1.25;
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick(_who, _model, _now, metered) {
      picks.push(!!metered);
      return { login: "a", token: "pool-token" };
    },
    async record(_who, call) { records.push(call.extra); },
    async shareOf() { return null; },
  }));
  t.after(() => {
    if (oldCharge) b.modelChargeOf = oldCharge;
    else delete b.modelChargeOf;
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayLoginPoolForTests(null);
  });
  return { picks, records, holds };
}

test("a subscriber's fast pool call holds and charges credits at fast rates × margin, leaving standard calls on the share", async (t) => {
  const { picks, records, holds } = pooledClaude(t);
  const usage = await import("../src/model-usage.ts");
  const { usageBreakdowns } = await import("../src/usage-breakdown.ts");
  const sent: unknown[] = [];
  let speed = "fast";
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer pool-token");
    sent.push(JSON.parse(String(init.body)).speed);
    return Response.json({ usage: { input_tokens: 100, output_tokens: 50, speed } });
  });
  const fast = await request("/v1/messages", { ...fastMessage, service_tier: "standard_only", inference_geo: "global" });
  assert.equal(fast.status, 200, JSON.stringify(fast.body));
  assert.equal(fast.headers["foldrun-paid-from"], "credits");
  const id = fast.headers["foldrun-call-id"]!;
  const [cost] = await usage.callCosts("acme", [id]);
  assert.equal(cost.model, message.model);
  assert.equal(cost.speed, "fast");
  assert.equal(cost.listUsd, 0.0028);
  assert.equal(cost.chargedUsd, 0.0035);
  const day = usage.dayOf(new Date());
  const [row] = await usage.callsInDays("acme", day, day);
  assert.equal(row.payerReason, gw.WALLET_TOPUP_REASON);
  assert.ok(!row.covered);
  assert.equal(holds.length, 1);
  assert.ok(holds[0]! >= 100 * 40 / 1e6 * 1.25);

  speed = "standard";
  const standard = await request("/v1/messages", message);
  assert.equal(standard.status, 200);
  assert.equal(standard.headers["foldrun-call-id"], undefined);
  assert.equal(standard.headers["foldrun-paid-from"], undefined);
  assert.equal(holds.length, 1);
  assert.deepEqual(picks, [true, false]);
  assert.deepEqual(records, [true, false]);

  // A provider reporting standard on a fast request changes the rate, never the payer.
  const slower = await request("/v1/messages", fastMessage);
  const [other] = await usage.callCosts("acme", [slower.headers["foldrun-call-id"]!]);
  assert.equal(other.chargedUsd, 0.00175);
  assert.ok(!("speed" in other));
  assert.deepEqual(sent, ["fast", undefined, "fast"]);
  assert.deepEqual(records, [true, false, true]);
  const { tokens } = await usageBreakdowns("acme", { storageBytes: 0 });
  assert.deepEqual(tokens.byModel.map((r) => [r.model, r.speed, r.calls, r.providerCostUsd]), [
    ["claude-x (fast)", "fast", 1, 0.0028], ["claude-x", undefined, 1, 0.0014],
  ]);
});

test("empty credits on a fast pool request keep the S8 balances, top-up URL and says fast mode is paid from credits", async (t) => {
  const { holds } = pooledClaude(t, { toppedUp: async () => 0 });
  const sent = t.mock.method(hop_, "fetch", async () => Response.json({}));
  const r = await request("/v1/messages", fastMessage);
  assert.equal(r.status, 402, JSON.stringify(r.body));
  const error = r.body.error;
  assert.deepEqual(error, { ...creditError(false), needs: { balance: "credits", name: "fast mode" }, message: error.message });
  assert.match(error.message, /fast mode/i);
  assert.match(error.message, /Fast mode is paid from credits/);
  assert.ok(error.message.includes(error.top_up_url));
  assert.equal(holds.length, 0);
  assert.equal(sent.mock.callCount(), 0);
});

test("a fast refusal at the wallet hold reads both balances once and never switches to the plan", async (t) => {
  pooledClaude(t, { walletOnlyRoom: noRoom });
  let reads = 0;
  billing().creditError = async (_tenant, _name, claude) => {
    reads++;
    return creditError(!!claude);
  };
  const sent = t.mock.method(hop_, "fetch", async () => Response.json({}));
  const r = await request("/v1/messages", fastMessage);
  assert.equal(r.status, 402);
  assert.equal(r.body.error.type, "credits_empty");
  assert.deepEqual(r.body.error.balances, { credits: 0, subscription_credit: 17 });
  assert.match(r.body.error.message, /Fast mode is paid from credits.*top up/i);
  assert.equal(reads, 1);
  assert.equal(sent.mock.callCount(), 0);
});

test("a fast rate covers neither a priority tier nor US inference, and an unpriced model still refuses", async (t) => {
  const { picks, holds } = pooledClaude(t);
  for (const extra of [{ service_tier: "auto" }, { inference_geo: "us" }, { model: "claude-y" }]) {
    const r = await request("/v1/messages", { ...fastMessage, ...extra });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "premium_not_offered");
  }
  assert.deepEqual(picks, []);
  assert.deepEqual(holds, []);
});

test("routing a priced fast request checks premium fields without decoding the body twice", (t) => {
  pooledClaude(t);
  const body = Buffer.from(JSON.stringify({ ...fastMessage, inference_geo: "us" }));
  const decode = t.mock.method(body, "toString");
  const route = door.routeOf("POST", "/v1/messages", body);
  assert.ok("error" in route);
  assert.equal(route.code, "premium_not_offered");
  assert.match(route.error, /inference region/);
  assert.equal(decode.mock.callCount(), 1);
});

test("a fast 429 passes through once with retry-after, including through the server tool loop", async (t) => {
  const { picks, records } = pooledClaude(t);
  const busy = { type: "error", error: { type: "rate_limit_error", message: "fast busy" } };
  const sends: string[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    sends.push(JSON.parse(String(init.body)).speed);
    return Response.json(busy, { status: 429, headers: { "retry-after": "1", "anthropic-ratelimit-unified-status": "rejected" } });
  });
  const tools = [{ type: "web_search_20250305", name: "web_search" }];
  for (const extra of [{}, { tools }, { tools, stream: true }]) {
    const r = await request("/v1/messages", { ...fastMessage, ...extra });
    assert.equal(r.status, 429, JSON.stringify(r.body));
    assert.equal(r.headers["retry-after"], "1");
    assert.deepEqual(r.body, busy);
  }
  assert.deepEqual(sends, ["fast", "fast", "fast"]);
  assert.deepEqual(picks, [true, true, true]);
  assert.deepEqual(records, [true, true, true]);
  const { callsInDays, dayOf } = await import("../src/model-usage.ts");
  const day = dayOf(new Date());
  assert.deepEqual((await callsInDays("acme", day, day)).map((r) => [r.status, r.costUsd]), [["closed", 0], ["closed", 0], ["closed", 0]]);
});

test("a metered global request can retry at standard speed after a fast credit refusal", async (t) => {
  pooledClaude(t, { toppedUp: async () => 0, planCover: async () => ({ kind: "covered" }) });
  door.setGatewayAccountRouteForTests(() => ({ kind: "supply", provider: "anthropic" }));
  const sent = t.mock.method(hop_, "fetch", async () => Response.json({ usage: { input_tokens: 10, output_tokens: 5 } }));
  const fast = { ...fastMessage, inference_geo: "global" };
  const refused = await request("/v1/messages", fast);
  assert.equal(refused.status, 402, JSON.stringify(refused.body));
  const standard = { ...fast, speed: "standard" };
  const retry = await request("/v1/messages", standard);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  const premium = await request("/v1/messages", { ...standard, inference_geo: "us" });
  assert.equal(premium.status, 400);
  assert.equal(premium.body.error.code, "unpriced_field");
  assert.equal(sent.mock.callCount(), 1);
});

for (const plansSold of [undefined, false] as const) {
  test(`metered fast requests preserve ${plansSold === false ? "top-up" : "subscription"} guidance without entitlement`, async (t) => {
    pooledClaude(t, { balance: async () => 0, entitlement: async () => ({ kind: "none", plansSold }) });
    door.setGatewayAccountRouteForTests(() => ({ kind: "supply", provider: "anthropic" }));
    const error = { ...creditError(false), balances: { credits: 0, subscription_credit: 0 },
      message: plansSold === false ? "Top up to continue." : "Choose a plan or top up to continue." };
    billing().creditError = async () => error;
    const sent = t.mock.method(hop_, "fetch", async () => Response.json({}));
    for (const speed of ["standard", "fast"]) {
      const r = await request("/v1/messages", { ...message, speed });
      assert.equal(r.status, 402, JSON.stringify(r.body));
      assert.deepEqual(r.body.error, error);
    }
    assert.equal(sent.mock.callCount(), 0);
  });
}

test("without a plan or a funded wallet, fast and standard keep the same billing guidance", async (t) => {
  const { picks } = pooledClaude(t);
  const { setEntitlementForTests } = await import("../src/entitlement.ts");
  door.setGatewayLoginAllowedForTests(() => false);
  setEntitlementForTests(() => ({ kind: "none" }));
  t.after(() => setEntitlementForTests(null));
  const error = { ...creditError(false), balances: { credits: 0, subscription_credit: 0 }, message: "Choose a plan or top up to continue." };
  billing().creditError = async () => error;
  for (const speed of ["standard", "fast"]) {
    const r = await request("/v1/messages", { ...message, speed });
    assert.equal(r.status, 402, JSON.stringify(r.body));
    assert.deepEqual(r.body.error, error);
  }
  assert.deepEqual(picks, []);
});

for (const stream of [false, true]) {
  test(`a second-round fast 429 keeps retry-after in the ${stream ? "SSE error event" : "committed JSON error"}`, async (t) => {
    pooledClaude(t);
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    const error = { type: "rate_limit_error", message: "fast busy" };
    const speeds: string[] = [];
    t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
      speeds.push(JSON.parse(String(init.body)).speed);
      if (speeds.length > 1) return Response.json({ type: "error", error }, { status: 429, headers: { "retry-after": "17" } });
      const start = { id: "m", type: "message", role: "assistant", model: message.model, content: [], usage: { input_tokens: 10, output_tokens: 1 } };
      const tool = { type: "tool_use", name: "web_search", id: "t1", input: {} };
      const input = { query: "news" };
      if (!stream) return Response.json({ ...start, content: [{ ...tool, input }], stop_reason: "tool_use" });
      const events = [
        { type: "message_start", message: start },
        { type: "content_block_start", index: 0, content_block: tool },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    door.setServerToolRunnersForTests(() => ({
      search: async () => {
        if (!stream) t.mock.timers.tick(door.JSON_COMMIT_MS + 5000);
        return { results: [], via: "fake" };
      },
      fetchPage: async () => ({ error: "unavailable" }),
    }));
    const r = await request("/v1/messages", { ...fastMessage, stream, tools: [{ type: "web_search_20250305", name: "web_search" }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(speeds, ["fast", "fast"]);
    const payload = stream ? JSON.parse(r.body.match(/event: error\ndata: (.+)/)[1]) : r.body;
    assert.deepEqual(payload.error, { ...error, retry_after: "17" });
  });
}
