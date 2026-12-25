// The model gateway: every call on one of the platform's model keys
// ("foldrun's models") is checked and metered in the egress proxy, whoever
// sends it — the SDK, a translator, or a script's own curl. The pure rules,
// then real leases against fake upstreams in both wire formats.
//
//   node --test tests/model-gateway.test.ts

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gateway-"));
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
delete process.env.FOLDRUN_DATABASE_URL;

const { egressHooks, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
const gw = await import("../src/model-gateway.ts");
const usage = await import("../src/model-usage.ts");
const { setSupplyLeversForTest, writeSettingsFile, loadSettings } = await import("../src/settings.ts");
// This suite targets the pre-Bedrock key and lease paths.
writeSettingsFile([{ key: "models.wallet_bedrock", value: false, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }]);
await loadSettings();
const { addSupplyGrant, addGrant } = await import("../../foldrun-core/src/egress.ts");
const { SUPPLY_PROVIDERS, SUPPLY_KEY_NAME } = await import("../../foldrun-core/src/model-supply.ts");
type EgressGrant = import("../../foldrun-core/src/egress.ts").EgressGrant;
type ModelPrice = import("../src/model-gateway.ts").ModelPrice;

const PRICE: ModelPrice = { version: 7, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 };
const OAI_PRICE: ModelPrice = { version: 7, inputPerMTok: 2, outputPerMTok: 8, cacheReadPerMTok: null, cacheWritePerMTok: null, maxOutputTokens: 4000 };
const PH = `\${${SUPPLY_KEY_NAME}}`;

// ------------------------------------------------------------ pure rules

/** OpenAI's Chat Completions shape — the format Gemini is reached in; OpenAI
 *  itself is reached over Responses (3 Nov 2026). */
const OAI_CHAT = { ...SUPPLY_PROVIDERS.openai, format: "openai" as const, metered: ["/v1/chat/completions"] };

test("only the provider's model routes are metered, a few free ones pass, the rest are refused", () => {
  const a = SUPPLY_PROVIDERS.anthropic;
  assert.equal(gw.routeRule(a, "POST", "/v1/messages"), "metered");
  assert.equal(gw.routeRule(a, "POST", "/v1/messages/count_tokens"), "free");
  assert.equal(gw.routeRule(a, "GET", "/v1/models"), "free");
  assert.equal(gw.routeRule(a, "GET", "/v1/messages"), null);
  assert.equal(gw.routeRule(a, "POST", "/v1/messages/batches"), null, "a batch would bill outside any call");
  assert.equal(gw.routeRule(a, "POST", "/v1/files"), null);
  assert.equal(gw.routeRule(SUPPLY_PROVIDERS.openai, "POST", "/v1/responses"), "metered");
  assert.equal(gw.routeRule(SUPPLY_PROVIDERS.openai, "POST", "/v1/chat/completions"), null, "GPT-6 calls tools on Responses alone");
  assert.equal(gw.routeRule(SUPPLY_PROVIDERS.gemini, "POST", "/v1beta/openai/chat/completions"), "metered");
  assert.equal(gw.routeRule(SUPPLY_PROVIDERS.deepseek, "POST", "/anthropic/v1/messages"), "metered");
  assert.equal(gw.routeRule(SUPPLY_PROVIDERS.moonshot, "POST", "/anthropic/v1/messages"), "metered");
  assert.notEqual(gw.routeRule(SUPPLY_PROVIDERS.deepseek, "POST", "/v1/chat/completions"), "metered", "only the route the price list prices");
});

test("the key may sit only in the provider's auth header, whole", () => {
  const a = SUPPLY_PROVIDERS.anthropic;
  const o = SUPPLY_PROVIDERS.openai;
  assert.equal(gw.placementProblem(a, SUPPLY_KEY_NAME, { "x-api-key": PH }), null);
  assert.match(gw.placementProblem(a, SUPPLY_KEY_NAME, { authorization: `Bearer ${PH}` })!, /x-api-key/);
  assert.match(gw.placementProblem(a, SUPPLY_KEY_NAME, { "x-api-key": PH, "x-echo": PH })!, /not in x-echo/, "a second copy in a header the far end may echo");
  assert.match(gw.placementProblem(a, SUPPLY_KEY_NAME, { "x-api-key": `${PH}x` })!, /not in x-api-key/);
  assert.equal(gw.placementProblem(o, SUPPLY_KEY_NAME, { authorization: `Bearer ${PH}` }), null);
  assert.match(gw.placementProblem(o, SUPPLY_KEY_NAME, { authorization: `Basic ${PH}` })!, /authorization/);
  assert.match(gw.placementProblem(o, SUPPLY_KEY_NAME, {})!, /not sent/);
});

test("an OpenAI stream is made to report its usage; the body's model and ceiling are read", () => {
  const o = OAI_CHAT;
  const r = gw.readCall(o, Buffer.from(JSON.stringify({ model: "gpt-x", stream: true, max_completion_tokens: 900, messages: [] })));
  assert.ok(!("status" in r));
  assert.equal(r.model, "gpt-x");
  assert.equal(r.maxTokens, 900);
  assert.deepEqual(JSON.parse(r.body.toString()).stream_options, { include_usage: true });
  const bad = gw.readCall(o, Buffer.from("not json"));
  assert.ok("status" in bad && bad.status === 400);
  const none = gw.readCall(o, Buffer.from("{}"));
  assert.ok("status" in none && /no model/.test(none.message));
});

test("the output limit sent is the one held; n > 1 is refused (Codex review)", () => {
  const o = OAI_CHAT;
  const a = SUPPLY_PROVIDERS.anthropic;
  const ceil = () => 4000;
  const big = gw.readCall(a, Buffer.from(JSON.stringify({ model: "m", max_tokens: 64000 })), ceil);
  assert.ok(!("status" in big));
  assert.equal(big.maxTokens, 4000);
  assert.equal(JSON.parse(big.body.toString()).max_tokens, 4000, "clamped in what is sent");
  const none = gw.readCall(o, Buffer.from(JSON.stringify({ model: "m" })), ceil);
  assert.ok(!("status" in none));
  assert.equal(JSON.parse(none.body.toString()).max_completion_tokens, 4000, "no limit on OpenAI's format → the ceiling is set");
  const legacy = gw.readCall(o, Buffer.from(JSON.stringify({ model: "m", max_tokens: 99999 })), ceil);
  assert.ok(!("status" in legacy));
  assert.equal(JSON.parse(legacy.body.toString()).max_tokens, 4000, "the field the request used is the one clamped");
  const small = Buffer.from(JSON.stringify({ model: "m", max_tokens: 100 }));
  const kept = gw.readCall(a, small, ceil);
  assert.ok(!("status" in kept));
  assert.equal(JSON.parse(kept.body.toString()).max_tokens, 100, "a limit inside the ceiling is left as it came");
  const many = gw.readCall(o, Buffer.from(JSON.stringify({ model: "m", n: 3 })), ceil);
  assert.ok("status" in many && many.status === 400);
});

test("anything billed outside tokens is refused until it has a price (Codex review)", () => {
  const a = SUPPLY_PROVIDERS.anthropic;
  const o = OAI_CHAT;
  const r = SUPPLY_PROVIDERS.deepseek;
  const call = (p: typeof a, body: object) => gw.readCall(p, Buffer.from(JSON.stringify({ model: "m", ...body })));
  const refused = (x: ReturnType<typeof call>) => "status" in x && x.status === 400;
  assert.ok(!refused(call(a, { tools: [{ name: "Read", input_schema: {} }, { type: "bash_20250124", name: "bash" }] })), "client tools pass");
  assert.ok(refused(call(a, { tools: [{ type: "web_search_20250305", name: "web_search" }] })));
  assert.ok(refused(call(a, { tools: [{ type: "code_execution_20250825", name: "x" }] })));
  assert.ok(refused(call(a, { mcp_servers: [] })));
  assert.ok(!refused(call(o, { tools: [{ type: "function", function: { name: "f" } }] })));
  assert.ok(refused(call(o, { web_search_options: {} })));
  assert.ok(refused(call(r, { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }] })), "DeepSeek's paid web search");
  assert.ok(refused(call(r, { plugins: [{ id: "web" }] })), "a field nobody listed");
  // An allowlist of fields: a priced option nobody listed is refused by name.
  assert.ok(refused(call(o, { service_tier: "priority" })));
  const auto = call(o, { service_tier: "auto" });
  assert.ok(!("status" in auto) && JSON.parse(auto.body.toString()).service_tier === "default", "auto is sent as default");
  assert.ok(refused(call(o, { modalities: ["text", "audio"], audio: { voice: "x" } })));
  assert.ok(refused(call(o, { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }] })));
  assert.ok(!refused(call(o, { messages: [{ role: "user", content: [{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "u" } }] }] })));
  assert.ok(refused(call(r, { models: ["a", "b"] })), "a fallback list would price other models");
  assert.ok(refused(call(a, { service_tier: "auto" })), "auto may land on a dearer tier");
  // The standard tier said outright; media by URL held or refused.
  const std = call(a, {});
  assert.ok(!("status" in std) && JSON.parse(std.body.toString()).service_tier === "standard_only");
  const img = call(o, { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }] });
  assert.ok(!("status" in img) && img.mediaTokens === gw.MEDIA_URL_TOKENS);
  const inline = call(o, { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] });
  assert.ok(!("status" in inline) && inline.mediaTokens === 0, "inline media is in the body's size already");
  assert.ok(refused(call(a, { messages: [{ role: "user", content: [{ type: "document", source: { type: "url", url: "https://x/a.pdf" } }] }] })));
  const nested = call(a, { messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "image", source: { type: "url", url: "https://x" } }] }] }] });
  assert.ok(!("status" in nested) && nested.mediaTokens === gw.MEDIA_URL_TOKENS);
  const named = call(o, { store: true });
  assert.ok("status" in named && /request field store/.test(named.message));
});

test("a one-hour cache write is refused; a settled call is final (Codex review)", async () => {
  const a = SUPPLY_PROVIDERS.anthropic;
  const long = gw.readCall(a, Buffer.from(JSON.stringify({ model: "m", system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] })));
  assert.ok("status" in long && /one-hour/.test(long.message));
  const short = gw.readCall(a, Buffer.from(JSON.stringify({ model: "m", system: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }] })));
  assert.ok(!("status" in short));

  usage.resetModelUsageForTests();
  const held = await usage.reserveCall({ tenant: "t1", kind: "run", runId: "r9", provider: "anthropic", model: "m", estimateUsd: 0.5, priceVersion: 1 }, 0);
  assert.ok(held.ok);
  assert.equal(await usage.markSettled([held.id], "run:r9"), 1);
  await usage.closeCall(held.id, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.000001 });
  const [row] = await usage.callsOfRun("t1", "r9");
  assert.equal(row.status, "estimated", "frozen at its estimate when it was settled open");
  assert.equal(row.costUsd, 0.5, "a late close does not move what the ledger charged");
  assert.equal(await usage.markSettled([held.id], "run:r9"), 0, "and it is not settled twice");
});

test("a stream that ends without its last word on usage is not trusted (Codex review)", () => {
  const a = new gw.UsageReader("anthropic", "text/event-stream");
  a.feed(Buffer.from(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } })}\n\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error" } })}\n\n`));
  assert.equal(a.result(), null, "no message_delta: the estimate stands");
  // A message_delta that says nothing of output (MiMo documents usage as
  // nullable) is not the last word either: input alone would undercharge.
  const b = new gw.UsageReader("anthropic", "text/event-stream");
  b.feed(Buffer.from(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } })}\n\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: null })}\n\n`));
  assert.equal(b.result(), null, "no output count: the estimate stands");
});

test("usage is read from Anthropic's and OpenAI's replies, streamed or not", () => {
  const sse = (events: object[]) => Buffer.from(events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  const a = new gw.UsageReader("anthropic", "text/event-stream; charset=utf-8");
  const stream = sse([
    { type: "message_start", message: { usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 1000, output_tokens: 1 } } },
    { type: "content_block_delta", delta: { text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 400 } },
  ]);
  // Fed in awkward pieces: an event split across chunks still counts.
  for (let i = 0; i < stream.length; i += 7) a.feed(stream.subarray(i, i + 7));
  assert.deepEqual(a.result(), { input: 100, output: 400, cacheWrite: 50, cacheRead: 1000 });

  const j = new gw.UsageReader("anthropic", "application/json");
  j.feed(Buffer.from(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 20 } })));
  assert.deepEqual(j.result(), { input: 10, output: 20, cacheWrite: 0, cacheRead: 0 });

  const o = new gw.UsageReader("openai", "text/event-stream");
  o.feed(Buffer.from(`data: {"choices":[{"delta":{"content":"x"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":300,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":200}}}\n\ndata: [DONE]\n\n`));
  assert.deepEqual(o.result(), { input: 100, output: 50, cacheRead: 200, cacheWrite: 0 }, "cached tokens are part of prompt_tokens");

  const quiet = new gw.UsageReader("openai", "text/event-stream");
  quiet.feed(Buffer.from(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`));
  assert.equal(quiet.result(), null, "no usage said is no usage — the estimate stands");
});

