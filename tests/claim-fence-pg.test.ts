// Two live drivers of one run, on Postgres (the claim fence, after core #597
// / platform #347). Worker A claims the run and drives it; inside its first
// step it stalls past the stale window, the sweep hands its claim back and
// worker B claims the run and starts driving it. When A comes back, the run
// has not ended — the end fence lets A through — but its claim is B's now:
// A's save is refused, A starts no further step, and the record is B's
// until B ends the run.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/claim-fence-pg.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.toString();
  delete process.env.FOLDRUN_DATABASE_DIRECT_URL;
}

before(async () => {
  if (!url) return;
  const { migrate } = await import("../src/db.ts");
  await migrate();
});

after(async () => {
  if (!url) return;
  const { closePgSync } = await import("../src/pg-sync.ts");
  const { closeRecordsReads } = await import("../src/records-pg.ts");
  await closeRecordsReads();
  await closePgSync();
  const { resetPool } = await import("../src/db.ts");
  await resetPool().catch(() => {});
});

test("a driver whose claim another worker took while the run is live writes nothing more and starts no further step", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const { createFlowRun, driveRun } = await import("../../foldrun-core/src/runner.ts");
  const { readRun } = await import("../../foldrun-core/src/store.ts");
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { orm } = await import("../src/db.ts");
  const q = await import("../src/queue-db.ts");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-claim-fence-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  const prevPlatform = { isolation: platform.isolation, sandboxResumable: platform.sandboxResumable, records: platform.records };
  const tenant = "claim-fence", workspace = "desk";
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const port = pgRecords({ routed: false });
  await orm()!.execute("TRUNCATE queue");
  let runId = "";
  t.after(async () => {
    await orm()!.execute("TRUNCATE queue");
    if (runId) port.runDelete(tenant, workspace, runId);
    registerPlatform(prevPlatform);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ws = path.join(root, tenant, "workspaces", workspace);
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nname: ${workspace}\n---\n`);
  for (const a of ["a", "b"]) {
    fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: ${a}\n---\n\nDo it.\n`);
  }

  const calls: string[] = [];
  let driveB: Promise<void> | null = null;
  let bArrived!: () => void;
  const bHere = new Promise<void>((r) => (bArrived = r));
  let releaseB!: () => void;
  const bGo = new Promise<void>((r) => (releaseB = r));
  let bStarted = false;
  let bReleased = false;
  type Fake = NonNullable<typeof platform.isolation>[string];
  const fake: Fake = async (args) => {
    const agent = String(args.input.agentRel).split("/").pop()!;
    if (calls.length === 0) {
      calls.push(`A:${agent}`);
      // A stalls past the stale window: the sweep hands its claim back, B claims the run and drives it.
      assert.equal(await q.recoverStaleDb(0), 1);
      const b = await q.claimNextDb("worker-b/1");
      assert.equal(b?.runId, runId);
      driveB = driveRun(tenant, workspace, readRun(tenant, workspace, runId)!, null, [], { claim: "worker-b/1" });
      await bHere;
      return { status: "completed", result: `A's ${agent}`, costUsd: 0 };
    }
    if (!bStarted) {
      bStarted = true;
      calls.push(`B:${agent}`);
      bArrived();
      await bGo;
      return { status: "completed", result: `B's ${agent}`, costUsd: 0 };
    }
    const who = bReleased ? "B" : "A";
    calls.push(`${who}:${agent}`);
    return { status: "completed", result: `${who}'s ${agent}`, costUsd: 0 };
  };
  registerPlatform({ isolation: { fake }, sandboxResumable: () => false, records: port });

  const run = createFlowRun(tenant, workspace, [
    { agent: "a", instruction: "first", group: 1, optional: false },
    { agent: "b", instruction: "second", group: 2, optional: false },
  ], "f", "running");
  runId = run.id;
  await q.enqueueDb({ runId, tenant, workspace });
  assert.equal((await q.claimNextDb("worker-a/1"))?.runId, runId);

  await driveRun(tenant, workspace, readRun(tenant, workspace, runId)!, null, [], { claim: "worker-a/1" });
  assert.deepEqual(calls, ["A:a", "B:a"], "A started no further step");
  const mid = readRun(tenant, workspace, runId)!;
  assert.equal(mid.status, "running");
  assert.notEqual(mid.steps[0].result, "A's a", "A's step end was not written over B's live record");

  bReleased = true;
  releaseB();
  await driveB;
  const end = readRun(tenant, workspace, runId)!;
  assert.equal(end.status, "completed");
  assert.deepEqual(end.steps.map((s) => s.result), ["B's a", "B's b"]);
  assert.deepEqual(calls, ["A:a", "B:a", "B:b"]);
});

