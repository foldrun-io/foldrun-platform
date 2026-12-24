// FOLDRUN_TEST_DATABASE_URL selects the disposable Postgres used by the queue suites.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "drizzle-orm";
import pg from "pg";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "message-batches-"));
const batches = await import("../src/message-batches.ts");
const params = (text = "hi") => ({ model: "claude-x", messages: [{ role: "user", content: text }], max_tokens: 12 });
const item = (custom_id: string, p: unknown = params()) => ({ custom_id, params: p });

// Fail the final usage write only for the specified holds. The surrounding
// close transaction must roll back, including its batch metadata changes.
function rejectHoldCloses(t: TestContext, ids: Set<string>) {
  const query = pg.Client.prototype.query;
  const failed: string[] = [];
  const fault = new Error("hold close failed");
  const mock = t.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: [string | { text: string }, unknown[]?]) {
    const statement = typeof args[0] === "string" ? args[0] : args[0].text;
    if (statement.startsWith('update "model_usage" set ') && statement.includes('"status" =')) {
      const id = args[1]?.find((v): v is string => typeof v === "string" && ids.has(v));
      if (id) {
        failed.push(id);
        return Promise.reject(fault);
      }
    }
    return Reflect.apply(query, this, args);
  });
  return { failed, fault, restore: () => mock.mock.restore() };
}

test("custom IDs belong to the envelope and Messages validation belongs to each result", () => {
  for (const id of ["", "spaces here", "x".repeat(65), "🦊"]) assert.throws(() => batches.validateBatch({ requests: [item(id)] }), /custom_id/);
  for (const raw of [{}, { requests: [] }, { requests: [{}] }]) assert.throws(() => batches.validateBatch(raw));
  assert.throws(() => batches.validateBatch({ requests: [item("same"), item("same")] }), /duplicate/);
  const bad = [{ stream: true }, { speed: "fast" }, { max_tokens: 0 }, { fallbacks: [] }, { tools: [{ type: "wait_20261101" }] },
    { messages: [{ content: [{ type: "tool_result", status: "running" }] }] }];
  const rows = batches.validateBatch({ requests: [item("good_-"), ...bad.map((p, i) => item(String(i), { ...params(), ...p }))] });
  assert.equal(rows[0].result, null);
  for (const r of rows.slice(1)) assert.equal(r.result?.error.type, "error");
});

test("batch items require a positive integer max_tokens", () => {
  for (const max_tokens of [undefined, null, 0, -1, 1.5, "12", true]) {
    const [row] = batches.validateBatch({ requests: [item("bad", { ...params(), max_tokens })] });
    assert.equal(row.result?.error.error.type, "invalid_request_error");
    assert.match(row.result.error.error.message, /max_tokens/);
  }
  assert.equal(batches.validateBatch({ requests: [item("one", { ...params(), max_tokens: 1 })] })[0].result, null);
});

test("only foldrun's own refusals wait for room; a provider's 429 still spends a retry", async () => {
  const { catalogError } = await import("../src/error-catalog.ts");
  const says = (message: string, code?: string) => ({ status: 429, body: { type: "error", error: catalogError("rate_limit_error", message, code, 429) } });
  for (const [code, whose] of [["too_many_open", "key"], ["key_rate", "key"], ["customer_rate", "customer"], ["customer_concurrency", "customer"]]) assert.deepEqual(batches.doorHadNoRoom(says("x", code)), { whose, calls: code === "too_many_open" || code === "customer_concurrency" }, code);
  assert.ok(!batches.doorHadNoRoom(says("Rate limit reached for gpt-5.5")), "a translated provider's");
  assert.ok(!batches.doorHadNoRoom(says("x", "not_claude_code")));
  assert.ok(!batches.doorHadNoRoom({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "busy" } } }), "Anthropic's");
  assert.ok(!batches.doorHadNoRoom({ status: 402, body: { type: "error", error: { code: "too_many_open" } } }));
});

