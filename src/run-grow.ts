// A run pod grows vertically first, then the cluster grows horizontally
// (owner, 9 Dec 2026: "it should grow vertically then horizontally, and it
// could scale back to zero").
//
// What a run pod RESERVES (its memory request) starts small and follows what
// the sandbox uses; what it MAY use (its limits) is the step's class or
// `resources:` from the start and never changes. Measured on dev
// (foldrun-staging-runs, gVisor release-20260817.0 systrap, Kubernetes
// 1.36.5, 9 Dec 2026):
//
//  - a memory LIMIT raised in place is enforced on the host (1600 MiB held
//    after 1Gi -> 2Gi; the same 1400 MiB without the raise was OOMKilled),
//    and one lowered in place is too (1600 MiB OOMKilled after 2Gi -> 1Gi),
//    but the sandbox keeps the MemTotal it booted with, which a program
//    sizes its heap by;
//  - a CPU LIMIT raised in place helps only up to the cores the sandbox
//    booted with (ceil(limit + overhead)): a pod raised from 1 to 3 cores
//    ran 4 busy processes at 1.52 cores, one created at 3 ran them at 3.11
//    (gVisor applies a pod's resources at sandbox creation; upstream
//    gvisor/gvisor#14373 is still open on exactly this);
//  - requests are the scheduler's and the kubelet's bookkeeping only, which
//    the sandbox never sees.
//
// So the limits stay where they are, and only the requests move: the pod
// starts at FOLDRUN_RUNNER_MEMORY_START (its limit when smaller), and this
// raises the memory request through the pod's `resize` subresource as the
// sandbox uses more, and lowers it again once the sandbox has been below for
// QUIET_MS. A raise the node has no room for stays Deferred (PodResizePending)
// and the run keeps running at its size, its ceiling unchanged; the step says
// so. A Deferred request counts as taken for the scheduler and for Karpenter
// (both take max(desired, allocated, actuated): component-helpers
// resource.PodRequests with UseStatusResources, which Karpenter 1.14 calls in
// utils/resources Ceiling), so a later run that does not fit becomes a pending
// pod that Karpenter starts a node for. An Infeasible one counts for nothing
// (the same helper). Neither starts a node by itself: Karpenter provisions
// for pending pods only (kubernetes-sigs/karpenter
// designs/in-place-pod-vertical-scaling.md). A running run is never moved.
//
// The signal: the sandbox's memory as metrics-server reports it for the
// runner container (metrics.k8s.io PodMetrics). Under gVisor that figure is
// the sandbox's own accounting, passed up by the runtime's shim, not by the
// guest: measured on dev 9 Dec 2026 it read 1548772Ki while the sandbox's
// memory.usage_in_bytes said 1586122752 during a 1.5 GiB allocation. It is
// read, not pushed, because nothing pushes it: gVisor gives the sandbox no
// PSI, no memory.events and no cgroup event_control (checked on dev), the
// host cgroup's events are out of the platform's reach without a node agent,
// and a reading written into the pod's log would share the driver's stdout,
// where a line can land inside a long driver line (Codex). So one list of the
// run namespace's pod metrics every POLL_MS (metrics-server's own resolution:
// asking faster returns the same sample), and only while this worker holds a
// pod that grows: an idle worker asks nothing.

import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { spawn, type ChildProcess } from "node:child_process";

const MiB = 2 ** 20;
const GiB = 2 ** 30;

/** Requests move in steps of 256 MiB. */
export const STEP_BYTES = 256 * MiB;
/** Headroom over the reading: a sandbox at 1 GiB reserves 1.25 GiB, plus a
 *  step. */
export const HEADROOM = 1.25;
/** How long the sandbox must stay below before its reservation is lowered. */
export const QUIET_MS = 60_000;
/** How long the first answer to a resize is waited for before the next
 *  reading may ask again (the watch goes on in the background). */
export const FIRST_ANSWER_MS = 60_000;
/** How long one resize's result is watched for before the watch is opened
 *  again (a watch the API server ends on its own timeout). */
const WATCH_SEC = 300;

/** Whether run pods start small and grow (FOLDRUN_RUNNER_GROW=1). Off: the
 *  pod reserves its whole memory limit, as before 9 Dec 2026. */
export function growOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FOLDRUN_RUNNER_GROW === "1" || env.FOLDRUN_RUNNER_GROW === "true";
}

/** Bytes in a Kubernetes memory quantity (6Gi, 512Mi, 1G, 1073741824); NaN
 *  when it is not one. */
export function quantityBytes(q: string | undefined): number {
  const b = quantityExact(q);
  // Whole bytes, rounded up as Kubernetes does, so one size written two ways
  // (2.3Gi, 2469606195200m) reads as one number (Codex r21).
  return Number.isFinite(b) ? Math.ceil(b - 1e-6) : b;
}

/** The same, unrounded: for sums that are compared with unrounded needs (Codex r27). */
export function quantityExact(q: string | undefined): number {
  if (typeof q !== "string" || !q) return NaN;
  const m = /^(\d+(?:\.\d+)?)([KMGTPE]i?|[kmgtpenu])?$/.exec(q.trim());
  if (!m) return NaN;
  const n = Number(m[1]);
  const unit = m[2] ?? "";
  const bin: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
  // m is milli: the API writes a fractional binary limit (2.1Gi) back as
  // 2254857830400m (Codex).
  const dec: Record<string, number> = { n: 1e-9, u: 1e-6, m: 1e-3, P: 1e15, k: 1e3, K: 1e3, M: 1e6, G: 1e9, g: 1e9, T: 1e12, t: 1e12, E: 1e18, e: 1e18 };
  return unit in bin ? n * bin[unit] : unit in dec ? n * dec[unit] : n;
}

/** A byte count as a request: whole MiB. */
export function bytesQuantity(b: number): string {
  return `${Math.ceil(b / MiB)}Mi`;
}

