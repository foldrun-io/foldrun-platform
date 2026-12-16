import { billing } from "../src/billing.ts";
// FOL-508: no call on foldrun's pooled supply reaches a provider organisation's
// files, containers, MCP servers or earlier messages, and no query parameter
// the route does not document reaches the provider. A caller's own key may
// use them all.
//
//   node --test tests/gateway-body-checks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { allowedQuery, PROVIDER_STATE_CODE, providerStateRef } from "../src/gateway-body-checks.ts";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-bodychecks-"));
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
delete process.env.FOLDRUN_DATABASE_URL;

const door = await import("../src/gateway-door.ts");
door.setGatewayAccountRouteForTests((_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" }));
const gw = await import("../src/model-gateway.ts");
const usage = await import("../src/model-usage.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
type ApiKeyRow = NonNullable<Awaited<ReturnType<typeof import("../src/api-keys-db.ts").findApiKeyByHashDb>>>;

const sha = (k: string) => crypto.createHash("sha256").update(k).digest("hex");
const PRICE = { version: 7, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 };
const CLAUDE_CODE_UA = "claude-cli/2.1.3 (external, cli)";

// ------------------------------------------------------------ the bodies

const user = (content: unknown[]) => ({ role: "user", content });
const fileDoc = { type: "document", source: { type: "file", file_id: "file_OTHER_ORG" } };
const fileImage = { type: "image", source: { type: "file", file_id: "file_OTHER_ORG" } };

/** Each reference to provider-side state, with the field the refusal names. */
const REFERENCES: Record<string, { extra: Record<string, unknown>; field: RegExp }> = {
  "container by id": { extra: { container: "container_OTHER_ORG" }, field: /\bcontainer\b/ },
  "container as an object": { extra: { container: { id: "container_OTHER_ORG", skills: [] } }, field: /\bcontainer\b/ },
  "mcp_servers": { extra: { mcp_servers: [{ type: "url", url: "https://mcp.example/sse", name: "m" }] }, field: /mcp_servers/ },
  "thread (continue)": { extra: { thread: { type: "continue", previous_message_id: "msg_OTHER_ORG" } }, field: /\bthread\b/ },
  "thread (create)": { extra: { thread: { type: "create" } }, field: /\bthread\b/ },
  "fallback_credit_token": { extra: { fallback_credit_token: "tok_OTHER_ORG" }, field: /fallback_credit_token/ },
  "diagnostics.previous_message_id": { extra: { diagnostics: { previous_message_id: "msg_OTHER_ORG" } }, field: /diagnostics\.previous_message_id/ },
  "a document by file id": { extra: { messages: [user([{ type: "text", text: "read" }, fileDoc])] }, field: /messages\.0\.content\.1\.source\.file_id/ },
  "an image by file id": { extra: { messages: [user([fileImage])] }, field: /messages\.0\.content\.0\.source\.file_id/ },
  "a file source with no id": { extra: { messages: [user([{ type: "document", source: { type: "file" } }])] }, field: /messages\.0\.content\.0\.source \(a file source\)/ },
  "a container_upload block": { extra: { messages: [user([{ type: "container_upload", file_id: "file_OTHER_ORG" }])] }, field: /messages\.0\.content\.0 \(a container_upload block\)/ },
  "a file id inside a tool result": {
    extra: {
      messages: [
        user([{ type: "text", text: "go" }]),
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
        user([{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "here" }, fileImage] }]),
      ],
    },
    field: /messages\.2\.content\.0\.content\.1\.source\.file_id/,
  },
  "a file id inside a document's content source": {
    extra: { messages: [user([{ type: "document", source: { type: "content", content: [{ type: "text", text: "a" }, fileImage] } }])] },
    field: /messages\.0\.content\.0\.source\.content\.1\.source\.file_id/,
  },
  "a container_upload inside a tool result": {
    extra: { messages: [user([{ type: "tool_result", tool_use_id: "t1", content: [{ type: "container_upload", file_id: "f" }] }])] },
    field: /container_upload/,
  },
  "a file id in a system block": { extra: { system: [{ type: "text", text: "x" }, fileDoc] }, field: /system\.1\.source\.file_id/ },
};

const plain = { model: "claude-x", max_tokens: 100, messages: [user([{ type: "text", text: "hi" }])] };

test("each reference to provider-side state is found on pooled supply and named; an own key may use them all", () => {
  for (const [what, { extra, field }] of Object.entries(REFERENCES)) {
    const body = { ...plain, ...extra };
    const ref = providerStateRef(body, "pooled");
    assert.ok(ref, `${what}: found`);
    assert.match(ref, field, `${what}: the field is named (${ref})`);
    assert.doesNotMatch(ref, /OTHER_ORG/, `${what}: never the caller's value`);
    assert.equal(providerStateRef(body, "own"), null, `${what}: allowed on an own key`);
  }
});

test("ordinary bodies pass: inline media, tool calls whose arguments say file_id, citations with file_id null, null fields", () => {
  const ordinary: Record<string, Record<string, unknown>> = {
    "plain text": plain,
    "a string content": { ...plain, messages: [{ role: "user", content: "hi" }] },
    "inline image and pdf": { ...plain, messages: [user([{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBER" } }])] },
    "an image by url": { ...plain, messages: [user([{ type: "image", source: { type: "url", url: "https://x/a.png" } }])] },
    "a tool call's own arguments": { ...plain, messages: [user([{ type: "text", text: "x" }]), { role: "assistant", content: [{ type: "tool_use", id: "t", name: "fetch_file", input: { file_id: "file_123", source: { type: "file" } } }] }] },
    "a tool whose schema names file_id": { ...plain, tools: [{ name: "get", input_schema: { type: "object", properties: { file_id: { type: "string" }, container: { type: "string" } } } }] },
    "a citation of an inline document": { ...plain, messages: [{ role: "assistant", content: [{ type: "text", text: "x", citations: [{ type: "char_location", cited_text: "x", document_index: 0, file_id: null }] }] }] },
    "null container and mcp_servers": { ...plain, container: null, mcp_servers: null },
    "diagnostics without a previous message": { ...plain, diagnostics: { previous_message_id: null } },
    "text that mentions file_id": { ...plain, messages: [user([{ type: "text", text: '{"file_id":"file_1","type":"container_upload"}' }])] },
  };
  for (const [what, body] of Object.entries(ordinary)) assert.equal(providerStateRef(body, "pooled"), null, `${what}: passes`);
});

test("each block type that carries the model's tool arguments keeps them exempt, and only them", () => {
  for (const type of ["tool_use", "server_tool_use", "mcp_tool_use"]) {
    const call = (extra: Record<string, unknown>, input: Record<string, unknown>) => ({ ...plain, messages: [{ role: "assistant", content: [{ type, id: "t", name: "n", input, ...extra }] }] });
    assert.equal(providerStateRef(call({}, { file_id: "file_1", container: "c", source: { type: "file" } }), "pooled"), null, `${type}: its arguments are only text`);
    assert.match(String(providerStateRef(call({ file_id: "file_OTHER" }, {}), "pooled")), /file_id$/, `${type}: a file_id beside its input is not exempt`);
  }
});

test("a deeply nested body is walked without overflowing the stack", () => {
  let content: unknown = [fileImage];
  for (let i = 0; i < 20_000; i++) content = [{ type: "tool_result", tool_use_id: "t", content }];
  assert.match(String(providerStateRef({ ...plain, messages: [{ role: "user", content }] }, "pooled")), /source\.file_id$/);
});

test("the query: only the route's documented parameters are kept, in order; any other route keeps none", () => {
  assert.equal(allowedQuery("/v1/messages", "?beta=true&foo=1&organization_id=org_x", "anthropic"), "?beta=true");
  assert.equal(allowedQuery("/v1/messages/count_tokens", "?beta=true&limit=1", "anthropic"), "?beta=true");
  assert.equal(allowedQuery("/v1/messages", "?foo=1", "anthropic"), "");
  assert.equal(allowedQuery("/v1/messages", "", "anthropic"), "");
  assert.equal(allowedQuery("/v1/messages", "?", "anthropic"), "");
  assert.equal(allowedQuery("/v1/models", "?beta=true&limit=5&after_id=a&before_id=b&workspace_id=w", "anthropic"), "?beta=true&limit=5&after_id=a&before_id=b");
  assert.equal(allowedQuery("/v1/files", "?beta=true", "anthropic"), "", "a route not listed keeps nothing");
  // The model list's lifecycle filter: the SDK writes an array as lifecycle[]=…
  assert.equal(allowedQuery("/v1/models", "?lifecycle%5B%5D=active&lifecycle%5B%5D=retired&evil=1", "anthropic"), "?lifecycle%5B%5D=active&lifecycle%5B%5D=retired");
  assert.equal(allowedQuery("/v1/models", "?lifecycle=retired", "anthropic"), "?lifecycle=retired");
  // The destination decides: a call translated for another provider has none of Anthropic's parameters.
  for (const path of ["/v1/responses", "/v1beta/openai/chat/completions", "/v1/messages", "/v1/models"]) assert.equal(allowedQuery(path, "?beta=true&limit=5", "other"), "", `other provider ${path}`);
});

test("thread and fallback_credit_token name provider-side state too, on every pooled path", () => {
  for (const extra of [{ thread: { type: "create" } }, { thread: { type: "continue", previous_message_id: "msg_OTHER_ORG" } }, { fallback_credit_token: "tok_OTHER_ORG" }, { fallback_credit_token: { token: "t", mode: "m" } }]) {
    const ref = providerStateRef({ ...plain, ...extra }, "pooled");
    assert.match(String(ref), /^(thread|fallback_credit_token)$/);
    assert.equal(providerStateRef({ ...plain, ...extra }, "own"), null);
  }
  assert.equal(providerStateRef({ ...plain, thread: null, fallback_credit_token: null }, "pooled"), null, "null is not a reference");
});

test("the refusal names only known fields: an ancestor key the caller chose never comes back", () => {
  const nested = { ...plain, messages: [{ role: "user", content: [{ type: "text", text: "x", SECRET_MARKER_KEY: { deeper: { file_id: "f" } } }] }] };
  const ref2 = String(providerStateRef(nested, "pooled"));
  assert.doesNotMatch(ref2, /SECRET_MARKER/);
  assert.equal(ref2, "messages.0.content.0.*.*.file_id");
});

test("a very wide body is walked one sibling at a time and still finds the last reference", () => {
  const wide: unknown[] = new Array(3_000_000).fill(1);
  wide.push(fileImage);
  const t = Date.now();
  assert.match(String(providerStateRef({ ...plain, messages: [{ role: "user", content: wide }] }, "pooled")), /messages\.0\.content\.3000000\.source\.file_id$/);
  assert.ok(Date.now() - t < 5000, "no per-element work beyond a look");
});

// ------------------------------------------------------- end to end

type Seen = { method: string; path: string; headers: http.IncomingHttpHeaders; body: string };

function fakeAnthropic() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
      const at = (req.url ?? "").split("?")[0];
      if (at === "/v1/messages") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        return void res.end(`data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 5 } })}\n\n`);
      }
      if (at === "/v1/messages/count_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ input_tokens: 7 }));
      }
      if (at === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ data: [{ id: "claude-x", type: "model" }], has_more: false, first_id: "claude-x", last_id: "claude-x" }));
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise<{ host: string; seen: Seen[]; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ host: `127.0.0.1:${(server.address() as { port: number }).port}`, seen, close: () => server.close() }));
  });
}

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

