// The browse program's environment settings (screen, touch, speed, clock,
// sensors …): its copy of core's table and reader, what it refuses, and — on a
// machine with Google Chrome and Playwright — a page that reads each one back.
//
//   node --test tests/browse-environment.test.ts
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { BROWSE_ENVIRONMENT, ENVIRONMENT_IN_STEP, ENVIRONMENT_LAUNCH_KEYS, ENVIRONMENT_NOT_LIVE, ENVIRONMENT_SCREEN_KEYS, environmentAsks, environmentNotLive, environmentPairProblem, readEnvironmentValue } from "../../foldrun-core/src/browse-environment.ts";
import { GALLERY } from "../src/gallery.ts";

const web = GALLERY.find((t) => t.name === "web")!;
const src = web.extra!.find((f) => f.file === "web/browse.mjs")!.content;
const block = src.slice(src.indexOf("const ENVIRONMENT = ["), src.indexOf("const STEP_TIMEOUT = 20_000;"));
const copy = new Function(`${block}; return { ENVIRONMENT, ENVIRONMENT_IN_STEP, ENVIRONMENT_LAUNCH_KEYS, ENVIRONMENT_NOT_LIVE, ENVIRONMENT_SCREEN_KEYS, environmentAsks, environmentPairProblem, readEnvironmentValue };`)();

test("the tool's table, lists and reader are core's", () => {
  assert.deepEqual(copy.ENVIRONMENT, BROWSE_ENVIRONMENT.map(({ help: _h, examples: _e, ...rest }) => rest));
  assert.deepEqual([copy.ENVIRONMENT_IN_STEP, copy.ENVIRONMENT_LAUNCH_KEYS, copy.ENVIRONMENT_NOT_LIVE, copy.ENVIRONMENT_SCREEN_KEYS], [ENVIRONMENT_IN_STEP, ENVIRONMENT_LAUNCH_KEYS, ENVIRONMENT_NOT_LIVE, ENVIRONMENT_SCREEN_KEYS]);
  const samples = [undefined, null, "", "x", true, "false", 0, 1, 2, "2.5", 6, 21, 500, "1440x900", "1x1", "more", "PRINT", "4g", "offline", "2030-01-31", "2030-01-31T09:00:00+11:00", "2030-13-01",
    "folded", "locked", "blurred", "test", "CERT", "https://a.example.com", "https://a.example.com/x", ["a.ttf"], "a.ttf,b.otf", ["../a.ttf"], [], {},
    { tilt: [1, 2, 3] }, { tilt: ["1", 2, 3], movement: [0, 0, 9] }, { tilt: [999, 0, 0] }, { wind: 1 }, new Date("2030-01-31T09:00:00Z")];
  for (const { key } of [...BROWSE_ENVIRONMENT, { key: "platform" }]) for (const v of samples) assert.deepEqual(copy.readEnvironmentValue(key, v), readEnvironmentValue(key, v), `${key} ${JSON.stringify(v)}`);
  for (const env of [{}, { client_certificate: "A" }, { client_certificate_origin: "https://a.b" }, { network: "4g" as const, scale: 2 }]) {
    assert.equal(copy.environmentPairProblem(env), environmentPairProblem(env));
    assert.deepEqual(copy.environmentAsks(env), environmentAsks(env));
  }
  assert.ok(src.includes(environmentNotLive("${no}")), "a live refusal reads alike");
});

test("the call's argument is offered with every key", () => {
  const help = /\n {2}environment: "([^\n]*)"\n/.exec(web.content)![1]!;
  for (const { key, values } of BROWSE_ENVIRONMENT) {
    assert.ok(help.includes(key), key);
    for (const v of values ?? []) assert.ok(help.includes(v), `${key} ${v}`);
  }
});

