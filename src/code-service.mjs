#!/usr/bin/env node
// The code service (FOL-303, code_run): one call of untrusted code, in a pod
// of its own on the slim runner image, under gVisor, with no network at all.
//
// One pod per call (owner, 1 Dec 2026, D2): the worker (code-jobs.ts) makes
// the pod, sends ONE POST /call and deletes the pod. A second call to the
// same pod is refused, so a retry can never reach a sandbox that already ran.
//
// Who may call: only the worker that made the pod. FOLDRUN_CODE_TOKEN_ID is
// the SHA-256 of a token only that worker holds; a call whose
// x-foldrun-code-token does not hash to it is refused. The pod's network
// policy (code-pods.ts) admits only the worker and lets nothing out — no
// DNS, no cluster service, no metadata address.
//
// The wire, one call:
//   POST /call   x-foldrun-code-token: <token>   body: JSON
//     { command: "<bash script>", timeout_s: <n> }
//   → anything but 200: the call did not start
//   → 200, NDJSON: {t:"start", at} · {t:"out"|"err", d} · {t:"exit", code,
//     signal, timed_out, secs, out_bytes, err_bytes}, or {t:"not_started"}
//     when the process never came to be. `secs` is the pod's own count, shown
//     only: what is charged is the WORKER's clock, from this "start" to this
//     "exit" (the command shares the pod and could stop this program, so
//     nothing this program says decides a price). A stream that ends without
//     "exit" was cut off.
//
// The execution budget starts when the command starts (D4): the pod's own
// start-up never uses it. Output is capped as it is read (D7): past the cap
// it is counted, not kept.
//
// Runs on the runner image's Node, no packages of its own.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const PORT = Number(process.env.FOLDRUN_CODE_PORT) || 3200;
const TOKEN_ID = (process.env.FOLDRUN_CODE_TOKEN_ID ?? "").trim().toLowerCase();
const WORK = process.env.FOLDRUN_CODE_WORK || "/work";
/** The longest a command may run, whatever a call asks (the worker's own ceiling, plus none). */
const TIMEOUT_MAX_S = Number(process.env.FOLDRUN_CODE_TIMEOUT_MAX_S) || 900;
/** The worst JSON escaping of the gateway's 64 KiB command (6 bytes a byte, "\u0000") with room to spare: the pod
 *  never refuses a script the gateway accepted and held a price for. */
const BODY_MAX = 512 * 1024;
/** Each stream kept up to this; the rest counted, never sent. */
export const STREAM_MAX = Number(process.env.FOLDRUN_CODE_STREAM_MAX) || 100 * 1024;
let used = false;

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

export function tokenMatches(token, id = TOKEN_ID) {
  if (!id || typeof token !== "string" || !/^[A-Za-z0-9_-]{16,}$/.test(token)) return false;
  const a = Buffer.from(sha256(token), "hex");
  const b = Buffer.from(id, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The environment the command runs with: a fixed base and nothing from the
 *  call — no proxy, no token, no variable that steers a program. */
export function commandEnv(work = WORK) {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: path.join(work, "home"),
    TMPDIR: path.join(work, "tmp"),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

function refuse(res, status, message) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { type: "code", message } }));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > BODY_MAX) throw Object.assign(new Error(`a call is at most ${BODY_MAX} bytes`), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function call(req, res, opts) {
  if (!tokenMatches(String(req.headers["x-foldrun-code-token"] ?? ""), opts.tokenId)) return refuse(res, 403, "code service: this pod serves another job");
  if (used) return refuse(res, 409, "code service: this pod has answered its one call");
  used = true;
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return refuse(res, err.status ?? 400, `code service: ${err.status ? err.message : "the body is JSON {command, timeout_s}"}`);
  }
  const command = body?.command;
  const timeoutS = Number(body?.timeout_s);
  if (typeof command !== "string" || !command || command.includes("\0")) return refuse(res, 400, "code service: command is a non-empty string");
  if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > (opts.timeoutMaxS ?? TIMEOUT_MAX_S)) return refuse(res, 400, "code service: timeout_s is a whole number of seconds within the limit");
  const work = opts.work ?? WORK;
  try {
    for (const d of [work, path.join(work, "home"), path.join(work, "tmp")]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  } catch {
    return refuse(res, 503, "code service: its scratch space is not writable");
  }
  res.writeHead(200, { "content-type": "application/x-ndjson" });
  const send = (o) => { if (!res.destroyed) res.write(JSON.stringify(o) + "\n"); };
  const notStarted = (why) => {
    // Never started: said as a start-failure with no time, so the worker charges it nothing.
    send({ t: "not_started", why });
    res.end();
  };
  let child;
  try {
    child = spawn("/bin/bash", ["-c", command], { cwd: work, env: commandEnv(work), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    return notStarted(err?.code ?? "error");
  }
  // "start" only once the process exists (its spawn event): a spawn that fails
  // reports through `error` first and is a start failure, never a run.
  const spawned = await new Promise((ok) => {
    child.once("spawn", () => ok(true));
    child.once("error", () => ok(false));
  });
  if (!spawned) return notStarted("spawn_failed");
  const t0 = process.hrtime.bigint();
  send({ t: "start", at: Date.now() });
  const bytes = { out: 0, err: 0 };
  const pass = (t) => (d) => {
    const before = bytes[t];
    bytes[t] += d.length;
    if (before >= (opts.streamMax ?? STREAM_MAX)) return;
    const keep = d.subarray(0, Math.max(0, (opts.streamMax ?? STREAM_MAX) - before));
    if (keep.length) send({ t, d: keep.toString("base64") });
  };
  child.stdout.on("data", pass("out"));
  child.stderr.on("data", pass("err"));
  let timedOut = false;
  // The whole process group goes: what the command started does not outlive it.
  const kill = () => {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutS * 1000);
  // The worker gone (a cancel, a lost connection): the command stops.
  res.on("close", () => { if (child.exitCode === null && child.signalCode === null) kill(); });
  const end = await new Promise((ok) => {
    let done = false;
    const fin = (code, signal) => { if (!done) { done = true; ok({ code, signal }); } };
    child.on("error", () => fin(null, null));
    child.on("close", (code, signal) => fin(code, signal));
  });
  clearTimeout(timer);
  kill();
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  send({ t: "exit", code: end.code, signal: end.signal, timed_out: timedOut, secs, out_bytes: bytes.out, err_bytes: bytes.err });
  res.end();
}

export function startCodeService(port = PORT, opts = {}) {
  const server = http.createServer((req, res) => {
    const url = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && url === "/healthz") { res.writeHead(200).end("ok"); return; }
    if (req.method !== "POST" || url !== "/call") return refuse(res, 404, "code service: POST /call");
    call(req, res, opts).catch((err) => {
      if (!res.headersSent) refuse(res, 500, `code service: ${err?.message ?? err}`);
      else res.end();
    });
  });
  return new Promise((ok) => server.listen(port, opts.host ?? "0.0.0.0", () => ok(server)));
}

/** For tests: a fresh service with its own one-call mark. */
export function resetCodeServiceForTests() {
  used = false;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  if (!TOKEN_ID) {
    console.error("code service: FOLDRUN_CODE_TOKEN_ID is required");
    process.exit(1);
  }
  const s = await startCodeService();
  console.error("code service: listening");
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => s.close(() => process.exit(0)));
}
