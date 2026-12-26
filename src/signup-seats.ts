// Sign-up seats and the waiting list (FOL-534; owner, 8 Dec 2026: "we open
// signup but we can define for how many more people, and once its closed
// and filled up we 1) can increase capacity 2) if its closed they go to
// waiting list"). foldrun-infra docs/signup-seats-waitlist-plan.md; the same
// design as cloudhost's D589.
//
// Seats, per brand: how many more new teams the free or paid door admits.
// No record is no limit, which is every install until an operator sets one.
// A sign-up takes a seat inside the users write that makes the team (the
// users transaction, `db`, or the people-files lock without a database), so
// two sign-ups cannot both take the last one; at 0 the stranger's doors are
// shut, decided before anything about the address (core signup.ts order).
// An invite, a sign-up link, the operator and the install's first account
// take none.
//
// The waiting list, per brand: one entry per address, oldest first. Raising
// the seats offers them to the list first: each entry offered becomes
// `invited` and the caller mails it a sign-up link, good for INVITE_HOLD_MS;
// an offer left unused that long is `expired` at the next raise, and its
// seat goes to the next in line. Nothing here runs on a timer.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired, tx } from "./db.ts";
import { setting } from "./settings.ts";
import { signupRefill, signupSeats, signupWaitlist } from "./schema.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";
import { isBrand, type Brand } from "./team-brand.ts";

/** How long an offer to the waiting list holds its seat: the sign-up link's
 *  own life (foldrun-web SIGNUP_LINK_TTL_MS, a test holds them equal). */
export const INVITE_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/** The most seats one change may set or add. */
export const MAX_SEATS = 1_000_000;

export type WaitlistStatus = "waiting" | "invited" | "joined" | "expired" | "removed";

export interface WaitlistEntry {
  id: string;
  brand: Brand;
  email: string;
  createdAt: string;
  status: WaitlistStatus;
  invitedAt: string | null;
  joinedAt: string | null;
  /** The language its mail is written in: the sign-up page's when it joined. */
  locale: WaitlistLocale;
  /** Where the person joined from (owner, 26 Dec 2026): the full client IP and
   *  the two-letter country, read from the edge. NULL when it was not known. */
  ip: string | null;
  country: string | null;
}

/** Where a sign-up, login or waiting-list join came from: the client's IP and
 *  two-letter country, as the edge gave them. Either may be null. */
export interface Origin {
  ip?: string | null;
  country?: string | null;
}

export type WaitlistLocale = "en" | "fa";
const localeOf = (x: unknown): WaitlistLocale => (x === "fa" ? "fa" : "en");

type Db = Pick<ReturnType<typeof ormRequired>, "select" | "insert" | "update" | "delete" | "execute">;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The address as the list keys it, or null when it is not one. */
export function waitlistEmail(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 320) return null;
  const e = raw.trim().toLowerCase();
  return EMAIL.test(e) && !e.startsWith("key:") ? e : null;
}

function assertBrand(brand: unknown): asserts brand is Brand {
  if (!isBrand(brand)) throw new Error(`not a brand: ${String(brand)}`);
}

function assertCount(n: unknown, what: string): asserts n is number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_SEATS) throw Object.assign(new Error(`${what}: a whole number from 0 to ${MAX_SEATS}`), { status: 400 });
}

// ── Without a database: one file, written under the people-files lock ────

interface SeatsFile {
  seats: Record<string, number>;
  waitlist: WaitlistEntry[];
  /** The last month each brand's monthly refill ran (refillSeats): in this file, so the mark and its seats are one write. */
  refills: Record<string, string>;
}

const file = () => path.join(dataRoot(), ".signup-seats.json");

