import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GALLERY, materialiseGallery } from "../src/gallery.ts";
import { readToolDir } from "../../foldrun-core/src/store.ts";
import { parseScripts, runScript } from "../../foldrun-core/src/script-tools.ts";
import type { BrowserEvent } from "../../foldrun-core/src/browser-events.ts";

const web = GALLERY.find(t => t.name === "web")!;
const program = (name: string) => [web.wrapper!, ...web.extra!].find(f => f.file === "web/" + name)!.content;

test("the web dispatcher on the gallery shelf and in a project opts into the browser protocol", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-web-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  materialiseGallery(root);
  for (const scope of ["account", "workspace"] as const) {
    const def = readToolDir(path.join(root, "tools"), scope).web;
    assert.equal(def.kind, "script");
    assert.equal(parseScripts([def.spec])[0].galleryWeb, true);
  }
});

test("an explicitly empty allowlist refuses browse before dispatch", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browse-permissions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "run.mjs"), program("run.mjs"));
  const result = spawnSync(process.execPath, ["run.mjs", "--action", "browse"], {
    cwd: dir, env: { FOLDRUN_WEB_ACTIONS: "" }, encoding: "utf8", timeout: 3000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /may not browse/);
});

test("an operation timeout is catchable, but the whole-call deadline still exits", () => {
  const src = program("browse.mjs");
  const helper = src.slice(src.indexOf("const budget ="), src.indexOf("const playwright = loadPlaywright()"));
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    ${helper}
    startClock(false);
    enter("output");
    await bound(new Promise(() => {}), 5).catch(e => console.log(e.name));
    await bound(new Promise(() => {}), 10_000).catch(() => console.log("swallowed"));
  `], { env: { FOLDRUN_WEB_BUDGET_MS: "250" }, encoding: "utf8", timeout: 3000 });
  assert.equal(result.stdout.trim(), "TimeoutError");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /during output: the call timed out/);
});

test("map and crawl run without the fatal clock, even when the service supplies a budget", () => {
  const src = program("browse.mjs");
  const setup = src.slice(src.indexOf("const budget ="), src.indexOf("// Secrets this call put into the page"));
  for (const mode of ["map", "crawl", "text"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { parseArgs } from "node:util";
      const loadPlaywright = () => ({});
      ${setup}
      enter("cleanup");
      console.log(deadline);
    `, "--", "browse.mjs", "--mode", mode], {
      env: mode === "text" ? {} : { FOLDRUN_WEB_BUDGET_MS: "0" }, encoding: "utf8", timeout: 3000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Infinity");
  }
});

