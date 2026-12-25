import type { IncomingHttpHeaders } from "node:http";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";

/** Default for upstreams using the generic HTTP transport. */
export const GATEWAY_USER_AGENT = "undici";
/** Header defaults captured from the Anthropic JS SDK. The proxy supplies
 * credentials and updates the timeout and retry count at dispatch. */
const ANTHROPIC_SDK_HEADERS = {
  "user-agent": "Anthropic/JS 0.137.0",
  "content-type": "application/json",
  "x-stainless-arch": "arm64",
  "x-stainless-lang": "js",
  "x-stainless-os": "MacOS",
  "x-stainless-package-version": "0.137.0",
  "x-stainless-retry-count": "0",
  "x-stainless-runtime": "node",
  "x-stainless-runtime-version": "v26.14.0",
  "x-stainless-timeout": "600",
};
/** The one Messages API version the platform speaks upstream. A caller's
 * `anthropic-version` is never copied: it only says the caller speaks the
 * Anthropic format, and this value goes in its place (owner, 26 Nov 2026:
 * "all headers should go from our box"). */
export const ANTHROPIC_VERSION = "2023-06-01";

/** Beta features the platform turns on upstream when a caller asks for them.
 * A caller's `anthropic-beta` is a wish list read against this list: only the
 * names here go upstream, spelled as here. They change how the model answers
 * a request (thinking, context, caching, tools, effort, output), so a coding
 * agent such as Claude Code keeps working through the gateway.
 *
 * Left out on purpose, and dropped (logged as gateway.beta_dropped):
 * - what runs or stores on foldrun's provider account rather than in the
 *   request: files-api, mcp-servers, mcp-tunnels, web-search (server tools are
 *   run by foldrun, never sent to the provider: FOL-313), managed-agents,
 *   environments, ccr-*, agent-memory, dreaming, afk-mode, message-batches,
 *   resumption, message-threads;
 * - what names or profiles the caller: request-tags, user-profiles,
 *   program-use-case-ids, oidc-federation;
 * - what spends or bills on the provider's side beyond a call's tokens:
 *   fast-mode (premium price), advisor-tool (foldrun runs the advisor itself:
 *   server-tools.ts), fallback-credit, server-side-fallback-*;
 *   A metered fast call can forward the supported fast-mode beta.
 * - the provider login beta: the platform adds its own when it uses a login.
 * Read from Claude Code 2.1.332 (26 Nov 2026). A new beta stays out until it
 * is added here; the drop log says which ones callers ask for. */
export const ALLOWED_BETAS: ReadonlySet<string> = new Set([
  "advanced-tool-use-2025-11-20",
  "auto-mode-classifier-2026-07-16",
  "cache-diagnosis-2026-04-07",
  "cache-keepalive-2026-09-03",
  "claude-code-20250219",
  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool#earlier-tool-versions
  "computer-use-2025-01-24",
  "computer-use-2025-11-24",
  "context-1m-2025-08-07",
  "context-hint-2026-04-09",
  "context-management-2025-06-27",
  "dangerous-tool-use-2026-09-03",
  "effort-2025-11-24",
  "extended-cache-ttl-2025-04-11",
  "fine-grained-tool-streaming-2025-05-14",
  "inline-tools-2026-09-15",
  "interleaved-thinking-2025-05-14",
  "mid-conversation-system-2026-04-07",
  "mid-conversation-system-clear-at-2026-08-21",
  "mid-conversation-tool-changes-2026-07-01",
  "per-turn-control-2026-07-01",
  "prompt-caching-evict-2026-05-12",
  "prompt-caching-scope-2026-01-05",
  "redact-thinking-2026-02-12",
  "structured-outputs-2025-12-15",
  "task-budgets-2026-03-13",
  "thinking-binding-controls-2026-08-01",
  "thinking-display-updates-2026-08-18",
  "thinking-resumption-2026-07-17",
  "thinking-token-count-2026-05-13",
  "token-counting-2024-11-01",
  "token-efficient-tools-2025-02-19",
  "tool-provenance-2026-10-26",
  "tool-search-tool-2025-10-19",
]);

/** Auto mode's review of each action, in any dated version. It travels with the
 * body's `safeguards`, which is always sent on: held back, a new version would
 * stop every Claude Code in auto mode until this list caught up (its own
 * fallback check ends on 16 February 2027). */
export const REVIEW_BETA = /^dangerous-tool-use-20\d{2}-\d{2}-\d{2}$/;

/** Only a metered fast call may send the preview beta. */
const FAST_BETA = "fast-mode-2026-02-01";

