// What each account chose to run on — its own key, or foldrun's models for
// one provider — and what the platform says to that now (core
// platform.modelSupply, asked by the runner for every step).
//
// The choice is a record (account_model_choice), written in one validated
// write by PUT /v1/organization/model only. Every pod keeps all of them in
// memory (a row per account that ever chose; small), reloaded every
// SETTINGS_POLL_MS and at once after a write here, because the runner asks
// synchronously. An outage keeps the last snapshot: a choice is not an
// entitlement — the gateway decides each call — so a stale one costs
// nothing that is not then refused there.

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { processState } from "../../foldrun-core/src/process-state.ts";
import { MODEL_FAMILY_PROVIDERS, SUPPLY_PROVIDERS, SUPPLY_TITLES, isSupplyProvider, providerOfModel, type SupplyAnswer, type SupplyProviderName, type SupplyTiers } from "../../foldrun-core/src/model-supply.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { accountModelChoice } from "./schema.ts";
import { claudeRouteOrder, paidClaudeRoutes, usesBedrockSupply, walletKeySupply, walletBedrockEnabled, SETTINGS_POLL_MS, platformKeyAllowedFor, pollDue, setting, supplyStanding } from "./settings.ts";
import { accountModelBlock } from "../../foldrun-core/src/model-credential.ts";
import { getSecret } from "../../foldrun-core/src/secrets.ts";
import { isFastPriceRow, listedPrice, offeredProviders, priceProblem } from "./model-gateway.ts";
import { MODEL_CONFIG_CHANNEL, supplyKeySet } from "./model-keys.ts";
import { listen, listening } from "./pg-listen.ts";
import { spentToday } from "./model-usage.ts";
import { billing, type CustomerModelPrice } from "./billing.ts";
import { edition } from "./ledger.ts";
import { cloudPayerMark, isClaude, knownFunded, knownLimit, knownUnfunded, spendableUsd, toppedUpUsd, walletOnlyFunds, walletOnlyProvider, walletOnlyReason } from "./wallet-only.ts";
import { offers, claudePoolReady, claudePoolFirst, bedrockOffer, managedBedrock, walletSupplyFor } from "./bedrock-catalogue.ts";
import { bedrockInvokeEnabled, bedrockReady } from "./bedrock.ts";

export type ModelSource = "own" | "foldrun";

export interface ModelChoice {
  source: ModelSource;
  provider: SupplyProviderName | null;
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
}

const OWN: ModelChoice = { source: "own", provider: null, version: 0, updatedBy: null, updatedAt: null };

/** One per process, never one per copy of this module: Next bundles the boot
 *  file and the routes apart, and importing index.ts installs the platform's
 *  hooks. /readyz's copy replaced boot's, its choices never read, so web
 *  refused every organization's supply and told one with credits it had none
 *  (dev, 24 Dec 2026). What boot reads, every copy answers from. */
const shared = processState("platform.model-choice", () => ({
  snap: null as Map<string, ModelChoice> | null,
  /** The accounts holding a live plan (billing().livePlanTenants), read with
   *  the choices; null until the first read. */
  subscribed: null as Set<string> | null,
  localWrites: new Map<string, { choice: ModelChoice; at: number }>(),
  loadsStarted: 0,
  loadApplied: 0,
}));
/** Choices this pod wrote, with when: a read that started before one of
 *  them may not have it yet, so it is laid over that read. Older ones are
 *  dropped, so a row deleted elsewhere leaves every pod within a poll. */
const localWrites = shared.localWrites;
let poll: NodeJS.Timeout | null = null;

const file = () => path.join(dataRoot(), ".model-choice.json");

function readFile(): Record<string, ModelChoice> {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8")) as Record<string, ModelChoice>;
  } catch {
    return {};
  }
}

async function readAll(): Promise<Map<string, ModelChoice>> {
  if (!databaseEnabled()) return new Map(Object.entries(readFile()));
  const rows = await ormRequired().select().from(accountModelChoice);
  return new Map(
    rows.map((r) => [
      r.tenant,
      {
        source: r.source === "foldrun" ? "foldrun" : "own",
        provider: isSupplyProvider(r.provider) ? r.provider : null,
        version: r.version,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt.toISOString(),
      } satisfies ModelChoice,
    ]),
  );
}

/** Read every choice into this process; keep the last on failure. Reads can
 *  overlap (a slow poll and the next): one that STARTED before the one already
 *  applied is dropped, as settings.ts does (Codex review). Only a
 *  complete read makes the snapshot (a write before one does not), and a
 *  read never puts back an older version of a choice this pod has newer —
 *  a read that started before a write here finishes after it (Codex review). */
export async function loadModelChoices(): Promise<void> {
  const started = Date.now();
  const gen = ++shared.loadsStarted;
  try {
    const read = await readAll();
    if (gen < shared.loadApplied) return;
    shared.loadApplied = gen;
    for (const [tenant, w] of localWrites) {
      if (w.at < started) {
        localWrites.delete(tenant);
        continue;
      }
      const theirs = read.get(tenant);
      if (!theirs || theirs.version < w.choice.version) read.set(tenant, w.choice);
    }
    shared.snap = read;
  } catch (err) {
    opsError("model_choice.unreadable", err, { outcome: "kept_last" });
  }
}

// ------------------------------------------------- the Claude subscription

async function loadSubscribed(): Promise<void> {
  const b = billing();
  // Only where the platform keeps a pool of Claude logins to send them on.
  if (!b.enabled() || !b.livePlanTenants || !b.loginPool?.()) {
    shared.subscribed = new Set();
    return;
  }
  try {
    shared.subscribed = new Set(await b.livePlanTenants());
  } catch (err) {
    // The last reading stands: the egress proxy asks the plan again on
    // every call, so a stale yes costs a refused call, never a free one.
    opsError("model_choice.plans_unreadable", err, { outcome: "kept_last" });
  }
}

/**
 * Does this account run on its Claude subscription (16 Nov 2026, owner: "they
 * can use claude tokens using their subscription")? An account holding a
 * live Claude Code plan runs its routines and sessions on Claude, counted in
 * the plan's monthly limit like its Claude Code calls (no weekly limit since
 * 6 Dec 2026, FOL-752) — unless it
 * brought a key of its own or chose foldrun's models for a provider (both
 * stand), or it is one the operator runs on the platform's own credential.
 * Only where the platform keeps a pool of Claude logins (loadSubscribed).
 */
export function onSubscription(tenant: string): boolean {
  if (edition() !== "hosted") return false;
  if (!shared.subscribed?.has(tenant)) return false;
  const chosen = modelChoiceOf(tenant);
  if (chosen.source === "foldrun" && chosen.provider) return false;
  if (ownModelKeysOn() && accountModelBlock((n) => getSecret(tenant, n)?.value ?? null)) return false;
  return !platformKeyAllowedFor(tenant, true);
}

/** The same, with the plan read now: for a person's screen right after a
 *  purchase, which must not wait for the next poll. */
export async function onSubscriptionNow(tenant: string): Promise<boolean> {
  const b = billing();
  if (b.enabled() && b.livePlan && b.loginPool?.()) {
    // A read that failed proves nothing: the account keeps its place, and
    // only a plan read as gone takes it out (Codex, 28 Nov 2026).
    const live = await b.livePlan(tenant).then((p) => p, () => undefined);
    shared.subscribed ??= new Set();
    if (live) shared.subscribed.add(tenant);
    else if (live === null) shared.subscribed.delete(tenant);
  }
  return onSubscription(tenant);
}

