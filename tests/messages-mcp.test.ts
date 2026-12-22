// https://platform.claude.com/docs/en/agents-and-tools/mcp-connector
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference
import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpPlan, openMcp, McpRequestError } from "../src/messages-mcp.ts";
import { lowerMessages, lowerRequest, runServerToolLoop, runServerToolLoopStream, serverToolsOf, toolSet } from "../src/server-tools.ts";
import { hop_ } from "../src/ssrf.ts";
import dns from "node:dns";
import net from "node:net";
import { searchTools } from "../src/tool-search.ts";
import { addTools } from "../src/add-tools.ts";

const beta = "mcp-client-2026-11-21";
const token = "sensitive-example-token";
const server = { type: "url", name: "calendar", url: "https://mcp.example/api", authorization_token: token };
const set = { type: "mcp_toolset", mcp_server_name: server.name };
const messages = [{ role: "user", content: "What is on today?" }];
const request = (config = {}) => ({ model: "claude-opus-5-5", mcp_servers: [server], tools: [{ ...set, ...config }], messages });
const definition = { name: "read", description: "List events", input_schema: { type: "object" } };
const use = { type: "tool_use", name: "mcp__calendar__read", id: "call1", input: { day: "today" } };
const text = { type: "text", text: "A meeting" };

test("MCP connector validation, one toolset per HTTPS server, beta and config fields", () => {
  for (const header of ["", "mcp-client-2025-04-04", beta + ",mcp-client-2025-11-20",
    beta + ",mcp-client-2026-09-15", "mcp-client-2026-09-15,mcp-client-2025-11-20"]) {
    assert.throws(() => mcpPlan(request(), header), McpRequestError);
  }
  for (const bad of [
    { ...request(), tools: [] }, { ...request(), tools: [set, set] }, { ...request(), mcp_servers: [server, server] },
    request({ mcp_server_name: "missing" }), request({ strict: true }), request({ allowed_callers: ["direct"] }),
    request({ configs: { read: { enabled: 0 } } }), request({ default_config: { defer_loading: "true" } }),
    ...["http://example.com", "https://localhost", "https://[::1]", "https://169.254.169.254", "https://a:b@example.org"].map(url =>
      ({ ...request(), mcp_servers: [{ ...server, url }] })),
  ]) assert.throws(() => mcpPlan(bad, beta), McpRequestError);
  assert.throws(() => mcpPlan(request({ tools: [definition] }), "mcp-client-2025-11-20"), McpRequestError);
});

test("expired inline MCP definitions leave neither visible tools nor runners", async t => {
  for (const expired of [true, false]) {
    const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: { ...set, tools: [definition] } } };
    const system = { role: "system", clear_at: "next_user_message", content: [addition] };
    const body = { ...request(), tools: [], messages: [...messages, system, ...(expired ? messages : [])] };
    const mcp = await openMcp(body, mcpPlan(body, beta + ",inline-tools-2026-09-15")!, new AbortController().signal);
    t.after(() => mcp.close());
    const resolved = addTools(body, undefined, false, mcp.calls);
    const expected = expired ? [] : [use.name];
    assert.deepEqual({ visible: resolved.request.tools.map(tool => tool.name), runners: [...mcp.calls.keys()] },
      { visible: expected, runners: expected });
  }
});

test("MCP planning rejects malformed tools before normalization", () => {
  for (const tools of [{}, null, [null]]) {
    assert.throws(() => mcpPlan({ messages, mcp_servers: [], tools }, beta), McpRequestError);
  }
});

test("inline MCP definitions require the September 2026 beta or later", () => {
  const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: set } };
  const body = { ...request(), tools: [], messages: [...messages, { role: "system", content: [addition] }] };
  const original = "mcp-client-2025-11-20";
  assert.ok(mcpPlan(request(), original));
  assert.ok(mcpPlan(body, "mcp-client-2026-09-15,inline-tools-2026-09-15"));
  assert.throws(() => mcpPlan(body, original + ",inline-tools-2026-09-15"), McpRequestError);
});

for (const header of ["mcp-client-2026-09-15", beta]) test("inline MCP needs inline-tools alongside " + header, () => {
  const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: set } };
  const body = { ...request(), tools: [], messages: [...messages, { role: "system", content: [addition] }] };
  assert.throws(() => mcpPlan(body, header), /inline-tools-2026-09-15/);
  assert.ok(mcpPlan(body, header + ", inline-tools-2026-09-15"));
});

