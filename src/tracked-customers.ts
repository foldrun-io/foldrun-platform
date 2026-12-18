// End customers tracked (plan limits slice 1b, FOL-713 step 6; owner
// decisions 5 Dec 2026). Design: foldrun-infra docs/plan-limits-plan.md §8i.
//
// Every end customer (a FOL-168 id) an account names on a run start or a
// gateway call is recorded here before the call goes on — or an admin adds
// one by hand — and stays until an admin forgets it. The plan's
// `end_customers` figure counts the live rows. What the owner set:
//
//   · record first: for a record-only period nothing is refused, so every id
//     in use is recorded before any refusal; the period is a console setting
//     (plans.end_customers_record_days) counted from an instant the operator
//     sets once the rollout that records ids is verified done
//     (plans.end_customers_recording_from), never a default in code;
//   · then refuse only a NEW id past the figure (402 plan_limit); an id
//     already recorded is never refused, whatever the count (a downgrade
//     takes nothing away);
//   · an import of every id already in use (pass 1 from the first boot,
//     pass 2 again after the period), and a readiness marker written only
//     when pass 2 is done, separate from plans.limits_on.
//
// Every door reaches this through customers.ts (admitCustomerStart,
// admitCustomerCall), before any claim, job, hold or record names the id.

import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { databaseEnabled, ormRequired, tx, withNamedLock, type Db } from "./db.ts";
import { rateLimit } from "./cache.ts";
import { PlanLimitRefused, type PlanLimitsAnswer } from "./plan-limits.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { listRunSummaries, listTenants, listWorkspaces, runFilePath } from "../../foldrun-core/src/store.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { CUSTOMER_ID } from "../../foldrun-core/src/customer.ts";
import { routeOf } from "./records-routing.ts";
import { INSTALL_DIRS } from "./retired-names.ts";

/** Folders at the data root that are the install's, not an account's (the
 *  model catalogue's cache, held trigger state, and those retired-names
 *  keeps: Codex s1b d8 P1 #1). */
const NOT_ACCOUNTS: ReadonlySet<string> = new Set([...INSTALL_DIRS, "catalog", "socket-triggers", "audit"]);

export type TrackVia = "run" | "gateway" | "admin";

/** The account this request was let in for was deleted since (and its name
 *  may be another account's now): nothing is recorded, and the work it asked
 *  for is not started in the account of that name (Codex s1b d8 #1, #2). */
export class AccountGone extends Error {
  readonly status = 404;
  readonly code = "account_gone";
  constructor() {
    super("this organization was deleted after the request was let in — nothing was started");
  }
}

/** A tracking read or write that failed: the call does not go on (a call
 *  served is always recorded first), as an unreadable block list refuses. */
export class TrackingUnavailable extends Error {
  readonly status = 503;
  readonly code = "customer_unrecorded";
  constructor(customer: string, cause?: unknown) {
    super(`customer ${customer} could not be recorded just now — nothing was started; try again in a moment`);
    if (cause) (this as { cause?: unknown }).cause = cause;
  }
}

/** First sightings an account may make in a minute at the doors: an abuse
 *  guard against a leaked key filling the table, never a plan figure. Set
 *  far past what the doors' own per-key rates let one account send (the
 *  gateway's 300 calls a minute a key), so a request inside its key's
 *  allowance is not refused by it in practice. Past it 429 with
 *  Retry-After; the id is recorded on the retry. An admin's add does not
 *  use it. */
const NEW_PER_MINUTE = 10_000;
export class TooManyNewCustomers extends Error {
  readonly status = 429;
  readonly code = "customer_new_rate";
  readonly retryAfter: number;
  constructor(retryAfter: number) {
    super(`this organization named ${NEW_PER_MINUTE.toLocaleString("en")} new end customers this minute — try again in ${retryAfter}s`);
    this.retryAfter = retryAfter;
  }
}

const DAY_MS = 86_400_000;

/** The install's marker (customer_tracking key 'install'). */
export interface TrackingMarker {
  generation: number;
  resetAt?: string | null;
  pass1At?: string | null;
  /** The pass-2 attempt under way or done: g<generation>:2:<revision>. */
  pass2Attempt?: string | null;
  /** The readiness marker, and the settings revision it was earned under. */
  readyAt?: string | null;
  revision?: string | null;
}

/** The record-only settings (hosted console, plan-limits-hosted.ts). Read
 *  from their rows in platform_settings on the caller's connection — the
 *  database's word, never this process's polled copy or an environment
 *  fallback (Codex s1b d3 #4) — with each row's version, which every write
 *  bumps (even a write of the same value): `revision` names exactly the
 *  writes the values came from. */
export const RECORDING_FROM_KEY = "plans.end_customers_recording_from";
export const RECORD_DAYS_KEY = "plans.end_customers_record_days";
export interface Recording {
  from: number | null;
  days: number | null;
  /** "<from row version>:<days row version>", null while either is unset. */
  revision: string | null;
}
async function recordingOn(t: Db, share = false): Promise<Recording> {
  const r = await t.execute(
    share
      ? sql`SELECT key, value, version::text AS version FROM platform_settings WHERE key IN (${RECORDING_FROM_KEY}, ${RECORD_DAYS_KEY}) ORDER BY key FOR SHARE`
      : sql`SELECT key, value, version::text AS version FROM platform_settings WHERE key IN (${RECORDING_FROM_KEY}, ${RECORD_DAYS_KEY})`,
  );
  const rows = new Map((r.rows as { key: string; value: unknown; version: string }[]).map((x) => [x.key, x]));
  const f = rows.get(RECORDING_FROM_KEY);
  const d = rows.get(RECORD_DAYS_KEY);
  const at = typeof f?.value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(f.value) ? Date.parse(f.value) : NaN;
  const from = Number.isFinite(at) ? at : null;
  const days = typeof d?.value === "number" && Number.isInteger(d.value) && d.value >= 1 && d.value <= 365 ? d.value : null;
  return { from, days, revision: from !== null && days !== null ? `${f!.version}:${d!.version}` : null };
}

const periodOver = (rec: Recording, now: number) => rec.from !== null && rec.days !== null && now >= rec.from + rec.days * DAY_MS;

/** Does the marker let a refusal happen? Ready, earned under exactly the
 *  settings writes read now (a clear, a move, even a write of the same
 *  value is another revision), and those set after any reset. */
export function enforcingUnder(m: TrackingMarker | null, rec: Recording): boolean {
  if (!m?.readyAt || rec.revision === null || m.revision !== rec.revision) return false;
  if (m.resetAt && !(rec.from! > Date.parse(m.resetAt))) return false;
  return true;
}

