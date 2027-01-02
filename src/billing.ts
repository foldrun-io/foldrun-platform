// The one door between the open engine and foldrun's billing and operator
// tools.
//
// Billing — credits, the wallet, top-ups, plans, Stripe, dunning — and the
// operator's per-customer levers (a plan placed by hand, waived charges,
// an overdraft) are not part of the engine. They are foldrun's hosted
// business, and they will live in a private repository. Everything the open
// code needs from them goes through `billing()`, and nothing else in the
// open code imports them (tests/billing-boundary.test.ts holds that line).
//
// Two implementations answer:
//   - the hosted one (billing-hosted.ts), wired to the real modules, which
//     the hosted image carries;
//   - `freeBilling` below, for an install without them: no credit wallet, no
//     funds check, no plan. Spend budgets (`budget:`, which still hold a
//     run's expected share while it runs), what a run costs at list price,
//     pausing and the account's own `priority:` and `concurrency:` are the
//     engine's and work the same either way.
//
// Every method of the hosted one is a thin call into the module that owns
// it, so routing a call through here changes nothing about what it does.

import fs from "node:fs";
import path from "node:path";
import type { Db } from "./db.ts";
import { accountDir } from "../../foldrun-core/src/store.ts";
import { configMatter } from "../../foldrun-core/src/matter.ts";
import { asMeter, micro, type RunMeter } from "./meter.ts";
import type { LedgerEntry } from "./ledger.ts";
import type { PriceSnapshot } from "../../foldrun-core/src/store.ts";
import { hosted } from "./billing-hosted.ts";
import type { ModelPrice } from "./model-gateway.ts";
import type { SignupOffer } from "./signup.ts";

/** The operator's plan for one customer, where one was placed. */
/** One model on foldrun's models' price list, as an account pays for it:
 *  USD per million tokens, the margin applied. Null: a cache price this
 *  model has none of. */
interface CustomerModelRates {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
  /** The prices for a prompt over `overPromptTokens` tokens (input, cache
   *  read and cache write together), where the model has a second rate card
   *  (FOL-604: Claude Haiku 5.5); absent: one price at any length. */
  over?: { overPromptTokens: number; inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok: number | null; cacheWritePerMTok: number | null };
}

export interface CustomerModelPrice extends CustomerModelRates {
  provider: string;
  model: string;
  /** The customer rates for a Messages request served at fast speed. */
  fast?: CustomerModelRates;
  /** Not the model's own price yet: its family's newest, until the operator
   *  sets one (ModelPrice.provisional). */
  provisional?: true;
}

/** What the meters cost, in dollars, as the account is charged now (7 Nov
 *  2026, FOL-125). The hosted build reads them from its operator settings, so
 *  a page and the public catalogue show the number charging uses. */
export interface MeterRates {
  /** Dollars per credit (0.01). */
  creditUsd: number;
  vcpuUsdPerHour: number;
  ramUsdPerGibHour: number;
  /** Per GiB-month of step disk (the per-second hold, over a 30-day month). */
  diskUsdPerGibMonth: number;
  /** Per GB-month of stored files over the plan's allowance. */
  storageUsdPerGbMonth: number;
  /** @deprecated the dearer of networkInUsdPerGb and networkOutUsdPerGb
   *  (3 Dec 2026: each direction has its own price). */
  networkUsdPerGb: number;
  /** Per GB (10^9 bytes) a sandbox received from the internet; 0: not charged. */
  networkInUsdPerGb: number;
  /** Per GB (10^9 bytes) a sandbox sent to the internet; 0: not charged. */
  networkOutUsdPerGb: number;
  /** The multiple on provider token prices on foldrun's models. */
  margin: number;
}

/** One slice of a held trigger connection's open time (FOL-686): what the
 *  hosted billing puts on the ledger at the console's price per
 *  connection-hour. `id` names the connection; `from` the slice's start, so a
 *  slice written twice (a retry, a handover) is charged once. */
export interface SocketSession {
  workspace: string;
  flow: string;
  protocol: "websocket" | "sse";
  id: string;
  from: string;
  secs: number;
  /** The console's price per hour when this slice began, so a price change
   *  is never applied to time already held (absent: the price now). */
  perHour?: number;
  /** The payer rule this slice began under (FOL-784): true, plan credit
   *  paid Claude only and the slice is the
   *  top-ups'; false, the older rule. Absent: the rule now. */
  claudeOnly?: boolean;
}

/** Spendable credits, including unexpired grants, in USD. */
export interface CreditPots {
  boughtUsd: number;
}

/** What a plan promises, as a customer or a public page reads it. The
 *  anti-abuse run cap is deliberately not here. */
export interface PlanTerms {
  id: string;
  name: string;
  feeUsd: number;
  creditsPerMonth: number;
  storageGb: number;
  computeAtOnce: { vcpu: number; memGiB: number };
  lane: "normal" | "fast";
  /** Whether this size includes subscription credit for Claude messages. */
  paysForTokens: boolean;
}

/** The plan's allowance as an account sees it: one bar per window, a
 *  percentage and when it resets, never the figures behind it. */
export interface PlanAllowanceBars {
  windows: { name: "week" | "month"; usedPct: number | null; resetsAt: string; /** A cap holds this window below the plan's credit. */ capped?: boolean }[];
  /** The GB of stored files the plan includes. */
  storageGb: number;
  extraUsage: boolean;
  room: boolean;
  freeAt: string | null;
  /** The plan's credit as money (FOL-585, owner 2 Dec 2026): what the period
   *  put in the wallet, spent from it at list price, left, and when unused
   *  credit ends. Absent or null: no credit set for the plan (the % bars). */
  credit?: { usd: number; usedUsd: number; leftUsd: number; endsAt: string } | null;
  /** The plan has no monthly allowance set up (FOL-780): every call it would
   *  cover is refused until one is, whatever `room` says. Never shown as
   *  "not limited". Absent from an older build. */
  monthUnset?: boolean;
}

/** The account's credits as the Usage page shows them. */
/** One wallet, everything in credits, as GET /v1/usage's `wallet` says it
 *  (foldrun-infra docs/one-wallet-plan.md). Whole credits, rounded down. */
export interface OneWallet {
  /** Subscription multiplier outside Claude. Defaults to 1. */
  otherRate?: number;
  /** What can still be spent: the two parts together, never below zero. */
  leftCredits: number;
  /** The live period's credits; null without one. */
  subscription: { leftCredits: number; ofCredits: number; endsAt: string } | null;
  /** Below zero: owed. `nextEnds*`: the soonest end among them, null when none ends. */
  topUp: { leftCredits: number; nextEndsAt: string | null; nextEndsCredits: number | null };
  /** What this week may still use of the period's credits. */
  week: { leftCredits: number; ofCredits: number; resetsAt: string } | null;
  /** What Claude's list price is divided by while the subscription pays. */
  claudeDiscount: number | null;
  /** What the next call is paid from. */
  paidFrom: "subscription" | "top_up" | "none";
  /** The full limit, also while top-up pays: "period" when both are. */
  limitReached: null | "week" | "period";
}

