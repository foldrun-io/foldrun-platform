import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { LiveControls, digest, type LiveStore } from "../src/live-control.ts";
import { controlDoor } from "../src/live-control-door.ts";
import { GALLERY } from "../src/gallery.ts";

const s = { tenant: "org", project: "desk", runId: "r", sessionId: "sessionId" };
const frame = { sessionId: s.sessionId, generation: 1, pageEpoch: 2, frameId: "fresh",
  viewport: { width: 800, height: 600 }, contentRect: { x: 10, y: 20, width: 400, height: 300 } };
const take = { sessionId: s.sessionId, generation: 1, epoch: 0, clientId: "one-1234567890123", action: "take", acknowledged: true };
const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }).toString();
async function fixture() {
  let now = 1000, fail = false;
  const history: string[] = [], map = new Map<string, string>();
  const store: LiveStore = {
    async get(k) { return map.get(k) ?? null; },
    async cas(k, old, next, queue) {
      if ((map.get(k) ?? null) !== old) return false;
      map.set(k, next);
      const batch = map.get(k + ":batch");
      if (typeof queue === "object") map.set(k + ":batch", queue.ciphertext);
      else if (queue) map.delete(k + ":batch");
      return queue === "consume" ? batch ?? null : null;
    },
  };
  const api = () => new LiveControls(store, async (...args) => {
    if (fail) throw Error("audit failed");
    history.push(JSON.stringify(args));
  }, () => now);
  const a = api(), b = api();
  await a.open(s, { ...frame, frameId: "old", publicKey, at: now, validUntil: now + 15000, hardEnd: now + 600000, busy: false,
    agent: "scout", credential: digest("controller"), lease: "lease", pod: "pod", attempt: "try", step: 0, waitSec: 300 });
  const poll = (body = {}, f = frame) => b.controller(s, "controller", "lease", { epoch: 1, generation: 1, busy: false, ...body }, f);
  const claim = async () => {
    const r = await a.write(s, "user", take, 300);
    await poll({ action: "idle" });
    return { sessionId: s.sessionId, generation: 1, clientId: take.clientId, epoch: 1, controlId: r.holder!.id, firstSeq: 1, frameId: frame.frameId, pageEpoch: 2, events: [{ type: "text", text: "PRIVATE_INPUT" }] };
  };
  return { a, b, poll, claim, map, history, store, advance: (ms: number) => now += ms, fail: () => fail = true };
}
test("two replicas fence a racing tab, credential activity, stale input and late release", async () => {
  const { a, b, poll, map, history } = await fixture();
  const race = await Promise.allSettled([a.write(s, "user", take, 300), b.write(s, "user", { ...take, clientId: "two-1234567890123" }, 300)]);
  assert.equal(race.filter(x => x.status === "fulfilled").length, 1);
  const r = await b.read(s);
  await assert.rejects(b.controller(s, "lease", "lease", take), /refused/);
  await assert.rejects(a.read({ ...s, project: "other" }), /no live session/);
  await poll({ action: "busy", busy: true });
  await assert.rejects(a.write(s, "user", { ...take, epoch: r.epoch }, 300), /busy/);
  assert.ok(map.size); assert.match(history.join(), /refusal/);
});
test("sign-in fences claims until the authenticated owner publishes a new generation", async () => {
  const { a, poll } = await fixture();
  await poll({ busy: true });
  await assert.rejects(a.write(s, "user", take, 300), /busy/);
  const next = await poll({ generation: 3 }, { ...frame, generation: 3, frameId: "safe" });
  assert.equal(next.state, "idle");
  assert.equal(next.generation, 3);
  await assert.rejects(a.write(s, "user", take, 300), /generation/);
  assert.equal((await a.write(s, "user", { ...take, generation: 3, epoch: next.epoch }, 300)).state, "claiming");
});
test("a frame delivery outage blocks stale input without closing a responsive held browser", async () => {
  const { a, poll, claim, advance } = await fixture(), input = await claim();
  advance(11000);
  assert.equal((await poll()).state, "held");
  await assert.rejects(a.write(s, "user", input, 300, true), /fresh frame/);
  assert.equal((await poll({}, { ...frame, frameId: "recovered" })).state, "held");
});
test("one encrypted delivery, holder-only ack, no replay on lost ack, release barrier", async () => {
  const { a, b, claim, poll, map, history, advance } = await fixture(), input = await claim();
  for (const change of [{ firstSeq: 2 }, { generation: 2 }, { frameId: "old" }, { pageEpoch: 1 }, { events: [{ type: "navigate", url: "file:///tmp" }] }, { events: [{ type: "pointer", action: "down", x: 9, y: 20 }] }])
    await assert.rejects(a.write(s, "user", { ...input, ...change }, 300, true));
  const queued = await a.write(s, "user", input, 300, true);
  await assert.rejects(b.write(s, "user", { sessionId: s.sessionId, generation: 1, epoch: 1, clientId: take.clientId,
    controlId: input.controlId, action: "release", mode: "handback" }, 0), { status: 409, reason: "busy" });
  assert.equal(b.status(queued, "user", "other", 300, 1).lastAck, undefined);
  assert.doesNotMatch([...map.values(), ...history].join(), /PRIVATE_INPUT/);
  assert.ok((await poll()).batch?.ciphertext);
  assert.equal((await poll()).batch?.ciphertext, undefined);
  await assert.rejects(b.write(s, "user", input, 300, true));
  advance(2000);
  assert.equal(a.status(await b.read(s), "user", take.clientId, 300, 1).outcome, "outcome_unknown");
  for (const action of ["check", "input"]) {
    const late = await poll({ action, firstSeq: 1, lastAck: 1 });
    assert.equal(late.resync, true);
    assert.equal(late.state, "held");
  }
  await poll({}, { ...frame, frameId: "new" });
  await b.write(s, "user", { ...input, firstSeq: 2, frameId: "new" }, 300, true);
  await poll({}, { ...frame, frameId: "new" });
  await poll({ action: "input", firstSeq: 2, lastAck: 2 }, { ...frame, frameId: "new" });
  assert.equal((await a.read(s)).lastAck, 2);
  assert.equal((await a.write(s, "user", { sessionId: s.sessionId, generation: 1, epoch: 1, clientId: take.clientId, controlId: input.controlId, action: "release" }, 300)).state, "releasing");
  await assert.rejects(b.write(s, "user", input, 300, true));
  assert.equal((await poll({ action: "released", epoch: 2 })).state, "idle");
});
test("durable audit before grant, Redis loss, expiry at 15 seconds and fixed paid deadline", async () => {
  const bad = await fixture(); bad.fail(); await assert.rejects(bad.claim(), /audit/);
  assert.equal((await bad.a.read(s)).state, "claiming");
  bad.store.get = async () => { throw Error("offline"); };
  await assert.rejects(bad.a.read(s), /offline/);
  const f = await fixture(), input = await f.claim();
  f.advance(5000); await f.poll({}, { ...frame, frameId: "five" });
  assert.equal((await f.a.write(s, "user", { sessionId: s.sessionId, generation: 1, epoch: 1, clientId: take.clientId, controlId: input.controlId, action: "renew" }, 300)).holder?.deadline, 301000);
  for (const ms of [7000, 7999]) { f.advance(ms); await f.poll({}, { ...frame, frameId: String(ms) }); }
  assert.equal((await f.b.read(s)).state, "held");
  f.advance(1); assert.equal((await f.b.read(s)).state, "closed");
  assert.match(f.history.join(), /expiry/);
});
test("ordinary lease cannot poll or acknowledge, gallery maps coordinates and guards navigation", async () => {
  for (const url of ["/live-control/next", "/live-control/ack"]) {
    let status = 0;
    await controlDoor({ method: "POST", url, headers: { "x-foldrun-lease": "lease" } } as never,
      { writeHead(n: number) { status = n; return { end() {} }; } } as never, async () => null);
    assert.equal(status, 401);
  }
  const code = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file === "web/live-input.mjs")!.content;
  const { applyInput } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const page = { isClosed: () => false, viewportSize: () => frame.viewport }, sent: unknown[] = [];
  const ctx = { seq: 1, frame, page: () => page, current: () => frame, until: Date.now() + 1000, check: () => true, down: new Map(),
    cdp: { send: (...args: unknown[]) => sent.push(args) }, navigate: () => { throw Error("redirect denied"); } };
  await applyInput(page, [{ type: "wheel", x: 110, y: 120, deltaX: 0, deltaY: 1 }], ctx);
  assert.deepEqual(sent, [["Input.dispatchMouseEvent", { type: "mouseWheel", x: 200, y: 200, deltaX: 0, deltaY: 1 }]]);
  let current = frame;
  const ack = await applyInput(page, [{ type: "text", text: "stale" }], { ...ctx, current: () => current,
    check: async () => { current = { ...frame, frameId: "redrawn" }; return true; } });
  assert.equal(ack, 1);
  assert.equal(sent.length, 1);
  await assert.rejects(applyInput(page, [{ type: "navigate", url: "https://example.org" }], ctx), /redirect denied/);
});

