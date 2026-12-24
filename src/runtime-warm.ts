// Build a workspace's environments when it is deployed, not when a step needs
// them.
//
// A step builds its own runtime inside its pod the first time it meets a new
// declaration (core's runtime.ts). That works, and it has two costs: the
// first scheduled step after a change waits for the install, and a package
// that will not install is found by that step, at 3am, as a failed run. So a
// deployed workspace is warmed: the worker's scheduler already hears about
// every changed workspace (markScheduleDirty, through Redis from whichever
// pod took the write), and for each one it works out the distinct runtimes
// its agents need (core's workspaceRuntimePlan — the same function the runner
// builds from) and builds any it has not built, in a short pod that mounts
// the account's runtime cache and exits.
//
// The result is written to <data>/<tenant>/.runtime-status.json, keyed by
// fingerprint, which the web tier reads for GET /v1/projects/<ws>/runtimes
// and `foldrun deploy` prints. A warm that fails fails nothing else: the step
// would have hit the same error, later and worse.
//
//   FOLDRUN_RUNTIME_WARM=0     turn it off (on by default under k8s isolation)
//   FOLDRUN_RUNTIME_WARM_MS    the most one build may take (10 min)

import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { workspaceRuntimePlan } from "../../foldrun-core/src/runner.ts";
import { fingerprint, systemInstallSh, type RuntimeSpec } from "../../foldrun-core/src/runtime.ts";
import { RUNTIME_CACHE, classDisk, heldCores, memoryGiB, resolveResources } from "../../foldrun-core/src/run-container.ts";
import { SHARED_RUNTIMES } from "../../foldrun-core/src/run-container.ts";
import { anyMemoryMi } from "../../foldrun-core/src/resources.ts";
import { kc, namespace, netOf, podNetIO, endPod, fundOneOffPod, releaseOneOffPod } from "./account-pod.ts";
import { recordAccountPodSession } from "./ledger.ts";
import { billing } from "./billing.ts";
import { entitlementOf } from "./entitlement.ts";
import { sandboxComputeCaps } from "./limits.ts";
import type { PodSize } from "./pod-sizes.ts";
import { runPodManifest, runnerImageFor, scheduledAt, sharedLayerEnabled, SHARED_SUBPATH, unschedulable } from "./run-k8s.ts";
import { expireRuntimeArchives, runtimeStoreOn, saveRuntime, SHARED_SCOPE, variantOf } from "./runtime-archives.ts";
import { withHousekeeping } from "./housekeeping.ts";
import { markList, markPut, marksInDatabase } from "./marks.ts";

export interface WarmStatus {
  ok: boolean;
  /** "ready" once built, "failed" with an error, "building" while a pod works. */
  state: "ready" | "failed" | "building";
  error: string | null;
  log: string[];
  at: string;
  workspace: string;
  agents: string[];
}

/** Warming is on AND a warm could keep what it builds. With the cache in the
 *  object store but no shared layer, a warm pod builds into the account's
 *  directory on its own disk, which goes with the pod — so none runs, and the
 *  first step builds and stores it, as it would have anyway. */
export function warmsRun(): boolean {
  return warmEnabled() && !(runtimeStoreOn() && !sharedLayerEnabled());
}

export function warmEnabled(): boolean {
  return process.env.FOLDRUN_RUN_ISOLATION === "k8s" && process.env.FOLDRUN_RUNTIME_WARM !== "0";
}

const statusFile = (tenant: string) => path.join(dataRoot(), tenant, ".runtime-status.json");

export function readWarmStatus(tenant: string): Record<string, WarmStatus> {
  let onFile: Record<string, WarmStatus> = {};
  try {
    onFile = JSON.parse(fs.readFileSync(statusFile(tenant), "utf8")) as Record<string, WarmStatus>;
  } catch {
    /* none */
  }
  if (!marksInDatabase()) return onFile;
  // Rows over the file an older release wrote: the worker writes, the web reads.
  try {
    for (const m of markList<WarmStatus>(tenant, "runtime-status")) onFile[m.key] = m.data;
  } catch {
    /* a status page without the database shows what the file had */
  }
  return onFile;
}

function writeWarmStatus(tenant: string, fp: string, status: WarmStatus): void {
  if (marksInDatabase()) return markPut(tenant, "runtime-status", fp, status);
  // Read-modify-write under one process: the queue below builds one at a
  // time, and only the worker writes this file.
  const all = readWarmStatus(tenant);
  all[fp] = status;
  const file = statusFile(tenant);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
  fs.renameSync(tmp, file);
}