/** A byte count for a person: "1.25 GiB", "768 MiB". */
export function bytesWords(b: number): string {
  return b >= GiB ? `${Number((b / GiB).toFixed(2))} GiB` : `${Math.round(b / MiB)} MiB`;
}

/** The memory request a run pod starts with: FOLDRUN_RUNNER_MEMORY_START
 *  (default 2Gi), never more than its limit. Null with grow off, or a
 *  figure that does not read: the pod then reserves its limit. */
export function startRequest(limit: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!growOn(env)) return null;
  // 2Gi until host-measured start peaks say otherwise (Codex, 9 Dec 2026).
  const start = env.FOLDRUN_RUNNER_MEMORY_START ?? "2Gi";
  // A quantity Kubernetes takes as bytes: 2g or 2m would fail the pod (Codex).
  if (!/^\d+(\.\d+)?(Ki|Mi|Gi|Ti|k|M|G|T)?$/.test(start)) return null;
  const s = quantityBytes(start);
  const l = quantityBytes(limit);
  if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(l)) return null;
  return s >= l ? null : start;
}

/** What a reading reserves: the reading with headroom, rounded up to a
 *  step, between the start (floor) and the limit (ceiling). */
export function targetBytes(usage: number, floor: number, ceiling: number): number {
  const want = Math.ceil((usage * HEADROOM) / STEP_BYTES) * STEP_BYTES + STEP_BYTES;
  return Math.min(ceiling, Math.max(floor, want));
}

/** The most two distinct samples may be apart and still count as one
 *  unbroken quiet spell (metrics-server samples every 15-30 s). */
export const SAMPLE_GAP_MS = 90_000;
/** How long a growing pod may go unread before it reserves its ceiling. */
export const BLIND_MS = 120_000;
/** How far ahead of the worker's clock a sample may be (clock skew) and still count. */
export const FUTURE_SKEW_MS = 5_000;
/** How often the run namespace's pod metrics are read while a pod grows. */
export const POLL_MS = 15_000;

/** On every growing pod, for the spread between them. */
export const GROWS_LABEL = "foldrun.io/grows";

type PodShape = {
  metadata?: { annotations?: Record<string, string>; labels?: Record<string, string> };
  spec?: { affinity?: Record<string, unknown> & { podAntiAffinity?: { preferredDuringSchedulingIgnoredDuringExecution?: unknown[] } }; containers?: { name?: string; resources?: { requests?: Record<string, string>; limits?: Record<string, string> }; resizePolicy?: { resourceName: string; restartPolicy: string }[] }[] };
};

/** A step's pod, made to grow when grow is on: its memory request is its
 *  start, its start is on the pod (the floor a re-attached worker reads), and
 *  CPU and memory resize without a restart (Kubernetes 1.35 GA). Not where
 *  the CPU request is the limit: memory grown to its limit would make the
 *  pod Guaranteed, a QoS change a resize may not make (Codex). Only the step
 *  path calls this, so warm and janitor pods keep their whole reservation. */
export function withGrow<T extends object>(pod: T, env: NodeJS.ProcessEnv = process.env): T {
  const p = pod as unknown as PodShape;
  const c = p.spec?.containers?.[0];
  const limit = c?.resources?.limits?.memory;
  if (!c?.resources || !limit) return pod;
  const start = startRequest(limit, env);
  // Only a ceiling the smallest runner node can hold whole (FOLDRUN_RUNNER_GROW_MAX,
  // default 6Gi: a c6a.xlarge has 6.58 GiB allocatable): a heavy 8Gi step
  // started small could land where it can never grow to its ceiling, and a
  // resize never moves it (Codex).
  const max = quantityBytes(env.FOLDRUN_RUNNER_GROW_MAX ?? "6Gi");
  if (!Number.isFinite(max) || quantityBytes(limit) > max) return pod;
  const cpuReq = cpuMillicores(c.resources.requests?.cpu);
  const cpuLim = cpuMillicores(c.resources.limits?.cpu);
  if (!start || !(cpuReq < cpuLim)) return pod;
  c.resources.requests = { ...c.resources.requests, memory: start };
  c.resizePolicy = [{ resourceName: "cpu", restartPolicy: "NotRequired" }, { resourceName: "memory", restartPolicy: "NotRequired" }];
  p.metadata = { ...p.metadata, annotations: { ...p.metadata?.annotations, [START_ANNOTATION]: start }, labels: { ...p.metadata?.labels, [GROWS_LABEL]: "true" } };
  // Growing pods prefer separate nodes: two started small on one node can
  // both grow past what it holds, and a resize never moves either (Codex r9).
  // Soft for the scheduler (a node already up with room is used, a grower
  // there or not); Karpenter treats a preference as required while it can, so
  // growers pending together get a node each, as 6Gi runs do today. Sharing
  // a node is the owner's call before production.
  const anti = p.spec!.affinity?.podAntiAffinity;
  p.spec!.affinity = {
    ...p.spec!.affinity,
    podAntiAffinity: {
      ...anti,
      preferredDuringSchedulingIgnoredDuringExecution: [
        ...(anti?.preferredDuringSchedulingIgnoredDuringExecution ?? []),
        { weight: 100, podAffinityTerm: { labelSelector: { matchLabels: { [GROWS_LABEL]: "true" } }, topologyKey: "kubernetes.io/hostname" } },
      ],
    },
  };
  return pod;
}

/** Whether a built pod grows. */
export function growsFrom(pod: object): boolean {
  return !!(pod as PodShape).metadata?.annotations?.[START_ANNOTATION];
}

function cpuMillicores(q: string | undefined): number {
  const m = /^(\d+(?:\.\d+)?)(m)?$/.exec(String(q ?? "").trim());
  if (!m) return NaN;
  return m[2] ? Number(m[1]) : Number(m[1]) * 1000;
}

