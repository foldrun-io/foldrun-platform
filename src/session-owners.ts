// Who owns a session, and what its owner allowed (FOL-461; foldrun-infra
// docs/session-messaging-plan.md, design 1, 3, 4 and 8).
//
//   register — a client makes a NEW conversation id its owner's: the first
//              registration wins and the owner never changes. An id that
//              already has runs or messages is legacy and is never owned
//              (its history cannot prove whose it is).
//   seen     — the owner's client says it is alive (heartbeat): client id,
//              place, last seen. Only the owner.
//   ownerOf  — the row, or null for a legacy / unknown id.
//   trust    — the owner of `context` allows `other`: `in` (take its
//              messages without asking) or `out` (write to it without
//              asking). Taken back the same way. Read at delivery.
//
// Every route that acts as a session, or reads or takes for one, asks
// ownerOf first (foldrun-web server/session-owner.ts). Postgres only: with
// no database nothing is registered, every id is legacy, and the routes
// behave as before this file.

import type { PoolClient } from "pg";
import crypto from "node:crypto";
import fs from "node:fs";
import { readRun, workspaceDir } from "../../foldrun-core/src/store.ts";
import { db } from "./db.ts";
import { contextKey } from "../../foldrun-core/src/conversation.ts";
import { sql } from "drizzle-orm";
import type { Db } from "./db.ts";

export type Direction = "in" | "out";
export const PLACES = ["local", "cloud"] as const;
export type Place = (typeof PLACES)[number];

/** A heartbeat within this long makes a session "live". */
export const LIVE_MS = 30_000;

export interface SessionOwnerRow {
  context: string;
  owner: string;
  ownerName: string;
  /** This registration's own id (see schema.ts): what a check made earlier carries to say "this one, not a later one of the same name". */
  reg: string;
  client: string | null;
  place: Place | null;
  enforces: boolean;
  createdAt: string;
  seenAt: string;
}

export interface TrustRow {
  context: string;
  other: string;
  direction: Direction;
  grantedBy: string;
  grantedAt: string;
}

export class SessionOwnersUnavailable extends Error {
  constructor() {
    super("sessions need the platform's database — this install has none");
  }
}

