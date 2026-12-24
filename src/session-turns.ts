// A koder session's cloud turn, admitted as that session's (FOL-466, messaging plan designs 4, 5, 7).
//
//   admitSessionTurn   — at run creation, for the session's own owner, never a test: one row per run. Only an admitted
//                        turn sends as the session, takes its messages mid-turn, and has its answer sent back here.
//   sessionTurnOf      — the row for a run, or null (any other run under the context: an ordinary agent run, a rerun).
//   takeForTurn        — the run's lease reads its inbox: waiting messages of its session that may be shown unasked
//                        (waitReason: both grants, not outside) are claimed for the run, bound to it, and handed over
//                        as typed session envelopes. Anything else waits for the person.
//   sendFromTurn       — session_send from the turn: an outbound grant is needed (no one to ask in the cloud).
//   answerSessionTurn  — at the run's end, for `replies: 'platform'`: the answer goes back to each trusted sender whose
//                        message the run carried, once (unique reply key), retried by the hourly sweep until done.
//
// Messages are free (owner, 27 Nov 2026): nothing here is metered. What a cloud turn reads or writes from outside is
// not yet tracked by the platform, so everything a cloud turn sends is stamped `outside` (unknown counts as outside,
// design 4): it is stored and shown to the person on the other side, never delivered or answered unasked.
//
// Postgres only (as session_messages).

import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { contextKey } from "../../foldrun-core/src/conversation.ts";
import type { RunRecord } from "../../foldrun-core/src/store.ts";
import { db } from "./db.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { projectLockName, sendSessionMessage, SessionMessagesUnavailable, WAITING_MAX, type SessionMessageRow } from "./session-messages.ts";
import { granted, recipientOf, sessionOwner } from "./code-sessions.ts";

/** How a platform answer begins: the same lead koder writes (foldrun-cli REPLY_LEAD), so either side tells an answer. */
export const REPLY_LEAD = "↩ answer from ";
/** How long an admission whose run has no record yet holds its session: a start makes its run well inside this. */
const PENDING_MS = 120_000;
/** How long the hourly pass keeps trying to answer a turn (a full inbox on the other side, a project moving). */
const ANSWER_DAYS = 3;
/** One message's limit. */
const TEXT_MAX = 4_000;
/** How many messages one inbox read may hand a turn. */
const TAKE_MAX = 20;

export interface SessionTurn {
  tenant: string;
  workspace: string;
  runId: string;
  context: string;
  owner: string;
  ownerName: string;
  replies: "platform" | null;
  startOutside: boolean;
  sentTo: string[];
  answeredAt: string | null;
}

type TurnRow = {
  tenant: string;
  workspace: string;
  run_id: string;
  context_id: string;
  owner: string;
  owner_name: string;
  replies: string | null;
  start_outside: boolean | null;
  sent_to: string[] | null;
  answered_at: Date | null;
  created_at: Date;
};

const turnOf = (r: TurnRow): SessionTurn => ({
  tenant: r.tenant,
  workspace: r.workspace,
  runId: r.run_id,
  context: r.context_id,
  owner: r.owner,
  ownerName: r.owner_name,
  replies: r.replies === "platform" ? "platform" : null,
  startOutside: r.start_outside !== false,
  sentTo: r.sent_to ?? [],
  answeredAt: r.answered_at ? new Date(r.answered_at).toISOString() : null,
});

const pool = () => {
  const p = db();
  if (!p) throw new SessionMessagesUnavailable();
  return p;
};

async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool().connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

/** Why a turn cannot be admitted as `context`'s, or null when `person` owns it. */
export async function admissionProblem(m: { tenant: string; workspace: string; context: string; person: string | null; test: boolean }): Promise<{ status: number; message: string } | null> {
  if (m.test) return { status: 400, message: "session: a test run is never a session's turn — it sends and takes nothing" };
  if (!m.person) return { status: 403, message: "session: a session's turn is started by the person signed in (their own foldrun login), not a service key" };
  const owner = await sessionOwner(m.tenant, m.workspace, m.context);
  if (owner === null) return { status: 409, message: `session: ${m.context} is not registered (POST …/sessions/${m.context}/owner) — an unregistered id gets nothing automatic` };
  if (owner !== m.person) return { status: 403, message: `session: ${m.context} belongs to someone else` };
  return null;
}

/** Refused: the session is no longer this owner's under this project name (a rename or delete came between). */
export class SessionMoved extends Error {
  status = 409;
  constructor() {
    super("session: this project or session changed while the turn was being started — start it again");
  }
}