/** The memory one pod's metrics report, summed over its containers; null
 *  when a figure does not read. */
export function metricsBytes(item: { containers?: { name?: string; usage?: { memory?: string } }[] }): number | null {
  // The runner's own reading: only its request moves, and under gVisor it
  // carries the sandbox's whole accounting (measured on dev). No runner, no
  // reading (Codex).
  // Any shape the API should not send is no reading, never a throw (Codex r37).
  const cs = item?.containers;
  if (!Array.isArray(cs)) return null;
  const m = cs.find((c) => c !== null && typeof c === "object" && c.name === "runner")?.usage?.memory;
  if (typeof m !== "string") return null;
  const b = quantityBytes(m);
  return Number.isFinite(b) ? b : null;
}

type Reader = (ns: string) => Promise<{ status: number | null; out: string }>;
const pollers = new Map<string, MemoryPoller>();

/** One worker's read of one run namespace's pod metrics, shared by every
 *  pod there that grows. Runs only while one is registered; a read that
 *  fails waits twice as long each time, to 5 minutes, and says so once. */
export class MemoryPoller {
  private readonly pods = new Map<string, RunGrower>();
  /** Each pod's newest sample time. */
  private readonly seen = new Map<string, number>();
  private timer: unknown = null;
  private pause = POLL_MS;
  private failing = false;
  private readonly ns: string;
  private readonly read: Reader;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(ns: string, deps: { read: Reader; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (t: unknown) => void; log?: (line: string) => void; now?: () => number }) {
    this.ns = ns;
    this.now = deps.now ?? Date.now;
    this.read = deps.read;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
    // Ops events, never the text kubectl printed (FOL-121 log guard).
    this.log = deps.log ?? ((event) => (event === "run.grow_metrics_back" ? opsLog("info", "run.grow_metrics_back") : opsLog("warn", "run.grow_metrics_unreadable")));
  }

  add(pod: string, g: RunGrower): () => void {
    this.pods.set(pod, g);
    // Its blind deadline starts now, not at the shared poll's next read,
    // which may be minutes out while metrics are down (Codex r32).
    if (typeof g.armBlind === "function") g.armBlind();
    // One loop: none while a read is out (it schedules the next) or one is due (Codex).
    if (this.timer === null && !this.reading) this.timer = this.setTimer(() => void this.tick(), 0);
    return () => {
      if (this.pods.get(pod) === g) {
        this.pods.delete(pod);
        this.seen.delete(pod);
      }
      g.stop();
      if (!this.pods.size && this.timer !== null) {
        this.clearTimer(this.timer);
        this.timer = null;
      }
      if (!this.pods.size && !this.reading) this.onIdle?.();
    };
  }

  /** Called once nothing is registered and no read is out. */
  onIdle: (() => void) | null = null;
  private reading = false;

  get size(): number {
    return this.pods.size;
  }

  async tick(): Promise<void> {
    this.timer = null;
    if (!this.pods.size || this.reading) return;
    this.reading = true;
    let r: { status: number | null; out: string };
    try {
      r = await this.read(this.ns);
    } catch {
      // A read that threw fails like one kubectl refused (Codex r29).
      r = { status: null, out: "" };
    } finally {
      this.reading = false;
    }
    type Item = { metadata?: { name?: string }; timestamp?: string; containers?: { name?: string; usage?: { memory?: string } }[] };
    let items = null as Item[] | null;
    if (r.status === 0) {
      try {
        // Only an explicit list is an answer, an empty one too (Codex r38).
        const got = (JSON.parse(r.out) as { items?: unknown } | null)?.items;
        // Not a list of objects: a failed read, never a throw out of the timer (Codex r36).
        items = Array.isArray(got) && got.every((x) => x !== null && typeof x === "object") ? (got as Item[]) : null;
      } catch {
        items = null;
      }
    }
    if (items === null) {
      if (!this.failing) this.log("run.grow_metrics_unreadable");
      this.failing = true;
      this.pause = Math.min(300_000, this.pause * 2);
    } else {
      if (this.failing) this.log("run.grow_metrics_back");
      this.failing = false;
      this.pause = POLL_MS;
      const listed = new Set<string>();
      for (const it of items) {
        const name = it.metadata?.name ?? "";
        const g = this.pods.get(name);
        const b = g ? metricsBytes(it) : null;
        if (!g || b === null) continue;
        const at = Date.parse(it.timestamp ?? "");
        // A sample with no time, or older than SAMPLE_GAP_MS, says nothing
        // about now: a miss (Codex r29, r31).
        // One from the future (a clock set back later) is a miss too, before it
        // can hold the watermark ahead (Codex r33).
        if (!Number.isFinite(at) || this.now() - at > SAMPLE_GAP_MS || at - this.now() > FUTURE_SKEW_MS) continue;
        listed.add(name);
        // The same sample served again (metrics-server's own resolution is
        // coarser than POLL_MS) is no new reading: skipped, neither news nor
        // a miss (Codex).
        if (!Number.isFinite(at) || at <= (this.seen.get(name) ?? -Infinity)) continue;
        this.seen.set(name, at);
        void g.report(b, at);
      }
      for (const [pod, g] of this.pods) if (!listed.has(pod)) g.missed();
    }
    if (items === null) for (const g of this.pods.values()) g.missed();
    // Not yet known (a re-attach whose read failed) and not read this time,
    // the list failed or left it out: its own pod read is asked again here,
    // or a pod that does not grow would keep this loop alive (Codex).
    for (const g of this.pods.values()) if (g.grows() === null) void g.prime();
    // A grower that learned its pod does not grow is dropped from the read.
    for (const [pod, g] of this.pods) if (g.grows() === false) this.pods.delete(pod);
    if (this.pods.size) this.timer = this.setTimer(() => void this.tick(), this.pause);
    else this.onIdle?.();
  }
}

