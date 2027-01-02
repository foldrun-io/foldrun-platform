// The Kubernetes executor: the same step isolation as run-container.ts,
// spoken to a cluster instead of a docker daemon. Selected with
// FOLDRUN_RUN_ISOLATION=k8s; this is what replaces the dind sidecar — pods
// scheduled by the cluster, gVisor via runtimeClassName, egress policy via
// NetworkPolicy on the run namespace.
//
// Same protocol, same driver, same image, same copy-out filter. What
// differs is plumbing: a pod cannot be created stopped the way a container
// can, so the pod starts as a shim that waits for a `go` marker; the files
// are copied in while it idles, the marker released, the driver's JSONL
// read from `kubectl logs -f`, and the pod holds after finishing until the
// host acknowledges the copy-out — a terminated pod cannot be copied from.
//
//   FOLDRUN_RUNNER_IMAGE      required — the runner image, already in the
//                             cluster (k3d image import / a registry)
//   FOLDRUN_RUNNER_SLIM_IMAGE optional — the same image without browsers,
//                             for steps that grant no browsing (runnerImageFor)
//   FOLDRUN_K8S_NAMESPACE     default foldrun-runs
//   FOLDRUN_KUBECTL           default kubectl (kubeconfig from the env)
//   FOLDRUN_RUNNER_RUNTIME    a RuntimeClass name, e.g. gvisor

import { startTicker } from "./start-ticker.ts";
import { watchPlacement, type PlacementWatch } from "./placement-watch.ts";
import { stageFromHead } from "./stage-from-head.ts";
import { pinRunBase, repinRunBase } from "../../foldrun-core/src/workspace-revisions.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { markCollecting, stepKey } from "./collect-mark.ts";
import { stepWaitAllowanceSec } from "../../foldrun-core/src/operator.ts";
import { setLongTimeout } from "../../foldrun-core/src/long-timeout.ts";
import { noteSharedUse } from "./runtime-used.ts";
import { refusedLine, keptLine, type RefusedPath } from "../../foldrun-core/src/copy-back.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  applyContainerChanges,
  hashTree,
  writeHandedIn,
  readHandedIn,
  dropHandedIn,
  writeBaseRevision,
  readBaseRevision,
  mtimeManifest,
  APPLY_MTIMES_JS,
  parseDriverLine, parseDriverRecord, displayDeclaredOf,
  parseDriverMark,
  timingLine,
  resolveResources,
  classDisk,
  k8sMemory,
  RUN_LABEL,
  RUNTIME_CACHE,
  rootStartSh,
  agentStartSh,
  aptSnapshotKey,
  SHARED_RUNTIMES,
  retiredScriptPath,
  stageLibrary,
  stagePinned,
  pinnedTreeChanged,
  type ContainerStepOutcome,
  type RunInContainerArgs,
  type StepLimits,
  type StepTiming,
  type StartupPhases,
} from "../../foldrun-core/src/run-container.ts";
import { copyForStep, warmTree } from "../../foldrun-core/src/file-sha.ts";
import { safeTenantSegment, rootEnvShell, ROOT_SHELL_GUARD_SH } from "../../foldrun-core/src/runtime.ts";
import { POD_EVENTS_ENV, POD_EVENTS_FILE, POD_ONLY_ENV, slimBrowseBlocker } from "../../foldrun-core/src/browser-pod.ts";
import { BROWSER_CONFINED_ENV } from "../../foldrun-core/src/browse-egress.ts";
import { ACCOUNT_LABEL, accountSegment, ensureSearchPod, perAccountSearchEnabled, searchUrl } from "./search-k8s.ts";
import { SEARCH_DOOR_ENV, SEARCH_HELD_ENV } from "../../foldrun-core/src/search-egress.ts";
import { hostedBrowserDefault } from "./browser-default.ts";
import { browserWs, ensureBrowserPod, perAccountBrowserEnabled } from "./browser-k8s.ts";
import { issueBootstrap } from "./live-control-door.ts";
import { takeoverEnabled } from "./live-control.ts";
import { setting } from "./settings.ts";
import { BROWSE_SERVICE_ENV, browseDoorUrl, browseServiceOn, leaseTokenOf } from "./browse-door.ts";
import { deleteBrowsePod, ensureBrowsePod } from "./browse-service.ts";
import { egressCaConfigMapName, egressCaPemOf, ensureEgressCaConfigMap, SYSTEM_CA_LINE, withSystemCaTrust } from "./egress-ca-trust.ts";
import { NETWORK_LABEL, parseNetDev, runnerPriority, runnerRuntime } from "./account-pod.ts";
import { DNS_LABEL, DNS_OPEN_LINE, DNS_WALLED_LINE, dnsWallEnabled, egressHostAliases, resumedDnsLine, walledDnsSpec, type HostAlias } from "./run-dns.ts";
import { admitPod, anyRoomLimit, memGiB, roomFor, roomLimits, stopWaitingFor, tooBig, WORKSPACE_LABEL, type PodLike, type RoomLimits, type RoomWaiter } from "./pod-room.ts";
import { accountCompute, roomWaiting, runCompute, workspaceCompute, type ComputePool } from "./limits.ts";
import { RunGrower, growsFrom, resumeGrower, watchMemory, withGrow } from "./run-grow.ts";
import { isGalleryWeb } from "../../foldrun-core/src/browser-events.ts";
import { grantsBrowsing, webActionAllowed } from "../../foldrun-core/src/step-limits.ts";
export { grantsBrowsing, webActionAllowed };
import { diskQuantityMi } from "../../foldrun-core/src/resources.ts";

/** A deadline outside the step (the pod's activeDeadlineSeconds, the
 *  worker's backstop): its `timeout:`, room for the paid waiting for
 *  people's answers the step has left (FOL-654: those waits stop the step's
 *  own clock, and share one allowance per step, retries included),
 *  and `marginSec`. Whole seconds, rounded up: activeDeadlineSeconds takes an
 *  integer, and `ask: {timeout: 30.5}` is a valid duration. No `timeout:`,
 *  no deadline. */
export function stepDeadlineSec(input: { browserWaitSec?: number; timeoutSec?: number; ask?: { timeoutSec: number; waitLeftSec?: number } | null; hookAsk?: { timeoutSec: number; waitLeftSec?: number } | null }, marginSec: number): number | undefined {
  return input.timeoutSec ? Math.ceil(input.timeoutSec + stepWaitAllowanceSec(input) + marginSec) : undefined;
}

/** On a test run's pod; the label the run namespace's deny-world policy selects on. */
/**
 * May a person be offered this step's live browser (FOL-822)? A recorded
 * (FOLDRUN_BROWSER_VIDEO), vendor-run, deny-listed or extension-loading
 * browser is not driven by our controller. `capture:` is not a condition:
 * it says what tool calls record, and a person's input never passes through
 * a tool call. Its default is "full", so refusing it turned takeover off for
 * every project (found on dev, 20 Dec 2026).
 */
export function takeoverEligible(o: { waitSec: number; variant: string; test?: boolean; input: { command?: unknown; scripts: { name: string }[] }; env: Record<string, string | undefined> }): boolean {
  const e = o.env;
  return o.waitSec > 0 && o.variant === "full" && !o.test && !o.input.command && grantsBrowsing(o.input.scripts, e as Record<string, string>) &&
    e.FOLDRUN_BROWSER_LIVE_VIEW !== "0" && !e.FOLDRUN_BROWSER_VIDEO && !e.FOLDRUN_BROWSER_VENDOR &&
    !e.FOLDRUN_BROWSER_DENY && !e.FOLDRUN_BROWSER_EXTENSIONS;
}

export const TEST_LABEL = "foldrun.io/test";
import { isPlatformPath, listTenants, readRun } from "../../foldrun-core/src/store.ts";
import { overlayTestWrites } from "../../foldrun-core/src/test-mode.ts";
import { resolveRunPath } from "../../foldrun-core/src/script-tools.ts";
import { snapshotEntries } from "./snapshots.ts";
import { restoreRuntime, runtimeStoreOn, saveRuntime, type RestoreState } from "./runtime-archives.ts";
import { keepSharedTree } from "./shared-agent.ts";
import { clearSnapshotOutputs, keepSnapshotOutputs, legacyHandedIn, makeSnapshotPatch, placeSnapshotPatch, sharedOutputsPath, snapshotKey, SNAPSHOT_REQUIRED } from "./snapshot-patch.ts";
import { refusalText } from "../../foldrun-core/src/run-output-refusal.ts";
import type { RefusedOutput } from "../../foldrun-core/src/store.ts";
import { stageRunInputs } from "../../foldrun-core/src/storage.ts";
import { UNCHANGED_TAR_JS, handedLargeFiles, leftOutLine, storageLeftOut } from "../../foldrun-core/src/step-storage.ts";
import { INPUTS_DIR, stagedLine } from "../../foldrun-core/src/run-inputs.ts";
import { textBesideInputs } from "../../foldrun-core/src/input-text.ts";
import { platform as corePlatform } from "../../foldrun-core/src/platform.ts";
import { kubectl } from "./kubectl.ts";

const namespace = () => process.env.FOLDRUN_K8S_NAMESPACE ?? "foldrun-runs";
/**
 * The claim backing the dependency cache, in the *run* namespace — PVCs are
 * namespaced, so the platform's own foldrun-data claim is not reachable from
 * here even though it is on the same disk. Unset means no cache: every step
 * installs fresh, which is exactly the behaviour that shipped before this.
 * That default matters, because a name pointing at a claim that does not
 * exist leaves every run pod Pending, and a slow platform beats a stopped one.
 */
export const cachePvc = () => process.env.FOLDRUN_RUNTIME_CACHE_PVC ?? "";

/** The claim's sub-directory holding the platform's shared runtime layer.
 *  A leading underscore can never be a tenant (safeTenantSegment requires a
 *  letter or digit first), so it cannot collide with an account's cache. */
export const SHARED_SUBPATH = "_shared";

/** Is the shared layer on? It needs the cache claim, and can be turned off. */
export const sharedLayerEnabled = () => (Boolean(cachePvc()) || runtimeStoreOn()) && process.env.FOLDRUN_RUNTIME_SHARED_CACHE !== "0";

/**
 * One claim per account instead of one sub-directory per account — set in
 * prod, where the claim's StorageClass makes an EFS access point for each
 * (manifests/prod/storage.yaml, `efs-account`). A subPath keeps accounts apart
 * only while the kubelet's subPath handling holds; an access point is the
 * filesystem itself refusing a path outside the account's own root, so a
 * sandbox that escaped its mount still cannot read or poison another
 * account's environments. Unset (the box, NFS): the shared claim and its
 * per-account sub-directories, exactly as before. The platform's shared
 * read-only layer stays on the shared claim either way.
 */
export const accountCacheClass = () => process.env.FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS ?? "";

/** The account's own cache claim: `rtc-<account label>`, a valid name by
 *  construction (the label is [a-z0-9-], at most 40). */
export function accountCacheClaim(tenant: string): string | null {
  const seg = accountSegment(tenant);
  return seg ? `rtc-${seg}` : null;
}

export function accountCachePvcManifest(tenant: string, storageClass: string): object | null {
  const claim = accountCacheClaim(tenant);
  if (!claim) return null;
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: { name: claim, namespace: namespace(), labels: { app: "foldrun-runtime-cache", [ACCOUNT_LABEL]: accountSegment(tenant)! } },
    spec: {
      accessModes: ["ReadWriteMany"],
      storageClassName: storageClass,
      // EFS is elastic; the number only has to satisfy the claim.
      resources: { requests: { storage: "20Gi" } },
    },
  };
}

// Claims this process has already applied: a kubectl round trip per step to
// re-apply an unchanged claim is latency on every step for nothing.
const ensuredClaims = new Set<string>();

/** Make sure the account's claim exists before a pod names it — a pod naming
 *  a missing claim sits Pending until the step's watch gives up. */
async function ensureAccountCache(tenant: string | undefined, kc: (args: string[], input?: string) => Promise<{ status: number | null; out: string }>): Promise<void> {
  const klass = accountCacheClass();
  if (!klass || !cachePvc() || !tenant || runtimeStoreOn()) return;
  const manifest = accountCachePvcManifest(tenant, klass);
  const claim = accountCacheClaim(tenant);
  if (!manifest || !claim || ensuredClaims.has(claim)) return;
  const r = await kc(["apply", "-f", "-"], JSON.stringify(manifest));
  if (r.status !== 0) throw new Error(`runtime cache claim ${claim} could not be created:\n${r.out.slice(0, 600)}`);
  ensuredClaims.add(claim);
}

// The shim the pod runs. Stages: wait for files, take the env, hand the
// tree to the agent user, run the driver, then hold for the ack so the
// workspace can be copied out of a still-live container.
// The wait for `go` is bounded (10 minutes): if the platform dies between
// creating the pod and writing the marker, the shim exits instead of holding
// its reservation forever — the one orphan a step deadline used to reap, now
// that a step with no \`timeout:\` carries none.
/** The driver's `done` line in a whole log, if it wrote one. */
export function doneInLog(log: string): (ContainerStepOutcome & { e: "done" }) | null {
  for (const line of log.split("\n")) {
    const parsed = parseDriverLine(line);
    if (parsed && parsed.e === "done") return parsed as ContainerStepOutcome & { e: "done" };
  }
  return null;
}

/** Where the driver keeps its outcome beside the log line (core run-container.ts DRIVER, FOL-374). */
export const DONE_FILE = "/opt/runner/job/done.json";

/** Reads of done.json that the cluster may fail before the step is failed. */
const KEPT_TRIES = 5;

/** The most of done.json the platform will read: a long result is a few MB. */
export const DONE_FILE_MAX = 16 * 1024 * 1024;

// The file is in a folder the step's own commands can write, so it is read
// as the agent user, never through a link, never from a FIFO or a device,
// and never more than DONE_FILE_MAX (Codex, FOL-374): exit 3 = no file,
// 4 = refused (a link, not a regular file, too large, not readable); any
// other open error and any other exit is the read failing — tried again.
export const KEPT_READER = `const fs=require("fs");const c=fs.constants;let fd;try{fd=fs.openSync(${JSON.stringify(DONE_FILE)},c.O_RDONLY|c.O_NOFOLLOW|c.O_NONBLOCK)}catch(e){const k=e&&e.code;process.exit(k==="ENOENT"?3:k==="ELOOP"||k==="EMLINK"||k==="EACCES"||k==="EPERM"||k==="EISDIR"?4:5)}const st=fs.fstatSync(fd);if(!st.isFile()||st.size>${DONE_FILE_MAX})process.exit(4);const b=Buffer.alloc(st.size);let n=0;while(n<st.size){const r=fs.readSync(fd,b,n,st.size-n,null);if(!r)break;n+=r}process.stdout.write(b.subarray(0,n));`;

/** The outcome the driver kept in done.json: read, confirmed absent or unusable, or not readable this time. */
export async function readKeptOutcome(
  ns: string,
  name: string,
): Promise<{ kind: "done"; done: ContainerStepOutcome & { e: "done"; n?: number } } | { kind: "none"; why: string } | { kind: "retry"; why: string }> {
  const r = await kcBytes(["exec", "-n", ns, name, "--", "runuser", "-u", "agent", "--", "node", "-e", KEPT_READER], 60_000, DONE_FILE_MAX + 1);
  if (r.status === 3) return { kind: "none", why: "no done.json to read it from" };
  if (r.status === 4) return { kind: "none", why: "done.json is not a regular file of at most 16 MB" };
  if (r.status !== 0) return { kind: "retry", why: `done.json could not be read (${r.stderr.trim().split("\n").pop()?.slice(0, 200) || `exit ${r.status}`})` };
  // stdout alone, as bytes, decoded once: a warning on stderr or a character
  // split across chunks must not change the outcome (Codex).
  // The whole file is one done line, or it is not an outcome (Codex).
  // With its sequence number (FOL-717): a numbered pod applies it under the same rule as the log's done line.
  const one = parseDriverRecord(r.stdout.toString("utf8").trim());
  return one?.e === "done" ? { kind: "done", done: one as ContainerStepOutcome & { e: "done"; n?: number } } : { kind: "none", why: "done.json does not hold a done line" };
}

/** Whether the log holds a done line that does not parse — the driver began
 *  its outcome and the line was cut. */
export function doneLineStarted(log: string): boolean {
  return log.split("\n").some((line) => {
    const t = line.trim();
    return t.startsWith('{"e":"done"') && !parseDriverLine(t);
  });
}

/** The sentence for a driver that exited with no result: its exit code and
 *  the last lines it said that were not the protocol — stderr, where a
 *  crash explains itself. */
export function exitedWithoutResult(exitCode: string, log: string, kept = "no done.json to read it from"): string {
  if (doneLineStarted(log)) {
    const cut = log.split("\n").map((l) => l.trim()).filter((l) => l.startsWith('{"e":"done"')).pop() ?? "";
    return `the step's program exited (code ${exitCode.trim() || "?"}) and its result line was cut off in the log (${Buffer.byteLength(cut, "utf8")} bytes arrived), ${kept}`;
  }
  const said = log.split("\n").map((l) => l.trim()).filter((l) => l && !parseDriverLine(l)).slice(-6).map((l) => l.slice(0, 300));
  return `the step's program exited (code ${exitCode.trim() || "?"}) without reporting a result${said.length ? `: ${said.join(" · ")}` : ""}`;
}

/** How often a live step is checked for a driver that exited without a done
 *  line, and how long a done line gets to arrive after the exit. */
const exitWatchMs = () => Number(process.env.FOLDRUN_K8S_EXIT_WATCH_MS) || 30_000;
// How often a step's log stream asks whether its drive was superseded (an
// in-memory flag, so cheap).
const letGoWatchMs = () => Number(process.env.FOLDRUN_K8S_LET_GO_WATCH_MS) || 1_000;
const exitGraceMs = () => Number(process.env.FOLDRUN_K8S_EXIT_GRACE_MS ?? 10_000);

/** How long after pod Ready to wait before the first exec, to let the CNI
 *  program the pod's NetworkPolicy (see where it is used). FOLDRUN_POLICY_FLOOR_MS
 *  overrides the 2000 ms default; 0 is allowed (a CNI proven to enforce from
 *  Ready). Not a plain `Number(env) || 2000`: that would turn a deliberate 0
 *  back into 2000. Anything that is not a whole, non-negative number of
 *  milliseconds is ignored, with a warning, and the default stands. */
export const policyFloorMs = (): number => {
  const raw = process.env.FOLDRUN_POLICY_FLOOR_MS;
  if (raw === undefined || raw === "") return 2000;
  // Digits only — no sign, decimal, exponent or whitespace, so "2e3" and " "
  // (both of which Number() would quietly accept) are rejected, not surprises.
  if (!/^\d+$/.test(raw)) {
    // FOLDRUN_POLICY_FLOOR_MS is not a whole number of milliseconds ≥ 0: 2000 is used.
    opsLog("warn", "settings.policy_floor_invalid", { ms: 2000 });
    return 2000;
  }
  return Number(raw);
};

// mark: a start-up phase ending, as the JSON line the worker reads
// (run-container.ts#parseDriverMark). GNU date's %3N is milliseconds; a date
// without it prints a non-number, and the worker drops the line.
//
// This shell is root, and its environment is the pod spec's and the image's
// alone (FOL-130). The step's env.sh is read by the agent's shell after the
// drop (agentStartSh) and root's start-up reads only root-env.sh, the proxy's
// lines: until 5 Nov 2026 this shell sourced env.sh itself, so a secret named
// LD_PRELOAD or PATH, pointing into the agent-writable runtime cache, steered
// the chown, the runuser and the egress CA lines as root.
export const SHIM = `${ROOT_SHELL_GUARD_SH}
mark() { printf '{"e":"mark","name":"%s","at":%s}\\n' "$1" "$(date +%s%3N)"; }
i=0; while [ ! -f /opt/runner/job/go ] && [ $i -lt 3000 ]; do sleep 0.2; i=$((i+1)); done
[ -f /opt/runner/job/go ] || { echo "no go marker after 10 minutes — platform gone, exiting" >&2; exit 1; }
mark shim
chown agent:agent ${RUNTIME_CACHE} 2>/dev/null || true
${rootStartSh(RUNTIME_CACHE)}
mark system
chown -R agent:agent /workspace /library /opt/runner/job
# The web tool's owner holds live control (FOL-822): the agent may read and
# run it, never swap it, nor shadow its imports from /library.
chown root:root /library /library/tools 2>/dev/null || true
[ ! -d /library/tools/web ] || { chown -R root:root /library/tools/web && chmod -R go-w /library/tools/web; }
${agentStartSh()}
echo $? > /opt/runner/job/exit
touch /opt/runner/job/finished
i=0; while [ ! -f /opt/runner/job/ack ] && [ $i -lt 4800 ]; do sleep 0.5; i=$((i+1)); done`;

// The hold after the driver finishes is FORTY minutes, not the five it was:
// a driver that died mid-step (a crash, not a rollout — a rollout hands
// its runs back at once) is recovered when its queue claim goes stale at
// thirty, and the next driver must still find the pod's log and files.
// In the normal case the ack arrives within a second of the done line and
// the hold costs nothing; the forty minutes are only ever paid by a pod
// nobody came back for.

// A driver that is being told to stop (SIGTERM — a rollout) detaches from
// its pods rather than failing or deleting them: the runs are handed back
// to the queue, and the next driver re-attaches. Nothing below this flag
// may ack, copy out, or delete once it is set.
let detaching = false;
/** Called by the worker on shutdown. Every in-flight step's stream ends,
 *  its pod stays exactly as it is, and its run is someone else's now. */
export function detachFromRunPods(): void {
  detaching = true;
  for (const child of streams) child.kill();
  streams.clear();
}
const streams = new Set<ReturnType<typeof spawn>>();

export function disrupted(st: { reason?: string; conditions?: { type?: string; status?: string; reason?: string }[] }): boolean {
  if (["Evicted", "DeadlineExceeded", "OOMKilled"].includes(st.reason ?? "")) return false;
  return ["Preempted", "Shutdown", "NodeShutdown", "NodeLost", "NodeReclaimed"].includes(st.reason ?? "") ||
    !!st.conditions?.some(c => c.type === "DisruptionTarget" && c.status === "True" &&
      ["PreemptionByScheduler", "DeletionByTaintManager", "TerminationByKubelet", "EvictionByEvictionAPI"].includes(c.reason ?? ""));
}