test("removing explicit search and adding a deferred MCP tool sends one eager definition", async t => {
  const search = { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" };
  const body = request({ tools: [definition], default_config: { defer_loading: true } });
  body.tools.push(search);
  body.messages = [...messages, { role: "system", content: [
    { type: "tool_removal", tool: { type: "tool_reference", name: search.name } },
    { type: "tool_addition", tool: { type: "mcp_tool_reference", server_name: server.name, name: definition.name } },
  ] }];
  const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
  t.after(() => mcp.close());
  const resolved = addTools(body, undefined, false, mcp.calls);
  const lowered = lowerRequest(resolved.request, resolved.configs, mcp);
  assert.deepEqual(lowered.tools.map(tool => tool.name), [use.name]);
  assert.equal(lowered.tools[0].defer_loading, undefined);
});

test("MCP toolset allowlist, unknown names, deferred search, explicit pin and replay", async () => {
  const tools = [definition, { ...definition, name: "other" }, { ...definition, name: "delete" }];
  for (const pinned of [true, false]) {
    const body = request({ ...(pinned && { tools }), default_config: { enabled: false, defer_loading: true },
      configs: { read: { enabled: true, defer_loading: false }, other: { enabled: true }, unknown: { enabled: true } } });
    if (!pinned) body.messages = [...messages, { role: "assistant", content: [{ type: "mcp_tool_listing", mcp_server_name: server.name, tools }] }];
    body.tools.push({ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" });
    const mcp = await openMcp(body, mcpPlan(body, "mcp-client-2026-09-15")!, new AbortController().signal);
    const result = toolSet(body, serverToolsOf(body)!);
    assert.deepEqual(result.tools.map(t => t.name), [use.name, "tool_search_tool_regex"]);
    assert.deepEqual([...result.deferred.keys()], ["mcp__calendar__other"]);
    assert.equal(mcp.calls.size, 2);
    assert.deepEqual(mcp.listings, []);
    await mcp.close();
  }
});

async function streamRounds(body: ReturnType<typeof request>, mcp: Awaited<ReturnType<typeof openMcp>>, sent: Record<string, unknown>[], partial_json: string) {
  let output = "";
  await runServerToolLoopStream(body, [], async b => {
    sent.push(structuredClone(b));
    const first = sent.length === 1;
    const events = [{ type: "message_start", message: { content: [] } },
      { type: "content_block_start", index: 0, content_block: first ? { ...use, input: {} } : text },
      ...(first ? [{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } }] : []),
      { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn" } }, { type: "message_stop" }];
    return { status: 200, headers: {}, chunks: [Buffer.from(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""))] };
  }, {}, { start() {}, write(s) { output += s; } }, { mcp });
  const starts = output.split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6))).filter(e => e.type === "content_block_start");
  return starts;
}

