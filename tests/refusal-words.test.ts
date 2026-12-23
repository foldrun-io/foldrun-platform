import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isTransientOverload } from "../../foldrun-core/src/runner.ts";

// A step decides on a refusal's WORDS whether to try again (core runner.ts
// isTransientOverload): money words and "foldrun's models" mean a decision,
// "try again" or a bare 503 a moment. New wording must stay on its side
// (24 Dec 2026: "billing details could not be read" would have ended runs a
// database blip used to delay).
const src = (f: string) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
const said = (status: number, words: string) => `API Error: ${status} ${words}`;

test("a fault that passes reads as one to a step, and the source says those words", () => {
  for (const [file, words] of [
    ["entitlement.ts", "your plan and balance could not be read just now. Nothing was started or charged; try again in a moment"],
    ["settings.ts", "models are unavailable for a moment. Try again in a few seconds"],
    ["gateway-door.ts", "the service could not answer just now. Try again in a few seconds"],
  ] as const) {
    assert.ok(src(file).includes(words), `${file}: ${words}`);
    assert.equal(isTransientOverload(said(503, words)), true, words);
  }
});

test("a 503 that no retry changes says foldrun's models, so a step does not repeat it", () => {
  const lines = src("gateway-door.ts").split("\n").filter((l) => l.includes("trying again will not help") && l.includes("no_supply_key"));
  assert.ok(lines.length > 0);
  for (const l of lines) assert.match(l, /foldrun's models/, l.trim().slice(0, 160));
  assert.equal(isTransientOverload(said(503, "foldrun's models: gemini's models are not available right now, and trying again will not help")), false);
});
