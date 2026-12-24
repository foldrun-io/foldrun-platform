// A run whose files take the worker down every time they are collected is given
// up on after three workers, not tried for ever (24 Dec 2026). A clean shutdown
// is never counted, nor a run that only shared the worker.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/collect-deaths-pg.test.ts

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.toString();
  delete process.env.FOLDRUN_DATABASE_DIRECT_URL;
}

const truncate = async () => { const { orm } = await import("../src/db.ts"); await orm()!.execute("TRUNCATE queue"); };
before(async () => {
  if (!url) return;
  const { migrate } = await import("../src/db.ts");
  await migrate();
});
beforeEach(async () => { if (url) await truncate(); });
after(async () => {
  if (!url) return;
  await truncate();
  const { closePgSync } = await import("../src/pg-sync.ts");
  const { closeRecordsReads } = await import("../src/records-pg.ts");
  await closeRecordsReads();
  await closePgSync();
  const { resetPool } = await import("../src/db.ts");
  await resetPool().catch(() => {});
});

const job = (runId: string) => ({ tenant: "collect", workspace: "desk", runId });
const owner = (n: number) => `host-${n}:1-a/1`;

test("three workers in a row that died collecting a run's files are counted on its next claim", opts, async () => {
  const q = await import("../src/queue-db.ts");
  await q.enqueueDb(job("bad"));
  for (let n = 1; n <= 3; n++) {
    assert.equal((await q.claimNextDb(owner(n)))?.collectDeaths ?? 0, n - 1);
    await q.markCollectingDb("bad", owner(n), "step", true);
    // Found dead by its lease, or by the stale window: counted the same.
    if (n === 2) assert.equal(await q.recoverStaleDb(-1_000_000), 1);
    else assert.equal(await q.deadClaimBackDb("bad", owner(n)), true);
    // Lined up again meanwhile: the count stays.
    await q.enqueueDb(job("bad"));
  }
  assert.equal((await q.claimNextDb(owner(4)))?.collectDeaths, q.COLLECT_DEATHS_MAX);
});

test("not counted: a clean shutdown while collecting, a worker that died doing something else, a neighbour on the same worker", opts, async () => {
  const q = await import("../src/queue-db.ts");
  await q.enqueueDb(job("r"));
  for (let n = 1; n <= 4; n++) {
    assert.equal((await q.claimNextDb(owner(n)))?.collectDeaths ?? 0, 0);
    if (n < 4) await q.markCollectingDb("r", owner(n), "step", true);
    if (n < 4) assert.equal(await q.handBackDb("r", owner(n)), true); // the shutdown's hand-back
    else assert.equal(await q.deadClaimBackDb("r", owner(n)), true); // died, collecting nothing
  }
  assert.equal((await q.claimNextDb(owner(5)))?.collectDeaths ?? 0, 0);
  await truncate();
  // Two runs on one worker; only one of them is collecting when it dies.
  for (let n = 1; n <= 3; n++) {
    for (const id of ["bad", "neighbour"]) if (n === 1) await q.enqueueDb(job(id));
    const got = [await q.claimNextDb(`host-${n}:1-a/1`), await q.claimNextDb(`host-${n}:1-a/2`)];
    await q.markCollectingDb("bad", `host-${n}:1-a/${got.findIndex((g) => g!.runId === "bad") + 1}`, "step", true);
    for (const [i, g] of got.entries()) assert.equal(await q.deadClaimBackDb(g!.runId, `host-${n}:1-a/${i + 1}`), true);
  }
  const last = [await q.claimNextDb(owner(8)), await q.claimNextDb(owner(9))];
  assert.equal(last.find((j) => j!.runId === "bad")!.collectDeaths, 3);
  assert.equal(last.find((j) => j!.runId === "neighbour")!.collectDeaths ?? 0, 0);
});

test("the count is the step's own: a sibling saved safely does not clear it, its own safe save does; a claim that is gone notes nothing", opts, async () => {
  const q = await import("../src/queue-db.ts");
  await q.enqueueDb(job("r"));
  for (let n = 1; n <= 2; n++) {
    assert.equal((await q.claimNextDb(owner(n)))?.collectDeaths ?? 0, n - 1);
    // A sibling of the same group, or the next each: item, comes and goes.
    await q.markCollectingDb("r", owner(n), "small", true);
    await q.markCollectingDb("r", owner(n), "big", true);
    await q.markCollectingDb("r", owner(n), "small", false);
    await q.deadClaimBackDb("r", owner(n));
  }
  assert.equal((await q.claimNextDb(owner(3)))?.collectDeaths, 2);
  // The old worker, not dead after all: it holds no claim.
  await q.markCollectingDb("r", owner(2), "big", false);
  await q.markCollectingDb("r", owner(2), "small", true);
  await q.deadClaimBackDb("r", owner(3)); // died with nothing being collected
  assert.equal((await q.claimNextDb(owner(4)))?.collectDeaths, 2);
  await q.markCollectingDb("r", owner(4), "big", true);
  await q.markCollectingDb("r", owner(4), "big", false);
  // Safe, and then a crash for another reason: nothing is counted.
  await q.deadClaimBackDb("r", owner(4));
  assert.equal((await q.claimNextDb(owner(5)))?.collectDeaths ?? 0, 0);
});

