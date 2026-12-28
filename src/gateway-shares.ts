import { meteredSteps, type RunRecord } from "../../foldrun-core/src/store.ts";
import { micro, splitMicro } from "./ledger.ts";
import { isClaude } from "./wallet-only.ts";

/** What a step's calls through the gateway cost: never those on the
 *  organization's own key, or on the operator's, which the run's charge holds. */
export function gatewayTokenCost(s: RunRecord["steps"][number], eligibleOnly = false): number {
  const cost = (call: { supply?: string; meteredAtDoor?: boolean; costUsd?: number | null; model?: string }, provider?: string) => {
    if (call.supply !== "foldrun" && !call.meteredAtDoor) return 0;
    if (eligibleOnly && isClaude(provider ?? s.supplyProvider ?? "", call.model ?? s.model)) return 0;
    return Math.max(0, call.costUsd ?? 0);
  };
  const tries = s.tries ?? [];
  return tries.some(t => t.supply || t.meteredAtDoor) ? tries.reduce((n, t) => n + cost(t, t.provider), 0) : cost(s);
}

/** What a run's model calls were charged, per agent: by what each agent's
 *  calls through the gateway cost (a proportion: the total is exact, a tool
 *  one agent alone called is shared too), else as the run's own charge was. Empty when nothing
 *  says, so the amount is left out of the agents rather than guessed.
 *  `matched`: per agent, the cost of the calls whose charge is already given
 *  to it, so what is left is not weighed by them again. */
export function callShares(usd: number, run: RunRecord | null, charged: Record<string, number> = {}, premium = 0, includeRunning = false, matched: Record<string, { all: number; eligible: number }> = {}): Record<string, number> {
  const costs: Record<string, number> = {};
  const eligible: Record<string, number> = {};
  for (const s of run?.steps ? meteredSteps(run) : []) {
    if ((!includeRunning && s.status !== "completed" && s.status !== "failed") || s.carriedFrom || s.reusedFrom) continue;
    costs[s.agent] = (costs[s.agent] ?? 0) + gatewayTokenCost(s);
    if (premium) eligible[s.agent] = (eligible[s.agent] ?? 0) + gatewayTokenCost(s, true);
  }
  const sum = (w: Record<string, number>) => Object.values(w).reduce((n, v) => n + v, 0);
  // Under a billionth of a dollar left is float dust, not a call.
  const less = (n: number, by = 0) => (by && n - by < 1e-9 ? 0 : n - by);
  const rest = Object.fromEntries(Object.entries(costs).map(([a, n]) => [a, less(n, matched[a]?.all)]));
  if (sum(rest) > 0) Object.assign(costs, rest);
  for (const a of Object.keys(eligible)) eligible[a] = less(eligible[a]!, matched[a]?.eligible);
  const weights = sum(costs) > 0 ? costs : charged;
  if (!(usd > 0) || !(sum(weights) > 0)) return {};
  const names = Object.keys(weights);
  const parts = splitMicro(micro(usd - premium), Object.values(weights));
  // A tool can carry a premium even when all recorded models are Claude.
  const extra = splitMicro(premium, weights === costs && sum(eligible) > 0 ? Object.values(eligible) : Object.values(weights));
  return Object.fromEntries(names.map((agent, i) => [agent, micro(parts[i]! + (extra[i] ?? 0))]));
}
