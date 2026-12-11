// FOL-18: the worker's probe is answered from its own thread, so a main
// thread held by synchronous work still answers — busy is reported, and
// only a loop held past FOLDRUN_WORKER_BLOCKED_MS is a 503.
//
//   node --test tests/worker-health.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { healthVerdict, livenessVerdict, startHealth, withDeadline, type HealthSnapshot } from "../src/worker-health.ts";

const limits = { staleMs: 180_000, blockedMs: 600_000, bootMs: 900_000, databaseDownMs: 120_000, claimSafeMs: 1_500_000 };
const now = 10_000_000;
const fresh: HealthSnapshot = { ready: true, loopBeatAt: now - 500, tickAt: now - 1_000, database: true, redis: null, checkedAt: now - 2_000, databaseUpSince: now - 3_600_000, bootWaitAt: 0, poolWedgedSince: 0, claimRenewedAt: 0 };

test("the verdict: ready and fresh is ok; before boot is not", () => {
  const v = healthVerdict(fresh, now, limits);
  assert.equal(v.ok, true);
  assert.equal(v.blocked, false);
  assert.equal(v.stale, false);
  assert.equal(v.checkedAgeMs, 2_000);
  assert.equal(healthVerdict({ ...fresh, ready: false }, now, limits).ok, false);
});

test("a busy loop is reported, not failed: its stale tick is not counted until it is blocked", () => {
  const busy = { ...fresh, loopBeatAt: now - 240_000, tickAt: now - 241_000 };
  const v = healthVerdict(busy, now, limits);
  assert.equal(v.ok, true, "four minutes of synchronous work is busy, not dead");
  assert.equal(v.loopLagMs, 240_000);
  assert.equal(v.stale, false);
  const stuck = healthVerdict({ ...busy, loopBeatAt: now - 601_000 }, now, limits);
  assert.equal(stuck.ok, false);
  assert.equal(stuck.blocked, true);
});

test("a loop that runs but whose ticks stopped is stale, as before", () => {
  const v = healthVerdict({ ...fresh, tickAt: now - 181_000 }, now, limits);
  assert.equal(v.stale, true);
  assert.equal(v.ok, false);
});

test("a database or Redis that did not answer is not ok; one not configured is fine", () => {
  assert.equal(healthVerdict({ ...fresh, database: false }, now, limits).ok, false);
  assert.equal(healthVerdict({ ...fresh, redis: false }, now, limits).ok, false);
  assert.equal(healthVerdict({ ...fresh, database: null, redis: null }, now, limits).ok, true);
});

test("checks that stop answering are not read as fine", async () => {
  assert.equal(healthVerdict({ ...fresh, checkedAt: 0 }, now, limits).ok, false, "no check yet");
  assert.equal(healthVerdict({ ...fresh, checkedAt: now - 61_000 }, now, limits).ok, false, "checks stopped while the loop runs");
  assert.equal(
    healthVerdict({ ...fresh, loopBeatAt: now - 120_000, tickAt: now - 121_000, checkedAt: now - 121_000 }, now, limits).ok,
    true,
    "a held loop cannot check; that is the busy case, not a dead database",
  );
  assert.equal(await withDeadline(new Promise<boolean>(() => {}), 50), false, "a check that hangs is down");
  assert.equal(await withDeadline(Promise.reject(new Error("refused")), 50), false);
  assert.equal(await withDeadline(Promise.resolve(true), 50), true);
});

