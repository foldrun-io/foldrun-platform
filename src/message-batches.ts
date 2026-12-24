// The worker claims requests in short transactions. Provider calls hold no queue locks.
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import type { PoolClient } from "pg";
import type { ToolContinuation } from "./server-tools.ts";
import { billing, type LoginPool } from "./billing.ts";
import { ormRequired, onConnection, txHolding, transientDatabaseError, type Db } from "./db.ts";
import { batchMeterAttempt, closeCall } from "./model-usage.ts";
import { messageBatches as batches, messageBatchRequests as requests, messageBatchLoginSettlements as loginSettlements, type BatchCounts } from "./schema.ts";
import { listen } from "./pg-listen.ts";
import { setting } from "./settings.ts";

type Batch = typeof batches.$inferSelect;
type Json = Record<string, unknown>;
type ToolExtras = [string, Json][];
type Result = { type: "succeeded"; message: Json; toolExtras?: ToolExtras } | { type: "errored"; error: Json } | { type: "canceled" | "expired" };
export interface BatchWork {
  batch_id: string; custom_id: string; attempt: string; attempts: number; claimedAt: number; refused?: boolean; busyRetries: number; params: Json;
  toolExtras?: ToolExtras;
  continuation: ToolContinuation | null;
  loginRecordPending?: boolean;
  settleLogin?: () => Promise<unknown>;
  tenant: string; key_id: string; customer: string | null; api_version: string | null; search: string | null; headers: Record<string, string>;
}
export type BatchLoginUse = { who: Parameters<LoginPool["record"]>[0]; call: Parameters<LoginPool["record"]>[1]; at: string; round?: string; receipt?: Json };

async function retrySettlement<T>(write: () => Promise<T>): Promise<T> {
  for (let ms = 250; ; ms = Math.min(10_000, ms * 2)) {
    try { return await write(); }
    catch (e) {
      if (!transientDatabaseError(e)) throw e;
      await delay(ms);
    }
  }
}

export async function recordBatchLogin(pool: LoginPool, attempt: string, use: BatchLoginUse, batch?: Pick<BatchWork, "settleLogin">) {
  const usage = pool.batchUsage;
  const now = new Date(use.at);
  // Without provisional accounting, charge the round like a direct call before the next pick.
  if (!usage) return pool.record(use.who, use.call, now).catch(e => opsError("gateway.login_record_failed", e));
  const round = use.round ?? crypto.randomUUID();
  // After a lost COMMIT acknowledgement the request may already have expired
  // and its receipts been settled. The transaction ID still resolves that write.
  let committing: { xid: string; recorded: boolean | undefined } | undefined;
  const write = () => txHolding(async (t, client) => {
    const { rows: [tx] } = await t.execute<{ xid: string; uses: BatchLoginUse[] | null }>(sql`
      SELECT pg_current_xact_id()::text AS xid, (SELECT coalesce(login_usage, '[]'::jsonb)
        FROM message_batch_requests WHERE attempt = ${attempt} AND state = 'running' FOR UPDATE) AS uses`);
    const previous = tx.uses?.find(saved => saved.round === round);
    if (previous) return !!previous.receipt;
    while (committing) {
      const { rows: [prior] } = await t.execute(sql`SELECT pg_xact_status(${committing.xid}::xid8) AS status`);
      if (prior.status === "committed") return committing.recorded;
      if (prior.status === "aborted") break;
      if (prior.status !== "in progress") throw new Error("could not resolve the batch login transaction");
      await delay(250);
    }
    committing = undefined;
    let recorded: boolean | undefined;
    if (!tx.uses) {
      // The provider answered after expiry or revocation. Its login still carried the round.
      await onConnection(client, async () => pool.operatorRecord?.({ ...use.call, ...use.who }, now));
    } else {
      // Roll back partial counters before saving the original use for settlement.
      await client.query("SAVEPOINT batch_login_record");
      let receipt: Json | undefined;
      try {
        receipt = await onConnection(client, () => usage.record(use.who, use.call, now));
      } catch (e) {
        await client.query("ROLLBACK TO SAVEPOINT batch_login_record");
        opsError("gateway.batch_login_record_failed", e);
      }
      await client.query("RELEASE SAVEPOINT batch_login_record");
      await t.execute(sql`UPDATE message_batch_requests
        SET login_usage = coalesce(login_usage, '[]'::jsonb) || ${JSON.stringify([{ ...use, round, receipt }])}::jsonb
        WHERE attempt = ${attempt} AND state = 'running'`);
      recorded = !!receipt;
    }
    committing = { xid: tx.xid, recorded };
    return recorded;
  });
  if (!batch) return retrySettlement(write);
  try { return await write(); }
  catch (e) {
    if (!transientDatabaseError(e)) throw e;
    batch.settleLogin = write;
    return false;
  }
}

