// The one decision on whether an account may start new paid work (23 Nov
// 2026, SUBSCRIPTION-BILLING-PLAN.md).
//
// A hosted account may pay from its wallet with or without a subscription.
// Past the subscription allowance, credits pay automatically (owner, 16 Dec 2026).
//
// Asked at every door before anything costs money:
//   - a run's admission (reservations.ts), whoever starts it;
//   - a queued run again at dispatch (queue.ts), before compute is taken —
//     a schedule fired while the plan was live may be claimed after it ended;
//   - every model call (model-gateway.ts admitCall), before the provider;
//   - the assistant and flow drafting, before the platform's models.
//
// Never asked for what keeps an account whole: signing in, billing (buying
// the subscription itself), history, cancelling, deleting, and cleanup.
//
// A self-hosted install (no billing) is exempt, and so is an account the
// operator charges nothing. A billing state that cannot be read is said as
// that — a 503 to try again — never as "no subscription" and never as room.

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { cloudPayerMark } from "./wallet-only.ts";
import { billing, type CreditError, type Entitlement } from "./billing.ts";
import type { PriceSnapshot } from "../../foldrun-core/src/store.ts";

export type { Entitlement };

/** What a program branches on, beside the sentence. */
export const SUBSCRIPTION_REQUIRED = "subscription_required";
export const BILLING_UNREADABLE = "billing_unreadable";

export const SUBSCRIPTION_REQUIRED_MESSAGE =
  "this account has no active foldrun subscription — choose Pro or Max under Billing → Plans (or `koder billing plan pro`) to start new work; your balance, billing and history stay as they are";
/** No plan and nothing in the wallet, on a brand that sells no plan (owner,
 *  15 Dec 2026: subscriptions are CloudAgent's only): the way in is a top-up. */
export const TOP_UP_REQUIRED = "top_up_required";
export const TOP_UP_REQUIRED_MESSAGE =
  "no top-up has been paid into this team's wallet yet — top up under Billing → Balance (or `foldrun billing top-up <usd>`) to start new work; it then pays as it goes for every model, tool and run";
/** What an account with no entitlement is told, and the code: a plan to
 *  choose, or (its brand sells none) a top-up. */
export function noEntitlement(e: { kind: "none"; plansSold?: false }): { message: string; code: string } {
  return e.plansSold === false ? { message: TOP_UP_REQUIRED_MESSAGE, code: TOP_UP_REQUIRED } : { message: SUBSCRIPTION_REQUIRED_MESSAGE, code: SUBSCRIPTION_REQUIRED };
}
/** What a run on a plan's login is told when the plan is gone mid-run on a
 *  team whose brand sells no plan (owner, 15 Dec 2026): run it again, or top
 *  up first; null where plans are sold (the caller's own words stand). */
export function runPlanGone(e: Entitlement): { message: string; code: string } | null {
  if (e.kind === "none" && e.plansSold === false) return { message: TOP_UP_REQUIRED_MESSAGE, code: TOP_UP_REQUIRED };
  if (e.kind === "active" && e.source === "wallet" && e.plansSold === false) return { message: "the plan this run started on has ended — run it again: the team now pays as it goes from its wallet", code: "plan_ended" };
  return null;
}
export const BILLING_UNREADABLE_MESSAGE = "this account's subscription could not be read just now — nothing was started or charged; try again in a moment";

