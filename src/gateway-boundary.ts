// The gateway's public boundary (FOL-506, FOL-510; foldrun-infra
// docs/anthropic-sdk-plan.md): nothing a model provider sends reaches the
// caller unless it is named here. The provider sees one foldrun account, so
// its request ids, limits, organisation and error sentences are about that
// account, never about the caller.
//
// What the caller gets instead:
//   - foldrun's own `request-id`, one per request, the same on every answer;
//   - response headers from an allowlist (answerHeaders);
//   - a refusal written here: the provider's words only where they are about
//     the caller's own request ("prompt is too long: …", which coding agents
//     read to compact), foldrun's words for everything else.

import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

/** One request's id. `req_fr_` marks it as foldrun's, never a provider's. */
export function newRequestId(): string {
  return `req_fr_${crypto.randomBytes(12).toString("base64url")}`;
}

/** The trace id of a W3C `traceparent` (version-traceid-parentid-flags), or
 *  undefined when it is not one. Kept in the call's own records; the header
 *  itself is never sent upstream or answered back. */
export function traceIdOf(headers: IncomingHttpHeaders): string | undefined {
  const v = headers.traceparent;
  if (typeof v !== "string") return undefined;
  // Version 00 has exactly these four parts; a later one may add more.
  const m = /^(?:00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}|(?!00|ff)[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(?:-.*)?)$/.exec(v.trim());
  const trace = m?.[1] ?? m?.[3];
  if (!trace || /^0+$/.test(trace) || /^0+$/.test((m![2] ?? m![4])!)) return undefined;
  return trace;
}

/** A provider's own id for one attempt, for the operator's log only. */
export function upstreamIdOf(headers: Headers): string | undefined {
  const v = headers.get("request-id") ?? headers.get("x-request-id") ?? headers.get("x-amzn-requestid");
  return v && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(v) ? v : undefined;
}

/** Retry-After as foldrun says it: whole seconds, 1 to a day, whatever the
 *  provider wrote (seconds, a fraction, a date). Undefined when it said none. */
export function retryAfterSeconds(value: string | null | undefined, now = Date.now()): string | undefined {
  const v = (value ?? "").trim();
  if (!v) return undefined;
  const s = /^\d+(\.\d+)?$/.test(v) ? Number(v) : (Date.parse(v) - now) / 1000;
  return Number.isFinite(s) ? String(Math.min(86_400, Math.max(1, Math.ceil(s)))) : undefined;
}

/** The headers of a provider's answer that go on to the caller: its content
 *  type and, on a refusal, how long to wait and whether a retry can help,
 *  both rewritten as foldrun's own. Every other header is dropped. */
export function answerHeaders(status: number, headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  const type = headers.get("content-type");
  if (type) out["content-type"] = type;
  if (status >= 200 && status < 300) {
    out["cache-control"] = /text\/event-stream/i.test(type ?? "") ? "no-cache" : "no-store";
    return out;
  }
  out["cache-control"] = "no-store";
  const wait = retryAfterSeconds(headers.get("retry-after"));
  if (wait) out["retry-after"] = wait;
  const retry = headers.get("x-should-retry");
  if (retry === "true" || retry === "false") out["x-should-retry"] = retry;
  return out;
}

/** Anthropic's error types: the only ones an answer names. */
const TYPES = new Set(["invalid_request_error", "authentication_error", "billing_error", "permission_error", "not_found_error", "request_too_large", "rate_limit_error", "api_error", "overloaded_error", "timeout_error"]);

/** What a provider says is wrong with the request itself, as upstreamReason
 *  (gateway-door.ts) names it. Its words are the caller's to act on. */
const ABOUT_THE_REQUEST = new Set(["prompt_too_long", "max_tokens", "cache_control", "bad_image", "bad_document", "tool_blocks", "thinking", "unknown_model", "system_prompt", "beta_header", "sampling", "unknown_field"]);
/** What is wrong with foldrun's own account at the provider. */
const OUR_ACCOUNT = new Set(["auth", "billing", "not_claude_code"]);

const PLAIN_REFUSAL = "The model cannot take this request as it is. Check the request, or pick another model.";
const OUR_SIDE = "This model is not available right now. The cause is on our side, not your key or your credits.";
const FAILED = "The model could not answer just now. Try again in a moment.";

