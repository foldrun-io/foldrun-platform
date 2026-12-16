// Anthropic's advisor tool (advisor_20260301), run by foldrun (FOL-381; owner, 16 Dec 2026: match what Claude Code
// has): the executor calls `advisor` with no input, the advisor model is shown the whole conversation, its advice comes
// back as Anthropic's advisor_tool_result. The advisor model's call itself is faked here (consult).
//
//   node --test tests/advisor.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-advisor-"));
delete process.env.FOLDRUN_DATABASE_URL;

const st = await import("../src/server-tools.ts");
type Json = Record<string, unknown>;

const ADVISOR = { type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" };
const reply = (content: Json[], stop: string, usage = { input_tokens: 10, output_tokens: 5 }) => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "m", content, stop_reason: stop, usage })) });
type Consult = NonNullable<import("../src/server-tools.ts").ToolRunners["consult"]>;
const runners = (consult: Consult) => ({ search: async () => ({ error: "unavailable" as const }), fetchPage: async () => ({ error: "unavailable" as const }), consult });

test("advisor: one type, named advisor, a model required; max_tokens from 1024; caching ephemeral 5m or 1h", () => {
  assert.equal(st.serverToolsOf({ tools: [ADVISOR] })?.[0]?.kind, "advisor");
  assert.throws(() => st.serverToolsOf({ tools: [{ type: "advisor_20260301", name: "advisor" }] }), /model is required/);
  assert.throws(() => st.serverToolsOf({ tools: [{ ...ADVISOR, name: "adviser" }] }), /its name is advisor/);
  assert.throws(() => st.serverToolsOf({ tools: [{ ...ADVISOR, max_tokens: 1000 }] }), /from 1024/);
  assert.equal(st.serverToolsOf({ tools: [{ ...ADVISOR, caching: { type: "ephemeral", ttl: "1h" } }] })?.[0]?.caching?.ttl, "1h");
  assert.equal(st.serverToolsOf({ tools: [{ ...ADVISOR, caching: null }] })?.[0]?.caching, undefined);
  assert.throws(() => st.serverToolsOf({ tools: [{ ...ADVISOR, caching: { type: "ephemeral", ttl: "2h" } }] }), /caching is/);
  assert.ok(st.advertisedServerToolTypes().includes("advisor_20260301"));
  // null limits are no limits (Anthropic's types allow them); allowed_callers must leave the model in.
  const nulls = st.serverToolsOf({ tools: [{ ...ADVISOR, max_tokens: null, max_uses: null }] })?.[0];
  assert.equal(nulls?.max_tokens, undefined);
  assert.equal(nulls?.max_uses, undefined);
  assert.ok(st.serverToolsOf({ tools: [{ ...ADVISOR, allowed_callers: ["direct"] }] }));
  assert.throws(() => st.serverToolsOf({ tools: [{ ...ADVISOR, allowed_callers: ["code_execution_20260120"] }] }), /allowed_callers must include "direct"/);
  assert.throws(() => st.serverToolsOf({ tools: [{ ...ADVISOR, defer_loading: true }] }), /defer_loading is not offered/);
});

