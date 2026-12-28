// Support cases (26 Dec 2026, owner: "make sure all 3 have the same type of ticketing system"): a question or a problem
// an organization's member opens, and the answers both ways. The shape is the cloud family's (cloudhost D670): subject,
// category, severity, three states, up to three files in a message, internal notes, one operator whose case it is, a time
// promised for the first answer by severity, and "was it solved?" when it is closed.
//
//   Customers: openCase, listCases, readCase, addMessage, closeCase, reopenCase, caseFile. Each takes a Viewer: an
//     owner or admin of the whole organization sees every case, anyone else the ones their credential opened.
//   Operators: listAllCases, operatorCase, operatorReply, updateCase, operatorFile.
//
// Internal notes never leave the operator functions, and neither does an operator's address: a customer reads "support".
// Only a public answer meets the promise: moving the status, a note or another message does not.
//
// Needs the platform's database: an install without one has no operators to answer (casesEnabled).

import crypto from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { databaseEnabled, ormRequired, tx, type Db } from "./db.ts";
import { setting } from "./settings.ts";

export const CASE_CATEGORIES = ["account", "billing", "technical", "agents", "models", "security", "other"] as const;
export type CaseCategory = (typeof CASE_CATEGORIES)[number];
/** Mildest first. */
export const CASE_SEVERITIES = ["low", "normal", "high", "urgent"] as const;
export type CaseSeverity = (typeof CASE_SEVERITIES)[number];
/** open: waits on support. pending: waits on the customer. closed. */
export const CASE_STATUSES = ["open", "pending", "closed"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const CASE_LIMITS = { subject: 200, body: 20_000, files: 3, fileBytes: 2 * 1024 * 1024, fileName: 120, list: 100, perDay: 20, fileBytesPerDay: 100 * 1024 * 1024 };
export const CASE_FILE_TYPES: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf",
  "text/plain": "txt", "text/csv": "csv", "application/json": "json",
};

/** The endings a type may carry; any other is given the type's own, so that what is opened is what it says it is. */
const ENDINGS: Record<string, readonly string[]> = {
  "image/png": ["png"], "image/jpeg": ["jpg", "jpeg"], "image/gif": ["gif"], "image/webp": ["webp"], "application/pdf": ["pdf"],
  "text/plain": ["txt", "log", "md", "text", "yaml", "yml"], "text/csv": ["csv"], "application/json": ["json"],
};
/** What it is by how it begins, or null when it is not what it says; text has no such mark. A picture is taken as
 *  whichever picture it is: many a WebP is called photo.jpg. */
