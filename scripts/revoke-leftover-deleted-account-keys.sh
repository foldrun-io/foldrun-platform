#!/usr/bin/env bash
# FOL-490: revoke the API keys still working in accounts that were deleted
# before deleteTenant revoked them. Same selection as
# scripts/sql/leftover-deleted-account-keys.sql (read that first).
#
#   DATABASE_URL=postgres://… bash scripts/revoke-leftover-deleted-account-keys.sh            # prints, changes nothing
#   DATABASE_URL=postgres://… bash scripts/revoke-leftover-deleted-account-keys.sh --apply    # revokes, one transaction
#
# Without --apply the whole run is a READ ONLY transaction. With it, only
# api_keys.revoked_at is set (where it was null), the rows stay, and each id is
# announced on foldrun_api_key so every pod drops its cached copy at commit.
# An account whose delete failed halfway also matches (people_left > 0): those
# are skipped here and listed; look at them by hand.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL}"
mode=dry
case "${1:-}" in
  "") ;;
  --apply) mode=apply ;;
  *) echo "usage: $0 [--apply]" >&2; exit 2 ;;
esac

# Keys of accounts with no person left, created before the last delete.
PICK="
  SELECT k.id, k.tenant, k.prefix, k.label, k.created_at, d.last_deleted_at
  FROM api_keys k
  JOIN (SELECT tenant, max(at) AS last_deleted_at FROM audit_log
        WHERE action = 'tenant.deleted' AND tenant IS NOT NULL GROUP BY tenant) d ON d.tenant = k.tenant
  WHERE k.revoked_at IS NULL AND k.deleted_at IS NULL AND k.created_at < d.last_deleted_at
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.tenant = k.tenant)"

if [ "$mode" = dry ]; then
  echo "DRY RUN (read only). Keys that would be revoked:"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X <<SQL
BEGIN READ ONLY;
SELECT tenant, id, prefix, label, created_at, last_deleted_at FROM ($PICK) p ORDER BY tenant, created_at;
SELECT count(*) AS would_revoke FROM ($PICK) p;
SELECT k.tenant, k.id, (SELECT count(*) FROM users u WHERE u.tenant = k.tenant) AS people_left
  FROM api_keys k JOIN (SELECT tenant, max(at) AS last_deleted_at FROM audit_log WHERE action = 'tenant.deleted' AND tenant IS NOT NULL GROUP BY tenant) d ON d.tenant = k.tenant
  WHERE k.revoked_at IS NULL AND k.deleted_at IS NULL AND k.created_at < d.last_deleted_at
    AND EXISTS (SELECT 1 FROM users u WHERE u.tenant = k.tenant);
ROLLBACK;
SQL
  echo "Nothing changed. Run with --apply to revoke the first list (the last list, if any, is skipped)."
  exit 0
fi

echo "APPLY: revoking in one transaction"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X <<SQL
BEGIN;
WITH hit AS (
  UPDATE api_keys SET revoked_at = now()
  WHERE id IN (SELECT id FROM ($PICK) p) AND revoked_at IS NULL
  RETURNING id, tenant
)
-- the announcement is part of the selected row: an unreferenced SELECT in a
-- WITH is never run
SELECT tenant, id, pg_notify('foldrun_api_key', id) IS NOT NULL AS announced FROM hit ORDER BY tenant, id;
COMMIT;
SQL
echo "Done."