/** What the wallet page, the notices, the mails and the console say beside
 *  `wallet`, worked out with it so no two of them can disagree. */
export interface WalletFacts {
  /** Null on a plan still on the old terms. */
  wallet: OneWallet | null;
  /** `up`: the next bigger plan on sale here, by name. */
  plan: { id: string; name: string; renews: boolean; up: string | null } | null;
  /** WalletState.debtStops, judged on the exact amounts. */
  debtStops?: true;
  /** The plan's period is over and its renewal is being made. */
  renewing: boolean;
  /** The credits still missing for it, while the wallet cannot pay it; null: it can. */
  renewalShort: number | null;
  /** Top-ups and gifts that end, soonest first, and what never does (below
   *  zero: owed). */
  ends: { kind: "topup" | "gift"; credits: number; endsAt: string }[];
  neverEndsCredits: number;
  /** Old terms: when the renewal moves this plan to one wallet, and to what. */
  changes: { at: string; name: string; credits: number; week: number; claudeDiscount: number; otherRate?: number } | null;
}

type SubscriberRates = Pick<CustomerModelRates, "inputPerMTok" | "outputPerMTok"> &
  Partial<Pick<CustomerModelRates, "cacheReadPerMTok" | "cacheWritePerMTok">>;

/** Model rates are subscription USD per million tokens. Meter and tool
 *  rows keep the top-up price in usd alongside subscriptionUsd. */
export interface SubscriberPrices {
  /** Subscription multiplier outside Claude. Defaults to 1. */
  otherRate?: number;
  discount: number;
  prices: (SubscriberRates & {
    provider: string;
    model: string;
    topUp?: CustomerModelPrice;
    over?: SubscriberRates & { overPromptTokens?: number };
  })[];
  meters?: (PricingCatalogue["meters"][number] & { subscriptionUsd: number })[];
  tools?: (NonNullable<PricingCatalogue["tools"]>[number] & { subscriptionUsd: number })[];
}

export interface AccountCredits {
  /** One wallet (see OneWallet); absent on the old terms. */
  wallet?: OneWallet;
  pots: CreditPots;
  plan: (PlanTerms & { status: "active" | "past_due" | "cancelled" | null; resetsAt: string | null }) | null;
  /** When the oldest bought credit still unspent expires, if any. */
  boughtOldestExpiresAt: string | null;
  /** The live plan's allowance as the account sees it: a percentage per
   *  window and when it resets. Null: no live plan, or it could not be read.
   *  Absent: an install whose billing does not give it. The plan credits
   *  above are only what is left of an old grant, which no subscription has. */
  allowance?: PlanAllowanceBars | null;
}

/** One size of the one subscription (owner, 26–27 Nov 2026: Starter, Pro,
 *  Max; Ultra 23 Dec), as the public reads it. Every figure is the operator's console
 *  setting at `version`; a size whose price is not set is not listed. */
export interface SubscriptionTerms {
  /** Subscription multiplier outside Claude. Defaults to 1. */
  otherRate?: number;
  id: "starter" | "pro" | "max" | "ultra";
  name: string;
  /** What thirty days cost, USD. */
  priceUsd: number;
  periodDays: number;
  /** The model allowance, USD at list prices: a 7-day window and the 30-day
   *  period. The week null: no weekly limit. The month null: no monthly
   *  allowance set for the size by default (FOL-780) — an account's own
   *  monthly cap may still give it one; PlanAllowanceBars.monthUnset says it
   *  for an account. */
  model: { weekUsd: number | null; monthUsd: number | null };
  /** The GB of stored files the size includes; beyond it storage is charged
   *  by the GB-month (27 Nov 2026). Absent from an older build. */
  storageGb?: number;
  /** Fable models are inside the plan: the plan limits' `fable_models`
   *  figure while they hold, else the size's own (Max only). */
  fable: boolean;
  /** The size one up, for "used it up → upgrade"; null at the top. */
  upgradeTo: "starter" | "pro" | "max" | "ultra" | null;
  /** One wallet: the credits thirty days load, the most a week may use of
   *  them, and what Claude's list price is divided by while they pay. Only
   *  while it is on sale. */
  creditsPerMonth?: number;
  creditsPerWeek?: number;
  claudeDiscount?: number;
  /** The plan's limits (FOL-713 step 6, plan-limits.ts), each the console's
   *  figure; absent while plan limits are not switched on. */
  limits?: Partial<Record<import("./plan-limits.ts").PlanLimitName, import("./plan-limits.ts").PlanLimitValue>>;
}

/** The public catalogue: everything foldrun.io and foldrun.ir show. */
export interface PricingCatalogue {
  trustLimits?: Record<string, TrustLimits>;
  /** The operator-settings version the figures were read at. */
  version: number;
  creditUsd: number;
  /** How long a top-up lasts, in months; absent while top-ups do not end (before one wallet is on sale). */
  topUpMonths?: number;
  /** The one subscription's sizes on sale, smallest first (27 Nov 2026). */
  subscriptions?: SubscriptionTerms[];
  /** Which brands' teams may buy a subscription (owner, 15 Dec 2026: only
   *  CloudAgent's; the console's billing.plan_brands). A brand marked false
   *  pays as it goes from the wallet, and its site shows no plan. */
  plansSold?: { foldrun: boolean; cloudagent: boolean };
  /** What an account with no plan (wallet only) may hold (FOL-713 step 6);
   *  absent while plan limits are not switched on. */
  walletLimits?: Partial<Record<import("./plan-limits.ts").PlanLimitName, import("./plan-limits.ts").PlanLimitValue>>;
  contact: { label: string };
  meters: { meter: "vcpu" | "ram" | "disk" | "storage" | "network" | "network_in" | "network_out"; unit: string; usd: number; over?: string }[];
  /** The platform tools at the console's prices (27 Nov 2026): USD per
   *  unit; a failed call is free. `forSale: false`: the operator has not
   *  set this unit's price, so it is not sold (extract, FOL-569; `usd` is 0
   *  there). `charged: false` was extract's before it was metered
   *  (FOL-569); no build since writes it. Absent from an older build. */
  tools?: { tool: "web_search" | "web_fetch" | "web_browse" | "extract" | "docs"; /** What a person calls it, from core's tool-titles table (FOL-608); `tool` stays the key. Absent from an older build. */ title?: string; unit: string; usd: number; minimum?: string; /** @deprecated extract before FOL-569; never written now. */ charged?: false; forSale?: false }[];
  example: { name: string; vcpu: number; memGiB: number; creditsPerHour: number };
  /** The ready sandbox sizes (core READY_SIZES), priced as the example is. Absent from an older build. */
  sizes?: { vcpu: number; memGiB: number; creditsPerHour: number }[];
  models: { margin: number; providers: string[]; soon: string[]; prices: CustomerModelPrice[] };
}