test("20 batches per rolling second, then revocation drops pending input on both replicas", async () => {
  const { a, b, poll, claim, map, history, advance } = await fixture(), input = await claim();
  for (let firstSeq = 1; firstSeq <= 20; firstSeq++) {
    await a.write(s, "user", { ...input, firstSeq }, 300, true);
    await poll(); await poll({ action: "input", firstSeq, lastAck: firstSeq });
  }
  const next = { ...input, firstSeq: 21 };
  await assert.rejects(a.write(s, "user", next, 300, true), /rate limit/);
  advance(1000);
  await b.write(s, "user", next, 300, true);
  await a.revoke(s, 1);
  assert.equal((await b.read(s)).state, "closed");
  assert.equal(map.size, 1);
  assert.match(history.join(), /revocation/);
});

test("handback overtakes a claim, and release mode is exclusive", async () => {
  const { a, poll } = await fixture();
  for (const extra of [{ action: "no" }, { mode: "discard" }, { discard: true }, { clientId: "x" }, { epoch: "0" }])
    await assert.rejects(a.write(s, "user", { ...take, ...extra }, 300), { status: 400 });
  const r = await a.write(s, "user", take, 300);
  const release = { action: "release", controlId: r.holder!.id, epoch: 1, generation: 1, sessionId: s.sessionId, clientId: take.clientId };
  for (const extra of [{ mode: "bad" }, { discard: true }, { action: "renew", mode: "discard" }, { acknowledged: true }])
    await assert.rejects(a.write(s, "user", { ...release, ...extra }, 300), { status: 400 });
  await a.write(s, "user", release, 0);
  assert.equal((await poll({ action: "idle" })).state, "releasing");
  assert.equal((await poll({ action: "released", epoch: 2 })).state, "idle");
});

