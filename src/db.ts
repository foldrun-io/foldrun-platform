// Postgres: the record store.
//
// The rule this file exists to hold (docs/paas-adr.md): markdown for what
// people author, Postgres for what the system accumulates. Workspaces, agents
// and flows stay files — they are the product. Runs, money, jobs, identity and
// audit are records: they need transactions, indexes and concurrent writers,
// and every symptom that pushed us here was one of those three missing.
//
// OPTIONAL BY DESIGN. With no FOLDRUN_DATABASE_URL the platform runs exactly
// as it did — files only. That is what a self-hoster on a laptop gets, and it
// is also the rollback: unset the variable and the file paths are still there.
// So every caller must handle `null` rather than assume a pool.
//
//   FOLDRUN_DATABASE_URL       postgres://user@host:5432/db
//   FOLDRUN_DATABASE_PASSWORD  kept separate so the URL can be a plain value
//                              in a manifest while the password comes from a
//                              secret — a URL with credentials inline leaks
//                              into every log line that prints its config.
//   FOLDRUN_DATABASE_DIRECT_URL  optional (FOL-478). When FOLDRUN_DATABASE_URL
//                              points at a transaction-mode pooler (PgBouncer),
//                              this is the database itself, for what needs ONE
//                              connection held across statements: LISTEN, a
//                              session advisory lock, migrations, the records
//                              bridge and its cancel by backend pid. Unset: the
//                              same URL, as before. Same user and password.
//
// Behind a transaction pooler a connection is lent for one transaction, so
// nothing may rely on session state: no `SET x` (use `SET LOCAL x` inside a
// transaction), no startup parameter such as statement_timeout, no session
// advisory lock (pg_advisory_xact_lock is fine). Whatever needs one of those
// takes a direct connection: directConnectionConfig() / withDirectClient().
//
// Direct connections per process are fixed, never one per caller (FOL-478):
// LISTEN 1, the records sync bridge's pool (pg-sync.ts, FOLDRUN_RECORDS_POOL,
// default 2), every named lock on one lock connection, and at most one cancel
// at a time. A migration's client exists only at boot, before LISTEN starts.
// The async records READ pool (records-pg.ts) is POOLED, not direct — it goes
// through FOLDRUN_DATABASE_URL (the pooler when one is in front) and is sized
// by FOLDRUN_RECORDS_READ_POOL (falling back to FOLDRUN_RECORDS_POOL, then 4),
// so the hot read path is sized apart from the direct sync bridge.

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client, Pool, type ClientConfig, type PoolClient } from "pg";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema.ts";

let pool: Pool | null = null;
let ormInstance: NodePgDatabase<typeof schema> | null = null;

/** A handle a query can run on: the database, or a transaction inside it.
 *  Every db module takes one of these as its optional last argument, so a
 *  caller that has opened a transaction can run the same function inside
 *  it and a caller that has not gets the pool. */
export type Db = NodePgDatabase<typeof schema> | Parameters<Parameters<NodePgDatabase<typeof schema>["transaction"]>[0]>[0];

export { schema };

export function databaseEnabled(): boolean {
  return Boolean(process.env.FOLDRUN_DATABASE_URL);
}

/** An error that says "the database could not be reached or is full right
 *  now", as opposed to "the database answered and refused": too many
 *  connections (53300), starting up or shutting down (57P01-57P03), a
 *  connection that would not open or was cut. The pg driver puts the SQLSTATE
 *  in `code`; a socket failure puts the errno there; the pool's own timeout
 *  has only a message. A migration that failed in SQL is wrapped by migrate()
 *  with neither, so it stays fatal. */
export function transientDatabaseError(err: unknown): boolean {
  return transientReason(err) !== null;
}

/** Why an error counts as transient, for the boot log (`reason`): the pooler
 *  (PgBouncer says "pooler error: server login has been failing, cached
 *  error: ..." while Postgres restarts, and query_wait_timeout while it has
 *  no server connection to give), the migration lock (another replica holds
 *  it longer than FOLDRUN_MIGRATION_LOCK_WAIT_MS), a full database, or a
 *  connection that would not open. null: not about reaching the database. */
export function transientReason(err: unknown): "pooler" | "lock_wait" | "database_full" | "connect" | null {
  // The error, or one it wraps: drizzle throws DrizzleQueryError ("Failed
  // query: ...", no code) with the driver's error as its cause, so a pooler
  // refusal under a query was read as fatal (11 Dec 2026: worker.boot_failed
  // 08P01 from recoverQueue, once per worker).
  for (let e = err, depth = 0; e && typeof e === "object" && depth <= 4; e = (e as { cause?: unknown }).cause, depth++) {
    const reason = ownTransientReason(e);
    if (reason) return reason;
  }
  return null;
}

function ownTransientReason(err: unknown): "pooler" | "lock_wait" | "database_full" | "connect" | null {
  const e = err as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : "";
  if (/pooler error|server login has been failing|query_wait_timeout|no more connections allowed|server conn crashed|server terminated|pgbouncer cannot connect to server/i.test(message)) return "pooler";
  if (code === "55P03" || /canceling statement due to lock timeout/i.test(message)) return "lock_wait";
  if (code === "53300" || /too many (clients|connections)/i.test(message)) return "database_full";
  if (["57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ENOTFOUND", "EAI_AGAIN"].includes(code)) return "connect";
  if (/timeout exceeded when trying to connect|timeout expired|connection timeout|connection terminated|client has encountered a connection error|terminating connection due to administrator command|query read timeout|the database system is (starting up|shutting down)/i.test(message)) return "connect";
  return null;
}

/** Where the database is for the pools: the pooler when there is one. */
export function connectionConfig(): ClientConfig {
  return configOf(process.env.FOLDRUN_DATABASE_URL!);
}

/** The database itself, for a connection that must be one connection for as
 *  long as it is held (see the header). The same as connectionConfig() when
 *  no FOLDRUN_DATABASE_DIRECT_URL is set. */