/** Why a pod that is no longer running ended, in the cluster's words —
 *  OOMKilled, Evicted, the deadline — or null when it is still running or
 *  cannot be asked. What the retry policy reads. */
async function podEndReason(ns: string, name: string, onOom: (reason: string, limit?: string) => void, observed: (code: string) => void): Promise<string | null> {
  const got = await kc(["get", "pod", name, "-n", ns, "-o", "json"], undefined, 10_000, { stdoutOnly: true });
  if (got.status !== 0) {
    if (!/NotFound/i.test(got.out)) return null;
    observed("pod_gone");
    return "pod gone";
  }
  try {
    const pod = JSON.parse(got.out) as {
      spec?: { containers?: { name: string; resources?: { limits?: { memory?: string } } }[] };
      status?: { phase?: string; reason?: string; message?: string; containerStatuses?: { name?: string; state?: Record<string, { reason?: string; exitCode?: number }>; lastState?: Record<string, { reason?: string; exitCode?: number }> }[] };
    };
    const st = pod.status ?? {};
    const runner = st.containerStatuses?.find(c => c.name === "runner");
    const end = runner?.state?.terminated;
    if (end?.reason === "OOMKilled") {
      const reason = end.exitCode === undefined ? "OOMKilled" : `OOMKilled (exit ${end.exitCode})`;
      onOom(reason, pod.spec?.containers?.find(c => c.name === "runner")?.resources?.limits?.memory);
      return reason;
    }
    if (st.phase === "Pending") observed("pod_start");
    if (st.phase === "Running" || st.phase === "Pending") return null;
    if (disrupted(st)) observed("node_disrupted");
    if (st.reason) return `${st.reason}${st.message ? `: ${st.message.slice(0, 160)}` : ""}`; // Evicted, DeadlineExceeded
    const c = runner ?? st.containerStatuses?.find(c => !c.name);
    const term = c?.state?.terminated ?? c?.lastState?.terminated;
    if (term?.reason) return `${term.reason}${term.exitCode !== undefined ? ` (exit ${term.exitCode})` : ""}`; // OOMKilled, Error
    return st.phase ?? "ended";
  } catch {
    return null;
  }
}

/**
 * Delete any run pod still alive for this run. Best effort, and by label
 * rather than name: the pod's name is random, and the run id is the only
 * thing a person stopping a run actually knows.
 */
export function killRunPods(runId: string, scope?: { tenant: string; workspace: string }): number {
  // A step of this run still waiting for room has no pod to delete yet.
  stopWaitingFor(runId);
  const ns = namespace();
  const got = kcSync([
    "get", "pods", "-n", ns, "-l", `${RUN_LABEL}=${runId}`,
    "-o", `jsonpath={range .items[*]}pod/{.metadata.name} {.metadata.labels.${ACCOUNT_LABEL.replaceAll(".", "\\.")}}{"\\n"}{end}`,
  ]);
  const list = runPodsToKill(got.out ?? "", scope?.tenant);
  if (list.length) kcSync(["delete", ...list, "-n", ns, "--wait=false"]);
  return list.length;
}

/** killRunPods off the worker's thread (plan limits slice 4, Codex r4): a
 *  run-length stop fires on a timer beside every other run, and several at
 *  once each waiting on a slow API server must not hold the worker past its
 *  lease. Each call bounded at 10 s. */
export async function killRunPodsAsync(runId: string, scope?: { tenant: string; workspace: string }): Promise<number> {
  stopWaitingFor(runId);
  return deleteRunPodsAsync(runId, scope);
}

// Finishing normally must not leave a stop mark for a retry of this run.
export async function deleteRunPodsAsync(runId: string, scope?: { tenant: string; workspace: string }): Promise<number> {
  const ns = namespace();
  const got = await kc([
    "get", "pods", "-n", ns, "-l", `${RUN_LABEL}=${runId}`,
    "-o", `jsonpath={range .items[*]}pod/{.metadata.name} {.metadata.labels.${ACCOUNT_LABEL.replaceAll(".", "\\.")}}{"\\n"}{end}`,
  ], undefined, 10_000, { stdoutOnly: true });
  if (got.status !== 0) throw new Error(`kubectl get pods failed (${got.status}): ${got.out.slice(0, 800)}`);
  const list = runPodsToKill(got.out, scope?.tenant);
  if (list.length) {
    const deleted = await kc(["delete", ...list, "-n", ns, "--wait=false", "--ignore-not-found"], undefined, 10_000);
    if (deleted.status !== 0) throw new Error(`kubectl delete pods failed (${deleted.status}): ${deleted.out.slice(0, 800)}`);
  }
  return list.length;
}

/** Every account's steps waiting for room on the records — another
 *  worker's, and those whose runs wait in the queue — each under its own
 *  account's limits, as the room gate's fair order reads them. Read at
 *  most every few seconds, however many steps wait in this worker. */
let recordedCache: { at: number; list: Promise<RoomWaiter[] | undefined> } | null = null;
function recordedWaiters(): Promise<RoomWaiter[] | undefined> {
  if (recordedCache && Date.now() - recordedCache.at < 3000) return recordedCache.list;
  const list = (async () => {
    const out: RoomWaiter[] = [];
    for (const tenant of listTenants()) {
      const waiting = roomWaiting(tenant);
      if (!waiting.length) continue;
      const account = accountSegment(tenant) ?? null;
      for (const w of waiting) {
        out.push({
          account,
          workspace: podLabelValue(w.workspace),
          runId: w.runId,
          key: `${w.runId}#${w.step}`,
          since: Date.parse(w.since),
          needGiB: w.memGiB,
          needCpu: w.cpus,
          needDisk: w.diskGiB,
          limits: await levelLimits(tenant, w.workspace, w.runPool),
        });
      }
    }
    return out;
  })().catch(() => undefined);
  recordedCache = { at: Date.now(), list };
  return list;
}

/** The caps a step is held to at every level (27 Oct 2026): the install's
 *  node budgets and per-account pod count, the account's pool and step
 *  maximum, its workspace's pool and its run's. 0 is no cap. */
export async function levelLimits(tenant: string, workspace: string, run: ComputePool | null): Promise<RoomLimits> {
  const a = await accountCompute(tenant);
  const w = workspaceCompute(tenant, workspace);
  return {
    ...roomLimits(),
    accountGiB: a.memGiB ?? 0,
    accountVcpu: a.vcpu ?? 0,
    accountDiskGiB: a.diskGiB ?? 0,
    stepGiB: a.stepMemGiB ?? 0,
    stepVcpu: a.stepVcpu ?? 0,
    stepDiskGiB: a.stepDiskGiB ?? 0,
    workspaceGiB: w.memGiB ?? 0,
    workspaceVcpu: w.vcpu ?? 0,
    workspaceDiskGiB: w.diskGiB ?? 0,
    runGiB: run?.memGiB ?? 0,
    runVcpu: run?.vcpu ?? 0,
    runDiskGiB: run?.diskGiB ?? 0,
  };
}

/** A run's pool, read off its record (the flow's compute: copied onto it). */
function runPoolOf(tenant: string, workspace: string, runId: string): ComputePool | null {
  try {
    const run = readRun(tenant, workspace, runId);
    return run ? runCompute(run) : null;
  } catch {
    return null;
  }
}

/**
 * Which of a run's pods a stop deletes, from `pod/<name> <account label>`
 * lines (kubectl's stderr may be mixed in; only pod/ lines count). With a
 * tenant, a pod labelled for ANOTHER account is left alone (30 Oct 2026,
 * defence in depth: the kill matched on the run id alone). A pod with no
 * account label — a tenant with no segment, or a step started without one
 * — is still this run's to stop, as before. The workspace label is not
 * matched: a consult's pod is labelled from its scratch folder's name.
 */
export function runPodsToKill(out: string, tenant?: string): string[] {
  const mine = tenant ? accountSegment(tenant) : null;
  const pods: string[] = [];
  for (const line of out.split("\n")) {
    const [name, account] = line.trim().split(/\s+/);
    if (!name?.startsWith("pod/")) continue;
    if (tenant && account && account !== mine) continue;
    pods.push(name);
  }
  return pods;
}

/** A label value Kubernetes accepts, or null — a workspace name that is not
 *  one is simply not labelled, and its pods count to the account alone. */
export function podLabelValue(v: string | null | undefined): string | null {
  return v && /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/.test(v) ? v : null;
}

/** The disk a step's pod is allowed: its own `disk:`, else its class's. */
function diskOf(size: "small" | "large" | "heavy" | undefined, own: string | null | undefined): string {
  return own ?? diskFor(size).limit;
}

/** One look for room for a step waiting in the queue (core
 *  platform.roomCheck): why it cannot start now, or null — by the room
 *  gate's rules, with no wait and no lock. A cluster that does not answer
 *  is not a full one: null, and the executor's own gate decides. */
export async function roomCheckK8s(ask: { tenant: string; workspace: string; runId: string; since: string; cpus: number; memGiB: number; diskGiB: number }): Promise<string | null> {
  const account = accountSegment(ask.tenant) ?? null;
  const limits = await levelLimits(ask.tenant, ask.workspace, runPoolOf(ask.tenant, ask.workspace, ask.runId));
  if (!anyRoomLimit(limits)) return null;
  // Too big now (a limit was lowered while it waited): no wait cures that,
  // so it goes on to the gate, which fails it saying so (Codex review).
  if (tooBig(ask.memGiB, ask.cpus, limits, ask.diskGiB)) return null;
  const got = await kc(["get", "pods", "-n", namespace(), "-o", "json"], undefined, 20_000);
  if (got.status !== 0) return null;
  let pods: PodLike[];
  try {
    pods = (JSON.parse(got.out).items ?? []) as PodLike[];
  } catch {
    return null;
  }
  const me: RoomWaiter = { account, workspace: podLabelValue(ask.workspace), runId: ask.runId, since: Date.parse(ask.since), needGiB: ask.memGiB, needCpu: ask.cpus, needDisk: ask.diskGiB, limits };
  return roomFor(me, pods, await recordedWaiters());
}

/** How long a placed pod has to become Ready: image, gVisor boot. */
const START_WINDOW_SEC = 180;

/** What one pod's wait for a node has seen so far. */
export type Placement = { nominated: boolean };

/** Why this pod is not placed yet in a way waiting cures — or null when
 *  that is not what holds it. Two sources:
 *
 *  - the scheduler: its PodScheduled condition says Unschedulable for a
 *    shortage of room (Insufficient cpu, memory or ephemeral-storage, or
 *    too many pods on a node);
 *  - Karpenter, on an autoscaled cluster (27 Oct 2026). On a cold pool no
 *    node matches the pod at all, so the scheduler's message is "didn't
 *    match node affinity/selector" or an untolerated start-up taint — not
 *    room — and the step used to fail after 180 s while its machine booted.
 *    Karpenter writes its decision on the pod as an event
 *    (kubernetes-sigs/karpenter pkg/controllers/provisioning/scheduling/
 *    events.go): Normal `Nominated` "Pod should schedule on: nodeclaim/…"
 *    when it is adding a node for it — a wait; Warning `FailedScheduling`
 *    "Failed to schedule pod, …all available instance types exceed limits
 *    for nodepool" (or "node limits have been exhausted") when the pool is
 *    at its size cap — room, so a wait too; any other "Failed to schedule
 *    pod" is requirements no node can meet — not a wait. The newest of
 *    Karpenter's events decides. Events expire (an hour by default), so a
 *    nomination is remembered in `seen` for as long as this pod waits.
 *
 *  A claim that does not exist or a selector nothing will ever match is
 *  never cured by waiting, so it fails at the start-up window as before
 *  (Codex review). Where no Karpenter runs (the box) there are no such
 *  events and this is the scheduler's answer alone. */
export async function unschedulable(ns: string, name: string, seen: Placement = { nominated: false }): Promise<string | null> {
  const got = await kc(["get", "pod", name, "-n", ns, "-o", "json"], undefined, 20_000);
  if (got.status !== 0) return null;
  let uid = "";
  let message = "";
  try {
    const pod = JSON.parse(got.out) as { metadata?: { uid?: string }; status?: { phase?: string; conditions?: { type: string; status: string; reason?: string; message?: string }[] } };
    if (pod.status?.phase !== "Pending") return null;
    const c = pod.status.conditions?.find((x) => x.type === "PodScheduled");
    if (!c || c.status !== "False" || c.reason !== "Unschedulable") return null;
    uid = pod.metadata?.uid ?? "";
    message = c.message ?? "";
  } catch {
    return null;
  }
  if (/Insufficient (cpu|memory|ephemeral-storage)|Too many pods/i.test(message)) return message.slice(0, 300);
  const said = await karpenterSays(ns, name, uid);
  if (said?.reason === "Nominated") seen.nominated = true;
  else if (said) {
    seen.nominated = false;
    return /exceed limits for nodepool|node limits have been exhausted/i.test(said.message)
      ? `the cluster is at its size limit (${said.message.slice(0, 240)})`
      : null;
  }
  return seen.nominated ? `a node is being added for it${said ? ` (${said.message.slice(0, 200)})` : ""}` : null;
}

/** The newest event Karpenter wrote on this pod, or null — none, no
 *  Karpenter, or events this install may not read. Matched by reason AND
 *  Karpenter's own message prefix: the scheduler's FailedScheduling reads
 *  "0/N nodes are available…", Karpenter's "Failed to schedule pod, …". */
async function karpenterSays(ns: string, name: string, uid: string): Promise<{ reason: string; message: string } | null> {
  const got = await kc(["get", "events", "-n", ns, "--field-selector", `involvedObject.kind=Pod,involvedObject.name=${name}`, "-o", "json"], undefined, 20_000);
  if (got.status !== 0) return null;
  try {
    type Ev = { reason?: string; message?: string; involvedObject?: { uid?: string }; lastTimestamp?: string; eventTime?: string; firstTimestamp?: string; series?: { lastObservedTime?: string } };
    const items = (JSON.parse(got.out) as { items?: Ev[] }).items ?? [];
    let best: { reason: string; message: string; at: number } | null = null;
    for (const e of items) {
      // A pod of the same name from an earlier attempt is not this one.
      if (uid && e.involvedObject?.uid && e.involvedObject.uid !== uid) continue;
      const msg = e.message ?? "";
      const ours = (e.reason === "Nominated" && msg.startsWith("Pod should schedule on")) || (e.reason === "FailedScheduling" && msg.startsWith("Failed to schedule pod"));
      if (!ours) continue;
      const at = Math.max(...[e.series?.lastObservedTime, e.lastTimestamp, e.eventTime, e.firstTimestamp].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite), 0);
      if (!best || at >= best.at) best = { reason: e.reason!, message: msg, at };
    }
    return best ? { reason: best.reason, message: best.message } : null;
  } catch {
    return null;
  }
}

/** When the scheduler placed this pod (ms), or null. */
export async function scheduledAt(ns: string, name: string): Promise<number | null> {
  const got = await kc(["get", "pod", name, "-n", ns, "-o", "json"], undefined, 20_000);
  if (got.status !== 0) return null;
  try {
    const pod = JSON.parse(got.out) as { status?: { conditions?: { type: string; status: string; lastTransitionTime?: string }[] } };
    const c = pod.status?.conditions?.find((x) => x.type === "PodScheduled" && x.status === "True");
    const t = c?.lastTransitionTime ? Date.parse(c.lastTransitionTime) : NaN;
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/** A restarted driver's orphan sweep (core platform.ts killOrphanSandboxes):
 *  delete the run's pods except `keep`, the ones its steps re-attach to.
 *  Not a stop — no word is left for steps waiting for room, because the
 *  run goes on and its steps are about to start (27 Oct 2026: the stop
 *  word failed the relaunched step "stopped while waiting for room"). */
export function killOrphanPods(runId: string, keep: readonly string[]): number {
  const ns = namespace();
  const got = kcSync(["get", "pods", "-n", ns, "-l", `${RUN_LABEL}=${runId}`, "-o", "name"]);
  const kept = new Set(keep.map((ref) => `pod/${ref}`));
  const list = (got.out ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("pod/") && !kept.has(l));
  if (list.length) kcSync(["delete", ...list, "-n", ns, "--wait=false"]);
  return list.length;
}

/** Delete one run pod by name — a single step's sandbox, where the rest of
 *  its run must keep going (core platform.ts killSandbox). Only a run pod's
 *  name is accepted. */
export function killRunPod(name: string): boolean {
  if (!/^foldrun-run-[a-z0-9-]{1,60}$/.test(name)) return false;
  return kcSync(["delete", "pod", name, "-n", namespace(), "--wait=false", "--ignore-not-found"]).status === 0;
}

/**
 * Delete run pods that have finished and been left behind.
 *
 * The normal path deletes a pod in runStepInK8s's `finally`. That handle is
 * lost whenever the platform process goes away mid-step — which, with a
 * single replica on a Recreate strategy, is every deploy. Measured on the
 * production box 2026-08-28: seven terminated pods still present, the oldest
 * two and a half days old, one of them the DeadlineExceeded the cluster
 * reaped precisely because nobody was left to reap it.
 *
 * Terminated pods hold no CPU or memory, so this is not urgent — but they
 * hold names, IPs and an etcd record each, and nothing else in the system
 * ever removes them. Pods have no `ttlSecondsAfterFinished` (that is a Job
 * field), so the sweep has to be ours.
 */
export async function sweepFinishedRunPods(olderThanMs = 10 * 60_000): Promise<number> {
  if (process.env.FOLDRUN_RUN_ISOLATION !== "k8s") return 0;
  const ns = namespace();
  const got = await kc([
    "get", "pods", "-n", ns, "-l", "app=foldrun-run",
    "-o", "jsonpath={range .items[*]}{.metadata.name} {.status.phase} {.metadata.creationTimestamp}{\"\\n\"}{end}",
  ]);
  if (got.status !== 0) return 0;

  const stale: string[] = [];
  for (const line of got.out.split("\n")) {
    const [name, phase, created] = line.trim().split(/\s+/);
    if (!name || (phase !== "Succeeded" && phase !== "Failed")) continue;
    // Age-gated, because a pod that has just written its `done` line is still
    // being copied out of by a live step — deleting that races the copy-out
    // and loses the run's file changes.
    const age = Date.now() - new Date(created).getTime();
    if (Number.isFinite(age) && age > olderThanMs) stale.push(`pod/${name}`);
  }
  if (!stale.length) return 0;
  await kc(["delete", ...stale, "-n", ns, "--wait=false"]);
  return stale.length;
}

/**
 * Delete RUNNING run pods whose run is over.
 *
 * sweepFinishedRunPods only takes pods whose own process ended. A pod whose
 * run was stopped can still be busy, and so can one whose driver died, and
 * those never reach Succeeded. stopRun deletes the pod when the process that
 * handles the stop can reach the cluster. On the box that process is web,
 * and web's network policy does not reach the API server, so the delete
 * failed silently. On 2026-09-14 a stopped blog-desk pod sat in a hung
 * `git push` for 87 minutes and blocked every deploy. The worker can reach
 * the cluster, so it reconciles here: a pod labelled with a run whose record
 * is finished gets deleted.
 *
 * `runState(runId)` answers "live", "over" or "unknown". Unknown (no record
 * found) is left alone: a pod we cannot place is not ours to judge. The age
 * gate covers the moment between a record being written and its pod
 * appearing.
 */
export async function reapOrphanRunPods(
  runState: (runId: string) => "live" | "over" | "unknown",
  olderThanMs = 2 * 60_000,
): Promise<string[]> {
  if (process.env.FOLDRUN_RUN_ISOLATION !== "k8s") return [];
  const ns = namespace();
  const got = await kc([
    "get", "pods", "-n", ns, "-l", `app=foldrun-run,${RUN_LABEL}`,
    "-o", `jsonpath={range .items[*]}{.metadata.name} {.metadata.labels.${RUN_LABEL.replaceAll(".", "\\.")}} {.metadata.creationTimestamp}{"\\n"}{end}`,
  ]);
  if (got.status !== 0) return [];
  const orphans: string[] = [];
  for (const line of got.out.split("\n")) {
    const [name, runId, created] = line.trim().split(/\s+/);
    if (!name || !runId) continue;
    const age = Date.now() - new Date(created).getTime();
    if (!(Number.isFinite(age) && age > olderThanMs)) continue;
    if (runState(runId) === "over") orphans.push(`pod/${name}`);
  }
  if (orphans.length) await kc(["delete", ...orphans, "-n", ns, "--wait=false"]);
  return orphans;
}

/** The CPU a step's pod reserves, by size class: what the scheduler packs
 *  by, and each pod's share of the node when every core is busy. It scales
 *  with the class so a step paying for four cores gets five times a small
 *  one's share under contention, not the same 100m. Kept well below the
 *  limit because a step mostly waits on a model: reserving the full figure
 *  would leave most of the box idle and runs Pending. Small stays at 100m,
 *  so a fan-out of small steps packs exactly as it did before limits. */
export function cpuRequestFor(size?: "small" | "large" | "heavy"): string {
  switch (size) {
    case "small":
      return process.env.FOLDRUN_RUNNER_CPU_REQUEST_SMALL ?? "100m";
    case "heavy":
      return process.env.FOLDRUN_RUNNER_CPU_REQUEST_HEAVY ?? "500m";
    default:
      return process.env.FOLDRUN_RUNNER_CPU_REQUEST ?? "250m";
  }
}

/** A CPU quantity in millicores: "250m", "2", "0.5". NaN when it is not one. */
export function cpuMillis(q: string): number {
  const m = /^(\d+(?:\.\d+)?)(m)?$/.exec(String(q).trim());
  if (!m) return NaN;
  return m[2] ? Number(m[1]) : Number(m[1]) * 1000;
}

/** The request, or the limit where an install tuned the limit below it —
 *  Kubernetes refuses a pod whose request exceeds its limit, and a refused
 *  pod is a failed step with an error that names neither. */
export function cappedCpuRequest(request: string, limit: string): string {
  const r = cpuMillis(request);
  const l = cpuMillis(limit);
  return Number.isFinite(r) && Number.isFinite(l) && r > l ? limit : request;
}

/** The most cores a runner server is started with (foldrun-infra
 *  runners-nodepool.yaml: up to 4xlarge). */
const MOST_NODE_CORES = 16;

/** The CPU a pod with this limit reserves: its class's figure, or the share of
 *  its own cores in FOLDRUN_RUNNER_CPU_RESERVE (0 to 1) when that is more. The
 *  class alone hid what `compute:` asked for, so several 8-core jobs could be
 *  put on one 4-core server (2 Jan 2027). Unset: the class's, as before. */
export function cpuReservation(size: "small" | "large" | "heavy" | undefined, limit: string, env: NodeJS.ProcessEnv = process.env): string {
  const own = cpuRequestFor(size);
  const share = Number(env.FOLDRUN_RUNNER_CPU_RESERVE);
  const cores = cpuMillis(limit);
  if (!(share > 0 && share <= 1) || !Number.isFinite(cores)) return cappedCpuRequest(own, limit);
  // Never more than the biggest server has free beside its own system: past it the pod would never start.
  const want = Math.min((MOST_NODE_CORES - 1) * 1000, Math.floor(cores * share));
  return cappedCpuRequest(want > cpuMillis(own) ? `${want}m` : own, limit);
}

/** A pod may only land on a server with at least the cores it was sold:
 *  FOLDRUN_RUNNER_NODE_CPU_LABEL names the node label that says how many a
 *  server has (Karpenter's karpenter.k8s.aws/instance-cpu). Unset, where nodes
 *  carry no such label, or for 2 cores or fewer, which every server has: none.
 *  Past the biggest server it asks for that one, rather than never starting. */
export function nodeCpuAffinity(limit: string, env: NodeJS.ProcessEnv = process.env): { affinity?: object } {
  const key = env.FOLDRUN_RUNNER_NODE_CPU_LABEL;
  const cores = Math.min(MOST_NODE_CORES, Math.ceil(cpuMillis(limit) / 1000));
  if (!key || !(cores > 2)) return {};
  return {
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [{ matchExpressions: [{ key, operator: "Gt", values: [String(cores - 1)] }] }],
        },
      },
    },
  };
}

