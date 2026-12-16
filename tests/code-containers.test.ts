// code_execution's containers (plan: foldrun-infra docs/code-execution-compat-plan.md S1): one code pod serving many
// calls, one at a time; the idle seconds charged (owner, 16 Dec 2026); a pod that cannot be trusted ends its
// container; the sweep ends idle and lost containers. In one process (no database), as code-run.test.ts.
//
//   node --test tests/code-containers.test.ts

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-code-containers-"));
delete process.env.FOLDRUN_DATABASE_URL;
// Room for the many containers these tests make; the cap has its own test.
process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1000";

const cj = await import("../src/code-jobs.ts");
const boxes = await import("../src/code-containers.ts");
const svc = await import("../src/code-service.mjs");

const line = (o: object) => JSON.stringify(o);
const RATES = { usdPerCoreSec: 0.06 / 3600, usdPerGibSec: 0.02 / 3600, version: 7 };
const SMALL = { name: "small" as const, vcpu: 1, memGiB: 1, diskGiB: 2 };
const at = (lines: string[], secs: number | null) => ({ lines, startAt: secs === null ? null : 1000, endAt: secs === null ? null : 1000 + secs * 1000 });
const okLines = (secs = 1.5) => at([line({ t: "start" }), line({ t: "exit", code: 0, signal: null, timed_out: false, secs, out_bytes: 0, err_bytes: 0 })], secs);
const settle = () => new Promise((r) => setTimeout(r, 60));
/** Until every job is over (a real bash call takes longer than a fixed wait on a busy machine), five seconds at most. */
async function over(): Promise<void> {
  for (let i = 0; i < 100 && (await cj.liveCodeJobIds()).size; i++) await new Promise((r) => setTimeout(r, 50));
}

beforeEach(() => {
  cj.resetCodeJobsForTests();
  boxes.resetCodeContainersForTests();
});

function fakeDeps(over: Partial<import("../src/code-jobs.ts").CodeJobDeps> = {}) {
  const made: { token: string; container?: string; deadlineSec: number }[] = [];
  const deleted: string[] = [];
  const calls: { token: string; ip: string; body: unknown }[] = [];
  const settled: [string, number][] = [];
  const deps: import("../src/code-jobs.ts").CodeJobDeps = {
    room: async () => ({ ok: true }),
    ensurePod: async (o) => {
      made.push({ token: o.token, container: o.container, deadlineSec: o.deadlineSec });
      return { pod: `pod-${made.length}`, ip: "10.0.0.9" };
    },
    deletePod: async (p) => void deleted.push(p),
    call: async (o) => {
      calls.push({ token: o.token, ip: o.ip, body: o.body });
      o.onStart?.();
      return okLines();
    },
    settle: async (id, usd) => void settled.push([id, usd]),
    touch: async () => {},
    ...over,
  };
  return { deps, made, deleted, calls, settled };
}

async function inBox(id: string, containerId: string, input: import("../src/code-jobs.ts").CodeCall = { command: "echo ok" }, keyId = `k-${id}`) {
  return cj.queueCodeJob({ id, tenant: "acme", keyId, customer: null, invocation: null, input, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: `hold-${id}`, containerId });
}
const made = <T,>(r: T): Exclude<T, { refused: unknown }> => {
  if (r && typeof r === "object" && "refused" in r) throw new Error(JSON.stringify(r));
  return r as Exclude<T, { refused: unknown }>;
};
const box = async () => made(await boxes.createCodeContainer({ tenant: "acme", keyId: "k1", customer: null, size: SMALL }));

test("ids fit the request's container pattern; a container is the team's own; it expires in 30 days", async () => {
  const c = await box();
  assert.match(c.id, /^container_[A-Za-z0-9]{8,64}$/);
  assert.ok(Math.abs(c.expiresAt - (Date.now() + 30 * 86_400_000)) < 5_000);
  assert.deepEqual(await boxes.getCodeContainer("acme", c.id), { id: c.id, state: "live", expiresAt: c.expiresAt, size: SMALL });
  assert.equal(await boxes.getCodeContainer("other-team", c.id), null, "another team's container is not found");
  assert.equal(await boxes.getCodeContainer("acme", "container_nope0000"), null);
});

test("two calls in one container: one pod, made once with the container's label and life; the same token; never deleted", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  await inBox("cj_2", c.id, { op: "view", path: "a.txt" });
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal(f.made.length, 1, "the pod is made once");
  assert.equal(f.made[0]!.container, c.id);
  assert.equal(f.made[0]!.deadlineSec, boxes.CONTAINER_POD_LIFE_S);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0]!.token, f.calls[1]!.token, "the second call opens the container's sealed token");
  assert.equal(f.calls[0]!.token, f.made[0]!.token);
  assert.deepEqual((f.calls[1]!.body as { id: string; op: string }).op, "view", "a file op goes to the pod as it is");
  assert.deepEqual(f.deleted, [], "a container's pod outlives its calls");
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.podName, "pod-1");
  assert.equal(row?.busyJob, null);
  assert.ok(row?.lastEndAt, "its idle clock started");
  assert.equal((await cj.getCodeJob("cj_2"))?.state, "done");
});

test("each call is charged the idle after it, to the next call or the container's end, at most five minutes — the last one too", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const first = await cj.getCodeJob("cj_1");
  assert.equal(first?.chargeUsd, cj.codeCost(2, SMALL, RATES), "its command's 2 started seconds so far");
  assert.equal(f.settled.length, 0, "not settled while the container still holds the pod for it");
  assert.equal(await boxes.isTailPending("cj_1"), true);
  // 90 s idle, then the next call takes the container: the first call is charged them.
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 90_000 });
  await inBox("cj_2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const one = await cj.getCodeJob("cj_1");
  assert.ok(one?.result?.idle_seconds === 90 || one?.result?.idle_seconds === 91, String(one?.result?.idle_seconds));
  assert.equal(one?.chargeUsd, cj.codeCost(2 + one!.result!.idle_seconds!, SMALL, RATES));
  assert.equal(await boxes.isTailPending("cj_1"), false);
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 1);
  assert.deepEqual(f.settled, [["hold-cj_1", one!.chargeUsd]], "settled at its whole charge");
  // The second (last) call: the container sits idle past five minutes and the sweep ends it — charged 300 s, no more.
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 3_600_000 });
  await boxes.sweepCodeContainers(f.deps.deletePod, () => true);
  const two = await cj.getCodeJob("cj_2");
  assert.equal(two?.result?.idle_seconds, boxes.CONTAINER_IDLE_S, "never more than the idle limit");
  assert.equal(two?.chargeUsd, cj.codeCost(2 + 300, SMALL, RATES));
  await cj.settleContainerJobs(f.deps.settle);
  assert.deepEqual(f.settled.at(-1), ["hold-cj_2", two!.chargeUsd]);
  // The hold covers it: the timeout and the idle limit.
  assert.equal(cj.codeHoldUsd({ size: "small", timeout_s: 60 }, SMALL, RATES, boxes.CONTAINER_IDLE_S), cj.codeCost(60 + 300, SMALL, RATES));
  const capped = cj.withIdle({ ...first!.result!, seconds: 60 }, 10_000, { size: SMALL, rates: RATES, options: { size: "small", timeout_s: 60 } });
  assert.equal(capped.cost_usd, cj.codeCost(360, SMALL, RATES), "never past what the hold covers");
});