/** Tests: who holds a plan (null: read it from billing). */
export function setSubscribedForTests(tenants: string[] | null): void {
  shared.subscribed = tenants ? new Set(tenants) : null;
}

let unlisten: (() => void) | null = null;

/** Stop looking for changes (shutdown, tests). A later start begins again. */
export function stopModelChoices(): void {
  if (poll) clearInterval(poll);
  poll = null;
  unlisten?.();
  unlisten = null;
}

export async function startModelChoices(): Promise<void> {
  await Promise.all([loadModelChoices(), loadSubscribed()]);
  if (poll) return;
  // A choice is announced when it is written (model-keys.ts MODEL_CONFIG_CHANNEL);
  // while that is heard, the choices are only looked at now and then. Who holds
  // a plan is billing's, with no notice: it keeps its 10 s look.
  unlisten = listen(MODEL_CONFIG_CHANNEL, (what) => what === "choice" && void loadModelChoices(), { up: () => void loadModelChoices() });
  let tick = 0;
  poll = setInterval(() => {
    void loadSubscribed();
    if (pollDue(listening(MODEL_CONFIG_CHANNEL), ++tick)) void loadModelChoices();
  }, SETTINGS_POLL_MS);
  poll.unref?.();
}

/** The account's choice as this pod knows it. */
export function modelChoiceOf(tenant: string): ModelChoice {
  return shared.snap?.get(tenant) ?? (databaseEnabled() ? OWN : readFile()[tenant] ?? OWN);
}

export class ChoiceConflict extends Error {}

/**
 * Write the account's choice — one row, one version step. `ifVersion`, when
 * given, must be the version read (0: never chosen), or ChoiceConflict.
 * Validated here as well as at the route: "foldrun" needs a known provider.
 */
export async function setModelChoice(
  tenant: string,
  next: { source: ModelSource; provider?: string | null },
  by: string,
  ifVersion?: number,
): Promise<ModelChoice> {
  if (next.source !== "own" && next.source !== "foldrun") throw new Error("source is own or foldrun");
  const provider = next.source === "foldrun" ? next.provider : null;
  if (next.source === "foldrun" && !isSupplyProvider(provider)) throw new Error(`provider is one of ${Object.keys(SUPPLY_PROVIDERS).join(", ")}`);
  const at = new Date();
  let written: ModelChoice;
  if (databaseEnabled()) {
    // Conditional writes never write before saying so (Codex review): with
    // ifVersion 0 only an insert (nothing chosen yet); with another only an
    // update of that version; without one, the upsert.
    const res =
      ifVersion === undefined
        ? await ormRequired().execute(sql`
            INSERT INTO account_model_choice (tenant, source, provider, version, updated_by, updated_at)
            VALUES (${tenant}, ${next.source}, ${provider ?? null}, 1, ${by}, ${at})
            ON CONFLICT (tenant) DO UPDATE SET source = EXCLUDED.source, provider = EXCLUDED.provider,
              version = account_model_choice.version + 1, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at
            RETURNING version`)
        : ifVersion === 0
          ? await ormRequired().execute(sql`
              INSERT INTO account_model_choice (tenant, source, provider, version, updated_by, updated_at)
              VALUES (${tenant}, ${next.source}, ${provider ?? null}, 1, ${by}, ${at})
              ON CONFLICT (tenant) DO NOTHING
              RETURNING version`)
          : await ormRequired().execute(sql`
              UPDATE account_model_choice SET source = ${next.source}, provider = ${provider ?? null},
                version = version + 1, updated_by = ${by}, updated_at = ${at}
              WHERE tenant = ${tenant} AND version = ${ifVersion}
              RETURNING version`);
    const row = res.rows[0] as { version: number } | undefined;
    if (!row) throw new ChoiceConflict("the choice changed since it was read");
    written = { source: next.source, provider: (provider as SupplyProviderName) ?? null, version: row.version, updatedBy: by, updatedAt: at.toISOString() };
    // Told to every pod at once; a missed notice is caught by the slow reconciliation look.
    await ormRequired().execute(sql`SELECT pg_notify(${MODEL_CONFIG_CHANNEL}, 'choice')`).catch((err) => opsError("model_choice.notice_not_sent", err));
  } else {
    const all = readFile();
    const cur = all[tenant] ?? OWN;
    if (ifVersion !== undefined && cur.version !== ifVersion) throw new ChoiceConflict("the choice changed since it was read");
    written = { source: next.source, provider: (provider as SupplyProviderName) ?? null, version: cur.version + 1, updatedBy: by, updatedAt: at.toISOString() };
    all[tenant] = written;
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify(all));
  }
  // Into the snapshot only once one is complete; before that the runner
  // still refuses everyone rather than guess from a partial map.
  localWrites.set(tenant, { choice: written, at: Date.now() });
  if (shared.snap && (shared.snap.get(tenant)?.version ?? 0) < written.version) shared.snap.set(tenant, written);
  return written;
}

/** The account is being deleted: its choice goes with it. (Its
 *  model_usage rows stay, like the ledger: the record of money spent,
 *  naming no person.) */
export async function deleteModelChoice(tenant: string): Promise<void> {
  if (databaseEnabled()) await ormRequired().delete(accountModelChoice).where(eq(accountModelChoice.tenant, tenant));
  else {
    const all = readFile();
    if (tenant in all) {
      delete all[tenant];
      fs.writeFileSync(file(), JSON.stringify(all));
    }
  }
  shared.snap?.delete(tenant);
  localWrites.delete(tenant);
}

/** The model a tier word stands for (`foldrun/fast`, `foldrun/default`,
 *  `foldrun/max`, what foldrun code asks for, 20 Nov 2026): the operator's
 *  `models.code.tiers`, else the Claude model of that tier as before. Null:
 *  not a tier word; "": a tier word that is not one of the three. */
const CODE_TIER_DEFAULTS = { fast: "claude-haiku-5-5", default: "claude-sonnet-5-6", max: "claude-opus-5-6" } as const;
export function codeTierModel(named: string): string | null {
  if (!named.toLowerCase().startsWith("foldrun/")) return null;
  const tier = named.slice("foldrun/".length).toLowerCase();
  if (tier !== "fast" && tier !== "default" && tier !== "max") return "";
  for (const part of String(setting("models.code.tiers") ?? "").split(",")) {
    const [k, v] = part.split("=").map((x) => x?.trim());
    if (k === tier && v) return v;
  }
  return CODE_TIER_DEFAULTS[tier];
}

// One list of provider names and model prefixes for the gateway and a
// step's own model: (core model-supply.ts, 23 Nov 2026).
export { PROVIDER_ALIASES, providerOfModel } from "../../foldrun-core/src/model-supply.ts";

/** The console's price list holds the enabled models. Compare the numeric
 *  version after the family word so a provider or region prefix cannot
 *  make an older release win. */
