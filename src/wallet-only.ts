// Models paid from wallet top-ups only (owner, 10 Dec 2026: "make sure they
// can use those models if only they have wallet balance not out of
// subscription").
//
// The subscription pays for Claude through the login pool. The providers in
// the console's `models.supply.wallet_only` (OpenAI through the Codex
// logins, Amazon Bedrock) are another matter: every call is metered at the
// price list and paid from what the account TOPPED UP — never a plan's
// credit, never a plan's allowance, whatever `plans.auto_providers` lists.
// With no top-up balance the model is refused with the reason and the way
// to top up, and it shows as unavailable, with that reason, wherever models
// are listed (GET /v1/organization/model: koder's /model, the dashboard).
//
// The one rule, asked from every place that decides:
//   - the gateway door and a run's calls: model-gateway.ts admitCall and
//     accountStands (the admission every metered call goes through);
//   - a cloud step's supply: model-choice.ts supplyAnswer;
//   - the catalogue: model-choice.ts foldrunModelsView;
//   - the plan side (foldrun-admin): plan-allowance.ts coveredProvider never
//     covers one, and its debit is drawn from bought credit only.
//
// "Topped up" is the ledger's bought pot (billing().toppedUpUsd): top-ups
// and money handed over, kept apart from plan credit even once one wallet
// is on (credits.ts creditBuckets). A plan's credit in the wallet does not
// count, so a pure-subscription account with an empty top-up balance cannot
// use these models.

