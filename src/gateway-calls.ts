// The gateway's calls, kept per account for its own Diagnostics (FOL-581):
// one row per model call, counts and words only (gateway-observe.ts). A call
// must not wait on the database: the pod buffers rows and writes them about
// once a minute in one batch; the id makes a resent batch harmless. A pod that
// dies loses at most its last minute — a diagnostic, not the ledger.
// Database installs only; with none, nothing is kept.

import crypto from "node:crypto";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { gatewayCalls } from "./schema.ts";

export const GATEWAY_CALLS_KEEP_DAYS = 14;
export const GATEWAY_CALLS_FLUSH_MS = 5_000;
const BUFFER_MAX = 5_000;
const CHUNK = 500;

export interface GatewayCallRow {
  id: string; tenant: string; at: Date; key?: string | null; client: string; clientVersion?: string | null;
  /** The answer's `request-id`, and the trace id of the caller's `traceparent` when it sent one (FOL-510). */
  requestId?: string | null; traceId?: string | null;
  provider: string; model: string; status: number; ms: number; inputTokens: number; outputTokens: number;
  tools: number; toolCalls: number; parallelCalls: number; repeatedCalls: number; toolErrors: number;
  stopReason?: string | null; families?: Record<string, number> | null;
}

let buffer: GatewayCallRow[] = [];
let timer: ReturnType<typeof setInterval> | null = null;

export function recordGatewayCallRow(r: Omit<GatewayCallRow, "id" | "at"> & { id?: string; at?: Date }): void {
  if (!databaseEnabled()) return;
  if (buffer.length >= BUFFER_MAX) return; // shed, never grow without bound
  buffer.push({ ...r, id: r.id ?? crypto.randomUUID(), at: r.at ?? new Date() });
  // Whatever process serves the door (the gateway pod, the egress proxy, the
  // platform) flushes its own rows: the first row starts the timer.
  if (!timer) { timer = setInterval(() => void flushGatewayCalls(), GATEWAY_CALLS_FLUSH_MS); timer.unref(); }
}

export async function flushGatewayCalls(): Promise<number> {
  if (!databaseEnabled() || !buffer.length) return 0;
  const rows = buffer;
  buffer = [];
  let written = 0;
  try {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await ormRequired().insert(gatewayCalls).values(rows.slice(i, i + CHUNK).map((r) => ({ ...r, families: r.families ?? null }))).onConflictDoNothing();
      written += Math.min(CHUNK, rows.length - i);
    }
  } catch (err) {
    opsError("gateway_calls.flush_failed", err);
    buffer = [...rows.slice(written), ...buffer].slice(0, BUFFER_MAX);
  }
  return written;
}

export interface CallFilter { days?: number; client?: string; model?: string; minParallel?: number; errorsOnly?: boolean; limit?: number }

/** The newest calls of one account, as the page and the CLI list them. */
export async function recentGatewayCalls(tenant: string, f: CallFilter = {}, now = new Date()) {
  if (!databaseEnabled()) return []; // self-hosted without a database: nothing is kept
  await flushGatewayCalls();
  const since = new Date(now.getTime() - (f.days ?? 1) * 86_400_000);
  const where = [eq(gatewayCalls.tenant, tenant), gte(gatewayCalls.at, since)];
  if (f.client) where.push(eq(gatewayCalls.client, f.client));
  if (f.model) where.push(eq(gatewayCalls.model, f.model));
  if (f.minParallel) where.push(sql`${gatewayCalls.parallelCalls} >= ${f.minParallel}`);
  if (f.errorsOnly) where.push(sql`(${gatewayCalls.status} >= 400 OR ${gatewayCalls.toolErrors} > 0)`);
  return ormRequired().select().from(gatewayCalls).where(and(...where)).orderBy(desc(gatewayCalls.at)).limit(Math.min(Math.max(f.limit ?? 100, 1), 500));
}

/** Totals for one account over a window, by client and by model. */
export async function gatewaySummary(tenant: string, days = 7, now = new Date()) {
  if (!databaseEnabled()) return { days, byClient: [], byModel: [] };
  await flushGatewayCalls();
  const since = new Date(now.getTime() - days * 86_400_000);
  const db = ormRequired();
  const agg = (col: any) => db.select({
    key: col, calls: sql<number>`count(*)::int`, failed: sql<number>`count(*) FILTER (WHERE ${gatewayCalls.status} >= 500)::int`,
    limited: sql<number>`count(*) FILTER (WHERE ${gatewayCalls.status} = 429)::int`,
    p50: sql<number>`coalesce(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${gatewayCalls.ms}),0)::int`,
    p95: sql<number>`coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY ${gatewayCalls.ms}),0)::int`,
    inputTokens: sql<number>`coalesce(sum(${gatewayCalls.inputTokens}),0)::bigint`, outputTokens: sql<number>`coalesce(sum(${gatewayCalls.outputTokens}),0)::bigint`,
    toolCalls: sql<number>`coalesce(sum(${gatewayCalls.toolCalls}),0)::int`, parallelRuns: sql<number>`count(*) FILTER (WHERE ${gatewayCalls.parallelCalls} > 1)::int`,
    repeated: sql<number>`coalesce(sum(${gatewayCalls.repeatedCalls}),0)::int`, toolErrors: sql<number>`coalesce(sum(${gatewayCalls.toolErrors}),0)::int`,
  }).from(gatewayCalls).where(and(eq(gatewayCalls.tenant, tenant), gte(gatewayCalls.at, since))).groupBy(col).orderBy(desc(sql`count(*)`)).limit(50);
  const [byClient, byModel] = await Promise.all([agg(gatewayCalls.client), agg(gatewayCalls.model)]);
  const num = (r: any) => ({ ...r, inputTokens: Number(r.inputTokens), outputTokens: Number(r.outputTokens) });
  return { days, byClient: byClient.map(num), byModel: byModel.map(num) };
}

export async function pruneGatewayCalls(now = new Date(), keepDays = GATEWAY_CALLS_KEEP_DAYS): Promise<number> {
  if (!databaseEnabled()) return 0;
  const gone = await ormRequired().delete(gatewayCalls).where(lt(gatewayCalls.at, new Date(now.getTime() - keepDays * 86_400_000))).returning({ id: gatewayCalls.id });
  return gone.length;
}

export async function deleteGatewayCallsFor(tenant: string): Promise<void> {
  buffer = buffer.filter((r) => r.tenant !== tenant);
  if (databaseEnabled()) await ormRequired().delete(gatewayCalls).where(eq(gatewayCalls.tenant, tenant));
}