/** Node disk a step may write, by size class. Env-tunable like the rest. */
export function diskFor(size?: "small" | "large" | "heavy"): { request: string; limit: string } {
  // The limit is core's (classDisk), so an OOM/eviction retry that raises an
  // agent's own `disk:` to the bigger class reads the same figure as here.
  const limit = classDisk(size);
  switch (size) {
    case "small":
      return { request: "256Mi", limit };
    case "heavy":
      return { request: "1Gi", limit };
    default:
      return { request: "512Mi", limit };
  }
}

/** The pod, as a manifest — pure, so tests can read it without a cluster. */
export function runPodManifest(
  name: string,
  image: string,
  runId?: string,
  size?: "small" | "large" | "heavy",
  deadlineSec?: number,
  tenant?: string,
  test?: boolean,
  filtered?: boolean,
  limits?: StepLimits,
  /** The workspace, as a label value (podLabelValue) — what its pool counts. */
  workspace?: string | null,
  /** A filtered pod walled from DNS too (run-dns.ts, FOL-128): the egress
   *  address for its /etc/hosts. Ignored unless `filtered`. */
  walledDns?: { hostAliases: HostAlias[] },
): object {
  const noDns = filtered === true && walledDns !== undefined;
  // The effective compute limits passed by the runner, with defaults for
  // callers that did not set them.
  const lim = limits ?? resolveResources(size);
  const disk = diskFor(size);
  if (lim.disk) {
    disk.limit = lim.disk;
    if (memGiB(disk.request) > memGiB(disk.limit)) disk.request = disk.limit;
  }
  // The dependency cache: one claim, one sub-directory per tenant. subPath is
  // what keeps tenants apart — the pod sees only its own sub-tree, so a step
  // cannot read, let alone poison, the venvs another account's steps execute.
  // kubelet creates the sub-directory on first use, so nothing has to
  // pre-provision it. No claim configured, or a tenant name that is not a safe
  // single segment, and the pod simply gets no volume.
  // With the cache in the object store (runs.runtime_store, runtime-archives.ts)
  // there is no claim at all: the fixed paths are the container's own disk,
  // filled by the worker before the step and packed back out after it.
  const stored = runtimeStoreOn();
  const claim = stored ? "" : cachePvc();
  const seg = tenant ? safeTenantSegment(tenant) : null;
  // Per-account claims (prod): the account's own claim, mounted whole.
  const own = claim && tenant && accountCacheClass() ? accountCacheClaim(tenant) : null;
  const cache = claim && seg && (own || !accountCacheClass()) ? { claim, seg, own } : null;
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name,
      namespace: namespace(),
      // Karpenter (production's node autoscaler) must not consolidate a node
      // out from under a running step — it would be killed and rerun, paying
      // twice and repeating anything outward it did (27 Oct 2026). Blocks
      // consolidation and, without a NodePool terminationGracePeriod, drift;
      // never expiry, a Spot interruption or a manual delete, and the
      // NodePool's grace period (1h) still forces a node that must go
      // (karpenter.sh/docs/concepts/disruption). "true", not a duration: a
      // step with no timeout: has no deadline to size one by. Ignored where
      // no Karpenter runs (the box). Run pods only — the accounts' browser
      // and search pods are long-lived and may move.
      annotations: { "karpenter.sh/do-not-disrupt": "true" },
      // The account label is what the per-account search policy selects on:
      // a run pod carrying it may reach that account's search pod and no
      // other. Absent for an embedder with no tenancy — and then no search
      // pod either, so nothing is opened that the base policy would shut.
      labels: {
        app: "foldrun-run",
        ...(runId ? { [RUN_LABEL]: runId } : {}),
        ...(tenant && accountSegment(tenant) ? { [ACCOUNT_LABEL]: accountSegment(tenant)! } : {}),
        // Its workspace (27 Oct 2026): the room gate counts a workspace's
        // pool by this label beside the account's.
        ...(workspace ? { [WORKSPACE_LABEL]: workspace } : {}),
        // A test run's pod: the cluster denies it the internet
        // (foldrun-run-test-no-world in foldrun-infra), leaving DNS, the
        // egress proxy and search. Http tools and the model key still work
        // through the proxy, where the test-mode policy is; a script tool's
        // direct call to the world fails instead of sending.
        ...(test ? { [TEST_LABEL]: "true" } : {}),
        // An enforced `network:` that is not open: the cluster gives the
        // pod the egress proxy (and DNS, unless walled below), not the world (foldrun-infra
        // run-network-policy.yaml), so a program that ignores HTTPS_PROXY
        // fails instead of going round the site list.
        ...(filtered ? { [NETWORK_LABEL]: "filtered" } : {}),
        // …and no cluster resolver either (FOL-128): the label takes it out
        // of foldrun-run-dns, the spec gives it none to ask.
        ...(noDns ? { [DNS_LABEL]: "none" } : {}),
      },
    },
    spec: {
      restartPolicy: "Never",
      ...(noDns ? walledDnsSpec(walledDns!.hostAliases) : {}),
      // Model-directed code runs in here. The namespace's default token has
      // no RBAC, but it is still a bearer credential the API server accepts
      // from anywhere that can reach it — and a run pod has no business
      // holding one at all.
      automountServiceAccountToken: false,
      // Kubernetes injects <SVC>_SERVICE_HOST/PORT for every Service in the
      // namespace. Each account's search/browser pod has one named from its
      // tenant, so a sandbox's `env` would list other tenants' labels and IPs.
      enableServiceLinks: false,
      // A k8s-native backstop that does not depend on the platform staying
      // alive. The in-process watch below also deletes an overrunning pod, but
      // if the platform restarts mid-run it loses that handle and the shim can
      // spin forever waiting for a `go` marker that will never be written —
      // which is how run pods were seen Running for 40+ minutes, holding their
      // memory reservation. activeDeadlineSeconds lets the cluster reap them.
      // Only when the step set a timeout: the platform has no opinion of its
      // own about how long real work takes — a step with no `timeout:` runs
      // until it finishes, and stopping it is what the stop button is for.
      ...(deadlineSec ? { activeDeadlineSeconds: deadlineSec } : {}),
      runtimeClassName: runnerRuntime(),
      ...runnerPriority(),
      ...nodeCpuAffinity(lim.cpus),
      ...(cache
        ? {
            volumes: [
              { name: "runtime-cache", persistentVolumeClaim: { claimName: cache.claim } },
              ...(cache.own ? [{ name: "runtime-cache-own", persistentVolumeClaim: { claimName: cache.own } }] : []),
            ],
          }
        : {}),
      containers: [
        {
          name: "runner",
          image,
          imagePullPolicy: "IfNotPresent",
          command: ["sh", "-c", SHIM],
          securityContext: {
            // Root for the chown-and-drop; runuser sheds everything before
            // any model-directed code runs. Two capabilities more than the
            // docker flags — DAC_OVERRIDE and FOWNER — because kubectl cp
            // is an exec of tar *inside* the pod (docker cp is daemon-side),
            // and capless root can neither write into the agent-owned trees
            // nor chmod what it lands there.
            runAsUser: 0,
            allowPrivilegeEscalation: false,
            capabilities: { drop: ["ALL"], add: ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"] },
            seccompProfile: { type: "RuntimeDefault" },
          },
          resources: {
            // CPU is capped at the cores the step is billed for (the class's,
            // or the agent's effective `compute.vcpu`). Until 26 Oct 2026 it
            // was uncapped, so one step could take every core on the node and
            // a heavy step paying for four had no more claim on the CPU than a
            // small one. Every sandbox platform caps what it sells; so do we.
            // The request scales with the class (cpuReservation) and stays
            // below the limit, because a step mostly waits on a model.
            // Memory is a hard limit with no request, so Kubernetes reserves
            // all of it: it is not compressible, and without a cap one runaway
            // step OOMs the whole box, which on a single-node install is every
            // tenant's runs and the control plane at once.
            requests: { cpu: cpuReservation(size, lim.cpus), "ephemeral-storage": disk.request },
            limits: {
              cpu: lim.cpus,
              memory: k8sMemory(lim.memory),
              // Disk the step writes on the node: the workspace copy, its
              // outputs (a crawl, a video), /tmp, anything a script builds
              // outside the runtime cache. Without a limit one step filling
              // the disk evicts every pod on the node, run and control plane
              // alike. Ceilings, not measurements: a step that legitimately
              // needs more declares a bigger size.
              "ephemeral-storage": disk.limit,
            },
          },
          ...(cache
            ? {
                volumeMounts: [
                  cache.own
                    ? { name: "runtime-cache-own", mountPath: RUNTIME_CACHE }
                    : { name: "runtime-cache", mountPath: RUNTIME_CACHE, subPath: cache.seg },
                  // The platform's shared layer, read-only: environments built
                  // once for every account that declares the same thing
                  // (runtime-warm.ts). A step reads it and can never write it.
                  ...(sharedLayerEnabled()
                    ? [{ name: "runtime-cache", mountPath: SHARED_RUNTIMES, subPath: SHARED_SUBPATH, readOnly: true }]
                    : []),
                ],
                ...(sharedLayerEnabled() ? { env: [{ name: "FOLDRUN_RUNTIME_SHARED", value: SHARED_RUNTIMES }] } : {}),
              }
            : stored && sharedLayerEnabled()
              ? { env: [{ name: "FOLDRUN_RUNTIME_SHARED", value: SHARED_RUNTIMES }] }
              : {}),
        },
      ],
    },
  };
}

/** Shell-safe `export`s — the shim sources this, so quoting is load-bearing. */
export function envFileShell(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `export ${k}='${v.replaceAll("'", `'\\''`)}'`)
    .join("\n");
}

/** What a busy or restarting API server answers — worth asking again. */
const TRANSIENT = /gave no answer in|connection refused|TLS handshake timeout|i\/o timeout|unexpected EOF|the server is currently unable|context deadline exceeded|Too Many Requests|ServiceUnavailable|etcdserver: request timed out/i;

/**
 * `kubectl apply` of a run pod, asked again when the API server did not
 * answer or answered "busy". Apply is idempotent — the same name, the same
 * manifest — so a second ask after a first that did land is a no-op.
 *
 * One 30-second try was all a step had: on 2026-10-19 the deploy's flow smoke
 * ran on a worker a minute old while the rollout was still settling, the
 * apply got no answer, and the release rolled itself back (v2026.10.19.3);
 * 18 Oct's v2026.10.18.1 failed the same way and passed on a re-run.
 */
export async function applyRetrying(
  run: (args: string[], input?: string, timeoutMs?: number) => Promise<{ status: number | null; out: string }>,
  manifest: string,
  note: (line: string) => void,
  timeouts: number[] = [30_000, 45_000, 60_000],
  pauseMs = 2_000,
): Promise<{ status: number | null; out: string }> {
  let last: { status: number | null; out: string } = { status: null, out: "" };
  for (let i = 0; i < timeouts.length; i++) {
    last = await run(["apply", "-f", "-"], manifest, timeouts[i]);
    if (last.status === 0 || !TRANSIENT.test(last.out) || i === timeouts.length - 1) return last;
    note(`pod create: the cluster did not answer (${last.out.trim().split("\n").pop()?.slice(0, 160)}) — asking again, ${i + 2} of ${timeouts.length}`);
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  return last;
}

function kcSync(args: string[], input?: string): { status: number | null; out: string } {
  // Bounded: a kubectl that hangs (an API server that stops answering) must
  // not hold the process's one thread — a run-length stop runs on a worker
  // timer beside every other run's (plan limits slice 4, Codex r2), and two
  // calls together must stay well inside the worker's 30 s lease (r3).
  const res = spawnSync(/*turbopackIgnore: true*/ kubectl(), args, { encoding: "utf8", input, timeout: 10_000 });
  return { status: res.status, out: (res.stdout ?? "") + (res.stderr ?? "") };
}

/**
 * kubectl, off the event loop. These calls run inside the PLATFORM process,
 * and spawnSync here froze everything the process serves: `wait
 * --for=condition=Ready --timeout=180s` held the loop for up to three
 * minutes per step, three parallel steps interleaved their holds, and the
 * readiness probe, every API request and the scheduler starved together —
 * a whole install unresponsive because one flow had a parallel group.
 */
/**
 * kubectl, its output, and — with `timeoutMs` — killed past that, answering
 * status null. The bound is ours rather than kubectl's --request-timeout:
 * inside a pod, a kubectl given that flag skipped its in-cluster config and
 * dialled localhost:8080 (every run pod create failed on the box, 17 Oct
 * 2026, and the deploy rolled itself back).
 */
/** kubectl with stdout kept as bytes apart from stderr, a deadline, and a
 *  byte cap past which it is killed (status null). */
function kcBytes(args: string[], timeoutMs: number, maxBytes: number): Promise<{ status: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(/*turbopackIgnore: true*/ kubectl(), args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let over = false;
    const timer = setTimeout(() => {
      stderr += `\nkubectl ${args[0]} gave no answer in ${Math.round(timeoutMs / 1000)}s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        if (!over) { over = true; stderr += "\nmore than the limit arrived"; child.kill("SIGKILL"); }
        return;
      }
      chunks.push(c);
    });
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString()).slice(-4000)));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout: Buffer.alloc(0), stderr: String(err) });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status: over ? null : status, stdout: Buffer.concat(chunks), stderr });
    });
  });
}

export function kc(args: string[], input?: string, timeoutMs?: number, opts: { stdoutOnly?: boolean } = {}): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(/*turbopackIgnore: true*/ kubectl(), args, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    const timer = timeoutMs
      ? setTimeout(() => {
          out += `\nkubectl ${args[0]} gave no answer in ${Math.round(timeoutMs / 1000)}s`;
          child.kill("SIGKILL");
        }, timeoutMs)
      : null;
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    // A log read counts lines as the stream does, stdout alone: a kubectl warning on stderr would shift them (Codex r1).
    // On failure the diagnostic (including NotFound) is on stderr.
    let diagnostic = "";
    child.stderr.on("data", (c: Buffer) => {
      if (opts.stdoutOnly) diagnostic += c.toString();
      else out += c.toString();
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ status: null, out: String(err) });
    });
    child.on("close", (status) => {
      if (timer) clearTimeout(timer);
      resolve({ status, out: status === 0 ? out : out + diagnostic });
    });
    // kubectl gone before it read its input (killed at the deadline, or it
    // refused the call) is EPIPE here: the call fails through "close" above,
    // and with no listener the error would end the process (FOL-575).
    child.stdin.on("error", () => {});
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** The tar that builds the stage-in archive, on this (worker) host — not the
 *  pod's. node:22-slim ships GNU tar. FOLDRUN_TAR overrides it, as
 *  FOLDRUN_KUBECTL does kubectl, so a test can point at a stub. */
const tarBin = () => process.env.FOLDRUN_TAR ?? "tar";

/**
 * The stage-in as one tar and one exec. `staging` holds exactly workspace/,
 * library/ and opt/runner/job/{input,in,env,mtimes}.json, so the create
 * names each member at the path it lands at under the pod's `tar x -C /`.
 * The unpack reapplies the mtime manifest in the same exec right after,
 * non-fatally (a failure only warns, as the old restore did), because
 * freshness checks read those times — see mtimeManifest / APPLY_MTIMES_JS.
 * --no-overwrite-dir: the archive carries opt/ and opt/runner/, and root
 * would otherwise stamp the image's own dirs with staging's modes — under a
 * worker umask of 077 that left /opt 0700 and agent could not load the
 * driver (checked in node:22-slim, GNU tar 1.34, 18 Oct 2026).
 */
export function stageInArgs(staging: string, ns: string, name: string): { create: string[]; exec: string[] } {
  const applyMtimes = `node -e '${APPLY_MTIMES_JS}' /opt/runner/job/mtimes.json /workspace`;
  return {
    create: ["c", "-C", staging, "workspace", "library", "opt"],
    exec: ["exec", "-i", "-n", ns, name, "--", "sh", "-c", `tar x --no-same-owner --no-overwrite-dir -C / && { ${applyMtimes} || echo "mtimes-not-restored" >&2; }`],
  };
}

/** The most a copy-back stream may carry: the pod's disk limit and a tenth over
 *  for tar's headers and padding, plus 64 MiB so a tiny limit is not tight.
 *  An unreadable limit falls back to 20 GiB rather than to no cap. */
export function copyBackCap(diskLimit: string): number {
  const gib = diskQuantityMi(diskLimit) / 1024;
  const bytes = Number.isFinite(gib) && gib > 0 ? gib * 1024 ** 3 : 20 * 1024 ** 3;
  return Math.ceil(bytes * 1.1) + 64 * 1024 ** 2;
}

/**
 * The copy-back as one tar out of the pod: `tar c --hard-dereference` there,
 * unpacked on this host (copyOutOfPod). kubectl cp ran the same tar but its
 * unpack ignores a tar hard-link entry (typeflag '1', size 0), so a file
 * published by link inside /workspace — a .tmp then link(), an npm or pnpm
 * cache, git objects — came back as one whole name and EMPTY others, and the
 * step's change was taken with the empty ones (FOL-577). --hard-dereference
 * writes every name of an inode as a regular file with its content, which is
 * what `docker cp` gives the Docker tier.
 */
export function packArgs(ns: string, name: string): string[] {
  return ["exec", "-n", ns, name, "--", "tar", "-cf", "-", "--hard-dereference", "-C", "/workspace", "."];
}

/** The same, without the large stored files the step left as they were: it is
 *  told their shas on stdin (core step-storage.ts). */
export function packChangedArgs(ns: string, name: string): string[] {
  return ["exec", "-i", "-n", ns, name, "--", "node", "-e", UNCHANGED_TAR_JS, "/workspace"];
}

/** The step's folder back from its pod: only what it changed of the large
 *  stored files it was handed. When the sandbox cannot say (an image with no
 *  node, no memory left for it), all of it, as before. */
export async function copyBackChanged(
  ns: string,
  name: string,
  dest: string,
  handed: [string, string][],
  maxBytes: number,
): Promise<Awaited<ReturnType<typeof copyOutOfPod>>> {
  if (handed.length) {
    const back = await copyOutOfPod(packChangedArgs(ns, name), dest, undefined, maxBytes, JSON.stringify(handed));
    if (back.status === 0 || back.final || detaching) return back; // detached: the next driver copies it
    for (const e of fs.readdirSync(dest)) fs.rmSync(path.join(dest, e), { recursive: true, force: true });
  }
  return copyOutOfPod(packArgs(ns, name), dest, undefined, maxBytes);
}

/**
 * Run the pack exec and unpack its stream into `dest` with this host's tar,
 * as stageIn does the other way. Keeps kubectl cp's symlink rule: a link whose
 * target resolves outside `dest` is dropped, the rest are kept. Settles only
 * when both processes closed, so a pack that died mid-stream is a failure even
 * when the unpack read a clean EOF; the pod's stderr leads the message.
 * The stream is counted: past `maxBytes` both processes are killed, what was
 * written is removed and the copy-out fails with a message that says why. The
 * pod's disk limit counts blocks used, so a sparse file (`truncate -s 50G`)
 * is a few bytes to it and the whole size here, as zeros the worker would
 * write into its own /tmp (C review, 9 Dec 2026).
 */