test("a call that takes the container but is never sent leaves the last call's idle counting (the pod is still held)", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_a", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // The next call takes the container (claimed), then is cancelled before it is sent.
  const g = fakeDeps();
  await inBox("cj_b", c.id);
  const claimed = await cj.claimForTests(g.deps, "acme");
  assert.equal(claimed?.id, "cj_b");
  assert.equal((await boxes.readContainer(c.id))?.busyJob, "cj_b", "it holds the container");
  assert.equal(await boxes.isTailPending("cj_a"), true, "taking it does not end the last call's idle");
  await cj.cancelCodeJob("cj_b");
  await cj.runCodeJob(claimed!, g.deps);
  assert.equal(g.calls.length, 0);
  assert.equal((await boxes.readContainer(c.id))?.busyJob, null);
  assert.equal(await boxes.isTailPending("cj_a"), true, "still counted: no call took over the pod");
  assert.equal((await cj.getCodeJob("cj_a"))?.result?.idle_seconds, undefined);
});

test("a worker lost after writing a call's outcome: the sweep charges that call the idle since it finished", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_lost", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // As if its worker died before freeing the container: busy with a done call, finished 60 s ago, no tail.
  boxes.patchContainerForTests(c.id, { busyJob: "cj_lost", tailJob: null, lastEndAt: null });
  cj.patchJobForTests("cj_lost", { finishedAt: Date.now() - 60_000 });
  await boxes.sweepCodeContainers(f.deps.deletePod, () => false);
  const after = await cj.getCodeJob("cj_lost");
  assert.ok(after?.result?.idle_seconds === 60 || after?.result?.idle_seconds === 61, String(after?.result?.idle_seconds));
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 1);
});

test("a finished call is never settled while its container still names it as running (before its idle is registered)", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_r", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // As between the outcome's write and the release: the container names it as busy, no tail yet.
  boxes.patchContainerForTests(c.id, { busyJob: "cj_r", tailJob: null });
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 0);
  assert.deepEqual(f.settled, []);
});

test("a container ended early (a broken pod, a team deleted) charges its last call's idle only to that end", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_e", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 40_000 });
  await boxes.endTenantContainers("acme");
  assert.equal(await boxes.closeEndedTails(), 1);
  const j = await cj.getCodeJob("cj_e");
  assert.ok(j?.result?.idle_seconds === 40 || j?.result?.idle_seconds === 41, String(j?.result?.idle_seconds));
  assert.equal(await boxes.closeEndedTails(), 0, "once");
});

test("one call at a time: a call while another runs in the container waits in the queue, then runs", async () => {
  const c = await box();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const f = fakeDeps({
    call: async (o) => {
      o.onStart?.();
      if ((o.body as { id: string }).id === "cj_1") await gate;
      return okLines();
    },
  });
  await inBox("cj_1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await boxes.readContainer(c.id))?.busyJob, "cj_1");
  await inBox("cj_2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await cj.getCodeJob("cj_2"))?.state, "queued", "it waits while the container is busy");
  release();
  await settle();
  await new Promise((r) => setTimeout(r, 1100)); // its not_before passes
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await cj.getCodeJob("cj_2"))?.state, "done");
});

test("an ended or expired container, or another team's: the call fails free, nothing made", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { expiresAt: Date.now() - 1 });
  const f = fakeDeps();
  await inBox("cj_x", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const j = await cj.getCodeJob("cj_x");
  assert.equal(j?.state, "failed");
  assert.equal(j?.chargeUsd, 0);
  assert.match(j?.error ?? "", /^invalid_tool_input: the container has ended or expired/);
  assert.equal(f.made.length, 0);
  const other = made(await boxes.createCodeContainer({ tenant: "other", keyId: null, customer: null, size: SMALL }));
  await inBox("cj_y", other.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.match((await cj.getCodeJob("cj_y"))?.error ?? "", /no such container/);
});

test("a pod that cut its stream, refused or lost the call is not trusted again: the container ends and its pod goes", async () => {
  for (const [i, lines] of [
    [1, at([line({ t: "start" })], 2)],
    [2, at([line({ t: "refused" })], null)],
    [3, at([], null)],
  ] as const) {
    const c = await box();
    const f = fakeDeps({ call: async (o) => (o.onStart?.(), lines) });
    await inBox(`cj_b${i}`, c.id);
    await cj.drainCodeJobs(f.deps);
    await settle();
    const row = await boxes.readContainer(c.id);
    assert.equal(row?.state, "ended", `case ${i}`);
    assert.deepEqual(f.deleted, ["pod-1"], `case ${i}: its pod deleted`);
  }
});

test("a whole answer leaves the pod good, a timeout or a failing exit code included", async () => {
  const c = await box();
  const f = fakeDeps({ call: async (o) => (o.onStart?.(), at([line({ t: "start" }), line({ t: "exit", code: 124, signal: null, timed_out: true, secs: 60, out_bytes: 0, err_bytes: 0 })], 60)) });
  await inBox("cj_t", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await boxes.readContainer(c.id))?.state, "live");
  assert.deepEqual(f.deleted, []);
});

test("no pod could be made: the container is free again, untouched, and its next call tries again", async () => {
  const c = await box();
  const f = fakeDeps({ ensurePod: async () => ({ error: "no", reason: "never_ready" }) });
  await inBox("cj_n", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.state, "live");
  assert.equal(row?.busyJob, null);
  assert.equal(row?.podName, null);
  assert.equal((await cj.getCodeJob("cj_n"))?.chargeUsd, 0);
});

test("the sweep: an idle container's pod goes after five minutes; a busy one whose job is over ends; a live one stays", async () => {
  const idle = await box();
  const busy = await box();
  const fresh = await box();
  boxes.patchContainerForTests(idle.id, { podName: "pod-idle", lastEndAt: Date.now() - 301_000 });
  boxes.patchContainerForTests(busy.id, { podName: "pod-busy", busyJob: "cj_gone" });
  boxes.patchContainerForTests(fresh.id, { podName: "pod-fresh", lastEndAt: Date.now() - 10_000 });
  const deleted: string[] = [];
  const n = await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => false);
  assert.equal(n, 2);
  assert.deepEqual(deleted.sort(), ["pod-busy", "pod-idle"]);
  assert.equal((await boxes.readContainer(fresh.id))?.state, "live");
  const live = await boxes.liveCodeContainerIds();
  assert.ok(live.has(fresh.id) && !live.has(idle.id), "the pod sweep keeps only live containers' pods");
  // A busy container whose job is still live is left alone.
  boxes.patchContainerForTests(fresh.id, { busyJob: "cj_live", lastEndAt: Date.now() - 900_000 });
  assert.equal(await boxes.sweepCodeContainers(async () => {}, (j) => j === "cj_live"), 0);
});

test("a pod near its life takes no new call, and once free the sweep ends its container", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { podName: "pod-old", podIp: "10.0.0.9", podAt: Date.now() - (boxes.CONTAINER_POD_LIFE_S - boxes.CONTAINER_POD_RETIRE_S + 1) * 1000, lastEndAt: Date.now() });
  const f = fakeDeps();
  await inBox("cj_o", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.match((await cj.getCodeJob("cj_o"))?.error ?? "", /longest life/);
  assert.equal(f.calls.length, 0);
  const deleted: string[] = [];
  assert.equal(await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => true), 1);
  assert.deepEqual(deleted, ["pod-old"]);
});