// Boot recovery drops the job of a run that has ended — but not one a live
// worker still holds: that driver may have saved the end and owe its last
// save (finishedAt, the summary), which the claim fence refuses once the row
// is gone. An unclaimed job of an ended run is dropped as before.
test("boot recovery keeps a live claim on an ended run and drops an unclaimed one", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { orm } = await import("../src/db.ts");
  const q = await import("../src/queue-db.ts");
  const { recoverQueue } = await import("../src/queue.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-claim-fence-"));
  const prev = { data: process.env.FOLDRUN_DATA, records: platform.records };
  process.env.FOLDRUN_DATA = root;
  const port = pgRecords({ routed: false });
  registerPlatform({ records: port });
  const tenant = "claim-fence", workspace = "desk";
  fs.mkdirSync(path.join(root, tenant, "workspaces", workspace, "runs"), { recursive: true });
  fs.writeFileSync(path.join(root, tenant, "workspaces", workspace, "AGENTS.md"), `---\nname: ${workspace}\n---\n`);
  await orm()!.execute("TRUNCATE queue");
  t.after(async () => {
    await orm()!.execute("TRUNCATE queue");
    for (const id of ["run-held", "run-loose"]) port.runDelete(tenant, workspace, id);
    registerPlatform({ records: prev.records });
    if (prev.data === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev.data;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const at = new Date().toISOString();
  for (const id of ["run-held", "run-loose"]) {
    const rec = { id, flow: "f", status: "completed", startedAt: at, finishedAt: null, summary: "", steps: [] } as unknown as Parameters<typeof port.runPut>[2];
    port.runPut(tenant, workspace, rec, { id, flow: "f", status: "completed", startedAt: at } as unknown as Parameters<typeof port.runPut>[3], false);
    await q.enqueueDb({ runId: id, tenant, workspace });
  }
  assert.equal((await q.claimNextDb("worker-a/1"))?.runId, "run-held");
  const rec = await recoverQueue();
  assert.ok(rec.dropped.includes("run-loose"), "an unclaimed job of an ended run is dropped");
  assert.ok(!rec.dropped.includes("run-held"), "a live claim is kept");
  const left = (await orm()!.execute<{ run_id: string; claimed_by: string | null }>("SELECT run_id, claimed_by FROM queue ORDER BY run_id")).rows;
  assert.deepEqual(left.map((r) => [r.run_id, r.claimed_by]), [["run-held", "worker-a/1"]]);
});

// The worker itself (startWorker, in a process of its own): it must hand its
// own claim token to the drive. The run's first step waits in the fake
// sandbox; meanwhile this test does what a second worker does after a stall —
// the stale sweep, a claim of its own and a save under it. When the step
// ends, the first worker's save is refused, it starts no second step, and the
// record and the claim stay the second worker's.
test("the worker drives under its own claim: taken over mid-step, it writes nothing more and starts nothing", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { createFlowRun } = await import("../../foldrun-core/src/runner.ts");
  const { readRun } = await import("../../foldrun-core/src/store.ts");
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { orm } = await import("../src/db.ts");
  const q = await import("../src/queue-db.ts");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-claim-worker-"));
  const prev = { data: process.env.FOLDRUN_DATA, records: platform.records };
  const tenant = "claim-fence", workspace = "desk";
  process.env.FOLDRUN_DATA = root;
  const port = pgRecords({ routed: false });
  registerPlatform({ records: port });
  const ws = path.join(root, tenant, "workspaces", workspace);
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nname: ${workspace}\n---\n`);
  for (const a of ["a", "b"]) {
    fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: ${a}\n---\n\nDo it.\n`);
  }
  await orm()!.execute("TRUNCATE queue");
  // People another live-DB test left (postgres-live's "elsewhere") count as a
  // second organization too, and an in-process worker then refuses to claim.
  await orm()!.execute("TRUNCATE users, memberships");
  // Outside the data root: a folder there would count as a second organization.
  const marks = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-claim-marks-"));
  let runId = "";
  let child: ReturnType<typeof spawn> | null = null;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    await orm()!.execute("TRUNCATE queue");
    if (runId) port.runDelete(tenant, workspace, runId);
    registerPlatform({ records: prev.records });
    if (prev.data === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev.data;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(marks, { recursive: true, force: true });
  });

  const run = createFlowRun(tenant, workspace, [
    { agent: "a", instruction: "first", group: 1, optional: false },
    { agent: "b", instruction: "second", group: 2, optional: false },
  ], "f", "queued");
  runId = run.id;
  await q.enqueueDb({ runId, tenant, workspace });

  // A script file, not --eval: a worker thread inherits the process's flags,
  // and under --input-type=module the records bridge's thread (CommonJS,
  // eval'd) cannot start — every records call then waits out its deadline.
  const here = path.resolve(import.meta.dirname, "..");
  const script = path.join(marks, "worker.mjs");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import path from "node:path";
    import { registerPlatform } from ${JSON.stringify(path.join(here, "../foldrun-core/src/platform.ts"))};
    import { installPlatform } from ${JSON.stringify(path.join(here, "src/index.ts"))};
    import { loadSettings } from ${JSON.stringify(path.join(here, "src/settings.ts"))};
    import { pgRecords } from ${JSON.stringify(path.join(here, "src/records-pg.ts"))};
    import { startWorker } from ${JSON.stringify(path.join(here, "src/queue.ts"))};
    installPlatform();
    if (!await loadSettings()) throw new Error("worker settings unavailable");
    const marks = process.env.CLAIM_TEST_MARKS;
    // The sandbox: step a waits for the test's word, every step leaves a mark.
    const fake = async (args) => {
      const agent = String(args.input.agentRel).split("/").pop();
      fs.writeFileSync(path.join(marks, "ran-" + agent), "");
      while (agent === "a" && !fs.existsSync(path.join(marks, "go"))) await new Promise((r) => setTimeout(r, 50));
      return { status: "completed", result: "worker A's " + agent, costUsd: 0 };
    };
    registerPlatform({ records: pgRecords({ routed: false }), isolation: { fake }, sandboxResumable: () => false });
    startWorker();
    setInterval(() => {}, 1000);
  `);
  child = spawn(process.execPath, [script], {
    cwd: here,
    // One slot, taken by step a: with a second one free, A's next look at the
    // queue (once a second) could take its own run back before B does.
    env: {
      ...process.env, FOLDRUN_CONCURRENCY: "1", FOLDRUN_DATA: root, FOLDRUN_RUN_ISOLATION: "fake", FOLDRUN_REDIS_URL: "", FOLDRUN_SECRET_KEY: "test-install-key",
      FOLDRUN_DISABLE_SCHEDULER: "1", ANTHROPIC_API_KEY: "invalid-test-key", CLAIM_TEST_MARKS: marks,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));
  const until = async (ok: () => boolean, what: string, ms = 30_000) => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end || child!.exitCode !== null) assert.fail(`${what} — the worker said:\n${output.slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  await until(() => fs.existsSync(path.join(marks, "ran-a")), "worker A started step a");
  // A stalled past the stale window: the sweep hands its claim back; B claims the run and saves under its claim.
  assert.equal(await q.recoverStaleDb(0), 1);
  await new Promise((r) => setTimeout(r, 1_500)); // more than one of A's looks at the queue
  assert.equal((await q.claimNextDb("worker-b/1"))?.runId, runId);
  const b = readRun(tenant, workspace, runId)!;
  b.summary = "B drives it";
  const summary = { id: runId, flow: "f", status: b.status, startedAt: b.startedAt, summary: b.summary } as unknown as Parameters<typeof port.runPut>[3];
  assert.equal(port.runPutClaimed!(tenant, workspace, b, summary, true, "worker-b/1", true), true);

  fs.writeFileSync(path.join(marks, "go"), "");
  await until(() => output.includes("run.driver_superseded"), "worker A was refused at its step's end save");
  assert.match(output, /run\.driver_superseded[^\n]*reason=claim_or_ended/, "refused with a claim in hand");
  // Long enough for a worker that went on to start step b and release its claim.
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal(fs.existsSync(path.join(marks, "ran-b")), false, "worker A started no further step");
  const after = readRun(tenant, workspace, runId)!;
  assert.equal(after.summary, "B drives it", "B's record stands");
  assert.notEqual(after.steps[0].result, "worker A's a");
  const rows = (await orm()!.execute(sql`SELECT claimed_by FROM queue WHERE run_id = ${runId}`)).rows as { claimed_by: string | null }[];
  assert.deepEqual(rows.map((r) => r.claimed_by), ["worker-b/1"], "A's release left B's claim alone");
});