export function resolveCatalogueFamily(
  provider: SupplyProviderName,
  name: string,
  prices?: readonly CustomerModelPrice[],
  /** Models at a borrowed price too: only for a call that goes on a login. */
  borrowed = false,
): string | undefined {
  const family = name.toLowerCase();
  const approved = offers().find(o => o.provider === provider && (o.approval.aliases?.includes(name) || (o.approval.familyDefault && o.approval.family === name)));
  if (approved && offeredProviders().includes(provider)) {
    const catalog = prices ?? billing().modelPriceList?.() ?? [];
    if (catalog.some(p => p.provider === provider && p.model === name)) return undefined;
    return approved.model;
  }
  if (MODEL_FAMILY_PROVIDERS.get(family) !== provider || !offeredProviders().includes(provider)) return undefined;
  let newest: { model: string; version: string } | undefined;
  for (const { provider: listedProvider, model, provisional } of prices ?? billing().modelPriceList?.() ?? []) {
    if (listedProvider !== provider || (provisional && !borrowed) || isFastPriceRow(provider, model)) continue;
    const words = model.toLowerCase().split(/[^a-z0-9]+/);
    const at = words.indexOf(family);
    if (at < 0) continue;
    const version = words.slice(at + 1).join(".");
    if (newest) {
      const order = version.localeCompare(newest.version, "en", { numeric: true });
      if (order < 0 || (order === 0 && model >= newest.model)) continue;
    }
    newest = { model, version };
  }
  return newest?.model;
}

/** The model a bare Claude family word means on a subscription, where it is a
 *  new one still at a borrowed price; undefined: the one every payer gets. */
export function newestOpenClaude(family: string, prices?: readonly CustomerModelPrice[]): string | undefined {
  const newest = resolveCatalogueFamily("anthropic", family, prices, true);
  return newest === resolveCatalogueFamily("anthropic", family, prices) ? undefined : newest;
}

/** The provider and model a foldrun code tier is served by, or null. */
export function codeTierServedBy(tier: "fast" | "default" | "max"): { provider: SupplyProviderName; model: string } | null {
  const v = codeTierModel(`foldrun/${tier}`);
  return v ? providerOfModel(v) : null;
}

/** A provider's tier map from its setting: `fast=a,default=b,max=c`, and a
 *  family's own id (`fable=…`) where it is not its tier's (FOL-753). */
const SUPPLY_TIER_KEYS: ReadonlySet<string> = new Set(["fast", "default", "max", "fable", "opus", "sonnet", "haiku"]);
export function supplyTiers(provider: SupplyProviderName): SupplyTiers {
  const raw = String(setting(`models.supply.${provider}.tiers`) ?? "");
  const out: SupplyTiers = {};
  for (const part of raw.split(",")) {
    const [k, v] = part.split("=").map((x) => x?.trim());
    if (k && SUPPLY_TIER_KEYS.has(k) && v) out[k as keyof SupplyTiers] = v;
  }
  return out;
}

/** Platform credentials only. The catalogue checks each tenant's wallet
 *  route separately with walletSupplyFor. */
export function supplyCredentialSet(provider: SupplyProviderName): boolean {
  return nonPoolCredentialSet(provider) || (provider === "anthropic" && claudePoolReady());
}

/** The Claude pool has separate routing and fallback rules at the run door. */
function nonPoolCredentialSet(provider: SupplyProviderName): boolean {
  // Bedrock: no key — the gateway and egress pods sign with their own AWS
  // role (bedrock.ts), which this process (web, the runner) cannot see. The
  // inventory names approved models. The door checks its own invoke
  // capability and pod identity before listing or calling them.
  if (walletBedrockEnabled() && managedBedrock() && !usesBedrockSupply(provider) && !walletKeySupply(provider)) return false;
  if (provider === "bedrock") return bedrockInvokeEnabled() && (managedBedrock() ? offers().some(o => o.provider === provider) : Object.keys(supplyTiers("bedrock")).length > 0);
  if (provider === "anthropic" && walletBedrockEnabled() && bedrockInvokeEnabled() && offers().some(o => o.provider === provider)) return true;
  if (supplyKeySet(provider)) return true;
  try {
    return billing().providerLogins?.()?.has(provider) === true;
  } catch {
    return false;
  }
}

/** Why a provider cannot be offered now, or null when it can: listed, the
 *  platform can carry its calls (its key or an eligible login), and (except Anthropic, whose tier words the
 *  runtime knows) its tiers are set. */
export function providerUnavailable(provider: SupplyProviderName, door: SupplyDoor = "messages"): string | null {
  if (!offeredProviders().includes(provider)) return `${provider} is not offered on this platform`;
  // A cloud Claude request must reach the door for its credit decision
  // and availability response even when no login or Anthropic key exists.
  if (door === "run" && provider === "anthropic" && walletBedrockEnabled()) return null;
  if (!nonPoolCredentialSet(provider) && !(door === "run" && provider === "anthropic" && claudePoolReady() && process.env.FOLDRUN_MODEL_DOOR === "1")) return `${provider} is not available on this platform right now`;
  if (provider !== "anthropic" && provider !== "bedrock" && Object.keys(supplyTiers(provider)).length === 0) return `${provider} is not set up on this platform yet`;
  // Bedrock is spoken only at foldrun's door: a step must go there (Codex review).
  if (provider === "bedrock" && process.env.FOLDRUN_MODEL_DOOR !== "1") return `${SUPPLY_TITLES.bedrock}'s models run only through foldrun's model door, which this platform has not turned on`;
  return null;
}

/** The providers an account could choose now. At the run door, Claude
 *  carried by the login pool alone comes after every provider with its own
 *  credential: a pool the database holds may have no login in it, and must
 *  not push out a provider that works (Codex). */
export function availableProviders(door: SupplyDoor = "messages"): SupplyProviderName[] {
  const all = (Object.keys(SUPPLY_PROVIDERS) as SupplyProviderName[]).filter((p) => providerUnavailable(p, door) === null);
  const poolOnly = (p: SupplyProviderName) => p === "anthropic" && !nonPoolCredentialSet(p);
  return [...all.filter((p) => !poolOnly(p)), ...all.filter(poolOnly)];
}

/** Which door's reading a run of this team takes: the pool route is the
 *  cloud payer's only (gateway-door cloudOnPool); a team on the operator's
 *  credential is read as before (Codex). */
function runDoorOf(tenant: string, door: SupplyDoor): SupplyDoor {
  return door === "run" && cloudPayerMark(tenant).topUpsOnly ? "run" : "messages";
}

const FUNDS_EVERY_MS = 15_000;
const FUNDS_STALE_MS = 60_000;
const FUNDS_WATCH_MS = 30 * 60_000;
interface Funds { usd: number | null; plan: string | null; covered?: boolean }
const funds = new Map<string, Funds & { at: number; asked: number; reading: boolean }>();
let fundsReader: ((tenant: string) => Promise<Funds>) | null = null;
let fundsTimer: ReturnType<typeof setInterval> | null = null;

/** The bought credit an account holds (null where nothing is billed) and
 *  the plan it holds now (null: none). */
async function readFunds(tenant: string): Promise<Funds> {
  if (fundsReader) return fundsReader(tenant);
  const b = billing();
  if (!b.enabled()) return { usd: null, plan: null };
  const name = String(setting("models.supply.default_provider.plan") ?? "").trim();
  const [usd, plan, cover] = await Promise.all([name !== "anthropic" && b.subscriptionLeft ? spendableUsd(tenant) : b.boughtBalanceUsd ? b.boughtBalanceUsd(tenant) : b.balanceUsd(tenant), b.livePlan?.(tenant) ?? null, (name && b.planCover?.(tenant, name)) || null]);
  return { usd, plan, covered: cover?.kind === "covered" };
}

function refreshFunds(tenant: string): void {
  const entry = funds.get(tenant);
  if (!entry || entry.reading) return;
  entry.reading = true;
  void readFunds(tenant)
    .then((f) => Object.assign(entry, { at: Date.now(), usd: f.usd, plan: f.plan, covered: f.covered === true, reading: false }))
    // Unknown is a no: the last reading is not kept past a failed one.
    .catch(() => Object.assign(entry, { at: 0, usd: 0, plan: null, covered: false, reading: false }));
}

