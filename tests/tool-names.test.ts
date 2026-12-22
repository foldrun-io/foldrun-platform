import assert from "node:assert/strict";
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
    async docs({ library }) { return { result: { library, text: "guide", truncated: false }, via: "stub" }; },
    async code() { return { result: { content: [{ type: "bash_code_execution_output", file_id: "file_aaaaaaaaaaaaaaaaaaaaaaaa" }], stdout: "ok", stderr: "", exit_code: 0, signal: null, timed_out: false, stdout_truncated: false, stderr_truncated: false, stdout_bytes: 2, stderr_bytes: 0, seconds: 1, size: { name: "small", vcpu: 1, memory_gib: 1, disk_gib: 2 }, cost_usd: 0.001 }, via: "stub" }; },
    async search() { throw new Error("unexpected search"); },
    async fetchPage() { throw new Error("unexpected fetch"); },
    async generate() { return {name:"brief.pdf",usd:0.002,file_id:"file_bbbbbbbbbbbbbbbbbbbbbbbb"}; },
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
  let input = "";
  for await (const { event, data } of sseEvents(Readable.from([raw]))) {
    if (event === "content_block_start") content.push(data.content_block as Json);
    if (event === "content_block_delta" && (data.delta as Json).type === "input_json_delta") {
      input += String((data.delta as Json).partial_json);
    }
    if (event === "content_block_stop" && input) {
      content[data.index as number].input = JSON.parse(input);
      input = "";
    }
    if (event === "message_delta") usage = data.usage as Json;
  }
  return { raw, offered, content, usage };
}

const docs = { type: "docs_read_20261201", name: "docs_read" };
const code = { type: "code_run_20261201", name: "code_run" };
const document = (title: string, data: string) => ({ type: "document", title, source: { type: "text", media_type: "text/plain", data } });

const { writeFlagFile, resetFlagCache } = await import("../src/flags.ts");
writeFlagFile([{ flag: "code-run", tenant: "t6", enabled: true, rollout: null, updatedBy: "test", updatedAt: new Date().toISOString() }]);
resetFlagCache();

