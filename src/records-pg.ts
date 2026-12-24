// Runs, the trigger log and the storage file index, in Postgres (FOL-126, phase 2).
//
// The implementation of core's RecordsPort (core src/records.ts) for an install
// with a database. Every call is one statement, or one small transaction, asked
// through pg-sync.ts so the synchronous callers in core keep their shape.
//
//   run_records     one row per run: the whole record (events included) and the
//                   row a list reads, with `live` marking queued/running/parked
//   trigger_events  one row per firing; the newest 500 per workspace are kept
//   workspace_files one row per storage/ path; two writers of different paths
//                   never touch each other's row
//   lock_fences     the fence a short lock hands out (fenced-lock.ts)
//
// Last write wins on a run, as the file did: one process drives one run.

import { AsyncLocalStorage } from "node:async_hooks";
import type { RecordsPort } from "../../foldrun-core/src/records.ts";
import type { RunRecord, RunSummary } from "../../foldrun-core/src/store.ts";
import type { TriggerEvent } from "../../foldrun-core/src/trigger-log.ts";
import type { FileRecord } from "../../foldrun-core/src/storage.ts";
import { pgSync, pgSyncOne, RecordsTimeout, StaleFence, timeoutDefault, type Stmt, type Fenced } from "./pg-sync.ts";
import { withFencedLock } from "./fenced-lock.ts";
import { databaseEnabled, connectionConfig, guardPool, type Db } from "./db.ts";
import { sql } from "drizzle-orm";
import { Pool, type PoolClient } from "pg";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { routeOf, watchedReadRoute, routeForLifecycle, anyInDatabase } from "./records-routing.ts";
import { RUN_CHANNEL, RUN_NOTIFY_PAYLOAD_SQL } from "./run-notify.ts";

const KEEP_TRIGGER_EVENTS = 500;

/** Is this workspace served from its files? The routing every process shares
 *  (records-routing.ts) says so. Queue recovery asks it before it drops a job
 *  whose run it cannot read: when the routing cannot be read either, the
 *  answer is yes, so the job is kept. */
export function workspaceOnFiles(tenant: string, workspace: string): boolean {
  try {
    return routeOf(tenant, workspace) !== "database";
  } catch {
    return true;
  }
}

/** Does this process MOVE records into Postgres (the boot import)? A
 *  database, unless FOLDRUN_RECORDS=files. Either way, a process with a
 *  database registers the port and follows the shared routing
 *  (records-routing.ts): FOLDRUN_RECORDS=files no longer means "read the
 *  files" — a workspace another process moved is read and written as rows
 *  here too, or the two would part ways. It means "never start a move". */
export function recordsInDatabase(): boolean {
  return databaseEnabled() && process.env.FOLDRUN_RECORDS !== "files";
}

/** The lock this async context holds, if any: writes made under it carry its fence. */
const held = new AsyncLocalStorage<Fenced>();

/** The fence of the port lock this async context holds, if any — for writes
 *  outside the port that the same lock guards (run-requests.ts). */
export function heldFence(): Fenced | undefined {
  return held.getStore();
}

const one = (text: string, values: unknown[]) => pgSyncOne(text, values, { fence: held.getStore() });

function asRun(v: unknown): RunRecord {
  return v as RunRecord;
}

// Within a workspace, these columns identify the same logical row.
// Log and trigger IDs are globally unique, so all of their rows can move.
const moveKeys: Record<string, string[]> = {
  run_records: ["run_id"], run_step_state: ["run_id", "kind", "ref"], vault_scopes: [],
  workspace_docs: ["kind", "key"], run_requests: ["request"], workspace_files: ["path"],
};
function moveRows(tables: string[], tenant: string, from: string, to: string, prepared = false): void {
  if (from === to) return;
  const stmts: Stmt[] = [];
  for (const table of tables) {
    if (!prepared) {
      stmts.push({ text: `DELETE FROM ${table} WHERE tenant = $1 AND workspace = $2 AND EXISTS (SELECT 1 FROM ${table} WHERE tenant = $1 AND workspace = $3)`, values: [tenant, to, from] });
    } else if (moveKeys[table]) {
      const match = moveKeys[table].map(key => ` AND dest.${key} = src.${key}`).join("");
      stmts.push({ text: `DELETE FROM ${table} AS src WHERE tenant=$1 AND workspace=$3
        AND EXISTS (SELECT 1 FROM ${table} AS dest WHERE dest.tenant=$1 AND dest.workspace=$2${match})`, values: [tenant, to, from] });
    }
    stmts.push({ text: `UPDATE ${table} SET workspace = $2 WHERE tenant = $1 AND workspace = $3`, values: [tenant, to, from] });
  }
  pgSync(stmts, { fence: held.getStore() });
}

/** The pool of the async reads: its own, so the deadline can be set per call
 *  (SET LOCAL statement_timeout) without touching what the shared pool's
 *  other users see. Small on purpose: reads are short. */
let readPool: Pool | null = null;

/** How many connections the async-read pool keeps. This pool is POOLED
 *  (connectionConfig() = FOLDRUN_DATABASE_URL, the pooler when one is in
 *  front), so its size costs the database nothing behind a pooler and may be
 *  larger than the direct pools. It takes its own env, FOLDRUN_RECORDS_READ_POOL,
 *  so the hot read path is sized apart from the DIRECT sync bridge
 *  (pg-sync.ts, FOLDRUN_RECORDS_POOL): one knob sizing both once starved the
 *  reads to a single connection in production, where RECORDS_POOL was set to 1
 *  to protect the direct budget (FOL-478, 28 Nov 2026 outage). Falls back to
 *  FOLDRUN_RECORDS_POOL, then 4, so unset behaviour is unchanged. */
export function recordsReadPoolSize(): number {
  return Number(process.env.FOLDRUN_RECORDS_READ_POOL || process.env.FOLDRUN_RECORDS_POOL) || 4;
}

function reads(): Pool {
  if (!readPool) {
    readPool = new Pool({
      ...connectionConfig(),
      max: recordsReadPoolSize(),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: timeoutDefault(),
      // No `statement_timeout` here (FOL-478): as a startup parameter it is a
      // session setting, which a transaction pooler refuses or drops. Each
      // call sets it with SET LOCAL inside its own transaction (ask, write).
      query_timeout: timeoutDefault() + 1_500,
    });
    guardPool(readPool);
  }
  return readPool;
}

function fileRecord(x: Record<string, unknown>): FileRecord {
  return {
    path: x.path as string,
    sha: x.sha as string,
    size: Number(x.size),
    mime: x.mime as string,
    updatedAt: (x.updated_at as Date).toISOString(),
    by: x.by as string,
    ...(x.secret ? { secret: x.secret as string } : {}),
  };
}

