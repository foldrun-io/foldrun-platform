// The live-DB lock (live-db-lock.ts): a lock whose holder process is gone is
// taken over at once — a test file killed at its timeout never lets go, and
// every live-DB file after it waited 15 min and failed (22 Dec 2026). A lock
// a live process holds is still waited for.
//
//   node --test tests/live-db-lock.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { holdLiveDb } from "./live-db-lock.ts";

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