test("the pod's write to its container does not land (the container changed): the pod is not kept, it is deleted", async () => {
  const c = await box();
  const f = fakeDeps();
  const real = boxes;
  await inBox("cj_w", c.id);
  // A concurrent end between the take and the write: the write finds the container no longer this job's.
  const ensure = f.deps.ensurePod;
  f.deps.ensurePod = async (o) => {
    const got = await ensure(o);
    real.patchContainerForTests(c.id, { busyJob: "cj_other" });
    return got;
  };
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.deepEqual(f.deleted, ["pod-1"], "a pod no row names is deleted");
  assert.equal((await boxes.readContainer(c.id))?.podName, null);
  assert.equal((await cj.getCodeJob("cj_w"))?.chargeUsd, 0);
});

test("the result is kept before the container is free: a terminal write never landing leaves it busy for the sweep", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_l", c.id);
  cj.failNextFinishForTests(3);
  await cj.drainCodeJobs(f.deps);
  await new Promise((r) => setTimeout(r, 200));
  // The terminal write is being retried: the container is not free yet.
  assert.equal((await boxes.readContainer(c.id))?.busyJob, "cj_l");
  cj.failNextFinishForTests(0);
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal((await boxes.readContainer(c.id))?.busyJob, null, "free once its result landed");
});

test("the container's stored size is what is admitted, held, made and charged, whatever the class says now", async () => {
  const { startCodeCall } = await import("../src/code-run.ts");
  const f0 = await import("../src/flags.ts");
  f0.writeFlagFile([...f0.readFlagFile().filter((r) => r.flag !== "code-run"), { flag: "code-run", tenant: "acme", enabled: true, rollout: null, updatedBy: "root@foldrun.test", updatedAt: new Date().toISOString() }]);
  f0.resetFlagCache();
  // Stored when the container was made; the console's "small" is 1 vCPU / 1 GiB.
  const odd = { name: "small" as const, vcpu: 3, memGiB: 5, diskGiB: 2 };
  const c = made(await boxes.createCodeContainer({ tenant: "acme", keyId: "k1", customer: null, size: odd }));
  const got = await startCodeCall({ tenant: "acme", keyId: "k1", customer: null, invocation: null, input: { command: "x" }, containerId: c.id, containerSize: odd, options: { size: "small", timeout_s: 60 }, payer: null, hold: async () => ({ ok: true, holdId: null, release: async () => {} }) } as never);
  assert.ok("job" in got, JSON.stringify(got));
  assert.deepEqual(got.job.size, odd);
  assert.equal(got.job.containerId, c.id);
  const sizes: unknown[] = [];
  const f = fakeDeps({ ensurePod: async (o) => (sizes.push(o.job.size), { pod: "pod-odd", ip: "10.0.0.9" }) });
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.deepEqual(sizes, [odd], "the pod is made at the stored size");
  // Billing is off in this process (no rates): the price is checked from the job's own size.
  const r = cj.withIdle({ ...(await cj.getCodeJob(got.job.id))!.result!, seconds: 2 }, 0, { size: odd, rates: RATES, options: { size: "small", timeout_s: 60 } });
  assert.equal(r.cost_usd, cj.codeCost(2, odd, RATES));
});

test("a call after five minutes idle finds its container ended, even before the sweep came", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { podName: "pod-idle", podIp: "10.0.0.9", podAt: Date.now() - 600_000, lastEndAt: Date.now() - 301_000 });
  const f = fakeDeps();
  await inBox("cj_i", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.match((await cj.getCodeJob("cj_i"))?.error ?? "", /idle past five minutes/);
  assert.equal(f.calls.length, 0, "nothing sent to a pod whose idle is no longer charged");
  // The next tick's sweep ends it and deletes its pod by name.
  const deleted: string[] = [];
  await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => true);
  assert.deepEqual(deleted, ["pod-idle"]);
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
});

test("the pod sweep keeps a live container's own pod and one being made, never another pod under its label", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { podName: "pod-own" });
  let pods = await boxes.liveContainerPods();
  assert.equal(boxes.keepContainerPod(pods, c.id, "pod-own"), true);
  assert.equal(boxes.keepContainerPod(pods, c.id, "pod-stray"), false, "a pod whose make failed and was not deleted");
  boxes.patchContainerForTests(c.id, { podName: null, busyJob: "cj_making" });
  pods = await boxes.liveContainerPods();
  assert.equal(boxes.keepContainerPod(pods, c.id, "pod-new"), true, "a busy container may be making its pod");
  boxes.patchContainerForTests(c.id, { podName: "pod-own", busyJob: "cj_running" });
  pods = await boxes.liveContainerPods();
  assert.equal(boxes.keepContainerPod(pods, c.id, "pod-stray"), false, "busy with a pod named: a stray beside it still goes");
  assert.equal(boxes.keepContainerPod(pods, "container_gone0000", "pod-x"), false);
});

test("a worker that has not loaded the team's key yet frees the container untouched; the pod is not ended", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { podName: "pod-k", podIp: "10.0.0.9", podAt: Date.now(), lastEndAt: Date.now(), tokenSealed: "t1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAA" });
  const keys = await import("../src/repo-connections.ts");
  void keys;
  // A team-key seal ("t1.") with no team key loaded here: openFor answers 503.
  const f = fakeDeps();
  await inBox("cj_k", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.state, "live");
  assert.equal(row?.busyJob, null);
  assert.deepEqual(f.deleted, []);
  assert.match((await cj.getCodeJob("cj_k"))?.error ?? "", /^unavailable: .*try again/);
});

test("room: a container's pod is counted once, between calls too, at its size; not again when listed", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_r", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // Its call is over; its pod still holds the room (no listing read: counted).
  let r = await cj.codeReservations("acme", null);
  assert.deepEqual(r, { gib: 1, cpu: 1, disk: 2, count: 1 });
  r = await cj.codeReservations("acme", [{ metadata: { name: "pod-1", labels: { "foldrun.io/code-job": c.id } } }] as never);
  assert.equal(r.count, 0, "counted from the listing");
  // A call running in it is not counted twice.
  await inBox("cj_r2", c.id);
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  void cj.drainCodeJobs(fakeDeps({ call: async (o) => (o.onStart?.(), await gate, okLines()) }).deps);
  await settle();
  assert.equal((await cj.codeReservations("acme", [])).count, 1);
  // A named pod a listing does not show is still counted (the listing may be older than it).
  boxes.patchContainerForTests(c.id, { podAt: Date.now() - 61_000 });
  assert.equal((await cj.codeReservations("acme", [])).count, 1);
  // Its worker slot back for the tests after.
  open();
  await settle();
});

test("room: the container a claim admits is not counted against itself; a stray pod under its label is not its own", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { busyJob: "cj_first" });
  assert.equal((await cj.codeReservations("acme", [])).count, 1, "other claims see it");
  assert.equal((await cj.codeReservations("acme", [], undefined, c.id)).count, 0, "its own claim does not");
  const stray = [{ metadata: { name: "pod-stray", labels: { "foldrun.io/code-job": c.id } } }] as never;
  assert.equal((await cj.codeReservations("acme", stray)).count, 1, "making its pod: a stray under its label does not stand for it");
  boxes.patchContainerForTests(c.id, { podName: "pod-new" });
  assert.equal((await cj.codeReservations("acme", stray)).count, 1, "named: a stray does not stand for it either");
  assert.equal((await cj.codeReservations("acme", [{ metadata: { name: "pod-new", labels: { "foldrun.io/code-job": c.id } } }] as never)).count, 0);
  // codeRoom passes the job's container to it.
  assert.match(fs.readFileSync(new URL("../src/code-room.ts", import.meta.url), "utf8"), /codeReservations\(job\.tenant, pods, q, job\.containerId\)/);
});

