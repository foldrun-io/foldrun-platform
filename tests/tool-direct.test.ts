// The direct tool routes (FOL-520): POST /v1/search, /v1/fetch, /v1/debate and GET /v1/<tool>/{id}, in the tool
// routes' one envelope, with one claim store (tool_calls) and one meter entry per invocation. In memory here; the
// store's SQL is tests/tool-calls-pg.test.ts.
//
//   node --test tests/tool-direct.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-tool-direct-"));
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_REDIS_URL;
delete process.env.REDIS_URL;

const door = await import("../src/gateway-door.ts");
const gw = await import("../src/model-gateway.ts");
const tc = await import("../src/tool-calls.ts");
const direct = await import("../src/tool-direct.ts");

type Json = Record<string, unknown>;
type ApiKeyRow = NonNullable<Awaited<ReturnType<typeof import("../src/api-keys-db.ts").findApiKeyByHashDb>>>;
const sha = (k: string) => crypto.createHash("sha256").update(k).digest("hex");
const base = { prefix: "mda_abcdef12", label: "cc", tenant: "acme", createdAt: new Date().toISOString(), revokedAt: null, role: "viewer", workspaces: null, purpose: "gateway", gateway: { capUsd: 5, dailyUsd: null } };
const keyA = { ...base, id: "k1", hash: sha("mda_a") } as ApiKeyRow;
const keyB = { ...base, id: "k2", hash: sha("mda_b") } as ApiKeyRow;
const keyOther = { ...base, id: "k9", tenant: "globex", hash: sha("mda_other") } as ApiKeyRow;
const keyStrict = { ...base, id: "k3", hash: sha("mda_strict"), requireCustomer: true } as ApiKeyRow;
const KEYS = [keyA, keyB, keyOther, keyStrict];

/** The meter, as a ledger: every hold taken, and how each was closed. */
type Hold = { id: string; tool: string; tenant: string; closed: boolean | null };
function meter(refuse: () => string | { message: string; status: number; code?: string } | null = () => null) {
  const holds: Hold[] = [];
  const hold: typeof gw.holdToolCall = async (who, tool) => {
    const why = refuse();
    if (why) return typeof why === "string" ? { ok: false, message: why } : { ok: false, ...why };
    const h: Hold = { id: `mu_${holds.length + 1}`, tool, tenant: who.tenant, closed: null };
    holds.push(h);
    return { ok: true, hold: { id: h.id, usd: 0.01 }, close: async (ok) => void (h.closed ??= ok) };
  };
  return { holds, hold };
}

/** A gate a test opens itself: a runner waits on it, never on a timer (lessons, 3 Dec 2026). */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
}

async function withDoor(runners: (calls: string[]) => Json, fn: (ctx: { port: number; calls: string[]; holds: Hold[]; post: (tool: string, body: unknown, o?: { key?: string; idem?: string; wait?: number; headers?: Record<string, string> }) => Promise<Response>; get: (p: string, key?: string, headers?: Record<string, string>) => Promise<Response> }) => Promise<void>, refuse?: () => string | { message: string; status: number; code?: string } | null) {
  const d = await door.startGatewayDoor(0);
  gw.setGatewayDepsForTests({ balance: async () => 10, key: () => "real-anthropic-key-0000" });
  door.setGatewayKeyLookupForTests(async (h) => KEYS.find((k) => k.hash === h) ?? null);
  door.setGatewayTouchForTests(async () => {});
  const calls: string[] = [];
  door.setServerToolRunnersForTests(() => runners(calls) as never);
  const m = meter(refuse);
  door.setDirectToolHoldForTests(m.hold);
  // A row's hold is settled by its id (tool-calls.ts), as the meter's own close would.
  tc.setHoldCloserForTests(async (holdId, o) => {
    const h = m.holds.find((x) => x.id === holdId);
    if (h) h.closed ??= "costUsd" in o && (o.costUsd ?? 0) > 0;
  });
  tc.resetToolCallsForTests();
  const post = (tool: string, body: unknown, o: { key?: string; idem?: string; wait?: number; headers?: Record<string, string> } = {}) =>
    fetch(`http://127.0.0.1:${d.port}/v1/${tool}${o.wait !== undefined ? `?wait=${o.wait}` : ""}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": o.key ?? "mda_a", ...(o.idem ? { "idempotency-key": o.idem } : {}), ...(o.headers ?? {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const get = (p: string, key = "mda_a", headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${d.port}${p}`, { headers: { "x-api-key": key, ...headers } });
  try {
    await fn({ port: d.port, calls, holds: m.holds, post, get });
  } finally {
    await door.drainDirectTools(5_000);
    tc.resetToolCallsForTests();
    door.setDirectToolHoldForTests(null);
    tc.setHoldCloserForTests(null);
    door.setServerToolRunnersForTests(null);
    door.setGatewayTouchForTests(null);
    door.setGatewayKeyLookupForTests(null);
    gw.setGatewayDepsForTests(null);
    await d.close();
  }
}