function readFile(): SeatsFile {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { seats: {}, waitlist: [], refills: {} };
    throw err;
  }
  // A file that cannot be read is an error, never "no limit": that would
  // open a full sign-up to everyone.
  const all = JSON.parse(raw) as Partial<SeatsFile>;
  if (!all || typeof all !== "object" || typeof all.seats !== "object" || !Array.isArray(all.waitlist)) throw new Error(`${file()} is not the sign-up seats file`);
  const refills = all.refills && typeof all.refills === "object" && !Array.isArray(all.refills) ? all.refills : {};
  // Normalise every reader's entry so an upgraded file-backed install reads
  // like a migrated Postgres one: older rows have no ip/country (Codex, 26 Dec
  // 2026), so default both to null to honour the `string | null` contract.
  return { seats: all.seats ?? {}, waitlist: all.waitlist.map((e) => ({ ...e, locale: localeOf(e.locale), ip: e.ip ?? null, country: e.country ?? null })), refills };
}

const writeFile = (all: SeatsFile) => writeFileWhole(file(), JSON.stringify(all));

/** The months FOL-770's first release marked in a file of its own (.signup-refill.json). Read as a floor, so an
 *  install that refilled this month before the mark moved into the seats file does not refill it again (Codex r1);
 *  and still written after the seats file, so a process of an earlier release, which rewrites the seats file
 *  without the marks, cannot undo one (Codex r3). */
const legacyFile = () => path.join(dataRoot(), ".signup-refill.json");
function legacyRefills(): Record<string, unknown> {
  try {
    const all = JSON.parse(fs.readFileSync(legacyFile(), "utf8")) as unknown;
    return all && typeof all === "object" && !Array.isArray(all) ? (all as Record<string, unknown>) : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}
const legacyRefill = (brand: Brand): string | null => {
  const m = legacyRefills()[brand];
  return typeof m === "string" ? m : null;
};

const own = (o: Record<string, number>, k: string): number | null => (Object.hasOwn(o, k) && typeof o[k] === "number" ? o[k] : null);

// ── Seats ─────────────────────────────────────────────────────────────────

/** Seats left for the brand, or null: no limit. `db`: read inside the
 *  caller's transaction (the users write). */
export async function seatsLeft(brand: Brand, db?: Db): Promise<number | null> {
  assertBrand(brand);
  if (!databaseEnabled()) return own(readFile().seats, brand);
  const [row] = await (db ?? ormRequired()).select({ n: signupSeats.seatsLeft }).from(signupSeats).where(eq(signupSeats.brand, brand)).limit(1);
  return row ? row.n : null;
}

/**
 * Take one seat for a new team, inside the users write that makes it. True
 * when taken or when there is no limit; false when none is left (the caller
 * refuses with the closed sentence). One conditional statement, so it can
 * never go below 0 whatever else runs.
 */
export async function takeSeat(brand: Brand, db?: Db): Promise<boolean> {
  assertBrand(brand);
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const n = own(all.seats, brand);
      if (n === null) return true;
      if (n <= 0) return false;
      all.seats[brand] = n - 1;
      writeFile(all);
      return true;
    });
  }
  const d = db ?? ormRequired();
  const taken = await d
    .update(signupSeats)
    .set({ seatsLeft: sql`${signupSeats.seatsLeft} - 1`, updatedAt: new Date() })
    .where(and(eq(signupSeats.brand, brand), sql`${signupSeats.seatsLeft} > 0`))
    .returning({ n: signupSeats.seatsLeft });
  if (taken.length) return true;
  const [row] = await d.select({ n: signupSeats.seatsLeft }).from(signupSeats).where(eq(signupSeats.brand, brand)).limit(1);
  return !row;
}

/**
 * Hold the brand's seats lock for the rest of the caller's transaction: every
 * admission and every raise takes it first, so they never wait on each
 * other's rows in opposite orders (Codex, FOL-534). File mode: the caller
 * already holds the data lock; nothing to do.
 */