/** A re-attached pod's grower, or null when the pod does not grow (read
 *  once; a pod made with grow on is followed with grow off, Codex). */
export async function resumeGrower(ns: string, pod: string, deps: GrowDeps): Promise<RunGrower | null> {
  const g = new RunGrower(ns, pod, deps);
  await g.prime();
  // Kept unless the pod is known not to grow: a read that failed is asked
  // again on the next sample (Codex).
  return g.grows() === false ? (g.stop(), null) : g;
}

/** Watch one pod's memory for its grower; returns the stop. */
export function watchMemory(ns: string, pod: string, g: RunGrower, read: Reader = readPodMetrics): () => void {
  let p = pollers.get(ns);
  if (!p) {
    const made = new MemoryPoller(ns, { read });
    made.onIdle = () => {
      if (pollers.get(ns) === made) pollers.delete(ns);
    };
    pollers.set(ns, made);
    p = made;
  }
  return p.add(pod, g);
}

/** The run namespace's pod metrics, stdout alone, bounded at 20 s. */
function readPodMetrics(ns: string): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const args = ["get", "--raw", `/apis/metrics.k8s.io/v1beta1/namespaces/${encodeURIComponent(ns)}/pods?labelSelector=${encodeURIComponent(`${GROWS_LABEL}=true`)}`];
    const child = spawn(/*turbopackIgnore: true*/ process.env.FOLDRUN_KUBECTL ?? "kubectl", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ status: null, out: String(e) });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out: status === 0 ? out : err || out });
    });
  });
}

/** What the kubelet says of a resize, from the pod's status. */
export interface ResizeState {
  /** metadata.generation and status.observedGeneration: the kubelet has
   *  seen the spec once observed ≥ generation. */
  generation: number;
  observed: number;
  /** PodResizePending's generation, reason (Deferred, Infeasible) and message, if any. */
  pending: { gen: number | null; reason: string; message: string } | null;
  /** PodResizeInProgress is True (reason Error when the runtime refused). */
  inProgress: { gen: number | null; reason: string; message: string } | null;
  /** The memory request the kubelet has allocated. */
  allocated: string;
}

export type ResizeOutcome = { kind: "done" } | { kind: "waiting"; reason: string; message: string } | { kind: "error"; message: string } | { kind: "unknown" };

/** One reading of the pod's status, as the watch prints it, for the resize
 *  that made generation `gen`. A status the kubelet wrote for an earlier
 *  generation (an earlier resize's Deferred or Error) answers nothing. */
export function resizeOutcome(s: ResizeState, wanted: number, gen = 0): ResizeOutcome {
  if (s.generation < gen) return { kind: "unknown" };
  // A condition stamped with this resize's generation answers even while the
  // pod's own observedGeneration lags (Codex r21); one kept from an earlier
  // resize does not (Codex).
  const stamped = (c: { gen: number | null } | null) => !!c && c.gen !== null && c.gen >= gen;
  if (stamped(s.pending)) return { kind: "waiting", reason: s.pending!.reason, message: s.pending!.message };
  if (stamped(s.inProgress) && s.inProgress!.reason === "Error") return { kind: "error", message: s.inProgress!.message };
  if (s.observed < Math.max(gen, s.generation)) return { kind: "unknown" };
  const mine = (c: { gen: number | null } | null) => !!c && (c.gen === null || c.gen >= gen);
  if (mine(s.pending)) return { kind: "waiting", reason: s.pending!.reason, message: s.pending!.message };
  if (mine(s.inProgress) && s.inProgress!.reason === "Error") return { kind: "error", message: s.inProgress!.message };
  if (!mine(s.inProgress) && !mine(s.pending) && quantityBytes(s.allocated) === wanted) return { kind: "done" };
  return { kind: "unknown" };
}

const SEP = "|#|";
/** The watch's fields, split by SEP (kubectl's watch printer turns tabs into
 *  spaces, placement-watch.ts). */
/** Where the first whole watch record in `buf` ends: the newline after its
 *  fourth separator, so a condition message with newlines in it stays in its
 *  record (Codex r25); -1 while it is not all there. */
export function recordEnd(buf: string): number {
  let at = 0;
  for (let k = 0; k < 4; k++) {
    const j = buf.indexOf(SEP, at);
    if (j < 0) return -1;
    at = j + SEP.length;
  }
  return buf.indexOf("\n", at);
}

export const RESIZE_FIELDS =
  `jsonpath={.metadata.generation}{"${SEP}"}{.status.observedGeneration}{"${SEP}"}` +
  `{range .status.conditions[?(@.type=="PodResizePending")]}{.observedGeneration}{"/"}{.reason}{"/"}{.message}{end}{"${SEP}"}` +
  `{range .status.conditions[?(@.type=="PodResizeInProgress")]}{.observedGeneration}{"/"}{.reason}{"/"}{.message}{end}{"${SEP}"}` +
  `{.status.containerStatuses[?(@.name=="runner")].allocatedResources.memory}{"\\n"}`;

export function parseResizeLine(line: string): ResizeState | null {
  const f = line.split(SEP);
  if (f.length !== 5) return null;
  // "<observedGeneration>/<reason>/<message>": the condition's own
  // generation says which resize it describes (empty on a kubelet that does
  // not track it: then the pod's).
  const cond = (x: string) => {
    if (!x.trim()) return null;
    const [g = "", reason = "", ...rest] = x.split("/");
    const gen = Number(g);
    return { gen: g.trim() && Number.isFinite(gen) ? gen : null, reason: reason.trim(), message: rest.join("/").trim() };
  };
  const generation = Number(f[0]);
  const observed = Number(f[1]);
  return {
    generation: Number.isFinite(generation) ? generation : 0,
    observed: Number.isFinite(observed) ? observed : 0,
    pending: cond(f[2]!),
    inProgress: cond(f[3]!),
    allocated: f[4]!.trim(),
  };
}