// The predicate and expression match workspace_files_api_id_idx.
export const FILE_RECORDS_FOR_IDS = `SELECT path, sha, size, mime, updated_at, "by", secret FROM workspace_files
  WHERE tenant = $1 AND workspace = $2 AND path LIKE 'api-files/%'
    AND split_part(path, '/', 2) = ANY($3::text[])`;

// Include pool checkout in the caller's deadline. Release a late checkout
// unused, and close a connection with an outstanding read when aborted.
function readFileRecords(tenant: string, workspace: string, ids: string[], signal: AbortSignal): Promise<FileRecord[]> {
  signal.throwIfAborted();
  const pool = reads();
  return new Promise((resolve, reject) => {
    let active: PoolClient | undefined;
    const fail = (err: unknown) => {
      active?.release(true);
      active = undefined;
      reject(err);
    };
    const stop = () => fail(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    pool.connect().then(async client => {
      if (signal.aborted) return client.release();
      active = client;
      const result = await queryWithDeadline(
        client,
        FILE_RECORDS_FOR_IDS,
        [tenant, workspace, ids],
      );
      resolve(result.rows.map(fileRecord));
    }).catch(fail).finally(() => {
      signal.removeEventListener("abort", stop);
      active?.release();
    });
  });
}

/** Close the async reads' pool (tests, shutdown). */
export async function closeRecordsReads(): Promise<void> {
  const p = readPool;
  readPool = null;
  await p?.end().catch(() => {});
}

/** The server's own deadline for one call: SET LOCAL, so it lives and dies with
 *  the transaction and nothing is left on a connection a pooler lends on. */
function setDeadline(): string {
  return `SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutDefault()))}`;
}

/** One statement with the server's deadline: BEGIN and SET LOCAL in one trip,
 *  the statement, COMMIT. */
async function queryWithDeadline(c: PoolClient, text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
  await c.query(`BEGIN; ${setDeadline()}`);
  try {
    const r = await c.query(text, values);
    // A COMMIT whose answer never came may have applied: said so on the
    // error, so the caller is told to read it back (Codex r9).
    await c.query("COMMIT").catch((e: unknown) => {
      if (e && typeof e === "object") Object.assign(e, { atCommit: true });
      throw e;
    });
    return r;
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function readWithDeadline(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
  const c = await reads().connect();
  try {
    return await queryWithDeadline(c, text, values);
  } finally {
    c.release();
  }
}

/** One read, the event loop free while it waits (the async half of the
 *  port). The server cancels the statement at the deadline and the client
 *  stops waiting a moment after; either is a RecordsTimeout, named in the ops
 *  log like the bridge's. */
async function ask(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
  if (!databaseEnabled()) throw new Error("no database");
  try {
    return await readWithDeadline(text, values);
  } catch (err) {
    const m = err instanceof Error ? err.message : "";
    if (/statement timeout|Query read timeout|timeout exceeded when trying to connect/i.test(m)) {
      const t = new RecordsTimeout(timeoutDefault(), (err as { atCommit?: unknown }).atCommit === true ? "unknown" : "not-applied");
      opsError("db.records_timeout", t, { ms: t.ms, op: (text.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z]/g, "") || "query" });
      throw t;
    }
    throw err;
  }
}

/** A write off the bridge (the async half of the port). Same statement and same
 *  deadline as pgSync's: the server cancels it at the deadline, so a write the
 *  caller gave up on cannot commit later. Under a lock (`held`) it runs in a
 *  transaction that first checks the lock's fence, exactly as the bridge does:
 *  a holder that was taken over while stalled is refused. */
async function write(text: string, values: unknown[]): Promise<void> {
  const fence = held.getStore();
  if (!fence) {
    await ask(text, values);
    return;
  }
  if (!databaseEnabled()) throw new Error("no database");
  let c;
  try {
    c = await reads().connect();
  } catch (err) {
    if (/timeout exceeded when trying to connect/i.test(err instanceof Error ? err.message : "")) throw new RecordsTimeout(timeoutDefault());
    throw err;
  }
  try {
    await c.query(`BEGIN; ${setDeadline()}`);
    try {
      const f = await c.query("SELECT token FROM lock_fences WHERE name = $1 FOR SHARE", [fence.name]);
      if (!f.rows[0] || Number(f.rows[0].token) !== fence.token) throw new StaleFence(fence.name);
      await c.query(text, values);
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } catch (err) {
    const m = err instanceof Error ? err.message : "";
    if (/statement timeout|Query read timeout/i.test(m)) {
      const t = new RecordsTimeout(timeoutDefault());
      opsError("db.records_timeout", t, { ms: t.ms, op: "insert" });
      throw t;
    }
    throw err;
  } finally {
    c.release();
  }
}

/**
 * A rename's routing (core renameWorkspace calls workspaceMove AFTER the
 * folder moved, and puts it back if this throws). Both names must route the
 * same way: a workspace on files renamed onto a name in the database would
 * have its files out of sight, and one in the database renamed onto a name
 * still on files would need that name switched while other processes may
 * still answer `files` for it — a switch only the import's barrier makes
 * safely. So until the move has reached both, such a rename is refused. The
 * old name's row stays either way: core moves the storage index after this
 * and asks the old name where it is. Its `legacy` mark goes with the rows.
 */
function moveRouting(tenant: string, from: string, to: string, checkOnly = false): void {
  if (from === to) return;
  const a = routeForLifecycle(tenant, from);
  const b = routeForLifecycle(tenant, to);
  if (a === b) {
    // Rows of an earlier release travel with the name (moveRows): so does
    // the mark that keeps a move from deleting them for having no file.
    if (!checkOnly && a === "files") {
      pgSync(
        [
          {
            text: `INSERT INTO records_routing (tenant, workspace, state, legacy)
                   SELECT $1, $3, 'files', true WHERE EXISTS (SELECT 1 FROM records_routing WHERE tenant = $1 AND workspace = $2 AND legacy)
                   ON CONFLICT (tenant, workspace) DO UPDATE SET legacy = true WHERE records_routing.state = 'files'`,
            values: [tenant, from, to],
          },
        ],
        { fence: held.getStore() },
      );
    }
    return;
  }
  throw new Error(
    a === "files"
      ? `the records of ${from} are still on files and ${to} keeps its records in the database — rename it once the import has moved ${from}`
      : `${to} still keeps its records on files and ${from} keeps them in the database — rename it once the import has moved the rest`,
  );
}

// The write also announces itself (run-notify.ts): every copy of the platform
// watching this run (a live run page) is woken on commit instead of polling.
// Same statement, so a rolled-back write announces nothing.
const RUN_UPSERT = `WITH up AS (
         INSERT INTO run_records (tenant, workspace, run_id, flow, status, live, started_at, finished_at, summary, record, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, clock_timestamp())
         ON CONFLICT (tenant, workspace, run_id) DO UPDATE SET
           flow = EXCLUDED.flow, status = EXCLUDED.status, live = EXCLUDED.live,
           started_at = EXCLUDED.started_at, finished_at = EXCLUDED.finished_at,
           summary = EXCLUDED.summary, record = EXCLUDED.record, updated_at = clock_timestamp()
         RETURNING tenant, workspace, run_id)
       SELECT pg_notify('${RUN_CHANNEL}', ${RUN_NOTIFY_PAYLOAD_SQL}) FROM up`;
// The run driver's fenced write (core writeRun's unlessEnded): the same
// upsert, but a stored run that has ended is left as it is — no row comes
// back, nothing is announced. The check is the update's own WHERE, so no
// write can end the run between the check and this one.
const RUN_UPSERT_UNLESS_ENDED = RUN_UPSERT.replace(
  "updated_at = clock_timestamp()\n         RETURNING",
  "updated_at = clock_timestamp()\n         WHERE run_records.status NOT IN ('completed', 'failed')\n         RETURNING",
);
if (RUN_UPSERT_UNLESS_ENDED === RUN_UPSERT) throw new Error("records-pg: the fenced run upsert was not built");
// The run driver's claimed write (core writeRun's claim): written only while
// the queue row of the run is still claimed by this drive's own claim token
// ($11) — a driver stalled past the stale window, whose run another worker
// has claimed since, is refused while the run is still live. $12: and only
// while the stored run has not ended. No FOR SHARE on the queue row: this
// write runs on the sync bridge, and a transaction of the same process that
// holds that row (the shared-agent finisher) would wait on the blocked
// thread until the records timeout. The window it leaves is one write: a
// write begun just before the next driver's claim commits still lands, and
// that driver's first save, at its start, writes over it.
const RUN_UPSERT_CLAIMED = `WITH held AS (
         SELECT 1 FROM queue WHERE run_id = $3 AND claimed_by = $11),
       up AS (
         INSERT INTO run_records (tenant, workspace, run_id, flow, status, live, started_at, finished_at, summary, record, updated_at)
         SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::boolean, $7::text, $8::text, $9::jsonb, $10::jsonb, clock_timestamp() FROM held
         ON CONFLICT (tenant, workspace, run_id) DO UPDATE SET
           flow = EXCLUDED.flow, status = EXCLUDED.status, live = EXCLUDED.live,
           started_at = EXCLUDED.started_at, finished_at = EXCLUDED.finished_at,
           summary = EXCLUDED.summary, record = EXCLUDED.record, updated_at = clock_timestamp()
         WHERE NOT $12::boolean OR run_records.status NOT IN ('completed', 'failed')
         RETURNING tenant, workspace, run_id)
       SELECT pg_notify('${RUN_CHANNEL}', ${RUN_NOTIFY_PAYLOAD_SQL}) FROM up`;
const runValues = (tenant: string, workspace: string, run: RunRecord, summary: RunSummary, live: boolean) => [
  tenant, workspace, run.id, run.flow ?? null, run.status, live, run.startedAt, run.finishedAt ?? null, JSON.stringify(summary), JSON.stringify(run),
];

/**
 * A run's FIRST record, written in the caller's transaction (FOL-690): one
 * transaction makes a shared-agent turn's record, its job, its hold and its
 * pin together, so either all exist or none. Insert only: a record already
 * under the id throws (nothing is overwritten). Announced at commit, as every
 * run write is.
 */
export async function runInsertOn(t: Db, tenant: string, workspace: string, run: RunRecord, summary: RunSummary, live: boolean): Promise<void> {
  const r = await t.execute(sql`WITH up AS (
         INSERT INTO run_records (tenant, workspace, run_id, flow, status, live, started_at, finished_at, summary, record, updated_at)
         VALUES (${tenant}, ${workspace}, ${run.id}, ${run.flow ?? null}, ${run.status}, ${live}, ${run.startedAt}, ${run.finishedAt ?? null}, ${JSON.stringify(summary)}::jsonb, ${JSON.stringify(run)}::jsonb, clock_timestamp())
         ON CONFLICT (tenant, workspace, run_id) DO NOTHING
         RETURNING tenant, workspace, run_id)
       SELECT pg_notify(${RUN_CHANNEL}, md5(up.tenant || '/' || up.workspace || '/' || up.run_id)) FROM up`);
  if (r.rows.length !== 1) throw new Error(`a run ${run.id} is already recorded in ${workspace}`);
}

/**
 * A run's record written again on a connection the caller holds, in its
 * transaction (FOL-690: a shared run that never ran is failed with its turn,
 * its job and its hold under the agent row lock). Announced at commit.
 */
export async function runRewriteOn(c: { query: (text: string, values: unknown[]) => Promise<unknown> }, tenant: string, workspace: string, run: RunRecord, summary: RunSummary, live: boolean): Promise<void> {
  await c.query(RUN_UPSERT, runValues(tenant, workspace, run, summary, live));
}

const DOC_UPSERT = `INSERT INTO workspace_docs (tenant, workspace, kind, key, data) VALUES ($1, $2, $3, $4, $5::jsonb)
  ON CONFLICT (tenant, workspace, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;

/** A workspace's small state as rows (core DocsPort). Each call is one
 *  statement (or one transaction), so two pods never lose each other's write. */
function pgDocs(): NonNullable<RecordsPort["docs"]> {
  return {
    get(tenant, workspace, kind, key) {
      const r = pgSyncOne("SELECT data FROM workspace_docs WHERE tenant = $1 AND workspace = $2 AND kind = $3 AND key = $4", [tenant, workspace, kind, key]);
      return r.rows[0] ? r.rows[0].data : undefined;
    },
    put(tenant, workspace, kind, key, data) {
      one(DOC_UPSERT, [tenant, workspace, kind, key, JSON.stringify(data)]);
    },
    merge(tenant, workspace, kind, key, patch) {
      one(
        `INSERT INTO workspace_docs (tenant, workspace, kind, key, data) VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (tenant, workspace, kind, key) DO UPDATE SET data = workspace_docs.data || EXCLUDED.data, updated_at = now()`,
        [tenant, workspace, kind, key, JSON.stringify(patch)],
      );
    },
    raise(tenant, workspace, kind, key, field, atLeast, patch) {
      // The row lock of the upsert makes the read of the old value and the
      // write of the new one a single step for every caller.
      const r = one(
        `INSERT INTO workspace_docs (tenant, workspace, kind, key, data)
         VALUES ($1, $2, $3, $4, $5::jsonb || jsonb_build_object($6::text, greatest(1, $7::bigint)))
         ON CONFLICT (tenant, workspace, kind, key) DO UPDATE SET
           data = workspace_docs.data || $5::jsonb || jsonb_build_object($6::text, greatest(coalesce((workspace_docs.data ->> $6)::bigint, 0) + 1, $7::bigint)),
           updated_at = now()
         RETURNING (data ->> $6)::bigint AS n`,
        [tenant, workspace, kind, key, JSON.stringify(patch), field, atLeast],
      );
      return Number(r.rows[0].n);
    },
    claim(tenant, workspace, kind, key, data, staleMs) {
      const r = one(
        `INSERT INTO workspace_docs (tenant, workspace, kind, key, data) VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (tenant, workspace, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
           WHERE workspace_docs.updated_at < now() - ($6::bigint * interval '1 millisecond')
         RETURNING 1 AS took`,
        [tenant, workspace, kind, key, JSON.stringify(data), staleMs],
      );
      return r.rows.length > 0;
    },
    drop(tenant, workspace, kind, key) {
      if (key === null) one("DELETE FROM workspace_docs WHERE tenant = $1 AND workspace = $2 AND kind = $3", [tenant, workspace, kind]);
      else one("DELETE FROM workspace_docs WHERE tenant = $1 AND workspace = $2 AND kind = $3 AND key = $4", [tenant, workspace, kind, key]);
    },
    dropPrefix(tenant, workspace, kind, prefix) {
      // starts_with, not LIKE: a key may hold % or _.
      one("DELETE FROM workspace_docs WHERE tenant = $1 AND workspace = $2 AND kind = $3 AND starts_with(key, $4)", [tenant, workspace, kind, prefix]);
    },
    list(tenant, workspace, kind) {
      const r = pgSyncOne("SELECT key, data FROM workspace_docs WHERE tenant = $1 AND workspace = $2 AND kind = $3 ORDER BY key COLLATE \"C\"", [tenant, workspace, kind]);
      return r.rows.map((x) => ({ key: x.key as string, data: x.data }));
    },
    append(tenant, workspace, kind, data, keep) {
      const stmts: Stmt[] = [{ text: "INSERT INTO workspace_logs (tenant, workspace, kind, data) VALUES ($1, $2, $3, $4::jsonb)", values: [tenant, workspace, kind, JSON.stringify(data)] }];
      if (keep > 0) {
        stmts.push({
          text: `DELETE FROM workspace_logs WHERE tenant = $1 AND workspace = $2 AND kind = $3
                 AND id < (SELECT id FROM workspace_logs WHERE tenant = $1 AND workspace = $2 AND kind = $3 ORDER BY id DESC OFFSET $4 LIMIT 1)`,
          values: [tenant, workspace, kind, keep - 1],
        });
      }
      pgSync(stmts, { fence: held.getStore() });
    },
    // ORDER BY the column, not the selected id::text alias: a bare `id` sorts the text ("9" > "20").
    tail(tenant, workspace, kind, limit) {
      const r = pgSyncOne("SELECT id::text AS id, data FROM workspace_logs WHERE tenant = $1 AND workspace = $2 AND kind = $3 ORDER BY workspace_logs.id DESC LIMIT $4", [tenant, workspace, kind, limit]);
      return r.rows.map((x) => ({ id: x.id as string, data: x.data }));
    },
    replace(tenant, workspace, kind, id, data) {
      one("UPDATE workspace_logs SET data = $5::jsonb WHERE tenant = $1 AND workspace = $2 AND kind = $3 AND id = $4::bigint", [tenant, workspace, kind, id, JSON.stringify(data)]);
    },
    prune(tenant, workspace, kind, ids) {
      if (!ids.length) return;
      one("DELETE FROM workspace_logs WHERE tenant = $1 AND workspace = $2 AND kind = $3 AND id = ANY($4::bigint[])", [tenant, workspace, kind, ids]);
    },
  };
}

/** The port. `routed: false` (tests of the port itself) puts every workspace
 *  in the database; otherwise the shared routing decides, and a call that
 *  cannot learn it throws rather than guess (records-routing.ts). */
/** How many of a project's newest conversation runs the conversation list picks from (FOL-236). */
const SESSIONS_SCAN = () => Number(process.env.FOLDRUN_SESSIONS_SCAN) || 5000;
/** A conversation's turns are counted up to this many (FOL-236): the list says no more than that. */
export const SESSIONS_TURNS_MAX = 10000;
const turnsMax = () => Number(process.env.FOLDRUN_SESSIONS_TURNS_MAX) || SESSIONS_TURNS_MAX;
/** How many conversations the list's fallback looks at, past the window (FOL-236). */
const SESSIONS_KEYS = () => Number(process.env.FOLDRUN_SESSIONS_KEYS) || 20000;

export function pgRecords(opts: { routed?: boolean; stepStateOn?: () => boolean; callsStoreOn?: () => boolean; docsOn?: () => boolean } = {}): RecordsPort {
  const routed = opts.routed !== false;
  return {
    stepStateOn: opts.stepStateOn ?? (() => false),
    callsStoreOn: opts.callsStoreOn ?? (() => false),
    docsOn: opts.docsOn ?? (() => false),
    docs: pgDocs(),
    onFiles: (tenant, workspace) => routed && routeOf(tenant, workspace) !== "database",
    // The hot reads, off the bridge: one run, the list, the live runs.
    async: {
      async fileRecordsForIds(tenant, workspace, ids, signal) {
        if (routed && watchedReadRoute(tenant, workspace) === "files") return null;
        return readFileRecords(tenant, workspace, ids, signal);
      },
      async runGet(tenant, workspace, id) {
        const r = await ask("SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 AND run_id = $3", [tenant, workspace, id]);
        return r.rows[0] ? asRun(r.rows[0].record) : null;
      },
      async runSummaries(tenant, workspace) {
        const r = await ask("SELECT summary FROM run_records WHERE tenant = $1 AND workspace = $2 ORDER BY started_at DESC, run_id DESC", [tenant, workspace]);
        return r.rows.map((x) => x.summary as RunSummary);
      },
      async runLive(tenant, workspace) {
        const r = await ask("SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 AND live ORDER BY started_at DESC, run_id DESC", [tenant, workspace]);
        return r.rows.map((x) => asRun(x.record));
      },
      async runPut(tenant, workspace, run, summary, live) {
        await write(RUN_UPSERT, runValues(tenant, workspace, run, summary, live));
      },
      async stepGet(tenant, workspace, runId, kind, ref) {
        const r = await ask("SELECT data FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND kind = $4 AND ref = $5", [tenant, workspace, runId, kind, ref]);
        return r.rows[0] ? r.rows[0].data : undefined;
      },
      async stepPut(tenant, workspace, runId, kind, ref, data) {
        await write(
          `INSERT INTO run_step_state (tenant, workspace, run_id, kind, ref, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (tenant, workspace, run_id, kind, ref) DO UPDATE SET data = EXCLUDED.data, created_at = now()`,
          [tenant, workspace, runId, kind, ref, JSON.stringify(data)],
        );
      },
      // FOL-669: a run with the stamp it was read at (microseconds of its
      // last write, as runStamp), and a write only while it is still there.
      async runGetStamped(tenant, workspace, id) {
        const r = await ask("SELECT record, (extract(epoch from updated_at) * 1000000)::bigint AS us FROM run_records WHERE tenant = $1 AND workspace = $2 AND run_id = $3", [tenant, workspace, id]);
        return r.rows[0] ? { run: asRun(r.rows[0].record), stamp: String(r.rows[0].us) } : null;
      },
      async runPutIf(tenant, workspace, run, summary, live, stamp) {
        const r = await ask(
          `WITH up AS (
             UPDATE run_records SET flow = $4, status = $5, live = $6, started_at = $7, finished_at = $8,
               summary = $9::jsonb, record = $10::jsonb, updated_at = clock_timestamp()
             WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND (extract(epoch from updated_at) * 1000000)::bigint = $11::bigint
             RETURNING tenant, workspace, run_id)
           SELECT pg_notify('${RUN_CHANNEL}', ${RUN_NOTIFY_PAYLOAD_SQL}) FROM up`,
          [...runValues(tenant, workspace, run, summary, live), stamp],
        );
        return r.rows.length === 1;
      },
      // FOL-669: one winner per key across every process — a budget gate's
      // one answer. Inserted only when absent; what is stored after is returned.
      async stepClaim(tenant, workspace, runId, kind, ref, data) {
        const ins = await ask(
          `INSERT INTO run_step_state (tenant, workspace, run_id, kind, ref, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (tenant, workspace, run_id, kind, ref) DO NOTHING RETURNING data`,
          [tenant, workspace, runId, kind, ref, JSON.stringify(data)],
        );
        if (ins.rows[0]) return ins.rows[0].data;
        const r = await ask("SELECT data FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND kind = $4 AND ref = $5", [tenant, workspace, runId, kind, ref]);
        return r.rows[0] ? r.rows[0].data : undefined;
      },
      async stepRuns(tenant, workspace, kind) {
        const r = await ask("SELECT DISTINCT run_id FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND kind = $3", [tenant, workspace, kind]);
        return r.rows.map((x) => String(x.run_id));
      },
      async stepList(tenant, workspace, runId, kind) {
        const r = await ask("SELECT ref, data FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND kind = $4 ORDER BY ref", [tenant, workspace, runId, kind]);
        return r.rows.map((x) => ({ ref: x.ref as string, data: x.data }));
      },
      async stepDrop(tenant, workspace, runId, kind, ref) {
        await write(
          ref === null
            ? "DELETE FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND kind = $4"
            : "DELETE FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND kind = $4 AND ref = $5",
          ref === null ? [tenant, workspace, runId, kind] : [tenant, workspace, runId, kind, ref],
        );
      },
    },
    runPut(tenant, workspace, run, summary, live) {
      one(RUN_UPSERT, runValues(tenant, workspace, run, summary, live));
    },
    runPutUnlessEnded(tenant, workspace, run, summary, live) {
      return one(RUN_UPSERT_UNLESS_ENDED, runValues(tenant, workspace, run, summary, live)).rows.length === 1;
    },
    runPutClaimed(tenant, workspace, run, summary, live, claim, unlessEnded) {
      return one(RUN_UPSERT_CLAIMED, [...runValues(tenant, workspace, run, summary, live), claim, unlessEnded]).rows.length === 1;
    },
    runGet(tenant, workspace, id) {
      const r = pgSyncOne("SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 AND run_id = $3", [tenant, workspace, id]);
      return r.rows[0] ? asRun(r.rows[0].record) : null;
    },
    runDelete(tenant, workspace, id, opts) {
      // The run's step state first, the record last: a failed delete leaves the run to retry.
      one("DELETE FROM run_step_state WHERE tenant = $1 AND workspace = $2 AND run_id = $3", [tenant, workspace, id]);
      // FOL-482: a request id that named this run is marked made in the same
      // transaction as the record goes, so a retry under it is told the run
      // is gone (410) even when the start that made it died before marking
      // it — never read as a start that stopped and made again. A run the
      // queue takes back before queueing it (`undone`) frees its request id
      // in that same transaction instead, so a retry starts.
      const [, gone] = pgSync(
        [
          opts?.undone
            ? { text: "DELETE FROM run_requests WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND NOT made", values: [tenant, workspace, id] }
            : { text: "UPDATE run_requests SET made = true WHERE tenant = $1 AND workspace = $2 AND run_id = $3 AND NOT made", values: [tenant, workspace, id] },
          { text: "DELETE FROM run_records WHERE tenant = $1 AND workspace = $2 AND run_id = $3", values: [tenant, workspace, id] },
          // The session messages it carried stay used (FOL-467): without this the hourly upkeep, finding no record, would
          // take them for a start that never made its run. An undone run never carried them: they are freed.
          ...(opts?.undone ? [] : [{ text: "UPDATE session_messages SET claim_token = NULL WHERE tenant = $1 AND workspace = $2 AND claimed_run = $3 AND claim_token IS NOT NULL", values: [tenant, workspace, id] }]),
        ],
        { fence: held.getStore() },
      );
      return gone.rowCount > 0;
    },
    runSummaries(tenant, workspace) {
      const r = pgSyncOne("SELECT summary FROM run_records WHERE tenant = $1 AND workspace = $2 ORDER BY started_at DESC, run_id DESC", [tenant, workspace]);
      return r.rows.map((x) => x.summary as RunSummary);
    },
    runLive(tenant, workspace) {
      const r = pgSyncOne("SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 AND live ORDER BY started_at DESC, run_id DESC", [tenant, workspace]);
      return r.rows.map((x) => asRun(x.record));
    },
    runCount(tenant, workspace) {
      const r = pgSyncOne("SELECT count(*) AS n FROM run_records WHERE tenant = $1 AND workspace = $2", [tenant, workspace]);
      return Number(r.rows[0].n);
    },
    runCounts(tenant) {
      // Nothing of this account is in the database: the list counts files.
      if (routed && !anyInDatabase(tenant)) return {};
      const r = pgSyncOne("SELECT workspace, count(*) AS n FROM run_records WHERE tenant = $1 GROUP BY workspace", [tenant]);
      return Object.fromEntries(r.rows.map((x) => [x.workspace as string, Number(x.n)]));
    },
    runAll(tenant, workspace) {
      const r = pgSyncOne("SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 ORDER BY started_at DESC, run_id DESC", [tenant, workspace]);
      return r.rows.map((x) => asRun(x.record));
    },
    runRecent(tenant, workspace, flow, limit, stableIdentity) {
      const column = stableIdentity ? "coalesce(summary->>'flowIdentity', flow)" : "flow";
      const r = pgSyncOne(`SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 AND ${column} = $3 ORDER BY started_at DESC, run_id DESC LIMIT $4`, [tenant, workspace, flow, limit]);
      return r.rows.map((x) => asRun(x.record));
    },
    runsSince(tenant, workspace, sinceMs) {
      const r = pgSyncOne("SELECT record FROM run_records WHERE tenant = $1 AND workspace = $2 AND started_at >= $3 ORDER BY started_at DESC, run_id DESC", [tenant, workspace, new Date(sinceMs).toISOString()]);
      return r.rows.map((x) => asRun(x.record));
    },
    runsInContext(tenant, workspace, key, before, test, limit) {
      // FOL-162: one conversation's earlier turns, on run_records_context_idx.
      // The cutoff is the asking run's startedAt: started before it AND
      // finished no later — so every step of that run reads the same turns.
      // Only for a block without conversationWindow; a block reads that.
      const r = pgSyncOne(
        `SELECT record FROM run_records
          WHERE tenant = $1 AND workspace = $2 AND (summary -> 'context' ->> 'key') = $3
            AND status IN ('completed', 'failed') AND started_at < $4 AND finished_at IS NOT NULL AND finished_at <= $4
            AND COALESCE((summary ->> 'test')::boolean, false) = $5
          ORDER BY started_at DESC, run_id DESC LIMIT $6`,
        [tenant, workspace, key, before, test, limit],
      );
      return r.rows.map((x) => asRun(x.record));
    },
    conversationWindow: {
      checkpoint(tenant, workspace, key, cutoff, test, skip = []) {
        // The newest checkpoint within the cutoff: one lookup on
        // run_records_checkpoint_idx (partial: only runs whose summary says
        // `checkpoint`), newest first, the newest three.
        const r = pgSyncOne(
          `SELECT record FROM run_records
            WHERE tenant = $1 AND workspace = $2 AND (summary -> 'context' ->> 'key') = $3
              AND (summary ->> 'checkpoint') = 'true'
              AND started_at < $4 AND finished_at IS NOT NULL AND finished_at <= $4
              AND COALESCE((summary ->> 'test')::boolean, false) = $5
              AND run_id <> ALL($6::text[])
            ORDER BY started_at DESC, run_id DESC LIMIT 3`,
          [tenant, workspace, key, cutoff, test, [...skip]],
        );
        // A row whose record is gone (null) is passed over for the next newest.
        const hit = r.rows.find((x) => x.record && typeof x.record === "object");
        return hit ? asRun(hit.record) : null;
      },
      turns(tenant, workspace, key, cutoff, test, after, exclude, limit) {
        // The turns the checkpoint does not cover — finished after its start less the margin
        // and not in its `seen`, within the cutoff — in ONE statement: the matching ids are found
        // once (never the records), counted, and the newest `limit` of them
        // read whole. `after` null: no checkpoint, every turn.
        const r = pgSyncOne(
          `WITH m AS (
             SELECT run_id, started_at FROM run_records
              WHERE tenant = $1 AND workspace = $2 AND (summary -> 'context' ->> 'key') = $3
                AND NOT COALESCE((summary -> 'context' ->> 'compaction')::boolean, false)
                AND status IN ('completed', 'failed') AND started_at < $4 AND finished_at IS NOT NULL AND finished_at <= $4
                AND ($6::text IS NULL OR finished_at > $6::text)
                AND run_id <> ALL($7::text[])
                AND COALESCE((summary ->> 'test')::boolean, false) = $5
           ), c AS (SELECT count(*)::int AS n FROM m)
           SELECT r.record, c.n FROM (SELECT run_id, started_at FROM m ORDER BY started_at DESC, run_id DESC LIMIT $8) p
             JOIN run_records r ON r.tenant = $1 AND r.workspace = $2 AND r.run_id = p.run_id
             CROSS JOIN c
            ORDER BY p.started_at DESC, p.run_id DESC`,
          [tenant, workspace, key, cutoff, test, after, [...exclude], limit],
        );
        return { runs: r.rows.map((x) => asRun(x.record)), total: r.rows[0] ? Number(r.rows[0].n) : 0 };
      },
    },
    sessionsOf(tenant, workspace, limit) {
      // FOL-236: a project's conversations — the runs that carry a context key,
      // the last turn of each and how many there were. Test runs and an outside
      // agent's (A2A) conversations are not listed. Bounded however long the
      // project's history (Codex), in three small steps:
      //  1. the conversations (keys) are picked by their newest run of any kind
      //     — a checkpoint is activity — from the newest SESSIONS_SCAN runs that
      //     carry one (run_records_list_idx);
      //  2. each picked key's headline is its last ORDINARY turn (a checkpoint
      //     is background work), a lookup of its own on run_records_context_idx;
      //  3. only those are counted (the same index).
      // The file backend orders the same (conversation.ts sessionsFromSummaries).
      type Picked = { key: string; at: string; id: string };
      const after = (a: Picked, b: Picked) => (`${a.at}\u0000${a.id}` > `${b.at}\u0000${b.id}` ? -1 : 1);
      const pick = (rows: Array<Record<string, unknown>>): Picked[] => rows.map((x) => ({ key: x.key as string, at: x.started_at as string, id: x.run_id as string }));
      const byKey = new Map<string, Picked>();
      for (const p of pick(
        pgSyncOne(
          `SELECT key, started_at, run_id FROM (
             SELECT DISTINCT ON (key) key, started_at, run_id FROM (
               SELECT (summary -> 'context' ->> 'key') AS key, started_at, run_id FROM run_records
                WHERE tenant = $1 AND workspace = $2 AND (summary -> 'context' ->> 'key') IS NOT NULL
                  AND COALESCE((summary -> 'context' ->> 'a2a')::boolean, false) = false
                  AND COALESCE((summary ->> 'test')::boolean, false) = false
                ORDER BY started_at DESC, run_id DESC LIMIT $4) recent
              ORDER BY key, started_at DESC, run_id DESC) k
            ORDER BY started_at DESC, run_id DESC LIMIT $3`,
          [tenant, workspace, limit, SESSIONS_SCAN()],
        ).rows,
      )) byKey.set(p.key, p);
      // Fewer than asked: an older conversation may lie beyond the window (Codex). Then each conversation's
      // key is found by skipping along run_records_context_idx (one probe per conversation, however many
      // runs each has), and its newest run read by the same index: the cost follows the number of
      // conversations, not of runs. At most SESSIONS_KEYS conversations are looked at.
      if (byKey.size < limit) {
        const more = pick(
          pgSyncOne(
            `WITH RECURSIVE k(key, n) AS (
               (SELECT (summary -> 'context' ->> 'key'), 1 FROM run_records
                 WHERE tenant = $1 AND workspace = $2 AND (summary -> 'context' ->> 'key') IS NOT NULL
                 ORDER BY (summary -> 'context' ->> 'key') LIMIT 1)
               UNION ALL
               SELECT (SELECT (r.summary -> 'context' ->> 'key') FROM run_records r
                        WHERE r.tenant = $1 AND r.workspace = $2 AND (r.summary -> 'context' ->> 'key') > k.key
                        ORDER BY (r.summary -> 'context' ->> 'key') LIMIT 1), k.n + 1
                 FROM k WHERE k.key IS NOT NULL AND k.n < $4
             )
             SELECT k.key, newest.started_at, newest.run_id FROM k
             CROSS JOIN LATERAL (
               SELECT started_at, run_id FROM run_records r
                WHERE r.tenant = $1 AND r.workspace = $2 AND (r.summary -> 'context' ->> 'key') = k.key
                  AND COALESCE((r.summary -> 'context' ->> 'a2a')::boolean, false) = false
                  AND COALESCE((r.summary ->> 'test')::boolean, false) = false
                ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1
             ) newest
             WHERE k.key IS NOT NULL
             ORDER BY newest.started_at DESC, newest.run_id DESC LIMIT $3`,
            [tenant, workspace, limit, SESSIONS_KEYS()],
          ).rows,
        );
        // Added to what the window found, never in place of it (Codex): the newest run of each conversation.
        for (const p of more) {
          const had = byKey.get(p.key);
          if (!had || after(p, had) < 0) byKey.set(p.key, p);
        }
      }
      const keys = [...byKey.values()].sort(after).slice(0, limit).map((p) => p.key);
      if (!keys.length) return [];
      // The headlines: each key's newest ordinary turn; a key with none (its ordinary turns are gone) shows its newest run.
      const headline = (ordinary: boolean, of: string[]) =>
        pgSyncOne(
          `SELECT h.summary FROM unnest($3::text[]) AS k(key)
           CROSS JOIN LATERAL (
             SELECT summary FROM run_records r
              WHERE r.tenant = $1 AND r.workspace = $2 AND (r.summary -> 'context' ->> 'key') = k.key
                AND COALESCE((r.summary -> 'context' ->> 'a2a')::boolean, false) = false
                AND COALESCE((r.summary ->> 'test')::boolean, false) = false
                AND ($4 OR NOT COALESCE((r.summary -> 'context' ->> 'compaction')::boolean, false))
              ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1
           ) h`,
          [tenant, workspace, of, !ordinary],
        ).rows.map((x) => x.summary as RunSummary);
      const heads = new Map<string, RunSummary>();
      for (const h of headline(true, keys)) heads.set(h.context!.key, h);
      const bare = keys.filter((k) => !heads.has(k));
      if (bare.length) for (const h of headline(false, bare)) heads.set(h.context!.key, h);
      const lasts = keys.map((k) => heads.get(k)).filter((x): x is RunSummary => !!x);
      if (!lasts.length) return [];
      // Counted up to SESSIONS_TURNS_MAX each, on the context index: a conversation's size never makes the list slow.
      const counted = pgSyncOne(
        `SELECT k.key, c.n FROM unnest($3::text[]) AS k(key)
         CROSS JOIN LATERAL (
           SELECT count(*)::int AS n FROM (
             SELECT 1 FROM run_records r
              WHERE r.tenant = $1 AND r.workspace = $2 AND (r.summary -> 'context' ->> 'key') = k.key
                AND COALESCE((r.summary ->> 'test')::boolean, false) = false
              LIMIT $4 + 1) t
         ) c`,
        [tenant, workspace, lasts.map((r) => r.context!.key), turnsMax()],
      );
      const n = new Map(counted.rows.map((x) => [x.key as string, Number(x.n)]));
      // One more than the cap counted says "at least this many" (Codex): the list never shows a capped count as exact.
      return lasts.map((last) => {
        const turns = n.get(last.context!.key) ?? 1;
        return turns > turnsMax() ? { turns: turnsMax(), turnsMore: true, last } : { turns, last };
      });
    },
    openRunsOfCustomer(tenant, customer) {
      // FOL-168: an end customer's open runs across the account, on
      // run_records_customer_live_idx. `live` is queued, running or parked.
      const r = pgSyncOne("SELECT count(*)::int AS n FROM run_records WHERE tenant = $1 AND live AND (summary ->> 'customer') = $2", [tenant, customer]);
      return Number(r.rows[0]?.n ?? 0);
    },
    runStamp(tenant, workspace, id) {
      // Microseconds: two writes inside one millisecond still differ.
      const r = pgSyncOne("SELECT (extract(epoch from updated_at) * 1000000)::bigint AS us FROM run_records WHERE tenant = $1 AND workspace = $2 AND run_id = $3", [tenant, workspace, id]);
      return r.rows[0] ? Number(r.rows[0].us) : null;
    },

    triggerAppend(tenant, workspace, e: TriggerEvent) {
      const stmts: Stmt[] = [
        {
          text: `INSERT INTO trigger_events (tenant, workspace, t, flow, trigger, outcome, detail, run_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          values: [tenant, workspace, e.t, e.flow, e.trigger, e.outcome, e.detail ?? null, e.runId ?? null],
        },
        {
          text: `DELETE FROM trigger_events WHERE tenant = $1 AND workspace = $2
                 AND id < (SELECT id FROM trigger_events WHERE tenant = $1 AND workspace = $2 ORDER BY id DESC OFFSET $3 LIMIT 1)`,
          values: [tenant, workspace, KEEP_TRIGGER_EVENTS - 1],
        },
      ];
      pgSync(stmts, { fence: held.getStore() });
    },
    triggerRead(tenant, workspace, limit) {
      const r = pgSyncOne("SELECT t, flow, trigger, outcome, detail, run_id FROM trigger_events WHERE tenant = $1 AND workspace = $2 ORDER BY id DESC LIMIT $3", [tenant, workspace, limit]);
      return r.rows.map((x) => ({
        t: x.t as string,
        flow: x.flow as string,
        trigger: x.trigger as string,
        outcome: x.outcome as TriggerEvent["outcome"],
        ...(x.detail ? { detail: x.detail as string } : {}),
        ...(x.run_id ? { runId: x.run_id as string } : {}),
      }));
    },

    fileList(tenant, workspace) {
      const r = pgSyncOne(`SELECT path, sha, size, mime, updated_at, "by", secret FROM workspace_files WHERE tenant = $1 AND workspace = $2`, [tenant, workspace]);
      return r.rows.map(fileRecord);
    },
    filePutCommitsDoc: true,
    filePutCommitsEvent: true,
    filePut(tenant, workspace, f: FileRecord, doc, event) {
      const statements: Stmt[] = [{
        text: `INSERT INTO workspace_files (tenant, workspace, path, sha, size, mime, updated_at, "by", secret) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (tenant, workspace, path) DO UPDATE SET sha = EXCLUDED.sha, size = EXCLUDED.size, mime = EXCLUDED.mime, updated_at = EXCLUDED.updated_at, "by" = EXCLUDED."by", secret = EXCLUDED.secret`,
        values: [tenant, workspace, f.path, f.sha, f.size, f.mime, f.updatedAt, f.by, f.secret ?? null],
      }];
      if (event) statements.push({ text: DOC_UPSERT, values: [tenant, workspace, event.kind, event.key, JSON.stringify(event.data)] });
      if (doc) statements.push({ text: DOC_UPSERT, values: [tenant, workspace, doc.kind, doc.key, JSON.stringify(doc.data)] });
      pgSync(statements, { fence: held.getStore() });
    },
    moveFlowState(tenant, workspace, moves) {
      const statements: Stmt[] = [];
      for (const {from, to, oldDigest, newDigest} of moves) {
        const values = [tenant, workspace, from, to];
        statements.push({
          text: "UPDATE flow_state SET flow = $4 || substr(flow, length($3) + 1) WHERE tenant = $1 AND workspace = $2 AND (flow = $3 OR starts_with(flow, $3 || '@'))",
          values,
        }, {
          text: "UPDATE workspace_docs SET key = $4 WHERE tenant = $1 AND workspace = $2 AND kind = 'hook' AND key = $3",
          values,
        }, {
          // A transferred project's publication was reviewed for exact bytes.
          // Carry that review only when the old definition still matched it.
          text: `UPDATE platform_marks SET data = jsonb_set(data, '{a2a}',
              ((data->'a2a') - $3::text - $4::text) ||
              CASE WHEN data->'a2a'->>$3 = $5 THEN jsonb_build_object($4::text, $6::text) ELSE '{}'::jsonb END)
            WHERE tenant=$1 AND kind='project-move-setup' AND (data->'a2a') ? $3 AND key=(
              SELECT id FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='workspace' ORDER BY seq LIMIT 1)`,
          values: [...values, oldDigest, newDigest],
        });
      }
      pgSync(statements, { fence: held.getStore() });
    },
    hasFlowCursor(tenant, workspace, name) {
      return pgSyncOne("SELECT 1 FROM flow_state WHERE tenant = $1 AND workspace = $2 AND (flow = $3 OR starts_with(flow, $3 || '@')) LIMIT 1", [tenant, workspace, name]).rows.length > 0;
    },
    fileRename(tenant, workspace, moves) {
      pgSync([{
        text: 'UPDATE workspace_files f SET path = m.new_path FROM unnest($3::text[], $4::text[]) AS m(old_path, new_path) WHERE f.tenant = $1 AND f.workspace = $2 AND f.path = m.old_path',
        values: [tenant, workspace, moves.map(m => m.from), moves.map(m => m.to)],
      }], { fence: held.getStore() });
    },
    fileDelete(tenant, workspace, path) {
      return one("DELETE FROM workspace_files WHERE tenant = $1 AND workspace = $2 AND path = $3", [tenant, workspace, path]).rowCount > 0;
    },

    checkWorkspaceLifecycle(tenant, from, to) {
      if (!routed) return;
      if (to === null) routeForLifecycle(tenant, from);
      else moveRouting(tenant, from, to, true);
    },
    workspaceDrop(tenant, workspace) {
      // Not while its records are moving (refused at once, see
      // routeForLifecycle). The routing row stays: a workspace made again
      // under this name lives where this one did, so no process can hold an
      // answer for the name that is now wrong.
      if (routed) routeForLifecycle(tenant, workspace);
      pgSync(
        ["run_step_state", "run_records", "trigger_events", "workspace_files", "vault_scopes", "workspace_docs", "workspace_logs", "run_requests"].map((table) => ({ text: `DELETE FROM ${table} WHERE tenant = $1 AND workspace = $2`, values: [tenant, workspace] })),
        { fence: held.getStore() },
      );
    },
    workspaceMove(tenant, from, to, prepared) {
      if (routed) moveRouting(tenant, from, to);
      moveRows(["run_records", "run_step_state", "trigger_events", "vault_scopes", "workspace_docs", "workspace_logs", "run_requests"], tenant, from, to, prepared);
    },
    fileMove(tenant, from, to, prepared) {
      moveRows(["workspace_files"], tenant, from, to, prepared);
    },

    async lock(name, fn) {
      try {
        return await withFencedLock(name, (fence) => held.run(fence, fn), 30_000);
      } catch (err) {
        if ((err as { code?: string }).code === "55P03") throw new Error("the file store is busy — try again in a moment");
        throw err;
      }
    },
  };
}

/** An account is deleted: every record this module keeps for it goes. */
export async function deleteTenantRecords(tenant: string): Promise<number> {
  const { ormRequired } = await import("./db.ts");
  const { sql } = await import("drizzle-orm");
  let n = 0;
  for (const table of ["run_step_state", "run_records", "trigger_events", "workspace_files", "vault_scopes", "workspace_docs", "workspace_logs", "run_requests"]) {
    const r = await ormRequired().execute(sql`DELETE FROM ${sql.raw(table)} WHERE tenant = ${tenant}`);
    n += r.rowCount ?? 0;
  }
  return n;
}
