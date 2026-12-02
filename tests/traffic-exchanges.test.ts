// Traffic receipts on the proxy's request paths (traffic plan, slice 2):
// forward() — plain HTTP and intercepted HTTPS — and WebSocket upgrades,
// counted per exchange as the HTTP bytes moved upstream (a compressed answer
// as it came, never decoded), and the browse service's signed proxy login
// counted as exempt (C4).
//
//   node --test tests/traffic-exchanges.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.env.FOLDRUN_SECRET_KEY ??= "traffic-exchanges-test-key";
delete process.env.FOLDRUN_REDIS_URL;

const { resetReceiptsForTest } = await import("../src/traffic-receipts.ts");
const { openExchangeMetersForTest } = await import("../src/traffic-exchanges.ts");
const { browseProxyUser, egressHooks, isBrowseCredential, proxyToken, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
const { headBytes } = await import("../src/ssrf.ts");
const { leafFor } = await import("../src/egress-ca.ts");
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";

const meterId = () => crypto.randomUUID();
const auth = (user: string, token: string) => `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
/** The browse service's signed login, as its relay sends it: `foldrun:<token>.<sig>`. */
const signedAuth = (user: string, token: string) => auth("foldrun", `${token}.${user.slice("browse.".length)}`);
const tokenOf = (proxyUrl: string) => decodeURIComponent(new URL(proxyUrl).password);

/** A site that answers a GET with 100,000 zero bytes gzipped, and a POST
 *  with how much it read. */
const PLAIN = 100_000;
const GZ = zlib.gzipSync(Buffer.alloc(PLAIN));
async function site() {
  const server = http.createServer((req, res) => {
    let read = 0;
    req.on("data", (d: Buffer) => (read += d.length));
    req.on("end", () => {
      if (req.method === "POST") return void res.writeHead(200, { "content-type": "text/plain" }).end(String(read));
      res.writeHead(200, { "content-type": "application/octet-stream", "content-encoding": "gzip", "content-length": String(GZ.length) }).end(GZ);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

/** One request through the forward door as an http_proxy client sends it. */
function viaProxy(proxyPort: number, url: string, authorization: string, opts: { method?: string; body?: Buffer } = {}): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, method: opts.method ?? "GET", path: url, headers: { "proxy-authorization": authorization, host: new URL(url).host } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts) }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

async function withProxy<T>(body: (port: number) => Promise<T>): Promise<T> {
  resetReceiptsForTest();
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  try {
    return await body(proxy.port);
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
  }
}

const open = (): EgressGrant => ({ secrets: {}, network: { level: "trusted", hosts: ["localhost"] } });

test("a head's size is its lines as HTTP/1.1 writes them, from either shape undici hands", () => {
  // "GET / HTTP/1.1\r\n" 16, "host: a\r\n" 9, "x: 1\r\nx: 2\r\n" 12, "\r\n" 2
  assert.equal(headBytes("GET / HTTP/1.1", { host: "a", x: ["1", "2"] }), 39);
  assert.equal(headBytes("GET / HTTP/1.1", ["host", "a", "x", "1", "x", "2"]), 39);
  assert.equal(headBytes("GET / HTTP/1.1", undefined), 18);
});

test("plain HTTP through the forward door: the answer counted as it came (gzipped, not decoded), the upload as sent", async () => {
  const s = await site();
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x1", grant: open(), step: 0, meter: meterId() } as never))!;
      const token = tokenOf(lease.proxy!);
      const got = await viaProxy(port, `http://localhost:${s.port}/file`, auth("foldrun", token));
      assert.equal(got.status, 200);
      assert.equal(got.body.length, PLAIN, "the sandbox gets the page decoded, as before");
      const up = await viaProxy(port, `http://localhost:${s.port}/up`, auth("foldrun", token), { method: "POST", body: Buffer.alloc(5_000, 7) });
      assert.equal(up.body.toString(), "5000");
      await lease.release();
      const r = (await lease.traffic!())!;
      assert.ok(r, "a receipt");
      // Received: the gzipped body twice-ish small, never the 100,000 decoded.
      assert.ok(r.rxBytes > GZ.length && r.rxBytes < GZ.length + 1_000, `received ${r.rxBytes}, gzipped body ${GZ.length}`);
      // Sent: the upload's body and both request heads.
      assert.ok(r.txBytes > 5_000 && r.txBytes < 5_000 + 1_000, `sent ${r.txBytes}`);
      assert.equal(r.exemptRxBytes + r.exemptTxBytes, 0, "nothing exempt");
    });
  } finally {
    s.close();
  }
});

