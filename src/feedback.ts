// Feedback, bug reports and crash reports a client sends the foldrun team (4 Dec 2026, owner: "add feedback
// collecting auto send us feedback and bug reports"). koder sends them; the operator console reads them.
//
//   addFeedback        — one report, as the door checked it (POST /v1/feedback): stored with the team, the person
//                        and the credential that sent it, status `new`.
//   listOwnFeedback    — what one credential sent (a person's sessions, or one key), newest first, without context.
//   listFeedback       — every report, newest first, by kind and status (the operator console).
//   getFeedback        — one report, context included (the console).
//   setFeedbackStatus  — new → seen → closed, or back: an operator's mark, with who and when.
//   deleteTenantFeedback — an account was deleted: what its people sent goes with it.
//
// The shape of a report is checked here too (feedbackInput), so the door and any other caller share one rule.
//
// Postgres when the platform has a database; without one (a laptop, the one-box Docker install) one file in the data
// folder, `.feedback.json`, read and written whole under the install's data lock.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";

export const FEEDBACK_KINDS = ["feedback", "bug", "crash"] as const;
export const FEEDBACK_STATUSES = ["new", "seen", "closed"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** The limits of one report (the contract koder codes against). */
export const FEEDBACK_LIMITS = {
  text: 4000,
  clientName: 40,
  clientVersion: 40,
  clientOs: 80,
  clientRuntime: 80,
  /** `context` serialized as JSON, in UTF-8 bytes. */
  contextBytes: 16_384,
  requestId: 128,
  /** The most one list answers. */
  list: 100,
} as const;

export interface FeedbackClient {
  name: string;
  version: string;
  os?: string;
  runtime?: string;
}

export interface FeedbackInput {
  kind: FeedbackKind;
  text: string | null;
  client: FeedbackClient;
  context: Record<string, unknown> | null;
  requestId: string | null;
}

export interface FeedbackRecord extends FeedbackInput {
  id: string;
  tenant: string;
  userId: string | null;
  person: string | null;
  /** `user:<id>` or `key:<id>`: the credential that sent it. */
  actor: string;
  status: FeedbackStatus;
  statusAt: string | null;
  statusBy: string | null;
  receivedAt: string;
}

/** What a sender reads back: no context (it may be long, and they sent it). */
export type OwnFeedback = Pick<FeedbackRecord, "id" | "kind" | "text" | "client" | "status" | "receivedAt">;

/** A refusal of the body: `status` is the HTTP status the door answers with. */
export class FeedbackError extends Error {
  status: 400 | 404 | 413;
  constructor(message: string, status: 400 | 404 | 413) {
    super(message);
    this.status = status;
  }
}

/** Text Postgres can hold: no NUL, no lone surrogate. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const storable = (s: string) => !s.includes("\u0000") && !LONE_SURROGATE.test(s);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function boundedString(v: unknown, field: string, max: number, opts: { optional?: boolean } = {}): string | undefined {
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new FeedbackError(`${field} is required`, 400);
  }
  if (typeof v !== "string") throw new FeedbackError(`${field} must be a string`, 400);
  if (!storable(v)) throw new FeedbackError(`${field} holds a NUL or a broken surrogate, which cannot be stored`, 400);
  const s = v.trim();
  if (!s) {
    if (opts.optional) return undefined;
    throw new FeedbackError(`${field} is required`, 400);
  }
  // Length in characters as a person counts them (code points), so a report in Persian is held to the same 4,000.
  if ([...s].length > max) throw new FeedbackError(`${field} is at most ${max} characters`, 400);
  return s;
}

/**
 * The body of POST /v1/feedback, checked: a FeedbackError (400, or 413 for a context too big) when it is not one.
 * Unknown top-level fields are ignored, as on the rest of the API, so a newer client is not refused by an older server.
 */
export function feedbackInput(raw: unknown): FeedbackInput {
  if (!isObject(raw)) throw new FeedbackError("expected a JSON object: { kind, text?, client: { name, version, os?, runtime? }, context?, requestId? }", 400);
  const kind = raw.kind;
  if (typeof kind !== "string" || !(FEEDBACK_KINDS as readonly string[]).includes(kind)) throw new FeedbackError(`kind is one of ${FEEDBACK_KINDS.join(", ")}`, 400);
  const text = boundedString(raw.text, "text", FEEDBACK_LIMITS.text, { optional: kind === "crash" }) ?? null;
  if (!isObject(raw.client)) throw new FeedbackError("client is required: { name, version, os?, runtime? }", 400);
  const c = raw.client;
  const client: FeedbackClient = {
    name: boundedString(c.name, "client.name", FEEDBACK_LIMITS.clientName)!,
    version: boundedString(c.version, "client.version", FEEDBACK_LIMITS.clientVersion)!,
  };
  const os = boundedString(c.os, "client.os", FEEDBACK_LIMITS.clientOs, { optional: true });
  const runtime = boundedString(c.runtime, "client.runtime", FEEDBACK_LIMITS.clientRuntime, { optional: true });
  if (os) client.os = os;
  if (runtime) client.runtime = runtime;
  let context: Record<string, unknown> | null = null;
  if (raw.context !== undefined && raw.context !== null) {
    if (!isObject(raw.context)) throw new FeedbackError("context must be a JSON object", 400);
    let text: string;
    let bad: string | null = null;
    try {
      // Every key and string is looked at on the way: Postgres' jsonb refuses a NUL and a lone surrogate.
      text = JSON.stringify(raw.context, (k, v) => {
        if (bad === null && ((typeof v === "string" && !storable(v)) || !storable(k))) bad = k || "a value";
        return v;
      });
    } catch {
      throw new FeedbackError("context is nested too deep", 400);
    }
    if (bad !== null) throw new FeedbackError(`context holds a NUL or a broken surrogate (at ${JSON.stringify(String(bad).slice(0, 40))}), which cannot be stored`, 400);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > FEEDBACK_LIMITS.contextBytes) throw new FeedbackError(`context is ${bytes} bytes as JSON; at most ${FEEDBACK_LIMITS.contextBytes}`, 413);
    context = raw.context;
  }
  const requestId = boundedString(raw.requestId, "requestId", FEEDBACK_LIMITS.requestId, { optional: true }) ?? null;
  return { kind: kind as FeedbackKind, text, client, context, requestId };
}

