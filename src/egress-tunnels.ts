// The forward door's open connections, by the lease that opened them
// (FOL-110 phase 3, foldrun-docs/proposals/browse-egress.md).
//
// A CONNECT is checked once, when it opens: the lease is looked up and the
// site held to the step's `network:` list. A tunnel then carries bytes for
// as long as both ends keep it — and a browser keeps its connections, so a
// tunnel could outlive the step that opened it, carrying traffic under a
// lease that no longer exists. Every tunnel and intercepted connection is
// tracked here under its lease token, and a sweep closes the ones whose
// lease has ended. A store that cannot answer closes nothing: an outage of
// the lease store is not the end of a lease.

import type net from "node:net";

const open = new Map<string, Set<net.Socket>>();
/** Leases released on this process, for a while: a CONNECT that passed its
 *  lease check before the release but registers after it is closed at once,
 *  not left to the next sweep (Codex). */
const released = new Map<string, number>();
const RELEASED_MS = 10 * 60_000;
/** Connections past their lease check and not yet registered, by token: a
 *  released token is remembered while any is still opening, however long
 *  it takes (Codex). */
const opening = new Map<string, number>();

/** A connection under `token` has passed its lease check and is opening;
 *  call the result once it is registered or has failed. */
export function connectOpening(token: string): () => void {
  opening.set(token, (opening.get(token) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (opening.get(token) ?? 1) - 1;
    if (n > 0) opening.set(token, n);
    else opening.delete(token);
  };
}

/** What a connection does before it is closed by its lease's release: its
 *  traffic meter sends its last checkpoint now, not ticks later. */
const finishers = new WeakMap<net.Socket, () => void>();

/** Hold `socket` under the lease `token` until it closes. */
export function trackTunnel(token: string, socket: net.Socket, finish?: () => void): boolean {
  if (finish) finishers.set(socket, finish);
  // Already closed: its close event has fired, so it would never leave the books.
  if (socket.destroyed) {
    try {
      finish?.();
    } catch {
      // gone anyway
    }
    return false;
  }
  if (released.has(token)) {
    try {
      finish?.();
    } catch {
      // closed anyway
    }
    socket.destroy();
    return false;
  }
  let set = open.get(token);
  if (!set) open.set(token, (set = new Set()));
  set.add(socket);
  socket.once("close", () => {
    const s = open.get(token);
    if (!s) return;
    s.delete(socket);
    if (!s.size) open.delete(token);
  });
  return true;
}

/** How many connections are open under `token` (tests, and the sweep's count). */
export function tunnelsOpen(token?: string): number {
  if (token !== undefined) return open.get(token)?.size ?? 0;
  let n = 0;
  for (const s of open.values()) n += s.size;
  return n;
}

/**
 * Close every connection whose lease has ended. `alive` answers for one
 * token: true, false, or throws when the store cannot say — then that
 * lease's connections are left alone. Returns how many were closed.
 */
export async function closeEndedTunnels(alive: (token: string) => Promise<boolean>): Promise<number> {
  let closed = 0;
  for (const [token, set] of [...open]) {
    let live: boolean;
    try {
      live = await alive(token);
    } catch {
      continue;
    }
    if (live) continue;
    for (const s of [...set]) {
      s.destroy();
      closed++;
    }
    open.delete(token);
  }
  return closed;
}

/** Close this replica's connections under `token` now: its lease was
 *  released here, so their last bytes reach the receipt before the runner
 *  reads it (traffic-receipts.ts), not at the next sweep. */
export function closeTunnelsOf(token: string): number {
  const now = Date.now();
  released.delete(token); // to the end, so the map stays in time order
  released.set(token, now);
  for (const [t, at] of released) {
    if (now - at <= RELEASED_MS) break; // inserted in time order; deleting the current entry is safe
    if (!opening.has(t)) released.delete(t);
  }
  const set = open.get(token);
  if (!set) return 0;
  for (const s of [...set]) {
    try {
      finishers.get(s)?.();
    } catch {
      // a meter that cannot finish does not keep the connection open
    }
    s.destroy();
  }
  open.delete(token);
  return set.size;
}

/** Close every tracked connection: the proxy is stopping, or its drain ran
 *  out of time. An http server's closeAllConnections() does not reach a
 *  CONNECT socket — once upgraded it is no longer the server's — so these
 *  would otherwise outlive the process's own wish to stop. */
export function closeAllTunnels(): number {
  let closed = 0;
  for (const set of open.values()) {
    for (const s of set) {
      s.destroy();
      closed++;
    }
  }
  open.clear();
  return closed;
}

/** How often the sweep runs: FOLDRUN_EGRESS_TUNNEL_SWEEP_MS, 30 s by default. */
export const tunnelSweepMs = () => Number(process.env.FOLDRUN_EGRESS_TUNNEL_SWEEP_MS) || 30_000;
