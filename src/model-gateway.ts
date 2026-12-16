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

import { StringDecoder } from "node:string_decoder";
import { micro } from "./ledger.ts";
import { customerLimits } from "./customers.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { SUPPLY_PROVIDERS, isSupplyProvider, shapeRequest, type SupplyProvider, type SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { billing, type ExtraUsage, type PlanCover } from "./billing.ts";
import { BILLING_UNREADABLE, BILLING_UNREADABLE_MESSAGE, entitlementOf, noEntitlement, type Entitlement } from "./entitlement.ts";
import { databaseEnabled, withNamedLock } from "./db.ts";
import { setting, supplyStanding } from "./settings.ts";
import { supplyKey } from "./model-keys.ts";
import { POT_KEY_REASON, POT_REASON, callsOfRun, closeUntilLanded, reserveCall, touchCall, type UsageKind, type UsageTokens } from "./model-usage.ts";
import { PROVIDER_STATE_CODE, providerStateMessage, providerStateRef } from "./gateway-body-checks.ts";
import { cloudPayerMark, cloudTopUpRefusal, toolTopUpRefusal, toppedUpUsd, walletOnlyProvider, walletOnlyRefusal } from "./wallet-only.ts";
import { converseUsage } from "../../foldrun-core/src/converse.ts";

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
  /** What the account can spend on foldrun's models, USD: its BOUGHT
   *  credit — never plan credit, which pays for compute, storage and network
   *  only. Null where nothing is billed. */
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
  /** A plan's cover for a run's calls (billing().planCover), or null. */
  planCover(tenant: string, provider: string, incoming?: { model: string; estimateUsd: number }): Promise<PlanCover | null>;
  /** What the plan has left for a foldrun tool, in dollars (billing().planRoomUsd); null: no plan or no limit. */
  planRoom(tenant: string, provider: string): Promise<number | null>;
  /** Runs `fn` alone among an account's plan-covered admissions (a lock
   *  across every copy of the gateway): the plan's room is read again and
   *  the call held in one step (Codex review, 20 Nov 2026). */
  planLock<T>(tenant: string, fn: () => Promise<T>): Promise<T>;
  /** Whether the account may start new paid work (entitlement.ts), asked at
   *  `door` (FOL-713 B3c: "model" for the calls the pot funds; none for
   *  what stays held for a switched account). */
  entitlement(tenant: string, door?: "model"): Promise<Entitlement>;
  /** FOL-713 B3c: whether the account's new calls are funded on the plan pot
   *  (billing().meterPot), with what that admission reads first; null: not. */
  meterPot(tenant: string): Promise<{ walletOnly: boolean; waived: unknown } | null>;
  /** The account's extra usage this period (on, limit, spent), or null. */
  extraUsage(tenant: string): Promise<ExtraUsage | null>;
  /** What the account's wallet top-ups hold (wallet-only.ts), null where
   *  nothing is billed: what pays a wallet-only model, never plan credit. */
  toppedUp(tenant: string): Promise<number | null>;
  /** Whether a wallet-only call's charge fits the top-ups beside what is
   *  held, and the monthly limit (billing().walletOnlyRoom). Null: it does. */
  walletOnlyRoom(tenant: string, usd: number, what?: "tool" | "run" | "payg"): Promise<Refusal | null>;
  /** Whether `usd` more of extra usage fits under the monthly limit. */
  /** `usage`: the account's extra usage as this admission already read it
   *  under the same lock — judged on that, not read a second time. */
  extraUsageRoom(tenant: string, usd: number, opts?: { finishing?: boolean; grace?: boolean; wallet?: boolean; usage?: ExtraUsage | null }): Promise<Refusal | null>;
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
    // The bought pot (credits.ts creditBuckets), not the total. A build
    // that has no pots answers the total: there plan and bought are one.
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
  planRoom: async (tenant, provider) => (await billing().planRoomUsd?.(tenant, provider)) ?? null,
  planLock: (tenant, fn) => (databaseEnabled() ? planLockLocal(tenant, () => withNamedLock(`plan-admit:${tenant}`, fn, 10_000)) : fn()),
  entitlement: (tenant, door) => entitlementOf(tenant, door ? { door } : {}),
  meterPot: async (tenant) => (await billing().meterPot?.(tenant)) ?? null,
  extraUsage: async (tenant) => (await billing().extraUsage?.(tenant)) ?? null,
  toppedUp: (tenant) => toppedUpUsd(tenant),
  // A billing that cannot check the money is a wait, never a yes (Codex review).
  walletOnlyRoom: async (tenant, usd, what) => {
    const b = billing();
    if (!b.walletOnlyRoom) return b.enabled() ? { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } : null;
    return b.walletOnlyRoom(tenant, usd, what);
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
  return isFastPriceRow(provider, model) ? null : deps.price(provider, model);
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
  deps = d ? { ...realDeps, ...(d.balance ? { toppedUp: d.balance, walletOnlyRoom: async () => null } : {}), ...d } : realDeps;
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

/** The platform's key for a supply grant's provider, for the proxy's fill. */
export function supplyKeyOf(provider: string): string | null {
  return isSupplyProvider(provider) ? deps.key(provider) : null;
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
export type Refusal = { status: number; message: string; code?: string; detail?: string };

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
  if (paid) return { status: 400, message: `foldrun's models: ${paid.what} is not offered on the platform's keys (it is billed outside tokens, or keeps or runs something on the provider's side) — use your own key for it`, code: paid.code, detail: paid.detail };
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
  if (typeof media === "string") return { status: 400, message: `foldrun's models: ${media} cannot be priced before the call — attach it inline, or use your own key`, code: "unpriced_media", detail: /container/.test(media) ? "container_file" : /URL or file id/.test(media) ? "file_or_url" : /file id/.test(media) ? "file_id" : /URL/.test(media) ? "url" : "other" };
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
  if (!j) return null;
  if (j.speed !== undefined && j.speed !== "standard") return "speed (fast mode is priced above the standard rate)";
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

function jsonObject(body: Buffer | null): Record<string, unknown> | null {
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
  /** A content block started that is output in itself (a tool call, even
   *  one with no input; a text block that opens with text): FOL-713 B3c's
   *  "delivered nothing" reads it. */
  private blockOutput = false;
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
  /** Whether the reply delivered any output: a text, thinking or tool-input
   *  delta, or an output count above zero (FOL-713 B3c: a pot account's
   *  streamed login reply that delivered none is not charged). */
  deliveredOutput(): boolean {
    return this.streamedBytes > 0 || this.blockOutput || (this.usage?.output ?? 0) > 0;
  }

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
    } else if (ev.type === "content_block_start") {
      const blk = ev.content_block as Record<string, unknown> | undefined;
      const quiet = blk && (blk.type === "text" || blk.type === "thinking") && !(typeof blk.text === "string" && blk.text) && !(typeof blk.thinking === "string" && blk.thinking);
      if (blk && !quiet) this.blockOutput = true;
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
  id: string;
  provider: SupplyProviderName;
  model: string;
  fastMode?: true;
  /** The reply's headers are in: its content type decides how it is read. */
  start(contentType: string | null): void;
  feed(chunk: Uint8Array): void;
  /** `complete`: the reply was read to its end. A reply that was not, or
   *  that reported no usage, is charged what it used so far where its format
   *  says (Anthropic's stream), else at its estimate. A refusal from the
   *  provider (not 2xx), and status 0 (no reply came), cost nothing. */
  finish(status: number, complete: boolean): Promise<{ costUsd: number; estimated: boolean }>;
  /** FOL-713 B3c: the reply about to be read came from a Claude login for an
   *  account whose money is on the plan pot: a streamed reply with no output
   *  answered nothing and closes at nothing (the client sends it again), as
   *  the plan's share never counted one. Set by the door at the final reply
   *  (a retry may have moved the call to an API key). */
  freeEmptyStream?: boolean;
}

/** The kinds of call a plan's credit pays for before the wallet (one door,
 *  owner LOCK 2 Dec 2026: the plan's credit first, then the wallet, for
 *  model calls, the coding agent and the agents inside the platform): a
 *  run, the coding agent, an automation's host jobs (judge, grade, draft)
 *  and the dashboard's assistant (FOL-752; it was left out, so on foldrun's
 *  key it went to the wallet with plan credit left). */
export function isPlanKind(kind: UsageKind): boolean {
  return kind === "run" || kind === "coding" || kind === "judge" || kind === "grade" || kind === "draft" || kind === "assistant";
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
  /** True: platform tools and work in the cloud (a run's step, a host job: judge, grader,
   *  draft, the assistant), paid from the wallet's top-ups alone, as a
   *  wallet-only model is: no plan credit, no pay-as-you-go switch, refused
   *  up front with nothing topped up (owner, 16 Dec 2026: "every thing in
   *  cloud pays from cloud"; the subscription is the /v1/messages door).
   *  Fast Messages calls and their tools also draw on top-ups alone. */
  topUpsOnly?: true;
  /** True: past the plan this call reaches the wallet only by the account's
   *  own pay-as-you-go switch — no "a run in flight finishes" exception. A
   *  run's call moved onto the platform's key because the Claude logins
   *  could not serve it (Codex review, 23 Nov 2026). */
  optInOnly?: true;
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
/** A subscriber's Claude call past its plan (pay as you go on) once plan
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
    return typeof m === "string" && m ? m.slice(0, 120) : undefined;
  } catch {
    return undefined;
  }
}

const OUT_OF_CREDITS = "foldrun's models: out of credits — nothing covers this call and there are no bought credits behind it; buy credits to keep using them";

/** No subscription, no new paid call (23 Nov 2026, entitlement.ts). A run
 *  already admitted that has calls behind it finishes as before (its
 *  bounded grace); anything else is refused before the provider is asked.
 *  Null: the account may go on. */
async function subscriptionRefusal(tenant: string, inRun: string | null, ent: Entitlement | null): Promise<Refusal | null> {
  const e = ent ?? (await deps.entitlement(tenant));
  if (e.kind === "unreadable") return { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE };
  // Held (FOL-713 B3): refused even inside a run — no switched account has
  // work admitted before its doors opened.
  if (e.kind === "held") return { status: 409, message: `foldrun's models: ${e.message}`, code: e.code };
  if (e.kind !== "none") return null;
  if (inRun && (await deps.runSpend(tenant, inRun)) > 0) return null;
  const { message, code } = noEntitlement(e);
  return { status: 402, message: `foldrun's models: ${message}`, code };
}

/** A wallet-only account with pay as you go off (FOL-385): nothing pays. */
const PAYG_OFF: Refusal = { status: 402, message: "foldrun's models: pay as you go is off for this account — turn it on under Billing → Plans (`koder billing pay-as-you-go on`), or choose a plan", code: "pay_as_you_go_off" };
/** PAYG_OFF where the team's brand sells no plan (owner, 15 Dec 2026): no plan to choose. */
const PAYG_OFF_NO_PLANS: Refusal = { status: 402, message: "foldrun's models: pay as you go is off for this team — turn it on under Billing (`foldrun billing pay-as-you-go on`) to spend the wallet", code: "pay_as_you_go_off" };
const paygOff = (ent: Entitlement): Refusal => (ent.kind === "active" && ent.plansSold === false ? PAYG_OFF_NO_PLANS : PAYG_OFF);

/** A provider outside the subscriber's plan: extra usage only, which the
 *  account turns on itself; otherwise said plainly, before any spend. */
function notInPlan(provider: SupplyProviderName, ent: Entitlement): Refusal {
  const plan = ent.kind === "active" ? `${ent.plan} plan` : "plan";
  return { status: 402, message: `foldrun's models: ${provider}'s models are not included in your ${plan} — top up your wallet and turn on pay as you go under Billing → Plans to use them at the listed price`, code: "model_not_in_plan" };
}

/** Whether the account may use the platform's keys at all, and whether it
 *  has bought credit behind the call. `deps.balance` is the bought pot. */
async function standingOf(tenant: string, provider: SupplyProviderName): Promise<{ refuse: Refusal } | { funded: boolean }> {
  const standing = supplyStanding(tenant);
  if (!standing.ok) return { refuse: { status: 403, message: `foldrun's models: ${standing.reason}` } };
  // Asked per call, so taking a provider off the list stops leases already
  // handed out, not only new steps (Codex review).
  if (!offeredProviders().includes(provider)) return { refuse: { status: 403, message: `foldrun's models: ${provider} is no longer offered on this platform` } };
  const balance = await deps.balance(tenant);
  if (balance === null) return { refuse: { status: 403, message: "foldrun's models: not offered on this install" } };
  return { funded: balance > 0 };
}

/** The account checks every call outside a run gets (the gateway's
 *  count_tokens estimate): it stands, and it has bought credit — or, for a
 *  coding agent's call, a plan with room stands behind it as it would for
 *  the call itself (Codex review, 20 Nov 2026). */
export async function accountStands(tenant: string, provider: SupplyProviderName, who?: Pick<CallWho, "kind" | "planCover" | "topUpsOnly">): Promise<Refusal | null> {
  const s = await standingOf(tenant, provider);
  if ("refuse" in s) return s.refuse;
  // A subscription first (23 Nov 2026): the same rule as the call itself,
  // so an estimate is not a way to reach a provider without one.
  const ent = await deps.entitlement(tenant, "model");
  // Charged for nothing: stands as the call itself does (admitCall).
  if (ent.kind === "exempt" && ent.reason === "operator") return null;
  const sub = await subscriptionRefusal(tenant, null, ent);
  if (sub) return sub;
  // A wallet-only model (owner, 10 Dec 2026): top-ups, or nothing — the
  // plan, its pot and the pay-as-you-go switch do not enter into it.
  // The cloud's calls the same (owner, 16 Dec 2026), as admitCall decides
  // them (Codex review).
  if (who?.topUpsOnly === true || walletOnlyProvider(provider)) {
    let topped: number | null;
    try {
      topped = await deps.toppedUp(tenant);
    } catch {
      return { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE };
    }
    return topped !== null && topped > 0 ? null : who?.topUpsOnly === true ? cloudTopUpRefusal() : walletOnlyRefusal(provider);
  }
  // Money on the plan pot (FOL-713 B3c): an estimate costs nothing, and the
  // call itself is funded on the pot when it is made.
  try {
    if (await deps.meterPot(tenant)) return null;
  } catch {
    return { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE };
  }
  if (ent.kind === "active" && ent.source === "subscription") {
    // A subscriber: the plan's provider with room, or extra usage on. A
    // legacy plan honoured to its paid-through date pays as it always did.
    const cover = who?.planCover === false ? null : await deps.planCover(tenant, provider);
    if (cover?.kind === "covered") return null;
    if (cover?.kind === "unreadable") return { status: 503, message: "foldrun's models: this account's plan could not be read just now — try again in a moment", code: BILLING_UNREADABLE };
    if (cover?.kind === "refused") return { status: 402, message: `foldrun's models: ${cover.message}`, code: "allowance_used" };
    const extra = await deps.extraUsage(tenant);
    if (!extra?.on) return notInPlan(provider, ent);
    return s.funded ? null : { status: 402, message: OUT_OF_CREDITS, code: "extra_usage_unfunded" };
  }
  // No plan, a wallet it paid into (FOL-385): its own switch, then money.
  if (ent.kind === "active" && ent.source === "wallet") {
    const extra = await deps.extraUsage(tenant);
    if (!extra?.on) return paygOff(ent);
    return s.funded ? null : { status: 402, message: OUT_OF_CREDITS };
  }
  if (s.funded) return null;
  if (who && isPlanKind(who.kind) && who.planCover !== false) {
    const cover = await deps.planCover(tenant, provider);
    if (cover?.kind === "covered") return null;
    if (cover?.kind === "unreadable") return { status: 503, message: "foldrun's models: this account's plan could not be read just now — try again in a moment" };
  }
  return { status: 402, message: OUT_OF_CREDITS };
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
    const usd = await deps.toppedUp(tenant);
    return usd !== null && usd > 0 ? null : toolTopUpRefusal(tool);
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
): Promise<{ ok: true; close: (succeeded: boolean) => Promise<void>; /** The meter's row (model_usage.id) and its price, when one was held (FOL-520: a direct tool call keeps it on its tool_calls row, so whoever ends the row settles it). */ hold?: { id: string; usd: number } } | { ok: false; message: string; /** The meter's own status (a 503 when billing could not be read, a key limit's 429, money's 402). */ status?: number; /** The meter's refusal code, where it has one (wallet_only_unfunded). */ code?: string }> {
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
  if ("refuse" in admitted) return { ok: false, message: admitted.refuse.message, status: admitted.refuse.status, code: admitted.refuse.code };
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
export async function holdExtractCall(who: CallWho, provider: SupplyProviderName, usd: number): Promise<ExtractHold> {
  const none: ExtractHold = { ok: true, holdId: null, touch: async () => {}, settle: async () => {} };
  if (!(usd > 0) || !Number.isFinite(usd)) return none;
  // Split where the plan has some room but not all of the bound (as code_run's, D10): a read the plan can pay is
  // never moved whole onto the wallet by a bound it will not reach (Codex review). Settled plan first.
  const held = await holdCodeCall(who, provider, usd, 0, "tool:extract");
  if (!held.ok) return held;
  if (!held.holdId) return none;
  const first = held.holdId;
  const split = held.split ?? null;
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    ok: true,
    holdId: first,
    splitHoldId: split?.hold2Id,
    touch: async () => {
      await touchCall(first);
      if (split) await touchCall(split.hold2Id);
    },
    settle: async (charged) => {
      const total = Math.max(0, Math.min(usd, Number.isFinite(charged) ? charged : usd));
      const onFirst = split ? Math.min(total, split.holdUsd) : total;
      await closeUntilLanded(first, { tokens: zero, costUsd: Math.round(onFirst * 1e6) / 1e6 });
      if (split) await closeUntilLanded(split.hold2Id, { tokens: zero, costUsd: Math.round(Math.max(0, total - onFirst) * 1e6) / 1e6 });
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
  | { ok: false; message: string; status?: number; /** The meter's refusal code (wallet_only_unfunded, allowance_used…), kept for the door's answer (FOL-784). */ code?: string };

/** code_run's hold (FOL-303): the worst case (size × whole timeout) under every
 *  rule a tool call meets. Where the plan has some room but not all of it,
 *  the hold is SPLIT (D10, owner 1 Dec 2026): what the plan has left on the
 *  plan, the rest on the wallet, each admitted under the plan lock as any call
 *  is (a second call at once sees the first's part). The wallet's part needs
 *  the account's pay-as-you-go switch like any call past the plan; refused,
 *  the plan's part is released and the call refused (with pay as you go off a
 *  call the plan cannot hold whole is refused). The charge settles plan first
 *  (code-jobs.ts settleCodeJob). */
export async function holdCodeCall(who: CallWho, provider: SupplyProviderName, usd: number, priceVersion = 0, model = "tool:code_run"): Promise<CodeHold> {
  if (!(usd > 0) || !Number.isFinite(usd)) return { ok: true, holdId: null, release: async () => {} };
  const one = async (amount: number): Promise<{ ok: true; call: MeteredCall | null } | { ok: false; message: string; status?: number; code?: string }> => {
    const admitted = await admitCall(who, provider, "POST", "/v1/messages", null, { model, usd: amount, priceVersion });
    // The meter's own status kept (a key limit 429, a billing read 503, money 402), never all shown as payment.
    if ("refuse" in admitted) return { ok: false, message: admitted.refuse.message, status: admitted.refuse.status, code: admitted.refuse.code };
    return { ok: true, call: "metered" in admitted ? admitted.call : null };
  };
  const planKind = isPlanKind(who.kind);
  // A credits-only hold must never split across the plan and wallet (owner, 16 Dec 2026).
  const room = planKind && who.planCover !== false && !toolUsesTopUps(who) ? await deps.planRoom(who.tenant, "foldrun").catch(() => null) : null;
  const micro6 = (n: number) => Math.round(n * 1e6) / 1e6;
  const planPart = room !== null ? micro6(room) : 0;
  if (planPart > 0 && planPart < usd) {
    const first = await one(planPart);
    if (!first.ok) return first;
    const releaseFirst = async () => void (await first.call?.finish(0, true));
    const second = await one(micro6(usd - planPart));
    if (!second.ok) {
      await releaseFirst().catch(() => undefined);
      return second;
    }
    if (!first.call || !second.call) {
      // Not metered here (no billing): one hold or none, as below.
      const only = first.call ?? second.call;
      return { ok: true, holdId: only?.id ?? null, release: async () => void (await only?.finish(0, true)) };
    }
    const a = first.call;
    const b = second.call;
    return {
      ok: true,
      holdId: a.id,
      split: { hold2Id: b.id, holdUsd: planPart },
      release: async () => {
        await a.finish(0, true);
        await b.finish(0, true);
      },
    };
  }
  const got = await one(usd);
  if (!got.ok) return got;
  if (!got.call) return { ok: true, holdId: null, release: async () => {} };
  const call = got.call;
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
};

function quoteCall(provider: SupplyProviderName, body: Buffer | null, fast?: FastPrice, fixed?: FixedCall) {
  const p = SUPPLY_PROVIDERS[provider];
  const ceiling = (model: string) => fast ? Math.min(fast.standard.maxOutputTokens, fast.rate.maxOutputTokens) : deps.price(provider, model)?.maxOutputTokens ?? null;
  const read = fixed ? { model: fixed.model, body: Buffer.alloc(0), maxTokens: 0, mediaTokens: 0, inline: undefined } : readCall(p, body ?? Buffer.alloc(0), ceiling, (model) => deps.price(provider, model)?.cacheWritePerMTok != null);
  if ("status" in read) return read;
  const modelPrice = fixed ? null : fast?.standard ?? deps.price(provider, read.model);
  // A model the console's price list does not name is not for sale. Its
  // code says so, so the answer leads with "pick a model foldrun offers",
  // not "check your plan and wallet" (FOL-591: Claude Code's Sonnet 5 calls
  // on a Pro key with room read as a money problem). The status stays 402:
  // the runner's second supply, the review route's unsent claim and older
  // callers branch on it (Codex review).
  if (!fixed && !modelPrice) return { status: 402, message: `foldrun's models: ${read.model} is not offered on ${provider} — pick a model on the price list`, code: "model_unavailable" };
  const bad = modelPrice ? priceProblem(p, modelPrice) : null;
  if (bad) return { status: 402, message: `foldrun's models: ${read.model} on ${provider} cannot be used yet (${bad})` };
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

export async function admitCall(
  who: CallWho,
  provider: SupplyProviderName,
  method: string,
  pathname: string,
  body: Buffer | null,
  /** A server tool's call at a fixed price (FOL-313, holdToolCall): the
   *  same account, key and customer limits as a model call, but its row
   *  is provider "foldrun", model "tool:<name>", at this price, margin 1;
   *  `provider` is the round's, for the account's standing on it. */
  fixed?: FixedCall,
): Promise<{ refuse: Refusal } | { free: true } | { metered: true; body: Buffer; call: MeteredCall }> {
  const p = SUPPLY_PROVIDERS[provider];
  const rule = fixed ? "metered" : routeRule(p, method, pathname);
  if (!rule) return { refuse: { status: 403, message: `foldrun's models: ${method} ${pathname} is not a ${provider} model route` } };
  // FOL-508: a call on the platform's key is pooled supply — nothing kept on
  // the provider's side, on the free route too (a token count reaches the
  // provider as well; readCall below runs on the metered one only).
  const { fast, refuse } = fixed ? {} : inspectMessage(provider, pathname, body);
  if (refuse) return { refuse };
  const standing = supplyStanding(who.tenant);
  if (!standing.ok) return { refuse: { status: 403, message: `foldrun's models: ${standing.reason}` } };
  // Price the fast hold synchronously with messageSpeed's margin check, before
  // an account read or the wallet lock can span a pricing change.
  const fastQuote = fast ? quoteCall(provider, body, fast) : null;
  const stands = await standingOf(who.tenant, provider);
  if ("refuse" in stands) return { refuse: stands.refuse };
  // A call that belongs to a run in flight (a step's own calls carry its run).
  const inRun = payerRunId(who);
  // A subscription before anything else (23 Nov 2026): a balance alone no
  // longer pays for a new call. Before the free routes too — a token count
  // reaches the provider as well.
  // FOL-713 B3c: a switched account's model calls and per-call tools are
  // funded on the plan pot (door "model"); what has not moved to the pot
  // yet — code_run and extract (B3d), the assistant and drafts (B3e) —
  // still waits on such an account (no door).
  const potHeld = (fixed && (fixed.model === "tool:code_run" || fixed.model === "tool:extract")) || who.kind === "assistant" || who.kind === "draft";
  const ent = await deps.entitlement(who.tenant, potHeld ? undefined : "model");
  const unsubscribed = await subscriptionRefusal(who.tenant, inRun, ent);
  if (unsubscribed) return { refuse: unsubscribed };
  // Its money on the plan pot (decided now, kept on its row): funded by the
  // pot's one rule in the row's own transaction, never the allowance, the
  // extra-usage gate or a run's finishing grace below.
  let pot: Awaited<ReturnType<typeof deps.meterPot>> = null;
  try {
    pot = potHeld ? null : await deps.meterPot(who.tenant);
  } catch {
    // Whether the money is the pot's, or what it needs, could not be read:
    // a wait, never a guess either way.
    return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
  }
  // A wallet-only model (owner, 10 Dec 2026; wallet-only.ts): paid from the
  // wallet's top-ups alone, at the price list — no plan stands behind it
  // (its allowance is not asked), and it needs no pay-as-you-go switch:
  // naming the model is the choice. With nothing topped up it is refused
  // here, before any hold, the free routes too. On the plan pot its hold is
  // funded from bought credit only (billing().fundMeter). An account the
  // operator charges nothing is not refused, as for any model.
  const toolTopUp = !!fixed && toolUsesTopUps(who);
  const cloudCall = who.topUpsOnly === true;
  const walletOnlyCall = !!fast || cloudCall || toolTopUp || (!fixed && walletOnlyProvider(provider));
  const exemptAccount = ent.kind === "exempt" && ent.reason === "operator";
  let toppedUp: number | null = null;
  if (walletOnlyCall && !exemptAccount) {
    try {
      toppedUp = await deps.toppedUp(who.tenant);
    } catch {
      return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
    }
    if (!(toppedUp !== null && toppedUp > 0)) {
      if (fixed && toolTopUp) return { refuse: toolTopUpRefusal(fixed.model, fixed.usd) };
      if (fast) return { refuse: walletOnlyRefusal(provider, `${readModelName(body)} fast mode`) };
      return { refuse: cloudCall ? cloudTopUpRefusal() : walletOnlyRefusal(provider, readModelName(body)) };
    }
  }
  // A Pro or Max subscriber: its allowance, then extra usage by its own
  // switch and limit. A legacy plan honoured to its paid-through date, and
  // an exempt account, pay as they always did.
  const subscribed = ent.kind === "active" && ent.source === "subscription";
  // No plan, a prepaid wallet it paid into (FOL-385): every metered call is
  // pay as you go, by the account's own switch and monthly limit, judged
  // under the plan lock like a subscriber's past its allowance.
  const walletOnly = ent.kind === "active" && ent.source === "wallet";
  // An automation of an account with a plan (15 Nov 2026), or its coding
  // agent through a gateway key — foldrun code on this computer (20 Nov
  // 2026, owner: one platform plan for AI and compute): the plan's
  // allowance stands behind the call in place of bought credit; past it the
  // wallet does only when the account said so, else new work waits for the
  // reset (a run in flight finishes inside the same allowance as below).
  // Decided here, once: the call settles on the payer it was admitted on.
  // A host job of an automation (an eval's judge, a grader, a draft) is the
  // automation's work, under the same plan (one door, 23 Nov 2026: an
  // operator account's judges go through the door now; Codex review); the
  // dashboard's assistant too (isPlanKind, FOL-752).
  const planKind = isPlanKind(who.kind);
  // A tool call's plan cover is the plan's for foldrun's tools ("foldrun").
  const coverProvider = fixed ? "foldrun" : provider;
  const cover = !pot && planKind && who.planCover !== false && !walletOnlyCall ? await deps.planCover(who.tenant, coverProvider) : null;
  if (cover?.kind === "unreadable") return { refuse: { status: 503, message: "foldrun's models: this account's plan could not be read just now — try again in a moment", code: BILLING_UNREADABLE } };
  // Past the allowance a run in flight still finishes on the plan — one
  // that has calls behind it already; only new work waits for the reset.
  const finishing = cover?.kind === "refused" && inRun ? (await deps.runSpend(who.tenant, inRun)) > 0 : false;
  const onPlan = cover?.kind === "covered" || finishing;
  const planRefusal = cover?.kind === "refused" && !finishing ? { status: 402, message: `foldrun's models: ${cover.message}`, code: "allowance_used" } : null;
  // A subscriber's call no plan stands behind — a provider outside the plan,
  // or a login key past its share — is extra usage: only with the account's
  // own switch on (a run in flight the WALLET already paid for finishes as
  // before). Calls the plan covered do not count: a run that starts on a
  // covered provider and then names one outside the plan (a step's own
  // model:, 23 Nov 2026) must not reach the wallet without the switch
  // (Codex review).
  const extraOnly = !pot && !walletOnlyCall && ((subscribed && cover === null) || walletOnly);
  if (extraOnly && (who.optInOnly === true || !(inRun && (await deps.runSpend(who.tenant, inRun, true)) > 0))) {
    const extra = await deps.extraUsage(who.tenant);
    if (!extra?.on && walletOnly) return { refuse: paygOff(ent) };
    if (!extra?.on) return { refuse: who.planCover === false ? { status: 402, message: "foldrun's models: this plan's share is used and pay as you go is off — top up your wallet and turn it on under Billing → Plans to continue, or wait for the reset", code: "allowance_used" } : notInPlan(provider, ent) };
  }
  // An account charged for nothing — every leg waived by the operator — is
  // not refused for an empty wallet: its cloud runs are not (credits.ts
  // gate), and one door serves both the same (owner, 23 Nov 2026). The call
  // is still metered; settlement charges it nothing (waive.models). Not the
  // platform's own account by name: settlement still debits it.
  const exempt = exemptAccount;
  // A wallet-only call's money is its top-ups, checked above.
  const funded = onPlan || exempt || pot !== null || walletOnlyCall ? true : stands.funded;
  if (rule === "free") {
    // A model list or a token count costs nothing: it passes for an account
    // that stands, and a run in flight keeps counting its tokens at zero.
    if (!funded && !inRun) return { refuse: { status: 402, message: OUT_OF_CREDITS } };
    return { free: true };
  }

  // Only a metered call waits for the plan's reset: a model list or a token
  // count above costs nothing and passes as it always did (Codex review).
  // An account with a plan has its payer decided below, under its lock, on
  // a read the sweep cannot move half-way (Codex review, 20 Nov 2026); the
  // read above only says whether there is a plan.
  const planned = cover !== null;
  if (planRefusal && !planned) return { refuse: planRefusal };
  const quote = fastQuote ?? quoteCall(provider, body, undefined, fixed);
  if ("status" in quote) return { refuse: quote };
  const { read, price, standardEstimate, requestedEstimate, estimate, trueBound, fastHold } = quote;
  const chargeOf = (usd: number) => (fixed ? usd : billing().modelChargeOf?.(usd) ?? usd);
  const walletBound = who.jobLimits?.walletUsd !== undefined ? trueBound : estimate;
  // The wallet's rule: bought credit, or, at zero, a run already on the
  // platform's keys finishing inside its allowance — its first call had
  // bought credit behind it. A login's extra usage is the wallet's alone:
  // never a run's finish grace, which would take the balance below zero.
  const walletRefusal = async (): Promise<Refusal | null> => {
    if (stands.funded || exempt || walletOnlyCall) return null;
    if (!inRun || who.planCover === false) return { status: 402, message: OUT_OF_CREDITS };
    // Only a run the wallet already paid for finishes on its grace: calls
    // a plan covered had no bought credit behind them (Codex review).
    const spent = await deps.runSpend(who.tenant, inRun, true);
    if (!(spent > 0)) return { status: 402, message: OUT_OF_CREDITS };
    const grace = deps.finishGraceUsd();
    const next = spent + chargeOf(estimate);
    if (next > grace) return { status: 402, message: `foldrun's models: out of credits — this run used up its $${grace.toFixed(2)} allowance to finish after the balance reached zero; buy credits and run it again` };
    return null;
  };
  if (!funded && !planned) {
    const refused = await walletRefusal();
    if (refused) return { refuse: refused };
  }
  const customerDailyUsd = who.customer ? (await customerLimits(who.tenant)).dailyModelUsd : null;
  // Why the payer is who it is, kept on the row (FOL-208): the plan with
  // room, a run finishing on it, the wallet past the allowance with extra
  // usage on, or the wallet because no plan stands behind this call.
  // A wallet-only model's call is the top-ups' (WALLET_TOPUP_REASON): its
  // settlement line draws on bought credit only (foldrun-admin model-settle).
  // A subscriber's call past its plan once plan credit pays Claude only
  // (FOL-784): the top-ups' (PAYG_TOPUP_REASON), decided at admission.
  const paygTopUp = subscribed && billing().planClaudeOnly?.() === true;
  const reasonOf = (covered: boolean, finishingRun: boolean, again: PlanCover | null): string =>
    walletOnlyCall ? WALLET_TOPUP_REASON : covered ? (finishingRun ? "plan-finishing" : "plan") : paygTopUp ? PAYG_TOPUP_REASON : who.planCover === false ? "wallet-login" : again?.kind === "wallet" || subscribed ? "wallet-extra-usage" : "wallet";
  // A call a plan stands behind is held at the price list (margin 1): the
  // allowance weighs list prices (FOL-578) and the wallet pays nothing for
  // it, so the key's usage line and its limits read what the plan counts.
  // Only what the wallet pays carries the console's margin (FOL-590).
  const walletMargin = () => fast?.margin ?? chargeMargin();
  const reserve = (covered: boolean, reason = reasonOf(covered, finishing, cover), bound = walletBound) =>
    reserveCall(
      {
        tenant: who.tenant, kind: who.kind, runId: who.runId, step: who.step, ...(who.meter ? { meter: who.meter } : {}), job: who.job, provider: fixed ? "foldrun" : provider, model: read.model, estimateUsd: covered ? estimate : bound, billingEstimateUsd: requestedEstimate, priceVersion: fixed ? (fixed.priceVersion ?? 0) : price.version, margin: fixed || covered ? 1 : walletMargin(), legacyMargin: walletMargin(),
        payerReason: reason,
        ...(covered ? { covered: true } : {}),
        ...(who.jobLimits ? { jobLimits: who.jobLimits } : {}),
        ...(who.customer ? { customer: who.customer, customerDailyUsd } : {}),
        ...(who.payer ? { payer: who.payer } : {}),
      },
      standing.dailyUsd,
    );
  // An account with a plan: who pays is decided here, under one lock per
  // account that the settlement sweep takes too, with this call's own
  // estimate counted in — so calls at once cannot all fit the same room,
  // and no read sees a call half-way between pending and counted. Each held
  // call weighs on the next one's read (plan-allowance pending).
  type Outcome = { held: Awaited<ReturnType<typeof reserve>> } | { refuse: Refusal };
  // A subscriber's extra usage: the wallet's rule, then the account's own
  // monthly limit with this call's charge in — read under the plan lock, so
  // calls at once at the last dollar cannot all fit (23 Nov 2026).
  const onExtra = async (reason: string): Promise<Outcome> => {
    // A subscriber's call reaches the wallet only by the account's own
    // switch, read fresh here under the lock — the read above may be a few
    // seconds old, and the switch turned off while this call waited (Codex
    // review, round 2, 23 Nov 2026). Only a run the wallet already paid for
    // finishes without it, as above; a run moved onto the platform's key
    // (optInOnly) never does.
    const walletFinish = async () => who.optInOnly !== true && Boolean(inRun) && (await deps.runSpend(who.tenant, inRun!, true)) > 0;
    // Read once under the lock and judged on throughout (16 Dec 2026): each
    // read is a handful of queries, and every call of the account waits on
    // this lock in turn — three reads of the same thing made a wallet team's
    // calls at once queue for over a second (hosted quality gateway:smoke).
    let usage: { x: ExtraUsage | null } | null = null;
    const extraNow = async () => (usage ??= { x: await deps.extraUsage(who.tenant) }).x;
    if (walletOnly && !(await extraNow())?.on && !(await walletFinish())) return { refuse: paygOff(ent) };
    if (subscribed && !(await extraNow())?.on && !(await walletFinish())) {
      return { refuse: { status: 402, message: "foldrun's models: this call is past your plan and pay as you go is off — top up your wallet and turn it on under Billing → Plans to continue, or wait for the reset", code: "allowance_used" } };
    }
    const refused = await walletRefusal();
    if (refused) return { refuse: refused };
    // Under a monthly limit the call is checked AND held at its worst case
    // (FOL-492, owner 29 Nov 2026): held at its estimate, the last call could
    // close past the limit. Both, or calls at once still pass it (Codex). An
    // account with no limit keeps the estimate.
    let bound = walletBound;
    if (subscribed || walletOnly) {
      const x = await extraNow();
      if (x?.capUsd != null) bound = Math.max(walletBound, trueBound);
      const charge = chargeOf(bound);
      // A wallet-only account's room is also its money, read now against
      // every hold (FOL-385) — except a run the wallet already paid for
      // finishing on the grace above, which only the monthly limit binds.
      const finishingRun = walletOnly && (await walletFinish());
      const over = await deps.extraUsageRoom(who.tenant, charge, walletOnly ? { wallet: true, finishing: finishingRun, grace: finishingRun && !stands.funded, usage: x } : { usage: x });
      if (over) return { refuse: { ...over, message: `foldrun's models: ${over.message}` } };
      // Past the plan once plan credit pays Claude only (FOL-784): the cap
      // is not enough — the top-ups must hold the call too, beside what is
      // already held on them (a plan's credit, shut by its cap or used up,
      // never stands in). Held at the bound the money is judged at.
      if (paygTopUp && reason === PAYG_TOPUP_REASON) {
        bound = Math.max(walletBound, trueBound);
        let short: Refusal | null;
        try {
          short = await deps.walletOnlyRoom(who.tenant, chargeOf(bound), "payg");
        } catch {
          return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
        }
        if (short) return { refuse: { ...short, message: short.message.startsWith("foldrun's ") ? short.message : `foldrun's models: ${short.message}` } };
      }
    }
    return { held: await reserve(false, reason, bound) };
  };
  // A switched account's call (FOL-713 B3c): held at its upper bound, its
  // charge at the margin, its hold funded on the pot in the row's own
  // transaction (billing().fundMeter: the plan first; bought only with pay
  // as you go on, within its limit and what bought holds; Fable outside Max
  // bought-only and only with pay as you go on). A key whose wallet budget
  // is 0 (the plan alone) may not draw bought: said to the funding, never
  // counted as wallet spend (every pot call is uncovered).
  const reservePot = async (facts: NonNullable<typeof pot>) => {
    const planOnly = who.jobLimits?.walletUsd === 0;
    const jobLimits = who.jobLimits ? (planOnly ? { capUsd: who.jobLimits.capUsd, dailyUsd: who.jobLimits.dailyUsd } : who.jobLimits) : undefined;
    const margin = fixed ? 1 : walletMargin();
    // The row's hold as stored (six places), at the margin, rounded as the
    // close rounds its charge (meter-funding.ts, exactly).
    const held = Math.round((fixed ? fixed.usd : trueBound) * 1e6) / 1e6;
    const b = billing();
    if (!b.fundMeter) return { ok: false as const, reason: "this account's billing cannot be read just now", spentUsd: 0, capUsd: 0, refusal: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
    return reserveCall(
      {
        tenant: who.tenant, kind: who.kind, runId: who.runId, step: who.step, ...(who.meter ? { meter: who.meter } : {}), job: who.job, provider: fixed ? "foldrun" : provider, model: read.model,
        estimateUsd: trueBound, billingEstimateUsd: requestedEstimate, priceVersion: fixed ? (fixed.priceVersion ?? 0) : price.version, margin, legacyMargin: walletMargin(),
        // Counted on the key's wallet budget (a positive one) only when this
        // admission counts it: the close moves that counter, and only then.
        payerReason: jobLimits?.walletUsd !== undefined && jobLimits.walletUsd > 0 ? POT_KEY_REASON : POT_REASON,
        ...(jobLimits ? { jobLimits } : {}),
        ...(who.customer ? { customer: who.customer, customerDailyUsd } : {}),
        ...(who.payer ? { payer: who.payer } : {}),
        fund: (t, id) => b.fundMeter!(t, who.tenant, id, { costUsd: held, margin, provider: fixed ? "foldrun" : provider, model: read.model, fixed: !!fixed, planOnly, facts, ...(walletOnlyCall ? { walletOnly: true } : {}) }),
      },
      standing.dailyUsd,
    );
  };
  const outcome: Outcome = pot
    ? { held: await reservePot(pot) }
    : planned
    ? await deps.planLock(who.tenant, async (): Promise<Outcome> => {
        const again = await deps.planCover(who.tenant, coverProvider, { model: read.model, estimateUsd: estimate });
        if (again?.kind === "covered") return { held: await reserve(true, "plan") };
        if (again?.kind === "refused") {
          // A run in flight finishes on the plan; only new work waits.
          if (inRun && !again.final && (await deps.runSpend(who.tenant, inRun)) > 0) return { held: await reserve(true, "plan-finishing") };
          return { refuse: { status: 402, message: `foldrun's models: ${again.message}`, code: "allowance_used" } };
        }
        if (again?.kind === "unreadable") return { refuse: { status: 503, message: "foldrun's models: this account's plan could not be read just now — try again in a moment", code: BILLING_UNREADABLE } };
        // Extra usage on, or the plan just ended: the wallet, by its rule.
        return onExtra(reasonOf(false, false, again));
      })
    : extraOnly && !onPlan
      ? await deps.planLock(who.tenant, () => onExtra(reasonOf(false, false, cover)))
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
              over = await deps.walletOnlyRoom(who.tenant, fastHold?.charge ?? chargeOf(bound), toolTopUp ? "tool" : undefined);
            } catch {
              // A read that failed: a wait, nothing sent or held (Codex review).
              return { refuse: { status: 503, message: `foldrun's models: ${BILLING_UNREADABLE_MESSAGE}`, code: BILLING_UNREADABLE } };
            }
            if (over) return { refuse: { ...over, message: over.message.startsWith("foldrun's ") ? over.message : `foldrun's models: ${over.message}` } };
            return { held: await reserve(false, WALLET_TOPUP_REASON, bound) };
          })
        : { held: await reserve(walletOnlyCall ? false : onPlan) };
  if ("refuse" in outcome) return { refuse: outcome.refuse };
  const held = outcome.held;
  // The pot's own refusal is said as it is (its status and code).
  if (!held.ok) return { refuse: held.refusal ?? { status: 429, message: `foldrun's models: ${held.reason}` } };

  let reader: UsageReader | null = null;
  // The outcome is decided by the first finish; its write is retried by any
  // later one until it lands — a failed write must never leave the row open
  // at its estimate for a call the provider refused (Codex review).
  let decided: { tokens: UsageTokens; costUsd: number } | { estimated: true; costUsd?: number } | null = null;
  let result: { costUsd: number; estimated: boolean } = { costUsd: 0, estimated: false };
  let saved = false;
  // A sign of life at most once a minute while the reply comes in: the
  // sweep leaves a call that shows one alone, however long it streams
  // (FOL-592). A failed touch costs nothing: the next chunk tries again.
  let lastBeat = 0;
  const beat = () => {
    const t = Date.now();
    if (t - lastBeat < 60_000) return;
    lastBeat = t;
    void touchCall(held.id).catch(() => {
      lastBeat = 0;
    });
  };
  let streamed = false;
  const call: MeteredCall = {
    id: held.id,
    provider,
    model: read.model,
    ...(fast ? { fastMode: true } : {}),
    start(contentType) {
      reader = new UsageReader(p.format, contentType);
      streamed = /text\/event-stream/i.test(contentType ?? "");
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
          if (call.freeEmptyStream === true && streamed && reader && !reader.deliveredOutput()) {
            // A pot account's streamed login reply that delivered no output
            // (FOL-713 B3c): nothing, whether or not it said its usage — the
            // client sends it again, and the plan's share never counted one.
            decided = { tokens: usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0 };
            result = { costUsd: 0, estimated: false };
          } else if (!usage) {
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
      await closeUntilLanded(held.id, decided);
      saved = true;
      return result;
    },
  };
  return { metered: true, body: read.body, call };
}