const searchRunners = (results = [{ url: "https://a.com/x", title: "A", snippet: "about a", page_age: "2 days" }, { url: "https://b.com/y", title: "B", snippet: "b" }], wait?: Promise<void>) => (calls: string[]) => ({
  async search(q: { query: string; allowed_domains?: string[] }, ctx: { signal?: AbortSignal }) {
    calls.push(`search:${q.query}:${(q.allowed_domains ?? []).join(",")}`);
    if (wait) await wait;
    if (ctx.signal?.aborted) return { error: "unavailable" };
    return { results, via: "fake" };
  },
  async fetchPage() {
    throw new Error("not this one");
  },
});

test("POST /v1/search: the envelope in, {id, tool, status, result, usage} out at 200; the domain lists hold; one hold, charged once", async () => {
  await withDoor(searchRunners(), async ({ post, calls, holds }) => {
    const r = await post("search", { input: { query: "what is a" }, options: { blocked_domains: ["b.com"] } });
    assert.equal(r.status, 200);
    const j = (await r.json()) as Json;
    assert.match(String(j.id), /^search_[A-Za-z0-9_-]{16}$/);
    assert.equal(j.tool, "search");
    assert.equal(j.status, "succeeded");
    assert.deepEqual(j.result, { query: "what is a", results: [{ url: "https://a.com/x", title: "A", snippet: "about a", page_age: "2 days" }] });
    assert.deepEqual(j.usage, { requests: 1 });
    assert.ok(typeof j.expires_at === "string");
    assert.deepEqual(calls, ["search:what is a:"]);
    assert.deepEqual(holds.map((h) => [h.tool, h.closed]), [["web_search", true]], "one hold, charged");
  });
});

test("refused before acceptance: the API's error envelope, no id, nothing held, the runner never asked", async () => {
  await withDoor(searchRunners(), async ({ post, calls, holds, port }) => {
    for (const [body, why, status] of [
      ["not json", /the body is JSON/, 400],
      [{ query: "x" }, /query is not a field of a search request/, 400],
      [{ input: { query: "" } }, /input.query is the text/, 400],
      [{ input: { query: "x", extra: 1 } }, /input.extra is not a field/, 400],
      [{ input: { query: "x" }, options: { fast: true } }, /options.fast is not an option/, 400],
      [{ input: { query: "x" }, options: { allowed_domains: ["a.com"], blocked_domains: ["b.com"] } }, /cannot both be set/, 400],
      [{ input: { query: "x" }, options: { allowed_domains: ["https://a.com"] } }, /is not valid/, 400],
      [{ input: { query: "q".repeat(401) } }, /at most 400/, 413],
    ] as const) {
      const r = await post("search", body);
      assert.equal(r.status, status, JSON.stringify(body));
      const e = (await r.json()) as { type: string; error: { message: string } };
      assert.equal(e.type, "error");
      assert.match(e.error.message, why);
    }
    assert.equal((await post("search", { input: { query: "x" } }, { wait: 61 })).status, 400, "wait is 0 to 60");
    assert.equal((await post("search", { input: { query: "x" } }, { idem: "bad key" })).status, 400);
    assert.equal((await post("search", { input: { query: "x" } }, { key: "mda_strict" })).status, 400, "a required customer named by none");
    const anon = await fetch(`http://127.0.0.1:${port}/v1/search`, { method: "POST", body: "{}" });
    assert.equal(anon.status, 401);
    await anon.text();
    assert.deepEqual(calls, []);
    assert.deepEqual(holds, []);
  });
});

test("the meter refuses: 402 before anything runs, and the Idempotency-Key is free again for a retry", async () => {
  let broke = true;
  await withDoor(searchRunners(), async ({ post, calls, holds }) => {
    const r = await post("search", { input: { query: "x" } }, { idem: "k-1" });
    assert.equal(r.status, 402);
    assert.equal(((await r.json()) as { error: { code?: string; foldrun?: unknown } }).error !== undefined, true);
    assert.deepEqual(calls, [], "nothing ran");
    broke = false;
    const again = await post("search", { input: { query: "x" } }, { idem: "k-1" });
    assert.equal(again.status, 200, "the key was freed by the refusal");
    await again.text();
    assert.equal(holds.length, 1);
  }, () => (broke ? "the plan and the wallet do not cover it" : null));
});

