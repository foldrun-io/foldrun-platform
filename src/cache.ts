// Redis: only what can be rebuilt.
//
// The test for whether something belongs here (docs/paas-adr.md): if Redis is
// wiped, the platform gets slower and re-elects a worker, and loses no
// customer data. Rate-limit counters, leases, SSE fan-out, hot caches — yes.
// Runs, money, identity — never; those are Postgres, and the queue stays in
// the same database as the run records so a claim and a status write are one
// transaction. Adding Redis does not reopen that.
//
// OPTIONAL, like the database. With no FOLDRUN_REDIS_URL every function here
// degrades to a safe local answer rather than throwing — a laptop install has
// no Redis and must still refuse a brute-force attempt.
//
//   FOLDRUN_REDIS_URL   redis://host:6379

import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { Redis } from "ioredis";

let client: Redis | null = null;
let down = false;

export function cacheEnabled(): boolean {
  return Boolean(process.env.FOLDRUN_REDIS_URL);
}

export function cache(): Redis | null {
  if (!cacheEnabled()) return null;
  if (!client) {
    client = new Redis(process.env.FOLDRUN_REDIS_URL!, {
      // A request must never hang waiting for a cache. Failing fast and
      // falling back is the whole point of holding only rebuildable state.
      connectTimeout: 2_000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: false,
      reconnectOnError: reconnectOnFailover,
    });
    client.on("error", (err: Error) => {
      if (!down) opsError("cache.redis_unavailable", err);
      down = true;
    });
    client.on("ready", () => {
      if (down) opsLog("info", "cache.redis_back");
      down = false;
      everReady = true;
    });
  }
  return client;
}

/**
 * After a failover (ElastiCache: the primary endpoint's name moves to the
 * promoted replica) a connection still open to the old primary — a replica
 * now — answers writes with READONLY. Reconnect, which resolves the endpoint
 * again and lands on the new primary; the command itself fails, and its
 * caller falls back as for any Redis error (AWS's guidance for ElastiCache;
 * production engine Valkey, 10 Nov 2026). 1 = reconnect, do not resend.
 */
export function reconnectOnFailover(err: Error): boolean | 1 {
  return /^READONLY\b/.test(err.message) ? 1 : false;
}

let everReady = false;
let firstConnect: Promise<boolean> | null = null;

/**
 * The client, for a read or write that should not fail just because the
 * process has only now started. The first time, waits for the first
 * connection — at most `ms`, the connect timeout — and every caller in that
 * moment shares the one wait; then hands the client back whatever happened,
 * so a Redis that is really down still fails the command. After that first
 * wait, never waits again: an outage, at boot or later, fails fast, as
 * `cache()` does.
 *
 * FOL-134: the inbox's first render after every web pod start read the open
 * questions while the client was still connecting, and answered 500.
 */
export async function cacheClient(ms = 2_000): Promise<Redis | null> {
  const c = cache();
  if (!c) return null;
  if (!everReady && c.status !== "ready") await (firstConnect ??= cacheConnected(ms));
  return c;
}

// ------------------------------------------------------------- rate limiting
//
// The gap this closes was live and exploitable: /v1/auth/login had no limit
// at all, so a password could be guessed as fast as scrypt would answer.

/** In-process fallback, so a laptop with no Redis is still not a free oracle. */
const local = new Map<string, { n: number; resetAt: number }>();

export interface RateVerdict {
  allowed: boolean;
  remaining: number;
  /** Seconds until the window resets — what a Retry-After header wants. */
  retryAfter: number;
}

/**
 * Fixed-window counter. Chosen over a sliding log because the failure mode of
 * a fixed window — up to 2x the limit across a boundary — is irrelevant for
 * login attempts, and it costs one INCR instead of a sorted set per attempt.
 *
 * Fails OPEN if Redis is unreachable, and says so. A cache outage must not
 * lock every customer out of their own account; the in-process counter below
 * still holds the line for a single replica, which is the common case.
 */
export async function rateLimit(
  key: string,
  limit: number,
  windowSec: number,
): Promise<RateVerdict> {
  const c = cache();
  if (c) {
    try {
      const k = `rl:${key}`;
      const n = await c.incr(k);
      if (n === 1) await c.expire(k, windowSec);
      const ttl = n === 1 ? windowSec : await c.ttl(k);
      return {
        allowed: n <= limit,
        remaining: Math.max(0, limit - n),
        retryAfter: ttl > 0 ? ttl : windowSec,
      };
    } catch {
      // fall through to the local counter rather than refusing to serve
    }
  }

  const now = Date.now();
  const hit = local.get(key);
  if (!hit || hit.resetAt <= now) {
    local.set(key, { n: 1, resetAt: now + windowSec * 1000 });
    // Unbounded growth is the only way this map hurts; a sweep on write is
    // cheaper than a timer and runs exactly when entries are being added.
    if (local.size > 10_000) {
      for (const [k, v] of local) if (v.resetAt <= now) local.delete(k);
    }
    return { allowed: true, remaining: limit - 1, retryAfter: windowSec };
  }
  hit.n += 1;
  return {
    allowed: hit.n <= limit,
    remaining: Math.max(0, limit - hit.n),
    retryAfter: Math.ceil((hit.resetAt - now) / 1000),
  };
}

