import { test } from "node:test";
import assert from "node:assert/strict";
import { ReplyTap, callShape, gatewayMetricsText, recordGatewayCall, toolFamily } from "../src/gateway-observe.ts";

const SECRET = "hunter2-SECRET-https://bank.example/acct";
const request = {
  tools: [{ name: "mcp__claude-in-chrome__tabs_context_mcp" }, { name: "Bash" }],
  messages: [
    { role: "user", content: "do it" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "mcp__claude-in-chrome__navigate", input: { url: SECRET } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: SECRET }] },
  ],
};
const sse = [
  'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}',
  'data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp__claude-in-chrome__tabs_context_mcp"}}',
  'data: {"type":"content_block_start","content_block":{"type":"tool_use","name":"mcp__claude-in-chrome__tabs_context_mcp"}}',
  'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}', "",
].join("\n");

test("a streamed reply is counted, in pieces too", () => {
  const tap = new ReplyTap("text/event-stream");
  const b = Buffer.from(sse);
  tap.feed(b.subarray(0, 50)); tap.feed(b.subarray(50));
  const s = callShape(request, tap.result());
  assert.equal(s.toolCalls, 2); assert.equal(s.parallelCalls, 2); assert.equal(s.repeatedCalls, 1);
  assert.equal(s.toolErrors, 1); assert.equal(s.errorFamilies.browser, 1);
  assert.equal(s.stopReason, "tool_use"); assert.equal(s.inputTokens, 10); assert.equal(s.outputTokens, 42);
  assert.equal(s.toolsOffered, 2);
});

test("cached input is counted apart: input_tokens leaves it out, the shape keeps both", () => {
  const usage = { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 5 };
  const json = new ReplyTap("application/json");
  json.feed(Buffer.from(JSON.stringify({ content: [], stop_reason: "end_turn", usage })));
  const sj = callShape(request, json.result());
  assert.equal(sj.inputTokens, 10); assert.equal(sj.cachedInputTokens, 3200);
  const stream = new ReplyTap("text/event-stream");
  stream.feed(Buffer.from(`data: ${JSON.stringify({ type: "message_start", message: { usage } })}\n\n`));
  const ss = callShape(request, stream.result());
  assert.equal(ss.inputTokens, 10); assert.equal(ss.cachedInputTokens, 3200);
  assert.equal(callShape(request, null).cachedInputTokens, 0);
});

test("no content reaches the shape or the metrics", () => {
  const s = callShape(request, { content: [{ type: "tool_use", name: SECRET, input: { x: SECRET } }], stop_reason: SECRET });
  recordGatewayCall({ provider: SECRET, model: SECRET, client: SECRET, status: 200, ms: 100, shape: s });
  assert.ok(!JSON.stringify(s).includes("hunter2"));
  assert.ok(!gatewayMetricsText().join("\n").includes("hunter2"));
  assert.equal(s.stopReason, "other"); assert.equal(toolFamily(SECRET), "other");
});

test("labels stay bounded", () => {
  for (let i = 0; i < 2000; i++) recordGatewayCall({ provider: "anthropic", model: `m${i}`, client: "koder", status: 200, ms: 5 });
  assert.ok(gatewayMetricsText().filter((l) => l.startsWith("foldrun_gateway_calls_total")).length <= 502);
});

test("the door's request is bytes: tools and results are read from a Buffer too", () => {
  const body = Buffer.from(JSON.stringify({ tools: [{ name: "Bash" }, { name: "tabs_context_mcp" }], messages: [{ role: "user", content: [{ type: "text", text: "SECRET" }] }] }));
  const shape = callShape(body, { content: [{ type: "tool_use", name: "tabs_context_mcp" }, { type: "tool_use", name: "tabs_context_mcp" }], stop_reason: "tool_use" });
  assert.equal(shape.toolsOffered, 2);
  assert.equal(shape.parallelCalls, 2);
  assert.equal(shape.repeatedCalls, 1);
  assert.equal(shape.families.browser, 2);
  assert.doesNotMatch(JSON.stringify(shape), /SECRET|tabs_context/);
});

test("the trace keeps a tool's input only when it is asked to, and never the text", () => {
  const sse = [
    { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "SECRET-REPLY-TEXT" } },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "tabs_context_mcp" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"createIf" } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "Empty\":true}" } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
  ].map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const off = new ReplyTap("text/event-stream"), on = new ReplyTap("text/event-stream", true);
  for (const t of [off, on]) t.feed(Buffer.from(sse));
  assert.deepEqual(off.toolInputs(), [], "off: nothing is kept");
  assert.deepEqual(on.toolInputs(), [{ tool: "tabs_context_mcp", input: "{\"createIfEmpty\":true}" }]);
  assert.doesNotMatch(JSON.stringify(on.toolInputs()), /SECRET-REPLY-TEXT/);
  const json = new ReplyTap("application/json", true);
  json.feed(Buffer.from(JSON.stringify({ content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Bash", input: { command: "ls" } }] })));
  assert.deepEqual(json.toolInputs(), [{ tool: "Bash", input: "{\"command\":\"ls\"}" }]);
});
