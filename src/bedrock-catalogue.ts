import { billing } from "./billing.ts";
import { bedrockPages } from "./bedrock.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { bedrockInventory } from "./schema.ts";
import { announceSettings, anthropicViaGateway, bedrockSnapshot, loadSettings } from "./settings.ts";
import type { ModelPrice } from "./model-gateway.ts";

export interface Target { id: string; arn: string; destinations: string[] }
export interface Discovery {
  id: string; arn: string; name: string; provider: string; lifecycle: string;
  inputs: string[]; outputs: string[]; inference: string[]; streaming: boolean;
  targets: Target[]; seen: string; missing?: boolean;
}
export interface Inventory { synced: string; models: Discovery[] }
const strings = (a: unknown): string[] => {
  if (!Array.isArray(a) || a.some(x => typeof x !== "string")) throw new Error("Malformed Bedrock list");
  return a;
};

export async function discoverBedrock(): Promise<Inventory> {
  const synced = new Date().toISOString();
  const [models, profiles] = await Promise.all([
    bedrockPages("foundation-models", "modelSummaries"),
    bedrockPages("inference-profiles", "inferenceProfileSummaries"),
  ]);
  const byId = new Map<string, Discovery>();
  for (const raw of models) {
    const m = raw as Record<string, unknown>;
    const { modelId: id, modelArn: arn, providerName: provider, modelName: name } = m;
    if (typeof id !== "string" || !id || typeof arn !== "string" || typeof name !== "string" || typeof provider !== "string") throw new Error("Malformed foundation model");
    const inference = strings(m.inferenceTypesSupported);
    byId.set(id, { id, arn, name, provider, inference, seen: synced,
      lifecycle: String((m.modelLifecycle as { status?: string })?.status ?? "UNKNOWN"),
      inputs: strings(m.inputModalities), outputs: strings(m.outputModalities), streaming: m.responseStreamingSupported === true,
      targets: inference.includes("ON_DEMAND") ? [{ id, arn, destinations: [arn] }] : [] });
  }
  if (!byId.size) throw new Error("Empty Bedrock inventory");
  for (const raw of profiles) {
    const p = raw as Record<string, unknown>;
    const { inferenceProfileId: id, inferenceProfileArn: arn } = p;
    if (typeof id !== "string" || typeof arn !== "string") throw new Error("Malformed inference profile");
    if (p.status !== "ACTIVE" || p.type === "APPLICATION" || !/^(us|global)\./.test(id)) continue;
    if (!Array.isArray(p.models) || !p.models.length) throw new Error("Missing profile destinations");
    const destinations = strings(p.models.map(m => m.modelArn)).sort();
    const ids = new Set(destinations.map(a => a.split(":foundation-model/")[1]));
    const model = ids.size === 1 && byId.get([...ids][0]!);
    if (model && !model.targets.some(t => t.id === id)) model.targets.push({ id, arn, destinations });
  }
  for (const m of byId.values()) {
    const rank = (t: Target) => t.id.startsWith("us.") ? 0 : t.id === m.id ? 1 : 2;
    m.targets.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  }
  return { synced, models: [...byId.values()] };
}

export function mergeInventory(next: Inventory, old?: Inventory): Inventory {
  if (old && old.synced >= next.synced) return old;
  const seen = new Set(next.models.map(m => m.id));
  return { ...next, models: [...next.models, ...(old?.models ?? []).filter(m => !seen.has(m.id)).map(m => ({ ...m, missing: true }))] };
}

export async function readInventory() {
  return (await ormRequired().select().from(bedrockInventory))[0]?.snapshot;
}

export async function refreshBedrock() {
  // Finish every AWS page before opening a transaction or touching the last good inventory.
  const next = await discoverBedrock();
  await ormRequired().transaction(async tx => {
    await tx.insert(bedrockInventory).values({ singleton: true, snapshot: next }).onConflictDoNothing();
    const [row] = await tx.select().from(bedrockInventory).for("update");
    const snapshot = mergeInventory(next, row!.snapshot);
    if (snapshot !== row!.snapshot) await tx.update(bedrockInventory).set({ snapshot });
    await announceSettings(tx, "settings");
  });
  await loadSettings();
}

export const dimensions = ["inputPerMTok", "outputPerMTok", "cacheReadPerMTok", "cacheWritePerMTok"] as const;
type Rates = Record<typeof dimensions[number], number>;
export interface Approval {
  enabled: boolean; model: string; target: string; verified: boolean; destinations: string[];
  cost: Rates; sell: Rates; maxOutputTokens: number;
  over?: { overPromptTokens: number; cost: Rates; sell: Rates };
  family?: string; aliases?: string[]; familyDefault?: boolean; displayName?: string;
  capabilities?: string[]; restrictions?: string; notes?: string;
}
export type Approvals = Record<string, Approval>;

