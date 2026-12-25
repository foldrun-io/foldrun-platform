import test from "node:test";
import assert from "node:assert/strict";
import { claudeName, newestFirst } from "../src/model-choice.ts";

test("a Claude id is shown by its name", () => {
  assert.equal(claudeName("claude-opus-5-6"), "Claude Opus 5.6");
  assert.equal(claudeName("claude-sonnet-5"), "Claude Sonnet 5");
  assert.equal(claudeName("claude-haiku-4-5-20251001"), "Claude Haiku 4.5");
  assert.equal(claudeName("kimi-k3"), null);
});
test("the newest Claude is listed first, other providers after", () => {
  const rows = ["claude-haiku-4-5", "claude-opus-5-6", "claude-sonnet-5", "claude-sonnet-5-6"].map((model) => ({ provider: "anthropic", model }));
  const got = [{ provider: "bedrock", model: "x" }, { provider: "bedrock", model: "a" }, ...rows].sort(newestFirst).map((m) => m.model);
  assert.deepEqual(got, ["claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5", "claude-haiku-4-5", "x", "a"]);
});
