// The money ledger. Append-only, one line per event, one file per account:
//
//   data/<tenant>/ledger.jsonl  (only where there is no database; with one, the table)
//
// A balance is the sum of the lines — there is no stored balance to drift
// out of agreement with its own history, which for money is the failure
// mode that matters. Run costs are recorded once per run (idempotent by
// run id), so re-driving a resumed run cannot bill it twice.
//
// Enforcement is opt-in per install: FOLDRUN_BILLING=1 makes an empty tank
// refuse new runs. Self-hosters who never set it get the ledger as pure
// observability — the "Spent" tile with a paper trail — and the CLI never
// sets it, so local runs are never refused. The hosted platform sets it.

import { withStoreLock, writeFileWhole } from "./data-lock.ts";
import fs from "node:fs";
import { databaseEnabled, tx, type Db } from "./db.ts";
import { appendDb, readLedgerDb, backfillLedger, runChargedDb, lockLedgerDb } from "./ledger-db.ts";
import path from "node:path";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { setAside } from "./records-import.ts";
import { accountDir, assertSafeName, registerRunDeletionListener, billedTokenCost, type PriceSnapshot, type StepAttempt, type StepSupply } from "../../foldrun-core/src/store.ts";
import { billing, freeBilling, type PodSession } from "./billing.ts";
import { servicePodSize } from "./pod-sizes.ts";

// The books hear about deletions without store.ts importing money.
registerRunDeletionListener((tenant, workspace, runId) => noteRunDeleted(tenant, workspace, runId));

export interface LedgerEntry {
  t: string;
  /** topup: money that arrived. run: a charge. adjustment: money decided —
   *  a refund, a correction, a daily accrual. grant: a plan's bundled
   *  credits for one cycle (or the trial), which expire. expire: the unused
   *  part of a grant, removed when its cycle ends. */
  kind: "topup" | "run" | "adjustment" | "grant" | "expire";
  /** Positive credits the account, negative spends it. For a run this is
   *  the *charge* — what the customer's credits paid, margin included. */
  usd: number;
  /** What the run cost the platform at the provider, before margin. Kept on
   *  the same line so every charge carries its own audit: the margin earned
   *  on any entry is `-usd - cost`, derivable forever, stored nowhere.
   *  Absent on entries written before margin existed (charge == cost then).
   *  Zero on a BYOK run — the tokens were bought on the customer's own
   *  account and never passed through ours. */
  cost?: number;
  /** The non-token units this run was billed on. Recorded because a line
   *  that says only "$0.03" cannot be argued with; one that says "4 steps,
   *  71.2 sandbox seconds" can be checked against the run it came from.
   *  Absent on entries written before run/step/compute pricing existed. */
  meter?: { steps: number; computeSecs: number; netBytes?: number; netInBytes?: number; netOutBytes?: number; podHold?: { vcpu: number; memGiB: number; diskGiB: number } };
  /** The charge, split the way a customer thinks about it: what the models
   *  cost and what the platform cost. Two different things — a customer on
   *  their own key pays no model leg at all, and one whose bill jumped
   *  needs to know which half moved. The parts sum to `-usd`. Absent on
   *  entries written before the split existed. */
  split?: {
    modelUsd: number;
    computeUsd: number;
    networkUsd: number;
    /** What a plan the account bought covered instead of the wallet (15 Nov
     *  2026): not part of the charge, so not part of the sum. Absent: nothing. */
    coveredUsd?: number;
    /** Normal-price cash displaced when it differs from the credits spent. */
    coveredNormalUsd?: number;
    /** Normal amounts by leg, before applying each period's rate. */
    coveredNormal?: { modelUsd: number; computeUsd: number; networkUsd: number };
    /** Written by a settlement that moves its covered calls into the plan's
     *  sums after this line (FOL-208, 20 Nov 2026): the sweep retries that
     *  move only for a line that says so. A line without it was counted by
     *  the release before, or waived, and its calls are only marked. */
    planMove?: true;
    /** Credit windows actually debited at settlement. */
    settlementMargin?: number;
    draws?: { buckets: string[]; usd: number; credits: number; start?: string; end?: string }[];
    returned?: { key: string; wallet: number; plan: number; premium: number; awaiting: number };
    /** One wallet: the period whose credits paid part of this line, counted
     *  in its sums by the write that made the line. */
    subPeriod?: string;
    /** The legs those credits paid. The legs above are top-up's, so they
     *  still sum to the charge; `agents` split both together. */
    covered?: { modelUsd: number; computeUsd: number; networkUsd: number };
    /** One wallet: written after a period that renews had ended and before its
     *  renewal, whose period begins at that end: what of this charge that
     *  period pays instead, once it is there. */
    awaits?: { closes: string; usd: number };
  };
  /** Legacy grant metadata, retained for statement replay and trial extensions. */
  carriedUsd?: number;
  /** On a `run`: the legs of the charge this account does not pay, and so
   *  the reason a figure is lower than the meter implies. A zero with no
   *  explanation on a statement reads as a bug; this is the explanation. */
  waived?: ("models" | "compute" | "network")[];
  workspace?: string;
  runId?: string;
  /** The flow this run was, kept on the line so "what does this desk cost"
   *  survives the run record being pruned. Absent on entries written before
   *  attribution existed, and on charges that are not a run. */
  flow?: string;
  /** This run's charge split across the agents that did the work, in
   *  proportion to what each of them actually consumed. The shares sum to
   *  the charge, so a column of them can be added up without apology. */
  agents?: Record<string, number>;
  note?: string;
  /** The once-only handle: what makes two writes of the same fact one
   *  line. `run:<id>` for a charge, `accrual:base-fee:<day>`,
   *  `pod:<kind>:<name>:<from>`, `grant:<marker>`. The database refuses a
   *  second row with the same key (ledger-db.ts); the file store checks
   *  it under its writer lock. Absent on lines from before keys existed. */
  key?: string;
  /** Reconciliation facts committed with this entry, including zero-value receipts. */
  receipt?: Record<string, unknown>;
  /** Why this line exists, finer than `kind`: a refund and an operator's
   *  goodwill credit are both adjustments, and a report that cannot tell
   *  them apart counts a refund as spend. Absent on lines from before it
   *  existed — `entryReason` derives those from the key and the note. */
  reason?: LedgerReason;
  /** The operator-settings version the charge was priced at — the run's
   *  (or the pod's, or the job's) start snapshot. Absent on lines from
   *  before snapshots, and where none was taken. */
  pricingVersion?: number;
  /** Spendable credits use bought. Keep plan and any for historical replay. */
  bucket?: LedgerBucket | "any";
  /** Legacy price snapshot marker, omitted when writing a ledger row. */
  claudeOnly?: boolean;
  /** FOL-595: the member who pays for this line — their user id in the
   *  account, never an email. On a run's line, the run's payer; on a
   *  settlement of foldrun's models, its calls' payer. Absent or null:
   *  unattributed (automation, a key not minted for a person, a line that
   *  is nobody's spend such as a top-up, lines from before). Recorded
   *  only: no balance, cap or report reads it yet. */
  payer?: string | null;
  /** Historical allocation retained for statement and balance replay. */
  draw?: { plan: number; bought: number; period?: string; usedAt?: string; boughtByMonth?: Record<string, number>; capSpentUsd?: number };
  /** Historical balance snapshot. New lines do not create one. */
  pots?: Record<string, unknown>;
  /** FOL-713 B3b-3: on a run's final line (`kind: "run"`) of a run settled
   *  step by step, what the whole run was charged: this line plus every
   *  step a boundary already booked on a line of its own (`run:<id>:exec:…`).
   *  The admission estimate reads it in place of `-usd`. Absent: the line
   *  is the run's whole charge. */
  runTotalUsd?: number;
  /** FOL-713 B3b-3: on such a final line, how many step executions the run
   *  had (each admitted run of a step): a later step's estimate is the
   *  flow's mean charge per execution. */
  executions?: number;
  /** Read from the database only, never written: the row's id, the order
   *  lines were written in (FOL-713). A replay of pots starts from the
   *  newest stored snapshot and applies what was written after it in this
   *  order, which a late-dated line cannot disturb. */
  seq?: number;
  /** Database lines only, read-only: when the line was written, by the
   *  database's clock (`landed_at`), whatever its statement date `t` says. */
  landedAt?: string;
}