test("a turn: the executor calls advisor, the advisor model is shown the whole conversation, the advice comes back as advisor_result", async () => {
  const asked: Parameters<Consult>[0][] = [];
  const rounds = [
    reply([{ type: "text", text: "Let me plan." }, { type: "tool_use", id: "toolu_1", name: "advisor", input: { ignored: "x" } }], "tool_use"),
    reply([{ type: "text", text: "Following the plan." }], "end_turn"),
  ];
  const sent: Json[] = [];
  const body = {
    model: "claude-haiku-5-5", max_tokens: 100, system: "You fix bugs in SECRET-SYSTEM.",
    tools: [ADVISOR, { name: "Bash", description: "run bash", input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "The tests fail in parser.ts" }],
  };
  const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async (b) => (sent.push(b), rounds.shift()!), runners(async (q) => {
    asked.push(q);
    return { result: { model: "claude-opus-5-5", text: "1. Read parser.ts. 2. Run the failing test.", usage: { input_tokens: 900, output_tokens: 40 }, stop_reason: "max_tokens" }, via: "anthropic" };
  }));
  assert.equal(asked.length, 1);
  const q = asked[0]!;
  assert.equal(q.model, "claude-opus-5-5");
  assert.equal(q.sameProvider, true, "Claude may advise Claude");
  assert.ok(q.system.startsWith(st.ADVISOR_SYSTEM));
  assert.match(q.system, /budget of 4096 tokens/, "told its budget, as Anthropic's advisor is");
  for (const want of ["SECRET-SYSTEM", "The tests fail in parser.ts", "Let me plan.", "Bash: run bash", "[calls advisor"]) assert.ok(q.prompt.includes(want), want);
  assert.ok(!q.prompt.includes("ignored"), "nothing the executor puts in its input reaches the advisor");
  const msg = out.body as Json;
  const content = msg.content as Json[];
  assert.deepEqual(content.map((b) => [b.type, b.name ?? null]), [["text", null], ["server_tool_use", "advisor"], ["advisor_tool_result", null], ["text", null]]);
  assert.deepEqual(content[2]!.content, { type: "advisor_result", text: "1. Read parser.ts. 2. Run the failing test.\n\n[Advisor output truncated at max_tokens=4096.]", stop_reason: "max_tokens" });
  const usage = msg.usage as Json;
  assert.equal(usage.input_tokens, 20, "the top-level counts are the executor's alone");
  assert.deepEqual(usage.iterations, [
    { type: "message", model: "m", input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
    { type: "advisor_message", model: "claude-opus-5-5", input_tokens: 900, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
    { type: "message", model: "m", input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
  ]);
  // The executor read the advice in a plain tool_result; the provider never saw the advisor server tool.
  assert.match(JSON.stringify(sent[1]), /The advisor's guidance:[\s\S]*Read parser\.ts/);
  for (const b of sent) assert.doesNotMatch(JSON.stringify(b), /advisor_20260301|server_tool_use/);
  assert.deepEqual((sent[0]!.tools as Json[])[0], { name: "advisor", description: (sent[0]!.tools as Json[])[0]!.description, input_schema: { type: "object", properties: {} } });
});

test("max_tokens and caching reach the advisor's call; a missing provider stop reason is null", async () => {
  let q: Parameters<Consult>[0] | null = null;
  const rounds = [reply([{ type: "tool_use", id: "toolu_1", name: "advisor", input: {} }], "tool_use"), reply([{ type: "text", text: "ok" }], "end_turn")];
  const body = { model: "m", max_tokens: 100, tools: [{ ...ADVISOR, max_tokens: 2048, caching: { type: "ephemeral", ttl: "5m" } }], messages: [{ role: "user", content: "go" }] };
  const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async () => rounds.shift()!, runners(async (x) => ((q = x), { result: { model: "claude-opus-5-5", text: "plan", usage: { input_tokens: 1, output_tokens: 1 } }, via: "anthropic" })));
  assert.equal(q!.maxTokens, 2048);
  assert.equal(q!.cacheTtl, "5m");
  assert.equal(q!.promptParts!.join("\n\n"), q!.prompt, "the parts are the prompt, cut where the next call's prompt still matches");
  assert.ok(q!.promptParts!.length >= 3);
  assert.deepEqual(((out.body as Json).content as Json[])[1]!.content, { type: "advisor_result", text: "plan", stop_reason: null });
});

test("an optional advisor preserves system message controls; its transcript skips expired instructions", () => {
  const temporary = { role: "system", clear_at: "next_user_message", output_config: { effort: "high" } } as const;
  const messages = [
    { ...temporary, content: "Expired instruction" },
    { role: "system", content: "Persistent instruction" } as const,
    { role: "user", content: "Continue" } as const,
    { ...temporary, content: [{ type: "text", text: "Current instruction" }] },
    { role: "assistant" as const, content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] },
    { role: "user" as const, content: [{ type: "tool_result", tool_use_id: "t", content: "Done" }] },
  ];
  const body = { messages, tools: [ADVISOR] };
  const lowered = st.lowerRequest(body, st.serverToolsOf(body)!);
  assert.deepEqual(lowered.messages, messages);
  const transcript = st.advisorTranscript({ messages });
  assert.doesNotMatch(transcript, /Expired instruction/);
  assert.match(transcript, /Persistent instruction/);
  assert.match(transcript, /Current instruction/);
  const next = st.advisorTranscript({ messages: [...messages, { role: "user", content: [{ type: "text", text: "What's next?" }] }] });
  assert.doesNotMatch(next, /Current instruction/);
});

test("errors in Anthropic's codes; the executor carries on; max_uses counted across a paused turn", async () => {
  const cases: [Awaited<ReturnType<Consult>>, string][] = [
    [{ error: "model_not_allowed" }, "model_not_found"],
    [{ error: "model_not_found" }, "model_not_found"],
    [{ error: "execution_time_exceeded" }, "execution_time_exceeded"],
    [{ error: "too_many_requests" }, "too_many_requests"],
    [{ error: "payment_required" }, "unavailable"],
    [{ error: "extra_usage_cap" }, "extra_usage_cap"],
    [{ result: { model: "x", text: "  ", usage: { input_tokens: 1, output_tokens: 0 } }, via: "a" }, "unavailable"],
  ];
  // An answer with no words was still paid: its iteration is listed.
  {
    const rounds = [reply([{ type: "tool_use", id: "toolu_1", name: "advisor", input: {} }], "tool_use"), reply([{ type: "text", text: "ok" }], "end_turn")];
    const body = { model: "m", max_tokens: 100, tools: [ADVISOR], messages: [{ role: "user", content: "go" }] };
    const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async () => rounds.shift()!, runners(async () => ({ result: { model: "claude-opus-5-5", text: "", usage: { input_tokens: 50, output_tokens: 1024 }, stop_reason: "max_tokens" }, via: "a" })));
    const its = ((out.body as Json).usage as Json).iterations as Json[];
    assert.deepEqual(its.map((i) => i.type), ["message", "advisor_message", "message"]);
  }
  for (const [answer, code] of cases) {
    const rounds = [reply([{ type: "tool_use", id: "toolu_1", name: "advisor", input: {} }], "tool_use"), reply([{ type: "text", text: "on my own" }], "end_turn")];
    const body = { model: "m", max_tokens: 100, tools: [ADVISOR], messages: [{ role: "user", content: "go" }] };
    const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async () => rounds.shift()!, runners(async () => answer));
    const content = (out.body as Json).content as Json[];
    assert.deepEqual(content[1]!.content, { type: "advisor_tool_result_error", error_code: code }, code);
    assert.equal((out.body as Json).stop_reason, "end_turn");
  }
  // max_uses 1, one call already made in this turn (a pause_turn resend): refused without asking the advisor.
  const rounds = [reply([{ type: "tool_use", id: "toolu_2", name: "advisor", input: {} }], "tool_use"), reply([{ type: "text", text: "ok" }], "end_turn")];
  const body = {
    model: "m", max_tokens: 100, tools: [{ ...ADVISOR, max_uses: 1 }],
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_a", name: "advisor", input: {} }, { type: "advisor_tool_result", tool_use_id: "srvtoolu_a", content: { type: "advisor_result", text: "first advice" } }] },
    ],
  };
  const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async () => rounds.shift()!, runners(async () => assert.fail("not asked")));
  assert.deepEqual(((out.body as Json).content as Json[])[1]!.content, { type: "advisor_tool_result_error", error_code: "max_uses_exceeded" });
});

