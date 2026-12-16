// A run's expected share of the account's money and caps, held from the
// moment it is admitted until it settles.
//
// The funds gate and the budget caps were read-then-admit. Each read the
// ledger, judged the number, and let the run in — and ten webhook runs in
// one second all read $4.99 against a $5/day cap and all passed, because
// none of them had yet written the line the others would have needed to
// see. The exposure hold (FOLDRUN_MAX_RUN_EXPOSURE × jobs in flight) was a
// count of jobs, not a reservation, and counted after the check.
//
// Now admission RESERVES. The run's expected share is written as a row in
// the same transaction as the check, under a per-tenant advisory lock, so
// two workers judging the same account are serialised by the database and
// the second one reads the first one's hold. The expected share is the
// exposure ceiling where the install sets one, else what this flow's last
// runs cost, else nothing — and a reservation of nothing still counts the
// run as one more in flight, which is what the exposure gate needs.
//
// The reservation is bound to the run once its record exists (the id is
// minted after the gate), released when the run's charge lands, and swept
// by the hourly pass if the run ended some other way — a stop, a deletion,
// a driver that died.
//
// Without a database the platform is one process on one box; the same
// gate runs under a per-tenant in-process lock over a small file, which
// closes the race between concurrent enqueues in that process.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { accountDir, listTenants, readRun } from "../../foldrun-core/src/store.ts";
import { windowStartMs, windowName, windowTurnsHint, formatBudget, type Budget } from "../../foldrun-core/src/budget.ts";
import { databaseEnabled, onConnection, tx, txHolding, orm, type Db } from "./db.ts";
import { reservations } from "./schema.ts";
import { windowSpendDb } from "./ledger-db.ts";
import { readLedger } from "./ledger.ts";
import { billing } from "./billing.ts";
import { cloudPayerMark } from "./wallet-only.ts";
import { creditFailure, requireSubscription } from "./entitlement.ts";
import { accountBudget, workspaceBudget, budgetCalendar, workspaceWindowSpendUsd, accountWindowSpendUsd } from "./limits.ts";
import { settingText } from "./settings.ts";

export interface Reservation {
  id: string;
  tenant: string;
  workspace: string;
  flow: string | null;
  runId: string | null;
  usd: number;
  createdAt: string;
  /** FOL-595: the member the run is admitted for (a user id), read from
   *  the database's column only; absent or null: unattributed. Never
   *  written to the file store's reservations.json (served as a file). */
  payer?: string | null;
}

/** How many of a flow's last charges the estimate averages. */
const SAMPLE = 10;

/** What a run is held for when nothing is known of it: one credit. A hold of
 *  nothing would let a burst at $4.99 of a $5 cap admit every run again; a
 *  hold of a cent admits exactly one, which is the point. A hold, never a
 *  charge: a flow whose runs are known to cost less is held at what they
 *  cost (owner LOCK, 3 Dec 2026: no least charge per run). */
const FLOOR_USD = 0.01;

/**
 * What one run of this flow is expected to cost. The exposure ceiling
 * when the install sets one — that is what the operator said a run may
 * run to. Else the mean of this flow's last charges on this workspace,
 * which the ledger carries by name. Else the floor: a flow that has never
 * run has no history to hold against, but it is still one more run in
 * flight, and the next admission must see it.
 */