// Only the socket is replaced. The agent SDK, transport negotiation, egress guard,
// JSON-RPC, response cap, both model loops and replay run as in the gateway.
for (const sse of [false, true]) test("MCP connector over " + (sse ? "legacy SSE, streaming Messages" : "Streamable HTTP, JSON Messages"), async t => {
  const methods: string[] = [];
  let stream: ReadableStreamDefaultController<Uint8Array>;
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit, _cert, _bound, _count, publicOnly) => {
    assert.equal(publicOnly, true);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + token);
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal);
    if (sse && url === server.url && init.method === "POST") return new Response(null, { status: 405 });
    if (init.method === "GET") {
      if (!sse) return new Response(null, { status: 405 });
      return new Response(new ReadableStream({ start(c) {
        stream = c;
        c.enqueue(Buffer.from("event: endpoint\ndata: /send\n\n"));
      } }), { headers: { "content-type": "text/event-stream" } });
    }
    assert.equal(url, sse ? "https://mcp.example/send" : server.url);
    const { method, id, params } = JSON.parse(String(init.body));
    methods.push(method);
    if (id === undefined) return new Response(null, { status: 202 });
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : method === "tools/list" ? { tools: ["read", "delete"].map(name => ({ name, description: "List events", inputSchema: { type: "object" } })) }
      : params.arguments.image ? { isError: !!params.arguments.fail, content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] }
      : { content: [params.arguments.reflect ? { type: "text", text: token } : text] };
    if (method === "tools/call") assert.equal(params.name, "read");
    const rpc = { jsonrpc: "2.0", id, result };
    if (!sse) return Response.json(rpc);
    stream.enqueue(Buffer.from("event: message\ndata: " + JSON.stringify(rpc) + "\n\n"));
    return new Response(null, { status: 202 });
  });
  const body = request({ configs: { delete: { enabled: false } } });
  const mcp = await openMcp(body, mcpPlan(body, "other-beta," + (sse ? beta : "mcp-client-2025-11-20"))!, new AbortController().signal);
  t.after(() => mcp.close());
  assert.deepEqual(body.tools.map(t => t.name), [use.name]);
  const sent = [];
  let blocks;
  if (!sse) {
    const r = await runServerToolLoop(body, [], async b => {
      sent.push(structuredClone(b));
      const msg = sent.length === 1 ? { content: [use], stop_reason: "tool_use" } : { content: [text], stop_reason: "end_turn" };
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(msg)) };
    }, {}, { mcp });
    blocks = r.body.content;
  } else {
    const starts = await streamRounds(body, mcp, sent, JSON.stringify(use.input));
    assert.deepEqual(starts.map(x => x.index), [0,1,2,3]);
    assert.equal(starts[0].content_block.type, "mcp_tool_listing");
    blocks = starts.slice(1).map(x => x.content_block);
  }
  assert.equal(sent.length, 2);
  assert.doesNotMatch(JSON.stringify(sent), /sensitive-example-token|mcp_servers|mcp_toolset|mcp\.example/);
  assert.deepEqual(sent[1].messages.at(-1).content[0].content, [text]);
  assert.match(blocks[0].id, /^mcptoolu_/);
  assert.deepEqual(blocks[0], { type: "mcp_tool_use", id: blocks[0].id, server_name: server.name, name: "read", input: sse ? {} : use.input });
  assert.deepEqual(blocks[1], { type: "mcp_tool_result", tool_use_id: blocks[0].id, content: [text], is_error: false });
  assert.equal(lowerMessages([{ role: "assistant", content: blocks }])[0].content[0].id, use.id);
  assert.deepEqual(methods, ["initialize","notifications/initialized","tools/list","tools/call"]);
  const reflected = await mcp.calls.get(use.name)!.run({ reflect: true });
  assert.equal(reflected.isError, true);
  assert.ok(!JSON.stringify(reflected).includes(token));
  const image = await mcp.calls.get(use.name)!.run({ image: true });
  assert.equal(image.block.content[0].type, sse ? "image" : "text");
  const failed = await mcp.calls.get(use.name)!.run({ image: true, fail: true });
  assert.equal(failed.block.is_error, true);
  assert.equal(failed.block.content[0].type, "text");
  await mcp.close();
  methods.length = 0;
  const pinned = request({ tools: [definition] });
  const second = await openMcp(pinned, mcpPlan(pinned, beta)!, new AbortController().signal);
  t.after(() => second.close());
  assert.deepEqual(methods, []);
  const answer = await second.calls.get(use.name)!.run(use.input);
  assert.deepEqual(answer.block.content, [text]);
  assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/call"]);
});

test("MCP connector refuses redirects, oversized replies and cancelled discovery without revealing credentials", async t => {
  let attempts = 0;
  t.mock.method(hop_, "fetch", async () => {
    attempts++;
    if (attempts === 1) return new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" + token } });
    return new Response(token, { headers: { "content-type": "application/json", "content-length": "5000000" } });
  });
  for (const signal of [new AbortController().signal, new AbortController().signal, AbortSignal.abort()]) {
    const body = request();
    await assert.rejects(openMcp(body, mcpPlan(body, beta)!, signal), e => e instanceof McpRequestError && !e.message.includes(token));
  }
  assert.equal(attempts, 2);
});

test("MCP connector isolates identical tool names and credentials across servers", async t => {
  const other = { type: "url", name: "another", url: "https://other.example/mcp" };
  const body = { ...request(), mcp_servers: [server, other], tools: [set, { ...set, mcp_server_name: other.name }] };
  const called: string[] = [];
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), url === server.url ? "Bearer " + token : null);
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === "tools/call") called.push(url);
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "read", inputSchema: { type: "object" } }] } : { content: [text] };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
  t.after(() => mcp.close());
  assert.deepEqual([...mcp.calls.keys()], [use.name, "mcp__another__read"]);
  assert.deepEqual(mcp.listings.map(b => b.mcp_server_name), ["calendar", "another"]);
  await mcp.calls.get("mcp__another__read")!.run({});
  assert.deepEqual(called, [other.url]);
});