export async function lockSeats(brand: Brand, db?: Db): Promise<void> {
  assertBrand(brand);
  if (!databaseEnabled() || !db) return;
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${"signup-seats:" + brand}))`);
}

/** One offer: its entry, and when it was made (ms) — an entry offered again later is a new offer, and a link
 *  from the first does not redeem it (Codex r3). */
export interface OfferRef {
  id: string;
  at: number;
}
const offerMatch = (o: OfferRef) => [eq(signupWaitlist.id, o.id), sql`floor(extract(epoch from ${signupWaitlist.invitedAt}) * 1000)::bigint = ${o.at}`];

/** Both brands' seats locks, always in the same order: for a write that marks an address on every list. */
export async function lockAllSeats(db?: Db): Promise<void> {
  for (const b of ["foldrun", "cloudagent"] as const) await lockSeats(b, db);
}

/**
 * Does the address hold a live offer on the brand: an entry `invited` less
 * than INVITE_HOLD_MS ago (an older one has lost its seat, whether or not a
 * raise has marked it `expired` yet). `id`: that exact entry (a link names it). An offer is its own seat: a sign-up by
 * any door with one takes no public seat, and a waiting-list sign-up link
 * opens an account only while its offer is live, on the brand that made it.
 */
export async function liveOffer(brand: Brand, rawEmail: string, db?: Db, now = new Date(), offer?: OfferRef): Promise<boolean> {
  const id = offer?.id;
  if (!isBrand(brand)) return false;
  const email = waitlistEmail(rawEmail);
  if (!email) return false;
  const cutoff = new Date(now.getTime() - INVITE_HOLD_MS);
  if (!databaseEnabled()) {
    if (!fs.existsSync(file())) return false;
    return readFile().waitlist.some(
      (e) => e.brand === brand && e.email === email && (id === undefined || (e.id === id && !!e.invitedAt && Date.parse(e.invitedAt) === offer!.at)) && e.status === "invited" && !!e.invitedAt && new Date(e.invitedAt) > cutoff,
    );
  }
  const [row] = await (db ?? ormRequired())
    .select({ id: signupWaitlist.id })
    .from(signupWaitlist)
    .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.email, email), ...(offer ? offerMatch(offer) : []), eq(signupWaitlist.status, "invited"), sql`${signupWaitlist.invitedAt} > ${cutoff}`))
    .limit(1);
  return !!row;
}

/**
 * Use up one offer in the caller's transaction (Postgres): `joined` in one
 * conditional statement, only while it is that same offer (entry and the
 * moment it was made), still `invited` and within its hold. False: removed,
 * passed on, past its hold, or made again since; the caller refuses the
 * account. A removal racing it updates the same row, so one of them wins.
 * `offer` null: whatever live offer the address holds (a sign-up by the
 * form; if none is taken, the caller charges a public seat).
 */
export async function redeemOffer(brand: Brand, rawEmail: string, offer: OfferRef | null, db: Db, now = new Date()): Promise<boolean> {
  const email = waitlistEmail(rawEmail);
  if (!isBrand(brand) || !email) return false;
  const cutoff = new Date(now.getTime() - INVITE_HOLD_MS);
  const done = await db
    .update(signupWaitlist)
    .set({ status: "joined", joinedAt: now })
    .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.email, email), ...(offer ? offerMatch(offer) : []), eq(signupWaitlist.status, "invited"), sql`${signupWaitlist.invitedAt} > ${cutoff}`))
    .returning({ id: signupWaitlist.id });
  return done.length === 1;
}

/** Set the seats left (a number), or lift the limit (null). An operator's
 *  act: the caller audits it. */
export async function setSeats(brand: Brand, n: number | null, by: string): Promise<void> {
  assertBrand(brand);
  if (n !== null) assertCount(n, "seats");
  if (!databaseEnabled()) {
    await withDataLock(() => {
      const all = readFile();
      if (n === null) delete all.seats[brand];
      else all.seats[brand] = n;
      writeFile(all);
    });
    return;
  }
  // Under the seats lock, as every raise: a refill that read the count waits for this set, or this waits for it (Codex, FOL-770).
  await tx(async (d) => {
    await lockSeats(brand, d);
    if (n === null) {
      await d.delete(signupSeats).where(eq(signupSeats.brand, brand));
      return;
    }
    await d
      .insert(signupSeats)
      .values({ brand, seatsLeft: n, updatedBy: by })
      .onConflictDoUpdate({ target: signupSeats.brand, set: { seatsLeft: n, updatedAt: new Date(), updatedBy: by } });
  });
}

/** A raise asked only under a limit (`requireLimit`) met a brand with none: nothing was changed. */
export class NoSeatLimitError extends Error {
  constructor(brand: Brand) {
    super(`${brand}'s sign-up has no limit`);
    this.name = "NoSeatLimitError";
  }
}

