import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { answer, door, followUp, key, modelReply, prompt, queries, reads, replayAnswer, retainedTools, sent } from "./t6-gateway.ts";

const { hop_ } = await import("../src/ssrf.ts");
const { sseEvents } = await import("../src/server-tools.ts");
const { callsInDays, dayOf } = await import("../src/model-usage.ts");
type Json = Record<string, unknown>;
const header = { "foldrun-add-tools": "deferred" };
const model = "claude-sonnet-4-6";
const client = (name: string) => ({ name, input_schema: { type: "object", properties: {} } });
const tools = [client("ToolSearch"), { ...client("mcp__notes"), defer_loading: true }];
const user = { role: "user", content: "hello" };
const base = { model, stream: true, max_tokens: 1024, tools, messages: [user] };
const rounds = () => sent.map((raw) => JSON.parse(raw.toString()));
const names = (round: Json) => (round.tools as Json[]).map((t) => t.name);
const search = "tool_search_tool_regex";
const change = (type: string, name = "web_search") => ({ type, tool: { type: "tool_reference", name } });
const add = change("tool_addition"), remove = change("tool_removal");
const system = (...content: Json[]) => ({ role: "system", content });
const compact = (...tool_changes: Json[]) => ({ role: "assistant", content: [{ type: "compaction", content: "summary", tool_changes }] });
const reference = (tool_name: string) => ({ role: "user", content: [
  { type: "tool_result", tool_use_id: "lookup", content: [{ type: "tool_reference", tool_name }] },
] });

const webCall = { type: "tool_use", name: "web_search", input: { query: "X" }, id: "call" };
function script(t: TestContext, ...blocks: Json[]) {
  t.mock.method(hop_, "fetch", async (_: string, init: RequestInit) => {
    sent.push(init.body as Buffer);
    return modelReply(model, blocks[sent.length - 1] ?? { type: "text", text: "done" });
  });
}

async function post(body: Json, headers: Json = header, url = "/v1/messages", status = 200) {
  sent.length = queries.length = reads.length = 0;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    url, method: "POST", complete: true, headers: { "x-api-key": key, "user-agent": "claude-cli/2.1.348", ...headers },
  });
  const res = new door.GatewayResponseForTests();
  const output = text(res.out);
  await door.handleGatewayRequestForTests(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  const reply = await output;
  assert.equal(res.statusCode, status, reply);
  const blocks: Json[] = [];
  let usage: Json = {};
  for await (const { event, data } of sseEvents(Readable.from([reply]))) {
    if (event === "content_block_start") blocks.push(data.content_block as Json);
    if (event === "content_block_delta") {
      const delta = data.delta as Json, block = blocks[Number(data.index)];
      if (delta.type === "input_json_delta") block.input = JSON.parse(String(delta.partial_json));
      if (delta.type === "text_delta") block.text = delta.text;
    }
    if (event === "message_delta") usage = data.usage as Json;
  }
  return { reply, blocks, usage };
}

test("only streamed Messages opt in, and server-tools none takes precedence", async () => {
  for (const headers of [{}, { "foldrun-add-tools": "yes" }, { ...header, "foldrun-server-tools": "none" }]) {
    await post(base, headers);
    assert.deepEqual(rounds()[0].tools, tools);
  }
  for (const url of ["/v1/messages", "/v1/messages/count_tokens"]) {
    for (const stream of url.endsWith("count_tokens") ? [false, true] : [false, undefined]) {
      const body = { ...base, stream };
      await post(body, {}, url);
      const direct = [...sent];
      await post(body, header, url);
      assert.deepEqual(sent, direct);
    }
  }
});

