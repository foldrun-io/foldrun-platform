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
// Finishing is done by whoever looks next (a read of the agent, the stream,
// a new turn) and, best effort, by the worker right after a shared run ends
// (queue.ts kickSharedAfterRun): the reads are the safety net, so a worker
// restart cannot lose or repeat it. The worker also saves the tree a turn
// left as a snapshot (run-k8s.ts, via recordSharedAfter) before the run is
// marked ended.
//
// Waiting turns (FOL-690, slice 6): a turn sent while another runs waits
// (`status: 'waiting'`, no run yet), at most SHARED_WAITING_MAX per project
// and SHARED_WAITING_PER_PERSON per person. Whoever finishes a turn starts the
// oldest waiting one, under the agent row's lock: the write that marks it
// running is the write that sets busy_run, so however many finish at once it
// starts once. Its run is made by startSharedRun, the one function a direct
// start uses too, so a turn started from the queue is the same as one started
// at once.
//
// Every write announces itself (pg_notify on shared-notify.ts's channel, in
// the same transaction): the stream wakes on it instead of polling.
//
// It needs the database: without one every call throws SharedAgentUnavailable.

import { memberFileContents } from "./data-lock.ts";
import crypto from "node:crypto";
import type { PoolClient } from "pg";
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { db, databaseEnabled, type Db } from "./db.ts";
import { projectLockName } from "./session-messages.ts";
import { SHARED_CHANNEL, sharedNotifyKey } from "./shared-notify.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";

/** The longest prompt one turn takes. */
export const SHARED_PROMPT_MAX = 20_000;
/** The longest answer kept in the history; the rest is in the run. */
export const SHARED_ANSWER_MAX = 60_000;
/** How many turns a read returns, newest last. */
export const SHARED_HISTORY_MAX = 100;
/** A turn whose run was never made is let go after this long. */
export const SHARED_ORPHAN_MS = 10 * 60_000;
/** How many turns may wait in one project, and how many of them one person's. */
export const SHARED_WAITING_MAX = 10;
export const SHARED_WAITING_PER_PERSON = 3;
/** The agent a shared turn runs: the project's coding agent, the one koder's cloud turns run. */
export const SHARED_AGENT_NAME = "coder";

export class SharedAgentUnavailable extends Error {
  constructor() {
    super("the shared agent needs the platform's database — this install has none");
  }
}

/** Another turn holds the agent (a publish is refused; a new turn waits instead). `waiting`: how many turns wait. */
export class SharedAgentBusy extends Error {
  readonly busy: { turn: string; runId: string; author: string; since: string };
  readonly waiting: number;
  constructor(busy: { turn: string; runId: string; author: string; since: string }, waiting = 0) {
    super("another turn of the shared agent is running");
    this.busy = busy;
    this.waiting = waiting;
  }
}

/** Too many turns wait already: in the project (`project`), or of this person (`person`). */
export class SharedQueueFull extends Error {
  readonly scope: "project" | "person";
  readonly limit: number;
  constructor(scope: "project" | "person", limit: number) {
    super(
      scope === "project"
        ? `${limit} turns of the shared agent are waiting already — send again once one has run`
        : `you have ${limit} turns waiting already — send again once one has run, or take one back`,
    );
    this.scope = scope;
    this.limit = limit;
  }
}

/** A waiting turn that is not there (or no longer waiting) was taken back. */
export class SharedTurnNotWaiting extends Error {
  readonly status: string | null;
  constructor(status: string | null) {
    super(status === null ? "no such turn of the shared agent" : `that turn is not waiting (it is ${status})`);
    this.status = status;
  }
}

/**
 * A turn's run was about to be made by someone who no longer holds the agent
 * for it (FOL-690, Codex r1): the claim moved on (the turn was let go as an
 * orphan and another started, the project was deleted or renamed), or its
 * sender is no longer an editor. Thrown inside the transaction that would
 * have written the run's queue job, so no job exists.
 */
export class SharedClaimLost extends Error {
  readonly why: "claim" | "editor";
  constructor(why: "claim" | "editor") {
    super(why === "editor" ? "its sender is no longer an editor of the project, so it did not start" : "the turn no longer holds the shared agent, so its run was not made");
    this.why = why;
  }
}

