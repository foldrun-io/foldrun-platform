// The rungs behind /v1/messages' server tools (FOL-313): who answers a
// search or a fetch, tried in order, our own first (owner, 25 Nov 2026;
// foldrun-infra docs/web-tool-consistency-plan.md, "Routes per tool").
//
//   search: the account's own SearXNG when its search pod is already up
//           (never started from here: searxngSearch says why; the search
//           door's engines and query rules) → SerpApi (Google), the
//           platform's key (SERPAPI_API_KEY), when there is no pod, the
//           query is one the door refuses, a domain list or a city/region is
//           set, or the engines found nothing → the platform's own SearXNG
//           (FOLDRUN_SEARCH_BACKUP_URL), only when SerpApi has no answer: its
//           month of searches used up stopped every search for two days
//           (30 Dec 2026). None of them: `unavailable`.
//   fetch:  plain HTTP from our own address, through fetchPublic (internal
//           names and addresses refused, every redirect hop checked, the
//           body capped) → the residential proxy rung (next slice).
//   extract: the file downloaded the same way (followHops), then read by
//           foldrun's extraction (extract.ts) here when this process may
//           reach the parser, else by the worker (media-reads.ts), as a
//           gateway call's attached images and PDFs are.
//   docs:   Context7 (docs-read.ts), on the platform's key when one is set,
//           else its keyless rate; one fixed host, no redirect followed.
//
// foldrun's own vendor accounts: the built-in tools never take a caller's
// vendor key (owner, 25 Nov 2026; a customer wires their own vendor through
// apis:, mcpServers:, scripts: or tools/). A key never leaves this process.

import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { ResponseTooLarge } from "../../foldrun-core/src/untrusted-fetch.ts";
import { runBrowse } from "./browse-jobs.ts";
import { rateLimit } from "./cache.ts";
import { readDocs, safeText } from "./docs-read.ts";
import { BillingRefusal, needsCredits } from "./entitlement.ts";
import { ExtractError, extractConfiguredFor, extractFile, extractMaxBytes, extractPriced, ratePerMinute, withExtractSlot, type ExtractCharge, type ExtractResult } from "./extract.ts";
import type { CallWho } from "./model-gateway.ts";
import type { SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { MediaReadFailed, MediaReadRefused, MediaReadTooLarge, MEDIA_READ_RAW_MAX, MEDIA_READ_TEXT_MAX, readsViaWorker, readViaWorker, type ReadOutcome } from "./media-reads.ts";
import { fetchPublic, PrivateAddressError } from "./ssrf.ts";
import { accountSegment } from "./account-pod.ts";
import { DEFAULT_SEARCH_IMAGE, searchUrl } from "./search-k8s.ts";
import { answerEngines, DOOR_AUDITED_IMAGE, DOOR_ENGINES, doorSearchParams, QUERY_MAX, upstreamGet } from "./search-door.ts";
import { domainAllowed } from "./server-tools.ts";
import type { ExtractToolError, ExtractToolInput, ExtractToolResult, FetchError, FetchResult, SearchError, SearchResult, ToolRunners, WalletRefusal } from "./server-tools.ts";
import { createCodeContainer, getCodeContainer } from "./code-containers.ts";
import { codeSize } from "./code-jobs.ts";
import { runExecTool } from "./code-run.ts";
import { flagOn } from "./flags.ts";
import { withToolCache } from "./tool-cache.ts";
import { refusalOf, statusRefusal, thrownRefusal, type Refusal } from "./web-refusal.mjs";
import { withToolLimits } from "./tool-limits.ts";

type Json = Record<string, unknown>;

const SEARCH_TIMEOUT_MS = 8_000;
const FETCH_TIMEOUT_MS = 15_000;
const FETCH_MAX_BYTES = 5 * 1024 * 1024;
const UA = "Mozilla/5.0 (compatible; foldrun-fetch/1.0; +https://foldrun.io/bot)";

/** `site:` terms for allowed domains, so Google is asked for them alone
 *  (the loop filters the answer again either way). */
function siteTerms(allowed?: string[], blocked?: string[]): string {
  const clean = (d: string) => d.toLowerCase().replace(/^https?:\/\//, "").replace(/^\*\./, "").split("/")[0]!;
  if (allowed?.length) return ` (${allowed.slice(0, 8).map((d) => `site:${clean(d)}`).join(" OR ")})`;
  if (blocked?.length) return blocked.slice(0, 8).map((d) => ` -site:${clean(d)}`).join("");
  return "";
}

/** The start of a refusal's body: 2,000 bytes and a second at most, then the body closed. Never read to an end that may
 *  not come. */
async function startOf(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 1000)));
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < 2000) {
      const piece = await Promise.race([reader.read(), late]);
      if (!piece?.value) break;
      text += decoder.decode(piece.value.subarray(0, 2000), { stream: true });
    }
  } catch {
    // what arrived is what there is
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return text;
}

let quotaSaidAt = 0;
/** Once an hour from each process, not once a search. */
function sayQuotaUsedUp(now = Date.now()): void {
  if (now - quotaSaidAt < 3_600_000) return;
  quotaSaidAt = now;
  opsError("search.quota_used_up", new Error("SerpApi: this account has run out of searches until the plan renews or is raised; web search runs on the platform's own engine where one is set, else it fails"));
}

