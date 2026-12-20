// Both take and answer compare the full controller record, including the opening and deadline.
import { digest, liveControlKey, takeoverEnabled, type LiveRecord } from "./live-control.ts";
import { controlSessions } from "./live-control-door.ts";
import type { BrowserAsk } from "../../foldrun-core/src/store.ts";
import { cacheClient } from "./cache.ts";
import type { OpenQuestion } from "./operator-store.ts";

export class BrowserAskError extends Error {}
export const HANDBACK = "Browser handed back. Inspect the page before continuing.";
type Scope = { tenant: string; project: string; runId: string };
type Control = Pick<LiveRecord, "sessionId" | "generation" | "lease" | "attempt" | "step" | "at" | "validUntil" |
  "state" | "epoch" | "hardEnd" | "spentMs" | "waitSec" | "holder" | "ask">;
export type BrowserReply = { actor: string; handback?: boolean };
const fresh = (r: Control, now: number) => r.validUntil > now && (!r.holder || r.holder.until > now) && r.hardEnd > now && r.at > now - 10000 && r.state !== "closed";

export function selectBrowser(records: Control[], step: number, attempt: string, lease: string, now: number) {
  const live = records.filter(r => r.step === step && r.attempt === attempt && r.lease === digest(lease) && fresh(r, now));
  if (live.length > 1) throw new BrowserAskError("Multiple live browsers on this attempt. End all but one before asking.");
  const r = live[0];
  if (!r) throw new BrowserAskError("No eligible live browser on this attempt. Start a live Chrome or Chromium session first.");
  if (r.state !== "idle" || r.holder || r.ask) throw new BrowserAskError("The live browser is busy or already waiting for a person.");
  return r;
}

export async function browserOpening(s: Scope, step: number, attempt: string, lease: string, deadline: number) {
  const redis = await cacheClient();
  if (!redis || !takeoverEnabled()) throw new BrowserAskError("Live browser control is unavailable.");
  const sessions = await controlSessions(s);
  const raw = sessions.length ? await redis.mget(...sessions.map(id => liveControlKey({ ...s, sessionId: id }))) : [];
  const now = Date.now();
  const r = selectBrowser(raw.flatMap(v => v ? [JSON.parse(v)] : []), step, attempt, lease, now);
  const end = Math.min(deadline, r.hardEnd, now + r.waitSec * 1000 - r.spentMs);
  if (!(end > now)) throw new BrowserAskError("The paid browser wait has expired.");
  const browser: BrowserAsk = { sessionId: r.sessionId, generation: r.generation, deadlineAt: new Date(end).toISOString() };
  const key = liveControlKey({ ...s, sessionId: r.sessionId }), old = raw[sessions.indexOf(r.sessionId)]!;
  return { browser, project: s.project, key, old, next: (id: string) => JSON.stringify({
    ...r, epoch: r.epoch + 1, hardEnd: end, ask: { id, epoch: r.epoch + 1, hardEnd: r.hardEnd, since: now, spentMs: r.spentMs },
  }) };
}

async function current(q: OpenQuestion) {
  const redis = await cacheClient();
  if (!redis || !takeoverEnabled() || !q.browser || !q.project) return;
  const key = liveControlKey({ ...q, project: q.project, sessionId: q.browser.sessionId });
  const old = await redis.get(key);
  if (!old) return;
  const r: Control = JSON.parse(old);
  if (r.ask?.id !== q.id || r.sessionId !== q.browser.sessionId || r.generation !== q.browser.generation ||
      r.hardEnd !== Date.parse(q.browser.deadlineAt) || r.attempt !== q.attempt || r.step !== q.step || !fresh(r, Date.now())) return;
  return { r, key, old };
}

export const browserAvailable = (q: OpenQuestion) => current(q).then(Boolean, () => false);

// The control route alone releases. The recorded actor is written by
// the controller acknowledgement and survives an answer hook refusal.
export async function browserAnswer(q: OpenQuestion, reply: BrowserReply) {
  const snapshot = await current(q);
  if (!snapshot) return;
  const { key, old, r: page } = snapshot;
  const ask = page.ask!;
  if (page.state !== "idle" || page.holder || Date.now() >= page.hardEnd ||
      (ask.releasedBy ? ask.releasedBy !== reply.actor : reply.handback)) return;
  delete page.ask;
  page.epoch++;
  page.hardEnd = ask.hardEnd;
  page.spentMs = ask.spentMs + Date.now() - ask.since;
  return { key, old, next: JSON.stringify(page) };
}
