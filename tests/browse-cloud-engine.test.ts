import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { GALLERY } from "../src/gallery.ts";

// Run the shipped programs with different images, without a node, browser or site.
const web = GALLERY.find(t => t.name === "web")!;
function fixture(t: import("node:test").TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of [web.wrapper!, ...web.extra!]) fs.writeFileSync(path.join(dir, path.basename(f.file)), f.content);
  fs.mkdirSync(path.join(dir, "node_modules/playwright"), { recursive: true });
  fs.mkdirSync(path.join(dir, "ext"));
  fs.writeFileSync(path.join(dir, "ext/manifest.json"), "{}");
  fs.writeFileSync(path.join(dir, "image.cjs"), `
    const fs = require("node:fs"), cp = require("node:child_process");
    const chrome = "/opt/google/chrome/chrome", mode = process.env.IMAGE;
    const read = fs.readFileSync, access = fs.accessSync, exists = fs.existsSync;
    fs.readFileSync = (p,...a) => p === "/opt/browser/engines.json" ? JSON.stringify({
      arch: mode === "arm" ? "aarch64" : "x86_64", engines: { chrome: { path: chrome } }
    }) : read(p,...a);
    fs.existsSync = p => p === chrome || exists(p);
    fs.accessSync = (p,...a) => {
      if (p !== chrome) return access(p,...a);
      if (mode === "missing") throw Object.assign(Error("missing"), {code:"ENOENT"});
    };
    cp.spawn = (exe,args) => {
      console.error("spawn", exe, args.find(a => a.startsWith("--user-agent=")));
      const profile = args.find(a => a.startsWith("--user-data-dir=")).split("=")[1];
      fs.writeFileSync(profile + "/DevToolsActivePort", "1234");
      fs.writeFileSync("running", exe);
      return { pid: process.ppid, unref() {} };
    };
    cp.execFileSync = p => p === chrome ? (mode === "bad" ? "Chromium 153.0" : mode === "old" ? "Google Chrome 145.0" : "Google Chrome 154.0") : "Chromium 153.0";
    global.fetch = async url => {
      if (url.href !== "http://pod/json") throw Error("wrong host");
      if (process.env.PROBE_ERROR) throw Error(process.env.PROBE_ERROR);
      return Response.json({ wsEndpointPath: "/" }, { headers: { "x-foldrun-chrome": process.env.POD } });
    };
    require("node:module").syncBuiltinESMExports();
  `);
  fs.writeFileSync(path.join(dir, "node_modules/playwright/index.js"), `
    const E = require("node:events").EventEmitter, page = new E(), ctx = new E(), browser = new E();
    let channel;
    function launch(opts) {
      channel = opts.channel;
      console.error("launch", channel);
      if (process.env.ERROR) throw Error(process.env.ERROR);
      return browser;
    }
    const close = async () => {};
    Object.assign(browser, { isConnected: () => true, version: () => channel === "chrome" ? "154.0" : "153.0",
      contexts: () => [ctx], newContext: async o => { console.error("UA", o.userAgent); return ctx; }, close });
    Object.assign(ctx, { browser: () => browser, pages: () => [page], addInitScript: close, close,
      newCDPSession: async () => null, serviceWorkers: () => [{ url: () => "chrome-extension://test/background.js" }] });
    Object.assign(page, { url: () => process.env.FRESH ? "about:blank" : "https://example.org/", goto: async () => {
        console.error("navigation");
        if (process.env.AFTER) throw Error("page acted");
        return null;
      },
      title: async () => "fixture", screenshot: async opts => require("node:fs").writeFileSync(opts.path, "PNG"),
      isClosed: () => false, waitForTimeout: close, waitForLoadState: close, evaluate: async () => ({ lcp: 123 }) });
    module.exports = { chromium: { launch, executablePath: () => "/chromium",
      connect: async (url, opts) => { console.error(url); return launch(JSON.parse(opts.headers["x-playwright-launch-options"])); },
      connectOverCDP: async () => {
        channel = require("node:fs").readFileSync("running", "utf8") === "/chromium" ? "chromium" : "chrome";
        return browser;
      },
      launchPersistentContext: async (_, opts) => { launch(opts); console.error("UA", opts.userAgent); return ctx; } }, devices: {} };
  `);
  return (env: Record<string, string> = {}, args: string[] = []) => {
    const result = spawnSync(process.execPath, ["--require", "./image.cjs", "browse.mjs",
      ...args.includes("--mode") ? args : ["--mode", "vitals", "--url", "https://example.org/", ...args]], {
      cwd: dir, encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "pipe", "pipe"],
      env: { FOLDRUN_BROWSER_MODULES: dir, FOLDRUN_BROWSER_DEFAULT: "chrome", FOLDRUN_BROWSE_EVENTS: "1", ...env },
    });
    const launches = result.output[3].trim().split("\n").filter(Boolean).map(s => JSON.parse(s)).filter(e => e.kind === "browser.launch");
    return { ...result, launches, dir };
  };
}