test("lookup says ended as a claim would find it: idle past five minutes, or a free pod near its life; never while busy", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { podName: "p", lastEndAt: Date.now() - 301_000 });
  assert.equal((await boxes.getCodeContainer("acme", c.id))?.state, "ended");
  boxes.patchContainerForTests(c.id, { busyJob: "cj_long" });
  assert.equal((await boxes.getCodeContainer("acme", c.id))?.state, "live", "a long call is not idle");
  boxes.patchContainerForTests(c.id, { busyJob: null, lastEndAt: Date.now(), podAt: Date.now() - (boxes.CONTAINER_POD_LIFE_S - boxes.CONTAINER_POD_RETIRE_S + 1) * 1000 });
  assert.equal((await boxes.getCodeContainer("acme", c.id))?.state, "ended");
});

test("ended containers are dropped from the process's store after a day", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { state: "ended", endedAt: Date.now() - 86_400_001 });
  await boxes.sweepCodeContainers(async () => {}, () => true);
  assert.equal(await boxes.readContainer(c.id), null);
});

test("a pod made for a call cancelled before it was sent goes; the container stays, with no pod, free", async () => {
  const c = await box();
  const f = fakeDeps();
  const ensure = f.deps.ensurePod;
  f.deps.ensurePod = async (o) => {
    await cj.cancelCodeJob(o.job.id);
    return ensure(o);
  };
  await inBox("cj_c", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await cj.getCodeJob("cj_c"))?.state, "cancelled");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.deleted, ["pod-1"], "no pod held uncharged for a call that never ran");
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.state, "live");
  assert.equal(row?.podName, null);
  assert.equal(row?.busyJob, null);
  // A reused pod is never deleted that way.
  const f2 = fakeDeps();
  await inBox("cj_c2", c.id);
  await cj.drainCodeJobs(f2.deps);
  await settle();
  const ensure2 = f2.deps.ensurePod;
  f2.deps.ensurePod = async (o) => ensure2(o);
  await inBox("cj_c3", c.id);
  const origCall = f2.deps.call;
  f2.deps.call = async (o) => origCall(o);
  await cj.drainCodeJobs(f2.deps);
  await settle();
  assert.deepEqual(f2.deleted, []);
});

test("a pod write that landed unseen: the pod goes and the row is cleared of it, never left naming a deleted pod", async () => {
  const c = await box();
  const f = fakeDeps();
  const ensure = f.deps.ensurePod;
  f.deps.ensurePod = async (o) => {
    const got = await ensure(o);
    // As if this worker's write landed but its answer was lost: the row names the pod, the worker sees a failure.
    boxes.patchContainerForTests(c.id, { podName: "pod-1", podIp: "10.0.0.9" });
    return got;
  };
  await inBox("cj_u", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.deepEqual(f.deleted, ["pod-1"]);
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.state, "live");
  assert.equal(row?.podName, null, "the next call makes a new pod");
  assert.equal(row?.busyJob, null);
});

test("a team deleted: its containers end", async () => {
  const c = await box();
  await boxes.endTenantContainers("acme");
  assert.equal((await boxes.getCodeContainer("acme", c.id))?.state, "ended");
});

test("the token is sealed for the team and the container: it opens there and nowhere else", async () => {
  const c = await box();
  const { token, sealed } = boxes.newContainerToken("acme", c.id);
  assert.deepEqual(boxes.openContainerToken({ tenant: "acme", id: c.id, tokenSealed: sealed }), { token });
  assert.equal(boxes.openContainerToken({ tenant: "acme", id: "container_other000", tokenSealed: sealed }), null);
  assert.equal(boxes.openContainerToken({ tenant: "evil", id: c.id, tokenSealed: sealed }), null);
  assert.ok(!sealed.includes(token));
});

test("end to end on the real pod program: a file created by one call is run by bash in the next, in the same container", async () => {
  svc.resetCodeServiceForTests();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "code-box-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "code-box-tmp-"));
  let server: http.Server | null = null;
  let port = 0;
  const f = fakeDeps({
    ensurePod: async (o) => {
      server = (await svc.startCodeService(0, { host: "127.0.0.1", tokenId: crypto.createHash("sha256").update(o.token).digest("hex"), work, tmp })) as http.Server;
      port = (server.address() as { port: number }).port;
      return { pod: "pod-real", ip: "127.0.0.1" };
    },
    call: (o) => cj.postCodeCall({ host: "127.0.0.1", port }, o.token, o.body, o.signal, o.onStart),
  });
  try {
    const c = await box();
    await inBox("cj_e1", c.id, { op: "create", path: "hello.py", file_text: "print(6 * 7)\n" });
    await cj.drainCodeJobs(f.deps);
    await over();
    assert.deepEqual((await cj.getCodeJob("cj_e1"))?.result?.file, { is_file_update: false });
    await inBox("cj_e2", c.id, { command: "cat hello.py && echo ran" });
    await cj.drainCodeJobs(f.deps);
    await over();
    const two = await cj.getCodeJob("cj_e2");
    assert.equal(two?.result?.stdout, "print(6 * 7)\nran\n", JSON.stringify(two));
    await inBox("cj_e3", c.id, { op: "str_replace", path: "hello.py", old_str: "6 * 7", new_str: "6 * 9" });
    await cj.drainCodeJobs(f.deps);
    await over();
    assert.deepEqual((await cj.getCodeJob("cj_e3"))?.result?.file, { old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ["-print(6 * 7)", "+print(6 * 9)"] });
    assert.equal(fs.readFileSync(path.join(work, "hello.py"), "utf8"), "print(6 * 9)\n");
  } finally {
    (server as http.Server | null)?.close();
  }
});

test("background processes live between a container's calls; one holding the output pipes does not hold the call", async () => {
  svc.resetCodeServiceForTests();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "code-bg-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "code-bg-tmp-"));
  const token = "t".repeat(32);
  const server = (await svc.startCodeService(0, { host: "127.0.0.1", tokenId: crypto.createHash("sha256").update(token).digest("hex"), work, tmp, keepProcs: true })) as http.Server;
  const port = (server.address() as { port: number }).port;
  const call = (id: string, command: string) => cj.postCodeCall({ host: "127.0.0.1", port }, token, cj.codeCallBody(id, { command }, 30), new AbortController().signal);
  try {
    const t0 = Date.now();
    const a = cj.readCodeStream(await call("bg1", "(sleep 1; echo done > bg.txt) >/dev/null 2>&1 & echo started"), { size: SMALL, rates: RATES, options: { size: "small", timeout_s: 30 } });
    assert.ok("result" in a && a.result.stdout === "started\n");
    const b = cj.readCodeStream(await call("bg2", "sleep 20 & echo $! > held.pid; echo held"), { size: SMALL, rates: RATES, options: { size: "small", timeout_s: 30 } });
    assert.ok("result" in b && b.result.stdout === "held\n" && !b.result.timed_out);
    assert.ok(Date.now() - t0 < 5_000, "a background process holding the pipes did not hold the call");
    await new Promise((r) => setTimeout(r, 1500));
    const c = cj.readCodeStream(await call("bg3", "cat bg.txt"), { size: SMALL, rates: RATES, options: { size: "small", timeout_s: 30 } });
    assert.ok("result" in c && c.result.stdout === "done\n", JSON.stringify(c));
  } finally {
    // Only the process this test started.
    const pid = Number(fs.existsSync(path.join(work, "held.pid")) ? fs.readFileSync(path.join(work, "held.pid"), "utf8") : 0);
    if (pid > 0) try { process.kill(pid, "SIGKILL"); } catch {}
    server.close();
  }
});

