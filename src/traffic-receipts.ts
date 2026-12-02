// Traffic receipts: what a step's relays moved through the egress proxy,
// measured at the proxy (traffic billing slice 2, foldrun-infra
// docs/traffic-billing-plan.md). A shadow meter: nothing is priced from it
// yet.
//
// - Keyed by the work (tenant, run, the step's meter id), never by the lease token: the
//   token is the forward password, and a step can hold several leases (a new
//   driver after a restart gets a fresh one, while a reattached sandbox keeps
//   its own). Every lease of a step adds to one receipt.
// - Each relay is a writer with its own id. It sends cumulative wire bytes
//   (owner, 3 Dec 2026: C1 wire bytes) with a rising sequence number, and the
//   store applies only the advance over the writer's last accepted
//   checkpoint. A retried, replayed or reordered checkpoint adds nothing.
// - Kept for RETAIN_SEC whatever happens to the lease: a lease is deleted at
//   release, while a relay on another replica may still flush after that.
// - `exempt` holds bytes inside another price (C4: browsing). The two totals
//   are kept apart, so they can be reconciled.

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import crypto from "node:crypto";
import { cache, cacheEnabled } from "./cache.ts";

export interface ReceiptKey {
  tenant: string;
  runId: string;
  /** The step's meter id (core StepRecord.meterId): stable across its
   *  leases, goes and loop cycles, where its index is not. */
  meter: string;
}
export type Leg = "billable" | "exempt";
export interface Receipt {
  rxBytes: number;
  txBytes: number;
  exemptRxBytes: number;
  exemptTxBytes: number;
}

const RETAIN_SEC = 14 * 86_400;
/** A long transfer checkpoints at least this often, and every this many
 *  bytes: what a proxy that dies outright can lose (C8). */
export const CHECKPOINT_MS = Number(process.env.FOLDRUN_TRAFFIC_CHECKPOINT_MS) || 30_000;
export const CHECKPOINT_BYTES = Number(process.env.FOLDRUN_TRAFFIC_CHECKPOINT_BYTES) || 16 * 1024 * 1024;

const rk = (k: ReceiptKey) => `foldrun:traffic:${k.tenant}:${k.runId}:${k.meter}`;

/** Only the advance over the writer's last accepted checkpoint is added. */
const CHECKPOINT = `
local cur = redis.call('HGET', KEYS[1], 'w:' .. ARGV[1])
local seq, rx, tx = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local lseq, lrx, ltx = 0, 0, 0
if cur then
  local a, b, c = string.match(cur, '^(%d+) (%d+) (%d+)$')
  lseq, lrx, ltx = tonumber(a), tonumber(b), tonumber(c)
end
if seq <= lseq then return 0 end
local drx = rx - lrx
if drx < 0 then drx = 0 end
local dtx = tx - ltx
if dtx < 0 then dtx = 0 end
redis.call('HSET', KEYS[1], 'w:' .. ARGV[1], string.format('%.0f %.0f %.0f', seq, math.max(rx, lrx), math.max(tx, ltx)))
redis.call('HINCRBY', KEYS[1], ARGV[5] .. ':rx', drx)
redis.call('HINCRBY', KEYS[1], ARGV[5] .. ':tx', dtx)
redis.call('EXPIRE', KEYS[1], ARGV[6])
return 1`;

const memory = new Map<string, { writers: Map<string, { seq: number; rx: number; tx: number }>; totals: Receipt; at: number }>();
let pruned = Date.now();
/** The memory store keeps receipts as long as Redis would, and no longer. */
function pruneMemory(now: number): void {
  if (now - pruned < 60_000) return;
  pruned = now;
  for (const [k, rec] of memory) if (now - rec.at > RETAIN_SEC * 1000) memory.delete(k);
}

/** A store call that does not answer in time fails: the client has a
 *  connect timeout but no command timeout (Codex). */
const STORE_MS = 5_000;
function inTime<T>(p: Promise<T>, ms = STORE_MS): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      t = setTimeout(() => rej(new Error(`traffic receipt store: no answer in ${ms} ms`)), ms);
      t.unref?.();
    }),
  ]).finally(() => clearTimeout(t));
}

/** Meters on this replica, by receipt: every open one, and a closed one
 *  until its last bytes have landed (or it gives up). A read here asks each
 *  for what it has counted and waits for that (bounded), so a relay open or
 *  just closed is in the figure. */
