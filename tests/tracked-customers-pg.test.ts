// End customers tracked (plan limits slice 1b, tracked-customers.ts) against
// Postgres, in the public build (no plans: never enforced): every sighting
// recorded once, forget and add, the list paged, the import of ids already
// in use (made requests only, review keys parsed, run records, tombstones
// kept, a deleted account's evidence fenced), the prune that records first,
// a silent role resetting the marker, and a failed write refusing.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/tracked-customers-pg.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const live = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-tracked-"));
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

const T = "trk-acme";
/** An account is there when it has a person or a folder: a folder here. */
const account = (tenant: string) => fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk"), { recursive: true });

async function setup() {
  const db = await import("../src/db.ts");
  await db.migrate();
  const q = db.ormRequired();
  await q.execute(`DELETE FROM tracked_customers WHERE tenant LIKE 'trk-%'`);
  await q.execute(`DELETE FROM customer_import WHERE tenant LIKE 'trk-%' OR tenant = ''`);
  await q.execute(`DELETE FROM customer_tracking`);
  await q.execute(`DELETE FROM run_requests WHERE tenant LIKE 'trk-%'`);
  await q.execute(`DELETE FROM review_calls WHERE tenant LIKE 'trk-%'`);
  await q.execute(`DELETE FROM run_records WHERE tenant LIKE 'trk-%'`);
  await q.execute(`DELETE FROM platform_settings WHERE key LIKE 'plans.end_customers_%'`);
  await q.execute(`DELETE FROM memberships WHERE tenant LIKE 'trk-%'`);
  await q.execute(`DELETE FROM audit_log WHERE tenant LIKE 'trk-%'`);
  account(T);
  const t = await import("../src/tracked-customers.ts");
  // The shared test database holds other files' accounts: this file's import reads its own.
  t.importOnlyForTests((x) => x.startsWith("trk-"));
  const rows = async (tenant = T) => (await q.execute(`SELECT customer, via, forgotten_at IS NULL AS live, revived_at IS NOT NULL AS revived, first_seen_at FROM tracked_customers WHERE tenant = '${tenant}' ORDER BY customer`)).rows as { customer: string; via: string; live: boolean; revived: boolean; first_seen_at: Date }[];
  return { q, t, rows };
}

test("record-only: a sighting is recorded once; forget frees it, a sighting after revives it; add answers per id; the list pages by date and id", live, async () => {
  const { t, rows } = await setup();
  assert.equal(await t.trackCustomer(T, "c-1", "gateway"), "inserted");
  assert.equal(await t.trackCustomer(T, "c-1", "run"), "tracked");
  assert.equal(await t.trackCustomer(T, "c-2", "run"), "inserted");
  assert.deepEqual((await rows()).map((r) => [r.customer, r.via, r.live]), [["c-1", "gateway", true], ["c-2", "run", true]]);
  assert.equal(await t.trackedCount(T), 2);
  assert.deepEqual(await t.forgetTrackedCustomers(T, ["c-1", "nope"], "ana"), [{ customer: "c-1", result: "forgotten" }, { customer: "nope", result: "not_tracked" }]);
  assert.equal(await t.trackedCount(T), 1);
  assert.equal(await t.trackCustomer(T, "c-1", "gateway"), "inserted", "named again after a forget: a new one");
  assert.equal((await rows()).find((r) => r.customer === "c-1")!.revived, true);
  assert.deepEqual(
    (await t.addTrackedCustomers(T, ["c-3", "c-2", "."], "ana")).map((r) => [r.customer, r.result]),
    [["c-3", "added"], ["c-2", "already"], [".", "added"]],
  );
  const first = await t.listTrackedCustomers(T, { limit: 2 });
  assert.equal(first.customers.length, 2);
  assert.ok(first.next);
  const rest = await t.listTrackedCustomers(T, { limit: 2, cursor: first.next });
  const all = [...first.customers, ...rest.customers].map((c) => c.customer).sort();
  assert.deepEqual(all, [".", "c-1", "c-2", "c-3"], "every live id once, across pages");
  assert.equal((await t.customerTrackingStatus()).phase, "record-only");
});

