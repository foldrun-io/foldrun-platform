// The live view: what a step's browser shows, while the step runs.
//
// web's browse action streams the page it drives as JPEG frames — the DevTools
// screencast on Chromium, a screenshot a second on Firefox and WebKit — to
// /live/<lease> on the egress proxy (egress-proxy.ts). The lease names the
// Organization, Project and attempt. Hosted live sessions are indexed by
// session. Older callers still keep the latest frame per run and agent, with
// where the page was, for the dashboard's run page to show. Nothing is
// kept longer than LIVE_TTL_MS after the last frame; the recording, when
// the agent asks for one, is the durable copy (outputs/video/).
//
// Redis when the install has one, so a frame posted to one worker is read by
// the web process; in-process otherwise, which is enough for a single
// process (a laptop, a compose install).
import { createHash } from "node:crypto";
import type { LiveFrame } from "./live-control-contract.ts";
import { liveControls, validFrame } from "./live-control.ts";
import type { BrowserLaunch } from "../../foldrun-core/src/browser-events.ts";
import { cache } from "./cache.ts";

export const LIVE_TTL_MS = 5 * 60_000;
/** A frame larger than this is refused: a full-HD JPEG at the tool's quality
 *  is well under it, and the proxy should not hold what it was not asked to. */
export const LIVE_MAX_FRAME = 1_500_000;

