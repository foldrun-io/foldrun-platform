// The direct tool routes' requests (FOL-520): POST /v1/search, /v1/fetch, /v1/debate, in the tool routes' one
// envelope `{input, options}` (foldrun-infra docs/api-tool-endpoints-plan.md). Thin adapters over the server tools'
// own engines, never a second implementation: search and fetch are the runners web_search and web_fetch use
// (ToolRunners), debate is model_debate's prompt and second model (callSecondModel, in gateway-door.ts).
//
// What differs from the server tools is only what a conversation gave them: a direct fetch has no conversation to
// take URLs from, so it takes any public http(s) URL the caller names, with the same domain lists and credential
// rule on the URL and on every redirect hop (a credential in a URL is allowed only where the caller wrote it, never
// one a redirect adds). Here: the checks of the body, and the call itself as an outcome for the envelope.

import { SECOND_LIMITS, credentialsIn, debatePrompt, domainAllowed, DEBATE_MAX_TOKENS, RESULT_TEXT_MAX, type SearchResult, type ToolRunners } from "./server-tools.ts";
import { refusalText } from "./web-refusal.mjs";
import type { DirectTool, ToolOutcome } from "./tool-calls.ts";

type Json = Record<string, unknown>;

/** How long a call may run before it is cut (its own signal, never the caller's socket), and past that the sweep
 *  ends it unknown: search and fetch are one vendor call each; debate is one model reply of up to 16,000 tokens. */
export const TOOL_DEADLINE_MS: Readonly<Record<DirectTool, number>> = { search: 60_000, fetch: 90_000, debate: 10 * 60_000 };
/** A request body's most: a query or URL and its options; a debate's context is capped by debatePrompt. */
export const TOOL_BODY_MAX: Readonly<Record<DirectTool, number>> = { search: 16 * 1024, fetch: 16 * 1024, debate: 512 * 1024 };
/** Calls one key may start a minute, replays included: one bucket per tool. */
export const TOOL_RATE_PER_MINUTE: Readonly<Record<DirectTool, number>> = { search: 60, fetch: 60, debate: 30 };
/** The longest query a search takes (web_search's own), and the longest URL a fetch takes. */
const QUERY_MAX = 400;
const URL_MAX = 2048;
const DOMAINS_MAX = 100;

export type SearchCall = { tool: "search"; input: { query: string }; options: { allowed_domains?: string[]; blocked_domains?: string[]; user_location?: Json } };
export type FetchCall = { tool: "fetch"; input: { url: string }; options: { allowed_domains?: string[]; blocked_domains?: string[]; max_chars?: number } };
export type DebateCall = { tool: "debate"; input: { topic: string; position?: string; context?: string }; options: { model?: string; against?: string; max_tokens?: number }; prompt: string };
export type DirectCall = SearchCall | FetchCall | DebateCall;

type Bad = { error: "invalid_tool_input" | "input_too_long"; message: string };
const bad = (message: string, error: Bad["error"] = "invalid_tool_input"): Bad => ({ error, message });

const OPTIONS: Readonly<Record<DirectTool, readonly string[]>> = {
  search: ["allowed_domains", "blocked_domains", "user_location"],
  fetch: ["allowed_domains", "blocked_domains", "max_chars"],
  debate: ["model", "against", "max_tokens"],
};
const INPUTS: Readonly<Record<DirectTool, readonly string[]>> = { search: ["query"], fetch: ["url"], debate: ["topic", "position", "context"] };
const EXAMPLE: Readonly<Record<DirectTool, string>> = {
  search: '{"input": {"query": "…"}, "options": {"allowed_domains": ["example.com"]}}',
  fetch: '{"input": {"url": "https://example.com/"}, "options": {"max_chars": 20000}}',
  debate: '{"input": {"topic": "…", "position": "…", "context": "…"}, "options": {"against": "anthropic"}}',
};

/** The domain lists, checked as web_search's and web_fetch's are (serverToolsOf): no scheme, ASCII, a `*` only in a
 *  path, not both lists. */
