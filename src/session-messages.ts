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
//   bind   — the run was made: the token's claim becomes that run's.
//   free   — the run was not made: its claim goes back to waiting. A claim
//            neither bound nor freed (the process died between) lapses
//            after 10 minutes.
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
import fs from "node:fs";
import { workspaceDir } from "../../foldrun-core/src/store.ts";
import { db, withNamedLock } from "./db.ts";
import { contextKey } from "../../foldrun-core/src/conversation.ts";
import { SESSION_MESSAGE_LIMITS, type SessionMessage } from "../../foldrun-core/src/conversation.ts";
import { CLOSE_WORKSPACE_SESSIONS_SQL, deleteTenantSessions, deleteWorkspaceSessions, lockId, projectLock, renameWorkspaceSessions } from "./session-owners.ts";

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
  /** Where the sender ran, stamped by the platform (FOL-461); absent when not known. */
  fromPlace?: "local" | "cloud";
  /** The sender had read outside content, or nobody can say it had not (FOL-461). */
  outside: boolean;
  /** The sender's owner allowed it to write here without asking, when it was sent. */
  outboundGranted: boolean;
  /** Whether it may be taken in without asking now (AUTO_ADMIT_SQL); only on the waiting list's rows. */
  autoAdmit?: boolean;
}

/** What claimed_run holds for a message a turn on a person's computer took: no run id is ever this. */
const LOCAL_TURN = "local-turn";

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
  from_place: string | null;
  outside: boolean | null;
  outbound_granted: boolean | null;
  /** Only where a query asks for it: AUTO_ADMIT_SQL, read in the same statement. */
  auto_admit?: boolean | null;
};

/**
 * Taken in without asking (FOL-461, design 4), as one SQL condition on a
 * session_messages row `m`: the receiving session registered and keeping the
 * rules, its owner trusting the sender's session (`in`, not revoked), the
 * sender's owner having let it write here when it was sent, and the sender
 * having read nothing from outside. The waiting list says it (`auto`) and the
 * claim enforces it with this same text, each inside one statement, so the
 * conditions are read together from one snapshot (Codex).
 */
export const AUTO_ADMIT_SQL = (m: string) =>
  `(${m}.from_context IS NOT NULL AND ${m}.outbound_granted IS TRUE AND ${m}.outside IS FALSE` +
  ` AND EXISTS (SELECT 1 FROM code_sessions cs WHERE cs.tenant=${m}.tenant AND cs.workspace=${m}.workspace AND cs.context_key=${m}.context_key AND cs.enforces)` +
  ` AND EXISTS (SELECT 1 FROM session_trust st WHERE st.tenant=${m}.tenant AND st.workspace=${m}.workspace AND st.context_key=${m}.context_key AND st.other_id=${m}.from_context AND st.direction='in' AND st.revoked_at IS NULL))`;

/**
 * Which registration of a session a private read or claim was authorised for (FOL-461, Codex): `undefined` asks
 * nothing, `null` says "nobody's" (a legacy id), a string is the `reg` the caller was checked as owning. The
 * condition goes into the statement that reads or takes, so the answer and the registration are one snapshot: a
 * project deleted and made again meanwhile gives the old owner nothing, and holds nothing.
 */
export type RegGuard = string | null | undefined;
const guardSql = (reg: RegGuard, keyParam: string, regParam: string): string =>
  reg === undefined
    ? `(${keyParam}::text IS NULL OR ${regParam}::text IS NULL OR TRUE)`
    : `(CASE WHEN ${regParam}::text IS NULL THEN NOT EXISTS (SELECT 1 FROM code_sessions g WHERE g.tenant=$1 AND g.workspace=$2 AND g.context_key=${keyParam})` +
      ` ELSE EXISTS (SELECT 1 FROM code_sessions g WHERE g.tenant=$1 AND g.workspace=$2 AND g.context_key=${keyParam} AND g.reg=${regParam}::text) END)`;
const guardArg = (reg: RegGuard): string | null => (reg === undefined ? null : reg);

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
  ...(r.from_place === "local" || r.from_place === "cloud" ? { fromPlace: r.from_place } : {}),
  // Unknown is outside: a row from before, an old client, an app that does not say (FOL-461).
  outside: r.outside !== false,
  outboundGranted: r.outbound_granted === true,
  ...(typeof r.auto_admit === "boolean" ? { autoAdmit: r.auto_admit } : {}),
});