/** The key of the line that gives top-up back what a renewed period paid of
 *  the charges written before its renewal (split.awaits). */
export const RENEWAL_PAID = "renewal-paid:";

/** How long after its work a charge may land and still be dated by it. A
 *  top-up that ended meanwhile is kept open as long (foldrun-admin credits.ts). */
export const CHARGE_LATE_MS = 6 * 3_600_000;

/** A charge's date: when its work ended, where the writer knows, but never
 *  longer ago than CHARGE_LATE_MS, so a past day or month is soon settled. */
export function workedAt(ended: string | number | null | undefined, now = Date.now()): string {
  const at = typeof ended === "number" ? ended : Date.parse(ended ?? "");
  return new Date(Number.isFinite(at) ? Math.min(now, Math.max(at, now - CHARGE_LATE_MS)) : now).toISOString();
}

export type LedgerBucket = "plan" | "bought";

/** What a period's credits paid of a line (one wallet). */
export const periodPaidUsd = (e: Pick<LedgerEntry, "split">): number => {
  const c = e.split?.covered;
  return c ? micro(c.modelUsd + c.computeUsd + c.networkUsd) : 0;
};
/** What a line used: its charge, and the part a period's credits paid. */
export const spentUsd = (e: Pick<LedgerEntry, "usd" | "split">): number => micro(Math.max(0, -e.usd) + periodPaidUsd(e));

/** What failed tries gave back of each charge (FOL-662), by its key. */
export function triesReturned(book: LedgerEntry[]): Map<string, { usd: number; wallet: number; premium: number }> {
  const out = new Map<string, { usd: number; wallet: number; premium: number }>();
  for (const { split } of book) {
    const r = split?.returned;
    if (!r) continue;
    const had = out.get(r.key) ?? { usd: 0, wallet: 0, premium: 0 };
    out.set(r.key, { usd: micro(had.usd + r.wallet + r.plan), wallet: micro(had.wallet + r.wallet), premium: micro(had.premium + r.premium) });
  }
  return out;
}

/** A renewal may only replace wallet charges the customer still owes. */
export function awaitingPayment(book: LedgerEntry[]) {
  const returned = new Map<string, number>();
  for (const line of book) {
    const r = line.split?.returned;
    if (r?.awaiting) returned.set(r.key, micro((returned.get(r.key) ?? 0) + r.awaiting));
  }
  return (e: LedgerEntry) => Math.max(0, micro((e.split?.awaits?.usd ?? 0) - (returned.get(e.key ?? "") ?? 0)));
}

/** What a renewed period paid back of each charge written before it began: the
 *  give-back line's amount over the charges that wait on it, in the book's
 *  order, as it was worked out (foldrun-admin subscription-draw.ts). */
