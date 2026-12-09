// Run pods grow vertically (src/run-grow.ts): start small, raise the memory
// request in place as the sandbox uses more, lower it after a quiet spell.
//
//   node --test tests/run-grow.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  FIRST_ANSWER_MS, MemoryPoller, POLL_MS, RunGrower, QUIET_MS, START_ANNOTATION, bytesQuantity, growsFrom, metricsBytes, parseResizeLine,
  BLIND_MS, quantityBytes, recordEnd, resizeOutcome, resumeGrower, startRequest, targetBytes, withGrow,
} from "../src/run-grow.ts";
import { SHIM, runPodManifest } from "../src/run-k8s.ts";
import { podGiB, podSoldGiB, roomTaken, type PodLike } from "../src/pod-room.ts";
import { RUN_LABEL } from "../../foldrun-core/src/run-container.ts";
import { ACCOUNT_LABEL } from "../src/search-k8s.ts";
import "./gvisor-env.ts";

const MiB = 2 ** 20;
const GiB = 2 ** 30;

test("start request: only with grow on, and only below the limit", () => {
  assert.equal(startRequest("6Gi", {}), null);
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1" }), "2Gi");
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "512Mi" }), "512Mi");
  // A small step's 1Gi limit is below the start: nothing to grow, it reserves its limit as before.
  assert.equal(startRequest("1Gi", { FOLDRUN_RUNNER_GROW: "1" }), null);
  assert.equal(startRequest("2Gi", { FOLDRUN_RUNNER_GROW: "1" }), null);
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "lots" }), null);
  // Not quantities Kubernetes takes as bytes (Codex): the pod reserves its limit instead of failing.
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "2g" }), null);
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "2048m" }), null);
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "2G" }), "2G");
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "512K" }), null);
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "2000000k" }), "2000000k");
});

test("target: the reading with a quarter's headroom and a step, in steps, between start and limit", () => {
  assert.equal(targetBytes(0, GiB, 6 * GiB), GiB);
  assert.equal(targetBytes(900 * MiB, GiB, 6 * GiB), 1536 * MiB); // 1125 MiB -> 1280 + 256
  assert.equal(targetBytes(2 * GiB, GiB, 6 * GiB), 2816 * MiB); // 2560 + 256
  assert.equal(targetBytes(10 * GiB, GiB, 6 * GiB), 6 * GiB);
  assert.equal(quantityBytes("1536Mi"), 1536 * MiB);
  assert.equal(bytesQuantity(1536 * MiB), "1536Mi");
});

type Manifest = {
  metadata: { annotations: Record<string, string> };
  spec: { containers: { command: string[]; resources: { requests: Record<string, string>; limits: Record<string, string> }; resizePolicy?: { resourceName: string; restartPolicy: string }[] }[] };
};

test("the pod: grow off reserves its limit as before; grow on starts small with the same limits", () => {
  const off = withGrow(runPodManifest("p", "img"), {}) as Manifest;
  assert.equal(off.spec.containers[0]!.resources.requests.memory, undefined);
  assert.equal(off.spec.containers[0]!.resizePolicy, undefined);
  assert.equal(off.metadata.annotations[START_ANNOTATION], undefined);
  assert.equal(growsFrom(off), false);
  const env = { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "1Gi" };
  const on = withGrow(runPodManifest("p", "img", "r", undefined, undefined, undefined, undefined, undefined, { cpus: "3", memory: "6Gi" }), env) as Manifest;
  const c = on.spec.containers[0]!;
  assert.equal(c.resources.requests.memory, "1Gi");
  assert.equal(c.resources.limits.memory, "6Gi");
  assert.equal(c.resources.limits.cpu, "3");
  assert.equal(c.resources.requests.cpu, "250m");
  assert.deepEqual(c.resizePolicy, [{ resourceName: "cpu", restartPolicy: "NotRequired" }, { resourceName: "memory", restartPolicy: "NotRequired" }]);
  assert.equal(on.metadata.annotations[START_ANNOTATION], "1Gi");
  assert.equal(on.metadata.annotations["karpenter.sh/do-not-disrupt"], "true");
  assert.equal(c.command[2], SHIM, "the pod's own program is unchanged");
  assert.equal(growsFrom(on), true);
  // runPodManifest alone (warm and janitor pods) never grows, grow on or not (Codex).
  const was = process.env.FOLDRUN_RUNNER_GROW;
  process.env.FOLDRUN_RUNNER_GROW = "1";
  try {
    assert.equal((runPodManifest("p", "img") as Manifest).spec.containers[0]!.resources.requests.memory, undefined);
  } finally {
    if (was === undefined) delete process.env.FOLDRUN_RUNNER_GROW;
    else process.env.FOLDRUN_RUNNER_GROW = was;
  }
});

test("every cap counts the memory limit, not the smaller reservation", () => {
  const grown: PodLike = {
    metadata: { labels: { [RUN_LABEL]: "r", [ACCOUNT_LABEL]: "acme" }, annotations: { [START_ANNOTATION]: "1Gi" } },
    status: { phase: "Running" },
    spec: { containers: [{ resources: { requests: { memory: "1Gi" }, limits: { memory: "6Gi" } } }] },
  };
  assert.equal(podGiB(grown), 1);
  assert.equal(podSoldGiB(grown), 6);
  const t = roomTaken([grown], "acme", null, "r");
  // The namespace budget too: a pod grows to its limit without asking the gate again (Codex).
  assert.equal(t.usedGiB, 6);
  assert.equal(t.accountGiB, 6);
  assert.equal(t.runGiB, 6);
  // A pod that does not grow (an account's browser pod) still counts its reservation.
  const browser: PodLike = { metadata: { labels: {} }, status: { phase: "Running" }, spec: { containers: [{ resources: { requests: { memory: "512Mi" }, limits: { memory: "3Gi" } } }] } };
  assert.equal(roomTaken([browser], "acme").usedGiB, 0.5);
});

test("resize status: held, refused, done", () => {
  const line = (gen: string, obs: string, pend: string, prog: string, alloc: string) => [gen, obs, pend, prog, alloc].join("|#|");
  const held = parseResizeLine(line("3", "3", "3/Deferred/Node didn't have enough resource: memory", "", "1Gi"))!;
  assert.deepEqual(resizeOutcome(held, 2 * GiB), { kind: "waiting", reason: "Deferred", message: "Node didn't have enough resource: memory" });
  const err = parseResizeLine(line("3", "3", "", "3/Error/runtime said no", "1Gi"))!;
  assert.deepEqual(resizeOutcome(err, 2 * GiB), { kind: "error", message: "runtime said no" });
  assert.deepEqual(resizeOutcome(parseResizeLine(line("3", "2", "", "", "1Gi"))!, 2 * GiB), { kind: "unknown" });
  assert.deepEqual(resizeOutcome(parseResizeLine(line("3", "3", "", "", "2Gi"))!, 2 * GiB), { kind: "done" });
  assert.equal(parseResizeLine("not|#|five"), null);
});