export function directConnectionConfig(): ClientConfig {
  return configOf(process.env.FOLDRUN_DATABASE_DIRECT_URL || process.env.FOLDRUN_DATABASE_URL!);
}

/** Why FOLDRUN_DATABASE_URL looks like a connection pooler while no
 *  FOLDRUN_DATABASE_DIRECT_URL is set, or null. A pooler in transaction mode
 *  never delivers LISTEN and lends the connection away between statements, so
 *  without a direct URL the listener, the migration lock and the records
 *  bridge would run through it: notifications silently never arrive. Judged
 *  by the pooler's usual port (6432) and names (pgbouncer, pooler, pgpool,
 *  RDS Proxy); a database that is none of them but is pooled must still set
 *  the direct URL (the same URL is fine). */
export function poolerWithoutDirectUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.FOLDRUN_DATABASE_URL;
  if (!raw || env.FOLDRUN_DATABASE_DIRECT_URL) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.port === "6432") return "port 6432";
  const named = url.hostname.match(/(^|[.-])(pgbouncer|pooler|pgpool)([.-]|$)|\.proxy-/i);
  return named ? `host ${url.hostname}` : null;
}

/** Refuse to start on that (boot.ts, before the first query). */
export function assertDirectUrlForPooler(env: Record<string, string | undefined> = process.env): void {
  const why = poolerWithoutDirectUrl(env);
  if (why) {
    throw new Error(
      `FOLDRUN_DATABASE_URL looks like a connection pooler (${why}) but FOLDRUN_DATABASE_DIRECT_URL is not set: ` +
        "LISTEN, session locks, migrations and the records bridge need the database itself. " +
        "Set FOLDRUN_DATABASE_DIRECT_URL (to the same URL if this is not a pooler).",
    );
  }
}

/** FOLDRUN_DATABASE_REQUIRE_VERIFIED=1 (FOL-478, owner 29 Nov 2026): every database URL of this process must say
 *  sslmode=verify-full, or the connection is refused. Off unless set. Production sets it, so a URL edited to
 *  `require` (encrypts, trusts whatever answers) stops the process instead of quietly dropping the check. */
function requireVerified(): boolean {
  return /^(1|true|yes)$/i.test(process.env.FOLDRUN_DATABASE_REQUIRE_VERIFIED ?? "");
}

/** Boot-time check of the rule above for both URLs, so a bad URL fails at start, not at the first query. A
 *  no-op without the flag or without a database. Names the host and the mode, never the URL. */
export function assertDatabaseTlsVerified(): void {
  if (!databaseEnabled() || !requireVerified()) return;
  connectionConfig();
  directConnectionConfig();
}

function configOf(raw: string): ClientConfig {
  const url = new URL(raw);
  if (requireVerified() && url.searchParams.get("sslmode") !== "verify-full") {
    throw new Error(`FOLDRUN_DATABASE_REQUIRE_VERIFIED is set: the database URL for ${url.hostname} must say sslmode=verify-full (it says ${url.searchParams.get("sslmode") ?? "nothing"})`);
  }
  return {
    host: url.hostname,
    port: Number(url.port) || 5432,
    user: decodeURIComponent(url.username) || "foldrun",
    database: url.pathname.replace(/^\//, "") || "foldrun",
    password: process.env.FOLDRUN_DATABASE_PASSWORD || undefined,
    ssl: sslOf(url.searchParams.get("sslmode"), rootcertOf(url)),
  };
}

/** `require` encrypts and trusts whatever answers (the old behaviour).
 *  `verify-full` also checks the certificate against the CA in
 *  FOLDRUN_DATABASE_CA_FILE (RDS's bundle) and that it names the host: a
 *  missing or unreadable file stops the connection rather than falling back
 *  to trusting anything. A URL that names its own CA file (`sslrootcert=`, libpq's name for it) uses
 *  that one instead (FOL-478): the pooled URL trusts the pooler's CA, the direct one RDS's bundle. */
/** The URL's own CA file, or null when it names none. Present but empty is a mistake, not "the default". */
function rootcertOf(url: URL): string | null {
  if (!url.searchParams.has("sslrootcert")) return null;
  const file = url.searchParams.get("sslrootcert")!;
  if (!file) throw new Error("sslrootcert= is empty: name the CA file, or leave the parameter out");
  return file;
}

function sslOf(mode: string | null, rootcert: string | null = null): ClientConfig["ssl"] {
  if (mode === "verify-full") {
    const file = rootcert || process.env.FOLDRUN_DATABASE_CA_FILE;
    if (!file) throw new Error("sslmode=verify-full needs FOLDRUN_DATABASE_CA_FILE or sslrootcert= in the URL (the CA that signed the database's certificate)");
    return { ca: caOf(file), rejectUnauthorized: true };
  }
  if (rootcert) throw new Error(`sslrootcert= is read only with sslmode=verify-full (here: ${mode ?? "none"}): a CA that is not checked would only look safe`);
  return mode === "require" ? { rejectUnauthorized: false } : undefined;
}

const caCache = new Map<string, string>();
function caOf(file: string): string {
  let pem = caCache.get(file);
  if (pem === undefined) {
    try {
      pem = fs.readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`the database CA file ${file} cannot be read: ${(err as Error).message}`);
    }
    if (!pem.includes("BEGIN CERTIFICATE")) throw new Error(`the database CA file ${file} holds no certificate`);
    caCache.set(file, pem);
  }
  return pem;
}

