// The run queue: a job is a file, claiming it is renaming it.
//
// These tests never call a model. The park path is exercised through a flow
// whose first step needs approval — the gate fires before any step runs, so
// driveRun returns without touching the SDK.
//
//   node --test tests/queue.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fairOrder,
  enqueueFlowRun,
  enqueueResume,
  claimNext,
  driveClaimedRun,
  recoverQueue,
  rerunFrom,
  startFlowFromStep,
  stopRun,
  holdsWorkerLease,
  peekWorkerLease,
  queueStats,
  parkedNotBefore,
} from "../src/queue.ts";
import { createFlowRun, driveRun, loadFlow } from "../../foldrun-core/src/runner.ts";
import { platform, registerPlatform } from "../../foldrun-core/src/platform.ts";
import { readLedger } from "../src/ledger.ts";
import { exportRunTrace } from "../src/otel-export.ts";
import { settleRun } from "../src/settle.ts";
import { deleteRun, flowHasLiveRun, listFlows, readRun, writeRun, runDisplayStatus, runMeter, stoppedByText, type RunRecord } from "../../foldrun-core/src/store.ts";

/** A tenant/workspace on disk, and core pointed at it. */
function withWorkspace(body: () => void | Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-queue-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(
      path.join(ws, "agents/writer/agent.md"),
      "---\nname: writer\ndescription: writes\n---\n\nWrite.\n",
    );
    const out = body();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(() => cleanup(root, previous));
    }
    cleanup(root, previous);
  } catch (err) {
    cleanup(root, previous);
    throw err;
  }
}

function cleanup(root: string, previous: string | undefined) {
  if (previous === undefined) delete process.env.FOLDRUN_DATA;
  else process.env.FOLDRUN_DATA = previous;
  fs.rmSync(root, { recursive: true, force: true });
}

const STEP = { agent: "writer", instruction: "draft it", group: 1, optional: false };

const pendingDir = () => path.join(process.env.FOLDRUN_DATA!, "queue/pending");
const claimedDir = () => path.join(process.env.FOLDRUN_DATA!, "queue/claimed");
const pendingJobs = () =>
  fs.existsSync(pendingDir()) ? fs.readdirSync(pendingDir()).filter((f) => f.endsWith(".json")) : [];

test("enqueueing writes a queued record and one pending job", async () => {
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish");
    assert.equal(run.status, "queued");
    assert.equal(readRun("acme", "desk", run.id)!.status, "queued");
    assert.equal(pendingJobs().length, 1);
    assert.ok(pendingJobs()[0].endsWith(`-${run.id}.json`));
  });
});

test("claiming is first-in-first-out and moves the job, not copies it", async () => {
  await withWorkspace(async () => {
    const first = await enqueueFlowRun("acme", "desk", [STEP], "one");
    const second = await enqueueFlowRun("acme", "desk", [STEP], "two");

    const a = await claimNext();
    assert.equal(a!.job.runId, first.id);
    const b = await claimNext();
    assert.equal(b!.job.runId, second.id);
    assert.equal(await claimNext(), null);

    assert.equal(pendingJobs().length, 0);
    assert.equal(fs.readdirSync(claimedDir()).length, 2);
  });
});

test("re-enqueueing a run that is already pending does not duplicate it", async () => {
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish");
    await enqueueResume("acme", "desk", run.id);
    await enqueueResume("acme", "desk", run.id);
    assert.equal(pendingJobs().length, 1);
  });
});

test("recovery returns claimed jobs to pending", async () => {
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish");
    await claimNext(); // a worker took it, then the process died
    assert.equal(pendingJobs().length, 0);

    const { requeued } = await recoverQueue();
    assert.equal(requeued.length, 1);
    assert.equal(pendingJobs().length, 1);
    assert.equal((await claimNext())!.job.runId, run.id);
  });
});

test("recovery re-creates the job for a queued run whose file was lost", async () => {
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish");
    fs.rmSync(pendingDir(), { recursive: true, force: true });

    const { requeued } = await recoverQueue();
    assert.ok(requeued.includes(run.id));
    assert.equal((await claimNext())!.job.runId, run.id);
  });
});

test("a recovered job drives with the flow's model: the run keeps its override (FOL-729)", async () => {
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish", "max");
    assert.equal(readRun("acme", "desk", run.id)!.modelOverride, "max", "on the record");
    fs.rmSync(pendingDir(), { recursive: true, force: true });
    await recoverQueue();
    const claimed = (await claimNext())!;
    assert.equal(claimed.job.runId, run.id);
    // The job lined up again has no override of its own; driveRun reads the record's (core).
    assert.equal(claimed.job.modelOverride ?? readRun("acme", "desk", run.id)!.modelOverride, "max");
    const plain = await enqueueFlowRun("acme", "desk", [STEP], "publish");
    assert.equal("modelOverride" in readRun("acme", "desk", plain.id)!, false);
  });
});

test("a snapshot run: pinned before its job; recovery pins it again, or fails it when the folder is gone (Codex)", async () => {
  await withWorkspace(async () => {
    const { packSnapshot } = await import("../../foldrun-core/src/snapshot-archive.ts");
    const snaps = await import("../src/snapshots.ts");
    const a = packSnapshot([{ path: "a.txt", mode: 0o644, content: Buffer.from("a") }]);
    await snaps.saveSnapshot("acme", "desk", a.archive);
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish", undefined, [], null, { snapshot: a.sha256 });
    assert.deepEqual((await snaps.getSnapshot("acme", "desk", a.sha256))?.runIds, [run.id], "pinned at enqueue");
    await assert.rejects(enqueueFlowRun("acme", "desk", [STEP], "publish", undefined, [], null, { snapshot: "e".repeat(64) }), /no snapshot/, "a folder that is not there undoes the run");

    // The process died between record and job, and the pin with it.
    fs.rmSync(pendingDir(), { recursive: true, force: true });
    await snaps.deleteTenantSnapshots("acme");
    const { requeued } = await recoverQueue();
    assert.ok(!requeued.includes(run.id), "not lined up without its folder");
    const failed = readRun("acme", "desk", run.id)!;
    assert.equal(failed.status, "failed");
    assert.match(failed.steps[0]!.result ?? "", /its snapshot is gone/);
  });
});

test("recovery drops a pending job whose run already finished", async () => {
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "publish");
    const record = readRun("acme", "desk", run.id)!;
    record.status = "completed";
    record.finishedAt = new Date().toISOString();
    writeRun("acme", "desk", record);

    const { dropped } = await recoverQueue();
    assert.equal(dropped.length, 1);
    assert.equal(pendingJobs().length, 0);
  });
});

test("a worker-driven run parks at an approval gate instead of blocking", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun(
      "acme",
      "desk",
      [{ ...STEP, approve: true }],
      "sign-off",
    );
    const claim = (await claimNext())!;

    // What the worker does with a claim — and it must come back promptly,
    // not in 24 hours.
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], {
      parkOnApproval: true,
    });

    const parked = readRun("acme", "desk", run.id)!;
    assert.equal(parked.status, "awaiting-approval");
    assert.ok(parked.parkedAt, "a parked run carries the marker the approval API keys on");
    assert.equal(parked.steps[0].status, "awaiting-approval");
    assert.equal(parked.finishedAt, null, "parked is paused, not finished");
    await claim.release(); // the job is finished with, whichever store held it
  }));

test("an approved parked run drives to the end of what it can do without a model", async () =>
  await withWorkspace(async () => {
    // Park it.
    const run = await enqueueFlowRun("acme", "desk", [{ ...STEP, approve: true }], "sign-off");
    await claimNext();
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], {
      parkOnApproval: true,
    });

    // Reject it — the decision path that needs no SDK call to complete.
    const parked = readRun("acme", "desk", run.id)!;
    parked.steps[0].status = "failed";
    parked.steps[0].events.push({
      t: new Date().toISOString(),
      type: "error",
      text: "rejected by a human",
    });
    writeRun("acme", "desk", parked);

    // Resume as the worker would.
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], {
      parkOnApproval: true,
    });

    const done = readRun("acme", "desk", run.id)!;
    assert.equal(done.status, "failed", "a rejected required step fails the run");
    assert.ok(done.finishedAt, "a resumed run that ends gets an end");
    assert.equal(done.parkedAt, null, "resuming clears the parked marker");
  }));

// --------------------------------------------------------- the run meter

test("the meter counts steps that ran, not steps that were written", async () => {
  const run = {
    id: "run-a",
    flow: "f",
    status: "completed",
    startedAt: "2026-08-26T00:00:00.000Z",
    finishedAt: "2026-08-26T00:10:00.000Z",
    steps: [
      { status: "completed", costUsd: 0.01, computeSecs: 12.5 },
      { status: "failed", costUsd: 0.02, computeSecs: 3.5 },
      { status: "skipped", costUsd: null, computeSecs: 99 }, // `when` said no
      { status: "pending", costUsd: null, computeSecs: 99 }, // never reached
      { status: "completed", costUsd: null, computeSecs: null }, // in-process
    ],
  } as unknown as RunRecord;

  assert.deepEqual(runMeter(run), { tokenCostUsd: 0.03, steps: 3, computeSecs: 16, smallSecs: 0, netBytes: 0, netInBytes: 0, netOutBytes: 0 });
});

// ------------------------------------------------------------ re-running

test("a re-run carries the finished steps and resets the rest", async () =>
  await withWorkspace(async () => {
    const source = {
      id: "run-src",
      flow: "extract-and-send",
      status: "completed",
      startedAt: "2026-08-26T00:00:00.000Z",
      finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [
        {
          agent: "extractor", instruction: "extract", group: 1, optional: false,
          status: "completed", events: [], result: "100 firms extracted",
          costUsd: 0.5, computeSecs: 120, startupSecs: 2,
        },
        {
          agent: "emailer", instruction: "send", group: 2, optional: false,
          status: "completed", events: [], result: "found nothing to send",
          costUsd: 0.02, computeSecs: 15, startupSecs: 2,
          approvedAt: "2026-08-26T00:05:00.000Z",
          loop: 3, until: "SENT", loopRemaining: 0,
          sandbox: { kind: "k8s", ref: "foldrun-run-src-abcd", consumed: 12, since: "2026-08-26T00:04:00.000Z" },
          tries: [{ attempt: 1, costUsd: 0.02 }], attemptId: "att-1", sideCostUsd: 0.4, data: { old: true },
          reusedFrom: { run: "run-old", step: 1 }, reuseEvidence: { key: "k", attempt: "att-1", digest: "d" }, reuseSpoiled: "x", reuseTried: true, pinnedRun: true,
        },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);

    const rerun = await rerunFrom("acme", "desk", "run-src", { agent: "emailer" });
    assert.notEqual(rerun.id, "run-src");
    assert.deepEqual(rerun.rerunOf, { run: "run-src", step: 2 }, "a re-run says where it came from (FOL-72)");
    // An edited instruction reaches that step only, this once (FOL-72 step 6).
    const edited = await rerunFrom("acme", "desk", "run-src", { step: 2 }, null, { instruction: "  send only to the first ten  " });
    assert.equal(edited.steps[1]!.instruction, "send only to the first ten");
    assert.equal(edited.steps[0]!.instruction, "extract", "the carried step keeps its own");
    assert.deepEqual(edited.rerunOf, { run: "run-src", step: 2, instruction: "send only to the first ten" });
    assert.equal(rerun.status, "queued");

    const [carried, fresh] = rerun.steps;
    // The extraction is context, not work: result kept, billing zeroed,
    // provenance stamped.
    assert.equal(carried.status, "completed");
    assert.equal(carried.result, "100 firms extracted");
    assert.equal(carried.carriedFrom, "run-src");
    assert.equal(carried.costUsd, null);
    // The emailer runs again from scratch — including asking for approval
    // again, because the question changed with the fresh upstream result.
    assert.equal(fresh.status, "pending");
    assert.equal(fresh.result, null);
    assert.equal(fresh.approvedAt, undefined);
    // A critic loop starts over with its full budget — an unset value reads
    // as zero and exhausted the loop on its first cycle.
    assert.equal(fresh.loopRemaining, 3);
    // And never the source run's sandbox — that pod is gone, and a carried
    // ref makes the runner try to resume it instead of starting one.
    assert.equal(fresh.sandbox, null);
    // FOL-668 (Codex): nothing summed or kept in the source run comes along — its attempt rows were billed again,
    // its side spend counted against this run's budget, its data sat beside a new no-data answer.
    for (const k of ["tries", "attemptId", "sideCostUsd", "data", "reusedFrom", "reuseEvidence", "reuseSpoiled", "reuseTried", "pinnedRun"] as const) {
      assert.equal((fresh as unknown as Record<string, unknown>)[k], undefined, k);
    }
    // And the steps it names run: no reuse: step is answered from a kept answer.
    assert.equal(rerun.fresh, true);

    // The original record is history, untouched.
    const untouched = readRun("acme", "desk", "run-src")!;
    assert.equal(untouched.steps[0].costUsd, 0.5);
    assert.equal(untouched.status, "completed");

    // And the meter never bills the carried step again.
    assert.deepEqual(
      runMeter({
        ...rerun,
        steps: [
          { ...carried },
          { ...fresh, status: "completed", costUsd: 0.03, computeSecs: 10 },
        ],
      } as RunRecord),
      { tokenCostUsd: 0.03, steps: 1, computeSecs: 10, smallSecs: 0, netBytes: 0, netInBytes: 0, netOutBytes: 0 },
    );
  }));

test("a re-run takes its instructions from the flow as it reads now", async () =>
  await withWorkspace(async () => {
    // The iterate loop this exists for: the first run failed because the
    // instruction pointed at the wrong path, the author fixed the flow, and
    // the re-run must carry the fix — replaying the recorded text re-fails
    // for the exact reason that was just corrected.
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "flows/send.md"),
      "---\nname: send\n---\n\n1. [[writer]] — write it\n2. [[writer]] — email files/summary.md\n",
    );
    const source = {
      id: "run-stale", flow: "send", status: "completed",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [
        { agent: "writer", instruction: "write it", group: 1, optional: false,
          status: "completed", events: [], result: "done", costUsd: 0.1 },
        { agent: "writer", instruction: "email outputs/summary.md", group: 2, optional: false,
          status: "failed", events: [], result: null, costUsd: 0.01 },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);

    const rerun = await rerunFrom("acme", "desk", "run-stale", { step: 2 });
    // The reset step reads the corrected flow; the carried one keeps the
    // history of what actually ran.
    assert.equal(rerun.steps[1].instruction, "email files/summary.md");
    assert.equal(rerun.steps[0].instruction, "write it");
    assert.equal(rerun.steps[0].carriedFrom, "run-stale");
  }));