export function renewalPaid(book: LedgerEntry[]): Map<LedgerEntry, number> {
  const out = new Map<LedgerEntry, number>();
  const remaining = awaitingPayment(book);
  for (const line of book) {
    if (!(line.usd > 0) || !line.key?.startsWith(RENEWAL_PAID)) continue;
    let left = line.usd;
    for (const e of book) {
      if (!(left > 0)) break;
      if (!e.split?.awaits || e.split.awaits.closes !== line.receipt?.closes) continue;
      const got = Math.min(left, remaining(e));
      left = micro(left - got);
      out.set(e, got);
    }
  }
  return out;
}

/** A renewal returns cash to top-up. Only the difference between that
 * cash and the credits consumed adds to usage for the original work. */
export function renewalPremiums(book: LedgerEntry[], returned?: Map<LedgerEntry, number>): Map<LedgerEntry, number> {
  const premiums = new Map<LedgerEntry, number>();
  const renewals = new Map(book.filter(e => e.key?.startsWith(RENEWAL_PAID) && e.receipt?.creditsUsd)
    .map(e => [e.receipt!.closes, { cash: e.usd, premium: micro(Number(e.receipt!.creditsUsd) - e.usd) }]));
  if (renewals.size) for (const [e, cash] of returned ?? renewalPaid(book)) {
    const r = renewals.get(e.split?.awaits?.closes);
    if (!r || !(r.cash > 0)) continue;
    const share = micro(r.premium * cash / r.cash);
    premiums.set(e, share);
    r.premium = micro(r.premium - share);
    r.cash = micro(r.cash - cash);
  }
  return premiums;
}

/** Credits above normal price, whether drawn at settlement or on renewal. */
export function usagePremium(e: LedgerEntry, renewal: number): number {
  const normal = e.split?.coveredNormalUsd;
  return micro(renewal + (normal === undefined ? 0 : (e.split?.coveredUsd ?? 0) - normal));
}

/** Spending by leg, including the premium on the cash a renewal returned.
 *  Draw the reimbursed part in the same order as settlement. */
export function usageLegs(s: NonNullable<LedgerEntry["split"]>, cash: number, premium: number) {
  const keys = ["computeUsd", "networkUsd", "modelUsd"] as const;
  const weights = keys.map(k => {
    const paid = Math.min(cash, s[k]);
    cash = micro(cash - paid);
    return paid;
  });
  const extra = splitMicro(premium, weights);
  const legs = { computeUsd: 0, networkUsd: 0, modelUsd: 0 };
  keys.forEach((k, i) => { legs[k] = micro(s[k] + (s.covered?.[k] ?? 0) + extra[i]!); });
  return legs;
}

/** Distribute extra credits without changing the recorded agent shares. */
export function usageAgents(e: LedgerEntry, premium: number) {
  const agents = e.agents ?? {};
  if (!premium) return agents;
  const extra = splitMicro(premium, Object.values(agents));
  return Object.fromEntries(Object.entries(agents).map(([name, usd], i) => [name, micro(usd + extra[i]!)]));
}

/** A run's step booked on its own line before its final one (FOL-713
 *  B3b-3: `run:<id>:exec:<executionId>`, at a change of the plan's credit):
 *  the run's money as much as its `kind: "run"` line. */
export function isRunStepLine(e: Pick<LedgerEntry, "kind" | "reason" | "key">): boolean {
  return e.kind === "adjustment" && e.reason === "usage" && /^run:[^:]+:exec:/.test(e.key ?? "");
}

/** What the gateway charged a run's model and tool calls (model-settle):
 *  a line that names the run and nothing else of it. */
export function isRunModelLine(e: Pick<LedgerEntry, "kind" | "reason" | "key" | "runId">): boolean {
  return e.kind === "adjustment" && e.reason === "usage" && !!e.runId && !!e.key?.startsWith("model:");
}

/** The reasons a line can have. Stored as text; the list is the vocabulary
 *  every report, statement and burn figure reads through `entryReason`. */
export type LedgerReason =
  | "usage"          // a run's charge
  | "pod"            // an account pod's session — metered work, like a run
  | "fee"            // the daily base fee or storage accrual
  | "checkout"       // a top-up paid through Checkout
  | "auto-topup"     // a top-up charged to the saved card
  | "manual"         // a top-up written without a payment (a dev install, a script)
  | "operator"       // the platform operator's credit or debit
  | "refund"         // money back to the card
  | "dispute"        // a chargeback opened
  | "dispute-won"    // a chargeback decided in our favour: the money is back
  | "plan"           // a plan cycle's grant
  | "welcome"        // expiring credits for a verified owner
  | "trial"          // a new account's first credits
  | "grant-expired"  // the unused part of a cycle's grant, at its end
  | "credits-expired"; // bought credit past its shelf life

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

/** Metered work: what a customer can spend less of by running less. The
 *  one definition of "usage" every report and the admin console count. */
export function isUsage(e: LedgerEntry): boolean {
  const r = entryReason(e);
  return spentUsd(e) > 0 && (r === "usage" || r === "pod");
}

/** What the account burns: usage and the daily fees. Not an expiry (credit
 *  that lapsed was never spent), not a refund or a chargeback (money that
 *  went back), not an operator's correction. */
export function isBurn(e: LedgerEntry): boolean {
  const r = entryReason(e);
  return spentUsd(e) > 0 && (r === "usage" || r === "pod" || r === "fee");
}

/** A line as a statement names it — from its reason, never from guessing
 *  at the note. */
