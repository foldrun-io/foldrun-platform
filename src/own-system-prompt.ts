// A customer's own instructions on Claude Code's command line (--system-prompt, --append-system-prompt and their
// -file forms) do not go to a model: only Claude Code's own do (owner, 1 Jan 2027). Appended text is cut off and the
// call goes on with the default prompt. A replaced prompt leaves no default to send, so that call is refused and says
// why: going on without the person's instructions would answer a script wrongly with nobody knowing.
//
// The gateway sees no flag, only the finished prompt, so this reads what Claude Code 2.1.100 to 2.1.358 sends, seen
// on a local server on 1 Jan 2027 with five models. Where the prompt cannot be read for sure, the call goes on: this
// keeps the flags from being used, it is no wall against somebody who copies Claude Code's own words into theirs.

/** Claude Code started on a command line, where the flags are: the terminal, and `claude -p`. Not the editor
 *  extension, the desktop app or an Agent SDK app, which add instructions of their own. */
export function fromClaudeCommandLine(userAgent: string | string[] | undefined): boolean {
  const ua = (Array.isArray(userAgent) ? userAgent[0] : userAgent)?.trim() ?? "";
  return /^claude-(cli|code)\/\S+ \([a-z]+, (cli|sdk-cli)[,)]/i.test(ua) && !/\bagent-sdk\//i.test(ua);
}

/** Sentences of Claude Code's own prompt; any one of them says it is there. */
const DEFAULTS = [
  "IMPORTANT: Assist with authorized security testing",
  "default to the latest and most capable Claude models",
];

/** How Claude Code's own prompt ends, by model and version; appended text comes straight after. A new ending is added
 *  here: until it is, text appended after it is not seen. */
const ENDINGS = [
  "give a recommendation, not an exhaustive survey",
  "work from the context, not intermediate files.",
  "the same as a question asked before any work.",
  "even if it is renamed or called original.",
  "repeating the request or a plain yes isn't that.",
  "as the original tool result may be cleared later.",
  "A signal that pattern-matches to a known failure may have a different cause.",
];
/** How a further part of its own begins, after one of those endings (a model's own advice). */
const MORE = [
  "You are operating autonomously. The user is not watching",
  "The reasoning effort setting changes how much you think",
  "Do build original games, games in a genre",
  "If asked to build a copy of someone else's video game",
  "# Finishing work\nEnding your turn means your work stops",
];
/** What `claude -p` says it is when nothing was appended. */
const NOTHING_ADDED = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
/** The one line Claude Code says who it is with, before its instructions. */
const IDENTITY = new Set([
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
  NOTHING_ADDED,
]);
/** The whole prompt of `claude --bare`. */
const BARE = /^\s*CWD: [^\n]*\nDate: [\d-]+(?=\s|$)/;
const TOKENS_LEFT = /^\s*<total_tokens>\d+ tokens left<\/total_tokens>/;

/** The tools of a working session. Claude Code's helper calls (a title, a hook's question, a web search) have a prompt
 *  of their own and none of these, and are not the person's doing. So `--tools ""` with a replaced prompt looks like
 *  one of them and goes on: refusing a helper call would break everybody's session. */
const WORKING = new Set(["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Agent", "Task", "PowerShell"]);

export const OWN_SYSTEM_PROMPT =
  "your own system prompt is not accepted here: start Claude Code without --system-prompt (or --agent) and put your instructions in CLAUDE.md or in the message.";

type Block = { type?: unknown; text?: unknown };
const textOf = (b: unknown): string => {
  const r = b && typeof b === "object" ? (b as Block) : null;
  return r?.type === "text" && typeof r.text === "string" ? r.text : "";
};

/** Where Claude Code's own prompt ends in `text`, when something follows it; -1 when nothing does, or no ending is known.
 *  Read from the front: appended text that quotes an ending moves nothing (Codex). */
function ownEnd(text: string): number {
  let end = nextEnding(text, 0);
  while (end >= 0 && MORE.some((m) => text.startsWith(`\n\n${m}`, end))) end = nextEnding(text, end);
  if (end < 0) return -1;
  end += TOKENS_LEFT.exec(text.slice(end))?.[0].length ?? 0;
  return text.slice(end).trim() ? end : -1;
}
function nextEnding(text: string, from: number): number {
  const ends = ENDINGS.map((e) => [text.indexOf(e, from), e.length]).filter(([at]) => at >= 0).map(([at, n]) => at + n);
  return ends.length ? Math.min(...ends) : -1;
}

/** What to do with a command-line Claude Code request: nothing (null), refuse it, or send `json` instead. */
export function ownSystemPrompt(json: Record<string, unknown>): { kind: "replaced" } | { kind: "appended"; json: Record<string, unknown> } | null {
  const system = json.system;
  if (!Array.isArray(system)) return null;
  const texts = system.map(textOf);
  // A sub-agent's prompt is its own file's; Claude Code says so in its first block.
  if (texts.some((t) => t.startsWith("x-anthropic-billing-header:") && /\bcc_is_subagent=true\b/.test(t))) return null;
  // The billing header and the "You are Claude Code" line come before the instructions: once each, and only there.
  let at = 0;
  while (at < texts.length && (!texts[at] || texts[at].startsWith("x-anthropic-billing-header:"))) at++;
  const says = texts[at]?.trim();
  if (IDENTITY.has(says)) at++;
  while (at < texts.length && !texts[at]) at++;
  if (at >= texts.length) return null;
  const cut = (i: number, end: number) => ({ kind: "appended" as const, json: { ...json, system: system.map((b, n) => (n === i ? { ...(b as object), text: texts[i].slice(0, end) } : b)) } });
  const bare = BARE.exec(texts[at])?.[0].length;
  if (bare) return texts[at].slice(bare).trim() ? cut(at, bare) : null;
  if (!texts.some((t) => DEFAULTS.some((d) => t.includes(d)))) {
    const tools = Array.isArray(json.tools) ? json.tools.filter((t) => WORKING.has(String((t as { name?: unknown } | null)?.name))) : [];
    // `claude --bare` has two lines for a prompt.
    return tools.length ? { kind: "replaced" } : null;
  }
  if (says === NOTHING_ADDED) return null;
  const last = texts.findLastIndex((t) => t !== "");
  const end = ownEnd(texts[last]);
  return end < 0 ? null : cut(last, end); // the same cut every turn, so the cached prefix stays the same
}