test("a re-run takes the step's options from the flow too, not just its words", async () =>
  await withWorkspace(async () => {
    // medium-desk run-mv76fk77-ok5d, 2026-10-14: the verifier failed, the
    // author added `on-fail:` and changed its check, and the re-run from
    // step 7 still had neither, because only the instruction was refreshed.
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "flows/send.md"),
      "---\nname: send\nmodel: sonnet\neffort: low\n---\n\n1. [[writer]] — write it\n   retry: 2\n2. [[checker]] — check it\n   retry: {times: 1, model: opus, effort: high}\n   on-fail: [[fixer]]\n   verify: contains: GOOD\n",
    );
    const source = {
      id: "run-opts", flow: "send", status: "failed",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [
        { agent: "writer", instruction: "write it", group: 1, optional: false,
          status: "completed", events: [], result: "done", costUsd: 0.1 },
        { agent: "checker", instruction: "check it", group: 2, optional: false,
          verify: "test -s old.md", timeout: 60, model: "old", models: ["old"], effort: "max",
          requestModel: "old", requestEffort: "max",
          status: "failed", events: [], result: "BAD", costUsd: 0.01 },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);

    const rerun = await rerunFrom("acme", "desk", "run-opts", { step: 2 });
    assert.equal(rerun.steps[1].onFail, "fixer");
    assert.equal(rerun.modelOverride, "sonnet");
    assert.equal(rerun.effortOverride, "low");
    assert.equal(rerun.steps[1].model, undefined);
    assert.equal(rerun.steps[1].models, undefined);
    assert.equal(rerun.steps[1].effort, undefined);
    assert.equal(rerun.steps[1].requestModel, undefined);
    assert.equal(rerun.steps[1].requestEffort, undefined);
    assert.deepEqual(rerun.steps[1].retryModels, ["opus"]);
    assert.equal(rerun.steps[1].retryEffort, "high");
    assert.notEqual(rerun.steps[1].verify, "test -s old.md");
    assert.ok(rerun.steps[1].verify, "the flow's verify reaches the re-run");
    // An option the flow no longer has is gone, not inherited.
    assert.equal(rerun.steps[1].timeout, undefined);
    // The carried step is history: its recorded options stay as they ran.
    assert.equal(rerun.steps[0].retry, undefined);
  }));

test("FOL-708: a re-run runs the flow's command as it reads now, and asks for its approval afresh (Codex r2)", async () =>
  await withWorkspace(async () => {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "flows/ship.md"), "---\nname: ship\n---\n\n1. [[builder]] — build it\n   run: npm run build:fixed\n   approve: true\n");
    const source = {
      id: "run-cmd", flow: "ship", status: "failed",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [
        { agent: "builder", instruction: "build it", group: 1, optional: false, run: "npm run build:broken", approve: true,
          approvedAt: "2026-08-26T00:01:00.000Z", approvalNote: "use staging",
          status: "failed", events: [], result: null, costUsd: 0 },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);
    const rerun = await rerunFrom("acme", "desk", "run-cmd", { step: 1 });
    assert.equal(rerun.steps[0].run, "npm run build:fixed");
    assert.equal(rerun.steps[0].approvedAt, undefined);
    assert.equal((rerun.steps[0] as { approvalNote?: string }).approvalNote, undefined, "the old answer is not this run's");
  }));

test("a reshaped flow falls back to the recorded instructions", async () =>
  await withWorkspace(async () => {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    // The flow gained a step since the run: positions no longer mean the
    // same thing, so guessing would rewrite the wrong step's orders.
    fs.writeFileSync(
      path.join(ws, "flows/send.md"),
      "---\nname: send\n---\n\n1. [[writer]] — research\n2. [[writer]] — write it\n3. [[writer]] — email it\n",
    );
    const source = {
      id: "run-shaped", flow: "send", status: "failed",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [
        { agent: "writer", instruction: "write it", group: 1, optional: false,
          status: "completed", events: [], result: "done", costUsd: 0.1 },
        { agent: "writer", instruction: "email outputs/summary.md", group: 2, optional: false,
          status: "failed", events: [], result: null, costUsd: null },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);
    const rerun = await rerunFrom("acme", "desk", "run-shaped", { step: 2 });
    assert.equal(rerun.steps[1].instruction, "email outputs/summary.md");
  }));

test("a live run cannot be re-run from, and a missing agent is refused", async () =>
  await withWorkspace(async () => {
    const live = {
      id: "run-live", flow: "f", status: "running",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: null,
      steps: [{ agent: "a", instruction: "", group: 1, optional: false,
        status: "running", events: [], result: null, costUsd: null }],
    } as unknown as RunRecord;
    writeRun("acme", "desk", live);
    await assert.rejects(async () => await rerunFrom("acme", "desk", "run-live", { agent: "a" }), /only a finished run/);

    live.status = "failed";
    live.steps[0].status = "failed";
    writeRun("acme", "desk", live);
    await assert.rejects(async () => await rerunFrom("acme", "desk", "run-live", { agent: "nope" }), /no step in run/);
  }));

// 30 Oct 2026: every refusal was a plain Error, so the API answered a missing
// run 400 instead of 404, a live one 400 instead of 409, and step 1.5 a 500.
test("stop and re-run refusals carry the status the API answers with", async () =>
  await withWorkspace(async () => {
    const status = (err: unknown) => (err as { status?: number }).status;
    await assert.rejects(async () => await rerunFrom("acme", "desk", "run-none", { step: 1 }), (e) => status(e) === 404);
    assert.throws(() => stopRun("acme", "desk", "run-none"), (e) => status(e) === 404);

    const rec = {
      id: "run-st", flow: "f", status: "running",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: null,
      steps: [{ agent: "a", instruction: "", group: 1, optional: false,
        status: "running", events: [], result: null, costUsd: null }],
    } as unknown as RunRecord;
    writeRun("acme", "desk", rec);
    await assert.rejects(async () => await rerunFrom("acme", "desk", "run-st", { step: 1 }), (e) => status(e) === 409);

    rec.status = "failed";
    rec.steps[0].status = "failed";
    writeRun("acme", "desk", rec);
    assert.throws(() => stopRun("acme", "desk", "run-st"), (e) => status(e) === 409 && /nothing to stop/.test((e as Error).message));
    await assert.rejects(
      async () => await rerunFrom("acme", "desk", "run-st", { step: 1.5 }),
      (e) => status(e) === 400 && !(e instanceof TypeError) && /whole number/.test((e as Error).message),
    );
  }));

// ------------------------------------------- orphaned steps never skipped

test("a step orphaned mid-run is re-run, not stepped over", async () =>
  await withWorkspace(async () => {
    // The deploy-mid-run shape: the driver died while step 1 was running,
    // recovery re-queued the job, and the next drive must not treat the
    // half-done step as finished work.
    const run = {
      id: "run-orphan", flow: "f", status: "running",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: null,
      steps: [{
        agent: "missing-agent", instruction: "x", group: 1, optional: false,
        status: "running", events: [], result: null, costUsd: null,
      }],
    } as unknown as RunRecord;
    writeRun("acme", "desk", run);

    // The agent doesn't exist, so the re-run fails fast — the point is that
    // the step was picked up at all instead of skipped as already-running.
    await driveRun("acme", "desk", run, null, [], { parkOnApproval: true });
    const after = readRun("acme", "desk", "run-orphan")!;
    assert.equal(after.status, "failed");
    assert.ok(
      after.steps[0].events.some((e) => e.text.includes("interrupted mid-run")),
      "the orphan was noticed and restarted rather than stepped over",
    );
  }));

// ------------------------------------------------------- stop and delete

test("stopping a run drops its job, skips the rest, and says who did it", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [
      { agent: "writer", instruction: "one", group: 1, optional: false },
      { agent: "writer", instruction: "two", group: 2, optional: false },
    ], "twostep");
    // Mid-flight: step one finished, step two is running.
    const live = readRun("acme", "desk", run.id)!;
    live.status = "running";
    live.steps[0].status = "completed";
    live.steps[0].result = "did one";
    live.steps[0].costUsd = 0.4;
    live.steps[1].status = "running";
    writeRun("acme", "desk", live);

    const stopped = stopRun("acme", "desk", run.id);
    assert.equal(stopped.status, "failed");
    assert.equal(stopped.stopRequested, true);
    // What ran is kept — it ran, and the ledger already knows.
    assert.equal(stopped.steps[0].status, "completed");
    assert.equal(stopped.steps[0].costUsd, 0.4);
    // What hadn't finished is skipped with a reason, not silently dropped.
    assert.equal(stopped.steps[1].status, "skipped");
    assert.equal(stopped.steps[1].skipReason, "run stopped");
    // And nothing is left for a worker to pick up.
    assert.equal(await claimNext(), null);
    // Its worker settles it when the drive sees the stop; the stop does not,
    // or the killed step's cost would land after the run's one line closed.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await readLedger("acme")).filter((e) => e.kind === "run").length, 0);
  }));

// An A2A CancelTask stops the run the same way, and the trail says who:
// "cancelled by A2A caller <label>", not "stopped by a person" (1 Nov 2026).
test("a stop by someone other than a person says who on the trail and the record", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [
      { agent: "writer", instruction: "one", group: 1, optional: false },
      { agent: "writer", instruction: "two", group: 2, optional: false },
    ], "twostep");
    const live = readRun("acme", "desk", run.id)!;
    live.status = "running";
    live.steps[0].status = "running";
    writeRun("acme", "desk", live);

    const stopped = stopRun("acme", "desk", run.id, { by: "A2A caller lead-bot" });
    assert.equal(stopped.stopRequested, true);
    assert.equal(stopped.stoppedBy, "A2A caller lead-bot");
    const texts = stopped.steps[0].events.map((e) => e.text);
    assert.ok(texts.includes("cancelled by A2A caller lead-bot — sandbox destroyed"), texts.join(" | "));
    assert.ok(texts.some((t) => t.startsWith("run cancelled by A2A caller lead-bot")), texts.join(" | "));
    assert.ok(!texts.some((t) => /by a person/.test(t)), texts.join(" | "));
    assert.equal(readRun("acme", "desk", run.id)!.stoppedBy, "A2A caller lead-bot");
    assert.equal(stoppedByText(readRun("acme", "desk", run.id)), "A2A caller lead-bot");

    // A person's stop reads as it always has, and leaves no stoppedBy.
    const other = await enqueueFlowRun("acme", "desk", [{ agent: "writer", instruction: "x", group: 1, optional: false }], "one");
    const plain = stopRun("acme", "desk", other.id);
    assert.equal(plain.stoppedBy, undefined);
    assert.ok(plain.steps[0].events.some((e) => e.text === "run stopped"));
    assert.equal(stoppedByText(plain), "a person");
  }));