/** What the run record carries — core's shape. */
export function asRunMessage(r: SessionMessageRow): SessionMessage {
  return { id: r.id, from: r.from, ...(r.fromContext ? { fromContext: r.fromContext } : {}), ...(r.fromPlace ? { fromPlace: r.fromPlace } : {}), at: r.at, text: r.text };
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

/** An automatic send with no grant behind it at the moment of sending: 409, nothing stored. */
export class OutboundNotGranted extends Error {
  status = 409;
}

export async function sendSessionMessage(m: {
  tenant: string;
  workspace: string;
  context: string;
  sender: string;
  senderName: string;
  fromContext?: string;
  /** Stamped by the route from who called, never from the body (FOL-461). */
  fromPlace?: "local" | "cloud";
  /** False only when an owned, enforcing sender reported a clean turn. */
  outside?: boolean;
  /** The sender is an owned session: record whether its owner lets it write to `context` unasked —
   *  read in the same transaction as the insert, so a grant taken back first is seen (Codex review). */
  checkOutbound?: boolean;
  /** An automatic send (an answer going back by itself): refused unless that grant holds now. */
  requireOutbound?: boolean;
  /**
   * The registration of `fromContext` the caller was checked as owning (FOL-461, Codex): a string, or null for an
   * id nobody registered. Checked here, under the project's lock, against the row as it is now — a mismatch (the
   * project deleted and made again meanwhile) stores nothing — and where the message came from (`fromPlace`),
   * whether it counts as outside and whether its owner lets it write here unasked are all taken from that row in
   * this same transaction, so they are never an earlier registration's. Replaces `fromPlace`, `outside` and
   * `checkOutbound` when given.
   */
  fromReg?: string | null;
  /** The sender's own report that its turn read nothing from outside (believed only of an enforcing, owned session). */
  claimsClean?: boolean;
  /**
   * The first-use marks (FOL-461, Codex round 32 #6): an id nobody registered — the recipient, and a sender sent as
   * with `fromReg: null` — becomes legacy for good, in this transaction, only once every check passed and the
   * message goes in. A refused send marks nothing, so a fresh id it named can still be registered.
   */
  markUsed?: boolean;
  text: string;
  /** Is the project still there? Asked under the project's lock, so a send
   *  never lands after a delete swept its messages (Codex, 19 Nov 2026). */
  stillThere?: () => boolean | Promise<boolean>;
}): Promise<SessionMessageRow> {
  const key = contextKey(m.context);
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLock(m.tenant, m.workspace)]);
      if (m.stillThere && !(await m.stillThere())) throw Object.assign(new Error(`project ${m.workspace} not found`), { status: 404 });
      // The ids' own locks, the ones a registration takes, in one order (Codex round 32 #6): "no row" read below holds
      // until the marks commit, so a registration either came first or finds the mark.
      if (m.markUsed) for (const k of [...new Set([key, ...(m.fromContext && m.fromReg === null ? [contextKey(m.fromContext)] : [])])].sort()) await lockId(c, m.tenant, m.workspace, k);
      // One sender at a time per conversation, so the count below holds.
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`session_messages:${m.tenant}:${m.workspace}:${key}`]);
      await c.query(`DELETE FROM session_messages WHERE tenant=$1 AND created_at < now() - make_interval(days => $2)`, [m.tenant, KEEP_DAYS]);
      if (m.fromContext && m.fromReg !== undefined) {
        const fk = contextKey(m.fromContext);
        const row = (await c.query<{ reg: string; enforces: boolean }>(`SELECT reg, enforces FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3 FOR SHARE`, [m.tenant, m.workspace, fk])).rows[0];
        // FOR SHARE: a heartbeat changing `enforces` waits for this send, so the grant read below is read with the
        // enforcement read here, never one from after a heartbeat turned it off (Codex round 30 #6).
        if (m.fromReg === null ? row : row?.reg !== m.fromReg) throw Object.assign(new Error(`session ${m.fromContext} changed meanwhile — nothing was sent; ask again`), { status: 409 });
        m = { ...m, fromPlace: row ? "local" : undefined, outside: !(row?.enforces && m.claimsClean === true), checkOutbound: !!row };
      }
      const waiting = Number(
        (await c.query<{ n: string }>(`SELECT count(*) AS n FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')`, [m.tenant, m.workspace, key])).rows[0]?.n ?? 0,
      );
      if (waiting >= WAITING_MAX) throw new TooManyWaiting(`${m.context} already has ${WAITING_MAX} messages waiting — they are used when its person includes them in a turn`);
      // The grant's row is locked FOR SHARE until the insert commits: a revocation (an UPDATE of that row) waits
      // for this send, or commits first and the row is read again without it — one definite order (Codex).
      const outboundGranted =
        (m.checkOutbound || m.requireOutbound) && m.fromContext
          ? Boolean(
              (
                await c.query(`SELECT 1 FROM session_trust WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND other_key=$4 AND direction='out' AND revoked_at IS NULL FOR SHARE`, [
                  m.tenant,
                  m.workspace,
                  contextKey(m.fromContext),
                  key,
                ])
              ).rowCount,
            )
          : false;
      if (m.requireOutbound && !outboundGranted) throw new OutboundNotGranted(`${m.fromContext} may not write to ${m.context} unasked — its owner has not granted it (or took it back); nothing was sent`);
      if (m.markUsed) {
        const mark = async (k: string, ctx: string) => {
          const had = (await c.query(`SELECT 1 FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [m.tenant, m.workspace, k])).rowCount;
          if (!had) await c.query(`INSERT INTO session_legacy (tenant, workspace, context_key, context_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [m.tenant, m.workspace, k, ctx]);
        };
        await mark(key, m.context);
        // The sender was checked as nobody's above (fromReg null, its row read under its lock): marked with it.
        if (m.fromContext && m.fromReg === null) await mark(contextKey(m.fromContext), m.fromContext);
      }
      const id = `sm-${crypto.randomBytes(9).toString("base64url")}`;
      const r = (
        await c.query<Row>(
          `INSERT INTO session_messages (id, tenant, workspace, context_key, context_id, sender, sender_name, from_context, text, from_place, outside, outbound_granted)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
          [id, m.tenant, m.workspace, key, m.context, m.sender, m.senderName, m.fromContext ?? null, m.text, m.fromPlace ?? null, m.outside !== false, outboundGranted],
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
export async function listSessionMessages(tenant: string, workspace: string, context: string, opts: { waiting?: boolean; limit?: number; reg?: RegGuard } = {}): Promise<SessionMessageRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  return withClient(async (c) => {
    const where = opts.waiting ? "AND claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')" : "";
    const rows = (
      await c.query<Row>(
        `SELECT * FROM (SELECT m.*, ${AUTO_ADMIT_SQL("m")} AS auto_admit FROM session_messages m WHERE tenant=$1 AND workspace=$2 AND context_key=$3 ${where} AND ${guardSql(opts.reg, "$3", "$5")} ORDER BY created_at DESC, id DESC LIMIT $4) newest ORDER BY created_at, id`,
        [tenant, workspace, contextKey(context), limit, guardArg(opts.reg)],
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
export async function listSentSessionMessages(tenant: string, workspace: string, context: string, opts: { limit?: number; reg?: RegGuard } = {}): Promise<SessionMessageRow[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  return withClient(async (c) => {
    const rows = (
      await c.query<Row>(
        `SELECT * FROM (SELECT * FROM session_messages WHERE tenant=$1 AND workspace=$2 AND from_context=$3 AND ${guardSql(opts.reg, "$5", "$6")} ORDER BY created_at DESC, id DESC LIMIT $4) newest ORDER BY created_at, id`,
        [tenant, workspace, context, limit, contextKey(context), guardArg(opts.reg)],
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
export async function listSessionThread(tenant: string, workspace: string, context: string, other: string, opts: { limit?: number; reg?: RegGuard } = {}): Promise<ThreadMessage[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  return withClient(async (c) => {
    const rows = (
      await c.query<Row & { direction: "in" | "out" }>(
        `SELECT * FROM (
           (SELECT *, 'in' AS direction FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND from_context=$6 AND ${guardSql(opts.reg, "$3", "$8")})
           UNION ALL
           (SELECT *, 'out' AS direction FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$4 AND from_context=$5 AND ${guardSql(opts.reg, "$3", "$8")})
           ORDER BY created_at DESC, id DESC LIMIT $7
         ) newest ORDER BY created_at, id`,
        [tenant, workspace, contextKey(context), contextKey(other), context, other, limit, guardArg(opts.reg)],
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
 * `trusted` names those of `ids` in only by a grant, no person having said
 * yes to them (FOL-461): one that does not meet AUTO_ADMIT_SQL is never taken
 * and is named in `untrusted` instead. The condition and the claim are one
 * statement, so they are read from the same snapshot, and a failure takes
 * nothing (Codex). `allOrNone`: any untrusted, nothing at all is taken.
 */
export async function claimSessionMessages(
  tenant: string,
  workspace: string,
  context: string,
  ids: readonly string[],
  token: string,
  opts: { trusted?: readonly string[]; allOrNone?: boolean; reg?: RegGuard } = {},
): Promise<{ taken: SessionMessageRow[]; refused: string[]; untrusted: string[] }> {
  const want = [...new Set(ids)];
  if (!want.length) return { taken: [], refused: [], untrusted: [] };
  const trusted = [...new Set(opts.trusted ?? [])].filter((id) => want.includes(id));
  return withClient(async (c) => {
    const rows = (
      await c.query<Row & { untrusted: boolean }>(
        `WITH inel AS (
           SELECT m.id FROM session_messages m WHERE m.tenant=$1 AND m.workspace=$2 AND m.context_key=$3 AND m.id = ANY($6::text[])
             AND m.claimed_run IS NULL AND (m.claim_token IS NULL OR m.claimed_at < now() - interval '10 minutes')
             AND NOT ${AUTO_ADMIT_SQL("m")} AND ${guardSql(opts.reg, "$3", "$8")}
         ), upd AS (
           UPDATE session_messages SET claim_token=$5, claimed_at=now()
           WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND id = ANY($4::text[]) AND claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')
             AND id NOT IN (SELECT id FROM inel) AND ($7::boolean IS NOT TRUE OR NOT EXISTS (SELECT 1 FROM inel))
             AND ${guardSql(opts.reg, "$3", "$8")}
           RETURNING *
         )
         SELECT upd.*, false AS untrusted FROM upd
         UNION ALL
         SELECT m.*, true AS untrusted FROM session_messages m WHERE m.tenant=$1 AND m.workspace=$2 AND m.context_key=$3 AND m.id IN (SELECT id FROM inel)`,
        [tenant, workspace, contextKey(context), want, token, trusted, opts.allOrNone === true, guardArg(opts.reg)],
      )
    ).rows;
    const taken = rows.filter((r) => !r.untrusted).map(rowOf).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
    const untrusted = rows.filter((r) => r.untrusted).map((r) => r.id);
    const got = new Set(taken.map((t) => t.id));
    return { taken, refused: want.filter((id) => !got.has(id) && !untrusted.includes(id)), untrusted };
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
export const holdSessionMessages = claimSessionMessages;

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
 * (Codex, 19 Nov 2026). The token stays, so a run then not made frees them.
 */
export async function bindSessionMessages(tenant: string, token: string, runId: string, expected?: number): Promise<void> {
  const r = await withClient((c) => c.query(`UPDATE session_messages SET claimed_run=$3, claimed_at=now() WHERE tenant=$1 AND claim_token=$2 AND claimed_run IS NULL`, [tenant, token, runId]));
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
        WHERE tenant=$1 AND claim_token=$2 AND (claimed_run IS NULL OR $3::boolean)${ids ? " AND id = ANY($4::text[])" : ""}`,
      ids ? [tenant, token, opts.bound === true, ids] : [tenant, token, opts.bound === true],
    ),
  );
}

/** The run a claim was bound to, if any. */
export async function claimedRunOf(tenant: string, token: string): Promise<string | null> {
  const r = await withClient((c) => c.query(`SELECT claimed_run FROM session_messages WHERE tenant=$1 AND claim_token=$2 AND claimed_run IS NOT NULL LIMIT 1`, [tenant, token]));
  return (r.rows[0]?.claimed_run as string | undefined) ?? null;
}

/**
 * fn runs under the project's lock, in one transaction with `sql`: sends
 * wait, and none passes its folder check after; `during` (the folder's own
 * change) failing rolls the messages back. Without a database, only during.
 */
async function underProjectLock(tenant: string, workspace: string, sql: (c: PoolClient) => Promise<unknown>, during?: () => Promise<void>): Promise<void> {
  if (!db()) {
    await during?.();
    return;
  }
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [projectLock(tenant, workspace)]);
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
  await underProjectLock(
    tenant,
    from,
    async (c) => {
      await c.query(`UPDATE session_messages SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
      await renameWorkspaceSessions(c, tenant, from, to);
    },
    during,
  );
}

/**
 * A project is deleted (FOL-461, Codex round 30 #1 and #3). Under the project's lock, held throughout so no send,
 * registration or admitted turn lands between: its messages go; its sessions are closed to everyone
 * (CLOSE_WORKSPACE_SESSIONS_SQL) and that is committed; then `removal` — the project's records and folder (core
 * deleteWorkspaceAsync's `around`), which the revision store's drops, needing pooled connections, are outside of;
 * then the sessions' rows go. A removal that fails, or a crash in it, leaves the sessions closed: what survives is
 * open to no one, and nothing is inherited by a project made again under the name. A delete refused before (the
 * revision store unreachable) never gets here, and leaves the project as it was.
 *
 * Every statement runs on the lock's own connection, and `removal` takes none from the pool: with every pooled
 * connection held by writers waiting for this lock, nothing here waits for one (Codex round 29 #1, round 30 #3).
 */
export async function deleteWorkspaceSessionMessages(tenant: string, workspace: string, removal?: () => void | Promise<void>): Promise<void> {
  if (!db()) {
    await removal?.();
    return;
  }
  await withNamedLock(
    projectLock(tenant, workspace),
    async (lock) => {
      await lock.query(`DELETE FROM session_messages WHERE tenant=$1 AND workspace=$2`, [tenant, workspace]);
      await lock.query(CLOSE_WORKSPACE_SESSIONS_SQL, [tenant, workspace]);
      await removal?.();
      await deleteWorkspaceSessions(lock, tenant, workspace);
    },
    10 * 60_000,
    { wide: true },
  );
}

/**
 * Finish what a project's delete left (Codex round 31 #6): a delete closes the project (`closing`, committed) before
 * its folder goes and removes the sessions' rows after; a crash or a failed statement between leaves `closing` set.
 * For each such project whose folder is gone, under the project's lock as the delete took it, the rows go now — so
 * a project made again under the name inherits none of them and may register those ids. A folder still there is a
 * project whose removal failed: its sessions stay closed. Run at boot, every few minutes, and when a delete is
 * asked again of a project that is gone. Answers how many projects were finished.
 */
export async function finishClosedProjects(only?: { tenant: string; workspace: string }): Promise<number> {
  if (!db()) return 0;
  const rows = only
    ? [only]
    : await withClient(async (c) => (await c.query<{ tenant: string; workspace: string }>(`SELECT tenant, workspace FROM project_epochs WHERE closing`)).rows);
  let n = 0;
  for (const { tenant, workspace } of rows) {
    if (fs.existsSync(workspaceDir(tenant, workspace))) continue;
    await withNamedLock(
      projectLock(tenant, workspace),
      async (lock) => {
        const still = (await lock.query(`SELECT 1 FROM project_epochs WHERE tenant=$1 AND workspace=$2 AND closing`, [tenant, workspace])).rowCount;
        // Again under the lock: finished meanwhile, or a folder there again (left closed: see the reply's residual).
        if (!still || fs.existsSync(workspaceDir(tenant, workspace))) return;
        await deleteWorkspaceSessions(lock, tenant, workspace);
        n++;
      },
      60_000,
      { wide: true },
    );
  }
  return n;
}

/** An account was deleted. */
export async function deleteTenantSessionMessages(tenant: string): Promise<void> {
  if (!db()) return;
  await withClient(async (c) => {
    await c.query(`DELETE FROM session_messages WHERE tenant=$1`, [tenant]);
    await deleteTenantSessions(c, tenant);
  });
}
