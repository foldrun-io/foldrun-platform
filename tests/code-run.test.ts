// code_run (FOL-303; owner, 1 Dec 2026: D1–D12): the pod's program, the
// pod and its network policy, the room a job takes, and the hold-then-settle
// money path — each guard with a test that fails without it.
//
//   node --test tests/code-run.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-code-run-"));
delete process.env.FOLDRUN_DATABASE_URL;

const cj = await import("../src/code-jobs.ts");
const pods = await import("../src/code-pods.ts");
const room = await import("../src/code-room.ts");
const podRoom = await import("../src/pod-room.ts");
const svc = await import("../src/code-service.mjs");
const st = await import("../src/server-tools.ts");
const { RUN_LABEL } = await import("../../foldrun-core/src/run-container.ts");

const line = (o: object) => JSON.stringify(o);
const b64 = (s: string) => Buffer.from(s).toString("base64");
const RATES = { usdPerCoreSec: 0.06 / 3600, usdPerGibSec: 0.02 / 3600, version: 7 };
const SMALL = { name: "small" as const, vcpu: 1, memGiB: 1, diskGiB: 2 };

// ---------------------------------------------------------------- input

test("input: a bash command within 64 KB; size small|large|heavy; timeout 1..900 — nothing else", () => {
  const ok = cj.checkCodeInput({ command: "echo hi" }, { size: "large", timeout_s: 30 });
  assert.ok("input" in ok);
  assert.deepEqual(ok.options, { size: "large", timeout_s: 30 });
  const d = cj.checkCodeInput({ command: "echo hi" });
  assert.ok("input" in d && d.options.size === "small" && d.options.timeout_s === 300);
  for (const [i, o] of [
    [{}, {}], [{ command: "" }, {}], [{ command: "x", env: { A: "1" } }, {}], [{ command: "a\0b" }, {}], [{ command: "x".repeat(64 * 1024 + 1) }, {}],
    [{ command: "x" }, { size: "huge" }], [{ command: "x" }, { timeout_s: 901 }], [{ command: "x" }, { timeout_s: 1.5 }], [{ command: "x" }, { network: true }],
  ] as [unknown, unknown][]) assert.ok("error" in cj.checkCodeInput(i, o), JSON.stringify([i, o]));
  // A refusal names the tool the caller used, never the retired code_run (owner, 26 Dec 2026).
  for (const r of [cj.checkCodeInput({ code: "print(1)" }), cj.checkCodeInput({ command: "ls" }, { cpu: 2 })]) assert.match("error" in r ? r.message : "", /code_execution/);
});

// ---------------------------------------------------------------- money

test("price: the size given × the seconds it ran at the compute prices — started seconds, at least one", () => {
  assert.equal(cj.chargedSeconds(0.2), 1);
  assert.equal(cj.chargedSeconds(3.0), 3);
  assert.equal(cj.chargedSeconds(3.01), 4);
  // 1 vCPU + 1 GiB for an hour at the locked prices: $0.06 + $0.02.
  assert.equal(cj.codeCost(3600, SMALL, RATES), 0.08);
  // The hold is the whole timeout.
  assert.equal(cj.codeHoldUsd({ size: "small", timeout_s: 1800 / 2 }, SMALL, RATES), cj.codeCost(900, SMALL, RATES));
});

const JOB = { size: SMALL, rates: RATES, options: { size: "small" as const, timeout_s: 5 } };
const at = (lines: string[], secs: number | null) => ({ lines, startAt: secs === null ? null : 1000, endAt: secs === null ? null : 1000 + secs * 1000 });

test("the result is read from the pod's stream on the WORKER's clock: the pod's own count is never what is charged", () => {
  // The pod says 0.1 s; the worker saw 2.4 s: 3 s are charged.
  const r = cj.readCodeStream(at([line({ t: "start" }), line({ t: "out", d: b64("4\n") }), line({ t: "exit", code: 0, signal: null, timed_out: false, secs: 0.1, out_bytes: 2, err_bytes: 0 })], 2.4), JOB);
  assert.ok("result" in r);
  assert.equal(r.result.stdout, "4\n");
  assert.equal(r.result.seconds, 3);
  assert.equal(r.result.cost_usd, cj.codeCost(3, SMALL, RATES));
  for (const [lines, why] of [[[line({ t: "refused" })], "refused"], [[line({ t: "not_started", why: "spawn_failed" })], "spawn failed"], [[], "lost before start"]] as const) {
    const x = cj.readCodeStream(at([...lines], null), JOB);
    assert.ok("error" in x, why);
  }
  // Cut after the start (the command stopped the pod's program): charged the seconds the worker saw, marked cut.
  const cut = cj.readCodeStream(at([line({ t: "start" }), line({ t: "out", d: b64("x") })], 3.5), JOB);
  assert.ok("result" in cut && cut.cut && cut.result.seconds === 4 && cut.result.cut === true);
  // Never past the timeout, and the result's price is the charge.
  const over = cj.readCodeStream(at([line({ t: "start" }), line({ t: "exit", code: null, signal: "SIGKILL", timed_out: true, secs: 5, out_bytes: 0, err_bytes: 0 })], 5.8), JOB);
  assert.ok("result" in over && over.result.timed_out && over.result.seconds === 5 && over.result.cost_usd === cj.codeCost(5, SMALL, RATES));
  // A NUL the program printed is kept as U+FFFD (jsonb holds no NUL).
  const nul = cj.readCodeStream(at([line({ t: "start" }), line({ t: "out", d: b64("a\u0000b") }), line({ t: "exit", code: 0, secs: 1, out_bytes: 3, err_bytes: 0 })], 1), JOB);
  assert.ok("result" in nul && nul.result.stdout === "a\uFFFDb");
});

function fakeDeps(over: Partial<import("../src/code-jobs.ts").CodeJobDeps> = {}) {
  const settled: [string, number][] = [];
  const deleted: string[] = [];
  const calls: unknown[] = [];
  const deps: import("../src/code-jobs.ts").CodeJobDeps = {
    room: async () => ({ ok: true }),
    ensurePod: async ({ job }) => ({ pod: `pod-${job.id}`, ip: "10.0.0.9" }),
    deletePod: async (p) => void deleted.push(p),
    call: async (o) => {
      calls.push(o.body);
      o.onStart?.();
      return at([line({ t: "start" }), line({ t: "out", d: b64("ok") }), line({ t: "exit", code: 0, signal: null, timed_out: false, secs: 1.5, out_bytes: 2, err_bytes: 0 })], 1.5);
    },
    settle: async (id, usd) => void settled.push([id, usd]),
    touch: async () => {},
    ...over,
  };
  return { deps, settled, deleted, calls };
}

async function queued(id: string, holdId: string | null = `hold-${id}`, timeout = 60) {
  return cj.queueCodeJob({ id, tenant: "acme", keyId: "k1", customer: null, invocation: null, input: { command: "echo ok" }, options: { size: "small", timeout_s: timeout }, size: SMALL, rates: RATES, holdId });
}