test("stopping a parked run bills the steps it already finished", async () =>
  await withWorkspace(async () => {
    process.env.FOLDRUN_MARGIN = "1";
    try {
      const run = await enqueueFlowRun("acme", "desk", [
        { agent: "writer", instruction: "one", group: 1, optional: false },
        { agent: "writer", instruction: "two", group: 2, optional: false, approve: true },
      ], "gated");
      // Parked at the gate: step one ran and cost something, the worker gave
      // its slot back, and no job is left for anyone to settle it from.
      const parked = readRun("acme", "desk", run.id)!;
      parked.status = "awaiting-approval";
      parked.parkedAt = new Date().toISOString();
      parked.steps[0].status = "completed";
      parked.steps[0].costUsd = 0.4;
      parked.steps[1].status = "awaiting-approval";
      writeRun("acme", "desk", parked);
      fs.rmSync(pendingDir(), { recursive: true, force: true });

      stopRun("acme", "desk", run.id);
      let lines: Awaited<ReturnType<typeof readLedger>> = [];
      for (let i = 0; i < 50 && !lines.some((e) => e.kind === "run"); i++) {
        await new Promise((r) => setTimeout(r, 10));
        lines = await readLedger("acme");
      }
      const charged = lines.filter((e) => e.kind === "run");
      assert.equal(charged.length, 1, "the finished step is billed");
      assert.equal(charged[0].runId, run.id);
      assert.equal(charged[0].usd, -0.4);
      // And again is nothing: settling is once per run.
      assert.equal(await settleRun("acme", "desk", run.id), null);
      assert.equal((await readLedger("acme")).filter((e) => e.kind === "run").length, 1);
    } finally {
      delete process.env.FOLDRUN_MARGIN;
    }
  }));

test("a stop retry leaves billing to the driver that resumed during the stop", async (t) =>
  withWorkspace(async () => {
    const margin = process.env.FOLDRUN_MARGIN;
    process.env.FOLDRUN_MARGIN = "1";
    try {
      const run = await enqueueFlowRun("acme", "desk", [STEP, { ...STEP, group: 2 }], "two");
      await (await claimNext())!.release();
      run.status = "awaiting-approval";
      run.parkedAt = new Date().toISOString();
      run.steps[0].status = "completed";
      run.steps[0].costUsd = 0.4;
      run.steps[1].approvedAt = run.parkedAt;
      writeRun("acme", "desk", run);
      // Reconcile starts driving without a claim after stopRun's initial read.
      const exists = fs.existsSync;
      const probe = t.mock.method(fs, "existsSync", (file: fs.PathLike) => {
        if (file === pendingDir()) {
          probe.mock.restore();
          run.status = "running";
          run.parkedAt = null;
          run.steps[1].status = "running";
          writeRun("acme", "desk", run, "driver");
        }
        return exists(file);
      });
      const stopped = stopRun("acme", "desk", run.id);
      assert.equal(stopped.externalBase, run.recordVersion);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual((await readLedger("acme")).filter(e => e.kind === "run"), []);
      stopped.steps[1].costUsd = 0.2;
      stopped.steps[1].status = "failed";
      writeRun("acme", "desk", stopped, "driver");
      await settleRun("acme", "desk", run.id);
      assert.equal((await readLedger("acme")).find(e => e.kind === "run")?.usd, -0.6);
    } finally {
      if (margin === undefined) delete process.env.FOLDRUN_MARGIN;
      else process.env.FOLDRUN_MARGIN = margin;
    }
  }));

for (const scenario of ["parked", "recovered"]) {
  for (const takeover of [false, "before", "after"] as const) {
    test(takeover ? `a superseded worker leaves the interrupted step's bill to its driver (${scenario}, ${takeover} pickup)`
      : `a stop before ${scenario} pickup settles the claim and exports its trace`, async () => withWorkspace(async () => {
      const margin = process.env.FOLDRUN_MARGIN;
      process.env.FOLDRUN_MARGIN = "1";
      try {
        fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, "acme/AGENTS.md"),
          "---\ntelemetry:\n  otlp: https://otel.example.com/v1/traces\n  headers:\n    authorization: ${OTEL_TOKEN}\n---\n");
        const run = await enqueueFlowRun("acme", "desk", [STEP, { ...STEP, group: 2 }], "two");
        let claim = (await claimNext())!;
        run.steps[0].status = "completed";
        run.steps[0].costUsd = 0.4;
        run.parkedAt = new Date().toISOString();
        run.status = "awaiting-approval";
        writeRun("acme", "desk", run, "decision");
        if (scenario === "recovered") {
          run.status = "running";
          run.parkedAt = null;
          run.steps[1].status = "running";
          writeRun("acme", "desk", run, "driver");
          await recoverQueue();
          claim = (await claimNext())!;
        }
        const early = readRun("acme", "desk", run.id)!;
        if (takeover) {
          run.status = "running";
          run.parkedAt = null;
          run.steps[1].status = "running";
          writeRun("acme", "desk", run, "driver");
        }
        const pickup = takeover === "before" ? readRun("acme", "desk", run.id)! : early;
        const stopped = stopRun("acme", "desk", run.id);
        assert.equal(await driveClaimedRun(claim.job, pickup), "stale");
        const charges = async () => (await readLedger("acme")).filter(e => e.kind === "run");
        if (takeover) {
          assert.deepEqual(await charges(), []);
          stopped.steps[1].status = "failed";
          stopped.steps[1].costUsd = 0.2;
          writeRun("acme", "desk", stopped, "driver");
          await settleRun("acme", "desk", run.id);
          assert.equal((await charges())[0]?.usd, -0.6);
        } else {
          assert.equal((await charges())[0]?.usd, -0.4);
          assert.equal(await exportRunTrace("acme", "desk", stopped), null, "worker already claimed the trace");
        }
      } finally {
        if (margin === undefined) delete process.env.FOLDRUN_MARGIN;
        else process.env.FOLDRUN_MARGIN = margin;
      }
    }));
  }
}

// The flow loop holds the run in memory for as long as a group takes, while
// stopRun writes the stop to the record from another process. The loop's save
// used to overwrite `stopRequested`, and its between-groups check then read
// back the value it had just erased — so a run stopped mid-group ran on to the
// end of the flow. On 2026-09-03 that published to five live Google Business
// Profiles 73 minutes after the stop had been accepted.
test("a stop survives a save by the loop that is still running", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [
      { agent: "writer", instruction: "x", group: 1, optional: false },
    ], "one");

    // What the loop is holding: a copy taken before the stop existed.
    const inMemory = readRun("acme", "desk", run.id)!;
    inMemory.status = "running";

    stopRun("acme", "desk", run.id);

    assert.throws(() => writeRun("acme", "desk", inMemory), /changed before it could be saved/);
    assert.equal(await driveRun("acme", "desk", inMemory), "stale");
    assert.equal(
      readRun("acme", "desk", run.id)!.stopRequested,
      true,
      "the loop's own save must not erase a stop that arrived mid-group",
    );
  }));

test("a finished run cannot be stopped", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [
      { agent: "writer", instruction: "x", group: 1, optional: false },
    ], "one");
    const done = readRun("acme", "desk", run.id)!;
    done.status = "completed";
    writeRun("acme", "desk", done);
    assert.throws(() => stopRun("acme", "desk", run.id), /already completed/);
  }));

test("deleting a run erases its record and its archived outputs", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [
      { agent: "writer", instruction: "x", group: 1, optional: false },
    ], "one");
    const archive = path.join(
      process.env.FOLDRUN_DATA!, "acme/workspaces/desk/runs", run.id, "outputs/writer",
    );
    fs.mkdirSync(archive, { recursive: true });
    fs.writeFileSync(path.join(archive, "draft.md"), "kept nowhere else");

    assert.equal(deleteRun("acme", "desk", run.id), true);
    assert.equal(readRun("acme", "desk", run.id), null);
    assert.equal(fs.existsSync(archive), false);
    // Deleting what is already gone is not an error worth throwing over.
    assert.equal(deleteRun("acme", "desk", run.id), false);
  }));

test("a stopped run displays as stopped, a broken one as failed", async () =>
  await withWorkspace(async () => {
    const base = {
      id: "run-x", flow: "f", startedAt: "2026-08-26T00:00:00.000Z", finishedAt: null, steps: [],
    };
    assert.equal(runDisplayStatus({ ...base, status: "failed", stopRequested: true } as RunRecord), "stopped");
    assert.equal(runDisplayStatus({ ...base, status: "failed" } as RunRecord), "failed");
    assert.equal(runDisplayStatus({ ...base, status: "completed", stopRequested: true } as RunRecord), "completed");
  }));

test("startFlowFromStep skips the earlier groups, whole groups at a time", async () =>
  await withWorkspace(async () => {
    // Group numbers, not array indices: step 2 is two parallel agents, and
    // starting "from step 2" must keep both of them.
    fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows"), { recursive: true });
    fs.writeFileSync(
      path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows/pipeline.md"),
      "---\nname: pipeline\n---\n\n1. [[writer]] — fetch\n2. [[writer]] — clean\n2. [[writer]] — dedupe\n3. [[writer]] — send\n",
    );
    const run = await startFlowFromStep("acme", "desk", "pipeline", 2);
    assert.equal(run.status, "queued");
    assert.deepEqual(
      run.steps.map((s) => s.status),
      ["skipped", "pending", "pending", "pending"],
    );
    assert.equal(run.steps[0].skipReason, "started from step 2");
    // The job is real: a worker can claim it.
    assert.equal(pendingJobs().length, 1);
    await assert.rejects(async () => await startFlowFromStep("acme", "desk", "pipeline", 9), /has no step 9/);
  }));

test("overlap: is parsed from flow frontmatter, and only its two words count", async () =>
  await withWorkspace(async () => {
    const flowsDir = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    fs.mkdirSync(flowsDir, { recursive: true });
    fs.writeFileSync(path.join(flowsDir, "a.md"), "---\nname: a\noverlap: skip\n---\n\n1. [[writer]] — go\n");
    fs.writeFileSync(path.join(flowsDir, "b.md"), "---\nname: b\noverlap: sideways\n---\n\n1. [[writer]] — go\n");
    const flows = listFlows("acme", "desk");
    assert.equal(flows.find((f) => f.name === "a")!.overlap, "skip");
    assert.equal(flows.find((f) => f.name === "b")!.overlap, null);
  }));

test("flowHasLiveRun sees queued, running and parked runs — not finished ones", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [STEP], "pipeline", null);
    assert.equal(flowHasLiveRun("acme", "desk", "pipeline"), true);
    assert.equal(flowHasLiveRun("acme", "desk", "other"), false);
    const record = readRun("acme", "desk", run.id)!;
    record.status = "completed";
    writeRun("acme", "desk", record);
    assert.equal(flowHasLiveRun("acme", "desk", "pipeline"), false);
  }));

test("a wait: parks the run in the queue with a deadline, and the queue honours it", async () =>
  await withWorkspace(async () => {
    // A flow whose FIRST step waits — parks before any model could be
    // needed, which is what makes this testable without one.
    const run = await enqueueFlowRun(
      "acme",
      "desk",
      [{ ...STEP, waitSecs: 3600 }],
      "drip",
      null,
    );
    const claim = (await claimNext())!;
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });

    const parked = readRun("acme", "desk", run.id)!;
    assert.equal(parked.status, "queued", "waiting is queued, not failed");
    assert.ok(parked.parkedAt, "the slot was handed back");
    assert.ok(parked.steps[0].waitUntil, "the deadline is stamped on the record");
    const until = new Date(parked.steps[0].waitUntil!).getTime();
    assert.ok(until > Date.now() + 3500 * 1000, "roughly an hour out");

    // Re-enqueue with the deadline, the way the worker does.
    await claim.release(); // the job is finished with, whichever store held it
    await enqueueResume("acme", "desk", run.id);
    const pending = pendingDir();
    const jobFile = fs.readdirSync(pending).find((f) => f.includes(run.id))!;
    const job = JSON.parse(fs.readFileSync(path.join(pending, jobFile), "utf8"));
    fs.writeFileSync(
      path.join(pending, jobFile),
      JSON.stringify({ ...job, notBefore: parked.steps[0].waitUntil }),
    );
    assert.equal(await claimNext(), null, "an unexpired notBefore is not claimable");

    // The deadline passing makes it claimable again.
    fs.writeFileSync(
      path.join(pending, jobFile),
      JSON.stringify({ ...job, notBefore: new Date(Date.now() - 1000).toISOString() }),
    );
    const reclaimed = await claimNext();
    assert.ok(reclaimed, "an expired notBefore claims normally");
    await reclaimed!.release();
  }));

test("ask: parks like an approval and the answer rides the record", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun(
      "acme",
      "desk",
      [{ ...STEP, ask: "Formal or friendly?" }],
      "drafting",
      null,
    );
    const claim = (await claimNext())!;
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
    await claim.release(); // the job is finished with, whichever store held it

    const parked = readRun("acme", "desk", run.id)!;
    assert.equal(parked.status, "awaiting-approval");
    assert.match(
      parked.steps[0].events.map((e) => e.text).join("\n"),
      /waiting for an answer: Formal or friendly\?/,
    );
  }));

