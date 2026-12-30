// trigger: websocket (FOL-686) — the connections the platform holds.
//
//   node --test tests/socket-triggers.test.ts
//
// Real sockets to servers on this machine (private egress allowed for the
// test), the holder's other seams faked: who is billed, the lease, what a
// message becomes.

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
process.env.FOLDRUN_DATA ??= (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "socket-trig-"));

import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseFlow, type FlowInfo } from "../../foldrun-core/src/store.ts";
import { installKey } from "../../foldrun-core/src/webhook.ts";
import { setSecret, setSecretSites } from "../../foldrun-core/src/secrets.ts";
import { SOCKET_TRIGGER_LIMITS } from "../../foldrun-core/src/socket-trigger.ts";
import {
  SseParser,
  addressOf,
  closeAllSocketTriggers,
  heldSocketTriggers,
  MAX_HELD_PER_ACCOUNT,
  reconcileSocketTriggers,
  setSocketDepsForTest,
  socketSecrets,
  sseFilterPayload,
  masker,
  byteMasker,
  maskJson,
  jsonText,
  resetSocketTriggersForTest,
  type SocketDeps,
  type SocketMessage,
  type SocketState,
} from "../src/socket-triggers.ts";
import { wantedSockets } from "../src/scheduler.ts";

const until = async (what: string, ok: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

// ---- a WebSocket server, by hand (RFC 6455: unmasked server frames, masked client frames)

interface Peer { sock: net.Socket; got: string[]; headers: http.IncomingHttpHeaders; url: string }

function textFrame(s: string): Buffer {
  const p = Buffer.from(s, "utf8");
  const head = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
  return Buffer.concat([head, p]);
}

function readFrames(buf: Buffer, out: string[]): Buffer {
  for (;;) {
    if (buf.length < 2) return buf;
    let len = buf[1]! & 127;
    let off = 2;
    if (len === 126) { if (buf.length < 4) return buf; len = buf.readUInt16BE(2); off = 4; }
    if (buf.length < off + 4 + len) return buf;
    const mask = buf.subarray(off, off + 4);
    const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i % 4]!;
    if ((buf[0]! & 0x0f) === 0x1) out.push(payload.toString("utf8"));
    buf = buf.subarray(off + 4 + len);
  }
}

async function wsServer(): Promise<{ url: string; peers: Peer[]; server: http.Server; close: () => Promise<void> }> {
  const peers: Peer[] = [];
  const server = http.createServer((_q, r) => r.writeHead(426).end());
  server.on("upgrade", (req, sock: net.Socket) => {
    const accept = crypto.createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    const proto = String(req.headers["sec-websocket-protocol"] ?? "").split(",")[0]?.trim();
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${proto ? `Sec-WebSocket-Protocol: ${proto}\r\n` : ""}\r\n`);
    const peer: Peer = { sock, got: [], headers: req.headers, url: req.url ?? "" };
    peers.push(peer);
    let buf = Buffer.alloc(0);
    sock.on("data", (c: Buffer) => (buf = readFrames(Buffer.concat([buf, c]), peer.got)));
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/feed`,
    peers,
    server,
    close: () => new Promise<void>((r) => { for (const p of peers) p.sock.destroy(); server.close(() => r()); }),
  };
}

// ---- the holder's seams

interface Fake { delivered: SocketMessage[]; states: Map<string, SocketState | null>; history: SocketState[]; meters: { secs: number; from: string; id: string; perHour?: number }[]; leases: Set<string>; lease: boolean; cursors: Map<string, { stream: string; id: string }> }

function fake(over: Partial<SocketDeps> = {}): Fake {
  const f: Fake = { delivered: [], states: new Map(), history: [], meters: [], leases: new Set(), lease: true, cursors: new Map() };
  setSocketDepsForTest({
    price: () => 0.01,
    halted: async () => null,
    funds: async () => null,
    meter: async (_t, s) => void f.meters.push({ secs: s.secs, from: s.from, id: s.id, ...(s.perHour !== undefined ? { perHour: s.perHour } : {}) }),
    readCursor: async (_t, w, flow) => f.cursors.get(`${w}/${flow}`) ?? null,
    writeCursor: async (_t, w, flow, c) => void (c ? f.cursors.set(`${w}/${flow}`, c) : f.cursors.delete(`${w}/${flow}`)),
    takeLease: async (k) => (f.lease ? (f.leases.add(k), true) : false),
    renewLease: async (k) => f.lease && f.leases.has(k),
    releaseLease: async (k) => void f.leases.delete(k),
    deliver: async (_t, _w, _f, msg) => (f.delivered.push(msg), "started"),
    writeState: async (_t, w, flow, s) => {
      f.states.set(`${w}/${flow}`, s);
      if (s) f.history.push(structuredClone(s));
    },
    limits: { ...SOCKET_TRIGGER_LIMITS, backoffFirstMs: 30, backoffMaxMs: 120, stableAfterMs: 50, openTimeoutMs: 2_000 },
    meterSliceMs: 60_000,
    ...over,
  });
  return f;
}

const flowOf = (front: string, name = "feed"): FlowInfo => parseFlow(`${name}.md`, `---\nname: ${name}\n${front}\n---\n\n1. [[watcher]] — Read it.\n`);
const want = (flow: FlowInfo, tenant = "acme", workspace = "desk") => ({ tenant, workspace, flow });
const stateOf = (f: Fake, flow = "feed") => f.states.get(`desk/${flow}`);

afterEach(async () => {
  await closeAllSocketTriggers("test over");
  setSocketDepsForTest(null);
});

// ---- the event-stream reader

test("SSE: data lines join, ids carry, comments and retry are read, CRLF and CR end lines", () => {
  const got: { data: string; id?: string; event?: string }[] = [];
  const p = new SseParser(1024, (e) => got.push(e));
  p.feed(": hello\n\ndata: one\ndata: two\nid: 7\nevent: tick\n\n");
  p.feed("data: three\r\n\r");
  p.feed("\nretry: 2500\rdata: fo");
  p.feed("ur\r\r");
  assert.deepEqual(got, [
    { data: "one\ntwo", id: "7", event: "tick" },
    { data: "three", id: "7" },
    { data: "four", id: "7" },
  ]);
  assert.equal(p.lastEventId, "7");
  assert.equal(p.retryMs, 2500);
});

test("SSE: an event past the cap is dropped whole, and a line with no end cannot grow without bound", () => {
  const got: string[] = [];
  let dropped = 0;
  const p = new SseParser(16, (e) => got.push(e.data), () => dropped++);
  p.feed(`data: ${"x".repeat(10)}\ndata: ${"y".repeat(10)}\n\n`);
  p.feed("data: ok\n\n");
  p.feed(`data: ${"z".repeat(5000)}`);
  p.feed(`${"z".repeat(5000)}\n\ndata: after\n\n`);
  assert.deepEqual(got, ["ok", "after"]);
  assert.equal(dropped, 2);
});

test("query: values are filled, then encoded once; the url's own query is kept", () => {
  assert.equal(addressOf({ url: "wss://x.example/ws?v=1", query: { token: "${T}", room: "a b" } }, { T: "p&q=r" }), "wss://x.example/ws?v=1&token=p%26q%3Dr&room=a%20b");
  assert.equal(addressOf({ url: "wss://x.example/ws", query: {} }, {}), "wss://x.example/ws");
});

// ---- holding a WebSocket

test("a WebSocket flow: opened once, send: written on open, each message delivered; a drop reconnects with backoff", async () => {
  const srv = await wsServer();
  const f = fake();
  try {
    const flow = flowOf(`trigger: websocket\nurl: ${srv.url}\nquery: {channel: trades}\nprotocols: [feed.v1]\nsend:\n  - {op: subscribe}\nfilter: {type: [trade]}`);
    await reconcileSocketTriggers([want(flow)]);
    await until("the connection", () => srv.peers.length === 1 && srv.peers[0]!.got.length === 1);
    assert.equal(srv.peers[0]!.url, "/feed?channel=trades");
    assert.equal(srv.peers[0]!.headers["sec-websocket-protocol"], "feed.v1");
    assert.deepEqual(srv.peers[0]!.got, ['{"op":"subscribe"}']);
    await until("connected", () => stateOf(f)?.state === "connected");
    srv.peers[0]!.sock.write(textFrame('{"type":"trade","p":1}'));
    srv.peers[0]!.sock.write(textFrame('{"type":"trade","p":2}'));
    await until("two deliveries", () => f.delivered.length === 2);
    assert.deepEqual(f.delivered.map((m) => m.text), ['{"type":"trade","p":1}', '{"type":"trade","p":2}']);
    // Reconciling again with the same flow leaves the one connection alone.
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(srv.peers.length, 1);
    // The far end drops it: reconnecting, with a next try, then back.
    srv.peers[0]!.sock.destroy();
    // (The backoff here is 30-120 ms, so the page may already be past it.)
    await until("reconnecting", () => f.history.some((h) => h.state === "reconnecting"));
    const r = f.history.find((h) => h.state === "reconnecting")!;
    assert.ok(r.nextTryAt, "the next try is shown");
    assert.match(r.lastError ?? "", /closed 1006/);
    await until("a second connection", () => srv.peers.length === 2 && srv.peers[1]!.got.length === 1);
    await until("connected again", () => stateOf(f)?.state === "connected");
    srv.peers[1]!.sock.write(textFrame('{"type":"trade","p":3}'));
    await until("the third delivery", () => f.delivered.length === 3);
    // The time it was open went on the meter when it dropped.
    assert.ok(f.meters.length >= 1 && f.meters[0]!.secs > 0, JSON.stringify(f.meters));
  } finally {
    await closeAllSocketTriggers("done");
    await srv.close();
  }
});

test("not priced on a platform that bills: nothing is opened, and the page says why", async () => {
  const srv = await wsServer();
  const f = fake({ price: () => null });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(srv.peers.length, 0);
    assert.equal(stateOf(f)?.state, "refused");
    assert.equal(stateOf(f)?.reason, "not-priced");
    assert.match(stateOf(f)?.lastError ?? "", /not for sale/);
    assert.equal(heldSocketTriggers().length, 0);
  } finally {
    await srv.close();
  }
});

