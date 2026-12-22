// A step on the operator's credential pins each Claude family from the
// console's map (models.supply.anthropic.tiers), the map customer runs use,
// so the SDK binary never picks its own newest, unpriced model
// (22 Dec 2026: sonnet became claude-sonnet-5-6 on dev and was refused).
//
//   node --test tests/operator-family-models.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-family-pins-"));
process.env.FOLDRUN_MODEL_SUPPLY_ANTHROPIC_TIERS = "fast=claude-haiku-5-5,default=claude-sonnet-5-5,max=claude-opus-5-5,fable=claude-fable-5-2";
const { installPlatform } = await import("../src/index.ts");
const { platform } = await import("../../foldrun-core/src/platform.ts");
const { loadSettings } = await import("../src/settings.ts");
const { operatorDoorEnv } = await import("../../foldrun-core/src/model-supply.ts");

test("the operator's families come from the console's tier map", async () => {
  installPlatform();
  await loadSettings();
  assert.deepEqual(platform.operatorFamilyModels?.(), { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", fable: "claude-fable-5-2" });
  const env = operatorDoorEnv({}, platform.operatorFamilyModels?.());
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5-5");
});

test("without fable= in the map, fable is not pinned to the max tier (Opus)", async () => {
  process.env.FOLDRUN_MODEL_SUPPLY_ANTHROPIC_TIERS = "fast=claude-haiku-5-5,default=claude-sonnet-5-5,max=claude-opus-5-5";
  await loadSettings();
  const families = platform.operatorFamilyModels?.() ?? {};
  assert.equal(families.fable, undefined);
  assert.equal(operatorDoorEnv({}, families).ANTHROPIC_DEFAULT_FABLE_MODEL, "claude-fable-5-2");
});