export interface RaiseResult {
  /** Entries offered a seat now: the caller mails each a sign-up link. */
  invited: WaitlistEntry[];
  /** Offers that ran out unused and were passed on. */
  expired: number;
  /** Seats added to the public count (past the end of the list, or all of
   *  them when the list is skipped). */
  opened: number;
  /** Seats left for the public after the raise. */
  seatsLeft: number;
}

/**
 * More seats. With `waitlistFirst` (the default) they go to the waiting
 * list, oldest first, and so do the seats of offers that ran out unused;
 * what is left past the end of the list opens to anyone. Without it, every
 * new seat opens to anyone and the list keeps its order. `add` may be 0: it
 * only passes on the offers that ran out. Brings a brand with no limit
 * under one (its seats start from what is added), unless `requireLimit`:
 * then a brand with no limit is refused with NoSeatLimitError before
 * anything changes, decided under the same lock as the write, so a limit
 * lifted at the same moment is never put back (console review).
 */
export async function raiseSeats(brand: Brand, add: number, by: string, opts: { waitlistFirst?: boolean; now?: Date; requireLimit?: boolean } = {}): Promise<RaiseResult> {
  assertBrand(brand);
  assertCount(add, "add");
  return (await raise(brand, add, by, opts))!;
}

/**
 * The monthly refill (signup-capacity.ts): once in `month`, raise the seats
 * left up to `capacity`, the waiting list first. The month's mark, the count
 * it is computed from and the raise are one write under the seats lock (one
 * transaction, or one file write under the data lock): a process that dies
 * part way leaves the month to the next request, and a seat count set
 * meanwhile is read, never added on top of (Codex, FOL-770). Null: the month
 * (or a later one) was refilled already; nothing was changed.
 */
export async function refillSeats(brand: Brand, capacity: number, month: string, by: string, now = new Date()): Promise<RaiseResult | null> {
  assertBrand(brand);
  assertCount(capacity, "capacity");
  return raise(brand, { month, capacity }, by, { now });
}

