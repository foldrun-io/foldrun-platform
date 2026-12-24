// What is known of a flow that has never worked, on real Postgres: which
// flows count as proven when their records may have been pruned, and one mail
// however many workers find a flow switched off (flow-proof.ts).
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/flow-proof-pg.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
const live = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
const DAY = 86400_000;

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-proof-"));
  process.env.FOLDRUN_RETENTION_DAYS = "90";
}

const q = async (text: string, values: unknown[] = []) => (await (await import("../src/db.ts")).db()!.query(text, values)).rows;
const wipe = async () => {
  for (const t of ["platform_marks", "run_records", "flow_state", "users", "ledger", "records_routing"]) await q(`DELETE FROM ${t} WHERE tenant LIKE 'proof-%'`);
};

if (url) {
  before(async () => {
    await (await import("../src/db.ts")).migrate();
    await wipe();
    const { registerPlatform } = await import("../../foldrun-core/src/platform.ts");
    const { pgRecords } = await import("../src/records-pg.ts");
    registerPlatform({ records: pgRecords({ routed: false }) });
  });
  after(async () => {
    await wipe();
    await (await import("../src/pg-sync.ts")).closePgSync();
    await (await import("../src/db.ts")).db()?.end();
  });
}

let n = 0;
/** An organization this many days old, with nothing in it. */
async function organization(days: number): Promise<string> {
  const T = `proof-${++n}`;
  await q("INSERT INTO users (id, email, tenant, salt, hash, created_at) VALUES ($1, $2, $1, '', '', $3)", [T, `${T}@example.test`, new Date(Date.now() - days * DAY)]);
  return T;
}
async function ran(T: string, status: string, ago: number, error = "boom"): Promise<string> {
  const id = `r${++n}`;
  const at = new Date(Date.now() - ago).toISOString();
  const { summarizeRun } = await import("../../foldrun-core/src/store.ts");
  const run = { id, flow: "digest", status, startedAt: at, finishedAt: at, steps: [{ agent: "a", group: 1, status, events: status === "failed" ? [{ t: at, type: "error", text: error }] : [], instruction: "", optional: false, result: null }] };
  await q("INSERT INTO run_records (tenant, workspace, run_id, flow, status, live, started_at, finished_at, summary, record) VALUES ($1,'desk',$2,'digest',$3,false,$4,$4,$5,$6)", [T, id, status, at, summarizeRun(run as never), run]);
  return id;
}
const cursor = async (T: string, ago: number) => (await import("../src/flow-state.ts")).patchCursor(T, "desk", "digest", { lastRunAt: Date.now() - ago });
const proven = async (T: string) => (await (await import("../src/flow-proof.ts")).flowStanding(T, "desk", "digest")).proven;

test("only a flow whose whole history is visible, with no completed run, is unproven", live, async () => {
  const fresh = await organization(5);
  assert.equal(await proven(fresh), false, "never ran");

  const failing = await organization(5);
  for (let i = 3; i; i--) await ran(failing, "failed", i * DAY);
  await cursor(failing, DAY);
  assert.equal(await proven(failing), false, "a young organization: nothing can have been pruned");

  const good = await organization(5);
  await ran(good, "completed", 3 * DAY);
  assert.equal(await proven(good), true);

  const quarterly = await organization(400);
  await cursor(quarterly, 95 * DAY);
  assert.equal(await proven(quarterly), true, "its cursor says it ran and the record is gone");

  const newer = await organization(400);
  for (let i = 3; i; i--) await ran(newer, "failed", i * DAY);
  await cursor(newer, DAY);
  assert.equal(await proven(newer), true, "the last start is on record, an older good run may be pruned");

  const charged = await organization(400);
  await q("INSERT INTO ledger (tenant, at, kind, usd, workspace, run_id, flow) VALUES ($1, now() - interval '200 days', 'run', -1, 'desk', 'gone', 'digest')", [charged]);
  assert.equal(await proven(charged), true, "a charge whose run is gone");

  const added = await organization(400);
  assert.equal(await proven(added), false, "a new flow in an old organization is watched from its first look");
  for (let i = 3; i; i--) await ran(added, "failed", -i * 1000);
  await cursor(added, 0);
  assert.equal(await proven(added), false);
});