function typeOf(type: string, d: Buffer): string | null {
  const head = d.subarray(0, 12).toString("latin1");
  if (type === "application/pdf") return d.subarray(0, 1024).includes("%PDF-") ? type : null;
  if (!type.startsWith("image/")) return type;
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("GIF8")) return "image/gif";
  return head.startsWith("RIFF") && head.slice(8) === "WEBP" ? "image/webp" : null;
}
/** Controls (C0, C1) and the marks that turn a line's direction: a name must read as it is. */
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
function fileName(asked: string, type: string): string {
  const clean = asked.replace(HIDDEN, "").replace(/[\\/"]/g, "_").trim();
  const ending = /\.([^.]+)$/.exec(clean)?.[1]?.toLowerCase() ?? "", known = ENDINGS[type]!.includes(ending);
  const stem = known ? clean.slice(0, -ending.length - 1) : clean, tail = known ? clean.slice(-ending.length - 1) : `.${CASE_FILE_TYPES[type]}`;
  return `${[...stem].slice(0, CASE_LIMITS.fileName - tail.length).join("") || "file"}${tail}`;
}

export class CaseError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
const bad = (message: string) => new CaseError(message, 400);
const none = () => new CaseError("no such support case", 404);

export const casesEnabled = (): boolean => databaseEnabled();

/** Who asks, as the door read them. `all`: a person who is an owner or admin of the whole organization, never a key made by hand. */
export interface CaseViewer { tenant: string; actor: string; userId: string | null; person: string | null; all: boolean }
export interface CaseFileIn { name: string; type: string; data: Buffer }
export interface CaseFile { id: string; name: string; type: string; size: number }
export interface CaseMessage { id: string; from: "customer" | "support"; author: string | null; body: string; files: CaseFile[]; createdAt: string }
export interface OperatorMessage extends CaseMessage { internal: boolean }
export interface SupportCase {
  id: string; number: number; subject: string; category: CaseCategory; severity: CaseSeverity; status: CaseStatus;
  /** Whose message is the last a customer can see. */
  lastFrom: "customer" | "support";
  /** The time promised for the first answer; null: none is promised, or it was answered. */
  answerDueAt: string | null;
  solved: boolean | null;
  openedBy: string | null;
  createdAt: string; updatedAt: string; closedAt: string | null;
}
export interface OperatorCase extends SupportCase { tenant: string; userId: string | null; actor: string; assignee: string | null; answeredAt: string | null; late: boolean }

// ------------------------------------------------------------- what a body may hold

// eslint-disable-next-line no-control-regex
const UNSTORABLE = /\u0000/;
/** A lone surrogate, which Postgres cannot hold, as the replacement character. */
const wellFormed = (s: string) => Buffer.from(s, "utf8").toString("utf8");
function text(v: unknown, name: string, min: number, max: number): string {
  const s = typeof v === "string" ? v.trim() : "";
  const n = [...s].length;
  if (n < min || n > max) throw bad(`${name}: ${min} to ${max} characters`);
  if (UNSTORABLE.test(s) || s !== wellFormed(s)) throw bad(`${name} holds a NUL or a broken surrogate`);
  return s;
}
export function oneOfCase<T extends string>(v: unknown, name: string, allowed: readonly T[]): T {
  if (!(allowed as readonly unknown[]).includes(v)) throw bad(`${name} is one of ${allowed.join(", ")}`);
  return v as T;
}

/** The files of a message: base64 in the JSON, images, PDF and text only, always handed out as downloads. */
export function caseFiles(v: unknown): CaseFileIn[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > CASE_LIMITS.files) throw bad(`files: at most ${CASE_LIMITS.files}`);
  return (v as Record<string, unknown>[]).map((f) => {
    const said = String(f?.type ?? "");
    if (!Object.hasOwn(CASE_FILE_TYPES, said)) throw bad(`files: images, PDF or text only (${Object.keys(CASE_FILE_TYPES).join(", ")})`);
    const asked = typeof f.name === "string" ? wellFormed(f.name).trim() : "";
    const name = fileName(asked, said);
    const raw = typeof f.data === "string" ? f.data : "";
    if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw bad(`files: ${name}: data must be base64`);
    const data = Buffer.from(raw, "base64");
    if (!data.length) throw bad(`files: ${name} is empty`);
    if (data.length > CASE_LIMITS.fileBytes) throw bad(`files: ${name} is over ${CASE_LIMITS.fileBytes / 1024 / 1024} MB`);
    const type = typeOf(said, data);
    if (!type) throw bad(`files: ${name} is not ${said}`);
    return { name: fileName(asked, type), type, data };
  });
}

export interface NewCase { subject: string; category: CaseCategory; severity: CaseSeverity; body: string; files: CaseFileIn[] }
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("the body is a JSON object");
  return v as Record<string, unknown>;
};
export function newCaseInput(raw: unknown): NewCase {
  const b = object(raw);
  return {
    subject: text(b.subject, "subject", 3, CASE_LIMITS.subject).replace(/\s+/g, " "),
    category: oneOfCase(b.category, "category", CASE_CATEGORIES),
    severity: b.severity === undefined ? "normal" : oneOfCase(b.severity, "severity", CASE_SEVERITIES),
    body: text(b.body, "body", 1, CASE_LIMITS.body),
    files: caseFiles(b.files),
  };
}
export function messageInput(raw: unknown): { body: string; files: CaseFileIn[] } {
  const b = object(raw);
  return { body: text(b.body, "body", 1, CASE_LIMITS.body), files: caseFiles(b.files) };
}
/** "Was it solved?": yes, no, or not said. */
export function solvedInput(raw: unknown): boolean | null {
  const v = object(raw ?? {}).solved;
  if (v === undefined || v === null) return null;
  if (typeof v !== "boolean") throw bad("solved is true or false");
  return v;
}

