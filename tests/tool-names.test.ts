import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { door, key, modelReply } from "./t6-gateway.ts";

const { hop_ } = await import("../src/ssrf.ts");
const { sseEvents } = await import("../src/server-tools.ts");
type Json = Record<string, unknown>;
const model = "claude-sonnet-4-6";
const url = "https://example.com/report.pdf";
const user = { role: "user", content: url };
const extract = { type: "file_extract_20261129", name: "file_extract" };
const browse = { type: "web_browse_20251125", name: "web_browse" };
const legacy = [{ type: "foldrun_extract_20261129", name: "foldrun_extract" }, { type: "foldrun_web_browse_20251125", name: "web_browse" }];
const call = (name: string, id: string, input: Json = { url }) => ({ type: "tool_use", name, id, input });

function provider(t: TestContext, ...blocks: Json[]) {
  const rounds: Json[] = [];
  t.mock.method(hop_, "fetch", async (_: string, init: RequestInit) => {
    const round = JSON.parse(String(init.body));
    rounds.push(round);
    return modelReply(model, blocks.shift() ?? { type: "text", text: "done" }, round.stream === true);
  });
  door.setServerToolRunnersForTests(() => ({
    async search() { throw new Error("unexpected search"); },
    async fetchPage() { throw new Error("unexpected fetch"); },
    async extract({ url }) { return { result: { url, kind: "pdf", format: "pdf", text: "report", truncated: false }, via: "stub" }; },
    async browse({ url }) { return { result: { url, text: "page" }, via: "stub" }; },
  }));
  return rounds;
}

async function post(body: Json, headers = {}, status = 200) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ model, max_tokens: 1024, messages: [user], ...body }))]), {
    url: "/v1/messages", method: "POST", complete: true, headers: { "x-api-key": key, ...headers },
  });
  const res = new door.GatewayResponseForTests();
  const output = text(res.out);
  await door.handleGatewayRequestForTests(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  const raw = await output;
  assert.equal(res.statusCode, status, raw);
  if (status !== 200) return JSON.parse(raw);
  const offered = res.getHeader("foldrun-server-tools")!.split(",");
  if (!body.stream) return { raw, offered, ...JSON.parse(raw) };
  const content: Json[] = [];
  let usage: Json = {};
  for await (const { event, data } of sseEvents(Readable.from([raw]))) {
    if (event === "content_block_start") content.push(data.content_block as Json);
    if (event === "message_delta") usage = data.usage as Json;
  }
  return { raw, offered, content, usage };
}

for (const stream of [false, true]) {
  test(`legacy ${stream ? "SSE" : "JSON"} matches the original response byte for byte`, async (t) => {
    const rounds = provider(t, call("file_extract", "x"), call("web_browse", "b"), call("file_extract", "x2"));
    const { raw, offered } = await post({ stream, tools: legacy.map((tool) => ({ ...tool, max_uses: 1 })) });
    for (const tool of [extract, browse]) assert.ok(offered.includes(tool.type));
    for (const tool of legacy) assert.ok(!offered.includes(tool.type));
    // Raw responses captured at origin/main (5d0c0140), with the model
    // calling the extractor by its then-advertised name, foldrun_extract.
    // The JSON one was re-captured on 20 Dec 2026: the door now asks the
    // provider for a stream and rebuilds the reply, so `content` comes before
    // `stop_reason` (message_start's order); every value is the same.
    const digest = stream ? "389da422b8ced87df2293c96385302e8f0a2cd9b3dc34306927d12d68bb2af00"
                          : "db72639f3f491fc1feac5430f39581df9c7e5a9ed7fabb539d1130e1d1b6c0da";
    assert.equal(createHash("sha256").update(raw).digest("hex"), digest, raw);
    assert.deepEqual((rounds[0].tools as Json[]).map((t) => t.name), ["file_extract", "web_browse"]);
    assert.equal(rounds.length, 4);
  });
}

