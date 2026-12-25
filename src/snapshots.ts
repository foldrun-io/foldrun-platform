// Snapshots (Part B3, 10 Nov 2026): a folder from a user's machine, sent for
// an agent on foldrun to work on.
//
// The archive arrives from a stranger, so it is unpacked under core's strict
// reader (snapshot-archive.ts) and scanned for secrets here too — the CLI
// refuses one before it leaves the machine, this enforces it for any client.
// Then it is stored ONCE by its hash in the blob store, and a record says
// which account and workspace may use it, until when. An id grants nothing:
// every lookup is scoped to the account and the workspace.
//
//   Postgres: the `snapshots` table (drizzle/0048).
//   No database: <data>/<tenant>/snapshots.json, under a lock.
//
// Unattached snapshots expire after SNAPSHOT_TTL_MS; one a run uses is kept
// with that run (pinSnapshotToRun) and goes when the run does (the sweep, in
// the scheduler's housekeeping pass), or when a person deletes it once no run
// is working on it (deleteSnapshots). deleteTenantSnapshots at account delete.

import fs from "node:fs";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  unpackSnapshot,
  SnapshotRefused,
  SNAPSHOT_LIMITS,
  type SnapshotEntry,
} from "../../foldrun-core/src/snapshot-archive.ts";
import { uploadSecretFindings } from "../../foldrun-core/src/scan.ts";
import { blobStore } from "../../foldrun-core/src/blob-store.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { readRun } from "../../foldrun-core/src/store.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired, tx, type Db } from "./db.ts";
import { snapshots } from "./schema.ts";

export const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Per account, at once: how many snapshots no run has used yet, and how many
 * bytes (unpacked) in all. A snapshot a run keeps is bounded by the bytes, not
 * the count: it lives as long as its run, so counting it refused an
 * organization every further turn after 50 (FOL-646). A project's current
 * shared code is outside both: there is one per project.
 */
export const SNAPSHOT_QUOTA = { count: 50, bytes: 2 * 1024 * 1024 * 1024 };

export { SnapshotRefused };

export interface SnapshotRecord {
  tenant: string;
  workspace: string;
  sha256: string;
  files: number;
  bytes: number;
  compressedBytes: number;
  createdAt: string;
  expiresAt: string;
  /** The runs that use it; any one of them still there keeps it. */
  runIds: string[];
}

const blobKey = (tenant: string, sha: string) =>
  `snapshots/${tenant}/${sha}.tar.gz`;

// ------------------------------------------------------------ the index

function fileIndex(tenant: string): string {
  return path.join(dataRoot(), tenant, "snapshots.json");
}
function readFileIndex(tenant: string): SnapshotRecord[] {
  try {
    return JSON.parse(
      fs.readFileSync(fileIndex(tenant), "utf8"),
    ) as SnapshotRecord[];
  } catch {
    return [];
  }
}
function writeFileIndex(tenant: string, rows: SnapshotRecord[]): void {
  const p = fileIndex(tenant);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2));
  fs.renameSync(tmp, p);
}
// One writer at a time per process (file mode is one process: self-host, a laptop).
let fileLock: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = fileLock.then(fn, fn);
  fileLock = run.catch(() => {});
  return run;
}

const rowOf = (r: typeof snapshots.$inferSelect): SnapshotRecord => ({
  tenant: r.tenant,
  workspace: r.workspace,
  sha256: r.sha256,
  files: r.files,
  bytes: Number(r.bytes),
  compressedBytes: r.compressedBytes,
  createdAt: r.createdAt.toISOString(),
  expiresAt: r.expiresAt.toISOString(),
  runIds: r.runIds ?? [],
});

/**
 * One account's snapshots, one change at a time (Codex): the quota check, the
 * archive write and the record in a save, and the sweeper's "nothing names this
 * archive any more" and its delete, all under this lock — so a re-send cannot
 * land between the sweeper's check and its delete, two sends cannot both pass
 * the quota, and a pin cannot be overwritten. Postgres: a transaction-scoped
 * advisory lock per account (every process); no database: the process lock.
 */