/** When a case of this severity, waiting since `now`, is promised its first answer; null: the operator set no hours. */
export function answerDue(severity: CaseSeverity, now = new Date()): Date | null {
  const hours = Number(setting(`support.answer_hours_${severity}`)) || 0;
  return hours ? new Date(now.getTime() + hours * 3_600_000) : null;
}

// ------------------------------------------------------------- rows

type Row = {
  id: string; number: string | number; tenant: string; user_id: string | null; person: string | null; actor: string;
  subject: string; category: string; severity: string; status: string; last_from: string; assignee: string | null;
  waiting_since: Date | string; answer_due_at: Date | string | null; answered_at: Date | string | null; solved: boolean | null;
  created_at: Date | string; updated_at: Date | string; closed_at: Date | string | null;
};
type MessageRow = { id: string; from_kind: string; author: string | null; internal: boolean; body: string; created_at: Date | string; files: CaseFile[] | null };

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
const forCustomer = (r: Row): SupportCase => ({
  id: r.id, number: Number(r.number), subject: r.subject, category: r.category as CaseCategory, severity: r.severity as CaseSeverity,
  status: r.status as CaseStatus, lastFrom: r.last_from as "customer" | "support",
  answerDueAt: r.status === "open" && !r.answered_at ? iso(r.answer_due_at) : null,
  solved: r.solved, openedBy: r.person, createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!, closedAt: iso(r.closed_at),
});
const forOperator = (r: Row): OperatorCase => {
  const c = forCustomer(r);
  return { ...c, tenant: r.tenant, userId: r.user_id, actor: r.actor, assignee: r.assignee, answeredAt: iso(r.answered_at), late: c.answerDueAt !== null && Date.parse(c.answerDueAt) < Date.now() };
};

const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
const mayRead = (who: CaseViewer) => (who.all ? sql`tenant = ${who.tenant}` : sql`tenant = ${who.tenant} AND actor = ${who.actor}`);

async function messagesOf(q: Db, id: string, internal: boolean): Promise<OperatorMessage[]> {
  const r = await q.execute(sql`
    SELECT m.id, m.from_kind, m.author, m.internal, m.body, m.created_at,
      (SELECT jsonb_agg(jsonb_build_object('id', f.id, 'name', f.name, 'type', f.type, 'size', f.size) ORDER BY f.position) FROM support_files f WHERE f.message_id = m.id) AS files
    FROM support_messages m WHERE m.case_id = ${id} ${internal ? sql`` : sql`AND NOT m.internal`} ORDER BY m.position`);
  return (r.rows as MessageRow[]).map((m) => ({
    id: m.id, from: m.from_kind as "customer" | "support", author: m.author, internal: m.internal, body: m.body, files: m.files ?? [], createdAt: iso(m.created_at)!,
  }));
}
async function addRow(q: Db, caseId: string, m: { from: "customer" | "support"; author: string | null; internal: boolean; body: string; files: CaseFileIn[] }): Promise<void> {
  const id = newId("sm");
  await q.execute(sql`INSERT INTO support_messages (id, case_id, from_kind, author, internal, body) VALUES (${id}, ${caseId}, ${m.from}, ${m.author}, ${m.internal}, ${m.body})`);
  for (const [i, f] of m.files.entries())
    await q.execute(sql`INSERT INTO support_files (id, message_id, position, name, type, size, data) VALUES (${newId("sf")}, ${id}, ${i}, ${f.name}, ${f.type}, ${f.data.length}, ${f.data})`);
}
/** One case, held for a change until the transaction ends. */
async function held(q: Db, where: SQL): Promise<Row> {
  const row = (await q.execute(sql`SELECT * FROM support_cases WHERE ${where} FOR UPDATE`)).rows[0] as Row | undefined;
  if (!row) throw none();
  return row;
}

// ------------------------------------------------------------- customers

