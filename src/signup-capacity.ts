// Monthly sign-up capacity (FOL-770; owner, 7-8 Dec 2026: "how many new
// customers we take, per month, set from the admin console"), on top of the
// seats and the waiting list of FOL-534 (signup-seats.ts), whose choices stay:
// per brand, oldest first, offers held 7 days.
//
// Capacity is two operator settings, one per brand (signup.monthly_capacity_*,
// the console's settings page; 0 = no monthly refill, seats are set by hand as
// before). The first request of a calendar month (UTC) tops the brand's seats
// up to the capacity through raiseSeats, so the waiting list is offered the new
// seats first, oldest first, and what is left opens to anyone. Seats unused at
// the month's end are not added on top: the month's number is what the
// operator set. Nothing runs on a timer (as signup-seats.ts): whoever asks
// first after midnight on the 1st does it, the public spots-left route
// included, and mails the offers it made.
//
// Who refills is decided by one conditional write of the month (the row, or
// the file under the data lock), so two requests at the same moment refill
// once. A refill that fails after winning gives the month back, so the next
// request tries again.

import fs from "node:fs";
import path from "node:path";
import { eq, lt } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { signupRefill } from "./schema.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";
import { setting } from "./settings.ts";
import { isBrand, type Brand } from "./team-brand.ts";
import { joinWaitlist, raiseSeats, seatsLeft, takeSeat, type RaiseResult, type WaitlistLocale } from "./signup-seats.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The brand's monthly capacity: whole teams a month, 0 = no monthly refill. */
export function monthlyCapacity(brand: Brand): number {
  const v = setting(`signup.monthly_capacity_${brand}`);
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;
}

/** The calendar month of an instant, UTC: "2026-12". */
export const monthOf = (now: Date): string => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

// ── Who refills this month ────────────────────────────────────────────────

const refillFile = () => path.join(dataRoot(), ".signup-refill.json");

function readRefills(): Record<string, string> {
  try {
    const all = JSON.parse(fs.readFileSync(refillFile(), "utf8")) as unknown;
    if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error(`${refillFile()} is not the sign-up refill file`);
    return all as Record<string, string>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

/** Mark the month as refilled by the caller. Returns the month it replaced (null: none) when the caller won, false when
 *  the month was already marked (by anyone, this month or a later one). */
async function claimMonth(brand: Brand, month: string): Promise<{ previous: string | null } | false> {
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readRefills();
      const previous = Object.hasOwn(all, brand) ? all[brand] : null;
      if (previous !== null && previous >= month) return false;
      all[brand] = month;
      writeFileWhole(refillFile(), JSON.stringify(all));
      return { previous };
    });
  }
  const d = ormRequired();
  const [was] = await d.select({ m: signupRefill.month }).from(signupRefill).where(eq(signupRefill.brand, brand)).limit(1);
  const won = await d
    .insert(signupRefill)
    .values({ brand, month })
    .onConflictDoUpdate({ target: signupRefill.brand, set: { month, updatedAt: new Date() }, setWhere: lt(signupRefill.month, month) })
    .returning({ m: signupRefill.month });
  // The row read first may be older than the one the winner replaced when two race; only the one that wrote gets a row.
  return won.length ? { previous: was ? was.m : null } : false;
}

/** Give a claimed month back (the refill after it failed), only while it is still the one claimed. */
async function giveBackMonth(brand: Brand, month: string, previous: string | null): Promise<void> {
  if (!databaseEnabled()) {
    await withDataLock(() => {
      const all = readRefills();
      if (all[brand] !== month) return;
      if (previous === null) delete all[brand];
      else all[brand] = previous;
      writeFileWhole(refillFile(), JSON.stringify(all));
    });
    return;
  }
  const d = ormRequired();
  if (previous === null) await d.delete(signupRefill).where(eq(signupRefill.brand, brand));
  else await d.update(signupRefill).set({ month: previous }).where(eq(signupRefill.brand, brand));
}

/**
 * Top the brand's seats up to its monthly capacity once this calendar month.
 * Null: nothing to do (no capacity set, or this month's refill is done).
 * Otherwise the raise it made: `invited` are the waiting-list entries offered
 * a seat, which the caller mails (mailInvites); nobody else will.
 */
export async function refillIfDue(brand: Brand, now = new Date()): Promise<RaiseResult | null> {
  if (!isBrand(brand)) throw new Error(`not a brand: ${String(brand)}`);
  const capacity = monthlyCapacity(brand);
  if (capacity === 0) return null;
  const month = monthOf(now);
  const claim = await claimMonth(brand, month);
  if (!claim) return null;
  try {
    const left = (await seatsLeft(brand)) ?? 0;
    return await raiseSeats(brand, Math.max(0, capacity - left), "monthly-capacity", { now });
  } catch (err) {
    await giveBackMonth(brand, month, claim.previous).catch(() => {});
    throw err;
  }
}

// ── When a place on the list comes up ─────────────────────────────────────

export interface EntryEstimate {
  /** Whole days from now to the start of the month the place is offered a seat, and a week past it. */
  fromDays: number;
  toDays: number;
  /** The same as a range of whole weeks for a sentence: "about 2–3 weeks". */
  fromWeeks: number;
  toWeeks: number;
  /** Months from now: 1 = the next refill. */
  months: number;
}

/**
 * When the person at `place` (from 1, those still waiting ahead of them
 * counted) is offered a seat: each month's refill offers `capacity` seats to
 * the list, oldest first, so place p is offered one on the 1st of the
 * ceil(p / capacity)-th month from now. A range, because an offer takes a
 * mail and some days to reach them, and seats an earlier offer left unused
 * pass on sooner. Null with no capacity set (the rate is not known).
 */
export function estimateEntry(place: number, capacity: number, now = new Date()): EntryEstimate | null {
  if (!Number.isInteger(place) || place < 1 || !Number.isInteger(capacity) || capacity < 1) return null;
  const months = Math.ceil(place / capacity);
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, 1);
  const fromDays = Math.max(1, Math.ceil((at - now.getTime()) / DAY_MS));
  const fromWeeks = Math.max(1, Math.floor(fromDays / 7));
  return { fromDays, toDays: fromDays + 7, fromWeeks, toWeeks: fromWeeks + 1, months };
}

/** The estimate for a place on the brand's list, from its monthly capacity as set now. */
export const estimateForBrand = (brand: Brand, place: number, now = new Date()): EntryEstimate | null => estimateEntry(place, monthlyCapacity(brand), now);

// ── A claim that never loses a person ─────────────────────────────────────

export type SeatClaim = { claimed: true } | { claimed: false; place: number; added: boolean };

/**
 * Take a seat for the address, or, when none is left, its place on the
 * waiting list. The seat is one conditional decrement (takeSeat), so of two
 * claims for the last seat exactly one gets it; the other falls through to
 * the list, in the database's order of arrival (joinWaitlist), not the
 * browser's.
 */
export async function claimSeatOrWait(brand: Brand, email: string, locale: WaitlistLocale = "en"): Promise<SeatClaim> {
  if (await takeSeat(brand)) return { claimed: true };
  const joined = await joinWaitlist(brand, email, locale);
  return { claimed: false, place: joined.place, added: joined.added };
}