test("the worker lease: one holder, stale takeover, and a peek that never writes", async () =>
  await withWorkspace(async () => {
    const lease = path.join(process.env.FOLDRUN_DATA!, ".worker-lease");

    assert.equal(await peekWorkerLease(), false, "peek before any lease exists");
    assert.ok(!fs.existsSync(lease), "and peeking wrote nothing");

    assert.equal(await holdsWorkerLease(), true, "an unclaimed lease is taken");
    assert.equal(await peekWorkerLease(), true, "and peek now sees our ownership");
    assert.equal(await holdsWorkerLease(), true, "the holder renews freely");

    // A fresh lease held by someone else blocks us from CLAIMING — but the
    // peek still reports a live worker, because that is the operational
    // question a probe asks (and module identity doesn't survive bundling).
    fs.writeFileSync(lease, JSON.stringify({ owner: "other-worker", renewedAt: Date.now() }));
    assert.equal(await holdsWorkerLease(), false, "a live foreign lease is respected");
    assert.equal(await peekWorkerLease(), true, "a live worker exists — whoever it is");
    assert.equal(await peekWorkerLease(Date.now() + 120_000), false, "a stale lease is no worker");

    // …until it goes stale, and then it's claimable.
    fs.writeFileSync(lease, JSON.stringify({ owner: "other-worker", renewedAt: Date.now() - 120_000 }));
    assert.equal(await holdsWorkerLease(), true, "a stale lease is taken over");
  }));

test("queueStats separates ready, scheduled-ahead and claimed", async () =>
  await withWorkspace(async () => {
    await enqueueFlowRun("acme", "desk", [STEP], "a", null);
    await enqueueFlowRun("acme", "desk", [STEP], "b", null);
    // Push one job's deadline into the future, the way a wait: does.
    const pending = pendingDir();
    const name = fs.readdirSync(pending).filter((f) => f.endsWith(".json"))[0];
    const job = JSON.parse(fs.readFileSync(path.join(pending, name), "utf8"));
    fs.writeFileSync(
      path.join(pending, name),
      JSON.stringify({ ...job, notBefore: new Date(Date.now() + 60_000).toISOString() }),
    );
    const claimed = await claimNext(); // claims the OTHER job (deadline is skipped)
    assert.ok(claimed);

    const stats = await queueStats();
    assert.equal(stats.pending, 0, "the ready job was claimed");
    assert.equal(stats.scheduledAhead, 1, "the deadline job is scheduled, not late");
    assert.equal(stats.claimed, 1);
    assert.equal(stats.oldestPendingSecs, null, "nothing ready means no age to report");
    assert.equal(stats.oldestClaimSecs, null, "the file queue never renews a claim, so it reports no age");
    await claimed!.release();
  }));

// ---------------------------------------------------------- fair scheduling
//
// A plain FIFO is correct for one account and wrong the moment there are two.
// The case that matters is the one a customer notices: someone else enqueued a
// backlog first, and now your single job is behind all of it.

test("one account's backlog does not put another account behind all of it", async () => {
  // 'bulk' enqueues 100 jobs, then 'small' enqueues 1. Under FIFO the small
  // account waits for 100 runs; under fair ordering it waits for one.
  const entries: { name: string; tenant: string }[] = [];
  for (let i = 0; i < 100; i++) {
    entries.push({ name: `${String(1000 + i).padStart(14, "0")}-run-bulk${i}.json`, tenant: "bulk" });
  }
  entries.push({ name: `${String(9999).padStart(14, "0")}-run-small.json`, tenant: "small" });

  const order = fairOrder(entries);
  const smallAt = order.findIndex((n) => n.includes("run-small"));
  assert.equal(order.length, 101, "every job is still scheduled, none dropped");
  assert.ok(
    smallAt <= 1,
    `the quiet account should be served in the first round, was position ${smallAt}`,
  );
});

test("within one account it is still first come, first served", async () => {
  const entries = [3, 1, 2].map((i) => ({
    name: `${String(i).padStart(14, "0")}-run-${i}.json`,
    tenant: "solo",
  }));
  const order = fairOrder(entries);
  assert.deepEqual(
    order.map((n) => n.split("-run-")[1]),
    ["1.json", "2.json", "3.json"],
    "one account keeps strict arrival order",
  );
});

test("accounts are taken in the order their oldest job arrived, not alphabetically", async () => {
  // 'zeta' was waiting first; fairness must not hand 'alpha' the front of the
  // queue for having an earlier name.
  const order = fairOrder([
    { name: "00000000000001-run-z1.json", tenant: "zeta" },
    { name: "00000000000002-run-a1.json", tenant: "alpha" },
  ]);
  assert.equal(order[0], "00000000000001-run-z1.json");
});

test("a single account is unchanged by fair ordering", async () => {
  const names = ["00000000000001-run-a.json", "00000000000002-run-b.json"];
  const order = fairOrder(names.map((name) => ({ name, tenant: "one" })));
  assert.deepEqual(order, names, "the common case is exactly FIFO");
});

test("a wait: hands the job back BEFORE the claim is released, and it survives that", async () =>
  await withWorkspace(async () => {
    // The worker's real order: park → hand back with the deadline → finally
    // releases the claim. The older test released first and then
    // re-enqueued, which is not the order the loop runs in — and on the
    // table store that order was the bug: enqueue's "already lined up" guard
    // saw the worker's own claim, did nothing, and release deleted the row.
    const run = await enqueueFlowRun("acme", "desk", [{ ...STEP, waitSecs: 3600 }], "drip", null);
    const claim = (await claimNext())!;
    await driveRun("acme", "desk", readRun("acme", "desk", run.id)!, null, [], { parkOnApproval: true });
    const parked = readRun("acme", "desk", run.id)!;
    assert.equal(parked.status, "queued");

    await enqueueResume("acme", "desk", run.id); // hand back, claim still held
    assert.equal(fs.readdirSync(pendingDir()).filter(name => name.endsWith(`-${run.id}.json`)).length, 0, "the wake-up is recorded on the existing claim");
    await claim.release(); //                       then the finally lets go
    const pending = fs.readdirSync(pendingDir()).filter((f) => f.includes(run.id));
    assert.equal(pending.length, 1, "exactly one pending job remains after the release");
    const claimedDir = path.join(process.env.FOLDRUN_DATA!, "queue/claimed");
    const claimed = fs.existsSync(claimedDir) ? fs.readdirSync(claimedDir).filter((f) => f.includes(run.id)) : [];
    assert.equal(claimed.length, 0, "and no claimed one");
  }));


// ── a dead worker's claims come back at once ────────────────────────────────

test("a claim is dead when its host's lease is gone or held by someone else, never when it is ours", async () => {
  const { claimOwnerDead } = await import("../src/queue.ts");
  const me = "podA:11-abc";
  assert.equal(claimOwnerDead("podA:11-abc", "podA:11-abc", me), false, "our own claim");
  assert.equal(claimOwnerDead("podB:22-def", "podB:22-def", me), false, "a peer that still holds its lease");
  assert.equal(claimOwnerDead("podB:22-def", null, me), true, "lease gone: the pod is dead");
  assert.equal(claimOwnerDead("podB:22-def", "podB:33-xyz", me), true, "same hostname, new process: the old one is dead");
  assert.equal(claimOwnerDead("11-abc", null, me), false, "an old-shape owner with no hostname is left to the stale window");
  assert.equal(claimOwnerDead(null, null, me), false, "unclaimed");
  // A claim carries its own token after the worker's name; the worker is what lives or dies.
  assert.equal(claimOwnerDead(`${me}/7`, null, me), false, "our own claim, by its token");
  assert.equal(claimOwnerDead("podB:22-def/3", "podB:22-def", me), false, "a live peer's claim");
  assert.equal(claimOwnerDead("podB:22-def/3", null, me), true, "a dead peer's claim");
});

// A rerun copied every record after the chosen step, on-fail rescues
// included, as pending work: blog-desk run-mvho48lc-l1cd (21 Oct 2026)
// started with 77 fixers pending. The rescues also made the record's step
// count differ from the flow's, so the reset steps lost the flow's options.
for (const [label, marked] of [["marked with rescueOf", true], ["old-format, by its <rescue> block", false]] as const) {
  test(`a re-run drops on-fail rescues (${label}) and takes fresh options again`, async () =>
    await withWorkspace(async () => {
      const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
      fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
      fs.writeFileSync(
        path.join(ws, "flows/send.md"),
        "---\nname: send\n---\n\n1. [[writer]] — write it\n2. [[writer]] — check it\n   verify: contains: OK\n   on-fail: [[writer]]\n3. [[writer]] — send it\n",
      );
      const rescue = (n: number) => ({
        agent: "writer", group: 2, optional: false, status: n === 0 ? "failed" : "pending", events: [], result: null, costUsd: 0,
        instruction: "check it\n\n<rescue>\nYou are taking this step over: [[writer]] attempted it and failed. Its failure:\nboom\n</rescue>",
        ...(marked ? { rescueOf: "writer" } : {}),
      });
      writeRun("acme", "desk", {
        id: "run-rescued", flow: "send", status: "failed",
        startedAt: "2026-10-21T00:00:00.000Z", finishedAt: "2026-10-21T00:10:00.000Z",
        steps: [
          { agent: "writer", instruction: "write it", group: 1, optional: false, status: "completed", events: [], result: "done", costUsd: 0.1 },
          { agent: "writer", instruction: "check it (old wording)", group: 2, optional: false, status: "failed", events: [], result: null, costUsd: 0.01 },
          rescue(0), rescue(1), rescue(2),
          { agent: "writer", instruction: "send it", group: 3, optional: false, status: "skipped", events: [], result: null, costUsd: 0 },
        ],
      } as unknown as RunRecord);

      const rerun = await rerunFrom("acme", "desk", "run-rescued", { step: 2 });
      assert.deepEqual(rerun.steps.map((s) => s.instruction), ["write it", "check it", "send it"], "no rescue copied, and the flow's words are back");
      assert.equal(rerun.steps.filter((s) => s.status === "pending").length, 2);
      assert.equal(rerun.steps[1].verify, "contains: OK", "the fresh options came from the flow");
      assert.equal(rerun.steps[1].onFail, "writer");
      // A rescue cannot be the step a re-run starts from.
      await assert.rejects(async () => await rerunFrom("acme", "desk", "run-rescued", { step: 3 }), /on-fail rescue/);
    }));
}

// sandbox: own jobs sit at the end of the record. A re-run carries a carried
// step's jobs with it, and gives a reset step none of the source run's.
test("a re-run carries a carried step's jobs, and a reset step starts with no delegations", async () =>
  await withWorkspace(async () => {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "flows/two.md"), "---\nname: two\n---\n\n1. [[writer]] — draft\n2. [[editor]] — edit\n");
    const job = (id: string, of: string) => ({ agent: "reader", subagentOf: of, delegation: id, instruction: "read", group: 1, optional: true, status: "completed", events: [], result: "notes", costUsd: 0.02 });
    writeRun("acme", "desk", {
      id: "run-deleg", flow: "two", status: "failed",
      startedAt: "2026-10-22T00:00:00.000Z", finishedAt: "2026-10-22T00:10:00.000Z",
      steps: [
        { agent: "writer", instruction: "draft", group: 1, optional: false, status: "completed", events: [], result: "draft", costUsd: 0.1, delegations: [{ id: "d_w", agent: "reader", status: "completed" }] },
        { agent: "editor", instruction: "edit", group: 2, optional: false, status: "failed", events: [], result: null, costUsd: 0.1, delegations: [{ id: "d_e", agent: "reader", status: "completed" }] },
        job("d_w", "writer"),
        job("d_e", "editor"),
      ],
    } as unknown as RunRecord);
    const rerun = await rerunFrom("acme", "desk", "run-deleg", { step: 2 });
    assert.deepEqual(rerun.steps.map((s) => s.agent), ["writer", "editor", "reader"]);
    assert.equal(rerun.steps[2].delegation, "d_w", "the carried writer's job came with it");
    assert.equal(rerun.steps[2].carriedFrom, "run-deleg");
    assert.equal(rerun.steps[1].delegations, undefined, "the reset editor starts with none");
    assert.equal(rerun.steps[0].delegations?.[0].id, "d_w");
    await assert.rejects(async () => await rerunFrom("acme", "desk", "run-deleg", { step: 3 }), /a job writer handed to reader/);
  }));

test("a second stop says the run is already failed, even after the driver saved", async () =>
  await withWorkspace(async () => {
    const run = await enqueueFlowRun("acme", "desk", [
      { agent: "writer", instruction: "x", group: 1, optional: false },
      { agent: "writer", instruction: "y", group: 1, optional: false },
    ], "two");
    const inMemory = readRun("acme", "desk", run.id)!;
    inMemory.status = "running";
    inMemory.steps[0].status = "running";
    writeRun("acme", "desk", inMemory);
    stopRun("acme", "desk", run.id);
    assert.throws(() => stopRun("acme", "desk", run.id), /already failed/);
  }));