test("a run's save to storage/ is noted while it runs, under the claim that drives it", opts, async (t) => {
  const q = await import("../src/queue-db.ts");
  const { orm } = await import("../src/db.ts");
  const m = await import("../src/collect-mark.ts");
  const collecting = async () => (await orm()!.execute("SELECT collecting FROM queue WHERE run_id = 'r'")).rows[0].collecting;
  await q.enqueueDb(job("r"));
  await q.claimNextDb(owner(1));
  await m.markCollecting("r", "storage", true);
  assert.deepEqual(await collecting(), [], "this process does not drive it");
  m.drivenUnder("r", owner(1));
  t.after(() => m.notDriven("r", owner(1)));
  await m.markCollecting("r", "storage", true);
  await m.markCollecting("r", "step", true);
  assert.deepEqual(await collecting(), ["storage", "step"]);
  await m.markCollecting("r", "storage", false);
  assert.deepEqual(await collecting(), ["step"]);
  // The steps' outputs have a note of their own: a storage save clears nothing of it.
  await m.markCollecting("r", "outputs", true);
  await m.markCollecting("r", "storage", true);
  await m.markCollecting("r", "storage", false);
  assert.deepEqual(await collecting(), ["step", "outputs"]);
  await m.markCollecting("r", "outputs", false);
  m.notDriven("r", "another claim");
  await m.markCollecting("r", "step", false);
  assert.deepEqual(await collecting(), []);
});

test("a database that does not answer holds a finished step up only so long, and its late note does not outlive the clear", opts, async (t) => {
  const q = await import("../src/queue-db.ts");
  const m = await import("../src/collect-mark.ts");
  const { Client } = await import("pg");
  await q.enqueueDb(job("r"));
  await q.claimNextDb(owner(1));
  m.drivenUnder("r", owner(1));
  const holder = new Client({ connectionString: url });
  await holder.connect();
  t.after(async () => { m.notDriven("r", owner(1)); await holder.end(); });
  await holder.query("BEGIN; SELECT 1 FROM queue WHERE run_id = 'r' FOR UPDATE");
  const from = Date.now();
  await m.markCollecting("r", "step", true, 300);
  await m.markCollecting("r", "step", false, 300);
  assert.ok(Date.now() - from < 3_000, `it went on after ${Date.now() - from} ms`);
  await holder.query("COMMIT");
  await m.markCollecting("r", "other", true); // waits for the row like the two before it
  const collecting = async () => (await holder.query("SELECT collecting FROM queue WHERE run_id = 'r'")).rows[0].collecting;
  for (const end = Date.now() + 5_000; (await collecting()).includes("step"); await new Promise((r) => setTimeout(r, 20))) assert.ok(Date.now() < end, "cleared once the database answered");
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await collecting(), ["other"]);
});

