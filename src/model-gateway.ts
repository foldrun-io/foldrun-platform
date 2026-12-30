// The model gateway: the egress proxy's rules for a call on one of the
// platform's model keys ("foldrun's models", core model-supply.ts).
//
// Every call that fills a supply grant passes through here, whoever sent it —
// the SDK in a step, a translator, a script's own curl, a host job — so the
// bill is what passed through, not what a step says it spent:
//
//   1. the route must be one of the provider's model routes (metered) or a
//      free one (a model list, a token count); anything else is refused;
//   2. the key may be filled only in the provider's auth header, in its exact
//      shape — never the URL, never another header (egress-proxy.ts checks the
//      URL, this checks the headers);
//   3. the account must stand: the switch on, not refused, BOUGHT credit
//      above zero (settings.ts supplyStanding, the billing door). Plan
//      credits never pay for tokens on foldrun's models, so the balance
//      asked is the bought pot's, not the total. At zero a run that is
//      already going and has already used foldrun's models in this run may
//      finish, up to a small allowance (finishGraceUsd) — a step is not cut
//      off mid-run over money; a new run, a host job, or a run that had not
//      started on the platform's keys is refused (7 Nov 2026, FOL-125);
//   4. the model must be on the price list, with every price its provider's
//      usage can name;
//   5. the call's estimate is held against the account's day before it is
//      sent (model-usage.ts reserveCall) — no room, no call;
//   6. the reply streams back untouched while its usage is read; the row is
//      closed with what it cost, or at its estimate when no usage came back.
//
// An OpenAI-format stream is sent with stream_options.include_usage, so a
// stream always says what it used.

import { AsyncResource } from "node:async_hooks";
import { StringDecoder } from "node:string_decoder";
import { micro } from "./ledger.ts";
import { customerLimits } from "./customers.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { SUPPLY_PROVIDERS, isSupplyProvider, shapeRequest, type SupplyProvider, type SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { billing, type ClaudeTerms, type CreditError, type ExtraUsage, type PaidNotice, type PlanCover } from "./billing.ts";
import { BILLING_UNREADABLE, BILLING_UNREADABLE_MESSAGE, creditErrorFor, needsCredits, entitlementOf, noEntitlement, type Entitlement } from "./entitlement.ts";
import { databaseEnabled, withNamedLock, type HeldLock } from "./db.ts";
import { bedrockOffer, claudePoolFirst, managedBedrock, notBelow } from "./bedrock-catalogue.ts";
import { fundedRoute, type FundedRoute } from "./funded-route.ts";
import { claudeRouteOrder, paidClaudeRoutes, walletBedrockEnabled, setting, supplyStanding } from "./settings.ts";
import { supplyKey } from "./model-keys.ts";
import { batchMeterAttempt, callsOfRun, closeUntilLanded, reserveCall, touchCall, warmPromptTokens, type UsageKind, type UsageTokens } from "./model-usage.ts";
import { PROVIDER_STATE_CODE, providerStateMessage, providerStateRef } from "./gateway-body-checks.ts";
import { WALLET_ONLY_UNFUNDED, cloudPayerMark, cloudTopUpRefusal, isClaude, spendableUsd, toolTopUpRefusal, toppedUpUsd, walletOnlyProvider, walletOnlyRefusal } from "./wallet-only.ts";
import { converseUsage } from "../../foldrun-core/src/converse.ts";
import type { ServedRoute } from "../../foldrun-core/src/platform.ts";

/** One model's price on the platform's list (foldrun-admin model_prices):
 *  USD per million tokens. A cache price left null is one this model's
 *  provider never reports, or one the operator has not set. */
export interface ModelPrice {
  version: number;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
  /** The most output one call may ask for: the estimate's ceiling. */
  maxOutputTokens: number;
  /** A second rate card for a prompt over `overPromptTokens` tokens (input,
   *  cache read and cache write together), FOL-604: Claude Haiku 5.5. The
   *  whole call, output too, is priced on the card its prompt falls on. */
  over?: PromptTier;
  /** A new Claude model at its family's newest price until it has its own
   *  (hosted: new-claude.ts): for the login pool only (supplyKeyOf). */
  provisional?: true;
}

/** A longer prompt's prices, USD per million tokens. */
export interface PromptTier {
  overPromptTokens: number;
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
}

/** The one rate card a call with this many prompt tokens is priced on,
 *  as a flat price (no `over`). Anthropic's rule: up to and including the
 *  line, the first card; above it, the second. */
export function priceForPrompt(price: ModelPrice, promptTokens: number): ModelPrice {
  const { over, ...flat } = price;
  if (!over || !(promptTokens > over.overPromptTokens)) return flat;
  return { ...flat, inputPerMTok: over.inputPerMTok, outputPerMTok: over.outputPerMTok, cacheReadPerMTok: over.cacheReadPerMTok, cacheWritePerMTok: over.cacheWritePerMTok };
}

/** A price list card as top-up pays it: the console's margin on every rate. */
function soldAt(price: ModelPrice, margin: number): ModelPrice {
  const up = <T extends Pick<PromptTier, "inputPerMTok" | "outputPerMTok" | "cacheReadPerMTok" | "cacheWritePerMTok">>(r: T): T => ({ ...r, inputPerMTok: r.inputPerMTok * margin, outputPerMTok: r.outputPerMTok * margin,
    cacheReadPerMTok: r.cacheReadPerMTok === null ? null : r.cacheReadPerMTok * margin, cacheWritePerMTok: r.cacheWritePerMTok === null ? null : r.cacheWritePerMTok * margin });
  return { ...up(price), ...(price.over ? { over: up(price.over) } : {}) };
}

/** The dearer of two cards at every rate and prompt length, for a hold that
 *  either route may settle. */
function dearer(a: ModelPrice, b: ModelPrice): ModelPrice {
  const max = (x: PromptTier | ModelPrice, y: PromptTier | ModelPrice) => ({ inputPerMTok: Math.max(x.inputPerMTok, y.inputPerMTok), outputPerMTok: Math.max(x.outputPerMTok, y.outputPerMTok),
    cacheReadPerMTok: Math.max(x.cacheReadPerMTok ?? x.inputPerMTok, y.cacheReadPerMTok ?? y.inputPerMTok), cacheWritePerMTok: Math.max(x.cacheWritePerMTok ?? x.inputPerMTok, y.cacheWritePerMTok ?? y.inputPerMTok) });
  const lines = [a.over, b.over].flatMap((o) => (o ? [o.overPromptTokens] : []));
  return { ...a, ...max(a, b), ...(lines.length ? { over: { ...max(max(a, b) as PromptTier, max(a.over ?? a, b.over ?? b) as PromptTier), overPromptTokens: Math.min(...lines) } } : {}) };
}

/** The rate card to HOLD a call at before it is sent, from an upper bound
 *  on its prompt: the first card only when the bound is at or under the
 *  line, else each price at the dearer of the two — a hold is never below
 *  what the call can cost (FOL-604). A cache price null reads as the
 *  input's, as costOf charges it. */
export function priceForHold(price: ModelPrice, promptBound: number): ModelPrice {
  const { over, ...flat } = price;
  if (!over || !(promptBound > over.overPromptTokens)) return flat;
  const dearer = (a: number | null, b: number | null, ai: number, bi: number) => (a === null && b === null ? null : Math.max(a ?? ai, b ?? bi));
  return {
    ...flat,
    inputPerMTok: Math.max(flat.inputPerMTok, over.inputPerMTok),
    outputPerMTok: Math.max(flat.outputPerMTok, over.outputPerMTok),
    cacheReadPerMTok: dearer(flat.cacheReadPerMTok, over.cacheReadPerMTok, flat.inputPerMTok, over.inputPerMTok),
    cacheWritePerMTok: dearer(flat.cacheWritePerMTok, over.cacheWritePerMTok, flat.inputPerMTok, over.inputPerMTok),
  };
}

/** What the gateway needs from outside, swappable in tests. */
export interface GatewayDeps {
  price(provider: SupplyProviderName, model: string): ModelPrice | null;
  /** Spendable credits in USD. Null where nothing is billed. */
  balance(tenant: string): Promise<number | null>;
  /** What one run has been charged so far for its calls on the platform's
   *  keys (settled or not), at the margin in force, USD. */
  /** A run's model spend so far; walletOnly: only the calls the wallet
   *  paid (not a plan's). */
  runSpend(tenant: string, runId: string, walletOnly?: boolean): Promise<number>;
  /** How far past zero a run already using the platform's keys may go to
   *  finish, USD per run. Zero: a run is cut at zero like any other call. */
  finishGraceUsd(): number;
  /** The platform's key for a provider, or null where it holds none. */
  key(provider: SupplyProviderName): string | null;
  /** The one host a provider's key may go to. */
  host(provider: SupplyProviderName): string;
  /** Whether a plain-http target may carry the key: never, outside a test
   *  against a local fake. */
  plainHttp(): boolean;
  /** Subscription cover for direct Claude messages (billing().planCover), or null. */
  planCover(tenant: string, provider: string, incoming?: { model: string; estimateUsd: number; pooled?: true }): Promise<PlanCover | null>;
  /** billing().claudeTerms. */
  claudeTerms(tenant: string): Promise<ClaudeTerms>;
  /** Prompt tokens this key's recent covered calls left in the provider's cache (0: none, cold, or one still open). */
  warmPrompt(tenant: string, job: string, provider: string, model: string): Promise<number>;
  /** Runs `fn` alone among an account's plan-covered admissions (a lock
   *  across every copy of the gateway): the plan's room is read again and
   *  the call held in one step (Codex review, 20 Nov 2026). */
  planLock<T>(tenant: string, fn: (lock?: Pick<HeldLock, "live">) => Promise<T>): Promise<T>;
  /** Whether the account may start new paid work. */
  entitlement(tenant: string, door?: "model", fresh?: boolean): Promise<Entitlement>;
  /** The account's extra usage this period (limit, spent and held), or null. */
  extraUsage(tenant: string): Promise<ExtraUsage | null>;
  /** What the account's wallet top-ups hold (wallet-only.ts), null where
   *  nothing is billed: what pays a wallet-only model, never plan credit. */
  toppedUp(tenant: string): Promise<number | null>;
  /** What pays for anything but Claude (wallet-only.ts spendableUsd). */
  spendable(tenant: string): Promise<number | null>;
  /** Whether a wallet-only call's charge fits the top-ups beside what is
   *  held, and the monthly limit (billing().walletOnlyRoom). Null: it does. */
  walletOnlyRoom(tenant: string, usd: number, what?: "tool" | "run" | "payg" | "claude", opts?: { finish?: boolean }): Promise<Refusal | null>;
  /** Whether the wallet and the monthly limit cover another `usd` beside holds. */
  /** `usage`: the account's extra usage as this admission already read it
   *  under the same lock — judged on that, not read a second time. */
  extraUsageRoom(tenant: string, usd: number, opts?: { grace?: boolean; wallet?: boolean; usage?: ExtraUsage | null }): Promise<Refusal | null>;
}

/** A plan admission's lock costs a connection of its own (db withNamedLock:
 *  a pooled one could deadlock its own queries). Calls of one account wait
 *  their turn here first, so each copy of the gateway holds at most one
 *  such connection per account, and at most PLAN_LOCKS in all (Codex
 *  review, 20 Nov 2026: unbounded, they could take every database slot). */
const PLAN_LOCKS = 8;
const tenantTails = new Map<string, Promise<unknown>>();
let locksHeld = 0;
const lockWaiters: (() => void)[] = [];
async function planLockLocal<T>(tenant: string, fn: () => Promise<T>): Promise<T> {
  const before = tenantTails.get(tenant) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = before.then(() => mine);
  tenantTails.set(tenant, tail);
  try {
    await before.catch(() => {});
    // A slot is handed straight to the next waiter, never put back for
    // another to take first (Codex review).
    if (locksHeld >= PLAN_LOCKS) await new Promise<void>((r) => lockWaiters.push(r));
    else locksHeld++;
    try {
      return await fn();
    } finally {
      const next = lockWaiters.shift();
      if (next) next();
      else locksHeld--;
    }
  } finally {
    release();
    if (tenantTails.get(tenant) === tail) tenantTails.delete(tenant);
  }
}

/** One wallet call waiting for its organization's lock. */
interface WalletTurnCall<T> {
  /** The most it may charge, as extraUsageRoom judges it. */
  chargeUsd: number;
  /** Takes its hold, once there is room for it. */
  hold: () => Promise<T>;
  /** Judges it by itself, on its own reads, and takes its hold. */
  alone: () => Promise<T>;
  settle: (out: Promise<T>) => void;
}
/** Calls in one turn, so the lock is never held long. */
const TURN_CALLS = 64;
/** Holds one turn writes at once: a pooled connection each. */
const TURN_HOLDS = 4;
/** How long a turn goes on judging its calls alone before it lets others have the lock. */
const TURN_ALONE_MS = 100;
const walletTurns = new Map<string, WalletTurnCall<unknown>[]>();

/** Wallet calls of one organization judged together under its plan lock.
 *
 *  Judging one takes about ten queries, and the next call waited for all of
 *  them: an organization's calls were let in one at a time, 60 a second on
 *  the quality stack where November let in 190 (25 Dec 2026). Those that
 *  arrive while a turn waits for the lock now join it: the money is read
 *  once, for the sum of what they may charge, and where the sum fits each of
 *  them does. Where it does not, each is judged alone, in order, as before.
 *
 *  Nothing is judged on an older read: a turn takes no more calls once it has
 *  the lock, so every read starts after its last call came in. The lock is
 *  let go only when every hold begun is written or refused, so the next turn,
 *  in this process or another, reads them all. A turn that has judged alone
 *  for TURN_ALONE_MS, or whose lock was lost with its connection, takes the
 *  lock again for the calls it has left and reads the money anew. */
function walletTurn<T>(tenant: string, roomFor: (usd: number) => Promise<boolean>, call: Omit<WalletTurnCall<T>, "settle">): Promise<T> {
  return new Promise<T>((resolve) => {
    // Each keeps its own async context (a batch's attempt), whoever opened the turn.
    const mine = { chargeUsd: call.chargeUsd, hold: AsyncResource.bind(call.hold), alone: AsyncResource.bind(call.alone), settle: resolve } as unknown as WalletTurnCall<unknown>;
    const waiting = walletTurns.get(tenant);
    if (waiting && waiting.length < TURN_CALLS) return void waiting.push(mine);
    const turn = [mine];
    walletTurns.set(tenant, turn);
    const close = () => {
      if (walletTurns.get(tenant) === turn) walletTurns.delete(tenant);
    };
    const some = () => deps.planLock(tenant, async (lock) => {
      close();
      const until = Date.now() + TURN_ALONE_MS;
      // A micro-dollar more each: a hold is kept rounded.
      const fits = turn.length > 1 && (await roomFor(turn.reduce((n, c) => n + Math.ceil(c.chargeUsd * 1e6 + 1) / 1e6, 0)));
      const next = async () => {
        while (turn.length && lock?.live() !== false) {
          const c = turn.shift()!;
          const out = fits ? c.hold() : c.alone();
          c.settle(out);
          await out.catch(() => {});
          if (!fits && Date.now() >= until) return;
        }
      };
      await Promise.all(Array.from({ length: fits ? TURN_HOLDS : 1 }, next));
    });
    (async () => {
      do await some();
      while (turn.length);
    })().catch((err) => {
      // The lock was not had: said to each call still waiting on it.
      close();
      for (const c of turn.splice(0)) c.settle(Promise.reject(err));
    });
  });
}