test("cost and estimate: per million tokens; a missing cache price is never cheaper than input", () => {
  assert.equal(gw.costOf({ input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, PRICE), 18);
  assert.equal(gw.costOf({ input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0 }, OAI_PRICE), 2, "null cache-read price → input price");
  // 3000 bytes → 1000 input tokens at the dearest input price (cache write 3.75), 8000 output at 15.
  assert.equal(Number(gw.estimateOf(3000, null, PRICE).toFixed(6)), Number(((1000 * 3.75 + 8000 * 15) / 1e6).toFixed(6)));
  assert.equal(Number(gw.estimateOf(3000, 100, PRICE).toFixed(6)), Number(((1000 * 3.75 + 100 * 15) / 1e6).toFixed(6)));
  assert.match(gw.priceProblem(SUPPLY_PROVIDERS.anthropic, OAI_PRICE)!, /cache/, "an Anthropic-format model needs its cache prices");
  assert.equal(gw.priceProblem(SUPPLY_PROVIDERS.openai, OAI_PRICE), null);
});

test("a supply grant carries no value and cannot be confused with an ordinary secret", () => {
  const g: EgressGrant = { secrets: {} };
  addSupplyGrant(g, SUPPLY_KEY_NAME, "anthropic", "api.anthropic.com");
  assert.deepEqual(g.secrets[SUPPLY_KEY_NAME], { value: "", hosts: ["api.anthropic.com"], supply: { provider: "anthropic" } });
  assert.throws(() => addGrant(g, SUPPLY_KEY_NAME, "sk-x", "api.anthropic.com"), /platform's model key/);
  const g2: EgressGrant = { secrets: { X: { value: "v", hosts: ["h"] } } };
  assert.throws(() => addSupplyGrant(g2, "X", "anthropic", "h"), /already granted/);
});

// ------------------------------------------------------------ end to end

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

/** A fake provider: Anthropic SSE on /v1/messages, OpenAI SSE on
 *  /v1/chat/completions (usage only when asked), a hang on /hang. */
function fakeProvider() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      if (req.url === "/v1/messages" && JSON.parse(body).model === "nohead") return; // never answers: the client leaves first (FOL-589)
      // A Claude login Anthropic says is used up (FOL-638): its week rejected.
      if (req.url === "/v1/messages" && req.headers.authorization === "Bearer tok-week") {
        // Only the week's limit says rejected, not the plan's overall status.
        res.writeHead(429, { "content-type": "application/json", "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-overage-status": "rejected" });
        res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } }));
        return;
      }
      // A Claude login Anthropic has revoked or disabled (two were banned, 22 Dec 2026).
      if (req.url === "/v1/messages" && req.headers.authorization === "Bearer tok-banned") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "OAuth token has been revoked." } }));
        return;
      }
      // A 403 about foldrun's login that names no request fault (review, 25 Dec 2026).
      if (req.url === "/v1/messages" && (req.headers.authorization === "Bearer tok-no-oauth" || req.headers.authorization === "Bearer tok-not-allowed")) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: req.headers.authorization === "Bearer tok-no-oauth"
          ? { type: "permission_error", message: "OAuth authentication is currently not allowed for this organization." }
          : { type: "forbidden", message: "Request not allowed" } }));
        return;
      }
      // A 403 about the request, not the login (a model the plan cannot use).
      if (req.url === "/v1/messages" && req.headers.authorization === "Bearer tok-forbidden") {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "permission_error", message: "Your plan does not include access to this model." } }));
        return;
      }
      if (req.url === "/v1/messages" && req.headers.authorization === "Bearer tok-used") {
        res.writeHead(429, { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-7d-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) });
        res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit. Please try again later." } }));
        return;
      }
      if (req.url === "/v1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        if (JSON.parse(body).model === "slow") return; // never finishes: the client hangs up
        res.end(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 2000 } })}\n\n`);
        return;
      }
      if (req.url === "/v1/responses") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "x" })}\n\n`);
        res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 100 }, output_tokens: 250 } } })}\n\n`);
        return;
      }
      if (req.url === "/v1/chat/completions" || req.url === "/v1beta/openai/chat/completions") {
        const json = JSON.parse(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`);
        if (json.stream_options?.include_usage) res.write(`data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":250}}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise<{ host: string; seen: Seen[]; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ host: `127.0.0.1:${port}`, seen, close: () => server.close() });
    });
  });
}

async function withGateway(
  opts: { project?: string; provider?: "anthropic" | "openai" | "gemini"; plainHttp?: boolean; price?: (p: string, m: string) => ModelPrice | null; balance?: number | null; denied?: string[]; daily?: Record<string, number>; customer?: string; entitlement?: import("../src/billing.ts").Entitlement },
  body: (ctx: { url: string; up: { host: string; seen: Seen[] }; lease: { release: () => Promise<void> } }) => Promise<void>,
) {
  const up = await fakeProvider();
  const proxy = await startEgressProxy(0);
  const prev = { url: process.env.FOLDRUN_EGRESS_URL, on: process.env.FOLDRUN_MODEL_SUPPLY };
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest(opts.denied ?? [], opts.daily ?? {});
  gw.setGatewayDepsForTests({
    price: (p, m) => (opts.price ? opts.price(p, m) : p === "openai" || p === "gemini" ? OAI_PRICE : PRICE),
    balance: async () => (opts.balance === undefined ? 10 : opts.balance),
    key: (p) => `real-${p}-key-0000`,
    host: () => up.host,
    plainHttp: () => opts.plainHttp ?? true,
    ...(opts.entitlement ? { entitlement: async () => opts.entitlement! } : {}),
  });
  const provider = opts.provider ?? "anthropic";
  const grant: EgressGrant = { secrets: {}, ...(opts.customer ? { customer: opts.customer } : {}) };
  addSupplyGrant(grant, SUPPLY_KEY_NAME, provider, up.host);
  const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-1", grant, step: 2, ...(opts.project ? { who: { workspace: opts.project, agent: "writer" } } : {}) } as Parameters<typeof egressHooks.lease>[0]))!;
  try {
    await body({ url: `${lease.url}/http://${up.host}`, up, lease });
  } finally {
    await lease.release().catch(() => {});
    gw.setGatewayDepsForTests(null);
    if (prev.url === undefined) delete process.env.FOLDRUN_EGRESS_URL;
    else process.env.FOLDRUN_EGRESS_URL = prev.url;
    if (prev.on === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev.on;
    await stopEgressProxy();
    up.close();
  }
}

const anthropicCall = (url: string, model = "claude-x", headers: Record<string, string> = { "x-api-key": PH }) =>
  fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });

test("a pooled lease resolves files only in the runner's project", async () => {
  const { newFileId, apiFilePath } = await import("../../foldrun-core/src/api-files.ts");
  const { putFile } = await import("../../foldrun-core/src/storage.ts");
  const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
  const id = newFileId();
  fs.mkdirSync(workspaceDir("acme", "desk"), { recursive: true });
  await putFile("acme", "desk", apiFilePath(id, "notes.pdf"), Buffer.from("PDF"), "user:test", { filesApi: true });
  await withGateway({ project: "desk" }, async ({ url, up }) => {
    const send = (file: string, project?: string) => fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": PH, ...(project ? { "anthropic-workspace-id": project } : {}) },
      body: JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: file } }] }] }),
    });
    const ok = await send(id);
    assert.equal(ok.status, 200, await ok.text());
    assert.deepEqual(JSON.parse(up.seen[0].body).messages[0].content[0].source, { type: "base64", media_type: "application/pdf", data: "UERG" });
    assert.equal((await send(newFileId())).status, 404);
    assert.equal((await send(id, "elsewhere")).status, 403);
    assert.equal(up.seen.length, 1);
  });
});

test("FOL-508, the older path (a script's own curl on a pooled lease): only the route's query goes on, a body it cannot read is a 400, and thread and fallback tokens are refused — nothing of it reaches the provider", async () => {
  await withGateway({}, async ({ url, up }) => {
    const send = (path: string, body: string) => fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": PH }, body });
    const ok = JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    await (await send("/v1/messages?beta=true&organization_id=org_OTHER&foo=1#frag", ok)).text();
    await (await send("/v1/messages/count_tokens?foo=1&beta=true", ok)).text();
    assert.deepEqual(up.seen.map((x) => x.path), ["/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"]);
    const before = up.seen.length;
    for (const [route, bad, status] of [
      ["/v1/messages/count_tokens", '{"container": "c_OTHER"', 400],
      ["/v1/messages", "[]", 400],
      ["/v1/messages/count_tokens", JSON.stringify({ model: "claude-x", thread: { type: "continue", previous_message_id: "msg_OTHER" }, messages: [] }), 400],
      ["/v1/messages", JSON.stringify({ model: "claude-x", max_tokens: 5, fallback_credit_token: "tok_OTHER", messages: [] }), 400],
    ] as const) {
      const r = await send(route, bad);
      assert.equal(r.status, status, `${route} ${bad.slice(0, 30)}`);
      await r.text();
    }
    // A very deeply nested body (300,000 levels): still the field-named refusal.
    const nested = `{"container":"c_OTHER","model":"claude-x","messages":[{"role":"user","content":${"[".repeat(300_000)}"x"${"]".repeat(300_000)}}]}`;
    const d = await send("/v1/messages", nested);
    assert.equal(d.status, 400);
    assert.match(await d.text(), /container/);
    assert.equal(up.seen.length, before, "the one naming a container did not reach the provider");
    // Too deep to write out again (Node 22): refused with a 400; where the runtime can, it is simply served. Never a crash.
    const d2 = await send("/v1/messages", `{"model":"claude-x","messages":[{"role":"user","content":${"[".repeat(300_000)}"x"${"]".repeat(300_000)}}]}`);
    assert.ok([200, 400].includes(d2.status), `deep body: ${d2.status}`);
    await d2.text();
    assert.equal(up.seen.length, before + (d2.status === 200 ? 1 : 0), "served once, or refused here");
  });
});

test("a call as a script's own curl would send it is filled, forwarded and metered at the price list", async () => {
  await withGateway({}, async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /message_delta/, "the reply streamed through untouched");
    assert.equal(up.seen[0].headers["x-api-key"], "real-anthropic-key-0000", "the provider saw the platform's key");
    const rows = await usage.callsOfRun("acme", "run-1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "closed");
    assert.equal(rows[0].step, 2);
    assert.deepEqual(rows[0].tokens, { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 });
    assert.equal(rows[0].costUsd, Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)));
    assert.equal(rows[0].priceVersion, 7);
  });
});

test("every header the provider sees is the platform's: no second Authorization, DPoP or Google key of the caller's, its version and only allowed betas (FOL-337)", async () => {
  await withGateway({}, async ({ url, up }) => {
    const res = await anthropicCall(url, "claude-x", {
      "x-api-key": PH, authorization: "Bearer caller-own-key", dpop: "caller-proof", "x-goog-api-key": "caller-google",
      "anthropic-version": "1999-01-01", "anthropic-beta": "files-api-2025-04-14,effort-2025-11-24", "x-claude-code-session-id": "s1",
    });
    assert.equal(res.status, 200);
    await res.text();
    const h = up.seen[0].headers;
    assert.equal(h["x-api-key"], "real-anthropic-key-0000");
    for (const name of ["authorization", "dpop", "x-goog-api-key", "x-claude-code-session-id"]) assert.equal(h[name], undefined, name);
    assert.equal(h["anthropic-version"], "2023-06-01");
    assert.equal(h["anthropic-beta"], "effort-2025-11-24");
  });
});

test("the key put anywhere but the auth header, a route off the list, or an unpriced model: refused, nothing sent", async () => {
  await withGateway({ price: (_p, m) => (m === "claude-x" ? PRICE : null) }, async ({ url, up }) => {
    const echo = await anthropicCall(url, "claude-x", { "x-api-key": PH, "x-debug-echo": PH });
    assert.equal(echo.status, 403);
    const asBearer = await anthropicCall(url, "claude-x", { authorization: `Bearer ${PH}` });
    assert.equal(asBearer.status, 403);
    const batch = await fetch(`${url}/v1/messages/batches`, { method: "POST", headers: { "x-api-key": PH }, body: "{}" });
    assert.equal(batch.status, 403);
    const inUrl = await fetch(`${url}/v1/messages?k=${encodeURIComponent(PH)}`, { method: "POST", headers: { "x-api-key": PH }, body: "{}" });
    assert.equal(inUrl.status, 403);
    const unpriced = await anthropicCall(url, "claude-free-lunch");
    assert.equal(unpriced.status, 402);
    assert.match(await unpriced.text(), /not offered/);
    assert.equal(up.seen.length, 0, "nothing reached the provider");
    assert.equal((await usage.callsOfRun("acme", "run-1")).length, 0, "and nothing was held");
  });
});

test("the platform's key never crosses plain http (Codex review)", async () => {
  await withGateway({ plainHttp: false }, async ({ url, up }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 403);
    assert.match(await r.text(), /only sent over https/);
    assert.equal(up.seen.length, 0);
  });
});

test("the account must stand: switched off, refused by the operator, or out of credit", async () => {
  await withGateway({ denied: ["acme"] }, async ({ url, up }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 403);
    assert.match(await r.text(), /not available to this organization/);
    assert.equal(up.seen.length, 0);
  });
  await withGateway({ balance: 0 }, async ({ url }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 402);
    assert.match(await r.text(), /out of credits/);
  });
  await withGateway({ balance: null }, async ({ url }) => {
    assert.equal((await anthropicCall(url)).status, 403, "an install that bills nothing offers nothing");
  });
  await withGateway({}, async ({ url }) => {
    process.env.FOLDRUN_MODEL_SUPPLY = "0";
    const r = await anthropicCall(url);
    assert.equal(r.status, 403);
    assert.match(await r.text(), /switched off/);
  });
});

test("a provider taken off the list stops calls on leases already handed out (Codex review)", async () => {
  await withGateway({}, async ({ url, up }) => {
    process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS = "openai";
    try {
      const r = await anthropicCall(url);
      assert.equal(r.status, 403);
      assert.match(await r.text(), /no longer offered/);
      assert.equal(up.seen.length, 0);
    } finally {
      delete process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS;
    }
  });
});

test("the daily cap is a ceiling: concurrent calls past it are refused before they are sent", async () => {
  // Each call holds max_tokens 4000 at $15/MTok ≈ $0.06 until it closes.
  await withGateway({ daily: { acme: 0.2 } }, async ({ url, up }) => {
    const results = await Promise.all(Array.from({ length: 20 }, () => anthropicCall(url).then(async (r) => ({ status: r.status, text: await r.text(), noRetry: r.headers.get("x-should-retry") }))));
    const ok = results.filter((r) => r.status === 200).length;
    const capped = results.filter((r) => r.status === 429);
    // A call holds its estimate (~$0.06) while it runs and closes at what it
    // cost ($0.033), so the room a finished call leaves lets the next in:
    // what matters is that the day never passes the cap.
    assert.ok(ok >= 1 && ok < 20, `some went through, not all (${ok})`);
    // A refusal says not to retry, in the shape the SDKs read (e2e, 3 Nov
    // 2026) — read off the batch's own refusals (Codex review).
    const refusal = results.find((r) => r.status === 429)!;
    assert.equal(refusal.noRetry, "false");
    const body = JSON.parse(refusal.text) as { type: string; error: { message: string } };
    assert.equal(body.type, "error");
    assert.match(body.error.message, /daily limit on foldrun's models/);
    assert.equal(ok + capped.length, 20);
    assert.match(capped[0].text, /daily limit/);
    assert.equal(up.seen.length, ok, "a refused call never reached the provider");
    assert.ok((await usage.spentToday("acme")) <= 0.2);
  });
});

test("a refusal that only could not read the plan just now says retry; a decision says not to (23 Nov 2026)", async () => {
  await withGateway({ entitlement: { kind: "unreadable" } }, async ({ url, up }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("x-should-retry"), "true", "an SDK or foldrun's engine may ask again");
    assert.equal(r.headers.get("retry-after"), "5");
    assert.equal(up.seen.length, 0);
  });
  await withGateway({ entitlement: { kind: "none" }, balance: 50 }, async ({ url }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 402);
    assert.equal(r.headers.get("x-should-retry"), "false");
  });
});

