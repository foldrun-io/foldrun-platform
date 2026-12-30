// Core's web-actions registry names web browse's modes and steps and what
// each vendor browser lacks; the tool's program has its own copies. Two
// lists of one fact drift, so this keeps them equal.
//
//   node --test tests/gallery-web-actions.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { GALLERY } from "../src/gallery.ts";
import { BROWSE_MODES, BROWSE_STEPS } from "../../foldrun-core/src/web-actions.ts";
import { BROWSER_APIS } from "../../foldrun-core/src/providers.ts";

const program = GALLERY.find((t) => t.name === "web")!.extra!.find((f) => f.file === "web/browse.mjs")!.content;
const list = (name: string) => {
  const m = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\]`).exec(program);
  assert.ok(m, `${name} in run.mjs`);
  return [...m[1].matchAll(/"([a-z0-9]+)"/g)].map((x) => x[1]);
};

test("core's BROWSE_MODES are the tool's MODES", () => {
  assert.deepEqual([...BROWSE_MODES], list("MODES"));
});

test("core's BROWSE_STEPS are the tool's ACTIONS", () => {
  assert.deepEqual([...BROWSE_STEPS], list("ACTIONS"));
});

test("each vendor's lacks is the same in core and in the tool", () => {
  const vendors = /const VENDORS = \{([\s\S]*?)\n\};/.exec(program)![1];
  for (const b of BROWSER_APIS) {
    const block = new RegExp(`\\n  ${b.name}: \\{([\\s\\S]*?)\\n  \\},`).exec(vendors)?.[1] ?? "";
    const m = /lacks: \[([^\]]*)\]/.exec(block);
    const inTool = m ? [...m[1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]) : [];
    assert.deepEqual(inTool, b.lacks ?? [], b.name);
  }
});

// Run the same provider tables the tool runs, with local answers only.
function providers(action: string, callApi: (url: string, init: { body: string }) => unknown) {
  const src = GALLERY.find((t) => t.name === "web")!.extra!.find((f) => f.file === `web/${action}.mjs`)!.content;
  const start = src.indexOf(action === "extract" ? "function attribute(" : "const PROVIDERS =");
  const end = src.indexOf("\n};", start) + 3;
  const responses = action === "answer" ? src.slice(src.indexOf("function fromResponses"), src.indexOf("\n}", src.indexOf("function fromResponses")) + 2) : "";
  return new Function("callApi", "apiKey", "values", "Fail", src.slice(start, end) + "\n" + responses + "\nreturn PROVIDERS;")(callApi, () => "k", {}, Error);
}

test("a cancelled Firecrawl job stops polling", async () => {
  const api = providers("crawl", (_url, init) => init.body ? { id: "c" } : { status: "cancelled" });
  await assert.rejects(api.firecrawl.crawl("https://example.com", 1), /crawl cancelled/);
});

test("Perplexity requests fast effort and reads search results", async () => {
  const api = providers("answer", (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.effort, "fast");
    assert.equal(body.preset, undefined);
    return { output_text: "yes", output: [{ type: "search_results", results: [{ url: "u", title: "t" }] }] };
  });
  assert.deepEqual(await api.perplexity.answer("q"), { text: "yes", sources: [{ url: "u", title: "t" }] });
});

test("Zyte preserves nested items and properties and enforces attribute limits", async () => {
  const api = providers("extract", (_url, init) => ({ customAttributes: { values: JSON.parse(init.body).customAttributes } }));
  const extract = (v: unknown) => api.zyte.extract("u", { properties: { rows: v } });
  const kind = { type: "string", enum: ["a", "b"], description: "category" };
  const attrs = await extract({ type: "array", items: { type: "object", properties: { kind } } });
  assert.deepEqual(attrs.rows.items.properties.kind, kind);
  assert.equal((await api.zyte.extract("u", null, "x".repeat(301))).result.description.length, 300);
  await assert.rejects(extract({ type: "array" }), /items/);
  await assert.rejects(extract({ type: "object" }), /attributes/);
  await assert.rejects(extract({ enum: ["a"] }), /enum/);
  await assert.rejects(api.zyte.extract("u", { properties: Array(21).fill(kind) }), /20 attributes/);
});

test("Parallel collects errors and older events once, across pages and checks", async () => {
  const error = (timestamp: string) => ({ event_type: "error", timestamp, error_message: "busy" });
  const event = (id: string) => ({ event_type: "event", event_id: id, event_date: id, output: "ok" });
  const events: (ReturnType<typeof error> | ReturnType<typeof event>)[] = [error("3"), error("2")];
  const api = providers("monitor", (url) => url.includes("cursor=") ? { events: [event("1")] } : { events, next_cursor: "more" });
  const st = { vendorId: "m" };
  const dates = async () => (await api.parallel.check(st)).items.map((item: { date: string }) => item.date);
  assert.deepEqual(await dates(), ["3", "2", "1"]);
  assert.deepEqual(await dates(), []);
  events.unshift(error("4"));
  assert.deepEqual(await dates(), ["4"]);
  events.unshift(event("5"));
  assert.deepEqual(await dates(), ["5"]);
  assert.deepEqual(await dates(), []);
});

test("Parallel reaches older errors beyond five pages before saving its checkpoint", async () => {
  const api = providers("monitor", (url) => {
    const page = Number(new URL(url).searchParams.get("cursor") ?? 1);
    return { events: [{ event_type: "error", timestamp: String(page) }], next_cursor: page < 6 ? String(page + 1) : null };
  });
  const st = { vendorId: "m" };
  assert.equal((await api.parallel.check(st)).items.length, 6);
  assert.deepEqual((await api.parallel.check(st)).items, []);
});

test("a monitor with more changes than it shows keeps the whole list in its file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "monitor-"));
  const cwd = path.join(root, "agents", "a"), file = path.join(root, "state", "web-monitor", "m.json");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ watching: "q", vendorId: "v" }));
  fs.writeFileSync(path.join(root, "monitor.mjs"), GALLERY.find((t) => t.name === "web")!.extra!.find((f) => f.file === "web/monitor.mjs")!.content);
  // Every request is answered here; nothing leaves this machine.
  fs.writeFileSync(path.join(root, "answers.mjs"), `const events = Array.from({ length: 150 }, (_, i) => ({ event_type: "error", timestamp: "t" + i, error_message: "busy" }));