test("search, call, replay and metering match explicitly declared server tools", async (t) => {
  const billing = (await import("../src/billing.ts")).billing();
  const previous = billing.toolPrice;
  billing.toolPrice = (name) => name === "web_search" ? 0.01 : 0;
  t.after(() => { billing.toolPrice = previous; });
  const day = dayOf(new Date());
  const rows = () => callsInDays("t6", day, day);
  const messages = [{ ...user, content: prompt }];
  const run = async (body: Json, headers: Json) => {
    const before = new Set((await rows()).map((r) => r.id));
    const { blocks, usage } = await post(body, headers);
    assert.deepEqual(queries, ["X"]);
    assert.deepEqual(reads, ["foldrun"]);
    assert.ok(retainedTools(blocks));
    assert.equal(blocks.at(-1)?.text, answer);
    assert.equal(usage.input_tokens, 40);
    const charges = (await rows()).filter((r) => !before.has(r.id)).map(({ model, costUsd, status }) => ({ model, costUsd, status }));
    assert.deepEqual(charges.map((r) => r.model), [model, model, "tool:web_search", model, model]);
    return { blocks, charges };
  };
  const explicit = [{ type: search, name: search }, { type: "web_search_20250305", name: "web_search", defer_loading: true }, { type: "docs_read_20261201", name: "docs_read", defer_loading: true }];
  const control = await run({ ...base, messages, tools: [...tools, ...explicit] }, {});
  const { blocks, charges } = await run({ ...base, messages }, header);
  assert.deepEqual(charges, control.charges);
  const first = ["ToolSearch", search], loaded = [...first, "web_search", "docs_read"];
  assert.deepEqual(rounds().map(names), [first, loaded, loaded, loaded]);
  const replay = await post({ ...base, messages: [...messages, { role: "assistant", content: blocks }, { ...user, content: followUp }] });
  assert.ok(replay.reply.includes(replayAnswer));
  assert.deepEqual(rounds().map(names), [loaded]);
  assert.deepEqual(queries, []);
  assert.deepEqual(reads, []);
});

test("client references, existing search and explicit versions survive injection", async () => {
  const own = client("docs_read");
  await post({ ...base, tools: [...tools, own, { type: "web_search_20260318", name: "web_search", max_uses: 1 }, { type: "tool_search_tool_bm25", name: "tool_search_tool_bm25" }],
    messages: [user, reference("mcp__notes")] });
  assert.deepEqual(names(rounds()[0]), ["ToolSearch", "docs_read", "web_search", "tool_search_tool_bm25", "mcp__notes"]);
  assert.deepEqual(rounds()[0].tools[1], own);
});

test("compaction and system changes apply in order, including a later reference and forced parallel setting", async (t) => {
  script(t, webCall);
  const forced = { type: "tool", name: "web_search", disable_parallel_tool_use: true };
  const auto = { type: "auto", disable_parallel_tool_use: true };
  for (const [messages, runs] of [
    [[compact(add, remove), user], false], [[compact(remove, add), user], true],
    [[compact(add), user, system(remove)], false], [[compact(remove), user, system(add)], true],
    [[user, system(remove), reference("web_search")], true],
  ] as const) {
    const { blocks } = await post({ ...base, messages });
    assert.deepEqual(queries, runs ? ["X"] : []);
    assert.equal(blocks[0].type, runs ? "server_tool_use" : "tool_use");
    assert.deepEqual(rounds()[0].messages, messages);
  }
  await post({ ...base, tool_choice: forced });
  assert.deepEqual(rounds().map((r) => r.tool_choice), [forced, auto]);
  await post({ ...base, messages: [user, system(remove)], tool_choice: forced });
  assert.deepEqual(rounds()[0].tool_choice, auto);
  assert.deepEqual(queries, []);
});

test("inline client definitions win through removal and re-addition, including on translated requests", async () => {
  const definition = client("web_search");
  const declare = { type: "tool_addition", tool: { type: "tool_definition", definition } };
  const messages = [compact(declare), user, system(remove, add)];
  for (const target of [model, "deepseek/deepseek-v4"]) {
    await post({ ...base, model: target, messages, tools: [...tools, client(search)] });
    const r = rounds()[0];
    assert.ok(names(r).includes("tool_search_tool_bm25"));
    assert.deepEqual(r.tools.filter((t: Json) => t.name === definition.name), target === model ? [] : [definition]);
  }
  const invalid = { ...declare, tool: { type: "tool_definition", definition: { name: "web_search", type: "web_search_20260318" } } };
  await post({ ...base, messages: [compact(invalid), user] }, header, "/v1/messages", 400);
  assert.equal(sent.length, 0);
});

