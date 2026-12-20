/**
 * Internal egress protocol beside POST /live/<lease>. No public version,
 * API key, rate gate or Idempotency-Key. All three requests are POST JSON
 * objects (4 KiB) with X-Foldrun-Lease and Authorization: Bearer <token>.
 * The JPEG upload sends X-Foldrun-Session-Id and X-Foldrun-Generation together.
 *
 * /live-control/exchange uses the one-shot bootstrap and sends sessionId,
 * generation, frame, safe:true, engine, pod, publicKey and optional busy,
 * state and epoch. Retry with the same lease, pod, browser and public key
 * within the original six-hour TTL to recover {credential}. No second grant.
 * /live-control/next and /ack use that credential, sessionId, generation,
 * epoch and optional state, busy and frame. A poll may wait 750 ms. It
 * consumes ciphertext once. Poll again after a lost reply, never replay
 * browser input. /ack adds action idle (fresh frame and busy:false), busy,
 * released, check (firstSeq) or input (firstSeq and lastAck). Transitions
 * and deliveries are stateful. After an uncertain ack, poll to reconcile
 * instead of repeating it. Both return ControllerReply. resync:true means
 * stop applying this batch and publish a fresh frame. All absolute times
 * are ISO-8601. Errors use {type:"error",error:{type,message,reason?}}.
 * 400 invalid JSON/fields, 401 missing credentials or expired lease, 403
 * ineligible or mismatched controller, 404 unknown session, 405 wrong
 * method, 409 stale transition, 413 too large, 503 store unavailable.
 */
import { createHmac, createPublicKey, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { LiveScope, LiveFrame } from "./live-control-contract.ts";
import { liveMeta, liveRunKey } from "./live-view.ts";
import { sharedMember } from "./shared-agent.ts";
import { counter, LiveError, storeUnavailable, digest, liveControls, liveId, liveRedis, takeoverEnabled, validFrame } from "./live-control.ts";

const token = () => randomBytes(32).toString("base64url");
const bootstrapKey = (value: string) => "live-bootstrap:" + digest(value);
const index = (s: Omit<LiveScope, "sessionId">) => "live-sessions:" + digest(JSON.stringify([s.tenant, s.project, s.runId]));
export async function controlSessions(scope: Omit<LiveScope, "sessionId">) {
  return (await liveRedis()).smembers(index(scope)).catch(storeUnavailable);
}
export async function issueBootstrap(lease: string, pod: string, attempt: string, waitSec: number, hardEnd: number) {
  const bootstrap = token();
  await (await liveRedis()).set(bootstrapKey(bootstrap), JSON.stringify({ lease: digest(lease), pod, attempt, waitSec, hardEnd }), "EX", 21600);
  return bootstrap;
}
type Lease = { tenant: string; runId: string; step?: number; who?: { workspace: string; agent: string; attempt?: string; pod?: string }; test?: boolean };
// Only a controller can report frame geometry. Never spread a caller's object into a record.
function geometry(f: LiveFrame, sessionId: string, generation: number): LiveFrame | undefined {
  if (!validFrame(f) || f.sessionId !== sessionId || f.generation !== generation) return;
  const { x, y, width, height } = f.contentRect;
  return { sessionId, generation, frameId: f.frameId, pageEpoch: f.pageEpoch, contentRect: { x, y, width, height },
    viewport: { width: f.viewport.width, height: f.viewport.height } };
}

// One-shot binding. Keep the original TTL. Concurrent retries with the same
// owner/key derive the same credential, without putting a bearer token in Redis.
const bind = `
local raw = redis.call('GET', KEYS[1])
if not raw then return nil end
local g = cjson.decode(raw)
if g.lease ~= ARGV[1] or g.attempt ~= ARGV[2] or g.pod ~= ARGV[3] then return nil end
if g.binding and g.binding ~= ARGV[4] then return nil end
if not g.binding then
  g.binding = ARGV[4]
  g.at = tonumber(ARGV[5])
  raw = cjson.encode(g)
  redis.call('SET', KEYS[1], raw, 'KEEPTTL')
end
return raw`;

function reply(res: ServerResponse, status: number, data: object) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...(status === 405 && { allow: "POST" }) }).end(JSON.stringify(data));
}
function refuseWith(res: ServerResponse, err: LiveError) {
  const type = ({ 401: "authentication_error", 403: "permission_error", 404: "not_found_error", 413: "request_too_large",
    409: "conflict", 500: "api_error", 503: "overloaded_error" } as Record<number, string>)[err.status] ?? "invalid_request_error";
  reply(res, err.status, { type: "error", error: { type, message: err.message, reason: err.reason } });
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    if ((bytes += c.length) > 4096) {
      req.resume();
      throw new LiveError("Send at most 4 KiB of controller JSON.", 413);
    }
    chunks.push(c);
  }
  try {
    const b = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), (k, v) => {
      if (k.includes("\0") || (typeof v === "string" && v.includes("\0"))) throw Error();
      return v;
    });
    if (b && typeof b === "object" && !Array.isArray(b)) return b;
  } catch { /* Never echo the request. */ }
  throw new LiveError("Send a JSON object without NUL characters.", 400);
}