async function withTenantLock<T>(
  tenant: string,
  fn: (t: Db | null) => Promise<T>,
): Promise<T> {
  if (databaseEnabled()) {
    return tx(async (t) => {
      await t.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${"snapshots:" + tenant}))`,
      );
      return fn(t);
    });
  }
  return locked(() => fn(null));
}

/** The account's live snapshots (not expired, or kept by a run). */
async function liveOf(
  tenant: string,
  now: Date,
  t: Db | null = null,
): Promise<SnapshotRecord[]> {
  if (databaseEnabled()) {
    const rows = await (t ?? ormRequired())
      .select()
      .from(snapshots)
      .where(eq(snapshots.tenant, tenant));
    return rows
      .map(rowOf)
      .filter(
        (r) => r.runIds.length > 0 || Date.parse(r.expiresAt) > now.getTime(),
      );
  }
  return readFileIndex(tenant).filter(
    (r) =>
      (r.runIds ?? []).length > 0 || Date.parse(r.expiresAt) > now.getTime(),
  );
}

// ------------------------------------------------------------ save

export interface Saved {
  snapshotId: string;
  files: number;
  bytes: number;
  compressedBytes: number;
  expiresAt: string;
  /** This workspace already had this exact folder: no new copy was made. */
  reused: boolean;
}

/**
 * What the account's quota counts, without `except` (the one being saved): the
 * loose snapshots (no run keeps them) and the bytes of all of them. A
 * project's current shared code is left out of both.
 */
async function quotaUse(tenant: string, live: SnapshotRecord[], t: Db | null): Promise<{ loose: number; bytes: number }> {
  const current = new Set(
    t
      ? ((await t.execute(sql`SELECT workspace, snapshot FROM shared_agents WHERE tenant=${tenant} AND snapshot IS NOT NULL`)).rows as { workspace: string; snapshot: string }[]).map((r) => `${r.workspace}/${r.snapshot}`)
      : [],
  );
  const counted = live.filter((r) => !current.has(`${r.workspace}/${r.sha256}`));
  return { loose: counted.filter((r) => r.runIds.length === 0).length, bytes: counted.reduce((n, r) => n + r.bytes, 0) };
}

/** Superseded shared code sent, saved or released this recently is left alone: someone may be about to publish it again. */
const SUPERSEDED_AFTER_MS = 60 * 60 * 1000;

/**
 * Free the shared sessions' superseded code, oldest first, until `enough`
 * says the room is there (FOL-646). It is asked first with everything that could
 * go counted as gone: when even that is not enough, nothing is deleted, unless
 * `whatever` (a turn's end, stored either way, so what goes still bounds the
 * storage). Nothing reaches it any more: only the current revision is served,
 * and a shared turn is never re-run (queue.ts rerunFrom). So it is in a shared
 * session's history, is not that project's current code nor the result of a
 * turn still being finished, and every run that keeps it is an ended shared
 * turn. Under the account's lock; archive first, record after, as the sweep.
 */
async function freeSupersededShared(tenant: string, keep: string, now: Date, t: Db, enough: (without?: ReadonlySet<string>) => Promise<boolean>, whatever: boolean): Promise<number> {
  if (await snapshotsStaging(t, tenant)) return 0;
  const { rows } = await t.execute(sql`
    SELECT s.workspace, s.sha256 FROM snapshots s
     WHERE s.tenant=${tenant} AND s.sha256 <> ${keep}
       AND s.expires_at < ${new Date(now.getTime() + SNAPSHOT_TTL_MS - SUPERSEDED_AFTER_MS)}
       AND EXISTS (SELECT 1 FROM shared_turns h WHERE h.tenant=s.tenant AND h.workspace=s.workspace AND h.after_snapshot=s.sha256)
       AND NOT EXISTS (SELECT 1 FROM shared_agents a WHERE a.tenant=s.tenant AND a.workspace=s.workspace AND a.snapshot=s.sha256)
       AND NOT EXISTS (SELECT 1 FROM shared_turns r WHERE r.tenant=s.tenant AND r.workspace=s.workspace AND r.after_snapshot=s.sha256 AND r.status='running')
       AND NOT EXISTS (SELECT 1 FROM unnest(s.run_ids) AS k(run_id) WHERE NOT EXISTS (
             SELECT 1 FROM shared_turns e WHERE e.tenant=s.tenant AND e.workspace=s.workspace AND e.run_id=k.run_id AND e.status NOT IN ('waiting','running')))
     ORDER BY s.expires_at, s.workspace, s.sha256`);
  const superseded = rows as { workspace: string; sha256: string }[];
  if (!superseded.length || (!whatever && !(await enough(new Set(superseded.map((g) => `${g.workspace}/${g.sha256}`)))))) return 0;
  let n = 0;
  for (const g of superseded) {
    if (await enough()) break;
    const one = and(eq(snapshots.tenant, tenant), eq(snapshots.workspace, g.workspace), eq(snapshots.sha256, g.sha256));
    const named = await t.execute(sql`SELECT 1 FROM snapshots WHERE tenant=${tenant} AND sha256=${g.sha256} AND workspace <> ${g.workspace} LIMIT 1`);
    try {
      if (!named.rows.length) await blobStore().delete(blobKey(tenant, g.sha256));
    } catch (err) {
      opsError("snapshots.delete_failed", err, { tenant }, "warn");
      continue;
    }
    await t.delete(snapshots).where(one);
    n++;
  }
  if (n) opsLog("info", "snapshots.superseded_freed", { tenant, count: n });
  return n;
}

/**
 * Take an archive a client sent: unpack it strictly, refuse secrets, check
 * the account's quota, store it once by hash, record it for this workspace.
 * Throws SnapshotRefused (a 400/413 for the caller) naming why.
 *
 * Over the quota, the shared sessions' superseded code goes, when that makes the
 * room. When it would not, an upload is refused and nothing is deleted: nothing
 * has been run or paid for yet. `turnEnd` is the
 * code a shared turn left, which was paid for: never refused for the quota
 * (FOL-646). It becomes its project's current code, one per project, and what
 * it replaced is freed by the next save that needs the room.
 */
export async function saveSnapshot(
  tenant: string,
  workspace: string,
  archive: Buffer,
  now = new Date(),
  opts: { turnEnd?: boolean } = {},
): Promise<Saved> {
  const { entries, sha256, bytes } = unpackSnapshot(archive);
  const secrets = uploadSecretFindings(
    entries.map((e) => ({ path: e.path, content: e.content.toString("utf8") })),
  );
  if (secrets.findings.length) {
    const where = secrets.findings
      .slice(0, 5)
      .map((f) => `${f.file}${f.line ? `:${f.line}` : ""}`)
      .join(", ");
    throw new SnapshotRefused(
      `it holds what looks like a secret (${where}${secrets.findings.length > 5 ? ", …" : ""}) — remove it, or leave that file out, and send it again`,
    );
  }
  const expiresAt = new Date(now.getTime() + SNAPSHOT_TTL_MS);
  return withTenantLock(tenant, async (t) => {
    const live = await liveOf(tenant, now, t);
    const mine = live.find(
      (r) => r.workspace === workspace && r.sha256 === sha256,
    );
    if (!mine) {
      const problem = async (without?: ReadonlySet<string>): Promise<string | null> => {
        const held = await liveOf(tenant, now, t);
        const use = await quotaUse(tenant, without ? held.filter((r) => !without.has(`${r.workspace}/${r.sha256}`)) : held, t);
        if (use.loose + 1 > SNAPSHOT_QUOTA.count)
          return `this organization has ${use.loose} snapshots no run has used yet — the most is ${SNAPSHOT_QUOTA.count}; delete ones you no longer need (DELETE …/snapshots), or wait: each goes ${SNAPSHOT_TTL_MS / 86_400_000} days after it was last sent`;
        if (use.bytes + bytes > SNAPSHOT_QUOTA.bytes)
          return `this organization's snapshots would hold ${use.bytes + bytes} bytes — the most is ${SNAPSHOT_QUOTA.bytes}; delete ones you no longer need (DELETE …/snapshots), or wait: one no run uses goes ${SNAPSHOT_TTL_MS / 86_400_000} days after it was last sent`;
        return null;
      };
      let why = await problem();
      if (why && t && (await freeSupersededShared(tenant, sha256, now, t, async (without) => (await problem(without)) === null, opts.turnEnd === true))) why = await problem();
      if (why && !opts.turnEnd) throw new SnapshotRefused(why);
      if (why) opsLog("warn", "snapshots.turn_end_over_quota", { tenant, workspace, bytes });
    }
    const put = await blobStore().putIfAbsent(blobKey(tenant, sha256), archive);
    const record: SnapshotRecord = {
      tenant,
      workspace,
      sha256,
      files: entries.length,
      bytes,
      compressedBytes: archive.length,
      createdAt: mine?.createdAt ?? now.toISOString(),
      // Sent again: it lives another full term from now.
      expiresAt:
        mine && Date.parse(mine.expiresAt) > expiresAt.getTime()
          ? mine.expiresAt
          : expiresAt.toISOString(),
      runIds: mine?.runIds ?? [],
    };
    try {
      if (t) {
        await t
          .insert(snapshots)
          .values({
            tenant,
            workspace,
            sha256,
            files: record.files,
            bytes: record.bytes,
            compressedBytes: record.compressedBytes,
            expiresAt: new Date(record.expiresAt),
          })
          .onConflictDoUpdate({
            target: [snapshots.tenant, snapshots.workspace, snapshots.sha256],
            set: { expiresAt: new Date(record.expiresAt) },
          });
      } else {
        // Read under the same lock: a pin made since is kept, never overwritten.
        const rows = readFileIndex(tenant);
        const current = rows.find(
          (r) => r.workspace === workspace && r.sha256 === sha256,
        );
        const rest = rows.filter((r) => r !== current);
        rest.push({ ...record, runIds: current?.runIds ?? record.runIds });
        writeFileIndex(tenant, rest);
      }
    } catch (err) {
      // The record could not be written: an archive this save made is named by
      // nothing, so it goes now (created means no record of this account had
      // it — a record implies its archive). A process that dies right here is
      // the orphan pass's (sweepSnapshots).
      if (put.created)
        await blobStore()
          .delete(blobKey(tenant, sha256))
          .catch(() => {});
      throw err;
    }
    return {
      snapshotId: sha256,
      files: record.files,
      bytes: record.bytes,
      compressedBytes: record.compressedBytes,
      expiresAt: record.expiresAt,
      reused: Boolean(mine),
    };
  });
}