test("an account that is gone (no person, no folder) records nothing; its delete removes its rows and fences what it left", live, async () => {
  const { q, t, rows } = await setup();
  assert.equal(await t.trackCustomer("trk-ghost", "c-1", "gateway"), "tracked");
  assert.deepEqual(await rows("trk-ghost"), []);
  await t.trackCustomer(T, "c-1", "gateway");
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer, created_at) VALUES ('${T}', 'desk', 'r-old', 'run-old', 'f', true, 'c-old', now() - interval '1 hour')`);
  await t.deleteTenantTracking(T);
  assert.deepEqual(await rows(), []);
  // A request let in before the delete records nothing after it.
  assert.equal(await t.trackCustomer(T, "c-late", "gateway", { authorizedAt: Date.now() - 60_000 }), "tracked");
  assert.deepEqual(await rows(), []);
  // The name given again: a person in it reopens the account.
  await q.execute(`INSERT INTO memberships (id, user_id, tenant) VALUES ('m-trk', 'u-trk', '${T}') ON CONFLICT DO NOTHING`);
  // A name given again: the old account's made request is not imported.
  await t.customerImportRun({ budgetMs: 60_000 });
  assert.deepEqual((await rows()).map((r) => r.customer), [], "evidence from before the delete stays out");
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer) VALUES ('${T}', 'desk', 'r-new', 'run-new', 'f', true, 'c-new')`);
  await q.execute(`DELETE FROM customer_import`);
  await q.execute(`UPDATE customer_tracking SET data = data - 'pass1At' WHERE key = 'install'`);
  await t.customerImportRun({ budgetMs: 60_000 });
  assert.deepEqual((await rows()).map((r) => r.customer), ["c-new"]);
});

test("a delete made before this release (only its audit entry) fences what that account left too", live, async () => {
  const { q, t, rows } = await setup();
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer, created_at) VALUES ('${T}', 'desk', 'r-before', 'run-b', 'f', true, 'c-before', now() - interval '2 days'), ('${T}', 'desk', 'r-after', 'run-a', 'f', true, 'c-after', now())`);
  await q.execute(`INSERT INTO audit_log (tenant, actor, action, subject, at) VALUES ('${T}', 'op', 'tenant.deleted', '${T}', now() - interval '1 day')`);
  await t.customerImportRun({ budgetMs: 60_000 });
  assert.deepEqual((await rows()).map((r) => r.customer), ["c-after"]);
});

test("pass 1 imports every source in batches, made requests only, review keys parsed, run records; a tombstone stays, and a revived row keeps its date", live, async () => {
  const { q, t, rows } = await setup();
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer) VALUES ('${T}', 'desk', 'r-1', 'run-1', 'f', true, 'c-made'), ('${T}', 'desk', 'r-2', 'run-2', 'f', false, 'c-unmade')`);
  await q.execute(`INSERT INTO review_calls (tenant, invocation, input_hash, owner, state) VALUES ('${T}', 'review|key-1|c-review|idem-1', 'h', 'o', 'done'), ('${T}', 'docs|key-1||idem-2', 'h', 'o', 'done')`);
  await q.execute(`INSERT INTO run_records (tenant, workspace, run_id, status, started_at, summary, record) VALUES ('${T}', 'desk', 'run-9', 'completed', '2026-11-01T00:00:00.000Z', '{"customer":"c-run"}', '{}')`);
  // A forgotten id is a tombstone: no import revives it.
  await t.trackCustomer(T, "c-gone", "gateway");
  await t.forgetTrackedCustomers(T, ["c-gone"], "ana");
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer) VALUES ('${T}', 'desk', 'r-3', 'run-3', 'f', true, 'c-gone')`);
  // A revived id keeps its own date.
  await t.trackCustomer(T, "c-back", "gateway");
  await t.forgetTrackedCustomers(T, ["c-back"], "ana");
  await t.trackCustomer(T, "c-back", "gateway");
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer, created_at) VALUES ('${T}', 'desk', 'r-4', 'run-4', 'f', true, 'c-back', '2026-01-01')`);
  const r = await t.customerImportRun({ budgetMs: 60_000 });
  assert.equal(r.phase, "record-only", "pass 1 done; no record-only settings, so never past it");
  const got = await rows();
  assert.deepEqual(got.filter((x) => x.live).map((x) => x.customer), ["c-back", "c-made", "c-review", "c-run"]);
  assert.equal(got.find((x) => x.customer === "c-gone")!.live, false, "the tombstone stays");
  assert.ok(new Date(got.find((x) => x.customer === "c-back")!.first_seen_at).getUTCFullYear() >= 2026 && new Date(got.find((x) => x.customer === "c-back")!.first_seen_at).getTime() > Date.parse("2026-06-01"), "a revived row is not backdated");
  const m = (await q.execute(`SELECT data FROM customer_tracking WHERE key = 'install'`)).rows[0] as { data: { pass1At?: string } };
  assert.ok(m.data.pass1At, "pass 1 marked done");
});