test("full, service and remote launches use the host's binary and UA, before one navigation", t => {
  const run = fixture(t);
  for (const [env, args, engine, fallbackReason] of [
    [{}, [], "chrome"], [{ FOLDRUN_BROWSE_SERVICE_SIDE: "1" }, [], "chrome"],
    [{ FOLDRUN_BROWSE_SERVICE_SIDE: "1", IMAGE: "missing" }, [], "chromium", "missing"],
    [{ FOLDRUN_BROWSE_SERVICE_SIDE: "1", IMAGE: "bad" }, [], "chromium", "incompatible"],
    [{ FOLDRUN_BROWSE_SERVICE_SIDE: "1", IMAGE: "arm" }, [], "chromium", "architecture"],
    [{ IMAGE: "arm" }, [], "chromium", "architecture"], [{ IMAGE: "missing" }, [], "chromium", "missing"],
    [{ IMAGE: "bad" }, [], "chromium", "incompatible"], [{}, ["--extensions", "ext"], "chromium", "extensions"],
    [{ FOLDRUN_BROWSER_WS: "ws://pod/", POD: "stable", IMAGE: "arm" }, [], "chrome"],
    [{ FOLDRUN_BROWSER_WS: "ws://pod/", POD: "missing" }, [], "chromium", "missing"],
    [{ FOLDRUN_BROWSER_WS: "ws://pod/", POD: "architecture" }, [], "chromium", "architecture"],
    [{ FOLDRUN_BROWSER_WS: "ws://pod/", POD: "incompatible" }, [], "chromium", "incompatible"],
    [{ FOLDRUN_BROWSER_DEFAULT: "chromium" }, [], "chromium"],
    [{ FOLDRUN_BROWSER_VERSION: "stable" }, [], "chrome"],
    [{ FOLDRUN_BROWSER_DEFAULT: "" }, [], "chromium"], [{}, ["--browser", "chromium"], "chromium"],
    [{ FOLDRUN_BROWSER_IDENTITIES: '{"desk":{"engine":"chromium"}}' }, ["--identity", "desk"], "chromium"],
    [{ FOLDRUN_BROWSER_ENGINE: "chromium" }, ["--engine", "chrome"], "chrome"],
  ] as [Record<string, string>, string[], string, string?][]) {
    const r = run(env, args);
    assert.equal(r.status, 0, r.stderr);
    const major = engine === "chrome" ? "154" : "153";
    assert.deepEqual(r.launches, [{ kind: "browser.launch", requestedEngine: fallbackReason ? "chrome" : engine, engine, version: major + ".0", ...(fallbackReason ? { fallbackReason } : {}) }], r.stderr);
    assert.deepEqual(r.stderr.match(/^launch .+$/gm), ["launch " + engine]);
    assert.match(r.stderr, new RegExp("UA .*Chrome/" + major));
    assert.equal(r.stderr.match(/^navigation$/gm)?.length, 1);
    if (fallbackReason) assert.match(r.stderr, /using Chromium/);
    assert.doesNotMatch(r.stdout, /browser|fallback/i);
  }
});

test("a slim step can retry failed discovery but never an ambiguous launch", t => {
  const run = fixture(t);
  const env = { FOLDRUN_BROWSER_WS: "ws://pod/", FOLDRUN_BROWSER_POD_ONLY: "1", POD: "stable" };
  for (const PROBE_ERROR of ["Timeout", "ECONNRESET"]) {
    const r = run({ ...env, PROBE_ERROR, FOLDRUN_BROWSER_POD_CALL: "probe" });
    assert.equal(r.status, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, "probe"), "utf8")), { state: "unreachable", error: PROBE_ERROR });
    assert.doesNotMatch(r.stderr, /^launch |^navigation$/m);
  }
  const r = run({ ...env, ERROR: "ECONNRESET", FOLDRUN_BROWSER_POD_CALL: "connect" });
  assert.equal(r.status, 1);
  assert.deepEqual(r.stderr.match(/^launch .+$/gm), ["launch chrome"]);
  assert.equal(fs.existsSync(path.join(r.dir, "connect")), false);
});

test("a call-level build pin requests the full image before looking for a binary", t => {
  const r = fixture(t)({ FOLDRUN_BROWSER_WS: "ws://pod/", FOLDRUN_BROWSER_POD_ONLY: "1", FOLDRUN_BROWSER_POD_CALL: "pin" }, ["--version", "153"]);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, "pin"), "utf8")).state, "needs-full");
  assert.doesNotMatch(r.stderr, /unavailable|^launch |^navigation$/m);
});

test("missing pins and launch failures never dispatch a second browser", t => {
  const run = fixture(t);
  for (const version of ["stable", "not-installed"]) {
    const r = run({ IMAGE: "missing", FOLDRUN_BROWSER_VERSION: version, FOLDRUN_BROWSER_ENGINE: "chrome" });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stderr, /^launch |^navigation$/m);
  }
  for (const ERROR of ["OOM", "Timeout", "policy denied", "profile in use"]) {
    const r = run({ ERROR });
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.stderr.match(/^launch .+$/gm), ["launch chrome"]);
  }
});

