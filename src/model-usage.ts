// The record of every call made on the platform's model keys ("foldrun's
// models"), and the daily cap that reads it.
//
// The model gateway (model-gateway.ts) writes a row BEFORE it forwards a
// call — `open`, holding the call's estimate — and closes it with what the
// provider reported. So:
//   - a crash or a cut stream still leaves the call charged (at its
//     estimate), never free;
//   - the cap sums settled costs and open estimates together under the
//     account's own advisory lock, so twenty calls at once cannot all pass
//     a cap with room for one. What can overshoot is only what a call
//     reports past its own estimate, and the estimate holds its max_tokens.
//
// Rows are settled into the ledger by id (model-settle in the hosted build);
// nothing here charges money.
//
// Without a database (tests, a self-host) the rows live in one file under
// the data root, serialised in this process.

import { billing } from "./billing.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import type { ServedRoute } from "../../foldrun-core/src/platform.ts";
import { databaseEnabled, ormRequired, tx, type Db } from "./db.ts";
import { modelUsage } from "./schema.ts";

/** Dollars as a person reads them: cents, or more places under a cent
 *  (a $0.004 cap read "$0.00 of $0.00"). */
const usdText = (n: number) => `$${n === 0 || n >= 0.01 ? n.toFixed(2) : n.toFixed(4)}`;

// Owner, 16 Dec 2026: "Errored/canceled/expired are not billed."
// A server tool can succeed before a later model round refuses the request.
export const batchMeterAttempt = new AsyncLocalStorage<string | undefined>();

export type UsageKind = "run" | "grade" | "judge" | "draft" | "assistant" | "coding";

export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelUsageRow {
  /** Who served it (schema.ts route). */
  route?: ServedRoute;
  id: string;
  tenant: string;
  day: string;
  kind: UsageKind;
  runId: string | null;
  step: number | null;
  job: string | null;
  /** FOL-168: the end customer the call was for, when one was named. */
  customer?: string | null;
  provider: string;
  model: string;
  speed?: "fast";
  tokens: UsageTokens;
  costUsd: number;
  status: "open" | "closed" | "estimated";
  priceVersion: number;
  createdAt: string;
  closedAt: string | null;
  settledKey: string | null;
  /** When it was claimed for its ledger line. */
  settledAt?: string | null;
  /** Last sign of life of a call still streaming (touchCall); ages an open row. */
  lastSeenAt?: string | null;
  /** The margin in force when it was held: charged at costUsd × margin.
   *  Null on rows from before 10 Nov 2026 (charged at the margin when settled). */
  margin?: number | null;
  /** A plan stood behind the call when it was admitted (see schema.ts). */
  covered?: boolean;
  /** When settlement added it to the plan's counted sums. */
  coveredCountedAt?: string | null;
  /** Why its payer was chosen at admission (schema.ts payerReason). */
  payerReason?: string | null;
  /** Billed at this, not the hold, if it closes with no usage (schema.ts estimateUsd). */
  estimateUsd?: number | null;
  /** FOL-595: the member who pays for the call (a user id); absent or
   *  null: unattributed. Not payerReason (plan or wallet). */
  payer?: string | null;
  /** FOL-660: the run step that made it (its meterId, schema.ts meter). */
  meter?: string | null;
  /** The subscription period whose credits pay for it (schema.ts subPeriod). */
  subPeriod?: string;
}

export interface OpenCall {
  tenant: string;
  kind: UsageKind;
  runId?: string | null;
  step?: number | null;
  job?: string | null;
  provider: string;
  model: string;
  speed?: "fast";
  estimateUsd: number;
  priceVersion: number;
  /** The margin in force now (what a dollar of the price list is charged
   *  as), kept on the row so a later margin change re-prices nothing. */
  margin?: number;
  /** The margin in force now, for rows from before margins were kept (null
   *  margin) when a missing counter is filled: never this call's own, which
   *  is 1 for a covered call or a tool (FOL-590, Codex review). */
  legacyMargin?: number;
  /** A plan the account bought stands behind this call (billing().planCover). */
  covered?: boolean;
  /** The job's own limits (a gateway key's), in dollars CHARGED: held on
   *  the key's own counters (model_spend) in the same transaction as the
   *  account's day, each call at its own margin, so calls at once cannot
   *  pass them together. */
  jobLimits?: { capUsd: number | null; dailyUsd: number | null; walletUsd?: number };
  /** Why the payer is who it is (schema.ts payerReason). */
  payerReason?: string;
  /** What it is billed at when no usage comes back, when the hold
   *  (`estimateUsd`) is above it — an account key's wallet bound (FOL-208). */
  billingEstimateUsd?: number;
  /** FOL-168: the end customer the call is for (a run's, a gateway call's),
   *  and that customer's daily limit in dollars CHARGED — held on its own
   *  counter in the same transaction, null for none. */
  customer?: string | null;
  customerDailyUsd?: number | null;
  /** FOL-595: the member who pays (a user id) — a run's payer, or the
   *  person behind a `foldrun login` key; null: unattributed. Recorded on
   *  the row; it changes nothing about what is held or refused. */
  payer?: string | null;
  /** FOL-660: the run step's meter id, from its lease (schema.ts meter):
   *  which step made the call. Recorded only; nothing is held by it. */
  meter?: string | null;
  /** The subscription period whose credits pay (schema.ts subPeriod); with
   *  `covered` only. */
  subPeriod?: string;
}

export type Reserved = { ok: true; id: string } | { ok: false; /** The organization's own daily amount, not the key's. */ organization?: true; reason: string; spentUsd: number; capUsd: number };

export const dayOf = (at: Date) => at.toISOString().slice(0, 10);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const ZERO: UsageTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Hold one call's estimate against the account's day, or refuse it when
 *  the cap (USD; 0 = none) has no room for it. */
