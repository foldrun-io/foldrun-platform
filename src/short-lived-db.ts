// Short-lived rows: a `foldrun login` request and an OAuth consent in flight.
//
// Both were files under the data root — cli-logins.json, rewritten whole by
// every web pod, and .oauth-pending/<nonce>.json, holding a client secret in
// plain text. Both live ten minutes and are used once. As rows, "used once"
// is a single DELETE … RETURNING: two polls, or two callbacks with the same
// nonce, cannot both get the key or the consent. The secret each carries is
// encrypted before it is written, under the account's key.

import { and, count, eq, gt, inArray, lte } from "drizzle-orm";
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

/** Drop what has expired, and say how many live requests remain. */
export async function sweepCliLoginsDb(on?: Db): Promise<number> {
  const q = on ?? ormRequired();
  await q.delete(cliLogins).where(lte(cliLogins.expiresAt, new Date()));
  const [{ n }] = await q.select({ n: count() }).from(cliLogins);
  return Number(n);
}

/**
 * The sweep, and what it swept that a person had approved but no app collected: their sealed grants, so the
 * keys minted for them are revoked rather than left live with no holder (16 Dec 2026, OAuth sign-in: a
 * terminal closed after its browser approved). `waiting`: the requests still live, as sweepCliLoginsDb says.
 */
export async function sweepCliLoginsUncollectedDb(on?: Db): Promise<{ waiting: number; uncollected: Record<string, unknown>[] }> {
  // One transaction (Codex): a count that failed must not leave the grants deleted and never handed back.
  const run = async (q: Db) => {
    const gone = await q.delete(cliLogins).where(lte(cliLogins.expiresAt, new Date())).returning({ status: cliLogins.status, grant: cliLogins.grant });
    const [{ n }] = await q.select({ n: count() }).from(cliLogins);
    const uncollected = gone.filter((r) => r.status === "approved" && r.grant && typeof r.grant === "object").map((r) => r.grant as Record<string, unknown>);
    return { waiting: Number(n), uncollected };
  };
  return on ? run(on) : ormRequired().transaction((tx) => run(tx as unknown as Db));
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
 * left alone; an expired one is removed.
 */
export async function pollCliLoginDb(
  id: string,
  on?: Db,
): Promise<{ state: "pending" } | { state: "expired"; uncollected?: Record<string, unknown> } | { state: "decided"; row: CliLoginRow }> {
  const q = on ?? ormRequired();
  const now = new Date();
  const [taken] = await q
    .delete(cliLogins)
    // Only a finished decision: a claimed request has no key yet.
    .where(and(eq(cliLogins.id, id), inArray(cliLogins.status, ["approved", "denied"]), gt(cliLogins.expiresAt, now)))
    .returning();
  if (taken) return { state: "decided", row: asRow(taken) };
  const [r] = await q.select({ expiresAt: cliLogins.expiresAt }).from(cliLogins).where(eq(cliLogins.id, id));
  if (r && r.expiresAt > now) return { state: "pending" };
  if (!r) return { state: "expired" };
  // Ended: deleted only as ended, and what it held read from the row this statement deleted (Codex), so a poll
  // that collected it a moment before is never undone. Approved and never collected: its grant, so the caller
  // revokes the key minted for it (16 Dec 2026).
  const [gone] = await q
    .delete(cliLogins)
    .where(and(eq(cliLogins.id, id), lte(cliLogins.expiresAt, now)))
    .returning({ status: cliLogins.status, grant: cliLogins.grant });
  if (gone && gone.status === "approved" && gone.grant && typeof gone.grant === "object") return { state: "expired", uncollected: gone.grant as Record<string, unknown> };
  return { state: "expired" };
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