/** Does this account hold a plan, and can it pay for metered calls? The runner asks without waiting
 *  (modelSupplyFor is synchronous), so this answers from a reading kept
 *  fresh in the background: an account that was asked about is re-read
 *  every 15 seconds for half an hour after its last ask. Never read yet,
 *  the read failed, or the reading is over a minute old: false — the
 *  account runs as it did before until it is known. What is left is the
 *  few seconds between the credit running out and the next reading; a call
 *  in them is refused by the gateway (402), as for an account that chose
 *  foldrun's models, and the next step is back on the old credential. */
function planWithFunds(tenant: string): boolean {
  const now = Date.now();
  let entry = funds.get(tenant);
  if (!entry) {
    entry = { at: 0, usd: 0, plan: null, asked: now, reading: false };
    funds.set(tenant, entry);
    refreshFunds(tenant);
  }
  entry.asked = now;
  if (!fundsTimer) {
    fundsTimer = setInterval(() => {
      for (const [t, e] of funds) {
        if (Date.now() - e.asked > FUNDS_WATCH_MS) funds.delete(t);
        else refreshFunds(t);
      }
      if (funds.size === 0 && fundsTimer) {
        clearInterval(fundsTimer);
        fundsTimer = null;
      }
    }, FUNDS_EVERY_MS);
    fundsTimer.unref?.();
  }
  if (now - entry.at > FUNDS_STALE_MS) {
    refreshFunds(tenant);
    return false;
  }
  // null is an install that bills nothing: the gateway does not offer
  // foldrun's models there at all (standingOf, 403), so that is a no too.
  // Paid by the plan's allowance while it has room, else by bought credit.
  return entry.plan !== null && entry.usd !== null && (entry.covered === true || entry.usd > 0);
}

/** Tests: the reading itself, and wait for it. null puts the real one back. */
export async function setSupplyFundsForTests(reader: ((tenant: string) => Promise<Funds>) | null, tenant?: string): Promise<void> {
  fundsReader = reader;
  funds.clear();
  if (fundsTimer) clearInterval(fundsTimer);
  fundsTimer = null;
  if (tenant) funds.set(tenant, { ...(await readFunds(tenant)), at: Date.now(), asked: Date.now(), reading: false });
}

/** The provider an account runs on without having chosen (15 Nov 2026,
 *  setting models.supply.default_provider.plan), or null. Only an account
 *  with a live plan, holding no model key of its own, and with no choice on
 *  record — a written "own" is a choice and is left alone. And only while
 *  the provider can be had: a default is not a choice, so where it cannot
 *  (no key, no tiers, foldrun's models off or refused to this account, no
 *  bought credit to pay for a call) the account runs as it did before, and
 *  is not refused. */
export function defaultSupplyProvider(tenant: string, door: SupplyDoor = "messages"): SupplyProviderName | null {
  const name = String(setting("models.supply.default_provider.plan") ?? "").trim();
  if (!name || !isSupplyProvider(name)) return null;
  if (modelChoiceOf(tenant).version !== 0) return null;
  if (accountModelBlock((n) => getSecret(tenant, n)?.value ?? null)) return null;
  if (!supplyStanding(tenant).ok || providerUnavailable(name, runDoorOf(tenant, door)) !== null) return null;
  // A wallet-only default only for an account known to have top-ups: a
  // default is not a choice (Codex review).
  if (walletOnlyProvider(name) && !knownFunded(tenant)) return null;
  // Metered calls are paid from bought credit, and one with none is refused
  // (model-gateway admitCall, 402). An account with nothing to pay with is
  // not moved onto them: it keeps running as before (Codex review).
  if (!planWithFunds(tenant)) return null;
  return name;
}

/** May accounts bring their own model key or endpoint here (models.byok)?
 *  Off — the default (owner, 22 Nov 2026) — "own" is no choice: a stored
 *  key is never read, and an account that has not chosen a provider runs
 *  on the default one. */
export function ownModelKeysOn(): boolean {
  return setting("models.byok") === true;
}

/** The provider an account runs on when own keys are off and it chose none:
 *  the plan's default provider, else the first foldrun's models offers. */
function forcedProvider(door: SupplyDoor): SupplyProviderName | null {
  const named = String(setting("models.supply.default_provider.plan") ?? "").trim();
  if (named && isSupplyProvider(named) && providerUnavailable(named, door) === null) return named;
  return availableProviders(door)[0] ?? null;
}

/** core platform.modelSupply: the runner's answer for one account — and,
 *  with `want`, for the provider a step's `model:` names outright (23 Nov
 *  2026: any model behind foldrun's proxy, on one subscription). `want` is
 *  answered on the same terms as a chosen provider. Organizations on the
 *  operator's Claude credential can also name a non-Claude provider. */
export function modelSupplyFor(tenant: string, want: { provider: SupplyProviderName; model?: string } | undefined, door: SupplyDoor): SupplyAnswer {
  const base = accountSupply(tenant, door);
  if (!want || !isSupplyProvider(want.provider)) return base;
  if (base.kind === "none") {
    if (want.provider === "anthropic" || !operatorUsesCatalogue(tenant, door)) return base;
    return supplyAnswer(tenant, want.provider, want.model, door, false);
  }
  if (base.kind === "refused") {
    // The account chose foldrun's models and its own provider cannot be
    // had now: a step naming another, available one still runs on it — the
    // account's standing is asked again in supplyAnswer (Codex review). Not
    // before the choices are read, and not for an account that never chose.
    const chosen = modelChoiceOf(tenant);
    if (!shared.snap && databaseEnabled()) return base;
    // Own keys off and no choice: the refusal was the forced default's (a
    // wallet-only one with no top-ups, say); a step naming another provider
    // is answered for that one (Codex review).
    if (!ownModelKeysOn() && (chosen.source !== "foldrun" || !chosen.provider)) return supplyAnswer(tenant, want.provider, want.model, door);
    if (chosen.source !== "foldrun" || !chosen.provider) return base;
    return supplyAnswer(tenant, want.provider, want.model, door);
  }
  // Claude on the account's subscription stays on its login — at the
  // /v1/messages door, and for a run only where foldrun's model door is off
  // (accountSupply keeps it there; Codex). Otherwise a run never (16 Dec 2026).
  if (base.via === "login" && want.provider === "anthropic" && (door === "messages" || process.env.FOLDRUN_MODEL_DOOR !== "1")) return base;
  if (door === "messages" && want.provider === "anthropic" && onSubscription(tenant)) return { kind: "foldrun", provider: "anthropic", tiers: {}, via: "login" };
  // The same provider too: the answer then carries the named model's own
  // output ceiling, which a tier map may not hold (Codex review).
  return supplyAnswer(tenant, want.provider, want.model, door);
}

/**
 * How one account's call to `provider` is served (owner, 23 Nov 2026: "one
 * door for everything, local or in cloud" — what is behind the LLM proxy is
 * the proxy's business). The runner's decision for a step with no written
 * provider: block (core runner.ts agentContext), in one place, so the API
 * door serves a call from a computer exactly as the account's cloud step is
 * served:
 * - `supply`: foldrun's models on the platform's provider key, metered;
 * - `login`: Claude on the account's subscription (the login pool);
 * - `own`: the account's own key (Settings → Models), where BYOK is on;
 * - `operator`: the operator's own model credential (the console's "may use
 *   the platform key" lever), unmetered, as its steps run;
 * - `refused`: with the reason a step would fail with.
 */