for (const stream of [false, true]) {
  test(`current names end to end over ${stream ? "SSE" : "JSON"}`, async (t) => {
    const rounds = provider(t, call(extract.name, "x"), call(browse.name, "b"));
    const { content, usage, offered, raw } = await post({ stream, tools: [extract, browse] });
    assert.deepEqual((rounds[0].tools as Json[]).map((t) => t.name), [extract.name, browse.name]);
    assert.deepEqual(content.map((b: Json) => b.name ?? b.type), [
      "file_extract", "file_extract_tool_result", "web_browse", "web_browse_tool_result", "text",
    ]);
    assert.equal(content[1].content.type, "file_extract_result");
    assert.equal(content[3].content.type, "web_browse_result");
    assert.deepEqual(usage.server_tool_use, { web_search_requests: 0, web_fetch_requests: 0, web_browse_requests: 1, file_extract_requests: 1 });
    for (const tool of [extract, browse]) assert.ok(offered.includes(tool.type));
    assert.doesNotMatch(raw + offered.join(), /foldrun_extract|foldrun_web_browse/);
  });
}

test("mixed history shares the resumed limit and restores only the legacy tool", async (t) => {
  const next = "https://example.com/next";
  const rounds = provider(t, call("web_browse", "b", { url: next }), call("file_extract", "again"));
  const history = [
    { type: "server_tool_use", name: "foldrun_extract", id: "x", input: { url } },
    { type: "foldrun_extract_tool_result", tool_use_id: "x", content: { type: "foldrun_extract_result", url, text: `see ${next} here` } },
    { type: "server_tool_use", name: "file_extract", id: "y", input: { url } },
    { type: "file_extract_tool_result", tool_use_id: "y", content: { type: "file_extract_tool_result_error", error_code: "too_large" } },
  ];
  const { content, usage } = await post({ tools: [{ ...extract, max_uses: 2 }, browse], messages: [user, { role: "assistant", content: history }] });
  assert.doesNotMatch(JSON.stringify(rounds), /foldrun_extract|server_tool_use|_tool_result/);
  assert.equal(content[1].content.type, "web_browse_result");
  assert.equal(content[2].name, "foldrun_extract");
  assert.deepEqual(content[3].content, { type: "foldrun_extract_tool_result_error", error_code: "max_uses_exceeded" });
  assert.deepEqual(usage.server_tool_use, { web_search_requests: 0, web_fetch_requests: 0, web_browse_requests: 1, foldrun_extract_requests: 0 });
});

const deferred = { "foldrun-add-tools": "deferred" };
const choice = { type: "tool", name: "foldrun_extract", disable_parallel_tool_use: true };
const change = (type: string) => ({ type, tool: { type: "tool_reference", name: "foldrun_extract" } });
const ref = { type: "tool_reference", tool_name: "foldrun_extract" };
const clientResult = { role: "user", content: [{ type: "tool_result", tool_use_id: "lookup", content: [ref] }] };
const search = "tool_search_tool_regex";

test("a legacy removal in compaction cancels the forced choice and removes the tool from search", async (t) => {
  const rounds = provider(t, call(search, "find", { pattern: "extract" }), call("file_extract", "guess"));
  const messages = [user, { role: "assistant", content: [
    { type: "compaction", content: "summary", tool_changes: [change("tool_addition"), change("tool_removal")] },
  ] }];
  const { content } = await post({ stream: true, messages, tool_choice: choice }, deferred);
  assert.deepEqual(rounds[0].tool_choice, { type: "auto", disable_parallel_tool_use: true });
  assert.doesNotMatch(JSON.stringify(rounds[0].messages), /foldrun_extract/);
  assert.deepEqual(content[1].content.tool_references, []);
  assert.equal(content[2].type, "tool_use");
  assert.equal(rounds.length, 2);
});

test("legacy declarations restore search references without rewriting query or text data", async (t) => {
  const rounds = provider(t, call(search, "find", { pattern: "^file_extract$" }), { type: "text", text: "file_extract" });
  const { content } = await post({ tools: [{ type: search }, { type: legacy[0].type, defer_loading: true }] });
  assert.deepEqual(content[1].content.tool_references, [ref]);
  assert.equal(content[0].input.pattern, "^file_extract$");
  assert.equal(content[2].text, "file_extract");
  assert.equal((rounds[1].tools as Json[])[1].name, "file_extract");
});

