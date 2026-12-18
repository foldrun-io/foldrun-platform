// code_run's pods on the cluster (FOL-303; owner, 1 Dec 2026: D2, D3, D11).
//
// One pod per call, made by the worker (code-jobs.ts) and deleted when the
// call ends. Its program is code-service.mjs, mounted from a ConfigMap named
// by its content. Isolation that is required, not optional (D11):
//
//   - gVisor (FOLDRUN_RUNNER_RUNTIME): with none set, no pod is made;
//   - not root; every capability dropped; no privilege escalation; seccomp;
//   - a read-only root, with one bounded writable scratch (/work, the class's
//     disk) and a small /tmp; a process count limit (ulimit -u in the shell);
//   - no service-account token, no service links, no host mount, no secret;
//   - a NetworkPolicy applied with the pod, in one apply, before its first
//     packet: in, only the worker on the service's port; out, NOTHING — no
//     DNS, no cluster service, no metadata address (D3);
//   - activeDeadlineSeconds (the cluster kills it, outside the guest) and the
//     worker's delete, so a pod and what it started have a bounded life.
//
// Its size is the run class's figures (D1: small | large | heavy), requests
// equal to limits, stamped on the pod. It carries the account label and the
// code-job label, so the room gate counts it against the account's pool as
// it counts a run pod (pod-room.ts roomTaken).

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { ACCOUNT_LABEL, kc as kcRaw, namespace, platformNamespace } from "./account-pod.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { RUN_LABEL } from "../../foldrun-core/src/run-container.ts";
import { SIZE, cpuQuantity, memQuantity, type PodSize } from "./pod-sizes.ts";

export const CODE_APP = "foldrun-code";
export const CODE_PORT = 3200;
/** On a code job's pod: the job it serves (the sweep's name for it). */
export const CODE_JOB_LABEL = "foldrun.io/code-job";
const AGENT_UID = 10001;
const PROGRAM_DIR = "/opt/foldrun-code";
/** Processes one call may hold at once (fork bombs end here). */
export const CODE_PROCESS_MAX = 256;

/** SHA-256 of a pod's call token, hex: what the pod knows its caller by. */
export const codeTokenHash = (token: string) => crypto.createHash("sha256").update(token, "utf8").digest("hex");
/** The pod serving one job: named from its token's hash, never the token. */
export const codePodName = (token: string) => `${CODE_APP}-${codeTokenHash(token).slice(0, 16)}`;

/** The image a code pod runs: the slim runner (no browsers), else the full one. */
export const codeImage = (): string => process.env.FOLDRUN_RUNNER_SLIM_IMAGE || process.env.FOLDRUN_RUNNER_IMAGE || "";

/** The RuntimeClass names a code pod may run under: gVisor's. gvisor-staging
 *  is staging's (infra prod/karpenter/runtimeclass-gvisor-staging.yaml, 9 Dec
 *  2026): the same runsc handler, routed to staging's own capped runner pool.
 *  The worker still checks the class's handler is runsc before serving. */
export const GVISOR_CLASSES = new Set(["gvisor", "gvisor-staging", "runsc"]);

/** What a pod can be made on: the k8s tier, an image, and gVisor. Null when it can; why not otherwise. */
export function codePodsUnavailable(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FOLDRUN_RUN_ISOLATION !== "k8s") return "no_cluster";
  if (!(env.FOLDRUN_RUNNER_SLIM_IMAGE || env.FOLDRUN_RUNNER_IMAGE)) return "no_image";
  // Required, never optional (D11): untrusted code never runs on the node's own kernel. Not any runtime class: only
  // the gVisor ones (runsc), named here — a class backed by runc under another name is refused.
  if (!GVISOR_CLASSES.has(env.FOLDRUN_RUNNER_RUNTIME ?? "")) return "no_gvisor";
  return null;
}

/** The RuntimeClass named is gVisor's in fact: its handler is runsc. Checked
 *  by the worker before it serves any code job (boot.ts); a class it cannot
 *  read, or one with another handler, means no code job runs here. */
export async function verifyGvisor(name = process.env.FOLDRUN_RUNNER_RUNTIME ?? ""): Promise<string | null> {
  if (!GVISOR_CLASSES.has(name)) return "no_gvisor";
  const got = await kcRaw(["--request-timeout=15s", "get", "runtimeclass", name, "-o", "jsonpath={.handler}"]);
  if (got.status !== 0) return "runtimeclass_unreadable";
  return got.out.trim() === "runsc" ? null : "runtimeclass_not_gvisor";
}

export const serviceProgram = (): string => fs.readFileSync(new URL("./code-service.mjs", import.meta.url), "utf8");