/** extract's prices (FOL-569), USD per unit; null: not set in the console, not for sale. */
export interface ExtractPrices {
  pageUsd: number | null;
  scannedPageUsd: number | null;
  mediaMinuteUsd: number | null;
}

export type TrustLevel = "new" | "established" | "above";
export interface TrustLimits {
  level: TrustLevel;
  end_customers: number | "unlimited" | null;
  history_days: number | null;
  audit_days: number | null;
}

export interface OperatorPlan {
  anthropicViaGateway?: boolean;
  trustLevel?: TrustLevel;
  name?: string;
  priority?: "high" | "normal" | "low";
  concurrency?: number;
  /** Cloud koder turns that may run at once (FOL-713 step 6, slice 2): a
   *  turn past it waits in the queue for one of the account's own to end
   *  (limits.ts accountCodeSessions). */
  codeSessions?: number;
  /** Cloud browser calls with no run behind them (browse-jobs.ts) that may
   *  run at once: one past it waits for a browser of the account's own,
   *  inside its start allowance (limits.ts accountBrowsers). */
  browsers?: number;
  /** The plan's browsers at once is "unlimited": none of the account's
   *  own; the shared queue's bound still holds. */
  browsersUnlimited?: true;
  /** Minutes one run may be active (FOL-713 step 6, slice 4). Shown only:
   *  a run's own limit is read from the plan limits when it is first
   *  driven (plan-limits.ts planRunLength), never from here. */
  runMinutes?: number;
  workspaces?: number;
  /** Runs that may wait for their turn at once; a start past it is refused
   *  (limits.ts waitingRunsCap). Set per plan. */
  waitingRuns?: number;
  /** GB of stored files the plan includes; beyond it storage is charged by
   *  the GB-month. */
  storageGb?: number;
  /** Cores the account's running steps may hold together (limits.ts
   *  accountCompute; the room gate in pod-room.ts holds a step that would
   *  pass it until another finishes). */
  vcpu?: number;
  /** GiB of memory, the same way. */
  memGiB?: number;
  /** GiB of disk the same way (27 Oct 2026): the allowances (ephemeral-
   *  storage limits) its running steps may hold together. */
  diskGiB?: number;
  /** The most one step may hold — a step asking for more fails at once,
   *  naming the plan, since waiting could never make room for it. */
  stepVcpu?: number;
  stepMemGiB?: number;
  stepDiskGiB?: number;
  /** This account's own door at admission (admission.ts, 11 Dec 2026): a
   *  number is the run starts it may have in progress at once, in place of
   *  `admission.run_start_per_account`; "off" is no per-account limit at any
   *  door (deploys, run starts, uploads). The install-wide cap
   *  (`admission.install_cap`) holds either way. Absent: the settings. */
  door?: number | "off";
}

/** Charges a customer does not pay, leg by leg. */
export interface OperatorWaive {
  compute?: boolean;
  models?: boolean;
  network?: boolean;
  /** The compute leg is not the operator's waiver: a plan the account
   *  bought covers it (15 Nov 2026). The run's line then says what was
   *  covered (split.coveredUsd) and does not list compute as waived. */
  plan?: boolean;
  /** The network leg is the plan's too (23 Nov 2026): inside the allowance
   *  the wallet is not touched. Counted in split.coveredUsd with compute. */
  planNetwork?: boolean;
}

/** What stands behind an automation's calls on foldrun's models for an
 *  account with a plan: its allowance (`covered` — the wallet is not
 *  asked), the wallet as for any account (`wallet`), or nothing until the
 *  allowance resets (`refused`, with why). */
/** unreadable: the account's plan could not be read just now — neither
 *  "no plan" (the wallet would pay a plan's work) nor room (Codex review,
 *  20 Nov 2026): the call waits and is tried again. */
/** `final` on a refusal: not even a run in flight finishes on the plan —
 *  the model itself is outside it (Fable on Pro, or past Max's Fable part). */
/** `limit` on wallet: the plan's limit this call is past, with when it resets,
 *  said to the caller when the wallet cannot serve the model either. */
/** `credits` on covered: the period's credits pay the call at this margin,
 *  and it is counted in that period. `oneWallet` on wallet: such a period had
 *  no room, so top-up pays the real price (docs/one-wallet-plan.md). */
/** Why top-up pays a call the subscription was asked for, once by its id:
 *  `text` to the person, `why` in a run's record. Without figures. */
export interface PaidNotice { id: string; text: string; why: string }
/** What Claude is sold on to an organization (claudeTerms). */
export type ClaudeTerms = "credits" | "top-up" | "old";
export type PlanCover = { kind: "covered"; credits?: { margin: number; subPeriod: string } } | { kind: "wallet"; creditUsed?: true; limit?: string; oneWallet?: true; notice?: PaidNotice } | { kind: "refused"; message: string; final?: true; creditUsed?: true } | { kind: "unreadable" };

/** An account pod's session (search, browser) as it is charged: its life,
 *  its bytes, and the prices stamped on it when it was made. */
export interface PodSession {
  kind: string;
  podName: string;
  secs: number;
  netBytes: number;
  /** netBytes by direction (3 Dec 2026), priced apart; absent on a session
   *  replayed from before: no traffic charged for it. */
  netInBytes?: number;
  netOutBytes?: number;
  from: string;
  /** What the pod held while it lived (pod-sizes.ts): vCPU, GiB of memory,
   *  GiB of disk. The session is billed at these, seconds × each, at the
   *  same per-vCPU and per-GiB rates a step pays. Absent on a session from
   *  before 8 Nov 2026 that is replayed: it falls back to the flat rate. */
  vcpu?: number;
  memGiB?: number;
  diskGiB?: number;
  pricing?: PriceSnapshot | null;
}

/** What admission knows when it asks whether the money is there. */
export interface FundsHold {
  heldUsd: number;
  inFlight: number;
  expectedUsd: number;
  balance: number;
  /** The work is compute (a run, a trigger socket's time): once plan credit
   *  pays Claude only it must fit the top-ups. Absent with a numeric hold
   *  (the assistant, a draft: Claude tokens) it does not. A run's object
   *  hold is compute whatever this says. */
  compute?: boolean;
  /** The payer rule the work is judged by (FOL-784): a run's from the price
   *  snapshot taken at its admission, a funded interval's always true.
   *  Absent: the rule now. */
  claudeOnly?: boolean;
}

/** Whether an account may start new paid work (23 Nov 2026,
 *  SUBSCRIPTION-BILLING-PLAN.md): a hosted account needs an active
 *  subscription — Pro or Max — and a balance alone no longer stands in for
 *  one. `exempt` is an install or account the rule does not apply to (a
 *  self-hosted install, the platform's own account, an account the operator
 *  charges nothing). `unreadable` is not `none`: the billing state could not
 *  be read just now, and the work waits rather than being refused as
 *  unsubscribed or let through as paid. */
