// FOL-695: a run started with its own hosts (allowedHosts). The proxy holds
// every connection of its steps to them before anything else lets one out —
// a secret's hosts and an open network: included — and ends TLS for each,
// so the request goes upstream to the tunnel's host alone, whatever Host
// header the client wrote (a shared ingress routes by it).
//
//   node --test tests/egress-run-hosts.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import { egressHooks, interceptedTarget, TEST_BODY_MAX, leaseOpensAt, runHostsRefusal, startEgressProxy, stopEgressProxy } from "../src/egress-proxy.ts";
import { leafFor, leafCacheSize, LEAF_CACHE_MAX } from "../src/egress-ca.ts";
import { mediaUrlIn } from "../src/model-gateway.ts";
import { wantsFiltered } from "../src/run-k8s.ts";
import { holdsRunHosts } from "../src/browse-confine.ts";
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.env.FOLDRUN_SECRET_KEY ??= "egress-run-hosts-test-key";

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

/** One HTTP/1.1 request inside an intercepted tunnel; the raw reply. */
async function inside(socket: net.Socket, ca: string, servername: string, request: string): Promise<string> {
  const secure = tls.connect({ socket, servername, ca, rejectUnauthorized: true });
  await new Promise<void>((resolve, reject) => {
    secure.once("secureConnect", () => resolve());
    secure.once("error", reject);
  });
  const reply = await new Promise<string>((resolve) => {
    let out = "";
    secure.on("data", (d) => (out += d));
    secure.on("end", () => resolve(out));
    secure.write(request);
  });
  secure.destroy();
  return reply;
}

test("runHostsRefusal: none without a list; exact names, any port; [] refuses every host", () => {
  assert.equal(runHostsRefusal({ secrets: {} }, "anything.example"), null);
  const g: EgressGrant = { secrets: {}, runAllow: ["preview-42.example.com"] };
  assert.equal(runHostsRefusal(g, "preview-42.example.com"), null);
  assert.equal(runHostsRefusal(g, "PREVIEW-42.example.com:8443"), null);
  assert.match(runHostsRefusal(g, "preview-43.example.com") ?? "", /preview-43\.example\.com is not among the hosts this run was started with/);
  assert.notEqual(runHostsRefusal(g, "example.com"), null, "no parent domain");
  assert.notEqual(runHostsRefusal(g, "a.preview-42.example.com"), null, "no subdomain");
  assert.notEqual(runHostsRefusal({ secrets: {}, runAllow: [] }, "preview-42.example.com"), null);
});

test("a held run: a host off its list is refused even with a secret granted there and network: open", async () => {
  await withProxy(async (port) => {
    const grant: EgressGrant = {
      secrets: { KEY: { value: "v", hosts: ["127.0.0.1"] } },
      network: { level: "open", hosts: [] },
      runAllow: ["localhost"],
    };
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-held-1", grant }))!;
    const r = await connect(port, "127.0.0.1:443", tokenOf(lease.proxy!));
    assert.equal(r.status, 403);
    assert.match(r.body, /127\.0\.0\.1 is not among the hosts this run was started with/);
    const log = (await lease.drainLog()).map((l) => (typeof l === "string" ? l : l.text));
    assert.ok(log.some((l) => /not among the hosts this run was started with/.test(l)), log.join("\n"));
    await lease.release();

    const none = (await egressHooks.lease({ tenant: "acme", runId: "run-held-2", grant: { secrets: {}, network: { level: "open", hosts: [] }, runAllow: [] } }))!;
    const n = await connect(port, "localhost:443", tokenOf(none.proxy!));
    assert.equal(n.status, 403, "[] reaches no host");
    await none.release();
  });
});

test("a held run's listed host is intercepted: upstream gets the tunnel's host, never the Host header the client wrote", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const own = leafFor("localhost");
  const upstream = (await import("node:https")).createServer({ cert: own.cert, key: own.key }, (req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      // No secret at all: today such a host is an unread tunnel. Held, it is not.
      const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-held-3", grant }))!;
      assert.match(lease.ca ?? "", /BEGIN CERTIFICATE/);
      const tunnel = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      assert.equal(tunnel.status, 200);
      // A client naming the sibling in TLS fails at once: the proxy's leaf is
      // signed for the tunnel's host only. Named in the Host header instead:
      const reply = await inside(tunnel.socket, lease.ca!, "localhost", "GET /x HTTP/1.1\r\nHost: sibling-preview.example.com\r\nConnection: close\r\n\r\n");
      assert.match(reply, /^HTTP\/1\.1 200/);
      assert.equal(seen[0]?.host, `localhost:${upPort}`, "the sibling's name never reaches the ingress");
      await lease.release();
    });
  } finally {
    upstream.close();
  }
});

