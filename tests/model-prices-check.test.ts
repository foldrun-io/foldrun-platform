// The dev pipeline's check that the console's price list names every model
// Anthropic serves (FOL-604): scripts/model-prices-check.ts, its pure parts.
//
//   node --test tests/model-prices-check.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicModelIds, modelListKey, unpricedModels } from "../scripts/model-prices-check.ts";
import { operatorCredential } from "../src/gateway-door.ts";

test("every model Anthropic lists without a price row is named; Mythos is left out; a repeat is named once", () => {
  const priced = new Set(["claude-opus-5-5", "claude-haiku-4-5"]);
  const ids = ["claude-opus-5-5", "claude-haiku-4-5-20251001", "claude-sonnet-6", "claude-mythos-5-2", "claude-mythos-preview", "claude-sonnet-6", "claude-fable-6"];
  // A dated id priced at its alias's row is the caller's to say (modelPrice); here: priced by its base.
  const got = unpricedModels(ids, (id) => priced.has(id.replace(/-20\d{6}$/, "")));
  assert.deepEqual(got, ["claude-fable-6", "claude-sonnet-6"]);
  assert.deepEqual(unpricedModels([], () => false), []);
});

test("Anthropic's list is read page by page with the key and version headers; a refusal is an error, not an empty list", async () => {
  const seen: { url: string; key: string | null; version: string | null }[] = [];
  const pages = [
    { data: [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }], has_more: true, last_id: "claude-sonnet-5-5" },
    { data: [{ id: "claude-haiku-5-5" }], has_more: false, last_id: "claude-haiku-5-5" },
  ];
  const fake = (async (url: URL, init: RequestInit) => {
    const h = new Headers(init.headers);
    seen.push({ url: String(url), key: h.get("x-api-key"), version: h.get("anthropic-version") });
    return new Response(JSON.stringify(pages[seen.length - 1]), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  assert.deepEqual(await anthropicModelIds("k-test", fake, "https://example.test"), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].key, "k-test");
  assert.equal(seen[0].version, "2023-06-01");
  assert.match(seen[1].url, /after_id=claude-sonnet-5-5/);
  const refused = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(anthropicModelIds("bad", refused, "https://example.test"), /answered 401/);
  // A page that cannot be finished is not "every model priced" (Codex).
  const page = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(anthropicModelIds("k", page({ data: [], has_more: true }), "https://example.test"), /no next page/);
  await assert.rejects(anthropicModelIds("k", page({ has_more: false }), "https://example.test"), /without a data list/);
  await assert.rejects(anthropicModelIds("k", page({ data: [], has_more: false }), "https://example.test"), /empty/);
  await assert.rejects(anthropicModelIds("k", page({ data: [{ id: "a" }], has_more: "true", last_id: "a" }), "https://example.test"), /whether it has more/);
  await assert.rejects(anthropicModelIds("k", page({ data: [{ id: "a" }, { nope: 1 }], has_more: false }), "https://example.test"), /no id/);
  await assert.rejects(anthropicModelIds("k", page({ data: [{ id: "a" }], has_more: true, last_id: "a" }), "https://example.test"), /ran past 50 pages|no next page/);
});

test("the list is asked with the sealed key, else the operator's API key, never a login", () => {
  assert.equal(modelListKey("sealed", { kind: "key", value: "env" }), "sealed");
  assert.equal(modelListKey(null, { kind: "key", value: "env" }), "env");
  assert.equal(modelListKey(null, { kind: "login", value: "sk-ant-oat-x" }), null);
  assert.equal(modelListKey(null, { kind: "bearer", value: "b" }), null);
  assert.equal(modelListKey(null, null), null);
  // Dev's gateway (found 30 Nov 2026): no sealed key, ANTHROPIC_API_KEY in its env.
  assert.equal(modelListKey(null, operatorCredential({ ANTHROPIC_API_KEY: " sk-ant-api-x " })), "sk-ant-api-x");
  // A key meant for another endpoint is never sent to Anthropic.
  assert.equal(modelListKey(null, operatorCredential({ ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "https://elsewhere.example" })), null);
});