/** A grower over a fake cluster: kubectl calls recorded, a watch that prints what the test says, timers by hand. */
function rig(pod: object = growingPod()) {
  const calls: string[][] = [];
  const said: string[] = [];
  const watches: (EventEmitter & { stdout: EventEmitter; kill: () => void; killed: boolean })[] = [];
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const clock = { t: 0 };
  let gen = 1;
  const g = new RunGrower("ns", "pod-1", {
    now: () => clock.t,
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") return { status: 0, out: JSON.stringify(pod) };
      return { status: 0, out: `gen<${++gen}>gen` }; // the pod's generation after the patch
    },
    watch: () => {
      const w = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), killed: false, kill() { w.killed = true; w.emit("close"); } });
      watches.push(w);
      return w as never;
    },
    say: (l) => said.push(l),
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
  });
  const print = (gen: number, pend: string, alloc: string) => watches.at(-1)!.stdout.emit("data", Buffer.from(`${gen}|#|${gen}|#|${pend ? `${gen}/${pend}` : ""}|#||#|${alloc}\n`));
  const patches = () => calls.filter((c) => c[0] === "patch").map(patchedMemory);
  return { g, calls, said, watches, timers, print, patches, clock };
}

/** A watch that closes when killed, as kubectl does. */
function fakeWatch() {
  const w = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() { w.emit("close"); } });
  return w;
}

/** The memory request a `kubectl patch … -p <json>` call asks for. */
function patchedMemory(c: string[]): string {
  return JSON.parse(c[c.indexOf("-p") + 1]!).spec.containers[0].resources.requests.memory;
}

function growingPod(request = "1Gi") {
  return {
    metadata: { annotations: { [START_ANNOTATION]: "1Gi" } },
    spec: { containers: [{ name: "runner", resources: { requests: { memory: request }, limits: { memory: "6Gi" } }, resizePolicy: [{ resourceName: "memory", restartPolicy: "NotRequired" }] }] },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test("a reading above the reservation raises it at once, through the resize subresource", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi"]);
  assert.ok(r.calls.find((c) => c[0] === "patch")!.includes("--subresource"));
  r.print(2, "", "2816Mi");
  await tick();
  assert.match(r.said.join("\n"), /grew — 2\.75 GiB reserved \(its ceiling 6 GiB\)/);
  r.g.stop();
});

test("a held raise is said once, the run keeps running, and the later grant is said too", async () => {
  const r = rig();
  await r.g.report(3 * GiB);
  await tick();
  r.print(2, "Deferred/Node didn't have enough resource: memory", "1Gi");
  r.print(2, "Deferred/Node didn't have enough resource: memory", "1Gi");
  await tick();
  assert.equal(r.said.filter((l) => /this machine has no room yet/.test(l)).length, 1);
  assert.match(r.said[0]!, /asked to reserve 4 GiB .*keeps running with 1 GiB reserved, up to its ceiling of 6 GiB, and gets it when room frees/);
  // Followed in the background: the kubelet applies it once room frees.
  r.print(2, "", "4096Mi");
  await tick();
  assert.match(r.said.at(-1)!, /this machine had room — 4 GiB reserved now/);
  r.g.stop();
});

test("an infeasible raise says the machine cannot, and promises nothing", async () => {
  const r = rig();
  await r.g.report(3 * GiB);
  await tick();
  r.print(2, "Infeasible/Node didn't have enough capacity: memory", "2Gi");
  await tick();
  assert.match(r.said[0]!, /this machine cannot reserve 4 GiB .*keeps running with 2 GiB reserved, up to its ceiling of 6 GiB$/);
  r.g.stop();
});

test("a failed first read is asked again on the next reading", async () => {
  let fail = true;
  const calls: string[][] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") return fail ? { status: 1, out: "connection refused" } : { status: 0, out: JSON.stringify(growingPod()) };
      return { status: 0, out: "" };
    },
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  await g.report(2 * GiB);
  fail = false;
  await g.report(2 * GiB);
  await tick();
  assert.equal(calls.filter((c) => c[0] === "get").length, 2);
  assert.equal(calls.filter((c) => c[0] === "patch").length, 1);
  g.stop();
});

test("a re-attached pod already grown to its limit can still be lowered", async () => {
  const r = rig(growingPod("6Gi"));
  await r.g.report(100 * MiB);
  r.clock.t += QUIET_MS;
  await r.g.report(100 * MiB);
  await tick();
  assert.deepEqual(r.patches(), ["1Gi"]); // the floor, as the pod says it
  r.g.stop();
});

test("a lower reading lowers only after a quiet spell of low readings; a higher one or a missed read starts it over", async () => {
  const r = rig(growingPod("4096Mi"));
  await r.g.report(500 * MiB);
  r.clock.t += QUIET_MS - 1;
  await r.g.report(500 * MiB);
  assert.deepEqual(r.patches(), [], "not quiet long enough");
  await r.g.report(3 * GiB); // back up: 4096Mi already covers it, and the quiet spell starts over
  r.clock.t += QUIET_MS;
  await r.g.report(500 * MiB);
  assert.deepEqual(r.patches(), []);
  r.clock.t += QUIET_MS / 2;
  r.g.missed(); // a read that failed: no evidence it stayed quiet (Codex)
  r.clock.t += QUIET_MS / 2;
  await r.g.report(500 * MiB);
  assert.deepEqual(r.patches(), []);
  r.clock.t += QUIET_MS;
  await r.g.report(500 * MiB);
  await tick();
  assert.deepEqual(r.patches(), ["1Gi"]); // the floor, as the pod says it
  r.g.stop();
});

test("readings while a resize is asked are folded into the newest target", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await r.g.report(3 * GiB);
  await r.g.report(4 * GiB);
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi"]);
  r.print(2, "", "2816Mi");
  await tick();
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi", "5376Mi"]);
  r.g.stop();
});

test("a pod made before grow (no resizePolicy, request = limit) is left alone", async () => {
  const r = rig({ metadata: {}, spec: { containers: [{ name: "runner", resources: { limits: { memory: "6Gi" }, requests: { memory: "6Gi" } } }] } });
  await r.g.report(5 * GiB);
  await r.g.report(100 * MiB);
  await tick();
  assert.deepEqual(r.patches(), []);
  assert.equal(r.calls.filter((c) => c[0] === "get").length, 1);
});

test("after stop nothing more is asked", async () => {
  const r = rig();
  r.g.stop();
  await r.g.report(5 * GiB);
  await tick();
  assert.deepEqual(r.calls, []);
});

test("review: readings that come before the pod is read cost one lookup, and the newest decides", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const calls: string[][] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") {
        await gate;
        return { status: 0, out: JSON.stringify(growingPod()) };
      }
      return { status: 0, out: "gen<2>gen" };
    },
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  const all = [];
  for (let i = 1; i <= 50; i++) all.push(g.report(i * 64 * MiB));
  release();
  await Promise.all(all);
  await tick();
  assert.equal(calls.filter((c) => c[0] === "get").length, 1);
  const patches = calls.filter((c) => c[0] === "patch").map(patchedMemory);
  assert.deepEqual(patches, [bytesQuantity(targetBytes(50 * 64 * MiB, GiB, 6 * GiB))]);
  g.stop();
});

test("review: the lookup reads stdout alone, and an unreadable answer is asked again", async () => {
  let n = 0;
  const calls: { args: string[]; opts?: { stdoutOnly?: boolean } }[] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args, _i, _t, opts) => {
      calls.push({ args, opts });
      if (args[0] === "get") return { status: 0, out: n++ === 0 ? "Warning: something\n{" : JSON.stringify(growingPod()) };
      return { status: 0, out: "gen<2>gen" };
    },
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  await g.report(2 * GiB);
  await g.report(2 * GiB);
  await tick();
  const gets = calls.filter((c) => c.args[0] === "get");
  assert.equal(gets.length, 2);
  assert.ok(gets.every((c) => c.opts?.stdoutOnly === true));
  assert.equal(calls.filter((c) => c.args[0] === "patch").length, 1);
  g.stop();
});