// A whole step against a stub kubectl that writes down what the claim says at
// the moment the files are copied out.
test("a step's pod is noted before its files are copied out, and cleared once they are in the project; resumed or not", opts, async (t) => {
  const q = await import("../src/queue-db.ts");
  const { orm } = await import("../src/db.ts");
  const m = await import("../src/collect-mark.ts");
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const { spawnSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-collect-pod-"));
  const ws = path.join(dir, "ws"), pod = path.join(dir, "pod"), seen = path.join(dir, "copying");
  fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
  fs.mkdirSync(path.join(pod, "storage"), { recursive: true });
  fs.writeFileSync(path.join(pod, "storage", "out.txt"), "made");
  const tar = path.join(dir, "pod.tar");
  assert.equal(spawnSync("tar", ["-cf", tar, "-C", pod, "."]).status, 0);
  const done = JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0 });
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  get) echo '{"status":{"phase":"Running"}}' ;;
  exec) case "$*" in
    *"tar -cf -"*) : > '${seen}'; while [ ! -e '${seen}.ok' ]; do sleep 0.05; done; exec cat '${tar}' ;;
  esac ;;
  logs) echo '${done}' ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img" });
  await q.enqueueDb(job("r"));
  await q.claimNextDb(owner(1));
  m.drivenUnder("r", owner(1));
  t.after(() => {
    m.notDriven("r", owner(1));
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const collecting = async () => (await orm()!.execute("SELECT collecting FROM queue WHERE run_id = 'r'")).rows[0].collecting;
  const input = { agentRel: "agents/a", prompt: "make it" };
  const errors: string[] = [];
  const step = runStepInK8s({
    workspaceRoot: ws, libraryRoot: path.join(dir, "library"), runId: "r", input: input as never, env: {},
    emit: (type, text) => void (type === "error" && errors.push(text)),
    resume: { ref: "foldrun-run-held", consumed: 0 },
  });
  for (const end = Date.now() + 20_000; !fs.existsSync(seen); await new Promise((r) => setTimeout(r, 25)))
    assert.ok(Date.now() < end, `the copy-out began: ${errors.join(" | ")}`);
  assert.deepEqual(await collecting(), [m.stepKey(input)]);
  assert.equal(fs.existsSync(path.join(ws, "storage", "out.txt")), false);
  fs.writeFileSync(`${seen}.ok`, "");
  assert.equal((await step).status, "completed", errors.join(" | "));
  assert.equal(fs.readFileSync(path.join(ws, "storage", "out.txt"), "utf8"), "made");
  assert.deepEqual(await collecting(), []);
  assert.equal(m.stepKey(input), m.stepKey({ ...input }), "the same step after a worker's death");
  assert.notEqual(m.stepKey(input), m.stepKey({ ...input, prompt: "make the next one" }));
});

test("the run is failed and says why; one that ended meanwhile is left as it is", opts, async (t) => {
  const { createFlowRun } = await import("../../foldrun-core/src/runner.ts");
  const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { failUncollectable } = await import("../src/queue.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-collect-deaths-"));
  const prev = { data: process.env.FOLDRUN_DATA, records: platform.records };
  const tenant = "collect", workspace = "desk";
  process.env.FOLDRUN_DATA = root;
  const port = pgRecords({ routed: false });
  registerPlatform({ records: port });
  const ids: string[] = [];
  t.after(() => {
    for (const id of ids) port.runDelete(tenant, workspace, id);
    registerPlatform({ records: prev.records });
    if (prev.data === undefined) delete process.env.FOLDRUN_DATA; else process.env.FOLDRUN_DATA = prev.data;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, tenant, "workspaces", workspace);
  fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\ndescription: a\n---\n\nDo it.\n");
  const start = (step2: "running" | "completed") => {
    const run = createFlowRun(tenant, workspace, [1, 2, 3].map((group) => ({ agent: "a", instruction: `part ${group}`, group, optional: false })), "f", "running");
    ids.push(run.id);
    run.status = "running";
    run.steps[0].status = "completed"; run.steps[0].result = "ok";
    run.steps[1].status = step2;
    writeRun(tenant, workspace, run);
    return run.id;
  };
  for (const at of ["running", "completed"] as const) {
    const id = start(at);
    assert.equal(await failUncollectable(tenant, workspace, id, 3), true);
    const got = readRun(tenant, workspace, id)!;
    assert.equal(got.status, "failed");
    assert.deepEqual(got.steps.map((s) => s.status), ["completed", "failed", "skipped"]);
    assert.match(String(got.steps[1].result), /saving its files took the server down 3 times\. Files this run wrote, those of its finished steps too, may not have been saved/);
  }
  const done = start("completed");
  writeRun(tenant, workspace, { ...readRun(tenant, workspace, done)!, status: "completed" });
  assert.equal(await failUncollectable(tenant, workspace, done, 3), true);
  assert.equal(readRun(tenant, workspace, done)!.status, "completed");
});