export interface GrowDeps {
  /** kubectl, as run-k8s.ts kc. */
  kc: (args: string[], input?: string, timeoutMs?: number, opts?: { stdoutOnly?: boolean }) => Promise<{ status: number | null; out: string }>;
  /** Opens `kubectl get --watch` with these args; lines on stdout. */
  watch?: (args: string[]) => ChildProcess;
  /** What the step says (its "info" line). */
  say: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/**
 * One run pod's reservation: readings in, resizes out. At most one resize is
 * asked at a time; a reading that arrives meanwhile is kept and the newest
 * target is asked once that one is answered. A raise goes at once; a lower
 * waits QUIET_MS with no higher reading.
 */
export class RunGrower {
  private current: number | null = null;
  private floor = 0;
  private ceiling = 0;
  /** The pod's own quantities for the floor and the ceiling, sent as they
   *  are: a decimal limit (3G) rounded to MiB would be over it (Codex). */
  private floorQ = "";
  private ceilingQ = "";
  private known = false;
  private learning: Promise<boolean> | null = null;
  /** The newest reading not yet decided on (one lookup at a time, Codex). */
  private latest: number | null = null;
  private busy = false;
  /** The target of the resize being asked now. */
  private asking: number | null = null;
  private next: number | null = null;
  /** When the readings began to be below what is reserved, unbroken. */
  private lowSince: number | null = null;
  private readonly now: () => number;
  private latestAt = 0;
  private latestRaiseOnly = false;
  private blindSince: number | null = null;
  private lastMissAt: number | null = null;
  /** A raise this node said it can never hold: what is at or above it is not asked. */
  private infeasible: number | null = null;
  private blind = false;
  private lastAt: number | null = null;
  private lowMax = 0;
  private watching: ChildProcess | null = null;
  private stopped = false;
  private saidWaiting = "";
  private failedGen = -1;
  private failedTarget: number | null = null;
  private readonly kc: GrowDeps["kc"];
  private readonly say: GrowDeps["say"];
  private readonly setTimer: NonNullable<GrowDeps["setTimer"]>;
  private readonly clearTimer: (t: unknown) => void;
  private readonly watchFn: NonNullable<GrowDeps["watch"]>;

  private readonly ns: string;
  private readonly pod: string;

  constructor(ns: string, pod: string, deps: GrowDeps) {
    this.ns = ns;
    this.pod = pod;
    this.kc = deps.kc;
    // A line the step's trace could not take must not end the worker or the
    // resize it reports on (Codex r28).
    this.say = (line) => {
      try {
        deps.say(line);
      } catch {
        opsLog("warn", "run.grow_say_failed");
      }
    };
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
    this.now = deps.now ?? Date.now;
    this.watchFn = deps.watch ?? ((args) => spawn(/*turbopackIgnore: true*/ process.env.FOLDRUN_KUBECTL ?? "kubectl", args, { stdio: ["ignore", "pipe", "ignore"] }));
  }

  /** The pod's request and limit, read once: a pod that does not grow (made
   *  before grow, or with grow off) is left alone. */
  private async learn(): Promise<boolean> {
    if (this.known) return this.ceiling > 0;
    // A read that failed is asked again on the next reading (Codex): only an
    // answer decides whether this pod grows.
    const got = await this.kc(["get", "pod", this.pod, "-n", this.ns, "-o", "json"], undefined, 20_000, { stdoutOnly: true });
    if (got.status !== 0) return false;
    try {
      const p = JSON.parse(got.out) as {
        metadata?: { annotations?: Record<string, string>; generation?: number };
        status?: { containerStatuses?: { name: string; allocatedResources?: Record<string, string> }[]; conditions?: { type: string }[] };
        spec?: { containers?: { name: string; resources?: { requests?: Record<string, string>; limits?: Record<string, string> }; resizePolicy?: { resourceName: string }[] }[] };
      };
      const c = p.spec?.containers?.find((x) => x.name === "runner");
      // An answer decides, grow or not; an unreadable one (no runner in it:
      // not a pod at all) is asked again (Codex r38).
      if (!c) return false;
      this.known = true;
      const startQ = p.metadata?.annotations?.[START_ANNOTATION] ?? "";
      const limQ = c?.resources?.limits?.memory ?? "";
      const start = quantityBytes(startQ);
      const req = quantityBytes(c?.resources?.requests?.memory);
      const lim = quantityBytes(limQ);
      if (!c?.resizePolicy?.some((r) => r.resourceName === "memory") || !Number.isFinite(start) || !Number.isFinite(req) || !Number.isFinite(lim) || req > lim || start > lim) return false;
      this.floor = start;
      this.floorQ = startQ;
      this.current = req;
      this.ceiling = lim;
      this.ceilingQ = limQ;
      // A resize asked before (by a worker that rolled) and not granted yet
      // is followed, not asked again (Codex).
      const alloc = quantityBytes(p.status?.containerStatuses?.find((x) => x.name === "runner")?.allocatedResources?.memory);
      // A resize the kubelet already refused at this generation is not
      // followed again: that would re-read the error and extend the pause (Codex).
      const gen = p.metadata?.generation ?? 0;
      // Allocated but still being applied (PodResizeInProgress) counts too (Codex).
      const applying = p.status?.conditions?.some((x) => x.type === "PodResizeInProgress" || x.type === "PodResizePending") ?? false;
      // Not a generation the kubelet already refused: following that again
      // would re-read its error and hold every new target back (Codex r9, r15).
      if (Number.isFinite(alloc) && (alloc !== req || applying) && !this.busy && gen !== this.failedGen) this.followOutstanding(req, gen);
      // A refused generation is watched quietly for a late grant: its error
      // read again is no new failure, and a new resize ends this watch (Codex r18).
      else if (gen === this.failedGen && (alloc !== req || applying) && !this.busy) this.watchRecovery(req, gen);
      // The refused size itself granted later ends the spell; the old size
      // still in place after a refused patch does not (Codex r14, r15).
      if (this.failedTarget !== null && alloc === this.failedTarget && !applying) this.succeeded();
      return true;
    } catch {
      return false;
    }
  }

