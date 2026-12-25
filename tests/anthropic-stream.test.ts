import { test } from "node:test";
import assert from "node:assert/strict";
import { collectAnthropicMessage, ProviderStreamError } from "../src/anthropic-stream.ts";

const start = { type: "message_start", message: {
  id: "msg_test", type: "message", role: "assistant", model: "test", content: [],
  usage: { input_tokens: 9, output_tokens: 0 }, stop_reason: null, stop_sequence: null,
} };
const frame = (event: { type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

test("a non-streaming client gets one message including tool input and cumulative usage", async () => {
  const events = [
    start,
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "lookup", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"東京"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ];
  const bytes = Buffer.from(events.map(frame).join(""));
  let counted = 0;
  const body = new ReadableStream<Uint8Array>({ start(c) {
    for (let offset = 0; offset < bytes.length; offset += 3) c.enqueue(bytes.subarray(offset, offset + 3));
    c.close();
  } });
  const message = await collectAnthropicMessage(body, chunk => { counted += chunk.length; });
  assert.equal(counted, bytes.length);
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.content, [{ type: "tool_use", id: "t", name: "lookup", input: { city: "東京" } }]);
  assert.deepEqual(message.usage, { input_tokens: 9, output_tokens: 7 });
  assert.equal("parsed_output" in message, false);
});

test("auto mode's verdict in the last message_delta is on the whole message", async () => {
  const end = (delta: object, event: object) => [start, { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null, ...delta }, ...event, usage: { output_tokens: 7 } }, { type: "message_stop" }].map(frame).join("");
  const of = async (text: string) => await collectAnthropicMessage(new Response(text).body!, () => {}) as { safeguard_results?: unknown };
  assert.deepEqual((await of(end({}, { safeguard_results: [1] }))).safeguard_results, [1]);
  assert.deepEqual((await of(end({ safeguard_results: [2] }, {}))).safeguard_results, [2]);
  assert.equal("safeguard_results" in await of(end({}, {})), false);
});

test("cut and failed streams do not become successful JSON replies", async () => {
  for (const tail of ["", 'event: error\ndata: {"type":"error"}\n\n']) {
    await assert.rejects(collectAnthropicMessage(new Response(frame(start) + tail).body!, () => {}));
  }
});

test("a provider error inside the stream keeps its own type, message and status, through the SDK", async () => {
  const err = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
  await assert.rejects(collectAnthropicMessage(new Response(frame(start) + err).body!, () => {}), (e: unknown) => {
    assert.ok(e instanceof ProviderStreamError, "not wrapped by the SDK");
    assert.equal(e.type, "overloaded_error");
    assert.equal(e.status, 529);
    assert.equal(e.message, "Overloaded");
    return true;
  });
  // An unknown or missing type is the provider's generic error, never a client error.
  for (const type of ["made_up", "constructor", "toString", "__proto__"]) {
    const odd = new ProviderStreamError({ type, message: "" });
    assert.equal(odd.type, "api_error", type);
    assert.equal(odd.status, 500, type);
  }
});

test("a broken line comes back as the line's own error, not the SDK's wrapper (a body timeout stays a timeout)", async () => {
  const timeout = Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" });
  const body = new ReadableStream<Uint8Array>({ start(c) { c.error(new TypeError("terminated", { cause: timeout })); } });
  await assert.rejects(collectAnthropicMessage(body, () => {}), (e: unknown) => {
    assert.ok(e instanceof TypeError);
    assert.equal((e.cause as { code?: string }).code, "UND_ERR_BODY_TIMEOUT");
    return true;
  });
});