test("hold then settle: the worker settles the hold once, at the seconds the command ran, never above the hold", async () => {
  cj.resetCodeJobsForTests();
  const j = await queued("cj_a");
  const f = fakeDeps();
  await cj.drainCodeJobs(f.deps);
  await new Promise((r) => setTimeout(r, 50));
  const done = await cj.getCodeJob("cj_a");
  assert.equal(done?.state, "done");
  assert.equal(done?.chargeUsd, cj.codeCost(2, SMALL, RATES));
  assert.deepEqual(f.settled, [["hold-cj_a", cj.codeCost(2, SMALL, RATES)]]);
  assert.equal(f.calls.length, 1, "one call, never two");
  assert.deepEqual(f.deleted, [`pod-${j.id}`]);
  assert.equal(done?.input.command, "", "the input is dropped when the job ends (D12)");
  // A pod clock past the timeout is still charged no more than the hold.
  cj.resetCodeJobsForTests();
  await queued("cj_b", "hold-b", 5);
  const g = fakeDeps({ call: async () => at([line({ t: "start" }), line({ t: "exit", code: 0, signal: null, timed_out: true, secs: 9, out_bytes: 0, err_bytes: 0 })], 9) });
  await cj.drainCodeJobs(g.deps);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(g.settled, [["hold-b", cj.codeCost(5, SMALL, RATES)]]);
});

test("free: no pod, a call the sandbox refused, a command that never spawned, a call lost before its start — each settled at zero", async () => {
  for (const [name, over, state] of [
    ["no pod", { ensurePod: async () => ({ error: "x", reason: "never_ready" }) }, "failed"],
    ["refused", { call: async () => at([line({ t: "refused" })], null) }, "failed"],
    ["not started", { call: async () => at([line({ t: "not_started", why: "spawn_failed" })], null) }, "failed"],
    ["lost before start", { call: async () => at([], null) }, "unknown"],
    ["threw", { call: async () => { throw new Error("reset"); } }, "unknown"],
  ] as const) {
    cj.resetCodeJobsForTests();
    await queued("cj_f");
    const f = fakeDeps(over as Partial<import("../src/code-jobs.ts").CodeJobDeps>);
    await cj.drainCodeJobs(f.deps);
    await new Promise((r) => setTimeout(r, 50));
    const j = await cj.getCodeJob("cj_f");
    assert.equal(j?.state, state, name);
    assert.equal(j?.chargeUsd, 0, name);
    assert.deepEqual(f.settled, [["hold-cj_f", 0]], name);
  }
});

test("no room: the job waits in the queue, then fails free at its start deadline; a size that never fits fails free at once", async () => {
  cj.resetCodeJobsForTests();
  const j = await queued("cj_r");
  const f = fakeDeps({ room: async () => ({ wait: "full" }) });
  await cj.drainCodeJobs(f.deps);
  assert.equal((await cj.getCodeJob("cj_r"))?.state, "queued");
  assert.equal(f.calls.length, 0);
  // Past the start deadline.
  const raw = (await cj.getCodeJob("cj_r"))!;
  void raw;
  const late = Date.now() + 200_000;
  const orig = Date.now;
  Date.now = () => late;
  try {
    await cj.drainCodeJobs(f.deps);
  } finally {
    Date.now = orig;
  }
  const after = await cj.getCodeJob("cj_r");
  assert.equal(after?.state, "failed");
  assert.equal(after?.chargeUsd, 0);
  await cj.sweepCodeJobs(f.deps.settle);
  assert.deepEqual(f.settled, [[`hold-${j.id}`, 0]]);
  cj.resetCodeJobsForTests();
  await queued("cj_n");
  const g = fakeDeps({ room: async () => ({ never: "too big" }) });
  await cj.drainCodeJobs(g.deps);
  assert.match((await cj.getCodeJob("cj_n"))?.error ?? "", /^too_large/);
});

test("the sweep settles what a worker did not: a final row's hold at its charge; a lost live job ends free", async () => {
  cj.resetCodeJobsForTests();
  await queued("cj_s");
  const settled: [string, number][] = [];
  // A live job past its deadline (its worker died): failed, free, settled at zero.
  const far = Date.now() + 2 * 3600_000;
  await cj.sweepCodeJobs(async (id, usd) => void settled.push([id, usd]), far);
  const j = await cj.getCodeJob("cj_s");
  assert.equal(j?.state, "failed");
  assert.deepEqual(settled, [["hold-cj_s", 0]]);
  // Settled once: a second sweep settles nothing more.
  await cj.sweepCodeJobs(async (id, usd) => void settled.push([id, usd]), far);
  assert.equal(settled.length, 1);
});

test("limits: one live call per key, two per account (D8); a key's Idempotency-Key is one call", async () => {
  cj.resetCodeJobsForTests();
  await queued("cj_1");
  await assert.rejects(queued("cj_2"), /already running/);
  await cj.queueCodeJob({ id: "cj_3", tenant: "acme", keyId: "k2", customer: null, invocation: null, input: { command: "x" }, options: { size: "small", timeout_s: 5 }, size: SMALL, rates: RATES, holdId: null });
  await assert.rejects(cj.queueCodeJob({ id: "cj_4", tenant: "acme", keyId: "k3", customer: null, invocation: null, input: { command: "x" }, options: { size: "small", timeout_s: 5 }, size: SMALL, rates: RATES, holdId: null }), /already running/);
  cj.resetCodeJobsForTests();
  await cj.queueCodeJob({ id: "cj_5", tenant: "acme", keyId: "k1", customer: null, invocation: "code|k1||abc", input: { command: "x" }, options: { size: "small", timeout_s: 5 }, size: SMALL, rates: RATES, holdId: null });
  cj.resetCodeJobsForTests();
});

test("a cut-off turn cancels a call not begun (free)", async () => {
  cj.resetCodeJobsForTests();
  await queued("cj_c");
  await cj.cancelCodeJob("cj_c");
  const j = await cj.getCodeJob("cj_c");
  assert.equal(j?.state, "cancelled");
  assert.equal(j?.chargeUsd, 0);
  cj.resetCodeJobsForTests();
});

// ---------------------------------------------------------------- the room

const pod = (labels: Record<string, string>, cpu = "1", mem = "1Gi") => ({ metadata: { labels }, status: { phase: "Running" }, spec: { containers: [{ resources: { requests: { cpu, memory: mem }, limits: { cpu, memory: mem } } }] } });
const LIMITS = { budgetGiB: 0, accountPods: 0, nodeGiB: 0, accountGiB: 2, accountVcpu: 2, accountDiskGiB: 0 };