test("Messages batches through the HTTP door and competing Postgres workers", { skip: !url && "set FOLDRUN_TEST_DATABASE_URL" }, async t => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  process.env.FOLDRUN_GATEWAY_RETRIES = "0";
  // This file asks more of its keys in a minute than a batch may use of one (half): the limits have tests of their own.
  process.env.FOLDRUN_GATEWAY_RPM = "100000";
  const db = await import("../src/db.ts");
  await db.migrate();
  const orm = db.ormRequired();
  const { insertApiKeyDb, revokeApiKeyDb } = await import("../src/api-keys-db.ts");
  const settings = await import("../src/settings.ts");
  const configure = async (key: string, value: number | null) => {
    const name = "gateway.batch_" + key;
    if (value === null) await orm.execute(sql`DELETE FROM platform_settings WHERE key = ${name} AND updated_by = 'batch-test'`);
    else await orm.execute(sql`INSERT INTO platform_settings (key, value, updated_by) VALUES (${name}, ${String(value)}::jsonb, 'batch-test')`);
    assert.equal(await settings.loadSettings(), true);
  };
  assert.equal(await settings.loadSettings(), true);
  const gw = await import("../src/model-gateway.ts");
  const door = await import("../src/gateway-door.ts");
  const tenant = "batch" + crypto.randomBytes(4).toString("hex");
  const other = tenant + "b";
  const keys = [tenant, other, tenant, tenant].map(() => crypto.randomUUID());
  for (const [i, secret] of keys.entries()) await insertApiKeyDb({
    id: secret.slice(0, 8), hash: crypto.createHash("sha256").update(secret).digest("hex"), prefix: "test", label: "test",
    tenant: i === 1 ? other : tenant, createdAt: new Date().toISOString(), revokedAt: null, role: "viewer",
    workspaces: i === 2 ? ["project"] : null, ...(i === 2 ? {} : { purpose: "gateway" as const }),
    gateway: { dailyUsd: null, capUsd: null, ...(i === 2 ? { credential: "account" as const } : i === 3 ? { credential: "login" as const } : {}) },
  });
  // The hosted build turns wallet inference on Amazon Bedrock on by default
  // (models.wallet_bedrock, 21 Dec 2026): a batch is then a wallet call on
  // Bedrock, claude-x has no Bedrock target and Gemini is refused. This file
  // is the queue's, with the routing the open build has (no such setting),
  // so the hosted lever is set off here: batches go to the provider below.
  if (settings.settingDef("models.wallet_bedrock")) {
    await orm.execute(sql`INSERT INTO platform_settings (key, value, updated_by) VALUES ('models.wallet_bedrock', 'false'::jsonb, 'batch-test')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, version = nextval('platform_settings_version_seq')`);
    assert.equal(await settings.loadSettings(), true);
    assert.equal(settings.walletBedrockEnabled(), false);
  }
  const billing = (await import("../src/billing.ts")).billing();
  const previousPrice = billing.toolPrice;
  billing.toolPrice = () => 0.01;
  t.after(() => { billing.toolPrice = previousPrice; });
  let balance = 100, busy = 0, busyFollowup = 0, searches = 0;
  let geminiKey: string | null = "test-key";
  const signatures: (string | undefined)[] = [];
  const seen: string[] = [];
  const drainReply = Promise.withResolvers<void>();
  const gated: (() => void)[] = [];
  const provider = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const p = JSON.parse(raw);
    if (req.url === "/v1beta/openai/chat/completions") {
      res.setHeader("content-type", "application/json");
      const replay = p.messages.find(m => m.role === "assistant");
      if (replay) {
        signatures.push(replay.tool_calls[0].extra_content?.google?.thought_signature);
        if (p.model === "gemini-search" && signatures.length === 1) {
          res.writeHead(503, { "retry-after": "60" });
          return res.end(JSON.stringify({ error: { message: "busy" } }));
        }
      }
      const tool = p.tools && !replay;
      const message = tool ? { role: "assistant", tool_calls: [{ id: p.model + "_call", type: "function",
        function: { name: "web_search", arguments: JSON.stringify({ query: "news" }) },
        extra_content: { google: { thought_signature: "signed search" } } }] } : { role: "assistant", content: "done" };
      return res.end(JSON.stringify({ model: p.model, choices: [{ message, finish_reason: tool ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    }
    const content = p.messages[0].content;
    const prompt = Array.isArray(content) ? content[0].text : content;
    assert.equal(req.url, prompt === "beta query" ? "/v1/messages?beta=true" : "/v1/messages");
    if (prompt === "media retry") assert.match(content[1].text, /cached extract/);
    seen.push(prompt);
    if (prompt === "native 503" && seen.filter(s => s === prompt).length === 1) {
      res.writeHead(503, { "retry-after": "60", "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "api_error", code: "no_supply_key", message: "provider is busy" } }));
    }
    if (prompt === "shutdown drain") await drainReply.promise;
    if (prompt === "gated") await new Promise<void>(ok => void gated.push(ok));
    res.setHeader("content-type", "application/json");
    if (prompt === "retry second round" && p.messages.length > 1 && !busyFollowup) await delay(60);
    if ((prompt === "media retry" && seen.filter(s => s === prompt).length === 1) || (prompt === "busy" && !busy++) || (prompt === "retry second round" && p.messages.length > 1 && !busyFollowup++) || prompt === "always busy") {
      const limited = prompt === "busy";
      res.writeHead(limited ? 429 : 529, { "retry-after": prompt === "retry second round" ? "600" : "10" });
      return res.end(JSON.stringify({ type: "error", error: { type: limited ? "rate_limit_error" : "overloaded_error", message: "busy" } }));
    }
    if (prompt === "reject unsaved read" || (prompt === "reject second round" && p.messages.length > 1) || (prompt === "media retry" && seen.filter(s => s === prompt).length === 2)) {
      res.writeHead(400);
      return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "provider refused round two" } }));
    }
    const first = p.tools && p.messages.length === 1;
    if (first) assert.equal(p.tools[0].type, undefined);
    const calls = [{ type: "tool_use", id: "toolu_1", name: "web_search", input: { query: "news" } }];
    if (first && p.tools.some(tool => tool.name === "advisor")) calls.push({ type: "tool_use", id: "toolu_2", name: "advisor", input: {} });
    res.end(JSON.stringify({ id: "msg_fake", type: "message", role: "assistant", model: p.model,
      content: first ? calls : [{ type: "text", text: prompt === "echo\0" ? prompt : "done" }],
      stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 100, output_tokens: 10 } }));
  });
  await new Promise<void>(ok => provider.listen(0, "127.0.0.1", ok));
  const d = await door.startGatewayDoor(0);
  const base = `http://127.0.0.1:${d.port}`;
  process.env.FOLDRUN_GATEWAY_URL = base;
  const root = base + "/v1/messages/batches";
  const configureDoor = (worker: typeof door) => {
    worker.setGatewayAccountRouteForTests((_t, want) => want ? { kind: "supply", provider: want.provider } : { kind: "operator" });
    worker.setServerToolRunnersForTests(() => ({ search: async () => { searches++; return { results: [], via: "test" }; }, fetchPage: async () => ({ error: "unavailable" }) }));
  };
  configureDoor(door);
  gw.setGatewayDepsForTests({ price: () => ({ version: 1, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 }),
    balance: async () => balance, key: p => p === "gemini" ? geminiKey : "test-key", host: () => `127.0.0.1:${(provider.address() as { port: number }).port}`, plainHttp: () => true });
  t.after(async () => {
    await orm.execute(sql`DELETE FROM platform_settings WHERE updated_by = 'batch-test'`);
    await d.close();
    provider.close();
    await orm.execute(sql`DELETE FROM message_batches WHERE tenant IN (${tenant}, ${other})`);
    await orm.execute(sql`DELETE FROM api_keys WHERE tenant IN (${tenant}, ${other})`);
    await (await import("../src/pg-listen.ts")).stopListening();
    await db.resetPool();
  });
  const request = (method: string, suffix = "", data?: unknown, i = 0, userAgent = "claude-cli/2.1.3 (external, cli)") => fetch(root + suffix, {
    method, headers: { "user-agent": userAgent, "x-api-key": keys[i], "content-type": "application/json", "anthropic-version": "2023-06-01" },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
  });
  const create = async (items: ReturnType<typeof item>[], i = 0) => {
    const r = await request("POST", "", { requests: items }, i);
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    return b;
  };
  const poll = () => batches.tickMessageBatches(60000, door.runBatchMessage);
  // A poll that has also finished its settling pass. The poll itself waits one second for it and moves on, so on a slow
  // machine a charge or receipt landed after the assertion, or in the next test. An earlier pass still going would
  // make this poll skip its own, so that one ends first.
  const tick = async () => {
    const settled = () => until(async () => batches.batchMaintenanceRunning(), running => !running);
    await settled();
    await poll();
    await settled();
  };
  const get = (id: string, keyIndex = 0) => request("GET", "/" + id, undefined, keyIndex).then(r => r.json());
  async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, timeout = 15000) {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      assert.ok(Date.now() < end, JSON.stringify(value));
      await delay(15);
    }
  }
  // Waits on the batch's row, then reads it once through the door. Asking the door every 15 ms spent the key's 300
  // requests a minute whenever the machine was slow: every later request here was then a 429, however batches behaved.
  const ended = async (id: string, keyIndex = 0) => {
    await until(async () => (await orm.execute(sql`SELECT ended_at FROM message_batches WHERE id = ${id}`)).rows[0]?.ended_at ?? null, Boolean);
    const b = await get(id, keyIndex);
    assert.equal(b.processing_status, "ended", JSON.stringify(b));
    return b;
  };
  const results = async (id: string) => {
    const r = await request("GET", `/${id}/results`);
    assert.equal(r.headers.get("content-type"), "application/binary");
    return Object.fromEntries((await r.text()).trimEnd().split("\n").map(line => { const v = JSON.parse(line); return [v.custom_id, v.result]; }));
  };
  const spend = async () => Number((await orm.execute(sql`SELECT coalesce(sum(cost_usd),0) AS n FROM model_usage WHERE tenant = ${tenant} AND status <> 'open'`)).rows[0].n);
  await t.test("the pending index serves claim order without sorting", async () => {
    const migration = fs.readFileSync(new URL("../drizzle/0114_message_batches.sql", import.meta.url), "utf8");
    const index = migration.split("--> statement-breakpoint").find(stmt => stmt.includes('CREATE INDEX "message_batch_pending_idx"'));
    assert.ok(index);
    await orm.transaction(async tx => {
      await tx.execute(sql`CREATE TEMP TABLE message_batch_requests (LIKE public.message_batch_requests) ON COMMIT DROP`);
      await tx.execute(sql.raw(index));
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await tx.execute(sql`EXPLAIN SELECT custom_id FROM message_batch_requests
        WHERE batch_id = 'batch' AND state = 'pending' AND (retry_at IS NULL OR retry_at <= now()) ORDER BY custom_id LIMIT 1`);
      const steps = plan.rows.map(row => row["QUERY PLAN"]).join("\n");
      assert.match(steps, /Index Only Scan using message_batch_pending_idx/);
      assert.doesNotMatch(steps, /Sort/);
    });
  });

  await t.test("create, list, tenant scope, result download and deletion", async () => {
    const b = await create([item("ok"), item("bad", { stream: true })]);
    assert.match(b.id, /^msgbatch_/);
    assert.equal(b.results_url, null);
    assert.equal(b.archived_at, null);
    assert.equal(Date.parse(b.expires_at) - Date.parse(b.created_at), 86400_000);
    assert.equal((await request("GET", "/" + b.id, undefined, 2)).status, 200);
    for (const [method, suffix] of [["GET", ""], ["POST", "/cancel"], ["DELETE", ""], ["GET", "/results"]]) {
      assert.equal((await request(method, "/" + b.id + suffix, undefined, 1)).status, 404);
    }
    assert.equal((await (await request("GET", "", undefined, 1)).json()).data.length, 0);
    assert.equal((await request("DELETE", "/" + b.id)).status, 400);
    assert.equal((await request("GET", "/" + b.id + "/results")).status, 400);
    const page = await (await request("GET")).json();
    assert.deepEqual([page.first_id, page.last_id, page.has_more], [b.id, b.id, false]);
    await tick();
    const final = await ended(b.id);
    assert.deepEqual(final.request_counts, { processing: 0, succeeded: 1, errored: 1, canceled: 0, expired: 0 });
    assert.equal(final.archived_at, null);
    assert.equal(final.results_url, root + "/" + b.id + "/results");
    const lines = await results(b.id);
    assert.equal(lines.ok.message.content[0].text, "done");
    assert.equal(lines.bad.error.error.type, "invalid_request_error");
    await tick();
    assert.equal(await spend(), 0.00045);
    assert.deepEqual(await (await request("DELETE", "/" + b.id)).json(), { id: b.id, type: "message_batch_deleted" });
    assert.equal((await get(b.id)).type, "error");
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}`)).rowCount, 0);
  });

  await t.test("result links follow the caller's gateway front on retrieval and listing", async t => {
    const front = "https://dbatch123.cloudfront.net";
    const previousFront = process.env.FOLDRUN_IRAN_API_URL;
    process.env.FOLDRUN_IRAN_API_URL = front;
    t.after(() => { if (previousFront === undefined) delete process.env.FOLDRUN_IRAN_API_URL; else process.env.FOLDRUN_IRAN_API_URL = previousFront; });
    const b = await create([item("invalid", { stream: true })]);
    const suffix = `/v1/messages/batches/${b.id}/results`;
    const headers = { "x-api-key": keys[0], "x-foldrun-front": "ir" };
    assert.equal((await get(b.id)).results_url, base + suffix);
    assert.equal((await (await fetch(root + "/" + b.id, { headers })).json()).results_url, front + suffix);
    const page = await (await fetch(root, { headers })).json();
    assert.equal(page.data.find(row => row.id === b.id).results_url, front + suffix);
    const previousHosts = process.env.FOLDRUN_CLOUDAGENT_HOSTS;
    process.env.FOLDRUN_CLOUDAGENT_HOSTS = "127.0.0.1";
    t.after(() => { if (previousHosts === undefined) delete process.env.FOLDRUN_CLOUDAGENT_HOSTS; else process.env.FOLDRUN_CLOUDAGENT_HOSTS = previousHosts; });
    assert.equal((await (await fetch(root + "/" + b.id, { headers })).json()).results_url, base + suffix);
  });

  await t.test("result links retain the public mount after the proxy strips it", async t => {
    t.after(() => { process.env.FOLDRUN_GATEWAY_URL = base; });
    const b = await create([item("invalid", { stream: true })]);
    const suffix = `/v1/messages/batches/${b.id}/results`;
    const headers = { "x-api-key": keys[0], "x-forwarded-prefix": "/gateway/" };
    process.env.FOLDRUN_GATEWAY_URL = base + "/gateway/";
    assert.equal((await (await fetch(root + "/" + b.id, { headers })).json()).results_url, base + "/gateway" + suffix);
    delete process.env.FOLDRUN_GATEWAY_URL;
    const page = await (await fetch(root, { headers })).json();
    assert.equal(page.data.find(row => row.id === b.id).results_url, base + "/gateway" + suffix);
    assert.equal((await get(b.id)).results_url, base + suffix);
  });

  await t.test("a short queued login request gets the client refusal even when it resembles a Desktop probe", async () => {
    const response = await request("POST", "", { requests: [item("short", params("hello"))] }, 3, "Claude Desktop");
    assert.equal(response.status, 200);
    const b = await response.json();
    await tick();
    assert.equal((await ended(b.id)).request_counts.errored, 1);
    assert.equal((await results(b.id)).short.error.error.code, "not_claude_code");
  });

  await t.test("batch dispatch replays the allowed Messages query", async () => {
    const r = await request("POST", "?extra=drop&beta=true", { requests: [item("beta", params("beta query"))] });
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal((await batches.getBatch(tenant, b.id)).search, "?beta=true");
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
  });

  await t.test("a transient submitting-key read retries before any provider call", async t => {
    const prompt = "admission read outage";
    const b = await create([item("db", params(prompt))]);
    const response = Promise.withResolvers<Awaited<ReturnType<typeof door.runBatchMessage>>>();
    await batches.tickMessageBatches(60000, async (w, signal) => {
      const pooler = Object.assign(new Error("server login has been failing, cached error: connect failed"), { code: "08P01" });
      const read = t.mock.method(orm, "select", () => { throw new Error("Failed query", { cause: pooler }); }, { times: 1 });
      try {
        const reply = await door.runBatchMessage(w, signal);
        response.resolve(reply);
        return reply;
      } finally { read.mock.restore(); }
    });
    const reply = await response.promise;
    assert.equal(reply.status, 503);
    assert.equal(reply.retryAfter, "5");
    await until(() => orm.execute(sql`SELECT state, busy_retries FROM message_batch_requests WHERE batch_id = ${b.id}`),
      r => r.rows[0].state === "pending" && r.rows[0].busy_retries === 1);
    assert.equal(seen.includes(prompt), false);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    assert.equal(seen.filter(p => p === prompt).length, 1);
  });

  await t.test("a pooler wait timeout retries the result write after a successful dispatch", async t => {
    const b = await create([item("ok")]);
    const respond = Promise.withResolvers<void>();
    let calls = 0;
    await batches.tickMessageBatches(60000, async () => {
      calls++;
      await respond.promise;
      return { status: 200, body: { type: "message", id: "msg_once" } };
    });
    const write = t.mock.method(orm, "transaction", () => { throw new Error("query_wait_timeout"); }, { times: 1 });
    respond.resolve();
    await until(async () => batches.activeBatchCalls(), count => count === 0);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(calls, 1);
    assert.equal((await get(b.id)).request_counts.succeeded, 1);
    assert.equal((await results(b.id)).ok.message.id, "msg_once");
  });

  await t.test("limits apply before creation and cursor pages stay newest first", async () => {
    await configure("max_bytes", 48);
    assert.equal((await request("POST", "", { requests: [item("long")] })).status, 413);
    await configure("max_bytes", null);
    await configure("max_requests", 1);
    assert.equal((await request("POST", "", { requests: [item("1"), item("2")] })).status, 400);
    await configure("max_requests", null);
    await configure("in_progress_per_team", 1);
    const both = await Promise.all([0, 1].map(() => request("POST", "", { requests: [item("1")] })));
    assert.deepEqual(both.map(r => r.status).sort(), [200, 429]);
    const a = await both.find(r => r.ok)!.json();
    await request("POST", "/" + a.id + "/cancel");
    const b = await create([item("2")]);
    await request("POST", "/" + b.id + "/cancel");
    const list = async (query: string) => (await request("GET", query)).json();
    assert.equal((await list("?limit=1")).has_more, true);
    assert.equal((await list("?after_id=" + b.id)).first_id, a.id);
    assert.equal((await list("?before_id=" + a.id)).first_id, b.id);
    assert.equal((await request("GET", "?limit=0")).status, 400);
    await configure("in_progress_per_team", null);
  });

  await t.test("canceling 10,000 suspended requests releases their holds and queues only their recorded logins", async t => {
    const n = 10_000;
    const b = await create(Array.from({ length: n }, (_, i) => item(String(i))));
    const prefix = b.id + "/";
    t.after(async () => {
      await orm.execute(sql`DELETE FROM model_usage WHERE starts_with(id, ${prefix})`);
      await orm.execute(sql`DELETE FROM message_batch_login_settlements WHERE starts_with(attempt, ${prefix})`);
    });
    await orm.execute(sql`UPDATE message_batch_requests SET attempts = 1, attempt = ${prefix} || custom_id,
      login_usage = CASE custom_id::int % 3 WHEN 0 THEN jsonb_build_array(jsonb_build_object('round', custom_id))
        WHEN 1 THEN '[]'::jsonb END WHERE batch_id = ${b.id}`);
    await orm.execute(sql`INSERT INTO model_usage (id, tenant, day, kind, provider, model, cost_usd, status, price_version, batch_attempt)
      SELECT attempt, ${tenant}, '2026-12-01', 'assistant', 'test', 'test', 0, 'open', 1, attempt
      FROM message_batch_requests WHERE batch_id = ${b.id}`);
    await orm.execute(sql`UPDATE model_usage SET provider = 'foldrun', model = 'tool:extract', batch_artifact_saved = (id = ${prefix + "0"}),
      batch_outcome = '{"estimated":true,"costUsd":0.1}' WHERE id IN (${prefix + "0"}, ${prefix + "1"})`);
    let cancel!: ReturnType<typeof batches.cancelBatch>;
    await orm.transaction(async t => {
      await t.execute(sql`SELECT 1 FROM message_batches WHERE id = ${b.id} FOR UPDATE`);
      cancel = batches.cancelBatch(tenant, b.id);
      await until(() => t.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`), r => !!r.rowCount);
    });
    const ended = await cancel;
    assert.equal(ended.counts.canceled, n);
    assert.ok(ended.endedAt!.getTime() >= ended.cancelInitiatedAt!.getTime());
    assert.equal((await orm.execute(sql`SELECT count(*)::int AS n FROM model_usage
      WHERE starts_with(id, ${prefix}) AND batch_billable = false`)).rows[0].n, n - 1);
    assert.equal((await orm.execute(sql`SELECT batch_billable FROM model_usage WHERE id = ${prefix + "0"}`)).rows[0].batch_billable, true);
    assert.equal((await orm.execute(sql`SELECT count(*)::int AS n FROM message_batch_login_settlements
      WHERE starts_with(attempt, ${prefix}) AND NOT billable AND attempt = ${prefix} || (uses->0->>'round')`)).rows[0].n, Math.ceil(n / 3));
    assert.equal((await orm.execute(sql`SELECT count(*)::int AS n FROM message_batch_login_settlements
      WHERE starts_with(attempt, ${prefix})`)).rows[0].n, Math.ceil(n / 3));
  });

  await t.test("busy calls wait for a later tick and exhausted retries retain the door error", async () => {
    await configure("retries", 1);
    const b = await create([item("retry", params("busy")), item("final", params("always busy"))]);
    await tick();
    await until(async () => (await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} AND retry_at > now() AND state = 'pending'`)).rowCount, n => n === 2);
    await tick();
    assert.equal(seen.filter(x => x === "busy").length, 1);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    await ended(b.id);
    const lines = await results(b.id);
    assert.equal(lines.retry.type, "succeeded");
    assert.equal(lines.final.error.error.message, "Claude is busy right now. Please try again.");
    await configure("retries", null);
  });

  await t.test("an item the door had no room for waits as long as it takes: no retry spent, never errored, charged once", async t => {
    await configure("retries", 1);
    t.after(() => configure("retries", null));
    const previous = process.env.FOLDRUN_GATEWAY_RPM;
    const room = () => { if (previous === undefined) delete process.env.FOLDRUN_GATEWAY_RPM; else process.env.FOLDRUN_GATEWAY_RPM = previous; };
    t.after(room);
    await tick();
    const before = await spend();
    const b = await create([item("no-room", params("room at last"))]);
    const row = async () => (await orm.execute(sql`SELECT state, attempts, busy_retries, retry_at > now() AS later FROM message_batch_requests WHERE batch_id = ${b.id}`)).rows[0];
    // The key's own minute is full (its owner polls, or calls directly): the door turns the item away, more times than it has retries.
    process.env.FOLDRUN_GATEWAY_RPM = "1";
    for (let i = 0; i < 4; i++) {
      batches.heldBack.clear();
      await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
      await tick();
      await until(async () => batches.activeBatchCalls(), n => n === 0);
      assert.deepEqual(await row(), { state: "pending", attempts: i + 1, busy_retries: 0, later: true }, `refusal ${i + 1}`);
    }
    assert.ok(!seen.includes("room at last"), "nothing was sent");
    room();
    batches.heldBack.clear();
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    assert.equal(seen.filter(x => x === "room at last").length, 1, "sent once");
    await tick();
    assert.equal(Number((await until(spend, n => n > before) - before).toFixed(6)), 0.00045, "charged once");
  });

  await t.test("a full key: its batch's items are held back, count no request, leave the claims to others and half of the room to its own calls", async t => {
    const { rateLimit, rateLimitPeek, rateLimitReset } = await import("../src/cache.ts");
    const keyId = keys[0].slice(0, 8);
    const env = { ...process.env };
    const open: { release: () => Promise<void> }[] = [];
    const roomy = () => { for (const k of ["FOLDRUN_GATEWAY_RPM", "FOLDRUN_GATEWAY_CONCURRENCY"]) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; };
    t.after(async () => { roomy(); batches.heldBack.clear(); for (const s of open) await s.release(); await configure("concurrency_per_team", null); });
    await configure("concurrency_per_team", 8);
    await tick();
    const mine = await create(Array.from({ length: 12 }, (_, i) => item("many" + String(i).padStart(2, "0"))));
    const theirs = await create([item("x1"), item("x2")], 1);
    await rateLimitReset(`gw:${keyId}`);
    const used = async () => 1000 - (await rateLimitPeek(`gw:${keyId}`, 1000, 60)).remaining;
    const refusals = async () => Number((await orm.execute(sql`SELECT sum(attempts) AS n FROM message_batch_requests WHERE batch_id = ${mine.id}`)).rows[0].n);
    const direct = () => fetch(base + "/v1/messages", { method: "POST", headers: { "x-api-key": keys[0], "content-type": "application/json" }, body: JSON.stringify(params("direct call")) }).then(async r => { await r.text(); return r.status; });
    const idle = () => until(async () => batches.activeBatchCalls(), n => n === 0);
    process.env.FOLDRUN_GATEWAY_CONCURRENCY = "2";
    for (let i = 0; i < 2; i++) open.push(await door.takeSlot(keyId, 2));
    assert.ok(open.every(s => "ok" in s && s.ok));
    // One claim at a time, as an install whose places are all taken but one: the older batch must not take each of them.
    await configure("concurrency", 1);
    t.after(() => configure("concurrency", null));
    await tick();
    await idle();
    assert.equal(await refusals(), 1);
    const hold = batches.heldBack.get("key:" + keyId)!;
    assert.equal(hold.wait, 2000);
    hold.until = Date.now() + 60_000;
    for (let i = 0; i < 3; i++) { await tick(); await idle(); }
    assert.equal((await ended(theirs.id, 1)).request_counts.succeeded, 2, "the other organization's items ran");
    assert.equal(await refusals(), 1, "none of the eleven others was tried");
    for (const wait of [4000, 8000, 16_000, 32_000, 60_000, 60_000]) {
      batches.heldBack.get("key:" + keyId)!.until = Date.now() - 1;
      await tick();
      await idle();
      assert.equal(batches.heldBack.get("key:" + keyId)!.wait, wait);
    }
    assert.equal(await refusals(), 7);
    assert.equal(await used(), 0, "a call turned away for want of a slot is not a request of the minute");
    // One of the two slots is free: the batch takes it, for half of two is one, and leaves it as it ends.
    const over = () => { const h = batches.heldBack.get("key:" + keyId); if (h) h.until = Date.now() - 1; };
    const next = async () => { over(); await tick(); await idle(); };
    const done = async () => (await orm.execute(sql`SELECT count(*)::int AS n FROM message_batch_requests WHERE batch_id = ${mine.id} AND state = 'succeeded'`)).rows[0].n;
    await rateLimitReset(`batch:gw:${keyId}`);
    await open.pop()!.release();
    await next();
    assert.equal(await done(), 1);
    assert.equal(batches.heldBack.size, 0, "it got in: nothing is held");
    assert.equal(await direct(), 200);
    // The minute: the batch has half of it, whatever else the key asks, and the rest is the key's own calls'.
    process.env.FOLDRUN_GATEWAY_RPM = "8";
    const batchUsed = async () => 1000 - (await rateLimitPeek(`batch:gw:${keyId}`, 1000, 60)).remaining;
    while (await batchUsed() < 4) await rateLimit(`batch:gw:${keyId}`, 4, 60);
    const [had, tries] = [await used(), await refusals()];
    await next();
    assert.equal(await refusals(), tries + 1);
    assert.equal(await done(), 1);
    assert.equal(batches.heldBack.get("key:" + keyId)!.calls, false);
    assert.equal(await used(), had, "nor is one turned away for the minute");
    assert.equal(await direct(), 200);
    roomy();
    batches.heldBack.clear();
    await configure("concurrency", null);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${mine.id} AND state = 'pending'`);
    for (let i = 0; i < 3; i++) { await tick(); await idle(); }
    assert.equal((await ended(mine.id)).request_counts.succeeded, 12);
    assert.equal(batches.heldBack.size, 0);
  });

  await t.test("a batch beside open direct calls goes on at a steady pace, in all the room left up to its half, and direct calls get in", async t => {
    const { customerKey } = await import("../../foldrun-core/src/customer.ts");
    const keyId = keys[0].slice(0, 8);
    const idle = () => until(async () => batches.activeBatchCalls(), n => n === 0);
    const free = () => { for (const go of gated.splice(0)) go(); };
    t.after(async () => { free(); batches.heldBack.clear(); await configure("concurrency_per_team", null); await configure("concurrency", null); });
    await configure("concurrency_per_team", 32);
    await configure("concurrency", 32);
    await tick();
    await idle();
    batches.heldBack.clear();
    // The defaults: 4 open calls for a customer, 32 for a key.
    for (const [customer, limit, busy, gets] of [["c0", 4, 0, 2], ["c1", 4, 1, 2], ["c2", 4, 2, 2], ["c3", 4, 3, 1], [null, 32, 8, 16], [null, 32, 16, 16]] as const) {
      const name = `${busy} of ${limit} open`;
      const headers = { "x-api-key": keys[0], "content-type": "application/json", ...(customer ? { "x-foldrun-customer": customer } : {}) };
      const open: { ok: boolean; release: () => Promise<void> }[] = [];
      for (let i = 0; i < busy; i++) open.push(await door.takeSlot(customer ? `cust-${customerKey(tenant, customer)}` : keyId, limit));
      assert.ok(open.every(s => s.ok));
      const r = await fetch(root, { method: "POST", headers, body: JSON.stringify({ requests: Array.from({ length: gets * 4 }, (_, i) => item("steady" + i, params("gated"))) }) });
      const b = await r.json();
      assert.equal(r.status, 200, JSON.stringify(b));
      const hold = () => batches.heldBack.get(customer ? `customer:${tenant}/${customer}` : "key:" + keyId);
      for (let round = 0; round < 3; round++) {
        // No hold is ended by hand and no time passes: what finished made the room.
        await tick();
        await until(async () => batches.activeBatchCalls(), n => n === gets);
        await until(async () => gated.length, n => n === gets);
        const h = hold();
        assert.ok(h, `${name}: the rest wait`);
        h.until = Date.now() - 1;
        await tick();
        await until(async () => batches.activeBatchCalls(), n => n === gets);
        assert.equal(gated.length, gets, `${name}: never more than its half`);
        assert.equal(hold()!.wait, 2000, `${name}: the wait does not grow while its own calls run`);
        const direct = await fetch(base + "/v1/messages", { method: "POST", headers, body: JSON.stringify(params("direct call")) });
        await direct.text();
        assert.equal(direct.status, busy + gets < limit ? 200 : 429, name);
        free();
        await idle();
        assert.equal(hold(), undefined, `${name}: its own calls ended, so nothing is held`);
        assert.equal((await orm.execute(sql`SELECT count(*)::int AS n FROM message_batch_requests WHERE batch_id = ${b.id} AND state = 'succeeded'`)).rows[0].n, gets * (round + 1), name);
      }
      await tick();
      await until(async () => gated.length, n => n === gets);
      free();
      assert.equal((await ended(b.id)).request_counts.succeeded, gets * 4);
      // Everything the batch held is given back: the limit is whole again.
      for (const s of open.splice(0)) await s.release();
      const key = customer ? `cust-${customerKey(tenant, customer)}` : keyId;
      for (const [k, n] of [[key, limit], [`batch:${key}`, limit / 2]] as const) {
        await idle();
        const all = await Promise.all(Array.from({ length: n }, () => door.takeSlot(k, n)));
        for (const s of all) await s.release();
        assert.ok(all.every(s => s.ok), `${name}: ${k}`);
      }
    }
  });

  await t.test("a no-room settlement repeated after another worker claimed the item changes nothing", async t => {
    await tick();
    const b = await create([item("late")]);
    const gate = Promise.withResolvers<void>();
    t.after(() => { gate.resolve(); batches.heldBack.clear(); });
    const query = pg.Client.prototype.query;
    let writer: pg.Client | undefined, lost = 0;
    t.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: [string | { text: string }]) {
      const statement = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
      if (!lost && /^update "message_batch_requests" set "state"/.test(statement) && !/returning/.test(statement)) writer = this;
      if (!lost && writer === this && /^commit$/i.test(statement)) {
        lost++;
        // The write landed; its answer did not. Before it is repeated, the item is claimed again.
        return Promise.resolve(Reflect.apply(query, this, args)).then(async () => {
          batches.heldBack.clear();
          await Reflect.apply(query, this, [`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = '${b.id}'`]);
          await batches.tickMessageBatches(60000, async () => { await gate.promise; return { status: 200, body: { type: "message" } }; });
          throw new Error("connection terminated");
        });
      }
      return Reflect.apply(query, this, args);
    });
    await batches.tickMessageBatches(60000, async () => ({ status: 429, body: { type: "error", error: { code: "key_rate" } } }));
    // The item's own state: one call is active before the second claim lands too.
    const seen = async () => (await orm.execute(sql`SELECT state, attempts FROM message_batch_requests WHERE batch_id = ${b.id}`)).rows[0];
    const row = await until(seen, r => r.attempts === 2);
    assert.deepEqual(row, { state: "running", attempts: 2 }, "the second claim still holds the item");
    gate.resolve();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
  });

  await t.test("a cached media read keeps its measured charge across overload, failure and reuse", async t => {
    const { reserveCall, closeCall } = await import("../src/model-usage.ts");
    const { setMediaToTextForTests } = await import("../src/gateway-media.ts");
    const { patchGatewayGrantDb } = await import("../src/api-keys-db.ts");
    const keyId = keys[0].slice(0, 8);
    await patchGatewayGrantDb(tenant, keyId, "mediaToText", true);
    const x = await import("../src/extract.ts");
    const previousUrl = process.env.FOLDRUN_EXTRACT_URL;
    process.env.FOLDRUN_EXTRACT_URL = "http://extract.test";
    const billed = { pages: 1, scanned_pages: 0, seconds: 0 };
    let pagesRead = 1;
    let writeFails = false, releaseBeforePublish = false;
    x.setExtractPricesForTests(() => ({ pageUsd: 0.1, scannedPageUsd: 0.1, mediaMinuteUsd: 0 }));
    x.setExtractFetchForTests(async url => Response.json(String(url).includes("/probe?") ? { bound: billed } : {
      kind: "image", text: "cached extract", billed: { ...billed, pages: pagesRead }, warnings: writeFails ? ["invalid JSONB \ud800"] : [],
    }));
    t.after(async () => {
      x.setExtractPricesForTests(null);
      x.setExtractFetchForTests(null);
      x.setExtractHoldForTests(null);
      if (previousUrl === undefined) delete process.env.FOLDRUN_EXTRACT_URL; else process.env.FOLDRUN_EXTRACT_URL = previousUrl;
      await orm.execute(sql`DELETE FROM extract_artifacts WHERE tenant = ${tenant}`);
    });
    let id: string | undefined, reads = 0;
    x.setExtractHoldForTests(async () => {
      const hold = await reserveCall({ tenant, kind: "assistant", provider: "foldrun", model: "tool:extract", estimateUsd: 1, priceVersion: 1 }, 0);
      assert.ok(hold.ok);
      id = hold.id;
      return { ok: true, holdId: id, touch: async () => {}, settle: async costUsd => {
        await closeCall(hold.id, { estimated: true, costUsd });
        if (releaseBeforePublish) await db.tx(t => batches.cancelTenantBatchRequests(t, tenant));
      } };
    });
    setMediaToTextForTests({ configured: () => true, priced: () => true, slot: (_t, _a, read) => read(),
      extract: async (_tenant, _bytes, opts) => {
        reads++;
        assert.ok("who" in opts.charge);
        return x.extractFile(_tenant, _bytes, opts);
      } });
    t.after(async () => { setMediaToTextForTests(null); await patchGatewayGrantDb(tenant, keyId, "mediaToText", null); });
    const read = item("read", { ...params(), messages: [{ role: "user", content: [
      { type: "text", text: "media retry" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } },
    ] }] });
    const b = await create([read]);
    await tick();
    await until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} AND state = 'pending' AND attempts = 1`), r => !!r.rowCount);
    assert.ok(id);
    await tick();
    assert.deepEqual((await orm.execute(sql`SELECT status, batch_billable FROM model_usage WHERE id = ${id}`)).rows, [{ status: "open", batch_billable: null }]);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    assert.equal((await ended(b.id)).request_counts.errored, 1);
    await tick();
    assert.equal(reads, 2);
    assert.deepEqual((await orm.execute(sql`SELECT status, cost_usd::float AS cost FROM model_usage WHERE id = ${id}`)).rows, [{ status: "estimated", cost: 0.1 }]);
    const reuse = await create([read]);
    await tick();
    assert.equal((await ended(reuse.id)).request_counts.succeeded, 1);
    assert.equal(reads, 3);

    writeFails = true;
    const unsaved = await create([item("lost", { ...params(), messages: [{ role: "user", content: [
      { type: "text", text: "reject unsaved read" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "Yg==" } },
    ] }] })]);
    await tick();
    assert.equal((await ended(unsaved.id)).request_counts.errored, 1);
    await tick();
    assert.equal((await orm.execute(sql`SELECT cost_usd::float AS cost FROM model_usage WHERE id = ${id}`)).rows[0].cost, 0);
    assert.equal((await orm.execute(sql`SELECT 1 FROM extract_artifacts WHERE tenant = ${tenant}`)).rowCount, 1);

    writeFails = false;
    releaseBeforePublish = true;
    const stopped = await create([item("late", { ...params(), messages: [{ role: "user", content: [
      { type: "text", text: "late read" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "Yw==" } },
    ] }] })]);
    await tick();
    assert.equal((await ended(stopped.id)).request_counts.canceled, 1);
    await until(async () => batches.activeBatchCalls(), n => n === 0);
    assert.deepEqual((await orm.execute(sql`SELECT batch_billable, batch_artifact_saved FROM model_usage WHERE id = ${id}`)).rows,
      [{ batch_billable: false, batch_artifact_saved: false }]);
    assert.equal((await orm.execute(sql`SELECT 1 FROM extract_artifacts WHERE tenant = ${tenant}`)).rowCount, 1);

    pagesRead = 0;
    const zero = (data: string) => item("zero", { ...params(), messages: [{ role: "user", content: [
      { type: "text", text: "zero-cost read" }, { type: "image", source: { type: "base64", media_type: "image/png", data } },
    ] }] });
    const canceled = await create([zero("ZA==")]);
    await tick();
    assert.equal((await ended(canceled.id)).request_counts.canceled, 1);
    await until(async () => batches.activeBatchCalls(), n => n === 0);
    assert.equal((await orm.execute(sql`SELECT 1 FROM extract_artifacts WHERE tenant = ${tenant}`)).rowCount, 1);

    releaseBeforePublish = false;
    const free = await create([zero("ZQ==")]);
    await tick();
    assert.equal((await ended(free.id)).request_counts.succeeded, 1);
    assert.deepEqual((await orm.execute(sql`SELECT cost_usd::float AS cost, batch_attempt FROM model_usage WHERE id = ${id}`)).rows,
      [{ cost: 0, batch_attempt: null }]);
    const originalHold = id;
    const cached = await create([zero("ZQ==")]);
    await tick();
    assert.equal((await ended(cached.id)).request_counts.succeeded, 1);
    assert.equal(id, originalHold, "the cache hit did not reserve another hold");
  });

  await t.test("a translated provider waits for a busy login and fails immediately for missing credentials", async t => {
    geminiKey = null;
    door.setGatewayProviderLoginsForTests(() => ({
      has: p => p === "gemini", pick: async () => null, serves: async (_p, model) => model === "gemini-busy", record: async () => {},
    }));
    t.after(() => { geminiKey = "test-key"; door.setGatewayProviderLoginsForTests(null); });
    const b = await create(["busy", "missing"].map(id => item(id, { ...params(), model: "gemini-" + id })));
    await tick();
    await until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} AND attempts = 1 AND
      ((custom_id = 'busy' AND state = 'pending' AND retry_at >= started_at + interval '59 seconds') OR
       (custom_id = 'missing' AND state = 'errored'))`), r => r.rowCount === 2);
    geminiKey = "test-key";
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id} AND state = 'pending'`);
    await tick();
    await ended(b.id);
    const lines = await results(b.id);
    assert.equal(lines.busy.type, "succeeded");
    assert.equal(lines.missing.error.error.code, "no_supply_key");
  });

  await t.test("a native provider 503 with a gateway-like code honors Retry-After", async () => {
    const b = await create([item("native", params("native 503"))]);
    await tick();
    await until(async () => batches.activeBatchCalls(), n => n === 0);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}
      AND state = 'pending' AND retry_at >= started_at + interval '59 seconds'`)).rowCount, 1);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
  });

  await t.test("server tools run in the door and an item that errors later still pays for the rounds it used", async () => {
    await tick();
    const before = await spend();
    const tool = (text: string) => ({ ...params(text), tools: [{ type: "web_search_20250305", name: "web_search" }] });
    const b = await create([item("tool", tool("use search")), item("late", tool("reject second round"))]);
    await tick();
    await ended(b.id);
    const lines = await results(b.id);
    // The provider's own words stay in the log: this one names no field of the request (FOL-506).
    assert.equal(lines.late.error.error.message, "The model cannot take this request as it is. Check the request, or pick another model.");
    assert.equal(lines.tool.message.content[0].type, "server_tool_use");
    assert.equal(lines.tool.message.content[1].type, "web_search_tool_result");
    assert.equal(searches, 2);
    await tick();
    await tick();
    const spent = Number(((await spend()) - before).toFixed(6));
    // "tool" paid 0.0109 for both its rounds and its search; "late" pays its first round and search, not the refused second.
    assert.ok(spent > 0.0109 && spent < 0.0218, `spent ${spent}`);
    balance = 0;
    try {
      const no = await request("POST", "", { requests: [item("wallet")] });
      assert.equal(no.status, 402, "an empty wallet is refused at create, as a direct call is");
      await tick();
      assert.equal(Number(((await spend()) - before).toFixed(6)), spent);
    } finally {
      balance = 100;
    }
  });

  await t.test("a slow busy follow-up preserves Retry-After and resumes the tool conversation once", async t => {
    const previous = process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS;
    process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS = "10";
    t.after(() => { if (previous === undefined) delete process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS; else process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS = previous; });
    const calls = searches;
    const before = await spend();
    const container = "container_" + crypto.randomBytes(8).toString("hex");
    await orm.execute(sql`INSERT INTO code_containers (id, tenant, size, state, expires_at)
      VALUES (${container}, ${tenant}, '{}', 'live', now() + interval '1 day')`);
    t.after(async () => { await orm.execute(sql`DELETE FROM code_containers WHERE id = ${container}`); });
    const p = { ...params("retry second round"), container, tools: [
      { type: "web_search_20250305", name: "web_search" }, { type: "code_execution_20260521", name: "code_execution" },
    ] };
    const b = await create([item("resume", p)]);
    await tick();
    await until(async () => (await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} AND state = 'pending' AND continuation IS NOT NULL`)).rowCount, n => n === 1);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} AND retry_at >= started_at + interval '9 minutes'`)).rowCount, 1);
    const { touchCall, markSettled } = await import("../src/model-usage.ts");
    const holds = await orm.execute(sql`SELECT u.id FROM model_usage u JOIN message_batch_requests r ON r.attempt = u.batch_attempt
      WHERE r.batch_id = ${b.id} AND u.status = 'open'`);
    assert.ok(holds.rows.length >= 2);
    for (const { id } of holds.rows) await touchCall(String(id), new Date(Date.now() - 3600_000));
    const ids = sql.join(holds.rows.map(({ id }) => sql`${id}`), sql`,`);
    // Rollback runs the previous release's query with no batch_attempt predicate.
    assert.equal((await orm.execute(sql`SELECT id FROM model_usage WHERE id IN (${ids}) AND settled_key IS NULL
      AND (status <> 'open' OR coalesce(last_seen_at, created_at) < now() - interval '15 minutes')`)).rowCount, 0);
    assert.equal(await markSettled(holds.rows.map(r => String(r.id)), "premature"), 0);
    await orm.execute(sql`UPDATE code_containers SET expires_at = now() WHERE id = ${container}`);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    await ended(b.id);
    const line = (await results(b.id)).resume;
    assert.equal(line.message.content[0].type, "server_tool_use");
    assert.equal(line.message.usage.input_tokens, 200);
    assert.equal(searches - calls, 1);
    assert.equal(seen.filter(s => s === "retry second round").length, 3);
    await tick();
    assert.equal(Number(((await spend()) - before).toFixed(6)), 0.0109);
    const fresh = await create([item("fresh", p)]);
    await tick();
    assert.equal((await ended(fresh.id)).request_counts.errored, 1);
    assert.match((await results(fresh.id)).fresh.error.error.message, /container.*expired/i);
    assert.equal(seen.filter(s => s === "retry second round").length, 3);
  });

  await t.test("Gemini retries a translated 503 after Retry-After and resumes a forced search on a fresh worker", async t => {
    // With Redis off, each gateway module instance has only its own in-memory signatures.
    const redis = process.env.FOLDRUN_REDIS_URL;
    delete process.env.FOLDRUN_REDIS_URL;
    t.after(() => { if (redis !== undefined) process.env.FOLDRUN_REDIS_URL = redis; });
    const resumeDoor: typeof door = await import(new URL("../src/gateway-door.ts?resume", import.meta.url).href);
    configureDoor(resumeDoor);
    const creditChecks: string[] = [];
    door.setForcedToolCreditCheckForTests(async (_who, tool) => {
      creditChecks.push(tool);
      return null;
    });
    resumeDoor.setForcedToolCreditCheckForTests(async () => ({ status: 402, message: "no tool credits left" }));
    t.after(() => door.setForcedToolCreditCheckForTests(null));
    const p = { ...params(), model: "gemini-search", tools: [{ type: "web_search_20250305", name: "web_search" }],
      tool_choice: { type: "tool", name: "web_search" } };
    const before = searches;
    const b = await create([item("search", p)]);
    await tick();
    await until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}
      AND state = 'pending' AND retry_at >= started_at + interval '59 seconds' AND continuation IS NOT NULL`), r => !!r.rowCount);
    assert.deepEqual(signatures, ["signed search"]);
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await batches.tickMessageBatches(60000, resumeDoor.runBatchMessage);
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    assert.deepEqual(creditChecks, ["web_search"]);
    assert.deepEqual(signatures, ["signed search", "signed search"]);
    assert.equal(searches - before, 1);
  });

  await t.test("first dispatch on a fresh worker restores Gemini's client and server tool history", async t => {
    const redis = process.env.FOLDRUN_REDIS_URL;
    delete process.env.FOLDRUN_REDIS_URL;
    t.after(() => { if (redis !== undefined) process.env.FOLDRUN_REDIS_URL = redis; });
    const items = [];
    for (const kind of ["client", "server"]) {
      const tools = kind === "client" ? [{ name: "web_search", input_schema: { type: "object" } }] : [{ type: "web_search_20250305", name: "web_search" }];
      const p = { ...params(), model: "gemini-history-" + kind, tools };
      const direct = await fetch(base + "/v1/messages", { method: "POST", headers: { "x-api-key": keys[0], "content-type": "application/json" },
        body: JSON.stringify(p) });
      assert.equal(direct.status, 200);
      const { content } = await direct.json();
      assert.equal(content[0].type, kind === "client" ? "tool_use" : "server_tool_use");
      const followup = kind === "client" ? [{ type: "tool_result", tool_use_id: content[0].id, content: "news" }] : "continue";
      items.push(item(kind, { ...p, messages: [...p.messages, { role: "assistant", content }, { role: "user", content: followup }] }));
    }
    const b = await create(items);
    const worker: typeof door = await import(new URL("../src/gateway-door.ts?first-dispatch", import.meta.url).href);
    configureDoor(worker);
    const before = signatures.length;
    await batches.tickMessageBatches(60000, worker.runBatchMessage);
    assert.equal((await ended(b.id)).request_counts.succeeded, 2);
    assert.deepEqual(signatures.slice(before), ["signed search", "signed search"]);
  });

  await t.test("downloading a batch result restores its Gemini signature on a fresh gateway", async t => {
    const redis = process.env.FOLDRUN_REDIS_URL;
    delete process.env.FOLDRUN_REDIS_URL;
    t.after(() => { if (redis !== undefined) process.env.FOLDRUN_REDIS_URL = redis; });
    const worker: typeof door = await import(new URL("../src/gateway-door.ts?result-worker", import.meta.url).href);
    configureDoor(worker);
    const p = { ...params(), model: "gemini-download", tools: [{ name: "web_search", input_schema: { type: "object" } }] };
    const b = await create([item("signed", p)]);
    await batches.tickMessageBatches(60000, worker.runBatchMessage);
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    const line = await (await request("GET", `/${b.id}/results`)).text();
    assert.doesNotMatch(line, /signed search|toolExtras/);
    const { content } = JSON.parse(line).result.message;
    const before = signatures.length;
    const reply = await fetch(base + "/v1/messages", { method: "POST", headers: { "x-api-key": keys[0], "content-type": "application/json" },
      body: JSON.stringify({ ...p, messages: [...p.messages, { role: "assistant", content },
        { role: "user", content: [{ type: "tool_result", tool_use_id: content[0].id, content: "news" }] }] }) });
    assert.equal(reply.status, 200);
    assert.deepEqual(signatures.slice(before), ["signed search"]);
  });

  await t.test("a record-only pool charges each completed round before the next pick, even if the item fails", async () => {
    const picks: number[] = [], plan: number[] = [];
    const original = billing.loginPool;
    billing.loginPool = () => ({
      pick: async () => {
        picks.push(plan.length);
        return plan.length ? { refuse: { status: 402, message: "share spent" } } : { login: "pool-a", token: "test-login" };
      },
      record: async (_, call) => { if (call.usage) plan.push(call.usage.input); },
      operatorRecord: async () => assert.fail("a completed round already counted on this login"),
      shareOf: async () => null,
    });
    door.setGatewayLoginAllowedForTests(() => true);
    try {
      const b = await create([item("tools", { ...params(), tools: [{ type: "web_search_20250305", name: "web_search" }] })], 3);
      await tick();
      await ended(b.id);
      assert.equal((await results(b.id)).tools.error.error.code, "login_share");
      const queued = await create([item("plain")], 3);
      await tick();
      await ended(queued.id);
      assert.equal((await results(queued.id)).plain.error.error.code, "login_share");
      await tick();
      assert.deepEqual(picks, [0, 1, 1]);
      assert.deepEqual(plan, [100]);
    } finally {
      billing.loginPool = original;
      door.setGatewayLoginAllowedForTests(null);
    }
  });

  await t.test("a failed provisional record preserves the reply and settles the original use once", async t => {
    const original = billing.loginPool;
    t.after(() => { billing.loginPool = original; door.setGatewayLoginAllowedForTests(null); });
    door.setGatewayLoginAllowedForTests(() => true);
    const recorded: unknown[] = [];
    let originalUse: unknown;
    billing.loginPool = () => ({
      pick: async () => ({ login: "pool-a", token: "test-login" }),
      shareOf: async () => null,
      record: async (who, call, now) => { recorded.push({ who, call, at: now.toISOString() }); },
      batchUsage: {
        record: async (who, call, now) => {
          originalUse = JSON.parse(JSON.stringify({ who, call, at: now.toISOString() }));
          // Simulate a pool which has already written its first counter before its second fails.
          await db.ormRequired().execute(sql`INSERT INTO platform_settings (key, value, updated_by)
            VALUES ('batch-test-partial', '1', 'batch-test')`);
          throw new Error("login counter unavailable");
        },
        finish: async () => assert.fail("no provisional charge was committed"),
      },
    });
    const b = await create([item("plain", params("record outage"))], 3);
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    assert.equal((await results(b.id)).plain.message.content[0].text, "done");
    assert.equal((await orm.execute(sql`SELECT 1 FROM platform_settings WHERE key = 'batch-test-partial'`)).rowCount, 0);
    assert.ok(originalUse);
    await batches.deleteBatch(tenant, b.id);
    await Promise.all([tick(), tick()]);
    assert.deepEqual(recorded, [originalUse]);
    assert.equal(seen.filter(p => p === "record outage").length, 1);
  });

  for (const fault of ["connect", "save", "commit", "commit acknowledgement", "commit acknowledgement after cancellation"]) {
    await t.test(`a failed receipt ${fault} preserves the reply and accounts for the round once`, async t => {
      const prompt = "receipt " + fault;
      const canceled = fault.endsWith("after cancellation");
      const original = billing.loginPool;
      t.after(() => { billing.loginPool = original; door.setGatewayLoginAllowedForTests(null); });
      door.setGatewayLoginAllowedForTests(() => true);
      const decisions: boolean[] = [];
      let operatorRecords = 0;
      billing.loginPool = () => ({
        pick: async () => ({ login: "pool-a", token: "test-login" }),
        shareOf: async () => null,
        record: async () => assert.fail("the provisional receipt should settle"),
        operatorRecord: async () => { operatorRecords++; },
        batchUsage: {
          record: async () => {
            await db.ormRequired().execute(sql`INSERT INTO platform_settings (key, value, updated_by)
              VALUES (${prompt}, '1', 'batch-test')`);
            return { prompt };
          },
          finish: async (receipt, billable) => { assert.deepEqual(receipt, { prompt }); decisions.push(billable); },
        },
      });
      const b = await create([item("plain", params(prompt))], 3);
      const attempt = (await import("../src/model-usage.ts")).batchMeterAttempt;
      const lost = new Error("connection terminated");
      let injected = false;
      if (fault === "connect") {
        const pool = db.db()!;
        const connect = pool.connect;
        t.mock.method(pool, "connect", function (this: typeof pool, ...args: []) {
          // Only a connect() someone awaits: pool.query() calls connect(callback) and drops what it returns, so a
          // rejection there reaches nobody and fails the test as an unhandled one.
          if (!injected && !args.length && attempt.getStore() && seen.includes(prompt)) {
            injected = true;
            return Promise.reject(lost);
          }
          return Reflect.apply(connect, this, args);
        });
      } else {
        const proto = pg.Client.prototype;
        const query = proto.query;
        let writer: pg.Client | undefined;
        t.mock.method(proto, "query", function (this: pg.Client, ...args: [string | { text: string }]) {
          const statement = typeof args[0] === "string" ? args[0] : args[0].text;
          if (attempt.getStore() && /SET login_usage =/.test(statement)) writer = this;
          if (!injected && writer === this && (fault === "save" || statement === "COMMIT")) {
            injected = true;
            if (fault.startsWith("commit acknowledgement")) {
              return Promise.resolve(Reflect.apply(query, this, args)).then(async () => {
                if (canceled) await db.tx(t => batches.cancelTenantBatchRequests(t, tenant));
                throw lost;
              });
            }
            return Promise.reject(lost);
          }
          return Reflect.apply(query, this, args);
        });
      }
      let deferred = false;
      await batches.tickMessageBatches(60000, async (w, signal) => {
        const reply = await door.runBatchMessage(w, signal);
        deferred = !!w.settleLogin;
        assert.equal(reply.status, 200);
        return reply;
      });
      assert.equal((await ended(b.id)).request_counts[canceled ? "canceled" : "succeeded"], 1);
      await until(async () => batches.activeBatchCalls(), n => n === 0);
      assert.equal(injected, true);
      assert.equal(deferred, true);
      if (!canceled) assert.equal((await results(b.id)).plain.message.content[0].text, "done");
      const { rows: [row] } = await orm.execute(sql`SELECT uses FROM message_batch_login_settlements WHERE uses->0->'receipt'->>'prompt' = ${prompt}`);
      assert.equal(row.uses.length, 1);
      assert.ok(row.uses[0].round);
      await tick();
      assert.deepEqual(decisions, [!canceled]);
      assert.equal(operatorRecords, 0);
      assert.equal(seen.filter(p => p === prompt).length, 1);
    });
  }

  await t.test("a tool follow-up waits for provisional usage replay, then resumes exactly once", async t => {
    const original = billing.loginPool;
    t.after(() => { billing.loginPool = original; door.setGatewayLoginAllowedForTests(null); });
    await configure("retries", 1);
    t.after(() => configure("retries", null));
    door.setGatewayLoginAllowedForTests(() => true);
    let offline = true, used = 0;
    const picks: number[] = [], records: unknown[] = [], settled: number[] = [];
    billing.loginPool = () => ({
      pick: async () => {
        picks.push(used);
        if (picks.length === 2) return { refuse: { status: 529, message: "busy after replay" } };
        return { login: "pool-a", token: "test-login" };
      },
      shareOf: async () => null,
      record: async () => assert.fail("each successful round should have a provisional receipt"),
      batchUsage: {
        record: async (who, call, at) => {
          records.push(JSON.parse(JSON.stringify([who, call, at])));
          if (offline) throw new Error("login counter unavailable");
          used += call.usage!.input;
          return { used };
        },
        finish: async (receipt, billable) => { assert.equal(billable, true); settled.push(Number(receipt.used)); },
      },
    });
    const before = searches;
    const prompt = "provisional outage in tool loop";
    const b = await create([item("tool", { ...params(prompt), tools: [{ type: "web_search_20250305", name: "web_search" }] })], 3);
    const pending = () => until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}
      AND state = 'pending' AND retry_at > now() AND continuation IS NOT NULL AND login_usage->0->'receipt' IS NULL`), r => !!r.rowCount);
    const due = () => orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    await pending();
    await due();
    await tick();
    await pending();
    assert.deepEqual(picks, [0]);
    assert.equal(seen.filter(p => p === prompt).length, 1);
    assert.equal(records.length, 2);
    offline = false;
    await due();
    await tick();
    await until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}
      AND state = 'pending' AND busy_retries = 1`), r => !!r.rowCount);
    await due();
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    await tick();
    const message = (await results(b.id)).tool.message;
    assert.deepEqual(message.content.map((block: { type: string }) => block.type), ["server_tool_use", "web_search_tool_result", "text"]);
    assert.equal(message.usage.input_tokens, 200);
    assert.equal(searches - before, 1);
    assert.equal(seen.filter(p => p === prompt).length, 2);
    assert.deepEqual(picks, [0, 100, 100]);
    assert.equal(records.length, 4);
    assert.deepEqual(records[1], records[0]);
    assert.deepEqual(records[2], records[0]);
    assert.deepEqual(settled, [100, 200]);
  });

  await t.test("a batched advisor waits for the executor receipt and charges credits once", async t => {
    const original = billing.loginPool;
    t.mock.method(billing, "enabled", () => true);
    const { setEntitlementForTests } = await import("../src/entitlement.ts");
    setEntitlementForTests(() => ({ kind: "active", source: "subscription", plan: "pro", paidThrough: "2100-01-01T00:00:00Z", renews: true }));
    t.after(() => setEntitlementForTests(null));
    t.after(() => {
      billing.loginPool = original;
      door.setGatewayLoginAllowedForTests(null);
      configureDoor(door);
    });
    door.setGatewayAccountRouteForTests(() => ({ kind: "login" }));
    door.setGatewayLoginAllowedForTests(() => true);
    let offline = true;
    let settled = 0;
    billing.loginPool = () => ({
      pick: async () => ({ login: "pool-a", token: "test-login" }),
      shareOf: async () => null,
      record: async () => assert.fail("each login round should have a receipt"),
      batchUsage: {
        record: async (_, call) => {
          assert.equal(call.model, "claude-x");
          if (offline) throw new Error("login counter unavailable");
          return {};
        },
        finish: async (_, billable) => { assert.equal(billable, true); settled++; },
      },
    });
    const before = seen.length, priorSearches = searches;
    const prompt = "receipt before advisor";
    const b = await create([item("consult", { ...params(prompt), tools: [
      { type: "web_search_20250305", name: "web_search" },
      { type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" },
    ] })], 3);
    await tick();
    await until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}
      AND attempts = 1 AND state = 'pending' AND busy_retries = 0`), r => !!r.rowCount);
    assert.deepEqual(seen.slice(before), [prompt]);
    assert.equal(searches - priorSearches, 1);
    offline = false;
    await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    const msg = (await results(b.id)).consult.message;
    assert.equal(msg.content.find(block => block.type === "advisor_tool_result").content.text, "done");
    assert.equal(msg.usage.input_tokens, 200);
    assert.equal(searches - priorSearches, 1);
    assert.equal(seen.length - before, 3);
    assert.equal(seen.at(-1), prompt);
    await tick();
    assert.equal(settled, 2);
    const charges = await orm.execute(sql`SELECT payer_reason, cost_usd::float AS cost FROM model_usage
      WHERE tenant = ${tenant} AND model = 'claude-opus-5-5' AND status = 'closed'`);
    assert.deepEqual(charges.rows, [{ payer_reason: gw.WALLET_TOPUP_REASON, cost: 0.00045 }]);
  });

  await t.test("follow-up picks see earlier plan usage, including while the conversation is suspended", async () => {
    const original = billing.loginPool;
    let used = 0;
    let suspend = true;
    const picks: number[] = [], decisions: boolean[] = [];
    const pool: import("../src/billing.ts").LoginPool = {
      pick: async () => {
        picks.push(used);
        if (!used) return { login: "pool-a", token: "test-login" };
        return { refuse: { status: suspend ? 529 : 402, message: "the round used this share" } };
      },
      record: async (_, call) => { assert.equal(call.usage, null); },
      batchUsage: {
        record: async (_, call) => {
          const input = call.usage!.input;
          used += input;
          return { input };
        },
        finish: async (receipt, billable) => {
          decisions.push(billable);
          if (!billable) used -= Number(receipt.input);
        },
      },
      shareOf: async () => null,
    };
    billing.loginPool = () => pool;
    door.setGatewayLoginAllowedForTests(() => true);
    try {
      const b = await create([item("tools", { ...params(), tools: [{ type: "web_search_20250305", name: "web_search" }] })], 3);
      await tick();
      const pending = await until(() => orm.execute<{ login_usage: import("../src/message-batches.ts").BatchLoginUse[] }>(sql`SELECT login_usage FROM message_batch_requests WHERE batch_id = ${b.id}
        AND continuation IS NOT NULL AND state = 'pending'`), r => !!r.rowCount);
      assert.deepEqual(pending.rows[0].login_usage.map(use => use.receipt), [{ input: 100 }]);
      assert.deepEqual(picks, [0, 100]);
      assert.equal(used, 100);
      assert.deepEqual(decisions, []);
      suspend = false;
      await orm.execute(sql`UPDATE message_batch_requests SET retry_at = now() WHERE batch_id = ${b.id}`);
      await tick();
      assert.equal((await ended(b.id)).request_counts.errored, 1);
      assert.deepEqual(picks, [0, 100, 100]);
      await tick();
      assert.deepEqual(decisions, [false]);
      assert.equal(used, 0);
      const plain = await create([item("plain")], 3);
      await tick();
      assert.equal((await ended(plain.id)).request_counts.succeeded, 1);
      await tick();
      assert.deepEqual(decisions, [false, true]);
      assert.equal(used, 100);
    } finally {
      billing.loginPool = original;
      door.setGatewayLoginAllowedForTests(null);
    }
  });

  await t.test("a lost worker is fenced and its request is never dispatched again", async () => {
    const b = await create([item("lost")]);
    await orm.execute(sql`UPDATE message_batch_requests SET state = 'running', attempt = 'lost-attempt', attempts = 1,
      started_at = now() - interval '1 hour', heartbeat = now() - interval '1 hour' WHERE batch_id = ${b.id}`);
    const sent = seen.length;
    await Promise.all([tick(), tick()]);
    assert.equal((await ended(b.id)).request_counts.errored, 1);
    assert.equal(seen.length, sent);
    assert.match((await results(b.id)).lost.error.error.message, /worker/);
  });

  await t.test("two workers share global and team capacity, cancellation lets running work finish", async () => {
    await configure("concurrency", 3);
    const a = await create([item("a"), item("b"), item("c")]);
    const b = await create([item("d"), item("e"), item("f")], 1);
    const claimed: string[] = [];
    const gate = Promise.withResolvers<void>();
    const call = async (w: import("../src/message-batches.ts").BatchWork) => {
      claimed.push(w.custom_id);
      await gate.promise;
      return { status: 200, body: { type: "message" } };
    };
    try {
      await Promise.all([1, 2].map(() => batches.tickMessageBatches(60000, call)));
      assert.deepEqual(claimed.sort(), ["a", "b", "d"]);
      for (const [id, i, count] of [[a.id, 0, 1], [b.id, 1, 2]] as const) {
        const canceled = await (await request("POST", `/${id}/cancel`, undefined, i)).json();
        assert.equal(canceled.processing_status, "canceling");
        assert.equal(canceled.request_counts.canceled, count);
      }
    } finally { gate.resolve(); await configure("concurrency", null); }
    assert.equal((await ended(a.id)).request_counts.succeeded, 2);
    assert.equal((await results(a.id)).c.type, "canceled");
  });

  await t.test("a completion after the deadline and a live heartbeat both expire and refund their holds", async () => {
    const { reserveCall, closeCall } = await import("../src/model-usage.ts");
    for (const sweep of [false, true]) {
      const b = await create([item("running")]);
      const claimed = Promise.withResolvers<string>();
      const gate = Promise.withResolvers<void>();
      const call = async () => {
        const hold = await reserveCall({ tenant, kind: "assistant", provider: "test", model: "test", estimateUsd: 1, priceVersion: 1 }, 0);
        assert.ok(hold.ok);
        claimed.resolve(hold.id);
        await gate.promise;
        await closeCall(hold.id, { estimated: true, costUsd: 0.5 });
        return { status: 200, body: { type: "message" } };
      };
      await batches.tickMessageBatches(60000, call);
      const id = await claimed.promise;
      try {
        if (sweep) await request("POST", "/" + b.id + "/cancel");
        await orm.execute(sql`UPDATE message_batches SET expires_at = now() - interval '1 minute' WHERE id = ${b.id}`);
        if (sweep) {
          await tick();
          assert.equal((await get(b.id)).request_counts.expired, 1);
          assert.equal((await orm.execute(sql`SELECT cost_usd::float AS cost FROM model_usage WHERE id = ${id} AND status = 'closed'`)).rows[0].cost, 0);
        }
      } finally { gate.resolve(); }
      assert.equal((await ended(b.id)).request_counts.expired, 1);
      await until(async () => batches.activeBatchCalls(), n => n === 0);
      await tick();
      assert.deepEqual((await orm.execute(sql`SELECT status, cost_usd::float AS cost FROM model_usage WHERE id = ${id}`)).rows, [{ status: "closed", cost: 0 }]);
    }
  });

  await t.test("expiry and team revocation abort a live server tool, while ordinary cancel lets it finish", async t => {
    t.after(() => door.setServerToolRunnersForTests(() => ({ search: async () => ({ results: [], via: "test" }) }) as never));
    for (const reason of ["expiry", "revocation"]) {
      const started = Promise.withResolvers<AbortSignal>();
      const release = Promise.withResolvers<void>();
      door.setServerToolRunnersForTests(() => ({
        search: async (_input: unknown, { signal }: { signal: AbortSignal }) => {
          signal.addEventListener("abort", () => release.resolve(), { once: true });
          started.resolve(signal);
          await release.promise;
          return { results: [], via: "test" };
        },
      }) as never);
      const b = await create([item("stop", { ...params(reason), tools: [{ type: "web_search_20250305", name: "web_search" }] })]);
      try {
        await tick();
        const signal = await started.promise;
        await batches.cancelBatch(tenant, b.id);
        assert.equal(signal.aborted, false);
        if (reason === "expiry") {
          await orm.execute(sql`UPDATE message_batches SET expires_at = now() WHERE id = ${b.id}`);
          await tick();
        } else {
          // This is the same transaction boundary as key revocation. With no worker
          // tick, the executor must hear the committed stop across connections.
          await orm.transaction(async t => {
            await batches.cancelTenantBatchRequests(t, tenant);
            assert.equal(signal.aborted, false);
          });
        }
        await until(async () => signal.aborted, Boolean);
        await until(async () => batches.activeBatchCalls(), n => !n);
        assert.equal((await results(b.id)).stop.type, reason === "expiry" ? "expired" : "canceled");
        assert.equal(seen.filter(prompt => prompt === reason).length, 1);
      } finally { release.resolve(); }
    }
  });

  await t.test("a login outage releases stale and expired claims and its receipts survive batch deletion", async t => {
    const { reserveCall, closeCall, batchMeterAttempt } = await import("../src/model-usage.ts");
    const broken = await create([item("bad")]);
    const expired = await create([item("expired")]);
    const stale = await create([item("lost")], 1);
    const next = await create([item("next")], 1);
    const attempt = crypto.randomUUID();
    await orm.execute(sql`UPDATE message_batch_requests SET state = 'running', attempt = ${attempt}, attempts = 1, heartbeat = now() WHERE batch_id = ${stale.id}`);
    const hold = await batchMeterAttempt.run(attempt, () => reserveCall({ tenant: other, kind: "assistant", provider: "test", model: "test", estimateUsd: 1, priceVersion: 1 }, 0));
    assert.ok(hold.ok);
    await closeCall(hold.id, { estimated: true, costUsd: 0.3 });
    const use = { who: { tenant, keyId: keys[0].slice(0, 8) }, at: new Date().toISOString(), call: { login: "missing-pool", model: "m", status: 200, headers: {}, usage: null } };
    const attempts = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [i, b] of [broken, expired].entries()) {
      const uses = [{ ...use, receipt: { round: i } }];
      await orm.execute(sql`UPDATE message_batch_requests SET state = 'running', attempt = ${attempts[i]}, attempts = 1,
        heartbeat = now(), login_usage = ${JSON.stringify(uses)}::jsonb WHERE batch_id = ${b.id}`);
    }
    await orm.execute(sql`UPDATE message_batches SET expires_at = now() WHERE id = ${expired.id}`);
    await orm.execute(sql`UPDATE message_batch_requests SET heartbeat = now() - interval '1 hour' WHERE batch_id IN (${broken.id}, ${stale.id})`);
    const original = billing.loginPool;
    billing.loginPool = () => null;
    t.after(() => { billing.loginPool = original; });
    await tick();
    assert.equal((await ended(stale.id, 1)).request_counts.errored, 1);
    assert.equal((await ended(next.id, 1)).request_counts.succeeded, 1);
    assert.deepEqual((await orm.execute(sql`SELECT status, cost_usd::float AS cost FROM model_usage WHERE id = ${hold.id}`)).rows, [{ status: "closed", cost: 0 }]);
    assert.equal((await ended(broken.id)).request_counts.errored, 1);
    assert.equal((await ended(expired.id)).request_counts.expired, 1);
    await batches.deleteBatch(tenant, broken.id);
    await batches.deleteBatch(tenant, expired.id);
    const ids = sql.join(attempts.map(a => sql`${a}`), sql`,`);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_login_settlements WHERE attempt IN (${ids}) AND retry_at > now()`)).rowCount, 2);
    const settled: number[] = [];
    billing.loginPool = () => ({
      pick: async () => assert.fail("unexpected login pick"), shareOf: async () => null, record: async () => {},
      batchUsage: { record: async () => ({}), finish: async (receipt, billable) => {
        assert.equal(billable, false);
        settled.push(Number(receipt.round));
      } },
    });
    await orm.execute(sql`UPDATE message_batch_login_settlements SET retry_at = now() WHERE attempt IN (${ids})`);
    await Promise.all([tick(), tick()]);
    assert.deepEqual(settled.sort(), [0, 1]);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_login_settlements WHERE attempt IN (${ids})`)).rowCount, 0);
  });

  await t.test("a claim that commits after its poll is abandoned is returned without dispatch or a spent retry", async () => {
    const b = await create([item("waiting")]);
    let stopped = false, calls = 0;
    let polling!: Promise<void>;
    await orm.transaction(async t => {
      await t.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} FOR UPDATE`);
      polling = batches.tickMessageBatches(60000, async () => { calls++; return { status: 200, body: { type: "message" } }; }, () => stopped);
      await until(() => t.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`), r => !!r.rowCount);
      stopped = true;
    });
    await polling;
    assert.equal(calls, 0);
    assert.deepEqual((await orm.execute(sql`SELECT state, busy_retries FROM message_batch_requests WHERE batch_id = ${b.id}`)).rows, [{ state: "pending", busy_retries: 0 }]);
    // The gateway timestamps the retry and Postgres decides when it is due.
    await until(() => orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id} AND retry_at <= now()`), r => !!r.rowCount);
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
  });

  await t.test("a cheap round resizes its open hold until the item's final decision", async () => {
    const { reserveCall, closeCall } = await import("../src/model-usage.ts");
    for (const status of [200, 400]) {
      const snapshots: unknown[] = [];
      const customer = "resize-" + status;
      const b = await create([item("cheap")]);
      let id: string;
      const held = async () => (await orm.execute(sql`SELECT u.status, u.cost_usd::float AS cost, s.usd::float AS charged
        FROM model_usage u JOIN model_spend s ON s.tenant = u.tenant AND s.scope = 'custday:' || u.customer || ':' || u.day
        WHERE u.id = ${id}`)).rows;
      await batches.tickMessageBatches(60000, async () => {
        const h = await reserveCall({ tenant, kind: "assistant", provider: "test", model: "test",
          estimateUsd: 2, priceVersion: 1, customer, margin: 1.5 }, 0);
        assert.ok(h.ok);
        id = h.id;
        snapshots.push(await held());
        await closeCall(id, { estimated: true, costUsd: 0.1 });
        snapshots.push(await held());
        return { status, body: { type: status === 200 ? "message" : "error" } };
      });
      assert.equal((await ended(b.id)).request_counts[status === 200 ? "succeeded" : "errored"], 1);
      await tick();
      assert.deepEqual(snapshots, [[{ status: "open", cost: 2, charged: 3 }], [{ status: "open", cost: 0.1, charged: 0.15 }]]);
      assert.deepEqual(await held(), status === 200 ? [{ status: "estimated", cost: 0.1, charged: 0.15 }] : [{ status: "closed", cost: 0, charged: 0 }]);
    }
  });

  await t.test("a locked hold and stalled maintenance leave other holds and dispatch moving", async t => {
    const b = await create([item("ready")]);
    const locked = b.id + "/1", available = b.id + "/2";
    t.after(() => orm.execute(sql`DELETE FROM model_usage WHERE id IN (${locked}, ${available})`));
    await orm.execute(sql`INSERT INTO model_usage (id, tenant, day, kind, provider, model, cost_usd, status, price_version, batch_attempt, batch_billable)
      SELECT id, ${tenant}, '2026-12-01', 'assistant', 'test', 'test', 0, 'open', 1, id, false FROM (VALUES (${locked}::text), (${available})) holds(id)`);
    await orm.transaction(async tx => {
      await tx.execute(sql`SELECT 1 FROM model_usage WHERE id = ${locked} FOR UPDATE`);
      // Keep login maintenance blocked even after the unlocked hold settles.
      await tx.execute(sql`LOCK TABLE message_batch_login_settlements IN ACCESS EXCLUSIVE MODE`);
      await Promise.race([poll(), delay(5000, undefined, { ref: false }).then(() => assert.fail("maintenance blocked the poll"))]);
      assert.equal((await ended(b.id)).request_counts.succeeded, 1);
      assert.deepEqual((await tx.execute(sql`SELECT status FROM model_usage WHERE id IN (${locked}, ${available}) ORDER BY id`)).rows,
        [{ status: "open" }, { status: "closed" }]);
    });
    await until(async () => {
      await tick();
      return (await orm.execute(sql`SELECT status FROM model_usage WHERE id = ${locked}`)).rows[0].status;
    }, status => status === "closed");
  });

  await t.test("a full page of failing holds leaves later settlement work eligible", async t => {
    const attempt = crypto.randomUUID();
    const pageTenant = "settle-" + attempt;
    t.after(async () => {
      await orm.execute(sql`DELETE FROM model_usage WHERE tenant = ${pageTenant}`);
    });
    const ids = new Set(Array.from({ length: 100 }, (_, i) => attempt + ":" + (i + 1)));
    const { failed } = rejectHoldCloses(t, ids);
    // The first hundred are unclosable. Historical settled rows cannot take
    // page slots, even if they still carry metadata from an earlier worker.
    await orm.execute(sql`INSERT INTO model_usage
      (id, tenant, day, kind, provider, model, cost_usd, status, price_version, batch_attempt, batch_billable, settled_key, created_at)
      SELECT ${attempt} || ':' || n, ${pageTenant}, '2026-12-01', 'assistant', 'test', 'test', 1,
        CASE WHEN n < 0 THEN 'closed' ELSE 'open' END, 1, ${attempt}, false,
        CASE WHEN n = 0 THEN 'already-settled' END,
        now() - interval '1 day' + n * interval '1 second' FROM generate_series(-100, 101) n`);
    await tick();
    await until(() => orm.execute(sql`SELECT count(*)::int AS n FROM model_usage WHERE tenant = ${pageTenant}
      AND status = 'open' AND batch_settle_after > now()`), r => r.rows[0].n === 100);
    assert.deepEqual(failed, [...ids]);
    await until(async () => {
      await tick();
      return (await orm.execute(sql`SELECT status FROM model_usage WHERE id = ${attempt + ":101"}`)).rows[0].status;
    }, status => status === "closed");
    assert.deepEqual(failed, [...ids]);
    assert.deepEqual((await orm.execute(sql`SELECT status, cost_usd::float AS cost FROM model_usage WHERE id = ${attempt + ":101"}`)).rows,
      [{ status: "closed", cost: 0 }]);
  });

  await t.test("SIGTERM drains a dispatched provider call and leaves new work pending", async () => {
    const b = await create([item("running", params("shutdown drain"))]);
    const child = spawn(process.execPath, ["--input-type=module", "--eval", `
      import { startWorker } from "./src/queue.ts";
      import { loadSettings } from "./src/settings.ts";
      import { setGatewayAccountRouteForTests } from "./src/gateway-door.ts";
      import { setGatewayDepsForTests } from "./src/model-gateway.ts";
      setGatewayAccountRouteForTests((_tenant, want) => want ? { kind: "supply", provider: want.provider } : { kind: "operator" });
      setGatewayDepsForTests({ price: () => ({ version: 1, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 }),
        balance: async () => 100, key: () => "test-key", host: () => process.env.BATCH_TEST_PROVIDER, plainHttp: () => true });
      if (!await loadSettings()) throw new Error("worker settings unavailable");
      startWorker();
      setInterval(() => {}, 1000);
    `], { cwd: path.resolve(import.meta.dirname, ".."), env: { ...process.env, BATCH_TEST_PROVIDER: `127.0.0.1:${(provider.address() as { port: number }).port}`,
      FOLDRUN_RUN_ISOLATION: "container", FOLDRUN_REDIS_URL: "", FOLDRUN_SHUTDOWN_GRACE_MS: "8000" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", d => { output += d; });
    child.stderr.on("data", d => { output += d; });
    const exited = new Promise(resolve => child.once("exit", resolve));
    try {
      await until(async () => seen.includes("shutdown drain") || child.exitCode !== null, Boolean, 30000)
        .catch(e => assert.fail(`${e.message}\n${output}`));
      assert.ok(seen.includes("shutdown drain"), output);
      child.kill("SIGTERM");
      await until(async () => output.includes("worker.stopping"), Boolean);
      const queued = await create([item("next")]);
      await delay(500); // Past shutdown's first 250 ms check, with only the batch call in flight.
      drainReply.resolve();
      assert.equal(await exited, 0, output);
      assert.equal((await get(b.id)).request_counts.succeeded, 1);
      assert.equal((await get(queued.id)).request_counts.processing, 1);
      await request("POST", "/" + queued.id + "/cancel");
    } finally {
      drainReply.resolve();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  });

  await t.test("expiry, retention and a revoked submitting key", async () => {
    const echo = await create([item("unicode", params("echo\0"))]);
    await tick();
    await ended(echo.id);
    assert.equal((await results(echo.id)).unicode.message.content[0].text, "echo\0");
    const lateCancel = await create([item("late")]);
    await orm.execute(sql`UPDATE message_batches SET expires_at = now() - interval '1 minute' WHERE id = ${lateCancel.id}`);
    await request("POST", "/" + lateCancel.id + "/cancel");
    assert.equal((await results(lateCancel.id)).late.type, "expired");
    const b = await create([item("old")]);
    await orm.execute(sql`UPDATE message_batches SET expires_at = now() - interval '1 minute' WHERE id = ${b.id}`);
    await tick();
    assert.equal((await results(b.id)).old.type, "expired");
    await orm.execute(sql`UPDATE message_batches SET created_at = now() - interval '29 days 1 minute' WHERE id = ${b.id}`);
    const archived = await get(b.id);
    assert.equal(Date.parse(archived.archived_at), Date.parse(archived.created_at) + 29 * 86400_000);
    assert.equal(archived.results_url, null);
    assert.equal((await request("GET", "/" + b.id + "/results")).status, 404);
    await tick();
    assert.deepEqual(await get(b.id), archived);
    assert.equal((await request("GET", "/" + b.id + "/results")).status, 404);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id = ${b.id}`)).rowCount, 0);
    const revoked = await create([item("revoked")], 2);
    await revokeApiKeyDb(tenant, keys[2].slice(0, 8));
    await tick();
    await ended(revoked.id);
    assert.equal((await results(revoked.id)).revoked.error.error.type, "authentication_error");
  });

  await t.test("direct and batched calls meter the same key, customer, payer and price", async () => {
    const headers = { "x-api-key": keys[0], "x-foldrun-customer": "batch-customer", "content-type": "application/json" };
    const send = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    const direct = await send("/v1/messages", params());
    assert.equal(direct.status, 200, await direct.text());
    const created = await send("/v1/messages/batches", { requests: [item("same")] });
    const b = await created.json();
    assert.equal(created.status, 200, JSON.stringify(b));
    await tick();
    assert.equal((await ended(b.id)).request_counts.succeeded, 1);
    await tick();
    const { rows } = await orm.execute(sql`SELECT job, customer, payer, payer_reason, cost_usd, margin, status FROM model_usage
      WHERE tenant = ${tenant} AND customer = 'batch-customer' ORDER BY created_at`);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].job, "gateway:" + keys[0].slice(0, 8));
    assert.equal(Number(rows[0].cost_usd), 0.00045);
    assert.deepEqual(rows[1], rows[0]);
  });

  await t.test("a submission authenticated before revocation waits for the deleting transaction", async () => {
    const keyId = keys[3].slice(0, 8);
    let submission!: Promise<void>;
    await orm.transaction(async t => {
      await revokeApiKeyDb(tenant, keyId, t);
      submission = assert.rejects(
        batches.createBatch(tenant, keyId, null, null, {}, { requests: [item("late")] }),
        (e: unknown) => e instanceof batches.BatchError && e.status === 401,
      );
      // Keep the revocation uncommitted until the submission reaches its key check.
      await until(async () => (await t.execute(sql`SELECT 1 FROM pg_locks
        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rowCount, n => !!n);
    });
    await submission;
  });

  await t.test("tenant deletion cancels queued work, releases running and suspended holds, and erases its batches", async t => {
    const { deleteTenant } = await import("../src/tenant-delete.ts");
    const { batchMeterAttempt, reserveCall, closeCall } = await import("../src/model-usage.ts");
    busyFollowup = 0;
    const tool = await create([item("resume", { ...params("retry second round"), tools: [{ type: "web_search_20250305", name: "web_search" }] })]);
    await tick();
    const suspended = await until(() => orm.execute(sql`SELECT u.id FROM model_usage u JOIN message_batch_requests r ON u.batch_attempt = r.attempt
      WHERE r.batch_id = ${tool.id} AND r.state = 'pending' AND r.continuation IS NOT NULL AND u.status = 'open'`), r => !!r.rowCount);

    const b = await create([item("running"), item("pending")]);
    const attempt = crypto.randomUUID();
    await orm.execute(sql`UPDATE message_batch_requests SET state = 'running', attempt = ${attempt}, attempts = 1,
      started_at = now(), heartbeat = now() WHERE batch_id = ${b.id} AND custom_id = 'running'`);
    const reserve = () => batchMeterAttempt.run(attempt, () => reserveCall({
      tenant, kind: "assistant", provider: "test", model: "test", estimateUsd: 1, priceVersion: 1, customer: "delete-test",
    }, 0));
    const hold = await reserve();
    assert.ok(hold.ok);
    const kept = await create([item("pending")], 1);
    const { rows: before } = await orm.execute(sql`SELECT id FROM message_batches WHERE tenant = ${tenant}`);
    const remove = () => deleteTenant(tenant, { confirm: tenant, by: "batch-test" });
    const failure = rejectHoldCloses(t, new Set([hold.id]));
    await assert.rejects(remove(), (e: Error) => e === failure.fault || e.cause === failure.fault);
    assert.deepEqual(failure.failed, [hold.id]);
    assert.equal((await batches.getBatch(tenant, b.id)).counts.canceled, 2);
    assert.equal((await batches.getBatch(tenant, tool.id)).counts.canceled, 1);
    await assert.rejects(reserve(), /batch attempt has ended/);
    assert.deepEqual((await orm.execute(sql`SELECT status, batch_attempt, batch_billable FROM model_usage WHERE id = ${hold.id}`)).rows,
      [{ status: "open", batch_attempt: attempt, batch_billable: false }]);
    failure.restore();
    await remove();
    // A late provider reply cannot charge the released hold again.
    await closeCall(hold.id, { estimated: true, costUsd: 1 });

    const ids = [hold.id, ...suspended.rows.map(r => r.id)];
    const closed = await orm.execute(sql`SELECT status, cost_usd::float AS cost, batch_attempt FROM model_usage WHERE id IN (${sql.join(ids.map(id => sql`${id}`), sql`,`)})`);
    assert.deepEqual(closed.rows, ids.map(() => ({ status: "closed", cost: 0, batch_attempt: null })));
    assert.equal((await orm.execute(sql`SELECT usd::float AS usd FROM model_spend WHERE tenant = ${tenant} AND scope LIKE 'custday:delete-test:%'`)).rows[0].usd, 0);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batches WHERE tenant = ${tenant}`)).rowCount, 0);
    assert.equal((await orm.execute(sql`SELECT 1 FROM message_batch_requests WHERE batch_id IN (${sql.join(before.map(r => sql`${r.id}`), sql`,`)})`)).rowCount, 0);
    assert.equal((await batches.getBatch(other, kept.id)).counts.processing, 1);
    assert.equal((await orm.execute(sql`SELECT state FROM message_batch_requests WHERE batch_id = ${kept.id}`)).rows[0].state, "pending");
  });
});
