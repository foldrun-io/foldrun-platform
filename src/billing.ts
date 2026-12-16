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
import { readLedger, asMeter, micro, type RunMeter, type LedgerEntry } from "./ledger.ts";
import type { PriceSnapshot, RunRecord } from "../../foldrun-core/src/store.ts";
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
   *  paid Claude only (billing.plan_claude_only on) and the slice is the
   *  top-ups'; false, the older rule. Absent: the rule now. */
  claudeOnly?: boolean;
}

/** The two pots of an account's balance, USD (credits.ts). */
export interface CreditPots {
  planUsd: number;
  boughtUsd: number;
}

/** What a plan promises, as a customer or a public page reads it. The
 *  anti-abuse run cap is deliberately not here. */
export interface PlanTerms {
  id: string;
  name: string;
  feeUsd: number;
  creditsPerMonth: number;
  rollover: boolean;
  /** Most credits a rollover keeps: twice the monthly amount; 0 without. */
  rolloverCapCredits: number;
  storageGb: number;
  computeAtOnce: { vcpu: number; memGiB: number };
  lane: "normal" | "fast";
  /** Whether plan credits pay for tokens on foldrun's models: true once one
   *  wallet is on (FOL-384), false before. */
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
export interface AccountCredits {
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
 *  Max), as the public reads it. Every figure is the operator's console
 *  setting at `version`; a size whose price is not set is not listed. */
export interface SubscriptionTerms {
  id: "starter" | "pro" | "max";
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
  upgradeTo: "starter" | "pro" | "max" | null;
  /** The plan's limits (FOL-713 step 6, plan-limits.ts), each the console's
   *  figure; absent while plan limits are not switched on. */
  limits?: Partial<Record<import("./plan-limits.ts").PlanLimitName, import("./plan-limits.ts").PlanLimitValue>>;
}

/** The public catalogue: everything foldrun.io and foldrun.ir show. */
export interface PricingCatalogue {
  /** The operator-settings version the figures were read at. */
  version: number;
  creditUsd: number;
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
  models: { margin: number; providers: string[]; soon: string[]; prices: CustomerModelPrice[] };
}

/** extract's prices (FOL-569), USD per unit; null: not set in the console, not for sale. */
export interface ExtractPrices {
  pageUsd: number | null;
  scannedPageUsd: number | null;
  mediaMinuteUsd: number | null;
}

export interface OperatorPlan {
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
export type PlanCover = { kind: "covered" } | { kind: "wallet"; creditUsed?: true } | { kind: "refused"; message: string; final?: true; creditUsed?: true } | { kind: "unreadable" };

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
/** One hold's funding as a door sees it (FOL-713 B3). */
export interface HoldFunding {
  hold: string;
  gen: number;
  planPart: number;
  boughtPart: number;
  boughtOnly: boolean;
  state: "open" | "closed" | "landed" | "void";
  billableUsd: number | null;
}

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
  | { kind: "unreadable" }
  /** FOL-713 B3: the account's money is on the plan pot and the doors that
   *  fund work from it are not all open yet; new paid work waits (409). */
  | { kind: "held"; code: string; message: string };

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
  /** `pot` on a pick (FOL-713 B3c): the account's money is on the plan pot —
   *  the call is metered as an `extra` one is, its hold funded on the pot,
   *  and nothing goes on the account's share. */
  /** A retry with `extraHeld` already has the wallet funds reserved (owner, 16 Dec 2026). */
  pick(who: LoginCaller, model: string | null, now: Date, metered?: boolean, extraHeld?: boolean): Promise<{ login: string; token: string; extra?: string; creditUsed?: true; pot?: true } | { refuse: { status: number; message: string; creditUsed?: true; wallet?: boolean; supply?: boolean; code?: string; freeAt?: number; pot?: true } }>;
  /** What came back: `usage` when the reply reported it, the provider's
   *  status, and its rate-limit headers (lower-cased names). */
  /** `extra`: the call was metered and paid from the wallet (extra usage),
   *  so it is the login's to carry, not the plan's share (16 Nov 2026). */
  /** `streamed`: the reply came as a stream (text/event-stream). A streamed
   *  reply with no output answered nothing; a non-streamed one may be a cache
   *  pre-warm (max_tokens: 0, which Anthropic refuses on a stream). Optional:
   *  a pool that is not told counts as before. */
  /** `meter`: the meter row (model_usage id) the call was metered on, kept
   *  with the call's record (FOL-713 B3c: the report reads what it drew). */
  record(who: LoginCaller, call: { login: string; model: string | null; speed?: "standard" | "fast"; usage: LoginUse | null; status: number; headers: Record<string, string>; extra?: boolean; streamed?: boolean; meter?: string }, now: Date): Promise<void>;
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
  balances: { credits: number; subscription_credit: number | null };
  plan_adds: { credits: number; subscription_credit: number } | null;
  top_up_url: string;
};

export interface Billing {
  creditError?(tenant: string, name?: string, claude?: boolean): Promise<CreditError>;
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
   *  again. Run every few minutes under the housekeeping lease. Absent: an
   *  install that bills nothing has nothing to settle. */
  settleModelCalls?(): Promise<{ lines: number; calls: number }>;
  /** The quick half of that sweep (FOL-741): only the calls a plan covered, charged within a minute so a plan's line
   *  and allowance are not five minutes behind the call. Same claim and line as the full sweep, only earlier; what
   *  it leaves (wallet calls, open calls, a run that has either) is the full sweep's. Absent: nothing runs early. */
  settleCoveredCalls?(): Promise<{ lines: number; calls: number }>;
  /** foldrun's models: the price list as an account pays it (the margin
   *  in force applied), for its Settings page and the API. Absent or empty:
   *  nothing is priced. */
  modelPriceList?(): CustomerModelPrice[];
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
  /** The part of the balance that is BOUGHT credit (7 Nov 2026, FOL-125):
   *  what pays for tokens on foldrun's models — plan credit never does. It
   *  can be negative (a run finishing past zero). Absent: the install has
   *  one pot, and the total is what the gateway asks. */
  boughtBalanceUsd?(tenant: string): Promise<number>;
  /** What the account's wallet TOP-UPS hold now (bought credit: top-ups and
   *  money handed over), never a plan's credit — even once one wallet is on
   *  (boughtBalanceUsd is then the whole wallet). What pays a wallet-only
   *  model (wallet-only.ts, owner 10 Dec 2026). Can be negative. Absent: the
   *  install has one pot, and boughtBalanceUsd/balanceUsd is asked. */
  toppedUpUsd?(tenant: string): Promise<number>;
  /** Whether `usd` more (charged, at the margin) of a wallet-only model fits:
   *  the top-ups less what is already held on them, and the account's
   *  pay-as-you-go monthly limit if it set one. Null: it fits. Asked under
   *  the account's plan lock (model-gateway.ts admitCall). */
  walletOnlyRoom?(tenant: string, usd: number, what?: "tool" | "run" | "payg"): Promise<{ status: number; code: string; message: string } | null>;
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
  /** One wallet pays tokens and compute (FOL-384, owner 27 Nov 2026): when
   *  true, each new debit is stamped `any` (ledger.ts stampBucket) and a
   *  plan's credit pays its tokens too. Absent or false: no stamp. */
  oneWallet?(): boolean;
  /** A debit that only top-up (bought) credit may pay, whatever the plan
   *  pot holds (owner, 8 and 10 Dec 2026: plan credit pays Claude only;
   *  FOL-753 M3): stampBucket writes `bucket: "bought"` on it. Absent: no
   *  such rule (the public edition has one pot). */
  boughtOnlyLine?(e: LedgerEntry): boolean;
  /** FOL-713 (rollover B): work out what each line about to be written
   *  draws from the pots, and the pots after it, onto the lines
   *  (`draw`, `pots`). Called under the account's ledger lock, after the
   *  lines are ordered, before they are inserted (ledger.ts appendLocked):
   *  `tail.pots` is the snapshot after the last line, or null when the book
   *  must be replayed (`tail.book()`). Absent: lines carry no pots. */
  drawLines?(tenant: string, lines: import("./ledger.ts").LedgerEntry[], tail: import("./ledger.ts").LedgerTail): Promise<void> | void;
  /** FOL-713 B3: how a switched account's hold is funded, each on the
   *  door's own transaction `t` under the account's ledger lock (lock
   *  order: the account's admission locks, then the ledger). `fundHold`
   *  admits (plan first while live; bought only when `boughtMayPay` and up
   *  to what is free) or refuses; `resizeHold` puts a metered cost in place
   *  of the estimate; `closeHold` freezes what the customer is charged and
   *  its split; `voidHold` ends a hold that charged nothing; `landHolds`
   *  writes their one keyed line with exactly that split. Absent: the
   *  edition keeps no pot. */
  fundHold?(t: Db, tenant: string, hold: string, amount: number, o: { boughtOnly?: boolean; boughtMayPay: boolean }): Promise<{ funding: HoldFunding } | { refused: "plan" | "bought" }>;
  resizeHold?(t: Db, tenant: string, hold: string, amount: number): Promise<HoldFunding | null>;
  closeHold?(t: Db, tenant: string, hold: string, billableUsd: number): Promise<HoldFunding | null>;
  voidHold?(t: Db, tenant: string, hold: string): Promise<HoldFunding | null>;
  landHolds?(t: Db, tenant: string, holds: readonly string[], line: import("./ledger.ts").LedgerEntry): Promise<import("./ledger.ts").LedgerEntry[] | null>;
  /** FOL-713 B3b: a switched account's run funded step by step — core's
   *  step execution hooks (foldrun-core platform.ts stepAdmit, stepAttempted,
   *  stepClosed), answered for every account; nothing for an unswitched one. */
  stepAdmit?(ask: Parameters<NonNullable<import("../../foldrun-core/src/platform.ts").PlatformHooks["stepAdmit"]>>[0]): Promise<string | null>;
  stepAttempted?(ask: Parameters<NonNullable<import("../../foldrun-core/src/platform.ts").PlatformHooks["stepAttempted"]>>[0]): Promise<void>;
  stepClosed?(ask: Parameters<NonNullable<import("../../foldrun-core/src/platform.ts").PlatformHooks["stepClosed"]>>[0]): Promise<void>;
  /** FOL-713 B3b-3: settle a finished run whose money is the plan pot's (its
   *  executions were funded step by step, or the account is switched): in
   *  one transaction under the account's ledger lock, close what core left
   *  open, write the run's one final line (a zero included) and land every
   *  hold it charges. `{ entry }`: this run is the pot's (entry null: its
   *  final line was there already). null: not the pot's — recordRunCost
   *  settles it as before. `run` null: the record is gone; what the
   *  executions stored is charged. Throws when it must wait (a close in a
   *  renewal gap) or failed; the caller retries and marks it unsettled. */
  settleRun?(tenant: string, workspace: string, runId: string, run: RunRecord | null): Promise<{ entry: LedgerEntry | null } | null>;
  /** FOL-713 B3b-3: whether this run's money is the pot's and its final line
   *  is not written yet: its reservation stays held until it is (a stop of a
   *  driven run, the hourly sweep), and its claim stays with its driver. */
  runOwed?(tenant: string, runId: string): Promise<boolean>;
  /** FOL-713 B3b-3: every run of the account whose pot settlement is owed
   *  (an execution recorded, no final line): the hourly redrive settles
   *  those no worker holds. */
  owedRuns?(tenant: string): Promise<{ runId: string; workspace: string }[]>;
  /** FOL-713 B3b-4: a new run's admission on reserveAdmission's transaction
   *  (the account's admission locks held). True: the reservation `rsvId` is
   *  funded on the plan pot at `expectedUsd` and the run is the pot's from
   *  here (assertFunds is not asked); false: not the pot's — assertFunds
   *  as before. Throws the door's refusal (402) when it cannot be funded. */
  fundRun?(t: Db, tenant: string, rsvId: string, expectedUsd: number, facts?: { walletOnly: boolean; waived: unknown }): Promise<{ fundedUsd: number } | false>;
  /** FOL-713 B3b-4c: what fundRun reads through the pool, read before the
   *  admission's transaction takes its connection. */
  runAdmissionFacts?(tenant: string): Promise<{ walletOnly: boolean; waived: unknown }>;
  /** FOL-713 B3b-4: a run admitted that no worker ever saw ends with nothing
   *  charged, on the caller's transaction: its keyed zero line (`run:<id>`,
   *  or `reservation:<rsvId>:void` with no run), its holds void and its
   *  reservation row deleted together. `not-pot`: the caller lets the hold
   *  go as before; `bound`: an unbound hold asked about is bound by now;
   *  `ran`: the run recorded an execution, or has a job a worker may own
   *  (unless the caller is that worker: `owner`) — its settlement owns the
   *  hold, and the caller leaves the run alone. */
  abortAdmission?(t: Db, tenant: string, a: { rsvId: string | null; runId: string | null; workspace?: string | null; claim?: string; ifExpired?: boolean }): Promise<"aborted" | "not-pot" | "bound" | "ran">;
  /** FOL-713 B3b-4: bind a pot reservation to its run under the ledger
   *  lock; `expired` when the hourly fence ended it first (the run must not
   *  start); `not-pot`: bind as before. */
  bindAdmission?(t: Db, tenant: string, rsvId: string, runId: string): Promise<"bound" | "expired" | "not-pot">;
  /** FOL-713 B3b-4: before recovery lines a stranded queued run up and at
   *  its first dispatch: `expired` (its final line or its admission's void
   *  line is in the book, or no reservation bound to it is held) — it must
   *  not start; `live`; `not-pot`. */
  admissionLive?(tenant: string, runId: string, rsvId: string | null): Promise<"live" | "expired" | "not-pot">;
  /** FOL-713 B3b-4: whether a run's money is the plan pot's (decided at its
   *  admission): dispatch then asks the entitlement only. */
  runIsPot?(tenant: string, runId: string, on?: Db): Promise<boolean>;
  /** FOL-713 B3c: whether this account's new gateway calls are funded on the
   *  plan pot, and what that admission reads through the pool first (read
   *  before the row's transaction takes its connection). Null: not the
   *  pot's — admitCall as before; with the pot off, no query. */
  meterPot?(tenant: string): Promise<{ walletOnly: boolean; waived: unknown } | null>;
  /** FOL-713 B3c: fund a call's hold (`meter:<id>`) on the row's own
   *  transaction `t`, before its counters and the row (plan-admit, then the
   *  ledger lock). `costUsd` × `margin`: what it is held at, charged. Null: funded;
   *  else the refusal, and the transaction is rolled back. */
  fundMeter?(t: Db, tenant: string, id: string, o: { costUsd: number; margin: number; provider: string; model: string; fixed: boolean; planOnly?: boolean; /** A wallet-only model (wallet-only.ts): funded from bought credit only. */ walletOnly?: boolean; facts: { walletOnly: boolean; waived: unknown } }): Promise<{ status: number; message: string; code: string } | null>;
  /** FOL-713 B3c: before a pot call's close transaction (its row says
   *  payer_reason 'pot', whatever the switch says now): its account and the
   *  waiver, read once; null when the row is not the pot's. */
  meterCloseFacts?(id: string): Promise<{ tenant: string; waived: OperatorWaive | null } | null>;
  /** FOL-713 B3c: on the close's transaction (its ledger lock taken before
   *  the row's), after the row is written: the charge frozen on its hold at
   *  `at`, the close's one instant. Throws when the hold is missing. */
  meterClose?(t: Db, tenant: string, id: string, o: { costUsd: number; margin: number | null; provider: string; model: string; waived: unknown; at: Date }): Promise<void>;
  /** A plan's cover for a run's calls on this provider (PlanCover), or null
   *  when no plan covers it — the wallet then, as always. Absent: no plans. */
  planCover?(tenant: string, provider: string, incoming?: { model: string; estimateUsd: number; pooled?: true }): Promise<PlanCover | null>;
  /** What a plan has left now for a call on this provider, in the dollars a
   *  foldrun tool weighs (its price): the least room of its limited windows.
   *  Null: no plan covers it, or no window limits it. Throws when the plan
   *  cannot be read. code_run splits its hold at this (D10, FOL-303). */
  planRoomUsd?(tenant: string, provider: string): Promise<number | null>;
  /** Does this account's subscription pay for this model on foldrun's keys
   *  now — a live plan, its provider in plans.auto_providers, and not a
   *  model the plan leaves out (Fable on Pro)? What the model catalogue
   *  shows (GET /v1/account/model); the gateway still decides each call.
   *  Absent: no plans, so none. */
  coveredModel?(tenant: string, provider: string, model: string, via?: "steps" | "api"): Promise<boolean>;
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
  planLimits?(tenant: string, opts?: { fresh?: boolean; enforcing?: boolean }): Promise<import("./plan-limits.ts").PlanLimitsAnswer | null>;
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
  } | null>;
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
   *  copy — for admission, where a plan that just ended must be seen. */
  entitlement?(tenant: string, opts?: { fresh?: boolean; door?: "run" | "model" }): Promise<Entitlement>;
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
  /** The plan's cover for an account's compute (a run at dispatch, an
   *  account pod): like planCover, for no provider. Null: no plan. */
  computeCover?(tenant: string): Promise<PlanCover | null>;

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
