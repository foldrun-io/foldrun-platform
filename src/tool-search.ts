// Tool search, run by foldrun (T2, foldrun-infra docs/anthropic-tools-parity-plan.md; owner, 16 Dec 2026).
//
// Anthropic's `tool_search_tool_regex_*` / `tool_search_tool_bm25_*` look through the tools a request marks
// `defer_loading: true` and load the ones that match. The gateway runs it itself (server-tools.ts), so it works
// on every model, never asking the provider to run a tool. What is matched, as Anthropic matches it: each
// deferred tool's name, description, argument names and argument descriptions.
//
//   - regex: the model writes a Python `re.search` pattern, matched case-insensitively, at most 200 characters.
//     JavaScript reads it after a few Python spellings are rewritten (`(?P<n>`, `(?P=n)`, a leading `(?i)`); a
//     pattern it still cannot read is `invalid_tool_input`. A pattern is the model's text, so it runs in a worker
//     thread with a deadline: one that backtracks without end is stopped and answered `unavailable` (Anthropic
//     reports a timeout the same way), never left holding the gateway's event loop.
//   - BM25: plain words, at most 500 characters, scored over the same text (k1 1.2, b 0.75); names are split at
//     `_`, `-`, `.` and case changes as well as kept whole.
//
// A search returns at most `limit` names (1 to 10,000, default 5), best first for BM25 and in the request's order
// for a regex. Pure apart from the worker, for the tests.

import { Worker } from "node:worker_threads";

type Json = Record<string, unknown>;

// Survives catalogue spreads but is never serialized into a provider schema.
export const remoteToolName = Symbol("remoteToolName");

export const TOOL_SEARCH_LIMITS = { pattern: 200, query: 500, limitDefault: 5, limitMax: 10_000, deferredMax: 10_000, regexMs: 1000 } as const;
export type ToolSearchError = "invalid_tool_input" | "unavailable";

/** The texts a tool is searched by, each matched on its own (so `^get_weather$` finds the name): its name,
 *  description, and every argument's name and description, through `properties`, `items`, `oneOf`, `anyOf`,
 *  `allOf` and local `$ref`s (each schema read once, at most 2,000 of them). */
export function searchFields(tool: Json & { [remoteToolName]?: string }): string[] {
  const parts: string[] = [];
  if (typeof tool.name === "string") parts.push(tool.name);
  if (tool[remoteToolName]) parts.push(tool[remoteToolName]);
  if (typeof tool.description === "string") parts.push(tool.description);
  const root = tool.input_schema;
  const seen = new Set<unknown>();
  const deref = (ref: string): unknown => {
    if (!ref.startsWith("#/")) return undefined;
    let cur: unknown = root;
    for (const seg of ref.slice(2).split("/")) {
      if (!cur || typeof cur !== "object") return undefined;
      cur = (cur as Json)[seg.replace(/~1/g, "/").replace(/~0/g, "~")];
    }
    return cur;
  };
  const walk = (schema: unknown, depth: number) => {
    if (depth > 32 || seen.size > 2000 || !schema || typeof schema !== "object" || seen.has(schema)) return;
    seen.add(schema);
    const o = schema as Json;
    // Every schema reached below the root describes an argument, directly or through a $ref or a branch (Codex r3).
    if (depth > 0 && typeof o.description === "string") parts.push(o.description);
    if (typeof o.$ref === "string") walk(deref(o.$ref), depth + 1);
    const props = o.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      for (const [k, v] of Object.entries(props as Json)) {
        parts.push(k);
        walk(v, depth + 1);
      }
    }
    if (o.items) walk(o.items, depth + 1);
    for (const key of ["oneOf", "anyOf", "allOf"]) if (Array.isArray(o[key])) for (const x of o[key] as unknown[]) walk(x, depth + 1);
  };
  walk(root, 0);
  return parts;
}

/** All of a tool's searched text as one string (BM25 scores it as one document). */
export const searchText = (tool: Json) => searchFields(tool).join("\n");

/** The search's input, checked: the pattern or query, and how many names to return. */
export function checkSearchInput(variant: "regex" | "bm25", input: Json): { text: string; limit: number } | { error: ToolSearchError } {
  const field = variant === "regex" ? "pattern" : "query";
  const text = input[field];
  const max = variant === "regex" ? TOOL_SEARCH_LIMITS.pattern : TOOL_SEARCH_LIMITS.query;
  if (typeof text !== "string" || text.trim() === "" || text.length > max) return { error: "invalid_tool_input" };
  const l = input.limit;
  if (l !== undefined && (typeof l !== "number" || !Number.isInteger(l) || l < 1 || l > TOOL_SEARCH_LIMITS.limitMax)) return { error: "invalid_tool_input" };
  return { text, limit: typeof l === "number" ? l : TOOL_SEARCH_LIMITS.limitDefault };
}

