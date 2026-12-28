// One catalog of refusals (FOL-402, 27 Nov 2026; agreed with Codex): what a
// program shows a person when foldrun says no. Owner: "every error says what
// is going on and a command to handle it."
//
// The body stays Anthropic's shape exactly — status, error.type,
// error.message, request_id — because every client already parses it, and
// Claude Code shows error.message as it is. So the message alone must be
// enough: what to do first, then what happened. Beside Anthropic's fields,
// error.foldrun carries the same for a program to use:
//
//   { code, fix, command?, command_kind?: "diagnose" | "repair", docs? }
//
// A command is a fixed template of a command the CLI has, written here —
// never text from a request or a setting, and never a shell line. Used by
// the gateway door (gateway-door.ts fail) and the web API's error body
// (foldrun-web server/error-shape.ts) for the codes listed here; a code not
// listed keeps its message as it was.

import { sayInBrand } from "./brand-words.ts";
import { brandDocsLink, type Brand } from "./team-brand.ts";

export type CommandKind = "diagnose" | "repair";

export interface CatalogEntry {
  /** One line: what to do, action first, no full stop. */
  fix: string;
  /** An existing CLI command that diagnoses or repairs it. */
  command?: string;
  command_kind?: CommandKind;
  /** Where it is explained. */
  docs?: string;
}

export interface FoldrunError extends CatalogEntry {
  code: string;
}

const DOCS = "https://docs.foldrun.io/api#errors";

const signIn: CatalogEntry = { fix: "Sign in again, or use a current key", command: "foldrun login", command_kind: "repair", docs: DOCS };

/** Every code with a fix. Keep each fix short: it leads the message. */
export const ERROR_CATALOG: Readonly<Record<string, CatalogEntry>> = {
  // Who is calling
  no_key: { fix: "Send your foldrun key as x-api-key or Authorization: Bearer", command: "foldrun login", command_kind: "repair", docs: DOCS },
  key_unknown: signIn,
  key_revoked: signIn,
  key_expired: signIn,
  unauthorized: signIn,
  no_model_grant: { fix: "Use a key with model access", command: "foldrun keys ls", command_kind: "diagnose", docs: DOCS },
  not_gateway_key: { fix: "Use a key made for model calls", command: "foldrun keys ls", command_kind: "diagnose", docs: DOCS },
  // Money: the plan, then the wallet
  subscription_required: { fix: "Choose a plan", command: "foldrun billing plans", command_kind: "repair", docs: DOCS },
  // A brand that sells no plan (owner, 15 Dec 2026): the wallet is the way in.
  top_up_required: { fix: "Top up credits to start", command: "foldrun billing", command_kind: "diagnose", docs: DOCS },
  // An older login key on a team that pays as it goes: a new key is the one kind, paid from the wallet.
  // A run started on a plan that ended mid-run, on a team that now pays as it goes.
  plan_ended: { fix: "Run it again: it is now paid from credits", command: "foldrun billing", command_kind: "diagnose", docs: DOCS },
  // An older login key on a team that pays as it goes and has paid nothing in yet: both steps.
  login_key_unfunded: { fix: "Top up credits, then sign in again for a new key", command: "foldrun billing", command_kind: "diagnose", docs: DOCS },
  login_key_retired: { fix: "Sign in again for a new key", command: "foldrun login", command_kind: "repair", docs: DOCS },
  allowance_used: { fix: "See your plan's limits", command: "foldrun billing plans", command_kind: "diagnose", docs: DOCS },
  // No top-up named: this is said only where credits have no route to the model.
  plan_window_full: { fix: "See your plan's limits", command: "foldrun billing plans", command_kind: "diagnose", docs: DOCS },
  model_not_in_plan: { fix: "Pick a model your plan includes, or top up the wallet", command: "foldrun billing plans", command_kind: "diagnose", docs: DOCS },
  extra_usage_unfunded: { fix: "Top up credits", command: "foldrun billing", command_kind: "diagnose", docs: DOCS },
  wallet_only_unfunded: { fix: "Top up credits", command: "foldrun billing", command_kind: "diagnose", docs: DOCS },
  // Plan-neutral: a brand that sells no plan gets it too (owner, 15 Dec 2026); the message says whether a plan is offered.
  login_share: { fix: "See your plan's limits", command: "foldrun billing plans", command_kind: "diagnose", docs: DOCS },
  payment_required: { fix: "Check your credits", command: "foldrun billing", command_kind: "diagnose", docs: DOCS },
  plan_limit: { fix: "Check the organization limit and free a place or request more room", command: "foldrun organization limits", command_kind: "diagnose", docs: DOCS },
  // How fast
  key_limit: { fix: "This key has reached a limit set on it", command: "foldrun keys ls", command_kind: "diagnose", docs: DOCS },
  organization_daily_limit: { fix: "Wait for the organization's daily limit to reset, or contact support to raise it", docs: DOCS },
  rate_limited: { fix: "Slow down and retry after the Retry-After seconds", docs: DOCS },
  too_many_open: { fix: "Wait for a call to finish, then retry", docs: DOCS },
  // What was asked
  too_large: { fix: "Send a smaller request (compact the conversation, or attach less)", docs: DOCS },
  model_unavailable: { fix: "Pick a model foldrun offers", command: "foldrun organization model prices", command_kind: "diagnose", docs: DOCS },
  no_supply_key: { fix: "Pick a model from another provider for now", command: "foldrun organization model prices", command_kind: "diagnose", docs: DOCS },
  // foldrun's side
  unavailable: { fix: "This is a problem on our side", docs: DOCS },
  billing_unreadable: { fix: "Retry in a few seconds", command: "foldrun doctor", command_kind: "diagnose", docs: DOCS },
};