export async function controlDoor(req: IncomingMessage, res: ServerResponse, open: (token: string) => Promise<Lease | null>,
  redisForExchange = liveRedis, controls = liveControls, member = sharedMember) {
  try {
    if (req.method !== "POST") throw new LiveError("POST a JSON controller request.", 405);
    const lease = req.headers["x-foldrun-lease"], credential = req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
    if (!credential || !liveId(lease)) throw new LiveError("Supply the live lease and bearer credential.", 401);
    const b = await body(req);
    const exchange = req.url === "/live-control/exchange", next = req.url === "/live-control/next";
    if (!exchange && !next && req.url !== "/live-control/ack") throw new LiveError("Use exchange, next or ack.", 404);
    const fields = ["sessionId", "generation", "epoch", "state", "frame", "busy"];
    if (exchange) fields.push("publicKey", "safe", "engine", "pod");
    else if (!next) {
      fields.push("action");
      if (!["check", "idle", "busy", "released", "input"].includes(b.action)) throw new LiveError("Choose check, idle, busy, released or input.", 400);
      if (b.action === "check" || b.action === "input") {
        fields.push("firstSeq");
        if (!counter(b.firstSeq) || !b.firstSeq) throw new LiveError("Supply the delivered firstSeq.", 400);
      }
      if (b.action === "input") {
        fields.push("lastAck");
        if (!counter(b.lastAck)) throw new LiveError("Supply the last applied sequence as lastAck.", 400);
      }
    }
    const frame = geometry(b.frame, b.sessionId, b.generation);
    if (b.action === "idle" && b.busy !== false) throw new LiveError("Send busy:false and a fresh frame when idle.", 400);
    if (Object.keys(b).some(k => !fields.includes(k)) || !liveId(b.sessionId) || !counter(b.generation) ||
        (!exchange && !counter(b.epoch)) || (b.epoch !== undefined && !counter(b.epoch)) ||
        (b.busy !== undefined && typeof b.busy !== "boolean") || (b.state !== undefined && !["idle","claiming","busy","held","releasing","closed"].includes(b.state)) ||
        ((exchange || b.action === "idle" || b.frame !== undefined) && !frame))
      throw new LiveError("Check the sessionId, generation, epoch, frame and fields for this operation.", 400);
    const l = await open(lease);
    if (!l) throw new LiveError("Use the lease for a running step.", 401, "expired");
    if (!l.who?.attempt || l.test || l.step === undefined) throw new LiveError("Use an eligible running browser step.", 403, "disabled");
    const s = { tenant: l.tenant, project: l.who.workspace, runId: l.runId, sessionId: b.sessionId };
    if (exchange && frame) {
      if (!liveId(b.pod) || typeof b.safe !== "boolean" || typeof b.engine !== "string" || typeof b.publicKey !== "string")
        throw new LiveError("Supply pod, safe, engine and publicKey.", 400);
      if (!takeoverEnabled() || !b.safe || !["chrome", "chromium"].includes(b.engine))
        throw new LiveError("Control is disabled for this browser. Continue viewing.", 403, "disabled");
      if (l.who.pod !== b.pod) throw new LiveError("Use the active pod's bootstrap.", 403, "not_holder");
      try {
        const key = createPublicKey(b.publicKey);
        if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 2048) throw Error();
      } catch { throw new LiveError("Supply an RSA-2048 public key in PEM format.", 400); }
      const redis = await redisForExchange();
      const binding = digest(JSON.stringify([s, b.generation, b.publicKey, b.engine]));
      const raw = await redis.eval(bind, 1, bootstrapKey(credential), digest(lease), l.who.attempt, b.pod, binding, Date.now()).catch(storeUnavailable);
      if (typeof raw !== "string") throw new LiveError("Use the original bootstrap and controller binding before expiry.", 403, "not_holder");
      const { waitSec, hardEnd, at } = JSON.parse(raw);
      const secret = createHmac("sha256", credential).update("controller:" + binding).digest("base64url");
      // A retry can repair a partial first exchange. Never reopen an expired session.
      if (Date.now() < at + 15000) {
        await controls.open(s, { ...frame, lease: digest(lease), attempt: l.who.attempt, pod: b.pod, agent: l.who.agent,
          waitSec, hardEnd, publicKey: b.publicKey, at, busy: b.busy !== false, credential: digest(secret), validUntil: at + 15000, step: l.step });
        // The final upload can race a slow exchange. Once open, either
        // this check or the end transition will fence the control record.
        const view = await liveMeta(s.tenant, liveRunKey(s.project, s.runId), s.sessionId);
        if (view?.ended && view.attempt === l.who.attempt && view.step === l.step) {
          await controls.retire(s, l.who.attempt, l.step, view.generation!);
          throw new LiveError("The browser ended.", 409, "expired");
        }
        const indexed = await redis.multi().sadd(index(s), s.sessionId).expire(index(s), 21600).exec().catch(storeUnavailable);
        if (!indexed || indexed.some(([err]) => err)) storeUnavailable();
      }
      return reply(res, 200, { credential: secret });
    }
    const stop = Date.now() + 750;
    let r = await controls.read(s, takeoverEnabled());
    if (r.credential !== digest(credential) || r.lease !== digest(lease) || r.attempt !== l.who.attempt || r.pod !== l.who.pod)
      throw new LiveError("Use this browser's controller credential and lease.", 403, "not_holder");
    while (next && !res.destroyed && Date.now() < stop && !r.batch && r.busy === b.busy && r.state === b.state && r.epoch === b.epoch && r.frameId === frame?.frameId) {
      await sleep(75);
      r = await controls.read(s, takeoverEnabled());
    }
    if (r.holder && !(await member(s.tenant, s.project, r.holder.actor))?.editor) await controls.revoke(s, r.epoch);
    const current = await open(lease);
    if (res.destroyed) return;
    if (current?.who?.attempt !== r.attempt || current?.step !== r.step || current.who.pod !== r.pod)
      throw new LiveError("The attempt ended. Stop polling this browser.", 409, "expired");
    reply(res, 200, await controls.controller(s, credential, digest(lease), b, frame, takeoverEnabled()));
  } catch (e) {
    if (!res.headersSent) refuseWith(res, e instanceof LiveError ? e : new LiveError("Controller request failed. Read status before continuing.", 500));
  }
}