export function ledgerLabel(e: LedgerEntry): string {
  if (e.key?.startsWith(RENEWAL_PAID)) return "Given back: the renewed plan paid";
  const r = entryReason(e);
  switch (r) {
    case "usage":
      // A call outside every project (/v1/messages or a tool on a key), in the billing page's words.
      if (!e.workspace) return "API calls outside a project";
      return `Run · ${e.workspace}${e.flow ? ` · ${e.flow}` : ""}`;
    case "pod":
      return `Pod session${e.note ? ` · ${e.note.split(" ")[0]}` : ""}`;
    case "fee":
      return e.note?.startsWith("storage") ? "Storage" : "Base fee";
    case "checkout":
      return "Top-up";
    case "auto-topup":
      return "Auto top-up";
    case "manual":
      return "Credit added";
    case "operator":
      return `Adjustment${e.note ? ` · ${e.note}` : ""}`;
    case "refund":
      return "Refund";
    case "dispute":
      return "Chargeback";
    case "dispute-won":
      return "Chargeback reversed";
    case "plan":
      return "Plan credits";
    case "welcome":
      return "Welcome credits";
    case "trial":
      return "Trial credits";
    case "grant-expired":
      return "Granted credits expired";
    case "credits-expired":
      return "Credits expired";
  }
}

/**
 * What a finished run consumed. `store.ts#runMeter` produces it; nothing
 * else should, because "which steps count" is a question with one answer.
 *
 * The token cost is zero for a BYOK run, and the run is still billable:
 * bringing your own key buys you out of token resale, not out of the pod,
 * the storage and the orchestration that ran your flow.
 */
export interface RunMeter {
  tokenCostUsd: number;
  steps: number;
  computeSecs: number;
  /** Seconds of computeSecs held at the small reservation; kept on the
   *  ledger line for the audit trail. Absent means all large. */
  smallSecs?: number;
  /** The hold+work meter: reserved core-seconds and GiB-seconds, burned
   *  CPU seconds, and the plain seconds of steps recorded before
   *  reservations were facts (priced by the flat fallback). */
  compute?: { coreSecs: number; gibSecs: number; diskGibSecs?: number; busyCpuSecs: number; flatSecs: number };
  /** Bytes on the wire, both directions, where the sandbox could read its
   *  counters. Absent/zero on older runs and unreadable sandboxes. */
  netBytes?: number;
  /** netBytes by direction (3 Dec 2026): received and sent, priced apart.
   *  A meter without them (older runs) is charged no traffic. */
  netInBytes?: number;
  netOutBytes?: number;
}

/** A bare number is a token-only run — the CLI and self-host paths, which
 *  rent no metered sandbox and have no compute leg to report. */
export function asMeter(meter: RunMeter | number): RunMeter {
  return typeof meter === "number"
    ? { tokenCostUsd: meter, steps: 0, computeSecs: 0 }
    : meter;
}

export const micro = (n: number) => Math.round(n * 1e6) / 1e6;

function ledgerFile(tenant: string) {
  return path.join(accountDir(tenant), "ledger.jsonl");
}

/**
 * What the platform tells core's `edition()` hook. Hosted when billing is
 * enforced or a Stripe key is present — either means a customer is on the
 * other side of this install. A dev or laptop install runs this same code
 * and answers `self-hosted` because its operator set neither, which is how
 * one build serves both without a second image to drift.
 */
export function edition(): "self-hosted" | "hosted" {
  // FOLDRUN_EDITION=hosted says it outright. Inferring it from billing was
  // wrong on the one install that matters: foldrun's own box is the hosted
  // platform before billing is switched on, and reading "no billing" as
  // "community image" made the admin console a 404 there.
  // An install built without billing (freeBilling) is self-hosted, whatever
  // the environment says: the hosted pages it would link to are not there.
  if (billing() === freeBilling) return "self-hosted";
  if (process.env.FOLDRUN_EDITION === "hosted") return "hosted";
  if (process.env.FOLDRUN_EDITION === "self-hosted") return "self-hosted";
  return billing().enabled() || !!process.env.STRIPE_SECRET_KEY ? "hosted" : "self-hosted";
}

/**
 * Every entry for an account.
 *
 * Postgres when this install has one, the JSONL file otherwise. Async because
 * the first case is a query — and a balance read from two different places
 * depending on the caller is how a ledger stops agreeing with itself.
 */
export async function readLedger(tenant: string, since?: Date): Promise<LedgerEntry[]> {
  const book = databaseEnabled() ? await readLedgerDb(tenant, undefined, since) : readLedgerFile(tenant);
  return book.filter(e => !(e.receipt && e.usd === 0) && !(since && Date.parse(e.t) < since.getTime()));
}

/** Include older charges only where they can consume a reimbursement
 * shared with charges in the window. Keep the ledger's allocation order. */
export async function readLedgerWindow(tenant: string, since: Date): Promise<LedgerEntry[]> {
  const file = databaseEnabled() ? undefined : readLedgerFile(tenant);
  const recent = file ? file.filter(e => Date.parse(e.t) >= since.getTime() && !(e.receipt && e.usd === 0)) : await readLedger(tenant, since);
  const paid = new Set(recent.filter(e => e.usd > 0 && e.key?.startsWith(RENEWAL_PAID)).map(e => e.receipt?.closes));
  if (!paid.size) return recent;
  const groups = new Set<string>();
  for (const e of recent) {
    const closes = e.split?.awaits?.closes;
    if (closes && paid.has(closes)) groups.add(closes);
  }
  if (!groups.size) return recent;
  if (file) return file.filter(e => !(e.receipt && e.usd === 0) && (Date.parse(e.t) >= since.getTime() || groups.has(e.split?.awaits?.closes ?? "")));
  return [...await readLedgerDb(tenant, undefined, since, [...groups]), ...recent];
}

