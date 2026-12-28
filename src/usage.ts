// The account's consumption, as a report: what ran, what it used, what it
// cost, and where the bytes live — rolled up from the run records and the
// file stores that already hold every fact, never from a second counter
// that could drift from them.
//
// Two honesties the numbers carry:
//
//   · CPU and RAM are *reservations*, not measurements. A step's pod is
//     scheduled with a CPU and memory limit, and what the platform pays for
//     is that reservation for the sandbox's lifetime — the same quantity
//     Fargate or Cloud Run bills. Actual peak RSS is not recorded, and
//     inventing it would be worse than saying "reserved".
//
//   · Token counts exist only on steps recorded since they were persisted;
//     older steps still carry their dollar cost. The report sums what is
//     there and never extrapolates.

import fs from "node:fs";
import path from "node:path";
import { listWorkspaces, listRuns, readRun, workspaceDir, billedTokenCost, type RunRecord, type TokenUsage } from "../../foldrun-core/src/store.ts";
import { STORAGE_DIR, accountDir } from "../../foldrun-core/src/store.ts";
import { readLedger, micro, isRunStepLine, isRunModelLine, spentUsd, splitMicro, renewalPaid, renewalPremiums, usagePremium, usageLegs, usageAgents } from "./ledger.ts";
import { isClaude } from "./wallet-only.ts";
import { billing } from "./billing.ts";
import { scopeAllows, type Scope } from "./scope.ts";
import { settingText } from "./settings.ts";
import { historicalMoveUsage } from "./project-move-usage.ts";
import { usageBreakdowns, type UsageBreakdowns } from "./usage-breakdown.ts";
import { measureStorage, type StorageBasis } from "./storage-measure.ts";
import { runOutputBytes } from "../../foldrun-core/src/run-outputs.ts";

export interface UsageBucket {
  runs: number;
  steps: number;
  tokenCostUsd: number;
  /** All input, cache reads and writes included. */
  inputTokens: number;
  outputTokens: number;
  /** The part of inputTokens the prompt cache served (a tenth of the price) and stored. */
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The input of the steps that report the cache split (18 Oct 2026 on).
   *  The hit rate is reads over this, so older steps, which cannot say, do
   *  not dilute it. */
  measuredInputTokens: number;
  /** cacheReadTokens ÷ measuredInputTokens, 0–1; null when nothing measured. */
  cacheHitRate: number | null;
  computeSecs: number;
  /** Reserved CPU-seconds and GiB-seconds: computeSecs × the pod limits in
   *  force now. Reported as reservation, which is the billable quantity. */
  cpuSecs: number;
  gibSecs: number;
  /** GiB of disk allowed × seconds (27 Oct 2026), the third hold. */
  diskGibSecs: number;
  /** What this usage lists at, at the install's rates: tokens with the
   *  margin plus the compute hold. What a customer would pay for the same
   *  again — the ledger says what they did pay. Calls through the gateway are
   *  at the price each was charged: who pays sets it (a subscription's
   *  credits buy Claude for less), so no list rate would be the same again. */
  listUsd: number;
  /** The same, in the two halves a customer asks about. On their own model
   *  key the first is zero and the second is the whole bill. */
  modelUsd: number;
  platformUsd: number;
}

export interface WorkspaceUsage extends UsageBucket {
  workspace: string;
  byFlow: Record<string, UsageBucket>;
  byAgent: Record<string, UsageBucket>;
  storage: { sourceBytes: number; filesBytes: number; runsBytes: number };
}

export interface AccountUsage extends UsageBreakdowns {
  tenant: string;
  generatedAt: string;
  podLimits: { cpus: number; memoryGiB: number };
  totals: UsageBucket & { storageBytes: number };
  workspaces: WorkspaceUsage[];
  /** The account's balance and what it was charged — named field by field,
   *  so nothing else a billing implementation returns reaches the caller.
   *  Null for a caller limited to some workspaces: the wallet and the
   *  account-wide charge are not theirs to read (30 Oct 2026). */
  ledger: { balanceUsd: number; chargedUsd: number } | null;
  /** Charges this account does not pay. The meters still count; these are
   *  the legs the bill leaves out, so a page can show the usage and say
   *  plainly that it is not billed. Null for a caller limited to some
   *  workspaces, as the ledger is. */
  waived: ("models" | "compute" | "network")[] | null;
}