/** What an organization's own people send in a day stays bounded, whoever of them sends it: counted under a lock on it. */
async function roomFor(q: Db, tenant: string, files: CaseFileIn[]): Promise<void> {
  if (!files.length) return;
  await q.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`support-cases:${tenant}`}))`);
  const [{ n }] = (await q.execute(sql`
    SELECT coalesce(sum(f.size), 0)::float8 AS n FROM support_files f JOIN support_messages m ON m.id = f.message_id JOIN support_cases c ON c.id = m.case_id
    WHERE c.tenant = ${tenant} AND m.from_kind = 'customer' AND m.created_at > now() - interval '1 day'`)).rows as { n: number }[];
  if (n + files.reduce((a, f) => a + f.data.length, 0) > CASE_LIMITS.fileBytesPerDay)
    throw new CaseError(`an organization sends at most ${CASE_LIMITS.fileBytesPerDay / 1024 / 1024} MB of files a day with its support cases; send the message without them`, 429);
}

export async function openCase(who: CaseViewer, input: NewCase): Promise<SupportCase> {
  return tx(async (q) => {
    // Counted under a lock on the organization: two requests at once never pass the day's limit together.
    await q.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`support-cases:${who.tenant}`}))`);
    const [{ n }] = (await q.execute(sql`SELECT count(*)::int AS n FROM support_cases WHERE tenant = ${who.tenant} AND created_at > now() - interval '1 day'`)).rows as { n: number }[];
    if (n >= CASE_LIMITS.perDay) throw new CaseError(`an organization opens at most ${CASE_LIMITS.perDay} support cases a day; add to one that is open`, 429);
    await roomFor(q, who.tenant, input.files);
    const row = (await q.execute(sql`
      INSERT INTO support_cases (id, tenant, user_id, person, actor, subject, category, severity, answer_due_at)
      VALUES (${newId("sc")}, ${who.tenant}, ${who.userId}, ${who.person}, ${who.actor}, ${input.subject}, ${input.category}, ${input.severity}, ${answerDue(input.severity)})
      RETURNING *`)).rows[0] as Row;
    await addRow(q, row.id, { from: "customer", author: who.person, internal: false, body: input.body, files: input.files });
    return forCustomer(row);
  });
}

export async function listCases(who: CaseViewer, q: { status?: CaseStatus; limit?: number; before?: string } = {}): Promise<{ cases: SupportCase[]; more: boolean }> {
  const n = Math.max(1, Math.min(CASE_LIMITS.list, q.limit ?? 50));
  const r = await ormRequired().execute(sql`
    SELECT * FROM support_cases WHERE ${mayRead(who)} ${q.status ? sql`AND status = ${q.status}` : sql``}
      ${q.before ? sql`AND (updated_at, id) < (SELECT updated_at, id FROM support_cases WHERE id = ${q.before} AND ${mayRead(who)})` : sql``}
    ORDER BY updated_at DESC, id DESC LIMIT ${n + 1}`);
  const rows = (r.rows as Row[]).map(forCustomer);
  return { cases: rows.slice(0, n), more: rows.length > n };
}

export async function readCase(who: CaseViewer, id: string): Promise<{ case: SupportCase; messages: CaseMessage[] }> {
  const row = (await ormRequired().execute(sql`SELECT * FROM support_cases WHERE id = ${id} AND ${mayRead(who)}`)).rows[0] as Row | undefined;
  if (!row) throw none();
  const messages = (await messagesOf(ormRequired(), id, false)).map(({ internal: _i, ...m }) => ({ ...m, author: m.from === "support" ? null : m.author }));
  return { case: forCustomer(row), messages };
}

/** What waits on support from now on: an answered or closed case is promised a new time, one still waiting keeps its own. */
const waits = (r: Row) => {
  const again = r.status === "closed" || r.answered_at !== null;
  return sql`status = 'open', closed_at = NULL, solved = NULL, updated_at = clock_timestamp()
    ${again ? sql`, answered_at = NULL, waiting_since = now(), answer_due_at = ${answerDue(r.severity as CaseSeverity)}` : sql``}`;
};

/** A customer's message: the case is open again, whatever it was. */
export async function addMessage(who: CaseViewer, id: string, m: { body: string; files: CaseFileIn[] }): Promise<SupportCase> {
  return tx(async (q) => {
    await roomFor(q, who.tenant, m.files);
    const r = await held(q, sql`id = ${id} AND ${mayRead(who)}`);
    await addRow(q, id, { from: "customer", author: who.person, internal: false, ...m });
    return forCustomer((await q.execute(sql`UPDATE support_cases SET ${waits(r)}, last_from = 'customer' WHERE id = ${id} RETURNING *`)).rows[0] as Row);
  });
}