export type AccountRoute =
  | { kind: "supply"; provider: SupplyProviderName }
  | { kind: "login" }
  | { kind: "own" }
  | { kind: "operator" }
  | { kind: "refused"; reason: string };

export function accountRoute(tenant: string, want?: { provider: SupplyProviderName; model?: string }): AccountRoute {
  // The gateway's own door: a direct /v1/messages call, where a plan pays.
  const answer = modelSupplyFor(tenant, want, "messages");
  if (answer.kind === "foldrun") return answer.via === "login" ? { kind: "login" } : { kind: "supply", provider: answer.provider };
  if (answer.kind === "refused") return { kind: "refused", reason: answer.reason };
  // Not on foldrun's models: the account's stored key where own keys are on,
  // else the operator's credential where the account may use it — the order
  // the runner takes them in.
  if (ownModelKeysOn() && accountModelBlock((n) => getSecret(tenant, n)?.value ?? null)) return { kind: "own" };
  if (platformKeyAllowedFor(tenant, edition() === "hosted")) return { kind: "operator" };
  // Own keys off: there is no key to add. Say what the account can do.
  if (!ownModelKeysOn()) return { kind: "refused", reason: "this organization has no credits — add some in Billing" };
  return { kind: "refused", reason: "this organization has no model key — add one in Settings → Models, or choose foldrun's models there" };
}

/** Who asks: a direct `/v1/messages` call on the team's key (the
 *  subscription door: Claude Code, koder on a laptop, the team's apps), or
 *  a run in the cloud (owner, 16 Dec 2026: "we have one subscription which
 *  is /v1/messages … the rest is platform"). Only the first may ride the
 *  team's Claude subscription; a run is foldrun's models on the wallet. */
export type SupplyDoor = "messages" | "run";

function accountSupply(tenant: string, door: SupplyDoor): SupplyAnswer {
  // Never read yet (the store would not answer at boot): which key this
  // account chose is unknown, so nothing runs as if it were "own" — the
  // account's stored key could be spent against its choice (Codex review).
  if (!shared.snap && databaseEnabled()) return { kind: "refused", reason: "the platform could not read this organization's model choice yet — try again in a minute" };
  const chosen = modelChoiceOf(tenant);
  // The account's Claude subscription: on a login, never the platform's
  // API key, and not metered — the egress proxy sends it through the
  // gateway's login path (SupplyGrant.via "login"), which asks the plan
  // again and counts the call in the plan's windows.
  if (door === "messages" && onSubscription(tenant)) return { kind: "foldrun", provider: "anthropic", tiers: {}, via: "login" };
  // Without foldrun's model door the pool cannot carry a run's Claude
  // metered: a subscriber's run keeps the login route it had, so its live
  // sandboxes reattach (Codex). Dev and prod run the door.
  if (door === "run" && !walletBedrockEnabled() && onSubscription(tenant) && process.env.FOLDRUN_MODEL_DOOR !== "1") return { kind: "foldrun", provider: "anthropic", tiers: {}, via: "login" };
  // Own keys off: an account that chose no provider runs on the default
  // one, unless it is one the operator runs on the platform's credential.
  if (!ownModelKeysOn() && (chosen.source !== "foldrun" || !chosen.provider)) {
    if (platformKeyAllowedFor(tenant, true)) return { kind: "none" };
    // A subscriber ran on Claude: it stays there (on the pool, the wallet's),
    // so its agents' bare Claude pins keep their meaning (Codex).
    const forced = door === "run" && onSubscription(tenant) && providerUnavailable("anthropic", "run") === null ? "anthropic" : forcedProvider(runDoorOf(tenant, door));
    if (!forced) return { kind: "refused", reason: "no model provider is available on this platform right now — try again later" };
    return supplyAnswer(tenant, forced, undefined, door);
  }
  // A subscriber's run with no key of the team's and no choice goes on
  // foldrun's models on the wallet, as where own keys are off: the
  // subscription that used to carry it is the /v1/messages door's now
  // (owner, 16 Dec 2026; Codex). Only one that never chose: a written
  // choice of its own key stands (Codex). Anyone else here is asked for a
  // key, as before.
  const runFallback = () =>
    door === "run" && chosen.version === 0 && onSubscription(tenant) && !platformKeyAllowedFor(tenant, true) && !accountModelBlock((n) => getSecret(tenant, n)?.value ?? null)
      // A subscriber ran on Claude: it stays there (now on the pool, the
      // wallet's), so its agents' Claude pins keep their meaning (Codex).
      ? (providerUnavailable("anthropic", "run") === null ? "anthropic" : forcedProvider(door))
      : null;
  const byDefault = chosen.source !== "foldrun" || !chosen.provider ? (runFallback() ?? defaultSupplyProvider(tenant, door)) : null;
  const choice = byDefault ? { ...chosen, source: "foldrun" as const, provider: byDefault } : chosen;
  if (choice.source !== "foldrun" || !choice.provider) return { kind: "none" };
  return supplyAnswer(tenant, choice.provider, undefined, door);
}

function operatorUsesCatalogue(tenant: string, door: SupplyDoor): boolean {
  return edition() === "hosted" && platformKeyAllowedFor(tenant, true)
    && (door === "messages" || process.env.FOLDRUN_MODEL_DOOR === "1")
    && !(ownModelKeysOn() && accountModelBlock((n) => getSecret(tenant, n)?.value ?? null));
}

/** The answer for one provider: refused when the account or the provider
 *  cannot have it now, else the provider's tiers and their ceilings. */
function supplyAnswer(tenant: string, provider: SupplyProviderName, model: string | undefined, door: SupplyDoor, checkCachedFunds = true): SupplyAnswer {
  const standing = supplyStanding(tenant);
  if (!standing.ok) return { kind: "refused", reason: standing.reason };
  // The pool route is the cloud payer's only (gateway-door cloudOnPool): a
  // team on the operator's credential is read at the API door (Codex).
  const gone = providerUnavailable(provider, runDoorOf(tenant, door));
  if (gone) return { kind: "refused", reason: gone };
  // Paid from top-ups only (wallet-only.ts): known to have none, the step is
  // refused with the reason up front; not known yet, it goes ahead and the
  // gateway decides its first call.
  // Operator-backed steps on named supply need the gateway's structured
  // 402, even when this process already saw an empty wallet.
  if (checkCachedFunds && walletOnlyProvider(provider) && knownUnfunded(tenant)) return { kind: "refused", reason: `${SUPPLY_TITLES[provider]}'s models are ${walletOnlyReason(knownLimit(tenant))}` };
  // No refusal here for a cloud run with no top-up: a worker resolving a
  // live sandbox's supply again must reach its old lease, which keeps its
  // payer; a new call is refused at the door (cloudTopUpRefusal; Codex).
  const choice = { provider };
  const tiers = supplyTiers(choice.provider);
  // Each tier model's output ceiling from the price list, so the runner
  // tells the runtime its real limit up front (max_output_tokens).
  const ceilings: Record<string, number> = {};
  for (const id of [...Object.values(tiers), ...(model ? [model] : [])]) {
    const resolved = id ? resolveCatalogueFamily(provider, id) ?? id : undefined;
    const max = resolved ? (bedrockOffer(provider, resolved)?.price ?? billing().modelPrice?.(provider, resolved))?.maxOutputTokens : undefined;
    if (id && max) ceilings[id] = max;
  }
  return { kind: "foldrun", provider: choice.provider, tiers, ...(Object.keys(ceilings).length ? { ceilings } : {}) };
}

