// What has been backed up, and what a customer has asked to have restored.
//
// The hosted platform makes no archive: its database and object store are
// backed up as they are written (backupPolicy, mode "continuous"). What
// follows is the other mode, a server that archives itself once a night.
//
// The backup itself is the operator's: a nightly host job (foldrun-infra
// dev/backup.sh) archives the whole data volume and a pg_dump, verifies
// both, and ships them off the box. It is not per-account — one archive
// holds every account — so what an account can be shown is which archives
// it is IN. The job records that, after verifying, as one row here per
// archive with the accounts it found in the listing. Nothing here reads or
// touches an archive; this is the index the Backups page reads.
//
// Every file the job ships is sealed with age to the operator's public key
// before it leaves the box (the row's `encrypted` and `recipient`); the
// private key that opens them is not on the server.
//
// Restoring an archive is also the operator's: it replaces a whole volume
// and a whole database, and the key that opens the archive is not on the
// box. What a customer can do alone is roll a workspace's markdown back
// through its git history (web's /restore route). For everything else —
// runs, state, storage, the database's records — they ask, and the ask is a
// row in restore_requests plus a mail to the operator.
//
// Rows in the database; on an install without one, two JSON-lines files at
// the data root, which is also what backup.sh appends to when it finds no
// database to write to.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import { withStoreLock } from "./data-lock.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { backups, restoreRequests } from "./schema.ts";

export type BackupKind = "files" | "database" | "keys";

export interface BackupRecord {
  id: string;
  at: string;
  archive: string;
  bytes: number | null;
  sha256: string | null;
  files: number | null;
  runs: number | null;
  kinds: BackupKind[];
  accounts: string[];
  verified: boolean;
  offsite: string | null;
  keepDays: number | null;
  /** Sealed with age before it left the server (archive, manifest, env). */
  encrypted: boolean;
  /** Fingerprint of the public key it was sealed to, "sha256:<16 hex>". */
  recipient: string | null;
}

export interface RestoreRequest {
  id: string;
  tenant: string;
  workspace: string | null;
  target: string;
  backupId: string | null;
  what: string;
  note: string | null;
  by: string;
  at: string;
  status: string;
  notified: boolean;
}

/** How this install is backed up. FOLDRUN_BACKUP_MODE says which:
 *
 *  nightly     (the default, and every self-hosted install) a host job archives
 *              the data volume and the database once a night: backup.sh and the
 *              FOLDRUN_BACKUP_* settings below.
 *  continuous  the hosted platform: no archive. The database keeps point-in-time
 *              recovery and the object store keeps every replaced or deleted
 *              object for a while (foldrun-infra modules/platform datastores.tf
 *              and storage.tf, modules/organization-git-storage;
 *              dev/ci/backup-mode.test.sh there holds the days to these). */
export type BackupMode = "nightly" | "continuous";
export const CONTINUOUS_RESTORE_DAYS = 14;
export const CONTINUOUS_OBJECT_DAYS = 30;

export function backupMode(): BackupMode {
  return process.env.FOLDRUN_BACKUP_MODE === "continuous" ? "continuous" : "nightly";
}

export interface BackupPolicy {
  mode: BackupMode;
  schedule: string;
  /** Archives kept on the server. 0 where nothing makes archives. */
  keepLocal: number;
  keepOffsiteDays: number | null;
  /** Continuous: the database goes back to any moment of this many days. */
  restoreDays: number | null;
  /** Continuous: a replaced or deleted file's bytes are kept this many days. */
  objectDays: number | null;
  encrypted: boolean;
  covers: string[];
  excludes: string[];
}

const NEVER_COVERED = ["anything only inside a sandbox while a step runs", "data held by model providers and connected services"];

/**
 * What is backed up, for a page that has to say it. The nightly defaults are
 * what dev/backup.sh and its timer do; an install that changes them says so
 * through the environment.
 */
