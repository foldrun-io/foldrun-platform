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
const { setSupplyLeversForTest, writeSettingsFile, loadSettings } = await import("../src/settings.ts");
// These fixtures exercise the legacy key/pool policy. Funded cases opt back in.
writeSettingsFile([{ key: "models.wallet_bedrock", value: false, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }]);
await loadSettings();
const { hop_ } = await import("../src/ssrf.ts");
const { converseFrame } = await import("./bedrock.test.ts");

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
    balance: async () => 10,
    entitlement: async () => ({ kind: "active", source: "subscription", plan: "pro", paidThrough: "2027-01-10T00:00:00.000Z", renews: true }),
    ...deps,
  });
  door.setGatewayAccountRouteForTests(() => ({ kind: "supply", provider: "anthropic" }));
  door.setGatewayKeyLookupForTests(async (hash) => ({ id: "k1", tenant: "acme", hash, purpose: "gateway", gateway: { capUsd: 5, dailyUsd: null } }) as never);
  door.setGatewayTouchForTests(async () => {});
  t.after(async () => {
    await door.drainDirectTools(5000);
    door.setGatewayAccountRouteForTests(null);
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayKeyLookupForTests(null);
    door.setGatewayTouchForTests(null);
    door.setServerToolRunnersForTests(null);
    gw.setGatewayDepsForTests(null);
    Object.assign(b, saved);
  });
}

async function request(url: string, body?: object, headers: Record<string, string> = {}) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
    method: body ? "POST" : "GET", url, complete: true,
    headers: { "x-api-key": "mda_test", "anthropic-version": "2023-06-01", "content-type": "application/json", ...headers },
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
    const who = { tenant: "acme", kind: "coding" as const, credentialSource: "login-pool" as const, ...(customer ? { customer, planCover: false as const } : {}) };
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
    door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
    door.setGatewayLoginAllowedForTests(() => true);
    door.setGatewayLoginPoolForTests(() => ({
      pick: async () => ({ login: "first", token: "mock-login", ...(round === 1 && { extra: "limit reached", creditUsed: true as const }) }),
      record: async () => {}, shareOf: async () => null,
    }));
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
    assert.deepEqual(r.body.error, { type: "rate_limit_error", message: "Claude is busy right now. Please try again." }, "in our words");
    assert.equal(r.body.request_id, r.headers["request-id"]);
  }
  assert.deepEqual(sends, ["fast", "fast", "fast"]);
  assert.deepEqual(picks, [true, true, true]);
  assert.deepEqual(records, [true, true, true]);
  const { callsInDays, dayOf } = await import("../src/model-usage.ts");
  const day = dayOf(new Date());
  assert.deepEqual((await callsInDays("acme", day, day)).map((r) => [r.status, r.costUsd]), [["closed", 0], ["closed", 0], ["closed", 0]]);
});

test("a metered global request can retry at standard speed after a fast credit refusal", async (t) => {
  const holds: number[] = [];
  pooledClaude(t, {
    planCover: async () => assert.fail("a paid platform key cannot use subscription credit"),
    walletOnlyRoom: async (_tenant, usd) => {
      holds.push(usd);
      return holds.length === 1
        ? { status: 402, message: "fast hold exceeds the available credits", code: "wallet_only_unfunded" }
        : null;
    },
  });
  door.setGatewayAccountRouteForTests(() => ({ kind: "supply", provider: "anthropic" }));
  const sent = t.mock.method(hop_, "fetch", async () => Response.json({ usage: { input_tokens: 10, output_tokens: 5 } }));
  const fast = { ...fastMessage, inference_geo: "global" };
  const refused = await request("/v1/messages", fast);
  assert.equal(refused.status, 402, JSON.stringify(refused.body));
  const standard = { ...fast, speed: "standard" };
  const retry = await request("/v1/messages", standard);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.headers["foldrun-paid-from"], "credits");
  assert.equal(holds.length, 2);
  assert.ok(holds[1] < holds[0], "the standard request has a lower upper bound");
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
    assert.deepEqual(payload.error, { type: "rate_limit_error", message: "Claude is busy right now. Please try again.", retry_after: "17" });
  });
}

test("a subscriber with no credits can count tokens and list models through the paid-key routes", async (t) => {
  setup(t, { balance: async () => 0, planCover: async () => ({ kind: "covered" }) });
  const seen: string[] = [];
  t.mock.method(hop_, "fetch", async (url: string) => {
    const path = new URL(url).pathname;
    seen.push(path);
    return Response.json(path === "/v1/models" ? { data: [{ id: "claude-x", type: "model" }], has_more: false } : { input_tokens: 7 });
  });
  const count = await request("/v1/messages/count_tokens", { model: message.model, messages: message.messages });
  assert.equal(count.status, 200, JSON.stringify(count.body));
  assert.equal(count.body.input_tokens, 7);
  const models = await request("/v1/models");
  assert.equal(models.status, 200, JSON.stringify(models.body));
  assert.ok(models.body.data.some((m: { id: string }) => m.id === message.model));
  const paid = await request("/v1/messages", message);
  assert.equal(paid.status, 402);
  assert.deepEqual(paid.body.error, creditError(false));
  assert.deepEqual(seen, ["/v1/messages/count_tokens", "/v1/models"]);
  assert.deepEqual(await (await import("../src/model-usage.ts")).unsettledCalls(), []);
});

for (const route of ["key", "full pool", "retry", "retry after upgrade"] as const) {
  test(`a paid Claude key always charges credits with subscription room left (${route})`, async (t) => {
    let picks = 0;
    const sent: string[] = [];
    setup(t, {
      planCover: async () => ({ kind: "covered" }),
      walletOnlyRoom: async () => null, extraUsageRoom: async () => null,
    });
    if (route !== "key") {
      door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
      door.setGatewayLoginAllowedForTests(() => true);
      door.setGatewayLoginPoolForTests(() => ({
        async pick() {
          if (++picks === 1 && route.startsWith("retry")) return {
            login: "first", token: "mock-login",
            ...(route === "retry after upgrade" && { extra: "used up", creditUsed: true as const }),
          };
          return { refuse: { status: 503, message: "busy", supply: true } };
        },
        record: async () => {}, shareOf: async () => null,
      }));
    }
    t.mock.method(hop_, "fetch", async (_url: string, opts: RequestInit) => {
      const headers = new Headers(opts.headers);
      sent.push(headers.get("x-api-key") ? "key" : "login");
      if (headers.has("authorization")) return new Response("busy", { status: 529 });
      return Response.json({ type: "message", role: "assistant", model: message.model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } });
    });
    const result = await request("/v1/messages", message);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(sent, route.startsWith("retry") ? ["login", "key"] : ["key"]);
    const rows = await (await import("../src/model-usage.ts")).unsettledCalls();
    const charged = rows.filter(r => r.costUsd > 0);
    assert.equal(charged.length, 1, JSON.stringify(rows));
    assert.ok(!charged[0].covered);
    assert.notEqual(charged[0].payerReason, "plan");
    assert.equal(result.headers["foldrun-paid-from"], "credits");
  });
}

