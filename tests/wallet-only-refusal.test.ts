// The refusal of a tool paid from wallet top-ups, once plan credit pays Claude only: it names what the call needs.
//
//   node --test tests/wallet-only-refusal.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-wallet-only-refusal-"));

const { toolTopUpRefusal, toolsMessage, toolRefusalCode, sayAmount } = await import("../src/wallet-only.ts");
const { billing } = await import("../src/billing.ts");

/** Run `fn` with the credit rate from one place: the console's setting, the
 *  meter's own credit, or none (dollars). Restores both afterwards. */
async function withRate(from: "console" | "meter" | "none", fn: () => void | Promise<void>): Promise<void> {
  const b = billing() as { meterRates?: () => unknown };
  const had = Object.prototype.hasOwnProperty.call(b, "meterRates");
  const prevRates = b.meterRates;
  const prevEnv = process.env.FOLDRUN_CREDITS_PER_USD;
  delete process.env.FOLDRUN_CREDITS_PER_USD;
  if (from === "console") process.env.FOLDRUN_CREDITS_PER_USD = "100";
  // The meter's credit is $0.01 here; with none, no meter rate either.
  b.meterRates = from === "meter" ? () => ({ creditUsd: 0.01 }) : from === "none" ? undefined : () => ({ creditUsd: 0.5 });
  try {
    await fn();
  } finally {
    if (had) b.meterRates = prevRates;
    else delete b.meterRates;
    if (prevEnv === undefined) delete process.env.FOLDRUN_CREDITS_PER_USD;
    else process.env.FOLDRUN_CREDITS_PER_USD = prevEnv;
  }
}

const needs = (usd: number) => toolTopUpRefusal("tool:web_search", usd).message.match(/\(this call needs up to ([^)]+)\)/)?.[1];

test("a tool refused for an empty wallet names what the call needs, once under foldrun's tools:", () => {
  const r = toolTopUpRefusal("tool:web_search", 0.01);
  assert.equal(r.status, 402);
  assert.equal(r.code, "wallet_only_unfunded");
  assert.match(r.message, /\(this call needs up to [^)]+\)/);
  assert.equal(toolsMessage(r.message), r.message, "not prefixed twice");
  assert.doesNotMatch(toolTopUpRefusal("tool:web_search").message, /needs up to/, "no amount, none said");
});

test("the wallet code is kept and any other meter refusal stays tool_refused", () => {
  assert.equal(toolRefusalCode("wallet_only_unfunded"), "wallet_only_unfunded");
  assert.equal(toolRefusalCode("extra_usage_limit"), "tool_refused");
  assert.equal(toolRefusalCode(undefined), "tool_refused");
});

for (const from of ["console", "meter"] as const) {
  test(`a need is said rounded up at the precision shown, never below it (rate from the ${from})`, async () => {
    await withRate(from, () => {
      assert.equal(needs(0.024), "2.4 credits", "2.4 exactly stays 2.4");
      assert.equal(needs(0.0241), "2.5 credits", "2.41: 2.4 would not be enough");
      assert.equal(needs(0.0999), "10 credits", "9.99 goes up to whole credits");
      assert.equal(needs(0.1), "10 credits", "a whole unit stays put");
      assert.equal(needs(0.104), "11 credits", "10.4: 10 would not be enough");
      assert.equal(needs(0.01), "1 credit", "one credit, singular");
      assert.equal(needs(0.00001), "0.1 credits", "a tiny positive need is never 0");
    });
  });
}

test("with no credit rate, a need is said in dollars, rounded up: four places under a cent, else two", async () => {
  await withRate("none", () => {
    assert.equal(needs(0.0101), "$0.02", "$0.0101 is more than $0.01");
    assert.equal(needs(0.02), "$0.02");
    assert.equal(needs(0.00001), "$0.0001", "a tiny need is never $0.0000");
    assert.equal(needs(0.00994), "$0.0100");
    assert.equal(needs(1.234), "$1.24");
  });
});

test("an amount that is not a need (a balance) keeps the nearest", async () => {
  await withRate("console", () => {
    assert.equal(sayAmount(0.0241), "2.4 credits");
    assert.equal(sayAmount(0.104), "10 credits");
    assert.equal(sayAmount(0.00001), "0.01 credits", "nonzero never reads as 0");
  });
  await withRate("none", () => {
    assert.equal(sayAmount(0.0101), "$0.01");
  });
});

test("the refusal keeps its 402 and code, and says no amount without an estimate", async () => {
  await withRate("console", () => {
    for (const usd of [undefined, 0, -1]) {
      const r = toolTopUpRefusal("tool:web_fetch", usd);
      assert.equal(r.status, 402);
      assert.equal(r.code, "wallet_only_unfunded");
      assert.doesNotMatch(r.message, /needs up to/, String(usd));
    }
  });
});