/** Python's escapes in JavaScript's Unicode spelling, read as Python 3 reads a `str` pattern (Codex review r2):
 *  `\w`, `\d` and their opposites are Unicode classes, `\A`/`\Z` the ends, a punctuation escape a literal;
 *  `\x`/`\u` must be whole (the Unicode flag refuses a short one); any other letter escape (`\U`, `\N`, `\G`,
 *  ...) is refused rather than read as something else; `\b`/`\B` are edges of that same Unicode word. */
const SAME_ESCAPES = new Set([..."sSntrfvxu0123456789"]);
const WORD = "[\\p{L}\\p{N}_]";
const SYNTAX = new Set([..."^$\\.*+?()[]{}|/"]);

/** A Python pattern in JavaScript's spelling, or null when it cannot be read the same way. */
export function jsPattern(pattern: string): RegExp | null {
  const p = pattern
    .replace(/^\(\?i\)/, "")
    .replace(/\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/g, "(?<$1>")
    .replace(/\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)/g, "\\k<$1>");
  // A back-reference to a group that did not take part matches nothing in Python and the empty string in
  // JavaScript: refused rather than read differently (Codex r5).
  if (/\\k<|\\[1-9]/.test(p.replace(/\\\\/g, ""))) return null;
  let out = "";
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!;
    if (ch !== "\\") {
      if (ch === "[" && !inClass) inClass = true;
      else if (ch === "]" && inClass) inClass = false;
      out += ch;
      continue;
    }
    const next = p[i + 1];
    if (next === undefined) return null;
    i++;
    const cls = (body: string) => (inClass ? body : `[${body}]`);
    if (next === "w") out += cls("\\p{L}\\p{N}_");
    else if (next === "d") out += "\\p{Nd}";
    else if (next === "D") out += "\\P{Nd}";
    else if (next === "W") {
      if (inClass) return null;
      out += "[^\\p{L}\\p{N}_]";
    }
    // Word edges by the same Unicode word as \w (Codex r4); inside a class \b is a backspace, as in Python.
    else if (next === "b") out += inClass ? "\\b" : `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;
    else if (next === "B") {
      if (inClass) return null;
      out += `(?:(?<=${WORD})(?=${WORD})|(?<!${WORD})(?!${WORD}))`;
    } else if (next === "A" && !inClass) out += "^";
    else if (next === "Z" && !inClass) out += "$";
    else if (next === "k" && p[i + 1] === "<") out += "\\k";
    else if (/[A-Za-z]/.test(next)) {
      if (!SAME_ESCAPES.has(next)) return null;
      out += `\\${next}`;
    } else if (/[0-9]/.test(next) || SYNTAX.has(next) || (inClass && next === "-")) out += `\\${next}`;
    else out += `\\u{${next.codePointAt(0)!.toString(16)}}`;
  }
  try {
    return new RegExp(out, "iu");
  } catch {
    return null;
  }
}

/** The worker's program: BM25 (BM25_SRC) and the regex scan, so the gateway's event loop never scores a catalogue or runs a model-written pattern itself. */
const workerSource = () => `
const { parentPort, workerData } = require("node:worker_threads");
${BM25_SRC}
let out = [];
if (workerData.mode === "bm25") out = bm25Matches(workerData.query, workerData.texts, workerData.limit);
else {
  const re = new RegExp(workerData.source, workerData.flags);
  for (let i = 0; i < workerData.texts.length && out.length < workerData.limit; i++) if (workerData.texts[i].some((t) => re.test(t))) out.push(i);
}
parentPort.postMessage(out);
`;

/** Run one job in a worker, `unavailable` past the deadline or on any failure. */
function inWorker(data: Json, ms: number): Promise<number[] | { error: ToolSearchError }> {
  return new Promise((resolve) => {
    let w: Worker;
    try {
      w = new Worker(workerSource(), { eval: true, workerData: data });
    } catch {
      // No thread to be had (resource pressure): the search is unavailable, the turn goes on (Codex r4).
      resolve({ error: "unavailable" });
      return;
    }
    let settled = false;
    const end = (v: number[] | { error: ToolSearchError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void w.terminate();
      resolve(v);
    };
    const timer = setTimeout(() => end({ error: "unavailable" }), ms);
    w.once("message", (m) => end(Array.isArray(m) ? (m as number[]) : { error: "unavailable" }));
    w.once("error", () => end({ error: "unavailable" }));
    w.once("exit", () => end({ error: "unavailable" }));
  });
}

/** The indexes of the tools (each a list of fields) a regex matches in any field, in order, at most `limit`;
 *  `unavailable` past the deadline. */
export async function regexMatches(pattern: string, texts: string[][], limit: number, ms: number = TOOL_SEARCH_LIMITS.regexMs): Promise<number[] | { error: ToolSearchError }> {
  const re = jsPattern(pattern);
  if (!re) return { error: "invalid_tool_input" };
  if (texts.length === 0) return [];
  return await inWorker({ mode: "regex", source: re.source, flags: re.flags, texts, limit }, ms);
}

/** BM25 and its word splitter, as one plain-JavaScript source: the worker runs it, and the exports below are made
 *  from the same text, so a bundler's minifying can never make the two differ. Words are lower-cased letters and
 *  digits; a name also gives its parts (`_`, `-`, `.`, case changes). k1 1.2, b 0.75; ties keep the request's order. */
const BM25_SRC = String.raw`
function terms(text) {
  const out = [];
  for (const m of text.matchAll(/[\p{L}\p{N}_.-]+/gu)) {
    const raw = m[0];
    const whole = raw.toLowerCase().replace(/^[_.-]+|[_.-]+$/g, "");
    if (whole) out.push(whole);
    const parts = raw.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").split(/[\s_.-]+/u).map((x) => x.toLowerCase()).filter(Boolean);
    if (parts.length > 1 || parts[0] !== whole) out.push(...parts);
  }
  return out;
}
function bm25Matches(query, texts, limit) {
  const docs = texts.map(terms);
  const n = docs.length;
  if (n === 0) return [];
  const avg = docs.reduce((s, d) => s + d.length, 0) / n || 1;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  const q = [...new Set(terms(query))];
  const k1 = 1.2, b = 0.75;
  const scored = [];
  docs.forEach((d, i) => {
    const tf = new Map();
    for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
    let s = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const nt = df.get(t);
      const idf = Math.log(1 + (n - nt + 0.5) / (nt + 0.5));
      s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg));
    }
    if (s > 0) scored.push({ i, s });
  });
  scored.sort((x, y) => y.s - x.s || x.i - y.i);
  return scored.slice(0, limit).map((x) => x.i);
}
`;
const bm25 = new Function(`${BM25_SRC}\nreturn { terms, bm25Matches };`)() as { terms: (text: string) => string[]; bm25Matches: (query: string, texts: string[], limit: number) => number[] };
/** Words of a text for BM25. */
export const terms = bm25.terms;
/** The indexes of `texts` that share a word with `query`, best first, at most `limit` (in-process: tests only). */
export const bm25Matches = bm25.bm25Matches;

/** Run one search over the deferred tools (name → its definition as the model would be given it). */
export async function searchTools(variant: "regex" | "bm25", input: Json, deferred: Map<string, Json>): Promise<{ names: string[] } | { error: ToolSearchError }> {
  const checked = checkSearchInput(variant, input);
  if ("error" in checked) return checked;
  const names = [...deferred.keys()];
  const got = variant === "bm25"
    ? names.length ? await inWorker({ mode: "bm25", query: checked.text, texts: names.map((n) => searchText(deferred.get(n)!)), limit: checked.limit }, TOOL_SEARCH_LIMITS.regexMs * 5) : []
    : await regexMatches(checked.text, names.map((n) => searchFields(deferred.get(n)!)), checked.limit);
  return Array.isArray(got) ? { names: got.map((i) => names[i]!) } : got;
}

/** Every name loaded in this conversation, by foldrun's search (`tool_search_tool_result` in the assistant's turns)
 *  or the caller's own (`tool_reference` in its `tool_result`s), in the order they were loaded (Codex r5: the order
 *  the running loop gave them, so a replay keeps the cached prefix). */
export function loadedInConversation(messages: unknown): string[] {
  const out = new Set<string>();
  if (!Array.isArray(messages)) return [];
  const refs = (list: unknown) => {
    if (Array.isArray(list)) for (const r of list as Json[]) if (r && r.type === "tool_reference" && typeof r.tool_name === "string") out.add(r.tool_name);
  };
  for (const m of messages as Json[]) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const b of m.content as Json[]) {
      if (!b) continue;
      if (m.role === "assistant" && b.type === "tool_search_tool_result") {
        const c = b.content as Json | undefined;
        if (c && c.type === "tool_search_tool_search_result") refs(c.tool_references);
      } else if (m.role === "user" && b.type === "tool_result") refs(b.content);
    }
  }
  return [...out];
}

/** Names a caller's own search tool loaded in this conversation: `tool_reference` blocks inside the caller's
 *  `tool_result`s (the way Claude Code's search loads a deferred tool). */
export function referencedInConversation(messages: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(messages)) return out;
  for (const m of messages as Json[]) {
    if (!m || m.role !== "user" || !Array.isArray(m.content)) continue;
    for (const b of m.content as Json[]) {
      if (!b || b.type !== "tool_result" || !Array.isArray(b.content)) continue;
      for (const r of b.content as Json[]) if (r && r.type === "tool_reference" && typeof r.tool_name === "string") out.add(r.tool_name);
    }
  }
  return out;
}

/** Names an earlier search in this conversation loaded (its `tool_search_tool_result` blocks), in order. */
export function foundInConversation(messages: unknown): string[] {
  const out = new Set<string>();
  if (!Array.isArray(messages)) return [];
  for (const m of messages as Json[]) {
    if (!m || m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content as Json[]) {
      if (!b || b.type !== "tool_search_tool_result") continue;
      const c = b.content as Json | undefined;
      if (!c || c.type !== "tool_search_tool_search_result" || !Array.isArray(c.tool_references)) continue;
      for (const r of c.tool_references as Json[]) if (r && r.type === "tool_reference" && typeof r.tool_name === "string") out.add(r.tool_name);
    }
  }
  return [...out];
}
