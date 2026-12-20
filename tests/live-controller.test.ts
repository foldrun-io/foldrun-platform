import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { runInNewContext } from "node:vm";
import { setTimeout as sleep } from "node:timers/promises";
import { GALLERY } from "../src/gallery.ts";

test("hosted live page keeps casting after return, refreshes a static tab and retains form state", { timeout: 55_000 }, async t => {
  const root = fs.mkdtempSync("/tmp/live-step-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const web = GALLERY.find(t => t.name === "web")!;
  for (const f of web.extra!) fs.writeFileSync(path.join(root, path.basename(f.file)), f.content);
  if (!process.env.FOLDRUN_BROWSER_MODULES) return t.skip("set FOLDRUN_BROWSER_MODULES to exercise installed Chromium");
  const frames: string[] = [], events: string[] = [];
  const captures: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      req.resume();
      const kind = String(req.headers["x-foldrun-live"]);
      events.push(kind);
      if (kind === "frame") {
        captures.push(req.headers);
        frames.push(decodeURIComponent(String(req.headers["x-foldrun-page"])));
      }
      return res.writeHead(204).end();
    }
    res.setHeader("content-type", "text/html");
    res.end('<input id="name"><p>Form</p>' + (req.url === "/" ? '<script>setInterval(()=>document.body.style.background=document.body.style.background==="blue"?"red":"blue",150)</script>' : ""));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const call = (...args: string[]) => promisify(execFile)(process.execPath, ["browse.mjs", "--live", ...args], {
    cwd: root, timeout: 15_000, env: { ...process.env, FOLDRUN_STEP_ATTEMPT_ID: "att_test", FOLDRUN_BROWSER_DEFAULT: "chrome", FOLDRUN_EGRESS: url + "/e/" + "x".repeat(24),
      FOLDRUN_BROWSER_LIVE_ROOT: root, FOLDRUN_BROWSER_LIVE_IDLE_MS: args.includes("short") ? "900" : "15000", SAMPLE_FIELD: "private" },
  });
  try {
    await call("true", "--url", url + "/");
    const n = frames.length;
    await sleep(2100);
    assert.ok(frames.length > n, "changing page between calls");
    const headers = captures.at(-1)!;
    const launch = JSON.parse(String(headers["x-foldrun-browser"]));
    assert.equal(launch.kind, "browser.launch");
    assert.equal(launch.requestedEngine, "chrome");
    assert.equal(launch.engine, headers["x-foldrun-engine"]);
    assert.match(launch.version, /^\d+/);
    if (launch.engine === "chromium") assert.ok(launch.fallbackReason);
    const frame = JSON.parse(String(headers["x-foldrun-frame"]));
    assert.equal(frame.sessionId, headers["x-foldrun-session-id"]);
    assert.equal(frame.generation, Number(headers["x-foldrun-generation"]));
    assert.ok(frame.frameId && frame.pageEpoch && frame.viewport && frame.contentRect);
    await call("true", "--actions", JSON.stringify([{ tab: "new", url: url + "/static" }, { fill: "#name", text: "kept" }]));
    const count = frames.length;
    await sleep(12_000);
    assert.ok(frames.length > count && frames.at(-1) === url + "/static", JSON.stringify(frames));
    assert.ok(events.includes("heartbeat"));
    await call("true", "--expect", JSON.stringify([{ expect: "#name", value: "kept" }]));
    await call("true", "--actions", JSON.stringify([{ fill: "#name", secret: "SAMPLE_FIELD" }]));
    await call("true");
    assert.ok(events.includes("suspend"));
    assert.ok(!events.slice(events.indexOf("suspend")).includes("frame"));
    await call("true", "--url", url + "/safe");
    assert.ok(events.includes("resume"));
    assert.equal(events.filter(e => e === "start").length, 1);
  } finally { await call("end"); }
  assert.equal(events.at(-1), "end");
  await call("true", "--session", "short", "--url", url + "/static");
  await sleep(2200);
  await assert.rejects(call("true", "--session", "short"), /state lost/);
  await call("end", "--session", "short");
});