/** The ConfigMap the pods mount, named by its content. */
export function codeProgramConfigMap(): { metadata: { name: string; namespace: string; labels: Record<string, string> } } & Record<string, unknown> {
  const data = { "service.mjs": serviceProgram() };
  const hash = crypto.createHash("sha256").update(data["service.mjs"]).digest("hex").slice(0, 10);
  return {
    apiVersion: "v1",
    kind: "ConfigMap",
    metadata: { name: `${CODE_APP}-program-${hash}`, namespace: namespace(), labels: { app: `${CODE_APP}-program` } },
    data,
  };
}

/** In: only the worker, on the service's port. Out: nothing at all (D3). */
export function codePolicyManifest(): object {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name: CODE_APP, namespace: namespace(), labels: { app: CODE_APP } },
    spec: {
      podSelector: { matchLabels: { app: CODE_APP } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [
        {
          from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": platformNamespace() } }, podSelector: { matchLabels: { app: "foldrun-worker" } } }],
          ports: [{ protocol: "TCP", port: CODE_PORT }],
        },
      ],
      // Listed as a type with no rules: every packet out is refused, DNS too.
      egress: [],
    },
  };
}

export interface CodePodSpec {
  token: string;
  /** The account's label value (accountSegment). */
  seg: string;
  job: string;
  size: PodSize;
  configMap: string;
  /** Whole seconds the cluster lets the pod live, outside the guest. */
  deadlineSec: number;
  /** The longest one command may run. */
  timeoutMaxS: number;
  /** A container's pod (code_execution): background processes live between calls. */
  keepProcs?: boolean;
}

export function codePodManifest(o: CodePodSpec, now = new Date()): object {
  const name = codePodName(o.token);
  // The pod's whole disk is the size's figure — what the room counts — of which /tmp takes 256 MiB.
  const res = { cpu: cpuQuantity(o.size.vcpu), memory: memQuantity(o.size.memGiB), "ephemeral-storage": memQuantity(o.size.diskGiB) };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name,
      namespace: namespace(),
      // RUN_LABEL with the job's id: the room gate counts a pod to its account only with one (pod-room.ts roomTaken).
      labels: { app: CODE_APP, [ACCOUNT_LABEL]: o.seg, [CODE_JOB_LABEL]: o.job, [RUN_LABEL]: o.job },
      annotations: { "foldrun.io/created": now.toISOString(), [SIZE]: JSON.stringify(o.size) },
    },
    spec: {
      restartPolicy: "Never",
      activeDeadlineSeconds: Math.max(1, Math.floor(o.deadlineSec)),
      terminationGracePeriodSeconds: 1,
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      // No resolver to ask: the pod has no network out, and a search list would only leak names.
      dnsPolicy: "None",
      dnsConfig: { nameservers: ["127.0.0.1"] },
      runtimeClassName: GVISOR_CLASSES.has(process.env.FOLDRUN_RUNNER_RUNTIME ?? "") ? process.env.FOLDRUN_RUNNER_RUNTIME : "gvisor",
      securityContext: {
        seccompProfile: { type: "RuntimeDefault" },
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        fsGroup: AGENT_UID,
      },
      containers: [
        {
          name: "code",
          image: codeImage(),
          imagePullPolicy: "IfNotPresent",
          // The process limit is the shell's, set before the service starts,
          // so every command and all it forks inherit it.
          // Fails closed: a shell that cannot set the limit starts nothing, and the pod never becomes ready.
          // A container's pod: bash stays PID 1 (no exec; `exit $?` keeps bash from exec-ing its last command), so the
          // background processes calls leave behind are reaped when they end (bash waits on any child), never
          // left as zombies filling the process limit.
          command: ["/bin/bash", "-c", `ulimit -u ${CODE_PROCESS_MAX} || exit 1; [ "$(ulimit -u)" = "${CODE_PROCESS_MAX}" ] || exit 1; ${o.keepProcs ? `node ${PROGRAM_DIR}/service.mjs; exit $?` : `exec node ${PROGRAM_DIR}/service.mjs`}`],
          env: [
            { name: "HOME", value: "/work/home" },
            { name: "FOLDRUN_CODE_TOKEN_ID", value: codeTokenHash(o.token) },
            { name: "FOLDRUN_CODE_PORT", value: String(CODE_PORT) },
            { name: "FOLDRUN_CODE_WORK", value: "/work" },
            { name: "FOLDRUN_CODE_TIMEOUT_MAX_S", value: String(o.timeoutMaxS) },
            // A container's pod: background processes live between calls.
            ...(o.keepProcs ? [{ name: "FOLDRUN_CODE_KEEP_PROCS", value: "1" }] : []),
          ],
          ports: [{ containerPort: CODE_PORT }],
          volumeMounts: [
            { name: "work", mountPath: "/work" },
            { name: "tmp", mountPath: "/tmp" },
            { name: "program", mountPath: PROGRAM_DIR, readOnly: true },
          ],
          resources: { requests: res, limits: res },
          readinessProbe: { httpGet: { path: "/healthz", port: CODE_PORT }, initialDelaySeconds: 1, periodSeconds: 1 },
          securityContext: { allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ["ALL"] }, readOnlyRootFilesystem: true, runAsNonRoot: true },
        },
      ],
      volumes: [
        { name: "work", emptyDir: { sizeLimit: memQuantity(Math.max(0.25, o.size.diskGiB - 0.25)) } },
        { name: "tmp", emptyDir: { sizeLimit: "256Mi" } },
        { name: "program", configMap: { name: o.configMap, defaultMode: 0o444 } },
      ],
    },
  };
}

