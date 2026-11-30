// FOL-595 slice 1, in Postgres: the payer columns (migration 0082_payer) on
// model_usage, the ledger and reservations are written and read back, and a
// foldrun login key's maker is found as a member by the database's people.
// The file store's half is payer.test.ts.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/payer-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-payer-db-"));
delete process.env.FOLDRUN_BILLING;
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

const tenant = `payer${Date.now().toString(36)}`;

test("the ledger keeps a line's payer through all four places it lists columns; a line with none reads back with none", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const l = await import("../src/ledger-db.ts");
  assert.equal(await l.appendDb(tenant, { t: "2026-11-30T00:00:00.000Z", kind: "run", usd: -0.5, runId: "run-a", key: "run:run-a", payer: "u_ana" }), true);
  assert.equal(await l.appendDb(tenant, { t: "2026-11-30T00:00:01.000Z", kind: "topup", usd: 5, key: "topup:x" }), true);
  const lines = await l.readLedgerDb(tenant);
  assert.equal(lines.find((e) => e.runId === "run-a")?.payer, "u_ana");
  assert.equal("payer" in lines.find((e) => e.kind === "topup")!, false, "unattributed: no field at all");
});

test("a model call held in the database keeps its payer, and its claim reads it back", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const usage = await import("../src/model-usage.ts");
  const base = { tenant, kind: "run" as const, runId: "run-m", step: 0, provider: "anthropic", model: "claude-x", estimateUsd: 0.01, priceVersion: 1 };
  const a = await usage.reserveCall({ ...base, payer: "u_ana" }, 0);
  const b = await usage.reserveCall(base, 0);
  assert.ok(a.ok && b.ok);
  const rows = await usage.callsOfRun(tenant, "run-m");
  assert.equal(rows.find((r) => r.id === (a.ok ? a.id : ""))?.payer, "u_ana");
  assert.equal(rows.find((r) => r.id === (b.ok ? b.id : ""))?.payer ?? null, null);
});

test("a run's hold keeps the member it was admitted for", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const ws = path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces/desk");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\nbudget: 50\n---\n");
  const r = await import("../src/reservations.ts");
  const id = await r.reserveAdmission(tenant, "desk", "nightly", "u_ana");
  const none = await r.reserveAdmission(tenant, "desk", "nightly");
  const holds = await r.listReservations(tenant);
  assert.equal(holds.find((h) => h.id === id)?.payer, "u_ana");
  assert.equal(holds.find((h) => h.id === none)?.payer ?? null, null);
  const { sql } = await import("drizzle-orm");
  await ormRequired().execute(sql`DELETE FROM reservations WHERE tenant = ${tenant}`);
});

test("a foldrun login key's maker is found as a member in the database: home account or joined, never one they are not in", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const db = ormRequired();
  const ana = `u_${tenant}_ana`;
  const bo = `u_${tenant}_bo`;
  await db.execute(sql`INSERT INTO users (id, email, tenant, salt, hash, created_at) VALUES (${ana}, ${`ana@${tenant}.test`}, ${tenant}, 's', 'h', '2026-11-01T00:00:00Z'), (${bo}, ${`bo@${tenant}.test`}, ${tenant + "-else"}, 's', 'h', '2026-10-01T00:00:00Z')`);
  await db.execute(sql`INSERT INTO memberships (id, user_id, tenant, role, created_at) VALUES ('m1', ${bo}, ${tenant}, 'editor', '2026-11-10T00:00:00Z')`);
  try {
    const { memberIdOf } = await import("../src/member-payer.ts");
    assert.equal(await memberIdOf(tenant, `ANA@${tenant}.test`), ana);
    assert.equal(await memberIdOf(tenant, `bo@${tenant}.test`, "2026-11-20T00:00:00.000Z"), bo, "joined");
    assert.equal(await memberIdOf(tenant, `bo@${tenant}.test`, "2026-11-05T00:00:00.000Z"), null, "a key older than the stay");
    assert.equal(await memberIdOf(tenant + "-other", `ana@${tenant}.test`), null);
  } finally {
    await db.execute(sql`DELETE FROM memberships WHERE user_id = ${bo}`);
    await db.execute(sql`DELETE FROM users WHERE id IN (${ana}, ${bo})`);
  }
});

test("teardown", opts, async () => {
  const { ormRequired, db } = await import("../src/db.ts");
  const { sql } = await import("drizzle-orm");
  await ormRequired().execute(sql`DELETE FROM ledger WHERE tenant = ${tenant}`);
  await ormRequired().execute(sql`DELETE FROM model_usage WHERE tenant = ${tenant}`);
  await db()?.end();
});
