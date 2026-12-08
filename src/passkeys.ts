// A person's passkeys and the WebAuthn challenges that make and use them
// (FOL-766; foldrun-infra docs/sign-in-and-git-plan.md §3). The checks of a
// browser's answer (signature, origin, relying party, user verification)
// are the dashboard's (foldrun-web server/passkeys.ts, @simplewebauthn);
// this file keeps what those checks read and write:
//
// - credentials: one row per passkey, its public key, its signature counter
//   (which only moves forward, even with two uses at once), the relying
//   party (dashboard host) it was made for, a name, when it was last used;
// - challenges: used once (taken and deleted in one step), five minutes,
//   bound to the session that asked (registration) or to a cookie of the
//   browser that asked (sign-in), and to the relying party.
//
// Rows live in Postgres (passkeys, passkey_challenges) or, without a
// database, in one file beside the people's, written whole under the data
// lock (a single-box install has one web process, but the operator's own
// commands write the people's files too).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, eq, lt, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { passkeyChallenges, passkeys } from "./schema.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";

export interface Passkey {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  rpId: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type ChallengePurpose = "register" | "signin";

export interface PasskeyChallenge {
  id: string;
  challenge: string;
  purpose: ChallengePurpose;
  userId: string | null;
  binding: string;
  rpId: string;
  expiresAt: string;
}

/** How long a challenge lives. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** How many passkeys one person may keep. */
export const MAX_PASSKEYS = 20;

const B64URL = /^[A-Za-z0-9_-]{1,1400}$/;
const ID = /^pk_[A-Za-z0-9_-]{16,64}$/;
const CHALLENGE_ID = /^pkc_[A-Za-z0-9_-]{16,64}$/;
const TRANSPORTS = new Set(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);

/** A passkey's name as a person may set it: one line, trimmed, at most 64 characters. */
export function passkeyName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!t || [...t].length > 64) return null;
  return t;
}

export const isPasskeyId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
export const isChallengeId = (v: unknown): v is string => typeof v === "string" && CHALLENGE_ID.test(v);

const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(18).toString("base64url")}`;

// ---------- without a database: one file ----------

interface FileShape {
  passkeys: Record<string, Passkey>;
  challenges: Record<string, PasskeyChallenge>;
}

const file = () => path.join(dataRoot(), ".passkeys.json");

function readFile(): FileShape {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { passkeys: {}, challenges: {} };
    throw err;
  }
  const all = JSON.parse(raw) as Partial<FileShape> | null;
  if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error(`${file()} is not a passkeys file`);
  // Null-prototype maps: an id is never an object key on a plain object (lesson FOL-729).
  return { passkeys: Object.assign(Object.create(null), all.passkeys ?? {}), challenges: Object.assign(Object.create(null), all.challenges ?? {}) };
}

function writeFile(all: FileShape): void {
  writeFileWhole(file(), JSON.stringify(all));
}

const rowOf = (r: typeof passkeys.$inferSelect): Passkey => ({
  id: r.id,
  userId: r.userId,
  credentialId: r.credentialId,
  publicKey: r.publicKey,
  counter: Number(r.counter),
  transports: Array.isArray(r.transports) ? r.transports : [],
  rpId: r.rpId,
  name: r.name,
  createdAt: r.createdAt.toISOString(),
  lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
});

// ---------- challenges ----------

/** Keep a challenge for one use. `binding` is what the use must present
 *  again: the session id (registration) or a hash of the browser's cookie
 *  (sign-in). */
export async function issuePasskeyChallenge(c: { challenge: string; purpose: ChallengePurpose; userId?: string | null; binding: string; rpId: string }, now = Date.now()): Promise<PasskeyChallenge> {
  if (!B64URL.test(c.challenge)) throw new Error("not a challenge");
  if (!c.binding) throw new Error("a challenge must be bound");
  const row: PasskeyChallenge = { id: newId("pkc"), challenge: c.challenge, purpose: c.purpose, userId: c.userId ?? null, binding: c.binding, rpId: c.rpId, expiresAt: new Date(now + CHALLENGE_TTL_MS).toISOString() };
  if (!databaseEnabled()) {
    await withDataLock(() => {
      const all = readFile();
      for (const [k, v] of Object.entries(all.challenges)) if (Date.parse(v.expiresAt) <= now) delete all.challenges[k];
      all.challenges[row.id] = row;
      writeFile(all);
    });
    return row;
  }
  const db = ormRequired();
  // Old ones go as new ones come: the table never grows past five minutes of asks.
  await db.delete(passkeyChallenges).where(lt(passkeyChallenges.expiresAt, new Date(now)));
  await db.insert(passkeyChallenges).values({ ...row, expiresAt: new Date(row.expiresAt) });
  return row;
}

/** Take a challenge: it is deleted whatever happens next, so it is used at
 *  most once. Null when it is unknown, used, for another purpose, or past
 *  its five minutes. */
export async function takePasskeyChallenge(id: unknown, purpose: ChallengePurpose, now = Date.now()): Promise<PasskeyChallenge | null> {
  if (!isChallengeId(id)) return null;
  let row: PasskeyChallenge | null = null;
  if (!databaseEnabled()) {
    row = await withDataLock(() => {
      const all = readFile();
      if (!Object.hasOwn(all.challenges, id)) return null;
      const got = all.challenges[id];
      delete all.challenges[id];
      writeFile(all);
      return got;
    });
  } else {
    const [r] = await ormRequired().delete(passkeyChallenges).where(eq(passkeyChallenges.id, id)).returning();
    row = r ? { id: r.id, challenge: r.challenge, purpose: r.purpose as ChallengePurpose, userId: r.userId ?? null, binding: r.binding, rpId: r.rpId, expiresAt: r.expiresAt.toISOString() } : null;
  }
  if (!row || row.purpose !== purpose || Date.parse(row.expiresAt) <= now) return null;
  return row;
}

// ---------- credentials ----------

/** A person's passkeys, oldest first. */
export async function passkeysOf(userId: string): Promise<Passkey[]> {
  if (!databaseEnabled()) return Object.values(readFile().passkeys).filter((p) => p.userId === userId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const rows = await ormRequired().select().from(passkeys).where(eq(passkeys.userId, userId)).orderBy(passkeys.createdAt);
  return rows.map(rowOf);
}

/** The passkey an authenticator answered with, or null. */
export async function findPasskeyByCredential(credentialId: unknown): Promise<Passkey | null> {
  if (typeof credentialId !== "string" || !B64URL.test(credentialId)) return null;
  if (!databaseEnabled()) return Object.values(readFile().passkeys).find((p) => p.credentialId === credentialId) ?? null;
  const [r] = await ormRequired().select().from(passkeys).where(eq(passkeys.credentialId, credentialId)).limit(1);
  return r ? rowOf(r) : null;
}

/** Keep a newly made passkey. 409 when the authenticator already answers
 *  for a passkey here (anyone's), 409 past MAX_PASSKEYS. */
export async function addPasskey(p: { userId: string; credentialId: string; publicKey: string; counter: number; transports: string[]; rpId: string; name: string }): Promise<Passkey> {
  if (!B64URL.test(p.credentialId) || !/^[A-Za-z0-9_-]{1,4000}$/.test(p.publicKey)) throw Object.assign(new Error("not a passkey"), { status: 400 });
  const name = passkeyName(p.name);
  if (!name) throw Object.assign(new Error("a passkey's name is one line of at most 64 characters"), { status: 400 });
  const row: Passkey = {
    id: newId("pk"),
    userId: p.userId,
    credentialId: p.credentialId,
    publicKey: p.publicKey,
    counter: Math.max(0, Math.floor(p.counter) || 0),
    transports: p.transports.filter((t) => TRANSPORTS.has(t)).slice(0, 8),
    rpId: p.rpId,
    name,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  const already = () => Object.assign(new Error("this passkey is already registered"), { status: 409 });
  const full = () => Object.assign(new Error(`a person may keep at most ${MAX_PASSKEYS} passkeys`), { status: 409 });
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const list = Object.values(all.passkeys);
      if (list.some((x) => x.credentialId === row.credentialId)) throw already();
      if (list.filter((x) => x.userId === row.userId).length >= MAX_PASSKEYS) throw full();
      all.passkeys[row.id] = row;
      writeFile(all);
      return row;
    });
  }
  return ormRequired().transaction(async (tx) => {
    // One count-then-insert per person at a time (a row lock does not serialise inserts).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"passkeys:" + row.userId}))`);
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(passkeys).where(eq(passkeys.userId, row.userId));
    if (n >= MAX_PASSKEYS) throw full();
    const got = await tx
      .insert(passkeys)
      .values({ ...row, createdAt: new Date(row.createdAt), lastUsedAt: null })
      .onConflictDoNothing()
      .returning({ id: passkeys.id });
    if (!got.length) throw already();
    return row;
  });
}

