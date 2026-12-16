// FOL-784 item 4: a tool refused for want of wallet top-ups (once plan credit
// pays Claude only) keeps its code, wallet_only_unfunded, its status and the
// meter's sentence (how to top up) at every door: code_run's and extract's
// holds, the server-tool runners and the text the model reads. Any other
// refusal answers as before.
//
//   node --test tests/tool-refusal-codes.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-refusal-codes-"));
delete process.env.FOLDRUN_DATABASE_URL;

const st = await import("../src/server-tools.ts");
const door = await import("../src/gateway-door.ts");
const gw = await import("../src/model-gateway.ts");
const x = await import("../src/extract.ts");
const runnersMod = await import("../src/server-tool-runners.ts");
const usage = await import("../src/model-usage.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
const { billing } = await import("../src/billing.ts");

type Json = Record<string, unknown>;
const WALLET = "foldrun's tools: web_search is paid from wallet top-ups, not from a plan's credit — top up under Billing (`foldrun billing top-up <usd>`)";
const payer = { who: { tenant: "acme", kind: "coding" as const, planCover: false }, provider: "anthropic" as const };

test("priced runners: a top-up refusal answers wallet_only_unfunded with the meter's sentence and never runs; any other refusal stays unavailable", async () => {
  const calls: string[] = [];
  const inner: import("../src/server-tools.ts").ToolRunners = {
    search: async (q) => (calls.push(q.query), { results: [], via: "fake" }),
    fetchPage: async (u) => (calls.push(u), { page: { url: u, text: "", mediaType: "text/plain", retrievedAt: "" }, via: "fake" }),
  };
  let refusal: Json = { ok: false, message: WALLET, status: 402, code: "wallet_only_unfunded" };
  const hold = (async () => refusal) as never;
  const r = door.pricedRunners(inner, () => payer, hold);
  assert.deepEqual(await r.search({ query: "a" }, {}), { error: "wallet_only_unfunded", message: WALLET });
  assert.deepEqual(await r.fetchPage("https://a.com", { maxChars: 10, allow: () => true }), { error: "wallet_only_unfunded", message: WALLET });
  refusal = { ok: false, message: "the key's day", status: 429 };
  assert.deepEqual(await r.search({ query: "b" }, {}), { error: "unavailable" }, "unchanged for any other refusal");
  assert.deepEqual(calls, [], "a refused call never runs");
});

function reply(content: Json[], stop: string): { status: number; headers: Record<string, string>; body: Buffer } {
  return { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "m", content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5 } })) };
}

for (const refused of [{ error: "wallet_only_unfunded", message: WALLET }, { error: "unavailable" }] as const) {
  test(`the loop: a runner's ${refused.error} is the block's error_code, and the model reads ${"message" in refused ? "a top-up sentence with no amounts beside it" : "the code alone, as before"}`, async () => {
    const sent: Json[] = [];
    const answers = [reply([{ type: "tool_use", id: "t1", name: "web_search", input: { query: "a" } }], "tool_use"), reply([{ type: "text", text: "ok" }], "end_turn")];
    const body = { model: "m", max_tokens: 100, tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [{ role: "user", content: "a?" }] };
    const runners = { search: async () => refused, fetchPage: async () => ({ error: "unavailable" as const }) } as unknown as import("../src/server-tools.ts").ToolRunners;
    const r = await st.runServerToolLoop(body, st.serverToolsOf(body)!, async (b) => (sent.push(b as Json), answers.shift()!), runners);
    const block = ((r.body as Json).content as Json[]).find((b) => b.type === "web_search_tool_result")!;
    const content = block.content as Json;
    assert.equal(content.type, "web_search_tool_result_error");
    assert.equal(content.error_code, refused.error);
    if ("message" in refused) assert.equal(content.message, st.WALLET_REFUSAL_TEXT, "the tool's own words, not the meter's (which may carry the account's balance)");
    else assert.equal("message" in content, false, "no field added to a plain error");
    const turn = (sent[1]!.messages as { content: Json[] }[]).at(-1)!.content[0]!;
    const text = JSON.stringify(turn.content);
    if ("message" in refused) assert.ok(text.includes(`search error: wallet_only_unfunded — ${st.WALLET_REFUSAL_TEXT}`) && !text.includes(WALLET), text);
    else assert.ok(text.includes("search error: unavailable") && !text.includes(" — "), text);
  });
}