// A stop after a takeover (independent review, 23 Dec 2026). A's claim went
// stale and B drives the run; a person stops it, and the stop's settle takes
// the queue row away (settleStopped → takeJobDb), so every claimed save is
// refused from then on, B's too. A's step then ends: before the fix A fell
// back to an unfenced write on the stopped run (its step's result over B's)
// and was never superseded, so its worker also ran the after-run work —
// notices, chained flows — that B's runs. Now A is superseded and writes
// nothing; B, whose claim the record names, records its step's end.
test("a stop after a takeover: the stale driver is superseded and writes nothing, the holder records its step's end", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const { createFlowRun, driveRun } = await import("../../foldrun-core/src/runner.ts");
  const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { orm } = await import("../src/db.ts");
  const q = await import("../src/queue-db.ts");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-claim-stop-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  const prevPlatform = { isolation: platform.isolation, sandboxResumable: platform.sandboxResumable, records: platform.records };
  const tenant = "claim-fence", workspace = "desk";
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const port = pgRecords({ routed: false });
  await orm()!.execute("TRUNCATE queue");
  let runId = "";
  t.after(async () => {
    await orm()!.execute("TRUNCATE queue");
    if (runId) port.runDelete(tenant, workspace, runId);
    registerPlatform(prevPlatform);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, tenant, "workspaces", workspace);
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nname: ${workspace}\n---\n`);
  for (const a of ["a", "b"]) {
    fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: ${a}\n---\n\nDo it.\n`);
  }

  let calls = 0;
  const told: string[] = [];
  let driveB: Promise<void> | null = null;
  let bArrived!: () => void;
  const bHere = new Promise<void>((r) => (bArrived = r));
  let releaseB!: () => void;
  const bGo = new Promise<void>((r) => (releaseB = r));
  type Fake = NonNullable<typeof platform.isolation>[string];
  const fake: Fake = async (args) => {
    const agent = String(args.input.agentRel).split("/").pop()!;
    calls++;
    if (calls === 1) {
      assert.equal(await q.recoverStaleDb(0), 1);
      assert.equal((await q.claimNextDb("worker-b/1"))?.runId, runId);
      driveB = driveRun(tenant, workspace, readRun(tenant, workspace, runId)!, null, [], { claim: "worker-b/1", onSuperseded: () => told.push("B") });
      await bHere;
      // A person stops the run: stopRun's record, then the stop's settle takes the queue row.
      const stopped = readRun(tenant, workspace, runId)!;
      stopped.status = "failed";
      stopped.stopRequested = true;
      stopped.finishedAt = new Date().toISOString();
      stopped.steps[1].status = "skipped";
      writeRun(tenant, workspace, stopped);
      assert.deepEqual(await q.takeJobDb(runId, { tenant, workspace }), { claimed: true });
      return { status: "completed", result: `A's ${agent}`, costUsd: 0 };
    }
    bArrived();
    await bGo;
    return { status: "completed", result: `B's ${agent}`, costUsd: 0 };
  };
  registerPlatform({ isolation: { fake }, sandboxResumable: () => false, records: port });

  const run = createFlowRun(tenant, workspace, [
    { agent: "a", instruction: "first", group: 1, optional: false },
    { agent: "b", instruction: "second", group: 2, optional: false },
  ], "f", "running");
  runId = run.id;
  await q.enqueueDb({ runId, tenant, workspace });
  assert.equal((await q.claimNextDb("worker-a/1"))?.runId, runId);

  await driveRun(tenant, workspace, readRun(tenant, workspace, runId)!, null, [], { claim: "worker-a/1", onSuperseded: () => told.push("A") });
  assert.deepEqual(told, ["A"], "A is superseded: the after-run work is not its own");
  const mid = readRun(tenant, workspace, runId)!;
  assert.equal(mid.stopRequested, true);
  assert.notEqual(mid.steps[0].result, "A's a", "A wrote nothing over the stopped run");

  releaseB();
  await driveB;
  const end = readRun(tenant, workspace, runId)!;
  assert.equal(end.status, "failed");
  assert.equal(end.steps[0].result, "B's a", "the holder's step end lands on the stopped run");
  assert.equal(end.steps[1].status, "skipped");
  assert.equal(calls, 2, "no further step started");
  assert.deepEqual(told, ["A"], "B was never superseded");
});