test("the import resumes from its cursor: a unit a run left part way goes on from the last id it committed", live, async () => {
  const { q, t, rows } = await setup();
  const values = Array.from({ length: 1203 }, (_, i) => `('${T}', 'desk', 'rq-${i}', 'run-${i}', 'f', true, 'c-${String(i).padStart(5, "0")}')`).join(",");
  await q.execute(`INSERT INTO run_requests (tenant, workspace, request, run_id, flow, made, customer) VALUES ${values}`);
  // As if an earlier run committed batches up to c-00599 and stopped.
  await q.execute(`INSERT INTO customer_tracking (key, data) VALUES ('install', '{"generation": 1}')`);
  await q.execute(`INSERT INTO customer_import (attempt, tenant, unit, cursor) VALUES ('g1:1', '${T}', 'run_requests', 'c-00599')`);
  await t.customerImportRun({ budgetMs: 60_000 });
  const got = (await rows()).map((r) => r.customer);
  assert.equal(got.length, 603, "only the ids after the cursor: c-00600 to c-01202");
  assert.equal(got[0], "c-00600");
  const cp = (await q.execute(`SELECT cursor, done_at FROM customer_import WHERE tenant = '${T}' AND unit = 'run_requests'`)).rows[0] as { cursor: string; done_at: unknown };
  assert.ok(cp.done_at, "done");
  assert.equal(cp.cursor, "c-01202");
});

test("a prune records the id it deletes first (until readiness), and never revives a tombstone", live, async () => {
  const { q, t, rows } = await setup();
  await q.execute(`INSERT INTO review_calls (tenant, invocation, input_hash, owner, state, created_at) VALUES ('${T}', 'review|k|c-pruned|i', 'h', 'o', 'done', now() - interval '400 days')`);
  const { claimReview } = await import("../src/review-calls.ts");
  await claimReview(T, "review|k|c-new|j", "h2");
  assert.deepEqual((await q.execute(`SELECT invocation FROM review_calls WHERE tenant = '${T}' AND invocation LIKE '%c-pruned%'`)).rows, [], "the old claim is gone");
  assert.ok((await rows()).some((r) => r.customer === "c-pruned" && r.live), "its id recorded before it went");
  await t.captureBeforePrune(null, [{ tenant: T, customer: "c-x", at: new Date() }]);
  await t.forgetTrackedCustomers(T, ["c-x"], "ana");
  await t.captureBeforePrune(null, [{ tenant: T, customer: "c-x", at: new Date() }]);
  assert.equal((await rows()).find((r) => r.customer === "c-x")!.live, false);
});

test("a role silent past 15 minutes resets the marker: a new generation, nothing enforced until the setting is set again", live, async () => {
  const { q, t } = await setup();
  await q.execute(`INSERT INTO customer_tracking (key, data) VALUES ('install', '{"generation": 3, "pass1At": "2026-01-01T00:00:00Z", "readyAt": "2026-02-01T00:00:00Z", "revision": "1:2"}'), ('beat:gateway', jsonb_build_object('at', now() - interval '20 minutes')), ('beat:web', jsonb_build_object('at', now()))`);
  assert.equal(await t.checkBeats(), true);
  const m = (await q.execute(`SELECT data FROM customer_tracking WHERE key = 'install'`)).rows[0] as { data: Record<string, unknown> };
  assert.equal(m.data.generation, 4);
  assert.ok(m.data.resetAt);
  assert.equal(m.data.readyAt, undefined);
  assert.equal(m.data.pass1At, undefined, "pass 1 runs again for the new generation");
  assert.deepEqual((await q.execute(`SELECT key FROM customer_tracking WHERE key LIKE 'beat:%' ORDER BY key`)).rows.map((r) => (r as { key: string }).key), ["beat:web"], "the stale beat goes, the live one stays");
  assert.equal(await t.checkBeats(), false, "nothing more to reset");
});