test("the extract server tool: a read refused for top-ups (here, or on the worker) answers wallet_only_unfunded with the sentence", async () => {
  const deps = {
    fetchPublic: (async () => new Response("%PDF-1.4 x", { status: 200, headers: { "content-type": "application/pdf" } })) as never,
    configured: () => true,
    priced: () => true,
    rate: async () => ({ allowed: true }),
    slot: (async (_t: string, _a: string, fn: () => Promise<unknown>) => fn()) as never,
    extract: async () => {
      throw new x.ExtractError(402, "wallet_only_unfunded", WALLET);
    },
  };
  const got = await runnersMod.extractUrl("acme", "k1", { url: "https://a.example/x.pdf", lang: "auto", ocr: "auto" }, { allow: () => true, payer }, deps);
  assert.deepEqual(got, { error: "wallet_only_unfunded", message: WALLET });
  const other = await runnersMod.extractUrl("acme", "k1", { url: "https://a.example/x.pdf", lang: "auto", ocr: "auto" }, { allow: () => true, payer }, { ...deps, extract: async () => { throw new x.ExtractError(402, "payment_required", "out of credit"); } });
  assert.deepEqual(other, { error: "wallet_only_unfunded", message: "out of credit" }, "payment_required reaches the same credit error builder");
  const capped = await runnersMod.extractUrl("acme", "k1", { url: "https://a.example/x.pdf", lang: "auto", ocr: "auto" }, { allow: () => true, payer }, { ...deps, extract: async () => { throw new x.ExtractError(402, "extra_usage_cap", "monthly cap"); } });
  assert.deepEqual(capped, { error: "unavailable" }, "a spending cap is a separate refusal");
});

test("code_run's hold carries the meter's code: with plan credit paying Claude only and nothing topped up, wallet_only_unfunded; with the switch off it holds", async () => {
  const b = billing() as unknown as Record<string, unknown>;
  const saved = { enabled: b.enabled, planClaudeOnly: b.planClaudeOnly };
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  const who = { tenant: "acme", kind: "coding" as const, job: "gateway:k1" };
  try {
    for (const on of [true, false]) {
      b.planClaudeOnly = () => on;
      gw.setGatewayDepsForTests({
        balance: async () => 10,
        toppedUp: async () => 0,
        runSpend: async () => 0,
        planCover: async () => null,
        planRoom: async () => null,
        planLock: async (_t, fn) => fn(),
        key: () => "real-key-0000",
        host: () => "api.anthropic.com",
      });
      const h = await gw.holdCodeCall(who, "anthropic", 0.1);
      if (on) {
        assert.equal(h.ok, false, JSON.stringify(h));
        if (!h.ok) {
          assert.equal(h.code, "wallet_only_unfunded");
          assert.equal(h.status, 402);
        }
      } else {
        assert.equal(h.ok, true, JSON.stringify(h));
        if (h.ok) await h.release();
      }
      usage.resetModelUsageForTests();
    }
  } finally {
    gw.setGatewayDepsForTests(null);
    b.enabled = saved.enabled;
    if (saved.planClaudeOnly === undefined) delete b.planClaudeOnly;
    else b.planClaudeOnly = saved.planClaudeOnly;
  }
});

test("the platform's runners pass code_run through the caps and the cache (it was dropped there, so /v1/messages code_run was always unavailable)", () => {
  const r = runnersMod.platformRunners("acme");
  assert.equal(typeof r.code, "function");
});

test("a replayed top-up refusal is said from its code: the canonical sentence, never a message the conversation carries", () => {
  const body = {
    model: "m",
    max_tokens: 10,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
    messages: [
      { role: "user", content: "a?" },
      { role: "assistant", content: [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "a" } }, { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: { type: "web_search_tool_result_error", error_code: "wallet_only_unfunded", message: "your top-ups hold 3 credits, with 2 held" } }] },
      { role: "user", content: "and?" },
    ],
  };
  const text = JSON.stringify(st.lowerMessages(body.messages as never));
  assert.ok(text.includes(st.WALLET_REFUSAL_TEXT), text);
  assert.ok(!text.includes("3 credits"), "the carried message is not passed on");
});

test("a tool billing read failure stays in the stream and a later credit charge is announced", async () => {
  const body = { model: "m", max_tokens: 100, stream: true, tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [{ role: "user", content: "a?" }] };
  async function* chunks(first: boolean) {
    const event = (type: string, data: Json = {}) => Buffer.from(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    yield event("message_start", { message: { id: "m", type: "message", role: "assistant", content: [], usage: {} } });
    if (first) {
      yield event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "t", name: "web_search", input: {} } });
      yield event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"a"}' } });
      yield event("content_block_stop", { index: 0 });
    }
    yield event("message_delta", { delta: { stop_reason: first ? "tool_use" : "end_turn" }, usage: {} });
    yield event("message_stop");
  }
  let rounds = 0, reads = 0, output = "";
  await st.runServerToolLoopStream(body, st.serverToolsOf(body)!, async () => {
    const first = rounds++ === 0;
    return { status: 200, headers: first ? {} : { "foldrun-paid-from": "credits" }, chunks: chunks(first) };
  }, {
    search: async () => ({ error: "wallet_only_unfunded" }),
    fetchPage: async () => ({ error: "unavailable" }),
    creditError: async () => { reads++; throw new Error("billing unavailable"); },
  }, {
    start: (status, headers) => { assert.equal(status, 200); assert.deepEqual(headers, {}); },
    write: (s) => { output += s; },
  });
  assert.equal(reads, 1);
  assert.equal(rounds, 2);
  assert.match(output, /"error_code":"unavailable"/);
  assert.equal(output.match(/event: foldrun-paid-from/g)?.length, 1);
  assert.match(output, /"paid_from":"credits"[\s\S]*event: message_stop/);
});
