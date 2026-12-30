// The ledger, in Postgres.
//
// Same entries, same meaning, same append-only discipline — what changes is
// that the balance can be computed inside a transaction. That is the property
// the file could not offer: assertFunds summed a file it had just read, so two
// runs admitted at the same moment could each be judged against the same
// untouched balance and both pass. The queue worked around it by counting
// admitted-but-unsettled jobs; the database makes the workaround unnecessary.
//
// And that ONCE is decided here. A run is one row by (tenant, run_id); every
// other once-only fact — a day's base fee, a pod's session, a plan's grant —
// carries a `key` that names it, and an insert that finds its key already
// there inserts nothing and says so. The file marker under the account
// directory stays as a fast path on one pod; across pods only the index can
// refuse the second write.
//
// The file remains the fallback for an install with no database, and remains
// the thing the backfill reads once. Nothing here deletes it.

import crypto from "node:crypto";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { orm, tx, type Db } from "./db.ts";
import { ledger, type LedgerRow } from "./schema.ts";
import { stampBucket } from "./ledger-line.ts";
import type { LedgerEntry } from "./ledger.ts";

type Cols = { id?: number; landedAt?: Date } & Pick<LedgerRow, "at" | "kind" | "usd" | "cost" | "workspace" | "runId" | "note" | "meter" | "key" | "split" | "flow" | "agents" | "waived" | "carriedUsd" | "reason" | "pricingVersion" | "bucket" | "payer" | "draw" | "pots" | "runTotalUsd" | "executions" | "receipt">;

/** A row as the rest of the code already expects to see it. */
function toEntry(r: Cols): LedgerEntry {
  return {
    t: r.at.toISOString(),
    kind: r.kind as LedgerEntry["kind"],
    // NUMERIC comes back as a string, deliberately — it is exact and Number()
    // is the only place that decision gets made.
    usd: Number(r.usd),
    ...(r.cost === null ? {} : { cost: Number(r.cost) }),
    ...(r.meter ? { meter: r.meter as LedgerEntry["meter"] } : {}),
    ...(r.split ? { split: r.split as LedgerEntry["split"] } : {}),
    ...(r.carriedUsd === null ? {} : { carriedUsd: Number(r.carriedUsd) }),
    ...(r.waived ? { waived: r.waived as LedgerEntry["waived"] } : {}),
    ...(r.workspace ? { workspace: r.workspace } : {}),
    ...(r.runId ? { runId: r.runId } : {}),
    ...(r.flow ? { flow: r.flow } : {}),
    ...(r.agents ? { agents: r.agents as LedgerEntry["agents"] } : {}),
    ...(r.note ? { note: r.note } : {}),
    ...(r.receipt ? { receipt: r.receipt } : {}),
    ...(r.key ? { key: r.key } : {}),
    ...(r.reason ? { reason: r.reason as LedgerEntry["reason"] } : {}),
    ...(r.pricingVersion === null || r.pricingVersion === undefined ? {} : { pricingVersion: Number(r.pricingVersion) }),
    ...(r.bucket === "plan" || r.bucket === "bought" || r.bucket === "any" ? { bucket: r.bucket } : {}),
    ...(r.payer ? { payer: r.payer } : {}),
    ...(r.draw ? { draw: r.draw as LedgerEntry["draw"] } : {}),
    ...(r.pots ? { pots: r.pots as LedgerEntry["pots"] } : {}),
    ...(r.runTotalUsd === null || r.runTotalUsd === undefined ? {} : { runTotalUsd: Number(r.runTotalUsd) }),
    ...(r.executions === null || r.executions === undefined ? {} : { executions: Number(r.executions) }),
    ...(typeof r.id === "number" ? { seq: r.id } : {}),
    ...(r.landedAt ? { landedAt: new Date(r.landedAt).toISOString() } : {}),
  };
}

/**
 * The once-only handle of an entry. Its own `key` when the writer gave it
 * one; otherwise derived from what the line says — kind, instant, run,
 * note — exactly as 0002_ledger_keys derives it for rows written before
 * the column existed. The two derivations MUST agree: that agreement is
 * what makes importing the file history a no-op on every boot after the
 * first, instead of a second copy of every old line.
 */
/** A dollar amount as numeric(…, 6) stores it: the decimal the line is
 *  sent as (the number's shortest form), rounded at six places, halves away
 *  from zero, in decimal arithmetic so float noise cannot move a half. */
