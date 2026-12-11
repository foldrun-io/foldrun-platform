// Service accounts in the database (In/Out S2, FOL-787). A project's own
// identity for a partner's keys, so they do not end with the person who made
// them. The rules (who may, what a key may be) are the web layer's
// (server/service-accounts.ts); this file only stores, under the locks that
// keep a key from being minted for an account a concurrent disable has ended.

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { ormRequired, type Db } from "./db.ts";
import { serviceAccounts } from "./schema.ts";
import { revokeServiceAccountKeysDb } from "./api-keys-db.ts";

export interface ServiceAccountRow {
  id: string;
  tenant: string;
  workspace: string;
  name: string;
  description: string | null;
  createdAt: string;
  createdById: string | null;
  createdByEmail: string | null;
  disabledAt: string | null;
  deletedAt: string | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const toRow = (r: typeof serviceAccounts.$inferSelect): ServiceAccountRow => ({
  id: r.id,
  tenant: r.tenant,
  workspace: r.workspace,
  name: r.name,
  description: r.description,
  createdAt: r.createdAt.toISOString(),
  createdById: r.createdById,
  createdByEmail: r.createdByEmail,
  disabledAt: iso(r.disabledAt),
  deletedAt: iso(r.deletedAt),
});

/** Always a transaction: inside the caller's, a savepoint; given the pool
 *  handle or nothing, a transaction of its own — never statements that commit
 *  one by one, so a tombstone never lands without its keys' revocation (Codex). */
/** The project's lock, shared, for the rest of the caller's transaction: the one its other writers take and a
 *  delete or rename holds while the folder goes or moves (session-messages projectLockName). */
export async function holdProjectSharedDb(tenant: string, workspace: string, on: DbTx): Promise<boolean> {
  const { projectLockName } = await import("./session-messages.ts");
  // Never waits: the caller holds the install-wide people lock, and a rename or delete may take a while (Codex r5).
  const got = await on.execute(sql`SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${projectLockName(tenant, workspace)}, 0)) AS ok`);
  return (got.rows[0] as { ok?: boolean } | undefined)?.ok === true;
}

/** A transaction, never the pool: a row lock taken on the pool ends with its statement (Codex). */
export type DbTx = Parameters<Parameters<ReturnType<typeof ormRequired>["transaction"]>[0]>[0];

function inTx<T>(on: Db | undefined, fn: (d: Db) => Promise<T>): Promise<T> {
  return (on ?? ormRequired()).transaction((t) => fn(t as unknown as Db));
}

/** A project's service accounts, oldest first; deleted ones left out. */
export async function listServiceAccountsDb(tenant: string, workspace: string | null, on?: Db): Promise<ServiceAccountRow[]> {
  const d = on ?? ormRequired();
  const rows = await d
    .select()
    .from(serviceAccounts)
    .where(and(eq(serviceAccounts.tenant, tenant), isNull(serviceAccounts.deletedAt), ...(workspace === null ? [] : [eq(serviceAccounts.workspace, workspace)])))
    .orderBy(asc(serviceAccounts.createdAt));
  return rows.map(toRow);
}

/** One by id, tombstones included (a key names its account by id for life). */
export async function getServiceAccountDb(tenant: string, id: string, on?: Db): Promise<ServiceAccountRow | null> {
  const d = on ?? ormRequired();
  const [r] = await d.select().from(serviceAccounts).where(and(eq(serviceAccounts.tenant, tenant), eq(serviceAccounts.id, id))).limit(1);
  return r ? toRow(r) : null;
}

/** The account, live, locked for the rest of the caller's transaction: what a
 *  key is minted or rotated under, so a disable or delete (which updates this
 *  row) cannot land between the check and the key's write. Null when it is
 *  gone, disabled or not of this tenant. */
export async function lockActiveServiceAccountDb(tenant: string, id: string, on: DbTx): Promise<ServiceAccountRow | null> {
  const got = await on.execute(sql`SELECT id FROM service_accounts WHERE tenant = ${tenant} AND id = ${id} AND disabled_at IS NULL AND deleted_at IS NULL FOR UPDATE`);
  if (got.rows.length === 0) return null;
  return getServiceAccountDb(tenant, id, on);
}

/** service-accounts.json into the table, once, at boot (a file install moving to Postgres), with their own ids
 *  and dates, before its keys are imported. A row already there is left alone. Returns how many were added. */
export async function importServiceAccountsDb(rows: ServiceAccountRow[], on?: Db): Promise<number> {
  if (!rows.length) return 0;
  // In batches (ten parameters a row, Postgres takes 65,535), all in one
  // transaction: a name clash anywhere rolls the whole import back (Codex).
  return (on ?? ormRequired()).transaction(async (d) => {
    let added = 0;
    for (let i = 0; i < rows.length; i += 1000) {
      const got = await d
        .insert(serviceAccounts)
        .values(
          rows.slice(i, i + 1000).map((r) => ({
            id: r.id,
            tenant: r.tenant,
            workspace: r.workspace,
            name: r.name,
            description: r.description,
            createdById: r.createdById,
            createdByEmail: r.createdByEmail,
            createdAt: new Date(r.createdAt),
            disabledAt: r.disabledAt ? new Date(r.disabledAt) : null,
            deletedAt: r.deletedAt ? new Date(r.deletedAt) : null,
          })),
        )
        // Only the same id is "already there": another account holding a name
        // live is a conflict to reconcile, so it throws and the file is kept (Codex).
        .onConflictDoNothing({ target: serviceAccounts.id })
        .returning({ id: serviceAccounts.id });
      added += got.length;
    }
    return added;
  });
}

/** Drizzle wraps the driver's error: its code is on the error or its cause. */
const uniqueViolation = (err: unknown) => {
  const e = err as { code?: string; cause?: { code?: string } };
  return (e.code ?? e.cause?.code) === "23505";
};

/** A new account. A name already live in the project is a 409 (unique index). */
export async function insertServiceAccountDb(row: Omit<ServiceAccountRow, "createdAt" | "disabledAt" | "deletedAt">, on?: Db): Promise<ServiceAccountRow> {
  const d = on ?? ormRequired();
  try {
    const [r] = await d.insert(serviceAccounts).values({ ...row }).returning();
    return toRow(r);
  } catch (err) {
    if (uniqueViolation(err)) {
      throw Object.assign(new Error(`a service account named "${row.name}" is already in ${row.workspace}`), { status: 409 });
    }
    throw err;
  }
}

/** Rename or describe it. */
export async function updateServiceAccountDb(tenant: string, id: string, patch: { name?: string; description?: string | null }, on?: Db, workspace?: string): Promise<ServiceAccountRow | null> {
  const d = on ?? ormRequired();
  try {
    const [r] = await d
      .update(serviceAccounts)
      .set({ ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.description !== undefined ? { description: patch.description } : {}) })
      // The workspace the caller checked, too: a rename that moved it meanwhile makes this match nothing (Codex r5).
      .where(and(eq(serviceAccounts.tenant, tenant), eq(serviceAccounts.id, id), isNull(serviceAccounts.deletedAt), ...(workspace === undefined ? [] : [eq(serviceAccounts.workspace, workspace)])))
      .returning();
    return r ? toRow(r) : null;
  } catch (err) {
    if (uniqueViolation(err)) throw Object.assign(new Error(`a service account named "${patch.name}" is already in this project`), { status: 409 });
    throw err;
  }
}