test("a Chat Completions stream (Gemini) that did not ask for usage is made to, and metered", async () => {
  await withGateway({ provider: "gemini" }, async ({ url, up }) => {
    const res = await fetch(`${url}/v1beta/openai/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${PH}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-x", stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    assert.deepEqual(JSON.parse(up.seen[0].body).stream_options, { include_usage: true });
    assert.equal(up.seen[0].headers.authorization, "Bearer real-gemini-key-0000");
    const [row] = await usage.callsOfRun("acme", "run-1");
    assert.deepEqual(row.tokens, { input: 500, output: 250, cacheRead: 0, cacheWrite: 0 });
    assert.equal(row.costUsd, Number(((500 * 2 + 250 * 8) / 1e6).toFixed(6)));
  });
});

test("a reply cut short is charged what it used so far — never free, never its hold (FOL-589)", async () => {
  await withGateway({}, async ({ url }) => {
    const ac = new AbortController();
    const res = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": PH, "content-type": "application/json" },
      body: JSON.stringify({ model: "slow", max_tokens: 1000, stream: true, messages: [] }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await reader.read(); // the first event arrives
    ac.abort();
    // The proxy notices the hang-up and closes the call.
    for (let i = 0; i < 50; i++) {
      const [row] = await usage.callsOfRun("acme", "run-1");
      if (row?.status !== "open") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const [row] = await usage.callsOfRun("acme", "run-1");
    assert.equal(row.status, "closed", "closed on what it read, not frozen at its estimate");
    assert.deepEqual(row.tokens, { input: 1000, output: 1, cacheRead: 0, cacheWrite: 0 }, "message_start's input; the one output token it said");
    assert.equal(row.costUsd, Number(((1000 * 3 + 1 * 15) / 1e6).toFixed(6)), "what it used, not the 1000 output tokens it could have had");
  });
});

test("a call whose provider sent no reply before the step hung up costs nothing (FOL-589)", async () => {
  await withGateway({}, async ({ url, up }) => {
    const ac = new AbortController();
    const sent = fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": PH, "content-type": "application/json" },
      body: JSON.stringify({ model: "nohead", max_tokens: 1000, stream: true, messages: [] }),
      signal: ac.signal,
    }).catch(() => null);
    for (let i = 0; i < 50 && !up.seen.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(up.seen.length, 1, "the provider had the call");
    ac.abort();
    await sent;
    for (let i = 0; i < 100; i++) {
      const [row] = await usage.callsOfRun("acme", "run-1");
      if (row && row.status !== "open") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const [row] = await usage.callsOfRun("acme", "run-1");
    assert.equal(row.status, "closed");
    assert.equal(row.costUsd, 0, "no reply came: a failed call is free, never its estimate");
  });
});

test("what a cut Anthropic stream used so far: message_start's input and cache, output from the latest count or the streamed bytes (FOL-589)", () => {
  const ev = (o: object) => Buffer.from(`event: x\ndata: ${JSON.stringify(o)}\n\n`);
  const start = { type: "message_start", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 500, cache_creation_input_tokens: 20, output_tokens: 1 } } };
  const a = new gw.UsageReader("anthropic", "text/event-stream");
  a.feed(ev(start));
  a.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "t".repeat(30) } }));
  a.feed(ev({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "x".repeat(300) } }));
  a.feed(ev({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"a\":" } }));
  a.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "s".repeat(3000) } }));
  assert.equal(a.result(), null, "no message_delta: not the last word");
  assert.deepEqual(a.usedSoFar(), { input: 1000, cacheRead: 500, cacheWrite: 20, output: Math.ceil((30 + 300 + 5) / 3) }, "a signature is not output");
  assert.equal(a.usedSoFar(50)!.output, 50, "never past the output limit the call was sent with");
  // Persian is two bytes a letter: counted by bytes, not letters.
  const fa = new gw.UsageReader("anthropic", "text/event-stream");
  fa.feed(ev(start));
  fa.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "سلام".repeat(30) } }));
  assert.equal(fa.usedSoFar()!.output, Math.ceil(Buffer.byteLength("سلام".repeat(30)) / 3));
  // The provider's own count wins over the guess from bytes, above it or
  // below it, an error event after it too (Codex).
  const counted = new gw.UsageReader("anthropic", "text/event-stream");
  counted.feed(ev(start));
  counted.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(300) } }));
  counted.feed(ev({ type: "message_delta", usage: { output_tokens: 40 } }));
  counted.feed(ev({ type: "error", error: { type: "overloaded_error" } }));
  assert.equal(counted.brokeOff, true);
  assert.equal(counted.usedSoFar()!.output, 40, "not the 100 the bytes would say");
  assert.equal(counted.billable(true)!.output, 40);
  // The last line is read before the path is chosen: a message_stop right at
  // the end, after a message_delta with no output count, keeps the estimate.
  const tail = new gw.UsageReader("anthropic", "text/event-stream");
  tail.feed(ev(start));
  tail.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(300) } }));
  tail.feed(ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: null }));
  tail.feed(Buffer.from(`data: ${JSON.stringify({ type: "message_stop" })}`));
  assert.equal(tail.billable(true), null, "ended as its format ends, no output said: the estimate");
  const cutTail = new gw.UsageReader("anthropic", "text/event-stream");
  cutTail.feed(ev(start));
  cutTail.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(300) } }));
  assert.equal(cutTail.billable(true, () => 60)!.output, 60, "ended with no message_stop: what it used, under the limit");
  assert.equal(new gw.UsageReader("anthropic", "text/event-stream").billable(false)!.output, 0, "nothing came: nothing");
  // Ended as the format ends: not broken off, whatever it said of usage.
  const whole = new gw.UsageReader("anthropic", "text/event-stream");
  whole.feed(ev(start));
  assert.equal(whole.brokeOff, true, "no message_stop yet");
  whole.feed(ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: null }));
  whole.feed(ev({ type: "message_stop" }));
  assert.equal(whole.brokeOff, false);
  assert.equal(new gw.UsageReader("openai", "text/event-stream").brokeOff, false, "only Anthropic's stream can say");
  // Nothing of the answer came: nothing used.
  const none = new gw.UsageReader("anthropic", "text/event-stream");
  none.feed(Buffer.from(": ping\n\n"));
  assert.deepEqual(none.usedSoFar(), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  // An Anthropic-format endpoint whose message_start counts no input cannot say.
  const blank = new gw.UsageReader("anthropic", "text/event-stream");
  blank.feed(ev({ type: "message_start", message: { usage: { input_tokens: 0, output_tokens: 0 } } }));
  blank.feed(ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(30) } }));
  assert.equal(blank.usedSoFar(), null, "its estimate stands");
  // …also when a message_delta then counts output alone, and the stream is cut (Codex).
  blank.feed(ev({ type: "message_delta", usage: { output_tokens: 40 } }));
  assert.equal(blank.billable(true), null, "no input said: output alone would undercharge");
  // Formats that say usage only at the end, and a JSON reply: the estimate stands.
  const o = new gw.UsageReader("openai", "text/event-stream");
  o.feed(Buffer.from(`data: {"choices":[{"delta":{"content":"x"}}]}\n\n`));
  assert.equal(o.usedSoFar(), null);
  const r = new gw.UsageReader("responses", "text/event-stream");
  r.feed(ev({ type: "response.output_text.delta", delta: "x" }));
  assert.equal(r.usedSoFar(), null);
  const j = new gw.UsageReader("anthropic", "application/json");
  j.feed(Buffer.from(`{"usage":{"input_tok`));
  assert.equal(j.usedSoFar(), null);
});

test("DeepSeek and Moonshot: the final message_delta usage is the call's — message_start's is not added to it", () => {
  const r = new gw.UsageReader("anthropic", "text/event-stream");
  const ev = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
  r.feed(Buffer.from(ev({ type: "message_start", message: { usage: { input_tokens: 900, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 1 } } })));
  r.feed(Buffer.from(ev({ type: "message_delta", usage: { input_tokens: 900, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 250 } })));
  r.feed(Buffer.from(ev({ type: "message_stop" })));
  assert.deepEqual(r.result(), { input: 900, output: 250, cacheRead: 100, cacheWrite: 0 });
});

test("an agent's request, as each provider of foldrun's models gets it, passes the gateway (3 Nov 2026)", async () => {
  const { toChatCompletions, toResponses, ToolCallExtras } = await import("../../foldrun-core/src/translator.ts");
  const { providerPreset } = await import("../../foldrun-core/src/providers.ts");
  // What Claude Code sends: a cached system prompt, tools with a cache mark,
  // a turn that used a tool and got an image back, thinking, effort, a stream.
  const agent = {
    model: "MODEL",
    max_tokens: 32000,
    stream: true,
    system: [{ type: "text", text: "You are an agent.", cache_control: { type: "ephemeral" } }],
    metadata: { user_id: "user_abc_account_def_session_ghi" },
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
    tools: [
      { name: "Read", description: "read a file", input_schema: { type: "object", properties: { p: { type: "string" } } } },
      { name: "Bash", description: "run", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "look" }] },
      { role: "assistant", content: [{ type: "text", text: "reading" }, { type: "tool_use", id: "call_1", name: "Read", input: { p: "a.png" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }] }, { type: "text", text: "and?" }] },
    ],
  };
  for (const name of ["anthropic", "deepseek", "moonshot"] as const) {
    const r = gw.readCall(SUPPLY_PROVIDERS[name], Buffer.from(JSON.stringify({ ...agent, model: "m", context_management: { edits: [] } })), () => 32000);
    assert.ok(!("status" in r), `${name}: ${"status" in r ? r.message : ""}`);
    const sent = JSON.parse((r as { body: Buffer }).body.toString());
    if (name === "moonshot") {
      assert.ok(!("thinking" in sent) && !("context_management" in sent), "Kimi gets its schema's fields only");
      assert.deepEqual(sent.output_config, { effort: "high" });
    }
    if (name === "deepseek") assert.ok(!("context_management" in sent));
    if (name === "anthropic") assert.ok("context_management" in sent && sent.thinking.type === "adaptive", "Anthropic gets it as written");
  }
  {
    const preset = providerPreset(SUPPLY_PROVIDERS.gemini.preset)!;
    const extras = new ToolCallExtras();
    extras.keep("call_1", { google: { thought_signature: "c2ln" } });
    const body = toChatCompletions({ ...agent, model: "m" }, { maxTokensParam: preset.maxTokensParam, reasoningEffort: preset.reasoningEffort, stream: true, extras });
    const r = gw.readCall(SUPPLY_PROVIDERS.gemini, Buffer.from(JSON.stringify(body)), () => 32000);
    assert.ok(!("status" in r), `gemini: ${"status" in r ? r.message : ""}`);
    const sent = JSON.parse((r as { body: Buffer }).body.toString());
    assert.deepEqual(sent.stream_options, { include_usage: true }, "gemini: usage comes back on the stream");
    assert.equal(sent.reasoning_effort, "high", "gemini: effort is sent (its preset says reasoningEffort)");
  }
  {
    // OpenAI through the Responses API (GPT-6 calls tools there alone).
    assert.equal(SUPPLY_PROVIDERS.openai.format, "responses");
    const preset = providerPreset(SUPPLY_PROVIDERS.openai.preset)!;
    const body = toResponses({ ...agent, model: "m" }, { reasoningEffort: preset.reasoningEffort, cacheKey: "k", stream: true });
    const r = gw.readCall(SUPPLY_PROVIDERS.openai, Buffer.from(JSON.stringify(body)), () => 32000);
    assert.ok(!("status" in r), `openai: ${"status" in r ? r.message : ""}`);
    const sent = JSON.parse((r as { body: Buffer }).body.toString());
    assert.equal(sent.max_output_tokens, 32000);
    assert.equal(sent.service_tier, "default");
    assert.deepEqual(sent.reasoning, { effort: "high" });
    assert.ok(!("stream_options" in sent), "Responses reports usage on its own");
  }
});

test("OpenAI's Responses API: usage read from a reply and a stream; its paid tools and stateful fields refused", () => {
  const o = SUPPLY_PROVIDERS.openai;
  const j = new gw.UsageReader("responses", "application/json");
  j.feed(Buffer.from(JSON.stringify({ id: "resp_1", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 300, output_tokens_details: { reasoning_tokens: 200 } } })));
  assert.deepEqual(j.result(), { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 }, "reasoning is in output_tokens");
  const s = new gw.UsageReader("responses", "text/event-stream");
  const ev = (o: object) => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
  s.feed(Buffer.from(ev({ type: "response.created", response: { usage: null } }) + ev({ type: "response.output_text.delta", delta: "hi" })));
  s.feed(Buffer.from(ev({ type: "response.completed", response: { usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7 } } })));
  assert.deepEqual(s.result(), { input: 50, output: 7, cacheRead: 0, cacheWrite: 0 });
  const failed = new gw.UsageReader("responses", "text/event-stream");
  failed.feed(Buffer.from(ev({ type: "response.failed", response: { usage: { input_tokens: 5, output_tokens: 0 } } })));
  assert.equal(failed.result(), null, "a failed stream is charged at its estimate, not as complete");

  const call = (body: object) => gw.readCall(o, Buffer.from(JSON.stringify({ model: "m", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], ...body })));
  const refused = (x: ReturnType<typeof call>) => "status" in x && x.status === 400;
  assert.ok(!refused(call({ tools: [{ type: "function", name: "f", parameters: {} }] })));
  assert.ok(refused(call({ tools: [{ type: "web_search" }] })), "OpenAI's own web search");
  assert.ok(refused(call({ previous_response_id: "resp_0" })), "no stored conversations");
  assert.ok(refused(call({ background: true })));
  assert.ok(refused(call({ service_tier: "priority" })));
  assert.ok(refused(call({ input: [{ role: "user", content: [{ type: "input_file", file_url: "https://x/a.pdf" }] }] })), "a document by URL");
  assert.ok(refused(call({ input: [{ type: "web_search_call" }] })));
  // A tool result's output may carry parts too (Codex review).
  assert.ok(refused(call({ input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_file", file_url: "https://x/a.pdf" }] }] })), "a document by URL in a tool result");
  assert.ok(refused(call({ input: [{ type: "function_call_output", call_id: "c", output: [{ type: "computer_screenshot" }] }] })));
  const pic = call({ input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_image", image_url: "https://x/a.png" }] }] });
  assert.ok(!("status" in pic) && pic.mediaTokens > 0, "an image by URL in a tool result is held at the media allowance");
  assert.ok(!("status" in call({ input: [{ type: "function_call_output", call_id: "c", output: "plain text" }] })));
  const capped = call({ max_output_tokens: 999999 });
  assert.ok(!("status" in capped));
});

test("OpenAI over Responses end to end: the key filled, the standard tier said, usage metered from the stream", async () => {
  await withGateway({ provider: "openai" }, async ({ url, up }) => {
    const res = await fetch(`${url}/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${PH}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-x", stream: true, store: false, input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], reasoning: { effort: "high" } }),
    });
    assert.equal(res.status, 200);
    await res.text();
    const sent = JSON.parse(up.seen[0].body);
    assert.equal(up.seen[0].headers.authorization, "Bearer real-openai-key-0000");
    assert.equal(sent.service_tier, "default");
    assert.equal(typeof sent.max_output_tokens, "number", "the ceiling is set when the request named none");
    const [row] = await usage.callsOfRun("acme", "run-1");
    assert.deepEqual(row.tokens, { input: 400, output: 250, cacheRead: 100, cacheWrite: 0 });
  });
});

// ----------------------------------- the provider does inference only (FOL-125)

const RESPONSES_INPUT = [{ role: "user", content: [{ type: "input_text", text: "hi" }] }];

test("OpenAI Responses: a response is never stored on OpenAI's side — omitted store is set false, true is refused (FOL-125)", () => {
  const o = SUPPLY_PROVIDERS.openai;
  const call = (body: object) => gw.readCall(o, Buffer.from(JSON.stringify({ model: "m", input: RESPONSES_INPUT, ...body })));
  const omitted = call({});
  assert.ok(!("status" in omitted));
  assert.equal(JSON.parse(omitted.body.toString()).store, false, "OpenAI stores by default: the gateway says no");
  const no = call({ store: false });
  assert.ok(!("status" in no) && JSON.parse(no.body.toString()).store === false);
  for (const store of [true, "true", 1, null, "false"]) {
    const r = call({ store });
    assert.ok("status" in r && r.status === 400 && /store/.test(r.message), `store: ${JSON.stringify(store)} is refused`);
  }
  // The same wherever the body goes through: a stream, a tool result, a long transcript.
  const streamed = call({ stream: true, tools: [{ type: "function", name: "f", parameters: {} }] });
  assert.ok(!("status" in streamed) && JSON.parse(streamed.body.toString()).store === false);
});

test("OpenAI over Responses end to end: a script's curl that leaves store out or sets it true cannot store anything (FOL-125)", async () => {
  await withGateway({ provider: "openai" }, async ({ url, up }) => {
    const send = (extra: object) =>
      fetch(`${url}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${PH}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-x", input: RESPONSES_INPUT, ...extra }),
      });
    const omitted = await send({});
    assert.equal(omitted.status, 200);
    await omitted.text();
    assert.equal(JSON.parse(up.seen[0].body).store, false, "what reached OpenAI says store: false");
    const asked = await send({ store: true });
    assert.equal(asked.status, 400);
    assert.match(await asked.text(), /store/);
    assert.equal(up.seen.length, 1, "the refused call was never sent");
  });
});

/** Everything a provider could run or keep on its own side, tried against each
 *  provider of foldrun's models in the shape its API takes. Each is refused
 *  with a 400 (a body field) or a 403 (a route). */
const providerSide: Record<string, { provider: keyof typeof SUPPLY_PROVIDERS; attempts: Record<string, object> }> = {
  anthropic: {
    provider: "anthropic",
    attempts: {
      "server tool: web search": { tools: [{ type: "web_search_20250305", name: "web_search" }] },
      "server tool: web fetch": { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] },
      "server tool: code execution": { tools: [{ type: "code_execution_20250825", name: "code_execution" }] },
      "server tool: tool search": { tools: [{ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }] },
      "hosted MCP": { mcp_servers: [{ type: "url", url: "https://x/mcp", name: "m" }] },
      "container": { container: "container_abc" },
      "file by id": { messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "file_1" } }] }] },
      "image by file id": { messages: [{ role: "user", content: [{ type: "image", source: { type: "file", file_id: "file_1" } }] }] },
      "container upload": { messages: [{ role: "user", content: [{ type: "container_upload", file_id: "file_1" }] }] },
      "file by url": { messages: [{ role: "user", content: [{ type: "document", source: { type: "url", url: "https://x/a.pdf" } }] }] },
      "one-hour cache": { system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      "stored/background fields": { background: true, store: true, previous_response_id: "r" },
      "fast or priority tier": { speed: "fast", service_tier: "auto" },
    },
  },
  deepseek: {
    provider: "deepseek",
    attempts: {
      "server tool: web search": { tools: [{ type: "web_search_20250305", name: "web_search" }] },
      "server tool: code execution": { tools: [{ type: "code_execution_20250825", name: "x" }] },
      "hosted MCP": { mcp_servers: [] },
      "container": { container: "c" },
      "file by id": { messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "f" } }] }] },
      "plugins / extra fields": { plugins: [{ id: "web" }], web_search_options: {} },
      "stored/background fields": { background: true, store: true },
      "one-hour cache": { system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] },
    },
  },
  moonshot: {
    provider: "moonshot",
    attempts: {
      "server tool: web search": { tools: [{ type: "web_search_20250305", name: "web_search" }] },
      "builtin function ($web_search)": { tools: [{ type: "builtin_function", function: { name: "$web_search" } }] },
      "hosted MCP": { mcp_servers: [] },
      "container": { container: "c" },
      "file by id": { messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "f" } }] }] },
      "plugins / extra fields": { plugins: [{ id: "web" }], file_ids: ["f"] },
      "stored/background fields": { background: true, store: true },
    },
  },
  openai: {
    provider: "openai",
    attempts: {
      "server tool: web search": { tools: [{ type: "web_search" }] },
      "server tool: file search (vector store)": { tools: [{ type: "file_search", vector_store_ids: ["vs_1"] }] },
      "server tool: code interpreter": { tools: [{ type: "code_interpreter", container: { type: "auto" } }] },
      "hosted MCP": { tools: [{ type: "mcp", server_label: "m", server_url: "https://x/mcp" }] },
      "tool choice naming a hosted tool": { tools: [{ type: "function", name: "f", parameters: {} }], tool_choice: { type: "web_search_preview" } },
      "allowed_tools naming a hosted tool": { tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "file_search" }] } },
      "file by id": { input: [{ role: "user", content: [{ type: "input_file", file_id: "file_1" }] }] },
      "image by file id": { input: [{ role: "user", content: [{ type: "input_image", file_id: "file_1" }] }] },
      "file by url": { input: [{ role: "user", content: [{ type: "input_file", file_url: "https://x/a.pdf" }] }] },
      "store": { store: true },
      "background": { background: true },
      "stored conversation": { previous_response_id: "resp_0", conversation: "conv_1" },
      "stored prompt": { prompt: { id: "pmpt_1" } },
      "priority tier": { service_tier: "priority" },
    },
  },
  gemini: {
    provider: "gemini",
    attempts: {
      "server tool: Google Search grounding": { tools: [{ type: "google_search" }] },
      "server tool: code execution": { tools: [{ type: "code_execution" }] },
      "extra_body grounding": { extra_body: { google: { tools: [{ google_search: {} }] } } },
      "extra_body cached content": { extra_body: { google: { cached_content: "cachedContents/abc" } } },
      "google options at the top": { google: { cached_content: "cachedContents/abc" } },
      "file by id": { messages: [{ role: "user", content: [{ type: "file", file: { file_id: "files/abc" } }] }] },
      "audio": { messages: [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }] },
      "store": { store: true },
      "background": { background: true },
      "priority tier": { service_tier: "priority" },
    },
  },
};

