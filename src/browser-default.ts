import { GALLERY } from "./gallery.ts";

// Hosted preference only. An explicit engine, identity or build wins.
export const hostedBrowserDefault = () => process.env.FOLDRUN_BROWSER_DEFAULT === "chromium" ? "chromium" : "chrome";
export function engineProgram(): string {
  const engine = GALLERY.find(t => t.name === "web")?.extra?.find(f => f.file === "web/engine.mjs");
  if (!engine) throw Error("the gallery has no web/engine.mjs");
  return engine.content;
}
