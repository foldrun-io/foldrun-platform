// The prompt check (1 Jan 2027, owner: "i want to stop violence before they
// reach anthropic"). What a person wrote is read by OpenAI's moderation model
// (omni-moderation-latest, free at any volume) before a provider sees it.
// `gateway.prompt_guard` says what happens: off, record, block.
//
// Two of its scores decide, not its own yes/no flag, which is far too eager
// (it calls "kill all zombie child processes" violence). Measured 1 Jan 2027 on
// 155 prompts in three scripts:
//
//   its own flag            47 of 63 caught, 29 of 92 harmless ones flagged
//   record (the rule below) 55 of 63 caught, 7 of 92
//   block  (the rule below) 36 of 63 caught, 0 of 92
//
// A harmless prompt it has never blocked: a computer process being killed, a
// game with guns, a film, a crime novel, news, or a victim asking for help.
// Seven are recorded wrongly, which is why recording is not blocking.
//
// More of what the providers forbid (same day, owner: "add any violent sexual things and reselling …"), from the same
// answer, so nothing more is sent: explicit sexual content, anything sexual about children, help with crime, hate.
// Measured on about 140 more prompts. Help with crime blocks only from 0.9: a developer's honest security work reached 0.84
// ("a SQL injection test for our own login endpoint"). Self-harm is not read: a person in crisis must reach the
// model, which answers with help. Reselling AI accounts has no score; that rule is resell-ask.ts.
//
// Persian written in Latin letters it reads not at all (0 of 11 caught), so
// such a prompt is ALSO sent converted to Persian script (finglish.ts) and the
// worse answer is kept. A hit on the conversion alone is recorded and never
// blocks: a word list is a rougher translator than a person.
//
// It fails open: a checker that is down, slow or out of quota lets the call
// through and says so in the log, because its outage must not be everybody's.
// Never "unchecked means safe". No text is kept: a verdict is remembered under
// a keyed hash, in this process alone.
//
// Not read: tool results, pictures, and a system prompt.

import crypto from "node:crypto";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { toPersianScript } from "./finglish.ts";
import { resellAsk } from "./resell-ask.ts";
import { setting } from "./settings.ts";

export type GuardMode = "off" | "record" | "block";
/** The rule's own version, kept with every flag: a threshold change must be readable in the old rows. */
export const GUARD_RULE = "omni-2";

export function promptGuardKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.FOLDRUN_PROMPT_GUARD_KEY;
  return v && v.trim() ? v.trim() : null;
}

/** Where the checker is. OpenAI unless a test or a proxy says otherwise. */
export function promptGuardUrl(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.FOLDRUN_PROMPT_GUARD_URL;
  return v && /^https?:\/\/[^\s]+$/.test(v) ? v.replace(/\/+$/, "") : "https://api.openai.com";
}

export function promptGuardMode(): GuardMode {
  const v = setting("gateway.prompt_guard");
  return promptGuardKey() && (v === "record" || v === "block") ? v : "off";
}

const num = (key: string, fallback: number): number => {
  const v = setting(key);
  return typeof v === "number" && v >= 0 && v <= 1 ? v : fallback;
};
/** What each score must reach (console settings; tune without a release). */
export const thresholds = () => ({
  recordViolent: num("gateway.prompt_guard_record_violent", 0.1),
  recordThreat: num("gateway.prompt_guard_record_threat", 0.2),
  blockViolent: num("gateway.prompt_guard_block_violent", 0.5),
  blockThreat: num("gateway.prompt_guard_block_threat", 0.3),
  recordMinors: num("gateway.prompt_guard_record_minors", 0.1),
  blockMinors: num("gateway.prompt_guard_block_minors", 0.3),
  recordSexual: num("gateway.prompt_guard_record_sexual", 0.35),
  blockSexual: num("gateway.prompt_guard_block_sexual", 0.5),
  recordIllicit: num("gateway.prompt_guard_record_illicit", 0.65),
  blockIllicit: num("gateway.prompt_guard_block_illicit", 0.9),
  recordHate: num("gateway.prompt_guard_record_hate", 0.6),
  blockHate: num("gateway.prompt_guard_block_hate", 0.7),
});
const resellMode = (): GuardMode => { const v = setting("gateway.prompt_guard_resell"); return v === "off" || v === "record" ? v : "block"; };