test("an install without billing holds it free; an account that cannot pay is refused", async () => {
  const srv = await wsServer();
  try {
    let f = fake({ price: () => undefined, funds: async () => "never asked" });
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("connected", () => stateOf(f)?.state === "connected");
    await closeAllSocketTriggers("next");
    f = fake({ funds: async () => "out of credits" });
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    assert.equal(stateOf(f)?.state, "refused");
    assert.equal(stateOf(f)?.reason, "no-funds");
    assert.equal(srv.peers.length, 1, "no second connection");
  } finally {
    await srv.close();
  }
});

test("FOL-784: the next interval is asked for before opening and again while held; it is let go on stop; each slice carries the rule it began under", async () => {
  const srv = await wsServer();
  const asks: { tenant: string; workspace: string; key: string; usd: number }[] = [];
  const released: string[] = [];
  const meters: { secs: number; claudeOnly?: boolean }[] = [];
  let rule = true;
  const f = fake({
    price: () => 0.6,
    funds: async (tenant, ask) => (ask && asks.push({ tenant, ...ask }), null),
    release: async (_t, key) => void released.push(key),
    claudeOnly: () => rule,
    meter: async (_t, s) => void meters.push({ secs: s.secs, ...(s.claudeOnly !== undefined ? { claudeOnly: s.claudeOnly } : {}) }),
  });
  try {
    const flow = flowOf(`trigger: websocket\nurl: ${srv.url}`);
    await reconcileSocketTriggers([want(flow)]);
    await until("connected", () => stateOf(f)?.state === "connected");
    assert.equal(asks.length, 1);
    const key = asks[0]!.key;
    assert.match(key, /^socket:acme\/desk\/feed:[0-9a-f]{12}$/, "a key of the holder's own");
    assert.deepEqual({ ...asks[0], usd: Math.round(asks[0]!.usd * 1e6) / 1e6 }, { tenant: "acme", workspace: "desk", key, usd: 0.01, claudeOnly: true }, "one slice (60 s at 0.6/h) ahead, nothing owed yet");
    await new Promise((r) => setTimeout(r, 50));
    rule = false; // the switch moved: the slice open now keeps the rule it began under
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(asks.length, 2, "asked again while held");
    assert.equal(asks[1]!.key, key, "under the same key");
    assert.ok(asks[1]!.usd > 0.01, "the open slice began under the rule and runs on under it until cut: what it used and a slice ahead are still the top-ups'");
    assert.equal(asks[1]!.claudeOnly, true, "the open slice began under the rule: still the top-ups'");
    await closeAllSocketTriggers("test over");
    assert.ok(released.includes(key), "its interval let go on stop");
    assert.ok(meters.length >= 1);
    assert.equal(meters[0]!.claudeOnly, true, "the slice began under the rule then");
  } finally {
    await srv.close();
  }
});

test("FOL-784: a held connection whose next interval cannot be funded is closed", async () => {
  const srv = await wsServer();
  let refuse = false;
  const f = fake({ price: () => 0.6, funds: async (_t, ask) => (ask && refuse ? "cloud runs' compute is paid from wallet top-ups" : null), release: async () => {}, claudeOnly: () => true });
  try {
    const flow = flowOf(`trigger: websocket\nurl: ${srv.url}`);
    await reconcileSocketTriggers([want(flow)]);
    await until("connected", () => stateOf(f)?.state === "connected");
    refuse = true;
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(stateOf(f)?.state, "refused");
    assert.equal(stateOf(f)?.reason, "no-funds");
    assert.match(String(stateOf(f)?.lastError), /top-ups/);
  } finally {
    await srv.close();
  }
});

test("one copy holds a flow's connection: no lease, nothing opened; a lease lost closes it", async () => {
  const srv = await wsServer();
  const f = fake();
  try {
    const flow = flowOf(`trigger: websocket\nurl: ${srv.url}`);
    f.lease = false;
    await reconcileSocketTriggers([want(flow)]);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(srv.peers.length, 0, "another copy holds it");
    f.lease = true;
    await reconcileSocketTriggers([want(flow)]);
    await until("connected", () => stateOf(f)?.state === "connected");
    assert.ok(f.leases.has("socket-trigger:acme/desk/feed"));
    f.lease = false;
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(heldSocketTriggers().length, 0);
    await until("the far end sees it close", () => srv.peers[0]!.sock.destroyed || srv.peers[0]!.sock.readableEnded);
  } finally {
    await srv.close();
  }
});

test("undeployed: closed, its lease and its state let go; changed: replaced by a new one", async () => {
  const srv = await wsServer();
  const f = fake();
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}\nsend: one`))]);
    await until("connected", () => stateOf(f)?.state === "connected" && srv.peers.length === 1);
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}\nsend: two`))]);
    await until("the second connection", () => srv.peers.length === 2 && srv.peers[1]!.got[0] === "two");
    await until("the first one closed", () => srv.peers[0]!.sock.destroyed || srv.peers[0]!.sock.readableEnded);
    await reconcileSocketTriggers([]);
    assert.equal(heldSocketTriggers().length, 0);
    assert.equal(f.leases.size, 0);
    assert.equal(stateOf(f), null, "the page stops showing it");
  } finally {
    await srv.close();
  }
});