/** raiseSeats, or with `add` a month and capacity, the monthly refill: then null when that month is done. */
async function raise(brand: Brand, add: number | { month: string; capacity: number }, by: string, opts: { waitlistFirst?: boolean; now?: Date; requireLimit?: boolean }): Promise<RaiseResult | null> {
  assertBrand(brand);
  const now = opts.now ?? new Date();
  const waitlistFirst = opts.waitlistFirst !== false;
  const cutoff = new Date(now.getTime() - INVITE_HOLD_MS);
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      if (opts.requireLimit && own(all.seats, brand) === null) throw new NoSeatLimitError(brand);
      let n: number;
      if (typeof add === "number") n = add;
      else {
        const last = [Object.hasOwn(all.refills, brand) ? all.refills[brand] : null, legacyRefill(brand)].filter((m): m is string => typeof m === "string");
        if (last.some((m) => m >= add.month)) return null;
        all.refills[brand] = add.month;
        n = Math.max(0, add.capacity - (own(all.seats, brand) ?? 0));
      }
      const mine = all.waitlist.filter((e) => e.brand === brand);
      let expired = 0;
      for (const e of mine) {
        if (e.status === "invited" && e.invitedAt && new Date(e.invitedAt) <= cutoff) {
          e.status = "expired";
          expired++;
        }
      }
      let toHand = waitlistFirst ? n + expired : 0;
      const invited: WaitlistEntry[] = [];
      for (const e of [...mine].sort(byAge)) {
        if (toHand <= 0) break;
        if (e.status !== "waiting") continue;
        e.status = "invited";
        e.invitedAt = now.toISOString();
        invited.push({ ...e });
        toHand--;
      }
      const opened = waitlistFirst ? toHand : n + expired;
      const left = (own(all.seats, brand) ?? 0) + opened;
      all.seats[brand] = left;
      writeFile(all);
      if (typeof add !== "number") {
        // The copy for an earlier release's writers, after the write that counts: it may not fail the refill made.
        try {
          writeFileWhole(legacyFile(), JSON.stringify({ ...legacyRefills(), [brand]: add.month }));
        } catch {
          /* the seats file holds the mark */
        }
      }
      return { invited, expired, opened, seatsLeft: left };
    });
  }
  return tx(async (t) => {
    // One raise at a time per brand: two at once would offer the same entries.
    await t.execute(sql`select pg_advisory_xact_lock(hashtext(${"signup-seats:" + brand}))`);
    if (opts.requireLimit) {
      // The row locked: lifting the limit (a delete) waits for this raise, or has already happened and is seen.
      const [lim] = await t.select({ n: signupSeats.seatsLeft }).from(signupSeats).where(eq(signupSeats.brand, brand)).for("update");
      if (!lim) throw new NoSeatLimitError(brand);
    }
    let n: number;
    if (typeof add === "number") n = add;
    else {
      // The month's mark in this same transaction: rolled back with the raise, and only ever moved forward.
      const won = await t
        .insert(signupRefill)
        .values({ brand, month: add.month })
        .onConflictDoUpdate({ target: signupRefill.brand, set: { month: add.month, updatedAt: new Date() }, setWhere: lt(signupRefill.month, add.month) })
        .returning({ m: signupRefill.month });
      if (!won.length) return null;
      const [lim] = await t.select({ n: signupSeats.seatsLeft }).from(signupSeats).where(eq(signupSeats.brand, brand)).for("update");
      n = Math.max(0, add.capacity - (lim ? lim.n : 0));
    }
    const gone = await t
      .update(signupWaitlist)
      .set({ status: "expired" })
      .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.status, "invited"), sql`${signupWaitlist.invitedAt} <= ${cutoff}`))
      .returning({ id: signupWaitlist.id });
    const expired = gone.length;
    let toHand = waitlistFirst ? n + expired : 0;
    const invited: WaitlistEntry[] = [];
    if (toHand > 0) {
      const next = await t
        .select()
        .from(signupWaitlist)
        .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.status, "waiting")))
        .orderBy(asc(signupWaitlist.createdAt), asc(signupWaitlist.id))
        .limit(toHand);
      for (const row of next) {
        const [done] = await t
          .update(signupWaitlist)
          .set({ status: "invited", invitedAt: now })
          .where(and(eq(signupWaitlist.id, row.id), eq(signupWaitlist.status, "waiting")))
          .returning();
        if (done) invited.push(entryOf(done));
      }
      toHand -= invited.length;
    }
    const opened = waitlistFirst ? toHand : n + expired;
    const [row] = await t
      .insert(signupSeats)
      .values({ brand, seatsLeft: opened, updatedBy: by })
      .onConflictDoUpdate({ target: signupSeats.brand, set: { seatsLeft: sql`${signupSeats.seatsLeft} + ${opened}`, updatedAt: new Date(), updatedBy: by } })
      .returning({ n: signupSeats.seatsLeft });
    return { invited, expired, opened, seatsLeft: row.n };
  });
}

// ── The waiting list ──────────────────────────────────────────────────────

const byAge = (a: WaitlistEntry, b: WaitlistEntry) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

function entryOf(row: typeof signupWaitlist.$inferSelect): WaitlistEntry {
  return {
    id: row.id,
    brand: row.brand as Brand,
    email: row.email,
    createdAt: row.createdAt.toISOString(),
    status: row.status as WaitlistStatus,
    invitedAt: row.invitedAt ? row.invitedAt.toISOString() : null,
    joinedAt: row.joinedAt ? row.joinedAt.toISOString() : null,
    locale: localeOf(row.locale),
    ip: row.ip ?? null,
    country: row.country ?? null,
  };
}

/**
 * Put an address on the brand's list. `added` is false when it was there
 * already (its place is kept; the caller answers the same either way, so the
 * answer never says whether an address is listed). `place` counts the
 * entries still waiting ahead of it, from 1.
 */