const BALANCE_TTL_MS = 5_000;
const balances = new Map<string, { at: number; usd: number | null }>();

/** A run's spend from its calls; walletOnly: the closed calls the wallet
 *  carried — an open one is an estimate that may close at nothing. */
export function runCost(rows: Array<{ costUsd: number; covered?: boolean; status: string }>, walletOnly?: boolean): number {
  return rows.filter((r) => !walletOnly || (r.covered !== true && r.status !== "open")).reduce((n, r) => n + r.costUsd, 0);
}

const realDeps: GatewayDeps = {
  price: (provider, model) => billing().modelPrice?.(provider, model) ?? null,
  async balance(tenant) {
    if (!billing().enabled()) return null;
    const hit = balances.get(tenant);
    if (hit && Date.now() - hit.at < BALANCE_TTL_MS) return hit.usd;
    const b = billing();
    const usd = b.boughtBalanceUsd ? await b.boughtBalanceUsd(tenant) : await b.balanceUsd(tenant);
    balances.set(tenant, { at: Date.now(), usd });
    return usd;
  },
  async runSpend(tenant, runId, walletOnly) {
    // Wallet-paid: calls the wallet carried and that have closed — an open
    // reservation is only an estimate, and may still close at nothing, so
    // it never makes a run one the wallet "already paid for" (Codex review).
    // Each call at the margin it was held at (a tool's is 1); rows from
    // before margins were kept, at today's (Codex review, FOL-313).
    // A wallet-only model's calls (top-ups) never make a run one the wallet
    // "already paid for": naming that model authorizes it alone, not the
    // pay-as-you-go grace for other providers (Codex review).
    const rows = (await callsOfRun(tenant, runId)).filter((r) => !walletOnly || (r.covered !== true && r.status !== "open" && r.payerReason !== WALLET_TOPUP_REASON));
    const live = chargeMargin();
    return rows.reduce((n, r) => n + r.costUsd * (typeof r.margin === "number" ? r.margin : live), 0);
  },
  finishGraceUsd: () => finishGraceUsd(),
  key: (provider) => supplyKey(provider),
  host: (provider) => SUPPLY_PROVIDERS[provider].host,
  plainHttp: () => false,
  planCover: async (tenant, provider, incoming) => (await billing().planCover?.(tenant, provider, incoming)) ?? null,
  claudeTerms: async (tenant) => (await billing().claudeTerms?.(tenant)) ?? "old",
  warmPrompt: (tenant, job, provider, model) => warmPromptTokens(tenant, job, provider, model),
  planLock: (tenant, fn) => (databaseEnabled() ? planLockLocal(tenant, () => withNamedLock(`plan-admit:${tenant}`, fn, 10_000)) : fn()),
  entitlement: (tenant, door, fresh) => entitlementOf(tenant, { ...(door ? { door } : {}), ...(fresh ? { fresh } : {}), renew: true }),
  extraUsage: async (tenant) => (await billing().extraUsage?.(tenant)) ?? null,
  toppedUp: (tenant) => toppedUpUsd(tenant),
  spendable: (tenant) => spendableUsd(tenant),
  // A billing that cannot check the money is a wait, never a yes (Codex review).
  walletOnlyRoom: async (tenant, usd, what, opts) => {
    const b = billing();
    if (!b.walletOnlyRoom) return b.enabled() ? { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } : null;
    return b.walletOnlyRoom(tenant, usd, what, opts);
  },
  extraUsageRoom: async (tenant, usd, opts) => (await billing().extraUsageRoom?.(tenant, usd, opts)) ?? null,
};

/**
 * How far past zero one run may go to finish once it is using foldrun's
 * models (FOLDRUN_RUN_FINISH_GRACE_USD, default $1.00 = 100 credits per run).
 * It is a ceiling on what the platform carries, not a credit: the run's
 * calls are charged in full and the bought balance goes negative by what
 * they cost, to be repaid by the next purchase. A run that had not used
 * the platform's keys before the balance hit zero gets nothing — so plan
 * credit can never buy a free dollar of tokens by starting runs.
 */
export function finishGraceUsd(): number {
  const n = setting("models.supply.finish_grace_usd");
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 1;
}

let deps: GatewayDeps = realDeps;

/** A model's price on foldrun's list, by the same lookup admitCall refuses
 *  with: the door's model list keeps only what this says yes to. */
export function listedPrice(provider: SupplyProviderName, model: string): ModelPrice | null {
  return listedRate(provider, model)?.price ?? null;
}

export function listedRate(provider: SupplyProviderName, model: string) {
  if (isFastPriceRow(provider, model)) return null;
  const approved = (provider !== "anthropic" || walletBedrockEnabled()) && bedrockOffer(provider, model);
  if (approved) return { price: approved.price, margin: 1 };
  const price = provider === "bedrock" && managedBedrock() ? null : deps.price(provider, model);
  return price ? { price, margin: chargeMargin() } : null;
}

/** In billing.model_prices, anthropic/fast:<model> has the same token,
 *  cache and output-limit columns as anthropic/<model>. Only the latter
 *  is a model ID the caller can send. */
export function isFastPriceRow(provider: string, model: string): boolean {
  return provider === "anthropic" && model.startsWith("fast:");
}

interface FastPrice {
  margin: number;
  standard: ModelPrice;
  rate: ModelPrice;
}

/** Check the wallet margin and snapshot both prices before reserving the call. */
export function messageSpeed(provider: SupplyProviderName, model: string, speed: unknown): { fast?: FastPrice; refuse?: Refusal } {
  if (isFastPriceRow(provider, model)) return { refuse: { status: 400, message: 'name the Claude model and send speed: "fast" to use fast mode', code: "model_unavailable" } };
  if (speed !== "fast") return {};
  const rate = provider === "anthropic" ? deps.price(provider, `fast:${model}`) : null;
  const standard = rate && listedPrice(provider, model);
  const margin = chargeMargin();
  if (!rate || !standard || priceProblem(SUPPLY_PROVIDERS[provider], rate) || priceProblem(SUPPLY_PROVIDERS[provider], standard) || !Number.isFinite(margin) || margin < 1.20) {
    return { refuse: { status: 400, message: `foldrun's models: fast mode is not offered for ${provider}/${model} — send the request at standard speed`, code: "premium_not_offered", detail: "speed" } };
  }
  return { fast: { standard, rate, margin } };
}

/** For tests: replace what the gateway asks the outside world. */
export function setGatewayDepsForTests(d: Partial<GatewayDeps> | null): void {
  // A test that gives a balance and no top-ups reads its balance as top-ups:
  // an install with one pot, as billing().toppedUpUsd absent is.
  deps = d ? { ...realDeps, ...(d.balance ? { toppedUp: d.balance, walletOnlyRoom: async () => null } : {}), ...((d.toppedUp ?? d.balance) ? { spendable: (d.toppedUp ?? d.balance)! } : {}), ...d } : realDeps;
  balances.clear();
}

/** The margin in force now — what one dollar of the price list is charged
 *  as — through the billing door (open code never imports pricing.ts); 1
 *  where nothing is billed. Kept on each call's row (model_usage.margin) so
 *  a margin changed later re-prices nothing already held. */
export function chargeMargin(): number {
  const c = billing().modelChargeOf?.(1_000_000);
  return c && c > 0 ? c / 1_000_000 : 1;
}

/** The providers the operator offers now (models.supply.providers). */
export function offeredProviders(): SupplyProviderName[] {
  const v = setting("models.supply.providers");
  return String(v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(isSupplyProvider);
}

/** Whether a Claude model is sold at a borrowed price (ModelPrice.provisional):
 *  it costs the platform nothing more on a login, and an unknown amount
 *  anywhere it is paid by the call. */
export function provisionalModel(provider: string, model: unknown): boolean {
  return provider === "anthropic" && typeof model === "string" && deps.price("anthropic", model.trim())?.provisional === true;
}

/** The platform's key for a provider, for a call on `model`. Null for a model
 *  whose price is borrowed: it never goes on the key. */
export function supplyKeyOf(provider: string, model?: string | null): string | null {
  return isSupplyProvider(provider) && !provisionalModel(provider, model) ? deps.key(provider) : null;
}

/** Whether a target URL may carry the platform's key: https only (Codex
 *  review, 3 Nov 2026 — over http the key would cross the wire readable,
 *  whatever the provider then redirects to). */
export function supplySchemeOk(target: string): boolean {
  try {
    const proto = new URL(target).protocol;
    return proto === "https:" || (proto === "http:" && deps.plainHttp());
  } catch {
    return false;
  }
}

/** The one host a provider's key may be sent to. */
export function supplyHostOf(provider: SupplyProviderName): string {
  return deps.host(provider);
}

/** A refusal: the HTTP status, the sentence, and (since 23 Nov 2026) a
 *  code a program and the ops log can branch on — subscription_required,
 *  model_not_in_plan, extra_usage_cap, billing_unreadable. */
export type Refusal = { creditError?: CreditError; status: number; message: string; code?: string; detail?: string; /** The subscription limit the call is past, said before why top-up did not pay. */ limit?: string };

/** A body refusal's cause, for gateway.refused (FOL-603): which check, and the
 *  field or tool type it was about — a name only when it is a plain
 *  lowercase identifier, else "other", so no caller text reaches the log. */
export interface BodyRefusal {
  what: string;
  code: "unpriced_field" | "server_tool" | "long_cache" | "unpriced_part" | "unpriced_media";
  detail: string;
}
/** The request fields and tool types a refusal may name in the log: a fixed
 *  list of what providers define, so a caller's own key or type name never
 *  reaches it (Codex review). Anything else is "other". */
const KNOWN_NAMES = new Set([
  "safeguards", "speed", "container", "mcp_servers", "inference_geo", "service_tier", "store", "previous_response_id", "background",
  "conversation", "prompt", "include", "reasoning", "audio", "modalities", "prediction", "web_search_options", "logprobs", "top_logprobs",
  "fallback", "fallbacks", "betas", "metadata", "user", "safety_identifier", "prompt_cache_key", "prompt_cache_retention", "truncation",
  "max_tool_calls", "text", "instructions", "input", "verbosity", "documents", "citations", "context_management", "output_format",
  "advisor", "web_search", "web_fetch", "code_execution", "computer", "bash", "text_editor", "memory", "mcp_toolset", "tool_search_tool_regex",
  "tool_search_tool_bm25", "file_search", "code_interpreter", "image_generation", "local_shell", "mcp", "custom", "function", "image", "document",
  "input_audio", "file", "input_file", "input_image", "refusal", "thinking", "redacted_thinking", "server_tool_use", "container_upload",
]);
const nameOf = (v: unknown): string => {
  if (typeof v !== "string") return "other";
  const base = v.replace(/_\d{8}$/, "");
  return KNOWN_NAMES.has(base) ? base : "other";
};

/** Whether a request on this route may use the key, and how. */
export function routeRule(p: SupplyProvider, method: string, pathname: string): "metered" | "free" | null {
  const m = method.toUpperCase();
  if (m === "POST" && p.metered.includes(pathname)) return "metered";
  if (p.free.some((f) => f.method === m && f.path === pathname)) return "free";
  return null;
}

/**
 * Where the request put the supply placeholder: only the provider's auth
 * header, whole. `headers` are as the pod sent them (before the fill). A
 * placeholder anywhere else — another header, a second credential beside it,
 * a prefix or suffix — is refused: the proxy would fill it, and a header the
 * provider echoes back would hand the key to the pod.
 */
export function placementProblem(p: SupplyProvider, name: string, headers: Record<string, string | string[] | undefined>): string | null {
  const ph = `\${${name}}`;
  let inAuth = false;
  for (const [k, v] of Object.entries(headers)) {
    const value = Array.isArray(v) ? v.join(", ") : v;
    if (value === undefined || !value.includes(ph)) continue;
    const key = k.toLowerCase();
    if (p.auth === "x-api-key" && key === "x-api-key" && value.trim() === ph) inAuth = true;
    else if (p.auth === "bearer" && key === "authorization" && /^Bearer\s+/i.test(value) && value.replace(/^Bearer\s+/i, "").trim() === ph) inAuth = true;
    else return `the platform's key may only be sent as ${p.auth === "x-api-key" ? "the x-api-key header" : "Authorization: Bearer"} — not in ${k}`;
  }
  return inAuth ? null : `the platform's key was not sent in ${p.auth === "x-api-key" ? "x-api-key" : "Authorization"}`;
}

/** What a call's body asks for, read before it is sent; for an
 *  OpenAI-format stream, the body is rewritten to ask for its usage. */
export function readCall(p: SupplyProvider, body: Buffer, ceiling?: (model: string) => number | null, cacheWrites?: (model: string) => boolean): { model: string; maxTokens: number | null; stream: boolean; body: Buffer; mediaTokens: number; inline?: { documents: boolean; images: number } } | Refusal {
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    json = parsed as Record<string, unknown>;
  } catch {
    return { status: 400, message: "foldrun's models: the request body is not a JSON object" };
  }
  const model = typeof json.model === "string" ? json.model.trim() : "";
  if (!model) return { status: 400, message: "foldrun's models: the request names no model" };
  // Anthropic accepts a zero output limit for a non-streamed cache pre-warm.
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && (v > 0 || (p.name === "anthropic" && v === 0)) ? Math.floor(v) : null);
  const paid = paidExtra(p, json);
  if (paid) return { status: 400, message: `${paid.what} is not supported here. Remove it and send the request again${paid.detail === "safeguards" ? ". In Claude Code, turn auto mode off" : ""}`, code: paid.code, detail: paid.detail };
  // One completion per call: n > 1 would multiply what the call can spend
  // past what it was held at (Codex review, 3 Nov 2026).
  if (json.n !== undefined && json.n !== null && json.n !== 1) return { status: 400, message: "foldrun's models: one completion per call (n must be 1)" };
  // Only what this provider's API documents (model-supply.ts send): the
  // agent runtime sends Claude's whole surface to every endpoint.
  let changed = shapeRequest(p, json);
  // The standard tier, said outright: an omitted tier is "auto", which may
  // land on a dearer one than the price list's (Codex review).
  if ((json.service_tier === undefined || (p.name === "openai" && json.service_tier === "auto")) && (p.name === "anthropic" || p.name === "openai")) {
    json.service_tier = p.name === "anthropic" ? "standard_only" : "default";
    changed = true;
  }
  // The Responses API keeps a response on OpenAI's side unless told not to,
  // and the default is to keep it: say no, outright. (An explicit store:true
  // was refused above; an omitted one would otherwise store under our key.)
  if (p.format === "responses" && json.store === undefined) {
    json.store = false;
    changed = true;
  }
  const media = mediaOf(p, json);
  if (typeof media === "string") return { status: 400, message: `foldrun's models: ${media} is not supported here. Put the file itself in the request (base64) instead`, code: "unpriced_media", detail: /container/.test(media) ? "container_file" : /URL or file id/.test(media) ? "file_or_url" : /file id/.test(media) ? "file_id" : /URL/.test(media) ? "url" : "other" };
  const inference = (json.inferenceConfig && typeof json.inferenceConfig === "object" ? json.inferenceConfig : {}) as Record<string, unknown>;
  let maxTokens =
    p.format === "openai" ? num(json.max_completion_tokens) ?? num(json.max_tokens) : p.format === "responses" ? num(json.max_output_tokens) : p.format === "converse" ? num(inference.maxTokens) : num(json.max_tokens);
  // The output limit SENT is the one the call is held at: a request asking
  // for more (or, on OpenAI's format, for no limit at all) is held to the
  // price list's ceiling, so the hold is a true bound on what it can cost.
  const max = ceiling?.(model) ?? null;
  if (max !== null && (maxTokens === null || maxTokens > max)) {
    maxTokens = max;
    if (p.format === "openai") {
      if (json.max_tokens !== undefined && json.max_completion_tokens === undefined) json.max_tokens = max;
      else json.max_completion_tokens = max;
    } else if (p.format === "responses") json.max_output_tokens = max;
    else if (p.format === "converse") json.inferenceConfig = { ...inference, maxTokens: max };
    else json.max_tokens = max;
    changed = true;
  }
  // Converse: a model whose price list names no cache-write price is sent no
  // cache point — a write it would bill could not be priced, and a model
  // without prompt caching refuses one (core toConverse adds them).
  if (p.format === "converse" && cacheWrites && !cacheWrites(model) && JSON.stringify(json).includes('"cachePoint"')) {
    const strip = (list: unknown) => (Array.isArray(list) ? list.filter((b) => !(b && typeof b === "object" && "cachePoint" in (b as object))) : list);
    if (Array.isArray(json.system)) json.system = strip(json.system);
    for (const m of Array.isArray(json.messages) ? (json.messages as Record<string, unknown>[]) : []) if (m && typeof m === "object") m.content = strip(m.content);
    const tc = json.toolConfig as Record<string, unknown> | undefined;
    if (tc && Array.isArray(tc.tools)) tc.tools = strip(tc.tools);
    changed = true;
  }
  const stream = json.stream === true;
  if (p.format === "openai" && stream) {
    const so = json.stream_options && typeof json.stream_options === "object" ? (json.stream_options as Record<string, unknown>) : {};
    if (so.include_usage !== true) {
      json.stream_options = { ...so, include_usage: true };
      changed = true;
    }
  }
  return { model, maxTokens, stream, body: changed ? Buffer.from(JSON.stringify(json)) : body, mediaTokens: media, inline: inlineMediaOf(p, json) };
}