async function withDoor(body: (ctx: { url: string; up: { host: string; seen: Seen[] } }) => Promise<void>) {
  const up = await fakeAnthropic();
  const d = await door.startGatewayDoor(0);
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({
    price: (p, m) => (p === "anthropic" && m === "claude-x" ? PRICE : null),
    balance: async () => 10,
    key: () => "real-anthropic-key-0000",
    host: () => up.host,
    plainHttp: () => true,
  });
  const table = [
    record({ hash: sha("mda_metered") }),
    record({ id: "k2", hash: sha("mda_login"), gateway: { capUsd: null, dailyUsd: null, credential: "login" } }),
  ];
  door.setGatewayKeyLookupForTests(async (h) => table.find((r) => r.hash === h) ?? null);
  door.setGatewayTouchForTests(async () => {});
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick() {
      return { login: "a", token: "sk-ant-oat01-" + "pool-a" };
    },
    async record() {},
    async shareOf() {
      return null;
    },
  }));
  try {
    await body({ url: `http://127.0.0.1:${d.port}`, up });
  } finally {
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayTouchForTests(null);
    gw.setGatewayDepsForTests(null);
    door.setGatewayKeyLookupForTests(null);
    await d.close();
    up.close();
  }
}

const post = (url: string, route: string, key: string, body: unknown, query = "") =>
  fetch(`${url}${route}${query}`, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": CLAUDE_CODE_UA },
    body: JSON.stringify(body),
  });