/** A refusal before any work or money: an HTTP status and a code. */
export class BillingRefusal extends Error {
  status: number;
  code: string;
  /** Seconds to wait before asking again, for a refusal that is true only
   *  now (billing_unreadable): the API sends it as Retry-After. */
  retryAfter?: number;
  constructor(message: string, status: number, code: string, retryAfter?: number) {
    super(message);
    this.name = "BillingRefusal";
    this.status = status;
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/** What a billing_unreadable refusal tells the caller to wait (s): a read
 *  that failed under load (9 Dec 2026, a pool timeout) is worth a retry soon. */
export const BILLING_UNREADABLE_RETRY_AFTER = 3;

/** Only money refusals carry balances. A key limit, a budget or a
 *  provider failure keeps its own answer (owner, 16 Dec 2026). */
export function needsCredits(code?: string): boolean {
  return code === "wallet_only_unfunded" || code === TOP_UP_REQUIRED || code === SUBSCRIPTION_REQUIRED ||
    code === "extra_usage_unfunded" || code === "insufficient_credit" || code === "payment_required";
}

export async function creditErrorFor(tenant: string, name?: string, claude = false): Promise<CreditError | undefined> {
  const b = billing();
  if (!b.enabled() || !b.creditError) return;
  try {
    return await b.creditError(tenant, name, claude);
  } catch (err) {
    opsError("billing.credits_unreadable", err, { tenant });
    throw new BillingRefusal(BILLING_UNREADABLE_MESSAGE, 503, BILLING_UNREADABLE, BILLING_UNREADABLE_RETRY_AFTER);
  }
}

/** Read after admission has released its locks. Keep the original code
 *  for older API pins and internal callers (owner, 16 Dec 2026). */
export async function creditFailure(tenant: string, err: unknown, name?: string): Promise<never> {
  const e = err as { status?: number; code?: string };
  if (err instanceof Error && e.status === 402 && needsCredits(e.code)) {
    Object.assign(err, { creditError: await creditErrorFor(tenant, name) });
  }
  throw err;
}

/** The account's standing now. A build without billing, or with billing off,
 *  is exempt; a throw from the billing module reads as unreadable. */
let forTests: ((tenant: string) => Entitlement | Promise<Entitlement>) | null = null;
/** For tests: answer every account's entitlement (null: the billing's own). */
export function setEntitlementForTests(fn: ((tenant: string) => Entitlement | Promise<Entitlement>) | null): void {
  forTests = fn;
}

export async function entitlementOf(tenant: string, opts: { fresh?: boolean; door?: "run" | "model" } = {}): Promise<Entitlement> {
  const b = billing();
  if (forTests && b.enabled()) return forTests(tenant);
  if (!b.enabled() || !b.entitlement) return { kind: "exempt", reason: "self-hosted" };
  try {
    return await b.entitlement(tenant, opts);
  } catch (err) {
    // Said to the caller as "could not be read, try again"; why, for the
    // operator (9 Dec 2026: a pool's connect timeout, logged nowhere).
    opsError("billing.entitlement_unreadable", err, { tenant });
    return { kind: "unreadable" };
  }
}

/** The refusal an entitlement gives new paid work, or null when it may go. */
export function refusalOf(e: Entitlement): BillingRefusal | null {
  if (e.kind === "none") {
    const { message, code } = noEntitlement(e);
    return new BillingRefusal(message, 402, code);
  }
  if (e.kind === "unreadable") return new BillingRefusal(BILLING_UNREADABLE_MESSAGE, 503, BILLING_UNREADABLE, BILLING_UNREADABLE_RETRY_AFTER);
  if (e.kind === "held") return new BillingRefusal(e.message, 409, e.code);
  return null;
}

/** Refuse new paid work for an account without a subscription. Fresh by
 *  default: admission must see a plan that ended a second ago. */
export async function requireSubscription(tenant: string, opts: { fresh?: boolean; door?: "run" | "model" } = { fresh: true }): Promise<Entitlement> {
  const e = await entitlementOf(tenant, opts);
  const refused = refusalOf(e);
  if (refused && opts.door !== "run") return creditFailure(tenant, refused);
  if (refused) throw refused;
  return e;
}

/**
 * A queued run, again, as a worker is about to take compute for it: the
 * subscription may have ended, the allowance filled or extra usage reached
 * its limit since it was admitted — a schedule fired on Monday and claimed
 * after the plan ended must not start on Tuesday. Null: it may start.
 * "retry": the billing state could not be read; the run waits its turn
 * again rather than starting or failing.
 */
export async function dispatchRefusal(tenant: string, runId?: string, /** The run's admission snapshot (FOL-784): its payer rule, not the switch now. */ pricing?: PriceSnapshot | null): Promise<BillingRefusal | "retry" | null> {
  const b = billing();
  if (!b.enabled()) return null;
  const e = await entitlementOf(tenant, { fresh: true, door: "run" });
  if (e.kind === "unreadable") return "retry";
  if (e.kind === "none" || e.kind === "held") return refusalOf(e);
  if (e.kind !== "active") return null;
  // A run funded on the plan pot (FOL-713 B3b-4): its admission and each of
  // its steps' goes are funded by the pot's own rule, so neither the
  // allowance nor the wallet's limit is asked again here.
  if (runId && b.runIsPot) {
    try {
      if (await b.runIsPot(tenant, runId)) return null;
    } catch {
      return "retry";
    }
  }
  // Plan credit pays Claude only (billing().planClaudeOnly): the run's
  // compute is the top-ups', judged again here with its own hold in.
  // By the rule the run was admitted under (FOL-784): one admitted before the
  // switch went on keeps the older checks, one admitted after it keeps this
  // one should the switch go off again. No snapshot: the rule now.
  // The cloud's rule (owner, 16 Dec 2026): every step's go is the top-ups'
  // (cloudPayerMark), before its sandbox starts (Codex).
  // A run's snapshot carries the cloud's rule too (priceSnapshot(tenant)):
  // judged by what it was admitted under, as settlement is (Codex).
  const claudeOnly = pricing != null ? (b.claudeOnlyAt?.(pricing) ?? b.planClaudeOnly?.() === true) : b.planClaudeOnly?.() === true || cloudPayerMark(tenant).topUpsOnly === true;
  if (claudeOnly && b.walletOnlyRoom) {
    let waived: boolean;
    try {
      // An operator's waiver, never a plan's room read as one (Codex).
      const w = await b.waive(tenant, pricing);
      waived = w?.compute === true && (w as { plan?: boolean }).plan !== true;
    } catch {
      return "retry";
    }
    // A compute waiver keeps the older checks below (credits.ts assertFunds
    // does the same; Codex review: returning here skipped them).
    if (!waived) {
      try {
        const over = await b.walletOnlyRoom(tenant, 0, "run");
        return over ? new BillingRefusal(over.message, over.status, over.code) : null;
      } catch {
        return "retry";
      }
    }
  }
  let cover;
  try {
    cover = (await b.computeCover?.(tenant)) ?? null;
  } catch {
    return "retry";
  }
  if (cover?.kind === "unreadable") return "retry";
  if (cover?.kind === "refused") return new BillingRefusal(cover.message, 402, "allowance_used");
  // A wallet-only account (FOL-385): its limit and its money,
  // again — a refund or a lower limit since admission stops it here.
  if (e.source === "wallet") {
    try {
      const over = await b.extraUsageRoom?.(tenant, 0, { wallet: true });
      return over ? new BillingRefusal(over.message, over.status, over.code) : null;
    } catch {
      return "retry";
    }
  }
  if (cover?.kind === "wallet") {
    // Extra usage: its limit with what is already held (this run's share
    // among it) — nothing more is added at dispatch.
    const over = await b.extraUsageRoom?.(tenant, 0);
    if (over) return new BillingRefusal(over.message, over.status, over.code);
  }
  return null;
}

/**
 * A new upload into a project's storage (FOL-784): once plan credit pays
 * Claude only, storage past the plan is paid from top-ups, and while they
 * cannot pay another day of what the account stores the upload is refused —
 * with its status, its code (wallet_only_unfunded) and the way to top up.
 * Nothing stored is deleted or shut for money. Nothing to check without
 * billing, or with the rule off.
 */
export async function assertStorageFunded(tenant: string, addBytes = 0): Promise<void> {
  const b = billing();
  if (!b.enabled() || !b.storageRoom) return;
  let no: Awaited<ReturnType<NonNullable<typeof b.storageRoom>>>;
  try {
    no = await b.storageRoom(tenant, addBytes);
  } catch {
    // A read that failed is for now, never the upload's answer: a retryable
    // 503, not kept for an Idempotency-Key's replay (Codex r4).
    throw new BillingRefusal("this account's wallet could not be read just now — nothing was stored; try again in a moment", 503, BILLING_UNREADABLE, BILLING_UNREADABLE_RETRY_AFTER);
  }
  if (no) return creditFailure(tenant, new BillingRefusal(no.message, no.status, no.code), "storage");
}