/** What a wallet bound must allow beyond the body's bytes (Codex review,
 *  FOL-208): whether a document is inline (billed as extracted text and
 *  rendered pages, which its bytes do not bound) and how many images are
 *  inline (billed by pixels or tiles, not bytes). Only the provider's own
 *  content blocks are read — a message's parts and a tool result's — never
 *  a tool call's arguments, which may say anything. */
export function inlineMediaOf(p: SupplyProvider, json: Record<string, unknown>): { documents: boolean; images: number } {
  let documents = false;
  let images = 0;
  const look = (b: Record<string, unknown>) => {
    if (b.type === "document" || b.type === "file" || b.type === "input_file") documents = true;
    // Inline images only: one by URL already has its room (mediaOf, MEDIA_URL_TOKENS).
    else if (b.type === "image" && (b.source as Record<string, unknown> | undefined)?.type !== "url") images++;
    else if (b.type === "image_url" && String((b.image_url as Record<string, unknown> | undefined)?.url ?? "").startsWith("data:")) images++;
    else if (b.type === "input_image" && String(b.image_url ?? "").startsWith("data:")) images++;
  };
  if (p.format === "responses") {
    for (const item of Array.isArray(json.input) ? (json.input as unknown[]) : []) {
      if (!item || typeof item !== "object") continue;
      for (const part of responsesParts(item as Record<string, unknown>)) if (part && typeof part === "object") look(part as Record<string, unknown>);
    }
    return { documents, images };
  }
  for (const m of Array.isArray(json.messages) ? (json.messages as unknown[]) : []) {
    const content = m && typeof m === "object" ? (m as Record<string, unknown>).content : undefined;
    const blocks: unknown[] = Array.isArray(content) ? [...content] : [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i] as Record<string, unknown> | null;
      if (!b || typeof b !== "object") continue;
      look(b);
      // A tool result's own content blocks — not a tool call's input.
      if (b.type === "tool_result" && Array.isArray(b.content)) blocks.push(...(b.content as unknown[]));
      // Converse (Bedrock): a block is keyed by what it is; images and PDFs inline only (core toConverse).
      if (p.format === "converse") {
        if (b.image) images++;
        if (b.document) documents = true;
        const tr = b.toolResult as Record<string, unknown> | undefined;
        if (tr && Array.isArray(tr.content)) blocks.push(...(tr.content as unknown[]));
      }
    }
  }
  return { documents, images };
}

/** A wallet bound's room per inline image: more than any provider bills
 *  one image at its largest size (Anthropic ~1,600 tokens at 1568 px; an
 *  OpenAI high-detail image a few thousand), many times over. */
export const WALLET_BOUND_IMAGE_TOKENS = 20_000;

/** A wallet bound's input for a call with a document inline: the largest
 *  context window foldrun's models take — no call can be billed for more. */
export const WALLET_BOUND_DOCUMENT_TOKENS = 2_000_000;

/** Input the body's size does not show: an image fetched from a URL is
 *  billed by its pixels, not by the URL. Each is held at a generous
 *  allowance; a document by URL (pages unknown) is refused. Inline media
 *  is in the body, and its bytes already count. */
export const MEDIA_URL_TOKENS = 10_000;
/** FOL-695: said when a held run's model call hands the provider a URL. */
export const RUN_HOSTS_MEDIA = "this run was started with its own hosts, and a model call may not hand the provider a URL to fetch (an image or a document by URL) — send it inline";

/** FOL-695: does a call's body hand the provider a URL to fetch — an image
 *  or a document by URL, in any provider's shape? Only media blocks count:
 *  the messages' (or Responses input's) content, nested tool results
 *  included — never a tool's schema that names a `file_url` property. A run
 *  held to its hosts sends none: the provider's fetch is a way out no list
 *  holds. */
export function mediaUrlIn(body: Buffer): boolean {
  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return false;
  }
  if (!json || typeof json !== "object") return false;
  const isUrl = (v: unknown): boolean => typeof v === "string" && !v.startsWith("data:");
  const block = (b: unknown, depth: number): boolean => {
    if (depth > 32 || !b || typeof b !== "object" || Array.isArray(b)) return false;
    const o = b as Record<string, unknown>;
    const src = o.source as Record<string, unknown> | undefined;
    if (src && typeof src === "object" && src.type === "url") return true;
    if (o.type === "image_url" || o.type === "input_image") {
      if (isUrl(o.image_url)) return true;
      if (o.image_url && typeof o.image_url === "object" && isUrl((o.image_url as Record<string, unknown>).url)) return true;
    }
    if ((o.type === "input_file" || o.type === "file") && (o.file_url !== undefined || (o.file && typeof o.file === "object" && (o.file as Record<string, unknown>).file_url !== undefined))) return true;
    // Nested media: a block's content (a tool result's), an Anthropic
    // document's own content blocks, a Responses tool result's output (Codex r2).
    const inner = [o.content, src && typeof src === "object" ? src.content : undefined, o.output];
    return inner.some((list) => Array.isArray(list) && list.some((x) => block(x, depth + 1)));
  };
  const j = json as Record<string, unknown>;
  const turns = [...(Array.isArray(j.messages) ? j.messages : []), ...(Array.isArray(j.input) ? j.input : [])];
  // A turn is read as a block: its content, or (a Responses item) its output.
  // Never `tools` and never a tool call's input/arguments.
  return turns.some((t) => block(t, 0));
}

function mediaOf(p: SupplyProvider, json: Record<string, unknown>): number | string {
  let tokens = 0;
  // Converse carries media inline only (core toConverse drops the rest).
  if (p.format === "converse") return 0;
  if (p.format === "responses") {
    for (const item of Array.isArray(json.input) ? (json.input as unknown[]) : []) {
      if (!item || typeof item !== "object") continue;
      for (const part of responsesParts(item as Record<string, unknown>)) {
        if (!part || typeof part !== "object") continue;
        const b = part as Record<string, unknown>;
        if (b.type === "input_image") {
          // A file id names a file kept on the provider's side: refused.
          if (b.file_id !== undefined) return "an image by file id";
          if (typeof b.image_url === "string" && !b.image_url.startsWith("data:")) tokens += MEDIA_URL_TOKENS;
        } else if (b.type === "input_file" && (b.file_url !== undefined || b.file_id !== undefined)) return "a document by URL or file id";
      }
    }
    return tokens;
  }
  for (const m of Array.isArray(json.messages) ? (json.messages as unknown[]) : []) {
    const content = m && typeof m === "object" ? (m as Record<string, unknown>).content : undefined;
    const blocks: unknown[] = Array.isArray(content) ? [...content] : [];
    // Anthropic nests content in tool results.
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i] as Record<string, unknown> | null;
      if (!b || typeof b !== "object") continue;
      if (Array.isArray(b.content)) blocks.push(...(b.content as unknown[]));
      if (p.format === "openai") {
        const url = (b.image_url as Record<string, unknown> | undefined)?.url;
        if (b.type === "image_url" && typeof url === "string" && !url.startsWith("data:")) tokens += MEDIA_URL_TOKENS;
        continue;
      }
      // A file by id (Files API) or a code-execution container's file lives
      // on the provider's side: refused, however it is wrapped.
      if (b.type === "container_upload") return "a container file";
      const src = b.source as Record<string, unknown> | undefined;
      if (src?.type === "file" || (src && src.file_id !== undefined)) return `a ${String(b.type)} by file id`;
      if (src?.type !== "url") continue;
      if (b.type === "image") tokens += MEDIA_URL_TOKENS;
      else return `a ${String(b.type)} by URL`;
    }
  }
  return tokens;
}

/** Client tools: the model asks, the caller runs them — billed as tokens
 *  only. Anything else with a `type` is a provider-run tool (web search,
 *  web fetch, code execution, MCP) billed per use, which the price list
 *  does not price yet (Codex review, 3 Nov 2026). */
const CLIENT_TOOL = /^(custom|bash_\d+|text_editor_\d+|computer_\d+|memory_\d+|computer_toolset_\d+|browser_toolset_\d+|wait_\d+)$/;

/** Whether any cache_control in the request asks for a ttl other than 5m. */
function longCache(v: unknown, depth = 0): boolean {
  if (depth > 64 || !v || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => longCache(x, depth + 1));
  const o = v as Record<string, unknown>;
  const cc = o.cache_control;
  if (cc && typeof cc === "object" && (cc as Record<string, unknown>).ttl !== undefined && (cc as Record<string, unknown>).ttl !== "5m") return true;
  return Object.values(o).some((x) => longCache(x, depth + 1));
}

/** The request fields a call on the platform's key may carry: the ones
 *  billed as plain tokens at the price list's rates. An allowlist, not a
 *  list of what to refuse — a provider's next priced option (a service
 *  tier, audio, a fallback model list) is refused until it has a price
 *  (Codex review, 3 Nov 2026). What the runtime's SDK and translator send
 *  is all here; a refusal names the field, so a new one is one line. */
const CONVERSE_FIELDS = new Set(["model", "messages", "system", "toolConfig", "inferenceConfig"]);
const ANTHROPIC_FIELDS = new Set([
  "model", "messages", "system", "max_tokens", "metadata", "stop_sequences", "stream", "temperature", "top_p", "top_k",
  "tools", "tool_choice", "thinking", "context_management", "output_format", "output_config", "service_tier",
  // Automatic caching: one cache point for the request, billed as cache
  // tokens like any other; its ttl is checked below (longCache).
  "cache_control",
]);
const OPENAI_FIELDS = new Set([
  "model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature", "top_p",
  "tools", "tool_choice", "parallel_tool_calls", "stop", "user", "prompt_cache_key", "reasoning_effort", "response_format",
  "seed", "presence_penalty", "frequency_penalty", "n", "service_tier",
]);
/** OpenAI's Responses API (GPT-6: tool calling is Responses-only, 3 Nov
 *  2026). No `previous_response_id`, `conversation`, `background` or
 *  `prompt`: each call carries its whole transcript, as the translator
 *  sends it. `store` passes only as false (paidExtra); omitted, readCall sets it. */
const RESPONSES_FIELDS = new Set([
  "model", "input", "instructions", "stream", "store", "max_output_tokens", "temperature", "top_p",
  "tools", "tool_choice", "parallel_tool_calls", "reasoning", "safety_identifier", "prompt_cache_key", "user",
  "text", "include", "metadata", "service_tier", "truncation",
]);
/** Responses input: items the transcript is made of, and the message parts
 *  billed as tokens (a file only inline — by URL or id it is refused). */
const RESPONSES_ITEMS = new Set(["message", "function_call", "function_call_output", "reasoning"]);
const RESPONSES_PARTS = new Set(["input_text", "output_text", "input_image", "input_file", "refusal"]);
/** The parts of one Responses input item: a message's `content`, and a
 *  tool result's `output` when it is a list (text, images, files). */
function responsesParts(it: Record<string, unknown>): unknown[] {
  return [...(Array.isArray(it.content) ? it.content : []), ...(Array.isArray(it.output) ? it.output : [])];
}
/** Message parts on OpenAI's format billed as tokens: text and images. */
const OPENAI_PARTS = new Set(["text", "image_url"]);

/** What in a request would be billed outside its tokens, named, or null. */
/** A Messages request that asks for a price above the standard one: fast
 * mode (`speed` other than standard), a service tier other than
 * standard_only, or an inference region other than global (a US-only region
 * adds to every token). The metered path refuses these through paidExtra; a
 * call on a Claude login or the operator's unmetered credential is checked
 * with this alone, because there the rest of the body is the
 * subscription's to judge (FOL-340). The answer names the field, never the
 * caller's value. Null when the body is not JSON or asks for none.
 * Metered Anthropic Messages calls can now buy fast speed at its listed price. */
export function premiumAsk(body: Buffer | null): string | null {
  const j = jsonObject(body);
  return j ? premiumFields(j) : null;
}

export function premiumFields(j: Record<string, unknown>, pricedFast = false): string | null {
  if (j.speed !== undefined && j.speed !== "standard" && !(pricedFast && j.speed === "fast")) return "speed (fast mode is priced above the standard rate)";
  if (j.service_tier !== undefined && j.service_tier !== "standard_only") return "a service tier other than standard_only";
  if (j.inference_geo !== undefined && j.inference_geo !== "global") return "an inference region other than global (priced above the standard rate)";
  return null;
}

