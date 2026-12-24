// When the model calls are charged, and by which worker (25 Dec 2026).
//
// They were one of the chores under the housekeeping lease (housekeeping.ts):
// one page every five minutes, and a pass that went on would have kept every
// other chore out, which skips its turn when the lease is held. So they have
// a lock of their own, in the database: one worker charges at a time, the
// other chores never wait for it, and a worker that dies lets go at once
// rather than when a lease runs out. One that hangs lets go at
// SETTLE_LIMIT_MS: the lock is on a connection of its own, which lives on
// while the pooled ones have stopped answering.

import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import type { Billing } from "./billing.ts";
import { databaseEnabled, tryNamedLock, type HeldLock } from "./db.ts";
import { withHousekeeping } from "./housekeeping.ts";

export const SETTLE_EVERY_MS = 5 * 60_000;
/** How long a pass goes on while there is work. */
export const SETTLE_PASS_MS = 60_000;
/** When a pass that has not ended loses the lock: its time, the lines in
 *  hand (each waits at most 10 s for its organization) and the moves. */
export const SETTLE_LIMIT_MS = 90_000;
/** While more than a page waits each time, or another worker is at it. */
const BUSY_MS = 60_000;
/** After a pass that lost the lock at its limit: longer than the others wait,
 *  so one of them is next, not the worker that hangs. */
const HUNG_MS = 2 * BUSY_MS;
/** After a pass that stopped at its time with work left. */
const MORE_MS = 2_000;
const BUSY_CALLS = 2000;

/** Throws once the pass is no longer the only one. It asks nothing, so a
 *  pass can call it before every write; `ask` also asks the database. */
export type StillHeld = (ask?: boolean) => Promise<unknown>;

class PassTooLong extends Error {}

/** Run `job` as the only settlement anywhere; undefined when another is at
 *  it. A job not over at `limitMs` is left: the lock goes, this rejects, and
 *  `held` throws in the job should it ever go on. */
export async function settleAlone<T>(name: string, job: (held: StillHeld) => Promise<T>, limitMs = SETTLE_LIMIT_MS): Promise<T | undefined> {
  const bounded = async (lock?: HeldLock): Promise<T> => {
    let over = false;
    let timer: NodeJS.Timeout | undefined;
    const held: StillHeld = async (ask) => {
      if (over || lock?.live() === false) throw new Error("this settlement pass no longer holds the lock");
      if (ask) await lock?.query("SELECT 1");
    };
    try {
      return await Promise.race([
        job(held),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new PassTooLong(`${name} was not over after ${limitMs / 1000} s: its lock was let go`)), limitMs);
        }),
      ]);
    } finally {
      over = true;
      clearTimeout(timer);
    }
  };
  return databaseEnabled() ? tryNamedLock("model-settle", bounded) : withHousekeeping(name, () => bounded());
}

/** One worker's turns: each makes a pass and answers when the next is due.
 *  It never rejects. Claims whose line never landed are looked for every
 *  five minutes, however often the passes come: that reads far more. A
 *  search that hangs or fails waits its five minutes too, so the passes
 *  between go on without it. */
export function settleTurns(settle: NonNullable<Billing["settleModelCalls"]>, clock: () => number = Date.now, limitMs = SETTLE_LIMIT_MS): () => Promise<number> {
  let recovered = -Infinity;
  return async () => {
    try {
      const r = await settleAlone("model-settle", (held) => {
        const recover = clock() - recovered >= SETTLE_EVERY_MS;
        if (recover) recovered = clock();
        return settle({ recover, held });
      }, limitMs);
      if (r?.lines) opsLog("info", "billing.model_calls_charged", { count: r.calls, tries: r.lines });
      if (r?.more) return MORE_MS;
      return !r || r.calls >= BUSY_CALLS ? BUSY_MS : SETTLE_EVERY_MS;
    } catch (err) {
      opsError("billing.model_settle_failed", err);
      return err instanceof PassTooLong ? HUNG_MS : BUSY_MS;
    }
  };
}
