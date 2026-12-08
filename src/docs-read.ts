// docs_read (FOL-303, owner 30 Nov 2026): a library's current documentation,
// from Context7's index, run by foldrun — the `docs` gallery tool's call
// (gallery/tools/docs/run.mjs) as a platform tool behind every door: the
// docs_read server tool on /v1/messages and POST /v1/docs.
//
//   a name (next.js):        GET https://context7.com/api/v2/libs/search?libraryName=&query=
//                             → the best match's id
//   an id (/vercel/next.js,   GET https://context7.com/api/v2/context?libraryId=&query=&type=json
//   /vercel/next.js/v16.2.9)  → snippets, ranked, written out as Context7's own txt form
//                                (### title, Source: page, text, code) — and the library served
//
// Checked against the live API on 30 Nov 2026: `query` is required (400
// without it), `tokens` is not read (the same answer with and without), an
// unknown id is 404 `library_not_found`, a search that finds nothing is
// `no_libraries_found`. So `topic` becomes the query (the library's name when
// none is given), and `tokens` is foldrun's own cap on the text handed back.
// JSON, not txt (Codex review): a version that is not indexed is answered
// from the closest one (asked v14.0.0, served v14.2.35, `version.libraryId`),
// and txt says so only in a first line a cap may cut; the result names the
// library actually served.
//
// foldrun's own vendor account: the platform's CONTEXT7_API_KEY when the
// operator set one, else Context7's keyless rate. A caller's key is never
// taken (owner, 25 Nov 2026). That key must be one that reads public
// libraries only (no Context7 teamspace with private sources, Codex review):
// every account reads through it. Charged per look-up that answered, at the
// console's pricing.tool_docs, by the gateway (pricedRunners, POST /v1/docs),
// never here.
//
// foldrun's own docs (FOL-628, owner 1 Dec 2026: "docs_read covers both"):
// `library: "foldrun"` is answered here from the customer docs this build
// carries (assistant/docs.ts: the same set the CLI ships, no design records
// or operator routes), never from Context7, and it is free — no hold, no
// ledger row, at both doors. Its own rate bucket per credential, so free
// reads never use up the paid ones. The one implementation behind every door:
// koder's old local `foldrun_docs` tool is gone with no alias.

import { rateLimit } from "./cache.ts";
import { assistantDocs, docSections, searchDocs, anchorOf, focusedText } from "./assistant/docs.ts";

type Json = Record<string, unknown>;

export const CONTEXT7_API = "https://context7.com/api";
/** One docs read: both calls (a search, then the docs) together. */
export const DOCS_TIMEOUT_MS = 30_000;
/** Reads one key may make a minute, as the server tool and POST /v1/docs together (one bucket). */
export const DOCS_RATE_PER_MINUTE = 30;
/** What one answer from Context7 may weigh before it is cut off (its answers are a few KB). */
export const DOCS_BODY_MAX_BYTES = 2 * 1024 * 1024;
/** `tokens`: the text handed back, at about four characters a token. */
export const DOCS_TOKENS = { min: 500, default: 5000, max: 25_000 } as const;

/** The library name that means foldrun's own docs (FOL-628), any case; a Context7 id never looks like it. */
export const FOLDRUN_LIBRARY = "foldrun";
/** True when a checked input's library is foldrun's own docs: free, answered by foldrun, never sent to Context7. */
export const isFoldrunLibrary = (library: string): boolean => library === FOLDRUN_LIBRARY;
/** Reads of foldrun's own docs one key may make a minute (no vendor behind them; a bucket of their own). */
export const FOLDRUN_DOCS_RATE_PER_MINUTE = 120;
/** Where a page of foldrun's docs is read by a person: docs.foldrun.io/<slug>/ (the form the site serves, no redirect). */
export const FOLDRUN_DOCS_SITE = "https://docs.foldrun.io";

/** A library: a Context7 id (/owner/repo, or /owner/repo/version), or a name to look up. */
const LIBRARY_ID = /^\/[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}(?:\/[A-Za-z0-9._-]{1,60})?$/;