  private followOutstanding(target: number, gen: number): void {
    this.busy = true;
    this.asking = target;
    void this.result(target, gen, false)
      .then((o) => this.afterFirst(o, target, target, gen))
      .finally(() => this.settle());
  }

  /** The quantity sent for a target: the pod's own at the floor and the
   *  ceiling, whole MiB between (targets there are whole steps). */
  private quantityFor(target: number): string {
    if (target === this.floor) return this.floorQ;
    if (target === this.ceiling) return this.ceilingQ;
    return bytesQuantity(target);
  }

  /** A reading, measured at `at` (epoch ms; the metrics sample's own time).
   *  Readings that come while the pod is being read are folded into the
   *  newest. */
  report(bytes: number, at: number = this.now()): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.latest = bytes;
    this.latestAt = at;
    // Measured before the last miss: it may raise, never count toward a quiet spell (Codex r35).
    this.latestRaiseOnly = this.lastMissAt !== null && at < this.lastMissAt;
    if (!this.known) {
      this.learning ??= this.learn().finally(() => (this.learning = null));
      return this.learning.then((ok) => this.take(ok));
    }
    return Promise.resolve(this.take(this.ceiling > 0));
  }

  private take(ok: boolean): void {
    const bytes = this.latest;
    this.latest = null;
    if (!ok || bytes === null || this.stopped || this.current === null) return;
    // A reading from before a miss may still raise, never start a quiet spell (Codex).
    // Nor lower a raise already queued (the blind ceiling, Codex r37).
    if (this.latestRaiseOnly && targetBytes(bytes, this.floor, this.ceiling) <= Math.max(this.next ?? 0, this.asking ?? this.current)) return;
    // Only a reading taken after the last miss shows the metrics are back (Codex r32).
    // and the clock restarts from it, so a feed frozen on this sample
    // reaches the ceiling BLIND_MS after it (Codex r33).
    if (!this.latestRaiseOnly) {
      this.blindSince = null;
      this.blind = false;
      if (this.blindTimer !== null) this.clearTimer(this.blindTimer);
      this.blindTimer = null;
      this.armBlind(this.latestAt);
    }
    this.decide(bytes, this.latestAt);
  }

  private decide(bytes: number, at: number): void {
    const target = targetBytes(bytes, this.floor, this.ceiling);
    // Samples further apart than SAMPLE_GAP_MS left the sandbox unmeasured
    // between them: the quiet spell starts over (Codex).
    if (this.lastAt !== null && at - this.lastAt > SAMPLE_GAP_MS) this.lowSince = null;
    this.lastAt = at;
    // Against what has been sent (in flight, else held), never an unsent
    // queued target: the newest reading replaces that (Codex).
    const submitted = this.asking ?? this.current!;
    if (target > submitted) {
      this.cancelLower();
      this.ask(target);
      return;
    }
    // A queued lower stays while readings still support it (Codex); anything
    // else queued gives way to this reading.
    if (!(this.next !== null && this.next < submitted && target <= this.next)) this.next = null;
    if (target < submitted) {
      // Lower only on a fresh low reading after QUIET_MS of nothing but low
      // readings: a read that failed or missed the pod starts it over
      // (missed()), so an outage never lowers a busy sandbox (Codex). No
      // timer: the decision rides on a reading.
      // Measured time, not the worker's clock: a sample served again while
      // nothing measured the sandbox does not move it (Codex).
      // Lowered to the highest target the window saw, not one dip (Codex).
      if (this.lowSince === null) this.lowMax = 0;
      this.lowSince ??= at;
      this.lowMax = Math.max(this.lowMax, target);
      if (at - this.lowSince >= QUIET_MS) {
        this.lowSince = null;
        this.ask(this.lowMax);
      }
    } else {
      this.cancelLower();
    }
  }

  private cancelLower(): void {
    this.lowSince = null;
  }

  /** A read that failed or did not list this pod: no evidence it is quiet,
   *  so a queued lower is dropped too; a queued raise stays (Codex). */
  missed(): void {
    this.lastMissAt = this.now();
    this.cancelLower();
    if (this.latest !== null) this.latestRaiseOnly = true;
    if (this.next !== null && this.next < (this.asking ?? this.current ?? 0)) this.next = null;
    // Unread for BLIND_MS: the sandbox reserves its ceiling, said once, until
    // readings come back (Codex r30: one node's metrics lost must not leave
    // a busy run at its start).
    this.armBlind();
    this.checkBlind();
  }

  /** Starts the unread clock if it is not running: on registration and on
   *  each miss. Its own deadline, not the next poll's (Codex r31, r32). */
  armBlind(from: number = this.now()): void {
    if (this.blindSince !== null || this.stopped) return;
    // From the sample's own time: an old sample leaves less of the deadline (Codex r34).
    this.blindSince = Math.min(from, this.now());
    this.blindTimer = this.setTimer(() => {
      this.blindTimer = null;
      if (this.known) this.checkBlind();
      else void this.prime().then(() => this.checkBlind());
    }, Math.max(0, this.blindSince + BLIND_MS - this.now()));
  }