test("review: the ceiling is sent as the pod's own quantity (3G is not 2862Mi)", async () => {
  const pod = growingPod();
  pod.spec.containers[0]!.resources.limits.memory = "3G";
  const r = rig(pod);
  await r.g.report(10 * GiB);
  await tick();
  assert.deepEqual(r.patches(), ["3G"]);
  r.g.stop();
});

test("review: a pod whose CPU request is its limit does not grow (its QoS could not stay)", () => {
  const p = withGrow(runPodManifest("p", "img", "r", undefined, undefined, undefined, undefined, undefined, { cpus: "0.25", memory: "6Gi" }), { FOLDRUN_RUNNER_GROW: "1" }) as Manifest;
  assert.equal(p.spec.containers[0]!.resources.requests.cpu, "250m"); // 250m = 0.25: request equals limit
  assert.equal(p.spec.containers[0]!.resources.requests.memory, undefined);
  assert.equal(p.spec.containers[0]!.resizePolicy, undefined);
});

test("review: a reading back at the floor while a raise is in flight still lowers it later", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const calls: string[][] = [];
  const watches: { stdout: EventEmitter }[] = [];
  const clock = { t: 0 };
  const g = new RunGrower("ns", "p", {
    now: () => clock.t,
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") return { status: 0, out: JSON.stringify(growingPod()) };
      await gate;
      return { status: 0, out: "gen<2>gen" };
    },
    watch: () => {
      const w = fakeWatch();
      watches.push(w);
      return w as never;
    },
    say: () => {},
  });
  await g.report(3 * GiB);
  await g.report(100 * MiB); // back to the floor while the raise's patch is still out: counted as low
  release();
  await tick();
  watches.at(-1)!.stdout.emit("data", Buffer.from("2|#|2|#||#||#|4096Mi\n"));
  await tick();
  clock.t += QUIET_MS;
  await g.report(100 * MiB);
  await tick();
  const patches = calls.filter((c) => c[0] === "patch").map(patchedMemory);
  assert.deepEqual(patches, ["4096Mi", "1Gi"]);
  g.stop();
});

test("review: a step that ends while the pod is being read asks nothing after", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const calls: string[][] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") {
        await gate;
        return { status: 0, out: JSON.stringify(growingPod()) };
      }
      return { status: 0, out: "gen<2>gen" };
    },
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  const p = g.report(3 * GiB);
  g.stop();
  release();
  await p;
  await tick();
  assert.equal(calls.filter((c) => c[0] === "patch").length, 0);
});

test("review: a condition from an earlier generation answers nothing for this resize", () => {
  const line = (gen: number, obs: number, pend: string) => parseResizeLine(`${gen}|#|${obs}|#|${pend}|#||#|1Gi`)!;
  // Patched to generation 4; the kubelet's status still describes generation 3's Deferred.
  assert.deepEqual(resizeOutcome(line(4, 3, "3/Deferred/old"), 2 * GiB, 4), { kind: "unknown" });
  assert.deepEqual(resizeOutcome(line(3, 3, "3/Deferred/old"), 2 * GiB, 4), { kind: "unknown" });
  assert.deepEqual(resizeOutcome(line(4, 4, "4/Deferred/new"), 2 * GiB, 4), { kind: "waiting", reason: "Deferred", message: "new" });
});

test("pod metrics: the runner's memory, summed; a figure that does not read is no reading", () => {
  assert.equal(metricsBytes({ containers: [{ name: "runner", usage: { memory: "1548772Ki" } }] }), 1548772 * 1024);
  assert.equal(metricsBytes({ containers: [{ name: "runner", usage: { memory: "x" } }] }), null);
  assert.equal(metricsBytes({ containers: [] }), null);
});

test("the poller reads only while a pod grows, one list for all, and backs off when the read fails", async () => {
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const reads: string[] = [];
  let answer: { status: number | null; out: string } = { status: 0, out: "" };
  const logs: string[] = [];
  const p = new MemoryPoller("ns", { now: () => Date.parse("2026-12-09T05:43:00Z"),
    read: async (ns) => (reads.push(ns), answer),
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => ((t as { live: boolean }).live = false),
    log: (l) => logs.push(l),
  });
  const seen: Record<string, number[]> = { a: [], b: [] };
  const missed: string[] = [];
  const fake = (name: string, grows: boolean | null = true) =>
    ({ report: async (b: number) => void seen[name]!.push(b), grows: () => grows, stop: () => {}, missed: () => missed.push(name) }) as unknown as RunGrower;
  const offA = p.add("a", fake("a"));
  p.add("b", fake("b"));
  assert.equal(timers.length, 1, "one read loop for both");
  answer = { status: 0, out: JSON.stringify({ items: [{ metadata: { name: "a" }, timestamp: "2026-12-09T05:42:01Z", containers: [{ name: "runner", usage: { memory: "1Gi" } }] }, { metadata: { name: "zz" }, timestamp: "2026-12-09T05:42:01Z", containers: [{ name: "runner", usage: { memory: "1Gi" } }] }] }) };
  await p.tick();
  assert.deepEqual(seen.a, [GiB]);
  assert.deepEqual(seen.b, []);
  assert.deepEqual(missed, ["b"], "a pod the list left out is told so");
  assert.equal(timers.at(-1)!.ms, POLL_MS);
  answer = { status: 1, out: "Error from server (ServiceUnavailable)" };
  await p.tick();
  await p.tick();
  assert.equal(timers.at(-1)!.ms, POLL_MS * 4);
  assert.equal(logs.length, 1, "said once while it keeps failing");
  offA();
  assert.equal(p.size, 1);
  // A grower that learned its pod does not grow leaves the read; with none left, nothing is asked.
  p.add("c", fake("b", false));
  answer = { status: 0, out: JSON.stringify({ items: [] }) };
  await p.tick();
  assert.equal(p.size, 1);
});