export function backupPolicy(): BackupPolicy {
  if (backupMode() === "continuous") {
    return {
      mode: "continuous",
      schedule: `all the time: the database can be put back to any moment of the last ${CONTINUOUS_RESTORE_DAYS} days`,
      keepLocal: 0,
      keepOffsiteDays: null,
      restoreDays: CONTINUOUS_RESTORE_DAYS,
      objectDays: CONTINUOUS_OBJECT_DAYS,
      encrypted: true,
      // Rows in the database, or objects in the versioned buckets that a row
      // names: nothing here lives on a server's own disk.
      covers: [
        "the database: people, keys, sessions, the ledger and balances, the queue, the audit log",
        "every project's source: agents, flows, knowledge, skills, tools, memory",
        "each project's git history",
        "state/ and run records",
        "storage/ files",
        "the organization's encrypted secrets (the vault)",
      ],
      excludes: [...NEVER_COVERED],
    };
  }
  const s3 = process.env.FOLDRUN_STORAGE_DRIVER === "s3";
  const n = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);
  return {
    mode: "nightly",
    schedule: process.env.FOLDRUN_BACKUP_SCHEDULE || "nightly at 03:30, the server's time",
    keepLocal: n(process.env.FOLDRUN_BACKUP_KEEP, 14),
    keepOffsiteDays: process.env.FOLDRUN_BACKUP_OFFSITE_DAYS === "0" ? null : n(process.env.FOLDRUN_BACKUP_OFFSITE_DAYS, 15),
    restoreDays: null,
    objectDays: null,
    // backup.sh seals every file with age before it leaves the server and
    // refuses to run without a recipient, so this is the job's rule, not a
    // setting. Each archive's own row says whether IT was sealed — the ones
    // taken before this rule landed were not.
    encrypted: true,
    covers: [
      "every project's source: agents, flows, knowledge, skills, tools, memory",
      "each project's git history",
      "state/ and run records",
      s3 ? "the storage index (which files exist); the file bytes are in object storage, not in this archive" : "storage/ files",
      "the organization's encrypted secrets (the vault)",
      "the database: people, keys, sessions, the ledger and balances, the queue, the audit log",
    ],
    excludes: [
      ...(s3 ? ["storage file bytes, which live in object storage (S3/R2) and are not copied by the nightly job"] : []),
      ...NEVER_COVERED,
    ],
  };
}

const backupsFile = () => path.join(dataRoot(), "backups.jsonl");
const requestsFile = () => path.join(dataRoot(), "restore-requests.jsonl");

function readJsonl<T>(file: string): T[] {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as T];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

