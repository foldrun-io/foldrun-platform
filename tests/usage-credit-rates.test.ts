import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "usage-credits-"));
process.env.FOLDRUN_DATA = root;
delete process.env.FOLDRUN_DATABASE_URL;
const { appendLedgerFile, renewalPremiums, renewalPaid, usageLegs } = await import("../src/ledger.ts");
const { membersUsage } = await import("../src/usage-members.ts");
const { expectedRunUsd } = await import("../src/reservations.ts");
const { usageBreakdowns } = await import("../src/usage-breakdown.ts");
const { accountUsage, spendHistory } = await import("../src/usage.ts");
const { reserveCall, closeCall, markSettled } = await import("../src/model-usage.ts");
const { writeRun } = await import("../../foldrun-core/src/store.ts");
const { billing } = await import("../src/billing.ts");
const t = new Date(Date.now() - 10000).toISOString();
const day = t.slice(0, 10);
const closes = t;
const plain = { computeUsd: 0, networkUsd: 0, modelUsd: 0 };
const renewal = { t: "2099-01-01T00:00:00Z", kind: "adjustment", key: "renewal-paid:test", usd: 3, receipt: { closes, creditsUsd: 6 } } as const;

test("a partial renewal returns cash in book order and adds only the extra credits to usage", async () => {
  const split = { ...plain, computeUsd: 1, networkUsd: 0.5, modelUsd: 0.5, awaits: { closes, usd: 2 } };
  const charges = ["a", "b"].map(payer => ({ t, kind: "run" as const, runId: payer, payer, workspace: "desk", flow: "f", agents: { writer: 2 }, usd: -2, split }));
  const book = [...charges, renewal];
  assert.deepEqual([...renewalPaid(book).values()], [2, 1]);
  assert.deepEqual([...renewalPremiums(book).values()], [2, 1]);
  assert.equal(renewalPremiums([...charges, { ...renewal, receipt: { closes } }]).size, 0);
  assert.deepEqual(usageLegs(split, 1.25, 1.25), { computeUsd: 2, networkUsd: 0.75, modelUsd: 0.5 });
  appendLedgerFile("team", book);
  const { members } = await membersUsage("team", { only: "b", from: day, to: day });
  assert.deepEqual(members, [{ member: "b", usd: 3, coveredUsd: 2, walletUsd: 1, lines: 1 }]);
  const history = await spendHistory("team");
  assert.deepEqual([history.totalUsd, history.platformUsd, history.modelUsd, history.byAgent[0]?.totalUsd], [7, 5.5, 1.5, 7]);
});

test("admission uses displaced cash while run meters use the recorded credits", async () => {
  const tenant = "meters";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  writeRun(tenant, "desk", { id: "run-meter", flow: "f", startedAt: t, status: "completed", steps: [
    { agent: "a", status: "completed", computeSecs: 3600, reserved: { cpus: 1, memGiB: 1 }, traffic: { rxBytes: 1e9, txBytes: 1e9 } },
  ] } as never);
  appendLedgerFile(tenant, [
    { t, kind: "run", runId: "run-meter", workspace: "desk", flow: "f", usd: -2, split: { ...plain, networkUsd: 2, subPeriod: t, coveredUsd: 4, coveredNormalUsd: 2, covered: { ...plain, computeUsd: 4 }, awaits: { closes, usd: 2 } } },
    { t, kind: "adjustment", reason: "pod", note: "search pod", usd: -0.5, split: { ...plain, computeUsd: 0.5, awaits: { closes, usd: 0.5 } } },
    { t, kind: "adjustment", reason: "fee", note: "storage", usd: -0.5, split: { ...plain, computeUsd: 0.5, awaits: { closes, usd: 0.5 } } },
    renewal,
  ]);
  assert.equal(await expectedRunUsd(tenant, "desk", "f"), 4);
  const b = billing(), saved = b.meterRates;
  b.meterRates = () => ({ creditUsd: 0.01, vcpuUsdPerHour: 3, ramUsdPerGibHour: 1, diskUsdPerGibMonth: 0, networkInUsdPerGb: 1, networkOutUsdPerGb: 3, networkUsdPerGb: 3, storageUsdPerGbMonth: 0, margin: 1 });
  try {
    const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
    const m = Object.fromEntries(u.compute.meters.map(m => [m.meter, m.credits]));
    assert.deepEqual([m.vcpu, m.ram, m.network_in, m.network_out, m.search, m.storage, u.billed?.totalCredits], [300, 100, 100, 300, 100, 100, 1000]);
  } finally {
    if (saved) b.meterRates = saved;
    else delete b.meterRates;
  }
});