/** How long a "ready" is believed before the next change re-checks it. The
 *  cache prunes entries unused for 30 days, so an old ready may be gone. */
const READY_TRUST_MS = 7 * 86_400_000;

/** Which of a workspace's runtimes still need building. */
export function needsWarm(
  plan: { fingerprint: string }[],
  status: Record<string, WarmStatus>,
  now = Date.now(),
): string[] {
  return plan
    .filter((p) => {
      const s = status[p.fingerprint];
      if (!s) return true;
      // One is on it — unless it has been "building" for longer than any
      // build may take, which is a worker that restarted mid-build.
      if (s.state === "building") return now - Date.parse(s.at) > 2 * warmMs();
      if (s.state === "failed") return true; // a change is the moment to try again
      return now - Date.parse(s.at) > READY_TRUST_MS;
    })
    .map((p) => p.fingerprint);
}

// The program the warm pod runs, as the agent user, beside the mounted cache:
// build the spec (or find it built) and print one JSON line saying how it went.
// The line also carries the bytes the pod moved (its own /proc/net/dev,
// received and sent apart, the way a step's are read): a build downloads
// packages, and the pod is gone before anyone could ask it (FOL-125, warm
// builds are billed; each direction priced apart since 3 Dec 2026).
const WARM_NET_JS =
  " const net = () => { const t = { rx: 0, tx: 0 }; try { for (const l of require(\"fs\").readFileSync(\"/proc/net/dev\", \"utf8\").split(\"\\n\")) {" +
  " const m = l.match(/^\\s*(\\S+):\\s*(.*)$/); if (!m || m[1] === \"lo\") continue;" +
  " const f = m[2].trim().split(/\\s+/).map(Number); if (f.length >= 9) { t.rx += f[0] || 0; t.tx += f[8] || 0; } } } catch { return null; } return t; };";
const WARM_JS =
  'import("@foldrun/core/runtime").then((m) => {' +
  WARM_NET_JS +
  " const r = m.prepareRuntime(process.argv[2] || \"runner\", JSON.parse(process.argv[1]));" +
  " const n = net(); console.log(JSON.stringify({ log: r.log, error: r.error, ...(n ? { netBytes: n.rx + n.tx, netInBytes: n.rx, netOutBytes: n.tx } : {}) }));" +
  " process.exit(r.error ? 1 : 0);" +
  " }).catch((e) => { console.log(JSON.stringify({ log: [], error: String(e) })); process.exit(1); });";

/** Where a stored-mode warm pod writes its build's exit code. Root's, in a
 *  directory the agent user cannot write, so only the shell that ran the
 *  build can say it is over. */
export const WARM_EXIT = "/run/foldrun-warm.exit";

type PodShape = {
  metadata: { labels: Record<string, string> };
  spec: {
    containers: {
      command: string[];
      env?: { name: string; value: string }[];
      volumeMounts?: { name: string; mountPath: string; subPath: string; readOnly?: boolean }[];
      resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
    }[];
  };
};

/**
 * The warm pod: a run pod in every respect that matters — same namespace,
 * labels (so the same network policy), hardening and RuntimeClass — with a
 * command that builds one runtime and exits.
 *
 * With the shared layer on, it builds into the platform's shared layer and
 * can write ONE entry of it: the claim's `_shared/<fingerprint>`, nothing
 * else. A package's own install script runs in here (an sdist's setup.py),
 * and it must never be able to reach another environment that other accounts
 * will execute. Only an account that declares exactly this set of packages
 * ever runs what it built — and that account asked for the same code. Off,
 * it builds into the account's own cache, as a step would.
 */
