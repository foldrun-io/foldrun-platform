// Amazon Bedrock behind foldrun's door (10 Dec 2026): SigV4 with the
// gateway's own role, AWS's event stream read as the door's SSE.
//
//   node --test tests/bedrock.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { bedrockReady, bedrockRequest, converseStreamUrl, fromEventStream, setBedrockCredentialsForTests, signBedrock, bedrockCredentials } from "../src/bedrock.ts";
import { crc32 } from "../../foldrun-core/src/converse.ts";

/** What botocore's SigV4Auth signs this request with, AWS's example credentials (not a secret), 10 Dec 2026. */
const SIGNED = ["e3b12120566ca2e8", "8027a5e6f0d7329e", "2b7b70a5fabe9a90", "8582c1e45adb44a7"].join("");

test("SigV4: the signature AWS's own SDK makes for the same request (botocore, 10 Dec 2026)", () => {
  const url = converseStreamUrl("us.amazon.nova-pro-v1:0");
  assert.equal(url, "https://bedrock-runtime.us-east-2.amazonaws.com/model/us.amazon.nova-pro-v1%3A0/converse-stream");
  const h = signBedrock(url, Buffer.from('{"messages":[]}'), { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", sessionToken: "SESSIONTOKEN", expiresAt: 0 }, new Date("2026-12-10T02:30:50Z"));
  assert.equal(h.authorization, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261210/us-east-2/bedrock/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=" + SIGNED);
  assert.equal(h["x-amz-security-token"], "SESSIONTOKEN");
  assert.equal(h.host, undefined, "fetch sets the host from the URL signed");
});

test("the model goes in the address, not the body; a strange id is refused", () => {
  const r = bedrockRequest(Buffer.from(JSON.stringify({ model: "us.amazon.ergo-1.0", messages: [] })));
  assert.equal(r.url, "https://bedrock-runtime.us-east-2.amazonaws.com/model/us.amazon.ergo-1.0/converse-stream");
  assert.deepEqual(JSON.parse(r.body.toString()), { messages: [] });
  assert.throws(() => bedrockRequest(Buffer.from(JSON.stringify({ model: "../x", messages: [] }))));
});

test("no pod identity, no Bedrock: never a static key, never the node's own role", async () => {
  setBedrockCredentialsForTests(undefined);
  const prev = { invoke: process.env.FOLDRUN_BEDROCK_INVOKE, u: process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI, f: process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, k: process.env.AWS_ACCESS_KEY_ID };
  process.env.FOLDRUN_BEDROCK_INVOKE = "enabled";
  delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  process.env.AWS_ACCESS_KEY_ID = "AKIASTATIC";
  try {
    assert.equal(bedrockReady(), false, "a static key in the environment is not an identity");
    await assert.rejects(bedrockCredentials());
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = "http://evil.example.com/creds";
    process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE = "/dev/null";
    assert.equal(bedrockReady(), false, "only the pod identity agent's own address");
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = "http://169.254.170.23/v1/credentials";
    delete process.env.FOLDRUN_BEDROCK_INVOKE;
    assert.equal(bedrockReady(), true, "older manifests rely on the door's identity");
    process.env.FOLDRUN_BEDROCK_INVOKE = "disabled";
    assert.equal(bedrockReady(), false, "staging with no invoke policy");
    process.env.FOLDRUN_BEDROCK_INVOKE = "enabled";
    assert.equal(bedrockReady(), true);
  } finally {
    for (const [k, v] of [["FOLDRUN_BEDROCK_INVOKE", prev.invoke], ["AWS_CONTAINER_CREDENTIALS_FULL_URI", prev.u], ["AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", prev.f], ["AWS_ACCESS_KEY_ID", prev.k]] as const) (v === undefined ? delete process.env[k] : (process.env[k] = v));
  }
});

function frame(headers: Record<string, string>, payload: object): Buffer {
  const hs = Object.entries(headers).map(([k, v]) => {
    const n = Buffer.from(k);
    const val = Buffer.from(v);
    const h = Buffer.alloc(4 + n.length + val.length);
    h.writeUInt8(n.length, 0);
    n.copy(h, 1);
    h.writeUInt8(7, 1 + n.length);
    h.writeUInt16BE(val.length, 2 + n.length);
    val.copy(h, 4 + n.length);
    return h;
  });
  const head = Buffer.concat(hs);
  const body = Buffer.from(JSON.stringify(payload));
  const total = 16 + head.length + body.length;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(head.length, 4);
  out.writeUInt32BE(crc32(out.subarray(0, 8)), 8);
  head.copy(out, 12);
  body.copy(out, 12 + head.length);
  out.writeUInt32BE(crc32(out.subarray(0, total - 4)), total - 4);
  return out;
}
export const frameOf = frame;
export const converseFrame = (type: string, payload: object) => frame({ ":event-type": type, ":message-type": "event", ":content-type": "application/json" }, payload);

test("Bedrock's event stream becomes one SSE line per Converse event; a broken frame ends it as an error", async () => {
  const bytes = Buffer.concat([converseFrame("messageStart", { role: "assistant" }), converseFrame("metadata", { usage: { inputTokens: 1, outputTokens: 2 } })]);
  const r = await fromEventStream(new Response(bytes, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }));
  assert.equal(r.headers.get("content-type"), "text/event-stream");
  assert.equal(await r.text(), `data: {"messageStart":{"role":"assistant"}}\n\ndata: {"metadata":{"usage":{"inputTokens":1,"outputTokens":2}}}\n\n`);
  const bad = Buffer.from(bytes);
  bad[bad.length - 1] ^= 0xff;
  const t = await (await fromEventStream(new Response(bad, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }))).text();
  assert.match(t, /could not be read|failed its check/);
  const err = await fromEventStream(new Response('{"message":"no"}', { status: 400, headers: { "content-type": "application/json" } }));
  assert.equal(await err.text(), '{"message":"no"}', "an error reply passes as it came");
});

test("a Bedrock model whose price list names no cache-write price is sent no cache point", async () => {
  const { readCall } = await import("../src/model-gateway.ts");
  const { SUPPLY_PROVIDERS } = await import("../../foldrun-core/src/model-supply.ts");
  const { toConverse } = await import("../../foldrun-core/src/converse.ts");
  const marked = { type: "text", text: "x", cache_control: { type: "ephemeral" } };
  const body = Buffer.from(JSON.stringify(toConverse({ model: "us.xai.grok-4.7", max_tokens: 10, system: [marked], tools: [{ name: "A", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: [marked] }] })));
  const kept = readCall(SUPPLY_PROVIDERS.bedrock, body, () => 100, () => true);
  assert.ok(!("status" in kept) && kept.body.toString().includes("cachePoint"));
  const stripped = readCall(SUPPLY_PROVIDERS.bedrock, body, () => 100, () => false);
  assert.ok(!("status" in stripped));
  assert.ok(!stripped.body.toString().includes("cachePoint"), stripped.body.toString());
  assert.equal(stripped.maxTokens, 10);
});

test("a frame split across many chunks is read whole, not stalled (Codex review)", async () => {
  const bytes = Buffer.concat([converseFrame("messageStart", { role: "assistant" }), converseFrame("metadata", { usage: { inputTokens: 1, outputTokens: 2 } })]);
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i >= bytes.length) return c.close();
      c.enqueue(bytes.subarray(i, i + 3));
      i += 3;
    },
  });
  const r = await fromEventStream(new Response(body, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }));
  const text = await Promise.race([r.text(), new Promise<string>((_, no) => setTimeout(() => no(new Error("stalled")), 2000))]);
  assert.match(text, /"metadata"/);
});