// 27 Oct 2026: a run parked for room goes back to the queue to look again
// after FOLDRUN_ROOM_RECHECK_SEC — or sooner, at an earlier wait: deadline.
test("a run parked for room is claimed again after the recheck, a wait: deadline wins when sooner", () => {
  const now = Date.parse("2026-10-27T00:00:00Z");
  const step = (extra: Record<string, unknown>) => ({ agent: "a", instruction: "", group: 1, optional: false, status: "pending", events: [], result: null, ...extra });
  const room = { roomWait: { since: "2026-10-26T23:00:00Z", why: "full", cpus: 1, memGiB: 1 } };
  const prev = process.env.FOLDRUN_ROOM_RECHECK_SEC;
  delete process.env.FOLDRUN_ROOM_RECHECK_SEC;
  try {
    const parked = { status: "queued", parkedAt: "2026-10-27T00:00:00Z", steps: [step(room)] } as unknown as RunRecord;
    assert.equal(parkedNotBefore(parked, now), "2026-10-27T00:00:20.000Z", "20 s by default");
    process.env.FOLDRUN_ROOM_RECHECK_SEC = "45";
    assert.equal(parkedNotBefore(parked, now), "2026-10-27T00:00:45.000Z");
    const both = { ...parked, steps: [step(room), step({ waitUntil: "2026-10-27T00:00:10Z" })] } as unknown as RunRecord;
    assert.equal(parkedNotBefore(both, now), "2026-10-27T00:00:10.000Z", "the sooner of the two");
    assert.equal(parkedNotBefore({ ...parked, parkedAt: null } as unknown as RunRecord, now), null, "not parked: none");
    assert.equal(parkedNotBefore({ ...parked, steps: [step({})] } as unknown as RunRecord, now), null, "parked on a gate: it waits for its answer");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_ROOM_RECHECK_SEC;
    else process.env.FOLDRUN_ROOM_RECHECK_SEC = prev;
  }
});

test("a conversation (FOL-162): enqueued with its context and input on the first write; a re-run stays in it and reads it at the first step it runs", async () => {
  await withWorkspace(async () => {
    const { runContext } = await import("../../foldrun-core/src/conversation.ts");
    const { admitFlowRun, AdmissionRefused } = await import("../src/flow-admission.ts");
    const ctx = runContext("order-42");
    const steps = [
      { agent: "writer", instruction: "draft", group: 1, optional: false },
      { agent: "writer", instruction: "polish", group: 2, optional: false },
    ];
    const run = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { conversation: { context: ctx, input: { text: "and april?" } } });
    const stored = readRun("acme", "desk", run.id)!;
    assert.deepEqual(stored.context, ctx, "on the record from its first write");
    assert.equal(stored.input?.text, "and april?");
    assert.equal(stored.steps[0]!.conversationTurn, true);
    assert.equal(stored.steps[1]!.conversationTurn, undefined);

    // Finished, then re-run: from step 1 the task's step reads it; from step 2, step 2 does.
    stored.status = "completed";
    stored.finishedAt = new Date().toISOString();
    stored.steps = stored.steps.map((s) => ({ ...s, status: "completed" as const, result: "ok", history: { context: "order-42", runs: ["x"], omitted: 0, truncated: 0, chars: 10, hash: "abc" } }));
    writeRun("acme", "desk", stored);
    const again = await rerunFrom("acme", "desk", run.id, { step: 1 });
    assert.deepEqual(again.context, ctx, "the same conversation");
    assert.equal(again.input?.text, "and april?");
    assert.equal(again.steps[0]!.conversationTurn, true);
    assert.equal(again.steps[0]!.history, undefined, "what it is given is written when it starts");
    const later = await rerunFrom("acme", "desk", run.id, { step: 2 });
    assert.equal(later.steps[1]!.conversationTurn, true, "from a later step, the first step it runs reads it");
    assert.equal(later.steps[1]!.history, undefined);
    assert.equal(later.steps[0]!.conversationTurn, true, "the carried step keeps what it was");
    assert.deepEqual(later.steps[0]!.history?.runs, ["x"], "and what it was given there");

    // context with `from` is refused: the conversation reaches the first step, which from skips.
    const flow = { name: "chat", steps, trigger: "manual" } as unknown as Parameters<typeof admitFlowRun>[0]["flow"];
    await assert.rejects(admitFlowRun({ tenant: "acme", workspace: "desk", flow, from: 2, conversation: { context: ctx } }), (e: unknown) => e instanceof AdmissionRefused && /context and from/.test((e as Error).message));
  });
});

test("inputs (FOL-163): held before the run is queued, carried and held again on a re-run, refused with from, released with the run", async () => {
  await withWorkspace(async () => {
    const storage = await import("../../foldrun-core/src/storage.ts");
    const { admitFlowRun, AdmissionRefused } = await import("../src/flow-admission.ts");
    await storage.putFile("acme", "desk", "in/a.txt", Buffer.from("alpha"), "user:a@x");
    const files = storage.resolveRunInputs("acme", "desk", ["in/a.txt"]);
    const held = (id: string) => storage.readIndex("acme", "desk").files.filter((f) => f.path.startsWith(`${storage.RUN_INPUTS_PREFIX}${id}/`)).length;
    const steps = [{ agent: "writer", instruction: "read it", group: 1, optional: false }];

    const run = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { inputs: files });
    const stored = readRun("acme", "desk", run.id)!;
    assert.deepEqual(stored.inputs, files, "on the record from its first write");
    assert.equal(stored.steps[0]!.inputsTurn, true);
    assert.equal(held(run.id), 1, "held before any worker can see it");

    // The file is overwritten after: a re-run still reads what the source read.
    await storage.putFile("acme", "desk", "in/a.txt", Buffer.from("CHANGED"), "user:a@x");
    stored.status = "completed";
    stored.finishedAt = new Date().toISOString();
    stored.steps = stored.steps.map((st) => ({ ...st, status: "completed" as const, result: "ok" }));
    writeRun("acme", "desk", stored);
    const again = await rerunFrom("acme", "desk", run.id, { step: 1 });
    assert.deepEqual(again.inputs, files);
    assert.equal(again.steps[0]!.inputsTurn, true);
    assert.equal(held(again.id), 1, "held again for the re-run");
    const into = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-stage-"));
    await storage.stageRunInputs("acme", "desk", again.id, files, into);
    assert.equal(fs.readFileSync(path.join(into, "in/a.txt"), "utf8"), "alpha");

    // Bytes gone between the resolve and the hold undo the run.
    await storage.putFile("acme", "desk", "in/b.txt", Buffer.from("beta"), "user:a@x");
    const gone = storage.resolveRunInputs("acme", "desk", ["in/b.txt"]);
    await storage.deleteFile("acme", "desk", "in/b.txt");
    const before = listRunSummariesAll();
    await assert.rejects(enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { inputs: gone }), (e: unknown) => e instanceof storage.MissingInput);
    assert.equal(listRunSummariesAll(), before, "the run was undone, not left queued");

    const two = [...steps, { agent: "writer", instruction: "then", group: 2, optional: false }];
    const flow = { name: "chat", steps: two, trigger: "manual" } as unknown as Parameters<typeof admitFlowRun>[0]["flow"];
    await assert.rejects(admitFlowRun({ tenant: "acme", workspace: "desk", flow, from: 2, inputs: files }), (e: unknown) => e instanceof AdmissionRefused && /inputs and from/.test((e as Error).message));

    deleteRun("acme", "desk", run.id);
    for (let i = 0; i < 50 && held(run.id); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(held(run.id), 0, "released with the run");
    assert.equal(held(again.id), 1, "the re-run keeps its own");
  });
});

function listRunSummariesAll(): number {
  return fs.readdirSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/runs")).filter((f) => f.endsWith(".json")).length;
}

test("an end customer (FOL-168): on the run from its first write, carried on a re-run; a blocked one is not started or re-run", async () => {
  await withWorkspace(async () => {
    const customers = await import("../src/customers.ts");
    customers.forgetBlocks();
    const steps = [{ agent: "writer", instruction: "go", group: 1, optional: false }];
    const run = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-42" });
    const stored = readRun("acme", "desk", run.id)!;
    assert.equal(stored.customer, "c-42");
    stored.status = "completed";
    stored.finishedAt = new Date().toISOString();
    stored.steps = stored.steps.map((st) => ({ ...st, status: "completed" as const, result: "ok" }));
    writeRun("acme", "desk", stored);
    const again = await rerunFrom("acme", "desk", run.id, { step: 1 });
    assert.equal(again.customer, "c-42", "the same customer's run");

    await customers.blockCustomer("acme", "c-42", "ana@acme.test");
    await assert.rejects(enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-42" }), (e: unknown) => e instanceof customers.CustomerRefused && e.status === 403);
    await assert.rejects(rerunFrom("acme", "desk", run.id, { step: 1 }), (e: unknown) => e instanceof customers.CustomerRefused);
    const other = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-43" });
    assert.equal(readRun("acme", "desk", other.id)!.customer, "c-43", "the account's other customers carry on");
  });
});

test("a run held to its hosts (FOL-695): on the record from its first write, [] kept as a list, carried on a re-run", async (t) => {
  process.env.FOLDRUN_HELD_RUNS = "1";
  t.after(() => delete process.env.FOLDRUN_HELD_RUNS);
  await withWorkspace(async () => {
    const steps = [{ agent: "writer", instruction: "go", group: 1, optional: false }];
    const run = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { allowedHosts: ["Preview-42.example.com", "preview-42.example.com."] });
    const stored = readRun("acme", "desk", run.id)!;
    assert.deepEqual(stored.allowedHosts, ["preview-42.example.com"], "kept lowercase, each once");
    stored.status = "completed";
    stored.finishedAt = new Date().toISOString();
    stored.steps = stored.steps.map((st) => ({ ...st, status: "completed" as const, result: "ok" }));
    writeRun("acme", "desk", stored);
    const again = await rerunFrom("acme", "desk", run.id, { step: 1 });
    assert.deepEqual(again.allowedHosts, ["preview-42.example.com"], "a re-run never runs wider");
    assert.deepEqual(stored.needs, ["run-hosts"], "FOL-703: a worker that does not know held runs refuses it");
    assert.deepEqual(again.needs, ["run-hosts"], "FOL-703: and so does its re-run");
    const none = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { allowedHosts: [] });
    assert.deepEqual(readRun("acme", "desk", none.id)!.allowedHosts, [], "[] is a list: no host");
    const open = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, {});
    assert.equal(readRun("acme", "desk", open.id)!.allowedHosts, undefined, "absent: as network: allows");
  });
});

test("a run that needs a feature this release does not hold is not re-run (FOL-703, Codex r1)", async () => {
  await withWorkspace(async () => {
    const steps = [{ agent: "writer", instruction: "go", group: 1, optional: false }];
    const run = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, {});
    const stored = readRun("acme", "desk", run.id)!;
    stored.status = "failed";
    stored.finishedAt = new Date().toISOString();
    stored.needs = ["hosts-v2"];
    stored.steps = stored.steps.map((st) => ({ ...st, status: "failed" as const }));
    writeRun("acme", "desk", stored);
    const before = listRunSummariesAll();
    await assert.rejects(rerunFrom("acme", "desk", run.id, { step: 1 }), (e: unknown) => (e as { status?: number }).status === 409 && /needs hosts-v2/.test(String(e)));
    assert.equal(listRunSummariesAll(), before, "no run was made");
  });
});

test("held runs switched off (FOL-695, Codex r4): neither a start nor a re-run of a held run is queued", async () => {
  await withWorkspace(async () => {
    const { HeldRunsOff } = await import("../src/queue.ts");
    const steps = [{ agent: "writer", instruction: "go", group: 1, optional: false }];
    process.env.FOLDRUN_HELD_RUNS = "1";
    const run = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { allowedHosts: ["preview-42.example.com"] });
    const stored = readRun("acme", "desk", run.id)!;
    stored.status = "completed";
    stored.finishedAt = new Date().toISOString();
    stored.steps = stored.steps.map((st) => ({ ...st, status: "completed" as const, result: "ok" }));
    writeRun("acme", "desk", stored);
    delete process.env.FOLDRUN_HELD_RUNS;
    const before = listRunSummariesAll();
    await assert.rejects(enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { allowedHosts: [] }), (e: unknown) => e instanceof HeldRunsOff && (e as InstanceType<typeof HeldRunsOff>).status === 409);
    await assert.rejects(rerunFrom("acme", "desk", run.id, { step: 1 }), (e: unknown) => e instanceof HeldRunsOff);
    assert.equal(listRunSummariesAll(), before, "no run was made");
    const open = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, {});
    assert.ok(open.id, "a run without a list is untouched");
  });
});