test("the browse service's signed login is exempt (C4); a made-up one is the step's own traffic", async () => {
  const s = await site();
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x2", grant: open(), step: 0, meter: meterId() } as never))!;
      const token = tokenOf(lease.proxy!);
      const user = browseProxyUser(token)!;
      assert.match(user, /^browse\.[A-Za-z0-9_-]{43}$/);
      assert.equal(isBrowseCredential(signedAuth(user, token), token), true);
      assert.equal(isBrowseCredential(auth(user, token), token), false, "the old form, the name as the user, is not signed");
      assert.equal(isBrowseCredential(signedAuth(user, "another-token-0123456789"), token), false, "signed for another lease");
      const forged = `browse.${"A".repeat(43)}`;
      assert.equal(isBrowseCredential(signedAuth(forged, token), token), false);
      assert.equal(proxyToken(signedAuth(user, token)), token, "a signed login this proxy can check opens the lease");
      assert.equal(proxyToken(signedAuth(forged, token)), null, "a signed form it cannot check is refused (407), never the step's own");
      assert.equal((await viaProxy(port, `http://localhost:${s.port}/a`, signedAuth(user, token))).status, 200);
      // A proxy older than C4 takes only a dotless token: the signed form is refused there.
      assert.equal(/^[A-Za-z0-9_-]{16,}$/.test(`${token}.${user.slice(7)}`), false);
      await lease.release();
      const r = (await lease.traffic!())!;
      assert.equal(r.rxBytes + r.txBytes, 0, "nothing billable");
      assert.ok(r.exemptRxBytes > GZ.length, `exempt ${r.exemptRxBytes}`);

      const lease2 = (await egressHooks.lease({ tenant: "acme", runId: "run-x3", grant: open(), step: 0, meter: meterId() } as never))!;
      const token2 = tokenOf(lease2.proxy!);
      assert.equal((await viaProxy(port, `http://localhost:${s.port}/a`, signedAuth(forged, token2))).status, 407, "a forged signature is refused, never counted");
      assert.equal((await viaProxy(port, `http://localhost:${s.port}/a`, auth(forged, token2))).status, 200, "a made-up name as the user still opens the lease's own door");
      await lease2.release();
      const r2 = (await lease2.traffic!())!;
      assert.ok(r2.rxBytes > GZ.length, "counted as billable");
      assert.equal(r2.exemptRxBytes, 0);
    });
  } finally {
    s.close();
  }
});

test("a meter with nothing in flight closes once idle, and what it counted is in the receipt without a release", async () => {
  process.env.FOLDRUN_TRAFFIC_EXCHANGE_IDLE_MS = "200";
  const s = await site();
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x4", grant: open(), step: 0, meter: meterId() } as never))!;
      await viaProxy(port, `http://localhost:${s.port}/a`, auth("foldrun", tokenOf(lease.proxy!)));
      assert.equal(openExchangeMetersForTest(), 1);
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(openExchangeMetersForTest(), 0, "closed once idle");
      const r = (await lease.traffic!())!;
      assert.ok(r.rxBytes > GZ.length);
      await lease.release();
    });
  } finally {
    delete process.env.FOLDRUN_TRAFFIC_EXCHANGE_IDLE_MS;
    s.close();
  }
});

// ---- intercepted HTTPS and WebSockets: a site a secret is bound to.

