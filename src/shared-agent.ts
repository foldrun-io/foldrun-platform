// A project's one shared coding agent (FOL-550, session-messaging-plan.md,
// "Shared work", row S2).
//
// One conversation owned by the PROJECT, not by a person: any current editor
// takes a turn, one at a time; every member reads the same published history.
// Each turn is a fresh cloud run of the project's coding agent, started from
// the shared code (a snapshot) and given no secret at all (core runner.ts,
// `sharedTurn`). When the turn's run ends, the tree it left becomes the next
// revision of the shared code, once, and only if the turn finished, its
// starter is still an editor, and it changed something.
//
// The state is two tables (schema.ts `shared_agents`, `shared_turns`):
//
//   - one row per project: the revision, its snapshot, and the turn holding
//     the agent now (`busy_run`). Taken by a write under the row's lock when
//     no turn holds it, so two people sending at once start one run; the
//     other is told who is running a turn. Cleared only by the write that
//     finishes that very run (WHERE busy_run = <its id>), so however many
//     readers or workers see the run end, its end is counted once;
//   - the history: each turn and each revision published from a person's
//     own copy, the same for every member.
//
// Finishing is done by whoever looks next (a read of the agent, a new turn):
// no worker hook, so a worker restart cannot lose or repeat it. The worker's
// only part is to save the tree a turn left as a snapshot (run-k8s.ts, via
// recordSharedAfter) before the run is marked ended.
//
// It needs the database: without one every call throws SharedAgentUnavailable.

import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { db } from "./db.ts";
import { projectLockName } from "./session-messages.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";

/** The longest prompt one turn takes. */
export const SHARED_PROMPT_MAX = 20_000;
/** The longest answer kept in the history; the rest is in the run. */
export const SHARED_ANSWER_MAX = 60_000;
/** How many turns a read returns, newest last. */
export const SHARED_HISTORY_MAX = 100;
/** A turn whose run was never made is let go after this long. */
export const SHARED_ORPHAN_MS = 10 * 60_000;

export class SharedAgentUnavailable extends Error {
  constructor() {
    super("the shared agent needs the platform's database — this install has none");
  }
}

/** Another turn holds the agent. */
export class SharedAgentBusy extends Error {
  readonly busy: { turn: string; runId: string; author: string; since: string };
  constructor(busy: { turn: string; runId: string; author: string; since: string }) {
    super("another turn of the shared agent is running");
    this.busy = busy;
  }
}

/** A revision was published from a base that is no longer the current one. */
export class SharedRevisionStale extends Error {
  readonly current: number;
  constructor(current: number) {
    super(`the shared code is at revision ${current} now — get it, make your change on it, and publish again`);
    this.current = current;
  }
}

/** A request id already named a different turn. */
export class SharedRequestReused extends Error {
  readonly turn: string;
  constructor(turn: string) {
    super("this request id already started another turn — give each start its own request id");
    this.turn = turn;
  }
}

export interface SharedTurn {
  id: string;
  kind: "turn" | "publish";
  /** users.id of the editor who started or published it. */
  author: string;
  prompt: string | null;
  status: "running" | "done" | "failed" | "stopped";
  runId: string | null;
  answer: string | null;
  baseRevision: number;
  /** The revision it made, if it made one. */
  revision: number | null;
  note: string | null;
  at: string;
  endedAt: string | null;
}

export interface SharedAgentState {
  revision: number;
  snapshot: string | null;
  busy: { turn: string; runId: string; author: string; since: string } | null;
  turns: SharedTurn[];
}

/** What finishing a turn needs from the caller's side of the platform. */
export interface SharedFinisher {
  /** The run's status, its final answer, and whether it was stopped; null when there is no such run. */
  run(runId: string): { status: string; answer: string | null; stopped: boolean } | null;
  /** Is this person still an editor (or above) of the project? */
  stillEditor(author: string): Promise<boolean>;
  /** Stop a running turn (its starter lost the role). */
  stop(runId: string): Promise<void>;
}

type AgentRow = {
  revision: number;
  snapshot: string | null;
  busy_run: string | null;
  busy_turn: string | null;
  busy_since: Date | null;
};