/** Make a job's pod with its policy and wait for it to answer, bounded by
 *  what is left of `untilMs`. Its name and address, or why not. */
export async function ensureCodePod(o: { token: string; seg: string; job: string; size: PodSize; untilMs: number; deadlineSec: number; timeoutMaxS: number; keepProcs?: boolean; signal?: AbortSignal }): Promise<{ pod: string; ip: string } | { error: string; reason: string }> {
  const left = () => Math.max(1, Math.floor((o.untilMs - Date.now()) / 1000));
  const kc = (args: string[], input?: string) => kcRaw([`--request-timeout=${left()}s`, ...args], input);
  const why = codePodsUnavailable();
  if (why) return { error: "code pods are not available here", reason: why };
  const cm = codeProgramConfigMap();
  const have = await kc(["get", "configmap", cm.metadata.name, "-n", namespace(), "-o", "name"]);
  if (have.status !== 0) {
    const put = await kc(["apply", "--server-side", "--force-conflicts", "--field-manager=foldrun-code", "-f", "-"], JSON.stringify(cm));
    if (put.status !== 0) return { reason: "program_write_failed", error: "could not write the code program" };
  }
  if (o.signal?.aborted || Date.now() >= o.untilMs - 1000) return { error: "cancelled or past its start deadline before its pod was made", reason: "deadline_before_pod" };
  const name = codePodName(o.token);
  const pod = codePodManifest({ token: o.token, seg: o.seg, job: o.job, size: o.size, configMap: cm.metadata.name, deadlineSec: o.deadlineSec, timeoutMaxS: o.timeoutMaxS, ...(o.keepProcs ? { keepProcs: true } : {}) });
  // The policy first, on its own, and only once it is written the pod: walled from its first packet. (One apply of
  // both can write the pod and fail the policy — Codex review.)
  const walled = await kc(["apply", "-f", "-"], JSON.stringify(codePolicyManifest()));
  if (walled.status !== 0) return { reason: "policy_write_failed", error: "could not write the code pods' network policy" };
  const applied = await kc(["create", "-f", "-"], JSON.stringify(pod));
  if (applied.status !== 0) {
    // It may exist all the same (a timeout after the write): deleted; the pod sweep catches one this misses.
    await deleteCodePod(name).catch((err) => opsError("code_pod.delete_failed", err, { pod: name }));
    return { reason: "create_failed", error: `could not create ${name}` };
  }
  if (o.signal?.aborted || Date.now() >= o.untilMs) {
    await deleteCodePod(name).catch((err) => opsError("code_pod.delete_failed", err, { pod: name }));
    return { error: `${name} was made past its start deadline`, reason: "made_past_deadline" };
  }
  const ready = await kc(["wait", "--for=condition=Ready", `pod/${name}`, "-n", namespace(), `--timeout=${left()}s`, "-o", "jsonpath={.status.podIP}"]);
  const ip = ready.out.trim();
  if (ready.status !== 0 || !net.isIP(ip)) {
    await deleteCodePod(name).catch((err) => opsError("code_pod.delete_failed", err, { pod: name }));
    return { error: `${name} never became ready`, reason: "never_ready" };
  }
  return { pod: name, ip };
}

/** Throws when kubectl could not delete it: the caller (and the sweep, which retries) knows the pod may still run. */
export async function deleteCodePod(name: string, kc = kcRaw): Promise<void> {
  const r = await bounded(kc(["--request-timeout=10s", "delete", "pod", name, "-n", namespace(), "--ignore-not-found", "--wait=false", "--grace-period=0"], undefined, { timeoutMs: 12_000 }), 14_000);
  if (r.status !== 0) throw new Error(`code pod ${name} not deleted: ${r.err.slice(0, 200)}`);
}