/**
 * Run `fn` while holding a named Postgres advisory lock, across every
 * process that uses the same name (28 Oct 2026). `fn` uses the pool freely:
 * the lock is not on a pooled connection, so a small pool cannot starve.
 *
 * Every named lock in a process lives on ONE connection of its own (FOL-478,
 * 29 Nov 2026), straight to the database: before, each caller opened a
 * connection and then waited on it, so a burst of waiters took as many
 * connections as there were callers, past the database's budget. A session
 * holds any number of advisory locks, so one connection serves them all; the
 * lock is taken with pg_try_advisory_lock and retried (retryIn), never a
 * blocking wait, so the shared connection is never stuck behind one name.
 * Callers in this process queue per name, in order, and a waiter waits only
 * on holders of its own name: no wait across names is added, so no new cycle.
 *
 * If this process dies, the connection closes and its locks go with it. If
 * the connection alone drops, every lock this process held goes at once
 * (the holders run on; withFencedLock's fence is what refuses a stale
 * holder's write). A holder that does not let go within `waitMs` makes the
 * next caller fail with a lock timeout (code 55P03) rather than hang.
 *
 * `wide`: the lock key is hashtextextended(name, 0), the 64-bit space that
 * pg_advisory_xact_lock callers of the same name use, instead of hashtext.
 */
export async function withNamedLock<T>(
  name: string,
  fn: (lock: HeldLock) => Promise<T>,
  waitMs = 60_000,
  opts: { wide?: boolean } = {},
): Promise<T> {
  return namedLock(name, fn, waitMs, opts, () => { throw lockTimeout(name, waitMs); });
}

/** Try once. A held name is ordinary contention. Connection and callback errors still propagate. */
export function tryNamedLock<T>(name: string, fn: (lock: HeldLock) => Promise<T>): Promise<T | undefined> {
  return namedLock<T | undefined>(name, fn, 0, {}, () => undefined);
}

async function namedLock<T>(name: string, fn: (lock: HeldLock) => Promise<T>, waitMs: number,
  opts: { wide?: boolean }, busy: () => T): Promise<T> {
  const st = lockState();
  const deadline = Date.now() + waitMs;
  const key = opts.wide ? "hashtextextended($1, 0)" : "hashtext($1)";
  const local = `${opts.wide ? "w" : "n"}:${name}`;
  // In this process: one holder of a name at a time, in order of arrival. A session takes an advisory lock
  // it already holds again (they are re-entrant), so this line is what keeps two callers here apart.
  if (waitMs === 0 && st.chains.has(local)) return busy();
  const prev = st.chains.get(local) ?? Promise.resolve();
  let free!: () => void;
  const mine = new Promise<void>((r) => (free = r));
  const tail = prev.then(() => mine);
  st.chains.set(local, tail);
  wanted(+1);
  const mark = waitingMark();
  let yieldTo = false;
  try {
    if (waitMs && !(await settlesBy(prev, deadline))) return busy();
    let gen = -1;
    for (;;) {
      const { client, gen: g } = await lockClient();
      // Not sent at all once the caller's wait is over (it may have waited in line behind other locks' statements).
      const r = await lockQuery(client, `SELECT pg_try_advisory_lock(${key}) AS ok`, [name], waitMs ? { notAfter: deadline, late: () => lockTimeout(name, waitMs) } : {});
      if (r.rows[0]?.ok) {
        gen = g;
        break;
      }
      const left = deadline - Date.now();
      if (left <= 0) return busy();
      mark.on(client, local);
      await new Promise((res) => setTimeout(res, Math.min(retryIn(waitMs - left), left)));
    }
    mark.off();
    st.held++;
    const since = stintSince(local);
    let unlocked = false;
    const unlock = async () => {
      if (unlocked) return;
      unlocked = true;
      st.held--;
      // On the connection it was taken on; a new connection never had it. An unlock that does not come back
      // true leaves the lock on a session that lives on: the connection is thrown away so it goes.
      const c = st.client;
      if (!c || st.gen !== gen) return;
      const look = Date.now() - since >= STINT_MS;
      const ok = await lockQuery(c, `SELECT pg_advisory_unlock(${key}) AS ok${look ? `, ${OTHERS_WAIT} AS others` : ""}`, look ? [name, local] : [name])
        .then((r) => { yieldTo = r.rows[0]?.others === true; return r.rows[0]?.ok === true; }, () => false);
      stintEnds(local, look ? Date.now() : since, yieldTo);
      if (!ok) loseLockConnection(c, new Error(`the unlock of ${name} did not succeed`));
    };
    try {
      // Taken, but past the caller's wait (the last try, or the connection, was slow): it is not entered.
      if (waitMs && Date.now() > deadline) return busy();
      return await fn({
        live: () => !unlocked && st.client !== null && st.gen === gen,
        query: (text, values = []) => {
          if (unlocked) return Promise.reject(new Error(`the lock ${name} is no longer held`));
          const c = st.client;
          if (!c || st.gen !== gen) return Promise.reject(new Error(`the lock ${name} was lost with its connection`));
          // Bounded on the server below the connection's 10 s watchdog: a statement that waits on a row fails
          // alone, never takes the connection — and every other lock on it — down with it.
          return lockQuery(c, text, values, { serverTimeoutMs: 5_000 });
        },
      });
    } finally {
      await unlock();
    }
  } finally {
    mark.off();
    // The caller has its answer; the next one here waits a little when another process does.
    if (yieldTo) setTimeout(free, YIELD_MS);
    else free();
    wanted(-1);
    // The line is forgotten only once it is empty: a waiter that gave up must not clear it while the one
    // before it still holds the name.
    void tail.then(() => {
      if (st.chains.get(local) === tail) st.chains.delete(local);
    });
  }
}

/** How long a waiter leaves a lock another process holds before it asks
 *  again. Short, or a process whose own callers follow one another keeps the
 *  lock for itself: a backoff to 500 ms starved the others for seconds. It
 *  grows once the lock is one held for long, and is never the same twice. */
const retryIn = (waitedMs: number) => 5 + Math.random() * Math.min(95, Math.max(20, waitedMs / 40));

