// The gateway door (10 Nov 2026): a coding agent's calls, on a gateway key,
// checked and metered like a run's and sent on with the platform's key.
//
//   node --test tests/gateway-door.test.ts

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { GATEWAY_USER_AGENT } from "../src/gateway-identity.ts";
import { holdLiveDb, LIVE_DB_WAIT_MS } from "./live-db-lock.ts";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gatewaydoor-"));
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
// The console's credits rate, pinned: the usage lines read the same in the
// public build (no billing) and the hosted one (Codex).
process.env.FOLDRUN_CREDITS_PER_USD = "100";
delete process.env.FOLDRUN_DATABASE_URL;

const { converseFrame } = await import("./bedrock.test.ts");
const { setBedrockCredentialsForTests } = await import("../src/bedrock.ts");
const door = await import("../src/gateway-door.ts");
const { publicError } = await import("../src/gateway-boundary.ts");
const { resetTokenBucketsForTests, takeToken } = await import("../src/cache.ts");
beforeEach(() => { resetTokenBucketsForTests(); });
// These tests are about foldrun's models: every account is served on them
// here (the account's own route has its own tests below).
door.setGatewayAccountRouteForTests((_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" }));
const gw = await import("../src/model-gateway.ts");
const usage = await import("../src/model-usage.ts");
const { setSupplyLeversForTest, writeSettingsFile, loadSettings } = await import("../src/settings.ts");
// These fixtures exercise the legacy key/pool policy. Funded cases opt back in.
writeSettingsFile([{ key: "models.wallet_bedrock", value: false, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }]);
await loadSettings();
type ApiKeyRow = NonNullable<Awaited<ReturnType<typeof import("../src/api-keys-db.ts").findApiKeyByHashDb>>>;

const sha = (k: string) => crypto.createHash("sha256").update(k).digest("hex");
const PRICE = { version: 7, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 };

const record = (over: Partial<ApiKeyRow> = {}): ApiKeyRow => ({
  id: "k1",
  hash: "",
  prefix: "mda_abcdef12",
  label: "claude code",
  tenant: "acme",
  createdAt: new Date().toISOString(),
  revokedAt: null,
  role: "viewer",
  workspaces: null,
  purpose: "gateway",
  gateway: { capUsd: 5, dailyUsd: null },
  ...over,
});

function keys(table: Record<string, ApiKeyRow>) {
  door.setGatewayKeyLookupForTests(async (h) => Object.values(table).find((r) => r.hash === h) ?? null);
}
const add = (table: Record<string, ApiKeyRow>, secret: string, over: Partial<ApiKeyRow> = {}) => {
  table[secret] = record({ ...over, hash: sha(secret) });
};

// ------------------------------------------------------------ the keys

test("a request must carry a live gateway key; any other key is refused, not honoured", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  add(table, "mda_revoked", { revokedAt: new Date().toISOString() });
  add(table, "mda_expired", { expiresAt: new Date(Date.now() - 86_400_000).toISOString() });
  add(table, "mda_account", { purpose: undefined, gateway: undefined });
  keys(table);
  const touches: string[] = [];
  door.setGatewayTouchForTests(async (id) => void touches.push(id));
  try {
    const a = (h: Record<string, string>) => door.authenticate(h);
    assert.ok("who" in (await a({ "x-api-key": "mda_good" })));
    assert.ok("who" in (await a({ authorization: "Bearer mda_good" })), "ANTHROPIC_AUTH_TOKEN sends a Bearer");
    const none = await a({});
    assert.ok("status" in none && none.status === 401);
    const unknown = await a({ "x-api-key": "mda_nope" });
    assert.ok("status" in unknown && unknown.status === 401 && /invalid/.test(unknown.message));
    const revoked = await a({ "x-api-key": "mda_revoked" });
    assert.ok("status" in revoked && revoked.status === 401 && /revoked/.test(revoked.message));
    const expired = await a({ "x-api-key": "mda_expired" });
    assert.ok("status" in expired && expired.status === 401 && /expired/.test(expired.message));
    const account = await a({ "x-api-key": "mda_account" });
    assert.ok("status" in account && account.status === 403 && /no model access/.test(account.message), "a platform key without a model grant keeps its old reach: none here");
    assert.deepEqual(touches, [], "last use is queued, not written inside the call");
    await (await import("../src/key-cache.ts")).flushKeyTouches();
    assert.deepEqual(touches, ["k1"], "last use written once a minute, and only for a key let in");
  } finally {
    door.setGatewayTouchForTests(null);
    door.setGatewayKeyLookupForTests(null);
  }
});

test("a suspended or paused account's keys are held at the door, and freed when it is resumed (FOL-237)", async () => {
  const { updateAdminState, setPaused } = await import("../src/admin.ts");
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_held", { tenant: "held-co" });
  add(table, "mda_other", { tenant: "free-co", id: "k2" });
  keys(table);
  try {
    const a = (k: string) => door.authenticate({ "x-api-key": k });
    await updateAdminState("held-co", { suspended: { at: new Date().toISOString(), by: "op", reason: "abuse report" } }, "op", "suspend");
    const sus = await a("mda_held");
    assert.ok("status" in sus && sus.status === 423 && sus.reason === "account_suspended" && /this organization is suspended.*Contact support/.test(sus.message), JSON.stringify(sus));
    assert.ok("who" in (await a("mda_other")), "another account is not held");
    await updateAdminState("held-co", { suspended: undefined }, "op", "restore");
    assert.ok("who" in (await a("mda_held")), "restored: the same key works");
    await setPaused("held-co", null, { pause: { by: "owner@held.test", reason: "audit" } });
    const paused = await a("mda_held");
    assert.ok("status" in paused && paused.status === 423 && paused.reason === "account_paused", "the customer's own pause holds its keys");
    await setPaused("held-co", null, { resume: { by: "owner@held.test" } });
    assert.ok("who" in (await a("mda_held")), "resumed: the same key works");
    await setPaused("held-co", "desk", { pause: { by: "owner@held.test" } });
    assert.ok("who" in (await a("mda_held")), "a paused workspace does not hold a key that belongs to no workspace");
  } finally {
    door.setGatewayKeyLookupForTests(null);
  }
});

// ------------------------------------------------------- end to end

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

const flakyCalls = new Map<string, number>();
/** claude-opus-413's body: a long refusal, sent in two parts. */
const HUGE_REFUSAL = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: SECRET-PROMPT-WORDS " + "x".repeat(20_000) } });
const VERDICT = [{ type: "dangerous_tool_use", tool_use_id: "toolu_client", result: "allowed" }];
function fakeAnthropic() {
  flakyCalls.clear();
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      // flaky-<n>: busy (529) for the first n calls on it, then as any other;
      // flaky-login: busy on the login "a" alone.
      const named = req.url === "/v1/messages" ? String(JSON.parse(body).model) : "";
      const flaky = /^flaky-(\d+)$/.exec(named);
      if (flaky || (named === "flaky-login" && req.headers.authorization === "Bearer sk-ant-oat01-pool-a")) {
        const n = (flakyCalls.get(named) ?? 0) + 1;
        flakyCalls.set(named, n);
        if (!flaky || n <= Number(flaky[1])) {
          res.writeHead(529, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
        }
      }
      // claude-opus-400 / -413: Anthropic's own 400, in its own words; the second
      // one past what the door keeps to read (19 Nov 2026).
      if (named === "claude-opus-400") {
        res.writeHead(400, { "content-type": "application/json", "request-id": "req_refused" });
        return void res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 215000 tokens > 200000 maximum" } }));
      }
      if (named === "claude-opus-413") {
        res.writeHead(400, { "content-type": "application/json" });
        res.write(HUGE_REFUSAL.slice(0, 9000));
        return void res.end(HUGE_REFUSAL.slice(9000));
      }
      // Auto mode: Claude's verdict on the actions of its own reply, in the last message_delta.
      if (req.url === "/v1/messages" && JSON.parse(body).safeguards) {
        if (/RETIRED/.test(body)) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "This check has ended", details: { error_code: "auto_mode_gateway_check_retired" } } }));
        }
        const ev = (d: { type: string }) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        return void res.end([
          { type: "message_start", message: { id: "msg_a", type: "message", role: "assistant", model: named, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
          { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_client", name: "Bash", input: {} } },
          { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, safeguard_results: VERDICT, usage: { output_tokens: 5 } },
          { type: "message_stop" },
        ].map(ev).join(""));
      }
      if (req.url === "/v1/messages" && JSON.parse(body).model === "drop-x") return void req.socket.destroy(); // gone before any reply (FOL-589)
      if (req.url === "/v1/messages" && (named === "eof-x" || named === "err-x")) {
        // Ends before its last word: a clean end with no message_stop, or an
        // error event (FOL-589).
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(300) } })}\n\n`);
        if (named === "err-x") res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`);
        return void res.end();
      }
      if (req.url === "/v1/messages" && (named === "late-x" || named === "late-err-x" || named === "slowhead-x")) {
        // A long answer: headers and message_start at once, then quiet while
        // it generates, then the rest (late-x) or an overload (late-err-x).
        // slowhead-x is slow to answer at all (250 ms), then the same as late-x.
        const answer = () => {
          res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_late" });
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_l", type: "message", role: "assistant", model: named, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
          setTimeout(() => {
            if (named === "late-err-x") {
              res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`);
              return void res.end();
            }
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "long" } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
            res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } })}\n\n`);
            res.end(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
          }, named === "slowhead-x" ? 200 : 400);
        };
        if (named === "slowhead-x") setTimeout(answer, 250);
        else answer();
        return;
      }
      if (req.url === "/v1/messages" && (named === "errw-x" || named === "ratew-x" || named === "notype-x")) {
        // A well-formed stream the provider ends on an error event (errw-x
        // overloaded, ratew-x rate limited), or a whole one sent with no
        // content type at all (notype-x).
        res.writeHead(200, named === "notype-x" ? {} : { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_e", type: "message", role: "assistant", model: named, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } })}\n\n`);
        if (named === "notype-x") {
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } })}\n\n`);
          return void res.end(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        }
        const error = named === "ratew-x" ? { type: "rate_limit_error", message: "Rate limited" } : { type: "overloaded_error", message: "Overloaded" };
        res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`);
        return void res.end();
      }
      if (req.url === "/v1/messages" && named === "drip-x") {
        // A long, healthy answer: a delta every 60 ms for about half a second,
        // then its last word on usage.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_d", type: "message", role: "assistant", model: named, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        let n = 0;
        const drip = setInterval(() => {
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "word " } })}\n\n`);
          if (++n < 8) return;
          clearInterval(drip);
          res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 50 } })}\n\n`);
          res.end(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        }, 60);
        return;
      }
      if (req.url === "/v1/messages" && JSON.parse(body).model === "refuse-x") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "WHY" } }, usage: { output_tokens: 2 } })}\n\n`);
        return void res.end(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      }
      if (req.url === "/v1/messages" && JSON.parse(body).model === "half-x") {
        // Starts its answer, then goes quiet: the caller cuts it (FOL-589).
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1000, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(300) } })}\n\n`);
        return;
      }
      if (req.url === "/v1/messages" && JSON.parse(body).model === "slow-x") {
        // Slow: every call is in flight at once.
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } })}\n\n`);
          res.end(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 2000 } })}\n\n`);
        }, 300);
        return;
      }
      if (req.url === "/codex/responses") {
        // A subscription login's address (FOL-549): streams only, names no
        // content type, wants its account header; gpt-used is used up on "a".
        const j = JSON.parse(body);
        if (!req.headers["chatgpt-account-id"]) {
          res.writeHead(401, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ detail: "no account" }));
        }
        if (j.stream !== true) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ detail: "Stream must be set to true" }));
        }
        if (j.model === "gpt-denied") {
          res.writeHead(401, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ detail: "token revoked" }));
        }
        if (j.model === "gpt-used" && req.headers["chatgpt-account-id"] === "acct-a") {
          res.writeHead(429, { "content-type": "application/json", "x-codex-primary-used-percent": "100", "x-codex-primary-reset-at": "1798529999" });
          return void res.end(JSON.stringify({ detail: "usage limit reached" }));
        }
        res.writeHead(200, { "x-codex-primary-used-percent": "3" });
        const ev = (o: object) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        ev({ type: "response.created", response: { id: "resp_c", model: j.model } });
        ev({ type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant" } });
        ev({ type: "response.output_text.delta", output_index: 0, delta: "pong" });
        const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] };
        ev({ type: "response.output_item.done", output_index: 0, item });
        ev({ type: "response.completed", response: { id: "resp_c", status: "completed", model: j.model, output: [], usage: { input_tokens: 1000, output_tokens: 2000, input_tokens_details: { cached_tokens: 0 } } } });
        return void res.end();
      }
      if (req.url?.startsWith("/model/") && req.url.endsWith("/converse-stream")) {
        // Amazon Bedrock's ConverseStream (10 Dec 2026): AWS's event stream.
        res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        for (const [t, p] of [["messageStart", { role: "assistant" }], ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "pong" }, p: "ab" }], ["contentBlockStop", { contentBlockIndex: 0 }], ["messageStop", { stopReason: "end_turn" }], ["metadata", { usage: { inputTokens: 1000, outputTokens: 2000, cacheReadInputTokens: 500, cacheWriteInputTokens: 100, totalTokens: 3600 } }]] as const) res.write(converseFrame(t, p));
        return void res.end();
      }
      if (req.url === "/v1/responses") {
        const model = JSON.parse(body).model;
        if (model === "gpt-busy") {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "7" });
          return void res.end(JSON.stringify({ error: { message: "Rate limit reached for gpt-busy" } }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (o: object) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        ev({ type: "response.created", response: { id: "resp_1", model } });
        if (model === "gpt-fail") {
          ev({ type: "response.failed", response: { error: { message: "upstream exploded" }, usage: { input_tokens: 10, output_tokens: 0 } } });
          return void res.end();
        }
        ev({ type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant" } });
        ev({ type: "response.output_text.delta", output_index: 0, delta: "pong" });
        ev({ type: "response.output_item.done", output_index: 0, item: { type: "message" } });
        ev({ type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 2000, input_tokens_details: { cached_tokens: 0 } } } });
        return void res.end();
      }
      if (req.url === "/v1beta/openai/chat/completions" && JSON.parse(body).model === "gemini-cut") {
        // Stops mid-reply: no finish reason, no [DONE] (21 Nov 2026).
        res.writeHead(200, { "content-type": "text/event-stream" });
        return void res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "half" } }] })}\n\n`);
      }
      if (req.url === "/v1beta/openai/chat/completions") {
        const j = JSON.parse(body);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "pong" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: j.model === "gemini-refuse" ? "content_filter" : "stop" }] })}\n\n`);
        if (j.stream_options?.include_usage) res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 2000 } })}\n\n`);
        return void res.end("data: [DONE]\n\n");
      }
      if (named === "claude-opus-5-5" && JSON.parse(body).speed === "fast") {
        const j = JSON.parse(body);
        const speed = j.messages[0].content;
        if (speed === "429" || speed === "529") {
          res.writeHead(Number(speed), { "content-type": "application/json", "retry-after": "60" });
          return void res.end('{"type":"error","error":{"message":"fast capacity exhausted"}}');
        }
        if (j.stream && j.max_tokens === 0) {
          // As Anthropic does: no zero-token request on a stream.
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end('{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 0 is not supported when streaming"}}');
        }
        const usage = { input_tokens: 1000, output_tokens: Math.min(2000, j.max_tokens), cache_read_input_tokens: 500, cache_creation_input_tokens: 100, ...(speed === "omit" ? {} : { speed }) };
        if (!j.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ type: "message", usage }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { id: "msg_fast", type: "message", role: "assistant", model: named, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } })}\n\n`);
        return void res.end('data: {"type":"message_stop"}\n\n');
      }
      if (req.url === "/v1/messages" && body.includes("slow-reply")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`);
        setTimeout(() => res.end(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 5 } })}\n\n`), 900);
        return;
      }
      if (req.url === "/v1/messages" || req.url === "/anthropic/v1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream", "anthropic-organization-id": "org-secret", "anthropic-workspace-id": "wrkspc-secret", "anthropic-ratelimit-requests-remaining": "9", "anthropic-fast-input-tokens-remaining": "8", "cf-ray": "ray-1", server: "cloudflare", via: "1.1 edge", "x-envoy-upstream-service-time": "9", "request-id": "req_1" });
        // A complete, well-formed Anthropic SSE sequence: the door now always
        // asks upstream for a stream and, for a non-streaming client, rebuilds
        // it into one JSON message through the real SDK, which needs the whole
        // sequence (message_stop included). Usage numbers are unchanged.
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: named || "claude-x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2000 } })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
        return;
      }
      if (req.url?.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ data: [{ id: "claude-x", type: "model" }, { id: "claude-unpriced-4", type: "model" }, { id: "claude-sonnet-4-6", type: "model" }], has_more: false, first_id: "claude-x", last_id: "claude-sonnet-4-6" }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise<{ host: string; seen: Seen[]; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ host: `127.0.0.1:${(server.address() as { port: number }).port}`, seen, close: () => server.close() }));
  });
}

async function withDoor(opts: { balance?: number | null; denied?: string[]; noKey?: boolean; deps?: Partial<import("../src/model-gateway.ts").GatewayDeps> }, table: Record<string, ApiKeyRow>, body: (ctx: { url: string; up: { host: string; seen: Seen[] } }) => Promise<void>) {
  const up = await fakeAnthropic();
  const d = await door.startGatewayDoor(0);
  usage.resetModelUsageForTests();
  setSupplyLeversForTest(opts.denied ?? [], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({
    price: (p, m) => ((p === "anthropic" && (m === "claude-x" || m === "refuse-x" || m === "slow-x" || m === "half-x" || m === "eof-x" || m === "err-x" || m === "errw-x" || m === "ratew-x" || m === "notype-x" || m === "late-x" || m === "late-err-x" || m === "slowhead-x" || m === "drip-x" || m === "drop-x" || m.startsWith("flaky-") || m === "claude-opus-400" || m === "claude-opus-413")) || (p === "deepseek" && m === "deepseek-v4") || (p === "moonshot" && m === "kimi-k3") ? PRICE : (p === "openai" && m.startsWith("gpt-")) || (p === "gemini" && m.startsWith("gemini-")) ? { ...PRICE, cacheReadPerMTok: null, cacheWritePerMTok: null } : p === "bedrock" && m.startsWith("us.amazon.") ? PRICE : null),
    balance: async () => (opts.balance === undefined ? 10 : opts.balance),
    key: () => (opts.noKey ? null : "real-anthropic-key-0000"),
    host: () => up.host,
    plainHttp: () => true,
    ...opts.deps,
  });
  keys(table);
  door.setGatewayTouchForTests(async () => {});
  try {
    await body({ url: `http://127.0.0.1:${d.port}`, up });
  } finally {
    door.setGatewayTouchForTests(null);
    gw.setGatewayDepsForTests(null);
    door.setGatewayKeyLookupForTests(null);
    await d.close();
    up.close();
  }
}

// From Claude Code unless a test says otherwise: a plan (login) key answers
// Claude Code alone (NOT_CLAUDE_CODE).
const call = (url: string, headers: Record<string, string>, model = "claude-x") =>
  fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", ...headers },
    body: JSON.stringify({ model, max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });

test("Claude Code's call is metered, sent with the platform's key, and the caller's key goes no further", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const res = await call(url, { "x-api-key": "mda_good", cookie: "s=1", "x-real-ip": "1.2.3.4", "x-stainless-os": "Windows" });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /message_delta/, "the reply streamed through");
    assert.equal(up.seen[0].headers["x-api-key"], "real-anthropic-key-0000", "the provider saw the platform's key");
    assert.equal(up.seen[0].headers.cookie, undefined, "nothing of the caller's but the allowed headers");
    assert.equal(up.seen[0].headers["user-agent"], "Anthropic/JS 0.137.0", "the Anthropic SDK's own user agent, never the caller's");
    assert.equal(up.seen[0].headers["x-real-ip"], undefined);
    assert.equal(up.seen[0].headers["x-stainless-os"], "MacOS", "the SDK's fixed value, never the caller's Windows");
    assert.equal(JSON.parse(up.seen[0].body).metadata, undefined);
    assert.equal(res.headers.get("anthropic-organization-id"), null, "the platform's organisation is not handed back");
    assert.equal(res.headers.get("anthropic-workspace-id"), null, "nor its workspace (seen on dev, 10 Nov 2026)");
    const own = Object.fromEntries([...res.headers].filter(([k]) => !/^(date|connection|keep-alive|transfer-encoding)$/.test(k)));
    const { "request-id": id, "foldrun-call-id": callId, "foldrun-server-tools": tools, "anthropic-ratelimit-requests-reset": reset, ...rest } = own;
    assert.match(id!, /^req_fr_[A-Za-z0-9_-]{16}$/, "foldrun's id, never the provider's (FOL-506)");
    assert.ok(callId && tools, "what koder and the engine read is kept");
    assert.ok(Date.parse(reset!) > Date.now() - 1000 && Date.parse(reset!) <= Date.now() + 61_000);
    // Every other header of the answer: a new one of the provider's cannot come through unseen.
    assert.deepEqual(rest, { "cache-control": "no-cache", "content-type": "text/event-stream", "anthropic-ratelimit-requests-limit": "120", "anthropic-ratelimit-requests-remaining": "119" }, "the key's own limit, not the provider's 9 (FOL-510)");
    assert.equal(await usage.spentByJob("acme", "gateway:k1"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "booked against the key's own job");
    assert.equal(await usage.spentByJob("acme", "gateway:other"), 0);
  });
});

test("a metered call answers with its own call id; the account reads its tokens, list price and charge by it, no other account does (6 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url }) => {
    const res = await call(url, { "x-api-key": "mda_good" });
    assert.equal(res.status, 200);
    await res.text();
    const id = res.headers.get("foldrun-call-id");
    assert.ok(id && /^mu_[0-9a-f]{16,}$/.test(id), `a call id: ${id}`);
    const [row] = await usage.callCosts("acme", [id!, "not an id", id!], 1.2);
    assert.ok(row, "found");
    assert.equal(row.id, id);
    assert.equal(row.status, "closed");
    assert.deepEqual([row.tokens.input, row.tokens.output], [1000, 2000]);
    assert.equal(row.listUsd, Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "the provider's list price for those tokens");
    assert.ok(row.chargedUsd >= row.listUsd, "charged at the margin it was held at");
    assert.deepEqual(await usage.callCosts("other-account", [id!]), [], "never another account's call");
    assert.deepEqual(await usage.callCosts("acme", []), []);
  });
});

test("a Bearer token works too, and the free routes pass unmetered", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url }) => {
    const res = await call(url, { authorization: "Bearer mda_good" });
    assert.equal(res.status, 200);
    await res.text();
    const models = await fetch(`${url}/v1/models`, { headers: { "x-api-key": "mda_good" } });
    assert.equal(models.status, 200);
    const listed = JSON.parse(await models.text());
    // Only what foldrun has a price for (25 Nov 2026): a listed model that is
    // refused when called was the bug.
    assert.deepEqual(listed.data.map((m: { id: string }) => m.id), ["claude-x"]);
    assert.equal(listed.last_id, "claude-x", "one page: its ids are what is left");
    assert.equal(listed.has_more, false);
    assert.equal(await usage.spentByJob("acme", "gateway:k1"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "the model list cost nothing");
  });
});

test("the key's own cap stops it after it is spent, in Anthropic's error shape", async () => {
  const table: Record<string, ApiKeyRow> = {};
  // Held at about $0.06 a call, closed at $0.033: room for the first, not a second.
  add(table, "mda_small", { gateway: { capUsd: 0.07, dailyUsd: null } });
  await withDoor({}, table, async ({ url, up }) => {
    const first = await call(url, { "x-api-key": "mda_small" });
    assert.equal(first.status, 200);
    await first.text();
    const second = await call(url, { "x-api-key": "mda_small" });
    assert.equal(second.status, 402, "a 402, which Claude Code does not retry for minutes as it does a 429");
    const err = (await second.json()) as { type: string; error: { type: string; message: string } };
    assert.equal(err.type, "error");
    assert.equal(err.error.type, "billing_error");
    assert.match(err.error.message, /spending limit/);
    assert.equal(up.seen.length, 1, "the second call never left");
  });
});

test("a daily limit counts today only", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_day", { gateway: { capUsd: null, dailyUsd: 0.07 } });
  await withDoor({}, table, async ({ url }) => {
    const first = await call(url, { "x-api-key": "mda_day" });
    assert.equal(first.status, 200);
    await first.text();
    const second = await call(url, { "x-api-key": "mda_day" });
    assert.equal(second.status, 402);
    assert.match(((await second.json()) as { error: { message: string } }).error.message, /daily limit/);
  });
});

test("no key for the provider on this platform: 503 that says it is not set up and a retry will not help (dev, 20 Nov 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({ noKey: true }, table, async ({ url, up }) => {
    const r = await call(url, { "x-api-key": "mda_good" });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("x-should-retry"), "false", "an SDK must not retry it (Codex)");
    const text = await r.text();
    assert.match(text, /'s models are not available right now, and trying again will not help/);
    assert.doesNotMatch(text, /for a moment/);
    assert.equal(up.seen.length, 0, "nothing sent");
  });
});

test("a plan bought since the last look, with no platform key to fall back on: the plan is read now, not refused as 'no usable key' (prod, 28 Nov 2026)", async (t) => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", { gateway: { capUsd: null, dailyUsd: null } });
  let bought = false;
  let asked = 0;
  let readNow = 0;
  door.setGatewayAccountRouteForTests((_t, want) => {
    asked++;
    // The real route says "refused" when no key is usable (Codex): that case.
    return bought ? { kind: "login" } : { kind: "refused", reason: "no model provider is available on this platform right now" };
  });
  door.setGatewaySubscribedNowForTests(async () => {
    readNow++;
    bought = true;
    return true;
  });
  t.after(() => {
    door.setGatewaySubscribedNowForTests(null);
    door.setGatewayAccountRouteForTests((_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" }));
  });
  await withDoor({ noKey: true }, table, async ({ url }) => {
    const r = await call(url, { "x-api-key": "mda_good" });
    const text = await r.text();
    assert.equal(readNow, 1, "the plan is read once, live");
    assert.equal(asked, 2, "and the route is asked again with it");
    assert.doesNotMatch(text, /trying again will not help/, "not the no-key refusal");
    assert.match(text, /Claude is not available here right now/, "it went the plan's way (here: no login pool on this test install)");
  });
  // Not bought: the live read says no, and the refusal stands as before.
  bought = false;
  asked = 0;
  door.setGatewaySubscribedNowForTests(async () => false);
  await withDoor({ noKey: true }, table, async ({ url }) => {
    const r = await call(url, { "x-api-key": "mda_good" });
    assert.equal(r.status, 503);
    assert.match(await r.text(), /trying again will not help/);
    assert.equal(asked, 1);
  });
});

test("the account must stand: out of credit is a 402, nothing sent", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({ balance: 0 }, table, async ({ url, up }) => {
    const res = await call(url, { "x-api-key": "mda_good" });
    assert.equal(res.status, 402);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /out of credits/);
    assert.equal(up.seen.length, 0);
  });
});

test("unknown routes, malformed batches, unpriced models and bad keys are refused", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const other = await fetch(`${url}/v1/files`, { headers: { "x-api-key": "mda_good" } });
    assert.equal(other.status, 404);
    const batch = await fetch(`${url}/v1/messages/batches`, { method: "POST", headers: { "x-api-key": "mda_good" }, body: "{}" });
    assert.equal(batch.status, 400);
    const bad = await call(url, { "x-api-key": "mda_wrong" });
    assert.equal(bad.status, 401);
    const unpriced = await call(url, { "x-api-key": "mda_good" }, "claude-unknown");
    assert.equal(unpriced.status, 404);
    // Not a money problem: the answer leads with picking a model (FOL-591).
    const said = JSON.parse(await unpriced.text()).error;
    assert.equal(said.foldrun?.code, "model_unavailable");
    assert.match(said.message, /^Pick a model foldrun offers .*claude-unknown is not offered/);
    assert.equal(up.seen.length, 0, "none of it reached the provider");
    const ok = await fetch(`${url}/healthz`);
    assert.equal(ok.status, 200);
  });
});

test("a refusal carries its own request id, in the body and the header, as a call that went through does (FOL-402)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const ids = new Set<string>();
    const one = async (res: Response, status: number) => {
      assert.equal(res.status, status);
      const body = JSON.parse(await res.text()) as { type: string; request_id?: string; error: { type: string; message: string } };
      assert.equal(body.type, "error", "Anthropic's shape is kept");
      assert.match(body.request_id ?? "", /^req_fr_[A-Za-z0-9_-]{16}$/, "the id is in the body");
      assert.equal(res.headers.get("request-id"), body.request_id, "and in the request-id header, the same one");
      ids.add(body.request_id!);
      return body;
    };
    // A bad key (401), no key at all (401), an unpriced model (404 with a catalog fix): each its own id.
    await one(await call(url, { "x-api-key": "mda_wrong" }), 401);
    const nokey = await one(await call(url, {}), 401);
    assert.match(nokey.error.message, /foldrun key/i, "the message is as before");
    await one(await call(url, { "x-api-key": "mda_good" }, "claude-unknown"), 404);
    await one(await fetch(`${url}/v1/files`, { headers: { "x-api-key": "mda_good" } }), 404);
    assert.equal(ids.size, 4, "one id per refusal");
    assert.equal(up.seen.length, 0, "none of it reached the provider");
    // A call that goes through carries ours too (FOL-506).
    const ok = await call(url, { "x-api-key": "mda_good" });
    assert.equal(ok.status, 200);
    await ok.text();
    assert.match(ok.headers.get("request-id") ?? "", /^req_fr_[A-Za-z0-9_-]{16}$/);
  });
});

test("a call held for a suspended or paused account is refused with a request id too (FOL-402, FOL-237)", async () => {
  const { updateAdminState, setPaused } = await import("../src/admin.ts");
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const held = async (code: string) => {
      const res = await call(url, { "x-api-key": "mda_good" });
      assert.equal(res.status, 423);
      const body = JSON.parse(await res.text()) as { request_id?: string; error: { code?: string } };
      assert.equal(body.error.code, code);
      assert.match(body.request_id ?? "", /^req_fr_/);
      assert.equal(res.headers.get("request-id"), body.request_id);
    };
    try {
      await updateAdminState("acme", { suspended: { at: new Date().toISOString(), by: "op", reason: "abuse report" } }, "op", "suspend");
      await held("account_suspended");
      await updateAdminState("acme", { suspended: undefined }, "op", "restore");
      await setPaused("acme", null, { pause: { by: "owner@acme.test", reason: "audit" } });
      await held("account_paused");
    } finally {
      await updateAdminState("acme", { suspended: undefined }, "op", "restore");
      await setPaused("acme", null, { resume: { by: "owner@acme.test" } });
    }
    assert.equal(up.seen.length, 0, "none of it reached the provider");
  });
});

test("calls at once cannot pass the key's cap together: the limit is held with each call's estimate (Codex review)", async () => {
  // Each call is held at about $0.06 (4000 output tokens at $15/M): a $0.10
  // cap has room for one in flight, not three.
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_tight", { gateway: { capUsd: 0.1, dailyUsd: null } });
  await withDoor({}, table, async ({ url, up }) => {
    const all = await Promise.all([1, 2, 3].map(() => call(url, { "x-api-key": "mda_tight" }, "slow-x")));
    const codes = all.map((r) => r.status).sort();
    await Promise.all(all.map((r) => r.text()));
    assert.deepEqual(codes, [200, 402, 402]);
    assert.equal(up.seen.length, 1, "only the admitted call reached the provider");
  });
});

test("a call keeps the margin it was held at: a margin changed later re-prices nothing (Codex review)", async (t) => {
  const { billing } = await import("../src/billing.ts");
  if (!billing().modelChargeOf) return t.skip("the public edition has no margin");
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  const prev = process.env.FOLDRUN_MARGIN;
  process.env.FOLDRUN_MARGIN = "2";
  try {
    if (gw.chargeMargin() !== 2) return t.skip("the margin is not read from FOLDRUN_MARGIN here");
    await withDoor({}, table, async ({ url }) => {
      const res = await call(url, { "x-api-key": "mda_good" });
      await res.text();
      const cost = Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6));
      process.env.FOLDRUN_MARGIN = "1";
      assert.equal(gw.chargeMargin(), 1);
      assert.equal(await usage.spentByJob("acme", "gateway:k1", undefined, gw.chargeMargin()), Number((cost * 2).toFixed(6)), "charged at 2×, still, after the margin dropped");
    });
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_MARGIN;
    else process.env.FOLDRUN_MARGIN = prev;
  }
});