export async function reserveCall(call: OpenCall, capUsd: number, now = new Date()): Promise<Reserved> {
  const id = `mu_${crypto.randomBytes(12).toString("hex")}`;
  const day = dayOf(now);
  const billingEstimate = call.billingEstimateUsd !== undefined && call.billingEstimateUsd < call.estimateUsd ? round6(call.billingEstimateUsd) : null;
  const row: ModelUsageRow = {
    id,
    tenant: call.tenant,
    day,
    kind: call.kind,
    runId: call.runId ?? null,
    step: call.step ?? null,
    job: call.job ?? null,
    customer: call.customer ?? null,
    provider: call.provider,
    model: call.model,
    ...(call.speed ? { speed: call.speed } : {}),
    tokens: { ...ZERO },
    costUsd: round6(call.estimateUsd),
    status: "open",
    priceVersion: call.priceVersion,
    createdAt: now.toISOString(),
    closedAt: null,
    settledKey: null,
    margin: call.margin ?? null,
    ...(call.covered ? { covered: true } : {}),
    ...(call.payerReason ? { payerReason: call.payerReason } : {}),
    ...(billingEstimate !== null ? { estimateUsd: billingEstimate } : {}),
    ...(call.payer ? { payer: call.payer } : {}),
    ...(call.meter ? { meter: call.meter } : {}),
    ...(call.subPeriod ? { subPeriod: call.subPeriod } : {}),
  };
  // What this call is held at, charged.
  const heldCharge = row.costUsd * (call.margin ?? 1);
  const refuse = (spent: number): Reserved => ({
    ok: false,
    spentUsd: round6(spent),
    capUsd,
    organization: true,
    reason: `the daily limit on foldrun's models that foldrun set for this organization is reached (${usdText(spent)} of ${usdText(capUsd)} today). It resets at 00:00 UTC; contact support to raise it`,
  });
  const keyFull = (spent: number, cap: number): Reserved => ({ ok: false, spentUsd: round6(spent), capUsd: cap, reason: "this key's spending limit is too low for this call. Raise it on the API keys page" });
  const keyDayFull = (spent: number, cap: number): Reserved => ({ ok: false, spentUsd: round6(spent), capUsd: cap, reason: "this key's daily limit has no room left for this call. It resets at 00:00 UTC; you can raise it on the API keys page" });
  const customerFull = (spent: number, cap: number): Reserved => ({
    ok: false,
    spentUsd: round6(spent),
    capUsd: cap,
    reason: `customer ${call.customer}'s daily limit on foldrun's models has no room for this call today (${usdText(spent)} of ${usdText(cap)}, UTC; each call is held at the most it could cost) — it resets at 00:00 UTC`,
  });
  const custCap = call.customer && call.customerDailyUsd != null ? call.customerDailyUsd : null;
  // An account key's wallet budget (FOL-208): only for a call the wallet
  // pays — what the plan covers never counts against it.
  const walletCap = call.jobLimits?.walletUsd !== undefined && !call.covered ? call.jobLimits.walletUsd : null;
  const oneWallet = walletCap === 0 && ((await billing().oneWallet?.(call.tenant).catch(() => false)) ?? false);
  const keyWalletFull = (spent: number, cap: number): Reserved => ({
    ok: false,
    spentUsd: round6(spent),
    capUsd: cap,
    reason:
      cap > 0
        ? `this key's credit limit has no room for this call (${usdText(spent)} of ${usdText(cap)} used). Raise it on the API keys page`
        : oneWallet ? "this key may spend only your subscription's credits, and they do not cover this call. Allow top-ups for this key on the API keys page"
        : "this key may not spend credits, and your subscription credit does not cover this call. Allow credits for this key on the API keys page",
  });
  // 0: the plan alone pays — a call it does not cover is refused whatever
  // it would cost, even a hold that rounds to nothing (Codex).
  if (walletCap === 0) return keyWalletFull(0, 0);
  const jobRefusal = (total: number, today: number, wallet: number): Reserved | null => {
    const l = call.jobLimits;
    if (!l) return null;
    if (l.capUsd !== null && total + heldCharge > l.capUsd) return keyFull(total, l.capUsd);
    if (l.dailyUsd !== null && today + heldCharge > l.dailyUsd) return keyDayFull(today, l.dailyUsd);
    if (walletCap !== null && wallet + heldCharge > walletCap) return keyWalletFull(wallet, walletCap);
    return null;
  };
  if (databaseEnabled()) {
    // Running totals (model_spend, 10 Nov 2026): each limit is one
    // conditional UPDATE of its row, in the same transaction as this call's
    // model_usage row — no sum over the day, no lock over the account.
    // Counters are taken in one order (the day, the key, the key's day), so
    // two calls never wait on each other in a circle.
    const margin = call.margin ?? 1;
    const job = call.jobLimits && row.job ? row.job : null;
    const scopes: { scope: string; add: number; cap: number | null; full: (spent: number, cap: number) => Reserved }[] = [
      { scope: `day:${day}`, add: row.costUsd, cap: capUsd > 0 ? capUsd : null, full: (spent) => refuse(spent) },
    ];
    if (job) {
      scopes.push({ scope: `job:${job}`, add: round6(heldCharge), cap: call.jobLimits!.capUsd, full: keyFull });
      scopes.push({ scope: `jobday:${job}:${day}`, add: round6(heldCharge), cap: call.jobLimits!.dailyUsd, full: keyDayFull });
      if (walletCap !== null) scopes.push({ scope: `jobwallet:${job}`, add: round6(heldCharge), cap: walletCap, full: keyWalletFull });
    }
    // The end customer's day (FOL-168), last in the one order. Kept for every
    // call that names a customer — capped only when it has a limit — so a
    // limit turned off and on again finds a counter that never missed a call
    // (Codex review: closes move it either way).
    if (call.customer) scopes.push({ scope: `custday:${call.customer}:${day}`, add: round6(heldCharge), cap: custCap, full: customerFull });
    // A counter not made yet is filled in a transaction of its own
    // (fillCounters), holding no counter row, then the hold is tried again.
    // A guard-cleared counter can go missing again in between; a few rounds
    // settle it, and a call that still finds none is refused, never let by.
    for (let round = 0; ; round++) {
      const got = await holdCall(call.tenant, scopes, async (t, batchAttempt) => {
        await t.insert(modelUsage).values({
          id, batchAttempt,
          tenant: row.tenant,
          day,
          kind: row.kind,
          runId: row.runId,
          step: row.step,
          job: row.job,
          customer: row.customer ?? null,
          provider: row.provider,
          model: row.model,
          ...(row.speed ? { speed: row.speed } : {}),
          costUsd: row.costUsd.toFixed(6),
          status: "open",
          priceVersion: row.priceVersion,
          createdAt: now,
          // A key's hold is taken at a margin, so its row keeps that margin:
          // its close moves the key's counters at the same one (Codex).
          margin: call.margin !== undefined || job || call.customer ? margin.toFixed(6) : null,
          // Pending until this release's settlement moves it (the column's
          // default reads as counted: rows an older release writes are
          // counted by its own settlement, migration 0068).
          ...(call.covered ? { covered: true, coveredCountedAt: null } : {}),
          ...(call.payerReason ? { payerReason: call.payerReason } : {}),
          ...(billingEstimate !== null ? { estimateUsd: billingEstimate.toFixed(6) } : {}),
          ...(call.payer ? { payer: call.payer } : {}),
          ...(call.meter ? { meter: call.meter } : {}),
          ...(call.subPeriod ? { subPeriod: new Date(call.subPeriod) } : {}),
        });
      });
      if (got === "ok") return { ok: true as const, id };
      if (typeof got !== "string") return got;
      if (round >= 3) return { ok: false, spentUsd: 0, capUsd, reason: "foldrun's models: this organization's spend is being recounted — try the call again in a moment" };
      await fillCounters(call.tenant, scopes.map((sc) => sc.scope), day, job, call.legacyMargin ?? margin);
    }
  }
  return fileLocked(() => {
    const rows = readFile();
    const spent = rows.filter((x) => x.tenant === call.tenant && x.day === day).reduce((n, x) => n + x.costUsd, 0);
    if (capUsd > 0 && spent + row.costUsd > capUsd) return refuse(spent);
    if (call.jobLimits && row.job) {
      const mine = rows.filter((x) => x.tenant === call.tenant && x.job === row.job);
      const charged = (x: ModelUsageRow) => x.costUsd * (x.margin ?? call.legacyMargin ?? call.margin ?? 1);
      const refused = jobRefusal(
        mine.reduce((n, x) => n + charged(x), 0),
        mine.filter((x) => x.day === day).reduce((n, x) => n + charged(x), 0),
        mine.filter((x) => x.covered !== true).reduce((n, x) => n + charged(x), 0),
      );
      if (refused) return refused;
    }
    if (custCap !== null) {
      const charged = (x: ModelUsageRow) => x.costUsd * (x.margin ?? call.legacyMargin ?? call.margin ?? 1);
      const today = rows.filter((x) => x.tenant === call.tenant && x.customer === call.customer && x.day === day).reduce((n, x) => n + charged(x), 0);
      if (today + heldCharge > custCap) return customerFull(today, custCap);
      row.margin = call.margin ?? 1;
    }
    rows.push(row);
    writeFile(rows);
    return { ok: true as const, id };
  });
}

/** A sign of life from a call still streaming: the sweep ages an open call
 *  from here. Touches an open, unsettled row only. */
export async function touchCall(id: string, now = new Date()): Promise<void> {
  if (databaseEnabled()) {
    await ormRequired().update(modelUsage).set({ lastSeenAt: now }).where(and(eq(modelUsage.id, id), eq(modelUsage.status, "open"), isNull(modelUsage.settledKey)));
    return;
  }
  await fileLocked(() => {
    const r = readFile();
    const x = r.find((y) => y.id === id && y.status === "open" && y.settledKey === null);
    if (!x) return;
    x.lastSeenAt = now.toISOString();
    writeFile(r);
  });
}

// A fast hold keeps its speed even if abandoned. Only an explicit standard
// reply changes the rate on close, in the same write as the cost.
type Outcome = ({ tokens: UsageTokens; costUsd: number } | { estimated: true; costUsd?: number }) & { speed?: "standard"; route?: ServedRoute };
const closing = new Set<string>();
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
/** Close a call, and if the write fails keep trying until it lands. A
 *  failed close left the row open, and an open row is charged at its
 *  worst-case estimate once the sweep reaches it: a call the provider
 *  refused (free) paid for. The first attempt is awaited; a failure is
 *  retried in the background, backing off to `maxDelayMs`, until it lands or
 *  `giveUpMs` has passed (kept under the sweep's age, so a row is never
 *  both retried and swept). Resolves once the first attempt is made;
 *  `retrying` (when a background loop was started) resolves to whether it
 *  landed. `now` and `sleep` are injected by tests (FOL-721): a test on the
 *  real clock counted retries inside a 60 ms window and failed on a loaded
 *  laptop whose timers fired late. */
