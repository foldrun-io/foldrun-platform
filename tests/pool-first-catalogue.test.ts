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
Object.assign(billing(), freeBilling, {
  enabled: () => true,
  toppedUpUsd: async () => 10,
  providerLogins: () => new Set(["anthropic"]),
  modelPriceList: () => [{ provider: "anthropic", model, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: null, cacheWritePerMTok: null }],
});
const { foldrunModelsView, apiCatalogueModels } = await import("../src/model-choice.ts");
const settings = await import("../src/settings.ts");
const key = "models.wallet_bedrock";
if (!settings.settingDef(key)) settings.registerSettings([{ key, env: "FOLDRUN_WALLET_BEDROCK", type: "boolean", default: true, group: "billing", label: key, help: key, owner: true, consoleOnly: true }]);
const dir = path.join(data, "operator", "accounts");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "acme.json"), JSON.stringify({ plan: { anthropicViaGateway: true } }));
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
