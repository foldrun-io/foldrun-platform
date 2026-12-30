import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
// @ts-expect-error a plain script, no types
import { importLoops } from "../../foldrun-core/scripts/import-loops.mjs";

// billing.ts picks the billing this install carries, and that billing uses
// engine files that ask billing.ts. Turned round, every program would have to
// register its billing at start, and one that forgot would charge nothing. So
// this one import stays, by name. Every other loop is a mistake.
const DOOR: [string, string][] = [["billing.ts", "billing-hosted.ts"]];

test("no file in src needs itself through others, but for the billing door", () => {
  assert.deepEqual(importLoops(path.join(import.meta.dirname, "..", "src"), DOOR), [], "move what both files need into a file of its own (src/meter.ts is one)");
});