export async function joinWaitlist(brand: Brand, rawEmail: string, locale: WaitlistLocale = "en", origin: Origin = {}): Promise<{ added: boolean; place: number; entry: WaitlistEntry }> {
  assertBrand(brand);
  const email = waitlistEmail(rawEmail);
  if (!email) throw Object.assign(new Error("that is not an email address"), { status: 400 });
  const fresh: WaitlistEntry = { id: `wl_${crypto.randomBytes(9).toString("base64url")}`, brand, email, createdAt: new Date().toISOString(), status: "waiting", invitedAt: null, joinedAt: null, locale: localeOf(locale), ip: origin.ip ?? null, country: origin.country ?? null };
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const had = all.waitlist.find((e) => e.brand === brand && e.email === email);
      const entry = had ?? fresh;
      if (!had) {
        all.waitlist.push(fresh);
        writeFile(all);
      }
      const place = all.waitlist.filter((e) => e.brand === brand && e.status === "waiting" && byAge(e, entry) <= 0).length;
      return { added: !had, place, entry: { ...entry, locale: localeOf(entry.locale) } };
    });
  }
  const d = ormRequired();
  const ins = await d
    .insert(signupWaitlist)
    .values({ id: fresh.id, brand, email, createdAt: new Date(fresh.createdAt), status: "waiting", locale: fresh.locale, ip: fresh.ip, country: fresh.country })
    .onConflictDoNothing({ target: [signupWaitlist.brand, signupWaitlist.email] })
    .returning();
  const row = ins[0] ?? (await d.select().from(signupWaitlist).where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.email, email))).limit(1))[0];
  const entry = entryOf(row);
  const [{ n }] = await d
    .select({ n: sql<number>`count(*)::int` })
    .from(signupWaitlist)
    .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.status, "waiting"), sql`(${signupWaitlist.createdAt}, ${signupWaitlist.id}) <= (${row.createdAt}, ${row.id})`));
  return { added: ins.length > 0, place: n, entry };
}

/** The brand's list, oldest first; `status` narrows it. */
export async function listWaitlist(brand: Brand, opts: { status?: WaitlistStatus; limit?: number } = {}): Promise<WaitlistEntry[]> {
  assertBrand(brand);
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 5000));
  if (!databaseEnabled()) {
    return readFile()
      .waitlist.filter((e) => e.brand === brand && (!opts.status || e.status === opts.status))
      .sort(byAge)
      .slice(0, limit)
      .map((e) => ({ ...e }));
  }
  const rows = await ormRequired()
    .select()
    .from(signupWaitlist)
    .where(opts.status ? and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.status, opts.status)) : eq(signupWaitlist.brand, brand))
    .orderBy(asc(signupWaitlist.createdAt), asc(signupWaitlist.id))
    .limit(limit);
  return rows.map(entryOf);
}

/**
 * The chosen entries whose offer is still live (offered, inside its hold),
 * unchanged: what "send the offer again" may mail. An expired, joined or
 * removed one is left out, so a resend never makes a new offer (console
 * review).
 */
export async function liveOffersByIds(brand: Brand, ids: string[], now = new Date()): Promise<WaitlistEntry[]> {
  assertBrand(brand);
  if (!ids.length) return [];
  const cutoff = new Date(now.getTime() - INVITE_HOLD_MS);
  const want = new Set(ids);
  if (!databaseEnabled()) {
    return readFile()
      .waitlist.filter((e) => e.brand === brand && want.has(e.id) && e.status === "invited" && !!e.invitedAt && new Date(e.invitedAt) > cutoff)
      .sort(byAge)
      .map((e) => ({ ...e }));
  }
  const rows = await ormRequired()
    .select()
    .from(signupWaitlist)
    .where(and(eq(signupWaitlist.brand, brand), inArray(signupWaitlist.id, [...want]), eq(signupWaitlist.status, "invited"), gt(signupWaitlist.invitedAt, cutoff)))
    .orderBy(asc(signupWaitlist.createdAt), asc(signupWaitlist.id));
  return rows.map(entryOf);
}

