// Traffic receipts for the proxy's request paths (traffic plan, slice 2):
// forward() — plain HTTP, the credentialed /e/ door, intercepted HTTPS — and
// WebSocket upgrades. A connection there is pooled and may carry several
// leases' requests, so each exchange is counted on its own and added to one
// meter per lease and leg on this process (never a meter per request: a
// page load is hundreds of them, and each meter is a field in the receipt).
//
// The unit is the exchange's HTTP bytes, normalised: each head as HTTP/1.1
// writes it (Host included), each body as it was encoded on the way
// (compressed when the site compressed it, never decoded), no transfer
// framing. The same number whether the connection spoke HTTP/1.1 or
// HTTP/2, chunked or not. TLS framing and the handshake belong to a pooled
// connection, not an exchange, and are not counted here; an unread CONNECT
// tunnel counts them (its socket is the exchange). A request's bytes count
// once the site starts its answer: one refused before that sent nothing.
// Written down in foldrun-infra docs/traffic-billing-plan.md.
//
// A meter closes when its lease is released on this process
// (closeExchangesOf: at once with nothing in flight, else when the last
// exchange ends, within releaseMs()), or once idle with nothing in flight; it checkpoints on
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
  /** Released: closes when the last exchange ends. */
  private releasing: NodeJS.Timeout | null = null;
  private readonly meter: RelayMeter;
  private readonly forget: () => void;
  /** Resolves when it closes. */
  readonly closedNow: Promise<void>;
  private onClosed!: () => void;

  constructor(meter: RelayMeter, forget: () => void) {
    this.meter = meter;
    this.forget = forget;
    this.closedNow = new Promise<void>((r) => (this.onClosed = r));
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
    if (this.releasing) return this.close();
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), idleMs());
    this.idle.unref?.();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** The lease is released: close now with nothing in flight, else when the
   *  last exchange ends — its tail counted — or at releaseMs() at the latest. */
  release(): void {
    if (this.closed || this.releasing) return;
    if (!this.inflight) return this.close();
    this.releasing = setTimeout(() => this.close(), releaseMs());
    this.releasing.unref?.();
  }

  /** Resolves once what it counted has landed, or the meter gave up. */
  landed(): Promise<void> {
    return this.meter.landed().done;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (this.releasing) clearTimeout(this.releasing);
    this.releasing = null;
    this.forget();
    this.meter.close(this.counts());
    // Listed until its last checkpoint lands, so a drain waits for it (Codex).
    closing.add(this);
    void this.landed().finally(() => closing.delete(this));
    this.onClosed();
  }
}

/** How long a released meter waits for its exchanges in flight. */
function releaseMs(): number {
  return Number(process.env.FOLDRUN_TRAFFIC_RELEASE_MS) || 60_000;
}

/** How long a meter with nothing in flight stays open for the next request. */
function idleMs(): number {
  return Number(process.env.FOLDRUN_TRAFFIC_EXCHANGE_IDLE_MS) || 2 * CHECKPOINT_MS;
}

/** By lease token, then leg. In memory only: the token never leaves here. */
const meters = new Map<string, Map<Leg, ExchangeMeter>>();
/** Closed, their last checkpoint not landed yet. */
const closing = new Set<ExchangeMeter>();
/** Released, waiting for exchanges in flight; by lease token. */
const released = new Map<string, Set<ExchangeMeter>>();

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

/** A lease released here: its meters send their last bytes once the
 *  exchanges in flight have ended (Codex: a release must not drop a
 *  response still streaming). */
export function closeExchangesOf(token: string): void {
  for (const m of [...(meters.get(token)?.values() ?? [])]) {
    m.release();
    if (m.isClosed) continue;
    let set = released.get(token);
    if (!set) released.set(token, (set = new Set()));
    set.add(m);
    void m.closedNow.then(() => {
      set!.delete(m);
      if (!set!.size && released.get(token) === set) released.delete(token);
    });
  }
}

/** Requests of a lease being handled here, from their start (before any
 *  meter exists for them): by lease token. */
const pending = new Map<string, Set<Promise<void>>>();

/** A request of the lease starts here; call what this returns when it is
 *  done, however it ends. */
export function exchangePending(token: string): () => void {
  let set = pending.get(token);
  if (!set) pending.set(token, (set = new Set()));
  let done!: () => void;
  const p = new Promise<void>((r) => (done = r));
  set.add(p);
  return () => {
    done();
    set!.delete(p);
    if (!set!.size && pending.get(token) === set) pending.delete(token);
  };
}

/** A read after the release: waits, at most `ms`, for the lease's requests
 *  still being handled here (a request preparing at the release registers
 *  its meter late), then for its released meters to close and land, so the
 *  receipt the runner reads is whole (Codex). Nothing here: at once. */
export async function exchangesSettled(token: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  const within = async (p: Promise<unknown>) => {
    let t: NodeJS.Timeout | undefined;
    await Promise.race([p, new Promise<void>((r) => (t = setTimeout(r, Math.max(0, until - Date.now()))))]);
    clearTimeout(t);
  };
  const inFlight = pending.get(token);
  if (inFlight?.size) await within(Promise.all([...inFlight]));
  // A meter one of them registered after the release is released now.
  closeExchangesOf(token);
  const set = released.get(token);
  if (set?.size) await within(Promise.all([...set].map((m) => m.closedNow.then(() => m.landed()))));
}

/** The proxy stopping: every meter sends what it has. */
export function closeAllExchanges(): void {
  for (const byLeg of [...meters.values()]) for (const m of [...byLeg.values()]) m.close();
}

/** The proxy exiting: every meter closes, and this resolves once their last
 *  checkpoints landed, or after `ms` (Codex: an exit must not drop them). */
export async function flushAllExchanges(ms: number): Promise<void> {
  const open = [...meters.values()].flatMap((byLeg) => [...byLeg.values()]);
  for (const m of open) m.close();
  const all = [...new Set([...open, ...closing])];
  let t: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(all.map((m) => m.landed())), new Promise<void>((r) => (t = setTimeout(r, ms)))]);
  clearTimeout(t);
}

/** For tests. */
export function openExchangeMetersForTest(): number {
  let n = 0;
  for (const byLeg of meters.values()) n += byLeg.size;
  return n;
}
