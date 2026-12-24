// The platform's own small bookkeeping, as rows (FOL-126, 13 Nov 2026): what
// was a file per account on the shared volume and read by whichever pod came
// next — the day an account's daily lines were written (`.accrued`), runs
// whose charge did not settle (`unsettled/<run>.json`), which pause each flow
// was told about (`.paused-notices.json`), what the runtime warm-up found
// (`.runtime-status.json`), the day the audit log was last pruned. With a
// database each is a `platform_marks` row; without one, the caller keeps its
// file. A row is read before its file, and the old files are still read
// until they are gone, so nothing written before the change is missed.
//
// GOING BACK is one-way (Kousha's review, 14 Nov 2026). Migration 0059's note
// ("a release without it keeps its files") is about a release that runs
// without the table; it does NOT make a rollback past this change (platform
// 07bcd79) safe. Once rows exist, an older release reads only the files, and:
//   unsettled      a charge marked only as a row is never re-driven: money
//                  lost. Before going back, re-drive until no row is left
//                  (SELECT count(*) FROM platform_marks WHERE kind = 'unsettled').
//   avatar         a picture set since is a row and its file was removed: the
//                  older release shows none, and one deleted since comes back
//                  if an old file is still there.
//   pause-notice   a pause already told is told again, once.
//   pod-charge     the same as unsettled, for a pod that is gone.
//   accrued, runtime-status, audit-pruned, assistant-end
//                  harmless: the daily lines are idempotent per day, and the
//                  rest is rebuilt or redone.
// The migration's file cannot carry this (a released migration is never
// edited: migration-guard), so it is said here, beside the code.
//
// Synchronous on purpose: several callers are (the scheduler's gate, the
// warm-up status a page renders), so this goes through the same bridge as the
// records port (pg-sync.ts).

import { databaseEnabled } from "./db.ts";
import { pgSyncOne } from "./pg-sync.ts";

export type MarkKind = "accrued" | "unsettled" | "pause-notice" | "runtime-status" | "audit-pruned" | "avatar" | "assistant-end" | "file-expiry" | "project-move-setup" | "project-lifecycle" | "flow-proven" | "flow-first" | "flow-failing" | "flow-off" | "flow-secrets" | "pod-charge" | "session-read";

/** Rows to use: true with a database. */
export const marksInDatabase = (): boolean => databaseEnabled();

export function markGet<T>(tenant: string, kind: MarkKind, key = ""): T | undefined {
  const r = pgSyncOne("SELECT data FROM platform_marks WHERE tenant = $1 AND kind = $2 AND key = $3", [tenant, kind, key]);
  return r.rows[0] ? (r.rows[0].data as T) : undefined;
}

let failWrites = false;
/** Tests: every write throws, as with the database gone. */
export function failMarkWritesForTests(on: boolean): void {
  failWrites = on;
}

export function markPut(tenant: string, kind: MarkKind, key: string, data: unknown): void {
  if (failWrites) throw new Error("the database is not answering");
  pgSyncOne(
    `INSERT INTO platform_marks (tenant, kind, key, data) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (tenant, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [tenant, kind, key, JSON.stringify(data)],
  );
}

/** Set the key to `data` unless it already holds exactly that: true for the
 *  one caller that changed it (a notice is sent once, however many pods ask). */
export function markClaim(tenant: string, kind: MarkKind, key: string, data: unknown): boolean {
  const r = pgSyncOne(
    `INSERT INTO platform_marks (tenant, kind, key, data) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (tenant, kind, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()
       WHERE platform_marks.data IS DISTINCT FROM EXCLUDED.data
     RETURNING 1 AS changed`,
    [tenant, kind, key, JSON.stringify(data)],
  );
  return r.rows.length > 0;
}

/** Insert only when the key has no row: true for the one caller that wrote it. */
export function markInsert(tenant: string, kind: MarkKind, key: string, data: unknown): boolean {
  if (failWrites) throw new Error("the database is not answering");
  const r = pgSyncOne(
    `INSERT INTO platform_marks (tenant, kind, key, data) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (tenant, kind, key) DO NOTHING RETURNING 1 AS made`,
    [tenant, kind, key, JSON.stringify(data)],
  );
  return r.rows.length > 0;
}

export function markDelete(tenant: string, kind: MarkKind, key: string): void {
  pgSyncOne("DELETE FROM platform_marks WHERE tenant = $1 AND kind = $2 AND key = $3", [tenant, kind, key]);
}

/** Every mark of a kind, for one account or (tenant null) all of them. */
export function markList<T>(tenant: string | null, kind: MarkKind): { tenant: string; key: string; data: T }[] {
  const r =
    tenant === null
      ? pgSyncOne("SELECT tenant, key, data FROM platform_marks WHERE kind = $1 ORDER BY tenant, key", [kind])
      : pgSyncOne("SELECT tenant, key, data FROM platform_marks WHERE tenant = $1 AND kind = $2 ORDER BY key", [tenant, kind]);
  return r.rows.map((x) => ({ tenant: x.tenant as string, key: x.key as string, data: x.data as T }));
}

/** An account is deleted: its marks go with it, except the Git bundle
 * retirements its deletion queued (organization-repo.ts), which the retire
 * worker removes once the objects are gone. */
export function deleteTenantMarks(tenant: string): void {
  if (marksInDatabase()) pgSyncOne("DELETE FROM platform_marks WHERE tenant = $1 AND kind <> 'organization-git-retire'", [tenant]);
}
