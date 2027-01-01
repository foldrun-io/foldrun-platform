// Who was refused, when and for what (1 Jan 2027, owner: "save anthropic flag
// category with time and who the user was"). One row per flag: Claude's own
// refusal as the provider names it (`stop_details.category`), or foldrun's
// prompt check (prompt-guard.ts). NEVER the prompt, a reply or the provider's
// explanation. Kept PROMPT_FLAGS_KEEP_DAYS, deleted with the organization.
// Database installs only; a call never waits on it.

import crypto from "node:crypto";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { apiKeys, promptFlags } from "./schema.ts";

export const PROMPT_FLAGS_KEEP_DAYS = 90;

/** refused: Claude said no. blocked: never sent. recorded: sent, and noted. */
export type FlagAction = "refused" | "blocked" | "recorded";
export interface PromptFlag {
  tenant: string;
  key?: string | null;
  source: "provider" | "foldrun";
  action: FlagAction;
  /** A plain word: cyber, bio, general_harms, violence… "unnamed" when the provider gave none. */
  category: string;
  client: string;
  model?: string | null;
  requestId?: string | null;
  upstreamId?: string | null;
  /** How the check decided (prompt-guard.ts): the rule's version, the scores, the
   *  checker's model version, whether the text was shortened or machine-converted.
   *  Never the text, never an explanation. */
  detail?: Record<string, unknown> | null;
}

/** A category as it may be stored: a short plain word, whatever was sent. */
export const flagCategory = (v: unknown): string => (typeof v === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(v) ? v : "unnamed");

const writing = new Set<Promise<void>>();

/** Checks still running after their call was let through (record mode), per organization:
 *  deleting one waits for them, or a late flag would outlive it. */
const pending = new Map<string, Set<Promise<void>>>();
export function flagsPending(tenant: string, check: Promise<void>): void {
  const of = pending.get(tenant) ?? new Set<Promise<void>>();
  pending.set(tenant, of.add(check));
  void check.finally(() => { of.delete(check); if (!of.size && pending.get(tenant) === of) pending.delete(tenant); });
}

export function recordPromptFlag(f: PromptFlag, at = new Date()): void {
  opsLog("warn", "gateway.prompt_flagged", { tenant: f.tenant, key: f.key ?? undefined, reason: f.category, outcome: f.action, requestId: f.requestId ?? undefined, upstreamId: f.upstreamId ?? undefined });
  if (!databaseEnabled()) return;
  const job = write(f, at).catch((err) => opsError("gateway.prompt_flag_not_written", err, { tenant: f.tenant })).finally(() => writing.delete(job));
  writing.add(job);
}

async function write(f: PromptFlag, at: Date): Promise<void> {
  const db = ormRequired();
  // The person is the one who MADE the key, not provably who typed this: a key a team
  // shares is used by all of them. A run has no key of its own.
  const made = f.key ? (await db.select({ by: apiKeys.createdBy }).from(apiKeys).where(and(eq(apiKeys.id, f.key), eq(apiKeys.tenant, f.tenant))).limit(1))[0] : undefined;
  await db.insert(promptFlags).values({ id: crypto.randomUUID(), at, tenant: f.tenant, key: f.key ?? null, person: made?.by ?? null, source: f.source, action: f.action, category: flagCategory(f.category), client: f.client, model: f.model ?? null, requestId: f.requestId ?? null, upstreamId: f.upstreamId ?? null, detail: f.detail ?? null });
}

/** Every write begun so far, ended (tests, and before a read). */
export async function promptFlagsWritten(): Promise<void> {
  await Promise.all([...writing]);
}

/** The newest flags, of every organization or of one. */
export async function recentPromptFlags(o: { tenant?: string; days?: number; limit?: number } = {}, now = new Date()) {
  if (!databaseEnabled()) return [];
  await promptFlagsWritten();
  const where = [gte(promptFlags.at, new Date(now.getTime() - (o.days ?? 30) * 86_400_000))];
  if (o.tenant) where.push(eq(promptFlags.tenant, o.tenant));
  return ormRequired().select().from(promptFlags).where(and(...where)).orderBy(desc(promptFlags.at)).limit(Math.min(Math.max(o.limit ?? 100, 1), 500));
}

export async function prunePromptFlags(now = new Date(), keepDays = PROMPT_FLAGS_KEEP_DAYS): Promise<number> {
  if (!databaseEnabled()) return 0;
  return (await ormRequired().delete(promptFlags).where(lt(promptFlags.at, new Date(now.getTime() - keepDays * 86_400_000))).returning({ id: promptFlags.id })).length;
}

export async function deletePromptFlagsFor(tenant: string): Promise<void> {
  await Promise.allSettled([...(pending.get(tenant) ?? [])]);
  await promptFlagsWritten();
  if (databaseEnabled()) await ormRequired().delete(promptFlags).where(eq(promptFlags.tenant, tenant));
}
