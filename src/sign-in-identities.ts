// Who a GitHub or GitLab sign-in is (FOL-539, FOL-767; foldrun-infra
// docs/sign-in-and-git-plan.md §2).
//
// A sign-in through a provider is matched first by the provider's own id for
// the person, so an address changed at the provider later still finds them.
// The link is written only after the person proved their address here: a
// sign-up through the provider (the address is new), or one emailed code in
// the same browser for an address that already had a login (cloudhost D99:
// a matching address alone never signs in, so nobody takes over a login by
// adding its address at a provider). Nothing of the provider's token is kept.
//
// Rows live in Postgres (sign_in_identities) or, without a database, in one
// file beside the people's, written whole.

import fs from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { signInIdentities } from "./schema.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";

export interface SignInIdentity {
  /** "github", or "gitlab:<host>". */
  provider: string;
  subject: string;
  userId: string;
  login: string | null;
  linkedAt: string;
}

const PROVIDER = /^(github|gitlab:[a-z0-9.-]{1,253}(:\d{1,5})?)$/;
const SUBJECT = /^[A-Za-z0-9_-]{1,100}$/;

function check(provider: string, subject: string): void {
  if (!PROVIDER.test(provider)) throw new Error(`not a sign-in provider: ${provider}`);
  if (!SUBJECT.test(subject)) throw new Error("not a provider's id for a person");
}

const file = () => path.join(dataRoot(), ".sign-in-identities.json");
const keyOf = (provider: string, subject: string) => `${provider} ${subject}`;

function readFile(): Record<string, SignInIdentity> {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const all = JSON.parse(raw) as unknown;
  if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error(`${file()} is not a map of sign-in identities`);
  return all as Record<string, SignInIdentity>;
}

/** The person a provider's id is linked to, or null. */
export async function findSignInIdentity(provider: string, subject: string): Promise<SignInIdentity | null> {
  check(provider, subject);
  if (!databaseEnabled()) {
    const all = readFile();
    const k = keyOf(provider, subject);
    return Object.hasOwn(all, k) ? all[k] : null;
  }
  const [row] = await ormRequired().select().from(signInIdentities).where(and(eq(signInIdentities.provider, provider), eq(signInIdentities.subject, subject))).limit(1);
  return row ? { provider: row.provider, subject: row.subject, userId: row.userId, login: row.login ?? null, linkedAt: row.linkedAt.toISOString() } : null;
}

/**
 * Link a provider's id to a person. The caller has proved both: the provider
 * vouched for the id, and the person proved their address here. A provider
 * id already linked to someone else is refused (409), never moved: moving it
 * would let whoever holds the provider account take the other login.
 */
export async function linkSignInIdentity(provider: string, subject: string, userId: string, login: string | null): Promise<SignInIdentity> {
  check(provider, subject);
  const name = login && /^[\w.@-]{1,255}$/.test(login) ? login : null;
  const taken = () => Object.assign(new Error("that external sign-in identity is already linked to another login here"), { status: 409 });
  if (!databaseEnabled()) {
    const all = readFile();
    const k = keyOf(provider, subject);
    const had = Object.hasOwn(all, k) ? all[k] : null;
    if (had && had.userId !== userId) throw taken();
    const row: SignInIdentity = { provider, subject, userId, login: name, linkedAt: had?.linkedAt ?? new Date().toISOString() };
    all[k] = row;
    writeFileWhole(file(), JSON.stringify(all));
    return row;
  }
  const db = ormRequired();
  await db.insert(signInIdentities).values({ provider, subject, userId, login: name }).onConflictDoNothing();
  const now = await findSignInIdentity(provider, subject);
  if (!now || now.userId !== userId) throw taken();
  if (now.login !== name) await db.update(signInIdentities).set({ login: name }).where(and(eq(signInIdentities.provider, provider), eq(signInIdentities.subject, subject)));
  return { ...now, login: name };
}