// Metered (a key on foldrun's models, the platform's key) and unmetered (a
// key on a pooled Claude login): both pooled, both checked.
const KEYS = { "metered (the platform's key)": "mda_metered", "unmetered (a pooled Claude login)": "mda_login" } as const;

for (const [kind, key] of Object.entries(KEYS)) {
  for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
    test(`${kind}, ${route}: every reference to provider-side state is a 400 naming the field, and nothing reaches the provider`, async () => {
      await withDoor(async ({ url, up }) => {
        for (const [what, { extra, field }] of Object.entries(REFERENCES)) {
          const r = await post(url, route, key, { ...plain, ...extra });
          assert.equal(r.status, 400, `${what}: refused`);
          assert.equal(r.headers.get("x-should-retry"), "false");
          const j = (await r.json()) as { type: string; error: { type: string; message: string; code?: string } };
          assert.equal(j.type, "error", "Anthropic's error shape");
          assert.equal(j.error.type, "invalid_request_error");
          assert.equal(j.error.code, PROVIDER_STATE_CODE);
          assert.match(j.error.message, field, `${what}: names the field`);
          assert.doesNotMatch(j.error.message, /OTHER_ORG/);
        }
        assert.equal(up.seen.length, 0, "no refused call was sent");
        // An ordinary call on the same key is unaffected.
        const ok = await post(url, route, key, plain);
        assert.equal(ok.status, 200, `an ordinary ${route} call passes`);
        await ok.text();
        assert.equal(up.seen.length, 1);
        assert.equal(up.seen[0]!.path, route);
      });
    });
  }
}