test("trusted login-backed leases use credits after expiry, including the second door", async (t) => {
  setup(t, {
    entitlement: async () => ({ kind: "active", source: "wallet", plan: "wallet", paidThrough: null, renews: false, plansSold: false }),
    toppedUp: async () => 10,
    walletOnlyRoom: async () => null,
    planCover: async () => assert.fail("a cloud lease cannot spend subscription credit"),
  });
  const { egressHooks, handleEgressRequestForTests } = await import("../src/egress-proxy.ts");
  const { addSupplyGrant } = await import("../../foldrun-core/src/egress.ts");
  const { SUPPLY_KEY_NAME } = await import("../../foldrun-core/src/model-supply.ts");
  door.setGatewayLoginAllowedForTests(() => false);
  door.setGatewayLoginPoolForTests(() => ({
    async pick(_who, _model, _now, metered) {
      assert.equal(metered, true);
      return { login: "legacy", token: "mock-login" };
    },
    record: async () => {}, shareOf: async () => null,
  }));
  const sent: Headers[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    sent.push(headers);
    if (headers.has("authorization") && headers.get("authorization") !== "Bearer mock-login") {
      return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }
    return Response.json({ type: "message", role: "assistant", model: message.model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } });
  });
  const previous = process.env.FOLDRUN_EGRESS_URL;
  process.env.FOLDRUN_EGRESS_URL = "http://proxy.example.com";
  t.after(() => { if (previous === undefined) delete process.env.FOLDRUN_EGRESS_URL; else process.env.FOLDRUN_EGRESS_URL = previous; });
  const grant = { secrets: {} };
  addSupplyGrant(grant, SUPPLY_KEY_NAME, "anthropic", "models.foldrun.internal", "login");
  const lease = (await egressHooks.lease({ tenant: "acme", runId: "legacy-run", step: 2, grant, secondModel: { tools: ["debate"], model: "deepseek/deep-y" } }))!;
  t.after(() => lease.release());
  const leasePath = new URL(lease.url).pathname;
  const ask = async (url: string, body: object, headers: Record<string, string> = {}) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: "POST", url, complete: true, headers: { "content-type": "application/json", ...headers },
    });
    const res = new door.GatewayResponseForTests();
    const reply = text(res.out);
    await handleEgressRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    return { ...await res.head, body: JSON.parse(await reply) };
  };
  const call = await ask(`${leasePath}/https://models.foldrun.internal/v1/messages`, message, { "x-api-key": `\${${SUPPLY_KEY_NAME}}` });
  assert.equal(call.status, 200, JSON.stringify(call.body));
  assert.equal(sent[0].get("authorization"), "Bearer mock-login");
  const second = await ask(`/second/${leasePath.split("/").at(-1)}`, { tool: "debate", input: { topic: "expired plan" } });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const rows = await (await import("../src/model-usage.ts")).callsOfRun("acme", "legacy-run");
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => !r.covered && r.payerReason === gw.WALLET_TOPUP_REASON && r.costUsd > 0));
  const { setEntitlementForTests } = await import("../src/entitlement.ts");
  setEntitlementForTests(() => ({ kind: "active", source: "wallet", plan: "wallet", paidThrough: null, renews: false, plansSold: false }));
  t.after(() => setEntitlementForTests(null));
  const personal = new door.GatewayResponseForTests();
  const personalReply = text(personal.out);
  await door.serveModelCall({ headers: { "anthropic-version": "2023-06-01" } } as http.IncomingMessage,
    personal as unknown as http.ServerResponse,
    { tenant: "acme", keyId: "personal", grant: { credential: "login", capUsd: null, dailyUsd: null } },
    { method: "POST", pathname: "/v1/messages", search: "", customer: null, isGone: () => false, body: Buffer.from(JSON.stringify(message)) });
  assert.equal((await personal.head).status, 403, await personalReply);
  assert.equal(sent.length, 2);
});

test("a batch at 0 credits is refused at create with the same credits_empty as a direct call", async (t) => {
  setup(t, {
    balance: async () => 0,
    entitlement: async () => ({ kind: "active", source: "wallet", plan: "wallet", paidThrough: null, renews: false }),
  });
  const direct = await request("/v1/messages", message);
  const batch = await request("/v1/messages/batches", { requests: [{ custom_id: "a", params: message }] });
  assert.equal(direct.status, 402);
  assert.equal(batch.status, 402);
  assert.equal(batch.body.error.type, "credits_empty");
  assert.deepEqual(batch.body.error.balances, direct.body.error.balances);
  assert.equal(batch.body.error.top_up_url, direct.body.error.top_up_url);
});

test("a subscription's Claude batch on an empty wallet is decided like a direct call", async (t) => {
  setup(t, { balance: async () => 0 });
  // Whether a subscription covers Claude here is billing's call (public and
  // hosted differ); the batch only has to agree with the direct call.
  const direct = await request("/v1/messages", message);
  const batch = request("/v1/messages/batches", { requests: [{ custom_id: "a", params: message }] });
  if (direct.status === 402) {
    const refused = await batch;
    assert.equal(refused.status, 402);
    assert.deepEqual(refused.body.error, direct.body.error);
  } else {
    // Past the credit check the batch is stored, which needs the database this test has not.
    await assert.rejects(batch, /no database configured/);
  }
});

test("a subscriber served on a login is not metered at batch create", async (t) => {
  setup(t, { balance: async () => 0 });
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }) as never);
  // The login's own rule, whatever billing makes of it: free in public.
  const { cloudPayerMark } = await import("../src/wallet-only.ts");
  const stands = await gw.accountStands("acme", "anthropic", { kind: "coding", ...cloudPayerMark("acme") });
  const batch = request("/v1/messages/batches", { requests: [{ custom_id: "a", params: message }] });
  if (stands) assert.equal((await batch).status, stands.status === 402 ? 402 : stands.status);
  // Past the credit check the batch is stored, which needs the database this test has not.
  else await assert.rejects(batch, /no database configured/);
});

async function enableWalletBedrock(t: TestContext) {
  const settings = await import("../src/settings.ts");
  const key = "models.wallet_bedrock";
  // The public suite exercises the same registry without importing hosted code.
  if (!settings.settingDef(key)) settings.registerSettings([{ key, env: "FOLDRUN_WALLET_BEDROCK", type: "boolean", default: true, group: "billing", label: key, help: key, owner: true, consoleOnly: true }]);
  const old = settings.readSettingsFile();
  settings.writeSettingsFile([{ key, value: true, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }]);
  await settings.loadSettings();
  t.after(async () => { settings.writeSettingsFile(old); await settings.loadSettings(); });
  assert.equal(settings.walletBedrockEnabled(), true);
}

const modelRows = async () => {
  const usage = await import("../src/model-usage.ts");
  const day = usage.dayOf(new Date());
  return usage.callsInDays("acme", day, day);
};

for (const [scenario, decision, status] of [
  ["direct subscriber", "covered", 200], ["local Claude", "covered", 200],
  ["busy subscription", "busy", 503], ["monthly exhaustion", "monthly", 404],
  ["weekly or Fable limit", "wallet", 404], ["wallet only", "only", 404],
  ["empty credits", "empty", 402], ["spending limit", "limit", 402],
  ["unreadable allowance", "unreadable", 503], ["disabled model", "disabled", 404],
  ["unsupported field", "unsupported", 400],
] as const) test(`funded route: ${scenario}`, async t => {
  await enableWalletBedrock(t);
  let locked = false;
  let picks = 0;
  let keys = 0;
  const sent: [string, Headers][] = [];
  const records: unknown[] = [];
  setup(t, {
    key: () => { keys++; return "paid-key"; },
    planLock: async (_tenant, fn) => { locked = true; try { return await fn(); } finally { locked = false; } },
    planCover: async (_tenant, _provider, incoming) => {
      assert.ok(locked && incoming?.pooled && incoming.estimateUsd > 0);
      if (decision === "unreadable") return { kind: "unreadable" };
      if (decision === "covered" || decision === "busy") return { kind: "covered" };
      return decision === "wallet" ? { kind: "wallet" } : { kind: "wallet", creditUsed: true };
    },
    ...(decision === "only" ? { entitlement: async () => ({ kind: "active", source: "wallet", plan: "wallet", paidThrough: null, renews: false } as const) } : {}),
    ...(decision === "disabled" ? { price: () => null } : {}),
    balance: async () => decision === "empty" || decision === "covered" ? 0 : 10,
    walletOnlyRoom: decision === "limit" ? noRoom : async () => null,
    extraUsage: async () => null, extraUsageRoom: async () => null,
  });
  door.setGatewayLoginPoolForTests(() => ({
    async pick() { assert.fail("legacy pick"); },
    async acquire(_who, route) {
      picks++;
      assert.equal(locked, false);
      assert.equal(route.payer, "subscription");
      assert.equal((await modelRows())[0].id, route.reservationId);
      if (decision === "busy") return { refuse: { status: 503, message: "busy", supply: true } };
      return { login: "one", token: "subscription-token" };
    },
    async record(_who, c) { records.push([c.extra, c.reservedShare]); }, shareOf: async () => null,
  }));
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    sent.push([String(url), new Headers(init.headers)]);
    return Response.json({ type: "message", usage: { input_tokens: 10, output_tokens: 5 } });
  });
  const result = await request("/v1/messages", {
    ...message,
    ...(decision === "unsupported" ? { service_tier: "priority" } : {}),
  }, scenario === "local Claude" ? { "user-agent": "claude-cli/2.0.0 (external, cli)", "x-app": "cli" } : {});
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(keys, 0);
  assert.equal(picks, decision === "covered" || decision === "busy" ? 1 : 0);
  assert.equal(sent.length, status === 200 ? 1 : 0);
  const rows = await modelRows();
  if (status === 200) {
    assert.equal(sent[0][0], "https://api.example.com/v1/messages");
    assert.equal(sent[0][1].get("authorization"), "Bearer subscription-token");
    assert.equal(sent[0][1].has("x-api-key"), false);
    assert.deepEqual(records, [[false, true]]);
    assert.equal(rows[0].covered, true);
    assert.equal(result.headers["foldrun-call-id"], rows[0].id);
    const { callCosts } = await import("../src/model-usage.ts");
    assert.equal((await callCosts("acme", [rows[0].id!]))[0].payer, "subscription");
  } else {
    assert.ok(rows.every(r => r.costUsd === 0 && r.status !== "open"));
    if (decision === "empty" || decision === "limit") assert.deepEqual(result.body.error, creditError(true));
    if (["monthly", "wallet", "only"].includes(decision)) assert.match(result.body.error.message, /not available right now/);
  }
});