test("a settlement spanning days shares extra credits by normal cost, excluding Claude", async () => {
  const tenant = "models", key = "model:mixed", ids: string[] = [];
  for (const [provider, model, costUsd, at] of [["openai", "a", 1, t], ["foldrun", "tool:web_search", 2, t], ["anthropic", "claude-x", 1, t], ["openai", "b", 1, "2020-01-01T00:00:00Z"]] as const) {
    const call = await reserveCall({ tenant, kind: "run", provider, model, estimateUsd: costUsd, margin: 1, priceVersion: 1 }, 0, new Date(at));
    assert.ok(call.ok);
    await closeCall(call.id, { costUsd, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, new Date(at));
    ids.push(call.id);
  }
  await markSettled(ids, key);
  appendLedgerFile(tenant, [
    { t, key, kind: "adjustment", reason: "usage", usd: -4, split: { ...plain, modelUsd: 4, coveredUsd: 2, coveredNormalUsd: 1, covered: { ...plain, modelUsd: 2 }, awaits: { closes, usd: 3 } } },
    renewal,
  ]);
  const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
  assert.deepEqual(Object.fromEntries(u.tokens.byModel.map(r => [r.model, r.billedCredits])), { a: 200, "tool:web_search": 400, "claude-x": 100 });
});

test("code_run reports the credits drawn at settlement; an open call is not counted until it ends (FOL-587)", async () => {
  const tenant = "code", key = "model:code";
  const call = { tenant, kind: "coding" as const, provider: "foldrun", model: "tool:code_run", estimateUsd: 1, margin: 1, priceVersion: 1 };
  const held = await reserveCall(call, 0, new Date(t));
  assert.ok(held.ok);
  await closeCall(held.id, { costUsd: 1, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  await markSettled([held.id], key);
  appendLedgerFile(tenant, [{ t, key, kind: "adjustment", reason: "usage", usd: 0, split: { ...plain, coveredUsd: 3, coveredNormalUsd: 1, covered: { ...plain, computeUsd: 3 } } }]);
  assert.ok((await reserveCall(call, 0, new Date(t))).ok);
  const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
  assert.equal(u.compute.meters.find(m => m.meter === "code")?.credits, 300);
  assert.equal(u.billed?.totalCredits, 300, "the same as the ledger");
});

test("an execution settlement leaves the next step's compute, traffic and operator estimate intact", async () => {
  const tenant = "partial", runId = "partial-run";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  writeRun(tenant, "desk", { id: runId, flow: "f", startedAt: t, status: "running",
    steps: ["a", "b"].map(id => ({ executionId: id, agent: id, model: id, supply: "operator", costUsd: 1,
      tokens: { input: 1, output: 1 }, status: "completed", computeSecs: 3600, reserved: { cpus: 1, memGiB: 0 },
      traffic: { rxBytes: 1e9, txBytes: 0 } })) } as never);
  appendLedgerFile(tenant, [{ t, runId, key: `run:${runId}:exec:a`, kind: "adjustment", reason: "usage", usd: -6,
    split: { computeUsd: 2, networkUsd: 2, modelUsd: 2 } }]);
  const b = billing(), { meterRates, listPrice } = b;
  b.listPrice = q => ({ modelUsd: q.tokenCostUsd, computeUsd: 0 });
  b.meterRates = () => ({ creditUsd: 0.01, vcpuUsdPerHour: 1, ramUsdPerGibHour: 0, diskUsdPerGibMonth: 0, networkInUsdPerGb: 1, networkOutUsdPerGb: 0, networkUsdPerGb: 1, storageUsdPerGbMonth: 0, margin: 1 });
  try {
    const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
    const m = Object.fromEntries(u.compute.meters.map(m => [m.meter, m.credits]));
    assert.deepEqual([m.vcpu, m.network_in, u.billed?.totalCredits], [300, 300, 600]);
    assert.deepEqual(Object.fromEntries(u.tokens.byModel.map(r => [r.model, r.billedCredits])), { a: 200, b: 100 });
    appendLedgerFile(tenant, [{ t, runId, kind: "run", workspace: "desk", usd: -1, split: { ...plain, modelUsd: 1 } }]);
    const final = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
    assert.deepEqual(Object.fromEntries(final.tokens.byModel.map(r => [r.model, r.billedCredits])), { a: 200, b: 100 });
  } finally {
    b.listPrice = listPrice;
    if (meterRates) b.meterRates = meterRates;
    else delete b.meterRates;
  }
});

test("gateway premiums follow non-Claude agents in both reports and measured compute excludes network", async () => {
  const tenant = "agents", runId = "mixed-run";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  writeRun(tenant, "desk", { id: runId, flow: "f", startedAt: t, status: "completed",
    steps: ["claude-x", "gpt-x"].map(model => ({ model, agent: model, status: "completed", supply: "foldrun", costUsd: 1 })) } as never);
  appendLedgerFile(tenant, [
    { t, runId, key: "model:mixed", kind: "adjustment", reason: "usage", usd: -1.5,
      split: { ...plain, modelUsd: 1.5, coveredUsd: 1, coveredNormalUsd: 0.5, covered: { ...plain, modelUsd: 1 }, awaits: { closes, usd: 0.5 } } },
    { t, runId, kind: "run", workspace: "desk", flow: "f", usd: 0, agents: {},
      split: { ...plain, coveredUsd: 3, coveredNormalUsd: 2, covered: { ...plain, computeUsd: 1, networkUsd: 2 },
        coveredNormal: { ...plain, computeUsd: 1, networkUsd: 1 } } },
    { ...renewal, usd: 0.5, receipt: { closes, creditsUsd: 1 } },
  ]);
  const u = await accountUsage(tenant);
  assert.equal(u.totals.platformUsd, 0);
  const agents = u.workspaces[0]!.byAgent;
  assert.deepEqual([agents["claude-x"]!.modelUsd, agents["gpt-x"]!.modelUsd], [1, 2]);
  const h = await spendHistory(tenant);
  assert.equal(h.platformUsd, 3);
  assert.deepEqual(Object.fromEntries(h.byAgent.map(a => [a.name, a.totalUsd])), { "desk/claude-x": 1, "desk/gpt-x": 2 });
});

test("a tool premium survives when the only recorded model is Claude", async () => {
  const tenant = "tool-agent", runId = "run-search";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  writeRun(tenant, "desk", { id: runId, flow: "f", startedAt: t, status: "completed",
    steps: [{ model: "claude-x", agent: "a", status: "completed", supply: "foldrun", costUsd: 1 }] } as never);
  appendLedgerFile(tenant, [
    { t, runId, key: "model:search", kind: "adjustment", reason: "usage", usd: -1,
      split: { ...plain, modelUsd: 1, coveredUsd: 2, coveredNormalUsd: 1, covered: { ...plain, modelUsd: 2 } } },
    { t, runId, kind: "run", workspace: "desk", flow: "f", usd: 0, agents: {} },
  ]);
  assert.equal((await accountUsage(tenant)).workspaces[0]!.byAgent.a!.modelUsd, 3);
  assert.equal((await spendHistory(tenant)).byAgent[0]!.totalUsd, 3);
});

test("two settled executions of a loop keep their own models and credits", async () => {
  const tenant = "loop", runId = "run-loop";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  const tries = ["a", "b"].map((model, i) => ({ n: i + 1, model, execution: model, supply: "operator", costUsd: 1, tokens: { input: 1, output: 1 } }));
  writeRun(tenant, "desk", { id: runId, flow: "f", startedAt: t, status: "completed",
    steps: [{ agent: "a", status: "completed", executionId: "b", models: ["a", "b"], tries }] } as never);
  appendLedgerFile(tenant, [
    { t, runId, key: `run:${runId}:exec:a`, kind: "adjustment", reason: "usage", usd: 0,
      split: { ...plain, coveredUsd: 2, coveredNormalUsd: 1, covered: { ...plain, modelUsd: 2 } } },
    { t, runId, key: `run:${runId}:exec:b`, kind: "adjustment", reason: "usage", usd: -1, split: { ...plain, modelUsd: 1 } },
    { t, runId, kind: "run", usd: 0, split: plain },
  ]);
  const b = billing(), { listPrice } = b;
  b.listPrice = q => ({ modelUsd: q.tokenCostUsd, computeUsd: 0 });
  try {
    const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
    assert.equal(u.compute.bySize[0]?.steps, 1);
    assert.deepEqual(Object.fromEntries(u.tokens.byModel.map(r => [r.model, r.billedCredits])), { a: 200, b: 100 });
  } finally { b.listPrice = listPrice; }
});

test("a rewound step without booked executions retains its compute and operator tokens", async () => {
  const tenant = "rewound", runId = "run-rewound";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  const attempt = { n: 1, model: "writer", supply: "operator", costUsd: 1, tokens: { input: 3, output: 1 }, computeSecs: 3600 };
  writeRun(tenant, "desk", { id: runId, flow: "f", startedAt: t, status: "completed",
    steps: [{ ...attempt, agent: "a", status: "pending", tries: [attempt], reserved: { cpus: 1, memGiB: 1 } }] } as never);
  appendLedgerFile(tenant, [{ t, runId, kind: "run", usd: -2, split: { ...plain, modelUsd: 1, computeUsd: 1 } }]);
  const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
  assert.equal(u.compute.bySize[0]?.hours, 1);
  assert.equal(u.tokens.byModel.find(r => r.model === "writer")?.inputTokens, 3);
});

test("an old move snapshot without execution IDs keeps booked credits, including a tokenless operator", async () => {
  const tenant = "old-move", runId = "run-old";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  writeRun(tenant, "desk", { id: runId, startedAt: t, status: "completed", steps: [
    { agent: "a", status: "completed", supply: "operator", model: "first", costUsd: 2, tokens: null, computeSecs: 60, reserved: { cpus: 1, memGiB: 0 } },
    { agent: "b", status: "completed", supply: "operator", model: "second", costUsd: 1, tokens: { input: 1, output: 1 } },
  ] } as never);
  appendLedgerFile(tenant, [
    { t, runId, key: `run:${runId}:exec:a`, kind: "adjustment", reason: "usage", usd: -4, split: { ...plain, computeUsd: 1, modelUsd: 3 } },
    { t, runId, kind: "run", usd: 0, split: plain },
  ]);
  const b = billing(), { listPrice } = b;
  b.listPrice = q => ({ modelUsd: q.tokenCostUsd, computeUsd: 0 });
  try {
    const u = await usageBreakdowns(tenant, { from: day, to: day, storageBytes: 0 });
    assert.equal(u.compute.meters.find(m => m.meter === "vcpu")?.credits, 100);
    assert.deepEqual(Object.fromEntries(u.tokens.byModel.map(r => [r.model, r.billedCredits])), { first: 200, second: 100 });
  } finally { b.listPrice = listPrice; }
});

test("gateway shares count rewound attempts and only the current execution of a carried step", async () => {
  const { callShares } = await import("../src/gateway-shares.ts");
  const attempt = { model: "gpt-x", supply: "foldrun", costUsd: 1 };
  const run = { id: "here", steps: [
    { ...attempt, agent: "loop", status: "pending", tries: [attempt] },
    { ...attempt, agent: "again", status: "skipped", carriedFrom: "old", executionRun: "here", executionId: "new",
      tries: [{ ...attempt, execution: "old", costUsd: 9 }, { ...attempt, execution: "new" }] },
    { agent: "other", status: "completed", supply: "foldrun", model: "claude-x", costUsd: 1 },
  ] };
  assert.deepEqual(callShares(5, run as never, {}, 2), { loop: 2, again: 2, other: 1 });
});