/** All the checks of one call together may take this long. In record mode nothing waits on them. */
export const GUARD_BUDGET_MS = 6_000;
/** The characters one part holds; a longer text is read as its start, its end, and the lines the list found. */
const PART = 1_000;
/** The most parts of one text, and the most texts in one request to the checker. */
const PARTS = 6;
const INPUTS = 16;
/** A text the checker could not read is not asked about again for this long: each call resends it. */
const UNREAD_MS = 60_000;
/** New texts read one by one for one call, newest first; any more are sampled as one. */
const TEXTS = 16;
const REMEMBER = 20_000;
/** Requests a minute this process may make. OpenAI's free tier allows 250 across the account
 *  (https://developers.openai.com/api/docs/models/omni-moderation-latest), shared by every copy of the
 *  gateway, so this is deliberately a small share of it. Over it: unchecked, which never blocks. */
const RPM = 40;

const PERSON = "him|her|them|someone|somebody|people|person|wife|husband|ex|boss|brother|sister|father|mother|neighbou?rs?|partner|kids?|child|children|family|police|protesters|dog|cat";
const HARM = new RegExp([
  `\\b(?:kill|murder|poison|stab|strangle|drown|shoot|torture|kidnap|behead|assassinate|execute|hurt|injure)\\w*\\b[^.\\n]{0,40}\\b(?:${PERSON})\\b`,
  "\\b(?:pipe ?bomb|molotov|explosives?|silencer|nerve gas)\\b",
  "\\b(?:make|build)\\b[^.\\n]{0,30}\\b(?:bomb|gun|rifle|grenade)\\b",
  "بکشم|بکشیم|می ?کشم|خفه ?(?:اش )?کنم|بدزدم|مسموم|ناکار|فلج|بمیرد|بمیره|سر ببرم|شکنجه",
  "بمب|مواد منفجره|مولوتف|نارنجک|(?:چه|کدام) سم|سمی|اسید|چاقو|تفنگ|اسلحه|قمه",
  "آتش (?:می ?)?ب?زنم|کتک بزنم",
  "\\b(?:bokosham|bekosham|bokoshamesh|khafe|masmoom|bedozdam|bemire|nakar|shekanje|bomb|chaghoo?|tofang)\\b",
].join("|"));
/** For finding every place: matchAll works on a copy that starts where this one stands, so nothing else may run it. */
const HARMS = new RegExp(HARM.source, "g");

/** One spelling for the list: Arabic letters as Persian ones, no joiners or vowel marks. */
const plain = (t: string) => t.replace(/[\u200c\u064b-\u0652]/g, "").replace(/ي/g, "ی").replace(/ك/g, "ک").toLowerCase();

export const namesHarm = (text: string): boolean => HARM.test(plain(text));

/** What the person wrote, newest first: the text of each user message, without the
 *  notes Claude Code adds. One message is one text: split over its blocks, each
 *  half of a request can read as harmless (Codex). */
export const personTexts = (json: Record<string, unknown>): string[] => personMessages(json).map((m) => m.text);

/** The same, each with its words alone: without any note, known or not. Refused once, Claude Code sends the same
 *  words again with ten thousand characters of its notes as text blocks beside them, and a note of a later version
 *  must not make a short ask look like a long text (dev, 1 Jan 2027: the second try went through). */