// Use integral millionths of USD per MTok so decimal equality is exact.
export function priceError(a: Approval): string | null {
  if (!Number.isInteger(a.maxOutputTokens) || a.maxOutputTokens <= 0 || a.maxOutputTokens > 10_000_000) return "Set the maximum output tokens";
  if (a.over && (!Number.isInteger(a.over.overPromptTokens) || a.over.overPromptTokens <= 0)) return "Invalid long prompt threshold";
  for (const card of [a, ...(a.over ? [a.over] : [])]) {
    for (const key of dimensions) {
      const cost = card.cost?.[key], sell = card.sell?.[key];
      if (![cost, sell].every(n => Number.isFinite(n) && n > 0 && n <= 10000 && Math.round(n * 1e6) / 1e6 === n)) return `Set positive cost and sell rates for ${key} (up to six decimal places)`;
      if (Math.round(sell * 1e6) * 5 < Math.round(cost * 1e6) * 6) return `${key} must sell for at least 1.20 × Bedrock cost`;
    }
  }
  return null;
}

export function publicModel(m: Pick<Discovery, "id">) {
  return m.id.replace(/^anthropic\.(claude-.*?)(?:-v\d+(?::\d+)?)?$/, "$1");
}
export function providerFor(id: string) { return id.startsWith("anthropic.claude-") ? "anthropic" : "bedrock"; }
export function modelStatus(m: Discovery, a?: Approval) {
  if (m.missing) return "Unavailable";
  if (m.lifecycle === "LEGACY") return "Retiring";
  if (a && !m.targets.some(t => t.id === a.target)) return "Unavailable";
  if (!m.streaming || !m.inputs.includes("TEXT") || !m.outputs.includes("TEXT") || !m.targets.length) return "Unsupported";
  if (!a) return "Discovered";
  const direct = a.target === m.id && m.inference.includes("ON_DEMAND");
  if (!direct && !/^(us|global)\./.test(a.target)) return "Unsupported";
  const target = m.targets.find(t => t.id === a.target);
  if (!target || JSON.stringify(target.destinations) !== JSON.stringify(a.destinations)) return "Unavailable";
  if (priceError(a)) return "Unpriced";
  if (!a.verified || m.lifecycle !== "ACTIVE") return "Access pending";
  return a.enabled ? "Enabled" : "Ready";
}

export function parseApprovals(text: string): Approvals {
  const rows = JSON.parse(text);
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) throw new Error("Expected Bedrock settings by foundation ID");
  const names = new Set<string>();
  for (const [id, a] of Object.entries(rows as Approvals)) {
    if (!/^[a-zA-Z0-9][\w.:-]{0,199}$/.test(id) || !a || typeof a.enabled !== "boolean" || typeof a.verified !== "boolean" || typeof a.model !== "string" ||
        !/^[\w][\w.:-]{0,199}$/.test(a.model) || typeof a.target !== "string" || !/^[\w][\w.:-]{0,199}$/.test(a.target) ||
        (providerFor(id) === "anthropic" && publicModel({ id }) !== a.model)) throw new Error(`Invalid Bedrock mapping for ${id}`);
    strings(a.destinations);
    if (a.over !== undefined && (!a.over || typeof a.over !== "object" || Array.isArray(a.over))) throw new Error("Invalid long prompt card");
    if (a.aliases !== undefined) strings(a.aliases);
    if (a.capabilities !== undefined) strings(a.capabilities);
    for (const v of [a.displayName, a.notes, a.family, a.restrictions]) if (v !== undefined && typeof v !== "string") throw new Error("Invalid model metadata");
    if (a.familyDefault !== undefined && typeof a.familyDefault !== "boolean") throw new Error("Invalid family default");
    if (!a.enabled) continue;
    const problem = priceError(a);
    if (problem || !a.verified) throw new Error(problem ?? "Verify access before enabling");
    for (const name of [a.model, ...a.aliases ?? [], ...(a.familyDefault ? [a.family] : [])]) {
      const key = providerFor(id) + "/" + name;
      if (!name || !/^[\w][\w.:-]{0,199}$/.test(name) || names.has(key)) throw new Error(`Invalid or duplicate model ${key}`);
      names.add(key);
    }
  }
  return rows;
}

