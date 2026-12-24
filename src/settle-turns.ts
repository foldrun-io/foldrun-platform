// When the model calls are charged, and by which worker (25 Dec 2026).
//
// They were one of the chores under the housekeeping lease (housekeeping.ts):
// one page every five minutes, and a pass that went on would have kept every
// other chore out, which skips its turn when the lease is held. So they have
// a lock of their own, in the database: one worker charges at a time, the
// other chores never wait for it, and a worker that dies lets go at once
// rather than when a lease runs out.

import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import type { Billing } from "./billing.ts";
import { databaseEnabled, tryNamedLock } from "./db.ts";
import { withHousekeeping } from "./housekeeping.ts";

export const SETTLE_EVERY_MS = 5 * 60_000;
/** While more than a page waits each time, or another worker is at it. */
const BUSY_MS = 60_000;
/** After a pass that stopped at its time with work left. */
const MORE_MS = 2_000;
const BUSY_CALLS = 2000;

/** Run `job` as the only settlement anywhere; undefined when another is at
 *  it. `held` throws once the lock is lost with its connection. */
export const settleAlone = <T>(name: string, job: (held?: () => Promise<unknown>) => Promise<T>): Promise<T | undefined> =>
  databaseEnabled() ? tryNamedLock("model-settle", (lock) => job(() => lock.query("SELECT 1"))) : withHousekeeping(name, () => job());

/** One worker's turns: each makes a pass and answers when the next is due.
 *  It never rejects. Claims whose line never landed are looked for every
 *  five minutes, however often the passes come: that reads far more. */
export function settleTurns(settle: NonNullable<Billing["settleModelCalls"]>, clock: () => number = Date.now): () => Promise<number> {
  let recovered = -Infinity;
  return async () => {
    try {
      const r = await settleAlone("model-settle", async (held) => {
        const recover = clock() - recovered >= SETTLE_EVERY_MS;
        const did = await settle({ recover, held });
        if (recover) recovered = clock();
        return did;
      });
      if (r?.lines) opsLog("info", "billing.model_calls_charged", { count: r.calls, tries: r.lines });
      if (r?.more) return MORE_MS;
      return !r || r.calls >= BUSY_CALLS ? BUSY_MS : SETTLE_EVERY_MS;
    } catch (err) {
      opsError("billing.model_settle_failed", err);
      return BUSY_MS;
    }
  };
}