/** An id that names an account, a workspace or a request at the provider. */
const PROVIDER_IDS = /\b(?:req|org|wrkspc|acct|user|proj)[_-][A-Za-z0-9_-]{8,}|\barn:aws[a-z-]*:\S+|\bsk-[A-Za-z0-9_-]{8,}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A sentence about the provider's customer, who is foldrun, not the caller. */
const ABOUT_OUR_ACCOUNT = /\b(?:your|this|the) (?:organi[sz]ation|workspace|account|project|subscription|credits?|billing|api key)\b|credit balance|usage limits?|\bbilling\b|\boauth token\b|\bprojects?[/ ]\d{5,}|\b(?:console|platform)\.(?:anthropic|claude|openai)\.com|\bcontact (?:sales|support|anthropic|openai)\b/i;
/** "tools.3.custom.name: …": the words after a field path quote the request. */
const FIELD_PATH = /^[a-z_]+(?:\.[A-Za-z0-9_]+)*\s*:/;

/** The provider's words about the caller's request, with nothing in them
 *  about foldrun's account; a plain sentence where that is what they say. */
function requestWords(message: string | null): string {
  if (!message?.trim()) return PLAIN_REFUSAL;
  // Claude Code reads these words to turn fast mode off.
  if (/fast mode is not enabled/i.test(message)) return "Fast mode is not enabled for this model.";
  if (!FIELD_PATH.test(message) && ABOUT_OUR_ACCOUNT.test(message)) return PLAIN_REFUSAL;
  return message.replace(PROVIDER_IDS, "[id]");
}

export interface PublicError {
  status: number;
  type: string;
  message: string;
  /** Said when foldrun decides a retry cannot help. */
  noRetry?: true;
}

/** A provider's refusal as the caller is told it. `reason` is upstreamReason's
 *  word for it. The status stays the provider's, so a client's retry rules
 *  work as they do with Anthropic, except where the fault is foldrun's own
 *  account: a 401 or a 402 would read as the caller's key or money. */
export function publicError(o: { status: number; type: string | null; message: string | null; reason: string; claude: boolean }): PublicError {
  const { status, reason } = o;
  // A 403 about what was asked for (a model or a feature this route does not
  // have) is an answer to the request; one about the credential is ours.
  if (status === 403 && !/\b(?:revoked|disabled|suspended|banned|terminated|deactivated|credentials?|token|api key)\b/i.test(o.message ?? "")) return { status, type: "permission_error", message: requestWords(o.message) };
  if (OUR_ACCOUNT.has(reason) || status === 401 || status === 402 || status === 403) return { status: 503, type: "api_error", message: OUR_SIDE, noRetry: true };
  const busy = o.claude ? "Claude is busy right now. Please try again." : "This model is busy right now. Please try again.";
  if (status === 429 || reason === "rate_limit") return { status: 429, type: "rate_limit_error", message: busy };
  if (status === 529 || o.type === "overloaded_error") return { status, type: "overloaded_error", message: busy };
  if (status >= 500 || status < 400 || status === 408) return { status: status < 400 ? 502 : status, type: status === 504 ? "timeout_error" : "api_error", message: reason === "overloaded" ? busy : FAILED };
  const type = o.type && TYPES.has(o.type) && !/^(rate_limit|authentication|billing|permission|api|timeout)_error$/.test(o.type) ? o.type : status === 404 ? "not_found_error" : status === 413 ? "request_too_large" : "invalid_request_error";
  return { status, type, message: requestWords(o.message) };
}

/** The words for an answer that failed after it began, where only a sentence
 *  is left of what the provider said (a translated reply, a broken one). */
export function brokenAnswerWords(message: string, reason: string): string {
  // Core's own sentence, with the provider's one-word reason in it.
  if (/^the provider ended the (?:reply|response) /.test(message)) return message;
  return ABOUT_THE_REQUEST.has(reason) ? requestWords(message) : FAILED;
}

const HELD_MAX = 1024 * 1024;

/** A provider's event stream with its `error` events rewritten and every other
 *  byte as it came. Bytes are held only until the event they are in is whole,
 *  so a client gets each event as soon as it is complete. */
