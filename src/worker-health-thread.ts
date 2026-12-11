// The thread that answers the worker's probes (worker-health.ts). It reads
// only the shared slots the main thread writes, so a main thread held by
// synchronous work cannot stop it answering.
//
//   GET /healthz: 200 when ok, else 503, with
//   { ok, role, version, database, redis, tickAgeMs, stale, loopLagMs,
//     blocked, checkedAgeMs }
//   GET /healthz with x-foldrun-probe: live (the liveness and startup
//   probes): 200 unless a restart would help (livenessVerdict), with
//   { alive, reason } added.

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import http from "node:http";
import { workerData } from "node:worker_threads";
import { healthVerdict, livenessVerdict, readSnapshot, PROBE_HEADER, type HealthLimits } from "./worker-health.ts";

const { slots, port, version, limits, startedAt } = workerData as {
  slots: BigInt64Array;
  port: number;
  version: string | null;
  limits: HealthLimits;
  startedAt: number;
};

const server = http.createServer((req, res) => {
  if (req.method !== "GET" || !/^\/healthz\/?$/.test(req.url ?? "")) {
    res.writeHead(404).end();
    return;
  }
  if (req.headers[PROBE_HEADER] === "live") {
    const l = livenessVerdict(readSnapshot(slots), Date.now(), limits, startedAt);
    res.writeHead(l.alive ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ role: "worker", version, ...l }));
    return;
  }
  const v = healthVerdict(readSnapshot(slots), Date.now(), limits);
  res.writeHead(v.ok ? 200 : 503, { "content-type": "application/json" });
  res.end(JSON.stringify({ role: "worker", version, ...v }));
});
server.on("error", (err) => {
  // A port that cannot be bound is fatal for the thread; the main thread
  // starts it again, and says so in the log each time.
  opsError("worker.health_listen_failed", err);
  process.exit(1);
});
server.listen(port, "0.0.0.0");