for (const [source, history] of [
  ["client reference", clientResult],
  ["server reference", { role: "assistant", content: [
    { type: "server_tool_use", id: "lookup", name: search, input: { pattern: "extract" } },
    { type: "tool_search_tool_result", tool_use_id: "lookup", content: { type: "tool_search_tool_search_result", tool_references: [ref] } },
  ] }],
  ["system addition", { role: "system", content: [{ type: "mid_conv_system", content: [change("tool_addition")] }] }],
] as const) {
  test(`a legacy ${source} loads the current deferred tool`, async (t) => {
    const rounds = provider(t, call("file_extract", "x"));
    const { content } = await post({ stream: true, messages: [user, history] }, deferred);
    assert.doesNotMatch(JSON.stringify(rounds), /foldrun_extract/);
    assert.equal(content[0].name, "foldrun_extract");
    assert.equal(content[1].content.type, "foldrun_extract_result");
  });
}

const client = (name: string) => ({ name, input_schema: { type: "object" } });

async function refused(name: string, body: Json, headers = {}) {
  const { error } = await post(body, headers, 400);
  assert.equal(error.type, "invalid_request_error");
  assert.match(error.message, new RegExp(`(Your tool ${name} has the same name as a foldrun server tool\. Rename it\.|the name ${name} is used by another tool in this request)`));
}

test("legacy requests refuse client tools named after any old or current server tool before sending", async (t) => {
  const rounds = provider(t);
  for (const name of [
    "foldrun_extract", "file_extract", "foldrun_docs", "docs_read", "foldrun_code", "code_run",
    "foldrun_web_browse", "web_browse", "foldrun_web_browse_20251125", "web_browse_20251125",
    "web_search", "web_fetch", "foldrun_review", "foldrun_debate", "advisor", search,
    "tool_search_tool_bm25", "code_execution", "bash_code_execution", "text_editor_code_execution",
  ]) {
    await refused(name, { tools: [client(name), legacy[1]] });
  }
  await refused(choice.name, { tools: [client(choice.name)] });
  await refused(choice.name, { tools: [legacy[0], client(choice.name)] });
  await refused(extract.name, { stream: true, tools: [{ type: legacy[0].type }, client(extract.name)] }, deferred);
  await refused(extract.name, { stream: true, tools: [client(extract.name)], tool_choice: choice }, deferred);
  assert.equal(rounds.length, 0);
});

test("only protocol names trigger refusal, leaving client schemas, inputs and text opaque", async (t) => {
  const own = { ...client(extract.name), description: choice.name, input_schema: { type: "object", properties: { foldrun_extract: { type: "string" } } } };
  const clientCall = call(own.name, "c", { name: choice.name, nested: change("tool_removal") });
  const rounds = provider(t, clientCall);
  const messages = [user, { role: "assistant", content: [clientCall] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: choice.name }] }];
  const { content } = await post({ tools: [own], messages });
  assert.deepEqual((rounds[0].tools as Json[])[0], own);
  assert.deepEqual(content, [clientCall]);
  assert.equal(rounds.length, 1);
});

test("old docs and code names follow the supported versions, generation remains reserved", async () => {
  const { normalizeToolNames } = await import("../src/tool-names.ts");
  const { serverToolsOf } = await import("../src/server-tools.ts");
  for (const [old, name, date] of [
    ["foldrun_docs", "docs_read", "20261130"], ["foldrun_docs", "docs_read", "20261201"], ["foldrun_code", "code_run", "20261201"],
  ]) {
    const body = { tools: [{ type: old + "_" + date, name: old }], tool_choice: { type: "tool", name: old } };
    const names = normalizeToolNames(body)!;
    assert.deepEqual(body.tools, [{ type: name + "_" + date, name }]);
    assert.equal(body.tool_choice.name, name);
    assert.equal(serverToolsOf(body)![0].name, name);
    const result = { type: name + "_tool_result", content: { type: name + "_result" } };
    names.message({ content: [result] });
    assert.deepEqual(result, { type: old + "_tool_result", content: { type: old + "_result" } });
    assert.equal(normalizeToolNames(body), undefined);
  }
  for (const type of ["file_generate_20261129", "foldrun_generate_20261129"]) {
    const body = { tools: [{ type }] };
    assert.equal(normalizeToolNames(body), undefined);
    assert.throws(() => serverToolsOf(body), /not offered/);
  }
});