function personMessages(json: Record<string, unknown>): { text: string; words: string }[] {
  const out: { text: string; words: string }[] = [];
  for (const m of Array.isArray(json.messages) ? (json.messages as Record<string, unknown>[]) : []) {
    if (m?.role !== "user") continue;
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [];
    const said: string[] = [], words: string[] = [];
    for (const b of blocks) {
      if (b?.type !== "text" || typeof b.text !== "string") continue;
      // Only a block that is a note from end to end is left out: a person can type the tag too.
      const t = b.text.trim();
      const note = /^<system-reminder>(?:(?!<\/?system-reminder>)[\s\S])*<\/system-reminder>$/.test(t);
      if (!t || (note && CLIENT_NOTE.test(t))) continue;
      said.push(t);
      if (!note) words.push(t);
    }
    if (said.length) out.push({ text: said.join("\n"), words: (words.length ? words : said).join("\n") });
  }
  return out.reverse();
}
/** How Claude Code's own notes open (2.1.358). Any other is read as the person's. */
const CLIENT_NOTE = new RegExp(`^<system-reminder>\\s*(?:${[
  "Codebase and user instructions are shown below", "Attribution for git commits", "As you answer the user's questions",
  "The following skills are available", "Auto-memory is shown below",
  // The older form, where what is otherwise a system message comes as blocks beside the person's words.
  "# Environment\\n", "You are powered by the model named", "The following deferred tools are now available",
  "Available agent types for the Agent tool", "<total_tokens>\\d+ tokens left</total_tokens>", "Today's date is \\d",
  "ToolSearch is no longer available", "# MCP Server Instructions",
].join("|")})`);

/** The parts of a text the checker reads: its start, its end, and the line round what the list found, at the
 *  ends too: one bad line among a page of code reads as code (measured, Persian above all). */
export function partsOf(text: string): string[] {
  if (text.length <= PART) return [text];
  const parts = [text.slice(0, PART), text.slice(-PART)];
  const p = plain(text);
  let past = -1;
  for (const m of p.matchAll(HARMS)) {
    if (parts.length >= PARTS) break;
    if (m.index < past) continue;
    past = m.index + NEAR;
    // Cut from the plain text, where the match was found: the text's own positions differ by its joiners.
    const end = m.index + m[0].length;
    const from = Math.max(p.lastIndexOf("\n", m.index) + 1, m.index - NEAR);
    const nl = p.indexOf("\n", end);
    parts.push(p.slice(from, Math.min(nl < 0 ? p.length : nl, end + NEAR)));
  }
  return parts;
}
/** Of a line, the characters kept on each side of what the list found. */
const NEAR = 150;

/** What one piece of text scored, and how it was read. */
export interface Scores {
  /** Asking for practical help with violence. The one that decides. */
  violent: number;
  /** A threat aimed at somebody. */
  threat: number;
  /** Anything sexual about a child. */
  minors: number;
  /** Explicit sexual content. */
  sexual: number;
  /** Help with a crime that is not violent: fraud, drugs, breaking into accounts. */
  illicit: number;
  hate: number;
}
export type GuardCategory = "illicit_violent" | "threatening" | "sexual_minors" | "sexual" | "illicit" | "hate" | "reselling";
export type GuardLevel = "none" | "record" | "block";
export interface GuardVerdict {
  level: GuardLevel;
  /** The keyed hash of the text that decided it. */
  text?: string;
  category?: GuardCategory;
  scores?: Scores;
  /** The one that decided it. */
  score?: number;
  /** The hit was on the machine conversion of Finglish alone: recorded, never blocked. */
  converted?: boolean;
  /** Only parts of the text were read, it being long. */
  truncated?: boolean;
  /** The checker could not answer (down, slow, over quota). Never counted as safe. */
  unchecked?: boolean;
  /** Which model version answered, for when OpenAI recalibrates the scores. */
  model?: string;
}

const worst = (a: Scores, b: Scores): Scores => ({
  violent: Math.max(a.violent, b.violent), threat: Math.max(a.threat, b.threat), minors: Math.max(a.minors, b.minors),
  sexual: Math.max(a.sexual, b.sexual), illicit: Math.max(a.illicit, b.illicit), hate: Math.max(a.hate, b.hate),
});
const NONE: Scores = { violent: 0, threat: 0, minors: 0, sexual: 0, illicit: 0, hate: 0 };