test("an answer is read, not worked out again, and a completed run writes only what changes", live, async () => {
  const { noteFlowCompleted, claimFlowMark, flowMarks } = await import("../src/flow-proof.ts");
  const T = await organization(5);
  await claimFlowMark(T, "desk", "digest", "flow-off", { told: true });
  await noteFlowCompleted(T, "desk", "digest");
  assert.deepEqual(Object.keys(await flowMarks(T, "desk", "digest")), ["flow-proven"]);
  const { orm } = await import("../src/db.ts");
  const o = orm()! as unknown as { execute: (s: unknown) => Promise<unknown> };
  const real = o.execute;
  let asked = 0;
  o.execute = function (this: unknown, s: unknown) { asked++; return real.call(o, s); };
  try {
    await noteFlowCompleted(T, "desk", "digest");
    assert.equal(asked, 1, "one read, no write");
    asked = 0;
    assert.equal(await proven(T), true);
    assert.equal(asked, 1);
  } finally {
    o.execute = real;
  }
});

test("three same failures from before the rule: six workers find it, one is told", live, async () => {
  const T = await organization(5);
  let newest = "";
  for (let i = 3; i; i--) newest = await ran(T, "failed", i * DAY, `script: exit 1, request ${i}00${i}`);
  await cursor(T, DAY);
  const dir = path.join(process.env.FOLDRUN_DATA!, T, "workspaces/desk");
  for (const [rel, body] of [
    ["AGENTS.md", "---\nname: desk\n---\n"],
    ["flows/digest.md", "---\nname: digest\ntrigger: schedule\nschedule: \"0 9 * * *\"\nowner: maker@example.test\n---\n\n1. [[a]] — read\n"],
    ["agents/a/agent.md", "---\nname: a\n---\nRead.\n"],
  ]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  // The real gate in six processes at once; only the mail's own request is caught.
  const at = (p: string) => JSON.stringify(path.resolve(import.meta.dirname, p));
  const code = `
    let mails = 0;
    globalThis.fetch = async () => { mails++; return new Response("{}", { status: 200 }); };
    await import(${at("../src/index.ts")});
    const { registerPlatform } = await import(${at("../../foldrun-core/src/platform.ts")});
    const { pgRecords } = await import(${at("../src/records-pg.ts")});
    registerPlatform({ records: pgRecords({ routed: false }) });
    const { readFlow, readRun } = await import(${at("../../foldrun-core/src/store.ts")});
    const { admitTrigger } = await import(${at("../src/trigger-gate.ts")});
    const { mailFlowOff } = await import(${at("../src/failure-mail.ts")});
    const T = ${JSON.stringify(T)};
    const flow = readFlow(T, "desk", "digest");
    const a = await admitTrigger(T, "desk", flow);
    await mailFlowOff(T, "desk", flow, readRun(T, "desk", ${JSON.stringify(newest)})); // and the run-end path at the same moment
    await new Promise((r) => setTimeout(r, 1500));
    console.log(JSON.stringify({ reason: a.reason ?? "admitted", mails }));
    process.exit(0);`;
  // A file, not -e: the records bridge's worker thread cannot start under --input-type.
  const script = path.join(process.env.FOLDRUN_DATA!, "worker.mjs");
  fs.writeFileSync(script, code);
  const env = { ...process.env, FOLDRUN_RESEND_API_KEY: "re_test", FOLDRUN_SECRET_KEY: "flow-proof-test-key", FOLDRUN_PUBLIC_URL: "https://dash.example.test" };
  const out = await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, [script], { env })));
  const said = out.map((o) => JSON.parse(o.stdout.trim().split("\n").at(-1)!) as { reason: string; mails: number });
  assert.deepEqual(said.map((s) => s.reason), Array(6).fill("quarantined"));
  assert.equal(said.reduce((sum, s) => sum + s.mails, 0), 1);
});
