// The registry of koder sessions and what their owners allowed (messaging plan, designs 1, 3, 4).
//
//   registerSession — a session is made: its owner is the person signed in, fixed for good. Registering the same id again
//                     by the same person only renews it; by another person is refused (never reassigned).
//   sessionOwner    — the owner, or null for an id with no row (a legacy id: no owner, never given one here).
//   mayUseSession   — may this person speak as, run under, or read the inbox of this session? Only its owner. A legacy id
//                     is not usable by a new client.
//   grantTrust / revokeTrust / trusted — the grants, by the owner of the session that holds them.
//   mayDeliverUnasked — design 4's rule: inbound grant, outbound grant, the message not `outside`, a receiver that enforces.
//
// Postgres only (as session_messages).

import crypto from "node:crypto";
import { contextKey } from "../../foldrun-core/src/conversation.ts";
import { db } from "./db.ts";
import { SessionMessagesUnavailable } from "./session-messages.ts";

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
     ON CONFLICT (tenant, workspace, context_key) DO UPDATE SET last_seen_at = now() WHERE code_sessions.owner = EXCLUDED.owner
     RETURNING owner, (xmax = 0) AS inserted`,
    [m.tenant, m.workspace, contextKey(m.context), m.context, m.owner, m.client ?? null],
  );
  if (!r.rows[0]) throw new NotOwner(`session ${m.context} belongs to someone else`);
  return { created: r.rows[0].inserted };
}

export async function sessionOwner(tenant: string, workspace: string, context: string): Promise<string | null> {
  const r = await pool().query<{ owner: string }>(`SELECT owner FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [tenant, workspace, contextKey(context)]);
  return r.rows[0]?.owner ?? null;
}

/** Only the owner may use a session id as a sender, run context, inbox or thread. An id nobody registered is refused. */
export async function mayUseSession(tenant: string, workspace: string, context: string, person: string): Promise<boolean> {
  return (await sessionOwner(tenant, workspace, context)) === person;
}

type Direction = "in" | "out";

/** `in`: `holder` takes `other`'s messages unasked. `out`: `holder` may write to `other` unasked. Only holder's owner may grant. */
export async function grantTrust(m: { tenant: string; workspace: string; direction: Direction; holder: string; other: string; by: string }): Promise<{ id: string }> {
  if (!(await mayUseSession(m.tenant, m.workspace, m.holder, m.by))) throw new NotOwner(`only the owner of ${m.holder} may grant for it`);
  const [receiver, sender] = m.direction === "in" ? [m.holder, m.other] : [m.other, m.holder];
  const open = await pool().query<{ id: string }>(
    `SELECT id FROM session_trust WHERE tenant=$1 AND workspace=$2 AND direction=$3 AND receiver_key=$4 AND sender_key=$5 AND revoked_at IS NULL`,
    [m.tenant, m.workspace, m.direction, contextKey(receiver), contextKey(sender)],
  );
  if (open.rows[0]) return { id: open.rows[0].id };
  const id = `st-${crypto.randomBytes(9).toString("base64url")}`;
  await pool().query(
    `INSERT INTO session_trust (id, tenant, workspace, direction, receiver_key, receiver_id, sender_key, sender_id, granted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, m.tenant, m.workspace, m.direction, contextKey(receiver), receiver, contextKey(sender), sender, m.by],
  );
  return { id };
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

async function granted(tenant: string, workspace: string, direction: Direction, receiver: string, sender: string): Promise<boolean> {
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