export async function closeUntilLanded(
  id: string,
  outcome: Outcome,
  opts: { firstDelayMs?: number; maxDelayMs?: number; giveUpMs?: number; close?: typeof closeCall; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ landed: boolean; retrying?: Promise<boolean> }> {
  const close = opts.close ?? closeCall;
  try {
    await close(id, outcome);
    return { landed: true };
  } catch (err) {
    opsError("gateway.close_retrying", err);
  }
  if (closing.has(id)) return { landed: false };
  const { firstDelayMs = 2_000, maxDelayMs = 60_000, giveUpMs = 10 * 60_000, now = Date.now, sleep = realSleep } = opts;
  const until = now() + giveUpMs;
  closing.add(id);
  const retrying = (async () => {
    let delay = firstDelayMs;
    try {
      while (now() < until) {
        await sleep(delay);
        try {
          await close(id, outcome);
          return true;
        } catch {
          delay = Math.min(delay * 2, maxDelayMs);
        }
      }
      opsError("gateway.close_gave_up", new Error("close never landed; the sweep settles the call at its estimate"));
      return false;
    } catch {
      return false;
    } finally {
      closing.delete(id);
    }
  })();
  return { landed: false, retrying };
}

/** Close a call with what it cost. `estimated` when no usage came back:
 *  the estimate it held stands as the charge. */
export async function closeCall(id: string, outcome: Outcome, now = new Date(), opts: CloseOpts = {}): Promise<void> {
  if (databaseEnabled()) {
    await closeCallDb(id, outcome, now, opts);
    return;
  }
  await fileLocked(() => {
    const rows = readFile();
    // A row already charged is final: a call that closes after its estimate
    // was settled does not move the cost the ledger holds (Codex review).
    const r = rows.find((x) => x.id === id && x.status === "open" && x.settledKey === null);
    if (!r) return;
    r.closedAt = now.toISOString();
    if (outcome.speed === "standard") delete r.speed;
    if (outcome.route) r.route = outcome.route;
    if ("estimated" in outcome) {
      r.status = "estimated";
      if (outcome.costUsd !== undefined && outcome.costUsd < r.costUsd) r.costUsd = round6(outcome.costUsd);
    } else {
      r.status = "closed";
      r.tokens = { ...outcome.tokens };
      r.costUsd = round6(outcome.costUsd);
    }
    writeFile(rows);
  });
}

/** Close the row, and move its counters (model_spend) from the hold to what
 *  it cost, in one transaction: the counter of the day the call was held,
 *  and a gateway key's counters at the row's own margin. A row already
 *  closed or settled changes nothing — the hold stands as the charge. */
async function closeCallDb(id: string, outcome: Outcome, now: Date, opts: CloseOpts = {}): Promise<void> {
  await tx(async (t) => {
    await counting(t);
    const at = now;
    // The sweep's close of an abandoned call: still silent, and still no
    // direct tool call's to settle, re-checked under its row lock.
    const silent = opts.silentBefore ? sql` AND coalesce(CASE WHEN batch_attempt IS NULL THEN last_seen_at ELSE batch_last_seen_at END, created_at) < ${opts.silentBefore} AND NOT EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.hold_id = ${id} AND NOT tc.hold_settled)` : sql``;
    const [r] = (
      // The account's spend lock, shared, in the same statement: closes never
      // wait on each other, but a counter's fill (the same lock, exclusive)
      // waits for this close and reads its cost, so a close's move is never
      // lost to a fill running beside it (Codex).
      await t.execute(sql`SELECT tenant, day, job, customer, provider, model, payer_reason, batch_attempt, batch_billable, batch_outcome, cost_usd::text AS cost, estimate_usd::text AS estimate, margin::text AS margin, coalesce(covered, false) AS covered, pg_advisory_xact_lock_shared(hashtext('model-spend:' || tenant)) AS locked FROM model_usage WHERE id = ${id} AND status = 'open' AND settled_key IS NULL${silent} FOR UPDATE ${opts.skipLocked ? sql`SKIP LOCKED` : sql``}`)
    ).rows as { tenant: string; day: string; job: string | null; customer: string | null; provider: string; model: string; payer_reason: string | null; batch_attempt: string | null; batch_billable: boolean | null; batch_outcome: Outcome | null; cost: string; estimate: string | null; margin: string | null; covered: boolean }[];
    if (!r) return;
    const pendingBatch = r.batch_attempt !== null && r.batch_billable === null;
    if (pendingBatch && opts.silentBefore) return;
    if (r.batch_attempt && !pendingBatch) outcome = r.batch_billable ? r.batch_outcome ?? outcome : { tokens: ZERO, costUsd: 0 };
    if (pendingBatch && outcome.costUsd !== 0) {
      // Keep only this round's measured spend against the key while later rounds run.
      // The funded hold stays refundable until the batch records the outcome.
      const cost = "estimated" in outcome ? Math.min(Number(r.cost), outcome.costUsd ?? Number(r.cost)) : outcome.costUsd;
      const measured = round6(cost);
      await moveHeld(t, r, measured);
      await t.update(modelUsage).set({ batchOutcome: outcome, costUsd: measured.toFixed(6), lastSeenAt: now }).where(eq(modelUsage.id, id));
      return;
    }
    if (r.batch_attempt) await t.update(modelUsage).set({ batchAttempt: null, batchBillable: null, batchOutcome: null }).where(eq(modelUsage.id, id));
    let final: number;
    if ("estimated" in outcome) {
      // No usage came back: billed at the estimate. A hold above it (an
      // account key's wallet bound) gives back the rest; an estimate is
      // never raised over its hold (Codex review, FOL-208). An abandoned
      // call (`atEstimate`) is billed at what its row says it is billed
      // at, as markSettled bills it.
      const asked = outcome.costUsd ?? (opts.atEstimate && r.estimate !== null ? Number(r.estimate) : undefined);
      final = asked !== undefined ? Math.min(round6(asked), Number(r.cost)) : Number(r.cost);
      await t.update(modelUsage).set({ status: "estimated", closedAt: at, costUsd: final.toFixed(6), ...(outcome.speed === "standard" ? { speed: null } : {}), ...(outcome.route ? { route: outcome.route } : {}) }).where(eq(modelUsage.id, id));
    } else {
      final = round6(outcome.costUsd);
      await t
        .update(modelUsage)
        .set({
          status: "closed",
          closedAt: at,
          ...(outcome.speed === "standard" ? { speed: null } : {}),
          ...(outcome.route ? { route: outcome.route } : {}),
          inputTokens: outcome.tokens.input,
          outputTokens: outcome.tokens.output,
          cacheReadTokens: outcome.tokens.cacheRead,
          cacheWriteTokens: outcome.tokens.cacheWrite,
          costUsd: final.toFixed(6),
        })
        .where(eq(modelUsage.id, id));
    }
    await moveHeld(t, r, final);
    return;
  });
}

/** What a close may ask beyond its outcome. `silentBefore`: only a call still
 *  silent since before this instant, re-checked under its row lock (the
 *  sweep's close of an abandoned call). `atEstimate`: an estimated close at
 *  what the row says it is billed at (estimate_usd) when below its hold. */
export type CloseOpts = { silentBefore?: Date; atEstimate?: boolean; skipLocked?: boolean };

type HeldRow = { tenant: string; day: string; job: string | null; customer: string | null; cost: string; margin: string | null; covered: boolean; payer_reason?: string | null };

/** The counter moves that take a row from its hold (`r.cost`) to `final`,
 *  in the counters' one order — the order admission holds them in. */
function heldMoves(r: HeldRow, final: number, move: (scope: string, delta: number) => void): void {
  const delta = round6(final - Number(r.cost));
  if (delta === 0) return;
  // In the counters' one order: the day, the key, the key's day. A key's
  // counters move by the charge rounded at each end, as the hold was. A
  // row held before margins were kept on rows (none open since 10 Nov
  // 2026) leaves the key's counters at its hold: the margin it was valued
  // at is not known here, and the hold is the most it could cost (Codex).
  move(`day:${r.day}`, delta);
  if (r.job && r.margin !== null) {
    const m = Number(r.margin);
    const charged = round6(round6(final * m) - round6(Number(r.cost) * m));
    move(`job:${r.job}`, charged);
    move(`jobday:${r.job}:${r.day}`, charged);
    // An account key's wallet budget: a call the wallet pays. A counter
    // that was never made (any other key) is not there to move.
    if (!r.covered) move(`jobwallet:${r.job}`, charged);
  }
  // The end customer's day (FOL-168), at the margin its hold was taken at.
  if (r.customer && r.margin !== null) {
    const m = Number(r.margin);
    move(`custday:${r.customer}:${r.day}`, round6(round6(final * m) - round6(Number(r.cost) * m)));
  }
}

/** Move one row's counters from its hold to `final` (a close). */
async function moveHeld(t: Db, r: HeldRow, final: number): Promise<void> {
  const moves: [string, number][] = [];
  heldMoves(r, final, (scope, d) => moves.push([scope, d]));
  await addToCounters(t, r.tenant, moves.map(([scope, add]) => ({ scope, add, cap: null })));
}

/** Say this transaction moves the counters itself, so the guard on
 *  model_usage (drizzle/0047) leaves them be. Any other write to the table
 *  clears the account's counters, to be filled again from the rows.
 *
 *  A hold (`tenant` given) also takes the release before this one's
 *  admission lock, SHARED: holds never wait on each other, but an older
 *  pod's sum-and-insert (the same lock, exclusive) waits for them and they
 *  for it, so a rollout cannot admit two calls into one limit's last room
 *  (Codex). Contract step, once no release before v2026.11.10 can run:
 *  drop it. */
async function counting(t: Db, tenant?: string): Promise<void> {
  if (tenant === undefined) await t.execute(sql`SELECT set_config('foldrun.spend_counted', 'on', true)`);
  else await t.execute(sql`SELECT set_config('foldrun.spend_counted', 'on', true), pg_advisory_xact_lock_shared(hashtext(${"model-supply:" + tenant}))`);
}

/** Add to several of an account's counters in one statement, each where its
 *  `cap` (null: none) has room; how many were moved. Every call of a key moves
 *  the same rows, so a round trip fewer with them locked is room for more
 *  calls (25 Dec 2026). The rows are locked in the order given, the counters'
 *  one order, so two calls never wait on each other in a circle. */
async function addToCounters(t: Db, tenant: string, moves: { scope: string; add: number; cap: number | null }[]): Promise<number> {
  if (!moves.length) return 0;
  const list = (v: (string | number | null)[]) => sql.param(v);
  return (await t.execute(sql`
    UPDATE model_spend m SET usd = m.usd + w.add, updated_at = now()
    FROM (SELECT s.scope, v.add, v.cap FROM model_spend s
            JOIN unnest(${list(moves.map((x) => x.scope))}::text[], ${list(moves.map((x) => x.add))}::numeric[], ${list(moves.map((x) => x.cap))}::numeric[])
              WITH ORDINALITY AS v(scope, add, cap, n) ON v.scope = s.scope
          WHERE s.tenant = ${tenant} ORDER BY v.n FOR UPDATE OF s) w
    WHERE m.tenant = ${tenant} AND m.scope = w.scope AND (w.cap IS NULL OR m.usd + w.add <= w.cap)`)).rowCount ?? 0;
}

/** Hold `add` on a counter if it stays within `cap` (null: no cap): "ok",
 *  "missing" (no row yet), or the spend that left no room. Each statement
 *  reads its own snapshot, so a counter another call made between the
 *  UPDATE and the SELECT is tried again, never taken as full (Codex). */
async function holdOn(t: Db, tenant: string, scope: string, add: number, cap: number | null): Promise<"ok" | "missing" | { spent: number }> {
  for (let tries = 0; ; tries++) {
    const up = (await t.execute(sql`UPDATE model_spend SET usd = usd + ${add}, updated_at = now() WHERE tenant = ${tenant} AND scope = ${scope} AND (${cap}::numeric IS NULL OR usd + ${add} <= ${cap}::numeric) RETURNING usd`)).rows;
    if (up.length) return "ok";
    const [cur] = (await t.execute(sql`SELECT usd::text AS usd FROM model_spend WHERE tenant = ${tenant} AND scope = ${scope}`)).rows as { usd: string }[];
    if (!cur) return "missing";
    const spent = Number(cur.usd);
    if ((cap !== null && spent + add > cap) || tries >= 3) return { spent };
  }
}

/** One call's holds and its usage row, in one transaction: "ok"; the
 *  refusal of the first limit with no room (the holds already taken undone
 *  by the rollback); or "missing" when a counter is not made yet. */
async function holdCall(
  tenant: string,
  scopes: { scope: string; add: number; cap: number | null; full: (spent: number, cap: number) => Reserved }[],
  insert: (t: Db, batchAttempt: string | undefined) => Promise<unknown>,
  /** One counter at a time: which of them had no room, or is not made yet. */
  singly = false,
): Promise<"ok" | "missing" | Reserved> {
  try {
    return await tx(async (t) => {
      // Cancellation locks the request before its usage rows. A new hold must
      // wait here before taking ledger or spend locks needed by an in-flight close.
      const batchAttempt = batchMeterAttempt.getStore();
      if (batchAttempt && !await lockLiveBatchAttempt(t, tenant, batchAttempt)) throw new Error("the batch attempt has ended");
      await counting(t, tenant);
      if (!singly && (await addToCounters(t, tenant, scopes)) !== scopes.length) throw new Rollback("singly");
      for (const sc of singly ? scopes : []) {
        const got = await holdOn(t, tenant, sc.scope, sc.add, sc.cap);
        if (got === "missing") throw new Rollback("missing");
        if (got !== "ok") throw new Rollback(sc.full(got.spent, sc.cap ?? 0));
      }
      await insert(t, batchAttempt);
      return "ok" as const;
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
    return err.result === "singly" ? holdCall(tenant, scopes, insert, true) : err.result;
  }
}

/** Thrown out of a transaction to roll it back with an answer. */
class Rollback extends Error {
  readonly result: "missing" | "singly" | Reserved;
  constructor(result: "missing" | "singly" | Reserved) {
    super("rollback");
    this.result = result;
  }
}

/** Hold the running request through admission or artifact publication, ordered against cancellation. */
export async function lockLiveBatchAttempt(t: Db, tenant: string, attempt: string) {
  const live = await t.execute(sql`SELECT 1 FROM message_batch_requests r JOIN message_batches b ON b.id = r.batch_id
    WHERE r.state = 'running' AND r.attempt = ${attempt} AND b.tenant = ${tenant} AND b.expires_at > clock_timestamp() FOR SHARE OF r`);
  return !!live.rowCount;
}

/** Make the counters not made yet from model_usage, in a transaction of
 *  their own under the account's spend lock. The guard on model_usage
 *  (drizzle/0047) takes the same lock for a write the counting code did not
 *  make, so a fill waits for such a write and counts it, and a write after
 *  a fill clears what it filled (Codex). Nothing here waits on a counter
 *  row, so the lock cannot close a circle with a held call. */
async function fillCounters(tenant: string, scopes: string[], day: string, job: string | null, margin: number): Promise<void> {
  await tx(async (t) => {
    await counting(t);
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"model-spend:" + tenant}))`);
    const made = new Set(((await t.execute(sql`SELECT scope FROM model_spend WHERE tenant = ${tenant} AND scope IN (${sql.join(scopes.map((x) => sql`${x}`), sql`, `)})`)).rows as { scope: string }[]).map((r) => r.scope));
    for (const scope of scopes) {
      if (made.has(scope)) continue;
      await t.execute(sql`INSERT INTO model_spend (tenant, scope, usd) SELECT ${tenant}, ${scope}, (${counterSum(tenant, scope, day, job, margin)}) ON CONFLICT DO NOTHING`);
    }
  });
}

/** Move a counter by a close's `delta`. A counter not made yet is left
 *  to its fill: the close holds the account's spend lock shared, so no fill
 *  is running, and the next one waits for this close and reads its cost. */
async function moveCounter(t: Db, tenant: string, scope: string, delta: number): Promise<void> {
  if (delta === 0) return;
  await t.execute(sql`UPDATE model_spend SET usd = usd + ${delta}, updated_at = now() WHERE tenant = ${tenant} AND scope = ${scope}`);
}

/** What a counter holds, summed from model_usage: the account's day at list
 *  price, a key's total and day charged — each row at its own margin
 *  (`margin` for a row from before margins were kept), rounded per row as
 *  its hold was. */
function counterSum(tenant: string, scope: string, day: string, job: string | null, margin: number) {
  // `custday:<customer>:<YYYY-MM-DD>` — the customer is everything between.
  if (scope.startsWith("custday:")) {
    const customer = scope.slice("custday:".length, -(day.length + 1));
    return sql`SELECT coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0) FROM model_usage WHERE tenant = ${tenant} AND customer = ${customer} AND day = ${day}`;
  }
  if (scope.startsWith("jobwallet:")) {
    return sql`SELECT coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0) FROM model_usage WHERE tenant = ${tenant} AND job = ${job} AND coalesce(covered, false) = false`;
  }
  return scope.startsWith("day:")
    ? sql`SELECT coalesce(sum(cost_usd), 0) FROM model_usage WHERE tenant = ${tenant} AND day = ${day}`
    : scope.startsWith("jobday:")
      ? sql`SELECT coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0) FROM model_usage WHERE tenant = ${tenant} AND job = ${job} AND day = ${day}`
      : sql`SELECT coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0) FROM model_usage WHERE tenant = ${tenant} AND job = ${job}`;
}

/** FOL-168: what each end customer's calls were CHARGED (a call still
 *  running is not counted until it ends, FOL-587) over the last `days` UTC days, today's apart — newest-spending
 *  first. Each row at the margin it was held at, else `margin`. */
export async function spendByCustomer(tenant: string, days: number, margin = 1, now = new Date()): Promise<{ customer: string; chargedUsd: number; todayUsd: number; calls: number }[]> {
  const today = dayOf(now);
  const since = dayOf(new Date(now.getTime() - (Math.max(1, days) - 1) * 86_400_000));
  if (databaseEnabled()) {
    const rows = (
      await ormRequired().execute(
        sql`SELECT customer, coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0)::text AS charged, coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)) FILTER (WHERE day = ${today}), 0)::text AS today, count(*)::int AS calls FROM model_usage WHERE tenant = ${tenant} AND customer IS NOT NULL AND status <> 'open' AND day >= ${since} GROUP BY customer ORDER BY coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0) DESC, customer LIMIT 500`,
      )
    ).rows as { customer: string; charged: string; today: string; calls: number }[];
    return rows.map((r) => ({ customer: r.customer, chargedUsd: round6(Number(r.charged)), todayUsd: round6(Number(r.today)), calls: Number(r.calls) }));
  }
  const by = new Map<string, { customer: string; chargedUsd: number; todayUsd: number; calls: number }>();
  for (const x of readFile()) {
    if (x.tenant !== tenant || !x.customer || x.status === "open" || x.day < since) continue;
    const c = x.costUsd * (x.margin ?? margin);
    const cur = by.get(x.customer) ?? { customer: x.customer, chargedUsd: 0, todayUsd: 0, calls: 0 };
    cur.chargedUsd += c;
    if (x.day === today) cur.todayUsd += c;
    cur.calls++;
    by.set(x.customer, cur);
  }
  return [...by.values()].map((v) => ({ ...v, chargedUsd: round6(v.chargedUsd), todayUsd: round6(v.todayUsd) })).sort((a, b) => b.chargedUsd - a.chargedUsd).slice(0, 500);
}

/** One row of what the LLM gateway did for an account: per key and UTC day
 *  (the operator console's Gateway pages, 13 Nov 2026). Gateway calls are the
 *  `coding` kind, their job `gateway:<key id>`. */
export interface GatewayUsageRow {
  tenant: string;
  /** The key's id (the job without its `gateway:`). */
  key: string;
  day: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** What the price list says the calls cost. */
  costUsd: number;
  /** What the account was charged: cost × the margin each call was held at. */
  chargedUsd: number;
  /** Calls whose usage never came back, charged at the estimate. */
  estimated: number;
  /** Calls still open (in flight, or a stream that never closed). */
  open: number;
  lastAt: string;
}

/** What the gateway did over the last `days` UTC days, for one account or
 *  all, newest day first. Bounded: at most 5,000 rows. */
export async function gatewayUsage(opts: { days: number; tenant?: string; margin?: number }, now = new Date()): Promise<GatewayUsageRow[]> {
  const margin = opts.margin ?? 1;
  const since = dayOf(new Date(now.getTime() - (Math.max(1, opts.days) - 1) * 86_400_000));
  if (databaseEnabled()) {
    const rows = (
      await ormRequired().execute(
        sql`SELECT tenant, substr(job, 9) AS key, day, count(*)::int AS calls,
              coalesce(sum(input_tokens), 0)::bigint::text AS input, coalesce(sum(output_tokens), 0)::bigint::text AS output,
              coalesce(sum(cache_read_tokens), 0)::bigint::text AS cache_read,
              coalesce(sum(cost_usd), 0)::text AS cost,
              coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0)::text AS charged,
              count(*) FILTER (WHERE status = 'estimated')::int AS estimated,
              count(*) FILTER (WHERE status = 'open')::int AS open,
              max(created_at) AS last_at
            FROM model_usage
            WHERE kind = 'coding' AND job LIKE 'gateway:%' AND day >= ${since} ${opts.tenant ? sql`AND tenant = ${opts.tenant}` : sql``}
            GROUP BY tenant, job, day
            ORDER BY day DESC, tenant, job
            LIMIT 5000`,
      )
    ).rows as { tenant: string; key: string; day: string; calls: number; input: string; output: string; cache_read: string; cost: string; charged: string; estimated: number; open: number; last_at: Date | string }[];
    return rows.map((r) => ({
      tenant: r.tenant,
      key: r.key,
      day: r.day,
      calls: Number(r.calls),
      inputTokens: Number(r.input),
      outputTokens: Number(r.output),
      cacheReadTokens: Number(r.cache_read),
      costUsd: round6(Number(r.cost)),
      chargedUsd: round6(Number(r.charged)),
      estimated: Number(r.estimated),
      open: Number(r.open),
      lastAt: new Date(r.last_at).toISOString(),
    }));
  }
  const by = new Map<string, GatewayUsageRow>();
  for (const x of readFile()) {
    if (x.kind !== "coding" || !x.job?.startsWith("gateway:") || x.day < since || (opts.tenant && x.tenant !== opts.tenant)) continue;
    const id = `${x.tenant}\u0000${x.job}\u0000${x.day}`;
    const cur = by.get(id) ?? { tenant: x.tenant, key: x.job.slice(8), day: x.day, calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, chargedUsd: 0, estimated: 0, open: 0, lastAt: x.createdAt };
    cur.calls++;
    cur.inputTokens += x.tokens.input;
    cur.outputTokens += x.tokens.output;
    cur.cacheReadTokens += x.tokens.cacheRead;
    cur.costUsd += x.costUsd;
    // Each call rounded first, as the SQL does, so both stores sum alike.
    cur.chargedUsd += round6(x.costUsd * (x.margin ?? margin));
    if (x.status === "estimated") cur.estimated++;
    if (x.status === "open") cur.open++;
    if (x.createdAt > cur.lastAt) cur.lastAt = x.createdAt;
    by.set(id, cur);
  }
  return [...by.values()]
    .map((v) => ({ ...v, costUsd: round6(v.costUsd), chargedUsd: round6(v.chargedUsd) }))
    .sort((a, b) => b.day.localeCompare(a.day) || a.tenant.localeCompare(b.tenant) || a.key.localeCompare(b.key))
    .slice(0, 5000);
}

/** What the account's calls cost today (UTC), open estimates included. */
export async function spentToday(tenant: string, now = new Date()): Promise<number> {
  const day = dayOf(now);
  if (databaseEnabled()) {
    const [r] = (await ormRequired().execute(sql`SELECT coalesce(sum(cost_usd), 0)::text AS s FROM model_usage WHERE tenant = ${tenant} AND day = ${day}`)).rows as { s: string }[];
    return round6(Number(r?.s ?? 0));
  }
  return round6(readFile().filter((x) => x.tenant === tenant && x.day === day).reduce((n, x) => n + x.costUsd, 0));
}

/** What one job's calls were CHARGED (open estimates included): all time,
 *  or one UTC day — each row at the margin it was held at; a row from before
 *  margins were kept, at `margin` (pass the one in force now). The gateway's
 *  keys are jobs — `gateway:<key id>` — so this is a key's spend against its
 *  limits. `margin` 1 gives the price list's cost for such rows.
 *  `finished`: calls that have ended only (closed, or at their estimate),
 *  never an open call's hold — what a person is shown as spent, so the
 *  number only goes up (FOL-588). A limit is checked in reserveCall, which
 *  counts holds; this never decides one. */
export async function spentByJob(tenant: string, job: string, day?: string, margin = 1, opts: { finished?: boolean } = {}): Promise<number> {
  if (databaseEnabled()) {
    const ended = opts.finished ? sql` AND status <> 'open'` : sql``;
    const [r] = (
      await ormRequired().execute(
        day
          ? sql`SELECT coalesce(sum(cost_usd * coalesce(margin, ${margin})), 0)::text AS s FROM model_usage WHERE tenant = ${tenant} AND job = ${job} AND day = ${day}${ended}`
          : sql`SELECT coalesce(sum(cost_usd * coalesce(margin, ${margin})), 0)::text AS s FROM model_usage WHERE tenant = ${tenant} AND job = ${job}${ended}`,
      )
    ).rows as { s: string }[];
    return round6(Number(r?.s ?? 0));
  }
  return round6(readFile().filter((x) => x.tenant === tenant && x.job === job && (!day || x.day === day) && (!opts.finished || x.status !== "open")).reduce((n, x) => n + x.costUsd * (x.margin ?? margin), 0));
}

/** What a job's wallet-paid calls were CHARGED (an account key's wallet
 *  budget, FOL-208): every call the plan did not cover. `finished` as for
 *  spentByJob: ended calls only, for what a person is shown (FOL-588). */
export async function walletSpentByJob(tenant: string, job: string, margin = 1, opts: { finished?: boolean } = {}): Promise<number> {
  if (databaseEnabled()) {
    const ended = opts.finished ? sql` AND status <> 'open'` : sql``;
    const [r] = (
      await ormRequired().execute(
        // Each row rounded as its counter holds it (counterSum), then summed.
        sql`SELECT coalesce(sum(round(cost_usd * coalesce(margin, ${margin}::numeric), 6)), 0)::text AS s FROM model_usage WHERE tenant = ${tenant} AND job = ${job} AND coalesce(covered, false) = false${ended}`,
      )
    ).rows as { s: string }[];
    return round6(Number(r?.s ?? 0));
  }
  return round6(readFile().filter((x) => x.tenant === tenant && x.job === job && x.covered !== true && (!opts.finished || x.status !== "open")).reduce((n, x) => n + round6(x.costUsd * (x.margin ?? margin)), 0));
}

/** The calls one run made (for its charge and the per-step trace). */
export async function callsOfRun(tenant: string, runId: string): Promise<ModelUsageRow[]> {
  if (databaseEnabled()) {
    const rows = await ormRequired().select().from(modelUsage).where(and(eq(modelUsage.tenant, tenant), eq(modelUsage.runId, runId)));
    return rows.map(fromDb);
  }
  return readFileStrict().filter((x) => x.tenant === tenant && x.runId === runId);
}

/** One call as its caller is shown it (6 Dec 2026, owner: "platform shows the cost it needs to be pulled from
 *  platform"): the tokens the provider reported, the provider's list price for them (`listUsd`) and what the
 *  account is charged (`chargedUsd`, the list price × the margin it was held at). */
export interface CallCost {
  payer?: "subscription" | "wallet";
  id: string;
  provider: string;
  model: string;
  speed?: "fast";
  status: "open" | "closed" | "estimated";
  tokens: UsageTokens;
  listUsd: number;
  chargedUsd: number;
  createdAt: string;
}

/** The calls with these ids, of this account only; at most 100. `chargedUsd` is the list price at the margin the call
 *  was held at: koder's price for it, before any charge an operator waived for the account. An id is a random token (mu_…) the gateway hands only to
 *  the caller that made the call (the `foldrun-call-id` header), and a row of another account is never returned. */
export async function callCosts(tenant: string, ids: readonly string[], margin = 1): Promise<CallCost[]> {
  const want = [...new Set(ids.filter((x) => typeof x === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(x)))].slice(0, 100);
  if (!want.length) return [];
  const rows = databaseEnabled()
    ? (await ormRequired().select().from(modelUsage).where(and(eq(modelUsage.tenant, tenant), inArray(modelUsage.id, want)))).map(fromDb)
    : readFile().filter((x) => x.tenant === tenant && want.includes(x.id));
  return rows.map((x) => ({
    id: x.id,
    provider: x.provider,
    model: x.model,
    ...(x.speed ? { speed: x.speed } : {}),
    status: x.status,
    tokens: x.tokens,
    ...(x.status !== "open" && x.costUsd > 0 ? { payer: x.covered ? "subscription" as const : "wallet" as const } : {}),
    listUsd: round6(x.costUsd),
    chargedUsd: round6(x.costUsd * (x.margin ?? margin)),
    createdAt: x.createdAt,
  }));
}

/** One finished call of a run, as much as its money needs (FOL-660). */
export interface RunCallMoney {
  createdAt?: string;
  /** Requested for attributing subscription premiums to eligible steps. */
  provider?: string;
  model?: string;
  runId: string;
  /** The step that made it (its meterId), null when the row does not say. */
  meter: string | null;
  /** The settlement key that claimed it (its ledger line's `key`), or null. */
  settledKey: string | null;
  covered: boolean;
  costUsd: number;
  /** The margin it was held at; null on rows from before 10 Nov 2026. */
  margin: number | null;
}

/** The finished calls (closed, or closed at the estimate) of one or more
 *  runs, for what they cost and which step made them (FOL-660). A call
 *  still open is left out: what a person is shown counts what has ended,
 *  and an open row holds its worst case (FOL-588). One query. A store that
 *  cannot be read throws: the caller falls back to the steps' own figures. */
export async function runCallRows(tenant: string, runIds: readonly string[], includeModel = false): Promise<RunCallMoney[]> {
  return runCallRowsFor(new Map([[tenant, runIds]]), includeModel);
}

/** One page may include runs moved from several original payers. */
export async function runCallRowsFor(groups: ReadonlyMap<string, readonly string[]>, includeModel = false): Promise<RunCallMoney[]> {
  const wanted = [...groups].filter(([, ids]) => ids.length);
  if (!wanted.length) return [];
  const pick = (x: { createdAt: Date | string; provider: string; model: string; runId: string | null; meter?: string | null; settledKey: string | null; covered?: boolean | null; costUsd: number; margin?: number | null }): RunCallMoney => ({
    ...(includeModel ? { provider: x.provider, model: x.model } : {}),
    runId: x.runId as string,
    createdAt: new Date(x.createdAt).toISOString(),
    meter: x.meter ?? null,
    settledKey: x.settledKey,
    covered: x.covered === true,
    costUsd: x.costUsd,
    margin: x.margin ?? null,
  });
  if (databaseEnabled()) {
    const rows = await ormRequired()
      .select({ createdAt: modelUsage.createdAt, provider: modelUsage.provider, model: modelUsage.model, runId: modelUsage.runId, meter: modelUsage.meter, settledKey: modelUsage.settledKey, covered: modelUsage.covered, costUsd: modelUsage.costUsd, margin: modelUsage.margin })
      .from(modelUsage)
      .where(and(or(...wanted.map(([tenant, ids]) => and(eq(modelUsage.tenant, tenant), inArray(modelUsage.runId, [...ids])))), sql`${modelUsage.status} <> 'open'`));
    return rows.map((r) => pick({ ...r, costUsd: Number(r.costUsd), margin: r.margin === null || r.margin === undefined ? null : Number(r.margin) }));
  }
  const want = new Map(wanted.map(([tenant, ids]) => [tenant, new Set(ids)]));
  return readFileStrict().filter((x) => x.runId !== null && want.get(x.tenant)?.has(x.runId) && x.status !== "open").map(pick);
}

/** Who served the calls a run's step made (its meterId): the one that wrote
 *  the most, when more than one did. */
export async function servedRouteOf(tenant: string, runId: string, meter: string): Promise<ServedRoute | null> {
  const n = new Map<ServedRoute, number>();
  const add = (route: string | null | undefined, output: number) => void (route && n.set(route as ServedRoute, (n.get(route as ServedRoute) ?? 0) + output));
  if (databaseEnabled()) {
    const rows = await ormRequired().select({ route: modelUsage.route, output: modelUsage.outputTokens }).from(modelUsage).where(and(eq(modelUsage.tenant, tenant), eq(modelUsage.runId, runId), eq(modelUsage.meter, meter)));
    for (const r of rows) add(r.route, r.output);
  } else for (const x of readFile()) if (x.tenant === tenant && x.runId === runId && x.meter === meter) add(x.route, x.tokens.output);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** Every call an account made on the platform's keys on the UTC days
 *  `fromDay` to `toDay` inclusive (YYYY-MM-DD): the Usage page's tokens. */
export async function callsInDays(tenant: string, fromDay: string, toDay: string): Promise<ModelUsageRow[]> {
  if (databaseEnabled()) {
    const rows = await ormRequired().select().from(modelUsage).where(and(eq(modelUsage.tenant, tenant), sql`${modelUsage.day} >= ${fromDay}`, sql`${modelUsage.day} <= ${toDay}`));
    return rows.map(fromDb);
  }
  return readFile().filter((x) => x.tenant === tenant && x.day >= fromDay && x.day <= toDay);
}

const ORG_TURN = 100;
/** Rows no ledger line has charged yet, oldest first. Open rows count once
 *  their last sign of life (touchCall, else their start) is older than
 *  `openAfterMs` — a call that never closed (the proxy died mid-stream) is
 *  charged at its estimate, not forgotten; one still streaming is left
 *  alone however long it runs (FOL-592). Past `limit`, every organization's
 *  oldest ORG_TURN come before anyone's next ones: the calls one of them has
 *  waiting do not keep the others' out of the page. `without`: organizations
 *  left out of it. */
export async function unsettledCalls(limit = 500, openAfterMs = 15 * 60_000, now = Date.now(), without: string[] = []): Promise<ModelUsageRow[]> {
  const cutoff = new Date(now - openAfterMs);
  if (databaseEnabled()) {
    const due = ormRequired()
      .select({ id: modelUsage.id, at: modelUsage.createdAt, turn: sql<number>`(row_number() OVER (PARTITION BY ${modelUsage.tenant} ORDER BY ${modelUsage.createdAt}) - 1) / ${sql.raw(String(ORG_TURN))}`.as("turn") })
      .from(modelUsage)
      // An open code_run hold is code-jobs.ts's to close (from its job's row), never this pass's: left out before the
      // limit, so a backlog of them never fills the page (FOL-303, Codex review).
      // Nor an open hold a direct tool call (FOL-520, tool_calls) still owns: its row settles it from the call's outcome
      // (tool-calls.ts sweepToolCalls). Left out before the limit too, so a backlog of them never stalls the rest (Codex).
      .where(and(isNull(modelUsage.settledKey), isNull(modelUsage.batchAttempt), without.length ? notInArray(modelUsage.tenant, without) : undefined, sql`(${modelUsage.status} <> 'open' OR coalesce(${modelUsage.lastSeenAt}, ${modelUsage.createdAt}) < ${cutoff})`, sql`NOT (${modelUsage.status} = 'open' AND ${modelUsage.provider} = 'foldrun' AND ${modelUsage.model} = 'tool:code_run')`, sql`NOT (${modelUsage.status} = 'open' AND ${modelUsage.provider} = 'foldrun' AND EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.hold_id = ${modelUsage.id} AND NOT tc.hold_settled))`))
      .as("due");
    const page = ormRequired().select({ id: due.id }).from(due).orderBy(due.turn, due.at).limit(limit);
    const rows = await ormRequired().select().from(modelUsage).where(inArray(modelUsage.id, page)).orderBy(modelUsage.createdAt);
    return rows.map(fromDb);
  }
  return readFile()
    .filter((x) => x.settledKey === null && !without.includes(x.tenant) && (x.status !== "open" || Date.parse(x.lastSeenAt ?? x.createdAt) < cutoff.getTime()) && !(x.status === "open" && x.provider === "foldrun" && x.model === "tool:code_run"))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, limit);
}

/** The account's runs that still have a model call no ledger line has
 *  charged (FOL-635): a run's charge is final only once every call it made
 *  is in. An open call counts too — still running, or to be charged at its
 *  estimate. Unsettled rows are few (the settlement runs every five
 *  minutes), so this reads all of them, by model_usage_run_idx. A store it
 *  cannot read throws: nothing reads as settled on a guess. */
export async function runsWithUnsettledCalls(tenant: string): Promise<Set<string>> {
  if (databaseEnabled()) {
    const rows = await ormRequired()
      .selectDistinct({ runId: modelUsage.runId })
      .from(modelUsage)
      .where(and(eq(modelUsage.tenant, tenant), isNotNull(modelUsage.runId), isNull(modelUsage.settledKey)));
    return new Set(rows.flatMap((r) => (r.runId ? [r.runId] : [])));
  }
  let rows: ModelUsageRow[] = [];
  try {
    rows = JSON.parse(fs.readFileSync(file(), "utf8")) as ModelUsageRow[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return new Set(rows.filter((x) => x.tenant === tenant && x.settledKey === null && x.runId).map((x) => x.runId as string));
}

/** An account's calls a plan stood behind that are not in the plan's
 *  counted sums yet, summed by model and by whether they hold tokens —
 *  all of them, however many (Codex review, 20 Nov 2026). Admission weighs
 *  them with the counted ones, so calls in the minutes before a sweep, or
 *  several at once, do not each see the same room. A call leaves here when
 *  settlement has added it to the sums (covered_counted_at), so it counts
 *  once; a sum that failed leaves it here, weighing, for a day. An open
 *  call, or one closed at its estimate, holds the estimate in costUsd and no
 *  tokens (`estimated`). Calls paid in credits (sub_period) are not here:
 *  they weigh their charge, in the period they were held in. */
export interface PendingCovered {
  provider: string;
  model: string;
  estimated: boolean;
  tokens: UsageTokens;
  costUsd: number;
  /** The longest one call's prompt (input + cache read + cache write) in
   *  the group: what picks a per-call prompt card for the sum (FOL-604). */
  maxPrompt?: number;
}
/** `lines`: the prompt lengths where a price list's card changes (Claude
 *  Haiku 5.5's 100,000). Calls are grouped by which side of each line their
 *  own prompt falls on, so a group's calls all share one card and its
 *  longest prompt names it (FOL-604, Codex): never a long call and a short
 *  one priced together. Every line counts: one left out could put a long
 *  call and a short one in one group (Codex). */
export async function pendingCovered(tenant: string, lines: readonly number[] = []): Promise<PendingCovered[]> {
  const cut = [...new Set(lines.filter((l) => Number.isInteger(l) && l > 0))].sort((a, b) => a - b);
  const promptOf = (u: { input: number; cacheRead: number; cacheWrite: number }) => u.input + u.cacheRead + u.cacheWrite;
  if (databaseEnabled()) {
    const prompt = sql`(coalesce(input_tokens, 0) + coalesce(cache_read_tokens, 0) + coalesce(cache_write_tokens, 0))`;
    const band = cut.length ? sql.join(cut.map((l) => sql`(${prompt} > ${l})::int`), sql` + `) : sql`0`;
    const res = await ormRequired().execute(sql`
      SELECT provider, model, estimated,
        coalesce(sum(input_tokens), 0)::float8 AS input, coalesce(sum(output_tokens), 0)::float8 AS output,
        coalesce(sum(cache_read_tokens), 0)::float8 AS cache_read, coalesce(sum(cache_write_tokens), 0)::float8 AS cache_write,
        coalesce(sum(cost_usd), 0)::float8 AS cost,
        coalesce(max(prompt), 0)::float8 AS max_prompt
      FROM (
        SELECT provider, model, (status IN ('open', 'estimated')) AS estimated, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
          ${prompt} AS prompt, ${band} AS band
        FROM model_usage
        WHERE tenant = ${tenant} AND covered = true AND covered_counted_at IS NULL AND sub_period IS NULL
          AND (settled_key IS NULL OR settled_at > now() - interval '1 day')
      ) u
      GROUP BY provider, model, estimated, band`);
    return (res.rows as { provider: string; model: string; estimated: boolean; input: number; output: number; cache_read: number; cache_write: number; cost: number; max_prompt: number }[]).map((r) => ({
      provider: r.provider,
      model: r.model,
      estimated: r.estimated === true,
      tokens: { input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cache_read), cacheWrite: Number(r.cache_write) },
      costUsd: Number(r.cost),
      maxPrompt: Number(r.max_prompt),
    }));
  }
  const dayAgo = Date.now() - 86_400_000;
  const out = new Map<string, PendingCovered>();
  for (const x of readFile()) {
    if (x.tenant !== tenant || x.covered !== true || x.coveredCountedAt || x.subPeriod) continue;
    if (x.settledKey !== null && Date.parse(x.settledAt ?? x.createdAt) <= dayAgo) continue;
    const estimated = x.status === "open" || x.status === "estimated";
    const band = cut.filter((l) => promptOf(x.tokens) > l).length;
    const k = `${x.provider}\u0000${x.model}\u0000${estimated}\u0000${band}`;
    const g = out.get(k) ?? { provider: x.provider, model: x.model, estimated, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, maxPrompt: 0 };
    g.maxPrompt = Math.max(g.maxPrompt ?? 0, promptOf(x.tokens));
    g.tokens = { input: g.tokens.input + x.tokens.input, output: g.tokens.output + x.tokens.output, cacheRead: g.tokens.cacheRead + x.tokens.cacheRead, cacheWrite: g.tokens.cacheWrite + x.tokens.cacheWrite };
    g.costUsd += x.costUsd;
    out.set(k, g);
  }
  return [...out.values()];
}

/** The most prompt tokens one of a key's plan-covered calls on a model left in
 *  the provider's cache, among those closed inside the cache's five minutes.
 *  The most, not the last: a failed call or a small side call caches nothing
 *  and says nothing about the conversation. 0 while another covered call of
 *  the key on that model is open, so one record discounts one call at a time.
 *  Read under the plan lock, and only when a worst-case hold does not fit. */
export async function warmPromptTokens(tenant: string, job: string, provider: string, model: string, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - 5 * 60_000);
  // `day` is when the call was held: one that ran over midnight has the day before's.
  const days = [new Date(now.getTime() - 86_400_000), now].map((d) => d.toISOString().slice(0, 10));
  if (databaseEnabled()) {
    const [row] = await ormRequired()
      .select({
        warm: sql<number>`coalesce(max(${modelUsage.cacheReadTokens} + ${modelUsage.cacheWriteTokens}) FILTER (WHERE ${modelUsage.status} = 'closed' AND ${modelUsage.closedAt} > ${since.toISOString()}::timestamptz), 0)::float8`,
        open: sql<number>`(count(*) FILTER (WHERE ${modelUsage.status} = 'open'))::int`,
      })
      .from(modelUsage)
      .where(and(eq(modelUsage.tenant, tenant), eq(modelUsage.job, job), inArray(modelUsage.day, days), eq(modelUsage.provider, provider), eq(modelUsage.model, model), eq(modelUsage.covered, true)));
    return row && Number(row.open) === 0 ? Number(row.warm) : 0;
  }
  const rows = readFile().filter((r) => r.tenant === tenant && r.job === job && days.includes(r.day) && r.provider === provider && r.model === model && r.covered === true);
  if (rows.some((r) => r.status === "open")) return 0;
  return Math.max(0, ...rows.filter((r) => r.status === "closed" && Date.parse(r.closedAt ?? "") > since.getTime()).map((r) => r.tokens.cacheRead + r.tokens.cacheWrite));
}

/** Settlement keys whose covered calls have a ledger line more than two
 *  minutes old and were never moved into the plan's sums: a move that
 *  failed or could not get its lock. The sweep moves them again (every row
 *  from before the mark existed reads as counted, migration 0068). Every
 *  organization's oldest comes before anyone's next one. */
export async function uncountedCoveredKeys(limit = 200): Promise<{ tenant: string; key: string; onPlan: boolean }[]> {
  if (!databaseEnabled()) return [];
  const res = await ormRequired().execute(sql`
    SELECT u.tenant, u.settled_key AS key, bool_or(coalesce(l.split->>'planMove', '') = 'true') AS on_plan
    FROM model_usage u JOIN ledger l ON l.tenant = u.tenant AND l.key = u.settled_key
    WHERE u.covered = true AND u.covered_counted_at IS NULL AND u.settled_key IS NOT NULL
      AND l.at < now() - interval '2 minutes'
    GROUP BY u.tenant, u.settled_key
    ORDER BY row_number() OVER (PARTITION BY u.tenant ORDER BY min(u.settled_at), u.settled_key), min(u.settled_at)
    LIMIT ${limit}`);
  return (res.rows as { tenant: string; key: string; on_plan: boolean }[]).map((r) => ({ tenant: r.tenant, key: r.key, onPlan: r.on_plan === true }));
}

/** This release is about to write the ledger line for a key: its covered
 *  calls are pending until it moves them into the plan's sums, whoever
 *  wrote them. A row an older gateway wrote during a rollout carries the
 *  column's default (counted), and a claim taken before the upgrade whose
 *  line never landed too — neither was counted by anyone (Codex review,
 *  20 Nov 2026). Only that default is taken back: a mark some worker made
 *  as it moved the call stays, or a second worker on the same key would have
 *  it counted twice (25 Dec 2026). Said on the row itself, so it also holds
 *  when the other's mark lands while this statement waits for the row. */
export async function markCoveredPending(tenant: string, key: string): Promise<void> {
  if (databaseEnabled()) {
    // In a transaction, so its wait for the rows is bounded with the settlement's others (withLockWaits).
    await tx((t) => t
      .update(modelUsage)
      .set({ coveredCountedAt: null })
      .where(and(eq(modelUsage.tenant, tenant), eq(modelUsage.settledKey, key), eq(modelUsage.covered, true), sql`${modelUsage.coveredCountedAt} = '1970-01-01 00:00:00+00'`, sql`NOT EXISTS (SELECT 1 FROM ledger l WHERE l.tenant = ${tenant} AND l.key = ${key})`)));
    return;
  }
  await fileLocked(() => {
    const rows = readFile();
    for (const r of rows) if (r.tenant === tenant && r.settledKey === key && r.covered === true) r.coveredCountedAt = null;
    writeFile(rows);
  });
}

/** The covered calls a settlement key claimed are in the plan's counted
 *  sums now: they stop weighing as pending. */
export async function markCoveredCounted(tenant: string, key: string, t: Pick<ReturnType<typeof ormRequired>, "update"> = ormRequired()): Promise<string[]> {
  // Claims: only rows still pending are marked, and their ids returned —
  // what the caller adds to the sums, so two moves of one key add once.
  if (databaseEnabled()) {
    const got = await t
      .update(modelUsage)
      .set({ coveredCountedAt: sql`now()` })
      .where(and(eq(modelUsage.tenant, tenant), eq(modelUsage.settledKey, key), eq(modelUsage.covered, true), isNull(modelUsage.coveredCountedAt)))
      .returning({ id: modelUsage.id });
    return got.map((r) => r.id);
  }
  return fileLocked(() => {
    const rows = readFile();
    const ids: string[] = [];
    for (const r of rows)
      if (r.tenant === tenant && r.settledKey === key && r.covered === true && !r.coveredCountedAt) {
        r.coveredCountedAt = new Date().toISOString();
        ids.push(r.id);
      }
    writeFile(rows);
    return ids;
  });
}

/** Include the whole settlement when a report cuts across UTC days. */
export async function callsByKeys(tenant: string, keys: string[]): Promise<ModelUsageRow[]> {
  if (!keys.length) return [];
  if (!databaseEnabled()) {
    const wanted = new Set(keys);
    return readFile().filter(x => x.tenant === tenant && x.settledKey && wanted.has(x.settledKey));
  }
  const rows: ModelUsageRow[] = [];
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = await ormRequired().select().from(modelUsage).where(and(eq(modelUsage.tenant, tenant), inArray(modelUsage.settledKey, keys.slice(i, i + 1000))));
    rows.push(...batch.map(fromDb));
  }
  return rows;
}

/** The rows one settlement key claimed: what its ledger line charges. */
export async function callsByKey(tenant: string, key: string): Promise<ModelUsageRow[]> {
  if (databaseEnabled()) {
    const rows = await ormRequired().select().from(modelUsage).where(and(eq(modelUsage.tenant, tenant), eq(modelUsage.settledKey, key)));
    return rows.map(fromDb);
  }
  return readFile().filter((x) => x.tenant === tenant && x.settledKey === key);
}

/** The settlement keys CLAIMED in the last `days` (by claim time, not the
 *  call's age — a backlog is claimed late), by account: what a recovery
 *  pass checks against the ledger. */
export async function recentSettledKeys(days: number, now = Date.now()): Promise<{ tenant: string; key: string }[]> {
  const since = new Date(now - days * 24 * 60 * 60 * 1000);
  if (databaseEnabled()) {
    const res = await ormRequired().execute(
      sql`SELECT DISTINCT tenant, settled_key AS key FROM model_usage WHERE settled_key IS NOT NULL AND coalesce(settled_at, created_at) > ${since}`,
    );
    return res.rows as { tenant: string; key: string }[];
  }
  const seen = new Map<string, { tenant: string; key: string }>();
  for (const r of readFile()) {
    if (r.settledKey && Date.parse(r.settledAt ?? r.createdAt) > since.getTime()) seen.set(`${r.tenant}\u0000${r.settledKey}`, { tenant: r.tenant, key: r.settledKey });
  }
  return [...seen.values()];
}

/** Mark rows charged by one ledger line. Only rows not already settled are
 *  touched, so a second settlement of the same rows changes nothing. A row
 *  still open is frozen at its estimate in the same write ("estimated"): a
 *  close that lands later finds it settled and changes nothing. */
export async function markSettled(ids: string[], key: string): Promise<number> {
  if (ids.length === 0) return 0;
  if (databaseEnabled()) {
    // A call still open is billed at its estimate, never at a wallet bound
    // held above it (FOL-208): its counters move from the hold to the
    // estimate here, as a close would (counting on, so 0047's guard and the
    // settle trigger leave them be), in the order admission holds them —
    // never cleared and refilled, which would take them in no set order
    // (Codex). The spend lock comes first, as in a close, then the rows.
    // One transaction: a sweep's charge sees the whole claim or none.
    return tx(async (t) => {
      await counting(t);
      const lowering = and(inArray(modelUsage.id, ids), isNull(modelUsage.settledKey), isNull(modelUsage.batchAttempt), eq(modelUsage.status, "open"), sql`${modelUsage.estimateUsd} < ${modelUsage.costUsd}`);
      const tenants = (await t.selectDistinct({ tenant: modelUsage.tenant }).from(modelUsage).where(lowering)).map((r) => r.tenant).sort();
      for (const tenant of tenants) await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"model-spend:" + tenant}))`);
      const held = (
        await t.execute(sql`SELECT id, tenant, day, job, customer, cost_usd::text AS cost, estimate_usd::text AS estimate, margin::text AS margin, coalesce(covered, false) AS covered FROM model_usage WHERE id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) AND settled_key IS NULL AND batch_attempt IS NULL AND status = 'open' AND estimate_usd < cost_usd ORDER BY id FOR UPDATE`)
      ).rows as { id: string; tenant: string; day: string; job: string | null; customer: string | null; cost: string; estimate: string; margin: string | null; covered: boolean }[];
      // The batch's counter moves, summed, then made in one order over the
      // whole batch — every day counter, then every key counter — so rows
      // from both sides of midnight never take them crosswise against an
      // admission (Codex).
      const moves = new Map<string, number>();
      const add = (tenant: string, scope: string, d: number) => moves.set(`${tenant}\u0000${scope}`, round6((moves.get(`${tenant}\u0000${scope}`) ?? 0) + d));
      for (const r of held) {
        const final = round6(Number(r.estimate));
        await t.update(modelUsage).set({ costUsd: final.toFixed(6), settledKey: key, settledAt: sql`now()`, status: "estimated", closedAt: sql`coalesce(${modelUsage.closedAt}, now())` }).where(eq(modelUsage.id, r.id));
        heldMoves(r, final, (scope, d) => add(r.tenant, scope, d));
      }
      const rank = (scope: string) => ["day:", "job:", "jobday:", "jobwallet:", "custday:"].findIndex((p) => scope.startsWith(p));
      const ordered = [...moves.entries()].map(([k, d]) => ({ tenant: k.split("\u0000")[0]!, scope: k.split("\u0000")[1]!, d })).sort((a, b) => a.tenant.localeCompare(b.tenant) || rank(a.scope) - rank(b.scope) || a.scope.localeCompare(b.scope));
      for (const m of ordered) await moveCounter(t, m.tenant, m.scope, m.d);
      const lowered = held;
      const res = await t
        .update(modelUsage)
        .set({
          settledKey: key,
          settledAt: sql`now()`,
          status: sql`CASE WHEN ${modelUsage.status} = 'open' THEN 'estimated' ELSE ${modelUsage.status} END`,
          closedAt: sql`coalesce(${modelUsage.closedAt}, now())`,
        })
        .where(and(inArray(modelUsage.id, ids), isNull(modelUsage.settledKey), isNull(modelUsage.batchAttempt)))
        .returning({ id: modelUsage.id });
      return res.length + lowered.length;
    });
  }
  return fileLocked(() => {
    const rows = readFile();
    let n = 0;
    for (const r of rows) {
      if (ids.includes(r.id) && r.settledKey === null) {
        r.settledKey = key;
        r.settledAt = new Date().toISOString();
        if (r.status === "open") {
          r.status = "estimated";
          r.closedAt ??= new Date().toISOString();
          if (typeof r.estimateUsd === "number" && r.estimateUsd < r.costUsd) r.costUsd = r.estimateUsd;
        }
        n++;
      }
    }
    writeFile(rows);
    return n;
  });
}

