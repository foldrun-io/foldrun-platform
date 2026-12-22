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
// A watch that ends for any other reason than a refusal (the API server's
// request timeout, a reset connection, a 503) is opened again, after a pause
// that doubles from 1 s to 30 s while it keeps failing — never on a timer
// while it is open. A refusal (an install whose role may not watch events,
// a pod already gone) is not asked again, and the pod's own word stands.
// Where no Karpenter runs there are no such events, and the word is the
// pod's alone.

import { spawn, type ChildProcess } from "node:child_process";
import type { PlacementKind } from "../../foldrun-core/src/store.ts";

const kubectl = () => process.env.FOLDRUN_KUBECTL ?? "kubectl";

/** The pause before a watch that failed is opened again: doubling from the
 *  first to the most, back to the first once one has stayed open a while. */
const PAUSE_FIRST_MS = 1_000;
const PAUSE_MOST_MS = 30_000;
/** kubectl's words for an answer that asking again will not change. */
const REFUSED = /forbidden|unauthorized|NotFound|not found|unknown (flag|command)/i;

/** Between fields: `kubectl get --watch` writes every row through a tab
 *  writer, which turns a template's tabs into runs of spaces (seen on prod
 *  9 Dec 2026), so a tab cannot separate them. */
const SEP = "|#|";
const POD_FIELDS = `jsonpath={.metadata.uid}{"${SEP}"}{.status.phase}{"${SEP}"}{range .status.conditions[?(@.type=="PodScheduled")]}{.status}{"/"}{.reason}{end}{"\\n"}`;
// Every time an event carries, as run-k8s.ts karpenterSays reads them: a
// repeated event moves lastTimestamp or series.lastObservedTime, never eventTime.
const EVENT_FIELDS = `jsonpath={.involvedObject.uid}{"${SEP}"}{.reason}{"${SEP}"}{.lastTimestamp}{"${SEP}"}{.eventTime}{"${SEP}"}{.series.lastObservedTime}{"${SEP}"}{.firstTimestamp}{"${SEP}"}{.message}{"\\n"}`;

const LIMIT = /exceed limits for nodepool|node limits have been exhausted/i;

/** An event's time in microseconds, at the precision it was written with
 *  (eventTime and series.lastObservedTime carry microseconds, which
 *  Date.parse drops); NaN for none. */
function stamp(t: string | undefined): number {
  if (!t) return NaN;
  const ms = Date.parse(t);
  if (!Number.isFinite(ms)) return NaN;
  const frac = /\.(\d+)/.exec(t)?.[1] ?? "";
  return ms * 1000 + Number(`${frac}000000`.slice(3, 6));
}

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
  const timers = new Set<ReturnType<typeof setTimeout>>();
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
    for (const t of timers) clearTimeout(t);
    timers.clear();
    settle();
  };

  const open = (args: string[], line: (fields: string[]) => void, pause = PAUSE_FIRST_MS) => {
    if (stopped) return;
    const started = Date.now();
    const child = spawn(/*turbopackIgnore: true*/ kubectl(), args, { stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let rest = "";
    child.stdout!.on("data", (c: Buffer) => {
      rest += c.toString();
      let nl: number;
      while ((nl = rest.indexOf("\n")) >= 0) {
        const l = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (!stopped && l.trim()) line(l.split(SEP));
      }
      // A line with no end in sight is not one of ours (a message with a newline in it).
      if (rest.length > 64 * 1024) rest = "";
    });
    let err = "";
    child.stderr!.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    const ended = () => {
      if (!children.delete(child) || stopped) return;
      if (REFUSED.test(err)) return;
      // Open a while: the server ended it, start again at the first pause.
      const next = Date.now() - started >= PAUSE_MOST_MS ? PAUSE_FIRST_MS : pause;
      const t = setTimeout(() => {
        timers.delete(t);
        open(args, line, Math.min(next * 2, PAUSE_MOST_MS));
      }, next);
      t.unref?.();
      timers.add(t);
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
    if (f.length < 7) return;
    const [id, reason, last, eventTime, series, first] = f;
    const message = f.slice(6).join(SEP);
    if (uid && id && id !== uid) return;
    const nominated = reason === "Nominated" && message.startsWith("Pod should schedule on");
    // On a machine being started (nodeclaim/…), or on one already running (node/…): only the first is "machine".
    const starting = nominated && /nodeclaim\//.test(message) && !/(^|[\s,:])node\//.test(message);
    const failed = reason === "FailedScheduling" && message.startsWith("Failed to schedule pod");
    if (!nominated && !failed) return;
    const at = Math.max(...[series, last, eventTime, first].map(stamp).filter(Number.isFinite), 0);
    if (karpenter && at < karpenter.at) return;
    karpenter = { kind: starting ? "machine" : nominated ? "placement" : LIMIT.test(message) ? "capacity" : "placement", at };
    tell();
  };

  open(["get", "pod", o.name, "-n", o.ns, "--watch", "-o", POD_FIELDS], onPod);
  return { stop, settled };
}