/** CONNECT, then TLS to the site trusting the egress CA. */
async function intercepted(proxyPort: number, target: string, authorization: string, ca: string): Promise<tls.TLSSocket> {
  const raw = await new Promise<net.Socket>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxyPort, method: "CONNECT", path: target, headers: { "proxy-authorization": authorization } });
    req.on("connect", (res, socket) => (res.statusCode === 200 ? resolve(socket) : reject(new Error(`CONNECT ${res.statusCode}`))));
    req.on("error", reject);
    req.end();
  });
  const secure = tls.connect({ socket: raw, servername: "localhost", ca, rejectUnauthorized: true });
  await new Promise<void>((resolve, reject) => {
    secure.once("secureConnect", () => resolve());
    secure.once("error", reject);
  });
  return secure;
}

/** A TLS site: a GET answered with 3,000 bytes; a WebSocket answered 101
 *  and one frame of 2,000 bytes, then closed. */
async function tlsSite() {
  const own = leafFor("localhost");
  const server = https.createServer({ cert: own.cert, key: own.key }, (_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end(Buffer.alloc(3_000, 1)));
  server.on("upgrade", (req, socket: net.Socket) => {
    if (req.url === "/deny") {
      // A refusal with its own reason phrase, which the count ignores.
      socket.end("HTTP/1.1 401 Nope\r\ncontent-length: 7\r\nx: y\r\n\r\nno, sir");
      return;
    }
    const accept = crypto.createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (req.url === "/up") {
      // Read the client's upload, then reset without a word back.
      let got = 0;
      socket.on("data", (d: Buffer) => {
        got += d.length;
        if (got >= 3_000) socket.destroy();
      });
      return;
    }
    const payload = Buffer.alloc(2_000, 3);
    socket.end(Buffer.concat([Buffer.from([0x82, 126, payload.length >> 8, payload.length & 0xff]), payload]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, close: () => server.close() };
}

/** Write raw HTTP on a socket; resolve everything it got until it closed. */
function exchange(secure: tls.TLSSocket, text: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    secure.on("data", (d: Buffer) => parts.push(d));
    secure.on("close", () => resolve(Buffer.concat(parts)));
    secure.write(text);
  });
}

const bound = (): EgressGrant => ({ secrets: { SITE_KEY: { value: "live-secret", hosts: ["localhost"] } }, network: { level: "none", hosts: [] } });

test("intercepted HTTPS and a WebSocket inside it are counted; under the browse service's login, as exempt", async () => {
  const s = await tlsSite();
  process.env.FOLDRUN_NETWORK_ENFORCE = "1";
  try {
    await withProxy(async (port) => {
      // The step's own: billable.
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x5", grant: bound(), step: 0, meter: meterId() } as never))!;
      const token = tokenOf(lease.proxy!);
      const a = await intercepted(port, `localhost:${s.port}`, auth("foldrun", token), lease.ca!);
      const page = await exchange(a, "GET /p HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${SITE_KEY}\r\nConnection: close\r\n\r\n");
      assert.match(page.toString(), /^HTTP\/1\.1 200 /);
      const ws = await intercepted(port, `localhost:${s.port}`, auth("foldrun", token), lease.ca!);
      const key = crypto.randomBytes(16).toString("base64");
      const frames = await exchange(ws, `GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer \${SITE_KEY}\r\n\r\n`);
      assert.match(frames.toString("latin1"), /^HTTP\/1\.1 101 /);
      await new Promise((r) => setTimeout(r, 100));
      await lease.release();
      const r = (await lease.traffic!())!;
      // The page's 3,000 and the frame's 2,000, with heads.
      assert.ok(r.rxBytes > 5_000 && r.rxBytes < 6_500, `received ${r.rxBytes}`);
      assert.ok(r.txBytes > 0, `sent ${r.txBytes}`);
      assert.equal(r.exemptRxBytes, 0);

      // The browse service's: the same, exempt.
      const lease2 = (await egressHooks.lease({ tenant: "acme", runId: "run-x6", grant: bound(), step: 0, meter: meterId() } as never))!;
      const token2 = tokenOf(lease2.proxy!);
      const b = await intercepted(port, `localhost:${s.port}`, signedAuth(browseProxyUser(token2)!, token2), lease2.ca!);
      await exchange(b, "GET /p HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      await lease2.release();
      const r2 = (await lease2.traffic!())!;
      assert.equal(r2.rxBytes + r2.txBytes, 0, "nothing billable");
      assert.ok(r2.exemptRxBytes > 3_000, `exempt ${r2.exemptRxBytes}`);
    });
  } finally {
    delete process.env.FOLDRUN_NETWORK_ENFORCE;
    s.close();
  }
});

test("the browse service holds the signed name in its relay: the call's environment never has it, and what the browser sends through it is exempt", async () => {
  const { callEnv, startBrowseRelay } = await import("../src/browse-service.mjs");
  const s = await site();
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x7", grant: open(), step: 0, meter: meterId() } as never))!;
      const token = tokenOf(lease.proxy!);
      const user = browseProxyUser(token)!;
      const relay = await startBrowseRelay(`http://127.0.0.1:${port}`, user, token);
      try {
        const { env } = callEnv({}, token, { egress: `http://127.0.0.1:${port}`, relay: relay.url });
        assert.ok(!JSON.stringify(env).includes(user), "the signed name is nowhere in the call's environment");
        assert.equal(new URL(env.HTTPS_PROXY).host, new URL(relay.url).host, "the browser's proxy is the relay");
        assert.equal(decodeURIComponent(new URL(env.HTTPS_PROXY).username), "foldrun");
        // Plain HTTP through the relay, with the plain login the browser has.
        const relayPort = Number(new URL(relay.url).port);
        const got = await viaProxy(relayPort, `http://localhost:${s.port}/a`, auth("foldrun", token));
        assert.equal(got.body.length, PLAIN);
        // A tunnel through the relay (CONNECT), unread by the proxy.
        const tunnelSite = net.createServer((c) => c.once("data", () => c.end(Buffer.alloc(4_000, 1))));
        await new Promise<void>((r) => tunnelSite.listen(0, "127.0.0.1", r));
        const tport = (tunnelSite.address() as net.AddressInfo).port;
        const sock = await new Promise<net.Socket>((resolve, reject) => {
          const req = http.request({ host: "127.0.0.1", port: relayPort, method: "CONNECT", path: `localhost:${tport}`, headers: { "proxy-authorization": auth("foldrun", token) } });
          req.on("connect", (res, c) => (res.statusCode === 200 ? resolve(c) : reject(new Error(`CONNECT ${res.statusCode}`))));
          req.on("error", reject);
          req.end();
        });
        let n = 0;
        await new Promise<void>((resolve) => {
          sock.on("data", (d) => (n += d.length));
          sock.on("close", () => resolve());
          sock.write("hi");
        });
        assert.equal(n, 4_000);
        tunnelSite.close();
      } finally {
        relay.close();
      }
      await new Promise((r) => setTimeout(r, 50));
      await lease.release();
      const r = (await lease.traffic!())!;
      assert.equal(r.rxBytes + r.txBytes, 0, "nothing billable");
      assert.ok(r.exemptRxBytes > GZ.length + 4_000, `exempt ${r.exemptRxBytes}`);
    });
  } finally {
    s.close();
  }
});