test("Bedrock takes no key: setting or removing one is refused", async () => {
  const { setModelKey } = await import("../src/model-keys.ts");
  await assert.rejects(setModelKey("bedrock", "AKIAxxxxxxxxxxxxxxxxxxxx", "op"), /takes no key/);
  await assert.rejects(setModelKey("bedrock", null, "op"), /takes no key/);
});

test("wallet-only: never Anthropic; only a fresh zero blocks a step, an older one is read again (Codex review)", async () => {
  const wo = await import("../src/wallet-only.ts");
  const prev = process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY;
  process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY = "anthropic,openai";
  try {
    assert.deepEqual(wo.walletOnlyProviders(), ["openai"]);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY;
    else process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY = prev;
  }
  let usd = 0;
  await wo.setToppedUpForTests(async () => usd, "acme");
  assert.equal(wo.knownUnfunded("acme"), true, "a fresh zero");
  usd = 5;
  const real = Date.now;
  Date.now = () => real() + 60_000;
  try {
    assert.equal(wo.knownUnfunded("acme"), false, "stale: not known, read again");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(wo.knownUnfunded("acme"), false, "the new reading has money");
  } finally {
    Date.now = real;
    await wo.setToppedUpForTests(null);
  }
});


test("an exception before any event is the refusal it is — a 429 the door may retry, charged nothing (Codex review)", async () => {
  const exc = Buffer.concat([frameOf({ ":message-type": "exception", ":exception-type": "throttlingException", ":content-type": "application/json" }, { message: "Too many requests" })]);
  const r = await fromEventStream(new Response(exc, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }));
  assert.equal(r.status, 429);
  assert.deepEqual(await r.json(), { message: "Too many requests" });
});

test("a 200 that ends before any event is a failed call, not an empty answer (Codex review)", async () => {
  const r = await fromEventStream(new Response(new Uint8Array(0), { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } }));
  assert.equal(r.status, 502);
});