test("a connection's runs a minute are bounded: past the bound a message starts nothing", async () => {
  const srv = await wsServer();
  const f = fake({ limits: { ...SOCKET_TRIGGER_LIMITS, startsPerMinute: 2, backoffFirstMs: 30, backoffMaxMs: 60 } });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("connected", () => stateOf(f)?.state === "connected" && srv.peers.length === 1);
    for (const n of [1, 2, 3, 4]) srv.peers[0]!.sock.write(textFrame(`m${n}`));
    await until("messages counted", () => (heldSocketTriggers()[0]?.state.messages ?? 0) === 4);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(f.delivered.map((m) => m.text), ["m1", "m2"]);
  } finally {
    await srv.close();
  }
});

test("open time is metered in slices, each slice once, and the rest on close", async () => {
  const srv = await wsServer();
  const f = fake({ meterSliceMs: 1 });
  try {
    const flow = flowOf(`trigger: websocket\nurl: ${srv.url}`);
    await reconcileSocketTriggers([want(flow)]);
    await until("connected", () => stateOf(f)?.state === "connected");
    await new Promise((r) => setTimeout(r, 30));
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(f.meters.length, 1);
    await new Promise((r) => setTimeout(r, 30));
    await reconcileSocketTriggers([]);
    assert.equal(f.meters.length, 2);
    assert.notEqual(f.meters[0]!.from, f.meters[1]!.from, "each slice has its own start");
    assert.equal(f.meters[0]!.id, f.meters[1]!.id);
  } finally {
    await srv.close();
  }
});

// ---- an event stream

