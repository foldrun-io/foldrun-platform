// The live-DB lock (live-db-lock.ts): a lock whose holder process is gone is
// taken over at once — a test file killed at its timeout never lets go, and
// every live-DB file after it waited 15 min and failed (22 Dec 2026). A lock
// a live process holds is still waited for. Two waiters that both see the
// dead holder never both end up holding it (23 Dec 2026, review).
//
//   node --test tests/live-db-lock.test.ts

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { attemptLiveDbLock, holdLiveDb, lockFile } from "./live-db-lock.ts";

const lockOf = (url: string) => path.join(os.tmpdir(), `foldrun-live-db-${crypto.createHash("sha256").update(url).digest("hex").slice(0, 16)}.lock`);

test("a lock left by a process that is gone is taken over at once, and given back", async () => {
  const url = `postgres://lock-test-${crypto.randomUUID()}/dead`;
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
  fs.writeFileSync(lockOf(url), `${gone}:deadbeef:crashed.test.ts`);
  const t0 = Date.now();
  const release = await holdLiveDb(url);
  assert.ok(Date.now() - t0 < 2_000, "not waited for");
  assert.match(fs.readFileSync(lockOf(url), "utf8"), new RegExp(`^${process.pid}:`), "now this process's");
  release();
  assert.equal(fs.existsSync(lockOf(url)), false);
});

test("a lock a live process holds is waited for", async (t) => {
  const url = `postgres://lock-test-${crypto.randomUUID()}/live`;
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  let waiting: Promise<() => void> | null = null;
  t.after(async () => {
    holder.kill("SIGKILL");
    // The wait goes on: with the holder gone it takes the lock, and gives it back here.
    if (waiting) (await waiting)();
    fs.rmSync(lockOf(url), { force: true });
  });
  await new Promise((r) => holder.once("spawn", r));
  fs.writeFileSync(lockOf(url), `${holder.pid}:cafef00d:holding.test.ts`);
  waiting = holdLiveDb(url);
  const got = await Promise.race([waiting.then(() => true), new Promise((r) => setTimeout(() => r(false), 1_000))]);
  assert.equal(got, false, "still the live holder's");
  assert.match(fs.readFileSync(lockOf(url), "utf8"), /^\d+:cafef00d:/);
});

test("two waiters that both read the dead holder: the second never removes the first's new lock", (t) => {
  const file = lockFile(`postgres://lock-test-${crypto.randomUUID()}/race`);
  t.after(() => {
    mock.restoreAll();
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.takeover`, { force: true });
  });
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
  const dead = `${gone}:deadbeef:crashed.test.ts`;
  fs.writeFileSync(file, dead);
  const first = `${process.pid}:11111111:first.test.ts`;
  const second = `${process.pid}:22222222:second.test.ts`;
  // The second waiter reads the lock, sees the dead holder and reads it again
  // before removing it. Right after that read, the first waiter runs: the
  // interleaving the old check-then-remove lost (it removed the first's lock).
  const read = fs.readFileSync;
  let reads = 0;
  let firstGot = false;
  mock.method(fs, "readFileSync", function (this: unknown, ...args: Parameters<typeof fs.readFileSync>) {
    const out = read.apply(fs, args);
    if (args[0] === file && ++reads === 2) {
      mock.restoreAll();
      firstGot = attemptLiveDbLock(file, first) || attemptLiveDbLock(file, first);
    }
    return out;
  });
  let secondGot = attemptLiveDbLock(file, second);
  mock.restoreAll();
  for (let i = 0; i < 3 && !secondGot; i++) secondGot = attemptLiveDbLock(file, second);
  assert.equal(firstGot && secondGot, false, "never both");
  assert.equal(firstGot || secondGot, true, "one of them has it");
  assert.equal(read(file, "utf8"), firstGot ? first : second, "the lock file is its holder's");
  assert.equal(fs.existsSync(`${file}.takeover`), false, "the guard is let go");
});

test("a takeover guard left behind long ago is said, never taken over", (t) => {
  const file = lockFile(`postgres://lock-test-${crypto.randomUUID()}/guard`);
  t.after(() => {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.takeover`, { force: true });
  });
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout.toString();
  fs.writeFileSync(file, `${gone}:deadbeef:crashed.test.ts`);
  fs.writeFileSync(`${file}.takeover`, gone);
  assert.equal(attemptLiveDbLock(file, `${process.pid}:33333333:x.test.ts`), false, "a fresh guard is waited for");
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(`${file}.takeover`, old, old);
  assert.throws(() => attemptLiveDbLock(file, `${process.pid}:33333333:x.test.ts`), /takeover is \d+ s old.*delete it/);
});