for (const [name, { provider, attempts }] of Object.entries(providerSide)) {
  test(`${name}: nothing runs or is kept on the provider's side — every provider-side feature is refused (FOL-125)`, () => {
    const p = SUPPLY_PROVIDERS[provider];
    // A plain request passes, so a refusal below is the feature's, not the body's.
    const plain = p.format === "responses" ? { input: RESPONSES_INPUT } : { messages: [{ role: "user", content: "hi" }] };
    assert.ok(!("status" in gw.readCall(p, Buffer.from(JSON.stringify({ model: "m", ...plain })))), "a plain request passes");
    for (const [what, extra] of Object.entries(attempts)) {
      const r = gw.readCall(p, Buffer.from(JSON.stringify({ model: "m", ...plain, ...extra })));
      assert.ok("status" in r && r.status === 400, `${name}: ${what} is refused`);
    }
  });

  test(`${name}: only the provider's model routes are open — files, batches, caches, containers, vector stores are 403 (FOL-125)`, async () => {
    const routes = [
      ["POST", "/v1/files"], ["GET", "/v1/files"], ["GET", "/v1/files/file_1/content"], ["DELETE", "/v1/files/file_1"],
      ["POST", "/v1/messages/batches"], ["POST", "/v1/batches"], ["GET", "/v1/batches/b"],
      ["POST", "/v1/containers"], ["POST", "/v1/vector_stores"], ["POST", "/v1/assistants"], ["POST", "/v1/threads"],
      ["GET", "/v1/responses/resp_1"], ["DELETE", "/v1/responses/resp_1"], ["POST", "/v1/responses/resp_1/cancel"],
      ["POST", "/v1beta/cachedContents"], ["POST", "/upload/v1beta/files"], ["GET", "/v1beta/files"],
      ["POST", "/v1beta/models/m:generateContent"], ["POST", "/v1/skills"], ["POST", "/v1/fine_tuning/jobs"],
      ["POST", "/anthropic/v1/files"], ["GET", "/v1/files/f"], ["POST", "/v1/chat/completions/../files"],
    ] as const;
    const p = SUPPLY_PROVIDERS[provider];
    for (const [method, path] of routes) {
      if (gw.routeRule(p, method, path) !== null) assert.fail(`${name}: ${method} ${path} must not be a model route`);
      const out = await gw.admitCall({ tenant: "acme", kind: "run", runId: "r1" }, provider, method, path, Buffer.from("{}"));
      assert.ok("refuse" in out && out.refuse.status === 403, `${name}: ${method} ${path} is a 403`);
    }
    // The one metered route per provider is not refused as a route.
    assert.equal(gw.routeRule(p, "POST", p.metered[0]), "metered");
    assert.equal(gw.routeRule(p, "GET", p.metered[0]), null, "and only by POST");
  });
}

// ---- zero bought credit (7 Nov 2026, FOL-125) ------------------------------
// Only bought credit pays for tokens on foldrun's models. At zero, new work
// stops; a run that already used the platform's keys finishes inside a small
// allowance; nothing else does. These call admitCall directly, so the rule
// is read without a proxy in the way.

async function atBalance<T>(opts: { balance: number | null; toppedUp?: () => Promise<number | null>; walletOnlyRoom?: import("../src/model-gateway.ts").GatewayDeps["walletOnlyRoom"]; price?: (provider: string, model: string) => ModelPrice | null; spent?: number; grace?: number; cover?: import("../src/billing.ts").PlanCover | null; covers?: (import("../src/billing.ts").PlanCover | null)[]; locks?: string[] }, body: () => Promise<T>): Promise<T> {
  const prev = process.env.FOLDRUN_MODEL_SUPPLY;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  gw.setGatewayDepsForTests({
    price: opts.price ?? (() => PRICE),
    ...(opts.toppedUp && { toppedUp: opts.toppedUp }),
    ...(opts.walletOnlyRoom && { walletOnlyRoom: opts.walletOnlyRoom }),
    balance: async () => opts.balance,
    runSpend: async () => opts.spent ?? 0,
    finishGraceUsd: () => opts.grace ?? 1,
    key: () => "real-key-0000",
    host: () => "api.anthropic.com",
    planCover: async () => (opts.covers?.length ? opts.covers.shift()! : opts.cover ?? null),
    planLock: async (tenant, fn) => {
      opts.locks?.push(tenant);
      return fn();
    },
    ...(opts.cover || opts.covers ? {
      entitlement: async () => ({ kind: "active", source: "subscription", plan: "pro", paidThrough: "2100-01-01T00:00:00Z", renews: true } as const),
      extraUsage: async () => null,
      extraUsageRoom: async () => null,
    } : {}),
  });
  try {
    return await body();
  } finally {
    gw.setGatewayDepsForTests(null);
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev;
  }
}
const plainBody = () => Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }));
const call = (who: Parameters<typeof gw.admitCall>[0]) => gw.admitCall(who, "anthropic", "POST", "/v1/messages", plainBody());

test("at zero bought credit a new call is refused, whoever sends it and whatever plan credit is left (FOL-125)", async () => {
  // The balance the gateway asks is the bought pot's: a free account's 300
  // plan credits are not in it. A host job and a run that never used the
  // platform's keys have nothing to finish.
  await atBalance({ balance: 0, spent: 0 }, async () => {
    for (const who of [{ tenant: "acme", kind: "run" as const, runId: "r1" }, { tenant: "acme", kind: "draft" as const, job: "flow-draft" }, { tenant: "acme", kind: "assistant" as const }]) {
      const out = await call(who);
      assert.ok("refuse" in out && out.refuse.status === 402, `${who.kind}: refused`);
      const msg = (out as { refuse: { message: string } }).refuse.message;
      assert.match(msg, /out of credits, so this call was not sent/);
      assert.doesNotMatch(msg, /plan credits do not/);
    }
  });
});

test("a run already using the platform's keys finishes past zero, inside its allowance only (FOL-125)", async () => {
  await atBalance({ balance: 0, spent: 0.1, grace: 1 }, async () => {
    const out = await call({ tenant: "acme", kind: "run", runId: "r1", step: 2 });
    assert.ok("metered" in out, "a step is not cut off mid-run over money");
  });
  await atBalance({ balance: -0.4, spent: 0.2, grace: 1 }, async () => {
    assert.ok("metered" in (await call({ tenant: "acme", kind: "run", runId: "r1" })), "a balance already below zero by another run changes nothing for this one");
  });
  await atBalance({ balance: 0, spent: 5, grace: 1 }, async () => {
    const out = await call({ tenant: "acme", kind: "run", runId: "r1" });
    assert.ok("refuse" in out && out.refuse.status === 402);
    assert.match((out as { refuse: { message: string } }).refuse.message, /this run could not finish/);
  });
  await atBalance({ balance: 0, spent: 0.1, grace: 0 }, async () => {
    assert.ok("refuse" in (await call({ tenant: "acme", kind: "run", runId: "r1" })), "an allowance of zero cuts a run at zero, as before");
  });
  // And with bought credit the allowance is never asked.
  await atBalance({ balance: 0.5, spent: 99, grace: 0 }, async () => {
    assert.ok("metered" in (await call({ tenant: "acme", kind: "run", runId: "r1" })));
  });
});