test("an advisor payment refusal uses the credit error for this tool", async () => {
  const body = { model: "m", tools: [ADVISOR], messages: [{ role: "user", content: "go" }] };
  const rounds = [reply([{ type: "tool_use", id: "a", name: "advisor", input: {} }], "tool_use"), reply([], "end_turn")];
  const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async () => rounds.shift()!, {
    ...runners(async () => ({ error: "payment_required" })),
    async creditError(name) {
      assert.equal(name, "advisor");
      return { type: "credits_empty", message: "Add credits for the advisor.", needs: { balance: "credits", name }, balances: { credits: 0, subscription_credit: null }, plan_adds: null, top_up_url: "/credits" };
    },
  });
  assert.deepEqual(((out.body as Json).content as Json[])[1]!.content, { type: "advisor_tool_result_error", error_code: "credits_empty", message: "Add credits for the advisor." });
});

test("earlier advice is handed to the provider as a plain turn; Anthropic's encrypted advice is said to be unreadable, never sent as is", () => {
  const lowered = st.lowerMessages([
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: [
        { type: "server_tool_use", id: "srvtoolu_a", name: "advisor", input: {} },
        { type: "advisor_tool_result", tool_use_id: "srvtoolu_a", content: { type: "advisor_result", text: "do X first" } },
        { type: "server_tool_use", id: "srvtoolu_b", name: "advisor", input: {} },
        { type: "advisor_tool_result", tool_use_id: "srvtoolu_b", content: { type: "advisor_redacted_result", encrypted_content: "ENCRYPTED-BLOB" } },
      ],
    },
  ] as never);
  const text = JSON.stringify(lowered);
  assert.match(text, /do X first/);
  assert.match(text, /not readable here/);
  assert.doesNotMatch(text, /ENCRYPTED-BLOB|advisor_tool_result/);
});

