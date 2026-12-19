import { syncDirectory } from "../../foldrun-core/src/sync-directory.ts";
// One lock for the install's people files, without a database (FOL-574).
//
// With Postgres every change to people, keys, shares and OAuth codes takes the people advisory lock
// (users-db.ts PEOPLE_LOCK). Without one they are files at the data root (users.json, invites.json,
// keys.json, shares.json, .mcp-oauth-tokens.json, .mcp-oauth-clients.json), each read whole, changed and
// written whole, and the account delete runs in a process of its own (an operator's `node`), not in the web
// server. A queue in one process could not keep the two apart: the delete's filtered rewrite of keys.json
// was put back by the server's next write from a read taken before it, and a key could be minted for a
// person the delete had just removed.
//
// `withDataLock(fn)` runs `fn` holding one lock for all of those files, shared by every process on the data
// folder. The lock is the kernel's: an exclusive SQLite transaction on `<dataRoot>/.people.lock` (a POSIX
// record lock on a file that never moves). Nothing has to judge a holder dead: the kernel lets go of a lock
// when its process ends, however it ends, and never while it lives (a paused holder keeps it; callers time
// out with a retryable error). A lock file that sweeps or guesses at staleness can let two writers in
// (Codex, FOL-574). A call made inside another (a key written inside a people change) runs straight
// through. Keep `fn` short and local: no network while it is held.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { dataRoot } from "../../foldrun-core/src/paths.ts";

const held = new AsyncLocalStorage<{ open: boolean }>();
let chain: Promise<unknown> = Promise.resolve();

/** How long a caller waits for the lock, from the moment it asks (this process's queue included), before
 *  giving up with a retryable error. */
const waitMs = () => (Number(process.env.FOLDRUN_DATA_LOCK_WAIT_MS) > 0 ? Number(process.env.FOLDRUN_DATA_LOCK_WAIT_MS) : 30_000);

export const dataLockFile = () => path.join(dataRoot(), ".people.lock");

