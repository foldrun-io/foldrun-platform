// The gateway's public boundary (FOL-506, FOL-509, FOL-510): what an answer
// carries, how a provider's failure is said, the caller's trace id, and the
// betas the Anthropic SDKs name.
//
//   node --test tests/gateway-boundary.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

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
    assert.deepEqual(say(400, "invalid_request_error", m, "other"), { status: 400, type: "invalid_request_error", message: m });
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
  assert.doesNotMatch(say(400, "invalid_request_error", "bad field in request req_011CSabcdefgh", "other").message, /req_011/);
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