test("a container's pod: background processes kept, bash stays PID 1 to reap them; a one-call pod execs node as before", async () => {
  const pods = await import("../src/code-pods.ts");
  const spec = { token: "t".repeat(32), seg: "acme", job: "container_abcdef12", size: SMALL, configMap: "cm", deadlineSec: 100, timeoutMaxS: 900 };
  type M = { spec: { containers: { command: string[]; env: { name: string; value: string }[] }[] } };
  const box = (pods.codePodManifest({ ...spec, keepProcs: true }) as M).spec.containers[0]!;
  const one = (pods.codePodManifest(spec) as M).spec.containers[0]!;
  assert.match(box.command[2]!, /; node \S+\/service\.mjs; exit \$\?$/);
  assert.ok(!box.command[2]!.includes("exec node"));
  assert.ok(box.env.some((e) => e.name === "FOLDRUN_CODE_KEEP_PROCS" && e.value === "1"));
  assert.match(one.command[2]!, /exec node \S+\/service\.mjs$/);
  assert.ok(!one.env.some((e) => e.name === "FOLDRUN_CODE_KEEP_PROCS"));
});

test("code_run at once (owner, 16 Dec 2026): containers and one-call code_run share the team's cap; a new one past it is 429; a call into one it has is never refused", async () => {
  const was = process.env.FOLDRUN_CODE_RUN_AT_ONCE;
  process.env.FOLDRUN_CODE_RUN_AT_ONCE = "2";
  try {
    const a = await box();
    await box();
    const third = await boxes.createCodeContainer({ tenant: "acme", keyId: "k1", customer: null, size: SMALL });
    assert.ok("refused" in third && third.refused.status === 429 && third.refused.limit === 2, JSON.stringify(third));
    assert.match((third as { refused: { message: string } }).refused.message, /2 code sandboxes at once/);
    assert.ok(!("refused" in (await boxes.createCodeContainer({ tenant: "other", keyId: null, customer: null, size: SMALL }))), "another team's cap is its own");
    // A one-call code_run counts the containers too.
    await assert.rejects(cj.queueCodeJob({ id: "cj_one", tenant: "acme", keyId: "k9", customer: null, invocation: null, input: { command: "x" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: "h" }), /already running/);
    // Calls into containers it has: never refused by the cap, several queued at once on one key.
    await inBox("cj_in1", a.id, { command: "x" }, "k1");
    await inBox("cj_in2", a.id, { command: "x" }, "k1");
    // A container ended frees its place.
    await boxes.endTenantContainers("acme");
    assert.ok(!("refused" in (await boxes.createCodeContainer({ tenant: "acme", keyId: "k1", customer: null, size: SMALL }))));
  } finally {
    process.env.FOLDRUN_CODE_RUN_AT_ONCE = was;
  }
});

test("a container made and never called ends after five idle minutes too (it holds a place)", async () => {
  const c = await box();
  boxes.patchContainerForTests(c.id, { createdAt: Date.now() - 301_000 });
  assert.equal((await boxes.getCodeContainer("acme", c.id))?.state, "ended");
  await boxes.sweepCodeContainers(async () => {}, () => true);
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
});

test("the cap holds with calls at once, without a database: two creations, or two code_runs, never both take the last place", async () => {
  const was = process.env.FOLDRUN_CODE_RUN_AT_ONCE;
  process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1";
  try {
    const both = await Promise.all([1, 2].map(() => boxes.createCodeContainer({ tenant: "acme", keyId: null, customer: null, size: SMALL })));
    assert.equal(both.filter((r) => "refused" in r).length, 1);
    cj.resetCodeJobsForTests();
    boxes.resetCodeContainersForTests();
    const q = (id: string, k: string) => cj.queueCodeJob({ id, tenant: "acme", keyId: k, customer: null, invocation: null, input: { command: "x" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: "h" });
    const two = await Promise.allSettled([q("cj_p1", "k1"), q("cj_p2", "k2")]);
    assert.equal(two.filter((r) => r.status === "rejected").length, 1);
  } finally {
    process.env.FOLDRUN_CODE_RUN_AT_ONCE = was;
  }
});

test("a container past its idle (or a free pod past its life) holds no place, even before the sweep comes", async () => {
  const was = process.env.FOLDRUN_CODE_RUN_AT_ONCE;
  process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1";
  try {
    const c = await box();
    boxes.patchContainerForTests(c.id, { createdAt: Date.now() - 301_000 });
    assert.ok(!("refused" in (await boxes.createCodeContainer({ tenant: "acme", keyId: null, customer: null, size: SMALL }))));
  } finally {
    process.env.FOLDRUN_CODE_RUN_AT_ONCE = was;
  }
});

// Codex on S1 (16 Dec 2026): the last call's idle stays named on the container until the next call has gone out, is
// measured to that send, and a send taken back never moves or extends it.
async function tailThenNext(t: string, n: string) {
  const c = await box();
  const f = fakeDeps();
  await inBox(t, c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await boxes.readContainer(c.id))?.tailJob, t);
  await inBox(n, c.id);
  return { c, f };
}

test("the last call's idle is charged to the next call's send once that call is over, then settled; never while it runs", async () => {
  const { c, f } = await tailThenNext("cj_t1", "cj_n1");
  const end = Date.now() - 100_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n1", lastEndAt: end });
  // Taken, not sent yet: the idle stays named, its call not settled.
  assert.equal(await boxes.closeSentTails(), 0);
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 0);
  // Sent and running: a stalled worker could still take it back, so the idle stays named.
  cj.patchJobForTests("cj_n1", { state: "sent", sentAt: end + 60_000 });
  assert.equal(await boxes.closeSentTails(), 0);
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 0);
  // Over (between its outcome and its release, or its worker lost): 60 s of idle, to the send.
  cj.patchJobForTests("cj_n1", { state: "done" });
  assert.equal(await boxes.closeSentTails(), 1);
  assert.equal((await cj.getCodeJob("cj_t1"))?.result?.idle_seconds, 60);
  assert.equal((await boxes.readContainer(c.id))?.tailJob, null);
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 1);
});

test("a call taken back before it went out leaves the last call's idle where it began: no extra life, capped once at 300 s", async () => {
  const { c, f } = await tailThenNext("cj_t2", "cj_n2");
  const end = Date.now() - 240_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n2", lastEndAt: end });
  // Marked sent, then taken back (as the worker does when a cancel comes after markSent).
  cj.patchJobForTests("cj_n2", { sentAt: null });
  await boxes.containerCallReleased(c.id, "cj_n2");
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.tailJob, "cj_t2");
  assert.equal(row?.lastEndAt, end, "the idle clock is not reset");
  // 301 s after that call ended the container is idle and ends: 300 s charged, once.
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 301_000 });
  await boxes.sweepCodeContainers(f.deps.deletePod, () => true);
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  assert.equal((await cj.getCodeJob("cj_t2"))?.result?.idle_seconds, 300);
  assert.equal(await cj.settleContainerJobs(f.deps.settle), 1);
});