/** The file, which stays the fallback and the thing backups already carry. */
export function readLedgerFile(tenant: string): LedgerEntry[] {
  return parseLedger(readLedgerText(tenant));
}

function readLedgerText(tenant: string): string {
  try { return fs.readFileSync(ledgerFile(tenant), "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

function parseLedger(contents: string): LedgerEntry[] {
  return contents
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as LedgerEntry;
      } catch {
        return null; // a torn tail line loses one entry, never the file
      }
    })
    .filter((e): e is LedgerEntry => e !== null);
}

/**
 * Write one entry. True when it landed; false when the database already
 * held a line for the same run or the same key, and nothing was written
 * anywhere.
 *
 */
export async function append(tenant: string, entry: LedgerEntry): Promise<boolean> {
  // With a database the table is the ledger and ledger.jsonl is not written
  // (FOL-126 phase 2): it duplicated the table, on a volume the records are
  // leaving. The file is the ledger only where there is no database.
  // Under the account's ledger lock either way (FOL-713).
  return (await appendLocked(tenant, () => [entry], false)) !== null;
}

/** A keyed insert refused inside appendAll: undoes the whole set. */
class AppendRefused extends Error {}

/**
 * Write several entries as one (28 Oct 2026): in the database, all of them
 * land or none does. For entries that only mean something together — a
 * cycle's expiry of the last grant and the new grant that carries it —
 * where a refusal or a crash between two separate writes would lose the
 * carry. One transaction: any entry whose run or key is already there
 * refuses the set and nothing is written (false). The file copy then gets
 * the complete batch under its account lock by synced replacement.
 */
export async function appendAll(tenant: string, entries: LedgerEntry[]): Promise<boolean> {
  if (!entries.length) return true;
  return (await appendLocked(tenant, () => entries, true)) !== null;
}

/** Read the book within the same transaction as the new lines. */
export interface LedgerTail {
  book: () => Promise<LedgerEntry[]>;
  /** The transaction the lines land in, holding the account's ledger lock:
   *  a writer whose own rows must commit with its lines (a plan row's
   *  lifecycle, a hold's funding stamp, an order's receipt) writes them on
   *  it. Null on the file store. */
  on: Db | null;
}

/**
 * Write lines under the account's ledger lock: one
 * writer at a time per account, across every pod, so a line is always
 * decided from the book exactly as it stands. In one transaction:
 *   1. the lock (`pg_advisory_xact_lock`, released at commit);
 *   2. build the lines under the lock, then stamp their credit buckets;
 *   3. the lines are inserted. `all`: one refused (its key or run is there)
 *      refuses the set; otherwise each lands on its own (a single line).
 * Returns the lines written, or null when refused. Without a database the
 * file writers take the account's kernel lock and publish the complete batch.
 */
export async function appendLocked(tenant: string, build: (tail: LedgerTail) => LedgerEntry[] | Promise<LedgerEntry[]>, all = true): Promise<LedgerEntry[] | null> {
  if (databaseEnabled()) {
    return tx(async (t) => lockedOn(t, tenant, build, all)).catch((err) => {
      if (err instanceof AppendRefused) return null;
      throw err;
    });
  }
  return withStoreLock(ledgerFile(tenant) + ".sqlite", async () => {
    const contents = readLedgerText(tenant);
    const book = parseLedger(contents);
    const tail: LedgerTail = { book: async () => book, on: null };
    const built = await build(tail);
    if (!built.length) return [];
    // The file store's once-only for keyed lines (the database's is its
    // unique index): a key already in the book refuses the set (`all`) or
    // that line.
    const have = new Set(book.map((e) => e.key).filter((k): k is string => typeof k === "string"));
    // Also within the set: two lines under one key are one too many.
    // A run's one line, as the database's (tenant, run_id) index holds it.
    const runs = new Set(book.filter((e) => e.kind === "run" && e.runId).map((e) => e.runId!));
    const twice = (e: LedgerEntry) => (e.key && (have.has(e.key) || !have.add(e.key))) || (e.kind === "run" && e.runId && (runs.has(e.runId) || !runs.add(e.runId)));
    const lines = built.filter((e) => !twice(e));
    if (lines.length < built.length && (all || built.length > 1)) return null;
    if (!lines.length) return null;
    for (const e of lines) stampBucket(e);
    const file = ledgerFile(tenant);
    // Honour a ledger explicitly made read-only by its owner.
    if (fs.existsSync(file)) fs.accessSync(file, fs.constants.W_OK);
    const separator = contents && !contents.endsWith("\n") ? "\n" : "";
    writeFileWhole(file, contents + separator + lines.map(e => JSON.stringify(e)).join("\n") + "\n", true);
    return lines;
  });
}

/** The locked write's steps on a transaction already open: the lock, the
 *  tail, `build`, the draw, the inserts. A refused set throws
 *  AppendRefused. */
async function lockedOn(t: Db, tenant: string, build: (tail: LedgerTail) => LedgerEntry[] | Promise<LedgerEntry[]>, all: boolean): Promise<LedgerEntry[] | null> {
  await lockLedgerDb(tenant, t);
  const tail: LedgerTail = { book: () => readLedgerDb(tenant, t), on: t };
  const lines = await build(tail);
  if (!lines.length) return [];
  for (const e of lines) stampBucket(e);
  const written: LedgerEntry[] = [];
  for (const e of lines) {
    if (await appendDb(tenant, e, t)) written.push(e);
    else if (all || lines.length > 1) throw new AppendRefused();
  }
  return written.length ? written : null;
}