// The agent's tools share the owner's user: the control socket answers only
// a first line with the step's token, which reaches the owner on stdin alone.
test("the live owner gets the control token on stdin and sends it first", async () => {
  const source = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file.endsWith("/live-controller.mjs"))!.content;
  const connectSrc = source.slice(source.indexOf("export async function connect"), source.indexOf("// One private driver connection")).replace("export ", "");
  let forked: { stdio: string[]; env: Record<string, string> } | undefined;
  const sent: string[] = [];
  const owner = Object.assign(new EventEmitter(), {
    stdin: { on() { return this; }, end(data: string) { sent.push(data); } }, unref() {} });
  const { connect } = runInNewContext(`${connectSrc}\n({ connect })`, {
    script: "browse.mjs", lost: "lost", performance: { now: () => 0 }, Error, Number, String, JSON, Promise,
    socketOf: () => "/tmp/none", lines: () => [],
    process: { argv: ["node", "browse.mjs"], env: { FOLDRUN_LIVE_TOKEN_STDIN: "1", KEEP: "x" } },
    fs: { existsSync: () => false, mkdirSync() {}, writeFileSync() {}, rmSync() {}, readFileSync: (fd: number) => { assert.equal(fd, 0); return "tok\n"; } },
    fork: (_s: string, _a: string[], opts: typeof forked) => { forked = opts; queueMicrotask(() => owner.emit("message", true)); return owner; },
    once, net: { createConnection: () => { const c = new EventEmitter(); queueMicrotask(() => c.emit("error", Object.assign(Error("x"), { code: "ECONNREFUSED" }))); return c; } },
  });
  await assert.rejects(connect({ dir: "/d", credential: false, end: false, deadline: Infinity }), /lost/);
  assert.equal(forked!.stdio[0], "pipe");
  assert.equal(forked!.env.FOLDRUN_LIVE_TOKEN_STDIN, undefined, "the owner's workers never read a token");
  assert.equal(forked!.env.KEEP, "x");
  assert.deepEqual(sent, ["tok"]);

  const driveSrc = source.slice(source.indexOf("async function drive(ctx)"), source.indexOf("// Screencasts can be downscaled"));
  const writes: string[] = [];
  const sock = Object.assign(new EventEmitter(), { destroyed: false, write(d: string) { writes.push(d); }, destroy() { this.emit("close"); } });
  const { drive } = runInNewContext(`${driveSrc}\n({ drive })`, {
    net: { createConnection: () => { queueMicrotask(() => sock.emit("connect")); return sock; } },
    once, AbortController, JSON, Symbol,
    lines: () => Object.assign(new EventEmitter(), { [Symbol.asyncIterator]: () => ({ next: async () => { sock.destroy(); throw Error("closed"); } }) }),
  });
  await assert.rejects(drive({ token: "tok", busy: () => false }));
  assert.equal(writes[0], "auth tok\n");
});