/** Someone else's waiting turn was taken back by an editor who is not an admin. */
export class SharedTurnNotYours extends Error {
  readonly author: string;
  constructor(author: string) {
    super("this waiting turn was sent by someone else — only they or an admin of the project can take it back");
    this.author = author;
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
  /** waiting → running → done | failed | stopped (a waiting turn taken back is stopped, one whose sender lost the role failed). */
  status: "waiting" | "running" | "done" | "failed" | "stopped";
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
  /** The turns waiting for the agent, oldest (next) first. */
  waiting: SharedTurn[];
  /** Who has joined the shared session (FOL-688), first first: users.id, shown as a name, never as the id. */
  members: SharedMemberJoin[];
}

/** One person's join of a project's shared session (FOL-688). */
export interface SharedMemberJoin {
  author: string;
  joinedAt: string;
}

/** What starting a turn's run needs to know (startSharedRun). */
export interface SharedStart {
  turn: string;
  runId: string;
  /** users.id of its sender: the payer, as on a direct start. */
  author: string;
  /** How the run's trail and the instruction name its sender (their email, as `actor.name` on a direct start). */
  authorName: string;
  prompt: string;
  /** The shared code it starts from, at the moment it starts (null: none published yet). */
  snapshot: string | null;
  revision: number;
}

/** A start that did not make a run: the turn has been failed and the agent let go (releaseSharedTurn). */
/** `deferred`: refused for now by the account's or project's admission (a full waiting room, runs paused, an empty
 *  wallet): the turn waits again, as it was, and a later finisher tries it again (review r3: room wait, no fail). */
export type SharedStartResult = { ok: true } | { ok: false; code: "code_gone" | "no_agent" | "not_started" | "deferred"; message: string };

/** What finishing a turn needs from the caller's side of the platform. */
export interface SharedFinisher {
  /** The run's status, its final answer, and whether it was stopped; null when there is no such run. */
  run(runId: string): { status: string; answer: string | null; stopped: boolean; stopPending?: boolean } | null;
  /** Is this person still an editor (or above) of the project? */
  stillEditor(author: string): Promise<boolean>;
  /** The same, read in the caller's transaction (on its connection, after its locks); without it, stillEditor. */
  editorOn?(author: string, on: Db): Promise<boolean>;
  /** Stop a running turn (its starter lost the role). */
  stop(runId: string): Promise<void>;
  /** How a waiting turn's run names its sender when it starts (their email). */
  name(author: string): Promise<string>;
  /** Make the run of a turn taken from the queue: startSharedRun, unless a test says otherwise. */
  start?(s: SharedStart): Promise<SharedStartResult>;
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

/**
 * A transaction that holds the project's shared lock (a delete or rename of the project holds it alone) and the
 * agent's row. A write calls `changed()`: the project's watchers are told when the transaction commits (pg_notify is
 * delivered at commit, never for a rollback).
 */
async function inProject<T>(tenant: string, workspace: string, fn: (c: PoolClient, row: AgentRow, changed: () => void) => Promise<T>): Promise<T> {
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(tenant, workspace)]);
      await c.query(`INSERT INTO shared_agents (tenant, workspace) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [tenant, workspace]);
      const row = (await c.query<AgentRow>(`SELECT revision, snapshot, busy_run, busy_turn, busy_since FROM shared_agents WHERE tenant=$1 AND workspace=$2 FOR UPDATE`, [tenant, workspace])).rows[0]!;
      let wrote = false;
      const out = await fn(c, row, () => {
        wrote = true;
      });
      if (wrote) await c.query(`SELECT pg_notify($1, $2)`, [SHARED_CHANNEL, sharedNotifyKey(tenant, workspace)]);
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

/** The waiting turns of a project, oldest (next) first, read under the caller's lock or not. */
async function waitingRows(c: PoolClient | NonNullable<ReturnType<typeof db>>, tenant: string, workspace: string): Promise<TurnRow[]> {
  return (await c.query<TurnRow>(`SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND status='waiting' ORDER BY created_at ASC, id ASC`, [tenant, workspace])).rows;
}

/**
 * Take the agent for a new turn: one turn at a time. Answers the turn and the
 * code it starts from; with a request id seen before, that same turn again
 * (`replay`), never a second one — a waiting turn still waiting (`queued`), or
 * the one it became once it started. While another turn holds the agent, or
 * turns wait already, the new turn waits (`queued`, with its place in line,
 * 1 = next) and gets its run when the turns before it are done; past the caps
 * it throws SharedQueueFull. The run of a turn that starts now is made by the
 * caller under `runId` (startSharedRun); if it cannot be, the turn is failed
 * and the agent let go (releaseSharedTurn).
 */
export async function reserveSharedTurn(
  tenant: string,
  workspace: string,
  t: { author: string; prompt: string; runId: string; request?: string },
): Promise<{ turn: SharedTurn; snapshot: string | null; revision: number; replay: boolean; queued: boolean; position: number | null }> {
  return inProject(tenant, workspace, async (c, row, changed) => {
    if (t.request) {
      const seen = (await c.query<TurnRow>(`SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND request=$3`, [tenant, workspace, t.request])).rows[0];
      if (seen) {
        if (seen.author !== t.author || seen.prompt !== t.prompt) throw new SharedRequestReused(seen.id);
        if (seen.status === "waiting") {
          const position = (await waitingRows(c, tenant, workspace)).findIndex((w) => w.id === seen.id) + 1;
          return { turn: turnOf(seen), snapshot: null, revision: seen.base_revision, replay: true, queued: true, position: position || null };
        }
        return { turn: turnOf(seen), snapshot: row.snapshot, revision: seen.base_revision, replay: true, queued: false, position: null };
      }
    }
    const waiting = await waitingRows(c, tenant, workspace);
    const id = `st-${crypto.randomUUID()}`;
    if ((row.busy_run && row.busy_turn) || waiting.length > 0) {
      // A turn still being admitted (it holds the agent, its run not yet made) may be refused for now and go back to
      // waiting in its place: it counts here as waiting, so its return never takes the line past either cap (Codex r3).
      const admitting = row.busy_run && row.busy_turn
        ? (await c.query<{ author: string }>(
            `SELECT t.author FROM shared_turns t WHERE t.tenant=$1 AND t.workspace=$2 AND t.id=$3 AND t.status='running'
                AND NOT EXISTS (SELECT 1 FROM run_records r WHERE r.tenant=$1 AND r.workspace=$2 AND r.run_id=$4)`,
            [tenant, workspace, row.busy_turn, row.busy_run],
          )).rows[0]
        : undefined;
      if (waiting.length + (admitting ? 1 : 0) >= SHARED_WAITING_MAX) throw new SharedQueueFull("project", SHARED_WAITING_MAX);
      if (waiting.filter((w) => w.author === t.author).length + (admitting?.author === t.author ? 1 : 0) >= SHARED_WAITING_PER_PERSON) throw new SharedQueueFull("person", SHARED_WAITING_PER_PERSON);
      // Waits with no run; base_revision is set again to the code as it is when it starts.
      const made = (
        await c.query<TurnRow>(
          `INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, run_id, base_revision, request)
           VALUES ($1, $2, $3, 'turn', $4, $5, 'waiting', NULL, $6, $7) RETURNING *`,
          [id, tenant, workspace, t.author, t.prompt, row.revision, t.request ?? null],
        )
      ).rows[0]!;
      changed();
      return { turn: turnOf(made), snapshot: null, revision: row.revision, replay: false, queued: true, position: waiting.length + 1 };
    }
    const made = (
      await c.query<TurnRow>(
        `INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, run_id, base_revision, request)
         VALUES ($1, $2, $3, 'turn', $4, $5, 'running', $6, $7, $8) RETURNING *`,
        [id, tenant, workspace, t.author, t.prompt, t.runId, row.revision, t.request ?? null],
      )
    ).rows[0]!;
    await c.query(`UPDATE shared_agents SET busy_run=$3, busy_turn=$4, busy_since=now(), updated_at=now() WHERE tenant=$1 AND workspace=$2`, [tenant, workspace, t.runId, id]);
    changed();
    return { turn: turnOf(made), snapshot: row.snapshot, revision: row.revision, replay: false, queued: false, position: null };
  });
}

/**
 * A turn whose start was refused for now goes back to waiting, in its place
 * (its created_at is kept: it was there first), and the agent is let go —
 * only if this start still holds it. Nothing of its run was made. While it
 * was being admitted it counted against both caps (reserveSharedTurn), so
 * its return never takes the line past them.
 */
export async function holdBackSharedTurn(tenant: string, workspace: string, turn: string, runId: string): Promise<void> {
  await inProject(tenant, workspace, async (c, row, changed) => {
    if (row.busy_run !== runId || row.busy_turn !== turn) return;
    await c.query(`UPDATE shared_turns SET status='waiting', run_id=NULL WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='running'`, [tenant, workspace, turn]);
    await c.query(`UPDATE shared_agents SET busy_run=NULL, busy_turn=NULL, busy_since=NULL, updated_at=now() WHERE tenant=$1 AND workspace=$2 AND busy_run=$3`, [tenant, workspace, runId]);
    changed();
  });
}

/** The turn's run could not be made: the turn failed, and the agent is free again (only if this turn still holds it). */
export async function releaseSharedTurn(tenant: string, workspace: string, turn: string, runId: string, note: string): Promise<void> {
  await inProject(tenant, workspace, async (c, _row, changed) => {
    await c.query(`UPDATE shared_turns SET status='failed', note=$4, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='running'`, [tenant, workspace, turn, note.slice(0, 500)]);
    await c.query(`UPDATE shared_agents SET busy_run=NULL, busy_turn=NULL, busy_since=NULL, updated_at=now() WHERE tenant=$1 AND workspace=$2 AND busy_run=$3`, [tenant, workspace, runId]);
    changed();
  });
}

/**
 * Make a turn's run: the one way a shared turn starts, whether at once (the
 * POST route) or from the queue (startNextShared). The code it works on is
 * the shared revision as it is now (an empty folder before any), held again;
 * the instruction names its sender; the project's account pays and the sender
 * is the payer; the run is a turn of the shared conversation, so the agent
 * reads the earlier turns. When the run cannot be made the turn is failed and
 * the agent let go, and the answer says why (nothing was charged: no run);
 * with `rethrow` a refusal from making the run is thrown as it came.
 */
export async function startSharedRun(tenant: string, workspace: string, s: SharedStart, opts: { rethrow?: boolean } = {}): Promise<SharedStartResult> {
  const fail = async (code: "code_gone" | "no_agent" | "not_started", message: string, note: string): Promise<SharedStartResult> => {
    // Only if this turn still holds the agent (releaseSharedTurn names the run): a starter whose claim moved on
    // touches nothing of the turn that holds it now.
    await releaseSharedTurn(tenant, workspace, s.turn, s.runId, note).catch((err) => opsError("shared_agent.release_failed", err, { tenant, workspace, turn: s.turn }));
    return { ok: false, code, message };
  };
  try {
    // Cheap look first, so a starter whose claim is gone holds nothing at all; the check is in the start's transaction.
    if (!(await holdsClaim(tenant, workspace, s))) {
      const lost = new SharedClaimLost("claim");
      return fail("not_started", lost.message, lost.message);
    }
    const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
    if (!fs.existsSync(path.join(workspaceDir(tenant, workspace), "agents", SHARED_AGENT_NAME, "agent.md"))) {
      const why = `the project has no ${SHARED_AGENT_NAME} agent any more`;
      return fail("no_agent", why, why);
    }
    // Before the transaction, and harmless if it refuses: an empty snapshot made here, unpinned, expires on its own.
    // Outside the quota (`turnEnd`): it holds nothing, and a full account still takes its first shared turn.
    const { getSnapshot, saveSnapshot } = await import("./snapshots.ts");
    let snapshot = s.snapshot;
    if (!snapshot) {
      const { packSnapshot } = await import("../../foldrun-core/src/snapshot-archive.ts");
      snapshot = (await saveSnapshot(tenant, workspace, packSnapshot([]).archive, new Date(), { turnEnd: true })).snapshotId;
    } else if (!(await getSnapshot(tenant, workspace, snapshot))) {
      return fail("code_gone", `the shared code of revision ${s.revision} is no longer kept — publish it again (\`foldrun sessions shared publish\`)`, "the shared code is no longer kept");
    }
    // Held again at every turn: a hold that failed when the code moved is made good here.
    else await holdSharedCode(tenant, workspace, snapshot);
    const instruction =
      `(A turn of this project's shared coding agent, sent by ${s.authorName || "an editor"}. Several editors take turns here: earlier turns may be other people's. ` +
      `The shared code is in snapshot/ — what you leave there becomes the project's next shared revision.)\n\n${s.prompt}`;
    const { enqueueSharedRun } = await import("./queue.ts");
    const { sharedRunContext } = await import("../../foldrun-core/src/conversation.ts");
    // ONE transaction (Codex r2): the claim checked and locked, then the run's record, hold, pin and job together.
    await enqueueSharedRun(tenant, workspace, { agent: SHARED_AGENT_NAME, instruction, group: 1, optional: false }, `adhoc:${SHARED_AGENT_NAME}`, s.authorName || null, {
      id: s.runId,
      snapshot,
      conversation: { context: sharedRunContext(workspace), input: { text: s.prompt } },
      payer: s.author,
      within: (t) => fenceSharedStart(t, tenant, workspace, s),
    });
    return { ok: true };
  } catch (err) {
    const { SharedStartUnknown, SharedStartDeferred } = await import("./queue.ts");
    // Refused for now (the account's or project's admission): the turn waits again, never fails (review r3).
    if (err instanceof SharedStartDeferred) {
      await holdBackSharedTurn(tenant, workspace, s.turn, s.runId).catch((e) => opsError("shared_agent.hold_back_failed", e, { tenant, workspace, turn: s.turn }));
      if (opts.rethrow) throw err;
      return { ok: false, code: "deferred", message: err.message };
    }
    // The COMMIT was sent and its answer lost: the run may exist. The claim stays; the finisher decides under the
    // agent's row lock, by whether the record exists (Codex r2). Never failed or freed here.
    if (err instanceof SharedStartUnknown) {
      opsError("shared_agent.start_unknown", err, { tenant, workspace, turn: s.turn, runId: s.runId });
      return { ok: true };
    }
    // Rolled back (nothing of the run exists): the turn fails and the agent is let go, if it still holds it.
    const why = err instanceof Error ? err.message : "the run could not be started";
    const out = await fail("not_started", why, why);
    // A direct start answers the refusal as it was (a billing refusal carries its offer); the queue only notes it.
    if (opts.rethrow) throw err;
    return out;
  }
}

