// The Usage page's breakdowns (FOL-125): tokens by provider and model — the
// account's own key at 0 billed — and compute by meter with quantity and
// credits; a period; a caller limited to some workspaces sees their runs and
// none of the account's money.
//
//   node --test tests/usage-breakdown.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-usage-breakdown-"));
process.env.FOLDRUN_DATA = root;
delete process.env.FOLDRUN_DATABASE_URL;

const { writeRun } = await import("../../foldrun-core/src/store.ts");
const { accountUsage, spendHistory } = await import("../src/usage.ts");
const { usagePeriod } = await import("../src/usage-breakdown.ts");
const { reserveCall, closeCall } = await import("../src/model-usage.ts");

const TODAY = new Date().toISOString().slice(0, 10);

function run(id: string, step: Record<string, unknown>, startedAt = new Date().toISOString()) {
  return {
    id, flow: "daily", tags: [], status: "completed", startedAt, finishedAt: startedAt,
    steps: [{
      agent: "writer", instruction: "x", group: 1, optional: false, status: "completed", events: [], result: "ok", costUsd: 0.5,
      computeSecs: 3600, reserved: { cpus: 2, memGiB: 2, diskGiB: 8 }, size: "small", actual: { rxBytes: 1e9, txBytes: 1e9, busyCpuSecs: 0 },
      ...step,
    }],
  };
}

test("a period is days, defaults to the month so far, and refuses nonsense", () => {
  const p = usagePeriod(undefined, undefined, new Date("2026-11-17T10:00:00Z"));
  assert.deepEqual(p, { from: "2026-11-01", to: "2026-11-17" });
  assert.throws(() => usagePeriod("2026-11-30", "2026-11-01"), /after/);
  assert.throws(() => usagePeriod("yesterday", undefined), /YYYY-MM-DD/);
  assert.throws(() => usagePeriod("2024-01-01", "2026-11-01"), /at most a year/);
});

test("tokens by provider and model: the account's own key is listed at 0 billed; foldrun's models carry the gateway's calls", async () => {
  fs.mkdirSync(path.join(root, "acme/workspaces/desk/runs"), { recursive: true });
  fs.mkdirSync(path.join(root, "acme/workspaces/lab/runs"), { recursive: true });
  writeRun("acme", "desk", run("run-own", {
    supply: "own", credential: "provider: anthropic (your key)", model: "claude-test",
    tokens: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 50 },
  }) as never);
  writeRun("acme", "lab", run("run-lab", { supply: "own", credential: "provider: openai (your key)", model: "gpt-test", tokens: { input: 10, output: 5 } }) as never);
  const open = await reserveCall({ tenant: "acme", kind: "run", runId: "run-fold", step: 0, provider: "anthropic", model: "claude-fold", estimateUsd: 0.2, priceVersion: 1 }, 0);
  assert.ok(open.ok);
  // Still running: its hold is an estimate, never shown as spend, or the figure would fall when it ends (FOL-587).
  assert.equal((await accountUsage("acme")).tokens.byModel.some((r) => r.model === "claude-fold"), false);
  await closeCall(open.id, { tokens: { input: 2000, output: 100, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.04 });

  const u = await accountUsage("acme");
  assert.equal(u.period.to, TODAY);
  const own = u.tokens.byModel.find((r) => r.model === "claude-test")!;
  assert.deepEqual([own.supply, own.provider, own.calls, own.inputTokens, own.cacheReadTokens, own.cacheWriteTokens, own.outputTokens, own.billedCredits], ["own", "anthropic", 1, 1000, 500, 50, 200, 0]);
  assert.match(own.billedNote!, /provider bills you/);
  const fold = u.tokens.byModel.find((r) => r.model === "claude-fold")!;
  assert.deepEqual([fold.supply, fold.calls, fold.inputTokens, fold.providerCostUsd], ["foldrun", 1, 2000, 0.04]);
  assert.ok(fold.billedCredits >= 4, "at least the provider's price, in credits");
  assert.equal(u.tokens.totals.byokTokens, 1000 + 200 + 10 + 5);
  assert.equal(u.tokens.byModel[0]!.supply, "foldrun", "foldrun's models first, the account's own key last");
  assert.equal(u.tokens.byModel.at(-1)!.billedCredits, 0);
});