/**
 * Where a counter stands, without counting: would one more be allowed? For a
 * caller that must pass several limits at once and charge none of them when
 * any refuses — look at each, then count each. Two requests looking at the
 * same moment can both be let through the look; the count that follows
 * still refuses the one past the limit.
 */
export async function rateLimitPeek(key: string, limit: number, windowSec: number): Promise<RateVerdict> {
  const c = cache();
  if (c) {
    try {
      const k = `rl:${key}`;
      const n = Number((await c.get(k)) ?? 0);
      const ttl = n > 0 ? await c.ttl(k) : windowSec;
      return { allowed: n < limit, remaining: Math.max(0, limit - n), retryAfter: ttl > 0 ? ttl : windowSec };
    } catch {
      // fall through to the local counter
    }
  }
  const now = Date.now();
  const hit = local.get(key);
  if (!hit || hit.resetAt <= now) return { allowed: limit > 0, remaining: limit, retryAfter: windowSec };
  return { allowed: hit.n < limit, remaining: Math.max(0, limit - hit.n), retryAfter: Math.ceil((hit.resetAt - now) / 1000) };
}

/** Forget a key — called on a SUCCESSFUL login, so one good password does not
 *  leave someone throttled by their own earlier typos. */
export async function rateLimitReset(key: string): Promise<void> {
  local.delete(key);
  const c = cache();
  if (!c) return;
  try {
    await c.del(`rl:${key}`);
  } catch {
    // a counter that outlives its reset is a slow login, not a broken one
  }
}

/** True when Redis answers. For healthz, never to gate a request. */
export async function cacheReady(): Promise<boolean> {
  const c = cache();
  if (!c) return false;
  try {
    return (await c.ping()) === "PONG";
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------- leases
//
// A lease says "one process is doing this job". The file version had to read,
// decide, then write — three steps, so two workers could both read "stale" and
// both write. It papered over that with a staleness window and a comment
// admitting the worst case was one bounded double-claim during a handover.
//
// `SET key owner NX PX ttl` has no window: the server decides, once. And the
// expiry is free — a dead holder's lease simply stops existing, rather than
// sitting there until someone notices it has gone quiet.

export interface LeaseState {
  held: boolean;
  /** Who held it before us, when this call was a takeover. For the log line
   *  that turns a silent handover into a timestamped one. */
  tookOverFrom?: string;
}

/**
 * Wait, briefly, for the connection. The client never queues a command while
 * connecting (enableOfflineQueue: false), so the first one made right after
 * start fails — which a lease reads as "not held". A loop that ticks gets it
 * next tick; a one-shot at boot (the gallery sync) never would, and without
 * this it never ran. False when Redis is off or not up within `ms`.
 */
export async function cacheConnected(ms = 3_000): Promise<boolean> {
  const c = cache();
  if (!c) return false;
  if (c.status === "ready") return true;
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      c.off("ready", onReady);
      resolve(ok);
    };
    const onReady = () => done(true);
    const timer = setTimeout(() => done(false), ms);
    c.once("ready", onReady);
  });
}

/**
 * Claim the lease, or renew it if we already hold it.
 *
 * Renewal is a compare-and-PEXPIRE script: it extends only a lease this
 * owner still holds, and says so; a lapsed one is taken again by SET NX.
 */
export async function takeLease(key: string, owner: string, ttlMs: number): Promise<LeaseState> {
  const c = cache();
  if (!c) return { held: false };
  const k = `lease:${key}`;
  try {
    // Free? Take it.
    const taken = await c.set(k, owner, "PX", ttlMs, "NX");
    if (taken === "OK") return { held: true };

    // Ours? Extend it — the compare and the extend one operation (a script),
    // as releaseLease does: a GET then SET XX could, if the lease lapsed and
    // another owner took it between the two, write over the new owner
    // (Codex, FOL-686). 1: extended; 0: someone else's, or gone.
    const renewed = await c.eval(
      `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`,
      1,
      k,
      owner,
      String(ttlMs),
    );
    return { held: Number(renewed) === 1 };
  } catch {
    // Redis unreachable. Say NOT held rather than assuming: two workers both
    // deciding "I hold it" because the coordinator is down is the exact
    // failure a lease exists to prevent.
    return { held: false };
  }
}

/** Extend a lease only if this owner still holds it — never take a free
 *  one (FOL-686): a holder that has let go cannot win it back by renewing
 *  late. False when it is someone else's, gone, or Redis does not answer. */