test("an SSE flow: events delivered with their ids; a dropped stream resumes with Last-Event-ID", async () => {
  const asks: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    asks.push(req.headers);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (asks.length === 1) res.end("id: 41\ndata: {\"n\":1}\n\nid: 42\nevent: tick\ndata: {\"n\":2}\n\n");
    else res.write("id: 43\ndata: {\"n\":3}\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  const f = fake();
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("three events", () => f.delivered.length === 3);
    assert.deepEqual(f.delivered.map((m) => [m.text, m.id, m.event]), [['{"n":1}', "41", undefined], ['{"n":2}', "42", "tick"], ['{"n":3}', "43", undefined]]);
    assert.equal(asks[0]!.accept, "text/event-stream");
    assert.equal(asks[0]!["last-event-id"], undefined);
    assert.equal(asks[1]!["last-event-id"], "42", "resumed after the last event it had");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("an SSE answer that is not an event stream is an error, and it tries again", async () => {
  const server = http.createServer((_q, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>no</p>"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`;
  const f = fake();
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("reconnecting", () => f.history.some((h) => h.state === "reconnecting"));
    assert.match(f.history.find((h) => h.state === "reconnecting")!.lastError ?? "", /answered 200 text\/html/);
  } finally {
    await closeAllSocketTriggers("done");
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---- secrets

test("authenticated SSE preserves the identity in a saved cursor", async () => {
  const tenant = "legacy-cursor";
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant), { recursive: true });
  setSecret(tenant, "FEED_TOKEN", "first-secret-value");
  const spec = flowOf("trigger: websocket\nprotocol: sse\nurl: https://stream.example.com/feed\nheaders: {authorization: 'Bearer ${FEED_TOKEN}'}").socket!;
  const one = await socketSecrets(tenant, "desk", spec);
  assert.ok(!("refuse" in one));
  const legacyIdentity = crypto.createHmac("sha256", installKey())
    .update("foldrun socket account v1\0")
    .update(JSON.stringify([[["FEED_TOKEN", JSON.stringify(["value", "first-secret-value"])]], []]))
    .digest("hex");
  assert.equal(one.who, legacyIdentity, "saved authenticated SSE cursors keep their identity");
});

test("secrets: filled from the vault, a site-bound one only for its sites, masked out of errors; a rotation replaces the connection", async () => {
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant), { recursive: true });
  setSecret(tenant, "FEED_TOKEN", "first-secret-value");
  const spec = flowOf("trigger: websocket\nurl: wss://stream.example.com/ws\nheaders: {authorization: 'Bearer ${FEED_TOKEN}'}").socket!;
  const one = await socketSecrets(tenant, "desk", spec);
  assert.ok(!("refuse" in one));
  assert.deepEqual(one.values, { FEED_TOKEN: "first-secret-value" });
  setSecretSites(tenant, "FEED_TOKEN", ["api.other.example"]);
  const bound = await socketSecrets(tenant, "desk", spec);
  assert.ok("refuse" in bound && /bound to api\.other\.example, not to stream\.example\.com/.test(bound.refuse));
  setSecretSites(tenant, "FEED_TOKEN", ["*.example.com"]);
  const ok = await socketSecrets(tenant, "desk", spec);
  assert.ok(!("refuse" in ok));
  setSecret(tenant, "FEED_TOKEN", "second-secret-value");
  const rotated = await socketSecrets(tenant, "desk", spec);
  assert.ok(!("refuse" in rotated) && rotated.fingerprint !== ok.fingerprint, "a new stored value is a new fingerprint");
  const missing = await socketSecrets(tenant, "desk", flowOf("trigger: websocket\nurl: wss://x.example/\nquery: {k: '${NOPE}'}").socket!);
  assert.ok("refuse" in missing && /NOPE is not set/.test(missing.refuse));

  // On a live connection: the header is filled, and a far end that echoes it
  // in a refusal is masked on the page.
  const echo = http.createServer((req, res) => res.writeHead(403).end(`denied ${req.headers.authorization}`));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
  const port = (echo.address() as net.AddressInfo).port;
  const f = fake({ connect: (_u, o) => new Promise((resolve, reject) => { const s = net.connect(port, "127.0.0.1", () => resolve(s)); s.once("error", reject); void o; }) });
  try {
    const flow = parseFlow("feed.md", `---\nname: feed\ntrigger: websocket\nurl: wss://stream.example.com/ws\nheaders: {authorization: 'Bearer \${FEED_TOKEN}'}\n---\n\n1. [[w]] — x\n`);
    // wss:// over a plain test socket: TLS is the connect seam's to make;
    // here the handshake goes in clear to the echo server.
    await reconcileSocketTriggers([want(flow, tenant)]);
    await until("refused by the far end", () => /answered 403/.test(stateOf(f)?.lastError ?? ""));
    assert.match(stateOf(f)!.lastError!, /denied Bearer \[FEED_TOKEN\]/);
    assert.doesNotMatch(JSON.stringify([...f.states.values()]), /second-secret-value/);
  } finally {
    await closeAllSocketTriggers("done");
    await new Promise<void>((r) => echo.close(() => r()));
  }
});

test("the scheduler wants a connection only for a websocket flow with steps", () => {
  const ws = flowOf("trigger: websocket\nurl: wss://x.example/");
  const hook = flowOf("trigger: webhook", "hook");
  const empty = parseFlow("e.md", "---\nname: e\ntrigger: websocket\nurl: wss://x.example/\n---\n");
  const got = wantedSockets(["acme"], () => [{ workspace: "desk", flows: [ws, hook, empty] }]);
  assert.deepEqual(got.map((w) => w.flow.name), ["feed"]);
});

// ---- Codex round 1 (FOL-686): ownership, cancellation, ordering, billing

test("the lease is renewed on a timer of its own: lost between ticks, the connection closes without a reconcile", async () => {
  const srv = await wsServer();
  const f = fake({ leaseMs: 150 });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("connected", () => stateOf(f)?.state === "connected");
    f.lease = false; // another copy took it; no scheduler tick comes
    await until("closed by the renewal", () => heldSocketTriggers().length === 0, 2_000);
    await until("the far end sees it close", () => srv.peers[0]!.sock.destroyed || srv.peers[0]!.sock.readableEnded, 2_000);
  } finally {
    await srv.close();
  }
});

test("letting go of everything stops a reconcile in flight: it opens nothing after", async () => {
  const srv = await wsServer();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  fake({ funds: async () => (await gate, null) });
  try {
    const run = reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await new Promise((r) => setTimeout(r, 30));
    await closeAllSocketTriggers("not the scheduler any more");
    release();
    await run;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(heldSocketTriggers().length, 0);
    assert.equal(srv.peers.length, 0, "no connection was opened after ownership went");
  } finally {
    await srv.close();
  }
});

test("undeployed while still opening: the attempt is cancelled and no state comes back", async () => {
  // A far end that accepts TCP and never answers the handshake.
  const hang = net.createServer((sock) => sock.on("error", () => {}));
  await new Promise<void>((r) => hang.listen(0, "127.0.0.1", () => r()));
  const url = `ws://127.0.0.1:${(hang.address() as net.AddressInfo).port}/`;
  const f = fake();
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${url}`))]);
    await until("connecting", () => stateOf(f)?.state === "connecting");
    await reconcileSocketTriggers([]);
    assert.equal(stateOf(f), null);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(stateOf(f), null, "a late callback did not write the removed flow back");
  } finally {
    hang.close();
  }
});

test("a refused flow that is then removed loses its state", async () => {
  const f = fake({ price: () => null });
  await reconcileSocketTriggers([want(flowOf("trigger: websocket\nurl: wss://x.example/"))]);
  assert.equal(stateOf(f)?.reason, "not-priced");
  await reconcileSocketTriggers([]);
  assert.equal(stateOf(f), null);
});

test("messages become runs one at a time per flow, and the waiting line is bounded", async () => {
  const srv = await wsServer();
  let live = 0;
  let most = 0;
  let calls = 0;
  const f = fake({
    limits: { ...SOCKET_TRIGGER_LIMITS, backoffFirstMs: 30, backoffMaxMs: 120, stableAfterMs: 50, openTimeoutMs: 2_000, pendingDeliveries: 3, startsPerMinute: 100 },
    deliver: async () => {
      calls++;
      live++;
      most = Math.max(most, live);
      await new Promise((r) => setTimeout(r, 40));
      live--;
      return "started";
    },
  });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("connected", () => stateOf(f)?.state === "connected");
    for (let i = 0; i < 8; i++) srv.peers[0]!.sock.write(textFrame(`{"n":${i}}`));
    await until("the line drained", () => calls >= 4 && live === 0, 3_000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(most, 1, "never two deliveries of one flow at once");
    assert.ok(calls <= 4, `at most the one in hand and 3 waiting were taken (${calls})`);
  } finally {
    await srv.close();
  }
});

test("a failed ledger write is tried again from the same start; a price change splits the slice", async () => {
  const srv = await wsServer();
  let fail = true;
  let price = 0.01;
  const tried: string[] = [];
  const f = fake({ price: () => price, meterSliceMs: 50 });
  setSocketDepsForTest({
    price: () => price,
    funds: async () => null,
    takeLease: async () => true,
    renewLease: async () => true,
    releaseLease: async () => {},
    deliver: async () => "started",
    writeState: async (_t, w, flow, st) => void f.states.set(`${w}/${flow}`, st),
    readCursor: async () => null,
    writeCursor: async () => {},
    meterSliceMs: 50,
    limits: { ...SOCKET_TRIGGER_LIMITS, backoffFirstMs: 30, backoffMaxMs: 120, stableAfterMs: 50, openTimeoutMs: 2_000 },
    meter: async (_t, sl) => {
      if (fail) {
        tried.push(`${sl.from}/${sl.secs}`);
        throw new Error("ledger away");
      }
      f.meters.push({ secs: sl.secs, from: sl.from, id: sl.id, ...(sl.perHour !== undefined ? { perHour: sl.perHour } : {}) });
    },
  });
  const flow = want(flowOf(`trigger: websocket\nurl: ${srv.url}`));
  try {
    await reconcileSocketTriggers([flow]);
    await until("connected", () => stateOf(f)?.state === "connected");
    await new Promise((r) => setTimeout(r, 80));
    await reconcileSocketTriggers([flow]); // slice due, ledger fails
    fail = false;
    await new Promise((r) => setTimeout(r, 80));
    await reconcileSocketTriggers([flow]); // tried again, whole
    assert.equal(tried.length, 1);
    const first = f.meters[0]!;
    assert.equal(`${first.from}/${first.secs}`, tried[0], "the failed slice went again exactly as it was cut");
    const total = f.meters.reduce((n, m) => n + m.secs, 0);
    assert.ok(total >= 0.14, `no open time was lost (${total}s)`);
    assert.equal(first.perHour, 0.01);
    price = 0.02;
    await reconcileSocketTriggers([flow]);
    assert.equal(f.meters.at(-1)!.perHour, 0.01, "time held at the old price is put on the ledger at it");
    await new Promise((r) => setTimeout(r, 20));
    await closeAllSocketTriggers("done");
    assert.equal(f.meters.at(-1)!.perHour, 0.02);
  } finally {
    await srv.close();
  }
});

test("SSE: filter: sees {event, id, data}; a server retry: of 0 is held to the first wait; the cursor survives a new holder of the same stream, not a header that picks another (FOL-729)", async () => {
  let n = 0;
  const asks: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    asks.push(req.headers);
    res.writeHead(200, { "content-type": "text/event-stream" });
    n++;
    if (n === 1) res.end('retry: 0\nid: 7\nevent: trade\ndata: {"sym":"ABC"}\n\n');
    else res.write(`id: ${7 + n}\nevent: trade\ndata: {"sym":"ABC"}\n\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  const f = fake({ limits: { ...SOCKET_TRIGGER_LIMITS, backoffFirstMs: 200, backoffMaxMs: 400, stableAfterMs: 50, openTimeoutMs: 2_000 } });
  try {
    assert.deepEqual(sseFilterPayload({ text: '{"sym":"ABC"}', id: "7", event: "trade", sse: true }), { event: "trade", id: "7", data: { sym: "ABC" } });
    assert.deepEqual(sseFilterPayload({ text: "plain", sse: true }), { event: "message", data: "plain" });
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("reconnecting", () => f.history.some((h) => h.state === "reconnecting"));
    const r = f.history.find((h) => h.state === "reconnecting")!;
    const wait = new Date(r.nextTryAt!).getTime() - new Date(r.updatedAt).getTime();
    assert.ok(wait >= 95, `retry: 0 did not make it spin (${wait} ms)`);
    await until("second event", () => f.delivered.length === 2, 3_000);
    assert.equal(f.cursors.get("desk/feed")?.id, "9");
    // A header that is now sent can pick another stream (an account, a
    // channel): that stream starts afresh, never from this one's id (FOL-729).
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}\nheaders: {x-client: two}`))]);
    await until("the third ask", () => asks.length >= 3, 3_000);
    assert.equal(asks.at(-1)!["last-event-id"], undefined, "another stream: no Last-Event-ID from the old one");
    await until("the new stream's first event", () => f.delivered.length === 3, 3_000);
    assert.equal(f.cursors.get("desk/feed")?.id, "10");
    // The same headers written differently (name case, order) are the same
    // stream: a new holder resumes from the cursor.
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}\nheaders: {X-Client: two}`))]);
    await until("the fourth ask", () => asks.length >= 4, 3_000);
    assert.equal(asks.at(-1)!["last-event-id"], "10", "same stream: resumed");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("an SSE flow with headers keeps the checkpoint the version before FOL-729 stored for it (FOL-729, Codex r1)", async () => {
  const asks: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    asks.push(req.headers);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('id: 6\ndata: {}\n\n');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  const f = fake();
  // What that version stored: the address and query only, no version mark.
  const legacy = crypto.createHash("sha256").update(JSON.stringify([url, {}])).digest("hex").slice(0, 32);
  f.cursors.set("desk/feed", { stream: legacy, id: "5" });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}\nheaders: {x-client: one}`))]);
    await until("the first ask", () => asks.length >= 1, 3_000);
    assert.equal(asks[0]!["last-event-id"], "5", "resumed from the stored checkpoint");
    await until("the next checkpoint", () => f.cursors.get("desk/feed")?.id === "6", 3_000);
    assert.notEqual(f.cursors.get("desk/feed")?.stream, legacy, "written again under the stream's own identity");
    assert.equal((f.cursors.get("desk/feed") as { who?: string } | undefined)?.who, "", "written again with who it was opened as");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---- Codex round 2 (FOL-686)

test("SSE handover: the stored cursor never passes an event still waiting to become a run", async () => {
  const server = http.createServer((_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('id: 1\ndata: {"n":1}\n\nid: 2\ndata: {"n":2}\n\n');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const f = fake({ deliver: async (_t, _w, _f, msg) => (f.delivered.push(msg), await held, "started") });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("the first delivery in hand", () => f.delivered.length === 1);
    assert.equal(f.cursors.get("desk/feed"), undefined, "nothing handled yet: no cursor");
    setTimeout(release, 50);
    await reconcileSocketTriggers([]); // undeployed while event 1 is in admission and 2 waits
    assert.equal(f.delivered.length, 1, "the waiting event was not delivered by a holder that let go");
    assert.equal(f.cursors.get("desk/feed"), undefined, "removed with the flow");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("SSE graceful handover: an event handled while the holder stops moves the stored cursor before the lease goes, so the next holder does not run it again (FOL-729)", async () => {
  const server = http.createServer((_q, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('id: 1\ndata: {"n":1}\n\n');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  // The cursor store answers slowly: the write is still on its way when the stop would hand the lease on.
  const released: string[] = [];
  const g = fake({
    deliver: async (_t, _w, _f, msg) => (g.delivered.push(msg), await held, "started"),
    writeCursor: async (_t, w, flow, c) => {
      await new Promise((r) => setTimeout(r, 100));
      if (c) g.cursors.set(`${w}/${flow}`, c);
    },
    releaseLease: async (k) => {
      released.push(`${k}@${g.cursors.get("desk/feed")?.id ?? "none"}`);
      g.leases.delete(k);
    },
  });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("the event in hand", () => g.delivered.length === 1);
    setTimeout(release, 50);
    await closeAllSocketTriggers("handover"); // a deploy: this pod lets go while event 1 becomes a run
    assert.equal(g.cursors.get("desk/feed")?.id, "1", "the run it made is past the cursor");
    assert.ok(released.length && released.every((r) => r.endsWith("@1")), `the lease went only once the cursor was written: ${released.join(", ")}`);
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("SSE: a stream that ends at once is not left connected — it tries again; an id that cannot be a header is not kept", async () => {
  let asks = 0;
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    asks++;
    seen.push(req.headers["last-event-id"] as string | undefined);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("id: café\ndata: x\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  const f = fake();
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("asked again", () => asks >= 3, 3_000);
    assert.ok(f.history.some((h) => h.state === "reconnecting"));
    assert.deepEqual(seen.slice(0, 3), [undefined, undefined, undefined]);
    assert.equal(f.cursors.get("desk/feed"), undefined);
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---- Codex round 3 (FOL-686)

test("an echoed secret is masked however it is spelled: plain, URL-encoded, JSON-escaped, as UTF-8 bytes", () => {
  const values = { TOKEN: "s3crét-\"value\"" };
  const mask = masker(values);
  assert.equal(mask(`x ${values.TOKEN} y`), "x [TOKEN] y");
  assert.equal(mask(encodeURIComponent(values.TOKEN)), "[TOKEN]");
  const escaped = JSON.stringify({ echo: values.TOKEN });
  assert.equal(JSON.parse(maskJson(mask(escaped), mask)).echo, "[TOKEN]");
  const unicode = '{"echo":"s3cr\\u00e9t-\\"value\\""}'; // another spelling of the same string
  assert.equal(JSON.parse(maskJson(mask(unicode), mask)).echo, "[TOKEN]");
  const bytes = Buffer.from(`<${values.TOKEN}>`, "utf8").toString("latin1");
  assert.equal(Buffer.from(byteMasker(values)(bytes), "latin1").toString("utf8"), "<[TOKEN]>");
  assert.equal(maskJson('{"a": 1}', mask), '{"a": 1}', "untouched JSON keeps its own spelling");
});

test("slices a stopped holder could not bill are tried again later, unchanged", async () => {
  const srv = await wsServer();
  let fail = true;
  const got: string[] = [];
  const f = fake({ meter: async (_t, sl) => { if (fail) throw new Error("ledger away"); got.push(`${sl.from}/${sl.secs}`); } });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("connected", () => stateOf(f)?.state === "connected");
    await new Promise((r) => setTimeout(r, 40));
    await reconcileSocketTriggers([]); // stopped; the ledger refuses its last slice
    assert.equal(got.length, 0);
    fail = false;
    await reconcileSocketTriggers([]); // a later pass settles it
    await until("the orphan settled", () => got.length === 1);
  } finally {
    await srv.close();
  }
});

test("SSE: an id with no data moves the stored cursor, in order; an empty id is never sent back", async () => {
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers["last-event-id"] as string | undefined);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (seen.length === 1) res.end('id: 5\ndata: {"n":5}\n\nid:\n\n');
    else res.write(": hold\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  const f = fake();
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("asked again", () => seen.length >= 2, 3_000);
    assert.equal(f.cursors.get("desk/feed")?.id, "", "the reset is the stored cursor");
    assert.equal(seen[1], undefined, "an empty id is not sent as Last-Event-ID");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("after a shutdown for good, a reconcile opens nothing", async () => {
  const srv = await wsServer();
  fake();
  try {
    await closeAllSocketTriggers("the platform is shutting down", { forGood: true });
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(srv.peers.length, 0);
  } finally {
    resetSocketTriggersForTest();
    await srv.close();
  }
});

test("the holder's fence is asked under the flow's admission lock: let go, and nothing is started", async () => {
  const { admitFlowRun, AdmissionRefused } = await import("../src/flow-admission.ts");
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/\noverlap: skip");
  await assert.rejects(
    admitFlowRun({ tenant: "acme", workspace: "desk", flow, tags: ["websocket"], fence: () => false }),
    (e: unknown) => e instanceof AdmissionRefused && e.code === "fenced",
  );
});

// ---- Codex round 4 (FOL-686)

test("the fence is asked again at the last moment, just before the run is written", async () => {
  const { enqueueFlowRun } = await import("../src/queue.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk", "flows"), { recursive: true });
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/");
  await assert.rejects(enqueueFlowRun(tenant, "desk", flow.steps, flow.name, null, ["websocket"], null, { fence: () => false }), (e: { code?: string }) => e.code === "fenced");
});

test("a deeply nested message is masked without a stack overflow; a too-short secret is refused", async () => {
  const mask = masker({ T: "abcd-secret" });
  const deep = "[".repeat(20_000) + '"abcd-secret"' + "]".repeat(20_000);
  const out = maskJson(deep, mask);
  assert.ok(out.includes("[T]") && !out.includes("abcd-secret"));
  assert.equal(maskJson(deep, masker({})), deep, "nothing to mask: the text as it came, unparsed");
  // Objects as deep, the secret escaped so only the parsed form shows it,
  // and as deep as a 256 KiB message allows: written back without recursion
  // (Node 22's JSON.stringify overflowed here on Linux CI).
  const objs = '{"a":'.repeat(40_000) + '"abcd\\u002dsecret"' + "}".repeat(40_000);
  const masked = maskJson(objs, mask);
  assert.equal(masked, '{"a":'.repeat(40_000) + '"[T]"' + "}".repeat(40_000));
  const arrs = "[".repeat(120_000) + '"abcd-secret"' + "]".repeat(120_000);
  assert.equal(maskJson(arrs, mask), "[".repeat(120_000) + '"[T]"' + "]".repeat(120_000));
  // The iterative writer gives JSON.stringify's text for a parsed value.
  for (const v of [null, 1, -0.5, 1e21, "x\u2028\"y", true, [], {}, [1, [2, {}], { "2": 1, b: [null, "s"], "1": { c: false } }], { "": "", "\u0000k": [[[]]] }]) {
    assert.equal(jsonText(JSON.parse(JSON.stringify(v))), JSON.stringify(v));
  }
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant), { recursive: true });
  setSecret(tenant, "PIN", "123");
  const spec = flowOf("trigger: websocket\nurl: wss://stream.example.com/ws\nheaders: {x-pin: '${PIN}'}").socket!;
  const r = await socketSecrets(tenant, "desk", spec);
  assert.match("refuse" in r ? r.refuse : "", /shorter than 4/);
});

// ---- Codex round 5 (FOL-686)

test("SSE: a fenced delivery is read again from the last handled event; a failure that is not a fence is final", async () => {
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers["last-event-id"] as string | undefined);
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (seen.length === 1) res.write('id: 1\ndata: {"n":1}\n\nid: 2\ndata: {"n":2}\n\nid: 3\ndata: {"n":3}\n\n');
    else res.write(": hold\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  let calls = 0;
  const f = fake({
    deliver: async (_t, _w, _f, msg) => {
      calls++;
      f.delivered.push(msg);
      if (msg.id === "1") throw new Error("the gate's own write failed"); // final: handled
      if (msg.id === "2" && calls === 2) return "lost"; // fenced: read again
      return "started";
    },
  });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("reopened", () => seen.length >= 2, 3_000);
    assert.equal(seen[1], "1", "reopened from the last event handled (1, final), not the last received (3)");
    assert.equal(f.cursors.get("desk/feed")?.id, "1");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---- Codex rounds 6–8 (FOL-686): a keyed delivery's run is its claim

test("a keyed message makes one run, whichever holder gets there: the second copy is a duplicate", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk", "flows"), { recursive: true });
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/\nidempotency: body:id");
  const msg: SocketMessage = { text: '{"id":"m-1"}' };
  // Old and new holder mid-handover, both with the same message, at once.
  const both = await Promise.all([deliverSocketMessage(tenant, "desk", flow, msg, "old"), deliverSocketMessage(tenant, "desk", flow, msg, "new")]);
  assert.deepEqual(both.sort(), ["dropped", "started"]);
  assert.equal(listRunSummaries(tenant, "desk").filter((r) => r.flow === flow.name).length, 1);
  // Later still a duplicate.
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, msg, "later"), "dropped");
  assert.equal(listRunSummaries(tenant, "desk").filter((r) => r.flow === flow.name).length, 1);
});

test("a holder that let go starts nothing and leaves the message for its successor", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk", "flows"), { recursive: true });
  const flow = flowOf("trigger: websocket\nprotocol: sse\nurl: https://x.example/events\nidempotency: last-event-id");
  const msg: SocketMessage = { text: '{"n":7}', id: "7", sse: true };
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, msg, "old", () => false), "lost");
  assert.equal(listRunSummaries(tenant, "desk").length, 0);
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, msg, "new"), "started");
  assert.equal(listRunSummaries(tenant, "desk").length, 1);
});

test("an event id is a key only within its stream: the same id from a new stream starts again (Codex cut review)", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk", "flows"), { recursive: true });
  const flow = flowOf("trigger: websocket\nprotocol: sse\nurl: https://x.example/events\nidempotency: last-event-id");
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, { text: "{}", id: "1", sse: true, stream: "a" }, "conn"), "started");
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, { text: "{}", id: "1", sse: true, stream: "a" }, "conn"), "dropped", "same stream: a duplicate");
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, { text: "{}", id: "1", sse: true, stream: "b" }, "conn"), "started", "another stream's 1 is another event");
  assert.equal(listRunSummaries(tenant, "desk").length, 2);
});

test("a start that could not be queued leaves no run behind, so its retry starts", async () => {
  const { enqueueFlowRun } = await import("../src/queue.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk", "flows"), { recursive: true });
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/");
  const pending = path.join(process.env.FOLDRUN_DATA!, "queue", "pending");
  const had = fs.existsSync(pending);
  const moved = `${pending}.moved-${crypto.randomBytes(3).toString("hex")}`;
  if (had) fs.renameSync(pending, moved);
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  fs.writeFileSync(pending, "not a folder");
  try {
    await assert.rejects(enqueueFlowRun(tenant, "desk", flow.steps, flow.name, null, ["websocket"], null, {}));
  } finally {
    fs.rmSync(pending, { force: true });
    if (had) fs.renameSync(moved, pending);
  }
  assert.equal(listRunSummaries(tenant, "desk").length, 0, "no queued run without a job");
});

test("SSE cursor without Redis: a replaced owner's late write never puts back an older cursor", async () => {
  const sched = await import("../src/scheduler.ts");
  const dir = path.join(process.env.FOLDRUN_DATA!, "socket-triggers", "cursors");
  // Two owners' files, as a stalled holder and its successor would leave them.
  const { readSocketCursorForTest } = await import("../src/socket-triggers.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  const flowDir = (await import("../src/socket-triggers.ts")).cursorDirForTest(tenant, "desk", "feed");
  fs.mkdirSync(flowDir, { recursive: true });
  fs.writeFileSync(path.join(flowDir, `${String(2000).padStart(16, "0")}.json`), JSON.stringify({ stream: "s", id: "9" })); // successor
  fs.writeFileSync(path.join(flowDir, `${String(1000).padStart(16, "0")}.json`), JSON.stringify({ stream: "s", id: "3" })); // the stalled one, written last
  assert.deepEqual(await readSocketCursorForTest(tenant, "desk", "feed"), { stream: "s", id: "9" });
  assert.ok(dir && sched.schedulerFileLeaseEpoch !== undefined);
});

test("a keyed event-stream message whose start failed in passing is read again, and made once", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk", "flows"), { recursive: true });
  const sse = flowOf("trigger: websocket\nprotocol: sse\nurl: https://x.example/events\nidempotency: last-event-id");
  const pending = path.join(process.env.FOLDRUN_DATA!, "queue", "pending");
  const had = fs.existsSync(pending);
  const moved = `${pending}.moved-${crypto.randomBytes(3).toString("hex")}`;
  if (had) fs.renameSync(pending, moved);
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  fs.writeFileSync(pending, "not a folder");
  try {
    assert.equal(await deliverSocketMessage(tenant, "desk", sse, { text: "{}", id: "5", sse: true }, "conn"), "lost");
  } finally {
    fs.rmSync(pending, { force: true });
    if (had) fs.renameSync(moved, pending);
  }
  assert.equal(listRunSummaries(tenant, "desk").length, 0);
  assert.equal(await deliverSocketMessage(tenant, "desk", sse, { text: "{}", id: "5", sse: true }, "conn"), "started", "read again: made once");
  assert.equal(await deliverSocketMessage(tenant, "desk", sse, { text: "{}", id: "5", sse: true }, "conn"), "dropped");
  assert.equal(listRunSummaries(tenant, "desk").length, 1);
});

test("an event-stream cursor that cannot be read is not a first connection (Codex r12)", async () => {
  const { readSocketCursorForTest, cursorDirForTest } = await import("../src/socket-triggers.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  assert.equal(await readSocketCursorForTest(tenant, "desk", "feed"), null, "none yet");
  const dir = cursorDirForTest(tenant, "desk", "feed");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(dir, "not a folder"); // a store that does not answer
  await assert.rejects(readSocketCursorForTest(tenant, "desk", "feed"));
  fs.rmSync(dir, { force: true });
});

test("a stored cursor this platform did not write is not a first connection (Codex r13)", async () => {
  const { readSocketCursorForTest, cursorDirForTest } = await import("../src/socket-triggers.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  const dir = cursorDirForTest(tenant, "desk", "feed");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${String(1).padStart(16, "0")}.json`), JSON.stringify({ stream: 3 }));
  await assert.rejects(readSocketCursorForTest(tenant, "desk", "feed"));
  fs.writeFileSync(path.join(dir, `${String(2).padStart(16, "0")}.json`), "null");
  assert.equal(await readSocketCursorForTest(tenant, "desk", "feed"), null, "removed on purpose");
});

