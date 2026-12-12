// A polling loop's tick that survives a failing database (assistant loop 5 Dec 2026, queue worker 12 Dec 2026).

/**
 * One tick of a loop that polls the database, made safe for a database that
 * is failing (prod, 5 Dec 2026: a staging assistant pod asked a broken
 * database 3 times a second for 3 hours, 36,000 errors). One tick runs at a
 * time; each failure in a row doubles the wait (300 ms × 2^n, up to 30 s);
 * every `resetEvery`th (default 5) failure in a row calls `reset` (drop the pool). A pooled query has
 * no server deadline (the transaction pooler takes no statement_timeout), so a
 * tick that takes longer than `deadlineMs` is given up and counted as a
 * failure: one stuck query must not stop the loop for good. `body` returns
 * whether a database call answered; only then is recovery said.
 */
export function backoffTick(
  body: (abandoned: () => boolean) => Promise<boolean>,
  o: {
    deadlineMs?: number;
    /** Failures in a row between two pool resets (default 5). */
    resetEvery?: number;
    skip?: () => boolean;
    failed: (err: unknown, tries: number, ms: number) => void;
    recovered: (tries: number) => void;
    reset: (tries: number) => void;
  },
): { tick: () => Promise<void>; settled: () => Promise<void> } {
  const deadlineMs = o.deadlineMs ?? 60_000;
  let fails = 0;
  let waitUntil = 0;
  let ticking = false;
  // Bodies still running, given up or not: a stop waits for them (up to the
  // deadline), so a claim that answers late is not started after the stop.
  const running = new Set<Promise<unknown>>();
  const tick = async () => {
    if (o.skip?.() || ticking || Date.now() < waitUntil) return;
    ticking = true;
    let timer: NodeJS.Timeout | undefined;
    let given = false;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          given = true;
          const e = Object.assign(new Error("tick timed out"), { opsReason: "tick_timeout" });
          e.name = "TimeoutError"; // errorClass "timeout"
          reject(e);
        }, deadlineMs);
        timer.unref?.();
      });
      const run = body(() => given);
      const tracked = run.catch(() => undefined).finally(() => running.delete(tracked));
      running.add(tracked);
      const answered = await Promise.race([run, deadline]);
      if (answered && fails) {
        o.recovered(fails);
        fails = 0;
      }
    } catch (err) {
      fails += 1;
      const wait = Math.min(30_000, 300 * 2 ** fails);
      waitUntil = Date.now() + wait;
      o.failed(err, fails, wait);
      if (fails % (o.resetEvery ?? 5) === 0) o.reset(fails);
    } finally {
      clearTimeout(timer);
      ticking = false;
    }
  };
  const settled = async () => {
    if (!running.size) return;
    let t: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled([...running]), new Promise<void>((res) => (t = setTimeout(res, deadlineMs)))]);
    clearTimeout(t);
  };
  return { tick, settled };
}