test("a container ending while its sent call runs charges the last call's idle only to that send", async () => {
  const { c } = await tailThenNext("cj_t3", "cj_n3");
  const end = Date.now() - 200_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n3", lastEndAt: end });
  cj.patchJobForTests("cj_n3", { sentAt: end + 30_000 });
  await boxes.endContainer(c.id);
  await boxes.closeEndedTails();
  assert.equal((await cj.getCodeJob("cj_t3"))?.result?.idle_seconds, 30);
});

test("a pod that died between calls ends its container when it stopped: idle charged only while it lived", async () => {
  const f = fakeDeps();
  const mk = async (t: string, pod: string, stoppedAgoMs: number | null, phase = "Failed") => {
    const c = await box();
    await inBox(t, c.id);
    await cj.drainCodeJobs(f.deps);
    await settle();
    boxes.patchContainerForTests(c.id, { podName: pod, podAt: Date.now() - 120_000, lastEndAt: Date.now() - 100_000 });
    return { c, entry: stoppedAgoMs === undefined ? null : ([pod, { phase, stoppedAt: stoppedAgoMs === null ? null : Date.now() - stoppedAgoMs }] as const) };
  };
  const oom = await mk("cj_oom", "pod-oom", 70_000);
  const missing = await mk("cj_miss", "pod-miss", null);
  const alive = await mk("cj_alive", "pod-alive", null, "Running");
  const pods = new Map<string, { phase: string; stoppedAt: number | null }>([[oom.entry![0], oom.entry![1]], [alive.entry![0], alive.entry![1]]]);
  const deleted: string[] = [];
  assert.equal(await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => true, Date.now(), async () => pods), 2);
  const idle = async (id: string) => (await cj.getCodeJob(id))?.result?.idle_seconds;
  assert.ok([29, 30].includes(Number(await idle("cj_oom"))), String(await idle("cj_oom")));
  assert.equal(await idle("cj_miss"), 0, "no listing, no proof it lived: no idle");
  assert.equal((await boxes.readContainer(alive.c.id))?.state, "live");
  assert.equal((await boxes.readContainer(missing.c.id))?.state, "ended");
  assert.deepEqual(deleted.sort(), ["pod-miss", "pod-oom"], "a pod no longer listed is deleted by name too (harmless)");
});