const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><meta name="text-scale" content="scale"><p id=o>no script</p><script>
const first = navigator.hardwareConcurrency, m = (q) => matchMedia(q).matches;
const w = (u) => new Promise((ok) => { const k = new Worker(u); k.onmessage = (e) => ok(e.data); setTimeout(() => ok("timeout"), 5000); });
const heard = (type, pick) => new Promise((ok) => { addEventListener(type, (e) => pick(e)[0] != null && ok(pick(e))); setTimeout(() => ok(null), 3000); });
(async () => {
  const workers = Promise.all([w("/w.js"), w(URL.createObjectURL(new Blob(["postMessage(navigator.hardwareConcurrency)"]))), w("/n.js")]);
  const tilt = heard("deviceorientation", (e) => [e.alpha, e.beta, e.gamma]), move = heard("devicemotion", (e) => [e.acceleration?.x, e.acceleration?.y, e.acceleration?.z]);
  const o = { size: [innerWidth, innerHeight, screen.width], dpr: devicePixelRatio, touch: "ontouchstart" in window, coarse: m("(pointer:coarse)"), first, workers: await workers,
    motion: m("(prefers-reduced-motion:reduce)"), contrast: m("(prefers-contrast:more)"), forced: m("(forced-colors:active)"), print: m("print"), year: new Date().getFullYear(),
    rem: getComputedStyle(document.documentElement).fontSize, tilt: await tilt, move: await move };
  for (const k of ["video", "audio"]) try { o[k] = (await navigator.mediaDevices.getUserMedia({ [k]: true })).getTracks()[0].label; } catch (e) { o[k] = e.name; }
  try { const d = new IdleDetector(); await d.start({ threshold: 60000 }); await new Promise((r) => setTimeout(r, 200)); o.idle = [d.userState, d.screenState]; } catch (e) { o.idle = e.name; }
  o.folded = m("(device-posture:folded)");
  const t = performance.now(); await fetch("/x"); o.slow = performance.now() - t > 400;
  document.getElementById("o").textContent = "R=" + JSON.stringify(o) + "=R";
})();
</script>`;

let dir = "", base = "";
let server: http.Server;
const root = (() => { try { return execFileSync("npm", ["root", "-g"], { timeout: 20_000 }).toString().trim(); } catch { return ""; } })();
const chrome = ["/opt/google/chrome/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].some((f) => fs.existsSync(f));
const real = chrome && fs.existsSync(path.join(root, "playwright")) ? false : "no Google Chrome with Playwright here";
before(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "browse-env-")));
  fs.mkdirSync(path.join(dir, "web")); fs.mkdirSync(path.join(dir, "ws", "agents", "a"), { recursive: true });
  fs.writeFileSync(path.join(dir, "ws", "AGENTS.md"), "");
  for (const f of [web.wrapper!, ...web.extra!]) fs.writeFileSync(path.join(dir, "web", path.basename(f.file)), f.content);
  // Refusals need no browser, only a Playwright to load.
  if (!root || !fs.existsSync(path.join(root, "playwright"))) {
    fs.mkdirSync(path.join(dir, "node_modules/playwright"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules/playwright/index.js"), "module.exports = { chromium: {}, firefox: {}, webkit: {}, devices: {} };");
  }
  server = http.createServer((q, r) => {
    const js = { "/w.js": "postMessage(navigator.hardwareConcurrency)", "/n.js": "new Worker('/w.js').onmessage = (m) => postMessage(m.data)" }[q.url!];
    r.setHeader("content-type", js ? "text/javascript" : "text/html");
    r.end(js ?? PAGE);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const browse = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string }>((ok) => {
  const c = spawn(process.execPath, [path.join(dir, "web", "browse.mjs"), ...args], {
    cwd: path.join(dir, "ws", "agents", "a"), stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: dir, ...(root ? { NODE_PATH: root } : {}), ...env },
  });
  let out = "";
  c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
  c.on("close", (code) => ok({ code, out }));
});

test("what cannot be given is refused by name, before a browser opens", async () => {
  const cases: [string[], Record<string, string>, RegExp][] = [
    [["--environment", "nope"], {}, /environment is not valid JSON/],
    [["--environment", '{"platform":"MacIntel"}'], {}, /platform is not an environment setting/],
    [["--environment", '{"screen":"huge"}'], {}, /screen is width x height/],
    [["--environment", '{"client_certificate":"CERT"}'], {}, /needs client_certificate_origin/],
    [["--engine", "firefox", "--environment", '{"cores":4}'], {}, /cores is a Chromium feature/],
    [["--engine", "safari"], { FOLDRUN_BROWSER_ENVIRONMENT: '{"network":"4g"}' }, /network=4g is a Chromium feature/],
    [["--engine", "obscura", "--environment", '{"scale":2}'], {}, /scale is not something obscura can do/],
    [["--live", "true", "--environment", '{"cores":4}'], {}, /cores is given to a browser or page as it opens/],
    [["--environment", '{"fonts":["library/none.ttf"]}'], {}, process.platform === "linux" ? /library\/none\.ttf does not exist/ : /no way to install one for a single browser/],
  ];
  if (!["/opt/microsoft/msedge/msedge", "/Applications/Microsoft Edge.app"].some((f) => fs.existsSync(f))) cases.push([["--engine", "edge"], {}, /Microsoft Edge is not installed here/]);
  for (const [args, env, want] of cases) {
    const { code, out } = await browse(["--url", `${base}/`, ...args], env);
    assert.equal(code, 1, out);
    assert.match(out, want);
  }
});

test("the page, a new tab and their workers read every setting back", { skip: real }, async () => {
  const environment = {
    screen: "1000x700", scale: 2, touch: true, cores: 6, reduced_motion: true, contrast: "more", forced_colors: true, media: "print", network: "fast-3g",
    clock: "2030-01-31T09:00:00", text_size: 1.5, posture: "folded", sensors: { tilt: [10, 20, 30], movement: [1, 2, 3] }, idle: "locked", camera: "test", microphone: "test",
  };
  const want = {
    size: [1000, 700, 1000], dpr: 2, touch: true, coarse: true, first: 6, workers: [6, 6, 6], motion: true, contrast: true, forced: true, print: true, year: 2030, rem: "24px",
    tilt: [10, 20, 30], move: [1, 2, 3], video: "fake_device_0", audio: "Fake Default Audio Input", idle: ["idle", "locked"], folded: true, slow: true,
  };
  const wait = { wait: "text=R=", timeout: 30000 };
  for (const actions of [[wait], [wait, { tab: "new", url: `${base}/two` }, wait]]) {
    const { code, out } = await browse(["--url", `${base}/`, "--engine", "chrome", "--environment", JSON.stringify(environment), "--actions", JSON.stringify(actions)]);
    assert.equal(code, 0, out);
    const got = JSON.parse(/R=(\{.*\})=R/.exec(out)![1]!);
    assert.deepEqual(got, want);
  }
});

test("print stays on with the live view open and across sites", { skip: real }, async () => {
  const read = [{ eval: "'RT=' + matchMedia('print').matches" }, { goto: `${base.replace("127.0.0.1", "localhost")}/two` }, { eval: "'RT=' + matchMedia('print').matches" }];
  const { code, out } = await browse(["--url", `${base}/`, "--engine", "chrome", "--environment", '{"media":"print"}', "--actions", JSON.stringify(read)], { FOLDRUN_LIVE_URL: `${base}/live` });
  assert.equal(code, 0, out);
  assert.deepEqual([...out.matchAll(/action \d+: eval → "RT=(\w+)"/g)].map((m) => m[1]), ["true", "true"], out);
});

test("the call beats the identity, which beats the block", { skip: real }, async () => {
  const { out } = await browse(["--url", `${base}/`, "--engine", "chrome", "--identity", "p", "--environment", '{"scale":2}', "--js", "[innerWidth, devicePixelRatio, 'ontouchstart' in window]"], {
    FOLDRUN_BROWSER_ENVIRONMENT: '{"screen":"500x500","touch":true}', FOLDRUN_BROWSER_IDENTITIES: '{"p":{"environment":"{\\"screen\\":\\"600x600\\",\\"scale\\":3}"}}',
  });
  assert.match(out, /600,\s+2,\s+true/);
});

test("a browse service is not asked for the project's fonts, and gets the certificate's secret", async () => {
  const file = path.join(dir, "web", "browse-remote.mjs");
  const shim = await import(file);
  const u = ["--url", "https://example.com/"];
  assert.match(shim.notServed([...u, "--environment", '{"fonts":["a.ttf"]}'], {}), /fonts/);
  assert.match(shim.notServed(u, { FOLDRUN_BROWSER_ENVIRONMENT: '{"fonts":["a.ttf"]}' }), /fonts/);
  assert.equal(shim.notServed([...u, "--environment", '{"cores":2}'], {}), null);
  const env = { FOLDRUN_BROWSER_ENVIRONMENT: '{"client_certificate":"MY_CERT","client_certificate_origin":"https://a.b"}', MY_CERT: "pem", OTHER: "x" };
  assert.deepEqual(shim.envOf(u, env), { FOLDRUN_BROWSER_ENVIRONMENT: env.FOLDRUN_BROWSER_ENVIRONMENT, MY_CERT: "pem" });
  const { SETTINGS } = await import("../src/browse-service.mjs");
  assert.ok(SETTINGS.has("FOLDRUN_BROWSER_ENVIRONMENT"));
});