/** Every other beta the Anthropic SDKs name (FOL-509), and what becomes of it
 * here. With ALLOWED_BETAS ("passed") this is the whole list: a beta in an SDK
 * release and in neither fails tests/gateway-betas.test.ts, so it is looked at
 * once instead of being dropped unseen.
 *
 * - `served`: foldrun does this itself, on every model, so nothing is lost
 *   when the header stays here (fast mode goes upstream on a fast call alone,
 *   betasFor).
 * - `refused`: not turned on. Named back to the caller in
 *   `foldrun-dropped-betas`. The call still runs, because Claude Code and the
 *   SDK helpers send betas they do not use; a request that does use one has a
 *   field or a tool that is refused by name.
 *
 * Read from `@anthropic-ai/sdk` 1.23.0 (TypeScript) and `anthropic` 2.25.0
 * (Python), 24 Dec 2026. `node scripts/sdk-betas.mjs <package folder>` lists
 * what a newer release adds. */
export const OTHER_BETAS: Readonly<Record<string, "served" | "refused">> = {
  // foldrun's own server tools, files and batches.
  "advisor-tool-2026-03-01": "served",
  "code-execution-2025-05-22": "served",
  "files-api-2025-04-14": "served",
  "mcp-client-2025-11-20": "served",
  "mcp-client-2026-09-15": "served",
  "mcp-client-2026-11-21": "served",
  "message-batches-2024-09-24": "served",
  [FAST_BETA]: "served",
  // The login's own header: the platform adds it when it uses a login.
  "oauth-2025-04-20": "served",
  // Changes an answer; not opened (each needs its price and its meter first).
  "compact-2026-01-12": "refused",
  "compact-2026-09-04": "refused",
  "computer-use-2024-10-22": "refused",
  "dev-full-thinking-2025-05-14": "refused",
  "mcp-client-2025-04-04": "refused",
  "message-threads-2026-08-12": "refused",
  "mid-conversation-output-config-2026-07-01": "refused",
  "model-context-window-exceeded-2025-08-26": "refused",
  "output-128k-2025-02-19": "refused",
  "output-300k-2026-03-24": "refused",
  "resumption-2026-10-08": "refused",
  "structured-outputs-2025-11-13": "refused",
  "thinking-display-titles-2026-12-01": "refused",
  // Spends or keeps state on the provider's account.
  "fallback-credit-2026-06-01": "refused",
  "fallback-credit-2026-07-01": "refused",
  "server-side-fallback-2026-06-01": "refused",
  "server-side-fallback-2026-07-01": "refused",
  // Managed Agents and what belongs to them.
  "agent-memory-2026-07-22": "refused",
  "dreaming-2026-04-21": "refused",
  "skills-2025-10-02": "refused", // container.skills; the Skills API needs no beta here
  "managed-agents-2026-04-01": "refused",
  "mcp-tunnels-2026-06-22": "refused",
  // Anthropic's own organisation: admin, billing, identity, the Claude apps.
  "admin-ip-allowlist-2026-10-22": "refused",
  "admin-user-sign-out-2026-10-08": "refused",
  "analytics-usage-cost-2026-08-24": "refused",
  "ce-claude-code-managed-settings-2026-10-06": "refused",
  "ce-connectors-2026-09-16": "refused",
  "ce-plugins-2026-09-01": "refused",
  "ce-project-tags-2026-10-09": "refused",
  "efs-2026-10-01": "refused",
  "experimental-claude-tag-2026-10-21": "refused",
  "google-managed-data-controls-2026-09-01": "refused",
  "oidc-federation-2026-04-01": "refused",
  "platform-efs-attestation-2026-11-05": "refused",
  "spend-limit-reads-2026-09-26": "refused",
  "telemetry-destinations-2026-08-11": "refused",
  "user-profiles-2026-03-24": "refused",
  "user-profiles-2026-08-18": "refused",
  "user-profiles-2026-09-04": "refused",
  "user-profiles-billing-2026-10-01": "refused",
  "webhooks-2026-10-07": "refused",
};

/** The betas a caller asked for that are not turned on here, for its
 * `foldrun-dropped-betas` header: names from the list above only, so nothing a
 * caller wrote comes back to it. A name in neither list is counted in the log
 * (logDroppedBetas). */
export function droppedBetaNames(incoming: IncomingHttpHeaders): string[] {
  return betasFor(incoming).dropped.filter((b) => Object.hasOwn(OTHER_BETAS, b) && OTHER_BETAS[b] === "refused").sort();
}

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? v.join(",") : v ?? "");

