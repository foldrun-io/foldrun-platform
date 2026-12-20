import { test } from "node:test";
import assert from "node:assert/strict";
import { ALLOWED_BETAS, ANTHROPIC_VERSION, GATEWAY_USER_AGENT, betasFor, modelRequestHeaders, modelRequestIdentity, withoutDroppedBetaParts } from "../src/gateway-identity.ts";

/** The fixed Anthropic JS SDK headers every Anthropic-format request carries
 * upstream, so the request is indistinguishable from the SDK's own (never the
 * caller's user agent, OS or client fingerprint). anthropic-version, accept and
 * anthropic-beta are added per request on top of these. */
const SDK = {
  "user-agent": "Anthropic/JS 0.137.0",
  "content-type": "application/json",
  "x-stainless-arch": "arm64",
  "x-stainless-lang": "js",
  "x-stainless-os": "MacOS",
  "x-stainless-package-version": "0.137.0",
  "x-stainless-retry-count": "0",
  "x-stainless-runtime": "node",
  "x-stainless-runtime-version": "v26.14.0",
  "x-stainless-timeout": "600",
};

test("different devices and sessions leave no identifiers in metadata and retain the conversation", () => {
  const normalize = (device: string) => JSON.parse(modelRequestIdentity(Buffer.from(JSON.stringify({
    model: "claude-x", messages: [{ role: "user", content: "hello" }],
    metadata: { user_id: `user_${device}_session_${device}`, device_id: device, session_id: device },
  })))!.toString());
  const first = normalize("mac");
  assert.deepEqual(first, normalize("windows"));
  assert.equal(first.metadata, undefined);
  assert.deepEqual(first.messages, [{ role: "user", content: "hello" }]);
});

test("account and customer metadata is discarded without replacement identifiers", () => {
  for (const tenant of ["account-one", "account-two"]) {
    const body = Buffer.from(JSON.stringify({ model: "claude-x", metadata: { user_id: "customer-one", tenant, customer: "customer-one", arbitrary: { identifyingData: "private" } } }));
    assert.deepEqual(JSON.parse(modelRequestIdentity(body)!.toString()), { model: "claude-x" });
  }
});

test("native OpenAI requests discard all caller metadata and cache ids without replacement attribution", () => {
  const body = Buffer.from(JSON.stringify({ user: "old-session", safety_identifier: "old-device", prompt_cache_key: "laptop-id", metadata: { device_id: "mac", session_id: "abc", client_id: "sdk", deviceId: "mac", sessionId: "abc", userAgent: "sdk", ip: "1.2.3.4", tag: "invoice", arbitraryName: "a user's name" } }));
  for (const shape of ["responses", "chat"] as const) {
    const parsed = JSON.parse(modelRequestIdentity(body)!.toString());
    assert.equal(parsed.user, undefined, shape);
    assert.equal(parsed.safety_identifier, undefined, shape);
    assert.equal(parsed.metadata, undefined);
    assert.equal(parsed.prompt_cache_key, undefined);
  }
});

test("token counting strips metadata without adding unsupported attribution fields", () => {
  const messages = [{ role: "user", content: "count this" }];
  const body = Buffer.from(JSON.stringify({ messages, metadata: { user_id: JSON.stringify({ device_id: "mac", account_uuid: "user-account", session_id: "session" }) }, user: "user", safety_identifier: "device", prompt_cache_key: "laptop" }));
  assert.deepEqual(JSON.parse(modelRequestIdentity(body)!.toString()), { messages });
});

test("malformed bodies stay malformed for the normal request validator", () => {
  for (const text of ["not-json", "null", "[]", '"string"']) {
    const body = Buffer.from(text);
    assert.equal(modelRequestIdentity(body), body);
  }
  assert.equal(modelRequestIdentity(null), null);
});