export type Entitlement =
  | { kind: "exempt"; reason: "self-hosted" | "platform" | "operator" }
  | {
      kind: "active";
      plan: string;
      /** subscription: a Starter, Pro or Max plan. wallet: no plan, a
       *  prepaid wallet it paid into, paying as it
       *  goes by its own switch and monthly limit (FOL-385; `plan` is
       *  "wallet", `paidThrough` null). */
      source: "subscription" | "wallet";
      /** The end of the period already paid for. */
      paidThrough: string | null;
      /** Whether it renews at paidThrough. */
      renews: boolean;
      /** false: the team's brand sells no plan (owner, 15 Dec 2026), so a
       *  key that runs on a subscription opens nothing for it. */
      plansSold?: false;
    }
  /** No plan and no wallet paid into. `plansSold: false`: the team's brand
   *  sells no plan (owner, 15 Dec 2026: CloudAgent only), so the way in is
   *  a top-up, never a plan. */
  | { kind: "none"; plansSold?: false }
  | { kind: "unreadable" };

/** Past the allowance, the account's own extra usage: the
 *  monthly limit it set (null: none beyond the balance), and what it has
 *  spent and holds in flight in the current period. */
export interface ExtraUsage {
  /** Always true for older clients (owner, 16 Dec 2026). */
  on: boolean;
  capUsd: number | null;
  /** A wallet-only account's pay as you go (FOL-385): its period is the
   *  calendar month, and the room check also holds it to its balance. */
  wallet?: boolean;
  spentUsd: number;
  heldUsd: number;
  periodStart: string;
  periodEnd: string;
}

/** The subscription an account is on, as far as the open code needs it. */
export interface PlanStanding {
  id: string;
  status: "active" | "past_due" | "cancelled";
}

/** A run's price and its parts: the models, the platform under them, the
 *  wire. `totalUsd` is the charge. */
export interface PriceParts {
  totalUsd: number;
  modelUsd: number;
  computeUsd: number;
  networkUsd: number;
}

/** A quantity of usage, as the Usage page sums it. */
export interface UsageQuantity {
  tokenCostUsd: number;
  cpuSecs: number;
  gibSecs: number;
  /** GiB of disk allowed × seconds (27 Oct 2026). */
  diskGibSecs?: number;
  computeSecs: number;
}

/** The account's money as the account may see it (the Usage page's
 *  `ledger`): its balance and what it was charged. The platform's own
 *  accounting view of the same lines (cost, margin) is the operator's, and
 *  stays in foldrun-admin. */
export interface LedgerTotals {
  balanceUsd: number;
  chargedUsd: number;
}

/** Who a login gateway key's call is for. */
export interface LoginCaller {
  tenant: string;
  keyId: string;
  /** The key's size (GatewayGrant.plan); absent is "pro". */
  plan?: "pro" | "max";
}