export function warmPodManifest(name: string, image: string, tenant: string, spec: RuntimeSpec, disk?: string, diskCap?: number): object {
  // Small-class cores and memory, but the disk of the biggest agent that
  // shares the runtime (the plan's `disk`): the build lands on the pod's own
  // disk when the cache is in the object store, and a heavy agent's
  // environment (manim, ffmpeg, whisper) did not fit the small class's 2Gi —
  // the pod was evicted while the result was packed, every time (22 Nov 2026).
  const pod = runPodManifest(name, image, undefined, "small", Math.ceil(warmMs() / 1000) + 60, tenant, undefined, undefined, warmLimits(disk, diskCap)) as PodShape;
  pod.metadata.labels["foldrun.io/purpose"] = "runtime-warm";
  const c = pod.spec.containers[0];
  // With the cache in the object store there is no volume: the entry is
  // built on the pod's own disk, and the pod then waits to have it packed
  // out (buildOne) instead of exiting with it.
  const stored = runtimeStoreOn();
  // Then the build really fills that disk, so it is reserved, not just
  // allowed: placed on a node short of room, disk pressure there evicts the
  // pod below its own limit.
  const lim = c.resources?.limits?.["ephemeral-storage"];
  if (stored && disk && lim && c.resources?.requests) c.resources.requests["ephemeral-storage"] = lim;
  const shared = sharedLayerEnabled() && (stored || (c.volumeMounts?.length ?? 0) > 0);
  const fp = fingerprint(spec);
  c.env = [
    { name: "FOLDRUN_WARM_SPEC", value: JSON.stringify(spec) },
    // runtime: system: first, as root — a pip package that compiles against
    // a library (pycairo against libcairo2-dev) must find it at warm time too.
    ...(spec.system?.length ? [{ name: "FOLDRUN_SYSTEM_PACKAGES", value: spec.system.join(" ") }] : []),
  ];
  const sys = spec.system?.length ? `${systemInstallSh(RUNTIME_CACHE, "/tmp")}; ` : "";
  if (shared) {
    const entry = `${SHARED_RUNTIMES}/${fp}`;
    if (!stored) c.volumeMounts = [{ name: "runtime-cache", mountPath: entry, subPath: `${SHARED_SUBPATH}/${fp}` }];
    const build =
      "runuser -u agent -- env FOLDRUN_DATA=/opt/foldrun-runtimes FOLDRUN_RUNTIME_PYTHON_IN_ENTRY=1 node -e '" +
      WARM_JS +
      "' \"$FOLDRUN_WARM_SPEC\" shared";
    c.command = [
      "sh",
      "-c",
      sys + `mkdir -p ${entry}; chown agent:agent ${entry} 2>/dev/null || true; cd /opt/runner && ` +
        (stored
          ? // Root writes the exit and waits: the worker packs the entry out
            // of the live pod, then deletes it.
            `${build}; rc=$?; echo $rc > ${WARM_EXIT}; i=0; while [ $i -lt 900 ]; do sleep 1; i=$((i+1)); done; exit $rc`
          : `exec ${build}`),
    ];
  } else {
    c.command = [
      "sh",
      "-c",
      sys + "chown agent:agent /home/agent/.foldrun/runner/.runtimes 2>/dev/null || true; " +
        "cd /opt/runner && exec runuser -u agent -- env FOLDRUN_DATA=/home/agent/.foldrun node -e '" +
        WARM_JS +
        "' \"$FOLDRUN_WARM_SPEC\" runner",
    ];
  }
  return pod;
}

// ---------------------------------------------------------------- the shared layer's upkeep

const usedFile = () => path.join(dataRoot(), ".runtime-shared-used.json");
const used = new Map<string, number>();
let usedFlushed = 0;

/**
 * A step reported "runtime <fp>: shared". The run pod cannot touch the entry
 * (its mount is read-only), so the worker keeps the last-used clock instead,
 * flushed at most once a minute; the janitor below keeps what was used.
 */
export function noteSharedUse(line: string): void {
  const m = /runtime ([0-9a-f]{16}): shared/.exec(line);
  if (!m) return;
  used.set(m[1], Date.now());
  if (Date.now() - usedFlushed < 60_000) return;
  usedFlushed = Date.now();
  try {
    const all = readUsed();
    for (const [fp, at] of used) all[fp] = Math.max(all[fp] ?? 0, at);
    fs.writeFileSync(`${usedFile()}.tmp`, JSON.stringify(all));
    fs.renameSync(`${usedFile()}.tmp`, usedFile());
  } catch {
    // a lost clock only means an entry may be rebuilt a little sooner
  }
}

