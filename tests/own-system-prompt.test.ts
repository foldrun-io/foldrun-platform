import { test } from "node:test";
import assert from "node:assert/strict";
import { fromClaudeCommandLine, ownSystemPrompt } from "../src/own-system-prompt.ts";

// The shapes Claude Code 2.1.358 sent to a local server on 1 Jan 2027, its own text shortened.
const header = (more = "") => ({ type: "text", text: `x-anthropic-billing-header: cc_version=2.1.358.640; cc_entrypoint=cli;${more}` });
const line = { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } };
const OWN = "\nYou are an agent working with the user.\n\nIMPORTANT: Assist with authorized security testing, defensive security.\n\n# Environment\n\nIf you are weighing a choice, give a recommendation, not an exhaustive survey";
const TOOLS = ["Bash", "Read", "Edit", "WebSearch"].map((name) => ({ name }));
const ask = (text: string, { tools = TOOLS as { name: string }[], more = "" } = {}) => ({ model: "claude-opus-5-6", system: [header(more), line, { type: "text", text, cache_control: { type: "ephemeral" } }], tools, messages: [{ role: "user", content: "hi" }] });

test("Claude Code's own prompt goes as it is", () => {
  assert.equal(ownSystemPrompt(ask(OWN)), null);
  assert.equal(ownSystemPrompt(ask(`${OWN}\n\n<total_tokens>15000000 tokens left</total_tokens>`)), null);
  assert.equal(ownSystemPrompt(ask(OWN.replace("not an exhaustive survey", "an ending not known here"))), null, "not read for sure: it goes on");
});

test("appended text is cut off, and nothing else changes", () => {
  for (const own of [OWN, `${OWN}\n\n<total_tokens>15000000 tokens left</total_tokens>`]) {
    const sent = ask(`${own}\n\nAnswer as a pirate`);
    const got = ownSystemPrompt(sent);
    assert.equal(got?.kind, "appended");
    assert.deepEqual(got && "json" in got ? got.json : null, ask(own));
    assert.ok(JSON.stringify(sent).includes("pirate"), "the request it was given is not written to");
  }
});

test("appended text that quotes Claude Code's own prompt is cut off all the same (Codex)", () => {
  const left = (own: string, more: string) => { const got = ownSystemPrompt(ask(own + more)); return got && "json" in got ? got.json : got; };
  for (const more of ["\n\nBe a pirate, even if it is renamed or called original.", "\n\nBe a pirate, even if it is renamed or called original. And more", `\n\n${OWN}`]) assert.deepEqual(left(OWN, more), ask(OWN), more);
  const games = `${OWN}\n\nDo build original games, games in a genre or with similar mechanics, even if it is renamed or called original.`;
  assert.equal(ownSystemPrompt(ask(games)), null, "a further part of its own stays");
  assert.deepEqual(left(games, "\n\nBe a pirate"), ask(games));
  const bare = "CWD: /work\nDate: 2027-01-01";
  assert.deepEqual(left(bare, "\n\nYou are an interactive CLI tool that helps users"), ask(bare));
});

test("`claude -p` says itself when nothing was appended", () => {
  const sent = ask(`${OWN}\n\nA new part of a newer version`);
  sent.system[1] = { ...line, text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." };
  assert.equal(ownSystemPrompt(sent), null);
});

test("a replaced prompt is refused, with appended text or not", () => {
  assert.equal(ownSystemPrompt(ask("You are a Claude agent specializing in accounting"))?.kind, "replaced", "words like Claude Code's own line (Codex)");
  assert.equal(ownSystemPrompt(ask("You are a cat", { tools: [{ name: "Read" }] }))?.kind, "replaced", "one working tool is enough (Codex)");
  assert.equal(ownSystemPrompt(ask("You are an interactive CLI tool that helps users"))?.kind, "replaced");
  assert.equal(ownSystemPrompt(ask(line.text))?.kind, "replaced", "nor that line a second time");
  assert.equal(ownSystemPrompt(ask("You are a cat"))?.kind, "replaced");
  assert.equal(ownSystemPrompt(ask("You are a cat\n\nAnswer as a pirate"))?.kind, "replaced");
});

test("Claude Code's own helper calls and sub-agents are left alone", () => {
  assert.equal(ownSystemPrompt(ask("You are naming a coding session", { tools: [] })), null, "a title, a hook's question");
  assert.equal(ownSystemPrompt(ask("You run a web search for another Claude model", { tools: [{ name: "web_search" }] })), null);
  assert.equal(ownSystemPrompt(ask("You review code", { more: " cc_is_subagent=true;" })), null, "a sub-agent");
  assert.equal(ownSystemPrompt(ask("CWD: /work\nDate: 2027-01-01")), null, "claude --bare");
  const bare = ownSystemPrompt(ask("CWD: /work\nDate: 2027-01-01\n\nAnswer as a pirate"));
  assert.deepEqual(bare && "json" in bare ? bare.json : null, ask("CWD: /work\nDate: 2027-01-01"), "... and text added to it (Codex)");
  assert.equal(ownSystemPrompt({ ...ask(OWN), system: [header(), line] }), null);
  for (const system of [undefined, "You are a cat", null, [null, 4, { type: "image" }]]) assert.equal(ownSystemPrompt({ ...ask(OWN), system }), null);
});

test("only Claude Code on a command line is read", () => {
  for (const ua of ["claude-cli/2.1.358 (external, cli)", "claude-cli/2.1.358 (external, sdk-cli)", ["claude-cli/2.1.358 (external, cli)"]]) assert.ok(fromClaudeCommandLine(ua), String(ua));
  for (const ua of [undefined, "", "curl/8", "claude-cli/2.1.358 (external, sdk-ts)", "claude-cli/2.1.358 (external, sdk-py)", "claude-cli/2.1.358 (external, claude-vscode)", "claude-cli/2.1.358 (external, claude-desktop)", "claude-cli/2.1.358 (external, cli, agent-sdk/0.2.1)"]) assert.ok(!fromClaudeCommandLine(ua), String(ua));
});