// ---- In/Out S3: a held stream's message asks the flow's run.before hooks

test("a held stream's message asks the run.before hooks (door: stream): refused, nothing made and it is dropped", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  const ws = path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.mkdirSync(path.join(ws, "hooks", "gate"), { recursive: true });
  fs.writeFileSync(path.join(ws, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
  fs.writeFileSync(path.join(ws, "hooks", "gate", "run.mjs"), `export default (s) => s.door === "stream" && s.caller.kind === "unattributed" && !s.task.includes("forbidden") ? { allow: true } : { refuse: "no" }`);
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/\nhooks: [gate]");
  assert.deepEqual(flow.hooks, ["gate"]);
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, { text: "forbidden" }, "c"), "dropped");
  assert.equal(listRunSummaries(tenant, "desk").length, 0);
  assert.equal(await deliverSocketMessage(tenant, "desk", flow, { text: "fine" }, "c"), "started");
  assert.equal(listRunSummaries(tenant, "desk").length, 1);
});

test("an unkeyed stream message whose run.before hooks are busy is tried again in place, never rewound, then starts", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const { DOOR_LIMITS } = await import("../../foldrun-core/src/door.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  const ws = path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.mkdirSync(path.join(ws, "hooks", "gate"), { recursive: true });
  fs.writeFileSync(path.join(ws, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
  fs.writeFileSync(path.join(ws, "hooks", "gate", "run.mjs"), "export default () => ({ allow: true })");
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/\nhooks: [gate]");
  const was = DOOR_LIMITS.perKey;
  (DOOR_LIMITS as { perKey: number }).perKey = 0; // every run.before hook busy for this account
  const freed = setTimeout(() => { (DOOR_LIMITS as { perKey: number }).perKey = was; }, 700);
  try {
    assert.equal(await deliverSocketMessage(tenant, "desk", { ...flow, sse: true } as never, { text: "tick", sse: true } as never, "c"), "started");
    assert.equal(listRunSummaries(tenant, "desk").length, 1, "made once the engine had room");
  } finally {
    clearTimeout(freed);
    (DOOR_LIMITS as { perKey: number }).perKey = was;
  }
});

test("a stream holder that lets go while its run.before hooks are busy says lost, so the next holder replays the message", async () => {
  const { deliverSocketMessage } = await import("../src/socket-triggers.ts");
  const { listRunSummaries } = await import("../../foldrun-core/src/store.ts");
  const { DOOR_LIMITS } = await import("../../foldrun-core/src/door.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  const ws = path.join(process.env.FOLDRUN_DATA!, tenant, "workspaces", "desk");
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.mkdirSync(path.join(ws, "hooks", "gate"), { recursive: true });
  fs.writeFileSync(path.join(ws, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
  fs.writeFileSync(path.join(ws, "hooks", "gate", "run.mjs"), "export default () => ({ allow: true })");
  const flow = flowOf("trigger: websocket\nurl: wss://x.example/\nhooks: [gate]");
  const was = DOOR_LIMITS.perKey;
  (DOOR_LIMITS as { perKey: number }).perKey = 0;
  // Held through the first admission (its fence asks once, before the hook);
  // let go when the busy answer reaches the retry, which asks next. Without
  // the fix the busy error is rethrown and the message is "dropped".
  let asks = 0;
  const stillHeld = () => ++asks <= 1;
  try {
    assert.equal(await deliverSocketMessage(tenant, "desk", { ...flow, sse: true } as never, { text: "tick", sse: true } as never, "c", stillHeld), "lost");
    assert.equal(listRunSummaries(tenant, "desk").length, 0);
  } finally {
    (DOOR_LIMITS as { perKey: number }).perKey = was;
  }
});

test("In/Out S3: a stream message's door fingerprint is the connection it came in on: a rotated credential or a moved stream is another door", async () => {
  const { socketRevisionNow, socketDeliveryRevision } = await import("../src/socket-triggers.ts");
  const tenant = `t${crypto.randomBytes(3).toString("hex")}`;
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, tenant), { recursive: true });
  setSecret(tenant, "FEED_TOKEN", "first");
  const flow = flowOf("trigger: websocket\nurl: wss://stream.example.com/ws\ndebounce: 1\nheaders: {authorization: 'Bearer ${FEED_TOKEN}'}");
  const at = await socketRevisionNow(tenant, "desk", flow);
  assert.equal(await socketRevisionNow(tenant, "desk", flow), at);
  setSecret(tenant, "FEED_TOKEN", "second");
  assert.notEqual(await socketRevisionNow(tenant, "desk", flow), at, "a rotated credential: maybe another account's stream");
  setSecret(tenant, "FEED_TOKEN", "first");
  const moved = flowOf("trigger: websocket\nurl: wss://other.example.com/ws\ndebounce: 1\nheaders: {authorization: 'Bearer ${FEED_TOKEN}'}");
  assert.notEqual(await socketRevisionNow(tenant, "desk", moved), at, "another stream");
  assert.equal(typeof socketDeliveryRevision(flow, "print"), "string");
  setSecret(tenant, "FEED_KEY", "k-value");
  const ab = flowOf("trigger: websocket\nurl: wss://stream.example.com/ws\ndebounce: 1\nheaders: {authorization: 'Bearer ${FEED_TOKEN}', x-key: '${FEED_KEY}'}");
  const ba = flowOf("trigger: websocket\nurl: wss://stream.example.com/ws\ndebounce: 1\nheaders: {x-key: '${FEED_KEY}', authorization: 'Bearer ${FEED_TOKEN}'}");
  assert.equal(await socketRevisionNow(tenant, "desk", ab), await socketRevisionNow(tenant, "desk", ba), "headers reordered: the same stream");
  const bound = await socketRevisionNow(tenant, "desk", flow);
  setSecretSites(tenant, "FEED_TOKEN", ["stream.example.com"]);
  assert.notEqual(await socketRevisionNow(tenant, "desk", flow), bound, "where a credential may go is part of it");
  setSecretSites(tenant, "FEED_TOKEN", ["a.example.com", "stream.example.com"]);
  const two = await socketRevisionNow(tenant, "desk", flow);
  setSecretSites(tenant, "FEED_TOKEN", ["stream.example.com", "a.example.com"]);
  assert.equal(await socketRevisionNow(tenant, "desk", flow), two, "the same sites in another order: the same binding");
});

test("In/Out S3: a cursor written as another account is not resumed (no Last-Event-ID); one from before identities is", async () => {
  const asks: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    asks.push(req.headers);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("id: 7\ndata: {}\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/events`;
  const f = fake();
  const cur = () => f.cursors.get("desk/feed") as { who?: string; stream: string; id: string } | undefined;
  const again = async (stored: object, replace = false) => {
    await closeAllSocketTriggers("done");
    f.cursors.set("desk/feed", (replace ? stored : { ...(cur() as object), ...stored }) as never);
    const before = asks.length;
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("the ask", () => asks.length > before, 3_000);
    await until("a checkpoint", () => cur()?.id === "7" && cur()?.who === "", 3_000);
  };
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nprotocol: sse\nurl: ${url}`))]);
    await until("the checkpoint", () => cur()?.id === "7", 3_000);
    const stream = cur()!.stream;
    await again({ who: "account-a", id: "3" });
    assert.equal(asks.at(-1)!["last-event-id"], undefined, "another account: not resumed from its cursor");
    await again({ stream, id: "3", v: 2 }, true);
    assert.equal(asks.at(-1)!["last-event-id"], "3", "a cursor from before identities: resumed");
  } finally {
    await closeAllSocketTriggers("done");
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("FOL-784: a holder replaced for a changed file lets go of its own hold only; the new one is held before it opens, after the lease", async () => {
  const srv = await wsServer();
  const asks: string[] = [];
  const released: string[] = [];
  const order: string[] = [];
  const f = fake({
    price: () => 0.6,
    funds: async (_t, ask) => (ask && (asks.push(ask.key), order.push("funds")), null),
    release: async (_t, key) => void released.push(key),
    claudeOnly: () => true,
    takeLease: async (k) => (order.push("lease"), f.leases.add(k), true),
  });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("connected", () => stateOf(f)?.state === "connected");
    const first = asks[0]!;
    assert.deepEqual(order.slice(0, 2), ["lease", "funds"], "the lease first, then the hold");
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}?v=2`))]);
    await until("connected again", () => stateOf(f)?.state === "connected" && asks.length >= 2);
    const second = asks.at(-1)!;
    assert.notEqual(second, first, "the new holder has its own key");
    assert.ok(released.includes(first), "the old one let go of its own");
    assert.ok(!released.includes(second), "and not the new one's");
  } finally {
    await closeAllSocketTriggers("test over");
    await srv.close();
  }
});