export async function expectedRunUsd(tenant: string, workspace: string, flow: string | null | undefined, claudeOnly?: boolean): Promise<number> {
  const exposure = Number(settingText("FOLDRUN_MAX_RUN_EXPOSURE"));
  if (Number.isFinite(exposure) && exposure > 0) return exposure;
  if (!flow) return FLOOR_USD;
  // What each run was charged in all: a run settled step by step (FOL-713
  // B3b-3) may have most of it on step lines a boundary booked, and its
  // final line says the whole (`runTotalUsd`) — counted when it ran a step,
  // whatever it cost. Every other line as before: by its charge.
  // What a plan covered counts too (split.coveredUsd, FOL-784): a run whose
  // compute the plan carried was written at nothing, and once plan credit
  // pays Claude only that compute is the top-ups' — a flow known to cost a
  // dollar must not be held at a cent because its history was covered.
  // Only while that rule is on: with it off a covered run costs the wallet
  // nothing, and the older estimate (and a workspace budget's room) stands
  // (Codex review).
  const withCovered = claudeOnly ?? billing().planClaudeOnly?.() === true;
  const covered = (e: { split?: { coveredUsd?: number } }) => (withCovered ? Math.max(0, e.split?.coveredUsd ?? 0) : 0);
  const charges = (await readLedger(tenant))
    .filter((e) => e.kind === "run" && e.workspace === workspace && e.flow === flow && (e.runTotalUsd !== undefined ? (e.meter?.steps ?? 0) > 0 : e.usd < 0 || covered(e) > 0))
    .slice(-SAMPLE)
    .map((e) => (e.runTotalUsd ?? -e.usd) + covered(e));
  if (!charges.length) return FLOOR_USD;
  const mean = Number((charges.reduce((n, v) => n + v, 0) / charges.length).toFixed(6));
  return mean > 0 ? mean : FLOOR_USD;
}

// ------------------------------------------------------------ the file store

const fileOf = (tenant: string) => path.join(accountDir(tenant), "reservations.json");

function readFile(tenant: string): Reservation[] {
  try {
    return JSON.parse(fs.readFileSync(fileOf(tenant), "utf8")) as Reservation[];
  } catch {
    return [];
  }
}