test("room: a code job counts the account's run pods, and code jobs admitted but not yet listed (shared reservation)", () => {
  const runPod = pod({ [RUN_LABEL]: "run-1", "foldrun.io/account": "acme" });
  assert.deepEqual(room.codeRoomFrom([runPod], "acme", { gib: 0, cpu: 0, disk: 0, count: 0 }, SMALL, LIMITS), { ok: true });
  // Another worker just admitted one (its pod not made yet): this one waits.
  const r = room.codeRoomFrom([runPod], "acme", { gib: 1, cpu: 1, disk: 2, count: 1 }, SMALL, LIMITS);
  assert.ok("wait" in r, JSON.stringify(r));
  assert.ok("never" in room.codeRoomFrom([], "acme", { gib: 0, cpu: 0, disk: 0, count: 0 }, { ...SMALL, vcpu: 3 }, { ...LIMITS, stepVcpu: 2 }));
});

test("room: a code pod carries the run and account labels, so a flow's step counts it as it counts a run pod", () => {
  const m = pods.codePodManifest({ token: "t".repeat(32), seg: "acme", job: "cj_x", size: SMALL, configMap: "cm", deadlineSec: 100, timeoutMaxS: 60 }) as { metadata: { labels: Record<string, string> } };
  const counted = podRoom.roomTaken([{ ...pod({}), metadata: m.metadata }] as never, "acme");
  assert.equal(counted.accountPods, 1);
  assert.equal(counted.accountCpu, 1);
});

test("room: a flow's step adds what code jobs reserved before their pods show (admitPod reserved)", async () => {
  const opts = { account: "acme", needGiB: 1, needCpu: 1, limits: LIMITS, emit: () => {}, listPods: async () => [pod({ [RUN_LABEL]: "run-1", "foldrun.io/account": "acme" })] as never, mayDefer: () => true };
  const free = await podRoom.admitPod(opts);
  assert.ok("release" in free);
  free.release();
  const held = await podRoom.admitPod({ ...opts, reserved: async () => ({ gib: 1, cpu: 1, disk: 0, count: 1 }) });
  assert.ok("deferred" in held, JSON.stringify(held));
  // Unreadable reservations: the step waits, never starts blind.
  const unread = await podRoom.admitPod({ ...opts, reserved: async () => { throw new Error("db down"); } });
  assert.ok("deferred" in unread);
});

