// Deleting an organization leaves nothing of it: a row is put in every table
// that has a tenant column, the organization is deleted, and whatever is still
// there must be on the list below, with its reason (security review, 26 Dec
// 2026: assistant chats, customer blocks and limits and secret checks stayed).
// A new table fails this test until the delete covers it or it is listed.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/tenant-delete-every-table-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-delall-"));

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
  delete process.env.FOLDRUN_PG_LISTEN;
}

/** What outlives an organization, and why. */
const MONEY = "money: what was charged and paid is kept for accounting";
const SWEPT = "in flight only: ended with the organization or its keys, and its own sweep removes the row within a day";
const HISTORY = "removed by dropTenantRevisions, with the history's store (off in this test)";
const KEPT: Record<string, string> = {
  audit_log: "the audit of what was done, the delete included",
  api_keys: "revoked; the spend and the audit name them",
  sessions: "revoked in the people step",
  support_views: "which operator looked, and why: the operator's own audit",
  ledger: MONEY, wallets: MONEY, model_usage: MONEY, model_spend: MONEY, meter_closes: MONEY, reservations: MONEY,
  run_executions: MONEY, hold_funding: MONEY, coding_plans: MONEY, plan_renewal_attempts: MONEY,
  plan_request_receipts: MONEY, partner_topups: MONEY, stripe_events: MONEY, login_pool_calls: MONEY,
  code_jobs: "its hold settles from the row; what it ran and printed is wiped in the people step",
  code_containers: SWEPT, tool_calls: SWEPT, review_calls: SWEPT, browse_jobs: SWEPT, tool_leases: SWEPT, pod_reservations: SWEPT,
  blob_pins: HISTORY, blob_sweep_marks: HISTORY, workspace_heads: HISTORY, workspace_ops: HISTORY, workspace_revisions: HISTORY,
  revision_journal: HISTORY, run_outputs: HISTORY,
  records_routing: "which store its records were in",
  oidc_keys: "the install's own signing keys: only ever under @install",
  mcp_oauth_clients: "the install's registered apps: only ever under @install",
  mcp_oauth_tokens: "under @install; the organization's are found by the record (below)",
};

/** Made by billing's migrations: the public edition, which GitHub tests, has none of them; the hosted one has all. */
const BILLING = ["meter_closes", "run_executions", "hold_funding", "coding_plans", "plan_renewal_attempts", "plan_request_receipts", "partner_topups", "login_pool_calls"];

test("deleting an organization leaves no row of it in any table but the ones kept on purpose", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const db = ormRequired();
  const tenant = `delall${Date.now()}`;
  const cols = (await db.execute(sql`
    select c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default, c.is_identity, c.is_generated
    from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
    order by c.table_name, c.ordinal_position`)).rows as Record<string, string | null>[];
  // organization_deletions is the delete's own checkpoint: it writes and removes it.
  const tables = [...new Set(cols.filter((c) => c.column_name === "tenant" && c.table_name !== "organization_deletions").map((c) => c.table_name as string))];
  assert.ok(tables.length > 60, `${tables.length} tables with a tenant`);
  // A column held to a few words takes the first its check names.
  const checks = (await db.execute(sql`select conrelid::regclass::text as t, pg_get_constraintdef(oid) as def from pg_constraint where contype = 'c'`)).rows as { t: string; def: string }[];
  const word = (c: Record<string, string | null>) => {
    for (const k of checks) {
      const m = k.t.replaceAll('"', "") === c.table_name ? new RegExp(`\\b${c.column_name}\\)?(?:::text)? = (?:ANY \\(+ARRAY\\[)?'([^']+)'`).exec(k.def) : null;
      if (m) return m[1];
    }
    return null;
  };
  const value = (c: Record<string, string | null>) => {
    if (c.column_name === "tenant") return `'${tenant}'`;
    const one = word(c);
    if (one) return `'${one}'`;
    if (c.data_type === "ARRAY") return "'{}'";
    if (/json/.test(c.data_type!)) return `'{}'::${c.data_type}`;
    if (/timestamp|^date/.test(c.data_type!)) return "now()";
    if (/int|numeric|double|real/.test(c.data_type!)) return "0";
    if (c.data_type === "boolean") return "false";
    if (c.data_type === "bytea") return "'\\x00'::bytea";
    if (c.data_type === "uuid") return "gen_random_uuid()";
    return `'${tenant}-x'`;
  };
  const seeded: string[] = [], not: string[] = [];
  for (const table of tables) {
    const need = cols.filter((c) => c.table_name === table && c.is_generated !== "ALWAYS" && c.is_identity !== "YES" && (c.column_name === "tenant" || (c.is_nullable === "NO" && c.column_default === null)));
    try {
      await db.transaction(async (t) => {
        // The rows stand alone: what they point at is not made.
        await t.execute(sql`set local session_replication_role = replica`);
        await t.execute(sql.raw(`insert into "${table}" (${need.map((c) => `"${c.column_name}"`).join(", ")}) values (${need.map(value).join(", ")})`));
      });
      seeded.push(table);
    } catch (err) {
      not.push(`${table}: ${(err as { cause?: Error }).cause?.message ?? (err as Error).message}`);
    }
  }
  assert.deepEqual(not, [], "every table took a row");
  const token = (key: string, of: string) => db.execute(sql`insert into mcp_oauth_tokens (tenant, key, record) values ('@install', ${key}, ${JSON.stringify({ kind: "refresh", tenant: of })}::jsonb)`);
  await token(`${tenant}-mine`, tenant);
  await token(`${tenant}-other`, `${tenant}other`);
  await db.execute(sql`insert into customer_limits (tenant, limits, updated_by) values (${tenant + "other"}, '{}', 'x')`);
  const { deleteTenant } = await import("../src/tenant-delete.ts");
  await deleteTenant(tenant, { confirm: tenant, by: "test" });
  const left: string[] = [];
  for (const table of seeded) {
    if ((await db.execute(sql.raw(`select 1 from "${table}" where tenant = '${tenant}' limit 1`))).rows.length) left.push(table);
  }
  assert.deepEqual(left.filter((t) => !Object.hasOwn(KEPT, t)), [], "left behind and not on the list");
  const noBilling = !BILLING.some((t) => tables.includes(t));
  assert.deepEqual(Object.keys(KEPT).filter((t) => !left.includes(t) && !(noBilling && BILLING.includes(t))), [], "on the list, but deleted or gone: take it off");
  const tokens = (await db.execute(sql`delete from mcp_oauth_tokens where key like ${tenant + "-%"} and tenant = '@install' returning key`)).rows.map((r) => r.key);
  assert.deepEqual(tokens, [`${tenant}-other`], "its own tokens are gone, another organization's stay");
  assert.equal((await db.execute(sql`delete from customer_limits where tenant = ${tenant + "other"} returning tenant`)).rows.length, 1, "another organization's rows stay");
  for (const t of left) await db.execute(sql.raw(`delete from "${t}" where tenant = '${tenant}'`)).catch(() => undefined);
});