// 23 Dec 2026: a Pro account at 98% of its week was refused as "This model has
// no enabled, verified Bedrock target": its long, cached chat was held at the
// price of a new one, and the plan's limit was never named.
const OPUS = { version: 1, inputPerMTok: 4, outputPerMTok: 20, cacheReadPerMTok: 0.2, cacheWritePerMTok: 5, maxOutputTokens: 32000 };
const LIMIT = "This request is too large for what is left of your foldrun Pro weekly limit · it resets at 2026-12-24 00:00 UTC.";
async function nearTheWeek(t: TestContext, left: number, warm: number | Error) {
  await enableWalletBedrock(t);
  const settings = await import("../src/settings.ts");
  settings.setBedrockSnapshotForTest({ synced: "today", models: [] }); // on, with no Claude to sell
  t.after(() => settings.setBedrockSnapshotForTest());
  const asked: number[] = [];
  let warmReads = 0;
  setup(t, {
    price: () => OPUS,
    planCover: async (_tenant, _provider, incoming) => {
      asked.push(incoming!.estimateUsd);
      return incoming!.estimateUsd <= left ? { kind: "covered" } : { kind: "wallet", limit: LIMIT };
    },
    warmPrompt: async () => { warmReads++; if (warm instanceof Error) throw warm; return warm; },
  });
  const body = Buffer.from(JSON.stringify({ ...message, max_tokens: 64000, messages: [{ role: "user", content: "x".repeat(1_173_000) }] }));
  const admit = (jobLimits?: { capUsd: number | null; dailyUsd: number | null }) =>
    gw.admitCall({ tenant: "acme", kind: "coding", job: "k1", funding: "direct", ...(jobLimits ? { jobLimits } : {}) }, "anthropic", "POST", "/v1/messages", body);
  return { admit, asked, reads: () => warmReads };
}

test("near the weekly limit: a long cached chat is held at what its cache costs, and goes through", async t => {
  const { admit, asked } = await nearTheWeek(t, 2.43, 396_776);
  const out = await admit();
  assert.ok("metered" in out && out.route?.payer === "subscription", JSON.stringify(out));
  assert.ok(asked[0] > 2.5 && asked[0] < 2.7, `the worst case did not fit: ${asked[0]}`);
  assert.ok(asked[1] > 0.7 && asked[1] < 0.75, `the whole answer is still held: ${asked[1]}`);
  assert.equal((await modelRows())[0].costUsd, Math.round(asked[1] * 1e6) / 1e6, "the next call weighs this hold, not the worst case");
  await out.call.finish(0, false);
});

test("near the weekly limit with nothing cached, or the cache unread: refused with the limit and its reset, never the Bedrock text", async t => {
  for (const warm of [0, new Error("db")]) {
    const { admit } = await nearTheWeek(t, 2.43, warm);
    const out = await admit();
    assert.ok("refuse" in out);
    assert.equal(out.refuse.status, 402);
    assert.equal(out.refuse.code, "plan_window_full");
    assert.equal(out.refuse.message, `${LIMIT} Credits can't pay for this model yet.`);
    assert.equal(out.refuse.creditError, undefined, "not told to top up: credits cannot buy this model");
    assert.deepEqual(await modelRows(), []);
  }
});

test("at the door the client reads the limit and its reset, and is not sent to top up", async t => {
  await nearTheWeek(t, 0, 0);
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }) as never);
  const result = await request("/v1/messages", message);
  const said = JSON.stringify(result.body);
  assert.equal(result.status, 402, said);
  assert.match(said, /weekly limit · it resets at 2026-12-24 00:00 UTC/);
  assert.match(said, /plan_window_full/);
  assert.doesNotMatch(said, /top.?up|Bedrock|not available/i);
});

test("only a real wait for supply is called overloaded: Claude Code drops the words of any other", async t => {
  // A plan that could not be read: try again, with its own words.
  setup(t, { planCover: async () => ({ kind: "unreadable" }) });
  await enableWalletBedrock(t);
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }) as never);
  const unread = await request("/v1/messages", message);
  assert.equal(unread.status, 503, JSON.stringify(unread.body));
  assert.equal((unread.body as { error: { type: string } }).error.type, "api_error");
  // A model not offered: Anthropic's 404, never retried, no word of how foldrun is supplied.
  const none = await request("/v1/messages", { ...message, model: "openai/gpt-x" });
  assert.equal(none.status, 404);
  assert.equal((none.body as { error: { type: string } }).error.type, "not_found_error");
  assert.equal(none.headers["x-should-retry"], "false");
  assert.doesNotMatch(JSON.stringify(none.body), /Bedrock|verified|wallet price/);
});

test("with room, the cache is not read; a key with its own dollar cap keeps the worst case", async t => {
  const roomy = await nearTheWeek(t, 50, 396_776);
  const out = await roomy.admit();
  assert.ok("metered" in out);
  assert.equal(roomy.reads(), 0);
  await out.call.finish(0, false);
  const capped = await nearTheWeek(t, 2.43, 396_776);
  assert.ok("refuse" in (await capped.admit({ capUsd: 50, dailyUsd: null })));
  assert.equal(capped.reads(), 0);
});

test("warmPromptTokens: the most a key's covered calls on the model cached, inside five minutes, one call at a time", async t => {
  setup(t, {});
  const usage = await import("../src/model-usage.ts");
  const add = async (job: string, model: string, covered: boolean, cacheRead: number) => {
    const held = await usage.reserveCall({ tenant: "acme", kind: "coding", job, provider: "anthropic", model, estimateUsd: 1, priceVersion: 1, margin: 1, covered } as never, null);
    assert.ok(held.ok);
    await usage.closeUntilLanded(held.id, { tokens: { input: 2, output: 5, cacheRead, cacheWrite: 1000 }, costUsd: 0.1 });
  };
  await add("k1", "claude-x", true, 300_000);
  await add("k2", "claude-x", true, 7);
  await add("k1", "claude-y", true, 8);
  // A failed call, then a small side call, on the same key and model: neither hides the conversation.
  const reserve = () => usage.reserveCall({ tenant: "acme", kind: "coding", job: "k1", provider: "anthropic", model: "claude-x", estimateUsd: 1, priceVersion: 1, margin: 1, covered: true } as never, null);
  const failed = await reserve();
  assert.ok(failed.ok);
  assert.equal(await usage.warmPromptTokens("acme", "k1", "anthropic", "claude-x"), 0, "one still open: the next keeps the worst case");
  await usage.closeUntilLanded(failed.id, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 });
  await add("k1", "claude-x", true, 12);
  assert.equal(await usage.warmPromptTokens("acme", "k1", "anthropic", "claude-x"), 301_000);
  assert.equal(await usage.warmPromptTokens("acme", "k3", "anthropic", "claude-x"), 0, "another key's cache is not this one's");
  assert.equal(await usage.warmPromptTokens("acme", "k1", "anthropic", "claude-x", new Date(Date.now() + 6 * 60_000)), 0, "cold");
});

