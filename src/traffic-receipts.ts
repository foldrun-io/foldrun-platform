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

/** Checkpoints this replica has sent and not yet seen land, by receipt: a
 *  read on this replica waits for them (bounded), so a relay closed just
 *  before is in the figure. */
const pending = new Map<string, Set<Promise<unknown>>>();
function track(k: string, p: Promise<unknown>): void {
  let set = pending.get(k);
  if (!set) pending.set(k, (set = new Set()));
  set.add(p);
  void p.finally(() => {
    set!.delete(p);
    if (!set!.size) pending.delete(k);
  }).catch(() => undefined);
}

/** Apply one writer's cumulative checkpoint. True when it advanced. */
export async function checkpoint(key: ReceiptKey, writer: string, seq: number, rx: number, tx: number, leg: Leg): Promise<boolean> {
  rx = Math.max(0, Math.round(rx));
  tx = Math.max(0, Math.round(tx));
  if (cacheEnabled()) {
    return Number(await cache()!.eval(CHECKPOINT, 1, rk(key), writer, String(seq), String(rx), String(tx), leg, String(RETAIN_SEC))) === 1;
  }
  const k = rk(key);
  const now = Date.now();
  pruneMemory(now);
  const rec = memory.get(k) ?? { writers: new Map(), totals: { rxBytes: 0, txBytes: 0, exemptRxBytes: 0, exemptTxBytes: 0 }, at: now };
  rec.at = now;
  memory.set(k, rec);
  const last = rec.writers.get(writer) ?? { seq: 0, rx: 0, tx: 0 };
  if (seq <= last.seq) return false;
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
  const waiting = pending.get(rk(key));
  if (waiting?.size) await Promise.race([Promise.allSettled([...waiting]), new Promise((r) => setTimeout(r, waitMs).unref?.())]);
  if (cacheEnabled()) {
    // The four totals only: the writers' checkpoints grow with the tunnels.
    const [brx, btx, erx, etx] = await cache()!.hmget(rk(key), "billable:rx", "billable:tx", "exempt:rx", "exempt:tx");
    if (brx == null && btx == null && erx == null && etx == null) return null;
    const n = (v: string | null) => Number(v ?? 0) || 0;
    return { rxBytes: n(brx), txBytes: n(btx), exemptRxBytes: n(erx), exemptTxBytes: n(etx) };
  }
  const rec = memory.get(rk(key));
  return rec ? { ...rec.totals } : null;
}

/** For tests: forget the in-memory receipts. */
export function resetReceiptsForTest(): void {
  memory.clear();
}

/**
 * One relay's meter. Give it the relay's cumulative wire counters with
 * `update`, as often as is convenient; it checkpoints on a byte threshold
 * or a clock, and `close` sends the last one. A checkpoint that fails is
 * logged and the next one carries its bytes, because each is cumulative.
 */
export class RelayMeter {
  private seq = 0;
  private sent = { rx: 0, tx: 0 };
  private last = { rx: 0, tx: 0 };
  private at = Date.now();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  readonly writer = crypto.randomUUID();
  private readonly key: ReceiptKey;
  private readonly leg: Leg;
  private readonly read?: () => { rx: number; tx: number };

  constructor(key: ReceiptKey, leg: Leg, read?: () => { rx: number; tx: number }) {
    this.key = key;
    this.leg = leg;
    this.read = read;
    if (read) {
      this.timer = setInterval(() => this.update(read()), CHECKPOINT_MS);
      this.timer.unref?.();
    }
  }

  update(c: { rx: number; tx: number }): void {
    if (this.closed) return;
    this.last = c;
    const moved = c.rx + c.tx - (this.sent.rx + this.sent.tx);
    if (moved >= CHECKPOINT_BYTES || (moved > 0 && Date.now() - this.at >= CHECKPOINT_MS)) this.flush();
  }

  close(c?: { rx: number; tx: number }): void {
    if (this.closed) return;
    if (this.timer) clearInterval(this.timer);
    this.last = c ?? this.read?.() ?? this.last;
    if (this.last.rx + this.last.tx > this.sent.rx + this.sent.tx) this.flush();
    this.closed = true;
  }

  private flush(attempt = 0): void {
    this.seq += 1;
    this.sent = { ...this.last };
    this.at = Date.now();
    const { seq, sent } = this;
    const p = checkpoint(this.key, this.writer, seq, sent.rx, sent.tx, this.leg).catch((err) => {
      console.error(`[egress] traffic receipt ${this.key.tenant}/${this.key.runId}#${this.key.meter}: ${err instanceof Error ? err.message : err}`);
      // Not landed: send again, cumulative and with a newer sequence, so the
      // bytes are not lost to one failed write, even after close (Codex).
      if (attempt < 5) {
        const t = setTimeout(() => this.flush(attempt + 1), 500 * 2 ** attempt);
        t.unref?.();
      }
    });
    track(rk(this.key), p);
  }
}

/** The receipt a lease's relays write to: only a lease for a run's step
 *  has one (a purpose lease with no run behind it does not). */
export function receiptKeyOf(lease: { tenant: string; runId: string; meter?: string }): ReceiptKey | null {
  return lease.meter && /^[A-Za-z0-9-]{8,64}$/.test(lease.meter) && lease.runId ? { tenant: lease.tenant, runId: lease.runId, meter: lease.meter } : null;
}