test("the cluster's pod listing: kubectl is given escaped separators (no raw tab or newline in its JSONPath) and read back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kc-"));
  const argsFile = path.join(dir, "args");
  const bin = path.join(dir, "kubectl");
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf 'pod-a\\tFailed\\t2026-12-16T01:02:03Z\\npod-b\\tRunning\\t\\n'\n`, { mode: 0o755 });
  const was = { iso: process.env.FOLDRUN_RUN_ISOLATION, kc: process.env.FOLDRUN_KUBECTL };
  process.env.FOLDRUN_RUN_ISOLATION = "k8s";
  process.env.FOLDRUN_KUBECTL = bin;
  try {
    const states = await (await import("../src/code-pods.ts")).codePodStates();
    const jp = fs.readFileSync(argsFile, "utf8").split("\n").find((a) => a.startsWith("jsonpath="))!;
    assert.ok(jp.includes('{"\\t"}') && jp.includes('{"\\n"}') && !jp.includes("\t"), jp);
    assert.deepEqual(states?.get("pod-a"), { phase: "Failed", stoppedAt: Date.parse("2026-12-16T01:02:03Z") });
    assert.deepEqual(states?.get("pod-b"), { phase: "Running", stoppedAt: null });
  } finally {
    if (was.iso === undefined) delete process.env.FOLDRUN_RUN_ISOLATION; else process.env.FOLDRUN_RUN_ISOLATION = was.iso;
    if (was.kc === undefined) delete process.env.FOLDRUN_KUBECTL; else process.env.FOLDRUN_KUBECTL = was.kc;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the sweep reconciles dead pods first, so a pod that died before its idle deadline is never charged the full idle", async () => {
  const f = fakeDeps();
  const c = await box();
  await inBox("cj_sw", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // Idle past five minutes now, but its pod died 280 s ago (20 s after the call ended).
  boxes.patchContainerForTests(c.id, { podName: "pod-sw", podAt: Date.now() - 400_000, lastEndAt: Date.now() - 301_000 });
  assert.equal(await boxes.sweepCodeContainers(f.deps.deletePod, () => true, Date.now(), async () => new Map([["pod-sw", { phase: "Failed", stoppedAt: Date.now() - 281_000 }]])), 1, "counted");
  const idle = Number((await cj.getCodeJob("cj_sw"))?.result?.idle_seconds);
  assert.ok(idle >= 19 && idle <= 21, String(idle));
});


test("a team deleted while a call runs in its container charges the last call's idle only to that call's send", async () => {
  const { c } = await tailThenNext("cj_t5", "cj_n5");
  const end = Date.now() - 200_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n5", lastEndAt: end });
  cj.patchJobForTests("cj_n5", { state: "sent", sentAt: end + 45_000 });
  await boxes.endTenantContainers("acme");
  await boxes.closeEndedTails();
  assert.equal((await cj.getCodeJob("cj_t5"))?.result?.idle_seconds, 45);
});

test("a lost worker's cut call (its pod deleted when its stream broke) is charged no idle after it", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_cut", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const j = (await cj.getCodeJob("cj_cut"))!;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_cut", tailJob: null, lastEndAt: null });
  cj.patchJobForTests("cj_cut", { finishedAt: Date.now() - 60_000, result: { ...j.result!, cut: true } as never });
  await boxes.sweepCodeContainers(f.deps.deletePod, () => false);
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  assert.ok(!(await cj.getCodeJob("cj_cut"))?.result?.idle_seconds);
});

test("a lost worker's cancelled call (its output, and whether it was cut, not kept) is charged no idle after it", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_cx", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  boxes.patchContainerForTests(c.id, { busyJob: "cj_cx", tailJob: null, lastEndAt: null });
  cj.patchJobForTests("cj_cx", { finishedAt: Date.now() - 60_000, cancelRequested: true });
  await boxes.sweepCodeContainers(f.deps.deletePod, () => false);
  assert.ok(!(await cj.getCodeJob("cj_cx"))?.result?.idle_seconds);
});

test("a lost worker's container whose pod died ends when the pod stopped: its call's idle only to that stop", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_lp", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const fin = Date.now() - 200_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_lp", tailJob: null, podName: "pod-lp", podAt: Date.now() - 400_000 });
  cj.patchJobForTests("cj_lp", { finishedAt: fin });
  await boxes.sweepCodeContainers(f.deps.deletePod, () => false, Date.now(), async () => new Map([["pod-lp", { phase: "Failed", stoppedAt: fin + 40_000 }]]));
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  assert.equal((await cj.getCodeJob("cj_lp"))?.result?.idle_seconds, 40);
});

test("a release retried after another call took the container never closes that call's idle", async () => {
  const { c } = await tailThenNext("cj_t6", "cj_n6");
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n6", lastEndAt: Date.now() - 50_000 });
  cj.patchJobForTests("cj_n6", { sentAt: Date.now() - 1_000 });
  await boxes.containerCallEnded(c.id, "cj_stale");
  const row = await boxes.readContainer(c.id);
  assert.equal(row?.tailJob, "cj_t6");
  assert.equal(row?.busyJob, "cj_n6");
});

test("a worker lost before it sent its call: the last call's idle (still named) ends at the pod's stop, from where it began", async () => {
  const { c } = await tailThenNext("cj_t7", "cj_n7");
  const end = Date.now() - 300_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n7", lastEndAt: end, podName: "pod-u", podAt: Date.now() - 600_000 });
  // The pod stopped 20 s after the last call ended; the unsent call was failed much later (100 s ago).
  cj.patchJobForTests("cj_n7", { state: "failed", finishedAt: Date.now() - 100_000, sentAt: null });
  await boxes.sweepCodeContainers(async () => {}, () => false, Date.now(), async () => new Map([["pod-u", { phase: "Failed", stoppedAt: end + 20_000 }]]));
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  assert.equal((await cj.getCodeJob("cj_t7"))?.result?.idle_seconds, 20);
});

test("a call still live in this process is never taken for lost, whatever the list of live jobs said before", async () => {
  const { c } = await tailThenNext("cj_t8", "cj_n8");
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n8" });
  cj.patchJobForTests("cj_n8", { state: "sent", sentAt: Date.now() });
  // A stale list: cj_n8 not in it.
  await boxes.sweepCodeContainers(async () => {}, () => false);
  assert.equal((await boxes.readContainer(c.id))?.state, "live");
});

test("a pod the cluster says stopped is judged at once (no minute's grace: that is for a pod not listed yet)", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_gr", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  const end = Date.now() - 30_000;
  boxes.patchContainerForTests(c.id, { podName: "pod-gr", podAt: Date.now() - 10_000, lastEndAt: end });
  await boxes.sweepCodeContainers(async () => {}, () => true, Date.now(), async () => new Map([["pod-gr", { phase: "Failed", stoppedAt: end + 5_000 }]]));
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  assert.equal((await cj.getCodeJob("cj_gr"))?.result?.idle_seconds, 5);
  // Not listed and named 10 s ago: not judged.
  const d = await box();
  boxes.patchContainerForTests(d.id, { podName: "pod-new", podAt: Date.now() - 10_000, lastEndAt: Date.now() });
  await boxes.sweepCodeContainers(async () => {}, () => true, Date.now(), async () => new Map());
  assert.equal((await boxes.readContainer(d.id))?.state, "live");
});

test("a call's idle starts at its recorded end, not when its release lands", async () => {
  const { c } = await tailThenNext("cj_t9", "cj_n9");
  boxes.patchContainerForTests(c.id, { busyJob: "cj_n9", lastEndAt: Date.now() - 60_000 });
  const fin = Date.now() - 7_000;
  cj.patchJobForTests("cj_n9", { state: "done", sentAt: Date.now() - 20_000, finishedAt: fin });
  await boxes.containerCallEnded(c.id, "cj_n9");
  assert.equal((await boxes.readContainer(c.id))?.lastEndAt, fin);
});

test("a lost call's last idle is closed at its pod's stop when the pod died before that call's send", async () => {
  const { c } = await tailThenNext("cj_ta", "cj_na");
  const end = Date.now() - 300_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_na", lastEndAt: end, podName: "pod-a", podAt: Date.now() - 600_000 });
  cj.patchJobForTests("cj_na", { state: "done", sentAt: end + 80_000, finishedAt: end + 90_000 });
  await boxes.sweepCodeContainers(async () => {}, () => false, Date.now(), async () => new Map([["pod-a", { phase: "Failed", stoppedAt: end + 20_000 }]]));
  assert.equal((await cj.getCodeJob("cj_ta"))?.result?.idle_seconds, 20);
});

test("a call that finds its container's pod dead: the last idle ends at the pod's stop (asked before it is deleted), not at the send", async () => {
  const c = await box();
  let lastEnd = 0;
  const f = fakeDeps({
    call: async (o) => {
      if ((o.body as { id?: string; job?: string } | null) && JSON.stringify(o.body).includes("cj_dead2")) return { lines: [], startAt: null, endAt: null };
      o.onStart?.();
      return okLines();
    },
    podStop: async () => lastEnd + 20_000,
  });
  await inBox("cj_dead1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // The pod died 20 s after that call; the next call reaches it 100 s later.
  lastEnd = Date.now() - 100_000;
  boxes.patchContainerForTests(c.id, { lastEndAt: lastEnd });
  await inBox("cj_dead2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  await boxes.closeEndedTails();
  assert.equal((await cj.getCodeJob("cj_dead1"))?.result?.idle_seconds, 20);
});

test("a pod the cluster no longer has, found by a call: no idle charged past the last call's end (as the sweep does)", async () => {
  const c = await box();
  const f = fakeDeps({
    call: async (o) => {
      if (JSON.stringify(o.body).includes("cj_gone2")) return { lines: [], startAt: null, endAt: null };
      o.onStart?.();
      return okLines();
    },
    podStop: async () => 0,
  });
  await inBox("cj_gone1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 100_000 });
  await inBox("cj_gone2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  await boxes.closeEndedTails();
  assert.equal((await cj.getCodeJob("cj_gone1"))?.result?.idle_seconds, 0);
});

test("a lost call's last idle behind a pod the cluster no longer lists: closed with no idle past the last call's end", async () => {
  const { c } = await tailThenNext("cj_tm", "cj_nm");
  const end = Date.now() - 300_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_nm", lastEndAt: end, podName: "pod-m", podAt: Date.now() - 600_000 });
  cj.patchJobForTests("cj_nm", { state: "done", sentAt: end + 80_000, finishedAt: end + 90_000 });
  await boxes.sweepCodeContainers(async () => {}, () => false, Date.now(), async () => new Map());
  assert.equal((await cj.getCodeJob("cj_tm"))?.result?.idle_seconds, 0);
});

test("pod deletion bounds kubectl and stops waiting if a helper keeps its pipes open", async (t) => {
  const { deleteCodePod } = await import("../src/code-pods.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let processTimeout = 0;
  const deletion = deleteCodePod("pod-stuck", (_args, _input, opts) => {
    processTimeout = opts?.timeoutMs ?? 0;
    return new Promise(() => {});
  });
  assert.equal(processTimeout, 12_000);
  const failure = assert.rejects(deletion, /pod-stuck not deleted: timed out/);
  t.mock.timers.tick(14_000);
  await failure;
});

test("a pod's stop lookup: only the cluster's own NotFound means gone; any other failure is unknown", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kc-"));
  const bin = path.join(dir, "kubectl");
  const was = { iso: process.env.FOLDRUN_RUN_ISOLATION, kc: process.env.FOLDRUN_KUBECTL };
  process.env.FOLDRUN_RUN_ISOLATION = "k8s";
  process.env.FOLDRUN_KUBECTL = bin;
  try {
    const pods = await import("../src/code-pods.ts");
    fs.writeFileSync(bin, `#!/bin/sh\necho 'Error from server (NotFound): pods "p" not found' >&2\nexit 1\n`, { mode: 0o755 });
    assert.equal(await pods.codePodStop("p"), 0);
    fs.writeFileSync(bin, `#!/bin/sh\necho 'exec: "aws": executable file not found in $PATH' >&2\nexit 1\n`, { mode: 0o755 });
    assert.equal(await pods.codePodStop("p"), null);
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '2026-12-16T01:02:03Z'\n`, { mode: 0o755 });
    assert.equal(await pods.codePodStop("p"), Date.parse("2026-12-16T01:02:03Z"));
  } finally {
    if (was.iso === undefined) delete process.env.FOLDRUN_RUN_ISOLATION; else process.env.FOLDRUN_RUN_ISOLATION = was.iso;
    if (was.kc === undefined) delete process.env.FOLDRUN_KUBECTL; else process.env.FOLDRUN_KUBECTL = was.kc;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("in-process: a settle racing a release never settles the call before its idle is known", async () => {
  const c = await box();
  const f = fakeDeps();
  await inBox("cj_rc", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  // As between the outcome's write and the release: busy with a finished call.
  boxes.patchContainerForTests(c.id, { busyJob: "cj_rc", tailJob: null });
  await Promise.all([boxes.containerCallEnded(c.id, "cj_rc"), cj.settleContainerJobs(f.deps.settle)]);
  assert.equal((await boxes.readContainer(c.id))?.tailJob, "cj_rc");
  assert.deepEqual(f.settled, []);
});

test("a lost call that ran (its result kept) proves its pod alive at its send: a pod missing later never zeroes the idle before it", async () => {
  const { c } = await tailThenNext("cj_tr", "cj_nr");
  const end = Date.now() - 300_000;
  boxes.patchContainerForTests(c.id, { busyJob: "cj_nr", lastEndAt: end, podName: "pod-r", podAt: Date.now() - 600_000 });
  const t = (await cj.getCodeJob("cj_tr"))!;
  cj.patchJobForTests("cj_nr", { state: "done", sentAt: end + 60_000, finishedAt: end + 70_000, result: t.result });
  await boxes.sweepCodeContainers(async () => {}, () => false, Date.now(), async () => new Map());
  assert.equal((await cj.getCodeJob("cj_tr"))?.result?.idle_seconds, 60);
});

test("a broken first call on a fresh pod: no pod-stop lookup (no earlier idle to bound); the pod goes at once", async () => {
  const c = await box();
  let asked = 0;
  const f = fakeDeps({
    call: async () => ({ lines: [], startAt: null, endAt: null }),
    podStop: async () => (asked++, null),
  });
  await inBox("cj_fr1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.equal(asked, 0);
  assert.deepEqual(f.deleted, ["pod-1"]);
});

test("in-process: a container call marked sent with no send time, past its start deadline, is answered failed on a read", async () => {
  const c = await box();
  await inBox("cj_ux", c.id);
  cj.patchJobForTests("cj_ux", { state: "sent", sentAt: null, startDeadline: Date.now() - 1_000 });
  const a = await cj.waitCodeJob("cj_ux", 0);
  assert.equal(a.ok, false);
  assert.equal((await cj.getCodeJob("cj_ux"))?.state, "failed");
});

test("in-process: a job expired on a read while its claim waits for room is never taken back to running; its container is let go", async () => {
  const c = await box();
  await inBox("cj_rv", c.id);
  const f = fakeDeps({
    room: async () => {
      // Its start deadline passes during the room check, and a reader answers it failed.
      cj.patchJobForTests("cj_rv", { startDeadline: Date.now() - 1 });
      await cj.waitCodeJob("cj_rv", 0);
      return { ok: true };
    },
  });
  // A fresh container (no pod yet), so its claim asks for room.
  assert.equal(await cj.claimForTests(f.deps, "acme"), null);
  assert.equal((await cj.getCodeJob("cj_rv"))?.state, "failed");
  assert.equal((await boxes.readContainer(c.id))?.busyJob, null);
});

test("a call seen to start closes the last call's idle at once, to its send (kept if its worker is lost before its outcome)", async () => {
  const c = await box();
  let idleAtStart: number | null | undefined;
  const f = fakeDeps({
    call: async (o) => {
      if (JSON.stringify(o.body).includes("cj_os2")) {
        o.onStart?.();
        await settle();
        idleAtStart = (await cj.getCodeJob("cj_os1"))?.result?.idle_seconds;
        return { lines: [JSON.stringify({ t: "start" })], startAt: 1000, endAt: null };
      }
      o.onStart?.();
      return okLines();
    },
    podStop: async () => 0,
  });
  await inBox("cj_os1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 50_000 });
  await inBox("cj_os2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  assert.ok(idleAtStart !== undefined && idleAtStart !== null && Math.abs(idleAtStart - 50) <= 1, String(idleAtStart));
});

test("a pod that answers not_started proved itself alive at the send: no stop lookup, the last idle to the send", async () => {
  const c = await box();
  let asked = 0;
  const f = fakeDeps({
    call: async (o) => {
      if (JSON.stringify(o.body).includes("cj_ns2")) return { lines: [JSON.stringify({ t: "not_started", error: "spawn failed" })], startAt: null, endAt: null, answered: true };
      o.onStart?.();
      return okLines();
    },
    podStop: async () => (asked++, 0),
  });
  await inBox("cj_ns1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  boxes.patchContainerForTests(c.id, { lastEndAt: Date.now() - 40_000 });
  await inBox("cj_ns2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  await boxes.closeEndedTails();
  assert.equal(asked, 0);
  const idle = (await cj.getCodeJob("cj_ns1"))?.result?.idle_seconds ?? -1;
  assert.ok(Math.abs(idle - 40) <= 1, String(idle));
});

test("a refused connection (the pod gone) is no answer from it: the stop is asked, the last idle bounded there", async () => {
  const c = await box();
  let lastEnd = 0;
  const f = fakeDeps({
    call: async (o) => {
      // As postCodeCall makes it for ECONNREFUSED: a refused line, no answer.
      if (JSON.stringify(o.body).includes("cj_cr2")) return { lines: [JSON.stringify({ t: "refused" })], startAt: null, endAt: null, answered: false };
      o.onStart?.();
      return okLines();
    },
    podStop: async () => lastEnd + 15_000,
  });
  await inBox("cj_cr1", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  lastEnd = Date.now() - 90_000;
  boxes.patchContainerForTests(c.id, { lastEndAt: lastEnd });
  await inBox("cj_cr2", c.id);
  await cj.drainCodeJobs(f.deps);
  await settle();
  await boxes.closeEndedTails();
  assert.equal((await cj.getCodeJob("cj_cr1"))?.result?.idle_seconds, 15);
});

test("postCodeCall: only code-service's marked answer past its token check (409) is proof; a refused address, a 403, an unmarked 409 are not", async () => {
  const http = await import("node:http");
  let status = 409;
  let mark = true;
  const srv = http.createServer((_q, r) => { r.statusCode = status; if (mark) r.setHeader("x-foldrun-code-service", "1"); r.end(); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as import("node:net").AddressInfo).port;
  try {
    assert.equal((await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal)).answered, true);
    // The same status from something that is not code-service (no mark): no proof.
    mark = false;
    assert.equal((await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal)).answered, false);
    mark = true;
    status = 403;
    assert.equal((await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal)).answered, false);
    status = 404;
    assert.equal((await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal)).answered, false);
    status = 502;
    assert.equal((await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal)).answered, false);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
  const gone = await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal);
  assert.equal(gone.answered, false);
  assert.match(gone.lines[0]!, /refused/);
});

test("postCodeCall: an unmarked 200 with start and exit frames is never a start nor a result", async () => {
  const http = await import("node:http");
  const srv = http.createServer((_q, r) => {
    r.writeHead(200, { "content-type": "application/x-ndjson" });
    r.end(`${line({ t: "start" })}\n${line({ t: "exit", code: 0, signal: null, timed_out: false, secs: 1, out_bytes: 0, err_bytes: 0 })}\n`);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as import("node:net").AddressInfo).port;
  let started = false;
  try {
    const got = await cj.postCodeCall({ host: "127.0.0.1", port }, "t", {}, new AbortController().signal, () => (started = true));
    assert.equal(started, false);
    assert.equal(got.startAt, null);
    assert.equal(got.answered, false);
    assert.deepEqual(got.lines.map((l) => JSON.parse(l).t), ["refused"]);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