export interface DocsToolInput { library: string; topic?: string; tokens: number }
export type DocsToolError = "invalid_tool_input" | "library_not_found" | "no_results" | "too_many_requests" | "max_uses_exceeded" | "unavailable";
/** A refusal: `vendor` when Context7 itself said too many (the read was admitted and ran), else foldrun's own
 *  limits refused it before anything was asked, `retryAfter` seconds from the key's bucket when it knows. */
export type DocsRefusal = { error: DocsToolError; vendor?: true; retryAfter?: number };
/** What one read gave: the library it came from (always an id), its title when it was looked up by name. */
export interface DocsToolResult { library: string; title?: string; asked?: string; text: string; truncated: boolean }

/** The input a model or a caller gives, checked: `{library, topic?, tokens?}`. */
export function checkDocsInput(input: unknown): { input: DocsToolInput } | { error: "invalid_tool_input"; message: string } {
  const no = (message: string) => ({ error: "invalid_tool_input" as const, message });
  if (!input || typeof input !== "object" || Array.isArray(input)) return no("the input is an object: {library, topic?, tokens?}");
  const i = input as Json;
  const raw = typeof i.library === "string" ? i.library.trim() : "";
  // foldrun's own docs in one spelling, whatever the case it was asked in (FOL-628).
  const library = raw.toLowerCase() === FOLDRUN_LIBRARY ? FOLDRUN_LIBRARY : raw;
  if (!library) return no("library is a name (next.js) or a Context7 id (/vercel/next.js, /vercel/next.js/v16.2.9)");
  if (library.startsWith("/") ? !LIBRARY_ID.test(library) : library.length > 100 || /[\u0000-\u001f]/.test(library)) {
    return no("library is a name of at most 100 characters, or an id written /owner/repo or /owner/repo/version");
  }
  if (i.topic !== undefined && typeof i.topic !== "string") return no("topic is text: what you need to know about the library");
  // Well-formed text only (Codex review): half a surrogate pair is refused here, before it is hashed, sent or echoed.
  if (safeText(raw) !== raw || (typeof i.topic === "string" && safeText(i.topic) !== i.topic)) return no("library and topic are text with no NUL and no half of a surrogate pair");
  const topic = typeof i.topic === "string" ? i.topic.trim() : "";
  if (topic.length > 500) return no("topic is at most 500 characters");
  const tokens = i.tokens === undefined ? DOCS_TOKENS.default : i.tokens;
  if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < DOCS_TOKENS.min || tokens > DOCS_TOKENS.max) {
    return no(`tokens is a whole number from ${DOCS_TOKENS.min} to ${DOCS_TOKENS.max}`);
  }
  return { input: { library, ...(topic ? { topic } : {}), tokens } };
}

export interface DocsDeps {
  fetch?: typeof fetch;
  key?: string;
  rate?: (bucket: string, perMinute: number, windowSecs: number) => Promise<{ allowed: boolean; retryAfter?: number }>;
  timeoutMs?: number;
}

