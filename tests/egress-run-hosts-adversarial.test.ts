// FOL-695, the proxy attacked: every spelling a client can give a host, on
// every door a held run has, against a list naming one host. Nothing but
// the listed host may be reached; a listed name that resolves inward is
// refused after DNS.
//
//   node --test tests/egress-run-hosts-adversarial.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import https from "node:https";
import { egressHooks, startEgressProxy, stopEgressProxy } from "../src/egress-proxy.ts";
import { leafFor } from "../src/egress-ca.ts";
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.env.FOLDRUN_SECRET_KEY ??= "egress-run-hosts-adv-test-key";

const basic = (token: string) => `Basic ${Buffer.from(`foldrun:${token}`).toString("base64")}`;
const tokenOf = (proxyUrl: string) => decodeURIComponent(new URL(proxyUrl).password);

function connect(port: number, target: string, token: string): Promise<{ status: number; socket: net.Socket; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: target, headers: { "proxy-authorization": basic(token) } });
    req.on("connect", (res, socket, head) => {
      if (res.statusCode === 200) return resolve({ status: 200, socket, body: "" });
      let body = head.toString();
      socket.on("data", (d) => (body += d));
      socket.on("end", () => resolve({ status: res.statusCode ?? 0, socket, body }));
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, socket: res.socket as net.Socket, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A raw request line to the proxy (absolute-form, /e/ door ...). */
function raw(port: number, request: string): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(request));
    let out = "";
    s.on("data", (d) => (out += d));
    s.on("end", () => resolve(out));
    s.on("error", () => resolve(out));
    setTimeout(() => { s.destroy(); resolve(out); }, 2000).unref();
  });
}

async function withProxy(body: (port: number) => Promise<void>) {
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  try {
    await body(proxy.port);
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
  }
}

async function upstreamFor(hit: string[]) {
  const own = leafFor("localhost");
  const up = https.createServer({ cert: own.cert, key: own.key }, (req, res) => {
    hit.push(`${req.headers.host} ${req.url}`);
    res.writeHead(200).end("ok");
  });
  await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
  return { up, port: (up.address() as net.AddressInfo).port };
}

const OFF_LIST = [
  "evil.example.com:443",
  "localhost.evil.example.com:443",
  "evil.example.com.localhost:443",
  "x.localhost:443",
  "localhost@evil.example.com:443",
  "localhost:80:443",
  "127.0.0.1:443",
  "[::1]:443",
  "::1:443",
  "0x7f000001:443",
  "2130706433:443",
  "localhost%2eevil.example.com:443",
  "localhost\0.evil.example.com:443",
  "localhost,evil.example.com:443",
  "evil.example.com#localhost:443",
];

test("a held run's CONNECT: no spelling of another host gets through, however it is written", async () => {
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  await withProxy(async (port) => {
    const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "adv-1", grant }))!;
    for (const t of OFF_LIST) {
      const r = await connect(port, t, tokenOf(lease.proxy!)).catch(() => ({ status: 0, body: "" }));
      assert.notEqual(r.status, 200, `${JSON.stringify(t)} was let through`);
    }
    await lease.release();
  });
});

test("a held run's listed host in other spellings is the same host: case, trailing dot, bracket-free", async () => {
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  const hit: string[] = [];
  const { up, port: upPort } = await upstreamFor(hit);
  try {
    await withProxy(async (port) => {
      const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "adv-2", grant }))!;
      for (const t of [`LOCALHOST:${upPort}`, `localhost.:${upPort}`]) {
        const r = await connect(port, t, tokenOf(lease.proxy!));
        assert.equal(r.status, 200, t);
        r.socket.destroy();
      }
      await lease.release();
    });
  } finally {
    up.close();
  }
});