test("enforcement needs the readiness marker earned under the settings rows' own revision: a write of the same value withdraws it", live, async () => {
  const { q, t } = await setup();
  const set = async (key: string, value: unknown) =>
    q.execute(`INSERT INTO platform_settings (key, value, updated_by) VALUES ('${key}', '${JSON.stringify(value)}'::jsonb, 't') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, version = nextval('platform_settings_version_seq')`);
  await set("plans.end_customers_recording_from", "2026-01-01T00:00Z");
  await set("plans.end_customers_record_days", 30);
  const v = (await q.execute(`SELECT key, version::text AS v FROM platform_settings WHERE key LIKE 'plans.end_customers_%' ORDER BY key`)).rows as { key: string; v: string }[];
  const rev = `${v.find((x) => x.key.endsWith("recording_from"))!.v}:${v.find((x) => x.key.endsWith("record_days"))!.v}`;
  const rec = { from: Date.parse("2026-01-01T00:00Z"), days: 30, revision: rev };
  assert.equal(t.enforcingUnder({ generation: 1, readyAt: "2026-02-01T00:00:00Z", revision: rev }, rec), true);
  assert.equal(t.enforcingUnder({ generation: 1, readyAt: "2026-02-01T00:00:00Z", revision: "0:0" }, rec), false, "another revision");
  assert.equal(t.enforcingUnder({ generation: 1, readyAt: null, revision: rev }, rec), false, "not ready");
  assert.equal(t.enforcingUnder({ generation: 1, readyAt: "2026-02-01T00:00:00Z", revision: rev, resetAt: "2026-06-01T00:00:00Z" }, rec), false, "set before the reset");
  // Pass 1 and the period are over: pass 2 runs, then readiness under this revision.
  await t.customerImportRun({ budgetMs: 60_000 });
  const r = await t.customerImportRun({ budgetMs: 60_000 });
  assert.equal(r.phase, "ready");
  const m = (await q.execute(`SELECT data FROM customer_tracking WHERE key = 'install'`)).rows[0] as { data: { revision?: string; readyAt?: string } };
  assert.equal(m.data.revision, rev);
  assert.ok(m.data.readyAt);
  // The same value written again is another revision: not enforcing.
  await set("plans.end_customers_record_days", 30);
  assert.equal((await t.customerTrackingStatus()).phase, "record-only");
  // Cleared: record only.
  await q.execute(`DELETE FROM platform_settings WHERE key = 'plans.end_customers_recording_from'`);
  assert.equal((await t.customerTrackingStatus()).phase, "record-only");
});

test("no plans sold (the public build): even ready, a new id is never refused", live, async () => {
  const { q, t } = await setup();
  await q.execute(`INSERT INTO platform_settings (key, value, updated_by) VALUES ('plans.end_customers_recording_from', '"2026-01-01T00:00Z"'::jsonb, 't'), ('plans.end_customers_record_days', '1'::jsonb, 't')`);
  for (let i = 0; i < 3; i++) await t.customerImportRun({ budgetMs: 60_000 });
  assert.equal((await t.customerTrackingStatus()).phase, "enforced");
  for (let i = 0; i < 5; i++) assert.equal(await t.trackCustomer(T, `n-${i}`, "gateway"), "inserted");
});

test("a tracking write that fails refuses the call (503 customer_unrecorded): a call served is always recorded first", live, async () => {
  const { q, t } = await setup();
  await q.execute(`ALTER TABLE tracked_customers RENAME TO tracked_customers_away`);
  try {
    await assert.rejects(t.trackCustomer(T, "c-1", "gateway"), (e: unknown) => e instanceof t.TrackingUnavailable && e.status === 503 && e.code === "customer_unrecorded");
  } finally {
    await q.execute(`ALTER TABLE tracked_customers_away RENAME TO tracked_customers`);
  }
});