const unsettled = new Map<string, Set<RelayMeter>>();
/** A read of a receipt the store has not answered yet, by receipt. */
const reading = new Map<string, { p: Promise<(string | null)[]>; at: number }>();

/** Apply one writer's cumulative checkpoint. True when it advanced. */
export async function checkpoint(key: ReceiptKey, writer: string, seq: number, rx: number, tx: number, leg: Leg): Promise<boolean> {
  rx = Math.max(0, Math.round(rx));
  tx = Math.max(0, Math.round(tx));
  if (cacheEnabled()) {
    // The raw call: a meter times it itself, and sends nothing new until it
    // settles on the client, so a store that stopped answering is not sent
    // a queue of writes (Codex).
    return Number(await cache()!.eval(CHECKPOINT, 1, rk(key), writer, String(seq), String(rx), String(tx), leg, String(RETAIN_SEC))) === 1;
  }
  const k = rk(key);
  const now = Date.now();
  pruneMemory(now);
  let rec = memory.get(k);
  // An expired receipt is gone, as on Redis: a new checkpoint starts afresh.
  if (rec && now - rec.at > RETAIN_SEC * 1000) rec = undefined;
  rec ??= { writers: new Map(), totals: { rxBytes: 0, txBytes: 0, exemptRxBytes: 0, exemptTxBytes: 0 }, at: now };
  memory.set(k, rec);
  const last = rec.writers.get(writer) ?? { seq: 0, rx: 0, tx: 0 };
  if (seq <= last.seq) return false;
  // Only an accepted checkpoint keeps the receipt longer, as on Redis.
  rec.at = now;
  const drx = Math.max(0, rx - last.rx);
  const dtx = Math.max(0, tx - last.tx);
  rec.writers.set(writer, { seq, rx: Math.max(rx, last.rx), tx: Math.max(tx, last.tx) });
  if (leg === "billable") {
    rec.totals.rxBytes += drx;
    rec.totals.txBytes += dtx;
  } else {
    rec.totals.exemptRxBytes += drx;
    rec.totals.exemptTxBytes += dtx;
  }
  return true;
}

/** What the step's relays have checkpointed so far, every lease together.
 *  Null where there is no receipt (the proxy saw nothing, or it expired). */
export async function readReceipt(key: ReceiptKey, waitMs = 2_000): Promise<Receipt | null> {
  const waiting = unsettled.get(rk(key));
  if (waiting?.size) {
    const waits = [...waiting].map((m) => m.landed());
    let t: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(waits.map((w) => w.done)),
      // Not unref'd: someone awaits this read, and the meters' retries it
      // waits through are (CI, with nothing else alive, cancelled the wait
      // as an empty loop). Bounded by waitMs, cleared once it is met.
      new Promise<void>((r) => {
        t = setTimeout(r, waitMs);
      }),
    ]);
    clearTimeout(t);
    // Out of time: stop waiting, and leave nothing behind on the meters.
    for (const w of waits) w.cancel();
  }
  if (cacheEnabled()) {
    // The four totals only: the writers' checkpoints grow with the tunnels.
    // One read of a receipt at a time on the client: a store that stopped
    // answering is not sent a queue of them (Codex).
    const k = rk(key);
    let cur = reading.get(k);
    // One already past its time: the store is not answering; say so now,
    // without hanging another wait on the call (Codex).
    if (cur && Date.now() - cur.at > STORE_MS) throw new Error(`traffic receipt store: no answer in ${STORE_MS} ms`);
    if (!cur) {
      const p = cache()!.hmget(k, "billable:rx", "billable:tx", "exempt:rx", "exempt:tx");
      const mine = (cur = { p, at: Date.now() });
      reading.set(k, mine);
      void p.finally(() => reading.get(k) === mine && reading.delete(k)).catch(() => undefined);
    }
    const [brx, btx, erx, etx] = await inTime(cur.p, Math.max(1, STORE_MS - (Date.now() - cur.at)));
    if (brx == null && btx == null && erx == null && etx == null) return null;
    const n = (v: string | null) => Number(v ?? 0) || 0;
    return { rxBytes: n(brx), txBytes: n(btx), exemptRxBytes: n(erx), exemptTxBytes: n(etx) };
  }
  const rec = memory.get(rk(key));
  if (!rec) return null;
  if (Date.now() - rec.at > RETAIN_SEC * 1000) {
    memory.delete(rk(key));
    return null;
  }
  return { ...rec.totals };
}