async function markerOn(t: Db, share: boolean): Promise<TrackingMarker | null> {
  const r = await t.execute(share ? sql`SELECT data FROM customer_tracking WHERE key = 'install' FOR SHARE` : sql`SELECT data FROM customer_tracking WHERE key = 'install'`);
  const d = (r.rows[0] as { data?: TrackingMarker } | undefined)?.data;
  return d && typeof d === "object" ? d : null;
}

const lockAccount = (t: Db, tenant: string) => t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`plan:end_customers:${tenant}`}))`);

/** The account's lifetime starts after its last delete: the lifetime mark,
 *  or a delete known only from its audit entry (a deleter of an older
 *  release writes no mark and removes no rows: Codex s1b d8 #4). Every row
 *  of this lifetime was first seen after it, so rows at or before it are an
 *  earlier account's and are never read as this one's. */
const fenceSql = (tenant: string) => sql`GREATEST(
  COALESCE((SELECT (m.data->>'at')::timestamptz FROM customer_tracking m WHERE m.key = ${`deleted:${tenant}`}), '-infinity'::timestamptz),
  COALESCE((SELECT max(a.at) FROM audit_log a WHERE a.tenant = ${tenant} AND a.action = 'tenant.deleted'), '-infinity'::timestamptz))`;

async function liveCount(t: Db, tenant: string): Promise<number> {
  const r = await t.execute(sql`SELECT count(*)::int AS n FROM tracked_customers WHERE tenant = ${tenant} AND forgotten_at IS NULL AND first_seen_at > ${fenceSql(tenant)}`);
  return Number((r.rows[0] as { n: number }).n);
}

/** The refusal: no count in it (a key scoped to some projects must not learn
 *  the account's number of customers), but the plan offered is the one that
 *  fits the real count (Codex s1b d2 #11). */
function fullRefusal(a: PlanLimitsAnswer, allowed: number, count: number): PlanLimitRefused {
  const who = a.tier === "wallet" ? "an organization with no plan" : `the ${a.tier[0]!.toUpperCase()}${a.tier.slice(1)} plan`;
  return new PlanLimitRefused(a, "end_customers", null, { allowed, needed: count + 1, what: `${who} includes ${allowed} end customers, and this one is new` });
}

/** An account deleted is fenced by the time of its delete
 *  (customer_tracking 'deleted:<tenant>'): nothing it left before then is
 *  imported again, and a name given again starts afresh (Codex s1b d3 #1). */
async function deletedAtOn(t: Db, tenant: string): Promise<string | null> {
  // The mark, and for a delete made before this release wrote marks, its
  // audit entry (tenant.deleted, written first by every delete: Codex s1b
  // d5 #1): the later of the two.
  const r = await t.execute(sql`
    SELECT GREATEST(
      (SELECT (data->>'at')::timestamptz FROM customer_tracking WHERE key = ${`deleted:${tenant}`}),
      (SELECT max(at) FROM audit_log WHERE tenant = ${tenant} AND action = 'tenant.deleted')
    )::text AS at`);
  return (r.rows[0] as { at?: string | null } | undefined)?.at ?? null;
}

/** Is the account there now, in its current lifetime? A person in it; or,
 *  for an account no delete has closed, its folder. A delete closes the
 *  lifetime first (closeTenantTracking), so a request authorized before it
 *  that lands during or after it records nothing (Codex s1b d4 #3). Asked
 *  under the account's lock. */
async function accountThere(t: Db, tenant: string): Promise<boolean> {
  // A delete's lifetime mark is written in the transaction that removes its
  // people, and every row before it is fenced, so the account is simply its
  // people or its folder (a folder-only account provisioned again after a
  // delete is there: Codex s1b d9 P1 #2).
  const r = await t.execute(sql`SELECT EXISTS (SELECT 1 FROM users WHERE tenant = ${tenant}) OR EXISTS (SELECT 1 FROM memberships WHERE tenant = ${tenant}) AS people`);
  const row = r.rows[0] as { people: boolean };
  if (row.people) return true;
  try {
    return fs.statSync(path.join(dataRoot(), tenant)).isDirectory();
  } catch {
    return false;
  }
}

async function switchRowOn(t: Db): Promise<boolean> {
  const r = await t.execute(sql`SELECT value FROM platform_settings WHERE key = 'plans.limits_on'`);
  return (r.rows[0] as { value?: unknown } | undefined)?.value === true;
}

/** The account's column and standing, fresh, whatever this process reads
 *  of the switch; null where nothing can hold it (no plans sold, an exempt
 *  account). */
async function planView(tenant: string): Promise<PlanLimitsAnswer | null> {
  const read = (await import("./billing.ts")).billing().planLimits;
  if (!read) return null;
  const a = await read(tenant, { fresh: true });
  return a && !a.exempt ? a : null;
}

/** The plan's figure for end customers, read from its settings rows on the
 *  admission's own transaction under share locks (Codex s1b d4 #7): the
 *  switch and the column's figure as the console last wrote them, never a
 *  process's copy. Null: nothing to hold this column to (the switch off, or
 *  the figure unset, malformed or unlimited). */
async function figureOn(t: Db, tier: string): Promise<number | null> {
  const r = await t.execute(sql`SELECT key, value FROM platform_settings WHERE key IN ('plans.limits_on', ${`plans.limit.end_customers.${tier}`}) ORDER BY key FOR SHARE`);
  const rows = new Map((r.rows as { key: string; value: unknown }[]).map((x) => [x.key, x.value]));
  if (rows.get("plans.limits_on") !== true) return null;
  const v = rows.get(`plans.limit.end_customers.${tier}`);
  return typeof v === "string" && /^(0|[1-9][0-9]{0,6})$/.test(v) ? Number(v) : null;
}

/**
 * Record one sighting of `customer` (or an admin's add), and refuse it when
 * enforcement holds and the account has no room. "tracked": it was live
 * already (or the account is gone: nothing to record); "inserted": recorded
 * now. Throws PlanLimitRefused (402), TooManyNewCustomers (429),
 * TrackingUnavailable (503) or a billing read's own 503. No database:
 * nothing is tracked, nothing refused.
 */
export async function trackCustomer(tenant: string, customer: string, via: TrackVia, opts: { by?: string; authorizedAt?: number } = {}): Promise<"tracked" | "inserted"> {
  if (!databaseEnabled()) return "tracked";
  // opts.authorizedAt (when the request was let in) is kept for the
  // callers that pass it; recording does not compare it with the database's
  // delete times (a clock skew would leave the next account's customers
  // unrecorded: §8i d9).
  // The fast path, and whether a refusal could apply at all: the marker and
  // the settings rows, read on the pool. Billing is read only then (Codex s1b
  // d3 #8: a record-only request never depends on it).
  let couldEnforce: boolean;
  try {
    const db = ormRequired();
    const r = await db.execute(sql`SELECT forgotten_at IS NULL AND first_seen_at > ${fenceSql(tenant)} AS live FROM tracked_customers WHERE tenant = ${tenant} AND customer = ${customer}`);
    if ((r.rows[0] as { live?: boolean } | undefined)?.live) return "tracked";
    // The switch's own row too: off there, no plan is read (Codex s1b d6 #7).
    couldEnforce = enforcingUnder(await markerOn(db, false), await recordingOn(db)) && (await switchRowOn(db));
  } catch (err) {
    throw new TrackingUnavailable(customer, err);
  }
  if (via !== "admin") {
    const rate = await rateLimit(`cust-new:${tenant}`, NEW_PER_MINUTE, 60);
    if (!rate.allowed) throw new TooManyNewCustomers(rate.retryAfter);
  }
  // The plan, before the lock (lesson FOL-320); its read failing is billing's
  // own 503. Read whatever this process thinks of the switch: the switch and
  // the figure are decided from their rows under the lock (Codex s1b d5 #5).
  let limits: PlanLimitsAnswer | null | undefined = couldEnforce ? await planView(tenant) : undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer: "tracked" | "inserted" | "need-plan";
    try {
      answer = await tx(async (t) => {
        await lockAccount(t, tenant);
        // The marker and the settings rows under share locks: readiness is
        // published, and a settings write committed, only by statements that
        // wait for this one, so the phase is decided with the insert.
        const marker = await markerOn(t, true);
        const rec = await recordingOn(t, true);
        const row = await t.execute(sql`SELECT forgotten_at IS NULL AND first_seen_at > ${fenceSql(tenant)} AS live FROM tracked_customers WHERE tenant = ${tenant} AND customer = ${customer} FOR UPDATE`);
        if ((row.rows[0] as { live?: boolean } | undefined)?.live) return "tracked" as const;
        // Not there: nothing is recorded for it. (A request let in before the
        // name's last delete is not told from one after it here: the delete's
        // time is the database's and the request's the pod's, and a skew
        // between them would leave the next account's own customers
        // unrecorded. That in-flight class is cut, §8i d9.) Never a refusal: a refusal keyed on a lifetime
        // could refuse a live account (Codex s1b d9 P1 #2); a run an old
        // request makes after a delete and a recreation is the platform's
        // older class of in-flight requests across a name given again, not
        // this limit's (§8i, d9).
        if (!(await accountThere(t, tenant))) return "tracked" as const;
        // The switch's row first: off, nothing needs the plan (Codex s1b d7 P1 #1).
        if (enforcingUnder(marker, rec) && (await switchRowOn(t))) {
          if (limits === undefined) return "need-plan" as const;
          const figure = limits ? await figureOn(t, limits.tier) : null;
          if (figure !== null) {
            const n = await liveCount(t, tenant);
            // A test's gate between the count and the write (the race test
            // holds every admission here until all have counted).
            await (globalThis as Record<symbol, (() => Promise<void>) | undefined>)[Symbol.for("foldrun.tracked.afterCount")]?.();
            if (n >= figure) throw fullRefusal(limits!, figure, n);
          }
        }
        await t.execute(sql`
          INSERT INTO tracked_customers (tenant, customer, via, added_by)
          VALUES (${tenant}, ${customer}, ${via}, ${via === "admin" ? (opts.by ?? null) : null})
          ON CONFLICT (tenant, customer) DO UPDATE SET
            forgotten_at = NULL, forgotten_by = NULL, revived_at = now(), first_seen_at = now(),
            via = EXCLUDED.via, added_by = EXCLUDED.added_by
          WHERE tracked_customers.forgotten_at IS NOT NULL OR tracked_customers.first_seen_at <= ${fenceSql(tenant)}`);
        // An admin's add is audited in the same transaction (Codex s1b d4 #8).
        if (via === "admin") await t.execute(sql`INSERT INTO audit_log (tenant, actor, action, subject) VALUES (${tenant}, ${opts.by ?? "admin"}, 'customer.tracked_added', ${customer})`);
        return "inserted" as const;
      });
    } catch (err) {
      if (err instanceof PlanLimitRefused || err instanceof AccountGone) throw err;
      throw new TrackingUnavailable(customer, err);
    }
    if (answer !== "need-plan") return answer;
    // Readiness landed while this request waited: read the plan, try again.
    limits = await planView(tenant);
  }
  throw new TrackingUnavailable(customer);
}

/** A trace about to be deleted by its own prune (a browse job, a review
 *  claim, a code job, a tool call, a made run request, a run past the
 *  history window), recorded first, so no prune deletes the only trace of an
 *  id (Codex s1b d3 #2, d4 #1). Always, not only before readiness: a trace
 *  is of an id that passed a door, so this never adds one the plan would
 *  refuse — a tombstone is never revived, and an account whose lifetime a
 *  delete closed takes nothing from before that delete. Called inside the
 *  prune's own transaction where it has one (a failure deletes nothing),
 *  under each account's lock. */
export async function captureBeforePrune(t: Db | null, rows: { tenant: string; customer: string | null; at: Date | string }[]): Promise<void> {
  if (!databaseEnabled()) return;
  const valid = rows.filter((r) => r.customer && CUSTOMER_ID.test(r.customer));
  if (!valid.length) return;
  const go = async (on: Db) => {
    for (const tenant of [...new Set(valid.map((r) => r.tenant))].sort()) await lockAccount(on, tenant);
    for (const r of valid) {
      const at = new Date(r.at).toISOString();
      await on.execute(sql`
        INSERT INTO tracked_customers (tenant, customer, first_seen_at, via)
        SELECT ${r.tenant}, ${r.customer}, ${at}::timestamptz, 'import'
        WHERE NOT EXISTS (SELECT 1 FROM customer_tracking WHERE key = ${`deleted:${r.tenant}`} AND (data->>'at')::timestamptz >= ${at}::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM audit_log WHERE tenant = ${r.tenant} AND action = 'tenant.deleted' AND at >= ${at}::timestamptz)
        ON CONFLICT (tenant, customer) DO UPDATE SET first_seen_at = EXCLUDED.first_seen_at, via = 'import', added_by = NULL, forgotten_at = NULL, forgotten_by = NULL, revived_at = NULL
        WHERE tracked_customers.first_seen_at <= ${fenceSql(r.tenant)}`);
    }
  };
  if (t) await go(t);
  else await tx(go);
}

/** A project about to be deleted: every run's id recorded first (Codex s1b
 *  d6 #6), read strictly — its rows, and its run files where it has them; a
 *  file that cannot be read or parsed stops the delete (d7 P1 #2). */
export async function captureProjectRuns(tenant: string, workspace: string): Promise<void> {
  if (!databaseEnabled()) return;
  const rows: { tenant: string; customer: string | null; at: string }[] = [];
  const r = await ormRequired().execute(sql`SELECT summary->>'customer' AS c, min(started_at) AS at FROM run_records WHERE tenant = ${tenant} AND workspace = ${workspace} AND summary ? 'customer' GROUP BY 1`);
  for (const x of r.rows as { c: string; at: string }[]) rows.push({ tenant, customer: x.c, at: Number.isFinite(Date.parse(x.at)) ? x.at : new Date().toISOString() });
  const dir = path.dirname(runFilePath(tenant, workspace, "x"));
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  for (const f of names) {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { customer?: unknown; startedAt?: unknown };
    if (typeof rec.customer === "string") rows.push({ tenant, customer: rec.customer, at: typeof rec.startedAt === "string" && Number.isFinite(Date.parse(rec.startedAt)) ? rec.startedAt : new Date().toISOString() });
  }
  for (let i = 0; i < rows.length; i += BATCH) await captureBeforePrune(null, rows.slice(i, i + BATCH));
}

/** The runs the history prune is about to delete, their ids recorded first
 *  (retention.ts pruneRunHistory reads the same index, finished runs past
 *  the cutoff). */
export async function captureRunHistory(tenant: string, cutoff: number): Promise<void> {
  if (!databaseEnabled()) return;
  const rows: { tenant: string; customer: string | null; at: string }[] = [];
  for (const ws of listWorkspaces(tenant)) {
    for (const r of listRunSummaries(tenant, ws.name)) {
      if (!r.customer || !r.finishedAt || new Date(r.finishedAt).getTime() >= cutoff) continue;
      rows.push({ tenant, customer: r.customer, at: r.startedAt ?? r.finishedAt });
    }
  }
  for (let i = 0; i < rows.length; i += BATCH) await captureBeforePrune(null, rows.slice(i, i + BATCH));
}

// ---------------------------------------------------------------- admin

export interface TrackedCustomer {
  customer: string;
  firstSeenAt: string;
  via: TrackVia | "import";
  addedBy: string | null;
}

/** The live tracked ids, newest first, paged by (first seen, id). */
export async function listTrackedCustomers(tenant: string, opts: { limit?: number; cursor?: string | null; authorizedAt?: number } = {}): Promise<{ customers: TrackedCustomer[]; next: string | null }> {
  if (!databaseEnabled()) return { customers: [], next: null };
  // A reader let in before the account's last delete reads nothing of the
  // account given that name since (Codex s1b d8 #3).
  if (opts.authorizedAt !== undefined) {
    const deleted = await deletedAtOn(ormRequired(), tenant);
    if (deleted && Date.parse(deleted) >= opts.authorizedAt) throw new AccountGone();
  }
  const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
  let after: { at: string; id: string } | null = null;
  if (opts.cursor) {
    try {
      const [at, id] = JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8")) as [string, string];
      if (typeof at === "string" && typeof id === "string" && /^[0-9 :.+-]{10,40}$/.test(at)) after = { at, id };
    } catch {
      // a cursor that does not read starts from the top
    }
    if (!after) throw Object.assign(new Error("cursor is not one this list gave"), { status: 400 });
  }
  const r = await ormRequired().execute(sql`
    SELECT customer, first_seen_at, first_seen_at::text AS exact, via, added_by FROM tracked_customers
    WHERE tenant = ${tenant} AND forgotten_at IS NULL AND first_seen_at > ${fenceSql(tenant)}
      ${opts.authorizedAt !== undefined ? sql`AND ${fenceSql(tenant)} < to_timestamp(${opts.authorizedAt / 1000})` : sql``}
      ${after ? sql`AND (first_seen_at, customer) < (${after.at}::timestamptz, ${after.id})` : sql``}
    ORDER BY first_seen_at DESC, customer DESC LIMIT ${limit + 1}`);
  const rows = r.rows as { customer: string; first_seen_at: Date | string; exact: string; via: TrackedCustomer["via"]; added_by: string | null }[];
  const page = rows.slice(0, limit);
  // The cursor keeps the database's own time, to the microsecond (Codex s1b d4 #10).
  const last = page[page.length - 1];
  return {
    customers: page.map((x) => ({ customer: x.customer, firstSeenAt: new Date(x.first_seen_at).toISOString(), via: x.via, addedBy: x.added_by })),
    next: rows.length > limit && last ? Buffer.from(JSON.stringify([last.exact, last.customer])).toString("base64url") : null,
  };
}

/** How many ids the account holds now (live rows). */
export async function trackedCount(tenant: string): Promise<number> {
  if (!databaseEnabled()) return 0;
  return liveCount(ormRequired(), tenant);
}

export type AddResult = { customer: string; result: "added" | "already" } | { customer: string; result: "refused"; planLimit: PlanLimitRefused["planLimit"]; error: string };

/** An admin adds ids by hand: each by the door's own rule (record-only:
 *  always; enforcing: while there is room), answered per id once committed. */
export async function addTrackedCustomers(tenant: string, ids: string[], by: string, authorizedAt = Date.now()): Promise<AddResult[]> {
  const out: AddResult[] = [];
  for (const id of ids) {
    try {
      out.push({ customer: id, result: (await trackCustomer(tenant, id, "admin", { by, authorizedAt })) === "inserted" ? "added" : "already" });
    } catch (err) {
      if (err instanceof PlanLimitRefused) out.push({ customer: id, result: "refused", planLimit: err.planLimit, error: err.message });
      else throw err;
    }
  }
  return out;
}

/** An admin forgets ids: each frees its slot (a tombstone stays, so no
 *  import brings it back); nothing else of the customer is deleted. Under
 *  the account's lock, so a forget and an insert at the last slot are
 *  ordered. */
export async function forgetTrackedCustomers(tenant: string, ids: string[], by: string, authorizedAt = Date.now()): Promise<{ customer: string; result: "forgotten" | "not_tracked" }[]> {
  if (!databaseEnabled()) return ids.map((customer) => ({ customer, result: "not_tracked" as const }));
  return tx(async (t) => {
    await lockAccount(t, tenant);
    // authorizedAt is not compared with the delete's database time (a skew
    // would refuse the next account's own admin: §8i d9).
    void authorizedAt;
    const out: { customer: string; result: "forgotten" | "not_tracked" }[] = [];
    for (const id of ids) {
      const r = await t.execute(sql`UPDATE tracked_customers SET forgotten_at = now(), forgotten_by = ${by} WHERE tenant = ${tenant} AND customer = ${id} AND forgotten_at IS NULL AND first_seen_at > ${fenceSql(tenant)} RETURNING customer`);
      // Audited in the same transaction (Codex s1b d4 #8).
      if (r.rows.length) await t.execute(sql`INSERT INTO audit_log (tenant, actor, action, subject) VALUES (${tenant}, ${by}, 'customer.forgotten', ${id})`);
      out.push({ customer: id, result: r.rows.length ? "forgotten" : "not_tracked" });
    }
    return out;
  });
}

/** The account's lifetime mark: `done` false while its delete runs (nothing
 *  is recorded then), true at its end, with the end's time. */
const closeMark = (t: Db, tenant: string, done: boolean) =>
  t.execute(sql`
    INSERT INTO customer_tracking (key, data) VALUES (${`deleted:${tenant}`}, jsonb_build_object('at', now(), 'done', ${done}::boolean))
    ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`);

/** The first step of an account's delete (tenant-delete.ts): its lifetime
 *  closed, under its lock, before anything else goes — from here a request
 *  authorized earlier records nothing, and no import or prune adds to it. */
export async function closeTenantTracking(tenant: string, on?: Db): Promise<void> {
  if (!databaseEnabled()) return;
  const go = async (t: Db) => {
    await lockAccount(t, tenant);
    await closeMark(t, tenant, true);
  };
  if (on) await go(on);
  else await tx(go);
}

/** An account's rows go with the account (Codex s1b d2 #7): a name given
 *  again starts afresh. Taken under the account's lock, so an import unit
 *  that checked the account is there commits before, or finds it gone; the
 *  fence moves to now, after everything the delete let finish. */
export async function deleteTenantTracking(tenant: string): Promise<void> {
  if (!databaseEnabled()) return;
  await tx(async (t) => {
    await lockAccount(t, tenant);
    await t.execute(sql`DELETE FROM tracked_customers WHERE tenant = ${tenant}`);
    await t.execute(sql`DELETE FROM customer_import WHERE tenant = ${tenant}`);
    // The fence: what the account left before now is never imported again.
    await closeMark(t, tenant, true);
  });
}

/** Where tracking stands, for the limits row and the tracked list: refused
 *  past the figure only where admission would refuse — the marker earned
 *  under the settings read now and, for an account, limits holding it with
 *  a figure set (Codex s1b d4 #11) — else record-only; since when; and
 *  whether a missing beat reset the marker. */
export async function customerTrackingStatus(tenant?: string): Promise<{ phase: "record-only" | "enforced"; recordingFrom: string | null; enforcedFrom: string | null; reset: boolean }> {
  if (!databaseEnabled()) return { phase: "record-only", recordingFrom: null, enforcedFrom: null, reset: false };
  const db = ormRequired();
  const [m, rec] = [await markerOn(db, false), await recordingOn(db)];
  let on = enforcingUnder(m, rec);
  if (on && tenant !== undefined) {
    const limits = await planView(tenant).catch(() => null);
    on = limits !== null && (await figureOn(db, limits.tier)) !== null;
  }
  return {
    phase: on ? "enforced" : "record-only",
    recordingFrom: rec.from !== null ? new Date(rec.from).toISOString() : null,
    enforcedFrom: on ? (m!.readyAt ?? null) : null,
    reset: Boolean(m?.resetAt) && !(rec.from !== null && rec.from > Date.parse(m!.resetAt!)),
  };
}

// ---------------------------------------------------------------- beats

/** A role silent this long means no process of it ran this release (a
 *  rollback, or that part of the platform down): the marker is reset. */
const SILENT_MS = 15 * 60_000;
const BEAT_MS = 60_000;

/** Reset the marker when a role that beat before is silent past SILENT_MS:
 *  a new generation, readiness and pass 2 cleared, the stale beats deleted.
 *  The backstop for a rollback whose first step (clearing
 *  plans.end_customers_recording_from) was missed. */
export async function checkBeats(now = Date.now()): Promise<boolean> {
  if (!databaseEnabled()) return false;
  return tx(async (t) => {
    const r = await t.execute(sql`SELECT key, (data->>'at')::timestamptz AS at FROM customer_tracking WHERE key LIKE 'beat:%' FOR UPDATE`);
    const stale = (r.rows as { key: string; at: Date | string }[]).filter((x) => now - new Date(x.at).getTime() > SILENT_MS);
    if (!stale.length) return false;
    await t.execute(sql`
      INSERT INTO customer_tracking (key, data) VALUES ('install', jsonb_build_object('generation', 1, 'resetAt', now()))
      ON CONFLICT (key) DO UPDATE SET updated_at = now(), data = jsonb_build_object(
        'generation', COALESCE((customer_tracking.data->>'generation')::int, 0) + 1,
        'resetAt', now())`);
    for (const s of stale) await t.execute(sql`DELETE FROM customer_tracking WHERE key = ${s.key}`);
    // A role silent past SILENT_MS (a rollback, or that part down): nothing is
    // refused until plans.end_customers_recording_from is set again.
    opsLog("error", "customers.tracking_reset", { role: stale[0]!.key.slice(5), count: stale.length, reason: "silent_role" });
    return true;
  });
}

async function beat(role: string): Promise<void> {
  await ormRequired().execute(sql`
    INSERT INTO customer_tracking (key, data) VALUES (${`beat:${role}`}, jsonb_build_object('at', now()))
    ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`);
}

let beating: NodeJS.Timeout | null = null;
/** Start this process's beat (web, gateway, or the one-process shape): it
 *  first looks for a silent role (one starting after a gap), then beats
 *  every minute. Unref'd: it never keeps a process alive. */
export function startCustomerBeats(role: string): void {
  if (beating || !databaseEnabled()) return;
  const once = () => void beat(role).catch((err) => opsError("customers.beat_failed", err));
  void checkBeats()
    .catch((err) => opsError("customers.beat_check_failed", err))
    .finally(once);
  beating = setInterval(once, BEAT_MS);
  beating.unref();
}

// ---------------------------------------------------------------- the import

/** Ids per committed batch of one unit. */
const BATCH = 500;

/** One unit of the import: an account's source, or one project's run
 *  records. `batch` reads the next ids after `cursor` (in id order, the
 *  earliest time each was seen, never before the account's last delete) and
 *  records them; it answers the last id it read, or null when the unit has
 *  no more. Every batch's rows and its cursor commit together (Codex s1b d3
 *  #5: a large source finishes over many runs, never from zero). */
type Unit = { unit: string; batch: (t: Db, tenant: string, cursor: string, since: string | null) => Promise<string | null> };

/** Record the ids a query yields (c: the id, at: its first time), `via`
 *  import: a live row keeps the older date unless it was revived; a
 *  tombstone stays. Answers the last id, or null when there were none. */
async function importIds(t: Db, tenant: string, select: ReturnType<typeof sql>): Promise<string | null> {
  const r = await t.execute(sql`
    WITH got AS (${select}),
    ins AS (
      INSERT INTO tracked_customers (tenant, customer, first_seen_at, via)
      SELECT ${tenant}, c, at, 'import' FROM got
      ON CONFLICT (tenant, customer) DO UPDATE SET first_seen_at = LEAST(tracked_customers.first_seen_at, EXCLUDED.first_seen_at)
      WHERE tracked_customers.forgotten_at IS NULL AND tracked_customers.revived_at IS NULL
      RETURNING 1)
    SELECT max(c) AS last, count(*)::int AS n, (SELECT count(*) FROM ins)::int AS wrote FROM got`);
  const row = r.rows[0] as { last: string | null; n: number };
  return row.n > 0 ? row.last : null;
}

/** The distinct ids of a source after `cursor`, BATCH of them in id order,
 *  each with its earliest time, none from before `since` (the account's
 *  last delete). */
const distinctAfter = (from: ReturnType<typeof sql>, col: ReturnType<typeof sql>, atCol: ReturnType<typeof sql>, cursor: string, since: string | null) => sql`
  SELECT ${col} AS c, min(${atCol}) AS at FROM ${from}
  AND ${col} > ${cursor} AND ${col} ~ ${CUSTOMER_ID.source}
  ${since ? sql`AND ${atCol} > ${since}::timestamptz` : sql``}
  GROUP BY 1 ORDER BY 1 LIMIT ${BATCH}`;

const tableUnit = (unit: string, from: (tenant: string) => ReturnType<typeof sql>, col: ReturnType<typeof sql>, atCol: ReturnType<typeof sql>): Unit => ({
  unit,
  batch: (t, tenant, cursor, since) => importIds(t, tenant, distinctAfter(from(tenant), col, atCol, cursor, since)),
});

/** The short-lived sources (browse jobs go an hour after they end, review
 *  claims after their window): swept whole on every run until readiness,
 *  and recorded by their own prunes too (captureBeforePrune). */
const SHORT: Unit[] = [
  tableUnit("browse_jobs", (tenant) => sql`browse_jobs WHERE tenant = ${tenant} AND invocation IS NOT NULL`, sql`split_part(invocation, '|', 3)`, sql`created_at`),
  tableUnit("review_calls", (tenant) => sql`review_calls WHERE tenant = ${tenant}`, sql`split_part(invocation, '|', 3)`, sql`created_at`),
];

const LONG: Unit[] = [
  tableUnit("model_usage", (tenant) => sql`model_usage WHERE tenant = ${tenant} AND customer IS NOT NULL`, sql`customer`, sql`created_at`),
  tableUnit("code_jobs", (tenant) => sql`code_jobs WHERE tenant = ${tenant} AND customer IS NOT NULL`, sql`customer`, sql`created_at`),
  tableUnit("tool_calls", (tenant) => sql`tool_calls WHERE tenant = ${tenant} AND customer <> ''`, sql`customer`, sql`created_at`),
  // Made requests only: an unmade reservation can precede a start that was refused (Codex s1b d1 #7).
  tableUnit("run_requests", (tenant) => sql`run_requests WHERE tenant = ${tenant} AND made AND customer IS NOT NULL`, sql`customer`, sql`created_at`),
];

/** Where a project's records are and which move of them this is
 *  (records_routing's state and generation; no row: the install's). */
async function routeGen(t: Db, tenant: string, workspace: string): Promise<string> {
  const r = await t.execute(sql`SELECT state, gen::text AS gen FROM records_routing WHERE (tenant = ${tenant} AND workspace = ${workspace}) OR (tenant = '*' AND workspace = '*') ORDER BY (tenant = '*') LIMIT 1`);
  const row = r.rows[0] as { state: string; gen: string } | undefined;
  return row ? `${row.state}.${row.gen}` : "none";
}

/** A project's run records, wherever they are (Codex s1b d3 #3, d4 #2, #6).
 *  Its cursor is `<route generation>|<phase>|<last>`: phase `s` reads its
 *  rows in batches of ids; phase `f`, where its records are files, reads
 *  its run files in batches of file names, strictly (a project folder not on
 *  this mount, or a file that does not parse, leaves the unit open). A move
 *  of its records (a new routing generation) starts it again from the top,
 *  so ids a move brought in behind the cursor are read. */
function projectUnit(workspace: string): Unit {
  const rows = tableUnit(`runs:${workspace}`, (tenant) => sql`run_records WHERE tenant = ${tenant} AND workspace = ${workspace} AND summary ? 'customer'`, sql`(summary->>'customer')`, sql`(CASE WHEN started_at ~ ${"^[0-9]{4}-[0-9]{2}-[0-9]{2}T"} THEN started_at::timestamptz ELSE now() END)`);
  return {
    unit: `runs:${workspace}`,
    batch: async (t, tenant, cursor, since) => {
      const gen = await routeGen(t, tenant, workspace);
      const [g, phase, last] = cursor.split("|") as [string, string | undefined, string | undefined];
      const at = g === gen && (phase === "s" || phase === "f") ? { phase, last: last ?? "" } : { phase: "s", last: "" };
      const before = routeOf(tenant, workspace);
      let next: string | null;
      if (at.phase === "s") {
        const got = await rows.batch(t, tenant, at.last, since);
        next = got !== null ? `${gen}|s|${got}` : before === "database" ? null : `${gen}|f|`;
      } else {
        const dir = path.dirname(runFilePath(tenant, workspace, "x"));
        // The project itself must be on this mount: one the database names
        // whose folder is not here is not proved empty.
        if (!fs.statSync(path.dirname(dir)).isDirectory()) throw new Error("the project's folder is not on this server");
        let names: string[] = [];
        try {
          names = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`the runs folder could not be read (${(err as NodeJS.ErrnoException).code ?? "error"})`);
        }
        const part = names.filter((f) => f > at.last).slice(0, BATCH);
        const found = new Map<string, string>();
        for (const f of part) {
          const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { customer?: unknown; startedAt?: unknown };
          if (typeof rec.customer !== "string" || !CUSTOMER_ID.test(rec.customer)) continue;
          const when = typeof rec.startedAt === "string" && Number.isFinite(Date.parse(rec.startedAt)) ? new Date(rec.startedAt).toISOString() : new Date().toISOString();
          if (since && when <= new Date(since).toISOString()) continue;
          const had = found.get(rec.customer);
          if (!had || when < had) found.set(rec.customer, when);
        }
        if (found.size) await importIds(t, tenant, sql`SELECT * FROM (VALUES ${sql.join([...found].map(([c, w]) => sql`(${c}, ${w}::timestamptz)`), sql`, `)}) AS v(c, at)`);
        next = part.length === BATCH ? `${gen}|f|${part[part.length - 1]}` : null;
      }
      // A move while this batch read: its batch is done again from the top.
      if (routeOf(tenant, workspace) !== before || (await routeGen(t, tenant, workspace)) !== gen) return "";
      return next;
    },
  };
}

/** The accounts the import reads: every account with a person in it, and
 *  every account folder. A deleted account has neither (its people go with
 *  it, its folder is moved aside), so nothing of it is made again. */
/** A test's own accounts only (the shared test database holds others'). */
let onlyAccounts: ((tenant: string) => boolean) | null = null;
export function importOnlyForTests(f: ((tenant: string) => boolean) | null): void {
  onlyAccounts = f;
}
async function importAccounts(): Promise<string[]> {
  const r = await ormRequired().execute(sql`SELECT tenant FROM users WHERE tenant IS NOT NULL UNION SELECT tenant FROM memberships`);
  const names = new Set((r.rows as { tenant: string }[]).map((x) => x.tenant));
  for (const t of listTenants()) names.add(t);
  // And every account-shaped folder, whether or not its tree of projects is
  // here (listTenants needs the tree: Codex s1b d7 #1); projectsOf then keeps
  // such an account's pass open.
  // A data root that is not here at all is no proof of no files (Codex s1b
  // d8 #6): where records may be files, the pass stays open.
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dataRoot(), { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || (await anyFileRecords())) throw err;
  }
  for (const d of entries) if (d.isDirectory() && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(d.name) && !NOT_ACCOUNTS.has(d.name)) names.add(d.name);
  return [...names].filter((t) => !onlyAccounts || onlyAccounts(t)).sort();
}

/** An account's projects, from every list that names one (Codex s1b d3 #3):
 *  its folders, its heads, its routing rows, its run records and requests. */
async function projectsOf(tenant: string): Promise<string[]> {
  const names = new Set<string>();
  // A folder this server cannot list is not an empty one (Codex s1b d4 #2):
  // the error stops this account's pass, logged, and it is tried again. Nor
  // is an account folder that is not on this server at all, wherever a
  // project of it may keep its records in files (d5 #3).
  const root = path.join(dataRoot(), tenant);
  if (await mayHaveFileRecords(tenant)) {
    if (!fs.existsSync(root)) throw new Error("the organization's folder is not on this server");
    // Its folder is here but no tree of projects in it (current or legacy
    // name): every account has at least its first project, so a missing tree
    // is a mount this server does not have, never "no projects" (Codex s1b
    // d6 #2). A file-only project no list in the database names would be
    // missed: the account's pass stays open instead.
    if (!fs.existsSync(path.join(root, "workspaces")) && !fs.existsSync(path.join(root, "projects"))) throw new Error("the organization's projects are not on this server");
  }
  for (const w of listWorkspaces(tenant)) names.add(w.name);
  // Both trees, when an account has the old one beside the new (a project
  // there is still served from it: Codex s1b d7 #1).
  for (const tree of ["workspaces", "projects"]) {
    const dir = path.join(root, tree);
    if (!fs.existsSync(dir)) continue;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) if (d.isDirectory() && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(d.name)) names.add(d.name);
  }
  const r = await ormRequired().execute(sql`
    SELECT workspace FROM workspace_heads WHERE tenant = ${tenant} AND scope = 'workspace'
    UNION SELECT workspace FROM records_routing WHERE tenant = ${tenant} AND workspace <> '*'
    UNION SELECT DISTINCT workspace FROM run_records WHERE tenant = ${tenant}
    UNION SELECT DISTINCT workspace FROM run_requests WHERE tenant = ${tenant}`);
  for (const x of r.rows as { workspace: string }[]) names.add(x.workspace);
  return [...names].sort();
}

/** Could a project of this account keep its run records in files? Unless
 *  every route that can name it says database. */
/** Could any project of the install keep its records in files? */
async function anyFileRecords(): Promise<boolean> {
  const r = await ormRequired().execute(sql`SELECT state FROM records_routing`);
  const states = (r.rows as { state: string }[]).map((x) => x.state);
  return !states.length || states.some((x) => x !== "database");
}

async function mayHaveFileRecords(tenant: string): Promise<boolean> {
  const r = await ormRequired().execute(sql`SELECT state FROM records_routing WHERE tenant = ${tenant} OR (tenant = '*' AND workspace = '*')`);
  const states = (r.rows as { state: string }[]).map((x) => x.state);
  return !states.length || states.some((x) => x !== "database");
}

/** Work one unit of an attempt until it is done or the budget runs out:
 *  each batch, under the account's lock (so a delete orders against it),
 *  commits its rows with the unit's cursor. Answers whether it is done. */
async function workUnit(attempt: string, tenant: string, u: Unit, until: number, now: () => number, checkpoint: boolean): Promise<boolean> {
  try {
    for (;;) {
      if (now() > until) return false;
      const done = await tx(async (t) => {
        await t.execute(sql`SET LOCAL statement_timeout = '120s'`);
        await lockAccount(t, tenant);
        const cp = checkpoint ? ((await t.execute(sql`SELECT cursor, done_at FROM customer_import WHERE attempt = ${attempt} AND tenant = ${tenant} AND unit = ${u.unit} FOR UPDATE`)).rows[0] as { cursor: string | null; done_at: unknown } | undefined) : undefined;
        if (cp?.done_at) return true;
        const cursor = checkpoint ? (cp?.cursor ?? "") : (cursorOf.get(`${tenant}\u0000${u.unit}`) ?? "");
        // The next cursor, or null: the unit is done ("" starts it again).
        const last = (await accountThere(t, tenant)) ? await u.batch(t, tenant, cursor, await deletedAtOn(t, tenant)) : null;
        if (checkpoint) {
          await t.execute(sql`
            INSERT INTO customer_import (attempt, tenant, unit, cursor, done_at, problem)
            VALUES (${attempt}, ${tenant}, ${u.unit}, ${last ?? cursor}, ${last === null ? sql`now()` : sql`NULL`}, NULL)
            ON CONFLICT (attempt, tenant, unit) DO UPDATE SET cursor = EXCLUDED.cursor, done_at = EXCLUDED.done_at, problem = NULL`);
        } else if (last !== null) {
          // A sweep without checkpoints reads on from where this batch ended.
          cursorOf.set(`${tenant}\u0000${u.unit}`, last);
        }
        return last === null;
      });
      if (done) {
        if (!checkpoint) cursorOf.delete(`${tenant}\u0000${u.unit}`);
        return true;
      }
    }
  } catch (err) {
    const problem = err instanceof Error ? err.message.slice(0, 300) : "failed";
    if (checkpoint) {
      await ormRequired()
        .execute(sql`
          INSERT INTO customer_import (attempt, tenant, unit, problem) VALUES (${attempt}, ${tenant}, ${u.unit}, ${problem})
          ON CONFLICT (attempt, tenant, unit) DO UPDATE SET problem = EXCLUDED.problem WHERE customer_import.done_at IS NULL`)
        .catch(() => {});
    }
    opsError("customers.import_unit_failed", err, { tenant, kind: u.unit.startsWith("runs:") ? "runs" : u.unit });
    return false;
  }
}
/** Where a sweep without checkpoints stopped, in this process. */
const cursorOf = new Map<string, string>();

/** Work an attempt's open units for up to `budgetMs`; true when every unit
 *  of every account is done. */
async function workAttempt(attempt: string, budgetMs: number, now: () => number): Promise<boolean> {
  const until = now() + budgetMs;
  const r = await ormRequired().execute(sql`SELECT tenant, unit FROM customer_import WHERE attempt = ${attempt} AND done_at IS NOT NULL`);
  const done = new Set((r.rows as { tenant: string; unit: string }[]).map((x) => `${x.tenant}\u0000${x.unit}`));
  let all = true;
  for (const tenant of await importAccounts()) {
    let projects: string[];
    try {
      projects = await projectsOf(tenant);
    } catch (err) {
      opsError("customers.import_unit_failed", err, { tenant, kind: "projects" });
      all = false;
      continue;
    }
    const units = [...SHORT, ...LONG, ...projects.map(projectUnit)];
    for (const u of units) {
      if (done.has(`${tenant}\u0000${u.unit}`)) continue;
      if (now() > until) return false;
      if (!(await workUnit(attempt, tenant, u, until, now, true))) all = false;
    }
  }
  return all;
}

/** Sweep the short-lived sources whole (every run until readiness), from
 *  where the last sweep stopped, so a long list of accounts is gone round
 *  fairly; their own prunes record what they delete too. */
let sweepFrom = 0;
async function sweepShort(until: number, now: () => number): Promise<void> {
  const accounts = await importAccounts();
  const start = sweepFrom;
  for (let n = 0; n < accounts.length; n++) {
    if (now() > until) return;
    const i = (start + n) % accounts.length;
    for (const u of SHORT) await workUnit("short", accounts[i]!, u, until, now, false);
    sweepFrom = (i + 1) % accounts.length;
  }
}

/**
 * One run of the import (every 10 minutes, any worker, one at a time under a
 * named lock): the marker made if there is none, a silent role looked for,
 * the short-lived sources swept, pass 1 worked, and once pass 1 is done and
 * the record-only period is over, pass 2 under an attempt of its own for the
 * settings' revision — then readiness, published only if that revision is
 * still the one in the settings rows (Codex s1b d3 #4).
 */
export async function customerImportRun(opts: { budgetMs?: number; now?: () => number } = {}): Promise<{ phase: string }> {
  if (!databaseEnabled()) return { phase: "no-database" };
  const now = opts.now ?? Date.now;
  const budgetMs = opts.budgetMs ?? 120_000;
  return withNamedLock(
    "customers:import",
    async () => {
      const until = now() + budgetMs;
      const db = ormRequired();
      await checkBeats(now());
      await db.execute(sql`INSERT INTO customer_tracking (key, data) VALUES ('install', '{"generation": 1}'::jsonb) ON CONFLICT (key) DO NOTHING`);
      // A delete an older release made writes no mark: its audit entry is
      // copied into one, so the audit window pruning it later loses no fence
      // (Codex s1b d9 #3).
      await db.execute(sql`
        INSERT INTO customer_tracking (key, data)
        SELECT 'deleted:' || tenant, jsonb_build_object('at', max(at), 'done', true) FROM audit_log WHERE action = 'tenant.deleted' AND tenant IS NOT NULL GROUP BY tenant
        ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
        WHERE (customer_tracking.data->>'at')::timestamptz < (EXCLUDED.data->>'at')::timestamptz`);
      // Rows an earlier account of a name left (a deleter of an older release
      // removes none): gone, as the reads already ignore them.
      await db.execute(sql`DELETE FROM tracked_customers t WHERE t.first_seen_at <= GREATEST(
        COALESCE((SELECT (m.data->>'at')::timestamptz FROM customer_tracking m WHERE m.key = 'deleted:' || t.tenant), '-infinity'::timestamptz),
        COALESCE((SELECT max(a.at) FROM audit_log a WHERE a.tenant = t.tenant AND a.action = 'tenant.deleted'), '-infinity'::timestamptz))`);
      let m = (await markerOn(db, false))!;
      if (enforcingUnder(m, await recordingOn(db))) return { phase: "ready" };
      // At most a third of the run for the sweep: the passes always move on (Codex s1b d4 #6).
      await sweepShort(now() + budgetMs / 3, now);
      const g = m.generation;
      if (!m.pass1At) {
        if (!(await workAttempt(`g${g}:1`, Math.max(0, until - now()), now))) return { phase: "pass1" };
        await db.execute(sql`UPDATE customer_tracking SET data = data || jsonb_build_object('pass1At', now()), updated_at = now() WHERE key = 'install' AND (data->>'generation')::int = ${g}`);
        m = (await markerOn(db, false))!;
      }
      const rec = await recordingOn(db);
      if (!m.pass1At || rec.revision === null || !periodOver(rec, now()) || (m.resetAt && !(rec.from! > Date.parse(m.resetAt)))) return { phase: "record-only" };
      const attempt = `g${g}:2:${rec.revision}`;
      if (m.pass2Attempt !== attempt) {
        // Another revision of the settings is another attempt, with
        // checkpoints of its own; readiness earned under another is gone.
        await db.execute(sql`UPDATE customer_tracking SET data = (data - 'readyAt' - 'revision') || jsonb_build_object('pass2Attempt', ${attempt}::text), updated_at = now() WHERE key = 'install' AND (data->>'generation')::int = ${g}`);
      }
      if (!(await workAttempt(attempt, Math.max(0, until - now()), now))) return { phase: "pass2" };
      // Published in one statement that reads the settings rows' versions
      // itself: a write since makes it publish nothing.
      const [fv, dv] = rec.revision.split(":");
      const r = await db.execute(sql`
        UPDATE customer_tracking SET updated_at = now(),
          data = data || jsonb_build_object('readyAt', now(), 'revision', ${rec.revision}::text)
        WHERE key = 'install' AND data->>'pass2Attempt' = ${attempt} AND (data->>'generation')::int = ${g}
          AND (SELECT version::text FROM platform_settings WHERE key = ${RECORDING_FROM_KEY}) = ${fv}
          AND (SELECT version::text FROM platform_settings WHERE key = ${RECORD_DAYS_KEY}) = ${dv}`);
      if (r.rowCount) opsLog("info", "customers.tracking_ready", { attempt: g, reason: "pass2_done" });
      return { phase: r.rowCount ? "ready" : "pass2" };
    },
    1_000,
  );
}