/** Disable (keep the record) or delete (tombstone) it, and revoke every key it
 *  owns, in one transaction. Disabling twice is a no-op; there is no
 *  re-enable that brings a key back: new keys are minted. Returns the keys
 *  revoked, or null when there was no such live account. */
export async function endServiceAccountDb(tenant: string, id: string, how: "disable" | "delete", on?: Db, workspace?: string): Promise<string[] | null> {
  return inTx(on, async (d) => {
    const now = new Date();
    const [r] = await d
      .update(serviceAccounts)
      .set(how === "delete" ? { deletedAt: now, disabledAt: sql`coalesce(${serviceAccounts.disabledAt}, now())` } : { disabledAt: sql`coalesce(${serviceAccounts.disabledAt}, now())` })
      // The workspace the caller checked, too: a rename that moved it meanwhile makes this match nothing (Codex r5).
      .where(and(eq(serviceAccounts.tenant, tenant), eq(serviceAccounts.id, id), isNull(serviceAccounts.deletedAt), ...(workspace === undefined ? [] : [eq(serviceAccounts.workspace, workspace)])))
      .returning({ id: serviceAccounts.id });
    if (!r) return null;
    return revokeServiceAccountKeysDb(tenant, id, d);
  });
}

/** A project was renamed (`to`) or deleted (null): its accounts move with it,
 *  or are deleted with their keys. Returns the accounts touched. */
export async function retargetServiceAccountsDb(tenant: string, from: string, to: string | null, on?: Db): Promise<string[]> {
  return inTx(on, async (d) => {
    if (to !== null) {
      const moved = await d
        .update(serviceAccounts)
        .set({ workspace: to })
        .where(and(eq(serviceAccounts.tenant, tenant), eq(serviceAccounts.workspace, from), isNull(serviceAccounts.deletedAt)))
        .returning({ id: serviceAccounts.id });
      return moved.map((x) => x.id);
    }
    const gone = await d
      .update(serviceAccounts)
      .set({ deletedAt: new Date(), disabledAt: sql`coalesce(${serviceAccounts.disabledAt}, now())` })
      .where(and(eq(serviceAccounts.tenant, tenant), eq(serviceAccounts.workspace, from), isNull(serviceAccounts.deletedAt)))
      .returning({ id: serviceAccounts.id });
    // One update for all of them, not one per account (Codex).
    if (gone.length) await revokeServiceAccountKeysDb(tenant, gone.map((g) => g.id), d);
    return gone.map((x) => x.id);
  });
}