export function copyOutOfPod(
  packArgv: string[],
  dest: string,
  timeoutMs = 300_000,
  maxBytes = Infinity,
  input?: string,
): Promise<{ status: number | null; out: string; droppedLinks?: number; final?: true }> {
  return new Promise((resolve) => {
    const src = spawn(/*turbopackIgnore: true*/ kubectl(), packArgv, { stdio: ["pipe", "pipe", "pipe"] });
    // A pack that ends before it read all of it: its own status says why.
    src.stdin.on("error", () => {});
    src.stdin.end(input ?? "");
    const sink = spawn(/*turbopackIgnore: true*/ tarBin(), ["x", "--no-same-owner", "-C", dest], { stdio: ["pipe", "pipe", "pipe"] });
    streams.add(src);
    streams.add(sink);
    let srcErr = "";
    let sinkErr = "";
    let srcStatus: number | null | undefined;
    let sinkStatus: number | null | undefined;
    let settled = false;
    let bytes = 0;
    let over = false;
    let late = false;
    const finish = () => {
      if (settled || srcStatus === undefined || sinkStatus === undefined) return;
      settled = true;
      clearTimeout(timer);
      streams.delete(src);
      streams.delete(sink);
      if (over) {
        // what came in before the stop is of no use and is the very thing
        // that filled the disk: take it back out now
        try {
          for (const e of fs.readdirSync(dest)) fs.rmSync(path.join(dest, e), { recursive: true, force: true });
        } catch { /* the caller removes the folder as well */ }
        resolve({ status: null, out: srcErr, final: true }); // asked again it would be the same
        return;
      }
      const status = srcStatus !== 0 ? srcStatus : sinkStatus;
      const droppedLinks = status === 0 ? dropEscapingLinks(dest) : 0;
      resolve({ status, out: srcErr + (sinkErr ? `tar: ${sinkErr}\n` : ""), ...(droppedLinks ? { droppedLinks } : {}), ...(late ? { final: true as const } : {}) });
    };
    const timer = setTimeout(() => {
      late = true;
      srcErr += `\ncopy-out gave no answer in ${Math.round(timeoutMs / 1000)}s`;
      src.kill("SIGKILL");
      sink.kill("SIGKILL");
    }, timeoutMs);
    src.stderr.on("data", (c: Buffer) => (srcErr += c.toString()));
    sink.stderr.on("data", (c: Buffer) => (sinkErr += c.toString()));
    sink.stdout.resume();
    src.stdout.on("data", (c: Buffer) => {
      bytes += c.length;
      if (bytes > maxBytes && !over) {
        over = true;
        srcErr += `\ncopy-out stopped: the step's files are more than ${maxBytes} bytes (its disk limit and a margin), so none of them were copied back`;
        src.kill("SIGKILL");
        sink.kill("SIGKILL");
      }
    });
    src.stdout.pipe(sink.stdin);
    // tar gone while the pod still writes: its EPIPE only stops the pack.
    sink.stdin.on("error", () => src.kill("SIGKILL"));
    src.on("error", (e) => {
      srcErr += String(e);
      if (srcStatus === undefined) srcStatus = null;
      sink.kill("SIGKILL");
      finish();
    });
    src.on("close", (s) => {
      if (srcStatus === undefined) srcStatus = s;
      finish();
    });
    sink.on("error", (e) => {
      sinkErr += String(e);
      if (sinkStatus === undefined) sinkStatus = null;
      src.kill("SIGKILL");
      finish();
    });
    sink.on("close", (s) => {
      if (sinkStatus === undefined) sinkStatus = s;
      if (s !== 0) src.kill("SIGKILL");
      finish();
    });
  });
}

/**
 * Where `rel` leads from the real directory `from`, following every link on the
 * way one name at a time: a `..` after a link goes up from where that link
 * really is, not from where its text sits (`sub/q -> ..` then `sub/q/..` is
 * the folder ABOVE the root, though written inside it). Null for a loop.
 */
function resolveReal(from: string, rel: string, hops: { n: number }): string | null {
  let cur = path.isAbsolute(rel) ? path.parse(rel).root : from;
  for (const part of rel.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(/*turbopackIgnore: true*/ cur, part);
    let target: string;
    try {
      target = fs.readlinkSync(next);
    } catch {
      cur = next; // not a link, or not there yet: a plain name
      continue;
    }
    if (++hops.n > 40) return null;
    const there = resolveReal(cur, target, hops);
    if (there === null) return null;
    cur = there;
  }
  return cur;
}

/** Removes links that lead outside `root` — by where they really lead, not by their text — and loops; returns how many (FOL-668: a pinned step that made one changed its tree). kubectl cp's rule, kept. */
function dropEscapingLinks(root: string): number {
  const base = fs.realpathSync(root);
  let dropped = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = resolveReal(dir, fs.readlinkSync(abs), { n: 0 });
        if (target === null || (target !== base && !target.startsWith(base + path.sep))) {
          fs.rmSync(abs, { force: true });
          dropped++;
        }
      } else if (entry.isDirectory()) walk(abs);
    }
  };
  walk(base);
  return dropped;
}

/**
 * Stage a step in with one exec instead of six copies: `tar c` on this host,
 * piped to a single `kubectl exec -i -- …` that unpacks it in the pod. The
 * bound is ours, as in kc (kubectl's --request-timeout misbehaves in-cluster
 * — see kc). It settles only when both processes have closed, so a tar-create
 * failure counts even when the unpack read a clean EOF and exited 0; its
 * stderr leads the message so the throw reads like the old `kubectl cp failed`.
 * A kubectl that dies mid-stream (pod gone, exec refused) stops the tar and
 * fails this step — its EPIPE must never reach the worker as an uncaught error.
 */
export function unpackIntoPod(
  createArgs: string[],
  execArgs: string[],
  timeoutMs = 120_000,
): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const src = spawn(/*turbopackIgnore: true*/ tarBin(), createArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const sink = spawn(/*turbopackIgnore: true*/ kubectl(), execArgs, { stdio: ["pipe", "pipe", "pipe"] });
    streams.add(src);
    streams.add(sink);
    let out = "";
    let srcErr = "";
    // undefined while that side runs; null when it never started or was killed.
    let srcStatus: number | null | undefined;
    let sinkStatus: number | null | undefined;
    let settled = false;
    const finish = () => {
      if (settled || srcStatus === undefined || sinkStatus === undefined) return;
      settled = true;
      clearTimeout(timer);
      streams.delete(src);
      streams.delete(sink);
      const status = sinkStatus === 0 && srcStatus !== 0 ? srcStatus : sinkStatus;
      resolve({ status, out: (srcErr ? `tar: ${srcErr}\n` : "") + out });
    };
    const timer = setTimeout(() => {
      out += `\nstage-in gave no answer in ${Math.round(timeoutMs / 1000)}s`;
      src.kill("SIGKILL");
      sink.kill("SIGKILL");
    }, timeoutMs);
    src.stderr.on("data", (c: Buffer) => (srcErr += c.toString()));
    src.stdout.pipe(sink.stdin);
    // kubectl gone while tar still writes: the write fails with EPIPE. Here
    // it only stops the tar; kubectl's own status says why.
    sink.stdin.on("error", () => src.kill("SIGKILL"));
    // tar create never started: nothing to unpack.
    src.on("error", (e) => {
      srcErr += String(e);
      if (srcStatus === undefined) srcStatus = null;
      sink.kill("SIGKILL");
      finish();
    });
    src.on("close", (s) => {
      if (srcStatus === undefined) srcStatus = s;
      finish();
    });
    sink.stdout.on("data", (c: Buffer) => (out += c.toString()));
    sink.stderr.on("data", (c: Buffer) => (out += c.toString()));
    sink.on("error", (e) => {
      out += String(e);
      if (sinkStatus === undefined) sinkStatus = null;
      src.kill("SIGKILL");
      finish();
    });
    sink.on("close", (s) => {
      if (sinkStatus === undefined) sinkStatus = s;
      // Nothing is reading any more: a tar still writing would block forever.
      if (s !== 0) src.kill("SIGKILL");
      finish();
    });
  });
}

/** What the per-account services gave a step, and why not when they did not. */
export interface AccountServiceEnv {
  env: Record<string, string>;
  /** Set, the step must not run: the one line the run record shows. */
  failed?: string;
  /** FOL-46: with `deferSearch`, the search pod is NOT awaited here — its
   *  URL is already in `env` (it is a function of the account segment, not of
   *  the pod being Ready), and this is the still-running ensure. The caller
   *  starts the step pod alongside it and awaits this right before `go`, so a
   *  cold search pod boots in parallel with the step pod instead of before it.
   *  Resolves to the URL (or null when the pool could not be had — the step
   *  then fails, exactly as it does today) AND `readyAt`, the epoch-ms moment
   *  the ensure actually resolved, captured inside the promise. The mark uses
   *  `readyAt` so `services` reads the search pod's TRUE ready time, not when
   *  the gate happened to look (gate arrival ≥ readyAt on a warm pool).
   *  Already .catch-guarded: it never rejects, so no path leaves it unhandled. */
  searchReady?: Promise<{ url: string | null; readyAt: number }>;
  /** The same for the account's browser pod, with `deferBrowser`: its ws://
   *  URL is already FOLDRUN_BROWSER_WS in `env` (a function of the segment,
   *  like search's), and this is the ensure still running. A null url is not
   *  a failure — as when it is awaited inline, the step then runs Chromium
   *  itself — but the caller must undo the address before `go` (the gate). */
  browserReady?: Promise<{ url: string | null; readyAt: number }>;
}

/** Is a step with this network walled (`foldrun.io/network: filtered`)? An
 *  enforced list that is not open: the base run policy then gives its pod the
 *  egress proxy and nothing else (DNS too, unless FOLDRUN_RUN_DNS_WALL). */
export function wantsFiltered(network: { level: string; enforced: boolean; held?: true; guarded?: true } | undefined): boolean {
  // FOL-695: a run started with its own hosts is walled at every level.
  if (network?.held === true) return true;
  // network.before guards the agent: every site it reaches must be one the
  // proxy asked about, so it is walled at every level too (platform hooks).
  if (network?.guarded === true) return true;
  return network?.enforced === true && network.level !== "open";
}

/** What a resumed step's trace says when its pod's wall is not the one this
 *  driver would build now — null when they agree. */
export function resumedNetworkLine(podFiltered: boolean, wanted: boolean): string | null {
  if (podFiltered === wanted) return null;
  return podFiltered
    ? "network: this sandbox was made walled to the egress proxy, and keeps that wall for the rest of the step"
    : "network: this sandbox was made before its step was walled — it is NOT held to its network: list for the rest of this step";
}

/** The lines a browsing step held to its list carries (accountServiceEnv). */
export const BROWSER_CONFINED_LINE = "browser: held to network: — it runs inside this step's sandbox, whose network reaches only the egress proxy; the organization's browser pod is not used";
/** A walled step that searches our engine but was not given the search
 *  door (core search-egress.ts said why, or an older runner did not say). */
export const SEARCH_CONFINED_LINE = "search: this step's sandbox is walled to the egress proxy and was not given its search door, so the organization's search pod is not reachable from it — web search fails here; name a search provider in web: (it goes through the proxy) or drop search from the step";

/** The lines a browsing step that uses the browse service carries (FOL-128
 *  phase 2, browse-door.ts). */
export const BROWSE_SERVICE_LINE = "browser: foldrun's browse service — this step's browse calls run outside its sandbox, in a pod of the step's own, and every page goes through the egress proxy under this step's network: list (a call the service does not serve — live, an engine other than Chromium or Chrome, extensions, proxy=, a page on this machine — runs in the step)";
export const BROWSE_SERVICE_UNAVAILABLE = "browser: the browse service could not be started for this step — browsing runs inside the step, as before";

/** The line a step's trace carries when its account's browser pod could not
 *  be had — inline or at the gate, the same words. */
export const BROWSER_UNAVAILABLE = "browser: organization pod unavailable — the tool runs Chromium inside the step";

/** The one wording for "the search pod could not be had", shared by the
 *  await-now path (below) and the defer-to-go gate (gateGoOnSearch), so the
 *  run record reads the same however search was resolved. */
export const SEARCH_UNAVAILABLE =
  "search: the organization's search pod is unavailable and there is no shared engine — " +
  "the step cannot search (FOLDRUN_SEARCH_PER_ACCOUNT=1; the cluster gave no pod, see the lines above)";

/** Words a program that drives a browser of its own carries. */
/** Also the engines the full image bundles by path (lightpanda, obscura, firefox, webkit under /opt/browser):
 *  a script that starts one directly needs the full image too (Codex, FOL-405, when prod turned slim on). */
const BROWSER_WORDS = /playwright|puppeteer|chromium|chrome|selenium|webdriver|browser-use|pyppeteer|lightpanda|obscura|firefox|webkit|\/opt\/browser/i;
/** Gallery programs known not to launch a browser — their source need not
 *  be read. `web` is judged by its browse action (grantsBrowsing). */
const NON_BROWSING = new Set(["web"]);

/** What of a step decides whether it may need a browser in its pod. */
export interface ImageInput {
  scripts: { name: string; run?: string; code?: string }[];
  mcpServers?: Record<string, unknown>;
  allowed?: string[];
  prompt?: string;
  systemPrompt?: string;
  runtime?: { packages?: string[]; npm?: string[] } | null;
  /** A granted tool acts outward — such a step keeps a browser of its own. */
  outward?: boolean;
  /** "full": this attempt is the re-run after the browser pod was lost. */
  image?: "full";
}

/** browserNeed's reason when browsing is the only thing that needs it. */
const GRANTS_BROWSER = "it grants a browser";

/**
 * Why this step needs the image with browsers, or null when the slim one
 * will do. Conservative: slim is for a step that plainly cannot launch a
 * browser, and anything this cannot see into runs the full image.
 *
 *   - it grants browsing (web with browse, or a tool named browser);
 *   - an MCP server the step launches by command (npx @playwright/mcp and
 *     its like run inside the pod; an http server runs elsewhere);
 *   - a script tool whose source names a browser library, or whose source
 *     cannot be read (`readSource` null);
 *   - a runtime that installs one;
 *   - Bash, when the prompt names a browser library — the agent will
 *     reach for it there.
 */
export function browserNeed(
  input: ImageInput,
  env: Record<string, string>,
  readSource: (script: ImageInput["scripts"][number]) => string | null = (sc) => sc.code ?? null,
  /** false: the step's own browsing does not count — what else would need
   *  the full image if the account's pod served the browsing? */
  opts: { browsing?: boolean } = {},
): string | null {
  if (opts.browsing !== false && grantsBrowsing(input.scripts, env)) return GRANTS_BROWSER;
  for (const [name, cfg] of Object.entries(input.mcpServers ?? {})) {
    const c = cfg as { type?: string; command?: string };
    if (c && (c.command || c.type === "stdio")) return `MCP server ${name} runs in the pod`;
  }
  for (const sc of input.scripts) {
    if (NON_BROWSING.has(sc.name)) continue;
    const src = readSource(sc);
    if (src === null) return `script ${sc.name}'s source could not be read`;
    if (BROWSER_WORDS.test(src)) return `script ${sc.name} drives a browser`;
  }
  const deps = [...(input.runtime?.packages ?? []), ...(input.runtime?.npm ?? [])];
  const dep = deps.find((d) => BROWSER_WORDS.test(d));
  if (dep) return `the runtime installs ${dep}`;
  if (input.allowed?.includes("Bash") && BROWSER_WORDS.test(`${input.prompt ?? ""}\n${input.systemPrompt ?? ""}`)) {
    return "Bash is granted and the prompt names a browser";
  }
  return null;
}

/**
 * Which runner image a step's pod runs.
 *
 * The full image carries 1.4 GB of browsers that a step only needs when it
 * may browse — and then only as the fallback, because on a cluster the
 * browser itself runs in the account's browser pod. Everything else runs the
 * slim image (FOLDRUN_RUNNER_SLIM_IMAGE): the same core, driver, python, uv
 * and Playwright client, a third of the pull. With no slim image configured
 * every step runs the full one, exactly as before. Which steps may need a
 * browser is browserNeed's call, and it errs toward full.
 */
export function runnerImageFor(
  input: ImageInput | ImageInput["scripts"],
  env: Record<string, string>,
  readSource?: (script: ImageInput["scripts"][number]) => string | null,
): { image: string; variant: "full" | "slim"; why?: string; pod?: boolean } {
  const full = process.env.FOLDRUN_RUNNER_IMAGE ?? "";
  const slim = process.env.FOLDRUN_RUNNER_SLIM_IMAGE;
  if (!slim) return { image: full, variant: "full" };
  // A bare list is the scripts alone (the runtime warmer asks about images
  // with no step in hand).
  const step: ImageInput = Array.isArray(input) ? { scripts: input } : input;
  if (step.image === "full") return { image: full, variant: "full", why: "re-run after the browser pod was lost" };
  const why = browserNeed(step, env, readSource);
  if (!why) return { image: slim, variant: "slim" };
  // Slim browsing (core browser-pod.ts): when browsing is the only reason
  // and the account's browser pod is up for this step, the step runs slim
  // and every browse call renders in the pod. A pod lost mid-step is
  // reconnected; past that the step re-runs on full if it had only read,
  // and fails naming what it wrote if it had not. Outward steps, and steps
  // whose web.browse block needs a browser in the step, stay on full.
  if (why !== GRANTS_BROWSER || !env.FOLDRUN_BROWSER_WS) return { image: full, variant: "full", why };
  const blocker = process.env.FOLDRUN_SLIM_BROWSING === "0" ? "slim browsing is off (FOLDRUN_SLIM_BROWSING=0)"
    : step.outward ? "it can act outward, so it keeps a browser of its own"
    : browserNeed(step, env, readSource, { browsing: false }) ?? slimBrowseBlocker(env);
  if (blocker) return { image: full, variant: "full", why: `${why}; ${blocker}` };
  return { image: slim, variant: "slim", why: "browses through the organization's browser pod", pod: true };
}

/** A script's program as the pod will run it, from the staged copy: the
 *  inline code, or the file its `run:` names — and, for a folder tool, every
 *  file beside it, since run.mjs may only import the part that browses.
 *  Null when it cannot be found. */
export function stagedScriptSource(agentDir: string, libraryTools: string, sc: { run?: string; code?: string }): string | null {
  if (sc.code) return sc.code;
  if (!sc.run) return null;
  try {
    const abs = resolveRunPath(agentDir, sc.run, libraryTools);
    if (!abs) return null;
    const dir = path.dirname(abs);
    const inFolderTool = path.basename(path.dirname(dir)) === "tools";
    if (!inFolderTool) return fs.readFileSync(abs, "utf8");
    let out = "";
    const walk = (d: string, depth: number) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3 && e.name !== "node_modules") walk(p, depth + 1);
        else if (e.isFile() && out.length < 4_000_000) out += fs.readFileSync(p, "utf8") + "\n";
      }
    };
    walk(dir, 0);
    return out;
  } catch {
    return null;
  }
}

/** Where the step's web tool asks for search: the account's pod, or — for a
 *  walled step — the proxy's search door, with the tool told it is held
 *  (it keeps the door's path and marks results as outside content). */
function pointSearch(env: Record<string, string>, podUrl: string, door: string | undefined): void {
  if (door) {
    env.FOLDRUN_SEARCH_URL = door;
    env[SEARCH_HELD_ENV] = "1";
  } else {
    env.FOLDRUN_SEARCH_URL = podUrl;
  }
}

/**
 * The env a step's sandbox gets for the account's service pods, decided
 * from what the step grants. Pure but for the two ensure calls, which are
 * injectable so the rules are testable without a cluster:
 *
 *   - `websearch` granted, per-account search on: the account's search pod
 *     is ensured and its URL replaces FOLDRUN_SEARCH_URL. There is no
 *     shared engine any more (searxng.yaml is scaled to zero), so a pod the
 *     cluster would not give FAILS the step with one clear line rather than
 *     letting the tool try an address every account once shared.
 *   - `browser` granted, per-account browser on: the account's browser pod
 *     is ensured and FOLDRUN_BROWSER_WS names it. A pod the cluster would
 *     not give is not fatal — the tool launches Chromium inside the step,
 *     as it always could — and the log says so.
 *   - a TEST run gets no browser address at all. The deny-world policy is
 *     on the run pod; a browser pod it drove would fetch the world for it.
 *     In-pod Chromium is under that policy, so the call fails closed.
 *
 * No tenant (an embedder with no tenancy) means no pods and no label — and
 * the run pod carries no account label either, so nothing is opened that
 * the base policy would shut.
 */