/** Refused: someone else's session, or a legacy one, or no such thing. */
export class SessionRefused extends Error {
  // A plain field: Node runs this file with types stripped, which has no parameter properties.
  status: number;
  /** Which refusal, for a client to act on without reading the sentence: "another-owner" or "legacy". */
  reason: string | undefined;
  constructor(message: string, status = 403, reason?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

type Row = {
  context_id: string;
  owner: string;
  owner_name: string;
  reg: string;
  client: string | null;
  place: string | null;
  enforces: boolean;
  created_at: Date;
  seen_at: Date;
};

const rowOf = (r: Row): SessionOwnerRow => ({
  context: r.context_id,
  owner: r.owner,
  ownerName: r.owner_name,
  reg: r.reg,
  client: r.client,
  place: (PLACES as readonly string[]).includes(r.place ?? "") ? (r.place as Place) : null,
  enforces: r.enforces === true,
  createdAt: new Date(r.created_at).toISOString(),
  seenAt: new Date(r.seen_at).toISOString(),
});

async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pool = db();
  if (!pool) throw new SessionOwnersUnavailable();
  const c = await pool.connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

/** Is there a database to keep owners in? Without one every id is legacy. */
export function ownersKept(): boolean {
  return !!db();
}

/** A client id: what a heartbeat names. */
export const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** The session's row, or null: a legacy id, an unknown one, or no database. */
export async function ownerOf(tenant: string, workspace: string, context: string): Promise<SessionOwnerRow | null> {
  if (!db()) return null;
  return withClient(async (c) => {
    const r = await c.query<Row>(`SELECT * FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [tenant, workspace, contextKey(context)]);
    return r.rows[0] ? rowOf(r.rows[0]) : null;
  });
}

/** The rows of several sessions at once, by id. */
export async function ownersOf(tenant: string, workspace: string, contexts: readonly string[]): Promise<Map<string, SessionOwnerRow>> {
  const out = new Map<string, SessionOwnerRow>();
  if (!db() || !contexts.length) return out;
  const keys = [...new Set(contexts)].map((c) => contextKey(c));
  await withClient(async (c) => {
    const r = await c.query<Row>(`SELECT * FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key = ANY($3::text[])`, [tenant, workspace, keys]);
    for (const row of r.rows) out.set(row.context_id, rowOf(row));
  });
  return out;
}

/**
 * Make `context` the caller's, or say it alive when it already is.
 * `created: true` for a new registration. Refused when it is someone
 * else's, or when the id has history from before (legacy: never owned).
 */
export async function registerSession(m: {
  tenant: string;
  workspace: string;
  context: string;
  owner: string;
  ownerName: string;
  client: string;
  place: Place;
  enforces: boolean;
  /** History the database does not hold: runs a project keeps in files. Asked only for a new registration. */
  historyElsewhere?: () => boolean | Promise<boolean>;
  stillThere?: StillThere;
}): Promise<{ session: SessionOwnerRow; created: boolean }> {
  const key = contextKey(m.context);
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await holdProject(c, m.tenant, m.workspace, m.stillThere);
      // One registration or first use of an id at a time (markSessionUsed takes the same lock), so
      // "no history, no row" holds until the insert.
      await lockId(c, m.tenant, m.workspace, key);
      const had = (await c.query<Row>(`SELECT * FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [m.tenant, m.workspace, key])).rows[0];
      if (had) {
        if (had.owner !== m.owner) throw new SessionRefused(`session ${m.context} is another person's — start a new session`, 403, "another-owner");
        // The client saying it alive says what it keeps now: a session reopened in a client that
        // does not ask first is believed no more than that client (Codex review).
        const r = await c.query<Row>(
          `UPDATE code_sessions SET client=$4, place=$5, enforces=$6, seen_at=now() WHERE tenant=$1 AND workspace=$2 AND context_key=$3 RETURNING *`,
          [m.tenant, m.workspace, key, m.client, m.place, m.enforces],
        );
        await c.query("COMMIT");
        return { session: rowOf(r.rows[0]!), created: false };
      }
      if ((await historyIn(c, m.tenant, m.workspace, m.context)) || (await m.historyElsewhere?.())) {
        throw new SessionRefused(`session ${m.context} was used before sessions had owners, so it cannot be made anyone's — start a new session (its history stays readable)`, 409, "legacy");
      }
      const r = await c.query<Row>(
        `INSERT INTO code_sessions (tenant, workspace, context_key, context_id, owner, owner_name, client, place, enforces, reg)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [m.tenant, m.workspace, key, m.context, m.owner, m.ownerName, m.client, m.place, m.enforces, `reg-${crypto.randomBytes(12).toString("base64url")}`],
      );
      await c.query("COMMIT");
      return { session: rowOf(r.rows[0]!), created: true };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

const HISTORY_SQL = `SELECT 1 FROM session_legacy WHERE tenant=$1 AND workspace=$2 AND context_key=$3
   UNION ALL SELECT 1 FROM run_records WHERE tenant=$1 AND workspace=$2 AND (summary -> 'context' ->> 'key') = $3
     AND (summary -> 'context' ->> 'unadmitted') IS NULL
   UNION ALL SELECT 1 FROM session_messages WHERE tenant=$1 AND workspace=$2 AND (context_key=$3 OR from_context=$4)
   LIMIT 1`;

/** The project's lock: a rename or delete holds it alone, a write about one of its sessions shared (session-messages.ts). */
export const projectLock = (tenant: string, workspace: string) => `session_messages_project:${tenant}:${workspace}`;

/** Is the project still there? Asked under the project's shared lock: a delete or rename waits for the write, or the write sees it gone. */
export type StillThere = () => boolean | Promise<boolean>;

/**
 * Hold the project's lock, shared, for the rest of this transaction, and refuse when the project went meanwhile:
 * nothing is written for a project a rename or delete has just moved or removed, so a new project of the name
 * inherits no owner, grant or legacy mark (Codex review).
 */
async function holdProject(c: PoolClient, tenant: string, workspace: string, stillThere?: StillThere): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLock(tenant, workspace)]);
  if (stillThere && !(await stillThere())) throw Object.assign(new Error(`project ${workspace} not found`), { status: 404 });
}

export async function lockId(c: PoolClient, tenant: string, workspace: string, key: string): Promise<void> {
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [turnLock(tenant, workspace, key)]);
}

/**
 * About to use `context` — start a turn under it, or send a message to or
 * from it. Answers its owner's row when someone registered it; otherwise
 * marks the id legacy, for good, and answers null. Under the registration
 * lock, so a registration either came first (and its owner is checked) or
 * finds the mark and is refused: never both (Codex review). Null without a
 * database, as before owners.
 */
export async function markSessionUsed(tenant: string, workspace: string, context: string, stillThere?: StillThere): Promise<SessionOwnerRow | null> {
  if (!db()) return null;
  const key = contextKey(context);
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await holdProject(c, tenant, workspace, stillThere);
      await lockId(c, tenant, workspace, key);
      const had = (await c.query<Row>(`SELECT * FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`, [tenant, workspace, key])).rows[0];
      if (!had) {
        await c.query(`INSERT INTO session_legacy (tenant, workspace, context_key, context_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [tenant, workspace, key, context]);
      }
      await c.query("COMMIT");
      return had ? rowOf(had) : null;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** The project was deleted while a turn's start waited: nothing was started, nothing marked (FOL-461, Codex). */
export class ProjectGone extends Error {
  readonly status = 404;
}

/** Recovery ended a turn whose start had not yet been admitted (FOL-461, Codex round 31 #2): its record says so. */
export class TurnEnded extends Error {
  readonly status = 409;
}

/** The lock a turn's admission and recovery's ending of an unadmitted turn both take: one of them wins. */
export const turnLock = (tenant: string, workspace: string, key: string) => `code_sessions:${tenant}:${workspace}:${key}`;

async function epochIn(t: Db, tenant: string, workspace: string): Promise<number> {
  const row = (await t.execute(sql`SELECT epoch FROM project_epochs WHERE tenant=${tenant} AND workspace=${workspace}`)).rows[0] as { epoch?: string | number } | undefined;
  return Number(row?.epoch ?? 0);
}

/** A project name's epoch now (schema projectEpochs): read by a start before its checks. No database: 0. */
export async function projectEpoch(tenant: string, workspace: string): Promise<number> {
  if (!db()) return 0;
  // Read under the project's lock, shared, with the folder (Codex round 32 #3): a delete or rename holds it alone from
  // the epoch's bump to the folder's removal or move, so this sees either the project before it (old epoch, folder
  // there) or after it (new epoch, folder gone: refused) — never the new epoch with the old project's files.
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLock(tenant, workspace)]);
      if (!fs.existsSync(workspaceDir(tenant, workspace))) throw new ProjectGone(`project ${workspace} not found`);
      const epoch = Number((await c.query<{ epoch: string }>(`SELECT epoch FROM project_epochs WHERE tenant=$1 AND workspace=$2`, [tenant, workspace])).rows[0]?.epoch ?? 0);
      await c.query("COMMIT");
      return epoch;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** The session a start was allowed under is not the one there now: nothing was started (FOL-461). */
export class SessionChanged extends Error {
  readonly status = 409;
}

/**
 * A turn of `context` becomes visible to workers: in the same transaction (`t`, the queue's first job), under the
 * project's shared lock and the id's registration lock, the session is still the one the start was allowed under
 * (`reg`; null: nobody had registered it). An id nobody registered is marked legacy here, and only here: a start
 * refused before this point (no such agent, a test with messages, a replay) marks nothing (Codex, FOL-461). This
 * statement's connection needs no other one while it holds the locks. No database: nothing is registered.
 */
export async function admitTurnIn(t: Db, tenant: string, workspace: string, context: string, reg: string | null, epoch: number, runId?: string): Promise<void> {
  if (!db()) return;
  const key = contextKey(context);
  await t.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${projectLock(tenant, workspace)}, 0))`);
  // Under the project's lock a delete holds exclusively while it closes the project: a delete that won is seen here
  // — its folder gone, or its name's epoch moved on even when a project was made again under the name (Codex round
  // 31 #3) — and nothing, no legacy mark, no queue row, is written (Codex #4).
  if (!fs.existsSync(workspaceDir(tenant, workspace)) || (await epochIn(t, tenant, workspace)) !== epoch) {
    throw new ProjectGone(`project ${workspace} was deleted while this start waited — nothing was started`);
  }
  await t.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${turnLock(tenant, workspace, key)}, 0))`);
  // Recovery may have ended this turn while its start waited (it found the record with no queue row, under this same
  // lock): then it is not admitted, and the record recovery wrote stays the answer (Codex round 31 #2).
  if (runId && readRun(tenant, workspace, runId)?.status !== "queued") {
    throw new TurnEnded(`this turn was ended while its start waited — nothing was started; start it again`);
  }
  const had = (await t.execute(sql`SELECT reg FROM code_sessions WHERE tenant=${tenant} AND workspace=${workspace} AND context_key=${key}`)).rows[0] as { reg?: string } | undefined;
  if (reg === null) {
    if (had) throw new SessionChanged(`session ${context} was registered while this start waited — nothing was started; start it again`);
    await t.execute(sql`INSERT INTO session_legacy (tenant, workspace, context_key, context_id) VALUES (${tenant}, ${workspace}, ${key}, ${context}) ON CONFLICT DO NOTHING`);
  } else if (!had || had.reg !== reg) {
    throw new SessionChanged(`session ${context} is not the registration this start was allowed under (it was ended or made again meanwhile) — nothing was started`);
  }
}

