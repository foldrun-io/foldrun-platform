// When each shared runtime entry was last used: written as steps report it
// (run-k8s.ts), read by the janitor (runtime-warm.ts).
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";

const usedFile = () => path.join(dataRoot(), ".runtime-shared-used.json");
export const used = new Map<string, number>();
let usedFlushed = 0;

/**
 * A step reported "runtime <fp>: shared". The run pod cannot touch the entry
 * (its mount is read-only), so the worker keeps the last-used clock instead,
 * flushed at most once a minute; the janitor below keeps what was used.
 */
export function noteSharedUse(line: string): void {
  const m = /runtime ([0-9a-f]{16}): shared/.exec(line);
  if (!m) return;
  used.set(m[1], Date.now());
  if (Date.now() - usedFlushed < 60_000) return;
  usedFlushed = Date.now();
  try {
    const all = readUsed();
    for (const [fp, at] of used) all[fp] = Math.max(all[fp] ?? 0, at);
    fs.writeFileSync(`${usedFile()}.tmp`, JSON.stringify(all));
    fs.renameSync(`${usedFile()}.tmp`, usedFile());
  } catch {
    // a lost clock only means an entry may be rebuilt a little sooner
  }
}

export function readUsed(): Record<string, number> {
  try {
    return JSON.parse(fs.readFileSync(usedFile(), "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}