// Processes do not queue for a name, they ask again (retryIn): one whose callers follow one another took it again
// before anyone else asked, and with holds of a second the others waited past their 10 s (25 Dec 2026). So one that
// waits says so, with a shared lock beside the name on the lock connection, and a process that had the name for
// STINT_MS, in one hold or several in a row, looks for others as it lets go. Finding one, it leaves the name alone
// for longer than a waiter sleeps.
const STINT_MS = 40;
const YIELD_MS = 105;
/** When this process's holds of a name in a row began, and when the last one ended. */
const stints = new Map<string, { since: number; ended: number }>();
function stintSince(local: string): number {
  const last = stints.get(local);
  const now = Date.now();
  return last && now - last.ended < YIELD_MS ? last.since : now;
}
function stintEnds(local: string, since: number, yielded: boolean): void {
  const now = Date.now();
  stints.delete(local);
  if (!yielded) stints.set(local, { since, ended: now });
  // Oldest first: those over are forgotten.
  for (const [k, s] of stints) {
    if (now - s.ended < YIELD_MS) break;
    stints.delete(k);
  }
}
const WAITS = 0x666f6c64;
const OTHERS_WAIT = `EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = ${WAITS} AND objid = (hashtext($2)::bigint & 4294967295)::oid
  AND objsubid = 2 AND pid <> pg_backend_pid() AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))`;

/** Says that this process waits for a name, until `off`. The caller waits for neither statement. */
function waitingMark(): { on: (c: Client, local: string) => void; off: () => void } {
  let at: { c: Client; local: string } | null = null;
  const say = (sql: string, m: { c: Client; local: string }) => void lockQuery(m.c, `SELECT ${sql}(${WAITS}, hashtext($1))`, [m.local]).catch((err) => loseLockConnection(m.c, err));
  const off = () => {
    if (at) say("pg_advisory_unlock_shared", at);
    at = null;
  };
  return {
    on: (c, local) => {
      if (at?.c === c && at.local === local) return;
      off();
      say("pg_advisory_lock_shared", (at = { c, local }));
    },
    off,
  };
}

/**
 * txHolding with named locks (withNamedLock's key space) taken in order and
 * held to its commit. A caller waits for one without a pooled connection: in
 * this process in withNamedLock's line, for another process by giving the
 * connection back between tries. Its holders may use the pool, so a waiter
 * that kept a connection would starve them. Not to be called while holding
 * one of the names. 55P03 after `waitMs`.
 */
export async function txLocked<T>(names: string[], fn: (t: Db, c: PoolClient) => Promise<T>, waitMs = 60_000): Promise<T> {
  const st = lockState();
  const deadline = Date.now() + waitMs;
  const leave: (() => void)[] = [];
  let at = names[0] ?? "";
  const mark = waitingMark();
  try {
    for (const name of names) {
      at = name;
      const local = `n:${name}`;
      const prev = st.chains.get(local) ?? Promise.resolve();
      let free!: () => void;
      const mine = new Promise<void>((r) => (free = r));
      const tail = prev.then(() => mine);
      st.chains.set(local, tail);
      void tail.then(() => {
        if (st.chains.get(local) === tail) st.chains.delete(local);
      });
      leave.push(free);
      if (!(await settlesBy(prev, deadline))) throw lockTimeout(name, waitMs);
    }
    const held = new Error("held elsewhere");
    for (;;) {
      try {
        return await txHolding(async (t, c) => {
          for (const name of names) {
            at = name;
            const r = await c.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok", [name]);
            if (!r.rows[0]?.ok) throw held;
          }
          return fn(t, c);
        });
      } catch (err) {
        if (err !== held) throw err;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw lockTimeout(at, waitMs);
      const lock = await lockClient().catch(() => null);
      if (lock) mark.on(lock.client, `n:${at}`);
      await new Promise((r) => setTimeout(r, Math.min(retryIn(waitMs - left), left)));
    }
  } finally {
    mark.off();
    for (const free of leave) free();
  }
}

/** What a holder of a named lock may do with it. */
export interface HeldLock {
  /** False once the lock was let go, or lost with its connection, as far as this process has heard. Asks nothing. */
  live(): boolean;
  /** One statement on the connection that holds the lock: for work that must not wait for a pooled connection
   *  while holding it (others take a pooled connection, then wait for this lock). Short statements only: every
   *  lock in the process shares this connection. Refused once the lock was lost with its connection. */
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
}

interface LockState {
  client: Client | null;
  opening: Promise<Client> | null;
  /** Moves on every connect and every loss: a lock is let go only on the connection it was taken on. */
  gen: number;
  chains: Map<string, Promise<unknown>>;
  held: number;
  /** Callers waiting for or holding a lock: while any, the connection keeps the process alive. */
  wanted: number;
  /** The lock connection's statements, one at a time, so each one's time limit starts when it is sent. */
  line: Promise<unknown>;
}

// On globalThis, not in this module: a process can load more than one copy of this file (the web build's
// instrumentation and its routes did, boot.ts), and two copies must still share one lock connection.
const LOCK_STATE = Symbol.for("foldrun.db.namedLocks");
function lockState(): LockState {
  const g = globalThis as unknown as Record<symbol, LockState | undefined>;
  return (g[LOCK_STATE] ??= { client: null, opening: null, gen: 0, chains: new Map(), held: 0, wanted: 0, line: Promise.resolve() });
}

type Stream = { ref?: () => void; unref?: () => void };
const streamOf = (c: Client) => (c as unknown as { connection?: { stream?: Stream } }).connection?.stream;

// An idle lock connection must not keep a process alive (a script that took one lock, a test file); one that
// a caller is waiting on or holding must, or a one-shot script could exit between a try and its answer.
function wanted(d: 1 | -1): void {
  const st = lockState();
  st.wanted += d;
  const s = st.client && streamOf(st.client);
  if (st.wanted > 0) s?.ref?.();
  else s?.unref?.();
}

/** The lock connection is gone, or thrown away: every lock this process held on it went with it. */
function loseLockConnection(c: Client, err: unknown): void {
  const st = lockState();
  if (st.client !== c) return;
  if (st.held > 0) opsError("db.lock_connection_lost", err, { op: `${st.held} held` });
  st.client = null;
  st.gen++;
  c.end().catch(() => {});
}

async function lockClient(): Promise<{ client: Client; gen: number }> {
  const st = lockState();
  if (!st.client) {
    st.opening ??= (async () => {
      // Named so pg_stat_activity tells lock connections apart from the rest.
      const c = new Client({ ...directConnectionConfig(), connectionTimeoutMillis: 5_000, application_name: `foldrun-locks:${process.pid}` });
      c.on("error", (err) => {
        opsError("db.lock_connection_error", err);
        loseLockConnection(c, err);
      });
      c.on("end", () => loseLockConnection(c, new Error("the lock connection closed")));
      await c.connect();
      st.client = c;
      st.gen++;
      if (st.wanted <= 0) streamOf(c)?.unref?.();
      return c;
    })().finally(() => {
      st.opening = null;
    });
    await st.opening;
  }
  if (!st.client) throw new Error("the lock connection closed as it opened");
  return { client: st.client, gen: st.gen };
}

/** One statement on the lock connection, in line, bounded from when it is sent: a connection that stops
 *  answering for 10 s is thrown away (and every lock on it with it, logged). */
function lockQuery(
  c: Client,
  text: string,
  values: unknown[],
  opts: { notAfter?: number; late?: () => Error; serverTimeoutMs?: number } = {},
): Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }> {
  const st = lockState();
  // Each round trip has its own 10 s watchdog: one that does not answer throws the connection away.
  const timed = async (sql: string, vals: unknown[] = []) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        c.query(sql, vals),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error("the database did not answer the lock connection within 10 s");
            loseLockConnection(c, err);
            reject(err);
          }, 10_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  // In a transaction with SET LOCAL: the server's own limit, gone at COMMIT; one entry in the line, so no
  // other statement on this connection runs inside it. A ROLLBACK that fails leaves the session's state
  // unknown: the connection is thrown away before the next entry gets it.
  const run = async () => {
    if (opts.notAfter !== undefined && Date.now() > opts.notAfter) throw opts.late?.() ?? new Error("too late to send");
    if (!opts.serverTimeoutMs) return timed(text, values);
    await timed("BEGIN");
    try {
      await timed(`SET LOCAL statement_timeout = ${Math.round(opts.serverTimeoutMs)}`);
      const r = await timed(text, values);
      await timed("COMMIT");
      return r;
    } catch (err) {
      await timed("ROLLBACK").catch((e) => loseLockConnection(c, e));
      throw err;
    }
  };
  const out = st.line.then(run, run);
  st.line = out.catch(() => undefined);
  return out;
}