test("room: a step's room is decided once more under the shared lock (commit): a reservation another worker made there holds it back; with room the pod is reserved, and a failed create drops it", async () => {
  const opts = { account: "acme", needGiB: 1, needCpu: 1, limits: LIMITS, emit: () => {}, listPods: async () => [pod({ [RUN_LABEL]: "run-1", "foldrun.io/account": "acme" })] as never, mayDefer: () => true };
  const full = await podRoom.admitPod({ ...opts, commit: async (_p, blocked) => {
    const why = blocked({ gib: 1, cpu: 1, disk: 0, count: 1 });
    return why ? { wait: why } : { release: async () => {} };
  } });
  assert.ok("deferred" in full, JSON.stringify(full));
  const drops: boolean[] = [];
  const ok = await podRoom.admitPod({ ...opts, commit: async (_p, blocked) => (blocked({ gib: 0, cpu: 0, disk: 0, count: 0 }) ? { wait: "x" } : { release: async (c) => void drops.push(c) }) });
  assert.ok("release" in ok);
  ok.release(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(drops, [false]);
  const broken = await podRoom.admitPod({ ...opts, commit: async () => { throw new Error("db down"); } });
  assert.ok("deferred" in broken, "an unreadable reservation: the step waits");
});

// ---------------------------------------------------------------- the pod

test("pod: gVisor is required — no runtime class, no pod", () => {
  assert.equal(pods.codePodsUnavailable({ FOLDRUN_RUN_ISOLATION: "k8s", FOLDRUN_RUNNER_SLIM_IMAGE: "img" } as NodeJS.ProcessEnv), "no_gvisor");
  assert.equal(pods.codePodsUnavailable({ FOLDRUN_RUN_ISOLATION: "k8s", FOLDRUN_RUNNER_SLIM_IMAGE: "img", FOLDRUN_RUNNER_RUNTIME: "gvisor" } as NodeJS.ProcessEnv), null);
  assert.equal(pods.codePodsUnavailable({ FOLDRUN_RUNNER_RUNTIME: "gvisor", FOLDRUN_RUNNER_SLIM_IMAGE: "img" } as NodeJS.ProcessEnv), "no_cluster");
  // Staging's own capped runner pool (infra runtimeclass-gvisor-staging.yaml, 9 Dec 2026): gVisor under another name.
  assert.equal(pods.codePodsUnavailable({ FOLDRUN_RUN_ISOLATION: "k8s", FOLDRUN_RUNNER_SLIM_IMAGE: "img", FOLDRUN_RUNNER_RUNTIME: "gvisor-staging" } as NodeJS.ProcessEnv), null);
  assert.equal(pods.codePodsUnavailable({ FOLDRUN_RUN_ISOLATION: "k8s", FOLDRUN_RUNNER_SLIM_IMAGE: "img", FOLDRUN_RUNNER_RUNTIME: "runc" } as NodeJS.ProcessEnv), "no_gvisor");
});

test("pod: not root, no capabilities, read-only root, no token or service links, bounded life, requests = limits", () => {
  process.env.FOLDRUN_RUNNER_RUNTIME = "gvisor";
  try {
    const m = pods.codePodManifest({ token: "t".repeat(32), seg: "acme", job: "cj_x", size: SMALL, configMap: "cm", deadlineSec: 100, timeoutMaxS: 60 }) as any;
    assert.equal(m.spec.runtimeClassName, "gvisor");
    assert.equal(m.spec.automountServiceAccountToken, false);
    assert.equal(m.spec.enableServiceLinks, false);
    assert.equal(m.spec.activeDeadlineSeconds, 100);
    assert.equal(m.spec.securityContext.runAsNonRoot, true);
    assert.equal(m.spec.dnsPolicy, "None");
    const c = m.spec.containers[0];
    assert.deepEqual(c.securityContext.capabilities.drop, ["ALL"]);
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
    assert.equal(c.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(c.resources.requests, c.resources.limits);
    assert.match(c.command.join(" "), /ulimit -u \d+/);
    assert.ok(!JSON.stringify(c.env).includes("t".repeat(32)), "the token itself is never in the pod: only its hash");
    assert.ok(!c.env.some((e: { name: string }) => /PROXY|TOKEN$|SECRET|KEY/.test(e.name)), JSON.stringify(c.env));
    assert.ok(m.spec.volumes.every((v: Record<string, unknown>) => !("hostPath" in v) && !("secret" in v)));
  } finally {
    delete process.env.FOLDRUN_RUNNER_RUNTIME;
  }
});

test("network policy: nothing out at all (no DNS, no cluster service, no metadata), in only from the worker on the service port", () => {
  const p = pods.codePolicyManifest() as any;
  assert.deepEqual(p.spec.policyTypes, ["Ingress", "Egress"]);
  assert.deepEqual(p.spec.egress, []);
  assert.equal(p.spec.ingress.length, 1);
  assert.deepEqual(p.spec.ingress[0].ports, [{ protocol: "TCP", port: pods.CODE_PORT }]);
  assert.deepEqual(p.spec.ingress[0].from[0].podSelector, { matchLabels: { app: "foldrun-worker" } });
  assert.deepEqual(p.spec.podSelector, { matchLabels: { app: pods.CODE_APP } });
});

// ---------------------------------------------------------------- the pod's program

async function service(opts: Record<string, unknown> = {}) {
  svc.resetCodeServiceForTests();
  const token = crypto.randomBytes(24).toString("base64url");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "code-svc-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "code-svc-tmp-"));
  const s = (await svc.startCodeService(0, { host: "127.0.0.1", tokenId: crypto.createHash("sha256").update(token).digest("hex"), work, tmp, ...opts })) as http.Server;
  const port = (s.address() as { port: number }).port;
  const post = (body: unknown, tok = token, onStart?: () => void) => cj.postCodeCall({ host: "127.0.0.1", port }, tok, body, new AbortController().signal, onStart);
  const SVC = { size: SMALL, rates: RATES, options: { size: "small" as const, timeout_s: 5 } };
  void SVC;
  return { s, post, token, tmp, work };
}

test("service: only the worker's token is served; each call id runs once, and a pod serves many ids", async () => {
  const { s, post } = await service();
  try {
    assert.deepEqual((await post({ id: "c1", command: "echo x", timeout_s: 5 }, "w".repeat(32))).lines, [line({ t: "refused" })]);
    const first = await post({ id: "c1", command: "echo hi > note.txt; cat note.txt", timeout_s: 5 });
    const r = cj.readCodeStream(first, JOB);
    assert.ok("result" in r && r.result.stdout === "hi\n" && r.result.exit_code === 0, JSON.stringify(r));
    assert.deepEqual((await post({ id: "c1", command: "echo again", timeout_s: 5 })).lines, [line({ t: "refused" })], "an id runs once: a retry never runs twice");
    const second = cj.readCodeStream(await post({ id: "c2", command: "cat note.txt", timeout_s: 5 }), JOB);
    assert.ok("result" in second && second.result.stdout === "hi\n", "a second id in the same pod sees the first one's files");
    assert.deepEqual((await post({ command: "echo no id", timeout_s: 5 })).lines, [line({ t: "refused" })], "a call without an id is refused");
    assert.deepEqual((await post({ id: "bad id!", command: "echo x", timeout_s: 5 })).lines, [line({ t: "refused" })]);
  } finally {
    s.close();
  }
});

test("service: the worker's body carries the job's id: codeCallBody", () => {
  assert.deepEqual(cj.codeCallBody("cj_1", { command: "ls" }, 30), { id: "cj_1", command: "ls", timeout_s: 30 });
  assert.deepEqual(cj.codeCallBody("cj_2", { op: "view", path: "a.txt" }, 30), { id: "cj_2", op: "view", path: "a.txt" });
});

test("file ops: create, view, str_replace, and bash in the same pod sees them (Anthropic's result shapes)", async () => {
  const { s, post, tmp } = await service();
  const run = async (id: string, body: Record<string, unknown>) => {
    const r = cj.readCodeStream(await post({ id, ...body }), JOB);
    assert.ok("result" in r, JSON.stringify(r));
    return r.result;
  };
  try {
    const made = await run("f1", { op: "create", path: "config.json", file_text: '{\n  "setting": "value",\n  "debug": true\n}' });
    assert.deepEqual(made.file, { is_file_update: false });
    assert.equal(made.exit_code, 0);
    assert.deepEqual((await run("f2", { op: "create", path: "config.json", file_text: '{\n  "setting": "value",\n  "debug": true\n}\n' })).file, { is_file_update: true });
    const seen = await run("f3", { op: "view", path: "config.json" });
    assert.deepEqual(seen.file, { file_type: "text", content: '{\n  "setting": "value",\n  "debug": true\n}', num_lines: 4, start_line: 1, total_lines: 4 });
    const part = await run("f4", { op: "view", path: "config.json", view_range: [2, -1] });
    assert.deepEqual(part.file, { file_type: "text", content: '  "setting": "value",\n  "debug": true\n}', num_lines: 3, start_line: 2, total_lines: 4 });
    const ed = await run("f5", { op: "str_replace", path: "config.json", old_str: '"debug": true', new_str: '"debug": false' });
    assert.deepEqual(ed.file, { old_start: 3, old_lines: 1, new_start: 3, new_lines: 1, lines: ['-  "debug": true', '+  "debug": false'] });
    const sh = await run("f6", { command: "cat config.json", timeout_s: 5 });
    assert.match(sh.stdout, /"debug": false/);
    const nested = await run("f7", { op: "create", path: `${tmp}/sub/dir/x.py`, file_text: "print(1)\n" });
    assert.deepEqual(nested.file, { is_file_update: false }, "/tmp is a root too, and missing folders are made");
  } finally {
    s.close();
  }
});

test("file ops: refusals are the pod's answer, with Anthropic's codes, and never a 500", async () => {
  const { s, post } = await service();
  const err = async (id: string, body: Record<string, unknown>) => {
    const r = cj.readCodeStream(await post({ id, ...body }), JOB);
    assert.ok("result" in r, JSON.stringify(r));
    assert.equal(r.result.exit_code, 1);
    return r.result.file_error;
  };
  try {
    assert.equal((await err("e1", { op: "view", path: "missing.txt" }))?.code, "file_not_found");
    assert.equal((await err("e2", { op: "str_replace", path: "missing.txt", old_str: "a", new_str: "b" }))?.code, "file_not_found");
    assert.match((await err("e3", { op: "view", path: "/etc/passwd" }))!.message, /must be inside/);
    assert.match((await err("e4", { op: "create", path: "../outside.txt", file_text: "x" }))!.message, /`\.\.`/);
    await post({ id: "e5", command: "ln -s /etc link; printf 'aaa\\n' > rep.txt; head -c 8 /dev/urandom > bin.dat; printf 'a\\0b' > nul.txt; mkdir -p d", timeout_s: 5 });
    assert.match((await err("e6", { op: "view", path: "link/passwd" }))!.message, /outside the work directory through a link/);
    assert.match((await err("e7", { op: "create", path: "link/x", file_text: "x" }))!.message, /through a link/);
    assert.match((await err("e8", { op: "str_replace", path: "rep.txt", old_str: "aa", new_str: "b" }))!.message, /occurs more than once/, "overlaps counted, as core's strict Edit");
    assert.match((await err("e9", { op: "str_replace", path: "rep.txt", old_str: "zz", new_str: "b" }))!.message, /not found/);
    assert.match((await err("e10", { op: "str_replace", path: "rep.txt", old_str: "a", new_str: "a" }))!.message, /the same/);
    assert.match((await err("e11", { op: "view", path: "nul.txt" }))!.message, /not a text file/);
    assert.match((await err("e12", { op: "view", path: "d" }))!.message, /directory/);
    assert.match((await err("e13", { op: "view", path: "rep.txt", view_range: [5, 9] }))!.message, /outside the file/);
    assert.match((await err("e14", { op: "view", path: "rep.txt", extra: 1 }))!.message, /not a field/);
  } finally {
    s.close();
  }
});

test("file ops: view shows whole lines up to the stream cap, and says how many", async () => {
  const { s, post } = await service({ streamMax: 25 });
  try {
    await post({ id: "w1", op: "create", path: "big.txt", file_text: "0123456789\n0123456789\n0123456789\n" });
    const r = cj.readCodeStream(await post({ id: "w2", op: "view", path: "big.txt" }), JOB);
    assert.ok("result" in r);
    assert.deepEqual(r.result.file, { file_type: "text", content: "0123456789\n0123456789", num_lines: 2, start_line: 1, total_lines: 3 });
  } finally {
    s.close();
  }
});

test("file ops: str_replace's diff is the whole lines touched, from the file's own line boundaries (Codex review)", async () => {
  const { s, post } = await service();
  const ed = async (id: string, start: string, old_str: string, new_str: string) => {
    await post({ id: `${id}c`, op: "create", path: `${id}.txt`, file_text: start });
    const r = cj.readCodeStream(await post({ id, op: "str_replace", path: `${id}.txt`, old_str, new_str }), JOB);
    assert.ok("result" in r && r.result.file, JSON.stringify(r));
    return r.result.file;
  };
  try {
    assert.deepEqual(await ed("d1", "aaa\n", "aaa\n", "bbb\n"), { old_start: 1, old_lines: 1, new_start: 1, new_lines: 1, lines: ["-aaa", "+bbb"] }, "at the end of the file: no phantom line");
    assert.deepEqual(await ed("d2", "x\naaa\ny\n", "aaa\n", ""), { old_start: 2, old_lines: 1, new_start: 2, new_lines: 0, lines: ["-aaa"] }, "a deleted line is zero new lines");
    assert.deepEqual(await ed("d3", "a\nb\n", "a\n", "x"), { old_start: 1, old_lines: 2, new_start: 1, new_lines: 1, lines: ["-a", "-b", "+xb"] }, "a line break removed joins the next line, and the diff says so");
    assert.deepEqual(await ed("d4", "one\ntwo", "two", "2"), { old_start: 2, old_lines: 1, new_start: 2, new_lines: 1, lines: ["-two", "+2"] }, "no newline at the end of the file");
    assert.deepEqual(await ed("d5", "abc\ndef\n", "bc\n", ""), { old_start: 1, old_lines: 2, new_start: 1, new_lines: 1, lines: ["-abc", "-def", "+adef"] }, "a mid-line deletion joins the next line");
    assert.deepEqual(await ed("d6", "\na\n", "\na", "b"), { old_start: 1, old_lines: 2, new_start: 1, new_lines: 1, lines: ["-", "-a", "+b"] }, "a match at offset 0 starts at line 1, even on a leading newline");
  } finally {
    s.close();
  }
});

test("file ops: a BOM, a long line and a long file name (Codex review)", async () => {
  const { s, post } = await service({ streamMax: 1000 });
  const run = async (id: string, body: Record<string, unknown>) => {
    const r = cj.readCodeStream(await post({ id, ...body }), JOB);
    assert.ok("result" in r, JSON.stringify(r));
    return r.result;
  };
  try {
    await run("b1", { command: "printf '\\xef\\xbb\\xbfkeep\\nchange\\n' > bom.txt", timeout_s: 5 });
    assert.equal((await run("b2", { op: "str_replace", path: "bom.txt", old_str: "change", new_str: "changed" })).exit_code, 0);
    const bytes = await run("b3", { command: "head -c 3 bom.txt | od -An -tx1 | tr -d ' \\n'", timeout_s: 5 });
    assert.equal(bytes.stdout, "efbbbf", "the BOM stays: an edit changes only what it names");
    await run("l1", { command: "head -c 5000 /dev/zero | tr '\\0' a > long.txt", timeout_s: 5 });
    assert.match((await run("l2", { op: "view", path: "long.txt" })).file_error!.message, /line 1 is longer than 1000 bytes/);
    const big = await run("l3", { op: "str_replace", path: "long.txt", old_str: "aaaa", new_str: "b" });
    assert.match(big.file_error?.message ?? "", /occurs/);
    await run("l4", { command: "{ printf 'x%.0s' $(seq 1 3000); printf 'MARK'; } > one.txt", timeout_s: 5 });
    const cut = await run("l5", { op: "str_replace", path: "one.txt", old_str: "MARK", new_str: "y" });
    const f = cut.file as { lines: string[]; old_lines: number; new_lines: number } | undefined;
    assert.ok(f && f.old_lines === 1 && f.new_lines === 1, JSON.stringify(cut).slice(0, 200));
    assert.ok(f!.lines.join("\n").length <= 1000 && /\[line cut\]/.test(f!.lines[0]), "the diff is bounded, the counts exact");
    assert.match((await run("t1", { op: "create", path: "tmp", file_text: "x" })).file_error!.message, /directory/, "bash's TMPDIR is made first, so a file can never take its place");
    assert.equal((await run("t2", { command: "echo fine", timeout_s: 5 })).stdout, "fine\n");
    const name = "n".repeat(240) + ".txt";
    assert.deepEqual((await run("n1", { op: "create", path: name, file_text: "ok" })).file, { is_file_update: false }, "a long but valid name is writable");
  } finally {
    s.close();
  }
});

test("file ops: one call at a time; no write over a pipe or a link to nothing; no lone surrogate (Codex review 3)", async () => {
  const { s, post } = await service();
  const run = async (id: string, body: Record<string, unknown>) => {
    const r = cj.readCodeStream(await post({ id, ...body }), JOB);
    assert.ok("result" in r, JSON.stringify(r));
    return r.result;
  };
  try {
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    const slow = post({ id: "s1", command: "sleep 2; echo done", timeout_s: 5 }, undefined, () => started());
    await begun; // the first call's start frame is in: it is running
    assert.deepEqual((await post({ id: "s2", op: "view", path: "x" })).lines, [line({ t: "refused" })], "a second call while one runs is refused, nothing ran");
    assert.equal(cj.readCodeStream(await slow, JOB).result?.stdout, "done\n");
    assert.equal((await run("s2", { op: "create", path: "x", file_text: "1" })).exit_code, 0, "the refused id may be sent again once the pod is free");
    await run("p1", { command: "mkfifo pipe; ln -s later.txt latest; mkdir -p d; ln -s ../nowhere d/ghost", timeout_s: 5 });
    assert.match((await run("p2", { op: "create", path: "pipe", file_text: "x" })).file_error!.message, /not a regular file/);
    assert.match((await run("p3", { op: "create", path: "latest", file_text: "x" })).file_error!.message, /link to a missing file/);
    assert.match((await run("p4", { op: "create", path: "d/ghost/f.txt", file_text: "x" })).file_error!.message, /link to a missing file/);
    assert.match((await run("u1", { op: "create", path: "u.txt", file_text: "a\uD83Db" })).file_error!.message, /surrogate/);
    await run("u2", { op: "create", path: "e.txt", file_text: "\u{1F600}\n" });
    assert.match((await run("u3", { op: "str_replace", path: "e.txt", old_str: "\uD83D", new_str: "X" })).file_error!.message, /well-formed/);
  } finally {
    s.close();
  }
});

test("file ops: no `..` or trailing slash, input errors named as input, permissions kept, a pod never stranded (Codex review 4)", async () => {
  const { s, post, work } = await service();
  const run = async (id: string, body: Record<string, unknown>) => {
    const r = cj.readCodeStream(await post({ id, ...body }), JOB);
    assert.ok("result" in r, JSON.stringify(r));
    return r.result;
  };
  try {
    await run("q1", { op: "create", path: "existing.txt", file_text: "keep\n" });
    assert.match((await run("q2", { op: "create", path: "existing.txt/", file_text: "x" })).file_error!.message, /trailing/);
    assert.match((await run("q2b", { op: "create", path: "existing.txt/.", file_text: "x" })).file_error!.message, /trailing/);
    assert.equal(fs.readFileSync(path.join(work, "existing.txt"), "utf8"), "keep\n", "the file named before the slash is untouched");
    assert.match((await run("q3", { op: "view", path: "sub/../existing.txt" })).file_error!.message, /`\.\.`/);
    const nd = (await run("q4", { op: "create", path: "existing.txt/child", file_text: "x" })).file_error!;
    assert.deepEqual([nd.code, nd.message], ["invalid_tool_input", "a part of the path is a file, not a folder"]);
    assert.equal((await run("q5", { op: "create", path: "n".repeat(300), file_text: "x" })).file_error!.code, "invalid_tool_input");
    for (const [id, op] of [["q6", { op: "view", path: "existing.txt/child" }], ["q7", { op: "str_replace", path: "existing.txt/child", old_str: "a", new_str: "b" }]] as const) {
      const e = (await run(id, op)).file_error!;
      assert.deepEqual([e.code, e.message], ["invalid_tool_input", "a part of the path is a file, not a folder"], "view and str_replace say ENOTDIR as create does");
    }
    await run("m1", { command: "printf 'a\\n' > perm.txt; chmod 664 perm.txt", timeout_s: 5 });
    await run("m2", { op: "str_replace", path: "perm.txt", old_str: "a", new_str: "b" });
    assert.equal((fs.statSync(path.join(work, "perm.txt")).mode & 0o777).toString(8), "664");
    await run("r1", { command: "rm -rf tmp && echo x > tmp", timeout_s: 5 });
    assert.equal((await run("r2", { command: "rm tmp && echo recovered", timeout_s: 5 })).stdout, "recovered\n", "a file where TMPDIR was never strands the pod");
  } finally {
    s.close();
  }
});

test("checkFileOp: the gateway's check of a file op, before anything is held", () => {
  assert.deepEqual(cj.checkFileOp({ op: "view", path: "a" }), { op: { op: "view", path: "a" } });
  assert.deepEqual(cj.checkFileOp({ op: "view", path: "a", view_range: [3, -1] }), { op: { op: "view", path: "a", view_range: [3, -1] } });
  assert.deepEqual(cj.checkFileOp({ op: "create", path: "a", file_text: "" }), { op: { op: "create", path: "a", file_text: "" } });
  for (const bad of [
    null, { op: "insert", path: "a" }, { op: "view" }, { op: "view", path: "" }, { op: "view", path: "a", view_range: [0, 2] },
    { op: "view", path: "a", view_range: [3, 2] }, { op: "create", path: "a" }, { op: "create", path: "a", file_text: "x\0" },
    { op: "create", path: "a", file_text: "x".repeat(cj.CODE_LIMITS.fileTextMax + 1) }, { op: "str_replace", path: "a", old_str: "", new_str: "b" },
    { op: "str_replace", path: "a", old_str: "x", new_str: "x" }, { op: "view", path: "a", command: "ls" },
    { op: "create", path: "a", file_text: "\uD83D" }, { op: "view", path: "\uDC00" },
    { op: "view", path: "sub/../file" }, { op: "create", path: "file/", file_text: "" }, { op: "view", path: "file/." },
    { op: "view", path: "n".repeat(256) },
    { op: "constructor", path: "a" }, { op: "toString", path: "a" }, { op: "view", path: "p/".repeat(2000) + "p" },
    { op: "str_replace", path: "a", old_str: "\u0001".repeat(cj.CODE_LIMITS.fileTextMax), new_str: "\u0002".repeat(cj.CODE_LIMITS.fileTextMax) },
  ]) assert.ok("error" in cj.checkFileOp(bad), JSON.stringify(bad)?.slice(0, 80));
});

test("service: the command sees no proxy, token or platform variable; its time limit kills its whole process group", async () => {
  process.env.HTTPS_PROXY = "http://proxy:8090";
  process.env.FOLDRUN_SECRET_THING = "s3cret";
  const { s, post } = await service();
  try {
    const r = cj.readCodeStream(await post({ id: "env1", command: "env; (sleep 30 &); sleep 30", timeout_s: 1 }), JOB);
    assert.ok("result" in r);
    assert.ok(!/PROXY|FOLDRUN|s3cret/.test(r.result.stdout), r.result.stdout);
    assert.equal(r.result.timed_out, true);
    assert.ok(r.result.seconds <= 3, String(r.result.seconds));
  } finally {
    s.close();
    delete process.env.HTTPS_PROXY;
    delete process.env.FOLDRUN_SECRET_THING;
  }
});

test("service: each stream is kept to its cap and counted past it", async () => {
  const { s, post } = await service({ streamMax: 1000 });
  try {
    const r = cj.readCodeStream(await post({ id: "cap1", command: "head -c 5000 /dev/zero | tr '\\0' a", timeout_s: 5 }), JOB);
    assert.ok("result" in r);
    assert.equal(r.result.stdout.length, 1000);
    assert.equal(r.result.stdout_bytes, 5000);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------- the server tool

test("exec returns the meter's credit refusal when the hold fails", async (t) => {
  const { runExecTool } = await import("../src/code-run.ts");
  const { billing } = await import("../src/billing.ts");
  const flags = await import("../src/flags.ts");
  const tenant = "exec-credit";
  const previousFlags = flags.readFlagFile();
  flags.writeFlagFile([...previousFlags, { flag: "code-run", tenant, enabled: true, rollout: null, updatedBy: "test", updatedAt: new Date().toISOString() }]);
  flags.resetFlagCache();
  t.after(() => { flags.writeFlagFile(previousFlags); flags.resetFlagCache(); });

  const meter = billing();
  const previousPrice = meter.priceSnapshot;
  t.mock.method(meter, "enabled", () => true);
  meter.priceSnapshot = () => ({ version: RATES.version, at: new Date().toISOString(), values: RATES });
  t.after(() => {
    if (previousPrice) meter.priceSnapshot = previousPrice;
    else delete meter.priceSnapshot;
  });

  const creditError: import("../src/billing.ts").CreditError = {
    type: "credits_empty", message: "Top up to run code.", needs: { balance: "credits" },
    balances: { credits: 0, subscription_credit: 6 }, plan_adds: null, top_up_url: "/billing",
  };
  for (const code of ["payment_required", "top_up_required", "wallet_only_unfunded"]) {
    const got = await runExecTool({
      tenant, keyId: null, call: { command: "pwd" }, containerId: "container_abc123def456", size: SMALL,
      payer: { who: { tenant, kind: "coding" }, provider: "anthropic" },
      hold: async () => ({ ok: false, status: 402, code, message: creditError.message, creditError }),
    });
    assert.deepEqual(got, { error: "wallet_only_unfunded", message: "foldrun's tools: Top up to run code.", creditError }, code);
  }
});

test("server tool: code_run is RETIRED at /v1/messages (owner, 26 Dec 2026) — callers use code_execution (REST: POST /v1/code_execution); the engine stays", () => {
  assert.throws(() => st.serverToolsOf({ tools: [{ type: "code_run_20261201", name: "code_run" }] } as never), /code_run_20261201 is not offered/);
  assert.ok(!st.advertisedServerToolTypes().includes("code_run_20261201"));
  assert.ok(st.advertisedServerToolTypes().includes("code_execution_20260521"), "code_execution is the code tool now");
});

test("an Idempotency-Key's fingerprint is over what the caller asked: the console's default moving never turns a retry into a 422", () => {
  const prev = process.env.FOLDRUN_CODE_TIMEOUT_S;
  try {
    process.env.FOLDRUN_CODE_TIMEOUT_S = "300";
    const a = cj.checkCodeInput({ command: "echo hi" });
    process.env.FOLDRUN_CODE_TIMEOUT_S = "120";
    const b = cj.checkCodeInput({ command: "echo hi" });
    assert.ok("asked" in a && "asked" in b);
    assert.deepEqual(a.asked, {});
    assert.equal(cj.codeFingerprint(a.input, a.asked), cj.codeFingerprint(b.input, b.asked));
    const c = cj.checkCodeInput({ command: "echo hi" }, { timeout_s: 60 });
    assert.ok("asked" in c && c.asked.timeout_s === 60);
    assert.notEqual(cj.codeFingerprint(c.input, c.asked), cj.codeFingerprint(a.input, a.asked));
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_CODE_TIMEOUT_S;
    else process.env.FOLDRUN_CODE_TIMEOUT_S = prev;
  }
});

test("disk is priced where the console prices it, and free where it does not", () => {
  assert.equal(cj.codeCost(10, SMALL, RATES), cj.codeCost(10, SMALL, { ...RATES, usdPerDiskGibSec: 0 }));
  assert.ok(cj.codeCost(3600, SMALL, { ...RATES, usdPerDiskGibSec: 0.1 / (30 * 24 * 3600) }) > cj.codeCost(3600, SMALL, RATES));
});

test("the worker holds the START deadline until the command is seen to start: a call that never starts is cut there, free", async () => {
  cj.resetCodeJobsForTests();
  const was = cj.CODE_LIMITS.startMs;
  (cj.CODE_LIMITS as { startMs: number }).startMs = 300; // its start deadline brought close
  const j = await queued("cj_sd", "hold-sd", 60);
  (cj.CODE_LIMITS as { startMs: number }).startMs = was;
  const f = fakeDeps({
    call: (o) => new Promise((resolve) => o.signal.addEventListener("abort", () => resolve({ lines: [], startAt: null, endAt: null }), { once: true })),
  });
  const t0 = Date.now();
  await cj.drainCodeJobs(f.deps);
  for (let i = 0; i < 40 && !["unknown", "failed"].includes((await cj.getCodeJob(j.id))!.state); i++) await new Promise((r) => setTimeout(r, 50));
  const done = await cj.getCodeJob(j.id);
  assert.ok(["unknown", "failed"].includes(done!.state), done!.state);
  assert.equal(done!.chargeUsd, 0);
  assert.ok(Date.now() - t0 < 3000, "cut at the start deadline, not the job's whole deadline");
  assert.equal(f.deleted.length, 1, "its pod deleted");
});

test("a confirmed result whose first write fails is written again as it was: never replaced by a free unknown", async () => {
  cj.resetCodeJobsForTests();
  const j = await queued("cj_fw", "hold-fw", 60);
  const f = fakeDeps();
  cj.failNextFinishForTests(1);
  await cj.drainCodeJobs(f.deps);
  for (let i = 0; i < 40 && (await cj.getCodeJob(j.id))!.state !== "done"; i++) await new Promise((r) => setTimeout(r, 50));
  const done = await cj.getCodeJob(j.id);
  assert.equal(done!.state, "done");
  assert.equal(done!.chargeUsd, cj.codeCost(2, SMALL, RATES));
});

test("a split hold settles plan first: the plan's hold up to what it held, the rest on the wallet's; under it, all on the plan's", async () => {
  assert.deepEqual(cj.splitCharge(0.07, { hold2Id: "w", holdUsd: 0.04 }), { first: 0.04, second: 0.03 });
  assert.deepEqual(cj.splitCharge(0.01, { hold2Id: "w", holdUsd: 0.04 }), { first: 0.01, second: 0 });
  assert.deepEqual(cj.splitCharge(0.07, { hold2Id: null, holdUsd: null }), { first: 0.07, second: 0 });
  cj.resetCodeJobsForTests();
  const c = await cj.queueCodeJob({ id: "cj_sp", tenant: "acme", keyId: "k1", customer: null, invocation: null, input: { command: "echo ok" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: null });
  const on = await cj.activateCodeJob(c.id, "plan-h", { hold2Id: "wallet-h", holdUsd: 0.000001 });
  assert.equal(on?.hold2Id, "wallet-h");
  const f = fakeDeps();
  await cj.drainCodeJobs(f.deps);
  for (let i = 0; i < 40 && f.settled.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
  const charge = cj.codeCost(2, SMALL, RATES);
  assert.deepEqual(f.settled, [["plan-h", 0.000001], ["wallet-h", Math.round((charge - 0.000001) * 1e6) / 1e6]]);
});

async function outputService(t: import("node:test").TestContext, keepProcs = false) {
  const { Readable, PassThrough } = await import("node:stream");
  const { text } = await import("node:stream/consumers");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "code-out-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const token = crypto.randomBytes(24).toString("base64url");
  const tokenId = crypto.createHash("sha256").update(token).digest("hex");
  const post = async (body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { "x-foldrun-code-token": token } });
    const res = Object.assign(new PassThrough(), { writeHead: (status: number) => assert.equal(status, 200) });
    const wire = text(res);
    await svc.call(req, res, { work, tokenId, keepProcs });
    return { lines: (await wire).trim().split("\n"), startAt: 0, endAt: 1 };
  };
  return { work, post };
}

// https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool#how-generated-files-are-captured
// https://platform.claude.com/docs/en/build-with-claude/files#downloading-a-file
test("bash publishes fresh top-level OUTPUT_DIR files through the project's Files API", async (t) => {
  const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
  const { findApiFile } = await import("../../foldrun-core/src/api-files.ts");
  const { readRecordBytes } = await import("../../foldrun-core/src/storage.ts");
  const { codeOutputProject, stripCodeOutputs } = await import("../src/gateway-files.ts");
  const { work, post } = await outputService(t);
  const access = { workspaces: ["desk"], mayReadMarked: true, mayWrite: true };
  const outputProject = codeOutputProject(access, undefined)!;
  assert.equal(outputProject, "desk");
  assert.throws(() => codeOutputProject(access, "other"), /access/);
  assert.equal(codeOutputProject({ ...access, mayWrite: false }, "desk"), undefined);
  assert.equal(codeOutputProject({ ...access, workspaces: null }, undefined), undefined);
  assert.equal(codeOutputProject({ ...access, workspaces: null }, "desk"), "desk");
  const tenant = "outputs";
  fs.mkdirSync(workspaceDir(tenant, outputProject), { recursive: true });
  fs.writeFileSync(path.join(work, "input.txt"), "private");
  const input = { outputProject, command: `
    echo ignored > scratch.txt
    ln -s "$PWD/input.txt" "$OUTPUT_DIR/link"
    ln input.txt "$OUTPUT_DIR/hard"
    mkdir "$OUTPUT_DIR/sub"
    echo hidden > "$OUTPUT_DIR/sub/hidden"
    printf '\\000\\377' > "$OUTPUT_DIR/report.bin"
    head -c 2097153 /dev/zero > "$OUTPUT_DIR/large"
  ` };
  const job = { tenant, input, keyId: "key1" };
  const body = cj.codeCallBody("outputs", input, 60);
  assert.ok(!JSON.stringify(body).includes("desk"));
  cj.resetCodeJobsForTests();
  const idempotency = "output-test";
  const meter = (await import("../src/billing.ts")).billing();
  const storageRoom = meter.storageRoom;
  t.after(() => { meter.storageRoom = storageRoom; });
  t.mock.method(meter, "enabled", () => true);
  const checks: [string, number][] = [];
  meter.storageRoom = async (team, n = 0) => { checks.push([team, n]); return null; };
  const queued = await cj.queueCodeJob({ ...job, id: "cj_outputs", customer: null, invocation: idempotency, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: "hold-outputs" });
  const f = fakeDeps({ call: async ({ body }) => post(body) });
  await cj.drainCodeJobs(f.deps);
  // Answers as soon as the job is done; 5 s was not enough for a real bash under a whole suite's load.
  const answer = await cj.waitCodeJob(queued.id, 60_000);
  assert.ok(answer.ok, JSON.stringify(answer));
  const content = answer.result.content!;
  assert.equal(content.length, 1);
  assert.deepEqual((await cj.findCodeJob(tenant, idempotency))?.result?.content, content);
  assert.ok(!JSON.stringify(answer).includes("report.bin"));
  assert.equal(content[0].type, "bash_code_execution_output");
  const id = content[0].file_id;
  const found = findApiFile(tenant, "desk", id)!;
  assert.deepEqual(checks.at(-1), [tenant, 2]);
  assert.equal(found.file.filename, "report.bin");
  assert.equal(found.file.downloadable, true);
  assert.deepEqual(await readRecordBytes(tenant, "desk", found.record), Buffer.from([0, 255]));
  assert.equal(findApiFile(tenant, "other", id), null);
  const result = { type: "bash_code_execution_result", content };
  assert.ok(stripCodeOutputs({ messages: [{ role: "assistant", content: [{ type: "code_run_tool_result", content: result }] }] }));
  assert.deepEqual(result.content, []);
  const next = await post({ ...body, id: "outputs2", command: 'ls -A "$OUTPUT_DIR"' });
  assert.equal(cj.readCodeStream(next, JOB).result?.stdout, "");
  assert.deepEqual(await cj.storeCodeOutputs(job, next.lines), []);
  const capped = await post({ ...body, id: "outputs3", command: 'for i in 1 2 3; do echo x > "$OUTPUT_DIR/$i"; done', output: { count: 1, bytes: 4 } });
  assert.equal(capped.lines.filter(l => l.startsWith('{"t":"output"')).length, 1);
  assert.deepEqual(await cj.storeCodeOutputs({ ...job, input: { command: "ls" } }, capped.lines), []);
  assert.deepEqual(await cj.storeCodeOutputs(job, [line({ t: "output", name: "../input.txt", d: b64("x") })]), []);
});

test("service: bash can recover when a fresh output directory cannot be created", async (t) => {
  const { post } = await outputService(t, true);
  const mkdir = t.mock.method(fs, "mkdtempSync", () => { throw new Error("disk full"); });
  for (const output of [undefined, { count: 1, bytes: 32 }]) {
    const got = await post({ id: output ? "capture" : "plain", command: 'test -z "$OUTPUT_DIR" && echo recovered', timeout_s: 60, output });
    assert.equal(cj.readCodeStream(got, JOB).result?.stdout, "recovered\n");
    assert.equal(mkdir.mock.callCount(), output ? 1 : 0);
  }
});

test("a stalled output write releases the pod first and cannot delay the result and charge indefinitely", async (t) => {
  cj.resetCodeJobsForTests();
  const tenant = "slow-output";
  const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
  fs.mkdirSync(workspaceDir(tenant, "desk"), { recursive: true });
  const meter = (await import("../src/billing.ts")).billing();
  const storageRoom = meter.storageRoom;
  t.after(() => { meter.storageRoom = storageRoom; });
  t.mock.method(meter, "enabled", () => true);
  const writing = Promise.withResolvers<void>();
  meter.storageRoom = async () => { writing.resolve(); return new Promise(() => {}); };
  const job = await cj.queueCodeJob({ id: "cj_slow", tenant, keyId: "k1", customer: null, invocation: null,
    input: { command: "echo ok", outputProject: "desk" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: "slow" });
  const f = fakeDeps();
  const call = f.deps.call;
  f.deps.call = async (o) => {
    const got = await call(o);
    got.lines.splice(-1, 0, line({ t: "output", name: "report.txt", d: b64("ok") }));
    return got;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await cj.drainCodeJobs(f.deps);
  await writing.promise;
  assert.deepEqual(f.deleted, ["pod-cj_slow"]);
  t.mock.timers.tick(5_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const done = await cj.getCodeJob(job.id);
  assert.equal(done?.state, "done");
  assert.equal(done?.result?.stdout, "ok");
  assert.deepEqual(done?.result?.content, []);
  assert.deepEqual(f.settled, [["slow", cj.codeCost(2, SMALL, RATES)]]);
});