export async function accountServiceEnv(opts: {
  tenant?: string;
  test?: boolean;
  scripts: { name: string }[];
  env: Record<string, string>;
  emit: (line: string) => void;
  ensureSearch?: (tenant: string, log: (line: string) => void, opts?: { pod?: string }) => Promise<string | null>;
  ensureBrowser?: (tenant: string, log: (line: string) => void, opts?: { pod?: string }) => Promise<string | null>;
  /** The browse service's pod for this step (browse-service.ts); injectable
   *  for tests. */
  ensureBrowse?: (o: { token: string; tenant: string; runPod: string; deadlineSec?: number }, log: (line: string) => void) => Promise<boolean>;
  /** The step's own ceiling, for the browse pod's. */
  deadlineSec?: number;
  /** The run pod this step will own: an ensure that overlaps its creation
   *  names it, so the pool counts the step once (account-pod.ts poolWanted). */
  pod?: string;
  /** FOL-46: start the account's search pod but do NOT wait for it here —
   *  set its (segment-derived) URL in the env and return the ensure as
   *  `searchReady` for the caller to await right before `go`, so it overlaps
   *  the step pod's own start-up. The default (false) is the old behaviour:
   *  await the pod and fail inline if it cannot be had. */
  deferSearch?: boolean;
  /** The same for the browser pod (Mehdi, 28 Oct: v1 overlapped search only):
   *  its URL set now, the ensure returned as `browserReady`. Default false:
   *  awaited here, and a pod that cannot be had leaves the address unset. */
  deferBrowser?: boolean;
  /** The step's pod is walled to the egress proxy (wantsFiltered): its web
   *  search goes through the proxy's search door, when the runner gave it
   *  one (FOLDRUN_SEARCH_DOOR), or not at all (FOL-128). */
  filtered?: boolean;
}): Promise<AccountServiceEnv> {
  const env = { ...opts.env };
  // The runner's word for the driver, never the sandbox's: where the search
  // door is, for a step it walls.
  const searchDoor = env[SEARCH_DOOR_ENV];
  delete env[SEARCH_DOOR_ENV];
  let searchReady: Promise<{ url: string | null; readyAt: number }> | undefined;
  let browserReady: Promise<{ url: string | null; readyAt: number }> | undefined;
  // `web` searches the account's engine for search, answer and monitor
  // unless a provider answers that action.
  const webMay = (...actions: string[]) => webActionAllowed(opts.scripts, env, ...actions);
  const webSearches = webMay("search") && !env.FOLDRUN_WEB_SEARCH_VIA
    || webMay("answer") && !env.FOLDRUN_WEB_ANSWER_VIA
    || webMay("monitor") && !env.FOLDRUN_WEB_MONITOR_VIA;
  // A browsing step held to its list (FOL-110 phase 3, core browse-egress.ts):
  // its pod is walled to the egress proxy and DNS, so no account pod is
  // reachable from it — neither is started or addressed, and the trace says
  // so instead of a call timing out. Its browser runs inside the step.
  if (grantsBrowsing(opts.scripts, env)) {
    env.FOLDRUN_BROWSER_DEFAULT = hostedBrowserDefault();
    // Only when an operator set it: browse.mjs has its own default (1 GiB).
    if (process.env.FOLDRUN_BROWSER_UPLOAD_MAX_MIB) env.FOLDRUN_BROWSER_UPLOAD_MAX_MIB = process.env.FOLDRUN_BROWSER_UPLOAD_MAX_MIB;
  }
  const confined = env[BROWSER_CONFINED_ENV] === "1";
  if (confined) {
    delete env.FOLDRUN_BROWSER_WS;
    if (perAccountBrowserEnabled() && opts.tenant && grantsBrowsing(opts.scripts, env)) opts.emit(BROWSER_CONFINED_LINE);
  }
  // A walled pod reaches no account pod (its own run policy, and the search
  // pod admits none). Its search goes through the egress proxy's door, which
  // reaches the account's pod on its behalf (search-door.ts): the pod is
  // ensured as for any step, and the tool is pointed at the door.
  const walled = confined || opts.filtered === true;
  if (walled) delete env.FOLDRUN_SEARCH_URL;
  // A model provider's own search (FOLDRUN_WEB_BUILTIN search=…) asks no
  // engine of ours: a walled step using it is not told search fails.
  const builtinSearch = (env.FOLDRUN_WEB_BUILTIN ?? "").split(",").some((b) => b.startsWith("search="));
  const walledSearches = webMay("search") && !env.FOLDRUN_WEB_SEARCH_VIA && !builtinSearch
    || webMay("answer") && !env.FOLDRUN_WEB_ANSWER_VIA
    || webMay("monitor") && !env.FOLDRUN_WEB_MONITOR_VIA;
  if (walled && perAccountSearchEnabled() && opts.tenant && webSearches && !searchDoor && !walledSearches) {
    // Nothing of ours to reach: no pod, no line.
  } else if (walled && perAccountSearchEnabled() && opts.tenant && webSearches && !searchDoor) {
    opts.emit(SEARCH_CONFINED_LINE);
  } else if (perAccountSearchEnabled() && opts.tenant && webSearches) {
    if (opts.deferSearch) {
      // The Service URL is a function of the account segment, not of the pod
      // being Ready, so it is known now and rides into env.sh as it always
      // did. The ensure (create + wait) runs in the background; the caller
      // awaits searchReady before `go`. .catch-guarded so no path leaves a
      // rejection unhandled (condition: awaited OR caught everywhere).
      const seg = accountSegment(opts.tenant);
      const url = seg ? searchUrl(seg) : null;
      if (!url) return { env, failed: SEARCH_UNAVAILABLE };
      pointSearch(env, url, walled ? searchDoor : undefined);
      // `readyAt` is Date.now() AT THE MOMENT the ensure resolves (inside the
      // promise), so the `services` mark is the search pod's own ready time,
      // not when the gate awaited it. A rejection is caught to null here.
      searchReady = Promise.resolve()
        .then(() => (opts.ensureSearch ?? ensureSearchPod)(opts.tenant!, opts.emit, opts.pod ? { pod: opts.pod } : undefined))
        .then((u) => ({ url: u, readyAt: Date.now() }), () => ({ url: null, readyAt: Date.now() }));
    } else {
      const url = await (opts.ensureSearch ?? ensureSearchPod)(opts.tenant, opts.emit);
      if (!url) return { env, failed: SEARCH_UNAVAILABLE };
      pointSearch(env, url, walled ? searchDoor : undefined);
    }
  }
  // The browse service (FOL-128 phase 2): a step NOT held to its list, on an
  // install with the switch, browses through a pod of its own outside its
  // sandbox, reached through the egress proxy's /browse door. Never a held
  // step (its browser stays in its walled pod), a vendor's, or a test run's.
  const token = leaseTokenOf(env.FOLDRUN_EGRESS);
  const door = browseDoorUrl(env.FOLDRUN_EGRESS);
  delete env[BROWSE_SERVICE_ENV];
  const viaService = !confined && !env.FOLDRUN_BROWSER_VENDOR && !opts.test && browseServiceOn() && !!opts.tenant && !!token && !!door && !!opts.pod && grantsBrowsing(opts.scripts, env);
  if (confined) {
    // Nothing more: the browser is the step's own (above).
  } else if (viaService) {
    delete env.FOLDRUN_BROWSER_WS;
    env[BROWSE_SERVICE_ENV] = door!;
    opts.emit(BROWSE_SERVICE_LINE);
    const ensure = opts.ensureBrowse ?? ensureBrowsePod;
    const o = { token: token!, tenant: opts.tenant!, runPod: opts.pod!, ...(opts.deadlineSec ? { deadlineSec: opts.deadlineSec } : {}) };
    if (opts.deferBrowser) {
      browserReady = Promise.resolve()
        .then(() => ensure(o, opts.emit))
        .then((ok) => ({ url: ok ? door : null, readyAt: Date.now() }), () => ({ url: null, readyAt: Date.now() }));
    } else if (!(await ensure(o, opts.emit).catch(() => false))) {
      delete env[BROWSE_SERVICE_ENV];
      opts.emit(BROWSE_SERVICE_UNAVAILABLE);
    }
  } else if (env.FOLDRUN_BROWSER_VENDOR) {
    // The agent named a remote browser (`web: {browse: browserbase}`). The
    // wrapper connects there over CDP; the account's pod is not started
    // and not addressed, so a run that chose a vendor never rents ours.
    delete env.FOLDRUN_BROWSER_WS;
    opts.emit(`browser: ${env.FOLDRUN_BROWSER_VENDOR} named in frontmatter — no organization browser pod for this step`);
  } else if (perAccountBrowserEnabled() && opts.tenant && grantsBrowsing(opts.scripts, env)) {
    if (opts.test) {
      opts.emit("browser: test run — no organization browser pod; the tool's in-pod Chromium is denied the world by the run policy");
      delete env.FOLDRUN_BROWSER_WS;
    } else if (opts.deferBrowser) {
      // As search: the address is known before the pod is Ready, so the
      // image can be chosen (slim browsing needs it) and env.sh written now;
      // the gate before `go` waits for the pod, and undoes the address when
      // the pod could not be had. Never rejects, as searchReady.
      const seg = accountSegment(opts.tenant);
      if (!seg) opts.emit(BROWSER_UNAVAILABLE);
      else {
        env.FOLDRUN_BROWSER_WS = browserWs(seg);
        const tenant = opts.tenant;
        browserReady = Promise.resolve()
          .then(() => (opts.ensureBrowser ?? ensureBrowserPod)(tenant, opts.emit, opts.pod ? { pod: opts.pod } : undefined))
          .then((u) => ({ url: u, readyAt: Date.now() }), () => ({ url: null, readyAt: Date.now() }));
      }
    } else {
      const ws = await (opts.ensureBrowser ?? ensureBrowserPod)(opts.tenant, opts.emit);
      if (ws) env.FOLDRUN_BROWSER_WS = ws;
      else opts.emit(BROWSER_UNAVAILABLE);
    }
  }
  return { env, ...(searchReady ? { searchReady } : {}), ...(browserReady ? { browserReady } : {}) };
}

/**
 * FOL-46: the step pod's shell blocks on /opt/runner/job/go (SHIM) and so
 * cannot touch any service before go is touched. The account's search pod is
 * started in parallel with the step pod (accountServiceEnv deferSearch); this
 * is the gate `go` waits behind, so go is NEVER touched before the search pod
 * is Ready. It awaits `searchReady`, stamps the real services-ready moment
 * (`onReady`, for an honest phase mark), and only then runs `go`. On a pool
 * that could not be had it returns `failed` and `go` is never called — the
 * caller fails the step and the finally deletes the pod, exactly as an
 * inline search failure does today. `waitMs` is the time spent BLOCKED here
 * (the step pod was up but idle, waiting on our pool); the caller credits it
 * out of billed time so a cold search pod is the platform's cost, not the
 * customer's. No search granted (searchReady undefined) → go runs straight
 * away, unchanged.
 */
/**
 * FOL-46 billing credit: the rent clock (t0) is unchanged — it still starts
 * at pod apply — so `rentMs` is the full wall-clock the pod was rented. But
 * `serviceWaitMs` of that was the pod sitting Ready-but-idle at the gate
 * waiting on a search pod WE were still bringing up; that is the platform's
 * latency, not the customer's, so it is subtracted from the billed total.
 * Warm pool → serviceWaitMs 0 → billed total unchanged. Never negative.
 * This is the ONLY timing number that reaches money: billedTotalMs → step
 * computeSecs (runner.ts) → coreSecs/gibSecs/flatSecs (store/usage) → price
 * (ledger.ts). sandboxMs/startupSecs/startedAt/finishedAt do not bill.
 */
export function billedTotalMs(rentMs: number, serviceWaitMs: number): number {
  return Math.max(0, rentMs - Math.max(0, serviceWaitMs));
}

/** When every service a step needs was ready: the search pod's own ready
 *  time, or what is already marked when that is later — a browser awaited
 *  inline can become ready after search did. */
export function servicesReadyAt(searchReadyAt: number, alreadyMarkedAt: number | undefined): number {
  return alreadyMarkedAt === undefined ? searchReadyAt : Math.max(searchReadyAt, alreadyMarkedAt);
}

export async function gateGoOnSearch(
  searchReady: Promise<{ url: string | null; readyAt: number }> | undefined,
  go: () => Promise<void>,
  onReady?: (readyAt: number) => void,
  // A stop that lands while this gate blocks on the search pod must keep `go`
  // untouched — c498bba looks at stopRequested at the room, pod-exists and
  // ready marks, and this gate's wait (up to ~13s on a cold search pool) sits
  // between the ready check and `go`. Checked once the wait is over, before
  // `go`; set → return stopped and NEVER touch go (the caller then returns the
  // same "stopped …" outcome c498bba's stoppedHere gives, and the finally
  // deletes the pod). Undefined → no stop check, unchanged.
  stopped?: () => boolean,
): Promise<{ waitMs: number; failed?: string; stopped?: boolean }> {
  return gateGoOnServices({ search: searchReady }, go, { onReady, stopped });
}

/**
 * The gate for every service started beside the step pod: search, and the
 * browser (28 Oct). Search first — a search pod that cannot be had fails the
 * step whatever the browser does, as it did inline — then the browser; both
 * ensures were already running, so the waits overlap. `onReady` gets the
 * later of their own ready times. A browser pod that cannot be had is not a
 * failure: `browserUnavailable` puts the step back as the inline path would
 * have made it and says "go", or says "again" when it cannot (the step was
 * put on the slim image to browse through that pod) — the gate then returns
 * `again` and `go` is never touched. A stop is looked at after the waits and
 * once more after that repair, before `go`.
 */
export async function gateGoOnServices(
  ready: {
    search?: Promise<{ url: string | null; readyAt: number }>;
    browser?: Promise<{ url: string | null; readyAt: number }>;
  },
  go: () => Promise<void>,
  opts: {
    onReady?: (readyAt: number) => void;
    stopped?: () => boolean;
    browserUnavailable?: () => Promise<"go" | "again">;
  } = {},
): Promise<{ waitMs: number; failed?: string; stopped?: boolean; again?: boolean }> {
  if (!ready.search && !ready.browser) {
    if (opts.stopped?.()) return { waitMs: 0, stopped: true };
    await go();
    return { waitMs: 0 };
  }
  const start = Date.now();
  const search = ready.search ? await ready.search : null;
  if (search && !search.url) {
    // The browser's ensure is left to finish on its own (it never rejects);
    // the step fails for search, as it always has.
    opts.onReady?.(search.readyAt);
    return { waitMs: Date.now() - start, failed: SEARCH_UNAVAILABLE };
  }
  const browser = ready.browser ? await ready.browser : null;
  const waitMs = Date.now() - start;
  // Stamp `services` at the ensures' OWN resolution times (readyAt), not now:
  // on a warm pool gate arrival >= readyAt, so `services` stays honest.
  opts.onReady?.(Math.max(search?.readyAt ?? 0, browser?.readyAt ?? 0));
  if (opts.stopped?.()) return { waitMs, stopped: true };
  if (browser && !browser.url) {
    if ((await opts.browserUnavailable?.()) === "again") return { waitMs, again: true };
    if (opts.stopped?.()) return { waitMs, stopped: true };
  }
  await go();
  return { waitMs };
}

/** First tries that gave the step pod back unused because the browser pod
 *  it was put on the slim image for could not be had (the gate's `again`). */
const BROWSER_AGAIN = new WeakSet<object>();

/** Resumes that found the step pod never told to start (the driver that made it died before `go`, FOL-743): the pod
 *  was deleted, and runStepInK8s starts the step fresh. */
const NOT_STARTED_AGAIN = new WeakSet<object>();

type ServiceHooks = {
  ensureSearch?: (tenant: string, log: (line: string) => void, opts?: { pod?: string }) => Promise<string | null>;
  ensureBrowser?: (tenant: string, log: (line: string) => void, opts?: { pod?: string }) => Promise<string | null>;
  ensureBrowse?: (o: { token: string; tenant: string; runPod: string; deadlineSec?: number }, log: (line: string) => void) => Promise<boolean>;
};

/**
 * Run one step in a pod of its own. The account's service pods start beside
 * the step pod (FOL-46) and `go` waits for them. When the browser pod cannot
 * be had and the step was put on the slim image to browse through it, that
 * pod is deleted unused and the step starts again exactly as before the
 * overlap — the browser awaited first, the image chosen after — so it runs as
 * it would have: on the full image, Chromium in the step. The first pod was
 * never handed `go`, and its time is not billed.
 */
export async function runStepInK8s(
  args: RunInContainerArgs,
  // Test seam: lets a test inject the service ensures so the pod lifecycle can
  // be driven against a stub kubectl (FOLDRUN_KUBECTL). Undefined in
  // production — the real ensureSearchPod/ensureBrowserPod are used.
  hooks: ServiceHooks = {},
): Promise<ContainerStepOutcome> {
  if (!args.resume && args.startProblem) {
    args.emit("error", args.startProblem);
    return { status: "failed", result: null, costUsd: null, reason: args.startProblem };
  }
  const first = await runStepInK8sOnce(args, hooks);
  if (NOT_STARTED_AGAIN.has(first)) {
    // Not the same pod: a new one, from the start, as the first driver would have made it.
    // The old pod's wait for a machine went with it (Codex r8).
    args.room?.placing?.(null);
    return runStepInK8s({ ...args, resume: null }, hooks);
  }
  if (!BROWSER_AGAIN.has(first)) return first;
  args.emit("info", "browser: starting the sandbox again, waiting for the browser pod first");
  return runStepInK8sOnce(args, hooks, { browserInline: true });
}