test("exchange failure leaves the viewer and browser running", async t => {
  const code = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file === "web/live-input.mjs")!.content;
  const { pollControl } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const close = t.mock.fn();
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  await pollControl({ current: () => frame, safe: true, bootstrap: "test", gate: { busy: () => false }, navigate() {}, close });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 0);
});

test("an uncertain idle acknowledgement keeps the gate until control closes, leaving the agent page open", async t => {
  const code = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file === "web/live-input.mjs")!.content;
  const { pollControl } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const events: string[] = [];
  const gate = { busy: () => false, take: () => { events.push("take"); return true; }, release: () => events.push("release") };
  const page = { context: () => ({ newCDPSession: async () => ({ detach: async () => {} }) }) };
  const states = ["claiming", "held", "closed"];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("exchange")) return Response.json({ credential: "a".repeat(43) });
    if (url.endsWith("ack")) throw Error("response lost");
    const state = states.shift() ?? "closed";
    events.push(state);
    return Response.json({ ...s, generation: 1, epoch: 1, state, expiresAt: new Date(Date.now()+10000), deadlineAt: new Date(Date.now()+20000) });
  });
  await pollControl({ current: () => frame, page: () => page, safe: true, bootstrap: "test", gate,
    freshFrame: async () => {}, navigate() {}, close: () => events.push("close") });
  assert.deepEqual(events, ["claiming", "take", "held", "closed", "release"]);
});