test("a pooled login refuses fast mode for a model with no fast price", async () => {
  await withDoor(async ({ url, up }) => {
    const r = await post(url, "/v1/messages", "mda_login", { ...plain, speed: "fast" });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /fast mode is not offered for anthropic\/claude-x/);
    assert.equal(up.seen.length, 0);
  });
});

test("admitCall (every pooled path that meters, the egress proxy's older one too): a token count with a reference is refused, not let through as free", async () => {
  gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 10, key: () => "k", host: () => "h", plainHttp: () => true });
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  try {
    for (const route of ["/v1/messages/count_tokens", "/v1/messages"]) {
      for (const [what, { extra, field }] of Object.entries(REFERENCES)) {
        const out = await gw.admitCall({ tenant: "acme", kind: "run", runId: "r1" }, "anthropic", "POST", route, Buffer.from(JSON.stringify({ ...plain, ...extra })));
        assert.ok("refuse" in out && out.refuse.status === 400, `${route}, ${what}: refused`);
        assert.equal(out.refuse.code, PROVIDER_STATE_CODE, `${route}, ${what}: by the provider-state check`);
        assert.match(out.refuse.message, field);
      }
    }
  } finally {
    gw.setGatewayDepsForTests(null);
  }
});

test("admitCall: a body that is not a JSON object is refused on the metered and the free route, never passed unchecked", async () => {
  gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 10, key: () => "k", host: () => "h", plainHttp: () => true });
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  try {
    for (const route of ["/v1/messages/count_tokens", "/v1/messages"]) {
      for (const bad of [Buffer.from('{"container": "c_OTHER"'), Buffer.from("[]"), Buffer.from("null"), Buffer.alloc(0), null]) {
        const out = await gw.admitCall({ tenant: "acme", kind: "run", runId: "r1" }, "anthropic", "POST", route, bad);
        assert.ok("refuse" in out && out.refuse.status === 400, `${route} ${String(bad)}: refused`);
      }
    }
  } finally {
    gw.setGatewayDepsForTests(null);
  }
});