// Install missing provisional receipts before the next pick. Counter writes and
// the receipt commit together, so a retry after a lost acknowledgement is safe.
async function replayBatchLogins(w: BatchWork) {
  await txHolding(async (t, client) => {
    const live = and(eq(requests.attempt, w.attempt), eq(requests.attempts, w.attempts), eq(requests.state, "running"));
    const [row] = await t.select({ uses: requests.loginUsage }).from(requests).where(live).for("update");
    if (!row) throw new Error("the batch attempt has ended");
    const uses = row.uses ?? [];
    for (const use of uses) {
      if (use.receipt) continue;
      const usage = billing().loginPool?.()?.batchUsage;
      if (!usage) throw new Error("the batch login pool is unavailable");
      use.receipt = await onConnection(client, () => usage.record(use.who, use.call, new Date(use.at)));
    }
    await t.update(requests).set({ loginUsage: uses }).where(live);
  });
}

async function recordLoginUsage(client: PoolClient, uses: BatchLoginUse[] | null, billable: boolean) {
  if (!uses?.length) return;
  const pool = billing().loginPool?.();
  if (!pool) throw new Error("the batch login pool is unavailable");
  await onConnection(client, async () => {
    for (const { who, call, at, receipt } of uses) {
      if (receipt) {
        if (!pool.batchUsage) throw new Error("the batch login receipt cannot be settled");
        await pool.batchUsage.finish(receipt, billable);
      } else if (billable) await pool.record(who, call, new Date(at));
      else await pool.operatorRecord?.({ ...call, tenant: who.tenant, keyId: who.keyId }, new Date(at));
    }
  });
}
async function queueLoginSettlement(t: Db, attempt: string, uses: BatchLoginUse[] | null, billable: boolean) {
  if (uses?.length) await t.insert(loginSettlements).values({ attempt, uses, billable });
}

async function settleBatchLogins(stopped: () => boolean) {
  const db = ormRequired();
  const due = sql`retry_at <= now()`;
  const ready = await db.select({ attempt: loginSettlements.attempt }).from(loginSettlements)
    .where(due).orderBy(loginSettlements.retryAt).limit(100);
  for (const { attempt } of ready) {
    if (stopped()) return;
    const target = eq(loginSettlements.attempt, attempt);
    try {
      await txHolding(async (t, client) => {
        const [row] = await t.select().from(loginSettlements).where(and(target, due)).for("update", { skipLocked: true });
        if (!row) return;
        await recordLoginUsage(client, row.uses, row.billable);
        await t.delete(loginSettlements).where(target);
      });
    } catch (e) {
      opsError("gateway.batch_login_settlement_failed", e);
      await db.update(loginSettlements).set({ retryAt: sql`now() + interval '1 minute'` }).where(target);
    }
  }
}
type Reply = { status: number; body: Json; retryAfter?: string; retryable?: boolean; toolExtras?: ToolExtras };

export class BatchError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const object = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const error = (message: string, type = "invalid_request_error"): Json => ({ type: "error", error: { type, message } });
const limit = (key: string) => Number(setting(`gateway.batch_${key}`));
// The team can reuse a published extract even when its batch item fails.
const sharedExtract = sql`(provider = 'foldrun' AND model = 'tool:extract' AND batch_artifact_saved)`;

function paramsProblem(p: unknown): string | null {
  if (!object(p)) return "params must be a Messages object";
  if (p.stream === true) return "stream: true is unavailable in batches";
  for (const field of ["speed", "fallbacks"]) if (field in p) return `${field} is unavailable in batches`;
  if (typeof p.max_tokens !== "number" || !Number.isInteger(p.max_tokens) || p.max_tokens < 1) return "max_tokens must be a positive integer";
  if (Array.isArray(p.tools) && p.tools.some(t => t?.type === "wait_20261101")) return "async tools are unavailable in batches";
  if (Array.isArray(p.messages) && p.messages.some(m => Array.isArray(m?.content) &&
    m.content.some((b: unknown) => object(b) && b.type === "tool_result" && "status" in b))) return "async tool_result status is unavailable in batches";
  return null;
}

// JSONB objects cannot hold NUL or unpaired surrogates. Keep their JSON text losslessly.
function forStorage<T>(value: T): T | string {
  const text = JSON.stringify(value);
  return /\\u(?:0000|d[89a-f][0-9a-f]{2})/i.test(text) ? text : value;
}
function fromStorage<T>(value: T | string): T {
  return typeof value === "string" ? JSON.parse(value) : value;
}

