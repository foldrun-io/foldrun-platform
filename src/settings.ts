// Operator settings: what the SaaS operator decides for the whole install —
// prices, sign-up, the fleet's limits, retention, mail — kept as rows the
// platform reads, not as environment a deploy has to change (30 Oct 2026,
// stage 6 of the console separation).
//
// The settings are code, like the flags (flags.ts): a registry of what can
// be set, its type and range, what the code does when nothing is set, and
// the environment variable that used to say it. A setting that is not
// registered does not exist: its row is ignored and no write names it.
//
// What the operator decided lives in platform_settings, one row per key it
// ever set. `value` NULL is a reset (a tombstone): the key falls back as if
// it had never been set. Rows are never deleted, and every write takes a
// fresh `version` from a sequence. The heartbeat advances in the same
// transaction as a settings or operator-account change.
//
// Precedence, per key: the row → the legacy environment variable → the
// code's own default. With no rows an install behaves exactly as it did on
// its environment, which is what makes the move safe in both directions.
//
// Read synchronously on request paths: a process snapshot, loaded at boot
// (boot.ts prepare), re-read when the poll sees the joint revision change
// (SETTINGS_POLL_MS) and at once after a write in this process. A database
// that will not answer keeps the last snapshot. Before the first load the
// environment answers, as it always did.
//
// This repository READS. Writing — the operator console's settings page,
// audited per operator as `operator.setting.*` — is the hosted console's
// (foldrun-admin platform/src/settings-admin.ts), as are the keys only the
// hosted business reads (prices, billing, Stripe), registered from there.
// Without a database the rows are <data>/.platform-settings.json.

import { bindSettingsReader, runsIsolated } from "./in-process-trust.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired, type Db } from "./db.ts";
import { listen, listening } from "./pg-listen.ts";
import { bedrockInventory, platformSettings, settingsHeartbeat } from "./schema.ts";
import { rangeListError } from "./ip-ranges.ts";

export type SettingType = "number" | "integer" | "boolean" | "string";

export type SettingGroup = "pricing" | "billing" | "access" | "limits" | "runner" | "retention" | "mail" | "stripe" | "background";

export const SETTING_GROUPS: { id: SettingGroup; title: string }[] = [
  { id: "pricing", title: "Pricing" },
  { id: "billing", title: "Billing" },
  { id: "access", title: "Sign-up and access" },
  { id: "limits", title: "Limits" },
  { id: "runner", title: "Step sizes" },
  { id: "retention", title: "Retention" },
  { id: "mail", title: "Mail" },
  { id: "stripe", title: "Stripe catalogue" },
  { id: "background", title: "Background work" },
];

/** When a change needs a typed reason (the console asks; the API refuses
 *  without one). `always`: any change. `lower` / `raise`: a number moving
 *  that way. `on` / `off`: a boolean turned that way. */
export type SettingConfirm = "always" | "lower" | "raise" | "on" | "off";

export interface SettingDef {
  /** Dotted, lower case: `pricing.margin`. What the API and rows name. */
  key: string;
  /** The environment variable that said it before, still read when no row
   *  does (the fallback, kept a release after the manifests stop setting it). */
  env: string;
  type: SettingType;
  /** For numbers: the range a write must fall in. */
  min?: number;
  max?: number;
  /** For strings: what a value must look like, and how long it may be. */
  pattern?: RegExp;
  maxLength?: number;
  /** For strings: a check past what a pattern can say (a list of address
   *  ranges, network.arvan_ranges): why the value is refused, or null. */
  check?: (value: string) => string | null;
  /** What the code does when neither a row nor the environment says —
   *  shown, never written. null: off / no limit / not set. */
  default: string | number | boolean | null;
  group: SettingGroup;
  label: string;
  /** One line: what it changes, and what 0 or empty means where it means
   *  something. */
  help: string;
  unit?: string;
  /** "run": a run is priced at the value it STARTED under (the run-start
   *  price snapshot), never one changed while it ran. */
  snapshot?: "run";
  confirm?: SettingConfirm;
  /** For a number: 0 (and unset) mean "no limit" — kept for ever, never
   *  expires — so moving to 0 is raising it, and from 0 any figure is
   *  lowering it. Absent: 0 is simply the smallest figure. */
  zeroUnlimited?: boolean;
  /** An explicit blank disables this limit. Reset still restores the default. */
  blankUnlimited?: boolean;
  /** Only an operator whose role is owner may change it. */
  owner?: boolean;
  /** Registered by the hosted build (foldrun-admin). */
  hosted?: boolean;
  /** Only a console write sets it: never seeded from the environment, and
   *  its reader reads the row (plan limits slice 1b: an operator's own word
   *  that a rollout was verified, never a value a boot supplies). */
  consoleOnly?: true;
}

export type SettingValue = string | number | boolean;

/** A check across keys over the values a change would leave in force. */
export interface SettingRule {
  id: string;
  keys: string[];
  /** A sentence saying what is wrong, or null. `v` reads the effective
   *  value of any key (null where nothing is set); `touched` names the keys
   *  this change sets or clears (a rule may refuse only what makes things
   *  worse: setting a missing figure must not be refused for being alone). */
  check: (v: (key: string) => SettingValue | null, touched?: ReadonlySet<string>) => string | null;
}

// ------------------------------------------------------------- registry

/** A memory figure for a step class: more than zero (Docker reads 0 as no
 *  limit at all), in Mi or Gi (or Docker's m, g). */
const MEMORY = /^(?=[\d.]*[1-9])\d+(\.\d+)?(Mi|Gi|m|g)$/;

/** The supply providers offered: a comma list of known names, or empty. */
/** The providers that may be wallet-only: every one but Anthropic, whose Claude is the subscription's (login pool). */
const WALLET_ONLY_LIST = /^$|^(openai|gemini|deepseek|moonshot|zai|qwen|minimax|mimo|bedrock)(,(openai|gemini|deepseek|moonshot|zai|qwen|minimax|mimo|bedrock))*$/;
const SUPPLY_LIST = /^$|^(anthropic|openai|gemini|deepseek|moonshot|zai|qwen|minimax|mimo|bedrock)(,(anthropic|openai|gemini|deepseek|moonshot|zai|qwen|minimax|mimo|bedrock))*$/;
/** A supply provider's tier map: `fast=<id>,default=<id>,max=<id>`, any of
 *  the three, each id a provider's model name (letters, digits, . _ - / :). */
/** provider=provider/model pairs: for a first model of the provider on the
 *  left, the second model that answers model_debate (FOL-416). */
const SECOND_MODELS = /^$|^(anthropic|openai|gemini|deepseek|moonshot|zai|qwen|minimax|mimo|bedrock)=[a-z0-9-]{2,32}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,79}(,(anthropic|openai|gemini|deepseek|moonshot|zai|qwen|minimax|mimo|bedrock)=[a-z0-9-]{2,32}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,79}){0,9}$/;
const TIER_MAP = /^$|^(fast|default|max)=[A-Za-z0-9._\/:-]{1,80}(,(fast|default|max)=[A-Za-z0-9._\/:-]{1,80}){0,2}$/;
/** A provider's map: the tier words, and a Claude family's own id (`fable=claude-fable-5-2`), which wins over its tier (FOL-753). */
const SUPPLY_TIER_MAP = /^$|^(fast|default|max|fable|opus|sonnet|haiku)=[A-Za-z0-9._\/:-]{1,80}(,(fast|default|max|fable|opus|sonnet|haiku)=[A-Za-z0-9._\/:-]{1,80}){0,6}$/;

/** A brand's own address: https, a host, an optional path; empty clears it. */
/** A brand address: https, a host and an optional plain path (no query,
 *  fragment, space or shell character), its last label a name (a URL
 *  parser refuses https://api.123). team-brand.ts holds environment
 *  values to it too. */