test("an idle worker reads nothing: the last pod's stop ends the loop", () => {
  const timers: { live: boolean }[] = [];
  const p = new MemoryPoller("ns", { now: () => Date.parse("2026-12-09T05:43:00Z"),
    read: async () => ({ status: 0, out: "{}" }),
    setTimer: () => {
      const t = { live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => ((t as { live: boolean }).live = false),
  });
  const off = p.add("a", { report: async () => {}, grows: () => true, stop: () => {}, missed: () => {} } as unknown as RunGrower);
  off();
  assert.equal(timers[0]!.live, false);
  assert.equal(p.size, 0);
});

test("review: a pod added while a read is out starts no second loop", async () => {
  let release!: (v: { status: number; out: string }) => void;
  const timers: { fn: () => void; ms: number }[] = [];
  let reads = 0;
  const p = new MemoryPoller("ns", { now: () => Date.parse("2026-12-09T05:43:00Z"),
    read: () => (reads++, new Promise((r) => (release = r))),
    setTimer: (fn, ms) => (timers.push({ fn, ms }), {}),
    clearTimer: () => {},
  });
  const fake = { report: async () => {}, grows: () => true, stop: () => {}, missed: () => {} } as unknown as RunGrower;
  const off = p.add("a", fake);
  const t = p.tick(); // the read is out
  off(); // the last pod goes
  p.add("b", fake); // a new one comes while the read is still out
  assert.equal(timers.length, 1, "no new loop while the read is out");
  release({ status: 0, out: JSON.stringify({ items: [] }) });
  await t;
  assert.equal(timers.length, 2, "the read in flight schedules the one next read");
  assert.equal(reads, 1);
});

test("review: the same metrics sample served twice is one reading, and the quiet spell is measured by sample time", async () => {
  const timers: { fn: () => void; ms: number }[] = [];
  let out = "";
  const p = new MemoryPoller("ns", { now: () => Date.parse("2026-12-09T05:43:00Z"), read: async () => ({ status: 0, out }), setTimer: (fn, ms) => (timers.push({ fn, ms }), {}), clearTimer: () => {} });
  const got: [number, number][] = [];
  const missed: number[] = [];
  p.add("a", { report: async (b: number, at: number) => void got.push([b, at]), grows: () => true, stop: () => {}, missed: () => missed.push(1) } as unknown as RunGrower);
  const sample = (ts: string) => JSON.stringify({ items: [{ metadata: { name: "a" }, timestamp: ts, containers: [{ name: "runner", usage: { memory: "1Gi" } }] }] });
  out = sample("2026-12-09T05:42:01Z");
  await p.tick();
  await p.tick(); // served again: no new reading, and not a miss
  out = sample("2026-12-09T05:42:32Z");
  await p.tick();
  assert.deepEqual(got.map((g) => g[1]), [Date.parse("2026-12-09T05:42:01Z"), Date.parse("2026-12-09T05:42:32Z")]);
  assert.equal(missed.length, 0);
  // The grower lowers on sample time: two samples QUIET_MS apart, whatever the worker's clock says.
  const r = rig(growingPod("4096Mi"));
  await r.g.report(500 * MiB, 1_000);
  r.clock.t += 10 * QUIET_MS;
  await r.g.report(500 * MiB, 1_000 + QUIET_MS - 1);
  assert.deepEqual(r.patches(), []);
  await r.g.report(500 * MiB, 1_000 + QUIET_MS);
  await tick();
  assert.deepEqual(r.patches(), ["1Gi"]);
  r.g.stop();
});

test("review: a resize with no answer within the first minute does not block the next", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi"]);
  await r.g.report(4 * GiB); // folded into next while the first is unanswered
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi"]);
  r.timers.find((t) => t.ms === FIRST_ANSWER_MS)!.fn(); // no answer in time
  await tick();
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi", "5376Mi"]);
  r.g.stop();
});

test("review: a condition kept from an earlier resize, with the pod already at this generation, answers nothing", () => {
  const line = (pend: string, prog: string) => parseResizeLine(`5|#|5|#|${pend}|#|${prog}|#|1Gi`)!;
  assert.deepEqual(resizeOutcome(line("4/Deferred/old", ""), 2 * GiB, 5), { kind: "unknown" });
  assert.deepEqual(resizeOutcome(line("", "4/Error/old"), 2 * GiB, 5), { kind: "unknown" });
  assert.deepEqual(resizeOutcome(line("5/Infeasible/new", ""), 2 * GiB, 5), { kind: "waiting", reason: "Infeasible", message: "new" });
  // A kubelet that does not stamp conditions: the pod's generation decides.
  assert.deepEqual(resizeOutcome(line("/Deferred/x", ""), 2 * GiB, 5), { kind: "waiting", reason: "Deferred", message: "x" });
});

test("review: a re-attached worker follows a resize its predecessor asked, without asking again", async () => {
  const pod = { ...growingPod("3Gi"), metadata: { annotations: { [START_ANNOTATION]: "1Gi" }, generation: 7 }, status: { containerStatuses: [{ name: "runner", allocatedResources: { memory: "1Gi" } }] } };
  const r = rig(pod);
  assert.equal(await r.g.prime(), true);
  assert.equal(r.watches.length, 1, "the outstanding resize is watched");
  r.print(7, "Deferred/no room", "1Gi");
  await tick();
  assert.match(r.said[0]!, /asked to reserve 3 GiB/);
  await r.g.report(2 * GiB); // still wants about what was asked: no second patch
  await tick();
  assert.deepEqual(r.patches(), []);
  r.g.stop();
});

test("review: an error after a held resize is said, and the pod is read again", async () => {
  const r = rig();
  await r.g.report(3 * GiB);
  await tick();
  r.print(2, "Deferred/no room", "1Gi");
  await tick();
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("2|#|2|#||#|2/Error/runtime refused|#|1Gi\n"));
  await tick();
  assert.match(r.said.at(-1)!, /could not be moved to 4 GiB \(runtime refused\)/);
  assert.equal(r.g.grows(), null, "read again before the next decision");
  r.g.stop();
});

test("review: a patch with no answer leaves the pod to be read again", async () => {
  const calls: string[][] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") return { status: 0, out: JSON.stringify(growingPod()) };
      return { status: null, out: "kubectl patch gave no answer in 20s" };
    },
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  await g.report(3 * GiB);
  await tick();
  await g.report(3 * GiB);
  await tick();
  assert.equal(calls.filter((c) => c[0] === "get").length, 2);
  g.stop();
});

test("review: a ceiling bigger than the smallest runner node keeps its whole reservation", () => {
  const env = { FOLDRUN_RUNNER_GROW: "1" };
  const heavy = withGrow(runPodManifest("p", "img", "r", "heavy", undefined, undefined, undefined, undefined, { cpus: "4", memory: "8Gi" }), env) as Manifest;
  assert.equal(heavy.spec.containers[0]!.resources.requests.memory, undefined);
  const dflt = withGrow(runPodManifest("p", "img", "r", undefined, undefined, undefined, undefined, undefined, { cpus: "3", memory: "6Gi" }), env) as Manifest;
  assert.equal(dflt.spec.containers[0]!.resources.requests.memory, "2Gi");
  const raised = withGrow(runPodManifest("p", "img", "r", "heavy", undefined, undefined, undefined, undefined, { cpus: "4", memory: "8Gi" }), { ...env, FOLDRUN_RUNNER_GROW_MAX: "16Gi" }) as Manifest;
  assert.equal(raised.spec.containers[0]!.resources.requests.memory, "2Gi");
});

test("review: a re-attached pod that does not grow is not watched", async () => {
  const g = await resumeGrower("ns", "p", {
    kc: async () => ({ status: 0, out: JSON.stringify({ metadata: {}, spec: { containers: [{ name: "runner", resources: { limits: { memory: "6Gi" } } }] } }) }),
    say: () => {},
  });
  assert.equal(g, null);
});