export function validateBatch(raw: unknown) {
  if (!object(raw) || !Array.isArray(raw.requests) || !raw.requests.length) throw new BatchError(400, "requests must be a nonempty array");
  if (raw.requests.length > limit("max_requests")) throw new BatchError(400, "too many requests in this batch");
  const ids = new Set<string>();
  return raw.requests.map((r: unknown) => {
    if (!object(r) || !Object.hasOwn(r, "params")) throw new BatchError(400, "each request needs custom_id and params");
    if (typeof r.custom_id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.custom_id)) throw new BatchError(400, "invalid custom_id");
    if (ids.has(r.custom_id)) throw new BatchError(400, "duplicate custom_id");
    ids.add(r.custom_id);
    const problem = paramsProblem(r.params);
    return { customId: r.custom_id, params: problem ? {} : r.params as Json, result: problem ? { type: "errored", error: error(problem) } : null };
  });
}

export async function createBatch(tenant: string, keyId: string, customer: string | null, apiVersion: string | null, headers: Record<string, string>, raw: unknown, search = "",
  extrasFor?: (params: Json) => Promise<[string, Json][]>) {
  const items = validateBatch(raw);
  const extras = new Map<string, [string, Json][]>();
  if (extrasFor) {
    for (let i = 0; i < items.length; i += 500) {
      await Promise.all(items.slice(i, i + 500).map(async item => {
        if (item.result) return;
        const entries = await extrasFor(item.params);
        if (entries.length) extras.set(item.customId, entries);
      }));
    }
  }
  const errored = items.filter(i => i.result).length;
  const counts = { processing: items.length - errored, succeeded: 0, errored, expired: 0, canceled: 0 };
  return ormRequired().transaction(async t => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"message-batches:" + tenant}, 0))`);
    // A submission authenticated before deletion either commits before key revocation
    // (and is swept) or sees the revocation here after waiting for it.
    const key = await t.execute(sql`SELECT 1 FROM api_keys WHERE tenant = ${tenant} AND id = ${keyId}
      AND revoked_at IS NULL AND deleted_at IS NULL FOR SHARE`);
    if (!key.rowCount) throw new BatchError(401, "the submitting API key is no longer active");
    const active = await t.$count(batches, and(eq(batches.tenant, tenant), sql`status <> 'ended'`));
    if (active >= limit("in_progress_per_team")) throw new BatchError(429, "this organization has reached its limit of batches in progress");
    const [b] = await t.insert(batches).values({ id: "msgbatch_" + crypto.randomUUID().replaceAll("-", ""), tenant, keyId, customer, headers, apiVersion, search,
      counts, status: counts.processing ? "in_progress" : "ended", endedAt: counts.processing ? null : sql`now()` }).returning();
    // Chunk the insert so the operator's request limit is independent of Postgres's parameter limit.
    for (let i = 0; i < items.length; i += 500) {
      await t.insert(requests).values(items.slice(i, i + 500).map(r => ({ ...r, batchId: b.id, params: forStorage(r.params),
        toolExtras: forStorage(extras.get(r.customId) ?? null),
        state: r.result ? "errored" : "pending", endedAt: r.result ? sql`now()` : null })));
    }
    return b;
  });
}

function archivedAt(b: Batch) {
  const cutoff = new Date(b.createdAt.getTime() + 29 * 86400_000);
  return b.purged || (b.status === "ended" && cutoff.getTime() <= Date.now()) ? cutoff : null;
}

export function batchView(b: Batch, base: string) {
  const archived = archivedAt(b);
  return { id: b.id, type: "message_batch", processing_status: b.status, request_counts: b.counts,
    created_at: b.createdAt, ended_at: b.endedAt, expires_at: b.expiresAt, cancel_initiated_at: b.cancelInitiatedAt,
    archived_at: archived, results_url: b.status === "ended" && !archived ? `${base}/v1/messages/batches/${b.id}/results` : null };
}

export async function getBatch(tenant: string, id: string, t?: Db) {
  const q = (t ?? ormRequired()).select().from(batches).where(and(eq(batches.tenant, tenant), eq(batches.id, id)));
  const [b] = await (t ? q.for("update") : q);
  if (!b) throw new BatchError(404, "message batch not found");
  return b;
}

export async function listBatches(tenant: string, query: URLSearchParams, base: string) {
  const n = query.get("limit") ?? "20";
  const before = query.get("before_id"), after = query.get("after_id");
  if (!/^\d+$/.test(n) || +n < 1 || +n > 1000 || (before !== null && after !== null)) throw new BatchError(400, "use limit 1..1000 and at most one cursor");
  const cursor = before ?? after;
  let bound;
  if (cursor !== null) {
    await getBatch(tenant, cursor);
    const op = before !== null ? sql`>` : sql`<`;
    bound = sql`(created_at, id) ${op} (SELECT created_at, id FROM message_batches WHERE tenant = ${tenant} AND id = ${cursor})`;
  }
  const order = before !== null ? asc : desc;
  const rows = await ormRequired().select().from(batches).where(and(eq(batches.tenant, tenant), bound))
    .orderBy(order(batches.createdAt), order(batches.id)).limit(+n + 1);
  const data = rows.slice(0, +n).map(b => batchView(b, base));
  if (before !== null) data.reverse();
  return { data, has_more: rows.length > +n, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null };
}

// The parent lock orders claims, cancellation and completion. Counts change with the child rows.
async function moveCounts(t: Db, b: Batch, type: keyof Omit<BatchCounts, "processing">, n: number) {
  const counts = { ...b.counts, processing: b.counts.processing - n, [type]: b.counts[type] + n };
  const [updated] = await t.update(batches).set({ counts, status: counts.processing ? b.status : "ended",
    endedAt: counts.processing ? null : sql`clock_timestamp()`, cancelInitiatedAt: b.cancelInitiatedAt }).where(eq(batches.id, b.id)).returning();
  return updated;
}
async function stopRequests(t: Db, b: Batch, type: "canceled" | "expired", states: ("pending" | "running")[] = type === "expired" ? ["pending", "running"] : ["pending"]) {
  const target = and(eq(requests.batchId, b.id), inArray(requests.state, states));
  // reserveCall holds a share lock on the running request until its hold commits.
  // Lock the attempt before looking for its holds, so a late reserve cannot escape.
  const attempted = and(target, sql`attempt IS NOT NULL`);
  const locked = await t.execute(sql`SELECT count(*)::int AS n FROM (
    SELECT 1 FROM message_batch_requests WHERE ${attempted} FOR UPDATE
  ) AS attempts`);
  if (locked.rows[0].n) {
    // The statement after the lock sees holds committed while we waited.
    await t.execute(sql`UPDATE model_usage SET batch_billable = ${sharedExtract} WHERE tenant = ${b.tenant} AND batch_attempt IN
      (SELECT attempt FROM message_batch_requests WHERE ${attempted})`);
    await t.execute(sql`INSERT INTO message_batch_login_settlements (attempt, uses, billable)
      SELECT attempt, login_usage, false FROM message_batch_requests WHERE ${attempted} AND jsonb_array_length(login_usage) > 0`);
  }
  const r = await t.update(requests).set({ state: type, continuation: null, loginUsage: null, attempt: null, result: { type }, endedAt: sql`clock_timestamp()` })
    .where(target);
  if (states.includes("running") && locked.rows[0].n) await t.execute(sql`SELECT pg_notify('message_batch_stopped', ${b.id})`);
  return moveCounts(t, b, type, r.rowCount ?? 0);
}
export function cancelBatch(tenant: string, id: string) {
  return ormRequired().transaction(async t => {
    const b = await getBatch(tenant, id, t);
    if (b.status === "ended") throw new BatchError(400, "this batch has already ended");
    const [clock] = (await t.execute(sql`SELECT clock_timestamp() AS at, expires_at <= clock_timestamp() AS expired
      FROM message_batches WHERE id = ${id}`)).rows as { at: Date | string; expired: boolean }[];
    b.cancelInitiatedAt ??= new Date(clock.at);
    b.status = "canceling";
    return stopRequests(t, b, clock.expired ? "expired" : "canceled");
  });
}

/** Called in the transaction that revokes the team's keys, taking the same parent locks as the workers. */
export async function cancelTenantBatchRequests(t: Db, tenant: string) {
  const active = await t.select().from(batches).where(and(eq(batches.tenant, tenant), sql`status <> 'ended'`)).orderBy(batches.id).for("update");
  for (const b of active) await stopRequests(t, b, "canceled", ["pending", "running"]);
}

export async function deleteTenantBatches(tenant: string) {
  const db = ormRequired();
  // closeCall takes its own transaction for the counters and any funded hold.
  // The cancellation decision is durable, so a failed close can be retried on the next delete.
  const holds = await db.execute(sql`SELECT id FROM model_usage WHERE tenant = ${tenant}
    AND batch_attempt IS NOT NULL AND batch_billable = false AND status = 'open'`);
  for (const row of holds.rows) await closeCall(String(row.id), { estimated: true, costUsd: 0 });
  // Spare a new account provisioned under the same name after revocation.
  // The FK removes each deleted batch's requests, including stored results and continuations.
  await db.delete(batches).where(and(eq(batches.tenant, tenant), sql`NOT EXISTS (
    SELECT 1 FROM api_keys k WHERE k.tenant = ${batches.tenant} AND k.id = ${batches.keyId} AND k.revoked_at IS NULL)`));
}
export function deleteBatch(tenant: string, id: string) {
  return ormRequired().transaction(async t => {
    const b = await getBatch(tenant, id, t);
    if (b.status !== "ended") throw new BatchError(400, "only an ended batch can be deleted");
    await t.delete(batches).where(eq(batches.id, id));
    return { id, type: "message_batch_deleted" };
  });
}

export async function batchResults(tenant: string, id: string, restoreExtras?: (entries: ToolExtras) => Promise<void>) {
  const b = await getBatch(tenant, id);
  if (b.status !== "ended") throw new BatchError(400, "batch results are available once processing ends");
  if (archivedAt(b)) throw new BatchError(404, "batch results have expired");
  return (async function* () {
    let cursor = "";
    let remaining = b.counts.succeeded + b.counts.errored + b.counts.expired + b.counts.canceled;
    while (remaining > 0) {
      const rows = await ormRequired().select({ custom_id: requests.customId, result: requests.result }).from(requests)
        .where(and(eq(requests.batchId, id), gt(requests.customId, cursor))).orderBy(requests.customId).limit(32);
      if (!rows.length) throw new Error("the batch results were deleted during download");
      for (const { custom_id, result: stored } of rows) {
        const result = fromStorage(stored as Result | string);
        if (result.type === "succeeded" && result.toolExtras) {
          await restoreExtras?.(result.toolExtras);
          delete result.toolExtras;
        }
        yield JSON.stringify({ custom_id, result }) + "\n";
      }
      cursor = rows.at(-1)!.custom_id;
      remaining -= rows.length;
    }
  })();
}

async function claim(stopped: () => boolean): Promise<BatchWork | undefined> {
  return ormRequired().transaction(async t => {
    // Only the capacity check and claim share this lock across workers.
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('message-batch-capacity', 0))`);
    if (stopped()) return;
    const held = JSON.stringify([...heldBack].filter(([, h]) => h.until > Date.now()).map(([k]) => k));
    const selected = await t.execute(sql`WITH running AS MATERIALIZED (
      SELECT b.tenant FROM message_batch_requests r JOIN message_batches b ON b.id = r.batch_id WHERE r.state = 'running'
    )
    SELECT b.id, b.tenant, b.key_id, b.customer, b.api_version, b.search, b.headers, p.custom_id
    FROM message_batches b CROSS JOIN LATERAL (
      SELECT r.custom_id FROM message_batch_requests r WHERE r.batch_id = b.id AND r.state = 'pending'
        AND (r.retry_at IS NULL OR r.retry_at <= now()) ORDER BY r.custom_id LIMIT 1
    ) p WHERE b.status = 'in_progress' AND b.expires_at > clock_timestamp()
      AND NOT jsonb_exists(${held}::jsonb, 'key:' || b.key_id)
      AND (b.customer IS NULL OR NOT jsonb_exists(${held}::jsonb, 'customer:' || b.tenant || '/' || b.customer))
      AND (SELECT count(*) FROM running) < ${limit("concurrency")}
      AND (SELECT count(*) FROM running WHERE tenant = b.tenant) < ${limit("concurrency_per_team")}
    ORDER BY b.created_at, b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED`);
    const b = selected.rows[0] as Pick<BatchWork, "tenant" | "key_id" | "customer" | "api_version" | "search" | "headers" | "custom_id"> & { id: string } | undefined;
    if (!b || stopped()) return;
    const newAttempt = crypto.randomUUID();
    const [r] = await t.update(requests).set({ state: "running", attempt: sql`coalesce(attempt, ${newAttempt})`, attempts: sql`attempts + 1`, startedAt: sql`now()`, heartbeat: sql`now()` })
      .where(and(eq(requests.batchId, b.id), eq(requests.customId, b.custom_id), eq(requests.state, "pending")))
      .returning({ params: requests.params, toolExtras: requests.toolExtras, busyRetries: requests.busyRetries, attempts: requests.attempts, attempt: requests.attempt, continuation: requests.continuation, uses: requests.loginUsage });
    if (r) return { ...b, batch_id: b.id, attempt: r.attempt!, attempts: r.attempts, claimedAt: Date.now(), busyRetries: r.busyRetries,
      toolExtras: fromStorage(r.toolExtras) ?? undefined, continuation: fromStorage(r.continuation), params: fromStorage<Json>(r.params as Json | string),
      loginRecordPending: r.uses?.some(use => !use.receipt) };
  });
}