/** Does this start still hold the agent? (busy_run is its run, busy_turn its turn, the turn running.) A look, not a guarantee. */
async function holdsClaim(tenant: string, workspace: string, s: SharedStart): Promise<boolean> {
  const pool = db();
  if (!pool) throw new SharedAgentUnavailable();
  const r = (await pool.query<{ ok: boolean }>(
    `SELECT true AS ok FROM shared_agents a JOIN shared_turns t ON t.id = a.busy_turn
      WHERE a.tenant=$1 AND a.workspace=$2 AND a.busy_run=$3 AND a.busy_turn=$4 AND t.status='running' AND t.run_id=$3`,
    [tenant, workspace, s.runId, s.turn],
  )).rows[0];
  return r?.ok === true;
}

/**
 * The claim, checked first in the one transaction that starts the turn's run
 * (queue.ts enqueueSharedRun), on its own connection (a second connection
 * could starve a small pool): the people lock and the project's lock, shared
 * (a membership change, a delete or a rename holds its own alone),
 * the agent row locked, its busy_run and busy_turn this start's, the turn
 * running with this run and this sender — so a project deleted and made again
 * under the name, whose rows are new, fails it — and the sender an editor now,
 * read after the locks. Throws SharedClaimLost: the transaction rolls back and
 * nothing of the run exists — no record, job, hold or pin.
 */