// Drive the shipped owner with a fake clock, worker and socket. No browser
// installation or 20-second wait is needed to exercise a delivery outage.
test("delivery outages and refused uploads leave the worker usable until explicit end", async () => {
  const source = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file.endsWith("/live-controller.mjs"))!.content;
  const tick = () => new Promise(resolve => setImmediate(resolve));
  for (const start of [503, 204]) {
    let now = 0, revoked = false, calls = 0;
    const closed: string[] = [], posts: string[] = [];
    const retries: (() => void)[] = [];
    const launch = { kind: "browser.launch", requestedEngine: "chrome", engine: "chromium", version: "153", fallbackReason: "webmcp" };
    let postedLaunch: string | undefined;
    const timers = new Map<number, () => void>();
    const page = Object.assign(new EventEmitter(), { viewportSize: () => ({ width: 800, height: 600 }), isClosed: () => false, url: () => "about:blank" });
    const context = Object.assign(new EventEmitter(), { pages: () => [page] });
    let connect!: (c: EventEmitter) => void;
    const body = source.slice(source.indexOf("export async function serve")).replace("export ", "");
    let hold!: (held: boolean) => void;
    const { serve, owner } = runInNewContext(`let controller; ${body}\n({ serve, owner: () => controller })`, {
      drive: (ctx: { hold: typeof hold }) => { hold = ctx.hold; },
      jpegSize: () => undefined, script: "browse.mjs", attempt: "test", randomUUID: () => "session", socketOf: () => "test", AbortSignal, once,
      process: { env: { FOLDRUN_EGRESS: "/e/test" }, once() {}, send() {}, disconnect() {}, exit() {} },
      fs: { chmodSync() {}, rmSync() {}, readFileSync: () => "" }, performance: { now: () => now }, lines: (conn: EventEmitter) => conn,
      net: { createServer: (accept: typeof connect) => {
        const server = Object.assign(new EventEmitter(), { close() {}, listen() { queueMicrotask(() => server.emit("listening")); } });
        connect = accept;
        return server;
      } },
      setInterval: (fn: () => void, ms: number) => timers.set(ms, fn), setTimeout: (fn: () => void, ms: number) => { if (ms === 250) retries.push(fn); return { unref() {} }; }, clearTimeout() {},
      spawn: () => {
        calls++;
        const worker = Object.assign(new EventEmitter(), { stdio: [null, ...Array.from({ length: 3 }, () => new EventEmitter())] });
        queueMicrotask(() => { page.emit("domcontentloaded"); worker.emit("close", 0); });
        return worker;
      },
      fetch: async (_url: string, { headers }: { headers: Record<string, string> }) => {
        const kind = headers["x-foldrun-live"];
        posts.push(kind);
        if (kind === "frame") {
          postedLaunch = headers["x-foldrun-browser"];
          throw Error("offline");
        }
        const first = posts.indexOf(kind) === posts.length - 1;
        if (revoked) return { status: kind === "resume" ? 409 : 401, ok: false };
        const status = kind === "heartbeat" ? 409 : first ? (kind === "start" ? start : 503) : 204;
        return { status, ok: status === 204 };
      },
    });
    void serve({ dir: "/test", engine: launch.engine, launch, context, idle: start === 204 ? Infinity : 1_200_000, select: async () => page,
      watch: async (p: unknown, view: object, send: (b: Buffer) => void) => { if (p) { Object.assign(view, { page }); send(Buffer.of(1)); } },
      queue: (b: Buffer, _view: object, post: (b: Buffer) => void) => post(b),
      closeLive: () => closed.push("close"), invalidate: () => closed.push("invalidate") });
    await tick();
    const call = async (credential = false, end = false) => {
      const conn = Object.assign(new EventEmitter(), { end(_reply: string, done?: () => void) { done?.(); } });
      connect(conn);
      conn.emit("line", JSON.stringify({ args: [], credential, end, until: Date.now() + 5000 }));
      await tick();
    };
    await call();
    now = 21_000;
    timers.get(5000)!();
    timers.get(500)!();
    await tick();
    assert.equal(posts.includes("frame"), start === 204);
    if (start === 503) {
      retries.shift()!();
      await tick();
      timers.get(500)!();
      await tick();
      assert.ok(posts.includes("frame"));
    }
    assert.deepEqual(JSON.parse(postedLaunch!), launch);
    await call(true);
    await call();
    assert.equal(calls, 3);
    assert.ok(posts.includes("suspend") && !posts.includes("resume"));
    retries.shift()!(); await tick();
    retries.shift()!(); await tick();
    timers.get(500)!(); await tick();
    assert.deepEqual(posts.slice(posts.indexOf("suspend")), ["suspend", "suspend", "resume", "resume", "frame"]);
    assert.deepEqual(closed, []);
    revoked = true; timers.get(5000)!(); await tick();
    await call(true);
    await call();
    assert.equal(calls, 5);
    assert.deepEqual(posts.slice(-2), ["suspend", "resume"], "401 must not block the queued resume");
    assert.equal(retries.length, 0, "neither 401 nor 409 schedules another transition");
    assert.deepEqual(closed, []);
    await owner().onControl();
    hold(true);
    now += 65_000;
    timers.get(500)!();
    await tick();
    assert.deepEqual(closed, [], "the idle timer excludes a held browser");
    hold(false);
    now += 950_000;
    timers.get(500)!();
    await tick();
    assert.deepEqual(closed, [], "idle time restarts at handback");
    await call(false, true);
    assert.deepEqual(closed, ["close"]);
  }
});

test("the web wrapper passes the live control token on to browse, and only when the driver sends one (FOL-822)", async () => {
  const { GALLERY } = await import("../src/gallery.ts");
  const { spawnSync } = await import("node:child_process");
  const fsm = await import("node:fs"), pathm = await import("node:path"), osm = await import("node:os");
  const dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "web-wrapper-"));
  try {
    fsm.writeFileSync(pathm.join(dir, "run.mjs"), GALLERY.find(t => t.name === "web")!.wrapper!.content);
    // A stand-in for browse.mjs: what it reads on fd 0 is what the owner would get.
    fsm.writeFileSync(pathm.join(dir, "browse.mjs"), `import fs from "node:fs"; let s = ""; try { s = fs.readFileSync(0, "utf8"); } catch {} process.stdout.write("got:" + s.trim());`);
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [pathm.join(dir, "run.mjs"), "--action", "browse", "--url", "https://example.com"],
      { input: "tok-123\n", env: { PATH: process.env.PATH!, ...env }, encoding: "utf8", timeout: 20_000 });
    const withToken = run({ FOLDRUN_LIVE_TOKEN_STDIN: "1" });
    assert.match(withToken.stdout, /got:tok-123/, withToken.stderr);
    const without = run({});
    assert.match(without.stdout, /got:$/, "an ordinary call keeps stdin closed");
  } finally {
    fsm.rmSync(dir, { recursive: true, force: true });
  }
});