test("an end customer's open runs (FOL-168 phase 2): counted from the records, refused 429 at its most, room again once one ends; another customer is not held", async () => {
  await withWorkspace(async () => {
    const customers = await import("../src/customers.ts");
    customers.forgetBlocks();
    await customers.setCustomerLimits("acme", { maxOpenRuns: 2, startsPerMinute: 100 }, "ana@acme.test");
    try {
      const steps = [{ agent: "writer", instruction: "go", group: 1, optional: false }];
      const a = await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-open" });
      await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-open" });
      await assert.rejects(enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-open" }), (e: unknown) => e instanceof customers.CustomerRefused && e.status === 429 && e.code === "customer_open_runs");
      await enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-other" });
      // Two at once for the last slot: one wins.
      const stored = readRun("acme", "desk", a.id)!;
      writeRun("acme", "desk", { ...stored, status: "completed", finishedAt: new Date().toISOString() });
      const race = await Promise.allSettled([
        enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-open" }),
        enqueueFlowRun("acme", "desk", steps, "chat", null, [], null, { customer: "c-open" }),
      ]);
      assert.equal(race.filter((r) => r.status === "fulfilled").length, 1, "exactly one took the freed slot");
    } finally {
      await customers.setCustomerLimits("acme", { maxOpenRuns: null, startsPerMinute: null }, "ana@acme.test");
    }
  });
});

test("FOL-668 r3: a re-run drops the old picks of a chooser it runs again, keeps those of a carried one, and zeroes carried side spend", async () =>
  await withWorkspace(async () => {
    const done = { status: "completed", events: [], costUsd: 0.1 };
    const source = {
      id: "run-pk", flow: "pick-flow", status: "completed", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:10:00.000Z",
      steps: [
        { agent: "lead", instruction: "choose", group: 1, optional: false, delegate: ["a", "b"], delegated: true, result: "a: do a", sideCostUsd: 0.7, ...done },
        { agent: "a", instruction: "do a", group: 1, optional: false, pickOf: "lead", result: "a done", ...done },
        { agent: "lead", instruction: "choose again", group: 2, optional: false, delegate: ["a", "b"], delegated: true, result: "a: again", ...done },
        { agent: "a", instruction: "again", group: 2, optional: false, pickOf: "lead", result: "ok", ...done },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);
    const rerun = await rerunFrom("acme", "desk", "run-pk", { step: 3 });
    assert.deepEqual(rerun.steps.map((s) => `${s.agent}:${s.instruction}:${s.status}`), [
      "lead:choose:completed", "a:do a:completed", "lead:choose again:pending",
    ]);
    assert.equal(rerun.steps[0]!.sideCostUsd, undefined, "carried side spend is not this run's");
    assert.equal(rerun.steps[2]!.delegated, undefined, "the chooser expands its new picks");
    // A run from before picks were marked: the pick is copied and the chooser stays expanded, so nothing runs twice.
    const old = { ...source, id: "run-pk-old", steps: source.steps.map((st) => { const { pickOf: _p, ...rest } = st as unknown as Record<string, unknown>; return rest; }) } as unknown as RunRecord;
    writeRun("acme", "desk", old);
    const r2 = await rerunFrom("acme", "desk", "run-pk-old", { step: 3 });
    assert.equal(r2.steps.length, 4);
    assert.equal(r2.steps[2]!.delegated, true);
    // A chooser that picked nobody chooses again.
    const none = { ...source, id: "run-pk-none", steps: [source.steps[0], source.steps[1], { ...source.steps[2], events: [{ t: "x", type: "info", text: "delegate: chose nobody (could have called on a, b)" }] }] } as unknown as RunRecord;
    writeRun("acme", "desk", none);
    const r3 = await rerunFrom("acme", "desk", "run-pk-none", { step: 3 });
    assert.equal(r3.steps[2]!.delegated, undefined);
    // Carried once (its events replaced), the record still says it picked nobody.
    const carriedNone = { ...source, id: "run-pk-c", steps: [source.steps[0], source.steps[1], { ...source.steps[2], events: [], pickedNone: true, carriedFrom: "run-x" }] } as unknown as RunRecord;
    writeRun("acme", "desk", carriedNone);
    const r4 = await rerunFrom("acme", "desk", "run-pk-c", { step: 3 });
    assert.equal(r4.steps[2]!.delegated, undefined);
    // Two reruns from a run before pickedNone: carried with its event, then re-run from the chooser.
    const legacy = { ...source, id: "run-pk-l", steps: [{ ...source.steps[0], events: [{ t: "x", type: "info", text: "delegate: chose nobody (could have called on a, b)" }] }, { ...source.steps[2], group: 2 }] } as unknown as RunRecord;
    const legacySteps = legacy.steps.map((st) => { const { pickOf: _p, ...rest } = st as unknown as Record<string, unknown>; return rest; });
    writeRun("acme", "desk", { ...legacy, steps: legacySteps } as unknown as RunRecord);
    const b = await rerunFrom("acme", "desk", "run-pk-l", { step: 2 });
    assert.equal(b.steps[0]!.pickedNone, true, "carrying moves the empty choice onto the record");
    writeRun("acme", "desk", { ...b, status: "completed", steps: b.steps.map((st) => ({ ...st, status: "completed" })) } as unknown as RunRecord);
    const c = await rerunFrom("acme", "desk", b.id, { step: 1 });
    assert.equal(c.steps[0]!.delegated, undefined);
  }));

test("a queued rerun pins an unset flow model across redeploy", async () =>
  await withWorkspace(async () => {
    const dir = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    const file = path.join(dir, "send.md");
    const flow = "1!. [[writer]] — write\n";
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, flow);
    writeRun("acme", "desk", {
      id: "run-unset-model", flow: "send", status: "failed",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [{ agent: "writer", instruction: "write", group: 1, optional: false, status: "failed", events: [], result: null, costUsd: null }],
    });
    const rerun = await rerunFrom("acme", "desk", "run-unset-model", { step: 1 });
    fs.writeFileSync(file, "---\nmodel: opus\n---\n" + flow);
    const queued = readRun("acme", "desk", rerun.id)!;
    assert.equal(queued.modelOverride, null);
    await driveRun("acme", "desk", queued, undefined, [], { parkOnApproval: true });
    const parked = readRun("acme", "desk", rerun.id)!;
    assert.equal(parked.modelOverride, null);
    assert.equal(parked.steps[0].status, "awaiting-approval");
  }));

test("a rerun clears historical selections on reset steps in a reshaped flow", async () =>
  await withWorkspace(async () => {
    const dir = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "send.md"), "1. [[writer]] — write it\n2. [[checker]] — check it\n3. [[fixer]] — fix it\n");
    const source = {
      id: "run-reshaped", flow: "send", status: "failed",
      startedAt: "2026-08-26T00:00:00.000Z", finishedAt: "2026-08-26T00:10:00.000Z",
      steps: [
        { agent: "writer", instruction: "write it", group: 1, status: "completed", events: [], result: "done", model: "carried-model" },
        { agent: "checker", instruction: "original check", group: 2, status: "failed", events: [], result: "BAD",
          model: "old-model", models: ["old-model", "old-retry"], effort: "max", requestModel: "old-model", requestEffort: "max" },
      ],
    } as unknown as RunRecord;
    writeRun("acme", "desk", source);
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 2 });
    assert.equal(rerun.steps[0].model, "carried-model");
    const reset = rerun.steps[1];
    assert.equal(reset.instruction, "original check");
    assert.deepEqual([reset.model, reset.models, reset.effort, reset.requestModel, reset.requestEffort], Array(5).fill(undefined));

  }));

function reviewFixture() {
  const workspace = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
  const flowFile = path.join(workspace, "flows/review.md");
  fs.mkdirSync(path.dirname(flowFile), { recursive: true });
  fs.mkdirSync(path.join(workspace, "agents/critic"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "agents/critic/agent.md"), "---\nname: critic\ndescription: review\n---\n");
  const flow = "1. [[writer]] — draft\n2. [[critic]] — review\n   loop: 2\n   until: APPROVED\n";
  const t = new Date().toISOString();
  const source: RunRecord = {
    id: "run-review-source", flow: "review", status: "failed", startedAt: t, finishedAt: t,
    steps: [
      {
        ...STEP, status: "failed", result: null, costUsd: null,
        events: [{ t, type: "info", text: "loop: sent back with [[critic]]'s notes (round 1 of 2)" }],
        loopNotes: { from: "critic", criticGroup: 2, round: 1, of: 2, reply: "unique review notes" },
      },
      {
        agent: "critic", instruction: "review", group: 2, optional: false, status: "skipped", result: null,
        events: [{ t, type: "info", text: 'loop: result does not say "APPROVED" on a line of its own — winding back one group (1 cycle left)' }],
        costUsd: null, loop: 2, until: "APPROVED", loopRemaining: 1,
      },
    ],
  };
  return { flowFile, flow, source };
}

test("rerun from the writer seeds only a matching critique and starts with a fresh loop budget", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    fs.writeFileSync(flowFile, flow);
    writeRun("acme", "desk", source);
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.deepEqual(rerun.steps[0].loopNotes, { ...source.steps[0].loopNotes, sourceRun: source.id });
    assert.equal(rerun.steps[1].loopRemaining, 2);

    const isolation = platform.isolation;
    const previous = process.env.FOLDRUN_RUN_ISOLATION;
    const prompts: string[] = [];
    process.env.FOLDRUN_RUN_ISOLATION = "review-test";
    registerPlatform({ isolation: { "review-test": async ({ input }) => {
      prompts.push(input.prompt);
      return { status: "completed", result: input.prompt.startsWith("review") ? "APPROVED" : "revised", costUsd: 0 };
    } } });
    try {
      await driveRun("acme", "desk", readRun("acme", "desk", rerun.id)!);
      assert.equal(readRun("acme", "desk", rerun.id)!.status, "completed");
      assert.match(prompts[0], /sent back by \[\[critic\]\] \(round 1 of 2\)\. It said:\n\nunique review notes\n\nReview from run run-review-source\./);
      assert.equal(prompts[0].match(/unique review notes/g)?.length, 1);
      assert.doesNotMatch(prompts[1], /sent back by|unique review notes/);
    } finally {
      registerPlatform({ isolation });
      if (previous === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
      else process.env.FOLDRUN_RUN_ISOLATION = previous;
    }

    const fromCritic = await rerunFrom("acme", "desk", source.id, { step: 2 });
    assert.equal(fromCritic.steps[1].loopNotes, undefined);
    fs.writeFileSync(flowFile, flow.replace("[[critic]]", "[[other]]"));
    const changed = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(changed.steps[0].loopNotes, undefined);
    fs.writeFileSync(flowFile, flow.replace("   loop: 2\n   until: APPROVED\n", ""));
    const disconnected = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(disconnected.steps[0].loopNotes, undefined);
  }));

test("Reruns can carry notes saved before reviewer identity was recorded", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const notes = { from: "critic", reply: "legacy notes", round: 1, of: 2 };
    source.steps[0].loopNotes = notes;
    fs.writeFileSync(flowFile, flow);
    writeRun("acme", "desk", source);

    const fromCritic = await rerunFrom("acme", "desk", source.id, { step: 2 });
    assert.deepEqual(fromCritic.steps[0].loopNotes, { ...notes, sourceRun: source.id });
    const fromWriter = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(fromWriter.steps[0].loopNotes, undefined);
  }));

test("Rerun seeds only a send-back from the source reviewer's latest attempt", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    fs.writeFileSync(flowFile, flow);
    const writer = source.steps[0], critic = source.steps[1];
    critic.tryEventsFrom = 0;
    writeRun("acme", "desk", source);
    const issued = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(issued.steps[0].loopNotes?.sourceRun, source.id);

    critic.tryEventsFrom = critic.events.length;
    critic.status = "failed";
    critic.result = writer.loopNotes!.reply;
    writeRun("acme", "desk", source);
    const older = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(older.steps[0].loopNotes, undefined);

    critic.tryEventsFrom = 0;
    critic.status = "skipped";
    critic.result = null;
    writer.loopNotes!.sourceRun = "run-earlier";
    writeRun("acme", "desk", source);
    const inherited = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(inherited.steps[0].loopNotes, undefined);
  }));

test("Rerun preserves a pending reviewer's send-back on a failed run", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const critic = source.steps[1];
    critic.status = "pending";
    critic.tryEventsFrom = 0;
    fs.writeFileSync(flowFile, flow);
    writeRun("acme", "desk", source);
    const rewound = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(rewound.steps[0].loopNotes?.sourceRun, source.id);

    critic.tryEventsFrom = critic.events.length;
    writeRun("acme", "desk", source);
    const older = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(older.steps[0].loopNotes, undefined);

    critic.tryEventsFrom = 0;
    source.status = "completed";
    writeRun("acme", "desk", source);
    const completed = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(completed.steps[0].loopNotes, undefined);
  }));