test("a search sees the account's advertised tools except removed and caller-owned names", async (t) => {
  const { writeFlagFile, resetFlagCache } = await import("../src/flags.ts");
  script(t, { type: "tool_use", name: search, id: "find", input: { pattern: ".*", limit: 20 } }, webCall);
  for (const enabled of [true, false]) {
    writeFlagFile([{ flag: "code-run", tenant: "t6", enabled, rollout: null, updatedBy: "test", updatedAt: new Date().toISOString() }]);
    resetFlagCache();
    const own = client("web_search");
    const messages = [user, system(change("tool_removal", "web_fetch"))];
    const { blocks } = await post({ ...base, tools: [own], messages });
    const found = (blocks[1].content as Json).tool_references as Json[];
    // code_run is retired (owner, 26 Dec 2026); code_execution is a caller-run
    // tool, never a deferred foldrun one, so the code-run flag no longer adds a
    // name to this list either way.
    assert.deepEqual(found.map((t) => t.tool_name), [
      "web_browse", "model_debate", "code_review", "file_extract", "file_generate", "docs_read",
    ]);
    assert.equal(blocks[2].type, "tool_use");
    assert.deepEqual(queries, []);
    assert.deepEqual(rounds()[0].tools[0], own);
  }
});

test("expired notices and tool input cannot load a guessed paid tool", async (t) => {
  script(t, webCall);
  const temporary = { ...system({ type: "mid_conv_system", content: [add] }), clear_at: "next_user_message" };
  const data = { role: "assistant", content: [{ type: "tool_use", name: "Read", id: "read", input: add }] };
  const messages = [user, temporary, data, user];
  for (const target of [model, "deepseek/deepseek-v4"]) {
    const { blocks } = await post({ ...base, messages, model: target });
    assert.deepEqual(queries, []);
    assert.equal(blocks[0].type, "tool_use");
    const r = rounds()[0];
    if (target === model) {
      assert.deepEqual(r.messages, messages);
      assert.equal(r.tools.find((t: Json) => t.name === "web_search").defer_loading, true);
    } else assert.ok(!names(r).includes("web_search"));
  }
});

test("invalid streamed bodies are refused before a round", async () => {
  for (const invalid of [{ tools: {} }, { tools: [null] }, { messages: [{ role: "user", content: null }] }]) {
    await post({ ...base, ...invalid }, header, "/v1/messages", 400);
    assert.equal(sent.length, 0);
  }
});

test("loaded tools stay searchable after unrelated removals and expired notices", async (t) => {
  script(t, { type: "tool_use", name: search, id: "find", input: { pattern: "^web_search$" } });
  const unrelated = system(change("tool_removal", "web_fetch"));
  for (const messages of [
    [user, reference("web_search"), unrelated],
    [user, reference("web_search"), { ...unrelated, clear_at: "next_user_message" }, user],
    [user, system(add), unrelated],
  ]) {
    const { blocks } = await post({ ...base, messages });
    assert.deepEqual((blocks[1].content as Json).tool_references, [{ type: "tool_reference", tool_name: "web_search" }]);
    for (const round of rounds()) assert.equal(names(round).filter((name) => name === "web_search").length, 1);
  }
});

