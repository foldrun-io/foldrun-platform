// The gateway's public boundary (FOL-506, FOL-509, FOL-510): what an answer
// carries, how a provider's failure is said, the caller's trace id, and the
// betas the Anthropic SDKs name.
//
//   node --test tests/gateway-boundary.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-boundary-"));
delete process.env.FOLDRUN_DATABASE_URL;

const b = await import("../src/gateway-boundary.ts");
const { ALLOWED_BETAS, OTHER_BETAS } = await import("../src/gateway-identity.ts");
const { betasIn } = await import("../scripts/sdk-betas.mjs");

test("a provider's headers: the type passes, a refusal's wait and retry word pass clean, nothing else does", () => {
  const theirs = new Headers({
    "content-type": "text/event-stream", "cache-control": "public, max-age=60", "retry-after": "2.4", "x-should-retry": "false",
    "request-id": "req_1", "x-request-id": "r", "anthropic-organization-id": "org", "anthropic-workspace-id": "ws", "anthropic-ratelimit-unified-status": "allowed",
    "anthropic-priority-input-tokens-limit": "1", "openai-organization": "o", "x-amzn-requestid": "a", "cf-ray": "c", server: "s", "set-cookie": "k=v", "a-new-header": "x",
  });
  assert.deepEqual(b.answerHeaders(200, theirs), { "content-type": "text/event-stream", "cache-control": "no-cache" });
  assert.deepEqual(b.answerHeaders(429, theirs), { "content-type": "text/event-stream", "cache-control": "no-store", "retry-after": "3", "x-should-retry": "false" });
  assert.equal(b.answerHeaders(429, new Headers({ "retry-after": "soon", "x-should-retry": "maybe" }))["retry-after"], undefined);
});

test("a refusal about the request keeps the words clients act on; one about foldrun's account, credential or load does not", () => {
  const say = (status: number, type: string | null, message: string, reason: string) => b.publicError({ status, type, message, reason: reason as never, claude: true });
  for (const m of ["prompt is too long: 215000 tokens > 200000 maximum", "input length and `max_tokens` exceed context limit: 190000 + 20000 > 200000", "Fast mode is not enabled for this model."]) {
    assert.deepEqual(say(400, "invalid_request_error", m, "prompt_too_long"), { status: 400, type: "invalid_request_error", message: m });
  }
  const model = say(403, "permission_error", "this model is not available on this route", "permission");
  assert.deepEqual([model.status, model.type, model.message], [403, "permission_error", "this model is not available on this route"]);
  for (const [status, type, m, reason] of [
    [401, "authentication_error", "invalid x-api-key", "auth"],
    [403, "permission_error", "Your organization has been disabled.", "permission"],
    [403, "permission_error", "This credential is only authorized for use with Claude Code", "permission"],
    [400, "invalid_request_error", "Your credit balance is too low to access the Anthropic API.", "billing"],
  ] as const) {
    const e = say(status, type, m, reason);
    assert.equal(e.status, 503, m);
    assert.equal(e.type, "api_error");
    assert.doesNotMatch(e.message, /x-api-key|organization|credential|balance/i);
  }
  assert.deepEqual(say(529, "overloaded_error", "Overloaded: shard 7", "overloaded").type, "overloaded_error");
  assert.doesNotMatch(say(500, "api_error", "Internal: host 10.0.0.4", "other").message, /10\.0\.0\.4/);
  assert.doesNotMatch(say(400, "invalid_request_error", "messages.0: bad field in request req_011CSHoEeqs5C35K2UUqR7Fy", "other").message, /req_011/);
  // A caller's own names stay: the error is useless without them.
  for (const name of ["user_profile_get", "org_chart_lookup", "project_9_status_report_v2", "sk-learn-predict", "mcp__8f14e45f-ceea-467f-a0e6-1b2c3d4e5f60__run"]) assert.match(say(400, "invalid_request_error", `tools.0.custom.name: '${name}' is already used`, "tool_blocks").message, new RegExp(name));
});

test("the SSE filter passes every event byte for byte, however it is cut, and rewrites only an error", () => {
  const before = `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"سلام \\"type\\":\\"error\\" 🙂"}}\n\n: ping\n\n`;
  const error = `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"SECRET"}}\n\n`;
  const whole = Buffer.from(before + error);
  for (const size of [1, 3, 7, 64, whole.length]) {
    const f = b.errorEventFilter((e) => ({ type: e.type ?? "api_error", message: "ours", request_id: "req_fr_x" }));
    const out: Buffer[] = [];
    for (let i = 0; i < whole.length; i += size) out.push(Buffer.from(f.feed(whole.subarray(i, i + size))));
    out.push(Buffer.from(f.end()));
    const text = Buffer.concat(out).toString("utf8");
    assert.ok(text.startsWith(before), `cut at ${size}`);
    assert.deepEqual(JSON.parse(/event: error\ndata: (.+)\n\n$/.exec(text)![1]!), { type: "error", error: { type: "overloaded_error", message: "ours" }, request_id: "req_fr_x" });
  }
  // A stream cut inside an error event still does not let its words out.
  const cut = b.errorEventFilter(() => ({ type: "api_error", message: "ours", request_id: "r" }));
  const text = Buffer.concat([Buffer.from(cut.feed(Buffer.from(error.slice(0, -2)))), Buffer.from(cut.end())]).toString();
  assert.doesNotMatch(text, /SECRET/);
});

