// FOL-596: what each member spent in a period, from the ledger's `payer` (FOL-595).
//
// One definition of a dollar, for usage now and for caps and alerts later: the value of the work at the prices
// recorded for it, whether the plan covered it or the wallet paid — a line's charge (-usd) plus what the plan covered
// (split.coveredUsd). Each ledger line counts once. Only metered work counts (usage and pod lines): not plan fees,
// top-ups, refunds, expiries or the daily fees; a run on the customer's own key has no model line at all.
// A line with no payer is "unattributed" (before FOL-595, automation, a key not made for a person) — never guessed.

import { readLedger, entryReason, micro, isUsage, renewalPaid, renewalPremiums, triesReturned, type LedgerEntry } from "./ledger.ts";
import { usagePeriod } from "./usage-breakdown.ts";

export interface MemberSpend {
  /** The member's user id; null: unattributed. */
  member: string | null;
  /** Value of the work, plan-covered and wallet-paid. */
  usd: number;
  /** The part the plan covered. */
  coveredUsd: number;
  /** The part the wallet paid. */
  walletUsd: number;
  lines: number;
}

export interface MembersUsage {
  period: { from: string; to: string };
  members: MemberSpend[];
}

/** The value of one metered line, or null when it is not usage. */
export function lineValue(e: LedgerEntry): { usd: number; covered: number; wallet: number } | null {
  // A line the plan covered in full writes usd 0 with its covered share:
  // usage and pod sessions alike (a pod's is written by chargePodSession).
  const reason = entryReason(e);
  if (!isUsage(e) && !(e.usd === 0 && (reason === "usage" || reason === "pod") && (e.split?.coveredUsd ?? 0) > 0)) return null;
  const wallet = -e.usd;
  const covered = e.split?.coveredUsd ?? 0;
  return { usd: micro(wallet + covered), covered, wallet };
}

/** Spend per member over the period (UTC days), the whole team. `only`: one member's own row (a caller who is not an owner or admin). */
export async function membersUsage(tenant: string, opts: { from?: string; to?: string; only?: string | null } = {}): Promise<MembersUsage> {
  const period = usagePeriod(opts.from, opts.to);
  const by = new Map<string | null, MemberSpend>();
  const book = await readLedger(tenant);
  // Charged between a period's end and its renewal, which then paid it.
  const gaveBack = renewalPaid(book);
  const premiums = renewalPremiums(book, gaveBack);
  const tries = triesReturned(book);
  for (const e of book) {
    const day = e.t.slice(0, 10);
    if (day < period.from || day > period.to) continue;
    const v = lineValue(e);
    if (!v) continue;
    const member = e.payer ?? null;
    if (opts.only !== undefined && member !== opts.only) continue;
    const cur = by.get(member) ?? { member, usd: 0, coveredUsd: 0, walletUsd: 0, lines: 0 };
    const premium = premiums.get(e) ?? 0;
    // What a failed try of ours gave back of it (FOL-662), whenever that landed.
    const tried = (e.key && tries.get(e.key)) || { usd: 0, wallet: 0 };
    cur.usd += v.usd + premium - tried.usd;
    const back = gaveBack.get(e) ?? 0;
    cur.coveredUsd += v.covered + back + premium - (tried.usd - tried.wallet);
    cur.walletUsd += v.wallet - back - tried.wallet;
    cur.lines++;
    by.set(member, cur);
  }
  const members = [...by.values()].map((m) => ({ ...m, usd: micro(m.usd), coveredUsd: micro(m.coveredUsd), walletUsd: micro(m.walletUsd) })).sort((a, b) => b.usd - a.usd);
  return { period, members };
}