export async function serpApiSearch(
  q: { query: string; allowed_domains?: string[]; blocked_domains?: string[]; user_location?: Json },
  deps: { key?: string; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ results: SearchResult[]; via: string } | { error: SearchError }> {
  const key = deps.key ?? process.env.SERPAPI_API_KEY;
  if (!key) return { error: "unavailable" };
  const params = new URLSearchParams({ engine: "google", q: `${q.query}${siteTerms(q.allowed_domains, q.blocked_domains)}`, api_key: key });
  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool#localization
  // SerpApi accepts a Google location and gl. There is no timezone parameter
  // and a user's language cannot be inferred from their location.
  const country = typeof q.user_location?.country === "string" ? q.user_location.country.toLowerCase() : "";
  if (/^[a-z]{2}$/.test(country)) params.set("gl", country);
  const place = [q.user_location?.city, q.user_location?.region].filter(Boolean);
  if (place.length) {
    if (/^[a-z]{2}$/.test(country)) place.push(new Intl.DisplayNames(["en"], { type: "region" }).of(country.toUpperCase()));
    params.set("location", place.join(", "));
  }
  const doFetch = deps.fetch ?? fetch;
  let res: Response;
  try {
    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    res = await doFetch(`https://serpapi.com/search.json?${params}`, { signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout });
  } catch {
    return { error: "unavailable" };
  }
  if (!res.ok) {
    // Closed, not left to stream: the slot (tool-limits.ts) is given back
    // when this returns, and an open body would still be a connection.
    if (res.status !== 429) {
      await res.body?.cancel().catch(() => {});
      return { error: "unavailable" };
    }
    // SerpApi's 429 is two things: too fast (wait), or the month's searches used up (nobody's wait helps). The second
    // stopped every search for two days unseen (30 Dec 2026): it is an error line, which raises the alarm.
    if (!/run out of searches/i.test(await startOf(res))) return { error: "too_many_requests" };
    sayQuotaUsedUp();
    return { error: "unavailable" };
  }
  let data: Json | null;
  try {
    data = objectOr(await res.json());
  } catch {
    return { error: "unavailable" };
  }
  if (!data) return { error: "unavailable" };
  // "Google hasn't returned any results for this query." is an answer, not a failure.
  if (typeof data.error === "string" && !/hasn't returned any results/i.test(data.error)) return { error: "unavailable" };
  const pages = entries(data.organic_results)
    .filter((r) => isSource(r.link))
    .map((r) => ({ url: r.link as string, title: String(r.title ?? ""), snippet: String(r.snippet ?? ""), page_age: typeof r.date === "string" ? r.date : null }));
  // The caller's domain lists are applied before two spellings of one page are
  // merged, so a merge never swaps an allowed spelling for a refused one
  // (server-tools.ts filters again afterwards, as for every rung).
  const keep = (url: string) => domainAllowed(url, { ...(q.allowed_domains ? { allowed_domains: q.allowed_domains } : {}), ...(q.blocked_domains ? { blocked_domains: q.blocked_domains } : {}) });
  return { results: withGoogleExtras(data, pages, keep), via: "serpapi" };
}

const isWebUrl = (u: unknown): u is string => typeof u === "string" && /^https?:\/\//.test(u);
/** A page to read, not Google's own list of results: a direct answer
 *  ("Australia › Capital: Canberra") links back to its search, which names no
 *  source and cannot be fetched (27 Dec 2026, dev). */
const isSource = (u: unknown): u is string => {
  if (!isWebUrl(u)) return false;
  try {
    const { hostname, pathname } = new URL(u);
    return !(/^(www\.)?google\.(com|[a-z]{2}|com?\.[a-z]{2})$/.test(hostname) && /^\/(search|url)\/?$/.test(pathname));
  } catch {
    return false;
  }
};
/** A list's objects only: a null or a string in an optional block must not
 *  throw and turn a search that found pages into a failure. */
const entries = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => typeof x === "object" && x !== null && !Array.isArray(x)) : []);
const objectOr = (v: unknown): Json | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null);
/** The longest snippet an extra carries. */
const LIMIT = 1000;
// safeText: a cut at the limit must not leave half of a surrogate pair.
// A cut is made at a word and marked "…", so "100" never reads as "1".
const text = (v: unknown, max = 1000): string => {
  if (typeof v !== "string") return "";
  const t = v.replace(/\s+/g, " ").trim();
  if (t.length <= max) return safeText(t);
  const head = t.slice(0, Math.max(0, max - 1));
  const at = head.lastIndexOf(" ");
  let cut = at > max / 2 ? head.slice(0, at) : head;
  // Never end inside a number: any script's digits (۱۰۰ too) and a number's
  // separators (1,000, 1.25, 1 000), at a word cut or a hard one.
  if (/\p{Nd}[.,٫٬ ]?$/u.test(cut) && /^[.,٫٬ ]?\p{Nd}/u.test(t.slice(cut.length))) cut = cut.replace(/\p{Nd}[\p{Nd}.,٫٬ ]*$/u, "");
  return safeText(`${cut.trimEnd()}…`);
};

/** A snippet and its list together ("The main steps are:" + the steps): the
 *  intro is cut first so the list always fits, and an intro whose list held
 *  nothing usable is no answer, so the page keeps its own snippet. */
function listAnswer(o: Json): string {
  const items = Array.isArray(o.list) ? (o.list as unknown[]).map((x) => text(x, Number.MAX_SAFE_INTEGER)).filter(Boolean) : [];
  if (!Array.isArray(o.list)) return text(o.snippet);
  // The intro is kept whole ("Do not:" must not be lost or cut), then whole
  // items in the room left, then "…" when some were left out. Nothing whole
  // fits: no answer, so the page keeps its own snippet.
  const intro = text(o.snippet, Number.MAX_SAFE_INTEGER);
  const room = LIMIT - (intro ? intro.length + 1 : 0);
  const kept: string[] = [];
  for (const item of items) {
    if ([...kept, item].join("; ").length > room) break;
    kept.push(item);
  }
  if (kept.length < items.length) while (kept.length && `${kept.join("; ")}; …`.length > room) kept.pop();
  if (!kept.length) return "";
  const list = kept.length < items.length ? `${kept.join("; ")}; …` : kept.join("; ");
  return intro ? `${intro} ${list}` : list;
}

/** The page without Google's highlight directive (`#:~:text=…`, or
 *  `#section:~:text=…`): a featured snippet links that way and the organic
 *  result does not, and the directive can push a url past the fetch limit.
 *  It only highlights text, so every extra is returned without it and
 *  matched on it. */
function pageId(u: string): string {
  const hash = u.indexOf("#");
  if (hash === -1) return u;
  const at = u.indexOf(":~:", hash);
  if (at === -1) return u;
  return at === hash + 1 ? u.slice(0, hash) : u.slice(0, at);
}
/** Matching key: the page without the directive, as the URL parser writes it
 *  (`https://a.com` and `https://a.com/` are one page). */
function pageKey(u: string): string {
  const clean = pageId(u);
  try {
    // The parser writes a literal letter as uppercase escapes; uppercasing the
    // escapes already there makes %d9%85, %D9%85 and the letter one page,
    // without decoding (%2520 and %20 stay two pages).
    return new URL(clean).href.replace(/%[0-9a-f]{2}/gi, (e) => e.toUpperCase());
  } catch {
    return clean;
  }
}
const samePage = (a: string, b: string): boolean => pageKey(a) === pageKey(b);

