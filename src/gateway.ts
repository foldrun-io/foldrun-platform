// The gateway role (10 Nov 2026): foldrun's LLM gateway on its own pods,
// apart from the egress proxy that runs' model calls go through, so coding
// traffic and runs never slow each other and each scales on its own.
//
//   FOLDRUN_ROLE=gateway node src/gateway.ts
//
// Its own image (the Dockerfile's `gateway` target): Node and this code, no
// kubectl. The door itself is gateway-door.ts; this file boots the platform
// the minimal way (boot.ts: settings and the sealed provider keys, no
// migration, no loops, no records move), serves the health answer the probes
// read, and drains open streams on SIGTERM.
//
//   FOLDRUN_GATEWAY_PORT   the door (8091)
//   FOLDRUN_WORKER_PORT    health (3900), /healthz
//   FOLDRUN_GATEWAY_DRAIN_MS how long open streams may finish (10 min)

// First: the log boundary (FOL-121), before anything that might print.
import "./ops-boot.ts";
import { startCustomerBeats } from "./tracked-customers.ts";
import { opsLog, opsError, withOpsReason } from "../../foldrun-core/src/ops-log.ts";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { boot } from "./boot.ts";
import { databaseEnabled } from "./db.ts";
import { gatewayMetricsText } from "./gateway-observe.ts";
import { drainPromptFlags, prunePromptFlags } from "./prompt-flags.ts";
import { flushGatewayCalls, GATEWAY_CALLS_FLUSH_MS, pruneGatewayCalls } from "./gateway-calls.ts";
import { pruneGatewayTrace } from "./gateway-trace.ts";
import { drainDirectTools, startGatewayDoor, stopGatewayDoor } from "./gateway-door.ts";
import { sweepToolCalls } from "./tool-calls.ts";
import { billing } from "./billing.ts";

const PORT = Number(process.env.FOLDRUN_WORKER_PORT) || 3900;
const DRAIN_MS = Number(process.env.FOLDRUN_GATEWAY_DRAIN_MS) || 10 * 60_000;

let ready = false;
let draining = false;

/** The health answer, apart from the server so a test can read it. Ready
 *  once the door listens; 503 while draining, so the Service stops sending
 *  new calls before the open ones are cut. The gateway reads its keys from
 *  the database: without one it serves nothing. */
export function gatewayHealth(state: { ready: boolean; draining: boolean }): { status: number; body: Record<string, unknown> } {
  const ok = state.ready && !state.draining && databaseEnabled();
  return {
    status: ok ? 200 : 503,
    body: { ok, role: "gateway", version: process.env.FOLDRUN_VERSION ?? null, draining: state.draining, database: databaseEnabled() },
  };
}

function serveHealth(): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && /^\/metrics\/?$/.test(req.url ?? "")) {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(gatewayMetricsText().join("\n") + "\n");
      return;
    }
    if (req.method !== "GET" || !/^\/healthz\/?$/.test(req.url ?? "")) {
      res.writeHead(404).end();
      return;
    }
    const { status, body } = gatewayHealth({ ready, draining });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(PORT, "0.0.0.0");
  return server;
}

async function main(): Promise<void> {
  process.env.FOLDRUN_ROLE ??= "gateway";
  if (process.env.FOLDRUN_ROLE !== "gateway") {
    throw withOpsReason(new Error(`gateway.ts runs the gateway role; FOLDRUN_ROLE is "${process.env.FOLDRUN_ROLE}"`), "wrong_role");
  }
  const health = serveHealth();
  try {
    await boot("gateway");
    const { port } = await startGatewayDoor();
    // This role records end customers (plan limits slice 1b): its beat says
    // so, and a long silence of it resets the tracking marker.
    startCustomerBeats("gateway");
    ready = true;
    setInterval(() => void flushGatewayCalls(), GATEWAY_CALLS_FLUSH_MS).unref();
    setInterval(() => void pruneGatewayCalls().catch(() => {}), 3_600_000).unref();
    setInterval(() => void prunePromptFlags().catch(() => {}), 3_600_000).unref();
    setInterval(() => void pruneGatewayTrace().catch(() => {}), 600_000).unref();
    // The direct tool calls a dead replica left (FOL-520): ended unknown and their holds given back, inside the
    // fifteen minutes before model-usage's own sweep would charge an open hold at its price.
    setInterval(() => void sweepToolCalls().catch((err) => opsError("gateway.tool_call_sweep_failed", err)), 60_000).unref();
    // New Claude models (26 Dec 2026): looked for a minute after the start, then asked every half hour whether it is
    // time again. One pod looks, a few times a day.
    const discover = () => void billing().discoverModels?.().catch((err) => opsError("gateway.claude_models_failed", err));
    setTimeout(discover, 60_000 + Math.random() * 60_000).unref();
    setInterval(discover, 1_800_000).unref();
    opsLog("info", "gateway.ready", { port });
  } catch (err) {
    opsError("gateway.boot_failed", err);
    health.close();
    process.exit(1);
  }
  process.once("SIGTERM", async () => {
    draining = true;
    opsLog("info", "gateway.draining", { signal: "SIGTERM", secs: Math.round(DRAIN_MS / 1000) });
    const started = Date.now();
    const clean = await stopGatewayDoor(DRAIN_MS);
    // A 202's work runs on after its caller left: given what is left of the drain to end (FOL-520).
    await drainDirectTools(Math.max(0, DRAIN_MS - (Date.now() - started))).catch(() => false);
    await flushGatewayCalls().catch(() => {});
    await drainPromptFlags(10_000).catch(() => {}); // a check has six seconds, then its row
    opsLog("info", "gateway.exiting", { outcome: clean ? "drained" : "deadline" });
    health.close();
    process.exit(0);
  });
}

// Started as the main module only, so a test can import gatewayHealth.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    opsError("gateway.crashed", err);
    process.exit(1);
  });
}
