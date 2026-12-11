// The worker's health, answered from its own thread (FOL-18).
//
// The probe used to be answered on the worker's main thread, so any long
// synchronous stretch there — a quadratic merge on 6 Oct 2026, sync file
// reads on a stalled NFS mount, a big copy-back — left /healthz with no
// answer at all, and the liveness probe killed a worker that was busy, not
// stuck. Runs paused while the next one started.
//
// Now a worker_thread holds the port. The main thread writes three numbers
// into shared memory: a heartbeat every second, when its last tick
// finished, and what its last database/Redis check found. The thread reads
// them, so it answers even while the main thread is blocked, and says how
// long that has been (`loopLagMs`). A blocked loop is reported, not
// punished, until it has lasted FOLDRUN_WORKER_BLOCKED_MS (ten minutes):
// past that it is stuck, and 503 lets the liveness probe replace the pod.

import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { Worker } from "node:worker_threads";

/** A check that has not answered in this long counts as down. */
export const CHECK_DEADLINE_MS = 5_000;

/** `p`, or false once `ms` have passed: a connection that hangs without
 *  closing must read as down, not keep the last good answer (Codex review). */
export function withDeadline(p: Promise<boolean>, ms = CHECK_DEADLINE_MS): Promise<boolean> {
  return new Promise((resolve) => {
    // Not unref'd: a pending check must still reach its answer, and five
    // seconds of a held-open process costs nothing (a test with nothing else
    // alive exited before the deadline fired — box deploy 39100233066).
    const t = setTimeout(() => resolve(false), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      () => { clearTimeout(t); resolve(false); },
    );
  });
}

/** The shared slots, as indexes into a BigInt64Array. */
export const SLOT = { ready: 0, loopBeatAt: 1, tickAt: 2, database: 3, redis: 4, checkedAt: 5, databaseUpSince: 6, bootWaitAt: 7, poolWedgedSince: 8, claimRenewedAt: 9 } as const;
export const SLOTS = 10;

/** A check's answer in one slot: not configured, answered, or did not. */
export const CHECK = { none: 0, ok: 1, down: 2 } as const;

export interface HealthSnapshot {
  ready: boolean;
  /** When the main thread's event loop last ran its heartbeat. */
  loopBeatAt: number;
  /** When the worker's last tick finished; 0 before the first. */
  tickAt: number;
  database: boolean | null;
  redis: boolean | null;
  /** When those two were last checked; 0 before the first check. */
  checkedAt: number;
  /** Since when the database has answered every check (or is not
   *  configured); 0 while it does not answer, and before the first check. */
  databaseUpSince: number;
  /** When boot last waited on a transient database error (boot.ts
   *  databaseWaitAt); 0 if it never did. */
  bootWaitAt: number;
  /** Since when the pool's check has failed while a connection of its own
   *  answered (this process's pool stuck, not the database); 0 when not. */
  poolWedgedSince: number;
  /** When the least recently renewed claim this worker drives was renewed
   *  (queue.ts oldestClaimRenewedAt); 0 when it drives none. */
  claimRenewedAt: number;
}

export interface HealthLimits {
  /** A tick this old while the loop still runs: up, doing nothing. */
  staleMs: number;
  /** The loop held this long: stuck, not busy. */
  blockedMs: number;
  /** Not booted this long after the database last came back: stuck, not waiting. */
  bootMs: number;
  /** The database not answering this long is logged as an error (worker.database_unreachable). */
  databaseDownMs: number;
  /** A worker restarts once a claim it drives has gone this long without a
   *  renewal: past the claim stale window a booting worker hands it out again
   *  (stale window less five minutes: three for the probe to act, two spare). */
  claimSafeMs: number;
}