/** Closed by the customer, with whether it was solved; closing a closed case again only says that. */
export async function closeCase(who: CaseViewer, id: string, solved: boolean | null): Promise<SupportCase> {
  return tx(async (q) => {
    await held(q, sql`id = ${id} AND ${mayRead(who)}`);
    return forCustomer((await q.execute(sql`
      UPDATE support_cases SET status = 'closed', closed_at = coalesce(closed_at, now()), solved = coalesce(${solved}::boolean, solved), updated_at = clock_timestamp()
      WHERE id = ${id} RETURNING *`)).rows[0] as Row);
  });
}

/** Open again without a message; a case that is not closed stays as it is. */
export async function reopenCase(who: CaseViewer, id: string): Promise<{ case: SupportCase; changed: boolean }> {
  return tx(async (q) => {
    const r = await held(q, sql`id = ${id} AND ${mayRead(who)}`);
    if (r.status !== "closed") return { case: forCustomer(r), changed: false };
    return { case: forCustomer((await q.execute(sql`UPDATE support_cases SET ${waits(r)} WHERE id = ${id} RETURNING *`)).rows[0] as Row), changed: true };
  });
}

async function fileWhere(where: SQL): Promise<CaseFileIn> {
  const f = (await ormRequired().execute(sql`
    SELECT f.name, f.type, f.data FROM support_files f JOIN support_messages m ON m.id = f.message_id JOIN support_cases c ON c.id = m.case_id WHERE ${where}`)).rows[0] as unknown as CaseFileIn | undefined;
  if (!f) throw new CaseError("no such file", 404);
  return f;
}
/** One file of a case the viewer may read; a file of an internal note is not there. */
export const caseFile = (who: CaseViewer, id: string, file: string): Promise<CaseFileIn> =>
  fileWhere(sql`f.id = ${file} AND c.id = ${id} AND NOT m.internal AND c.tenant = ${who.tenant} ${who.all ? sql`` : sql`AND c.actor = ${who.actor}`}`);

// ------------------------------------------------------------- operators

const LATE = sql`status = 'open' AND answered_at IS NULL AND answer_due_at < now()`;
export interface CaseQuery {
  status?: CaseStatus; severity?: CaseSeverity; category?: CaseCategory; tenant?: string;
  /** An operator's address, or "none": nobody's. */
  assignee?: string;
  late?: boolean; solved?: boolean;
  limit?: number; offset?: number;
}
/** Every organization's cases: what waits on support first, the soonest promised before the rest, then the newest change. */
export async function listAllCases(q: CaseQuery = {}): Promise<{ cases: OperatorCase[]; more: boolean }> {
  const n = Math.max(1, Math.min(CASE_LIMITS.list, q.limit ?? 50));
  const where = [sql`TRUE`];
  if (q.status) where.push(sql`status = ${q.status}`);
  if (q.severity) where.push(sql`severity = ${q.severity}`);
  if (q.category) where.push(sql`category = ${q.category}`);
  if (q.tenant) where.push(sql`tenant = ${q.tenant}`);
  if (q.assignee) where.push(q.assignee === "none" ? sql`assignee IS NULL` : sql`assignee = ${q.assignee}`);
  if (q.late) where.push(LATE);
  if (q.solved !== undefined) where.push(sql`solved = ${q.solved}`);
  const r = await ormRequired().execute(sql`
    SELECT * FROM support_cases WHERE ${sql.join(where, sql` AND `)}
    ORDER BY (status = 'open') DESC, CASE WHEN status = 'open' AND answered_at IS NULL THEN answer_due_at END ASC NULLS LAST, updated_at DESC, id DESC
    LIMIT ${n + 1} OFFSET ${Math.max(0, q.offset ?? 0)}`);
  const rows = (r.rows as Row[]).map(forOperator);
  return { cases: rows.slice(0, n), more: rows.length > n };
}

