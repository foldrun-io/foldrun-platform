import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-pool-catalogue-"));
after(() => fs.rmSync(data, { recursive: true, force: true }));
process.env.FOLDRUN_DATA = data;
process.env.FOLDRUN_EDITION = "hosted";
process.env.FOLDRUN_MODEL_SUPPLY = "1";
delete process.env.FOLDRUN_DATABASE_URL;

// The public build's null billing adapter forces edition() to self-hosted.
const adapter = new URL("../src/billing-hosted.ts", import.meta.url).href;
const hooks = registerHooks({
  load(url, context, next) {
    return url === adapter ? { format: "module", shortCircuit: true, source: "export const hosted = {};" } : next(url, context);
  },
});
const { billing, freeBilling } = await import("../src/billing.ts");
hooks.deregister();
const model = "claude-x";
const price = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8192, version: 1 };
Object.assign(billing(), freeBilling, {
  enabled: () => true,
  toppedUpUsd: async () => 10,
  loginPool: () => ({}),
  modelPrice: () => price,
  modelPriceList: () => [{ provider: "anthropic", model, ...price }],
});
const { foldrunModelsView, apiCatalogueModels } = await import("../src/model-choice.ts");
const settings = await import("../src/settings.ts");
const key = "models.wallet_bedrock";
if (!settings.settingDef(key)) settings.registerSettings([{ key, env: "FOLDRUN_WALLET_BEDROCK", type: "boolean", default: true, group: "billing", label: key, help: key, owner: true, consoleOnly: true }]);
const dir = path.join(data, "operator", "accounts");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "acme.json"), JSON.stringify({ plan: { anthropicViaGateway: true } }));
// A pool-first organization that also holds the platform-key lever (dev's
// own, 22 Dec 2026): not a managed wallet, its Claude still the pool's.
fs.writeFileSync(path.join(dir, "lever.json"), JSON.stringify({ plan: { anthropicViaGateway: true } }));
process.env.FOLDRUN_PLATFORM_KEY_ACCOUNTS = "lever,lever-plan";
await settings.loadSettings();
settings.setBedrockSnapshotForTest({ synced: "now", models: [] });

test("the picker offers priced wallet Claude without a Bedrock offer only to pool-first organizations", async () => {
  const [off] = (await foldrunModelsView("other")).catalog;
  assert.equal(off.available, false);
  assert.equal(off.api.available, false);
  const [row] = (await foldrunModelsView("acme")).catalog;
  assert.equal(row.available, true);
  assert.equal(row.payer, "wallet top-ups");
  assert.equal(row.walletSupply, "login-pool");
  assert.deepEqual(row.api, { available: true, covered: false, payer: "wallet top-ups" });
});

test("the API lists priced wallet Claude without a Bedrock offer only to pool-first organizations", async () => {
  assert.deepEqual(await apiCatalogueModels("other"), []);
  const rows = await apiCatalogueModels("acme");
  assert.deepEqual(rows.map(m => m.id), ["anthropic/" + model]);
  assert.equal(rows[0].payer, "wallet top-ups");
  assert.equal(rows[0].supply, "login-pool");
  assert.equal(rows[0].covered, false);
});

async function assertPoolOnlyUnavailable() {
  const [row] = (await foldrunModelsView("acme")).catalog;
  assert.equal(row.available, false);
  assert.equal(row.api.available, false);
  assert.equal(row.walletSupply, undefined);
  assert.deepEqual(await apiCatalogueModels("acme"), []);
}

test("pool-only Claude is unavailable without a login pool", async t => {
  t.mock.method(billing(), "loginPool", () => null);
  await assertPoolOnlyUnavailable();
});

test("pool-only Claude is unavailable without cache prices", async t => {
  const incomplete = { ...price, cacheReadPerMTok: null, cacheWritePerMTok: null };
  t.mock.method(billing(), "modelPrice", () => incomplete);
  t.mock.method(billing(), "modelPriceList", () => [{ provider: "anthropic", model, ...incomplete }]);
  await assertPoolOnlyUnavailable();
});

test("a pool-first organization with the platform-key lever lists its Claude on the API too", async () => {
  const rows = await apiCatalogueModels("lever");
  assert.deepEqual(rows.map(m => m.id), ["anthropic/" + model]);
  const [row] = (await foldrunModelsView("lever")).catalog;
  assert.equal(row.api.available, true);
});

test("a lever organization's empty wallet lists its Claude as needing a top-up, not as callable", async t => {
  t.mock.method(billing(), "toppedUpUsd", async () => 0);
  assert.deepEqual(await apiCatalogueModels("lever"), []);
  const [row] = (await foldrunModelsView("lever")).catalog;
  assert.equal(row.api.available, false);
  assert.ok(row.api.reason, "says why");
});


test("a lever organization with a plan lists the Claude its plan pays, with no pool-first switch and an empty wallet", async t => {
  t.mock.method(billing(), "toppedUpUsd", async () => 0);
  assert.deepEqual(await apiCatalogueModels("lever-plan"), [], "no plan, no credits: nothing to call");
  const { coveredModel } = billing();
  billing().coveredModel = async (tenant, provider, _model, via) => tenant === "lever-plan" && provider === "anthropic" && via === "api";
  t.after(() => { billing().coveredModel = coveredModel; });
  const rows = await apiCatalogueModels("lever-plan");
  assert.deepEqual(rows.map(m => m.id), ["anthropic/" + model]);
  assert.equal(rows[0].covered, true);
  assert.equal(rows[0].supply, "login-pool");
  const [row] = (await foldrunModelsView("lever-plan")).catalog;
  assert.equal(row.api.available, true);
  assert.equal(row.api.covered, true);
});

// The platform's Anthropic API key in the route order (models.claude_route,
// 22 Dec 2026): Claude with no Bedrock offer is listed on it, to any
// organization the order covers; off for one whose own line is empty.
test("the route order lists Claude without a Bedrock offer on the platform's API key", async t => {
  const keys = await import("../src/model-keys.ts");
  const old = settings.readSettingsFile();
  const at = new Date().toISOString();
  const write = async (rows: { key: string; value: string }[]) => {
    settings.writeSettingsFile([{ key, value: true, version: 1, updatedAt: at, updatedBy: "owner" },
      ...rows.map(r => ({ ...r, version: 1, updatedAt: at, updatedBy: "owner" }))]);
    await settings.loadSettings();
  };
  t.after(async () => { keys.resetModelKeysForTests(); settings.writeSettingsFile(old); await settings.loadSettings(); });
  keys.resetModelKeysForTests();
  await keys.setModelKey("anthropic", "sk-anthropic-platform-0123456789", "operator:test");
  await write([{ key: "models.claude_route", value: "api,bedrock" }, { key: "models.claude_route_orgs", value: "acme=pool,api; lever=" }]);
  const [other] = (await foldrunModelsView("other")).catalog;
  assert.equal(other.walletSupply, "api");
  assert.equal(other.available, true);
  assert.deepEqual((await apiCatalogueModels("other")).map(m => [m.id, m.walletSupply]), [["anthropic/" + model, "api"]]);
  // Pool first in its own order: still the pool's.
  assert.equal((await foldrunModelsView("acme")).catalog[0].walletSupply, "login-pool");
  // An empty line: as before.
  assert.equal((await foldrunModelsView("lever")).catalog[0].walletSupply, "login-pool");
  // No key: not offered on it.
  await keys.setModelKey("anthropic", null, "operator:test");
  assert.equal((await foldrunModelsView("other")).catalog[0].walletSupply, undefined);
});