async function fenceSharedStart(t: Db, tenant: string, workspace: string, s: SharedStart): Promise<void> {
  // The people lock, shared: every change of members and roles takes it alone (users.ts mutateUsers), so none can
  // commit between the role read below and this transaction's commit (Codex r2). Taken first, before any row: the
  // order tenant delete keeps too (the people lock, then the account's queue rows).
  const { PEOPLE_LOCK } = await import("./users-db.ts");
  await t.execute(sql`SELECT pg_advisory_xact_lock_shared(${PEOPLE_LOCK})`);
  await t.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${projectLockName(tenant, workspace)}, 0))`);
  const r = (await t.execute(sql`
    SELECT a.busy_run, a.busy_turn, t.status, t.run_id, t.author
      FROM shared_agents a LEFT JOIN shared_turns t ON t.id = a.busy_turn
     WHERE a.tenant = ${tenant} AND a.workspace = ${workspace}
     FOR UPDATE OF a`)).rows[0] as { busy_run: string | null; busy_turn: string | null; status: string | null; run_id: string | null; author: string | null } | undefined;
  if (!r || r.busy_run !== s.runId || r.busy_turn !== s.turn || r.status !== "running" || r.run_id !== s.runId || r.author !== s.author) throw new SharedClaimLost("claim");
  if (!(await sharedMember(tenant, workspace, s.author, t))?.editor) throw new SharedClaimLost("editor");
}

/**
 * The agent is free and turns wait: start the oldest, once. Under the agent
 * row's lock the oldest waiting turn becomes the running one in the same
 * write that gives it the agent (busy_run), so two finishers at once start
 * one run. A turn whose sender is no longer an editor ends `failed` with a
 * note and the next is tried; a run that cannot be made fails its turn, and
 * the next is tried too.
 */
export async function startNextShared(tenant: string, workspace: string, f: SharedFinisher): Promise<void> {
  const start = f.start ?? ((s: SharedStart) => startSharedRun(tenant, workspace, s));
  const pool = db();
  if (!pool) throw new SharedAgentUnavailable();
  for (let tries = 0; tries <= SHARED_WAITING_MAX * 2; tries++) {
    // Whether its sender may still send is read before the lock, never while holding it: the people are read on
    // another connection, and a transaction waiting for a second connection of a small pool can starve it.
    const peek = (await waitingRows(pool, tenant, workspace))[0];
    if (!peek) return;
    const editor = await f.stillEditor(peek.author);
    const picked = await inProject(tenant, workspace, async (c, row, changed): Promise<SharedStart | "again" | null> => {
      if (row.busy_run) return null;
      const next = (await c.query<TurnRow>(
        `SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND status='waiting' ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE`,
        [tenant, workspace],
      )).rows[0];
      if (!next) return null;
      // Another finisher moved the line meanwhile: look again.
      if (next.id !== peek.id) return "again";
      if (!editor) {
        await c.query(
          `UPDATE shared_turns SET status='failed', note=$4, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='waiting'`,
          [tenant, workspace, next.id, "its sender is no longer an editor of the project, so it did not start"],
        );
        changed();
        return "again";
      }
      const { newRunId } = await import("../../foldrun-core/src/runner.ts");
      const runId = newRunId();
      await c.query(
        `UPDATE shared_turns SET status='running', run_id=$4, base_revision=$5 WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='waiting'`,
        [tenant, workspace, next.id, runId, row.revision],
      );
      await c.query(`UPDATE shared_agents SET busy_run=$3, busy_turn=$4, busy_since=now(), updated_at=now() WHERE tenant=$1 AND workspace=$2`, [tenant, workspace, runId, next.id]);
      changed();
      return { turn: next.id, runId, author: next.author, authorName: "", prompt: next.prompt ?? "", snapshot: row.snapshot, revision: row.revision };
    });
    if (picked === null) return;
    if (picked === "again") continue;
    // The run is made outside the lock (it writes the run's record and queue row). A crash before it is made
    // leaves a turn holding the agent with no run: the orphan rule lets it go (SHARED_ORPHAN_MS).
    const authorName = await f.name(picked.author).catch(() => "");
    const out = await start({ ...picked, authorName });
    if (out.ok) return;
    // Refused for now: it waits again, first in line; the next finisher (a run's end, a read, the stream's tick) tries.
    if (out.code === "deferred") return;
  }
}

/**
 * Take back a waiting turn: its sender, or an admin of the project (`admin`).
 * It ends `stopped`; it never had a run, so nothing was charged.
 */
export async function cancelWaitingTurn(tenant: string, workspace: string, turn: string, by: { author: string; admin: boolean }): Promise<SharedTurn> {
  return inProject(tenant, workspace, async (c, _row, changed) => {
    const t = (await c.query<TurnRow>(`SELECT * FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND id=$3 FOR UPDATE`, [tenant, workspace, turn])).rows[0];
    if (!t) throw new SharedTurnNotWaiting(null);
    if (t.status !== "waiting") throw new SharedTurnNotWaiting(t.status);
    if (t.author !== by.author && !by.admin) throw new SharedTurnNotYours(t.author);
    const done = (await c.query<TurnRow>(
      `UPDATE shared_turns SET status='stopped', note=$4, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3 RETURNING *`,
      [tenant, workspace, turn, t.author === by.author ? "taken back before it started" : "taken back by an admin before it started"],
    )).rows[0]!;
    changed();
    return turnOf(done);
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
  const row = (await pool.query<AgentRow & { author: string | null; after_snapshot: string | null; turn_note: string | null; waits: boolean }>(
    `SELECT a.revision, a.snapshot, a.busy_run, a.busy_turn, a.busy_since, t.author, t.after_snapshot, t.note AS turn_note,
            EXISTS (SELECT 1 FROM shared_turns w WHERE w.tenant = a.tenant AND w.workspace = a.workspace AND w.status = 'waiting') AS waits
       FROM shared_agents a LEFT JOIN shared_turns t ON t.id = a.busy_turn
      WHERE a.tenant=$1 AND a.workspace=$2`,
    [tenant, workspace],
  )).rows[0];
  if (!row?.busy_run || !row.busy_turn) {
    // Free, yet turns wait (a start that failed, a turn taken back, a stop): the oldest goes now.
    if (row?.waits) await startNextShared(tenant, workspace, f);
    return;
  }
  const runId = row.busy_run;
  const run = f.run(runId);
  // What the run says, read outside the lock (it may call out); what the turn left is read again under it below.
  let ended: { status: SharedTurn["status"]; answer: string | null; completed: boolean; still: boolean; orphan: boolean; queued?: boolean };
  if (!run) {
    // Reserved but never made (a crash between the two): let go once it is clearly not coming.
    if (now - (row.busy_since?.getTime() ?? now) < SHARED_ORPHAN_MS) return;
    ended = { status: "failed", answer: null, completed: false, still: false, orphan: true };
  } else if (run.status === "queued") {
    // Not started yet: decided under the lock below, by its job and record (Codex r3). While its job is unclaimed
    // its sender must still be an editor, at every finish however long it waits; with no job past the orphan time
    // no worker will ever take it.
    ended = { status: "failed", answer: null, completed: false, still: false, orphan: false, queued: true };
  } else if (run.status === "completed" || run.status === "failed") {
    ended = {
      status: run.status === "completed" ? "done" : run.stopped ? "stopped" : "failed",
      answer: run.answer ? run.answer.slice(0, SHARED_ANSWER_MAX) : null,
      completed: run.status === "completed",
      still: row.author ? await f.stillEditor(row.author) : false,
      orphan: false,
    };
  } else {
    // Still running: a stop owed (stopRequested, Codex r5) is made now; else its starter must still be an editor.
    if (run.stopPending || (row.author && !(await f.stillEditor(row.author)))) await f.stop(runId);
    return;
  }
  let unstarted: "demoted" | "stranded" | null = null;
  let claimed = false;
  const moved = await inProject(tenant, workspace, async (c, locked, wrote): Promise<{ from: string | null; to: string } | null> => {
    if (locked.busy_run !== runId) return null; // finished by another reader already
    if (ended.queued) {
      // The job locked first (a worker's claim skips a locked job), then the record, then the sender's role read on
      // this connection, after the locks: what is decided here holds until commit.
      const job = (await c.query<{ claimed_at: Date | null }>(`SELECT claimed_at FROM queue WHERE run_id=$1 FOR UPDATE`, [runId])).rows[0];
      if (job?.claimed_at) {
        claimed = true; // a worker has it: a running run, stopped the usual way below
        return null;
      }
      const rec = (await c.query<{ status: string }>(`SELECT status FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3 FOR UPDATE`, [tenant, workspace, runId])).rows[0];
      if (rec?.status !== "queued") return null;
      if (job) {
        const author = (await c.query<{ author: string }>(`SELECT author FROM shared_turns WHERE tenant=$1 AND workspace=$2 AND id=$3`, [tenant, workspace, locked.busy_turn])).rows[0]?.author;
        if (author && (await editorUnderLock(c, f, author))) return null;
        unstarted = "demoted";
      } else {
        if (now - (locked.busy_since?.getTime() ?? now) < SHARED_ORPHAN_MS) return null;
        unstarted = "stranded";
      }
      // Its job gone, its record failed and its hold let go in this transaction, with the turn (Codex r3).
      await endUnstartedOn(c, tenant, workspace, runId, unstarted === "demoted" ? "not started: its sender is no longer an editor of the project" : "not started: queued with no job");
    }
    if (ended.orphan) {
      // "No run" read outside the lock is only a hint (Codex r2): a start holds this same row lock while it writes the
      // run's record and job in one transaction, so under it the record is either committed or will never be. Read
      // again here, on this connection: there is one → the turn is running; none, and past the orphan time → let go.
      const made = (await c.query(`SELECT 1 FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [tenant, workspace, runId])).rows.length > 0;
      if (made) return null;
      if (now - (locked.busy_since?.getTime() ?? now) < SHARED_ORPHAN_MS) return null;
    }
    wrote();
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
      : unstarted === "demoted"
        ? "its sender is no longer an editor of the project, so its run did not start: nothing ran or was charged"
      : unstarted === "stranded"
        ? "the turn's run was queued with no job, so it never started"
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
  // Claimed by a worker since it was read as queued: a running run, whose starter must still be an editor.
  if (claimed) {
    if (row.author && !(await f.stillEditor(row.author))) await f.stop(runId);
    return;
  }
  if (moved) await holdMoved(tenant, workspace, moved);
  // The next waiting turn starts on the code as it is now (startNextShared: once, however many finish).
  await startNextShared(tenant, workspace, f);
}

