// gRPC through the egress proxy's forward door (FOL-680, step 0).
//
// A host a secret is granted to is intercepted (TLS ends at the proxy) so
// `${NAME}` can be filled. gRPC is HTTP/2, so the door now lets a client that
// offers h2 and not http/1.1 speak it; a client offering http/1.1 still gets
// http/1.1. Here a real HTTP/2 gRPC server stands upstream, and core's own
// gRPC tool (grpc-wire.ts through api-tools.ts) is the sandbox: the secret
// is filled on the way out and never in the pod, a server stream and its
// trailers come back, a failure's status comes back, a test run's call is
// refused in gRPC's words, a held run reaches only its hosts, and anything
// over HTTP/2 that is not gRPC is answered 501.
//
//   node --test tests/egress-grpc.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import { egressHooks, startEgressProxy, stopEgressProxy } from "../src/egress-proxy.ts";
import { offeredAlpn, peekClientHello } from "../src/egress-h2.ts";
import { leafFor } from "../src/egress-ca.ts";
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";
import { grpcCall, frame } from "../../foldrun-core/src/grpc-wire.ts";
import { buildApiTools, typedToolName } from "../../foldrun-core/src/api-tools.ts";
import { attachGrpc } from "../../foldrun-core/src/grpc-tools.ts";
import { parseToolDef, type ApiSpec } from "../../foldrun-core/src/store.ts";
import { Client } from "../../foldrun-core/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { InMemoryTransport } from "../../foldrun-core/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js";

// Upstream listens on loopback, which the proxy refuses by default (ssrf.ts
// covers that); its certificate is one the egress CA made for the test.
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.env.FOLDRUN_SECRET_KEY ??= "egress-grpc-test-key";

const tokenOf = (proxyUrl: string) => decodeURIComponent(new URL(proxyUrl).password);

const PROTO = `syntax = "proto3";
package demo.v1;
service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply);
  rpc Count (CountRequest) returns (stream HelloReply);
}
message HelloRequest { string name = 1; }
message CountRequest { int32 n = 1; }
message HelloReply { string message = 1; string auth = 2; }
`;

/** Protobuf by hand for the server side: field 1 and 2 as strings, or an int. */
const str = (field: number, s: string) => {
  const b = Buffer.from(s);
  return Buffer.concat([Buffer.from([(field << 3) | 2, b.length]), b]);
};
function readFields(buf: Buffer): Record<number, string | number> {
  const out: Record<number, string | number> = {};
  let i = 0;
  while (i < buf.length) {
    const tag = buf[i++]!;
    const field = tag >> 3;
    if ((tag & 7) === 2) {
      const len = buf[i++]!;
      out[field] = buf.subarray(i, i + len).toString();
      i += len;
    } else {
      out[field] = buf[i++]!;
    }
  }
  return out;
}

interface Upstream {
  port: number;
  seen: { path: string; auth?: string; te?: string; alpn?: string }[];
  close: () => Promise<void>;
}

/** A gRPC server over HTTP/2 + TLS on localhost, with the egress CA's leaf. */
async function startUpstream(): Promise<Upstream> {
  const own = leafFor("localhost");
  const seen: Upstream["seen"] = [];
  const server = http2.createSecureServer({ cert: own.cert, key: own.key });
  server.on("stream", (stream, headers) => {
    const path = String(headers[":path"]);
    const auth = headers.authorization as string | undefined;
    seen.push({ path, auth, te: headers.te as string | undefined, alpn: (stream.session?.socket as tls.TLSSocket | undefined)?.alpnProtocol || undefined });
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => {
      const body = Buffer.concat(chunks);
      const req = body.length >= 5 ? readFields(body.subarray(5)) : {};
      if (path === "/demo.v1.Greeter/SayHello") {
        if (req[1] === "missing") {
          stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "5", "grpc-message": "no%20such%20person" }, { endStream: true });
          return;
        }
        stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
        stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
        stream.end(frame(Buffer.concat([str(1, `hello ${req[1] ?? ""}`), str(2, auth ?? "")])));
        return;
      }
      if (path === "/demo.v1.Greeter/Count") {
        stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
        stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
        const n = Number(req[1] ?? 0);
        for (let k = 1; k <= n; k++) stream.write(frame(str(1, `#${k}`)));
        stream.end();
        return;
      }
      stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "12" }, { endStream: true });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function withProxy(body: () => Promise<void>) {
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  try {
    await body();
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
    delete process.env.FOLDRUN_NETWORK_ENFORCE;
  }
}