async function historyIn(c: PoolClient, tenant: string, workspace: string, context: string): Promise<boolean> {
  return Boolean((await c.query(HISTORY_SQL, [tenant, workspace, contextKey(context), context])).rowCount);
}

/**
 * Was this id used before it had an owner — a run under it, or a message to or from it? Such an id is
 * legacy: never owned. False without a database.
 */
export async function hasHistory(tenant: string, workspace: string, context: string): Promise<boolean> {
  if (!db()) return false;
  return withClient((c) => historyIn(c, tenant, workspace, context));
}

/** Every registered session of the project, the most recently seen first. */
export async function listRegisteredSessions(tenant: string, workspace: string, limit = 200): Promise<SessionOwnerRow[]> {
  if (!db()) return [];
  return withClient(async (c) => {
    const r = await c.query<Row>(`SELECT * FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND owner NOT LIKE 'gone:%' ORDER BY seen_at DESC LIMIT $3`, [tenant, workspace, Math.max(1, Math.min(limit, 500))]);
    return r.rows.map(rowOf);
  });
}

/** Is `s` live: a heartbeat within LIVE_MS. */
export function heartbeatLive(s: Pick<SessionOwnerRow, "seenAt">, now = Date.now()): boolean {
  return now - Date.parse(s.seenAt) < LIVE_MS;
}