type TurnRow = {
  id: string;
  kind: "turn" | "publish";
  author: string;
  prompt: string | null;
  status: SharedTurn["status"];
  run_id: string | null;
  answer: string | null;
  base_revision: number;
  revision: number | null;
  after_snapshot: string | null;
  note: string | null;
  created_at: Date;
  ended_at: Date | null;
  request?: string | null;
};

const turnOf = (r: TurnRow): SharedTurn => ({
  id: r.id,
  kind: r.kind,
  author: r.author,
  prompt: r.prompt,
  status: r.status,
  runId: r.run_id,
  answer: r.answer,
  baseRevision: r.base_revision,
  revision: r.revision,
  note: r.note,
  at: new Date(r.created_at).toISOString(),
  endedAt: r.ended_at ? new Date(r.ended_at).toISOString() : null,
});

const busyOf = (r: AgentRow): SharedAgentState["busy"] =>
  r.busy_run && r.busy_turn ? { turn: r.busy_turn, runId: r.busy_run, author: "", since: (r.busy_since ?? new Date()).toISOString() } : null;

async function withClient<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const pool = db();
  if (!pool) throw new SharedAgentUnavailable();
  const c = await pool.connect();
  try {
    return await fn(c);
  } finally {
    c.release();
  }
}

/** A transaction that holds the project's shared lock (a delete or rename of the project holds it alone) and the agent's row. */
async function inProject<T>(tenant: string, workspace: string, fn: (c: PoolClient, row: AgentRow) => Promise<T>): Promise<T> {
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(tenant, workspace)]);
      await c.query(`INSERT INTO shared_agents (tenant, workspace) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [tenant, workspace]);
      const row = (await c.query<AgentRow>(`SELECT revision, snapshot, busy_run, busy_turn, busy_since FROM shared_agents WHERE tenant=$1 AND workspace=$2 FOR UPDATE`, [tenant, workspace])).rows[0]!;
      const out = await fn(c, row);
      await c.query("COMMIT");
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** Null when the prompt may be sent; otherwise why not. */
export function sharedPromptProblem(prompt: unknown): string | null {
  if (typeof prompt !== "string" || !prompt.trim()) return "prompt: what to ask the shared agent, as a non-empty string";
  if (prompt.length > SHARED_PROMPT_MAX) return `prompt: at most ${SHARED_PROMPT_MAX.toLocaleString("en")} characters`;
  return null;
}

/**
 * Take the agent for a new turn: one turn at a time. Answers the turn and the
 * code it starts from; with a request id seen before, that same turn again
 * (`replay`), never a second one. Throws SharedAgentBusy when another turn
 * holds the agent. The run is made by the caller under `runId`; if it cannot
 * be, `releaseSharedTurn` lets the agent go.
 */
export async function reserveSharedTurn(
  tenant: string,
  workspace: string,
  t: { author: string; prompt: string; runId: string; request?: string },
): Promise<{ turn: SharedTurn; snapshot: string | null; revision: number; replay: boolean }> {
  return inProject(tenant, workspace, async (c, row) => {
    if (t.request) {
      const seen = (await c.query<TurnRow>(`SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND request=$3`, [tenant, workspace, t.request])).rows[0];
      if (seen) {
        if (seen.author !== t.author || seen.prompt !== t.prompt) throw new SharedRequestReused(seen.id);
        return { turn: turnOf(seen), snapshot: row.snapshot, revision: seen.base_revision, replay: true };
      }
    }
    if (row.busy_run && row.busy_turn) {
      const holder = (await c.query<{ author: string }>(`SELECT author FROM shared_turns WHERE id=$1`, [row.busy_turn])).rows[0];
      throw new SharedAgentBusy({ ...busyOf(row)!, author: holder?.author ?? "" });
    }
    const id = `st-${crypto.randomUUID()}`;
    const made = (
      await c.query<TurnRow>(
        `INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, run_id, base_revision, request)
         VALUES ($1, $2, $3, 'turn', $4, $5, 'running', $6, $7, $8) RETURNING *`,
        [id, tenant, workspace, t.author, t.prompt, t.runId, row.revision, t.request ?? null],
      )
    ).rows[0]!;
    await c.query(`UPDATE shared_agents SET busy_run=$3, busy_turn=$4, busy_since=now(), updated_at=now() WHERE tenant=$1 AND workspace=$2`, [tenant, workspace, t.runId, id]);
    return { turn: turnOf(made), snapshot: row.snapshot, revision: row.revision, replay: false };
  });
}

/** The turn's run could not be made: the turn failed, and the agent is free again (only if this turn still holds it). */
export async function releaseSharedTurn(tenant: string, workspace: string, turn: string, runId: string, note: string): Promise<void> {
  await inProject(tenant, workspace, async (c) => {
    await c.query(`UPDATE shared_turns SET status='failed', note=$4, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='running'`, [tenant, workspace, turn, note.slice(0, 500)]);
    await c.query(`UPDATE shared_agents SET busy_run=NULL, busy_turn=NULL, busy_since=NULL, updated_at=now() WHERE tenant=$1 AND workspace=$2 AND busy_run=$3`, [tenant, workspace, runId]);
  });
}

/**
 * The worker saved the tree a turn left (or could not, and says why). Written
 * before the run is marked ended, so the turn's finish finds it.
 */
export async function recordSharedAfter(tenant: string, workspace: string, runId: string, after: { snapshot: string } | { note: string }): Promise<void> {
  if (!db()) return;
  await withClient((c) =>
    c.query(
      `UPDATE shared_turns SET after_snapshot=$4, note=COALESCE($5, note) WHERE tenant=$1 AND workspace=$2 AND run_id=$3 AND status='running'`,
      [tenant, workspace, runId, "snapshot" in after ? after.snapshot : null, "note" in after ? after.note.slice(0, 500) : null],
    ),
  );
}

/**
 * Finish the turn that holds the agent, if its run has ended: the history
 * gets its answer and outcome, and the shared code its next revision when
 * the turn completed, changed something, and its starter is still an editor.
 * Exactly once: the finishing write names the run (busy_run = its id), so a
 * second finisher finds nothing to do. A running turn whose starter is no
 * longer an editor is stopped. Safe to call on every read.
 */
export async function finishSharedTurns(tenant: string, workspace: string, f: SharedFinisher, now = Date.now()): Promise<void> {
  const pool = db();
  if (!pool) throw new SharedAgentUnavailable();
  const row = (await pool.query<AgentRow & { author: string | null; after_snapshot: string | null; turn_note: string | null }>(
    `SELECT a.revision, a.snapshot, a.busy_run, a.busy_turn, a.busy_since, t.author, t.after_snapshot, t.note AS turn_note
       FROM shared_agents a LEFT JOIN shared_turns t ON t.id = a.busy_turn
      WHERE a.tenant=$1 AND a.workspace=$2`,
    [tenant, workspace],
  )).rows[0];
  if (!row?.busy_run || !row.busy_turn) return;
  const runId = row.busy_run;
  const run = f.run(runId);
  // What the run says, read outside the lock (it may call out); what the turn left is read again under it below.
  let ended: { status: SharedTurn["status"]; answer: string | null; completed: boolean; still: boolean; orphan: boolean };
  if (!run) {
    // Reserved but never made (a crash between the two): let go once it is clearly not coming.
    if (now - (row.busy_since?.getTime() ?? now) < SHARED_ORPHAN_MS) return;
    ended = { status: "failed", answer: null, completed: false, still: false, orphan: true };
  } else if (run.status === "completed" || run.status === "failed") {
    ended = {
      status: run.status === "completed" ? "done" : run.stopped ? "stopped" : "failed",
      answer: run.answer ? run.answer.slice(0, SHARED_ANSWER_MAX) : null,
      completed: run.status === "completed",
      still: row.author ? await f.stillEditor(row.author) : false,
      orphan: false,
    };
  } else {
    // Still running: its starter must still be an editor to keep it going.
    if (row.author && !(await f.stillEditor(row.author))) await f.stop(runId);
    return;
  }
  const moved = await inProject(tenant, workspace, async (c, locked): Promise<{ from: string | null; to: string } | null> => {
    if (locked.busy_run !== runId) return null; // finished by another reader already
    // The tree the worker kept, read under the lock: it may have been recorded since the read above (review).
    const turn = (await c.query<{ after_snapshot: string | null; note: string | null }>(
      `SELECT after_snapshot, note FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND id=$3`,
      [tenant, workspace, locked.busy_turn],
    )).rows[0];
    const after = turn?.after_snapshot ?? null;
    const changed = Boolean(after) && after !== locked.snapshot;
    const advance = ended.completed && ended.still && changed ? after : null;
    const note = ended.orphan
      ? "the turn's run was never started"
      : !ended.completed
        ? null
        : !ended.still
          ? "its starter is no longer an editor of the project, so the shared code did not move"
          : !after
            ? (turn?.note ?? "the code the turn left could not be kept, so the shared code did not move")
            : !changed
              ? "the turn changed no code"
              : null;
    const next = advance ? locked.revision + 1 : null;
    await c.query(
      `UPDATE shared_agents SET busy_run=NULL, busy_turn=NULL, busy_since=NULL, updated_at=now(),
              revision = COALESCE($4, revision), snapshot = COALESCE($5, snapshot)
        WHERE tenant=$1 AND workspace=$2 AND busy_run=$3`,
      [tenant, workspace, runId, next, advance],
    );
    await c.query(
      `UPDATE shared_turns SET status=$4, answer=$5, revision=$6, note=$7, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3`,
      [tenant, workspace, locked.busy_turn, ended.status, ended.answer, next, note],
    );
    return advance ? { from: locked.snapshot, to: advance } : null;
  });
  if (moved) await holdMoved(tenant, workspace, moved);
}

/** The shared code moved: hold the new snapshot while it is current, let the old one expire on the usual term. */
async function holdMoved(tenant: string, workspace: string, m: { from: string | null; to: string }): Promise<void> {
  const { holdSnapshot } = await import("./snapshots.ts");
  // Said, never swallowed (review): a hold that failed is made again by the next turn's start (holdSharedCode).
  await holdSnapshot(tenant, workspace, m.to).catch((err) => opsError("shared_agent.hold_failed", err, { tenant, workspace, snapshot: m.to }));
  if (m.from && m.from !== m.to) await holdSnapshot(tenant, workspace, m.from, true).catch((err) => opsError("shared_agent.release_failed", err, { tenant, workspace, snapshot: m.from }));
}

/** Hold the shared code's snapshot again (idempotent: never shortens a hold). Each turn's start calls it, so a hold
 *  that failed when the code moved is made good before the code could expire. */
export async function holdSharedCode(tenant: string, workspace: string, snapshot: string): Promise<void> {
  const { holdSnapshot } = await import("./snapshots.ts");
  await holdSnapshot(tenant, workspace, snapshot).catch((err) => opsError("shared_agent.hold_failed", err, { tenant, workspace, snapshot }));
}

/**
 * Publish a revision from a person's own copy: only on the revision they
 * started from (SharedRevisionStale otherwise), and never while a turn runs.
 * The same code as now publishes nothing new.
 */
export async function publishSharedRevision(
  tenant: string,
  workspace: string,
  p: { author: string; snapshot: string; base: number; note?: string },
): Promise<{ revision: number; turn: SharedTurn | null }> {
  const out = await inProject(tenant, workspace, async (c, row) => {
    if (row.busy_run && row.busy_turn) {
      const holder = (await c.query<{ author: string }>(`SELECT author FROM shared_turns WHERE id=$1`, [row.busy_turn])).rows[0];
      throw new SharedAgentBusy({ ...busyOf(row)!, author: holder?.author ?? "" });
    }
    if (p.base !== row.revision) throw new SharedRevisionStale(row.revision);
    if (p.snapshot === row.snapshot) return { revision: row.revision, turn: null, from: null };
    const next = row.revision + 1;
    const made = (
      await c.query<TurnRow>(
        `INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, base_revision, revision, after_snapshot, ended_at)
         VALUES ($1, $2, $3, 'publish', $4, $5, 'done', $6, $7, $8, now()) RETURNING *`,
        [`st-${crypto.randomUUID()}`, tenant, workspace, p.author, p.note?.slice(0, 2000) ?? null, row.revision, next, p.snapshot],
      )
    ).rows[0]!;
    await c.query(`UPDATE shared_agents SET revision=$3, snapshot=$4, updated_at=now() WHERE tenant=$1 AND workspace=$2`, [tenant, workspace, next, p.snapshot]);
    return { revision: next, turn: turnOf(made) as SharedTurn | null, from: row.snapshot };
  });
  if (out.turn) await holdMoved(tenant, workspace, { from: out.from, to: p.snapshot });
  return { revision: out.revision, turn: out.turn };
}

/** The agent as every member sees it: revision, the turn running, the history (newest last). */
export async function readSharedAgent(tenant: string, workspace: string, limit = SHARED_HISTORY_MAX): Promise<SharedAgentState> {
  const pool = db();
  if (!pool) throw new SharedAgentUnavailable();
  const row = (await pool.query<AgentRow>(`SELECT revision, snapshot, busy_run, busy_turn, busy_since FROM shared_agents WHERE tenant=$1 AND workspace=$2`, [tenant, workspace])).rows[0];
  const turns = (
    await pool.query<TurnRow>(
      `SELECT * FROM (SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 ORDER BY created_at DESC, id DESC LIMIT $3) x ORDER BY created_at ASC, id ASC`,
      [tenant, workspace, Math.max(1, Math.min(limit, SHARED_HISTORY_MAX))],
    )
  ).rows.map(turnOf);
  if (!row) return { revision: 0, snapshot: null, busy: null, turns };
  const busy = busyOf(row);
  if (busy) busy.author = turns.find((t) => t.id === busy.turn)?.author ?? (await pool.query<{ author: string }>(`SELECT author FROM shared_turns WHERE id=$1`, [busy.turn])).rows[0]?.author ?? "";
  return { revision: row.revision, snapshot: row.snapshot, busy, turns };
}

/** The turn a run belongs to, if it is a shared-agent turn of this project. */
export async function sharedTurnOfRun(tenant: string, workspace: string, runId: string): Promise<SharedTurn | null> {
  const pool = db();
  if (!pool) return null;
  const r = (await pool.query<TurnRow>(`SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [tenant, workspace, runId])).rows[0];
  return r ? turnOf(r) : null;
}