export async function renewLease(key: string, owner: string, ttlMs: number): Promise<boolean> {
  const c = cache();
  if (!c) return false;
  try {
    const r = await c.eval(
      `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`,
      1,
      `lease:${key}`,
      owner,
      String(ttlMs),
    );
    return Number(r) === 1;
  } catch {
    return false;
  }
}

/** Who holds it, or null. For deciding whether a claim's owner is still
 *  alive — the value is the owner string takeLease stored. */
export async function leaseOwner(key: string): Promise<string | null | undefined> {
  const c = cache();
  if (!c) return undefined;
  try {
    return await c.get(`lease:${key}`);
  } catch {
    // Unreadable is not "nobody": a caller deciding "that worker is dead"
    // because Redis was down would hand back every live claim at once.
    return undefined;
  }
}

/** Is anyone holding it? For a probe — never takes it. */
export async function leaseHeld(key: string): Promise<boolean> {
  const c = cache();
  if (!c) return false;
  try {
    return (await c.exists(`lease:${key}`)) === 1;
  } catch {
    return false;
  }
}

/** Is anyone holding a lease under this prefix — `worker:` across every
 *  worker pod, say. A SCAN, not KEYS: the keyspace also carries rate-limit
 *  counters and SSE fan-out, and a probe must not stall the server. */
export async function anyLeaseHeld(prefix: string): Promise<boolean> {
  const c = cache();
  if (!c) return false;
  try {
    let cursor = "0";
    do {
      const [next, keys] = await c.scan(cursor, "MATCH", `lease:${prefix}*`, "COUNT", 100);
      if (keys.length) return true;
      cursor = next;
    } while (cursor !== "0");
    return false;
  } catch {
    return false;
  }
}

/**
 * Give it up, but only if it is still ours.
 *
 * A GET-then-DEL can delete a lease that expired between the two and was
 * already retaken by someone else — so the compare and the delete have to be
 * one operation, which on Redis means a script.
 */
export async function releaseLease(key: string, owner: string): Promise<void> {
  const c = cache();
  if (!c) return;
  try {
    await c.eval(
      `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`,
      1,
      `lease:${key}`,
      owner,
    );
  } catch {
    // It expires on its own; that is the point of PX.
  }
}

// One request costs 60,000 units. Each millisecond earns rpm units,
// retaining fractional requests even under a continuous stream of retries.
const buckets = new Map<string, { at: number; units: number }>();
let nextBucketSweep = 0;
export function resetTokenBucketsForTests(): number {
  const size = buckets.size;
  buckets.clear();
  nextBucketSweep = 0;
  return size;
}

const TAKE_TOKEN = `
  local time = redis.call('TIME')
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local rpm = tonumber(ARGV[1])
  local cap = rpm * 60000
  local prev = redis.call('HMGET', KEYS[1], 'at', 'units')
  local elapsed = math.max(0, now - (tonumber(prev[1]) or now))
  local units = math.min(cap, (tonumber(prev[2]) or cap) + elapsed * rpm)
  local allowed = units >= 60000
  if allowed then units = units - 60000 end
  redis.call('HSET', KEYS[1], 'at', now, 'units', units)
  redis.call('PEXPIRE', KEYS[1], 60000)
  return {allowed and 1 or 0, units}
`;

/** Direct model requests. One atomic refill and debit across pods, with
 * the same single-process fallback as rateLimit during a cache outage. */
export async function takeToken(tenant: string, rpm: number, now = Date.now()): Promise<RateVerdict & { resetMs: number }> {
  function verdict(allowed: boolean, units: number) {
    const resetMs = Math.ceil(Math.max(0, 60_000 - units) / rpm);
    return { allowed, remaining: Math.floor(units / 60_000), retryAfter: allowed ? 0 : Math.ceil(resetMs / 1000), resetMs };
  }
  const c = await cacheClient();
  if (c) {
    try {
      const [allowed, units] = await c.eval(TAKE_TOKEN, 1, `gworg-rpm:{${tenant}}`, rpm) as number[];
      return verdict(allowed === 1, units);
    } catch {
      // Use the local bucket until Redis recovers.
    }
  }
  if (buckets.size > 10_000 && now >= nextBucketSweep) {
    nextBucketSweep = now + 10_000;
    for (const [key, bucket] of buckets) if (bucket.at + 60_000 <= now) buckets.delete(key);
  }
  const prev = buckets.get(tenant);
  const cap = rpm * 60_000;
  let units = prev ? Math.min(cap, prev.units + Math.max(0, now - prev.at) * rpm) : cap;
  const allowed = units >= 60_000;
  if (allowed) units -= 60_000;
  buckets.set(tenant, { at: now, units });
  return verdict(allowed, units);
}
