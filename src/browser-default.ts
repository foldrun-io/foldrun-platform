import { GALLERY } from "./gallery.ts";

// Hosted preference only. An explicit engine, identity or build wins.
export const hostedBrowserDefault = () => process.env.FOLDRUN_BROWSER_DEFAULT === "chromium" ? "chromium" : "chrome";
/** What browse.mjs imports, mounted beside it. */
export const PROGRAM_IMPORTS = ["engine.mjs", "refusal.mjs", "feed.mjs"] as const;
/** A program browse.mjs imports, from the gallery's web tool: PROGRAM_IMPORTS. */
export function webProgram(name: string): string {
  const program = GALLERY.find(t => t.name === "web")?.extra?.find(f => f.file === `web/${name}`);
  if (!program) throw Error(`the gallery has no web/${name}`);
  return program.content;
}
export const engineProgram = (): string => webProgram("engine.mjs");
