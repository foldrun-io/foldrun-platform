// FOL-595: who pays for a call made with an API key — the member behind it.
//
// Only a person's own `foldrun login` key names one: its maker's user id
// (users.id, stable; an email changes), while that person is still a member
// of the key's account and the key is not older than their stay there (an
// address reused by a new login does not inherit a key made for the old one
// — the same rule as the web's cliLoginPerson, server/api.ts). Any other key
// (made by hand, CI, a gateway key, an A2A key) is nobody's: null,
// "unattributed".
//
// Recorded only: the answer is written on the call's model_usage row and
// changes nothing about what is admitted or refused, so a lookup that fails
// answers null rather than refusing the call.

import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { expandPeople, type PersonLike, type Stored } from "./people.ts";

export interface PayerKey {
  id: string;
  tenant: string;
  createdAt: string;
  createdBy?: string;
  origin?: "cli-login" | "cli-minted";
}

/** As long as a key's own record is cached (key-cache.ts): a member removed
 *  has their keys revoked at once, which that cache drops by NOTIFY. */
const TTL_MS = 10_000;
/** A lookup that failed answers null for this long, so an outage of the
 *  people store does not put a read on every call. */
const FAILED_TTL_MS = 5_000;
const cache = new Map<string, { at: number; ttl: number; payer: string | null }>();
/** Lookups in flight, per key: calls that miss together share one read. */
const inFlight = new Map<string, Promise<string | null>>();
let lookup: (tenant: string, email: string, notAfter?: string) => Promise<string | null> = (t, e, n) => memberIdOf(t, e, n);

/** The clock the cache reads: at the hit check, and again when a lookup
 *  settles (a slow read must not shorten its own TTL). Tests move it. */
let clock: () => number = () => Date.now();

/** For tests: replace the clock (null: the real one). */
export function setPayerClockForTests(fn: (() => number) | null): void {
  clock = fn ?? (() => Date.now());
}

/** For tests: forget every cached answer. */
export function resetPayerCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

/** For tests: replace the member lookup (null: the real one). */
export function setPayerLookupForTests(fn: typeof lookup | null): void {
  lookup = fn ?? ((t, e, n) => memberIdOf(t, e, n));
}

/** The longest a call waits for its payer: past it the call goes on with
 *  none (unattributed), and the lookup still fills the cache behind it. */
const WAIT_MS = 300;

/** The member who pays for this key's calls (a user id), or null. Never
 *  throws, and never holds a call more than `waitMs`: it is recorded only.
 *  Both TTLs count from when the lookup settles, read off the clock then —
 *  never from the request's own earlier timestamp.
 *  Accepted (FOL-595 round 3): without a database the lookup reads users.json
 *  synchronously, which the wait bound cannot cut short (record only, small
 *  installs). */
export async function payerOfKey(key: PayerKey, opts: { waitMs?: number } = {}): Promise<string | null> {
  if (key.origin !== "cli-login" || !key.createdBy) return null;
  const hit = cache.get(key.id);
  if (hit && clock() - hit.at < hit.ttl) return hit.payer;
  let read = inFlight.get(key.id);
  if (!read) {
    const settledAt = () => clock();
    const mine = (async () => {
      // A turn first, so the entry below is in place before `finally` clears it.
      await Promise.resolve();
      try {
        const payer = await lookup(key.tenant, key.createdBy!, key.createdAt);
        cache.set(key.id, { at: settledAt(), ttl: TTL_MS, payer });
        return payer;
      } catch {
        cache.set(key.id, { at: settledAt(), ttl: FAILED_TTL_MS, payer: null });
        return null;
      } finally {
        inFlight.delete(key.id);
        if (cache.size > 10_000) cache.delete(cache.keys().next().value as string);
      }
    })();
    inFlight.set(key.id, mine);
    read = mine;
  }
  const waitMs = opts.waitMs ?? WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The user id of `email` as a member of `tenant`, when their stay there
 *  began no later than `notAfter` (ISO); else null. */
export async function memberIdOf(tenant: string, email: string, notAfter?: string): Promise<string | null> {
  const address = email.trim().toLowerCase();
  if (!address) return null;
  let found: { id: string; since: string } | null = null;
  if (databaseEnabled()) {
    const res = await ormRequired().execute(sql`
      SELECT u.id, CASE WHEN u.tenant = ${tenant} THEN u.created_at ELSE m.created_at END AS since
      FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.tenant = ${tenant}
      WHERE lower(u.email) = ${address} AND (u.tenant = ${tenant} OR m.user_id IS NOT NULL)
      LIMIT 1`);
    const r = res.rows[0] as { id: string; since: Date | string } | undefined;
    if (r) found = { id: r.id, since: new Date(r.since).toISOString() };
  } else {
    const file = path.join(dataRoot(), "users.json");
    const people = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Stored<PersonLike & { email: string }>[]) : [];
    const u = expandPeople(people).find((p) => p.tenant === tenant && p.email.trim().toLowerCase() === address);
    if (u) found = { id: u.id, since: u.createdAt };
  }
  if (!found) return null;
  if (notAfter && Date.parse(notAfter) < Date.parse(found.since)) return null;
  return found.id;
}