export function errorEventFilter(rewrite: (error: { type: string | null; message: string | null }) => { type: string; message: string; request_id?: string }): { feed: (chunk: Uint8Array) => Buffer; end: () => Buffer } {
  let held = Buffer.alloc(0);
  let passing = false; // in an event too long to hold, which is not an error
  const event = (raw: Buffer): Buffer => {
    if (!mayBeError(raw)) return raw;
    const lines = raw.toString("utf8").split(/\r\n|\n|\r/);
    const named = lines.some((l) => /^event:\s*error\s*$/.test(l));
    const said = parsed(lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n"));
    if (!named && said?.type !== "error") return raw;
    const e = said?.error;
    const { request_id, ...error } = rewrite({ type: typeof e?.type === "string" ? e.type : null, message: typeof e?.message === "string" ? e.message : null });
    return Buffer.from(`event: error\ndata: ${JSON.stringify({ type: "error", error, ...(request_id ? { request_id } : {}) })}\n\n`);
  };
  return {
    feed(chunk) {
      const out: Buffer[] = [];
      held = held.length ? Buffer.concat([held, chunk]) : Buffer.from(chunk);
      for (let end = eventEnd(held); end > 0; end = eventEnd(held)) {
        const raw = held.subarray(0, end);
        out.push(passing ? raw : event(raw));
        passing = false;
        held = held.subarray(end);
      }
      if (passing || (held.length > HELD_MAX && !/^(?:event:\s*error|data:\s*\{\s*"type"\s*:\s*"error")/.test(held.subarray(0, 64).toString("latin1")))) {
        // The last three bytes stay: they may begin the blank line that ends it.
        passing = true;
        const cut = Math.max(0, held.length - 3);
        out.push(held.subarray(0, cut));
        held = held.subarray(cut);
      }
      return out.length === 1 ? out[0]! : Buffer.concat(out);
    },
    end() {
      const rest = held.length ? (passing ? held : event(held)) : held;
      held = Buffer.alloc(0);
      return rest;
    },
  };
}

type Said = { type?: unknown; error?: { type?: unknown; message?: unknown } } | null;
function parsed(text: string): Said {
  try {
    return JSON.parse(text) as Said;
  } catch {
    return null; // not JSON: the event's name says what it is
  }
}

/** Cheap look before parsing: most events are deltas, passed unread. */
function mayBeError(raw: Buffer): boolean {
  return /^event:\s*error|"type"\s*:\s*"error"/m.test(raw.subarray(0, 4096).toString("latin1"));
}

/** The index just past the first blank line, or 0. */
function eventEnd(b: Buffer): number {
  for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) {
    if (b[i + 1] === 10) return i + 2;
    if (b[i + 1] === 13 && b[i + 2] === 10) return i + 3;
  }
  return 0;
}

const AGENTS_API = "foldrun does not offer Anthropic's Managed Agents API. Build agents as a foldrun project instead: https://docs.foldrun.io/agents";
/** Anthropic SDK routes foldrun does not serve, and what to do instead. */
const UNSERVED: readonly [RegExp, string][] = [
  [/^\/v1\/models\/[^/]+$/, "foldrun does not serve one model by id. List them with GET /v1/models and pick yours from `data`."],
  [/^\/v1\/complete$/, "foldrun does not serve Text Completions. Use POST /v1/messages."],
  [/^\/v1\/oauth\/token$/, "foldrun does not exchange tokens here. Send a foldrun key as ANTHROPIC_AUTH_TOKEN, and unset ANTHROPIC_PROFILE and the ANTHROPIC_FEDERATION_* variables."],
  [/^\/v1\/(?:agents|sessions|environments|vaults|memory_stores|deployments|deployment_runs|dreams)(?:\/|$)/, AGENTS_API],
  [/^\/v1\/tunnels(?:\/|$)/, "foldrun does not offer MCP tunnels. Give the MCP server's public address in `mcp_servers` on POST /v1/messages."],
  [/^\/v1\/user_profiles(?:\/|$)/, "foldrun does not offer user profiles. Name your end customer in the x-foldrun-customer header instead."],
  [/^\/v1\/(?:organizations|compliance)(?:\/|$)/, "foldrun does not offer Anthropic's Admin API. Members, keys and usage are under /v1/organization: https://docs.foldrun.io/api"],
];
/** Served by foldrun's API address, not by a gateway-only one (llm., /gateway). */
const ON_THE_API: readonly [RegExp, string][] = [
  [/^\/v1\/files(?:\/|$)/, "Files are not served at this address. Set ANTHROPIC_BASE_URL to foldrun's API address: https://docs.foldrun.io/api-usage"],
  [/^\/v1\/skills(?:\/|$)/, "Skills are not served at this address. Set ANTHROPIC_BASE_URL to foldrun's API address: https://docs.foldrun.io/api-usage"],
];

/** The answer for an Anthropic SDK route foldrun does not serve, or null.
 *  `gateway`: asked at the gateway, which does not serve files and skills. */
export function unservedSdkRoute(pathname: string, gateway = false): string | null {
  for (const [route, answer] of gateway ? [...UNSERVED, ...ON_THE_API] : UNSERVED) if (route.test(pathname)) return answer;
  return null;
}