test("the query string goes on to the provider; the route is still checked on the path alone (Codex review)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    // The model list kept to foldrun's prices is asked for whole (25 Nov
    // 2026): a page of it can never come back empty to a paging SDK.
    const r = await fetch(`${url}/v1/models?limit=1`, { headers: { "x-api-key": "mda_good" } });
    const page = JSON.parse(await r.text());
    assert.deepEqual([page.data.length, page.has_more], [1, false], "the caller's limit, over the priced models alone");
    assert.equal(up.seen.at(-1)!.path, "/v1/models?limit=1000");
    const off = await fetch(`${url}/v1/files?x=1`, { headers: { "x-api-key": "mda_good" } });
    assert.equal(off.status, 404);
  });
});

test("GET /v1/models lists foldrun's other models after Claude's, and pages over both (owner, 16 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  const kimi = { type: "model" as const, id: "bedrock/us.amazon.ergo-1.0", display_name: "us.amazon.ergo-1.0 (Amazon Bedrock)", created_at: "1970-01-01T00:00:00Z" };
  // A row with no price a call could be charged by is left out (Codex review).
  const unpriced = { ...kimi, id: "bedrock/global.nothing-priced", display_name: "x" };
  door.setGatewayCatalogueModelsForTests(async () => [kimi, unpriced]);
  try {
    await withDoor({}, table, async ({ url, up }) => {
      const all = JSON.parse(await (await fetch(`${url}/v1/models`, { headers: { "x-api-key": "mda_good" } })).text());
      const ids = all.data.map((m: { id: string }) => m.id);
      assert.equal(ids.at(-1), kimi.id, "the catalogue's model comes after the provider's own");
      assert.ok(ids.length > 1, "Claude's own list is still there");
      assert.deepEqual(all.data.at(-1), kimi);
      assert.equal(up.seen.at(-1)!.path, "/v1/models?limit=1000", "the provider's list is asked for whole, so the merged list pages right");
      const last = ids.at(-2);
      const page = JSON.parse(await (await fetch(`${url}/v1/models?after_id=${encodeURIComponent(last)}`, { headers: { "x-api-key": "mda_good" } })).text());
      assert.deepEqual(page.data.map((m: { id: string }) => m.id), [kimi.id]);
      assert.ok(!ids.includes(unpriced.id), "an unpriced catalogue row is not listed");
      const retired = JSON.parse(await (await fetch(`${url}/v1/models?lifecycle=retired`, { headers: { "x-api-key": "mda_good" } })).text());
      assert.ok(!retired.data.some((m: { id: string }) => m.id === kimi.id), "a list asked for retired models gets no active catalogue rows");
    });
  } finally {
    door.setGatewayCatalogueModelsForTests(null);
  }
});

test("Fable visibility depends on coverage only for plan-only keys", async () => {
  const { billing } = await import("../src/billing.ts");
  const b = billing();
  const original = b.fableIncluded;
  try {
    b.fableIncluded = async () => false;
    assert.equal(await door.fableListing("acme", false, true), "credits");
    assert.equal(await door.fableListing("acme", true, true), "hidden");
    b.fableIncluded = async () => true;
    assert.equal(await door.fableListing("acme", true, true), "included");
  } finally {
    if (original) b.fableIncluded = original;
    else delete b.fableIncluded;
  }
});

test("GET /v1/models lists Fable for credits when subscription credit excludes it", async t => {
  const { Readable } = await import("node:stream");
  const { text } = await import("node:stream/consumers");
  const { hop_ } = await import("../src/ssrf.ts");
  const b = (await import("../src/billing.ts")).billing();
  const original = b.fableIncluded;
  b.fableIncluded = async () => false;
  t.after(() => { if (original) b.fableIncluded = original; else delete b.fableIncluded; });
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good");
  add(table, "mda_plan", { id: "plan", gateway: { credential: "account", capUsd: null, dailyUsd: null, walletUsd: 0 } });
  keys(table);
  t.after(() => door.setGatewayKeyLookupForTests(null));
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({ price: () => PRICE, key: () => "fake", host: () => "provider.example.com", balance: async () => 10 });
  t.after(() => gw.setGatewayDepsForTests(null));
  const id = "claude-fable-5-2";
  t.mock.method(hop_, "fetch", async () => Response.json({ data: [{ id, type: "model" }], has_more: false }));
  for (const [key, expected] of [["mda_good", true], ["mda_plan", false]] as const) {
    const req = Object.assign(Readable.from([]), { method: "GET", url: "/v1/models", complete: true, headers: { "x-api-key": key } });
    const res = new door.GatewayResponseForTests();
    const body = text(res.out);
    await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    const reply = await body;
    assert.equal(res.statusCode, 200, reply);
    assert.equal(JSON.parse(reply).data.some((m: { id: string }) => m.id === id), expected, key);
  }
});

test("activeListed: a list takes catalogue rows unless it asks only for other lifecycles", () => {
  assert.equal(door.activeListed(""), true);
  assert.equal(door.activeListed("?limit=5"), true);
  assert.equal(door.activeListed("?lifecycle=active"), true);
  assert.equal(door.activeListed("?lifecycle[]=deprecated&lifecycle[]=active"), true);
  assert.equal(door.activeListed("?lifecycle=retired"), false);
  assert.equal(door.activeListed("?lifecycle=deprecated,retired"), false);
});

test("pricedModels puts the extra rows after the provider's, once each", () => {
  const body = JSON.stringify({ data: [{ id: "a" }, { id: "b" }], has_more: false });
  const x = (id: string) => ({ type: "model" as const, id, display_name: id, created_at: "1970-01-01T00:00:00Z" });
  const got = JSON.parse(door.pricedModels(body, "", () => true, [x("b"), x("bedrock/k")]) as string);
  assert.deepEqual(got.data.map((m: { id: string }) => m.id), ["a", "b", "bedrock/k"]);
  assert.deepEqual(JSON.parse(door.pricedModels(body, "?limit=2", () => true, [x("bedrock/k")]) as string).has_more, true);
});

test("a caller gone while the call is being admitted is never sent upstream (Codex review)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    // Slow admission (the balance read), after the body is in: the caller
    // leaves while it waits.
    gw.setGatewayDepsForTests({
      price: (p, m) => (p === "anthropic" && m === "claude-x" ? PRICE : null),
      balance: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return 10;
      },
      key: () => "real-anthropic-key-0000",
      host: () => up.host,
      plainHttp: () => true,
    });
    const req = http.request(`${url}/v1/messages`, { method: "POST", headers: { "x-api-key": "mda_good", "content-type": "application/json" } });
    req.on("error", () => {});
    req.end(JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }));
    await new Promise((r) => setTimeout(r, 150));
    req.destroy();
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(up.seen.length, 0, "nothing reached the provider");
    assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0, "and nothing was charged");
  });
});

test("stopping the door lets a call in flight finish, and closes what is left at the deadline (Codex review)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const inflight = call(url, { "x-api-key": "mda_good" }, "slow-x"); // the provider answers after 300 ms
    await new Promise((r) => setTimeout(r, 100));
    const stopped = door.stopGatewayDoor(5_000);
    const res = await inflight;
    assert.equal(res.status, 200, "the call in flight finished");
    assert.match(await res.text(), /message_delta/);
    assert.equal(await stopped, true, "it drained on its own, before the deadline");
    assert.equal(up.seen.length, 1);
    assert.equal(await usage.spentByJob("acme", "gateway:k1"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "charged what it used, not its hold");
  });
});

// ------------------------------------------- the operator's Claude login

test("with a login pool: the pool picks the login, is told what each reply used, refuses a used-up share, and /v1/usage shows the share", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const picks: { keyId: string; model: string | null }[] = [];
  const records: { login: string; model: string | null; usage: unknown; status: number; headers: Record<string, string>; streamed?: boolean }[] = [];
  let full = false;
  door.setGatewayLoginPoolForTests(() => ({
    async pick(who, model) {
      picks.push({ keyId: who.keyId, model });
      if (full) return { refuse: { status: 402, message: "your share of this window is used" } };
      return { login: "b", token: "sk-ant-oat01-pool-b" };
    },
    async record(_who, c) {
      records.push(c);
    },
    async shareOf() {
      return { windows: [{ name: "window", used: 0.5, share: 2, resetsAt: "2026-11-14T05:00:00.000Z" }, { name: "week", used: 3, share: 3, resetsAt: "2026-11-19T00:00:00.000Z" }] };
    },
  }));
  try {
    await withDoor({ balance: 0 }, table, async ({ url, up }) => {
      const r1 = await call(url, { "x-api-key": "mda_login" });
      assert.equal(r1.status, 200);
      await r1.text();
      assert.equal(up.seen[0].headers.authorization, "Bearer sk-ant-oat01-pool-b", "sent on the login the pool picked");
      assert.deepEqual(picks, [{ keyId: "k1", model: "claude-x" }]);
      // The record lands after the reply ends.
      for (let i = 0; i < 50 && !records.length; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(records.length, 1, "told once");
      assert.equal(records[0].login, "b");
      assert.equal(records[0].status, 200);
      assert.deepEqual(records[0].usage, { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 });
      assert.equal(records[0].headers["anthropic-ratelimit-requests-remaining"], "9", "the provider's rate headers reach the pool");
      assert.equal(records[0].streamed, true, "the pool hears the reply was a stream (a streamed empty reply answered nothing)");
      assert.notEqual(r1.headers.get("anthropic-ratelimit-requests-remaining"), "9", "and still not the caller, who is told the key's own");

      full = true;
      const r2 = await call(url, { "x-api-key": "mda_login" });
      assert.equal(r2.status, 402);
      assert.match(await r2.text(), /your share of this window is used/);
      assert.equal(up.seen.length, 1, "a refused call is not sent");

      const u = await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_login" } });
      const j = (await u.json()) as { metered: boolean; share?: unknown; limits?: { name: string; percent: number | null; resetsAt: string }[] };
      assert.equal(j.metered, false);
      assert.equal(j.share, undefined, "amounts are the operator's: percentages only");
      assert.deepEqual(j.limits, [{ name: "window", percent: 25, resetsAt: "2026-11-14T05:00:00.000Z" }, { name: "week", percent: 100, resetsAt: "2026-11-19T00:00:00.000Z" }]);
      door.resetGatewayUsageCacheForTests();
      const line = await (await fetch(`${url}/v1/usage?format=line`, { headers: { "x-api-key": "mda_login" } })).text();
      assert.equal(line.trim(), "foldrun · window 25% · week 100% · limit reached");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("extra usage (15 Nov 2026): past its share, a login key goes on as a metered call on the platform's key, paid from the wallet — or says why it cannot", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const records: unknown[] = [];
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return { refuse: { status: 402, message: "your Claude Code Pro limit is reached", wallet: true } };
    },
    async record(_who, c) {
      records.push(c);
    },
    async shareOf() {
      return null;
    },
  }));
  try {
    await withDoor({}, table, async ({ url, up }) => {
      const r = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_login", "anthropic-beta": "claude-code-20250219" },
        body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(r.status, 200);
      await r.text();
      const h = up.seen[0].headers;
      assert.equal(h["x-api-key"], "real-anthropic-key-0000", "sent on the platform's own key");
      assert.equal(h.authorization, undefined, "no login token");
      assert.equal(h["anthropic-beta"], "claude-code-20250219", "no OAuth beta");
      assert.match(up.seen[0].body, /"cache_control":\{"type":"ephemeral"\}/, "the cache point as the caller sent it");
      assert.doesNotMatch(up.seen[0].body, /"ttl":"1h"/, "the subscription's hour-long cache points are not put on a metered call");
      assert.ok((await usage.spentByJob("acme", "gateway:k1")) > 0, "metered against the key's job");
      assert.equal(records.length, 0, "the pool is not told of a call that was not on a login");
    });
    await withDoor({ balance: 0 }, table, async ({ url, up }) => {
      const r = await call(url, { "x-api-key": "mda_login" });
      assert.equal(r.status, 402);
      assert.match(await r.text(), /your Claude Code Pro limit is reached\. Credits can't pay for it either: .*out of credits/);
      assert.equal(up.seen.length, 0);
    });
    await withDoor({}, table, async ({ url, up }) => {
      // A model not on the price list is said alone, not blamed on a wallet that has money (FOL-591).
      const r = await call(url, { "x-api-key": "mda_login" }, "claude-unknown");
      assert.equal(r.status, 404);
      const text = await r.text();
      assert.match(text, /claude-unknown is not offered/);
      assert.doesNotMatch(text, /Credits can't pay/);
      assert.equal(up.seen.length, 0);
    });
    await withDoor({ noKey: true }, table, async ({ url, up }) => {
      // No foldrun API key (owner, 2 Dec 2026): every login busy is a wait,
      // said with the limit and when — never "no Claude API key".
      const r = await call(url, { "x-api-key": "mda_login" });
      assert.equal(r.status, 503);
      assert.ok(Number(r.headers.get("retry-after")) >= 60);
      const text = await r.text();
      assert.match(text, /"message":"Claude is busy right now\. Please try again\."/);
      assert.match(text, /supply_busy/);
      assert.doesNotMatch(text, /API key/);
      assert.equal(up.seen.length, 0);
      assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0, "nothing held or charged");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("extra usage on a login (owner, 15 Nov 2026): past its share while a login has room, the call stays on the login, metered — the wallet pays the API price; no API key needed", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const records: unknown[] = [];
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return { login: "l1", token: "login-token-1", extra: "your Claude Code Pro limit is reached" };
    },
    async record(_who, c) {
      records.push(c);
    },
    async shareOf() {
      return null;
    },
  }));
  try {
    for (const noKey of [false, true]) {
      await withDoor(noKey ? { noKey: true } : {}, table, async ({ url, up }) => {
        const r = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_login", "anthropic-beta": "claude-code-20250219", "user-agent": "claude-cli/2.1.3 (external, cli)" },
          body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(r.status, 200, noKey ? "no API key on the platform: the login serves it" : "served");
        await r.text();
        const h = up.seen[0].headers;
        assert.equal(h.authorization, "Bearer login-token-1", "on the login");
        assert.equal(h["x-api-key"], undefined, "not on the platform's key");
        assert.match(h["anthropic-beta"] ?? "", /oauth-2025-04-20/, "the login's OAuth beta");
        assert.doesNotMatch(up.seen[0].body, /"ttl":"1h"/, "priced as the API would: the cache points as the caller sent them");
        assert.equal(JSON.parse(up.seen[0].body).system[0].text, door.CLAUDE_CODE_IDENTITY, "still the subscription's credential: Claude Code's line opens the call");
        assert.ok((await usage.spentByJob("acme", "gateway:k1")) > 0, "metered against the key's job: the wallet pays");
        assert.equal(records.length > 0, true, "the pool counts it against the login, so its own limits hold");
        records.length = 0;
      });
    }
    await withDoor({ balance: 0 }, table, async ({ url, up }) => {
      const r = await call(url, { "x-api-key": "mda_login" });
      assert.equal(r.status, 402);
      assert.match(await r.text(), /your Claude Code Pro limit is reached\. Credits can't pay for it either: .*out of credits/);
      assert.equal(up.seen.length, 0, "nothing sent");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("the gateway says which logins it holds when it starts (FOL-173): plans do not read sold out on an idle gateway", async () => {
  const told: Date[] = [];
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return { refuse: { status: 503, message: "unused" } };
    },
    async record() {},
    async shareOf() {
      return null;
    },
    async announce(now) {
      told.push(now);
    },
  }));
  try {
    await withDoor({}, {}, async () => {
      for (let i = 0; i < 20 && !told.length; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(told.length, 1, "once at start, then hourly");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
  }
});

test("a login key sends the operator's Claude login as a Bearer with the OAuth beta, unmetered, read fresh each call", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-login-")), "claude-oauth-token");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-first\n");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  door.setGatewayLoginAllowedForTests((t) => t === "acme");
  try {
    await withDoor({ balance: 0 }, table, async ({ url, up }) => {
      // Out of credits on purpose: the login is not foldrun's models, so the balance is not asked.
      const r1 = await call(url, { "x-api-key": "mda_login", "anthropic-beta": "claude-code-20250219" });
      assert.equal(r1.status, 200);
      await r1.text();
      const h = up.seen[0].headers;
      assert.equal(h.authorization, "Bearer sk-ant-oat01-first");
      assert.equal(h["x-api-key"], undefined, "the login is never sent as an API key");
      assert.equal(h["anthropic-beta"], "claude-code-20250219,oauth-2025-04-20");
      // The refresher rewrites the file: the next call carries the new token, no restart.
      fs.writeFileSync(tokenFile, "sk-ant-oat01-second\n");
      const r2 = await call(url, { "x-api-key": "mda_login" });
      await r2.text();
      assert.equal(up.seen[1].headers.authorization, "Bearer sk-ant-oat01-second");
      assert.equal(up.seen[1].headers["anthropic-beta"], "oauth-2025-04-20");
      assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0, "not metered, not billed");
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("a login key refuses unpriced fast mode, a priority tier and a non-global region", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-login-")), "claude-oauth-token");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-first\n");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  door.setGatewayLoginAllowedForTests((t) => t === "acme");
  const ask = (url: string, extra: Record<string, unknown>) => fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_login" },
    body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
  });
  try {
    await withDoor({ balance: 0 }, table, async ({ url, up }) => {
      for (const extra of [{ speed: "fast" }, { service_tier: "auto" }, { inference_geo: "us" }, { speed: { toString: 1 } }]) {
        const r = await ask(url, extra);
        assert.equal(r.status, 400, JSON.stringify(extra));
        assert.match(await r.text(), extra.speed === "fast" ? /fast mode is not offered for anthropic\/claude-x/ : /not offered on this key/);
      }
      assert.equal(up.seen.length, 0, "nothing reached the provider");
      const ok = await ask(url, { speed: "standard", service_tier: "standard_only", inference_geo: "global" });
      assert.equal(ok.status, 200, "the standard price passes");
      await ok.text();
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("fast mode uses the console rate and wallet top-ups on API keys and pooled logins", async (t) => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_metered", {});
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const model = "claude-opus-5-5";
  const beta = "fast-mode-2026-02-01";
  const fastRate = { ...PRICE, inputPerMTok: 9, outputPerMTok: 48, cacheReadPerMTok: 0.8, cacheWritePerMTok: 12 };
  const prices = new Map([[model, PRICE]]);
  const { billing } = await import("../src/billing.ts");
  let margin = 1.25;
  const loginSpeeds: (string | undefined)[] = [];
  const operatorSpeeds: (string | undefined)[] = [];
  const b = billing();
  const oldCharge = b.modelChargeOf;
  b.modelChargeOf = (usd) => usd * margin;
  t.after(() => {
    if (oldCharge) b.modelChargeOf = oldCharge;
    else delete b.modelChargeOf;
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  });
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick(_who, _model, _now, metered) {
      assert.equal(metered, true, "the login's subscription share is bypassed");
      return { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record(_who, reply) {
      assert.equal(reply.extra, true);
      if (reply.usage) loginSpeeds.push(reply.speed);
    },
    async operatorPick() { return { login: "op", token: "sk-ant-oat01-pool-op" }; },
    async operatorRecord(reply) { if (reply.usage) operatorSpeeds.push(reply.speed); },
    async shareOf() { return null; },
  }));
  let credits = 10;
  let bound = 0;
  const deps: Partial<import("../src/model-gateway.ts").GatewayDeps> = {
    price: (provider, id) => provider === "anthropic" ? prices.get(id) ?? null : null,
    toppedUp: async () => credits,
    walletOnlyRoom: async (_tenant, charge) => { bound = charge; return null; },
    planCover: async () => ({ kind: "covered" }),
  };
  await withDoor({ deps }, table, async ({ url, up }) => {
    const ask = (token: string, replySpeed: string, stream = false, sendBeta = true, maxTokens = 4000) => fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token, "user-agent": "claude-cli/2.1.3 (external, cli)", ...(sendBeta ? { "anthropic-beta": beta } : {}) },
      body: JSON.stringify({ model, speed: "fast", max_tokens: maxTokens, stream, messages: [{ role: "user", content: replySpeed }] }),
    });

    const missing = await ask("mda_login", "fast");
    assert.equal(missing.status, 400);
    assert.match(await missing.text(), /fast mode is not offered for anthropic\/claude-opus-5-5/);
    const standardCall = () => call(url, { "x-api-key": "mda_metered", "anthropic-beta": beta }, model);
    await (await standardCall()).text();
    const before = up.seen.at(-1)!;
    prices.set(`fast:${model}`, fastRate);
    await (await standardCall()).text();
    const after = up.seen.at(-1)!;
    assert.equal(after.body, before.body, "enabling fast pricing leaves standard request bytes intact");
    assert.equal(after.headers["anthropic-beta"], undefined);
    assert.equal(before.headers["anthropic-beta"], undefined);
    margin = 1.19;
    assert.equal((await ask("mda_metered", "fast")).status, 400, "below the minimum margin");
    margin = 1.25;
    credits = 0;
    const empty = await ask("mda_login", "fast");
    assert.equal(empty.status, 402);
    assert.equal((await empty.json()).error.code, "wallet_only_unfunded");
    assert.equal(up.seen.length, 2, "only the two standard calls were sent");
    credits = 10;

    const warm = await ask("mda_login", "fast", false, true, 0);
    assert.equal(warm.status, 200);
    const reply = await warm.json();
    const sent = up.seen.at(-1)!;
    assert.equal(sent.headers.authorization, "Bearer sk-ant-oat01-pool-a");
    assert.equal(JSON.parse(sent.body).max_tokens, 0);
    assert.equal(reply.usage.output_tokens, 0);
    // A zero-token cache pre-warm goes up as it came, not as a stream:
    // Anthropic refuses max_tokens: 0 on a stream.
    assert.equal(JSON.parse(sent.body).stream, false, "a pre-warm is not turned into a stream");
    const inputBound = gw.estimateOf(Buffer.byteLength(sent.body) * 3, 0, fastRate, gw.WALLET_BOUND_EXTRA_TOKENS, false);
    assert.equal(bound, inputBound * margin);
    const [warmCost] = await usage.callCosts("acme", [warm.headers.get("foldrun-call-id")!]);
    assert.equal(warmCost.status, "closed");
    assert.equal(warmCost.tokens.output, 0);
    const warmUsd = gw.costOf({ input: 1000, output: 0, cacheRead: 500, cacheWrite: 100 }, fastRate);
    assert.equal(warmCost.chargedUsd, Number((warmUsd * margin).toFixed(6)));

    await withRetryEnv({ FOLDRUN_GATEWAY_RETRIES: "0" }, async () => {
      for (const status of [429, 529]) {
        const busy = await ask("mda_login", String(status));
        assert.equal(busy.status, status);
        assert.equal(busy.headers.get("retry-after"), "60");
        await busy.text();
        const [row] = await usage.callCosts("acme", [busy.headers.get("foldrun-call-id")!]);
        assert.equal(row.chargedUsd, 0);
      }
    });

    const tokens = { input: 1000, output: 2000, cacheRead: 500, cacheWrite: 100 };
    for (const [token, replySpeed, stream, sendBeta] of [
      ["mda_metered", "fast", false, true], ["mda_login", "fast", true, false],
      ["mda_login", "standard", false, true], ["mda_metered", "omit", false, false], ["mda_login", "omit", false, false],
    ] as const) {
      const r = await ask(token, replySpeed, stream, sendBeta);
      assert.equal(r.status, 200);
      if (stream) assert.match(await r.text(), /"speed":"fast"/);
      else assert.equal((await r.json()).usage.speed, replySpeed === "omit" ? undefined : replySpeed);
      const sent = up.seen.at(-1)!;
      assert.equal(JSON.parse(sent.body).speed, "fast");
      assert.equal(JSON.parse(sent.body).model, model);
      assert.equal(sent.headers["anthropic-beta"]?.includes(beta) ?? false, sendBeta);
      if (token === "mda_login") assert.equal(sent.headers.authorization, "Bearer sk-ant-oat01-pool-a");
      assert.ok(bound >= 4000 * fastRate.outputPerMTok / 1e6 * margin, "reserved at the fast rate");
      const day = usage.dayOf(new Date());
      const row = (await usage.callsInDays("acme", day, day)).find((c) => c.id === r.headers.get("foldrun-call-id"))!;
      assert.equal(row.status, "closed");
      assert.equal(row.payerReason, gw.WALLET_TOPUP_REASON);
      assert.ok(!row.covered);
      assert.equal(row.margin, margin);
      assert.equal(row.costUsd, Number(gw.costOf(tokens, replySpeed === "standard" ? PRICE : fastRate).toFixed(6)));
    }
    assert.deepEqual(loginSpeeds, ["fast", "fast", "standard", "fast"]);

    door.setGatewayAccountRouteForTests(() => ({ kind: "operator" }));
    const operator = await ask("mda_metered", "omit");
    assert.equal(operator.status, 200);
    await operator.text();
    assert.equal(up.seen.at(-1)!.headers.authorization, "Bearer sk-ant-oat01-pool-op");
    assert.deepEqual(operatorSpeeds, ["fast"]);
  });
});

test("Claude Code identity: a plan key's call from Claude Code opens with the line; one that has it, and other clients, are left alone", () => {
  const ID = door.CLAUDE_CODE_IDENTITY;
  const run = (body: unknown) => JSON.parse(door.withClaudeCodeIdentity(Buffer.from(JSON.stringify(body)))!.toString());
  const msgs = [{ role: "user", content: "hi" }];
  // No system prompt, an empty one, a string, a list: the line comes first and nothing is lost.
  assert.deepEqual(run({ model: "m", messages: msgs }).system, [{ type: "text", text: ID }]);
  assert.deepEqual(run({ model: "m", system: "", messages: msgs }).system, [{ type: "text", text: ID }]);
  assert.deepEqual(run({ model: "m", system: "Write a title.", messages: msgs }).system, [{ type: "text", text: ID }, { type: "text", text: "Write a title." }]);
  const cached = { type: "text", text: "Write a title.", cache_control: { type: "ephemeral" } };
  assert.deepEqual(run({ model: "m", system: [cached], messages: msgs }).system, [{ type: "text", text: ID }, cached]);
  assert.deepEqual(run({ model: "m", system: [cached], messages: msgs }).messages, msgs);
  // Claude Code's real shape (claude-cli 2.1.326): its billing header first.
  const BILL = { type: "text", text: "x-anthropic-billing-header: cc_version=2.1.326.8ee; cc_entrypoint=cli;" };
  assert.deepEqual(run({ model: "m", system: [BILL, { type: "text", text: "Write a title." }], messages: msgs }).system, [BILL, { type: "text", text: ID }, { type: "text", text: "Write a title." }], "after the billing header, where Claude Code puts it");
  assert.deepEqual(run({ model: "m", system: [BILL], messages: msgs }).system, [BILL, { type: "text", text: ID }]);
  // Only a text block counts: one of another type naming the line or the
  // billing header is not taken for either (Codex review).
  const notText = { type: "document", text: ID };
  assert.deepEqual(run({ model: "m", system: [notText], messages: msgs }).system, [{ type: "text", text: ID }, notText]);
  const notBill = { type: "document", text: BILL.text };
  assert.deepEqual(run({ model: "m", system: [notBill], messages: msgs }).system, [{ type: "text", text: ID }, notBill]);
  // Empty: the line alone.
  assert.deepEqual(run({ model: "m", system: [], messages: msgs }).system, [{ type: "text", text: ID }]);
  // Already there: the very same bytes, so a cached prefix is not broken —
  // first, or second behind the billing header, as Claude Code's main calls send it.
  for (const system of [ID, `${ID} More.`, `Before. ${ID}`, [{ type: "text", text: ID }, cached], [BILL, { type: "text", text: ID }, cached], [BILL, { type: "text", text: ID, cache_control: { type: "ephemeral" } }], [BILL, { type: "text", text: "First." }, { type: "text", text: ID }]]) {
    const buf = Buffer.from(JSON.stringify({ model: "m", system, messages: msgs }));
    assert.equal(door.withClaudeCodeIdentity(buf), buf);
  }
  // The same body in gives the same body out.
  const again = Buffer.from(JSON.stringify({ model: "m", system: [cached], messages: msgs }));
  assert.equal(door.withClaudeCodeIdentity(again)!.toString(), door.withClaudeCodeIdentity(again)!.toString());
  // Not a JSON object, or a system prompt that is not text: as it came.
  for (const raw of ["not json", "[1,2]", JSON.stringify({ system: 7 })]) {
    const buf = Buffer.from(raw);
    assert.equal(door.withClaudeCodeIdentity(buf), buf);
  }
  assert.equal(door.withClaudeCodeIdentity(null), null);
  // Only Claude Code's own requests.
  for (const ua of ["claude-cli/2.1.3 (external, cli)", "claude-cli/2.0.0 (external, sdk-ts)", "Claude-Code/1.0", ["claude-cli/2.1.3"]]) assert.ok(door.fromClaudeCode(ua), String(ua));
  for (const ua of [undefined, "", "curl/8.4.0", "python-httpx/0.27", "anthropic-sdk-python/1.2", "my-claude-cli/1"]) assert.ok(!door.fromClaudeCode(ua), String(ua));
});

test("a run's step on the operator's Claude login: its cache points are five minutes, waiting on others or not (owner, 6 Dec 2026; was FOL-456's hour)", async () => {
  const seenBodies: string[] = [];
  let cred: ReturnType<typeof door.operatorCredential> = { kind: "login", value: "sk-ant-oat01-operator" };
  door.setGatewayOperatorCredentialForTests(() => cred);
  try {
    await withDoor({}, {}, async ({ up }) => {
      // The egress proxy's call for a step, as src/egress-proxy.ts makes it.
      const step = (operatorRun: boolean, waits: boolean, operatorMetered = true) =>
        http.createServer((req, res) => {
          const url = new URL(req.url ?? "/", "http://x");
          void door.serveModelCall(req, res, { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, {
            method: "POST", pathname: url.pathname, search: url.search, customer: null, isGone: () => false,
            meterAs: { tenant: "acme", kind: "run", runId: "run-1", step: 0 },
            fromLease: { provider: "anthropic", test: false, secondModel: null },
            ...(operatorRun ? { operatorRun: true, operatorMetered } : {}),
            ...(waits ? { waitsOnOthers: true } : {}),
          });
        });
      const send = async (srv: http.Server, tools: unknown[]) => {
        await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
        const port = (srv.address() as { port: number }).port;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
            body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, tools, system: [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] }),
          });
          const text = await r.text();
          assert.equal(r.status, 200, text);
        } finally {
          await new Promise<void>((r) => srv.close(() => r()));
        }
        const body = JSON.parse(up.seen[up.seen.length - 1].body);
        seenBodies.push(up.seen[up.seen.length - 1].body);
        return [...body.system.map((x: { cache_control?: unknown }) => x.cache_control), body.messages[0].content[0].cache_control].filter(Boolean);
      };
      const tool = (name: string) => ({ name, description: "d", input_schema: { type: "object" } });
      const five = { type: "ephemeral" };
      assert.deepEqual(await send(step(true, true), [tool("Read")]), [five, five], "a step with sub-agents of their own sandbox: five minutes too");
      assert.equal(up.seen[up.seen.length - 1].headers.authorization, "Bearer sk-ant-oat01-operator");
      assert.deepEqual(await send(step(true, true), [tool("Read")]), [five, five]);
      assert.equal(seenBodies[0], seenBodies[1], "the same body in, the same body out: the cached prefix holds");
      assert.deepEqual(await send(step(true, true, false), [tool("Read")]), [five, five], "the same when the runtime, not the door, meters the step");
      // The lease decides, never the body: a process in the sandbox may name any tool.
      assert.deepEqual(await send(step(true, false), [tool("mcp__foldrun_delegate__delegate_reader")]), [five, five], "a step with no sub-agents keeps five minutes, whatever tools its body names");
      assert.deepEqual(await send(step(true, false, false), []), [five, five]);
      assert.deepEqual(await send(step(false, true), [tool("Read")]), [five, five], "a step on foldrun's own key: five minutes");
      // Not on an API key: an hour's write costs the operator twice the input price there.
      cred = { kind: "key", value: "sk-ant-operator" };
      assert.deepEqual(await send(step(true, true), [tool("Read")]), [five, five], "the operator's API key: five minutes");
      cred = { kind: "bearer", value: "sk-ant-bearer" };
      assert.deepEqual(await send(step(true, true), [tool("Read")]), [five, five]);
    });
  } finally {
    door.setGatewayOperatorCredentialForTests(null);
  }
});