test("a body the caller's code already read is checked at the same door, on a login too", async () => {
  await withDoor(async ({ up }) => {
    const srv = http.createServer((req, res) => {
      void door.serveModelCall(req, res, { tenant: "acme", keyId: "k2", grant: { capUsd: null, dailyUsd: null, credential: "login" } }, {
        method: "POST", pathname: "/v1/messages", search: "", customer: null, isGone: () => false,
        body: Buffer.from(JSON.stringify({ ...plain, container: "container_OTHER_ORG" })),
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const r = await fetch(`http://127.0.0.1:${(srv.address() as { port: number }).port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(r.status, 400);
      assert.match(await r.text(), /container/);
      assert.equal(up.seen.length, 0, "nothing reached the provider");
    } finally {
      srv.close();
    }
  });
});

test("unknown query parameters never reach the provider; the documented ones do", async () => {
  await withDoor(async ({ url, up }) => {
    const q = "?beta=true&organization_id=org_OTHER&anthropic_workspace=w&foo=1";
    for (const [i, key] of ["mda_metered", "mda_login"].entries()) {
      const m = await post(url, "/v1/messages", key, plain, q);
      assert.equal(m.status, 200);
      await m.text();
      const c = await post(url, "/v1/messages/count_tokens", key, plain, q);
      assert.equal(c.status, 200);
      await c.text();
      assert.equal(up.seen[i * 2]!.path, "/v1/messages?beta=true", `${key}: messages`);
      assert.equal(up.seen[i * 2 + 1]!.path, "/v1/messages/count_tokens?beta=true", `${key}: count_tokens`);
    }
    // The priced list is asked for whole; the caller's paging is the door's.
    const priced = await fetch(`${url}/v1/models?beta=true&limit=1&evil=1&organization_id=o`, { headers: { "x-api-key": "mda_metered" } });
    assert.equal(priced.status, 200);
    await priced.text();
    assert.equal(up.seen.at(-1)!.path, "/v1/models?beta=true&limit=1000");
    // A login key's list goes as asked — its paging kept, the rest dropped;
    // where plans are sold and the account is not on Max, it is asked for
    // whole so Fable can be left out before paging (2 Dec 2026).
    const whole = await fetch(`${url}/v1/models?beta=true&limit=1&after_id=a&before_id=b&evil=1`, { headers: { "x-api-key": "mda_login", "user-agent": CLAUDE_CODE_UA } });
    assert.equal(whole.status, 200);
    await whole.text();
    assert.equal(up.seen.at(-1)!.path, billing().livePlan ? "/v1/models?beta=true&limit=1000" : "/v1/models?beta=true&limit=1&after_id=a&before_id=b");
    // The lifecycle filter (the SDK's array form) is kept on the priced list and on a login's.
    for (const key of ["mda_metered", "mda_login"]) {
      const l = await fetch(`${url}/v1/models?lifecycle%5B%5D=active&lifecycle%5B%5D=retired&evil=1`, { headers: { "x-api-key": key, "user-agent": CLAUDE_CODE_UA } });
      assert.equal(l.status, 200);
      await l.text();
      assert.match(up.seen.at(-1)!.path, /^\/v1\/models\?(limit=1000&)?lifecycle%5B%5D=active&lifecycle%5B%5D=retired(&limit=1000)?$/, `${key}: lifecycle kept`);
    }
    for (const s of up.seen) assert.doesNotMatch(s.path, /evil|organization_id|anthropic_workspace|foo/, "nothing unknown was forwarded");
  });
});

// ------------------------------------------------- the caller's own key

test("a run's own provider key (the egress proxy's secret fill, not the door): container, files, MCP servers and diagnostics go through as sent", async () => {
  const { egressHooks, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
  const up = await fakeAnthropic();
  const proxy = await startEgressProxy(0);
  const prevUrl = process.env.FOLDRUN_EGRESS_URL;
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  const own = "sk-ant-api03-" + "own-test-key";
  try {
    const grant = { secrets: { OWN_ANTHROPIC_KEY: { value: own, hosts: [up.host] } } } as import("../../foldrun-core/src/egress.ts").EgressGrant;
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-own", grant }))!;
    try {
      for (const [what, { extra }] of Object.entries(REFERENCES)) {
        const sent = JSON.stringify({ ...plain, ...extra });
        const r = await fetch(`${lease.url}/http://${up.host}/v1/messages?beta=true`, {
          method: "POST",
          headers: { "x-api-key": "${OWN_ANTHROPIC_KEY}", "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: sent,
        });
        assert.equal(r.status, 200, `${what}: allowed on an own key`);
        await r.text();
        const seen = up.seen.at(-1)!;
        assert.equal(seen.body, sent, `${what}: the body reached the provider as sent`);
        assert.equal(seen.headers["x-api-key"], own, "on the caller's own key");
      }
    } finally {
      await lease.release();
    }
  } finally {
    if (prevUrl === undefined) delete process.env.FOLDRUN_EGRESS_URL;
    else process.env.FOLDRUN_EGRESS_URL = prevUrl;
    await stopEgressProxy();
    up.close();
  }
});