test("Rerun preserves a send-back when the writer's later model output resembles a loop event", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    source.steps[0].events.push({ t: source.startedAt, type: "text", text: "loop: sent back to fix the citation." });
    fs.writeFileSync(flowFile, flow);
    writeRun("acme", "desk", source);
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(rerun.steps[0].loopNotes?.sourceRun, source.id);
  }));

for (const step of [0, 1]) {
  test(`Rerun requires a runner event for the ${step === 0 ? "writer" : "reviewer"} side of a send-back`, async () =>
    await withWorkspace(async () => {
      const { flowFile, flow, source } = reviewFixture();
      source.steps[step].events[0].type = "text";
      fs.writeFileSync(flowFile, flow);
      writeRun("acme", "desk", source);
      const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(rerun.steps[0].loopNotes, undefined);
    }));
}

test("Rerun seeds a routed review after its actual rewind and a failed revision", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow } = reviewFixture();
    fs.writeFileSync(flowFile, flow + "   case: READY\n   when: READY\n");
    const isolation = platform.isolation;
    const previous = process.env.FOLDRUN_RUN_ISOLATION;
    process.env.FOLDRUN_RUN_ISOLATION = "review-test";
    registerPlatform({ isolation: { "review-test": async ({ input }) => {
      if (input.prompt.includes("sent back by")) return { status: "failed", result: null, costUsd: 0 };
      return { status: "completed", result: input.prompt.startsWith("review") ? "READY\nFix the citation." : "READY\nDraft", costUsd: 0 };
    } } });
    try {
      const source = createFlowRun("acme", "desk", loadFlow("acme", "desk", "review")!.steps, "review", "running");
      writeRun("acme", "desk", source);
      await driveRun("acme", "desk", source);
      assert.equal(readRun("acme", "desk", source.id)?.status, "failed");
      const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(rerun.steps[0].loopNotes?.reply, "READY\nFix the citation.");
      assert.equal(rerun.steps[0].loopNotes?.sourceRun, source.id);
    } finally {
      registerPlatform({ isolation });
      if (previous === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
      else process.env.FOLDRUN_RUN_ISOLATION = previous;
    }
  }));

for (const gate of ["case", "when"] as const) {
  test(`Rerun drops a ${gate} review that returns both the route and the approval marker`, async () =>
    await withWorkspace(async () => {
      const { flowFile, flow, source } = reviewFixture();
      fs.writeFileSync(flowFile, flow + `   ${gate}: READY\n`);
      source.steps[0].result = "READY\nDraft";
      source.steps[1][gate] = "READY";
      writeRun("acme", "desk", source);
      const sentBack = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(sentBack.steps[0].loopNotes?.sourceRun, source.id);

      source.steps[1].status = "completed";
      source.steps[1].result = "READY\nAPPROVED";
      source.steps[0].loopNotes!.reply = "READY\nAPPROVED";
      writeRun("acme", "desk", source);
      const approved = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(approved.steps[0].loopNotes, undefined);
    }));
}

test("A second rerun drops inherited critique after the reviewer approves", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    fs.writeFileSync(flowFile, flow.replace(/^1\./m, "10.").replace(/^2\./m, "20."));
    writeRun("acme", "desk", source);
    const first = await rerunFrom("acme", "desk", source.id, { step: 1 });
    const finished: RunRecord = {
      ...first, status: "completed", finishedAt: new Date().toISOString(),
      steps: first.steps.map((s, i) => ({ ...s, status: "completed", result: i === 0 ? "revised draft" : "APPROVED" })),
    };
    writeRun("acme", "desk", finished);
    const second = await rerunFrom("acme", "desk", first.id, { step: 1 });
    assert.equal(first.steps[0].loopNotes?.criticGroup, first.steps[1].group);
    assert.equal(second.steps[0].loopNotes, undefined);
  }));

test("Rerun skips critique from ambiguous reviewers that share an agent and group", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const critic = source.steps[1];
    source.steps.splice(1, 0, { ...critic, status: "skipped", when: "NEEDS SOURCES", result: null });
    writeRun("acme", "desk", source);
    // The reviewer that ran has lost its loop; the skipped duplicate still has one.
    fs.writeFileSync(flowFile, `${flow}   when: NEEDS SOURCES\n2. [[critic]] — second review\n`);
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(rerun.steps[1].loop, 2);
    assert.equal(rerun.steps[2].loop, undefined);
    assert.equal(rerun.steps[0].loopNotes, undefined);
  }));

test("Rerun drops critique when a regrouped sibling can delegate in the rebuilt writer group", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    source.steps.splice(1, 0, { ...STEP, agent: "peer", status: "completed", result: "peer draft" });
    writeRun("acme", "desk", source);
    fs.writeFileSync(flowFile, flow.replace("2. [[critic]]", "2. [[peer]]\n   delegate: [[writer]]\n2. [[critic]]"));

    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(rerun.steps[1].group, rerun.steps[0].group);
    assert.deepEqual(rerun.steps[1].delegate, ["writer"]);
    assert.equal(rerun.steps[0].loopNotes, undefined);
  }));

test("Rerun preserves critique from the first completed reviewer after a conditional skip", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    source.steps[0].loopNotes!.draft = "the draft that received the critique";
    source.steps.splice(1, 0, { ...source.steps[1], agent: "first-reviewer", when: "NEEDS SOURCES", status: "skipped", result: null });
    writeRun("acme", "desk", source);
    const unchanged = flow.replace("2. [[critic]]", "2. [[first-reviewer]]\n   when: NEEDS SOURCES\n   loop: 2\n   until: APPROVED\n2. [[critic]]");
    fs.writeFileSync(flowFile, unchanged);

    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.deepEqual(rerun.steps[0].loopNotes, { ...source.steps[0].loopNotes, sourceRun: source.id });

    // The earlier reviewer may complete on a later pass without supplying new feedback.
    source.steps[1].status = "completed";
    source.steps[1].result = "APPROVED";
    writeRun("acme", "desk", source);
    const afterLaterPass = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.deepEqual(afterLaterPass.steps[0].loopNotes, rerun.steps[0].loopNotes);

    fs.writeFileSync(flowFile, unchanged.replace("[[critic]] — review\n", "[[critic]] — review\n   when: NEEDS SOURCES\n"));
    const sameCondition = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(sameCondition.steps[0].loopNotes, undefined);

    fs.writeFileSync(flowFile, unchanged.replace("   when: NEEDS SOURCES\n", ""));
    const changed = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(changed.steps[0].loopNotes, undefined);
  }));

for (const each of [undefined, "lines"] as const) {
  test(`Rerun drops critique when an earlier ${each ? "lines fan-out " : ""}case intercepts the reviewer's route`, async () =>
    await withWorkspace(async () => {
      const { flowFile, flow, source } = reviewFixture();
      source.steps.splice(1, 0, { ...source.steps[1], agent: "peer", loop: undefined, until: undefined, case: "OTHER", each });
      source.steps[2].case = "READY";
      writeRun("acme", "desk", source);
      const peer = "2. [[peer]]\n   case: OTHER\n" + (each ? `   each: ${each}\n` : "");
      const routed = flow.replace("2. [[critic]]", peer + "2. [[critic]]") + "   case: READY\n";
      fs.writeFileSync(flowFile, routed);
      const reachable = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(reachable.steps[0].loopNotes?.sourceRun, source.id);

      fs.writeFileSync(flowFile, routed.replace("case: OTHER", "case: ready"));
      const shadowed = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(shadowed.steps[0].loopNotes, undefined);
    }));
}

for (const option of ["each", "when"] as const) {
  test(`Rerun drops critique when an earlier ${option}: rows of case could intercept it`, async () =>
    await withWorkspace(async () => {
      const { flowFile, flow, source } = reviewFixture();
      const csv = path.join(path.dirname(flowFile), "../agents/critic/input.csv");
      source.steps[1].case = "READY";
      source.steps.splice(1, 0, {
        ...source.steps[1], agent: "peer", loop: undefined, until: undefined, case: "OTHER",
        ...(option === "each" ? { each: "rows", eachPath: "../critic/input.csv" } : { when: "rows of ../critic/input.csv" }),
        status: "skipped", result: null,
      });
      writeRun("acme", "desk", source);
      const peer = `2. [[peer]]\n   case: OTHER\n   ${option}: rows of ../critic/input.csv\n`;
      const routed = flow.replace("2. [[critic]]", peer + "2. [[critic]]") + "   case: READY\n";
      fs.writeFileSync(flowFile, routed);
      const reachable = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(reachable.steps[0].loopNotes?.sourceRun, source.id);

      fs.writeFileSync(flowFile, routed.replace("case: OTHER", "case: READY"));
      for (const contents of [undefined, "name\n", "name\nAlice\n"]) {
        if (contents !== undefined) fs.writeFileSync(csv, contents);
        const shadowed = await rerunFrom("acme", "desk", source.id, { step: 1 });
        assert.equal(shadowed.steps[0].loopNotes, undefined, `CSV contents before rerun: ${JSON.stringify(contents)}`);
      }
    }));

  test(`Rerun preserves critique when an earlier ${option}: rows of case points outside the workspace`, async () =>
    await withWorkspace(async () => {
      const { flowFile, flow, source } = reviewFixture();
      const outside = "../../../desk-other/input.csv";
      source.steps[1].case = "READY";
      source.steps.splice(1, 0, {
        ...source.steps[1], agent: "peer", loop: undefined, until: undefined,
        ...(option === "each" ? { each: "rows", eachPath: outside } : { when: `rows of ${outside}` }),
      });
      const peer = `2. [[peer]]\n   case: READY\n   ${option}: rows of ${outside}\n`;
      fs.writeFileSync(flowFile, flow.replace("2. [[critic]]", peer + "2. [[critic]]") + "   case: READY\n");
      writeRun("acme", "desk", source);
      const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
      assert.equal(rerun.steps[0].loopNotes?.sourceRun, source.id);
    }));
}

test("Rerun drops critique when an earlier case matches a prefix of the reviewer's marker", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    source.steps.splice(1, 0, { ...source.steps[1], agent: "peer", loop: undefined, until: undefined, case: "OTHER" });
    source.steps[2].case = "READY FOR REVIEW";
    writeRun("acme", "desk", source);
    const routed = flow.replace("2. [[critic]]", "2. [[peer]]\n   case: OTHER\n2. [[critic]]") + "   case: READY FOR REVIEW\n";
    fs.writeFileSync(flowFile, routed);
    const reachable = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(reachable.steps[0].loopNotes?.sourceRun, source.id);

    fs.writeFileSync(flowFile, routed.replace("case: OTHER", "case: READY"));
    const shadowed = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(shadowed.steps[0].loopNotes, undefined);
  }));

test("Rerun matches the writer and critic in the expanded subflow layout", async () =>
  await withWorkspace(async () => {
    const { flowFile, source } = reviewFixture();
    fs.writeFileSync(path.join(path.dirname(flowFile), "prepare.md"), "1. [[writer]] — research\n2. [[writer]] — outline\n");
    fs.writeFileSync(flowFile, "1. [[flow:prepare]]\n2. [[writer]] — draft\n3. [[critic]] — review\n   loop: 2\n   until: APPROVED\n");
    const expanded = loadFlow("acme", "desk", "review")!;
    const run = createFlowRun("acme", "desk", expanded.steps, "review", "queued");
    run.status = "completed";
    for (const step of run.steps) step.status = "completed";
    run.steps[2].loopNotes = { ...source.steps[0].loopNotes!, criticGroup: 4 };
    run.steps[2].events = source.steps[0].events;
    Object.assign(run.steps[3], { status: "skipped", events: source.steps[1].events });
    writeRun("acme", "desk", run);

    const rerun = await rerunFrom("acme", "desk", run.id, { step: 3 });
    assert.equal(rerun.steps.length, 4);
    assert.deepEqual(rerun.steps[2].loopNotes, { ...run.steps[2].loopNotes, sourceRun: run.id });
  }));

test("Rerun refreshes the writer by template position after a subflow reshape", async () =>
  await withWorkspace(async () => {
    const { flowFile, source } = reviewFixture();
    const child = path.join(path.dirname(flowFile), "prepare.md");
    fs.writeFileSync(child, "1. [[writer]] — outline\n   each: lines\n2. [[writer]] — sources\n");
    fs.writeFileSync(flowFile, "1. [[writer]] — research\n2. [[flow:prepare]]\n3. [[writer]] — draft\n4. [[critic]] — review\n   loop: 2\n   until: APPROVED\n");
    const run = createFlowRun("acme", "desk", loadFlow("acme", "desk", "review")!.steps, "review", "queued");
    run.status = "completed";
    for (const step of run.steps) step.status = "completed";
    run.steps[1].status = "skipped";
    run.steps.splice(2, 0, { ...run.steps[1], each: undefined, item: "first item", status: "completed" });
    run.steps[4].loopNotes = { ...source.steps[0].loopNotes!, criticGroup: run.steps[5].group };
    run.steps[4].events = source.steps[0].events;
    Object.assign(run.steps[5], { status: "skipped", events: source.steps[1].events });
    writeRun("acme", "desk", run);

    fs.writeFileSync(child, "1. [[writer]] — sources\n1. [[writer]] — revised outline\n");
    fs.writeFileSync(flowFile, fs.readFileSync(flowFile, "utf8").replace("— draft", "— revised draft"));
    const rerun = await rerunFrom("acme", "desk", run.id, { step: 5 });
    assert.equal(rerun.steps[4].instruction, "revised draft");
    assert.equal(rerun.steps[4].loopNotes?.sourceRun, run.id);
    assert.equal(rerun.steps[5].loopNotes, undefined);
  }));