async function connectMcp(instance: { connect: (t: unknown) => Promise<void> }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await instance.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}
const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

/** The gRPC tool as a run container rebuilds it: the spec crossed as JSON,
 *  the env the sandbox has (HTTPS_PROXY, the placeholder). */
function grpcTool(port: number): ApiSpec[] {
  const def = parseToolDef(
    { transport: "grpc", name: "greet", description: "Greetings.", target: `localhost:${port}`, proto: "greeter.proto", headers: { authorization: "Bearer ${GREET_TOKEN}" } },
    "greet",
    "",
    (rel) => (rel === "greeter.proto" ? { text: PROTO } : { error: `${rel}: no such file beside the tool` }),
  );
  const [spec] = attachGrpc([(def as { spec: ApiSpec }).spec], typedToolName).specs;
  return JSON.parse(JSON.stringify([spec]));
}

/** A real ClientHello, as Node's TLS client writes it, offering `alpn`. */
async function clientHello(alpn: string[] | undefined): Promise<Buffer> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const got = new Promise<Buffer>((resolve) => srv.once("connection", (s) => s.once("data", (d: Buffer) => { resolve(d); s.destroy(); })));
  const c = tls.connect({ port: (srv.address() as net.AddressInfo).port, host: "127.0.0.1", servername: "localhost", ...(alpn ? { ALPNProtocols: alpn } : {}) });
  c.on("error", () => undefined);
  const hello = await got;
  c.destroy();
  srv.close();
  return hello;
}

test("the ClientHello's ALPN offer is read: h2 alone goes to HTTP/2, anything offering http/1.1 stays HTTP/1.1", async () => {
  assert.deepEqual(offeredAlpn(await clientHello(["h2"])), ["h2"]);
  assert.deepEqual(offeredAlpn(await clientHello(["h2", "http/1.1"])), ["h2", "http/1.1"]);
  assert.deepEqual(offeredAlpn(await clientHello(undefined)), []);
  assert.equal(offeredAlpn(Buffer.from("GET / HTTP/1.1\r\n")), null, "not TLS");
  const whole = await clientHello(["h2"]);
  assert.equal(offeredAlpn(whole.subarray(0, 40)), null, "cut short");
});

