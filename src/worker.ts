// The worker's own front door.
//
//   FOLDRUN_ROLE=worker node --experimental-strip-types foldrun-platform/src/worker.ts
//
// One process: boot, then drive runs, tick the scheduler and run the egress
// proxy — what foldrun-web/instrumentation.ts used to start from inside a
// Next.js server that served nothing. No dashboard, no React, no HTTP but
// the health endpoint below, which answers the same probes the manifests
// have always pointed at the worker (/healthz on 3900), so a rollout
// from the old image needs no manifest change.
//
// Shutdown is queue.ts's: on SIGTERM it stops claiming, hands every run it
// is driving back to the queue for the next worker to re-attach, releases
// its lease and exits.

// First: the log boundary (FOL-121), before anything that might print.
import "./ops-boot.ts";
import { refreshBedrock } from "./bedrock-catalogue.ts";
import { settingDef } from "./settings.ts";
import { opsLog, opsError, withOpsReason } from "../../foldrun-core/src/ops-log.ts";
import { boot, databaseWaitAt } from "./boot.ts";
import { databaseEnabled, databaseReady, databaseAnswersOutsidePool } from "./db.ts";
import { cacheEnabled, cacheReady } from "./cache.ts";
import { workerTickAge, oldestClaimRenewedAt } from "./queue.ts";
import { startHealth, withDeadline } from "./worker-health.ts";

const PORT = Number(process.env.FOLDRUN_WORKER_PORT) || 3900;

/** GET /healthz, answered from its own thread
 *  (worker-health.ts, FOL-18) so a main thread busy with synchronous work
 *  still answers: 503 before boot completes (a rolling update waits on
 *  it), 503 when the tick has gone stale or the main thread has been held
 *  past FOLDRUN_WORKER_BLOCKED_MS (the liveness probe replaces it). */
function serveHealth() {
  return startHealth({
    port: PORT,
    version: process.env.FOLDRUN_VERSION ?? null,
    tickAge: () => workerTickAge(),
    bootWaitAt: databaseWaitAt,
    claimRenewedAt: oldestClaimRenewedAt,
    checks: async () => {
      const pooled = databaseEnabled() ? databaseReady() : null;
      const [database, redis] = await Promise.all([
        pooled ? withDeadline(pooled) : Promise.resolve(null),
        cacheEnabled() ? withDeadline(cacheReady()) : Promise.resolve(null),
      ]);
      // Only while the pool's check fails: did the pooled query itself fail
      // within its own bounds (checkout 5 s, then the query 5 s; readiness's
      // 5 s deadline above is shorter, and a slow but working pool must not
      // count, Codex r6), and does the database answer a connection of its
      // own? Then the pool is stuck, and liveness may act.
      const poolWedged = database === false && pooled !== null && (await withDeadline(pooled, 11_000)) === false
        ? await withDeadline(databaseAnswersOutsidePool(), 6_000)
        : false;
      return { database, redis, poolWedged };
    },
  });
}

async function main(): Promise<void> {
  process.env.FOLDRUN_ROLE ??= "worker";
  if (process.env.FOLDRUN_ROLE !== "worker") {
    throw withOpsReason(new Error(`worker.ts runs the worker role; FOLDRUN_ROLE is "${process.env.FOLDRUN_ROLE}"`), "wrong_role");
  }
  const health = serveHealth();
  try {
    await boot("worker");
  } catch (err) {
    opsError("worker.boot_failed", err);
    await health.close();
    process.exit(1);
  }
  health.setReady();
  if (databaseEnabled() && settingDef("models.bedrock")) {
    const sync = () => refreshBedrock().catch(err => opsError("bedrock.refresh_failed", err));
    void sync();
    setInterval(sync, 6 * 60 * 60_000).unref();
  }
  opsLog("info", "worker.ready", { port: PORT });
}

void main();