test("review: a re-attached pod whose read failed stays watched, and is read again", async () => {
  let n = 0;
  const g = await resumeGrower("ns", "p", {
    kc: async (args) => (args[0] === "get" && n++ === 0 ? { status: null, out: "gave no answer" } : { status: 0, out: JSON.stringify(growingPod()) }),
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  assert.ok(g);
  assert.equal(g!.grows(), null);
  assert.equal(await g!.prime(), true);
  g!.stop();
});

test("review: a newer, smaller raise replaces a queued one", async () => {
  const r = rig();
  await r.g.report(2 * GiB); // 2816Mi in flight
  await tick();
  await r.g.report(4 * GiB); // queued 5376Mi
  await r.g.report(3 * GiB); // newest: 4096Mi, still a raise over the one in flight
  r.print(2, "", "2816Mi");
  await tick();
  await tick();
  assert.deepEqual(r.patches(), ["2816Mi", "4096Mi"]);
  r.g.stop();
});

test("review: after a patch with no answer, a queued target is not sent until the pod is read again", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const calls: string[][] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") return { status: 0, out: JSON.stringify(growingPod()) };
      await gate;
      return { status: null, out: "no answer" };
    },
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  await g.report(2 * GiB);
  await g.report(4 * GiB); // queued while the first is out
  release();
  await tick();
  await tick();
  assert.equal(calls.filter((c) => c[0] === "patch").length, 1, "the queued one waits for a read");
  await g.report(4 * GiB);
  await tick();
  assert.equal(calls.filter((c) => c[0] === "get").length, 2);
  g.stop();
});

test("review: a gap between samples starts the quiet spell over", async () => {
  const r = rig(growingPod("4096Mi"));
  await r.g.report(500 * MiB, 0);
  await r.g.report(500 * MiB, 30_000);
  await r.g.report(500 * MiB, 30_000 + 120_000); // two minutes unmeasured
  assert.deepEqual(r.patches(), []);
  await r.g.report(500 * MiB, 30_000 + 120_000 + QUIET_MS);
  await tick();
  assert.deepEqual(r.patches(), ["1Gi"]);
  r.g.stop();
});

test("review: a lower goes to the highest target the quiet window saw, not its last dip", async () => {
  const r = rig(growingPod("6Gi"));
  await r.g.report(4 * GiB, 0); // target 5376Mi, below the 6Gi held
  await r.g.report(4 * GiB, 30_000);
  await r.g.report(100 * MiB, QUIET_MS); // one dip at the end of the window
  await tick();
  assert.deepEqual(r.patches(), ["5376Mi"]);
  r.g.stop();
});

test("review: the resize watch is bounded by the worker's timer, not kubectl's --request-timeout", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await tick();
  assert.ok(!r.calls.flat().some((a) => a.startsWith("--request-timeout")));
  r.g.stop();
});

test("review: a refused resize is not asked again at once, and is said once per spell", async () => {
  const calls: string[][] = [];
  const said: string[] = [];
  const clock = { t: 0 };
  const g = new RunGrower("ns", "p", {
    now: () => clock.t,
    kc: async (args) => {
      calls.push(args);
      if (args[0] === "get") return { status: 0, out: JSON.stringify(growingPod()) };
      return { status: 1, out: "forbidden" };
    },
    watch: () => fakeWatch() as never,
    say: (l) => said.push(l),
  });
  await g.report(3 * GiB, 0);
  await tick();
  await g.report(3 * GiB, 1_000);
  await tick();
  clock.t += 10_000;
  await g.report(3 * GiB, 10_000);
  await tick();
  assert.equal(calls.filter((c) => c[0] === "patch").length, 1, "not before the pause");
  clock.t += 30_000;
  await g.report(3 * GiB, 40_000);
  await tick();
  assert.equal(calls.filter((c) => c[0] === "patch").length, 2);
  assert.equal(said.length, 1);
  g.stop();
});

test("review: a missed read drops a queued lower; without the miss it is sent", async () => {
  const run = async (second: () => Promise<void>, miss: boolean) => {
    const calls: string[][] = [];
    const ws: ReturnType<typeof fakeWatch>[] = [];
    let gen = 1;
    const g = new RunGrower("ns", "p", {
      kc: async (args) => (calls.push(args), args[0] === "get" ? { status: 0, out: JSON.stringify(growingPod("4096Mi")) } : { status: 0, out: `gen<${++gen}>gen` }),
      watch: () => { const w = fakeWatch(); ws.push(w); return w as never; },
      say: () => {},
    });
    await g.report(5 * GiB, 0); // a raise to 6Gi goes out
    await tick();
    await second.call(g);
    if (miss) g.missed();
    ws.at(-1)!.stdout.emit("data", Buffer.from("2|#|2|#||#||#|6Gi\n")); // granted: settle sends what is queued
    await tick();
    await tick();
    g.stop();
    return calls.filter((c) => c[0] === "patch").map(patchedMemory);
  };
  // a lower queued at the end of a quiet window, then a miss: dropped
  let gr: RunGrower;
  const lower = await run(async function (this: RunGrower) { gr = this; await gr.report(100 * MiB, 1); await gr.report(100 * MiB, 1 + QUIET_MS); }, true);
  assert.deepEqual(lower, ["6Gi"]);
  // the same lower and no miss: sent
  const kept = await run(async function (this: RunGrower) { await this.report(100 * MiB, 1); await this.report(100 * MiB, 1 + QUIET_MS); }, false);
  assert.deepEqual(kept, ["6Gi", "1Gi"]);
});

test("review: a condition message with newlines stays in its record", () => {
  const buf = "4|#|4|#||#|4/Error/runtime said\nno, twice|#|1Gi\nrest";
  const i = recordEnd(buf);
  const s = parseResizeLine(buf.slice(0, i).replace(/\n/g, " "))!;
  assert.deepEqual(resizeOutcome(s, 2 * GiB, 4), { kind: "error", message: "runtime said no, twice" });
});

test("review: a refused generation is not followed again, so a new target can go out after the pause", async () => {
  const pod: Record<string, unknown> = { ...growingPod("3Gi"), metadata: { annotations: { [START_ANNOTATION]: "1Gi" }, generation: 4 }, status: { containerStatuses: [{ name: "runner", allocatedResources: { memory: "1Gi" } }] } };
  const r = rig(pod);
  await r.g.prime();
  assert.equal(r.watches.length, 1);
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("4|#|4|#||#|4/Error/runtime refused|#|1Gi\n"));
  await tick();
  r.clock.t += 31_000;
  await r.g.report(5 * GiB, 31_000);
  await tick();
  await tick();
  assert.equal(r.watches.length, 3, "the quiet watch, then the new resize's");
  assert.equal(r.patches().length, 1, "the new target went out");
  assert.equal(r.said.filter((l) => /could not be moved/.test(l)).length, 1);
  r.g.stop();
});