test("Anthropic via gateway never authorizes wallet inference on an external key", async t => {
  await enableWalletBedrock(t);
  await switchGateway(t);
  setup(t, { key: p => p === "openai" ? "openai-key" : null, planCover: async () => null });
  const sent = t.mock.method(hop_, "fetch", async () => Response.json({}));
  const result = await request("/v1/messages", { ...message, model: "openai/gpt-x" });
  assert.equal(result.status, 404, JSON.stringify(result.body));
  assert.equal(sent.mock.callCount(), 0);
  assert.deepEqual(await modelRows(), []);
});

test("funded route: simultaneous calls see pending cover and an upgrade inside the lock", async t => {
  await enableWalletBedrock(t);
  const usage = await import("../src/model-usage.ts");
  let tail = Promise.resolve();
  let room = 0;
  setup(t, {
    planLock: async (_tenant, fn) => {
      const prev = tail;
      const gate = Promise.withResolvers<void>();
      tail = gate.promise;
      await prev;
      room = 1; // upgraded while waiting
      try { return await fn(); } finally { gate.resolve(); }
    },
    planCover: async () => (await usage.pendingCovered("acme")).length < room ? { kind: "covered" } : { kind: "wallet", creditUsed: true },
  });
  const admit = () => gw.admitCall({ tenant: "acme", kind: "coding", funding: "direct" }, "anthropic", "POST", "/v1/messages", Buffer.from(JSON.stringify(message)));
  const calls = await Promise.all([admit(), admit()]);
  assert.deepEqual(calls.map(c => "metered" in c && c.route?.supply), ["login-pool", "bedrock"]);
  assert.equal(new Set((await modelRows()).map(r => r.id)).size, 2);
  for (const c of calls) if ("metered" in c) await c.call.finish(0, false);
});

for (const [origin, via, host, job] of [
  ["flow draft", undefined, "models.foldrun.internal", "draft"],
  ["eval grader", undefined, "models.foldrun.internal", "grade"],
  ["eval judge", undefined, "models.foldrun.internal", "judge"],
  ["assistant", undefined, "models.foldrun.internal", "assistant"],
  ["koder cloud turn", undefined, "models.foldrun.internal"],
  ["cloud agent", undefined, "models.foldrun.internal"], ["old login lease", "login", "models.foldrun.internal"],
  ["legacy provider host", undefined, "api.example.com"], ["old login host", "login", "api.example.com"],
] as const) test(`funded route: ${origin} bypasses a busy pool`, async t => {
  await enableWalletBedrock(t);
  let touched = 0;
  setup(t, { key: () => { touched++; return "paid-key"; }, planCover: async () => assert.fail("cloud cover") });
  door.setGatewayLoginPoolForTests(() => { touched++; return null; });
  t.mock.method(hop_, "fetch", async () => { touched++; return Response.json({}); });
  const { egressHooks, handleEgressRequestForTests } = await import("../src/egress-proxy.ts");
  const { addSupplyGrant } = await import("../../foldrun-core/src/egress.ts");
  const { SUPPLY_KEY_NAME } = await import("../../foldrun-core/src/model-supply.ts");
  const previous = process.env.FOLDRUN_EGRESS_URL;
  process.env.FOLDRUN_EGRESS_URL = "http://proxy.example.com";
  t.after(() => { if (previous === undefined) delete process.env.FOLDRUN_EGRESS_URL; else process.env.FOLDRUN_EGRESS_URL = previous; });
  const grant = { secrets: {} };
  addSupplyGrant(grant, SUPPLY_KEY_NAME, "anthropic", host, via);
  const lease = (await egressHooks.lease({ tenant: "acme", runId: origin, step: 2, grant, ...(job ? { job: { kind: job, name: origin } } : {}) }))!;
  t.after(() => lease.release());
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(message))]), {
    method: "POST", complete: true, url: new URL(lease.url).pathname + "/https://" + host + "/v1/messages",
    headers: { "content-type": "application/json", "x-api-key": "${" + SUPPLY_KEY_NAME + "}" },
  });
  const res = new door.GatewayResponseForTests();
  const body = text(res.out);
  await handleEgressRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
  assert.equal((await res.head).status, 404, await body);
  assert.match(await body, /not available right now/);
  assert.equal(touched, 0);
  const [row] = await modelRows();
  assert.equal(row.payerReason, gw.WALLET_TOPUP_REASON);
  assert.equal(row.kind, job ?? "run");
  assert.equal(job ? row.job : row.runId, origin);
});

test("funded route: invalid payer, supply or login combinations fail closed", async () => {
  const { assertFundedRoute, fundedRoute } = await import("../src/funded-route.ts");
  const wallet = fundedRoute(false, "ergo", "hold");
  const plan = fundedRoute(true, "claude-x", "hold");
  assert.ok(Object.isFrozen(wallet) && Object.isFrozen(plan));
  assert.throws(() => assertFundedRoute(wallet, "login-pool", true));
  assert.throws(() => assertFundedRoute(wallet, "bedrock", true));
  assert.throws(() => assertFundedRoute({ ...wallet, token: "login" } as never, "bedrock", false));
  assert.throws(() => assertFundedRoute({ ...plan, payer: "wallet" } as never, "login-pool", true));
  assert.throws(() => assertFundedRoute(plan, "bedrock", false));
});

for (const status of [200, 429, 403]) test(`funded route: Bedrock wire and settlement, HTTP ${status}`, async t => {
  await enableWalletBedrock(t);
  const { setBedrockCredentialsForTests } = await import("../src/bedrock.ts");
  await switchGateway(t);
  const tiers = process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
  process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=us.amazon.ergo-1.0";
  let logins = 0;
  let locked = false;
  let keys = 0;
  setup(t, {
    key: () => { keys++; return "never"; },
    host: () => "bedrock-runtime.us-east-2.amazonaws.com",
    planCover: async () => assert.fail("Bedrock cannot spend subscription credit"),
    planLock: async (_tenant, fn) => { locked = true; try { return await fn(); } finally { locked = false; } },
    extraUsage: async () => null, extraUsageRoom: async () => null,
  });
  door.setGatewayLoginPoolForTests(() => { logins++; return null; });
  setBedrockCredentialsForTests(async () => {
    assert.equal(locked, false);
    assert.equal((await modelRows())[0].status, "open");
    return { accessKeyId: "TESTROLE", secretAccessKey: "test", sessionToken: "temporary", expiresAt: Date.now() + 3600000 };
  });
  t.after(() => {
    setBedrockCredentialsForTests(undefined);
    if (tiers === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
    else process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = tiers;
  });
  const sent: [string, Headers][] = [];
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    sent.push([String(url), new Headers(init.headers)]);
    if (status !== 200) return Response.json({ message: "unavailable" }, { status, headers: { "retry-after": "0" } });
    return new Response([
      { messageStart: { role: "assistant" } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      { messageStop: { stopReason: "end_turn" } },
      { metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
    ].map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  });
  const r = await request("/v1/messages", { ...message, model: "bedrock/us.amazon.ergo-1.0" });
  assert.equal(r.status, status === 200 ? 200 : 503, JSON.stringify(r.body));
  if (status !== 200) assert.equal(r.body.error.code, "unavailable");
  assert.equal(logins + keys, 0);
  assert.equal(sent.length, status === 429 ? 3 : 1);
  for (const [url, headers] of sent) {
    assert.equal(url, "https://bedrock-runtime.us-east-2.amazonaws.com/model/us.amazon.ergo-1.0/converse-stream");
    assert.match(headers.get("authorization")!, /^AWS4-HMAC-SHA256 Credential=TESTROLE\//);
    assert.equal(headers.get("x-amz-security-token"), "temporary");
    assert.ok(!headers.has("x-api-key") && !headers.has("anthropic-beta"));
  }
  const rows = await modelRows();
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].covered && rows[0].status === "closed");
  assert.equal(rows[0].costUsd > 0, status === 200);
  if (status === 200) assert.equal(r.headers["foldrun-call-id"], rows[0].id);
});

test("funded route: retry rotates only within the admitted subscription, never to a paid key", async t => {
  await enableWalletBedrock(t);
  let keys = 0;
  let checks = 0;
  const holds: string[] = [];
  setup(t, {
    key: () => { keys++; return "paid-key"; },
    planCover: async () => { checks++; return { kind: "covered" }; },
  });
  door.setGatewayLoginPoolForTests(() => ({
    async pick() { assert.fail("no new allowance decision"); },
    async acquire(_who, route) {
      holds.push(route.reservationId);
      return holds.length < 3 ? { login: "one", token: "login-" + holds.length } :
        { refuse: { status: 503, supply: true, message: "busy" } };
    },
    async record() {}, shareOf: async () => null,
  }));
  const sent: (string | null)[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("authorization"));
    return Response.json({}, { status: 429, headers: { "retry-after": "0", "anthropic-ratelimit-unified-status": "rejected" } });
  });
  const r = await request("/v1/messages", message);
  assert.equal(r.status, 503);
  assert.deepEqual(sent, ["Bearer login-1", "Bearer login-2"]);
  assert.equal(new Set(holds).size, 1);
  assert.equal(checks, 1);
  assert.equal(keys, 0);
  const rows = await modelRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].costUsd, 0);
});