// ------------------------------------------------------------------ storage

const file = () => path.join(dataRoot(), ".feedback.json");
/** The file cannot be read as reports: a 500 (it carries its status, so no route reads it as the caller's 400). */
const damaged = () => Object.assign(new Error("the feedback file is damaged"), { status: 500 });

/** Every report, as the file holds them. A file that is not a list is an error, never "no reports". */
function readAll(): FeedbackRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  // Damage is the platform's fault, never the caller's: a plain Error (a 500, which no Idempotency-Key keeps), not the
  // SyntaxError a route would read as a bad request, and no path in the words.
  let all: unknown;
  try {
    all = JSON.parse(raw);
  } catch {
    throw damaged();
  }
  if (!Array.isArray(all)) throw damaged();
  return all as FeedbackRecord[];
}

/** One read-modify-write of the file, under the install's data lock (kernel-held: a paused writer cannot have it
 *  taken from it and then write an older copy over a newer report). */
async function change<T>(fn: (all: FeedbackRecord[]) => T): Promise<T> {
  return withDataLock(async () => {
    const all = readAll();
    const out = fn(all);
    writeFileWhole(file(), JSON.stringify(all));
    return out;
  });
}

type Row = {
  id: string;
  tenant: string;
  user_id: string | null;
  person: string | null;
  actor: string;
  kind: string;
  text: string | null;
  client: FeedbackClient;
  context: Record<string, unknown> | null;
  request_id: string | null;
  status: string;
  status_at: Date | string | null;
  status_by: string | null;
  created_at: Date | string;
};

const iso = (d: Date | string) => new Date(d).toISOString();

const fromRow = (r: Row): FeedbackRecord => ({
  id: r.id,
  tenant: r.tenant,
  userId: r.user_id,
  person: r.person,
  actor: r.actor,
  kind: r.kind as FeedbackKind,
  text: r.text,
  client: r.client,
  context: r.context,
  requestId: r.request_id,
  status: r.status as FeedbackStatus,
  statusAt: r.status_at ? iso(r.status_at) : null,
  statusBy: r.status_by,
  receivedAt: iso(r.created_at),
});

/** The file keeps reports in the order they arrived: newest first is that order reversed, then by time (stable). */
const newestFirst = (all: FeedbackRecord[]) => all.reverse().sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));

const own = (r: FeedbackRecord): OwnFeedback => ({ id: r.id, kind: r.kind, text: r.text, client: r.client, status: r.status, receivedAt: r.receivedAt });