/** foldrun's models as an account sees them (GET /v1/organization/model):
 *  whether the platform offers them, whether this account may use them,
 *  each provider and why one is not available, the price list and the day's
 *  spend against the cap — the money in what the account pays (the margin
 *  applied). Never a key. */
/** Who pays a wallet-only model, as the catalogue says it. */
const WALLET_ONLY_PAYER = "wallet top-ups";

export interface FoldrunModelsView {
  /** The platform offers foldrun's models at all: hosted, switched on, and
   *  at least one provider ready. */
  offered: boolean;
  /** Why this account cannot use them now, or null when it can. */
  refused: string | null;
  providers: { name: SupplyProviderName; title: string; available: boolean; reason: string | null; tiers: SupplyTiers }[];
  prices: CustomerModelPrice[];
  /** The day's cap (UTC), in what the account pays; null: no cap. */
  dailyCapUsd: number | null;
  /** Spent today (UTC) on foldrun's models, in what the account pays. */
  spentTodayUsd: number;
  /** Every model behind foldrun's proxy (23 Nov 2026, `/model`): the price
   *  list's models, each as `provider/model` — what a `model:` or a gateway
   *  call names to run on it — whether its provider can be had now, and
   *  whether THIS account's subscription pays for it now (a live plan, the
   *  provider covered, not Fable on Pro). */
  catalog: CatalogModel[];
  /** Cloud steps on the operator's Claude credential can name catalogue providers. */
  platformCatalogue?: true;
  /** What foldrun code's tier words run on (models.code.tiers): fast,
   *  default and max, each a catalogue id; a tier left unset is absent. */
  codeTiers: Partial<Record<"fast" | "default" | "max", { id: string; provider: SupplyProviderName; model: string }>>;
}

export interface CatalogModel {
  /** Wallet supply only. Subscription coverage is independent. */
  walletSupply?: ReturnType<typeof walletSupplyFor>;
  capabilities?: string[];
  maxOutputTokens?: number;
  id: string;
  provider: SupplyProviderName;
  providerTitle: string;
  model: string;
  aliases?: string[];
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
  /** A longer prompt's prices, where the model has them (FOL-604). */
  over?: CustomerModelPrice["over"];
  /** The prices are its family's newest model's until it has its own. */
  provisional?: true;
  /** On the account's cloud steps (a subscriber's Claude goes on its logins). */
  available: boolean;
  covered: boolean;
  /** Paid from wallet top-ups only, never by a plan (wallet-only.ts). */
  walletOnly?: true;
  /** Who pays, where it is not the plan-or-pay-as-you-go `covered` says
   *  (koder's /model shows it): "wallet top-ups" for a wallet-only model. */
  payer?: string;
  /** Why it is not available to this account now, where that is the
   *  account's to change (a wallet-only model with no top-up balance). */
  reason?: string;
  /** Why the team's cloud runs cannot use it now (no top-up: the cloud pays
   *  from top-ups, owner 16 Dec 2026), apart from `reason`, which a person's
   *  own /v1/messages calls read too. */
  cloudReason?: string;
  /** A top-up would make it available (the dashboard links to Billing). */
  topUp?: true;
  /** Through foldrun's API with an account key — `foldrun code` on a
   *  computer, your own programs: the provider's key, plan cover by provider. */
  api: { available: boolean; covered: boolean; payer?: string; reason?: string };
}