/** The default code for a status, when the refusal names none. */
const BY_STATUS: Record<number, string> = { 401: "unauthorized", 402: "payment_required", 413: "too_large", 429: "rate_limited", 503: "unavailable" };

/** The catalog's entry for a refusal, or null when it has none. */
export function foldrunError(code: string | undefined, status?: number): FoldrunError | null {
  const c = code && ERROR_CATALOG[code] ? code : !code && status !== undefined ? BY_STATUS[status] : undefined;
  const e = c ? ERROR_CATALOG[c] : undefined;
  return c && e ? { code: c, ...e } : null;
}

/** The message, action first: "<fix> (run `<command>`): <what happened>",
 *  what happened kept word for word after the colon. Unchanged when there
 *  is no entry. */
export function actionFirst(message: string, e: FoldrunError | null): string {
  if (!e) return message;
  // A limit reached is a whole sentence already, and the person reading it may be in an app with no terminal
  // (Claude Desktop, 25 Dec 2026). The command stays in the error's own fields.
  if (e.code === "plan_window_full" && message.trim()) return message.trim();
  const what = message.trim();
  const fix = `${e.fix}${e.command ? ` (run \`${e.command}\`)` : ""}`;
  return what ? `${fix}: ${what}` : fix;
}

/** A catalog entry as a brand says it (CloudAgent runbook step 0, 7 Dec
 *  2026): foldrun's as it is; CloudAgent's with its CLI's command, its fix in
 *  its words and its own docs (none when CloudAgent names no docs site).
 *  The field keeps its name, `foldrun`: programs read it. */
export function brandedError(e: FoldrunError | null, brand: Brand): FoldrunError | null {
  if (!e || brand === "foldrun") return e;
  const { docs, ...rest } = e;
  const link = docs ? brandDocsLink(docs, brand) : null;
  return { ...rest, fix: sayInBrand(e.fix, brand), ...(e.command ? { command: sayInBrand(`\`${e.command}\``, brand).slice(1, -1) } : {}), ...(link ? { docs: link } : {}) };
}

/** Anthropic's `error` object for a refusal, with the catalog's fields, in
 *  the brand of the host it is answered on (foldrun unless told).
 *  `verbatim`: the message is not the platform's own words (a provider's
 *  refusal relayed, or one that quotes the caller's input), so it is kept
 *  as it came; only the catalog's fix in front of it is the brand's. */
export function catalogError(type: string, message: string, code: string | undefined, status: number, brand: Brand = "foldrun", opts: { verbatim?: boolean } = {}): Record<string, unknown> {
  const e = brandedError(foldrunError(code, status), brand);
  return { type, message: actionFirst(opts.verbatim ? message : sayInBrand(message, brand), e), ...(code ? { code } : {}), ...(e ? { foldrun: e } : {}) };
}
