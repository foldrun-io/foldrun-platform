#!/usr/bin/env node
// The betas an unpacked Anthropic SDK names, against the gateway's lists
// (src/gateway-identity.ts, FOL-509). With no folder: the installed
// TypeScript SDK. For Python: `pip download --no-deps anthropic`, unzip the
// wheel and give its folder. Prints the ones in neither list; exits 1 if any.
//
//   node scripts/sdk-betas.mjs [folder…]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Every beta-shaped string in a package's code; model ids are not betas. */
export function betasIn(folder) {
  const found = new Set();
  for (const f of fs.readdirSync(folder, { recursive: true })) {
    if (!/\.(js|mjs|d\.ts|py)$/.test(f)) continue;
    const text = fs.readFileSync(path.join(folder, f), "utf8");
    for (const m of text.matchAll(/(["'`])([a-z][a-z0-9-]*-20\d{2}-\d{2}-\d{2})\1/g)) found.add(m[2]);
  }
  return [...found].sort();
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { ALLOWED_BETAS, OTHER_BETAS } = await import("../src/gateway-identity.ts");
  const folders = process.argv.slice(2);
  if (!folders.length) folders.push(path.join(import.meta.dirname, "../node_modules/@anthropic-ai/sdk"));
  const unknown = folders.flatMap((d) => betasIn(d)).filter((b) => !ALLOWED_BETAS.has(b) && !Object.hasOwn(OTHER_BETAS, b));
  console.log(unknown.length ? `Not in src/gateway-identity.ts:\n${unknown.join("\n")}` : "Every beta is listed.");
  process.exitCode = unknown.length ? 1 : 0;
}