test("compute by meter: reserved vCPU, RAM and disk hours and the network GB, each with its quantity", async () => {
  const u = await accountUsage("acme");
  const m = Object.fromEntries(u.compute.meters.map((x) => [x.meter, x]));
  assert.equal(m.vcpu!.quantity, 4, "two steps of one hour on 2 vCPU");
  assert.equal(m.ram!.quantity, 4);
  assert.equal(m.disk!.quantity, 16);
  assert.equal(m.network!.quantity, Math.round((4e9 / 2 ** 30) * 1000) / 1000, "the deprecated row as before: both ways, in GB of 2^30 bytes");
  assert.equal(m.network_in!.quantity, 2, "1e9 bytes received, twice, in GB of 10^9 bytes");
  assert.equal(m.network!.credits, 0, "the deprecated row prices nothing: network_in and network_out price the same bytes");
  assert.equal(m.network_out!.quantity, 2, "1e9 bytes sent, twice");
  assert.equal(m.vcpu!.unit, "vCPU-hour");
  const small = u.compute.bySize.find((s) => s.size === "small")!;
  assert.deepEqual([small.steps, small.hours, small.vcpu, small.memGiB, small.diskGiB], [2, 2, 2, 2, 8]);
});

test("a period outside the runs sees none of them; a scoped caller sees its own workspaces and none of the account's money", async () => {
  const none = await accountUsage("acme", { from: "2020-01-01", to: "2020-01-31" });
  assert.equal(none.tokens.totals.calls, 0);
  assert.equal(none.compute.meters.find((x) => x.meter === "vcpu")!.quantity, 0);

  const scoped = await accountUsage("acme", { workspaces: ["lab"] });
  assert.equal(scoped.credits, null, "the wallet is not theirs");
  assert.equal(scoped.billed, null);
  assert.equal(scoped.compute.planFee, null);
  assert.deepEqual(scoped.tokens.byModel.map((r) => r.model), ["gpt-test"], "their run only; no host jobs or other workspaces");
  assert.equal(scoped.compute.meters.find((x) => x.meter === "vcpu")!.quantity, 2);
});

// ---------------------------------------------------------------- pods and storage (8 Nov 2026)

const { append } = await import("../src/ledger.ts");
const { setStorageMeasurer } = await import("../src/storage-measure.ts");

// The bytes split 3:1 received to sent, as a pod line has carried since 3 Dec 2026.
const podLine = (kind: string, pod: string, secs: number, netBytes: number, usd: number) => ({
  t: new Date().toISOString(), kind: "adjustment" as const, usd: -usd, cost: 0,
  meter: { steps: 0, computeSecs: secs, ...(netBytes ? { netBytes, netInBytes: netBytes * 0.75, netOutBytes: netBytes * 0.25 } : {}) },
  note: `${kind} ${pod} ${secs}s ${(netBytes / 1048576).toFixed(1)}MB since 2026-11-08T00:00:00Z`, key: `pod:${kind}:${pod}:x`, reason: "pod" as const,
});

test("search, browser and warm builds are their own meters: hours, sessions, network GB and the credits the ledger charged", async () => {
  await append("pods", podLine("search", "s-1", 3600, 0, 0.011));
  await append("pods", podLine("search", "s-2", 1800, 1e9, 0.006));
  await append("pods", podLine("browser", "b-1", 7200, 0, 0.05));
  await append("pods", podLine("browse", "b-step", 1800, 0.5e9, 0.03));
  await append("pods", podLine("warm", "w-1", 90, 1e9, 0.002));
  const u = await accountUsage("pods");
  const m = Object.fromEntries(u.compute.meters.map((x) => [x.meter, x]));
  assert.deepEqual(u.compute.meters.map((x) => x.meter), ["vcpu", "ram", "disk", "storage", "network", "network_in", "network_out", "search", "browser", "warm"], "every meter has its line, in this order");
  assert.deepEqual([m.search!.quantity, m.search!.sessions, m.search!.networkGb, m.search!.credits], [1.5, 2, 0.931, 1.7], "networkGb keeps its GiB for older readers");
  assert.deepEqual([m.browser!.quantity, m.browser!.sessions, m.browser!.networkGb, m.browser!.credits], [2.5, 2, 0.466, 8], "the pool pod and the per-step browse pod are both the browser");
  assert.deepEqual([m.warm!.quantity, m.warm!.sessions, m.warm!.networkGb, m.warm!.credits], [0.025, 1, 0.931, 0.2]);
  assert.deepEqual([m.search!.networkInGb, m.search!.networkOutGb], [0.75, 0.25], "each way apart, a GB 10^9 bytes");
  assert.match(m.warm!.note!, /organization pays/);
});

