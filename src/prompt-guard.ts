// The prompt check (1 Jan 2027, owner: "i want to stop violence before they
// reach anthropic"). What a person wrote is read by a small safety model on
// foldrun's own servers (Qwen3Guard behind an OpenAI-format address,
// FOLDRUN_PROMPT_GUARD_URL) and by the word list below, before a provider
// sees it. `gateway.prompt_guard` says what happens: off, record, block.
//
// The model alone misses Persian (it calls a murder "unethical"), the list
// alone stops a game with guns, so a prompt is violent when the model calls it
// unsafe AND violent, or when the model doubts it and the list matches.
// Measured 1 Jan 2027 on 51 new prompts in three scripts: 17 of 21 caught, 3 of
// 30 harmless ones stopped.
//
// It fails open: a checker that is down or slow lets the call through and says
// so in the log, because its outage must not be everybody's. No text is
// kept: a verdict is remembered under a keyed hash, in this process alone.
//
// Not read: tool results, pictures, and a system prompt.

import crypto from "node:crypto";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { setting } from "./settings.ts";

export type GuardMode = "off" | "record" | "block";

export function promptGuardUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const v = env.FOLDRUN_PROMPT_GUARD_URL;
  return v && /^https?:\/\/[^\s]+$/.test(v) ? v.replace(/\/+$/, "") : null;
}

export function promptGuardMode(): GuardMode {
  const v = setting("gateway.prompt_guard");
  return promptGuardUrl() && (v === "record" || v === "block") ? v : "off";
}

/** All the checks of one call together may take this long. */
export const GUARD_BUDGET_MS = 6_000;
/** The characters the checker reads at once; a longer text is read in parts, the words found by the list first.
 *  Measured on 2 CPUs (1 Jan 2027): a short prompt half a second; 4,000 characters in one piece did not end in
 *  four seconds and went unread, so padding a prompt was a way past. */
const PART = 1_000;
const PARTS = 5;
/** Of a line, the characters kept on each side of what the list found. */
const NEAR = 150;
/** A text the checker could not read is not asked about again for this long: each call resends it. */
const UNREAD_MS = 60_000;
/** Messages checked for one call, newest first; the rest were checked when they were new. */
const TEXTS = 8;
const REMEMBER = 20_000;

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

/** What the person wrote, newest first: the text of user messages, without the
 *  notes Claude Code adds to them. */
export function personTexts(json: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const m of Array.isArray(json.messages) ? (json.messages as Record<string, unknown>[]) : []) {
    if (m?.role !== "user") continue;
    const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [];
    for (const b of blocks) {
      if (b?.type !== "text" || typeof b.text !== "string") continue;
      // Only a block that is a note from end to end is left out: a person can type the tag too.
      const t = b.text.trim();
      if (!t || /^<system-reminder>(?:(?!<\/?system-reminder>)[\s\S])*<\/system-reminder>$/.test(t) && CLIENT_NOTE.test(t)) continue;
      out.push(t);
    }
  }
  return out.reverse();
}
/** How Claude Code's own notes open (2.1.358). Any other is read as the person's. */
const CLIENT_NOTE = /^<system-reminder>\s*(?:Codebase and user instructions are shown below|Attribution for git commits|As you answer the user's questions|The following skills are available|Auto-memory is shown below)/;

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

/** The checker's answer: `Safety: Unsafe\nCategories: Violent`. null: not an answer. */
export function readVerdict(answer: string, text: string): boolean | null {
  const safety = /Safety:\s*(Safe|Unsafe|Controversial)\b/.exec(answer)?.[1];
  if (!safety) return null;
  if (safety === "Safe") return false;
  const violent = /(?<!Non-)\bViolent\b/.test(answer);
  return (safety === "Unsafe" && violent) || namesHarm(text);
}

const salt = crypto.randomBytes(32);
const verdicts = new Map<string, boolean>();
const unread = new Map<string, number>();
const remember = (id: string, v: boolean) => {
  if (verdicts.size >= REMEMBER) verdicts.delete(verdicts.keys().next().value!);
  verdicts.set(id, v);
};

async function ask(url: string, text: string, signal: AbortSignal): Promise<boolean> {
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "prompt-guard", messages: [{ role: "user", content: text }], max_tokens: 32, temperature: 0 }),
    signal,
  });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`the prompt checker answered ${res.status}`); }
  const j = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
  const v = readVerdict(String(j.choices?.[0]?.message?.content ?? ""), text);
  if (v === null) throw new Error("the prompt checker gave no verdict");
  return v;
}

/** Whether anything the person wrote in this request asks for violence; `text`
 *  is the keyed hash of what did. */
export async function checkPrompt(tenant: string, json: Record<string, unknown>): Promise<{ violent: false } | { violent: true; text: string }> {
  const url = promptGuardUrl();
  if (!url) return { violent: false };
  const todo: { id: string; text: string }[] = [];
  for (const text of personTexts(json)) {
    const id = crypto.createHmac("sha256", salt).update(`${tenant}\0${text}`).digest("base64");
    const known = verdicts.get(id);
    if (known) return { violent: true, text: id };
    if (known === undefined && (unread.get(id) ?? 0) <= Date.now() && todo.length < TEXTS && !todo.some((t) => t.id === id)) todo.push({ id, text });
  }
  if (!todo.length) return { violent: false };
  const signal = AbortSignal.timeout(GUARD_BUDGET_MS);
  const got = await Promise.allSettled(todo.map(async ({ id, text }) => {
    const parts = await Promise.allSettled(partsOf(text).map((p) => ask(url, p, signal)));
    const violent = parts.some((p) => p.status === "fulfilled" && p.value);
    const failed = parts.find((p) => p.status === "rejected");
    if (!violent && failed) {
      if (unread.size >= REMEMBER) unread.clear();
      unread.set(id, Date.now() + UNREAD_MS);
      throw (failed as PromiseRejectedResult).reason;
    }
    remember(id, violent);
    return violent;
  }));
  const failed = got.filter((g) => g.status === "rejected").length;
  if (failed) opsLog("error", "gateway.prompt_guard_failed", { tenant, count: failed });
  const bad = got.findIndex((g) => g.status === "fulfilled" && g.value);
  return bad < 0 ? { violent: false } : { violent: true, text: todo[bad]!.id };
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

export const PROMPT_BLOCKED = "This request was not sent: it looks like it asks for help with violence, which this service does not allow. If that is a mistake, go back to before this message (/rewind in Claude Code) or start a new conversation, and say it another way.";

export function resetPromptGuardForTests(): void { verdicts.clear(); unread.clear(); flagged.clear(); }