test("a stalled crawl read marks just that page and saves the other workers' progress for resume", t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "browse-crawl-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const src = program("browse.mjs");
  const helper = src.slice(src.indexOf("const budget ="), src.indexOf("const playwright = loadPlaywright()"));
  const crawl = src.slice(src.indexOf('if (values.mode === "crawl") {'), src.indexOf("// ---------------------------------------------------------------- captcha"));
  const run = (limit: number) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import path from "node:path";
      const setTimeout = fn => globalThis.setTimeout(fn, 5);
      ${helper}
      const cwd = process.cwd(), values = { mode: "crawl" }, pageLimit = ${limit}, MAX_CHARS = 10000;
      const startUrl = new URL("https://example.org/"), referer = null, browser = null;
      const robotsRules = () => ({}), allowedBy = () => true, linksOn = () => [], emitPage = s => s;
      const sitemapUrls = () => ({ urls: ["a", "b", "c"].map(p => new URL(p, startUrl).href) });
      function tab() {
        let url;
        return {
          goto: async u => { url = u; return { status: () => 200 }; }, url: () => url,
          waitForLoadState: async () => {}, evaluate: async () => "ok",
          title: async () => url === startUrl.href ? new Promise(() => {}) : "title",
        };
      }
      const page = tab(), context = { newPage: tab, close: async () => {} }, openPage = tab;
      ${crawl}
    `], { cwd, encoding: "utf8", timeout: 3000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(fs.readFileSync(path.join(cwd, "outputs/crawl/state.json"), "utf8"));
  };
  const first = run(3);
  assert.deepEqual(first.index.map((r: { status: unknown }) => r.status), ["error: operation timeout", 200, 200]);
  assert.deepEqual(first.queue, ["https://example.org/c"]);
  const resumed = run(4);
  assert.deepEqual(resumed.index.slice(0, 3), first.index);
  assert.equal(resumed.index[3].url, first.queue[0]);
  assert.deepEqual(resumed.queue, []);
});

test("a covered button and a hidden checkbox fall back to Enter and Space, then vitals survive a stalled load", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browse-actions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of ["engine.mjs", "refusal.mjs", "feed.mjs"]) fs.writeFileSync(path.join(dir, f), program(f));
  fs.writeFileSync(path.join(dir, "browse.mjs"), program("browse.mjs"));
  const mod = path.join(dir, "node_modules/playwright");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, "index.js"), `
    const { EventEmitter } = require("node:events");
    const page = new EventEmitter(), context = new EventEmitter(), browser = new EventEmitter();
    module.exports = { chromium: { launch: async () => browser }, devices: {} };
    const close = async () => {};
    Object.assign(browser, { isConnected: () => true, newContext: async () => context, version: () => "123", close });
    Object.assign(context, { pages: () => [page], addInitScript: async () => {}, close });
    let checked = false, probe;
    const timer = setTimeout;
    // Fire only the stalled read's timer early. Writes get no such timer.
    global.setTimeout = (fn, ms, ...args) => {
      if (probe) {
        console.error(probe, Math.round(ms));
        if (probe === "load" || probe === "read") ms = 1;
        probe = null;
      }
      return timer(fn, ms, ...args);
    };
    const covered = async () => { throw Object.assign(Error("covered"), { name: "TimeoutError" }); };
    let ready = false;
    Date.now = () => ready ? 125_000 : 100_000;
    const late = {
      first: () => late, or: () => late, filter: () => late,
      count: async () => Number(ready),
      waitFor: async () => { probe = "target"; ready = true; },
      hover: async ({ timeout }) => {
        console.error("native", timeout);
        probe = "hover";
        queueMicrotask(() => { probe = null; });
      },
    };
    const loc = {
      first: () => loc, count: async () => 1, click: covered, setChecked: covered,
      evaluate: async () => "button", isChecked: async () => checked,
      press: async key => { console.error("pressed", key); if (key === "Space") checked = true; },
    };
    const stall = () => { probe = "read"; return new Promise(() => {}); };
    let counts = 0;
    const stalled = {
      first: () => stalled, isVisible: stall, isChecked: stall,
      count: async () => ++counts === 2 && process.env.STALL === "count" ? stall() : 1,
    };
    // Simulate a successful native action whose reply comes back late.
    // A competing JS timeout would send a second input through the fallback.
    const slow = { ...loc, first: () => slow, click: async ({ timeout }) => {
      console.error("click timeout", timeout);
      await new Promise(resolve => timer(resolve, 30));
      console.error("clicked once");
    } };
    Object.assign(page, {
      url: () => "https://example.org/", goto: async (_, { timeout }) => { console.error("goto timeout", timeout); return null; }, isClosed: () => false,
      frames: () => [page], locator: sel => sel === "#stalled" ? stalled : sel === "Late" ? late : sel === "#slow" ? slow : loc, waitForTimeout: async () => {},
      keyboard: { press: () => new Promise(() => {}) },
      getByRole: () => late, getByText: () => late,
      waitForLoadState: async state => {
        if (state === "load" && ready) { probe = "load"; return new Promise(() => {}); }
      },
      evaluate: async () => ({ lcp: 123 }),
    });
  `);
  const result = spawnSync(process.execPath, ["browse.mjs", "--url", "https://example.org/", "--mode", "vitals",
    "--actions", JSON.stringify([{ click: "#slow", timeout: 5 }, { click: "#submit" }, { check: "#agree" }, { hover: "Late", timeout: 60_000 }])],
    { cwd: dir, env: { FOLDRUN_BROWSER_MODULES: dir }, encoding: "utf8", timeout: 3000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stderr.match(/pressed \w+/g), ["pressed Enter", "pressed Space"]);
  assert.match(result.stderr, /click timeout 5\nclicked once/);
  // The named control appeared 25s into a 60s action.
  assert.match(result.stderr, /target (59\d{3}|60000)/);
  assert.match(result.stderr, /native 35000/);
  assert.doesNotMatch(result.stderr, /hover \d+/);
  assert.match(result.stderr, /load 30000/);
  assert.match(result.stdout, /"lcp": 123/);
  const short = spawnSync(process.execPath, ["browse.mjs", "--url", "https://example.org/", "--mode", "vitals",
    "--actions", JSON.stringify([{ click: "#slow" }, { goto: "https://example.org/next", timeout: 123 }])],
    { cwd: dir, env: { FOLDRUN_BROWSER_MODULES: dir, FOLDRUN_WEB_BUDGET_MS: "2000" }, encoding: "utf8", timeout: 3000 });
  assert.equal(short.status, 0, short.stderr);
  const times = [...short.stderr.matchAll(/(?:goto|click) timeout (\d+)/g)].map(m => Number(m[1]));
  assert.equal(times.length, 3);
  assert.ok(times[0] <= 2000 && times[1] > 0 && times[1] <= times[0]);
  assert.equal(times[2], 123);
  const stuck = spawnSync(process.execPath, ["browse.mjs", "--url", "https://example.org/",
    "--actions", JSON.stringify([{ press: "", key: "Enter", timeout: 5 }, { click: "#slow" }])],
    { cwd: dir, env: { FOLDRUN_BROWSER_MODULES: dir, FOLDRUN_WEB_BUDGET_MS: "300" }, encoding: "utf8", timeout: 3000 });
  assert.equal(stuck.status, 1, stuck.stderr);
  assert.match(stuck.stderr, /during actions: the call timed out.*outcome_unknown/);
  assert.doesNotMatch(stuck.stderr, /clicked once|action 1:/);
  for (const [STALL, step] of Object.entries({
    count: { expect: "#stalled", gone: true },
    visible: { if: "#stalled", gone: true, then: [{ click: "#slow" }] },
    checked: { get: "#stalled", what: "checked" },
  })) {
    const read = spawnSync(process.execPath, ["browse.mjs", "--url", "https://example.org/", "--mode", "vitals",
      "--actions", JSON.stringify([step, { click: "#slow" }])],
      { cwd: dir, env: { FOLDRUN_BROWSER_MODULES: dir, STALL }, encoding: "utf8", timeout: 3000 });
    assert.equal(read.status, 1, read.stderr);
    assert.match(read.stderr, /action 1: .*failed: operation timeout/);
    assert.doesNotMatch(read.stderr, /clicked once|is gone/);
  }
});

test("a vendor download falls back only after the page has aborted, never on a lost reply", async () => {
  const src = program("browse.mjs");
  const body = src.slice(src.indexOf("async function refetchDownload("), src.indexOf("async function runAction("));
  let aborted = false, gets = 0;
  const fetch = (_: string, { signal }: RequestInit) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => { aborted = true; reject(Error("aborted")); });
  });
  const request = { get: async () => {
    gets++;
    assert.ok(aborted);
    return { ok: () => true, body: async () => Buffer.from("file") };
  } };
  const load = new Function("fetch", "bound", "nativeTimeout", body + "\nreturn refetchDownload;");
  const page = { context: () => ({ request }), evaluate: (fn: (args: unknown) => unknown, args: unknown) => fn(args) };
  const dl = { page: () => page, url: () => "https://example.org/file" };
  const run = load(fetch, (p: Promise<unknown>) => p, () => 5);
  assert.equal((await run(dl)).data.toString(), "file");
  assert.equal(gets, 1);
  const lost = load(fetch, async (_: unknown, cap: number) => {
    assert.ok(cap >= 60_000);
    throw Error("operation timeout");
  }, (ms: number) => ms);
  await assert.rejects(lost({ ...dl, page: () => ({ ...page, evaluate: () => new Promise(() => {}) }) }), /operation timeout/);
  assert.equal(gets, 1);
});

for (const signal of ["disconnected", "crash"]) test(`a mid-action ${signal} ends one call immediately without replay`, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browse-drop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ["run.mjs", "browse.mjs", "engine.mjs", "refusal.mjs", "feed.mjs", "browse-remote.mjs"]) {
    const target = path.join(dir, file);
    fs.writeFileSync(target, program(file));
    const checked = spawnSync(process.execPath, ["--check", target], { encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
  }
  const mod = path.join(dir, "node_modules/playwright");
  fs.mkdirSync(mod, { recursive: true });
  fs.writeFileSync(path.join(mod, "index.js"), `
    const { EventEmitter } = require("node:events");
    const page = new EventEmitter(), context = new EventEmitter(), browser = new EventEmitter();
    module.exports = { chromium: { launch: async () => browser }, devices: {} };
    Object.assign(browser, { isConnected: () => true, newContext: async () => context, version: () => "123" });
    Object.assign(context, { pages: () => [page], addInitScript: async () => {} });
    Object.assign(page, {
      url: () => "https://example.org/", goto: async () => null, waitForLoadState: async () => {}, evaluate: async () => null,
      isClosed: () => false, keyboard: { press: () => {
        require("node:fs").appendFileSync("calls", "1");
        setImmediate(() => {
          ${signal === "crash" ? 'page.emit("crash")' : 'browser.emit("disconnected")'};
          browser.emit("disconnected");
        });
        return new Promise(() => {});
      } }
    });
  `);
  const events: BrowserEvent[] = [];
  const started = performance.now();
  const result = await runScript(dir, { name: "web", galleryWeb: true, run: "run.mjs", args: { action: "", url: "", actions: "" }, description: "", timeout: 8 },
    { action: "browse", url: "https://example.org/", actions: '[{"press":"","key":"Enter"}]' },
    { FOLDRUN_BROWSER_MODULES: dir, FOLDRUN_STEP_MEMORY_BYTES: String(2 ** 30) }, "", {}, null, undefined, e => events.push(e));
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /during actions: the browser crashed or ran out of memory \(step limit 1 GiB\).*outcome_unknown/);
  assert.equal(result.out.match(/browser crashed/g)?.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "calls"), "utf8"), "1");
  assert.equal(events.filter(e => e.kind === "browser.crash").length, 1);
  assert.equal(events.at(-1)?.kind, "browser.crash");
  assert.ok(performance.now() - started < 5000);
});

test("a service stream lost after dispatch cannot fall back to a second local submit", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browse-stream-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ["run.mjs", "browse-remote.mjs"]) fs.writeFileSync(path.join(dir, file), program(file));
  fs.writeFileSync(path.join(dir, "browse.mjs"), 'console.error("unexpected local replay");');
  fs.writeFileSync(path.join(dir, "service.mjs"), `
    globalThis.fetch = async (_, { body, signal }) => {
      const { budgetMs } = JSON.parse(body);
      console.error("dispatch", budgetMs, !!signal);
      return { status: 200, body: (async function* () {
        yield Buffer.from(JSON.stringify({ t: "browser", event: { kind: "browse.phase", phase: "actions" } }) + "\\n");
        throw Error("lost reply");
      })() };
    };
  `);
  const result = spawnSync(process.execPath, ["--import", "./service.mjs", "run.mjs", "--action", "browse",
    "--url", "https://example.org/", "--actions", '[{"click":"submit"}]'], {
    cwd: dir, encoding: "utf8", timeout: 3000,
    env: { FOLDRUN_BROWSE_SERVICE: "https://example.org/service", FOLDRUN_WEB_BUDGET_MS: "1500" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /outcome_unknown/);
  assert.doesNotMatch(result.stderr, /unexpected local replay/);
  const calls = [...result.stderr.matchAll(/dispatch (\d+) true/g)];
  assert.equal(calls.length, 1);
  assert.ok(Number(calls[0][1]) > 0 && Number(calls[0][1]) <= 1500);
});

test("an idle Chromium screencast checks the page before refreshing its frame", async () => {
  const src = program("browse.mjs");
  const watch = src.slice(src.indexOf("async function watchPage("), src.indexOf("async function startLiveView("));
  const liveView = { on: true, lastSent: 100_000 };
  const frames: string[] = [];
  let tick!: () => Promise<void>;
  const start = new Function("liveView", "context", "setInterval", "queueLiveFrame", `
    const isChromium = true, managed = false, bound = p => p, Date = { now: () => 100_000 };
    ${watch}
    return watchPage;
  `)(liveView, { newCDPSession: async () => ({ on() {}, send: async () => {} }) },
    (fn: typeof tick) => { tick = fn; return { unref() {} }; }, (frame: string) => frames.push(frame));
  let responsive = true;
  await start({ isClosed: () => false, screenshot: async () => { if (!responsive) throw Error("lost"); return "jpeg"; } });
  await tick();
  assert.deepEqual(frames, []);
  liveView.lastSent -= 12_000;
  await tick();
  responsive = false;
  await tick();
  assert.deepEqual(frames, ["jpeg"]);
});
