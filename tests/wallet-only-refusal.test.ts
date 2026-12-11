// The refusal of a tool paid from wallet top-ups, once plan credit pays Claude only: it names what the call needs.
//
//   node --test tests/wallet-only-refusal.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-wallet-only-refusal-"));

const { toolTopUpRefusal, toolsMessage, toolRefusalCode } = await import("../src/wallet-only.ts");

test("a tool refused for an empty wallet names what the call needs, once under foldrun's tools:", () => {
  const r = toolTopUpRefusal("tool:web_search", 0.01);
  assert.equal(r.status, 402);
  assert.equal(r.code, "wallet_only_unfunded");
  assert.match(r.message, /\(this call needs up to \$0\.01\)/);
  assert.equal(toolsMessage(r.message), r.message, "not prefixed twice");
  assert.doesNotMatch(toolTopUpRefusal("tool:web_search").message, /needs up to/, "no amount, none said");
});

test("the wallet code is kept and any other meter refusal stays tool_refused", () => {
  assert.equal(toolRefusalCode("wallet_only_unfunded"), "wallet_only_unfunded");
  assert.equal(toolRefusalCode("extra_usage_limit"), "tool_refused");
  assert.equal(toolRefusalCode(undefined), "tool_refused");
});