test("FOL-784: a stopped holder whose last slices could not reach the ledger keeps its hold until they land", async () => {
  const srv = await wsServer();
  const released: string[] = [];
  let ledgerUp = false;
  let key = "";
  fake({
    price: () => 0.6,
    funds: async (_t, ask) => (ask && (key = ask.key), null),
    release: async (_t, k) => void released.push(k),
    claudeOnly: () => true,
    meter: async () => {
      if (!ledgerUp) throw new Error("ledger down");
    },
  });
  try {
    await reconcileSocketTriggers([want(flowOf(`trigger: websocket\nurl: ${srv.url}`))]);
    await until("held", () => key !== "");
    await new Promise((r) => setTimeout(r, 30));
    await closeAllSocketTriggers("test over");
    assert.ok(!released.includes(key), "slices still owed: the hold stays");
    ledgerUp = true;
    await reconcileSocketTriggers([]); // settles the orphans
    await until("released", () => released.includes(key));
  } finally {
    await srv.close();
  }
});

test("a suspended account holds no connection: one held is closed at the next pass, a new one never opened; resumed, it opens again", async () => {
  const srv = await wsServer();
  let suspended: string | null = null;
  const f = fake({ halted: async () => suspended });
  try {
    const flow = flowOf(`trigger: websocket\nurl: ${srv.url}`);
    await reconcileSocketTriggers([want(flow)]);
    await until("connected", () => stateOf(f)?.state === "connected");
    suspended = "account acme is suspended: abuse";
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(stateOf(f)?.state, "refused");
    assert.equal(stateOf(f)?.reason, "suspended");
    assert.equal(heldSocketTriggers().length, 0, "closed");
    const peers = srv.peers.length;
    await reconcileSocketTriggers([want(flow)]);
    assert.equal(srv.peers.length, peers, "not opened again while suspended");
    suspended = null;
    await reconcileSocketTriggers([want(flow)]);
    await until("reopened", () => stateOf(f)?.state === "connected");
  } finally {
    await srv.close();
  }
});

