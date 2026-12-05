// The direct tool routes' one claim store (FOL-520): POST /v1/search, /v1/fetch, /v1/debate and their polls
// (foldrun-infra docs/api-tool-endpoints-plan.md, "One contract for all nine"). browse, review and docs keep their
// own stores until their own slices move them here (FOL-520 slices 5–6b): review's claim (review-calls.ts) stays
// the one authority for review and docs while an older pod may still claim there.
//
// A row is an invocation the gateway owns. It is written:
//   - at the claim, before any hold or dispatch, when the caller sent an Idempotency-Key (bound to the tenant, the
//     key, the end customer and the tool; the input's fingerprint refuses another call under it with a 422);
//   - when a call without a key answers 202 (its wait ran out, or it asked wait=0): the work goes on, detached from
//     the caller's socket, and is never queued a second time.
// A call without a key that finishes inside its wait writes nothing (a lost 200 retried without a key is a new call,
// as on the main API).
//
// The first HTTP answer is kept apart from the live state: a replay under the key answers what the first caller got
// (a 200 with its envelope, or the 202 again), and only a row whose first answer was a 202 is pollable.
//
// Money: the meter's hold (holdToolCall, a model_usage row) is recorded on the row. Whoever ends the row settles the
// hold from the row's outcome — charged when it succeeded, nothing when it failed — and marks it settled; the sweep
// (sweepToolCalls) does the same for a row a dead replica left: a running row past its deadline ends failed with
// outcome_unknown and its hold is given back (a failed call is never charged to the customer, even when the vendor
// billed us), a finished row whose hold was never marked settled is settled from its state. So every invocation
// has exactly one meter entry and is settled once.
//
// Postgres when the platform has a database; a map in memory otherwise (one process, the tests).

import { captureBeforePrune } from "./tracked-customers.ts";
import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { databaseEnabled, ormRequired } from "./db.ts";
import { closeCall } from "./model-usage.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";

export type DirectTool = "search" | "fetch" | "debate";
export type ToolState = "running" | "succeeded" | "failed";

/** What a finished call is: its result, or its error, and the usage it was metered for. */
export type ToolOutcome =
  | { state: "succeeded"; result: unknown; usage: Record<string, unknown> }
  | { state: "failed"; error: { type: string; message: string }; usage: Record<string, unknown> };

export interface ToolCallRow {
  id: string;
  tenant: string;
  keyId: string;
  customer: string;
  tool: DirectTool;
  idem: string | null;
  fingerprint: string;
  owner: string;
  state: ToolState;
  firstStatus: number | null;
  firstBody: unknown;
  result: unknown;
  error: { type: string; message: string } | null;
  usage: Record<string, unknown> | null;
  holdId: string | null;
  holdUsd: number | null;
  holdSettled: boolean;
  deadlineAt: number;
  createdAt: number;
  finishedAt: number | null;
  expiresAt: number;
}

/** How long a call's answer is kept (and pollable): a day, as extract's and code's are. */
export const KEEP_MS = 24 * 3600_000;
/** How long past its deadline a running row is left to its owner before the sweep ends it (the owner may be slow,
 *  not dead): a call is cut at its deadline by its own signal, so this is only the time its last writes take. */
export const STALE_GRACE_MS = 2 * 60_000;

export function newToolCallId(tool: DirectTool): string {
  return `${tool}_${crypto.randomBytes(12).toString("base64url")}`;
}

/** The fingerprint of a call: its tool, input and options, as JSON with keys sorted (two spellings of one object
 *  are one call). */
export function fingerprintOf(tool: DirectTool, input: unknown, options: unknown): string {
  const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v);
  return crypto.createHash("sha256").update(JSON.stringify([tool, sorted(input), sorted(options)])).digest("hex");
}

/** The tool routes' one envelope for a row: `{id, tool, status, result | error, usage, expires_at}`. */
export function envelopeOf(r: Pick<ToolCallRow, "id" | "tool" | "state" | "result" | "error" | "usage" | "expiresAt">): Record<string, unknown> {
  return {
    id: r.id,
    tool: r.tool,
    status: r.state,
    ...(r.state === "succeeded" ? { result: r.result } : {}),
    ...(r.state === "failed" && r.error ? { error: r.error } : {}),
    usage: r.state === "running" ? null : (r.usage ?? null),
    expires_at: new Date(r.expiresAt).toISOString(),
  };
}

// ------------------------------------------------------------------ memory