function appendJsonl(file: string, row: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

type Notification = { notificationFor: string; notified: boolean };

async function appendRestoreEvent(event: RestoreRequest | Notification) {
  const file = requestsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await withStoreLock(file + ".sqlite", async () => {
    // A leading newline also isolates a partial tail left by an interrupted append.
    const first = !fs.existsSync(file);
    fs.appendFileSync(file, `\n${JSON.stringify(event)}\n`, { mode: 0o600, flush: true });
    if (first) {
      const parent = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  });
}

function restoreRows(): RestoreRequest[] {
  const rows = new Map<string, RestoreRequest>();
  for (const event of readJsonl<RestoreRequest | Notification>(requestsFile())) {
    if ("notificationFor" in event) {
      const row = rows.get(event.notificationFor);
      if (row) row.notified = event.notified;
    } else {
      rows.set(event.id, event);
    }
  }
  return [...rows.values()];
}

function normalise(r: Partial<BackupRecord> & { at: string; archive: string }): BackupRecord {
  return {
    id: r.id ?? r.archive,
    at: new Date(r.at).toISOString(),
    archive: r.archive,
    bytes: r.bytes ?? null,
    sha256: r.sha256 ?? null,
    files: r.files ?? null,
    runs: r.runs ?? null,
    kinds: (r.kinds ?? ["files"]) as BackupKind[],
    accounts: r.accounts ?? [],
    verified: Boolean(r.verified),
    offsite: r.offsite ?? null,
    keepDays: r.keepDays ?? null,
    encrypted: Boolean(r.encrypted),
    recipient: r.recipient ?? null,
  };
}

/** Record one verified archive. What backup.sh does with psql; here for
 *  tests and for an operator recording an archive taken by hand. */
export async function recordBackup(rec: Partial<BackupRecord> & { at: string; archive: string }): Promise<BackupRecord> {
  const row = normalise(rec);
  if (!databaseEnabled()) {
    appendJsonl(backupsFile(), row);
    return row;
  }
  await ormRequired()
    .insert(backups)
    .values({ ...row, at: new Date(row.at) })
    .onConflictDoNothing({ target: backups.id });
  return row;
}

/** One archive as an account sees it. `accounts` names this account only:
 *  one archive holds every account on the server, and listing the rest told
 *  each customer who else is on the box. `bytes`, `files` and `runs` are
 *  null for the same reason (30 Oct 2026): the job measures the whole
 *  archive — its size, every entry, every run record of every account — so
 *  they told each customer how big the install is and how much it runs.
 *  There are no per-account numbers to give instead. */
function asSeenBy(tenant: string, r: BackupRecord): BackupRecord {
  return { ...r, accounts: [tenant], bytes: null, files: null, runs: null };
}

/** The archives that hold this account, newest first, as asSeenBy shows them. */
export async function listBackups(tenant: string, limit = 60): Promise<BackupRecord[]> {
  if (!databaseEnabled()) {
    return readJsonl<BackupRecord>(backupsFile())
      .map((r) => normalise(r))
      .filter((r) => r.accounts.includes(tenant))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit)
      .map((r) => asSeenBy(tenant, r));
  }
  const rows = await ormRequired()
    .select()
    .from(backups)
    .where(sql`${backups.accounts} @> ${JSON.stringify([tenant])}::jsonb`)
    .orderBy(desc(backups.at))
    .limit(limit);
  return rows.map((r) =>
    asSeenBy(
      tenant,
      normalise({
        ...r,
        at: r.at.toISOString(),
        kinds: r.kinds as BackupKind[],
        accounts: [tenant],
      }),
    ),
  );
}

export async function createRestoreRequest(input: {
  tenant: string;
  workspace?: string | null;
  target: string;
  backupId?: string | null;
  what: string;
  note?: string | null;
  by: string;
}): Promise<RestoreRequest> {
  const row: RestoreRequest = {
    id: `rr_${crypto.randomBytes(8).toString("hex")}`,
    tenant: input.tenant,
    workspace: input.workspace ?? null,
    target: input.target,
    backupId: input.backupId ?? null,
    what: input.what,
    note: input.note ?? null,
    by: input.by,
    at: new Date().toISOString(),
    status: "requested",
    notified: false,
  };
  if (!databaseEnabled()) {
    await appendRestoreEvent(row);
    return row;
  }
  await ormRequired().insert(restoreRequests).values({ ...row, at: new Date(row.at) });
  return row;
}

/** Say whether the operator was mailed, once the mail has been tried. */
export async function markRestoreRequestNotified(id: string, notified: boolean): Promise<void> {
  if (!databaseEnabled()) {
    await appendRestoreEvent({ notificationFor: id, notified });
    return;
  }
  await ormRequired().update(restoreRequests).set({ notified }).where(eq(restoreRequests.id, id));
}

export async function listRestoreRequests(tenant: string, limit = 20): Promise<RestoreRequest[]> {
  if (!databaseEnabled()) {
    return restoreRows()
      .filter((r) => r.tenant === tenant)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit);
  }
  const rows = await ormRequired()
    .select()
    .from(restoreRequests)
    .where(eq(restoreRequests.tenant, tenant))
    .orderBy(desc(restoreRequests.at))
    .limit(limit);
  return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
}