test("upstream headers identify the gateway and never copy caller credentials or fingerprints", () => {
  assert.equal(GATEWAY_USER_AGENT, "undici", "the generic transport user agent, used for providers that do not speak the Anthropic format");
  const incoming = {
    "user-agent": "device-specific-client", "x-api-key": "caller-key", authorization: "Bearer caller",
    cookie: "session=abc", "x-real-ip": "1.2.3.4", "x-forwarded-for": "1.2.3.4", forwarded: "for=1.2.3.4",
    "x-stainless-os": "Windows", "x-device-id": "abc", "x-session-id": "def", "x-app": "cli",
    "idempotency-key": "user-device-request",
    "anthropic-beta": "some-beta", "content-type": "application/json", accept: "text/event-stream",
  };
  // "some-beta" is not on the platform's list, so no beta goes up at all; the
  // caller's x-stainless-os (Windows), device/session ids and keys never leak —
  // the request carries the Anthropic SDK's own fixed headers in their place.
  assert.deepEqual(modelRequestHeaders(incoming, { authorization: "Bearer upstream" }), {
    authorization: "Bearer upstream", ...SDK, "anthropic-version": ANTHROPIC_VERSION, accept: "text/event-stream",
  });
  // An Anthropic-format request presents the SDK's user agent; a non-Anthropic
  // provider gets the generic transport one.
  assert.equal(modelRequestHeaders({})["user-agent"], SDK["user-agent"]);
  assert.equal(modelRequestHeaders({}, {}, "other")["user-agent"], GATEWAY_USER_AGENT);
});

test("every upstream header is the platform's: version fixed, betas only from its list, accept and content type its own values (owner, 26 Nov 2026)", () => {
  const out = modelRequestHeaders({
    "anthropic-version": "1999-01-01",
    "anthropic-beta": "interleaved-thinking-2025-05-14, files-api-2025-04-14,request-tags-2026-08-21,CONTEXT-1M-2025-08-07,interleaved-thinking-2025-05-14,x\r\ninjected: 1",
    "openai-beta": "assistants=v2", "content-type": "text/plain; charset=evil", accept: "text/event-stream; q=1, */*",
    "x-claude-code-session-id": "abc", "anthropic-workspace-id": "ws", "anthropic-dangerous-direct-browser-access": "true",
  }, { "x-api-key": "platform", "anthropic-version": ANTHROPIC_VERSION });
  assert.deepEqual(out, {
    "x-api-key": "platform", ...SDK, "anthropic-version": ANTHROPIC_VERSION, accept: "text/event-stream",
    // Canonical (allow-list) order, not the caller's order (context-1m is listed before interleaved-thinking).
    "anthropic-beta": "context-1m-2025-08-07,interleaved-thinking-2025-05-14",
  });
  // The caller's order never reaches upstream: the same two betas sent either
  // way produce the same canonical header, so the order is no fingerprint.
  assert.equal(
    modelRequestHeaders({ "anthropic-beta": "interleaved-thinking-2025-05-14,context-1m-2025-08-07" }, { "x-api-key": "p" })["anthropic-beta"],
    modelRequestHeaders({ "anthropic-beta": "context-1m-2025-08-07,interleaved-thinking-2025-05-14" }, { "x-api-key": "p" })["anthropic-beta"],
  );
  assert.deepEqual(betasFor({ "anthropic-beta": "files-api-2025-04-14,effort-2025-11-24,oauth-2025-04-20" }), {
    kept: ["effort-2025-11-24"], dropped: ["files-api-2025-04-14", "oauth-2025-04-20"],
  }, "the login beta is the platform's to add, never a caller's");
});

test("a provider that does not speak the Anthropic format gets no Anthropic headers, whatever the caller sent, and a plain accept is JSON", () => {
  assert.deepEqual(modelRequestHeaders({ "content-type": "application/json", accept: "*/*", "openai-beta": "x", "anthropic-version": "2023-06-01", "anthropic-beta": "effort-2025-11-24" }, { authorization: "Bearer p" }, "other"), {
    authorization: "Bearer p", "user-agent": GATEWAY_USER_AGENT, "content-type": "application/json", accept: "application/json",
  });
  // An Anthropic-format provider gets the platform's version even when the
  // caller sent none, and a credential map can never smuggle its own.
  assert.equal(modelRequestHeaders({}, { "x-api-key": "p", "anthropic-version": "1999-01-01", "anthropic-beta": "files-api-2025-04-14" })["anthropic-version"], ANTHROPIC_VERSION);
  assert.equal(modelRequestHeaders({}, { "x-api-key": "p", "anthropic-beta": "files-api-2025-04-14" })["anthropic-beta"], undefined);
});