/**
 * appendLocked on the caller's transaction (FOL-713 B3a): the ledger lock is
 * taken on `t` and held until the caller commits, so a door's own row (a
 * reservation, a meter row) and the lines and claims written beside it
 * commit or roll back together. A refused set rolls back only its own
 * savepoint and answers null; the caller's transaction goes on. Database
 * only. Lock order for callers: the account's admission locks first, then
 * this; nothing run under it takes an admission lock or opens another
 * ledger transaction.
 */
export async function appendLockedOn(t: Db, tenant: string, build: (tail: LedgerTail) => LedgerEntry[] | Promise<LedgerEntry[]>, all = true): Promise<LedgerEntry[] | null> {
  if (!databaseEnabled()) throw new Error("appendLockedOn needs the database");
  // The lock first, on the caller's transaction: it is held to its commit,
  // not released with the savepoint.
  await lockLedgerDb(tenant, t);
  try {
    // A refused line rolls its savepoint back, the builder's own writes with
    // it, whether or not `all` (Codex on B3a, round 1).
    return await t.transaction(async (sp) => {
      const r = await lockedOn(sp, tenant, build, all);
      if (r === null) throw new AppendRefused();
      return r;
    });
  } catch (err) {
    if (err instanceof AppendRefused) return null;
    throw err;
  }
}

/**
 * The file copy of lines the database already holds — for a writer that
 * inserted them inside its own transaction (ledger-db.ts appendDb with
 * `on`) and must mirror them only once that transaction committed, as
 * appendAll does (3 Nov 2026: partner top-ups credit in the order's
 * transaction).
 */
export function appendLedgerFile(tenant: string, entries: LedgerEntry[]): void {
  // The database holds the lines; there is no second copy to keep.
  if (!entries.length || databaseEnabled()) return;
  const file = ledgerFile(tenant);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, entries.map((e) => JSON.stringify(e) + "\n").join(""));
}

/** Compatibility preflight. The locked insert of the keyed line decides ownership. */
export function claimOnce(tenant: string, key: string): boolean {
  return databaseEnabled() || !readLedgerFile(tenant).some(entry => entry.key === key);
}

export function unclaimOnce(_tenant: string, _key: string): void {
  // No separate claim to release.
}

/**
 * A run was deleted from history; say so where its charge lives. Written
 * only when the run had a charge — an unbilled run deleted leaves nothing
 * behind to explain. Zero-value: deletion never moves money, it only
 * completes the story of a line that now points at nothing.
 */
export async function noteRunDeleted(tenant: string, workspace: string, runId: string): Promise<void> {
  const charged = (await readLedger(tenant)).some((e) => e.kind === "run" && e.runId === runId);
  if (!charged) return;
  await append(tenant, {
    t: new Date().toISOString(),
    kind: "adjustment",
    usd: 0,
    workspace,
    runId,
    note: "run deleted from history — the charge stands",
  });
}

/**
 * Once-only for a keyed line on whichever store this install has: the
 * database's index decides when there is one (append returns false and
 * nothing else happens). File writers check again inside the publishing lock.
 */
export async function claimKeyed(tenant: string, key: string): Promise<boolean> {
  if (databaseEnabled()) return true; // the insert itself is the claim
  return claimOnce(tenant, key);
}

export async function appendClaimed(tenant: string, entry: LedgerEntry, key: string | undefined): Promise<boolean> {
  return append(tenant, key ? { ...entry, key } : entry);
}

/**
 * An account's service pod — its search engine, its browser — from creation
 * to reaping, charged as what it is: seconds held plus the bytes it moved.
 * It is an adjustment, not a run — no run owns it, several may have used it
 * — and the note names the kind and the pod so the line can be checked
 * against the cluster's own record of it. Idempotent per pod name and start
 * time: a reaper that runs twice writes once. `small` marks the seconds as
 * held at the small reservation (search is a 100m/256Mi pod); the browser
 * pod is a default-size hold and is not.
 */
export async function recordAccountPodSession(
  tenant: string,
  session: PodSession,
): Promise<LedgerEntry | null> {
  // Charging for an account pod's time is billing's (billing.ts); without
  // billing nothing is written.
  return billing().podSession(tenant, session);
}

/** The search pod's line, as it was before the browser joined it. */
export const recordSearchSession = (tenant: string, session: { podName: string; secs: number; netBytes: number; netInBytes?: number; netOutBytes?: number; from: string }) =>
  recordAccountPodSession(tenant, { ...session, kind: "search", ...servicePodSize("search") });

/**
 * A run's charge, split across the agents that ran in it.
 *
 * In proportion to what each step actually consumed — its tokens at margin,
 * plus its sandbox seconds — normalised so the shares sum to the charge.
 * The fixed parts of a bill (the run fee, the floor) are spread the same
 * way, which is the ordinary treatment and the only one where the column
 * adds up to the invoice.
 *
 * A run whose steps all priced to nothing splits equally: the work happened,
 * somebody has to own it, and pretending it was free would hide a desk that
 * runs forty times a day.
 */
/** `amount` split by `weights` in whole micro-dollars (FOL-660): each part
 *  floored, the leftover micro-dollars handed out one each by largest
 *  remainder, so the parts sum to the amount exactly and none is negative.
 *  All weights zero (or none positive): every part 0 — the caller decides
 *  where such an amount goes. */