  private blindTimer: unknown = null;
  private checkBlind(): void {
    if (this.stopped || this.blindSince === null || this.now() - this.blindSince < BLIND_MS) return;
    if (!this.known || this.current === null || (this.asking ?? this.current) >= this.ceiling) return;
    // Said once; asked again on every miss until it holds (ask() keeps the
    // refusal pause), so a failed patch is retried (Codex r31).
    // The intent; the grant is said when the kubelet confirms it (Codex r32).
    if (!this.blind) this.say(`room: this sandbox's use cannot be read; it asks to reserve its ceiling of ${bytesWords(this.ceiling)} until it can`);
    this.blind = true;
    this.ask(this.ceiling);
  }

  /** A resize refused or unanswered: the next is not asked before this
   *  pause, which doubles from 30 s to 10 min while they keep failing, and
   *  the step hears it once per spell (Codex). */
  private refusedUntil = 0;
  private refusePause = 0;
  private refusedSaid = false;
  private failed(line: string, target: number): void {
    this.failedTarget = target;
    // A quiet spell measured against a size that may not have landed starts over (Codex).
    this.lowSince = null;
    this.lowMax = 0;
    this.known = false;
    this.refusePause = Math.min(600_000, this.refusePause ? this.refusePause * 2 : 30_000);
    this.refusedUntil = this.now() + this.refusePause;
    if (!this.refusedSaid) this.say(line);
    this.refusedSaid = true;
  }
  private succeeded(): void {
    this.failedTarget = null;
    this.refusePause = 0;
    this.refusedUntil = 0;
    this.refusedSaid = false;
  }

  private ask(target: number): void {
    if (this.now() < this.refusedUntil) return;
    // Every path (readings, the blind ceiling, a queued raise) skips a size
    // this node said it can never hold, or more (Codex r40, r41).
    if (this.infeasible !== null && target >= this.infeasible) {
      // Still a raise: a lower queued earlier is out of date (Codex r42).
      if (this.next !== null && this.next < target) this.next = null;
      return;
    }
    if (this.busy) {
      this.next = target;
      return;
    }
    if (target === this.current) return;
    this.busy = true;
    this.asking = target;
    void this.resize(target).finally(() => this.settle());
  }

  private settle(): void {
    this.busy = false;
    this.asking = null;
    const n = this.next;
    this.next = null;
    // After a patch whose outcome is unknown, nothing queued is sent: the
    // next reading reads the pod again and decides from what it holds (Codex).
    if (n !== null && !this.stopped && this.known) this.ask(n);
  }

  private async resize(target: number): Promise<void> {
    this.endWatch();
    const q = this.quantityFor(target);
    const patch = JSON.stringify({ spec: { containers: [{ name: "runner", resources: { requests: { memory: q } } }] } });
    // stderr kept for the worker's log when it fails (Codex); the generation
    // is fenced so a warning on stderr cannot be read as it.
    const r = await this.kc(["patch", "pod", this.pod, "-n", this.ns, "--subresource", "resize", "-p", patch, "-o", 'jsonpath=gen<{.metadata.generation}>gen'], undefined, 20_000);
    if (this.stopped) return;
    const genM = /gen<(\d+)>gen/.exec(r.out);
    if (r.status !== 0 || !genM) {
      // Refused, or no answer: whether it landed is unknown, so the pod is
      // read again before the next decision (Codex), after a pause.
      // An ops event: kubectl's own words may carry a pod's content (FOL-121).
      opsLog("warn", "run.grow_resize_failed", { status: r.status ?? -1 });
      this.failed(`room: this sandbox's reservation could not be moved to ${bytesWords(target)}; it keeps running as it is`, target);
      return;
    }
    const gen = Number(genM[1]);
    const was = this.current!;
    this.current = target;
    const first = await this.result(quantityBytes(q), gen, false);
    this.afterFirst(first, target, was, gen);
  }

  /** What the step hears of a resize's first answer; a held or unanswered
   *  one is followed in the background, so a later reading can still ask
   *  for something else (Codex: an unanswered resize must not block the next). */
  private afterFirst(first: ResizeOutcome, target: number, was: number, gen: number): void {
    if (this.stopped) return;
    const grew = () => {
      if (target > was) this.say(`room: this sandbox grew — ${bytesWords(target)} reserved (its ceiling ${bytesWords(this.ceiling)})`);
    };
    const refused = (message: string) => ((this.failedGen = gen), this.failed(`room: this sandbox's reservation could not be moved to ${bytesWords(target)} (${message.slice(0, 200)}); it keeps running as it is`, target));
    if (first.kind === "done") {
      this.succeeded(); // the streak ends on the kubelet's yes, not the API's (Codex)
      grew();
      this.saidWaiting = "";
    } else if (first.kind === "waiting" || first.kind === "unknown") {
      const held = first.kind === "waiting";
      void this.result(target, gen, true).then((o) => {
        // An Infeasible size granted after all (the node changed) is held now (Codex r41).
        if (this.stopped || (this.current !== target && this.infeasible !== target)) return;
        if (o.kind === "done") {
          this.current = target;
          if (this.infeasible === target) this.infeasible = null; // a smaller grant says nothing of a bigger size (Codex r42)
          this.succeeded();
          // Held if either watch told the step so (Codex).
          if (held || this.saidWaiting.startsWith(`${gen}:`)) this.say(`room: this machine had room — ${bytesWords(target)} reserved now`);
          else grew();
          this.saidWaiting = "";
        } else if (o.kind === "error") refused(o.message);
      });
    } else if (first.kind === "error") {
      refused(first.message);
    }
  }

  private watchToken = 0;
  private retry: { timer: unknown; end: () => void } | null = null;

  private endWatch(): void {
    this.watchToken += 1;
    const r = this.retry;
    this.retry = null;
    if (r) {
      this.clearTimer(r.timer);
      r.end();
    }
    this.watching?.kill();
    this.watching = null;
  }

