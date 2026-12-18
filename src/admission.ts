// Admission per customer at the door (FOL-477, 28 Nov 2026).
//
// The outage that started this: one account's builds filled the database's
// connections and every other account's answers, sign-ins and run starts
// failed with it. The work that costs the database most — a deploy, a run
// start, a file upload — takes a PERMIT before it touches anything; the work
// that must always go through never asks for one.
//
//   take a permit      deploy, run start, uploads. Each door has its own
//                      limit per account (one account's burst fills its own
//                      permits, never another's), and all three share one
//                      install-wide cap. Over the account's limit: 429.
//                      Over the install's cap: 503. Both say when to come
//                      back (Retry-After) and nothing was started.
//   never asks         answering an agent's question, approving, stopping, a
//                      worker finishing a step (`reserved`). They are not
//                      counted against the permits, so a full house of
//                      deploys leaves room for them by construction; they are
//                      counted for the log, so the room can be watched.
//
// A permit is a member of a Valkey sorted set scored by its own expiry, one
// set per account and door and one for the install, taken by one script so
// two web pods never both take the last one. A permit that is never given
// back (a pod killed mid-request) lapses at its expiry, so a crash leaks
// nothing for longer than `admission.permit_seconds`.
//
// What lives here is rebuildable (docs/paas-adr.md): wipe Valkey and the
// platform admits everything for a moment. With no Valkey configured, or one
// that does not answer, the same limits hold per process — one pod's share,
// never an open door and never a locked one.
//
// Limits are console settings (settings.ts, group limits), read on each call:
// a change takes effect on the next request, without a deploy.
//
// A short line at the run-start door (9 Dec 2026, cloudhost's burst of 16
// starts at once): a start that finds its account's permits taken waits in
// a bounded line — at most `admission.run_start_waiting` per account, for at
// most `admission.wait_seconds` — and goes in, oldest first, as permits come
// back; only past that is it answered 429 (or 503) with Retry-After. It waits
// before it touches the database, so a waiting start holds no connection.
// The line is Valkey's (a sorted set per account, scored by each waiter's
// deadline); without Valkey a full door refuses at once, as before.
//
// An account's own door (11 Dec 2026, owner: "cloudhost is a special
// customer, we can remove any limits it has"): the operator's plan for an
// account may set `door` (OperatorPlan, the console's Lane and limits) — a
// number of run starts at once in place of the setting, or "off": no
// per-account limit at any door. The install's cap holds for every account,
// that one included. It is read from the snapshot of operator records every
// pod keeps (settings.ts accountDoor), never from the database per call, and
// a snapshot the store has not confirmed lately is no override: the settings.

import crypto from "node:crypto";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { cache } from "./cache.ts";
import { accountDoor, setting, type AccountDoor } from "./settings.ts";

/** The doors that take a permit. */
export type Door = "deploy" | "run_start" | "upload";
/** The calls that never do. */
export type Reserved = "answer" | "approve" | "stop" | "completion";

export const DOORS: Door[] = ["deploy", "run_start", "upload"];

const LIMIT_KEY: Record<Door, string> = {
  deploy: "admission.deploy_per_account",
  run_start: "admission.run_start_per_account",
  upload: "admission.upload_per_account",
};

/** Why a request was turned away: its account is at its own limit (429), or
 *  the whole install is at its cap (503). Carries what the API answers with. */
export class Busy extends Error {
  status: 429 | 503;
  code: "busy_account" | "busy_install";
  retryAfter: number;
  limit: number;
  door: Door;
  constructor(door: Door, scope: "account" | "install", limit: number, retryAfter: number) {
    const what = door === "run_start" ? "starting runs" : door === "deploy" ? "deploys" : "uploads";
    super(
      scope === "account"
        ? `this organization already has ${limit} ${what} in progress, its limit — nothing was started. Try again in ${retryAfter} s`
        : `foldrun is busy with ${what} right now — nothing was started. Try again in ${retryAfter} s`,
    );
    this.name = "Busy";
    this.status = scope === "account" ? 429 : 503;
    this.code = scope === "account" ? "busy_account" : "busy_install";
    this.retryAfter = retryAfter;
    this.limit = limit;
    this.door = door;
  }
}

export interface Permit {
  /** Give the permit back. Safe to call twice. */
  release(): Promise<void>;
}

const NO_PERMIT: Permit = { release: async () => undefined };