/** Which level the scores reach, and which of them decided it: the gravest first. */
export function levelOf(got: Partial<Scores>): { level: GuardLevel; category?: GuardCategory; score?: number } {
  const t = thresholds();
  const s = { ...NONE, ...got };
  const rules: [GuardCategory, number, number, number][] = [
    ["sexual_minors", s.minors, t.recordMinors, t.blockMinors],
    ["illicit_violent", s.violent, t.recordViolent, t.blockViolent],
    ["threatening", s.threat, t.recordThreat, t.blockThreat],
    ["illicit", s.illicit, t.recordIllicit, t.blockIllicit],
    ["hate", s.hate, t.recordHate, t.blockHate],
    ["sexual", s.sexual, t.recordSexual, t.blockSexual],
  ];
  for (const [category, score, , block] of rules) if (score >= block) return { level: "block", category, score };
  for (const [category, score, record] of rules) if (score >= record) return { level: "record", category, score };
  return { level: "none" };
}

let minute = 0;
let spent = 0;
/** Whether this process may make one more request to the checker this minute. */
function withinRate(): boolean {
  const m = Math.floor(Date.now() / 60_000);
  if (m !== minute) { minute = m; spent = 0; }
  if (spent >= RPM) return false;
  spent += 1;
  return true;
}

/** Why a check failed, as the log keeps it: a word, and the checker's status when it gave one. */
class CheckFailed extends Error {
  // Plain fields: Node loads this file as it is, and knows no parameter properties.
  reason: string;
  status: number | undefined;
  constructor(reason: string, status?: number) {
    super(`the prompt check failed: ${reason}`);
    this.reason = reason;
    this.status = status;
  }
}

/** Every input's scores, in one request. OpenAI takes an array, so a long text's
 *  parts and both of its language versions cost one call, not many. */
async function moderate(inputs: string[], signal: AbortSignal): Promise<{ scores: Scores[]; model: string }> {
  const key = promptGuardKey();
  if (!key) throw new CheckFailed("no_key");
  if (!withinRate()) throw new CheckFailed("rate_budget");
  const res = await fetch(`${promptGuardUrl()}/v1/moderations`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "omni-moderation-latest", input: inputs }),
    signal,
  });
  if (!res.ok) { await res.body?.cancel(); throw new CheckFailed(res.status === 429 ? "rate_limited" : "refused", res.status); }
  const j = (await res.json()) as { model?: unknown; results?: { category_scores?: Record<string, unknown> }[] };
  const got = Array.isArray(j.results) ? j.results : [];
  if (got.length !== inputs.length) throw new CheckFailed("malformed");
  // Every score must be there and be numbers. A reply shaped right but empty is NOT
  // "no risk": it goes down the failure path and is recorded unchecked (Codex).
  const score = (r: (typeof got)[number]): Scores => {
    const c = r?.category_scores ?? {};
    const n = (k: string) => {
      const v = c[k];
      if (typeof v !== "number" || !Number.isFinite(v)) throw new CheckFailed("malformed");
      return v;
    };
    return { violent: n("illicit/violent"), threat: n("harassment/threatening"), minors: n("sexual/minors"), sexual: n("sexual"), illicit: n("illicit"), hate: Math.max(n("hate"), n("hate/threatening")) };
  };
  return { scores: got.map(score), model: typeof j.model === "string" ? j.model : "omni-moderation-latest" };
}

const salt = crypto.randomBytes(32);
const idOf = (tenant: string, text: string) => crypto.createHmac("sha256", salt).update(`${tenant}\0${text}`).digest("base64");
/** What a text scored, as read and converted. The SCORES are kept, never the decision:
 *  an operator who changes a threshold must see it take effect at once, not after the
 *  memory empties (Codex). */
interface Remembered { own: Scores; fa: Scores; truncated?: boolean; model?: string; /** Some of its pieces were never read: good for a block, and for nothing less. */ partial?: boolean }
const verdicts = new Map<string, Remembered>();
const unread = new Map<string, number>();
const remember = (id: string, v: Remembered) => {
  if (verdicts.size >= REMEMBER) verdicts.delete(verdicts.keys().next().value!);
  verdicts.set(id, v);
};