/** What one reply used, as Anthropic reported it. */
export interface LoginUse {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** A key's share of the operator's Claude logins, per window: what it has
 *  used, what it may use (null: counted, not limited) and when the window
 *  ends. `used` and `share` are in the pool's own unit. */
export interface LoginShare {
  windows: { name: string; used: number; share: number | null; resetsAt: string }[];
}

/**
 * The operator's Claude logins behind login gateway keys (14 Nov 2026),
 * where an install has more than the one the gateway reads by itself
 * (gateway-door.ts loginToken): which login a call is sent on, what each
 * key and login used, and a key's share. Absent: the single login, nothing
 * counted, as before.
 */
export interface LoginPool {
  /** Use the locked admission's decision, including on rotation. Never reprice or recheck the share here. */
  acquire?(who: LoginCaller, route: import("./funded-route.ts").PoolRoute, now: Date): Promise<{ login: string; token: string } | { refuse: { status: number; message: string; supply: true; freeAt?: number } }>;
  /** The login to send this call on, or the refusal to answer with.
   *  Past its plan's share (owner, 16 Dec 2026), the
   *  call still goes on a login while one has room: `extra` on the pick,
   *  the limit it is past — the gateway meters it and the wallet pays
   *  Anthropic's API price for it. `wallet` on a refusal: no login has room — with no foldrun API key
   *  (owner, 2 Dec 2026: everything through the pool) the gateway answers a
   *  503 wait, said with `freeAt` (ms, when the first login is free again);
   *  only an install that does hold a key sends the call on it, metered and
   *  paid from the wallet the same way. `supply` on a refusal (23 Nov 2026): the logins cannot serve
   *  (none, or none with room) while the caller is inside its own share — a
   *  run on the subscription then goes on foldrun's own key, on the same
   *  allowance, instead of failing. */
  /** `code` on a refusal: the error code to answer with (`model_unavailable`
   *  for a model the console's price list does not name, FOL-604); absent,
   *  `login_share`. */
  /** A retry with `extraHeld` already has the wallet funds reserved (owner, 16 Dec 2026). */
  pick(who: LoginCaller, model: string | null, now: Date, metered?: boolean, extraHeld?: boolean): Promise<{ login: string; token: string; extra?: string; creditUsed?: true } | { refuse: { status: number; message: string; creditUsed?: true; wallet?: boolean; supply?: boolean; code?: string; freeAt?: number } }>;
  /** What came back: `usage` when the reply reported it, the provider's
   *  status, and its rate-limit headers (lower-cased names). */
  /** `extra`: the call was metered and paid from the wallet (extra usage),
   *  so it is the login's to carry, not the plan's share (16 Nov 2026). */
  /** `streamed`: the reply came as a stream (text/event-stream). A streamed
   *  reply with no output answered nothing; a non-streamed one may be a cache
   *  pre-warm (max_tokens: 0, which Anthropic refuses on a stream). Optional:
   *  a pool that is not told counts as before. */
  record(who: LoginCaller, call: { reservedShare?: true; login: string; model: string | null; speed?: "standard" | "fast"; usage: LoginUse | null; status: number; headers: Record<string, string>; extra?: boolean; streamed?: boolean }, now: Date): Promise<void>;
  /** Provisional batch rounds count toward subsequent picks immediately. The pool returns a
   *  JSON receipt for the original windows. Each operation commits atomically with its batch usage record or settlement receipt. */
  batchUsage?: {
    record(who: LoginCaller, call: Parameters<LoginPool["record"]>[1], now: Date): Promise<Record<string, unknown>>;
    finish(receipt: Record<string, unknown>, billable: boolean): Promise<void>;
  };
  /** The key's share now, for GET /v1/usage. Null: no share is kept. */
  shareOf(who: LoginCaller, now: Date): Promise<LoginShare | null>;
  /** Whether this account may use a login key for a reason of the pool's
   *  own (a plan it bought), beside the accounts the operator allows. */
  allows?(tenant: string): Promise<boolean>;
  /** Say which logins this gateway holds (15 Nov 2026): what plans are sold
   *  against. The gateway says it when it starts and every hour, so the
   *  logins count without a call having gone through them lately. */
  announce?(now: Date): Promise<void>;
  /** A login for a call on the operator's own credential when that is a
   *  Claude login (FOL-638): koder's and the runs' calls, admitted and
   *  metered by the gateway as on the login file. The pool only picks which
   *  login: never a paused or cooling one, nor one in `skip` (tried in this
   *  call). Null: the pool holds no login (the login file goes, as before).
   *  `refuse`: every login is set aside; `when` is when the first is free. */
  operatorPick?(keyId: string, now: Date, skip?: ReadonlySet<string>): Promise<{ login: string; token: string } | { refuse: { freeAt: string | null; when: string | null } } | null>;
  /** What such a call got back: a used-up refusal cools the login, and its
   *  tokens count on the login's own windows, never on a plan's share. */
  operatorRecord?(call: { login: string; model: string | null; speed?: "standard" | "fast"; usage: LoginUse | null; status: number; headers: Record<string, string>; keyId: string; tenant: string }, now: Date): Promise<void>;
}

/** A subscription login the gateway may send one provider's call on in
 *  place of the platform's API key for that provider (FOL-549, 29 Nov 2026):
 *  where the call goes and its credential. The call is admitted, priced and
 *  metered exactly as on the key: the account pays the list price from its
 *  plan, then its wallet, whichever credential carried it. */
export interface ProviderLogin {
  id: string;
  /** The whole address the provider's metered route goes to on this login
   *  (https). */
  url: string;
  /** The login's credential headers, in the exact shape that address takes. */
  headers: Record<string, string>;
  /** The address answers only a stream: a call that asked for a whole reply
   *  is sent as a stream and collected into one. */
  streamOnly: boolean;
}

/** The operator's subscription logins for providers other than Anthropic
 *  (FOL-549). Absent or null: those providers go on the platform's key. */
export interface ProviderLogins {
  /** Whether this pod holds a usable login for the provider now. Synchronous:
   *  the model catalogue and the account's route ask it on every read. */
  has(provider: string): boolean;
  /** A login with room for this model (a key keeps to one while it has
   *  room), or null: none here, and the call goes on the key if there is one. */
  pick(provider: string, model: string, keyId: string, now: Date): Promise<ProviderLogin | null>;
  /** What came back on a login: the provider's status and its headers
   *  (lower-cased names), so a used-up or refused login is set aside. */
  /** Whether any login that is not set aside could serve `model`, resting
   *  or not: a passing "come back" only where waiting can help. */
  serves?(provider: string, model: string): Promise<boolean>;
  record(provider: string, login: string, status: number, headers: Record<string, string>, now: Date): Promise<void>;
}

/** A one-time import the platform runs at boot (boot.ts importOnce). */
export interface BootImport {
  label: string;
  run: () => Promise<string | null>;
}

/** One refusal for paid work across the API (owner, 16 Dec 2026). */
export type CreditError = {
  type: "credits_empty" | "subscription_credit_used";
  message: string;
  needs: { balance: "credits" | "subscription_credit"; name?: string };
  /** On one wallet: without `subscription_credit`, and to who may see the
   *  organization's money alone. */
  balances?: { credits: number; subscription_credit?: number | null };
  /** Not on one wallet. */
  plan_adds?: { credits: number; subscription_credit: number } | null;
  top_up_url: string;
  /** One wallet: the same facts as GET /v1/usage's `wallet`, to who may see
   *  the organization's money; to any other caller, who pays now and when a
   *  full limit comes back. */
  wallet?: OneWallet;
  walletState?: WalletState;
};

/** One wallet, without figures: for a caller limited to some projects. */
export interface WalletState {
  paidFrom: OneWallet["paidFrom"];
  limitReached: OneWallet["limitReached"];
  /** When the full limit comes back; null: none is full, or the plan ends. */
  resetsAt: string | null;
  /** The weekly limit's next reset, full or not; null without a subscription. */
  weekResetsAt: string | null;
  /** Whether a bigger plan is on sale to this organization. */
  biggerPlan: boolean;
  /** Top-ups owe more than the subscription can carry now, so new work is
   *  refused; a top-up starts it again. Absent in a used-up week whose next one
   *  carries the debt (`resetsAt` says when), and within an allowed overdraft. */
  debtStops?: true;
}

/** `unsaid`: the line did not reach the person, so its day is free again. */
export interface LowCreditsNotice { text: string; unsaid(): Promise<void> }

export interface Billing {
  creditError?(tenant: string, name?: string, claude?: boolean, /** `name` is a run's own (a flow's), so never read as a tool's. */ run?: boolean): Promise<CreditError>;
  /** One sentence for a person whose credits are running low, or null. Asked
   *  after a platform tool ran; it answers at most once a day per
   *  organization, so asking claims the day (owner, 22 Dec 2026). `amount`
   *  false: a key that may not read the balance gets no figure. */
  lowCreditsNotice?(tenant: string, amount: boolean): Promise<LowCreditsNotice | null>;
  /** True when this install charges for runs (FOLDRUN_BILLING=1). */
  enabled(): boolean;