/** Code pods whose job is no longer live (a worker that died): deleted.
 *  Pending ones too, after a grace — a deadline only bounds a started pod. */
/** `asOf`: when the caller read what `keep` knows: a pod is old enough to go only if it was older than the grace
 *  THEN (a pod made after that read is never judged by it, however long the deletions take). */
export async function sweepCodePods(keep: (job: string, pod: string) => boolean, graceMs = 60_000, asOf = Date.now()): Promise<number> {
  if (process.env.FOLDRUN_RUN_ISOLATION !== "k8s") return 0;
  const pods = await kcRaw(["--request-timeout=20s", "get", "pods", "-n", namespace(), "-l", CODE_JOB_LABEL, "-o", `jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.metadata.labels.foldrun\\.io/code-job}{"\\t"}{.metadata.creationTimestamp}{"\\n"}{end}`]);
  if (pods.status !== 0) return 0;
  let n = 0;
  for (const line of pods.out.split("\n")) {
    const [name, job, createdAt] = line.trim().split("\t");
    if (!name || !job || keep(job, name)) continue;
    if (!(asOf - Date.parse(createdAt ?? "") > graceMs)) continue;
    // A failed delete is not counted; the next sweep tries again.
    if (await deleteCodePod(name).then(() => true, () => false)) n++;
  }
  return n;
}

/** A kubectl answer within `ms`, whatever its child processes hold open (a stuck credential helper keeping a pipe):
 *  past it, a failure. The process itself is killed at its own timeoutMs. */
function bounded<T extends { status: number | null; out: string; err: string }>(p: Promise<T>, ms: number): Promise<T | { status: null; out: string; err: string }> {
  let t: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<{ status: null; out: string; err: string }>((ok) => { t = setTimeout(() => ok({ status: null, out: "", err: "timed out" }), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

/** Every code pod as the cluster sees it now (the kubectl process itself bounded at 25 s: a stuck helper never holds
 *  the container sweep): its phase, and when its program stopped (an OOM kill, a crash, its
 *  deadline) if it has. Null when the cluster could not be asked (or pods are not on k8s): nothing is judged then. */
export async function codePodStates(): Promise<Map<string, { phase: string; stoppedAt: number | null }> | null> {
  if (process.env.FOLDRUN_RUN_ISOLATION !== "k8s") return null;
  const r = await bounded(kcRaw(["--request-timeout=20s", "get", "pods", "-n", namespace(), "-l", CODE_JOB_LABEL, "-o", `jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.status.phase}{"\\t"}{.status.containerStatuses[0].state.terminated.finishedAt}{"\\n"}{end}`], undefined, { timeoutMs: 25_000 }), 27_000);
  if (r.status !== 0) return null;
  const out = new Map<string, { phase: string; stoppedAt: number | null }>();
  for (const line of r.out.split("\n")) {
    const [name, phase, finished] = line.trim().split("\t");
    if (!name) continue;
    const at = finished ? Date.parse(finished) : NaN;
    out.set(name, { phase: phase ?? "", stoppedAt: Number.isFinite(at) ? at : null });
  }
  return out;
}

/** When one code pod's program stopped (an OOM kill, a crash), if the cluster says it has; 0 when the cluster has no
 *  such pod (gone, when unknown: the epoch, so no idle is charged past the last call's end); null when it runs or
 *  cannot be told (bounded at 10 s). */
export async function codePodStop(name: string): Promise<number | null> {
  if (process.env.FOLDRUN_RUN_ISOLATION !== "k8s") return null;
  const r = await bounded(kcRaw(["--request-timeout=8s", "get", "pod", name, "-n", namespace(), "-o", "jsonpath={.status.containerStatuses[0].state.terminated.finishedAt}"], undefined, { timeoutMs: 10_000 }), 12_000);
  // Only the cluster's own answer that the pod is not there (not a missing helper, not a refused login).
  if (r.status !== 0) return /\(NotFound\)/.test(r.err) ? 0 : null;
  const at = Date.parse(r.out.trim());
  return Number.isFinite(at) ? at : null;
}

/** Every code pod of an account being deleted. */
export async function deleteAccountCodePods(seg: string): Promise<void> {
  const r = await kcRaw(["--request-timeout=20s", "delete", "pods", "-n", namespace(), "-l", `app=${CODE_APP},${ACCOUNT_LABEL}=${seg}`, "--ignore-not-found", "--wait=false", "--grace-period=0"]);
  if (r.status !== 0) throw new Error(`the organization's code pods were not deleted: ${r.err.slice(0, 200)}`);
}