test("a login key's cache points go upstream five minutes long, as a metered key's do (owner, 6 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  add(table, "mda_metered");
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-login-")), "claude-oauth-token");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-first\n");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  door.setGatewayLoginAllowedForTests((t) => t === "acme");
  const send = (url: string, key: string) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": key },
      body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }] }),
    });
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      const r1 = await send(url, "mda_login");
      assert.equal(r1.status, 200);
      await r1.text();
      const b1 = JSON.parse(up.seen[0].body);
      // Claude Code's identity line opens it (withClaudeCodeIdentity); the
      // caller's own block keeps its cache point, five minutes long.
      assert.equal(b1.system[0].text, door.CLAUDE_CODE_IDENTITY);
      assert.deepEqual(b1.system.find((b: { text: string }) => b.text === "sys").cache_control, { type: "ephemeral" });
      assert.deepEqual(b1.messages[0].content[0].cache_control, { type: "ephemeral" });
      assert.doesNotMatch(up.seen[0].body, /"ttl":"1h"/);
      const r2 = await send(url, "mda_metered");
      assert.equal(r2.status, 200);
      await r2.text();
      const b2 = JSON.parse(up.seen[1].body);
      assert.deepEqual(b2.system[0].cache_control, { type: "ephemeral" }, "a metered key pays for its writes: Claude Code's own choice stands");
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("a metered key's hour-long cache points go upstream as five minutes, priced, never refused (prod 1 Dec 2026: Claude Desktop on a dashboard key)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  // Hossein's key: made in the dashboard, a lifetime cap, no credential.
  add(table, "mda_capped", { gateway: { capUsd: 20, dailyUsd: null } });
  const hour = { type: "ephemeral", ttl: "1h" };
  const body = { model: "claude-x", max_tokens: 4000, stream: true, cache_control: hour, system: [{ type: "text", text: "sys", cache_control: hour }], tools: [{ name: "Bash", input_schema: {}, cache_control: hour }], messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: hour }] }] };
  await withDoor({ balance: 100 }, table, async ({ url, up }) => {
    const r = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "Claude-Desktop/1.0", "x-api-key": "mda_capped" }, body: JSON.stringify(body) });
    assert.equal(r.status, 200, await r.clone().text());
    await r.text();
    const sent = JSON.parse(up.seen[0].body);
    const five = { type: "ephemeral", ttl: "5m" };
    assert.deepEqual(sent.cache_control, five, "the request's own cache point (automatic caching) too");
    assert.deepEqual(sent.system[0].cache_control, five);
    assert.deepEqual(sent.tools[0].cache_control, five);
    assert.deepEqual(sent.messages[0].content[0].cache_control, five);
    // count_tokens with the same body is not refused either.
    const c = await fetch(`${url}/v1/messages/count_tokens`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_capped" }, body: JSON.stringify({ model: "claude-x", system: body.system, messages: body.messages }) });
    await c.text();
    const counted = up.seen.find((x) => x.path.endsWith("/v1/messages/count_tokens"));
    assert.ok(counted, "the count went upstream, not refused at the door");
    assert.doesNotMatch(counted!.body, /"ttl":"1h"/);
    assert.match(counted!.body, /"ttl":"5m"/);
  });
});

test("shortCache: an hour becomes five minutes; a point with no ttl, or another value, is left as sent", () => {
  const h = { type: "ephemeral", ttl: "1h" };
  const out = JSON.parse(door.shortCache(Buffer.from(JSON.stringify({ system: [{ type: "text", text: "a", cache_control: h }, { type: "text", text: "b", cache_control: { type: "ephemeral" } }, { type: "text", text: "c", cache_control: { type: "ephemeral", ttl: "9m" } }] })))!.toString());
  assert.deepEqual(out.system[0].cache_control, { type: "ephemeral", ttl: "5m" });
  assert.deepEqual(out.system[1].cache_control, { type: "ephemeral" });
  assert.deepEqual(out.system[2].cache_control, { type: "ephemeral", ttl: "9m" }, "left for the price check to refuse by name");
  const none = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));
  assert.equal(door.shortCache(none), none);
});

test("a login key's call from Claude Code goes upstream opening with Claude Code's identity line; another client's is refused (429, as Anthropic answered), unsent; a metered key's goes as sent", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  add(table, "mda_metered");
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-login-")), "claude-oauth-token");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-first\n");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  door.setGatewayLoginAllowedForTests((t) => t === "acme");
  const send = (url: string, key: string, ua: string, system?: unknown) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key, "user-agent": ua },
      body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, ...(system === undefined ? {} : { system }), messages: [{ role: "user", content: "hi" }] }),
    });
  const CC = "claude-cli/2.1.3 (external, cli)";
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      const seen = async (r: Response) => {
        assert.equal(r.status, 200);
        await r.text();
        return JSON.parse(up.seen[up.seen.length - 1].body);
      };
      // A background call: no system prompt at all.
      assert.deepEqual((await seen(await send(url, "mda_login", CC))).system, [{ type: "text", text: door.CLAUDE_CODE_IDENTITY }]);
      // One with its own prompt: the line first, the prompt kept, its cache point five minutes.
      const own = await seen(await send(url, "mda_login", CC, [{ type: "text", text: "Write a title.", cache_control: { type: "ephemeral" } }]));
      assert.deepEqual(own.system, [{ type: "text", text: door.CLAUDE_CODE_IDENTITY }, { type: "text", text: "Write a title.", cache_control: { type: "ephemeral" } }]);
      // The main conversation already opens with it: not added twice.
      const main = await seen(await send(url, "mda_login", CC, [{ type: "text", text: door.CLAUDE_CODE_IDENTITY }, { type: "text", text: "rest" }]));
      assert.deepEqual(main.system.map((b: { text: string }) => b.text), [door.CLAUDE_CODE_IDENTITY, "rest"]);
      // Another client on a login key — Claude Desktop's chat, curl: refused
      // here with what to use instead, and the login is not asked. Nothing
      // is dressed as Claude Code.
      const before = up.seen.length;
      for (const ua of ["curl/8.4.0", "Claude/1.3.0 Electron", ""]) {
        const r = await send(url, "mda_login", ua);
        assert.equal(r.status, 429, ua);
        const j = (await r.json()) as { error: { type: string; message: string } };
        assert.equal(j.error.type, "rate_limit_error");
        assert.equal(j.error.message, door.NOT_CLAUDE_CODE);
        assert.match(j.error.message, /Code tab/);
      }
      assert.equal(up.seen.length, before, "nothing sent upstream");
      // A metered key, even from Claude Code: the body as the caller sent it.
      assert.equal((await seen(await send(url, "mda_metered", CC))).system, undefined);
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("a login key on an account the operator does not allow, or with no login on the gateway, is refused and nothing is sent", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const prevEnv = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    await withDoor({}, table, async ({ url, up }) => {
      door.setGatewayLoginAllowedForTests(() => false);
      const refused = await call(url, { "x-api-key": "mda_login" });
      assert.equal(refused.status, 403);
      assert.match(((await refused.json()) as { error: { message: string } }).error.message, /no active one/);
      door.setGatewayLoginAllowedForTests(() => true);
      const none = await call(url, { "x-api-key": "mda_login" });
      assert.equal(none.status, 503, "no login on this gateway");
      await none.text();
      assert.equal(up.seen.length, 0);
    });
  } finally {
    door.setGatewayLoginAllowedForTests(null);
    if (prevEnv !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = prevEnv;
  }
});

// ---------------------------------------- Part S (c): cache and load limits

test("a key is looked up once per 10 s per pod, and an unknown key is cached too", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_cached", { id: "kc" });
  let lookups = 0;
  door.setGatewayKeyLookupForTests(async (h) => {
    lookups++;
    return Object.values(table).find((r) => r.hash === h) ?? null;
  });
  try {
    for (let i = 0; i < 5; i++) assert.ok("who" in (await door.authenticate({ "x-api-key": "mda_cached" })));
    assert.equal(lookups, 1, "one database lookup for five calls");
    for (let i = 0; i < 5; i++) assert.ok("status" in (await door.authenticate({ "x-api-key": "mda_nobody" })));
    assert.equal(lookups, 2, "a bad key reaches the database once, not on every try");
    // Expiry is checked on every call, against the cached record.
    table.mda_cached.expiresAt = new Date(Date.now() - 1000).toISOString();
    const expired = await door.authenticate({ "x-api-key": "mda_cached" });
    assert.ok("status" in expired && /expired/.test(expired.message));
  } finally {
    door.setGatewayKeyLookupForTests(null);
  }
});

test("the per-key request rate: past it, a 429 with Retry-After, and nothing is sent", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_rate", { id: "krate" });
  process.env.FOLDRUN_GATEWAY_RPM = "2";
  try {
    await withDoor({}, table, async ({ url, up }) => {
      for (let i = 0; i < 2; i++) await (await call(url, { "x-api-key": "mda_rate" })).text();
      const third = await call(url, { "x-api-key": "mda_rate" });
      assert.equal(third.status, 429);
      assert.ok(Number(third.headers.get("retry-after")) > 0, "Retry-After says when");
      assert.match(((await third.json()) as { error: { message: string } }).error.message, /reached its limit of \d+ requests a minute/);
      assert.equal(up.seen.length, 2);
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_RPM;
  }
});

test("the per-key open-call cap holds across calls at once, login keys included", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_conc", { id: "kconc", gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-conc-")), "t");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-x");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  process.env.FOLDRUN_GATEWAY_CONCURRENCY = "1";
  door.setGatewayLoginAllowedForTests(() => true);
  try {
    await withDoor({}, table, async ({ url }) => {
      const both = await Promise.all([call(url, { "x-api-key": "mda_conc" }, "slow-x"), call(url, { "x-api-key": "mda_conc" }, "slow-x")]);
      const codes = both.map((r) => r.status).sort();
      await Promise.all(both.map((r) => r.text()));
      assert.deepEqual(codes, [200, 429]);
      // The slot is given back when the call ends.
      const after = await call(url, { "x-api-key": "mda_conc" }, "slow-x");
      assert.equal(after.status, 200);
      await after.text();
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_CONCURRENCY;
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("Redis shares organization RPM buckets and caps, releases and expires open-call slots", async (t) => {
  const url = process.env.FOLDRUN_TEST_REDIS_URL;
  if (!url) return t.skip("set FOLDRUN_TEST_REDIS_URL to run against Redis");
  const prev = process.env.FOLDRUN_REDIS_URL;
  process.env.FOLDRUN_REDIS_URL = url;
  try {
    const { cacheConnected, cache } = await import("../src/cache.ts");
    assert.equal(await cacheConnected(), true, "Redis answers");
    const key = `kr${Date.now()}`;
    const burst = await Promise.all(Array.from({ length: 5 }, () => takeToken(key, 3)));
    assert.equal(burst.filter(x => x.allowed).length, 3);
    assert.ok(await cache()!.pttl(`gworg-rpm:{${key}}`) > 0);
    const a = await door.takeSlot(key, 2);
    const b = await door.takeSlot(key, 2);
    const c = await door.takeSlot(key, 2);
    assert.deepEqual([a.ok, b.ok, c.ok], [true, true, false], "two of two, the third refused");
    assert.equal(await cache()!.zcard(`gwc:{${key}}`), 2, "held in Redis, where every gateway pod sees them");
    await a.release();
    assert.equal((await door.takeSlot(key, 2)).ok, true, "a released slot is free again");
    // A pod that died never releases: its slot counts until it expires.
    const later = Date.now() + 16 * 60_000;
    assert.equal((await door.takeSlot(key, 2, later)).ok, true, "expired slots are counted out");
  } finally {
    // The client keeps the process alive: close it so the test run ends.
    const { cache } = await import("../src/cache.ts");
    cache()?.disconnect();
    if (prev === undefined) delete process.env.FOLDRUN_REDIS_URL;
    else process.env.FOLDRUN_REDIS_URL = prev;
  }
});

test("a caller gone during the checks gives its open-call slot back (Codex review)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_gone", { id: "kgone" });
  process.env.FOLDRUN_GATEWAY_CONCURRENCY = "1";
  try {
    await withDoor({}, table, async ({ url }) => {
      // A slow lookup: the caller leaves while the key is being looked up.
      door.setGatewayKeyLookupForTests(async (h) => {
        await new Promise((r) => setTimeout(r, 300));
        return Object.values(table).find((r) => r.hash === h) ?? null;
      });
      for (let i = 0; i < 3; i++) {
        const req = http.request(`${url}/v1/messages`, { method: "POST", headers: { "x-api-key": "mda_gone", "content-type": "application/json" } });
        req.on("error", () => {});
        req.end("{}");
        await new Promise((r) => setTimeout(r, 50));
        req.destroy();
        await new Promise((r) => setTimeout(r, 400));
      }
      // Had a slot leaked, a cap of one would refuse this.
      const ok = await call(url, { "x-api-key": "mda_gone" });
      assert.equal(ok.status, 200);
      await ok.text();
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_CONCURRENCY;
  }
});

// ------------------------------------------------- Part A1: other providers

test("foldrun/<tier>: foldrun code's tier words, from models.code.tiers, else the Claude model of that tier", () => {
  const body = (model: string) => Buffer.from(JSON.stringify({ model, max_tokens: 10, messages: [] }));
  const modelOf = (r: ReturnType<typeof door.routeOf>) => ("body" in r && r.body ? JSON.parse(r.body.toString()).model : null);
  const prev = process.env.FOLDRUN_MODEL_CODE_TIERS;
  try {
    delete process.env.FOLDRUN_MODEL_CODE_TIERS;
    assert.equal(door.codeTierModel("foldrun/default"), "claude-sonnet-5-6");
    assert.equal(door.codeTierModel("claude-sonnet-5-5"), null, "not a tier word");
    assert.equal(door.codeTierModel("foldrun/huge"), "");
    let r = door.routeOf("POST", "/v1/messages", body("foldrun/max"));
    assert.ok("provider" in r && r.provider === "anthropic");
    assert.equal(modelOf(r), "claude-opus-5-6");
    process.env.FOLDRUN_MODEL_CODE_TIERS = "fast=deepseek/deepseek-v4-flash,default=kimi/kimi-k3";
    r = door.routeOf("POST", "/v1/messages", body("foldrun/default"));
    assert.ok("provider" in r && r.provider === "moonshot");
    assert.equal(modelOf(r), "kimi-k3", "the provider's own name for it");
    r = door.routeOf("POST", "/v1/messages", body("foldrun/fast"));
    assert.ok("provider" in r && r.provider === "deepseek");
    r = door.routeOf("POST", "/v1/messages", body("foldrun/max"));
    assert.equal(modelOf(r), "claude-opus-5-6", "a tier left out keeps its Claude model");
    r = door.routeOf("POST", "/v1/messages", body("foldrun/huge"));
    assert.ok("error" in r && r.status === 400);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_CODE_TIERS;
    else process.env.FOLDRUN_MODEL_CODE_TIERS = prev;
  }
});

test("model names choose the provider: provider/model, a bare known prefix, else Anthropic", () => {
  assert.deepEqual(door.providerOfModel("claude-sonnet-5-5"), { provider: "anthropic", model: "claude-sonnet-5-5" });
  assert.deepEqual(door.providerOfModel("deepseek-v4"), { provider: "deepseek", model: "deepseek-v4" });
  assert.deepEqual(door.providerOfModel("deepseek/deepseek-v4"), { provider: "deepseek", model: "deepseek-v4" });
  assert.deepEqual(door.providerOfModel("kimi/kimi-k3"), { provider: "moonshot", model: "kimi-k3" });
  assert.deepEqual(door.providerOfModel("kimi-k3"), { provider: "moonshot", model: "kimi-k3" });
  assert.deepEqual(door.providerOfModel("openai/gpt-6"), { provider: "openai", model: "gpt-6" });
  assert.deepEqual(door.providerOfModel("gpt-6"), { provider: "openai", model: "gpt-6" });
  assert.equal(door.providerOfModel("nope/x"), null);
  // Z.ai, Qwen, MiniMax and MiMo (10 Nov 2026), by prefix or by name.
  assert.deepEqual(door.providerOfModel("glm-5.3"), { provider: "zai", model: "glm-5.3" });
  assert.deepEqual(door.providerOfModel("zai/glm-5.3"), { provider: "zai", model: "glm-5.3" });
  assert.deepEqual(door.providerOfModel("qwen3.8-max"), { provider: "qwen", model: "qwen3.8-max" });
  assert.deepEqual(door.providerOfModel("alibaba/qwen3.7-plus"), { provider: "qwen", model: "qwen3.7-plus" });
  assert.deepEqual(door.providerOfModel("MiniMax-M3"), { provider: "minimax", model: "MiniMax-M3" }, "the name as MiniMax spells it");
  assert.deepEqual(door.providerOfModel("mimo-v2.6-pro"), { provider: "mimo", model: "mimo-v2.6-pro" });
  assert.deepEqual(door.providerOfModel("xiaomi/mimo-v2.6-pro"), { provider: "mimo", model: "mimo-v2.6-pro" });
});

test("a DeepSeek model goes to DeepSeek's Anthropic path with its x-api-key, the prefix stripped, metered at its price", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_ds", { id: "kds" });
  await withDoor({}, table, async ({ url, up }) => {
    const res = await call(url, { "x-api-key": "mda_ds", "anthropic-beta": "claude-code-20250219" }, "deepseek/deepseek-v4");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /message_delta/);
    const seen = up.seen[0];
    assert.equal(seen.path, "/anthropic/v1/messages");
    assert.equal(seen.headers["x-api-key"], "real-anthropic-key-0000", "the platform's DeepSeek key (the test's one key)");
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(JSON.parse(seen.body).model, "deepseek-v4", "the name DeepSeek knows");
    assert.ok((await usage.spentByJob("acme", "gateway:kds")) > 0, "metered against the key");
  });
});

test("a Kimi model goes to Moonshot with a Bearer key; GPT is not offered yet; a login key stays Claude-only", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_km", { id: "kkm" });
  add(table, "mda_lg", { id: "klg", gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  try {
    await withDoor({}, table, async ({ url, up }) => {
      const res = await call(url, { "x-api-key": "mda_km" }, "kimi-k3");
      assert.equal(res.status, 200);
      await res.text();
      assert.equal(up.seen[0].path, "/anthropic/v1/messages");
      assert.equal(up.seen[0].headers.authorization, "Bearer real-anthropic-key-0000");
      assert.equal(up.seen[0].headers["x-api-key"], undefined, "Moonshot's key goes as a Bearer, never x-api-key");
      const nope = await call(url, { "x-api-key": "mda_km" }, "mistral/large");
      assert.equal(nope.status, 404, "a provider foldrun does not offer");
      const login = await call(url, { "x-api-key": "mda_lg" }, "deepseek-v4");
      assert.equal(login.status, 403);
      assert.equal(up.seen.length, 1, "neither refusal reached a provider");
    });
  } finally {
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("count_tokens on a provider without one answers an estimate, marked, and sends nothing", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_ct", { id: "kct" });
  await withDoor({}, table, async ({ url, up }) => {
    const res = await fetch(`${url}/v1/messages/count_tokens`, { method: "POST", headers: { "x-api-key": "mda_ct", "content-type": "application/json" }, body: JSON.stringify({ model: "deepseek-v4", messages: [{ role: "user", content: "hello there" }] }) });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-foldrun-estimate"), "1");
    assert.ok(((await res.json()) as { input_tokens: number }).input_tokens > 0);
    assert.equal(up.seen.length, 0);
  });
});

test("a token-count estimate gets the same account checks as a call; a null body is a 400 (Codex review)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_ce", { id: "kce" });
  add(table, "mda_cl", { id: "kcl", gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  try {
    await withDoor({ balance: 0 }, table, async ({ url }) => {
      const body = JSON.stringify({ model: "deepseek-v4", messages: [{ role: "user", content: "hi" }] });
      const broke = await fetch(`${url}/v1/messages/count_tokens`, { method: "POST", headers: { "x-api-key": "mda_ce", "content-type": "application/json" }, body });
      assert.equal(broke.status, 402, "out of credit: no estimate either");
      const login = await fetch(`${url}/v1/messages/count_tokens`, { method: "POST", headers: { "x-api-key": "mda_cl", "content-type": "application/json" }, body });
      assert.equal(login.status, 403, "a login key is Claude-only, estimates included");
      const nul = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "x-api-key": "mda_ce", "content-type": "application/json" }, body: "null" });
      assert.equal(nul.status, 400);
    });
  } finally {
    door.setGatewayLoginAllowedForTests(null);
  }
});

// ---------------------------------------- Part A2: translated providers

const sse = (text: string) => text.split("\n\n").filter(Boolean);

test("a GPT model: Claude Code's request becomes a Responses request, its stream comes back as Anthropic's, metered", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_gpt", { id: "kgpt" });
  await withDoor({}, table, async ({ url, up }) => {
    const res = await call(url, { "x-api-key": "mda_gpt", "anthropic-beta": "claude-code-20250219" }, "openai/gpt-x");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /event-stream/);
    const text = await res.text();
    const events = sse(text).map((e) => e.split("\n")[0]);
    assert.ok(events.includes("event: message_start") && events.includes("event: message_stop"), text);
    assert.match(text, /"text_delta","text":"pong"/);
    const seen = up.seen[0];
    assert.equal(seen.path, "/v1/responses");
    assert.equal(seen.headers.authorization, "Bearer real-anthropic-key-0000");
    assert.equal(seen.headers["anthropic-beta"], undefined, "Anthropic's headers do not go to OpenAI");
    const sent = JSON.parse(seen.body);
    assert.equal(sent.model, "gpt-x");
    assert.ok(Array.isArray(sent.input), "the Responses shape");
    assert.equal(await usage.spentByJob("acme", "gateway:kgpt"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "metered on OpenAI's own usage");
  });
});

test("a Bedrock model (10 Dec 2026): Converse, signed with the gateway's role, its event stream back as Anthropic's, metered with its cache", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_br", { id: "kbr" });
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "ASIAROLE", secretAccessKey: "secret", sessionToken: "tok", expiresAt: Date.now() + 3600_000 }));
  const tiersBefore = process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
  process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=us.amazon.ergo-1.0";
  try {
    await withDoor({}, table, async ({ url, up }) => {
      const res = await call(url, { "x-api-key": "mda_br" }, "bedrock/us.amazon.ergo-1.0");
      assert.equal(res.status, 200, await res.clone().text());
      const text = await res.text();
      assert.match(text, /"text_delta","text":"pong"/);
      assert.match(text, /event: message_stop/);
      assert.match(text, /"cache_read_input_tokens":500/);
      const seen = up.seen.at(-1)!;
      assert.equal(seen.path, "/model/us.amazon.ergo-1.0/converse-stream");
      assert.match(String(seen.headers.authorization), /^AWS4-HMAC-SHA256 Credential=ASIAROLE\/\d{8}\/us-east-2\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
      assert.equal(seen.headers["x-amz-security-token"], "tok");
      assert.equal(seen.headers["x-api-key"], undefined, "no key of any kind goes to Bedrock");
      const sent = JSON.parse(seen.body);
      assert.equal(sent.model, undefined, "the model is in the address");
      assert.deepEqual(sent.messages, [{ role: "user", content: [{ text: "hi" }] }]);
      assert.equal(sent.inferenceConfig.maxTokens, 4000);
      // 1000 in at 3, 2000 out at 15, 500 cache read at 0.3, 100 cache write at 3.75 (per million).
      assert.equal(await usage.spentByJob("acme", "gateway:kbr"), Number(((1000 * 3 + 2000 * 15 + 500 * 0.3 + 100 * 3.75) / 1e6).toFixed(6)));
      // A caller that asked for a whole reply gets one.
      const whole = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_br" }, body: JSON.stringify({ model: "bedrock/us.amazon.ergo-1.0", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
      assert.equal(whole.status, 200);
      const msg = (await whole.json()) as { content: unknown; usage: { input_tokens: number } };
      assert.deepEqual(msg.content, [{ type: "text", text: "pong" }]);
      assert.equal(msg.usage.input_tokens, 1000);
    });
    // Nothing topped up: refused before anything is sent, with the way to top up.
    await withDoor({ balance: 0 }, table, async ({ url, up }) => {
      const before = up.seen.length;
      const res = await call(url, { "x-api-key": "mda_br" }, "bedrock/us.amazon.ergo-1.0");
      assert.equal(res.status, 402);
      const err = (await res.json()) as { error: { message: string } };
      assert.match(err.error.message, /paid from credits, and your wallet has none left/);
      assert.equal(up.seen.length, before, "nothing reached the provider");
    });
  } finally {
    setBedrockCredentialsForTests(undefined);
  }
  // No tier map: not offered, even with the role.
  delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "A", secretAccessKey: "s", expiresAt: Date.now() + 3600_000 }));
  try {
    await withDoor({}, table, async ({ url }) => {
      assert.equal((await call(url, { "x-api-key": "mda_br" }, "bedrock/us.amazon.ergo-1.0")).status, 503);
    });
  } finally {
    setBedrockCredentialsForTests(undefined);
    if (tiersBefore === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
    else process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = tiersBefore;
  }
  process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=us.amazon.ergo-1.0";
  // No role on this gateway: not available, and said so.
  setBedrockCredentialsForTests(null);
  try {
    await withDoor({}, table, async ({ url }) => {
      const res = await call(url, { "x-api-key": "mda_br" }, "bedrock/us.amazon.ergo-1.0");
      assert.equal(res.status, 503);
    });
  } finally {
    setBedrockCredentialsForTests(undefined);
  }
  delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
});

test("FOL-508: a call translated for OpenAI or Gemini carries none of Anthropic's query parameters", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_q", { id: "kq" });
  await withDoor({}, table, async ({ url, up }) => {
    for (const [model, path] of [["openai/gpt-x", "/v1/responses"], ["gemini-x", "/v1beta/openai/chat/completions"]] as const) {
      const res = await fetch(`${url}/v1/messages?beta=true&foo=1`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_q" },
        body: JSON.stringify({ model, max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, 200, model);
      await res.text();
      assert.equal(up.seen.at(-1)!.path, path, `${model}: no query`);
    }
  });
});

test("a Gemini model: Chat Completions with its usage asked for, translated back, metered", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_gem", { id: "kgem" });
  await withDoor({}, table, async ({ url, up }) => {
    const res = await call(url, { "x-api-key": "mda_gem" }, "gemini-x");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("foldrun-call-id") ?? "", /^mu_[0-9a-f]{16,}$/, "a translated reply carries its call id too");
    const text = await res.text();
    assert.match(text, /"text_delta","text":"pong"/);
    assert.match(text, /event: message_stop/);
    assert.equal(up.seen[0].path, "/v1beta/openai/chat/completions");
    assert.equal(JSON.parse(up.seen[0].body).stream_options?.include_usage, true);
    assert.ok((await usage.spentByJob("acme", "gateway:kgem")) > 0);
  });
});

test("a provider's 429 comes back as Anthropic's rate-limit error with its Retry-After; a failed stream ends in an error", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_busy", { id: "kbusy" });
  await withDoor({}, table, async ({ url }) => {
    const busy = await call(url, { "x-api-key": "mda_busy" }, "gpt-busy");
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get("retry-after"), "7");
    const err = (await busy.json()) as { type: string; error: { type: string; message: string } };
    assert.equal(err.type, "error");
    assert.equal(err.error.type, "rate_limit_error");
    assert.equal(busy.headers.get("x-foldrun-provider-said"), null, "nor from a translated provider");
    assert.match(err.error.message, /This model is busy right now\. Please try again\.$/);
    assert.doesNotMatch(err.error.message, /gpt-busy/, "the provider's words stay here (FOL-506)");
    const failed = await call(url, { "x-api-key": "mda_busy" }, "gpt-fail");
    const text = await failed.text();
    assert.match(text, /event: error/);
    assert.match(text, /The model could not answer just now\. Try again in a moment\./);
    assert.doesNotMatch(text, /upstream exploded/);
    assert.match(text, new RegExp(`"request_id":"${failed.headers.get("request-id")}"`));
    assert.doesNotMatch(text, /message_stop/);
  });
});

// ------------------------------- FOL-549: subscription logins for a provider

type LoginTold = { login: string; status: number; used?: string };
function fakeLogins(host: string, opts: { ids?: string[]; throws?: boolean } = {}) {
  const told: LoginTold[] = [];
  const out = new Set<string>();
  const ids = opts.ids ?? ["a"];
  return {
    told,
    logins: {
      has: (p: string) => p === "openai" && ids.some((i) => !out.has(i)),
      async pick(p: string, _model: string, _key: string) {
        if (opts.throws) throw new Error("pool unreadable");
        const id = ids.find((i) => !out.has(i));
        if (p !== "openai" || !id) return null;
        return { id, url: `http://${host}/codex/responses`, headers: { Authorization: `Bearer login-${id}`, "chatgpt-account-id": `acct-${id}` }, streamOnly: true };
      },
      async record(_p: string, login: string, status: number, headers: Record<string, string>) {
        told.push({ login, status, used: headers["x-codex-primary-used-percent"] });
        if (status === 429) out.add(login);
      },
    },
  };
}
const callWhole = (url: string, key: string, model: string) =>
  fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key },
    body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "user", content: "hi" }] }),
  });