// ------------------------------------------------------------ use

/** This workspace's snapshot by id, if it is still there. Scoped: an id from
 *  another account or workspace is not found, whatever it is. */
export async function getSnapshot(
  tenant: string,
  workspace: string,
  id: string,
  now = new Date(),
): Promise<SnapshotRecord | null> {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const live = await liveOf(tenant, now);
  return live.find((r) => r.workspace === workspace && r.sha256 === id) ?? null;
}

/** The files of a snapshot, read back and checked again (the store is not
 *  trusted to have kept the bytes it was given: the hash must still match). */
export async function snapshotEntries(
  tenant: string,
  workspace: string,
  id: string,
): Promise<SnapshotEntry[]> {
  const rec = await getSnapshot(tenant, workspace, id);
  if (!rec)
    throw new SnapshotRefused(
      `no snapshot ${id.slice(0, 12)}… in ${workspace} — send the folder again`,
    );
  const stream = await blobStore().get(blobKey(tenant, id));
  const chunks: Uint8Array[] = [];
  for await (const c of stream as unknown as AsyncIterable<Uint8Array>)
    chunks.push(c);
  const { entries, sha256 } = unpackSnapshot(Buffer.concat(chunks));
  if (sha256 !== id)
    throw new SnapshotRefused(
      `snapshot ${id.slice(0, 12)}… does not match its hash any more`,
    );
  return entries;
}