test("funded route: a second model cannot consume subscription credit", async t => {
  await enableWalletBedrock(t);
  let touched = 0;
  setup(t, { key: () => { touched++; return null; }, planCover: async () => assert.fail("subscription check") });
  door.setGatewayLoginPoolForTests(() => { touched++; return null; });
  const r = await door.callSecondModel({
    req: {} as http.IncomingMessage, customer: null, isGone: () => false,
    who: { tenant: "acme", keyId: "k1", grant: { credential: "login", capUsd: null, dailyUsd: null } },
  }, { tenant: "acme", kind: "coding" }, "openai", { model: "anthropic/claude-x", maxTokens: 100, prompt: "test", system: "test" });
  assert.deepEqual(r, { error: "model_unavailable" });
  assert.equal(touched, 0);
  assert.equal((await modelRows())[0].payerReason, gw.WALLET_TOPUP_REASON);
});

for (const covered of [true, false]) test(`funded route: queued batch rechecks the key and uses only the wallet (plan covered: ${covered})`, async t => {
  await enableWalletBedrock(t);
  let acquired = 0;
  setup(t, { planCover: async () => covered ? { kind: "covered" } : { kind: "wallet", creditUsed: true } });
  door.setGatewayBatchKeyLookupForTests(async (tenant, id) => {
    assert.deepEqual([tenant, id], ["acme", "queued-key"]);
    return { tenant, id, purpose: "gateway", gateway: { credential: "account", capUsd: null, dailyUsd: null } } as never;
  });
  t.after(() => door.setGatewayBatchKeyLookupForTests(null));
  door.setGatewayLoginPoolForTests(() => ({
    async pick() { assert.fail("legacy pick"); },
    async acquire() { acquired++; return { login: "a", token: "sub" }; },
    async record() {}, shareOf: async () => null,
  }));
  t.mock.method(hop_, "fetch", async () => Response.json({ type: "message", content: [], usage: { input_tokens: 10, output_tokens: 3 } }));
  const answer = await door.runBatchMessage({
    tenant: "acme", key_id: "queued-key", params: message, headers: {}, customer: null, search: null,
    batch_id: "batch", custom_id: "item", attempt: "attempt", attempts: 1, busyRetries: 0, continuation: null, api_version: null,
  }, new AbortController().signal);
  assert.equal(answer.status, 404, JSON.stringify(answer.body));
  assert.equal(acquired, 0);
  const [row] = await modelRows();
  assert.equal(!!row.covered, false);
  assert.equal(row.costUsd, 0);
});

test("funded route: a plan-only key blocks the wallet reservation", async t => {
  await enableWalletBedrock(t);
  setup(t, { planCover: async () => ({ kind: "wallet", creditUsed: true }) });
  door.setGatewayKeyLookupForTests(async hash => ({ id: "plan-only", tenant: "acme", hash, purpose: "gateway", gateway: { credential: "account", capUsd: null, dailyUsd: null, walletUsd: 0 } }) as never);
  const reply = await request("/v1/messages", message);
  assert.equal(reply.status, 402, JSON.stringify(reply.body));
  assert.match(reply.body.error.message, /may not spend credits/);
  assert.deepEqual(await modelRows(), []);
});

