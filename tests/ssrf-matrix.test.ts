// Outbound requests, case by case (C-3 audit, 9 Dec): every address a tenant
// could name — in any spelling — and every way a request ends up somewhere
// else (a redirect, a name that answers differently, a scheme that is not
// http) is refused before a byte is sent. Stubs and fake resolvers only: no
// test here probes a real internal address.
import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import {
  isPrivateAddress, isLoopbackAddress, refuseInternalUrl, fetchPublic, guardedLookup, connectGuard, connectPublic,
  upgradePublic, http2Public, PrivateAddressError, hop_,
} from "../src/ssrf.ts";
import { connectPublic as connectWs } from "../src/ws-connect.ts";
import { egressHooks, startEgressProxy, stopEgressProxy } from "../src/egress-proxy.ts";

delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
process.env.FOLDRUN_SECRET_KEY ??= "ssrf-matrix-test-key";

// ---- addresses --------------------------------------------------------------

test("range edges: the whole of each private block is refused, the next address out is not", () => {
  const edges: [string, string, string, string][] = [
    // [block, last-before, first-in, last-in] and the first after is derived below
    ["10/8", "9.255.255.255", "10.0.0.0", "10.255.255.255"],
    ["172.16/12", "172.15.255.255", "172.16.0.0", "172.31.255.255"],
    ["192.168/16", "192.167.255.255", "192.168.0.0", "192.168.255.255"],
    ["100.64/10 (CGNAT, pod networks)", "100.63.255.255", "100.64.0.0", "100.127.255.255"],
    ["169.254/16 (link-local)", "169.253.255.255", "169.254.0.0", "169.254.255.255"],
    ["127/8", "126.255.255.255", "127.0.0.0", "127.255.255.255"],
  ];
  for (const [block, before, first, last] of edges) {
    assert.equal(isPrivateAddress(before), false, `${block}: ${before} is outside`);
    assert.equal(isPrivateAddress(first), true, `${block}: ${first}`);
    assert.equal(isPrivateAddress(last), true, `${block}: ${last}`);
  }
  for (const after of ["11.0.0.0", "172.32.0.0", "192.169.0.0", "100.128.0.0", "169.255.0.0", "128.0.0.0"]) assert.equal(isPrivateAddress(after), false, after);
  for (const ip of ["169.254.169.254", "169.254.170.2", "10.40.0.1", "10.40.255.254", "198.18.0.1", "192.0.0.8"]) assert.equal(isPrivateAddress(ip), true, ip);
});

test("one IPv6 address, any spelling: expanded, zero-padded, upper-case, zoned, bracketed — all read as the same address", () => {
  const same: [string, string[]][] = [
    ["::1", ["0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001", "[::1]", "::1%lo0", "::0001"]],
    ["IPv4-mapped 127.0.0.1", ["::ffff:7f00:1", "::FFFF:7F00:1", "0:0:0:0:0:ffff:7f00:1", "0000:0000:0000:0000:0000:ffff:7f00:0001", "::ffff:127.0.0.1", "[::ffff:127.0.0.1]"]],
    ["NAT64 64:ff9b::/96 to 127.0.0.1 / 10.0.0.5", ["64:ff9b::7f00:1", "64:ff9b:0:0:0:0:7f00:1", "0064:ff9b::7f00:1", "64:FF9B::7F00:1", "64:ff9b::127.0.0.1", "64:ff9b::a00:5", "64:ff9b:0:0:0:0:a00:5"]],
    ["SIIT ::ffff:0:a.b.c.d", ["::ffff:0:7f00:1", "0:0:0:0:ffff:0:7f00:1", "::ffff:0:127.0.0.1"]],
    ["link-local fe80::/10", ["fe80::1", "FE80::1", "fe80:0:0:0:0:0:0:1", "fe80::1%eth0", "febf::1"]],
    ["unique local fc00::/7 (the EC2 IPv6 metadata endpoint is fd00:ec2::254)", ["fd00:ec2::254", "fd00:ec2:0:0:0:0:0:254", "fc00::1", "fdff::1"]],
    ["6to4 / Teredo with an IPv4 inside", ["2002:a9fe:a9fe::", "2002:A9FE:A9FE::1", "2001:0000:4136:e378:8000:63bf:3fff:fdd2"]],
    ["IPv4-compatible", ["::127.0.0.1", "::a9fe:a9fe", "0:0:0:0:0:0:a9fe:a9fe"]],
  ];
  for (const [what, spellings] of same) for (const ip of spellings) assert.equal(isPrivateAddress(ip), true, `${what}: ${ip}`);
  for (const ip of ["2606:4700:4700::1111", "2001:4860:4860:0:0:0:0:8888", "64:ff9b::808:808", "64:ff9b:0:0:0:0:808:808", "::ffff:8.8.8.8", "0:0:0:0:0:ffff:808:808", "fe00::1", "2003::1"]) {
    assert.equal(isPrivateAddress(ip), false, `public: ${ip}`);
  }
  // The loopback test the secret-bound paths use reads the same spellings.
  for (const ip of ["0:0:0:0:0:0:0:1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1", "[::1]", "::"]) assert.equal(isLoopbackAddress(ip), true, ip);
  assert.equal(isLoopbackAddress("2606:4700:4700::1111"), false);
});