export function healthLimits(env: NodeJS.ProcessEnv = process.env): HealthLimits {
  return {
    staleMs: Number(env.FOLDRUN_WORKER_STALE_MS) || 3 * 60_000,
    blockedMs: Number(env.FOLDRUN_WORKER_BLOCKED_MS) || 10 * 60_000,
    bootMs: Number(env.FOLDRUN_WORKER_BOOT_MS) || 15 * 60_000,
    databaseDownMs: Number(env.FOLDRUN_WORKER_DATABASE_DOWN_MS) || 2 * 60_000,
    // Always inside the window, and never below five sixths of it: above two
    // renewal intervals (queue.ts CLAIM_RENEW_MS, a third of the window), so a
    // healthy claim between renewals never trips it (Codex r12, r13). At the
    // default 30 min window that is 25 min, leaving 5 for the probe (six misses
    // 30 s apart) to act. A window under about 20 min leaves the probe less than
    // its 3.5 min, and one under 24 s meets the 10 s renewal floor: neither is
    // set anywhere (Codex r14); shortening the window needs the probe tightened.
    claimSafeMs: (() => {
      const stale = Number(env.FOLDRUN_CLAIM_STALE_MS) || 30 * 60_000;
      return Math.max(stale - 5 * 60_000, Math.floor((stale * 5) / 6));
    })(),
  };
}

export interface HealthVerdict {
  ok: boolean;
  database: boolean | null;
  redis: boolean | null;
  tickAgeMs: number;
  stale: boolean;
  loopLagMs: number;
  blocked: boolean;
  /** How old the database/Redis answers are: they are only as fresh as the
   *  main thread's last check, which a blocked loop does not run. */
  checkedAgeMs: number | null;
}

/**
 * What the probe answers. Before boot: not ok. A loop held past `blockedMs`:
 * not ok — stuck. A tick older than `staleMs` while the loop is NOT held:
 * not ok — the old "up and doing nothing". A loop that is merely busy has
 * a stale tick too, and that is not counted until it is blocked.
 */
export function healthVerdict(s: HealthSnapshot, now: number, limits: HealthLimits): HealthVerdict {
  const loopLagMs = Math.max(0, now - s.loopBeatAt);
  const tickAgeMs = s.ready && s.tickAt ? Math.max(0, now - s.tickAt) : 0;
  // The heartbeat runs every second; a few seconds late is a busy loop.
  const held = loopLagMs > 5_000;
  const blocked = loopLagMs > limits.blockedMs;
  const stale = !held && tickAgeMs > limits.staleMs;
  // The database/Redis answers are re-checked every ten seconds, each
  // inside a deadline. Older than a minute while the loop runs means the
  // checks themselves have stopped: not ok. None yet: not ok either, so a
  // check that never answered is not read as "not configured".
  const checkedAgeMs = s.checkedAt ? Math.max(0, now - s.checkedAt) : null;
  const unchecked = checkedAgeMs === null || (!held && checkedAgeMs > 60_000);
  const ok = s.ready && !unchecked && s.database !== false && s.redis !== false && !stale && !blocked;
  return {
    ok,
    database: s.database,
    redis: s.redis,
    tickAgeMs,
    stale,
    loopLagMs,
    blocked,
    checkedAgeMs,
  };
}

/**
 * What the liveness probe answers: should this process be killed and started
 * again? Only when a restart would help — the loop held past `blockedMs`, a
 * tick gone stale while the database and Redis both answer (the old "up and
 * doing nothing"), or still not booted `bootMs` after the database last
 * came back and boot last waited on it (counted from the later of the two,
 * not from the start, so time spent waiting the database out — the pool, the
 * direct connection, the migration lock — never counts against it). A database or Redis
 * that does not answer is never a reason by itself: a restart cannot bring it
 * back, and on 11 Dec 2026 an RDS restart had every worker killed by this
 * probe and then fail its boot on the same refusal. Readiness (healthVerdict)
 * is the one that says "not now".
 */