/** What Google already answered on the same SerpApi call, kept instead of
 *  thrown away (16 Dec 2026, docs/small-models-plan.md S1): the answer box
 *  and the knowledge panel first, then the pages, then "People also ask". Each is an ordinary result (a page's url, a title, a snippet),
 *  so `web_search` keeps Anthropic's shape; only ones that name the page
 *  they come from are kept, and the caller's domain lists filter them like
 *  any result. A page already listed is not listed twice: the answer box's
 *  text replaces its snippet, and it keeps that page's title and date when
 *  the box has none; of two spellings of one page the shorter url is kept. The knowledge panel is kept only when it names its
 *  source page (`source.link`), never the entity's own website, which is
 *  not where the description came from. Field names are read defensively,
 *  since SerpApi's blocks vary by query. */
export function withGoogleExtras(data: Json, pages: SearchResult[], keep: (url: string) => boolean = () => true): SearchResult[] {
  const first: SearchResult[] = [];
  const box = objectOr(data.answer_box);
  if (box && isSource(box.link)) {
    const answer = text(box.answer) || listAnswer(box);
    const page = pages.find((p) => samePage(p.url, box.link as string));
    // Same page as an organic one: the dedupe below keeps the shorter spelling.
    if (answer) first.push({ url: pageId(box.link), title: text(box.title, 300) || page?.title || "Google's answer", snippet: answer, page_age: text(box.date, 100) || (page?.page_age ?? null) });
  }
  const kg = objectOr(data.knowledge_graph);
  const kgLink = kg ? objectOr(kg.source)?.link : null;
  if (kg && isSource(kgLink) && text(kg.description)) {
    const name = text(kg.title, 300);
    const kind = text(kg.type, 100);
    const page = pages.find((p) => samePage(p.url, kgLink));
    first.push({ url: pageId(kgLink), title: name ? `${name}${kind ? ` (${kind})` : ""}` : (page?.title || "Knowledge panel"), snippet: text(kg.description), page_age: page?.page_age ?? null });
  }
  const asked = entries(data.related_questions)
    .map((q) => ({ q, answer: listAnswer(q) }))
    .filter(({ q, answer }) => isSource(q.link) && text(q.question) && answer)
    .map(({ q, answer }) => ({ url: pageId(q.link as string), title: text(q.question, 300), snippet: answer, page_age: typeof q.date === "string" ? q.date : null }));
  const organic = new Set<SearchResult>(pages);
  const seen = new Map<string, SearchResult>();
  const out: SearchResult[] = [];
  const add = (r: SearchResult): boolean => {
    if (!keep(pageId(r.url))) return false;
    const id = pageKey(r.url);
    // Every result without the highlight directive, organic ones too: it can
    // push a url past the fetch limit, and fetch needs the exact url listed.
    const url = pageId(r.url);
    const had = seen.get(id);
    if (had) {
      // The first one's content stays; the shortest spelling of the page wins
      // (a percent-encoded Persian path can be five times the literal one).
      // On a tie the organic page's spelling wins: it is the one the caller's
      // domain lists were most likely written against.
      if (url.length < had.url.length || (url.length === had.url.length && organic.has(r))) had.url = url;
      return false;
    }
    const kept = { ...r, url };
    seen.set(id, kept);
    out.push(kept);
    return true;
  };
  // No cap of our own on the questions (SerpApi sends a handful): a cap here
  // would count ones the caller's domain lists drop afterwards.
  for (const r of [...first, ...pages, ...asked]) add(r);
  return out;
}

/** How long a web_search gives the account's own engine, all of it (its
 *  /config and the search), before SerpApi answers instead. */
const SEARXNG_WAIT_MS = waitSetting(process.env.FOLDRUN_SERVER_SEARCH_WAIT_MS);
/** A whole number of milliseconds, 100 to 30 000; anything else is the
 *  default (AbortSignal.timeout throws on a negative or fractional value,
 *  and that would skip SerpApi too). */
export function waitSetting(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 100 && n <= 30_000 ? n : 4_000;
}
/** The last rung has nothing after it to hurry for. */
const BACKUP_WAIT_MS = 8_000;
/** How long an account's loaded engines are trusted before /config is read again. */
const CONFIG_TTL_MS = 10 * 60_000;
const loadedByBase = new Map<string, { at: number; engines: Set<string> }>();

/** The account's own engine may be asked here: per-account search, and the
 *  image the door's engines were checked in (search-door.ts). */
export function searxngEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FOLDRUN_SEARCH_PER_ACCOUNT === "1" && (env.FOLDRUN_SEARCH_IMAGE ?? DEFAULT_SEARCH_IMAGE) === DOOR_AUDITED_IMAGE;
}

/**
 * One search on the account's own SearXNG, ONLY when its search pod is
 * already up (its runs keep it): the gateway never starts one, holds no
 * lease and stamps nothing, so a search here adds nothing to the account's
 * bill and nothing to the pod's lifecycle (Codex review, 25 Nov 2026: a
 * pod the gateway woke would bill the account for its whole idle window,
 * and racing the workers' starts and the reaper is theirs to own). With no
 * pod up the attempt fails (refused, or at the deadline) and SerpApi answers.
 *
 * Like the run door, it trusts the image setting of its own pod and caches
 * the pod's /config per account for ten minutes; a pod replaced by one with
 * other engines inside that window is the door's known gap too (FOL-313
 * follow-up: bind the check to the backend that receives the query).
 *
 * The search door's rules (search-door.ts): the engines the instance has
 * loaded (its /config) within the door's fixed general list, the query
 * refused when it carries a directive, a URL or a placeholder, an answer
 * naming any other engine thrown away. Options SearXNG cannot honour as
 * Google does — a domain list, a city or region — go to SerpApi. Null when it
 * cannot answer now; one deadline over the whole attempt, the requests
 * aborted at it.
 */