// ---- URLs -------------------------------------------------------------------

test("a URL names an internal host however it is written: number forms, userinfo, case, root dot, cluster names, other schemes", () => {
  const refused = [
    // IPv4 as one number, hex, octal, short forms, full-width digits and dots (the URL parser reads them all as 127.0.0.1)
    "http://2130706433/", "http://0x7f000001/", "http://0177.0.0.1/", "http://127.1/", "http://0/", "http://0x7f.1/", "http://①②⑦.0.0.1/", "http://127。0。0。1/",
    "http://2852039166/", // 169.254.169.254
    "http://0251.0376.0251.0376/",
    // userinfo cannot move the host
    "http://example.com@127.0.0.1/", "http://user:pw@169.254.169.254:80/latest/", "http://a@localhost/",
    // IPv6
    "http://[::1]/", "http://[0:0:0:0:0:0:0:1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:169.254.169.254]/", "http://[64:ff9b::a9fe:a9fe]/", "http://[fd00:ec2::254]/", "http://[fe80::1]/",
    // names
    "http://LOCALHOST/", "http://localhost./", "http://app.localhost/", "http://metadata.google.internal./", "http://printer.local./",
    "http://foldrun-redis/", "http://foldrun-redis./", "http://kubernetes.default.svc/", "http://kubernetes.default.svc./",
    "http://api.foldrun.svc.cluster.local/", "http://api.foldrun.svc.cluster.local./", "http://x.cluster.local/svc", "http://x.cluster.local./",
    // a scheme that is not a request to a site
    "file:///etc/passwd",
    // a zone identifier is not a URL host
    "http://[fe80::1%25eth0]/",
  ];
  for (const url of refused) assert.ok(refuseInternalUrl(url), `refused: ${url}`);
  for (const url of ["https://example.com@api.github.com/", "https://api.github.com#@127.0.0.1/", "http://1.1.1.1/", "http://[2606:4700:4700::1111]/", "https://api.github.com./v3"]) {
    assert.equal(refuseInternalUrl(url), null, `allowed: ${url}`);
  }
});

// ---- the connect-time guard ---------------------------------------------------

async function withResolver<T>(answer: (host: string) => dns.LookupAddress[], run: () => Promise<T>, calls: string[] = []): Promise<T> {
  const real = dns.lookup;
  (dns as { lookup: unknown }).lookup = (host: string, _o: unknown, cb: (e: null, a: dns.LookupAddress[]) => void) => {
    calls.push(host);
    cb(null, answer(host));
  };
  try {
    return await run();
  } finally {
    (dns as { lookup: unknown }).lookup = real;
  }
}
const look = (name: string) => new Promise<{ err: Error | null; list?: dns.LookupAddress[] }>((resolve) => guardedLookup(name, { all: true }, ((err: Error | null, list: dns.LookupAddress[]) => resolve({ err, list })) as never));
const A = (address: string, family = 4): dns.LookupAddress => ({ address, family });