function mockCatalogue(t: import("node:test").TestContext, names: string[]) {
  const called: string[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { method, params, id } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === "tools/call") called.push(params.name);
    const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : method === "tools/list" ? { tools: names.map(name => ({ name, inputSchema: { type: "object" } })) }
      : params.arguments.empty ? { content: [] }
      : { content: [{ type: "text", text: params.arguments.reply ?? text.text }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return called;
}

test("discovered and pinned MCP tools use provider aliases but send raw names", async t => {
  const names = ["events.read", "x".repeat(70)];
  const called = mockCatalogue(t, names);
  for (const pinned of [false, true]) {
    const body = request(pinned ? { tools: names.map(name => ({ ...definition, name })) } : {});
    const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
    t.after(() => mcp.close());
    for (const { name } of body.tools) {
      assert.match(name, /^[a-zA-Z0-9_-]{1,64}$/);
      assert.equal((await mcp.calls.get(name)!.run({})).isError, false);
    }
  }
  assert.deepEqual(called, [...names, ...names]);
});

test("MCP credentials may coincide with tool names, protocol fields and pinned data", async t => {
  mockCatalogue(t, ["read"]);
  for (const authorization_token of ["read", "text", "input_schema", token]) {
    const body = request(authorization_token === token ? { tools: [{ ...definition, description: token }] } : {});
    body.mcp_servers = [{ ...server, authorization_token }];
    const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
    t.after(() => mcp.close());
    const call = mcp.calls.get(use.name)!;
    assert.equal((await call.run({ reply: "Already read the text" })).text, "Already read the text");
    assert.equal((await call.run({ reply: "Authorization: Bearer " + authorization_token })).isError, true);
  }
});

test("pinned and replayed definitions normalize missing and null descriptions", async () => {
  const tools = [{ name: "read", input_schema: definition.input_schema }, { ...definition, name: "other", description: null }];
  for (const pinned of [true, false]) {
    const body = pinned ? request({ tools }) : { ...request(), messages: [...messages,
      { role: "assistant", content: [{ type: "mcp_tool_listing", mcp_server_name: server.name, tools }] }] };
    const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
    assert.deepEqual(body.tools.map(t => t.description), ["", ""]);
    await mcp.close();
  }
  assert.throws(() => mcpPlan(request({ tools: [{ ...definition, description: 3 }] }), beta), McpRequestError);
});

test("null MCP options use unauthenticated discovery and default settings", async t => {
  mockCatalogue(t, ["read"]);
  const body = { ...request({ configs: null, cache_control: null, tools: null }), mcp_servers: [{ ...server, authorization_token: null }] };
  const plan = mcpPlan(body, beta)!;
  assert.equal(plan.sets.get(body.tools[0])!.token, undefined);
  const mcp = await openMcp(body, plan, new AbortController().signal);
  t.after(() => mcp.close());
  assert.deepEqual(body.tools, [{ ...definition, name: use.name, description: "" }]);
  assert.equal(mcp.listings.length, 1);
});

test("stateful HTTP sessions receive one best-effort DELETE even after cancellation", async t => {
  const deleted: (string | null)[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    if (init.method === "DELETE") {
      init.signal?.throwIfAborted();
      deleted.push(new Headers(init.headers).get("mcp-session-id"));
      return new Response(null, { status: 500 });
    }
    const { id, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    const result = { protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: "test", version: "1" } };
    return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "stateful" } });
  });
  const controller = new AbortController();
  const body = request();
  const mcp = await openMcp(body, mcpPlan(body, beta)!, controller.signal);
  controller.abort();
  await mcp.close();
  await mcp.close();
  assert.deepEqual(deleted, ["stateful"]);
});

test("ambiguous MCP aliases remain distinct during discovery and replay", async t => {
  const pairs = [["a__b", "c"], ["a", "b__c"], ["a_", "b"], ["a", "_b"]];
  for (const group of [pairs.slice(0, 2), pairs.slice(2)]) {
    const body = { ...request(), mcp_servers: group.map(([name]) => ({ ...server, name })),
      tools: group.map(([mcp_server_name, name]) => ({ ...set, mcp_server_name, tools: [{ ...definition, name }] })) };
    const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
    t.after(() => mcp.close());
    assert.equal(mcp.calls.size, 2);
    const replay = lowerMessages([{ role: "assistant", content: group.map(([server_name, name], i) =>
      ({ type: "mcp_tool_use", server_name, name, input: {}, id: "call" + i })) }]);
    assert.deepEqual(replay[0].content.map(b => b.name), [...mcp.calls.keys()]);
  }
});