const mem = new Map<string, ToolCallRow>();
const memIdem = (tenant: string, keyId: string, customer: string, tool: string, idem: string) => [tenant, keyId, customer, tool, idem].join("\u0000");
const memByIdem = new Map<string, string>();

export function resetToolCallsForTests(): void {
  mem.clear();
  memByIdem.clear();
}

// ------------------------------------------------------------------ rows

type DbRow = {
  id: string;
  tenant: string;
  key_id: string;
  customer: string;
  tool: string;
  idem: string | null;
  fingerprint: string;
  owner: string;
  state: string;
  first_status: number | null;
  first_body: unknown;
  result: unknown;
  error: unknown;
  usage: unknown;
  hold_id: string | null;
  hold_usd: string | null;
  hold_settled: boolean;
  deadline_at: Date | string;
  created_at: Date | string;
  finished_at: Date | string | null;
  expires_at: Date | string;
};
const ms = (v: Date | string) => (v instanceof Date ? v.getTime() : Date.parse(v));
function fromDb(r: DbRow): ToolCallRow {
  return {
    id: r.id,
    tenant: r.tenant,
    keyId: r.key_id,
    customer: r.customer,
    tool: r.tool as DirectTool,
    idem: r.idem,
    fingerprint: r.fingerprint,
    owner: r.owner,
    state: r.state as ToolState,
    firstStatus: r.first_status,
    firstBody: r.first_body,
    result: r.result,
    error: (r.error as ToolCallRow["error"]) ?? null,
    usage: (r.usage as ToolCallRow["usage"]) ?? null,
    holdId: r.hold_id,
    holdUsd: r.hold_usd === null ? null : Number(r.hold_usd),
    holdSettled: r.hold_settled,
    deadlineAt: ms(r.deadline_at),
    createdAt: ms(r.created_at),
    finishedAt: r.finished_at === null ? null : ms(r.finished_at),
    expiresAt: ms(r.expires_at),
  };
}

export interface NewCall {
  id: string;
  tenant: string;
  keyId: string;
  customer: string;
  tool: DirectTool;
  idem: string | null;
  fingerprint: string;
  deadlineMs: number;
}

export type Claim =
  | { kind: "new"; id: string; owner: string }
  /** The key's first answer, to send again (a 200 with the envelope as it was, or the same 202). */
  | { kind: "replay"; status: number; body: unknown; id: string }
  | { kind: "conflict" }
  | { kind: "running" };

function rowOf(c: NewCall, owner: string, now: number, first: { status: number; body: unknown } | null, hold: { id: string; usd: number } | null = null): ToolCallRow {
  return {
    id: c.id,
    tenant: c.tenant,
    keyId: c.keyId,
    customer: c.customer,
    tool: c.tool,
    idem: c.idem,
    fingerprint: c.fingerprint,
    owner,
    state: "running",
    firstStatus: first?.status ?? null,
    firstBody: first?.body ?? null,
    result: null,
    error: null,
    usage: null,
    holdId: hold?.id ?? null,
    holdUsd: hold?.usd ?? null,
    holdSettled: false,
    deadlineAt: now + c.deadlineMs,
    createdAt: now,
    finishedAt: null,
    expiresAt: now + KEEP_MS,
  };
}

async function insertRow(r: ToolCallRow): Promise<boolean> {
  if (!databaseEnabled()) {
    if (r.idem !== null) {
      const k = memIdem(r.tenant, r.keyId, r.customer, r.tool, r.idem);
      const had = memByIdem.get(k);
      if (had && mem.has(had)) return false;
      memByIdem.set(k, r.id);
    }
    mem.set(r.id, { ...r });
    return true;
  }
  const took = await ormRequired().execute(sql`
    INSERT INTO tool_calls (id, tenant, key_id, customer, tool, idem, fingerprint, owner, state, first_status, first_body, hold_id, hold_usd, deadline_at, created_at, expires_at)
    VALUES (${r.id}, ${r.tenant}, ${r.keyId}, ${r.customer}, ${r.tool}, ${r.idem}, ${r.fingerprint}, ${r.owner}, 'running', ${r.firstStatus},
      ${r.firstBody === null ? null : JSON.stringify(r.firstBody)}::jsonb, ${r.holdId}, ${r.holdUsd === null ? null : r.holdUsd.toFixed(6)}, ${new Date(r.deadlineAt)}, ${new Date(r.createdAt)}, ${new Date(r.expiresAt)})
    ON CONFLICT DO NOTHING
    RETURNING id`);
  return took.rows.length === 1;
}

