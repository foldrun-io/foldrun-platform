// Who was refused, when and for what (1 Jan 2027, owner: "save anthropic flag
// category with time and who the user was"). One row per flag: Claude's own
// refusal as the provider names it (`stop_details.category`), or foldrun's
// prompt check (prompt-guard.ts). NEVER the prompt, a reply or the provider's
// explanation. Kept PROMPT_FLAGS_KEEP_DAYS, deleted with the organization.
// Database installs only; a call never waits on it.

import crypto from "node:crypto";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { apiKeys, auditLog, organizationDeletions, promptFlags } from "./schema.ts";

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
  /** When the call came in. A flag found after its organization was deleted is not written. */
  since?: Date;
}

/** A category as it may be stored: a short plain word, whatever was sent. */
export const flagCategory = (v: unknown): string => (typeof v === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(v) ? v : "unnamed");

const writing = new Set<Promise<void>>();

/** Checks still running after their call was let through (record mode). */
const pending = new Set<Promise<void>>();
export function flagsPending(check: Promise<void>): void {
  pending.add(check);
  void check.finally(() => pending.delete(check));
}
/** At shutdown: the checks still running and then their writes, for at most this long. */
export async function drainPromptFlags(ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const all = (async () => { await Promise.allSettled([...pending]); await promptFlagsWritten(); })();
  await Promise.race([all, new Promise<void>((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

export function recordPromptFlag(f: PromptFlag, at = new Date()): void {
  // info: it has a list of its own, and must not crowd the failed calls out of theirs.
  opsLog("info", "gateway.prompt_flagged", { tenant: f.tenant, key: f.key ?? undefined, reason: f.category, outcome: f.action, requestId: f.requestId ?? undefined, upstreamId: f.upstreamId ?? undefined });
  if (!databaseEnabled()) return;
  const job = write(f, at).catch((err) => opsError("gateway.prompt_flag_not_written", err, { tenant: f.tenant })).finally(() => writing.delete(job));
  writing.add(job);
}

async function write(f: PromptFlag, at: Date): Promise<void> {
  await ormRequired().transaction(async (t) => {
    // The gateway runs in pods of its own, so a check can end after another process deleted the
    // organization. Under the deletion's own lock (tenant-delete.ts): nothing is written while one is
    // under way, nor once one ended after this call came in. A name given again starts afresh (Codex).
    await t.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"org-delete:" + f.tenant}, 0))`);
    const going = await t.select({ t: organizationDeletions.tenant }).from(organizationDeletions).where(eq(organizationDeletions.tenant, f.tenant)).limit(1);
    const gone = await t.select({ id: auditLog.id }).from(auditLog).where(and(eq(auditLog.tenant, f.tenant), eq(auditLog.action, "tenant.deleted"), gte(auditLog.at, f.since ?? at))).limit(1);
    if (going.length || gone.length) return;
    // The person is the one who MADE the key, not provably who typed this: a key a team
    // shares is used by all of them. A run has no key of its own.
    const made = f.key ? (await t.select({ by: apiKeys.createdBy }).from(apiKeys).where(and(eq(apiKeys.id, f.key), eq(apiKeys.tenant, f.tenant))).limit(1))[0] : undefined;
    await t.insert(promptFlags).values({ id: crypto.randomUUID(), at, tenant: f.tenant, key: f.key ?? null, person: made?.by ?? null, source: f.source, action: f.action, category: flagCategory(f.category), client: f.client, model: f.model ?? null, requestId: f.requestId ?? null, upstreamId: f.upstreamId ?? null, detail: f.detail ?? null });
  });
}

/** Every write begun so far, ended (tests, and before a read). */
export async function promptFlagsWritten(): Promise<void> {
  await Promise.all([...writing]);
}

/** The newest flags, of every organization or of one: of the last `days`, or `since` a time. */
export async function recentPromptFlags(o: { tenant?: string; days?: number; since?: Date; limit?: number } = {}, now = new Date()) {
  if (!databaseEnabled()) return [];
  await promptFlagsWritten();
  const where = [gte(promptFlags.at, o.since ?? new Date(now.getTime() - (o.days ?? 30) * 86_400_000))];
  if (o.tenant) where.push(eq(promptFlags.tenant, o.tenant));
  return ormRequired().select().from(promptFlags).where(and(...where)).orderBy(desc(promptFlags.at)).limit(Math.min(Math.max(o.limit ?? 100, 1), 500));
}

export async function prunePromptFlags(now = new Date(), keepDays = PROMPT_FLAGS_KEEP_DAYS): Promise<number> {
  if (!databaseEnabled()) return 0;
  return (await ormRequired().delete(promptFlags).where(lt(promptFlags.at, new Date(now.getTime() - keepDays * 86_400_000))).returning({ id: promptFlags.id })).length;
}

export async function deletePromptFlagsFor(tenant: string): Promise<void> {
  await promptFlagsWritten();
  if (databaseEnabled()) await ormRequired().delete(promptFlags).where(eq(promptFlags.tenant, tenant));
}