test("pod traffic: a session the plan covered ($0) still counts; a line from before the split is its own figure", async () => {
  await append("pods2", { ...podLine("search", "s-c", 600, 1e9, 0), usd: 0 });
  await append("pods2", { t: new Date().toISOString(), kind: "adjustment" as const, usd: -0.01, cost: 0, meter: { steps: 0, computeSecs: 60, netBytes: 2e9 }, note: "search s-old 60s 1907.3MB since 2026-11-08T00:00:00Z", key: "pod:search:s-old:x", reason: "pod" as const });
  const m = (await accountUsage("pods2")).compute.meters.find((x) => x.meter === "search")!;
  assert.equal(m.sessions, 2, "the covered session ran");
  assert.deepEqual([m.networkInGb, m.networkOutGb, m.networkUnsplitGb], [0.75, 0.25, 2], "the covered line each way; the old line's total apart");
});

test("pod traffic: an empty period names no direction; a session that measured zero each way does", async () => {
  const empty = (await accountUsage("pods4")).compute.meters.find((x) => x.meter === "search")!;
  assert.equal(empty.networkInGb, undefined, "nothing measured");
  await append("pods5", { t: new Date().toISOString(), kind: "adjustment" as const, usd: -0.01, cost: 0, meter: { steps: 0, computeSecs: 60, netInBytes: 0, netOutBytes: 0 }, note: "search s-z 60s", key: "pod:search:s-z:x", reason: "pod" as const });
  const zero = (await accountUsage("pods5")).compute.meters.find((x) => x.meter === "search")!;
  assert.deepEqual([zero.networkInGb, zero.networkOutGb], [0, 0], "measured, and nothing moved");
});

test("pod traffic: a period of pre-split sessions alone names no direction", async () => {
  await append("pods3", { t: new Date().toISOString(), kind: "adjustment" as const, usd: -0.01, cost: 0, meter: { steps: 0, computeSecs: 60, netBytes: 100_000 }, note: "warm w-old 60s 0.1MB", key: "pod:warm:w-old:x", reason: "pod" as const });
  const m = (await accountUsage("pods3")).compute.meters.find((x) => x.meter === "warm")!;
  assert.equal(m.networkInGb, undefined, "not 0: never measured");
  assert.equal(m.networkOutGb, undefined);
  assert.ok(m.networkUnsplitGb !== undefined, "the total is said, however small");
});

test("a caller scoped to some workspaces sees no pod hours or credits of the account's", async () => {
  const u = await accountUsage("pods", { workspaces: ["nothing"] });
  for (const k of ["search", "browser", "warm"]) {
    const l = u.compute.meters.find((x) => x.meter === k)!;
    assert.deepEqual([l.quantity, l.credits, l.sessions], [null, 0, 0]);
  }
});