test("a wallet refusal of a tool says \"foldrun's tools:\" once and keeps its wallet_only_unfunded code (plan_claude_only)", async () => {
  await withDoor(searchRunners(), async ({ post, calls }) => {
    const r = await post("search", { input: { query: "x" } });
    assert.equal(r.status, 402);
    const e = ((await r.json()) as { error: { code?: string; message: string } }).error;
    assert.equal(e.code, "wallet_only_unfunded", "not tool_refused");
    assert.equal(e.message.split("foldrun's tools:").length - 1, 1, e.message);
    assert.deepEqual(calls, []);
  }, () => ({ status: 402, code: "wallet_only_unfunded", message: "foldrun's tools: web_search is paid from wallet top-ups, not from a plan's credit" }));
});

test("wait=0: 202 with Location, the poll answers 202 then the envelope; only the key that started it reads it", async () => {
  const g = gate();
  await withDoor(searchRunners(undefined, g.p), async ({ post, get, holds }) => {
    const r = await post("search", { input: { query: "slow" } }, { wait: 0 });
    assert.equal(r.status, 202);
    const loc = r.headers.get("location")!;
    assert.match(loc, /^\/v1\/search\/search_[A-Za-z0-9_-]{16}$/);
    assert.equal(r.headers.get("retry-after"), "2");
    const j = (await r.json()) as Json;
    assert.deepEqual([j.status, j.usage, `/v1/search/${j.id}`], ["running", null, loc]);
    const p1 = await get(loc);
    assert.equal(p1.status, 202);
    assert.equal(((await p1.json()) as Json).status, "running");
    for (const [key, why] of [["mda_b", "another key of the same account"], ["mda_other", "another account"]] as const) {
      const no = await get(loc, key);
      assert.equal(no.status, 404, why);
      await no.text();
    }
    const asCustomer = await get(loc, "mda_a", { "x-foldrun-customer": "cust-1" });
    assert.equal(asCustomer.status, 404, "the same key under a customer the call was not made for");
    await asCustomer.text();
    const wrongTool = await get(loc.replace("/v1/search/", "/v1/fetch/"));
    assert.equal(wrongTool.status, 404, "another tool's path");
    await wrongTool.text();
    g.open();
    const p2 = await get(`${loc}?wait=10`);
    assert.equal(p2.status, 200);
    const done = (await p2.json()) as Json;
    assert.deepEqual([done.id, done.status, done.usage], [j.id, "succeeded", { requests: 1 }]);
    assert.deepEqual(holds.map((h) => h.closed), [true], "charged once, when it ended");
  });
});

test("a plain call that ends inside its wait leaves no row, and a keyed fast 200's id is never pollable", async () => {
  await withDoor(searchRunners(), async ({ post, get }) => {
    const plain = (await (await post("search", { input: { query: "x" } })).json()) as Json;
    assert.equal(await tc.getToolCall(String(plain.id)), null, "no row for a plain 200");
    const keyed = (await (await post("search", { input: { query: "x" } }, { idem: "k-200" })).json()) as Json;
    assert.ok(await tc.getToolCall(String(keyed.id)), "a keyed call keeps its row");
    for (const id of [plain.id, keyed.id]) {
      const r = await get(`/v1/search/${id}`);
      assert.equal(r.status, 404);
      await r.text();
    }
  });
});