test("a gRPC tool in the sandbox: its secret filled at the proxy over HTTP/2, a stream and its trailers back, a status back", async (t) => {
  const up = await startUpstream();
  try {
    await withProxy(async () => {
      process.env.FOLDRUN_NETWORK_ENFORCE = "1";
      const grant: EgressGrant = {
        secrets: { GREET_TOKEN: { value: "live-grpc-value-123", hosts: ["localhost"] } },
        network: { level: "none", hosts: [] },
      };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-grpc", grant }))!;
      // What the run container's tools are built with: the forward door and
      // the placeholder, never the value.
      // The route is the process's own (a declared secret may be named
      // HTTPS_PROXY): set as the run container's environment has it.
      const env = { HTTPS_PROXY: "http://declared.invalid:1", GREET_TOKEN: "${GREET_TOKEN}" };
      const saved = { HTTPS_PROXY: process.env.HTTPS_PROXY, NO_PROXY: process.env.NO_PROXY, FOLDRUN_EGRESS: process.env.FOLDRUN_EGRESS };
      Object.assign(process.env, { HTTPS_PROXY: lease.proxy!, NO_PROXY: "localhost.invalid", FOLDRUN_EGRESS: lease.url ?? "http://egress.invalid" });
      t.after(() => {
        for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
      });
      const built = buildApiTools("", grpcTool(up.port), undefined, { env, missing: [] });
      assert.deepEqual(built.toolNames, ["mcp__foldrun_apis__greet_SayHello", "mcp__foldrun_apis__greet_Count"]);
      const client = await connectMcp(built.server!.instance as never);

      const r = await client.callTool({ name: "greet_SayHello", arguments: { name: "ana" } });
      assert.equal(r.isError, false, text(r));
      assert.match(text(r), /"message": "hello ana"/);
      assert.equal(up.seen[0]!.auth, "Bearer live-grpc-value-123", "filled at the proxy");
      assert.equal(up.seen[0]!.te, "trailers", "gRPC's te: trailers reaches upstream");
      assert.equal(up.seen[0]!.alpn, "h2", "HTTP/2 end to end");

      const s = await client.callTool({ name: "greet_Count", arguments: { n: 3 } });
      assert.equal(s.isError, false, text(s));
      assert.match(text(s), /3 messages\n/);
      assert.match(text(s), /"#3"/);

      const nf = await client.callTool({ name: "greet_SayHello", arguments: { name: "missing" } });
      assert.equal(nf.isError, true);
      assert.match(text(nf), /gRPC NOT_FOUND \(5\) — \/demo\.v1\.Greeter\/SayHello: no such person/);

      const log = (await lease.drainLog()).map((l) => (typeof l === "string" ? l : l.text));
      assert.ok(log.some((l) => /gRPC localhost\/demo\.v1\.Greeter\/SayHello → grpc 0 .*\[GREET_TOKEN\]/.test(l)), log.join("\n"));
      assert.ok(log.some((l) => /gRPC localhost\/demo\.v1\.Greeter\/SayHello → grpc 5/.test(l)), log.join("\n"));
      await client.close();
      await lease.release();
    });
  } finally {
    await up.close();
  }
});

/** A CONNECT through the door, then TLS with the given ALPN offer. */
async function intercepted(proxyUrl: string, target: string, alpn: string[]): Promise<tls.TLSSocket> {
  const p = new URL(proxyUrl);
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const req = http.request({ host: p.hostname, port: Number(p.port), method: "CONNECT", path: target, headers: { "proxy-authorization": `Basic ${Buffer.from(`foldrun:${tokenOf(proxyUrl)}`).toString("base64")}` } });
    req.on("connect", (res, s) => (res.statusCode === 200 ? resolve(s) : reject(new Error(`CONNECT ${res.statusCode}`))));
    req.on("error", reject);
    req.end();
  });
  const secure = tls.connect({ socket, servername: "localhost", ALPNProtocols: alpn });
  await new Promise<void>((resolve, reject) => {
    secure.once("secureConnect", () => resolve());
    secure.once("error", reject);
  });
  return secure;
}

test("over HTTP/2 only gRPC is relayed; a client offering http/1.1 still speaks it", async () => {
  const up = await startUpstream();
  try {
    await withProxy(async () => {
      const grant: EgressGrant = { secrets: { GREET_TOKEN: { value: "v", hosts: ["localhost"] } } };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-grpc-501", grant }))!;
      const both = await intercepted(lease.proxy!, `localhost:${up.port}`, ["h2", "http/1.1"]);
      assert.equal(both.alpnProtocol, "http/1.1");
      both.destroy();
      const h2only = await intercepted(lease.proxy!, `localhost:${up.port}`, ["h2"]);
      assert.equal(h2only.alpnProtocol, "h2");
      const session = http2.connect(`https://localhost:${up.port}`, { createConnection: () => h2only });
      const got = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = session.request({ ":method": "GET", ":path": "/" });
        let body = "";
        let status = 0;
        req.on("response", (h) => (status = Number(h[":status"])));
        req.on("data", (d) => (body += d));
        req.on("end", () => resolve({ status, body }));
        req.on("error", reject);
        req.end();
      });
      assert.equal(got.status, 501);
      assert.match(got.body, /only gRPC is relayed/);
      session.destroy();
      assert.equal(up.seen.length, 0, "nothing went upstream");
      await lease.release();
    });
  } finally {
    await up.close();
  }
});