/** For tests: forget the in-memory receipts. */
export function resetReceiptsForTest(): void {
  memory.clear();
  unsettled.clear();
}

/** The write a meter makes: the store, or a test's stand-in. */
let write = checkpoint;
/** For tests: put a stand-in in front of the store's checkpoint (null restores). */
export function setCheckpointForTest(fn: typeof checkpoint | null): void {
  write = fn ?? checkpoint;
}

/** How long a closed meter keeps trying to land its last bytes. */
const CLOSED_MS = 60_000;

/** How many times a meter tries one checkpoint before it gives up. */
const RETRIES = 5;

/**
 * One relay's meter. Give it the relay's cumulative wire counters with
 * `update`, as often as is convenient; it checkpoints on a byte threshold
 * or a clock, and `close` sends the last one.
 *
 * One write at a time: a new one starts only once the store has answered the
 * last (or a timed-out one has finally settled on the client), and always
 * carries the newest cumulative counts. A failure is retried on one backing-
 * off chain; after RETRIES the meter gives up for now (reads stop waiting on
 * it) and tries again no sooner than CHECKPOINT_MS. Its close starts a fresh
 * chain, so the last bytes get a full set of tries.
 */
export class RelayMeter {
  private seq = 0;
  /** What has landed in the store. */
  private stored = { rx: 0, tx: 0 };
  /** What has been counted. */
  private last = { rx: 0, tx: 0 };
  private at = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  /** The store call in flight, until it settles on the client (not only
   *  until our time limit). */
  private inflight: Promise<unknown> | null = null;
  private failures = 0;
  private gaveUp = false;
  private closed = false;
  /** Past its close deadline: nothing revives it (Codex). */
  private dead = false;
  private endTimer: NodeJS.Timeout | null = null;
  private waiters = new Set<{ need: number; resolve: () => void }>();
  readonly writer = crypto.randomUUID();
  private readonly key: ReceiptKey;
  private readonly leg: Leg;
  /** Dropped at close: a store call that never answers keeps the meter
   *  alive through its callbacks, and must not keep the socket too (Codex). */
  private read?: () => { rx: number; tx: number };

  constructor(key: ReceiptKey, leg: Leg, read?: () => { rx: number; tx: number }) {
    this.key = key;
    this.leg = leg;
    this.read = read;
    if (read) {
      this.timer = setInterval(() => this.update(read()), CHECKPOINT_MS);
      this.timer.unref?.();
    }
    this.settle();
  }

  private total(c: { rx: number; tx: number }): number {
    return c.rx + c.tx;
  }

  update(c: { rx: number; tx: number }): void {
    if (this.closed) return;
    this.count(c);
    const owed = this.total(this.last) - this.total(this.stored);
    if (owed >= CHECKPOINT_BYTES || (owed > 0 && Date.now() - this.at >= CHECKPOINT_MS)) this.flush();
  }

  close(c?: { rx: number; tx: number }): void {
    if (this.closed) return;
    if (this.timer) clearInterval(this.timer);
    this.count(c ?? this.read?.() ?? this.last);
    this.read = undefined;
    this.closed = true;
    // The last bytes: a fresh set of tries starting now, and a read waits
    // for them — whatever backoff the meter was in (Codex).
    this.gaveUp = false;
    this.failures = 0;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    // A closed meter does not live for ever: past CLOSED_MS it is dropped,
    // whatever it still owes, a store call that never settles included.
    const end = (this.endTimer = setTimeout(() => {
      this.endTimer = null;
      this.dead = true;
      this.gaveUp = true;
      if (this.retry) clearTimeout(this.retry);
      this.retry = null;
      this.settle();
    }, CLOSED_MS));
    end.unref?.();
    this.flush();
  }

  /** Resolves once what was counted when it was asked has landed, or the
   *  meter gives up on it; `cancel` drops the wait. */
  landed(): { done: Promise<void>; cancel: () => void } {
    const need = this.total(this.last);
    if (need <= this.total(this.stored) || this.gaveUp) return { done: Promise.resolve(), cancel: () => undefined };
    // Someone is reading: send what is counted now, not at the threshold.
    queueMicrotask(() => this.flush());
    let w!: { need: number; resolve: () => void };
    const done = new Promise<void>((resolve) => {
      w = { need, resolve };
      this.waiters.add(w);
    });
    return { done, cancel: () => this.waiters.delete(w) };
  }