test("Idempotency-Key: the same key replays the first answer free (one runner call, one hold); another input is 422; still running is 409; after a 202 the 202 again", async () => {
  const g = gate();
  let slow = false;
  await withDoor((calls) => ({
    async search(q: { query: string }) {
      calls.push(q.query);
      if (slow) await g.p;
      return { results: [], via: "fake" };
    },
    async fetchPage() {
      throw new Error("no");
    },
  }), async ({ post, calls, holds }) => {
    const first = await post("search", { input: { query: "x" } }, { idem: "k-1" });
    const one = (await first.json()) as Json;
    const again = await post("search", { input: { query: "x" } }, { idem: "k-1" });
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(await again.json(), one, "the same id and answer");
    // The same input written another way (key order) is the same call.
    const reordered = await post("search", { options: {}, input: { query: "x" } }, { idem: "k-1" });
    assert.equal(reordered.status, 200);
    await reordered.text();
    const other = await post("search", { input: { query: "y" } }, { idem: "k-1" });
    assert.equal(other.status, 422);
    assert.equal(((await other.json()) as { error: { code?: string } }).error.code ?? "idempotency_conflict", "idempotency_conflict");
    // The same key on another tool, or for another key, is another call.
    assert.equal((await post("search", { input: { query: "x" } }, { idem: "k-1", key: "mda_b" })).status, 200);
    assert.deepEqual(calls, ["x", "x"]);
    assert.equal(holds.length, 2, "one hold per invocation");
    slow = true;
    const pending = await post("search", { input: { query: "z" } }, { idem: "k-2", wait: 0 });
    assert.equal(pending.status, 202);
    const pj = (await pending.json()) as Json;
    const replay202 = await post("search", { input: { query: "z" } }, { idem: "k-2", wait: 0 });
    assert.equal(replay202.status, 202, "a committed 202 is replayed as that 202");
    assert.equal(replay202.headers.get("location"), `/v1/search/${pj.id}`);
    assert.deepEqual(await replay202.json(), pj);
    // Claimed, not answered yet: a second caller while the first waits.
    const waiting = post("search", { input: { query: "w" } }, { idem: "k-3", wait: 30 });
    for (let i = 0; i < 100 && !calls.includes("w"); i++) await new Promise((r) => setTimeout(r, 10));
    const busy = await post("search", { input: { query: "w" } }, { idem: "k-3", wait: 0 });
    assert.equal(busy.status, 409);
    assert.equal(busy.headers.get("retry-after"), "5");
    await busy.text();
    g.open();
    assert.equal((await waiting).status, 200);
    assert.deepEqual(calls.filter((c) => c === "z" || c === "w"), ["z", "w"], "never run twice");
  });
});