test("only a valid W3C traceparent gives a trace id", () => {
  const id = "0af7651916cd43dd8448eb211c80319c";
  assert.equal(b.traceIdOf({ traceparent: `00-${id}-b7ad6b7169203331-01` }), id);
  for (const bad of [undefined, "", id, `00-${"0".repeat(32)}-b7ad6b7169203331-01`, `00-${id}-${"0".repeat(16)}-01`, `ff-${id}-b7ad6b7169203331-01`, `00-${id}-b7ad6b7169203331-01-more`, `00-${id.toUpperCase()}-b7ad6b7169203331-01`]) {
    assert.equal(b.traceIdOf({ traceparent: bad }), undefined, String(bad));
  }
});

test("every beta the installed Anthropic SDK names is on the gateway's list: a new one fails here (FOL-509)", () => {
  const named = betasIn(path.join(import.meta.dirname, "../node_modules/@anthropic-ai/sdk"));
  assert.ok(named.length > 40, "the SDK's list is read");
  assert.deepEqual(named.filter((n: string) => !ALLOWED_BETAS.has(n) && !Object.hasOwn(OTHER_BETAS, n)), [], "classify it in OTHER_BETAS (src/gateway-identity.ts)");
  assert.deepEqual(Object.keys(OTHER_BETAS).filter((n) => ALLOWED_BETAS.has(n)), [], "one place each");
});