function domainLists(o: Json): { allowed_domains?: string[]; blocked_domains?: string[] } | Bad {
  const out: { allowed_domains?: string[]; blocked_domains?: string[] } = {};
  for (const k of ["allowed_domains", "blocked_domains"] as const) {
    const v = o[k];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length > DOMAINS_MAX || !v.every((d) => typeof d === "string" && d.length > 0 && d.length <= 253)) return bad(`options.${k} is a list of at most ${DOMAINS_MAX} domains`);
    for (const d of v as string[]) {
      const host = d.split("/")[0]!;
      if (/^https?:/i.test(d) || host.includes("*") || !/^[A-Za-z0-9.-]+$/.test(host)) return bad(`options.${k}: the domain ${JSON.stringify(d)} is not valid (no scheme, ASCII, a * only in the path)`);
      // One * at most, in a short path: the path is matched as a regular expression on the gateway's own thread, and
      // several wildcards backtrack without bound on a long near-match (Codex).
      const path = d.slice(host.length);
      if (path.length > 200 || (path.match(/\*/g) ?? []).length > 1) return bad(`options.${k}: the domain ${JSON.stringify(d)} has a path over 200 characters or more than one *`);
    }
    if ((v as string[]).length) out[k] = v as string[];
  }
  if (out.allowed_domains && out.blocked_domains) return bad("options.allowed_domains and options.blocked_domains cannot both be set");
  return out;
}

/**
 * The body of a direct tool call, checked before anything is held or sent: `{input, options?}` and nothing else.
 * `provider` says whether a debate's `model` or `against` names a provider this platform knows (the gateway's own
 * reader of `provider/model`).
 */
export function checkDirectCall(tool: DirectTool, body: unknown, providers: { modelProvider: (model: string) => string | null; known: (provider: string) => boolean }): DirectCall | Bad {
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad(`the body is JSON: ${EXAMPLE[tool]}`);
  const b = body as Json;
  for (const k of Object.keys(b)) if (k !== "input" && k !== "options") return bad(`${k} is not a field of a ${tool} request: it takes input and options`);
  const input = b.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return bad(`input is an object: ${EXAMPLE[tool]}`);
  const options = b.options === undefined ? {} : b.options;
  if (!options || typeof options !== "object" || Array.isArray(options)) return bad("options is an object");
  const i = input as Json;
  const o = options as Json;
  for (const k of Object.keys(i)) if (!INPUTS[tool].includes(k)) return bad(`input.${k} is not a field of ${tool}: it takes ${INPUTS[tool].join(", ")}`);
  for (const k of Object.keys(o)) if (!OPTIONS[tool].includes(k)) return bad(`options.${k} is not an option of ${tool}: it takes ${OPTIONS[tool].join(", ")}`);
  if (tool === "search") {
    const query = typeof i.query === "string" ? i.query.trim() : "";
    if (!query) return bad("input.query is the text to search for");
    if (query.length > QUERY_MAX) return bad(`input.query is at most ${QUERY_MAX} characters`, "input_too_long");
    const lists = domainLists(o);
    if ("error" in lists) return lists;
    const loc = o.user_location;
    if (loc !== undefined && (!loc || typeof loc !== "object" || Array.isArray(loc) || !Object.values(loc as Json).every((v) => typeof v === "string" && v.length <= 100))) {
      return bad('options.user_location is {"type": "approximate", "city"?, "region"?, "country"?, "timezone"?}, each a string');
    }
    return { tool, input: { query }, options: { ...lists, ...(loc !== undefined ? { user_location: loc as Json } : {}) } };
  }
  if (tool === "fetch") {
    const url = typeof i.url === "string" ? i.url.trim() : "";
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || !/^https?:$/.test(parsed.protocol) || !parsed.hostname) return bad("input.url is an http(s) URL");
    if (url.length > URL_MAX) return bad(`input.url is at most ${URL_MAX} characters`, "input_too_long");
    const lists = domainLists(o);
    if ("error" in lists) return lists;
    const mc = o.max_chars;
    if (mc !== undefined && (typeof mc !== "number" || !Number.isInteger(mc) || mc < 1 || mc > RESULT_TEXT_MAX)) return bad(`options.max_chars is a whole number from 1 to ${RESULT_TEXT_MAX}`);
    if (!domainAllowed(url, lists, "fetch")) return bad("input.url is outside options.allowed_domains, or inside options.blocked_domains");
    return { tool, input: { url }, options: { ...lists, ...(mc !== undefined ? { max_chars: mc as number } : {}) } };
  }
  const made = debatePrompt(i);
  if ("error" in made) return made.error === "input_too_long" ? bad("the topic, position and context together are too long for one debate", "input_too_long") : bad("input.topic is the question; input.position and input.context are text");
  const model = o.model;
  const against = o.against;
  if (model !== undefined && (typeof model !== "string" || !model.includes("/") || !providers.modelProvider(model))) return bad("options.model is written provider/model, e.g. openai/<model>");
  if (against !== undefined && (typeof against !== "string" || !providers.known(against))) return bad("options.against names the provider of your own model (the debate's answer comes from another one)");
  if (model === undefined && against === undefined) return bad("say who answers: options.model (provider/model), or options.against (your own model's provider) for the platform's choice");
  const mt = o.max_tokens;
  if (mt !== undefined && (typeof mt !== "number" || !Number.isInteger(mt) || mt < DEBATE_MAX_TOKENS.min || mt > DEBATE_MAX_TOKENS.max)) return bad(`options.max_tokens is a whole number from ${DEBATE_MAX_TOKENS.min} to ${DEBATE_MAX_TOKENS.max}`);
  const text = (k: string) => (typeof i[k] === "string" ? { [k]: (i[k] as string).trim() } : {});
  return {
    tool,
    input: { topic: (i.topic as string).trim(), ...text("position"), ...text("context") } as DebateCall["input"],
    options: { ...(typeof model === "string" ? { model } : {}), ...(typeof against === "string" ? { against } : {}), ...(typeof mt === "number" ? { max_tokens: mt } : {}) },
    prompt: made.prompt,
  };
}