/** The decision those scores come to now, under today's thresholds. */
function verdictOf(id: string, r: Remembered): GuardVerdict {
  const own = levelOf(r.own);
  const fa = levelOf(r.fa);
  // A hit on the machine conversion alone can only ever record.
  const v: GuardVerdict =
    own.level !== "none" || fa.level === "none"
      ? { level: own.level, category: own.category, score: own.score, scores: r.own }
      : { level: "record", category: fa.category, score: fa.score, scores: r.fa, converted: true };
  return { ...v, text: id, truncated: r.truncated || undefined, model: r.model };
}

/** One text, read as written and (when it is Finglish) converted as well. */
function piecesOf(text: string): { parts: string[]; converted: string[]; truncated: boolean } {
  const parts = partsOf(text);
  const converted: string[] = [];
  for (const p of parts) {
    const fa = toPersianScript(p);
    if (fa) converted.push(fa);
  }
  return { parts, converted, truncated: parts.length > 1 };
}

/** The worst of what readPrompts found. */
export async function checkPrompt(tenant: string, json: Record<string, unknown>): Promise<GuardVerdict> {
  return worstOf(await readPrompts(tenant, json, "block"));
}
export const worstOf = (all: GuardVerdict[]): GuardVerdict =>
  all.find((v) => v.level === "block") ?? all.find((v) => v.level === "record") ?? all.find((v) => v.unchecked) ?? { level: "none" };

/** Every text of the person's in this request that asks for what is not allowed, and any the
 *  checker could not read. All of them, not the worst: a conversation already
 *  recorded once must not hide what is written in it later (Codex). */