/** Forget a link (its person is gone, or they unlinked it). */
export async function unlinkSignInIdentity(provider: string, subject: string): Promise<void> {
  check(provider, subject);
  if (!databaseEnabled()) {
    const all = readFile();
    const k = keyOf(provider, subject);
    if (!Object.hasOwn(all, k)) return;
    delete all[k];
    writeFileWhole(file(), JSON.stringify(all));
    return;
  }
  await ormRequired().delete(signInIdentities).where(and(eq(signInIdentities.provider, provider), eq(signInIdentities.subject, subject)));
}

/**
 * A person removes one of their own links (Profile → Security, FOL-767).
 * Only a row that is theirs goes. With `keepOne`, the last link a person has
 * is kept (409): for an install that cannot mail a sign-in code, where the
 * provider may be their only way in. The count and the delete hold one lock
 * per person (an advisory lock with a database, the data lock without), so
 * two removals at once cannot both see "one more left". Answers whether a
 * row went.
 */
export async function unlinkOwnSignInIdentity(userId: string, provider: string, subject: string, o: { keepOne: boolean }): Promise<boolean> {
  check(provider, subject);
  const last = () => Object.assign(new Error("that is your only way to sign in here: this install cannot mail you a sign-in code"), { status: 409 });
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const k = keyOf(provider, subject);
      if (!Object.hasOwn(all, k) || all[k].userId !== userId) return false;
      if (o.keepOne && Object.values(all).filter((r) => r.userId === userId).length <= 1) throw last();
      delete all[k];
      writeFileWhole(file(), JSON.stringify(all));
      return true;
    });
  }
  return ormRequired().transaction(async (t) => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`sign-in-identities:${userId}`}))`);
    if (o.keepOne) {
      const [{ n }] = await t.select({ n: sql<number>`count(*)::int` }).from(signInIdentities).where(eq(signInIdentities.userId, userId));
      const mine = await t.select({ p: signInIdentities.provider }).from(signInIdentities).where(and(eq(signInIdentities.provider, provider), eq(signInIdentities.subject, subject), eq(signInIdentities.userId, userId)));
      if (mine.length && n <= 1) throw last();
    }
    const gone = await t
      .delete(signInIdentities)
      .where(and(eq(signInIdentities.provider, provider), eq(signInIdentities.subject, subject), eq(signInIdentities.userId, userId)))
      .returning({ p: signInIdentities.provider });
    return gone.length > 0;
  });
}

/** Forget every link a person has (account recovery: a password reset ends
 *  them as it ends sessions, so a link someone else made cannot outlive it).
 *  Answers how many went. */
export async function unlinkAllSignInIdentities(userId: string): Promise<number> {
  if (!databaseEnabled()) {
    const all = readFile();
    const gone = Object.keys(all).filter((k) => all[k].userId === userId);
    if (!gone.length) return 0;
    for (const k of gone) delete all[k];
    writeFileWhole(file(), JSON.stringify(all));
    return gone.length;
  }
  const rows = await ormRequired().delete(signInIdentities).where(eq(signInIdentities.userId, userId)).returning({ provider: signInIdentities.provider });
  return rows.length;
}

/** A person's linked sign-ins. */
export async function signInIdentitiesOf(userId: string): Promise<SignInIdentity[]> {
  if (!databaseEnabled()) return Object.values(readFile()).filter((r) => r.userId === userId);
  const rows = await ormRequired().select().from(signInIdentities).where(eq(signInIdentities.userId, userId));
  return rows.map((row) => ({ provider: row.provider, subject: row.subject, userId: row.userId, login: row.login ?? null, linkedAt: row.linkedAt.toISOString() }));
}

/** Without a database the links are a file; a move to Postgres takes them
 *  along inside the people's own import (users-db.ts), as the team brands. */
export async function importSignInIdentitiesFile(db: Pick<ReturnType<typeof ormRequired>, "insert">): Promise<number> {
  const rows = Object.values(readFile()).filter((r) => PROVIDER.test(r.provider) && SUBJECT.test(r.subject) && typeof r.userId === "string");
  if (rows.length) {
    await db
      .insert(signInIdentities)
      .values(rows.map((r) => ({ provider: r.provider, subject: r.subject, userId: r.userId, login: r.login ?? null, linkedAt: new Date(r.linkedAt) })))
      .onConflictDoNothing();
  }
  return rows.length;
}