export async function foldrunModelsView(tenant: string): Promise<FoldrunModelsView> {
  const hosted = edition() === "hosted";
  // The picker writes a choice, which also moves the team's /v1/messages
  // calls off its plan (onSubscription): read at that door (Codex).
  const providers = (Object.keys(SUPPLY_PROVIDERS) as SupplyProviderName[]).map((name) => {
    const reason = hosted ? providerUnavailable(name) : "foldrun's models are offered on foldrun's own platform only";
    return { name, title: SUPPLY_TITLES[name], available: reason === null, reason, tiers: reason === null ? supplyTiers(name) : {} };
  });
  const standing = supplyStanding(tenant);
  const offered = hosted && setting("models.supply.enabled") === true && providers.some((p) => p.available);
  const charge = (usd: number) => billing().modelChargeOf?.(usd) ?? usd;
  let spent = 0;
  try {
    spent = await spentToday(tenant);
  } catch {
    spent = 0;
  }
  const prices = hosted ? (billing().modelPriceList?.() ?? []).filter((row) => !isFastPriceRow(row.provider, row.model)) : [];
  const ready = new Set(providers.filter((p) => p.available).map((p) => p.name));
  // The cloud pays from the wallet (owner, 16 Dec 2026): a run's model is
  // never on the plan, whatever the subscription; the step fields below say
  // so. The API fields keep the /v1/messages door's plan. A team on the
  // operator's credential (the console lever) keeps its old reading until
  // it moves to the waiver.
  const cloudRule = hosted && !platformKeyAllowedFor(tenant, true);
  const managed = managedBedrock() && walletBedrockEnabled() && cloudRule;
  // The /v1/messages door builds GET /v1/models from this catalogue for every
  // organization once wallet calls go to Bedrock, the platform-key lever's
  // too (cloudRule false, so not "managed"): the plan pays its Claude there as
  // it does a managed one's. Without this a lever organization with a plan got
  // an empty list and Claude Desktop refused to start (prod, 22 Dec 2026).
  const apiPlan = hosted && managedBedrock() && walletBedrockEnabled();
  // Only managed wallets check each model's pool eligibility below.
  // The API names models directly, so it needs no tier map.
  // A pool-first organization's Claude is the login pool's at every door,
  // the platform-key lever's organizations too (cloudRule false, so not
  // "managed"): its calls were served while GET /v1/models listed no Claude
  // (dev, 22 Dec 2026).
  // One wallet: subscription credits pay Claude in the cloud too, on the
  // logins; top-up pays it on the paid routes alone. Unread: as before, and
  // the door decides the call.
  const claudeTerms = hosted && billing().enabled() ? await (billing().claudeTerms?.(tenant) ?? Promise.resolve("old" as const)).catch(() => "old" as const) : "old";
  const paidRoutes = claudeTerms === "old" ? null : paidClaudeRoutes(tenant);
  const poolFirst = hosted && (paidRoutes ? paidRoutes.includes("pool") : claudePoolFirst(tenant, "anthropic"));
  const apiReady = new Set(hosted ? offeredProviders().filter((p) => (managed || (poolFirst && p === "anthropic") ? supplyCredentialSet(p) : nonPoolCredentialSet(p))) : []);
  const operatorBacked = hosted && accountSupply(tenant, "run").kind === "none" && operatorUsesCatalogue(tenant, "messages");
  const platformCatalogue = operatorBacked && process.env.FOLDRUN_MODEL_DOOR === "1";
  if (hosted && !cloudRule && onSubscription(tenant)) ready.add("anthropic");
  // A run's Claude goes on the login pool, metered to the wallet, where the
  // platform keeps one and holds no Anthropic key.
  if (cloudRule && providerUnavailable("anthropic", "run") === null) ready.add("anthropic");
  // With the model door, Claude on this route uses the operator's supply.
  if (platformCatalogue) {
    // The gateway imports model choice for request routing.
    const { operatorSupplyReady } = await import("./gateway-door.ts");
    if (offeredProviders().includes("anthropic") && operatorSupplyReady()) ready.add("anthropic");
    else ready.delete("anthropic");
  }
  const coveredOf = billing().coveredModel;
  const coverOf = (via: "steps" | "api") =>
    Promise.all(prices.map((p) => (coveredOf && isSupplyProvider(p.provider) ? coveredOf(tenant, p.provider, p.model, via).catch(() => false) : Promise.resolve(false))));
  const [covers, apiCovers] = await Promise.all([coverOf("steps"), coverOf("api")]);
  // Wallet-only models (wallet-only.ts): offered only with a top-up balance,
  // never covered, whatever the plan. Read once, only when one is listed.
  const anyWalletOnly = hosted && (cloudRule || platformCatalogue || (poolFirst && !managed) || prices.some((p) => walletOnlyProvider(p.provider)));
  // Unreadable is not empty: said as a wait, never as "top up" (Codex review).
  const topped = anyWalletOnly ? await walletOnlyFunds(tenant).then((v) => v, () => undefined) : null;
  // Claude at the real price is paid from top-ups alone; anything else from a
  // subscription's credits too, where they are one wallet.
  const claudeTopped = anyWalletOnly ? await walletOnlyFunds(tenant, true).then((v) => v, () => undefined) : null;
  const short = (v: number | null | undefined) => !(typeof v === "number" && v > 0);
  const whyNotOf = (v: number | null | undefined) => (v === undefined ? "this organization's credits could not be read just now — try again in a moment" : walletOnlyReason());
  // The cloud's own reading is the money alone: an account with no standing
  // or a billing hold is refused at the door for that, never told to top up
  // when it has paid (Codex).
  // An account the operator charges nothing is funded, as admitCall says (Codex).
  const exempt = cloudRule ? await walletOnlyFunds(tenant).then((v) => v === Number.POSITIVE_INFINITY, () => false) : false;
  const cloudReads = async (read: (t: string) => Promise<number | null>) => (!cloudRule ? null : exempt ? Number.POSITIVE_INFINITY : await read(tenant).then((v) => v, () => undefined));
  const cloudFunds = { claude: await cloudReads(claudeTerms === "credits" ? spendableUsd : toppedUpUsd), other: await cloudReads(spendableUsd) };
  const cloudOf = (provider: string) => {
    const funds = isClaude(provider) ? cloudFunds.claude : cloudFunds.other;
    return { unfunded: cloudRule && funds !== null && short(funds), whyNot: funds === undefined ? "this organization's credits could not be read just now — try again in a moment" : "runs, agents and flows are paid from credits — top up to use it" };
  };
  // The provider picker says the same (Codex review).
  if (anyWalletOnly || providers.some((p) => walletOnlyProvider(p.name))) {
    const t = anyWalletOnly ? topped : await walletOnlyFunds(tenant).then((v) => v, () => undefined);
    for (const p of providers) if (p.available && walletOnlyProvider(p.name) && short(t)) Object.assign(p, { available: false, reason: whyNotOf(t), tiers: {} });
  }
  // The picker says what the cloud's rows say (Codex review).
  for (const p of providers) if (p.available && cloudOf(p.name).unfunded) Object.assign(p, { available: false, reason: cloudOf(p.name).whyNot, tiers: {} });
  const aliasesById = new Map<string, string[]>();
  for (const [family, provider] of MODEL_FAMILY_PROVIDERS) {
    // As the door reads the word: the newest where the subscription pays it.
    const newest = provider === "anthropic" ? newestOpenClaude(family, prices) : undefined;
    const model = newest && apiPlan && apiCovers[prices.findIndex((p) => p.provider === provider && p.model === newest)] ? newest : resolveCatalogueFamily(provider, family, prices);
    if (!model) continue;
    const id = `${provider}/${model}`;
    aliasesById.set(id, [...(aliasesById.get(id) ?? []), family]);
  }
  for (const { provider, model, approval } of offers()) {
    const id = provider + "/" + model;
    const names = [...aliasesById.get(id) ?? [], ...approval.aliases ?? []];
    if (approval.familyDefault && approval.family) names.push(approval.family);
    const aliases = names.filter(name => !prices.some(p => p.provider === provider && p.model === name));
    if (aliases.length) aliasesById.set(id, [...new Set(aliases)]);
  }
  // The platform's Anthropic API key in this organization's route order
  // (models.claude_route): what the door admits a wallet Claude call on.
  const routeOrder = hosted && walletBedrockEnabled() && nonPoolCredentialSet("anthropic") ? paidRoutes ?? claudeRouteOrder(tenant) : null;
  const apiRoute = !routeOrder?.includes("api") ? undefined
    : !routeOrder.includes("pool") || routeOrder.indexOf("api") < routeOrder.indexOf("pool") ? "first" as const : "after" as const;
  const catalog: CatalogModel[] = prices.flatMap((p, i) => {
    if (!isSupplyProvider(p.provider)) return [];
    const offer = p.provider === "anthropic" && paidRoutes && !paidRoutes.includes("bedrock") ? undefined : bedrockOffer(p.provider, p.model);
    const has = isClaude(p.provider, p.model) ? claudeTopped : topped;
    const [unfunded, whyNot] = [short(has), whyNotOf(has)];
    const { unfunded: cloudUnfunded, whyNot: cloudWhyNot } = cloudOf(isClaude(p.provider, p.model) ? "anthropic" : p.provider);
    const supply = walletSupplyFor(tenant, p.provider, offer, () => {
      const price = listedPrice("anthropic", p.model);
      return price !== null && priceProblem(SUPPLY_PROVIDERS.anthropic, price) === null;
    }, p.provider === "anthropic" && !p.provisional ? apiRoute : undefined, p.provider === "anthropic" && poolFirst);
    // A step the subscription's credits may pay goes on a login, whatever
    // top-up could reach.
    const onCredits = claudeTerms === "credits" && p.provider === "anthropic" && apiCovers[i] === true;
    const walletReady = ((!managed || walletKeySupply(p.provider)) && !p.provisional) || supply === "login-pool" || supply === "api" || (!!offer && bedrockInvokeEnabled());
    const wo = walletOnlyProvider(p.provider) || (managed && !apiCovers[i]);
    const blocked = wo && unfunded && walletReady;
    // A pool-first organization outside the managed rule (the lever's) pays
    // its API Claude from the wallet as a managed one does: an empty wallet
    // lists it with the top-up reason, never as callable (independent review).
    const apiBlocked = blocked || (poolFirst && !managed && p.provider === "anthropic" && !apiCovers[i] && unfunded && walletReady);
    const operatorPaid = platformCatalogue && p.provider !== "anthropic";
    const stepTopUps = (wo || cloudRule || operatorPaid) && !onCredits;
    const stepBlocked = ((wo || operatorPaid) && unfunded) || cloudUnfunded;
    const id = `${p.provider}/${p.model}`;
    const aliases = aliasesById.get(id);
    return [{
      id,
      provider: p.provider,
      providerTitle: SUPPLY_TITLES[p.provider],
      ...(offer && (p.provider === "bedrock" || walletBedrockEnabled()) ? {
        walletSupply: supply,
        capabilities: offer.approval.capabilities ?? [], maxOutputTokens: offer.price.maxOutputTokens,
      } : (managed || poolFirst || supply === "api") && (supply === "login-pool" || supply === "api") ? { walletSupply: supply } : {}),
      model: p.model,
      ...(aliases ? { aliases } : {}),
      inputPerMTok: p.inputPerMTok,
      outputPerMTok: p.outputPerMTok,
      cacheReadPerMTok: p.cacheReadPerMTok,
      cacheWritePerMTok: p.cacheWritePerMTok,
      ...(p.over ? { over: p.over } : {}),
      ...(p.provisional ? { provisional: true as const } : {}),
      available: (walletReady || (onCredits && claudePoolReady())) && ready.has(p.provider) && !stepBlocked && (!operatorBacked || p.provider === "anthropic" || platformCatalogue),
      covered: onCredits || (stepTopUps ? false : (covers[i] ?? false)),
      ...(stepTopUps ? { walletOnly: true as const, payer: WALLET_ONLY_PAYER }
        : platformCatalogue && p.provider === "anthropic" ? { payer: "credits" } : {}),
      // A cloud-only refusal is said apart (cloudReason): the top-level reason
      // also reads as the model's for the person's own /v1/messages calls,
      // which the plan may still pay (koder's /model list; Codex).
      ...(walletReady && stepBlocked && ready.has(p.provider) ? { ...(blocked ? { reason: whyNot } : { cloudReason: operatorPaid ? whyNot : cloudWhyNot }), ...(has !== undefined ? { topUp: true as const } : {}) } : {}),
      api: { available: (apiPlan && apiCovers[i] && p.provider === "anthropic" && offeredProviders().includes(p.provider)) || (walletReady && apiReady.has(p.provider) && !apiBlocked), covered: wo ? false : (apiCovers[i] ?? false), ...(wo ? { payer: WALLET_ONLY_PAYER } : {}), ...(apiBlocked && apiReady.has(p.provider) ? { reason: whyNot } : {}) },
    }];
  });
  const dailyUsd = standing.ok ? standing.dailyUsd : 0;
  const codeTiers: FoldrunModelsView["codeTiers"] = {};
  if (hosted) {
    for (const tier of ["fast", "default", "max"] as const) {
      const r = codeTierServedBy(tier);
      if (r) codeTiers[tier] = { id: `${r.provider}/${r.model}`, provider: r.provider, model: r.model };
    }
  }
  return {
    offered,
    refused: !hosted ? "foldrun's models are offered on foldrun's own platform only" : standing.ok ? null : standing.reason,
    providers,
    prices,
    catalog,
    ...(platformCatalogue ? { platformCatalogue: true as const } : {}),
    codeTiers,
    dailyCapUsd: dailyUsd > 0 ? charge(dailyUsd) : null,
    spentTodayUsd: charge(spent),
  };
}