/**
 * Keep the tree a shared-agent turn left as a snapshot of the project (the
 * strict reader, the secret scan and the quota of any snapshot), held by the
 * turn's run, and note it on the turn for its finish. Never throws: a tree
 * that cannot be kept only means the shared code does not move, said why.
 */
export async function keepSharedTree(tenant: string, workspace: string, runId: string, tarFile: string | undefined, reason?: string): Promise<void> {
  try {
    if (!tarFile) {
      await recordSharedAfter(tenant, workspace, runId, { note: `the code the turn left could not be kept${reason ? `: ${reason}` : ""}, so the shared code did not move` });
      return;
    }
    const { default: fs } = await import("node:fs");
    const { default: zlib } = await import("node:zlib");
    const { unpackSnapshot, packSnapshot } = await import("../../foldrun-core/src/snapshot-archive.ts");
    const { saveSnapshot } = await import("./snapshots.ts");
    // Read with the same strict reader as a stranger's upload, then written in the one deterministic form, so
    // the same code is the same snapshot id whoever made it.
    const { entries } = unpackSnapshot(zlib.gzipSync(fs.readFileSync(tarFile)));
    const saved = await saveSnapshot(tenant, workspace, packSnapshot(entries).archive);
    // Not pinned to the run (review): it counts toward the account's snapshots only for the usual 7 days unless it
    // becomes the shared code, which holds it.
    await recordSharedAfter(tenant, workspace, runId, { snapshot: saved.snapshotId });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    await recordSharedAfter(tenant, workspace, runId, { note: `the code the turn left could not be kept: ${why.slice(0, 300)} — the shared code did not move` }).catch(() => {});
  }
}