export function splitMicro(amount: number, weights: readonly number[]): number[] {
  const total = weights.reduce((n, w) => n + (w > 0 ? w : 0), 0);
  const m = Math.round(amount * 1e6);
  if (!(total > 0) || !(m > 0)) return weights.map(() => 0);
  const parts = weights.map((w, i) => {
    const exact = w > 0 ? (m * w) / total : 0;
    return { i, m: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let left = m - parts.reduce((n, p) => n + p.m, 0);
  for (const p of [...parts].filter((p) => weights[p.i] > 0).sort((a, b) => b.frac - a.frac || a.i - b.i)) {
    if (left <= 0) break;
    p.m += 1;
    left -= 1;
  }
  return parts.map((p) => p.m / 1e6);
}

/** A run line's charge split by step (FOL-660), by the same weights the
 *  ledger splits it by agent: what each step's billed tokens and seconds
 *  list at. A carried step was billed in the run it came from, and a step
 *  that never ran held nothing: both weigh 0. Index-aligned with `steps`;
 *  an amount no step weighs anything toward is all 0 (tied to no step). */
export function attributeToSteps(
  steps: { costUsd?: number | null; computeSecs?: number | null; status?: string; credential?: string; supply?: StepSupply; meteredAtDoor?: boolean; tries?: StepAttempt[]; carriedFrom?: string | null }[],
  charge: number,
  pricing?: PriceSnapshot | null,
): number[] {
  const weights = steps.map((s) =>
    (s.status === "completed" || s.status === "failed") && !s.carriedFrom ? billing().stepWeight(billedTokenCost(s), s.computeSecs ?? 0, pricing) : 0,
  );
  return splitMicro(charge, weights);
}

export function attributeToAgents(
  steps: { agent: string; costUsd?: number | null; computeSecs?: number | null; status?: string; credential?: string; supply?: StepSupply; tries?: StepAttempt[] }[],
  charge: number,
  pricing?: PriceSnapshot | null,
): Record<string, number> {
  const ran = steps.filter((s) => s.status === "completed" || s.status === "failed");
  if (ran.length === 0 || !(charge > 0)) return {};
  const weights = new Map<string, number>();
  let total = 0;
  for (const s of ran) {
    // Weighted by what the charge holds: tokens on the account's own key
    // were never in it (stepBillsTokens), only that step's seconds were.
    const w = billing().stepWeight(billedTokenCost(s), s.computeSecs ?? 0, pricing);
    weights.set(s.agent, (weights.get(s.agent) ?? 0) + w);
    total += w;
  }
  if (total <= 0) {
    // Nothing priced: split by how many steps each agent ran, which is the
    // only signal left and is at least proportional to the work.
    const counts = new Map<string, number>();
    for (const s of ran) counts.set(s.agent, (counts.get(s.agent) ?? 0) + 1);
    const out: Record<string, number> = {};
    // In whole micro-dollars, the leftover ones handed out one each, so the
    // shares sum to the charge and none is negative (FOL-635, Codex).
    const total = Math.round(charge * 1e6);
    const parts = [...counts.entries()].map(([agent, n]) => ({ agent, m: Math.floor((total * n) / ran.length), frac: ((total * n) % ran.length) / ran.length }));
    let left = total - parts.reduce((x, p) => x + p.m, 0);
    // Largest remainder first, so each share stays as close to its exact part as a micro-dollar allows.
    for (const p of [...parts].sort((a, b) => b.frac - a.frac)) { if (left <= 0) break; p.m += 1; left -= 1; }
    for (const p of parts) out[p.agent] = p.m / 1e6;
    return out;
  }
  // In whole micro-dollars, each share its floor, the leftover ones handed
  // out by largest remainder: the shares sum to the charge exactly and none
  // is negative, however small the charge (Codex, 3 Dec 2026 — the old
  // "difference to the largest share" gave -1, 1, 1, 1 on a 2-micro charge).
  const out: Record<string, number> = {};
  const microTotal = Math.round(charge * 1e6);
  const parts = [...weights.entries()].map(([agent, w]) => {
    const exact = (microTotal * w) / total;
    return { agent, m: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let left = microTotal - parts.reduce((x, p) => x + p.m, 0);
  for (const p of [...parts].sort((a, b) => b.frac - a.frac)) { if (left <= 0) break; p.m += 1; left -= 1; }
  for (const p of parts) out[p.agent] = p.m / 1e6;
  return out;
}

/**
 * Record what a finished run consumed. Idempotent: the worker calls this
 * after every drive, and a parked-then-resumed run is driven more than once.
 *
 * Returns null when there is nothing to charge — including the self-hoster
 * with no pricing configured, whose ledger stays empty rather than filling
 * with zero-dollar lines — and null when the run was charged already.
 *
 * Concurrent drivers share the ledger's account lock. The ledger entry
 * claims the run ID on both stores.
 */
export async function recordRunCost(
  tenant: string,
  workspace: string,
  runId: string,
  meter: RunMeter | number,
  /** What the run was and who did it. Optional: the CLI and older callers
   *  charge without it, and an entry with no attribution is still a valid
   *  charge — it simply does not appear in the by-flow breakdown. */
  attribution?: {
    flow?: string;
    uncharged?: boolean;
    steps?: { agent: string; costUsd?: number | null; computeSecs?: number | null; status?: string; credential?: string; supply?: StepSupply; tries?: StepAttempt[] }[];
    /** The prices the work started under (the run's admission snapshot, an
     *  assistant job's start); absent: the live prices. */
    pricing?: PriceSnapshot | null;
    /** FOL-595: the member who pays (the run record's payer), written on
     *  the line. Absent: unattributed. */
    payer?: string | null;
    /** When the run finished, the line's date (workedAt). Absent: now. */
    endedAt?: string | null;
    /** When the run began: the period that pays for it, once its hold is gone. */
    startedAt?: string;
  },
): Promise<LedgerEntry | null> {
  const m = asMeter(meter);
  const pricing = attribution?.pricing ?? null;
  // Waivers and pricing use the run snapshot.
  const waive = await billing().waive(tenant, pricing);
  const claudeOnly = billing().claudeOnlyAt?.(pricing);
  const price = billing().price(m, waive, pricing);
  const charge = price.totalUsd;
  // A plan the account bought covers the compute: priced at nothing above,
  // and what it would have been is kept on the line.
  // Its network too, since 23 Nov 2026 (planNetwork): inside the allowance
  // the balance is not touched at all.
  const unplanned = waive?.plan ? billing().price(m, { ...waive, compute: false, ...(waive.planNetwork ? { network: false } : {}) }, pricing) : null;
  const coveredUsd = unplanned ? micro(unplanned.computeUsd + (waive?.planNetwork ? unplanned.networkUsd : 0)) : 0;
  // A charge of nothing normally writes nothing: a run our own gate refused
  // before its first step should leave no line. But an account whose
  // charges are WAIVED still did the work, and dropping its runs would take
  // them out of the by-flow history too — so the desk that costs the
  // platform the most would be the one it could see least about. Write the
  // line at zero, with the meter and the reason on it.
  if (!(charge > 0) && !attribution?.uncharged && !(waive && (m.tokenCostUsd > 0 || m.steps > 0 || m.computeSecs > 0))) return null;
  // Charged already? One indexed read on the database; the file scan
  // otherwise. The insert repeats the check under the ledger lock.
  if (databaseEnabled() ? await runChargedDb(tenant, runId) : (await readLedgerFile(tenant)).some((e) => e.kind === "run" && e.runId === runId)) return null;
  assertSafeName(runId, "run id");
  if (!databaseEnabled() && fs.existsSync(path.join(accountDir(tenant), "billed", runId))) return null;
  const steps = m.steps > 0 ? m.steps : 0;
  const computeSecs = m.computeSecs > 0 ? micro(m.computeSecs) : 0;
  const netBytes = Math.round(m.netBytes ?? 0);
  const netInBytes = Math.round(m.netInBytes ?? 0);
  const netOutBytes = Math.round(m.netOutBytes ?? 0);
  const entry: LedgerEntry = {
    t: workedAt(attribution?.endedAt),
    kind: "run",
    usd: -charge,
    cost: m.tokenCostUsd > 0 ? micro(m.tokenCostUsd) : 0,
    ...(steps || computeSecs || netBytes
      ? { meter: { steps, computeSecs, ...(netBytes ? { netBytes } : {}), ...(netInBytes ? { netInBytes } : {}), ...(netOutBytes ? { netOutBytes } : {}) } }
      : {}),
    split: { modelUsd: price.modelUsd, computeUsd: price.computeUsd, networkUsd: price.networkUsd, ...(coveredUsd > 0 ? { coveredUsd } : {}) },
    ...(waive
      ? { waived: (["models", "compute", "network"] as const).filter((k) => waive[k] && !(k === "compute" && waive.plan) && !(k === "network" && waive.planNetwork)) }
      : {}),
    workspace,
    runId,
    key: `run:${runId}`,
    ...(pricing ? { pricingVersion: pricing.version } : {}),
    ...(typeof claudeOnly === "boolean" ? { claudeOnly } : {}),
    ...(attribution?.flow ? { flow: attribution.flow } : {}),
    ...(attribution?.payer ? { payer: attribution.payer } : {}),
    ...(attribution?.steps?.length
      ? (() => {
          const agents = attributeToAgents(attribution.steps, charge, pricing);
          return Object.keys(agents).length ? { agents } : {};
        })()
      : {}),
  };
  // The whole of it drawn as the run was admitted: on both kinds of credit.
  const write = billing().appendCharge;
  const landed = write ? await write(tenant, entry, { startedAt: attribution?.startedAt }) : (await append(tenant, entry)) ? entry : null;
  if (landed && !databaseEnabled()) {
    // Preserve the historical receipt even if an operator later rotates the ledger.
    writeFileWhole(path.join(accountDir(tenant), "billed", runId), runId, true);
  }
  return landed;
}

/**
 * Move an account's file history into the database, once.
 *
 * Called at boot on the worker. Without it an install that gains a database
 * would read a balance of zero for every account while the file sat there
 * full of entries — which for a ledger does not look like a migration, it
 * looks like everyone's money disappearing.
 */
export async function importLedgerToDatabase(tenant: string): Promise<number> {
  if (!databaseEnabled()) return 0;
  const file = ledgerFile(tenant);
  const { inserted, missing } = await backfillLedger(tenant, readLedgerFile(tenant));
  // Lines the book lacks and could not take: the file stays where it is, to
  // be reconciled by a person, and is tried again at the next boot.
  if (missing) return 0; // reported by the backfill; the file stays
  // The file is not the ledger any more: set it aside, with the once-only
  // markers beside it (their keys are the ledger's, already in the table).
  // A second pod booting at once finds the first one's rename done.
  const markers = (() => {
    try {
      return fs.readdirSync(path.join(accountDir(tenant), "once")).length;
    } catch {
      return 0;
    }
  })();
  for (const old of [file, path.join(accountDir(tenant), "once"), path.join(accountDir(tenant), "billed")]) setAside(old);
  if (markers) opsLog("info", "records.imported", { tenant, kind: "once_markers", count: markers });
  return inserted;
}