/** An answer's body, read up to DOCS_BODY_MAX_BYTES; null past it. */
async function bodyText(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > DOCS_BODY_MAX_BYTES) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > DOCS_BODY_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** A Context7 answer that is not the docs, as the tool's error. */
function refusalOf(status: number): DocsRefusal {
  if (status === 404 || (status >= 300 && status < 400)) return { error: "library_not_found" };
  if (status === 429) return { error: "too_many_requests", vendor: true };
  // 202: still being indexed; 401/402/403: the platform's key; 5xx: Context7's own trouble.
  return { error: "unavailable" };
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? safeText(v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim().slice(0, max)) : "");
const SEPARATOR = "\n\n--------------------------------\n\n";
/** Text Postgres's jsonb and every JSON reader take (Codex review): no NUL, no half of a surrogate pair. */
export function safeText(s: string): string {
  // A lone surrogate (half of a pair, as JSON.parse keeps from "\ud800") becomes U+FFFD, as String#toWellFormed does.
  return s.replace(/\u0000/g, "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}
/** At most `max` characters, never ending inside a surrogate pair. */
function cutAt(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = /[\ud800-\udbff]/.test(s[max - 1] ?? "") ? max - 1 : max;
  return s.slice(0, end);
}
/** A heading: whole, or cut at a space so a link in it is never cut short; nothing when it has no space to cut at. */
function heading(v: unknown, max = 300): string {
  const s = str(v, Number.MAX_SAFE_INTEGER);
  if (s.length <= max) return s;
  const at = s.lastIndexOf(" ", max);
  return at > 0 ? `${s.slice(0, at)} …` : "";
}
/** A source page: an http(s) link of at most 500 characters, whole, or none (never a shortened one). */
function sourceOf(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return s.length <= 500 && /^https?:\/\/\S+$/.test(s) ? `\n\nSource: ${s}` : "";
}
/** Without the line feeds at its end: one backward scan (a regex on `\n+$` is quadratic on long blank runs). */
function trimEndLines(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 10) end--;
  return s.slice(0, end);
}

/** Context7's JSON answer as its own txt form: each snippet `### title`, `Source: page`, its text and code, best
 *  ranked first. Only strings are read; anything else in the answer is left out. */
export function docsText(answer: Json): string {
  const parts: { rank: number; text: string }[] = [];
  const rankOf = (r: Json, i: number) => (typeof r.rank === "number" && Number.isFinite(r.rank) ? r.rank : 1000 + i);
  const info = Array.isArray(answer.infoSnippets) ? (answer.infoSnippets as unknown[]) : [];
  info.forEach((r, i) => {
    if (!r || typeof r !== "object") return;
    const x = r as Json;
    const content = typeof x.content === "string" ? x.content.trim() : "";
    if (!content) return;
    parts.push({ rank: rankOf(x, i), text: `### ${heading(x.breadcrumb) || "Docs"}${sourceOf(x.pageId)}\n\n${content}` });
  });
  const code = Array.isArray(answer.codeSnippets) ? (answer.codeSnippets as unknown[]) : [];
  code.forEach((r, i) => {
    if (!r || typeof r !== "object") return;
    const x = r as Json;
    const blocks = (Array.isArray(x.codeList) ? (x.codeList as unknown[]) : [])
      .filter((c): c is Json => !!c && typeof c === "object" && typeof (c as Json).code === "string")
      .map((c) => "```" + str(c.language, 30).replace(/[^A-Za-z0-9_+#.-]/g, "") + "\n" + trimEndLines(String(c.code)) + "\n```");
    const description = typeof x.codeDescription === "string" ? x.codeDescription.trim() : "";
    if (!blocks.length && !description) return;
    parts.push({ rank: rankOf(x, info.length + i), text: [`### ${heading(x.codeTitle) || "Example"}${sourceOf(x.codeId)}`, description, ...blocks].filter(Boolean).join("\n\n") });
  });
  return safeText(parts.sort((a, b) => a.rank - b.rank).map((p) => p.text).join(SEPARATOR));
}

/** A page's public address. */
const pageUrl = (slug: string) => `${FOLDRUN_DOCS_SITE}/${slug}/`;
/** A heading's id on docs.foldrun.io (foldrun-docs src/lib/heading-ids.ts, the dashboard's components/heading-slug.ts):
 *  GitHub's slug of its visible text with a "/" read as "-" — lower case, punctuation dropped, spaces as hyphens, so
 *  "a library's docs" is a-librarys-docs and secret/hardcoded is secret-hardcoded. Without the repeat suffix; see siteIds. */
export function siteAnchor(heading: string): string {
  const visible = heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|\W)[*_](.+?)[*_](?=\W|$)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .trim()
    .replace(/\//g, "-");
  return visible.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
}
/** Every heading's id on one page, in order, as the site's slugger gives them: the page's own title first, and a
 *  repeated id -1, -2 (github-slugger's rule). */
function siteIds(title: string, headings: string[]): string[] {
  const seen = new Map<string, number>();
  const slug = (h: string) => {
    const base = siteAnchor(h);
    let id = base;
    while (seen.has(id)) {
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      id = `${base}-${n}`;
    }
    seen.set(id, 0);
    return id;
  };
  slug(title);
  return headings.map(slug);
}
/** At most `max` characters of `text`, never inside a word — so never inside a link, whose shortened address would read
 *  as a whole one and become followable (Codex) — nor inside a surrogate pair. */
function cutClean(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let end = cutAt(text, max).length;
  if (/\S/.test(text[end] ?? "")) {
    while (end > 0 && /\S/.test(text[end - 1]!)) end--;
  }
  return { text: text.slice(0, end), cut: true };
}
/** `<page>` or `<page>#<heading or anchor>` (`.md` allowed), nothing else: a page read rather than a search. */
const PAGE_TOPIC = /^([a-z0-9][a-z0-9-]{0,60})(?:\.md)?(?:#(.{1,200}))?$/i;

/**
 * foldrun's own docs (FOL-628), from the customer docs this build carries.
 * The topic picks what comes back:
 *   none               the list of pages
 *   `<page>`           that page (a long one: its headings and its opening)
 *   `<page>#<heading>` that section and everything under it
 *   anything else      the sections that answer it best, across every page
 * Capped at `maxChars` and `tokens` after it is written out; `truncated` when
 * anything was left out. No outside call: never Context7.
 */
export function readFoldrunDocs(input: DocsToolInput, maxChars: number): { result: DocsToolResult; via: string } | DocsRefusal {
  const docs = assistantDocs();
  if (!docs) return { error: "unavailable" };
  const cap = Math.max(0, Math.min(maxChars, input.tokens * 4));
  const pages = Object.keys(docs).map((f) => f.replace(/\.md$/, "")).sort();
  const titleOf = (slug: string) => /^# (.+)$/m.exec(docs[`${slug}.md`] ?? "")?.[1]?.trim() ?? slug;
  // A page's link to another page (`[x](runs#test-runs)`) made whole, as docs.foldrun.io makes it: read against the
  // source address it would land on a page that is not there (Codex). Every page of the site, not only those bundled
  // here (environment is on the site, not in this set).
  // A link within the page (`[x](#beta)`) gets its own page's address, since a search answer mixes pages (Codex).
  const linked = (text: string, from: string) =>
    text
      .replace(/\]\(\/?([a-z0-9][a-z0-9-]*)(?:\.md|\/)?(#[^)\s]*)?\)/gi, (_all, page: string, hash?: string) => `](${pageUrl(page.toLowerCase())}${hash ?? ""})`)
      .replace(/\]\((#[^)\s]+)\)/g, (_all, hash: string) => `](${pageUrl(from)}${hash})`);
  // The cap at a word, so a link is never shortened into another followable one (Codex), and never in a surrogate pair.
  const done = (text: string, cut = false) => {
    const c = cutClean(text, cap);
    return { result: { library: FOLDRUN_LIBRARY, title: "foldrun docs", text: c.text, truncated: cut || c.cut }, via: "foldrun" };
  };
  const topic = input.topic?.trim() ?? "";
  if (!topic) {
    return done(
      `foldrun's docs: ${pages.length} pages. Read one with topic "<page>", one part of it with topic "<page>#<heading>", or ask a question in words to search them all.\n\n${pages.map((p) => `- ${p} — ${titleOf(p)}`).join("\n")}`,
    );
  }
  const asPage = PAGE_TOPIC.exec(topic);
  if (asPage && (pages.includes(asPage[1]!.toLowerCase()) || asPage[2] !== undefined)) {
    const slug = asPage[1]!.toLowerCase();
    if (!pages.includes(slug)) return { error: "no_results" };
    const text = linked(docs[`${slug}.md`]!, slug); // links whole before it is measured against the cap (Codex)
    const sections = docSections().filter((x) => x.doc === slug);
    const source = `Source: ${pageUrl(slug)}`;
    const wantOf = (raw: string) => raw.trim().toLowerCase().replace(/^#+\s*/, "");
    // The page's own title's id (the H1 on docs.foldrun.io) is the page itself (Codex).
    const part = asPage[2] !== undefined && wantOf(asPage[2]) && wantOf(asPage[2]) === siteAnchor(titleOf(slug)) ? undefined : asPage[2];
    if (part !== undefined) {
      const want = wantOf(part);
      const ids = siteIds(titleOf(slug), sections.map((x) => x.heading));
      // The site's own id first, across the whole page, so an earlier heading's looser match never shadows it (Codex);
      // then the heading's words, the dashboard's anchor, and last a part of a heading.
      const first = (hit: (x: (typeof sections)[number], k: number) => boolean) => sections.findIndex((x, k) => !!x.heading && hit(x, k));
      const tries = [first((_x, k) => ids[k] === want), first((x) => x.heading.toLowerCase() === want), first((x) => x.anchor === anchorOf(want)), first((x) => x.heading.toLowerCase().includes(want))];
      const i = tries.find((k) => k >= 0) ?? -1;
      if (!want || i < 0) return { error: "no_results" };
      const head = sections[i]!;
      let body = head.text;
      for (let j = i + 1; j < sections.length && sections[j]!.level > head.level; j++) body += `\n\n${sections[j]!.text}`;
      return done(`${source}\n\n${linked(body, slug)}`);
    }
    if (source.length + 2 + text.length <= cap) return done(`${source}\n\n${text}`);
    // Too long for what may come back: its headings first, then as much of its opening as fits, so the next read asks
    // for the part it needs.
    const outline = sections.filter((x) => x.heading && x.level <= 3).map((x) => `${"  ".repeat(x.level - 2)}- ${linked(x.heading, slug)}`).join("\n");
    const lead = `${source}\n\n${slug} is longer than this read allows — ask for one part with topic "${slug}#<heading>".\n\nIts headings:\n${outline}\n\nIt opens:\n`;
    // The cut is done()'s (cutAt: never half a surrogate pair), on the whole text (Codex).
    return done(`${lead}${text}`, true);
  }
  // Whole sections from the search, each cut here: clean of links and surrogate pairs, and counted as cut (Codex).
  const hits = searchDocs(topic, 6, Number.MAX_SAFE_INTEGER);
  if (!hits.length) return { error: "no_results" };
  let clipped = false;
  // Each hit's id by its place in docSections(), so of two same-named headings each names its own (Codex).
  const all = docSections();
  const idOf = new Map<number, string>();
  for (const slug of new Set(hits.map((h) => h.doc))) {
    const own = all.map((x, k) => ({ x, k })).filter(({ x }) => x.doc === slug);
    const ids = siteIds(titleOf(slug), own.map(({ x }) => x.heading));
    own.forEach(({ x, k }, j) => x.heading && idOf.set(k, ids[j]!));
  }
  const parts = hits.map((h) => {
    const id = idOf.get(h.index) ?? "";
    // A long section answers with the lines that matched (its heading and a table's header first), not its opening.
    const focused = focusedText(h, 2_000, topic);
    const body = focused ? { text: cutClean(linked(focused, h.doc), 2_000).text, cut: true } : cutClean(linked(h.text, h.doc), 2_000);
    if (body.cut) clipped = true;
    const more = body.cut ? `\n… (the rest: topic "${h.doc}${id ? `#${id}` : ""}")` : "";
    return `### ${h.docTitle} › ${linked(h.section, h.doc)}\n\nSource: ${pageUrl(h.doc)} · topic "${h.doc}${id ? `#${id}` : ""}"\n\n${body.text}${more}`;
  });
  return done(parts.join(SEPARATOR), clipped);
}

/**
 * One docs read for `actor` of `tenant` (`key:<id>`, or `gateway`): the rate
 * per credential (`docs:<tenant>:<actor>`, DOCS_RATE_PER_MINUTE, the same
 * bucket for the server tool and POST /v1/docs), then Context7 — a lookup
 * first when `library` is a name — and the text capped at `maxChars` (and at
 * `tokens`). Redirects are refused (a moved library is library_not_found).
 */
export async function readDocs(
  tenant: string,
  actor: string,
  input: DocsToolInput,
  opts: { maxChars: number; signal?: AbortSignal },
  deps: DocsDeps = {},
): Promise<{ result: DocsToolResult; via: string } | DocsRefusal> {
  // foldrun's own docs: read here, in a bucket of their own, never sent anywhere (FOL-628).
  if (isFoldrunLibrary(input.library)) {
    const own: { allowed: boolean; retryAfter?: number } = await (deps.rate ?? rateLimit)(`docsf:${tenant}:${actor}`, FOLDRUN_DOCS_RATE_PER_MINUTE, 60).catch(() => ({ allowed: true }));
    if (!own.allowed) return { error: "too_many_requests", ...(typeof own.retryAfter === "number" ? { retryAfter: own.retryAfter } : {}) };
    try {
      return readFoldrunDocs(input, opts.maxChars);
    } catch {
      return { error: "unavailable" };
    }
  }
  // Counted before anything is asked, so a refused call costs Context7 nothing.
  const rate: { allowed: boolean; retryAfter?: number } = await (deps.rate ?? rateLimit)(`docs:${tenant}:${actor}`, DOCS_RATE_PER_MINUTE, 60).catch(() => ({ allowed: true }));
  if (!rate.allowed) return { error: "too_many_requests", ...(typeof rate.retryAfter === "number" ? { retryAfter: rate.retryAfter } : {}) };
  const timeout = AbortSignal.timeout(deps.timeoutMs ?? DOCS_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const key = deps.key ?? process.env.CONTEXT7_API_KEY ?? "";
  const get = deps.fetch ?? fetch;
  const ask = async (pathAndQuery: string, accept: string) => {
    const headers: Record<string, string> = { accept, "user-agent": "foldrun-docs-read/1" };
    if (key) headers.authorization = `Bearer ${key}`;
    return get(`${CONTEXT7_API}${pathAndQuery}`, { headers, redirect: "manual", signal });
  };
  // The question Context7 ranks passages by: the topic, or the library's own name when none was given.
  const query = input.topic ?? input.library.replace(/^\//, "").replace(/\//g, " ");
  try {
    let id = input.library;
    let title: string | undefined;
    if (!id.startsWith("/")) {
      const res = await ask(`/v2/libs/search?${new URLSearchParams({ libraryName: input.library, query })}`, "application/json");
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return refusalOf(res.status);
      }
      const raw = await bodyText(res);
      if (raw === null) return { error: "unavailable" };
      let found: Json | undefined;
      try {
        const results = (JSON.parse(raw) as { results?: unknown }).results;
        found = Array.isArray(results) ? (results.find((r) => r && typeof r === "object" && typeof (r as Json).id === "string" && LIBRARY_ID.test((r as Json).id as string)) as Json | undefined) : undefined;
      } catch {
        return { error: "unavailable" };
      }
      if (!found) return { error: "library_not_found" };
      id = found.id as string;
      title = str(found.title, 200) || undefined;
    }
    const res = await ask(`/v2/context?${new URLSearchParams({ libraryId: id, query, type: "json" })}`, "application/json");
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return refusalOf(res.status);
    }
    const raw = await bodyText(res);
    if (raw === null) return { error: "unavailable" };
    let answer: Json;
    try {
      const v = JSON.parse(raw) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "unavailable" };
      answer = v as Json;
    } catch {
      return { error: "unavailable" };
    }
    // The library actually served: another version when the one asked is not indexed (version.libraryId), or the
    // library's new id after a move (the answer's own libraryId, written /owner/repo@version for a version).
    const servedId = (answer.version as Json | undefined)?.libraryId;
    const topId = typeof answer.libraryId === "string" ? answer.libraryId.replace("@", "/") : "";
    const served = typeof servedId === "string" && LIBRARY_ID.test(servedId) ? servedId : LIBRARY_ID.test(topId) ? topId : id;
    const text = docsText(answer);
    if (!text) return { error: "no_results" };
    const cap = Math.min(opts.maxChars, input.tokens * 4);
    return {
      result: { library: served, ...(title ? { title } : {}), ...(served !== input.library ? { asked: input.library } : {}), text: cutAt(text, cap), truncated: text.length > cap },
      via: "context7",
    };
  } catch {
    // No answer in time, the caller gone, or no connection: nothing came back.
    return { error: "unavailable" };
  }
}