async function switchGateway(t: TestContext) {
  const settings = await import("../src/settings.ts");
  const dir = path.join(process.env.FOLDRUN_DATA!, "operator", "accounts");
  const file = path.join(dir, "acme.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ plan: { anthropicViaGateway: true } }));
  t.after(async () => { fs.unlinkSync(file); await loadSettings(); });
  await loadSettings();
  assert.equal(settings.anthropicViaGateway("acme"), true);
  assert.equal(settings.anthropicViaGateway("other"), false);
}

for (const scenario of ["off", "prewarm", "invalid stream", "test direct", "test fallback", "ok", "busy", "used", "overloaded", "late", "subscription", "subscription busy", "Bedrock refused"]) {
  test(`funded route: organization wallet Claude — ${scenario}`, async t => {
    await enableWalletBedrock(t);
    const directBedrock = ["off", "prewarm", "invalid stream", "test direct"].includes(scenario);
    if (!directBedrock) await switchGateway(t);
    const covered = scenario.startsWith("subscription");
    const { setBedrockCredentialsForTests } = await import("../src/bedrock.ts");
    const old = process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
    process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=us.anthropic.claude-x-v1:0";
    setBedrockCredentialsForTests(async () => ({ accessKeyId: "ROLE", secretAccessKey: "test", expiresAt: Date.now() + 3600000 }));
    t.after(() => {
      setBedrockCredentialsForTests(undefined);
      if (old === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
      else process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = old;
    });
    setup(t, {
      host: p => p === "bedrock" ? "bedrock-runtime.us-east-2.amazonaws.com" : "api.anthropic.com",
      planCover: async () => covered ? { kind: "covered" } : { kind: "wallet", creditUsed: true },
      extraUsage: async () => null, extraUsageRoom: async () => null,
    });
    const attempts: string[] = [];
    const records: unknown[] = [];
    const picks: string[] = [];
    door.setGatewayLoginPoolForTests(() => ({
      async pick() { assert.fail("legacy pick"); },
      async acquire(_who, route) {
        picks.push(route.supply);
        if (scenario.endsWith("busy") || scenario === "Bedrock refused") return { refuse: { status: 503, supply: true, message: "busy" } };
        return { login: "one", token: "pool-token" };
      },
      async record(_who, call) { records.push([call.status, call.extra, call.reservedShare]); },
      shareOf: async () => null,
    }));
    t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (url.includes("bedrock-runtime")) {
        attempts.push("bedrock");
        if (scenario === "prewarm") {
          assert.match(url, /\/invoke$/);
          assert.equal(headers.get("accept"), "application/json");
          assert.equal(JSON.parse(String(init.body)).max_tokens, 0);
          return Response.json({ type: "message", content: [], usage: { input_tokens: 10, output_tokens: 0 } });
        }
        assert.match(url, /us\.anthropic\.claude-x-v1%3A0\/invoke-with-response-stream$/);
        assert.match(headers.get("authorization")!, /^AWS4-HMAC-SHA256/);
        assert.ok(!headers.has("anthropic-beta") && !headers.has("x-api-key"));
        const body = JSON.parse(String(init.body));
        assert.ok(!("service_tier" in body));
        assert.equal(body.anthropic_version, "bedrock-2023-05-31");
        assert.ok(!body.model && !body.stream && !body.system);
        if (scenario === "Bedrock refused") return Response.json({ message: "denied" }, { status: 403 });
        const chunks = [
          { type: "message_start", message: { type: "message", id: "msg_test", role: "assistant", model: message.model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
          { type: "message_stop" },
        ].map(e => converseFrame("chunk", { bytes: Buffer.from(JSON.stringify(e)).toString("base64") }));
        return new Response(Buffer.concat(chunks), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
      } else {
        attempts.push("pool");
        assert.equal(headers.get("authorization"), "Bearer pool-token");
        if (scenario === "overloaded" || scenario === "test fallback") return new Response("", { status: 529 });
        if (scenario === "used") return new Response("", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } });
        if (scenario === "late") return new Response([
          { type: "message_start", message: { role: "assistant", usage: { input_tokens: 10, output_tokens: 0 } } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
          { type: "error", error: { type: "rate_limit_error", message: "used up" } },
        ].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ type: "message", usage: { input_tokens: 10, output_tokens: 5 } });
    });
    if (scenario.startsWith("test ")) {
      const res = new door.GatewayResponseForTests();
      const body = text(res.out);
      await door.serveModelCall({ headers: {} } as http.IncomingMessage, res as unknown as http.ServerResponse,
        { tenant: "acme", keyId: "k1", grant: { capUsd: 5, dailyUsd: null } },
        { method: "POST", pathname: "/v1/messages", search: "", customer: null, isGone: () => false,
          fromLease: { provider: "anthropic", test: true }, body: Buffer.from(JSON.stringify(message)) });
      assert.equal((await res.head).status, 403, await body);
      assert.match(await body, /bedrock-runtime.*not a read-safe host/);
      assert.deepEqual(attempts, directBedrock ? [] : ["pool"]);
      assert.equal((await modelRows())[0].costUsd, 0);
      return;
    }
    if (scenario === "invalid stream") {
      const r = await request("/v1/messages", { ...message, stream: "false" });
      assert.equal(r.status, 400);
      assert.match(JSON.stringify(r.body), /stream must be a boolean/);
      assert.deepEqual(attempts, []);
      assert.equal((await modelRows())[0].costUsd, 0);
      return;
    }
    const r = await request("/v1/messages", { ...message, max_tokens: scenario === "prewarm" ? 0 : message.max_tokens, stream: scenario === "late" });
    assert.equal(r.status, scenario === "subscription busy" ? 503 : scenario === "Bedrock refused" ? 503 : 200, JSON.stringify(r.body));
    assert.deepEqual(picks, directBedrock ? [] : [covered ? "login-pool" : "login-pool-then-bedrock"]);
    assert.deepEqual(attempts, scenario === "subscription busy" ? [] : ["used", "overloaded"].includes(scenario) ? ["pool", "bedrock"] :
      ["off", "prewarm", "busy", "Bedrock refused"].includes(scenario) ? ["bedrock"] : ["pool"]);
    if (scenario === "prewarm") assert.deepEqual(r.body.content, []);
    else if (attempts.includes("bedrock") && r.status === 200) assert.equal(r.body.content[0].text, "answer");
    if (scenario === "late") assert.match(r.body, /partial/);
    if (scenario === "ok" || scenario === "used") assert.deepEqual(records, [[scenario === "ok" ? 200 : 429, true, undefined]]);
    const rows = await modelRows();
    assert.equal(rows.length, 1);
    assert.equal(!!rows[0].covered, covered);
    assert.notEqual(rows[0].status, "open");
    if (!covered && r.status === 200 && scenario !== "late") assert.ok(rows[0].costUsd > 0);
  });
}

for (const scenario of ["admission", "ok", "busy", "overloaded", "used", "off", "unpriced", "offer", "fallback", "banned", "banned-fallback", "banned-alone"]) {
  test(`managed wallet Claude — ${scenario}`, async t => {
    await enableWalletBedrock(t);
    if (scenario !== "off") await switchGateway(t);
    setup(t, {
      host: p => p === "bedrock" ? "bedrock-runtime.us-east-2.amazonaws.com" : "api.anthropic.com",
      planCover: async () => ({ kind: "wallet", creditUsed: true }),
      extraUsage: async () => null, extraUsageRoom: async () => null,
      ...(scenario === "unpriced" ? { price: () => null } : {}),
    });
    const { setBedrockSnapshotForTest } = await import("../src/settings.ts");
    const { setBedrockCredentialsForTests } = await import("../src/bedrock.ts");
    const id = "anthropic.claude-x-v1:0", target = "us." + id;
    const offered = scenario === "offer" || scenario === "fallback" || scenario === "banned-fallback";
    const banned = scenario.startsWith("banned");
    const rates = (n: number) => ({ inputPerMTok: n, outputPerMTok: n, cacheReadPerMTok: n, cacheWritePerMTok: n });
    const value = JSON.stringify(offered ? { [id]: { model: message.model, target, enabled: true, verified: true,
      destinations: ["arn"], maxOutputTokens: 8000, cost: rates(1), sell: rates(2) } } : {});
    setBedrockSnapshotForTest({ synced: "today", models: [{
      id, arn: "arn", name: message.model, provider: "Anthropic", lifecycle: "ACTIVE", streaming: true,
      inputs: ["TEXT"], outputs: ["TEXT"], inference: ["INFERENCE_PROFILE"], seen: "today",
      targets: [{ id: target, arn: "profile", destinations: ["arn"] }],
    }] }, { key: "models.bedrock", version: 7, value, updatedBy: "owner", updatedAt: "today" });
    // A legacy tier must not supply an unapproved fallback on a managed install.
    const old = process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
    process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=" + target;
    setBedrockCredentialsForTests(async () => ({ accessKeyId: "ROLE", secretAccessKey: "test", expiresAt: Date.now() + 3600000 }));
    t.after(() => {
      setBedrockSnapshotForTest();
      setBedrockCredentialsForTests(undefined);
      if (old === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
      else process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = old;
    });
    if (scenario === "admission") {
      const result = await gw.admitCall({ tenant: "acme", kind: "coding", funding: "wallet" },
        "anthropic", "POST", "/v1/messages", Buffer.from(JSON.stringify(message)));
      assert.ok("metered" in result, JSON.stringify(result));
      assert.equal(result.route?.payer, "wallet");
      assert.equal(result.route?.supply, "login-pool-then-bedrock");
      assert.equal(result.target, undefined);
      await result.call.finish(0, false);
      return;
    }
    const attempts: string[] = [];
    const recorded: [string, number][] = [];
    door.setGatewayLoginPoolForTests(() => ({
      async pick() { assert.fail("legacy pick"); },
      async acquire(_who, route) {
        attempts.push(route.supply);
        assert.equal(route.payer, "wallet");
        if (scenario === "busy") return { refuse: { status: 503, supply: true, message: "busy" } };
        // A banned login is set aside by the pool: the next pick is another, or none.
        if (banned && recorded.length) return scenario === "banned" ? { login: "two", token: "pool-token-two" } : { refuse: { status: 503, supply: true, message: "busy" } };
        return { login: "one", token: "pool-token" };
      },
      async record(_who, c) { recorded.push([c.login, c.status]); }, shareOf: async () => null,
    }));
    t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
      if (url.includes("bedrock-runtime")) {
        attempts.push("bedrock");
        assert.ok(url.includes(encodeURIComponent(target)));
        return Response.json({ message: "denied" }, { status: 403 });
      }
      attempts.push("pool");
      const auth = new Headers(init.headers).get("authorization");
      if (banned && auth === "Bearer pool-token") return Response.json({ type: "error", error: { type: "authentication_error", message: "OAuth token has been revoked." } }, { status: scenario === "banned-fallback" ? 403 : 401 });
      assert.equal(auth, banned ? "Bearer pool-token-two" : "Bearer pool-token");
      if (scenario === "overloaded" || scenario === "fallback") return new Response("", { status: 529 });
      if (scenario === "used") return new Response("", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" } });
      return Response.json({ type: "message", usage: { input_tokens: 10, output_tokens: 5 } });
    });
    const r = await request("/v1/messages", message);
    const rows = await modelRows();
    if (scenario === "off" || scenario === "unpriced") {
      assert.equal(r.status, 404);
      assert.equal(r.body.error.code, "model_unavailable");
      // Not offered is not overloaded: a client is told not to retry.
      assert.equal(r.headers["x-should-retry"], "false");
      assert.deepEqual(attempts, []);
      assert.deepEqual(rows, []);
      return;
    }
    if (banned) {
      // Never Anthropic's 401/403: another login, else Bedrock, else busy.
      assert.deepEqual(attempts, ["login-pool-then-bedrock", "pool", "login-pool-then-bedrock", ...scenario === "banned" ? ["pool"] : scenario === "banned-fallback" ? ["bedrock"] : []]);
      assert.deepEqual(recorded[0], ["one", scenario === "banned-fallback" ? 403 : 401]);
      assert.equal(r.status, scenario === "banned" ? 200 : 503, JSON.stringify(r.body));
      if (scenario === "banned-alone") assert.equal(r.body.error.code, "supply_busy");
      assert.equal(rows.length, 1);
      assert.notEqual(rows[0].status, "open");
      if (scenario !== "banned") assert.equal(rows[0].costUsd, 0);
      return;
    }
    assert.deepEqual(attempts, ["login-pool-then-bedrock", ...scenario === "busy" ? [] : ["pool"], ...scenario === "fallback" ? ["bedrock"] : []]);
    assert.equal(rows.length, 1);
    assert.equal(!!rows[0].covered, false);
    assert.notEqual(rows[0].status, "open");
    if (scenario === "ok" || scenario === "offer") {
      assert.equal(r.status, 200);
      assert.equal(rows[0].priceVersion, offered ? 7 : 1);
      assert.equal(rows[0].costUsd, offered ? 30 / 1e6 : 105 / 1e6);
    } else {
      assert.equal(r.status, 503);
      if (!offered) assert.equal(r.body.error.code, "supply_busy");
      assert.equal(rows[0].costUsd, 0);
    }
  });
}

// The platform's Anthropic API key as a paid route, in the operator's order (22 Dec 2026).
for (const scenario of ["no route", "api", "api busy to bedrock", "api limited to pool", "api out of credit to pool", "api bad request", "pool banned to api", "pool busy to api", "api revoked alone", "api out of credit alone", "no key", "no offer", "org off", "unset"] as const) {
  test(`claude route order — ${scenario}`, async t => {
    const settings = await import("../src/settings.ts");
    const old = settings.readSettingsFile();
    const at = new Date().toISOString();
    const order = scenario === "no route" ? "bedrock" : scenario === "api limited to pool" || scenario === "api out of credit to pool" || scenario === "api bad request" ? "api,pool" : scenario === "pool banned to api" || scenario === "pool busy to api" ? "pool,api" : scenario === "api revoked alone" || scenario === "api out of credit alone" ? "api" : "api,bedrock,pool";
    if (!settings.settingDef("models.wallet_bedrock")) settings.registerSettings([{ key: "models.wallet_bedrock", env: "FOLDRUN_WALLET_BEDROCK", type: "boolean", default: true, group: "billing", label: "w", help: "w", owner: true, consoleOnly: true }]);
    settings.writeSettingsFile([
      { key: "models.wallet_bedrock", value: true, version: 1, updatedAt: at, updatedBy: "owner" },
      ...(scenario === "unset" ? [] : [{ key: "models.claude_route", value: order, version: 1, updatedAt: at, updatedBy: "owner" }]),
      ...(scenario === "org off" ? [{ key: "models.claude_route_orgs", value: "acme=; other=api", version: 1, updatedAt: at, updatedBy: "owner" }] : []),
    ]);
    await settings.loadSettings();
    t.after(async () => { settings.writeSettingsFile(old); await settings.loadSettings(); });
    await switchGateway(t);
    setup(t, {
      host: p => p === "bedrock" ? "bedrock-runtime.us-east-2.amazonaws.com" : "api.anthropic.com",
      key: p => p === "anthropic" && scenario !== "no key" ? "sk-api-key" : null,
      planCover: async () => ({ kind: "wallet", creditUsed: true }),
      extraUsage: async () => null, extraUsageRoom: async () => null,
    });
    const { setBedrockSnapshotForTest } = await import("../src/settings.ts");
    const { setBedrockCredentialsForTests } = await import("../src/bedrock.ts");
    const id = "anthropic.claude-x-v1:0", target = "us." + id;
    const offered = scenario !== "no offer" && scenario !== "no route";
    const rates = (n: number) => ({ inputPerMTok: n, outputPerMTok: n, cacheReadPerMTok: n, cacheWritePerMTok: n });
    setBedrockSnapshotForTest({ synced: "today", models: [{
      id, arn: "arn", name: message.model, provider: "Anthropic", lifecycle: "ACTIVE", streaming: true,
      inputs: ["TEXT"], outputs: ["TEXT"], inference: ["INFERENCE_PROFILE"], seen: "today",
      targets: [{ id: target, arn: "profile", destinations: ["arn"] }],
    }] }, { key: "models.bedrock", version: 7, value: JSON.stringify(offered ? { [id]: { model: message.model, target, enabled: true, verified: true,
      destinations: ["arn"], maxOutputTokens: 8000, cost: rates(1), sell: rates(2) } } : {}), updatedBy: "owner", updatedAt: "today" });
    setBedrockCredentialsForTests(async () => ({ accessKeyId: "ROLE", secretAccessKey: "test", expiresAt: Date.now() + 3600000 }));
    t.after(() => { setBedrockSnapshotForTest(); setBedrockCredentialsForTests(undefined); });
    const attempts: string[] = [];
    let picks = 0;
    door.setGatewayLoginPoolForTests(() => ({
      async pick() { assert.fail("legacy pick"); },
      async acquire(_who, route) {
        assert.equal(route.payer, "wallet");
        // One login: once refused, the pool has none left.
        return picks++ ? { refuse: { status: 503, supply: true, message: "busy" } } : { login: "one", token: "pool-token" };
      },
      async record() {}, shareOf: async () => null,
    }));
    t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
      if (url.includes("bedrock-runtime")) {
        attempts.push("bedrock");
        return new Response(converseFrame({ messageStart: { role: "assistant" } }), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
      }
      const h = new Headers(init.headers);
      const body = JSON.parse(String(init.body));
      if (h.get("x-api-key")) {
        attempts.push("api");
        assert.equal(h.get("x-api-key"), "sk-api-key");
        assert.equal(h.has("authorization"), false);
        assert.doesNotMatch(h.get("anthropic-beta") ?? "", /oauth/);
        assert.doesNotMatch(JSON.stringify(body.system ?? ""), /Claude Code/, "the API key is not sent as Claude Code");
        if (scenario === "api busy to bedrock") return new Response("", { status: 529 });
        if (scenario === "api limited to pool") return Response.json({ type: "error", error: { type: "rate_limit_error", message: "limit" } }, { status: 429 });
        if (scenario === "api revoked alone") return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
        if (scenario === "api out of credit to pool" || scenario === "api out of credit alone") return Response.json({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } }, { status: 400 });
        // The request's own fault: the same request fails on every route, so it is answered as it came.
        if (scenario === "api bad request") return Response.json({ type: "error", error: { type: "invalid_request_error", message: "max_tokens: too large" } }, { status: 400 });
      } else {
        attempts.push("pool");
        assert.equal(h.get("authorization"), "Bearer pool-token");
        assert.match(h.get("anthropic-beta") ?? "", /oauth/);
        if (scenario === "pool banned to api") return Response.json({ type: "error", error: { type: "authentication_error", message: "revoked" } }, { status: 401 });
        if (scenario === "pool busy to api") return new Response("", { status: 529 });
      }
      return Response.json({ type: "message", usage: { input_tokens: 10, output_tokens: 5 } });
    });
    const r = await request("/v1/messages", message);
    const rows = await modelRows();
    const expected = {
      "no route": [], "api": ["api"], "api busy to bedrock": ["api", "bedrock"], "api limited to pool": ["api", "pool"],
      "api out of credit to pool": ["api", "pool"], "api bad request": ["api"],
      "pool banned to api": ["pool", "api"], "pool busy to api": ["pool", "api"],
      "api revoked alone": ["api"], "api out of credit alone": ["api"], "no key": ["bedrock"], "no offer": ["api"],
      // As before: Anthropic via gateway tries the pool first.
      "org off": ["pool"], "unset": ["pool"],
    }[scenario];
    assert.deepEqual(attempts, expected, JSON.stringify(r.body));
    assert.equal(rows.length, 1);
    assert.equal(!!rows[0].covered, false);
    assert.notEqual(rows[0].status, "open");
    if (scenario === "no route") {
      // The order names no route this call may use: waiting never changes it.
      assert.equal(r.status, 404, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "model_unavailable");
      assert.equal(rows[0].costUsd, 0);
      return;
    }
    if (scenario === "api bad request") {
      assert.equal(r.status, 400);
      assert.match(JSON.stringify(r.body), /max_tokens: too large/);
      assert.equal(rows[0].costUsd, 0);
      return;
    }
    if (scenario === "api revoked alone" || scenario === "api out of credit alone") {
      // foldrun's own key or account, never the caller's: busy, not Anthropic's words.
      assert.equal(r.status, 503, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "supply_busy");
      assert.doesNotMatch(JSON.stringify(r.body), /x-api-key|credit balance|authentication_error/);
      assert.equal(rows[0].costUsd, 0);
      return;
    }
    if (scenario === "api busy to bedrock" || scenario === "no key") return;
    assert.equal(r.status, 200, JSON.stringify(r.body));
    // Offered: the Bedrock sell price (7); no offer: the list price (1).
    assert.equal(rows[0].priceVersion, offered ? 7 : 1);
    assert.ok(rows[0].costUsd > 0);
  });
}