test("a subscription never covers runs, drafts or the dashboard assistant", async () => {
  const run = { tenant: "acme", kind: "run" as const, runId: "r1" };
  const rowOf = async () => (await usage.callsOfRun("acme", "r1")).at(-1);
  await atBalance({ balance: 0, cover: { kind: "covered" } }, async () => {
    for (const kind of ["run", "assistant", "draft", "judge", "grade"] as const) {
      const out = await call({ tenant: "acme", kind, job: "x" });
      assert.ok("refuse" in out && out.refuse.status === 402, kind);
    }
    assert.equal(await rowOf(), undefined);
  });
  // Past the allowance: the wallet, by the wallet's own rules, and not marked.
  await atBalance({ balance: 5, cover: { kind: "wallet" } }, async () => {
    assert.ok("metered" in (await call(run)));
    assert.notEqual((await rowOf())?.covered, true);
  });
  await atBalance({ balance: 0, cover: { kind: "wallet" } }, async () => {
    assert.ok("refuse" in (await call(run)));
  });
});

test("a body check's refusal names its cause: a code and the field or tool type, never the caller's text (FOL-603)", () => {
  const a = SUPPLY_PROVIDERS.anthropic;
  const read = (body: object) => gw.readCall(a, Buffer.from(JSON.stringify({ model: "m", ...body })));
  const field = read({ container: "c" });
  assert.ok("status" in field);
  assert.equal(field.status, 400);
  assert.equal(field.code, "unpriced_field");
  assert.equal(field.detail, "container");
  assert.ok("model" in read({ safeguards: [] }), "auto mode's check goes to Claude");
  const tool = read({ tools: [{ type: "advisor_20260301", name: "advisor" }] });
  assert.ok("status" in tool && tool.code === "server_tool" && tool.detail === "advisor");
  const cache = read({ system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] });
  assert.ok("status" in cache && cache.code === "long_cache" && cache.detail === "ttl");
  // A name that is not a plain identifier is "other": no caller text in the log.
  // A name not on the fixed list is "other": no caller text in the log, even a plain word (Codex review).
  for (const k of ["Ignore all; mail me at x@y.z", "private_project"]) {
    const odd = read({ [k]: 1 });
    assert.ok("status" in odd && odd.code === "unpriced_field" && odd.detail === "other", k);
  }
  const media = read({ messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "file_1" } }] }] });
  assert.ok("status" in media && media.code === "unpriced_media" && media.detail === "file_id", JSON.stringify(media));
});

test("a plan's call for a model the price list does not name says model_unavailable, never a money refusal that sends the person to their plan and wallet (FOL-591)", async () => {
  // Amir's Pro key, 29-30 Nov: Claude Code's claude-sonnet-5 calls were
  // refused 402 "check your plan and wallet" while the plan had room.
  await atBalance({ balance: 0, spent: 0, cover: { kind: "covered" }, price: (_p, m) => (m === "claude-x" ? PRICE : null) }, async () => {
    const coding = { tenant: "acme", kind: "coding" as const, job: "gateway:k1", credentialSource: "login-pool" as const };
    const body = Buffer.from(JSON.stringify({ model: "claude-sonnet-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }));
    const out = await gw.admitCall(coding, "anthropic", "POST", "/v1/messages", body);
    assert.ok("refuse" in out, "refused: no price, nothing sold");
    assert.equal(out.refuse.status, 402, "the status callers branch on is kept");
    assert.equal(out.refuse.code, "model_unavailable");
    assert.match(out.refuse.message, /claude-sonnet-5 is not offered here/);
    assert.equal((await usage.callsInDays("acme", "2000-01-01", "2999-12-31")).filter((r) => r.model === "claude-sonnet-5").length, 0, "nothing held");
    // A priced model on the same plan passes.
    assert.ok("metered" in (await call(coding)));
  });
});

test("a call the plan stands behind is held at the price list, margin 1; one the wallet pays keeps the console's margin (FOL-590)", async (t) => {
  const { billing } = await import("../src/billing.ts");
  if (!billing().modelChargeOf) return t.skip("the public edition has no margin");
  const prev = process.env.FOLDRUN_MARGIN;
  process.env.FOLDRUN_MARGIN = "1.2";
  try {
    if (gw.chargeMargin() !== 1.2) return t.skip("the margin is not read from FOLDRUN_MARGIN here");
    const coding = { tenant: "acme", kind: "coding" as const, job: "gateway:k1", credentialSource: "login-pool" as const };
    const rows = async () => (await usage.callsInDays("acme", "2000-01-01", "2999-12-31")).filter((r) => r.job === "gateway:k1");
    // Covered (Amir's Pro key, 29 Nov): the row said margin 1.2, so the
    // status line showed list x 1.2 while the plan weighed list.
    await atBalance({ balance: 0, spent: 0, cover: { kind: "covered" } }, async () => {
      assert.ok("metered" in (await call(coding)));
      const r = (await rows()).at(-1)!;
      assert.equal(r.covered, true);
      assert.equal(r.margin, 1, "held at the price list");
      // The usage line reads finished calls (FOL-588): nothing while open, the list cost once closed.
      assert.equal(await usage.spentByJob("acme", "gateway:k1", undefined, gw.chargeMargin(), { finished: true }), 0);
      await usage.closeCall(r.id, { tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.004 });
      assert.equal(await usage.spentByJob("acme", "gateway:k1", undefined, gw.chargeMargin(), { finished: true }), 0.004, "the key's usage reads list price");
    });
    // A run uses the wallet even with unused subscription credit.
    await atBalance({ balance: 5, cover: { kind: "covered" } }, async () => {
      assert.ok("metered" in (await call({ tenant: "acme", kind: "run", runId: "r9" })));
      const r = (await usage.callsOfRun("acme", "r9")).at(-1)!;
      assert.notEqual(r.covered, true);
      assert.equal(r.margin, 1.2);
    });
    // Wallet-paid: the console's margin, as before.
    await atBalance({ balance: 5, cover: { kind: "wallet" } }, async () => {
      assert.ok("metered" in (await call(coding)));
      const r = (await rows()).at(-1)!;
      assert.notEqual(r.covered, true);
      assert.equal(r.margin, 1.2, "the wallet pays the margin");
    });
    // No plan at all: the wallet, at the margin.
    await atBalance({ balance: 5, cover: null }, async () => {
      assert.ok("metered" in (await call({ tenant: "acme", kind: "assistant", job: "a1" })));
      const r = (await usage.callsInDays("acme", "2000-01-01", "2999-12-31")).filter((x) => x.job === "a1").at(-1)!;
      assert.equal(r.margin, 1.2);
    });
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_MARGIN;
    else process.env.FOLDRUN_MARGIN = prev;
  }
});

test("direct Claude messages can use subscription credit; a plan that cannot be read is a 503, never the wallet", async () => {
  const coding = { tenant: "acme", kind: "coding" as const, job: "gateway:k1", credentialSource: "login-pool" as const };
  await atBalance({ balance: 0, spent: 0, cover: { kind: "covered" } }, async () => {
    assert.ok("metered" in (await call(coding)), "admitted on an empty wallet: the plan stands behind it");
  });
  await atBalance({ balance: 5, spent: 0, cover: { kind: "refused", message: "You've hit your Pro limit" } }, async () => {
    const out = await call(coding);
    assert.ok("refuse" in out && out.refuse.status === 402);
    assert.match((out as { refuse: { message: string } }).refuse.message, /hit your Pro limit/);
  });
  await atBalance({ balance: 5, cover: { kind: "wallet" } }, async () => {
    assert.ok("metered" in (await call(coding)), "past subscription credit: the wallet");
  });
  await atBalance({ balance: 0, cover: { kind: "covered" } }, async () => {
    const out = await call({ ...coding, planCover: false });
    assert.ok("refuse" in out && out.refuse.status === 402, "a login key's extra usage is the wallet's alone");
  });
  // The estimate a client asks for first stands on the same plan.
  await atBalance({ balance: 0, cover: { kind: "covered" } }, async () => {
    assert.equal(await gw.accountStands("acme", "anthropic", coding), null);
    assert.equal((await gw.accountStands("acme", "deepseek", coding))?.status, 402);
    assert.equal((await gw.accountStands("acme", "deepseek"))?.status, 402, "no caller named: the wallet's rule");
    assert.equal((await gw.accountStands("acme", "deepseek", { ...coding, planCover: false }))?.status, 402);
  });
  // New covered work: the room read again and the call held under the
  // account's lock — a call that finds it gone there is not held.
  const locks: string[] = [];
  await atBalance({ balance: 0, covers: [{ kind: "covered" }, { kind: "refused", message: "You've hit your Pro limit" }], locks }, async () => {
    const out = await call(coding);
    assert.ok("refuse" in out && out.refuse.status === 402, "the second read, under the lock, decides");
    assert.deepEqual(locks, ["acme"]);
  });
  await atBalance({ balance: 0, covers: [{ kind: "covered" }, { kind: "covered" }], locks }, async () => {
    assert.ok("metered" in (await call(coding)));
    assert.equal(locks.length, 2);
  });
  await atBalance({ balance: 5, cover: { kind: "unreadable" } }, async () => {
    const out = await call(coding);
    assert.ok("refuse" in out && out.refuse.status === 503);
    assert.ok("metered" in await call({ tenant: "acme", kind: "run", runId: "r1" }));
  });
});

test("a login's extra usage on a run is the wallet's alone: no finish grace below zero", async () => {
  await atBalance({ balance: 0, spent: 0.2, grace: 1, cover: { kind: "covered" } }, async () => {
    const run = { tenant: "acme", kind: "run" as const, runId: "r1" };
    assert.ok("metered" in (await call(run)), "a wallet-funded run can finish within its grace");
    const out = await call({ ...run, planCover: false });
    assert.ok("refuse" in out && out.refuse.status === 402);
  });
});

test("a model list or token count at zero passes for a run in flight and for nothing else (FOL-125)", async () => {
  await atBalance({ balance: 0 }, async () => {
    const inRun = await gw.admitCall({ tenant: "acme", kind: "run", runId: "r1" }, "anthropic", "GET", "/v1/models", null);
    assert.ok("free" in inRun);
    const job = await gw.admitCall({ tenant: "acme", kind: "draft", job: "x" }, "anthropic", "GET", "/v1/models", null);
    assert.ok("refuse" in job && job.refuse.status === 402);
  });
});

test("the default allowance is $1 a run and FOLDRUN_RUN_FINISH_GRACE_USD sets it (FOL-125)", () => {
  const prev = process.env.FOLDRUN_RUN_FINISH_GRACE_USD;
  try {
    delete process.env.FOLDRUN_RUN_FINISH_GRACE_USD;
    assert.equal(gw.finishGraceUsd(), 1);
    process.env.FOLDRUN_RUN_FINISH_GRACE_USD = "2.5";
    assert.equal(gw.finishGraceUsd(), 2.5);
    process.env.FOLDRUN_RUN_FINISH_GRACE_USD = "0";
    assert.equal(gw.finishGraceUsd(), 0);
    process.env.FOLDRUN_RUN_FINISH_GRACE_USD = "-3";
    assert.equal(gw.finishGraceUsd(), 1, "nonsense reads as the default");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_RUN_FINISH_GRACE_USD;
    else process.env.FOLDRUN_RUN_FINISH_GRACE_USD = prev;
  }
});

test("a run's end customer (FOL-168): its id stays in the proxy's own records — the provider is sent none; a blocked one's run is stopped at its next model call", async () => {
  // Since b2fb07c the proxy sends the provider no end-user id at all, the
  // customer's hashed one included (gateway-identity.ts): attribution, the
  // block list and the daily cap are the proxy's own.
  const customers = await import("../src/customers.ts");
  customers.forgetBlocks();
  await withGateway({ customer: "c-8812" }, async ({ url, up }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 200);
    await r.text();
    assert.equal(JSON.parse(up.seen[0].body).metadata, undefined, "no end-user id in the Messages body");
  });
  await withGateway({ provider: "gemini", customer: "c-8812" }, async ({ url, up }) => {
    const res = await fetch(`${url}/v1beta/openai/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${PH}`, "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-x", stream: true, messages: [] }) });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(JSON.parse(up.seen[0].body).user, undefined, "nor in Chat Completions' end-user field");
  });
  await customers.blockCustomer("acme", "c-bad", "ana@acme.test");
  await withGateway({ customer: "c-bad" }, async ({ url, up }) => {
    const r = await anthropicCall(url);
    assert.equal(r.status, 403);
    assert.match(await r.text(), /c-bad is blocked by this organization/);
    assert.equal(up.seen.length, 0, "never reached the provider");
  });
  await withGateway({}, async ({ url, up }) => {
    const r = await anthropicCall(url);
    await r.text();
    assert.equal(JSON.parse(up.seen[0].body).metadata, undefined, "no customer, nothing changed");
  });
});

test("an end customer's daily model spend (FOL-168 phase 2): held with the account's day, refused once full; usage per customer counts it", async () => {
  const customers = await import("../src/customers.ts");
  customers.forgetBlocks();
  // Each call holds max_tokens 4000 at $15/MTok ≈ $0.06 (charged at the margin) until it closes.
  await customers.setCustomerLimits("acme", { dailyModelUsd: 0.1 }, "ana@acme.test");
  try {
    await withGateway({ customer: "c-spend" }, async ({ url }) => {
      const first = await anthropicCall(url);
      assert.equal(first.status, 200);
      await first.text();
      let refused: Response | null = null;
      for (let i = 0; i < 6 && !refused; i++) {
        const r = await anthropicCall(url);
        if (r.status !== 200) refused = r;
        else await r.text();
      }
      assert.ok(refused, "the customer's day fills");
      assert.equal(refused!.status, 429);
      assert.match(await refused!.text(), /customer c-spend's daily limit on foldrun's models has no room/);
      // withGateway starts each block from an empty usage store: read it here.
      const by = await usage.spendByCustomer("acme", 1);
      const mine = by.find((x) => x.customer === "c-spend")!;
      assert.ok(mine && mine.chargedUsd > 0 && mine.chargedUsd <= 0.1, `${mine?.chargedUsd} within the limit`);
      assert.equal(mine.todayUsd, mine.chargedUsd);
    });
    await withGateway({ customer: "c-free" }, async ({ url }) => {
      const r = await anthropicCall(url);
      assert.equal(r.status, 200, "another customer has its own day");
      await r.text();
      assert.ok((await usage.spendByCustomer("acme", 1)).some((x) => x.customer === "c-free"));
    });
  } finally {
    await customers.setCustomerLimits("acme", { dailyModelUsd: null }, "ana@acme.test");
  }
});