/** A caller's beta list read against ALLOWED_BETAS: what goes upstream, and
 * what was asked for and left out (names only, for the drop log). What is kept
 * is emitted in a fixed canonical order — this list's order, then the fast beta
 * — never the caller's order (owner, 20 Dec 2026): the order a client sends its
 * betas in is a fingerprint, so every request upstream orders the same betas
 * the same way. Which betas are kept still follows what the caller asked for
 * (a feature only works when its beta is sent), so this changes no behaviour. */
export function betasFor(incoming: IncomingHttpHeaders, fastMode = false): { kept: string[]; dropped: string[] } {
  const asked = [...new Set(one(incoming["anthropic-beta"]).split(",").map((b) => b.trim().toLowerCase()).filter(Boolean))];
  const allowed = (b: string) => ALLOWED_BETAS.has(b) || REVIEW_BETA.test(b) || (fastMode && b === FAST_BETA);
  const askedAllowed = new Set(asked.filter(allowed));
  const kept = [...ALLOWED_BETAS].filter((b) => askedAllowed.has(b));
  kept.push(...[...askedAllowed].filter((b) => REVIEW_BETA.test(b) && !ALLOWED_BETAS.has(b)).sort());
  if (fastMode && askedAllowed.has(FAST_BETA)) kept.push(FAST_BETA);
  return { kept, dropped: asked.filter((b) => !allowed(b)).map((b) => b.slice(0, 80)) };
}

/** The headers of a call to a model provider, every one set here: the
 * credentials the platform chose, its own user agent, and for a provider
 * that speaks the Anthropic format (said by the provider, never by the
 * caller's headers) the platform's API version and the allowed betas.
 * Content type and accept are the platform's values, picked by what the call
 * is (a body, a stream). No header a caller sent is copied. */
export function modelRequestHeaders(incoming: IncomingHttpHeaders, credentials: Record<string, string> = {}, format: "anthropic" | "other" = "anthropic", fastMode = false): Record<string, string> {
  // A credential map carries credentials only: any version, beta, user agent,
  // content type or accept in it is dropped whatever its case (Codex).
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(credentials)) if (!/^(anthropic-version|anthropic-beta|user-agent|content-type|accept)$/i.test(k)) out[k.toLowerCase()] = v;
  out["user-agent"] = GATEWAY_USER_AGENT;
  if (incoming["content-type"]) out["content-type"] = "application/json";
  const accept = one(incoming.accept).toLowerCase();
  if (accept) out.accept = accept.includes("text/event-stream") ? "text/event-stream" : "application/json";
  if (format === "anthropic") {
    Object.assign(out, ANTHROPIC_SDK_HEADERS);
    out.accept ??= "application/json";
    out["anthropic-version"] = ANTHROPIC_VERSION;
    const { kept } = betasFor(incoming, fastMode);
    if (kept.length) out["anthropic-beta"] = kept.join(",");
  }
  return out;
}

/** Set immediately before dispatch, when the gateway knows the attempt number. */
export function setAnthropicAttemptHeaders(headers: Record<string, string>, timeoutSeconds: number, retryCount: number): void {
  headers["x-stainless-timeout"] = String(timeoutSeconds);
  headers["x-stainless-retry-count"] = String(retryCount);
}

/** Account/customer attribution stays in the proxy's own records. No caller
 * metadata or replacement account identifier is sent to the model provider. */
export function modelRequestIdentity(body: Buffer | null): Buffer | null {
  if (!body) return body;
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return body;
    parsed = value as Record<string, unknown>;
  } catch {
    return body;
  }
  // Never carry caller-supplied tracking tags, user/device composites or
  // cache identifiers upstream, and never replace them with tenant ids.
  delete parsed.metadata;
  delete parsed.user;
  delete parsed.safety_identifier;
  delete parsed.prompt_cache_key;
  return Buffer.from(JSON.stringify(parsed));
}

/** A provider's beta identifier: a lowercase name ending in a date, the
 * shape every Anthropic beta has (`files-api-2025-04-14`,
 * `claude-code-20250219`). Only these are logged by name. */
const BETA_SHAPE = /^[a-z][a-z0-9-]{1,60}-20\d{2}-?\d{2}-?\d{2}$/;

/** Log the betas a caller asked for that were not sent on (FOL-337), so a new
 * one Claude Code starts sending is seen and reviewed: each beta-shaped name
 * by name, the rest only counted, never as text (a caller's header is not
 * written to the operator log). The login beta is the platform's own and
 * not a drop. */
