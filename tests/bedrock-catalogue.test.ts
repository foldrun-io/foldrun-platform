import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverBedrock, mergeInventory, offers, modelStatus, parseApprovals, priceError } from "../src/bedrock-catalogue.ts";
import { bedrockRequest, setBedrockCredentialsForTests } from "../src/bedrock.ts";

const id = "amazon.example-v1:0";
const arn = "arn:aws:bedrock:us-east-2::foundation-model/" + id;
const rates = (n: number) => ({ inputPerMTok: n, outputPerMTok: n, cacheReadPerMTok: n, cacheWritePerMTok: n });
const approval = { model: "example", target: "us." + id, destinations: [arn], enabled: true, verified: true, maxOutputTokens: 4000, cost: rates(.3), sell: rates(.36) };

test("signed Ohio pagination, duplicate models, explicit global selection, retirement and failed refresh", async t => {
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "test", secretAccessKey: "s", expiresAt: Date.now() + 600000 }));
  t.after(() => setBedrockCredentialsForTests(undefined));
  let fail = false;
  const mock = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.host, "bedrock.us-east-2.amazonaws.com");
    assert.match(new Headers(init.headers).get("authorization")!, /us-east-2\/bedrock\/aws4_request/);
    const next = url.searchParams.get("nextToken");
    if (next) assert.equal(next, "x+/=");
    if (fail && next) return new Response(null, { status: 503 });
    const page = next ? {} : { nextToken: "x+/=" };
    return Response.json(url.pathname === "/foundation-models"
      ? { ...page, modelSummaries: [{ modelId: id, modelArn: arn, modelName: "Example", providerName: "Amazon", modelLifecycle: { status: "ACTIVE" }, inferenceTypesSupported: ["ON_DEMAND"], inputModalities: ["TEXT"], outputModalities: ["TEXT"], responseStreamingSupported: true }] }
      : { ...page, inferenceProfileSummaries: [{ inferenceProfileId: (next ? "us." : "global.") + id, inferenceProfileArn: "profile", status: "ACTIVE", models: [{ modelArn: arn }] }] });
  });
  const inventory = await discoverBedrock();
  assert.equal(mock.mock.callCount(), 4);
  assert.equal(inventory.models.length, 1);
  const m = inventory.models[0]!;
  assert.deepEqual(m.targets.map(t => t.id), ["us." + id, id, "global." + id]);
  assert.equal(modelStatus(m), "Discovered");
  const direct = { ...approval, target: id };
  assert.equal(modelStatus(m, direct), "Enabled");
  assert.equal(modelStatus({ ...m, inference: [] }, direct), "Unsupported");
  assert.deepEqual(offers({ inventory, config: undefined }), []);
  const config = { key: "models.bedrock", value: JSON.stringify({ [id]: approval }), version: 42, updatedAt: "", updatedBy: "owner" };
  const [regional] = offers({ inventory, config: { ...config, value: JSON.stringify({ [id]: direct }) } });
  assert.match(bedrockRequest(Buffer.from('{"model":"example"}'), undefined, regional!.target).url, /model\/amazon.example-v1%3A0\/converse-stream/);
  const [enabled] = offers({ inventory, config });
  assert.equal(enabled!.price.version, 42);
  assert.match(bedrockRequest(Buffer.from('{"model":"example"}'), undefined, enabled!.target).url, /us.amazon.example-v1%3A0/);
  assert.equal(modelStatus(m, { ...approval, target: "global." + id }), "Enabled");
  assert.equal(modelStatus(m, { ...approval, destinations: [] }), "Unavailable");
  assert.equal(modelStatus({ ...m, lifecycle: "LEGACY" }, approval), "Retiring");
  assert.deepEqual(offers({ inventory: mergeInventory({ synced: "later", models: [] }, inventory), config }), []);
  fail = true;
  await assert.rejects(discoverBedrock(), /503/);
  assert.deepEqual(offers({ inventory, config }), [enabled]);
});

test("exact decimal floor on all four dimensions and longer prompts", () => {
  assert.equal(priceError(approval), null);
  for (const key of Object.keys(approval.sell)) {
    for (const value of [undefined, null, 0, .359999]) {
      const sell = { ...approval.sell, [key]: value };
      assert.throws(() => parseApprovals(JSON.stringify({ [id]: { ...approval, sell } })));
      assert.throws(() => parseApprovals(JSON.stringify({ [id]: { ...approval, over: { overPromptTokens: 100, cost: approval.cost, sell } } })));
    }
  }
});

test("wallet Claude needs local signing for API listings, covered Claude and cloud steps do not", async t => {
  const { registerSettings, setSupplyLeversForTest, setBedrockSnapshotForTest } = await import("../src/settings.ts");
  const { availableCatalogueModels } = await import("../src/model-choice.ts");
  registerSettings([{ key: "models.wallet_bedrock", env: "FOLDRUN_WALLET_BEDROCK", type: "boolean", default: true, group: "billing", label: "Wallet", help: "" }]);
  setSupplyLeversForTest([]);
  const model = "claude-example", id = "anthropic." + model, target = "us." + id;
  const value = JSON.stringify({ [id]: { ...approval, model, target } });
  setBedrockSnapshotForTest({ synced: "today", models: [{
    id, arn, name: model, provider: "Anthropic", lifecycle: "ACTIVE", streaming: true, inputs: ["TEXT"], outputs: ["TEXT"],
    inference: ["INFERENCE_PROFILE"], seen: "today", targets: [{ id: target, arn: "profile", destinations: [arn] }],
  }] }, { key: "models.bedrock", version: 1, value, updatedAt: "", updatedBy: "owner" });
  t.after(() => { setBedrockSnapshotForTest(); setBedrockCredentialsForTests(undefined); });
  const row = { provider: "anthropic", model, available: true, api: { available: true, covered: false } };
  const view = { catalog: [row] } as import("../src/model-choice.ts").FoldrunModelsView;
  setBedrockCredentialsForTests(null);
  assert.deepEqual(availableCatalogueModels(view, "api"), []);
  assert.deepEqual(availableCatalogueModels(view, "steps"), [row]);
  row.api.covered = true;
  assert.deepEqual(availableCatalogueModels(view, "api"), [row]);
  row.api.covered = false;
  setBedrockCredentialsForTests(async () => ({ accessKeyId: "test", secretAccessKey: "s", expiresAt: Date.now() + 600000 }));
  assert.deepEqual(availableCatalogueModels(view, "api"), [row]);
});