test("liveness: a database or Redis that does not answer never kills the worker (11 Dec 2026)", async () => {
  // RDS restarting: the database check fails, the ticks fail with it and go stale.
  const dbDown = { ...fresh, database: false, databaseUpSince: 0, tickAt: now - 400_000 };
  assert.equal(healthVerdict(dbDown, now, limits).ok, false, "readiness takes it out of service");
  const l = livenessVerdict(dbDown, now, limits);
  assert.equal(l.alive, true, "liveness leaves it running");
  assert.equal(l.reason, null);
  assert.equal(livenessVerdict({ ...fresh, redis: false, tickAt: now - 400_000 }, now, limits).alive, true, "Redis down, the same");
  assert.equal(livenessVerdict({ ...fresh, checkedAt: now - 120_000 }, now, limits).alive, true, "checks that hang are a store's trouble, not the process's");
  // Codex r9-r11: a claim unrenewed for the stale window less five minutes restarts the worker, so no booting
  // worker hands it out by age while this one still drives it. The claims' own renewals are the clock.
  assert.equal(livenessVerdict({ ...dbDown, claimRenewedAt: now - 1_400_000 }, now, limits).alive, true, "a claim 23 minutes unrenewed: ridden out");
  const past = livenessVerdict({ ...dbDown, claimRenewedAt: now - 1_501_000 }, now, limits);
  assert.deepEqual([past.alive, past.reason], [false, "claims_unrenewed"]);
  assert.equal(livenessVerdict({ ...fresh, claimRenewedAt: now - 1_501_000 }, now, limits).alive, false, "a passing health check renews nothing");
  assert.equal(livenessVerdict({ ...dbDown, ready: false, tickAt: 0, claimRenewedAt: 0 }, now, limits).alive, true, "a worker driving nothing waits however long");
  // Codex r12: the deadline stays above two renewal intervals for a short stale window.
  const { healthLimits } = await import("../src/worker-health.ts");
  assert.equal(healthLimits({}).claimSafeMs, 1_500_000, "default: 30 min window less 5");
  for (const stale of [75_000, 360_000, 1_800_000, 7_200_000]) {
    const safe = healthLimits({ FOLDRUN_CLAIM_STALE_MS: String(stale) }).claimSafeMs;
    const renew = Math.max(10_000, Math.floor(stale / 3));
    assert.ok(safe < stale, `${stale}: inside the window (${safe})`);
    assert.ok(safe > 2 * renew, `${stale}: above two renewals (${safe})`);
  }
  // Codex r3: the pool's check fails but the database answers a connection of its own: this process's pool is stuck.
  const wedged = livenessVerdict({ ...dbDown, poolWedgedSince: now - 30_000 }, now, limits);
  assert.deepEqual([wedged.alive, wedged.reason], [false, "stale"], "a wedged pool with stale ticks is replaced");
  const brief = { ...fresh, database: false, databaseUpSince: 0, poolWedgedSince: now - 30_000 };
  assert.equal(livenessVerdict(brief, now, limits).alive, true, "wedged for 30 s but still ticking: busy, not yet");
  // Codex r4/r5: every run slot stuck on the pool, so ticks claim nothing and still finish: replaced after
  // blockedMs, not before (a pool busy with long transactions for minutes is readiness's matter).
  assert.equal(livenessVerdict({ ...brief, poolWedgedSince: now - 300_000 }, now, limits).alive, true, "five minutes busy: not yet");
  const long = livenessVerdict({ ...brief, poolWedgedSince: now - 601_000 }, now, limits);
  assert.deepEqual([long.alive, long.reason], [false, "pool_wedged"]);
  // Codex r7: checks that stopped publishing are no evidence the stores answer.
  assert.equal(livenessVerdict({ ...brief, poolWedgedSince: now - 601_000, checkedAt: now - 120_000 }, now, limits).alive, true, "a stale wedge sample does not kill");
  assert.equal(livenessVerdict({ ...fresh, tickAt: now - 181_000, checkedAt: now - 120_000 }, now, limits).alive, true, "a stale tick with old checks: the stores are unknown");
  assert.equal(livenessVerdict({ ...fresh, tickAt: now - 181_000, checkedAt: 0, database: null }, now, limits).alive, true, "no check yet");
});

