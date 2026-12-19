// Short-lived rows: a `foldrun login` request and an OAuth consent in flight.
//
// Both were files under the data root — cli-logins.json, rewritten whole by
// every web pod, and .oauth-pending/<nonce>.json, holding a client secret in
// plain text. Both live ten minutes and are used once. As rows, "used once"
// is a single DELETE … RETURNING: two polls, or two callbacks with the same
// nonce, cannot both get the key or the consent. The secret each carries is
// encrypted before it is written, under the account's key.

import { and, count, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { ormRequired, type Db } from "./db.ts";
import { cliLogins, oauthPending } from "./schema.ts";

export interface CliLoginRow {
  id: string;
  code: string;
  hostname: string;
  /** The requesting network, coarsely, and its country — null when not known. */
  requestedFrom?: string | null;
  requestedCountry?: string | null;
  /** `approving`: a person won the request and its key is being minted —
   *  still pending to the CLI, decided to anyone else who tries. */
  status: "pending" | "approving" | "approved" | "denied";
  /** The minted key, encrypted, plus who it belongs to. */
  grant: Record<string, unknown> | null;
  createdAt: Date;
  expiresAt: Date;
}

const asRow = (r: typeof cliLogins.$inferSelect): CliLoginRow => ({
  id: r.id,
  code: r.code,
  hostname: r.hostname,
  requestedFrom: r.requestedFrom ?? null,
  requestedCountry: r.requestedCountry ?? null,
  status: r.status as CliLoginRow["status"],
  grant: (r.grant as Record<string, unknown> | null) ?? null,
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
});

export async function sweepCliLoginsDb(on?: Db): Promise<number> {
  return (await sweepCliLoginsUncollectedDb(on)).waiting;
}

/** Keep the row until its key is revoked. Expired receipts remain inaccessible to collectors. */
export async function sweepCliLoginsUncollectedDb(on?: Db): Promise<{ waiting: number; uncollected: Record<string, unknown>[] }> {
  return (on ?? ormRequired()).transaction(async (q) => {
    const now = new Date();
    const gone = await q
      .delete(cliLogins)
      .where(and(lte(cliLogins.expiresAt, now), or(ne(cliLogins.status, "approved"), isNull(cliLogins.grant))))
      .returning({ status: cliLogins.status, grant: cliLogins.grant });
    const [{ n }] = await q.select({ n: count() }).from(cliLogins).where(gt(cliLogins.expiresAt, now));
    const uncollected = gone.filter((r) => r.status === "approved" && r.grant && typeof r.grant === "object").map((r) => r.grant as Record<string, unknown>);
    return { waiting: Number(n), uncollected };
  });
}

export const CLI_ACK_GRACE_MS = 60_000;

/**
 * Approved sign-ins no app collected, held while `revoke` runs on each, and deleted when it says so (16 Dec 2026).
 * One transaction: the rows stay locked until the revokes are done, so two sign-ins starting at once never both
 * revoke the same key (Codex), and a poll still committing its collection is skipped (SKIP LOCKED). `id` picks one.
 */
export async function revokeUncollectedCliLoginsDb(revoke: (grant: Record<string, unknown>, on: Db) => Promise<boolean>, opts: { id?: string } = {}, on?: Db): Promise<number> {
  return (on ?? ormRequired()).transaction(async (q) => {
    const rows = await q
      .select({ code: cliLogins.code, grant: cliLogins.grant })
      .from(cliLogins)
      .where(and(eq(cliLogins.status, "approved"), isNotNull(cliLogins.grant), lte(cliLogins.expiresAt, sql`clock_timestamp() - case when ${cliLogins.grant}->>'received' = 'true' then ${CLI_ACK_GRACE_MS}::int * interval '1 millisecond' else interval '0' end`), ...(opts.id ? [eq(cliLogins.id, opts.id)] : [])))
      .for("update", { skipLocked: true });
    let done = 0;
    for (const r of rows) {
      if (!(await revoke(r.grant as Record<string, unknown>, q))) continue;
      await q.delete(cliLogins).where(eq(cliLogins.code, r.code));
      done++;
    }
    return done;
  });
}

/** A request gone at once (an app's OAuth sign-in denied: nothing will poll it, so it would hold a place). */
export async function deleteCliLoginDb(code: string, on?: Db): Promise<void> {
  const q = on ?? ormRequired();
  await q.delete(cliLogins).where(eq(cliLogins.code, code));
}

/** Insert a request; false when its code is already taken, so the caller draws another. */
export async function insertCliLoginDb(row: Omit<CliLoginRow, "grant">, on?: Db): Promise<boolean> {
  const q = on ?? ormRequired();
  const got = await q
    .insert(cliLogins)
    .values({ ...row, grant: null })
    .onConflictDoNothing({ target: cliLogins.code })
    .returning({ id: cliLogins.id });
  return got.length === 1;
}

/** A live request by the code the browser shows. */
export async function findCliLoginByCodeDb(code: string, on?: Db): Promise<CliLoginRow | null> {
  const q = on ?? ormRequired();
  const [r] = await q
    .select()
    .from(cliLogins)
    .where(and(eq(cliLogins.code, code), gt(cliLogins.expiresAt, new Date())));
  return r ? asRow(r) : null;
}

/**
 * Win a live, still-pending request for an approval, before its key exists:
 * pending → approving in one statement, so of two people approving at once
 * exactly one goes on to mint a key (FOL-94). False if there is none.
 */
export async function claimCliLoginDb(code: string, on?: Db): Promise<boolean> {
  const q = on ?? ormRequired();
  const got = await q
    .update(cliLogins)
    .set({ status: "approving" })
    .where(and(eq(cliLogins.code, code), eq(cliLogins.status, "pending"), gt(cliLogins.expiresAt, new Date())))
    .returning({ id: cliLogins.id });
  return got.length === 1;
}

/** Give a claim back: the key could not be minted, so the request is pending again. */
export async function unclaimCliLoginDb(code: string, on?: Db): Promise<void> {
  const q = on ?? ormRequired();
  await q.update(cliLogins).set({ status: "pending" }).where(and(eq(cliLogins.code, code), eq(cliLogins.status, "approving")));
}

/** Record the decision on a live request: a denial while it is still
 *  pending; an approval while pending or claimed (claimCliLoginDb). False
 *  if there is none. */
export async function decideCliLoginDb(
  code: string,
  status: "approved" | "denied",
  grant: Record<string, unknown> | null,
  on?: Db,
): Promise<boolean> {
  const q = on ?? ormRequired();
  const from = status === "approved" ? ["pending", "approving"] : ["pending"];
  const got = await q
    .update(cliLogins)
    .set({ status, grant })
    .where(and(eq(cliLogins.code, code), inArray(cliLogins.status, from), gt(cliLogins.expiresAt, new Date())))
    .returning({ id: cliLogins.id });
  return got.length === 1;
}

/**
 * The CLI's poll. A decided request is taken — deleted and returned — in one
 * statement, so the key reaches exactly one process. An undecided live one is
 * left alone. The sweep keeps expired grants until revocation succeeds (16 Dec 2026).
 */
export async function pollCliLoginDb(
  id: string,
  on?: Db,
  replay = false,
  accepts?: (grant: Record<string, unknown>) => boolean,
): Promise<{ state: "pending" } | { state: "expired" } | { state: "decided"; row: CliLoginRow }> {
  const q = on ?? ormRequired();
  const now = sql`clock_timestamp()`;
  if (replay || accepts) return q.transaction(async t => {
    const [row] = await t.select().from(cliLogins).where(and(eq(cliLogins.id, id), gt(cliLogins.expiresAt, now))).for("update");
    if (!row) return { state: "expired" as const };
    if (row.status !== "approved" && row.status !== "denied") return { state: "pending" as const };
    const grant = row.grant as Record<string, unknown> | null;
    if (row.status === "approved" && accepts && (!grant || !accepts(grant))) return { state: "expired" as const };
    if (replay && row.status === "approved" && grant) {
      if (!grant.received) await t.update(cliLogins).set({ grant: { ...grant, received: true } }).where(eq(cliLogins.id, id));
    } else await t.delete(cliLogins).where(eq(cliLogins.id, id));
    return { state: "decided" as const, row: asRow(row) };
  });
  const [taken] = await q
    .delete(cliLogins)
    // Only a finished decision: a claimed request has no key yet.
    .where(and(eq(cliLogins.id, id), inArray(cliLogins.status, ["approved", "denied"]), gt(cliLogins.expiresAt, now)))
    .returning();
  if (taken) return { state: "decided", row: asRow(taken) };
  const [r] = await q.select({ id: cliLogins.id }).from(cliLogins).where(and(eq(cliLogins.id, id), gt(cliLogins.expiresAt, now)));
  return r ? { state: "pending" } : { state: "expired" };
}

/** Park a consent. Expired ones are swept on the way in. */
export async function putOAuthPendingDb(
  nonce: string,
  tenant: string,
  payload: Record<string, unknown>,
  expiresAt: Date,
  on?: Db,
): Promise<void> {
  const q = on ?? ormRequired();
  await q.delete(oauthPending).where(lte(oauthPending.expiresAt, new Date()));
  await q.insert(oauthPending).values({ nonce, tenant, payload, expiresAt });
}

/** Read a parked record without taking it (a hand-off page shows it first). */
export async function peekOAuthPendingDb(
  nonce: string,
  on?: Db,
): Promise<{ tenant: string; payload: Record<string, unknown>; expired: boolean } | null> {
  const q = on ?? ormRequired();
  const [r] = await q.select().from(oauthPending).where(eq(oauthPending.nonce, nonce));
  if (!r) return null;
  return { tenant: r.tenant, payload: r.payload as Record<string, unknown>, expired: r.expiresAt <= new Date() };
}

/** Take a consent: returned once, whoever asks second gets null. Expired counts as gone. */
export async function takeOAuthPendingDb(
  nonce: string,
  on?: Db,
): Promise<{ tenant: string; payload: Record<string, unknown>; expired: boolean } | null> {
  const q = on ?? ormRequired();
  const [r] = await q.delete(oauthPending).where(eq(oauthPending.nonce, nonce)).returning();
  if (!r) return null;
  return { tenant: r.tenant, payload: r.payload as Record<string, unknown>, expired: r.expiresAt <= new Date() };
}
