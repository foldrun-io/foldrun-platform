// API keys in Postgres.
//
// keys.json held every account's keys in one file at the data root: read in
// full on every authenticated request, rewritten whole on every create and
// revoke, with no lock — two keys minted at once could lose one. Here a
// request is one lookup by the hash's unique index, and a create is one
// insert. Only the SHA-256 of a key is ever stored.

import { and, asc, eq, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { ormRequired, type Db } from "./db.ts";
import { apiKeys } from "./schema.ts";

/** Changes that decide whether a key is honoured (revoked, expiry, grant,
 *  require-customer) are announced on this channel with the key's id, in the
 *  write's own statement or transaction, so every gateway copy drops its
 *  cached copy on commit (gateway-door.ts) instead of up to 10 s later. */
export const API_KEY_CHANNEL = "foldrun_api_key";

async function announceKeys(on: Db, ids: string[]): Promise<void> {
  for (const id of ids) await on.execute(sql`SELECT pg_notify(${API_KEY_CHANNEL}, ${id})`);
}

/** The change and its announcement in one transaction — the caller's, or one
 *  of its own — so a committed change is always announced and an announced
 *  one always committed. */
function inTx<T>(on: Db | undefined, fn: (d: Db) => Promise<T>): Promise<T> {
  return on ? fn(on) : ormRequired().transaction((t) => fn(t));
}

/** The shape the web layer has always used (keys.json's records). */
export interface ApiKeyRow {
  id: string;
  hash: string;
  prefix: string;
  label: string;
  tenant: string;
  createdAt: string;
  createdBy?: string;
  revokedAt: string | null;
  /** When an admin deleted it (17 Nov 2026): it is revoked too, and no list
   *  shows it again. The row stays for the audit trail and spend lines. */
  deletedAt?: string | null;
  scope?: { workspace: string; access: "read" | "write" };
  role?: "viewer" | "editor" | "admin";
  workspaces?: string[] | null;
  /** When it stops working; null or absent never. */
  expiresAt?: string | null;
  /** When it last authenticated (written at most once a minute), and from
   *  where, coarsely — a /24 or /48, never the address. */
  lastUsedAt?: string | null;
  lastIp?: string | null;
  /** When the owner was mailed that it expires within a week. */
  expiryWarnedAt?: string | null;
  /** The id of the key that replaced it in a rotation; null until then. */
  replacedBy?: string | null;
  /** "cli-login" for a key `foldrun login` minted; "cli-minted" for a key one
   *  of those (or one of theirs) made — an ordinary key in every way except
   *  that it ends with the person's password, factor change (FOL-237); absent
   *  for any other. */
  origin?: "cli-login" | "cli-minted";
  /** "a2a" for an outside agent's key (1 Nov 2026): it opens the granted flows' cards and inbound RPC endpoints. */
  purpose?: "a2a" | "gateway";
  /** An A2A key's grant; absent on every other key. */
  a2a?: A2aGrant;
  /** A gateway key's grant; absent on every other key. */
  gateway?: GatewayGrant;
  /** FOL-168: runs and gateway calls with this key must name a customer. */
  requireCustomer?: boolean;
}

/** What a gateway key may spend (10 Nov 2026): `capUsd` in all, `dailyUsd`
 *  per UTC day; null for no limit of its own (the account's balance and
 *  daily supply limit still apply). */
export interface GatewayGrant {
  capUsd: number | null;
  dailyUsd: number | null;
  /** "login" (10 Nov 2026): the operator's own Claude login, for an account
   *  the operator allows its credential — not metered, no limits. Absent:
   *  foldrun's models on the platform's API key, metered and billed. */
  credential?: "login" | "account";
  /** An "account" key's wallet budget (FOL-208, 20 Nov 2026): the most the
   *  wallet pays for this key's calls, in dollars CHARGED, over its life —
   *  0 for a key the plan alone pays for. What the plan covers does not
   *  count here (capUsd and dailyUsd still hold every call). Its supply is
   *  always the platform's API keys: a plan with no room, or a provider
   *  that fails, is never a quiet move to the wallet past this budget. */
  walletUsd?: number | null;
  /** A login key's size (14 Nov 2026): "max" is five times "pro", which is
   *  what an absent one is. Read only by an install that keeps usage limits
   *  for login keys (billing().loginPool). */
  plan?: "pro" | "max";
  /** Claude Code's tiers mapped to any served model (Part A5, 10 Nov
   *  2026): `{ sonnet: "openai/gpt-6" }` runs the /model picker's Sonnet on
   *  GPT-6. Absent tiers run as named. */
  models?: GatewayModels;
  /** FOL-268: images and PDFs in a call are read into text by foldrun before the call, so no image or
   *  document tokens are spent on them. Off (absent) by default: it changes what the model sees. */
  mediaToText?: true;
  /** A model grant on an API key (one key, 22 Nov 2026): the id of the
   *  first key of its rotation chain. Its calls are metered as
   *  `gateway:<principal>`, so a rotation — `foldrun login` renews itself —
   *  keeps what it has spent against its limits. Absent on a gateway key,
   *  whose spend stays with its own id (a rotation starts its cap afresh). */
  principal?: string;
}

/**
 * The model grant a key carries, or null (one key, 22 Nov 2026). A gateway
 * key's grant, as ever; or an ordinary API key (no purpose, no deploy
 * scope) that was given one when it was made — `foldrun login` with the
 * person's consent, or POST /v1/keys { models } — so one credential opens
 * both the platform API (its role and projects) and the model routes (this
 * grant's limits). An A2A key never has one, nor a platform key made
 * without it: each keeps exactly its old reach.
 */
export function modelGrantOf(k: Pick<ApiKeyRow, "purpose" | "gateway" | "scope">): GatewayGrant | null {
  if (!k.gateway) return null;
  if (k.purpose === "gateway") return k.gateway;
  if (k.purpose === undefined && !k.scope && k.gateway.credential === "account") return k.gateway;
  return null;
}

/** Whose spend a model call is booked against: the grant's chain, else the key. */
export const meterJobOf = (keyId: string, grant: Pick<GatewayGrant, "principal">): string => `gateway:${grant.principal || keyId}`;

/** The rows a grant edit may touch: a gateway key, or an API key with a model grant. */
const grantHolder = () => or(eq(apiKeys.purpose, "gateway"), and(isNull(apiKeys.purpose), isNotNull(apiKeys.gateway)));

export interface GatewayModels {
  opus?: string;
  sonnet?: string;
  haiku?: string;
}

/** FOL-168: whether a live key requires an end customer on what it starts. */
export async function setRequireCustomerDb(tenant: string, id: string, on: boolean): Promise<boolean> {
  return inTx(undefined, async (d) => {
    const r = await d
      .update(apiKeys)
      .set({ requireCustomer: on ? true : null })
      .where(and(eq(apiKeys.tenant, tenant), eq(apiKeys.id, id), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, r.map((x) => x.id));
    return r.length > 0;
  });
}

/** Change one field of a gateway key's grant against the row as it is
 *  now (jsonb merge in one statement), so two edits at once never write
 *  back each other's snapshot (Codex review, FOL-208). `null` removes the
 *  field. `onlyCredential`: the change applies only to a key of that kind. */
export async function patchGatewayGrantDb(tenant: string, id: string, field: "walletUsd" | "models" | "mediaToText", value: unknown, onlyCredential?: GatewayGrant["credential"], on?: Db): Promise<boolean> {
  return inTx(on, async (d) => {
    const next = value === null ? sql`${apiKeys.gateway} - ${field}::text` : sql`jsonb_set(${apiKeys.gateway}, ${`{${field}}`}::text[], ${JSON.stringify(value)}::jsonb, true)`;
    const rows = await d
      .update(apiKeys)
      .set({ gateway: next })
      .where(and(eq(apiKeys.tenant, tenant), eq(apiKeys.id, id), grantHolder(), isNull(apiKeys.revokedAt), ...(onlyCredential ? [sql`${apiKeys.gateway}->>'credential' = ${onlyCredential}`] : [])))
      .returning({ id: apiKeys.id });
    await announceKeys(d, rows.map((x) => x.id));
    return rows.length === 1;
  });
}

/** Replace a key's model grant (its limits and model mapping). */
export async function setGatewayGrantDb(tenant: string, id: string, gateway: GatewayGrant, on?: Db): Promise<boolean> {
  return inTx(on, async (d) => {
    const rows = await d
      .update(apiKeys)
      .set({ gateway })
      .where(and(eq(apiKeys.tenant, tenant), eq(apiKeys.id, id), grantHolder(), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, rows.map((x) => x.id));
    return rows.length === 1;
  });
}

/** What an A2A key may reach: one workspace, the flows it names (each must
 *  also be published), and how many of its tasks may be open at once.
 *  `principal` is the id of the first key of a rotation chain — the owner
 *  of the tasks — so a rotated key keeps them. */
export interface A2aGrant {
  workspace: string;
  flows: string[];
  /** Stable inbound identities when minted after a flow rename. */
  flowIdentities?: string[];
  principal: string;
  maxTasks: number;
  /** In/Out S2 (FOL-787): the service account that owns this key, when a
   *  project owns it rather than a person. Kept inside the grant so every
   *  copy of the grant (rotation, a project rename) carries it, even in a
   *  process from before S2. Absent on a person's A2A key. */
  serviceAccount?: string;
  /** Who issued it, by id, for the trail: immutable, unlike an address. */
  issuedById?: string;
}

const toRow = (r: typeof apiKeys.$inferSelect): ApiKeyRow => ({
  id: r.id,
  hash: r.hash,
  prefix: r.prefix,
  label: r.label,
  tenant: r.tenant,
  createdAt: r.createdAt.toISOString(),
  ...(r.createdBy ? { createdBy: r.createdBy } : {}),
  revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
  ...(r.deletedAt ? { deletedAt: r.deletedAt.toISOString() } : {}),
  ...(r.scope ? { scope: r.scope as ApiKeyRow["scope"] } : {}),
  ...(r.role ? { role: r.role as ApiKeyRow["role"] } : {}),
  workspaces: (r.workspaces as string[] | null) ?? null,
  expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
  lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
  lastIp: r.lastIp ?? null,
  expiryWarnedAt: r.expiryWarnedAt ? r.expiryWarnedAt.toISOString() : null,
  replacedBy: r.replacedBy ?? null,
  ...(r.origin === "cli-login" || r.origin === "cli-minted" ? { origin: r.origin } : {}),
  ...(r.purpose === "a2a" || r.purpose === "gateway" ? { purpose: r.purpose } : {}),
  ...(r.a2a ? { a2a: r.a2a as A2aGrant } : {}),
  ...(r.gateway ? { gateway: r.gateway as GatewayGrant } : {}),
  ...(r.requireCustomer ? { requireCustomer: true } : {}),
});

const toValues = (k: ApiKeyRow): typeof apiKeys.$inferInsert => ({
  id: k.id,
  hash: k.hash,
  prefix: k.prefix,
  label: k.label,
  tenant: k.tenant,
  createdAt: new Date(k.createdAt),
  createdBy: k.createdBy ?? null,
  revokedAt: k.revokedAt ? new Date(k.revokedAt) : null,
  deletedAt: k.deletedAt ? new Date(k.deletedAt) : null,
  scope: k.scope ?? null,
  role: k.role ?? null,
  workspaces: k.workspaces ?? null,
  expiresAt: k.expiresAt ? new Date(k.expiresAt) : null,
  lastUsedAt: k.lastUsedAt ? new Date(k.lastUsedAt) : null,
  lastIp: k.lastIp ?? null,
  expiryWarnedAt: k.expiryWarnedAt ? new Date(k.expiryWarnedAt) : null,
  replacedBy: k.replacedBy ?? null,
  origin: k.origin ?? null,
  purpose: k.purpose ?? null,
  a2a: k.a2a ?? null,
  gateway: k.gateway ?? null,
  requireCustomer: k.requireCustomer ? true : null,
});

export async function insertApiKeyDb(k: ApiKeyRow, on?: Db, room?: (live: number) => void): Promise<void> {
  if (!room) {
    await (on ?? ormRequired()).insert(apiKeys).values(toValues(k));
    return;
  }
  // Plan limits (FOL-713 step 6): the account's live keys are counted and the
  // new one written in one transaction, after an advisory lock on the account
  // (a row lock does not serialise inserts, FOL-683), so two keys made at the
  // last slot cannot both land. `room` throws to refuse.
  await inTx(on, async (d) => {
    await d.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`plan:api_keys:${k.tenant}`}))`);
    room(await liveKeyCountDb(k.tenant, d));
    await d.insert(apiKeys).values(toValues(k));
  });
}

/** The account's live keys, as a plan counts them: not revoked, not deleted,
 *  not past their expiry, and not a `foldrun login` key (a person's sign-in
 *  on one computer, made silently from the subscription, as a browser
 *  session is: owner, 26 Nov 2026 — never counted, never refused), nor one
 *  a rotation replaced that lives on through its grace while its replacement
 *  or any later key of its chain is live (the chain is one key, Codex code
 *  r1 #5, r2 #4, r3 #4). */
export async function liveKeyCountDb(tenant: string, on?: Db): Promise<number> {
  const [r] = await (on ?? ormRequired())
    .select({ n: sql<number>`count(*)::int` })
    .from(apiKeys)
    .where(and(eq(apiKeys.tenant, tenant), isNull(apiKeys.revokedAt), isNull(apiKeys.deletedAt), or(isNull(apiKeys.expiresAt), sql`${apiKeys.expiresAt} > now()`), or(isNull(apiKeys.origin), ne(apiKeys.origin, "cli-login")), or(isNull(apiKeys.replacedBy), sql`NOT EXISTS (WITH RECURSIVE chain(id, n) AS (SELECT ${apiKeys.replacedBy}, 1 UNION ALL SELECT k.replaced_by, chain.n + 1 FROM api_keys k JOIN chain ON k.id = chain.id WHERE k.replaced_by IS NOT NULL AND chain.n < 64) SELECT 1 FROM chain JOIN api_keys r ON r.id = chain.id WHERE r.revoked_at IS NULL AND r.deleted_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > now()))`)));
  return Number(r?.n ?? 0);
}

/** The key presented, by its hash — revoked or not; the caller says which. */
export async function findApiKeyByHashDb(hash: string, on?: Db): Promise<ApiKeyRow | null> {
  const [r] = await (on ?? ormRequired()).select().from(apiKeys).where(eq(apiKeys.hash, hash));
  return r ? toRow(r) : null;
}

/** Queued calls recheck the submitting key without storing its bearer secret. */
export async function findBatchKey(tenant: string, id: string): Promise<ApiKeyRow | null> {
  const [r] = await ormRequired().select().from(apiKeys).where(and(eq(apiKeys.tenant, tenant), eq(apiKeys.id, id), isNull(apiKeys.deletedAt)));
  return r ? toRow(r) : null;
}

/** The account's keys, live and revoked; a deleted key is never listed. */
export async function listApiKeysDb(tenant: string, on?: Db): Promise<ApiKeyRow[]> {
  const rows = await (on ?? ormRequired()).select().from(apiKeys).where(and(eq(apiKeys.tenant, tenant), isNull(apiKeys.deletedAt))).orderBy(asc(apiKeys.createdAt));
  return rows.map(toRow);
}

/** Delete one of this account's keys (17 Nov 2026): revoked now if it was
 *  not already, and gone from every list. False when it is not theirs, not
 *  there or already deleted. */
export async function deleteApiKeyDb(tenant: string, id: string, on?: Db): Promise<boolean> {
  return inTx(on, async (d) => {
    const at = new Date();
    const got = await d
      .update(apiKeys)
      .set({ deletedAt: at, revokedAt: sql`coalesce(${apiKeys.revokedAt}, ${at})` })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.tenant, tenant), isNull(apiKeys.deletedAt)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, got.map((x) => x.id));
    return got.length === 1;
  });
}

/** Revoke one of this account's keys. False when it is not theirs or not there. */
export async function revokeApiKeyDb(tenant: string, id: string, on?: Db): Promise<boolean> {
  return inTx(on, async (d) => {
    const got = await d
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.tenant, tenant)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, got.map((x) => x.id));
    return got.length === 1;
  });
}

/** Revoke every live key a service account owns (its `a2a` grant names it),
 *  announced in the same transaction: a disabled or deleted account's keys end
 *  with it. Returns the keys revoked. */
export async function revokeServiceAccountKeysDb(tenant: string, serviceAccount: string | string[], on?: Db): Promise<string[]> {
  const ids = Array.isArray(serviceAccount) ? serviceAccount : [serviceAccount];
  // Its own transaction (a savepoint inside the caller's): the revocations and
  // their announcement commit together even when handed the pool (Codex).
  return (on ?? ormRequired()).transaction(async (d) => {
    const revoked: string[] = [];
    // In batches, one transaction: a bind parameter per account, and Postgres takes 65,535 (Codex r5).
    for (let i = 0; i < ids.length; i += 1000) {
      const batch = ids.slice(i, i + 1000);
      const got = await d
        .update(apiKeys)
        .set({ revokedAt: new Date() })
        .where(and(eq(apiKeys.tenant, tenant), isNull(apiKeys.revokedAt), sql`${apiKeys.a2a}->>'serviceAccount' IN (${sql.join(batch.map((x) => sql`${x}`), sql`, `)})`))
        .returning({ id: apiKeys.id });
      revoked.push(...got.map((x) => x.id));
    }
    await announceKeys(d, revoked);
    return revoked;
  });
}

/** Revoke every key of an account that is not revoked yet (FOL-490: deleting
 *  an account left its keys working). The rows stay, as for a deleted key. The
 *  revocations are announced in the caller's transaction. Returns how many. */
export async function revokeTenantKeysDb(tenant: string, on?: Db): Promise<number> {
  return inTx(on, async (d) => {
    const got = await d
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.tenant, tenant), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, got.map((x) => x.id));
    return got.length;
  });
}

/** Record that a key authenticated: when, and from where (already coarse). */
export async function touchApiKeyDb(id: string, at: Date, ip: string | null, on?: Db): Promise<void> {
  await (on ?? ormRequired()).update(apiKeys).set({ lastUsedAt: at, lastIp: ip }).where(eq(apiKeys.id, id));
}

/** The same, for every key that authenticated in a window: ONE statement
 *  (key-cache.ts queues them), not one per key. */
export async function touchApiKeysDb(rows: { id: string; at: Date; ip: string | null }[], on?: Db): Promise<void> {
  if (!rows.length) return;
  const values = sql.join(rows.map((r) => sql`(${r.id}, ${r.at.toISOString()}::timestamptz, ${r.ip}::text)`), sql`, `);
  await (on ?? ormRequired()).execute(sql`UPDATE api_keys AS k SET last_used_at = v.at, last_ip = v.ip FROM (VALUES ${values}) AS v(id, at, ip) WHERE k.id = v.id`);
}

/** Bring a key's end forward (never back): a rotation's grace. False when
 *  it is not this account's. LEAST in the statement, as keys.json's
 *  shortenExpiry compares: this used to set whatever it was given, so a 24h
 *  grace on a key that ended in ten minutes gave it another day. */
export async function setApiKeyExpiryDb(tenant: string, id: string, expiresAt: Date, on?: Db): Promise<boolean> {
  return inTx(on, async (d) => {
    const got = await d
      .update(apiKeys)
      .set({ expiresAt: sql`least(coalesce(${apiKeys.expiresAt}, ${expiresAt}), ${expiresAt})` })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.tenant, tenant)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, got.map((x) => x.id));
    return got.length === 1;
  });
}

/** A project was deleted (`to` null) or renamed: the name leaves every key of
 *  the account that names it, so a later project given that name is not theirs
 *  (FOL-237). On rename the key follows to the new name. A key that named only
 *  this project is left with an EMPTY list, which opens nothing — never NULL,
 *  which is every project. An A2A key's one project goes the same way: revoked
 *  on a delete, moved on a rename. Announced like any change to a key.
 *  Returns the keys changed. */
export async function retargetKeyWorkspacesDb(tenant: string, from: string, to: string | null, on?: Db): Promise<string[]> {
  return inTx(on, async (d) => {
    const named = await d
      .update(apiKeys)
      .set({
        workspaces: sql`(SELECT coalesce(jsonb_agg(CASE WHEN e.v = ${from}::text THEN ${to}::text ELSE e.v END ORDER BY e.n) FILTER (WHERE e.v <> ${from}::text OR ${to}::text IS NOT NULL), '[]'::jsonb) FROM jsonb_array_elements_text(${apiKeys.workspaces}) WITH ORDINALITY AS e(v, n))`,
      })
      .where(and(eq(apiKeys.tenant, tenant), sql`jsonb_typeof(${apiKeys.workspaces}) = 'array'`, sql`${apiKeys.workspaces} ? ${from}::text`))
      .returning({ id: apiKeys.id });
    const a2a = await d
      .update(apiKeys)
      .set(to === null ? { revokedAt: sql`coalesce(${apiKeys.revokedAt}, now())` } : { a2a: sql`jsonb_set(${apiKeys.a2a}, '{workspace}', to_jsonb(${to}::text))` })
      .where(and(eq(apiKeys.tenant, tenant), sql`${apiKeys.a2a}->>'workspace' = ${from}::text`, ...(to === null ? [isNull(apiKeys.revokedAt)] : [])))
      .returning({ id: apiKeys.id });
    const ids = [...new Set([...named, ...a2a].map((x) => x.id))];
    await announceKeys(d, ids);
    return ids;
  });
}

/** A member's address changed: the keys they minted in this account keep
 *  naming them (FOL-97), so removing them later still finds those keys. */
export async function renameKeyOwnerDb(tenant: string, from: string, to: string, on?: Db): Promise<number> {
  return inTx(on, async (d) => {
    const got = await d
      .update(apiKeys)
      .set({ createdBy: to })
      // A service key keeps its issuer's address as it was when issued: it is the project's, not theirs, and a
      // later holder of that address is not its issuer (Codex r5).
      .where(and(eq(apiKeys.tenant, tenant), sql`lower(${apiKeys.createdBy}) = ${from.toLowerCase()}`, sql`(${apiKeys.a2a}->>'serviceAccount') IS NULL`))
      .returning({ id: apiKeys.id });
    await announceKeys(d, got.map((x) => x.id));
    return got.length;
  });
}

/** Record that a rotation replaced this key with `by`. One statement that
 *  only matches a live key not already replaced, so of two rotations of the
 *  same key at once exactly one wins; false for the other, and for a key
 *  that is not this account's. */
export async function markApiKeyReplacedDb(tenant: string, id: string, by: string, on?: Db): Promise<boolean> {
  return inTx(on, async (d) => {
    const got = await d
      .update(apiKeys)
      .set({ replacedBy: by })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.tenant, tenant), isNull(apiKeys.replacedBy), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    await announceKeys(d, got.map((x) => x.id));
    return got.length === 1;
  });
}

/** Live keys, of every account, that expire before `before` and whose owner
 *  has not been told yet. A `foldrun login` key is not one: the CLI renews it
 *  before it ends (FOL-71), so "rotate it" would ask for what happens anyway. */
export async function expiringApiKeysDb(before: Date, on?: Db): Promise<ApiKeyRow[]> {
  const rows = await (on ?? ormRequired())
    .select()
    .from(apiKeys)
    .where(and(isNull(apiKeys.revokedAt), isNull(apiKeys.expiryWarnedAt), isNotNull(apiKeys.expiresAt), lte(apiKeys.expiresAt, before), or(isNull(apiKeys.origin), ne(apiKeys.origin, "cli-login"))));
  return rows.map(toRow);
}

export async function markExpiryWarnedDb(id: string, at: Date, on?: Db): Promise<void> {
  await (on ?? ormRequired()).update(apiKeys).set({ expiryWarnedAt: at }).where(eq(apiKeys.id, id));
}

export async function hasActiveKeysDb(tenant: string, on?: Db): Promise<boolean> {
  const [r] = await (on ?? ormRequired())
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(and(eq(apiKeys.tenant, tenant), isNull(apiKeys.revokedAt)))
    .limit(1);
  return Boolean(r);
}

/**
 * keys.json's records into rows, once. A row already there (by id or hash)
 * is left alone: the table is authoritative from the moment it has a key,
 * so a re-import can never un-revoke one. Returns how many were added.
 */
export async function importApiKeysDb(records: ApiKeyRow[], on?: Db): Promise<number> {
  if (!records.length) return 0;
  const got = await (on ?? ormRequired())
    .insert(apiKeys)
    .values(records.map(toValues))
    .onConflictDoNothing()
    .returning({ id: apiKeys.id });
  return got.length;
}