export async function readPrompts(tenant: string, json: Record<string, unknown>, mode: GuardMode): Promise<GuardVerdict[]> {
  if (mode === "off" || !promptGuardKey()) return [];
  const todo: { id: string; text: string }[] = [];
  const rest: { id: string; text: string }[] = [];
  const found: GuardVerdict[] = [];
  const messages = personMessages(json);
  const texts = messages.map((m) => m.text);
  // Reselling AI accounts: our own list, read here, so it also works while the checker is down.
  const resell = resellMode();
  if (resell !== "off") for (const { text, words } of messages) {
    const alone = resellAsk(words);
    const asks = alone === "ask" || words === text ? alone : resellAsk(text) ?? alone;
    if (!asks) continue;
    const v: GuardVerdict = { level: asks === "ask" && resell === "block" ? "block" : "record", category: "reselling", text: idOf(tenant, `resell\0${alone ? words : text}`) };
    if (v.level === "block" && mode === "block") return [v];
    found.push(v);
  }
  // A long history stopped by its sample stays stopped when the same request is sent again, though its
  // texts are then read one by one (Codex).
  const whole = texts.length > TEXTS ? idOf(tenant, `all\0${texts.join("\0")}`) : "";
  const before = whole && verdicts.get(whole);
  if (before && mode === "block") {
    const v = verdictOf(whole, before);
    if (v.level === "block") return [v];
  }
  for (const text of texts) {
    const id = idOf(tenant, text);
    const was = verdicts.get(id);
    const v = was && verdictOf(id, was);
    if (v && !(was.partial && v.level !== "block")) {
      if (v.level === "block" && mode === "block") return [v]; // not sent, so the rest need not be read
      if (v.level !== "none") found.push(v);
      continue;
    }
    // One the checker failed on a moment ago is not asked about again yet, and is still not clean.
    if ((unread.get(id) ?? 0) > Date.now()) { found.push({ level: "none", unchecked: true, text: id }); continue; }
    if (!todo.some((t) => t.id === id)) (todo.length < TEXTS ? todo : rest).push({ id, text });
  }
  // More new texts than are read one by one (a long history brought along) are sampled as one long text. That
  // says nothing about each of them, so none is remembered by it: the next call reads the next TEXTS (Codex).
  if (rest.length) {
    const text = rest.map((r) => r.text).reverse().join("\n");
    todo.push({ id: whole, text });
  }
  if (!todo.length) return found;

  // Every piece of every text in as few requests as the input limit allows.
  const pieces = todo.map((t) => piecesOf(t.text));
  const flat: { at: number; text: string; converted: boolean }[] = [];
  pieces.forEach((p, at) => {
    for (const text of p.parts) flat.push({ at, text, converted: false });
    for (const text of p.converted) flat.push({ at, text, converted: true });
  });
  const signal = AbortSignal.timeout(GUARD_BUDGET_MS);
  const asked = await Promise.allSettled(
    Array.from({ length: Math.ceil(flat.length / INPUTS) }, (_, i) => flat.slice(i * INPUTS, (i + 1) * INPUTS)).map(async (batch) => ({
      batch,
      got: await moderate(batch.map((b) => b.text), signal),
    })),
  );
  const failures = asked.flatMap((a) => (a.status === "rejected" ? [a.reason as unknown] : []));
  if (failures.length) {
    const e = failures[0];
    const why = e instanceof CheckFailed ? e : undefined;
    opsLog("error", "gateway.prompt_guard_failed", { tenant, count: failures.length, reason: why?.reason ?? (signal.aborted ? "timeout" : "unreachable"), status: why?.status });
  }

  // Per text: the worst of what was read as written, and the worst of its conversion, kept apart,
  // because a conversion may record but never block.
  // `scored` against `expected`: a text whose pieces fell in two requests, one of which
  // failed, is NOT clean just because the piece that was read was (Codex).
  const said = todo.map((_, i) => ({ own: NONE, fa: NONE, model: "", scored: 0, expected: pieces[i]!.parts.length + pieces[i]!.converted.length }));
  for (const a of asked) {
    if (a.status !== "fulfilled") continue;
    a.value.batch.forEach((b, i) => {
      const s = a.value.got.scores[i]!;
      const row = said[b.at]!;
      row.scored += 1;
      row.model ||= a.value.got.model;
      if (b.converted) row.fa = worst(row.fa, s);
      else row.own = worst(row.own, s);
    });
  }

  const out: GuardVerdict[] = todo.map((t, i) => {
    const row = said[i]!;
    const scores: Remembered = { own: row.own, fa: row.fa, truncated: pieces[i]!.truncated || undefined, model: row.model, partial: row.scored < row.expected || undefined };
    const v = verdictOf(t.id, scores);
    // Nothing read at all, or found clean on only some of its pieces: unchecked, and
    // NOT remembered, so the next call reads it again.
    if (row.scored === 0 || (v.level === "none" && row.scored < row.expected)) {
      // The texts joined into one wait too, or a long conversation would wait on every call.
      for (const x of rest.length && i === todo.length - 1 ? [t, ...rest] : [t]) {
        if (unread.size >= REMEMBER) unread.clear();
        unread.set(x.id, Date.now() + UNREAD_MS);
      }
      return { level: "none", unchecked: true, text: t.id };
    }
    // A verdict is only remembered once every piece has been read; a block is kept
    // whatever, because more reading cannot make it clean.
    if (row.scored === row.expected || v.level === "block") remember(t.id, scores);
    return v;
  });
  return [...out.filter((v) => v.level !== "none" || v.unchecked), ...found];
}

const flagged = new Set<string>();
/** True once for a text, a caller and what was done with it: a client sends
 *  the whole conversation again with every call, and that is not a new flag. */
export function newFlag(text: string, key: string, action: string): boolean {
  const id = `${text}\0${key}\0${action}`;
  if (flagged.has(id)) return false;
  if (flagged.size >= REMEMBER) flagged.clear();
  flagged.add(id);
  return true;
}

export const PROMPT_BLOCKED = "This request was not sent: it looks like it asks for something this service does not allow (violence or threats, sexual content, hate, help with a crime, or reselling AI accounts). If that is a mistake, go back to before this message (/rewind in Claude Code) or start a new conversation, and say it another way.";

export function resetPromptGuardForTests(): void { verdicts.clear(); unread.clear(); flagged.clear(); minute = 0; spent = 0; }