/** True when `p` settles before `deadline`; false when the deadline comes first. */
async function settlesBy(p: Promise<unknown>, deadline: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const settled = p.then(() => true, () => true);
  try {
    return await Promise.race([settled, new Promise<boolean>((r) => { timer = setTimeout(() => r(false), Math.max(0, deadline - Date.now())); })]);
  } finally {
    clearTimeout(timer);
  }
}

function lockTimeout(name: string, waitMs: number): Error {
  return Object.assign(new Error(`lock timeout: ${name} is still held after ${Math.round(waitMs / 100) / 10} s`), { code: "55P03" });
}

/** For tests: whether the lock connection is open, and how many locks this process holds on it. */
export function namedLocksForTest(): { open: boolean; held: number; names: number } {
  const st = lockState();
  return { open: Boolean(st.client), held: st.held, names: st.chains.size };
}

/** For tests: close the lock connection, as a dropped connection would. */
export async function dropLockConnectionForTest(): Promise<void> {
  const st = lockState();
  if (st.client) loseLockConnection(st.client, new Error("dropped by a test"));
}

/**
 * A connection of its own, straight to the database, for as long as `fn`
 * runs. For migrations at boot only (a session lock and DDL on the same
 * connection): opened and closed per call. Boot runs them before LISTEN
 * starts, so a booting process never holds both (connection budget,
 * foldrun-infra dev/ci/db-connection-budget.py). A lock across statements
 * elsewhere is withNamedLock, which never opens a connection per caller.
 */