test("internal door distinguishes malformed, oversized and stale requests and safely retries a one-shot exchange", async t => {
  const { Readable } = await import("node:stream");
  const { a, map } = await fixture();
  const enabled = process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER;
  process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER = "1";
  t.after(() => {
    if (enabled === undefined) delete process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER;
    else process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER = enabled;
  });
  const lease = "lease", bootstrap = "b".repeat(43);
  const owner = { tenant: s.tenant, runId: s.runId, step: 0, who: { agent: "scout", workspace: s.project, pod: "pod", attempt: "try" } };
  let binding = "";
  const store = {
    async eval(_script: string, _n: number, key: string, leaseHash: string, attempt: string, pod: string, id: string) {
      if (key !== "live-bootstrap:" + digest(bootstrap) || leaseHash !== digest(lease) || attempt !== "try" || pod !== "pod" || (binding && binding !== id)) return null;
      binding = id;
      return JSON.stringify({ at: Date.now(), hardEnd: Date.now() + 300000, waitSec: 300 });
    },
    multi() { return this; }, sadd() { return this; }, expire() { return this; }, async exec() { return [[null, 1]]; },
  };
  const send = async (path: string, data: unknown, token = bootstrap, method = "POST") => {
    let status = 0, payload = "";
    const req = Object.assign(Readable.from([Buffer.from(typeof data === "string" ? data : JSON.stringify(data))]), {
      method, url: "/live-control/" + path, headers: { "x-foldrun-lease": lease, authorization: "Bearer " + token },
    });
    const res = { writeHead(n: number) { status = n; return this; }, end(text: string) { payload = text; } };
    await controlDoor(req as never, res as never, async () => owner, async () => store as never, a);
    const body = JSON.parse(payload);
    if (status !== 200) { assert.equal(body.type, "error"); assert.ok(body.error.message); }
    return { status, body };
  };
  const base = { sessionId: "another", generation: 1, epoch: 0, busy: false };
  const exchange = { ...base, frame: { ...frame, sessionId: base.sessionId }, pod: "pod", publicKey, engine: "chrome", safe: true };
  assert.equal((await send("next", base, bootstrap, "GET")).status, 405);
  assert.equal((await send("next", "[]")).status, 400);
  assert.equal((await send("ack", { ...base, ack: "input" })).status, 400);
  assert.equal((await send("next", " ".repeat(4097))).status, 413);
  assert.equal((await send("next", base)).status, 404);
  const first = await send("exchange", exchange);
  assert.equal(first.status, 200);
  assert.match(first.body.credential, /^[\w-]{43}$/);
  const before = [...map.entries()];
  assert.deepEqual(await send("exchange", exchange), first);
  assert.deepEqual([...map.entries()], before);
  assert.equal((await send("exchange", { ...exchange, engine: "chromium" })).status, 403);
  assert.equal((await send("next", base)).status, 403);
  assert.equal((await send("next", { ...base, generation: 2 }, first.body.credential)).status, 409);
  const ok = await send("next", base, first.body.credential);
  assert.deepEqual(ok.body, { sessionId: "another", generation: 1, epoch: 0, state: "idle" });
});