/** Is the sender still an editor, read on the caller's connection after its locks (the platform's people), or as the caller's finisher says. */
async function editorUnderLock(c: PoolClient, f: SharedFinisher, author: string): Promise<boolean> {
  if (f.editorOn) {
    const { ormOn } = await import("./db.ts");
    return f.editorOn(author, ormOn(c));
  }
  return f.stillEditor(author);
}

/**
 * A shared run that never ran, settled in the caller's transaction (its
 * connection, under the agent row lock): its job deleted (the caller locked it
 * and saw it unclaimed), its record failed saying why if still queued, its
 * admission hold let go — all with the turn, or none (Codex r3).
 */
async function endUnstartedOn(c: PoolClient, tenant: string, workspace: string, runId: string, why: string, claimedBy?: string): Promise<void> {
  // Unclaimed, or claimed by the one worker that is refusing it now (admitSharedClaim) — never another's.
  if (claimedBy) await c.query(`DELETE FROM queue WHERE run_id=$1 AND claimed_by=$2`, [runId, claimedBy]);
  else await c.query(`DELETE FROM queue WHERE run_id=$1 AND claimed_at IS NULL`, [runId]);
  const rec = (await c.query<{ record: unknown }>(`SELECT record FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3 FOR UPDATE`, [tenant, workspace, runId])).rows[0];
  const { summarizeRun } = await import("../../foldrun-core/src/store.ts");
  type Run = Parameters<typeof summarizeRun>[0];
  const run = (rec ? (typeof rec.record === "string" ? JSON.parse(rec.record) : rec.record) : null) as Run | null;
  if (run && run.status === "queued") {
    const at = new Date().toISOString();
    run.status = "failed";
    run.finishedAt = at;
    for (const st of run.steps) if (st.status === "pending") st.status = "skipped";
    run.steps[0]?.events.push({ t: at, type: "info", text: why });
    const { runRewriteOn } = await import("./records-pg.ts");
    await runRewriteOn(c, tenant, workspace, run, summarizeRun(run), false);
  }
  await c.query(`DELETE FROM reservations WHERE run_id=$1`, [runId]);
}

/**
 * The worker just claimed a job (Codex r4; a Codex debate before merge): a
 * job tagged `shared-agent` runs only on AFFIRMATIVE admission. In one
 * transaction, in the start's order — the people lock (shared; a role change
 * takes it alone), the project's lock, the agent row, the job (still this
 * worker's claim) — every one of these must be read and must hold: the agent
 * held by this run (busy_run), its turn running with this run, the run's
 * record queued, and the turn's sender an editor now. Anything not confirmed
 * is refused: the job deleted, the record failed if it exists, the hold let
 * go, the turn failed and the agent freed if it still held them, the next
 * turn kicked; the worker drives nothing.
 *
 * A record already past queued is a run admitted before and handed back (a
 * worker's shutdown, a park): it resumes on the same confirmation of the
 * agent, the turn and the sender, with its record running; refused, it is
 * stopped as a person's stop does (its sandboxes destroyed, what it used
 * settled). A job not tagged `shared-agent` is not this rule's: `go`.
 */
let claimFault: ((at: "committed") => Promise<void> | void) | null = null;
/** For tests: awaited after a refusal's commit, before its stop (a worker that dies there). */
export function setSharedClaimFaultForTests(fn: typeof claimFault): void {
  claimFault = fn;
}