export async function searxngSearch(
  tenant: string,
  q: { query: string; allowed_domains?: string[]; blocked_domains?: string[]; user_location?: Json },
  deps: { get?: typeof upstreamGet; url?: (seg: string) => string; waitMs?: number; signal?: AbortSignal; now?: () => number } = {},
): Promise<{ results: SearchResult[]; via: string } | null> {
  if (q.allowed_domains?.length || q.blocked_domains?.length) return null;
  const loc = q.user_location;
  if (loc && (loc.city || loc.region || loc.type !== "approximate")) return null;
  const seg = accountSegment(tenant);
  if (!seg) return null;
  return askSearxng((deps.url ?? searchUrl)(seg), q.query, loc, "searxng", deps);
}

/** The platform's own engine, for when SerpApi has no answer; null where the
 *  install runs none (foldrun-infra components/search-backup). */
export function backupSearchUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = (env.FOLDRUN_SEARCH_BACKUP_URL ?? "").trim().replace(/\/+$/, "");
  return /^http:\/\/[a-z0-9.-]+(:\d+)?$/.test(url) ? url : null;
}

/**
 * The last rung: one search on the platform's own SearXNG, on the search
 * door's engines and query rules. It answers what the account's pod leaves to
 * Google too, as near as those engines come: allowed domains as `site:` words
 * joined with `|` (they find nothing for Google's OR; measured 31 Dec 2026)
 * and every list held on the answer; without them, a city or region as words.
 */