test("a name is refused when ANY of its answers is internal, in whatever form the resolver wrote it (a CNAME chain ends in the same list)", async () => {
  for (const bad of ["10.40.1.2", "169.254.169.254", "127.0.0.1", "100.64.3.3", "::1", "fe80::1", "::ffff:10.0.0.5", "64:ff9b::a00:5", "fd00:ec2::254"]) {
    for (const answers of [[A("93.184.216.34"), A(bad, bad.includes(":") ? 6 : 4)], [A(bad, bad.includes(":") ? 6 : 4), A("93.184.216.34")], [A(bad, bad.includes(":") ? 6 : 4)]]) {
      const r = await withResolver(() => answers, () => look("cname-to-internal.example.com"));
      assert.ok(r.err instanceof PrivateAddressError, `${bad} among ${answers.length}`);
    }
  }
  const ok = await withResolver(() => [A("93.184.216.34"), A("2606:4700:4700::1111", 6)], () => look("public.example.com"));
  assert.equal(ok.err, null);
  assert.equal(ok.list!.length, 2, "every public answer is handed to the socket");
});

test("a name is looked up once per connection and the socket uses the answers that were checked (no second lookup to rebind)", async () => {
  let n = 0;
  const calls: string[] = [];
  // First answer public, any later answer internal: a guard that checked one lookup and connected on another would pass.
  const r = await withResolver(() => (n++ === 0 ? [A("93.184.216.34")] : [A("127.0.0.1")]), async () => {
    const first = await look("flip.example.com");
    const second = await look("flip.example.com");
    return { first, second };
  }, calls);
  assert.equal(r.first.err, null);
  assert.deepEqual(r.first.list, [A("93.184.216.34")], "what was checked is what is returned");
  assert.ok(r.second.err instanceof PrivateAddressError, "and the next lookup is checked afresh");
  assert.deepEqual(calls, ["flip.example.com", "flip.example.com"], "one resolver call per lookup, none hidden");
});

test("a host written as a number or short form reaches the lookup as the address it means, and is refused there", async () => {
  // Real getaddrinfo: these need no network (the resolver reads the number).
  // How it reads 0177.0.0.1 is the platform's (octal on glibc, decimal on
  // macOS); the guard judges what it answered, so either way no internal
  // address comes back.
  for (const host of ["2130706433", "0x7f.0.0.1", "0177.0.0.1", "127.1", "0", "2852039166", "0251.0376.0251.0376"]) {
    const r = await look(host);
    if (r.err) assert.ok(r.err instanceof PrivateAddressError || (r.err as NodeJS.ErrnoException).code === "ENOTFOUND", `${host}: ${r.err.message}`);
    else assert.ok(r.list!.every((a) => !isPrivateAddress(a.address)), `${host} gave ${JSON.stringify(r.list)}`);
  }
  for (const host of ["2130706433", "0x7f.0.0.1", "127.1", "0", "2852039166"]) assert.ok((await look(host)).err instanceof PrivateAddressError, `${host} is an internal address in every reading`);
});

test("connectGuard refuses every spelling of an IP literal inward, public ones pass", () => {
  const g = connectGuard(false);
  for (const h of ["127.0.0.1", "169.254.169.254", "10.40.0.9", "100.64.1.1", "::1", "0:0:0:0:0:0:0:1", "::ffff:a9fe:a9fe", "64:ff9b:0:0:0:0:7f00:1", "0064:ff9b::a00:5", "fd00:ec2::254", "fe80::1"]) {
    assert.ok(g.refuses(h), h);
  }
  for (const h of ["8.8.8.8", "2606:4700:4700::1111", "example.com"]) assert.equal(g.refuses(h), null, h);
});

// ---- redirects ------------------------------------------------------------------

async function behind(handler: http.RequestListener) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as net.AddressInfo).port;
  const seen: string[] = [];
  const real = hop_.fetch;
  hop_.fetch = async (url, init) => {
    seen.push(url);
    const u = new URL(url);
    if (u.hostname !== "public.example" && u.hostname !== "second.example") return real(url, init);
    return fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, { ...init, redirect: "manual" });
  };
  return { seen, done: () => { hop_.fetch = real; server.close(); } };
}

