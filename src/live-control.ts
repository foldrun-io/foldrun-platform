// Compare the entire previous record, including generation, epoch and delivery.
// There is no local election when Redis is unavailable. Only tests inject memory.
import { createCipheriv, createHash, publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { cacheClient } from "./cache.ts";
import { ormRequired } from "./db.ts";
import { auditLog } from "./schema.ts";
import { setting } from "./settings.ts";
import { LIVE_KEY, LIVE_RENEW_MS, LIVE_WARNING, type ControllerReply, type LiveReason, type LiveFrame, type LiveScope, type LiveStatus } from "./live-control-contract.ts";

export const takeoverEnabled = () => setting("runner.browser_takeover") === true;
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const liveId = (x: unknown): x is string => typeof x === "string" && /^[\w.-]{1,128}$/.test(x);
export class LiveError extends Error {
  status: number;
  reason?: LiveReason;
  constructor(message: string, status = 409, reason?: LiveReason) {
    super(message); this.status = status; this.reason = reason;
  }
}
export const liveControlKey = (s: LiveScope) => "live-control:{" + digest(JSON.stringify([s.tenant, s.project, s.runId, s.sessionId])) + "}";
type Batch = { batchId: string; firstSeq: number; end: number; until: number; delivered: boolean; frameId: string; pageEpoch: number };
export type Controller = LiveFrame & {
  agent: string; lease: string; pod: string; attempt: string; step: number; credential: string; validUntil: number;
  publicKey: string; at: number; busy: boolean; waitSec: number; hardEnd: number;
};
type Holder = { actor: string; client: string; id: string; since: number; until: number; deadline: number };
export type LiveRecord = Controller & {
  ask?: { id: string; epoch: number; hardEnd: number; since: number; spentMs: number; releasedBy?: string };
  epoch: number; state: LiveStatus["state"]; holder?: Holder; batch?: Batch; times: number[];
  lastAck: number; nextSeq: number; unknown?: string; spentMs: number;
};
type Change = "take" | "release" | "expiry" | "revocation" | "loss" | "refusal";
type Audit = (scope: LiveScope, actor: string, action: Change, reason: string, durationMs: number, id: string) => Promise<void>;
const audit: Audit = async ({ tenant, project, runId, sessionId }, actor, action, reason, durationMs, id) => {
  await ormRequired().insert(auditLog).values({ tenant, actor, action: "browser." + action, subject: runId,
    detail: { project, runId, sessionId, transitionId: id, durationMs, reason } });
};
type Queue = "drop" | "consume" | { ciphertext: string; until: number } | undefined;
export interface LiveStore {
  get(key: string): Promise<string | null>;
  cas(key: string, old: string | null, next: string, queue?: Queue): Promise<string | null | false>;
}
const script = `
if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end
local batch = ''
if ARGV[3] == 'consume' then batch = redis.call('GET',KEYS[2]) or '' end
if ARGV[3] == 'put' then
  redis.call('SET',KEYS[2],ARGV[4],'PXAT',ARGV[5])
elseif ARGV[3] ~= '' then redis.call('DEL',KEYS[2]) end
redis.call('SET',KEYS[1],ARGV[2],'EX',1800)
return batch`;
export function storeUnavailable(error?: unknown): never {
  if (error instanceof Error && /^(NOPERM|ERR unknown command)/i.test(error.message))
    throw new LiveError("Ask the operator to enable the required control store commands.", 409, "disabled");
  throw new LiveError("The browser control store is unavailable. Retry after it recovers and read status before sending input.", 503, "disabled");
}
export async function liveRedis() {
  const r = await cacheClient().catch(storeUnavailable);
  if (!r || r.status !== "ready") storeUnavailable();
  return r;
}
const redis: LiveStore = {
  async get(k) { return (await liveRedis()).get(k).catch(storeUnavailable); },
  async cas(k, old, next, q) {
    const r = await liveRedis(), put = typeof q === "object" ? q : undefined;
    if (put) {
      // Unknown configuration (including a denied CONFIG) is not a volatile queue.
      const [save, aof] = await Promise.all([r.config("GET", "save"), r.config("GET", "appendonly")]).catch(storeUnavailable);
      if (save[1] !== "" || aof[1] !== "no") throw new LiveError("Input needs a volatile queue. Ask the operator to enable it.", 409, "disabled");
    }
    const v = await r.eval(script, 2, k, k + ":batch", old ?? "", next, typeof q === "object" ? "put" : q ?? "", put?.ciphertext ?? "", put?.until ?? 0).catch(storeUnavailable);
    return v === 0 ? false : v as string;
  },
};
function seal(publicKey: string, events: unknown[], aad: string) {
  const key = randomBytes(32), iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(JSON.stringify(events)), cipher.final()]);
  return Buffer.concat([publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key), iv, cipher.getAuthTag(), body]).toString("base64");
}
export function validFrame(f: LiveFrame) {
  const r = f?.contentRect, v = f?.viewport;
  return liveId(f?.sessionId) && liveId(f.frameId) && [f.generation, f.pageEpoch].every(n => Number.isSafeInteger(n) && n >= 0)
    && !!r && !!v && [r.width, r.height, v.width, v.height].every(n => n > 0 && n <= 32768 && Number.isFinite(n))
    && [r.x, r.y].every(n => n >= 0 && n <= 32768 && Number.isFinite(n));
}
type Body = Record<string, unknown>;
function validEvent(e: Body, r?: LiveFrame["contentRect"]) {
  if (!e || typeof e !== "object") return false;
  const only = (...keys: string[]) => Object.keys(e).every(k => k === "type" || keys.includes(k));
  if (e.type === "text") return only("text") && typeof e.text === "string" && e.text.length > 0 && !/[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]/u.test(e.text);
  if (e.type === "navigate") {
    if (!only("url") || typeof e.url !== "string" || !/^https?:\/\//i.test(e.url) || !URL.canParse(e.url)) return false;
    const u = new URL(e.url);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password;
  }
  const edge = e.action === "down" || e.action === "up";
  if (e.type === "key") return edge && only("action", "key", "code", "modifiers") && typeof e.key === "string"
    && LIVE_KEY.test(e.key)
    && (e.code === undefined || liveId(e.code)) && (e.modifiers === undefined || (Number.isInteger(e.modifiers) && Number(e.modifiers) >= 0 && Number(e.modifiers) < 16));
  if (typeof e.x !== "number" || typeof e.y !== "number" || !Number.isFinite(e.x) || !Number.isFinite(e.y) || e.x < 0 || e.y < 0 || (r && !(e.x >= r.x && e.x < r.x + r.width && e.y >= r.y && e.y < r.y + r.height))) return false;
  if (e.type === "wheel") return only("x", "y", "deltaX", "deltaY") && [e.deltaX, e.deltaY].every(n => typeof n === "number" && Math.abs(n) <= 10000);
  return e.type === "pointer" && only("x", "y", "action", "button") && (edge || e.action === "move")
    && (e.button === undefined || e.button === "left" || e.button === "right" || e.button === "middle");
}

export const counter = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
export const clientId = (v: unknown): v is string => liveId(v) && v.length >= 16;
export function validateLiveBody(b: Body, input: boolean) {
  if (Buffer.byteLength(JSON.stringify(b)) > 16384 || (input && Array.isArray(b.events) && b.events.length > 32))
    throw new LiveError("Send at most 16 KiB and 32 events per request.", 413);
  if (!liveId(b.sessionId) || !clientId(b.clientId) || !counter(b.generation) || !counter(b.epoch))
    throw new LiveError("Supply sessionId, a 16–128 character clientId and nonnegative integer generation and epoch from status.", 400);
  const allowed = ["sessionId", "generation", "epoch", "clientId"];
  if (input) {
    allowed.push("controlId", "pageEpoch", "frameId", "firstSeq", "events");
    if (!liveId(b.controlId) || !liveId(b.frameId) || !counter(b.pageEpoch) || !counter(b.firstSeq) || b.firstSeq < 1 ||
        !Array.isArray(b.events) || !b.events.length || !b.events.every(e => validEvent(e)))
      throw new LiveError("Supply controlId, frameId, pageEpoch, positive firstSeq and 1–32 valid browser events.", 400);
  } else {
    allowed.push("action");
    if (b.action === "take") {
      allowed.push("acknowledged");
      if (b.acknowledged !== true) throw new LiveError("Read the control warning and set acknowledged to true.", 400);
    } else if (b.action === "release" || b.action === "renew") {
      allowed.push("controlId");
      if (!liveId(b.controlId)) throw new LiveError("Supply the controlId from the holder's status.", 400);
      if (b.action === "release") {
        allowed.push("mode");
        if (b.mode !== undefined && b.mode !== "handback" && b.mode !== "discard")
          throw new LiveError("Use handback or discard for release mode.", 400);
      }
    } else throw new LiveError("Choose take, renew or release as the action.", 400);
  }
  if (Object.keys(b).some(k => !allowed.includes(k))) throw new LiveError("Remove fields that do not belong to this operation.", 400);
}

export const liveTimes = (h?: Holder) => h ? { expiresAt: new Date(h.until).toISOString(), deadlineAt: new Date(h.deadline).toISOString() } : {};
export function liveAcknowledgement(r: LiveRecord, actor: string, client: string | null) {
  if (!client || !r.holder || r.holder.actor !== actor || r.holder.client !== digest(client)) return;
  const outcome: LiveStatus["outcome"] = r.unknown ? "outcome_unknown" : r.batch ? "pending" : "applied";
  return { lastAck: r.lastAck, nextSeq: r.nextSeq, outcome };
}

export class LiveControls {
  store: LiveStore; audit: Audit; now: () => number;
  constructor(store = redis, log = audit, now = Date.now) { this.store = store; this.audit = log; this.now = now; }
  async open(s: LiveScope, c: Controller) {
    const record: LiveRecord = { ...c, epoch: 0, state: c.busy ? "busy" : "idle", times: [], lastAck: 0, nextSeq: 1, spentMs: 0 };
    if (!validFrame(c) || s.sessionId !== c.sessionId) throw new LiveError("Supply a matching frame.", 400);
    if (await this.store.cas(liveControlKey(s), null, JSON.stringify(record), "drop") === false) {
      const prior = await this.read(s);
      if (prior.credential !== c.credential || prior.generation !== c.generation || prior.lease !== c.lease)
        throw new LiveError("Session unavailable. Read status and start a new session.", 409, "stale");
    }
  }
  async change(s: LiveScope, fn: (r: LiveRecord, now: number) => Queue, enabled = true, matches?: (record: LiveRecord) => boolean) {
    const key = liveControlKey(s);
    for (let i = 0; i < 12; i++) {
      const old = await this.store.get(key);
      if (!old) throw new LiveError("There is no live session. Refresh the session list.", 404, "stale");
      const r: LiveRecord = JSON.parse(old), now = this.now(), h = r.holder;
      let end: Change | undefined;
      if (r.state !== "closed") {
        if (!enabled && (!matches || matches(r))) end = "revocation";
        else if (r.validUntil <= now || r.hardEnd <= now || (!h && !r.busy && now - r.at > 10000)) end = "loss";
        else if (h && h.until <= now) end = "expiry";
      }
      if (end) { r.state = "closed"; r.epoch++; delete r.batch; delete r.holder; }
      const expired = r.batch && now >= r.batch.until;
      if (expired && r.batch) { r.unknown = r.batch.frameId; delete r.batch; }
      const q = end ? "drop" : fn(r, now) ?? (expired ? "drop" : undefined);
      const next = JSON.stringify(r);
      if (next === old && !q) return { r, ciphertext: null };
      const ciphertext = await this.store.cas(key, old, next, q);
      if (ciphertext === false) continue;
      if (end && h) await this.audit(s, h.actor, end, end, now - h.since, randomUUID());
      return { r, ciphertext };
    }
    throw new LiveError("The browser is busy. Wait for idle status before taking control.", 409, "busy");
  }
  async read(s: LiveScope, enabled = true) { return (await this.change(s, () => undefined, enabled)).r; }
  async revoke(s: LiveScope, epoch: number) {
    await this.change(s, () => undefined, false, r => r.epoch === epoch);
  }
  async retire(s: LiveScope, attempt: string, step: number, generation: number) {
    try {
      // Control can lag behind viewing while a credential page is hidden.
      await this.change(s, () => undefined, false, r =>
        r.attempt === attempt && r.step === step && r.generation <= generation);
    } catch (err) {
      if (!(err instanceof LiveError && err.status === 404)) throw err;
    }
  }
  async write(s: LiveScope, actor: string, b: Body, seconds: number, input = false) {
    validateLiveBody(b, input);
    let released: Holder | undefined;
    const { r } = await this.change(s, (r, now) => {
      released = undefined;
      if (!liveId(b.clientId) || b.clientId.length < 16 || b.sessionId !== s.sessionId || b.generation !== r.generation || b.epoch !== r.epoch || r.state === "closed") throw new LiveError("Read current control status and use its generation and epoch.", 409, "stale");
      const client = digest(b.clientId);
      if (!input && b.action === "take") {
        if (r.ask?.releasedBy && r.ask.releasedBy !== actor) throw new LiveError("The holder must answer the browser question first.", 409, "busy");
        if (r.state !== "idle" || r.busy || now - r.at > 3000) throw new LiveError("The browser is busy. Wait for idle status before taking control.", 409, "busy");
        const deadline = Math.floor(Math.min(r.hardEnd, now + Math.min(seconds * 1000, r.waitSec * 1000 - r.spentMs)));
        if (!(deadline > now)) throw new LiveError("Paid waiting time has expired. Return to live viewing.", 409, "expired");
        r.holder = { actor, client, id: randomUUID(), since: now, deadline, until: Math.min(now + 10000, deadline) };
        r.epoch++; r.state = "claiming"; r.lastAck = 0; r.nextSeq = 1; delete r.unknown;
        return "drop";
      }
      const h = r.holder;
      if (!h || h.actor !== actor || h.client !== client || b.controlId !== h.id) throw new LiveError("Only the holder may do this. Read status with the original clientId.", 403, "not_holder");
      if (!input && b.action === "release" && r.state !== "releasing") {
        if (r.batch && b.mode !== "discard") throw new LiveError("Wait for the pending input acknowledgement before handback.", 409, "busy");
        released = h; r.epoch++; delete r.batch;
        r.state = b.mode === "discard" ? "closed" : "releasing";
        h.until = Math.min(now + 3000, h.deadline);
        if (r.state === "closed") delete r.holder;
        return "drop";
      }
      if (r.state !== "held") throw new LiveError("The browser is busy. Wait for idle status before taking control.", 409, "busy");
      if (r.busy || !Number.isFinite(seconds) || seconds <= 0) throw new LiveError("Control is unavailable. Read status before continuing.", 409, "disabled");
      if (!input) {
        h.deadline = Math.min(h.deadline, now + Math.floor(seconds * 1000));
        h.until = Math.min(now + 15000, h.deadline);
        return;
      }
      if (r.batch) throw new LiveError("Wait for the pending batch acknowledgement and read status.", 409, "busy");
      if (b.firstSeq !== r.nextSeq) throw new LiveError("Read status and use nextSeq for new input.", 409, "gap");
      if (b.frameId === r.unknown) throw new LiveError("Do not replay uncertain input. Wait for a fresh frame.", 409, "outcome_unknown");
      if (b.pageEpoch !== r.pageEpoch || b.frameId !== r.frameId || now - r.at > 3000)
        throw new LiveError("Wait for a fresh frame before sending new input.", 409, "stale");
      const events = b.events;
      if (!Array.isArray(events) || !events.every(e => validEvent(e, r.contentRect))) throw new LiveError("Use coordinates inside the frame contentRect.", 400);
      r.times = r.times.filter(t => t > now - 1000);
      if (r.times.length >= 20) throw new LiveError("Input rate limit reached. Wait one second and read status.", 429, "busy");
      r.times.push(now); delete r.unknown;
      const until = Math.min(now + 2000, h.until), firstSeq = r.nextSeq;
      r.nextSeq += events.length;
      r.batch = { batchId: randomUUID(), until, firstSeq, end: r.nextSeq - 1, delivered: false, frameId: r.frameId, pageEpoch: r.pageEpoch };
      return { until, ciphertext: seal(r.publicKey, events, JSON.stringify([s.sessionId, r.generation, r.epoch, r.pageEpoch, r.frameId, firstSeq, until])) };
    });
    if (r.state === "closed" && !released) throw new LiveError("Control expired. Refresh the session list.", 409, "expired");
    if (released) await this.audit(s, actor, "release", b.mode === "discard" ? "discard" : "handback", this.now() - released.since, randomUUID());
    return r;
  }
  async controller(s: LiveScope, credential: string, lease: string, b: Body, frame?: LiveFrame, enabled = true): Promise<ControllerReply> {
    const initial = await this.read(s, enabled);
    const check = (r: LiveRecord) => {
      if (r.lease !== lease || r.credential !== digest(credential)) throw new LiveError("Controller refused. Use the credential for this lease.", 403, "not_holder");
      // The authenticated owner fences sign-in and resumes on a new safe generation.
      if (!b.action && frame && frame.generation === b.generation && frame.generation > r.generation &&
          !r.holder && !r.ask && r.state !== "closed") return;
      if (r.generation !== b.generation) throw new LiveError("Poll the current browser generation.", 409, "stale");
    };
    check(initial);
    if (initial.state === "claiming" && b.action === "idle" && initial.epoch === b.epoch && frame && frame.frameId !== initial.frameId) {
      const h = initial.holder!;
      await this.audit(s, h.actor, "take", "idle", 0, h.id);
    }
    const { r, ciphertext } = await this.change(s, (r, now) => {
      check(r);
      if (r.state === "closed") return;
      r.validUntil = now + 15000;
      const h = r.holder;
      if (r.state === "releasing" && (b.action === "check" || b.action === "input" || b.action === "idle" || b.action === "busy")) return;
      if (b.action && b.epoch !== r.epoch) throw new LiveError("Poll again for the current epoch.", 409, "stale");
      if (r.state === "held" && r.unknown && !r.batch && (b.action === "check" || b.action === "input")) return;
      if (r.state === "held" && b.busy === true) throw new LiveError("Controller busy. Wait for idle before proceeding.", 409, "busy");
      if (b.action === "idle") {
        if (initial.state !== "claiming" || initial.epoch !== r.epoch || !h || !frame || frame.frameId === initial.frameId || b.busy !== false) throw new LiveError("Capture a fresh idle frame before acknowledging the claim.", 409, "stale");
        r.state = "held"; h.until = Math.min(now + 15000, h.deadline);
      } else if (b.action === "released" || b.action === "busy") {
        if (!h || r.state !== (b.action === "busy" ? "claiming" : "releasing")) throw new LiveError("Poll again before acknowledging this transition.", 409, "stale");
        if (r.ask && b.action === "released") r.ask.releasedBy = h.actor;
        r.spentMs += now - h.since; delete r.holder; r.state = "idle";
      } else if (b.action === "input") {
        const batch = r.batch;
        if (!batch?.delivered || b.firstSeq !== batch.firstSeq || r.state !== "held" || !Number.isSafeInteger(b.lastAck) || Number(b.lastAck) < batch.firstSeq - 1 || Number(b.lastAck) > batch.end) throw new LiveError("Read the pending sequence before acknowledging input.", 409, "gap");
        if (Number(b.lastAck) >= batch.firstSeq) r.lastAck = Number(b.lastAck);
        if (r.lastAck < batch.end) r.unknown = batch.frameId;
        delete r.batch;
      }
      if (frame && frame.generation > r.generation) r.epoch++;
      if (frame && frame.frameId !== r.frameId && !r.batch) Object.assign(r, frame, { at: now });
      if (!r.holder) { r.busy = b.busy !== false; r.state = r.busy ? "busy" : "idle"; }
      if (b.action === "check" && (r.state !== "held" || !r.batch?.delivered || r.batch.firstSeq !== b.firstSeq)) throw new LiveError("Poll again and wait for a pending delivery.", 409, "gap");
      if (!b.action && r.state === "held" && r.batch && !r.batch.delivered) { r.batch.delivered = true; return "consume"; }
      return;
    }, enabled);
    if (b.action === "busy" && initial.holder && !r.holder) await this.audit(s, initial.holder.actor, "refusal", "busy", 0, randomUUID());
    const batch = r.batch;
    return { sessionId: r.sessionId, state: r.state, epoch: r.epoch, generation: r.generation, ...liveTimes(r.holder),
      ...(r.unknown && r.state === "held" && (b.action === "check" || b.action === "input" || r.frameId === r.unknown) && { resync: true }),
      ...(ciphertext && batch && { batch: { batchId: batch.batchId, firstSeq: batch.firstSeq, count: batch.end - batch.firstSeq + 1,
        frameId: batch.frameId, pageEpoch: batch.pageEpoch, expiresAt: new Date(batch.until).toISOString(), ciphertext } }) };
  }
  status(r: LiveRecord, actor: string, client: string, seconds: number, creditsPerSec: number): LiveStatus {
    const h = r.holder, ack = liveAcknowledgement(r, actor, client);
    const remainingSec = Math.max(0, Math.floor(Math.min(seconds, r.waitSec - r.spentMs / 1000, ((h?.deadline ?? r.hardEnd) - this.now()) / 1000)));
    return { sessionId: r.sessionId, generation: r.generation, state: r.state, epoch: r.epoch, mine: !!ack, warning: LIVE_WARNING, renewMs: LIVE_RENEW_MS,
      creditsPerSec, remainingSec, maxAdditionalCredits: creditsPerSec * remainingSec,
      ...liveTimes(h),
      ...(ack && { controlId: h!.id, ...ack }) };
  }
}
export const liveControls = new LiveControls();