export function livenessVerdict(s: HealthSnapshot, now: number, limits: HealthLimits): { alive: boolean; reason: "blocked" | "stale" | "pool_wedged" | "claims_unrenewed" | "boot_stuck" | null } & HealthVerdict {
  const v = healthVerdict(s, now, limits);
  // A pool whose check fails while the database answers a connection of its
  // own is this process's trouble: counted as answering (Codex r3), and
  // replaced once it has lasted `blockedMs` (ten minutes) even while ticks
  // finish: with every run slot stuck on the pool a tick claims nothing and
  // still finishes (Codex r4). Ten minutes, not the tick's three: a pool
  // merely busy with long transactions is readiness's matter, and no healthy
  // transaction holds every pooled client that long (Codex r5).
  // Store-dependent reasons need a recent check (Codex r7): a check that has
  // stopped publishing leaves its last good answer, or none, in the slots.
  const checkedRecently = v.checkedAgeMs !== null && v.checkedAgeMs <= 60_000;
  const wedged = checkedRecently && s.poolWedgedSince > 0;
  const storesAnswer = checkedRecently && (s.database !== false || wedged) && s.redis !== false;
  if (v.blocked) return { ...v, alive: false, reason: "blocked" };
  if (wedged && now - s.poolWedgedSince > limits.blockedMs) return { ...v, alive: false, reason: "pool_wedged" };
  // A worker rides out a database outage only while the claims it drives
  // are safe. They cannot be renewed while it is out, and past the stale
  // window (FOLDRUN_CLAIM_STALE_MS) a booting worker hands them out by age,
  // and two would drive one run (Codex r9-r11). Before that it restarts: its
  // claims are then a dead owner's, handed back by lease. The claims' own
  // renewals are the clock: a health check that passes renews nothing.
  if (s.claimRenewedAt > 0 && now - s.claimRenewedAt > limits.claimSafeMs) return { ...v, alive: false, reason: "claims_unrenewed" };
  if (v.stale && storesAnswer) return { ...v, alive: false, reason: "stale" };
  if (!s.ready && checkedRecently && s.databaseUpSince > 0 && now - Math.max(s.databaseUpSince, s.bootWaitAt) > limits.bootMs) return { ...v, alive: false, reason: "boot_stuck" };
  return { ...v, alive: true, reason: null };
}

/** The request header a liveness or startup probe sends (`live`) to be
 *  answered by livenessVerdict on /healthz. A header rather than a path: an
 *  image from before it answers /healthz as it always did, so the manifest
 *  and the image can change in either order. */
export const PROBE_HEADER = "x-foldrun-probe";

const toCheck = (v: boolean | null) => BigInt(v === null ? CHECK.none : v ? CHECK.ok : CHECK.down);
export const fromCheck = (v: bigint): boolean | null => (Number(v) === CHECK.none ? null : Number(v) === CHECK.ok);

export function readSnapshot(slots: BigInt64Array): HealthSnapshot {
  const at = (i: number) => Number(Atomics.load(slots, i));
  return {
    ready: at(SLOT.ready) === 1,
    loopBeatAt: at(SLOT.loopBeatAt),
    tickAt: at(SLOT.tickAt),
    database: fromCheck(Atomics.load(slots, SLOT.database)),
    redis: fromCheck(Atomics.load(slots, SLOT.redis)),
    checkedAt: at(SLOT.checkedAt),
    databaseUpSince: at(SLOT.databaseUpSince),
    bootWaitAt: at(SLOT.bootWaitAt),
    poolWedgedSince: at(SLOT.poolWedgedSince),
    claimRenewedAt: at(SLOT.claimRenewedAt),
  };
}

export interface HealthHandle {
  slots: BigInt64Array;
  setReady(): void;
  /** Stops the heartbeat and the thread; the port closes with it. */
  close(): Promise<void>;
}

/**
 * Start the thread on `port`, and the main thread's side of it: the
 * heartbeat (every second, with the tick's age) and the database/Redis
 * check (every ten seconds). Both timers are unref'd; the thread is not,
 * so it is what keeps the process alive between ticks, as the server used
 * to. A thread that dies is started again.
 */
