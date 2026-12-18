// The opt-in trace (FOL-581). Off unless an admin of the account switches it
// on, for minutes, and then only for that account's own calls: it keeps what
// the model asked its tools to do (the tool's name and input, secrets masked,
// cut) so "the app opens a window per step" can be read call by call. It never
// keeps a prompt, the model's text or a tool's result, and it never goes to a
// log or a metric: only to the account's own admin, through
// /v1/organization/diagnostics/trace. Expires by itself, rows pruned after a day,
// deleted with the account.

import crypto from "node:crypto";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { maskPatterns } from "../../foldrun-core/src/capture.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { gatewayTrace, gatewayTraceSteps } from "./schema.ts";

export const TRACE_MAX_MINUTES = 120;
export const TRACE_KEEP_HOURS = 24;
const INPUT_CAP = 2000;
const STEPS_PER_CALL = 20;
const REFRESH_MS = 10_000;

export interface TraceStep { tool: string; input: string }

let active = new Map<string, number>(); // tenant -> until (ms)
let loadedAt = 0;
let loading: Promise<void> | null = null;

/** Is this account's trace on? Answered from a copy refreshed every 10 s, so a call never waits on the database. */
export function traceActive(tenant: string, now = Date.now()): boolean {
  if (!databaseEnabled()) return false;
  if (now - loadedAt > REFRESH_MS && !loading) {
    loading = (async () => {
      try {
        const rows = await ormRequired().select().from(gatewayTrace).where(gt(gatewayTrace.until, new Date()));
        active = new Map(rows.map((r) => [r.tenant, r.until.getTime()]));
        loadedAt = Date.now();
      } catch { loadedAt = Date.now(); } finally { loading = null; }
    })();
  }
  return (active.get(tenant) ?? 0) > now;
}

/** For tests and for the switch itself: make the copy current at once. */
export function setTraceCopy(tenant: string, untilMs: number | null): void {
  if (untilMs === null) active.delete(tenant); else active.set(tenant, untilMs);
  loadedAt = Date.now();
}

export async function startTrace(tenant: string, minutes: number, by: string | null): Promise<{ on: true; until: string }> {
  const m = Math.min(Math.max(Math.floor(minutes) || 30, 1), TRACE_MAX_MINUTES);
  const until = new Date(Date.now() + m * 60_000);
  await ormRequired().insert(gatewayTrace).values({ tenant, until, startedBy: by })
    .onConflictDoUpdate({ target: gatewayTrace.tenant, set: { until, startedBy: by } });
  setTraceCopy(tenant, until.getTime());
  opsLog("info", "gateway.trace_on", { tenant });
  return { on: true, until: until.toISOString() };
}

export async function stopTrace(tenant: string, forget = false): Promise<void> {
  if (!databaseEnabled()) return;
  await ormRequired().delete(gatewayTrace).where(eq(gatewayTrace.tenant, tenant));
  if (forget) await ormRequired().delete(gatewayTraceSteps).where(eq(gatewayTraceSteps.tenant, tenant));
  setTraceCopy(tenant, null);
  opsLog("info", "gateway.trace_off", { tenant });
}

export async function traceView(tenant: string, limit = 200) {
  if (!databaseEnabled()) return { on: false, until: null as string | null, steps: [] as unknown[] };
  const db = ormRequired();
  const [state] = await db.select().from(gatewayTrace).where(eq(gatewayTrace.tenant, tenant));
  const on = Boolean(state && state.until.getTime() > Date.now());
  const steps = await db.select().from(gatewayTraceSteps).where(eq(gatewayTraceSteps.tenant, tenant)).orderBy(desc(gatewayTraceSteps.at)).limit(Math.min(Math.max(limit, 1), 500));
  return { on, until: on ? state!.until.toISOString() : null, steps };
}

/** Keep what the model asked its tools to do on one call. Masked, cut, bounded; never throws into the call. */
export async function recordTraceSteps(tenant: string, callId: string, client: string, steps: TraceStep[]): Promise<void> {
  if (!databaseEnabled() || !steps.length) return;
  try {
    await ormRequired().insert(gatewayTraceSteps).values(steps.slice(0, STEPS_PER_CALL).map((s) => ({
      id: crypto.randomUUID(), tenant, callId, client,
      tool: /^[A-Za-z0-9_.:-]{1,64}$/.test(s.tool) ? s.tool : "other",
      input: maskPatterns(s.input).slice(0, INPUT_CAP),
    })));
  } catch { /* a trace never fails a call */ }
}

export async function pruneGatewayTrace(now = new Date()): Promise<number> {
  if (!databaseEnabled()) return 0;
  const db = ormRequired();
  await db.delete(gatewayTrace).where(lt(gatewayTrace.until, now));
  const gone = await db.delete(gatewayTraceSteps).where(and(lt(gatewayTraceSteps.at, new Date(now.getTime() - TRACE_KEEP_HOURS * 3_600_000)))).returning({ id: gatewayTraceSteps.id });
  return gone.length;
}

export async function deleteGatewayTraceFor(tenant: string): Promise<void> {
  active.delete(tenant);
  if (!databaseEnabled()) return;
  const db = ormRequired();
  await db.delete(gatewayTrace).where(eq(gatewayTrace.tenant, tenant));
  await db.delete(gatewayTraceSteps).where(eq(gatewayTraceSteps.tenant, tenant));
}