function buildOffers(snapshot: ReturnType<typeof bedrockSnapshot>) {
  const { inventory, config } = snapshot;
  if (!inventory || !config?.value) return [];
  let rows: Approvals;
  try { rows = parseApprovals(String(config.value)); } catch { return []; }
  return inventory.models.flatMap(m => {
    const a = rows[m.id];
    if (!a || modelStatus(m, a) !== "Enabled") return [];
    const rates = (r: Rates) => ({ inputPerMTok: r.inputPerMTok, outputPerMTok: r.outputPerMTok, cacheReadPerMTok: r.cacheReadPerMTok, cacheWritePerMTok: r.cacheWritePerMTok });
    const price: ModelPrice = { ...rates(a.sell), maxOutputTokens: a.maxOutputTokens, version: config.version,
      ...(a.over ? { over: { ...rates(a.over.sell), overPromptTokens: a.over.overPromptTokens } } : {}) };
    return [{ provider: providerFor(m.id), foundationId: m.id, model: a.model, target: a.target, price, approval: a }];
  });
}
// A settings refresh replaces both objects. No JSON parsing per token, call or picker row.
let cached: { snapshot: ReturnType<typeof bedrockSnapshot>; rows: ReturnType<typeof buildOffers> } | undefined;
export function offers(snapshot = bedrockSnapshot()) {
  if (!cached || cached.snapshot.inventory !== snapshot.inventory || cached.snapshot.config !== snapshot.config) {
    cached = { snapshot, rows: buildOffers(snapshot) };
  }
  return cached.rows;
}

/** File-only installs without discovery retain their existing tier mapping. */
export function managedBedrock() {
  const { inventory, config } = bedrockSnapshot();
  return databaseEnabled() || !!inventory || !!config?.value;
}

export function bedrockOffer(provider: string, model: string) {
  return offers().find(o => o.provider === provider && o.model === model);
}

/** What Bedrock bills for a model, before the margin. An approval with no long
 *  prompt card takes the price list's where the list has one: a long prompt is
 *  never priced as a short one. */
export function bedrockCost(provider: string, model: string): Omit<ModelPrice, "version" | "maxOutputTokens"> | null {
  const a = bedrockOffer(provider, model)?.approval;
  if (!a) return null;
  const listed = billing().modelPrice?.(provider, model)?.over;
  const over = a.over ? { ...a.over.cost, overPromptTokens: a.over.overPromptTokens } : listed && notBelow(listed, a.cost);
  return { ...a.cost, ...(over ? { over } : {}) };
}

type Card = Pick<ModelPrice, "inputPerMTok" | "outputPerMTok" | "cacheReadPerMTok" | "cacheWritePerMTok">;
/** A long prompt card taken from another list, no rate of it below the model's
 *  own short one: a long prompt never costs less than a short one. */
export function notBelow<T extends Card>(over: T, short: Card): T {
  const max = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));
  return { ...over, inputPerMTok: Math.max(over.inputPerMTok, short.inputPerMTok), outputPerMTok: Math.max(over.outputPerMTok, short.outputPerMTok),
    cacheReadPerMTok: max(over.cacheReadPerMTok, short.cacheReadPerMTok), cacheWritePerMTok: max(over.cacheWritePerMTok, short.cacheWritePerMTok) };
}

/** The platform keeps a pool of Claude logins (billing().loginPool): a run's
 *  Claude calls go on it, metered to the wallet, where there is no Anthropic
 *  API key (dev and prod hold none; owner, 16 Dec 2026) — only through
 *  foldrun's model door, which carries them there (providerUnavailable;
 *  Codex). A hosted install with a database but no logins is not told
 *  apart here: its calls wait as "busy" (known, 16 Dec 2026). */
export function claudePoolReady(): boolean {
  try {
    return billing().loginPool?.() != null;
  } catch {
    return false;
  }
}

export function claudePoolFirst(tenant: string, provider: string) {
  return provider === "anthropic" && anthropicViaGateway(tenant);
}

/** Discovery needs a usable pool and a callable price only when there is
 * no Bedrock fallback. Admission quotes the request separately. */
/** `api`: where the organization's route order (models.claude_route) names
 *  the platform's Anthropic API key and the key is set — "first" when the
 *  order puts it before the pool, "after" when after it. `poolFirst`: the
 *  operator's switch, which one wallet ends. */
export function walletSupplyFor(tenant: string, provider: string, offer: ReturnType<typeof bedrockOffer>, hasClaudePrice: () => boolean, api?: "first" | "after", poolFirst = claudePoolFirst(tenant, provider)) {
  if (offer) return poolFirst ? "login-pool-then-bedrock" : "bedrock";
  if (api === "first" && hasClaudePrice()) return "api";
  if (poolFirst && claudePoolReady() && hasClaudePrice()) return "login-pool";
  return api && hasClaudePrice() ? "api" : undefined;
}