test("storage: one measure (the seam FOL-126 replaces), shown with where it came from and the plan's allowance; credits are the daily lines over the period", async () => {
  fs.mkdirSync(path.join(root, "stor/workspaces/desk"), { recursive: true });
  fs.writeFileSync(path.join(root, "stor/workspaces/desk/AGENTS.md"), "---\nname: desk\n---\n");
  const first = (await accountUsage("stor")).compute.meters.find((x) => x.meter === "storage")!;
  assert.equal(first.basis, "filesystem");
  assert.ok([undefined, 2].includes(first.includedGb), "no allowance on an install without plans; Free's 2 GB on the hosted one");
  const prev = setStorageMeasurer((_t, fs0) => ({ bytes: 3 * 2 ** 30 + fs0 * 0, basis: "revisions" }));
  try {
    await append("stor", { t: new Date().toISOString(), kind: "adjustment", usd: -0.02, cost: 0, note: "storage 3.00GB, 1.00GB over 2GB included 2026-11-08", key: "accrual:storage:2026-11-08", reason: "fee" });
    const u = await accountUsage("stor");
    const s = u.compute.meters.find((x) => x.meter === "storage")!;
    assert.deepEqual([s.quantity, s.basis, s.credits], [3, "revisions", 2]);
    assert.equal(u.totals.storageBytes, 3 * 2 ** 30, "the totals and the meter say one number");
    const scoped = await accountUsage("stor", { workspaces: ["desk"] });
    assert.notEqual(scoped.compute.meters.find((x) => x.meter === "storage")!.basis, "revisions", "the measure is the account's; a scoped caller sees their own bytes");
  } finally {
    setStorageMeasurer(prev);
  }
});

test("code_run's calls are compute: a code meter of the seconds charged and their credits, never a model row (FOL-303)", async () => {
  const cj = await import("../src/code-jobs.ts");
  cj.resetCodeJobsForTests();
  fs.mkdirSync(path.join(root, "coder/workspaces/w/runs"), { recursive: true });
  const held = await reserveCall({ tenant: "coder", kind: "coding", job: "gateway:k1", provider: "foldrun", model: "tool:code_run", estimateUsd: 0.5, priceVersion: 1, margin: 1 }, 0);
  assert.ok(held.ok);
  await closeCall(held.id, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.02 });
  const job = await cj.queueCodeJob({ id: "cj_use", tenant: "coder", keyId: "k1", customer: null, invocation: null, input: { command: "x" }, options: { size: "small", timeout_s: 60 }, size: { name: "small", vcpu: 1, memGiB: 1, diskGiB: 2 }, rates: { usdPerCoreSec: 0.06 / 3600, usdPerGibSec: 0.02 / 3600, version: 1 }, holdId: held.id });
  const f = { room: async () => ({ ok: true as const }), ensurePod: async () => ({ pod: "p", ip: "10.0.0.1" }), deletePod: async () => {}, settle: async () => {}, touch: async () => {},
    call: async (o: { onStart?: () => void }) => { o.onStart?.(); return { lines: ['{"t":"start"}', '{"t":"exit","code":0,"secs":7}', ""], startAt: 0, endAt: 7000 }; } };
  await cj.drainCodeJobs(f as never);
  for (let i = 0; i < 40 && (await cj.getCodeJob(job.id))?.state !== "done"; i++) await new Promise((r) => setTimeout(r, 25));
  const u = await accountUsage("coder");
  assert.equal(u.tokens.byModel.some((r) => r.model === "tool:code_run"), false, "not a model row");
  const code = u.compute.meters.find((m) => m.meter === "code")!;
  assert.equal(code.quantity, 7);
  assert.equal(code.unit, "second");
  assert.ok(code.credits > 0);
  assert.match(code.note!, /1 call,/);
});

test("FOL-661: a step on model: [a, b] puts each attempt's tokens on the model that attempt ran on", async () => {
  fs.mkdirSync(path.join(root, "beta/workspaces/desk/runs"), { recursive: true });
  writeRun("beta", "desk", run("run-two", {
    supply: "own", credential: "provider: anthropic (your key)", model: "claude-big", models: ["claude-small", "claude-big"], attempts: 2,
    tokens: { input: 110, output: 22 },
    tries: [
      { n: 1, status: "failed", costUsd: 0.1, tokens: { input: 100, output: 20 }, computeSecs: 1, startedAt: TODAY, finishedAt: TODAY },
      { n: 2, status: "completed", costUsd: 0.4, tokens: { input: 10, output: 2 }, computeSecs: 1, startedAt: TODAY, finishedAt: TODAY },
    ],
  }) as never);
  const u = await accountUsage("beta");
  const small = u.tokens.byModel.find((r) => r.model === "claude-small")!;
  const big = u.tokens.byModel.find((r) => r.model === "claude-big")!;
  assert.deepEqual([small.calls, small.inputTokens, small.outputTokens], [1, 100, 20]);
  assert.deepEqual([big.calls, big.inputTokens, big.outputTokens], [1, 10, 2]);
});

