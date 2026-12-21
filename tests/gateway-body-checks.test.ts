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
import { Readable } from "node:stream";
import { Pool } from "pg";
import { buffer } from "node:stream/consumers";
import { setBedrockCredentialsForTests } from "../src/bedrock.ts";
import { hop_ } from "../src/ssrf.ts";
import os from "node:os";
import path from "node:path";
import { apiFilePath, newFileId } from "../../foldrun-core/src/api-files.ts";
import { platform } from "../../foldrun-core/src/platform.ts";
import { closeRecordsReads, pgRecords } from "../src/records-pg.ts";
import { inlineFileSources, MESSAGE_BYTES } from "../src/gateway-files.ts";
import { setMediaToTextForTests } from "../src/gateway-media.ts";
import { deleteFile, getFile, putFile } from "../../foldrun-core/src/storage.ts";
import { workspaceDir } from "../../foldrun-core/src/store.ts";
import { allowedQuery, PROVIDER_STATE_CODE, providerStateRef } from "../src/gateway-body-checks.ts";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-bodychecks-"));
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
delete process.env.FOLDRUN_DATABASE_URL;

const door = await import("../src/gateway-door.ts");
door.setGatewayAccountRouteForTests((_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" }));
const gw = await import("../src/model-gateway.ts");
const usage = await import("../src/model-usage.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
await (await import("./legacy-wallet.ts")).useLegacyWalletRouting();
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
        // A whole stream: a caller that asked for one JSON reply gets it
        // rebuilt from this, which needs message_stop.
        res.write(`data: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })}\n\n`);
        return void res.end(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`);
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

test("project files reach the provider inline and only from the selected project", async (t) => {
  const save = async (project: string, name: string, bytes: Buffer, id = newFileId()) => {
    fs.mkdirSync(workspaceDir("acme", project), { recursive: true });
    await putFile("acme", project, apiFilePath(id, name), bytes, "user:test", { filesApi: true });
    return id;
  };
  const pdf = Buffer.from([37, 80, 68, 70, 0, 255]);
  const id = await save("desk", "notes.pdf", pdf);
  const markdown = await save("desk", "notes.md", Buffer.from("## café"));
  const disappearing = await save("desk", "deleted.txt", Buffer.from("removed during GET"));
  const image = await save("desk", "tiny.png", Buffer.from([0, 128, 255]));
  const foreign = await save("elsewhere", "other.pdf", pdf);
  const expired = await save("desk", "old.pdf", pdf, newFileId(Math.floor(Date.now() / 1000) - 1));
  const block = (id: string, type = "document") => ({ type, source: { type: "file", file_id: id } });
  const seen: Seen[] = [];
  const access = { capUsd: null, dailyUsd: null, credential: "account" as const };
  const keys = [
    record({ id: "desk", hash: sha("fr_desk"), purpose: undefined, workspaces: ["desk"], gateway: access }),
    record({ id: "read", hash: sha("fr_read"), purpose: undefined, workspaces: ["desk"], gateway: { ...access, mediaToText: true } }),
    record({ id: "wide", hash: sha("fr_wide"), purpose: undefined, gateway: access }),
    record({ id: "legacy", hash: sha("mda_legacy"), workspaces: ["desk"] }),
  ];
  door.setGatewayKeyLookupForTests(async (h) => keys.find((r) => r.hash === h) ?? null);
  door.setGatewayTouchForTests(async () => {});
  t.after(() => { door.setGatewayKeyLookupForTests(null); door.setGatewayTouchForTests(null); gw.setGatewayDepsForTests(null); });
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 1000, toppedUp: async () => 1000, walletOnlyRoom: async () => null, key: () => "provider-fixture", host: () => "provider.example" });
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    seen.push({ path: new URL(url).pathname, method: init.method!, body: String(init.body), headers: Object.fromEntries(new Headers(init.headers)) });
    // A deterministic provider error ends these requests after we capture
    // their actual wire bodies, without needing a Bedrock event stream.
    if (seen.at(-1)!.path !== "/v1/messages" && seen.at(-1)!.path !== "/v1/messages/count_tokens") {
      return Response.json({ error: { message: "provider fixture" } }, { status: 400 });
    }
    return Response.json({ id: "msg_fixture", type: "message", content: [], usage: { input_tokens: 5, output_tokens: 1 } });
  });
  const send = async (content: unknown[], key = "fr_desk", project?: string, route = "/v1/messages", model = plain.model, res = new door.GatewayResponseForTests()) => {
    const body = Buffer.from(JSON.stringify({ ...plain, model, messages: [user(content)] }));
    const req = Object.assign(Readable.from([body]), { method: "POST", url: route, headers: {
      "content-type": "application/json", "x-api-key": key, ...(project ? { "anthropic-workspace-id": project } : {}),
    } });
    const output = buffer(res.out);
    await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    return new Response(new Uint8Array(await output), { status: res.statusCode, headers: (await res.head).headers });
  };
  const response = await send([{ ...block(id), title: "Evidence" }, block(markdown), { type: "tool_result", tool_use_id: "t1", content: [block(image, "image")] }]);
  assert.equal(response.status, 200, await response.text());
  const sent = JSON.parse(seen[0]!.body).messages[0].content;
  assert.deepEqual(sent[0], { type: "document", title: "Evidence", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") } });
  assert.deepEqual(sent[1].source, { type: "text", media_type: "text/plain", data: "## café" });
  assert.deepEqual(sent[2].content[0].source, { type: "base64", media_type: "image/png", data: "AID/" });
  assert.doesNotMatch(seen[0]!.body, /file_id/);
  const count = await send([block(id)], "fr_wide", "desk", "/v1/messages/count_tokens");
  assert.equal(count.status, 200, await count.text());
  assert.equal(seen[1]!.headers["anthropic-workspace-id"], undefined);
  for (const missing of [newFileId(), expired, foreign]) {
    const r = await send([block(missing)]);
    assert.equal(r.status, 404);
    const j = await r.json();
    assert.equal(j.error.type, "not_found_error");
    assert.equal(j.error.message, `File \`${missing}\` not found.`);
  }
  assert.equal((await send([block(foreign)], "fr_desk", "elsewhere")).status, 403);
  assert.equal((await send([block(id)], "fr_wide")).status, 400);
  const legacy = await send([block(id)], "mda_legacy", "desk");
  assert.equal(legacy.status, 400);
  assert.equal((await legacy.json()).error.code, PROVIDER_STATE_CODE);
  const malformed = await send([{ type: "image", source: { type: "file" } }]);
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, PROVIDER_STATE_CODE);
  const wrong = await send([block(id, "image")]);
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /application\/pdf cannot be used in image blocks/);
  const tooBig = await save("desk", "big.png", Buffer.alloc(5 * 1024 * 1024 + 1));
  assert.equal((await send([block(tooBig, "image")])).status, 413);
  const large = await save("desk", "pages.pdf", Buffer.alloc(8 * 1024 * 1024));
  assert.equal((await send([block(large), block(large), block(large)])).status, 413, "base64 and the JSON envelope count for each reference");
  const unsupported = await send([block(id)], "fr_desk", undefined, "/v1/messages", "gemini/gemini-x");
  assert.equal(unsupported.status, 400);
  assert.match(await unsupported.text(), /cannot take a PDF/);
  const container = await send([{ type: "container_upload", file_id: id }]);
  assert.equal(container.status, 400);
  assert.match(await container.text(), /code execution/);
  assert.equal(seen.length, 2);
  const openai = await send([block(id)], "fr_desk", undefined, "/v1/messages", "openai/gpt-x");
  assert.equal(seen.at(-1)!.path, "/v1/responses", await openai.text());
  assert.equal(JSON.parse(seen.at(-1)!.body).input[0].content[0].file_data, `data:application/pdf;base64,${pdf.toString("base64")}`);
  const before = process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
  process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = "default=us.amazon.ergo-1.0";
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "test", secretAccessKey: "test", expiresAt: Date.now() + 3600_000 }));
  try {
    const bedrock = await send([block(image, "image")], "fr_desk", undefined, "/v1/messages", "bedrock/us.amazon.ergo-1.0");
    assert.match(seen.at(-1)!.path, /converse-stream$/, await bedrock.text());
    assert.equal(JSON.parse(seen.at(-1)!.body).messages[0].content[0].image.source.bytes, "AID/");
  } finally {
    setBedrockCredentialsForTests(undefined);
    if (before === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS;
    else process.env.FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS = before;
  }
  await t.test("Gemini counts and sends only after a file PDF is successfully read", async t => {
    t.after(() => setMediaToTextForTests(null));
    const before = seen.length;
    setMediaToTextForTests({ configured: () => false, viaWorker: () => false });
    for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const r = await send([block(id)], "fr_read", undefined, route, "gemini/gemini-x");
      assert.equal(r.status, 400);
      assert.match(await r.text(), /cannot take a PDF/);
    }
    assert.equal(seen.length, before);
    setMediaToTextForTests({ configured: () => true, extract: async () => ({ text: "extracted evidence" }) });
    const count = await send([block(id)], "fr_read", undefined, "/v1/messages/count_tokens", "gemini/gemini-x");
    assert.equal(count.status, 200, await count.text());
    await send([block(id)], "fr_read", undefined, "/v1/messages", "gemini/gemini-x");
    assert.equal(seen.length, before + 1);
    assert.match(seen.at(-1)!.body, /extracted evidence/);
  });
  await t.test("translated routes refuse nested document files before sending or estimating", async () => {
    const before = seen.length;
    const content = [{ type: "text", text: "Describe this" }, { type: "document", source: { type: "content", content: [block(image, "image")] } }];
    for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const r = await send(content, "fr_desk", undefined, route, "openai/gpt-x");
      assert.equal(r.status, 400);
      assert.match(await r.text(), /nested document/);
    }
    assert.equal(seen.length, before);
    await send(content);
    assert.deepEqual(JSON.parse(seen.at(-1)!.body).messages[0].content[1].source.content[0].source, sent[2].content[0].source);
  });
  await t.test("a translated content-source document is refused before extracting a project image", async t => {
    const extract = t.mock.fn(async () => ({ text: "image description" }));
    setMediaToTextForTests({ configured: () => true, extract });
    t.after(() => setMediaToTextForTests(null));
    const before = seen.length;
    const content = [block(image, "image"), { type: "document", source: { type: "content", content: [] } }];
    for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const r = await send(content, "fr_read", undefined, route, "gemini/gemini-x");
      assert.equal(r.status, 400);
      assert.match(await r.text(), /cannot take a nested document/);
    }
    assert.equal(extract.mock.callCount(), 0);
    assert.equal(seen.length, before);
  });
  await t.test("distinct files and repeats read the project index once", async t => {
    const read = t.mock.method(fs.promises, "readFile");
    const r = await send([block(id), block(markdown), block(image, "image"), block(id)]);
    assert.equal(r.status, 200, await r.text());
    const indexes = read.mock.calls.filter(c => String(c.arguments[0]).endsWith("/storage/desk/index.json"));
    assert.equal(indexes.length, 1);
  });
  await t.test("database-routed attachments use one asynchronous lookup for just the distinct IDs", async t => {
    const rows = [getFile("acme", "desk", apiFilePath(id, "notes.pdf"))!, getFile("acme", "desk", apiFilePath(markdown, "notes.md"))!];
    const query = t.mock.fn(async (_sql: string, _params: unknown[]) => ({
      rows: rows.map(r => ({ ...r, updated_at: new Date(r.updatedAt) })),
    }));
    t.mock.method(Pool.prototype, "connect", async () => ({ query, release() {} }));
    const prev = platform.records;
    platform.records = pgRecords({ routed: false });
    t.mock.method(platform.records, "fileList", () => assert.fail("blocking list"));
    process.env.FOLDRUN_DATABASE_URL = "postgres://test@db.test/records";
    t.after(async () => { platform.records = prev; delete process.env.FOLDRUN_DATABASE_URL; await closeRecordsReads(); });
    const body = { messages: [user([block(id), block(markdown), block(id)])] };
    const wire = await inlineFileSources(body, "acme", { workspaces: ["desk"], mayReadMarked: false }, undefined, new AbortController().signal);
    assert.doesNotMatch(wire!.toString(), /file_id/);
    const selects = query.mock.calls.filter(c => c.arguments[0].startsWith("SELECT"));
    assert.deepEqual(selects.map(c => c.arguments[1]), [["acme", "desk", [id, markdown]]]);
    assert.match(selects[0].arguments[0], /ANY\(\$3::text\[\]\)/);
  });
  await t.test("a model pod with a private data volume retries a file-routed attachment", async t => {
    const prev = platform.records;
    const flag = process.env.FOLDRUN_FILE_INDEX;
    platform.records = pgRecords({ routed: false });
    const lookup = t.mock.method(platform.records.async!, "fileRecordsForIds", async () => null);
    process.env.FOLDRUN_FILE_INDEX = "database";
    t.after(() => {
      platform.records = prev;
      if (flag === undefined) delete process.env.FOLDRUN_FILE_INDEX;
      else process.env.FOLDRUN_FILE_INDEX = flag;
    });
    for (const route of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const r = await send([block(id)], "fr_desk", undefined, route);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("x-should-retry"), "true");
      assert.match(await r.text(), /file reads are not configured on this install/);
    }
    assert.equal(lookup.mock.callCount(), 2);
  });
  await t.test("an unreadable project index is retryable and a missing index is a 404", async () => {
    const index = path.join(process.env.FOLDRUN_DATA!, "acme/storage/desk/index.json");
    const saved = fs.readFileSync(index);
    try {
      for (const contents of ["{", '{"files":null}']) {
        fs.writeFileSync(index, contents);
        const r = await send([block(id)]);
        assert.equal(r.status, 503);
        assert.notEqual(r.headers.get("x-should-retry"), "false");
      }
      fs.unlinkSync(index);
      assert.equal((await send([block(id)])).status, 404);
    } finally {
      fs.writeFileSync(index, saved);
    }
  });
  await t.test("the final expanded size is independent of reference order", async () => {
    const text = "x".repeat(300);
    const full = await save("desk", "full.txt", Buffer.from(text));
    const empty = await save("desk", "empty.txt", Buffer.alloc(0));
    const inline = (data: string) => ({ type: "document", source: { type: "text", media_type: "text/plain", data } });
    const message = (content: unknown[], padding = "") => ({ messages: [user(content)], padding });
    const padding = "p".repeat(MESSAGE_BYTES - Buffer.byteLength(JSON.stringify(message([inline(text), inline("")]))));
    for (const ids of [[full, empty], [empty, full]]) {
      const body = message(ids.map(id => block(id)), padding);
      assert.ok(Buffer.byteLength(JSON.stringify(body)) < MESSAGE_BYTES);
      const out = await inlineFileSources(body, "acme", { workspaces: ["desk"], mayReadMarked: false }, undefined, new AbortController().signal);
      assert.equal(out?.length, MESSAGE_BYTES);
    }
  });
  const s3Env = {
    FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_BUCKET: "files", FOLDRUN_S3_ENDPOINT: "https://store.example",
    FOLDRUN_S3_ACCESS_KEY_ID: "fixture", FOLDRUN_S3_SECRET_ACCESS_KEY: "fixture",
  };
  const previous = Object.fromEntries(Object.keys(s3Env).map(k => [k, process.env[k]]));
  Object.assign(process.env, s3Env);
  t.after(() => {
    for (const [k, value] of Object.entries(previous)) value === undefined ? delete process.env[k] : process.env[k] = value;
  });
  await t.test("only a missing blob gets a permanent 404", async t => {
    let status = 503;
    const get = t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
    const outage = await send([block(id)]);
    assert.equal(outage.status, 503);
    assert.notEqual(outage.headers.get("x-should-retry"), "false");
    status = 404;
    const missing = await send([block(id)]);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("x-should-retry"), "false");
    assert.deepEqual(get.mock.calls.map(c => c.arguments[1]?.method), ["GET", "GET"]);
  });
  await t.test("S3 reader credentials are optional until a request references a file", async t => {
    const names = ["FOLDRUN_S3_ACCESS_KEY_ID", "FOLDRUN_S3_SECRET_ACCESS_KEY", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"];
    for (const name of names) {
      const prev = process.env[name];
      delete process.env[name];
      t.after(() => { if (prev !== undefined) process.env[name] = prev; });
    }
    const plain = await send([{ type: "text", text: "hi" }]);
    assert.equal(plain.status, 200, await plain.text());
    const r = await send([block(id)]);
    assert.equal(r.status, 503);
    assert.match(await r.text(), /file reads are not configured on this install/);
    assert.notEqual(r.headers.get("x-should-retry"), "false");
  });
  await t.test("a GetObject 403 is a miss only if the project record disappeared", async t => {
    let removeDuringGet = false;
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (removeDuringGet) await deleteFile("acme", "desk", apiFilePath(disappearing, "deleted.txt"));
      return new Response(null, { status: 403 });
    });
    const denied = await send([block(disappearing)]);
    assert.equal(denied.status, 503);
    assert.notEqual(denied.headers.get("x-should-retry"), "false");
    removeDuringGet = true;
    const missing = await send([block(disappearing)]);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("x-should-retry"), "false");
  });
  await t.test("one deadline cancels an in-flight GET and replies to the connected caller", async t => {
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const before = seen.length;
    let first: AbortSignal | undefined;
    const get = t.mock.method(globalThis, "fetch", async (_url, init) => {
      if (!first) {
        first = init.signal;
        return new Response(new Uint8Array(pdf));
      }
      assert.equal(init.signal, first);
      const aborted = new Promise<never>((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
      deadline.abort(new Error("file resolution deadline"));
      return aborted;
    });
    const r = await send([block(id), block(image, "image"), block(large)]);
    assert.equal(r.status, 503);
    assert.notEqual(r.headers.get("x-should-retry"), "false");
    assert.equal(timeout.mock.callCount(), 1);
    assert.equal(get.mock.callCount(), 2);
    assert.ok(first?.aborted);
    assert.equal(seen.length, before);
  });
  await t.test("closing the caller aborts its in-flight S3 read and skips the remaining files", async t => {
    const res = new door.GatewayResponseForTests();
    const before = seen.length;
    const get = t.mock.method(globalThis, "fetch", async () => {
      res.destroy();
      await new Promise<void>(resolve => res.once("close", resolve));
      // A read completing as the caller leaves must still stop the next GET.
      return new Response(new Uint8Array(pdf));
    });
    await send([block(id), block(markdown)], "fr_desk", undefined, "/v1/messages", plain.model, res);
    assert.equal(get.mock.callCount(), 1);
    assert.ok(get.mock.calls[0]!.arguments[1]?.signal?.aborted);
    assert.equal(seen.length, before);
  });
  for (const call of seen) assert.doesNotMatch(call.body, /file_id/);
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
          assert.equal(j.error.code, what === "mcp_servers" && route === "/v1/messages" ? undefined : PROVIDER_STATE_CODE);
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
        body: Buffer.from(JSON.stringify({
          ...plain, container: "container_OTHER_ORG", tools: [{ type: "code_execution_20250825", name: "code_execution" }],
        })),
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
    // A login key's list goes as asked — its paging kept, the rest dropped.
    // It is asked for whole only when Fable must be left out before paging,
    // and a key that can spend credits is shown Fable (FOL-713, 19 Dec 2026).
    const whole = await fetch(`${url}/v1/models?beta=true&limit=1&after_id=a&before_id=b&evil=1`, { headers: { "x-api-key": "mda_login", "user-agent": CLAUDE_CODE_UA } });
    assert.equal(whole.status, 200);
    await whole.text();
    assert.equal(up.seen.at(-1)!.path, "/v1/models?beta=true&limit=1&after_id=a&before_id=b");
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

test("model list metadata preserves upstream paging and follows the key's mapping and metering", async (t) => {
  const row = { id: "claude-sonnet-5-5", type: "model" };
  const upstream = { data: [row], has_more: true, first_id: row.id, last_id: row.id };
  const send = t.mock.method(hop_, "fetch", async (_url: string) => Response.json(upstream));
  const hooks = billing();
  const fableIncluded = hooks.fableIncluded;
  const walletOnly = process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY;
  const supplyEnabled = process.env.FOLDRUN_MODEL_SUPPLY;
  hooks.fableIncluded = async () => true;
  process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY = "openai";
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  setSupplyLeversForTest([]);
  gw.setGatewayDepsForTests({
    price: (provider, model) => (provider === "anthropic" && model === row.id || provider === "openai" && model === "gpt-x") ? PRICE : null,
    balance: async () => 10,
    key: () => "fixture-key",
  });
  door.setGatewayLoginAllowedForTests(() => true);
  door.setGatewayLoginPoolForTests(() => ({
    async pick() { return { login: "a", token: "fixture-token" }; },
    async record() {},
    async shareOf() { return null; },
  }));
  const get = async (grant: NonNullable<ApiKeyRow["gateway"]>, search = "", customer: string | null = null) => {
    const req = Object.assign(Readable.from([]), { headers: {} });
    const res = new door.GatewayResponseForTests();
    const reply = buffer(res.out);
    await door.serveModelCall(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse, { tenant: "acme", keyId: "model-list", grant }, {
      method: "GET", pathname: "/v1/models", search, customer, isGone: () => false,
    });
    const body = (await reply).toString();
    assert.equal(res.statusCode, 200, body);
    return JSON.parse(body);
  };
  try {
    const login = { capUsd: null, dailyUsd: null, credential: "login" } as const;
    const search = "?limit=1&after_id=earlier";
    assert.deepEqual(await get(login, search), {
      ...upstream, data: [{ ...row, provider: "anthropic", payer: "plan credit, then credits", family: "sonnet" }],
    });
    assert.match(String(send.mock.calls[0].arguments[0]), /\?limit=1&after_id=earlier$/);
    assert.deepEqual(await get(login, "?lifecycle=retired"), upstream);
    const mapped = await get({ capUsd: 5, dailyUsd: null, models: { sonnet: "openai/gpt-x" } });
    assert.deepEqual(mapped.data, [{ ...row, provider: "openai", payer: "wallet top-ups", family: "sonnet" }]);
    const metered = await get(login, "", "c-1");
    assert.deepEqual(metered.data, [{ ...row, provider: "anthropic", payer: "credits", family: "sonnet" }]);
  } finally {
    hooks.fableIncluded = fableIncluded;
    if (walletOnly === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY;
    else process.env.FOLDRUN_MODEL_SUPPLY_WALLET_ONLY = walletOnly;
    if (supplyEnabled === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
    else process.env.FOLDRUN_MODEL_SUPPLY = supplyEnabled;
    door.setGatewayLoginAllowedForTests(null);
    door.setGatewayLoginPoolForTests(null);
    gw.setGatewayDepsForTests(null);
  }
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

// https://platform.claude.com/docs/en/agents-and-tools/mcp-connector#validation-rules
test("Messages MCP connector validates before egress and sends only client tools to pooled supply", async t => {
  const key = record({ id: "mcp", hash: sha("mda_mcp") });
  door.setGatewayKeyLookupForTests(async h => h === key.hash ? key : null);
  door.setGatewayTouchForTests(async () => {});
  t.after(() => { door.setGatewayKeyLookupForTests(null); door.setGatewayTouchForTests(null); gw.setGatewayDepsForTests(null); });
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  process.env.FOLDRUN_MODEL_SUPPLY = "1";
  gw.setGatewayDepsForTests({ price: () => PRICE, balance: async () => 1000, toppedUp: async () => 1000, walletOnlyRoom: async () => null, key: () => "provider-fixture", host: () => "provider.example" });
  const provider: Seen[] = [];
  const secret = "request-only-credential";
  const remote = { type: "url", name: "docs", url: "https://mcp.example/mcp", authorization_token: secret };
  const set = { type: "mcp_toolset", mcp_server_name: "docs" };
  const beta = "mcp-client-2025-11-20";
  const methods: string[] = [];
  t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
    if (url === remote.url) {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + secret);
      if (init.method === "GET") return new Response(null, { status: 405 });
      const { method, params, id } = JSON.parse(String(init.body));
      methods.push(method);
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === "initialize" ? { capabilities: { tools: {} }, protocolVersion: params.protocolVersion, serverInfo: { name: "test", version: "1" } }
        : method === "tools/list" ? { tools: [{ name: "lookup", inputSchema: { type: "object" } }] }
        : key.gateway?.models ? { content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }] }
        : { content: [{ type: "text", text: "Found" }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    provider.push({ path: new URL(url).pathname, method: init.method!, body: String(init.body), headers: Object.fromEntries(new Headers(init.headers)) });
    const first = provider.length === 1;
    const content = first ? [{ type: "tool_use", name: "mcp__docs__lookup", id: "call1", input: {} }] : [{ type: "text", text: "Done" }];
    return Response.json({ id: "msg_fixture", type: "message", role: "assistant", model: plain.model, content, stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 5, output_tokens: 1 } });
  });
  const send = async (header: string, extra = {}, headers = {}) => {
    const body = { ...plain, tools: [set], mcp_servers: [remote], ...extra };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", url: "/v1/messages",
      headers: { "content-type": "application/json", "x-api-key": "mda_mcp", "anthropic-beta": header, ...headers } });
    const res = new door.GatewayResponseForTests();
    const output = buffer(res.out);
    await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    const raw = (await output).toString();
    assert.ok(!raw.includes(secret));
    return { status: res.statusCode, data: JSON.parse(raw) };
  };
  for (const r of [await send(""), await send(beta, { tools: [] }), await send(beta, { tools: [set, set] }),
    await send(beta, { messages: undefined }), await send(beta, { messages: [null] }),
    await send(beta, { messages: [{ role: "user", content: [null] }] }),
    await send(beta, { messages: [{ role: "user", content: [{}] }] }),
    await send(beta, { mcp_servers: [{ ...remote, url: "https://127.0.0.1" }] })]) {
    assert.equal(r.status, 400);
    assert.equal(r.data.error.type, "invalid_request_error");
    assert.deepEqual(Object.keys(r.data.error).sort(), ["message", "type"]);
  }
  assert.deepEqual(methods, []);
  assert.deepEqual(provider, []);
  const reply = await send(beta);
  assert.equal(reply.status, 200, JSON.stringify(reply));
  assert.deepEqual(reply.data.content.map(b => b.type), ["mcp_tool_use", "mcp_tool_result", "text"]);
  assert.equal(reply.data.usage.input_tokens, 10);
  assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  assert.equal(provider.length, 2);
  assert.doesNotMatch(JSON.stringify(provider), /request-only-credential|mcp_servers|mcp_toolset|mcp-client|mcp\.example/);

  const images = "mcp-client-2026-11-21";
  await t.test("inline toolset discovers and owns its tools", async () => {
    provider.length = methods.length = 0;
    const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: set } };
    const r = await send(images + ",inline-tools-2026-09-15", {
      tools: [], messages: [...plain.messages, { role: "system", content: [addition] }],
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.content.map(b => b.type), ["mcp_tool_listing", "mcp_tool_use", "mcp_tool_result", "text"]);
    assert.ok(methods.includes("tools/call"));
    assert.doesNotMatch(JSON.stringify(provider), /mcp_toolset|mcp_servers/);
  });
  for (const [model, sonnet, expected] of [
    ["claude-sonnet-4-6", "claude-sonnet-4-8", "image"],
    ["claude-sonnet-4-8", "claude-sonnet-4-6", "text"],
  ]) await t.test("MCP image support follows mapping to " + sonnet, async () => {
    provider.length = methods.length = 0;
    key.gateway!.models = { sonnet };
    try {
      const r = await send(images, { model });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(JSON.parse(provider[0].body).model, sonnet);
      const part = r.data.content.find(b => b.type === "mcp_tool_result").content[0];
      assert.equal(part.type, expected);
      if (expected === "text") assert.equal(part.text, "[Image omitted]");
    } finally { delete key.gateway!.models; }
  });
  await t.test("server-tools none skips unpinned discovery and execution", async () => {
    provider.length = methods.length = 0;
    const r = await send(images, {}, { "foldrun-server-tools": "none" });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(methods, []);
    assert.deepEqual(r.data.content.map(b => b.type), ["tool_use"]);
    assert.doesNotMatch(JSON.stringify(provider), /mcp_toolset|mcp_servers|request-only-credential/);
  });
});