/** A bucket being filled: `callsUsd` is what the gateway charged its runs'
 *  model and tool calls, which a step's own cost leaves out (billedTokenCost). */
type Tally = UsageBucket & { callsUsd: number; codeUsd: number };
/** The gateway's charge of a run: its model and tool calls, and its code_run
 *  calls, which are compute. */
type Calls = { models: number; code: number };
const NO_CALLS: Calls = { models: 0, code: 0 };

const bucket = (): Tally => ({
  callsUsd: 0, codeUsd: 0,
  runs: 0, steps: 0, tokenCostUsd: 0, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, measuredInputTokens: 0, cacheHitRate: null,
  computeSecs: 0, cpuSecs: 0, gibSecs: 0, diskGibSecs: 0, listUsd: 0, modelUsd: 0, platformUsd: 0,
});

function podLimits(): { cpus: number; memoryGiB: number } {
  const cpus = Number(settingText("FOLDRUN_RUNNER_CPUS"));
  const memRaw = settingText("FOLDRUN_RUNNER_MEMORY") ?? "2Gi";
  const m = memRaw.match(/^(\d+(?:\.\d+)?)\s*(Gi?|Mi?|g|m)?/i);
  const n = m ? Number(m[1]) : 2;
  const unit = (m?.[2] ?? "Gi").toLowerCase();
  return {
    cpus: Number.isFinite(cpus) && cpus > 0 ? cpus : 2,
    memoryGiB: unit.startsWith("m") ? n / 1024 : n,
  };
}

// The reservation a step's seconds are priced at. A step records what it
// actually held (`reserved`), because a size is a price: bigger job, more
// GiB-seconds, higher bill — which is what keeps authors honest about asking
// for `heavy`. Steps from before sizes existed have no record, so they fall
// back to the install's flat limit.
function stepLimits(
  s: RunRecord["steps"][number],
  fallback: { cpus: number; memoryGiB: number },
): { cpus: number; memoryGiB: number; diskGiB: number } {
  return s.reserved ? { cpus: s.reserved.cpus, memoryGiB: s.reserved.memGiB, diskGiB: s.reserved.diskGiB ?? 0 } : { ...fallback, diskGiB: 0 };
}

function addTokens(b: UsageBucket, t: TokenUsage | null | undefined) {
  if (!t) return;
  b.inputTokens += t.input;
  b.outputTokens += t.output;
  if (t.cacheRead === undefined) return;
  b.cacheReadTokens += t.cacheRead;
  b.cacheWriteTokens += t.cacheWrite ?? 0;
  b.measuredInputTokens += t.input;
}
function addRun(b: Tally, run: RunRecord, fallback: { cpus: number; memoryGiB: number }, calls: Calls = NO_CALLS) {
  b.runs += 1;
  b.callsUsd += calls.models;
  b.codeUsd += calls.code;
  for (const s of run.steps) {
    if (s.status !== "completed" && s.status !== "failed") continue;
    if (s.carriedFrom || s.reusedFrom) continue; // ran — and was counted — in another run (or a kept answer stood in, FOL-668)
    b.steps += 1;
    // Only tokens the platform bills: a step on the account's own key was
    // paid at its provider, and the page says "zero" for it (runMeter).
    b.tokenCostUsd += billedTokenCost(s);
    addTokens(b, s.tokens);
    const secs = s.computeSecs ?? 0;
    const lim = stepLimits(s, fallback);
    b.computeSecs += secs;
    b.cpuSecs += secs * lim.cpus;
    b.gibSecs += secs * lim.memoryGiB;
    b.diskGibSecs += secs * lim.diskGiB;
  }
}

/** Bytes under a directory. Skips what it cannot stat rather than failing
 *  the report over one unreadable file. */
function du(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      try {
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) total += fs.statSync(full).size;
      } catch { /* unreadable entry — skip */ }
    }
  };
  walk(dir);
  return total;
}

/** What a step's calls through the gateway cost: never those on the
 *  organization's own key, or on the operator's, which the run's charge holds. */
function gatewayCost(s: RunRecord["steps"][number], eligibleOnly: boolean): number {
  const cost = (call: { supply?: string; meteredAtDoor?: boolean; costUsd?: number | null; model?: string }, provider?: string) => {
    if (call.supply !== "foldrun" && !call.meteredAtDoor) return 0;
    if (eligibleOnly && isClaude(provider ?? s.supplyProvider ?? "", call.model ?? s.model)) return 0;
    return call.costUsd ?? 0;
  };
  const tries = s.tries ?? [];
  return tries.some(t => t.supply) ? tries.reduce((n, t) => n + cost(t, t.provider), 0) : cost(s);
}