/** How many wait on the brand's list. */
export async function waitingCount(brand: Brand): Promise<number> {
  assertBrand(brand);
  if (!databaseEnabled()) return readFile().waitlist.filter((e) => e.brand === brand && e.status === "waiting").length;
  const [{ n }] = await ormRequired()
    .select({ n: sql<number>`count(*)::int` })
    .from(signupWaitlist)
    .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.status, "waiting")));
  return n;
}

/**
 * Offer chosen entries a seat by hand: `waiting` (or `expired`) ones become
 * `invited` now. Takes no public seat: the offer is its own door (a sign-up
 * link). An entry already `invited` is returned as it is, to be mailed again
 * (its mail failed): its hold keeps its first start. Returns those to mail.
 */
export async function inviteEntries(brand: Brand, ids: string[], now = new Date()): Promise<WaitlistEntry[]> {
  assertBrand(brand);
  const want = [...new Set(ids.filter((x) => typeof x === "string"))].slice(0, 1000);
  if (!want.length) return [];
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const out: WaitlistEntry[] = [];
      for (const e of all.waitlist) {
        if (e.brand !== brand || !want.includes(e.id)) continue;
        if (e.status === "invited") {
          // Again only while its hold lasts: past it the link would open nothing (Codex r2).
          if (e.invitedAt && new Date(e.invitedAt).getTime() > now.getTime() - INVITE_HOLD_MS) out.push({ ...e });
          continue;
        }
        if (e.status !== "waiting" && e.status !== "expired") continue;
        e.status = "invited";
        e.invitedAt = now.toISOString();
        out.push({ ...e });
      }
      if (out.length) writeFile(all);
      return out;
    });
  }
  const out: WaitlistEntry[] = [];
  for (const id of want) {
    const [row] = await ormRequired()
      .update(signupWaitlist)
      .set({ status: "invited", invitedAt: now })
      .where(and(eq(signupWaitlist.id, id), eq(signupWaitlist.brand, brand), sql`${signupWaitlist.status} in ('waiting', 'expired')`))
      .returning();
    if (row) {
      out.push(entryOf(row));
      continue;
    }
    const [held] = await ormRequired()
      .select()
      .from(signupWaitlist)
      .where(and(eq(signupWaitlist.id, id), eq(signupWaitlist.brand, brand), eq(signupWaitlist.status, "invited"), sql`${signupWaitlist.invitedAt} > ${new Date(now.getTime() - INVITE_HOLD_MS)}`))
      .limit(1);
    if (held) out.push(entryOf(held));
  }
  return out;
}

/** Take chosen entries off the list (`removed`; a joined one stays joined). */
export async function removeEntries(brand: Brand, ids: string[]): Promise<number> {
  assertBrand(brand);
  const want = [...new Set(ids.filter((x) => typeof x === "string"))].slice(0, 1000);
  if (!want.length) return 0;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      let n = 0;
      for (const e of all.waitlist) {
        if (e.brand !== brand || !want.includes(e.id) || e.status === "joined" || e.status === "removed") continue;
        e.status = "removed";
        n++;
      }
      if (n) writeFile(all);
      return n;
    });
  }
  let n = 0;
  for (const id of want) {
    const done = await ormRequired()
      .update(signupWaitlist)
      .set({ status: "removed" })
      .where(and(eq(signupWaitlist.id, id), eq(signupWaitlist.brand, brand), sql`${signupWaitlist.status} not in ('joined', 'removed')`))
      .returning({ id: signupWaitlist.id });
    n += done.length;
  }
  return n;
}

/**
 * The address has an account now: its entry on the brand, if any, is
 * `joined`. `usedOffer`: the account came in on this entry's live offer (its
 * waiting-list link, or the form while the offer was live). Otherwise an
 * entry still `invited` held a seat nobody will use (its holder came by
 * another door, joined a team by invite, or let the hold lapse and took a
 * public seat): that seat goes back to the public seats, once (Codex r2).
 * Called inside the users write where there is one, under the seats lock.
 * True when a seat came back.
 */