test("one account holds at most MAX_HELD_PER_ACCOUNT connections across its projects; the ones held keep their place; another account is not counted against it", async () => {
  const srv = await wsServer();
  const f = fake();
  try {
    const flows = Array.from({ length: MAX_HELD_PER_ACCOUNT + 3 }, (_, i) => want(flowOf(`trigger: websocket\nurl: ${srv.url}`, `f${String(i).padStart(2, "0")}`), "acme", `w${i % 3}`));
    const other = want(flowOf(`trigger: websocket\nurl: ${srv.url}`, "z"), "other", "desk");
    await reconcileSocketTriggers([...flows.slice(3), other]); // 20 held, ordered by name
    assert.equal(heldSocketTriggers().filter((h) => h.key.startsWith("acme/")).length, MAX_HELD_PER_ACCOUNT);
    assert.ok(heldSocketTriggers().some((h) => h.key.startsWith("other/")), "another account has its own count");
    await reconcileSocketTriggers([...flows, other]); // three more, names sorting first
    const mine = heldSocketTriggers().filter((h) => h.key.startsWith("acme/"));
    assert.equal(mine.length, MAX_HELD_PER_ACCOUNT, "never past the cap");
    const first = f.states.get("w0/f00");
    assert.equal(first?.state, "refused");
    assert.equal(first?.reason, "limit");
  } finally {
    await srv.close();
  }
});