export function startHealth(opts: {
  port: number;
  version: string | null;
  tickAge: () => number;
  checks: () => Promise<{ database: boolean | null; redis: boolean | null; poolWedged?: boolean }>;
  /** When boot last waited on the database (boot.ts databaseWaitAt). */
  bootWaitAt?: () => number;
  /** When the oldest unrenewed claim was renewed (queue.ts oldestClaimRenewedAt). */
  claimRenewedAt?: () => number;
}): HealthHandle {
  const slots = new BigInt64Array(new SharedArrayBuffer(SLOTS * 8));
  const limits = healthLimits();
  // Since when the database has not answered, for the one error line a long
  // outage gets (and the info line when it is back): the pooled path, which
  // is what every request uses, so a pooler that cannot reach the database is
  // noticed here — its own readiness no longer asks the database.
  let downSince = 0;
  let saidDown = false;
  let saidDownAt = 0;
  const track = (database: boolean | null, now: number) => {
    if (database === false) {
      Atomics.store(slots, SLOT.databaseUpSince, 0n);
      if (!downSince) downSince = now;
      // Once it has lasted databaseDownMs, then once a minute while it lasts:
      // a line per outage left an alarm window empty (back to OK) while the
      // database was still out (Codex review).
      if (now - downSince >= limits.databaseDownMs && now - saidDownAt >= 60_000) {
        saidDown = true;
        saidDownAt = now;
        opsLog("error", "worker.database_unreachable", { forMs: now - downSince, effect: "not ready; runs wait in the queue" });
      }
      return;
    }
    if (Atomics.load(slots, SLOT.databaseUpSince) === 0n) Atomics.store(slots, SLOT.databaseUpSince, BigInt(now));
    if (saidDown) opsLog("info", "worker.database_back", { forMs: now - downSince });
    downSince = 0;
    saidDown = false;
    saidDownAt = 0;
  };
  const beat = () => {
    const now = Date.now();
    Atomics.store(slots, SLOT.loopBeatAt, BigInt(now));
    const age = opts.tickAge();
    Atomics.store(slots, SLOT.tickAt, BigInt(age > 0 ? now - age : 0));
    Atomics.store(slots, SLOT.bootWaitAt, BigInt(opts.bootWaitAt?.() ?? 0));
    Atomics.store(slots, SLOT.claimRenewedAt, BigInt(Math.round(opts.claimRenewedAt?.() ?? 0)));
  };
  beat();
  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const { database, redis, poolWedged } = await opts.checks();
      if (!poolWedged) Atomics.store(slots, SLOT.poolWedgedSince, 0n);
      else if (Atomics.load(slots, SLOT.poolWedgedSince) === 0n) Atomics.store(slots, SLOT.poolWedgedSince, BigInt(Date.now()));
      Atomics.store(slots, SLOT.database, toCheck(database));
      Atomics.store(slots, SLOT.redis, toCheck(redis));
      Atomics.store(slots, SLOT.checkedAt, BigInt(Date.now()));
      track(database, Date.now());
    } catch (err) {
      opsError("worker.health_check_failed", err);
    } finally {
      checking = false;
    }
  };
  void check();
  const beater = setInterval(beat, 1_000);
  const checker = setInterval(() => void check(), 10_000);
  beater.unref();
  checker.unref();

  let closing = false;
  let thread: Worker;
  const spawn = () => {
    thread = new Worker(new URL("./worker-health-thread.ts", import.meta.url), {
      workerData: { slots, port: opts.port, version: opts.version, limits },
    });
    thread.on("error", (err: Error) => opsError("worker.health_thread_error", err));
    thread.on("exit", (code) => {
      if (closing) return;
      opsLog("error", "worker.health_thread_exited", { exitCode: code, outcome: "restarted" });
      setTimeout(spawn, 1_000).unref();
    });
  };
  spawn();

  return {
    slots,
    setReady: () => {
      Atomics.store(slots, SLOT.ready, 1n);
      void check();
    },
    close: async () => {
      closing = true;
      clearInterval(beater);
      clearInterval(checker);
      await thread.terminate();
    },
  };
}