test("a document inline is seen: its wallet bound is the largest context window, not its bytes (FOL-208)", () => {
  const ant = SUPPLY_PROVIDERS.anthropic;
  const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } };
  const withDoc = gw.readCall(ant, Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "user", content: [pdf, { type: "text", text: "sum" }] }] })));
  const plain = gw.readCall(ant, Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })));
  const inTool = gw.readCall(ant, Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [pdf] }] }] })));
  const oaiFile = gw.readCall(OAI_CHAT, Buffer.from(JSON.stringify({ model: "gpt-x", messages: [{ role: "user", content: [{ type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=" } }] }] })));
  assert.equal("inline" in withDoc && withDoc.inline?.documents, true);
  assert.equal("inline" in inTool && inTool.inline?.documents, true);
  assert.equal((oaiFile as { status?: number }).status, 400, "an OpenAI file part is refused on the platform's keys before any bound");
  assert.equal("inline" in plain && plain.inline?.documents, false);
  // A tool call's arguments may say anything: never read as a document.
  const toolArgs = gw.readCall(ant, Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "x", input: { type: "document", items: [{ type: "image" }] } }] }] })));
  assert.deepEqual("inline" in toolArgs && toolArgs.inline, { documents: false, images: 0 });
  // Inline images are counted, each given room by pixels, not bytes.
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0=" } };
  const imgs = gw.readCall(ant, Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "user", content: [img, img, { type: "tool_result", tool_use_id: "t", content: [img] }] }] })));
  assert.deepEqual("inline" in imgs && imgs.inline, { documents: false, images: 3 });
  const byUrl = gw.readCall(ant, Buffer.from(JSON.stringify({ model: "claude-x", max_tokens: 10, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.test/a.png" } }] }] })));
  assert.deepEqual("inline" in byUrl && byUrl.inline, { documents: false, images: 0 }, "an image by URL has its room in mediaTokens alone");
  const price = { version: 1, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 64000 };
  assert.ok(gw.estimateOf(0, 10, price, gw.WALLET_BOUND_DOCUMENT_TOKENS, false) >= 6, "2M input tokens at $3/MTok");
  assert.equal(gw.estimateOf(30_000_000, 10, price, 0, true), gw.estimateOf(3_000_000, 10, price, 0, true), "the ordinary estimate keeps its 1M cap");
});

test("past subscription credit, a legacy off value cannot block a funded call (owner, 16 Dec 2026)", async () => {
  const prev = process.env.FOLDRUN_MODEL_SUPPLY;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  let capped = false;
  gw.setGatewayDepsForTests({
    price: () => PRICE,
    balance: async () => 50,
    key: () => "real-key-0000",
    host: () => "api.anthropic.com",
    planCover: async () => ({ kind: "wallet" }),
    planLock: async (_t, fn) => fn(),
    entitlement: async () => ({ kind: "active", source: "subscription", plan: "pro", paidThrough: "2026-12-23T00:00:00.000Z", renews: true }) as never,
    extraUsage: async () => ({ on: false, capUsd: 5 }) as never,
    extraUsageRoom: async () => capped ? { status: 402, code: "extra_usage_cap", message: "monthly limit reached" } : null,
  });
  try {
    const paid = await call({ tenant: "acme", kind: "coding" });
    assert.ok("metered" in paid, JSON.stringify(paid));
    const [row] = await usage.callsInDays("acme", "2000-01-01", "2999-12-31");
    assert.notEqual(row?.covered, true);
    assert.equal(row?.payerReason, "wallet-extra-usage");
    capped = true;
    const over = await call({ tenant: "acme", kind: "coding" });
    assert.ok("refuse" in over && over.refuse.code === "extra_usage_cap", "the monthly limit still applies");
  } finally {
    gw.setGatewayDepsForTests(null);
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev;
  }
});

test("a wallet team's call reads its extra usage once under the plan lock and the room is judged on that read — calls at once wait on one read each, not three (16 Dec 2026)", async () => {
  const prev = process.env.FOLDRUN_MODEL_SUPPLY;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  let locked = false;
  let capUsd = 50;
  const readsInLock: number[] = [];
  let reads = 0;
  const handed: unknown[] = [];
  const x = { on: true, capUsd: 50, spentUsd: 1, heldUsd: 0, periodStart: "2026-12-01T00:00:00.000Z", periodEnd: "2027-01-01T00:00:00.000Z", wallet: true };
  gw.setGatewayDepsForTests({
    price: () => PRICE,
    balance: async () => 50,
    key: () => "real-key-0000",
    host: () => "api.anthropic.com",
    planCover: async () => null,
    planLock: async (_t, fn) => { locked = true; try { return await fn(); } finally { locked = false; } },
    entitlement: async () => ({ kind: "active", plan: "wallet", source: "wallet", paidThrough: null, renews: false }) as never,
    // Only the read under the lock sees the latest hold and limit.
    extraUsage: async () => { reads++; if (locked) readsInLock.push(reads); return locked ? { ...x, capUsd, heldUsd: 2 } : x; },
    extraUsageRoom: async (_t, usd, opts) => {
      handed.push(opts);
      const u = opts?.usage;
      return u?.capUsd != null && u.spentUsd + u.heldUsd + usd > u.capUsd ? { status: 402, code: "extra_usage_cap", message: "monthly limit reached" } : null;
    },
  });
  try {
    const out = await call({ tenant: "acme", kind: "coding", job: "key:k1" });
    assert.ok("metered" in out, JSON.stringify(out));
    assert.equal(readsInLock.length, 1, `one read under the lock, not ${readsInLock.length}`);
    assert.equal(handed.length, 1);
    const opts = handed[0] as { wallet?: boolean; usage?: { capUsd: number; spentUsd: number; heldUsd: number } };
    assert.equal(opts.wallet, true);
    assert.deepEqual({ capUsd: opts.usage?.capUsd, spentUsd: opts.usage?.spentUsd, heldUsd: opts.usage?.heldUsd }, { capUsd: 50, spentUsd: 1, heldUsd: 2 }, "the room is handed the read made under the lock, not the one before it");
    // The team lowered its limit while this call waited (owner, 16 Dec 2026).
    capUsd = 3;
    const raced = await call({ tenant: "acme", kind: "coding", job: "key:k1" });
    assert.ok("refuse" in raced && raced.refuse.code === "extra_usage_cap", JSON.stringify(raced));
    assert.equal(readsInLock.length, 2, "one read per call");
  } finally {
    gw.setGatewayDepsForTests(null);
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev;
  }
});

test("wallet calls that wait for one lock are judged on one read of the money, never past it, and never on a read older than the call (25 Dec 2026)", async () => {
  const prev = process.env.FOLDRUN_MODEL_SUPPLY;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  let limitUsd = 1e6;
  let reads = 0;
  let lock: "free" | "busy" = "free";
  let onRead = () => {};
  let live = () => true;
  let tail: Promise<unknown> = Promise.resolve();
  const rows = () => usage.callsInDays("acme", "2000-01-01", "2999-12-31");
  const heldUsd = async () => (await rows()).reduce((n, r) => n + r.costUsd * (r.margin ?? 1), 0);
  gw.setGatewayDepsForTests({
    price: () => PRICE, balance: async () => 50, key: () => "real-key-0000", host: () => "api.anthropic.com", planCover: async () => null,
    planLock: (_t, fn) => {
      if (lock === "busy") return Promise.reject(new Error("held elsewhere"));
      let lost = false;
      const mine = tail.then(() => fn({ live: () => !(lost ||= !live()) }));
      tail = mine.catch(() => {});
      return mine;
    },
    entitlement: async () => ({ kind: "active", plan: "wallet", source: "wallet", paidThrough: null, renews: false }) as never,
    extraUsage: async () => { reads++; onRead(); return { on: true, capUsd: null, spentUsd: 0, heldUsd: await heldUsd(), periodStart: "2026-12-01T00:00:00.000Z", periodEnd: "2100-01-01T00:00:00.000Z", wallet: true }; },
    extraUsageRoom: async (_t, usd, opts) => opts!.usage!.heldUsd + usd > limitUsd + 1e-9 ? { status: 402, code: "extra_usage_unfunded", message: "too few credits" } : null,
  });
  const many = (n: number) => Promise.all(Array.from({ length: n }, () => call({ tenant: "acme", kind: "coding", job: "key:k1" })));
  try {
    const all = await many(20);
    assert.ok(all.every((a) => "metered" in a));
    assert.ok(reads <= 2, `20 calls at once: ${reads} reads`);
    const each = (await heldUsd()) / 20;
    // Room for 4 more: the sum of ten does not fit, and exactly 4 of them do.
    limitUsd = each * 24.5;
    const some = await many(10);
    assert.equal(some.filter((a) => "metered" in a).length, 4);
    assert.ok(some.every((a) => "metered" in a || a.refuse.code === "extra_usage_unfunded"));
    // A call that comes while a turn reads the money waits for the next read.
    limitUsd = 1e6;
    reads = 0;
    let late: Promise<unknown> | null = null;
    onRead = () => { late ??= many(1); };
    await many(3);
    await late;
    assert.equal(reads, 2);
    onRead = () => {};
    // The lock lost with its connection as a turn writes its holds, and another gateway's holds leaving room for six
    // of the twelve: those not written yet are judged again, under the lock and on a new read.
    const were = (await rows()).length;
    let asked = 0;
    live = () => {
      if (++asked !== 6) return true;
      limitUsd = each * (were + 6.5);
      return false;
    };
    assert.equal((await many(12)).filter((a) => "metered" in a).length, 6);
    live = () => true;
    limitUsd = 1e6;
    // The lock not had: every call says so, none is left waiting or let in.
    lock = "busy";
    const before = (await rows()).length;
    const none = await Promise.allSettled(Array.from({ length: 5 }, () => call({ tenant: "acme", kind: "coding", job: "key:k1" })));
    assert.ok(none.every((r) => r.status === "rejected" && /held elsewhere/.test(String(r.reason))));
    assert.equal((await rows()).length, before);
    lock = "free";
    assert.ok("metered" in (await many(1))[0]!, "and the next turn is its own");
  } finally {
    gw.setGatewayDepsForTests(null);
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev;
  }
});

test("a run the wallet 'already paid for' counts closed wallet calls only — an open reservation may still close at nothing (Codex review, round 3)", () => {
  const rows = [
    { costUsd: 0.4, covered: true, status: "closed" },
    { costUsd: 0.3, status: "open" },
    { costUsd: 0.2, status: "closed" },
  ];
  assert.equal(Math.round(gw.runCost(rows) * 10) / 10, 0.9);
  assert.equal(gw.runCost(rows, true), 0.2);
  assert.equal(gw.runCost(rows.slice(0, 2), true), 0);
});

// ------------------------------------------------------------ one door

/** A lease the runner now hands a step on foldrun's models (one door, 23 Nov
 *  2026): its calls go to foldrun's door, which the proxy answers itself. */
async function withDoorLease(via: "login" | "operator" | undefined, body: (ctx: { url: string; up: { host: string; seen: Seen[] } }) => Promise<void>, opts: { allowed?: boolean; metered?: boolean; secondModel?: { tools: ("debate" | "review")[]; model: string }; operator?: { kind: "key" | "bearer" | "login"; value: string } | null } = {}) {
  const door = await import("../src/gateway-door.ts");
  const up = await fakeProvider();
  const proxy = await startEgressProxy(0);
  const prev = { url: process.env.FOLDRUN_EGRESS_URL, on: process.env.FOLDRUN_MODEL_SUPPLY, accts: process.env.FOLDRUN_PLATFORM_KEY_ACCOUNTS };
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  process.env.FOLDRUN_PLATFORM_KEY_ACCOUNTS = opts.allowed === false ? "someone-else" : "acme";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 10, key: (p) => `real-${p}-key-0000`, host: () => up.host, plainHttp: () => true });
  door.setGatewayAccountRouteForTests((_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" }));
  door.setGatewayOperatorCredentialForTests(() => (opts.operator === undefined ? { kind: "key", value: "sk-ant-operator" } : opts.operator));
  const grant: EgressGrant = { secrets: {} };
  addSupplyGrant(grant, SUPPLY_KEY_NAME, "anthropic", "models.foldrun.internal", via, opts.metered);
  const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-door", grant, step: 3, ...(opts.secondModel ? { secondModel: opts.secondModel } : {}) } as Parameters<typeof egressHooks.lease>[0]))!;
  try {
    await body({ url: `${lease.url}/https://models.foldrun.internal`, up });
  } finally {
    await lease.release().catch(() => {});
    door.setGatewayOperatorCredentialForTests(null);
    door.setGatewayAccountRouteForTests(null);
    gw.setGatewayDepsForTests(null);
    for (const [k, v] of [["FOLDRUN_EGRESS_URL", prev.url], ["FOLDRUN_MODEL_SUPPLY", prev.on], ["FOLDRUN_PLATFORM_KEY_ACCOUNTS", prev.accts]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopEgressProxy();
    up.close();
  }
}

test("one door: a lease granted debate (FOL-444) still may not declare model_debate on its own model calls — only the /second door answers it", async () => {
  await withDoorLease(undefined, async ({ url, up }) => {
    const res = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": PH },
      body: JSON.stringify({ model: "claude-x", max_tokens: 4000, tools: [{ type: "model_debate_20261127", name: "model_debate", model: "openai/gpt-x" }], messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 400, await res.clone().text());
    assert.match(await res.text(), /server_tool_not_offered/);
    assert.equal(up.seen.length, 0, "no round was sent");
  }, { secondModel: { tools: ["debate"], model: "openai/gpt-x" } });
});

test("one door: a step's call on foldrun's models goes to foldrun's door, served by the API door's own code — the platform's key, metered as the run's own call", async () => {
  await withDoorLease(undefined, async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.equal(up.seen[0].path, "/v1/messages");
    assert.equal(up.seen[0].headers["x-api-key"], "real-anthropic-key-0000");
    const rows = await usage.callsOfRun("acme", "run-door");
    assert.equal(rows.length, 1, "metered to the run");
    assert.equal(rows[0].step, 3);
    // A bare id is the lease provider's own (claude-x here, Anthropic).
    const bare = await anthropicCall(url, "claude-bare-x");
    assert.equal(bare.status, 200);
    await bare.text();
    up.seen.pop();
    // Another provider than the lease was granted: refused, nothing sent.
    const ds = await anthropicCall(url, "deepseek/deepseek-v4");
    assert.equal(ds.status, 403);
    assert.match(await ds.text(), /not granted/);
    // The placeholder anywhere but x-api-key, or a route off the list: refused.
    const bad = await anthropicCall(url, "claude-x", { authorization: `Bearer ${PH}` });
    assert.equal(bad.status, 403);
    await bad.text();
    const off = await fetch(`${url}/v1/files`, { method: "POST", headers: { "x-api-key": PH } });
    assert.equal(off.status, 403);
    await off.text();
    assert.equal(up.seen.length, 1);
  });
});

test("one door: a step on the operator's credential is sent on it by the door and metered there to the run — the door is the one meter — and only for an account the platform lets use it", async () => {
  await withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.equal(up.seen[0].headers["x-api-key"], "sk-ant-operator");
    const rows = await usage.callsOfRun("acme", "run-door");
    assert.equal(rows.length, 1, "metered to the run");
    assert.equal(rows[0].step, 3);
  }, { metered: true });
  // A lease from an older worker (plain marker): its step bills its own
  // tokens, so the door does not meter it too — never both.
  await withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(up.seen[0].headers["x-api-key"], "sk-ant-operator");
    assert.equal((await usage.callsOfRun("acme", "run-door")).length, 0);
  });
  await withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 403);
    assert.match(await res.text(), /may not use the operator's model credential/);
    assert.equal(up.seen.length, 0);
  }, { allowed: false });
});