export interface LiveScope { project: string; step: number; attempt: string; session: string; generation: number }
export interface LiveMeta extends Partial<LiveScope & LiveFrame> {
  suspended?: boolean;
  heartbeatAt?: string;
  agent: string;
  /** The page's address when the frame was taken. */
  url: string;
  engine: string;
  browser?: BrowserLaunch;
  at: string;
  /** true once the call that streamed it has finished. */
  ended: boolean;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
const frameKey = (tenant: string, runId: string, agent: string) => `live:${safe(tenant)}:${safe(runId)}:${safe(agent)}:frame`;
const metaKey = (tenant: string, runId: string, agent: string) => `live:${safe(tenant)}:${safe(runId)}:${safe(agent)}:meta`;
const indexKey = (tenant: string, runId: string) => `live:${safe(tenant)}:${safe(runId)}:agents`;

const local = new Map<string, { value: Buffer | string; expires: number }>();
function localSet(key: string, value: Buffer | string) {
  local.set(key, { value, expires: Date.now() + LIVE_TTL_MS });
  if (local.size > 2_000) for (const [k, v] of local) if (v.expires < Date.now()) local.delete(k);
}
function localGet(key: string): Buffer | string | null {
  const v = local.get(key);
  if (!v) return null;
  if (v.expires < Date.now()) { local.delete(key); return null; }
  return v.value;
}

/** Store the newest frame for this run's agent. meta.ended marks the call's end. */
export async function putLiveFrame(tenant: string, runId: string, meta: LiveMeta, jpeg: Buffer | null): Promise<void> {
  const r = cache();
  const m = JSON.stringify(meta);
  if (r) {
    const tx = r.multi();
    if (jpeg) tx.set(frameKey(tenant, runId, meta.agent), jpeg, "PX", LIVE_TTL_MS);
    tx.set(metaKey(tenant, runId, meta.agent), m, "PX", LIVE_TTL_MS);
    tx.hset(indexKey(tenant, runId), meta.agent, meta.at);
    tx.pexpire(indexKey(tenant, runId), LIVE_TTL_MS);
    await tx.exec();
    return;
  }
  if (jpeg) localSet(frameKey(tenant, runId, meta.agent), jpeg);
  localSet(metaKey(tenant, runId, meta.agent), m);
  const idx = JSON.parse((localGet(indexKey(tenant, runId)) as string | null) ?? "{}");
  idx[meta.agent] = meta.at;
  localSet(indexKey(tenant, runId), JSON.stringify(idx));
}

/** Mark the stream ended without a new frame, keeping the last one to show. */
export async function endLiveFrame(tenant: string, runId: string, agent: string): Promise<void> {
  const meta = await liveMeta(tenant, runId, agent);
  if (!meta) return;
  await putLiveFrame(tenant, runId, { ...meta, ended: true, at: new Date().toISOString() }, null);
}

export async function liveMeta(tenant: string, runId: string, agent: string): Promise<LiveMeta | null> {
  const r = cache();
  const raw = r ? await r.get(metaKey(tenant, runId, agent)) : (localGet(metaKey(tenant, runId, agent)) as string | null);
  if (!raw) return null;
  try { return JSON.parse(raw) as LiveMeta; } catch { return null; }
}

/** The newest frame for one agent of a run, with its meta; null when none is held. */
export async function getLiveFrame(tenant: string, runId: string, agent: string): Promise<{ meta: LiveMeta; jpeg: Buffer } | null> {
  const r = cache();
  const meta = await liveMeta(tenant, runId, agent);
  if (!meta || meta.suspended) return null;
  const jpeg = r ? await r.getBuffer(frameKey(tenant, runId, agent)) : (localGet(frameKey(tenant, runId, agent)) as Buffer | null);
  if (!jpeg || (meta.session && (await liveMeta(tenant, runId, agent))?.at !== meta.at)) return null;
  return { meta, jpeg };
}

/** Which agents of a run have streamed, newest frame time each. */
export async function liveAgents(tenant: string, runId: string): Promise<Record<string, string>> {
  const r = cache();
  if (r) return (await r.hgetall(indexKey(tenant, runId))) ?? {};
  return JSON.parse((localGet(indexKey(tenant, runId)) as string | null) ?? "{}");
}

/** The egress path a frame arrives on: /live/<lease>. */
export function parseLivePath(rawUrl: string): { token: string } | null {
  const m = rawUrl.match(/^\/live\/([A-Za-z0-9_-]{16,})\/?(?:\?.*)?$/);
  return m ? { token: m[1] } : null;
}

// Independent of the legacy per-agent cache. A session is opaque, the Project
// comes from the authenticated route, and only the lease supplies the scope.
export const liveRunKey = (project: string, runId: string) =>
  "session-" + createHash("sha256").update(JSON.stringify([project, runId])).digest("hex");
export type LiveFilter = { project: string; legacy?: boolean; agent?: string | null; attempt?: string | null; session?: string | null };
export async function liveSources(tenant: string, runId: string, filter: LiveFilter) {
  const key = liveRunKey(filter.project, runId);
  const sources: Record<string, { agent: string; at: string; key: string; session?: string; attempt?: string; step?: number; generation?: number }> = Object.create(null);
  for (const [session, raw] of Object.entries(await liveAgents(tenant, key))) {
    const { agent, at, attempt, step, generation } = JSON.parse(raw);
    if ((!filter.agent || agent === filter.agent) && (!filter.session || session === filter.session) && (!filter.attempt || attempt === filter.attempt))
      sources[session] = { key, session, agent, at, attempt, step, generation };
  }
  // Legacy agents have no attempt or control binding. Keep them viewable
  // on an agent's dashboard, never in a session-specific lookup.
  if (!filter.session && (!filter.attempt || (filter.legacy && filter.agent))) for (const [agent, at] of Object.entries(await liveAgents(tenant, runId))) {
    if (!filter.agent || agent === filter.agent) sources[agent] = { agent, at, key: runId };
  }
  return sources;
}

/** Compare and publish the state, picture and stream cursor together. A
 * heartbeat proves the lease still answers, never that the page answered. */
export async function updateLiveSession(tenant: string, run: string, input: LiveScope & Partial<LiveFrame> & Pick<LiveMeta, "agent" | "engine" | "browser" | "url">, kind: string, jpeg: Buffer) {
  const { project, session, generation, step, attempt, agent } = input;
  const key = liveRunKey(project, run);
  const m = metaKey(tenant, key, session), f = frameKey(tenant, key, session), i = indexKey(tenant, key);
  const r = cache();
  const accepted = async () => {
    if (r && kind === "end") await liveControls.retire({ tenant, project, runId: run, sessionId: session }, attempt, step, generation);
    return true;
  };
  for (let retry = 0; retry < 4; retry++) {
    const raw = r ? await r.get(m) : localGet(m) as string | null;
    const old: LiveMeta | null = raw && typeof raw === "string" ? JSON.parse(raw) : null;
    const fence = kind === "suspend" || kind === "resume";
    const same = old && old.attempt === attempt && old.step === step && old.project === project && old.agent === agent;
    // A lost response can cause an exact lifecycle retry. Never overwrite
    // a later frame (or restore pixels that a suspend cleared).
    if (same && generation === old.generation) {
      if (kind === "end" && old.ended) return accepted();
      if (!old.ended && ((kind === "start" && generation === 1) ||
          (kind === "suspend" && old.suspended) || (kind === "resume" && generation > 1 && !old.suspended))) return true;
    }
    if (kind === "start") {
      if (old || generation !== 1) return false;
    } else if (!same || old.ended ||
      (kind === "end" ? generation < old.generation! : generation !== old.generation! + Number(fence)) || !["suspend", "resume", "heartbeat", "frame", "end"].includes(kind) ||
      (old.suspended && kind === "frame") || (kind === "resume" && !old.suspended)) return false;
    const heartbeatAt = new Date().toISOString();
    const at = new Date(Math.max(Date.now(), old ? Date.parse(old.at) + 1 : 0)).toISOString();
    const meta: LiveMeta = kind === "heartbeat" ? { ...old!, heartbeatAt }
      : { ...input, sessionId: session, at, heartbeatAt, ended: kind === "end", suspended: kind === "suspend" || (kind === "end" && old?.suspended), url: kind === "frame" ? input.url : "" };
    const next = JSON.stringify(meta), cursor = JSON.stringify({ agent, attempt, step, generation, at: meta.at });
    if (r) {
      if (await r.eval(`
        if (redis.call('get',KEYS[1]) or '') ~= ARGV[1] then return 0 end
        redis.call('psetex',KEYS[1],ARGV[3],ARGV[2])
        if ARGV[4] == 'frame' then redis.call('psetex',KEYS[2],ARGV[3],ARGV[5])
        elseif ARGV[4] ~= 'heartbeat' then redis.call('del',KEYS[2]) end
        redis.call('hset',KEYS[3],ARGV[6],ARGV[7])
        redis.call('pexpire',KEYS[3],ARGV[3])
        return 1`, 3, m, f, i, raw ?? "", next, LIVE_TTL_MS, kind, jpeg, session, cursor)) return accepted();
      continue;
    }
    localSet(m, next);
    if (kind === "frame") localSet(f, jpeg);
    else if (kind !== "heartbeat") local.delete(f);
    localSet(i, JSON.stringify({ ...JSON.parse(String(localGet(i) ?? "{}")), [session]: cursor }));
    return true;
  }
  return false;
}

/** Geometry travels with its JPEG. A malformed hint never suppresses viewing. */
export function liveGeometry(raw: string, sessionId: string, generation: number, jpeg: Buffer): LiveFrame | undefined {
  if (!raw || raw.length > 1024) return;
  try {
    const f: LiveFrame = JSON.parse(raw);
    if (!validFrame(f) || f.sessionId !== sessionId || f.generation !== generation ||
        !f.frameId.startsWith(createHash("sha256").update(jpeg).digest("hex").slice(0, 16) + ".")) return;
    const { x, y, width, height } = f.contentRect;
    return { sessionId, generation, frameId: f.frameId, pageEpoch: f.pageEpoch, contentRect: { x, y, width, height },
      viewport: { width: f.viewport.width, height: f.viewport.height } };
  } catch { return; }
}