globalThis.fetch = async () => Response.json({ events });`);
  const out = execFileSync(process.execPath, ["--import", pathToFileURL(path.join(root, "answers.mjs")).href, path.join(root, "monitor.mjs"), "--query", "q", "--name", "m"], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, FOLDRUN_WEB_MONITOR_VIA: "parallel", PARALLEL_API_KEY: "k" } });
  assert.match(out, /150 changes[\s\S]*and 50 more \(all in /);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).changes.length, 150);
  fs.rmSync(root, { recursive: true });
});

test("a PDF step takes A4 or the page's own @page size, and nothing else (FOL-287)", async () => {
  // The tool's own two cases, run with a page that only notes what it was asked for: no browser needed.
  const cases = [...program.matchAll(/\n( *)case "pdf":[\s\S]*?\n\1(?=case ")/g)].map((m) => m[0]);
  assert.equal(cases.length, 2, "the check and the step");
  const check = new Function("step", "fail", `const v = step.pdf, n = 1, isSel = (x) => typeof x === "string", insideCwd = () => {}; switch ("pdf") { ${cases[0]} }`);
  const refused = (step: unknown) => { let why = ""; check(step, (m: string) => { why = m; }); return why; };
  assert.match(refused({ pdf: "outputs/a.pdf", size: "letter" }), /pdf size is "a4" \(the default\) or "css"/);
  for (const size of [undefined, "a4", "css"]) assert.equal(refused({ pdf: "outputs/a.pdf", size }), "");
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const draw = new AsyncFunction("step", "page", "path", "fs", `const v = step.pdf, cwd = "/w", t = {}, insideCwd = (x) => path.join(cwd, x), bound = (x) => x; switch ("pdf") { ${cases[1]} }`);
  const asked = async (step: { pdf: string; size?: string }) => {
    let options: Record<string, unknown> = {};
    await draw(step, { pdf: async (o: Record<string, unknown>) => { options = o; } }, path, { mkdirSync() {}, existsSync: () => true });
    return [options.format, options.preferCSSPageSize];
  };
  assert.deepEqual(await asked({ pdf: "outputs/a.pdf" }), ["A4", undefined]);
  assert.deepEqual(await asked({ pdf: "outputs/a.pdf", size: "css" }), ["A4", true]);
});