test("gallery stops expired delivery, refreshes the picture and hands back without closing the browser", async t => {
  const code = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file === "web/live-input.mjs")!.content;
  const { pollControl } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const credential = "a".repeat(43);
  const { a, store } = await fixture();
  const scope = { ...s, sessionId: "delayed" };
  let now = Date.now(), current = { ...frame, sessionId: scope.sessionId, frameId: "start" };
  const api = new LiveControls(store, a.audit, () => now);
  let fresh = 0, handbacks = 0, closes = 0, sent = 0, calls = 0;
  const transitions: string[] = [];
  const page = { isClosed: () => false, viewportSize: () => frame.viewport,
    context: () => ({ newCDPSession: async () => ({ send: async () => { sent++; }, detach: async () => {} }) }) };
  let binding: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (++calls > 12) throw Error("poll did not stop");
    const b = JSON.parse(String(init?.body));
    const path = String(url).split("/").pop();
    transitions.push(b.action ?? path);
    if (path === "exchange") {
      await api.open(scope, { ...current, publicKey: b.publicKey, agent: "scout", at: now, validUntil: now + 15000, hardEnd: now + 60000,
        busy: false, lease: "lease", credential: digest(credential), pod: "pod", attempt: "try", step: 0, waitSec: 30 });
      const r = await api.write(scope, "user", { ...take, sessionId: scope.sessionId }, 30);
      binding = { sessionId: scope.sessionId, generation: 1, epoch: r.epoch, controlId: r.holder!.id, clientId: take.clientId };
      return Response.json({ credential });
    }
    if (b.action === "check") now += 2001;
    const reply = await api.controller(scope, credential, "lease", b, b.frame);
    if (b.action === "idle") await api.write(scope, "user", { ...binding, frameId: current.frameId, pageEpoch: current.pageEpoch,
      firstSeq: 1, events: [{ type: "text", text: "late" }] }, 30, true);
    if (b.action === "input") await api.write(scope, "user", { ...binding, action: "release" }, 0);
    if (b.action === "released") return Response.json(reply);
    if (handbacks) return Response.json({ ...reply, state: "closed" });
    return Response.json(reply);
  });
  await pollControl({ safe: true, bootstrap: "bootstrap", engine: "chrome", base: "http://egress", pod: "pod", lease: "lease",
    navigate() {}, close() { closes++; }, current: () => current, page: () => page,
    freshFrame: async () => { current = { ...current, frameId: "fresh-" + ++fresh }; },
    gate: { busy: () => false, take: () => true, release: () => { handbacks++; } } });
  assert.deepEqual(transitions, ["exchange", "next", "idle", "next", "check", "input", "next", "released", "next"]);
  assert.deepEqual({ fresh, sent, closes, handbacks }, { fresh: 2, sent: 0, closes: 0, handbacks: 1 });
});