test("a tier is selectable only when the install permits invocation, including on a worker without pod credentials", async () => {
  const { providerUnavailable, supplyCredentialSet } = await import("../src/model-choice.ts");
  const keys = ["FOLDRUN_BEDROCK_INVOKE", "FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS", "FOLDRUN_MODEL_DOOR", "AWS_CONTAINER_CREDENTIALS_FULL_URI"];
  const saved = keys.map(k => process.env[k]);
  try {
    process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=us.amazon.ergo-1.0";
    process.env.FOLDRUN_MODEL_DOOR = "1";
    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
    for (const capability of [undefined, "enabled", "disabled"]) {
      if (capability) process.env.FOLDRUN_BEDROCK_INVOKE = capability;
      else delete process.env.FOLDRUN_BEDROCK_INVOKE;
      assert.equal(supplyCredentialSet("bedrock"), capability !== "disabled");
      assert.equal(providerUnavailable("bedrock", "run") === null, capability !== "disabled");
      assert.equal(bedrockReady(), false);
    }
  } finally {
    keys.forEach((k, i) => saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i]);
  }
});

test("native Claude chunks become Messages SSE events with intact usage", async () => {
  const event = { type: "message_delta", usage: { output_tokens: 7 } };
  const bytes = converseFrame("chunk", { bytes: Buffer.from(JSON.stringify(event)).toString("base64") });
  const reply = await fromEventStream(new Response(bytes, { headers: { "content-type": "application/vnd.amazon.eventstream" } }), true);
  assert.equal(await reply.text(), `event: message_delta\ndata: ${JSON.stringify(event)}\n\n`);
});

test("native Messages maps only runtime betas and preserves tool history, cache and signatures", async () => {
  const { claudeBedrockRequest } = await import("../src/bedrock.ts");
  const messages = [
    { role: "assistant", content: [
      { type: "thinking", thinking: "thought", signature: "signature" },
      { type: "redacted_thinking", data: "opaque" },
      ...["a", "b"].map(id => ({ type: "tool_use", id, name: "lookup", input: { id } })),
    ] },
    { role: "user", content: ["a", "b"].map(id => ({ type: "tool_result", tool_use_id: id, content: id })) },
  ];
  const fields = { messages, max_tokens: 500, thinking: { type: "adaptive" }, tools: [{ name: "lookup", input_schema: { type: "object" }, cache_control: { type: "ephemeral", ttl: "5m" } }], tool_choice: { type: "auto" } };
  const beta = "interleaved-thinking-2025-05-14";
  const got = claudeBedrockRequest(Buffer.from(JSON.stringify({ ...fields, model: "claude-x", stream: true, anthropic_beta: ["untrusted"] })),
    "claude-x", ["global.anthropic.claude-x"], "bedrock-runtime.us-east-2.amazonaws.com", [beta, "oauth-2025-04-20", "claude-code-20250219"]);
  assert.ok(got && typeof got !== "string");
  assert.deepEqual(JSON.parse(got.body.toString()), { ...fields, anthropic_version: "bedrock-2023-05-31", anthropic_beta: [beta] });
});

test("fragmented native output keeps cache usage and a late exception ends the same response", async () => {
  const usage = { input_tokens: 3, cache_creation_input_tokens: 20, cache_read_input_tokens: 40 };
  const start = { type: "message_start", message: { model: "internal", usage } };
  const bytes = Buffer.concat([
    converseFrame("chunk", { bytes: Buffer.from(JSON.stringify(start)).toString("base64") }),
    frameOf({ ":message-type": "exception", ":exception-type": "modelStreamErrorException", ":content-type": "application/json" }, { message: "private" }),
  ]);
  const body = new ReadableStream({ start(c) {
    for (let i = 0; i < bytes.length; i += 5) c.enqueue(bytes.subarray(i, i + 5));
    c.close();
  } });
  const reply = await fromEventStream(new Response(body, { headers: { "content-type": "application/vnd.amazon.eventstream" } }), true, "claude-x");
  const text = await reply.text();
  assert.match(text, /"model":"claude-x"/);
  assert.ok(text.includes(JSON.stringify(usage)));
  assert.match(text, /event: error/);
  assert.doesNotMatch(text, /private|internal/);
});

test("auto mode's check goes to Claude on Bedrock: the body field with its beta in anthropic_beta", async () => {
  const { claudeBedrockRequest } = await import("../src/bedrock.ts");
  const safeguards = [{ type: "dangerous_tool_use" }];
  const got = claudeBedrockRequest(Buffer.from(JSON.stringify({ model: "claude-x", stream: true, max_tokens: 9, messages: [], safeguards })),
    "claude-x", ["global.anthropic.claude-x"], "bedrock-runtime.us-east-2.amazonaws.com", ["claude-code-20250219", "dangerous-tool-use-2026-09-03"]);
  assert.ok(got && typeof got !== "string");
  const sent = JSON.parse(got.body.toString());
  assert.deepEqual(sent.anthropic_beta, ["dangerous-tool-use-2026-09-03"]);
  assert.deepEqual(sent.safeguards, safeguards);
});