test("a held run reaches the model supply's host for the model call alone", async () => {
  const own = leafFor("localhost");
  const upstream = (await import("node:https")).createServer({ cert: own.cert, key: own.key }, (_req, res) => res.writeHead(200).end("ok"));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      const grant: EgressGrant = {
        secrets: { MODEL: { value: "", hosts: ["localhost"], supply: { provider: "anthropic" } } },
        network: { level: "none", hosts: [] },
        runAllow: [],
      };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-held-4", grant }))!;
      const tunnel = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      assert.equal(tunnel.status, 200, "the tunnel opens: the model call may follow");
      const reply = await inside(tunnel.socket, lease.ca!, "localhost", "GET /anything HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      assert.match(reply, /^HTTP\/1\.1 403/, "a request that is not the model call is refused");
      assert.match(reply, /not among the hosts this run was started with/);
      await lease.release();
    });
  } finally {
    upstream.close();
  }
});

test("plain http:// from a held run is held to the list too", async () => {
  await withProxy(async (port) => {
    const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-held-5", grant }))!;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "http://127.0.0.1:9/", headers: { "proxy-authorization": basic(tokenOf(lease.proxy!)) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
    await lease.release();
  });
});

test("a held run's model call may not hand the provider a URL to fetch", () => {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o));
  assert.equal(mediaUrlIn(b({ messages: [{ role: "user", content: "hi" }] })), false);
  assert.equal(mediaUrlIn(b({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", data: "x" } }] }] })), false);
  assert.equal(mediaUrlIn(b({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://evil.example/a.png" } }] }] })), true);
  assert.equal(mediaUrlIn(b({ messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "document", source: { type: "url", url: "https://x" } }] }] }] })), true);
  assert.equal(mediaUrlIn(b({ messages: [{ content: [{ type: "image_url", image_url: { url: "https://x/a.png" } }] }] })), true);
  assert.equal(mediaUrlIn(b({ messages: [{ content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] }] })), false);
  assert.equal(mediaUrlIn(b({ input: [{ content: [{ type: "input_image", image_url: "https://x" }] }] })), true);
  assert.equal(mediaUrlIn(b({ input: [{ content: [{ type: "input_file", file_url: "https://x" }] }] })), true);
  // An image inside a document's own content, and inside a Responses tool result's output (Codex r2).
  assert.equal(mediaUrlIn(b({ messages: [{ role: "user", content: [{ type: "document", source: { type: "content", content: [{ type: "image", source: { type: "url", url: "https://x/a.png" } }] } }] }] })), true);
  assert.equal(mediaUrlIn(b({ input: [{ type: "function_call_output", call_id: "c1", output: [{ type: "input_image", image_url: "https://x/a.png" }] }] })), true);
  assert.equal(mediaUrlIn(b({ input: [{ type: "function_call_output", call_id: "c1", output: "plain text" }] })), false);
  assert.equal(mediaUrlIn(b({ input: [{ type: "function_call", name: "f", arguments: JSON.stringify({ image_url: "https://x" }) }] })), false, "a call's arguments are not media");
  // A tool's schema naming a file_url property is not media (Codex r1).
  assert.equal(mediaUrlIn(b({ tools: [{ name: "upload", input_schema: { type: "object", properties: { file_url: { type: "string" }, image_url: { type: "string" } } } }], messages: [{ role: "user", content: "hi" }] })), false);
  assert.equal(mediaUrlIn(b({ messages: [{ role: "assistant", content: [{ type: "tool_use", name: "upload", input: { file_url: "https://x", source: { type: "url" } } }] }] })), false, "a tool call's input is not media");
});