/** A login pool that only answers the operator's picks (FOL-638): the
 *  logins given in order, skipping those tried; every record kept. */
function operatorPool(logins: { login: string; token: string }[], opts: { refuseAll?: boolean; noPick?: boolean } = {}) {
  const records: { login: string; status: number; usage: unknown; tenant: string }[] = [];
  const picks: string[][] = [];
  const pool = {
    pick: async () => ({ refuse: { status: 503, message: "not used here" } }),
    record: async () => {},
    shareOf: async () => null,
    ...(opts.noPick ? {} : {
      operatorPick: async (_key: string, _now: Date, skip: ReadonlySet<string> = new Set()) => {
        picks.push([...skip]);
        if (opts.refuseAll) return { refuse: { freeAt: new Date(Date.now() + 3_600_000).toISOString(), when: "08:00" } };
        const got = logins.find((l) => !skip.has(l.login));
        return got ?? { refuse: { freeAt: new Date(Date.now() + 7_200_000).toISOString(), when: "09:00" } };
      },
      operatorRecord: async (call: { login: string; status: number; usage: unknown; tenant: string }) => {
        records.push({ login: call.login, status: call.status, usage: call.usage, tenant: call.tenant });
      },
    }),
  };
  return { pool, records, picks };
}

async function withOperatorPool(p: ReturnType<typeof operatorPool>, fn: () => Promise<void>) {
  const door = await import("../src/gateway-door.ts");
  door.setGatewayLoginPoolForTests(() => p.pool as never);
  try {
    await fn();
  } finally {
    door.setGatewayLoginPoolForTests(null);
  }
}

test("FOL-638: the operator's Claude login is the pool's pick — a used-up login is told to the pool and the call goes on the next login with room, metered once to the run", async () => {
  const p = operatorPool([{ login: "main", token: "tok-used" }, { login: "first", token: "tok-ok" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.equal(up.seen.length, 2, "tried main, then first");
    assert.equal(up.seen[0].headers.authorization, "Bearer tok-used");
    assert.equal(up.seen[1].headers.authorization, "Bearer tok-ok");
    assert.equal(up.seen[1].headers["x-api-key"], undefined);
    assert.deepEqual(p.picks, [[], ["main"]], "the second pick skips the login just tried");
    assert.deepEqual(p.records.map((r) => [r.login, r.status]), [["main", 429], ["first", 200]]);
    assert.ok(p.records[1].usage, "the answered call's tokens go to the login that carried it");
    const rows = await usage.callsOfRun("acme", "run-door");
    assert.equal(rows.length, 1, "metered once to the run, whatever login carried it");
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
});

test("a banned operator login (401) is told to the pool and the call goes on the next login; with none left, busy, never Anthropic's 401", async () => {
  const p = operatorPool([{ login: "gone", token: "tok-banned" }, { login: "first", token: "tok-ok" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.deepEqual(up.seen.map((s) => s.headers.authorization), ["Bearer tok-banned", "Bearer tok-ok"]);
    assert.deepEqual(p.picks, [[], ["gone"]]);
    assert.deepEqual(p.records.map((r) => [r.login, r.status]), [["gone", 401], ["first", 200]]);
    assert.equal((await usage.callsOfRun("acme", "run-door")).length, 1);
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
  const alone = operatorPool([{ login: "gone", token: "tok-banned" }]);
  await withOperatorPool(alone, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.match(text, /supply_busy/);
    assert.doesNotMatch(text, /revoked|authentication_error/);
    assert.equal(up.seen.length, 1);
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
});

test("a 403 that is about foldrun's login, though it says no more than that, moves the call to the next login; with none left, busy", async () => {
  for (const token of ["tok-no-oauth", "tok-not-allowed"]) {
    const p = operatorPool([{ login: "blocked", token }, { login: "first", token: "tok-ok" }]);
    await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
      const res = await anthropicCall(url);
      assert.equal(res.status, 200, await res.clone().text());
      await res.text();
      assert.deepEqual(up.seen.map((s) => s.headers.authorization), [`Bearer ${token}`, "Bearer tok-ok"]);
      assert.deepEqual(p.records.map((r) => [r.login, r.status]), [["blocked", 403], ["first", 200]]);
    }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
    const alone = operatorPool([{ login: "blocked", token }]);
    await withOperatorPool(alone, () => withDoorLease("operator", async ({ url }) => {
      const res = await anthropicCall(url);
      assert.equal(res.status, 503);
      assert.doesNotMatch(await res.text(), /OAuth|not allowed|permission_error/);
    }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
  }
});

test("a 403 about the request (not the login) is not a banned login: the pool moves nothing and the caller gets it as it came", async () => {
  const p = operatorPool([{ login: "first", token: "tok-forbidden" }, { login: "second", token: "tok-ok" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 403);
    assert.match(await res.text(), /permission_error/);
    assert.equal(up.seen.length, 1, "no second login is tried");
    assert.deepEqual(p.picks, [[]], "the pool was not asked for another login");
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
});

test("FOL-776: no login file on this proxy, but the pool holds logins — a run's call goes on the pool's pick, not 'not set on this proxy'", async () => {
  const p = operatorPool([{ login: "first", token: "tok-pool" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.equal(up.seen.length, 1);
    assert.equal(up.seen[0].headers.authorization, "Bearer tok-pool");
    assert.deepEqual(p.picks, [[]]);
  }, { metered: true, operator: null }));
});

test("FOL-776: no login file and the pool gives no login — 503 no_operator_credential, nothing sent", async () => {
  const p = operatorPool([{ login: "first", token: "tok-pool" }]);
  const empty = { ...p, pool: { ...p.pool, operatorPick: async () => null } };
  await withOperatorPool(empty as never, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /this model is not available right now/);
    assert.equal(up.seen.length, 0);
  }, { metered: true, operator: null }));
  // A pool that cannot pick for the operator at all: the same refusal as before.
  const none = operatorPool([], { noPick: true });
  await withOperatorPool(none, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /this model is not available right now/);
    assert.equal(up.seen.length, 0);
  }, { metered: true, operator: null }));
});

test("FOL-776: ANTHROPIC_BASE_URL elsewhere — the pool is never asked for the operator either: 503, nothing sent", async () => {
  const p = operatorPool([{ login: "first", token: "tok-pool" }]);
  const was = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = "https://models.example.com";
  try {
    await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
      const res = await anthropicCall(url);
      assert.equal(res.status, 503);
      assert.match(await res.text(), /this model is not available right now/);
      assert.equal(up.seen.length, 0);
      assert.deepEqual(p.picks, [], "the pool is not asked");
    }, { metered: true, operator: null }));
  } finally {
    if (was === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = was;
  }
  const door = await import("../src/gateway-door.ts");
  assert.equal(door.operatorEndpointOk({}), true);
  assert.equal(door.operatorEndpointOk({ ANTHROPIC_BASE_URL: "https://api.anthropic.com/" }), true);
  assert.equal(door.operatorEndpointOk({ ANTHROPIC_BASE_URL: "https://models.example.com" }), false);
  assert.equal(door.operatorEndpointOk({ ANTHROPIC_BASE_URL: "not a url" }), false);
});

test("FOL-638: every login used up — foldrun's supply is said, with when it comes back, never Anthropic's 'your account's rate limit'; nothing charged", async () => {
  const p = operatorPool([{ login: "main", token: "tok-used" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 503);
    assert.ok(Number(res.headers.get("retry-after")) >= 60);
    const text = await res.text();
    assert.match(text, /supply_busy/);
    assert.match(text, /"message":"Claude is busy right now\. Please try again\."/);
    assert.equal(JSON.parse(text).error.message, "Claude is busy right now. Please try again.", "busy, nothing more (owner, 16 Dec 2026)");
    assert.doesNotMatch(text, /your account's rate limit/);
    assert.equal(up.seen.length, 1);
    const rows = await usage.callsOfRun("acme", "run-door");
    assert.equal(rows.reduce((n, r) => n + Number((r as { costUsd?: number }).costUsd ?? 0), 0), 0, "closed at nothing");
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
  // Every login already set aside before the call: refused, nothing sent.
  const none = operatorPool([], { refuseAll: true });
  await withOperatorPool(none, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /Claude is busy right now\. Please try again\./);
    assert.equal(up.seen.length, 0);
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
});

test("FOL-638: a login whose week alone is rejected is used up too — the pool's rule; told once, no retry on it, foldrun's words", async () => {
  const p = operatorPool([{ login: "main", token: "tok-week" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /supply_busy/);
    assert.equal(up.seen.length, 1, "not sent again to the login just set aside");
    assert.deepEqual(p.records.map((r) => [r.login, r.status]), [["main", 429]], "recorded once");
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
});

test("FOL-638: an API key as the operator's credential, or a pool that cannot pick, is sent as before", async () => {
  const p = operatorPool([{ login: "first", token: "tok-ok" }]);
  await withOperatorPool(p, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(up.seen[0].headers["x-api-key"], "sk-ant-operator");
    assert.equal(p.picks.length, 0, "a key is never swapped for a login");
  }, { metered: true }));
  const old = operatorPool([], { noPick: true });
  await withOperatorPool(old, () => withDoorLease("operator", async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(up.seen[0].headers.authorization, "Bearer tok-file");
  }, { metered: true, operator: { kind: "login", value: "tok-file" } }));
});

test("one door: the operator's marker at a provider's own host is refused", async () => {
  const up = await fakeProvider();
  const proxy = await startEgressProxy(0);
  const prev = process.env.FOLDRUN_EGRESS_URL;
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 10, key: (p) => `real-${p}-key-0000`, host: () => up.host, plainHttp: () => true });
  const grant: EgressGrant = { secrets: {} };
  addSupplyGrant(grant, SUPPLY_KEY_NAME, "anthropic", up.host, "operator");
  const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x", grant } as Parameters<typeof egressHooks.lease>[0]))!;
  try {
    const res = await anthropicCall(`${lease.url}/http://${up.host}`);
    assert.equal(res.status, 403);
    await res.text();
    assert.equal(up.seen.length, 0);
  } finally {
    await lease.release().catch(() => {});
    gw.setGatewayDepsForTests(null);
    if (prev === undefined) delete process.env.FOLDRUN_EGRESS_URL;
    else process.env.FOLDRUN_EGRESS_URL = prev;
    await stopEgressProxy();
    up.close();
  }
});

test("an account charged for nothing (every leg waived, or the platform's own) is not refused for an empty wallet — as its cloud runs are not; the call is still metered", async () => {
  await withGateway({ balance: 0, entitlement: { kind: "exempt", reason: "operator" } }, async ({ url, up }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 200, await res.clone().text());
    await res.text();
    assert.equal(up.seen.length, 1);
    assert.equal((await usage.callsOfRun("acme", "run-1")).length, 1);
  });
  // A self-hosted install's "exempt" is not this: no billing, nothing offered.
  await withGateway({ balance: 0, entitlement: { kind: "active", plan: "legacy", source: "legacy", paidThrough: "2099-01-01T00:00:00Z", renews: true } as never }, async ({ url }) => {
    const res = await anthropicCall(url);
    assert.equal(res.status, 402);
    await res.text();
  });
});

test("premium asks are named by field, never by the caller's value; an omitted tier becomes standard_only (FOL-340)", () => {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o));
  assert.match(gw.premiumAsk(b({ speed: "fast" }))!, /^speed/);
  assert.match(gw.premiumAsk(b({ service_tier: "priority" }))!, /service tier/);
  assert.match(gw.premiumAsk(b({ inference_geo: "us" }))!, /inference region/);
  assert.equal(gw.premiumAsk(b({ speed: "standard", service_tier: "standard_only", inference_geo: "global" })), null);
  assert.equal(gw.premiumAsk(b({ model: "m" })), null);
  assert.equal(gw.premiumAsk(Buffer.from("not json")), null);
  assert.doesNotMatch(gw.premiumAsk(b({ speed: "secret-caller-text" }))!, /secret/);
  assert.equal(JSON.parse(gw.standardTier(b({ model: "m" }))!.toString()).service_tier, "standard_only");
  assert.equal(JSON.parse(gw.standardTier(b({ model: "m", service_tier: "standard_only" }))!.toString()).service_tier, "standard_only");
  assert.equal(gw.standardTier(null), null);
});

async function useModelCharge(t: TestContext, charge: (usd: number) => number = (usd) => usd * 1.2) {
  const b = (await import("../src/billing.ts")).billing();
  const oldCharge = b.modelChargeOf;
  b.modelChargeOf = charge;
  t.after(() => {
    if (oldCharge) b.modelChargeOf = oldCharge;
    else delete b.modelChargeOf;
  });
}

const FAST_PRICE = { ...PRICE, outputPerMTok: 48 };
const fastBody = Buffer.from(JSON.stringify({ model: "claude-x", speed: "fast", max_tokens: 100 }));
const fastPrices = (_provider: string, model: string) => model === "fast:claude-x" ? FAST_PRICE : model === "claude-x" ? PRICE : null;

test("a fast call uses its fast estimate or token rate until usage explicitly reports standard speed", async (t) => {
  await useModelCharge(t);
  await atBalance({ balance: 10, price: fastPrices }, async () => {
    for (const [reply, rate] of [
      [null, FAST_PRICE], [{}, FAST_PRICE], [{ usage: { speed: "standard" } }, PRICE],
      [{ usage: { output_tokens: 50 } }, FAST_PRICE], [{ usage: { output_tokens: 50, speed: "standard" } }, PRICE],
    ] as const) {
      const admitted = await gw.admitCall({ tenant: "acme", kind: "run", runId: "r-fast" }, "anthropic", "POST", "/v1/messages", fastBody);
      assert.ok("metered" in admitted);
      if (reply) {
        admitted.call.start("application/json");
        admitted.call.feed(Buffer.from(JSON.stringify(reply)));
      }
      const result = await admitted.call.finish(200, true);
      if (reply && "usage" in reply && "output_tokens" in reply.usage) {
        assert.deepEqual(result, { estimated: false, costUsd: 50 * rate.outputPerMTok / 1e6, landed: true });
      } else {
        assert.deepEqual(result, { estimated: true, costUsd: gw.estimateOf(admitted.body.byteLength, 100, rate), landed: true });
      }
    }
  });
});