test("the call's environment points at the relay only when it is a loopback address", async () => {
  const { callEnv } = await import("../src/browse-service.mjs");
  const token = "x".repeat(20);
  const hostOf = (relay?: string) => new URL(callEnv({}, token, { egress: "http://egress:8090", ...(relay ? { relay } : {}) }).env.HTTPS_PROXY).host;
  assert.equal(hostOf("http://127.0.0.1:4567"), "127.0.0.1:4567");
  assert.equal(hostOf(), "egress:8090");
  assert.equal(hostOf("http://evil.example:80"), "egress:8090");
});

test("a release while a response still streams: its tail is counted before the meter closes", async () => {
  // A site that sends 50,000 bytes slowly.
  const slow = http.createServer((_req, res) => {
    res.writeHead(200, { "content-length": "50000" });
    let n = 0;
    const iv = setInterval(() => {
      res.write(Buffer.alloc(5_000));
      if (++n === 10) {
        clearInterval(iv);
        res.end();
      }
    }, 30);
  });
  await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
  const sp = (slow.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x8", grant: open(), step: 0, meter: meterId() } as never))!;
      const done = viaProxy(port, `http://localhost:${sp}/slow`, auth("foldrun", tokenOf(lease.proxy!)));
      await new Promise((r) => setTimeout(r, 100));
      await lease.release();
      // Read at once, as the runner does: the read waits for the exchange
      // the release left in flight.
      const r = (await lease.traffic!())!;
      const got = await done;
      assert.equal(got.body.length, 50_000);
      assert.ok(r.rxBytes >= 50_000, `received ${r.rxBytes}: the whole answer, not what had come by the release`);
    });
  } finally {
    slow.close();
  }
});