type Executor = (w: BatchWork, signal: AbortSignal) => Promise<Reply>;
type Claim = Pick<BatchWork, "tenant" | "batch_id" | "custom_id" | "attempt" | "attempts">;

async function finish(w: Claim, result: Result, opts: { retryAt?: Date; continuation?: ToolContinuation | null; staleMs?: number; undispatched?: boolean; busyRetry?: boolean } = {}) {
  const { retryAt, continuation, staleMs, undispatched } = opts;
  await ormRequired().transaction(async t => {
    const b = await getBatch(w.tenant, w.batch_id, t);
    const live = and(eq(requests.batchId, b.id), eq(requests.customId, w.custom_id), eq(requests.state, "running"), eq(requests.attempt, w.attempt), eq(requests.attempts, w.attempts),
      staleMs === undefined ? undefined : sql`heartbeat < now() - ${staleMs} * interval '1 millisecond'`);
    const [r] = await t.select({ loginUsage: requests.loginUsage }).from(requests).where(live).for("update");
    if (!r) return;
    // Check the database clock under both locks, even for a successful reply between sweeps.
    const [{ expired }] = (await t.execute(sql`SELECT expires_at <= clock_timestamp() AS expired FROM message_batches WHERE id = ${b.id}`)).rows;
    let retry = retryAt;
    if (expired || (retry && b.status === "canceling")) {
      result = { type: expired ? "expired" : "canceled" };
      retry = undefined;
    }
    const resume = retry ? continuation : null;
    const keepAttempt = !!retry && (!!resume || !!undispatched);
    // `attempt` is what the item is charged under and may be kept; `attempts` is what this claim is told apart by, and
    // is never given back: a repeat of this write that lands late (its first answer lost) must not match a later claim.
    const nextAttempt = retry ? (keepAttempt ? w.attempt : crypto.randomUUID()) : null;
    await t.update(requests).set({ state: retry ? "pending" : result.type, result: retry ? null : forStorage(result),
      ...(retry && opts.busyRetry ? { busyRetries: sql`busy_retries + 1` } : {}),
      attempt: nextAttempt, continuation: resume ? forStorage(resume) : null, loginUsage: keepAttempt ? r.loginUsage : null, heartbeat: null, retryAt: retry ?? null, endedAt: retry ? null : sql`clock_timestamp()` })
      .where(live);
    // A retry before the first model reply can already own a paid media read.
    // Carry that hold into the next attempt, including a close still in flight.
    // The refused model round and any login usage retain their own decision.
    if (keepAttempt) return;
    if (nextAttempt) await t.execute(sql`UPDATE model_usage SET batch_attempt = ${nextAttempt}
      WHERE batch_attempt = ${w.attempt} AND ${sharedExtract}
      AND status = 'open' AND settled_key IS NULL AND batch_billable IS NULL`);
    await queueLoginSettlement(t, w.attempt, r.loginUsage, result.type === "succeeded");
    // An item that errors still pays for the rounds it used, as the same call
    // sent directly would (B, 19 Dec 2026): a row whose outcome the provider
    // measured is a round it answered. An estimate (no usage came back, as when
    // a worker or login is lost) and a media read (its own rule above) stay
    // free, as do canceled and expired items.
    const used = result.type === "errored"
      ? sql`(batch_outcome IS NOT NULL AND NOT coalesce((batch_outcome->>'estimated')::boolean, false) AND NOT (provider = 'foldrun' AND model = 'tool:extract'))`
      : sql`false`;
    await t.execute(sql`UPDATE model_usage SET batch_billable = ${result.type === "succeeded"} OR ${sharedExtract} OR ${used} WHERE batch_attempt = ${w.attempt}`);
    if (!retry) await moveCounts(t, b, result.type, 1);
  });
}

