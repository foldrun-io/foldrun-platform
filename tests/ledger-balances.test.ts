import { test } from "node:test";
import assert from "node:assert/strict";
import { balancesAfter, type LedgerEntry } from "../src/ledger.ts";

test("the balance after each line is the sum so far, and the last is the balance", () => {
  const book = [10, -0.1, -0.2, 5, -14.7].map((usd, i) => ({ t: `2026-12-0${i + 1}T00:00:00Z`, kind: usd > 0 ? "topup" : "run", usd }) as LedgerEntry);
  const after = balancesAfter(book);
  assert.deepEqual(book.map((e) => after.get(e)), [10, 9.9, 9.7, 14.7, 0], "whole micro-dollars, no float dust");
  assert.equal(balancesAfter([]).size, 0);
});