function writeFile(tenant: string, rows: Reservation[]): void {
  fs.mkdirSync(accountDir(tenant), { recursive: true });
  const tmp = `${fileOf(tenant)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2));
  fs.renameSync(tmp, fileOf(tenant));
}

/** One admission at a time per tenant in this process: a promise chain. */
const locks = new Map<string, Promise<unknown>>();
async function withTenantLock<T>(tenant: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(tenant) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(tenant, run.catch(() => {}));
  try {
    return await run;
  } finally {
    if (locks.get(tenant) === run) locks.delete(tenant);
  }
}

// -------------------------------------------------------------- the gate

function refuse(msg: string): never {
  const err = new Error(msg);
  (err as Error & { status: number }).status = 402;
  throw err;
}

/** The cap's rule, unchanged in shape — a run is admitted while the window
 *  is under the cap — with what is HELD counted as spent. This run's own
 *  share is not: "$4.99 of $5 and you may not run" is not what a cap
 *  means, but the second run of a burst reads the first one's hold and
 *  is refused, which is what it does mean. */
function checkBudget(scope: string, budget: Budget | null, spent: number, held: number, where: string): void {
  if (!budget) return;
  if (spent + held < budget.usd) return;
  refuse(
    `${scope} is at its budget — $${spent.toFixed(2)} spent ${windowName(budget.period)}` +
      (held > 0 ? ` and $${held.toFixed(2)} held for runs in flight` : "") +
      ` of ${formatBudget(budget)} (budget: in ${where}; raise it or ${windowTurnsHint(budget.period)})`,
  );
}

/**
 * Admit a run, or refuse it with a 402 — and if admitted, hold its share.
 *
 * Every cap in one place, in one transaction: the account's balance (when
 * billing is enforced), the account's `budget:` and the workspace's. Each
 * is judged against what is spent PLUS what is held for runs already
 * admitted PLUS this run's expected share, and the hold is written before
 * the lock is let go. Returns the reservation id, to bind to the run once
 * its record exists; nothing when the install enforces no money at all
 * and neither file sets a budget, so the self-hoster's path costs nothing.
 */
export async function reserveAdmission(
  tenant: string,
  workspace: string,
  flow: string | null | undefined,
  /** FOL-595: the member the run is for (a user id), written on the hold;
   *  null: unattributed. Changes nothing about what is admitted. */
  payer: string | null = null,
  /** FOL-784: the payer rule of the price snapshot the run is stamped with;
   *  the hold is judged by it, and one admitted under plan-credit-pays-
   *  Claude-only is named so (`rco-`), so it stays the top-ups' after a
   *  rollback (topUpsOnlyHeldUsd). Absent: the rule now. */
  claudeOnly?: boolean,
): Promise<string | null> {
  return reserve(tenant, workspace, flow, payer, claudeOnly).catch((err) => creditFailure(tenant, err, flow ?? undefined));
}

async function reserve(tenant: string, workspace: string, flow: string | null | undefined, payer: string | null, claudeOnly?: boolean): Promise<string | null> {
  const wsBudget = workspaceBudget(tenant, workspace);
  const acBudget = accountBudget(tenant);
  const money = billing().enabled();
  if (!money && !wsBudget && !acBudget) return null;
  // No subscription, no new paid work (23 Nov 2026): refused before any
  // money is read or held, whatever the balance says (entitlement.ts).
  // The run door (FOL-713 B3b-4): a switched account is answered as anyone.
  // The rule resolved once (Codex review): the estimate, the gate and the name read the same.
  // The cloud pays from top-ups (owner, 16 Dec 2026; cloudPayerMark): its
  // run is judged by the top-ups before anything starts, as the Claude-only
  // rule judges compute — whatever a plan's credit says (Codex).
  const cloud = money && cloudPayerMark(tenant).topUpsOnly === true;
  // The caller's snapshot carries the rule (priceSnapshot(tenant) stamps the
  // cloud's): honoured as given, so dispatch and settlement agree (Codex).
  const rule = money ? (claudeOnly ?? (billing().planClaudeOnly?.() === true || cloud)) : false;
  if (money) await requireSubscription(tenant, { fresh: true, door: "run" });
  const expected = await expectedRunUsd(tenant, workspace, flow, rule);
  const id = `${rule ? "rco" : "rsv"}-${crypto.randomBytes(8).toString("hex")}`;
  const row: Reservation = { id, tenant, workspace, flow: flow ?? null, runId: null, usd: expected, createdAt: new Date().toISOString() };

  if (databaseEnabled()) {
    let onPot = false;
    // What the pot's funding reads through the pool, before this admission
    // holds a connection of its own (FOL-713 B3b-4c).
    const facts = money ? await billing().runAdmissionFacts?.(tenant) : undefined;
    await txHolding(async (t, c) => {
      // The account's admissions are serialised here: the second worker
      // waits for the first's hold to be visible before it judges.
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenant}))`);
      // And the lock every model call's plan admission takes (model-gateway
      // planLock), to this transaction's end: a subscriber's extra usage is
      // one limit across calls and runs, and a run's hold must be seen by a
      // call judged after it (23 Nov 2026). Nothing takes this account's
      // admission lock while holding that one, so the order cannot cross.
      if (money) await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"plan-admit:" + tenant}))`);
      const held = await heldDb(tenant, null, t);
      // A switched account's run is funded on the plan pot here, under these
      // locks (FOL-713 B3b-4): the pot's rule decides, and the run is the
      // pot's from here. Any other account: the wallet's gate, as before.
      // Never on the plan pot for the cloud's run: plan credit no longer pays
      // the platform (owner, 16 Dec 2026; S8). The pot is off (its cutover
      // never ran); turning it on needs this revisited (payg plan §0).
      const funded = money && !(cloud && rule) ? (await billing().fundRun?.(t, tenant, id, expected, facts)) ?? false : false;
      const pot = funded !== false;
      if (money && !pot) {
        const balance = await billing().balanceUsd(tenant, t);
        // The wallet's gate reads the account's plan, waiver, switch and
        // month through the ORM: on this transaction's connection, never a
        // second one from the pool while this one and the account's lock are
        // held (db.ts onConnection; 9 Dec 2026, a burst of one account's
        // starts deadlocked a pool of 2 until its connect timeout).
        await onConnection(c, () => billing().assertFunds(tenant, { heldUsd: held.usd, inFlight: held.count, expectedUsd: expected, balance, ...(money && billing().claudeOnlyAt ? { claudeOnly: rule } : {}) }));
      }
      onPot = pot;
      if (acBudget) {
        const since = new Date(windowStartMs(acBudget.period, budgetCalendar(tenant)) ?? 0);
        checkBudget("this account", acBudget, await windowSpendDb(tenant, null, since, t), held.usd, "the account's AGENTS.md");
      }
      if (wsBudget) {
        const since = new Date(windowStartMs(wsBudget.period, budgetCalendar(tenant, workspace)) ?? 0);
        const wsHeld = await heldDb(tenant, workspace, t);
        checkBudget(`workspace ${workspace}`, wsBudget, await windowSpendDb(tenant, workspace, since, t), wsHeld.usd, "its AGENTS.md");
      }
      await t.insert(reservations).values({ id, tenant, workspace, flow: flow ?? null, runId: null, usd: (funded !== false ? Math.max(funded.fundedUsd, expected) : expected).toString(), payer });
    });
    // Known as the pot's only once committed (a refusal after the funding
    // rolled it back).
    if (onPot) potAdmissions.add(id);
    return id;
  }

  return withTenantLock(tenant, async () => {
    const rows = readFile(tenant);
    const heldUsd = rows.reduce((n, r) => n + r.usd, 0);
    if (money) await billing().assertFunds(tenant, { heldUsd, inFlight: rows.length, expectedUsd: expected, balance: await billing().balanceUsd(tenant), ...(billing().claudeOnlyAt ? { claudeOnly: rule } : {}) });
    if (acBudget) checkBudget("this account", acBudget, await accountWindowSpendUsd(tenant, acBudget.period), heldUsd, "the account's AGENTS.md");
    if (wsBudget) {
      const wsHeld = rows.filter((r) => r.workspace === workspace).reduce((n, r) => n + r.usd, 0);
      checkBudget(`workspace ${workspace}`, wsBudget, await workspaceWindowSpendUsd(tenant, workspace, wsBudget.period), wsHeld, "its AGENTS.md");
    }
    writeFile(tenant, [...rows, row]);
    return id;
  });
}

async function heldDb(tenant: string, workspace: string | null, on: Db): Promise<{ usd: number; count: number }> {
  const [r] = await on
    .select({ usd: sql<string>`COALESCE(SUM(${reservations.usd}), 0)::text`, count: sql<string>`count(*)::text` })
    .from(reservations)
    .where(workspace === null ? sql`${reservations.tenant} = ${tenant}` : sql`${reservations.tenant} = ${tenant} AND ${reservations.workspace} = ${workspace}`);
  return { usd: Number(r?.usd ?? 0), count: Number(r?.count ?? 0) };
}

/** Admissions this process funded on the plan pot (FOL-713 B3b-4): the run
 *  made on one records its reservation's id (RunRecord.reservationId), so
 *  recovery can ask about it. */
const potAdmissions = new Set<string>();
/** Whether `id` was admitted on the plan pot by this process (and forgets it). */
export function admittedOnPot(id: string | null): boolean {
  if (!id || !potAdmissions.has(id)) return false;
  potAdmissions.delete(id);
  return true;
}

/** The hourly fence ended this admission before its run was recorded
 *  (FOL-713 B3b-4, r41-P2): the run must not start. */
export class AdmissionExpired extends Error {
  status = 409;
  code = "admission_expired";
  constructor() {
    super("this run's admission expired before it was recorded — nothing was started or charged; start it again");
    this.name = "AdmissionExpired";
  }
}

/** The record exists: the hold is the run's now. A pot admission is bound
 *  under the account's ledger lock, unless the fence ended it first. */
export async function bindReservation(tenant: string, id: string | null, runId: string): Promise<void> {
  if (!id) return;
  const q = orm();
  if (q) {
    if (billing().bindAdmission) {
      await tx(async (t) => bindReservationOn(t, id, runId, tenant));
      return;
    }
    await q.update(reservations).set({ runId }).where(sql`${reservations.id} = ${id}`);
    return;
  }
  await withTenantLock(tenant, async () => {
    writeFile(tenant, readFile(tenant).map((r) => (r.id === id ? { ...r, runId } : r)));
  });
}

/** bindReservation in the caller's transaction (FOL-690: a shared turn's start binds its hold with its record and job). */
export async function bindReservationOn(t: Db, id: string | null, runId: string, tenant?: string): Promise<void> {
  if (!id) return;
  if (billing().bindAdmission) {
    const [row] = tenant ? [{ tenant }] : await t.select({ tenant: reservations.tenant }).from(reservations).where(sql`${reservations.id} = ${id}`);
    const answer = row ? await billing().bindAdmission!(t, row.tenant, id, runId) : "not-pot";
    if (answer === "expired") throw new AdmissionExpired();
    if (answer === "bound") return;
  }
  await t.update(reservations).set({ runId }).where(sql`${reservations.id} = ${id}`);
}

/**
 * A run admitted that no worker ever saw ends (its record could not be
 * written or bound, its snapshot or inputs were gone, dispatch refused it):
 * a pot admission writes its keyed zero line, voids its holds and deletes
 * its row in one transaction (FOL-713 B3b-4); any other lets its hold go as
 * before. `runId` null: the record never existed (or was never bound). A
 * run that recorded an execution is never aborted: its settlement owns it.
 */
export async function abortReservation(tenant: string, id: string | null, runId: string | null, workspace?: string, opts: { claim?: string; potOnly?: boolean; ifExpired?: boolean } = {}): Promise<"aborted" | "released" | "ran" | "bound" | "kept"> {
  if (!id && !runId) return "released";
  if (databaseEnabled() && billing().abortAdmission) {
    const answer = await tx((t) => billing().abortAdmission!(t, tenant, { rsvId: id, runId, workspace: workspace ?? null, claim: opts.claim, ifExpired: opts.ifExpired }));
    // A run a worker may own (a job of it, or an execution) is never ended
    // here: the caller leaves its record alone too.
    if (answer !== "not-pot") return answer;
    // A pot run's question answered "not the pot's" by a lookup that may
    // race a bind: no delete by run id on that word (Codex on B3b-4b, r1).
    if (opts.potOnly) return "kept";
  }
  if (runId) await releaseReservation(tenant, runId);
  if (id) await dropReservation(tenant, id);
  return "released";
}

/** The gate admitted but the record was never written: let the hold go. */
export async function dropReservation(tenant: string, id: string | null): Promise<void> {
  if (!id) return;
  const q = orm();
  if (q) {
    await q.delete(reservations).where(sql`${reservations.id} = ${id} AND ${reservations.tenant} = ${tenant}`);
    return;
  }
  await withTenantLock(tenant, async () => writeFile(tenant, readFile(tenant).filter((r) => r.id !== id)));
}

/** The run settled (or was stopped, or deleted): its hold is over. */
export async function releaseReservation(tenant: string, runId: string): Promise<void> {
  const q = orm();
  if (q) {
    await q.delete(reservations).where(sql`${reservations.runId} = ${runId}`);
    return;
  }
  await withTenantLock(tenant, async () => {
    const rows = readFile(tenant);
    if (rows.some((r) => r.runId === runId)) writeFile(tenant, rows.filter((r) => r.runId !== runId));
  });
}

/** What is held for one account right now — the wallet's "held" figure. */
export async function heldUsd(tenant: string): Promise<{ usd: number; count: number }> {
  const q = orm();
  if (q) return heldDb(tenant, null, q);
  const rows = readFile(tenant);
  return { usd: Number(rows.reduce((n, r) => n + r.usd, 0).toFixed(6)), count: rows.length };
}

/** Every reservation of a tenant. */
export async function listReservations(tenant: string): Promise<Reservation[]> {
  const q = orm();
  if (!q) return readFile(tenant);
  const rows = await q.select().from(reservations).where(sql`${reservations.tenant} = ${tenant}`);
  return rows.map((r) => ({ id: r.id, tenant: r.tenant, workspace: r.workspace, flow: r.flow, runId: r.runId, usd: Number(r.usd), createdAt: r.createdAt.toISOString(), ...(r.payer ? { payer: r.payer } : {}) }));
}

/**
 * Holds whose run is over, or never came to exist: released. The hourly
 * pass calls this per tenant. A hold with no run older than an hour was a
 * gate that admitted and a record that was never written — a crash in
 * between — and it must not hold the account's money forever.
 */
export async function sweepReservations(tenant: string, now = Date.now()): Promise<number> {
  let released = 0;
  for (const r of await listReservations(tenant)) {
    if (r.runId) {
      const run = readRun(tenant, r.workspace, r.runId);
      if (run && run.status !== "completed" && run.status !== "failed") continue;
      // A run whose money is the plan pot's keeps its hold until its final
      // line lands (FOL-713 B3b-3): the hourly redrive settles it, and the
      // settlement lets it go. A check that fails keeps it for the next pass.
      if ((await billing().runOwed?.(tenant, r.runId).catch(() => true)) === true) continue;
      await releaseReservation(tenant, r.runId);
      released++;
    } else if (now - Date.parse(r.createdAt) > (r.id.startsWith("ivl-") ? INTERVAL_SWEEP_MS : 3600_000)) {
      // A pot admission is fenced (FOL-713 B3b-4, r41-P2): under the ledger
      // lock, still unbound, it ends with its void line, its holds void and
      // its row gone, together — a bind that comes later finds the void and
      // its run never starts. Bound meanwhile: it is the run's.
      if (databaseEnabled() && billing().abortAdmission) {
        const answer = await tx((t) => billing().abortAdmission!(t, tenant, { rsvId: r.id, runId: null, workspace: r.workspace }));
        if (answer === "aborted") released++;
        if (answer !== "not-pot") continue;
      }
      await dropReservation(tenant, r.id);
      released++;
    }
  }
  return released;
}

/** For /v1/metrics: what is held across every account. */
export async function reservationTotals(): Promise<{ count: number; usd: number }> {
  const q = orm();
  if (q) {
    const [r] = await q.select({ usd: sql<string>`COALESCE(SUM(${reservations.usd}), 0)::text`, count: sql<string>`count(*)::text` }).from(reservations);
    return { count: Number(r?.count ?? 0), usd: Number(r?.usd ?? 0) };
  }
  let count = 0;
  let usd = 0;
  let tenants: string[] = [];
  try {
    tenants = listTenants();
  } catch {
    return { count, usd };
  }
  for (const t of tenants) for (const r of readFile(t)) { count++; usd += r.usd; }
  return { count, usd: Number(usd.toFixed(6)) };
}

// ------------------------------------------------------ funded intervals

/**
 * Metered work outside a run (FOL-784): an account pod's life, a trigger
 * socket's next slice. Once plan credit pays Claude only, that work is the
 * top-ups', and it is HELD before it is opened or kept: the amount it may
 * cost until it is next asked about is written as a reservation of its own,
 * under the same locks and the same money gate a run's admission takes
 * (billing().assertFunds with `compute`), so a run, a call or another
 * interval judged after it sees it. Asked again with a new amount (the next
 * slice, a pod's age so far plus the next minutes) the row is replaced, and
 * judged with its own old amount out. Refused: the old hold stays — the
 * caller stops the work, settles what it used, and lets go. A crashed
 * holder's row is swept within the hour (sweepReservations: no run).
 *
 * Returns null when held (or nothing is enforced), else the refusal, with
 * its status and code (wallet_only_unfunded) and the way to top up.
 */
export async function holdInterval(
  tenant: string,
  workspace: string,
  key: string,
  usd: number,
  /** ifAbsent: held only if no hold is there yet (a pod being made whose
   *  name a failed listing may have hidden); onTaken: told when this call
   *  wrote the hold. */
  opts: { ifAbsent?: boolean; onTaken?: () => void } = {},
): Promise<{ status: number; code: string; message: string } | null> {
  if (!billing().enabled()) return null;
  const id = intervalId(tenant, key);
  // Compute the operator waived is charged nothing (as a pod's price says):
  // nothing to hold, and a hold from before the waiver goes (Codex review).
  const w = await billing().waive(tenant, null);
  if (w?.compute && !w.plan) {
    await dropReservation(tenant, id);
    return null;
  }
  const amount = Math.max(0, Math.round(usd * 1e6) / 1e6);
  const refusalOf = (err: unknown) => {
    const e = err as { status?: unknown; code?: unknown; message?: unknown };
    // Only a refusal of the money is a refusal; anything else (a database
    // that did not answer) is thrown, and the caller keeps what it has.
    if (typeof e?.status !== "number" || e.status >= 500) throw err;
    return { status: e.status, code: typeof e.code === "string" ? e.code : "payment_required", message: typeof e.message === "string" ? e.message : String(err) };
  };
  if (databaseEnabled()) {
    let refused: { status: number; code: string; message: string } | null = null;
    let taken = false;
    await txHolding(async (t, c) => {
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenant}))`);
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"plan-admit:" + tenant}))`);
      const [old] = await t.select().from(reservations).where(sql`${reservations.id} = ${id} AND ${reservations.tenant} = ${tenant}`);
      if (old && opts.ifAbsent) return;
      await t.delete(reservations).where(sql`${reservations.id} = ${id} AND ${reservations.tenant} = ${tenant}`);
      const held = await heldDb(tenant, null, t);
      const balance = await billing().balanceUsd(tenant, t);
      try {
        await onConnection(c, () => billing().assertFunds(tenant, { heldUsd: held.usd, inFlight: held.count, expectedUsd: amount, balance, compute: true, claudeOnly: true }));
      } catch (err) {
        refused = refusalOf(err);
        // The old hold stays until the caller has stopped the work and its
        // charge has landed (releaseInterval): money already owed is not
        // free for another admission meanwhile (Codex review).
        if (old) await t.insert(reservations).values(old);
        return;
      }
      await t.insert(reservations).values({ id, tenant, workspace, flow: null, runId: null, usd: amount.toString() });
      taken = true;
    });
    if (taken) opts.onTaken?.();
    return refused;
  }
  return withTenantLock(tenant, async () => {
    // Its old amount out first, as the database's delete does: the money
    // gate reads the holds itself.
    const before = readFile(tenant);
    if (opts.ifAbsent && before.some((r) => r.id === id)) return null;
    const rows = before.filter((r) => r.id !== id);
    writeFile(tenant, rows);
    const heldUsd = rows.reduce((n, r) => n + r.usd, 0);
    try {
      await billing().assertFunds(tenant, { heldUsd, inFlight: rows.length, expectedUsd: amount, balance: await billing().balanceUsd(tenant), compute: true, claudeOnly: true });
    } catch (err) {
      // Refused or not, the old hold stays until releaseInterval.
      writeFile(tenant, before);
      return refusalOf(err);
    }
    writeFile(tenant, [...rows, { id, tenant, workspace, flow: null, runId: null, usd: amount, createdAt: new Date().toISOString() }]);
    opts.onTaken?.();
    return null;
  });
}

/** The interval's work has stopped and what it used is on the ledger: its hold goes. */
export async function releaseInterval(tenant: string, key: string): Promise<void> {
  await dropReservation(tenant, intervalId(tenant, key));
}

/** The row id an interval is held under: one per key, so asking again replaces it. */
export function intervalId(tenant: string, key: string): string {
  // The account in it too: a pod's name is not unique across accounts (Codex review).
  return `ivl-${crypto.createHash("sha256").update(`${tenant}\0${key}`).digest("hex").slice(0, 24)}`;
}

/** What funded intervals and runs admitted under plan-credit-pays-Claude-
 *  only hold (FOL-784: `ivl-`, `rco-`): always the top-ups' — counted as
 *  theirs even after the switch goes off, until each is let go (Codex
 *  review: a rollback must not hand their dollars back to the plan credit). */
export async function topUpsOnlyHeldUsd(tenant: string): Promise<number> {
  const q = orm();
  if (q) {
    const r = await q.execute(sql`SELECT COALESCE(SUM(usd), 0)::text AS held FROM reservations WHERE tenant = ${tenant} AND (id LIKE 'ivl-%' OR id LIKE 'rco-%')`);
    return Number((r.rows as { held: string }[])[0]?.held ?? 0);
  }
  return Number(readFile(tenant).filter((r) => r.id.startsWith("ivl-") || r.id.startsWith("rco-")).reduce((n, r) => n + r.usd, 0).toFixed(6));
}

/** A funded interval no holder asked about for this long is a crashed
 *  holder's (FOL-784): pools and sockets ask again within minutes, and a
 *  one-off pod (a step's browse pod, a warm build) keeps its hold for as
 *  long as it lives, which a step's own limit (8 h at most) bounds. */
const INTERVAL_SWEEP_MS = 24 * 3600_000;