async function dispatch(w: BatchWork, call: Executor, signal: AbortSignal): Promise<Reply> {
  if (w.loginRecordPending) {
    try {
      await replayBatchLogins(w);
      w.loginRecordPending = false;
    } catch (e) {
      opsError("gateway.batch_login_record_failed", e);
      return { status: 503, body: error("waiting for login usage", "api_error") };
    }
  }
  return batchMeterAttempt.run(w.attempt, () => call(w, signal));
}

/**
 * Whose room was full, when the door turned this item away for that: its key's or its customer's own minute or open
 * calls, often filled by their direct calls or polling. Nothing was sent, so the item waits for room, however often: it
 * never spends a retry and never comes back errored (the batch's own expiry is the bound). A provider's 429 is not this,
 * and has none of these codes.
 */
export function doorHadNoRoom(reply: Pick<Reply, "status" | "body">): NoRoom | null {
  if (reply.status !== 429) return null;
  const code = (reply.body as { error?: { code?: unknown } }).error?.code;
  if (code === "too_many_open" || code === "key_rate") return { whose: "key", calls: code === "too_many_open" };
  return code === "customer_rate" || code === "customer_concurrency" ? { whose: "customer", calls: code === "customer_concurrency" } : null;
}
/** `calls`: its open calls were full, else its minute. */
interface NoRoom { whose: "key" | "customer"; calls: boolean }