// Every error text Claude Code 2.1.358 (the installed binary, read 25 Dec 2026)
// looks for in an answer, as it looks for it, beside a sentence a provider says
// it in. Left out: the words about the person's own sign-in, which are foldrun's
// login here (the next test).
const CLAUDE_CODE_MATCHES: readonly [number, string, RegExp][] = [
  [429, "Extra usage is required for long context requests.", /(?:Extra usage is|Usage credits are) required for long context/],
  [429, "Usage credits are required for long context requests.", /(?:Extra usage is|Usage credits are) required for long context/],
  [400, "The long context beta is not yet available for this subscription.", /long context beta/],
  [400, "prompt is too long: 215000 tokens > 200000 maximum", /^prompt is too long: \d+ tokens > \d+ maximum$/],
  [400, "input is too long for requested model", /input is too long for requested model/],
  [400, "Input is too long.", /^input is too long\.?$/i],
  [413, "request_too_large: Request exceeds the maximum size", /^request_too_large:/],
  [400, "messages: too many total text bytes: 9000001 > 9000000", /too many total text bytes: \d+ > \d+/],
  [413, "The request size (40000000 bytes) exceeds 32 MB limit.", /the (?:request|message) size \(\d+ bytes\) exceeds [\d.]+ ?MB limit/i],
  [400, "input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000", /input length and `max_tokens` exceed context limit: (\d+) \+ (\d+) > (\d+)/],
  [400, "max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for this model", /^max_tokens: \d+ > (\d+), which is the maximum allowed number of output tokens for .+$/],
  [400, "messages.0.content.1.image.source.base64.data: At least one of the image dimensions exceed max allowed size for many-image requests: 2000 pixels", /base64\.data: At least one of the image dimensions exceed max allowed size(?: for many-image requests)?: \d+ pixels/],
  [400, "messages.1.content.0.image.source.base64: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes", /image exceeds/],
  [400, "Could not process image", /Could not process image/],
  [400, "Could not process PDF", /could not process pdf/i],
  [400, "The PDF specified was not valid.", /The PDF specified was not valid/],
  [400, "The PDF specified is password protected.", /The PDF specified is password protected/],
  [400, "A maximum of 100 PDF pages may be provided.", /maximum of \d+ PDF pages/],
  [400, "This model does not support PDF input.", /does not support pdf input/i],
  [400, "Too much media: 120 images and documents > 100", /too much media/i],
  [400, "string too long. Expected a string with maximum length 10485760", /string too long\. expected a string with maximum length/i],
  [400, "messages.2: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01AbC", /`tool_use` ids were found without `tool_result` blocks immediately after/],
  [400, "messages.3.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_01X", /unexpected `tool_use_id` found in `tool_result`/],
  [400, "messages.1.content.1: `tool_use` ids must be unique", /`tool_use` ids must be unique/],
  [400, "tools: Tool names must be unique.", /Tool names must be unique/],
  [400, "messages.1.content.0: Invalid `signature` in `thinking` block", /`?(thinking|redacted_thinking)`?/],
  [400, "messages.1.content.0: Invalid signature in thinking block", /signature in thinking block/],
  [400, "messages.1.content.0: Invalid data in redacted_thinking block", /invalid data in redacted_thinking block/i],
  [400, "messages.1.content.0: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified.", /`?(thinking|redacted_thinking)`?\s+(or\s+`?redacted_thinking`?\s+)?blocks?\s+.{0,60}cannot be modified/],
  [400, "output_config.format: Extra inputs are not permitted", /output_config.format: extra inputs are not permitted/i],
  [400, "messages.2.output_config: Extra inputs are not permitted", /messages\.\d+\.output_config: Extra inputs/],
  [400, "This request requires a model that supports per-turn effort", /requires a model that supports per-turn effort/],
  [400, "messages.0.role: Unexpected role \"system\"", /Unexpected role/],
  [400, "thinking.adaptive.block_binding.prefix_mismatch_behavior: Extra inputs are not permitted", /thinking\.(adaptive|enabled)\.block_binding(\.prefix_mismatch_behavior)?: Extra inputs are not permitted/],
  [400, "fallbacks[0]: unknown field", /\bfallbacks?(\[\d+\])?: unknown field/],
  [400, "`fallback` and `fallbacks` cannot both be set", /`fallback` and `fallbacks` cannot both be set/],
  [400, "server-side fallback is not supported for this model", /server-side fallback is not supported/],
  [400, "claude-x is not a valid fallback target for claude-y", /is not a valid fallback target for/],
  [400, "claude-x has no default fallback configuration", /has no default fallback configuration/],
  [400, "fallback_credit_token: has expired", /fallback_credit_token: has expired/],
  [400, "context_management: Extra inputs are not permitted", /context_management: Extra inputs are not permitted/],
  [400, "resumption: Extra inputs are not permitted", /resumption: Extra inputs are not permitted/],
  [400, "tools.4.defer_loading: Extra inputs are not permitted", /defer_loading: Extra inputs/],
  [400, "Advisor tool result content could not be processed", /Advisor tool result content could not be processed/],
  [400, "messages.3.content.0: found in advisor_tool_result blocks", /found in advisor_tool_result blocks/],
  [400, "the advisor tool is not available", /the advisor tool is not available/],
  [400, "system content must contain at least one block", /system content must contain at least one block/],
  [400, "messages.1.content.0: the block was not created in this conversation", /not created in this conversation/],
  [400, "the thinking block is bound to a different conversation", /bound to a different conversation/],
  [400, "invalid model name", /invalid model name/],
  [400, "tools.0: web_search is not supported on this model", /not supported on this model/],
  [400, "Unexpected value(s) `context-9000-2099-01-01` for the `anthropic-beta` header.", /Unexpected value\(s\) ((?:`[^`]+`(?:, )?)+) for the `anthropic[-_]beta`/],
  [400, "Fast mode is not enabled for this organization", /Fast mode is not enabled/],
  [529, "Overloaded", /./],
];

test("every error text Claude Code acts on still reaches it (Claude Code 2.1.358)", async () => {
  const { upstreamReason } = await import("../src/gateway-door.ts");
  for (const [status, text, looksFor] of CLAUDE_CODE_MATCHES) {
    const e = b.publicError({ status, type: null, message: text, reason: upstreamReason(status, null, text), claude: true });
    assert.equal(e.status, status, text);
    assert.match(e.message, looksFor, text);
    assert.doesNotMatch(e.message, /this subscription|this organization/);
  }
  assert.equal(b.publicError({ status: 529, type: "overloaded_error", message: "Overloaded", reason: "overloaded", claude: true }).type, "overloaded_error", "read by its type");
});

test("a refusal about foldrun's login, subscription or app never passes, whatever its status", async () => {
  const { upstreamReason } = await import("../src/gateway-door.ts");
  const say = (status: number, message: string | null, claude = true) => b.publicError({ status, type: null, message, reason: upstreamReason(status, null, message), claude });
  for (const m of ["OAuth authentication is currently not allowed for this organization.", "OAuth authentication is currently not supported.", "Request not allowed", "OAuth token has been revoked", "OAuth access token has been revoked", null]) {
    const e = say(403, m);
    assert.deepEqual([e.status, e.type, e.noRetry], [503, "api_error", true], String(m));
    assert.match(e.message, /on our side/);
  }
  const plain = "The model cannot take this request as it is. Check the request, or pick another model.";
  for (const m of [
    "You're out of extra usage. Add more at claude.ai/settings/usage and keep going.",
    "Third-party apps now draw from your extra usage, not your plan limits.",
    "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.",
    "An error occurred. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID req_0123456789abcdef0123456789abcdef in your message.",
    "The requested features are not available for HIPAA-enabled organizations",
    "error: You're out of extra usage", "Something we have never seen",
  ]) assert.equal(say(400, m).message, plain, m);
  // A 403 that names what was asked for stays an answer to the request, without our account in it.
  assert.deepEqual([say(403, "This model is not available on this route").status, say(403, "This model is not available on this route").message], [403, "This model is not available on this route"]);
  assert.doesNotMatch(say(403, "Your plan does not include access to this model.").message, /plan/);
  const grant = say(403, "Your organization does not have access to this model");
  assert.equal(grant.status, 403);
  assert.doesNotMatch(grant.message, /organization/);
});
