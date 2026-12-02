// Traffic receipts for the proxy's request paths (traffic plan, slice 2):
// forward() — plain HTTP, the credentialed /e/ door, intercepted HTTPS — and
// WebSocket upgrades. A connection there is pooled and may carry several
// leases' requests, so each exchange is counted on its own and added to one
// meter per lease and leg on this process (never a meter per request: a
// page load is hundreds of them, and each meter is a field in the receipt).
//
// The unit is the HTTP bytes the exchange moved upstream: its request head
// and body as sent, its response head and body as they came (compressed
// when the site compressed them, never decoded). TLS framing and the
// handshake belong to a pooled connection, not an exchange, and are not
// counted here; an unread CONNECT tunnel counts them (its socket is the
// exchange). Written down in foldrun-infra docs/traffic-billing-plan.md.
//
// A meter closes when its lease is released on this process
// (closeExchangesOf), or once idle with nothing in flight; it checkpoints on
// bytes and on the clock meanwhile, so a replica that never sees the release
// still lands what it counted within CHECKPOINT_MS.

import { CHECKPOINT_MS, receiptKeyOf, RelayMeter, type Leg } from "./traffic-receipts.ts";

/** One lease's bytes on one leg, on this process. */
export class ExchangeMeter {
  private rx = 0;
  private tx = 0;
  private inflight = 0;
  private idle: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly meter: RelayMeter;
  private readonly forget: () => void;

  constructor(meter: RelayMeter, forget: () => void) {
    this.meter = meter;
    this.forget = forget;
  }

  /** Bytes one exchange moved: received from the site, sent to it. */
  add(rx: number, tx: number): void {
    if (this.closed || !(rx >= 0 && tx >= 0) || rx + tx === 0) return;
    this.rx += rx;
    this.tx += tx;
    this.meter.update(this.counts());
  }

  counts(): { rx: number; tx: number } {
    return { rx: this.rx, tx: this.tx };
  }

  /** An exchange starts: the meter stays open until it ends. */
  begin(): void {
    this.inflight++;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }

  /** An exchange ended: with none left, the meter closes once idle. */
  end(): void {
    this.inflight = Math.max(0, this.inflight - 1);
    if (this.inflight || this.closed) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), idleMs());
    this.idle.unref?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.forget();
    this.meter.close(this.counts());
  }
}

/** How long a meter with nothing in flight stays open for the next request. */
function idleMs(): number {
  return Number(process.env.FOLDRUN_TRAFFIC_EXCHANGE_IDLE_MS) || 2 * CHECKPOINT_MS;
}

/** By lease token, then leg. In memory only: the token never leaves here. */
const meters = new Map<string, Map<Leg, ExchangeMeter>>();

/** The meter for a lease's exchanges on a leg; null when the lease has no
 *  receipt (an older runner sends no meter id, a browse job has no run). */
export function exchangeMeter(lease: { token: string; tenant: string; runId: string; meter?: string }, leg: Leg): ExchangeMeter | null {
  const have = meters.get(lease.token)?.get(leg);
  if (have && !have.isClosed) return have;
  const key = receiptKeyOf(lease);
  if (!key) return null;
  let byLeg = meters.get(lease.token);
  if (!byLeg) meters.set(lease.token, (byLeg = new Map()));
  let made!: ExchangeMeter;
  // The clock checkpoints a quiet tail too: read() is the running total.
  const relay = new RelayMeter(key, leg, () => made.counts());
  made = new ExchangeMeter(relay, () => {
    const m = meters.get(lease.token);
    if (m?.get(leg) === made) m.delete(leg);
    if (m && !m.size) meters.delete(lease.token);
  });
  byLeg.set(leg, made);
  return made;
}

/** A lease released here: its meters send their last bytes now. */
export function closeExchangesOf(token: string): void {
  for (const m of [...(meters.get(token)?.values() ?? [])]) m.close();
}

/** The proxy stopping: every meter sends what it has. */
export function closeAllExchanges(): void {
  for (const byLeg of [...meters.values()]) for (const m of [...byLeg.values()]) m.close();
}

/** For tests. */
export function openExchangeMetersForTest(): number {
  let n = 0;
  for (const byLeg of meters.values()) n += byLeg.size;
  return n;
}