test("claude route settings refuse unknown routes, repeats and bad organization lines", async () => {
  const settings = await import("../src/settings.ts");
  assert.equal(settings.claudeRouteError(""), null);
  assert.equal(settings.claudeRouteError("api,bedrock,pool"), null);
  assert.match(settings.claudeRouteError("api,openai")!, /not api, bedrock or pool/);
  assert.match(settings.claudeRouteError("api,api")!, /twice/);
  assert.equal(settings.claudeRouteOrgsError("acme=api,pool; other=; third=bedrock"), null);
  assert.match(settings.claudeRouteOrgsError("acme")!, /organization=route/);
  assert.match(settings.claudeRouteOrgsError("acme=api;acme=pool")!, /twice/);
  assert.match(settings.claudeRouteOrgsError("Acme Co=api")!, /organization=route/);
});

test("funded route: the API key is allowed only on a wallet route that admitted it", async () => {
  const { fundedRoute, assertFundedRoute } = await import("../src/funded-route.ts");
  const api = fundedRoute(false, "m", "r", false, true);
  assert.doesNotThrow(() => assertFundedRoute(api, "api", false));
  assert.throws(() => assertFundedRoute(api, "api", true), /Invalid funded route/, "never with a login's credential");
  assert.throws(() => assertFundedRoute(fundedRoute(false, "m", "r", true), "api", false), /Invalid funded route/);
  assert.throws(() => assertFundedRoute(fundedRoute(true, "m", "r", false, true), "api", false), /Invalid funded route/, "a subscription call never");
  assert.deepEqual(fundedRoute(false, "m", "r"), { payer: "wallet", supply: "bedrock", model: "m", reservationId: "r" }, "off: the route is as it was");
});

