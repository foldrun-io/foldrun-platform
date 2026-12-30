// One line of the ledger: why it exists, and which pot it belongs to. Apart
// from ledger.ts, which writes lines through ledger-db.ts, so that the
// database half can stamp a line too.

import { billing } from "./billing.ts";
import type { LedgerBucket, LedgerEntry, LedgerReason } from "./ledger.ts";

export const LEDGER_REASONS: readonly LedgerReason[] = [
  "usage", "pod", "fee", "checkout", "auto-topup", "manual", "operator", "refund", "dispute", "dispute-won", "plan", "trial", "welcome", "grant-expired", "credits-expired",
];

/**
 * Why a line exists: its own `reason`, or — for a line written before the
 * field — what its key and note say. The derivation reads the markers the
 * writers have always used, so an old refund and a new one land in the same
 * column of every report.
 */
export function entryReason(e: LedgerEntry): LedgerReason {
  if (e.reason && LEDGER_REASONS.includes(e.reason)) return e.reason;
  const key = e.key ?? "";
  const note = e.note ?? "";
  switch (e.kind) {
    case "run":
      return "usage";
    case "topup":
      if (note.startsWith("stripe:evt_")) return "auto-topup";
      if (note.startsWith("stripe:")) return "checkout";
      return "manual";
    case "grant":
      return note.startsWith("trial") ? "trial" : "plan";
    case "expire":
      return note.startsWith("expired purchased") ? "credits-expired" : "grant-expired";
    case "adjustment":
      if (key.startsWith("refund:") || /^refund\b/.test(note)) return "refund";
      if (key.startsWith("dispute-won:")) return "dispute-won";
      if (key.startsWith("dispute:") || /^dispute\b/.test(note)) return "dispute";
      if (key.startsWith("accrual:") || /^(base fee|storage) /.test(note)) return "fee";
      if (key.startsWith("pod:")) return "pod";
      return "operator";
  }
  return "operator";
}

/**
 * The pot a credit line fills (or, for an expiry, drains): its own `bucket`,
 * else what its kind and reason say — the same derivation a database
 * backfill would make, so a line from before the field and a new one
 * land in the same pot. Null for a debit that is not an expiry (a charge,
 * a refund, an operator's debit): those draw on the pots, they fill none.
 */
export function entryBucket(e: LedgerEntry): LedgerBucket | null {
  if (e.bucket === "plan" || e.bucket === "bought") return e.bucket;
  if (e.bucket === "any") return null;
  switch (e.kind) {
    case "grant":
      return "plan";
    case "topup":
      return "bought";
    case "expire":
      return entryReason(e) === "credits-expired" ? "bought" : "plan";
    case "adjustment":
      // Money the platform hands over (goodwill, a chargeback won back, an
      // operator's credit) is money, not an allowance: it does not lapse
      // with a cycle.
      return e.usd > 0 ? "bought" : null;
    case "run":
      return null;
  }
}

/** Stamp the pot on a line about to be written. Mutates, on purpose: the
 *  database row and the file copy of one line must say the same. */
export function stampBucket<T extends LedgerEntry>(e: T): T {
  if (!e.bucket) {
    const b = entryBucket(e);
    if (b) e.bucket = b;
    else if (e.usd < 0 && e.kind !== "expire" && billing().boughtOnlyLine?.(e) === true) e.bucket = "bought";
  }
  // The rule was the bucket's input only: the line keeps the decision, and
  // the rule is kept off what is written (JSON skips a non-enumerable key;
  // the database writes named columns) but readable by a second stamp — the
  // database path stamps once under the ledger lock and again in appendDb,
  // and that second call must not fall back to the rule now (Codex review).
  if (Object.prototype.propertyIsEnumerable.call(e, "claudeOnly")) {
    const v = e.claudeOnly;
    delete e.claudeOnly;
    if (typeof v === "boolean") Object.defineProperty(e, "claudeOnly", { value: v, enumerable: false, writable: true, configurable: true });
  }
  return e;
}