export async function admitSharedClaim(job: { tenant: string; workspace: string; runId: string; tags?: string[] | null }, claimedBy: string): Promise<"go" | "refused"> {
  if (!job.tags?.includes("shared-agent")) return "go";
  const pool = db();
  if (!pool) return "refused";
  const { tenant, workspace, runId } = job;
  const out = await withClient(async (c): Promise<"go" | "refused" | "stop" | "lost"> => {
    await c.query("BEGIN");
    try {
      const { PEOPLE_LOCK } = await import("./users-db.ts");
      await c.query(`SELECT pg_advisory_xact_lock_shared($1)`, [PEOPLE_LOCK]);
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(tenant, workspace)]);
      const row = (await c.query<{ busy_run: string | null; busy_turn: string | null; status: string | null; run_id: string | null; author: string | null }>(
        `SELECT a.busy_run, a.busy_turn, t.status, t.run_id, t.author FROM shared_agents a LEFT JOIN shared_turns t ON t.id = a.busy_turn
          WHERE a.tenant=$1 AND a.workspace=$2 FOR UPDATE OF a`,
        [tenant, workspace],
      )).rows[0];
      const mine = (await c.query(`SELECT 1 FROM queue WHERE run_id=$1 AND claimed_by=$2 FOR UPDATE`, [runId, claimedBy])).rows.length > 0;
      // A claim this worker lost (its lease ran out and another worker has the job now, or the job is gone): it is
      // not this worker's to judge, so it touches nothing — no fail, no release, no stop, no kick (Codex r5).
      if (!mine) {
        await c.query("COMMIT");
        return "lost";
      }
      const rec = (await c.query<{ status: string; record: unknown }>(`SELECT status, record FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3 FOR UPDATE`, [tenant, workspace, runId])).rows[0];
      const held = row?.busy_run === runId && Boolean(row.busy_turn) && row.status === "running" && row.run_id === runId && Boolean(row.author);
      const { ormOn } = await import("./db.ts");
      const editor = held ? (await sharedMember(tenant, workspace, row!.author!, ormOn(c)))?.editor === true : false;
      const live = rec !== undefined && rec.status !== "completed" && rec.status !== "failed";
      if (held && editor && live) {
        await c.query("COMMIT");
        return "go";
      }
      const why = !held ? "not started: the shared agent is no longer held by this run" : !editor ? "not started: its sender is no longer an editor of the project" : "not started: its record is gone";
      const resumed = live && rec!.status !== "queued";
      if (resumed) {
        // Admitted before: its job goes here, and in the same transaction its record says the stop is owed
        // (stopRequested), so a crash before the stop below leaves it to the next finisher or recovery, which stop a
        // running shared run that asks for it (Codex r5). The stop after commit is only the fast path.
        await c.query(`DELETE FROM queue WHERE run_id=$1 AND claimed_by=$2`, [runId, claimedBy]);
        const { summarizeRun } = await import("../../foldrun-core/src/store.ts");
        type Run = Parameters<typeof summarizeRun>[0];
        const run = (typeof rec!.record === "string" ? JSON.parse(rec!.record) : rec!.record) as Run;
        run.stopRequested = true;
        run.steps[0]?.events.push({ t: new Date().toISOString(), type: "info", text: why ?? "stop owed" });
        const { runRewriteOn } = await import("./records-pg.ts");
        await runRewriteOn(c, tenant, workspace, run, summarizeRun(run), true);
      } else {
        // Never ran: its job, a queued record and its hold, together.
        await endUnstartedOn(c, tenant, workspace, runId, why ?? "not started", claimedBy);
        if (row?.busy_run === runId && row.busy_turn) {
          await c.query(`UPDATE shared_turns SET status='failed', note=$4, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='running'`, [
            tenant, workspace, row.busy_turn,
            editor || !held ? "its run could not be confirmed when a worker took it, so it did not start: nothing ran or was charged" : "its sender is no longer an editor of the project, so its run did not start: nothing ran or was charged",
          ]);
          await c.query(`UPDATE shared_agents SET busy_run=NULL, busy_turn=NULL, busy_since=NULL, updated_at=now() WHERE tenant=$1 AND workspace=$2 AND busy_run=$3`, [tenant, workspace, runId]);
        }
      }
      await c.query(`SELECT pg_notify($1, $2)`, [SHARED_CHANNEL, sharedNotifyKey(tenant, workspace)]);
      await c.query("COMMIT");
      opsError("shared_agent.claim_refused", new Error(why), { tenant, workspace, runId });
      return resumed ? "stop" : "refused";
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
  if (out === "go") return "go";
  if (out === "lost") return "refused";
  if (out === "stop") {
    await claimFault?.("committed");
    try {
      const { stopRun } = await import("./queue.ts");
      stopRun(tenant, workspace, runId, { by: "the shared agent's admission" });
    } catch (err) {
      opsError("shared_agent.claim_stop_failed", err, { tenant, workspace, runId });
    }
  }
  await kickSharedAfterRun(tenant, workspace);
  return "refused";
}

/**
 * Recovery found a shared run's record queued with no job (Codex r3): if no
 * turn holds the agent with it — its turn already settled, say by a finisher
 * that died before cleaning it — it is failed and its hold let go here, under
 * the agent row lock; a run still held by its turn is the finisher's.
 */
export async function settleLoneSharedRun(tenant: string, workspace: string, runId: string): Promise<boolean> {
  if (!db()) return false;
  return inProject(tenant, workspace, async (c, row) => {
    if (row.busy_run === runId) return false;
    const job = (await c.query(`SELECT 1 FROM queue WHERE run_id=$1 FOR UPDATE`, [runId])).rows.length > 0;
    if (job) return false;
    const rec = (await c.query<{ status: string }>(`SELECT status FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [tenant, workspace, runId])).rows[0];
    if (rec?.status !== "queued") return false;
    await endUnstartedOn(c, tenant, workspace, runId, "not started: queued with no job, and no turn holds it");
    return true;
  });
}

/**
 * Stop the turn that holds the agent, by its run (FOL-690, review r3). Under
 * the agent row lock — the lock a start holds while it writes the run's record
 * and job — so the run either exists (committed) or never will: with a record,
 * `run` (the caller stops it through the queue); with none, the turn ends
 * `stopped` and the agent is let go here, and the start's claim check then
 * refuses it, so nothing of it is made or charged. `moved`: the agent is no
 * longer held by that run.
 */
export async function stopSharedTurn(tenant: string, workspace: string, runId: string): Promise<"run" | "stopped" | "moved"> {
  return inProject(tenant, workspace, async (c, row, changed) => {
    if (row.busy_run !== runId || !row.busy_turn) return "moved";
    const made = (await c.query(`SELECT 1 FROM run_records WHERE tenant=$1 AND workspace=$2 AND run_id=$3`, [tenant, workspace, runId])).rows.length > 0;
    if (made) return "run";
    await c.query(`UPDATE shared_turns SET status='stopped', note=$4, ended_at=now() WHERE tenant=$1 AND workspace=$2 AND id=$3 AND status='running'`, [
      tenant, workspace, row.busy_turn, "stopped before its run started, so nothing ran or was charged",
    ]);
    await c.query(`UPDATE shared_agents SET busy_run=NULL, busy_turn=NULL, busy_since=NULL, updated_at=now() WHERE tenant=$1 AND workspace=$2 AND busy_run=$3`, [tenant, workspace, runId]);
    changed();
    return "stopped";
  });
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
  const out = await inProject(tenant, workspace, async (c, row, changed) => {
    const waiting = await waitingRows(c, tenant, workspace);
    if (row.busy_run && row.busy_turn) {
      const holder = (await c.query<{ author: string }>(`SELECT author FROM shared_turns WHERE id=$1`, [row.busy_turn])).rows[0];
      throw new SharedAgentBusy({ ...busyOf(row)!, author: holder?.author ?? "" }, waiting.length);
    }
    // Turns waiting are as good as running: they start on the code as it is, so nothing is published under them.
    if (waiting.length > 0) {
      const next = waiting[0]!;
      throw new SharedAgentBusy({ turn: next.id, runId: "", author: next.author, since: new Date(next.created_at).toISOString() }, waiting.length);
    }
    if (p.base !== row.revision) throw new SharedRevisionStale(row.revision);
    if (p.snapshot === row.snapshot) return { revision: row.revision, turn: null, from: null };
    // Under the snapshots' own lock (deleteSnapshots, the sweep): one deleted since the caller found it is never made current.
    await c.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, ["snapshots:" + tenant]);
    if (!(await c.query(`SELECT 1 FROM snapshots WHERE tenant=$1 AND workspace=$2 AND sha256=$3`, [tenant, workspace, p.snapshot])).rows.length) {
      const { SnapshotRefused } = await import("./snapshots.ts");
      throw new SnapshotRefused(`no snapshot ${p.snapshot.slice(0, 12)}… in ${workspace} — send the folder again`);
    }
    const next = row.revision + 1;
    const made = (
      await c.query<TurnRow>(
        `INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, base_revision, revision, after_snapshot, ended_at)
         VALUES ($1, $2, $3, 'publish', $4, $5, 'done', $6, $7, $8, now()) RETURNING *`,
        [`st-${crypto.randomUUID()}`, tenant, workspace, p.author, p.note?.slice(0, 2000) ?? null, row.revision, next, p.snapshot],
      )
    ).rows[0]!;
    await c.query(`UPDATE shared_agents SET revision=$3, snapshot=$4, updated_at=now() WHERE tenant=$1 AND workspace=$2`, [tenant, workspace, next, p.snapshot]);
    changed();
    return { revision: next, turn: turnOf(made) as SharedTurn | null, from: row.snapshot };
  });
  if (out.turn) await holdMoved(tenant, workspace, { from: out.from, to: p.snapshot });
  return { revision: out.revision, turn: out.turn };
}

/** The agent as every member sees it: revision, the turn running, the history (newest last), the turns waiting (next first). */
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
  const waiting = (await waitingRows(pool, tenant, workspace)).map(turnOf);
  const members = await sharedJoins(pool, tenant, workspace);
  if (!row) return { revision: 0, snapshot: null, busy: null, turns, waiting, members };
  const busy = busyOf(row);
  if (busy) busy.author = turns.find((t) => t.id === busy.turn)?.author ?? (await pool.query<{ author: string }>(`SELECT author FROM shared_turns WHERE id=$1`, [busy.turn])).rows[0]?.author ?? "";
  return { revision: row.revision, snapshot: row.snapshot, busy, turns, waiting, members };
}

/** The most joins a read returns, the latest; the rest stay in the table. */
export const SHARED_MEMBERS_MAX = 200;

async function sharedJoins(pool: NonNullable<ReturnType<typeof db>>, tenant: string, workspace: string): Promise<SharedMemberJoin[]> {
  const rows = (
    await pool.query<{ user_id: string; joined_at: Date }>(
      `SELECT * FROM (SELECT user_id, joined_at FROM shared_members WHERE tenant=$1 AND workspace=$2 AND joined_at IS NOT NULL
         ORDER BY joined_at DESC, user_id DESC LIMIT $3) x ORDER BY joined_at ASC, user_id ASC`,
      [tenant, workspace, SHARED_MEMBERS_MAX],
    )
  ).rows;
  return rows.map((r) => ({ author: r.user_id, joinedAt: new Date(r.joined_at).toISOString() }));
}

/** The project a look named is gone: deleted, or renamed while the look waited for the project's lock. */
export class SharedProjectGone extends Error {
  constructor(workspace: string) {
    super(`no project ${workspace}`);
  }
}

/**
 * A person reads a project's shared session (FOL-688): `seen_at` moves to now (never back), and with `join` the
 * first such read is their join, which every member is told of (the project's watchers are woken at commit).
 *
 * Under the project's shared lock, as every write to the shared session is: a delete or rename of the project holds
 * it alone and removes or moves the rows and the folder together, so `stillThere` — asked under the lock — is false
 * for a look that waited behind one, and nothing is written for a project that is gone (review: a look must not bring
 * a deleted project's rows back for a new project of the name). The join is decided by the write itself: of two
 * first entries at once, only the one whose insert set `joined_at` is the join. A join makes the project's
 * shared-agent row too, so the project is listed (and deleted) like any shared session.
 *
 * Answers when they last looked before this one (null: never) and whether this was their join. The caller has
 * checked the person may read the project.
 */
export async function markSharedSeen(
  tenant: string,
  workspace: string,
  userId: string,
  opts: { join?: boolean; stillThere?: () => boolean } = {},
): Promise<{ seenBefore: string | null; joinedAt: string | null; joined: boolean }> {
  return withClient(async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))`, [projectLockName(tenant, workspace)]);
      if (opts.stillThere && !opts.stillThere()) throw new SharedProjectGone(workspace);
      const before = (await c.query<{ seen_at: Date | null }>(`SELECT seen_at FROM shared_members WHERE tenant=$1 AND workspace=$2 AND user_id=$3`, [tenant, workspace, userId])).rows[0];
      const join = opts.join === true;
      if (join) await c.query(`INSERT INTO shared_agents (tenant, workspace) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [tenant, workspace]);
      // The look first, then the join as its own conditional write: the row lock re-checks `joined_at IS NULL`
      // after waiting on any other entry, so of two at once exactly one sets it (review r2: a time taken before the
      // wait could make two joins, or none).
      await c.query(
        `INSERT INTO shared_members (tenant, workspace, user_id, seen_at) VALUES ($1, $2, $3, clock_timestamp())
         ON CONFLICT (tenant, workspace, user_id) DO UPDATE SET seen_at = GREATEST(shared_members.seen_at, EXCLUDED.seen_at)`,
        [tenant, workspace, userId],
      );
      const joined =
        join &&
        ((await c.query(`UPDATE shared_members SET joined_at = clock_timestamp() WHERE tenant=$1 AND workspace=$2 AND user_id=$3 AND joined_at IS NULL RETURNING 1`, [tenant, workspace, userId])).rowCount ?? 0) > 0;
      const row = (await c.query<{ joined_at: Date | null }>(`SELECT joined_at FROM shared_members WHERE tenant=$1 AND workspace=$2 AND user_id=$3`, [tenant, workspace, userId])).rows[0]!;
      if (joined) await c.query(`SELECT pg_notify($1, $2)`, [SHARED_CHANNEL, sharedNotifyKey(tenant, workspace)]);
      await c.query("COMMIT");
      return {
        seenBefore: before?.seen_at ? new Date(before.seen_at).toISOString() : null,
        joinedAt: row.joined_at ? new Date(row.joined_at).toISOString() : null,
        joined,
      };
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}

/** One project's shared session as a person's overview lists it (FOL-688). */
export interface SharedOverviewRow {
  tenant: string;
  workspace: string;
  revision: number;
  /** users.id of the person running a turn now, else null. */
  busyAuthor: string | null;
  /** The newest thing that happened in it (a turn sent or ended, a revision published, someone joined). */
  lastAt: string | null;
  joinedAt: string | null;
  seenAt: string | null;
  /** What others did after `seenAt`, within the last SHARED_UNSEEN_DAYS days, each turn once, the newest SHARED_UNSEEN_MAX at most. */
  unseen: number;
  /** Who did it, the most recent first, at most five (users.id). */
  unseenBy: string[];
}

/** How far back "since you last looked" reaches for a person who never looked, and the most it counts. */
export const SHARED_UNSEEN_DAYS = 30;
export const SHARED_UNSEEN_MAX = 100;
/** The most projects one overview lists. */
export const SHARED_OVERVIEW_MAX = 200;

/**
 * The shared sessions a person can reach (FOL-688), for `GET /v1/me/shared`: in each account they are in, every
 * project with a shared session (a shared-agent row: made by a turn, a published revision or a join) that `reach`
 * lets them read, with what others did since they last looked. `reach`: per account, the projects they may read
 * (null: all of them). A person's own actions never count.
 *
 * Bounded by the indexes, not by the history (review): per project, the newest event is three index reads, and the
 * count reads only what came after the person's last look and within the last SHARED_UNSEEN_DAYS days, the newest
 * SHARED_UNSEEN_MAX rows, through `(tenant, workspace, created_at | ended_at | joined_at)`. A turn sent and ended
 * after the look counts once.
 */
export async function sharedOverview(userId: string, reach: { tenant: string; workspaces: string[] | null }[]): Promise<SharedOverviewRow[]> {
  const pool = db();
  if (!pool) throw new SharedAgentUnavailable();
  if (!reach.length) return [];
  const rows = (
    await pool.query<{
      tenant: string;
      workspace: string;
      revision: number;
      busy_author: string | null;
      last_at: Date | null;
      joined_at: Date | null;
      seen_at: Date | null;
      unseen: string;
      unseen_by: string[] | null;
    }>(
      `WITH reach AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS r(tenant text, workspaces text[])),
            projects AS (
              SELECT a.tenant, a.workspace, a.revision, a.busy_turn FROM shared_agents a JOIN reach r ON r.tenant = a.tenant
               WHERE r.workspaces IS NULL OR a.workspace = ANY(r.workspaces)
               LIMIT ${SHARED_OVERVIEW_MAX * 5})
       SELECT p.tenant, p.workspace, p.revision,
              (SELECT author FROM shared_turns WHERE id = p.busy_turn) AS busy_author,
              GREATEST(
                (SELECT max(created_at) FROM shared_turns t WHERE t.tenant = p.tenant AND t.workspace = p.workspace),
                (SELECT max(ended_at) FROM shared_turns t WHERE t.tenant = p.tenant AND t.workspace = p.workspace),
                (SELECT max(joined_at) FROM shared_members m WHERE m.tenant = p.tenant AND m.workspace = p.workspace)) AS last_at,
              me.joined_at, me.seen_at, n.unseen, n.unseen_by
         FROM projects p
         LEFT JOIN shared_members me ON me.tenant = p.tenant AND me.workspace = p.workspace AND me.user_id = $1
         CROSS JOIN LATERAL (
           WITH news AS (
             SELECT * FROM (
               SELECT t.id AS key, t.author AS who, GREATEST(t.created_at, COALESCE(t.ended_at, t.created_at)) AS at FROM shared_turns t
                WHERE t.tenant = p.tenant AND t.workspace = p.workspace AND t.status <> 'waiting' AND t.author <> $1
                  AND t.created_at > GREATEST(COALESCE(me.seen_at, '-infinity'), now() - make_interval(days => ${SHARED_UNSEEN_DAYS}))
               UNION
               SELECT t.id, t.author, GREATEST(t.created_at, t.ended_at) FROM shared_turns t
                WHERE t.tenant = p.tenant AND t.workspace = p.workspace AND t.author <> $1
                  AND t.ended_at > GREATEST(COALESCE(me.seen_at, '-infinity'), now() - make_interval(days => ${SHARED_UNSEEN_DAYS}))
               UNION
               SELECT 'join:' || m.user_id, m.user_id, m.joined_at FROM shared_members m
                WHERE m.tenant = p.tenant AND m.workspace = p.workspace AND m.user_id <> $1
                  AND m.joined_at > GREATEST(COALESCE(me.seen_at, '-infinity'), now() - make_interval(days => ${SHARED_UNSEEN_DAYS}))
             ) e ORDER BY at DESC LIMIT ${SHARED_UNSEEN_MAX})
           SELECT (SELECT count(*) FROM news) AS unseen,
                  (SELECT array_agg(who ORDER BY at DESC) FROM (SELECT who, max(at) AS at FROM news GROUP BY who ORDER BY max(at) DESC LIMIT 5) w) AS unseen_by
         ) n
        WHERE p.revision > 0 OR EXISTS (SELECT 1 FROM shared_turns t WHERE t.tenant = p.tenant AND t.workspace = p.workspace)
           OR EXISTS (SELECT 1 FROM shared_members m WHERE m.tenant = p.tenant AND m.workspace = p.workspace AND m.joined_at IS NOT NULL)
        ORDER BY last_at DESC NULLS LAST, p.tenant, p.workspace
        LIMIT ${SHARED_OVERVIEW_MAX}`,
      [userId, JSON.stringify(reach.map((r) => ({ tenant: r.tenant, workspaces: r.workspaces })))],
    )
  ).rows;
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return rows.map((r) => ({
    tenant: r.tenant,
    workspace: r.workspace,
    revision: r.revision,
    busyAuthor: r.busy_author ?? null,
    lastAt: iso(r.last_at),
    joinedAt: iso(r.joined_at),
    seenAt: iso(r.seen_at),
    unseen: Number(r.unseen) || 0,
    unseenBy: r.unseen_by ?? [],
  }));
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
 * strict reader and the secret scan of any snapshot, never refused for the
 * account's quota: the turn was paid for, FOL-646), and note it on the turn for its finish. Never throws: a tree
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
    const saved = await saveSnapshot(tenant, workspace, packSnapshot(entries).archive, new Date(), { turnEnd: true });
    // Not pinned to the run (review): it goes after the usual 7 days unless it becomes the shared code, which holds it.
    await recordSharedAfter(tenant, workspace, runId, { snapshot: saved.snapshotId });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    await recordSharedAfter(tenant, workspace, runId, { note: `the code the turn left could not be kept: ${why.slice(0, 300)} — the shared code did not move` }).catch(() => {});
  }
}

/**
 * A member as the shared agent needs them, read from the platform's people
 * (the same records and rules as the web's roleOfUser / allowedWorkspaces):
 * an editor (or above) whose project scope includes this project, and the
 * email a run's trail names them by. Null for a non-member. With `on`, read
 * in that transaction, on its connection.
 */
export async function sharedMember(tenant: string, workspace: string, userId: string, on?: Db): Promise<{ editor: boolean; email: string } | null> {
  const { expandPeople } = await import("./people.ts");
  const { roleOf, can } = await import("./permissions.ts");
  const { ownerOf } = await import("./ownership.ts");
  type Person = { id: string; tenant: string; createdAt: string; email: string; owner?: boolean; role?: string; workspaces?: string[] | null };
  let stored: unknown[];
  if (databaseEnabled()) {
    const { tenantPeopleDb } = await import("./users-db.ts");
    // The account's people only, one statement; inside the caller's transaction when it passes one (its connection,
    // after its locks).
    stored = await tenantPeopleDb(tenant, on);
  } else {
    stored = JSON.parse(memberFileContents("users")) as unknown[];
  }
  const people = expandPeople(stored as Parameters<typeof expandPeople<Person>>[0]);
  const me = people.find((u) => u.tenant === tenant && u.id === userId);
  if (!me) return null;
  const role = roleOf(people as Parameters<typeof roleOf>[0], tenant, userId);
  const scope = ownerOf(people, tenant)?.id === userId ? null : (me.workspaces ?? null);
  const editor = Boolean(role && can(role, "run:start")) && (scope === null || scope.includes(workspace));
  return { editor, email: me.email };
}

/**
 * The finisher every caller uses (the web's routes and stream, the worker):
 * runs read from the store, members from the platform's people, a demoted
 * starter's run stopped through the queue, a waiting turn started by
 * startSharedRun.
 */
export async function platformSharedFinisher(tenant: string, workspace: string): Promise<SharedFinisher> {
  const { readRun } = await import("../../foldrun-core/src/store.ts");
  const { runResult } = await import("../../foldrun-core/src/runner.ts");
  const { stopRun } = await import("./queue.ts");
  return {
    run: (runId) => {
      const run = readRun(tenant, workspace, runId);
      return run
        ? { status: run.status, answer: runResult(run), stopped: run.status === "failed" && run.stopRequested === true, stopPending: run.status === "running" && run.stopRequested === true }
        : null;
    },
    stillEditor: async (author) => (await sharedMember(tenant, workspace, author))?.editor === true,
    editorOn: async (author, on) => (await sharedMember(tenant, workspace, author, on))?.editor === true,
    stop: async (runId) => {
      try {
        stopRun(tenant, workspace, runId);
      } catch (err) {
        opsError("shared_agent.stop_failed", err, { tenant, workspace, runId });
      }
    },
    name: async (author) => (await sharedMember(tenant, workspace, author))?.email ?? "",
  };
}

/**
 * The worker, right after a shared turn's run ended: finish it and start the
 * next waiting turn now rather than at the next read. Best effort, never
 * throws: every read does the same, so a miss here only waits for one.
 */
export async function kickSharedAfterRun(tenant: string, workspace: string): Promise<void> {
  if (!db()) return;
  try {
    await finishSharedTurns(tenant, workspace, await platformSharedFinisher(tenant, workspace));
  } catch (err) {
    opsError("shared_agent.kick_failed", err, { tenant, workspace });
  }
}

/**
 * Projects whose turns wait with nothing to start them (Codex r3): a turn
 * refused for now (runs paused, the wallet empty, a plan's limit) waits with
 * no run, so no run's end will kick it, and resuming, a top-up or a plan
 * change happens in many places. The worker's periodic pass and a resume call
 * this: each such project is finished and its next turn tried, at most
 * `limit` projects a pass, the least recently TRIED first — every project
 * picked is stamped `last_kicked` as it is picked, whether anything moved or
 * not, so a pass never picks the same busy ones again before the rest
 * (Codex r4). One pass of the whole install at a time in a process: a pass
 * still running when the next is due is not overlapped. Never throws; how
 * many projects were tried.
 */
export async function kickWaitingShared(opts: { tenant?: string; limit?: number } = {}): Promise<number> {
  const pool = db();
  if (!pool) return 0;
  if (!opts.tenant) {
    if (kickPass) return 0;
    kickPass = kickWaitingOnce(pool, opts).finally(() => {
      kickPass = null;
    });
    return kickPass;
  }
  return kickWaitingOnce(pool, opts);
}

let kickPass: Promise<number> | null = null;

async function kickWaitingOnce(pool: NonNullable<ReturnType<typeof db>>, opts: { tenant?: string; limit?: number }): Promise<number> {
  try {
    const rows = (await pool.query<{ tenant: string; workspace: string }>(
      `WITH pick AS (
         SELECT a.tenant, a.workspace FROM shared_agents a
          WHERE ($1::text IS NULL OR a.tenant = $1)
            AND EXISTS (SELECT 1 FROM shared_turns w WHERE w.tenant = a.tenant AND w.workspace = a.workspace AND w.status = 'waiting')
            AND (a.busy_run IS NULL OR a.busy_since < now() - make_interval(secs => $3))
          ORDER BY a.last_kicked ASC NULLS FIRST, a.tenant, a.workspace
          LIMIT $2
          FOR UPDATE SKIP LOCKED
       )
       UPDATE shared_agents a SET last_kicked = clock_timestamp() FROM pick
        WHERE a.tenant = pick.tenant AND a.workspace = pick.workspace
       RETURNING a.tenant, a.workspace`,
      [opts.tenant ?? null, opts.limit ?? 50, SHARED_ORPHAN_MS / 1000],
    )).rows;
    for (const r of rows) await kickSharedAfterRun(r.tenant, r.workspace);
    return rows.length;
  } catch (err) {
    opsError("shared_agent.kick_waiting_failed", err, { tenant: opts.tenant ?? null });
    return 0;
  }
}

/** For tests: the claim check a shared start runs first in its transaction (queue.ts enqueueSharedRun's `within`). */
export const fenceForTests = (t: Db, tenant: string, workspace: string, s: SharedStart): Promise<void> => fenceSharedStart(t, tenant, workspace, s);