  // ---- price
  /** The prices in force now, to stamp on a run as it is admitted (and on
   *  an account pod or an assistant job as it starts), so it is charged at
   *  what it started under (30 Oct 2026). null where nothing is priced. */
  /** With a team: its run's payer rule stamped too (S8: a cloud payer's run
   *  is the top-ups', CLAUDE_ONLY_KEY 1, whatever the switch says). */
  priceSnapshot?(tenant?: string): PriceSnapshot | null;
  /** What a run's meter is charged, with any legs the operator waived, at
   *  the run's own snapshot when it has one (else the live prices).
   *  Pure and synchronous: core asks it for every run it lists. */
  price(meter: RunMeter | number, waive?: OperatorWaive | null, snapshot?: PriceSnapshot | null): PriceParts;
  /** One step's share of its run's charge, before normalising: what its
   *  tokens and seconds list at, without the per-run fee or floor. */
  stepWeight(tokenCostUsd: number, computeSecs: number, snapshot?: PriceSnapshot | null): number;
  /** What a quantity of usage lists at (no per-run fee or floor). */
  listPrice(q: UsageQuantity): { modelUsd: number; computeUsd: number };
  /** foldrun's models: one model's entry on the platform's price list
   *  (model-gateway.ts), or null where it has none — then the gateway
   *  refuses the call. Synchronous: the hosted build keeps the list in
   *  memory. Absent (an install without billing): nothing is priced, so
   *  nothing runs on the platform's keys. */
  modelPrice?(provider: string, model: string): ModelPrice | null;
  /** Platform tools (FOL-313): what one server-tool call costs the account
   *  (USD, per call: web_search, web_fetch; web_browse is the console's
   *  price per browser-minute × the most minutes a call may hold the
   *  browser, one at least), set by the operator in the console
   *  (pricing.tool_*). Absent (an install without billing): tool calls are
   *  not recorded or charged. */
  toolPrice?(tool: "web_search" | "web_fetch" | "web_browse" | "docs_read"): number;
  /** USD per generated file. Null means unavailable. Without this hook generation is free. */
  generatePrice?(format: string): number | null;
  /** extract (FOL-569): USD per page read, per scanned page (read by OCR)
   *  and per minute of audio or video, the console's
   *  pricing.tool_extract_page / _scanned_page / _media_minute. A unit the
   *  operator has not set is null, and a file that needs it is not for sale
   *  (no price in code, owner LOCK 27 Nov 2026). Absent (an install without
   *  billing): extraction is not recorded or charged. */
  extractPrices?(): ExtractPrices;
  /** trigger: websocket (FOL-686): USD per connection-hour a held connection
   *  costs the account, the console's pricing.trigger_socket_hour; null while
   *  the operator has not set it — then the trigger is not for sale and no
   *  connection is opened. Absent (an install without billing): held free. */
  socketHourPrice?(): number | null;
  /** One slice of a held connection on the ledger at that price, once per
   *  connection and slice start; null when nothing is charged. */
  socketSession?(tenant: string, session: SocketSession): Promise<LedgerEntry | null>;
  /** foldrun's models: charge the calls the model gateway recorded
   *  (model_usage) into the ledger — claimed under a key, one line per run
   *  or host job, idempotent, and claims whose line never landed written
   *  again (unless `recover` is false). One worker at a time
   *  (settle-turns.ts); `held` throws when it is no longer the only one.
   *  `more`: it stopped at its time with work left. Absent: an install that
   *  bills nothing has nothing to settle. */
  refundTries?(tenant: string, run: import("../../foldrun-core/src/store.ts").RunRecord): Promise<boolean>;
  settleModelCalls?(opts?: { recover?: boolean; held?: (ask?: boolean) => Promise<unknown> }): Promise<{ lines: number; calls: number; more?: boolean }>;
  /** The quick half of that sweep (FOL-741): only the calls a plan covered, charged within a minute so a plan's line
   *  and allowance are not five minutes behind the call. Same claim and line as the full sweep, only earlier; what
   *  it leaves (wallet calls, open calls, a run that has either) is the full sweep's. Absent: nothing runs early. */
  settleCoveredCalls?(opts?: { held?: (ask?: boolean) => Promise<unknown> }): Promise<{ lines: number; calls: number }>;
  /** foldrun's models: the price list as an account pays it (the margin
   *  in force applied), for its Settings page and the API. Absent or empty:
   *  nothing is priced. */
  modelPriceList?(): CustomerModelPrice[];
  /** Look for new Claude models on Anthropic's own list, when it is time to
   *  (the gateway asks every half hour). Absent: models are priced by hand. */
  discoverModels?(): Promise<void>;
  /** foldrun's models: what an amount at the price list is charged at now
   *  (today's spend and the daily cap, in what the account pays). */
  modelChargeOf?(costUsd: number): number;

  /** The operator's Claude logins as a pool (LoginPool). Absent or null:
   *  the gateway's single login. */
  loginPool?(): LoginPool | null;
  /** The operator's subscription logins for other providers (ProviderLogins,
   *  FOL-549). Absent or null: the platform's keys alone. */
  providerLogins?(): ProviderLogins | null;