/** Taken in one step, so two pods never both take the last one. KEYS: the
 *  account's set, the install's set. ARGV: now, ttl (ms), account limit,
 *  install cap (0 = none), permit id. Answers 0 (taken), 1 (account full) or
 *  2 (install full). */
const TAKE = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
local acct = tonumber(ARGV[3])
local cap = tonumber(ARGV[4])
if acct > 0 and redis.call('ZCARD', KEYS[1]) >= acct then return 1 end
if cap > 0 and redis.call('ZCARD', KEYS[2]) >= cap then return 2 end
local expiry = tonumber(ARGV[1]) + tonumber(ARGV[2])
redis.call('ZADD', KEYS[1], expiry, ARGV[5])
redis.call('ZADD', KEYS[2], expiry, ARGV[5])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 2)
redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[2]) * 2)
return 0
`;

/** TAKE for a start that may wait in the account's line. KEYS: the account's
 *  set, the install's set, the account's line (scored by arrival), the line's
 *  deadlines (scored by deadline), the line's arrival counter. ARGV: now (the
 *  caller's clock, for the permit sets TAKE shares), ttl (ms), account limit,
 *  install cap (0 = none), permit id, the wait (ms), the line's length
 *  (0 = no line), 1 on the caller's first look.
 *  Answers 0 (taken), 3 or 4 (standing in the line: the account, or the
 *  install, is what is full) or 1 or 2 as TAKE does (refused: the line is
 *  full, or the wait is over). One script per look, so a grant and a
 *  waiter's leaving can never both happen to one waiter.
 *  - Oldest first, by an arrival count that only grows (Codex r1 #5, r2 #3):
 *    a waiter goes in only when fewer stand ahead of it than there is room,
 *    at the account and at the install (r1 #6).
 *  - The wait is measured on Valkey's clock alone (TIME): its deadline is set
 *    there on the first look and read there after, so a look that sat in a
 *    queue is judged when it runs (r2 #2) and no pod's clock skew shortens
 *    it (r3 #2). A later look that is no longer in the line has waited its
 *    time: refused, never granted.
 *  - A look whose answer was lost (the client resends it on reconnect) finds
 *    its own permit and answers 0 again, never queues behind itself (r1 #3). */
const TAKE_OR_WAIT = `
local t = redis.call('TIME')
local vnow = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local now = tonumber(ARGV[1])
local id = ARGV[5]
-- A replay of a granted look: its permit still in both sets (another
-- organization's cleanup may have taken it from the install's: then it is gone, r5 #1).
if redis.call('ZSCORE', KEYS[1], id) and (tonumber(ARGV[4]) <= 0 or redis.call('ZSCORE', KEYS[2], id)) then return 0 end
redis.call('ZREM', KEYS[1], id)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
local gone = redis.call('ZRANGEBYSCORE', KEYS[4], '-inf', '(' .. vnow)
for _, m in ipairs(gone) do
  redis.call('ZREM', KEYS[3], m)
  redis.call('ZREM', KEYS[4], m)
end
local acct = tonumber(ARGV[3])
local cap = tonumber(ARGV[4])
local wait = tonumber(ARGV[6])
local line = tonumber(ARGV[7])
local first = ARGV[8] == '1'
local big = 1000000000
local freeAcct = big
if acct > 0 then freeAcct = acct - redis.call('ZCARD', KEYS[1]) end
local freeCap = big
if cap > 0 then freeCap = cap - redis.call('ZCARD', KEYS[2]) end
local rank = redis.call('ZRANK', KEYS[3], id)
if not rank and not first then
  -- Its wait is over (it left the line at its deadline): what held it, by room alone.
  if acct <= 0 or (freeAcct > 0 and freeCap <= 0) then return 2 end
  return 1
end
local ahead = rank
if not ahead then ahead = redis.call('ZCARD', KEYS[3]) end
local scope = 1
if ahead < freeAcct and ahead >= freeCap then scope = 2 end
if ahead < freeAcct and ahead < freeCap then
  local expiry = now + tonumber(ARGV[2])
  redis.call('ZREM', KEYS[3], id)
  redis.call('ZREM', KEYS[4], id)
  redis.call('ZADD', KEYS[1], expiry, id)
  redis.call('ZADD', KEYS[2], expiry, id)
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) * 2)
  redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[2]) * 2)
  return 0