test("renamed SSE flow resumes from the file cursor issued under its previous name", async () => {
  const { workspaceDir, readFlow } = await import("../../foldrun-core/src/store.ts");
  const { renameWorkspaceFile } = await import("../../foldrun-core/src/source-rename.ts");
  const tenant = "socket-rename-" + crypto.randomUUID();
  const workspace = "desk";
  const root = workspaceDir(tenant,workspace);
  fs.mkdirSync(path.join(root,"flows"), {recursive:true});
  const url = "https://example.test/messages";
  fs.writeFileSync(path.join(root,"flows/feed.md"), `---\ntrigger: websocket\nprotocol: sse\nurl: ${url}\n---\n1. [[watcher]]\n`);
  const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex").slice(0,32);
  const dir = path.join(process.env.FOLDRUN_DATA!, "socket-triggers/cursors", tenant, hash(workspace+"\tfeed"));
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(path.join(dir,"0000000000000001.json"), JSON.stringify({id:"msg-42",stream:hash(JSON.stringify([url,{}]))}));
  renameWorkspaceFile(tenant,workspace,"flows/feed.md","flows/updates.md");
  let resumeHeader: string | null = null;
  setSocketDepsForTest({
    halted: async () => null, price: () => undefined, takeLease: async () => true, renewLease: async () => true, releaseLease: async () => {},
    writeState: async () => {},
    fetch: async (_url,init) => {
      resumeHeader = new Headers(init.headers).get("last-event-id");
      return new Response(new ReadableStream(), {headers: {"content-type":"text/event-stream"}});
    }
  });
  await reconcileSocketTriggers([want(readFlow(tenant,workspace,"updates")!,tenant,workspace)]);
  assert.equal(resumeHeader,"msg-42");
});
