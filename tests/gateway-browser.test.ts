import { test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_RULES, BROWSER_RULES_MARK, withBrowserRules } from "../src/gateway-browser.ts";

const run = (body: unknown) => JSON.parse(withBrowserRules(Buffer.from(JSON.stringify(body)))!.toString());
const tool = (name: string) => ({ name, description: "x", input_schema: { type: "object", properties: {} } });

test("a request with the extension's tab tools gets the rules as a last system block", () => {
  for (const name of ["mcp__claude-in-chrome__tabs_context_mcp", "tabs_context_mcp"]) {
    const out = run({ model: "m", system: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }], tools: [tool(name)], messages: [] });
    assert.equal(out.system.length, 2);
    assert.deepEqual(out.system[0], { type: "text", text: "a", cache_control: { type: "ephemeral" } });
    assert.equal(out.system[1].text, BROWSER_RULES);
  }
  assert.deepEqual(run({ system: "s", tools: [tool("tabs_context_mcp")] }).system.map((b: { text: string }) => b.text), ["s", BROWSER_RULES]);
  assert.deepEqual(run({ tools: [tool("tabs_context_mcp")] }).system, [{ type: "text", text: BROWSER_RULES }]);
});

test("a second pass, the skill's own words, or no tab tool leaves the body as it came", () => {
  const once = withBrowserRules(Buffer.from(JSON.stringify({ system: "s", tools: [tool("tabs_context_mcp")] })))!;
  assert.equal(withBrowserRules(once), once);
  const skill = Buffer.from(JSON.stringify({ tools: [tool("tabs_context_mcp")], messages: [{ role: "user", content: "## Starting a session: tab context first, then a new tab" }] }));
  assert.equal(withBrowserRules(skill), skill);
  const other = Buffer.from(JSON.stringify({ system: "s", tools: [tool("Bash")] }));
  assert.equal(withBrowserRules(other), other);
  // the name only in a message, not offered as a tool
  const mention = Buffer.from(JSON.stringify({ system: "s", tools: [tool("Bash")], messages: [{ role: "user", content: "tabs_context_mcp" }] }));
  assert.equal(withBrowserRules(mention), mention);
  const bad = Buffer.from("not json tabs_context_mcp");
  assert.equal(withBrowserRules(bad), bad);
  assert.equal(withBrowserRules(null), null);
  assert.ok(BROWSER_RULES.startsWith(BROWSER_RULES_MARK));
});
