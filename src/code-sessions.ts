// The registry of koder sessions and what their owners allowed (messaging plan, designs 1, 3, 4).
//
//   registerSession — a session is made: its owner is the person signed in, fixed for good. Registering the same id again
//                     by the same person only renews it; by another person is refused (never reassigned).
//   sessionOwner    — the owner, or null for an id with no row (a legacy id: no owner, never given one here).
//   mayUseSession   — may this person speak as, run under, or read the inbox of this session? Only its owner. A legacy id
//                     is not usable by a new client.
//   recipientOf     — may a message to this id be read by anyone here, and by whom? A sender is told the truth (FOL-611).
//   noteInboxRead   — a client reads this id's inbox, so a message to it can arrive, registered or not (FOL-611).
//   listRegistered  — the project's registered sessions, so an agent finds one without asking the person (FOL-437).
//   grantTrust / revokeTrust / trusted — the grants, by the owner of the session that holds them.
//   mayDeliverUnasked — design 4's rule: inbound grant, outbound grant, the message not `outside`, a receiver that enforces.
//
// Postgres only (as session_messages).

import crypto from "node:crypto";
import { contextKey } from "../../foldrun-core/src/conversation.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { listRunSummaries } from "../../foldrun-core/src/store.ts";
import { db } from "./db.ts";
import { KEEP_DAYS, projectLockName, SessionMessagesUnavailable } from "./session-messages.ts";

const pool = () => {
  const p = db();
  if (!p) throw new SessionMessagesUnavailable();
  return p;
};

export class NotOwner extends Error {
  status = 403;
}

/** Register a session as `owner`. The first registration fixes the owner; the same owner again renews `last_seen`. */
export async function registerSession(m: { tenant: string; workspace: string; context: string; owner: string; client?: string }): Promise<{ created: boolean }> {
  const r = await pool().query<{ owner: string; inserted: boolean }>(
    `INSERT INTO code_sessions (tenant, workspace, context_key, context_id, owner, client)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tenant, workspace, context_key) DO UPDATE SET last_seen_at = now(), client = coalesce(EXCLUDED.client, code_sessions.client) WHERE code_sessions.owner = EXCLUDED.owner AND NOT code_sessions.archived
     RETURNING owner, (xmax = 0) AS inserted`,
    [m.tenant, m.workspace, contextKey(m.context), m.context, m.owner, m.client ?? null],
  );
  if (!r.rows[0]) throw new NotOwner(`session ${m.context} belongs to someone else`);
  return { created: r.rows[0].inserted };
}

export async function sessionOwner(tenant: string, workspace: string, context: string): Promise<string | null> {
  const r = await pool().query<{ owner: string }>(`SELECT owner FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND NOT archived`, [tenant, workspace, contextKey(context)]);
  return r.rows[0]?.owner ?? null;
}

/** Only the owner may use a session id as a sender, run context, inbox or thread. An id nobody registered is refused. */
export async function mayUseSession(tenant: string, workspace: string, context: string, person: string): Promise<boolean> {
  return (await sessionOwner(tenant, workspace, context)) === person;
}

/** Refused before anything is stored: nobody here could ever read a message to this id (FOL-611). */
export class NoRecipient extends Error {
  status: number;
  code: "session_unknown" | "session_owner_gone";
  constructor(code: NoRecipient["code"], context: string) {
    super(
      code === "session_unknown"
        ? `no session ${context} is known in this project — nothing was sent. If it exists, it is in another project or organization, or under another sign-in there: its own status line says which`
        : `the person ${context} belongs to can no longer take messages in this project — nothing was sent`,
    );
    this.code = code;
    this.status = code === "session_unknown" ? 404 : 409;
  }
}

/**
 * Who would read a message to `context` in this project: its registered owner, or null for a conversation nobody
 * registered (whoever continues it). Known without an owner: a run of the project belongs to it, it has sent a message
 * here (an outside agent's return address), it was given one, or its inbox was read in the last 30 days by a caller who
 * may start runs here (a client whose registration failed, or an older one that has none). Anything else throws NoRecipient, with one answer for
 * an id that does not exist and one that lives elsewhere, so nobody learns of a session outside the project.
 */