test("a request refused before it reached a site counts nothing", async () => {
  // A port nothing listens on.
  const dead = net.createServer();
  await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
  const dp = (dead.address() as net.AddressInfo).port;
  await new Promise<void>((r) => dead.close(() => r()));
  await withProxy(async (port) => {
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x9", grant: open(), step: 0, meter: meterId() } as never))!;
    const got = await viaProxy(port, `http://localhost:${dp}/x`, auth("foldrun", tokenOf(lease.proxy!)), { method: "POST", body: Buffer.alloc(3_000) });
    assert.equal(got.status, 502);
    await lease.release();
    const r = await lease.traffic!();
    assert.equal((r?.rxBytes ?? 0) + (r?.txBytes ?? 0), 0, `nothing counted: ${JSON.stringify(r)}`);
  });
});

test("a WebSocket upload just before a reset is counted; under the browse service's login, as exempt", async () => {
  const s = await tlsSite();
  process.env.FOLDRUN_NETWORK_ENFORCE = "1";
  const upload = async (user: (token: string) => string) => {
    const lease = (await egressHooks.lease({ tenant: "acme", runId: `run-ws-${crypto.randomUUID()}`, grant: bound(), step: 0, meter: meterId() } as never))!;
    const token = tokenOf(lease.proxy!);
    const name = user(token);
    const ws = await intercepted(port_, `localhost:${s.port}`, name === "foldrun" ? auth(name, token) : signedAuth(name, token), lease.ca!);
    const key = crypto.randomBytes(16).toString("base64");
    const closed = new Promise<void>((r) => ws.on("close", () => r()));
    ws.on("error", () => undefined);
    let head = "";
    await new Promise<void>((resolve) => {
      const onData = (d: Buffer) => {
        head += d.toString("latin1");
        if (head.includes("\r\n\r\n")) {
          ws.off("data", onData);
          resolve();
        }
      };
      ws.on("data", onData);
      ws.write(`GET /up HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    assert.match(head, /^HTTP\/1\.1 101 /);
    // One masked binary frame of 3,000 bytes.
    const payload = Buffer.alloc(3_000, 9);
    const mask = crypto.randomBytes(4);
    ws.write(Buffer.concat([Buffer.from([0x82, 0x80 | 126, payload.length >> 8, payload.length & 0xff]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]));
    await closed;
    await new Promise((r) => setTimeout(r, 100));
    await lease.release();
    return (await lease.traffic!())!;
  };
  let port_ = 0;
  try {
    await withProxy(async (port) => {
      port_ = port;
      const own = await upload(() => "foldrun");
      assert.ok(own.txBytes > 3_000, `sent ${own.txBytes}: the frame, though the site reset at once`);
      const browsing = await upload((t) => browseProxyUser(t)!);
      assert.equal(browsing.rxBytes + browsing.txBytes, 0, "nothing billable");
      assert.ok(browsing.exemptTxBytes > 3_000, `exempt sent ${browsing.exemptTxBytes}`);
    });
  } finally {
    delete process.env.FOLDRUN_NETWORK_ENFORCE;
    s.close();
  }
});

test("the relay opens only for the call's own login and a proxy's request forms; an https proxy address is refused", async () => {
  const { startBrowseRelay } = await import("../src/browse-service.mjs");
  await assert.rejects(startBrowseRelay("https://egress:8443", `browse.${"a".repeat(43)}`, "x".repeat(20)), /not http/);
  await withProxy(async (port) => {
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x10", grant: open(), step: 0, meter: meterId() } as never))!;
    const token = tokenOf(lease.proxy!);
    const relay = await startBrowseRelay(`http://127.0.0.1:${port}`, browseProxyUser(token)!, token);
    const rp = Number(new URL(relay.url).port);
    try {
      assert.equal((await viaProxy(rp, "http://localhost:1/a", "")).status, 407, "no login");
      assert.equal((await viaProxy(rp, "http://localhost:1/a", auth("foldrun", "y".repeat(20)))).status, 407, "another lease's login");
      const origin = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: rp, path: "/v1/healthz", headers: { "proxy-authorization": auth("foldrun", token) } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(origin, 400, "an origin-form path never reaches the proxy's own routes");
      const tunnel = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: rp, method: "CONNECT", path: "localhost:9", headers: { "proxy-authorization": auth("foldrun", "y".repeat(20)) } });
        req.on("connect", (res, c) => {
          c.destroy();
          resolve(res.statusCode ?? 0);
        });
        req.on("response", (res) => resolve(res.statusCode ?? 0));
        req.on("error", reject);
        req.end();
      });
      assert.equal(tunnel, 407, "a tunnel with another login");
    } finally {
      relay.close();
      await lease.release();
    }
  });
});

