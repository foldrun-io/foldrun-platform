// Why a run pod is not placed on a machine yet, said the moment the cluster
// says it (9 Dec 2026). The customer burst test on prod that day: run pods sat
// Pending up to 191 s while the runners pool was at its size cap, and the step
// said nothing for the first 180 s, because run-k8s.ts only asked why once
// its readiness wait (START_WINDOW_SEC) had run out.
//
// Two watches, no polling: `kubectl get --watch` lists the object first (its
// initial state) and then watches from that list's resourceVersion.
//
//  - The pod, from the moment it is created: PodScheduled=False/Unschedulable
//    is "placement" (no machine has room for it yet); PodScheduled=True, or a
//    phase past Pending, is placed — the word is cleared and both watches end.
//  - The pod's events, started only once it is unschedulable (a pod placed at
//    once never opens it): Karpenter writes its decision on the pod
//    (kubernetes-sigs/karpenter pkg/controllers/provisioning/scheduling/
//    events.go, as run-k8s.ts unschedulable reads it). Normal `Nominated`
//    "Pod should schedule on: nodeclaim/…" is "machine" (a machine is being
//    started for it); Warning `FailedScheduling` "Failed to schedule pod, …
//    exceed limits for nodepool" / "node limits have been exhausted" is
//    "capacity" (the shared machines are at their size limit). Any other
//    "Failed to schedule pod" goes back to plain "placement": the scheduler's
//    Unschedulable alone cannot tell these apart, so nothing is guessed. The
//    newest of Karpenter's events decides; one of an earlier pod with the same
//    name (another uid) is not this pod's.
//
// A watch the API server ends (its request timeout) is opened again; one that
// ends at once (a refusal: an install whose role may not watch events) is
// not, and the pod's own word stands. Where no Karpenter runs there are no
// such events, and the word is the pod's alone.

import { spawn, type ChildProcess } from "node:child_process";
import type { PlacementKind } from "../../foldrun-core/src/store.ts";

const kubectl = () => process.env.FOLDRUN_KUBECTL ?? "kubectl";

/** A watch that lived at least this long before it ended was ended by the
 *  server, not refused: it is opened again. */
const LIVED_MS = 5_000;

const POD_FIELDS = `jsonpath={.metadata.uid}{"\\t"}{.status.phase}{"\\t"}{range .status.conditions[?(@.type=="PodScheduled")]}{.status}{"/"}{.reason}{end}{"\\n"}`;
const EVENT_FIELDS = `jsonpath={.involvedObject.uid}{"\\t"}{.reason}{"\\t"}{.lastTimestamp}{"\\t"}{.eventTime}{"\\t"}{.message}{"\\n"}`;

const LIMIT = /exceed limits for nodepool|node limits have been exhausted/i;

export interface PlacementWatch {
  /** Ends both watches. Safe to call more than once. `placed`: the caller
   *  knows it is placed (it is Ready) before the watch said so — a word
   *  still standing is cleared. */
  stop: (placed?: boolean) => void;
  /** Settles once the pod is placed or the watch is stopped. */
  settled: Promise<void>;
}

/** Watch one run pod until it is placed, calling `on` with what holds it each
 *  time that changes, and with null once it is placed after a wait. A pod
 *  placed without waiting never calls it. */
export function watchPlacement(o: { ns: string; name: string; on: (kind: PlacementKind | null) => void }): PlacementWatch {
  let stopped = false;
  let uid = "";
  let unschedulable = false;
  let karpenter: { kind: PlacementKind; at: number } | null = null;
  let said: PlacementKind | null = null;
  const children = new Set<ChildProcess>();
  let eventsOpen = false;
  let settle: () => void = () => {};
  const settled = new Promise<void>((r) => (settle = r));

  const tell = () => {
    if (stopped) return;
    const kind: PlacementKind | null = unschedulable ? (karpenter?.kind ?? "placement") : null;
    if (kind === said) return;
    said = kind;
    // A word must never fail the step: whoever listens owns its errors.
    try {
      o.on(kind);
    } catch {
      /* the record's own trouble, not the pod's */
    }
  };

  const stop = (placed = false) => {
    if (stopped) return;
    if (placed) {
      unschedulable = false;
      tell();
    }
    stopped = true;
    for (const c of children) c.kill("SIGKILL");
    children.clear();
    settle();
  };

  const open = (args: string[], line: (fields: string[]) => void) => {
    if (stopped) return;
    const started = Date.now();
    const child = spawn(kubectl(), args, { stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let rest = "";
    child.stdout!.on("data", (c: Buffer) => {
      rest += c.toString();
      let nl: number;
      while ((nl = rest.indexOf("\n")) >= 0) {
        const l = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (!stopped && l.trim()) line(l.split("\t"));
      }
      // A line with no end in sight is not one of ours (a message with a newline in it).
      if (rest.length > 64 * 1024) rest = "";
    });
    child.stderr!.resume();
    const ended = () => {
      if (!children.delete(child) || stopped) return;
      if (Date.now() - started >= LIVED_MS) open(args, line);
    };
    child.on("error", ended);
    child.on("close", ended);
  };

  const onPod = (f: string[]) => {
    const [id = "", phase = "", sched = ""] = f;
    // A pod of the same name made again is another pod: what was learned of the old one goes.
    if (id && uid && id !== uid) {
      unschedulable = false;
      karpenter = null;
    }
    if (id) uid = id;
    if (sched.startsWith("True/") || (phase && phase !== "Pending")) {
      stop(true);
      return;
    }
    unschedulable = sched === "False/Unschedulable";
    tell();
    if (unschedulable && !eventsOpen) {
      eventsOpen = true;
      open(["get", "events", "-n", o.ns, "--field-selector", `involvedObject.kind=Pod,involvedObject.name=${o.name}`, "--watch", "-o", EVENT_FIELDS], onEvent);
    }
  };

  const onEvent = (f: string[]) => {
    if (f.length < 5) return;
    const [id, reason, last, eventTime] = f;
    const message = f.slice(4).join("\t");
    if (uid && id && id !== uid) return;
    const nominated = reason === "Nominated" && message.startsWith("Pod should schedule on");
    const failed = reason === "FailedScheduling" && message.startsWith("Failed to schedule pod");
    if (!nominated && !failed) return;
    const at = Math.max(...[last, eventTime].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite), 0);
    if (karpenter && at < karpenter.at) return;
    karpenter = { kind: nominated ? "machine" : LIMIT.test(message) ? "capacity" : "placement", at };
    tell();
  };

  open(["get", "pod", o.name, "-n", o.ns, "--watch", "-o", POD_FIELDS], onPod);
  return { stop, settled };
}