test("FOL-661: each attempt's own supply decides where its tokens show; one through foldrun's door is not counted again", async () => {
  fs.mkdirSync(path.join(root, "gamma/workspaces/desk/runs"), { recursive: true });
  writeRun("gamma", "desk", run("run-mixed", {
    supply: "foldrun", meteredAtDoor: true, credential: "provider: anthropic (your key)", model: "claude-big", models: ["claude-small", "claude-big"], attempts: 2,
    tokens: { input: 110, output: 22 },
    tries: [
      { n: 1, status: "failed", supply: "own", costUsd: 0.1, tokens: { input: 100, output: 20 }, computeSecs: 1, startedAt: TODAY, finishedAt: TODAY },
      { n: 2, status: "completed", supply: "foldrun", meteredAtDoor: true, costUsd: 0.4, tokens: { input: 10, output: 2 }, computeSecs: 1, startedAt: TODAY, finishedAt: TODAY },
    ],
  }) as never);
  const u = await accountUsage("gamma");
  const small = u.tokens.byModel.find((r) => r.model === "claude-small")!;
  assert.deepEqual([small.supply, small.inputTokens], ["own", 100], "the own-key attempt is listed though the step ended on foldrun's door");
  assert.equal(u.tokens.byModel.find((r) => r.model === "claude-big" && r.supply === "own"), undefined, "the door's attempt is not counted as own-key");
});

test("retry usage follows each modeled attempt when attempt one never picked a model", async () => {
  const tenant = "retry-no-first-model";
  fs.mkdirSync(path.join(root, tenant, "workspaces/desk/runs"), { recursive: true });
  const timing = { computeSecs: 1, startedAt: TODAY, finishedAt: TODAY };
  writeRun(tenant, "desk", run("run-retry", {
    supply: "foldrun", meteredAtDoor: true, model: "claude-big", retryModels: ["claude-small", "claude-big"], attempts: 3,
    tokens: { input: 110, output: 22 },
    tries: [
      { ...timing, n: 1, status: "failed", costUsd: 0 },
      { ...timing, n: 2, status: "failed", model: "claude-small", provider: "anthropic", supply: "own", costUsd: 0.1, tokens: { input: 100, output: 20 } },
      { ...timing, n: 3, status: "completed", model: "claude-big", supply: "foldrun", meteredAtDoor: true, costUsd: 0.4, tokens: { input: 10, output: 2 } },
    ],
  }) as never);
  const usage = await accountUsage(tenant);
  assert.deepEqual(usage.tokens.byModel.map(r => [r.model, r.provider, r.supply, r.inputTokens, r.outputTokens]),
    [["claude-small", "anthropic", "own", 100, 20]]);
});