  // ---- admission
  /** Throws when the account cannot pay for what is about to run. */
  assertFunds(tenant: string, hold?: number | FundsHold): Promise<void>;
  /** The account's credit balance in dollars; `on` is the open transaction. */
  balanceUsd(tenant: string, on?: Db): Promise<number>;
  /** Spendable credits, including unexpired grants. */
  boughtBalanceUsd?(tenant: string): Promise<number>;
  /** Spendable credits available to credits-only models and tools. */
  toppedUpUsd?(tenant: string): Promise<number>;
  /** One wallet: what the subscription's credits may still pay for anything
   *  but Claude, beside `toppedUpUsd`; 0 for any other organization. `limit`,
   *  with nothing left: which limit is reached and when it resets. */
  subscriptionLeft?(tenant: string): Promise<{ usd: number; limit?: string; comesBack?: boolean }>;
  /** Write a charge that is not a Claude call, paid from the subscription's
   *  credits first on one wallet, then top-up; `topUpOnlyUsd` of it from
   *  top-up alone. The line as written, null when it is there already.
   *  Absent: the ledger's own append. */
  appendCharge?(tenant: string, entry: LedgerEntry, opts?: { topUpOnlyUsd?: number; worked?: { usd: number; from: string; to?: string }[]; startedAt?: string }): Promise<LedgerEntry | null>;
  /** Whether `usd` more (charged, at the margin) of a wallet-only model fits:
   *  the top-ups less what is already held on them, and the account's
   *  pay-as-you-go monthly limit if it set one. Null: it fits. Asked under
   *  the account's plan lock (model-gateway.ts admitCall). `finish`: the
   *  call is a running step's, which may go a set amount below zero. */
  walletOnlyRoom?(tenant: string, usd: number, what?: "tool" | "run" | "payg" | "claude", opts?: { finish?: boolean }): Promise<{ status: number; code: string; message: string } | null>;
  /** Whether a run may start another step (FOL-445): refused once the
   *  organization's credits are spent, `owedUsd` being what this run has used
   *  and not been charged, `startedAt` when it began. Null: it may. The step already running finishes
   *  (`walletOnlyRoom`'s `finish`). Absent: no such rule. */
  stepRefusal?(tenant: string, owedUsd: number, startedAt?: string): Promise<string | null>;
  /** Whether the account may store `addBytes` more now (FOL-784): once plan
   *  credit pays Claude only, storage past the plan is the top-ups', and a
   *  new upload waits while they cannot pay another day of what is stored
   *  (nothing stored is ever removed for money). Null: it may. Absent: no
   *  such rule. */
  storageRoom?(tenant: string, addBytes?: number): Promise<{ status: number; code: string; message: string } | null>;
  /** Plan credit pays Claude only (owner, 8 and 10 Dec 2026; FOL-753 M3):
   *  foldrun's tools, code_run and compute are paid from top-ups alone.
   *  Absent or false: the older rule. */
  planClaudeOnly?(): boolean;
  /** The payer rule a piece of work was admitted under (FOL-784), read off
   *  its price snapshot (a run's `pricing`, a pod's stamp): true, plan credit
   *  pays Claude only for it; false, the older rule. A snapshot from a
   *  release before the rule was stamped reads false (the switch was off
   *  then); no snapshot, the rule now. Absent or undefined: no such rule. */
  claudeOnlyAt?(pricing: PriceSnapshot | null | undefined): boolean | undefined;
  /** What an account pod's session of this size and length would be charged
   *  (FOL-784), at its own price snapshot: the amount an interval of it is
   *  held at from top-ups before it is opened or kept. Null: not priced. */
  podSessionUsd?(tenant: string, session: PodSession): Promise<number | null>;
  /** Stamp a charge paid from credits so historical grants cannot fund it. */
  boughtOnlyLine?(e: LedgerEntry): boolean;
  /** Subscription credit for direct Claude messages (PlanCover), or null
   *  when no plan covers it — the wallet then, as always. Absent: no plans. */
  planCover?(tenant: string, provider: string, incoming?: { model: string; estimateUsd: number; pooled?: true }): Promise<PlanCover | null>;
  /** What Claude is sold on to this organization now, read fresh:
   *  "credits"  a live period sold in credits: subscription credits pay it
   *             on the Claude logins alone, top-up elsewhere;
   *  "top-up"   no period, one wallet on sale: top-up pays, never a login;
   *  "old"      any other, as before. Absent: old. */
  claudeTerms?(tenant: string): Promise<ClaudeTerms>;
  /** Does one wallet apply to this organization: a live period sold in
   *  credits, or one wallet on sale? Absent: no. */
  oneWallet?(tenant: string): Promise<boolean>;
  /** Does this account's subscription pay for this model on foldrun's keys
   *  now — a live plan, its provider in plans.auto_providers, and not a
   *  model the plan leaves out (Fable on Pro)? What the model catalogue
   *  shows (GET /v1/organization/model); the gateway still decides each call.
   *  Absent: no plans, so none. */
  coveredModel?(tenant: string, provider: string, model: string, via?: "steps" | "api"): Promise<boolean>;
  /** Direct Messages requests per minute across all organization keys. Zero disables the limit. */
  gatewayOrgLimits?(tenant: string): Promise<{ rpm: number; concurrency?: number }>;
  /** The plan the account holds now ("pro", "max"), or null (15 Nov 2026):
   *  what a per-plan default asks (model-choice.ts). Absent: no plans. */
  livePlan?(tenant: string): Promise<string | null>;
  /** Does the account's live plan (or, with none, the wallet-only column)
   *  include Fable models now? One switch every Fable decision reads (plan
   *  limits slice 7, `fable_models`; off, the size's own: Max). Throws when
   *  the plan cannot be read. Absent: no plans, so nothing is held back. */
  fableIncluded?(tenant: string): Promise<boolean>;
  /** Every account that holds a live plan now (16 Nov 2026): the accounts
   *  whose runs go on their Claude subscription when they bring no model key
   *  (model-choice.ts onSubscription). The runner asks synchronously, so this
   *  is read in the background with the model choices. Absent: no plans. */
  livePlanTenants?(): Promise<string[]>;
  /** The plan limits that hold the account (FOL-713 step 6, plan-limits.ts):
   *  its column of the console's figures, every column, and the upgrade per
   *  limit, and whether it is exempt (the platform's own, one the operator
   *  charges nothing). null: an install that sells nothing. `enforcing`: a
   *  door that may refuse asks, so with limits off no plan is read. `fresh` skips any kept
   *  copy of the plan, for a write a limit can refuse. A read that fails
   *  throws, never "no plan". Absent: no plans, nothing limited. */
  trustLimits?(tenant: string, on?: Db): Promise<TrustLimits | null>;
  planLimits?(tenant: string, opts?: { fresh?: boolean; enforcing?: boolean; only?: "schedule_min_minutes" }): Promise<import("./plan-limits.ts").PlanLimitsAnswer | null>;
  /** The rates in force (see MeterRates). Absent: nothing is priced. */
  meterRates?(): MeterRates;
  /** The account's credits as the Usage page shows them. Absent: none. */
  accountCredits?(tenant: string): Promise<AccountCredits | null>;
  /** The few figures a status line shows (GET /v1/usage's line), read
   *  without the ledger: the plan, the wallet's total (an overdraft
   *  included), the allowance's windows, room, and whether pay as you go
   *  would pay now. Null: a live plan whose allowance was not read. */
  walletLine?(tenant: string): Promise<{
    plan: string | null;
    totalUsd: number;
    windows: { name: "week" | "month"; usedPct: number | null; resetsAt: string; capped?: boolean }[];
    creditSet: boolean;
    room: boolean | null;
    payg: boolean;
    /** The plan's subscription credit, a balance of its own beside totalUsd. */
    credit?: { usd: number; leftUsd: number; endsAt: string };
    topUpUrl?: string;
    /** One wallet (see OneWallet); absent on the old terms. */
    wallet?: OneWallet;
    /** A limit is full and top-up pays: one sentence without figures, and an
     *  id that lasts until the limit resets, so a reader says it once. */
    notice?: { id: string; text: string };
  } | null>;
  /** One wallet's facts, or null where it does not apply. */
  walletFacts?(tenant: string): Promise<WalletFacts | null>;
  /** Prices from this organization's subscription credits, or null. */
  subscriberPrices?(tenant: string): Promise<SubscriberPrices | null>;
  /** The public catalogue of plans and rates. Absent: nothing is sold. */
  catalogue?(): PricingCatalogue;

  /** What the account was charged and what it cost, from the ledger. */
  ledgerTotals(tenant: string): Promise<LedgerTotals>;

  // ---- the operator's levers on one customer
  plan(tenant: string): Promise<OperatorPlan | null>;
  /** The most one step may hold on an account whose plan says nothing of
   *  it — none placed yet, or one placed by hand without step figures
   *  (FOL-100, 5 Nov 2026). The hosted build answers the smallest plan's
   *  per-step maximum, so an account that has not chosen a plan cannot ask
   *  for a step no plan allows. Absent (an install without billing): no
   *  default — the install's FOLDRUN_STEP_MAX_* and the largest node
   *  (FOLDRUN_NODE_MAX_MEMORY_GIB) are the only limits. */
  stepMaxDefault?(): Pick<OperatorPlan, "stepVcpu" | "stepMemGiB" | "stepDiskGiB"> | null;
  /** `pricing`: the work's price snapshot (a run's admission), so a plan's
   *  cover is decided by the payer rule it was admitted under (FOL-784). */
  waive(tenant: string, pricing?: PriceSnapshot | null): Promise<OperatorWaive | null>;
  planStanding(tenant: string): Promise<PlanStanding | null>;
  /** Whether the account may start new paid work now (entitlement.ts). A
   *  build without it is a self-hosted one: exempt. `fresh` skips any kept
   *  copy — for admission, where a plan that just ended must be seen.
   *  `renew`: a plan whose period is over and set to renew is renewed first;
   *  never asked with a lock or a transaction held. */
  entitlement?(tenant: string, opts?: { fresh?: boolean; door?: "run" | "model"; renew?: boolean }): Promise<Entitlement>;
  /** The account's extra usage in its current period, or null without a
   *  live subscription. */
  extraUsage?(tenant: string): Promise<ExtraUsage | null>;
  /** Whether the wallet and monthly limit cover another `usd` beside holds.
   *  Null: it fits. Asked under the account's plan lock. */
  /** `wallet`: the caller admitted the account as wallet-only — refused if
   *  it no longer is. `grace`: a run on its finishing allowance past zero —
   *  past the money, never the limit. `startUsd`: the least free room to
   *  start. `usage`: extraUsage() as the caller just read it under the same
   *  lock — judged on that, not read again (absent: read here). */
  extraUsageRoom?(tenant: string, usd: number, opts?: { grace?: boolean; wallet?: boolean; startUsd?: number; usage?: ExtraUsage | null }): Promise<{ status: number; code: string; message: string } | null>;