test("native replay keeps the removed regex schema while only BM25 can run", async (t) => {
  const bm25 = "tool_search_tool_bm25";
  script(t, { type: "tool_use", name: bm25, id: "find", input: { query: "web_search" } },
    { type: "tool_use", name: search, id: "removed", input: { pattern: ".*" } });
  const messages = [user, system(change("tool_removal", search))];
  const { blocks } = await post({ ...base, tools: [{ type: search, name: search }], messages });
  assert.deepEqual(blocks.map((b) => b.type), ["server_tool_use", "tool_search_tool_result", "tool_use"]);
  assert.deepEqual(rounds()[0].messages, messages);
  for (const round of rounds()) {
    const regex = round.tools.find((t: Json) => t.name === search);
    assert.deepEqual(regex?.input_schema.required, ["pattern"]);
    assert.equal(regex.type, undefined);
    assert.ok(names(round).includes(bm25));
  }
});

test("translated requests reject malformed nested system blocks before a round", async () => {
  for (const part of [null, "text", []]) {
    const messages = [user, system({ type: "mid_conv_system", content: [part] })];
    await post({ ...base, model: "deepseek/deepseek-v4", messages }, header, "/v1/messages", 400);
    assert.equal(sent.length, 0);
  }
});

test("an inline definition takes ownership of a translated MCP alias", async t => {
  const name = "mcp__docs__lookup";
  const definition = client(name);
  const declare = { type: "tool_addition", tool: { type: "tool_definition", definition } };
  script(t, { type: "tool_use", name, id: "call", input: {} });
  const { blocks } = await post({ ...base, model: "deepseek/deepseek-v4", messages: [user, system(declare)],
    mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example/api" }],
    tools: [{ type: "mcp_toolset", mcp_server_name: "docs", tools: [{ ...client("lookup"), description: "Remote" }] }],
  }, { ...header, "anthropic-beta": "mcp-client-2026-11-21" });
  assert.equal(sent.length, 1);
  assert.deepEqual(blocks.map(b => [b.type, b.name]), [["tool_use", name]]);
});

test("MCP additions load only the referenced deferred aliases", async t => {
  script(t);
  for (const tool of [{ type: "mcp_tool_reference", server_name: "docs", name: "lookup" },
    { type: "mcp_toolset_reference", server_name: "docs" }]) {
    await post({ ...base, model: "deepseek/deepseek-v4", messages: [user, system({ type: "tool_addition", tool })],
      mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example/api" }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "docs", default_config: { defer_loading: true },
        tools: [client("lookup"), client("read")] }],
    }, { ...header, "anthropic-beta": "mcp-client-2026-11-21" });
    const offered = names(rounds()[0]);
    assert.ok(offered.includes("mcp__docs__lookup"));
    assert.equal(offered.includes("mcp__docs__read"), tool.type === "mcp_toolset_reference");
  }
});