test("the transcript: system prompt, tools, turns in order; thinking left out; images named, not sent", () => {
  const t = st.advisorTranscript({
    system: [{ type: "text", text: "Be careful." }],
    tools: [{ name: "Read", description: "read a file", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "IMAGEDATA" } }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "SECRET-THOUGHT", signature: "s" }, { type: "tool_use", id: "t1", name: "Read", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file text" }] },
    ],
  });
  assert.ok(t.indexOf("Be careful.") < t.indexOf("Read: read a file") && t.indexOf("Read: read a file") < t.indexOf("look") && t.indexOf("look") < t.indexOf("file text"));
  assert.match(t, /\[an image\]/);
  assert.doesNotMatch(t, /IMAGEDATA|SECRET-THOUGHT/);
  assert.match(t, /\[call t1: Read with \{"path":"a\.ts"\}\]/);
  assert.match(t, /\[result of call t1\]\nfile text/, "a result names its call");
  const ev = st.advisorTranscript({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "search_result", title: "Docs page", source: "https://x.dev/a", content: [{ type: "text", text: "THE-EVIDENCE" }] }] }, { type: "document", title: "spec", source: { type: "text", media_type: "text/plain", data: "SPEC-TEXT" } }] }] as never });
  assert.match(ev, /search result: Docs page \(https:\/\/x\.dev\/a\)\]\nTHE-EVIDENCE/, "the evidence the executor read");
  assert.match(ev, /\[a document: spec\]\nSPEC-TEXT/);
  const documents = st.advisorTranscript({ messages: [{ role: "user", content: [
    { type: "document", title: "brief", source: { type: "content", content: "Brief text" } },
    { type: "document", source: { type: "content", content: [{ type: "text", text: "First" }, { type: "image", source: { type: "base64", data: "IMAGE-DATA" } }, { type: "text", text: "Last" }] } },
  ] }] });
  assert.match(documents, /\[a document: brief\]\nBrief text/);
  assert.match(documents, /\[a document\]\nFirst\n\[an image\]\nLast/);
  assert.doesNotMatch(documents, /IMAGE-DATA/);
});

test("a conversation too long for the advisor is prompt_too_long, before any call", async () => {
  const rounds = [reply([{ type: "tool_use", id: "toolu_1", name: "advisor", input: {} }], "tool_use"), reply([{ type: "text", text: "ok" }], "end_turn")];
  const body = { model: "m", max_tokens: 100, tools: [ADVISOR], messages: [{ role: "user", content: "x".repeat(st.ADVISOR_TRANSCRIPT_MAX + 10) }] };
  const out = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async () => rounds.shift()!, runners(async () => assert.fail("not asked")));
  assert.deepEqual(((out.body as Json).content as Json[])[1]!.content, { type: "advisor_tool_result_error", error_code: "prompt_too_long" });
});

test("the advisor's provider reasons: other providers' context-length words and codes (Codex r4, r5)", async () => {
  const door = await import("../src/gateway-door.ts");
  assert.equal(door.upstreamReason(400, "invalid_request_error", "This model's maximum context length is 8192 tokens."), "prompt_too_long");
  assert.equal(door.upstreamReason(400, "invalid_request_error", "Bad request context_length_exceeded"), "prompt_too_long", "a structured code, read beside the message");
  assert.equal(door.upstreamReason(503, "overloaded_error", "busy"), "overloaded");
  // The code alone decides, whatever the message: long, or opening with a field path.
  assert.equal(door.providerReason(400, "invalid_request_error", "context_length_exceeded", `max_tokens: ${"x".repeat(5000)}`), "prompt_too_long");
  assert.notEqual(door.providerReason(503, null, "", "the server is overloaded"), "overloaded", "a 503 alone is not an overload");
  assert.equal(door.providerReason(503, "overloaded_error", "", "busy"), "overloaded");
  assert.equal(door.providerReason(400, null, "CONTEXT_LENGTH_EXCEEDED", "Bad request"), "prompt_too_long");
  assert.notEqual(door.providerReason(400, null, "string_above_max_length", "tools.0.function.name: too long"), "prompt_too_long", "one field too long is not the context");
});