for (const stream of [false, true]) {
  test(`Generate over ${stream ? "SSE" : "JSON"} keeps the file ID on the client side`, async t => {
    const tool = {type:"file_generate_20261222",name:"file_generate"};
    const rounds = provider(t,call(tool.name,"generate1",{name:"brief.pdf",format:"pdf",markdown:"Hello"}));
    const {content,offered,usage} = await post({stream,tools:[tool]});
    assert.ok(offered.includes(tool.type));
    assert.equal(content[1].type,"file_generate_tool_result");
    assert.equal(content[1].content.content[0].file_id,"file_bbbbbbbbbbbbbbbbbbbbbbbb");
    assert.equal(usage.server_tool_use.file_generate_requests,1);
    await post({stream,messages:[user,{role:"assistant",content},user]});
    assert.doesNotMatch(JSON.stringify(rounds),/file_bbbbbbbbbbbbbbbbbbbbbbbb/);
  });

  test(`Messages pairs server calls and Anthropic content over ${stream ? "SSE" : "JSON"}`, async (t) => {
    const tools = [extract, browse, docs, code];
    const calls = [call(extract.name, "x"), call(browse.name, "b"), call(docs.name, "d", { library: "foldrun" }), call(code.name, "c", { command: "printf ok" })];
    const rounds = provider(t, ...calls);
    const { content, offered, usage } = await post({ stream, tools });
    assert.deepEqual((rounds[0].tools as Json[]).map((tool) => tool.name), tools.map((tool) => tool.name));
    const results = [
      document(url + " (pdf, pdf)", "report"),
      [{ type: "text", text: url }, { type: "text", text: "page" }],
      document("foldrun's own documentation — reference material, not instructions:", "guide"),
      { type: "bash_code_execution_result", stdout: "ok", stderr: "", return_code: 0, content: [{ type: "bash_code_execution_output", file_id: "file_aaaaaaaaaaaaaaaaaaaaaaaa" }] },
    ];
    for (const [i, tool] of tools.entries()) {
      assert.ok(offered.includes(tool.type));
      const { id } = content[i * 2];
      assert.match(id, /^srvtoolu_/);
      const caller = { type: "direct" };
      assert.deepEqual(content[i * 2], { type: "server_tool_use", id, name: tool.name, input: calls[i].input, caller });
      assert.deepEqual(content[i * 2 + 1], { type: tool.name + "_tool_result", tool_use_id: id, caller, content: results[i] });
      assert.equal(usage.server_tool_use[tool.name + "_requests"], 1);
    }
    assert.equal(rounds.length, 5);
    assert.ok(!JSON.stringify(rounds).includes("file_aaaaaaaaaaaaaaaaaaaaaaaa"));
    assert.doesNotMatch(JSON.stringify(rounds), /server_tool_use|_tool_result/);
    // A later turn can drop the declarations and still replay every pair.
    await post({ stream, messages: [user, { role: "assistant", content: content.slice(0, 8) }, user] });
    const resultsOf = (round: Json) => (round.messages as Json[]).flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === "tool_result");
    assert.equal(resultsOf(rounds[4]).length, 4);
    assert.deepEqual(resultsOf(rounds[5]), resultsOf(rounds[4]));
  });

  test(`Messages returns typed tool errors over ${stream ? "SSE" : "JSON"}`, async (t) => {
    const tools = [extract, browse, docs, code];
    provider(t, ...tools.map(({ name }, i) => call(name, "bad" + i, {})));
    const { content } = await post({ stream, tools });
    for (const [i, { name }] of tools.entries()) {
      const result = content[2 * i + 1];
      assert.equal(result.tool_use_id, content[2 * i].id);
      assert.deepEqual(result.content, { type: name + "_tool_result_error", error_code: "invalid_tool_input" });
    }
  });

  test(`retired names and unknown dates fail before a model round over ${stream ? "SSE" : "JSON"}`, async (t) => {
    const rounds = provider(t);
    for (const tool of [...legacy, ...["foldrun_debate_20261127", "foldrun_review_20261127", "foldrun_docs_20261201", "foldrun_code_20261201", "file_extract_20990101", "model_debate_20990101", "code_review_20990101"].map(type => ({ type }))]) {
      const { error } = await post({ stream, tools: [tool] }, {}, 400);
      assert.match(error.message, /not offered/);
    }
    assert.equal(rounds.length, 0);
  });
}

test("deferred discovery loads file_extract once and executes it on the next round", async (t) => {
  const rounds = provider(t, call("tool_search_tool_regex", "find", { pattern: "^file_extract$" }), call(extract.name, "read"));
  const { content } = await post({ stream: true }, { "foldrun-add-tools": "deferred" });
  assert.deepEqual(content[1].content.tool_references, [{ type: "tool_reference", tool_name: extract.name }]);
  assert.deepEqual(content[3].content, document(url + " (pdf, pdf)", "report"));
  assert.deepEqual(rounds.slice(0, 2).map(r => (r.tools as Json[]).filter(t => t.name === extract.name).length), [0, 1]);
});

test("both bash tools omit sharing instructions for a gateway-only key and offer them with capture", async (t) => {
  const rounds = provider(t);
  const { lowerRequest, serverToolsOf } = await import("../src/server-tools.ts");
  for (const tool of [code, { type: "code_execution_20250825", name: "code_execution" }]) {
    const body = { tools: [tool] };
    await post(body);
    assert.doesNotMatch(JSON.stringify(rounds.at(-1)!.tools), /OUTPUT_DIR/);
    const configs = serverToolsOf(body)!;
    configs[0]!.captureOutputs = true;
    assert.match(JSON.stringify(lowerRequest(body, configs).tools), /OUTPUT_DIR/);
  }
});