test("live sessions preserve the real executable, version and fallback across reattachment", t => {
  for (const IMAGE of ["stable", "missing", "bad", "arm", "old"]) {
    const run = fixture(t);
    const { dir } = run();
    const env = { FOLDRUN_BROWSER_LIVE_ROOT: dir };
    const args = ["--live", "true"];
    const first = run({ ...env, IMAGE, FRESH: "1" }, args);
    assert.equal(first.status, 0, first.stderr);
    const info = JSON.parse(fs.readFileSync(path.join(dir, "live-live/live.json"), "utf8"));
    const chrome = IMAGE === "stable";
    assert.equal(info.exe, chrome ? "/opt/google/chrome/chrome" : "/chromium");
    assert.equal(info.browser, chrome ? "chrome" : "chromium");
    assert.equal(info.launch.version, chrome ? "154.0" : "153.0");
    if (IMAGE === "old") assert.equal(info.launch.fallbackReason, "webmcp");
    assert.deepEqual(first.launches, [info.launch]);
    assert.match(first.stderr, new RegExp("spawn " + info.exe + " .*Chrome/" + (chrome ? 154 : 153)));
    assert.equal(first.stderr.match(/^navigation$/gm)?.length, 1);
    const again = run({ ...env, IMAGE: chrome ? "missing" : "stable" }, args);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(again.launches, [info.launch]);
    assert.doesNotMatch(again.stderr, /^(spawn |launch |navigation$)/m);
  }
});

test("a navigation error cannot replay the call in Chromium", t => {
  const r = fixture(t)({ AFTER: "1" });
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.stderr.match(/^launch .+|^navigation$/gm), ["launch chrome", "navigation"]);
});

test("the remote wrapper forwards launch details and leaves screenshot output untouched", t => {
  const { dir } = fixture(t)();
  const event = { kind: "browser.launch", requestedEngine: "chrome", engine: "chromium", version: "153.0", fallbackReason: "missing" };
  fs.writeFileSync(path.join(dir, "reply.mjs"), `
    globalThis.fetch = async (_, { body }) => {
      const { engineSha, env } = JSON.parse(body);
      if (!engineSha || env.FOLDRUN_BROWSER_DEFAULT) throw Error("missing helper hash or step overriding host");
      const bytes = s => Buffer.from(s).toString("base64");
      return new Response([{ t:"start" }, { t:"browser", event:${JSON.stringify(event)} },
        { t:"err", d:bytes("Chrome missing — using Chromium") }, { t:"out", d:bytes("outputs/page.png") },
        { t:"exit", code:0 }].map(row => JSON.stringify(row)).join("\\n"));
    };
  `);
  const r = spawnSync(process.execPath, ["--import", "./reply.mjs", "run.mjs", "--action", "browse",
    "--mode", "screenshot", "--url", "https://example.org/"], { cwd: dir, encoding: "utf8", timeout: 4000,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: { FOLDRUN_BROWSE_SERVICE: "https://example.org/service", FOLDRUN_BROWSE_EVENTS: "1", FOLDRUN_BROWSER_DEFAULT: "chrome" } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "outputs/page.png");
  assert.match(r.stderr, /using Chromium/);
  assert.deepEqual(JSON.parse(r.output[3].trim().split("\n").at(-1)!), event);
});

test("a direct job uses the service image for its screenshot and reports the actual browser", async t => {
  const { programCall, readCallStream } = await import("../src/browse-jobs.ts");
  const { callEnv } = await import("../src/browse-service.mjs");
  const run = fixture(t);
  const input = { url: "https://example.org/", mode: "screenshot" as const };
  const { argv, env } = programCall(input);
  const service = callEnv(env, "test", { egress: "http://proxy:8090" });
  assert.equal(service.env.FOLDRUN_BROWSER_DEFAULT, "chrome");
  for (const IMAGE of ["stable", "missing", "bad", "arm"]) {
    const r = run({ ...service.env, IMAGE }, argv);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr.match(/^navigation$/gm)?.length, 1);
    const file = "outputs/page.png";
    const data = fs.readFileSync(path.join(r.dir, file)).toString("base64");
    const lines = [{ t: "start" }, { t: "browser", event: r.launches[0] }, { t: "file", path: file, d: data }, { t: "exit", code: 0 }];
    const answer = readCallStream(lines.map(row => JSON.stringify(row)), input);
    assert.ok("result" in answer);
    assert.equal(answer.result.browser?.engine, IMAGE === "stable" ? "chrome" : "chromium");
    assert.equal(answer.result.screenshot?.data, Buffer.from("PNG").toString("base64"));
    assert.doesNotMatch(r.stdout, /using Chromium/);
  }
});