async function byIdem(tenant: string, keyId: string, customer: string, tool: DirectTool, idem: string): Promise<ToolCallRow | null> {
  if (!databaseEnabled()) {
    const id = memByIdem.get(memIdem(tenant, keyId, customer, tool, idem));
    const r = id ? mem.get(id) : undefined;
    return r ? { ...r } : null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM tool_calls WHERE tenant = ${tenant} AND key_id = ${keyId} AND customer = ${customer} AND tool = ${tool} AND idem = ${idem}`);
  const row = r.rows[0] as DbRow | undefined;
  return row ? fromDb(row) : null;
}

export async function getToolCall(id: string): Promise<ToolCallRow | null> {
  if (!databaseEnabled()) {
    const r = mem.get(id);
    return r ? { ...r } : null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM tool_calls WHERE id = ${id}`);
  const row = r.rows[0] as DbRow | undefined;
  return row ? fromDb(row) : null;
}

/**
 * Take the Idempotency-Key for this call, before any hold or dispatch, or say what it already holds. A row of the
 * key that expired is gone for good, so the key is free again. A row still running past its deadline (its replica
 * died) is ended first — failed, outcome_unknown, its hold given back — and then answered like any finished one:
 * never run again under the same key.
 */
export async function claimToolCall(c: NewCall, now = Date.now()): Promise<Claim> {
  if (c.idem === null) throw new Error("claimToolCall needs an Idempotency-Key");
  const owner = crypto.randomUUID();
  for (let tries = 0; tries < 3; tries++) {
    let had = await byIdem(c.tenant, c.keyId, c.customer, c.tool, c.idem);
    if (had && had.expiresAt <= now && (had.holdId === null || had.holdSettled) && had.state !== "running") {
      await dropRow(had.id, had.owner);
      had = (await byIdem(c.tenant, c.keyId, c.customer, c.tool, c.idem)) ?? null;
    }
    if (!had) {
      if (await insertRow(rowOf(c, owner, now, null))) return { kind: "new", id: c.id, owner };
      continue; // another took it between the read and the insert: read what it holds
    }
    if (had.fingerprint !== c.fingerprint) return { kind: "conflict" };
    if (had.state === "running" && had.deadlineAt + STALE_GRACE_MS < now) {
      await endStale(had, now);
      had = (await getToolCall(had.id)) ?? had;
    }
    if (had.firstStatus !== null) return { kind: "replay", status: had.firstStatus, body: had.firstBody, id: had.id };
    if (had.state === "running") return { kind: "running" };
    // Finished, but its first answer never went out (the caller was cut off, or the call ended unknown): this is the
    // first answer, and it is kept as such.
    const body = envelopeOf(had);
    await commitFirst(had.id, null, 200, body).catch(() => false);
    return { kind: "replay", status: 200, body, id: had.id };
  }
  throw new Error("the Idempotency-Key could not be claimed: it changed hands three times");
}

/** A row for a call made without a key that answers 202: written with that first answer and its hold, in one insert
 *  (a row that answered 202 never lacks the hold it must settle). */
export async function insertDetached(c: NewCall, owner: string, body: unknown, hold: { id: string; usd: number } | null, now = Date.now()): Promise<boolean> {
  return insertRow(rowOf(c, owner, now, { status: 202, body }, hold));
}

/** Records the meter's hold on the row, once it is taken (the sweep gives it back if the row ends unknown). Only on
 *  the owner's claim while it still runs: false when the sweep ended it meanwhile, and then nothing may be sent. */
export async function setHold(id: string, owner: string, hold: { id: string; usd: number } | null, deadlineMs?: number, now = Date.now()): Promise<boolean> {
  const deadline = deadlineMs === undefined ? null : new Date(now + deadlineMs);
  if (!databaseEnabled()) {
    const r = mem.get(id);
    if (!r || r.owner !== owner || r.state !== "running") return false;
    if (hold) Object.assign(r, { holdId: hold.id, holdUsd: hold.usd });
    if (deadline) r.deadlineAt = deadline.getTime();
    return true;
  }
  const r = await ormRequired().execute(sql`UPDATE tool_calls SET hold_id = coalesce(${hold?.id ?? null}, hold_id), hold_usd = coalesce(${hold ? hold.usd.toFixed(6) : null}::numeric, hold_usd),
    deadline_at = coalesce(${deadline}::timestamptz, deadline_at) WHERE id = ${id} AND owner = ${owner} AND state = 'running' RETURNING id`);
  return r.rows.length === 1;
}