function fromDb(r: typeof modelUsage.$inferSelect): ModelUsageRow {
  const lastSeenAt = r.batchAttempt ? r.batchLastSeenAt : r.lastSeenAt;
  return {
    id: r.id,
    tenant: r.tenant,
    day: r.day,
    kind: r.kind as UsageKind,
    runId: r.runId,
    step: r.step,
    job: r.job,
    provider: r.provider,
    model: r.model,
    ...(r.speed === "fast" ? { speed: r.speed } : {}),
    tokens: { input: r.inputTokens, output: r.outputTokens, cacheRead: r.cacheReadTokens, cacheWrite: r.cacheWriteTokens },
    costUsd: Number(r.costUsd),
    status: r.status as ModelUsageRow["status"],
    priceVersion: r.priceVersion,
    createdAt: r.createdAt.toISOString(),
    closedAt: r.closedAt ? r.closedAt.toISOString() : null,
    settledKey: r.settledKey,
    settledAt: r.settledAt ? r.settledAt.toISOString() : null,
    ...(lastSeenAt ? { lastSeenAt: lastSeenAt.toISOString() } : {}),
    margin: r.margin === null || r.margin === undefined ? null : Number(r.margin),
    ...(r.covered ? { covered: true, coveredCountedAt: r.coveredCountedAt?.toISOString() ?? null } : {}),
    ...(r.payerReason ? { payerReason: r.payerReason } : {}),
    ...(r.payer ? { payer: r.payer } : {}),
    ...(r.meter ? { meter: r.meter } : {}),
    ...(r.route ? { route: r.route as ServedRoute } : {}),
    ...(r.subPeriod ? { subPeriod: r.subPeriod.toISOString() } : {}),
  };
}

// ------------------------------------------------------------ file store

const file = () => path.join(dataRoot(), ".model-usage.json");

function readFile(): ModelUsageRow[] {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8")) as ModelUsageRow[];
  } catch {
    return [];
  }
}

/** The file store for a reader whose answer is money (FOL-660): no file is
 *  no calls, but a file that cannot be read or parsed throws, so the caller
 *  falls back instead of reading "no calls" as the truth (Codex r3). */
function readFileStrict(): ModelUsageRow[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return JSON.parse(raw) as ModelUsageRow[];
}

function writeFile(rows: ModelUsageRow[]): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rows));
  fs.renameSync(tmp, file());
}

let chain: Promise<unknown> = Promise.resolve();
function fileLocked<T>(fn: () => T): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

/** For tests: forget every row. */
export function resetModelUsageForTests(): void {
  try {
    fs.rmSync(file(), { force: true });
  } catch {}
}