test("live session through the control door: take, click, type, see a fresh frame, hand back and resume", async t => {
  const { Readable } = await import("node:stream");
  const { browserGate } = await import("../../foldrun-core/src/script-tools.ts");
  const { updateLiveSession, getLiveFrame, liveRunKey } = await import("../src/live-view.ts");
  const { createHash } = await import("node:crypto");
  const code = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file === "web/live-input.mjs")!.content;
  const { pollControl } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const before = process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER;
  process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER = "1";
  t.after(() => {
    if (before === undefined) delete process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER;
    else process.env.FOLDRUN_RUNNER_BROWSER_TAKEOVER = before;
  });
  const { store, history, a } = await fixture();
  const api = new LiveControls(store, a.audit);
  const scope = { ...s, sessionId: crypto.randomUUID() };
  const source = { project: s.project, step: 0, agent: "scout", attempt: "go", session: scope.sessionId,
    generation: 1, url: "https://example.org/", engine: "chrome" };
  const writes: string[] = [], waits: boolean[] = [];
  const gate = browserGate(held => { waits.push(held); });
  const page = { isClosed: () => false, viewportSize: () => frame.viewport, context: () => ({
    newCDPSession: async () => ({ send: async (cmd: string, data: { type?: string; text?: string }) => {
      writes.push(data.type ?? cmd + ":" + data.text);
    }, detach: async () => {} }),
  }) };
  let current = { ...frame, sessionId: scope.sessionId }, captures = 0;
  const freshFrame = async () => {
    const bytes = Buffer.from([255, 216, writes.length, 255, 217]);
    current = { ...current, frameId: createHash("sha256").update(bytes).digest("hex").slice(0, 16) + "." + ++captures };
    assert.ok(await updateLiveSession(s.tenant, s.runId, { ...source, ...current }, "frame", bytes));
  };
  assert.ok(await updateLiveSession(s.tenant, s.runId, source, "start", Buffer.alloc(0)));
  await freshFrame();
  const lease = { tenant: s.tenant, runId: s.runId, step: 0, who: { workspace: s.project, agent: "scout", attempt: "go", pod: "pod" } };
  const redis = { async eval() { return JSON.stringify({ at: Date.now(), hardEnd: Date.now() + 60000, waitSec: 30 }); },
    multi() { return this; }, sadd() { return this; }, expire() { return this; }, async exec() { return [[null, 1]]; } };
  let released = false, polls = 0, checked = false, lostPoll = false;
  const errors: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    try {
      assert.ok(++polls < 16);
      const req = Object.assign(Readable.from([Buffer.from(String(init!.body))]), {
        method: "POST", url: new URL(String(url)).pathname, headers: init!.headers,
      });
      const b = JSON.parse(String(init!.body));
      if (req.url.endsWith("next") && !lostPoll) {
        lostPoll = true;
        return new Response(null, { status: 503 });
      }
      if (req.url.endsWith("next") && !released && (await api.read(scope)).state === "held")
        assert.match(gate.enter()!, /driving/, "losing an ack must not release the gate");
      if (req.url.endsWith("next") && writes.length && !checked) {
        const got = await getLiveFrame(s.tenant, liveRunKey(s.project, s.runId), scope.sessionId);
        assert.equal(got?.jpeg[2], 3);
        assert.equal(got?.meta.frameId, current.frameId);
        const r = await api.read(scope);
        const status = api.status(r, "me", take.clientId, 30, 0);
        assert.equal(status.lastAck, 3);
        assert.equal(status.outcome, "applied");
        checked = true;
        await api.write(scope, "me", { sessionId: scope.sessionId, generation: 1, epoch: status.epoch, controlId: status.controlId,
          clientId: take.clientId, action: "release", mode: "handback" }, 0);
      }
      let status = 0, body = "";
      const res = { writeHead(n: number) { status = n; return this; }, end(text: string) { body = text; } };
      await controlDoor(req as never, res as never, async () => lease, async () => redis as never, api, async () => ({ editor: true }) as never);
      assert.equal(status, 200, body);
      if (req.url.endsWith("exchange")) await api.write(scope, "me", { ...take, sessionId: scope.sessionId }, 30);
      if (b.action === "idle") {
        assert.match(gate.enter()!, /driving/);
        const r = await api.read(scope);
        await api.write(scope, "me", { sessionId: scope.sessionId, generation: 1, epoch: r.epoch, clientId: take.clientId,
          controlId: r.holder!.id, frameId: current.frameId, pageEpoch: current.pageEpoch, firstSeq: 1,
          events: [{ type: "pointer", action: "down", x: 40, y: 50 }, { type: "pointer", action: "up", x: 40, y: 50 },
            { type: "text", text: "hello" }] }, 30, true);
      }
      if (b.action === "idle" || b.action === "input") return new Response(null, { status: 503 });
      if (b.action === "released") released = true;
      return new Response(body, { status });
    } catch (err) { errors.push(err); throw err; }
  });
  await pollControl({ safe: true, bootstrap: "a".repeat(43), base: "http://door", lease: "lease", pod: "pod", engine: "chrome",
    navigate() {}, gate, current: () => current, freshFrame, page: () => page, ended: () => released });
  assert.deepEqual(errors, []);
  assert.ok(checked && released);
  assert.equal((await api.read(scope)).state, "idle");
  assert.deepEqual(writes, ["mousePressed", "mouseReleased", "Input.insertText:hello"]);
  assert.deepEqual(waits, [true, false]);
  assert.doesNotMatch(history.join(), /hello/);
  assert.equal(gate.enter(true), undefined, "the next agent inspection proceeds immediately");
  gate.leave();
});