/** The claim is taken up at dispatch: still running (the sweep has not ended it), and its deadline counted from now,
 *  so a pause between the claim and the send never lets the sweep end a call that is about to start (Codex). False:
 *  it is final, and nothing may be sent for it. */
export function startClaim(id: string, owner: string, deadlineMs: number, hold: { id: string; usd: number } | null = null): Promise<boolean> {
  return setHold(id, owner, hold, deadlineMs);
}

/** The first answer, written once: false when one was already written (or the row is gone). `owner` null: anyone's
 *  (a finished row, answered for the first time on a replay). */
export async function commitFirst(id: string, owner: string | null, status: number, body: unknown): Promise<boolean> {
  if (!databaseEnabled()) {
    const r = mem.get(id);
    if (!r || r.firstStatus !== null || (owner !== null && r.owner !== owner)) return false;
    Object.assign(r, { firstStatus: status, firstBody: body });
    return true;
  }
  const r = await ormRequired().execute(
    owner === null
      ? sql`UPDATE tool_calls SET first_status = ${status}, first_body = ${JSON.stringify(body)}::jsonb WHERE id = ${id} AND first_status IS NULL RETURNING id`
      : sql`UPDATE tool_calls SET first_status = ${status}, first_body = ${JSON.stringify(body)}::jsonb WHERE id = ${id} AND owner = ${owner} AND first_status IS NULL RETURNING id`,
  );
  return r.rows.length === 1;
}

/**
 * The call ended: its outcome, and (for a call that ends inside its wait under a key) its first answer, in one write.
 * Only the claim's own owner writes it, and only while it runs: false when the sweep ended it first (the row is then
 * failed, outcome_unknown, and the hold was given back).
 */
export async function finishToolCall(id: string, owner: string, outcome: ToolOutcome, first: { status: number; body: unknown } | null = null, now = Date.now()): Promise<boolean> {
  const result = outcome.state === "succeeded" ? outcome.result : null;
  const error = outcome.state === "failed" ? outcome.error : null;
  if (!databaseEnabled()) {
    const r = mem.get(id);
    if (!r || r.owner !== owner || r.state !== "running") return false;
    Object.assign(r, { state: outcome.state, result, error, usage: outcome.usage, finishedAt: now, ...(first && r.firstStatus === null ? { firstStatus: first.status, firstBody: first.body } : {}) });
    return true;
  }
  const r = await ormRequired().execute(sql`
    UPDATE tool_calls SET state = ${outcome.state}, result = ${result === null ? null : JSON.stringify(result)}::jsonb,
      error = ${error === null ? null : JSON.stringify(error)}::jsonb, usage = ${JSON.stringify(outcome.usage)}::jsonb, finished_at = ${new Date(now)},
      first_status = CASE WHEN first_status IS NULL THEN ${first?.status ?? null}::integer ELSE first_status END,
      first_body = CASE WHEN first_status IS NULL THEN ${first ? JSON.stringify(first.body) : null}::jsonb ELSE first_body END
    WHERE id = ${id} AND owner = ${owner} AND state = 'running'
    RETURNING id`);
  return r.rows.length === 1;
}

/** The hold of a finished row was settled (charged or given back): the sweep leaves it alone. */
export async function markHoldSettled(id: string): Promise<void> {
  if (!databaseEnabled()) {
    const r = mem.get(id);
    if (r) r.holdSettled = true;
    return;
  }
  await ormRequired().execute(sql`UPDATE tool_calls SET hold_settled = true WHERE id = ${id}`);
}

/** Frees a key a call refused before anything was held or sent: no row, so a retry runs it. */
export async function dropRow(id: string, owner: string): Promise<void> {
  if (!databaseEnabled()) {
    const r = mem.get(id);
    if (!r || r.owner !== owner || (r.holdId !== null && !r.holdSettled)) return;
    mem.delete(id);
    if (r.idem !== null) memByIdem.delete(memIdem(r.tenant, r.keyId, r.customer, r.tool, r.idem));
    return;
  }
  // Never a row that still owns an unsettled hold: it is the evidence the sweep settles that hold from (Codex).
  await ormRequired().execute(sql`DELETE FROM tool_calls WHERE id = ${id} AND owner = ${owner} AND (hold_id IS NULL OR hold_settled)`);
}