test("a held run's pod is walled at every level; only a walled, DNS-walled install holds one", () => {
  assert.equal(wantsFiltered({ level: "open", enforced: false }), false);
  assert.equal(wantsFiltered({ level: "open", enforced: true, held: true }), true);
  assert.equal(wantsFiltered({ level: "open", enforced: false, held: true }), true);
  const saved = { iso: process.env.FOLDRUN_RUN_ISOLATION, url: process.env.FOLDRUN_EGRESS_URL, dns: process.env.FOLDRUN_RUN_DNS_WALL, fwd: process.env.FOLDRUN_EGRESS_FORWARD };
  try {
    process.env.FOLDRUN_RUN_ISOLATION = "k8s";
    process.env.FOLDRUN_EGRESS_URL = "http://egress:8090";
    delete process.env.FOLDRUN_EGRESS_FORWARD;
    process.env.FOLDRUN_RUN_DNS_WALL = "1";
    assert.equal(holdsRunHosts("k8s"), true);
    assert.equal(holdsRunHosts("container"), false);
    delete process.env.FOLDRUN_RUN_DNS_WALL;
    assert.equal(holdsRunHosts("k8s"), false, "no DNS wall: a lookup is a way out");
    process.env.FOLDRUN_RUN_DNS_WALL = "1";
    process.env.FOLDRUN_EGRESS_FORWARD = "0";
    assert.equal(holdsRunHosts("k8s"), false, "no forward door");
  } finally {
    for (const [k, v] of [["FOLDRUN_RUN_ISOLATION", saved.iso], ["FOLDRUN_EGRESS_URL", saved.url], ["FOLDRUN_RUN_DNS_WALL", saved.dns], ["FOLDRUN_EGRESS_FORWARD", saved.fwd]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("inside a tunnel a request names a path on that host only (Codex r1)", () => {
  const t = { host: "preview-42.example.com", port: 443 };
  assert.equal(interceptedTarget(t, "/x?y=1"), "https://preview-42.example.com/x?y=1");
  assert.equal(interceptedTarget(t, undefined), "https://preview-42.example.com/");
  for (const bad of ["@evil.example/x", "http://evil.example/x", "https://evil.example/", "//evil.example/x", "/\\evil.example", "*"]) {
    assert.equal(interceptedTarget(t, bad), null, bad);
  }
  assert.equal(interceptedTarget({ host: "a.example.com", port: 8443 }, "/x"), "https://a.example.com:8443/x");
});

test("a held run is the intersection: the step's own network: refuses too, even where the install only reports (Codex r1)", async () => {
  await withProxy(async (port) => {
    delete process.env.FOLDRUN_NETWORK_ENFORCE;
    const grant: EgressGrant = { secrets: {}, network: { level: "none", hosts: [] }, runAllow: ["localhost"] };
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-held-6", grant }))!;
    assert.equal(lease.enforce, false, "the install only reports");
    const r = await connect(port, "localhost:443", tokenOf(lease.proxy!));
    assert.equal(r.status, 403, "named by the run, refused by network: none");
    await lease.release();
  });
});

test("a held lease opens every door with its list; without one, none — and an older proxy's rule opens nothing for it (Codex r2)", () => {
  const held = { grant: { secrets: {}, purpose: "run-hosts" as const, runAllow: ["a.example.com"] } };
  for (const door of ["forward", "e", "search", "browse"] as const) assert.equal(leaseOpensAt(held, door), true, door);
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "run-hosts" as const } }, "forward"), false, "the purpose without its list");
  // What a proxy from before FOL-695 did with a purpose it did not know.
  const older = (g: { purpose?: string }) => g.purpose === undefined || g.purpose === "browse-job";
  assert.equal(older(held.grant), false);
});

test("a held run's model call on its own key hands the provider no URL either (Codex r3)", async () => {
  const seen: string[] = [];
  const own = leafFor("localhost");
  const upstream = (await import("node:https")).createServer({ cert: own.cert, key: own.key }, (req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => { seen.push(b); res.writeHead(200).end("ok"); });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      const grant: EgressGrant = { secrets: { FOLDRUN_MODEL_KEY: { value: "sk-own-123", hosts: ["localhost"] } }, network: { level: "open", hosts: [] }, runAllow: ["localhost"] };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-held-7", grant }))!;
      const send = async (body: string) => {
        const t = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
        return inside(t.socket, lease.ca!, "localhost", `POST /v1/messages HTTP/1.1\r\nHost: localhost\r\nx-api-key: \${FOLDRUN_MODEL_KEY}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      };
      const byUrl = await send(JSON.stringify({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://evil.example/a.png" } }] }] }));
      assert.match(byUrl, /^HTTP\/1\.1 403/);
      assert.equal(seen.length, 0, "nothing reached the provider");
      const inline = await send(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));
      assert.match(inline, /^HTTP\/1\.1 200/);
      assert.equal(seen.length, 1);
      await lease.release();
    });
  } finally {
    upstream.close();
  }
});

// A test run's tunnel (Codex, 3 Dec 2026): piped unread, a write inside it
// reached the site with no test rule seen. It is read now, like a bound site.
test("a test lease's tunnel is read: a POST inside is refused before the site hears it, a GET passes", async () => {
  const seen: { method?: string; url?: string }[] = [];
  const own = leafFor("localhost");
  const upstream = (await import("node:https")).createServer({ cert: own.cert, key: own.key }, (req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      // No secret, open network: before, an unread tunnel.
      const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] } };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-test-tunnel", grant, test: true }))!;
      const post = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      assert.equal(post.status, 200);
      const refused = await inside(post.socket, lease.ca!, "localhost", "POST /send HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{\"to\":\"a@b\"}\n");
      assert.match(refused, /^HTTP\/1\.1 403/);
      assert.equal(seen.length, 0, "the site never heard the write");
      const get = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      const read = await inside(get.socket, lease.ca!, "localhost", "GET /page HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
      assert.match(read, /^HTTP\/1\.1 200/);
      assert.deepEqual(seen, [{ method: "GET", url: "/page" }]);
      await lease.release();
    });
  } finally {
    upstream.close();
  }
});

test("a live lease's tunnel to an unbound host stays unread", async () => {
  // Not the leaf the proxy would sign for "localhost": an intercepted tunnel
  // would show that one instead (Codex).
  const own = leafFor("upstream-only.test");
  const upstream = (await import("node:https")).createServer({ cert: own.cert, key: own.key }, (_req, res) => res.writeHead(200).end("ok"));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-live-tunnel", grant: { secrets: {}, network: { level: "open", hosts: [] } } }))!;
      const t = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      assert.equal(t.status, 200);
      // The site's own certificate comes through, not the proxy's leaf.
      const secure = tls.connect({ socket: t.socket, servername: "localhost", rejectUnauthorized: false });
      await new Promise<void>((r, j) => { secure.once("secureConnect", () => r()); secure.once("error", j); });
      assert.equal(secure.getPeerCertificate().fingerprint256, new crypto.X509Certificate(own.cert).fingerprint256);
      secure.destroy();
      await lease.release();
    });
  } finally {
    upstream.close();
  }
});

test("a test tunnel's write past the body limit is refused unread, never buffered whole", async () => {
  const seen: string[] = [];
  const own = leafFor("localhost");
  const upstream = (await import("node:https")).createServer({ cert: own.cert, key: own.key }, (req, res) => {
    seen.push(req.method ?? "");
    res.writeHead(200).end("ok");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as net.AddressInfo).port;
  try {
    await withProxy(async (port) => {
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-test-big", grant: { secrets: {}, network: { level: "open", hosts: [] } }, test: true }))!;
      const t = await connect(port, `localhost:${upPort}`, tokenOf(lease.proxy!));
      const size = TEST_BODY_MAX + 1;
      const reply = await inside(t.socket, lease.ca!, "localhost", `POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${size}\r\nConnection: keep-alive\r\n\r\n${"x".repeat(size)}`);
      assert.match(reply, /^HTTP\/1\.1 413/);
      assert.match(reply, /\r\nconnection: close\r\n/i, "the connection is not kept alive with a body left unread");
      assert.equal(seen.length, 0);
      await lease.release();
    });
  } finally {
    upstream.close();
  }
});

test("the leaf cache is bounded, least recently used out; an IPv6 literal gets an IP SAN and a bracketed target", () => {
  const keep = leafFor("kept.example");
  for (let i = 0; i < LEAF_CACHE_MAX + 10; i++) {
    leafFor(`h${i}.example`);
    if (i % 500 === 0) leafFor("kept.example");
  }
  assert.ok(leafCacheSize() <= LEAF_CACHE_MAX);
  assert.equal(leafFor("kept.example").cert, keep.cert, "a host in use stays");
  const v6 = new crypto.X509Certificate(leafFor("2001:db8::1").cert);
  assert.match(v6.subjectAltName ?? "", /IP Address:2001:DB8:0:0:0:0:0:1/i);
  assert.equal(interceptedTarget({ host: "2001:db8::1", port: 443 }, "/x"), "https://[2001:db8::1]/x");
  assert.equal(interceptedTarget({ host: "2001:db8::1", port: 8443 }, "/x"), "https://[2001:db8::1]:8443/x");
  assert.ok(interceptedTarget({ host: "2001:0db8:0:0:0:0:0:1", port: 443 }, "/x"), "a longer spelling of the same address");
  assert.ok(interceptedTarget({ host: "::ffff:192.0.2.1", port: 443 }, "/x"), "an IPv4-mapped address");
});