export async function backupSearch(
  base: string,
  q: { query: string; allowed_domains?: string[]; blocked_domains?: string[]; user_location?: Json },
  deps: AskDeps = {},
): Promise<{ results: SearchResult[]; via: string } | null> {
  const host = (d: string) => d.toLowerCase().replace(/^https?:\/\//, "").replace(/^\*\./, "").split("/")[0]!;
  // The hints are added while the door's limit has room: a hint left out makes
  // the answer broader, a query over the limit gets none. The lists are held
  // on the answer below whatever was asked.
  let query = q.query;
  const add = (hint: string, by = " ") => query.length + by.length + hint.length <= QUERY_MAX && ((query += by + hint), true);
  let sites = 0;
  for (const d of (q.allowed_domains ?? []).slice(0, 8)) if (add(`site:${host(d)}`, sites ? " | " : " ")) sites++;
  for (const p of [q.user_location?.city, q.user_location?.region]) if (typeof p === "string" && p && !sites) add(p);
  const lists = { ...(q.allowed_domains ? { allowed_domains: q.allowed_domains } : {}), ...(q.blocked_domains ? { blocked_domains: q.blocked_domains } : {}) };
  return askSearxng(base, query, q.user_location, "searxng-backup", deps, (url) => domainAllowed(url, lists));
}

interface AskDeps { get?: typeof upstreamGet; waitMs?: number; signal?: AbortSignal; now?: () => number }

/** One search on one SearXNG, under the search door's rules. */
async function askSearxng(base: string, query: string, loc: Json | undefined, via: string, deps: AskDeps, keep: (url: string) => boolean = () => true): Promise<{ results: SearchResult[]; via: string } | null> {
  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool#localization
  // SearXNG has a language-region hint only. Use the region's default
  // language from CLDR. Leave finer-grained locations to Google's location.
  const params = new URLSearchParams({ q: query, categories: "general" });
  if (typeof loc?.country === "string" && /^[a-z]{2}$/i.test(loc.country)) {
    const country = loc.country.toUpperCase();
    const language = new Intl.Locale("und-" + country).maximize().language;
    if (language) params.set("language", language + "-" + country);
  }
  const get = deps.get ?? upstreamGet;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.waitMs ?? SEARXNG_WAIT_MS;
  // A plain timer, not AbortSignal.timeout: that one does not hold the
  // event loop, so a wait with nothing else pending ended the process early
  // (the dev pipeline's isolated test run, 25 Nov 2026).
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("timeout")), timeoutMs);
  try {
    const signal = deps.signal ? AbortSignal.any([deps.signal, deadline.signal]) : deadline.signal;
    let loaded = loadedByBase.get(base);
    if (!loaded || now() - loaded.at > CONFIG_TTL_MS) {
      const cfg = await get(`${base}/config`, { signal, timeoutMs });
      if (cfg.status !== 200) return null;
      const engines = new Set<string>();
      for (const e of ((JSON.parse(cfg.body) as Json).engines as Json[] | undefined) ?? []) {
        if (typeof e?.name === "string" && e.enabled !== false) engines.add(e.name.toLowerCase());
      }
      loaded = { at: now(), engines };
      loadedByBase.set(base, loaded);
    }
    // Naver answers in Korean whatever it is asked (weather in Sydney: Seoul's;
    // measured 1 Jan 2027), so other words go to it only when nobody else has
    // an answer.
    const others = new Set([...loaded.engines].filter((e) => e !== "naver"));
    const tries = /\p{Script=Hangul}/u.test(query) || others.size === loaded.engines.size ? [loaded.engines] : [others, new Set(["naver"])];
    for (const engines of tries) {
      const asked = doorSearchParams(params, engines);
      if ("refuse" in asked) continue;
      const res = await get(`${base}/search?${asked.params}`, { signal, timeoutMs });
      if (res.status !== 200) return null;
      const data = JSON.parse(res.body) as Json;
      // An engine outside the door's list answered: not used (search-door.ts).
      if (answerEngines(data).some((e) => !DOOR_ENGINES.has(e))) return null;
      const seen = new Set<string>();
      const results = (Array.isArray(data.results) ? (data.results as Json[]) : [])
        .filter((r) => typeof r.url === "string" && /^https?:\/\//i.test(r.url as string) && keep(r.url as string))
        .filter((r) => (seen.has(r.url as string) ? false : (seen.add(r.url as string), true)))
        .slice(0, 10)
        .map((r) => ({ url: r.url as string, title: String(r.title ?? "").slice(0, 500), snippet: String(r.content ?? "").slice(0, 2000), page_age: typeof r.publishedDate === "string" && r.publishedDate ? r.publishedDate.slice(0, 64) : null }));
      if (results.length) return { results, via };
    }
    return null;
  } catch {
    // Refused (no pod), timed out, aborted, not JSON: the next rung.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Test seam: forget the engines each account's pod said it has. */
export function resetSearxngForTests(): void {
  loadedByBase.clear();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** A page's readable text: scripts, styles and markup out, blocks kept as
 *  lines. Plain on purpose — the model reads it, nobody renders it. */
export function htmlToText(html: string): { title: string | null; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? null;
  const text = html
    .replace(/<(script|style|noscript|template|svg|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title: title ? htmlToText(title).text : null, text };
}

/** A block page served with a 200 (Cloudflare's challenge says so in a header). */
const blocked = (res: Response) => res.status === 403 || res.status === 429 || res.status === 503 || res.headers.get("cf-mitigated") === "challenge";

const MAX_HOPS = 5;

/** One GET through fetchPublic with redirects followed here, one hop at a
 *  time, so the tool's domain rule (`allow`) is checked on every hop, as
 *  fetchPublic checks internal addresses on every hop. The answer of the
 *  last hop, its body capped at `maxBytes` (read it to find out), and its URL. */
export async function followHops(
  url: string,
  opts: { allow?: (url: string) => boolean; signal: AbortSignal; accept: string; maxBytes: number; use_cache?: boolean },
  get: typeof fetchPublic = fetchPublic,
): Promise<{ res: Response; url: string } | { error: "url_not_allowed" | "url_not_accessible"; why?: Refusal }> {
  let current = url;
  for (let hop = 0; ; hop++) {
    if (opts.allow && !opts.allow(current)) return { error: "url_not_allowed" };
    let res: Response;
    try {
      res = await get(current, { headers: { "user-agent": UA, accept: opts.accept, ...(opts.use_cache === false ? { "cache-control": "no-cache, no-store" } : {}) }, redirect: "manual", signal: opts.signal }, { maxBytes: opts.maxBytes });
    } catch (err) {
      // An internal address, a refused connection, a timeout: not reachable.
      void (err instanceof PrivateAddressError);
      return { error: "url_not_accessible", why: thrownRefusal(err, opts.signal) };
    }
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!loc) return { res, url: current };
    await res.body?.cancel().catch(() => {});
    if (hop + 1 >= MAX_HOPS) return { error: "url_not_accessible", why: { reason: "unreachable" } };
    try {
      current = new URL(loc, current).toString();
    } catch {
      return { error: "url_not_accessible" };
    }
    if (!/^https?:/i.test(current)) return { error: "url_not_accessible" };
  }
}

/** Plain HTTP from our own address (followHops), a page read as text. */
export async function directFetch(
  url: string,
  opts: { maxChars: number; use_cache?: boolean; allow?: (url: string) => boolean; signal?: AbortSignal },
  deps: { fetchPublic?: typeof fetchPublic; now?: () => Date } = {},
): Promise<{ page: FetchResult; via: string } | { error: FetchError; why?: Refusal }> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool#cache-bypass
  // tool-cache.ts always passes fetchPage through. Also bypass HTTP caches on every hop.
  const got = await followHops(url, { ...(opts.use_cache === false ? { use_cache: false } : {}), ...(opts.allow ? { allow: opts.allow } : {}), signal, accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5", maxBytes: FETCH_MAX_BYTES }, deps.fetchPublic);
  if ("error" in got) return got;
  const { res, url: current } = got;
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const refusal = (title: string | null, text: string, html = "") => refusalOf({ status: res.status, header: (n) => res.headers.get(n), title, text, html });
  if (blocked(res) || !res.ok) {
    // The page beside the status says whether it is a bot check; one that cannot be read leaves the status.
    let said: Refusal | null = null;
    if (type === "text/html" || type === "application/xhtml+xml") {
      const html = await res.text().catch(() => "");
      const page = htmlToText(html);
      said = refusal(page.title, page.text, html);
    } else await res.body?.cancel().catch(() => {});
    said ??= refusal(null, "") ?? statusRefusal(res.status);
    return { error: res.status === 429 ? "too_many_requests" : "url_not_accessible", why: said };
  }
  let raw: string;
  try {
    raw = await res.text();
  } catch (err) {
    const why = thrownRefusal(err, signal);
    return { error: "url_not_accessible", ...(why.reason === "timeout" ? { why } : {}) };
  }
  let title: string | null = null;
  let text: string;
  if (type === "text/html" || type === "application/xhtml+xml" || (type === "" && /<html[\s>]/i.test(raw.slice(0, 2000)))) {
    ({ title, text } = htmlToText(raw));
    const why = refusal(title, text, raw);
    if (why) return { error: "url_not_accessible", why };
  } else if (type.startsWith("text/") || type === "application/json" || type.endsWith("+json") || type === "application/xml" || type.endsWith("+xml")) {
    text = raw;
  } else {
    // PDFs and office files go through extract (FOL-302) in a later slice.
    return { error: "unsupported_content_type" };
  }
  return { page: { url: current, title, text: text.slice(0, opts.maxChars), mediaType: type || "text/plain", retrievedAt: (deps.now ?? (() => new Date()))().toISOString() }, via: "direct" };
}

// ------------------------------------------------------------ file_extract (FOL-519)

/** How long one file_extract may take, download and reading together. */
export const EXTRACT_TOOL_MS = 180_000;
/** The most a file the worker reads may weigh: its bytes travel base64 in a
 *  media_reads row, held to MEDIA_READ_DATA_MAX encoded (32 MiB), so 24 MiB raw. */
export const EXTRACT_VIA_WORKER_MAX_BYTES = MEDIA_READ_RAW_MAX;

/** Bytes this process may hold for file_extract downloads at once
 *  (FOLDRUN_EXTRACT_TOOL_INFLIGHT_MB, default 96): each call reserves its
 *  most before it downloads, so the caps on calls at once (16 an account,
 *  128 a process) never add up past the gateway's memory. */
export const extractInflightMaxBytes = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(env.FOLDRUN_EXTRACT_TOOL_INFLIGHT_MB);
  return Math.floor((Number.isFinite(n) && n > 0 ? n : 96) * 1024 * 1024);
};
let inflightBytes = 0;
/** Bytes reserved right now (tests, the ops view). */
export const extractInflightNow = () => inflightBytes;

/** A file's type from its media type, for the parser's name hint and for
 *  the kind the worker's answer (text only) does not carry. */
const TYPES: [RegExp, string, string][] = [
  [/^application\/pdf$/, "pdf", "pdf"],
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml/, "office", "docx"],
  [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml/, "office", "xlsx"],
  [/^application\/vnd\.openxmlformats-officedocument\.presentationml/, "office", "pptx"],
  [/^application\/msword$/, "office", "doc"],
  [/^application\/vnd\.ms-excel$/, "office", "xls"],
  [/^application\/vnd\.ms-powerpoint$/, "office", "ppt"],
  [/^application\/vnd\.oasis\.opendocument\.text$/, "office", "odt"],
  [/^application\/vnd\.oasis\.opendocument\.spreadsheet$/, "office", "ods"],
  [/^application\/vnd\.oasis\.opendocument\.presentation$/, "office", "odp"],
  [/^text\/html$|^application\/xhtml\+xml$/, "html", "html"],
  [/^text\/csv$/, "text", "csv"],
  [/^text\//, "text", "txt"],
  [/^image\/(png|jpeg|gif|webp|tiff|bmp)$/, "image", ""],
  [/^audio\//, "audio", ""],
  [/^video\//, "video", ""],
];
const EXT_KIND: Record<string, string> = { pdf: "pdf", docx: "office", doc: "office", xlsx: "office", xls: "office", pptx: "office", ppt: "office", odt: "office", ods: "office", odp: "office", rtf: "office", html: "html", htm: "html", txt: "text", csv: "text", md: "text", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", tif: "image", tiff: "image", bmp: "image", mp3: "audio", wav: "audio", m4a: "audio", ogg: "audio", flac: "audio", mp4: "video", mov: "video", webm: "video", mkv: "video" };

/** The file's name for the parser: the URL path's last segment, with the
 *  media type's extension when it has none. */
export function extractFileName(url: string, mediaType: string): string {
  let last = "";
  try {
    last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
    last = decodeURIComponent(last);
  } catch {
    // a segment that is not valid percent-encoding stays as written
  }
  last = last.replace(/[\u0000-\u001f\u007f\\/]/g, "").slice(-200);
  if (/\.[A-Za-z0-9]{1,5}$/.test(last)) return last;
  const t = TYPES.find(([re]) => re.test(mediaType));
  const ext = t?.[2] || (t && mediaType.split("/")[1]?.replace(/^x-/, "").replace("jpeg", "jpg").replace("mpeg", "mp3")) || "";
  return `${last || "file"}${ext ? `.${ext}` : ""}`;
}

/** The kind and format told for a file read by the worker (which answers its text alone). */
function guessKind(name: string, mediaType: string): { kind: string; format: string } {
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const kind = EXT_KIND[ext] ?? TYPES.find(([re]) => re.test(mediaType))?.[1] ?? "unknown";
  return { kind, format: ext || mediaType || "unknown" };
}

/** An extraction's refusal (its HTTP status), as the tool's error code. */
function codeOfStatus(status: number | null | undefined): ExtractToolError {
  if (status === 429) return "too_many_requests";
  if (status === 413) return "too_large";
  if (status === 400 || status === 415 || status === 422) return "unsupported_content_type";
  return "unavailable";
}
function extractErrorCode(err: unknown): ExtractToolError {
  return err instanceof ExtractError ? codeOfStatus(err.status) : "unavailable";
}
/** An extraction refused for want of top-ups (FOL-784), here or on the worker: its code and the meter's sentence,
 *  never "unavailable"; null for any other failure. */
function walletRefusalOf(err: unknown): WalletRefusal | null {
  const code = err instanceof ExtractError || err instanceof MediaReadFailed ? err.code : null;
  return needsCredits(code ?? undefined) ? { error: "wallet_only_unfunded", message: err instanceof Error ? err.message : undefined } : null;
}

export interface ExtractDeps {
  fetchPublic?: typeof fetchPublic;
  /** This process may reach the account's parser (extract.ts extractConfiguredFor). */
  configured?: (tenant: string) => boolean;
  /** Else: the worker reads files for this process (media-reads.ts). */
  viaWorker?: () => boolean;
  rate?: (key: string, limit: number, windowSec: number) => Promise<{ allowed: boolean }>;
  slot?: <T>(tenant: string, actor: string, fn: () => Promise<T>) => Promise<T>;
  extract?: (tenant: string, bytes: Buffer, opts: { name: string; lang: string; ocr: "auto" | "always" | "never"; signal: AbortSignal; charge: ExtractCharge }) => Promise<ExtractResult>;
  workerRead?: (tenant: string, bytes: Buffer, opts: { name: string; signal: AbortSignal; actor: string; deadlineMs: number; lang: string; ocr: string; onQueued: (settled: Promise<void>) => void; charge?: { who: CallWho; provider: SupplyProviderName } }) => Promise<ReadOutcome>;
  /** In place of extractPriced(): extraction is charged on this install. */
  priced?: () => boolean;
  timeoutMs?: number;
  /** In place of extractInflightMaxBytes(). */
  inflightMaxBytes?: number;
}

/**
 * One file_extract: the same limits as POST /v1/extract — its rate per
 * credential (`extract:<tenant>:<actor>`, ratePerMinute(); the actor is
 * `key:<id>`, the bucket /v1/extract counts that key in) and one of the
 * account's extraction places (withExtractSlot, accountCap()) — then the
 * file downloaded through followHops (fetchPublic, `allow` on every hop),
 * at most extractMaxBytes(), and read. Where this process cannot reach the
 * parser (the cluster's gateway) the worker reads it, in the account's place
 * there, at most EXTRACT_VIA_WORKER_MAX_BYTES, with lang and ocr, and writes
 * back the parser's facts or its refusal (media-reads.ts); a worker older
 * than those columns answers the text alone, and the kind is told from the
 * file's type. Before any byte is fetched the call reserves its most in the
 * process's byte budget (extractInflightMaxBytes; none free:
 * too_many_requests), so a file is never larger than that budget either.
 * extractFile caches by the file's hash, so nothing is cached by URL here.
 */
export async function extractUrl(
  tenant: string,
  actor: string,
  input: ExtractToolInput,
  opts: { allow: (url: string) => boolean; signal?: AbortSignal; payer?: { who: CallWho; provider: SupplyProviderName } | null },
  deps: ExtractDeps = {},
): Promise<{ result: ExtractToolResult; via: string } | { error: ExtractToolError } | WalletRefusal> {
  // FOL-569: where extraction is charged, a call with nobody to charge is refused before anything is fetched,
  // never read free (as code_run).
  if (!opts.payer && (deps.priced ?? extractPriced)()) return { error: "unavailable" };
  const here = (deps.configured ?? extractConfiguredFor)(tenant);
  const viaWorker = !here && (deps.viaWorker ?? readsViaWorker)();
  if (!here && !viaWorker) return { error: "unavailable" };
  const budget = deps.inflightMaxBytes ?? extractInflightMaxBytes();
  const maxBytes = Math.min(here ? extractMaxBytes() : Math.min(extractMaxBytes(), EXTRACT_VIA_WORKER_MAX_BYTES), budget);
  if (inflightBytes + maxBytes > budget) return { error: "too_many_requests" };
  inflightBytes += maxBytes;
  // A worker's row may still be going in (its bytes, base64, held by the
  // insert) after the call stopped waiting: the reservation is kept until it settles.
  const holds: Promise<void>[] = [];
  try {
    return await reserved(tenant, actor, input, opts, deps, here, maxBytes, (p) => holds.push(p));
  } finally {
    if (holds.length) void Promise.allSettled(holds).then(() => (inflightBytes -= maxBytes));
    else inflightBytes -= maxBytes;
  }
}

async function reserved(
  tenant: string,
  actor: string,
  input: ExtractToolInput,
  opts: { allow: (url: string) => boolean; signal?: AbortSignal; payer?: { who: CallWho; provider: SupplyProviderName } | null },
  deps: ExtractDeps,
  here: boolean,
  maxBytes: number,
  onQueued: (settled: Promise<void>) => void,
): Promise<{ result: ExtractToolResult; via: string } | { error: ExtractToolError } | WalletRefusal> {
  // Counted before any byte is fetched, as /v1/extract counts the upload.
  const rate = await (deps.rate ?? rateLimit)(`extract:${tenant}:${actor}`, ratePerMinute(), 60).catch(() => ({ allowed: true }));
  if (!rate.allowed) return { error: "too_many_requests" };
  const timeoutMs = deps.timeoutMs ?? EXTRACT_TOOL_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const got = await followHops(input.url, { allow: opts.allow, signal, accept: "*/*", maxBytes }, deps.fetchPublic);
  if ("error" in got) return { error: got.error };
  const { res, url } = got;
  if (res.status === 429 || blocked(res) || !res.ok) {
    await res.body?.cancel().catch(() => {});
    return { error: res.status === 429 ? "too_many_requests" : "url_not_accessible" };
  }
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { error: "too_large" };
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    return { error: err instanceof ResponseTooLarge || (err as Error)?.name === "ResponseTooLarge" ? "too_large" : "url_not_accessible" };
  }
  if (!bytes.length) return { error: "url_not_accessible" };
  const mediaType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const name = extractFileName(url, mediaType);

  if (here) {
    const slot = deps.slot ?? ((t, a, fn) => withExtractSlot(t, a, fn));
    const read = deps.extract ?? ((t, b, o) => extractFile(t, b, o));
    try {
      const charge: ExtractCharge = opts.payer ? { who: opts.payer.who, provider: opts.payer.provider } : { free: "extraction is not charged on this install" };
      const r = await slot(tenant, actor, () => read(tenant, bytes, { name, lang: input.lang, ocr: input.ocr, signal, charge }));
      return {
        result: { url, kind: r.kind, format: r.format, text: r.text, ...(r.pages !== undefined ? { pages: r.pages } : {}), ...(r.seconds !== undefined ? { seconds: r.seconds } : {}), truncated: r.truncated, ...(r.warnings.length ? { warnings: r.warnings } : {}) },
        via: "foldrun-extract",
      };
    } catch (err) {
      return walletRefusalOf(err) ?? { error: extractErrorCode(err) };
    }
  }
  const workerRead = deps.workerRead ?? ((t, b, o) => readViaWorker(t, b, o));
  try {
    // The payer travels in the row: the worker holds and charges the read where the parser is (FOL-569).
    const r = await workerRead(tenant, bytes, { name, signal, actor, deadlineMs: timeoutMs, lang: input.lang, ocr: input.ocr, onQueued, ...(opts.payer ? { charge: opts.payer } : {}) });
    // The worker keeps a little over 200 KB of a file's text: at that, it was cut.
    const cut = Buffer.byteLength(r.text, "utf8") >= MEDIA_READ_TEXT_MAX - 64;
    const cutNote = cut ? ["the text was cut at 200 KB"] : [];
    if (r.kind !== undefined && r.format !== undefined) {
      // A worker that writes the parser's facts (and so took lang and ocr).
      const warnings = [...(r.warnings ?? []), ...cutNote];
      return { result: { url, kind: r.kind, format: r.format, text: r.text, ...(r.pages !== undefined ? { pages: r.pages } : {}), ...(r.seconds !== undefined ? { seconds: r.seconds } : {}), truncated: r.truncated === true || cut, ...(warnings.length ? { warnings } : {}) }, via: "foldrun-extract-worker" };
    }
    // An older worker: the text alone, read with its defaults. A call that
    // asked for other options was not read as asked: no answer, rather than
    // a wrong one (mixed worker versions during a rollout).
    if (input.lang !== "auto" || input.ocr !== "auto") return { error: "unavailable" };
    return { result: { url, ...guessKind(name, mediaType), text: r.text, truncated: cut, ...(cutNote.length ? { warnings: cutNote } : {}) }, via: "foldrun-extract-worker" };
  } catch (err) {
    if (err instanceof MediaReadTooLarge) return { error: "too_large" };
    if (err instanceof MediaReadRefused) return { error: "too_many_requests" };
    if (err instanceof MediaReadFailed) return walletRefusalOf(err) ?? { error: codeOfStatus(err.status) };
    return { error: "unavailable" };
  }
}

/** The ladder for one account's request, held to the caps on searches and
 *  fetches at once (tool-limits.ts), its searches behind the account's short
 *  cache (tool-cache.ts). Each rung's own failure moves to the next. */
export function platformRunners(tenant: string, keyId: string | null = null, runExec = runExecTool, lookup = getCodeContainer): ToolRunners {
  // The cache key names which engines this ladder may use, so turning the
  // account's own engine off (or changing its image) never serves its answers.
  const rungs = `${searxngEnabled() ? `searxng:${process.env.FOLDRUN_SEARCH_IMAGE ?? DEFAULT_SEARCH_IMAGE}` : "-"}|${process.env.SERPAPI_API_KEY ? "serpapi" : "-"}${backupSearchUrl() ? `|${backupSearchUrl()}` : ""}`;
  // The caps (tool-limits.ts) sit under the cache: a hit takes no slot.
  return withToolCache(tenant, withToolLimits(tenant, ladder(tenant, keyId, runExec, lookup)), { rungs });
}

function ladder(tenant: string, keyId: string | null, runExec: typeof runExecTool, lookup: typeof getCodeContainer): ToolRunners {
  const own = searxngEnabled();
  const backup = backupSearchUrl();
  const liveContainer = async (id: string) => {
    const box = await lookup(tenant, id);
    return box?.state === "live" ? { id, expires_at: new Date(box.expiresAt).toISOString() } : null;
  };
  return {
    liveContainer,
    // A browse job (browse-jobs.ts): a worker's single-use pod; the limits
    // per key and per account are the job queue's. A resent /v1/messages
    // request runs the model again, so its browses are new calls, as a
    // provider's server tools are on a retry (Codex: an ordinal is no
    // identity for a fresh model turn); outcome_unknown tells the model a
    // step may already have acted.
    async browse(input, ctx) {
      const got = await runBrowse({ tenant, keyId, input, ...(ctx.signal ? { signal: ctx.signal } : {}), ...(ctx.startMs !== undefined ? { startMs: ctx.startMs } : {}) });
      return got.ok ? { result: got.result, via: "foldrun-browser" } : { error: got.error, ...(got.why ? { why: got.why } : {}) };
    },
    async search(q, ctx) {
      if (own) {
        const mine = await searxngSearch(tenant, q, { ...(ctx.signal ? { signal: ctx.signal } : {}) });
        if (mine) return mine;
      }
      const google = await serpApiSearch(q, { ...(ctx.signal ? { signal: ctx.signal } : {}) });
      if (!("error" in google) || !backup || ctx.signal?.aborted) return google;
      return (await backupSearch(backup, q, { waitMs: BACKUP_WAIT_MS, ...(ctx.signal ? { signal: ctx.signal } : {}) })) ?? google;
    },
    async fetchPage(url, opts) {
      return directFetch(url, opts);
    },
    async generate(input, ctx) {
      if (!ctx.outputProject && !ctx.inline) return {error:"invalid_tool_input",message:"The request names no project to save the file in, so trying again will not help: the app that sent it must add the anthropic-workspace-id header, with a project its key can write to."};
      if (!ctx.payer || ctx.payer.who.tenant !== tenant) return {error:"unavailable",message:"Generate needs a payer."};
      const {generate, generateApiFile, GenerateError} = await import("./generate.ts");
      const {GENERATE_INLINE_MAX} = await import("../../foldrun-core/src/generate-input.ts");
      try {
        // Saved nowhere: a caller that left before it was made is not charged for it.
        if (ctx.inline) return await generate(input, ctx.payer, async (bytes, name, usd) => {
          ctx.signal?.throwIfAborted();
          return {file_id:"", name, usd, bytes};
        }, ctx.signal, GENERATE_INLINE_MAX);
        return await generateApiFile(input, ctx.payer, ctx.outputProject!, keyId, ctx.signal, ctx.saveFile);
      } catch (e) {
        if (e instanceof BillingRefusal) return {error:e.status === 402 ? "payment_required" : "unavailable", message:e.message};
        if (!(e instanceof GenerateError)) {
          if (!ctx.signal?.aborted) opsError("generate.failed", e, { tenant });
          return {error:"unavailable", message:"Generate failed."};
        }
        return {error:e.status === 402 ? "payment_required" : e.status === 429 ? "too_many_requests" : e.status >= 500 ? "unavailable" : "invalid_tool_input",message:e.message,...(e.refusal ? {refusal:e.refusal} : {})};
      }
    },
    // Charged inside the extraction on the round’s payer.
    async extract(input, ctx) {
      return extractUrl(tenant, keyId ? `key:${keyId}` : "gateway", input, ctx);
    },
    // docs_read (FOL-303): the same per-key bucket as POST /v1/docs; charged
    // by the gateway's pricedRunners at pricing.tool_docs, not here.
    async docs(input, ctx) {
      return readDocs(tenant, keyId ? `key:${keyId}` : "gateway", input, ctx);
    },
    // code_run (FOL-303): one code job, held at its worst case on the round's
    // payer (gateway-door.ts pricedRunners hands it in) and charged by what
    // the worker writes down. No Idempotency-Key: a resent /v1/messages runs
    // the model again, and its calls are new ones (as browse). Its size is
    // small and its timeout the console's default; POST /v1/code_execution takes both.
    // A turn cut off cancels a call that has not started (free); one that has
    // runs out its own time limit and is charged (D5).
    async code(input, ctx) {
      const { runCodeTool } = await import("./code-run.ts");
      return runCodeTool({ tenant, keyId, input, payer: ctx.payer ?? null, ...(ctx.signal ? { signal: ctx.signal } : {}) });
    },
    async exec(call, ctx) {
      const payer = ctx.payer ?? null;
      let id = ctx.container;
      if (id === null) {
        if (!(await flagOn(tenant, "code-run"))) return { error: "not_enabled" };
        const made = await createCodeContainer({ tenant, keyId, customer: payer?.who.customer ?? null, size: codeSize("small") });
        if ("refused" in made) return { error: made.refused.code, message: made.refused.message };
        id = made.id;
      }
      const box = await lookup(tenant, id).catch(() => undefined);
      if (box === undefined) return { error: "unavailable", unconfirmedContainerId: id };
      if (!box || box.state === "ended") return { error: "invalid_tool_input" };
      const answer = await runExec({ tenant, keyId, payer, call, containerId: id, size: box.size, signal: ctx.signal })
        .catch(() => ({ error: "unavailable" as const }));
      // A cut job can be visible before its worker marks the container ended.
      if ("result" in answer && answer.result.cut) return answer;
      const container = await liveContainer(id).catch(() => undefined);
      if (container === undefined) return { ...answer, unconfirmedContainerId: id };
      return container ? { ...answer, container } : answer;
    },
  };
}