/** What a call the gateway lost track of says. A search's or fetch's hold is given back here; a debate's model call
 *  is metered on its own row (the model call's), which is charged what the model used, if it ran. */
const outcomeUnknown = (tool: DirectTool) => ({
  type: "outcome_unknown",
  message: tool === "debate"
    ? "the gateway that ran this debate stopped before it said how it ended: it is not run again; the tokens the second model used, if it ran, are charged as any model call"
    : "the gateway that ran this call stopped before it said how it ended: it is not run again, and it was not charged",
});

/** Closes a meter row by its id (model-usage closeCall); a test's own seam. */
let closeHold: typeof closeCall = closeCall;
export function setHoldCloserForTests(fn: typeof closeCall | null): void {
  closeHold = fn ?? closeCall;
}

/** Settles a row's hold from its state: charged (its price) when it succeeded, given back otherwise. */
async function settleHold(r: Pick<ToolCallRow, "id" | "holdId" | "holdUsd" | "state" | "tenant" | "tool">): Promise<void> {
  if (r.holdId) {
    const charge = r.state === "succeeded" ? (r.holdUsd ?? 0) : 0;
    await closeHold(r.holdId, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: charge });
  }
  await markHoldSettled(r.id);
}

/** A running row past its deadline and grace: ended failed (outcome_unknown) by whoever finds it — never run again —
 *  and its hold given back. A row its owner finished meanwhile is left as it is. */
async function endStale(r: ToolCallRow, now: number): Promise<void> {
  const ended = await finishToolCall(r.id, r.owner, { state: "failed", error: outcomeUnknown(r.tool), usage: zeroUsage(r.tool) }, null, now);
  if (!ended) return;
  opsLog("warn", "gateway.tool_call_unknown", { tenant: r.tenant, kind: r.tool, requestId: r.id });
  // The hold as the row holds it now: one attached between the read and the end is given back too (Codex).
  const fresh = (await getToolCall(r.id)) ?? r;
  await settleHold({ ...fresh, state: "failed" });
}

export function zeroUsage(tool: DirectTool): Record<string, unknown> {
  return tool === "debate" ? { input_tokens: 0, output_tokens: 0 } : { requests: 0 };
}

/** Reads a row for a poll: a running one past its deadline is ended first, so a poll never waits on a dead replica. */
export async function readForPoll(id: string, now = Date.now()): Promise<ToolCallRow | null> {
  const r = await getToolCall(id);
  if (!r || r.expiresAt <= now) return null;
  if (r.state === "running" && r.deadlineAt + STALE_GRACE_MS < now) {
    await endStale(r, now);
    return getToolCall(id);
  }
  return r;
}

/**
 * The gateway's sweep (every minute, gateway.ts): rows a dead replica left running past their deadline end
 * failed/outcome_unknown with their hold given back; finished rows whose hold was never marked settled (the
 * replica died between the row and the meter) are settled from their state; expired rows go. Inside the fifteen
 * minutes model-usage's own sweep leaves an open row alone (unsettledCalls), so a hold is settled here first.
 */
export async function sweepToolCalls(now = Date.now(), limit = 200): Promise<{ ended: number; settled: number; pruned: number }> {
  let ended = 0;
  let settled = 0;
  let pruned = 0;
  if (!databaseEnabled()) {
    for (const r of [...mem.values()]) {
      if (r.state === "running" && r.deadlineAt + STALE_GRACE_MS < now) {
        await endStale({ ...r }, now);
        ended++;
      } else if (r.state !== "running" && r.holdId && !r.holdSettled && r.finishedAt !== null && r.finishedAt + STALE_GRACE_MS < now) {
        await settleHold(r);
        settled++;
      }
      if (r.expiresAt <= now && r.state !== "running" && (!r.holdId || r.holdSettled)) {
        mem.delete(r.id);
        if (r.idem !== null) memByIdem.delete(memIdem(r.tenant, r.keyId, r.customer, r.tool, r.idem));
        pruned++;
      }
    }
    return { ended, settled, pruned };
  }
  const db = ormRequired();
  const graceAgo = new Date(now - STALE_GRACE_MS);
  const stale = await db.execute(sql`SELECT * FROM tool_calls WHERE state = 'running' AND deadline_at < ${graceAgo} ORDER BY deadline_at LIMIT ${limit}`);
  for (const row of stale.rows as DbRow[]) {
    try {
      await endStale(fromDb(row), now);
      ended++;
    } catch (err) {
      opsError("gateway.tool_call_sweep_failed", err, { requestId: row.id });
    }
  }
  const open = await db.execute(sql`SELECT * FROM tool_calls WHERE state <> 'running' AND hold_id IS NOT NULL AND NOT hold_settled AND finished_at < ${graceAgo} ORDER BY finished_at LIMIT ${limit}`);
  for (const row of open.rows as DbRow[]) {
    try {
      await settleHold(fromDb(row));
      settled++;
    } catch (err) {
      opsError("gateway.tool_call_sweep_failed", err, { requestId: row.id });
    }
  }
  // Each call's end customer recorded before the call goes (plan limits slice 1b).
  pruned = await db.transaction(async (t) => {
    const gone = await t.execute(sql`DELETE FROM tool_calls WHERE expires_at < ${new Date(now)} AND state <> 'running' AND (hold_id IS NULL OR hold_settled) RETURNING id, tenant, customer, created_at`);
    await captureBeforePrune(t, (gone.rows as { tenant: string; customer: string; created_at: Date }[]).map((r) => ({ tenant: r.tenant, customer: r.customer || null, at: r.created_at })));
    return gone.rows.length;
  });
  return { ended, settled, pruned };
}

