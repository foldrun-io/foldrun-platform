-- FOL-490: API keys still working in an account that was deleted before
-- deleteTenant revoked them. READ-ONLY: one SELECT, nothing is changed.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--     -c 'SET TRANSACTION READ ONLY' -f scripts/sql/leftover-deleted-account-keys.sql
--
-- A key is listed when it is neither revoked nor deleted, was made before the
-- account's last "tenant.deleted" audit row, and the account has no person
-- left (a name signed up again since is a new account; its keys are newer than
-- the deletion and are not listed). deleteTenant audits BEFORE it destroys
-- anything, so an account whose delete failed halfway also shows here: look at
-- `people_left` and `last_deleted_at` before revoking anything.
SELECT k.tenant,
       k.id,
       k.prefix,
       k.label,
       k.created_by,
       k.created_at,
       k.last_used_at,
       d.last_deleted_at,
       (SELECT count(*) FROM users u WHERE u.tenant = k.tenant) AS people_left
FROM api_keys k
JOIN (
  SELECT tenant, max(at) AS last_deleted_at
  FROM audit_log
  WHERE action = 'tenant.deleted' AND tenant IS NOT NULL
  GROUP BY tenant
) d ON d.tenant = k.tenant
WHERE k.revoked_at IS NULL
  AND k.deleted_at IS NULL
  AND k.created_at < d.last_deleted_at
ORDER BY d.last_deleted_at DESC, k.tenant, k.created_at;