test("liveness: a stuck loop, a stale tick with the stores up, and a boot stuck with the database up still kill", () => {
  const blocked = livenessVerdict({ ...fresh, loopBeatAt: now - 601_000 }, now, limits);
  assert.deepEqual([blocked.alive, blocked.reason], [false, "blocked"]);
  const stale = livenessVerdict({ ...fresh, tickAt: now - 181_000 }, now, limits);
  assert.deepEqual([stale.alive, stale.reason], [false, "stale"]);
  const booting = { ...fresh, ready: false, tickAt: 0 };
  assert.equal(livenessVerdict({ ...booting, databaseUpSince: now - 60_000 }, now, limits).alive, true, "a boot in progress is alive");
  assert.equal(livenessVerdict({ ...booting, database: false, databaseUpSince: 0 }, now, limits).alive, true, "a boot waiting out the database is alive however long");
  // Codex r1: an hour spent waiting for the database, then the database back a minute ago: boot is recovering, not stuck.
  assert.equal(livenessVerdict({ ...booting, databaseUpSince: now - 60_000 }, now, limits).alive, true, "the wait does not count against the boot");
  assert.equal(livenessVerdict({ ...booting, databaseUpSince: 0, database: null, checkedAt: 0 }, now, limits).alive, true, "no check yet");
  // Codex r2: the pool answers but boot keeps retrying (the migration lock, the direct connection): waiting, not stuck.
  assert.equal(livenessVerdict({ ...booting, databaseUpSince: now - 3_600_000, bootWaitAt: now - 20_000 }, now, limits).alive, true, "boot retried 20 s ago");
  // Codex r8: an old good sample with checks that stopped publishing is no evidence.
  assert.equal(livenessVerdict({ ...booting, databaseUpSince: now - 901_000, checkedAt: now - 120_000 }, now, limits).alive, true);
  const stuck = livenessVerdict({ ...booting, databaseUpSince: now - 901_000, bootWaitAt: now - 1_000_000 }, now, limits);
  assert.deepEqual([stuck.alive, stuck.reason], [false, "boot_stuck"]);
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

/** Fetch the probe from a child process after `delayMs`, while THIS thread
 *  is held in spawnSync — the shape of the 6 Oct freeze. */
function probeWhileBlocked(port: number, delayMs: number): { status: number; body: Record<string, unknown> } {
  const script = `setTimeout(async () => { const r = await fetch("http://127.0.0.1:${port}/healthz"); console.log(JSON.stringify({ status: r.status, body: await r.json() })); }, ${delayMs});`;
  const out = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim());
}

test("the thread answers while the main thread is blocked, and says 503 once it has been held too long", async () => {
  const prev = process.env.FOLDRUN_WORKER_BLOCKED_MS;
  process.env.FOLDRUN_WORKER_BLOCKED_MS = "3000";
  const port = await freePort();
  const h = startHealth({ port, version: "vtest", tickAge: () => 0, checks: async () => ({ database: null, redis: null }) });
  try {
    let first: Response | null = null;
    for (let i = 0; i < 50 && !first; i++) {
      first = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null);
      if (!first) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(first?.status, 503, "not ready before boot says so");
    h.setReady();
    const ok = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as Record<string, unknown>;
    assert.equal(body.role, "worker");
    assert.equal(body.version, "vtest");

    // How long this thread is held includes the child's own start-up,
    // which is 0.1 s on a laptop and was 14 s under emulation — so the
    // answer is checked against the lag it reports, not a guessed one.
    const busy = probeWhileBlocked(port, 1_500);
    const lag = Number(busy.body.loopLagMs);
    assert.ok(lag >= 1_000, `answered while held, with the lag: ${JSON.stringify(busy.body)}`);
    assert.equal(busy.status, lag > 3_000 ? 503 : 200, `busy until the limit, blocked past it: ${JSON.stringify(busy.body)}`);
    assert.equal(busy.body.blocked, lag > 3_000);

    const stuck = probeWhileBlocked(port, 4_500);
    assert.equal(stuck.status, 503, `held past the limit: ${JSON.stringify(stuck.body)}`);
    assert.equal(stuck.body.blocked, true);

    await new Promise((r) => setTimeout(r, 1_200));
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200, "back to ok once the loop runs again");
  } finally {
    await h.close();
    if (prev === undefined) delete process.env.FOLDRUN_WORKER_BLOCKED_MS;
    else process.env.FOLDRUN_WORKER_BLOCKED_MS = prev;
  }
});

test("the probe header picks liveness on the same port: database down is 503 for readiness, 200 for liveness", async () => {
  const port = await freePort();
  const h = startHealth({ port, version: "vtest", tickAge: () => 0, checks: async () => ({ database: false, redis: null }) });
  try {
    let first: Response | null = null;
    for (let i = 0; i < 50 && !first; i++) {
      first = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null);
      if (!first) await new Promise((r) => setTimeout(r, 100));
    }
    const live = () => fetch(`http://127.0.0.1:${port}/healthz`, { headers: { "x-foldrun-probe": "live" } });
    assert.equal((await live()).status, 200, "booting with the database down: alive");
    h.setReady();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 503, "readiness: the database does not answer");
    const l = await live();
    assert.equal(l.status, 200, "liveness: not a reason to restart");
    const body = (await l.json()) as Record<string, unknown>;
    assert.equal(body.alive, true);
    assert.equal(body.database, false);
  } finally {
    await h.close();
  }
});

test("a database that stays down is one error line (worker.database_unreachable), and one info line when it is back", async () => {
  const prev = process.env.FOLDRUN_WORKER_DATABASE_DOWN_MS;
  process.env.FOLDRUN_WORKER_DATABASE_DOWN_MS = "1";
  // With no ops boundary (a test), opsLog writes readable text: error lines to console.error, info to console.log.
  const errors: string[] = [];
  const infos: string[] = [];
  const { error, log } = console;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  console.log = (...a: unknown[]) => { infos.push(a.map(String).join(" ")); };
  let database = false;
  const port = await freePort();
  const h = startHealth({ port, version: "vtest", tickAge: () => 0, checks: async () => ({ database, redis: null }) });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const count = (lines: string[], event: string) => lines.filter((l) => l.includes(event)).length;
  try {
    await settle();
    h.setReady(); // a second check, past the 1 ms limit
    await settle();
    h.setReady();
    await settle();
    assert.equal(count(errors, "worker.database_unreachable"), 1, `once a minute at most, as an error: ${errors.join("\n")}`);
    database = true;
    h.setReady();
    await settle();
    assert.equal(count(infos, "worker.database_back"), 1);
    h.setReady();
    await settle();
    assert.equal(count(errors, "worker.database_unreachable"), 1, "not again while it answers");
  } finally {
    console.error = error;
    console.log = log;
    await h.close();
    if (prev === undefined) delete process.env.FOLDRUN_WORKER_DATABASE_DOWN_MS;
    else process.env.FOLDRUN_WORKER_DATABASE_DOWN_MS = prev;
  }
});