export async function operatorCase(id: string): Promise<{ case: OperatorCase; messages: OperatorMessage[] }> {
  const row = (await ormRequired().execute(sql`SELECT * FROM support_cases WHERE id = ${id}`)).rows[0] as Row | undefined;
  if (!row) throw none();
  return { case: forOperator(row), messages: await messagesOf(ormRequired(), id, true) };
}
export const operatorFile = (id: string, file: string): Promise<CaseFileIn> => fileWhere(sql`f.id = ${file} AND c.id = ${id}`);

/** An operator's answer, or an internal note. An answer waits on the customer unless a status is given; a note moves nothing. */
export async function operatorReply(by: string, id: string, m: { body: string; files: CaseFileIn[]; internal: boolean; status?: CaseStatus }): Promise<OperatorCase & { firstAnswerKey?: string }> {
  return tx(async (q) => {
    const r = await held(q, sql`id = ${id}`);
    await addRow(q, id, { from: "support", author: by, internal: m.internal, body: m.body, files: m.files });
    if (m.internal) return forOperator(r);
    const status = m.status ?? (r.status === "closed" ? "closed" : "pending");
    const answered = forOperator((await q.execute(sql`
      UPDATE support_cases SET status = ${status}, last_from = 'support', answered_at = coalesce(answered_at, now()), updated_at = clock_timestamp(),
        assignee = coalesce(assignee, ${by}),
        closed_at = ${status === "closed" ? sql`coalesce(closed_at, now())` : sql`NULL`}, solved = ${status === "closed" ? sql`solved` : sql`NULL`}
      WHERE id = ${id} RETURNING *`)).rows[0] as Row);
    return r.last_from === "customer" ? { ...answered, firstAnswerKey: `answer:${id}:${iso(r.waiting_since)}` } : answered;
  });
}

/** Status, severity, whose case it is. A new severity moves the promise only while it is still to be kept, counted from when
 *  this wait began. */
export async function updateCase(id: string, set: { status?: CaseStatus; severity?: CaseSeverity; assignee?: string | null }): Promise<OperatorCase> {
  return tx(async (q) => {
    const r = await held(q, sql`id = ${id}`);
    const to = [sql`updated_at = clock_timestamp()`];
    if (set.assignee !== undefined) to.push(sql`assignee = ${set.assignee}`);
    if (set.severity && set.severity !== r.severity) {
      to.push(sql`severity = ${set.severity}`);
      if (!r.answered_at) to.push(sql`answer_due_at = ${answerDue(set.severity, new Date(r.waiting_since))}`);
    }
    if (set.status && set.status !== r.status) {
      to.push(sql`status = ${set.status}`);
      to.push(set.status === "closed" ? sql`closed_at = now()` : sql`closed_at = NULL, solved = NULL`);
      // Waiting on support again after an answer: a new time. Never answered: only an answer meets the promise.
      if (set.status === "open" && r.answered_at) to.push(sql`answered_at = NULL, waiting_since = now(), answer_due_at = ${answerDue(set.severity ?? (r.severity as CaseSeverity))}`);
    }
    return forOperator((await q.execute(sql`UPDATE support_cases SET ${sql.join(to, sql`, `)} WHERE id = ${id} RETURNING *`)).rows[0] as Row);
  });
}

/** Who is told that a case waits: the operator whose case it is while they may sign in, else every operator who may. */
export async function operatorsToTell(assignee: string | null): Promise<string[]> {
  const all = ((await ormRequired().execute(sql`SELECT email FROM console_operators WHERE disabled_at IS NULL ORDER BY email`)).rows as { email: string }[]).map((r) => r.email);
  return assignee && all.includes(assignee) ? [assignee] : all;
}
/** The operators a case can be given to. */
export const caseAssignees = (): Promise<string[]> => operatorsToTell(null);
/** Whose case it is, for the mail when a customer writes. */
export async function caseAssignee(id: string): Promise<string | null> {
  return ((await ormRequired().execute(sql`SELECT assignee FROM support_cases WHERE id = ${id}`)).rows[0] as { assignee: string | null } | undefined)?.assignee ?? null;
}

/** An organization was deleted: its cases, with their messages and files, go with it. */
export async function deleteTenantCases(tenant: string): Promise<number> {
  if (!databaseEnabled()) return 0;
  return (await ormRequired().execute(sql`DELETE FROM support_cases WHERE tenant = ${tenant}`)).rowCount ?? 0;
}