export async function markJoined(brand: Brand, rawEmail: string, db?: Db, opts: { usedOffer?: boolean } = {}): Promise<boolean> {
  if (!isBrand(brand)) return false;
  const email = waitlistEmail(rawEmail);
  if (!email) return false;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      if (!fs.existsSync(file())) return false;
      const all = readFile();
      const e = all.waitlist.find((x) => x.brand === brand && x.email === email && x.status !== "joined");
      if (!e) return false;
      const held = e.status === "invited" && !opts.usedOffer;
      e.status = "joined";
      e.joinedAt = new Date().toISOString();
      const n = own(all.seats, brand);
      if (held && n !== null) all.seats[brand] = n + 1;
      writeFile(all);
      return held && n !== null;
    });
  }
  // Alone (no caller's transaction): its own, under the brand's lock, so the mark and the seat it gives back
  // land together or not at all (Codex r3).
  if (!db) return tx(async (t) => {
    await lockSeats(brand, t);
    return markJoined(brand, email, t, opts);
  });
  const d = db;
  // The row locked while it is decided: an offer made at the same moment waits, then sees it joined (Codex r4).
  const [was] = await d
    .select({ id: signupWaitlist.id, status: signupWaitlist.status })
    .from(signupWaitlist)
    .where(and(eq(signupWaitlist.brand, brand), eq(signupWaitlist.email, email), sql`${signupWaitlist.status} <> 'joined'`))
    .limit(1)
    .for("update");
  if (!was) return false;
  await d.update(signupWaitlist).set({ status: "joined", joinedAt: new Date() }).where(eq(signupWaitlist.id, was.id));
  if (was.status !== "invited" || opts.usedOffer) return false;
  const back = await d.update(signupSeats).set({ seatsLeft: sql`${signupSeats.seatsLeft} + 1`, updatedAt: new Date() }).where(eq(signupSeats.brand, brand)).returning({ n: signupSeats.seatsLeft });
  return back.length > 0;
}

/**
 * Forget where a waiting-list entry joined from once we no longer need it
 * (owner/Codex, 26 Dec 2026): a person who never signs up has no account to
 * delete, so their IP would sit for ever. The daily retention pass (queue.ts
 * → retention.ts) clears `ip` and `country` on every entry that has joined, or
 * is older than `signup.waitlist_origin_retention_days` (default 90). The row
 * itself — email, dates, status — stays, for seat accounting and dedupe; only
 * the location is dropped. 0 days keeps it for ever. Returns how many rows were
 * cleared.
 */
export async function forgetStaleWaitlistOrigins(now = new Date()): Promise<number> {
  const days = Number(setting("signup.waitlist_origin_retention_days"));
  const cutoff = Number.isFinite(days) && days > 0 ? new Date(now.getTime() - days * 86_400_000) : null;
  const stale = (createdAt: string, status: WaitlistStatus) => status === "joined" || (cutoff !== null && Date.parse(createdAt) < cutoff.getTime());
  if (!databaseEnabled()) {
    return withDataLock(() => {
      if (!fs.existsSync(file())) return 0;
      const all = readFile();
      let n = 0;
      for (const e of all.waitlist) {
        if ((e.ip !== null || e.country !== null) && stale(e.createdAt, e.status)) {
          e.ip = null;
          e.country = null;
          n++;
        }
      }
      if (n) writeFile(all);
      return n;
    });
  }
  const staleSql = cutoff !== null
    ? sql`(${signupWaitlist.status} = 'joined' OR ${signupWaitlist.createdAt} < ${cutoff.toISOString()}::timestamptz)`
    : sql`${signupWaitlist.status} = 'joined'`;
  const cleared = await ormRequired()
    .update(signupWaitlist)
    .set({ ip: null, country: null })
    .where(sql`${staleSql} AND (${signupWaitlist.ip} IS NOT NULL OR ${signupWaitlist.country} IS NOT NULL)`)
    .returning({ id: signupWaitlist.id });
  return cleared.length;
}