let sqlite: typeof import("node:sqlite") | null = null;
// Every handle that holds the lock, until it is let go. Without this, a holder whose work is parked on a
// promise nothing else references (a wait for a person, a timer it keeps itself) leaves its handle reachable
// from nothing: the garbage collector closes it, and closing it lets go of the kernel lock while the holder
// still runs. It did on Node 24 in CI, after FOL-574 merged; tests/data-lock.test.ts forces the collection.
const holding = new Set<DatabaseSync>();
async function openLock(file: string): Promise<DatabaseSync> {
  // Loaded only here, so an install with a database never loads it (Node 22 prints it as experimental).
  sqlite ??= await import("node:sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = !fs.existsSync(file);
  const db = new sqlite.DatabaseSync(file);
  if (fresh) ownedLike(file, path.dirname(file));
  return db;
}

/**
 * Root (an operator's `sudo node …`, `docker compose exec -u root`) writes a file the server runs as
 * another user: the file keeps the owner of what it replaces, or of the data folder, so the server can
 * still read and write it (Codex). Anyone else creates files as themselves, as before.
 */
export function ownedLike(file: string, like: string): void {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  try {
    const st = fs.statSync(like);
    fs.chownSync(file, st.uid, st.gid);
  } catch {
    /* best effort: a file root cannot give away stays root's */
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const busy = (err: unknown) => /database is locked|SQLITE_BUSY/i.test(String((err as Error)?.message ?? err)) || (err as { errcode?: number })?.errcode === 5;

export const dataLockTimeout = () =>
  Object.assign(new Error("the install's people files are busy — retry in a moment"), { status: 503, code: "data_lock_timeout" });

async function acquire(until: number, file = dataLockFile()): Promise<() => void> {
  const db = await openLock(file);
  let pause = 5;
  for (;;) {
    try {
      db.exec("BEGIN EXCLUSIVE");
      if (Date.now() > until) {
        // Taken, but after the caller's wait was up (Codex): given back, and the caller is refused, not run late.
        db.exec("ROLLBACK");
        db.close();
        throw dataLockTimeout();
      }
      holding.add(db);
      break;
    } catch (err) {
      if ((err as { code?: string }).code === "data_lock_timeout") throw err;
      if (!busy(err)) {
        db.close();
        throw err;
      }
    }
    if (Date.now() >= until) {
      db.close();
      throw dataLockTimeout();
    }
    await sleep(pause);
    pause = Math.min(pause * 2, 100);
  }
  return () => {
    try {
      db.exec("ROLLBACK");
    } finally {
      holding.delete(db);
      db.close();
    }
  };
}

/** A distinct file transaction for a store with its own lock order.
 * Never steal the lock from a paused writer. Process exit releases it. */
export async function withStoreLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquire(Date.now() + waitMs(), file);
  try { return await fn(); } finally { release(); }
}

/**
 * Run `fn` holding the install's people-files lock, against reads taken under it. A call from inside a
 * holder runs straight through (callers await what they start inside it). One that waited longer than the
 * wait allows is refused before it runs, never run late.
 */
export async function withDataLock<T>(fn: () => T | Promise<T>): Promise<T> {
  if (held.getStore()?.open) return fn();
  const until = Date.now() + waitMs();
  // The deadline bounds the wait only, and the caller is told at it even while the call ahead of it in this
  // process still runs (Codex); a call told so is never run. Once it holds the lock it runs to its end.
  let waiting = true;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (!waiting) return;
      expired = true;
      reject(dataLockTimeout());
    }, Math.max(0, until - Date.now()));
  });
  const run = chain.then(async () => {
    if (expired || Date.now() >= until) throw dataLockTimeout();
    const release = await acquire(until);
    if (expired) {
      release();
      throw dataLockTimeout();
    }
    waiting = false;
    const state = { open: true };
    try {
      recoverDataFiles();
      recoverMembership();
      return await held.run(state, fn);
    } finally {
      state.open = false;
      release();
    }
  });
  chain = run.catch(() => undefined);
  try {
    return await Promise.race([run, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Write a data-root file whole: a temporary file beside it, renamed over, 0600. */
export function writeFileWhole(file: string, text: string, _durable = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600, flush: true });
    ownedLike(tmp, fs.existsSync(file) ? file : path.dirname(file));
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

type MemberFiles = { users: string; invites: string };
const membershipJournal = () => path.join(dataRoot(), ".membership-change.json");

const readText = (file: string) => fs.readFileSync(file, "utf8");

function membershipIntent(read = readText): MemberFiles | undefined {
  try {
    return JSON.parse(read(membershipJournal()));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** Readers see the committed pair even while its files are being installed. */
export function memberFileContents(kind: keyof MemberFiles, read = readText): string {
  const intent = membershipIntent(read);
  if (intent) return intent[kind];
  try {
    return read(path.join(dataRoot(), kind + ".json"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "[]";
    throw err;
  }
}

function recoverMembership() {
  const intent = membershipIntent();
  if (!intent) return;
  for (const kind of ["invites", "users"] as const) {
    writeFileWhole(path.join(dataRoot(), kind + ".json"), intent[kind]);
  }
  fs.unlinkSync(membershipJournal());
  syncDirectory(dataRoot());
}

/** Caller holds the people lock. The intent rename commits both files. */
export function commitMembership(pair: MemberFiles) {
  if (!held.getStore()?.open) throw new Error("membership commit requires the people lock");
  writeFileWhole(membershipJournal(), JSON.stringify(pair));
  recoverMembership();
}

/** Commit a short set of private data-root files. Caller holds withDataLock.
 * Each destination is a fixed store name or a hashed HTTP receipt. */
export type FileWrites = Map<string, string>;
const changeJournal = () => path.join(dataRoot(), ".pending-data-change.json");
function applyDataFiles(entries: [string, string][]) {
  for (const [name, contents] of entries) {
    if (!/^(?:schedule\.json|\.schedule-recovery\.json|keys\.json|cli-logins\.json|restore-requests\.jsonl|\.restore-mail\.json|\.http-receipts\/[a-f0-9]{40}\.json)$/.test(name)) throw new Error("Unknown data journal destination");
    writeFileWhole(path.join(dataRoot(), name), contents);
  }
  fs.unlinkSync(changeJournal());
  syncDirectory(dataRoot());
}
function recoverDataFiles() {
  let intent: string;
  try { intent = fs.readFileSync(changeJournal(), "utf8"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  applyDataFiles(JSON.parse(intent));
}
export function commitDataFiles(writes: FileWrites) {
  if (!held.getStore()?.open) throw new Error("data commit requires the install lock");
  if (!writes.size) return;
  const entries = [...writes];
  writeFileWhole(changeJournal(), JSON.stringify(entries));
  applyDataFiles(entries);
}

/** Shared queue and receipt filenames contain no owner. Keep an unreadable record
 * outside the active store rather than deleting another organization's bytes. */
export function cleanupRecordOwner(file: string): string | undefined {
  const raw = fs.readFileSync(file, "utf8");
  try {
    const row = JSON.parse(raw);
    if (typeof row?.tenant === "string") return row.tenant;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  const dir = path.join(dataRoot(), ".corrupt-records", path.relative(dataRoot(), path.dirname(file)));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.renameSync(file, path.join(dir, path.basename(file) + "." + crypto.randomUUID()));
  syncDirectory(dir);
  syncDirectory(path.dirname(file));
  return undefined;
}