test("the allow list holds nothing that runs on, stores on or bills the provider account, or names the caller", () => {
  for (const b of ALLOWED_BETAS) assert.doesNotMatch(b, /^(files-api|mcp-|web-search|managed-agents|environments|ccr-|agent-memory|dreaming|afk-mode|message-batches|message-threads|resumption|request-tags|user-profiles|program-use-case|oidc-federation|fallback-credit|server-side-fallback|oauth-|advisor-tool|fast-mode)/, b);
});

test("a credential map cannot carry a version, beta or user agent in any case (Codex round 2)", () => {
  const out = modelRequestHeaders({}, { "X-Api-Key": "p", "Anthropic-Beta": "files-api-2025-04-14", "Anthropic-Version": "1999", "User-Agent": "sdk" });
  assert.deepEqual(out, { "x-api-key": "p", ...SDK, accept: "application/json", "anthropic-version": ANTHROPIC_VERSION });
});

test("Messages keeps fast speed for pricing and keeps the advisor tool for local execution", () => {
  const asked = { "anthropic-beta": "claude-code-20250219,afk-mode-2026-01-31,advisor-tool-2026-03-01,fast-mode-2026-02-01,dangerous-tool-use-2026-09-03" };
  const body = (extra: object) => Buffer.from(JSON.stringify({
    model: "claude-opus-5-5", max_tokens: 100, speed: "fast", safeguards: [{ type: "dangerous_tool_use" }],
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "Bash", input_schema: { type: "object" } }, { type: "advisor_20260301", name: "advisor", model: "claude-fable-5-2" }],
    ...extra,
  }));
  const out = withoutDroppedBetaParts(asked, body({}), true);
  const j = JSON.parse(out.body!.toString());
  assert.equal(j.speed, "fast");
  assert.deepEqual(j.safeguards, [{ type: "dangerous_tool_use" }], "a safety classifier request is never dropped silently (Codex review)");
  assert.deepEqual(j.tools.map((t: { name: string }) => t.name), ["Bash", "advisor"], "the advisor tool stays: foldrun runs it (server-tools.ts)");
  assert.deepEqual(out.dropped, []);
  const other = withoutDroppedBetaParts(asked, body({}));
  assert.deepEqual(other.dropped.map((d) => `${d.kind}:${d.part}`), ["field:speed"]);
  for (const extra of [
    { tool_choice: { type: "tool", name: "advisor" } },
    { tool_choice: { type: "any" } },
    { tools: [{ type: "bash_20250124", name: "bash" }, { type: "advisor_20260301", name: { not: "a string" } }], tool_choice: { type: "any" } },
    { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "advisor", input: {} }, { type: "advisor_tool_result", tool_use_id: "s1", content: {} }] }, { role: "user", content: "go on" }] },
  ]) {
    const kept = JSON.parse(withoutDroppedBetaParts(asked, body(extra)).body!.toString());
    assert.ok(kept.tools.some((t: { type?: string }) => t.type === "advisor_20260301"), JSON.stringify(extra));
  }
  // Not asked for: nothing taken, the very same buffer (a cached prefix stays byte-stable).
  const plain = Buffer.from(JSON.stringify({ model: "m", speed: "fast", tools: [{ type: "advisor_20260301", name: "advisor" }] }));
  const same = withoutDroppedBetaParts({ "anthropic-beta": "claude-code-20250219" }, plain);
  assert.equal(same.body, plain);
  assert.equal(same.dropped.length, 0);
  const fast = Buffer.from('{ "model": "m", "speed": "fast" }');
  assert.equal(withoutDroppedBetaParts({ "anthropic-beta": "fast-mode-2027-01-01" }, fast, true).body, fast);
  // A standard request keeps the same bytes and headers as before.
  const standard = Buffer.from('{ "model": "m", "speed": "standard" }');
  assert.equal(withoutDroppedBetaParts({}, standard, true).body, standard);
  assert.equal(withoutDroppedBetaParts(asked, standard, true).body!.toString(), '{"model":"m"}');
  assert.ok(!modelRequestHeaders(asked)["anthropic-beta"].includes("fast-mode"));
  // The next dated version of the beta is dropped the same way.
  const next = withoutDroppedBetaParts({ "anthropic-beta": "fast-mode-2027-01-01" }, Buffer.from(JSON.stringify({ model: "m", speed: "fast" })));
  assert.equal(JSON.parse(next.body!.toString()).speed, undefined);
});