test("end fences the matching controller even when sign-in advanced the viewing generation", async () => {
  const { a, b, claim, map } = await fixture();
  const input = await claim();
  await a.write(s, "user", input, 300, true);
  await b.retire(s, "another", 0, 2);
  await b.retire(s, "try", 1, 2);
  assert.equal((await a.read(s)).state, "held");
  await b.retire(s, "try", 0, 2);
  const record = await a.read(s);
  assert.equal(record.state, "closed");
  assert.equal(record.holder, undefined);
  assert.ok(![...map.keys()].some(k => k.endsWith(":batch")));
  await b.retire(s, "try", 0, 2);
  assert.equal((await a.read(s)).epoch, record.epoch);
});

test("a driver deadline interrupts an outstanding poll and releases the named browser before finish", { timeout: 5000 }, async t => {
  const { default: net } = await import("node:net");
  const { default: fs } = await import("node:fs");
  const { duplexPair } = await import("node:stream");
  const { browserGate, serveBrowserGate } = await import("../../foldrun-core/src/script-tools.ts");
  const files = GALLERY.find(t => t.name === "web")!.extra!;
  const source = (name: string) => files.find(f => f.file === "web/" + name + ".mjs")!.content;
  const url = (js: string) => "data:text/javascript;base64," + Buffer.from(js).toString("base64");
  const { drive } = await import(url(source("live-controller").replace("async function drive(", "export async function drive(")
    .replace("./live-input.mjs", url(source("live-input")))));
  const [owner, driver] = duplexPair();
  Object.assign(driver, { setTimeout() {} });
  t.mock.method(net.Server.prototype, "listen", function (this: import("node:net").Server) {
    queueMicrotask(() => this.emit("listening"));
    return this;
  });
  t.mock.method(fs, "chmodSync", () => {});
  const order: string[] = [];
  const gate = browserGate(held => { order.push(held ? "take" : "release"); });
  const server = await serveBrowserGate(gate, { bootstrap: "grant", pod: "pod" }, undefined, "tok");
  t.mock.method(net, "createConnection", () => {
    queueMicrotask(() => { owner.emit("connect"); server.emit("connection", driver); });
    return owner;
  });
  let claimed = false;
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (path.endsWith("exchange")) return Response.json({ credential: "a".repeat(43) });
    if (path.endsWith("ack")) claimed = true;
    else if (claimed) {
      gate.expire();
      assert.match(gate.enter()!, /driving/);
      void gate.finish().then(() => order.push("finished"));
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(Error())));
    }
    return Response.json({ ...s, generation: 1, epoch: 1, state: claimed ? "held" : "claiming",
      expiresAt: new Date(Date.now()+10000), deadlineAt: new Date(Date.now()+20000) });
  });
  const page = { context: () => ({ newCDPSession: async () => ({ detach: async () => { order.push("detach"); } }) }) };
  await drive({ token: "tok", safe: true, liveName: "checkout", current: () => frame, page: () => page, busy: () => false,
    hold: (v: boolean) => order.push(v ? "held" : "idle"), freshFrame: async () => {}, navigate() {} });
  assert.deepEqual(order, ["take", "held", "detach", "idle", "release", "finished"]);
});
