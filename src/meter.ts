// What a run used, as billing measures it.

/**
 * What a finished run consumed. `store.ts#runMeter` produces it; nothing
 * else should, because "which steps count" is a question with one answer.
 *
 * The token cost is zero for a BYOK run, and the run is still billable:
 * bringing your own key buys you out of token resale, not out of the pod,
 * the storage and the orchestration that ran your flow.
 */
export interface RunMeter {
  tokenCostUsd: number;
  steps: number;
  computeSecs: number;
  /** Seconds of computeSecs held at the small reservation; kept on the
   *  ledger line for the audit trail. Absent means all large. */
  smallSecs?: number;
  /** The hold+work meter: reserved core-seconds and GiB-seconds, burned
   *  CPU seconds, and the plain seconds of steps recorded before
   *  reservations were facts (priced by the flat fallback). */
  compute?: { coreSecs: number; gibSecs: number; diskGibSecs?: number; busyCpuSecs: number; flatSecs: number };
  /** Bytes on the wire, both directions, where the sandbox could read its
   *  counters. Absent/zero on older runs and unreadable sandboxes. */
  netBytes?: number;
  /** netBytes by direction (3 Dec 2026): received and sent, priced apart.
   *  A meter without them (older runs) is charged no traffic. */
  netInBytes?: number;
  netOutBytes?: number;
}

/** A bare number is a token-only run — the CLI and self-host paths, which
 *  rent no metered sandbox and have no compute leg to report. */
export function asMeter(meter: RunMeter | number): RunMeter {
  return typeof meter === "number"
    ? { tokenCostUsd: meter, steps: 0, computeSecs: 0 }
    : meter;
}

export const micro = (n: number) => Math.round(n * 1e6) / 1e6;
