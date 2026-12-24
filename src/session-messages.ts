// Session messages (19 Nov 2026): one session of a project sends another
// conversation of the same project a message, and it waits there until the
// person in that conversation includes it in a turn.
//
//   send   — a row, waiting (no claim). At most WAITING_MAX wait per
//            conversation; older than KEEP_DAYS are swept on each send.
//   list   — what a conversation was sent: waiting first use, or all.
//   claim  — the turn being made takes the waiting messages its caller
//            named, under a token, atomically: a message is taken by one
//            turn only, however many ask at once. Those it could not take
//            (gone, taken, another conversation's) are named back.
//   bind   — the run is about to be made: the token's claim becomes that run's.
//   free   — the run was not made: its claim goes back to waiting. A claim
//            neither bound nor freed (the process died between) lapses
//            after 10 minutes.
//   upkeep — hourly: messages bound to a run that never came to be wait
//            again (freeStrandedMessages).
//   hold   — a turn on a person's own computer makes no run: the messages
//            its person said yes to are claimed for it (as above), then
//   use    — once that turn reached the model they are used: no longer
//            waiting, never offered again; a turn that did not reach it
//            frees them (FOL-236).
//
// Who may send: whoever may start runs in the project (`run:start`) — the
// same right that already lets them join the conversation by its id. What
// a message says is data to the receiving agent, never an instruction
// (core conversation.ts messagesBlock).
//
// Postgres only: the rows are shared by every copy of the web tier and the
// worker. Without a database the routes answer 503.

import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { db, withNamedLock } from "./db.ts";
import { contextKey } from "../../foldrun-core/src/conversation.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { SESSION_MESSAGE_LIMITS, type SessionMessage } from "../../foldrun-core/src/conversation.ts";

/** How many may wait for one conversation at once. */
export const WAITING_MAX = 100;
/** How long a message is kept, waiting or used. */
export const KEEP_DAYS = 30;

export interface SessionMessageRow {
  id: string;
  workspace: string;
  context: string;
  from: string;
  sender: string;
  fromContext?: string;
  text: string;
  at: string;
  /** The run that included it; absent while it waits, and for a turn on a person's computer. */
  run?: string;
  usedAt?: string;
  /** Used by a turn on a person's own computer, which makes no run (FOL-236). */
  usedLocally?: true;
  /** Where the sender runs, stamped by the platform; absent on a row from before the stamp. */
  fromPlace?: "cloud" | "local";
  /** The sender had read outside content, or did not say (counts as outside). */
  outside: boolean;
  /** An answer the platform sent back for a session's cloud turn (FOL-466): never answered back in turn. */
  reply?: true;
}

/** What claimed_run holds for a message a turn on a person's computer took: no run id is ever this. */
const LOCAL_TURN = "local-turn";
/** Before a claim's token while its run is not known to have been recorded (bindSessionMessages, freeStrandedMessages). */
const BOUND = "bound:";

export class SessionMessagesUnavailable extends Error {
  constructor() {
    super("session messages need the platform's database — this install has none");
  }
}

/** Refused because the conversation already has WAITING_MAX waiting. */
export class TooManyWaiting extends Error {}

type Row = {
  id: string;
  workspace: string;
  context_id: string;
  sender: string;
  sender_name: string;
  from_context: string | null;
  text: string;
  created_at: Date;
  claimed_run: string | null;
  claimed_at: Date | null;
  from_place?: string | null;
  outside?: boolean | null;
  reply_key?: string | null;
};

const rowOf = (r: Row): SessionMessageRow => ({
  id: r.id,
  workspace: r.workspace,
  context: r.context_id,
  from: r.sender_name,
  sender: r.sender,
  ...(r.from_context ? { fromContext: r.from_context } : {}),
  text: r.text,
  at: new Date(r.created_at).toISOString(),
  ...(r.claimed_run && r.claimed_run !== LOCAL_TURN ? { run: r.claimed_run } : {}),
  ...(r.claimed_run === LOCAL_TURN ? { usedLocally: true as const } : {}),
  ...(r.claimed_run && r.claimed_at ? { usedAt: new Date(r.claimed_at).toISOString() } : {}),
  ...(r.from_place === "cloud" || r.from_place === "local" ? { fromPlace: r.from_place } : {}),
  outside: r.outside !== false,
  ...(r.reply_key ? { reply: true as const } : {}),
});