test("Rerun passes the parent flow's start hooks when a subflow cannot expand", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    fs.writeFileSync(flowFile, `---\nhooks: [gate]\n---\n\n${flow.replace("[[writer]]", "[[flow:missing]]")}`);
    writeRun("acme", "desk", source);

    const blocked = new Error("hook refused the rerun");
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, {
      beforeCreate: async ({ flowHooks, task }) => {
        assert.deepEqual(flowHooks, ["gate"]);
        assert.equal(task, source.steps[0].instruction);
        throw blocked;
      },
    }), (err) => err === blocked);
    assert.deepEqual(pendingJobs(), []);
  }));

test("Rerun drops fallback critique when a later case always matches its when marker", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const reviewer = source.steps[1];
    reviewer.when = "READY";
    reviewer.else = true;
    source.steps.push({ ...reviewer, agent: "peer", when: undefined, else: undefined, loop: undefined, until: undefined, case: "OTHER" });
    writeRun("acme", "desk", source);

    const routed = flow + "   when: READY\n   else: true\n2. [[peer]]\n   case: OTHER\n";
    fs.writeFileSync(flowFile, routed);
    const reachable = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(reachable.steps[0].loopNotes?.sourceRun, source.id);

    fs.writeFileSync(flowFile, routed.replace("case: OTHER", "case: ready"));
    const shadowed = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(shadowed.steps[0].loopNotes, undefined);
  }));

test("A carried writer's fan-out critique stays attributed to the issuing run", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const reviewer = source.steps[1];
    source.steps[1] = { ...reviewer, each: "lines", max: 1, status: "skipped", result: null };
    source.steps.push({ ...reviewer, item: "old draft" });
    fs.writeFileSync(flowFile, flow + "   each: lines\n   max: 1\n");
    writeRun("acme", "desk", source);

    const fromCritic = await rerunFrom("acme", "desk", source.id, { step: 2 });
    const expected = { ...source.steps[0].loopNotes, sourceRun: source.id };
    assert.deepEqual(fromCritic.steps[0].loopNotes, expected);
    assert.equal(fromCritic.steps.length, 2, "the critic has not expanded in the rerun");
    fromCritic.status = "failed";
    fromCritic.steps[1].status = "failed";
    writeRun("acme", "desk", fromCritic);

    const fromWriter = await rerunFrom("acme", "desk", fromCritic.id, { step: 1 });
    assert.equal(fromWriter.steps[0].loopNotes, undefined);
  }));

test("Rerun drops inherited fan-out critique when a retry fails before review expands", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const reviewer = source.steps[1];
    source.steps[1] = { ...reviewer, each: "lines", max: 1, status: "skipped", result: null };
    source.steps.push({ ...reviewer, item: "old draft" });
    fs.writeFileSync(flowFile, flow + "   each: lines\n   max: 1\n");
    writeRun("acme", "desk", source);

    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(rerun.steps.length, 2);
    assert.equal(rerun.steps[0].loopNotes?.sourceRun, source.id);
    rerun.status = "failed";
    rerun.steps[0].status = "failed";
    writeRun("acme", "desk", rerun);

    const retry = await rerunFrom("acme", "desk", rerun.id, { step: 1 });
    assert.equal(retry.steps[0].loopNotes, undefined);
    assert.equal(retry.steps[1].loopRemaining, 2);
  }));

test("Rerun preserves critique from an unchanged single-instance fan-out reviewer", async () =>
  await withWorkspace(async () => {
    const { flowFile, flow, source } = reviewFixture();
    const reviewer = source.steps[1];
    source.steps[1] = { ...reviewer, each: "lines", max: 1, status: "skipped", result: null };
    source.steps.push({ ...reviewer, item: "old draft" });
    fs.writeFileSync(flowFile, flow + "   each: lines\n   max: 1\n");
    writeRun("acme", "desk", source);

    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.deepEqual(rerun.steps[0].loopNotes, { ...source.steps[0].loopNotes, sourceRun: source.id });
    assert.equal(rerun.steps.length, 2);
    assert.equal(rerun.steps[1].each, "lines");
    assert.equal(rerun.steps[1].loopRemaining, 2);

    fs.writeFileSync(flowFile, flow + "   each: lines\n   max: 2\n");
    const changed = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(changed.steps[0].loopNotes, undefined);
  }));

test("reruns keep the recorded flow caps and compute pool when the flow changes", async () => {
  await withWorkspace(async () => {
    const dir = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    fs.mkdirSync(dir);
    const file = path.join(dir, "cap.md");
    const edit = (front: string, timeout: number) => {
      fs.writeFileSync(file, `---\n${front}\n---\n1. [[flow:child]]\n`);
      fs.writeFileSync(path.join(dir, "child.md"), `---\ntimeout: ${timeout}s\n---\n1. [[writer]] work\n`);
    };
    edit("max_turns: 10\ncompute: {vcpu: 2}", 15);
    const source = createFlowRun("acme", "desk", loadFlow("acme", "desk", "cap")!.steps, "cap", "running");
    writeRun("acme", "desk", { ...source, status: "completed", finishedAt: new Date().toISOString() });
    edit("max_turns: 20\ncompute: {vcpu: 4}", 20);
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { caps: { max_turns: 11 } }), { code: "cap_override" });
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { caps: { compute: { vcpu: 3 } } }), { code: "cap_override" });
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { caps: { timeout: "16s" } }), { code: "cap_override" });
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.deepEqual(rerun.compute, { vcpu: 2 });
    assert.equal(rerun.inheritedFlowCaps?.[0].max_turns, 10);
    assert.deepEqual(readRun("acme", "desk", rerun.id)?.inheritedFlowCaps, rerun.inheritedFlowCaps);
  });
});

test("rerun admission uses rebuilt pending steps, including a recorded fallback", async () => {
  await withWorkspace(async () => {
    const root = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(root, "agents/strict"), { recursive: true });
    fs.mkdirSync(path.join(root, "flows"));
    fs.writeFileSync(path.join(root, "agents/strict/agent.md"), "---\nmax_turns: 5\nnetwork: none\n---\nWork.\n");
    const flow = path.join(root, "flows/f.md");
    fs.writeFileSync(flow, "1. [[strict]] first\n2. [[writer]] second\n");
    const source = createFlowRun("acme", "desk", loadFlow("acme", "desk", "f")!.steps, "f", "running");
    for (const step of source.steps) step.status = "completed";
    writeRun("acme", "desk", { ...source, status: "completed", finishedAt: new Date().toISOString() });
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 2 }, null, { caps: { max_turns: 10 } });
    assert.equal(rerun.steps[0].carriedFrom, source.id);
    assert.deepEqual(rerun.runCaps, { max_turns: 10 });
    fs.writeFileSync(flow, "1. [[writer]] replaced\n");
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { caps: { max_turns: 10 } }), { code: "cap_override" });
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { allowedHosts: ["outside.example.test"] }), { code: "cap_override" });
  });
});

test("a rerun recovers a legacy launch budget from its gate and leaves the approval behind", async () => {
  await withWorkspace(async () => {
    const source = createFlowRun("acme", "desk", [STEP], "f", "running");
    const at = new Date().toISOString();
    source.steps[0].status = "completed";
    source.steps[0].budgetGate = { id: "bg-first", at, steps: 1, spentUsd: 2, ceilingUsd: 2, answeredAt: at, raisedTo: 5 };
    writeRun("acme", "desk", { ...source, status: "completed", finishedAt: at, launchBudgetUsd: undefined, budgetFrom: "flow", budgetUsd: 5 });
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { budget: 3 }), { code: "cap_override" });
    const run = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(run.launchBudgetUsd, 2);
    assert.equal(run.budgetUsd, 2);
  });
});


test("launch compute overrides require a worker with a run compute pool", async () =>
  withWorkspace(async () => {
    for (const isolation of ["container", undefined]) {
      const previous = process.env.FOLDRUN_RUN_ISOLATION;
      if (isolation === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
      else process.env.FOLDRUN_RUN_ISOLATION = isolation;
      try {
        await assert.rejects(enqueueFlowRun("acme", "desk", [STEP], "f", null, [], null, { caps: { compute: { vcpu: 1 } } }),
          { code: "cap_override", message: /executor that enforces a run compute pool/ });
        assert.equal((await queueStats()).pending, 0);
      } finally {
        if (previous === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
        else process.env.FOLDRUN_RUN_ISOLATION = previous;
      }
    }
  }));

test("eval reruns merge current subflow caps and keep the case task, even when the child is gone", async () =>
  withWorkspace(async () => {
    const dir = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    fs.mkdirSync(dir);
    const child = path.join(dir, "child.md");
    const writeChild = (timeout: number) => fs.writeFileSync(child, `---\ntimeout: ${timeout}s\n---\n1. [[writer]] Current child.\n`);
    fs.writeFileSync(path.join(dir, "f.md"), "---\nmax_turns: 6\n---\n1. [[flow:child]]\n");
    writeChild(20);
    const template = loadFlow("acme", "desk", "f")!.steps[0];
    const steps = [{ ...template, instruction: "Recorded eval task" }];
    const source = createFlowRun("acme", "desk", steps, "eval:quality", "running", [], null, { policyFlow: "f" });
    writeRun("acme", "desk", { ...source, status: "completed", finishedAt: new Date().toISOString() });
    writeChild(5);
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { caps: { timeout: "10s" } }),
      { code: "cap_override", message: /timeout.*5/ });
    const rerun = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(rerun.steps[0].instruction, "Recorded eval task");
    assert.deepEqual(rerun.steps[0].nestedCaps?.map(cap => cap.timeout), ["20s", "5s"]);

    fs.unlinkSync(child);
    fs.writeFileSync(path.join(dir, "f.md"), "---\nmax_turns: 4\nhooks: [gate]\n---\n1. [[flow:child]]\n");
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 1 }, null, { caps: { max_turns: 5 } }),
      { code: "cap_override", message: /max_turns.*4/ });
    const recovered = await rerunFrom("acme", "desk", source.id, { step: 1 }, null, {
      beforeCreate: async ({ target, flowHooks, task }) => {
        assert.deepEqual(target, { kind: "flow", name: "f" });
        assert.deepEqual(flowHooks, ["gate"]);
        assert.equal(task, "Recorded eval task");
      },
    });
    assert.equal(recovered.steps[0].instruction, "Recorded eval task");
    assert.deepEqual(recovered.steps[0].nestedCaps, source.steps[0].nestedCaps);
  }));

test("partial starts and reruns validate a step that a reviewer can rewind into", async () =>
  withWorkspace(async () => {
    const root = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(root, "agents/strict"), { recursive: true });
    fs.mkdirSync(path.join(root, "flows"));
    fs.writeFileSync(path.join(root, "agents/strict/agent.md"), "---\nmax_turns: 5\n---\nWrite.\n");
    fs.writeFileSync(path.join(root, "flows/review.md"), "1. [[strict]] Draft.\n2. [[writer]] Review.\n   loop: 1\n   until: APPROVED\n");
    const flow = loadFlow("acme", "desk", "review")!;
    const source = createFlowRun("acme", "desk", flow.steps, "review", "running");
    source.steps[0].status = "completed";
    source.steps[1].status = "completed";
    writeRun("acme", "desk", { ...source, status: "completed", finishedAt: new Date().toISOString() });
    const caps = { max_turns: 8 };
    await assert.rejects(startFlowFromStep("acme", "desk", "review", 2, null, { caps, flow }), { code: "cap_override", message: /max_turns.*5/ });
    await assert.rejects(rerunFrom("acme", "desk", source.id, { step: 2 }, null, { caps }), { code: "cap_override", message: /max_turns.*5/ });
  }));

test("late release and renewal cannot touch a recovered successor", () =>
  withWorkspace(async () => {
    await enqueueFlowRun("acme", "desk", [STEP], "handover");
    const old = (await claimNext())!;
    await recoverQueue();
    const next = (await claimNext())!;
    await old.release();
    assert.equal(await old.touch(), false);
    assert.equal(await next.touch(), true);
    assert.equal(fs.readdirSync(claimedDir()).length, 1);
    await next.release();
  }));