import { isSupplyProvider, SUPPLY_PROVIDER_NAMES, type SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { billing } from "./billing.ts";
import { platformKeyAllowedFor, setting } from "./settings.ts";
import { edition } from "./ledger.ts";
import { entitlementOf } from "./entitlement.ts";

/** The answer's code where the refusal is "top up first". */
export const WALLET_ONLY_UNFUNDED = "wallet_only_unfunded";

/** The providers paid from top-ups only, from the console. */
export function walletOnlyProviders(): SupplyProviderName[] {
  // Once plan credit pays Claude only (billing().planClaudeOnly, owner 8 and
  // 10 Dec 2026), every provider but Anthropic is, whatever the list says:
  // one left off it would otherwise reach the wallet as extra usage
  // and draw a plan grant (Codex design review).
  if (billing().enabled() && billing().planClaudeOnly?.() === true) return SUPPLY_PROVIDER_NAMES.filter((p) => p !== "anthropic");
  const raw = String(setting("models.supply.wallet_only") ?? "");
  // Never Anthropic: Claude is the subscription's, on the login pool, which
  // no wallet-only admission stands in front of (the setting refuses it too;
  // Codex review).
  return raw.split(",").map((x) => x.trim()).filter((p): p is SupplyProviderName => isSupplyProvider(p) && p !== "anthropic");
}

/** Claude, whichever credential serves it: subscription credits pay it only as
 *  a covered call on the login pool, never at the real price. */
export function isClaude(provider: string, model?: string | null): boolean {
  return provider === "anthropic" || /(^|[./])claude/i.test(model ?? "");
}

/** Is this provider's every model paid from top-ups only? */
export function walletOnlyProvider(provider: string): boolean {
  return walletOnlyProviders().includes(provider as SupplyProviderName);
}

/** Why a wallet-only model cannot be used now: the reason the catalogue and
 *  a step's refusal show (no prefix). */
export function walletOnlyReason(limit?: string): string {
  if (limit) return `paid from credits. ${limit} Top up under Billing (\`foldrun billing top-up <usd>\`) to use it now`;
  return "paid from credits, and this organization has none left — top up under Billing (`foldrun billing top-up <usd>`) to use it";
}

/** The refusal of a call to a wallet-only model with nothing topped up. */
export function walletOnlyRefusal(provider: string, model?: string): { status: number; message: string; code: string } {
  return { status: 402, message: `foldrun's models: ${model ? `${provider}/${model} is` : `${provider}'s models are`} ${walletOnlyReason().replace("this organization has", "your wallet has")}`, code: WALLET_ONLY_UNFUNDED };
}

/** What may pay a wallet-only model, for the catalogue and a step's supply:
 *  the credits, or the top-ups alone for Claude, or no limit for an account the operator charges nothing
 *  (admitCall admits it the same way: Codex review). */
export async function walletOnlyFunds(tenant: string, claude = false): Promise<number | null> {
  return (await fundsOf(tenant, claude)).usd;
}
async function fundsOf(tenant: string, claude = false): Promise<Spendable> {
  // At the model door, as admitCall asks it (Codex review).
  const e = await entitlementOf(tenant, { door: "model" });
  // Unreadable is not a decision: thrown, so callers keep "not known" (Codex review).
  if (e.kind === "unreadable") throw new Error("the organization's billing could not be read");
  if (e.kind === "exempt" && e.reason === "operator") return { usd: Number.POSITIVE_INFINITY };
  // No plan or wallet standing: the door refuses before the money,
  // so nothing here is usable either (Codex review).
  if (e.kind === "none") return { usd: 0 };
  return claude ? { usd: await toppedUpUsd(tenant) } : spendable(tenant);
}

/** The day's amount that holds an organization's calls, but those its
 *  subscription's credits pay (0: none): the operator's own for it, or the
 *  platform-wide one where one wallet does not apply. An unread plan keeps it. */
export async function dailyLimitUsd(tenant: string, standing: { dailyUsd: number; ownDaily?: true }): Promise<number> {
  if (standing.ownDaily || !(standing.dailyUsd > 0)) return standing.dailyUsd;
  const b = billing();
  return b.enabled() && (await b.oneWallet?.(tenant).catch(() => false)) ? 0 : standing.dailyUsd;
}

interface Spendable { usd: number | null; limit?: string }
/** What pays for anything but Claude: the top-ups, and on one wallet what the
 *  subscription has left; with nothing left, `limit` says which limit is
 *  reached and when it resets. */
async function spendable(tenant: string): Promise<Spendable> {
  const b = billing();
  const left = b.enabled() && b.subscriptionLeft ? await b.subscriptionLeft(tenant) : { usd: 0 };
  const topped = await toppedUpUsd(tenant);
  return topped === null ? { usd: null } : { ...left, usd: left.usd + topped };
}
export const spendableUsd = async (tenant: string): Promise<number | null> => (await spendable(tenant)).usd;

/** What the account's top-ups hold now, in dollars; null where nothing is
 *  billed. Read fresh: money is never decided on an old reading. */
export async function toppedUpUsd(tenant: string): Promise<number | null> {
  const b = billing();
  if (!b.enabled()) return null;
  if (b.toppedUpUsd) return b.toppedUpUsd(tenant);
  // An install with one pot: what pays for tokens is what it holds.
  return b.boughtBalanceUsd ? b.boughtBalanceUsd(tenant) : b.balanceUsd(tenant);
}

/** An amount as the customer reads it: credits at the console's rate
 *  (billing.credits_per_usd, else the meter's own credit), else dollars.
 *  `up` for a need ("needs up to"): rounded up at the precision shown, so
 *  topping up the amount said is enough; else nearest, for a balance. The
 *  same rounding as the hosted meter's sayCredits (parity tests). */
export function sayAmount(usd: number, up = false): string {
  // Rounded to a unit (1, a tenth, a hundredth): up for a need, else nearest.
  // The tiny slack keeps a float a hair over a whole unit from going up a unit.
  const to = (x: number, unit: number) => (up ? Math.ceil(x * unit - 1e-9) : Math.round(x * unit)) / unit;
  let rate = Number(setting("billing.credits_per_usd"));
  if (!(Number.isFinite(rate) && rate > 0)) {
    const c = billing().meterRates?.()?.creditUsd;
    rate = typeof c === "number" && c > 0 ? 1 / c : NaN;
  }
  if (!(Number.isFinite(rate) && rate > 0)) {
    const places = usd > 0 && usd < 0.01 ? 4 : 2;
    return `$${(up ? to(usd, 10 ** places) : usd).toFixed(places)}`;
  }
  // Under ten credits a tenth is kept, so a small need is not "0 credits".
  const n = Math.abs(usd * rate) < 10 ? to(usd * rate, 10) : to(usd * rate, 1);
  if (n === 0 && usd > 0) return `${Math.max(0.01, to(usd * rate, 100))} credits`;
  return `${n.toLocaleString("en-US")} ${n === 1 ? "credit" : "credits"}`;
}

/** The refusal of one of foldrun's tools with nothing topped up, once plan
 *  credit pays Claude only (billing().planClaudeOnly). */
export function toolTopUpRefusal(model: string, needUsd?: number): { status: number; message: string; code: string } {
  const tool = model.startsWith("tool:") ? model.slice(5) : model;
  const need = needUsd !== undefined && needUsd > 0 ? ` (this call needs up to ${sayAmount(needUsd, true)})` : "";
  return { status: 402, message: `foldrun's tools: ${tool} is paid from credits, and you have none left${need} — top up under Billing (\`foldrun billing top-up <usd>\`), or carry on without the tool`, code: WALLET_ONLY_UNFUNDED };
}

/** The mark on a cloud payer (a run's step, a host job, a run's input):
 *  paid from wallet top-ups alone (owner, 16 Dec 2026: "every thing in cloud
 *  pays from cloud"). Not on a self-hosted install (it bills nothing), nor
 *  for a team the operator still runs on its own credential (the console's
 *  platform-key lever) until it moves to the waiver. */
export function cloudPayerMark(tenant: string): { topUpsOnly?: true } {
  return edition() === "hosted" && !platformKeyAllowedFor(tenant, true) ? { topUpsOnly: true } : {};
}

/** Work in the cloud (a run's model or tool call, a host job) with no
 *  top-up to pay it (owner, 16 Dec 2026: the cloud pays from the wallet; a
 *  plan's credit is the /v1/messages door's). */
export function cloudTopUpRefusal(): { status: number; message: string; code: string } {
  return { status: 402, message: "runs, agents and flows are paid from credits, and you have none left — top up under Billing (`foldrun billing top-up <usd>`) to run them", code: WALLET_ONLY_UNFUNDED };
}

/** A tool refusal's message under "foldrun's tools:" once: the wallet refusals
 *  (toolTopUpRefusal, the meter's) already carry it. */
export function toolsMessage(message: string): string {
  return message.startsWith("foldrun's tools:") ? message : `foldrun's tools: ${message}`;
}

/** A tool refusal's code: the wallet one is kept (a client tells "top up" from
 *  "refused"), every other meter refusal stays tool_refused. */
export function toolRefusalCode(code?: string): string {
  // top_up_required too (owner, 15 Dec 2026): a client knows a top-up is the way in.
  return code === WALLET_ONLY_UNFUNDED || code === "top_up_required" ? code : "tool_refused";
}

// ---------------------------------------------- the runner's synchronous ask

const FRESH_MS = 30_000;
interface Reading extends Spendable { at: number; reading: boolean }
const known = new Map<string, Reading>();
let readerForTests: ((tenant: string) => Promise<number | null>) | null = null;

function refresh(tenant: string, entry: Reading): void {
  if (entry.reading) return;
  entry.reading = true;
  void (readerForTests ? readerForTests(tenant).then((usd): Spendable => ({ usd })) : fundsOf(tenant))
    .then((f) => Object.assign(entry, { usd: f.usd, limit: f.limit, at: Date.now(), reading: false }))
    // Unknown stays unknown: the gateway decides each call anyway.
    .catch(() => Object.assign(entry, { reading: false }));
}

/**
 * Is it known, from a reading under half a minute old, that this account
 * has nothing topped up? For the runner, which asks without waiting
 * (modelSupplyFor is synchronous): a reading is started when the last is
 * stale, and until one comes back the answer is "not known" — the step goes
 * ahead and the gateway refuses its first call if there is no money (402,
 * the same reason). Only asked when a step or a door names a wallet-only
 * model, so no account is read for nothing; no timer.
 */
let swept = 0;
function reading(tenant: string): Reading {
  // Bounded: accounts not asked about for half an hour are let go, looked
  // for at most once a minute (Codex review).
  if (known.size > 1000 && Date.now() - swept > 60_000) {
    swept = Date.now();
    for (const [t, e] of known) if (Date.now() - e.at > 30 * 60_000 && !e.reading) known.delete(t);
  }
  let entry = known.get(tenant);
  if (!entry) {
    entry = { usd: null, at: 0, reading: false };
    known.set(tenant, entry);
  }
  return entry;
}

export function knownUnfunded(tenant: string): boolean {
  const entry = reading(tenant);
  // Only a fresh zero blocks: an older one is being read again, and until
  // it is back the answer is "not known" (Codex review).
  if (Date.now() - entry.at > FRESH_MS) {
    refresh(tenant, entry);
    return false;
  }
  return entry.usd !== null && !(entry.usd > 0);
}

/** The limit behind a known empty reading, for its refusal. */
export const knownLimit = (tenant: string): string | undefined => known.get(tenant)?.limit;

/** Is it known, from a fresh reading, that the account HAS top-ups? For a
 *  default the account did not choose: unknown is a no (Codex review). */
export function knownFunded(tenant: string): boolean {
  const entry = reading(tenant);
  const age = Date.now() - entry.at;
  // Read again once it is stale, while the last yes still answers for a few
  // minutes — the gateway checks the money on every call anyway; a default
  // asked once a minute must not always find it stale (Codex review).
  if (age > FRESH_MS) refresh(tenant, entry);
  if (age > 5 * 60_000) return false;
  return entry.usd !== null && entry.usd > 0;
}

/** Tests: the reading behind knownUnfunded, and wait for it for `tenant`. */
export async function setToppedUpForTests(reader: ((tenant: string) => Promise<number | null>) | null, tenant?: string): Promise<void> {
  readerForTests = reader;
  known.clear();
  if (tenant && reader) known.set(tenant, { usd: await reader(tenant), at: Date.now(), reading: false });
}