async function runStepInK8sOnce(
  args: RunInContainerArgs,
  hooks: ServiceHooks = {},
  // The second try after the browser pod could not be had: await it first,
  // as before the overlap, so the image is chosen knowing.
  opts: { browserInline?: boolean } = {},
): Promise<ContainerStepOutcome> {
  // This drive is done with the step: the worker is shutting down, or the
  // step's drive was superseded (the fences: another worker took the run
  // over, or the run was ended elsewhere). Nothing may ack, copy out, keep
  // outputs or touch go once it holds.
  const abandoned = () => detaching || args.superseded?.() === true;
  // Whether the record names this pod as the step's sandbox, so a driver
  // that inherits the run may re-attach to it: a resumed pod (the record
  // named it), or one this drive made whose checkpoint save landed. A pod
  // whose checkpoint save was the refused one is nobody's but this drive's.
  let onRecord = !!args.resume;
  // And let go of the pod as on a detach (deleting nothing): only a pod a
  // driver may come back to. A takeover's driver re-attaches to the pod the
  // record names; a run ended elsewhere is taken over by nobody, and a pod
  // that never reached the record is known to nobody: those are deleted.
  const lettingGo = () => detaching || (args.superseded?.() === true && args.supersededBy?.() !== "ended" && onRecord);
  // Start-up phases are measured from here, before anything the step waits
  // on (run-container.ts#STARTUP_PHASES); t0 below is the rent clock.
  const begin = Date.now();
  const phases: StartupPhases = {};
  // `at` lets a caller stamp a phase at a moment OTHER than now — FOL-46 uses it
  // so `services` reads the search pod's TRUE ready time (captured inside the
  // ensure promise) rather than when the gate happened to await it. Defaults to
  // now, so every other call is unchanged.
  const markNow = (phase: keyof StartupPhases, at?: number) => { phases[phase] = (at ?? Date.now()) - begin; };
  // A step served from the shared runtime layer says so in its trace; the pod
  // cannot mark the read-only entry used, so the worker keeps that clock.
  const emitThrough = args.emit;
  args = {
    ...args,
    emit: (type, text, extra) => {
      if (type === "info" && text.includes(": shared")) noteSharedUse(text);
      const b = extra?.browser;
      if (b) {
        const kind = b.kind.replace(".", "_");
        opsLog(type === "error" ? "warn" : "info", "run.browser", {
          runId: args.runId, pod: name, kind,
          ...("phase" in b ? { phase: b.phase, ms: b.ms, requestId: b.callId } : {}),
          ...(b.kind === "browse.phase" ? { outcome: b.edge } : {}),
          ...(b.kind === "browser.memory" ? { percent: b.percent, bytes: b.usedBytes } : {}),
          ...(b.kind === "browser.oom" ? { bytes: b.limitBytes } : {}),
        });
      }
      emitThrough(type, text, extra);
    },
  };
  const image = process.env.FOLDRUN_RUNNER_IMAGE;
  if (!image) {
    args.emit("error", "FOLDRUN_RUN_ISOLATION=k8s needs FOLDRUN_RUNNER_IMAGE (an image the cluster can pull)");
    return { status: "failed", result: null, costUsd: null };
  }

  const ns = namespace();
  await kc(["create", "namespace", ns]); // idempotent-by-outcome; AlreadyExists is fine

  // Resume: the pod is the one the record names, and this driver applies
  // its output from the line after the last one the previous driver did.
  const resuming = args.resume ?? null;
  const name = resuming ? resuming.ref : `foldrun-run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const podRef = `pod/${name}`;
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-k8s-"));
  let runtimeState: RestoreState | null = null;
  let created = false;
  let copyBackDisk = "";
  /** The watch on a fresh pod's placement (placement-watch.ts), until it is placed. */
  let placement: PlacementWatch | null = null;
  let growing = false;
  let unwatch: (() => void) | null = null;
  let ended = false;
  let browseLease: { token: string; tenant: string } | null = null;
  /** What the workspace looked like going in — a directory for a fresh
   *  step, a hash manifest read back out of the pod for a resumed one. */
  let baseline: string | Record<string, string> | undefined;
  /** The revisions this step's stage-in started from, pinned until its copy-back
   *  is done (FOL-126 fixes): the copy-back is published against them. */
  let pinned: Awaited<ReturnType<typeof pinRunBase>> = null;
  const pinHolder = `${args.runId ?? "step"}/${name}`;
  let t0 = Date.now();
  let sandboxMs = 0;
  // FOL-46: ms the step pod sat Ready-but-idle waiting on our search and
  // browser pools (gateGoOnServices). Credited out of billed totalMs below so
  // a cold service pod is the platform's cost, not the customer's.
  let serviceWaitMs = 0;
  /** The image this step's pod runs, for the record (StepRecord.image).
   *  Unknown on a resumed step — the first driver recorded it. */
  let ran: ContainerStepOutcome["image"] = null;
  // Only Kubernetes can confirm the runner died of OOM. A browser crash,
  // a driver error string or exit 128 alone cannot establish that.
  let oom: string | undefined, oomLimit: string | undefined;
  let reportedOom = false;
  const reportRunnerOom = () => {
    if (!oom || reportedOom) return;
    reportedOom = true;
    const gib = memGiB(oomLimit ?? (resuming ? "" : k8sMemory((args.limits ?? resolveResources(args.size)).memory)));
    const browser = args.input.command === undefined && args.input.scripts.some(isGalleryWeb) && grantsBrowsing(args.input.scripts, args.env);
    args.emit("error", `sandbox ended: ${oom} — the sandbox ran out of memory`,
      browser ? { browser: { kind: "browser.oom", ...(gib > 0 ? { limitBytes: Math.round(gib * 2 ** 30) } : {}) } } : undefined);
  };
  let observed: string | undefined;
  const ours = (code?: string) => code && !abandoned() && !args.stopRequested?.() && !oom ? { ours: code } : {};
  const endReason = (starting = false) => podEndReason(ns, name, (reason, limit) => {
    if (oom) return;
    oom = reason;
    oomLimit = limit;
  }, code => { if (code !== "pod_start" || starting) observed = code; });

  try {
    if (resuming) {
      const reason = await endReason();
      if (reason === "pod gone" || reason === null && (await kc(["get", "pod", name, "-n", ns])).status !== 0) {
        args.emit("error", `sandbox ${name} is gone — the step cannot be resumed`);
        return { status: "failed", result: null, costUsd: null, ...ours(observed), reason: "sandbox gone before the driver could re-attach" };
      }
      // The pod waits for /opt/runner/job/go (SHIM), which only the driver that made it touches, after the stage-in and
      // the wait for its browser and search pods. A driver replaced before that (a deploy rolled the worker, FOL-743)
      // left a pod no one will ever start: a re-attach would tail an empty log until the shim gives up, ten minutes
      // on. Nothing consumed and no go: the step never began, so it is started again, not resumed. Only a positive
      // answer counts (a Pending pod, or go-absent from the pod itself); anything unclear re-attaches as before.
      if (resuming.consumed === 0 && reason === null) {
        const phase = (await kc(["get", "pod", name, "-n", ns, "-o", "jsonpath={.status.phase}"])).out.trim();
        let neverStarted = phase === "Pending";
        if (phase === "Running") {
          const marker = await kc(["exec", "-n", ns, name, "--", "sh", "-c", "[ -f /opt/runner/job/go ] && echo go-present || echo go-absent"], undefined, 20_000);
          neverStarted = marker.status === 0 && marker.out.includes("go-absent");
        }
        if (neverStarted) {
          args.emit("info", `driver changed before the sandbox ${name} was told to start — starting the step again`);
          await kc(["delete", `pod/${name}`, "-n", ns, "--wait=false"]);
          const again = { status: "failed" as const, result: null, costUsd: null, reason: "sandbox never started: driver changed before go" };
          NOT_STARTED_AGAIN.add(again);
          return again;
        }
      }
      created = true; // ours to delete when done, as if we had made it
      const disk = await kc(["get", "pod", name, "-n", ns, "-o",
        'jsonpath={.spec.containers[?(@.name=="runner")].resources.limits.ephemeral-storage}']);
      const quantity = disk.status === 0 ? disk.out.trim() : "";
      copyBackDisk = diskQuantityMi(quantity) > 0 ? quantity : resuming.diskGiB === undefined ? "" : String(resuming.diskGiB * 2 ** 30);
      // What the first driver handed in, as the HOST noted it — never read
      // back out of the pod, where the step could have rewritten it
      // (FOL-96). Without it every file reads as changed: correct for data,
      // just noisier; configuration is refused either way.
      baseline = args.runId ? await readHandedIn(args.workspaceRoot, args.runId, name, args.tenant) : undefined;
      if (!baseline) args.emit("info", "re-attached without a record of the original files — keeping data and approved authored files only");
      // And which revisions it started from, so this driver publishes the
      // copy-back against the same base (FOL-126 fixes).
      const recorded = args.runId && args.tenant ? await readBaseRevision(args.workspaceRoot, args.runId, name, args.tenant) : undefined;
      if (recorded && args.tenant) pinned = await repinRunBase(args.tenant, path.basename(args.workspaceRoot), recorded, pinHolder);
      args.emit("info", `re-attached to ${name} (${resuming.consumed} lines already applied)${reason ? ` — pod already ended: ${reason}` : ""}`);
      // The pod's network is what it was made with, not what this driver
      // would make now: a step started before a switch changed (FOL-110
      // FOLDRUN_BROWSE_ENFORCE, FOLDRUN_NETWORK_ENFORCE) keeps its old wall.
      // Its label is the truth; the trace says when it differs.
      const label = await kc(["get", "pod", name, "-n", ns, "-o", "jsonpath={.metadata.labels.foldrun\\.io/network}"]);
      const line = label.status === 0 ? resumedNetworkLine(label.out.trim() === "filtered", wantsFiltered(args.network)) : null;
      if (line) args.emit("info", line);
      const dnsLabel = await kc(["get", "pod", name, "-n", ns, "-o", "jsonpath={.metadata.labels.foldrun\\.io/dns}"]);
      const dnsLine = dnsLabel.status === 0 ? resumedDnsLine(dnsLabel.out.trim() === "none", wantsFiltered(args.network) && dnsWallEnabled()) : null;
      if (dnsLine) args.emit("info", dnsLine);
      // FOL-695: a run held to its hosts never runs on in a sandbox without
      // both walls — whatever made it so, the step stops here.
      if (args.network?.held === true && (label.status !== 0 || label.out.trim() !== "filtered" || dnsLabel.status !== 0 || dnsLabel.out.trim() !== "none")) {
        throw new Error("network: this run was started with its own hosts, and the sandbox it would re-attach to is not walled to the egress proxy and DNS — stopped, not run on");
      }
      if (args.network?.guarded === true && (label.status !== 0 || label.out.trim() !== "filtered")) {
        throw new Error("network: network.before hooks guard this agent, and the sandbox it would re-attach to is not walled to the egress proxy — stopped, not run on");
      }
    }
    // Stage exactly what the docker path stages — same single definition of
    // platform-owned, so the two executors cannot drift.
    const wsIn = path.join(staging, "workspace");
    const libIn = path.join(staging, "library");
    // The job's own inputs sit under opt/runner/job so that one tar rooted
    // at staging lands them at /opt/runner/job in the pod (see unpackIntoPod).
    const jobIn = path.join(staging, "opt", "runner", "job");
    if (!resuming) {
    fs.mkdirSync(jobIn, { recursive: true });
    // A snapshot step's fresh attempt: whatever an earlier attempt kept for it goes first (FOL-496).
    const clearKey = snapshotKey(args);
    if (clearKey) await clearSnapshotOutputs(args.workspaceRoot, args.tenant!, args.runId!, clearKey);
    // Which revisions this step starts from, recorded BEFORE the folder is read
    // (FOL-126 fixes): a save landing meanwhile then reads as a change since.
    if (args.tenant) {
      pinned = await pinRunBase(args.tenant, path.basename(args.workspaceRoot), pinHolder);
      if (pinned && args.runId) await writeBaseRevision(args.workspaceRoot, args.runId, name, pinned.base, args.tenant);
    }
    // From the revision head when `revisions.read` is on and the head can
    // give every blob; otherwise the folder (stage-from-head.ts).
    // A snapshot step never sees the project's agents/*/outputs/ (FOL-496).
    const skipStaged = (rel: string) => isPlatformPath(rel) || retiredScriptPath(rel) || Boolean(args.snapshot && sharedOutputsPath(rel)) || leftOut.paths.has(rel);
    // FOL-668: a reuse: step is given exactly the files its key was made from, and nothing else.
    if (args.pinned) stagePinned(args.pinned, wsIn, libIn);
    const leftOut = storageLeftOut(args.workspaceRoot, args.pinned ? undefined : args.storageInputs);
    if (leftOut.paths.size) args.emit("info", leftOutLine(leftOut));
    const fromHead = args.pinned ? true : args.tenant ? await stageFromHead(args.tenant, path.basename(args.workspaceRoot), args.workspaceRoot, wsIn, skipStaged) : false;
    if (!fromHead) {
      await copyForStep(args.workspaceRoot, wsIn, skipStaged);
    }
    // A test run: what its earlier steps wrote, over the real files, before
    // the times and the baseline are taken (core test-mode#overlayTestWrites).
    if (args.divert) {
      const laid = overlayTestWrites(wsIn, args.divert.to, storageLeftOut(args.divert.to, args.pinned ? undefined : args.storageInputs).paths);
      if (laid.length) args.emit("info", `test: this step sees ${laid.length} file${laid.length === 1 ? "" : "s"} earlier steps of this run wrote`);
    }
    // A snapshot step (Part B3): the folder a person sent, at
    // agents/<name>/snapshot/ — staged before the times and the baseline, so
    // it is what the step was handed. A workspace's own folder of that name
    // never mixes in.
    if (args.snapshot) {
      if (!args.tenant) throw new Error("a snapshot step needs its organization");
      const into = path.join(wsIn, args.input.agentRel, "snapshot");
      fs.rmSync(into, { recursive: true, force: true });
      const entries = await snapshotEntries(args.tenant, path.basename(args.workspaceRoot), args.snapshot.id);
      for (const e of entries) {
        const abs = path.join(into, e.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, e.content, { mode: e.mode });
      }
      args.emit("info", `snapshot: ${entries.length} file${entries.length === 1 ? "" : "s"} in snapshot/ (${args.snapshot.id.slice(0, 12)})`);
    }
    // The run's inputs (FOL-163), at agents/<name>/inputs/ — the bytes held
    // for the run when it was made, written fresh, before the times and the
    // baseline, so they are what the step was handed and never come back.
    if (args.inputs?.files.length) {
      if (!args.tenant) throw new Error("a step with inputs needs its organization");
      const inputsDir = path.join(wsIn, args.input.agentRel, INPUTS_DIR);
      const staged = await stageRunInputs(args.tenant, path.basename(args.workspaceRoot), args.inputs.runId, args.inputs.files, inputsDir);
      args.emit("info", stagedLine(staged.files, staged.bytes));
      // `<file>.txt` beside the media ones (input-text.ts), through the
      // extraction pods when this install has them (index.ts registers
      // extractText only then): bounded, best effort, never fails the step.
      const extractText = corePlatform.extractText;
      if (extractText) {
        await textBesideInputs({
          tenant: args.tenant,
          workspace: path.basename(args.workspaceRoot),
          runId: args.inputs.runId,
          files: args.inputs.files,
          dir: inputsDir,
          extract: (ask) => extractText(ask),
          emit: (line) => args.emit("info", line),
        });
      }
    }
    // The workspace's real mtimes ride in beside the files and are put back
    // right after the unpack, in the same exec — see mtimeManifest and
    // unpackIntoPod. Outside wsIn: it is the job's, not the workspace's.
    fs.writeFileSync(path.join(jobIn, "mtimes.json"), JSON.stringify(mtimeManifest(wsIn)));
    baseline = wsIn;
    if (!args.pinned) {
      if (args.galleryRoot && fs.existsSync(args.galleryRoot)) stageLibrary(args.galleryRoot, libIn);
      if (fs.existsSync(args.libraryRoot)) stageLibrary(args.libraryRoot, libIn);
      else fs.mkdirSync(libIn, { recursive: true });
    }
    fs.writeFileSync(path.join(jobIn, "input.json"), JSON.stringify(args.input, null, 2));
    // The account's key for its runtime: system: snapshots, for the pod's
    // root start-up alone: rootStartSh moves it out of the job folder, where
    // only root can read it, before the agent user exists in the pod (FOL-129).
    const snapKey = aptSnapshotKey(args.tenant);
    if (snapKey) fs.writeFileSync(path.join(jobIn, "snapshot.key"), snapKey, { mode: 0o600 });
    // The copy-in's fingerprint, kept on the host beside the run, so a driver
    // that inherits this step can tell what it changed without this staging
    // directory, which dies with this process (FOL-96: no longer in the pod).
    // The large files a piece at a time: gigabytes of video hashed in one go
    // held up every other run on this worker (core file-sha.ts).
    await warmTree(wsIn);
    if (args.runId) await writeHandedIn(args.workspaceRoot, args.runId, name, hashTree(wsIn), args.tenant);
    // The account's own service pods — search, browser — for the steps that
    // grant the tools that use them, started now if they are not up. A
    // step that grants neither starts nothing: the pods are the account's
    // bill.
    const services = await accountServiceEnv({
      tenant: args.tenant,
      test: args.test,
      scripts: args.input.scripts,
      env: args.env,
      emit: (line) => args.emit("info", line),
      // A walled step searches through the proxy's door, if at all (FOL-128).
      filtered: wantsFiltered(args.network),
      // FOL-46: start the search pod but do not wait for it here — it boots
      // alongside the step pod and is awaited right before `go` (the gate).
      deferSearch: true,
      // …and the browser pod the same way (28 Oct), except on the try after
      // it could not be had.
      deferBrowser: !opts.browserInline,
      pod: name,
      ensureSearch: hooks.ensureSearch,
      ensureBrowser: hooks.ensureBrowser,
      ...(hooks.ensureBrowse ? { ensureBrowse: hooks.ensureBrowse } : {}),
      ...(args.input.timeoutSec ? { deadlineSec: stepDeadlineSec(args.input, 180)! } : {}),
    });
    if (services.env[BROWSE_SERVICE_ENV] && args.tenant) browseLease = { token: leaseTokenOf(services.env.FOLDRUN_EGRESS)!, tenant: args.tenant };
    if (services.failed) {
      args.emit("error", services.failed);
      return { status: "failed", result: null, costUsd: null, reason: services.failed };
    }
    // The no-service case (and a browser awaited inline, on a second try) is
    // marked here as before; a deferred search or browser pod is still
    // booting and is re-marked at the gate with its real Ready moment.
    markNow("services");
    // Which image — after the services, because whether a browsing step
    // may run slim depends on the account's browser pod being up for it.
    const chosen = runnerImageFor(args.input, services.env, (sc) =>
      stagedScriptSource(path.join(wsIn, args.input.agentRel), path.join(libIn, "tools"), sc),
    );
    if (chosen.pod) {
      services.env[POD_ONLY_ENV] = "1";
      services.env[POD_EVENTS_ENV] = POD_EVENTS_FILE;
    }
    const lease = leaseTokenOf(services.env.FOLDRUN_EGRESS), attempt = args.env.FOLDRUN_STEP_ATTEMPT_ID;
    const waitSec = Math.min(Number(setting("runner.browser_wait_sec")), args.input.browserWaitSec ?? 0);
    if (takeoverEnabled() && lease && attempt && takeoverEligible({ waitSec, variant: chosen.variant, test: args.test, input: args.input, env: services.env })) {
      // Driver-only, unlinked before tools start. A failed exchange leaves viewing available.
      const hardEnd = Date.now() + (stepDeadlineSec(args.input, 0) ?? 21600) * 1000;
      const bootstrap = await issueBootstrap(lease, name, attempt, waitSec, hardEnd).catch(() => null);
      if (bootstrap) fs.writeFileSync(path.join(jobIn, "live-control.json"), JSON.stringify({ bootstrap, pod: name, waitSec }), { mode: 0o600 });
    }
    ran = { variant: chosen.variant, ...(chosen.why ? { why: chosen.why } : {}), ...(chosen.pod ? { pod: true } : {}) };
    fs.writeFileSync(path.join(jobIn, "env.sh"), envFileShell(services.env), { mode: 0o600 });
    // What root's start-up may read of it: the proxy apt goes through (FOL-130).
    fs.writeFileSync(path.join(jobIn, "root-env.sh"), rootEnvShell(services.env), { mode: 0o600 });

    // The rent clock starts at apply. Everything before it — copying the
    // workspace into staging — is host work on a machine that is already
    // paid for; the pod is the thing that scales to zero and therefore the
    // thing that costs when it doesn't.
    // Room on the cluster before the pod exists (pod-room.ts): the wait is
    // before the rent clock, so it is never billed.
    const held = args.limits ?? resolveResources(args.size);
    copyBackDisk = diskOf(args.size, held.disk);
    // The account's compute pool and step maximum (limits.ts): the plan's,
    // the install's, or lower by the account's own `compute:`.
    // Every level's cap (27 Oct 2026): the account's pool and step maximum
    // (limits.ts: the plan's, the install's, or lower by its own
    // `compute:`), this workspace's pool, and this run's (its flow's
    // compute:, copied onto the run).
    const workspaceName = path.basename(args.workspaceRoot);
    const roomAccount = args.tenant ? accountSegment(args.tenant) ?? null : null;
    const limits = args.tenant ? await levelLimits(args.tenant, workspaceName, args.runId ? runPoolOf(args.tenant, workspaceName, args.runId) : null) : roomLimits();
    // Only indexed flow steps have a record at this workspace (a
    // consult can run from a scratch folder with its parent's run id).
    const gone = args.room?.key && args.tenant && args.runId ? () => {
      const run = readRun(args.tenant!, workspaceName, args.runId!);
      return !run || run.status === "completed" || run.status === "failed";
    } : undefined;
    const room = await admitPod({
      account: roomAccount,
      workspace: podLabelValue(workspaceName),
      needGiB: memGiB(k8sMemory(held.memory)),
      needCpu: Number(held.cpus) || 0,
      needDisk: memGiB(diskOf(args.size, held.disk)),
      ...(args.room?.key ? { key: args.room.key } : {}),
      limits,
      runId: args.runId,
      stopped: args.stopRequested,
      gone,
      // The fair order (pod-room.ts waitYourTurn): this step's place in
      // line, and the account's other steps waiting on the records.
      since: args.room?.since ? Date.parse(args.room.since) : null,
      waiting: args.room?.waiting,
      mayDefer: args.room?.mayDefer,
      recorded: recordedWaiters,
      // Code calls admitted on this account whose pods are not made yet
      // (FOL-303): counted, so a step never starts into room one was given.
      ...(args.tenant ? { reserved: async (pods: PodLike[]) => (await import("./code-jobs.ts")).codeReservations(args.tenant!, pods) } : {}),
      // And the pod reserved under the lock code claims and other workers take, before it is made (FOL-303, D8 (a)).
      ...(args.tenant && !resuming
        ? {
            commit: async (pods: PodLike[], blocked: (r: { gib: number; cpu: number; disk: number; count: number }) => string | null) =>
              (await import("./code-jobs.ts")).reserveFlowPod({ tenant: args.tenant!, pod: name, vcpu: Number(held.cpus) || 0, memGiB: memGiB(k8sMemory(held.memory)), diskGiB: memGiB(diskOf(args.size, held.disk)), pods, blocked }),
          }
        : {}),
      listPods: async () => {
        // Bounded: the check holds this worker's start lock, and kubectl's
        // own default is to wait for the API server forever. (By kc's own
        // timer — see kc for why not --request-timeout.)
        const got = await kc(["get", "pods", "-n", ns, "-o", "json"], undefined, 20_000);
        if (got.status !== 0) return null;
        try {
          return (JSON.parse(got.out).items ?? []) as PodLike[];
        } catch {
          return null;
        }
      },
      emit: (line) => args.emit("info", line),
    });
    if ("failed" in room) {
      // Ended elsewhere: no line (emit saves this driver's stale copy).
      if ("gone" in room && room.gone) return { status: "failed", result: null, costUsd: null, reason: room.failed };
      args.emit("error", room.failed);
      return { status: "failed", result: null, costUsd: null, reason: room.failed };
    }
    // No room, and the run may wait for it in the queue: nothing was
    // created, nothing rented. The runner sends the step back (core
    // runner.ts) and its run parks with its place in line.
    if ("deferred" in room) {
      return { status: "failed", deferred: room.deferred, result: null, costUsd: null };
    }
    // A stop between the room and the pod: the stop's sweep of the run's
    // pods ran before this one existed, so it is this launch that must look
    // (live check 21 Oct: a step that had its room six seconds before the
    // stop created its pod after it, and ran to the end).
    const stoppedHere = (when: string) => {
      // Ended elsewhere first, and then without a line: stopRequested and
      // emit both save this driver's copy, which would write the stale
      // running record back over the finished one.
      if (gone?.()) return { status: "failed" as const, result: null, costUsd: null, reason: `the run ended ${when}` };
      if (!args.stopRequested?.()) return null;
      const reason = `stopped ${when}`;
      args.emit("error", reason);
      return { status: "failed" as const, result: null, costUsd: null, reason };
    };
    let applied: { status: number | null; out: string } | undefined;
    try {
      const stopped = stoppedHere("before its sandbox was created");
      if (stopped) return stopped;
      markNow("room");
      t0 = Date.now();
      // The pod's own deadline mirrors the in-process backstop (below), plus a
      // small margin so the watch loop is normally the one to act — the pod
      // deadline is the fallback for when the platform is not there to.
      // A wait for a person's answer does not count against timeout: (FOL-654),
      // so both deadlines also leave room for every question the step may ask.
      const deadlineSec = stepDeadlineSec(args.input, 180);
      if (chosen.pod) args.emit("info", "image: slim — browses through the organization's browser pod (a lost pod is reconnected; past that, a step that has only read re-runs on full)");
      else if (chosen.variant === "slim") args.emit("info", "image: slim (this step grants no browser)");
      else if (chosen.why) args.emit("info", `image: full (${chosen.why})`);
      // Walled from DNS as well (FOL-128): the proxy's address goes in the
      // pod's /etc/hosts, found now — and when it cannot be, the step does
      // not start rather than start with the resolver it was meant not to have.
      const filtered = wantsFiltered(args.network);
      let walledDns: { hostAliases: HostAlias[] } | undefined;
      if (filtered && dnsWallEnabled()) {
        walledDns = { hostAliases: await egressHostAliases(process.env.FOLDRUN_EGRESS_URL) };
        args.emit("info", DNS_WALLED_LINE);
      } else if (filtered) args.emit("info", DNS_OPEN_LINE);
      await ensureAccountCache(args.tenant, kc);
      // A step's pod may start small and grow (run-grow.ts); no other pod built from runPodManifest does.
      let pod = withGrow(runPodManifest(name, chosen.image, args.runId, args.size, deadlineSec, args.tenant, args.test === true, filtered, args.limits, podLabelValue(workspaceName), walledDns));
      growing = growsFrom(pod);
      // The egress CA in the system store too (FOL-144), for a step that gets
      // it: built by an init container from a platform-owned ConfigMap,
      // mounted read-only — never read by root from the agent's job folder.
      const caPem = egressCaPemOf(args.env);
      if (caPem) {
        if (await ensureEgressCaConfigMap(caPem, kc)) {
          pod = withSystemCaTrust(pod, egressCaConfigMapName(caPem));
          args.emit("info", SYSTEM_CA_LINE);
        } else args.emit("info", "egress CA: could not be put in this sandbox's system store — programs that read only the system store (WebKit) will not trust the egress proxy's certificate");
      }
      applied = await applyRetrying(kc, JSON.stringify(pod), (line) => args.emit("info", line));
    } finally {
      // The pod is counted from here on: the next step's check sees it (a failed create drops its reservation).
      room.release(applied?.status === 0);
    }
    if (applied.status !== 0) {
      const reason = `pod create failed:\n${applied.out.slice(0, 800)}`;
      if (applied.status !== null && !TRANSIENT.test(applied.out)) throw new Error(reason);
      return { status: "failed", result: null, costUsd: null, reason, ...ours("pod_create") };
    }
    created = true;
    markNow("applied");
    // And once more now the pod exists: the finally below deletes it.
    {
      const stopped = stoppedHere("as its sandbox was being created");
      if (stopped) return stopped;
    }
    // On the record from the moment it exists: a driver rolled between here
    // and the first output line still knows which pod to come back to.
    args.checkpoint?.(name, 0);
    // That checkpoint saves at once: refused (the drive was superseded first,
    // or by that very save), the pod is not on the record and nobody but
    // this drive knows of it. It is deleted (the finally), never told to go.
    onRecord = !args.superseded?.();
    if (abandoned()) return { status: "failed", result: null, costUsd: null, reason: "driver superseded before its sandbox started" };

    // Why it is not placed yet, said the moment the cluster says it (9 Dec
    // 2026): this used to wait for the readiness window below to run out.
    const placing = args.room?.placing;
    if (placing) placement = watchPlacement({ ns, name, on: placing });
    // Said while it waits: a cold start can take a minute (FOL-641).
    const stopTicker = startTicker(args.emit);
    let ready = await kc(["wait", "--for=condition=Ready", podRef, "-n", ns, `--timeout=${START_WINDOW_SEC}s`]);
    // No node with room for it (27 Oct 2026): the scheduler says so on the
    // pod. That is a wait, not a failure — most often disk or memory the
    // node does not have free just now. It waits as long as it takes, and
    // the time is not charged; anything else that keeps a pod from Ready
    // still fails the step, as before.
    let unplaced = "";
    const seen: Placement = { nominated: false };
    while (ready.status !== 0) {
      const why = await unschedulable(ns, name, seen);
      if (why) {
        const stopped = stoppedHere("while it waited for a node with room");
        if (stopped) {
          stopTicker();
          placement?.stop();
          return stopped;
        }
        if (why !== unplaced) args.emit("info", `room: no node has room for this sandbox yet — ${why}; waiting, not charged`);
        unplaced = why;
        ready = await kc(["wait", "--for=condition=Ready", podRef, "-n", ns, "--timeout=60s"]);
        continue;
      }
      // Placed, or held by something waiting cannot cure. A placed pod gets
      // the full start-up window from the moment it was placed, not what is
      // left of a poll (Codex review) — nor of the first window: on a node
      // Karpenter has just added, the image is pulled after placement
      // (27 Oct 2026). Placed at once and still not Ready is a failure, as
      // before.
      const placedAt = await scheduledAt(ns, name);
      const left = placedAt ? START_WINDOW_SEC * 1000 - (Date.now() - placedAt) : 0;
      if (left < 5_000) break;
      ready = await kc(["wait", "--for=condition=Ready", podRef, "-n", ns, `--timeout=${Math.ceil(left / 1000)}s`]);
    }
    stopTicker();
    placement?.stop(ready.status === 0);
    if (ready.status !== 0) {
      const end = await endReason(true);
      return { status: "failed", result: null, costUsd: null, reason: end ?? `pod never became ready:\n${ready.out.slice(0, 800)}`, ...ours(observed) };
    }
    if (unplaced) {
      // Credited like a wait for our services: from apply to the moment
      // the scheduler placed it.
      const placedAt = await scheduledAt(ns, name);
      if (placedAt) serviceWaitMs += Math.max(0, placedAt - t0);
      args.emit("info", "room: a node had room — starting");
    }
    // Scheduling + image + gVisor sandbox boot. This is the cold-start
    // number: the one that decides whether a human can wait on a run.
    sandboxMs = Date.now() - t0;
    markNow("ready");
    // From Ready on, its memory request follows its sandbox's use (run-grow.ts): stage-in and restores too (Codex).
    if (growing) unwatch = watchMemory(ns, name, new RunGrower(ns, name, { kc, say: (line) => args.emit("info", line) }));
    {
      const stopped = stoppedHere("while its sandbox started");
      if (stopped) return stopped;
    }

    // One tar, one exec, where there were six `kubectl cp` — each itself an
    // exec of tar inside the pod — and a seventh exec to restore mtimes.
    // staging holds exactly workspace/, library/ and opt/runner/job/{input,
    // in,env,mtimes}, so `tar c -C staging workspace library opt` names each
    // member at the path it lands at under `tar x -C /`. kubectl cp forced
    // `tar -m` (every file stamped "now", which the manifest then undid);
    // this unpack keeps the real mtimes and reapplies the manifest in the
    // same exec right after — non-fatally, exactly as the old restore was.
    const { create, exec } = stageInArgs(staging, ns, name);
    const staged = await unpackIntoPod(create, exec);
    if (staged.status !== 0) throw new Error(`stage-in failed:\n${staged.out.slice(0, 500)}`);
    if (staged.out.includes("mtimes-not-restored")) args.emit("error", "file times not restored — freshness checks may pass on old files");
    markNow("files");
    // The runtime this step declares, out of the object store and into the
    // pod's own disk, before anything in it starts (runtime-archives.ts).
    if (runtimeStoreOn() && args.tenant && args.input.runtime) {
      runtimeState = await restoreRuntime({ tenant: args.tenant, spec: args.input.runtime, image: chosen.image, place: { ns, pod: name }, shared: sharedLayerEnabled() });
      for (const line of runtimeState.lines) args.emit("info", line);
    }
    // The CNI programs a new pod's NetworkPolicy rules a moment after the
    // pod is up: measured on k3s/kube-router 2026-09-06, a request in the
    // first ~0.3 s reached an address every policy forbids, and by 0.5 s it
    // was blocked. So the first exec waits a floor past Ready.
    //
    // That was kube-router. On Cilium (every tier since 2026-09-15) the race
    // is gone: on dev-aws staging, 2026-10-18, 20 fresh runner-labelled pods
    // probing world (1.1.1.1:443) and the kube-API ClusterIP from their first
    // instruction never once connected, while allowed egress was open at 0 ms
    // — 20/20 clean (dev/ci/policy-race-check.sh reproduces it). So the floor
    // is configurable: FOLDRUN_POLICY_FLOOR_MS, default 2000 (kept for any CNI
    // not yet proven), 0 where a tier has passed the check. Run the check on a
    // tier before setting it to 0 there.
    // FOL-46: the search and browser pods started in parallel with this step
    // pod; each MUST be Ready before `go` (the step cannot reach them before
    // go anyway — the SHIM blocks on the go file — but its first call would
    // otherwise race the pod). Await them here, then the policy floor, then
    // touch go. A search pool that could not be had fails the step and the
    // finally deletes this pod — the same outcome an inline search failure
    // gives. A browser pool that could not be had is the inline path's
    // outcome too: the step runs Chromium itself (browserUnavailable below).
    const gate = await gateGoOnServices(
      { search: services.searchReady, browser: services.browserReady },
      async () => {
        const floorMs = policyFloorMs();
        const sinceReady = Date.now() - t0 - sandboxMs;
        if (sinceReady < floorMs) await new Promise((r) => setTimeout(r, floorMs - sinceReady));
        // Superseded meanwhile: never go (the agent would run with nobody watching).
        if (abandoned()) return;
        await kc(["exec", "-n", ns, name, "--", "touch", "/opt/runner/job/go"]);
      },
      {
        // The honest services-ready mark: when the search and browser pods
        // actually became Ready (the later), even though they overlapped the
        // step pod's boot. On a cold run this is LATER than `ready`/`files`,
        // which is the overlap made visible. readyAt is the ensures' own
        // resolution moment, not gate arrival; never earlier than what is
        // already marked.
        onReady: (readyAt) => markNow("services", servicesReadyAt(readyAt, phases.services === undefined ? undefined : begin + phases.services)),
        // A stop during the gate's wait keeps `go` untouched.
        stopped: args.stopRequested,
        // The browser pod could not be had. On the image this step got, the
        // inline path would have made the same pod with no browser address:
        // take the address back out of the env the pod sources at `go`, and
        // go — Chromium in the step, as before. On the slim image chosen to
        // browse through that pod there is no Chromium to fall back on: give
        // the pod back and start again the old way (runStepInK8s).
        browserUnavailable: async () => {
          if (services.env[BROWSE_SERVICE_ENV]) {
            // The step's browse pod could not be had: its calls run in the
            // step (the full image), as without the service.
            args.emit("info", BROWSE_SERVICE_UNAVAILABLE);
            delete services.env[BROWSE_SERVICE_ENV];
          } else args.emit("info", BROWSER_UNAVAILABLE);
          if (chosen.pod) return "again";
          delete services.env.FOLDRUN_BROWSER_WS;
          const put = await kc(["exec", "-i", "-n", ns, name, "--", "sh", "-c", "cat > /opt/runner/job/env.sh"], envFileShell(services.env));
          if (put.status !== 0) throw new Error(`could not take the browser address back out of the sandbox:\n${put.out.slice(0, 500)}`);
          return "go";
        },
      },
    );
    // Added to, never replacing: a wait for a node with room is credited
    // too (Codex review — it was overwritten here and billed).
    serviceWaitMs += gate.waitMs;
    // Superseded at the gate: go was not touched (above); the finally lets go
    // of the pod or deletes it.
    if (abandoned()) return { status: "failed", result: null, costUsd: null, reason: "driver superseded before its sandbox started" };
    if (gate.failed) {
      args.emit("error", gate.failed);
      return { status: "failed", result: null, costUsd: null, reason: gate.failed };
    }
    if (gate.stopped) {
      // The stop landed while this step idled at the gate waiting on our
      // service pools: go was never touched; return the same outcome
      // c498bba's marks give, and the finally (created=true) deletes the pod.
      const stopped = stoppedHere(services.browserReady && !services.searchReady ? "while its sandbox waited for its browser" : "while its sandbox waited for search");
      if (stopped) return stopped;
    }
    if (gate.again) {
      // Given back unused (go never touched): the finally deletes the pod,
      // and runStepInK8s starts the step again the way it ran before.
      const again = { status: "failed" as const, result: null, costUsd: null, reason: BROWSER_UNAVAILABLE };
      BROWSER_AGAIN.add(again);
      return again;
    }
    markNow("go");
    } // !resuming

    // The driver's stdout, streamed. `logs -f` ends only when the container
    // does, and the shim holds for the ack — so the `done` line, not the
    // stream's end, is the signal to move on.
    let firstOutputAt: number | null = null;
    // A re-attached pod is read for whether it grows, grow on or off (Codex).
    // Beside the log attach, never before it (Codex).
    if (resuming && !unwatch) {
      void resumeGrower(ns, name, { kc, say: (line: string) => args.emit("info", line) }).then((g) => (g && !ended ? (unwatch = watchMemory(ns, name, g)) : g?.stop()));
    }
    const outcome = await new Promise<ContainerStepOutcome>((resolve) => {
      let settled = false;
      let reattaches = 0;
      let child: ReturnType<typeof spawn> | null = null;
      let exitWatch: ReturnType<typeof setInterval> | null = null;
      const MAX_REATTACH = 5;
      // A superseded drive stops following the pod's log at once (only its
      // own stream ends; the pod goes on for the driver that took it over).
      const letGoWatch = setInterval(() => {
        if (!settled && args.superseded?.()) finish({ status: "failed", result: null, costUsd: null, reason: "driver superseded — the run's new driver finishes the step" });
      }, letGoWatchMs());
      // No `timeout:` on the step means no backstop: the step runs until it
      // finishes. There used to be a silent 15-minute default here, and it
      // killed an enricher that was doing exactly what it was asked.
      const backstopSec = stepDeadlineSec(args.input, 120);
      const backstopMs = backstopSec ? backstopSec * 1000 : null;
      const finish = (value: ContainerStepOutcome) => {
        if (settled) return;
        settled = true;
        backstop?.clear();
        if (exitWatch) clearInterval(exitWatch);
        clearInterval(letGoWatch);
        child?.kill();
        resolve(value);
      };
      // Fail the step, but do NOT delete the pod here: the copy-out below
      // needs it alive, and the finally deletes it right after. Deleting
      // first lost every file the step had written — an enricher killed at
      // 17 minutes left nothing, not even the rows it had finished. The
      // pod's own activeDeadlineSeconds sits 60s past this backstop, which
      // is the window the copy-out gets.
      const backstop = backstopMs
        ? setLongTimeout(() => {
            args.emit("error", `pod exceeded its ${Math.round(backstopMs / 1000)}s backstop — stopping; copying its files out first`);
            finish({ status: "failed", result: null, costUsd: null });
          }, backstopMs)
        : null;

      /** One parsed line, the `index`-th of the log (1-based). Returns true
       *  when it was the terminal one. The checkpoint goes on the record
       *  BEFORE the line is applied — the emit that follows saves both — so
       *  a driver that dies between them replays this one line, never
       *  loses one. */
      // What the step declared: a tool line's display names one of these or is dropped (FOL-608).
      const displayDeclared = displayDeclaredOf(args.input);
      // What `handled` counts, for the life of this pod (FOL-717). "seq": the driver's own line numbers (`n` on every
      // event and on done), so a log the cluster rotated — a new file that starts again at line 1 — neither skips
      // nor repeats a line. "line": the place in `kubectl logs`, as before, for a driver from before the numbers and
      // for a checkpoint written in places (an older worker's: a place cannot be turned into a number). Undecided
      // until the first event or done line says which.
      let cursor: "line" | "seq" | undefined = resuming ? (resuming.cursor ?? (resuming.consumed > 0 ? "line" : undefined)) : undefined;
      // The last line applied: in "line", its place (1-based); in "seq", the last number applied with none missing
      // before it. Across the stream, its re-attaches and every re-read.
      let handled = resuming && cursor ? resuming.consumed : 0;
      // "seq": lines that came after a gap, by number, until the missing ones arrive (or are given up on).
      const held = new Map<number, NonNullable<ReturnType<typeof parseDriverRecord>>>();
      const stripSeq = <T extends { n?: number }>(r: T): Omit<T, "n"> => {
        const { n: _n, ...rest } = r;
        return rest;
      };
      /** "seq": apply one record whose number is the next one. Returns true when it settled the step. */
      const applySeq = (rec: NonNullable<ReturnType<typeof parseDriverRecord>>, n: number): boolean => {
        // Applied once, from whichever reader: a held copy of it goes too (Codex r5).
        held.delete(n);
        handled = n;
        firstOutputAt ??= Date.now();
        // The checkpoint goes on the record BEFORE the line is applied — the emit that follows saves both.
        args.checkpoint?.(name, n, "seq");
        if (rec.e === "event") {
          const { e: _e, type, text, n: _n, ...extra } = rec;
          args.emit(type, text, extra);
          return false;
        }
        finish(stripSeq(rec) as ContainerStepOutcome);
        return true;
      };
      /** "seq": one numbered record from any reader — the stream, a recovery re-read, the exit watcher's re-read or
       *  the done.json kept in the sandbox. Returns true when the step settled. */
      const takeSeq = (rec: NonNullable<ReturnType<typeof parseDriverRecord>>): boolean => {
        // Another worker's now, or already settled: nothing more is applied (Codex r6).
        if (settled || abandoned()) return true;
        const n = rec.n;
        // A record with no valid number on a numbered pod cannot be placed: it is not applied (never by its place).
        if (n === undefined) return false;
        if (n > seenTop) seenTop = n;
        if (n <= handled) {
          // Applied before. A done line already checkpointed still settles: a driver that died after checkpointing
          // it but before settling must settle on it here.
          if (rec.e === "done") {
            finish(stripSeq(rec) as ContainerStepOutcome);
            return true;
          }
          return false;
        }
        if (n > handled + 1) {
          // A gap: hold it, and look for the lines before it in the log as it is now. Lines written before this one
          // that are not in the current file were rotated away and will not come (FOL-717).
          held.set(n, rec);
          void fillGap();
          return false;
        }
        if (applySeq(rec, n)) return true;
        for (let next = held.get(handled + 1); next; next = held.get(handled + 1)) {
          held.delete(handled + 1);
          if (applySeq(next, handled + 1)) return true;
        }
        return false;
      };
      // One search at a time for the lines a gap is missing.
      let filling: Promise<void> | null = null;
      // The highest number seen by any reader: everything below it was written before it.
      let seenTop = 0;
      /** Lines are missing before a held one: re-read the log, twice when the reads succeed, then settle the gap
       *  with what is there. kubelet keeps only the current log file readable, so a rotated-away line is gone. */
      const fillGap = (): Promise<void> => {
        if (filling) return filling;
        let again = false;
        filling = (async () => {
          let reads = 0;
          // The numbers a successful read has answered for: any below the highest seen before it began, or in it.
          let covered = handled;
          for (let tries = 0; reads < 2 && tries < KEPT_TRIES && !settled && !abandoned() && held.size; tries += 1) {
            if (tries > 0) await new Promise((r) => setTimeout(r, 2000));
            if (settled || abandoned() || !held.size) return;
            const before = seenTop;
            const full = await kc(["logs", name, "-n", ns], undefined, 120_000, { stdoutOnly: true });
            if (settled || abandoned()) return;
            // A read that failed is the cluster, not the log: it does not count as having looked.
            if (full.status !== 0) continue;
            reads += 1;
            const lines = full.out.split("\n");
            if (lines.length && lines[lines.length - 1] === "") lines.pop();
            let inRead = 0;
            for (let i = 0; i < lines.length; i += 1) {
              const n = parseDriverRecord(lines[i]!)?.n ?? 0;
              if (n > inRead) inRead = n;
              if (handle(lines[i]!, i + 1) || settled) return;
            }
            covered = Math.max(covered, before, inRead);
          }
          if (settled || abandoned() || !held.size) return;
          settleGap(reads, reads ? covered : Infinity);
          // A gap that opened after the reads began has not been looked for yet: a fresh search (Codex r4).
          again = !settled && !abandoned() && held.size > 0;
        })().finally(() => {
          filling = null;
          if (again) void fillGap();
        });
        return filling;
      };
      /** Lines before a held one are not in the log. A command step is failed: its pass or fail is its exit line,
       *  which may be among them. An agent step goes on past them with a note: its outcome is in its done line.
       *  A command step's checkpoint is never moved past the gap, so a worker that inherits the run finds the
       *  same gap and decides the same way. */
      const settleGap = (reads: number, covered: number) => {
        // From the records that arrived, never one step per missing number: a gap can be millions wide (Codex).
        // Only what the reads answered for: a record past `covered` came after them, and so may its gap (Codex r4).
        const keys = [...held.keys()].filter((k) => k <= covered).sort((a, b) => a - b);
        if (!keys.length) return;
        const gaps: string[] = [];
        let count = 0;
        let prev = handled;
        for (const k of keys) {
          if (k > prev + 1) {
            gaps.push(k - 1 === prev + 1 ? String(prev + 1) : `${prev + 1}–${k - 1}`);
            count += k - 1 - prev;
          }
          prev = k;
        }
        const ranges = gaps.join(", ");
        const lost = `${count} of the step's log line${count === 1 ? "" : "s"} (${ranges})`;
        const why = reads ? `${lost} were no longer in its log when it was read again — the cluster rotates a long log` : `the step's log could not be read again for ${lost}`;
        if (args.input.command !== undefined) {
          // Everything that did arrive after the gap is shown, in order — the end of a command's output is where its
          // error is, and a nonzero exit among it still counts for a retry or rescue (Codex r6).
          const all = [...held.keys()].sort((a, b) => a - b);
          for (const k of all) {
            const r = held.get(k)!;
            if (r.e !== "event") continue;
            const { e: _e, type, text, n: _n, ...extra } = r;
            args.emit(type, text, extra);
          }
          const done = all.map((k) => held.get(k)!).find((r) => r.e === "done");
          args.emit("error", `${why}; the command's record is incomplete, so the step is failed`);
          const base: ContainerStepOutcome = done && done.e === "done" ? (stripSeq(done) as ContainerStepOutcome) : { status: "failed", result: null, costUsd: null };
          // Charged: a command that floods its own log can cause this.
          finish({ ...base, status: "failed", reason: `the step's log lost lines ${ranges}` });
          return;
        }
        args.emit("info", `${why}; the step goes on past them`);
        // What did arrive is applied in order; the missing numbers are passed over.
        for (const k of keys) {
          const r = held.get(k);
          if (r && applySeq(r, k)) return;
        }
        // Then whatever follows on without a gap (Codex r5).
        for (let next = held.get(handled + 1); next; next = held.get(handled + 1)) if (applySeq(next, handled + 1)) return;
      };
      const handle = (raw: string, index: number): boolean => {
        // Settled: a line still buffered in a stream is not applied (a gap's lines arriving after the step failed
        // on them must not move the checkpoint past it, Codex r3).
        if (abandoned() || settled) return true;
        const marked = parseDriverMark(raw);
        const rec = marked ? null : parseDriverRecord(raw, displayDeclared);
        // The first event or done line decides what `handled` counts for this pod.
        if (cursor === undefined && rec) {
          cursor = rec.n !== undefined ? "seq" : "line";
          if (cursor === "seq") handled = 0;
        }
        if (cursor === "seq") {
          // A start-up mark is a timing, never numbered and never output.
          if (marked) {
            if (!resuming) phases[marked.name] ??= Math.max(0, marked.at - begin);
            return false;
          }
          // kubectl logs carries stderr too: lines that are not the protocol's JSON (a crash's reason is read from
          // the whole log, checkExited).
          return rec ? takeSeq(rec) : false;
        }
        // "line" (or not decided yet): each line once, by its place in the log — the stream, a recovery re-read and
        // the exit watcher's re-read can each reach the same line (FOL-708). A line at or before the checkpoint is
        // not applied again, except the terminal one: a driver that died after checkpointing the done line but
        // before settling must still settle on it here (Codex r1).
        const replay = index <= handled;
        if (!replay) handled = index;
        // A start-up mark from the shim or the driver: on the record's
        // phases, never the step's output (and not its first output).
        if (marked) {
          if (!resuming && !replay) phases[marked.name] ??= Math.max(0, marked.at - begin);
          return false;
        }
        const parsed = rec ? (stripSeq(rec) as NonNullable<ReturnType<typeof parseDriverLine>>) : null;
        if (!parsed) return false;
        if (replay && parsed.e === "event") return false;
        firstOutputAt ??= Date.now();
        if (!replay) args.checkpoint?.(name, index, cursor);
        if (parsed.e === "event") {
          // The pairing fields and a person-in-the-loop event (operator.ts)
          // ride along, as they do on the container path.
          const { e: _e, type, text, ...extra } = parsed;
          args.emit(type, text, extra);
          return false;
        }
        finish(parsed);
        return true;
      };

      // A re-attach starts at the beginning of the log; handle() keeps the lines
      // already applied from printing a step's output twice (FOL-708). `_skip`
      // stays for the callers' sake and is no longer read.
      const attach = (_skip: number) => {
        let buffer = "";
        let seen = 0;
        // stderr is kubectl's own talk, never the log: discarded, so a full pipe can never stall the stream (Codex r3).
        const c = spawn(/*turbopackIgnore: true*/ kubectl(), ["logs", "-f", name, "-n", ns], {
          stdio: ["ignore", "pipe", "ignore"],
        });
        child = c;
        streams.add(c);
        c.on("close", () => streams.delete(c));
        c.stdout.on("data", (chunk: Buffer) => {
          buffer += chunk.toString();
          for (;;) {
            const nl = buffer.indexOf("\n");
            if (nl < 0) break;
            const raw = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            seen += 1;
            // Every line goes to handle(), which applies each one once: a line before `skip` is a replay, and a
            // replayed done line must still settle a resumed step whose pod has already ended (Codex r2).
            if (handle(raw, seen)) return;
          }
        });
        c.on("close", () => void recover(seen));
        c.on("error", (err) => {
          args.emit("error", err.message);
          void recover(seen);
        });
      };

      // The stream ended without a terminal line. That has two very different
      // causes and they used to be treated as one: the container genuinely
      // stopped, or the connection dropped while the step was still thinking.
      // A `logs -f` held open across a quiet model call is exactly what an
      // idle-connection timeout kills, and failing the step for it fails work
      // that was fine. The pod's shim holds it open for the ack, so the log is
      // still readable — re-read it and let its contents decide.
      const recover = async (consumed: number) => {
        if (settled || abandoned()) return;
        let seen = consumed;
        const full = await kc(["logs", name, "-n", ns], undefined, oom ? 120_000 : undefined, { stdoutOnly: true });
        if (settled) return;
        if (full.status === 0) {
          const lines = full.out.split("\n");
          // The log ends with a newline, so the split's last element is an
          // empty string, not a line. Counting it put `seen` one past the
          // stream's own count, and the re-attach then skipped the first
          // NEW line — which, after a quiet model call, is usually the
          // `done` line. The step then hung until the shim gave up, was
          // marked failed, and its copy-out hit a terminated pod.
          if (lines.length && lines[lines.length - 1] === "") lines.pop();
          // From the start: handle() skips what was applied, and a done line already checkpointed still settles.
          for (let i = 0; i < lines.length; i += 1) {
            if (handle(lines[i], i + 1)) return;
          }
          seen = Math.max(seen, lines.length);
        }
        // A gap's search started by this re-read (or another) settles the step: wait for it (FOL-717, Codex).
        while (filling) await filling;
        if (settled || abandoned()) return;
        if (oom) return finish({ status: "failed", result: null, costUsd: null, reason: oom });
        const phase = await kc(["get", "pod", name, "-n", ns, "-o", "jsonpath={.status.phase}"]);
        if (settled) return;
        const alive = phase.status === 0 && (phase.out === "Running" || phase.out === "Pending");
        // The API server not answering is not the pod being gone: a k3s
        // restart or a blip fails both the log re-read and this lookup, and
        // failing the step for that fails work that is still running.
        const unknown = phase.status !== 0;
        if ((alive || unknown) && reattaches < MAX_REATTACH) {
          reattaches += 1;
          if (unknown) {
            args.emit("info", `cluster not answering — retrying the log stream in 5s (${reattaches}/${MAX_REATTACH})`);
            await new Promise((r) => setTimeout(r, 5000));
            if (settled) return;
          } else {
            args.emit("info", `log stream dropped, pod still running — reattaching (${reattaches}/${MAX_REATTACH})`);
          }
          attach(seen);
          return;
        }
        // Out of reattaches with the pod still held: the driver may have
        // exited with its outcome kept in done.json — read it now, while
        // the pod can still be asked, before failing (Codex, FOL-374).
        if (alive) {
          await checkExited(true);
          if (settled) return;
        }
        // Not running, and no done line: the cluster ended it. Say why, in
        // its words, so the retry policy can act on it (OOMKilled and
        // Evicted retry one size up; anything else retries as it was).
        while (filling) await filling;
        if (settled) return;
        const reason = (await endReason()) ?? "pod ended without a done line";
        // A re-read in flight meanwhile may have found a numbered done line past a gap (Codex r2).
        while (filling) await filling;
        if (settled) return;
        finish({ status: "failed", result: null, costUsd: null, reason, ...ours(observed) });
      };

      attach(resuming ? resuming.consumed : 0);

      // The driver can exit without a done line — a crash after its last tool
      // call, with the reason on stderr. The shim then holds the pod for the
      // ack for forty minutes while the stream sits quiet, and when it gives
      // up the pod is gone and so are the step's files (blog-desk radar,
      // 30 Sep). So watch for the driver's exit code: once it is there, give
      // the done line a moment, re-read the whole log in case the stream
      // missed it, and otherwise fail now — with the pod still held, so the
      // copy-out below keeps what the step wrote.
      exitWatch = setInterval(() => void checkExited(), exitWatchMs());
      let exitSeenAt: number | null = null;
      // One check at a time: a slow read must not stack another every tick.
      let checking: Promise<void> | null = null;
      // Failed reads of done.json (the cluster, not the file) before giving up.
      let keptMisses = 0;
      // A tick skips while one runs; a forced check (recovery) waits for it,
      // then runs its own pass with no grace (Codex).
      const checkExited = async (now = false): Promise<void> => {
        if (checking && !now) return;
        while (checking) await checking;
        // A forced check waits out a gap's search, then looks for itself if the step is still open (Codex r3).
        if (now) while (filling) await filling;
        if (settled || abandoned()) return;
        checking = checkExitedOnce(now).finally(() => (checking = null));
        return checking;
      };
      // Said once: the exit watcher can see the same re-read many times.
      let missedSaid = false;
      const checkExitedOnce = async (now: boolean) => {
        if (settled || abandoned()) return;
        // A gap's search is under way: it settles the step when it ends (FOL-717).
        if (filling) return;
        // Every probe has a deadline, so a hung kubectl cannot hold the one
        // check slot (Codex).
        const code = await kc(["exec", "-n", ns, name, "--", "cat", "/opt/runner/job/exit"], undefined, 30_000);
        if (settled) return;
        if (code.status !== 0) {
          // A dead runner cannot answer exec, even if logs -f is still open.
          if (/terminated|not running|completed pod|container not found/i.test(code.out)) {
            await endReason();
            // Replay even with an open stream. A missed done line carries
            // accounting that the OOM override below must preserve.
            if (oom) await recover(0);
          }
          return;
        }
        if (!/^\d+/.test(code.out.trim())) return;
        exitSeenAt ??= Date.now();
        if (!now && Date.now() - exitSeenAt < exitGraceMs()) return;
        const full = await kc(["logs", name, "-n", ns], undefined, 120_000, { stdoutOnly: true });
        if (settled) return;
        // The re-read failing (an API server blip) is not the driver saying
        // nothing: try again next tick. The stream's own recovery, the
        // backstop and the shim's hold still bound how long that can go on.
        if (full.status !== 0) return;
        if (doneInLog(full.out)) {
          if (!missedSaid) args.emit("info", "the done line arrived only in a full re-read of the log — the stream had missed it");
          missedSaid = true;
          // Every line the stream missed, in order, up to the done line: a command step's exit line among them,
          // which is what says the command passed (FOL-708). Lines already applied are skipped by their place.
          const lines = full.out.split("\n");
          if (lines.length && lines[lines.length - 1] === "") lines.pop();
          for (let i = 0; i < lines.length; i += 1) if (handle(lines[i]!, i + 1) || settled) return;
          // A gap's search settles it (FOL-717).
          if (filling) return;
          // Reached only on a numbered pod whose done line carries no valid number: it cannot be placed, and the
          // same read would come back every tick (Codex r2).
          const reason = "the step's done line carries no valid line number, so it cannot be placed in its log";
          args.emit("error", reason);
          finish({ status: "failed", result: null, costUsd: null, reason });
          return;
        }
        // The driver keeps its outcome in the job folder too (FOL-374): a done
        // line cut in the log (26 Nov: a finished job marked failed) is read
        // from there. Only when the log shows the driver began that line — a
        // file alone, with no done line started, is not taken as an outcome.
        let keptWhy: string | undefined;
        if (doneLineStarted(full.out)) {
          // The lines the stream missed, before the kept outcome is taken: a command step's exit line among them
          // says whether the command passed (FOL-708, Codex final review). The cut done line itself parses as nothing.
          const lines = full.out.split("\n");
          if (lines.length && lines[lines.length - 1] === "") lines.pop();
          for (let i = 0; i < lines.length; i += 1) if (handle(lines[i]!, i + 1) || settled) return;
          let kept = await readKeptOutcome(ns, name);
          if (settled) return;
          // A forced check (recovery's last word) has no next tick: it spends
          // the rest of the retries here, a moment apart (Codex).
          while (now && kept.kind === "retry" && ++keptMisses < KEPT_TRIES) {
            args.emit("info", `${kept.why} — trying again (${keptMisses}/${KEPT_TRIES})`);
            await new Promise((r) => setTimeout(r, 2000));
            if (settled) return;
            kept = await readKeptOutcome(ns, name);
            if (settled) return;
          }
          if (kept.kind === "done" && !(cursor === "seq" && kept.done.n === undefined)) {
            args.emit("info", "the done line was cut in the log — the outcome was read from the sandbox's done.json");
            // A numbered pod: the kept line is the same numbered record, under the same gap rule (FOL-717).
            // Undecided yet (a resumed pod whose log, rotated, holds only the cut line): the kept line decides it.
            if (cursor !== "line" && kept.done.n !== undefined) {
              if (cursor === undefined) (cursor = "seq"), (handled = 0);
              takeSeq(kept.done);
              return;
            }
            finish(stripSeq(kept.done) as ContainerStepOutcome);
            return;
          }
          // The cluster failing to answer is not the file being missing: the
          // pod is held, so read again next tick, a few times (Codex).
          if (kept.kind === "retry" && ++keptMisses < KEPT_TRIES && !now) {
            args.emit("info", `${kept.why} — trying again (${keptMisses}/${KEPT_TRIES})`);
            return;
          }
          // A numbered pod's kept line with no valid number cannot be placed: not taken as the outcome (Codex r2).
          keptWhy = kept.kind === "done" ? "done.json holds a done line with no valid line number" : kept.why;
        }
        // The re-read found a gap and its search is under way: that search settles the step (FOL-717, Codex).
        if (filling) return;
        const reason = exitedWithoutResult(code.out, full.out, keptWhy);
        args.emit("error", reason);
        finish({ status: "failed", result: null, costUsd: null, reason });
      };
    });
    // The step settled with no event since this drive's claim may have gone
    // stale, and the fences answer only at a save: ask now, before anything
    // unfenced (a snapshot patch, the copy-out and its apply, the ack, which
    // ends the pod under a driver that took it over).
    if (!abandoned()) args.stillDriving?.();
    // Someone else's run now: the pod stays for a driver that took it over
    // (the finally deletes it otherwise); the record says where we got to.
    const letGoOutcome = (): ContainerStepOutcome => ({ status: "failed", result: null, costUsd: null, reason: "driver detached — resumed by the next driver" });
    if (abandoned()) return letGoOutcome();
    // A done line can precede termination of the runner holding the files.
    // Apply the override after replay, keeping the driver's accounting.
    const checkRunnerOom = async () => {
      if (!oom) await endReason();
      if (!oom) return;
      reportRunnerOom();
      Object.assign(outcome, { status: "failed", reason: oom, result: null, conclusion: null });
      delete outcome.data;
    };
    await checkRunnerOom();
    // No done line (the backstop, a driver that exited without one): the
    // still-held pod's own counters, so a step cut off mid-download is not
    // read as moving nothing (Codex, 3 Dec 2026).
    if (!oom && !outcome.res) {
      const dev = await kc(["exec", "-n", ns, name, "--", "cat", "/proc/net/dev"], undefined, 30_000).catch(() => null);
      if (dev && dev.status === 0) {
        const io = parseNetDev(dev.out);
        outcome.res = { busyCpuSecs: null, peakMemBytes: null, rxBytes: io.rx, txBytes: io.tx };
      }
    }

    // Noted before anything of it comes here: if it takes this worker down, the
    // claim shows it, and the run is not tried for ever (collect-mark.ts).
    const collectKey = stepKey(args.input);
    await markCollecting(args.runId, collectKey, true);
    // A snapshot step's patch, made in the still-held pod by our own script
    // after the agent is done, against a fresh copy of what it was handed
    // (snapshot-patch.ts). Before the copy-out, so it rides back in outputs/.
    // A turn of the project's shared coding agent (FOL-550) also keeps the whole tree it left: the next
    // revision of the shared code, once the turn is finished (shared-agent.ts).
    const sharedTurn = Boolean(args.snapshot && args.tenant && args.runId && readRun(args.tenant, path.basename(args.workspaceRoot), args.runId)?.context?.shared === true);
    const patch = !oom && args.snapshot && args.tenant && !args.stopRequested?.()
      ? await makeSnapshotPatch(kc, ns, name, staging, args.tenant, path.basename(args.workspaceRoot), args.snapshot.id, args.input.agentRel, sharedTurn)
      : null;
    // The patch's stop check saves the run, and may be what was refused.
    if (abandoned()) return letGoOutcome();
    if (sharedTurn) {
      await keepSharedTree(args.tenant!, path.basename(args.workspaceRoot), args.runId!, patch?.ok ? patch.tree : undefined, patch && !patch.ok ? patch.reason : patch ? undefined : "the step was stopped before it ended");
    }
    if (abandoned()) return letGoOutcome();
    // Copy out of the still-held pod, then release it.
    const wsOut = path.join(staging, "out");
    fs.mkdirSync(wsOut);
    // A pinned or a snapshot step is compared as a whole tree, so all of it comes.
    const handed = args.pinned || args.snapshot ? [] : handedLargeFiles(baseline, args.handedBack?.());
    const back = await copyBackChanged(ns, name, wsOut, handed, copyBackCap(copyBackDisk));
    if (back.status !== 0) await checkRunnerOom();
    // Before the checks below, so none of them is old when the files land.
    else await warmTree(wsOut);
    if (oom && back.status !== 0) args.emit("error", "the sandbox ran out of memory before its file changes could be copied back");
    if (args.snapshot && back.status === 0) {
      const result = patch ?? { ok: false as const, reason: "the step was stopped before its patch was made" };
      const line = placeSnapshotPatch(wsOut, args.input.agentRel, result);
      args.emit(line.ok ? "info" : "error", line.text);
    }
    // FOL-496: a snapshot step's outputs (its patch) are archived for its own
    // run, under their own name, here — before the pod is let go, so a driver
    // that stops after this has nothing to lose — and never copied into the
    // project's shared agents/<agent>/outputs/: two cloud jobs of one agent
    // wrote one folder there, and each run archived the other's patch. The
    // step gives the project nothing else back.
    const ownKey = snapshotKey(args);
    // Asked once more right before the step's files land anywhere (the
    // copy-out took time, and its lines saved): the closest check to the
    // unfenced write.
    if (!abandoned()) args.stillDriving?.();
    if (abandoned()) return letGoOutcome();
    let outputsLost: string | null = null;
    let outputsRefused: RefusedOutput[] = [];
    if (ownKey && back.status === 0) {
      try {
        const kept = await keepSnapshotOutputs(wsOut, args.input.agentRel, args.workspaceRoot, args.tenant!, args.runId!, ownKey, legacyHandedIn(resuming, baseline, args.input.agentRel));
        outputsRefused = kept.refused;
        // Each is noted on the run when it ends (noteRefused); the patch
        // itself not kept is the step's work lost.
        const vital = outputsRefused.find((r) => (SNAPSHOT_REQUIRED as readonly string[]).includes(r.path));
        if (vital) outputsLost = `the step's patch could not be kept: ${refusalText(vital)}`;
        else if (kept.missing.length) outputsLost = `the step's patch could not be kept: ${kept.missing.join(", ")} did not reach the run's outputs`;
      } catch (err) {
        outputsLost = `the step's outputs (its patch) could not be kept: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else if (ownKey && !oom) {
      outputsLost = args.stopRequested?.() ? null : "the step's outputs (its patch) could not be copied out of the sandbox";
    }
    let applied: string[] = [];
    const refused: RefusedPath[] = [];
    const kept: RefusedPath[] = [];
    // FOL-668: a pinned step writes nothing back; a change (or a failed copy-out) only stops its answer being kept.
    let pinnedChanged: boolean | undefined;
    if (args.pinned) {
      // A link copy-out removed (it pointed out of the tree) is a change the comparison can no longer see (Codex r3).
      pinnedChanged = back.status !== 0 || !!back.droppedLinks || typeof baseline !== "string" || pinnedTreeChanged(baseline, wsOut);
      if (pinnedChanged) args.emit("info", "reuse: the step changed its files or they could not be read back — nothing was applied, and its answer is not kept");
    } else if (ownKey && back.status === 0) {
      // What the pod was handed is forgotten after the ack, below: a driver
      // that dies before it re-attaches with it, and keeps the outputs again
      // whole (not only the patch, as for a pod it knows nothing about).
    } else if (back.status === 0) {
      applied = applyContainerChanges(args.workspaceRoot, wsOut, baseline, (m) => args.emit("error", m), args.divert, {
        onScratch: (m) => args.emit("info", m),
        handedBack: args.handedBack?.(),
        onRefused: (r) => refused.push(r),
        // A person approved the step before it ran (FOL-96): its config and
        // code changes are kept, and listed.
        allowConfig: args.configWrites === true,
        onKept: (r) => kept.push(r),
        // FOL-126: the step's files land as one revision (all or none).
        revision: args.tenant ? { tenant: args.tenant, runId: args.runId, step: name, base: pinned?.base ?? null } : undefined,
        // A snapshot step gives back its outputs/ and nothing else: the
        // folder it was sent never reaches the workspace, wherever the step
        // copied it (Codex).
        ...(args.snapshot ? { keepOnly: `${args.input.agentRel}/outputs/` } : {}),
        // Staged inputs stay in the pod, whatever the step did there (FOL-163).
        ...(args.inputs?.files.length ? { drop: `${args.input.agentRel}/${INPUTS_DIR}/` } : {}),
      });
      if (refused.length) args.emit("info", refusedLine(refused));
      if (kept.length) args.emit("info", keptLine(kept));
      if (args.runId) await dropHandedIn(args.workspaceRoot, args.runId, name, args.tenant);
    } else {
      // A pod a person's stop destroyed has nothing to copy: say what happened,
      // not a copy-out fault (live check 21 Oct — the stop read as a failure).
      if (!oom && args.stopRequested?.()) args.emit("error", "stopped by a person mid-step — its sandbox was destroyed, so the step's file changes were not kept");
      else if (!oom) args.emit("error", `copy-out failed — the step's file changes were lost:\n${back.out.slice(0, 500)}`);
    }
    // Its files are in the project. A collection that failed said so above and
    // is not tried again.
    await markCollecting(args.runId, collectKey, false);
    // What the step built of its runtime, kept for the next sandbox — out of
    // the still-held pod, like the files above.
    if (!oom && runtimeState && args.tenant && !args.stopRequested?.() && !abandoned()) {
      for (const line of await saveRuntime({ tenant: args.tenant, spec: args.input.runtime, state: runtimeState, place: { ns, pod: name } })) args.emit("info", line);
    }
    // Superseded since the apply (a line it emitted was refused): no ack, which would end the pod under its new driver.
    if (abandoned()) return letGoOutcome();
    const acked = !oom && (await kc(["exec", "-n", ns, name, "--", "touch", "/opt/runner/job/ack"])).status === 0;
    // Not let go: a driver may still re-attach, and needs the record.
    if (ownKey && back.status === 0 && acked) await dropHandedIn(args.workspaceRoot, args.runId!, name, args.tenant);

    // After the ack: the pod is held live for the copy-out, so the copy-out
    // is rented time like everything else.
    // A resumed step's clock is this driver's share of it; the first
    // driver's sandbox and first-output numbers are on the record already.
    // FOL-46: the rent clock (t0) is unchanged — still set at pod apply. But
    // the step pod may have sat idle before `go` waiting on a cold search pod
    // we started (serviceWaitMs); that is our latency, not the customer's, so
    // it is credited out of billed totalMs. Warm search (pool already up) →
    // serviceWaitMs ~0 → totalMs identical to before. Never negative.
    const timing: StepTiming = {
      sandboxMs,
      firstOutputMs: firstOutputAt === null ? null : firstOutputAt - t0 - sandboxMs,
      totalMs: billedTotalMs(Date.now() - t0, serviceWaitMs),
      ...(!resuming && Object.keys(phases).length ? { phases, origin: begin } : {}),
    };
    args.emit("info", timingLine(timing));
    // A snapshot step whose patch was lost did not do its job, whatever the agent said.
    if (outputsLost) args.emit("error", outputsLost);
    const settledOutcome: ContainerStepOutcome = outputsLost && outcome.status === "completed" ? { ...outcome, status: "failed", reason: outputsLost, ...ours(observed) } : outcome;
    if (settledOutcome.ours && (oom || abandoned() || args.stopRequested?.())) delete settledOutcome.ours;
    return { ...settledOutcome, timing, applied, ...(pinnedChanged !== undefined ? { pinnedChanged } : {}), ...(refused.length ? { refused } : {}), ...(outputsRefused.length ? { outputsRefused } : {}), ...(ran ? { image: ran } : {}) };
  } finally {
    reportRunnerOom(); // also on an early return after Kubernetes confirmed the OOM
    placement?.stop();
    ended = true;
    unwatch?.();
    // The step's browse pod goes first, billed while it still exists — it is
    // owned by the run pod, so the cluster would collect it, unbilled, once
    // that goes. A resumed step's lease is read off its env. A detached step
    // keeps it: its next driver browses through the same lease.
    const browseToken = browseLease?.token ?? (browseServiceOn() ? leaseTokenOf(args.env.FOLDRUN_EGRESS) : null);
    if (browseToken && args.tenant && !lettingGo()) await deleteBrowsePod(browseToken, args.tenant).catch(() => undefined);
    if (created && !lettingGo()) {
      const deleted = await kc(["delete", podRef, "-n", ns, "--wait=false", "--ignore-not-found"], undefined, 10_000);
      // Its room is free now, not when the reservation runs out. Not deleted: the row stays, and expires.
      if (deleted.status === 0 && args.tenant) await (await import("./code-jobs.ts")).dropFlowReservation(name).catch(() => undefined);
    }
    // A detached step is finished by the next driver, which pins its base again.
    if (!lettingGo()) await pinned?.release();
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