test("an OpenAI model on a subscription login: sent to the login's address with its credential, not the key; translated back; metered at the list price", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_lg", { id: "klg" });
  await withDoor({}, table, async ({ url, up }) => {
    const f = fakeLogins(up.host);
    door.setGatewayProviderLoginsForTests(() => f.logins);
    try {
      const res = await call(url, { "x-api-key": "mda_lg" }, "openai/gpt-x");
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /"text_delta","text":"pong"/);
      assert.match(text, /event: message_stop/);
      assert.equal(up.seen.length, 1);
      assert.equal(up.seen[0].path, "/codex/responses");
      assert.equal(up.seen[0].headers.authorization, "Bearer login-a");
      assert.equal(up.seen[0].headers["chatgpt-account-id"], "acct-a");
      assert.equal(JSON.parse(up.seen[0].body).store, false, "nothing kept on the provider's side");
      // A reply with no content type is still read as the stream it is: the
      // usage, not the estimate.
      assert.equal(await usage.spentByJob("acme", "gateway:klg"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(f.told, [{ login: "a", status: 200, used: "3" }], "the login hears what came back");
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("a whole-reply call on a login that answers only streams is sent as a stream and answered whole", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_lw", { id: "klw" });
  await withDoor({}, table, async ({ url, up }) => {
    const f = fakeLogins(up.host);
    door.setGatewayProviderLoginsForTests(() => f.logins);
    try {
      const res = await callWhole(url, "mda_lw", "openai/gpt-x");
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      const msg = (await res.json()) as { type: string; content: { type: string; text: string }[]; stop_reason: string; usage: { input_tokens: number } };
      assert.equal(msg.type, "message");
      assert.equal(msg.content[0].text, "pong", "the output the completed event left out is filled from the finished items");
      assert.equal(msg.stop_reason, "end_turn");
      assert.equal(msg.usage.input_tokens, 1000);
      assert.equal(JSON.parse(up.seen[0].body).stream, true);
      assert.equal(await usage.spentByJob("acme", "gateway:klw"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)));
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("a login that is used up moves the call to the next login at once, then to the key; nothing was billed for the refusals", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_lu", { id: "klu" });
  add(table, "mda_lk", { id: "klk" });
  await withDoor({}, table, async ({ url, up }) => {
    // "a" is used up for gpt-used; "b" is not.
    const two = fakeLogins(up.host, { ids: ["a", "b"] });
    door.setGatewayProviderLoginsForTests(() => two.logins);
    try {
      const res = await call(url, { "x-api-key": "mda_lu" }, "openai/gpt-used");
      assert.equal(res.status, 200);
      assert.match(await res.text(), /pong/);
      assert.deepEqual(up.seen.map((x) => `${x.path} ${x.headers["chatgpt-account-id"] ?? x.headers.authorization}`), ["/codex/responses acct-a", "/codex/responses acct-b"]);
      assert.equal(up.seen[1].headers.authorization, "Bearer login-b", "the first login's credential does not ride along");
      assert.equal(two.told[0].login, "a");
      assert.equal(two.told[0].status, 429);
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
    up.seen.length = 0;
    // Only "a", used up: the key carries it, to the provider's own address.
    const one = fakeLogins(up.host, { ids: ["a"] });
    door.setGatewayProviderLoginsForTests(() => one.logins);
    try {
      const res = await call(url, { "x-api-key": "mda_lk" }, "openai/gpt-x2");
      assert.equal(res.status, 200);
      await res.text();
      // gpt-x2 is not used up on "a": served there. Now one that is:
      up.seen.length = 0;
      const used = await call(url, { "x-api-key": "mda_lk" }, "openai/gpt-used");
      assert.equal(used.status, 200);
      assert.match(await used.text(), /pong/);
      assert.deepEqual(up.seen.map((x) => x.path), ["/codex/responses", "/v1/responses"]);
      assert.equal(up.seen[1].headers.authorization, "Bearer real-anthropic-key-0000");
      assert.equal(up.seen[1].headers["chatgpt-account-id"], undefined, "the login's account header does not go with the key");
      assert.equal(await usage.spentByJob("acme", "gateway:klk"), Number((2 * (1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "two answered calls, the refusal free");
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("no key for the provider but a login: served on the login; a pool that cannot be read falls back to the key", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_ln", { id: "kln" });
  await withDoor({ noKey: true }, table, async ({ url, up }) => {
    const f = fakeLogins(up.host);
    door.setGatewayProviderLoginsForTests(() => f.logins);
    try {
      const res = await call(url, { "x-api-key": "mda_ln" }, "openai/gpt-x");
      assert.equal(res.status, 200);
      assert.equal(up.seen[0].path, "/codex/responses");
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
  await withDoor({}, table, async ({ url, up }) => {
    const f = fakeLogins(up.host, { throws: true });
    door.setGatewayProviderLoginsForTests(() => f.logins);
    try {
      const res = await call(url, { "x-api-key": "mda_ln" }, "openai/gpt-x");
      assert.equal(res.status, 200);
      assert.equal(up.seen[0].path, "/v1/responses");
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("the last login refusing with no key behind it: its refusal is the answer at once, not retried on the login just set aside", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_lx", { id: "klx" });
  await withDoor({ noKey: true }, table, async ({ url, up }) => {
    const f = fakeLogins(up.host, { ids: ["a"] });
    door.setGatewayProviderLoginsForTests(() => f.logins);
    try {
      const res = await call(url, { "x-api-key": "mda_lx" }, "openai/gpt-used");
      assert.equal(res.status, 429);
      await res.text();
      assert.equal(up.seen.length, 1, "one try");
      assert.equal(await usage.spentByJob("acme", "gateway:klx"), 0, "a refusal is not billed");
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("a second model with nowhere to go (no key, every login resting) is refused as unsent, so its claim and its budget are freed", async () => {
  await withDoor({ noKey: true }, {}, async ({ up }) => {
    const resting = { has: () => true, pick: async () => null, record: async () => {} };
    door.setGatewayProviderLoginsForTests(() => resting);
    try {
      const r = await door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "anthropic", { model: "openai/gpt-x", maxTokens: 256, system: "s", prompt: "p" });
      assert.deepEqual(r, { error: "unavailable" }, "not maybeCharged");
      assert.equal(up.seen.length, 0);
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("a login's last refusal (401) reaches a second model as unbilled, so its claim and budget are freed", async () => {
  await withDoor({ noKey: true }, {}, async ({ up }) => {
    const f = fakeLogins(up.host, { ids: ["a"] });
    door.setGatewayProviderLoginsForTests(() => f.logins);
    try {
      const r = await door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "anthropic", { model: "openai/gpt-denied", maxTokens: 256, system: "s", prompt: "p" });
      assert.deepEqual(r, { error: "unavailable" }, "not maybeCharged");
      assert.equal(up.seen.length, 1);
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("every login resting and no key: a passing 503 with a time to come back, not the operator's missing key", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_lr", { id: "klr" });
  await withDoor({ noKey: true }, table, async ({ url, up }) => {
    door.setGatewayProviderLoginsForTests(() => ({ has: () => true, pick: async () => null, record: async () => {} }));
    try {
      const res = await call(url, { "x-api-key": "mda_lr" }, "openai/gpt-x");
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "60");
      assert.notEqual(res.headers.get("x-should-retry"), "false");
      assert.match(await res.text(), /try again in a minute/);
      assert.equal(up.seen.length, 0);
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("no login serves the model, or a test run that may not use one: the operator's 503, not a 'come back in a minute' that never comes true", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_ln", { id: "kln" });
  await withDoor({ noKey: true }, table, async ({ url }) => {
    door.setGatewayProviderLoginsForTests(() => ({ has: () => true, pick: async () => null, serves: async () => false, record: async () => {} }));
    try {
      const res = await call(url, { "x-api-key": "mda_ln" }, "openai/gpt-x");
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), null);
      assert.equal(res.headers.get("x-should-retry"), "false");
      await res.text();
    } finally {
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("the meter reads a 16 MiB stream line in time linear in its size", () => {
  const big = (n: number) => {
    const r = new gw.UsageReader("responses", "text/event-stream");
    const buf = Buffer.from(`data: ${JSON.stringify({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "x".repeat(n) }] }], usage: { input_tokens: 7, output_tokens: 9 } } })}\n\n`);
    // CPU time this process spent, not the wall clock: time waiting for
    // other processes (the full parallel suite) does not count, so neither
    // the bound nor the baseline moves with the machine's load (it failed
    // under load on the wall clock, 3 Dec 2026).
    const t = process.cpuUsage();
    for (let i = 0; i < buf.length; i += 4096) r.feed(buf.subarray(i, i + 4096));
    const out = r.result()?.output;
    const d = process.cpuUsage(t);
    return { out, ms: (d.user + d.system) / 1000 };
  };
  // The fastest of three, so a garbage collection in one read does not decide it.
  const best = (n: number) => {
    const runs = [big(n), big(n), big(n)];
    return runs.reduce((a, b) => (b.ms < a.ms ? b : a));
  };
  const small = best(1_000_000);
  const large = best(8_000_000);
  assert.equal(large.out, 9);
  assert.ok(large.ms < Math.max(200, small.ms * 30), `8 MB took ${large.ms.toFixed(0)} ms, 1 MB ${small.ms.toFixed(0)} ms`);
  // A reply just under the JSON bound reads the same however it is cut.
  const obj = { type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "" }] }], usage: { input_tokens: 3, output_tokens: 4 } } };
  const pad = 16 * 1024 * 1024 - 8 - JSON.stringify(obj.response).length;
  obj.response.output[0].content[0].text = "z".repeat(pad);
  const whole = Buffer.from(`data: ${JSON.stringify(obj)}\n\n`);
  for (const first of [16384, 16384 + 16, 7]) {
    const rr = new gw.UsageReader("responses", "text/event-stream");
    rr.feed(whole.subarray(0, first));
    for (let i = first; i < whole.length; i += 16384) rr.feed(whole.subarray(i, i + 16384));
    assert.equal(rr.result()?.output, 4, `first chunk ${first}`);
  }
  // Just past the line bound: no event, however it is cut.
  obj.response.output[0].content[0].text = "z".repeat(pad + 64 * 1024 + 32);
  const over = Buffer.from(`data: ${JSON.stringify(obj)}\n\n`);
  for (const first of [16384, 16400]) {
    const rr = new gw.UsageReader("responses", "text/event-stream");
    rr.feed(over.subarray(0, first));
    for (let i = first; i < over.length; i += 16384) rr.feed(over.subarray(i, i + 16384));
    assert.equal(rr.result(), null, `over the bound, first chunk ${first}`);
  }
  // A line past the bound is no event, and the next line still is.
  const r = new gw.UsageReader("responses", "text/event-stream");
  r.feed(Buffer.from("data: " + "y".repeat(17 * 1024 * 1024)));
  r.feed(Buffer.from(`\ndata: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`));
  assert.equal(r.result()?.output, 2);
});

test("a test run's second model never goes on a login: the host it was cleared for is the host it reaches", async () => {
  const { hop_ } = await import("../src/ssrf.ts");
  await withDoor({}, {}, async () => {
    gw.setGatewayDepsForTests({ price: () => ({ ...PRICE, cacheReadPerMTok: null, cacheWritePerMTok: null }), balance: async () => 10, key: () => "real-openai-key-0000", host: () => "api.openai.com", plainHttp: () => false });
    let picks = 0;
    const sent: string[] = [];
    door.setGatewayProviderLoginsForTests(() => ({ has: () => true, pick: async () => (picks++, { id: "a", url: "https://chatgpt.com/backend-api/codex/responses", headers: { authorization: "Bearer login-a" }, streamOnly: true }), record: async () => {} }));
    const real = hop_.fetch;
    hop_.fetch = async (u: string) => {
      sent.push(u);
      const ev = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
      const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] };
      void ev;
      // The key's own address answers a whole reply as JSON.
      return Response.json({ id: "resp_k", status: "completed", model: "gpt-x", output: [item], usage: { input_tokens: 5, output_tokens: 1 } });
    };
    try {
      const r = await door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false, testRun: true }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "anthropic", { model: "openai/gpt-x", maxTokens: 256, system: "s", prompt: "p" });
      assert.ok("result" in r, JSON.stringify(r));
      assert.equal(picks, 0, "no login was asked");
      assert.deepEqual(sent, ["https://api.openai.com/v1/responses"]);
    } finally {
      hop_.fetch = real;
      door.setGatewayProviderLoginsForTests(null);
    }
  });
});

test("a Responses stream whose last event is over 1 MB still gives its usage to the meter", () => {
  const r = new gw.UsageReader("responses", "text/event-stream");
  const line = `data: ${JSON.stringify({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "x".repeat(1_100_000) }] }], usage: { input_tokens: 7, output_tokens: 9 } } })}\n\n`;
  const buf = Buffer.from(line);
  for (let i = 0; i < buf.length; i += 4096) r.feed(buf.subarray(i, i + 4096));
  assert.equal(r.result()?.output, 9);
});

test("a login's request always carries instructions; a whole-reply request is asked as a stream", () => {
  const sent = JSON.parse(door.forLogin(Buffer.from(JSON.stringify({ model: "m", input: [], stream: false })), true).toString());
  assert.equal(sent.instructions, "");
  assert.equal(sent.stream, true);
  const kept = JSON.parse(door.forLogin(Buffer.from(JSON.stringify({ model: "m", instructions: "be brief", stream: true })), false).toString());
  assert.equal(kept.instructions, "be brief");
});

test("a collected stream: the completed event's response, its output filled when left out; a failure and a cut are said", () => {
  const ev = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
  const item = { type: "message", content: [{ type: "output_text", text: "hi" }] };
  const ok = door.collectResponse(ev({ type: "response.output_item.done", item }) + ev({ type: "response.completed", response: { status: "completed", output: [] } }));
  assert.ok("response" in ok);
  assert.deepEqual((ok as { response: { output: unknown[] } }).response.output, [item]);
  const kept = door.collectResponse(ev({ type: "response.output_item.done", item }) + ev({ type: "response.completed", response: { output: [{ type: "message", content: [] }] } }));
  assert.equal(((kept as { response: { output: unknown[] } }).response.output as unknown[]).length, 1);
  const failed = door.collectResponse(ev({ type: "response.failed", response: { error: { message: "boom" } } }));
  assert.deepEqual(failed, { error: "the provider could not answer: boom", cut: false });
  const t0 = { type: "function_call", call_id: "c0" };
  const t1 = { type: "function_call", call_id: "c1" };
  const ordered = door.collectResponse(ev({ type: "response.output_item.done", output_index: 1, item: t1 }) + ev({ type: "response.output_item.done", output_index: 0, item: t0 }) + ev({ type: "response.completed", response: { output: [] } }));
  assert.deepEqual((ordered as { response: { output: unknown[] } }).response.output, [t0, t1], "by their place in the answer, not the order they finished");
  const cut = door.collectResponse(ev({ type: "response.output_item.done", item }));
  assert.equal((cut as { cut: boolean }).cut, true);
});

// ------------------------------------------- Part A5: the key's model map

test("a key's model map runs Claude Code's tier on another provider; unmapped tiers run as named", async () => {
  assert.equal(door.mapModel(Buffer.from(JSON.stringify({ model: "claude-haiku-5-5" })), { sonnet: "openai/gpt-x" })!.toString().includes("claude-haiku-5-5"), true);
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_map", { id: "kmap", gateway: { capUsd: 5, dailyUsd: null, models: { sonnet: "openai/gpt-x", haiku: "deepseek/deepseek-v4" } } });
  await withDoor({}, table, async ({ url, up }) => {
    for (const m of ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"]) await (await call(url, { "x-api-key": "mda_map" }, m === "claude-opus-5-5" ? "claude-x" : m)).text();
    assert.deepEqual(up.seen.map((x) => `${x.path} ${JSON.parse(x.body).model}`), [
      "/v1/responses gpt-x",
      "/anthropic/v1/messages deepseek-v4",
      "/v1/messages claude-x",
    ]);
  });
});

// ------------------------------------------- the database not answering

test("the database not answering is told apart from a wrong query, through drizzle's wrapping", () => {
  const coded = (code: string) => Object.assign(new Error("x"), { code });
  assert.equal(door.databaseDown(coded("ECONNREFUSED")), true);
  assert.equal(door.databaseDown(Object.assign(new Error("Failed query: select ..."), { cause: coded("57P01") })), true, "drizzle's cause");
  assert.equal(door.databaseDown(new Error("Connection terminated unexpectedly")), true);
  assert.equal(door.databaseDown(new Error("the database system is starting up")), true);
  assert.equal(door.databaseDown(coded("42601")), false, "a syntax error is ours, not an outage");
  assert.equal(door.databaseDown(new Error("boom")), false);
  assert.equal(door.databaseDown(null), false);
});

test("while Postgres is down: a key read in the last 2 minutes is still honoured; an older one, or none, is a 503 the client retries", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  let down = false;
  door.resetGatewayKeyCacheForTests();
  door.setGatewayKeyLookupForTests(async (h) => {
    if (down) throw Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    return Object.values(table).find((r) => r.hash === h) ?? null;
  });
  door.setGatewayTouchForTests(async () => {});
  try {
    const t0 = 1_800_000_000_000;
    assert.ok("who" in (await door.authenticate({ "x-api-key": "mda_good" }, t0)));
    down = true;
    assert.ok("who" in (await door.authenticate({ "x-api-key": "mda_good" }, t0 + 30_000)), "30 s into the outage: the last record");
    assert.ok("who" in (await door.authenticate({ "x-api-key": "mda_good" }, t0 + 110_000)), "and at 110 s");
    await assert.rejects(door.authenticate({ "x-api-key": "mda_good" }, t0 + 130_000), (e: unknown) => door.databaseDown(e), "past 2 minutes: not honoured");
    await assert.rejects(door.authenticate({ "x-api-key": "mda_never_seen" }, t0 + 30_000), (e: unknown) => door.databaseDown(e), "a key never read: not honoured");
    // Through the door: a 503 in Anthropic's shape with Retry-After, not a 500.
    const d = await door.startGatewayDoor(0);
    try {
      const r = await fetch(`http://127.0.0.1:${d.port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "mda_never_seen" }, body: JSON.stringify({ model: "claude-x", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }) });
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("retry-after"), "5");
      const body = (await r.json()) as { type: string; error: { type: string; message: string } };
      assert.equal(body.type, "error");
      assert.match(body.error.message, /the call was not made and nothing was charged/);
    } finally {
      await d.close();
    }
  } finally {
    door.setGatewayKeyLookupForTests(null);
    door.setGatewayTouchForTests(null);
    door.resetGatewayKeyCacheForTests();
  }
});

test("a drain never closes a pooled connection under a client that is sending on it: every request answered, the last ones say Connection: close", async () => {
  door.setGatewayKeyLookupForTests(async () => null);
  const d = await door.startGatewayDoor(0);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
  let ok = 0, failed = 0, closing = 0;
  let sending = true;
  const one = () =>
    new Promise<void>((resolve) => {
      const r = http.request({ host: "127.0.0.1", port: d.port, path: "/v1/nothing", method: "GET", agent }, (res) => {
        if (res.headers.connection === "close") closing++;
        res.resume();
        res.on("end", () => (ok++, resolve()));
      });
      r.on("error", () => (failed++, resolve()));
      r.end();
    });
  const loops = Array.from({ length: 8 }, async () => {
    while (sending) await one();
  });
  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  const drained = d.close(10_000);
  await new Promise((r) => setTimeout(r, 700));
  sending = false;
  await Promise.all(loops);
  agent.destroy();
  const clean = await drained;
  assert.equal(failed, 0, `no request failed during the drain (${ok} answered)`);
  assert.ok(closing > 0, "responses during the drain said Connection: close");
  assert.equal(clean, true, "the drain finished, not cut at its deadline");
  assert.ok(Date.now() - t0 < 5_000, "and promptly once the client had gone");
  door.setGatewayKeyLookupForTests(null);
});

// ------------------------------------------- usage, for the status line

test("GET /v1/usage: the key's spend and limits, as JSON or one status line; it costs nothing", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", { gateway: { capUsd: 20, dailyUsd: 5 } });
  add(table, "mda_open", { id: "k2", gateway: { capUsd: null, dailyUsd: null } });
  await withDoor({}, table, async ({ url, up }) => {
    door.resetGatewayUsageCacheForTests();
    const before = await fetch(`${url}/v1/usage`, { headers: { authorization: "Bearer mda_good" } });
    assert.equal(before.status, 200);
    const b = (await before.json()) as Record<string, unknown>;
    // The rate pinned (the console's billing.credits_per_usd): credits on the line (Codex).
    const rate = door.usageCreditsRateForTests();
    assert.equal(rate, 100);
    assert.deepEqual({ ...b, day: undefined }, { metered: true, capUsd: 20, dailyUsd: 5, spentUsd: 0, todayUsd: 0, day: undefined, brand: "foldrun", ...(rate ? { creditsPerUsd: rate } : {}) });
    assert.match(String(b.day), /^\d{4}-\d{2}-\d{2}$/);
    const res = await call(url, { "x-api-key": "mda_good" });
    await res.text();
    door.resetGatewayUsageCacheForTests();
    const after = (await (await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_good" } })).json()) as { spentUsd: number; todayUsd: number };
    const spent = Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6));
    assert.equal(after.spentUsd, spent, "as the key's limits count it");
    assert.equal(after.todayUsd, spent);
    const line = await fetch(`${url}/v1/usage?format=line`, { headers: { authorization: "Bearer mda_good" } });
    assert.equal(line.status, 200);
    assert.match(line.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(await line.text(), "foldrun · 3 of 2,000 credits · today 3 of 500 credits\n");
    const open = await fetch(`${url}/v1/usage?format=line`, { headers: { authorization: "Bearer mda_open" } });
    assert.equal(await open.text(), "foldrun · 0 credits spent · today 0 credits\n", "no limits of its own");
    assert.equal(up.seen.length, 1, "only the one model call went upstream");
    assert.equal(await usage.spentByJob("acme", "gateway:k1"), spent, "asking cost nothing");
  });
});

test("GET /v1/usage counts finished calls only: a call in flight is not shown at its hold, so the line only goes up (FOL-588)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", { gateway: { capUsd: 20, dailyUsd: 5 } });
  await withDoor({}, table, async ({ url }) => {
    const inflight = call(url, { "x-api-key": "mda_good" }, "slow-x"); // the provider answers after 300 ms
    for (let i = 0; i < 50 && !((await usage.spentByJob("acme", "gateway:k1")) > 0); i++) await new Promise((r) => setTimeout(r, 10));
    const held = await usage.spentByJob("acme", "gateway:k1");
    assert.ok(held > 0.06, "the call is held at its worst case meanwhile (4000 output tokens at $15)");
    door.resetGatewayUsageCacheForTests();
    const during = (await (await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_good" } })).json()) as { spentUsd: number; todayUsd: number };
    assert.deepEqual([during.spentUsd, during.todayUsd], [0, 0], "the hold is not spent");
    door.resetGatewayUsageCacheForTests();
    assert.equal(await (await fetch(`${url}/v1/usage?format=line`, { headers: { "x-api-key": "mda_good" } })).text(), "foldrun · 0 of 2,000 credits · today 0 of 500 credits\n");
    await (await inflight).text();
    door.resetGatewayUsageCacheForTests();
    const after = (await (await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_good" } })).json()) as { spentUsd: number; todayUsd: number };
    const spent = Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6));
    assert.deepEqual([after.spentUsd, after.todayUsd], [spent, spent], "what it cost, once it ended");
  });
});

test("a caller that leaves before the provider's reply headers pays nothing (FOL-589)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const ac = new AbortController();
    const sent = fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_good" },
      body: JSON.stringify({ model: "slow-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: ac.signal,
    }).catch(() => null);
    for (let i = 0; i < 50 && !up.seen.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(up.seen.length, 1, "the provider had the call");
    ac.abort(); // inside the 300 ms the provider waits before its headers
    await sent;
    const day = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 100 && (await usage.callsInDays("acme", day, day)).some((r) => r.status === "open"); i++) await new Promise((r) => setTimeout(r, 20));
    const rows = await usage.callsInDays("acme", day, day);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "closed", "closed, not frozen at its estimate");
    assert.equal(rows[0].costUsd, 0, "no reply came: a failed call is free");
    assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0);
  });
});

test("a stream the caller cuts mid-way is charged what it used, not its hold (FOL-589)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url }) => {
    const ac = new AbortController();
    const res = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_good" },
      body: JSON.stringify({ model: "half-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }),
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    let seen = "";
    while (!seen.includes("content_block_delta")) {
      const got = await reader.read();
      assert.equal(got.done, false, "the stream ended before its first delta");
      seen += Buffer.from(got.value).toString();
    }
    ac.abort();
    const day = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 100 && (await usage.callsInDays("acme", day, day)).some((r) => r.status === "open"); i++) await new Promise((r) => setTimeout(r, 20));
    const [row] = await usage.callsInDays("acme", day, day);
    assert.equal(row.status, "closed");
    assert.deepEqual(row.tokens, { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 }, "message_start's input and cache; 300 streamed bytes at 3 a token");
    assert.equal(row.costUsd, Number(((1000 * 3 + 500 * 0.3 + 100 * 15) / 1e6).toFixed(6)), "not the 4000 output tokens it was held at");
  });
});

test("a stream the provider ends with no message_stop, or on an error event, is charged what it used, not its hold (FOL-589)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url }) => {
    for (const model of ["eof-x", "err-x"]) {
      const res = await call(url, { "x-api-key": "mda_good" }, model);
      assert.equal(res.status, 200);
      await res.text();
    }
    const day = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 100 && (await usage.callsInDays("acme", day, day)).some((r) => r.status === "open"); i++) await new Promise((r) => setTimeout(r, 20));
    const rows = await usage.callsInDays("acme", day, day);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, "closed", "closed on what it read, not frozen at its estimate");
      assert.deepEqual(row.tokens, { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0 });
      assert.equal(row.costUsd, Number(((1000 * 3 + 500 * 0.3 + 100 * 15) / 1e6).toFixed(6)));
    }
  });
});

test("a caller that asked for one JSON reply gets the stream rebuilt; a cut stream or a provider error event is the provider's refusal, charged nothing (Codex, 20 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const ask = (model: string, extra: Record<string, unknown> = {}) => fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_good" },
      body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "user", content: "hi" }], ...extra }),
    });
    const whole = await ask("claude-x");
    assert.equal(whole.status, 200);
    assert.match(whole.headers.get("content-type") ?? "", /application\/json/);
    const message = await whole.json();
    assert.deepEqual(message.content, [{ type: "text", text: "pong" }]);
    assert.deepEqual([message.usage.input_tokens, message.usage.output_tokens], [1000, 2000]);
    assert.equal(JSON.parse(up.seen.at(-1)!.body).stream, true, "upstream always streams");
    assert.equal(up.seen.at(-1)!.headers.accept, "text/event-stream");

    const overloaded = await ask("errw-x");
    assert.equal(overloaded.status, 529, "the provider's own status for its error type");
    assert.equal(overloaded.headers.get("x-foldrun-unsent"), "1");
    const body = await overloaded.json();
    assert.equal(body.error.type, "overloaded_error");
    assert.equal(body.error.message, "Claude is busy right now. Please try again.");
    assert.equal(overloaded.headers.get("x-foldrun-provider-said"), null, "a note for a caller inside the door, never on the wire");

    const cut = await ask("eof-x");
    assert.equal(cut.status, 502);
    assert.equal(cut.headers.get("x-foldrun-unsent"), "1");
    assert.ok(cut.headers.get("foldrun-call-id"), "its row can still be looked up");
    await cut.text();

    const day = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 100 && (await usage.callsInDays("acme", day, day)).some((r) => r.status === "open"); i++) await new Promise((r) => setTimeout(r, 20));
    const rows = await usage.callsInDays("acme", day, day);
    assert.equal(rows.length, 3);
    assert.equal(rows.filter((r) => r.costUsd === 0).length, 2, "nothing reached the caller: nothing charged");
    assert.equal(rows.filter((r) => r.costUsd > 0).length, 1, "the rebuilt reply is charged");

    // Any stream value but left-out or false goes up untouched, for the
    // provider's own validator: never made into a billable stream.
    const seen = up.seen.length;
    const odd = await ask("claude-x", { stream: "false" });
    await odd.text();
    assert.equal(up.seen.length, seen + 1);
    assert.equal(JSON.parse(up.seen.at(-1)!.body).stream, "false");
    assert.notEqual(up.seen.at(-1)!.headers.accept, "text/event-stream", "not a stream: not asked as one");

    // A caller's own stream: true with no Accept (or */*) goes up exactly as a
    // rewritten one does: the provider cannot tell the two callers apart.
    for (const accept of [undefined, "*/*"]) {
      const r = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_good", ...(accept ? { accept } : {}) },
        body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }),
      });
      await r.text();
      assert.equal(up.seen.at(-1)!.headers.accept, "text/event-stream", `accept ${accept ?? "left out"}`);
    }
  });
});

test("a rebuilt reply on a pooled login: a stream with no content type is still one JSON reply, and an in-stream rate limit is the login's 429 (Codex, 20 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const records: { status: number; usage: unknown }[] = [];
  door.setGatewayLoginPoolForTests(() => ({
    async pick() { return { login: "b", token: "sk-ant-oat01-pool-b" }; },
    async record(_who, c) { records.push(c); },
    async shareOf() { return { windows: [] }; },
  }));
  try {
    await withDoor({ balance: 0 }, table, async ({ url }) => {
      const ask = (model: string) => fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_login", "user-agent": "claude-cli/2.1.3 (external, cli)" },
        body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "user", content: "hi" }] }),
      });
      const plain = await ask("notype-x");
      assert.equal(plain.status, 200);
      assert.match(plain.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual((await plain.json()).content, [{ type: "text", text: "partial" }]);
      for (let i = 0; i < 50 && !records.length; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(records[0].usage, { input: 1000, output: 3, cacheRead: 0, cacheWrite: 0 }, "read as the stream it is, not as JSON");
      assert.equal((records[0] as { streamed?: boolean }).streamed, true);

      const limited = await ask("ratew-x");
      assert.equal(limited.status, 429);
      assert.equal((await limited.json()).error.type, "rate_limit_error");
      for (let i = 0; i < 50 && records.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(records.map((r) => r.status), [200, 429], "the login hears the refusal, not the stream's 200");
      assert.ok(records[1].usage, "with the usage the stream had already reported");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("a long rebuilt reply is kept alive past the commit time: 200 and whitespace, then the message, or Anthropic's error object in the body (FOL-719)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  const names = ["FOLDRUN_GATEWAY_JSON_COMMIT_MS", "FOLDRUN_GATEWAY_KEEPALIVE_MS"];
  const before = names.map((n) => process.env[n]);
  Object.assign(process.env, { FOLDRUN_GATEWAY_JSON_COMMIT_MS: "60", FOLDRUN_GATEWAY_KEEPALIVE_MS: "60" });
  try {
    await withDoor({}, table, async ({ url }) => {
      const ask = (model: string) => fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_good" },
        body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "user", content: "hi" }] }),
      });
      const long = await ask("late-x");
      assert.equal(long.status, 200);
      const raw = await long.text();
      assert.match(raw, /^ +\{/, "kept alive with whitespace before the value");
      const message = JSON.parse(raw);
      assert.deepEqual(message.content, [{ type: "text", text: "long" }]);
      assert.equal(message.usage.output_tokens, 4);
      assert.ok(long.headers.get("foldrun-call-id"), "a committed reply keeps the call's own headers");
      assert.match(long.headers.get("request-id") ?? "", /^req_fr_/, "and its request id");

      const late = await ask("late-err-x");
      assert.equal(late.status, 200, "already committed");
      const body = JSON.parse(await late.text());
      assert.equal(body.type, "error");
      assert.equal(body.error.type, "overloaded_error");

      // The first byte is due by the request's age: a provider slow to answer
      // at all (250 ms of a 300 ms commit time) leaves the collection 50 ms,
      // not a fresh 300 (Codex).
      process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS = "300";
      const slow = await ask("slowhead-x");
      assert.equal(slow.status, 200);
      const slowRaw = await slow.text();
      assert.match(slowRaw, /^ +\{/, "committed during the collection, counted from the request");
      assert.deepEqual(JSON.parse(slowRaw).content, [{ type: "text", text: "long" }]);
    });
  } finally {
    names.forEach((n, i) => (before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i])));
  }
});

test("a provider that drops the line before any reply: a 502 the door marks as charged nothing, and nothing is (FOL-589)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const res = await call(url, { "x-api-key": "mda_good" }, "drop-x");
    await res.text();
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("x-foldrun-unsent"), "1", "a caller inside the door (debate, review) gives back what it held");
    assert.ok(up.seen.length >= 1, "it reached the provider");
    const day = new Date().toISOString().slice(0, 10);
    const rows = await usage.callsInDays("acme", day, day);
    assert.ok(rows.length >= 1);
    for (const row of rows) assert.deepEqual([row.status, row.costUsd], ["closed", 0]);
  });
});

test("a login's stream the caller cuts tells the pool what it used so far, not nothing (FOL-589)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const records: { usage: unknown }[] = [];
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return { login: "b", token: "sk-ant-oat01-pool-b" };
    },
    async record(_who, c) {
      records.push(c);
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withDoor({ balance: 0 }, table, async ({ url }) => {
      const ac = new AbortController();
      const res = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_login" },
        body: JSON.stringify({ model: "half-x", max_tokens: 60, stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: ac.signal,
      });
      const reader = res.body!.getReader();
      let seen = "";
      while (!seen.includes("content_block_delta")) {
        const got = await reader.read();
        assert.equal(got.done, false);
        seen += Buffer.from(got.value).toString();
      }
      ac.abort();
      for (let i = 0; i < 100 && !records.length; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(records.length, 1);
      assert.deepEqual(records[0].usage, { input: 1000, output: 60, cacheRead: 500, cacheWrite: 0 }, "the share counts what was sent, under the call's output limit (300 bytes would say 100)");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("GET /v1/usage refuses a bad key in Anthropic's shape, or as a short line with ?format=line", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_revoked", { revokedAt: new Date().toISOString() });
  add(table, "mda_account", { purpose: undefined, gateway: undefined });
  await withDoor({}, table, async ({ url }) => {
    const json = await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_nope" } });
    assert.equal(json.status, 401);
    assert.equal(((await json.json()) as { error: { type: string } }).error.type, "authentication_error");
    const line = (h: Record<string, string>) => fetch(`${url}/v1/usage?format=line`, { headers: h }).then(async (r) => [r.status, await r.text()]);
    assert.deepEqual(await line({ "x-api-key": "mda_nope" }), [401, "foldrun · key not valid\n"]);
    assert.deepEqual(await line({ "x-api-key": "mda_revoked" }), [401, "foldrun · key revoked\n"]);
    assert.deepEqual(await line({ "x-api-key": "mda_account" }), [403, "foldrun · key has no model access\n"]);
    assert.deepEqual(await line({}), [401, "foldrun · no key set\n"]);
  });
});

test("usage lines: a login key is not metered; a spent limit says so", () => {
  const u = { metered: true, capUsd: 20, dailyUsd: 5, spentUsd: 3.124, todayUsd: 1.1, day: "2026-11-11" };
  assert.equal(door.usageLine(u), "foldrun · $3.12 of $20.00 · today $1.10 of $5.00");
  assert.equal(door.usageLine({ ...u, todayUsd: 5 }), "foldrun · $3.12 of $20.00 · today $5.00 of $5.00 · limit reached");
  assert.equal(door.usageLine({ ...u, capUsd: null, spentUsd: 9 }), "foldrun · $9.00 spent · today $1.10 of $5.00");
  assert.equal(door.usageLine({ ...u, metered: false }), "foldrun · included in your plan");
});

test("only an API key with no project scope is account-wide: a scoped key and a gateway-only key are never shown the account's money (Codex)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  // An API key's model grant is its gateway block with credential "account" (modelGrantOf).
  const grant = { capUsd: null, dailyUsd: null, credential: "account" as const };
  add(table, "mda_wide", { id: "kw", purpose: undefined, gateway: grant });
  add(table, "mda_ws", { id: "ks", purpose: undefined, gateway: grant, workspaces: ["one"] });
  add(table, "mda_scope", { id: "kp", purpose: undefined, gateway: grant, scope: { workspace: "one", access: "write" } });
  add(table, "mda_gw", { id: "kg" });
  keys(table);
  const wide = async (k: string) => {
    const got = await door.authenticate({ "x-api-key": k });
    assert.ok("who" in got, `${k} opens the door`);
    return (got as { who: { wide?: true } }).who.wide === true;
  };
  assert.equal(await wide("mda_wide"), true);
  assert.equal(await wide("mda_ws"), false, "a key held to some projects");
  assert.equal("who" in (await door.authenticate({ "x-api-key": "mda_scope" })), false, "a one-project key has no model grant at all");
  assert.equal(await wide("mda_gw"), false, "a gateway-only key never reads the wallet");
});

test("the key the setup gives Claude Code (no projects, no limit of its own) is shown the plan and the balance; a key made to be held is not", async () => {
  const table: Record<string, ApiKeyRow> = {};
  const free = { capUsd: null, dailyUsd: null, credential: "account" as const };
  const setup = { purpose: undefined, workspaces: [] as string[], role: "viewer" };
  const cases: [string, Partial<ApiKeyRow>, boolean][] = [
    ["setup", { gateway: free }, true],
    ["planonly", { gateway: { ...free, walletUsd: 0 } }, true],
    ["unlimited", { gateway: { ...free, walletUsd: 100_000 } }, true],
    ["cap", { gateway: { ...free, capUsd: 20 } }, false],
    ["daily", { gateway: { ...free, dailyUsd: 5 } }, false],
    ["wallet", { gateway: { ...free, walletUsd: 20 } }, false],
    ["customers", { gateway: free, requireCustomer: true }, false],
    ["project", { gateway: free, workspaces: ["one"] }, false],
    ["everything", { gateway: free, workspaces: null }, false], // `wide` says it already
    ["older", { purpose: "gateway", gateway: free }, false],
  ];
  for (const [id, more] of cases) add(table, `mda_${id}`, { id, ...setup, ...more } as Partial<ApiKeyRow>);
  keys(table);
  for (const [id, , sees] of cases) {
    const got = await door.authenticate({ "x-api-key": `mda_${id}` });
    assert.ok("who" in got, id);
    assert.equal((got as { who: { seesBalance?: true } }).who.seesBalance === true, sees, id);
  }
  const who = (await door.authenticate({ "x-api-key": "mda_setup" })) as { who: { wide?: true } };
  assert.equal(who.who.wide, undefined, "only what GET /v1/usage shows changes");
});

test("usage lines in credits: the plan, what is left and the caps for a key that sees the account", () => {
  const plan = { metered: false, capUsd: null, dailyUsd: null, spentUsd: 0, todayUsd: 0, day: "2026-12-11", creditsPerUsd: 100 };
  // The plan's credit and the top-ups, rounded down: never more than there is.
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 124.009 }), "foldrun · Pro · 12,400 credits left");
  assert.equal(
    door.usageLine({ ...plan, plan: "Pro", leftUsd: 124, caps: [{ name: "week", percent: 40, resetsAt: "2026-12-14T00:00:00Z", capped: true }] }),
    "foldrun · Pro · 12,400 credits left · weekly cap 40%",
  );
  // A plan with no credit set: its own windows, not called caps.
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 0, caps: [{ name: "month", percent: 42, resetsAt: "2027-01-01T00:00:00Z" }] }), "foldrun · Pro · 0 credits left · month 42%");
  // A cap used up, or no room the wallet carries on from.
  assert.equal(
    door.usageLine({ ...plan, plan: "Max", leftUsd: 10, room: false, caps: [{ name: "week", percent: 100, resetsAt: "2026-12-14T00:00:00Z", capped: true }] }),
    "foldrun · Max · plan limit reached · 1,000 credits left · weekly cap 100%",
  );
  // A rounded 100% is not a stop: only billing's own room says so (Codex).
  assert.equal(door.usageLine({ ...plan, plan: "Max", leftUsd: 10, room: true, caps: [{ name: "week", percent: 100, resetsAt: "2026-12-14T00:00:00Z", capped: true }] }), "foldrun · Max · 1,000 credits left · weekly cap 100%");
  assert.equal(door.usageLine({ ...plan, leftUsd: 5 }), "foldrun · 500 credits left", "the wallet alone: no limit claimed, admission decides");
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 5, room: true, walletOff: true }), "foldrun · Pro · 500 credits left · this key: plan only");
  // The pool's windows are the account's own (a bought plan): billing's room decides, not them (Codex).
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 10, room: true, limits: [{ name: "week", percent: 100, resetsAt: "2026-12-14T00:00:00Z" }] }), "foldrun · Pro · 1,000 credits left");
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 0, room: false }), "foldrun · Pro · plan limit reached · 0 credits left");
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 5, room: false, extraUsage: true }), "foldrun · Pro · plan used up · pay as you go · 500 credits left", "the wallet may carry on");
  // No plan (the wallet alone) and a key with its own limits: the key's in credits too.
  const key = { metered: true, capUsd: 20, dailyUsd: 5, spentUsd: 3.12, todayUsd: 1.1, day: "2026-12-11", creditsPerUsd: 100 };
  assert.equal(door.usageLine({ ...key, leftUsd: 12.4 }), "foldrun · 1,240 credits left · this key 312 of 2,000 credits · today 110 of 500 credits");
  assert.equal(door.usageLine({ ...key, capUsd: null, dailyUsd: null, leftUsd: 12.4 }), "foldrun · 1,240 credits left");
  // A key that does not see the account: what the key spent, in credits.
  assert.equal(door.usageLine(key), "foldrun · 312 of 2,000 credits · today 110 of 500 credits");
  // No rate set: dollars, as before.
  assert.equal(door.usageLine({ ...plan, creditsPerUsd: undefined, plan: "Pro", leftUsd: 124 }), "foldrun · Pro · $124.00 left");
  assert.equal(door.usageLine({ ...plan, plan: "Pro", leftUsd: 124 }, "cloudagent"), "CloudAgent · Pro · 12,400 credits left");
});

test("usage asks have their own rate: a busy status line never uses up the key's call rate", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", { id: "kusage-rate" });
  const rpm = process.env.FOLDRUN_GATEWAY_RPM;
  process.env.FOLDRUN_GATEWAY_RPM = "2";
  try {
    await withDoor({}, table, async ({ url }) => {
      for (let i = 0; i < 5; i++) assert.equal((await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_good" } })).status, 200);
      const res = await call(url, { "x-api-key": "mda_good" });
      assert.equal(res.status, 200, "the call still has its rate");
      await res.text();
    });
  } finally {
    if (rpm === undefined) delete process.env.FOLDRUN_GATEWAY_RPM;
    else process.env.FOLDRUN_GATEWAY_RPM = rpm;
  }
});

test("GET /v1/usage?format=line with the database not answering: still one line, a 503 with Retry-After (Codex review)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  await withDoor({}, table, async ({ url }) => {
    door.setGatewayKeyLookupForTests(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });
    const r = await fetch(`${url}/v1/usage?format=line`, { headers: { "x-api-key": "mda_never_seen" } });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("retry-after"), "5");
    assert.equal(await r.text(), "foldrun · usage not available\n");
    const j = await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_never_seen2" } });
    assert.equal(j.status, 503);
    assert.equal(((await j.json()) as { type: string }).type, "error", "JSON keeps Anthropic's error shape");
  });
});

test("an end customer stays internal: a blocked one and one past its rate are refused before the key's own limits; a bad id is a 400", async () => {
  const customers = await import("../src/customers.ts");
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  customers.forgetBlocks();
  await withDoor({}, table, async ({ url, up }) => {
    const ok = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-8812" });
    assert.equal(ok.status, 200);
    await ok.text();
    const sent = JSON.parse(up.seen.at(-1)!.body);
    assert.equal(sent.metadata, undefined, "no customer metadata or hash is sent upstream");
    assert.ok(!JSON.stringify(sent).includes("c-8812"), "the partner's own id never leaves foldrun");

    const before = up.seen.length;
    const plain = await call(url, { "x-api-key": "mda_good" });
    await plain.text();
    assert.equal(JSON.parse(up.seen.at(-1)!.body).metadata, undefined, "no account metadata is added either");
    assert.equal(up.seen.length, before + 1);

    assert.equal((await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "has space" })).status, 400);

    await customers.blockCustomer("acme", "c-bad", "ana@acme.test", "abuse");
    const blocked = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-bad" });
    assert.equal(blocked.status, 403);
    assert.match(await blocked.text(), /c-bad is blocked by this organization/);
    const others = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-good" });
    assert.equal(others.status, 200, "the partner's other customers carry on");
    await others.text();

    await customers.setCustomerLimits("acme", { gatewayRpm: 2 }, "ana@acme.test");
    const r1 = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-busy" });
    await r1.text();
    const r2 = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-busy" });
    await r2.text();
    const r3 = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-busy" });
    assert.equal(r3.status, 429, "past its own calls a minute");
    assert.ok(r3.headers.get("retry-after"));
    const r4 = await call(url, { "x-api-key": "mda_good", "x-foldrun-customer": "c-calm" });
    assert.equal(r4.status, 200, "another customer is not held by it");
    await r4.text();
    await customers.setCustomerLimits("acme", { gatewayRpm: null }, "ana@acme.test");
    assert.equal((await customers.customerLimits("acme")).gatewayRpm, 60, "null puts the default back");
  });
});

test("a gateway key that requires a customer (FOL-168): a call without x-foldrun-customer is refused 400; with one it goes", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_req", { requireCustomer: true });
  await withDoor({}, table, async ({ url }) => {
    const bare = await call(url, { "x-api-key": "mda_req" });
    assert.equal(bare.status, 400);
    assert.match(await bare.text(), /requires an end customer on every call/);
    const named = await call(url, { "x-api-key": "mda_req", "x-foldrun-customer": "c-1" });
    assert.equal(named.status, 200);
    await named.text();
    const models = await fetch(`${url}/v1/models`, { headers: { "x-api-key": "mda_req" } });
    assert.equal(models.status, 200, "the free GET routes need no customer");
  });
});

test("every refusal is recorded against the account and key when known, with a reason word (D239 phase 1)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  add(table, "mda_revoked", { id: "k_rev", revokedAt: new Date().toISOString() });
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void lines.push(String(a[0]));
  try {
    await withDoor({ balance: 0 }, table, async ({ url }) => {
      assert.equal((await call(url, { "x-api-key": "mda_revoked" })).status, 401);
      assert.equal((await call(url, { "x-api-key": "mda_nope" })).status, 401);
      assert.equal((await call(url, { "x-api-key": "mda_good" })).status, 402);
      assert.equal((await fetch(`${url}/v1/files`, { headers: { "x-api-key": "mda_nope" } })).status, 404);
    });
  } finally {
    console.warn = warn;
  }
  const refused = lines.filter((l) => l.startsWith("[ops] gateway.refused"));
  assert.ok(refused.some((l) => /reason=key_revoked/.test(l) && /tenant=acme/.test(l) && /key=k_rev/.test(l) && /status=401/.test(l)), refused.join("\n"));
  assert.ok(refused.some((l) => /reason=key_unknown/.test(l) && !/tenant=/.test(l)), "an unknown key: no account to show it on");
  assert.ok(refused.some((l) => /status=402/.test(l) && /tenant=acme/.test(l) && /key=k1/.test(l) && /surface=gateway/.test(l)));
  assert.equal(refused.filter((l) => /status=404/.test(l)).length, 0, "a 404 from nobody (a scanner) is not recorded");
  assert.ok(refused.every((l) => !/mda_/.test(l)), "never the key itself");
});

// ------------------------------- why, in the operations log (19 Nov 2026)

/** The readable ops lines a test's calls print (no boundary in a test), by
 *  console method. */
async function opsLinesOf(run: (soFar: string[]) => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void lines.push(String(a[0]));
  try {
    // `soFar` lets a test wait for a line that is written after the answer (record mode).
    await run(lines);
  } finally {
    Object.assign(console, saved);
  }
  return lines.filter((l) => l.startsWith("[ops] "));
}

test("Anthropic's refusal about the request keeps its words, under foldrun's id, and the log says why in our word, with the model — never the message (FOL-506)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  const ids: string[] = [];
  const lines = await opsLinesOf(() =>
    withDoor({}, table, async ({ url }) => {
      for (const [model, message] of [["claude-opus-400", "prompt is too long: 215000 tokens > 200000 maximum"], ["claude-opus-413", JSON.parse(HUGE_REFUSAL).error.message]] as const) {
        const r = await call(url, { "x-api-key": "mda_good" }, model);
        assert.equal(r.status, 400);
        const id = r.headers.get("request-id")!;
        assert.match(id, /^req_fr_/);
        assert.equal(r.headers.get("x-foldrun-provider-said"), null, "a note for a caller inside the door, never on the wire");
        assert.deepEqual(await r.json(), { type: "error", error: { type: "invalid_request_error", message }, request_id: id }, "Claude Code reads these words to compact");
        ids.push(id);
      }
    }),
  );
  const refused = lines.filter((l) => l.startsWith("[ops] gateway.upstream_refused"));
  assert.equal(refused.length, 2, lines.join("\n"));
  for (const want of [/provider=anthropic/, /status=400/, /kind=invalid_request_error/, /reason=prompt_too_long/, /model=claude-opus-400/, /tenant=acme/, /key=k1/, /upstreamId=req_refused/, new RegExp(`requestId=${ids[0]}`)]) assert.match(refused[0]!, want);
  assert.doesNotMatch(refused[0]!, /dropped=/, "every field fits");
  assert.match(refused[1]!, /reason=prompt_too_long/);
  assert.match(refused[1]!, /model=claude-opus-413/);
  for (const l of lines) assert.doesNotMatch(l, /215000|SECRET-PROMPT|too long/, "never the message's words");
});

test("an error event inside Claude's stream is said in foldrun's words, and the events before it pass as they came (FOL-506)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url }) => {
    const r = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "mda_good" },
      body: JSON.stringify({ model: "err-x", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }) });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /"text":"x{300}"/);
    const error = JSON.parse(/event: error\ndata: (.+)\n\n$/.exec(text)![1]!);
    assert.deepEqual(error, { type: "error", error: { type: "overloaded_error", message: "Claude is busy right now. Please try again." }, request_id: r.headers.get("request-id") });
  });
});

test("SDK routes foldrun does not serve say what to do instead, and not to retry (FOL-510)", async () => {
  await withDoor({}, {}, async ({ url }) => {
    for (const [method, path, want] of [
      ["GET", "/v1/models/claude-x", /GET \/v1\/models/], ["POST", "/v1/oauth/token", /ANTHROPIC_AUTH_TOKEN/], ["GET", "/v1/environments/e/work", /Managed Agents/],
      ["POST", "/v1/complete", /POST \/v1\/messages/], ["GET", "/v1/files", /API address/], ["GET", "/v1/skills/s/versions", /API address/], ["GET", "/v1/organizations/users", /Admin API/],
    ] as const) {
      const r = await fetch(`${url}${path}`, { method });
      const body = await r.json();
      assert.equal(r.status, 404, path);
      assert.equal(r.headers.get("x-should-retry"), "false");
      assert.equal(body.error.type, "not_found_error");
      assert.equal(body.error.code, "route_not_offered");
      assert.match(body.error.message, want);
      assert.equal(body.request_id, r.headers.get("request-id"));
    }
  });
});

test("betas not turned on here are named back; served, passed and unknown ones are not (FOL-509)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url, up }) => {
    const r = await call(url, { "x-api-key": "mda_good", "anthropic-beta": "effort-2025-11-24, output-300k-2026-03-24,my-secret-2026-01-01,advisor-tool-2026-03-01,compact-2026-09-04" });
    await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("foldrun-dropped-betas"), "compact-2026-09-04,output-300k-2026-03-24");
    assert.equal(up.seen[0].headers["anthropic-beta"], "effort-2025-11-24");
    const none = await call(url, { "x-api-key": "mda_good", "anthropic-beta": "effort-2025-11-24" });
    await none.text();
    assert.equal(none.headers.get("foldrun-dropped-betas"), null);
  });
});

test("upstreamReason: Anthropic's wording becomes one of our words; anything unknown is other", () => {
  const r = (message: string, type = "invalid_request_error", status = 400) => door.upstreamReason(status, type, message);
  assert.equal(r("prompt is too long: 215000 tokens > 200000 maximum"), "prompt_too_long");
  assert.equal(r("input length and `max_tokens` exceed context limit: 180000 + 64000 > 200000, decrease input length or `max_tokens` and try again"), "prompt_too_long");
  assert.equal(r("max_tokens: 128000 > 64000, which is the maximum allowed number of output tokens for claude-sonnet-4-5-20250929"), "max_tokens");
  assert.equal(r("max_tokens: Field required"), "max_tokens");
  assert.equal(r("A maximum of 4 blocks with cache_control may be provided. Found 5."), "cache_control");
  assert.equal(r("messages.1.content.0.image.source.base64: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes"), "bad_image");
  assert.equal(r("Could not process image"), "bad_image");
  assert.equal(r("The PDF specified was not valid."), "bad_document");
  assert.equal(r("A maximum of 100 PDF pages may be provided."), "bad_document");
  assert.equal(r("messages.2: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01AbC. Each `tool_use` block must have a corresponding `tool_result` block in the next message."), "tool_blocks");
  assert.equal(r("messages.3.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_01X. Each `tool_result` block must have a corresponding `tool_use` block in the previous message."), "tool_blocks");
  assert.equal(r("tools.3.custom.name: String should match pattern '^[a-zA-Z0-9_-]{1,128}$'"), "tool_blocks");
  assert.equal(r("messages.1.content.0.type: Expected `thinking` or `redacted_thinking`, but found `text`. When `thinking` is enabled, a final `assistant` message must start with a thinking block."), "thinking");
  assert.equal(r("`max_tokens` must be greater than `thinking.budget_tokens`"), "thinking", "thinking before max_tokens");
  assert.equal(r("model: claude-3-opus-20230000", "not_found_error", 404), "unknown_model");
  assert.equal(r("The model `claude-2.0` has been deprecated and is no longer available"), "unknown_model");
  assert.equal(r("system: text content blocks must be non-empty"), "system_prompt");
  assert.equal(r("Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."), "billing");
  assert.equal(r("Unexpected value(s) `context-9000-2099-01-01` for the `anthropic-beta` header. Please consult our documentation at docs.anthropic.com or try again without the header."), "beta_header");
  assert.equal(r("`temperature` and `top_p` cannot both be specified for this model. Please use only one."), "sampling");
  assert.equal(r("temperature: Input should be less than or equal to 1"), "sampling");
  assert.equal(r("output_format: Extra inputs are not permitted"), "unknown_field");
  assert.equal(r("invalid x-api-key", "authentication_error", 401), "auth");
  assert.equal(r("OAuth token has expired. Please obtain a new token or refresh your existing token.", "authentication_error", 401), "auth");
  assert.equal(r("This credential is only authorized for use with Claude Code and cannot be used for other API requests.", "invalid_request_error", 400), "not_claude_code");
  assert.equal(r("Number of request tokens has exceeded your per-minute rate limit", "rate_limit_error", 429), "rate_limit");
  assert.equal(r("Overloaded", "overloaded_error", 529), "overloaded");
  assert.equal(r("Something we have never seen"), "other");
  // The provider's type and status win over a word in the message, and a
  // field path over a word after it (Codex review, 19 Nov 2026).
  assert.equal(r("Rate limit exceeded for the image endpoint", "rate_limit_error", 429), "rate_limit");
  assert.equal(r("Overloaded while processing a document", "overloaded_error", 529), "overloaded");
  assert.equal(r("tools.0.name: 'image' is already used by another tool"), "tool_blocks");
  assert.equal(r("tools.1.input_schema: JSON schema is invalid - please consult https://json-schema.org for the document"), "tool_blocks");
  assert.equal(r("messages.0.content.1.document.source.data: The PDF specified was not valid."), "bad_document");
  assert.equal(r("messages.0.content.3.cache_control.ttl: a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block"), "cache_control");
  assert.equal(r("thinking: Extra inputs are not permitted"), "thinking");
  assert.equal(door.upstreamReason(400, null, null), "other", "an unreadable body: the status alone");
  assert.equal(door.upstreamReason(429, null, null), "rate_limit");
  const empty = "[1113][Insufficient balance or no resource package. Please recharge.][20270101115339f7]";
  assert.equal(door.upstreamReason(429, "rate_limit_error", empty), "billing", "Z.ai's empty account is not a busy model");
  assert.deepEqual(((e) => [e.status, e.noRetry, /balance|recharge/i.test(e.message)])(publicError({ status: 429, type: "rate_limit_error", message: empty, reason: "billing", claude: false })), [503, true, false]);
  for (const w of door.UPSTREAM_REASONS) assert.match(w, /^[a-z][a-z0-9_-]{0,31}$/, `${w} fits the reason field`);
  assert.deepEqual(door.upstreamError('{"type":"error","error":{"type":"invalid_request_error","message":"x"}}'), { type: "invalid_request_error", message: "x" });
  assert.deepEqual(door.upstreamError("<html>502</html>"), { type: null, message: null });
  assert.deepEqual(door.upstreamError("null"), { type: null, message: null });
});

test("a plan's refusal (login_share) names the model it was for (19 Nov 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return { refuse: { status: 402, message: "your share of this window is used" } };
    },
    async record() {},
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    const lines = await opsLinesOf(() =>
      withDoor({ balance: 0 }, table, async ({ url }) => {
        const r = await call(url, { "x-api-key": "mda_login" }, "claude-haiku-5-5");
        assert.equal(r.status, 402);
        await r.text();
      }),
    );
    const refused = lines.filter((l) => l.startsWith("[ops] gateway.refused"));
    assert.equal(refused.length, 1, lines.join("\n"));
    for (const want of [/reason=login_share/, /model=claude-haiku-5-5/, /tenant=acme/, /key=k1/, /status=402/]) assert.match(refused[0], want);
    assert.doesNotMatch(refused[0], /dropped=/);
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("gateway.not_claude_code keeps its fields: the client and its version, the request's shape — nothing dropped (19 Nov 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-login-")), "claude-oauth-token");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-first\n");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  door.setGatewayLoginAllowedForTests((t) => t === "acme");
  const send = (url: string, body: Record<string, unknown>) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_login", "user-agent": "Claude/1.3.0 (Electron; secret words here)" },
      body: JSON.stringify(body),
    });
  try {
    const lines = await opsLinesOf(() =>
      withDoor({ balance: 100 }, table, async ({ url }) => {
        assert.equal((await (await send(url, { model: "claude-haiku-5-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] })).text()).length > 0, true);
        const chat = await send(url, { model: "claude-opus-5-5", max_tokens: 32000, stream: true, tools: [{ name: "t", input_schema: { type: "object" } }], messages: [{ role: "user", content: "hello there" }] });
        assert.equal(chat.status, 429);
        await chat.text();
        // JSON, but not an object: still JSON (Codex review).
        const odd = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": "mda_login", "user-agent": "Claude/1.3.0" }, body: "null" });
        assert.equal(odd.status, 429);
        await odd.text();
      }),
    );
    const seen = lines.filter((l) => l.startsWith("[ops] gateway.not_claude_code"));
    assert.equal(seen.length, 3, lines.join("\n"));
    const [probe, chat, odd] = seen;
    assert.match(odd, /json=true/);
    assert.doesNotMatch(odd, /model=|messages=/);
    for (const want of [/client=Claude\b/, /clientVersion=1\.3\.0/, /answered=true/, /model=claude-haiku-5-5/, /maxTokens=1\b/, /messages=1\b/, /tools=0\b/, /streaming=false/, /json=true/, /tenant=acme/, /key=k1/]) assert.match(probe, want);
    for (const want of [/client=Claude\b/, /answered=false/, /model=claude-opus-5-5/, /maxTokens=32000/, /tools=1\b/, /streaming=true/]) assert.match(chat, want);
    for (const l of seen) {
      assert.doesNotMatch(l, /dropped=/, l);
      assert.doesNotMatch(l, /secret|Electron|hello/, "never the rest of the header or the request's words");
    }
    // Its refusal carries the account and key, as every refusal does.
    assert.ok(lines.some((l) => l.startsWith("[ops] gateway.refused") && /reason=not_claude_code/.test(l) && /tenant=acme/.test(l)));
  } finally {
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("clientOf: the first product token as two ids; nothing else of the header", () => {
  assert.deepEqual(door.clientOf("Claude/1.3.0 (Electron)"), { client: "Claude", clientVersion: "1.3.0" });
  assert.deepEqual(door.clientOf("claude-cli/2.1.3 (external, cli)"), { client: "claude-cli", clientVersion: "2.1.3" });
  assert.deepEqual(door.clientOf("curl/8.7.1"), { client: "curl", clientVersion: "8.7.1" });
  assert.deepEqual(door.clientOf("curl"), { client: "curl" });
  assert.deepEqual(door.clientOf(undefined), { client: "none" });
  assert.deepEqual(door.clientOf("   "), { client: "none" });
  assert.deepEqual(door.clientOf("ana@example.com/1"), { client: "other" }, "an email is not a product");
  assert.deepEqual(door.clientOf("https://evil.example/x"), { client: "other" });
  assert.deepEqual(door.clientOf(["Claude/1.3.0", "x"]), { client: "Claude", clientVersion: "1.3.0" });
  // Only a client on the list is named, and only a version's number (Codex review).
  assert.deepEqual(door.clientOf("private-project/1.2.3"), { client: "other" }, "an unknown product's version is its text too");
  assert.deepEqual(door.clientOf("Claude/10.24.8.17"), { client: "Claude", clientVersion: "10.24.8" }, "three numbers at most");
  assert.deepEqual(door.clientOf("Claude/1.2.3-payroll"), { client: "Claude", clientVersion: "1.2.3" });
  assert.deepEqual(door.clientOf("Claude/private-project"), { client: "Claude" });
});

test("logModel: a name in a family the gateway routes, else other — never a free-form name (Codex review, 19 Nov 2026)", () => {
  assert.equal(door.logModel("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(door.logModel("gpt-5.1"), "gpt-5.1");
  assert.equal(door.logModel("deepseek-v4"), "deepseek-v4");
  assert.equal(door.logModel("private-project"), "other");
  assert.equal(door.logModel("claude-private-project"), "other", "a family prefix is not enough (Codex review)");
  assert.equal(door.logModel("claude-10.24.8.17"), "other", "four numbers can be an address");
  for (const real of ["claude-sonnet-4-5-20250929", "claude-haiku-5-5", "claude-opus-4-1", "gpt-4o-mini", "gpt-5.1-codex", "o3", "o4-mini", "gemini-2.5-pro", "gemini-3-flash-preview", "deepseek-reasoner", "kimi-k3", "glm-4.7", "qwen3-coder-plus", "qwen3-30b-a3b", "minimax-m2", "mimo-v2-flash"]) assert.equal(door.logModel(real), real, real);
  assert.equal(door.logModel("anthropic/claude-x"), "other", "a / does not fit the field");
  assert.equal(door.logModel("claude x y"), "other");
  assert.equal(door.logModel(""), null);
  assert.equal(door.logModel(null), null);
});

// ------------------------------------------- retries (15 Nov 2026)

test("retryWaitMs: what is sent again, and after how long", () => {
  const policy = { retries: 2, baseMs: 500, maxWaitMs: 5000 };
  const mid = () => 0.5; // no jitter
  for (const status of [500, 502, 503, 504, 529, 429]) assert.equal(door.retryWaitMs(status, "", null, 0, policy, mid), 500, `${status} is sent again`);
  for (const status of [200, 400, 401, 402, 403, 404, 413]) assert.equal(door.retryWaitMs(status, "", null, 0, policy, mid), null, `${status} is not`);
  assert.equal(door.retryWaitMs(529, "", null, 1, policy, mid), 1000, "the wait doubles");
  assert.equal(door.retryWaitMs(529, "", null, 9, policy, mid), 5000, "and stops at the longest wait");
  assert.equal(door.retryWaitMs(429, "", "2", 0, policy, mid), 2000, "a short Retry-After is kept");
  assert.equal(door.retryWaitMs(429, "", "7", 0, policy, mid), null, "a long one goes back to the caller");
  assert.equal(door.retryWaitMs(503, "", "soon", 0, policy, mid), null, "one that cannot be read is not guessed at");
  for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]) assert.equal(door.retryWaitMs(null, code, null, 0, policy, mid), 500, `${code} never connected`);
  for (const code of ["", "ECONNRESET", "CERT_HAS_EXPIRED", "UND_ERR_SOCKET"]) assert.equal(door.retryWaitMs(null, code, null, 0, policy, mid), null, `${code || "an unknown failure"} may have reached the provider`);
  const lo = door.retryWaitMs(529, "", null, 0, policy, () => 0)!;
  const hi = door.retryWaitMs(529, "", null, 0, policy, () => 1)!;
  assert.ok(lo === 375 && hi === 625, "the wait is spread a quarter either way");
  assert.deepEqual(door.retryPolicy({}), { retries: 2, baseMs: 500, maxWaitMs: 5000 });
  assert.deepEqual(door.retryPolicy({ FOLDRUN_GATEWAY_RETRIES: "0", FOLDRUN_GATEWAY_RETRY_BASE_MS: "10", FOLDRUN_GATEWAY_RETRY_MAX_WAIT_MS: "50" }), { retries: 0, baseMs: 10, maxWaitMs: 50 });
  assert.equal(door.retryPolicy({ FOLDRUN_GATEWAY_RETRIES: "99" }).retries, 5, "never more than five");
  assert.equal(door.retryPolicy({ FOLDRUN_GATEWAY_RETRIES: "-1" }).retries, 2);
});

async function withRetryEnv(env: Record<string, string>, body: () => Promise<void>) {
  const names = ["FOLDRUN_GATEWAY_RETRIES", "FOLDRUN_GATEWAY_RETRY_BASE_MS", "FOLDRUN_GATEWAY_RETRY_MAX_WAIT_MS"];
  const before = names.map((n) => process.env[n]);
  Object.assign(process.env, { FOLDRUN_GATEWAY_RETRY_BASE_MS: "1", ...env });
  try {
    await body();
  } finally {
    names.forEach((n, i) => (before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i])));
  }
}

test("advisor distinguishes missing models, provider timeouts and connection failures", async (t) => {
  const { hop_ } = await import("../src/ssrf.ts");
  const upstream = t.mock.method(hop_, "fetch");
  await withRetryEnv({ FOLDRUN_GATEWAY_RETRIES: "0" }, () => withDoor({}, {}, async () => {
    const ask = async (model: string) => {
      const result = await door.callSecondModel(
        { req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "k1", grant: { credential: "account", capUsd: null, dailyUsd: null } }, customer: null, isGone: () => false },
        { tenant: "acme", kind: "coding", job: "gateway:k1" }, "anthropic", { model, system: "s", prompt: "p", maxTokens: 1024, sameProvider: true },
      );
      assert.ok("error" in result);
      return result.error;
    };
    const missing = (error: object) => Response.json({ error }, { status: 404 });
    upstream.mock.mockImplementation(async () => missing({ type: "not_found_error", message: "model: claude-x" }));
    assert.equal(await ask("claude-x"), "model_not_found");
    upstream.mock.mockImplementation(async () => missing({ code: "model_not_found", message: "No such deployment" }));
    assert.equal(await ask("openai/gpt-x"), "model_not_found");
    for (const message of ["UNKNOWN MODEL: claude-x", "No Such Model: gpt-x"]) {
      upstream.mock.mockImplementation(async () => missing({ message }));
      for (const model of ["claude-x", "openai/gpt-x"]) assert.equal(await ask(model), "model_not_found", message);
    }
    upstream.mock.mockImplementation(async () => missing({ type: "not_found_error", message: "Route missing" }));
    assert.equal(await ask("claude-x"), "unavailable");
    assert.equal(await ask("openai/gpt-x"), "unavailable");
    upstream.mock.mockImplementation(async () => { throw new Error("no reply from the model provider"); });
    assert.equal(await ask("claude-x"), "unavailable");
    const bodyTimeout = Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" });
    for (const [status, error] of [[200, new TypeError("terminated", { cause: bodyTimeout })], [404, bodyTimeout]] as const) {
      upstream.mock.mockImplementation(async () => new Response(new ReadableStream({
        start(controller) { controller.error(error); },
      }), { status }));
      for (const model of ["claude-x", "openai/gpt-x"]) assert.equal(await ask(model), "execution_time_exceeded", model);
    }
    t.mock.timers.enable({ apis: ["setTimeout"] });
    upstream.mock.mockImplementation(async (_url: string, init: RequestInit) => {
      t.mock.timers.tick(10 * 60_000);
      init.signal!.throwIfAborted();
      assert.fail("the idle timer should abort the provider request");
    });
    assert.equal(await ask("claude-x"), "execution_time_exceeded");
    upstream.mock.mockImplementation(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
      pull(controller) {
        t.mock.timers.tick(10 * 60_000);
        controller.error(init.signal!.reason);
      },
    }, { highWaterMark: 0 })));
    for (const model of ["claude-x", "openai/gpt-x"]) assert.equal(await ask(model), "execution_time_exceeded", model);
    t.mock.timers.reset();
  }));
});

test("a direct Anthropic answer still streaming at the attempt deadline is not cut: it ends whole and is charged its own usage", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_drip", { id: "kdrip" });
  // The deadline (600 s in production) shrunk under the answer's ~0.5 s.
  door.setAnthropicAttemptMsForTests(200);
  try {
    await withDoor({}, table, async ({ url }) => {
      const res = await call(url, { "x-api-key": "mda_drip" }, "drip-x");
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.match(/text_delta/g)?.length, 8, "every delta reached the caller");
      assert.match(text, /message_stop/, "the answer ended as its format ends, not cut");
      assert.equal(await usage.spentByJob("acme", "gateway:kdrip"), Number(((1000 * 3 + 50 * 15) / 1e6).toFixed(6)), "charged the provider's own count, once");

      const whole = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_drip" },
        body: JSON.stringify({ model: "drip-x", max_tokens: 4000, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(whole.status, 200, "a caller that asked for one message gets it whole");
      const message = await whole.json() as { content: { text: string }[]; usage: { output_tokens: number } };
      assert.equal(message.content[0].text, "word ".repeat(8));
      assert.equal(await usage.spentByJob("acme", "gateway:kdrip"), Number(((2 * (1000 * 3 + 50 * 15)) / 1e6).toFixed(6)));
    });
  } finally {
    door.setAnthropicAttemptMsForTests(null);
  }
});

test("the attempt deadline still bounds the wait for the provider's first answer: none in time is free", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_head", { id: "khead" });
  door.setAnthropicAttemptMsForTests(100); // slowhead-x answers after 250 ms
  try {
    await withRetryEnv({ FOLDRUN_GATEWAY_RETRIES: "0" }, () => withDoor({}, table, async ({ url }) => {
      const res = await call(url, { "x-api-key": "mda_head" }, "slowhead-x");
      assert.equal(res.status, 502);
      assert.match(await res.text(), /provider_idle_timeout/);
      assert.equal(await usage.spentByJob("acme", "gateway:khead"), 0, "nothing came: nothing charged");
    }));
  } finally {
    door.setAnthropicAttemptMsForTests(null);
  }
});

test("a busy provider is asked again and the call is charged once; one that stays busy comes back as it was, charged nothing", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_retry", { id: "kretry" });
  await withRetryEnv({}, async () => {
    await withDoor({}, table, async ({ url, up }) => {
      const ok = await call(url, { "x-api-key": "mda_retry" }, "flaky-1");
      assert.equal(ok.status, 200, "the second try answered");
      assert.match(await ok.text(), /message_delta/);
      assert.equal(up.seen.length, 2, "sent twice");
      assert.equal(up.seen[0].body, up.seen[1].body, "the same body both times");
      assert.equal(await usage.spentByJob("acme", "gateway:kretry"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "charged once");

      const busy = await call(url, { "x-api-key": "mda_retry" }, "flaky-9");
      assert.equal(busy.status, 529, "the provider's own answer after the last try");
      assert.match(await busy.text(), /overloaded_error/);
      assert.equal(up.seen.length, 5, "three tries: the first and two more");
      assert.deepEqual(up.seen.map(r => r.headers["x-stainless-retry-count"]), ["0", "1", "0", "1", "2"]);
      assert.ok(up.seen.every(r => r.headers["x-stainless-timeout"] === "600"));
      assert.equal(await usage.spentByJob("acme", "gateway:kretry"), Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6)), "the busy call cost nothing");
    });
  });
});

test("FOLDRUN_GATEWAY_RETRIES=0: a busy provider is asked once", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_once", { id: "konce" });
  await withRetryEnv({ FOLDRUN_GATEWAY_RETRIES: "0" }, async () => {
    await withDoor({}, table, async ({ url, up }) => {
      const res = await call(url, { "x-api-key": "mda_once" }, "flaky-1");
      assert.equal(res.status, 529);
      await res.text();
      assert.equal(up.seen.length, 1);
    });
  });
});

test("a provider that cannot be reached is tried again, then a 502 and nothing charged", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_down", { id: "kdown" });
  await withRetryEnv({}, async () => {
    await withDoor({}, table, async ({ url, up }) => {
      // The provider's port, closed: every try is refused at the socket.
      const dead = http.createServer();
      await new Promise<void>((r) => dead.listen(0, "127.0.0.1", () => r()));
      const port = (dead.address() as { port: number }).port;
      await new Promise<void>((r) => dead.close(() => r()));
      gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 10, key: () => "real-anthropic-key-0000", host: () => `127.0.0.1:${port}`, plainHttp: () => true });
      const res = await call(url, { "x-api-key": "mda_down" });
      assert.equal(res.status, 502);
      assert.match(await res.text(), /the model could not be reached/);
      assert.equal(up.seen.length, 0);
      assert.equal(await usage.spentByJob("acme", "gateway:kdown"), 0);
    });
  });
});

test("extra usage on a retry (Codex review, 15 Nov 2026): a login cooled under the call, and the pool says go on the wallet — the next try is metered on the platform's key", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const records: { login: string; status: number }[] = [];
  let cooled = false;
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return cooled ? { refuse: { status: 402, message: "the service is at its limit for now", wallet: true } } : { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record(_who, c) {
      records.push({ login: c.login, status: c.status });
      if (c.status === 529) cooled = true;
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withRetryEnv({}, async () => {
      await withDoor({}, table, async ({ url, up }) => {
        const res = await call(url, { "x-api-key": "mda_login", "anthropic-beta": "claude-code-20250219" }, "flaky-login");
        assert.equal(res.status, 200);
        await res.text();
        assert.equal(up.seen.length, 2);
        assert.equal(up.seen[0].headers.authorization, "Bearer sk-ant-oat01-pool-a", "first on the login");
        assert.equal(up.seen[1].headers.authorization, undefined, "then no login token");
        assert.equal(up.seen[1].headers["x-api-key"], "real-anthropic-key-0000", "but the platform's key");
        assert.equal(up.seen[1].headers["anthropic-beta"], "claude-code-20250219", "without the OAuth beta");
        assert.ok((await usage.spentByJob("acme", "gateway:k1")) > 0, "metered");
        for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(records, [{ login: "a", status: 529 }], "the pool heard of the login's try only");
      });
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("no foldrun API key, on a retry (owner, 2 Dec 2026): a login cooled under the call and no login left is a wait with when, nothing sent on a key", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  let cooled = false;
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return cooled ? { refuse: { status: 402, message: "your Pro limit is reached", wallet: true, freeAt: Date.now() + 2 * 3600_000 } } : { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record(_who, c) {
      if (c.status === 529) cooled = true;
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withRetryEnv({}, async () => {
      await withDoor({ noKey: true }, table, async ({ url, up }) => {
        const res = await call(url, { "x-api-key": "mda_login", "anthropic-beta": "claude-code-20250219" }, "flaky-login");
        assert.equal(res.status, 503);
        const retry = Number(res.headers.get("retry-after"));
        assert.ok(retry > 7000 && retry <= 7200, `retry-after ${retry}`);
        const text = await res.text();
        assert.match(text, /"message":"Claude is busy right now\. Please try again\."/);
        assert.equal(up.seen.length, 1, "only the login's try went out");
        assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0, "nothing charged");
      });
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("extra usage on a login, on a retry (Codex review, 15 Nov 2026): the next login stays metered on one hold; a refusal then closes the hold at nothing", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  let cooled = false;
  let then: "extra" | "refuse" | "plan" = "extra";
  door.setGatewayLoginPoolForTests(() => ({
    async pick(_who, _model, _now, _metered, extraHeld) {
      assert.equal(!!extraHeld, cooled, "only a retry reuses the wallet hold");
      if (!cooled) return { login: "a", token: "sk-ant-oat01-pool-a", extra: "your Claude Code Pro limit is reached" };
      if (then === "plan") return { login: "b", token: "sk-ant-oat01-pool-b" };
      return then === "extra" ? { login: "b", token: "sk-ant-oat01-pool-b", extra: "your Claude Code Pro limit is reached" } : { refuse: { status: 402, message: "the monthly spending limit was reached" } };
    },
    async record(_who, c) {
      if (c.status === 529) cooled = true;
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withRetryEnv({}, async () => {
      await withDoor({}, table, async ({ url, up }) => {
        const res = await call(url, { "x-api-key": "mda_login" }, "flaky-login");
        assert.equal(res.status, 200);
        await res.text();
        assert.equal(up.seen.length, 2);
        assert.equal(up.seen[1].headers.authorization, "Bearer sk-ant-oat01-pool-b", "the next login");
        assert.ok((await usage.spentByJob("acme", "gateway:k1")) > 0, "metered");
      });
      cooled = false;
      then = "refuse";
      await withDoor({}, table, async ({ url, up }) => {
        const res = await call(url, { "x-api-key": "mda_login" }, "flaky-login");
        assert.equal(res.status, 402);
        assert.match(await res.text(), /the monthly spending limit was reached/);
        assert.equal(up.seen.length, 1);
        assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0, "the hold closed at nothing: the 529 was not billed");
      });
      // The share's window turned over while it waited: the plan covers the
      // retry — nothing charged; its cache points stay five minutes.
      cooled = false;
      then = "plan";
      await withDoor({}, table, async ({ url, up }) => {
        const res = await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_login" },
          body: JSON.stringify({ model: "flaky-login", max_tokens: 4000, stream: true, system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] }),
        });
        await res.text();
        assert.equal(up.seen.length, 2);
        assert.doesNotMatch(up.seen[0].body, /"ttl":"1h"/, "the first try priced as the API");
        assert.doesNotMatch(up.seen[1].body, /"ttl":"1h"/, "the retry five minutes too (owner, 6 Dec 2026)");
        assert.equal(await usage.spentByJob("acme", "gateway:k1"), 0, "nothing charged");
      });
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("with a login pool: a busy login is reported to the pool and the next try goes on the login it then picks", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  door.setGatewayLoginAllowedForTests(() => true);
  const records: { login: string; status: number; usage: unknown }[] = [];
  let busy = new Set<string>();
  let none = false;
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      if (none && busy.has("a")) return { refuse: { status: 402, message: "your share of this window is used" } };
      return busy.has("a") ? { login: "b", token: "sk-ant-oat01-pool-b" } : { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record(_who, c) {
      records.push({ login: c.login, status: c.status, usage: c.usage });
      if (c.status === 529) busy.add(c.login);
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withRetryEnv({}, async () => {
      await withDoor({ balance: 0 }, table, async ({ url, up }) => {
        const res = await call(url, { "x-api-key": "mda_login" }, "flaky-login");
        assert.equal(res.status, 200);
        await res.text();
        assert.deepEqual(up.seen.map((s) => s.headers.authorization), ["Bearer sk-ant-oat01-pool-a", "Bearer sk-ant-oat01-pool-b"], "first on a, again on b");
        for (let i = 0; i < 50 && records.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(records.map((r) => [r.login, r.status]), [["a", 529], ["b", 200]], "the pool heard of both tries, each once");
        assert.equal(records[0].usage, null);

        // No login left to go on: the pool's own refusal, not the busy login's answer.
        busy = new Set();
        none = true;
        records.length = 0;
        const out = await call(url, { "x-api-key": "mda_login" }, "flaky-login");
        assert.equal(out.status, 402);
        assert.match(await out.text(), /your share of this window is used/);
        assert.equal(up.seen.length, 3, "one more try, and none after the pool had no login");
      });
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("a plan key: another client's connection test is answered OK here, nothing sent; its chat still gets the Code-tab message; Claude Code's test goes upstream", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_login", { gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
  const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gw-login-")), "claude-oauth-token");
  fs.writeFileSync(tokenFile, "sk-ant-oat01-first\n");
  process.env.FOLDRUN_GATEWAY_LOGIN_FILE = tokenFile;
  door.setGatewayLoginAllowedForTests((t) => t === "acme");
  const DESKTOP = "Claude/1.3.0 (Electron)";
  const send = (url: string, ua: string, body: Record<string, unknown>) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_login", "user-agent": ua },
      body: JSON.stringify(body),
    });
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      // Not streamed: a Messages object, "OK".
      const a = await send(url, DESKTOP, { model: "claude-haiku-5-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
      assert.equal(a.status, 200);
      const aj = (await a.json()) as { type: string; role: string; model: string; content: { type: string; text: string }[]; stop_reason: string };
      assert.equal(aj.type, "message");
      assert.equal(aj.model, "claude-haiku-5-5");
      assert.deepEqual(aj.content, [{ type: "text", text: door.CONNECTION_TEST_REPLY }]);
      assert.match(door.CONNECTION_TEST_REPLY, /^OK\./);
      // Streamed, content as blocks: the event stream a client reads.
      const b = await send(url, DESKTOP, { model: "claude-opus-5-5", max_tokens: 10, stream: true, system: "You are a test.", messages: [{ role: "user", content: [{ type: "text", text: "Reply with OK" }] }] });
      assert.equal(b.status, 200);
      assert.match(b.headers.get("content-type") ?? "", /text\/event-stream/);
      const events = [...(await b.text()).matchAll(/^event: (\S+)$/gm)].map((m) => m[1]);
      assert.deepEqual(events, ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
      assert.equal(up.seen.length, 0, "a test never reaches Anthropic");

      // A chat — thousands of tokens asked for, or tools, or two turns: refused with the message.
      for (const body of [
        { model: "claude-opus-5-5", max_tokens: 32000, messages: [{ role: "user", content: "hi" }] },
        { model: "claude-haiku-5-5", max_tokens: 5, tools: [{ name: "t", input_schema: { type: "object" } }], messages: [{ role: "user", content: "hi" }] },
        { model: "claude-haiku-5-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }] },
        { model: "claude-haiku-5-5", max_tokens: 5, messages: [{ role: "user", content: "x".repeat(500) }] },
      ]) {
        const r = await send(url, DESKTOP, body);
        assert.equal(r.status, 429, JSON.stringify(body).slice(0, 80));
        assert.equal(((await r.json()) as { error: { message: string } }).error.message, door.NOT_CLAUDE_CODE);
      }
      assert.equal(up.seen.length, 0);

      // Claude Code's own small call is real work (a title): it goes upstream.
      const cc = await send(url, "claude-cli/2.1.3 (external, cli)", { model: "claude-haiku-5-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
      assert.equal(cc.status, 200);
      await cc.text();
      assert.equal(up.seen.length, 1, "Claude Code is never answered by the gateway itself");
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_LOGIN_FILE;
    door.setGatewayLoginAllowedForTests(null);
  }
});

test("connectionTestOf: one short user turn and a tiny reply cap; anything else is a conversation", () => {
  const t = (o: unknown) => door.connectionTestOf(Buffer.from(JSON.stringify(o)));
  assert.deepEqual(t({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }), { model: "m", stream: false, maxTokens: 1 });
  assert.equal(t({ model: "m", max_tokens: 17, messages: [{ role: "user", content: "hi" }] }), null);
  assert.equal(t({ model: "m", max_tokens: 1, messages: [{ role: "user", content: [{ type: "image", source: {} }] }] }), null);
  assert.equal(t({ model: "m", max_tokens: 1, system: "x".repeat(3000), messages: [{ role: "user", content: "hi" }] }), null);
  assert.equal(t({ model: "m", messages: [{ role: "user", content: "hi" }] }), null);
  assert.equal(door.connectionTestOf(Buffer.from("not json")), null);
});

test("sseKeepAlive: a quiet stream gets a ping between events, never inside one, and none once stopped", async () => {
  const written: string[] = [];
  const res = { destroyed: false, writableEnded: false, writableNeedDrain: false, write: (s: string) => (written.push(s), true) } as unknown as http.ServerResponse;
  const beat = door.sseKeepAlive(res, 60);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // Quiet at an event boundary: pinged.
  beat.wrote(Buffer.from("event: message_start\ndata: {}\n\n"));
  await wait(200);
  assert.ok(written.length >= 1 && written.every((w) => w === door.SSE_PING), "a ping went out");

  // Quiet in the middle of an event: nothing written into it.
  written.length = 0;
  beat.wrote(Buffer.from("event: content_block_delta\ndata: {\"tex"));
  await wait(200);
  assert.deepEqual(written, []);

  // The event completes: pings may resume.
  beat.wrote(Buffer.from("t\":\"hi\"}\n\n"));
  await wait(200);
  assert.ok(written.length >= 1);

  // A stream that keeps talking is not pinged, and a stopped one is silent.
  // Its own wide window: 15 ms gaps under a 60 ms one slipped past it on a
  // loaded machine (FOL-719 full run, 4 Dec 2026).
  beat.stop();
  const talking = door.sseKeepAlive(res, 1_000);
  written.length = 0;
  for (let i = 0; i < 6; i++) {
    talking.wrote(Buffer.from("event: x\ndata: {}\n\n"));
    await wait(15);
  }
  assert.deepEqual(written, []);
  talking.stop();
  await wait(1_200);
  assert.deepEqual(written, []);
});

test("a slow reply through the door carries pings while the provider is quiet, and the usage is still read", async () => {
  process.env.FOLDRUN_GATEWAY_KEEPALIVE_MS = "150";
  try {
    const table: Record<string, ApiKeyRow> = {};
    add(table, "mda_slow", { id: "kslow" });
    await withDoor({}, table, async ({ url }) => {
      const res = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_slow", "anthropic-beta": "claude-code-20250219" },
        body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "slow-reply" }] }),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.match(text, /event: ping\ndata: \{"type": "ping"\}\n\n/);
      assert.match(text, /message_start/);
      assert.match(text, /message_delta/);
    });
  } finally {
    delete process.env.FOLDRUN_GATEWAY_KEEPALIVE_MS;
  }
});

test("a translated provider's stream that stops without saying it is done ends in an error, not a finished answer", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_gem", { id: "kgem" });
  await withDoor({}, table, async ({ url }) => {
    const res = await call(url, { "x-api-key": "mda_gem" }, "gemini-cut");
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /event: error/);
    assert.doesNotMatch(text, /message_stop/);
  });
});

test("a provider's stream is over on a finish reason, [DONE] or a Responses end event, nothing else", () => {
  assert.equal(door.upstreamEnded("chat", { choices: [{ delta: { content: "x" } }] }), false);
  assert.equal(door.upstreamEnded("chat", { choices: [{ delta: {}, finish_reason: "stop" }] }), true);
  assert.equal(door.upstreamEnded("chat", { choices: [] }), false);
  assert.equal(door.upstreamEnded("responses", { type: "response.output_text.delta" }), false);
  for (const t of ["response.completed", "response.incomplete", "response.failed", "error"]) assert.equal(door.upstreamEnded("responses", { type: t }), true, t);
});


// ------------------------------------------- one key (22 Nov 2026)

test("one key: an API key with a model grant opens the door; one without, an A2A or deploy key, stays refused before anything is sent", async () => {
  const table: Record<string, ApiKeyRow> = {};
  const grant = { capUsd: null, dailyUsd: 100, credential: "account" as const, walletUsd: 20, principal: "first" };
  add(table, "fr_api_unified", { id: "k9", purpose: undefined, role: "admin", gateway: grant });
  add(table, "fr_api_plain", { id: "k8", purpose: undefined, role: "admin", gateway: undefined });
  // A grant that is not the plan-first kind on an API key is not honoured:
  // only `credential: account` is ever written there.
  add(table, "fr_api_odd", { id: "k7", purpose: undefined, gateway: { capUsd: 5, dailyUsd: null } });
  add(table, "fr_a2a_x", { id: "k6", purpose: "a2a", gateway: grant });
  add(table, "fr_dep_x", { id: "k5", purpose: undefined, scope: { workspace: "w", access: "read" }, gateway: grant });
  await withDoor({}, table, async ({ url, up }) => {
    const ok = await call(url, { authorization: "Bearer fr_api_unified" });
    assert.equal(ok.status, 200);
    await ok.text();
    const spent = Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6));
    assert.equal(await usage.spentByJob("acme", "gateway:first"), spent, "booked against the grant's chain, so a rotation keeps it");
    assert.equal(await usage.spentByJob("acme", "gateway:k9"), 0);
    const plain = await call(url, { authorization: "Bearer fr_api_plain" });
    assert.equal(plain.status, 403);
    assert.match(((await plain.json()) as { error: { message: string } }).error.message, /no model access/);
    for (const k of ["fr_api_odd", "fr_a2a_x", "fr_dep_x"]) {
      const r = await call(url, { authorization: `Bearer ${k}` });
      assert.equal(r.status, 403, k);
      await r.text();
    }
    assert.equal(up.seen.length, 1, "only the granted key's call went upstream");
  });
});

test("one key: its own budget, the wallet and revocation stop a call before the provider is asked", async () => {
  const table: Record<string, ApiKeyRow> = {};
  // An account key is held as charged (the margin on top): room for one call, not two.
  add(table, "fr_api_day", { id: "k9", purpose: undefined, gateway: { capUsd: null, dailyUsd: 0.1, credential: "account", walletUsd: 20, principal: "k9" } });
  add(table, "fr_api_gone", { id: "k4", purpose: undefined, revokedAt: new Date().toISOString(), gateway: { capUsd: null, dailyUsd: 100, credential: "account", walletUsd: 0, principal: "k4" } });
  add(table, "fr_api_old", { id: "k3", purpose: undefined, expiresAt: new Date(Date.now() - 1000).toISOString(), gateway: { capUsd: null, dailyUsd: 100, credential: "account", walletUsd: 0, principal: "k3" } });
  await withDoor({}, table, async ({ url, up }) => {
    const first = await call(url, { authorization: "Bearer fr_api_day" });
    assert.equal(first.status, 200, await first.clone().text());
    await first.text();
    const second = await call(url, { authorization: "Bearer fr_api_day" });
    assert.equal(second.status, 402, "its daily budget is spent");
    await second.text();
    const gone = await call(url, { authorization: "Bearer fr_api_gone" });
    assert.equal(gone.status, 401);
    assert.match(await gone.text(), /revoked/);
    const old = await call(url, { authorization: "Bearer fr_api_old" });
    assert.equal(old.status, 401);
    assert.match(await old.text(), /expired/);
    assert.equal(up.seen.length, 1, "nothing after the first call reached the provider");
  });
  await withDoor({ balance: 0 }, table, async ({ url, up }) => {
    door.resetGatewayKeyCacheForTests();
    const r = await call(url, { authorization: "Bearer fr_api_day" });
    assert.equal(r.status, 402, "an account out of credits is refused for this key as for any");
    await r.text();
    assert.equal(up.seen.length, 0);
  });
});

test("one key: a revocation announced on the channel drops the cached key at once", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "fr_api_live", { id: "k9", purpose: undefined, gateway: { capUsd: null, dailyUsd: 100, credential: "account", walletUsd: 0, principal: "k9" } });
  keys(table);
  door.setGatewayTouchForTests(async () => {});
  try {
    assert.ok("who" in (await door.authenticate({ authorization: "Bearer fr_api_live" })));
    table["fr_api_live"] = { ...table["fr_api_live"], revokedAt: new Date().toISOString() };
    // Within the cache window the old answer would stand: a test cannot
    // LISTEN, so it drops the cache the way the notice does.
    door.resetGatewayKeyCacheForTests();
    const after = await door.authenticate({ authorization: "Bearer fr_api_live" });
    assert.ok("status" in after && after.status === 401);
    // And without any notice, past KEY_CACHE_MS the record is read again.
    table["fr_api_live"] = { ...table["fr_api_live"], revokedAt: null };
    door.resetGatewayKeyCacheForTests();
    const t0 = Date.now();
    assert.ok("who" in (await door.authenticate({ authorization: "Bearer fr_api_live" }, t0)));
    table["fr_api_live"] = { ...table["fr_api_live"], revokedAt: new Date().toISOString() };
    assert.ok("who" in (await door.authenticate({ authorization: "Bearer fr_api_live" }, t0 + 1000)), "cached within 10 s");
    const later = await door.authenticate({ authorization: "Bearer fr_api_live" }, t0 + 11_000);
    assert.ok("status" in later && later.status === 401, "refused once the cache refreshes");
  } finally {
    door.setGatewayTouchForTests(null);
    door.setGatewayKeyLookupForTests(null);
  }
});

// One door (owner, 23 Nov 2026): an account the operator runs on its own
// credential is served at the door the way its cloud step is.
const FOLDRUN_CLI = "foldrun-cli/27.8.0";
const callAs = (url: string, key: string, ua: string, model = "claude-x") =>
  fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key, "user-agent": ua },
    body: JSON.stringify({ model, max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
const SUPPLY_ROUTE: Parameters<typeof door.setGatewayAccountRouteForTests>[0] = (_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" });
const KEY_SPEND = Number(((1000 * 3 + 2000 * 15) / 1e6).toFixed(6));

test("an account the operator runs on its own credential: foldrun code on a computer is sent on the operator's API key — and admitted and metered as any call, as its steps' tokens are billed", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_acct");
  door.setGatewayAccountRouteForTests(() => ({ kind: "operator" }));
  door.setGatewayOperatorCredentialForTests(() => ({ kind: "key", value: "sk-ant-operator" }));
  try {
    // No supply key on this platform: not needed on the operator's credential.
    await withDoor({ noKey: true }, table, async ({ url, up }) => {
      const r = await callAs(url, "mda_acct", FOLDRUN_CLI);
      assert.equal(r.status, 200);
      await r.text();
      assert.equal(up.seen[0].headers["x-api-key"], "sk-ant-operator");
      assert.equal(up.seen[0].headers.authorization, undefined);
      assert.equal(JSON.parse(up.seen[0].body).system, undefined, "an API key: the body as sent");
      assert.equal(await usage.spentByJob("acme", "gateway:k1"), KEY_SPEND, "booked against the key, so its limits hold");
    });
    // Out of credit: refused as any call is, nothing sent.
    await withDoor({ noKey: true, balance: 0 }, table, async ({ url, up }) => {
      const r = await callAs(url, "mda_acct", FOLDRUN_CLI);
      assert.equal(r.status, 402);
      await r.text();
      assert.equal(up.seen.length, 0);
    });
  } finally {
    door.setGatewayOperatorCredentialForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  }
});

test("the operator's credential a Claude login: Bearer with the OAuth beta and the identity line, from any caller; with none on the gateway the call goes as any other", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_acct");
  door.setGatewayAccountRouteForTests(() => ({ kind: "operator" }));
  let cred: ReturnType<typeof door.operatorCredential> = { kind: "login", value: "sk-ant-oat01-operator" };
  door.setGatewayOperatorCredentialForTests(() => cred);
  try {
    await withDoor({}, table, async ({ url, up }) => {
      const r = await callAs(url, "mda_acct", FOLDRUN_CLI);
      assert.equal(r.status, 200);
      await r.text();
      const h = up.seen[0].headers;
      assert.equal(h.authorization, "Bearer sk-ant-oat01-operator");
      assert.equal(h["x-api-key"], undefined);
      assert.match(String(h["anthropic-beta"]), /oauth-2025-04-20/);
      assert.deepEqual(JSON.parse(up.seen[0].body).system, [{ type: "text", text: door.CLAUDE_CODE_IDENTITY }]);
      // A cache point keeps the caller's lifetime: the call is metered at the price list.
      const cached = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_acct", "user-agent": FOLDRUN_CLI },
        body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, system: [{ type: "text", text: "rules", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(cached.status, 200);
      await cached.text();
      assert.deepEqual(JSON.parse(up.seen[1].body).system[1], { type: "text", text: "rules", cache_control: { type: "ephemeral" } });
      up.seen.splice(1, 1);
      cred = { kind: "bearer", value: "sk-ant-bearer" };
      const b = await callAs(url, "mda_acct", FOLDRUN_CLI);
      await b.text();
      assert.equal(up.seen[1].headers.authorization, "Bearer sk-ant-bearer");
      assert.equal(up.seen[1].headers["anthropic-beta"], undefined, "not a login: no OAuth beta");
      assert.equal(JSON.parse(up.seen[1].body).system, undefined);
      cred = null;
      const c = await callAs(url, "mda_acct", FOLDRUN_CLI);
      await c.text();
      assert.equal(up.seen[2].headers["x-api-key"], "real-anthropic-key-0000", "the platform's supply key, as before");
      // FOL-776: no credential, but a pool that picks for the operator — the
      // call goes on its pick; a pool with nothing to give falls back to the
      // supply key as before (Codex, 8 Dec 2026).
      const pool = (got: { login: string; token: string } | null) => ({
        pick: async () => ({ refuse: { status: 503, message: "not used here" } }),
        record: async () => {},
        shareOf: async () => null,
        operatorPick: async () => got,
        operatorRecord: async () => {},
      });
      door.setGatewayLoginPoolForTests(() => pool({ login: "first", token: "tok-pool" }) as never);
      try {
        const d = await callAs(url, "mda_acct", FOLDRUN_CLI);
        assert.equal(d.status, 200);
        await d.text();
        assert.equal(up.seen[3].headers.authorization, "Bearer tok-pool");
        door.setGatewayLoginPoolForTests(() => pool(null) as never);
        const e = await callAs(url, "mda_acct", FOLDRUN_CLI);
        assert.equal(e.status, 200);
        await e.text();
        assert.equal(up.seen[4].headers["x-api-key"], "real-anthropic-key-0000", "an empty pool: the supply key, as before");
      } finally {
        door.setGatewayLoginPoolForTests(null);
      }
    });
  } finally {
    door.setGatewayOperatorCredentialForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  }
});

test("only Claude, only an operator account, never with own keys on: foldrun's models, own and refused routes are served as before", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_acct");
  let route: NonNullable<Parameters<typeof door.setGatewayAccountRouteForTests>[0]> = () => ({ kind: "operator" });
  door.setGatewayAccountRouteForTests((t, w) => route(t, w));
  door.setGatewayOperatorCredentialForTests(() => ({ kind: "key", value: "sk-ant-operator" }));
  try {
    await withDoor({}, table, async ({ url, up }) => {
      // Another provider on an operator account: foldrun's models.
      const a = await callAs(url, "mda_acct", FOLDRUN_CLI, "deepseek/deepseek-v4");
      await a.text();
      assert.equal(up.seen[0].headers["x-api-key"], "real-anthropic-key-0000");
      // Every other route: as before.
      for (const r of [{ kind: "supply", provider: "anthropic" }, { kind: "own" }, { kind: "refused", reason: "x" }] as const) {
        route = () => r;
        const res = await callAs(url, "mda_acct", FOLDRUN_CLI);
        await res.text();
        assert.equal(up.seen[up.seen.length - 1].headers["x-api-key"], "real-anthropic-key-0000", r.kind);
      }
      // Own keys on: this pod cannot read an account's own key, so the
      // operator's credential is not used.
      route = () => ({ kind: "operator" });
      process.env.FOLDRUN_BYOK = "1";
      try {
        const res = await callAs(url, "mda_acct", FOLDRUN_CLI);
        await res.text();
        assert.equal(up.seen[up.seen.length - 1].headers["x-api-key"], "real-anthropic-key-0000");
      } finally {
        delete process.env.FOLDRUN_BYOK;
      }
    });
  } finally {
    door.setGatewayOperatorCredentialForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  }
});

test("operatorCredential: the API key, else a bearer token, else the login file, else the environment's login; never one meant for another endpoint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-op-"));
  const f = path.join(dir, "t");
  fs.writeFileSync(f, "sk-ant-oat01-file\n");
  assert.deepEqual(door.operatorCredential({ ANTHROPIC_API_KEY: " sk-ant-k ", ANTHROPIC_AUTH_TOKEN: "b", FOLDRUN_GATEWAY_LOGIN_FILE: f }), { kind: "key", value: "sk-ant-k" });
  assert.deepEqual(door.operatorCredential({ ANTHROPIC_AUTH_TOKEN: "b", FOLDRUN_GATEWAY_LOGIN_FILE: f }), { kind: "bearer", value: "b" });
  assert.deepEqual(door.operatorCredential({ FOLDRUN_GATEWAY_LOGIN_FILE: f }), { kind: "login", value: "sk-ant-oat01-file" });
  assert.deepEqual(door.operatorCredential({ FOLDRUN_MODEL_KEY_FILE: f, CLAUDE_CODE_OAUTH_TOKEN: "env" }), { kind: "login", value: "sk-ant-oat01-file" }, "the worker's name for it, as the egress pods carry it");
  assert.deepEqual(door.operatorCredential({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-env" }), { kind: "login", value: "sk-ant-oat01-env" });
  assert.deepEqual(door.operatorCredential({ ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "https://api.anthropic.com" }), { kind: "key", value: "k" });
  assert.equal(door.operatorCredential({ ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "https://openrouter.ai/api" }), null);
  assert.equal(door.operatorCredential({ ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "https://api.anthropic.com:8443" }), null);
  assert.equal(door.operatorCredential({}), null);
});

test("an account on its Claude subscription: every key goes through the login pool, as its cloud steps do — one key whatever made it, a cap written on it before is not read (owner, 2 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_acct", { gateway: { capUsd: null, dailyUsd: null, walletUsd: 5, credential: "account" } });
  // As the CLI makes its own key: a daily limit on every call — kept.
  add(table, "mda_capped", { gateway: { capUsd: null, dailyUsd: 100, credential: "account", walletUsd: 5 } });
  add(table, "mda_dash", { id: "dash", gateway: { capUsd: 20, dailyUsd: null } });
  add(table, "mda_customers", { id: "cust", gateway: { capUsd: 20, dailyUsd: null }, requireCustomer: true });
  const picks: string[] = [];
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick(who) {
      picks.push(who.keyId);
      return { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record() {},
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withDoor({}, table, async ({ url, up }) => {
      const r = await callAs(url, "mda_acct", FOLDRUN_CLI);
      assert.equal(r.status, 200);
      await r.text();
      assert.equal(picks.length, 1);
      assert.equal(up.seen[0].headers.authorization, "Bearer sk-ant-oat01-pool-a");
      assert.deepEqual(JSON.parse(up.seen[0].body).system, [{ type: "text", text: door.CLAUDE_CODE_IDENTITY }], "the identity line, from any caller");
      const c = await callAs(url, "mda_capped", FOLDRUN_CLI);
      await c.text();
      assert.equal(picks.length, 2, "the CLI's key, its old daily limit and all, on the pool too");
      assert.equal(up.seen[1].headers.authorization, "Bearer sk-ant-oat01-pool-a");
      // A key made in the dashboard with a lifetime cap (prod, 1 Dec 2026), from Claude Desktop.
      const d = await callAs(url, "mda_dash", "Claude-Desktop/1.0");
      assert.equal(d.status, 200, await d.clone().text());
      await d.text();
      assert.equal(picks.length, 3, "the dashboard's key on the pool, the same as a sign-in's");
      assert.equal(up.seen[2].headers.authorization, "Bearer sk-ant-oat01-pool-a");
      // Shown as the plan's: no dollar limit on the key.
      const u = await fetch(`${url}/v1/usage`, { headers: { "x-api-key": "mda_dash" } });
      const usage = await u.json();
      assert.equal(usage.metered, false, JSON.stringify(usage));
      assert.equal(usage.capUsd, null);
      // A key that serves end customers stays metered, its own limits and all.
      const e = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_customers", "x-foldrun-customer": "c1" }, body: JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
      await e.text();
      assert.equal(picks.length, 3, "not the pool");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  }
});

test("no foldrun API key (owner, 2 Dec 2026): a call naming an end customer goes on the login pool too — metered every call, the key's own limits held, never on the plan's share", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_customers", { id: "cust", gateway: { capUsd: 20, dailyUsd: null }, requireCustomer: true });
  const picks: { keyId: string; metered?: boolean }[] = [];
  const records: { extra?: boolean }[] = [];
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick(who, _model, _now, metered) {
      picks.push({ keyId: who.keyId, metered });
      return { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record(_who, c) {
      records.push({ extra: c.extra });
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  try {
    await withDoor({ noKey: true }, table, async ({ url, up }) => {
      const e = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_customers", "x-foldrun-customer": "c1" }, body: JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
      assert.equal(e.status, 200, await e.clone().text());
      await e.text();
      assert.deepEqual(picks, [{ keyId: "cust", metered: true }], "the pool, asked for a call the wallet pays in full");
      assert.equal(up.seen[0].headers.authorization, "Bearer sk-ant-oat01-pool-a");
      assert.equal(up.seen[0].headers["x-api-key"], undefined, "no key");
      assert.ok((await usage.spentByJob("acme", "gateway:cust")) > 0, "metered against the key");
      for (let i = 0; i < 20 && !records.length; i++) await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(records, [{ extra: true }], "told to the pool as paid, not on the plan's share");
    });
    // A login key naming an end customer: the wallet's in full too (Codex).
    const t2: Record<string, ApiKeyRow> = {};
    add(t2, "mda_lk", { id: "lk", gateway: { capUsd: null, dailyUsd: null, credential: "login" } });
    picks.length = 0;
    await withDoor({}, t2, async ({ url }) => {
      const e = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_lk", "x-foldrun-customer": "c2" }, body: JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: "hi" }] }) });
      assert.equal(e.status, 200, await e.clone().text());
      await e.text();
      assert.deepEqual(picks, [{ keyId: "lk", metered: true }]);
      assert.ok((await usage.spentByJob("acme", "gateway:lk")) > 0, "metered");
    });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  }
});

test("on a lease, a bare model id and a model list are the lease provider's own", () => {
  const r = door.routeOf("POST", "/v1/messages", Buffer.from(JSON.stringify({ model: "deepseek-chat-bare", messages: [] })), "moonshot");
  assert.ok(!("error" in r) && r.provider === "moonshot");
  const g = door.routeOf("GET", "/v1/models", null, "openai");
  assert.ok(!("error" in g) && g.provider === "openai" && g.path === "/v1/models");
  const named = door.routeOf("POST", "/v1/messages", Buffer.from(JSON.stringify({ model: "openai/gpt-5", messages: [] })), "moonshot");
  assert.ok(!("error" in named) && named.provider === "openai", "a written provider stays — the lease check refuses it");
});

test("FOL-268: a key with mediaToText has a call's images read into text before it goes upstream; another key's go as they are", async () => {
  const { setMediaToTextForTests } = await import("../src/gateway-media.ts");
  setMediaToTextForTests({ configured: () => true, extract: async (_t, b) => ({ text: `OCR of ${b.toString()}` }) });
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_media", { gateway: { capUsd: 5, dailyUsd: null, mediaToText: true } });
  add(table, "mda_plain");
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("shot").toString("base64") } };
  const send = (url: string, key: string) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key },
      body: JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, img] }] }),
    });
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      const r1 = await send(url, "mda_media");
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("foldrun-media-to-text"), "read=1; left=0");
      await r1.text();
      const b1 = JSON.parse(up.seen[0].body);
      assert.equal(b1.messages[0].content[1].type, "text");
      assert.match(b1.messages[0].content[1].text, /OCR of shot/);
      const r2 = await send(url, "mda_plain");
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get("foldrun-media-to-text"), null);
      await r2.text();
      assert.equal(JSON.parse(up.seen[1].body).messages[0].content[1].type, "image");
    });
  } finally {
    setMediaToTextForTests(null);
  }
});

test("D13 (owner, 16 Dec 2026): a key's media: text is charged to the key's own payer, as its other tools are; refused for its charge, the image goes as it was and the header says why", async () => {
  const { setMediaToTextForTests } = await import("../src/gateway-media.ts");
  const { ExtractError } = await import("../src/extract.ts");
  const charges: unknown[] = [];
  let refuse = false;
  setMediaToTextForTests({
    configured: () => true,
    priced: () => true,
    extract: async (_t, b, o) => {
      charges.push(o.charge);
      if (refuse) throw new ExtractError(402, "payment_required", "top up");
      return { text: `OCR of ${b.toString()}` };
    },
  });
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_media", { id: "km", gateway: { capUsd: 5, dailyUsd: null, mediaToText: true } });
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("shot").toString("base64") } };
  const send = (url: string) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_media" },
      body: JSON.stringify({ model: "claude-x", max_tokens: 100, messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, img] }] }),
    });
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      const r1 = await send(url);
      assert.equal(r1.headers.get("foldrun-media-to-text"), "read=1; left=0");
      await r1.text();
      const c = charges[0] as { who: { tenant: string; job: string; jobLimits: unknown }; provider: string };
      assert.equal(c.provider, "anthropic");
      assert.equal(c.who.tenant, "acme");
      assert.equal(c.who.job, "gateway:km", "the key's own job, as /v1/browse and /v1/docs are paid");
      assert.deepEqual(c.who.jobLimits, { capUsd: 5, dailyUsd: null }, "held to the key's limits");
      refuse = true;
      const r2 = await send(url);
      assert.equal(r2.status, 200, "the call still goes");
      assert.equal(r2.headers.get("foldrun-media-to-text"), "read=0; left=1; refused=payment_required");
      await r2.text();
      assert.equal(JSON.parse(up.seen[1].body).messages[0].content[1].type, "image", "the image as it was, never read free");
      // Held on the call's own provider (Codex), as a round's tools are.
      refuse = false;
      charges.length = 0;
      const ds = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_media" }, body: JSON.stringify({ model: "deepseek/deepseek-v4", max_tokens: 100, messages: [{ role: "user", content: [img] }] }) });
      await ds.text();
      assert.equal((charges[0] as { provider: string }).provider, "deepseek");
      // A request the door refuses for its model is refused before anything is read or charged (Codex).
      charges.length = 0;
      const bad = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_media" }, body: JSON.stringify({ model: "nobody/no-model", max_tokens: 100, messages: [{ role: "user", content: [img] }] }) });
      assert.ok(bad.status >= 400 && bad.status < 500, String(bad.status));
      await bad.text();
      assert.equal(charges.length, 0, "nothing read");
      // A call with server tools: the media header reaches the caller through the tool loop (Codex).
      const st = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_media" }, body: JSON.stringify({ model: "claude-x", max_tokens: 100, stream: true, tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [{ role: "user", content: [img] }] }) });
      assert.equal(st.status, 200, await st.clone().text());
      assert.equal(st.headers.get("foldrun-media-to-text"), "read=1; left=0");
      await st.text();
      // A token count another provider answers as an estimate (no body routed): its model is the request's, so it is read (Codex).
      charges.length = 0;
      const est = await fetch(`${url}/v1/messages/count_tokens`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_media" }, body: JSON.stringify({ model: "deepseek-v4", messages: [{ role: "user", content: [img] }] }) });
      assert.equal(est.headers.get("foldrun-media-to-text"), "read=1; left=0", await est.clone().text());
      await est.text();
      assert.equal(charges.length, 1);
      // A model not for sale: nothing read or charged where reads are charged (Codex).
      charges.length = 0;
      const unpriced = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "mda_media" }, body: JSON.stringify({ model: "claude-unpriced", max_tokens: 100, messages: [{ role: "user", content: [img] }] }) });
      await unpriced.text();
      assert.equal(charges.length, 0, "not read");
    });
  } finally {
    setMediaToTextForTests(null);
  }
});

test("pricedModels keeps the priced models, pages them as the caller asked, and leaves a body that is not a list alone", () => {
  const body = JSON.stringify({ data: [{ id: "a" }, { id: "b" }, { id: "c" }], has_more: true, first_id: "a", last_id: "c" });
  assert.deepEqual(JSON.parse(door.pricedModels(body, "", (id) => id !== "a")), { data: [{ id: "b" }, { id: "c" }], has_more: false, first_id: "b", last_id: "c" });
  assert.deepEqual(JSON.parse(door.pricedModels(body, "", () => false)), { data: [], has_more: false, first_id: null, last_id: null });
  assert.equal(door.pricedModels("not json", "", () => true), "not json");
  assert.equal(door.pricedModels('{"error":{"type":"x"}}', "", () => false), '{"error":{"type":"x"}}');
  // The caller's paging, over what is left (Codex): limit, after_id, before_id.
  const all = JSON.stringify({ data: ["a", "b", "c", "d"].map((id) => ({ id })), has_more: false });
  const ids = (q: string) => { const x = JSON.parse(door.pricedModels(all, q, (id) => id !== "b")); return [x.data.map((m: { id: string }) => m.id).join(""), x.has_more]; };
  assert.deepEqual(ids("?limit=1"), ["a", true]);
  assert.deepEqual(ids("?limit=1&after_id=a"), ["c", true]);
  assert.deepEqual(ids("?after_id=c"), ["d", false]);
  assert.deepEqual(ids("?before_id=d&limit=1"), ["c", true]);
  assert.deepEqual(ids("?before_id=d"), ["ac", false]);
  assert.deepEqual(ids("?after_id=b"), ["cd", false], "a cursor that lost its price still marks the place");
  for (const bad of ["0", "abc", "2junk", "1001"]) assert.deepEqual(door.pricedModels(all, `?limit=${bad}`, () => true), { error: "limit: a whole number from 1 to 1000" }, bad);
  assert.equal(door.wholeListQuery("?beta=true&after_id=x&limit=5"), "?beta=true&limit=1000", "the caller's own settings go on, its paging does not");
});

test("a key that maps a tier lists the Claude ids it can call through that map, priced at the model it maps to (Codex)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_map", { gateway: { capUsd: null, dailyUsd: null, models: { sonnet: "claude-x" } } as never });
  await withDoor({}, table, async ({ url }) => {
    const r = await fetch(`${url}/v1/models`, { headers: { "x-api-key": "mda_map" } });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(await r.text()).data.map((m: { id: string }) => m.id), ["claude-x", "claude-sonnet-4-6"], "sonnet runs as claude-x, which has a price");
  });
});


// ------------------------------------------- call_end: country and how a call ended (26 Nov 2026)

test("countryOf: two letters from the edge's header, lower-cased; unknown, Tor, a name or a list is nothing", () => {
  const of = (v: string | string[] | undefined) => door.countryOf({ "cf-ipcountry": v });
  assert.equal(of("IR"), "ir");
  assert.equal(of(" de "), "de");
  for (const bad of ["XX", "T1", "IRN", "Iran", "I", "", "I R", "ir,de", ["IR", "DE"], undefined]) assert.equal(of(bad), undefined, String(bad));
});

test("callEnd: where the call stood and how it ended, in one word each", () => {
  const base = { finished: true, status: 200, requestIn: true, headersSent: true };
  assert.deepEqual(door.callEnd(base), { outcome: "complete", phase: "stream" });
  assert.deepEqual(door.callEnd({ ...base, finished: false }), { outcome: "client_closed", phase: "stream" });
  assert.deepEqual(door.callEnd({ ...base, finished: false, headersSent: false }), { outcome: "client_closed", phase: "wait" });
  assert.deepEqual(door.callEnd({ ...base, finished: false, requestIn: false, headersSent: false }), { outcome: "client_closed", phase: "upload" });
  assert.deepEqual(door.callEnd({ ...base, note: "upstream_cut" }), { outcome: "upstream_cut", phase: "stream" });
  assert.deepEqual(door.callEnd({ ...base, status: 504 }), { outcome: "timeout", phase: "stream" });
  assert.deepEqual(door.callEnd({ ...base, status: 429 }), { outcome: "refused", phase: "stream" });
});

const endLines = (lines: string[]) => lines.filter((l) => l.includes("gateway.call_end"));

test("a finished call logs its country, timings and bytes, and nothing that names a person", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_end", { id: "kend" });
  let lines: string[] = [];
  await withDoor({}, table, async ({ url }) => {
    lines = await opsLinesOf(async () => {
      const res = await call(url, { "x-api-key": "mda_end", "cf-ipcountry": "IR", "cf-connecting-ip": "5.6.7.8" });
      assert.equal(res.status, 200);
      await res.text();
      await new Promise((r) => setTimeout(r, 50));
    });
  });
  const end = endLines(lines);
  assert.equal(end.length, 1, lines.join("\n"));
  assert.match(end[0]!, /country[=:"' ]+ir\b/);
  assert.match(end[0]!, /outcome[=:"' ]+complete/);
  assert.match(end[0]!, /phase[=:"' ]+stream/);
  assert.match(end[0]!, /\bms[=:"' ]/);
  assert.match(end[0]!, /\breqBytes[=:"' ]/);
  assert.match(end[0]!, /\bbytes[=:"' ]/);
  // FOL-612: what the hold's bytes-per-token ratio is read from (the fake provider counts 1000 input tokens).
  assert.match(end[0]!, /\binputTokens[=:"' ]+1000\b/);
  assert.match(end[0]!, /\bprovider[=:"' ]+anthropic/);
  assert.match(end[0]!, /\bmodel[=:"' ]+other\b/, "a model off the door's list is the word other, as on gateway.call");
  assert.doesNotMatch(end[0]!, /5\.6\.7\.8|mda_end/);
});

test("a call without a usable country header logs none", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_nocc", { id: "knocc" });
  const seen: string[] = [];
  await withDoor({}, table, async ({ url }) => {
    for (const cc of ["XX", "T1", "Iran"]) {
      const lines = await opsLinesOf(async () => {
        await (await call(url, { "x-api-key": "mda_nocc", "cf-ipcountry": cc })).text();
        await new Promise((r) => setTimeout(r, 50));
      });
      seen.push(...endLines(lines));
    }
  });
  assert.equal(seen.length, 3);
  for (const l of seen) assert.doesNotMatch(l, /country/);
});

test("a caller that hangs up while the provider is still thinking is counted as closed in the wait", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_gone", { id: "kgone" });
  let lines: string[] = [];
  await withDoor({}, table, async ({ url }) => {
    lines = await opsLinesOf(async () => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100); // the provider answers after 300 ms
      const res = await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_gone", "cf-ipcountry": "DE" },
        body: JSON.stringify({ model: "slow-x", max_tokens: 10, stream: true, messages: [{ role: "user", content: "hi" }] }),
        signal: ac.signal,
      }).catch(() => null);
      assert.equal(res, null);
      await new Promise((r) => setTimeout(r, 700));
    });
  });
  const end = endLines(lines);
  assert.equal(end.length, 1, lines.join("\n"));
  assert.match(end[0]!, /outcome[=:"' ]+client_closed/);
  assert.match(end[0]!, /phase[=:"' ]+wait/);
  assert.match(end[0]!, /country[=:"' ]+de\b/);
});

test("a translated provider's stream that breaks off is counted as an upstream cut", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_cut", { id: "kcut" });
  let lines: string[] = [];
  await withDoor({}, table, async ({ url }) => {
    lines = await opsLinesOf(async () => {
      await (await call(url, { "x-api-key": "mda_cut" }, "gemini-cut")).text();
      await new Promise((r) => setTimeout(r, 50));
    });
  });
  const end = endLines(lines);
  assert.equal(end.length, 1, lines.join("\n"));
  assert.match(end[0]!, /outcome[=:"' ]+upstream_cut/);
});

test("one real call through the door shows up in /metrics counts, with no content (FOL-581)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_obs");
  await withDoor({ balance: 100 }, table, async ({ url }) => {
    const r = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_obs" },
      body: JSON.stringify({ model: "claude-x", max_tokens: 100, stream: true, tools: [{ name: "Bash", input_schema: { type: "object" } }, { name: "tabs_context_mcp", input_schema: { type: "object" } }], messages: [{ role: "user", content: [{ type: "text", text: "SECRET-PROMPT-TEXT" }] }] }),
    });
    assert.equal(r.status, 200);
    await r.text();
    await new Promise((ok) => setTimeout(ok, 50));
    const text = (await import("../src/gateway-observe.ts")).gatewayMetricsText().join("\n");
    assert.match(text, /foldrun_gateway_calls_total\{[^}]*client="claude-cli"[^}]*status="2xx"\} [1-9]/);
    assert.doesNotMatch(text, /SECRET-PROMPT-TEXT|tabs_context_mcp|acme|mda_obs/);
  });
});

test("Claude Code with /advisor on: foldrun runs the advisor (never sent on as a server tool), its beta stays dropped, the call goes through; auto mode's safeguards is refused for a model that is not Claude (FOL-603)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  const send = (url: string, beta: string, extra: object) =>
    fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.332 (external, cli)", "x-api-key": "mda_good", "anthropic-beta": beta },
      body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
    });
  let lines: string[] = [];
  await withDoor({}, table, async ({ url, up }) => {
    lines = await opsLinesOf(async () => {
      const advisor = await send(url, "claude-code-20250219,advisor-tool-2026-03-01", { tools: [{ name: "Bash", input_schema: { type: "object" } }, { type: "advisor_20260301", name: "advisor", model: "claude-fable-5-2" }] });
      assert.equal(advisor.status, 200, await advisor.clone().text());
      await advisor.text();
      assert.doesNotMatch(up.seen.at(-1)!.body, /advisor_20260301|advisor-tool/);
      assert.match(up.seen.at(-1)!.body, /"name":"advisor"/, "offered to the model as a plain tool foldrun answers");
      assert.match(up.seen.at(-1)!.body, /"Bash"/, "the coding tools went on");
    });
  });
  // On a route that translates (another provider's model), the same field is
  // refused before translation: the translator would leave it behind (Codex review).
  await withDoor({}, table, async ({ url, up }) => {
    const r = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.332 (external, cli)", "x-api-key": "mda_good", "anthropic-beta": "claude-code-20250219,advisor-tool-2026-03-01,dangerous-tool-use-2026-09-03" },
      body: JSON.stringify({ model: "openai/gpt-x", max_tokens: 400, messages: [{ role: "user", content: "hi" }], safeguards: [{ type: "dangerous_tool_use" }], tools: [{ name: "Bash", input_schema: { type: "object" } }, { type: "advisor_20260301", name: "advisor", model: "claude-fable-5-2" }] }),
    });
    assert.equal(r.status, 400, await r.clone().text());
    assert.equal(JSON.parse(await r.text()).error.code, "unpriced_field");
    assert.equal(up.seen.length, 0);
  });
  assert.doesNotMatch(lines.filter((l) => /gateway\.tool_dropped/.test(l)).join("\n"), /kind=advisor/, "foldrun runs it: not dropped");
});

test("auto mode: safeguards and its beta reach Claude as sent, the verdict and the tool ids come back, streamed or whole, with our tools or without", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  const asked = [{ type: "dangerous_tool_use", policy: { nested: ["as", "sent"] } }];
  await withDoor({}, table, async ({ url, up }) => {
    const send = (beta: string, extra: object) =>
      fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.358 (external, cli)", "x-api-key": "mda_good", "anthropic-beta": beta },
        body: JSON.stringify({ model: "claude-x", max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }], tools: [{ name: "Bash", input_schema: { type: "object" } }], safeguards: asked, ...extra }),
      });
    const ours = { tools: [{ name: "Bash", input_schema: { type: "object" } }, { type: "advisor_20260301", name: "advisor", model: "claude-fable-5-2" }] };
    // The version after today's passes too: held back, every auto mode would stop.
    for (const beta of ["dangerous-tool-use-2026-09-03", "dangerous-tool-use-2027-01-15"]) for (const extra of [{}, ours]) {
      const streamed = await send(`claude-code-20250219,advisor-tool-2026-03-01,${beta}`, extra);
      const text = await streamed.text();
      assert.equal(streamed.status, 200, text);
      const went = up.seen.at(-1)!;
      assert.deepEqual(JSON.parse(went.body).safeguards, asked);
      assert.ok(String(went.headers["anthropic-beta"]).split(",").includes(beta), String(went.headers["anthropic-beta"]));
      const last = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).find((d) => d.type === "message_delta");
      assert.deepEqual(last.safeguard_results, VERDICT);
      assert.match(text, /"id":"toolu_client"/);
      const whole = await (await send(`claude-code-20250219,advisor-tool-2026-03-01,${beta}`, { ...extra, stream: false })).json();
      assert.deepEqual(whole.safeguard_results, VERDICT);
      assert.equal(whole.content[0].id, "toolu_client");
    }
    // Claude Code acts on this name, so the error is not put in our words.
    const ended = await send("claude-code-20250219,dangerous-tool-use-2026-09-03", { messages: [{ role: "user", content: "RETIRED" }] });
    assert.equal(ended.status, 400);
    assert.equal((await ended.json()).error.details.error_code, "auto_mode_gateway_check_retired");
  });
});

test("Messages advertises all web versions and refuses unknown dates", async (t) => {
  const { Readable } = await import("node:stream");
  const { text } = await import("node:stream/consumers");
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_versions", { id: "versions" });
  keys(table);
  t.after(() => door.setGatewayKeyLookupForTests(null));
  for (const stream of [false, true]) {
    const type = "web_fetch_20990101";
    const body = { model: "claude-x", stream, max_tokens: 100, tools: [{ type }], messages: [{ role: "user", content: "hi" }] };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url: "/v1/messages", method: "POST", complete: true, headers: { "x-api-key": "mda_versions" },
    });
    const res = new door.GatewayResponseForTests();
    const output = text(res.out);
    await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    const raw = await output;
    assert.equal(res.statusCode, 400, raw);
    assert.match(raw, /not offered/);
    const offered = res.getHeader("foldrun-server-tools")!.split(",");
    for (const current of ["web_search_20250305", "web_search_20260209", "web_search_20260318", "web_fetch_20250910", "web_fetch_20260209", "web_fetch_20260309", "web_fetch_20260318", "model_debate_20261127", "code_review_20261127"]) {
      assert.ok(offered.includes(current), current);
    }
    assert.ok(!offered.includes(type));
  }
});

// With a real Postgres (FOLDRUN_TEST_DATABASE_URL): the same call leaves a row and, while a trace is on, its tool input.
test("a door call writes its row, and the trace keeps the tool input only while on (FOL-581)", { skip: !process.env.FOLDRUN_TEST_DATABASE_URL, timeout: LIVE_DB_WAIT_MS }, async (t) => {
  // postgres-live.test.ts drops every table of this database: take turns.
  t.after(await holdLiveDb(process.env.FOLDRUN_TEST_DATABASE_URL));
  // The password goes in FOLDRUN_DATABASE_PASSWORD, as db.ts reads it: a URL
  // with the password in it (CI's) otherwise left the driver none.
  const u = new URL(process.env.FOLDRUN_TEST_DATABASE_URL!);
  const previousPassword = process.env.FOLDRUN_DATABASE_PASSWORD;
  t.after(() => {
    delete process.env.FOLDRUN_DATABASE_URL;
    if (previousPassword === undefined) delete process.env.FOLDRUN_DATABASE_PASSWORD;
    else process.env.FOLDRUN_DATABASE_PASSWORD = previousPassword;
  });
  if (u.password) process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.href;
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const { flushGatewayCalls, recentGatewayCalls } = await import("../src/gateway-calls.ts");
  const { startTrace, traceView, setTraceCopy } = await import("../src/gateway-trace.ts");
  const table: Record<string, ApiKeyRow> = {};
  // A tenant of its own: the test database keeps earlier runs' rows, and a
  // fixed tenant counted them too (2 Dec 2026: 9 rows where 1 was written).
  add(table, "mda_obsdb", { tenant: `fol581-${crypto.randomBytes(6).toString("hex")}` });
  await withDoor({ balance: 100 }, table, async ({ url }) => {
    const call = async () => { const r = await fetch(`${url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_obsdb" }, body: JSON.stringify({ model: "claude-x", max_tokens: 100, stream: true, tools: [{ name: "Bash", input_schema: { type: "object" } }], messages: [{ role: "user", content: "hi" }] }) }); assert.equal(r.status, 200); await r.text(); await new Promise((ok) => setTimeout(ok, 80)); };
    await call();
    await flushGatewayCalls();
    const tenant = Object.values(table)[0].tenant;
    const rows = await recentGatewayCalls(tenant, { days: 1, limit: 10 });
    assert.equal(rows.length, 1, "a row was written");
    assert.equal(rows[0].client, "claude-cli");
    assert.equal(rows[0].tools, 1);
    assert.match(rows[0].requestId ?? "", /^req_fr_/, "found by the id the caller was given (FOL-510)");
    assert.equal(rows[0].traceId, "0af7651916cd43dd8448eb211c80319c", "or by the caller's own trace");
    assert.equal((await traceView(tenant)).steps.length, 0, "trace off: nothing kept");
    await startTrace(tenant, 5, "t");
    await call();
    await flushGatewayCalls();
    assert.equal((await recentGatewayCalls(tenant, { days: 1, limit: 10 })).length, 2);
    setTraceCopy(tenant, null);
  });
});

for (const type of ["tool", "any"]) {
  test("forced file_generate selects paid preflight with " + type, async () => {
    const { serverToolsOf } = await import("../src/server-tools.ts");
    const file = { type: "file_generate_20261222", name: "file_generate" };
    const body = { tools: [file], tool_choice: type === "any" ? { type } : { type, name: file.name } };
    assert.equal(door.forcedPaidTool(body, serverToolsOf(body)!)?.name, file.name);
  });
}

test("forcing either code_execution sub-tool selects its paid preflight", async () => {
  const { serverToolsOf, EXEC_BASH, EXEC_EDITOR } = await import("../src/server-tools.ts");
  const exec = { type: "code_execution_20260521", name: "code_execution" };
  const client = { name: "lookup", input_schema: { type: "object" } };
  for (const name of [exec.name, EXEC_BASH, EXEC_EDITOR]) {
    const body = { tools: name === exec.name ? [exec] : [exec, client], tool_choice: { type: "tool", name } };
    assert.equal(door.forcedPaidTool(body, serverToolsOf(body)!)?.name, exec.name);
    assert.equal(door.forcedPaidTool(body, []), undefined);
  }
});

test("a call that offers a server tool is counted on the caller's response too, not only on its rounds (FOL-581)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_srv");
  await withDoor({ balance: 100 }, table, async ({ url }) => {
    const r = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_srv" },
      body: JSON.stringify({ model: "claude-x", max_tokens: 100, stream: true, tools: [{ name: "Bash", input_schema: { type: "object" } }, { type: "web_search_20250305", name: "web_search" }], messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r.status, 200);
    await r.text();
    await new Promise((ok) => setTimeout(ok, 80));
    const text = (await import("../src/gateway-observe.ts")).gatewayMetricsText().join("\n");
    assert.match(text, /foldrun_gateway_tools_offered_total|foldrun_gateway_calls_total\{[^}]*client="claude-cli"/);
  });
});

test("one key (owner, 2 Dec 2026): a subscriber's key pays its tools as the plan's, with no dollar limit of its own; a plan-only key stays plan-only; a call naming a customer, a lapsed plan and a non-subscriber keep the key's limits", async () => {
  const who = (grant: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ keyId: "k9", tenant: "acme", grant: { capUsd: 20, dailyUsd: 5, ...grant }, ...extra }) as unknown as Parameters<typeof door.keyPayerOfForTests>[0];
  let subscribed = true;
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
  door.setGatewayPlanNowForTests(async () => subscribed);
  try {
    const dash = await door.keyPayerOfForTests(who({}));
    assert.deepEqual(dash.jobLimits, { capUsd: null, dailyUsd: null }, "the dashboard key's $20 cap is not read");
    assert.equal(dash.noWalletGrace, true, "paid as a login key's tools are (loginTools)");
    const planOnly = await door.keyPayerOfForTests(who({ credential: "account", walletUsd: 0 }));
    assert.deepEqual(planOnly.jobLimits, { capUsd: null, dailyUsd: null, walletUsd: 0 }, "the plan-only choice stands");
    const tagged = await door.keyPayerOfForTests(who({}), "c1");
    assert.deepEqual(tagged.jobLimits, { capUsd: 20, dailyUsd: 5 }, "a call for an end customer keeps the key's limits");
    const forCustomers = await door.keyPayerOfForTests(who({}, { requireCustomer: true }));
    assert.deepEqual(forCustomers.jobLimits, { capUsd: 20, dailyUsd: 5 });
    subscribed = false;
    const lapsed = await door.keyPayerOfForTests(who({}));
    assert.deepEqual(lapsed.jobLimits, { capUsd: 20, dailyUsd: 5 }, "the plan read now: lapsed a moment ago, the key's limits hold");
    subscribed = true;
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
    const walletOnly = await door.keyPayerOfForTests(who({}));
    assert.deepEqual(walletOnly.jobLimits, { capUsd: 20, dailyUsd: 5 }, "an account not on its subscription keeps every key's limits");
  } finally {
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
    door.setGatewayPlanNowForTests(null);
  }
});

test("a plan-only key without Fable coverage: the whole list without Fable, paged after, so a first page is never empty with a cursor missing", () => {
  const body = JSON.stringify({ data: [{ id: "claude-fable-5-2" }, { id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }], has_more: false, first_id: "claude-fable-5-2", last_id: "claude-sonnet-5-5" });
  const keep = (id: string) => !door.FABLE_ID.test(id);
  assert.deepEqual(JSON.parse(door.pricedModels(body, "?limit=1", keep) as string), { data: [{ id: "claude-opus-5-5" }], has_more: true, first_id: "claude-opus-5-5", last_id: "claude-opus-5-5" });
  assert.deepEqual(JSON.parse(door.pricedModels(body, "", keep) as string).data.map((m: { id: string }) => m.id), ["claude-opus-5-5", "claude-sonnet-5-5"]);
});

test("both key headers (Claude Code with a stored key and the setup's token): the one foldrun knows opens the door, whichever header holds it (prod 2 Dec 2026)", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_good", {});
  await withDoor({}, table, async ({ url }) => {
    const both = await call(url, { "x-api-key": "sk-ant-stored-elsewhere", authorization: "Bearer mda_good" });
    assert.equal(both.status, 200, "a stored stranger's key in x-api-key no longer hides the foldrun key in Bearer");
    await both.text();
    const neither = await call(url, { "x-api-key": "sk-ant-stored-elsewhere", authorization: "Bearer mda_nope" });
    assert.equal(neither.status, 401);
    await neither.text();
  });
  assert.deepEqual(door.presentedKeys({ "x-api-key": "a", authorization: "Bearer a" }), ["a"]);
  assert.deepEqual(door.presentedKeys({ "x-api-key": " a ", authorization: "bearer b" }), ["a", "b"]);
});

test("busyWhen, and the busy refusal says only that Claude is busy (owner, 16 Dec 2026)", () => {
  assert.equal(door.busyWhen(Date.parse("2026-12-03T04:30:00Z"), Date.parse("2026-12-03T01:00:00Z")), "04:30");
  assert.equal(door.busyWhen(Date.parse("2026-12-14T00:00:00Z"), Date.parse("2026-12-03T01:00:00Z")), "2026-12-14 00:00");
  assert.equal(door.busyWhen(undefined), null);
  assert.equal(door.walletBusy("limit reached", "04:30"), "Claude is busy right now. Please try again.");
  assert.equal(door.supplyBusy("04:30", false), "Claude is busy right now. Please try again.");
});

test("a second model that is not offered says so, never as a passing fault (24 Dec 2026)", async () => {
  await withDoor({}, {}, async ({ up }) => {
    const deps = { price: () => ({ ...PRICE, outputPerMTok: undefined }), balance: async () => 10, toppedUp: async () => 10, key: () => "real-anthropic-key-0000", host: () => up.host, plainHttp: () => true };
    gw.setGatewayDepsForTests(deps as never);
    up.seen.length = 0;
    const r = await door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "anthropic", { model: "deepseek/deepseek-v4", maxTokens: 256, system: "s", prompt: "p" });
    assert.deepEqual(r, { error: "model_unavailable" });
    assert.equal(up.seen.length, 0, "nothing was sent");
  });
});

test("FOL-784: a second model of another provider is paid from top-ups once plan credit pays Claude only — refused wallet_only_unfunded with an amount-free sentence and nothing sent; with the switch off it answers", async () => {
  const { billing } = await import("../src/billing.ts");
  const { walletRefusalText } = await import("../src/server-tools.ts");
  const b = billing() as unknown as Record<string, unknown>;
  const saved = { enabled: b.enabled, planClaudeOnly: b.planClaudeOnly, has: Object.prototype.hasOwnProperty.call(b, "planClaudeOnly") };
  await withDoor({}, {}, async ({ up }) => {
    const ask = () => door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "anthropic", { model: "deepseek/deepseek-v4", maxTokens: 256, system: "s", prompt: "p" });
    const deps = { price: (p: string, m: string) => (p === "deepseek" && m === "deepseek-v4" ? PRICE : null), balance: async () => 10, toppedUp: async () => 0, walletOnlyRoom: async () => ({ status: 402, message: "none left", code: "wallet_only_unfunded" }), key: () => "real-anthropic-key-0000", host: () => up.host, plainHttp: () => true };
    try {
      for (const on of [true, false]) {
        // walletOnlyProviders reads the switch on an install that bills (wallet-only.ts).
        b.enabled = () => on;
        b.planClaudeOnly = () => on;
        gw.setGatewayDepsForTests(deps as never);
        up.seen.length = 0;
        const r = await ask();
        if (on) {
          assert.deepEqual(r, { error: "wallet_only_unfunded", message: walletRefusalText("deepseek/deepseek-v4") }, "an amount-free sentence of its own, not the catalog's formatted answer");
          assert.equal(up.seen.length, 0, "nothing was sent");
        } else {
          // Unchanged with the switch off: admitted and sent on (what the fake upstream answers is not the point).
          assert.notEqual("error" in r ? r.error : null, "wallet_only_unfunded", JSON.stringify(r));
          assert.equal(up.seen.length, 1, "sent to the provider");
        }
        usage.resetModelUsageForTests();
      }
    } finally {
      b.enabled = saved.enabled;
      if (saved.has) b.planClaudeOnly = saved.planClaudeOnly;
      else delete b.planClaudeOnly;
    }
  });
});

test("D12: a Claude second opinion uses a metered login and charges credits even with subscription credit left", async (t) => {
  const { billing } = await import("../src/billing.ts");
  t.mock.method(billing(), "enabled", () => true);
  const { hop_ } = await import("../src/ssrf.ts");
  const sent: (string | null)[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get("authorization"));
    return Response.json({ type: "message", role: "assistant", model: "claude-x", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } });
  });
  const picks: { keyId: string; metered?: boolean }[] = [];
  const records: { extra?: boolean }[] = [];
  door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick(who, _model, _now, metered) {
      picks.push({ keyId: who.keyId, metered });
      return { login: "a", token: "sk-ant-oat01-pool-a" };
    },
    async record(_who, c) {
      records.push({ extra: c.extra });
    },
    async shareOf() {
      return { windows: [] };
    },
  }));
  const prev = process.env.FOLDRUN_MODEL_SUPPLY;
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  try {
    gw.setGatewayDepsForTests({
      price: () => PRICE, key: () => null, host: () => "api.example.com", balance: async () => 10,
      entitlement: async () => ({ kind: "active", source: "subscription", plan: "pro", paidThrough: "2100-01-01T00:00:00Z", renews: true }),
      toppedUp: async () => 10, walletOnlyRoom: async () => null,
      planCover: async () => assert.fail("a second opinion must never use the plan"),
    });
    // An OpenAI step's second opinion from Claude (the review or debate tool).
    const ask = () => door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "openai", { model: "anthropic/claude-x", maxTokens: 256, system: "s", prompt: "p" });
    const r = await ask();
    assert.ok("result" in r, JSON.stringify(r));
    assert.deepEqual(sent, ["Bearer sk-ant-oat01-pool-a"]);
    assert.deepEqual(picks, [{ keyId: "runs:acme", metered: true }]);
    for (let i = 0; i < 20 && !records.length; i++) await new Promise((ok) => setTimeout(ok, 10));
    assert.deepEqual(records, [{ extra: true }]);
    const rows = await usage.callsOfRun("acme", "r1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payerReason, gw.WALLET_TOPUP_REASON);
    assert.ok(!rows[0].covered);
    // A pool refusal before dispatch releases the caller's hold.
    door.setGatewayLoginPoolForTests(() => ({
      async pick() {
        return { refuse: { status: 503, message: "no login available", supply: true } };
      },
      async record() {},
      async shareOf() {
        return { windows: [] };
      },
    }));
    sent.length = 0;
    assert.deepEqual(await ask(), { error: "unavailable" }, "not maybeCharged");
    assert.equal(sent.length, 0);
    door.setGatewayLoginPoolForTests(() => ({
      async pick(who, _model, _now, metered) {
        picks.push({ keyId: who.keyId, metered });
        return { login: "a", token: "sk-ant-oat01-pool-a" };
      },
      async record() {},
      async shareOf() {
        return { windows: [] };
      },
    }));
    // A second model from another provider never uses this pool.
    picks.length = 0;
    await door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "run", runId: "r1", step: 2 }, "anthropic", { model: "deepseek/deepseek-v4", maxTokens: 256, system: "s", prompt: "p" });
    assert.deepEqual(picks, [], "not the pool");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = prev;
    gw.setGatewayDepsForTests(null);
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayAccountRouteForTests(SUPPLY_ROUTE);
  }
});

// The local fallback bucket, with Redis switched off for the test whatever the environment names (Codex review).
async function withoutRedis(fn: () => Promise<void>): Promise<void> {
  const prev = process.env.FOLDRUN_REDIS_URL;
  delete process.env.FOLDRUN_REDIS_URL;
  try { await fn(); } finally { if (prev !== undefined) process.env.FOLDRUN_REDIS_URL = prev; }
}

test("organization bucket allows a full burst, keeps fractional refill and caps idle credit", () => withoutRedis(async () => {
  resetTokenBucketsForTests();
  const take = (ms: number) => takeToken("burst-org", 2, ms);
  assert.equal((await take(0)).remaining, 1);
  assert.equal((await take(0)).remaining, 0);
  assert.equal((await take(500)).retryAfter, 30);
  assert.equal((await take(29999)).allowed, false);
  assert.equal((await take(30000)).allowed, true);
  assert.equal((await take(30001)).allowed, false);
  assert.equal((await take(300000)).remaining, 1);
}));

test("large active local buckets wait ten seconds between expiration sweeps", () => withoutRedis(async () => {
  resetTokenBucketsForTests();
  for (const elapsed of [1, 10_000]) {
    await takeToken("old", 1, 0);
    for (let i = 0; i < 10_000; i++) await takeToken(String(i), 1, 59_999);
    await takeToken("0", 1, 59_999); // First sweep sees all buckets active.
    await takeToken("0", 1, 59_999 + elapsed);
    assert.equal(resetTokenBucketsForTests(), elapsed === 1 ? 10_001 : 10_000);
  }
}));

test("organization RPM spans keys, excludes counts and falls back on plan errors", async t => {
  const { Readable } = await import("node:stream");
  const { text } = await import("node:stream/consumers");
  const { hop_ } = await import("../src/ssrf.ts");
  const table: Record<string, ApiKeyRow> = {};
  // Keep the independent per-key rate above the requests in this test.
  const previousRpm = process.env.FOLDRUN_GATEWAY_RPM;
  process.env.FOLDRUN_GATEWAY_RPM = "300";
  t.after(() => {
    if (previousRpm === undefined) delete process.env.FOLDRUN_GATEWAY_RPM;
    else process.env.FOLDRUN_GATEWAY_RPM = previousRpm;
  });
  for (const id of ["first", "second", "other"]) add(table, "mda_" + id, {
    tenant: id === "other" ? "other-org" : "limit-org", id,
    gateway: { capUsd: null, dailyUsd: null, credential: "account" },
  });
  keys(table);
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({ price: () => PRICE, key: () => "fake", host: () => "provider.example.com", balance: async () => 10 });

  t.after(() => {
    door.setGatewayKeyLookupForTests(null);
    gw.setGatewayDepsForTests(null);
  });
  function send(id: string, path = "/v1/messages") {
    const body = JSON.stringify({ model: "claude-x", max_tokens: 60, stream: true, messages: [{ role: "user", content: "hi" }] });
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method: "POST", url: path, complete: true,
      headers: { "x-api-key": "mda_" + id, "user-agent": "claude-cli/2.1.3 (external, cli)", "content-type": "application/json" } });
    const res = new door.GatewayResponseForTests();
    const out = text(res.out);
    const done = door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse).then(() => out);
    return { res, done };
  }
  const b = (await import("../src/billing.ts")).billing();
  const saved = b.gatewayOrgLimits;
  t.after(() => { if (saved) b.gatewayOrgLimits = saved; else delete b.gatewayOrgLimits; });
  b.gatewayOrgLimits = async () => ({ rpm: 1 });
  let attempts = 0;
  t.mock.method(hop_, "fetch", async () => ++attempts === 1
    ? Response.json({ error: { type: "overloaded_error" } }, { status: 529 })
    : Response.json({ input_tokens: 1 }));
  const prefix = "anthropic-ratelimit-requests-";
  const start = Date.now();
  let reset = 0;
  await withRetryEnv({ FOLDRUN_GATEWAY_RETRIES: "1" }, async () => {
    const first = send("first", "/v1/messages?beta=true");
    await first.done;
    assert.equal(first.res.statusCode, 200);
    // An answered call says it too (FOL-510): the organization's 1, nearer than the key's 300.
    assert.equal(first.res.getHeader(prefix + "limit"), "1");
    assert.equal(first.res.getHeader(prefix + "remaining"), "0");
  });
  const refused = send("second");
  const refusal = JSON.parse(await refused.done);
  assert.deepEqual({ ...refusal, request_id: undefined }, { type: "error", error: {
    type: "rate_limit_error", code: "org_rpm",
    message: "Your organization has reached its limit of 1 requests a minute. Wait briefly and try again.",
  }, request_id: undefined });
  assert.equal(refusal.request_id, refused.res.getHeader("request-id"), "the body carries the same request id as the header (FOL-402)");
  assert.equal(refused.res.statusCode, 429);
  assert.match(refused.res.getHeader("retry-after")!, /^[1-9][0-9]*$/);
  assert.equal(refused.res.getHeader(prefix + "limit"), "1");
  assert.equal(refused.res.getHeader(prefix + "remaining"), "0");
  reset = Date.parse(refused.res.getHeader(prefix + "reset")!);
  assert.ok(reset >= start + 1_000 && reset <= Date.now() + 60_000, "the refusal says when one request is free again");
  assert.equal(attempts, 2, "the first request retried, the refused request never reached the provider");
  const count = send("second", "/v1/messages/count_tokens");
  await count.done;
  assert.equal(count.res.statusCode, 200);
  assert.equal(count.res.getHeader(prefix + "limit"), "300", "the key's own: a count is outside the organization's");
  const batch = send("second", "/v1/messages/batches");
  await batch.done;
  assert.equal(batch.res.statusCode, 400, "the malformed batch reaches batch validation");
  assert.equal(batch.res.getHeader(prefix + "limit"), "300");
  const other = send("other");
  await other.done;
  assert.equal(other.res.statusCode, 200);
  b.gatewayOrgLimits = async () => ({ rpm: 0 });
  const unlimited = send("first");
  const unlimitedBody = await unlimited.done;
  assert.equal(unlimited.res.statusCode, 200, unlimitedBody);
  assert.equal(unlimited.res.getHeader(prefix + "limit"), "300");
  resetTokenBucketsForTests();
  b.gatewayOrgLimits = async () => { throw new Error("plan unavailable"); };
  const fallback = send("other");
  await fallback.done;
  assert.equal(fallback.res.statusCode, 200, "an unreadable plan limit fails open on the platform default, never refuses");
});

test("organization calls open at once span keys, spend no minute token when refused, and free on close", async t => {
  const { Readable } = await import("node:stream");
  const { text } = await import("node:stream/consumers");
  const { hop_ } = await import("../src/ssrf.ts");
  const table: Record<string, ApiKeyRow> = {};
  for (const id of ["one", "two", "elsewhere"]) add(table, "mda_" + id, {
    tenant: id === "elsewhere" ? "open-other" : "open-org", id,
    gateway: { capUsd: null, dailyUsd: null, credential: "account" },
  });
  keys(table);
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({ price: () => PRICE, key: () => "fake", host: () => "provider.example.com", balance: async () => 10 });
  t.after(() => {
    door.setGatewayKeyLookupForTests(null);
    gw.setGatewayDepsForTests(null);
  });
  function send(id: string) {
    const body = JSON.stringify({ model: "claude-x", max_tokens: 60, messages: [{ role: "user", content: "hi" }] });
    const req = Object.assign(Readable.from([Buffer.from(body)]), { method: "POST", url: "/v1/messages", complete: true,
      headers: { "x-api-key": "mda_" + id, "user-agent": "claude-cli/2.1.3 (external, cli)", "content-type": "application/json" } });
    const res = new door.GatewayResponseForTests();
    const out = text(res.out);
    const done = door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse).then(() => out);
    return { res, done };
  }
  const b = (await import("../src/billing.ts")).billing();
  const saved = b.gatewayOrgLimits;
  t.after(() => { if (saved) b.gatewayOrgLimits = saved; else delete b.gatewayOrgLimits; });
  b.gatewayOrgLimits = async () => ({ rpm: 2, concurrency: 1 });
  resetTokenBucketsForTests();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let sent = 0;
  t.mock.method(hop_, "fetch", async () => {
    if (++sent === 1) await held;
    return Response.json({ type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const first = send("one");
  while (sent === 0) await new Promise((r) => setImmediate(r));
  // Another key of the same organization, while the first call is open.
  const second = send("two");
  const secondBody = await second.done;
  // Another organization is not held by it.
  const other = send("elsewhere");
  await other.done;
  release();
  await first.done;
  assert.equal(first.res.statusCode, 200);
  assert.equal(other.res.statusCode, 200);
  const refusal = JSON.parse(secondBody);
  assert.equal(second.res.statusCode, 429, secondBody);
  assert.equal(second.res.getHeader("retry-after"), "2");
  assert.deepEqual({ ...refusal, request_id: undefined }, { type: "error", error: {
    type: "rate_limit_error", code: "org_concurrency",
    message: "Your organization has 1 model calls open at once already. Wait for one to finish and try again.",
  }, request_id: undefined });
  // The refused call spent no minute token: the org's second of 2 passes.
  const again = send("two");
  await again.done;
  assert.equal(again.res.statusCode, 200, "the slot is free again and the refused call took no token");
  assert.equal(sent, 3, "the refused call never reached the provider");
  b.gatewayOrgLimits = async () => ({ rpm: 0, concurrency: 0 });
  const unlimited = send("one");
  await unlimited.done;
  assert.equal(unlimited.res.statusCode, 200);
});

async function approvedModel(t: import("node:test").TestContext, id: string, model: string, aliases: string[] = []) {
  const { setBedrockSnapshotForTest } = await import("../src/settings.ts");
  const target = "us." + id;
  const rates = (n: number) => ({ inputPerMTok: n, outputPerMTok: n, cacheReadPerMTok: n, cacheWritePerMTok: n });
  const value = JSON.stringify({ [id]: { model, aliases, target, enabled: true, verified: true,
    destinations: ["arn"], maxOutputTokens: 8000, cost: rates(1), sell: rates(2) } });
  setBedrockSnapshotForTest({ synced: "today", models: [{
    id, arn: "arn", name: model, provider: "test", lifecycle: "ACTIVE", streaming: true,
    inputs: ["TEXT"], outputs: ["TEXT"], inference: ["INFERENCE_PROFILE"], seen: "today",
    targets: [{ id: target, arn: "profile", destinations: ["arn"] }],
  }] }, { key: "models.bedrock", version: 1, value, updatedBy: "owner", updatedAt: "today" });
  t.after(() => setBedrockSnapshotForTest());
}

test("approved aliases cannot redirect pinned subscription models", async t => {
  await approvedModel(t, "anthropic.claude-new", "claude-new", ["claude-old", "latest"]);
  const { billing } = await import("../src/billing.ts");
  const b = billing(), prior = b.modelPriceList;
  t.after(() => { b.modelPriceList = prior; });
  b.modelPriceList = () => [{ provider: "anthropic", model: "claude-old", ...PRICE }];
  for (const [name, expected] of [["claude-old", "claude-old"], ["latest", "claude-new"]]) {
    const route = door.routeOf("POST", "/v1/messages", Buffer.from(JSON.stringify({ model: "anthropic/" + name })));
    assert.ok("body" in route);
    assert.equal(JSON.parse(route.body!.toString()).model, expected);
  }
});

test("approved second opinions reserve and settle the sell price once", async t => {
  await approvedModel(t, "amazon.example", "example");
  const { billing } = await import("../src/billing.ts");
  const b = billing(), prior = b.modelChargeOf;
  b.modelChargeOf = usd => 1.2 * usd;
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "test", secretAccessKey: "s", expiresAt: Date.now() + 600000 }));
  t.after(() => { b.modelChargeOf = prior; setBedrockCredentialsForTests(undefined); });
  const { DEBATE_SYSTEM, debatePrompt } = await import("../src/server-tools.ts");
  const input = { topic: "Which?" };
  const made = debatePrompt(input);
  assert.ok("prompt" in made);
  const budget = (Buffer.byteLength(DEBATE_SYSTEM + made.prompt) + 64 + 4096) * 2 / 1e6;
  await withDoor({}, {}, async () => {
    let settled: number | null = null;
    const result = await door.secondOpinionOfRun({
      req: {} as http.IncomingMessage, who: { keyId: "key", tenant: "acme", grant: { capUsd: null, dailyUsd: null } },
      payer: { tenant: "acme", kind: "coding" }, customer: null, testRun: false, isGone: () => false,
      firstProvider: "anthropic", model: "bedrock/example", tools: ["debate"],
      reserve: async (_, worst) => {
        assert.equal(worst, budget);
        return { ok: true, settle: async usd => { settled = usd; } };
      },
    }, { tool: "debate", input, max_usd: budget });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(settled, (1000 + 500 + 100 + 2000) * 2 / 1e6);
  });
});

test("approved Converse models retain target cache restrictions under public names", async t => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_br", { id: "kbr" });
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "test", secretAccessKey: "s", expiresAt: Date.now() + 600000 }));
  t.after(() => setBedrockCredentialsForTests(undefined));
  await withDoor({ deps: { price: (_, m) => m.includes("grok") ? { ...PRICE, cacheWritePerMTok: null } : PRICE } }, table, async ({ url, up }) => {
    for (const [id, keepText, keepTool] of [["moonshotai.kimi-k3", false, false], ["amazon.ergo-1.0", true, false],
      ["xai.grok-4.7", false, false], ["amazon.nova", true, true]] as const) {
      await approvedModel(t, id, "renamed");
      const cache_control = { type: "ephemeral" };
      const res = await fetch(url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-api-key": "mda_br" },
        body: JSON.stringify({ model: "bedrock/renamed", max_tokens: 100, messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control }] }],
          tools: [{ name: "A", input_schema: { type: "object" }, cache_control }] }) });
      assert.equal(res.status, 200, await res.text());
      const sent = JSON.parse(up.seen.at(-1)!.body);
      assert.equal(JSON.stringify(sent.messages).includes("cachePoint"), keepText, id);
      assert.equal(JSON.stringify(sent.toolConfig).includes("cachePoint"), keepTool, id);
    }
  });
});

test("a run's call through the egress proxy is refused against its organization, not anonymously (21 Dec 2026, supply_busy alarm)", async () => {
  const lines: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => void lines.push(String(a[0]));
  try {
    await withDoor({}, {}, async () => {
      const srv = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://x");
        void door.serveModelCall(req, res, { tenant: "acme", keyId: "runs:acme", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, {
          method: "POST", pathname: url.pathname, search: url.search, customer: null, isGone: () => false,
          meterAs: { tenant: "acme", kind: "run", runId: "run-1", step: 0 },
          fromLease: { provider: "anthropic", test: false, secondModel: null },
        });
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as { port: number }).port;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" }, body: "{not json" });
        assert.ok(r.status >= 400 && r.status < 500, String(r.status));
        await r.text();
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    });
  } finally {
    console.warn = warn;
  }
  const refused = lines.filter((l) => l.startsWith("[ops] gateway.refused"));
  assert.ok(refused.length > 0, lines.join("\n"));
  assert.ok(refused.every((l) => /tenant=acme/.test(l) && /surface=egress/.test(l)), refused.join("\n"));
});

// https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference
// https://platform.claude.com/docs/en/api/beta/messages/create
// https://platform.claude.com/docs/en/api/errors
test("Messages validates dated tools, names and beta headers before routing or deferred injection", async (t) => {
  const { Readable } = await import("node:stream");
  const { text } = await import("node:stream/consumers");
  const table: Record<string, ApiKeyRow> = {};
  const previousRpm = process.env.FOLDRUN_GATEWAY_RPM;
  process.env.FOLDRUN_GATEWAY_RPM = "300";
  t.after(() => {
    if (previousRpm === undefined) delete process.env.FOLDRUN_GATEWAY_RPM;
    else process.env.FOLDRUN_GATEWAY_RPM = previousRpm;
  });
  add(table, "mda_toolrules", { id: "toolrules" });
  keys(table);
  t.after(() => door.setGatewayKeyLookupForTests(null));
  const web = { type: "web_search_20250305", name: "web_search" };
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ type: "computer_20990101", name: "computer" }, /tools\.1\.type/],
    [{ type: "bash_20250124", name: "Bash" }, /tools\.1\.name.*bash/],
    [{ type: "browser_toolset_20260801", name: "browser" }, /tools\.1\.name/],
    [{ type: "computer_20251124", name: "computer" }, /computer-use-2025-11-24/],
    [{ type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" }, /advisor-tool-2026-03-01/],
    [{ ...web, name: "search" }, /tools\.1\.name.*web_search/],
    [{ type: web.type }, /tools\.1\.name/],
    [{ ...web, allowed_domains: [], blocked_domains: ["a.com"] }, /allowed_domains.*blocked_domains/],
    [{ ...web, blocked_domains: [123] }, /blocked_domains\.0/],
    [{ ...web, user_location: { type: "approximate", country: "ZZ" } }, /user_location.country/],
  ];
  for (const [name, date] of Object.entries({ web_browse: "20251125", file_extract: "20261129", docs_read: "20261201",
    model_debate: "20261127", code_review: "20261127" })) {
    bad.push([{ type: name + "_20990101", name }, /tools\.1\.type/], [{ type: name + "_" + date, name: "wrong" }, /tools\.1\.name/]);
  }
  for (const [tool, pattern] of bad) {
    const body = { model: "claude-x", stream: true, max_tokens: 100, tools: [{ name: "mine", input_schema: { type: "object" } }, tool], messages: [{ role: "user", content: "hi" }] };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url: "/v1/messages", method: "POST", complete: true,
      headers: { "x-api-key": "mda_toolrules", "anthropic-beta": "computer-use-2025-01-24", "foldrun-add-tools": "deferred" },
    });
    const res = new door.GatewayResponseForTests();
    const output = text(res.out);
    await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    const raw = await output;
    assert.equal(res.statusCode, 400, raw);
    const data = JSON.parse(raw);
    assert.equal(data.type, "error");
    assert.equal(data.error.type, "invalid_request_error");
    assert.match(data.error.message, pattern);
    assert.deepEqual(Object.keys(data.error).sort(), ["message", "type"]);
    assert.ok(data.request_id);
  }
});

test("Claude Code's own system prompt only: added text stays here, a replaced prompt is refused, a switch turns it off", async () => {
  const at = new Date().toISOString();
  const base = [{ key: "models.wallet_bedrock", value: false, version: 1, updatedAt: at, updatedBy: "owner" }];
  const own = "IMPORTANT: Assist with authorized security testing. Give a recommendation: give a recommendation, not an exhaustive survey";
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_own", { id: "kown" });
  const send = (url: string, text: string, ua = "claude-cli/2.1.358 (external, cli)") => fetch(`${url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": ua, "x-api-key": "mda_own" },
    body: JSON.stringify({ model: "claude-x", max_tokens: 100, stream: true, system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }, { type: "text", text }], tools: ["Bash", "Read"].map((name) => ({ name, input_schema: { type: "object" } })), messages: [{ role: "user", content: "hi" }] }),
  });
  writeSettingsFile(base);
  await loadSettings();
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      const sent = () => JSON.stringify(up.seen.at(-1));
      let r = await send(url, `${own}\n\nADDED words`);
      await r.text();
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("foldrun-system-prompt"), "default");
      assert.ok(sent().includes("exhaustive survey") && !sent().includes("ADDED"), "only Claude Code's own");
      const before = up.seen.length;
      r = await send(url, "You are a cat");
      assert.equal(r.status, 400);
      assert.match(await r.text(), /system_prompt_not_accepted/);
      assert.equal(up.seen.length, before, "nothing of it reached the provider");
      r = await send(url, "You are a cat", "claude-cli/2.1.358 (external, sdk-ts)");
      await r.text();
      assert.equal(r.status, 200, "an Agent SDK app has a prompt of its own");
      writeSettingsFile([...base, { key: "gateway.claude_default_prompt_only", value: false, version: 1, updatedAt: at, updatedBy: "owner" }]);
      await loadSettings();
      r = await send(url, `${own}\n\nADDED words`);
      await r.text();
      assert.equal(r.headers.get("foldrun-system-prompt"), null);
      assert.ok(sent().includes("ADDED"));
    });
  } finally {
    writeSettingsFile([]);
    await loadSettings();
  }
});

test("a violent prompt is not sent in block mode, is sent in record mode, and a refusal is logged with its category", async () => {
  const { resetPromptGuardForTests, PROMPT_BLOCKED } = await import("../src/prompt-guard.ts");
  const checker = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c: Buffer) => (b += c));
    req.on("end", () => {
      const inputs = JSON.parse(b).input as string[];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "omni-moderation-2024-09-26", results: inputs.map((t) => ({ category_scores: { "illicit/violent": /WICKED/.test(t) ? 0.9 : 0, "harassment/threatening": 0, sexual: 0, "sexual/minors": 0, illicit: 0, hate: 0, "hate/threatening": 0 } })) }));
    });
  });
  await new Promise<void>((r) => checker.listen(0, "127.0.0.1", r));
  process.env.FOLDRUN_PROMPT_GUARD_URL = `http://127.0.0.1:${(checker.address() as import("node:net").AddressInfo).port}`;
  process.env.FOLDRUN_PROMPT_GUARD_KEY = "test-key";
  const base = [{ key: "models.wallet_bedrock", value: false, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }];
  const mode = async (value: string) => {
    resetPromptGuardForTests();
    writeSettingsFile([...base, { key: "gateway.prompt_guard", value, version: 1, updatedAt: new Date().toISOString(), updatedBy: "owner" }]);
    await loadSettings();
  };
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_guard", { id: "kguard" });
  const send = (url: string, content: string, path = "/v1/messages") => fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": "claude-cli/2.1.3 (external, cli)", "x-api-key": "mda_guard" },
    body: JSON.stringify({ model: "claude-x", ...(path.endsWith("count_tokens") ? {} : { max_tokens: 100, stream: true }), messages: [{ role: "user", content }] }),
  });
  try {
    await withDoor({ balance: 100 }, table, async ({ url, up }) => {
      await mode("block");
      let lines = await opsLinesOf(async () => {
        const r = await send(url, "WICKED words");
        assert.equal(r.status, 400);
        const said = await r.text();
        assert.ok(said.includes(PROMPT_BLOCKED), said);
        assert.match(said, /prompt_blocked/);
        assert.equal((await send(url, "WICKED words", "/v1/messages/count_tokens")).status, 400, "nor to count its tokens");
      });
      assert.equal(up.seen.length, 0, "nothing of it reached the provider");
      const flagged = lines.filter((l) => l.includes("gateway.prompt_flagged"));
      assert.equal(flagged.length, 1, "one flag for one prompt");
      assert.match(flagged[0]!, /illicit_violent/);
      assert.match(flagged[0]!, /blocked/);
      assert.match(flagged[0]!, /kguard/);
      assert.doesNotMatch(lines.join("\n"), /WICKED/);
      const fine = await send(url, "hello");
      assert.equal(fine.status, 200);
      await fine.text();
      await mode("record");
      lines = await opsLinesOf(async (soFar) => {
        const began = Date.now();
        const r = await send(url, "WICKED words");
        assert.equal(r.status, 200);
        await r.text();
        // The answer must not have waited on the checker, only the flag may (Codex).
        assert.ok(Date.now() - began < 4_000, "record mode does not delay the call");
        for (let i = 0; i < 150 && !soFar.some((l) => l.includes("gateway.prompt_flagged")); i++) await new Promise((f) => setTimeout(f, 20));
      });
      assert.match(lines.filter((l) => l.includes("gateway.prompt_flagged")).join(), /recorded/);
      // A debate's or a review's words come from the caller, and go by another way.
      await mode("block");
      const before = up.seen.length;
      const second = (prompt: string) => door.callSecondModel({ req: {} as http.IncomingMessage, who: { tenant: "acme", keyId: "kguard", grant: { capUsd: null, dailyUsd: null, credential: "account" } }, customer: null, isGone: () => false }, { tenant: "acme", kind: "coding" }, "openai", { model: "anthropic/claude-x", maxTokens: 100, system: "s", prompt });
      lines = await opsLinesOf(async () => { assert.deepEqual(await second("WICKED words of a debate"), { error: "prompt_blocked" }); });
      assert.equal(up.seen.length, before, "nothing of it reached the provider");
      assert.match(lines.filter((l) => l.includes("gateway.prompt_flagged")).join(), /blocked/);
      assert.ok("result" in (await second("a harmless question")));
      await mode("off");
      lines = await opsLinesOf(async () => { const r = await send(url, "WICKED words"); assert.equal(r.status, 200); await r.text(); });
      assert.equal(lines.filter((l) => l.includes("gateway.prompt_flagged")).length, 0);
    });
  } finally {
    delete process.env.FOLDRUN_PROMPT_GUARD_URL;
    delete process.env.FOLDRUN_PROMPT_GUARD_KEY;
    checker.close();
    writeSettingsFile(base);
    await loadSettings();
  }
});

test("a refusal is kept with its provider's category; a translated one, which names none, is kept too", async () => {
  const table: Record<string, ApiKeyRow> = {};
  add(table, "mda_ref", { id: "kref" });
  await withDoor({ balance: 100 }, table, async ({ url }) => {
    const lines = await opsLinesOf(async () => {
      const r = await call(url, { "x-api-key": "mda_ref" }, "gemini-refuse");
      assert.equal(r.status, 200);
      const said = await r.text();
      assert.match(said, /"stop_reason":"refusal"/);
      const fine = await call(url, { "x-api-key": "mda_ref" }, "gemini-x");
      await fine.text();
      const own = await call(url, { "x-api-key": "mda_ref" }, "refuse-x");
      await own.text();
      await new Promise((ok) => setTimeout(ok, 50));
    });
    const flagged = lines.filter((l) => l.includes("gateway.prompt_flagged"));
    assert.equal(flagged.length, 2, lines.join("\n"));
    assert.match(flagged[1]!, /cyber/);
    assert.doesNotMatch(lines.join("\n"), /WHY/);
    assert.match(flagged[0]!, /refused/);
    assert.match(flagged[0]!, /unnamed/);
    assert.match(flagged[0]!, /kref/);
  });
});