test("review: a patch the API refused keeps its pause when the pod is read again unchanged", async () => {
  const calls: string[][] = [];
  const clock = { t: 0 };
  const g = new RunGrower("ns", "p", {
    now: () => clock.t,
    kc: async (args) => (calls.push(args), args[0] === "get" ? { status: 0, out: JSON.stringify({ ...growingPod(), status: { containerStatuses: [{ name: "runner", allocatedResources: { memory: "1Gi" } }] } }) } : { status: 1, out: "forbidden" }),
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  await g.report(3 * GiB, 0);
  await tick();
  clock.t = 5_000;
  await g.report(3 * GiB, 5_000); // re-reads the pod: 1Gi, as before
  await tick();
  assert.equal(calls.filter((c) => c[0] === "patch").length, 1);
  g.stop();
});

test("review: a new, larger ask held for the same reason is told", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await tick();
  r.print(2, "Deferred/no room", "1Gi");
  await tick();
  await r.g.report(4 * GiB);
  await tick();
  r.print(3, "Deferred/no room", "1Gi");
  await tick();
  assert.equal(r.said.filter((l) => /asked to reserve/.test(l)).length, 2);
  r.g.stop();
});

test("review: growing pods prefer separate nodes", () => {
  const pod = withGrow(runPodManifest("p", "img", "r", undefined, undefined, undefined, undefined, undefined, { cpus: "3", memory: "6Gi" }), { FOLDRUN_RUNNER_GROW: "1" }) as Manifest & { metadata: { labels: Record<string, string> }; spec: { affinity: { podAntiAffinity: { preferredDuringSchedulingIgnoredDuringExecution: { weight: number; podAffinityTerm: { topologyKey: string; labelSelector: { matchLabels: Record<string, string> } } }[] } } } };
  assert.equal(pod.metadata.labels["foldrun.io/grows"], "true");
  const t = pod.spec.affinity.podAntiAffinity.preferredDuringSchedulingIgnoredDuringExecution.at(-1)!;
  assert.equal(t.podAffinityTerm.topologyKey, "kubernetes.io/hostname");
  assert.deepEqual(t.podAffinityTerm.labelSelector.matchLabels, { "foldrun.io/grows": "true" });
});

test("review: a re-attached pod with a resize still being applied is followed", async () => {
  const pod = { ...growingPod("3Gi"), metadata: { annotations: { [START_ANNOTATION]: "1Gi" }, generation: 5 }, status: { containerStatuses: [{ name: "runner", allocatedResources: { memory: "3Gi" } }], conditions: [{ type: "PodResizeInProgress" }] } };
  const r = rig(pod);
  await r.g.prime();
  assert.equal(r.watches.length, 1);
  r.g.stop();
});

test("review: the refusal streak ends only on the kubelet's yes", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await tick();
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("2|#|2|#||#|2/Error/runtime refused|#|1Gi\n"));
  await tick();
  r.clock.t += 31_000;
  await r.g.report(4 * GiB, 31_000);
  await tick();
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("3|#|3|#||#|3/Error/runtime refused|#|1Gi\n"));
  await tick();
  assert.equal(r.said.filter((l) => /could not be moved/.test(l)).length, 1, "said once per spell");
  r.g.stop();
});

test("review: the resize watch reads the runner's status by name", async () => {
  const seen: string[][] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => (args[0] === "get" ? { status: 0, out: JSON.stringify(growingPod()) } : { status: 0, out: "gen<2>gen" }),
    watch: (args: string[]) => (seen.push(args), fakeWatch()) as never,
    say: () => {},
  });
  await g.report(2 * GiB);
  await tick();
  assert.ok(seen[0]!.join(" ").includes('containerStatuses[?(@.name=="runner")]'));
  g.stop();
});

test("review: output from a replaced watch is not read", async () => {
  const r = rig();
  await r.g.report(2 * GiB);
  await tick();
  const old = r.watches.at(-1)!;
  r.g.stop();
  old.stdout.emit("data", Buffer.from("2|#|2|#|2/Deferred/late|#||#|1Gi\n"));
  await tick();
  assert.ok(!r.said.some((l) => /late/.test(l)));
});

test("review: an unknown re-attached pod the list leaves out is read again by the poller, and dropped once it does not grow", async () => {
  let state: boolean | null = null;
  let primes = 0;
  const p = new MemoryPoller("ns", { now: () => Date.parse("2026-12-09T05:43:00Z"), read: async () => ({ status: 0, out: JSON.stringify({ items: [] }) }), setTimer: () => ({}), clearTimer: () => {} });
  p.add("a", { report: async () => {}, grows: () => state, prime: async () => (primes++, (state = false)), stop: () => {}, missed: () => {} } as unknown as RunGrower);
  await p.tick();
  assert.equal(primes, 1);
  await tick();
  await p.tick();
  assert.equal(p.size, 0);
});

test("review: metrics read the runner, not the pod's other containers", () => {
  assert.equal(metricsBytes({ containers: [{ name: "side", usage: { memory: "3Gi" } }, { name: "runner", usage: { memory: "1Gi" } }] }), GiB);
  assert.equal(metricsBytes({ containers: [{ name: "init", usage: { memory: "1Gi" } }] }), null);
});

test("review: an unknown pod is read again when the metrics list fails too", async () => {
  let primes = 0;
  const p = new MemoryPoller("ns", { now: () => Date.parse("2026-12-09T05:43:00Z"), read: async () => ({ status: 1, out: "forbidden" }), setTimer: () => ({}), clearTimer: () => {}, log: () => {} });
  p.add("a", { report: async () => {}, grows: () => null, prime: async () => (primes++, false), stop: () => {}, missed: () => {} } as unknown as RunGrower);
  await p.tick();
  assert.equal(primes, 1);
});

test("review: milli-byte quantities as the API writes them back", () => {
  assert.equal(quantityBytes("2254857830400m"), 2254857831);
  assert.equal(quantityBytes("1Pi"), 2 ** 50);
});

test("review: a failed resize starts the quiet spell over, and a warning on stderr is not read as the generation", async () => {
  const r = rig(growingPod("4096Mi"));
  await r.g.report(500 * MiB, 0);
  const g = r.g as unknown as { lowSince: number | null; failed: (l: string, t: number) => void };
  assert.equal(g.lowSince, 0);
  g.failed("x", 6 * GiB);
  assert.equal(g.lowSince, null);
  r.g.stop();
  const said: string[] = [];
  const ws: ReturnType<typeof fakeWatch>[] = [];
  const g2 = new RunGrower("ns", "p", {
    kc: async (args) => (args[0] === "get" ? { status: 0, out: JSON.stringify(growingPod()) } : { status: 0, out: "Warning: 12 things\ngen<7>gen" }),
    watch: () => { const w = fakeWatch(); ws.push(w); return w as never; },
    say: (l) => said.push(l),
  });
  await g2.report(3 * GiB);
  await tick();
  ws.at(-1)!.stdout.emit("data", Buffer.from("7|#|7|#||#||#|4096Mi\n"));
  await tick();
  assert.match(said.join("\n"), /grew — 4 GiB reserved/, "generation 7 read, not the warning's 12");
  g2.stop();
});

test("review: the resize patch is bounded, and a grant after a wait the background watch told is said", async () => {
  const seen: (number | undefined)[] = [];
  const r = rig();
  const kc0 = (r.g as unknown as { kc: (...a: unknown[]) => unknown }).kc;
  (r.g as unknown as { kc: (...a: unknown[]) => unknown }).kc = (...a: unknown[]) => ((a[0] as string[])[0] === "patch" && seen.push(a[2] as number), kc0(...a));
  await r.g.report(2 * GiB);
  await tick();
  assert.deepEqual(seen, [20_000]);
  r.timers.filter((t) => t.ms === 60_000).forEach((t) => t.fn());
  await tick();
  r.print(2, "Deferred/no room", "1Gi");
  await tick();
  r.print(2, "", "2816Mi");
  await tick();
  assert.match(r.said.at(-1)!, /had room — 2.75 GiB reserved now/);
  r.g.stop();
});