export async function recipientOf(tenant: string, workspace: string, context: string): Promise<{ owner: string | null }> {
  const key = contextKey(context);
  const own = (await pool().query<{ owner: string; archived: boolean }>(`SELECT owner, archived FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [tenant, workspace, key])).rows[0];
  if (own?.archived) throw new NoRecipient("session_unknown", context);
  if (own) {
    // Only its owner takes its messages, with the right to start runs in this project (the take route).
    const { sharedMember } = await import("./shared-agent.ts");
    if (!(await sharedMember(tenant, workspace, own.owner))?.editor) throw new NoRecipient("session_owner_gone", context);
    return { owner: own.owner };
  }
  const seen = await pool().query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM run_records WHERE tenant=$1 AND workspace=$2 AND (summary -> 'context' ->> 'key') = $3)
        OR EXISTS (SELECT 1 FROM session_messages WHERE tenant=$1 AND workspace=$2 AND from_context=$4)
        OR EXISTS (SELECT 1 FROM session_messages WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND claimed_run IS NOT NULL)
        OR EXISTS (SELECT 1 FROM platform_marks WHERE tenant=$1 AND kind='session-read' AND key=$5 AND updated_at > now() - make_interval(days => $6))`,
    [tenant, workspace, key, context, readKey(workspace, context), KEEP_DAYS],
  );
  // A project whose runs are still files has them in no row above.
  if (seen.rows.length || (records(tenant, workspace) === null && listRunSummaries(tenant, workspace).some((r) => r.context?.key === key))) return { owner: null };
  throw new NoRecipient("session_unknown", context);
}

const readKey = (workspace: string, context: string) => `${workspace}/${contextKey(context)}`;

/** A caller who may start runs here read the inbox of an id nobody registered. A poll writes at most once a day. */
export async function noteInboxRead(tenant: string, workspace: string, context: string): Promise<void> {
  await pool().query(
    `INSERT INTO platform_marks (tenant, kind, key, data) VALUES ($1, 'session-read', $2, '{}')
     ON CONFLICT (tenant, kind, key) DO UPDATE SET updated_at = now() WHERE platform_marks.updated_at < now() - interval '1 day'`,
    [tenant, readKey(workspace, context)],
  );
}

/** The hourly upkeep's: an inbox nobody read for as long as a message is kept is forgotten. */
export async function pruneInboxReads(): Promise<void> {
  await db()?.query(`DELETE FROM platform_marks WHERE kind='session-read' AND updated_at < now() - make_interval(days => $1)`, [KEEP_DAYS]);
}

/** The project's registered sessions a message can reach, the most recently opened first: not one whose owner has left or
 *  may no longer start runs here (recipientOf refuses it). */
export async function listRegistered(tenant: string, workspace: string, limit = 50): Promise<{ context: string; owner: string; lastSeenAt: string }[]> {
  const most = Math.max(1, Math.min(200, Math.floor(limit)));
  const owners = (await pool().query<{ owner: string }>(`SELECT DISTINCT owner FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND NOT archived`, [tenant, workspace])).rows.map((x) => x.owner);
  if (!owners.length) return [];
  const { sharedMember } = await import("./shared-agent.ts");
  const here: string[] = [];
  for (const owner of owners) if ((await sharedMember(tenant, workspace, owner))?.editor) here.push(owner);
  const r = await pool().query<{ context_id: string; owner: string; last_seen_at: Date }>(
    `SELECT context_id, owner, last_seen_at FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND NOT archived AND owner = ANY($4::text[]) ORDER BY last_seen_at DESC, context_id LIMIT $3`,
    [tenant, workspace, most, here],
  );
  return r.rows.map((x) => ({ context: x.context_id, owner: x.owner, lastSeenAt: new Date(x.last_seen_at).toISOString() }));
}

type Direction = "in" | "out";

/** `in`: `holder` takes `other`'s messages unasked. `out`: `holder` may write to `other` unasked. Only holder's owner may
 *  grant. Under the project's lock (shared) with the owner read in the same transaction, so a rename or delete, which
 *  holds it alone, never leaves a grant behind under a name a new project may take (FOL-466, Codex). */
export async function grantTrust(m: { tenant: string; workspace: string; direction: Direction; holder: string; other: string; by: string }): Promise<{ id: string }> {
  const [receiver, sender] = m.direction === "in" ? [m.holder, m.other] : [m.other, m.holder];
  const c = await pool().connect();
  try {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(m.tenant, m.workspace)]);
      const owner = (await c.query<{ owner: string }>(`SELECT owner FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND NOT archived`, [m.tenant, m.workspace, contextKey(m.holder)])).rows[0]?.owner;
      if (owner !== m.by) throw new NotOwner(`only the owner of ${m.holder} may grant for it`);
      const open = await c.query<{ id: string }>(
        `SELECT id FROM session_trust WHERE tenant=$1 AND workspace=$2 AND direction=$3 AND receiver_key=$4 AND sender_key=$5 AND revoked_at IS NULL`,
        [m.tenant, m.workspace, m.direction, contextKey(receiver), contextKey(sender)],
      );
      if (open.rows[0]) {
        await c.query("COMMIT");
        return { id: open.rows[0].id };
      }
      const id = `st-${crypto.randomBytes(9).toString("base64url")}`;
      await c.query(
        `INSERT INTO session_trust (id, tenant, workspace, direction, receiver_key, receiver_id, sender_key, sender_id, granted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, m.tenant, m.workspace, m.direction, contextKey(receiver), receiver, contextKey(sender), sender, m.by],
      );
      await c.query("COMMIT");
      return { id };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    c.release();
  }
}

export async function revokeTrust(m: { tenant: string; workspace: string; direction: Direction; holder: string; other: string; by: string }): Promise<number> {
  if (!(await mayUseSession(m.tenant, m.workspace, m.holder, m.by))) throw new NotOwner(`only the owner of ${m.holder} may revoke for it`);
  const [receiver, sender] = m.direction === "in" ? [m.holder, m.other] : [m.other, m.holder];
  const r = await pool().query(
    `UPDATE session_trust SET revoked_at = now() WHERE tenant=$1 AND workspace=$2 AND direction=$3 AND receiver_key=$4 AND sender_key=$5 AND revoked_at IS NULL`,
    [m.tenant, m.workspace, m.direction, contextKey(receiver), contextKey(sender)],
  );
  return r.rowCount ?? 0;
}

export async function granted(tenant: string, workspace: string, direction: Direction, receiver: string, sender: string): Promise<boolean> {
  const r = await pool().query(
    `SELECT 1 FROM session_trust WHERE tenant=$1 AND workspace=$2 AND direction=$3 AND receiver_key=$4 AND sender_key=$5 AND revoked_at IS NULL LIMIT 1`,
    [tenant, workspace, direction, contextKey(receiver), contextKey(sender)],
  );
  return r.rows.length > 0;
}

/** Why a message must wait for its person ("" when it may be shown unasked). Checked at delivery, not at send. */
export async function waitReason(m: { tenant: string; workspace: string; receiver: string; sender: string; outside: boolean; receiverEnforces: boolean }): Promise<string> {
  if (!m.receiverEnforces) return "the receiving client does not check trust";
  if (m.outside) return "the sender had read outside content when it wrote this";
  if (!(await granted(m.tenant, m.workspace, "out", m.receiver, m.sender))) return "the sender may not write to this session unasked";
  if (!(await granted(m.tenant, m.workspace, "in", m.receiver, m.sender))) return "this session takes no unasked messages from the sender";
  return "";
}

/** One grant a session holds, as its owner sees it. */
export interface TrustGrant {
  /** `in`: this session takes `with`'s messages unasked. `out`: this session may write to `with` unasked. */
  direction: Direction;
  with: string;
  grantedAt: string;
}

/** The grants `holder` holds now (revoked ones are not listed), newest first. */
export async function listTrust(tenant: string, workspace: string, holder: string): Promise<TrustGrant[]> {
  const key = contextKey(holder);
  const r = await pool().query<{ direction: Direction; receiver_id: string; sender_id: string; granted_at: Date }>(
    `SELECT direction, receiver_id, sender_id, granted_at FROM session_trust
      WHERE tenant=$1 AND workspace=$2 AND revoked_at IS NULL AND ((direction='in' AND receiver_key=$3) OR (direction='out' AND sender_key=$3))
      ORDER BY granted_at DESC LIMIT 200`,
    [tenant, workspace, key],
  );
  return r.rows.map((x) => ({ direction: x.direction, with: x.direction === "in" ? x.sender_id : x.receiver_id, grantedAt: new Date(x.granted_at).toISOString() }));
}