async function run(w: BatchWork, call: Executor, signal: AbortSignal) {
  let reply: Reply;
  try { reply = await dispatch(w, call, signal); }
  catch (e) {
    opsError("gateway.batch_call_failed", e, { tenant: w.tenant });
    reply = { status: 500, body: error("the batch call could not be completed", "api_error") };
  }
  const succeeded = reply.status === 200 && reply.body.type === "message";
  const result: Result = succeeded ? { type: "succeeded", message: reply.body, toolExtras: reply.toolExtras } : { type: "errored", error: reply.body };
  let retryAt: Date | undefined;
  const busy = reply.retryable ?? (reply.status === 429 || reply.status === 529 || (reply.status === 503 && !!reply.retryAfter));
  const noRoom = doorHadNoRoom(reply);
  if (!noRoom) letGo(w);
  if (w.loginRecordPending && reply.status === 503) retryAt = new Date(Date.now() + 60_000);
  else if (noRoom || (busy && w.busyRetries < limit("retries"))) {
    const hint = reply.retryAfter;
    const ms = hint && /^\d+$/.test(hint) ? Number(hint) * 1000 : hint ? Date.parse(hint) - Date.now() : 0;
    if (noRoom) retryAt = holdBack(w, noRoom, ms || 0);
    else retryAt = new Date(Date.now() + Math.min(86400_000, Math.max(1000 * 2 ** Math.min(w.busyRetries + 1, 12), ms || 0)));
  }
  // A lost commit acknowledgement retries only the result write. The claim fences the retry.
  await retrySettlement(async () => {
    if (w.settleLogin) {
      await w.settleLogin();
      w.settleLogin = undefined;
    }
    try { await finish(w, result, { retryAt, continuation: w.continuation, undispatched: !!noRoom, busyRetry: !w.loginRecordPending && !noRoom }); }
    catch (e) { if (!(e instanceof BatchError && e.status === 404)) throw e; }
  });
}

