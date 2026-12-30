// The Usage page's two questions (7 Nov 2026, FOL-125): what did I use and
// pay for in TOKENS, and what in COMPUTE — by provider and model, and by
// meter, with the quantity, the rate and the credits on every line.
//
// Two views of one number, kept apart on purpose:
//
//   · CONSUMPTION (tokens.byModel, compute.meters): what the period's runs
//     and model calls used, using settled charges where available. Read from the
//     run records and model_usage, which already hold every fact.
//   · BILLED (billed): what the ledger charged over the period, which is
//     the bill. A run admitted before a price change, or a waiver, makes the
//     two differ; the page says so rather than hiding it.
//
// A caller limited to some workspaces gets their own runs' usage, and none of
// the account's money: credits, the plan fee and the ledger total are null.
//
// Without billing (an install that bills nothing) the quantities are still
// reported; rates and credits are null/0.

import { creditsRate } from "../../foldrun-core/src/run-budget.ts";
import { historicalMoveUsage } from "./project-move-usage.ts";
import { listRuns, listWorkspaces, billedTokenCost, meteredSteps, sumAttempts, unchargedTry, readRun, type RunRecord } from "../../foldrun-core/src/store.ts";
import { readLedger, entryReason, micro, periodPaidUsd, spentUsd, renewalPaid, renewalPremiums, usagePremium, usageLegs, splitMicro, isRunStepLine, triesReturned } from "./ledger.ts";
import { billing, type AccountCredits, type MeterRates } from "./billing.ts";
import { isClaude } from "./wallet-only.ts";
import { callsByKeys, callsInDays, type ModelUsageRow } from "./model-usage.ts";
import { codeSecondsInDays } from "./code-jobs.ts";
import { scopeAllows, type Scope } from "./scope.ts";
import type { StorageBasis } from "./storage-measure.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
// A GB is 2^30 bytes here, as on the ledger's storage line and in priceRun's
// network leg — one unit on the page, the plan and the bill.
const GB = 1024 ** 3;
/** A GB of traffic is 10^9 bytes (owner LOCK, 30 Nov 2026), not a GiB. */
const TRAFFIC_GB = 1e9;
const MONTH_HOURS = 30 * 24;

export interface TokenRow {
  /** foldrun: the platform's keys (billed); operator: the operator's key on
   *  this account (billed); own: the account's own key (not billed). */
  supply: "foldrun" | "operator" | "own";
  provider: string;
  model: string;
  speed?: "fast";
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  billedCredits: number;
  /** foldrun's models: what the provider charged foldrun, before the margin. */
  providerCostUsd?: number;
  /** Calls charged at their estimate because no usage came back. */
  estimatedCalls?: number;
  billedNote?: string;
}

export interface MeterLine {
  /** `search`, `browser` and `warm` are the account's service pods and its
   *  runtime-build pods (FOL-125, 8 Nov 2026): each is charged like a step —
   *  the vCPU and GiB it held for its seconds, plus the bytes it moved — and
   *  its credits are what the ledger charged over the period. */
  meter: "vcpu" | "ram" | "disk" | "storage" | "network" | "network_in" | "network_out" | "search" | "browser" | "warm" | "code";
  quantity: number | null;
  unit: string;
  /** Credits per unit; null where nothing is priced here. */
  rateCreditsPerUnit: number | null;
  credits: number;
  /** Storage: GB the plan includes, and GB held beyond it. */
  includedGb?: number;
  overGb?: number;
  /** Storage: where the figure came from (storage-measure.ts). */
  basis?: StorageBasis;
  /** Pod meters: sessions in the period, and the GB they moved (charged
   *  inside the pod line, not on the network meter). */
  sessions?: number;
  networkGb?: number;
  /** networkGb by direction (3 Dec 2026): received and sent, each priced
   *  apart, in GB of 10^9 bytes (networkGb keeps its GiB for older readers).
   *  Absent when no session in the period measured a direction (none, or
   *  only sessions from before the split). */
  networkInGb?: number;
  networkOutGb?: number;
  /** GB (10^9 bytes) of lines from before the split, no direction known. */
  networkUnsplitGb?: number;
  /** Pod meters: who pays and why, in a line the page can show. */
  note?: string;
}