/**
 * Record a use: the counter moves to `next` only from the value read
 * (`seen`), and only forward. An authenticator that keeps no counter
 * answers 0 every time (allowed while the stored one is 0 too). Answers
 * false when the counter went back or another use moved it first: the
 * caller refuses the sign-in (a cloned authenticator, or a replay).
 */
export async function usePasskey(id: string, seen: number, next: number, at = new Date()): Promise<boolean> {
  const moves = next > seen || (next === 0 && seen === 0);
  if (!moves) return false;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const p = Object.hasOwn(all.passkeys, id) ? all.passkeys[id] : null;
      if (!p || p.counter !== seen) return false;
      p.counter = next;
      p.lastUsedAt = at.toISOString();
      writeFile(all);
      return true;
    });
  }
  const rows = await ormRequired()
    .update(passkeys)
    .set({ counter: next, lastUsedAt: at })
    .where(and(eq(passkeys.id, id), eq(passkeys.counter, seen)))
    .returning({ id: passkeys.id });
  return rows.length === 1;
}

/** Remove one of a person's passkeys. Answers whether one went. */
export async function removePasskey(userId: string, id: string): Promise<Passkey | null> {
  if (!isPasskeyId(id)) return null;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const p = Object.hasOwn(all.passkeys, id) ? all.passkeys[id] : null;
      if (!p || p.userId !== userId) return null;
      delete all.passkeys[id];
      writeFile(all);
      return p;
    });
  }
  const [r] = await ormRequired().delete(passkeys).where(and(eq(passkeys.id, id), eq(passkeys.userId, userId))).returning();
  return r ? rowOf(r) : null;
}

/** Remove every passkey a person has (their login is gone, or account recovery ended them). */
export async function removeAllPasskeys(userId: string): Promise<number> {
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const gone = Object.keys(all.passkeys).filter((k) => all.passkeys[k].userId === userId);
      if (!gone.length) return 0;
      for (const k of gone) delete all.passkeys[k];
      writeFile(all);
      return gone.length;
    });
  }
  const rows = await ormRequired().delete(passkeys).where(eq(passkeys.userId, userId)).returning({ id: passkeys.id });
  return rows.length;
}