function readUsed(): Record<string, number> {
  try {
    return JSON.parse(fs.readFileSync(usedFile(), "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

const maxAgeDays = () => {
  const raw = Number(process.env.FOLDRUN_RUNTIME_MAX_AGE_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : 30;
};

/** Every shared entry to keep: used by a step, or built for a workspace, within the max age. */
export function sharedKeepList(now = Date.now()): string[] {
  const cutoff = now - maxAgeDays() * 86_400_000;
  const keep = new Set<string>();
  for (const [fp, at] of Object.entries(readUsed())) if (at >= cutoff) keep.add(fp);
  for (const [fp, at] of used) if (at >= cutoff) keep.add(fp);
  let tenants: string[] = [];
  try {
    tenants = fs.readdirSync(dataRoot()).filter((n) => !n.startsWith("."));
  } catch {
    tenants = [];
  }
  for (const tenant of tenants) {
    for (const [fp, s] of Object.entries(readWarmStatus(tenant))) {
      if (s.state !== "failed" && Date.parse(s.at) >= cutoff) keep.add(fp);
    }
  }
  return [...keep];
}

// Trusted code only: it deletes, it installs nothing. Entries on the keep
// list, entries being built, and the layer's own dot-directories are left.
const JANITOR_JS =
  'const fs = require("fs"), path = require("path");' +
  " const root = process.argv[1], keep = new Set(JSON.parse(process.argv[2])), cutoff = Date.now() - Number(process.argv[3]) * 86400000;" +
  " const removed = [];" +
  " for (const n of fs.readdirSync(root)) {" +
  '  if (n.startsWith(".") || keep.has(n)) continue;' +
  "  const d = path.join(root, n);" +
  "  try {" +
  '   if (fs.existsSync(path.join(d, ".building"))) continue;' +
  '   const clock = fs.existsSync(path.join(d, ".ready")) ? fs.statSync(path.join(d, ".ready")).mtimeMs : fs.statSync(d).mtimeMs;' +
  "   if (clock < cutoff) { fs.rmSync(d, { recursive: true, force: true }); removed.push(n); }" +
  "  } catch {}" +
  " }" +
  " console.log(JSON.stringify({ removed }));";

export function janitorPodManifest(name: string, image: string, keep: string[]): object {
  const pod = runPodManifest(name, image, undefined, "small", 600, undefined) as PodShape & {
    spec: { volumes?: unknown[] };
  };
  pod.metadata.labels["foldrun.io/purpose"] = "runtime-janitor";
  // No tenant, so runPodManifest mounted nothing: this pod mounts the whole
  // shared layer, read-write — it is the only thing that ever deletes from it.
  pod.spec.volumes = [{ name: "runtime-cache", persistentVolumeClaim: { claimName: process.env.FOLDRUN_RUNTIME_CACHE_PVC } }];
  const c = pod.spec.containers[0];
  c.volumeMounts = [{ name: "runtime-cache", mountPath: SHARED_RUNTIMES, subPath: SHARED_SUBPATH }];
  c.env = [{ name: "FOLDRUN_KEEP", value: JSON.stringify(keep) }];
  c.command = [
    "sh",
    "-c",
    `cd /opt/runner && exec runuser -u agent -- node -e '${JANITOR_JS}' ${SHARED_RUNTIMES} "$FOLDRUN_KEEP" ${maxAgeDays()}`,
  ];
  return pod;
}

let lastJanitor = 0;

/** Prune the shared layer, at most once a day, behind the warm queue. */
export function maybeRunJanitor(now = Date.now()): void {
  if (!warmEnabled() || !sharedLayerEnabled() || now - lastJanitor < 86_400_000) return;
  lastJanitor = now;
  if (runtimeStoreOn()) {
    // No volume to prune: the archives nobody unpacked for the max age go.
    void behindWarms("runtime archives expiry", async () => {
      const n = await withHousekeeping("runtime-archives", () => expireRuntimeArchives());
      if (n) opsLog("info", "runtime_warm.janitor_ran", { count: n });
    });
    return;
  }
  void behindWarms("shared layer janitor", async () => {
    const { image } = runnerImageFor([], {});
    if (!image) return;
    const ns = namespace();
    const name = `foldrun-janitor-${Date.now().toString(36)}`;
    const applied = await kc(["apply", "-f", "-"], JSON.stringify(janitorPodManifest(name, image, sharedKeepList(now))));
    if (applied.status !== 0) return;
    try {
      const until = Date.now() + 10 * 60_000;
      while (Date.now() < until) {
        const phase = (await kc(["get", "pod", name, "-n", ns, "-o", "jsonpath={.status.phase}"])).out.trim();
        if (phase === "Succeeded" || phase === "Failed") break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      const logs = await kc(["logs", name, "-n", ns]);
      // The janitor's last line is {"removed": [names]}; a count is all
      // that leaves.
      let removed: number | undefined;
      try {
        const said = (JSON.parse(logs.out.trim().split("\n").at(-1) ?? "{}") as { removed?: unknown }).removed;
        removed = Array.isArray(said) ? said.length : undefined;
      } catch {
        removed = undefined;
      }
      opsLog("info", "runtime_warm.janitor_ran", { count: removed });
    } finally {
      await kc(["delete", "pod", name, "-n", ns, "--wait=false", "--ignore-not-found"]);
    }
  });
}

function warmMs(): number {
  const raw = Number(process.env.FOLDRUN_RUNTIME_WARM_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60_000;
}

/** Read the pod's one JSON line; anything else is the error. */
export function parseWarmOutput(out: string): { log: string[]; error: string | null; netBytes?: number; netInBytes?: number; netOutBytes?: number } {
  // A measured zero stays a zero; a field not sent (counters unread) or not a count stays absent (Codex).
  const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
  for (const line of out.trim().split("\n").reverse()) {
    try {
      const v = JSON.parse(line) as { log?: unknown; error?: unknown; netBytes?: unknown; netInBytes?: unknown; netOutBytes?: unknown };
      if (v && Array.isArray(v.log)) {
        const net = count(v.netBytes);
        const inB = count(v.netInBytes);
        const outB = count(v.netOutBytes);
        return { log: v.log.map(String), error: v.error ? String(v.error) : null, ...(net !== undefined ? { netBytes: net } : {}), ...(inB !== undefined ? { netInBytes: inB } : {}), ...(outB !== undefined ? { netOutBytes: outB } : {}) };
      }
    } catch {
      // not the result line
    }
  }
  return { log: [], error: out.trim().slice(-500) || "the warm pod printed nothing" };
}

/**
 * What a warm-build pod holds: it is a run pod of the "small" class, so
 * the class's own figures (cores and memory as limits, the class disk) — the
 * same a small step is billed at.
 *
 * WHO PAYS (FOL-125, decided 8 Nov 2026): the ACCOUNT. A build is the work a
 * step would otherwise do inside its own metered pod the first time it met a
 * new declaration, so warming moves that cost, it does not create it; if it
 * were free, deploying would be a way to push install time out of the meter.
 * It is bounded (one build at a time per worker, 10 minutes at most, usually
 * seconds on a mounted cache) and it shows on the usage breakdown as its own
 * "warm builds" line, so nothing is hidden. The shared-layer janitor has no
 * account and stays the platform's overhead.
 */
export function warmPodSize(disk?: string, diskCap?: number): PodSize {
  const lim = warmLimits(disk, diskCap);
  return { vcpu: heldCores(lim.cpus, process.env.FOLDRUN_RUN_ISOLATION), memGiB: memoryGiB(lim.memory), diskGiB: memoryGiB(lim.disk ?? classDisk("small")) };
}

/** The small class's figures, with extra disk for larger builds within the sandbox ceiling. */
export function warmLimits(disk?: string, diskCap?: number) {
  const lim = resolveResources("small");
  const small = anyMemoryMi(classDisk("small"));
  if (diskCap !== undefined && Math.max(small, disk ? anyMemoryMi(disk) : 0) > diskCap * 1024) {
    return { ...lim, disk: `${diskCap}Gi` };
  }
  return disk && anyMemoryMi(disk) > small ? { ...lim, disk } : lim;
}

/** A spec of system packages alone: no python or node environment to build,
 *  so no entry to keep (core prepareRuntime returns before building one). */
const systemOnly = (spec: RuntimeSpec) =>
  !spec.packages.length && !spec.npm.length && (spec.python === undefined || spec.python === false) && (spec.node === undefined || spec.node === false);

/** A warm build that exited 0, once what it built was packed (or not). A
 *  system-only spec has nothing to pack: the packages installed and that is
 *  the build. It read as "could not be stored", and a failed warm is built
 *  again, and billed, on every change of the project (staging, 19 Dec 2026). */
export function keptOutcome(spec: RuntimeSpec, log: string[], kept: string[]): { log: string[]; error: string | null } {
  if (kept.some((l) => l.includes("kept for the next step")) || systemOnly(spec)) return { log: [...log, ...kept], error: null };
  return { log: [...log, ...kept], error: kept.find((l) => l.includes("not kept")) ?? "the built environment could not be stored" };
}

/** How one warm ended, for the ops log. A warm the organization's balance
 *  or billing refused ("not warmed: …") is not a fault: it was logged as an
 *  error on every deploy for test organizations with no credits (dev,
 *  22 Dec 2026). The runtime page still shows the refusal in its words. */
export function warmOutcome(error: string | null): "ready" | "refused" | "failed" {
  if (!error) return "ready";
  return error.startsWith("not warmed:") ? "refused" : "failed";
}

async function buildOne(tenant: string, spec: RuntimeSpec, disk: string, diskCap?: number): Promise<{ log: string[]; error: string | null }> {
  // Warming is best effort. Retry later when billing cannot be read.
  const ent = (await entitlementOf(tenant)).kind;
  if (ent === "unreadable") return { log: [], error: "not warmed: new paid work waits on this organization" };
  // Slim when there is one: warming never browses, and it is the image most
  // steps that use this runtime will run on anyway.
  const { image } = runnerImageFor([], {});
  if (!image) return { log: [], error: "no runner image configured (FOLDRUN_RUNNER_IMAGE)" };
  const ns = namespace();
  const name = `foldrun-warm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  // The rates in force when the pod is made are the ones it is billed at.
  // The team's payer rule stamped too: a cloud payer's build is the credits' (S8; Codex).
  const pricing = billing().priceSnapshot?.(tenant) ?? null;
  const startedAt = new Date();
  let net: { netBytes: number; netInBytes?: number; netOutBytes?: number } = { netBytes: 0 };
  let ran = false;
  let placed: number | null = null;
  let seenAt: number | null = null;
  // The manifest first: one that cannot be built takes no hold (Codex r5).
  const manifest = JSON.stringify(warmPodManifest(name, image, tenant, spec, disk, diskCap));
  const size = warmPodSize(disk, diskCap);
  // Its time held from the top-ups first, once plan credit pays Claude only
  // (FOL-784): the poll's bound, the pod's own minute past it, and the
  // packing and clean-up after (Codex r4).
  const unfunded = await fundOneOffPod(tenant, "warm", name, warmMs() / 1000 + 180, size, pricing);
  if (unfunded) return { log: [], error: `not warmed: ${unfunded}` };
  const applied = await kc(["apply", "-f", "-"], manifest);
  if (applied.status !== 0) {
    // Let go only when the pod is surely not there; an apply whose answer
    // was lost keeps its hold for the sweep (Codex r5).
    const there = await kc(["get", "pod", name, "-n", namespace(), "--ignore-not-found", "-o", "name"]);
    if (there.status === 0 && !there.out.trim()) await releaseOneOffPod(tenant, "warm", name);
    return { log: [], error: `warm pod create failed: ${(applied.err || applied.out).slice(0, 300)}` };
  }
  try {
    const until = Date.now() + warmMs();
    const stored = runtimeStoreOn() && sharedLayerEnabled();
    let phase = "";
    let exit: string | null = null;
    while (Date.now() < until) {
      const got = await kc(["get", "pod", name, "-n", ns, "-o", "jsonpath={.status.phase}"]);
      phase = got.out.trim();
      // Past Pending it holds a node: note when it was placed, now, so the
      // bill does not hang on one lookup at the end.
      if (!ran && phase && phase !== "Pending") {
        ran = true;
        seenAt = Date.now();
        placed = await scheduledAt(ns, name).catch(() => null);
      }
      if (phase === "Succeeded" || phase === "Failed") break;
      if (stored && phase === "Running") {
        const said = await kc(["exec", "-n", ns, name, "--", "cat", WARM_EXIT]);
        if (said.status === 0 && /^\d+$/.test(said.out.trim())) {
          exit = said.out.trim();
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    const logs = await kc(["logs", name, "-n", ns]);
    const result = parseWarmOutput(logs.out);
    // Each way only as the line said it: a line with a total alone stays
    // a total (Codex), not two measured zeros.
    net = { netBytes: result.netBytes ?? 0, ...(result.netInBytes !== undefined ? { netInBytes: result.netInBytes } : {}), ...(result.netOutBytes !== undefined ? { netOutBytes: result.netOutBytes } : {}) };
    // A line that says bytes moved proves the pod ran, as a counter read does.
    if ((result.netInBytes ?? 0) > 0 || (result.netOutBytes ?? 0) > 0 || (result.netBytes ?? 0) > 0) ran = true;
    // No line to say it (the build was cut off at its deadline, still
    // running): ask the pod's own counters before it goes (Codex, 3 Dec
    // 2026 — a timed-out build that downloaded packages read as nothing).
    // Asked whatever the polls said: one can fail, or the pod start in the
    // gap after the last (Codex). A pod never started answers nothing.
    if (result.netInBytes === undefined && result.netOutBytes === undefined) {
      const io = await podNetIO(name, ns).catch(() => null);
      if (io) {
        net = netOf(io);
        // A pod that moved bytes ran: its session is billed even if every
        // poll and the placement lookup missed it (Codex). An empty answer
        // proves nothing.
        if (io.rx > 0 || io.tx > 0) ran = true;
      }
    }
    if (exit !== null) {
      // Built on the pod's own disk: pack it into the store before the pod goes.
      if (exit === "0" && !result.error) {
        const fp = fingerprint(spec);
        const kept = await saveRuntime({ tenant, scope: SHARED_SCOPE, spec, state: { variant: variantOf(image), fp, env: null, sysGens: [], lines: [] }, place: { ns, pod: name } });
        return keptOutcome(spec, result.log, kept);
      }
      return { log: result.log, error: result.error ?? `the build exited ${exit}` };
    }
    if (phase !== "Succeeded" && phase !== "Failed") {
      // A pod the scheduler never placed says why (FOL-52): the build reserves
      // its disk on a node (request = limit), and a node short of room for it
      // left only "pod Pending" in the status, which reads as a slow build.
      const room = !phase || phase === "Pending" ? await unschedulable(ns, name).catch(() => null) : null;
      const asked = warmLimits(disk, diskCap).disk ?? classDisk("small");
      return { log: result.log, error: `the build did not finish in ${Math.round(warmMs() / 60000)} minutes (pod ${phase || "unknown"}${room ? ` — it asks for ${asked} of disk and was not placed: ${room}` : ""})` };
    }
    // A stored build waits to be packed out and never ends by itself: a pod
    // that ended before it said its exit was evicted or killed, and whatever
    // its log claims, nothing was kept.
    if (stored) return { log: result.log, error: result.error ?? `the build pod ended (${phase}) before its result was kept` };
    return result;
  } finally {
    // Billed from when the pod was placed, not from the request: one that
    // waited for a node with room held nothing, and one never placed is not
    // billed at all.
    if (placed === null) {
      // Placed in the last poll's gap, or the first look failed: once more.
      const late = await scheduledAt(ns, name).catch(() => null);
      if (late !== null) [ran, placed] = [true, late];
    }
    const remove = () => kc(["delete", "pod", name, "-n", ns, "--wait=false", "--ignore-not-found"]);
    // The account pays for the seconds the pod held and the bytes it moved,
    // whether the build worked or not: the capacity was used either way.
    // Keyed by the pod and its start, so it is written once.
    if (!ran) {
      await remove();
      await releaseOneOffPod(tenant, "warm", name);
    } else {
      // Seen on a node but its placement time unreadable: from when it was
      // first seen running, never from the request (it may have waited).
      const from = new Date(Math.max(placed ?? seenAt ?? Date.now(), startedAt.getTime()));
      const secs = Math.max(1, (Date.now() - from.getTime()) / 1000);
      const session = { kind: "warm", podName: name, secs, ...net, from: from.toISOString(), ...size, pricing };
      const failed = (err: unknown) => (opsError("runtime_warm.bill_failed", err, { tenant }, "warn"), true);
      // Nothing sweeps a build's pod: it goes even when its session could not
      // be written down, and is charged now or not at all.
      if (!(await endPod(tenant, session, async () => (await remove(), true)).catch(failed))) {
        await remove();
        await recordAccountPodSession(tenant, session).then(() => releaseOneOffPod(tenant, "warm", name), failed);
      }
    }
  }
}

// One build at a time per worker: warming is background work and must never
// crowd out the steps it exists to speed up.
let chain: Promise<void> = Promise.resolve();
const queued = new Set<string>();
/** The most disk asked for a queued build: two projects of one account can
 *  share a runtime, and the one queued first may be the smaller. Read when
 *  the build starts, so the bigger ask is the one built. */
const wantDisk = new Map<string, string>();
/** A bigger ask that came while the build was already running. */
const lateDisk = new Map<string, string>();
/** A late ask worth another attempt: more disk than the pod that just tried
 *  had, once the small-class floor is applied to both. */
export function nextDisk(late: string | undefined, tried: string, diskCap?: number): string | null {
  if (!late) return null;
  const have = anyMemoryMi(warmLimits(tried, diskCap).disk ?? classDisk("small"));
  return anyMemoryMi(warmLimits(late, diskCap).disk ?? classDisk("small")) > have ? late : null;
}
const bigger = (a: string | undefined, b: string) => (a && anyMemoryMi(a) >= anyMemoryMi(b) ? a : b);

/**
 * Put a task at the back of the line. The catch is what keeps the line
 * going: a bare `chain.then(task)` that rejected — a status file that would
 * not write, kubectl not there — left `chain` rejected, and every warm and
 * janitor queued after it was skipped until the process restarted.
 * Returns the chain for a caller (a test) that wants to wait on it.
 */
export function behindWarms(label: string, task: () => Promise<void>): Promise<void> {
  chain = chain.then(task).catch((err) => {
    opsError("runtime_warm.failed", err, { op: label });
  });
  return chain;
}

/**
 * A workspace changed: build whatever runtimes it needs that are not built.
 * Called from the scheduler for every workspace marked dirty. Returns at
 * once; the builds run behind it, one at a time.
 */
export function warmWorkspace(tenant: string, workspace: string): void {
  if (!warmsRun()) return;
  let plan: ReturnType<typeof workspaceRuntimePlan>;
  try {
    plan = workspaceRuntimePlan(tenant, workspace);
  } catch (err) {
    opsError("runtime_warm.plan_failed", err, { tenant, workspace }, "warn");
    return;
  }
  const todo = new Set(needsWarm(plan, readWarmStatus(tenant)));
  for (const entry of plan) {
    const key = `${tenant}\t${entry.fingerprint}`;
    if (queued.has(key)) {
      if (wantDisk.has(key)) wantDisk.set(key, bigger(wantDisk.get(key), entry.disk));
      else lateDisk.set(key, bigger(lateDisk.get(key), entry.disk));
      continue;
    }
    if (!todo.has(entry.fingerprint)) continue;
    queued.add(key);
    wantDisk.set(key, entry.disk);
    const base = { workspace, agents: entry.agents, log: [] as string[] };
    writeWarmStatus(tenant, entry.fingerprint, { ...base, ok: false, state: "building", error: null, at: new Date().toISOString() });
    void behindWarms(`${tenant}/${workspace} ${entry.fingerprint}`, async () => {
      try {
        const { diskGiB: diskCap } = await sandboxComputeCaps(tenant);
        const disk = wantDisk.get(key) ?? entry.disk;
        wantDisk.delete(key); // started: a later ask is a later build
        let r = await buildOne(tenant, entry.spec, disk, diskCap);
        // It failed, and a bigger ask came while it ran: again at that size
        // rather than leave the bigger project with no build at all — and
        // again after that while asks keep coming bigger than the pod just
        // tried (compared after the small-class floor, so an ask the pod
        // already met is not a second billable attempt).
        for (let tried = disk; r.error; ) {
          const late = nextDisk(lateDisk.get(key), tried, diskCap);
          if (!late) break;
          lateDisk.delete(key);
          tried = late;
          r = await buildOne(tenant, entry.spec, late, diskCap);
        }
        writeWarmStatus(tenant, entry.fingerprint, {
          ...base,
          ok: !r.error,
          state: r.error ? "failed" : "ready",
          error: r.error,
          log: r.log,
          at: new Date().toISOString(),
        });
        // An install that failed says so in its own words to the account
        // (the workspace's runtime page); here, which and whether.
        const outcome = warmOutcome(r.error);
        opsLog(outcome === "failed" ? "error" : "info", "runtime_warm.layer", { tenant, workspace, fingerprint: entry.fingerprint, outcome });
      } catch (err) {
        writeWarmStatus(tenant, entry.fingerprint, {
          ...base,
          ok: false,
          state: "failed",
          error: err instanceof Error ? err.message : String(err),
          at: new Date().toISOString(),
        });
      } finally {
        queued.delete(key);
        wantDisk.delete(key);
        lateDisk.delete(key);
      }
    });
  }
}

/**
 * What a workspace's runtimes look like right now, for the API and the CLI:
 * every runtime its agents need, with the last warm's outcome, or "pending"
 * when none has been recorded yet.
 */
export function workspaceRuntimeReport(tenant: string, workspace: string) {
  const status = readWarmStatus(tenant);
  return workspaceRuntimePlan(tenant, workspace).map((p) => {
    const s = status[p.fingerprint];
    return {
      fingerprint: p.fingerprint,
      agents: p.agents,
      python: p.spec.python ?? null,
      packages: p.spec.packages,
      npm: p.spec.npm,
      system: p.spec.system ?? [],
      rejected: p.spec.rejected ?? [],
      state: s ? s.state : warmsRun() ? "pending" : "on first run",
      error: s?.error ?? null,
      at: s?.at ?? null,
    };
  });
}