async function settleBatchCalls(stopped: () => boolean) {
  const silentBefore = new Date(Date.now() - 15 * 60_000);
  const ready = await ormRequired().execute(sql`SELECT id, provider, batch_billable AND batch_outcome IS NULL AS abandoned
    FROM model_usage WHERE batch_attempt IS NOT NULL AND batch_billable IS NOT NULL AND status = 'open' AND settled_key IS NULL
    AND (batch_settle_after IS NULL OR batch_settle_after <= now())
    AND (NOT batch_billable OR batch_outcome IS NOT NULL OR (
      coalesce(batch_last_seen_at, created_at) < ${silentBefore} AND NOT (provider = 'foldrun' AND model = 'tool:code_run')
      AND NOT EXISTS (SELECT 1 FROM tool_calls WHERE hold_id = model_usage.id AND NOT hold_settled)))
    ORDER BY coalesce(batch_settle_after, created_at), id LIMIT 100 FOR UPDATE SKIP LOCKED`);
  for (const row of ready.rows) {
    if (stopped()) return;
    const outcome = row.abandoned && row.provider === "foldrun" ? { estimated: true as const, costUsd: 0 } : { estimated: true as const };
    try {
      await closeCall(String(row.id), outcome, new Date(), { skipLocked: true, silentBefore: row.abandoned ? silentBefore : undefined, atEstimate: !!row.abandoned });
    } catch (e) {
      opsError("gateway.batch_charge_close_failed", e);
      await ormRequired().execute(sql`UPDATE model_usage SET batch_settle_after = now() + interval '1 minute'
        WHERE id = ${row.id} AND batch_attempt IS NOT NULL AND status = 'open' AND settled_key IS NULL`);
    }
  }
}

async function maintenance(staleMs: number, stopped: () => boolean) {
  const db = ormRequired();
  const abandoned = await db.execute(sql`SELECT r.batch_id, r.custom_id, r.attempt, r.attempts, b.tenant FROM message_batch_requests r
    JOIN message_batches b ON b.id = r.batch_id WHERE r.state = 'running' AND heartbeat < now() - ${staleMs} * interval '1 millisecond' LIMIT 100`);
  for (const w of abandoned.rows as Claim[]) {
    if (stopped()) return;
    // A worker lost after dispatch may already have used a tool. Never replay it.
    await finish(w, { type: "errored", error: error("the worker stopped before recording the outcome", "api_error") }, { staleMs })
      .catch(e => opsError("gateway.batch_recovery_failed", e, { tenant: w.tenant, jobId: w.batch_id, requestId: w.attempt }));
  }
  const due = sql`status <> 'ended' AND expires_at <= now()`;
  const old = sql`NOT purged AND status = 'ended' AND created_at <= now() - interval '29 days'`;
  for (const condition of [due, old]) {
    if (stopped()) return;
    const candidates = await db.select({ id: batches.id }).from(batches).where(condition).limit(10);
    for (const { id } of candidates) {
      if (stopped()) return;
      await db.transaction(async t => {
        const [b] = await t.select().from(batches).where(and(eq(batches.id, id), condition)).for("update", { skipLocked: true });
        if (!b) return;
        if (b.status !== "ended") await stopRequests(t, b, "expired");
        else {
          await t.delete(requests).where(eq(requests.batchId, id));
          await t.update(batches).set({ purged: true }).where(eq(batches.id, id));
        }
      }).catch(e => opsError("gateway.batch_maintenance_failed", e, { jobId: id }));
    }
  }
  if (!stopped()) await settleBatchCalls(stopped);
  if (!stopped()) await settleBatchLogins(stopped);
}