const MESSAGES: Readonly<Record<string, string>> = {
  ...SECOND_LIMITS,
  too_many_requests: "the search or fetch engine is busy for this organization — try again in a moment",
  url_not_accessible: "the page could not be read: the site refused it, did not answer, or is not a public address",
  url_not_allowed: "a redirect led outside options.allowed_domains, inside options.blocked_domains, or to a URL carrying a credential you did not write",
  unsupported_content_type: "that address is a file, not a web page. Read a file with POST /v1/projects/{project}/storage/extract",
  invalid_tool_input: "the input was refused by the engine",
  query_too_long: `the query is longer than ${QUERY_MAX} characters`,
  url_too_long: "the URL is too long",
  prompt_blocked: "this was not sent: it looks like it asks for something this service does not allow (violence or threats, sexual content, hate, help with a crime, or reselling AI accounts)",
  model_not_allowed: "the debate's answer must come from a model of another provider than yours",
  payment_required: "you don't have enough credits for this call. Top up under Billing",
  unavailable: "the tool did not answer: try again in a moment",
};
export const messageOf = (code: string): string => MESSAGES[code] ?? MESSAGES.unavailable!;

/** Text from a site or a model, made storable: Postgres jsonb refuses NUL and a lone surrogate (a slice can cut an
 *  emoji in two), so NUL goes and a lone half becomes U+FFFD (Codex). */
export function cleanText(s: string): string {
  return s.replace(/\u0000/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** search: the engine's results, kept to the domain lists (as web_search keeps them), snippets in plain text. */
export async function runSearch(runners: Pick<ToolRunners, "search">, c: SearchCall, signal: AbortSignal): Promise<ToolOutcome> {
  const got = await runners.search({ query: c.input.query, ...c.options }, { signal }).catch(() => ({ error: "unavailable" as const }));
  if ("error" in got) return { state: "failed", error: { type: got.error, message: messageOf(got.error) }, usage: { requests: 0 } };
  const results = got.results.filter((r: SearchResult) => domainAllowed(r.url, c.options)).map((r) => ({ url: cleanText(r.url), title: cleanText(r.title), snippet: cleanText(r.snippet), page_age: r.page_age ? cleanText(r.page_age) : null }));
  return { state: "succeeded", result: { query: cleanText(c.input.query), results }, usage: { requests: 1 } };
}

/** fetch: the page's text, at most `max_chars`. The URL's credentials are the caller's own text: a redirect hop may
 *  carry only those, and must stay inside the domain lists. */
export async function runFetch(runners: Pick<ToolRunners, "fetchPage">, c: FetchCall, signal: AbortSignal): Promise<ToolOutcome> {
  const maxChars = c.options.max_chars ?? RESULT_TEXT_MAX;
  const written = c.input.url;
  // The credentials the caller wrote, as parsed values: a hop may carry only those (compared parsed to parsed, never
  // to the raw text, so an encoded token matches itself and a redirect's token is not passed by a substring of a path).
  const mine = new Set(credentialsIn(written));
  const allow = (u: string) => domainAllowed(u, c.options, "fetch") && credentialsIn(u).every((v) => mine.has(v));
  if (!allow(written)) return { state: "failed", error: { type: "url_not_allowed", message: messageOf("url_not_allowed") }, usage: { requests: 0 } };
  const got = await runners.fetchPage(written, { maxChars, allow, signal }).catch(() => ({ error: "unavailable" as const }));
  if ("error" in got) return { state: "failed", error: { type: got.error, message: "why" in got && got.why ? refusalText(got.why, "a browser tool (POST /v1/browse)") : messageOf(got.error) }, usage: { requests: 0 } };
  const p = got.page;
  return {
    state: "succeeded",
    result: { url: cleanText(p.url), title: p.title ? cleanText(p.title) : null, media_type: p.mediaType, text: cleanText(p.text.slice(0, maxChars)), truncated: p.text.length >= maxChars, retrieved_at: p.retrievedAt },
    usage: { requests: 1 },
  };
}