// A stop between a takeover's claim and its first save (independent review,
// 23 Dec 2026). A has saved under its claim, so the record carries A's
// digest; A stalls, its claim goes stale and B claims the run. Before B has
// saved anything a person stops the run and the stop's settle takes the
// queue row. Before the fix the record still carried A's digest, so both
// drives took it for their own: both passed the stop branch as its holder,
// and both workers ran the after-run work. The claim now puts B's digest on
// the record in the claim itself, so only B is the holder.
test("a stop between a takeover's claim and its first save: only the new claimant is the holder", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const { createFlowRun, driveRun } = await import("../../foldrun-core/src/runner.ts");
  const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { orm } = await import("../src/db.ts");
  const q = await import("../src/queue-db.ts");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-claim-stop-early-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  const prevPlatform = { isolation: platform.isolation, sandboxResumable: platform.sandboxResumable, records: platform.records };
  const tenant = "claim-fence", workspace = "desk";
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "fake";
  const port = pgRecords({ routed: false });
  await orm()!.execute("TRUNCATE queue");
  let runId = "";
  t.after(async () => {
    await orm()!.execute("TRUNCATE queue");
    if (runId) port.runDelete(tenant, workspace, runId);
    registerPlatform(prevPlatform);
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, tenant, "workspaces", workspace);
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), `---\nname: ${workspace}\n---\n`);
  for (const a of ["a", "b"]) {
    fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: ${a}\n---\n\nDo it.\n`);
  }

  let calls = 0;
  const told: string[] = [];
  let bCopy: ReturnType<typeof readRun> = null;
  type Fake = NonNullable<typeof platform.isolation>[string];
  const fake: Fake = async (args) => {
    const agent = String(args.input.agentRel).split("/").pop()!;
    calls++;
    if (calls === 1) {
      // A stalled: its claim is handed back and B claims the run, reading it as its worker does.
      assert.equal(await q.recoverStaleDb(0), 1);
      assert.equal((await q.claimNextDb("worker-b/1"))?.runId, runId);
      bCopy = readRun(tenant, workspace, runId);
      // Before B saves anything, a person stops the run: stopRun's record, then the settle takes the queue row.
      const stopped = readRun(tenant, workspace, runId)!;
      stopped.status = "failed";
      stopped.stopRequested = true;
      stopped.finishedAt = new Date().toISOString();
      stopped.steps[1].status = "skipped";
      writeRun(tenant, workspace, stopped);
      assert.deepEqual(await q.takeJobDb(runId, { tenant, workspace }), { claimed: true });
      return { status: "completed", result: `A's ${agent}`, costUsd: 0 };
    }
    return { status: "completed", result: `B's ${agent}`, costUsd: 0 };
  };
  registerPlatform({ isolation: { fake }, sandboxResumable: () => false, records: port });

  const run = createFlowRun(tenant, workspace, [
    { agent: "a", instruction: "first", group: 1, optional: false },
    { agent: "b", instruction: "second", group: 2, optional: false },
  ], "f", "running");
  runId = run.id;
  await q.enqueueDb({ runId, tenant, workspace });
  assert.equal((await q.claimNextDb("worker-a/1"))?.runId, runId);

  await driveRun(tenant, workspace, readRun(tenant, workspace, runId)!, null, [], { claim: "worker-a/1", onSuperseded: () => told.push("A") });
  assert.ok(bCopy, "B claimed the run mid-step");
  await driveRun(tenant, workspace, bCopy!, null, [], { claim: "worker-b/1", onSuperseded: () => told.push("B") });
  assert.deepEqual(told, ["A"], "only the stale drive is superseded: the after-run work runs once, on B's worker");
  const end = readRun(tenant, workspace, runId)!;
  assert.equal(end.status, "failed");
  assert.notEqual(end.steps[0].result, "A's a", "A wrote nothing over the stopped run");
});
