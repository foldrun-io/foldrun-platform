// One live-Postgres test file at a time. The test runner runs files in
// parallel, and postgres-live.test.ts drops every table before it migrates
// while postgres-live-billing.test.ts (foldrun-admin) truncates the ledger:
// against one FOLDRUN_TEST_DATABASE_URL they must take turns. So every file
// that reaches the database calls this before its first query — a file
// that migrates at the top level moves that into a before() hook added
// after this one (FOL-92: status.test.ts read an empty table that way). The lock is a
// file per database, created exclusively and holding this process's token.
// A lock older than STALE_MS is not stolen — an old file does not prove its
// holder died — so the run fails with what to delete instead. A lock whose
// holder process is gone IS taken over at once: a file killed at its test
// timeout (or crashed) never runs its after(), and every live-DB file after
// it used to wait 15 min and then fail (22 Dec 2026: 4 admin files, 20 min).
// The lock names its holder (pid and file), so what died is said. Two
// waiters can see the same dead holder: one removes it and takes the lock,
// and the other must not then remove that new, live lock (23 Dec 2026,
// review). So a takeover is done only while holding a second file, the
// takeover guard (created exclusively): with it held, the lock can change
// only by its own holder letting go, and a dead one cannot, so the token
// read under the guard is still the one removed.

import { before, after } from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STALE_MS = 15 * 60_000;

/** A test that takes the lock itself (holdLiveDb) waits for the files ahead
 *  of it inside its own time: give it this, not --test-timeout's limit, or it
 *  times out waiting — or just after taking the lock, and leaves holding it. */
export const LIVE_DB_WAIT_MS = STALE_MS + 5 * 60_000;

/** Take the lock now and give back what releases it: for a test that reaches the database in one case of a file that is otherwise
 *  not about it (gateway-door, server-tools), so the others wait only for that case. */
export async function holdLiveDb(url: string | undefined): Promise<() => void> {
  if (!url) return () => {};
  const file = lockFile(url);
  const token = `${process.pid}:${crypto.randomBytes(8).toString("hex")}:${path.basename(process.argv[1] ?? "")}`;
  while (!attemptLiveDbLock(file, token)) await new Promise((r) => setTimeout(r, 250));
  return () => {
    // Only our own lock: never one a later run took.
    try {
      if (fs.readFileSync(file, "utf8") === token) fs.rmSync(file, { force: true });
    } catch {
      // already gone
    }
  };
}

/** The lock file for one database URL. */
export function lockFile(url: string): string {
  return path.join(os.tmpdir(), `foldrun-live-db-${crypto.createHash("sha256").update(url).digest("hex").slice(0, 16)}.lock`);
}

/** A takeover guard older than this was left by a process killed inside the
 *  few synchronous calls it is held for: said, never taken over. */
const GUARD_STALE_MS = 60_000;

/** One try, synchronous: true when the lock is now `token`'s; false to wait
 *  and try again. A dead holder's lock is removed under the takeover guard. */
export function attemptLiveDbLock(file: string, token: string): boolean {
  for (;;) {
    try {
      fs.writeFileSync(file, token, { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const held = readHolder(file);
    if (held && !alive(held.pid)) {
      if (!takeOver(file, held)) return false; // another waiter is taking it over: wait
      continue;
    }
    let age = 0;
    try {
      age = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      continue; // released between the two calls: take it now
    }
    if (age > STALE_MS) {
      throw new Error(`${file} is ${Math.round(age / 60_000)} min old — another live-DB test run, or a crashed one. If none is running, delete it and run again.`);
    }
    return false;
  }
}

/** Remove a dead holder's lock, holding the takeover guard while the token is
 *  read again and the file removed. False when another waiter holds the guard. */
function takeOver(file: string, dead: { token: string; pid: number; what: string }): boolean {
  const guard = `${file}.takeover`;
  try {
    fs.writeFileSync(guard, `${process.pid}`, { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    let age = 0;
    try {
      age = Date.now() - fs.statSync(guard).mtimeMs;
    } catch {
      return true; // let go between the two calls: look again now
    }
    if (age > GUARD_STALE_MS) throw new Error(`${guard} is ${Math.round(age / 1000)} s old: a live-DB test was killed while taking over the lock. If no test run is going, delete it and run again.`);
    return false;
  }
  try {
    if (readHolder(file)?.token === dead.token) {
      fs.rmSync(file, { force: true });
      console.error(`live-db lock: its holder ${dead.what || "a test file"} (pid ${dead.pid}) is gone without letting go; taken over`);
    }
  } finally {
    fs.rmSync(guard, { force: true });
  }
  return true;
}

/** The lock's holder as its file says, or null (gone, or being written). */
function readHolder(file: string): { token: string; pid: number; what: string } | null {
  try {
    const token = fs.readFileSync(file, "utf8");
    const [pid, , what = ""] = token.split(":");
    return Number(pid) > 0 ? { token, pid: Number(pid), what } : null;
  } catch {
    return null;
  }
}

/** Is that process still there? (The lock's folder is this machine's own.) */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function takeTurnsOnLiveDb(url: string | undefined): void {
  if (!url) return;
  let release = () => {};
  // No hook timeout on the wait: the files queued ahead of this one may take
  // longer than --test-timeout (180 s then) between them — with foldrun-admin laid
  // over, there are enough live-DB files that later ones timed out in this
  // hook, some right after taking the lock, and left holding it (22 Dec 2026).
  // The wait is bounded by STALE_MS instead. --test-timeout holds for a whole
  // file too, this wait included, so `npm test` gives 15 min: at 180 s a slow
  // machine lost admission-load (2-3 min) and two files waiting behind it,
  // with every test in them passing (dev build, 25 Dec 2026).
  before(async () => {
    release = await holdLiveDb(url);
  }, { timeout: Infinity });
  after(() => release());
}