end
if not rank then
  if line <= 0 or wait <= 0 or redis.call('ZCARD', KEYS[3]) >= line then return scope end
  redis.call('ZADD', KEYS[3], redis.call('INCR', KEYS[5]), id)
  redis.call('ZADD', KEYS[4], vnow + wait, id)
  redis.call('PEXPIRE', KEYS[3], 60000)
  redis.call('PEXPIRE', KEYS[4], 60000)
  redis.call('PEXPIRE', KEYS[5], 60000)
end
return scope + 2
`;

/** The same limits without Valkey: permits held by this process, by expiry. */
const held = new Map<string, Map<string, number>>();
const INSTALL = "install";

function live(set: string, now: number): Map<string, number> {
  let m = held.get(set);
  if (!m) held.set(set, (m = new Map()));
  for (const [id, until] of m) if (until <= now) m.delete(id);
  return m;
}

function takeLocal(account: string, limit: number, cap: number, ttlMs: number, id: string): 0 | 1 | 2 {
  const now = Date.now();
  const mine = live(account, now);
  const all = live(INSTALL, now);
  if (limit > 0 && mine.size >= limit) return 1;
  if (cap > 0 && all.size >= cap) return 2;
  mine.set(id, now + ttlMs);
  all.set(id, now + ttlMs);
  return 0;
}

const num = (key: string, fallback: number): number => {
  const v = setting(key);
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
};

/** The account's limit at `door` (0 = none): its own door if its operator
 *  plan sets one (accountDoor: "off" lifts every door, a number is its run
 *  starts at once), else the install's setting. */
export function accountLimit(door: Door, tenant: string, own: AccountDoor | null = accountDoor(tenant)): number {
  if (own === "off") return 0;
  if (door === "run_start" && typeof own === "number") return own;
  return num(LIMIT_KEY[door], 0);
}

const setKey = (tenant: string, door: Door) => `adm:${door}:${tenant}`;
const lineKey = (tenant: string, door: Door) => `adm:${door}:${tenant}:line`;
const lineSeqKey = (tenant: string, door: Door) => `adm:${door}:${tenant}:line:seq`;
const lineDueKey = (tenant: string, door: Door) => `adm:${door}:${tenant}:line:due`;

/** The doors whose full house is a short line before a refusal: a run start
 *  (a burst of starts is one program's, and each start is short). */
const LINE_KEY: Partial<Record<Door, string>> = { run_start: "admission.run_start_waiting" };

/** Between two looks at the line: short at first, then less often. */
const LOOK_MS = [25, 50, 100, 150, 200];
const installKey = () => `adm:install`;

/**
 * Take a permit for `door` on behalf of `tenant`, or throw Busy. The caller
 * gives it back (`release`) when the work is done, success or not — use
 * `admitted` so that is never forgotten. `admission.enabled` off: no permit
 * is ever refused.
 */
export async function admit(door: Door, tenant: string): Promise<Permit> {
  if (setting("admission.enabled") === false) return NO_PERMIT;
  // One read of the account's door for both decisions below (Codex).
  const own = accountDoor(tenant);
  const limit = accountLimit(door, tenant, own);
  const cap = num("admission.install_cap", 0);
  // An account whose own door lifts its limit still takes (and counts) its
  // permits: when the door comes back, or the snapshot goes stale, what it
  // already has in progress counts against the limit (Codex).
  if (limit <= 0 && cap <= 0 && own !== "off") return NO_PERMIT;
  const retryAfter = Math.max(1, Math.round(num("admission.retry_after_seconds", 3)));
  const ttlMs = Math.max(5, num("admission.permit_seconds", 120)) * 1000;
  const id = crypto.randomUUID();
  const acctKey = setKey(tenant, door);

  let verdict: 0 | 1 | 2 | null = null;
  const c = cache();
  const line = LINE_KEY[door] ? Math.max(0, Math.round(num(LINE_KEY[door]!, 0))) : 0;
  const waitMs = Math.max(0, num("admission.wait_seconds", 0)) * 1000;
  // Only counted (a lifted door, no install cap): nothing can refuse it, so no
  // line — a Valkey that stops answering mid-wait must not turn it away (Codex).
  const countOnly = limit <= 0 && cap <= 0;
  // The account limit each decision was made with, for the refusal's words.
  const seen = { limit };
  if (c && line > 0 && waitMs > 0 && !countOnly) {
    // The account's limit is read again on every look: a door put back, or a
    // snapshot gone stale, while a start waits holds it (Codex).
    verdict = await takeOrWait(c, door, tenant, acctKey, () => accountLimit(door, tenant), seen, cap, ttlMs, id, line, waitMs);
  } else if (c) {
    try {
      const take = c.eval(TAKE, 2, acctKey, installKey(), String(Date.now()), String(ttlMs), String(limit), String(cap), id);
      // Only counted, it is bounded: a Valkey that takes the call and never
      // answers must not hold a start nothing can refuse (Codex). Given up,
      // it is counted here, and the permit lapses there if it landed.
      verdict = Number(await (countOnly ? within(1_000, take) : take)) as 0 | 1 | 2;
    } catch {
      // Valkey did not answer: this process's own count, below.
    }
  }
  // Counted here, with the limit as it stands now (a door put back while
  // Valkey failed holds it, Codex).
  if (verdict === null) verdict = takeLocal(acctKey, (seen.limit = accountLimit(door, tenant)), cap, ttlMs, id);

  if (verdict !== 0) {
    const scope = verdict === 1 ? "account" : "install";
    const hit = scope === "account" ? seen.limit : cap;
    noteRefused(door, scope, tenant, hit);
    throw new Busy(door, scope, hit, retryAfter);
  }

  let given = false;
  return {
    async release() {
      if (given) return;
      given = true;
      held.get(acctKey)?.delete(id);
      held.get(INSTALL)?.delete(id);
      const r = cache();
      if (!r) return;
      try {
        // Bounded: a Valkey that stops answering must not hold the request
        // after its work is done (Codex); the permit lapses at its expiry.
        await within(1_000, r.multi().zrem(acctKey, id).zrem(installKey(), id).exec());
      } catch {
        // The permit lapses at its expiry; a failed release is a short wait.
      }
      // A waiter in this process looks again now, not at its next look.
      wake();
    },
  };
}

/** This process's waiters, woken when one of its permits comes back. */
const sleepers = new Set<() => void>();
function wake(): void {
  for (const w of [...sleepers]) w();
}
function nap(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      sleepers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    sleepers.add(done);
  });
}

/** For tests: the line's script, to replay a look as a reconnecting client would. */
export const TAKE_OR_WAIT_FOR_TESTS = TAKE_OR_WAIT;

class LookTimeout extends Error {}
/** `p`, or a LookTimeout after `ms`. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new LookTimeout("no answer from Valkey")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waiters standing in a line now, across this process (the gauge, tests). */
let standing = 0;
/** For tests: how many starts are waiting in this process's lines. */
export function waitingHere(): number {
  return standing;
}

/** Take a permit, or wait for one in the account's line until `waitMs` has
 *  passed. Null: Valkey did not answer (the caller counts locally: a full
 *  door then refuses at once). Each look is one script call, which grants,
 *  keeps waiting or ends the wait — exactly one of them. */
async function takeOrWait(
  c: NonNullable<ReturnType<typeof cache>>,
  door: Door,
  tenant: string,
  acctKey: string,
  limitOf: () => number,
  /** The limit of the last look Valkey answered: what a refusal names. */
  seen: { limit: number },
  cap: number,
  ttlMs: number,
  id: string,
  line: number,
  waitMs: number,
): Promise<0 | 1 | 2 | null> {
  // The wait is Valkey's (the script's deadline); this one is the caller's
  // backstop for a Valkey that stops answering or whose clock runs slow.
  const deadline = Date.now() + waitMs;
  const lk = lineKey(tenant, door);
  let waited = false;
  // Until Valkey says which, what is configured to hold it (Codex r4 #2).
  let holdBy: 1 | 2 = seen.limit > 0 ? 1 : 2;
  try {
    for (let look = 0; ; look++) {
      let v: number;
      try {
        // A look that gets no answer is given up at the deadline (and a
        // second more), never waited on past it (Codex r1 #4).
        if (look > 0 && Date.now() > deadline + 1_000) throw new LookTimeout("the line outlived its wait");
        const lim = limitOf();
        v = Number(await within(Math.max(0, deadline - Date.now()) + 1_000, c.eval(TAKE_OR_WAIT, 5, acctKey, installKey(), lk, lineDueKey(tenant, door), lineSeqKey(tenant, door), String(Date.now()), String(ttlMs), String(lim), String(cap), id, String(waitMs), String(line), look === 0 ? "1" : "0")));
        seen.limit = lim;
      } catch (err) {
        // Out of the line and out of the sets — a grant whose answer never
        // came back is let go here, not held until its expiry (best effort).
        // Bounded too: a connection that answers nothing does not hold the request (r2 #1).
        await within(500, c.multi().zrem(lk, id).zrem(lineDueKey(tenant, door), id).zrem(acctKey, id).zrem(installKey(), id).exec()).catch(() => undefined);
        // Valkey stopped answering mid-wait: refused as what it was waiting
        // for (r3 #4); refused before it waited, the caller counts locally
        // as it always did.
        // Nothing can refuse it any more (its door lifted while it waited,
        // no install cap): counted by the caller, never refused (Codex).
        if (limitOf() <= 0 && cap <= 0) return null;
        if (err instanceof LookTimeout || waited) return holdBy;
        return null;
      }
      // "The install" with no install cap is a waiter whose account limit was
      // lifted as its wait ended: nothing refuses it now, so the caller
      // counts it with the limit as it stands (Codex).
      if (v === 2 && cap <= 0) {
        // Taken in Valkey, where every pod counts it; counted here only if
        // Valkey does not answer (Codex).
        const lim = limitOf();
        // The limit came back before this second look: the wait is over, refused as the account (Codex).
        if (lim > 0) {
          seen.limit = lim;
          return 1;
        }
        try {
          const got = Number(await within(1_000, c.eval(TAKE, 2, acctKey, installKey(), String(Date.now()), String(ttlMs), String(lim), String(cap), id))) as 0 | 1 | 2;
          seen.limit = lim;
          return got;
        } catch {
          return null;
        }
      }
      if (v === 0 || v === 1 || v === 2) return v as 0 | 1 | 2;
      holdBy = v === 4 ? 2 : 1;
      if (!waited) {
        waited = true;
        standing += 1;
      }
      // Still in the line: look again, sooner after a permit comes back here;
      // never in a tight loop when Valkey's clock says the wait is not over yet.
      await nap(Math.max(LOOK_MS[0], Math.min(LOOK_MS[Math.min(look, LOOK_MS.length - 1)], deadline - Date.now())));
    }
  } finally {
    if (waited) standing -= 1;
  }
}

/** Run `work` holding a permit for `door`; the permit goes back however it ends. */
export async function admitted<T>(door: Door, tenant: string, work: () => Promise<T>): Promise<T> {
  const permit = await admit(door, tenant);
  try {
    return await work();
  } finally {
    await permit.release();
  }
}

const reservedSeen: Record<Reserved, number> = { answer: 0, approve: 0, stop: 0, completion: 0 };

/**
 * The calls that must always go through. Never refused, never counted against
 * a permit; counted, so what the reserved room carries can be read off the
 * log line `admission.reserved` (every hundredth call of a kind).
 */
export function reserved(kind: Reserved): void {
  reservedSeen[kind] += 1;
  if (reservedSeen[kind] % 100 === 1) opsLog("info", "admission.reserved", { kind, total: reservedSeen[kind] });
}

const refusedSeen = new Map<string, number>();

/** One line for the first refusal of an account at a door and one for every
 *  25th after it, so a burst answers thousands of requests and writes a few
 *  lines. `count` is the limit that was hit, `op` the door, `reason` whose. */
function noteRefused(door: Door, scope: "account" | "install", tenant: string, limit: number): void {
  const k = `${door}:${scope}:${tenant}`;
  const n = (refusedSeen.get(k) ?? 0) + 1;
  if (refusedSeen.size > 5_000) refusedSeen.clear();
  refusedSeen.set(k, n);
  if (n % 25 === 1) opsLog("warn", "admission.refused", { op: door, reason: scope, tenant, count: limit, total: n });
}

/** Permits held right now, for the door's gauge and the tests. */
export async function holding(door: Door, tenant: string): Promise<number> {
  const c = cache();
  if (c) {
    try {
      await c.zremrangebyscore(setKey(tenant, door), "-inf", Date.now());
      return await c.zcard(setKey(tenant, door));
    } catch {
      // fall through to this process's count
    }
  }
  return live(setKey(tenant, door), Date.now()).size;
}

/** Forget this process's own permits (tests). */
export function resetLocalAdmission(): void {
  held.clear();
}