test("review: a refused generation is watched quietly, and a late grant ends the spell", async () => {
  const pod: Record<string, unknown> = { ...growingPod("3Gi"), metadata: { annotations: { [START_ANNOTATION]: "1Gi" }, generation: 4 }, status: { containerStatuses: [{ name: "runner", allocatedResources: { memory: "1Gi" } }] } };
  const r = rig(pod);
  await r.g.prime();
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("4|#|4|#||#|4/Error/runtime refused|#|1Gi\n"));
  await tick();
  await r.g.prime(); // read again: the same refused generation
  assert.equal(r.watches.length, 2, "watched for a late grant");
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("4|#|4|#||#|4/Error/runtime refused|#|1Gi\n"));
  await tick();
  assert.equal(r.said.filter((l) => /could not be moved/.test(l)).length, 1, "the same error is no new failure");
  r.watches.at(-1)!.stdout.emit("data", Buffer.from("4|#|4|#||#||#|3Gi\n"));
  await tick();
  assert.match(r.said.at(-1)!, /had room — 3 GiB reserved now/);
  assert.equal((r.g as unknown as { refusedUntil: number }).refusedUntil, 0);
  r.g.stop();
});

test("review: a fractional start is taken; a stop during a watch's backoff clears its timer", async () => {
  assert.equal(startRequest("6Gi", { FOLDRUN_RUNNER_GROW: "1", FOLDRUN_RUNNER_MEMORY_START: "1.5Gi" }), "1.5Gi");
  const cleared: unknown[] = [];
  const r = rig();
  (r.g as unknown as { clearTimer: (t: unknown) => void }).clearTimer = (t) => cleared.push(t);
  await r.g.report(2 * GiB);
  await tick();
  r.watches.at(-1)!.kill(); // kubectl closed: a reopen is waiting
  const reopen = r.timers.at(-1)!;
  r.g.stop();
  assert.ok(cleared.includes(reopen));
});

test("review: micro and nano quantities as the API writes them", () => {
  assert.equal(quantityBytes("2147591022182400u"), 2147591023);
  assert.equal(quantityBytes("5000000000n"), 5);
});

test("review: a low reading buffered before a miss does not start a quiet spell", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const g = new RunGrower("ns", "p", {
    kc: async (args) => (args[0] === "get" ? (await gate, { status: 0, out: JSON.stringify(growingPod("4096Mi")) }) : { status: 0, out: "gen<2>gen" }),
    watch: () => fakeWatch() as never,
    say: () => {},
  });
  const first = g.report(100 * MiB, 0); // the lookup is slow
  g.missed();
  release();
  await first;
  assert.equal((g as unknown as { lowSince: number | null }).lowSince, null);
  g.stop();
});

test("review: one size written two ways reads as one; a stamped pending answers while the pod's generation lags", () => {
  assert.equal(quantityBytes("2.3Gi"), quantityBytes("2469606195200m"));
  const s = parseResizeLine("5|#|4|#|5/Deferred/no room|#||#|2Gi")!;
  assert.deepEqual(resizeOutcome(s, 3 * GiB, 5), { kind: "waiting", reason: "Deferred", message: "no room" });
  const done = parseResizeLine("5|#|4|#||#||#|3Gi")!;
  assert.deepEqual(resizeOutcome(done, 3 * GiB, 5), { kind: "unknown" }, "completion still waits for the pod's generation");
});

test("review: the room gate counts a growing pod's limit as the API writes it back", () => {
  const pod = { metadata: { annotations: { [START_ANNOTATION]: "1Gi" }, labels: {} }, spec: { containers: [{ name: "runner", resources: { requests: { memory: "1Gi" }, limits: { memory: "2147591022182400u" } } }] } };
  assert.ok(Math.abs(podSoldGiB(pod) - 2.0001) < 1e-6);
});

test("review: a first-answer deadline during a reopen clears that reopen", async () => {
  const cleared: unknown[] = [];
  const r = rig();
  (r.g as unknown as { clearTimer: (t: unknown) => void }).clearTimer = (t) => cleared.push(t);
  await r.g.report(2 * GiB);
  await tick();
  r.watches.at(-1)!.kill(); // a reopen waits
  const reopen = r.timers.at(-1)!;
  r.timers.find((t) => t.ms === 60_000)!.fn(); // the first minute runs out
  await tick();
  assert.ok(cleared.includes(reopen));
  r.g.stop();
});

test("review: sold memory is read unrounded, as admission reads a step's need", () => {
  const pod = (lim: string) => ({ metadata: { annotations: { [START_ANNOTATION]: "1Gi" }, labels: {} }, spec: { containers: [{ name: "runner", resources: { requests: { memory: "1Gi" }, limits: { memory: lim } } }] } });
  assert.equal(podSoldGiB(pod("2.1Gi")), 2.1);
});

test("review: a trace that cannot take a line does not throw out of the grower", async () => {
  const ws: ReturnType<typeof fakeWatch>[] = [];
  const g = new RunGrower("ns", "p", {
    kc: async (args) => (args[0] === "get" ? { status: 0, out: JSON.stringify(growingPod()) } : { status: 0, out: "gen<2>gen" }),
    watch: () => { const w = fakeWatch(); ws.push(w); return w as never; },
    say: () => { throw new Error("disk full"); },
  });
  await g.report(2 * GiB);
  await tick();
  assert.doesNotThrow(() => ws.at(-1)!.stdout.emit("data", Buffer.from("2|#|2|#|2/Deferred/no room|#||#|1Gi\n")));
  g.stop();
});

test("review: a read that throws is a failed read, and an old sample is a miss", async () => {
  const timers: { ms: number }[] = [];
  const missed: string[] = [];
  let reads = 0;
  const p = new MemoryPoller("ns", {
    now: () => Date.parse("2026-12-09T06:00:00Z"),
    read: async () => {
      if (reads++ === 0) throw new Error("spawn failed");
      return { status: 0, out: JSON.stringify({ items: [{ metadata: { name: "a" }, timestamp: "2026-12-09T05:50:00Z", containers: [{ name: "runner", usage: { memory: "1Gi" } }] }] }) };
    },
    setTimer: (_fn, ms) => (timers.push({ ms }), {}),
    clearTimer: () => {},
    log: () => {},
  });
  const seen: number[] = [];
  p.add("a", { report: async (b: number) => void seen.push(b), grows: () => true, stop: () => {}, missed: () => missed.push("a") } as unknown as RunGrower);
  await p.tick();
  assert.equal(timers.at(-1)!.ms, POLL_MS * 2, "backed off, still polling");
  await p.tick();
  assert.deepEqual(seen, [], "a ten-minute-old sample is not a reading");
  assert.equal(missed.length, 2);
});

test("review: a pod unread for two minutes reserves its ceiling, said once", async () => {
  const r = rig();
  await r.g.prime();
  r.g.missed();
  r.clock.t += 60_000;
  r.g.missed();
  assert.deepEqual(r.patches(), []);
  r.clock.t += 60_000;
  r.g.missed();
  await tick();
  r.g.missed();
  await tick();
  assert.deepEqual(r.patches(), ["6Gi"]);
  assert.equal(r.said.filter((l) => /cannot be read/.test(l)).length, 1);
  r.g.stop();
});

test("review: the ceiling is reserved on its own deadline, and asked again after a failed patch", async () => {
  const r = rig();
  await r.g.prime();
  r.g.missed();
  const deadline = r.timers.find((t) => t.ms === BLIND_MS)!;
  assert.ok(deadline, "a deadline of its own");
  r.clock.t += BLIND_MS;
  deadline.fn(); // no poll came
  await tick();
  assert.deepEqual(r.patches(), ["6Gi"]);
  r.g.stop();
});