test("a project's, a flow's and an agent's models figure holds what the gateway charged their runs' calls", async () => {
  fs.mkdirSync(path.join(root, "calls/workspaces/desk/runs"), { recursive: true });
  const step = { supply: "foldrun", model: "claude-fold", costUsd: 0.3, computeSecs: 0 };
  const two = run("run-two", step);
  two.steps.push({ ...two.steps[0]!, agent: "editor", costUsd: 0.1 });
  // On the organization's own key: its provider's to bill, so no share of this.
  two.steps.push({ ...two.steps[0]!, agent: "own-key", supply: "own", costUsd: 9 });
  writeRun("calls", "desk", two as never);
  const t = new Date().toISOString();
  // The run itself was charged nothing (compute waived), so its line names no agent.
  const own = { t, kind: "run", usd: 0, workspace: "desk", flow: "daily", runId: "run-two", agents: {} };
  fs.writeFileSync(path.join(root, "calls/ledger.jsonl"), JSON.stringify(own) + "\n" + JSON.stringify({
    t, kind: "adjustment", reason: "usage", usd: 0, runId: "run-two", key: "model:a",
    split: { modelUsd: 0, computeUsd: 0, networkUsd: 0, covered: { modelUsd: 0.4, computeUsd: 0, networkUsd: 0 } },
  }) + "\n" + JSON.stringify({
    // code_run's line is compute, not a model's.
    t, kind: "adjustment", reason: "usage", usd: -0.04, runId: "run-two", key: "model:b", split: { modelUsd: 0, computeUsd: 0.04, networkUsd: 0 },
  }) + "\n");
  const u = await accountUsage("calls");
  const desk = u.workspaces[0]!;
  assert.deepEqual([u.totals.modelUsd, desk.modelUsd, desk.platformUsd, desk.listUsd, desk.byFlow.daily!.modelUsd], [0.4, 0.4, 0.04, 0.44, 0.4]);
  assert.deepEqual([desk.byAgent.writer!.modelUsd, desk.byAgent.editor!.modelUsd], [0.3, 0.1]);
  assert.equal(desk.byAgent["own-key"]!.modelUsd, 0);
  const h = await spendHistory("calls", 7);
  assert.deepEqual(h.byFlow.map((f) => [f.name, f.totalUsd, f.runs]), [["desk/daily", 0.44, 1]]);
  assert.deepEqual([h.modelUsd, h.platformUsd], [0.4, 0.04]);
  assert.deepEqual(h.byAgent.filter((a) => a.totalUsd > 0).map((a) => [a.name, a.totalUsd]), [["desk/writer", 0.33], ["desk/editor", 0.11]]);
  // Waived: charged nothing, and still measured, as the compute beside it is.
  fs.writeFileSync(path.join(root, "calls/ledger.jsonl"), JSON.stringify({
    t, kind: "adjustment", reason: "usage", usd: 0, cost: 0.5, waived: ["models"], runId: "run-two", key: "model:c", split: { modelUsd: 0, computeUsd: 0, networkUsd: 0 },
  }) + "\n");
  assert.ok((await accountUsage("calls")).totals.modelUsd >= 0.5);
  assert.ok(!("callsUsd" in u.totals), "an inside figure, not part of the answer");
});

test("a call given back with its failed try is not shown as billed (FOL-662)", async () => {
  const usage = await import("../src/model-usage.ts");
  const { appendLedgerFile } = await import("../src/ledger.ts");
  const { usageBreakdowns } = await import("../src/usage-breakdown.ts");
  const read = async () => {
    const b = await usageBreakdowns("acme", {});
    return [b.tokens.totals.billedCredits, b.billed!.totalCredits];
  };
  const before = await read();
  const hold = await usage.reserveCall({ tenant: "acme", kind: "run", runId: "gone-662", meter: "m", step: 0, provider: "openai", model: "gpt-x", estimateUsd: 1, margin: 1.2, priceVersion: 1 }, 0);
  assert.ok(hold.ok);
  await usage.closeCall(hold.id, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 1 });
  await usage.markSettled([hold.id], "model:k662");
  const t = new Date().toISOString(), base = { kind: "adjustment", reason: "usage", t, runId: "gone-662" };
  appendLedgerFile("acme", [{ ...base, key: "model:k662", usd: -1.2, cost: 1, payer: "p662", split: { modelUsd: 1.2, computeUsd: 0, networkUsd: 0 } } as never]);
  assert.ok((await read())[1] > before[1]);
  appendLedgerFile("acme", [{ ...base, key: "try:k662:0", usd: 1.2, cost: 0, split: { modelUsd: 0, computeUsd: 0, networkUsd: 0, returned: { key: "model:k662", wallet: 1.2, plan: 0, premium: 0, awaiting: 0 } } } as never]);
  const after = await read();
  const { membersUsage } = await import("../src/usage-members.ts");
  const none = (await membersUsage("acme")).members.find((m) => m.member === "p662")!;
  assert.deepEqual([none.usd, none.walletUsd, none.coveredUsd], [0, 0, 0]);
  assert.ok(Math.abs(after[0] - before[0]) < 1e-6 && Math.abs(after[1] - before[1]) < 1e-6, JSON.stringify([before, after]));
});
