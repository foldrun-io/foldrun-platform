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