/** A run uses this snapshot: keep it as long as the run is kept. Added to
 *  the runs already keeping it, never in place of them; under the account
 *  lock, so a sweep cannot act on what it read before the pin (Codex). */
export async function pinSnapshotToRun(
  tenant: string,
  workspace: string,
  id: string,
  runId: string,
  now = new Date(),
  /** In the caller's transaction (FOL-690: a shared turn's start pins with its record and job): the same lock, taken there. */
  on?: Db,
): Promise<void> {
  const locked = on
    ? async (fn: (t: Db | null) => Promise<void>) => {
        await on.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"snapshots:" + tenant}))`);
        return fn(on);
      }
    : (fn: (t: Db | null) => Promise<void>) => withTenantLock(tenant, fn);
  await locked(async (t) => {
    // Checked under the same lock as the pin: a snapshot that is gone, or
    // expired and about to be swept, is refused here — never "pinned" by an
    // update that matched nothing (Codex).
    const live = await liveOf(tenant, now, t);
    if (!live.some((r) => r.workspace === workspace && r.sha256 === id)) {
      throw new SnapshotRefused(
        `no snapshot ${id.slice(0, 12)}… in ${workspace} — send the folder again`,
      );
    }
    if (t) {
      await t
        .update(snapshots)
        .set({ runIds: sql`array_append(${snapshots.runIds}, ${runId}::text)` })
        .where(
          and(
            eq(snapshots.tenant, tenant),
            eq(snapshots.workspace, workspace),
            eq(snapshots.sha256, id),
            sql`NOT (${runId}::text = ANY(${snapshots.runIds}))`,
          ),
        );
      return;
    }
    const rows = readFileIndex(tenant);
    const r = rows.find((x) => x.workspace === workspace && x.sha256 === id);
    if (r && !(r.runIds ??= []).includes(runId)) {
      r.runIds.push(runId);
      writeFileIndex(tenant, rows);
    }
  });
}

// ------------------------------------------------------------ list, delete

export interface ListedSnapshot extends SnapshotRecord {
  /** The shared session's code now: never deleted while it is. */
  current: boolean;
}

export interface SnapshotList {
  /** Newest first. */
  snapshots: ListedSnapshot[];
  /** How many the project has, past `limit` too. */
  total: number;
  /** What the organization's quota counts, in every project. */
  organization: { unused: number; maxUnused: number; bytes: number; maxBytes: number };
}

/** This project's live snapshots, and how full the organization is. */
export async function listSnapshots(tenant: string, workspace: string, opts: { limit?: number; now?: Date } = {}): Promise<SnapshotList> {
  const t = databaseEnabled() ? ormRequired() : null;
  const live = await liveOf(tenant, opts.now ?? new Date(), t);
  const use = await quotaUse(tenant, live, t);
  const current = t
    ? ((await t.execute(sql`SELECT snapshot FROM shared_agents WHERE tenant=${tenant} AND workspace=${workspace}`)).rows as { snapshot: string | null }[])[0]?.snapshot ?? null
    : null;
  const mine = live
    .filter((r) => r.workspace === workspace)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.sha256 < b.sha256 ? -1 : 1));
  return {
    snapshots: mine.slice(0, opts.limit ?? 100).map((r) => ({ ...r, current: r.sha256 === current })),
    total: mine.length,
    organization: { unused: use.loose, maxUnused: SNAPSHOT_QUOTA.count, bytes: use.bytes, maxBytes: SNAPSHOT_QUOTA.bytes },
  };
}

/** Why a snapshot asked to go was kept. */
export type KeptReason =
  /** A run that has not ended works on it (queued, running or waiting for a person). */
  | "in_use"
  /** It is the shared session's code, or what a shared turn just left. */
  | "shared_current"
  /** A project of the organization is being moved: nothing goes until that is done. */
  | "moving"
  /** The store did not delete the archive: its record stays, so asking again works. */
  | "delete_failed";

export interface DeletedSnapshots {
  deleted: string[];
  kept: { snapshotId: string; reason: KeptReason }[];
  /** `before` only: more match than one call deletes. Ask again. */
  more: boolean;
}

/** The most one call deletes: the account's lock is held meanwhile. */
export const SNAPSHOT_DELETE_MAX = 100;
const DELETES_AT_ONCE = 10;

/** A run record in files: has this run not ended? A run with no record is gone (its record is written before the pin). */
function runLiveInFiles(tenant: string, workspace: string, runId: string): boolean {
  try {
    const run = readRun(tenant, workspace, runId);
    return run !== null && run.status !== "completed" && run.status !== "failed";
  } catch {
    return true; // cannot tell: keep it
  }
}

/**
 * Delete one of this project's snapshots, or those last sent before a moment.
 * A run that ENDED does not keep one from a person who asks: its record,
 * outputs and patch stay, and it can no longer be run again on that folder.
 * Under the account's lock, archive first and record after, as the sweep. An
 * unknown id answers with nothing deleted and nothing kept.
 */
export async function deleteSnapshots(tenant: string, workspace: string, which: { id: string } | { before: Date }): Promise<DeletedSnapshots> {
  const { projectLockName } = await import("./session-messages.ts");
  // The project's lock first, shared (a rename holds it alone and copies the shared code's row to the new name),
  // then the account's: the order a publish takes them in.
  const underLocks = (fn: (t: Db | null) => Promise<DeletedSnapshots>) =>
    databaseEnabled()
      ? tx(async (t) => {
          await t.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${projectLockName(tenant, workspace)}, 0))`);
          await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"snapshots:" + tenant}))`);
          return fn(t);
        })
      : withTenantLock(tenant, fn);
  return underLocks(async (t) => {
    // Last sent, not first sent: each send gives it a full term from then.
    const asked = (r: { sha256: string; expiresAt: string }) =>
      "id" in which ? r.sha256 === which.id : Date.parse(r.expiresAt) - SNAPSHOT_TTL_MS < which.before.getTime();
    // Asked before the rows are read: a move that ends in between has its rows in them.
    const moving = t ? await snapshotsStaging(t, tenant) : false;
    const all = t ? (await t.select().from(snapshots).where(eq(snapshots.tenant, tenant))).map(rowOf) : readFileIndex(tenant);
    const matched = all
      .filter((r) => r.workspace === workspace && asked(r))
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
    const out: DeletedSnapshots = { deleted: [], kept: [], more: false };
    if (!matched.length) return out;
    const keep = (r: SnapshotRecord, reason: KeptReason) => void out.kept.push({ snapshotId: r.sha256, reason });
    if (moving) {
      for (const r of matched) keep(r, "moving");
      return out;
    }

    let shared = new Set<string>();
    let busy: Set<string>;
    if (t) {
      // A running shared turn saves what it left, then names it: until it has, anything just sent may be that.
      // Asked BEFORE what is named: a turn that ends in between has made its code current by the next read.
      const turn = await t.execute(sql`SELECT 1 FROM shared_turns WHERE tenant=${tenant} AND workspace=${workspace} AND status='running' LIMIT 1`);
      shared = new Set(
        ((await t.execute(sql`
          SELECT snapshot AS sha FROM shared_agents WHERE tenant=${tenant} AND workspace=${workspace} AND snapshot IS NOT NULL
          UNION SELECT after_snapshot FROM shared_turns WHERE tenant=${tenant} AND workspace=${workspace} AND status='running' AND after_snapshot IS NOT NULL`)).rows as { sha: string }[]).map((r) => r.sha),
      );
      busy = new Set(
        ((await t.execute(sql`
          SELECT s.sha256 AS sha FROM snapshots s WHERE s.tenant=${tenant} AND s.workspace=${workspace} AND EXISTS (
            SELECT 1 FROM run_records r WHERE r.tenant=s.tenant AND r.workspace=s.workspace AND r.live AND r.run_id = ANY(s.run_ids))`)).rows as { sha: string }[]).map((r) => r.sha),
      );
      if (turn.rows.length)
        for (const r of matched) if (Date.parse(r.expiresAt) - SNAPSHOT_TTL_MS > Date.now() - SUPERSEDED_AFTER_MS) shared.add(r.sha256);
    } else {
      busy = new Set();
    }
    // No database, or one this project's run records are not in yet (an import pending, or routed to files).
    if (!t || records(tenant, workspace) === null)
      for (const r of matched) if (!busy.has(r.sha256) && (r.runIds ?? []).some((id) => runLiveInFiles(tenant, workspace, id))) busy.add(r.sha256);
    const free = matched.filter((r) => {
      if (shared.has(r.sha256)) keep(r, "shared_current");
      else if (busy.has(r.sha256)) keep(r, "in_use");
      else return true;
      return false;
    });
    const goes = free.slice(0, SNAPSHOT_DELETE_MAX);
    out.more = free.length > goes.length;

    // The archive is the organization's, once per hash: it stays while another project names it.
    const elsewhere = new Set(all.filter((r) => r.workspace !== workspace).map((r) => r.sha256));
    for (let i = 0; i < goes.length; i += DELETES_AT_ONCE) {
      await Promise.all(goes.slice(i, i + DELETES_AT_ONCE).map(async (r) => {
        try {
          if (!elsewhere.has(r.sha256)) await blobStore().delete(blobKey(tenant, r.sha256));
          out.deleted.push(r.sha256);
        } catch (err) {
          opsError("snapshots.delete_failed", err, { tenant }, "warn");
          keep(r, "delete_failed");
        }
      }));
      // A store that is not answering is not asked for the rest with the lock held.
      if (out.kept.some((k) => k.reason === "delete_failed")) {
        out.more ||= i + DELETES_AT_ONCE < goes.length;
        break;
      }
    }
    if (!out.deleted.length) return out;
    if (t) {
      await t.delete(snapshots).where(and(eq(snapshots.tenant, tenant), eq(snapshots.workspace, workspace), inArray(snapshots.sha256, out.deleted)));
    } else {
      const gone = new Set(out.deleted);
      writeFileIndex(tenant, all.filter((r) => r.workspace !== workspace || !gone.has(r.sha256)));
    }
    return out;
  });
}

/** Does this run still exist? A pin lasts as long as its run (deleted by a
 *  person, or pruned by retention: either way the pin is released). */
export type RunExists = (
  tenant: string,
  workspace: string,
  runId: string,
) => boolean;
const runStillThere: RunExists = (tenant, workspace, runId) => {
  try {
    return readRun(tenant, workspace, runId) !== null;
  } catch {
    return true; // cannot tell: keep it, the next sweep asks again
  }
};

/**
 * Forget expired snapshots no run keeps, and delete each archive no record
 * still names. The archive goes FIRST and the record only once it is gone, so
 * a delete that fails leaves the record for the next sweep to try again — the
 * other order orphaned the archive with nothing pointing at it (Codex).
 * Returns how many records went.
 */
export async function sweepSnapshots(
  now = new Date(),
  runExists: RunExists = runStillThere,
): Promise<number> {
  const tenants = databaseEnabled()
    ? (
        (
          await ormRequired().execute(
            sql`SELECT DISTINCT tenant FROM snapshots WHERE expires_at < ${now}`,
          )
        ).rows as { tenant: string }[]
      ).map((r) => r.tenant)
    : (fs.existsSync(dataRoot()) ? fs.readdirSync(dataRoot()) : []).filter(
        (t) => fs.existsSync(fileIndex(t)),
      );
  let n = 0;
  for (const tenant of tenants) {
    n += await withTenantLock(tenant, async (t) => {
      if (t && await snapshotsStaging(t, tenant)) return 0;
      const all = t
        ? (
            await t.select().from(snapshots).where(eq(snapshots.tenant, tenant))
          ).map(rowOf)
        : readFileIndex(tenant).map((r) => ({ ...r, runIds: r.runIds ?? [] }));
      // Drop the pins of runs that are gone (deleted, or pruned by retention).
      let pinsChanged = false;
      for (const r of all) {
        const alive = r.runIds.filter((id) =>
          runExists(tenant, r.workspace, id),
        );
        if (alive.length === r.runIds.length) continue;
        r.runIds = alive;
        pinsChanged = true;
        if (t)
          await t
            .update(snapshots)
            .set({ runIds: alive })
            .where(
              and(
                eq(snapshots.tenant, tenant),
                eq(snapshots.workspace, r.workspace),
                eq(snapshots.sha256, r.sha256),
              ),
            );
      }
      const expired = (r: SnapshotRecord) =>
        Date.parse(r.expiresAt) <= now.getTime() && r.runIds.length === 0;
      const goes = all.filter(expired);
      if (!goes.length) {
        if (pinsChanged && !t) writeFileIndex(tenant, all);
        return 0;
      }
      const named = new Set(
        all.filter((r) => !expired(r)).map((r) => r.sha256),
      );
      const failed = new Set<string>();
      for (const sha of new Set(goes.map((g) => g.sha256))) {
        if (named.has(sha)) continue;
        try {
          await blobStore().delete(blobKey(tenant, sha));
        } catch (err) {
          failed.add(sha);
          opsError("snapshots.delete_failed", err, { tenant }, "warn");
        }
      }
      const forgotten = goes.filter((g) => !failed.has(g.sha256));
      if (t) {
        for (const g of forgotten) {
          await t
            .delete(snapshots)
            .where(
              and(
                eq(snapshots.tenant, tenant),
                eq(snapshots.workspace, g.workspace),
                eq(snapshots.sha256, g.sha256),
              ),
            );
        }
      } else if (forgotten.length || pinsChanged) {
        writeFileIndex(
          tenant,
          all.filter((r) => !forgotten.includes(r)),
        );
      }
      return forgotten.length;
    });
  }
  await sweepOrphanArchives(now).catch((err) =>
    opsError("snapshots.orphan_sweep_failed", err, {}, "warn"),
  );
  return n;
}

/** How long an archive may be named by nothing before it is taken for an
 *  orphan: far longer than a save takes between writing it and its record. */
const ORPHAN_AFTER_MS = 24 * 60 * 60 * 1000;
const ARCHIVE_KEY = /^snapshots\/([^/]+)\/([0-9a-f]{64})\.tar\.gz$/;

async function snapshotsStaging(tx: Db, tenant: string) {
  const { rows } = await tx.execute(sql`SELECT 1 FROM project_moves
    WHERE status='moving' AND (source=${tenant} OR target=${tenant}) LIMIT 1`);
  return rows.length > 0;
}

/** Archives no record names (a save that died between the two writes):
 *  found by listing the store, checked again under the account's lock. */
async function sweepOrphanArchives(now: Date): Promise<number> {
  const store = blobStore();
  if (!store.list) return 0;
  const byTenant = new Map<string, string[]>();
  for await (const o of store.list("snapshots/")) {
    const m = ARCHIVE_KEY.exec(o.key);
    if (!m || now.getTime() - o.modifiedAt.getTime() < ORPHAN_AFTER_MS)
      continue;
    byTenant.set(m[1]!, [...(byTenant.get(m[1]!) ?? []), m[2]!]);
  }
  let n = 0;
  for (const [tenant, shas] of byTenant) {
    n += await withTenantLock(tenant, async (t) => {
      if (t && await snapshotsStaging(t, tenant)) return 0;
      const named = new Set(
        t
          ? (
              await t
                .select({ sha256: snapshots.sha256 })
                .from(snapshots)
                .where(eq(snapshots.tenant, tenant))
            ).map((r) => r.sha256)
          : readFileIndex(tenant).map((r) => r.sha256),
      );
      let gone = 0;
      for (const sha of shas) {
        if (named.has(sha)) continue;
        await store.delete(blobKey(tenant, sha));
        gone++;
      }
      return gone;
    });
  }
  if (n) opsLog("info", "snapshots.orphans_swept", { count: n });
  return n;
}

/**
 * An account is being deleted: every archive it sent and every record of
 * them, pinned or not. The archives are not under the account's `t/` prefix
 * and are not sealed with its key, so destroying the key does not cover them.
 * Archives first, records after (a failure leaves the records to find them by).
 */
export async function deleteTenantSnapshots(tenant: string): Promise<number> {
  return withTenantLock(tenant, async (t) => {
    const rows = t
      ? (
          await t.select().from(snapshots).where(eq(snapshots.tenant, tenant))
        ).map(rowOf)
      : readFileIndex(tenant);
    const keys = new Set(rows.map((r) => blobKey(tenant, r.sha256)));
    const store = blobStore();
    // And any archive whose record never got written (a save that died between the two).
    if (store.list)
      for await (const o of store.list(`snapshots/${tenant}/`)) keys.add(o.key);
    for (const k of keys) await store.delete(k);
    if (t) await t.delete(snapshots).where(eq(snapshots.tenant, tenant));
    else if (rows.length) fs.rmSync(fileIndex(tenant), { force: true });
    return keys.size;
  });
}

export { SNAPSHOT_LIMITS };

/** How long the shared agent's current code is held (FOL-550): as long as it is current, in effect. */
export const SHARED_SNAPSHOT_HOLD_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/**
 * Hold a snapshot until `at` (never shortening a later hold), or, with
 * `release`, let it expire on the usual term from now. The shared agent's
 * current code is held this way, so it is never swept while current, and
 * the one it replaced lives SNAPSHOT_TTL_MS more (FOL-550). Database only.
 */
export async function holdSnapshot(tenant: string, workspace: string, id: string, release = false, now = new Date()): Promise<void> {
  if (!databaseEnabled()) return;
  await withTenantLock(tenant, async (t) => {
    if (!t) return;
    const at = new Date(now.getTime() + (release ? SNAPSHOT_TTL_MS : SHARED_SNAPSHOT_HOLD_MS));
    await t
      .update(snapshots)
      .set({ expiresAt: release ? at : sql`GREATEST(${snapshots.expiresAt}, ${at})` })
      .where(and(eq(snapshots.tenant, tenant), eq(snapshots.workspace, workspace), eq(snapshots.sha256, id)));
  });
}

/** A snapshot's archive bytes, checked against its id (the store is not trusted to have kept them). */
export async function snapshotArchive(tenant: string, workspace: string, id: string): Promise<Buffer> {
  const rec = await getSnapshot(tenant, workspace, id);
  if (!rec) throw new SnapshotRefused(`no snapshot ${id.slice(0, 12)}… in ${workspace} — it is no longer kept`);
  const stream = await blobStore().get(blobKey(tenant, id));
  const chunks: Uint8Array[] = [];
  for await (const c of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(c);
  const archive = Buffer.concat(chunks);
  const { createHash } = await import("node:crypto");
  if (createHash("sha256").update(archive).digest("hex") !== id) throw new SnapshotRefused(`snapshot ${id.slice(0, 12)}… does not match its hash any more`);
  return archive;
}