test("a refused WebSocket counts as forward() counts an answer: the status line by its code, the body as it came", async () => {
  const s = await tlsSite();
  process.env.FOLDRUN_NETWORK_ENFORCE = "1";
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x11", grant: bound(), step: 0, meter: meterId() } as never))!;
      const token = tokenOf(lease.proxy!);
      const ws = await intercepted(port, `localhost:${s.port}`, auth("foldrun", token), lease.ca!);
      const key = crypto.randomBytes(16).toString("base64");
      const got = await exchange(ws, `GET /deny HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      assert.match(got.toString(), /^HTTP\/1\.1 401 /);
      await lease.release();
      const r = (await lease.traffic!())!;
      assert.equal(r.rxBytes, headBytes("HTTP/1.1 401 Unauthorized", ["content-length", "7", "x", "y"]) + 7, "the site's own phrase does not change the count");
    });
  } finally {
    delete process.env.FOLDRUN_NETWORK_ENFORCE;
    s.close();
  }
});

test("a receipt read before the release changes nothing: a response still streaming is counted whole", async () => {
  process.env.FOLDRUN_TRAFFIC_RELEASE_MS = "100";
  const slow = http.createServer((_req, res) => {
    res.writeHead(200, { "content-length": "50000" });
    let n = 0;
    const iv = setInterval(() => {
      res.write(Buffer.alloc(5_000));
      if (++n === 10) {
        clearInterval(iv);
        res.end();
      }
    }, 50);
  });
  await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
  const sp = (slow.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-x12", grant: open(), step: 0, meter: meterId() } as never))!;
      const done = viaProxy(port, `http://localhost:${sp}/slow`, auth("foldrun", tokenOf(lease.proxy!)));
      await new Promise((r) => setTimeout(r, 120));
      await lease.traffic!(); // a progress read, mid-stream
      assert.equal((await done).body.length, 50_000);
      await lease.release();
      const r = (await lease.traffic!())!;
      assert.ok(r.rxBytes >= 50_000, `received ${r.rxBytes}: the read before the release did not close the meter`);
    });
  } finally {
    delete process.env.FOLDRUN_TRAFFIC_RELEASE_MS;
    slow.close();
  }
});