export interface SizeLine {
  size: "small" | "large" | "heavy" | "unrecorded";
  steps: number;
  hours: number;
  /** The reservation these steps held, averaged. */
  vcpu: number;
  memGiB: number;
  diskGiB: number;
  creditsPerHour: number | null;
}

export interface UsageBreakdowns {
  period: { from: string; to: string; basis: "consumption" };
  credits: (AccountCredits & { unit: "credit"; usdPerCredit: number }) | null;
  tokens: {
    totals: { calls: number; billedCredits: number; byokTokens: number };
    byModel: TokenRow[];
  };
  compute: {
    meters: MeterLine[];
    planFee: { usd: number; credits: number; label: string; includedCredits: number } | null;
    bySize: SizeLine[];
  };
  billed: { totalCredits: number; waived: ("models" | "compute" | "network")[] } | null;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The period, validated: `from`/`to` are UTC days, default the month so
 *  far. A plain Error is a 400 at the API. */
export function usagePeriod(from?: string, to?: string, now = new Date()): { from: string; to: string } {
  const today = now.toISOString().slice(0, 10);
  const f = from ?? `${today.slice(0, 7)}-01`;
  const t = to ?? today;
  if (!DAY.test(f) || !DAY.test(t) || Number.isNaN(Date.parse(f)) || Number.isNaN(Date.parse(t))) throw new Error("from and to are days, YYYY-MM-DD");
  if (f > t) throw new Error("from is after to");
  if ((Date.parse(t) - Date.parse(f)) / 86_400_000 > 366) throw new Error("a period is at most a year");
  return { from: f, to: t };
}

function providerOf(s: RunRecord["steps"][number]): string {
  if (s.supplyProvider) return s.supplyProvider;
  // A provider's name, never a URL's scheme (an unnamed block's credential line is its base_url).
  const m = /^provider:\s*([a-z0-9_.-]+)(?![a-z0-9_.-]|:)/i.exec(s.credential ?? "");
  return m ? m[1]!.toLowerCase() : "unknown";
}

function rateCredits(rates: MeterRates | null, perUnitUsd: number | undefined): number | null {
  if (!rates || perUnitUsd === undefined) return null;
  return r3(perUnitUsd / rates.creditUsd);
}

export async function usageBreakdowns(
  tenant: string,
  opts: { workspaces?: Scope; from?: string; to?: string; storageBytes: number; storageBasis?: StorageBasis },
): Promise<UsageBreakdowns> {
  const period = usagePeriod(opts.from, opts.to);
  const b = billing();
  const rates = b.meterRates?.() ?? null;
  // One rate with every other figure (FOL-669): the meter rates' (hosted:
  // the console's billing.credits_per_usd, else its credit), else the
  // console's rate alone; 0.01 only where neither exists.
  const perUsd = creditsRate();
  const creditUsd = rates?.creditUsd ?? (perUsd ? 1 / perUsd : 0.01);
  const accountWide = (opts.workspaces ?? null) === null;

  // ---- the runs of the period, in the caller's workspaces
  const runs: RunRecord[] = [];
  for (const ws of listWorkspaces(tenant)) {
    if (!scopeAllows(opts.workspaces ?? null, ws.name)) continue;
    for (const run of listRuns(tenant, ws.name)) {
      const day = (run.startedAt ?? "").slice(0, 10);
      if ((!run.billingOrigin || run.billingOrigin === tenant) && day >= period.from && day <= period.to) runs.push(run);
    }
  }
  if (accountWide) {
    const seen = new Set(runs.map(({ id }) => id));
    runs.push(...(await historicalMoveUsage(tenant, period)).filter(({ id }) => !seen.has(id)));
  }
  const runIds = new Set(runs.map((r) => r.id));

  // Allocate before filtering: a renewal or another call on the same
  // settlement can fall outside the requested days or workspace.
  const book = await readLedger(tenant);
  const returned = renewalPaid(book);
  const premiums = renewalPremiums(book, returned);
  const runLegs = new Map<string, ReturnType<typeof usageLegs>>();
  const executions = new Map<string, Map<string, ReturnType<typeof usageLegs>>>();
  const callExtras = new Map<string, number>();
  // What failed tries of ours gave back (FOL-662).
  const tries = triesReturned(book);
  const backById = new Map<string, number>();
  for (const e of book) {
    const premium = premiums.get(e) ?? 0;
    if (e.runId && e.split && (e.kind === "run" || isRunStepLine(e))) {
      const legs = usageLegs(e.split, returned.get(e) ?? 0, premium);
      if (e.kind === "run") runLegs.set(e.runId, legs);
      else {
        const booked = executions.get(e.runId) ?? new Map<string, typeof legs>();
        booked.set(e.key!.slice(`run:${e.runId}:exec:`.length), legs);
        executions.set(e.runId, booked);
      }
    } else if (e.key) {
      const extra = usagePremium(e, premium);
      if (extra > 0) callExtras.set(e.key, extra);
    }
  }

  // ---- tokens
  const rows = new Map<string, TokenRow>();
  const row = (supply: TokenRow["supply"], provider: string, model: string): TokenRow => {
    const k = `${supply}/${provider}/${model}`;
    let r = rows.get(k);
    if (!r) {
      r = { supply, provider, model, calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, billedCredits: 0 };
      if (supply === "foldrun") { r.providerCostUsd = 0; r.estimatedCalls = 0; }
      if (supply === "own") r.billedNote = "your own key; the provider bills you";
      rows.set(k, r);
    }
    return r;
  };

  // code_run's calls (FOL-303) are compute: their own meter below, never a "model" row.
  let codeCredits = 0;
  const calls = await callsInDays(tenant, period.from, period.to);
  const normalCharge = (c: ModelUsageRow) => typeof c.margin === "number" ? c.costUsd * c.margin
    : c.provider === "foldrun" && c.model === "tool:code_run" ? c.costUsd : b.modelChargeOf?.(c.costUsd) ?? c.costUsd;
  const keys = new Set(calls.flatMap(c => c.settledKey && callExtras.has(c.settledKey) ? [c.settledKey] : []));
  const groups = new Map<string, ModelUsageRow[]>();
  const returnedCalls = new Map<string, ModelUsageRow[]>();
  for (const c of await callsByKeys(tenant, [...new Set([...keys, ...calls.flatMap((c) => (c.settledKey && tries.has(c.settledKey) ? [c.settledKey] : []))])])) {
    const back = c.settledKey ? tries.get(c.settledKey) : undefined;
    if (back) {
      const of = returnedCalls.get(c.settledKey!) ?? [];
      of.push(c);
      returnedCalls.set(c.settledKey!, of);
    }
    if (!c.settledKey || !callExtras.has(c.settledKey) || c.covered || isClaude(c.provider, c.model)) continue;
    const group = groups.get(c.settledKey) ?? [];
    group.push(c);
    groups.set(c.settledKey, group);
  }
  const extraById = new Map<string, number>();
  for (const [key, group] of groups) {
    group.sort((a, b) => a.id.localeCompare(b.id));
    const shares = splitMicro(callExtras.get(key)!, group.map(normalCharge));
    group.forEach((c, i) => extraById.set(c.id, shares[i]!));
  }
  // Off the calls of the tries themselves: the run says which, whenever it
  // started. Their premium comes off as it was given back, the paid calls
  // keep the rest of it.
  const byRun = new Map<string, RunRecord | null>(runs.map((r) => [r.id, r]));
  const workspaceOf = new Map(book.flatMap((e) => (e.kind === "run" && e.runId && e.workspace ? [[e.runId, e.workspace] as const] : [])));
  for (const [key, of] of returnedCalls) {
    of.sort((a, b) => a.id.localeCompare(b.id));
    const mine = of.filter((c) => {
      if (!c.runId) return false;
      if (!byRun.has(c.runId)) byRun.set(c.runId, workspaceOf.has(c.runId) ? readRun(tenant, workspaceOf.get(c.runId)!, c.runId) : null);
      const run = byRun.get(c.runId);
      return run && unchargedTry(run, c);
    });
    const { usd, premium } = tries.get(key)!;
    if (!mine.length) {
      splitMicro(usd, of.map((c) => normalCharge(c) + (extraById.get(c.id) ?? 0))).forEach((n, i) => backById.set(of[i]!.id, n));
      continue;
    }
    splitMicro(micro(usd - premium), mine.map(normalCharge)).forEach((n, i) => backById.set(mine[i]!.id, n));
    const paid = (groups.get(key) ?? []).filter((c) => !mine.includes(c));
    for (const c of mine) extraById.delete(c.id);
    splitMicro(micro(Math.max(0, (callExtras.get(key) ?? 0) - premium)), paid.map(normalCharge)).forEach((n, i) => extraById.set(paid[i]!.id, n));
  }
  for (const c of calls) {
    // A scoped caller sees the calls of their own runs, never host jobs.
    if (!accountWide && !(c.runId && runIds.has(c.runId))) continue;
    // A call still running holds an estimate, most of which comes back: counted when it ends, so spend never falls (FOL-587).
    if (c.status === "open") continue;
    const charged = (normalCharge(c) + (extraById.get(c.id) ?? 0) - (backById.get(c.id) ?? 0)) / creditUsd;
    if (c.provider === "foldrun" && c.model === "tool:code_run") {
      codeCredits += charged;
      continue;
    }
    // The Usage page and CLI both display the model column verbatim.
    // Keep the per-call model ID intact and label only the report's group.
    const r = row("foldrun", c.provider, c.speed === "fast" ? `${c.model} (fast)` : c.model);
    if (c.speed === "fast") r.speed = "fast";
    r.calls += 1;
    r.inputTokens += c.tokens.input;
    r.cacheReadTokens += c.tokens.cacheRead;
    r.cacheWriteTokens += c.tokens.cacheWrite;
    r.outputTokens += c.tokens.output;
    r.providerCostUsd = micro((r.providerCostUsd ?? 0) + c.costUsd);
    if (c.status === "estimated") r.estimatedCalls = (r.estimatedCalls ?? 0) + 1;
    // A row keeps the margin it was held at (a tool's is 1); older rows, today's.
    r.billedCredits += charged;
  }

  let byokTokens = 0;
  const comp = { coreSecs: 0, gibSecs: 0, diskGibSecs: 0, netInBytes: 0, netOutBytes: 0 };
  const sizes = new Map<string, { steps: number; secs: number; core: number; gib: number; disk: number }>();
  const meterUsd = { vcpu: 0, ram: 0, disk: 0, network_in: 0, network_out: 0 };
  // Each booked execution owns its price. Only the remainder is on the
  // final line (or estimated while the run is still open).
  const continuations = new WeakSet<RunRecord["steps"][number]>();
  for (const run of runs) {
    const booked = executions.get(run.id);
    if (!booked) {
      priceSteps(run, meteredSteps(run), runLegs.get(run.id));
      continue;
    }
    const groups = new Map<string, RunRecord["steps"]>();
    const add = (id: string, step: RunRecord["steps"][number]) => {
      const group = groups.get(id) ?? [];
      group.push(step);
      groups.set(id, group);
    };
    for (const step of meteredSteps(run)) {
      const tries = step.tries ?? [];
      if (!tries.some(t => t.execution)) {
        const id = step.executionId ?? "";
        add(booked.has(id) ? id : "", step);
        continue;
      }
      // A loop can revisit the same step after a settlement boundary.
      const parts = new Map<string, typeof tries>();
      for (const t of tries) {
        const id = t.execution && booked.has(t.execution) ? t.execution : "";
        const rows = parts.get(id) ?? [];
        rows.push(t);
        parts.set(id, rows);
      }
      if (parts.size === 1) {
        add([...parts.keys()][0]!, step);
        continue;
      }
      const traffic = step.traffic ?? step.actual;
      const remainder = parts.has("") ? "" : [...parts.keys()].at(-1);
      for (const [id, rows] of parts) {
        const bytes = (key: "rxBytes" | "txBytes") => {
          const sum = (items: typeof tries) => items.reduce((n, t) => n + (t[key] ?? 0), 0);
          // Older attempts left their traffic on the step alone.
          return sum(rows) + (id === remainder ? Math.max(0, (traffic?.[key] ?? 0) - sum(tries)) : 0);
        };
        const slice = { ...step, ...sumAttempts(rows), tries: rows, traffic: { rxBytes: bytes("rxBytes"), txBytes: bytes("txBytes") } };
        if (id !== remainder) continuations.add(slice);
        add(id, slice);
      }
    }
    // Older move snapshots kept the meters but no execution IDs. With a
    // final line, all of those meters together own the full settlement.
    const final = runLegs.get(run.id);
    if (final && groups.size === 1 && groups.has("") && !run.steps.some(s => s.executionId || s.tries?.some(t => t.execution))) {
      const total = { ...final };
      for (const legs of booked.values()) {
        total.computeUsd += legs.computeUsd;
        total.networkUsd += legs.networkUsd;
        total.modelUsd += legs.modelUsd;
      }
      priceSteps(run, groups.get("")!, total);
      continue;
    }
    for (const [id, steps] of groups) priceSteps(run, steps, id ? booked.get(id) : runLegs.get(run.id));
  }
  function priceSteps(run: RunRecord, steps: RunRecord["steps"], legs?: ReturnType<typeof usageLegs>) {
    const before = { ...comp };
    let computeSecs = 0;
    const operators: { row: TokenRow; usd: number }[] = [];
    for (const s of steps) {
      // Bytes moved count whatever the status now and carried or not, as the
      // run meter reads them (a rewound loop step, a carried step run again).
      if (s.traffic) {
        comp.netInBytes += s.traffic.rxBytes;
        comp.netOutBytes += s.traffic.txBytes;
      }
      if (s.status !== "completed" && s.status !== "failed") continue;
      if (s.carriedFrom || s.reusedFrom) continue;
      const secs = s.computeSecs ?? 0;
      if (s.reserved && secs > 0) {
        computeSecs += secs;
        comp.coreSecs += secs * s.reserved.cpus;
        comp.gibSecs += secs * s.reserved.memGiB;
        comp.diskGibSecs += secs * (s.reserved.diskGiB ?? 0);
      }
      if (s.traffic === undefined) {
        // A record from before 3 Dec 2026: its last sandbox's.
        comp.netInBytes += s.actual?.rxBytes ?? 0;
        comp.netOutBytes += s.actual?.txBytes ?? 0;
      }
      const sz = sizes.get(s.size ?? "unrecorded") ?? { steps: 0, secs: 0, core: 0, gib: 0, disk: 0 };
      if (!continuations.has(s)) sz.steps += 1;
      sz.secs += secs;
      sz.core += (s.reserved?.cpus ?? 0) * secs;
      sz.gib += (s.reserved?.memGiB ?? 0) * secs;
      sz.disk += (s.reserved?.diskGiB ?? 0) * secs;
      sizes.set(s.size ?? "unrecorded", sz);

      // Tokens on foldrun's models — and the operator's through foldrun's
      // door (meteredAtDoor) — are in model_usage (above); the account's own
      // key and the operator's sent directly are read off the step.
      // `retry.model`: each attempt on its own model — and its own supply — so each attempt is its own
      // part, read off its row in tries; otherwise the step is one part, as before.
      const listed = !!(s.retryModels?.length || s.models?.length) && !!s.tries?.length;
      const parts = listed
        ? s.tries!.map((t) => {
            const attempt = t.attempt ?? t.n;
            const models = s.models ?? (attempt > 1 ? s.retryModels : undefined);
            const index = s.models ? attempt - 1 : attempt - 2;
            return { model: t.model ?? models?.[Math.min(index, models.length - 1)] ?? "unknown", provider: t.provider, supply: t.supply ?? s.supply, door: t.meteredAtDoor ?? false, tokens: t.tokens ?? null, cost: t.costUsd ?? 0 };
          })
        : [{ model: s.model ?? "unknown", provider: undefined as string | undefined, supply: s.supply, door: s.meteredAtDoor ?? false, tokens: s.tokens ?? null, cost: s.costUsd ?? 0 }];
      // What reached the account's own key or the operator's sent directly; foldrun's door is in model_usage (above).
      const here = parts.filter((p) => p.supply !== "foldrun" && !p.door && (p.tokens || (p.cost > 0 && (listed || p.supply === "operator"))));
      if (!here.length) continue;
      // The operator's: billed from what the attempts here cost, each attempt its share.
      const billedOf = (p: (typeof parts)[number]) =>
        b.listPrice({ tokenCostUsd: listed ? billedTokenCost({ credential: s.credential, supply: p.supply, meteredAtDoor: p.door, costUsd: p.cost }) : billedTokenCost(s), cpuSecs: 0, gibSecs: 0, computeSecs: 0 }).modelUsd;
      for (const p of here) {
        const supply = p.supply === "operator" ? "operator" : "own";
        // A listed attempt's provider: what its row recorded — every listed row is written with it when known, so
        // none is "unknown", never the step's (a later attempt's) nor a model's openai/… prefix (a gateway may serve it).
        const provider = p.provider ?? (listed ? "unknown" : providerOf(s));
        const r = row(supply, provider, p.model);
        r.calls += 1;
        r.inputTokens += p.tokens?.input ?? 0;
        r.outputTokens += p.tokens?.output ?? 0;
        r.cacheReadTokens += p.tokens?.cacheRead ?? 0;
        r.cacheWriteTokens += p.tokens?.cacheWrite ?? 0;
        if (supply === "own") byokTokens += (p.tokens?.input ?? 0) + (p.tokens?.output ?? 0);
        else operators.push({ row: r, usd: billedOf(p) });
      }
    }
    const modelWeights = operators.map(o => o.usd);
    const model = legs ? splitMicro(legs.modelUsd, modelWeights) : modelWeights;
    operators.forEach((o, i) => { o.row.billedCredits += model[i]! / creditUsd; });

    // Weight settled legs at the run's normal prices. With no settlement
    // the same weights are the estimate. Keep full precision until display.
    const cpu = comp.coreSecs - before.coreSecs, ram = comp.gibSecs - before.gibSecs, disk = comp.diskGibSecs - before.diskGibSecs;
    const rx = comp.netInBytes - before.netInBytes, tx = comp.netOutBytes - before.netOutBytes;
    const base = { steps: 0, tokenCostUsd: 0, computeSecs: 0 };
    const compute = (coreSecs: number, gibSecs: number, diskGibSecs: number) =>
      b.price({ ...base, computeSecs, compute: { coreSecs, gibSecs, diskGibSecs, flatSecs: 0, busyCpuSecs: 0 } }, null, run.pricing).computeUsd;
    const network = (netInBytes: number, netOutBytes: number) =>
      b.price({ ...base, netInBytes, netOutBytes, netBytes: netInBytes + netOutBytes }, null, run.pricing).networkUsd;
    const cw = run.pricing ? [compute(cpu, 0, 0), compute(0, ram, 0), compute(0, 0, disk)]
      : rates ? [cpu * rates.vcpuUsdPerHour / 3600, ram * rates.ramUsdPerGibHour / 3600, disk * rates.diskUsdPerGibMonth / 3600 / MONTH_HOURS] : [0, 0, 0];
    const nw = run.pricing ? [network(rx, 0), network(0, tx)]
      : rates ? [rx * rates.networkInUsdPerGb / TRAFFIC_GB, tx * rates.networkOutUsdPerGb / TRAFFIC_GB] : [0, 0];
    const allocate = (usd: number | undefined, weights: number[], fallback: number[]) =>
      usd === undefined ? weights : splitMicro(usd, weights.some(w => w > 0) ? weights : fallback);
    const c = allocate(legs?.computeUsd, cw, [cpu || (ram || disk ? 0 : 1), ram, disk]);
    const n = allocate(legs?.networkUsd, nw, [rx, tx || (rx ? 0 : 1)]);
    meterUsd.vcpu += c[0]!;
    meterUsd.ram += c[1]!;
    meterUsd.disk += c[2]!;
    meterUsd.network_in += n[0]!;
    meterUsd.network_out += n[1]!;
  }
  const byModel = [...rows.values()]
    .map((r) => ({ ...r, billedCredits: r3(r.billedCredits) }))
    .sort((x, y) => (x.supply === y.supply ? y.billedCredits - x.billedCredits || (x.provider + x.model).localeCompare(y.provider + y.model) : x.supply === "own" ? 1 : y.supply === "own" ? -1 : 0));

  // ---- the account's credits, and the plan's storage allowance
  const credits = accountWide ? await b.accountCredits?.(tenant) ?? null : null;
  // The allowance is the account's plan, so a scoped caller (who sees their
  // workspaces' bytes, not the account's) is shown none.
  const includedGb = credits?.plan?.storageGb ?? null;
  const storageGb = opts.storageBytes / GB;
  const overGb = includedGb === null ? 0 : Math.max(0, storageGb - includedGb);

  // ---- the ledger over the period: pod sessions, the bill, the plan fee
  const ledger = accountWide ? book.filter((e) => e.t.slice(0, 10) >= period.from && e.t.slice(0, 10) <= period.to) : [];
  const hours = (secs: number) => secs / 3600;
  // Each pod meter is the sum of its ledger lines (the kind is the note's
  // first word). The browser meter is both of Chromium's pods: the account's
  // pool and the per-step browse pod.
  // A session paid entirely by the plan still counts, even with no cash charge.
  const podLines = (...kinds: string[]) => ledger.filter((e) => e.usd <= 0 && entryReason(e) === "pod" && kinds.includes((e.note ?? "").split(" ")[0] ?? ""));
  const podMeter = (meter: "search" | "browser" | "warm", kinds: string[], note: string): MeterLine => {
    const lines = podLines(...kinds);
    const secs = lines.reduce((n, e) => n + (e.meter?.computeSecs ?? 0), 0);
    const net = lines.reduce((n, e) => n + (e.meter?.netBytes ?? 0), 0);
    const netIn = lines.reduce((n, e) => n + (e.meter?.netInBytes ?? 0), 0);
    const netOut = lines.reduce((n, e) => n + (e.meter?.netOutBytes ?? 0), 0);
    // A line from before the split says its total alone, no direction.
    const split = lines.some((e) => e.meter?.netInBytes !== undefined || e.meter?.netOutBytes !== undefined);
    const unsplit = lines.reduce((n, e) => n + (e.meter?.netInBytes === undefined && e.meter?.netOutBytes === undefined ? (e.meter?.netBytes ?? 0) : 0), 0);
    return {
      meter,
      quantity: accountWide ? r3(hours(secs)) : null,
      unit: "pod-hour",
      rateCreditsPerUnit: null,
      credits: r3(lines.reduce((n, e) => n + spentUsd(e) + (premiums.get(e) ?? 0), 0) / creditUsd),
      sessions: lines.length,
      networkGb: r3(net / GB),
      // Each way only where some session measured it: a period of older
      // sessions alone has no direction to show, not 0 and 0 (Codex).
      ...(split ? { networkInGb: r3(netIn / TRAFFIC_GB), networkOutGb: r3(netOut / TRAFFIC_GB) } : {}),
      ...(unsplit > 0 ? { networkUnsplitGb: r3(unsplit / TRAFFIC_GB) } : {}),
      note,
    };
  };
  const storageCredits = ledger.filter((e) => (e.note ?? "").startsWith("storage") && entryReason(e) === "fee").reduce((n, e) => n + spentUsd(e) + (premiums.get(e) ?? 0), 0) / creditUsd;
  // A plan sold in credits: its price bought the credits its use is counted in,
  // so the two are never added.
  const inCredits = credits?.wallet !== undefined || ledger.some((e) => periodPaidUsd(e) > 0);
  const billedUsd = ledger.filter((e) => e.kind !== "expire" && !(inCredits && (e.key ?? "").startsWith("codingplan:")) && entryReason(e) !== "refund" && entryReason(e) !== "dispute").reduce((n, e) => n + spentUsd(e) + (premiums.get(e) ?? 0) - ((e.key && tries.get(e.key)?.usd) || 0), 0);

  const meters: MeterLine[] = [
    { meter: "vcpu", quantity: r3(hours(comp.coreSecs)), unit: "vCPU-hour", rateCreditsPerUnit: rateCredits(rates, rates?.vcpuUsdPerHour), credits: 0 },
    { meter: "ram", quantity: r3(hours(comp.gibSecs)), unit: "GiB-hour", rateCreditsPerUnit: rateCredits(rates, rates?.ramUsdPerGibHour), credits: 0 },
    { meter: "disk", quantity: r3(hours(comp.diskGibSecs)), unit: "GiB-hour", rateCreditsPerUnit: rates ? r3(rates.diskUsdPerGibMonth / MONTH_HOURS / rates.creditUsd) : null, credits: 0 },
    // Storage is a stock, not a flow: the GB held now, against the plan's
    // allowance. Its credits are what the daily storage lines charged in the
    // period (only the GB over the allowance are charged).
    { meter: "storage", quantity: r3(storageGb), unit: "GB", rateCreditsPerUnit: rateCredits(rates, rates?.storageUsdPerGbMonth), credits: r3(storageCredits), ...(includedGb === null ? {} : { includedGb }), overGb: r3(overGb), basis: opts.storageBasis ?? "filesystem" },
    // Both ways in GiB at the deprecated one rate, as API pins before
    // 3 Dec 2026 read it (Codex: removing it broke them); then each way, in
    // GB of 10^9 bytes at its own price (owner, 2 Dec 2026).
    { meter: "network", quantity: r3((comp.netInBytes + comp.netOutBytes) / GB), unit: "GB", rateCreditsPerUnit: rateCredits(rates, rates?.networkUsdPerGb), credits: 0 },
    { meter: "network_in", quantity: r3(comp.netInBytes / TRAFFIC_GB), unit: "GB", rateCreditsPerUnit: rateCredits(rates, rates?.networkInUsdPerGb), credits: 0 },
    { meter: "network_out", quantity: r3(comp.netOutBytes / TRAFFIC_GB), unit: "GB", rateCreditsPerUnit: rateCredits(rates, rates?.networkOutUsdPerGb), credits: 0 },
    podMeter("search", ["search"], "The organization's search engine, charged for the vCPU and GiB it holds while it lives; the bytes it moves are inside the search price."),
    podMeter("browser", ["browser", "browse"], "The browser pods, charged for the vCPU and GiB they hold while they live; the bytes they move are inside the browse price."),
    podMeter("warm", ["warm"], "Runtime builds when a project is deployed: the work a first step would otherwise do, so the organization pays for it at the same rates."),
  ];
  // code_run (FOL-303): the seconds its sandboxes were charged, at the size each held (so no one rate), account-wide.
  if (accountWide) {
    const code = await codeSecondsInDays(tenant, period.from, period.to).catch(() => ({ secs: 0, calls: 0 }));
    if (code.calls > 0 || codeCredits > 0) {
      meters.push({ meter: "code", quantity: code.secs, unit: "second", rateCreditsPerUnit: null, credits: r3(codeCredits), note: `code_run: ${code.calls} call${code.calls === 1 ? "" : "s"}, each charged for the size its sandbox held and the seconds its command ran, at the compute prices.` });
    }
  }
  for (const m of meters) {
    if (Object.hasOwn(meterUsd, m.meter)) m.credits = r3(meterUsd[m.meter as keyof typeof meterUsd] / creditUsd);
  }

  const perHour = (core: number, gib: number, disk: number): number | null =>
    rates ? r3((core * rates.vcpuUsdPerHour + gib * rates.ramUsdPerGibHour + disk * (rates.diskUsdPerGibMonth / MONTH_HOURS)) / rates.creditUsd) : null;
  const bySize: SizeLine[] = [...sizes.entries()].map(([size, z]) => {
    const secs = z.secs || 1;
    const vcpu = z.core / secs, memGiB = z.gib / secs, diskGiB = z.disk / secs;
    return { size: size as SizeLine["size"], steps: z.steps, hours: r3(hours(z.secs)), vcpu: r3(vcpu), memGiB: r3(memGiB), diskGiB: r3(diskGiB), creditsPerHour: z.secs > 0 ? perHour(vcpu, memGiB, diskGiB) : null };
  });

  // A plan fee that bought monthly credits: the old platform plans', gone
  // (FOL-396). The subscription's price buys an allowance, not credits, and
  // is on the statement; so this is null, kept for older readers.
  const planFee = credits?.plan && credits.plan.feeUsd > 0 && credits.plan.creditsPerMonth > 0
    ? { usd: credits.plan.feeUsd, credits: Math.round(credits.plan.feeUsd / creditUsd), label: `${credits.plan.name} plan`, includedCredits: credits.plan.creditsPerMonth }
    : null;

  const waived = accountWide ? await (async () => { const w = await b.waive(tenant); return w ? (["models", "compute", "network"] as const).filter((k) => !(k === "compute" && w.plan)).filter((k) => w[k]) : []; })() : null;

  return {
    period: { ...period, basis: "consumption" },
    credits: credits ? { ...credits, unit: "credit", usdPerCredit: creditUsd } : null,
    tokens: {
      totals: { calls: byModel.reduce((n, r) => n + r.calls, 0), billedCredits: r3(byModel.reduce((n, r) => n + r.billedCredits, 0)), byokTokens },
      byModel,
    },
    compute: { meters, planFee, bySize },
    billed: accountWide ? { totalCredits: r3(billedUsd / creditUsd), waived: waived ?? [] } : null,
  };
}