async function streamedMcp(t: import("node:test").TestContext, partial_json: string) {
  const called = mockCatalogue(t, ["read"]);
  const body = request();
  const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
  t.after(() => mcp.close());
  const sent = [];
  const starts = await streamRounds(body, mcp, sent, partial_json);
  const result = starts.find(e => e.content_block.type === "mcp_tool_result").content_block;
  return { called, result, next: sent[1].messages.at(-1).content[0] };
}

for (const stream of [true, false]) for (const input of [null, [], false, 42, "text"]) {
  test(`reject non-object MCP arguments ${JSON.stringify(input)} (stream=${stream})`, async t => {
    const body = request({ tools: [definition] });
    const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
    t.after(() => mcp.close());
    const run = t.mock.method(mcp.calls.get(use.name)!, "run", async () =>
      ({ block: { type: "mcp_tool_result", content: [text] }, text: text.text, isError: false }));
    const sent = [];
    const blocks = stream
      ? (await streamRounds(body, mcp, sent, JSON.stringify(input))).map(e => e.content_block)
      : (await runServerToolLoop(body, [], async b => {
          sent.push(structuredClone(b));
          const msg = sent.length === 1 ? { content: [{ ...use, input }], stop_reason: "tool_use" }
            : { content: [text], stop_reason: "end_turn" };
          return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(msg)) };
        }, {}, { mcp })).body.content;
    assert.equal(run.mock.callCount(), 0);
    assert.equal(blocks.find(b => b.type === "mcp_tool_result").is_error, true);
    assert.equal(sent[1].messages.at(-1).content[0].is_error, true);
    assert.deepEqual(sent[1].messages.at(-2).content[0].input, {});
  });
}

test("malformed streamed MCP arguments never invoke the remote tool", async t => {
  const { called, result, next } = await streamedMcp(t, '{"day":');
  assert.deepEqual(called, []);
  assert.equal(result.is_error, true);
  assert.equal(next.is_error, true);
  assert.deepEqual(next.content, result.content);
});

test("empty MCP results stay empty in streaming Messages", async t => {
  const { called, result, next } = await streamedMcp(t, '{"empty":true}');
  assert.deepEqual(called, ["read"]);
  assert.deepEqual(result.content, []);
  assert.deepEqual(next.content, []);
});

test("empty MCP results stay empty in JSON Messages", async t => {
  mockCatalogue(t, ["read"]);
  const body = request();
  const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
  t.after(() => mcp.close());
  const sent = [];
  const r = await runServerToolLoop(body, [], async b => {
    sent.push(structuredClone(b));
    const msg = sent.length === 1 ? { content: [{ ...use, input: { empty: true } }], stop_reason: "tool_use" }
      : { content: [text], stop_reason: "end_turn" };
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(msg)) };
  }, {}, { mcp });
  assert.deepEqual(r.body.content.find(b => b.type === "mcp_tool_result").content, []);
  assert.deepEqual(sent[1].messages.at(-1).content[0].content, []);
});

for (const mode of ["older model", "older beta", "clear_tool_uses", "supported", "error", "unsupported MIME"]) {
  test("MCP image replay with " + mode, async t => {
    mockCatalogue(t, ["read"]);
    const image = { type: "image", source: { type: "base64", media_type: mode === "unsupported MIME" ? "image/svg+xml" : "image/png", data: "iVBORw0KGgo=" } };
    const body = { ...request(), messages: [...messages, { role: "assistant", content: [
      { ...use, type: "mcp_tool_use", name: "read", server_name: server.name },
      { type: "mcp_tool_result", tool_use_id: use.id, is_error: mode === "error", content: [text, image] },
    ] }, ...messages], ...(mode === "clear_tool_uses" && { context_management: { edits: [{ type: "clear_tool_uses_20250919" }] } }) };
    const plan = mcpPlan(body, mode === "older beta" ? "mcp-client-2025-11-20" : beta)!;
    const mcp = await openMcp(body, plan, new AbortController().signal, { model: mode === "older model" ? "claude-opus-4-5" : body.model });
    t.after(() => mcp.close());
    let sent;
    await runServerToolLoop(body, [], async b => {
      sent = b;
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ content: [text], stop_reason: "end_turn" })) };
    }, {}, { mcp });
    const result = sent.messages.flatMap(m => m.content).find(b => b.type === "tool_result");
    assert.deepEqual(result.content, [text, mode === "supported" ? image : { type: "text", text: "[Image omitted]" }]);
  });
}