test("review: the blind clock starts when the pod is registered", () => {
  let armed = 0;
  const p = new MemoryPoller("ns", { read: async () => ({ status: 0, out: "{}" }), setTimer: () => ({}), clearTimer: () => {} });
  p.add("a", { report: async () => {}, grows: () => true, stop: () => {}, missed: () => {}, armBlind: () => armed++ } as unknown as RunGrower);
  assert.equal(armed, 1);
});

test("review: the blind clock restarts at each fresh reading; a future sample is a miss", async () => {
  const r = rig();
  await r.g.report(GiB, 0);
  await tick();
  const armed = r.timers.filter((t) => t.ms === BLIND_MS && t.live);
  assert.ok(armed.length >= 1, "armed from the fresh reading");
  const missed: string[] = [];
  const p = new MemoryPoller("ns", {
    now: () => Date.parse("2026-12-09T06:00:00Z"),
    read: async () => ({ status: 0, out: JSON.stringify({ items: [{ metadata: { name: "a" }, timestamp: "2026-12-09T07:00:00Z", containers: [{ name: "runner", usage: { memory: "1Gi" } }] }] }) }),
    setTimer: () => ({}), clearTimer: () => {},
  });
  p.add("a", { report: async () => assert.fail("not a reading"), grows: () => true, stop: () => {}, missed: () => missed.push("a") } as unknown as RunGrower);
  await p.tick();
  assert.deepEqual(missed, ["a"]);
  r.g.stop();
});

test("review: a sample ahead of the clock is a miss; the blind deadline counts from the sample's time", async () => {
  const missed: string[] = [];
  const p = new MemoryPoller("ns", {
    now: () => Date.parse("2026-12-09T06:00:00Z"),
    read: async () => ({ status: 0, out: JSON.stringify({ items: [{ metadata: { name: "a" }, timestamp: "2026-12-09T06:01:00Z", containers: [{ name: "runner", usage: { memory: "1Gi" } }] }] }) }),
    setTimer: () => ({}), clearTimer: () => {},
  });
  p.add("a", { report: async () => assert.fail("not a reading"), grows: () => true, stop: () => {}, missed: () => missed.push("a") } as unknown as RunGrower);
  await p.tick();
  assert.deepEqual(missed, ["a"]);
  const r = rig();
  r.clock.t = 80_000;
  await r.g.report(GiB, 0); // an 80 s old sample
  await tick();
  assert.ok(r.timers.some((t) => t.live && t.ms === BLIND_MS - 80_000), JSON.stringify(r.timers.map((t) => t.ms)));
  r.g.stop();
});

test("review: a sample measured before a miss does not count toward a quiet spell", async () => {
  const r = rig(growingPod("4096Mi"));
  await r.g.prime();
  r.clock.t = 100_000;
  r.g.missed();
  await r.g.report(100 * MiB, 30_000); // measured before the miss
  await r.g.report(100 * MiB, 100_000 + QUIET_MS - 1_000);
  await tick();
  assert.deepEqual(r.patches(), []);
  r.g.stop();
});

test("review: a metrics answer that is not a list is a failed read", async () => {
  const missed: string[] = [];
  const timers: { ms: number }[] = [];
  const p = new MemoryPoller("ns", { read: async () => ({ status: 0, out: '{"items":{}}' }), setTimer: (_f, ms) => (timers.push({ ms }), {}), clearTimer: () => {}, log: () => {} });
  p.add("a", { report: async () => {}, grows: () => true, stop: () => {}, missed: () => missed.push("a") } as unknown as RunGrower);
  await p.tick();
  assert.deepEqual(missed, ["a"]);
  assert.equal(timers.at(-1)!.ms, POLL_MS * 2);
});

test("review: malformed runner metrics are no reading, never a throw", () => {
  assert.equal(metricsBytes({ containers: {} } as never), null);
  assert.equal(metricsBytes({ containers: [null] } as never), null);
  assert.equal(metricsBytes({ containers: [{ name: "runner", usage: { memory: 5 } }] } as never), null);
});

test("review: a pod answer with no runner is asked again; metrics with no items list stay failed", async () => {
  const g = await resumeGrower("ns", "p", { kc: async () => ({ status: 0, out: "{}" }), watch: () => fakeWatch() as never, say: () => {} });
  assert.ok(g);
  assert.equal(g!.grows(), null);
  g!.stop();
  const logs: string[] = [];
  let out = "not json";
  const p = new MemoryPoller("ns", { read: async () => ({ status: 0, out }), setTimer: () => ({}), clearTimer: () => {}, log: (l) => logs.push(l) });
  p.add("a", { report: async () => {}, grows: () => true, stop: () => {}, missed: () => {} } as unknown as RunGrower);
  await p.tick();
  out = '{"items":null}';
  await p.tick();
  assert.deepEqual(logs, ["run.grow_metrics_unreadable"]);
});

test("review: after an Infeasible raise, a smaller raise that may fit is asked at once", async () => {
  const r = rig();
  await r.g.report(4 * GiB, 0); // 5376Mi asked
  await tick();
  r.print(2, "Infeasible/Node didn't have enough capacity", "1Gi");
  await tick();
  await r.g.report(2 * GiB, 1_000); // 2816Mi: above the 1Gi held
  await tick();
  assert.deepEqual(r.patches(), ["5376Mi", "2816Mi"]);
  r.g.stop();
});

test("review: after an Infeasible raise the same reading asks nothing again", async () => {
  const r = rig();
  await r.g.report(4 * GiB, 0);
  await tick();
  r.print(2, "Infeasible/Node didn't have enough capacity", "1Gi");
  await tick();
  await r.g.report(4 * GiB, 15_000);
  await tick();
  assert.deepEqual(r.patches(), ["5376Mi"]);
  r.g.stop();
});

test("review: an Infeasible size granted later is held, and the blind ceiling skips an Infeasible size", async () => {
  const r = rig();
  await r.g.report(4 * GiB, 0);
  await tick();
  r.clock.t = 61_000;
  r.timers.filter((t) => t.ms === 60_000).forEach((t) => t.fn()); // first answer: none; follow in background
  await tick();
  r.print(2, "Infeasible/no capacity", "1Gi");
  await tick();
  r.print(2, "", "5376Mi"); // granted after all
  await tick();
  assert.equal((r.g as unknown as { current: number }).current, 5376 * MiB);
  r.g.stop();
  const r2 = rig();
  await r2.g.report(5 * GiB, 0); // ceiling 6Gi asked
  await tick();
  r2.print(2, "Infeasible/no capacity", "1Gi");
  await tick();
  r2.clock.t = BLIND_MS + 1;
  r2.g.missed();
  await tick();
  assert.deepEqual(r2.patches(), ["6Gi"], "the blind ceiling is not asked again");
  r2.g.stop();
});

test("review: a smaller grant keeps the Infeasible bound", async () => {
  const r = rig();
  await r.g.report(4 * GiB, 0); // 5376Mi
  await tick();
  r.print(2, "Infeasible/no capacity", "1Gi");
  await tick();
  await r.g.report(2 * GiB, 1_000); // 2816Mi, a smaller raise
  await tick();
  r.print(3, "", "2816Mi");
  await tick();
  await r.g.report(4 * GiB, 2_000); // the Infeasible size again
  await tick();
  assert.deepEqual(r.patches(), ["5376Mi", "2816Mi"]);
  r.g.stop();
});