test("a test run's gRPC call is refused in gRPC's words; a held run reaches only its hosts; a released lease is over", async () => {
  const up = await startUpstream();
  try {
    await withProxy(async () => {
      // A fresh grant per lease: the memory store shares a grant by reference.
      const fresh = (): EgressGrant => ({ secrets: { GREET_TOKEN: { value: "v", hosts: ["localhost"] } } });
      const testLease = (await egressHooks.lease({ tenant: "acme", runId: "run-grpc-test", grant: fresh(), test: true }))!;
      const req = Buffer.concat([Buffer.from([10, 1]), Buffer.from("x")]);
      const opts = { path: "/demo.v1.Greeter/SayHello", requests: [req], metadata: { authorization: "Bearer ${GREET_TOKEN}" }, timeoutMs: 10_000, maxMessages: 1 };
      const target = { host: "localhost", port: up.port, plaintext: false };
      const refused = await grpcCall(target, { proxy: testLease.proxy! }, opts);
      assert.equal(refused.code, 7, refused.message);
      assert.match(refused.message, /^egress: test: POST localhost\/demo\.v1\.Greeter\/SayHello refused/);
      assert.equal(up.seen.length, 0, "a test run sent nothing");
      await testLease.release();

      // runAllow names another host: TLS is ended for every host of a held
      // run, and this one is not on its list.
      const held = (await egressHooks.lease({ tenant: "acme", runId: "run-grpc-held", grant: { ...fresh(), runAllow: ["api.example.com"] } }))!;
      const off = await grpcCall(target, { proxy: held.proxy! }, opts);
      assert.notEqual(off.code, 0);
      assert.match(off.message, /not among the hosts this run was started with|refused/);
      assert.equal(up.seen.length, 0);
      await held.release();

      const live = (await egressHooks.lease({ tenant: "acme", runId: "run-grpc-ok", grant: fresh() }))!;
      const ok = await grpcCall(target, { proxy: live.proxy! }, opts);
      assert.equal(ok.code, 0, ok.message);
      assert.equal(up.seen.at(-1)!.auth, "Bearer v", JSON.stringify({ seen: up.seen, log: await live.drainLog() }));
      await live.release();
      const after = await grpcCall(target, { proxy: live.proxy! }, opts);
      assert.notEqual(after.code, 0, "a released lease opens nothing");
    });
  } finally {
    await up.close();
  }
});

test("a ClientHello whose record header arrives split is still read (Codex r2)", async () => {
  const hello = await clientHello(["h2"]);
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const peeked = new Promise<string[] | null>((resolve) => srv.once("connection", (s) => void peekClientHello(s, 2000).then((v) => { resolve(v); s.destroy(); })));
  const c = net.connect((srv.address() as net.AddressInfo).port, "127.0.0.1");
  c.on("error", () => undefined);
  await new Promise<void>((r) => c.once("connect", () => r()));
  c.write(hello.subarray(0, 3));
  await new Promise((r) => setTimeout(r, 50));
  c.write(hello.subarray(3));
  assert.deepEqual(await peeked, ["h2"]);
  c.destroy();
  srv.close();
});

test("a ClientHello spread over two TLS records is read whole (Codex r3)", async () => {
  const hello = await clientHello(["h2"]);
  const body = hello.subarray(5, 5 + hello.readUInt16BE(3));
  const rec = (b: Buffer) => Buffer.concat([Buffer.from([0x16, hello[1]!, hello[2]!, b.length >> 8, b.length & 0xff]), b]);
  const two = Buffer.concat([rec(body.subarray(0, 20)), rec(body.subarray(20))]);
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const peeked = new Promise<string[] | null>((resolve) => srv.once("connection", (s) => void peekClientHello(s, 2000).then((v) => { resolve(v); s.destroy(); })));
  const c = net.connect((srv.address() as net.AddressInfo).port, "127.0.0.1");
  c.on("error", () => undefined);
  await new Promise<void>((r) => c.once("connect", () => r()));
  c.write(two);
  assert.deepEqual(await peeked, ["h2"]);
  c.destroy();
  srv.close();
});