const clampLimit = (n: number | undefined, dflt: number) => Math.max(1, Math.min(FEEDBACK_LIMITS.list, Number.isInteger(n) ? (n as number) : dflt));

/** Who sent it: the person when the credential names one, and always the credential itself. */
export interface FeedbackSender {
  tenant: string;
  userId: string | null;
  person: string | null;
  actor: string;
}

/** A report taken now (or at `at`, for a test). With a database its time is the database's own clock to the
 *  microsecond, so two reports in one millisecond keep the order they arrived in. */
export async function addFeedback(from: FeedbackSender, input: FeedbackInput, at?: Date): Promise<FeedbackRecord> {
  const now = at ?? new Date();
  const rec: FeedbackRecord = {
    id: `fb_${crypto.randomBytes(12).toString("hex")}`,
    tenant: from.tenant,
    userId: from.userId,
    person: from.person,
    actor: from.actor,
    ...input,
    status: "new",
    statusAt: null,
    statusBy: null,
    receivedAt: now.toISOString(),
  };
  if (!databaseEnabled()) {
    await change((all) => all.push(rec));
    return rec;
  }
  const r = await ormRequired().execute(sql`
    INSERT INTO feedback (id, tenant, user_id, person, actor, kind, text, client, context, request_id, status, created_at)
    VALUES (${rec.id}, ${rec.tenant}, ${rec.userId}, ${rec.person}, ${rec.actor}, ${rec.kind}, ${rec.text},
      ${JSON.stringify(rec.client)}::jsonb, ${rec.context === null ? null : JSON.stringify(rec.context)}::jsonb, ${rec.requestId}, 'new',
      ${at ? sql`${at}` : sql`clock_timestamp()`})
    RETURNING created_at`);
  return { ...rec, receivedAt: iso((r.rows[0] as { created_at: Date | string }).created_at) };
}

/**
 * What one credential sent, newest first: a person's sessions together (`user:<id>`), each key by itself (`key:<id>`).
 * Never by an address or a person read from it: an address moves between people, a credential's id never does.
 */
export async function listOwnFeedback(who: { tenant: string; actor: string }, limit?: number): Promise<OwnFeedback[]> {
  const n = clampLimit(limit, 20);
  if (!databaseEnabled()) {
    return newestFirst(readAll())
      .filter((r) => r.tenant === who.tenant && r.actor === who.actor)
      .slice(0, n)
      .map(own);
  }
  const r = await ormRequired().execute(sql`
    SELECT * FROM feedback WHERE tenant = ${who.tenant} AND actor = ${who.actor} ORDER BY created_at DESC, id DESC LIMIT ${n}`);
  return (r.rows as Row[]).map((row) => own(fromRow(row)));
}

export interface FeedbackQuery {
  kind?: FeedbackKind;
  status?: FeedbackStatus;
  tenant?: string;
  limit?: number;
  /** A page: rows received before this one (its id), newest first. */
  before?: string;
}

/** Every report (the operator console), newest first, without context; `more` when the list goes on. */
export async function listFeedback(q: FeedbackQuery = {}): Promise<{ rows: Omit<FeedbackRecord, "context">[]; more: boolean }> {
  const n = clampLimit(q.limit, 50);
  const strip = ({ context: _c, ...rest }: FeedbackRecord) => rest;
  if (!databaseEnabled()) {
    let all = newestFirst(readAll());
    if (q.before) {
      const at = all.findIndex((r) => r.id === q.before);
      all = at === -1 ? [] : all.slice(at + 1);
    }
    const hit = all.filter((r) => (!q.kind || r.kind === q.kind) && (!q.status || r.status === q.status) && (!q.tenant || r.tenant === q.tenant));
    return { rows: hit.slice(0, n).map(strip), more: hit.length > n };
  }
  const where = [sql`TRUE`];
  if (q.kind) where.push(sql`kind = ${q.kind}`);
  if (q.status) where.push(sql`status = ${q.status}`);
  if (q.tenant) where.push(sql`tenant = ${q.tenant}`);
  if (q.before) {
    // Keyset on (created_at, id): a page boundary between two rows of one instant neither repeats nor skips.
    where.push(sql`(created_at, id) < (SELECT created_at, id FROM feedback WHERE id = ${q.before})`);
  }
  const r = await ormRequired().execute(sql`
    SELECT id, tenant, user_id, person, actor, kind, text, client, NULL::jsonb AS context, request_id, status, status_at, status_by, created_at
    FROM feedback WHERE ${sql.join(where, sql` AND `)} ORDER BY created_at DESC, id DESC LIMIT ${n + 1}`);
  const rows = (r.rows as Row[]).map((row) => strip(fromRow(row)));
  return { rows: rows.slice(0, n), more: rows.length > n };
}