test("after dropping the tools, replay still lowers both old result types and their nested content", async (t) => {
  const rounds = provider(t);
  const history = [
    { type: "server_tool_use", name: "web_browse", id: "b", input: { url } },
    { type: "foldrun_web_browse_tool_result", tool_use_id: "b", content: { type: "foldrun_web_browse_result", url, text: "old page" } },
    { type: "server_tool_use", name: "foldrun_extract", id: "x", input: { url } },
    { type: "foldrun_extract_tool_result", tool_use_id: "x", content: { type: "foldrun_extract_tool_result_error", error_code: "too_large" } },
  ];
  await post({ messages: [user, { role: "assistant", content: history }, user] });
  const blocks = (rounds[0].messages as Json[]).flatMap((m) => Array.isArray(m.content) ? m.content : []);
  assert.deepEqual(blocks.filter((b) => b.type === "tool_use").map((b) => b.name), ["web_browse", "file_extract"]);
  const results = blocks.filter((b) => b.type === "tool_result");
  assert.match(results[0].content, /old page/);
  assert.equal(results[1].is_error, true);
  assert.match(results[1].content, /too_large/);
});

test("legacy references refuse inline client definitions in system messages and compaction", async (t) => {
  const rounds = provider(t);
  const definition = { type: "custom", ...client("docs_read") };
  const addition = { type: "tool_addition", tool: { type: "tool_definition", definition } };
  const history = { type: "compaction", content: "summary", tool_changes: [addition, change("tool_removal")] };
  for (const message of [
    { role: "assistant", content: [history] },
    { role: "system", content: [{ type: "tool_addition", tool: definition }] },
    { role: "system", clear_at: "next_user_message", content: [{ type: "mid_conv_system", content: [addition] }] },
  ]) {
    await refused(definition.name, { stream: true, messages: [user, clientResult, message, user] }, deferred);
  }
  const inline = { type: "tool_addition", tool: { type: "tool_definition", tool: client(choice.name) } };
  await refused(choice.name, { tools: legacy, messages: [user, { role: "system", content: [inline] }] });
  assert.equal(rounds.length, 0);
});

test("a call handed back with server tools disabled still allows the next forced choice", async (t) => {
  const rounds = provider(t, call(extract.name, "past"), call(extract.name, "now"));
  const tools = [legacy[0]];
  const past = await post({ tools }, { "foldrun-server-tools": "none" });
  assert.deepEqual(past.content, [call(choice.name, "past")]);
  const messages = [user, { role: "assistant", content: past.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "past", content: "done" }] }];
  const { content } = await post({ tools, messages, tool_choice: choice });
  assert.equal((rounds[1].tools as Json[])[0].name, extract.name);
  assert.deepEqual(rounds[1].tool_choice, { ...choice, name: extract.name });
  assert.equal(content[1].type, "foldrun_extract_tool_result");
});

test("legacy history alone refuses a colliding client even when the declaration is current", async (t) => {
  const rounds = provider(t);
  const messages = [user, { role: "assistant", content: [
    { type: "server_tool_use", id: "past", name: choice.name, input: { url } },
    { type: "foldrun_extract_tool_result", tool_use_id: "past", content: { type: "foldrun_extract_result", url, text: "past" } },
  ] }, user];
  await refused("code_run", { tools: [extract, client("code_run")], messages });
  assert.equal(rounds.length, 0);
});