test("a held run's plain-HTTP and /e/ doors: userinfo, lookalikes and other hosts are refused", async () => {
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  await withProxy(async (port) => {
    const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "adv-3", grant }))!;
    const token = tokenOf(lease.proxy!);
    const bad = [
      "http://evil.example.com/",
      "http://localhost@evil.example.com/",
      "http://localhost:80@evil.example.com/",
      "http://evil.example.com\\@localhost/",
      "http://localhost.evil.example.com/",
      "http://127.0.0.1/",
      "http://[::1]/",
      "http://2130706433/",
      "http://0x7f.1/",
    ];
    for (const u of bad) {
      const a = await raw(port, `GET ${u} HTTP/1.1\r\nHost: localhost\r\nProxy-Authorization: ${basic(token)}\r\nConnection: close\r\n\r\n`);
      assert.match(a, /^HTTP\/1\.1 (403|400)/, `forward door ${u}: ${a.slice(0, 80)}`);
      const e = u.replace(/^http:/, "https:");
      const b = await raw(port, `GET /e/${token}/${e} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.match(b, /^HTTP\/1\.1 (403|400)/, `/e/ door ${e}: ${b.slice(0, 80)}`);
    }
    await lease.release();
  });
});

test("a held run's tunnel: absolute-form, //host, backslash and a WebSocket to another host stay on the tunnel's host", async () => {
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  const hit: string[] = [];
  const { up, port: upPort } = await upstreamFor(hit);
  try {
    await withProxy(async (port) => {
      const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "adv-4", grant }))!;
      const lines = [
        "GET https://evil.example.com/x HTTP/1.1",
        "GET //evil.example.com/x HTTP/1.1",
        "GET /\\evil.example.com/x HTTP/1.1",
        "GET @evil.example.com/x HTTP/1.1",
        "GET http://evil.example.com/x HTTP/1.1",
      ];
      for (const line of lines) {
        const tunnel = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
        assert.equal(tunnel.status, 200);
        const secure = tls.connect({ socket: tunnel.socket, servername: "localhost", ca: lease.ca!, rejectUnauthorized: true });
        await new Promise<void>((res, rej) => { secure.once("secureConnect", () => res()); secure.once("error", rej); });
        const reply = await new Promise<string>((res) => {
          let out = "";
          secure.on("data", (d) => (out += d));
          secure.on("end", () => res(out));
          secure.on("error", () => res(out));
          secure.write(`${line}\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n`);
          setTimeout(() => res(out), 1500).unref();
        });
        assert.match(reply, /^HTTP\/1\.1 (400|403|404)/, `${line}: ${reply.slice(0, 80)}`);
        secure.destroy();
      }
      assert.deepEqual(hit.filter((h) => /evil/.test(h)), [], "the other host's name never reached the upstream");
      await lease.release();
    });
  } finally {
    up.close();
  }
});

test("a held run's listed host that resolves inward is refused after DNS (rebinding), CONNECT and plain HTTP", async () => {
  delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  const hit: string[] = [];
  const { up, port: upPort } = await upstreamFor(hit);
  try {
    await withProxy(async (port) => {
      // `localhost` stands for a listed name an attacker points at 127.0.0.1.
      const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "adv-5", grant }))!;
      const tunnel = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      if (tunnel.status === 200) {
        const secure = tls.connect({ socket: tunnel.socket, servername: "localhost", ca: lease.ca!, rejectUnauthorized: true });
        await new Promise<void>((res, rej) => { secure.once("secureConnect", () => res()); secure.once("error", rej); });
        const reply = await new Promise<string>((res) => {
          let out = "";
          secure.on("data", (d) => (out += d));
          secure.on("end", () => res(out));
          secure.on("error", () => res(out));
          secure.write("GET /x HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
          setTimeout(() => res(out), 2000).unref();
        });
        assert.doesNotMatch(reply, /^HTTP\/1\.1 200/, reply.slice(0, 120));
      } else assert.equal(tunnel.status, 403);
      const plain = await raw(port, `GET http://localhost:${upPort}/ HTTP/1.1\r\nHost: localhost\r\nProxy-Authorization: ${basic(tokenOf(lease.proxy!))}\r\nConnection: close\r\n\r\n`);
      assert.doesNotMatch(plain, /^HTTP\/1\.1 200/, plain.slice(0, 120));
      assert.deepEqual(hit, [], "nothing reached the private upstream");
      await lease.release();
    });
  } finally {
    up.close();
    process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  }
});