/** What the run record carries — core's shape. */
export function asRunMessage(r: SessionMessageRow): SessionMessage {
  return { id: r.id, from: r.from, ...(r.fromContext ? { fromContext: r.fromContext } : {}), ...(r.fromPlace ? { place: r.fromPlace } : {}), at: r.at, text: r.text };
}

async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pool = db();
  if (!pool) throw new SessionMessagesUnavailable();
  const c = await pool.connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

/** Null when the text may be sent; otherwise why not. */
export function messageTextProblem(text: unknown): string | null {
  if (typeof text !== "string" || !text.trim()) return "text: the message, as a non-empty string";
  if (text.length > SESSION_MESSAGE_LIMITS.textChars) return `text: at most ${SESSION_MESSAGE_LIMITS.textChars.toLocaleString("en")} characters`;
  return null;
}

/** The lock a project's sends share and its delete or rename holds alone. */
const projectLock = (tenant: string, workspace: string) => `session_messages_project:${tenant}:${workspace}`;
/** The same lock, for the project's other shared records (the shared agent, FOL-550). */
export const projectLockName = projectLock;

export async function sendSessionMessage(m: {
  tenant: string;
  workspace: string;
  context: string;
  sender: string;
  senderName: string;
  fromContext?: string;
  text: string;
  /** Stamped by the caller that knows (the platform's own door, or a person's key): never read from a request body. */
  fromPlace?: "cloud" | "local";
  /** False only when the sender is known to have read nothing from outside; omitted counts as outside. */
  outside?: boolean;
  /** Is the project still there? Asked under the project's lock, so a send
   *  never lands after a delete swept its messages (Codex, 19 Nov 2026). */
  stillThere?: () => boolean | Promise<boolean>;
  /** The same question asked on the send's own connection, under the lock (no second connection from the pool while
   *  this one is held): true when the project is still there under this name. */
  witness?: (c: PoolClient) => Promise<boolean>;
}): Promise<SessionMessageRow> {
  const key = contextKey(m.context);
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLock(m.tenant, m.workspace)]);
      if (m.stillThere && !(await m.stillThere())) throw Object.assign(new Error(`project ${m.workspace} not found`), { status: 404 });
      if (m.witness && !(await m.witness(c))) throw Object.assign(new Error(`project ${m.workspace} not found`), { status: 404 });
      // One sender at a time per conversation, so the count below holds.
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`session_messages:${m.tenant}:${m.workspace}:${key}`]);
      await c.query(`DELETE FROM session_messages WHERE tenant=$1 AND created_at < now() - make_interval(days => $2)`, [m.tenant, KEEP_DAYS]);
      const waiting = Number(
        (await c.query<{ n: string }>(`SELECT count(*) AS n FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')`, [m.tenant, m.workspace, key])).rows[0]?.n ?? 0,
      );
      if (waiting >= WAITING_MAX) throw new TooManyWaiting(`${m.context} already has ${WAITING_MAX} messages waiting — they are used when its person includes them in a turn`);
      const id = `sm-${crypto.randomBytes(9).toString("base64url")}`;
      const r = (
        await c.query<Row>(
          `INSERT INTO session_messages (id, tenant, workspace, context_key, context_id, sender, sender_name, from_context, text, from_place, outside)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [id, m.tenant, m.workspace, key, m.context, m.sender, m.senderName, m.fromContext ?? null, m.text, m.fromPlace ?? null, m.outside === false ? false : null],
        )
      ).rows[0]!;
      await c.query("COMMIT");
      return rowOf(r);
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** What a conversation was sent, oldest first: `waiting` only those not
 *  yet in a turn (nor being claimed by one). */
export async function listSessionMessages(tenant: string, workspace: string, context: string, opts: { waiting?: boolean; limit?: number } = {}): Promise<SessionMessageRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  return withClient(async (c) => {
    const where = opts.waiting ? "AND claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')" : "";
    const rows = (
      await c.query<Row>(
        `SELECT * FROM (SELECT * FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 ${where} ORDER BY created_at DESC, id DESC LIMIT $4) newest ORDER BY created_at, id`,
        [tenant, workspace, contextKey(context), limit],
      )
    ).rows;
    return rows.map(rowOf);
  });
}

/** A message in a thread between two conversations, seen from one of them (FOL-307). */
export type ThreadMessage = SessionMessageRow & { direction: "in" | "out" };

/**
 * What `context` sent to other conversations of the project, the newest
 * `limit`, oldest first (FOL-307). Each row is the message as its receiver
 * sees it: `context` is the conversation it went to.
 */
export async function listSentSessionMessages(tenant: string, workspace: string, context: string, opts: { limit?: number } = {}): Promise<SessionMessageRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  return withClient(async (c) => {
    const rows = (
      await c.query<Row>(
        `SELECT * FROM (SELECT * FROM session_messages WHERE tenant=$1 AND workspace=$2 AND from_context=$3 ORDER BY created_at DESC, id DESC LIMIT $4) newest ORDER BY created_at, id`,
        [tenant, workspace, context, limit],
      )
    ).rows;
    return rows.map(rowOf);
  });
}

/**
 * The conversation between `context` and `other`, both ways, the newest
 * `limit`, oldest first (FOL-307): what `other` sent `context` ("in") and what
 * `context` sent `other` ("out"), each with whether it was taken into a turn.
 */
export async function listSessionThread(tenant: string, workspace: string, context: string, other: string, opts: { limit?: number } = {}): Promise<ThreadMessage[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  return withClient(async (c) => {
    const rows = (
      await c.query<Row & { direction: "in" | "out" }>(
        `SELECT * FROM (
           (SELECT *, 'in' AS direction FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND from_context=$6)
           UNION ALL
           (SELECT *, 'out' AS direction FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$4 AND from_context=$5)
           ORDER BY created_at DESC, id DESC LIMIT $7
         ) newest ORDER BY created_at, id`,
        [tenant, workspace, contextKey(context), contextKey(other), context, other, limit],
      )
    ).rows;
    return rows.map((r) => ({ ...rowOf(r), direction: r.direction }));
  });
}

/**
 * Take the named waiting messages for a turn being made, under `token`.
 * `taken` are the messages now the turn's, in the order sent; `refused` the
 * ids it could not take — not this conversation's, gone, or already in
 * another turn.
 *
 * `forRun` is a start made again under the run id its request row names, the
 * first attempt having died before it wrote the run's record (FOL-467). The
 * messages that attempt bound to that id are still this same turn's, so it
 * takes them again; no other turn ever does. Only for a run with no record.
 */
export async function claimSessionMessages(tenant: string, workspace: string, context: string, ids: readonly string[], token: string, forRun?: string): Promise<{ taken: SessionMessageRow[]; refused: string[] }> {
  const want = [...new Set(ids)];
  if (!want.length) return { taken: [], refused: [] };
  return withClient(async (c) => {
    const rows = (
      await c.query<Row>(
        `UPDATE session_messages SET claim_token=$5, claimed_at=now(), claimed_run=NULL
         WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND id = ANY($4::text[])
           AND ((claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')) OR claimed_run = $6::text)
         RETURNING *`,
        [tenant, workspace, contextKey(context), want, token, forRun ?? null],
      )
    ).rows;
    const taken = rows.map(rowOf).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
    const got = new Set(taken.map((t) => t.id));
    return { taken, refused: want.filter((id) => !got.has(id)) };
  });
}

/**
 * A turn on a person's own computer makes no run. When its person says yes
 * to the messages, they are held for it (a claim under `token`, by the same
 * rule as a cloud turn's, so no other turn can take them meanwhile); once
 * the turn reached the model they are used — `spendHeldSessionMessages` — and
 * otherwise freed (`freeSessionMessages`). A hold neither used nor freed
 * lapses after 10 minutes and they wait again.
 */
export const holdSessionMessages = (tenant: string, workspace: string, context: string, ids: readonly string[], token: string) => claimSessionMessages(tenant, workspace, context, ids, token);

/** The held messages were in a turn on a computer that reached the model: used, never offered again. Only this project's and conversation's (Codex). Returns how many. */
export async function spendHeldSessionMessages(tenant: string, workspace: string, context: string, token: string): Promise<number> {
  const r = await withClient((c) =>
    c.query(
      `UPDATE session_messages SET claim_token=NULL, claimed_run=$5, claimed_at=now() WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND claim_token=$4 AND claimed_run IS NULL`,
      [tenant, workspace, contextKey(context), token, LOCAL_TURN],
    ),
  );
  return r.rowCount ?? 0;
}

/** The turn did not reach the model: what it held waits again. Only this project's and conversation's. */
export async function freeHeldSessionMessages(tenant: string, workspace: string, context: string, token: string): Promise<number> {
  const r = await withClient((c) =>
    c.query(
      `UPDATE session_messages SET claim_token=NULL, claimed_at=NULL WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND claim_token=$4 AND claimed_run IS NULL`,
      [tenant, workspace, contextKey(context), token],
    ),
  );
  return r.rowCount ?? 0;
}

/** The turn was made: the token's messages are that run's. */
export class ClaimLost extends Error {
  status = 409;
}

/**
 * The claim's messages are the run's. Every one must still carry this
 * claim — one a lapsed claim lost to another turn refuses the run
 * (Codex, 19 Nov 2026). The token stays, marked, so a run then not made frees them.
 */
export async function bindSessionMessages(tenant: string, token: string, runId: string, expected?: number): Promise<void> {
  const r = await withClient((c) => c.query(`UPDATE session_messages SET claimed_run=$3, claimed_at=now(), claim_token=$4 WHERE tenant=$1 AND claim_token=$2 AND claimed_run IS NULL`, [tenant, token, runId, BOUND + token]));
  if (expected !== undefined && (r.rowCount ?? 0) !== expected) {
    throw new ClaimLost("a message was taken by another turn while this one waited to start — read them again; nothing was started");
  }
}

/**
 * The turn was not made, or some of its messages did not fit in it: they
 * wait again. `ids` frees only those; `bound` frees them even when bound to
 * a run — only for a run that does not exist (it was undone).
 */
export async function freeSessionMessages(tenant: string, token: string, opts: { ids?: string[]; bound?: boolean } = {}): Promise<void> {
  const ids = opts.ids;
  if (ids && !ids.length) return;
  await withClient((c) =>
    c.query(
      `UPDATE session_messages SET claim_token=NULL, claimed_at=NULL, claimed_run=NULL
        WHERE tenant=$1 AND ((claim_token=$2 AND claimed_run IS NULL) OR ($3::boolean AND claim_token IN ($2, $4) AND claimed_run IS NOT NULL))${ids ? " AND id = ANY($5::text[])" : ""}`,
      [tenant, token, opts.bound === true, BOUND + token, ...(ids ? [ids] : [])],
    ),
  );
}

/** The run a claim was bound to, if any. */
export async function claimedRunOf(tenant: string, token: string): Promise<string | null> {
  const r = await withClient((c) => c.query(`SELECT claimed_run FROM session_messages WHERE tenant=$1 AND claim_token = ANY($2::text[]) AND claimed_run IS NOT NULL LIMIT 1`, [tenant, [token, BOUND + token]]));
  return (r.rows[0]?.claimed_run as string | undefined) ?? null;
}

/**
 * The hourly upkeep's (queue.ts hourlyHousekeeping): messages bound more than an hour ago to a run that has no record,
 * with no request row that could still make it, wait again. Their start died between the bind and the record. A request
 * row never marked made could still make it for a day; then it is given up (run-requests.ts giveUpRequest), under the
 * lock a late recovery needs. A run that was recorded, or was and is deleted (records-pg.ts runDelete, a made request
 * row), keeps its messages used: the mark on the token goes, so nothing looks at them again. Only marked tokens are
 * looked at, never what an older release bound. A run is looked for in the whole organization, not under the project's
 * name: a rename that stopped half way leaves the two under different ones, and a finished run is no lost one.
 */
export async function freeStrandedMessages(): Promise<number> {
  if (!db()) return 0;
  const old = `m.claim_token LIKE '${BOUND}%' AND m.claimed_run IS NOT NULL AND m.claimed_at < now() - interval '1 hour'`;
  const named = (table: string, and = "") => `EXISTS (SELECT 1 FROM ${table} r WHERE r.tenant=m.tenant AND r.run_id=m.claimed_run${and})`;
  let n = 0;
  const open = await withClient(async (c) => {
    await c.query(`UPDATE session_messages m SET claim_token=NULL WHERE ${old} AND (${named("run_records")} OR ${named("run_requests", " AND r.made")})`);
    // A project whose runs are still files has no row to look for: left alone.
    const projects = (await c.query<{ tenant: string; workspace: string }>(`SELECT DISTINCT m.tenant, m.workspace FROM session_messages m WHERE ${old}`)).rows.filter((p) => records(p.tenant, p.workspace) !== null);
    const open: { tenant: string; workspace: string; request: string; run_id: string }[] = [];
    for (const p of projects) {
      const r = await c.query(
        `UPDATE session_messages m SET claim_token=NULL, claimed_at=NULL, claimed_run=NULL WHERE m.tenant=$1 AND m.workspace=$2 AND ${old} AND NOT ${named("run_records")} AND NOT ${named("run_requests")}`,
        [p.tenant, p.workspace],
      );
      n += r.rowCount ?? 0;
      open.push(
        ...(await c.query<(typeof open)[number]>(
          `SELECT DISTINCT r.tenant, r.workspace, r.request, r.run_id FROM run_requests r JOIN session_messages m ON m.tenant=r.tenant AND m.claimed_run=r.run_id
            WHERE m.tenant=$1 AND m.workspace=$2 AND ${old} AND m.claimed_at < now() - interval '1 day' AND NOT r.made`,
          [p.tenant, p.workspace],
        )).rows,
      );
    }
    return open;
  });
  if (open.length) {
    const { giveUpRequest } = await import("./run-requests.ts");
    for (const r of open) {
      if (records(r.tenant, r.workspace) === null) continue;
      // One start's lock not to be had (its recovery is under way): the others go on, and it is looked at again next hour.
      try {
        n += await giveUpRequest(r.tenant, r.workspace, r.request, r.run_id, `${BOUND}%`);
      } catch (err) {
        opsError("session_messages.give_up_failed", err, { tenant: r.tenant, workspace: r.workspace }, "warn");
      }
    }
  }
  return n;
}

/**
 * fn runs under the project's lock, in one transaction with `sql`: sends
 * wait, and none passes its folder check after; `during` (the folder's own
 * change) failing rolls the messages back. Without a database, only during.
 */
async function underProjectLock(tenant: string, workspace: string | string[], sql: (c: PoolClient) => Promise<unknown>, during?: () => Promise<void>): Promise<void> {
  if (!db()) {
    await during?.();
    return;
  }
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      // Several names in sorted order, as every holder of more than one takes them (lockNamesInTx): no inversion (Codex r7).
      for (const w of [...new Set([workspace].flat())].sort()) await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [projectLock(tenant, w)]);
      await sql(c);
      await during?.();
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/**
 * A project is renamed: its conversations' messages move with it, in the
 * same step as the folder (`during`) — one fails, neither moved.
 */
export async function renameWorkspaceSessionMessages(tenant: string, from: string, to: string, during?: () => Promise<void>): Promise<void> {
  // Both names, held to the end: no service account is made under the new one while the folder may still go back (Codex r6).
  await underProjectLock(
    tenant,
    [from, to],
    async (c) => {
      await c.query(`UPDATE session_messages SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      // Its sessions' owners, their grants and the cloud turns admitted as theirs move with it (FOL-466): a project
      // made again under the old name starts with no owner, trust or turn of the renamed one.
      await c.query(`UPDATE code_sessions SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      await c.query(`UPDATE platform_marks SET key=$3::text || substr(key, length($2::text)+1) WHERE tenant=$1 AND kind='session-read' AND starts_with(key, $2::text)`, [tenant, `${from}/`, `${to}/`]);
      await c.query(`UPDATE session_trust SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      await c.query(`UPDATE session_turns SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      // Its service accounts (In/Out S2) move in the same step as the folder, under the lock their making takes:
      // a project made again under the old name never gets one of them, and a failed move rolls them back.
      await c.query(`UPDATE service_accounts SET workspace=$3 WHERE tenant=$1 AND workspace=$2 AND deleted_at IS NULL`, [tenant, from, to]);
      // And their keys' grants in the same step, announced, so a partner's call never sees the account and its
      // key in two projects, even if the rename's later sweeps never run (Codex r8).
      const moved = await c.query<{ id: string }>(
        `UPDATE api_keys SET a2a = jsonb_set(a2a, '{workspace}', to_jsonb($3::text)) WHERE tenant=$1 AND a2a->>'workspace'=$2 AND a2a->>'serviceAccount' IS NOT NULL RETURNING id`,
        [tenant, from, to],
      );
      const { API_KEY_CHANNEL } = await import("./api-keys-db.ts");
      for (const k of moved.rows) await c.query(`SELECT pg_notify($1, $2)`, [API_KEY_CHANNEL, k.id]);
      // The shared agent's revision and history move with the project (FOL-550), and so does the snapshot that
      // holds its code: snapshot rows are per project, the blob per account, so the row moves (kept as long as it was).
      await c.query(
        `INSERT INTO snapshots (tenant, workspace, sha256, files, bytes, compressed_bytes, created_at, expires_at, run_ids)
           SELECT s.tenant, $3, s.sha256, s.files, s.bytes, s.compressed_bytes, s.created_at, s.expires_at, '{}'::text[]
             FROM snapshots s JOIN shared_agents a ON a.tenant = s.tenant AND a.workspace = s.workspace AND a.snapshot = s.sha256
            WHERE s.tenant=$1 AND s.workspace=$2
         ON CONFLICT (tenant, workspace, sha256) DO UPDATE SET expires_at = GREATEST(snapshots.expires_at, EXCLUDED.expires_at)`,
        [tenant, from, to],
      );
      await c.query(
        `DELETE FROM snapshots s USING shared_agents a
          WHERE s.tenant=$1 AND s.workspace=$2 AND a.tenant = s.tenant AND a.workspace = s.workspace AND a.snapshot = s.sha256 AND cardinality(s.run_ids) = 0`,
        [tenant, from],
      );
      await c.query(`UPDATE shared_agents SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      await c.query(`UPDATE shared_turns SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      // Who joined it and when each last looked move with it too (FOL-688).
      await c.query(`UPDATE shared_members SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
    },
    during,
  );
}

/**
 * A project is deleted: its messages go first, then the folder (`during`),
 * the project's lock held throughout so no send lands between. A crash in
 * between loses messages of a project being deleted; it never leaves them
 * for a new project of the name (Codex, 19 Nov 2026). A session lock, not a
 * transaction's: the delete is committed before the folder goes.
 */
export async function deleteWorkspaceSessionMessages(tenant: string, workspace: string, during?: () => Promise<void>): Promise<void> {
  if (!db()) {
    await during?.();
    return;
  }
  // A session lock held across the delete and `during` (on the process's one lock connection, FOL-478), in
  // the same 64-bit key space as the transaction lock the other writers of the project take. The DELETE runs
  // on the lock's own connection, never a pooled one: a sender holds a pooled connection while it waits for
  // this lock, so waiting for the pool while holding it could deadlock. Committed before `during` runs.
  await withNamedLock(
    projectLock(tenant, workspace),
    async (lock) => {
      await lock.query(`DELETE FROM session_messages WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      // Its sessions' owners, grants and admitted cloud turns go with it (FOL-466).
      await lock.query(`DELETE FROM code_sessions WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      await lock.query(`DELETE FROM platform_marks WHERE tenant=$1 AND kind='session-read' AND starts_with(key, $2)`, [tenant, `${workspace}/`]);
      await lock.query(`DELETE FROM session_trust WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      await lock.query(`DELETE FROM session_turns WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      // The shared agent goes with the project: a project made again under the name starts with none (FOL-550).
      await lock.query(`DELETE FROM shared_turns WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      await lock.query(`DELETE FROM shared_members WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      // Kept answers of reuse: steps (FOL-668) are the project's: a project made again starts with none.
      await lock.query(`DELETE FROM step_reuse WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      // Its code is no longer held for years: the snapshot ends now, and the sweep takes it (as any unused one).
      await lock.query(
        `UPDATE snapshots s SET expires_at = LEAST(s.expires_at, now()) FROM shared_agents a
          WHERE s.tenant=$1 AND s.workspace=$2 AND a.tenant = s.tenant AND a.workspace = s.workspace AND a.snapshot = s.sha256`,
        [tenant, workspace],
      );
      await lock.query(`DELETE FROM shared_agents WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      await during?.();
    },
    10 * 60_000,
    { wide: true },
  );
}

/** An account was deleted. */
export async function deleteTenantSessionMessages(tenant: string): Promise<void> {
  if (!db()) return;
  await withClient(async (c) => {
    await c.query(`DELETE FROM session_messages WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM code_sessions WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM session_trust WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM session_turns WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM shared_turns WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM shared_members WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM step_reuse WHERE tenant=$1`, [tenant]);
    await c.query(`DELETE FROM shared_agents WHERE tenant=$1`, [tenant]);
  });
}
