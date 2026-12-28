// The name koder is retired (owner, 28 Dec 2026: "we can retire koder and use
// cloudagent"): CloudAgent's command and coding agent are `cloudagent`,
// foldrun's are `foldrun` and `foldrun code`. Nothing a customer or an
// operator reads may say koder. Comments may (they tell the history), and so
// may the names below, which are values or identifiers, each with its reason.
// Text shared by both brands says "the coding agent" / "a coding session", or
// `foldrun code`, which the brand helpers turn into CloudAgent's word.
//
//   node --test tests/no-koder.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
/** What is read: folders whole, or one file. */
const PLACES = ["src", "gallery", "README.md"];
/** What may stay, and why. An entry nothing uses fails too. */
const ALLOWED: { re: RegExp; why: string }[] = [
  { re: /koder_sessions_at_once/g, why: "the limit's name in stored settings and in the API" },
];

const KODER = /koder|کودر/i;
/** A line that is only a comment: `// …`, `* …`, `/* …`, `{/* …`. */
const COMMENT = /^\s*(?:\/\/|\*|\{?\/\*)/;

function* files(place: string): Generator<string> {
  const full = path.join(ROOT, place);
  if (!fs.existsSync(full)) return;
  if (fs.statSync(full).isFile()) return void (yield place);
  for (const e of fs.readdirSync(full, { withFileTypes: true })) {
    if (["node_modules", ".next", "tests"].includes(e.name)) continue;
    const rel = path.join(place, e.name);
    if (e.isDirectory()) yield* files(rel);
    else if (/\.(tsx?|mts|mjs|js|json|md|py|sh|html|css|yaml|yml)$/.test(e.name)) yield rel;
  }
}

test("nothing a customer or an operator reads says koder", () => {
  const found: string[] = [];
  const used = new Set<RegExp>();
  let read = 0;
  for (const place of PLACES) for (const file of files(place)) {
    read++;
    const code = !/\.(md|json)$/.test(file);
    fs.readFileSync(path.join(ROOT, file), "utf8").split("\n").forEach((line, i) => {
      if (!KODER.test(line) || (code && COMMENT.test(line))) return;
      let left = line;
      for (const { re } of ALLOWED) {
        const next = left.replace(re, "");
        if (next !== left) used.add(re);
        left = next;
      }
      const at = left.search(KODER);
      if (at >= 0) found.push(`${file}:${i + 1}: …${left.slice(Math.max(0, at - 60), at + 60).trim()}…`);
    });
  }
  assert.ok(read > 100, `the scan read ${read} files`);
  assert.deepEqual(found, [], "say the brand's own word: brandFacts(brand).cli / .coder, {cli} / {coder} in a message, or \"the coding agent\"");
  assert.deepEqual(ALLOWED.filter((a) => !used.has(a.re)).map((a) => a.why), [], "an allowed name nothing uses any more: take it out");
});