/** The body with `service_tier: standard_only` when it names none:
 * Anthropic reads an omitted tier as auto, which may spend a priority
 * commitment on the platform's API key (FOL-340, Codex). Unchanged when it
 * is not a JSON object or already names one. */
export function standardTier(body: Buffer | null): Buffer | null {
  const j = jsonObject(body);
  if (!j || j.service_tier !== undefined) return body;
  return Buffer.from(JSON.stringify({ ...j, service_tier: "standard_only" }));
}

export function jsonObject(body: Buffer | null): Record<string, unknown> | null {
  if (!body?.length) return null;
  try {
    const v: unknown = JSON.parse(body.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function paidExtra(p: SupplyProvider, json: Record<string, unknown>): BodyRefusal | null {
  // Converse (Bedrock) bodies are the door's own (core toConverse): only
  // the fields it writes, so nothing kept on the provider's side or billed
  // outside tokens can be asked for.
  if (p.format === "converse") {
    for (const k of Object.keys(json)) if (!CONVERSE_FIELDS.has(k)) return { what: `the request field ${k}`, code: "unpriced_field", detail: nameOf(k) };
    return null;
  }
  const allowed = p.format === "anthropic" ? ANTHROPIC_FIELDS : p.format === "responses" ? RESPONSES_FIELDS : OPENAI_FIELDS;
  for (const k of Object.keys(json)) {
    if (k === "speed" && p.name === "anthropic" && (json.speed === "fast" || json.speed === "standard")) continue;
    if (k === "inference_geo" && p.name === "anthropic" && json.inference_geo === "global") continue;
    // Claude Code's auto mode asks Claude itself to check each action
    // (`safeguards`, with its beta); the verdict is in the same answer and is
    // not billed apart. Claude alone does it: another provider that speaks
    // this format would answer as if it had checked.
    if (k === "safeguards" && p.name === "anthropic") continue;
    if (!allowed.has(k)) return { what: `the request field ${k}`, code: "unpriced_field", detail: nameOf(k) };
  }
  // Only the standard tier is the price list's.
  const tier = json.service_tier;
  if (tier !== undefined && !(p.format === "anthropic" ? tier === "standard_only" : tier === "auto" || tier === "default")) {
    return { what: `the service tier ${typeof tier === "string" ? tier.slice(0, 40) : "given"}`, code: "unpriced_field", detail: "service_tier" };
  }
  if (p.format === "responses") {
    // A stored response is data kept on OpenAI's side under our key. Only
    // false passes; an omitted one is set to false by readCall.
    if (json.store !== undefined && json.store !== false) return { what: "store (a response kept on the provider's side; send store: false)", code: "unpriced_field", detail: "store" };
    for (const item of Array.isArray(json.input) ? (json.input as unknown[]) : []) {
      if (!item || typeof item !== "object") continue;
      const it = item as Record<string, unknown>;
      const type = it.type ?? (it.role ? "message" : undefined);
      if (typeof type !== "string" || !RESPONSES_ITEMS.has(type)) return { what: `a ${String(type)} input item`, code: "unpriced_part", detail: nameOf(type) };
      // A tool result's output may be a list of parts too (Codex review).
      for (const part of responsesParts(it)) {
        const t = part && typeof part === "object" ? (part as Record<string, unknown>).type : undefined;
        if (typeof t !== "string" || !RESPONSES_PARTS.has(t)) return { what: `a ${String(t)} message part`, code: "unpriced_part", detail: nameOf(t) };
      }
    }
  }
  if (p.format === "openai") {
    for (const m of Array.isArray(json.messages) ? (json.messages as unknown[]) : []) {
      const content = m && typeof m === "object" ? (m as Record<string, unknown>).content : undefined;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const type = part && typeof part === "object" ? (part as Record<string, unknown>).type : undefined;
        if (typeof type !== "string" || !OPENAI_PARTS.has(type)) return { what: `a ${String(type)} message part`, code: "unpriced_part", detail: nameOf(type) };
      }
    }
  }
  // A tool_choice may name a provider-run tool (web search, file search,
  // code interpreter, MCP) as well as a function: only a function passes.
  if (p.format !== "anthropic" && json.tool_choice && typeof json.tool_choice === "object") {
    const tc = json.tool_choice as Record<string, unknown>;
    if (tc.type === "allowed_tools") {
      for (const t of Array.isArray(tc.tools) ? (tc.tools as unknown[]) : []) {
        const type = t && typeof t === "object" ? (t as Record<string, unknown>).type : undefined;
        if (type !== "function") return { what: `the tool choice ${String(type)}`, code: "server_tool", detail: nameOf(type) };
      }
    } else if (tc.type !== "function") return { what: `the tool choice ${String(tc.type)}`, code: "server_tool", detail: nameOf(tc.type) };
  }
  const tools = Array.isArray(json.tools) ? (json.tools as unknown[]) : [];
  if (p.format === "anthropic") {
    for (const t of tools) {
      const type = t && typeof t === "object" ? (t as Record<string, unknown>).type : undefined;
      if (type !== undefined && (typeof type !== "string" || !CLIENT_TOOL.test(type))) return { what: `the server tool ${String(type)}`, code: "server_tool", detail: nameOf(type) };
    }

    // A one-hour cache write is priced apart from the five-minute one the
    // price list's cache-write figure is for (Codex review).
    if (longCache(json)) return { what: "a one-hour prompt cache (cache_control ttl other than 5m)", code: "long_cache", detail: "ttl" };

  } else {
    for (const t of tools) {
      const type = t && typeof t === "object" ? (t as Record<string, unknown>).type : undefined;
      if (type !== "function") return { what: `the tool type ${String(type)}`, code: "server_tool", detail: nameOf(type) };
    }

  }
  return null;
}

/** A price list entry is usable for a provider when it names every price
 *  that provider's usage can report: Anthropic's format reports cache
 *  writes and reads; OpenAI's reports cached reads (null: charged at the
 *  input price, never less). */
export function priceProblem(p: SupplyProvider, price: ModelPrice): string | null {
  if (!(price.inputPerMTok >= 0) || !(price.outputPerMTok >= 0) || !(price.maxOutputTokens > 0)) return "its price list entry is incomplete";
  if (p.format === "anthropic" && (price.cacheReadPerMTok === null || price.cacheWritePerMTok === null)) return "its price list entry has no cache prices";
  const o = price.over;
  if (o && (!(o.overPromptTokens > 0) || !(o.inputPerMTok >= 0) || !(o.outputPerMTok >= 0))) return "its longer-prompt prices are incomplete";
  if (o && p.format === "anthropic" && (o.cacheReadPerMTok === null || o.cacheWritePerMTok === null)) return "its longer-prompt prices have no cache prices";
  return null;
}

/** USD for what a call used. A cache price the list leaves null is charged
 *  at the input price: never less than the provider could bill. A model
 *  with a longer prompt's card is priced on the card this call's own prompt
 *  (input + cache read + cache write) falls on (FOL-604). The tokens of
 *  several calls added together must not be priced here with the card
 *  still on: pass `priceForPrompt(price, 0)` for those. */
export function costOf(t: UsageTokens, rate: ModelPrice): number {
  const price = rate.over ? priceForPrompt(rate, t.input + t.cacheRead + t.cacheWrite) : rate;
  const per = (n: number, perM: number) => (n * perM) / 1_000_000;
  return (
    per(t.input, price.inputPerMTok) +
    per(t.output, price.outputPerMTok) +
    per(t.cacheRead, price.cacheReadPerMTok ?? price.inputPerMTok) +
    per(t.cacheWrite, price.cacheWritePerMTok ?? price.inputPerMTok)
  );
}

/** What a call is held at before it is sent: its input read generously
 *  from the body's size (a token per 3 bytes, at most 1M), every cache price
 *  at its dearest, and every output token it may ask for. */
/** Room in a wallet bound for the tokens a provider adds itself — the
 *  system prompt a tools definition brings (a few hundred on Anthropic),
 *  many times over (Codex review, FOL-208). */
export const WALLET_BOUND_EXTRA_TOKENS = 8192;

/** The most prompt tokens a body can be, for choosing the rate card a hold
 *  is at: every byte a token, the media read into text, and the tokens a
 *  provider adds for tools. Images and documents are bounded by admitCall
 *  (WALLET_BOUND_IMAGE_TOKENS, WALLET_BOUND_DOCUMENT_TOKENS) and passed in
 *  `mediaTokens`. */
export function promptBoundOf(bodyBytes: number, mediaTokens = 0): number {
  return bodyBytes + mediaTokens + WALLET_BOUND_EXTRA_TOKENS;
}

/** `promptBound`: an upper bound on the prompt's tokens, which picks the
 *  rate card of a model that has two (FOL-604); by default the body's own
 *  (promptBoundOf), never this estimate's token-per-3-bytes guess, which a
 *  long Persian or CJK prompt can pass. */
export function estimateOf(bodyBytes: number, maxTokens: number | null, rate: ModelPrice, mediaTokens = 0, capInput = true, promptBound = promptBoundOf(bodyBytes, mediaTokens)): number {
  const price = rate.over ? priceForHold(rate, promptBound) : rate;
  const input = (capInput ? Math.min(Math.ceil(bodyBytes / 3), 1_000_000) : Math.ceil(bodyBytes / 3)) + mediaTokens;
  const dearestIn = Math.max(price.inputPerMTok, price.cacheWritePerMTok ?? 0, price.cacheReadPerMTok ?? 0);
  const output = Math.min(maxTokens ?? price.maxOutputTokens, price.maxOutputTokens);
  return (input * dearestIn + output * price.outputPerMTok) / 1_000_000;
}

/** `estimateOf` with the part of the prompt the provider still has cached at
 *  the cache's price. The rest, and the whole output, stay at the worst case. */
export function warmEstimateOf(estimate: number, bodyBytes: number, warmTokens: number, rate: ModelPrice): number {
  const card = rate.over ? priceForHold(rate, promptBoundOf(bodyBytes)) : rate;
  const cached = Math.min(Math.max(0, warmTokens), Math.ceil(bodyBytes / 3), 1_000_000);
  const dearestIn = Math.max(card.inputPerMTok, card.cacheWritePerMTok ?? 0, card.cacheReadPerMTok ?? 0);
  return estimate - (cached * (dearestIn - (card.cacheReadPerMTok ?? dearestIn))) / 1_000_000;
}

// ------------------------------------------------------------- the meter

/**
 * Reads usage out of a reply as it streams past. Anthropic's format reports
 * it in message_start (input, cache) and message_delta (output, running
 * totals); a non-streamed reply in its `usage`. OpenAI's reports it in the
 * last chunk (include_usage) or the reply's `usage`, its prompt_tokens
 * counting the cached ones too.
 */
export class UsageReader {
  private sse: boolean;
  private format: "anthropic" | "openai" | "responses" | "converse";
  /** The unfinished line, in the pieces it came in: each chunk is searched
   *  once for its newline, never the whole line again (a 16 MiB line
   *  re-searched per 4 KiB chunk was quadratic: FOL-549, Codex). */
  private parts: string[] = [];
  private partsLen = 0;
  /** A line past the bound: skipped to its end, not an event. */
  private skipping = false;
  private readonly decoder = new StringDecoder("utf8");
  private json: Buffer[] = [];
  private jsonBytes = 0;
  private overflow = false;
  private usage: UsageTokens | null = null;
  /** A later usage chunk may omit the speed reported at message_start. */
  fast?: boolean;
  /** The reply said its last word on usage: Anthropic's message_delta,
   *  OpenAI's usage chunk, a JSON reply's usage. A stream that stopped
   *  before it (an error event, then a clean end) is not complete. */
  private final = false;
  /** Anthropic's stream: message_start was read (`seen`), and it said a
   *  real input count (`counted`: some input or cache tokens), so a cut
   *  can be charged from it (FOL-589). */
  private started: "no" | "seen" | "counted" = "no";
  /** UTF-8 bytes of model output streamed so far in Anthropic's format:
   *  text, thinking and tool input deltas (FOL-589). */
  private streamedBytes = 0;
  /** Anthropic's stream sent an error event: the reply failed part-way. */
  private errored = false;
  /** Anthropic's stream sent message_stop: it ended as the format ends. */
  private stopped = false;
  /** A message_delta's output count: the provider's own, exact, kept even
   *  when an error event follows it (Codex). */
  private exactOutput: number | null = null;
  static readonly JSON_MAX = 16 * 1024 * 1024;
  /** Output bytes counted as one token when a cut stream never said its
   *  output count: the ratio estimateOf reads input with. Claude's tokenizer
   *  runs about 4 bytes a token on English and code, so 3 is over the real
   *  count there and near it for Persian (2 bytes a letter) and CJK (3): a
   *  cut call is not charged less than what it streamed (FOL-589). */
  static readonly BYTES_PER_TOKEN = 3;
  /** A stream line: a whole JSON reply in its event's wrapper, with room to
   *  spare, so every reply the JSON bound takes is read the same however it
   *  is cut into chunks (Codex). */
  static readonly LINE_MAX = UsageReader.JSON_MAX + 64 * 1024;

  constructor(format: "anthropic" | "openai" | "responses" | "converse" | string, contentType: string | null) {
    this.format = format === "openai" || format === "responses" || format === "converse" ? format : "anthropic";
    this.sse = /text\/event-stream/i.test(contentType ?? "");
  }

  feed(chunk: Uint8Array): void {
    if (!this.sse) {
      if (this.overflow) return;
      this.jsonBytes += chunk.byteLength;
      if (this.jsonBytes > UsageReader.JSON_MAX) {
        this.overflow = true;
        this.json = [];
        return;
      }
      this.json.push(Buffer.from(chunk));
      return;
    }
    let text = this.decoder.write(Buffer.from(chunk));
    let nl: number;
    while ((nl = text.indexOf("\n")) >= 0) {
      const tail = text.slice(0, nl);
      text = text.slice(nl + 1);
      // The bound is on the whole line, wherever its chunks were cut (Codex).
      const line = this.skipping || this.partsLen + tail.length > UsageReader.LINE_MAX ? null : (this.parts.length ? this.parts.join("") + tail : tail).replace(/\r$/, "");
      this.parts = [];
      this.partsLen = 0;
      this.skipping = false;
      if (line?.startsWith("data:")) this.event(line.slice(5).trim());
    }
    if (!text || this.skipping) return;
    // A line may be as long as a whole JSON reply: a Responses stream's last
    // event carries the whole response, usage and all, on one line (a 1 MB
    // answer lost its usage under a 1 MB bound: FOL-549, Codex). Longer is
    // not an event.
    this.partsLen += text.length;
    if (this.partsLen > UsageReader.LINE_MAX) {
      this.parts = [];
      this.partsLen = 0;
      this.skipping = true;
      return;
    }
    this.parts.push(text);
  }

  /** The usage the reply reported, or null when it said none. */
  result(): UsageTokens | null {
    if (this.sse) {
      const last = this.skipping ? "" : this.parts.join("") + this.decoder.end();
      if (last.startsWith("data:")) this.event(last.replace(/\r$/, "").slice(5).trim());
      this.parts = [];
      this.partsLen = 0;
      return this.final ? this.usage : null;
    }
    if (this.overflow) return null;
    try {
      const body = JSON.parse(Buffer.concat(this.json).toString("utf8")) as Record<string, unknown>;
      this.take(body.usage);
      this.final = this.usage !== null;
    } catch {
      return null;
    }
    return this.final ? this.usage : null;
  }

  /** An Anthropic stream that broke off: an error event, or an end with no
   *  message_stop (the provider or the line cut it) — FOL-589. */
  get brokeOff(): boolean {
    return this.sse && this.format === "anthropic" && (this.errored || !this.stopped);
  }

  /**
   * What a reply that ended without its last word on usage used so far, or
   * null when that cannot be read from it (FOL-589). Only Anthropic's stream
   * can say: message_start gives the input and cache counts at once, and
   * output streams as deltas. Its output is the larger of the latest
   * output_tokens seen and the streamed bytes at BYTES_PER_TOKEN (Anthropic
   * says output_tokens only in message_start, about 1, and the last
   * message_delta). A stream that ended before message_start sent nothing of
   * the answer: nothing used; one whose message_start counted no input
   * cannot say: null. OpenAI's and Responses' formats say usage only
   * at the end, and a JSON reply is whole or nothing, so those return null and
   * the caller keeps the estimate. Known undercount: thinking that streams as
   * a summary is billed by the provider at its full length; the client got
   * the summary alone. `maxOutput`: the output limit the call was sent with.
   */
  usedSoFar(maxOutput = Infinity): UsageTokens | null {
    if (!this.sse || this.format !== "anthropic") return null;
    this.result(); // the last line, read first
    // No message_start: nothing of the answer came. Usage that counts no
    // input (an Anthropic-format endpoint that says it only at the end)
    // cannot be charged from: its estimate stands.
    if (this.started === "no") return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const u = this.usage;
    if (!u || u.input + u.cacheRead + u.cacheWrite <= 0) return null;
    // A message_delta's output count is the provider's own: exact, and it
    // wins over any guess from bytes. The guess never passes the output
    // limit the call was sent with: its hold is the most it may cost (Codex).
    return { ...u, output: this.exactOutput ?? Math.max(u.output, Math.min(maxOutput, Math.ceil(this.streamedBytes / UsageReader.BYTES_PER_TOKEN))) };
  }

  /** What the call is charged from, once its reply is over (FOL-589): read
   *  to its end as its format ends, the usage it reported (null: the
   *  estimate); broken off or cut, usedSoFar. The last line is read before
   *  either is chosen, so a message_stop right at the end counts (Codex).
   *  `maxOutput` is asked only for a cut reply. */
  billable(complete: boolean, maxOutput: () => number = () => Infinity): UsageTokens | null {
    const whole = this.result();
    return complete && !this.brokeOff ? whole : this.usedSoFar(maxOutput());
  }

  private event(data: string): void {
    if (!data || data === "[DONE]") return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (this.format === "openai") {
      if (ev.usage) {
        this.take(ev.usage);
        this.final = this.usage !== null;
      }
      return;
    }
    if (this.format === "converse") {
      // Bedrock's Converse events (as the door's SSE lines, bedrock.ts): the
      // usage is the last event, after messageStop; an error never finished.
      if (ev.metadata && typeof ev.metadata === "object") {
        const u = converseUsage((ev.metadata as Record<string, unknown>).usage);
        if (u) {
          this.usage = u;
          this.final = true;
        }
      } else if (ev.error) this.final = false;
      return;
    }
    if (this.format === "responses") {
      // The reply's last event carries the response with its usage — a
      // completed one, or one cut short at its output limit. A failed or
      // errored one never completed.
      if (ev.type === "response.completed" || ev.type === "response.incomplete") {
        this.take((ev.response as Record<string, unknown> | undefined)?.usage);
        this.final = this.usage !== null;
      } else if (ev.type === "response.failed" || ev.type === "error") this.final = false;
      return;
    }
    if (ev.type === "message_start") {
      this.take((ev.message as Record<string, unknown> | undefined)?.usage);
      const u = this.usage;
      this.started = u && u.input + u.cacheRead + u.cacheWrite > 0 ? "counted" : "seen";
    } else if (ev.type === "content_block_delta") {
      const d = ev.delta as Record<string, unknown> | undefined;
      for (const f of ["text", "thinking", "partial_json"]) if (typeof d?.[f] === "string") this.streamedBytes += Buffer.byteLength(d[f] as string, "utf8");
    } else if (ev.type === "message_delta") {
      this.take(ev.usage);
      // The last word on usage only when it says what the reply cost: an
      // endpoint whose message_delta carries no output count (MiMo documents
      // usage as nullable) leaves the call at its hold, never at its input.
      const u = ev.usage as Record<string, unknown> | null | undefined;
      this.final = this.usage !== null && typeof u?.output_tokens === "number";
      if (this.final) this.exactOutput = this.usage!.output;
    } else if (ev.type === "message_stop") this.stopped = true;
    else if (ev.type === "error") {
      this.final = false;
      this.errored = true;
    }
  }

  private take(u: unknown): void {
    if (!u || typeof u !== "object") return;
    const x = u as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
    const cur = this.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (this.format === "responses") {
      // input_tokens counts the cached ones too; output_tokens the reasoning.
      const inp = n(x.input_tokens);
      const out = n(x.output_tokens);
      const cached = n((x.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens) ?? 0;
      if (inp === null && out === null) return;
      this.usage = { input: Math.max(0, (inp ?? 0) - cached), output: out ?? 0, cacheRead: cached, cacheWrite: 0 };
      return;
    }
    if (this.format === "openai") {
      const prompt = n(x.prompt_tokens);
      const out = n(x.completion_tokens);
      const cached = n((x.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens) ?? 0;
      if (prompt === null && out === null) return;
      this.usage = { input: Math.max(0, (prompt ?? 0) - cached), output: out ?? 0, cacheRead: cached, cacheWrite: 0 };
      return;
    }
    // Anthropic: message_start carries input and cache, message_delta the
    // running output (and, on newer APIs, the inputs again): later wins.
    if (x.speed === "fast" || x.speed === "standard") this.fast = x.speed === "fast";
    const input = n(x.input_tokens);
    const output = n(x.output_tokens);
    const cw = n(x.cache_creation_input_tokens);
    const cr = n(x.cache_read_input_tokens);
    if (input === null && output === null && cw === null && cr === null) return;
    this.usage = {
      input: input ?? cur.input,
      output: output ?? cur.output,
      cacheWrite: cw ?? cur.cacheWrite,
      cacheRead: cr ?? cur.cacheRead,
    };
  }
}

/** One admitted call: feed it the reply, then finish it exactly once. */
export interface MeteredCall {
  paidFromCredits?: true;
  /** Why, where the subscription was asked first. */
  paidNotice?: PaidNotice;
  id: string;
  provider: SupplyProviderName;
  model: string;
  fastMode?: true;
  /** Who answered, said before `finish`: what top-up pays goes by it. */
  servedBy(route: ServedRoute): void;
  /** The reply's headers are in: its content type decides how it is read. */
  start(contentType: string | null): void;
  feed(chunk: Uint8Array): void;
  /** `complete`: the reply was read to its end. A reply that was not, or
   *  that reported no usage, is charged what it used so far where its format
   *  says (Anthropic's stream), else at its estimate. A refusal from the
   *  provider (not 2xx), and status 0 (no reply came), cost nothing.
   *  `landed`: the close was written now (false: still being retried, so
   *  the cost is what it means to charge, not yet what the record says). */
  finish(status: number, complete: boolean): Promise<{ costUsd: number; estimated: boolean; landed?: boolean }>;
}

export interface CallWho {
  tenant: string;
  kind: UsageKind;
  runId?: string | null;
  step?: number | null;
  job?: string | null;
  /** The job's own limits (a gateway key's), held with the account's. */
  jobLimits?: { capUsd: number | null; dailyUsd: number | null; walletUsd?: number };
  /** FOL-168: the end customer the call is for — its row says so, and its
   *  daily limit on foldrun's models (customers.ts) is held with the rest. */
  customer?: string | null;
  /** FOL-595: the member who pays for the call (a user id): the run's
   *  payer, or the person behind a `foldrun login` key. Null or absent:
   *  unattributed. Written on the model_usage row (tool calls too, through
   *  holdToolCall); it changes nothing about what is admitted. */
  payer?: string | null;
  /** FOL-660: the run step's meter id, from its lease: written on the
   *  model_usage row so the call is tied to the step that made it. */
  meter?: string | null;
  /** False: never on the plan's allowance — a login key past its share
   *  whose extra usage the wallet pays; the plan must not stand behind it
   *  on the platform's API keys instead (Codex review, 20 Nov 2026). */
  planCover?: false;
  /** Hosted inference only. Eligibility is a door property, never a credential. */
  funding?: "direct" | "wallet";
  subscriptionLimits?: CallWho["jobLimits"];
  /** Legacy admission, where the credential was already picked. */
  credentialSource?: "login-pool" | "paid";
  /** The pool saw monthly exhaustion alone. Recheck under the plan lock. */
  pooledCreditUsed?: true;
  /** True: platform tools and work in the cloud (a run's step, a host job: judge, grader,
   *  draft, the assistant), paid from the wallet's top-ups alone, as a
   *  wallet-only model is: no plan credit, refused
   *  up front with nothing topped up (owner, 16 Dec 2026: "every thing in
   *  cloud pays from cloud"; the subscription is the /v1/messages door).
   *  Fast Messages calls and their tools also draw on top-ups alone. */
  topUpsOnly?: true;
  /** The logins could not take the subscription's call: hold it on top-up, at
   *  the real price, without asking the subscription again. */
  loginsBusy?: true;
  /** A call moved to the platform key gets no run finishing allowance. */
  noWalletGrace?: true;
}

/**
 * Whether an account may use a provider on the platform's keys now: foldrun's
 * models on and not refused to it (supplyStanding), the provider still
 * offered, and credit left. Null when it may. admitCall asks this for every
 * call; the gateway asks it for an answer it gives itself (a token-count
 * estimate), so no route skips it (Codex review, 10 Nov 2026).
 */
/** Nothing pays for this call: no plan covers it right now (no plan, a
 *  provider or model outside it, a key or call kind it does not pay for, or
 *  an allowance used up) and there is no bought credit behind it. Before
 *  FOL-208 this said plan credits never pay for models; a plan now pays for
 *  what it covers, so the refusal says only what is true in every case —
 *  bought credit pays — and recommends nothing it cannot know (bench and
 *  Codex, 20 Nov 2026). A free account's starter credits pay compute, never tokens. */
/** The payer reason of a wallet-only model's call (wallet-only.ts): its
 *  settlement draws on bought credit only. */
export const WALLET_TOPUP_REASON = "wallet-topup";
/** A subscriber's Claude call past its plan once plan
 *  credit pays Claude only (FOL-784): the top-ups pay it, so it is held
 *  against them and its line is drawn on bought credit alone, never a plan
 *  pot a cap still shuts. Unlike a wallet-only model's call, it counts as
 *  wallet-paid for a run's finishing grace (runSpend). */
export const PAYG_TOPUP_REASON = "wallet-extra-topup";

/** The model a request body names, for a refusal's words; undefined when
 *  the body names none or is not JSON. */
function readModelName(body: Buffer | null): string | undefined {
  if (!body) return undefined;
  try {
    const m = (JSON.parse(body.toString("utf8")) as { model?: unknown }).model;
    return typeof m === "string" && m ? m.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

const OUT_OF_CREDITS = "you're out of credits, so this call was not sent and nothing was charged";

/** No subscription, no new paid call (23 Nov 2026, entitlement.ts). A run
 *  already admitted that has calls behind it finishes as before (its
 *  bounded grace); anything else is refused before the provider is asked.
 *  Null: the account may go on. */
async function subscriptionRefusal(tenant: string, inRun: string | null, ent: Entitlement | null): Promise<Refusal | null> {
  const e = ent ?? (await deps.entitlement(tenant));
  if (e.kind === "unreadable") return { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE };
  if (e.kind !== "none") return null;
  if (inRun && (await deps.runSpend(tenant, inRun)) > 0) return null;
  const { message, code } = noEntitlement(e);
  return { status: 402, message: `foldrun's models: ${message}`, code };
}

/** Whether the account may use the platform's keys at all, and whether it
 *  has bought credit behind the call. `deps.balance` is the bought pot. */
async function standingOf(tenant: string, provider: SupplyProviderName | null): Promise<{ refuse: Refusal } | { funded: boolean }> {
  const standing = supplyStanding(tenant);
  if (!standing.ok) return { refuse: { status: standing.moment ? 503 : 403, message: standing.moment ? standing.reason : `foldrun's models: ${standing.reason}`, ...(standing.moment ? { code: "unavailable" } : {}) } };
  // Asked per call, so taking a provider off the list stops leases already
  // handed out, not only new steps (Codex review).
  if (provider !== null && !offeredProviders().includes(provider)) return { refuse: { status: 403, message: `foldrun's models: ${provider} is no longer offered on this platform` } };
  const balance = await deps.balance(tenant);
  if (balance === null) return { refuse: { status: 403, message: "foldrun's models: not offered on this install" } };
  return { funded: balance > 0 };
}

/** The account checks every call outside a run gets (the gateway's
 *  count_tokens estimate): it stands, and it has bought credit — or, for a
 *  coding agent's call, a plan with room stands behind it as it would for
 *  the call itself (Codex review, 20 Nov 2026). */
export async function accountStands(tenant: string, provider: SupplyProviderName | null, who?: Pick<CallWho, "kind" | "planCover" | "topUpsOnly" | "customer"> & { metered?: boolean }): Promise<Refusal | null> {
  const s = await standingOf(tenant, provider);
  if ("refuse" in s) return s.refuse;
  // A subscription first (23 Nov 2026): the same rule as the call itself,
  // so an estimate is not a way to reach a provider without one.
  const ent = await deps.entitlement(tenant, "model");
  // Charged for nothing: stands as the call itself does (admitCall).
  if (ent.kind === "exempt" && ent.reason === "operator") return null;
  const sub = await subscriptionRefusal(tenant, null, ent);
  if (sub) return sub;
  // A local catalogue has no provider or charge to reserve.
  if (provider === null) return null;
  // A wallet-only model (owner, 10 Dec 2026): top-ups, or nothing — the
  // subscription does not cover these providers.
  // The cloud's calls the same (owner, 16 Dec 2026), as admitCall decides
  // them (Codex review).
  // The cloud's Claude on the subscription's credits, as admitCall decides it.
  const credits = ent.kind === "active" && ent.source === "subscription" && provider === "anthropic" && !who?.customer &&
    who?.topUpsOnly === true && who.kind !== "coding" && (await deps.claudeTerms(tenant).catch(() => "old")) === "credits";
  if (credits) return null;
  if (who?.topUpsOnly === true || walletOnlyProvider(provider)) {
    let topped: number | null;
    try {
      topped = await (isClaude(provider) ? deps.toppedUp : deps.spendable)(tenant);
    } catch {
      return { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE };
    }
    return topped !== null && topped > 0 ? null : who?.topUpsOnly === true ? cloudTopUpRefusal() : walletOnlyRefusal(provider);
  }
  // A free Claude route needs standing, regardless of which credential
  // will serve it. There is no charge to reserve against either balance.
  // `metered`: served on foldrun's key, not a login, so it is paid for.
  if (ent.kind === "active" && ent.source === "subscription" && who?.kind === "coding" && provider === "anthropic" && who.metered !== true) return null;
  // No plan, a wallet it paid into (FOL-385): check the money.
  if (ent.kind === "active" && ent.source === "wallet") {
    return s.funded ? null : { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" };
  }
  if (s.funded) return null;
  return { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" };
}

/**
 * Admit one call on the platform's key, or refuse it. `free`: pass it
 * unmetered (still only for an account that stands). `metered`: send
 * `body` (perhaps rewritten) and run the reply through `call`.
 */
/** The server tools foldrun runs and prices per call (FOL-313; docs_read, FOL-303, its look-ups on /v1/docs too). */
export type PricedTool = "web_search" | "web_fetch" | "web_browse" | "docs_read";

/** Subscription credit pays Claude tokens alone (owner, 16 Dec 2026).
 *  Check at the meter too, including old jobs with an unmarked payer.
 *  Operator credentials and self-hosts keep the existing switch. */
function toolUsesTopUps(who: CallWho): boolean {
  return who.topUpsOnly === true || cloudPayerMark(who.tenant).topUpsOnly === true || billing().planClaudeOnly?.() === true;
}

// Preflight and admission must give the same run its finishing grace (owner, 16 Dec 2026).
function payerRunId(who: CallWho): string | null {
  return who.kind === "run" && who.runId ? who.runId : null;
}

/** A cloud step's call. A step that started finishes when the credits run
 *  out (owner, 30 Dec 2026; FOL-445): billing says how far below zero, under
 *  the account's lock, so an empty wallet is not refused before it is asked. */
const finishesStep = (who: CallWho): boolean => !!payerRunId(who) && who.topUpsOnly === true;

/** Refuse an empty wallet before a model round, a file probe or a 202.
 *  Each priced invocation still has to fit under the account lock. */
export async function toolCreditRefusal(who: CallWho, tool: string): Promise<Refusal | null> {
  const { tenant } = who;
  if (!cloudPayerMark(tenant).topUpsOnly || !billing().enabled()) return null;
  try {
    const ent = await deps.entitlement(tenant, "model");
    if (ent.kind === "exempt" && ent.reason === "operator") return null;
    const refused = await subscriptionRefusal(tenant, payerRunId(who), ent);
    if (refused) return refused;
    const usd = await deps.spendable(tenant);
    if (usd !== null && usd > 0) return null;
    // The least a priced call may cost: whether a running step may go on at all.
    if (!finishesStep({ ...who, topUpsOnly: true })) return toolTopUpRefusal(tool);
    const over = await deps.walletOnlyRoom(tenant, 0.000001, "tool", { finish: true });
    return over?.code === WALLET_ONLY_UNFUNDED ? toolTopUpRefusal(tool) : over;
  } catch {
    return { status: 503, message: `foldrun's tools: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE };
  }
}

/** One server-tool call, held before it runs (FOL-313). The round supplies
 *  the account, key and customer limits. The tool pays its own fixed price
 *  from credits, charged only on success. Zero price or no billing: no hold. */
export async function holdToolCall(
  who: CallWho,
  tool: PricedTool,
  provider: SupplyProviderName,
): Promise<{ ok: true; close: (succeeded: boolean) => Promise<void>; /** The meter's row (model_usage.id) and its price, when one was held (FOL-520: a direct tool call keeps it on its tool_calls row, so whoever ends the row settles it). */ hold?: { id: string; usd: number } } | { ok: false; creditError?: CreditError; message: string; /** The meter's own status (a 503 when billing could not be read, a key limit's 429, money's 402). */ status?: number; /** The meter's refusal code, where it has one (wallet_only_unfunded). */ code?: string }> {
  const listed = billing().toolPrice?.(tool);
  // Rounded once to the meter's six places: what the row holds, what its
  // owner (a direct tool call) settles at, and what is funded agree.
  const price = typeof listed === "number" && Number.isFinite(listed) ? Math.round(listed * 1e6) / 1e6 : NaN;
  if (!(price > 0)) {
    // A zero-priced fetch still needs credits to start, but holds nothing.
    const refused = await toolCreditRefusal(who, tool);
    return refused ? { ok: false, ...refused } : { ok: true, close: async () => {} };
  }
  const admitted = await admitCall(who, provider, "POST", "/v1/messages", null, { model: `tool:${tool}`, usd: price });
  if ("refuse" in admitted) return { ok: false, ...admitted.refuse };
  if (!("metered" in admitted)) return { ok: true, close: async () => {} };
  const call = admitted.call;
  return {
    ok: true,
    hold: { id: call.id, usd: price },
    // Retried: a close that never lands leaves the row open at its price,
    // which settlement charges (Codex review) — so a failed call tries hard
    // to write its zero.
    close: async (succeeded) => {
      const once = () => call.finish(succeeded ? 200 : 0, true);
      for (let i = 0; ; i++) {
        try {
          await once();
          return;
        } catch (err) {
          if (i < 2) {
            await new Promise((r) => setTimeout(r, 200 * (i + 1)));
            continue;
          }
          // Still not written: keep trying in the background, once a minute
          // for ten, inside the fifteen minutes settlement leaves an open row
          // alone (model-usage.ts unsettledCalls) — then it is an ops error.
          let left = 10;
          const again = () => {
            const t = setTimeout(() => {
              once().catch((e) => (--left > 0 ? again() : opsError("gateway.tool_close_lost", e, { tenant: who.tenant, kind: tool })));
            }, 60_000);
            t.unref?.();
          };
          again();
          throw err;
        }
      }
    },
  };
}

/** FOL-629 (owner 1 Dec 2026: docs and extract are never free): on a billed install a library's docs read with no
 *  price in the console (pricing.tool_docs unset or 0) is not for sale, refused before anything is asked of Context7.
 *  An install without billing reads free, as every tool does there. */
export function docsNotPriced(): boolean {
  const b = billing();
  if (!b.enabled()) return false;
  const listed = b.toolPrice?.("docs_read");
  return !(typeof listed === "number" && Number.isFinite(listed) && listed > 0);
}

/** extract's hold (FOL-569): what the work is held at, then settled at what the engine reported. */
export type ExtractHold =
  | { ok: true; holdId: string | null; splitHoldId?: string; touch: () => Promise<void>; settle: (usd: number) => Promise<void> }
  | { ok: false; message: string; status?: number; code?: string };

/**
 * extract (FOL-569): hold the most one file's reading can cost — the parser's
 * own bound for it (/probe `bound`) at the console's prices — under every
 * rule a tool call meets (admitCall's fixed-price mode, including the
 * key's, the customer's and the account's limits). The
 * hold is a row provider "foldrun", model "tool:extract", margin 1.
 * `settle(usd)` closes it at what the engine reported it read (never more
 * than the hold; 0 for a failure), retried until it lands
 * (closeUntilLanded). `touch` is a sign of life for a long read (an hour of
 * audio), so the meter's sweep never charges the open row whole. No price
 * or no billing: nothing held.
 */
export async function holdExtractCall(who: CallWho, provider: SupplyProviderName | null, usd: number): Promise<ExtractHold> {
  return holdFileCall(who, provider, usd, "tool:extract");
}

/** A single bounded file job. Its ledger label preserves the format for Generate. */
export async function holdFileCall(who: CallWho, provider: SupplyProviderName | null, usd: number, model: "tool:extract" | `tool:generate.${string}`): Promise<ExtractHold> {
  const none: ExtractHold = { ok: true, holdId: null, touch: async () => {}, settle: async () => {} };
  if (!(usd > 0) || !Number.isFinite(usd)) return none;
  const held = await holdCodeCall(who, provider, usd, 0, model);
  if (!held.ok) return held;
  if (!held.holdId) return none;
  const first = held.holdId;
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    ok: true,
    holdId: first,
    touch: async () => {
      await touchCall(first);
    },
    settle: async (charged) => {
      const total = Math.max(0, Math.min(usd, Number.isFinite(charged) ? charged : usd));
      await closeUntilLanded(first, { tokens: zero, costUsd: Math.round(total * 1e6) / 1e6 });
    },
  };
}

/**
 * code_run (FOL-303; owner, 1 Dec 2026: D10): hold the most a code call can
 * cost — its size × its whole timeout at the compute prices in force — under
 * every rule a tool call meets (admitCall's fixed-price mode).
 * The hold's id goes on the code job; the worker
 * settles it at what the command ran (code-jobs.ts settleCodeJob), never
 * more. `release` closes it at zero, for a call that is refused before it
 * is queued. Billing off: no hold, nothing charged.
 */
export type CodeHold =
  | { ok: true; holdId: string | null; release: () => Promise<void>; split?: { hold2Id: string; holdUsd: number } }
  | { ok: false; creditError?: CreditError; message: string; status?: number; /** The meter's refusal code (wallet_only_unfunded, allowance_used…), kept for the door's answer (FOL-784). */ code?: string };

/** Hold the entire tool charge against spendable credits. */
export async function holdCodeCall(who: CallWho, provider: SupplyProviderName | null, usd: number, priceVersion = 0, model = "tool:code_run"): Promise<CodeHold> {
  if (!(usd > 0) || !Number.isFinite(usd)) return { ok: true, holdId: null, release: async () => {} };
  const admitted = await admitCall(who, provider ?? "anthropic", "POST", "/v1/messages", null, { model, usd, priceVersion, standalone: provider === null });
  if ("refuse" in admitted) return { ok: false, ...admitted.refuse };
  if (!("metered" in admitted)) return { ok: true, holdId: null, release: async () => {} };
  const call = admitted.call;
  return { ok: true, holdId: call.id, release: async () => void (await call.finish(0, true)) };
}

/**
 * FOL-508: a Messages or token-count call on pooled supply that names state
 * kept on the provider's side, or whose body cannot be read as a JSON object
 * (it is not sent on for the provider to read its own way). Null when the
 * call is none of the Anthropic-shaped message routes or is clean.
 * A Messages request for fast speed must also pass the fast price check. */
export function bodyStateRefusal(provider: SupplyProviderName, pathname: string, body: Buffer | null): Refusal | null {
  return inspectMessage(provider, pathname, body).refuse ?? null;
}

function inspectMessage(provider: SupplyProviderName, pathname: string, body: Buffer | null): { refuse?: Refusal; fast?: FastPrice } {
  if (SUPPLY_PROVIDERS[provider].format !== "anthropic") return {};
  if (!pathname.endsWith("/v1/messages") && !pathname.endsWith("/v1/messages/count_tokens")) return {};
  const json = jsonObject(body);
  if (!json) return { refuse: { status: 400, message: "the request body is not a JSON object", code: PROVIDER_STATE_CODE } };
  const ref = providerStateRef(json, "pooled");
  if (ref) return { refuse: { status: 400, message: providerStateMessage(ref), code: PROVIDER_STATE_CODE } };
  return typeof json.model === "string" ? messageSpeed(provider, json.model.trim(), pathname.endsWith("/v1/messages") ? json.speed : undefined) : {};
}

type FixedCall = {
  model: string;
  usd: number;
  /** The price snapshot the usd came from (code_run's compute prices); 0 otherwise. */
  priceVersion?: number;
  /** A standalone tool does not require a model provider to be offered. */
  standalone?: boolean;
};

function quoteCall(provider: SupplyProviderName, body: Buffer | null, fast?: FastPrice, fixed?: FixedCall, offer?: ReturnType<typeof bedrockOffer>) {
  const override = offer?.price;
  // A sell card always prices writes. Only the underlying model's list
  // entry tells us whether it accepts Converse cache points.
  const cacheWrites = (model: string) => {
    const capability = offer && (deps.price(provider, offer.target) ?? deps.price(provider, offer.foundationId));
    return (capability ?? deps.price(provider, model))?.cacheWritePerMTok != null;
  };
  const p = SUPPLY_PROVIDERS[provider];
  const ceiling = (model: string) => fast ? Math.min(fast.standard.maxOutputTokens, fast.rate.maxOutputTokens) : (override ?? deps.price(provider, model))?.maxOutputTokens ?? null;
  const read = fixed ? { model: fixed.model, body: Buffer.alloc(0), maxTokens: 0, mediaTokens: 0, inline: undefined } : readCall(p, body ?? Buffer.alloc(0), ceiling, cacheWrites);
  if ("status" in read) return read;
  const modelPrice = fixed ? null : override ?? fast?.standard ?? deps.price(provider, read.model);
  // A model the console's price list does not name is not for sale. Its
  // code says so, so the answer leads with "pick a model foldrun offers",
  // not "check your plan and wallet" (FOL-591: Claude Code's Sonnet 5 calls
  // on a Pro key with room read as a money problem). The status stays 402:
  // the runner's second supply, the review route's unsent claim and older
  // callers branch on it (Codex review).
  if (!fixed && !modelPrice) return { status: 402, message: `${read.model} is not offered here`, code: "model_unavailable" };
  const bad = modelPrice ? priceProblem(p, modelPrice) : null;
  if (bad) return { status: 402, message: `${read.model} is not available yet`, code: "model_unavailable" };
  // Narrowed for the model path below; a tool call never reads it.
  const price = modelPrice as ModelPrice;
  // The rate card a two-card model is held at comes from the call's true
  // prompt bound: every byte a token, each image and a document at their
  // own bounds (FOL-604) — the card is never chosen on a guess.
  const promptBound = fixed ? 0 : read.inline?.documents ? WALLET_BOUND_DOCUMENT_TOKENS : promptBoundOf(read.body.byteLength, read.mediaTokens + (read.inline?.images ?? 0) * WALLET_BOUND_IMAGE_TOKENS);
  const estimateAt = (rate: ModelPrice) => estimateOf(read.body.byteLength, read.maxTokens, rate, read.mediaTokens, true, promptBound);
  const standardEstimate = fixed ? fixed.usd : estimateAt(price);
  // Without a reply, settlement uses the estimate at the speed the caller requested.
  const requestedEstimate = fast ? estimateAt(fast.rate) : standardEstimate;
  // The provider can serve either speed. Reserve enough for either reply.
  const estimate = Math.max(standardEstimate, requestedEstimate);
  // A call an account key's wallet budget pays is held at a true upper
  // bound — every input byte a token — so a close can never take the key
  // past what its owner allowed (Codex review, FOL-208).
  const boundAt = (rate: ModelPrice) => read.inline?.documents
    ? estimateOf(0, read.maxTokens, rate, WALLET_BOUND_DOCUMENT_TOKENS, false, promptBound)
    : estimateOf(read.body.byteLength * 3, read.maxTokens, rate, read.mediaTokens + WALLET_BOUND_EXTRA_TOKENS + (read.inline?.images ?? 0) * WALLET_BOUND_IMAGE_TOKENS, false, promptBound);
  const standardBound = fixed ? fixed.usd : boundAt(price);
  const trueBound = fast ? Math.max(standardBound, boundAt(fast.rate)) : standardBound;
  // The wallet checks the charge on the six-place list amount the row will hold.
  const bound = micro(Math.max(estimate, trueBound));
  const fastHold = fast ? { bound, charge: billing().modelChargeOf?.(bound) ?? bound } : null;
  return { read, price, standardEstimate, requestedEstimate, estimate, trueBound, fastHold };
}

/** The logins could not take the subscription's call. One id an hour: a client says it once. */
const busyNotice = (now = Date.now()): PaidNotice => ({ id: `top-up-pays-busy-${Math.floor(now / 3_600_000) * 3_600_000}`, text: "Claude is busy for your plan right now, so your top-up credits pay for this request, at the standard price. Your plan pays again as soon as it is free.", why: "Claude was busy for the plan" });

type Admission = { refuse: Refusal } | { free: true } | { metered: true; body: Buffer; call: MeteredCall; target?: string; route?: FundedRoute; /** Held on a period's credits, at the discount. */ credits?: true };

// Keep legacy reasons inside the meter. Attach the public answer after
// leaving the plan lock, including refusals of the final hold (owner, 16 Dec 2026).
export async function admitCall(...args: AdmitArgs): Promise<Admission> {
  const judgedOn: { ent?: Entitlement } = {};
  let result = await admit(judgedOn, ...args);
  // A plan bought or renewed by another process is up to ten seconds from
  // this one's kept copy: a refusal for want of money, or of the plan, is
  // looked at once more before it is said.
  if ("refuse" in result && judgedOn.ent && (needsCredits(result.refuse.code) || result.refuse.code === BILLING_UNREADABLE)) {
    const now = await entitlementNow(args[0].tenant).catch(() => null);
    if (now && now.kind !== "unreadable" && !sameEntitlement(now, judgedOn.ent)) result = await admit(judgedOn, ...args);
  }
  if (!("refuse" in result)) return result;
  if (result.refuse.status === 402 && needsCredits(result.refuse.code)) {
    const [who, , , , body, fixed] = args;
    try {
      // Only admission knows whether this call could spend subscription
      // credit. A customer's Claude call spends credits (owner, 16 Dec 2026).
      const error = await creditErrorFor(who.tenant, fixed?.model.replace(/^tool:/, "") ?? readModelName(body), result.directClaude);
      if (error) result.refuse.creditError = result.refuse.limit && !error.message.includes(result.refuse.limit) ? { ...error, message: `${result.refuse.limit} ${error.message}` } : error;
    } catch {
      return { refuse: { status: 503, code: BILLING_UNREADABLE, message: BILLING_UNREADABLE_MESSAGE } };
    }
  }
  return { refuse: result.refuse };
}

/** Read past the kept copy, for a refusal: once a second for one
 *  organization, however many calls it is refused. */
const RECHECK_MS = 1_000;
const rechecks = new Map<string, { at: number; ent: Promise<Entitlement> }>();
function entitlementNow(tenant: string): Promise<Entitlement> {
  const hit = rechecks.get(tenant);
  if (hit && Math.abs(Date.now() - hit.at) < RECHECK_MS) return hit.ent;
  const ent = deps.entitlement(tenant, "model", true);
  if (rechecks.size > 10_000) rechecks.clear();
  rechecks.set(tenant, { at: Date.now(), ent });
  return ent;
}
const sameEntitlement = (a: Entitlement, b: Entitlement): boolean => {
  const of = (e: Entitlement) => (e.kind === "active" ? `${e.source} ${e.plan} ${e.paidThrough}` : e.kind);
  return of(a) === of(b);
};

type AdmitArgs = Parameters<typeof admit> extends [unknown, ...infer A] ? A : never;
async function admit(
  /** Out: the entitlement this admission was decided on. */
  judgedOn: { ent?: Entitlement },
  who: CallWho,
  provider: SupplyProviderName,
  method: string,
  pathname: string,
  body: Buffer | null,
  /** A server tool's call at a fixed price (FOL-313, holdToolCall): the
   *  same account, key and customer limits as a model call, but its row
   *  is provider "foldrun", model "tool:<name>", at this price, margin 1;
   *  `provider` is the round's when the call comes from a model. */
  fixed?: FixedCall,
): Promise<Admission & { directClaude?: boolean }> {
  const p = SUPPLY_PROVIDERS[provider];
  const rule = fixed ? "metered" : routeRule(p, method, pathname);
  if (!rule) return { refuse: { status: 403, message: `foldrun's models: ${method} ${pathname} is not a ${provider} model route` } };
  // FOL-508: a call on the platform's key is pooled supply — nothing kept on
  // the provider's side, on the free route too (a token count reaches the
  // provider as well; readCall below runs on the metered one only).
  const { fast, refuse } = fixed ? {} : inspectMessage(provider, pathname, body);
  if (refuse) return { refuse };
  const standing = supplyStanding(who.tenant);
  if (!standing.ok) return { refuse: { status: standing.moment ? 503 : 403, message: standing.moment ? standing.reason : `foldrun's models: ${standing.reason}`, ...(standing.moment ? { code: "unavailable" } : {}) } };
  // Price the fast hold synchronously with messageSpeed's margin check, before
  // an account read or the wallet lock can span a pricing change.
  const fastQuote = fast ? quoteCall(provider, body, fast) : null;
  const stands = await standingOf(who.tenant, fixed?.standalone ? null : provider);
  if ("refuse" in stands) return { refuse: stands.refuse };
  // A call that belongs to a run in flight (a step's own calls carry its run).
  const inRun = payerRunId(who);
  // A subscription before anything else (23 Nov 2026): a balance alone no
  // longer pays for a new call. Before the free routes too — a token count
  // reaches the provider as well.
  let ent = (judgedOn.ent = await deps.entitlement(who.tenant, "model"));
  const unsubscribed = await subscriptionRefusal(who.tenant, inRun, ent);
  if (unsubscribed) return { refuse: unsubscribed };
  let subscribed = ent.kind === "active" && ent.source === "subscription";
  // Who may pay for Claude, and so where it may go, is decided here: once one
  // wallet applies, a call that does not say who pays is refused.
  const claude = !fixed && provider === "anthropic";
  let terms: ClaudeTerms = "old";
  if (claude && ent.kind !== "exempt") {
    try {
      terms = await deps.claudeTerms(who.tenant);
    } catch {
      return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
    }
    // The terms were read now, the entitlement perhaps ten seconds ago. Where
    // they disagree it is asked again: the read of the terms renewed its copy.
    if (terms !== "old" && ent.kind === "active" && subscribed !== (terms === "credits")) {
      ent = judgedOn.ent = await deps.entitlement(who.tenant, "model");
      const gone = await subscriptionRefusal(who.tenant, inRun, ent);
      if (gone) return { refuse: gone };
      subscribed = ent.kind === "active" && ent.source === "subscription";
    }
    if (terms !== "old" && rule === "metered" && who.funding !== "direct" && who.funding !== "wallet") {
      opsLog("error", "gateway.claude_payer_unknown", { tenant: who.tenant, kind: who.kind });
      return { refuse: { status: 503, message: "foldrun's models: this call could not be started. Nothing was charged; try again in a moment", code: "unavailable" } };
    }
  }
  // On the subscription's credits, from a computer or in the cloud alike.
  // Fast mode, batches and an end customer's calls are top-up's.
  const onCredits = terms === "credits" && subscribed && !fast && !who.customer && !batchMeterAttempt.getStore();
  if (rule === "free" && onCredits) return { free: true };
  // Token counts and model lists are free even when the provider would
  // charge for a message. Keep the standing and provider checks above.
  if (rule === "free" && subscribed && who.kind === "coding" && !who.topUpsOnly && provider === "anthropic") return { free: true };
  const toolTopUp = !!fixed && toolUsesTopUps(who);
  const cloudCall = who.topUpsOnly === true && !onCredits;
  const finish = finishesStep(who);
  const walletOnlyCall = !!fast || cloudCall || toolTopUp || (!fixed && walletOnlyProvider(provider));
  // Claude at the real price is top-up's alone; the rest may draw on a
  // subscription's credits too.
  const claudeCall = !fixed && isClaude(provider, readModelName(body));
  const exemptAccount = ent.kind === "exempt" && ent.reason === "operator";
  let toppedUp: number | null = null;
  const emptyRefusal = (): Refusal =>
    fixed && toolTopUp ? toolTopUpRefusal(fixed.model, fixed.usd)
      : fast ? walletOnlyRefusal(provider, `${readModelName(body)} fast mode`)
        : cloudCall ? cloudTopUpRefusal() : walletOnlyRefusal(provider, readModelName(body));
  if (walletOnlyCall && !exemptAccount) {
    try {
      toppedUp = await (claudeCall ? deps.toppedUp : deps.spendable)(who.tenant);
    } catch {
      return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
    }
    if (!(toppedUp !== null && toppedUp > 0) && !finish) return { refuse: emptyRefusal() };
  }
  // Credits always pay past subscription credit, subject to the monthly limit (owner, 16 Dec 2026).
  const walletOnly = ent.kind === "active" && ent.source === "wallet";
  const claudeMessage = subscribed && !fixed && !walletOnlyCall && provider === "anthropic" &&
    pathname === "/v1/messages" && (who.kind === "coding" || onCredits) && !who.customer;
  const routing = !fixed && rule === "metered" && who.funding !== undefined;
  const directClaude = claudeMessage && (routing ? who.funding === "direct" || onCredits : who.credentialSource === "login-pool");
  const jobLimits = routing && subscribed && who.subscriptionLimits ? who.subscriptionLimits : who.jobLimits;
  const pooledClaude = directClaude && (routing || who.pooledCreditUsed === true);
  // A just-completed top-up may still be absent from standingOf's cache.
  // A paid Claude key, like pooled overage, checks fresh funds under the lock.
  let paidFromCredits = !routing && claudeMessage && who.credentialSource === "paid";
  let paidNotice: PaidNotice | undefined;
  const cover = !routing && directClaude && who.planCover !== false ? await deps.planCover(who.tenant, provider) : null;
  if (cover?.kind === "unreadable") return { refuse: { status: 503, message: "foldrun's models: this organization's plan could not be read just now — try again in a moment", code: BILLING_UNREADABLE } };
  const onPlan = cover?.kind === "covered";
  const extraOnly = !walletOnlyCall && ((subscribed && cover === null) || walletOnly);
  // An account charged for nothing — every leg waived by the operator — is
  // not refused for an empty wallet: its cloud runs are not (credits.ts
  // gate), and one door serves both the same (owner, 23 Nov 2026). The call
  // is still metered; settlement charges it nothing (waive.models). Not the
  // platform's own account by name: settlement still debits it.
  const exempt = exemptAccount;
  // A wallet-only call's money is its top-ups, checked above.
  const funded = onPlan || exempt || walletOnlyCall ? true : stands.funded;
  if (rule === "free") {
    // A model list or a token count costs nothing: it passes for an account
    // that stands, and a run in flight keeps counting its tokens at zero.
    if (!funded && !inRun) return { refuse: { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" } };
    return { free: true };
  }

  // Only a metered call waits for the plan's reset: a model list or a token
  // count above costs nothing and passes as it always did (Codex review).
  // An account with a plan has its payer decided below, under its lock, on
  // a read the sweep cannot move half-way (Codex review, 20 Nov 2026); the
  // read above only says whether there is a plan.
  const planned = cover !== null || pooledClaude;
  // Price both possible outcomes before the allowance lock. Only the plan
  // quote may weigh subscription credit. Sell rates already include markup.
  const managed = !fixed && (provider === "bedrock" || (routing && provider === "anthropic")) && managedBedrock();
  const named = readModelName(body) ?? "";
  const paidRoutes = claude && terms !== "old" ? paidClaudeRoutes(who.tenant) : null;
  // Priced by Bedrock only where a call may go there.
  const offer = managed && (!paidRoutes || paidRoutes.includes("bedrock")) ? bedrockOffer(provider, named) : undefined;
  const unavailable = { status: 503, code: "model_unavailable", message: `${named.slice(0, 80) || "this model"} can't be paid from credits right now` };
  if (managed && fast) return { refuse: { status: 400, code: "invalid_request", message: "Fast mode is not available for this model. Use standard speed." } };
  const poolFirst = paidRoutes ? paidRoutes.includes("pool") : claudePoolFirst(who.tenant, provider);
  // The platform's Anthropic API key as a paid route (models.claude_route,
  // 22 Dec 2026): only where the order names it and the key is here.
  const apiRoute = routing && provider === "anthropic" && ((paidRoutes ?? claudeRouteOrder(who.tenant))?.includes("api") ?? false) && !!supplyKeyOf("anthropic", named);
  const missingWalletSupply = managed && !offer && !poolFirst && !apiRoute;
  if (missingWalletSupply && !planned) return { refuse: unavailable };
  const planQuote = planned ? fastQuote ?? quoteCall(provider, body, undefined, fixed) : null;
  // One wallet: top-up pays the route that serves the call, so each has its
  // own card and the hold is at the dearer. An approval with no long prompt
  // card takes the list's: a long prompt is never sold as a short one.
  const listed = offer && paidRoutes ? deps.price(provider, offer.model) : null;
  const onList = listed ? soldAt(listed, chargeMargin()) : null;
  const cards = offer && paidRoutes ? { bedrock: offer.price.over || !onList?.over ? offer.price : { ...offer.price, over: notBelow(onList.over, offer.price) }, api: ((apiRoute || poolFirst) && onList) || null } : null;
  const priced = offer && cards ? { ...offer, price: cards.api ? dearer(cards.bedrock, cards.api) : cards.bedrock } : offer;
  const quote = offer && !fast ? quoteCall(provider, body, undefined, fixed, priced)
    : planQuote ?? fastQuote ?? quoteCall(provider, body, undefined, fixed);
  if ("status" in quote) return { refuse: quote };
  if (offer && offer.model !== quote.read.model) return { refuse: unavailable };
  if (planQuote && "status" in planQuote && planQuote.code !== "model_unavailable") return { refuse: planQuote };
  const subscription = planQuote && !("status" in planQuote) ? planQuote : null;
  let { read, price, standardEstimate, requestedEstimate } = quote;
  const { estimate, trueBound, fastHold } = quote;
  const chargeOf = (usd: number) => (fixed || offer ? usd : billing().modelChargeOf?.(usd) ?? usd);
  const walletBound = jobLimits?.walletUsd !== undefined ? trueBound : estimate;
  // The wallet's rule: bought credit, or, at zero, a run already on the
  // platform's keys finishing inside its allowance — its first call had
  // bought credit behind it. A login's extra usage is the wallet's alone:
  // never a run's finish grace, which would take the balance below zero.
  const walletRefusal = async (): Promise<Refusal | null> => {
    if (stands.funded || exempt || walletOnlyCall || paidFromCredits) return null;
    if (!inRun || who.planCover === false) return { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" };
    // Only a run the wallet already paid for finishes on its grace: calls
    // a plan covered had no bought credit behind them (Codex review).
    const spent = await deps.runSpend(who.tenant, inRun, true);
    if (!(spent > 0)) return { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" };
    const grace = deps.finishGraceUsd();
    const next = spent + chargeOf(estimate);
    if (next > grace) return { status: 402, code: "extra_usage_unfunded", message: `you ran out of credits and this run could not finish. Top up and run it again` };
    return null;
  };
  // A pooled Claude call checks bought credits fresh under the lock
  // below. A cached zero here must not hide a just-completed top-up.
  if (!funded && !planned) {
    const refused = await walletRefusal();
    if (refused) return { refuse: refused, directClaude };
  }
  const customerDailyUsd = who.customer ? (await customerLimits(who.tenant)).dailyModelUsd : null;
  const dailyUsd = standing.dailyUsd;
  const paygTopUp = subscribed && billing().planClaudeOnly?.() === true;
  const reasonOf = (covered: boolean, again: PlanCover | null): string =>
    walletOnlyCall ? WALLET_TOPUP_REASON : covered ? "plan" : paygTopUp ? PAYG_TOPUP_REASON : who.planCover === false ? "wallet-login" : again?.kind === "wallet" || subscribed ? "wallet-extra-usage" : "wallet";
  // A call a plan stands behind is held at the price list (margin 1): the
  // allowance weighs list prices (FOL-578) and the wallet pays nothing for
  // it, so the key's usage line and its limits read what the plan counts.
  // Only what the wallet pays carries the console's margin (FOL-590). One
  // wallet: subscription credits pay the list price over the plan's discount.
  const walletMargin = () => offer ? 1 : fast?.margin ?? chargeMargin();
  const reserve = async (covered: boolean, reason = reasonOf(covered, cover), bound = walletBound, planHold = subscription?.estimate ?? estimate, credits?: { margin: number; subPeriod: string }) => {
    if (covered && subscription) ({ read, price, standardEstimate, requestedEstimate } = subscription);
    const result = await reserveCall(
      {
        tenant: who.tenant, kind: who.kind, runId: who.runId, step: who.step, ...(who.meter ? { meter: who.meter } : {}), job: who.job, provider: fixed ? "foldrun" : provider, model: read.model, estimateUsd: covered ? planHold : bound, billingEstimateUsd: requestedEstimate, priceVersion: fixed ? (fixed.priceVersion ?? 0) : price.version, margin: covered && credits ? credits.margin : fixed || covered ? 1 : walletMargin(), legacyMargin: walletMargin(),
        payerReason: reason,
        ...(fast ? { speed: "fast" } : {}),
        ...(covered ? { covered: true, ...(credits ? { subPeriod: credits.subPeriod } : {}) } : {}),
        ...(jobLimits ? { jobLimits } : {}),
        ...(who.customer ? { customer: who.customer, customerDailyUsd } : {}),
        ...(who.payer ? { payer: who.payer } : {}),
      },
      // A period sold in credits has its own limits, and no other.
      covered && credits ? 0 : dailyUsd,
    );
    return { ...result, covered };
  };
  // An account with a plan: who pays is decided here, under one lock per
  // account that the settlement sweep takes too, with this call's own
  // estimate counted in — so calls at once cannot all fit the same room,
  // and no read sees a call half-way between pending and counted. Each held
  // call weighs on the next one's read (plan-allowance pending).
  type Outcome = { held: Awaited<ReturnType<typeof reserve>> } | { refuse: Refusal };
  // A subscriber's extra usage: the wallet's rule, then the account's own
  // monthly limit with this call's charge in — read under the plan lock, so
  // calls at once at the last dollar cannot all fit (23 Nov 2026).
  const onExtra = async (reason: string, limit?: string, finishing = finish): Promise<Outcome> => {
    // No wallet route to this model: a plan's limit is why the call stops,
    // so that is said, never "no Bedrock target" (23 Dec 2026).
    if (missingWalletSupply) return { refuse: limit ? { status: 402, message: `${limit} Credits can't pay for this model yet.`, code: "plan_window_full" } : unavailable };
    const refused = await walletRefusal();
    if (refused) return { refuse: refused };
    // The balance is a prepaid limit even without a monthly cap. Check and
    // hold the same upper bound under the plan lock (owner, 16 Dec 2026).
    const bound = subscribed || walletOnly ? Math.max(walletBound, trueBound) : walletBound;
    if (subscribed || walletOnly) {
      const charge = chargeOf(bound);
      let over: Refusal | null;
      try {
        if (reason === PAYG_TOPUP_REASON || paidFromCredits) {
          // This payer has its own allocation of outstanding holds (FOL-784).
          if (paidFromCredits && !finishing && !((await deps.toppedUp(who.tenant) ?? 0) > 0)) return { refuse: { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" } };
          over = await deps.walletOnlyRoom(who.tenant, charge, "payg", { finish: finishing });
        } else {
          const finishingRun = walletOnly && !who.noWalletGrace && !!inRun && (await deps.runSpend(who.tenant, inRun, true)) > 0;
          // Read once under the plan lock. Every call on this account waits
          // for these queries to finish (owner, 16 Dec 2026).
          const usage = await deps.extraUsage(who.tenant);
          over = await deps.extraUsageRoom(who.tenant, charge, walletOnly ? { wallet: true, grace: finishingRun && !stands.funded, usage } : { usage });
        }
      } catch {
        return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
      }
      if (over) return { refuse: { ...over, message: over.message.startsWith("foldrun's ") ? over.message : `foldrun's models: ${over.message}` } };
    }
    return { held: await reserve(false, reason, bound) };
  };
  // The same reads and rule as onExtra's for a wallet call. A read that fails
  // is no answer here: each call then asks for itself, and says so.
  const roomForTurn = async (usd: number): Promise<boolean> => {
    try {
      const usage = await deps.extraUsage(who.tenant);
      return (await deps.extraUsageRoom(who.tenant, usd, { wallet: true, grace: false, usage })) === null;
    } catch {
      return false;
    }
  };
  const outcome: Outcome = planned
    ? await deps.planLock(who.tenant, async (): Promise<Outcome> => {
        if (!subscription) {
          // A wallet-only Claude version has no allowance valuation.
          paidFromCredits = true;
          return onExtra(PAYG_TOPUP_REASON);
        }
        if (onCredits && who.loginsBusy) {
          paidFromCredits = true;
          paidNotice = busyNotice();
          // Its credits are there, the logins are not: a wait, nothing to finish below zero.
          return onExtra(PAYG_TOPUP_REASON, undefined, false);
        }
        const coverAt = (estimateUsd: number) => deps.planCover(who.tenant, provider, { model: subscription.read.model, estimateUsd, ...(pooledClaude ? { pooled: true } : {}) });
        let planHold = subscription.estimate;
        let again = await coverAt(planHold);
        // The worst case prices the whole prompt as new. A long conversation
        // is nearly all cached, so near a limit that hold is many times the
        // call's cost and refuses one that fits (23 Dec 2026): ask once more
        // with what this key's recent calls left cached at the cache's price.
        // A key with its own dollar cap keeps the worst case: that cap is a promise.
        // Accepted: the cached prompt is the key's and the model's, not known
        // to be this conversation's, so a new long chat right after another can
        // pass the window by about one call. One at a time (warmPromptTokens is
        // 0 while a call is open), and what it really cost refuses the next.
        // A call whose pod dies is closed at this smaller hold.
        if (again?.kind === "wallet" && directClaude && !fast && who.job && jobLimits?.capUsd == null && jobLimits?.dailyUsd == null) {
          const warm = await deps.warmPrompt(who.tenant, who.job, provider, subscription.read.model).catch(() => 0);
          const hold = warm > 0 ? warmEstimateOf(planHold, subscription.read.body.byteLength, warm, subscription.price) : planHold;
          if (hold < planHold) {
            const warmCover = await coverAt(hold);
            if (warmCover?.kind === "covered") [again, planHold] = [warmCover, hold];
          }
        }
        if (pooledClaude && !again) return { refuse: { status: 503, code: BILLING_UNREADABLE, message: BILLING_UNREADABLE_MESSAGE } };
        if (again?.kind === "covered") return { held: await reserve(true, "plan", walletBound, planHold, again.credits) };
        if (directClaude && (again?.kind === "refused" || again?.kind === "wallet") && again.creditUsed) {
          paidFromCredits = true;
          if (again.kind === "wallet") paidNotice = again.notice;
          const limit = again.kind === "wallet" ? again.limit : undefined;
          const got = await onExtra(PAYG_TOPUP_REASON, limit);
          // Out of top-up too: when the subscription's credits come back is said first.
          if ("refuse" in got && limit && again.kind === "wallet" && again.oneWallet) got.refuse.limit = limit;
          return got;
        }
        if (routing && again?.kind === "refused" && again.final) return { refuse: { status: 503, code: "plan_share_unset", message: again.message } };
        if (again?.kind === "refused") {
          return { refuse: { status: 402, message: `foldrun's models: ${again.message}`, code: "allowance_used" } };
        }
        if (again?.kind === "unreadable") return { refuse: { status: 503, message: "foldrun's models: this organization's plan could not be read just now — try again in a moment", code: BILLING_UNREADABLE } };
        // Past the allowance or the plan just ended: the wallet, by its rule.
        return onExtra(reasonOf(false, again), again?.kind === "wallet" ? again.limit : undefined);
      })
    : extraOnly && !onPlan
      ? walletOnly && stands.funded
        ? await walletTurn<Outcome>(who.tenant, roomForTurn, {
            chargeUsd: chargeOf(Math.max(walletBound, trueBound)),
            hold: async () => ({ held: await reserve(false, reasonOf(false, cover), Math.max(walletBound, trueBound)) }),
            alone: () => onExtra(reasonOf(false, cover)),
          })
        : await deps.planLock(who.tenant, () => onExtra(reasonOf(false, cover)))
      : walletOnlyCall && !exempt
        ? // Top-ups only: the money and the monthly limit read under the
          // account's lock with this call's charge in, so calls at once
          // cannot all fit the last cent (Codex review). Held at its true
          // bound where a limit binds, as extra usage is.
          await deps.planLock(who.tenant, async (): Promise<Outcome> => {
            // Held at its true bound: the top-ups are a prepaid limit, so a
            // call must not be able to settle past them (Codex review).
            const bound = fastHold?.bound ?? Math.max(walletBound, trueBound);
            let over: Refusal | null;
            try {
              over = await deps.walletOnlyRoom(who.tenant, fastHold?.charge ?? chargeOf(bound), toolTopUp ? "tool" : claudeCall ? "claude" : undefined, { finish });
            } catch {
              // A read that failed: a wait, nothing sent or held (Codex review).
              return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
            }
            if (over?.code === WALLET_ONLY_UNFUNDED && finish && !(toppedUp !== null && toppedUp > 0)) return { refuse: emptyRefusal() };
            if (over) return { refuse: { ...over, message: over.message.startsWith("foldrun's ") ? over.message : `foldrun's models: ${over.message}` } };
            return { held: await reserve(false, WALLET_TOPUP_REASON, bound) };
          })
        : { held: await reserve(walletOnlyCall ? false : onPlan) };
  if ("refuse" in outcome) return { refuse: outcome.refuse, directClaude };
  const held = outcome.held;
  if (!held.ok) return { refuse: { status: 429, message: `foldrun's models: ${held.reason}`, code: held.organization ? "organization_daily_limit" : "key_limit" }, directClaude };

  let reader: UsageReader | null = null;
  // The outcome is decided by the first finish; its write is retried by any
  // later one until it lands — a failed write must never leave the row open
  // at its estimate for a call the provider refused (Codex review).
  let decided: { tokens: UsageTokens; costUsd: number } | { estimated: true; costUsd?: number } | null = null;
  let result: { costUsd: number; estimated: boolean; landed?: boolean } = { costUsd: 0, estimated: false };
  let saved = false;
  let route: ServedRoute | undefined;
  // A sign of life at most once a minute while the reply comes in: the
  // sweep leaves a call that shows one alone, however long it streams
  // (FOL-592). A failed touch costs nothing: the next chunk tries again.
  // Its hold, written just now, is the first.
  let lastBeat = Date.now();
  const beat = () => {
    const t = Date.now();
    if (t - lastBeat < 60_000) return;
    lastBeat = t;
    void touchCall(held.id).catch(() => {
      lastBeat = 0;
    });
  };
  const call: MeteredCall = {
    ...(paidFromCredits || (fast && !exempt) ? { paidFromCredits: true } : {}),
    ...(paidNotice ? { paidNotice } : {}),
    id: held.id,
    provider,
    model: read.model,
    ...(fast ? { fastMode: true } : {}),
    servedBy(by) {
      route = by;
      const card = held.covered ? null : by === "api" || by === "login" ? cards?.api : by === "bedrock" ? cards?.bedrock : null;
      if (!card || !offer) return;
      price = card;
      const own = quoteCall(provider, body, undefined, undefined, { ...offer, price: card });
      if (!("status" in own)) ({ standardEstimate, requestedEstimate } = own);
    },
    start(contentType) {
      reader = new UsageReader(p.format, contentType);
      beat();
    },
    feed(chunk) {
      reader?.feed(chunk);
      beat();
    },
    async finish(status, complete) {
      if (saved) return result;
      if (!decided && fixed) {
        // A tool call: its price when it worked, nothing when it did not.
        const ok = status >= 200 && status < 300;
        decided = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: ok ? fixed.usd : 0 };
        result = { costUsd: ok ? fixed.usd : 0, estimated: false };
      }
      if (!decided) {
        if (status < 200 || status >= 300) {
          decided = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 };
          result = { costUsd: 0, estimated: false };
        } else {
          // A reply cut off (by the caller, the line or the provider), or
          // ended on an error event, is charged what it used so far where its
          // format says (Anthropic's stream: FOL-589), else at its estimate;
          // one that ended as its format ends but never said its output
          // (MiMo) stays at its estimate. Charging only what streamed gives a
          // client that hangs up nothing for free: it is billed every token
          // it was sent, and what it was not sent it never had.
          const usage = reader?.billable(complete, () => Math.min(read.maxTokens ?? price.maxOutputTokens, price.maxOutputTokens)) ?? null;
          const fastPrice = reader?.fast === false ? undefined : fast;
          if (!usage) {
            // Billed at the estimate, never at a wallet bound held above it (Codex).
            const costUsd = fastPrice ? requestedEstimate : standardEstimate;
            decided = { estimated: true, costUsd };
            result = { costUsd, estimated: true };
          } else {
            const cost = costOf(usage, fastPrice?.rate ?? price);
            decided = { tokens: usage, costUsd: cost };
            result = { costUsd: cost, estimated: false };
          }
        }
      }
      // A failed write is retried until it lands (closeUntilLanded): the row
      // left open would be charged at its estimate, a refused call included.
      const closed = await closeUntilLanded(held.id, { ...decided, ...(fast && reader?.fast === false ? { speed: "standard" as const } : {}), ...(route ? { route } : {}) });
      saved = true;
      result = { ...result, landed: closed.landed };
      return result;
    },
  };
  return { metered: true, body: read.body, call, ...(held.covered && terms === "credits" ? { credits: true as const } : {}), ...(!held.covered && offer ? { target: offer.target } : {}), ...(routing ? { route: fundedRoute(held.covered, read.model, held.id, poolFirst, apiRoute, paidRoutes?.filter((r) => r === "pool" || (r === "api" ? apiRoute : !managed || !!offer))) } : {}) };
}