export async function withDirectClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({ ...directConnectionConfig(), connectionTimeoutMillis: 5_000 });
  client.on("error", (err) => opsError("db.direct_connection_error", err));
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** The pool, or null when this install has no database. */
export function db(): Pool | null {
  if (!databaseEnabled()) return null;
  if (!pool) {
    // Discrete fields, NOT connectionString + password. pg re-parses the
    // connection string inside the Client, and the password it finds there
    // (none — deliberately, so credentials never appear in a URL that gets
    // logged) overwrites the one passed beside it. The Pool's own options
    // still show the password, which is what makes this look like it works
    // right up until the SASL handshake says "client password must be a
    // string".
    pool = new Pool({
      ...connectionConfig(),
      // A web replica holds connections while it serves; Postgres counts them
      // against max_connections globally, so the cap is per-process and small
      // on purpose. N replicas × this is the number that matters.
      max: Number(process.env.FOLDRUN_DATABASE_POOL) || 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    // A pool that emits an unhandled 'error' takes the process down. Postgres
    // restarting under us is normal (a rollout, a node reboot) and must be a
    // logged reconnect, not an outage of the whole platform.
    guardPool(pool);
  }
  return pool;
}

/**
 * True when the database answers a connection of its own through the same
 * address as the pool (the pooler where there is one), bounded by `ms`. Asked
 * only while the pool's own check fails, to tell this process's pool wedged
 * (every client stuck on a query, so checkout times out) from the database
 * or pooler out of reach: the first is a reason to restart, the second is not
 * (worker-health.ts livenessVerdict; Codex review, 11 Dec 2026). One short
 * connection every ten seconds, and only then.
 */
export async function databaseAnswersOutsidePool(ms = 5_000): Promise<boolean> {
  if (!databaseEnabled()) return false;
  const client = new Client({ ...connectionConfig(), connectionTimeoutMillis: ms, query_timeout: ms });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

/** The pool's size, idle connections and waiting callers, for a failure log
 *  line (numbers only). Empty when there is no pool yet. */
export function poolStats(): { total?: number; idle?: number; waiting?: number } {
  return pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } : {};
}

/**
 * Drop the pool and its connections; the next db() makes a new one. For a
 * loop that has failed many times in a row: whatever is wrong with its
 * connections (a pooler that restarted, a half-dead socket) is not carried
 * into the next try. Connections in use finish first (pg-pool's end()).
 */
export async function resetPool(): Promise<void> {
  const old = pool;
  if (!old) return;
  pool = null;
  ormInstance = null;
  await old.end().catch((err) => opsError("db.pool_reset_failed", err));
}

/**
 * A pool's clients must never take the process down with a socket error.
 *
 * pool.on("error") hears a client only while it is IDLE: pg-pool drops its own
 * listener when it lends a client out, so a client checked out with connect()
 * (a transaction, a lock, a read with a deadline) whose connection is reset
 * (the pooler or Postgres restarting, a node going away) emits an 'error' that
 * nothing listens to, and the hosted entry points exit on that. The statement
 * in flight fails by its own rejection; this only keeps the event from being
 * uncaught (FOL-575).
 */
export function guardPool(p: Pool): void {
  p.on("error", (err) => opsError("db.idle_client_error", err));
  p.on("connect", (client) => {
    client.on("error", (err) => opsError("db.client_error", err));
  });
}

/**
 * The ORM over the pool, or null when this install has no database.
 *
 * Drizzle, on the same pool: typed against src/schema.ts, so a query cannot
 * name a column that does not exist, and a row comes back with the shape
 * the schema says. The pool itself stays reachable through db() for the
 * one thing an ORM should not own — the migration runner's advisory lock.
 */
export function orm(): NodePgDatabase<typeof schema> | null {
  const p = db();
  if (!p) return null;
  // A caller holding a connection lent it to what it awaits (onConnection):
  // the ORM is that connection while the lend lasts.
  const lent = onHand.getStore();
  if (lent?.live) return lent.orm;
  if (!ormInstance) ormInstance = drizzle(p, { schema });
  return ormInstance;
}

/** A connection lent to what one caller awaits (onConnection). */
const onHand = new AsyncLocalStorage<{ orm: NodePgDatabase<typeof schema>; live: boolean }>();

/** The text after any leading space and comments; block comments nest, as
 *  the server reads them (Codex r4 #3). An unclosed comment leaves nothing. */
function afterLeadingComments(text: string): string {
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith("--", i)) {
      // The server ends a line comment at either line break (Codex r5 #2).
      const nl = text.slice(i).search(/[\n\r]/);
      if (nl < 0) return "";
      i += nl + 1;
    } else if (text.startsWith("/*", i)) {
      let depth = 0;
      while (i < text.length) {
        if (text.startsWith("/*", i)) { depth++; i += 2; }
        else if (text.startsWith("*/", i)) { depth--; i += 2; if (depth === 0) break; }
        else i++;
      }
      if (depth > 0) return "";
    } else return text.slice(i);
  }
}

/** A statement inside a lend that would end or start the holder's transaction. */
const TX_CONTROL = /^\s*(begin|start\s+transaction|commit|end|rollback|abort|savepoint|release|prepare\s+transaction)\b/i;

/**
 * Run `fn` with every orm()/ormRequired() read and write on `c`, the
 * connection the caller holds inside its transaction (txHolding) — one
 * caller, one connection. For code that holds a transaction and a lock
 * while it calls helpers that read through the pool (reserveAdmission's
 * wallet gate, foldrun-admin's assertFunds): each of those reads asked the
 * pool for a second connection while the first was held, so with a pool of
 * P per process, P starts of one account at once deadlocked until the pool's
 * connect timeout — P-1 held a connection waiting for the account's lock,
 * the holder waited for a connection (9 Dec 2026, cloudhost's burst: 16 run
 * starts, 12 answered 500 after 5 s).
 *
 * What is lent is a guard over `c`, never `c` itself:
 *  - each statement runs in its own savepoint, one at a time, so a read the
 *    helper fails and catches (a statement timeout it reads as "unreadable")
 *    leaves the holder's transaction as it was, as it did on its own
 *    connection (Codex r1 #1);
 *  - a statement that would begin, end or savepoint the transaction is
 *    refused (a `tx()` inside would COMMIT the holder's) — none of the
 *    helpers lent to opens one;
 *  - once the lend ends, a handle kept from it refuses every statement, so
 *    work that outlives it (a timer, a promise nobody awaited) can never run
 *    on the connection after it went back to the pool and became another
 *    request's (Codex r1 #2); orm() asked after the end is the pool again.
 * db() — the raw pool — is not lent: a caller of it inside takes its own.
 */
