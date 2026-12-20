// Both take and answer compare the full controller record, including the opening and deadline.
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserAsk } from "../../foldrun-core/src/store.ts";
import { cacheClient } from "./cache.ts";
import { setting, settingDef } from "./settings.ts";
import type { OpenQuestion } from "./operator-store.ts";

export class BrowserAskError extends Error {}
export const HANDBACK = "Browser handed back. Inspect the page before continuing.";
type Scope = { tenant: string; project: string; runId: string };
type Control = Pick<BrowserAsk, "session" | "generation"> & {
  lease: string; attempt: string; step: number; at: number; validUntil: number; state: string;
  epoch: number; hardEnd: number; spentMs: number; waitSec: number;
  holder?: { actor: string; client: string; id: string; until: number };
  ask?: { id: string; epoch: number; hardEnd: number; since: number; spentMs: number };
};
export type BrowserReply = { actor: string; clientId?: string; controlId?: string; epoch?: number; handback?: boolean };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const enabled = () => !!settingDef("runner.browser_takeover") && setting("runner.browser_takeover") === true;
const controlKey = (s: Scope, session: string) => "live-control:{" + hash(JSON.stringify([s.tenant, s.project, s.runId, session])) + "}";
const fresh = (r: Control, now: number) => r.validUntil > now && (!r.holder || r.holder.until > now) && r.hardEnd > now && r.at > now - 10000 && r.state !== "closed";

export function selectBrowser(records: Control[], step: number, attempt: string, lease: string, now: number) {
  const live = records.filter(r => r.step === step && r.attempt === attempt && r.lease === hash(lease) && fresh(r, now));
  if (live.length > 1) throw new BrowserAskError("Multiple live browsers on this attempt. End all but one before asking.");
  const r = live[0];
  if (!r) throw new BrowserAskError("No eligible live browser on this attempt. Start a live Chrome or Chromium session first.");
  if (r.state !== "idle" || r.holder || r.ask) throw new BrowserAskError("The live browser is busy or already waiting for a person.");
  return r;
}

export async function browserOpening(s: Scope, step: number, attempt: string, lease: string, deadline: number) {
  const redis = await cacheClient();
  if (!redis || !enabled()) throw new BrowserAskError("Live browser control is unavailable.");
  const sessions = await redis.smembers("live-sessions:" + hash(JSON.stringify([s.tenant, s.project, s.runId])));
  const raw = sessions.length ? await redis.mget(...sessions.map(id => controlKey(s, id))) : [];
  const now = Date.now();
  const r = selectBrowser(raw.flatMap(v => v ? [JSON.parse(v)] : []), step, attempt, lease, now);
  const end = Math.min(deadline, r.hardEnd, now + r.waitSec * 1000 - r.spentMs);
  if (!(end > now)) throw new BrowserAskError("The paid browser wait has expired.");
  const browser: BrowserAsk = { session: r.session, generation: r.generation, deadlineAt: new Date(end).toISOString() };
  const key = controlKey(s, r.session), old = raw[sessions.indexOf(r.session)]!;
  return { browser, project: s.project, key, old, next: (id: string) => JSON.stringify({
    ...r, epoch: r.epoch + 1, hardEnd: end, ask: { id, epoch: r.epoch + 1, hardEnd: r.hardEnd, since: now, spentMs: r.spentMs },
  }) };
}

async function current(q: OpenQuestion) {
  const redis = await cacheClient();
  if (!redis || !enabled() || !q.browser || !q.project) return;
  const key = controlKey({ ...q, project: q.project }, q.browser.session);
  const old = await redis.get(key);
  if (!old) return;
  const r: Control = JSON.parse(old);
  if (r.ask?.id !== q.id || r.session !== q.browser.session || r.generation !== q.browser.generation ||
      r.hardEnd !== Date.parse(q.browser.deadlineAt) || r.attempt !== q.attempt || r.step !== q.step || !fresh(r, Date.now())) return;
  return { r, key, old };
}

export const browserAvailable = (q: OpenQuestion) => current(q).then(Boolean, () => false);

// After approval.before, require the controller to clear the holder at the release epoch.
export async function browserAnswer(q: OpenQuestion, reply: BrowserReply) {
  let snapshot = await current(q);
  if (!snapshot) return;
  const { r } = snapshot, h = r.holder;
  if (h) {
    if (r.state !== "held" || h.actor !== reply.actor || !reply.clientId || h.client !== hash(reply.clientId)
        || h.id !== reply.controlId || r.epoch !== reply.epoch || h.until <= Date.now()) return;
    const { liveControls } = await import("./live-control.ts" as string);
    await liveControls.write({ tenant: q.tenant, project: q.project, runId: q.runId, session: r.session },
      reply.actor, { ...reply, session: r.session, generation: r.generation, action: "release" }, 0);
    const end = Math.min(Date.now() + 3000, r.hardEnd);
    do {
      await sleep(50);
      snapshot = await current(q);
      if (!snapshot || snapshot.r.epoch !== r.epoch + 1) return;
    } while (snapshot.r.state === "releasing" && Date.now() < end);
  } else if (reply.handback || r.epoch !== r.ask!.epoch) return;
  const { key, old, r: page } = snapshot;
  if (page.state !== "idle" || page.holder || Date.now() >= r.hardEnd) return;
  const ask = page.ask!;
  delete page.ask;
  page.epoch++;
  page.hardEnd = ask.hardEnd;
  page.spentMs = ask.spentMs + Date.now() - ask.since; // driving overlaps the ask
  return { key, old, next: JSON.stringify(page) };
}