/** Give or take back `direction` between `context` (the caller's) and `other`. */
/** The sessions a grant was checked against, as read before the lock: owner and when each was registered. */
export interface TrustExpect {
  /** The registration (`reg`) of the caller's session the person's check was made on. */
  session: { reg: string };
  /** When granting: the registration of the session it names, as the person confirmed it. */
  other?: { reg: string } | null;
}

export async function setTrust(m: { tenant: string; workspace: string; context: string; other: string; direction: Direction; by: string; on: boolean; stillThere?: StillThere; expect?: TrustExpect }): Promise<void> {
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await holdProject(c, m.tenant, m.workspace, m.stillThere);
      // Checked again under the lock (Codex): the project deleted and made again under its name, or a session
      // registered anew meanwhile, is not the one its owner was checked against — nothing is written.
      if (m.expect) {
        const same = async (context: string, want: { reg: string }) => {
          const key = contextKey(context);
          await lockId(c, m.tenant, m.workspace, key);
          const r = await c.query<{ ok: boolean }>(
            `SELECT reg=$4 AS ok FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND context_key=$3`,
            [m.tenant, m.workspace, key, want.reg],
          );
          return r.rows[0]?.ok === true;
        };
        const checks: Array<[string, { reg: string }]> = [[m.context, m.expect.session]];
        if (m.on && m.expect.other) checks.push([m.other, m.expect.other]);
        // The id locks in one order, so two grants towards each other cannot wait on each other.
        checks.sort((a, b) => (contextKey(a[0]) < contextKey(b[0]) ? -1 : 1));
        for (const [context, want] of checks) {
          if (!(await same(context, want))) throw Object.assign(new Error(`session ${context} changed meanwhile — nothing was changed; ask again`), { status: 409 });
        }
      }
      await writeTrust(c, m);
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

async function writeTrust(c: PoolClient, m: { tenant: string; workspace: string; context: string; other: string; direction: Direction; by: string; on: boolean }): Promise<void> {
  if (m.on) {
    await c.query(
      `INSERT INTO session_trust (tenant, workspace, context_key, other_key, other_id, direction, granted_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (tenant, workspace, context_key, other_key, direction) DO UPDATE SET granted_by=EXCLUDED.granted_by, granted_at=now(), revoked_at=NULL, other_id=EXCLUDED.other_id`,
      [m.tenant, m.workspace, contextKey(m.context), contextKey(m.other), m.other, m.direction, m.by],
    );
  } else {
    await c.query(
      `UPDATE session_trust SET revoked_at=now() WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND other_key=$4 AND direction=$5 AND revoked_at IS NULL`,
      [m.tenant, m.workspace, contextKey(m.context), contextKey(m.other), m.direction],
    );
  }
}

/** What `context`'s owner allows now, both directions. */
export async function listTrust(tenant: string, workspace: string, context: string, reg?: string): Promise<TrustRow[]> {
  if (!db()) return [];
  return withClient(async (c) => {
    // With `reg`: only while the session is still that registration, in the same statement (FOL-461, Codex).
    const r = await c.query<{ other_id: string; direction: Direction; granted_by: string; granted_at: Date }>(
      `SELECT other_id, direction, granted_by, granted_at FROM session_trust st WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND revoked_at IS NULL
         AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM code_sessions g WHERE g.tenant=st.tenant AND g.workspace=st.workspace AND g.context_key=st.context_key AND g.reg=$4::text)) ORDER BY granted_at`,
      [tenant, workspace, contextKey(context), reg ?? null],
    );
    return r.rows.map((x) => ({ context, other: x.other_id, direction: x.direction, grantedBy: x.granted_by, grantedAt: new Date(x.granted_at).toISOString() }));
  });
}

/**
 * Whether `context`'s client keeps the rules, and its grants, read in one statement: a client reading them to let a
 * message in sees the two as they held together, never `enforces` from before a change and grants from after it
 * (Codex). Null when it is not registered.
 */
export async function trustAndEnforces(tenant: string, workspace: string, context: string, reg?: string): Promise<{ enforces: boolean; trust: TrustRow[] } | null> {
  if (!db()) return null;
  return withClient(async (c) => {
    const r = await c.query<{ enforces: boolean; other_id: string | null; direction: Direction | null; granted_by: string | null; granted_at: Date | null }>(
      `SELECT cs.enforces, st.other_id, st.direction, st.granted_by, st.granted_at
         FROM code_sessions cs
         LEFT JOIN session_trust st ON st.tenant=cs.tenant AND st.workspace=cs.workspace AND st.context_key=cs.context_key AND st.revoked_at IS NULL
        WHERE cs.tenant=$1 AND cs.workspace=$2 AND cs.context_key=$3 AND ($4::text IS NULL OR cs.reg=$4::text)
        ORDER BY st.granted_at`,
      [tenant, workspace, contextKey(context), reg ?? null],
    );
    if (!r.rows.length) return null;
    const trust = r.rows.flatMap((x) => (x.other_id && x.direction && x.granted_by && x.granted_at ? [{ context, other: x.other_id, direction: x.direction, grantedBy: x.granted_by, grantedAt: new Date(x.granted_at).toISOString() }] : []));
    return { enforces: r.rows[0]!.enforces === true, trust };
  });
}

/** Does `context`'s owner allow `direction` towards `other`, now? */
export async function trusts(tenant: string, workspace: string, context: string, other: string, direction: Direction): Promise<boolean> {
  if (!db()) return false;
  return withClient(async (c) => {
    const r = await c.query(`SELECT 1 FROM session_trust WHERE tenant=$1 AND workspace=$2 AND context_key=$3 AND other_key=$4 AND direction=$5 AND revoked_at IS NULL`, [
      tenant,
      workspace,
      contextKey(context),
      contextKey(other),
      direction,
    ]);
    return (r.rowCount ?? 0) > 0;
  });
}

// Whether a message comes in without asking is one SQL condition, AUTO_ADMIT_SQL in session-messages.ts, read
// by the waiting list and enforced by the claim in their own statements (Codex): no separate lookup here.

/** A project renamed or deleted: its sessions and grants go with it (called under the project's lock with its messages). */
export async function renameWorkspaceSessions(c: PoolClient, tenant: string, from: string, to: string): Promise<void> {
  await c.query(`UPDATE code_sessions SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
  await c.query(`UPDATE session_trust SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
  await c.query(`UPDATE session_legacy SET workspace=$3 WHERE tenant=$1 AND workspace=$2`, [tenant, from, to]);
  // Both names start a new lifetime (Codex round 32 #3): a start read for the old name is refused if a project is
  // later made under it, and one read for the target before the move is not taken as this project's.
  await c.query(
    `INSERT INTO project_epochs (tenant, workspace, epoch) VALUES ($1, $2, 1), ($1, $3, 1)
       ON CONFLICT (tenant, workspace) DO UPDATE SET epoch = project_epochs.epoch + 1`,
    [tenant, from, to],
  );
}
/** A project's owners, grants and legacy marks, in ONE statement: all go or none, on any connection (FOL-461). */
export const DROP_WORKSPACE_SESSIONS_SQL = `WITH t AS (DELETE FROM session_trust WHERE tenant=$1 AND workspace=$2),
    l AS (DELETE FROM session_legacy WHERE tenant=$1 AND workspace=$2),
    p AS (UPDATE project_epochs SET closing = false WHERE tenant=$1 AND workspace=$2)
  DELETE FROM code_sessions WHERE tenant=$1 AND workspace=$2`;
/**
 * A project's delete has passed every check that can refuse it (FOL-461, Codex round 30 #1): from here its sessions
 * are nobody's — the owner becomes one no caller ever is (`gone:…`, so every owner check refuses everyone, the old
 * owner too, and a run's text stays hidden from all) and the registration id changes (every guard that compares it
 * refuses); their grants go. Committed before the records and the folder go, so a removal that fails half-way, or a
 * process that dies there, leaves what survives closed to everyone — never open as a session nobody registered —
 * and a project made again under the name inherits no one's session. The rows go once the removal worked.
 */
export const CLOSE_WORKSPACE_SESSIONS_SQL = `WITH t AS (DELETE FROM session_trust WHERE tenant=$1 AND workspace=$2),
    e AS (INSERT INTO project_epochs (tenant, workspace, epoch, closing) VALUES ($1, $2, 1, true)
          ON CONFLICT (tenant, workspace) DO UPDATE SET epoch = project_epochs.epoch + 1, closing = true)
  UPDATE code_sessions SET owner = 'gone:' || owner, reg = 'gone-' || reg WHERE tenant=$1 AND workspace=$2 AND owner NOT LIKE 'gone:%'`;
/** Is this row a session of a project whose delete began (CLOSE_WORKSPACE_SESSIONS_SQL)? Nobody owns it. */
export const sessionClosed = (row: { owner: string }) => row.owner.startsWith("gone:");

/** What a run's context carries of the registration its turn was started under (Codex round 32 #2): a tag, so a run
 *  that is read by others never shows the id the registration's guards compare. */
export const regTag = (reg: string) => crypto.createHash("sha256").update(`foldrun-session-reg:${reg}`).digest("hex").slice(0, 24);

/**
 * Is a turn's session still the registration the turn was started under? A run that names one (`context.reg`) is
 * private to that registration's owner: when the row is gone (a delete or rename finished between reading the run
 * and its owner), closed, or a later registration of the id, it is open to no one (Codex round 32 #2). A run that
 * names none (before this, or an unregistered id's) answers true, and the owner row alone decides as before.
 */
export function sameRegistration(ctx: { reg?: string } | undefined, row: Pick<SessionOwnerRow, "owner" | "reg"> | null | undefined): boolean {
  if (!ctx?.reg) return true;
  return !!row && !sessionClosed(row) && regTag(row.reg) === ctx.reg;
}
export async function deleteWorkspaceSessions(c: { query(text: string, values?: unknown[]): Promise<unknown> }, tenant: string, workspace: string): Promise<void> {
  await c.query(DROP_WORKSPACE_SESSIONS_SQL, [tenant, workspace]);
}
export async function deleteTenantSessions(c: PoolClient, tenant: string): Promise<void> {
  await c.query(`DELETE FROM code_sessions WHERE tenant=$1`, [tenant]);
  await c.query(`DELETE FROM session_trust WHERE tenant=$1`, [tenant]);
  await c.query(`DELETE FROM session_legacy WHERE tenant=$1`, [tenant]);
}