/** Refused: another admitted turn of the session is still running (design 5: one target at a time). */
export class SessionBusy extends Error {
  status = 409;
  runId: string;
  constructor(runId: string) {
    super(`session: a cloud turn of this session is still running (${runId}) — one at a time; wait for it or stop it`);
    this.runId = runId;
  }
}

/**
 * The run is the session's turn. Written before the run is queued, so its lease never reads before the row exists.
 * One live admitted turn per session (design 5): under the session's own lock, an earlier admitted turn whose run is
 * still going (`live` says, from the run record) refuses this one, so two turns never take one session's messages or
 * both send as it. An admission whose run has no record yet (another start between its admission and its run) holds
 * the session for PENDING_MS. A row already there for this run id (a start recovered under its request id) is kept.
 */
export async function admitSessionTurn(
  m: { tenant: string; workspace: string; runId: string; context: string; owner: string; ownerName: string; replies: "platform" | null; startOutside: boolean | null },
  live: (runId: string) => boolean | null,
): Promise<void> {
  const key = contextKey(m.context);
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      // The project's lock, shared, as every write that names a project by its name takes it (a rename or delete holds
      // it alone), and the owner read again under it: an admission never lands in a project that took the old name.
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(m.tenant, m.workspace)]);
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`session_turns:${m.tenant}:${m.workspace}:${key}`]);
      const owner = (await c.query<{ owner: string }>(`SELECT owner FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [m.tenant, m.workspace, key])).rows[0]?.owner;
      if (owner !== m.owner) throw new SessionMoved();
      const open = (await c.query<{ run_id: string; pending: boolean }>(
        `SELECT run_id, created_at > now() - make_interval(secs => $5) AS pending FROM session_turns WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND answered_at IS NULL AND run_id <> $4`,
        [m.tenant, m.workspace, key, m.runId, PENDING_MS / 1000],
      )).rows;
      // null: no record (yet) — still being made while its admission is fresh, else a start that never made its run.
      const busy = open.find((r) => {
        const v = live(r.run_id);
        return v === true || (v === null && r.pending);
      });
      if (busy) throw new SessionBusy(busy.run_id);
      await c.query(
        `INSERT INTO session_turns (tenant, workspace, run_id, context_key, context_id, owner, owner_name, replies, start_outside)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (tenant, run_id) DO UPDATE SET replies = EXCLUDED.replies, start_outside = EXCLUDED.start_outside, created_at = now()
           WHERE session_turns.owner = EXCLUDED.owner AND session_turns.workspace = EXCLUDED.workspace AND session_turns.answered_at IS NULL`,
        [m.tenant, m.workspace, m.runId, key, m.context, m.owner, m.ownerName.slice(0, 200), m.replies, m.startOutside === false ? false : null],
      );
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** The run was not made after all: its admission goes with it. */
export async function dropSessionTurn(tenant: string, runId: string): Promise<void> {
  if (!db()) return;
  await pool().query(`DELETE FROM session_turns WHERE tenant=$1 AND run_id=$2`, [tenant, runId]);
}

export async function sessionTurnOf(tenant: string, runId: string): Promise<SessionTurn | null> {
  if (!db()) return null;
  const r = await pool().query<TurnRow>(`SELECT * FROM session_turns WHERE tenant=$1 AND run_id=$2`, [tenant, runId]);
  return r.rows[0] ? turnOf(r.rows[0]) : null;
}

/** A message as a running turn's inbox hands it over: typed, so the sandbox renders it as another session's data. */
export interface SessionEnvelope {
  text: string;
  /** `session:<sending session>` — never a person's name: core reads it as a session's line, not the person's. */
  by: string;
  at: string;
  session: { id: string; from: string; fromContext: string | null; place: "cloud" | "local" | null; outside: boolean };
}

const envelopeOf = (m: SessionMessageRow): SessionEnvelope => ({
  text: m.text,
  by: `session:${m.fromContext ?? m.sender}`.slice(0, 200),
  at: m.at,
  session: { id: m.id, from: m.from, fromContext: m.fromContext ?? null, place: m.fromPlace ?? null, outside: m.outside },
});

type MsgRow = {
  id: string;
  workspace: string;
  context_id: string;
  sender: string;
  sender_name: string;
  from_context: string | null;
  text: string;
  created_at: Date;
  from_place: string | null;
  outside: boolean | null;
  reply_key: string | null;
};

const msgOf = (r: MsgRow): SessionMessageRow => ({
  id: r.id,
  workspace: r.workspace,
  context: r.context_id,
  from: r.sender_name,
  sender: r.sender,
  ...(r.from_context ? { fromContext: r.from_context } : {}),
  text: r.text,
  at: new Date(r.created_at).toISOString(),
  ...(r.from_place === "cloud" || r.from_place === "local" ? { fromPlace: r.from_place } : {}),
  outside: r.outside !== false,
});

/**
 * What a running admitted turn takes now: its session's waiting messages that may be shown unasked, claimed for the
 * run and bound to it in ONE statement, with the delivery rule (design 4) read inside it: the sender reported nothing
 * outside, its session has an owner (a legacy id never), this session takes its messages unasked, and the sender may
 * write here unasked. A message is taken by one turn only; one that must wait for its person stays waiting, and never
 * hides an eligible one behind it. Not for a turn that has ended, or any run that is not admitted.
 */
export async function takeForTurn(turn: SessionTurn): Promise<SessionEnvelope[]> {
  const key = contextKey(turn.context);
  const token = `turn-${turn.runId}`;
  const taken = (
    await pool().query<MsgRow>(
      `UPDATE session_messages m SET claim_token=$4, claimed_run=$5, claimed_at=now()
        WHERE m.id IN (
          SELECT w.id FROM session_messages w
           WHERE w.tenant=$1 AND w.workspace=$2 AND w.context_key=$3 AND w.claimed_run IS NULL
             AND (w.claim_token IS NULL OR w.claimed_at < now() - interval '10 minutes')
             AND w.outside = false AND w.from_context IS NOT NULL AND w.from_context <> $6
             AND EXISTS (SELECT 1 FROM code_sessions o WHERE o.tenant=w.tenant AND o.workspace=w.workspace AND o.context_id = w.from_context)
             AND EXISTS (SELECT 1 FROM session_trust g WHERE g.tenant=w.tenant AND g.workspace=w.workspace AND g.direction='in' AND g.receiver_key=$3 AND g.sender_id = w.from_context AND g.revoked_at IS NULL)
             AND EXISTS (SELECT 1 FROM session_trust g WHERE g.tenant=w.tenant AND g.workspace=w.workspace AND g.direction='out' AND g.receiver_key=$3 AND g.sender_id = w.from_context AND g.revoked_at IS NULL)
           ORDER BY w.created_at, w.id LIMIT $7
           FOR UPDATE SKIP LOCKED)
          AND m.claimed_run IS NULL
        RETURNING m.*`,
      [turn.tenant, turn.workspace, key, token, turn.runId, turn.context, TAKE_MAX],
    )
  ).rows.map(msgOf);
  return taken.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1)).map(envelopeOf);
}

export class NoGrant extends Error {
  status = 403;
}

/**
 * session_send from an admitted cloud turn. The sender is the session, as its owner; the place is the cloud; the text
 * is outside (what the turn read is not tracked yet). Refused without the session's outbound grant to `to`: there is
 * no one in the cloud to ask.
 */
export async function sendFromTurn(turn: SessionTurn, to: string, text: string): Promise<SessionMessageRow> {
  if (to === turn.context) throw new NoGrant("that is this session's own id — a message goes to another session");
  const refusal = `this session may not write to ${to} unasked — its owner allows that with /sessions trust ${to}; the person can send it from their computer`;
  if (!(await granted(turn.tenant, turn.workspace, "out", to, turn.context))) throw new NoGrant(refusal);
  // The grant names a session; that anyone can read it there is asked now (FOL-611): NoRecipient says why not.
  await recipientOf(turn.tenant, turn.workspace, to);
  let noGrant = false;
  try {
    return await sendSessionMessage({
      tenant: turn.tenant,
      workspace: turn.workspace,
      context: to,
      sender: `user:${turn.owner}`,
      senderName: turn.ownerName,
      fromContext: turn.context,
      text,
      fromPlace: "cloud",
      // On the send's own connection, under its locks, committed with the message or not at all: the turn's row is the
      // project's witness under this name (insertReply); the outbound grant is read again at the insert, so a revoke
      // that finished first stops it; and the recipient is noted as written to, so no automatic answer goes on top.
      witness: async (c) => {
        const there = await c.query(`SELECT 1 FROM session_turns WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [turn.tenant, turn.workspace, turn.runId]);
        if (!there.rows.length) return false;
        const g = await c.query(
          // FOR SHARE: a revoke (an UPDATE of this row) waits for this send to commit, or wins before it and is seen here.
          `SELECT 1 FROM session_trust WHERE tenant=$1 AND workspace=$2 AND direction='out' AND receiver_key=$3 AND sender_key=$4 AND revoked_at IS NULL LIMIT 1 FOR SHARE`,
          [turn.tenant, turn.workspace, contextKey(to), contextKey(turn.context)],
        );
        if (!g.rows.length) {
          noGrant = true;
          return false;
        }
        await c.query(`UPDATE session_turns SET sent_to = array_append(sent_to, $3) WHERE tenant=$1 AND run_id=$2 AND NOT ($3 = ANY(sent_to))`, [turn.tenant, turn.runId, to]);
        return true;
      },
    });
  } catch (err) {
    if (noGrant) throw new NoGrant(refusal);
    throw err;
  }
}