test("an abandoned fast wallet call holds enough for standard and settles at the requested fast rate", async (t) => {
  await useModelCharge(t);
  const cheaperFast = { ...PRICE, outputPerMTok: 5 };
  await atBalance({ balance: 10, price: (_p, model) => model === "fast:claude-x" ? cheaperFast : PRICE }, async () => {
    const runId = "abandoned-fast";
    const admitted = await gw.admitCall({ tenant: "acme", kind: "run", runId }, "anthropic", "POST", "/v1/messages", fastBody);
    assert.ok("metered" in admitted);
    const [held] = await usage.callsOfRun("acme", runId);
    const bytes = admitted.body.byteLength;
    assert.equal(held.costUsd, Number(gw.estimateOf(bytes * 3, 100, PRICE, gw.WALLET_BOUND_EXTRA_TOKENS, false).toFixed(6)));
    await usage.markSettled([admitted.call.id], "abandoned");
    const [settled] = await usage.callsOfRun("acme", runId);
    assert.equal(settled.status, "estimated");
    assert.equal(settled.costUsd, Number(gw.estimateOf(bytes, 100, cheaperFast).toFixed(6)));
  });
});

test("egress offers fast mode when the console adds a fast row and forwards the requested fast beta", async (t) => {
  await useModelCharge(t);
  const prices = new Map([["claude-x", PRICE]]);
  await withGateway({ price: (_provider, model) => prices.get(model) ?? null }, async ({ url, up }) => {
    const beta = "fast-mode-2026-02-01";
    const send = () => fetch(`${url}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": PH, "anthropic-beta": beta }, body: fastBody,
    });
    const missing = await send();
    assert.equal(missing.status, 400);
    assert.equal(up.seen.length, 0);
    prices.set("fast:claude-x", FAST_PRICE);
    const offered = await send();
    assert.equal(offered.status, 200);
    await offered.text();
    assert.equal(up.seen[0].headers["anthropic-beta"], beta);
    assert.equal(JSON.parse(up.seen[0].body).speed, "fast");
  });
});

test("a fast call checks wallet room at the rounded billing charge and keeps its admission margin through reservation", async (t) => {
  let margin = 1.2;
  const rounded = (usd: number) => Number((usd * margin).toFixed(6));
  await useModelCharge(t, rounded);
  let checked = 0;
  await atBalance({
    balance: 10, price: fastPrices,
    toppedUp: async () => { margin = 1.19; return 10; },
    walletOnlyRoom: async (_tenant, charge) => {
      checked = charge;
      margin = 1.25;
      return null;
    },
  }, async () => {
    const admitted = await gw.admitCall({ tenant: "acme", kind: "run", runId: "r-fast" }, "anthropic", "POST", "/v1/messages", fastBody);
    assert.ok("metered" in admitted);
    const bound = gw.estimateOf(admitted.body.byteLength * 3, 100, FAST_PRICE, gw.WALLET_BOUND_EXTRA_TOKENS, false);
    const heldListUsd = Math.round(bound * 1e6) / 1e6;
    assert.equal(checked, Number((heldListUsd * 1.2).toFixed(6)));
    const [row] = await usage.callsOfRun("acme", "r-fast");
    assert.equal(row.margin, 1.2);
    const [hold] = await usage.callCosts("acme", [admitted.call.id]);
    assert.equal(hold.status, "open");
    assert.equal(hold.listUsd, heldListUsd);
    assert.equal(hold.chargedUsd, checked);
    await admitted.call.finish(0, false);
  });
});

test("direct admission preserves standard bytes and requires bought credit for fast speed", async (t) => {
  await useModelCharge(t);
  await atBalance({ balance: 0, cover: { kind: "covered" } }, async () => {
    const run = { tenant: "acme", kind: "coding" as const, job: "gateway:k1", credentialSource: "login-pool" as const };
    const body = (speed: string) => Buffer.from(`{ "model": "claude-opus-5", "service_tier": "standard_only", "speed": "${speed}", "max_tokens": 100 }`);
    const standard = body("standard");
    const admitted = await gw.admitCall(run, "anthropic", "POST", "/v1/messages", standard);
    assert.ok("metered" in admitted);
    assert.equal(admitted.body, standard);
    await admitted.call.finish(0, false);
    const fast = await gw.admitCall(run, "anthropic", "POST", "/v1/messages", body("fast"));
    assert.ok("refuse" in fast && fast.refuse.status === 402 && fast.refuse.code === "wallet_only_unfunded");
  });
});

// ---- a model with two rate cards by prompt length (FOL-604) ------------------
// Claude Haiku 5.5: $0.10 / $0.50 per MTok up to a 100,000-token prompt,
// $0.50 / $2.50 above it; the list's flat $0.50 / $2.50 charged short calls 5×.
const HAIKU55: ModelPrice = {
  version: 9, inputPerMTok: 0.1, outputPerMTok: 0.5, cacheReadPerMTok: 0.01, cacheWritePerMTok: 0.125, maxOutputTokens: 32000,
  over: { overPromptTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0.625 },
};

test("a two-card model is charged on the card its own whole prompt falls on, output too: 100,000 tokens is the first, one more the second (FOL-604)", () => {
  const near = (got: number, want: number) => assert.ok(Math.abs(got - want) < 1e-12, `${got} is not ${want}`);
  near(gw.costOf({ input: 100_000, output: 1000, cacheRead: 0, cacheWrite: 0 }, HAIKU55), (100_000 * 0.1 + 1000 * 0.5) / 1e6);
  near(gw.costOf({ input: 100_001, output: 1000, cacheRead: 0, cacheWrite: 0 }, HAIKU55), (100_001 * 0.5 + 1000 * 2.5) / 1e6);
  // The prompt is input, cache reads and cache writes together.
  near(gw.costOf({ input: 1, output: 0, cacheRead: 60_000, cacheWrite: 40_000 }, HAIKU55), (0.5 + 60_000 * 0.05 + 40_000 * 0.625) / 1e6);
  near(gw.costOf({ input: 0, output: 0, cacheRead: 60_000, cacheWrite: 40_000 }, HAIKU55), (60_000 * 0.01 + 40_000 * 0.125) / 1e6);
  // A flat row is as it was.
  assert.equal(gw.costOf({ input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, PRICE), 18);
  // The cards as flat prices.
  assert.equal(gw.priceForPrompt(HAIKU55, 100_000).inputPerMTok, 0.1);
  assert.equal(gw.priceForPrompt(HAIKU55, 100_001).outputPerMTok, 2.5);
  assert.equal(gw.priceForPrompt(HAIKU55, 100_001).over, undefined, "a card is flat");
  assert.equal(gw.priceProblem(SUPPLY_PROVIDERS.anthropic, HAIKU55), null);
  assert.match(String(gw.priceProblem(SUPPLY_PROVIDERS.anthropic, { ...HAIKU55, over: { ...HAIKU55.over!, cacheWritePerMTok: null } })), /longer-prompt prices have no cache prices/);
});

test("a two-card model is held on the first card only when the body cannot hold more than its line; otherwise on the dearer (FOL-604)", async () => {
  // The hold's card from a true bound: every byte a token, plus room for tools.
  const short = gw.estimateOf(30_000, 100, HAIKU55);
  assert.ok(Math.abs(short - (10_000 * 0.125 + 100 * 0.5) / 1e6) < 1e-12, `a 30 KB body is held on the first card: ${short}`);
  // A 60 KB body of Persian is ~20,000 tokens by the estimate's guess, yet it could be 60,000; still under the line.
  const line = 100_000 - gw.WALLET_BOUND_EXTRA_TOKENS;
  assert.ok(gw.estimateOf(line, 100, HAIKU55) < gw.estimateOf(line + 1, 100, HAIKU55) / 4, "one byte past the bound's line: the second card");
  // Below the estimate's own 3-bytes guess the bound still decides: a 150 KB body guessed at 50,000 tokens is on the dearer card.
  const long = gw.estimateOf(150_000, 100, HAIKU55);
  assert.ok(Math.abs(long - (50_000 * 0.625 + 100 * 2.5) / 1e6) < 1e-12, `${long}`);
  // Through admitCall: the open row's hold, a small call and one with a document.
  await atBalance({ balance: 50, price: () => HAIKU55 }, async () => {
    const run = { tenant: "acme", kind: "run" as const, runId: "r-tier" };
    const held = async (body: object) => {
      const out = await gw.admitCall(run, "anthropic", "POST", "/v1/messages", Buffer.from(JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1000, ...body })));
      assert.ok("metered" in out, JSON.stringify(out));
      return (await usage.callsOfRun("acme", "r-tier")).at(-1)!.costUsd;
    };
    const small = await held({ messages: [{ role: "user", content: "hi" }] });
    assert.ok(small < (1000 * 0.5 + 1000 * 0.125) / 1e6, `a short call is held on the first card: ${small}`);
    const doc = await held({ messages: [{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x" } }] }] });
    assert.ok(doc >= (1000 * 2.5) / 1e6, `a document can be any length: the dearer card (${doc})`);
  });
});

test("extract's hold (FOL-569): the bound held as one tool:extract row, settled at what was read, never above the hold; a refusal says why; nothing to hold is no row", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const rows = async () => (await usage.callsInDays("acme", day, day)).filter((r) => r.model === "tool:extract");
  const who = { tenant: "acme", kind: "coding" as const, job: "gateway:k1" };
  await atBalance({ balance: 10 }, async () => {
    const h = await gw.holdExtractCall(who, "anthropic", 0.05);
    assert.ok(h.ok && h.holdId, JSON.stringify(h));
    const open = (await rows()).find((r) => r.id === h.holdId)!;
    assert.equal(open.status, "open");
    assert.equal(open.costUsd, 0.05, "the bound is held");
    assert.equal(open.provider, "foldrun");
    await h.touch();
    await h.settle(0.012);
    const closed = (await rows()).find((r) => r.id === h.holdId)!;
    assert.equal(closed.status, "closed");
    assert.equal(closed.costUsd, 0.012, "charged at what the parser read");
    // Above the hold: the hold, never more.
    const over = await gw.holdExtractCall(who, "anthropic", 0.01);
    assert.ok(over.ok);
    await over.settle(0.5);
    assert.equal((await rows()).find((r) => r.id === over.holdId)!.costUsd, 0.01);
    // A failure: released at nothing.
    const failed = await gw.holdExtractCall(who, "anthropic", 0.02);
    assert.ok(failed.ok);
    await failed.settle(0);
    assert.equal((await rows()).find((r) => r.id === failed.holdId)!.costUsd, 0);
  });
  usage.resetModelUsageForTests();
  await atBalance({ balance: 10 }, async () => {
    const none = await gw.holdExtractCall(who, "anthropic", 0);
    assert.ok(none.ok && none.holdId === null, "nothing to hold: no row");
    assert.equal((await rows()).length, 0);
  });
  usage.resetModelUsageForTests();
  await atBalance({ balance: 0 }, async () => {
    const h = await gw.holdExtractCall(who, "anthropic", 0.05);
    assert.equal(h.ok, false, "an empty wallet and no plan: refused");
    assert.ok(!h.ok && h.message && (h.status ?? 402) >= 400);
  });
  usage.resetModelUsageForTests();
});

test("extract and code_run each hold only credits, even with subscription credit left", async () => {
  const who = { tenant: "acme", kind: "coding" as const, job: "gateway:k1" };
  await atBalance({ balance: 0, cover: { kind: "covered" } }, async () => {
    assert.equal((await gw.holdExtractCall(who, "anthropic", 0.03)).ok, false);
    assert.equal((await gw.holdCodeCall(who, "anthropic", 0.10)).ok, false);
  });
  await atBalance({ balance: 10, cover: { kind: "covered" } }, async () => {
    const read = await gw.holdExtractCall(who, "anthropic", 0.03);
    const code = await gw.holdCodeCall(who, "anthropic", 0.10, 3);
    assert.ok(read.ok && read.holdId && !read.splitHoldId);
    assert.ok(code.ok && code.holdId && !code.split);
    await read.touch();
    await read.settle(0.025);
    await code.release();
    const rows = await usage.callsInDays("acme", "2000-01-01", "2999-12-31");
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => !r.covered));
    assert.equal(rows.find(r => r.id === read.holdId)?.costUsd, 0.025);
    assert.equal(rows.find(r => r.id === code.holdId)?.costUsd, 0);
  });
});

test("wallet-only calls ignore a legacy off value on both brands (owner, 16 Dec 2026)", async () => {
  const wallet = (plansSold?: false) => ({ kind: "active" as const, plan: "wallet", source: "wallet" as const, paidThrough: null, renews: false, ...(plansSold === false ? { plansSold } : {}) });
  const prev = process.env.FOLDRUN_MODEL_SUPPLY;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  setSupplyLeversForTest([], {});
  try {
    for (const ent of [wallet(false), wallet()]) {
      usage.resetModelUsageForTests();
      gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 5, key: () => "real-key-0000", host: () => "api.anthropic.com", entitlement: async () => ent, extraUsage: async () => ({ on: false, capUsd: null }) as never, extraUsageRoom: async () => null, planLock: async (_t, fn) => fn() });
      const r = await gw.accountStands("acme", "anthropic");
      assert.equal(r, null);
      const paid = await call({ tenant: "acme", kind: "coding" });
      assert.ok("metered" in paid, JSON.stringify(paid));
      assert.equal((await usage.callsInDays("acme", "2000-01-01", "2999-12-31"))[0]?.payerReason, "wallet");
    }
  } finally {
    gw.setGatewayDepsForTests(null);
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev;
  }
});

test("T1: Anthropic's client tools the caller runs are never refused as provider-run (memory, the toolsets, wait)", () => {
  for (const type of ["bash_20250124", "text_editor_20250728", "computer_20251124", "memory_20250818", "computer_toolset_20260801", "browser_toolset_20260801", "wait_20261101"]) {
    assert.equal(gw.paidExtra(SUPPLY_PROVIDERS.anthropic, { tools: [{ type, name: "x" }] }), null, `${type} is the caller's own`);
  }
  for (const type of ["web_search_20260318", "code_execution_20260521", "tool_search_tool_bm25_20251119", "advisor_20260301"]) {
    assert.equal(gw.paidExtra(SUPPLY_PROVIDERS.anthropic, { tools: [{ type, name: "x" }] })?.code, "server_tool", `${type} is never sent on`);
  }
});