/** What a run's model calls were charged, per agent: by what each agent's
 *  calls through the gateway cost (a proportion: the total is exact, a tool
 *  one agent alone called is shared too), else as the run's own charge was. Empty when nothing
 *  says, so the amount is left out of the agents rather than guessed. */
function callShares(usd: number, run: RunRecord | null, charged: Record<string, number> = {}, premium = 0): Record<string, number> {
  const costs: Record<string, number> = {};
  const eligible: Record<string, number> = {};
  for (const s of run?.steps ?? []) {
    if ((s.status !== "completed" && s.status !== "failed") || s.carriedFrom || s.reusedFrom) continue;
    costs[s.agent] = (costs[s.agent] ?? 0) + Math.max(0, gatewayCost(s, false));
    if (premium) eligible[s.agent] = (eligible[s.agent] ?? 0) + Math.max(0, gatewayCost(s, true));
  }
  const sum = (w: Record<string, number>) => Object.values(w).reduce((n, v) => n + v, 0);
  const weights = sum(costs) > 0 ? costs : charged;
  if (!(usd > 0) || !(sum(weights) > 0)) return {};
  const names = Object.keys(weights);
  const parts = splitMicro(micro(usd - premium), Object.values(weights));
  // Only fall back to the recorded split when gateway costs are unavailable.
  const extra = splitMicro(premium, weights === costs ? Object.values(eligible) : Object.values(weights));
  return Object.fromEntries(names.map((agent, i) => [agent, micro(parts[i]! + (extra[i] ?? 0))]));
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

function rounded({ callsUsd, codeUsd, ...b }: Tally): UsageBucket {
  return {
    ...b,
    tokenCostUsd: r6(b.tokenCostUsd),
    cacheHitRate: b.measuredInputTokens > 0 ? Math.round((b.cacheReadTokens / b.measuredInputTokens) * 1000) / 1000 : null,
    computeSecs: r2(b.computeSecs),
    cpuSecs: r2(b.cpuSecs),
    gibSecs: r2(b.gibSecs),
    diskGibSecs: r2(b.diskGibSecs),
    ...(() => {
      const p = billing().listPrice(b);
      const modelUsd = micro(p.modelUsd + callsUsd);
      const platformUsd = micro(p.computeUsd + codeUsd);
      return { listUsd: micro(modelUsd + platformUsd), modelUsd, platformUsd };
    })(),
  };
}

/**
 * What the file store holds, from its index — not from disk. The bytes live
 * wherever the driver put them (R2 on the hosted platform), so a du of the
 * local directory sees only the index and reports a store full of CSVs as
 * one kilobyte. The index records every file's true size and is the same
 * record the Files page lists; a du of the local blobs/ is the fallback for
 * the fs driver's pre-index files.
 */
function fileStoreBytes(tenant: string, workspace: string): number {
  const root = path.join(accountDir(tenant), STORAGE_DIR, workspace);
  const index = path.join(root, "index.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(index, "utf8")) as { files?: { size?: number }[] };
    const list = Array.isArray(parsed) ? parsed : (parsed.files ?? []);
    return list.reduce((sum, f) => sum + (typeof f.size === "number" ? f.size : 0), 0);
  } catch {
    return du(root);
  }
}

/** `workspaces` narrows the report to a scoped caller's workspaces — the
 *  totals are theirs, and the account's ledger and waivers are not shown
 *  (null): they are the whole account's money, which GET /v1/billing keeps
 *  from a scoped caller too (30 Oct 2026; they were returned before). */
export async function accountUsage(tenant: string, opts: { workspaces?: Scope; from?: string; to?: string } = {}): Promise<AccountUsage> {
  const limits = podLimits();
  const totals = bucket();
  let storageBytes = 0;
  const workspaces: WorkspaceUsage[] = [];
  const current = new Set<string>();
  // What each run's calls through the gateway were charged: lines of their own.
  const calls = new Map<string, Calls>();
  const modelPremiums = new Map<string, number>();
  const charged = new Map<string, Record<string, number>>();
  const runExtras = new Map<string, { amount: Calls; agents: Record<string, number> }[]>();
  const book = await readLedger(tenant);
  const returned = renewalPaid(book);
  const premiums = renewalPremiums(book, returned);
  for (const e of book) {
    if (e.kind === "run" && e.runId && e.agents) charged.set(e.runId, e.agents);
    if (!isRunModelLine(e)) {
      if (!e.runId || !e.split || !(e.kind === "run" || isRunStepLine(e))) continue;
      // The measured bucket already prices the work at normal rates.
      const renewal = premiums.get(e) ?? 0;
      const extra = usagePremium(e, renewal);
      if (!(extra > 0)) continue;
      const legs = usageLegs(e.split, returned.get(e) ?? 0, renewal);
      const covered = e.split.covered;
      const direct = covered ? splitMicro(micro(extra - renewal), [covered.computeUsd, covered.networkUsd, covered.modelUsd]) : [];
      const models = micro(legs.modelUsd - e.split.modelUsd - (covered?.modelUsd ?? 0) + (direct[2] ?? 0));
      // listPrice measures compute only, so leave both network amounts out.
      const code = micro(legs.computeUsd - e.split.computeUsd - (covered?.computeUsd ?? 0) + (direct[0] ?? 0));
      const parts = runExtras.get(e.runId) ?? [];
      parts.push({ amount: { models, code }, agents: e.agents ?? {} });
      runExtras.set(e.runId, parts);
      continue;
    }
    // At the price they were charged; one the operator waived, at what it lists at,
    // as the compute beside it is (the page says it is measured, not billed).
    const usd = e.waived?.length ? (billing().modelChargeOf?.(e.cost ?? 0) ?? e.cost ?? 0) : spentUsd(e) + (premiums.get(e) ?? 0);
    const code = (e.split?.computeUsd ?? 0) + (e.split?.covered?.computeUsd ?? 0) > 0 || e.waived?.includes("compute") ? usd : 0; // a line is all code_run or none of it
    if (!code && !e.waived?.length) modelPremiums.set(e.runId!, (modelPremiums.get(e.runId!) ?? 0) + usagePremium(e, premiums.get(e) ?? 0));
    const was = calls.get(e.runId!) ?? NO_CALLS;
    calls.set(e.runId!, { models: was.models + usd - code, code: was.code + code });
  }

  const measured = (id: string) => (runExtras.get(id) ?? []).reduce(
    (sum, { amount }) => ({ models: sum.models + amount.models, code: sum.code + amount.code }),
    calls.get(id) ?? NO_CALLS,
  );
  for (const ws of listWorkspaces(tenant)) {
    if (!scopeAllows(opts.workspaces ?? null, ws.name)) continue;
    const wsBucket = bucket();
    const byFlow: Record<string, Tally> = {};
    const byAgent: Record<string, Tally> = {};

    for (const run of listRuns(tenant, ws.name)) {
      if (run.billingOrigin && run.billingOrigin !== tenant) continue;
      current.add(run.id);
      const ofRun = calls.get(run.id) ?? NO_CALLS;
      const all = measured(run.id);
      addRun(wsBucket, run, limits, all);
      addRun((byFlow[run.flow] ??= bucket()), run, limits, all);
      // Steps attribute to their agent; the run count on an agent bucket
      // means "runs this agent took part in".
      const seen = new Set<string>();
      for (const s of run.steps) {
        if (s.status !== "completed" && s.status !== "failed") continue;
        if (s.carriedFrom || s.reusedFrom) continue;
        const a = (byAgent[s.agent] ??= bucket());
        if (!seen.has(s.agent)) { a.runs += 1; seen.add(s.agent); }
        a.steps += 1;
        a.tokenCostUsd += billedTokenCost(s);
        addTokens(a, s.tokens);
        const secs = s.computeSecs ?? 0;
        const lim = stepLimits(s, limits);
        a.computeSecs += secs;
        a.cpuSecs += secs * lim.cpus;
        a.gibSecs += secs * lim.memoryGiB;
        a.diskGibSecs += secs * lim.diskGiB;
      }
      // A run or execution premium follows its recorded agents, independently
      // of which agent made the most gateway calls.
      for (const { amount, agents } of runExtras.get(run.id) ?? []) {
        for (const [agent, usd] of Object.entries(callShares(amount.models, null, agents))) (byAgent[agent] ??= bucket()).callsUsd += usd;
        for (const [agent, usd] of Object.entries(callShares(amount.code, null, agents))) (byAgent[agent] ??= bucket()).codeUsd += usd;
      }
      for (const [agent, usd] of Object.entries(callShares(ofRun.models, run, charged.get(run.id), modelPremiums.get(run.id)))) (byAgent[agent] ??= bucket()).callsUsd += usd;
      for (const [agent, usd] of Object.entries(callShares(ofRun.code, run, charged.get(run.id)))) (byAgent[agent] ??= bucket()).codeUsd += usd;
    }

    const dir = workspaceDir(tenant, ws.name);
    const storage = {
      // Source is everything but the run history; runs are their own line
      // because they grow forever and source does not.
      sourceBytes: du(dir) - du(path.join(dir, "runs")),
      filesBytes: fileStoreBytes(tenant, ws.name),
      // Plus what the runs published to the object store (run-outputs.ts): it is
      // no longer under runs/, and the customer's storage is no smaller for it.
      runsBytes: du(path.join(dir, "runs")) + runOutputBytes(tenant, ws.name),
    };
    storageBytes += storage.sourceBytes + storage.filesBytes + storage.runsBytes;

    totals.runs += wsBucket.runs;
    totals.steps += wsBucket.steps;
    totals.tokenCostUsd += wsBucket.tokenCostUsd;
    totals.callsUsd += wsBucket.callsUsd;
    totals.codeUsd += wsBucket.codeUsd;
    totals.inputTokens += wsBucket.inputTokens;
    totals.outputTokens += wsBucket.outputTokens;
    totals.cacheReadTokens += wsBucket.cacheReadTokens;
    totals.cacheWriteTokens += wsBucket.cacheWriteTokens;
    totals.measuredInputTokens += wsBucket.measuredInputTokens;
    totals.computeSecs += wsBucket.computeSecs;
    totals.cpuSecs += wsBucket.cpuSecs;
    totals.gibSecs += wsBucket.gibSecs;
    totals.diskGibSecs += wsBucket.diskGibSecs;

    workspaces.push({
      workspace: ws.name,
      ...rounded(wsBucket),
      byFlow: Object.fromEntries(Object.entries(byFlow).map(([k, v]) => [k, rounded(v)])),
      byAgent: Object.fromEntries(Object.entries(byAgent).map(([k, v]) => [k, rounded(v)])),
      storage,
    });
  }

  const accountWide = (opts.workspaces ?? null) === null;
  if (accountWide) {
    for (const run of await historicalMoveUsage(tenant)) {
      if (!current.has(run.id)) addRun(totals, run, limits, measured(run.id));
    }
  }
  // The storage meter has one measure (storage-measure.ts): the directory
  // walk above today, the account's live revisions after FOL-126. It applies
  // to the whole account only; a scoped caller sees the bytes of their own
  // workspaces, and the account's bill is not theirs to read.
  let storageBasis: StorageBasis = "filesystem";
  if (accountWide) {
    const m = await measureStorage(tenant, storageBytes);
    storageBytes = m.bytes;
    storageBasis = m.basis;
  }
  const ledger = accountWide ? await billing().ledgerTotals(tenant) : null;
  // The breakdowns (tokens by model, compute by meter, credits, the bill) are
  // for the period asked, default the month so far; the fields above keep
  // meaning "every run still retained".
  const breakdowns = await usageBreakdowns(tenant, { workspaces: opts.workspaces, from: opts.from, to: opts.to, storageBytes, storageBasis });
  return {
    ...breakdowns,
    tenant,
    generatedAt: new Date().toISOString(),
    podLimits: limits,
    totals: { ...rounded(totals), storageBytes },
    workspaces: workspaces.sort((a, b) => b.tokenCostUsd - a.tokenCostUsd),
    ledger: ledger ? { balanceUsd: await billing().balanceUsd(tenant), chargedUsd: ledger.chargedUsd } : null,
    waived: accountWide
      ? await (async () => {
          const w = await billing().waive(tenant);
          return w ? (["models", "compute", "network"] as const).filter((k) => w[k] && !(k === "compute" && w.plan)) : [];
        })()
      : null,
  };
}

// ---------------------------------------------------------------- history
//
// What accountUsage() answers above is "what is in the run records now".
// That is the right source for step counts and pod seconds, and the wrong
// one for money over time, for two reasons: run records are pruned at
// FOLDRUN_RETENTION_DAYS, so a desk's cost history disappears exactly when
// it becomes interesting, and a run record holds what a run consumed rather
// than what it was charged.
//
// The ledger holds neither problem. It is append-only, it survives pruning,
// and every line is the actual charge. Since charges carry `flow` and
// `agents`, "what does this desk cost me a week" is a read rather than a
// reconstruction — which is the question that decides whether a desk stays.

export interface SpendBucket {
  /** ISO date of the week's Monday, or of the day for a daily series. */
  period: string;
  usd: number;
  runs: number;
}

export interface SpendSeries {
  name: string;
  totalUsd: number;
  runs: number;
  periods: SpendBucket[];
  /** The most recent full period against the one before it, as a fraction:
   *  0.5 is half again as expensive. Null when there is nothing to compare,
   *  which is most of the first fortnight and should read as "not yet". */
  change: number | null;
}

export interface SpendHistory {
  from: string;
  to: string;
  bucket: "day" | "week";
  periods: string[];
  byFlow: SpendSeries[];
  byAgent: SpendSeries[];
  byWorkspace: SpendSeries[];
  /** Charges too old to carry attribution, or that never had any. Shown as
   *  a line of its own rather than silently dropped: a breakdown that does
   *  not add up to the invoice is worse than one that admits a remainder. */
  unattributedUsd: number;
  totalUsd: number;
  /** The window's charge in its two halves, from the split each run's
   *  ledger line carries. Entries written before the split existed count
   *  as `unsplitUsd` rather than being guessed at — a breakdown that
   *  invents a number is worse than one that says it does not know. */
  modelUsd: number;
  platformUsd: number;
  unsplitUsd: number;
}

/** The Monday of an ISO date's week, in UTC. Weeks because a desk that runs
 *  on Tuesdays has no daily shape worth reading. */
function weekOf(iso: string): string {
  const d = new Date(iso);
  d.setUTCHours(0, 0, 0, 0);
  // getUTCDay: 0 is Sunday, so Sunday belongs to the week that began six
  // days earlier rather than starting a new one.
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const dayOf = (iso: string) => iso.slice(0, 10);

function seriesFrom(
  rows: Map<string, Map<string, { usd: number; runs: number }>>,
  periods: string[],
): SpendSeries[] {
  const out: SpendSeries[] = [];
  for (const [name, byPeriod] of rows) {
    const buckets = periods.map((period) => ({
      period,
      usd: Number((byPeriod.get(period)?.usd ?? 0).toFixed(6)),
      runs: byPeriod.get(period)?.runs ?? 0,
    }));
    const totalUsd = Number(buckets.reduce((n, b) => n + b.usd, 0).toFixed(6));
    // The last period is usually partial — comparing a Tuesday against a
    // whole week would report every desk as collapsing. Compare the last
    // two COMPLETE periods instead.
    const complete = buckets.slice(0, -1);
    const latest = complete.at(-1);
    const before = complete.at(-2);
    const change = latest && before && before.usd > 0 ? (latest.usd - before.usd) / before.usd : null;
    out.push({ name, totalUsd, runs: buckets.reduce((n, b) => n + b.runs, 0), periods: buckets, change });
  }
  return out.sort((a, b) => b.totalUsd - a.totalUsd);
}

/**
 * Charged spend by flow, by agent and by workspace over a window, read from
 * the ledger alone.
 *
 * `days` is how far back to look; anything over about eight weeks buckets by
 * week rather than by day, because a hundred daily columns is a table nobody
 * reads.
 *
 * `workspaces` narrows it to a scoped caller's: charges in other workspaces,
 * and charges that name none, are left out.
 */
export async function spendHistory(tenant: string, days = 56, opts: { workspaces?: Scope } = {}): Promise<SpendHistory> {
  const scope = opts.workspaces ?? null;
  const to = new Date();
  const from = new Date(to.getTime() - days * 86400_000);
  const bucket: "day" | "week" = days > 21 ? "week" : "day";
  const keyFor = bucket === "week" ? weekOf : dayOf;

  const byFlow = new Map<string, Map<string, { usd: number; runs: number }>>();
  const byAgent = new Map<string, Map<string, { usd: number; runs: number }>>();
  const byWorkspace = new Map<string, Map<string, { usd: number; runs: number }>>();
  const periods = new Set<string>();
  let unattributedUsd = 0;
  let totalUsd = 0;
  let modelUsd = 0;
  let platformUsd = 0;
  let unsplitUsd = 0;

  const add = (
    map: Map<string, Map<string, { usd: number; runs: number }>>,
    name: string,
    period: string,
    usd: number,
    runs: number,
  ) => {
    const byPeriod = map.get(name) ?? new Map();
    map.set(name, byPeriod);
    const cell = byPeriod.get(period) ?? { usd: 0, runs: 0 };
    cell.usd += usd;
    cell.runs += runs;
    byPeriod.set(period, cell);
  };

  const book = await readLedger(tenant);
  const returned = renewalPaid(book);
  const premiums = renewalPremiums(book, returned);
  const runLines = new Map(book.filter((e) => e.kind === "run" && e.runId).map((e) => [e.runId!, e]));
  const records = new Map<string, RunRecord | null>(); // each read once: a run may have many such lines
  const recordOf = (ws: string, id: string) => {
    if (!records.has(id)) records.set(id, readRun(tenant, ws, id));
    return records.get(id)!;
  };
  const withCalls = new Set(book.filter((e) => isRunModelLine(e) && spentUsd(e) > 0).map((e) => e.runId!));
  for (const e of book) {
    // A run's calls through the gateway are lines that name only the run: the
    // run's own line says whose they are. None yet: it is still running, and
    // they show when it ends.
    const calls = isRunModelLine(e) && spentUsd(e) > 0;
    const of = calls ? runLines.get(e.runId!) : e;
    if (!of) continue;
    // Charges only. A top-up is money in and belongs on the wallet page.
    // A run settled step by step (FOL-713 B3b-3) may have steps a boundary
    // booked on lines of their own (`run:<id>:exec:…`): their money is the
    // run's too, and its final line counts the run once, a zero included.
    const premium = premiums.get(e) ?? 0;
    const usd = spentUsd(e) + premium;
    const stepLine = isRunStepLine(e) && usd > 0;
    const potFinal = e.kind === "run" && e.runTotalUsd !== undefined;
    // A run charged nothing itself still counts as one when its calls were.
    const callsOnly = e.kind === "run" && !!e.runId && withCalls.has(e.runId);
    if (!calls && !stepLine && !potFinal && !callsOnly && (e.kind !== "run" || !(usd > 0))) continue;
    const runs = e.kind === "run" ? 1 : 0;
    if (scope !== null && (!of.workspace || !scope.includes(of.workspace))) continue;
    const at = new Date(e.t);
    if (at < from || at > to) continue;
    const period = keyFor(e.t);
    periods.add(period);
    totalUsd += usd;
    if (e.split) {
      const legs = usageLegs(e.split, returned.get(e) ?? 0, premium);
      modelUsd += legs.modelUsd;
      platformUsd += legs.computeUsd + legs.networkUsd;
    } else {
      unsplitUsd += usd;
    }
    if (of.workspace) add(byWorkspace, of.workspace, period, usd, runs);
    // Named by workspace as well: two desks each with a `daily` flow are two
    // flows, and merging them reported one row with a meaningless trend.
    const ws = of.workspace ?? "?";
    if (of.flow) add(byFlow, `${ws}/${of.flow}`, period, usd, runs);
    else unattributedUsd += usd;
    // Even a single agent on the compute line need not be the one using a premium model.
    const modelPremium = calls && !e.split?.computeUsd && !e.split?.covered?.computeUsd ? usagePremium(e, premium) : 0;
    const ask = calls && of.workspace && (modelPremium > 0 || Object.keys(of.agents ?? {}).length !== 1);
    const agents = calls ? callShares(usd, ask ? recordOf(of.workspace!, e.runId!) : null, of.agents, modelPremium) : usageAgents(e, premium);
    for (const [agent, share] of Object.entries(agents)) {
      add(byAgent, `${ws}/${agent}`, period, share, 0);
    }
  }

  const ordered = [...periods].sort();
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    bucket,
    periods: ordered,
    byFlow: seriesFrom(byFlow, ordered),
    byAgent: seriesFrom(byAgent, ordered),
    byWorkspace: seriesFrom(byWorkspace, ordered),
    unattributedUsd: Number(unattributedUsd.toFixed(6)),
    totalUsd: Number(totalUsd.toFixed(6)),
    modelUsd: Number(modelUsd.toFixed(6)),
    platformUsd: Number(platformUsd.toFixed(6)),
    unsplitUsd: Number(unsplitUsd.toFixed(6)),
  };
}