  private count(c: { rx: number; tx: number }): void {
    // Counters only rise.
    this.last = { rx: Math.max(this.last.rx, c.rx), tx: Math.max(this.last.tx, c.tx) };
  }

  /** Wake the waits that are met (or that the meter has given up on), and
   *  keep the meter listed while anything it was asked for is still due. */
  private wake(): void {
    const stored = this.total(this.stored);
    for (const w of this.waiters) {
      if (this.gaveUp || w.need <= stored) {
        this.waiters.delete(w);
        w.resolve();
      }
    }
  }

  private settle(): void {
    this.wake();
    const stored = this.total(this.stored);
    const k = rk(this.key);
    const due = !this.closed || (!this.gaveUp && (this.inflight !== null || this.retry !== null || this.waiters.size > 0 || this.total(this.last) > stored));
    if (due) {
      let set = unsettled.get(k);
      if (!set) unsettled.set(k, (set = new Set()));
      set.add(this);
    } else {
      const set = unsettled.get(k);
      set?.delete(this);
      if (set && !set.size) unsettled.delete(k);
      // Done: nothing holds the meter (or its socket) any longer.
      if (this.endTimer) clearTimeout(this.endTimer);
      this.endTimer = null;
    }
  }

  private flush(): void {
    if (this.dead || (this.closed && this.gaveUp)) return this.settle();
    if (this.total(this.last) <= this.total(this.stored)) return this.settle();
    // One at a time: what was counted meanwhile goes when this one settles.
    if (this.inflight || this.retry) return this.settle();
    this.seq += 1;
    this.at = Date.now();
    const sent = { ...this.last };
    const raw = write(this.key, this.writer, this.seq, sent.rx, sent.tx, this.leg);
    this.inflight = raw;
    this.settle();
    const fail = (err: unknown) => {
      this.failures += 1;
      opsError("egress.traffic_receipt_failed", err, { tenant: this.key.tenant, runId: this.key.runId, meter: this.key.meter, failures: this.failures }, "warn");
    };
    // Late is a failure for retrying, but nothing new is sent until the call
    // itself settles; if it lands after all, it counts as landed.
    let late = false;
    const limit = setTimeout(() => {
      late = true;
      fail(new Error(`no answer in ${STORE_MS} ms`));
    }, STORE_MS);
    limit.unref?.();
    void raw
      .then(
        () => {
          this.stored = { rx: Math.max(this.stored.rx, sent.rx), tx: Math.max(this.stored.tx, sent.tx) };
          if (!this.dead) {
            this.failures = 0;
            this.gaveUp = false;
          }
        },
        (err) => {
          if (!late) fail(err);
        },
      )
      .then(() => {
        clearTimeout(limit);
        this.inflight = null;
        if (this.total(sent) > this.total(this.stored)) {
          // It failed: retry on the one chain, or give up — for now while
          // the relay is open, for good once it is closed (Codex).
          if (this.gaveUp && this.closed) return this.settle();
          const delay = this.failures > RETRIES ? CHECKPOINT_MS : 250 * 2 ** (Math.max(1, this.failures) - 1);
          if (this.failures > RETRIES) {
            this.gaveUp = true;
            if (this.closed) return this.settle();
          }
          const t = (this.retry = setTimeout(() => {
            this.retry = null;
            this.flush();
          }, delay));
          t.unref?.();
          return this.settle();
        }
        // Landed: wake the waits it met first, then send what is still owed.
        this.wake();
        const owed = this.total(this.last) - this.total(this.stored);
        if (owed > 0 && (this.closed || owed >= CHECKPOINT_BYTES || this.waiters.size > 0)) return this.flush();
        this.settle();
      });
  }
}

/** The receipt a lease's relays write to: only a lease for a run's step
 *  has one (a purpose lease with no run behind it does not). */
export function receiptKeyOf(lease: { tenant: string; runId: string; meter?: string }): ReceiptKey | null {
  return lease.meter && /^[A-Za-z0-9-]{8,64}$/.test(lease.meter) && lease.runId ? { tenant: lease.tenant, runId: lease.runId, meter: lease.meter } : null;
}