for (const stream of [false, true]) for (const tool of [
  { type: "mcp_tool_reference", server_name: "docs", name: "lookup" },
  { type: "mcp_toolset_reference", server_name: "docs" },
]) test(`deferred MCP addition without search (${tool.type}, stream=${stream})`, async t => {
  const calls: string[] = [];
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    if (url === "https://mcp.example/api") {
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const { method, id, params } = JSON.parse(String(init.body));
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call") calls.push(params.name);
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1" } }
        : { content: [{ type: "text", text: "found" }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    sent.push(init.body as Buffer);
    return modelReply(model, sent.length === 1 ? { type: "tool_use", name: "mcp__docs__lookup", id: "call", input: {} }
      : { type: "text", text: "done" }, stream);
  });
  const { reply, blocks } = await post({ ...base, stream, model: "deepseek/deepseek-v4",
    messages: [user, system({ type: "tool_addition", tool })],
    mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example/api" }],
    tools: [{ type: "mcp_toolset", mcp_server_name: "docs", default_config: { defer_loading: true },
      tools: [client("lookup"), client("read")] }],
  }, { "anthropic-beta": "mcp-client-2026-11-21" });
  assert.deepEqual(calls, ["lookup"]);
  assert.deepEqual((stream ? blocks : JSON.parse(reply).content).map(b => b.type), ["mcp_tool_use", "mcp_tool_result", "text"]);
  const active = rounds()[0].tools.filter((t: Json) => !t.defer_loading).map((t: Json) => t.name);
  assert.deepEqual(active, tool.type === "mcp_tool_reference" ? ["mcp__docs__lookup"] : ["mcp__docs__lookup", "mcp__docs__read"]);
});

test("MCP removals withdraw only the referenced aliases and prevent guessed calls", async t => {
  const name = "mcp__docs__lookup";
  script(t, { type: "tool_use", name, id: "call", input: {} });
  for (const tool of [{ type: "mcp_tool_reference", server_name: "docs", name: "lookup" },
    { type: "mcp_toolset_reference", server_name: "docs" }]) {
    const { blocks } = await post({ ...base, model: "deepseek/deepseek-v4", messages: [user, system({ type: "tool_removal", tool })],
      mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example/api" }],
      tools: [client("lookup"), { type: "mcp_toolset", mcp_server_name: "docs", tools: [client("lookup"), client("read")] }],
    }, { ...header, "anthropic-beta": "mcp-client-2026-11-21" });
    assert.equal(sent.length, 1);
    assert.deepEqual(blocks.map(b => [b.type, b.name]), [["tool_use", name]]);
    const offered = names(rounds()[0]);
    assert.ok(offered.includes("lookup") && !offered.includes(name));
    assert.equal(offered.includes("mcp__docs__read"), tool.type === "mcp_tool_reference");
  }
});

for (const stream of [false, true]) test(`MCP removal without deferred opt-in (stream=${stream})`, async t => {
  const name = "mcp__docs__lookup";
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    sent.push(init.body as Buffer);
    if (url.startsWith("https://mcp.example")) return new Response(null, { status: 403 });
    return modelReply(model, sent.length === 1 ? { type: "tool_use", name, id: "call", input: {} } : { type: "text", text: "done" }, stream);
  });
  const tool = { type: "mcp_tool_reference", server_name: "docs", name: "lookup" };
  const { reply, blocks } = await post({ ...base, stream, model: "deepseek/deepseek-v4",
    messages: [user, system({ type: "tool_removal", tool })],
    mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example/api" }],
    tools: [{ type: "mcp_toolset", mcp_server_name: "docs", tools: [client("lookup"), client("read")] }],
  }, { "anthropic-beta": "mcp-client-2026-11-21" });
  assert.deepEqual(names(rounds()[0]), ["mcp__docs__read"]);
  assert.doesNotMatch(sent[0].toString(), /mcp_tool_reference/);
  assert.equal(sent.length, 1);
  assert.deepEqual((stream ? blocks : JSON.parse(reply).content).map(b => [b.type, b.name]), [["tool_use", name]]);
});

test("cached MCP toolset addition places one breakpoint on the last native reference", async () => {
  const tool = { type: "mcp_toolset_reference", server_name: "docs" };
  const cache_control = { type: "ephemeral" };
  await post({ ...base, messages: [user, system({ type: "tool_addition", tool, cache_control })],
    mcp_servers: [{ type: "url", name: "docs", url: "https://mcp.example/api" }],
    tools: [{ type: "mcp_toolset", mcp_server_name: "docs", tools: ["a", "b", "c", "d", "e"].map(client) }],
  }, { ...header, "anthropic-beta": "mcp-client-2026-11-21" });
  const refs = rounds()[0].messages.at(-1).content;
  assert.deepEqual(refs.map(b => b.cache_control), [undefined, undefined, undefined, undefined, cache_control]);
});

test("MCP image history survives dropping the servers and toolsets", async () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
  const history = { role: "assistant", content: [
    { type: "mcp_tool_use", server_name: "docs", name: "lookup", id: "call", input: {} },
    { type: "mcp_tool_result", tool_use_id: "call", is_error: false, content: [image] },
  ] };
  await post({ ...base, model: "claude-opus-5-5", tools: [], messages: [user, history, user] }, { "anthropic-beta": "mcp-client-2026-11-21" });
  const result = rounds()[0].messages.flatMap(m => m.content).find(b => b.type === "tool_result");
  assert.deepEqual(result.content, [image]);
});