// The worker itself, killed for real: run "bad" takes its process down each time
// its files are collected, "good" is being driven by the same process. This test
// is the cluster (starts the next worker) and the sweep (hands the claims back).
test("a run that kills three workers while collecting is failed by the fourth, and its neighbour finishes", opts, async (t) => {
  const { spawn } = await import("node:child_process");
  const { createFlowRun } = await import("../../foldrun-core/src/runner.ts");
  const { readRun } = await import("../../foldrun-core/src/store.ts");
  const { registerPlatform, platform } = await import("../../foldrun-core/src/platform.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { orm } = await import("../src/db.ts");
  const q = await import("../src/queue-db.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-collect-worker-"));
  const marks = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-collect-marks-"));
  const prev = { data: process.env.FOLDRUN_DATA, records: platform.records };
  const tenant = "collect", workspace = "desk";
  process.env.FOLDRUN_DATA = root;
  const port = pgRecords({ routed: false });
  registerPlatform({ records: port });
  // Another live-DB test's people count as a second organization, and an in-process worker then claims nothing.
  await orm()!.execute("TRUNCATE users, memberships");
  const ids: string[] = [];
  let child: ReturnType<typeof spawn> | null = null;
  t.after(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    for (const id of ids) port.runDelete(tenant, workspace, id);
    registerPlatform({ records: prev.records });
    if (prev.data === undefined) delete process.env.FOLDRUN_DATA; else process.env.FOLDRUN_DATA = prev.data;
    for (const d of [root, marks]) fs.rmSync(d, { recursive: true, force: true });
  });
  const ws = path.join(root, tenant, "workspaces", workspace);
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  for (const a of ["good", "bad"]) {
    fs.mkdirSync(path.join(ws, "agents", a), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: ${a}\n---\n\nDo it.\n`);
    const run = createFlowRun(tenant, workspace, [{ agent: a, instruction: "do", group: 1, optional: false }], a, "queued");
    ids.push(run.id);
    await q.enqueueDb({ runId: run.id, tenant, workspace });
  }
  const here = path.resolve(import.meta.dirname, "..");
  const script = path.join(marks, "worker.mjs");
  const from = (f: string) => JSON.stringify(path.join(here, f));
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import path from "node:path";
    import { registerPlatform } from ${from("../foldrun-core/src/platform.ts")};
    import { installPlatform } from ${from("src/index.ts")};
    import { loadSettings } from ${from("src/settings.ts")};
    import { pgRecords } from ${from("src/records-pg.ts")};
    import { markCollecting } from ${from("src/collect-mark.ts")};
    import { startWorker } from ${from("src/queue.ts")};
    installPlatform();
    if (!await loadSettings()) throw new Error("worker settings unavailable");
    const mark = (n) => path.join(process.env.MARKS, n);
    const wait = async (n) => { while (!fs.existsSync(mark(n))) await new Promise((r) => setTimeout(r, 50)); };
    const fake = async (args) => {
      const agent = String(args.input.agentRel).split("/").pop();
      fs.appendFileSync(mark("ran-" + agent), "x");
      fs.writeFileSync(mark(agent + "-here-" + process.pid), "");
      if (agent === "bad") {
        await wait("good-here-" + process.pid);
        await markCollecting(args.runId, "step", true);
        process.kill(process.pid, "SIGKILL");
      }
      await wait("finish-good");
      return { status: "completed", result: "good is done", costUsd: 0 };
    };
    registerPlatform({ records: pgRecords({ routed: false }), isolation: { fake }, sandboxResumable: () => false });
    startWorker();
    setInterval(() => {}, 1000);
  `);
  let output = "";
  const worker = () => {
    // The next worker is another pod: the dead one's lease file is not on its disk.
    fs.rmSync(path.join(root, ".worker-lease"), { force: true });
    child = spawn(process.execPath, [script], {
      cwd: here,
      env: {
        ...process.env, FOLDRUN_DATA: root, FOLDRUN_RUN_ISOLATION: "fake", FOLDRUN_REDIS_URL: "", FOLDRUN_SECRET_KEY: "test-install-key",
        FOLDRUN_DISABLE_SCHEDULER: "1", ANTHROPIC_API_KEY: "invalid-test-key", MARKS: marks,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (d) => (output += d));
    child.stderr!.on("data", (d) => (output += d));
    return child;
  };
  const until = async (ok: () => boolean, what: string) => {
    for (const end = Date.now() + 30_000; !ok(); await new Promise((r) => setTimeout(r, 50)))
      if (Date.now() > end) assert.fail(`${what} — the workers said:\n${output.slice(-4000)}`);
  };
  for (let n = 1; n <= 3; n++) {
    const w = worker();
    await until(() => w.exitCode !== null || w.signalCode !== null, `worker ${n} was taken down`);
    assert.equal(w.signalCode, "SIGKILL", output.slice(-4000));
    assert.equal(await q.recoverStaleDb(-1_000_000), 2, "both claims are handed back");
  }
  worker();
  const [good, bad] = ids;
  await until(() => readRun(tenant, workspace, bad)?.status === "failed", "the fourth worker failed the run");
  assert.match(String(readRun(tenant, workspace, bad)!.steps[0].result), /saving its files took the server down/);
  fs.writeFileSync(path.join(marks, "finish-good"), "");
  await until(() => readRun(tenant, workspace, good)?.status === "completed", "the neighbour finished");
  assert.equal(fs.readFileSync(path.join(marks, "ran-bad"), "utf8").length, 3, "the bad run was not started a fourth time");
});
