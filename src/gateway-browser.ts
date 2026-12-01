/** Claude in Chrome's browser rules, for a model that was not given them.
 *
 *  Signed in to Anthropic, Claude Code gets a synced skill
 *  (`chrome-browser`) that says how to use the extension's tabs: one
 *  `tabs_context_mcp` call first, a tab of its own, the same group for the
 *  whole task. A foldrun key is not an Anthropic account, so no such skill
 *  arrives and the model works from the tool descriptions alone. Those say
 *  `createIfEmpty` "creates a new Window with a new tab group" and say
 *  nothing of reusing it, so a task opened one Chrome window after another
 *  on a tester's Mac (29 Nov 2026).
 *
 *  A request that carries the extension's tab tools gets the rules once, as
 *  a last system block. Anything else goes as it came. */

const TAB_TOOL = /(^|__)tabs_context_mcp$/;

/** Marks the block, so a second pass leaves the body alone. */
export const BROWSER_RULES_MARK = "Claude in Chrome — one browser window per task";

export const BROWSER_RULES = `${BROWSER_RULES_MARK}.
- At the start of the task call tabs_context_mcp with createIfEmpty: true, once, and alone: never in the same turn as another browser call. It makes the "Claude (MCP)" tab group, in a new window, only when none exists.
- Then work inside that group: open a tab with tabs_create_mcp (or use the empty tab it returned) and keep using the same tab IDs, navigating them, for the rest of the task. Do not open another window and do not call tabs_context_mcp with createIfEmpty again, unless a tool says the tab group no longer exists.
- Make browser calls one at a time, waiting for each result. Parallel tab calls each open their own window.
- Close the tabs you created when you are done, unless the person wants them kept.`;

/** The body with the rules added as a last system block when it offers the
 *  extension's tab tools; the same buffer when it does not, already has the
 *  rules (or the skill's own words), or is not a Messages body this can read. */
export function withBrowserRules(body: Buffer | null): Buffer | null {
  if (!body) return body;
  // Cheap test first: most calls have no browser tools.
  if (!body.includes("tabs_context_mcp")) return body;
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
    json = parsed as Record<string, unknown>;
  } catch {
    return body;
  }
  const tools = Array.isArray(json.tools) ? (json.tools as unknown[]) : [];
  const offered = tools.some((t) => {
    const name = t && typeof t === "object" ? (t as Record<string, unknown>).name : undefined;
    return typeof name === "string" && TAB_TOOL.test(name);
  });
  if (!offered) return body;
  // Already there: our block, or the skill's own words in the conversation.
  const text = body.toString("utf8");
  if (text.includes(BROWSER_RULES_MARK) || text.includes("Starting a session: tab context first")) return body;
  const system = json.system;
  const block = { type: "text", text: BROWSER_RULES };
  let next: unknown[];
  if (system === undefined || system === null || system === "") next = [block];
  else if (typeof system === "string") next = [{ type: "text", text: system }, block];
  else if (Array.isArray(system)) next = [...system, block];
  else return body;
  return Buffer.from(JSON.stringify({ ...json, system: next }));
}