test("deferred MCP search matches the remote name behind a hashed alias", async t => {
  const name = "lookup_calendar";
  const label = "my calendar";
  const body = request({ mcp_server_name: label, tools: [{ ...definition, name, description: "" }], default_config: { defer_loading: true } });
  body.mcp_servers = [{ ...server, name: label }];
  body.tools.push({ type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" });
  const mcp = await openMcp(body, mcpPlan(body, beta)!, new AbortController().signal);
  t.after(() => mcp.close());
  const { deferred } = toolSet(body, serverToolsOf(body)!);
  const [alias] = mcp.calls.keys();
  assert.ok(!alias.includes(name));
  assert.deepEqual(await searchTools("regex", { pattern: "^" + name + "$" }, deferred), { names: [alias] });
  assert.deepEqual(await searchTools("bm25", { query: name }, deferred), { names: [alias] });
  assert.ok(!JSON.stringify(deferred.get(alias)).includes(name));
});

for (const stream of [false, true]) test("native compaction preserves inline MCP toolsets for replay, stream=" + stream, async t => {
  const header = beta + ",inline-tools-2026-09-15";
  const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: { ...set, tools: [definition, { ...definition, name: "write" }] } } };
  const removal = { type: "tool_removal", tool: { type: "mcp_tool_reference", server_name: server.name, name: "write" } };
  const body = { ...request(), tools: [], messages: [...messages, { role: "system", content: [structuredClone(addition), removal] }] };
  const mcp = await openMcp(body, mcpPlan(body, header)!, new AbortController().signal);
  t.after(() => mcp.close());
  const resolved = addTools(body, undefined, true, mcp.calls);
  const compact = b => ({ type: "compaction", content: "summary", tool_changes: b.messages.at(-1).content });
  let block;
  if (stream) {
    let output = "";
    await runServerToolLoopStream(resolved.request, resolved.configs, async b => {
      const events = [{ type: "message_start", message: { content: [] } },
        { type: "content_block_start", index: 0, content_block: compact(b) },
        { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }];
      return { status: 200, headers: {}, chunks: [Buffer.from(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""))] };
    }, {}, { start() {}, write(s) { output += s; } }, { mcp });
    block = JSON.parse(output.split("\n").find(l => l.startsWith("data: ") && l.includes("content_block_start")).slice(6)).content_block;
  } else {
    const r = await runServerToolLoop(resolved.request, resolved.configs, async b => ({
      status: 200, headers: {}, body: Buffer.from(JSON.stringify({ content: [compact(b)], stop_reason: "end_turn" })),
    }), {}, { mcp });
    block = r.body.content[0];
  }
  const replay = { ...request(), tools: [], messages: [{ role: "assistant", content: [block] }, ...messages] };
  assert.ok(mcpPlan(replay, header));
  assert.deepEqual(block.tool_changes, [addition, removal]);
});

test("MCP connector never connects to a server name that resolves inward, even where private egress is allowed", async t => {
  // No hop_ mock: the real connect-time guard. A customer's MCP URL is called from
  // our servers, so a public-looking name that answers a private address (DNS
  // rebinding, a wildcard DNS service) must be refused at connect.
  let connections = 0;
  const listener = net.createServer(s => { connections++; s.destroy(); });
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => listener.close());
  const port = (listener.address() as net.AddressInfo).port;
  const lookup = dns.lookup;
  t.mock.method(dns, "lookup", (host: string, options: unknown, callback?: unknown) => {
    const cb = (typeof options === "function" ? options : callback) as (...a: unknown[]) => void;
    if (host.endsWith(".rebind.example")) return cb(null, [{ address: host.startsWith("meta.") ? "169.254.169.254" : "127.0.0.1", family: 4 }]);
    return (lookup as (...a: unknown[]) => void)(host, options, callback);
  });
  const allowed = process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  t.after(() => { if (allowed === undefined) delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE; else process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = allowed; });
  for (const host of ["local.rebind.example", "meta.rebind.example"]) {
    const body = { ...request(), mcp_servers: [{ ...server, url: `https://${host}:${port}/mcp` }] };
    await assert.rejects(openMcp(body, mcpPlan(body, beta)!, new AbortController().signal),
      e => e instanceof McpRequestError && !e.message.includes(token));
  }
  assert.equal(connections, 0);
});