export async function onConnection<T>(c: PoolClient, fn: () => Promise<T>): Promise<T> {
  const lend = { live: true } as { orm: NodePgDatabase<typeof schema>; live: boolean };
  let line: Promise<unknown> = Promise.resolve();
  let n = 0;
  const guard = {
    query(q: unknown, values?: unknown): Promise<unknown> {
      const run = async () => {
        if (!lend.live) throw new Error("this connection was lent for one call that has ended — the statement was not sent");
        const text = typeof q === "string" ? q : String((q as { text?: unknown })?.text ?? "");
        // Its first word after any comments (Codex r2 #5); and always the
        // extended protocol, where the server takes one statement only — no
        // "SELECT 1; COMMIT" behind the first word.
        if (TX_CONTROL.test(afterLeadingComments(text))) throw new Error("no transaction control inside a lent connection — the holder owns its transaction");
        const sp = `foldrun_lend_${++n}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          // queryMode "extended": pg sends a query with no values over the
          // simple protocol otherwise, which runs "SELECT 1; COMMIT" whole (Codex r3 #1).
          const one = typeof q === "string" ? { text: q, values: (values as unknown[] | undefined) ?? [], queryMode: "extended" } : { ...(q as object), values: (q as { values?: unknown[] }).values ?? (values as unknown[] | undefined) ?? [], queryMode: "extended" };
          const r = await c.query(one as never);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return r;
        } catch (err) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          throw err;
        }
      };
      // One at a time: savepoints nest, and two in flight would release each other.
      const out = line.then(run, run);
      line = out.catch(() => undefined);
      return out;
    },
  };
  lend.orm = drizzle(guard as never, { schema });
  try {
    return await onHand.run(lend, fn);
  } finally {
    lend.live = false;
    await line;
  }
}

/**
 * Run inside a transaction on one connection the caller can lend
 * (onConnection), rolling back on any throw: tx() with the client in hand.
 * A ROLLBACK that fails leaves the connection's state unknown: it is thrown
 * away, not given back to the pool.
 */
export async function txHolding<T>(fn: (t: Db, c: PoolClient) => Promise<T>): Promise<T> {
  const p = db();
  if (!p) throw new Error("no database configured");
  // Its own statements are the database layer's, marked so (they have no
  // ORM wrapper): a refused or lost connection here is busy, not a 500 (Codex r4 #4).
  const own = (err: unknown): never => {
    if (err && typeof err === "object" && !("database" in err)) Object.assign(err, { database: true });
    throw err;
  };
  const c = await p.connect().catch(own);
  let broken: Error | undefined;
  try {
    const ms = lockWaits.getStore();
    await c.query("BEGIN").catch(own);
    try {
      if (ms) await c.query(lockWaitSql(ms)).catch(own);
      const out = await fn(ormOn(c), c);
      await c.query("COMMIT").catch(own);
      return out;
    } catch (err) {
      await c.query("ROLLBACK").catch((e: Error) => {
        broken = e;
      });
      throw err;
    }
  } finally {
    c.release(broken);
  }
}

/** The ORM over one client the caller holds (its transaction, its locks): the same statements, on that connection. */
export function ormOn(c: import("pg").PoolClient): NodePgDatabase<typeof schema> {
  return drizzle(c, { schema });
}

/** The ORM, or a thrown error where a caller has already decided a
 *  database must exist. */
export function ormRequired(): NodePgDatabase<typeof schema> {
  const o = orm();
  if (!o) throw new Error("no database configured");
  return o;
}

/** Run inside a transaction, rolling back on any throw. */
export async function tx<T>(fn: (t: Db) => Promise<T>): Promise<T> {
  const ms = lockWaits.getStore();
  return ormRequired().transaction(async (t) => {
    if (ms) await t.execute(sql.raw(lockWaitSql(ms)));
    return fn(t);
  });
}

const lockWaits = new AsyncLocalStorage<number>();
const lockWaitSql = (ms: number) => `SET LOCAL lock_timeout = ${Math.max(1, Math.round(ms))}`;
/** Every transaction (tx, txHolding, txLocked) `fn` opens waits at most `ms`
 *  for a lock, advisory or a row's: past it the database refuses the statement
 *  (55P03), the transaction rolls back and its connection returns to the pool.
 *  For work that gives up on a wait and comes back later (the settlement); a
 *  wait left behind without it keeps its connection for as long as the lock is
 *  held. SET LOCAL ends with the transaction: nothing stays on the connection. */
export const withLockWaits = <T>(ms: number, fn: () => Promise<T>): Promise<T> => lockWaits.run(ms, fn);

// ---------------------------------------------------------------- migrations
//
// Plain SQL in order, applied once, recorded by name. No migration library:
// the whole mechanism is a table and a loop, and a library here would be a
// dependency to upgrade forever in exchange for `up`/`down` we do not use —
// a down migration on a production database is a thing you write and never
// run, because by the time you want it the data has moved on.
//
// Every migration must work with the previous release's code. A rollback
// (foldrun-infra box-deploy.yml, `version:`) redeploys older code and leaves
// the database on the newer schema, so a migration only expands: add a table,
// a nullable column, a column with a DEFAULT, an index. Removing or reshaping
// what released code uses — DROP, RENAME, a column TYPE change, SET NOT NULL
// with no default, a NOT NULL column with no DEFAULT, dropping a constraint
// or a default, TRUNCATE, DELETE with no WHERE — is the contract half, and
// ships a release after the code has stopped using it. A released migration
// is never edited. scripts/migration-guard.mjs refuses the rest in CI and in
// the pre-push hook; a deliberate contract step says so on the line above the
// statement, with a reason: `-- migration-guard: contract <reason>`.

interface Migration {
  name: string;
  sql: string;
}

/**
 * The migration files, in name order.
 *
 * `drizzle/*.sql`: 0000_baseline.sql is the eight migrations the platform
 * shipped with, folded into one idempotent file; every later one is what
 * `drizzle-kit generate` wrote from a change to src/schema.ts. The runner
 * applies them in name order and records each by file name, which is also
 * how it knows a database that ran 0001…0008 under their old names needs
 * nothing from the baseline — the baseline is IF NOT EXISTS throughout, so
 * applying it there is a no-op that gets recorded and never repeats.
 */
/**
 * Where the files are. The same rule the docs use (foldrun-docs/index.ts):
 * the web server runs from foldrun-web/ and the platform is its sibling,
 * so cwd/../foldrun-platform/drizzle — never import.meta.dirname, which a
 * bundler rewrites to wherever it put the chunk. FOLDRUN_MIGRATIONS_DIR
 * overrides for a layout that differs.
 */
export function migrationsDir(): string {
  if (process.env.FOLDRUN_MIGRATIONS_DIR) return process.env.FOLDRUN_MIGRATIONS_DIR;
  // Each role runs from its own package: the web from foldrun-web/ (the
  // platform is its sibling), the worker from foldrun-platform/ (the files
  // are right here). A process started one level up, from the folder that
  // holds both, is the third layout. The first that exists wins; the last
  // is the answer when none does, so the error names a real path.
  const candidates = [
    path.join(process.cwd(), "drizzle"),
    path.join(process.cwd(), "..", "foldrun-platform", "drizzle"),
    path.join(process.cwd(), "foldrun-platform", "drizzle"),
  ];
  return candidates.find((d) => fs.existsSync(d)) ?? candidates[0];
}

/**
 * foldrun-admin's own migrations (30 Oct 2026): the hosted tables — billing
 * and the operator console's — whose definitions are not in this
 * repository. foldrun-admin's overlay lays them here as `drizzle-hosted/`,
 * beside `drizzle/`; a public install has no such directory, and nothing to
 * apply. FOLDRUN_HOSTED_MIGRATIONS_DIR overrides, as FOLDRUN_MIGRATIONS_DIR
 * does for the public ones.
 */
export function hostedMigrationsDir(): string {
  if (process.env.FOLDRUN_HOSTED_MIGRATIONS_DIR) return process.env.FOLDRUN_HOSTED_MIGRATIONS_DIR;
  return path.join(path.dirname(migrationsDir()), "drizzle-hosted");
}

/** What a hosted migration is recorded as in schema_migrations: its own
 *  namespace, so `0000_…` there never collides with the public chain's. */
export const HOSTED_MIGRATION_PREFIX = "hosted/";

/** The hosted migrations, in name order, named as they are recorded. None
 *  when the directory is not there. */
export function hostedMigrationFiles(dir = hostedMigrationsDir()): Migration[] {
  return migrationFiles(dir).map((m) => ({ name: `${HOSTED_MIGRATION_PREFIX}${m.name}`, sql: m.sql }));
}

export function migrationFiles(dir = migrationsDir()): Migration[] {
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return [];
  return fs
    .readdirSync(/*turbopackIgnore: true*/ dir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort()
    .map((f) => ({ name: f.replace(/\.sql$/, ""), sql: fs.readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, f), "utf8") }));
}

/**
 * Apply anything unapplied. Safe to call on every boot and from every replica:
 * the advisory lock means the second one waits rather than racing, and each
 * migration is recorded by name so it runs exactly once across the fleet.
 *
 * The public chain first, then the hosted one (hostedMigrationFiles), under
 * the same lock, each file in its own transaction: a hosted migration may
 * build on public tables, never the reverse — a public migration must work
 * on a database that has never run a hosted one. A failure stops the boot
 * either way (prepareOnce). A release without the hosted runner ignores the
 * `hosted/…` names it finds recorded, as it ignores any name it has no file
 * for.
 */
export async function migrate(): Promise<string[]> {
  const p = db();
  if (!p) return [];
  const applied: string[] = [];

  // Nothing pending (every boot but a release that ships a migration): one read through the pool, no direct
  // connection. Before, every replica booting together opened one and queued on the lock below (FOL-478).
  // A failed read, or no files at all, falls through to the full path, which reports it.
  const all = [...migrationFiles(), ...hostedMigrationFiles()];
  if (all.length > 0) {
    const done = await p.query<{ name: string }>("SELECT name FROM schema_migrations").then((r) => new Set(r.rows.map((x) => x.name)), () => null);
    if (done && all.every((m) => done.has(m.name))) return applied;
  }

  // A direct connection: the lock below is a session lock held across every
  // migration, which a transaction pooler would hand to someone else.
  await withDirectClient(async (client) => {
    try {
      // One arbitrary constant, held for the whole run: two replicas booting
      // together must not both apply 0001. Taken before the bookkeeping table
      // too: two CREATE TABLE IF NOT EXISTS at once on a fresh database race
      // in the catalogue, and one fails "duplicate key value violates unique
      // constraint pg_type_typname_nsp_index" (FOL-92, seen when the live-DB
      // tests first ran side by side).
      // Bounded: a replica that waits on a lock another one holds for minutes gives up with a transient error
      // (55P03) and boot tries again with its backoff, logged, instead of sitting silent and not ready (FOL-742).
      // Only the lock wait: the migrations themselves run with no limit, as before.
      await client.query(`SET lock_timeout = ${Math.max(1, Math.round(Number(process.env.FOLDRUN_MIGRATION_LOCK_WAIT_MS) || 60_000))}`);
      await client.query("SELECT pg_advisory_lock($1)", [727_314_159]);
      await client.query("SET lock_timeout = 0");
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name       TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
      const done = new Set(rows.map((r) => r.name));
      const files = migrationFiles();
      // Loud, not quiet. A runner that finds no files and applies nothing
      // would let a fresh install boot with no tables and fail on the first
      // query instead — from somewhere that has no idea why.
      if (files.length === 0) {
        throw new Error(`no migration files at ${migrationsDir()} — set FOLDRUN_MIGRATIONS_DIR to the platform's drizzle/ directory`);
      }
      for (const m of [...files, ...hostedMigrationFiles()]) {
        if (done.has(m.name)) continue;
        await client.query("BEGIN");
        try {
          await client.query(m.sql.replace(/^--> statement-breakpoint$/gm, ""));
          await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [m.name]);
          await client.query("COMMIT");
          applied.push(m.name);
        } catch (err) {
          await client.query("ROLLBACK");
          throw new Error(`migration ${m.name} failed: ${err instanceof Error ? err.message : err}`);
        }
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [727_314_159]).catch(() => {});
    }
  });
  return applied;
}

/** True when the database answers. Used by healthz, never to gate a request.
 *  Within `ms` once it has a connection (pg's query_timeout): a pooler that
 *  takes the connection and never answers fails the query, and pg-pool drops
 *  that connection, so checks every ten seconds cannot pile up checked-out
 *  clients (Codex review, 11 Dec 2026). */
export async function databaseReady(ms = 5_000): Promise<boolean> {
  const p = db();
  if (!p) return false;
  try {
    // query_timeout is pg's per-query read deadline; its types leave it out of QueryConfig.
    const probe: import("pg").QueryConfig & { query_timeout: number } = { text: "SELECT 1", query_timeout: ms };
    await p.query(probe);
    return true;
  } catch {
    return false;
  }
}