  /** Watches the pod until the kubelet answers this resize. `follow` false:
   *  the first answer — allocated, refused, or held (said once to the step).
   *  `follow` true: a held one until it is allocated. A watch the API server
   *  ends is opened again after a pause that doubles to 30 s; a newer resize
   *  or the step's end closes it. */
  private watchRecovery(target: number, gen: number): void {
    void this.result(target, gen, true, true).then((o) => {
      if (o.kind !== "done" || this.stopped || this.current !== target) return;
      this.succeeded();
      this.say(`room: this machine had room — ${bytesWords(target)} reserved now`);
    });
  }

  private result(target: number, gen: number, follow: boolean, untilDone = false): Promise<ResizeOutcome> {
    const token = ++this.watchToken;
    return new Promise((resolve) => {
      let done = false;
      let myRetry: { timer: unknown; end: () => void } | null = null;
      const deadline = follow ? null : this.setTimer(() => finish({ kind: "unknown" }), FIRST_ANSWER_MS);
      const finish = (o: ResizeOutcome) => {
        if (done) return;
        done = true;
        if (deadline !== null) this.clearTimer(deadline);
        // This watch's own reopen, if one waits, goes with it (Codex r23).
        if (myRetry && this.retry === myRetry) {
          this.clearTimer(myRetry.timer);
          this.retry = null;
        }
        if (token === this.watchToken) {
          this.watching?.kill();
          this.watching = null;
        }
        resolve(o);
      };
      const open = (pause: number) => {
        if (this.stopped || token !== this.watchToken) return finish({ kind: "unknown" });
        let buf = "";
        // Bounded by our own timer, never kubectl's --request-timeout: inside a
        // pod that flag made kubectl skip its in-cluster config (run-k8s.ts kc, Codex).
        const c = this.watchFn(["get", "pod", this.pod, "-n", this.ns, "--watch", "-o", RESIZE_FIELDS]);
        this.watching = c;
        const bound = this.setTimer(() => c.kill(), WATCH_SEC * 1000);
        c.stdout?.on("data", (chunk: Buffer) => {
          buf += chunk.toString();
          let i: number;
          while ((i = recordEnd(buf)) >= 0) {
            const line = buf.slice(0, i).replace(/\n/g, " ");
            buf = buf.slice(i + 1);
            const s = parseResizeLine(line);
            // Output already in the pipe of a watch that was replaced or stopped is not read (Codex).
            if (!s || done || this.stopped || token !== this.watchToken) continue;
            const o = resizeOutcome(s, target, gen);
            if (o.kind === "done" || (o.kind === "error" && !untilDone)) return finish(o);
            if (o.kind === "waiting") {
              // Infeasible: what the pod holds is what it was allocated, so a
              // smaller raise that fits is asked at once, not after a quiet spell (Codex r39).
              const alloc = quantityBytes(s.allocated);
              if (o.reason === "Infeasible" && Number.isFinite(alloc) && this.current === target) {
                this.current = alloc;
                this.infeasible = target; // not asked again, nor anything above it (Codex r40)
              }
              const why = `${o.reason}${o.message ? `: ${o.message.slice(0, 200)}` : ""}`;
              // Said once per resize: a reopened watch stays quiet, a new ask is told (Codex).
              const key = `${gen}:${why}`;
              if (key !== this.saidWaiting) {
                // Deferred: the kubelet grants it when room frees, and the
                // scheduler and Karpenter count it as taken meanwhile.
                // Infeasible: this machine never can, and it counts for
                // nothing (component-helpers resource.PodRequests, Codex).
                // Neither starts a machine: the run stays where it is.
                const held = Number.isFinite(quantityBytes(s.allocated)) ? bytesWords(quantityBytes(s.allocated)) : "what it has";
                this.say(
                  o.reason === "Infeasible"
                    ? `room: this machine cannot reserve ${bytesWords(target)} for this sandbox (${why}); it keeps running with ${held} reserved, up to its ceiling of ${bytesWords(this.ceiling)}`
                    : `room: this sandbox asked to reserve ${bytesWords(target)} and this machine has no room yet (${why}); it keeps running with ${held} reserved, up to its ceiling of ${bytesWords(this.ceiling)}, and gets it when room frees`,
                );
                this.saidWaiting = key;
              }
              if (!follow) return finish(o);
            }
          }
        });
        c.on("close", () => {
          this.clearTimer(bound);
          if (done) return;
          if (this.watching === c) this.watching = null;
          if (this.stopped || token !== this.watchToken) return finish({ kind: "unknown" });
          // Kept so a stop or a new resize clears it at once (Codex).
          const timer = this.setTimer(() => {
            if (this.retry === myRetry) this.retry = null;
            myRetry = null;
            open(Math.min(30_000, pause * 2));
          }, pause);
          myRetry = { timer, end: () => finish({ kind: "unknown" }) };
          this.retry = myRetry;
        });
        c.on("error", () => {});
      };
      open(1_000);
    });
  }

  /** Reads the pod now (a re-attached one): whether it grows. */
  prime(): Promise<boolean> {
    if (this.known) return Promise.resolve(this.ceiling > 0);
    this.learning ??= this.learn().finally(() => (this.learning = null));
    // Once the pod is read, a blind deadline that ran out meanwhile acts now (Codex r35).
    return this.learning.then((ok) => (ok && this.checkBlind(), ok));
  }

  /** Whether its pod grows: null until the pod has been read. */
  grows(): boolean | null {
    return this.known ? this.ceiling > 0 : null;
  }

  /** The step is over: no more resizes, the watch closed. */
  stop(): void {
    this.stopped = true;
    this.cancelLower();
    this.endWatch();
    if (this.blindTimer !== null) this.clearTimer(this.blindTimer);
    this.blindTimer = null;
  }
}

/** The pod's start request, on the pod: the floor a grower lowers to, read
 *  back by a worker that re-attaches after a rollout. */
export const START_ANNOTATION = "foldrun.io/memory-start";
