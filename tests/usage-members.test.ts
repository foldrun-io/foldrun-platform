// FOL-596: spend per member, one definition of a dollar.
//   node --test tests/usage-members.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "usage-members-"));
delete process.env.FOLDRUN_DATABASE_URL;
const { appendLedgerFile } = await import("../src/ledger.ts");
const { membersUsage, lineValue } = await import("../src/usage-members.ts");
const now = new Date().toISOString();
const line = (o: Record<string, unknown>) => ({ t: now, kind: "adjustment", reason: "usage", usd: 0, ...o }) as never;

test("covered and wallet-paid work both count; fees, top-ups and refunds do not; no payer is unattributed", async () => {
  appendLedgerFile("acme", [
    line({ usd: -0.5, payer: "u1", key: "a" }),
    line({ usd: 0, split: { modelUsd: 0, computeUsd: 0, networkUsd: 0, coveredUsd: 2 }, payer: "u1", key: "b" }),
    line({ kind: "run", usd: -1, payer: "u2", key: "c" }),
    line({ usd: -3, key: "d" }),
    line({ kind: "topup", usd: 50, payer: "u1", key: "e" }),
    line({ reason: "fee", usd: -0.3, payer: "u1", key: "f" }),
    line({ reason: "refund", usd: 4, payer: "u1", key: "g" }),
  ]);
  const all = await membersUsage("acme");
  const u1 = all.members.find((m) => m.member === "u1")!;
  assert.deepEqual([u1.usd, u1.coveredUsd, u1.walletUsd, u1.lines], [2.5, 2, 0.5, 2]);
  assert.equal(all.members.find((m) => m.member === "u2")!.usd, 1);
  assert.equal(all.members.find((m) => m.member === null)!.usd, 3);
  const own = await membersUsage("acme", { only: "u2" });
  assert.deepEqual(own.members.map((m) => m.member), ["u2"]);
});

test("a line outside the period is left out; a non-usage line has no value", async () => {
  assert.equal(lineValue({ t: now, kind: "topup", usd: 5 } as never), null);
  const old = await membersUsage("acme", { from: "2020-01-01", to: "2020-01-31" });
  assert.deepEqual(old.members, []);
});

test("a pod session the plan covered in full counts, as a usage line does", () => {
  // What chargePodSession writes for a plan-covered pod (foldrun-admin credits.ts).
  const pod = { t: now, kind: "adjustment", reason: "pod", usd: 0, split: { modelUsd: 0, computeUsd: 0, networkUsd: 0, coveredUsd: 0.75 }, payer: "u3", key: "p" } as never;
  const v = lineValue(pod);
  assert.ok(v, "a covered pod line has a value");
  assert.deepEqual([v.usd, v.covered, v.wallet + 0], [0.75, 0.75, 0]);
  // A zero line with nothing covered is still nothing.
  assert.equal(lineValue({ t: now, kind: "adjustment", reason: "pod", usd: 0, payer: "u3", key: "q" } as never), null);
});
