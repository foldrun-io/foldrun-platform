import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-margin-"));
process.env.FOLDRUN_EDITION = "hosted"; delete process.env.FOLDRUN_DATABASE_URL;
const adapter = new URL("../src/billing-hosted.ts", import.meta.url).href;
const h = registerHooks({ load: (u, c, n) => (u === adapter ? { format: "module", shortCircuit: true, source: "export const hosted = {};" } : n(u, c)) });
const { billing, freeBilling } = await import("../src/billing.ts"); h.deregister();
const list = { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1, cacheWritePerMTok: 2.5, maxOutputTokens: 8192, version: 1 };
Object.assign(billing(), freeBilling, { modelPrice: () => list });
const settings = await import("../src/settings.ts");
settings.registerSettings([{ key: "models.wallet_bedrock", env: "WB", type: "boolean", default: false, group: "billing", label: "x", help: "x", owner: true }]);
const { installPlatform } = await import("../src/index.ts");
const { platform } = await import("../../foldrun-core/src/platform.ts");
installPlatform();
await settings.loadSettings();
const r = (k: number) => ({ inputPerMTok: 2.2 * k, outputPerMTok: 11 * k, cacheReadPerMTok: 0.11 * k, cacheWritePerMTok: 2.75 * k });
const id = "anthropic.claude-sonnet-5-6", target = { id: "us." + id, arn: "a", destinations: ["d"] };
const round = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round((v as number) * 1e6) / 1e6]));
const approval = { enabled: true, verified: true, model: "claude-sonnet-5-6", target: target.id, destinations: ["d"], cost: round(r(1)), sell: round(r(1.2)), maxOutputTokens: 8192, over: { overPromptTokens: 100000, cost: round(r(2)), sell: round(r(2.4)) } };
const inv = { synced: "now", models: [{ id, arn: "a", name: "n", provider: "Anthropic", lifecycle: "ACTIVE", inputs: ["TEXT"], outputs: ["TEXT"], inference: [], streaming: true, targets: [target], seen: "now" }] };
const { bedrockOffer } = await import("../src/bedrock-catalogue.ts");
const per = (v?: number | null) => Math.round((v ?? 0) * 1e12) / 1e6;
test("before the margin, and Bedrock's only when the door would use it", () => {
  settings.setBedrockSnapshotForTest(inv, { value: JSON.stringify({ [id]: approval }), version: 1 });
  assert.ok(bedrockOffer("anthropic", "claude-sonnet-5-6"), "the offer is on");
  const p = () => platform.modelPrice!("anthropic", "claude-sonnet-5-6")!;
  process.env.WB = "0"; assert.equal(per(p().input), 2, "wallet Bedrock off: the list");
  process.env.WB = "1"; assert.equal(per(p().input), 2.2, "on: Bedrock's cost, not the sell rate");
  assert.deepEqual([per(p().output), per(p().cacheRead), per(p().cacheWrite), per(p().over?.input), p().over?.overPromptTokens], [11, 0.11, 2.75, 4.4, 100000]);
});

test("an approval with no long prompt card takes the list's, never the short price", () => {
  process.env.WB = "1";
  const { over: _none, ...short } = approval;
  settings.setBedrockSnapshotForTest(inv, { value: JSON.stringify({ [id]: short }), version: 2 });
  const p = () => platform.modelPrice!("anthropic", "claude-sonnet-5-6")!;
  assert.equal(p().over, undefined, "no card anywhere: none made up");
  const long = { overPromptTokens: 100000, inputPerMTok: 10, outputPerMTok: 50, cacheReadPerMTok: 0.5, cacheWritePerMTok: 12.5 };
  Object.assign(billing(), { modelPrice: () => ({ ...list, over: long }) });
  try {
    assert.deepEqual([per(p().input), per(p().over?.input), per(p().over?.output), p().over?.overPromptTokens], [2.2, 10, 50, 100000]);
    // A list whose long rate is below the approval's own short one never makes a long prompt cheaper.
    Object.assign(billing(), { modelPrice: () => ({ ...list, over: { ...long, inputPerMTok: 2.1, cacheReadPerMTok: null } }) });
    assert.deepEqual([per(p().over?.input), per(p().over?.output), per(p().over?.cacheRead)], [2.2, 50, 0.11]);
  } finally {
    Object.assign(billing(), { modelPrice: () => list });
  }
});