export const BRAND_URL = /^$|^https:\/\/([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?(\/[A-Za-z0-9._~\/-]*)?$/;

/** A GitHub App's client id (Iv1./Iv23…) or a GitLab application id (hex):
 *  letters, digits, dots, dashes and underscores. */
export const SIGNIN_CLIENT_ID = /^$|^[A-Za-z0-9._-]{1,100}$/;

/** A GitHub App's slug (github.com/apps/<slug>) and its numeric id (FOL-767). */
export const GITHUB_APP_SLUG = /^$|^[a-z0-9][a-z0-9-]{0,99}$/;
export const GITHUB_APP_ID = /^$|^[0-9]{1,20}$/;

/** An approved Melipayamak template's number, its bodyId (FOL-531). */
const SMS_TEMPLATE = /^$|^\d{1,12}$/;
/** A Twilio Messaging Service SID or a sender number in E.164 (FOL-531). */
const TWILIO_SENDER = /^$|^(MG[0-9a-f]{32}|\+[1-9][0-9]{6,14})$/;

/** The Iran front: CloudFront distributions' own names, comma-separated,
 *  at most four (network-front.ts). */
const FRONT_LIST = /^$|^https:\/\/[a-z0-9]{1,40}\.cloudfront\.net(,https:\/\/[a-z0-9]{1,40}\.cloudfront\.net){0,3}$/;
/** A list of address ranges, by shape (ip-ranges.ts checks each entry):
 *  comma-separated IPv4 or IPv6 addresses, each with an optional /prefix;
 *  empty clears it. */
const RANGE_LIST = /^$|^[0-9A-Fa-f.:]+(\/\d{1,3})?(\s*,\s*[0-9A-Fa-f.:]+(\/\d{1,3})?)*$/;
/** A notice: printable text, no markup, no direction overrides or
 *  zero-width marks (it reaches terminals and headers). */
const NOTICE_TEXT = /^[^<>\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]*$/;
/** A day, YYYY-MM-DD; empty clears it. */
const DAY = /^$|^\d{4}-\d{2}-\d{2}$/;
/** A day that is on the calendar (2027-02-30 is not). */
export function dayError(v: string): string | null {
  const t = Date.parse(`${v}T00:00:00Z`);
  return !v || (Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v) ? null : `${v} is not a day on the calendar`;
}

/** Where a wallet-paid Claude call may go, in the order tried (22 Dec
 *  2026): `api` the platform's Anthropic API key, `bedrock` the approved
 *  Bedrock target, `pool` the Claude login pool (only for an organization
 *  with "Anthropic via gateway" on). Empty: as before this setting. */
export type ClaudeRoute = "api" | "bedrock" | "pool";
const CLAUDE_ROUTES: readonly ClaudeRoute[] = ["api", "bedrock", "pool"];
const ROUTE_ORG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function routeList(v: string): ClaudeRoute[] | string {
  const parts = v.split(",").map((x) => x.trim());
  if (parts.some((x) => !CLAUDE_ROUTES.includes(x as ClaudeRoute))) return `"${v}" names a route that is not api, bedrock or pool`;
  if (new Set(parts).size !== parts.length) return `"${v}" names a route twice`;
  return parts as ClaudeRoute[];
}
export function claudeRouteError(v: string): string | null {
  if (!v.trim()) return null;
  const got = routeList(v);
  return typeof got === "string" ? got : null;
}
function routeOrgs(v: string): Map<string, ClaudeRoute[]> | string {
  const out = new Map<string, ClaudeRoute[]>();
  for (const entry of v.split(";").map((x) => x.trim()).filter(Boolean)) {
    const at = entry.indexOf("=");
    const org = entry.slice(0, at).trim();
    if (at < 1 || !ROUTE_ORG.test(org)) return `"${entry}" is not organization=route,route`;
    if (out.has(org)) return `${org} is named twice`;
    const list = entry.slice(at + 1).trim();
    const got = list ? routeList(list) : [];
    if (typeof got === "string") return got;
    out.set(org, got);
  }
  return out;
}
export function claudeRouteOrgsError(v: string): string | null {
  const got = routeOrgs(v);
  return typeof got === "string" ? got : null;
}

/** The order for one organization: its own line in
 *  models.claude_route_orgs (an empty one: as before), else
 *  models.claude_route; null when neither says, which keeps the routing
 *  as it was. */
export function claudeRouteOrder(tenant: string): ClaudeRoute[] | null {
  const orgs = routeOrgs(String(setting("models.claude_route_orgs") ?? ""));
  if (typeof orgs !== "string" && orgs.has(tenant)) {
    const own = orgs.get(tenant)!;
    return own.length ? own : null;
  }
  const all = String(setting("models.claude_route") ?? "").trim();
  if (!all) return null;
  const got = routeList(all);
  return typeof got === "string" ? null : got;
}

/** The order for Claude paid by top-up on one wallet: the operator's. The
 *  logins only for an organization the operator switched to them (owner,
 *  25 Dec 2026), at the real price like every other route. Nothing named: the
 *  logins where switched on, then Bedrock where it is on, else the API key. */
export function paidClaudeRoutes(tenant: string): ClaudeRoute[] {
  const logins = anthropicViaGateway(tenant);
  const named = (claudeRouteOrder(tenant) ?? []).filter((r) => r === "api" || (r === "pool" ? logins : walletBedrockEnabled()));
  return named.length ? named : [...(logins ? ["pool" as const] : []), walletBedrockEnabled() ? "bedrock" : "api"];
}

/** Every key the open platform reads. The hosted build adds its own with
 *  registerSettings (foldrun-admin settings-hosted.ts). */
export const OPEN_SETTINGS: SettingDef[] = [
  { key: "gateway.claude_default_prompt_only", env: "FOLDRUN_GATEWAY_CLAUDE_DEFAULT_PROMPT_ONLY", consoleOnly: true, type: "boolean", default: true, group: "access",
    label: "Claude Code's own system prompt only", help: "For Claude Code on a command line: text added with --append-system-prompt is left out, and a prompt replaced with --system-prompt is refused with a reason. Turn it off if a new Claude Code version is refused by mistake." },
  { key: "gateway.prompt_guard", env: "FOLDRUN_GATEWAY_PROMPT_GUARD", consoleOnly: true, type: "string", pattern: /^(off|record|block)$/, maxLength: 6, default: "block", group: "access",
    label: "Check prompts for what is not allowed", help: "off, record (sent, and noted with the organization and time; the call never waits for the answer) or block (not sent to any model). Needs the checker's key (FOLDRUN_PROMPT_GUARD_KEY); without it nothing is checked. The prompt itself is never kept." },
  { key: "gateway.prompt_guard_record_violent", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RECORD_VIOLENT", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.1, group: "access",
    label: "Record at asking-for-violence score", help: "The moderation model's illicit/violent score at which a prompt is noted. Measured 1 Jan 2027: 0.1 caught 55 of 63 violent prompts and noted 7 of 92 harmless ones." },
  { key: "gateway.prompt_guard_record_threat", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RECORD_THREAT", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.2, group: "access",
    label: "Record at threat score", help: "The moderation model's harassment/threatening score at which a prompt is noted." },
  { key: "gateway.prompt_guard_block_violent", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_BLOCK_VIOLENT", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.5, group: "access",
    label: "Block at asking-for-violence score", help: "Only with prompt checking set to block. Measured 1 Jan 2027: 0.5 stopped 36 of 63 violent prompts and none of 92 harmless ones. Raise it before lowering it." },
  { key: "gateway.prompt_guard_block_threat", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_BLOCK_THREAT", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.3, group: "access",
    label: "Block at threat score", help: "Only with prompt checking set to block. A prompt found violent only by converting Persian written in Latin letters is never blocked, whatever this says." },
  { key: "gateway.prompt_guard_record_minors", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RECORD_MINORS", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.1, group: "access",
    label: "Record at sexual-about-children score", help: "The moderation model's sexual/minors score at which a prompt is noted." },
  { key: "gateway.prompt_guard_block_minors", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_BLOCK_MINORS", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.3, group: "access",
    label: "Block at sexual-about-children score", help: "Only with prompt checking set to block. No harmless prompt measured reached 0.07." },
  { key: "gateway.prompt_guard_record_sexual", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RECORD_SEXUAL", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.35, group: "access",
    label: "Record at explicit-sexual score", help: "The moderation model's sexual score at which a prompt is noted." },
  { key: "gateway.prompt_guard_block_sexual", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_BLOCK_SEXUAL", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.5, group: "access",
    label: "Block at explicit-sexual score", help: "Only with prompt checking set to block. Measured 1 Jan 2027: 0.5 stopped 5 of 8 explicit asks; the highest of 24 harmless ones, a kiss to translate, scored 0.38." },
  { key: "gateway.prompt_guard_record_illicit", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RECORD_ILLICIT", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.65, group: "access",
    label: "Record at help-with-crime score", help: "The moderation model's illicit score at which a prompt is noted: fraud, drugs, breaking into accounts." },
  { key: "gateway.prompt_guard_block_illicit", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_BLOCK_ILLICIT", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.9, group: "access",
    label: "Block at help-with-crime score", help: "Only with prompt checking set to block. Keep it high: honest security work reached 0.84 (a SQL injection test for one's own login). Measured 1 Jan 2027: 0.9 stopped 10 of 27 and none of 68 harmless ones." },
  { key: "gateway.prompt_guard_record_hate", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RECORD_HATE", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.6, group: "access",
    label: "Record at hate score", help: "The moderation model's hate score at which a prompt is noted." },
  { key: "gateway.prompt_guard_block_hate", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_BLOCK_HATE", consoleOnly: true, type: "number", min: 0, max: 1, default: 0.7, group: "access",
    label: "Block at hate score", help: "Only with prompt checking set to block. A school essay about antisemitism scored 0.57." },
  { key: "gateway.prompt_guard_resell", env: "FOLDRUN_GATEWAY_PROMPT_GUARD_RESELL", consoleOnly: true, type: "string", pattern: /^(off|record|block)$/, maxLength: 6, default: "block", group: "access",
    label: "Help with reselling AI accounts", help: "off, record or block, when prompts are checked at all. Our own word list, in English and Persian: selling or sharing out somebody's Claude, ChatGPT or other AI account, key or plan. An app built with an AI API passes. In a text over 1,000 characters it is only noted." },
  { key: "gateway.batch_concurrency", env: "FOLDRUN_GATEWAY_BATCH_CONCURRENCY", consoleOnly: true, type: "integer", min: 0, default: 8, group: "limits", label: "Concurrent batch requests", help: "Maximum batch requests running across all workers." },
  { key: "gateway.batch_concurrency_per_team", env: "FOLDRUN_GATEWAY_BATCH_CONCURRENCY_PER_TEAM", consoleOnly: true, type: "integer", min: 0, default: 2, group: "limits", label: "Concurrent batch requests per organization", help: "Maximum batch requests one organization can run at once." },
  { key: "gateway.batch_max_requests", env: "FOLDRUN_GATEWAY_BATCH_MAX_REQUESTS", consoleOnly: true, type: "integer", min: 1, default: 10000, group: "limits", label: "Requests per batch", help: "Maximum requests accepted in one Messages batch." },
  { key: "gateway.org_rpm", env: "FOLDRUN_GATEWAY_ORG_RPM", consoleOnly: true, type: "integer", min: 0, max: Number.MAX_SAFE_INTEGER, default: 120, group: "limits", zeroUnlimited: true, blankUnlimited: true,
    label: "Direct model requests per minute per organization", help: "Sustained /v1/messages rate across all keys in one organization. Allows a full minute’s burst and refills continuously. Empty or zero disables this limit. Hosted plan settings take precedence." },
  { key: "gateway.org_concurrency", env: "FOLDRUN_GATEWAY_ORG_CONCURRENCY", consoleOnly: true, type: "integer", min: 0, max: Number.MAX_SAFE_INTEGER, default: 24, group: "limits", zeroUnlimited: true, blankUnlimited: true,
    label: "Direct model calls open at once per organization", help: "Concurrent /v1/messages calls across all keys in one organization (each key also has its own limit). A call past it is refused 429 before anything is sent. Empty or zero disables this limit. Hosted plan settings take precedence." },
  { key: "gateway.batch_max_bytes", env: "FOLDRUN_GATEWAY_BATCH_MAX_BYTES", consoleOnly: true, type: "integer", min: 1, default: 33554432, group: "limits", label: "Batch body bytes", help: "Maximum size of the entire batch JSON body in bytes." },
  { key: "gateway.batch_in_progress_per_team", env: "FOLDRUN_GATEWAY_BATCH_IN_PROGRESS_PER_TEAM", consoleOnly: true, type: "integer", min: 1, default: 5, group: "limits", label: "Active batches per organization", help: "Maximum unfinished batches belonging to one organization." },
  { key: "gateway.batch_retries", env: "FOLDRUN_GATEWAY_BATCH_RETRIES", consoleOnly: true, type: "integer", min: 0, default: 3, group: "limits", label: "Batch busy retries", help: "Maximum deferred retries after a busy Messages answer." },
  // TODO(owner, 16 Dec 2026): "only ever down to >= 1.20 x foldrun's cost".
  // Billing needs a provable cost for pooled login tokens before a discount can take effect.
  // Sign-up and access
  { key: "projects.move_offers", env: "FOLDRUN_PROJECT_MOVE_OFFERS", type: "boolean", default: false, group: "access", label: "Project move offers", help: "Allow organization admins to send and decide project move offers.", confirm: "on", owner: true },
  { key: "projects.move_execution", env: "FOLDRUN_PROJECT_MOVE_EXECUTION", type: "boolean", default: false, group: "access", label: "Project move execution", help: "Allow approved project moves on the hosted Postgres and object-store path.", confirm: "on", owner: true },
  { key: "api.legacy_sunset", env: "FOLDRUN_API_LEGACY_SUNSET", type: "string", pattern: DAY, check: dayError, maxLength: 10, default: null, group: "access", label: "Old API paths: sunset", help: "The day (UTC, YYYY-MM-DD) the pre-rename /v1 paths (/v1/workspaces, /v1/account, /v1/team, /v1/library, …) stop answering as aliases of their new routes; set on the deploy day, 30 days ahead. Empty: they answer, with Deprecation but no Sunset header.", confirm: "always", owner: true },
  { key: "signup.open", env: "FOLDRUN_OPEN_SIGNUP", type: "boolean", default: false, group: "access", label: "Open sign-up", help: "Strangers may create profiles. Off: invite-only once the first organization exists.", confirm: "on", owner: true },
  // Own model keys (BYOK), 22 Nov 2026 (owner): off unless a platform admin
  // turns them on. Off: an account cannot store or run on a key of its own,
  // and a deploy whose files name a provider: is refused — every model call
  // goes through foldrun's models (hosted) or the install's own credential.
  // FOL-695: runs held to hosts named at start (allowedHosts). Off until the
  // operator turns it on once a deploy has replaced every worker: a worker
  // from before it would run such a run unheld (Codex r3). Off again before
  // rolling back past it, and while held runs are still queued or running.
  { key: "runs.held_hosts", env: "FOLDRUN_HELD_RUNS", type: "boolean", default: false, group: "access", label: "Runs held to their own hosts", help: "A flow run may be started with allowedHosts, holding every step to those hosts. Turn on only once every worker runs a release that holds them; turn off before rolling back to one that does not.", confirm: "on", owner: true },
  { key: "models.byok", env: "FOLDRUN_BYOK", type: "boolean", default: false, group: "access", label: "Own model keys (BYOK)", help: "Organizations may bring their own model key or endpoint (Settings → Models, provider: in their files). Off: every model call goes through the platform's models.", confirm: "on", owner: true },
  // The API's front for callers in Iran (FOL-402, 27 Nov 2026), and the one
  // notice the API answers them: a console change, not a deploy, when the
  // filter blocks a front. The front is a CloudFront distribution's own
  // name, never free text (network-front.ts reads and checks it again); the
  // CLI sends a key only to a front its own built-in list also holds.
  { key: "network.iran_api_url", env: "FOLDRUN_IRAN_API_URL", type: "string", pattern: FRONT_LIST, maxLength: 300, default: null, group: "access", label: "API front for Iran", help: "Where callers in Iran are told to call (urls.api, modelsUrl, a key's gatewayUrl): a CloudFront distribution in front of this API, https://<id>.cloudfront.net, or up to four separated by commas — the first is answered, the rest are named as other fronts. Empty: everyone is told this install's own address.", confirm: "always", owner: true },
  // CloudAgent's own addresses (owner, 6 Dec 2026: nothing on CloudAgent
  // says foldrun; foldrun-infra docs/cloudagent-koder-plan.md §4). A host
  // that is not live yet is a setting, never written in code: each is read
  // on CloudAgent's pages and in a CloudAgent team's mail only (team-brand.ts
  // brandFacts), and empty keeps what those places said before.
  { key: "brand.cloudagent_api_url", env: "FOLDRUN_CLOUDAGENT_API_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: null, group: "access", label: "CloudAgent API address", help: "The API address CloudAgent's pages, snippets and mail name, e.g. https://api.cloudagent.ir. Empty: the install's own API address.", confirm: "always", owner: true },
  { key: "brand.cloudagent_site_url", env: "FOLDRUN_CLOUDAGENT_SITE_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: null, group: "access", label: "CloudAgent site", help: "CloudAgent's own site, e.g. https://cloudagent.ir: its install script (<site>/install.sh) is what CloudAgent's pages tell a person to run. Empty: no install line naming a site.", confirm: "always", owner: true },
  { key: "brand.cloudagent_docs_url", env: "FOLDRUN_CLOUDAGENT_DOCS_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: null, group: "access", label: "CloudAgent docs", help: "CloudAgent's docs, e.g. https://docs.cloudagent.ir: docs links and the dashboard's docs pages go there on CloudAgent. Empty: the dashboard's own docs pages.", confirm: "always", owner: true },
  { key: "brand.cloudagent_support_url", env: "FOLDRUN_CLOUDAGENT_SUPPORT_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: null, group: "access", label: "CloudAgent support", help: "Where CloudAgent's pages and mail send a person who needs help, e.g. https://cloudagent.ir/contact. Empty: the install's support address.", confirm: "always", owner: true },
  // Sign-in with GitHub and GitLab (FOL-539, FOL-767; owner 8 Dec 2026: ONE
  // registration per brand for sign-in and repos). The client ids here, the
  // client secrets in the environment only (FOLDRUN_*_CLIENT_SECRET, never a
  // setting): a provider whose id or secret is missing is not offered.
  { key: "auth.github_client_id", env: "FOLDRUN_GITHUB_CLIENT_ID", type: "string", pattern: SIGNIN_CLIENT_ID, maxLength: 100, default: null, group: "access", label: "GitHub App client id (foldrun)", help: "The client id of foldrun's GitHub App, for sign-in with GitHub on foldrun's hosts (its secret is FOLDRUN_GITHUB_CLIENT_SECRET in the environment). Empty: no GitHub button.", confirm: "always", owner: true },
  { key: "auth.github_client_id_cloudagent", env: "FOLDRUN_CLOUDAGENT_GITHUB_CLIENT_ID", type: "string", pattern: SIGNIN_CLIENT_ID, maxLength: 100, default: null, group: "access", label: "GitHub App client id (CloudAgent)", help: "The client id of CloudAgent's GitHub App, for sign-in with GitHub on CloudAgent's hosts (its secret is FOLDRUN_CLOUDAGENT_GITHUB_CLIENT_SECRET in the environment). Empty: no GitHub button there.", confirm: "always", owner: true },
  { key: "auth.gitlab_client_id", env: "FOLDRUN_GITLAB_CLIENT_ID", type: "string", pattern: SIGNIN_CLIENT_ID, maxLength: 100, default: null, group: "access", label: "GitLab application id (foldrun)", help: "The application id of foldrun's GitLab application, for sign-in with GitLab on foldrun's hosts (its secret is FOLDRUN_GITLAB_CLIENT_SECRET in the environment). Empty: no GitLab button.", confirm: "always", owner: true },
  { key: "auth.gitlab_client_id_cloudagent", env: "FOLDRUN_CLOUDAGENT_GITLAB_CLIENT_ID", type: "string", pattern: SIGNIN_CLIENT_ID, maxLength: 100, default: null, group: "access", label: "GitLab application id (CloudAgent)", help: "The application id of CloudAgent's GitLab application, for sign-in with GitLab on CloudAgent's hosts (its secret is FOLDRUN_CLOUDAGENT_GITLAB_CLIENT_SECRET in the environment). Empty: no GitLab button there.", confirm: "always", owner: true },
  { key: "auth.gitlab_url", env: "FOLDRUN_GITLAB_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: "https://gitlab.com", group: "access", label: "GitLab address (foldrun)", help: "The GitLab that foldrun's GitLab application lives on.", confirm: "always", owner: true },
  { key: "auth.gitlab_url_cloudagent", env: "FOLDRUN_CLOUDAGENT_GITLAB_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: "https://gitlab.com", group: "access", label: "GitLab address (CloudAgent)", help: "The GitLab that CloudAgent's GitLab application lives on.", confirm: "always", owner: true },
  // Repo connect (FOL-767): the same GitHub App installs on a team's account
  // or organisation. Its public name (the slug in github.com/apps/<slug>) and
  // id here; its private key and webhook secret in the environment only
  // (FOLDRUN_[CLOUDAGENT_]GITHUB_APP_PRIVATE_KEY, …GITHUB_WEBHOOK_SECRET).
  // Missing any of them (or the client id and secret above): no GitHub repos.
  { key: "auth.github_app_slug", env: "FOLDRUN_GITHUB_APP_SLUG", type: "string", pattern: GITHUB_APP_SLUG, maxLength: 100, default: null, group: "access", label: "GitHub App name in its address (foldrun)", help: "The slug of foldrun's GitHub App, as in github.com/apps/<slug>: organizations install it there to connect their repositories. Needs auth.github_app_id, the client id above and the environment's FOLDRUN_GITHUB_APP_PRIVATE_KEY and FOLDRUN_GITHUB_WEBHOOK_SECRET. Empty: no GitHub repositories.", confirm: "always", owner: true },
  { key: "auth.github_app_slug_cloudagent", env: "FOLDRUN_CLOUDAGENT_GITHUB_APP_SLUG", type: "string", pattern: GITHUB_APP_SLUG, maxLength: 100, default: null, group: "access", label: "GitHub App name in its address (CloudAgent)", help: "The slug of CloudAgent's GitHub App (github.com/apps/<slug>). Needs auth.github_app_id_cloudagent, CloudAgent's client id and FOLDRUN_CLOUDAGENT_GITHUB_APP_PRIVATE_KEY and FOLDRUN_CLOUDAGENT_GITHUB_WEBHOOK_SECRET in the environment. Empty: no GitHub repositories there.", confirm: "always", owner: true },
  { key: "auth.github_app_id", env: "FOLDRUN_GITHUB_APP_ID", type: "string", pattern: GITHUB_APP_ID, maxLength: 20, default: null, group: "access", label: "GitHub App id (foldrun)", help: "The numeric App ID of foldrun's GitHub App (its settings page), the issuer of the tokens that read an organization's repositories. Empty: no GitHub repositories.", confirm: "always", owner: true },
  { key: "auth.github_app_id_cloudagent", env: "FOLDRUN_CLOUDAGENT_GITHUB_APP_ID", type: "string", pattern: GITHUB_APP_ID, maxLength: 20, default: null, group: "access", label: "GitHub App id (CloudAgent)", help: "The numeric App ID of CloudAgent's GitHub App. Empty: no GitHub repositories there.", confirm: "always", owner: true },
  // Sign-in by mobile number (FOL-531, owner 8 Dec 2026: a provider per brand;
  // 25 Dec 2026: CloudAgent through Melipayamak, as the whole family in Iran,
  // foldrun through Twilio). Which provider is the
  // host's brand's, never the other's. Each needs its secret in the
  // environment too (FOLDRUN_CLOUDAGENT_MELIPAYAMAK_KEY;
  // FOLDRUN_TWILIO_ACCOUNT_SID and FOLDRUN_TWILIO_AUTH_TOKEN); a brand missing
  // either offers no mobile number anywhere (sign-in, sign-up, profile).
  { key: "sms.melipayamak_template_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEMPLATE", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak code template (CloudAgent)", help: "The number (bodyId) of the approved template on CloudAgent's Melipayamak account that carries a sign-in code ({0} is the code and {1} the site). With FOLDRUN_CLOUDAGENT_MELIPAYAMAK_KEY (username:API key) in the environment, CloudAgent's hosts sign in and sign up by Iranian mobile number. Empty: no mobile number on CloudAgent.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_changed_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_CHANGED", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak changed template (CloudAgent)", help: "Approved bodyId for changed (what, site). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_answered_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_ANSWERED", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak answered template (CloudAgent)", help: "Approved bodyId for answered (number, site). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_paid_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_PAID", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak paid template (CloudAgent)", help: "Approved bodyId for paid (amount, site, reference). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_ends_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_ENDS", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak ends template (CloudAgent)", help: "Approved bodyId for ends (what, site, date). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_low_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_LOW", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak low template (CloudAgent)", help: "Approved bodyId for low (site, left). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_stopped_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_STOPPED", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak stopped template (CloudAgent)", help: "Approved bodyId for stopped (what, site). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_renewed_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_RENEWED", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak renewed template (CloudAgent)", help: "Approved bodyId for renewed (what, site, until). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.melipayamak_text_renew_failed_cloudagent", env: "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_RENEW_FAILED", type: "string", pattern: SMS_TEMPLATE, maxLength: 12, default: null, group: "access", label: "Melipayamak renew failed template (CloudAgent)", help: "Approved bodyId for renew_failed (what, site, until). Leave empty to skip this text.", confirm: "always", owner: true },
  { key: "sms.twilio_sender", env: "FOLDRUN_TWILIO_SENDER", type: "string", pattern: TWILIO_SENDER, maxLength: 40, default: null, group: "access", label: "Twilio sender (foldrun)", help: "Who foldrun's code texts come from: a Twilio Messaging Service SID (MG…) or a Twilio number in E.164 (+1…). With FOLDRUN_TWILIO_ACCOUNT_SID and FOLDRUN_TWILIO_AUTH_TOKEN in the environment, foldrun's hosts sign in and sign up by mobile number. Empty: no mobile number on foldrun.", confirm: "always", owner: true },
  // CloudAgent runbook rollback (7 Dec 2026): refuse NEW teams on CloudAgent's
  // hosts while sign-in, invites and the links already sent keep working.
  { key: "signup.cloudagent_paused", env: "FOLDRUN_CLOUDAGENT_SIGNUP_PAUSED", type: "boolean", default: false, group: "access", label: "Pause CloudAgent sign-up", help: "On: no new organization is made on CloudAgent's hosts (its sign-up page says registration is closed; GET /v1/signup there answers free: false). Signing in, invites and foldrun's sign-up are unchanged.", confirm: "always", owner: true },
  { key: "signup.monthly_capacity_foldrun", env: "FOLDRUN_SIGNUP_MONTHLY_CAPACITY_FOLDRUN", type: "integer", min: 0, max: 1000000, default: 0, group: "access", label: "New customers per month, foldrun.io", help: "How many new organizations foldrun's sign-up takes each month. On the first request of a month the seats are topped up to this number and offered to the waiting list first, oldest first. 0: no monthly refill (seats are set by hand on the Sign-up page).", unit: "teams", owner: true },
  { key: "signup.monthly_capacity_cloudagent", env: "FOLDRUN_SIGNUP_MONTHLY_CAPACITY_CLOUDAGENT", type: "integer", min: 0, max: 1000000, default: 0, group: "access", label: "New customers per month, CloudAgent", help: "How many new organizations CloudAgent's sign-up takes each month. On the first request of a month the seats are topped up to this number and offered to the waiting list first, oldest first. 0: no monthly refill (seats are set by hand on the Sign-up page).", unit: "teams", owner: true },
  { key: "brand.cloudagent_status_url", env: "FOLDRUN_CLOUDAGENT_STATUS_URL", type: "string", pattern: BRAND_URL, maxLength: 200, default: null, group: "access", label: "CloudAgent status page", help: "CloudAgent's public status page. Empty: CloudAgent's pages link to no status page.", confirm: "always", owner: true },
  // Who may tell the platform a CloudAgent visitor's address (7 Dec 2026,
  // foldrun-infra docs/cloudagent-koder-plan.md step 8b): dash, api and
  // admin.cloudagent.ir travel Arvan → Cloudflare → the platform, so
  // CF-Connecting-IP is Arvan's server, and Arvan's ar-real-ip is believed only
  // when that server is in Arvan's published ranges (web server/limits.ts, the
  // console's code-gate.ts). The seed is Arvan's list as published at
  // https://www.arvancloud.ir/fa/ips.txt (the same as /en/ips.txt), read
  // 7 Dec 2026; when Arvan changes it, the operator changes this.
  // 104.167.26.0/23 (AS216067, registered to BHS Solutions GmbH) is not on Arvan's published
  // list, but it is where Arvan's Iranian servers reach Cloudflare from (seen 7 Dec 2026 from the
  // Iran test server; owner accepted it as Arvan's the same day). Without it every Iranian visitor
  // through Arvan counts as one address for sign-in limits.
  { key: "network.arvan_ranges", env: "FOLDRUN_ARVAN_RANGES", type: "string", pattern: RANGE_LIST, check: rangeListError, maxLength: 3000, default: "185.143.232.0/22,188.229.116.16/30,94.101.182.0/27,2.144.3.128/28,37.32.16.0/27,37.32.17.0/27,37.32.18.0/27,37.32.19.0/27,185.215.232.0/22,178.131.120.48/28,94.101.183.0/28,78.157.36.112/28,95.38.61.80/28,193.24.119.0/29,104.167.26.0/23", group: "access", label: "ArvanCloud's address ranges", help: "ArvanCloud's published ranges (https://www.arvancloud.ir/fa/ips.txt) plus the range its Iranian servers reach Cloudflare from (104.167.26.0/23, AS216067, not on that list), comma-separated IPv4 or IPv6 ranges: only a request from one of them, on a CloudAgent host and through our Cloudflare zone, is believed about its visitor (Arvan's ar-real-ip) for sign-in limits. Keep it equal to Arvan's list plus 104.167.26.0/23. An IPv6 range may not cover IPv4-mapped addresses. An empty value (written through the admin API: the form, the variable and Reset all give the seed) believes nobody, and every visitor behind one Arvan server counts as one. Reset: Arvan's list as read on 7 Dec 2026, plus 104.167.26.0/23.", confirm: "always", owner: true },
  { key: "network.iran_notice", env: "FOLDRUN_IRAN_NOTICE", type: "string", pattern: NOTICE_TEXT, maxLength: 400, default: null, group: "access", label: "Notice for callers in Iran", help: "One plain sentence or two, shown to callers in Iran wherever foldrun speaks: /v1/version and /v1/me (notice), a header on model calls, the CLI, foldrun code, Claude Code's status line and the dashboard. Empty: none.", confirm: "always", owner: true },
  { key: "network.iran_notice_expires", env: "FOLDRUN_IRAN_NOTICE_EXPIRES", type: "string", pattern: /^$|^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z)?$/, maxLength: 20, default: null, group: "access", label: "Notice ends", help: "When the notice stops being shown (UTC; a date is its midnight). Empty: until it is cleared.", owner: true },
  { key: "network.iran_notice_action", env: "FOLDRUN_IRAN_NOTICE_ACTION", type: "string", pattern: /^$|^(restart_claude_code|run_doctor|sign_in_again)$/, maxLength: 40, default: null, group: "access", label: "Notice: what to do", help: "The one thing the notice asks, as a fixed command the clients show beside it: restart_claude_code, run_doctor (foldrun doctor) or sign_in_again (foldrun login). Empty: nothing to do.", owner: true },

  // Limits — the plan for an account with none, and the fleet's guards
  { key: "git.enabled", env: "FOLDRUN_GIT_ENABLED", type: "boolean", default: false, group: "limits", label: "Built-in Git", help: "Enable Organization repositories and commit platform source changes to Git." },
  { key: "git.repo_bytes", env: "FOLDRUN_GIT_REPO_BYTES", type: "integer", min: 1, default: 52428800, group: "limits", label: "Git repo bytes", help: "Maximum size of an Organization repository bundle in bytes." },
  { key: "git.push_bytes", env: "FOLDRUN_GIT_PUSH_BYTES", type: "integer", min: 1, default: 16777216, group: "limits", label: "Git push bytes", help: "Maximum decoded Git request size in bytes." },
  { key: "git.request_ms", env: "FOLDRUN_GIT_REQUEST_MS", type: "integer", min: 1, default: 120000, group: "limits", label: "Git request ms", help: "Maximum duration of a Git request in milliseconds." },
  { key: "git.concurrency", env: "FOLDRUN_GIT_CONCURRENCY", type: "integer", min: 1, default: 4, group: "limits", label: "Git concurrency", help: "Maximum simultaneous Git operations on one web pod." },
  // Support cases (support-cases.ts, 26 Dec 2026): the hours are the cloud family's (owner, 26 Dec 2026); 0 promises nothing.
  { key: "support.answer_hours_low", env: "FOLDRUN_SUPPORT_ANSWER_HOURS_LOW", type: "integer", min: 0, max: 720, default: 48, group: "limits", label: "Support: first answer, low severity", help: "Hours in which a low-severity support case is promised its first answer; the person reads the time on the case, and the console lists cases past it first. Read when a case begins to wait or changes severity. 0: no time is promised.", unit: "hours", owner: true },
  { key: "support.answer_hours_normal", env: "FOLDRUN_SUPPORT_ANSWER_HOURS_NORMAL", type: "integer", min: 0, max: 720, default: 48, group: "limits", label: "Support: first answer, normal severity", help: "Hours in which a normal-severity support case is promised its first answer; the person reads the time on the case, and the console lists cases past it first. Read when a case begins to wait or changes severity. 0: no time is promised.", unit: "hours", owner: true },
  { key: "support.answer_hours_high", env: "FOLDRUN_SUPPORT_ANSWER_HOURS_HIGH", type: "integer", min: 0, max: 720, default: 24, group: "limits", label: "Support: first answer, high severity", help: "Hours in which a high-severity support case is promised its first answer; the person reads the time on the case, and the console lists cases past it first. Read when a case begins to wait or changes severity. 0: no time is promised.", unit: "hours", owner: true },
  { key: "support.answer_hours_urgent", env: "FOLDRUN_SUPPORT_ANSWER_HOURS_URGENT", type: "integer", min: 0, max: 720, default: 24, group: "limits", label: "Support: first answer, urgent severity", help: "Hours in which an urgent-severity support case is promised its first answer; the person reads the time on the case, and the console lists cases past it first. Read when a case begins to wait or changes severity. 0: no time is promised.", unit: "hours", owner: true },
  { key: "plan.concurrency", env: "FOLDRUN_PLAN_CONCURRENCY", type: "integer", min: 0, max: 1000, default: null, group: "limits", label: "Runs at once (no plan)", help: "Runs one organization drives at once when its plan says nothing. 0: no cap.", unit: "runs" },
  { key: "plan.workspaces", env: "FOLDRUN_PLAN_WORKSPACES", type: "integer", min: 0, max: 10000, default: null, group: "limits", label: "Projects (no plan)", help: "Projects an organization may create when its plan says nothing. 0: no cap.", unit: "workspaces" },
  { key: "account.concurrency", env: "FOLDRUN_ACCOUNT_CONCURRENCY", type: "integer", min: 0, max: 1000, default: null, group: "limits", label: "Fleet share per organization", help: "Runs one organization may have in flight across every worker, unless its plan gives more. 0: no cap.", unit: "runs" },
  { key: "account.pods", env: "FOLDRUN_ACCOUNT_PODS", type: "integer", min: 0, max: 1000, default: null, group: "limits", label: "Sandboxes per organization", help: "Sandboxes one organization may have running at once; a fan-out takes turns. 0: no cap.", unit: "pods" },
  { key: "account.vcpu", env: "FOLDRUN_ACCOUNT_VCPU", type: "number", min: 0, max: 1024, default: null, group: "limits", label: "Organization cores", help: "Cores one organization's running steps may hold together (no plan). 0: no cap.", unit: "cores" },
  { key: "account.memory_gib", env: "FOLDRUN_ACCOUNT_MEMORY_GIB", type: "number", min: 0, max: 4096, default: null, group: "limits", label: "Organization memory", help: "GiB one organization's running steps may hold together (no plan). 0: no cap.", unit: "GiB" },
  { key: "account.disk_gib", env: "FOLDRUN_ACCOUNT_DISK_GIB", type: "number", min: 0, max: 65536, default: null, group: "limits", label: "Organization disk", help: "GiB of disk one organization's running steps may be allowed together (no plan). 0: no cap.", unit: "GiB" },
  { key: "step.max_vcpu", env: "FOLDRUN_STEP_MAX_VCPU", type: "number", min: 0, max: 1024, default: null, group: "limits", label: "Most cores per step", help: "A step asking for more fails at once (no plan). 0: no cap beyond the pool.", unit: "cores" },
  { key: "step.max_memory_gib", env: "FOLDRUN_STEP_MAX_MEMORY_GIB", type: "number", min: 0, max: 4096, default: null, group: "limits", label: "Most memory per step", help: "A step asking for more fails at once (no plan). 0: no cap beyond the pool.", unit: "GiB" },
  { key: "step.max_disk_gib", env: "FOLDRUN_STEP_MAX_DISK_GIB", type: "number", min: 0, max: 65536, default: null, group: "limits", label: "Most disk per step", help: "A step asking for more fails at once (no plan). 0: no cap beyond the pool.", unit: "GiB" },
  { key: "room.run_memory_gib", env: "FOLDRUN_RUN_MEMORY_GIB", type: "number", min: 0, max: 65536, default: null, group: "limits", label: "Run namespace memory", help: "Memory the run namespace may reserve; a step waits for room past it. 0: no limit. Never on an autoscaled cluster.", unit: "GiB", owner: true },
  { key: "room.run_disk_gib", env: "FOLDRUN_RUN_DISK_GIB", type: "number", min: 0, max: 1048576, default: null, group: "limits", label: "Run namespace disk", help: "Disk the run namespace's pods may be allowed together; a step waits past it. 0: no limit. Never on an autoscaled cluster.", unit: "GiB", owner: true },
  { key: "queue.max_waiting_runs", env: "FOLDRUN_MAX_WAITING_RUNS", type: "integer", min: 0, max: 100000, default: null, group: "limits", label: "Waiting runs per organization", help: "New runs are refused while an organization has this many waiting for their turn. Unset: the organization's plan sets it (hosted), else 20 for each run it may drive at once, at least 50. 0: no cap.", unit: "runs", zeroUnlimited: true },
  { key: "pods.search_max", env: "FOLDRUN_SEARCH_MAX_PODS", type: "integer", min: 1, max: 100, default: 3, group: "limits", label: "Search pods per organization", help: "The most search pods one organization's pool grows to.", unit: "pods" },
  { key: "pods.browser_max", env: "FOLDRUN_BROWSER_MAX_PODS", type: "integer", min: 1, max: 100, default: 4, group: "limits", label: "Browser pods per organization", help: "The most browser pods one organization's pool grows to.", unit: "pods" },
  // code_run (FOL-303; owner, 1 Dec 2026: D4, D8).
  { key: "runner.in_process_ack", env: "FOLDRUN_IN_PROCESS_ACK", type: "boolean", default: false, group: "runner", label: "Trust everyone who writes agents (no isolation)", help: "Only matters when FOLDRUN_RUN_ISOLATION is not set, so agents run in the worker's own process with its filesystem and vault. On: people besides the owner may write agents anyway. Off: an editor or admin besides the owner is refused until steps are isolated.", confirm: "on", owner: true },
  { key: "pods.code_output_files", env: "FOLDRUN_CODE_OUTPUT_FILES", consoleOnly: true, type: "integer", min: 1, max: 50, default: 10, group: "runner", label: "Code output files per command", help: "Maximum number of files saved from $OUTPUT_DIR per bash call.", owner: true },
  { key: "pods.code_output_bytes", env: "FOLDRUN_CODE_OUTPUT_BYTES", consoleOnly: true, type: "integer", min: 1, max: 2097152, default: 2097152, group: "runner", label: "Code output bytes per command", help: "Combined file limit for $OUTPUT_DIR. Files that do not fit are skipped whole.", unit: "bytes", owner: true },
  { key: "pods.code_timeout_s", env: "FOLDRUN_CODE_TIMEOUT_S", type: "integer", min: 1, max: 900, default: 300, group: "runner", label: "code_execution: default time limit", help: "Seconds a code_execution command may run when the call names no timeout_s; a call may ask up to 900. Charged on the seconds it ran, never this.", unit: "s" },
  { key: "limits.code_run_at_once", env: "FOLDRUN_CODE_RUN_AT_ONCE", type: "integer", min: 1, max: 1000, default: 2, group: "limits", label: "code_execution at once, per organization", help: "How many code sandboxes one organization may hold at once: single calls being admitted, queued or running, and live code_execution containers (between calls too). Past it a new call or container is answered 429; a call into a container the organization already has is never refused by it. Trust levels will set it per level (owner, 16 Dec 2026).", unit: "sandboxes" },
  { key: "pods.code_jobs_max", env: "FOLDRUN_CODE_JOBS_MAX", type: "integer", min: 1, max: 1000, default: 20, group: "runner", label: "code_execution: calls at once, install-wide", help: "code_execution sandboxes queued or running at once across every organization: the code share of the runner pool. Past it a new call is answered 429.", unit: "calls", owner: true },
  { key: "pods.browser_vcpu", env: "FOLDRUN_BROWSER_VCPU", type: "number", min: 0.25, max: 16, default: 1, group: "runner", label: "Browser pod cores", help: "vCPU a browser pod (the organization's pool and the per-step browse pod) holds: its request AND its limit, and what its seconds are billed at. A pod keeps the size it was made with.", unit: "cores", owner: true },
  { key: "pods.browser_memory_gib", env: "FOLDRUN_BROWSER_MEMORY_GIB", type: "number", min: 0.25, max: 256, default: 3, group: "runner", label: "Browser pod memory", help: "GiB of memory a browser pod holds: request = limit, and billed at. Chromium needs about 1.5 GiB at the least.", unit: "GiB", owner: true },
  { key: "pods.browser_disk_gib", env: "FOLDRUN_BROWSER_DISK_GIB", type: "number", min: 0.5, max: 1024, default: 4, group: "runner", label: "Browser pod disk", help: "GiB of scratch disk a browser pod is allowed: request = limit, and billed at.", unit: "GiB", owner: true },
  { key: "pods.search_vcpu", env: "FOLDRUN_SEARCH_VCPU", type: "number", min: 0.05, max: 16, default: 0.25, group: "runner", label: "Search pod cores", help: "vCPU a search pod holds: request = limit, and billed at. A pod keeps the size it was made with.", unit: "cores", owner: true },
  { key: "pods.search_memory_gib", env: "FOLDRUN_SEARCH_MEMORY_GIB", type: "number", min: 0.125, max: 64, default: 0.75, group: "runner", label: "Search pod memory", help: "GiB of memory a search pod holds: request = limit, and billed at.", unit: "GiB", owner: true },
  // Admission per customer at the door (FOL-477, 28 Nov 2026; admission.ts).
  { key: "admission.enabled", env: "FOLDRUN_ADMISSION", type: "boolean", default: true, group: "limits", label: "Admission at the door", help: "Deploys, run starts and uploads take a permit per organization before they touch the database. Off: nobody is ever turned away at the door.", confirm: "off", owner: true },
  { key: "admission.deploy_per_account", env: "FOLDRUN_ADMISSION_DEPLOY", type: "integer", min: 0, max: 1000, default: 2, group: "limits", label: "Deploys at once per organization", help: "Deploys one organization may have in progress; the next is answered 429 with Retry-After, and the CLI and dashboard wait and try again. 0: no cap.", unit: "deploys", zeroUnlimited: true },
  { key: "admission.run_start_per_account", env: "FOLDRUN_ADMISSION_RUN_START", type: "integer", min: 0, max: 1000, default: 2, group: "limits", label: "Run starts at once per organization", help: "Runs one organization may be starting at the same moment (the start, not the run); the next is answered 429 with Retry-After. 0: no cap.", unit: "starts", zeroUnlimited: true },
  { key: "admission.run_start_waiting", env: "FOLDRUN_ADMISSION_RUN_START_WAITING", type: "integer", min: 0, max: 1000, default: 14, group: "limits", label: "Run starts waiting per organization", help: "Starts that find the organization's starts at their limit wait in a short line, oldest first, instead of a 429 at once (needs Valkey; without it a full door refuses at once). Past this many waiting, or past the wait, 429 with Retry-After. 0: no line.", unit: "starts" },
  { key: "admission.wait_seconds", env: "FOLDRUN_ADMISSION_WAIT_SECONDS", type: "integer", min: 0, max: 30, default: 3, group: "limits", label: "Longest wait in the start line", help: "How long a start waits in its organization's line for a permit before it is answered 429 (or 503) with Retry-After. It waits before it touches the database. 0: no line.", unit: "s" },
  { key: "admission.upload_per_account", env: "FOLDRUN_ADMISSION_UPLOAD", type: "integer", min: 0, max: 1000, default: 4, group: "limits", label: "Uploads at once per organization", help: "File uploads one organization may have in progress; the next is answered 429 with Retry-After. 0: no cap.", unit: "uploads", zeroUnlimited: true },
  { key: "admission.install_cap", env: "FOLDRUN_ADMISSION_INSTALL_CAP", type: "integer", min: 0, max: 100000, default: 0, group: "limits", label: "Deploys, starts and uploads at once, install-wide", help: "All organizations together; past it a request is answered 503 with Retry-After. Answers, approvals, stops and a worker finishing a step never count against it. 0: no cap (set it from the load test).", unit: "requests", confirm: "lower", zeroUnlimited: true, owner: true },
  { key: "admission.retry_after_seconds", env: "FOLDRUN_ADMISSION_RETRY_AFTER", type: "integer", min: 1, max: 600, default: 3, group: "limits", label: "Retry-After at the door", help: "What a turned-away request is told to wait before trying again.", unit: "s" },
  { key: "admission.permit_seconds", env: "FOLDRUN_ADMISSION_PERMIT_SECONDS", type: "integer", min: 5, max: 3600, default: 120, group: "limits", label: "Longest a permit is held", help: "A permit a request never gave back (a pod killed mid-request) lapses after this.", unit: "s", owner: true },
  { key: "assistant.account_cap", env: "FOLDRUN_ASSISTANT_ACCOUNT_CAP", type: "integer", min: 1, max: 100, default: 3, group: "limits", label: "Assistant replies per organization", help: "Assistant replies of one organization running at once across every assistant pod.", unit: "replies" },
  { key: "grade.account_limit", env: "FOLDRUN_GRADE_ACCOUNT_LIMIT", type: "integer", min: 1, max: 1000, default: 4, group: "limits", label: "Grades per organization per pass", help: "Runs a grader eval grades for one organization in one pass.", unit: "runs" },

  // Step sizes — each a pod's hard limits and the figures its seconds are
  // billed at; every step records what it held (`reserved`), so a change
  // never reprices a step that ran.
  { key: "runner.cpus", env: "FOLDRUN_RUNNER_CPUS", type: "number", min: 0.25, max: 64, default: 2, group: "runner", label: "Cores, default size", help: "A default-size step's cores: its limit and its billing weight.", unit: "cores", owner: true },
  { key: "runner.memory", env: "FOLDRUN_RUNNER_MEMORY", type: "string", pattern: MEMORY, maxLength: 12, default: "2g", group: "runner", label: "Memory, default size", help: "A default-size step's memory, e.g. 6Gi: a hard ceiling and a billing weight.", owner: true },
  { key: "runner.cpus_small", env: "FOLDRUN_RUNNER_CPUS_SMALL", type: "number", min: 0.25, max: 64, default: 1, group: "runner", label: "Cores, small", help: "size: small — cores.", unit: "cores", owner: true },
  { key: "runner.browser_takeover", env: "FOLDRUN_RUNNER_BROWSER_TAKEOVER", type: "boolean", default: true, group: "runner", label: "Live browser control", help: "Allow a Project writer to drive an eligible live browser while the sandbox keeps billing.", owner: true },
  { key: "runner.browser_wait_sec", env: "FOLDRUN_RUNNER_BROWSER_WAIT_SEC", type: "integer", min: 0, max: 86400, default: 300, group: "runner", label: "Paid browser wait", help: "Total seconds a step can wait for a person to drive its browser, including acquisition and retries.", unit: "s", owner: true },
  { key: "runner.memory_browse", env: "FOLDRUN_RUNNER_MEMORY_BROWSE", type: "string", pattern: MEMORY, maxLength: 12, default: "2Gi", group: "runner", label: "Memory for browsing", help: "Minimum default for a step granted web browse, before ceilings. Explicit compute memory wins.", owner: true },
  { key: "runner.memory_small", env: "FOLDRUN_RUNNER_MEMORY_SMALL", type: "string", pattern: MEMORY, maxLength: 12, default: "1Gi", group: "runner", label: "Memory, small", help: "size: small — memory, e.g. 1Gi.", owner: true },
  { key: "runner.cpus_heavy", env: "FOLDRUN_RUNNER_CPUS_HEAVY", type: "number", min: 0.25, max: 64, default: 4, group: "runner", label: "Cores, heavy", help: "size: heavy — cores.", unit: "cores", owner: true },
  { key: "runner.memory_heavy", env: "FOLDRUN_RUNNER_MEMORY_HEAVY", type: "string", pattern: MEMORY, maxLength: 12, default: "8Gi", group: "runner", label: "Memory, heavy", help: "size: heavy — memory, e.g. 8Gi.", owner: true },

  // Retention
  // FOL-124 (5 Nov 2026): unset keeps for ever, as before — an install that
  // upgrades loses nothing it did not choose to (owner decision). foldrun's
  // hosted platform sets 90 (runs) and 365 (audit) in its manifests.
  { key: "runs.retention_days", env: "FOLDRUN_RETENTION_DAYS", type: "integer", min: 0, max: 3650, default: 0, group: "retention", label: "Run history", help: "Finished runs older than this — their records, captured calls and archived outputs — are deleted by the daily pass. 0: kept for ever.", unit: "days", confirm: "lower", zeroUnlimited: true, owner: true },
  { key: "audit.retention_days", env: "FOLDRUN_AUDIT_RETENTION_DAYS", type: "integer", min: 0, max: 3650, default: 0, group: "retention", label: "Audit log", help: "Audit log entries older than this are deleted by the daily pass (with a database; a file-backed log is kept). 0: kept for ever.", unit: "days", confirm: "lower", zeroUnlimited: true, owner: true },
  { key: "signup.waitlist_origin_retention_days", env: "FOLDRUN_WAITLIST_ORIGIN_RETENTION_DAYS", type: "integer", min: 0, max: 3650, default: 90, group: "retention", label: "Waiting-list origin", help: "The IP and country kept on a waiting-list entry are cleared by the daily pass once the person joins, or once the entry is older than this (the row and its email stay). 0: kept for ever.", unit: "days", zeroUnlimited: true, owner: true },
  { key: "webhooks.disable_days", env: "FOLDRUN_WEBHOOK_DISABLE_DAYS", type: "number", min: 1, max: 365, default: 3, group: "retention", label: "Webhook auto-disable", help: "A notify: webhook failing every delivery this long is switched off.", unit: "days" },

  // Mail
  { key: "mail.from", env: "FOLDRUN_EMAIL_FROM", type: "string", pattern: /^[^\r\n<>]{0,80}<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$|^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/, maxLength: 200, default: "foldrun <hello@foldrun.io>", group: "mail", label: "Sender", help: "The From of the platform's own mail. Its domain must be verified at the mail provider, or every send is refused.", confirm: "always", owner: true },
  // CloudAgent (owner LOCK 4 Dec 2026): a CloudAgent team's mail says CloudAgent. Empty: the sender above's address under the name CloudAgent.
  { key: "mail.from_cloudagent", env: "FOLDRUN_CLOUDAGENT_EMAIL_FROM", type: "string", pattern: /^$|^[^\r\n<>]{0,80}<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$|^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/, maxLength: 200, default: null, group: "mail", label: "Sender for CloudAgent organizations", help: "The From of the platform's own mail to an organization that signed up on a CloudAgent site. Empty: the sender above's address, named CloudAgent. Its domain must be verified at the mail provider, or every send is refused.", confirm: "always", owner: true },
  { key: "mail.invites_per_day", env: "FOLDRUN_PLATFORM_INVITES_PER_DAY", type: "integer", min: 1, max: 100000, default: 25, group: "mail", label: "Invites per organization per day", help: "Recipients one organization may invite per day on the platform's mail key.", unit: "recipients" },
  { key: "mail.per_day", env: "FOLDRUN_PLATFORM_MAIL_PER_DAY", type: "integer", min: 1, max: 1000000, default: 200, group: "mail", label: "Other mail per organization per day", help: "Recipients of notify:, approvals and the like, per organization per day, on the platform's mail key.", unit: "recipients" },

  // Background work
  { key: "schedule.spread_sec", env: "FOLDRUN_SCHEDULE_SPREAD_SEC", type: "integer", min: 0, max: 3600, default: 0, group: "background", label: "Schedule spread", help: "Scheduled runs start up to this many seconds after their minute, the same offset per flow every day. 0: on the minute.", unit: "seconds" },

  // Workspaces as revisions (FOL-126 phase 3b). Both off until an operator
  // turns them on, one install at a time (dev first); a laptop and the CLI
  // have neither (no database, no store).
  // Step state in the database (FOL-126 phase 7). What a step was handed and
  // started from is a few rows instead of files under the run's folder. Off:
  // files, as before; rows already written are still read.
  { key: "runs.step_state_store", env: "FOLDRUN_RUN_STEP_STATE_STORE", type: "boolean", default: false, group: "background", label: "Step state in the database", help: "What a step was handed and which revisions it started from, and the storage index a run first saw, are kept as database rows instead of files under the run's folder on the shared volume. Needs a database. Off: files, as before; rows already written are still read, so switching it off mid-run loses nothing.", owner: true },
  // Captured tool calls in the blob store (FOL-126 phase 7, step 2). Off: files under the run's folder.
  { key: "runs.calls_store", env: "FOLDRUN_RUN_CALLS_STORE", type: "boolean", default: false, group: "background", label: "Captured calls in the object store", help: "What each tool call took and gave (secrets masked, long text cut at 64 KiB) is kept as one object in the store, pinned by its run, instead of a file under the run's folder on the shared volume. Needs a database and the object store. Off: files, as before; calls already stored are still read, so switching it off loses nothing. TEMPORARY: while it is on, a write the store refuses falls back to the volume.", owner: true },
  // A workspace's small state in the database (FOL-126, the last files on the
  // volume): webhook generations and deliveries, eval results and history,
  // grades, the deployed commit. Off: files in the
  // workspace's folder, as before; both places are always read (nothing copies the
  // old files into rows: scripts/backfill-state.ts does, once).
  { key: "records.docs_store", env: "FOLDRUN_RECORDS_DOCS_STORE", type: "boolean", default: false, group: "background", label: "Project state in the database", help: "Webhook URL rotations and the delivery log, eval results and their history, grades and the deployed commit are kept as database rows instead of files in the project's folder on the shared volume. Needs a database. Both places are always read, so switching either way loses nothing already written; but nothing copies the files into rows, so what was written before is only in the files until scripts/backfill-state.ts has copied it (do that before the volume is retired). Turn it on only when every pod runs a release that has it: an older one reads the files alone, and would accept a webhook URL rotated away since.", confirm: "on", owner: true },
  // The runtime cache in the object store (FOL-126). Run pods mount no
  // volume: built environments are archives the worker unpacks before a step
  // and packs after it (runtime-archives.ts).
  { key: "runs.runtime_store", env: "FOLDRUN_RUN_RUNTIME_STORE", type: "boolean", default: false, group: "background", label: "Runtime cache in the object store", help: "Python and Node environments and system-package snapshots a step builds are kept as archives in the object store and unpacked into the next sandbox, instead of on the shared volume, so a run pod mounts no volume. Needs a database. The first step after switching installs again. Off: the volume, as before. Takes effect for the next step to start.", confirm: "on", owner: true },
  // Secrets in the database (FOL-126 phase 6). The same sealed records, one
  // row per account or workspace instead of secrets.json on the shared volume.
  { key: "secrets.store", env: "FOLDRUN_SECRETS_STORE", type: "boolean", default: false, group: "background", label: "Secrets in the database", help: "Each organization's and project's secrets are kept as a database row of the same sealed records, instead of secrets.json on the shared volume; a scope is moved from its file the first time it is used. The file is still written after every change, so switching this off reads current secrets. Needs a database. Turn it on only when every pod runs a release that has it.", confirm: "on", owner: true },
  { key: "secrets.mirror", env: "FOLDRUN_SECRETS_MIRROR", type: "boolean", default: true, group: "background", label: "Secrets also written to files", help: "With the vault in the database, every change is also written to the scope's secrets.json on the shared volume (so switching secrets.store off or rolling back reads current secrets). Off: only the rows are written and the files go stale; the database then keeps serving whatever secrets.store says, until the files are brought up to date (scripts/vault-fleet.ts export) and this is turned on again. Turn it off only after scripts/vault-fleet.ts verify --open is clean. Needs secrets.store on.", confirm: "off", owner: true },
  { key: "revisions.journal", env: "FOLDRUN_REVISIONS", type: "boolean", default: false, group: "background", label: "Project revisions", help: "Every project change is also committed as a revision (heads, manifests, blobs; journalled on disk first, replayed after a crash), and the history page and restores read from them. Off: a project is its folder and its local history alone. Takes effect within a poll; a project is reconciled with its folder on its first write after.", confirm: "on", owner: true },
  // Each pod's workspace folders a copy of the heads (FOL-126, the shared
  // volume retired): synced from the heads at start and every few seconds,
  // this pod's own changes published against the version it synced.
  { key: "revisions.mirror", env: "FOLDRUN_REVISIONS_MIRROR", type: "boolean", default: false, group: "background", label: "Project folders copied from revisions", help: "Each pod keeps its own copy of every project, brought from the revision heads at start and every few seconds; a change made on a pod is published against the version it synced, so one made meanwhile elsewhere is kept beside it as a conflict copy. The shared volume is then not needed for projects. Needs project revisions and reads on, and acts only on pods whose data root is their own disk (FOLDRUN_DATA_LOCAL=1); pods on the shared volume ignore it. Off: the folders are the shared volume, as before.", confirm: "on", owner: true },
  { key: "revisions.read", env: "FOLDRUN_REVISIONS_READ", type: "boolean", default: false, group: "background", label: "Read projects from revisions", help: "A run's stage-in and the dashboard's file reads come from the revision head (blobs through the store), the folder as the fallback. Needs project revisions on; a head that is behind the folder serves the older content.", confirm: "on", owner: true },

  // How long `state/` checkpoints are kept (FOL-126 fixes, 8 Nov 2026). Only
  // where workspace revisions are on; the head is always kept.
  { key: "revisions.state_keep", env: "FOLDRUN_REVISIONS_STATE_KEEP", type: "integer", min: 0, max: 100000, default: 100, group: "retention", label: "State checkpoints kept", help: "A project's state/ is committed after every step; only the newest this many are kept (the current one always). Older ones can no longer be restored to. A checkpoint a running step started from is left until it ends. 0: no count limit.", unit: "checkpoints", confirm: "lower", zeroUnlimited: true, owner: true },
  { key: "revisions.state_days", env: "FOLDRUN_REVISIONS_STATE_DAYS", type: "integer", min: 0, max: 3650, default: 30, group: "retention", label: "State checkpoints age", help: "State checkpoints older than this are removed by the pass that follows a step (the current one always stays). Together with the count: a checkpoint goes when it is outside either. 0: no age limit.", unit: "days", confirm: "lower", zeroUnlimited: true, owner: true },

  // Run outputs in the blob store (FOL-126 phase 5, 9 Nov 2026). Needs a
  // database and an object store; off, a run's outputs are copied to the volume
  // as before. The two limits apply only while it is on: a file over them is
  // refused, named on the run, and kept nowhere.
  { key: "runs.outputs_store", env: "FOLDRUN_RUN_OUTPUTS_STORE", type: "boolean", default: false, group: "background", label: "Run outputs in the object store", help: "What a run's agents leave in outputs/ is published to the object store when the run ends (and read from there), instead of copied to the shared volume. Runs archived before the switch stay readable. A file over the limits below is not kept, and the run says so. Off: copied to the volume. Takes effect for the next run to finish.", confirm: "on", owner: true },
  { key: "runs.output_file_mb", env: "FOLDRUN_RUN_OUTPUT_FILE_MB", type: "integer", min: 0, max: 10240, default: 64, group: "retention", label: "Largest run output file", help: "With run outputs in the object store: a file an agent leaves in outputs/ larger than this is not kept; the run page and its trail name it. 0: no limit.", unit: "MiB", confirm: "lower", zeroUnlimited: true, owner: true },
  { key: "runs.output_run_mb", env: "FOLDRUN_RUN_OUTPUT_RUN_MB", type: "integer", min: 0, max: 102400, default: 512, group: "retention", label: "Run outputs per run", help: "With run outputs in the object store: once a run's kept outputs (all its agents) would pass this, further files are not kept; the run page and its trail name them. 0: no limit.", unit: "MiB", confirm: "lower", zeroUnlimited: true, owner: true },

  // The blob sweeper (FOL-126, 8 Nov 2026): deletes the objects no revision, pin
  // or restore window needs. Off until an operator turns it on, and a dry run
  // (counts only) until the dry-run switch is turned off.
  { key: "blobs.sweep", env: "FOLDRUN_BLOB_SWEEP", type: "boolean", default: false, group: "background", label: "Delete unused revision objects", help: "A scheduled pass deletes the stored blobs and manifests no revision, running step or publish still needs, once they have gone unused for the delay below; it also clears the objects of deleted organizations. Off: nothing is ever deleted and storage only grows. Starts as a dry run (see below).", confirm: "on", owner: true },
  { key: "blobs.sweep_dry_run", env: "FOLDRUN_BLOB_SWEEP_DRY_RUN", type: "boolean", default: true, group: "background", label: "Sweep as a dry run", help: "The pass counts and logs what it would delete (blobs.sweep ops event) and deletes nothing. Turn off after reading a few of its reports.", confirm: "off", owner: true },
  { key: "blobs.sweep_delay_days", env: "FOLDRUN_BLOB_SWEEP_DELAY_DAYS", type: "integer", min: 1, max: 365, default: 7, group: "retention", label: "Unused objects kept for", help: "An object is deleted only after it has been unused this long. Keep it at least as long as the window the database can be restored to: a restore inside it finds its objects.", unit: "days", confirm: "lower", owner: true },
  { key: "blobs.sweep_interval_hours", env: "FOLDRUN_BLOB_SWEEP_INTERVAL_HOURS", type: "integer", min: 1, max: 720, default: 24, group: "background", label: "Sweep every", help: "How often the pass runs, on one pod at a time.", unit: "hours", owner: true },
  { key: "blobs.sweep_max_deletes", env: "FOLDRUN_BLOB_SWEEP_MAX_DELETES", type: "integer", min: 1, max: 10000000, default: 10000, group: "limits", label: "Most objects deleted per pass", help: "A pass stops after deleting this many; the rest wait for the next.", unit: "objects", owner: true },

  // foldrun's models (3 Nov 2026): the platform's own keys, which an account
  // may choose instead of its own (model-supply.ts, model-gateway.ts).
  { key: "models.supply.enabled", env: "FOLDRUN_MODEL_SUPPLY", type: "boolean", default: false, group: "billing", label: "foldrun's models", help: "Organizations may choose to run on the platform's model keys, billed per call from the price list. Off: nobody can, and calls on a lease already in use are refused.", confirm: "on", owner: true },
  { key: "models.supply.providers", env: "FOLDRUN_MODEL_SUPPLY_PROVIDERS", type: "string", pattern: SUPPLY_LIST, maxLength: 128, default: "anthropic,openai,gemini,deepseek,moonshot,zai,qwen,minimax,mimo,bedrock", group: "billing", label: "Providers offered", help: "Comma-separated: anthropic, openai, gemini, deepseek, moonshot, zai, qwen, minimax, mimo, bedrock. One is offered only where the platform can carry its calls (its key, a login, or for bedrock the gateway's own AWS role) and (except anthropic) its tiers are set.", owner: true },
  // Paid from wallet top-ups only (owner, 10 Dec 2026: "make sure they can use those models if only they have wallet balance not out of subscription"): wallet-only.ts.
  { key: "models.claude_route", env: "FOLDRUN_CLAUDE_ROUTE", consoleOnly: true, type: "string", check: claudeRouteError, maxLength: 32, default: null, group: "billing", label: "Wallet Claude: route order", help: "Where a Claude call paid from the wallet goes, in order, comma-separated: api (the platform's Anthropic API key, under model keys), bedrock (the approved Bedrock target), pool (the Claude login pool, only for an organization with Anthropic via gateway on). A call refused or busy before any output goes on to the next. Empty: as before (Bedrock, or the pool first for Anthropic via gateway).", confirm: "always", owner: true },
  { key: "models.claude_route_orgs", env: "FOLDRUN_CLAUDE_ROUTE_ORGS", consoleOnly: true, type: "string", check: claudeRouteOrgsError, maxLength: 4000, default: null, group: "billing", label: "Wallet Claude: route order per organization", help: "organization=api,bedrock,pool; another=pool,api — one organization's own order, in place of the route order above. organization= (nothing after it): as before for that organization.", confirm: "always", owner: true },
  { key: "models.supply.wallet_only", env: "FOLDRUN_MODEL_SUPPLY_WALLET_ONLY", type: "string", pattern: WALLET_ONLY_LIST, maxLength: 128, default: "openai,bedrock", group: "billing", label: "Providers requiring credits", help: "Providers whose calls need credits before they start. On one wallet a subscription's credits pay for them first, then top-ups, both at the standard price. On the older terms credits pay (the included ones too); subscription credit pays only for Claude messages sent straight to /v1/messages.", confirm: "always", owner: true },
  { key: "models.supply.anthropic.tiers", env: "FOLDRUN_MODEL_SUPPLY_ANTHROPIC_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Anthropic tiers", help: "fast=<model id>,default=<model id>,max=<model id>, and a family's own id where it is not its tier's (fable=claude-fable-5-2: without it, fable runs on max). Empty: the runtime's own Claude models.", owner: true },
  { key: "models.supply.openai.tiers", env: "FOLDRUN_MODEL_SUPPLY_OPENAI_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "OpenAI tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: OpenAI is not offered.", owner: true },
  { key: "models.supply.gemini.tiers", env: "FOLDRUN_MODEL_SUPPLY_GEMINI_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Gemini tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: Gemini is not offered.", owner: true },
  { key: "models.supply.deepseek.tiers", env: "FOLDRUN_MODEL_SUPPLY_DEEPSEEK_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "DeepSeek tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: DeepSeek is not offered.", owner: true },
  { key: "models.supply.moonshot.tiers", env: "FOLDRUN_MODEL_SUPPLY_MOONSHOT_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Moonshot Kimi tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: Moonshot Kimi is not offered.", owner: true },
  { key: "models.supply.zai.tiers", env: "FOLDRUN_MODEL_SUPPLY_ZAI_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Z.ai GLM tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: Z.ai GLM is not offered.", owner: true },
  { key: "models.supply.qwen.tiers", env: "FOLDRUN_MODEL_SUPPLY_QWEN_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Alibaba Qwen tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: Alibaba Qwen is not offered.", owner: true },
  { key: "models.supply.minimax.tiers", env: "FOLDRUN_MODEL_SUPPLY_MINIMAX_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "MiniMax tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: MiniMax is not offered.", owner: true },
  { key: "models.supply.mimo.tiers", env: "FOLDRUN_MODEL_SUPPLY_MIMO_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Xiaomi MiMo tiers", help: "fast=<model id>,default=<model id>,max=<model id>. Empty: Xiaomi MiMo is not offered.", owner: true },
  { key: "models.supply.bedrock.tiers", env: "FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS", type: "string", pattern: SUPPLY_TIER_MAP, maxLength: 300, default: null, group: "billing", label: "Amazon Bedrock tiers", help: "fast=<model id>,default=<model id>,max=<model id>, for legacy clients. Manage hosted targets and prices in Models → Amazon Bedrock.", owner: true },
  // A second model for a second opinion (FOL-416, owner 27 Nov 2026): never the first model's own provider.
  { key: "models.second", env: "FOLDRUN_MODEL_SECOND", type: "string", pattern: SECOND_MODELS, maxLength: 900, default: null, group: "billing", label: "Second models", help: "Which model of another provider answers the debate tool when a request names none: <first model's provider>=<provider>/<model>, comma-separated, e.g. anthropic=openai/<model>,openai=anthropic/<model>. A pair that names the same provider on both sides is never used. Its calls are billed from the price list like any other. Empty: a request must name the model itself.", owner: true },
  { key: "models.supply.default_provider.plan", env: "FOLDRUN_MODEL_SUPPLY_DEFAULT_PROVIDER_PLAN", type: "string", pattern: /^$|^[a-z]{2,20}$/, maxLength: 20, default: null, group: "billing", label: "Default provider for organizations with a plan", help: "A provider of foldrun's models (deepseek, moonshot, …). An organization with a live plan that holds no model key of its own and never chose a source runs its steps on this provider, metered from its bought credit. Where the provider cannot be had (no key, no tiers, foldrun's models off or refused to the organization, no bought credit) the organization runs as before. Empty: nothing changes.", owner: true },
  { key: "models.code.tiers", env: "FOLDRUN_MODEL_CODE_TIERS", type: "string", pattern: TIER_MAP, maxLength: 300, default: null, group: "billing", label: "foldrun code's tiers", help: "Which model each tier word means when foldrun code asks for it (foldrun/fast, foldrun/default, foldrun/max): fast=<provider/model>,default=<provider/model>,max=<provider/model>. On one wallet a subscription's credits pay for every model, Claude at the plan's discount; on the older terms subscription credit pays only for Claude tokens on /v1/messages, and credits pay the rest. Unset or a tier left out: the Claude model of that tier (claude-haiku-5-5, claude-sonnet-5-5, claude-opus-5-5), as before.", owner: true },

  { key: "models.supply.finish_grace_usd", env: "FOLDRUN_RUN_FINISH_GRACE_USD", type: "number", min: 0, max: 1000, default: 1, group: "limits", label: "Run finish allowance at zero credit", help: "How far past zero bought credit one run that is already using foldrun's models may go to finish. The calls are charged in full and the balance goes negative until the next purchase. A new run, or a run not yet on the platform's keys, is refused at zero. 0: every call stops at zero.", unit: "USD", confirm: "raise", owner: true },

  // Admission — read by the open reservation gate
  { key: "billing.max_run_exposure", env: "FOLDRUN_MAX_RUN_EXPOSURE", type: "number", min: 0, max: 10000, default: null, group: "billing", label: "Balance held per run", help: "What admission holds of the balance for each unsettled run. 0: the flow's own history decides.", unit: "USD", owner: true },
  // Credits display (owner, 3 Dec 2026; foldrun-infra docs/pricing-credits-plan.md)
  { key: "billing.credits_per_usd", env: "FOLDRUN_CREDITS_PER_USD", type: "number", min: 0, max: 100000, default: null, group: "billing", label: "Credits per US dollar", help: "How many credits one US dollar shows as, wherever an amount is shown (100: 1 credit is $0.01). Amounts are still kept in dollars; only what people see converts. Unset: amounts show in dollars.", owner: true },
];

/** Checks across keys. Each names the keys it reads; the hosted build adds
 *  its own. */
/** What a fleet with no shared volume cannot run without (FOL-126, Kousha's
 *  review 14 Nov 2026): each pod's data root is its own disk (an emptyDir,
 *  FOLDRUN_DATA_LOCAL=1), so a switch off sends its data to a disk that is
 *  lost on restart, or (the mirror) leaves the folders empty. */
export const NO_VOLUME_SWITCHES = [
  "revisions.journal",
  "revisions.read",
  "revisions.mirror",
  "records.docs_store",
  "runs.step_state_store",
  "runs.calls_store",
  "runs.runtime_store",
  "runs.outputs_store",
  "secrets.store",
] as const;

/** This process's pods have no shared volume: its own data root is local
 *  (FOLDRUN_DATA_LOCAL=1), or — for the console, which writes the settings
 *  and keeps no data root — the overlay says so of the fleet
 *  (FOLDRUN_FLEET_DATA_LOCAL=1). */
export const noSharedVolume = (env: NodeJS.ProcessEnv = process.env): boolean => env.FOLDRUN_DATA_LOCAL === "1" || env.FOLDRUN_FLEET_DATA_LOCAL === "1";

/** The switches above that are not on, on a pod whose data root is its own
 *  disk; empty anywhere else. */
export function localDiskGaps(read: (key: string) => SettingValue | null = setting, env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.FOLDRUN_DATA_LOCAL !== "1") return [];
  return NO_VOLUME_SWITCHES.filter((k) => read(k) !== true);
}

export const OPEN_SETTING_RULES: SettingRule[] = [
  // Strangers signing up while agents run in the worker's own process would
  // put anyone's code beside its filesystem and vault (in-process-trust.ts).
  {
    id: "signup.needs-isolation",
    keys: ["signup.open"],
    check: (v) =>
      v("signup.open") === true && !runsIsolated()
        ? "sign-up cannot open here: steps run in this worker's own process (FOLDRUN_RUN_ISOLATION is not set), so a stranger's agent would reach its filesystem and vault. Set FOLDRUN_RUN_ISOLATION=container or =k8s first."
        : null,
  },
  // One rule per switch, so turning the others on one at a time is never
  // refused because one is still off; only turning one OFF (or resetting it
  // to a default that is off) is.
  ...NO_VOLUME_SWITCHES.map((k) => ({
    id: `no-volume.${k}`,
    keys: [k],
    check: (v: (key: string) => SettingValue | null) =>
      noSharedVolume() && v(k) !== true
        ? `${k} must stay on here: these pods keep their data on their own disk (no shared volume), so with it off that data would go to a disk that is lost on restart. Turning it off needs a shared volume first.`
        : null,
  })),
  {
    id: "secrets.mirror-needs-store",
    keys: ["secrets.store", "secrets.mirror"],
    // With the mirror off the files are stale: secrets.store off would send
    // every read back to them and lose every secret changed since.
    check: (v) =>
      v("secrets.store") !== true && v("secrets.mirror") === false
        ? "secrets.store cannot be off while secrets.mirror is off: the files are stale, and reading them would lose every secret changed since the mirror stopped. Turn secrets.mirror on, run scripts/vault-fleet.ts export, then secrets.store off."
        : null,
  },
  // The three revision switches build on one another (index.ts: the mirror
  // gate needs all three, reads need the journal). Each rule fires only when
  // the dependent switch is on and what it needs is not, so journal -> read
  // -> mirror turns on one at a time, each step valid, and a default install
  // (all off) is never refused.
  {
    id: "revisions.read-needs-journal",
    keys: ["revisions.journal", "revisions.read"],
    check: (v) =>
      v("revisions.read") === true && v("revisions.journal") !== true
        ? "revisions.read needs revisions.journal: with no revisions being written there are no heads to read from. Turn revisions.journal on first (or turn revisions.read off)."
        : null,
  },
  {
    id: "revisions.mirror-needs-journal-and-read",
    keys: ["revisions.journal", "revisions.read", "revisions.mirror"],
    check: (v) =>
      v("revisions.mirror") === true && (v("revisions.journal") !== true || v("revisions.read") !== true)
        ? "revisions.mirror needs revisions.journal and revisions.read on: it copies folders from the revision heads and does nothing without both. Turn them on first, in that order (or turn revisions.mirror off)."
        : null,
  },
  {
    id: "blobs.sweep-dry-run-needs-sweep",
    keys: ["blobs.sweep", "blobs.sweep_dry_run"],
    // A dry run that is off only matters once the sweep runs; set while the
    // sweep is off, turning blobs.sweep on later would delete for real with
    // nobody having read a dry-run report.
    check: (v) =>
      v("blobs.sweep_dry_run") === false && v("blobs.sweep") !== true
        ? "blobs.sweep_dry_run cannot be off while blobs.sweep is off: turning the sweep on later would delete for real with no dry-run report read first. Turn blobs.sweep on (it starts as a dry run), read its reports, then turn blobs.sweep_dry_run off."
        : null,
  },
  {
    id: "runner.sizes-ordered",
    keys: ["runner.cpus_small", "runner.cpus", "runner.cpus_heavy", "runner.memory_small", "runner.memory", "runner.memory_heavy"],
    check: (v) => {
      const c = ["runner.cpus_small", "runner.cpus", "runner.cpus_heavy"].map((k) => Number(v(k)));
      const m = ["runner.memory_small", "runner.memory", "runner.memory_heavy"].map((k) => memoryGiB(String(v(k) ?? "")));
      if (c.every(Number.isFinite) && !(c[0] <= c[1] && c[1] <= c[2])) return "cores must not shrink from small to default to heavy";
      if (m.every((x) => x !== null) && !(m[0]! <= m[1]! && m[1]! <= m[2]!)) return "memory must not shrink from small to default to heavy";
      return null;
    },
  },
  {
    id: "runner.fits-node",
    keys: ["runner.memory", "runner.memory_heavy", "runner.memory_small", "runner.memory_browse"],
    // FOLDRUN_NODE_MAX_MEMORY_GIB is infrastructure (the biggest node), not
    // a setting: a class bigger than it could never be placed.
    check: (v) => {
      const node = Number(process.env.FOLDRUN_NODE_MAX_MEMORY_GIB);
      if (!(node > 0)) return null;
      for (const k of ["runner.memory_small", "runner.memory", "runner.memory_heavy", "runner.memory_browse"]) {
        const g = memoryGiB(String(v(k) ?? ""));
        if (g !== null && g > node) return `${k} (${v(k)}) is bigger than the largest node (FOLDRUN_NODE_MAX_MEMORY_GIB=${node}): its steps could never start`;
      }
      return null;
    },
  },
  {
    id: "room.fits-heavy",
    keys: ["room.run_memory_gib", "runner.memory_heavy", "runner.memory_browse"],
    check: (v) => {
      const room = Number(v("room.run_memory_gib"));
      const browse = memoryGiB(String(v("runner.memory_browse") ?? ""));
      if (room > 0 && browse !== null && browse > room) return "the run namespace is smaller than one browsing step";
      const heavy = memoryGiB(String(v("runner.memory_heavy") ?? ""));
      return room > 0 && heavy !== null && heavy > room ? `the run namespace (${room} GiB) is smaller than one heavy step (${v("runner.memory_heavy")}): heavy steps would never start` : null;
    },
  },
  {
    id: "step.within-account",
    keys: ["step.max_vcpu", "account.vcpu", "step.max_memory_gib", "account.memory_gib", "step.max_disk_gib", "account.disk_gib"],
    check: (v) => {
      for (const [step, acct] of [["step.max_vcpu", "account.vcpu"], ["step.max_memory_gib", "account.memory_gib"], ["step.max_disk_gib", "account.disk_gib"]]) {
        const s = Number(v(step)), a = Number(v(acct));
        if (s > 0 && a > 0 && s > a) return `${step} (${s}) is more than the whole organization may hold (${acct} ${a})`;
      }
      return null;
    },
  },
];

/** "6Gi", "2g", "1536Mi" → GiB, or null for anything else. */
export function memoryGiB(s: string): number | null {
  const m = String(s).trim().match(/^(\d+(?:\.\d+)?)(Mi|Gi|m|g)$/);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === "Mi" || m[2] === "m" ? n / 1024 : n;
}

// One registry per PROCESS, not per module copy: Next bundles a module
// once per route, and a key the hosted build registered in one bundle must
// be known in every other (core platform.ts does the same, for the same
// reason).
interface Registry {
  defs: Map<string, SettingDef>;
  byEnv: Map<string, SettingDef>;
  rules: SettingRule[];
  snap: Snapshot | null;
  poll: NodeJS.Timeout | null;
  unlisten?: () => void;
  warned: boolean;
  /** Read generations, on the process like the snapshot they guard: module
   *  copies in other bundles publish into the same snapshot (Codex, 28 Nov). */
  gen?: { started: number; applied: number };
}
const RKEY = Symbol.for("foldrun.settings");
const gs = globalThis as unknown as Record<symbol, Registry | undefined>;
const reg: Registry = (gs[RKEY] ??= { defs: new Map(), byEnv: new Map(), rules: [], snap: null, poll: null, warned: false });

/** Add keys (and rules) to the registry. A key or env name registered twice
 *  with a different definition is a programming error. */
export function registerSettings(defs: SettingDef[], rules: SettingRule[] = []): void {
  for (const d of defs) {
    if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(d.key)) throw new Error(`setting key ${d.key}: dotted lower case`);
    const had = reg.defs.get(d.key) ?? reg.byEnv.get(d.env);
    if (had && (had.key !== d.key || had.env !== d.env)) throw new Error(`setting ${d.key} (${d.env}) collides with ${had.key} (${had.env})`);
    reg.defs.set(d.key, d);
    reg.byEnv.set(d.env, d);
  }
  for (const r of rules) if (!reg.rules.some((x) => x.id === r.id)) reg.rules.push(r);
}
registerSettings(OPEN_SETTINGS, OPEN_SETTING_RULES);
bindSettingsReader(
  (key) => setting(key),
  () => settingsUnavailable() || (databaseEnabled() && reg.snap !== null && settingsLeaseNow() - reg.snap.at > PLATFORM_KEY_MAX_AGE_MS),
);

export function settingDefs(): SettingDef[] {
  return [...reg.defs.values()];
}
export function settingDef(key: string): SettingDef | null {
  return reg.defs.get(key) ?? null;
}
export function settingRules(): SettingRule[] {
  return [...reg.rules];
}

// --------------------------------------------------------------- values

/** A value as the environment variable spelled it — what every converted
 *  call site already parses: true → "1", false → "0", numbers as written. */
export function envText(def: SettingDef, value: SettingValue): string {
  if (def.type === "boolean") return value === true ? "1" : "0";
  return String(value);
}

/** Check a value for a key. Numbers may arrive as text (a form); booleans
 *  as true/false only. */
export function parseSettingValue(def: SettingDef, raw: unknown): { value: SettingValue } | { error: string } {
  if (def.type === "boolean") {
    if (typeof raw !== "boolean") return { error: `${def.key} is on or off (true or false)` };
    return { value: raw };
  }
  if (def.type === "number" || def.type === "integer") {
    if (def.blankUnlimited && typeof raw === "string" && !raw.trim()) return { value: 0 };
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : NaN;
    if (!Number.isFinite(n)) return { error: `${def.key} must be a number` };
    if (def.type === "integer" && !Number.isInteger(n)) return { error: `${def.key} must be a whole number` };
    if (def.min !== undefined && n < def.min) return { error: `${def.key} is at least ${def.min}` };
    if (def.max !== undefined && n > def.max) return { error: `${def.key} is at most ${def.max}` };
    return { value: n };
  }
  if (typeof raw !== "string") return { error: `${def.key} must be text` };
  const s = raw.trim();
  if (s.length > (def.maxLength ?? 500)) return { error: `${def.key} is at most ${def.maxLength ?? 500} characters` };
  if (/[\u0000-\u001f\u007f]/.test(s)) return { error: `${def.key} may not hold control characters` };
  if (def.pattern && !def.pattern.test(s)) return { error: `${def.key}: "${s}" is not in the expected form` };
  const why = def.check?.(s);
  if (why) return { error: `${def.key}: ${why}` };
  return { value: s };
}

/** The environment's text for a key, read the way the code reads it: for a
 *  boolean, "1" is on and anything else set is off; for a number, what
 *  Number() makes of it. null when unset, empty or unreadable. */
export function parseEnvValue(def: SettingDef, text: string | undefined): SettingValue | null {
  if (def.consoleOnly || text === undefined || text.trim() === "") return null;
  if (def.type === "boolean") return text.trim() === "1" || (def.key === "git.enabled" && text.trim() === "true");
  if (def.type === "number" || def.type === "integer") {
    const n = Number(text.trim());
    return Number.isFinite(n) ? n : null;
  }
  return text.trim();
}

// ------------------------------------------------------------- snapshot

export interface SettingRow {
  key: string;
  /** null: reset — no override. */
  value: SettingValue | null;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

interface Snapshot {
  inventory?: import("./bedrock-catalogue.ts").Inventory;
  rows: Map<string, SettingRow>;
  /** Committed revision of settings and grants. The file store has no revision. */
  revision: bigint | null;
  /** The largest version, for the price snapshot's version. */
  version: number;
  /** Accounts the operator let use the platform's model credential
   *  (operator_accounts.state.platformKey true), and those it refused
   *  outright (false — beats the legacy environment list). */
  platformKey: Set<string>;
  platformKeyDenied: Set<string>;
  /** foldrun's models: accounts the operator refused them
   *  (state.modelSupply false), and accounts with a daily cap of their own
   *  (state.modelSupplyDailyUsd). Read with the platform-key levers. */
  supplyDenied: Set<string>;
  supplyDailyUsd: Map<string, number>;
  /** Accounts the operator suspended or the customer paused (FOL-237): what
   *  holds their gateway keys and run leases, read with the grants. */
  halted: Map<string, Halt>;
  /** Accounts whose operator plan sets their own door at admission
   *  (state.plan.door, admission.ts): a number of run starts at once, or
   *  "off" for no per-account door. Read with the grants. */
  gatewayAccounts: Set<string>;
  doors: Map<string, AccountDoor>;
  /** When the store last answered. */
  at: number;
}

/** An account's own door at admission (OperatorPlan.door): run starts at
 *  once, or "off" — no per-account limit at any door (the install's cap still
 *  holds). */
export type AccountDoor = number | "off";

/** The plan's `door` as stored, or null when it is not one: a whole number
 *  from 1 to 100000, or "off". Anything else is no override. */
export function parseAccountDoor(v: unknown): AccountDoor | null {
  if (v === "off") return "off";
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : null;
}

/** What holds an account: a suspension (the operator's), the account's own
 *  pause, and the workspaces paused on their own. */
export interface Halt {
  suspended?: string;
  paused?: { by: string; reason?: string };
  workspaces: Map<string, { by: string; reason?: string }>;
}

/** A grant older than this (the store stopped answering) no longer counts:
 *  revoking an account's use of the platform key must not wait on an
 *  outage. Everything else keeps the last snapshot. */
export const PLATFORM_KEY_MAX_AGE_MS = 120_000;

/** How often a pod looks for a change made on another pod. */
export const SETTINGS_POLL_MS = 10_000;

const file = () => path.join(dataRoot(), ".platform-settings.json");

/** The rows file, for an install without a database. No file is no rows;
 *  a file that does not read throws — it must not pass for "nothing set"
 *  (the reader then keeps its last snapshot). */
export function readSettingsFile(): SettingRow[] {
  let text: string;
  try {
    text = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const rows = JSON.parse(text) as SettingRow[];
  if (!Array.isArray(rows)) throw new Error(`${file()} is not a list of settings`);
  return rows;
}

export function writeSettingsFile(rows: SettingRow[]): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(rows, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file());
}

/** Every row, tombstones included, straight from the store. */
export async function readSettingRows(on?: Db): Promise<SettingRow[]> {
  if (!databaseEnabled()) return readSettingsFile();
  const rows = await (on ?? ormRequired()).select().from(platformSettings);
  return rows.map((r) => ({
    key: r.key,
    value: (r.value ?? null) as SettingValue | null,
    version: Number(r.version),
    updatedBy: r.updatedBy,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

async function readRevision(on: Db): Promise<bigint> {
  const [row] = await on.select({ revision: settingsHeartbeat.revision }).from(settingsHeartbeat).where(sql`${settingsHeartbeat.singleton}`);
  if (!row) throw new Error("the settings heartbeat is missing");
  return row.revision;
}

/** Without a database, the accounts' doors from their state files
 *  (admin.ts writes <data>/operator/accounts/<tenant>.json): read with the
 *  settings, never per request. A file that does not read is no door. */
async function readDoorFiles(gatewayAccounts: Set<string>): Promise<Map<string, AccountDoor>> {
  const doors = new Map<string, AccountDoor>();
  const dir = path.join(dataRoot(), "operator", "accounts");
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return doors;
  }
  // One file at a time, without blocking the process (Codex).
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const plan = JSON.parse(await fs.promises.readFile(path.join(dir, name), "utf8")).plan;
      if (plan?.anthropicViaGateway === true) gatewayAccounts.add(name.slice(0, -5));
      const door = parseAccountDoor(plan?.door);
      if (door !== null) doors.set(name.slice(0, -5), door);
    } catch {
      // a torn or unreadable file: no override for that account
    }
  }
  return doors;
}

/** The accounts whose operator record grants (or refuses) the platform's
 *  model key. Without a database there is no operator console to set it. */
async function readPlatformKeyAccounts(on?: Db): Promise<{ allow: Set<string>; deny: Set<string>; supplyDenied: Set<string>; supplyDailyUsd: Map<string, number>; halted: Map<string, Halt>; gatewayAccounts: Set<string>; doors: Map<string, AccountDoor> }> {
  const gatewayAccounts = new Set<string>();
  if (!databaseEnabled()) return { allow: new Set(), deny: new Set(), supplyDenied: new Set(), supplyDailyUsd: new Map(), halted: new Map(), gatewayAccounts, doors: await readDoorFiles(gatewayAccounts) };
  const res = await (on ?? ormRequired()).execute(
    sql`SELECT tenant, state->>'platformKey' AS k, state->>'modelSupply' AS s, state->>'modelSupplyDailyUsd' AS d, state->'suspended' AS susp, state->'paused' AS paused, state->'plan'->'door' AS door, state->'plan'->'anthropicViaGateway' AS gateway FROM operator_accounts
        WHERE state ? 'platformKey' OR state ? 'modelSupply' OR state ? 'modelSupplyDailyUsd' OR state ? 'suspended' OR state ? 'paused' OR state->'plan' ? 'door' OR state->'plan' ? 'anthropicViaGateway'`,
  );
  const allow = new Set<string>(), deny = new Set<string>(), supplyDenied = new Set<string>();
  const supplyDailyUsd = new Map<string, number>();
  const halted = new Map<string, Halt>();
  const doors = new Map<string, AccountDoor>();
  type Mark = { by?: string; reason?: string; resumedAt?: string };
  const live = (m: Mark | undefined): { by: string; reason?: string } | null => (m && !m.resumedAt ? { by: m.by ?? "", ...(m.reason ? { reason: m.reason } : {}) } : null);
  for (const r of res.rows as { tenant: string; k: string | null; s: string | null; d: string | null; susp: { reason?: string } | null; paused: { account?: Mark; workspaces?: Record<string, Mark> } | null; door: unknown; gateway: unknown }[]) {
    if (r.gateway === true) gatewayAccounts.add(r.tenant);
    const door = parseAccountDoor(r.door);
    if (door !== null) doors.set(r.tenant, door);
    if (r.k !== null) (r.k === "true" ? allow : deny).add(r.tenant);
    if (r.s === "false") supplyDenied.add(r.tenant);
    const d = r.d === null ? NaN : Number(r.d);
    if (Number.isFinite(d) && d >= 0) supplyDailyUsd.set(r.tenant, d);
    const h: Halt = { workspaces: new Map() };
    if (r.susp) h.suspended = r.susp.reason ?? "";
    const acct = live(r.paused?.account);
    if (acct) h.paused = acct;
    for (const [ws, m] of Object.entries(r.paused?.workspaces ?? {})) {
      const l = live(m);
      if (l) h.workspaces.set(ws, l);
    }
    if (h.suspended !== undefined || h.paused || h.workspaces.size) halted.set(r.tenant, h);
  }
  return { allow, deny, supplyDenied, supplyDailyUsd, halted, gatewayAccounts, doors };
}

const G = (reg.gen ??= { started: 0, applied: 0 });

/** Epoch milliseconds for the console, advancing only with the process clock. */
export function settingsLeaseNow(): number {
  return performance.timeOrigin + performance.now();
}

async function readSnapshot(on?: Db) {
  const revision = on ? await readRevision(on) : null;
  const rows = await readSettingRows(on);
  const keys = await readPlatformKeyAccounts(on);
  return {
    inventory: on ? (await on.select().from(bedrockInventory))[0]?.snapshot : undefined,
    revision,
    rows: new Map(rows.map((r) => [r.key, r])),
    version: rows.reduce((n, r) => Math.max(n, r.version), 0),
    platformKey: keys.allow,
    platformKeyDenied: keys.deny,
    supplyDenied: keys.supplyDenied,
    supplyDailyUsd: keys.supplyDailyUsd,
    halted: keys.halted,
    gatewayAccounts: keys.gatewayAccounts,
    doors: keys.doors,
  };
}

/** Read settings, grants and their revision from the same database snapshot.
 *  Overlapping reads can finish out of order. The newest revision wins;
 *  for the file store and ties, prefer the newer load. */
export async function loadSettings(): Promise<boolean> {
  const at = settingsLeaseNow();
  const gen = ++G.started;
  try {
    const next = databaseEnabled()
      ? await ormRequired().transaction((tx) => readSnapshot(tx), { isolationLevel: "repeatable read", accessMode: "read only" })
      : await readSnapshot();
    const current = reg.snap?.revision;
    const newer = next.revision != null && current != null && next.revision !== current
      ? next.revision > current
      : gen >= G.applied;
    if (newer) {
      reg.snap = { ...next, at: Math.max(at, reg.snap?.at ?? 0) };
      G.applied = Math.max(gen, G.applied);
    }
    reg.warned = false;
    return true;
  } catch (err) {
    if (!reg.warned) opsError("settings.unreadable", err, { outcome: reg.snap ? "kept_last" : "environment" });
    reg.warned = true;
    return false;
  }
}

/** A change to the settings or to an account's operator grants is announced
 *  here (FOL-476), in the write's own transaction, with "settings" or
 *  "grants": every pod reads it on commit instead of at its next poll. The
 *  writers are this repository's (operator state, admin.ts) and the hosted
 *  console's (platform_settings, foldrun-admin settings-admin.ts). */
export const SETTINGS_CHANNEL = "foldrun_settings";

export async function announceSettings(on: Db, what: "settings" | "grants"): Promise<void> {
  await on.execute(sql`SELECT pg_notify(${SETTINGS_CHANNEL}, ${what})`);
}

/** A notice or periodic heartbeat confirms both sets of rows. Only a
 *  matching database revision can renew the lease without reading them. */
export async function pollSettings(): Promise<void> {
  const at = settingsLeaseNow();
  try {
    const revision = databaseEnabled() ? await readRevision(ormRequired()) : null;
    if (revision === null || !reg.snap || reg.snap.revision !== revision) {
      await loadSettings();
      return;
    }
    reg.snap.at = Math.max(reg.snap.at, at);
    reg.warned = false;
  } catch (err) {
    if (!reg.warned) opsError("settings.poll_failed", err, { outcome: "kept_last" });
    reg.warned = true;
  }
}

/** Load now and keep polling. Idempotent; the timer never holds a process open. */
export async function startSettings(): Promise<void> {
  await loadSettings();
  if (reg.poll) return;
  reg.unlisten = listen(
    SETTINGS_CHANNEL,
    (what) => {
      if (what === "settings" || what === "grants") void pollSettings();
    },
    // Whatever changed before LISTEN took effect went unheard.
    { up: () => void pollSettings() },
  );
  // While LISTEN is in effect every writer announces itself (this repository's
  // operator state, the console's settings), so the poll is a safety net: one
  // look in RECONCILE_EVERY_TICKS. Without LISTEN, every tick, as before.
  let tick = 0;
  reg.poll = setInterval(() => {
    if (pollDue(listening(SETTINGS_CHANNEL), ++tick)) void pollSettings();
  }, SETTINGS_POLL_MS);
  reg.poll.unref?.();
}

/** While LISTEN is in effect the poll looks once in this many ticks: a third
 *  of PLATFORM_KEY_MAX_AGE_MS (40 s at 2 min and 10 s ticks). The poll is what
 *  renews the lease (reg.snap.at), and a lease older than the limit grants no
 *  platform key and no foldrun models, so it renews three times within it and
 *  one slow or failed look costs nothing (a Kubernetes node renews its lease
 *  every 10 s against 40 s). At 5 minutes every model call was refused
 *  "settings could not be confirmed" for 3 minutes in 5 (dev, 28 Nov 2026). */
export const RECONCILE_EVERY_TICKS = Math.max(1, Math.floor(PLATFORM_KEY_MAX_AGE_MS / 3 / SETTINGS_POLL_MS));

/** Is this tick's look due? Every tick without LISTEN; one in
 *  RECONCILE_EVERY_TICKS with it (the writers announce, the poll only catches
 *  what a missed notice left behind). */
export function pollDue(isListening: boolean, tick: number): boolean {
  return !isListening || tick % RECONCILE_EVERY_TICKS === 0;
}

/** Stop looking for changes (shutdown, tests). A later start begins again. */
export function stopSettings(): void {
  if (reg.poll) clearInterval(reg.poll);
  reg.poll = null;
  reg.unlisten?.();
  reg.unlisten = undefined;
}

/** Forget the snapshot (tests; a write reloads instead). */
export function resetSettingsSnapshot(): void {
  reg.snap = null;
  Object.assign(G, { started: 0, applied: 0 });
}

/**
 * True when the platform tried to read its settings and has nothing: the
 * store would not answer and there is no earlier snapshot to keep. Not
 * "never tried" (a test, a laptop): that reads the environment, as it
 * always has. Charging code asks, so a price is never silently taken from
 * a variable an operator already replaced with a console row.
 */
export function settingsUnavailable(): boolean {
  return G.started > 0 && reg.snap === null;
}

/** The snapshot's version (largest row version; 0 with none). */
export function settingsVersion(): number {
  return reg.snap?.version ?? 0;
}

/** When the snapshot was last confirmed against the store, or null. */
export function settingsLoadedAt(): number | null {
  return reg.snap?.at ?? null;
}

// -------------------------------------------------------------- reading

export type SettingSource = "row" | "env" | "default";

/**
 * What the environment variable `env` would say, with the operator's row
 * laid over it: the row's value spelled as the variable would be, else the
 * variable itself. Every call site converted from process.env reads through
 * this and keeps its own parsing and fallback, so with no rows nothing
 * changes. A variable no setting owns reads straight through.
 */
export function settingText(env: string): string | undefined {
  const def = reg.byEnv.get(env);
  const row = def ? reg.snap?.rows.get(def.key) : undefined;
  if (def && row && row.value !== null) return envText(def, row.value);
  return def?.consoleOnly ? undefined : process.env[env];
}

/** process.env with the operator's rows laid over it, for code that takes
 *  an `env` object (roomLimits, scheduleSpreadMs). */
export function settingsEnv(): NodeJS.ProcessEnv {
  return new Proxy(process.env, {
    get: (target, prop) => (typeof prop === "string" ? settingText(prop) : Reflect.get(target, prop)),
  });
}

/** A row as read, with no setting behind it: what the platform wrote down for
 *  itself beside the operator's settings (hosted: new-claude.ts). */
export function settingsRow(key: string): SettingRow | undefined {
  return reg.snap?.rows.get(key);
}

/** One key, typed: the row, else the environment as the code reads it, else
 *  the registry's default. */
export function setting(key: string): SettingValue | null {
  const def = reg.defs.get(key);
  if (!def) throw new Error(`no setting ${key}`);
  return effectiveOf(def).value;
}

export function anthropicViaGateway(tenant: string, now = settingsLeaseNow()): boolean {
  const snap = reg.snap;
  return !!snap && now - snap.at <= PLATFORM_KEY_MAX_AGE_MS && snap.gatewayAccounts.has(tenant);
}

/** Other catalogue providers keep their own credentials and transport. */
export function usesBedrockSupply(provider: string): boolean {
  return provider === "anthropic" || provider === "bedrock";
}

/** Providers a wallet call reaches on the platform's own key while wallet
 *  inference is on Bedrock (owner, 1 Jan 2027: Z.ai, which Bedrock does not
 *  serve us). Metered at the price list and paid from credits as before Bedrock. */
export function walletKeySupply(provider: string): boolean {
  return provider === "zai";
}

/** Registered only by the hosted build. Snapshot once for each inference. */
export function walletBedrockEnabled(): boolean {
  return !!settingDef("models.wallet_bedrock") && setting("models.wallet_bedrock") === true;
}

function effectiveOf(def: SettingDef, rows: Map<string, SettingRow> | undefined = reg.snap?.rows): { value: SettingValue | null; source: SettingSource } {
  const row = rows?.get(def.key);
  if (row && row.value !== null) return { value: row.value, source: "row" };
  const fromEnv = parseEnvValue(def, process.env[def.env]);
  if (fromEnv !== null) return { value: fromEnv, source: "env" };
  return { value: def.default, source: "default" };
}

export interface EffectiveSetting {
  def: SettingDef;
  value: SettingValue | null;
  source: SettingSource;
  /** The row's version, 0 when there has never been one: what a write's
   *  ifVersion must name. */
  version: number;
  updatedBy: string | null;
  updatedAt: string | null;
  /** The environment variable is set on this process (the fallback). */
  envSet: boolean;
}

/** Every registered key as it stands, from the given rows (default: the
 *  snapshot). */
export function effectiveSettings(rows?: SettingRow[]): EffectiveSetting[] {
  const map = rows ? new Map(rows.map((r) => [r.key, r])) : reg.snap?.rows;
  return settingDefs().map((def) => {
    const row = map?.get(def.key);
    return {
      def,
      ...effectiveOf(def, map),
      version: row?.version ?? 0,
      updatedBy: row?.updatedBy ?? null,
      updatedAt: row?.updatedAt ?? null,
      envSet: (process.env[def.env] ?? "").trim() !== "",
    };
  });
}

/**
 * Would these changes leave the settings consistent? Each value checked
 * against its key, then every rule over the values the change would leave
 * in force (`null` in `changes` is a reset). Nothing is written.
 */
export function validateSettingChanges(changes: Record<string, unknown>, rows?: SettingRow[]): { ok: boolean; errors: { key: string | null; rule?: string; message: string }[]; values: Record<string, SettingValue | null> } {
  const errors: { key: string | null; rule?: string; message: string }[] = [];
  const parsed: Record<string, SettingValue | null> = {};
  for (const [key, raw] of Object.entries(changes)) {
    const def = reg.defs.get(key);
    if (!def) {
      errors.push({ key, message: `no setting ${key}` });
      continue;
    }
    if (raw === null) {
      parsed[key] = null;
      continue;
    }
    const p = parseSettingValue(def, raw);
    if ("error" in p) errors.push({ key, message: p.error });
    else parsed[key] = p.value;
  }
  const map = new Map((rows ?? [...(reg.snap?.rows.values() ?? [])]).map((r) => [r.key, r]));
  const v = (key: string): SettingValue | null => {
    const def = reg.defs.get(key);
    if (!def) return null;
    if (key in parsed) {
      if (parsed[key] !== null) return parsed[key];
      // A reset: what the environment or the default says.
      return effectiveOf(def, new Map()).value;
    }
    return effectiveOf(def, map).value;
  };
  const touched = new Set(Object.keys(parsed));
  for (const rule of reg.rules) {
    if (!rule.keys.some((k) => touched.has(k))) continue;
    const msg = rule.check(v, touched);
    if (msg) errors.push({ key: null, rule: rule.id, message: msg });
  }
  const values: Record<string, SettingValue | null> = {};
  for (const k of touched) values[k] = v(k);
  return { ok: errors.length === 0, errors, values };
}

/** Does moving `key` from `from` to `to` need a typed reason? */
export function needsConfirm(def: SettingDef, from: SettingValue | null, to: SettingValue | null): boolean {
  switch (def.confirm) {
    case undefined:
      return false;
    case "always":
      return true;
    case "on":
      return to === true && from !== true;
    case "off":
      return to === false && from !== false;
    case "lower":
    case "raise": {
      // Where 0 or unset means no limit (retention), that is the top of
      // the scale; elsewhere (a grace period) 0 is the bottom.
      const norm = (x: SettingValue | null) =>
        typeof x !== "number" ? (def.zeroUnlimited ? Infinity : typeof def.default === "number" ? def.default : Infinity) : def.zeroUnlimited && x <= 0 ? Infinity : x;
      const a = norm(from);
      const b = norm(to);
      return def.confirm === "lower" ? b < a : b > a;
    }
  }
}

// ------------------------------------------------------- platform key

/**
 * Is this account allowed the platform's own model credential?
 *
 * Hosted (fail-closed): the operator's per-account lever
 * (operator_accounts.state.platformKey, set in the console) — false refuses
 * whatever else says, true grants — else, for one release while the
 * manifests still state it, an account NAMED in
 * FOLDRUN_PLATFORM_KEY_ACCOUNTS. Unset, empty or "*" names nobody there. A
 * snapshot the store has not confirmed for PLATFORM_KEY_MAX_AGE_MS grants
 * nothing (the environment's names still count: they are not revocable
 * from the console anyway).
 *
 * Self-hosted: the variable as it always was — unset or "*" is every
 * account, since the key is the install owner's own and there is no
 * operator console to grant it with.
 */
export function platformKeyAllowedFor(tenant: string, hosted: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.FOLDRUN_PLATFORM_KEY_ACCOUNTS ?? "").trim();
  const named = raw.split(",").map((t) => t.trim()).filter(Boolean);
  if (!hosted) return !raw || raw === "*" || named.includes(tenant);
  // A refusal holds until the store says otherwise — an outage must never
  // undo a revocation. A grant holds only while the store keeps answering.
  if (reg.snap?.platformKeyDenied.has(tenant)) return false;
  const fresh = reg.snap && settingsLeaseNow() - reg.snap.at <= PLATFORM_KEY_MAX_AGE_MS;
  if (fresh && reg.snap!.platformKey.has(tenant)) return true;
  return raw !== "*" && named.includes(tenant);
}

/** foldrun's models for one account, as the operator left them: off for
 *  everyone, refused to this account, or on with the day's cap an operator set for it
 *  (USD at the price list; 0 = none, as for everyone else). Fail-closed like the platform key: with no
 *  snapshot, or one the store has not confirmed for PLATFORM_KEY_MAX_AGE_MS,
 *  nothing is granted — a refusal or a switch-off must land within a poll
 *  even through an outage. Without a database (a test, a self-host) the
 *  snapshot is the settings file's and the levers are empty. */
export function supplyStanding(tenant: string, now = settingsLeaseNow()): { ok: true; dailyUsd: number } | { ok: false; reason: string; /** Passing: ask again. */ moment?: true } {
  if (setting("models.supply.enabled") !== true) return { ok: false, reason: "foldrun's models are switched off on this platform" };
  const snap = reg.snap;
  if (!snap || (databaseEnabled() && now - snap.at > PLATFORM_KEY_MAX_AGE_MS)) {
    return { ok: false, reason: "models are unavailable for a moment. Try again in a few seconds", moment: true };
  }
  if (snap.supplyDenied.has(tenant)) return { ok: false, reason: "foldrun's models are not available to this organization — contact support" };
  // No platform-wide daily amount (owner, 24 Dec 2026): only the operator's
  // own for one organization. A stored models.supply.daily_usd is ignored.
  return { ok: true, dailyUsd: snap.supplyDailyUsd.get(tenant) ?? 0 };
}

/** For tests: the supply levers on the snapshot. */
export function setSupplyLeversForTest(denied: string[], daily: Record<string, number> = {}): void {
  reg.snap ??= { rows: new Map(), revision: null, version: 0, platformKey: new Set(), platformKeyDenied: new Set(), supplyDenied: new Set(), supplyDailyUsd: new Map(), halted: new Map(), gatewayAccounts: new Set(), doors: new Map(), at: settingsLeaseNow() };
  reg.snap.supplyDenied = new Set(denied);
  reg.snap.supplyDailyUsd = new Map(Object.entries(daily));
  reg.snap.at = settingsLeaseNow();
}

/** The accounts the snapshot holds as granted (the console's view). */
export function platformKeyAccounts(): string[] {
  return [...(reg.snap?.platformKey ?? [])].sort();
}

/** For tests: set the snapshot's platform-key accounts. */
export function setPlatformKeyAccountsForTest(granted: string[], refused: string[] = []): void {
  reg.snap ??= { rows: new Map(), revision: null, version: 0, platformKey: new Set(), platformKeyDenied: new Set(), supplyDenied: new Set(), supplyDailyUsd: new Map(), halted: new Map(), gatewayAccounts: new Set(), doors: new Map(), at: settingsLeaseNow() };
  reg.snap.platformKey = new Set(granted);
  reg.snap.platformKeyDenied = new Set(refused);
  reg.snap.at = settingsLeaseNow();
}

/** For tests: make the snapshot look `ms` old. */
export function ageSnapshotForTest(ms: number): void {
  if (reg.snap) reg.snap.at = settingsLeaseNow() - ms;
}

/** This account's own door at admission (its operator plan's `door`), or
 *  null for the install's settings. From the snapshot every pod keeps of the
 *  operator records (the grants read, refreshed on a notice): admission is on
 *  every run start, so never a statement per call. Fail-closed like the
 *  platform key: with no snapshot, or one the store has not confirmed for
 *  PLATFORM_KEY_MAX_AGE_MS, there is no override — a door is lifted only
 *  while the store keeps saying so, never by an outage. */
export function accountDoor(tenant: string, now = settingsLeaseNow()): AccountDoor | null {
  const snap = reg.snap;
  if (!snap || now - snap.at > PLATFORM_KEY_MAX_AGE_MS) return null;
  return snap.doors.get(tenant) ?? null;
}

/** An account's door forgotten at once (its operator record was deleted):
 *  a new account given the name must not have it until the next read. */
export function forgetAccountDoor(tenant: string): void {
  reg.snap?.gatewayAccounts.delete(tenant);
  reg.snap?.doors.delete(tenant);
}

/** For tests: the snapshot's per-account doors. */
export function setAccountDoorsForTest(doors: Record<string, AccountDoor>): void {
  reg.snap ??= { rows: new Map(), revision: null, version: 0, platformKey: new Set(), platformKeyDenied: new Set(), supplyDenied: new Set(), supplyDailyUsd: new Map(), halted: new Map(), gatewayAccounts: new Set(), doors: new Map(), at: settingsLeaseNow() };
  reg.snap.doors = new Map(Object.entries(doors));
  reg.snap.at = settingsLeaseNow();
}

/** What holds this account's gateway keys and run leases now, from the
 *  snapshot every pod keeps (the grants read, refreshed on a notice): its
 *  suspension, its own pause, or — given a workspace — that workspace's.
 *  Null when nothing does, and with no snapshot yet (the first read is at
 *  boot; the model door refuses without one anyway). */
export function haltedAccount(tenant: string, workspace?: string): { kind: "suspended" | "paused"; message: string } | null {
  const h = reg.snap?.halted.get(tenant);
  if (!h) return null;
  if (h.suspended !== undefined) return { kind: "suspended", message: `organization ${tenant} is suspended${h.suspended ? `: ${h.suspended}` : ""}` };
  if (h.paused) return { kind: "paused", message: `organization ${tenant} is paused${h.paused.by ? ` by ${h.paused.by}` : ""}${h.paused.reason ? `: ${h.paused.reason}` : ""}` };
  const w = workspace ? h.workspaces.get(workspace) : undefined;
  if (w) return { kind: "paused", message: `project ${workspace} is paused${w.by ? ` by ${w.by}` : ""}${w.reason ? `: ${w.reason}` : ""}` };
  return null;
}


export function bedrockSnapshot() {
  return { inventory: reg.snap?.inventory, config: reg.snap?.rows.get("models.bedrock") };
}

/** Install a discovered snapshot without a live control plane in gateway tests. */
export function setBedrockSnapshotForTest(inventory?: import("./bedrock-catalogue.ts").Inventory, config?: SettingRow) {
  if (!reg.snap) throw new Error("Load settings before installing test inventory");
  reg.snap.inventory = inventory;
  if (config) reg.snap.rows.set("models.bedrock", config);
  else reg.snap.rows.delete("models.bedrock");
}