  // ---- after a run's cost is written
  /** An account pod's session (search, browser) ended: its line on the
   *  ledger, once, or null when nothing is charged. */
  podSession(tenant: string, session: PodSession): Promise<LedgerEntry | null>;
  /** A charge landed (`usd` negative for a charge): the wallet may top up or
   *  warn now. Never throws. */
  afterCharge(tenant: string, charge: { usd: number } | null | false): Promise<unknown>;

  // ---- the worker's sweeps, under the housekeeping lease
  /** Hourly, per account: the wallet guard, dunning, plan renewal. Logs its
   *  own lines and returns the guard's outcome for the summary line ("" when
   *  the guard itself failed). */
  hourly(tenant: string): Promise<string>;
  /** Once a day, per account: the daily lines and expired credit. */
  daily(tenant: string, storageBytes: number): Promise<void>;
  /** One-time imports of billing files into the database. */
  bootImports(): BootImport[];

  // ---- what the dashboard and sign-up show
  /** Credits a new hosted account starts with; 0 where none are given. */
  trialCredits(): number;
  /** Return the USD actually granted for this verified owner, zero if disabled or already claimed. */
  grantWelcome(tenant: string, email: string, on?: Db): Promise<number>;
  /** Give a new account its trial credit, once. */
  grantTrial(tenant: string): Promise<boolean>;
  /** Paid sign-up as the hosted business sees it (7 Nov 2026, the sign-up
   *  switches): signup.paid as the operator set it, why it cannot admit
   *  anyone now when it cannot (payments not ready, nothing purchasable, the
   *  paid flow not built), and the plans the catalogue marks purchasable,
   *  for the public. Synchronous: settings and the catalogue are in memory.
   *  Absent: there is no paid sign-up — foldrun's hosted build no longer
   *  offers one (FOL-396, the old platform plans removed). */
  signupOffer?(): SignupOffer;
  /** Where mail about the account goes when no owner can be found: the
   *  wallet's warning address, else the account's `notify:` email. */
  contactEmail(tenant: string): Promise<string | null>;

  // ---- an account's end (28 Oct 2026)
  /** The owner asked to close the account: stop what would bill it again —
   *  a plan's renewal. What was done, for the record; throws when it could
   *  not be done (the close itself still stands). */
  accountClosing(tenant: string, by: string): Promise<{ subscription?: string; outcome: string }>;
  /** The account is about to be deleted, before anything of it is
   *  destroyed: whatever would bill it again stops — its plan ends now, no
   *  renewal, no card charge, nothing new written to its wallet (FOL-582).
   *  Returns what was done, for the record; throws when it could not be
   *  done, and the delete stops there (it can be run again). Absent:
   *  nothing bills an account here. */
  accountDeleting?(tenant: string): Promise<string | null>;
  /** The account is being deleted: erase what billing keeps that names a
   *  person. The ledger stays (tenant-delete.ts says why). */
  accountDeleted(tenant: string): Promise<void>;
  /** Whether billing keeps records under a deleted account's name that its next
   *  owner would read or inherit: ledger lines, metered calls, a plan, the
   *  wallet's card, invoice details or mail address. Such a name is not given
   *  out. On `on`: the sign-up's transaction. Absent: no name does. */
  nameKeepsRecords?(tenant: string, on?: Db): Promise<boolean>;
}

/** An install without foldrun's billing: nothing charged, nothing held. */
export const freeBilling: Billing = {
  enabled: () => false,
  // Without billing a run costs what its model tokens cost: no margin, no
  // fee, nothing for the machine it ran on — the install's own.
  price(meter, waive) {
    const m = asMeter(meter);
    const model = waive?.models || !(m.tokenCostUsd > 0) ? 0 : micro(m.tokenCostUsd);
    return { totalUsd: model, modelUsd: model, computeUsd: 0, networkUsd: 0 };
  },
  stepWeight: (tokenCostUsd) => tokenCostUsd,
  listPrice: (q) => ({ modelUsd: micro(q.tokenCostUsd), computeUsd: 0 }),
  assertFunds: async () => {},
  balanceUsd: async () => 0,
  // Without billing the ledger holds run costs at list price: what was
  // spent, nothing owed, no balance.
  async ledgerTotals(tenant) {
    // Loaded when asked: ledger.ts prices a run through this door.
    const { readLedger } = await import("./ledger.ts");
    let spent = 0;
    for (const e of await readLedger(tenant)) if (e.kind === "run") spent += -e.usd;
    const r = Math.round(spent * 1e6) / 1e6;
    return { balanceUsd: 0, chargedUsd: r };
  },
  plan: async () => null,
  waive: async () => null,
  planStanding: async () => null,
  // A self-hosted install sells no subscriptions: nothing here refuses work.
  entitlement: async () => ({ kind: "exempt", reason: "self-hosted" }),
  afterCharge: async () => null,
  podSession: async () => null,
  hourly: async () => "off",
  daily: async () => {},
  bootImports: () => [],
  trialCredits: () => 0,
  grantWelcome: async () => 0,
  grantTrial: async () => false,
  contactEmail: async (tenant) => accountNotifyEmail(tenant),
  accountClosing: async () => ({ outcome: "nothing billed here" }),
  accountDeleted: async () => {},
};

/** The email in the account AGENTS.md's `notify:`, if it names one. */
export function accountNotifyEmail(tenant: string): string | null {
  try {
    const raw = configMatter(fs.readFileSync(path.join(accountDir(tenant), "AGENTS.md"), "utf8")).data
      ?.notify as unknown;
    if (typeof raw === "string" && raw.includes("@") && !raw.includes("/")) return raw;
    if (raw && typeof raw === "object" && typeof (raw as { email?: string }).email === "string") {
      return (raw as { email: string }).email;
    }
  } catch {
    // no account AGENTS.md is normal
  }
  return null;
}

/** The billing this install carries: the hosted one where the image has it. */
export function billing(): Billing {
  return hosted ?? freeBilling;
}