/** The text that goes back to a sender: koder's own shape (foldrun-cli replyText), within one message's limit. */
export function replyText(own: string, answer: string, max = TEXT_MAX): string {
  const lead = `${REPLY_LEAD}${own} to your message:\n\n`;
  const body = String(answer).trim();
  const room = max - lead.length;
  return body.length <= room ? `${lead}${body}` : `${lead}${body.slice(0, Math.max(0, room - 40)).trimEnd()}\n[cut: the answer was longer]`;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The turn ended: for `replies: 'platform'`, its answer goes back to each session whose message the run carried, when
 * that sender is trusted both ways (this session takes its messages unasked, and may write to it unasked), the message
 * was not itself an answer, and the turn did not already write to it. Each answer is inserted once (reply key); the
 * turn is marked answered after. Never throws: a failure is left for the hourly sweep.
 */
export async function answerSessionTurn(tenant: string, workspace: string, run: Pick<RunRecord, "id" | "status" | "test" | "steps" | "stopRequested">): Promise<void> {
  if (!db()) return;
  try {
    const turn = await sessionTurnOf(tenant, run.id);
    if (!turn || turn.answeredAt || turn.workspace !== workspace) return;
    if (run.status !== "completed" && run.status !== "failed") return;
    // Only under the name it was read under: a turn whose project moved meanwhile is left for the sweep to read again.
    const finish = () => pool().query(`UPDATE session_turns SET answered_at=now() WHERE tenant=$1 AND workspace=$2 AND run_id=$3 AND answered_at IS NULL`, [tenant, workspace, run.id]);
    const answer = run.status === "completed" && !run.stopRequested && run.test !== true ? turnAnswer(run) : "";
    if (turn.replies !== "platform" || !answer) {
      await finish();
      return;
    }
    const carried = (await pool().query<MsgRow>(`SELECT * FROM session_messages WHERE tenant=$1 AND workspace=$2 AND claimed_run=$3 ORDER BY created_at, id`, [tenant, workspace, run.id])).rows;
    const to: string[] = [];
    for (const r of carried) {
      const other = r.from_context;
      if (!other || other === turn.context || !SESSION_ID.test(other) || to.includes(other) || turn.sentTo.includes(other)) continue;
      // An answer never gets an answer back, or two sessions would answer each other in a loop.
      if (r.reply_key || r.text.startsWith(REPLY_LEAD)) continue;
      // A legacy sender (no owner) is never answered unasked; the grants are read again in the insert itself.
      if ((await sessionOwner(tenant, workspace, other)) === null) continue;
      to.push(other);
    }
    let all = true;
    for (const other of to) {
      // "moved": the project was renamed or deleted meanwhile; "full": the recipient has its most waiting — either is
      // left unanswered here, for the sweep to try again (a deleted project's row is gone with it).
      const got = await insertReply(turn, other, replyText(turn.context, answer));
      if (got === "moved" || got === "full") all = false;
    }
    if (all) await finish();
  } catch (err) {
    opsError("session_turns.answer_failed", err, { tenant, runId: run.id });
  }
}

/**
 * One answer, at most once per (turn, recipient): a retried completion inserts nothing new. Under the project's lock,
 * shared, with the turn's own row as the witness that the project is still there under this name: a delete or a rename
 * moves or removes that row under the same lock held alone, so an answer never lands in a deleted project or under an
 * old name. The trust is read in the insert itself, in the answer's own direction (this session takes the recipient's
 * messages unasked, and may write to it unasked), and the recipient's waiting limit holds as for any send.
 */
async function insertReply(turn: SessionTurn, to: string, text: string): Promise<"sent" | "skipped" | "moved" | "full"> {
  const id = `sm-${crypto.randomBytes(9).toString("base64url")}`;
  const toKey = contextKey(to);
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(turn.tenant, turn.workspace)]);
      const there = await c.query(`SELECT 1 FROM session_turns WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [turn.tenant, turn.workspace, turn.runId]);
      if (!there.rows.length) {
        await c.query("ROLLBACK");
        return "moved";
      }
      // The recipient's own send lock, so its count below holds (as sendSessionMessage takes it).
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`session_messages:${turn.tenant}:${turn.workspace}:${toKey}`]);
      const waiting = Number(
        (await c.query<{ n: string }>(`SELECT count(*) AS n FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND claimed_run IS NULL AND (claim_token IS NULL OR claimed_at < now() - interval '10 minutes')`, [turn.tenant, turn.workspace, toKey])).rows[0]?.n ?? 0,
      );
      if (waiting >= WAITING_MAX) {
        await c.query("ROLLBACK");
        return "full";
      }
      const r = await c.query(
        `INSERT INTO session_messages (id, tenant, workspace, context_key, context_id, sender, sender_name, from_context, text, from_place, outside, reply_key)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,'cloud',NULL,$10
          WHERE EXISTS (SELECT 1 FROM session_trust g WHERE g.tenant=$2 AND g.workspace=$3 AND g.direction='in' AND g.receiver_key=$11 AND g.sender_key=$4 AND g.revoked_at IS NULL)
            AND EXISTS (SELECT 1 FROM session_trust g WHERE g.tenant=$2 AND g.workspace=$3 AND g.direction='out' AND g.receiver_key=$4 AND g.sender_key=$11 AND g.revoked_at IS NULL)
         ON CONFLICT (tenant, reply_key) WHERE reply_key IS NOT NULL DO NOTHING`,
        [id, turn.tenant, turn.workspace, toKey, to, `user:${turn.owner}`, turn.ownerName, turn.context, text, `${turn.runId}:${to}`, contextKey(turn.context)],
      );
      await c.query("COMMIT");
      return (r.rowCount ?? 0) > 0 ? "sent" : "skipped";
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** What the turn answered: its last result that is not a `sandbox: own` job's (core runner runResult). */
function turnAnswer(run: Pick<RunRecord, "steps">): string {
  for (let i = run.steps.length - 1; i >= 0; i--) {
    const st = run.steps[i]!;
    if (st.subagentOf) continue;
    const r = typeof st.result === "string" ? st.result.trim() : "";
    if (r) return r;
  }
  return "";
}

/**
 * The hourly pass: admitted turns whose run ended without being answered (the worker died between, the database
 * blinked) are answered from the record now. Bounded; never throws.
 */
export async function sweepSessionTurns(readRun: (tenant: string, workspace: string, runId: string) => RunRecord | null, limit = 1000): Promise<number> {
  if (!db()) return 0;
  let n = 0;
  try {
    const rows = (await pool().query<TurnRow>(`SELECT * FROM session_turns WHERE answered_at IS NULL AND created_at < now() - interval '5 minutes' ORDER BY created_at LIMIT $1`, [limit])).rows;
    const giveUp = (r: TurnRow) => pool().query(`UPDATE session_turns SET answered_at=now() WHERE tenant=$1 AND workspace=$2 AND run_id=$3 AND answered_at IS NULL`, [r.tenant, r.workspace, r.run_id]);
    for (const r of rows) {
      let run: RunRecord | null = null;
      try {
        run = readRun(r.tenant, r.workspace, r.run_id);
      } catch {
        run = null;
      }
      if (!run) {
        // The run is gone (deleted, or past how long runs are kept): nothing to answer from. Given a day first, so a
        // record another copy has not written yet is not taken for gone.
        if (Date.now() - new Date(r.created_at).getTime() > 86_400_000) await giveUp(r);
        continue;
      }
      // A turn still going holds its session, however old: only an ended one is given up on.
      if (run.status !== "completed" && run.status !== "failed") continue;
      // Past ANSWER_DAYS an ended turn is given up on (a recipient that stayed full): never kept trying.
      if (Date.now() - new Date(r.created_at).getTime() > ANSWER_DAYS * 86_400_000) {
        await giveUp(r);
        continue;
      }
      await answerSessionTurn(r.tenant, r.workspace, run);
      n++;
    }
  } catch (err) {
    opsError("session_turns.sweep_failed", err, {});
  }
  return n;
}