export async function getFeedback(id: string): Promise<FeedbackRecord | null> {
  if (!databaseEnabled()) {
    return readAll().find((x) => x.id === id) ?? null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM feedback WHERE id = ${id}`);
  const row = r.rows[0] as Row | undefined;
  return row ? fromRow(row) : null;
}

/** What a conditional status change found: the report as it stands, and whether this call changed it. */
export interface FeedbackStatusChange {
  feedback: FeedbackRecord;
  changed: boolean;
}

/**
 * Mark a report. With `opts.from`, only a report whose status is that one changes, decided in the write itself (one
 * UPDATE with the condition, or under the file's lock): a report already moved on is answered as it stands, changed
 * false, so a machine that marks what it read never reopens what an operator closed. A report that does not exist is
 * a 404 either way.
 */
export async function setFeedbackStatus(id: string, status: FeedbackStatus, by: string, now?: Date): Promise<FeedbackRecord>;
export async function setFeedbackStatus(id: string, status: FeedbackStatus, by: string, now: Date | undefined, opts: { from: FeedbackStatus }): Promise<FeedbackStatusChange>;
export async function setFeedbackStatus(id: string, status: FeedbackStatus, by: string, now = new Date(), opts?: { from: FeedbackStatus }): Promise<FeedbackRecord | FeedbackStatusChange> {
  if (!(FEEDBACK_STATUSES as readonly string[]).includes(status)) throw new FeedbackError(`status is one of ${FEEDBACK_STATUSES.join(", ")}`, 400);
  const from = opts?.from;
  if (from !== undefined && !(FEEDBACK_STATUSES as readonly string[]).includes(from)) throw new FeedbackError(`from is one of ${FEEDBACK_STATUSES.join(", ")}`, 400);
  if (!databaseEnabled()) {
    const out = await change((all) => {
      const r = all.find((x) => x.id === id);
      if (!r) throw new FeedbackError(`no feedback ${id}`, 404);
      if (from !== undefined && r.status !== from) return { feedback: { ...r }, changed: false };
      Object.assign(r, { status, statusAt: now.toISOString(), statusBy: by });
      return { feedback: { ...r }, changed: true };
    });
    return from === undefined ? out.feedback : out;
  }
  const r = await ormRequired().execute(
    from === undefined
      ? sql`UPDATE feedback SET status = ${status}, status_at = ${now}, status_by = ${by} WHERE id = ${id} RETURNING *`
      : sql`UPDATE feedback SET status = ${status}, status_at = ${now}, status_by = ${by} WHERE id = ${id} AND status = ${from} RETURNING *`,
  );
  const row = r.rows[0] as Row | undefined;
  if (row) return from === undefined ? fromRow(row) : { feedback: fromRow(row), changed: true };
  if (from === undefined) throw new FeedbackError(`no feedback ${id}`, 404);
  // Not changed: gone, or no longer `from`. Read it to tell which.
  const current = await getFeedback(id);
  if (!current) throw new FeedbackError(`no feedback ${id}`, 404);
  return { feedback: current, changed: false };
}

/** An account was deleted: what its people sent goes with it — from the table, and from a file an install kept before
 *  it had a database, so a report never outlives its account in either place. */
export async function deleteTenantFeedback(tenant: string): Promise<number> {
  // Each place is cleaned whatever the other did; a failure is thrown once both have been tried.
  let removed = 0;
  let failed: unknown = null;
  if (fs.existsSync(file())) {
    try {
      removed += await change((all) => {
        const before = all.length;
        for (let i = all.length - 1; i >= 0; i--) if (all[i].tenant === tenant) all.splice(i, 1);
        return before - all.length;
      });
    } catch (err) {
      failed = err;
    }
  }
  if (databaseEnabled()) {
    const r = await ormRequired().execute(sql`DELETE FROM feedback WHERE tenant = ${tenant}`);
    removed += r.rowCount ?? 0;
  }
  if (failed) throw failed;
  return removed;
}