test("a caller that leaves does not stop the call: it ends and is charged as it ran", async () => {
  const g = gate();
  let sawAbort: boolean | null = null;
  let started = false;
  await withDoor(() => ({
    async search(_q: unknown, ctx: { signal?: AbortSignal }) {
      started = true;
      await g.p;
      sawAbort = ctx.signal?.aborted ?? false;
      return { results: [], via: "fake" };
    },
    async fetchPage() {
      throw new Error("no");
    },
  }), async ({ port, holds }) => {
    // Gone in the middle of its wait, before any answer: the call is not cut.
    const ac = new AbortController();
    const p = fetch(`http://127.0.0.1:${port}/v1/search?wait=30`, { method: "POST", headers: { "x-api-key": "mda_a", "content-type": "application/json" }, body: JSON.stringify({ input: { query: "x" } }), signal: ac.signal }).catch((e: Error) => e);
    for (let i = 0; i < 200 && !started; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(started);
    ac.abort();
    assert.ok((await p) instanceof Error);
    await new Promise((r) => setTimeout(r, 50));
    g.open();
    for (let i = 0; i < 200 && sawAbort === null; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(sawAbort, false, "the call's own signal, not the caller's socket");
    for (let i = 0; i < 200 && holds[0]?.closed == null; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(holds.map((h) => h.closed), [true], "it ran, so it is charged");
  });
});

test("a failed call is a failed status, free; the vendor's refusal is not the caller's error", async () => {
  await withDoor(() => ({
    async search() {
      return { error: "too_many_requests" };
    },
    async fetchPage() {
      return { error: "url_not_accessible" };
    },
  }), async ({ post, holds }) => {
    const r = await post("search", { input: { query: "x" } });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { status: string; error: { type: string; message: string }; usage: Json };
    assert.deepEqual([j.status, j.error.type, j.usage], ["failed", "too_many_requests", { requests: 0 }]);
    const f = (await (await post("fetch", { input: { url: "https://example.com/" } })).json()) as { status: string; error: { type: string } };
    assert.deepEqual([f.status, f.error.type], ["failed", "url_not_accessible"]);
    assert.deepEqual(holds.map((h) => [h.tool, h.closed]), [["web_search", false], ["web_fetch", false]], "held, then given back");
  });
});

test("POST /v1/fetch: any public http(s) URL; the domain lists and the credential rule hold on every redirect hop", async () => {
  let allow: ((u: string) => boolean) | null = null;
  await withDoor((calls) => ({
    async search() {
      return { error: "unavailable" };
    },
    async fetchPage(url: string, opts: { maxChars: number; allow: (u: string) => boolean }) {
      calls.push(`${url}:${opts.maxChars}`);
      allow = opts.allow;
      return { page: { url, title: "T", text: "x".repeat(50), mediaType: "text/html", retrievedAt: "2026-12-04T00:00:00.000Z" }, via: "fake" };
    },
  }), async ({ post, calls }) => {
    const r = await post("fetch", { input: { url: "https://docs.example.com/p?token=mine" }, options: { allowed_domains: ["example.com"], max_chars: 20 } });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { result: Json; usage: Json };
    assert.deepEqual(j.result, { url: "https://docs.example.com/p?token=mine", title: "T", media_type: "text/html", text: "x".repeat(20), truncated: true, retrieved_at: "2026-12-04T00:00:00.000Z" });
    assert.deepEqual(calls, ["https://docs.example.com/p?token=mine:20"]);
    const a = allow!;
    assert.ok(a("https://example.com/next?token=mine"), "the credential the caller wrote");
    assert.ok(!a("https://example.com/next?token=theirs"), "a credential a redirect added");
    assert.ok(!a("https://evil.test/"), "outside allowed_domains");
    for (const [body, why] of [
      [{ input: { url: "ftp://example.com/" } }, /http\(s\) URL/],
      [{ input: { url: "https://example.com/" }, options: { allowed_domains: ["other.com"] } }, /outside options.allowed_domains/],
      [{ input: { url: "https://example.com/" }, options: { max_chars: 0 } }, /max_chars/],
    ] as const) {
      const bad = await post("fetch", body);
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.match(((await bad.json()) as { error: { message: string } }).error.message, why);
    }
  });
});

test("POST /v1/debate: the second model's answer in the envelope with its tokens; who answers must be said; an empty answer is a failed status", async () => {
  let next: Json = { result: { model: "openai/gpt-x", text: "Verdict: stands", usage: { input_tokens: 120, output_tokens: 40 } }, via: "openai" };
  const asked: Json[] = [];
  await withDoor(() => ({
    async search() {
      return { error: "unavailable" };
    },
    async fetchPage() {
      return { error: "unavailable" };
    },
    async consult(q: Json) {
      asked.push(q);
      return next;
    },
  }), async ({ post, holds }) => {
    const r = await post("debate", { input: { topic: "Ship it?", position: "Yes" }, options: { model: "openai/gpt-x", max_tokens: 2000 } });
    assert.equal(r.status, 200);
    const j = (await r.json()) as Json;
    assert.deepEqual([j.tool, j.status, j.result, j.usage], ["debate", "succeeded", { model: "openai/gpt-x", text: "Verdict: stands" }, { input_tokens: 120, output_tokens: 40 }]);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.model, "openai/gpt-x");
    assert.equal(asked[0]!.maxTokens, 2000);
    assert.match(String(asked[0]!.prompt), /Question:\nShip it\?/);
    assert.deepEqual(holds, [], "metered by the model call itself, never a second hold");
    for (const [body, why] of [
      [{ input: { topic: "x" } }, /say who answers/],
      [{ input: { topic: "x" }, options: { model: "nope" } }, /provider\/model/],
      [{ input: { topic: "x" }, options: { against: "nobody" } }, /against names the provider/],
      [{ input: { position: "x" }, options: { against: "anthropic" } }, /topic is the question/],
      [{ input: { topic: "x" }, options: { against: "anthropic", max_tokens: 5 } }, /max_tokens/],
    ] as const) {
      const bad = await post("debate", body);
      assert.equal(bad.status, 400, JSON.stringify(body));
      assert.match(((await bad.json()) as { error: { message: string } }).error.message, why);
    }
    next = { result: { model: "openai/gpt-x", text: "  ", usage: { input_tokens: 10, output_tokens: 1 } }, via: "openai" };
    const empty = (await (await post("debate", { input: { topic: "x" }, options: { against: "anthropic" } })).json()) as { status: string; error: { type: string }; usage: Json };
    assert.deepEqual([empty.status, empty.error.type, empty.usage], ["failed", "unavailable", { input_tokens: 10, output_tokens: 1 }], "paid for, said as no answer");
  });
});

test("the sweep: a row a dead replica left running past its deadline ends failed/outcome_unknown, its hold given back; a finished row's open hold is settled from its state", async () => {
  tc.resetToolCallsForTests();
  const closed: [string, number][] = [];
  tc.setHoldCloserForTests(async (id, o) => void closed.push([id, "costUsd" in o && o.costUsd !== undefined ? o.costUsd : -1]));
  try {
    const t0 = Date.now();
    const mk = (tool: "search" | "fetch", idem: string) => ({ id: tc.newToolCallId(tool), tenant: "acme", keyId: "k1", customer: "", tool, idem, fingerprint: "f", deadlineMs: 60_000 });
    const dead = mk("search", "d");
    const c = (await tc.claimToolCall(dead, t0)) as { owner: string };
    await tc.setHold(dead.id, c.owner, { id: "mu_dead", usd: 0.01 });
    const done = mk("fetch", "e");
    const c2 = (await tc.claimToolCall(done, t0)) as { owner: string };
    await tc.setHold(done.id, c2.owner, { id: "mu_done", usd: 0.001 });
    assert.ok(await tc.finishToolCall(done.id, c2.owner, { state: "succeeded", result: { ok: 1 }, usage: { requests: 1 } }, null, t0));
    // Inside the deadline and grace: left alone.
    assert.deepEqual(await tc.sweepToolCalls(t0 + 60_000), { ended: 0, settled: 0, pruned: 0 });
    const later = t0 + 60_000 + tc.STALE_GRACE_MS + 1;
    assert.deepEqual(await tc.sweepToolCalls(later), { ended: 1, settled: 1, pruned: 0 });
    assert.deepEqual(closed.sort(), [["mu_dead", 0], ["mu_done", 0.001]], "the dead one given back, the finished one charged its price");
    const r = (await tc.getToolCall(dead.id))!;
    assert.deepEqual([r.state, r.error?.type, r.holdSettled], ["failed", "outcome_unknown", true]);
    // Its owner's late finish changes nothing: never charged, never answered as done.
    assert.equal(await tc.finishToolCall(dead.id, c.owner, { state: "succeeded", result: {}, usage: { requests: 1 } }), false);
    // A retry under its key gets the unknown answer, and the key never runs it again.
    const replay = await tc.claimToolCall(dead, later);
    assert.equal(replay.kind, "replay");
    assert.equal(((replay as { body: Json }).body.error as Json).type, "outcome_unknown");
    assert.deepEqual(await tc.sweepToolCalls(later + 1), { ended: 0, settled: 0, pruned: 0 }, "settled once");
    assert.equal((await tc.sweepToolCalls(t0 + tc.KEEP_MS + 1)).pruned, 2, "gone after a day");
  } finally {
    tc.setHoldCloserForTests(null);
    tc.resetToolCallsForTests();
  }
});

test("checkDirectCall: one body shape for every tool, nothing else accepted", () => {
  const p = { modelProvider: (m: string) => (m.startsWith("openai/") ? "openai" : null), known: (x: string) => x === "anthropic" || x === "openai" };
  assert.deepEqual(direct.checkDirectCall("search", { input: { query: " hi " } }, p), { tool: "search", input: { query: "hi" }, options: {} });
  assert.ok("error" in direct.checkDirectCall("search", [], p));
  assert.ok("error" in direct.checkDirectCall("fetch", { input: { url: "https://a.b/" }, other: 1 }, p));
  const d = direct.checkDirectCall("debate", { input: { topic: "t", context: "c" }, options: { against: "anthropic" } }, p);
  assert.ok(!("error" in d) && d.tool === "debate" && d.prompt.includes("Context it gave:\nc"));
  assert.equal(tc.fingerprintOf("search", { query: "x" }, { a: 1, b: [2] }), tc.fingerprintOf("search", { query: "x" }, { b: [2], a: 1 }));
  assert.notEqual(tc.fingerprintOf("search", { query: "x" }, {}), tc.fingerprintOf("fetch", { query: "x" }, {}));
});

test("Codex r1: the meter's own 503 is a 503 to retry, never a payment refusal", async () => {
  await withDoor(searchRunners(), async ({ post, calls }) => {
    const r = await post("search", { input: { query: "x" } }, { idem: "k-503" });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("retry-after"), "5");
    await r.text();
    assert.deepEqual(calls, []);
  }, () => ({ message: "the account's plan could not be read", status: 503 }));
});

test("Codex r1: wait=0 always answers the pollable 202, even for a call that ends at once", async () => {
  await withDoor(searchRunners(), async ({ post, get }) => {
    const r = await post("search", { input: { query: "fast" } }, { wait: 0 });
    assert.equal(r.status, 202);
    const loc = r.headers.get("location")!;
    await r.text();
    const done = await get(`${loc}?wait=5`);
    assert.equal(done.status, 200);
    assert.equal(((await done.json()) as Json).status, "succeeded");
  });
});

test("Codex r1: a debate the door refused before sending is a refusal (402), and the Idempotency-Key is free for a retry", async () => {
  let next: Json = { error: "payment_required" };
  await withDoor(() => ({
    async search() {
      return { error: "unavailable" };
    },
    async fetchPage() {
      return { error: "unavailable" };
    },
    async consult() {
      return next;
    },
  }), async ({ post }) => {
    const r = await post("debate", { input: { topic: "x" }, options: { against: "anthropic" } }, { idem: "d-1" });
    assert.equal(r.status, 402);
    const e = (await r.json()) as { id?: string; type: string };
    assert.equal(e.type, "error");
    assert.equal(e.id, undefined, "no id: nothing was accepted");
    next = { result: { model: "openai/x", text: "Verdict: stands", usage: { input_tokens: 1, output_tokens: 1 } }, via: "openai" };
    const again = await post("debate", { input: { topic: "x" }, options: { against: "anthropic" } }, { idem: "d-1" });
    assert.equal(again.status, 200, "the refusal left the key free");
    assert.equal(((await again.json()) as Json).status, "succeeded");
    // One that may have reached the model is a failed call, kept under its key: never run twice.
    next = { error: "unavailable", maybeCharged: true };
    const sent = await post("debate", { input: { topic: "y" }, options: { against: "anthropic" } }, { idem: "d-2" });
    assert.equal(sent.status, 200);
    const sj = (await sent.json()) as Json;
    assert.equal(sj.status, "failed");
    const replay = await post("debate", { input: { topic: "y" }, options: { against: "anthropic" } }, { idem: "d-2" });
    assert.deepEqual(await replay.json(), sj);
  });
});

test("Codex r1: a fetch's credential rule compares parsed values: an encoded token matches itself; a token only in the path does not pass", async () => {
  let allow: ((u: string) => boolean) | null = null;
  await withDoor(() => ({
    async search() {
      return { error: "unavailable" };
    },
    async fetchPage(url: string, opts: { allow: (u: string) => boolean }) {
      allow = opts.allow;
      return { page: { url, title: "T\u0000", text: "a\u0000b\ud83d", mediaType: "text/plain", retrievedAt: "2026-12-04T00:00:00.000Z" }, via: "fake" };
    },
  }), async ({ post }) => {
    const r = await post("fetch", { input: { url: "https://a.example/abc/p?sig=a%2Bb" } });
    assert.equal(r.status, 200);
    const j = (await r.json()) as { result: { text: string; title: string } };
    assert.deepEqual([j.result.title, j.result.text], ["T", "ab\ufffd"], "NUL out, a lone surrogate made whole: storable in jsonb");
    assert.ok(allow!("https://a.example/next?sig=a%2Bb"), "the caller's own encoded token");
    assert.ok(!allow!("https://a.example/next?sig=abc"), "a redirect's token that is only a substring of the path");
  });
});

test("Codex r1: a poll by a stranger never ends another key's stale row", async () => {
  tc.resetToolCallsForTests();
  await withDoor(searchRunners(), async ({ get }) => {
    const c = { id: tc.newToolCallId("search"), tenant: "acme", keyId: "k1", customer: "", tool: "search" as const, idem: null, fingerprint: "f", deadlineMs: -10 * 60_000 };
    assert.ok(await tc.insertDetached(c, "own", { status: "running" }, null));
    const r = await get(`/v1/search/${c.id}`, "mda_b");
    assert.equal(r.status, 404);
    await r.text();
    assert.equal((await tc.getToolCall(c.id))!.state, "running", "left for its owner or the sweep");
    const mine = await get(`/v1/search/${c.id}`);
    assert.equal(((await mine.json()) as { error: { type: string } }).error.type, "outcome_unknown");
  });
});

test("Codex r1: a hold the hosted settle would zero is left to the tool call that owns it", async () => {
  tc.resetToolCallsForTests();
  const c = { id: tc.newToolCallId("search"), tenant: "acme", keyId: "k1", customer: "", tool: "search" as const, idem: null, fingerprint: "f", deadlineMs: 60_000 };
  assert.ok(await tc.insertDetached(c, "own", {}, { id: "mu_x", usd: 0.01 }));
  assert.deepEqual([...(await tc.holdsOwnedByToolCalls(["mu_x", "mu_y"]))], ["mu_x"]);
  await tc.finishToolCall(c.id, "own", { state: "succeeded", result: {}, usage: { requests: 1 } });
  await tc.settleFinished({ id: c.id, tenant: "acme", tool: "search", holdId: "mu_x", holdUsd: 0.01, state: "succeeded" });
  assert.deepEqual([...(await tc.holdsOwnedByToolCalls(["mu_x"]))], [], "settled: let go");
  tc.resetToolCallsForTests();
});

test("Codex r2: a debate that may have reached the model (unavailable, no proof it was unsent) is kept under its key, never run again", async () => {
  let n = 0;
  await withDoor(() => ({
    async search() {
      return { error: "unavailable" };
    },
    async fetchPage() {
      return { error: "unavailable" };
    },
    async consult() {
      n++;
      return { error: "unavailable" };
    },
  }), async ({ post }) => {
    const first = await post("debate", { input: { topic: "x" }, options: { against: "anthropic" } }, { idem: "d-u" });
    assert.equal(first.status, 200);
    const j = await first.json();
    const again = await post("debate", { input: { topic: "x" }, options: { against: "anthropic" } }, { idem: "d-u" });
    assert.deepEqual(await again.json(), j);
    assert.equal(n, 1);
  });
});

test("Codex r2: a search domain path takes one * at most, in 200 characters", () => {
  const p = { modelProvider: () => null, known: () => false };
  assert.ok("error" in direct.checkDirectCall("search", { input: { query: "x" }, options: { allowed_domains: ["a.com/x*y*z"] } }, p));
  assert.ok("error" in direct.checkDirectCall("search", { input: { query: "x" }, options: { allowed_domains: [`a.com/${"p".repeat(201)}`] } }, p));
  assert.ok(!("error" in direct.checkDirectCall("search", { input: { query: "x" }, options: { allowed_domains: ["a.com/docs/*"] } }, p)));
});

test("Codex r2: an expired key whose row still owes its hold is not freed, and the sweep keeps the row", async () => {
  tc.resetToolCallsForTests();
  const t0 = Date.now();
  const c = { id: tc.newToolCallId("search"), tenant: "acme", keyId: "k1", customer: "", tool: "search" as const, idem: "old", fingerprint: "f", deadlineMs: 60_000 };
  const got = (await tc.claimToolCall(c, t0)) as { owner: string };
  assert.ok(await tc.setHold(c.id, got.owner, { id: "mu_owed", usd: 0.01 }));
  assert.ok(await tc.finishToolCall(c.id, got.owner, { state: "succeeded", result: {}, usage: { requests: 1 } }, { status: 200, body: { x: 1 } }, t0));
  const later = t0 + tc.KEEP_MS + 1;
  assert.equal((await tc.claimToolCall({ ...c, id: tc.newToolCallId("search") }, later)).kind, "replay", "still owed: the key is not freed");
  assert.deepEqual([...(await tc.holdsOwnedByToolCalls(["mu_owed"], later))], ["mu_owed"], "still owned past its day");
  tc.resetToolCallsForTests();
});

test("Codex r3: a search still running during its wait is in the drain's sight", async () => {
  const g = gate();
  await withDoor(searchRunners(undefined, g.p), async ({ post }) => {
    const p = post("search", { input: { query: "x" } }, { wait: 30 });
    for (let i = 0; i < 200 && (await door.drainDirectTools(1)); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await door.drainDirectTools(20), false, "not empty while the call waits");
    g.open();
    assert.equal((await p).status, 200);
    assert.equal(await door.drainDirectTools(1000), true);
  });
});

test("Codex r3: a keyed debate whose claim the sweep ended before dispatch is never sent", async () => {
  let sent = 0;
  await withDoor(() => ({
    async search() {
      return { error: "unavailable" };
    },
    async fetchPage() {
      return { error: "unavailable" };
    },
    async consult() {
      sent++;
      return { result: { model: "openai/x", text: "t", usage: { input_tokens: 1, output_tokens: 1 } }, via: "openai" };
    },
  }), async () => {
    const c = { id: tc.newToolCallId("debate"), tenant: "acme", keyId: "k1", customer: "", tool: "debate" as const, idem: "late", fingerprint: "f", deadlineMs: 60_000 };
    const t0 = Date.now() - 60_000 - tc.STALE_GRACE_MS - 1_000;
    const got = (await tc.claimToolCall(c, t0)) as { owner: string };
    await tc.sweepToolCalls();
    assert.equal(await tc.startClaim(c.id, got.owner, 60_000), false, "final: the owner may not start it");
    assert.equal(sent, 0);
  });
});

test("Codex r3: a plain call's close that did not land is recorded in one write with its outcome, and the sweep charges it", async () => {
  tc.resetToolCallsForTests();
  const closed: [string, number][] = [];
  tc.setHoldCloserForTests(async (id, o) => void closed.push([id, "costUsd" in o && o.costUsd !== undefined ? o.costUsd : -1]));
  try {
    const c = { id: tc.newToolCallId("search"), tenant: "acme", keyId: "k1", customer: "", tool: "search" as const, idem: null, fingerprint: "f", deadlineMs: 60_000 };
    const t0 = Date.now();
    assert.ok(await tc.recordUnsettled(c, "own", { state: "succeeded", result: {}, usage: { requests: 1 } }, { id: "mu_lost", usd: 0.01 }, t0));
    const r = (await tc.getToolCall(c.id))!;
    assert.deepEqual([r.state, r.firstStatus, r.holdId], ["succeeded", null, "mu_lost"], "finished, never pollable");
    assert.deepEqual(await tc.sweepToolCalls(t0 + tc.STALE_GRACE_MS + 1), { ended: 0, settled: 1, pruned: 0 });
    assert.deepEqual(closed, [["mu_lost", 0.01]]);
  } finally {
    tc.setHoldCloserForTests(null);
    tc.resetToolCallsForTests();
  }
});