/**
 * The keys and customers the door had no room for, and until when none of their items is claimed, whichever batch it is
 * in: tried again at once, a batch of thousands would take every claim to be refused, and leave none for the other
 * organizations. Each refusal after a wait doubles the next one, up to a cap. For open calls, the batch's own are some
 * of them: one that ends makes room, so it ends the hold, and while one is running the wait does not grow. A full
 * minute ends by the clock, so there only an item claimed since that got in ends it. One process's own: a second worker
 * learns it with one refusal, which costs no minute.
 */
export const heldBack = new Map<string, { until: number; wait: number; since: number; grew: boolean; calls: boolean }>();
const HOLD_FIRST_MS = 2_000, HOLD_CAP_MS = 60_000;
const holdKey = (w: Pick<BatchWork, "tenant" | "key_id" | "customer">, whose: "key" | "customer") => whose === "key" ? `key:${w.key_id}` : `customer:${w.tenant}/${w.customer}`;

/** Holds the full key or customer; answers when this item may be tried again. */
function holdBack(w: BatchWork, full: NoRoom, hintMs: number): Date {
  w.refused = true;
  const now = Date.now(), k = holdKey(w, full.whose), last = heldBack.get(k);
  const running = full.calls && [...active.keys()].some(o => !o.refused && holdKey(o, full.whose) === k);
  // Refused by the same full room as the item that began the hold: one round of refusals grows the wait once.
  const sameRound = last !== undefined && w.claimedAt <= last.since;
  if (!sameRound || !(running || last.grew)) {
    const again = last !== undefined && now < last.until + HOLD_CAP_MS;
    const wait = !again ? HOLD_FIRST_MS : running ? last.wait : Math.min(HOLD_CAP_MS, last.wait * 2);
    for (const [old, h] of heldBack) if (h.until + HOLD_CAP_MS <= now) heldBack.delete(old);
    heldBack.set(k, { until: now + Math.min(HOLD_CAP_MS, Math.max(wait, hintMs)), wait, since: now, grew: !again || !running, calls: full.calls });
  }
  // The hold is what this item waits for: when that ends early, the item is due.
  return new Date(full.calls ? now : heldBack.get(k)!.until);
}
/** This item got in, and is done. */
function letGo(w: BatchWork) {
  for (const k of [holdKey(w, "key"), holdKey(w, "customer")]) {
    const h = heldBack.get(k);
    if (h && (h.calls || h.since < w.claimedAt)) heldBack.delete(k);
  }
}

const active = new Map<BatchWork, AbortController>();
let maintaining = false;
let watchingStops = false;
function watchStops() {
  if (watchingStops) return;
  watchingStops = true;
  listen("message_batch_stopped", id => {
    for (const [w, controller] of active) if (w.batch_id === id) controller.abort();
  });
}
export function activeBatchCalls() { return active.size; }
/** Whether a settling pass is still going: a tick waits one second for it and moves on. */
export function batchMaintenanceRunning() { return maintaining; }
// Called by the existing queue tick. It waits for claims, never for a provider.
export async function tickMessageBatches(staleMs: number, call: Executor, stopped = () => false) {
  if (stopped()) return;
  watchStops();
  if (active.size) await ormRequired().execute(sql`UPDATE message_batch_requests SET heartbeat = now() WHERE state = 'running'
    AND attempt IN (${sql.join([...active.keys()].map(w => sql`${w.attempt}`), sql`,`)}) AND heartbeat < now() - ${staleMs / 3} * interval '1 millisecond'`);
  if (!stopped() && !maintaining) {
    // Give recovery a head start, but keep claiming while a slow pass finishes.
    maintaining = true;
    const pass = maintenance(staleMs, stopped).catch(e => opsError("gateway.batch_maintenance_failed", e))
      .finally(() => { maintaining = false; });
    await Promise.race([pass, delay(1000, undefined, { ref: false })]);
  }
  // LISTEN can miss a commit during reconnect (or be disabled). Check the
  // snapshot only: another local tick can claim new work during this read.
  const snapshot = [...active];
  if (snapshot.length) {
    const live = await ormRequired().select({ attempt: requests.attempt }).from(requests)
      .where(and(eq(requests.state, "running"), inArray(requests.attempt, snapshot.map(([w]) => w.attempt))));
    const running = new Set(live.map(r => r.attempt));
    for (const [w, controller] of snapshot) if (!running.has(w.attempt)) controller.abort();
  }
  for (let i = 0; !stopped() && i < limit("concurrency"); i++) {
    const w = await claim(stopped);
    if (!w) break;
    if (stopped()) {
      // A deadline or SIGTERM can land while COMMIT is in flight. Give back exactly this claim.
      await finish(w, { type: "canceled" }, { retryAt: new Date(), continuation: w.continuation, undispatched: true });
      break;
    }
    const controller = new AbortController();
    active.set(w, controller);
    void run(w, call, controller.signal).catch(e => opsError("gateway.batch_finish_failed", e, { tenant: w.tenant })).finally(() => {
      active.delete(w);
    });
  }
}