/** Available rows for a cloud step or an account-key call. Bedrock's cloud
 *  readiness comes from the deployed invoke flag in the view: egress has
 *  its own signing identity. An API call is signed by this process. */
export function availableCatalogueModels(view: FoldrunModelsView, via: "steps" | "api"): CatalogModel[] {
  if (view.refused) return [];
  return view.catalog.filter(m => {
    if (via === "steps") return m.available;
    if (!m.api.available) return false;
    const walletClaude = m.provider === "anthropic" && !m.api.covered && walletBedrockEnabled() && bedrockOffer(m.provider, m.model);
    return (m.provider !== "bedrock" && !walletClaude) || bedrockReady();
  });
}

/** A Claude id as Anthropic writes the name: claude-opus-5-6 → Claude Opus 5.6. Null for any other id. */
export function claudeName(model: string): string | null {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  return m ? `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : null;
}
/** Newest Claude first, as Anthropic's own list is: an app starts on the first row (Claude Desktop started on
 *  Haiku 4.5, 25 Dec 2026). Of one version, the everyday model first. Other providers keep their order, after. */
export function newestFirst(a: { provider: string; model: string }, b: { provider: string; model: string }): number {
  const rank = (m: { provider: string; model: string }) => {
    const v = m.provider === "anthropic" ? /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(m.model) : null;
    const family = v ? ["sonnet", "opus", "haiku"].indexOf(v[1]!) : -1;
    return v ? [Number(v[2]) * 100 + Number(v[3] ?? 0), family < 0 ? 0 : 3 - family] : [-1, 0];
  };
  const [x, y] = [rank(a), rank(b)];
  return y[0]! - x[0]! || y[1]! - x[1]!;
}

/** The catalogue's models an account key can call through the API now, as
 *  GET /v1/models lists them after Anthropic's own (owner, 16 Dec 2026:
 *  "ever where we have models it should list them"): managed Claude supply
 *  (a Bedrock offer, or the login pool for a pool-first organization) beside
 *  other providers. Claude models outside that come from the provider's list. */
export async function apiCatalogueModels(tenant: string) {
  if (edition() !== "hosted") return [];
  const view = await foldrunModelsView(tenant);
  return availableCatalogueModels(view, "api")
    .sort(newestFirst)
    .filter((m) => m.provider !== "anthropic" || m.walletSupply || !!bedrockOffer(m.provider, m.model) || (managedBedrock() && walletBedrockEnabled() && m.api.covered))
    .map((m) => ({
      type: "model" as const, id: m.id, display_name: bedrockOffer(m.provider, m.model)?.approval.displayName || (m.provider === "anthropic" && claudeName(m.model)) || `${m.model} (${m.providerTitle})`, created_at: "1970-01-01T00:00:00Z",
      provider: m.provider, payer: m.api.payer ?? (m.api.covered ? "plan credit" : "credits"),
      ...(m.walletSupply || (managedBedrock() && walletBedrockEnabled()) ? {
        available: m.api.available, covered: m.api.covered, topUp: !!m.topUp,
        supply: m.api.covered ? "login-pool" : m.walletSupply,
        walletSupply: m.walletSupply, capabilities: m.capabilities, maxOutputTokens: m.maxOutputTokens,
        price: { inputPerMTok: m.inputPerMTok, outputPerMTok: m.outputPerMTok,
          cacheReadPerMTok: m.cacheReadPerMTok, cacheWritePerMTok: m.cacheWritePerMTok, over: m.over },
      } : {}),
      ...(m.provisional ? { price_provisional: true as const } : {}),
      ...(m.aliases ? { aliases: m.aliases } : {}),
    }));
}

/** Why the account may not choose foldrun's models for this provider now,
 *  or null when it may (PUT /v1/organization/model). A choice is not an
 *  entitlement — each call is still decided at the gateway — but choosing
 *  what cannot run would only fail every step. */
export function choiceRefused(tenant: string, provider: string): string | null {
  if (edition() !== "hosted") return "foldrun's models are offered on foldrun's own platform only";
  if (!isSupplyProvider(provider)) return `supply is one of ${Object.keys(SUPPLY_PROVIDERS).join(", ")}`;
  const standing = supplyStanding(tenant);
  if (!standing.ok) return standing.reason;
  // Read at the /v1/messages door: a choice moves the team's API calls too
  // (onSubscription), so one that door cannot serve is not saved (Codex).
  const gone = providerUnavailable(provider);
  if (gone) return gone;
  // Known to have no top-ups: choosing it would only fail every step (Codex review).
  if (walletOnlyProvider(provider) && knownUnfunded(tenant)) return `${SUPPLY_TITLES[provider]}'s models are ${walletOnlyReason(knownLimit(tenant))}`;
  return null;
}

/** For tests: forget the snapshot. */
export function resetModelChoicesForTests(): void {
  shared.snap = null;
  shared.subscribed = null;
  localWrites.clear();
  try {
    fs.rmSync(file(), { force: true });
  } catch {}
}