test("a redirect is checked at every hop, whatever the Location is spelled as, and the internal address is never requested", async () => {
  const targets = [
    "http://169.254.169.254/latest/meta-data/", "http://2852039166/", "http://0251.0376.0251.0376/", "http://0xa9fea9fe/", "http://[::ffff:a9fe:a9fe]/",
    "http://[fd00:ec2::254]/", "http://100.64.0.1/", "http://localhost./", "http://kubernetes.default.svc./", "http://api.foldrun.svc.cluster.local/",
    "//127.0.0.1/", "http://user@127.0.0.1/", "http://10.40.0.1:6443/",
  ];
  for (const location of targets) {
    const s = await behind((_q, r) => { r.writeHead(302, { location }); r.end(); });
    try {
      await assert.rejects(fetchPublic("http://public.example/start"), (e: Error) => e instanceof PrivateAddressError && /^redirected to /.test(e.message), location);
      assert.equal(s.seen.length, 1, `only the first hop was requested: ${location}`);
    } finally {
      s.done();
    }
  }
});

test("a chain of public hops that ends inward is refused at the hop that turns, not before and not after", async () => {
  const s = await behind((q, r) => {
    if (q.url === "/1") { r.writeHead(301, { location: "http://second.example/2" }); return r.end(); }
    if (q.url === "/2") { r.writeHead(307, { location: "/3" }); return r.end(); }
    if (q.url === "/3") { r.writeHead(308, { location: "http://[::1]:6379/" }); return r.end(); }
    r.end("never");
  });
  try {
    await assert.rejects(fetchPublic("http://public.example/1"), (e: Error) => e instanceof PrivateAddressError && /redirected to \[::1\]/.test(e.message));
    assert.deepEqual(s.seen, ["http://public.example/1", "http://second.example/2", "http://second.example/3"]);
  } finally {
    s.done();
  }
});

test("a redirect to another scheme (file:, ftp:, data:, gopher:, javascript:) is not followed", async () => {
  for (const location of ["file:///etc/passwd", "ftp://example.com/x", "data:text/plain,hi", "gopher://example.com/", "javascript:alert(1)", "ws://example.com/"]) {
    const s = await behind((_q, r) => { r.writeHead(302, { location }); r.end(); });
    try {
      await assert.rejects(fetchPublic("http://public.example/start"), (e: Error) => !/^never/.test(e.message), location);
      assert.equal(s.seen.length <= 2, true, location);
      assert.ok(!s.seen.some((u) => u.startsWith("file:")), "no local file was read");
    } finally {
      s.done();
    }
  }
  // And a first URL that is not http(s) never connects either.
  for (const url of ["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/"]) await assert.rejects(fetchPublic(url), url);
});

test("redirect: manual hands the redirect to the caller untouched, and following none stays inside the first hop", async () => {
  const s = await behind((_q, r) => { r.writeHead(302, { location: "http://169.254.169.254/" }); r.end(); });
  try {
    const res = await fetchPublic("http://public.example/x", { redirect: "manual" });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "http://169.254.169.254/");
    assert.equal(s.seen.length, 1);
  } finally {
    s.done();
  }
});

// ---- the other connections a tenant can ask for ----------------------------------