export function logDroppedBetas(incoming: IncomingHttpHeaders, tenant: string | undefined, surface: "gateway" | "egress", fastMode = false): void {
  const dropped = betasFor(incoming, fastMode).dropped.filter((b) => b !== "oauth-2025-04-20");
  if (!dropped.length) return;
  const named = dropped.filter((b) => BETA_SHAPE.test(b));
  for (const beta of named.slice(0, 20)) opsLog("info", "gateway.beta_dropped", { surface, tenant, beta });
  const other = dropped.length - Math.min(named.length, 20);
  if (other > 0) opsLog("info", "gateway.beta_dropped", { surface, tenant, count: other, reason: "unnamed" });
}

/** What a dropped beta brings into the body (FOL-603). A caller that asks for
 * a beta the gateway leaves out also sends the request parts that beta
 * defines; sent on, they are a 400 from us (an unpriced field, a server tool
 * we do not run). Where the part is optional, it is dropped with the beta so
 * the caller carries on as it would without the feature: fast mode's
 * `speed: "fast"` (Claude Code 2.1.332, 30 Nov 2026). Claude Code's /advisor
 * tool (`advisor_*`) is no longer dropped: foldrun runs it (server-tools.ts,
 * owner 16 Dec 2026); its beta still never goes upstream. Matched by the beta's name without its date, so
 * the next dated version is dropped the same way.
 * Messages keeps fast speed for pricing even when the beta date is unknown.
 *
 * Not here on purpose: auto mode's `safeguards`, which asks Claude to check
 * each action. Dropped silently, the client would take the answer as checked
 * (Codex review). To Claude it is sent on with its beta and the verdict
 * (`safeguard_results`) comes back; for any other model it is refused. */
const BETA_PARTS: readonly { family: RegExp; fields?: readonly string[]; tool?: RegExp; label: string }[] = [
  { family: /^fast-mode-/, fields: ["speed"], label: "speed" },
];

export interface DroppedPart {
  kind: "tool" | "field";
  /** Our word for it (the table's label), never the caller's text. */
  part: string;
}

/** The body with the optional parts of every dropped beta taken out, and what
 * was taken (for gateway.tool_dropped / gateway.field_dropped). The body
 * comes back as it came when nothing is dropped, so a cached prefix stays
 * byte-stable for a caller that never asks for these betas. */
export function withoutDroppedBetaParts(incoming: IncomingHttpHeaders, body: Buffer | null, messages = false): { body: Buffer | null; dropped: DroppedPart[] } {
  if (!body?.length) return { body, dropped: [] };
  const asked = betasFor(incoming).dropped;
  const rules = BETA_PARTS.filter((r) => asked.some((b) => r.family.test(b)));
  if (!rules.length) return { body, dropped: [] };
  let json: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(body.toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) return { body, dropped: [] };
    json = v as Record<string, unknown>;
  } catch {
    return { body, dropped: [] };
  }
  const dropped: DroppedPart[] = [];
  for (const r of rules) {
    for (const f of r.fields ?? []) {
      if (messages && f === "speed" && json.speed === "fast") continue;
      if (f in json) {
        delete json[f];
        dropped.push({ kind: "field", part: r.label });
      }
    }
    if (r.tool && Array.isArray(json.tools)) {
      const kept = (json.tools as unknown[]).filter((t) => {
        const type = t && typeof t === "object" ? (t as Record<string, unknown>).type : undefined;
        return typeof type !== "string" || !r.tool!.test(type);
      });
      if (kept.length === json.tools.length) continue;
      if (kept.length) json.tools = kept;
      else delete json.tools;
      dropped.push({ kind: "tool", part: r.label });
    }
  }
  if (!dropped.length) return { body, dropped: [] };
  // A body nested past what stringify can write is left as it came: the
  // checks after this answer it as they always have (Codex review).
  try {
    return { body: Buffer.from(JSON.stringify(json)), dropped };
  } catch {
    return { body, dropped: [] };
  }
}

/** One line per part taken out (names from the table, never the caller's). */
export function logDroppedParts(dropped: readonly DroppedPart[], tenant: string | undefined, surface: "gateway" | "egress"): void {
  // Each event name a literal (tests/log-guard.test.ts).
  for (const d of dropped) {
    if (d.kind === "tool") opsLog("info", "gateway.tool_dropped", { surface, tenant, kind: d.part });
    else opsLog("info", "gateway.field_dropped", { surface, tenant, kind: d.part });
  }
}