/** Settles a finished row's hold now (the owner's own path, right after finishToolCall). */
export async function settleFinished(r: Pick<ToolCallRow, "id" | "holdId" | "holdUsd" | "state" | "tenant" | "tool">): Promise<void> {
  await settleHold(r);
}

/** The holds (model_usage ids) a direct tool call still owns and has not settled: the hosted settle leaves these
 *  open, so the tool sweep settles each from its row's outcome rather than at nothing (FOL-520, Codex). Owned until
 *  the close lands, however old the row: its answer expiring never erases what it owes. */
export async function holdsOwnedByToolCalls(ids: readonly string[], now = Date.now()): Promise<Set<string>> {
  if (!ids.length) return new Set();
  void now;
  if (!databaseEnabled()) return new Set([...mem.values()].filter((r) => r.holdId && !r.holdSettled && ids.includes(r.holdId)).map((r) => r.holdId as string));
  const r = await ormRequired().execute(sql`SELECT hold_id FROM tool_calls WHERE hold_id IN (${sql.join(ids.map((x) => sql`${x}`), sql`, `)}) AND NOT hold_settled`);
  return new Set((r.rows as { hold_id: string }[]).map((x) => x.hold_id));
}

/** Closes a hold by its id from an outcome, throwing when the close did not land (no background retry hidden). */
export async function settleHoldOnly(hold: { id: string; usd: number }, charged: boolean): Promise<void> {
  await closeHold(hold.id, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: charged ? hold.usd : 0 });
}

/** A plain call's hold whose close did not land: written down as a finished row that owns it (never pollable: its
 *  first answer was a 200 sent without a row), so the tool sweep settles it from the outcome. */
export async function recordUnsettled(c: NewCall, owner: string, outcome: ToolOutcome, hold: { id: string; usd: number }, now = Date.now()): Promise<boolean> {
  const r = { ...rowOf(c, owner, now, null, hold), state: outcome.state, result: outcome.state === "succeeded" ? outcome.result : null, error: outcome.state === "failed" ? outcome.error : null, usage: outcome.usage, finishedAt: now };
  if (!databaseEnabled()) {
    mem.set(r.id, r);
    return true;
  }
  // One write: the outcome and the hold it owes together, so the sweep never reads it as a call still running.
  const took = await ormRequired().execute(sql`
    INSERT INTO tool_calls (id, tenant, key_id, customer, tool, idem, fingerprint, owner, state, result, error, usage, hold_id, hold_usd, deadline_at, created_at, finished_at, expires_at)
    VALUES (${r.id}, ${r.tenant}, ${r.keyId}, ${r.customer}, ${r.tool}, NULL, ${r.fingerprint}, ${owner}, ${r.state}, ${r.result === null ? null : JSON.stringify(r.result)}::jsonb,
      ${r.error === null ? null : JSON.stringify(r.error)}::jsonb, ${JSON.stringify(r.usage)}::jsonb, ${hold.id}, ${hold.usd.toFixed(6)}, ${new Date(r.deadlineAt)}, ${new Date(now)}, ${new Date(now)}, ${new Date(r.expiresAt)})
    ON CONFLICT DO NOTHING RETURNING id`);
  return took.rows.length === 1;
}