export function microDb(n: number): number {
  if (!Number.isFinite(n)) return n;
  let s = Math.abs(n).toString();
  if (s.includes("e")) {
    const [m, e] = s.split("e");
    const [i, f = ""] = m.split(".");
    const digits = i + f;
    const point = i.length + Number(e);
    s = point <= 0 ? `0.${"0".repeat(-point)}${digits}` : point >= digits.length ? digits + "0".repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  const [ip, fp = ""] = s.split(".");
  const f7 = (fp + "0000000").slice(0, 7);
  let units = BigInt(ip + f7.slice(0, 6));
  if (Number(f7[6]) >= 5) units += BigInt(1);
  const r = Number(units) / 1e6;
  return n < 0 && r !== 0 ? -r : r;
}

export function entryKey(entry: LedgerEntry): string {
  if (entry.key) return entry.key;
  if (entry.kind === "run" && entry.runId) return `run:${entry.runId}`;
  const at = new Date(entry.t).toISOString();
  const note = crypto.createHash("md5").update(entry.note ?? "").digest("hex");
  return `row:${entry.kind}:${at}:${entry.runId ?? ""}:${note}`;
}

/**
 * Insert one entry, once. True when the row landed; false when a row with
 * the same run (for a charge) or the same key was already there — and then
 * the caller must not write it to the file either, or the two stores
 * disagree by exactly the double charge this exists to prevent.
 */
export async function appendDb(tenant: string, entry: LedgerEntry, on?: Db, asWritten = false): Promise<boolean> {
  // Every writer takes the account's ledger lock (FOL-713, Codex on B2a): a
  // line written beside a locked writer (a partner top-up) would otherwise
  // land under a snapshot that never saw it. The lock is re-entrant, so a
  // writer that already holds it (appendLocked) passes straight through.
  if (!on) return tx((t) => appendDb(tenant, entry, t, asWritten));
  await lockLedgerDb(tenant, on);
  const q = on;
  // A line from history goes in as it was written: a grant from before the
  // two pots carries no bucket, and that absence is what makes the charges
  // under it replay by the old rule (foldrun-admin credits.ts creditBuckets).
  if (!asWritten) stampBucket(entry);
  const rows = await q
    .insert(ledger)
    .values({
      tenant,
      at: new Date(entry.t),
      kind: entry.kind,
      // numeric wants a string; a number would be re-parsed as a float.
      usd: entry.usd.toString(),
      cost: entry.cost === undefined ? null : entry.cost.toString(),
      workspace: entry.workspace ?? null,
      runId: entry.runId ?? null,
      note: entry.note ?? null,
      meter: entry.meter ?? null,
      key: entryKey(entry),
      receipt: entry.receipt ?? null,
      split: entry.split ?? null,
      flow: entry.flow ?? null,
      agents: entry.agents ?? null,
      waived: entry.waived ?? null,
      carriedUsd: entry.carriedUsd === undefined ? null : entry.carriedUsd.toString(),
      reason: entry.reason ?? null,
      pricingVersion: entry.pricingVersion ?? null,
      bucket: entry.bucket ?? null,
      payer: entry.payer ?? null,
      draw: entry.draw ?? null,
      // A line from history keeps its draw but never its snapshot: the
      // file's pots never saw the lines already here (Codex on B2a, round 3).
      pots: asWritten ? null : (entry.pots ?? null),
      runTotalUsd: entry.runTotalUsd === undefined ? null : entry.runTotalUsd.toString(),
      executions: entry.executions ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: ledger.id });
  return rows.length > 0;
}

export async function readLedgerDb(tenant: string, on?: Db, since?: Date, earlierGroups?: string[]): Promise<LedgerEntry[]> {
  const q = on ?? orm();
  if (!q) return [];
  const rows = await q
    .select({
      at: ledger.at, kind: ledger.kind, usd: ledger.usd, cost: ledger.cost, workspace: ledger.workspace, runId: ledger.runId, note: ledger.note, meter: ledger.meter,
      receipt: ledger.receipt, key: ledger.key, split: ledger.split, flow: ledger.flow, agents: ledger.agents, waived: ledger.waived, carriedUsd: ledger.carriedUsd, reason: ledger.reason, pricingVersion: ledger.pricingVersion, bucket: ledger.bucket, payer: ledger.payer,
      draw: ledger.draw, pots: ledger.pots, id: ledger.id, landedAt: ledger.landedAt, runTotalUsd: ledger.runTotalUsd, executions: ledger.executions,
    })
    .from(ledger)
    .where(and(eq(ledger.tenant, tenant), since && (earlierGroups
      ? and(lt(ledger.at, since), inArray(sql`${ledger.split}->'awaits'->>'closes'`, earlierGroups))
      : gte(ledger.at, since))))
    .orderBy(asc(ledger.at), asc(ledger.id));
  return rows.map(toEntry);
}

/** The account's ledger lock, held to the end of the transaction `on`: one
 *  writer at a time per account (FOL-713), across every pod. */
export async function lockLedgerDb(tenant: string, on: Db): Promise<void> {
  await on.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`ledger:${tenant}`}))`);
}

/** Has this run been charged? The index is the authority; this is the
 *  read that lets a caller skip building the line at all. */
export async function runChargedDb(tenant: string, runId: string, on?: Db): Promise<boolean> {
  const q = on ?? orm();
  if (!q) return false;
  const rows = await q
    .select({ id: ledger.id })
    .from(ledger)
    .where(sql`${ledger.tenant} = ${tenant} AND ${ledger.runId} = ${runId} AND ${ledger.kind} = 'run'`)
    .limit(1);
  return rows.length > 0;
}

/**
 * What was charged for WORK since an instant: negative lines with a
 * workspace (the base fee and storage accruals carry none and are not
 * spend a customer can stop by running less). One workspace, or every
 * one. Runs on the transaction it is handed, so an admission gate reads
 * the same books it is about to write to.
 */
export async function windowSpendDb(tenant: string, workspace: string | null, since: Date, on?: Db): Promise<number> {
  const q = on ?? orm();
  if (!q) return 0;
  const [row] = await q
    // With what a period's credits paid of it (ledger.ts spentUsd).
    .select({ sum: sql<string>`COALESCE(SUM(-${ledger.usd} + COALESCE((${ledger.split}#>>'{covered,modelUsd}')::numeric + (${ledger.split}#>>'{covered,computeUsd}')::numeric + (${ledger.split}#>>'{covered,networkUsd}')::numeric, 0)), 0)::text` })
    .from(ledger)
    .where(
      workspace === null
        ? sql`${ledger.tenant} = ${tenant} AND ${ledger.usd} <= 0 AND ${ledger.workspace} IS NOT NULL AND ${ledger.at} >= ${since}`
        : sql`${ledger.tenant} = ${tenant} AND ${ledger.usd} <= 0 AND ${ledger.workspace} = ${workspace} AND ${ledger.at} >= ${since}`,
    );
  return Number(row?.sum ?? 0);
}

/**
 * Copy a tenant's JSONL history in, once.
 *
 * Idempotent by the table's own unique indexes rather than by a flag we
 * would have to keep correct: re-running inserts nothing. Called at boot on
 * the worker, so an install that gains a database keeps its history instead
 * of appearing to start from zero — which, for a ledger, would read as every
 * customer's balance being wrong.
 */
/** Two stored draws say the same (jsonb need not keep member order). */
const sameDraw = (a: LedgerEntry["draw"] | null | undefined, b: LedgerEntry["draw"] | null | undefined) =>
  !a || !b ? !a === !b : microDb(a.plan) === microDb(b.plan) && microDb(a.bought) === microDb(b.bought);

export async function backfillLedger(tenant: string, fromFile: LedgerEntry[]): Promise<{ inserted: number; missing?: number }> {
  if (!orm() || fromFile.length === 0) return { inserted: 0 };
  // Pots are a database book's alone (the pot rule needs one): a file that
  // carries snapshots is not history this code wrote — a person looks.
  if (fromFile.some((e) => e.pots)) {
    opsLog("error", "records.import_gap", { tenant, reason: "pot_snapshots", lines: fromFile.length });
    return { inserted: 0, missing: fromFile.length };
  }
  // One transaction under the account's ledger lock (FOL-713). Before the
  // book carries pot snapshots, what the file has and the book lacks is
  // copied in (as since the database came, the old replay by date reads
  // it). Once it carries them, nothing is copied (a line placed after rows
  // it predates could fund or expire the wrong pot, Codex on B2a rounds
  // 4–9). Either way every file line must then be a row of its own saying
  // the same thing, or the copy is rolled back whole, the gap reported and
  // the file kept for a person.
  const gap = new Error("ledger backfill gap") as Error & { missing?: number };
  try {
    return await tx(async (t) => {
      await lockLedgerDb(tenant, t);
      const [stamped] = await t.select({ id: ledger.id }).from(ledger).where(sql`${ledger.tenant} = ${tenant} AND ${ledger.pots} IS NOT NULL`).limit(1);
      const [{ c: before }] = await t.select({ c: sql<string>`count(*)::text` }).from(ledger).where(eq(ledger.tenant, tenant));
      if (!stamped) for (const e of fromFile) await appendDb(tenant, e, t, true);
      const rows = await t.select({ key: ledger.key, usd: ledger.usd, kind: ledger.kind, runId: ledger.runId, bucket: ledger.bucket, draw: ledger.draw }).from(ledger).where(eq(ledger.tenant, tenant));
      const byKey = new Map(rows.map((r) => [r.key, r]));
      const used = new Set<string>();
      let missing = 0;
      for (const e of fromFile) {
        const k = entryKey(e);
        const r = byKey.get(k);
        const same = r && !used.has(k) && r.kind === e.kind && microDb(Number(r.usd)) === microDb(e.usd) && (r.runId ?? null) === (e.runId ?? null) && (r.bucket ?? null) === (e.bucket ?? null) && sameDraw(r.draw as LedgerEntry["draw"] | null, e.draw);
        if (same) used.add(k);
        else missing += 1;
      }
      if (missing) {
        opsLog("error", "records.import_gap", { tenant, reason: stamped ? "not_in_book" : "refused", missing });
        gap.missing = missing;
        throw gap;
      }
      const [{ c: after }] = await t.select({ c: sql<string>`count(*)::text` }).from(ledger).where(eq(ledger.tenant, tenant));
      return { inserted: Number(after) - Number(before) };
    });
  } catch (err) {
    if (err === gap) return { inserted: 0, missing: gap.missing };
    throw err;
  }
}