test("a raw TCP, WebSocket, upgrade or HTTP/2 connection to an internal target is refused before it connects", async () => {
  let reached = 0;
  const inside = net.createServer((s) => { reached++; s.destroy(); }).listen(0, "127.0.0.1");
  await new Promise((r) => inside.once("listening", r));
  const port = (inside.address() as net.AddressInfo).port;
  try {
    for (const host of ["127.0.0.1", "localhost", "localhost.", "169.254.169.254", "[::1]", "[0:0:0:0:0:0:0:1]", "[::ffff:7f00:1]", "2130706433", "0x7f.1", "10.40.0.1", "100.64.0.1", "kubernetes.default.svc", "svc.cluster.local"]) {
      await assert.rejects(connectPublic(host, port, { timeoutMs: 1000 }), (e: Error) => e instanceof PrivateAddressError, `tcp ${host}`);
      await assert.rejects(connectWs(`ws://${host}:${port}/s`, { timeoutMs: 1000, bound: false }), (e: Error) => e instanceof PrivateAddressError, `ws ${host}`);
      assert.throws(() => upgradePublic(`https://${host}:${port}/s`, { headers: {} }), PrivateAddressError, `upgrade ${host}`);
      await assert.rejects(http2Public(`https://${host}:${port}`, { timeoutMs: 1000 }), (e: Error) => e instanceof PrivateAddressError, `h2 ${host}`);
    }
    assert.throws(() => upgradePublic("http://example.com/s", { headers: {} }), /https only/, "an upgrade is https only");
    await assert.rejects(connectWs("http://example.com/s", { timeoutMs: 1000, bound: false }), /not a WebSocket address/);
    await assert.rejects(connectWs("file:///etc/passwd", { timeoutMs: 1000, bound: false }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(reached, 0, "nothing reached the internal listener");
  } finally {
    inside.close();
  }
});

// ---- the egress proxy doors (a step's lease) ---------------------------------------

function viaProxy(port: number, token: string, kind: "http" | "connect" | "e", target: string): Promise<number> {
  const auth = `Basic ${Buffer.from(`foldrun:${token}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    if (kind === "http" || kind === "e") {
      const req = http.request(
        kind === "e"
          ? { host: "127.0.0.1", port, method: "GET", path: `/e/${token}/${target}` }
          : { host: "127.0.0.1", port, method: "GET", path: target, headers: { "proxy-authorization": auth, host: new URL(target).host } },
        (res) => (res.resume(), resolve(res.statusCode ?? 0)),
      );
      req.on("error", reject);
      req.end();
      return;
    }
    const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\n\r\n`));
    let head = "";
    s.on("data", (c) => {
      head += c.toString("latin1");
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      if (m) (s.destroy(), resolve(Number(m[1])));
    });
    s.on("error", reject);
    s.on("close", () => resolve(0));
  });
}

test("a step's lease cannot reach an internal address through the /e/ door, the forward door or a CONNECT tunnel, in any spelling", async () => {
  let reached = 0;
  const inside = http.createServer((_q, r) => (reached++, r.end("inside"))).listen(0, "127.0.0.1");
  await new Promise((r) => inside.once("listening", r));
  const up = (inside.address() as net.AddressInfo).port;
  const proxy = await startEgressProxy(0);
  const prev = process.env.FOLDRUN_EGRESS_URL;
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  const lease = (await egressHooks.lease({ tenant: "matrix", runId: "run-matrix", grant: { secrets: {} } }))!;
  const token = decodeURIComponent(new URL(lease.proxy!).password);
  try {
    const hosts = [`127.0.0.1:${up}`, `localhost:${up}`, `[::1]:${up}`, `[::ffff:7f00:1]:${up}`, "[64:ff9b:0:0:0:0:a00:5]:80", "[0064:ff9b::a9fe:a9fe]:80", `[0:0:0:0:0:0:0:1]:${up}`, `2130706433:${up}`, `0x7f.1:${up}`, "169.254.169.254:80", "[fd00:ec2::254]:80", "10.40.0.1:6379", "100.64.0.1:80", "kubernetes.default.svc:443", "localhost.:80"];
    for (const h of hosts) {
      for (const kind of ["e", "http"] as const) {
        const status = await viaProxy(proxy.port, token, kind, `http://${h}/`);
        assert.ok(status === 403 || status === 400, `${kind} ${h} answered ${status}`);
      }
      // A [::ffff:…] or number-form CONNECT target is a literal the proxy reads as written.
      // (0177.0.0.1 is left out here: a resolver that reads it as decimal answers a public address, and this test connects to nothing public.)
      const c = await viaProxy(proxy.port, token, "connect", h);
      assert.ok(c === 403 || c === 400 || c === 502, `CONNECT ${h} answered ${c}`);
    }
    assert.equal(reached, 0, "the internal server never saw a request");
  } finally {
    await lease.release();
    await stopEgressProxy();
    if (prev === undefined) delete process.env.FOLDRUN_EGRESS_URL; else process.env.FOLDRUN_EGRESS_URL = prev;
    inside.close();
  }
});