test("managed catalogue and estimated count need no provider key or login", async t => {
  await enableWalletBedrock(t);
  setup(t, { key: () => null });
  const settings = await import("../src/settings.ts");
  settings.setBedrockSnapshotForTest({ synced: "now", models: [] });
  t.after(() => { settings.setBedrockSnapshotForTest(); door.setGatewayCatalogueModelsForTests(null); });
  door.setGatewayCatalogueModelsForTests(async () => [{
    type: "model", id: "anthropic/claude-x", display_name: "Claude", created_at: "2026-01-01",
    provider: "anthropic", covered: true, supply: "login-pool", walletSupply: "bedrock",
  }]);
  const list = await request("/v1/models");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.data[0].id, "claude-x");
  assert.equal(list.body.data[0].walletSupply, "bedrock");
  const count = await request("/v1/messages/count_tokens", message);
  assert.equal(count.status, 200, JSON.stringify(count.body));
  assert.ok(count.body.input_tokens > 0);
  assert.equal(count.headers["x-foldrun-estimate"], "1");
  assert.equal((await request("/v1/messages", { ...message, model: "openai/gpt-x" })).status, 404);
  assert.deepEqual(await modelRows(), []);
});

test("a refused Bedrock call is unsent only after a confirmed zero close", () => {
  assert.deepEqual(door.refusalHeaders(true, undefined), {});
  assert.deepEqual(door.refusalHeaders(true, { landed: false, costUsd: 0 }), {});
  assert.deepEqual(door.refusalHeaders(true, { landed: true, costUsd: 0 }), { "x-foldrun-unsent": "1" });
});

test("catalogue honors public Claude mappings and supports Bedrock alone", async t => {
  await enableWalletBedrock(t);
  setup(t, { key: () => null });
  const previous = process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS;
  const settings = await import("../src/settings.ts");
  t.after(() => settings.setBedrockSnapshotForTest());
  t.after(async () => {
    door.setGatewayCatalogueModelsForTests(null);
    if (previous === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS;
    else process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS = previous;
    await loadSettings();
  });
  door.setGatewayKeyLookupForTests(async hash => ({ id: "k1", tenant: "acme", hash, purpose: "gateway",
    gateway: { capUsd: 5, dailyUsd: null, models: { sonnet: "bedrock/us.amazon.ergo-1.0" } } }) as never);
  door.setGatewayCatalogueModelsForTests(async () => [
    { type: "model", id: "anthropic/claude-sonnet-5-5", display_name: "Claude", created_at: "2026-01-01", provider: "anthropic", covered: true, supply: "login-pool", walletSupply: "bedrock" },
    { type: "model", id: "bedrock/us.amazon.ergo-1.0", display_name: "Ergo", created_at: "2026-01-01", provider: "bedrock", covered: false, supply: "bedrock", walletSupply: "bedrock" },
  ]);
  for (const providers of ["anthropic,bedrock", "bedrock"]) {
    process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS = providers;
    await loadSettings();
    const id = "amazon.ergo-1.0", model = "us." + id;
    const target = "us." + id;
    const rates = (n: number) => ({ inputPerMTok: n, outputPerMTok: n, cacheReadPerMTok: n, cacheWritePerMTok: n });
    const value = JSON.stringify({ [id]: { model, target, enabled: true, verified: true,
      destinations: ["arn"], maxOutputTokens: 8000, cost: rates(1), sell: rates(2) } });
    settings.setBedrockSnapshotForTest({ synced: "today", models: [{
      id, arn: "arn", name: model, provider: "test", lifecycle: "ACTIVE", streaming: true,
      inputs: ["TEXT"], outputs: ["TEXT"], inference: ["INFERENCE_PROFILE"], seen: "today",
      targets: [{ id: target, arn: "profile", destinations: ["arn"] }],
    }] }, { key: "models.bedrock", version: 1, value, updatedBy: "owner", updatedAt: "today" });
    const list = await request("/v1/models");
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.data.map((m: { id: string }) => m.id), ["bedrock/us.amazon.ergo-1.0"]);
  }
  assert.equal((await request("/v1/messages/count_tokens", message)).status, 403);
});

test("a plan's limit is said as a sentence, with no terminal command in it (Claude Desktop, 25 Dec 2026)", async () => {
  const { catalogError } = await import("../src/error-catalog.ts");
  const e = catalogError("billing_error", LIMIT, "plan_window_full", 402, "cloudagent") as { message: string; foldrun: { command: string } };
  assert.match(e.message, /^This request is too large/);
  assert.doesNotMatch(e.message, /`|billing plans/);
  assert.match(e.foldrun.command, /^cloudagent billing plans$/);
});
