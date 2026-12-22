// The platform's own requests to addresses a tenant chose.
//
// The egress proxy and every other call the platform makes on a tenant's
// behalf run on the worker or web tier, not in a sandbox — so a tenant who
// names an internal host (the database, Redis, the metadata endpoint, the
// API server) is asking the platform to reach inward for them. The
// NetworkPolicies refuse most of that; this is the second wall, in code, so
// one policy mistake does not open the door.
//
// The check runs at CONNECT time, on the addresses the socket is about to
// use. Checking a name before fetching it is not enough: DNS can answer a
// public address to the check and a private one to the fetch (rebinding).
//
//   FOLDRUN_EGRESS_ALLOW_PRIVATE=1   a single-tenant install whose agents
//                                    call APIs on its own LAN turns it off

import dns from "node:dns";
import https from "node:https";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import os from "node:os";
import http from "node:http";
import { Agent, buildConnector, fetch as undiciFetch, type Dispatcher } from "undici";
import { capBody, MAX_BYTES } from "../../foldrun-core/src/untrusted-fetch.ts";

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT, and some pod networks
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local: the cloud metadata endpoint
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and the broadcast address
] as const) blocked.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of [
  ["::", 96], // IPv4-compatible (::a.b.c.d, deprecated): carries an IPv4 address, :: and ::1 included
  ["64:ff9b:1::", 48], // local-use NAT64: a translator's own prefix, never a public host
  ["2001::", 32], // Teredo: embeds an IPv4 server and client address
  ["2002::", 16], // 6to4: embeds an IPv4 address (2002:a9fe:a9fe:: is 169.254.169.254)
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) blocked.addSubnet(addr, prefix, "ipv6");

export const privateAllowed = () => process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE === "1";

/** An IPv4 address hiding inside an IPv6 one — mapped (::ffff:a.b.c.d) or
 *  NAT64 (64:ff9b::a.b.c.d) — or null. Either reaches the IPv4 host. */
function embeddedV4(ip: string): string | null {
  const m = ip.toLowerCase().match(/^(?:::ffff:|64:ff9b::)(?:0:)?([0-9a-f.:]+)$/);
  if (!m) return null;
  if (net.isIPv4(m[1])) return m[1];
  const hex = m[1].split(":");
  if (hex.length !== 2) return null;
  const n = (parseInt(hex[0], 16) << 16) | parseInt(hex[1], 16);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** An IP literal without its brackets or zone, an IPv6 one in its one
 *  canonical (compressed, lower-case) form. The same address has many
 *  spellings (0064:ff9b::7f00:1, 64:ff9b:0:0:0:0:7f00:1) and a proxy request
 *  line hands them over as written, so every check reads the canonical one. */
function bareIp(ip: string): string {
  const bare = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!net.isIPv6(bare)) return bare;
  try {
    return new URL(`http://[${bare}]/`).hostname.slice(1, -1);
  } catch {
    return bare.toLowerCase();
  }
}

/** True when an IP literal is somewhere the platform must not be sent. */
export function isPrivateAddress(ip: string): boolean {
  const bare = bareIp(ip);
  if (net.isIPv4(bare)) return blocked.check(bare, "ipv4");
  if (net.isIPv6(bare)) {
    const v4 = embeddedV4(bare);
    return v4 ? blocked.check(v4, "ipv4") : blocked.check(bare, "ipv6");
  }
  return false;
}

export class PrivateAddressError extends Error {
  constructor(what: string) {
    super(
      `${what} — the platform does not send requests inward ` +
        `(FOLDRUN_EGRESS_ALLOW_PRIVATE=1 allows it on a single-tenant install that needs to)`,
    );
    this.name = "PrivateAddressError";
  }
}

/** A dns.lookup that refuses to hand back a private address. Every address
 *  a name resolves to is checked, not only the first: a socket may try the
 *  next one when the first fails. */
export const guardedLookup: typeof dns.lookup = ((hostname: string, options: dns.LookupOptions | ((...a: unknown[]) => void), callback?: (...a: unknown[]) => void) => {
  const cb = (typeof options === "function" ? options : callback)!;
  const opts: dns.LookupOptions = typeof options === "object" && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad) return cb(new PrivateAddressError(`${hostname} resolves to ${bad.address}, a private or internal address`));
    if (opts.all) return cb(null, list);
    const first = list[0];
    if (!first) return cb(Object.assign(new Error(`no address for ${hostname}`), { code: "ENOTFOUND" }));
    cb(null, first.address, first.family);
  });
}) as typeof dns.lookup;

/** True for this machine's own addresses: loopback and unspecified, in v4,
 *  v6 and v4-mapped form. Where a request carries a secret bound to sites,
 *  these are refused even on an install that allows private egress — at the
 *  proxy they are the platform's own services (fix-secret-binding-3). */
export function isLoopbackAddress(ip: string): boolean {
  const bare = bareIp(ip).toLowerCase();
  const v4 = net.isIPv4(bare) ? bare : net.isIPv6(bare) ? embeddedV4(bare) : null;
  if (v4) return v4.startsWith("127.") || v4 === "0.0.0.0";
  return bare === "::1" || bare === "::";
}

/** True for any address of this machine: loopback, unspecified, and every
 *  address on its own interfaces (its LAN address too), read per call so an
 *  address the machine gains later counts. */
export function isOwnAddress(ip: string): boolean {
  if (isLoopbackAddress(ip)) return true;
  const bare = bareIp(ip).toLowerCase();
  const v4 = net.isIPv6(bare) ? embeddedV4(bare) : null;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      const own = a.address.replace(/%.*$/, "").toLowerCase();
      if (own === bare || (v4 && own === v4)) return true;
    }
  }
  return false;
}

/** guardedLookup's twin for a request carrying a site-bound secret on an
 *  install that allows private egress: every address checked, loopback
 *  refused. (Without private egress guardedLookup already refuses it.) */
export const boundLookup: typeof dns.lookup = ((hostname: string, options: dns.LookupOptions | ((...a: unknown[]) => void), callback?: (...a: unknown[]) => void) => {
  const cb = (typeof options === "function" ? options : callback)!;
  const opts: dns.LookupOptions = typeof options === "object" && options ? options : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = addresses as dns.LookupAddress[];
    // This machine's own addresses always (a public one on its interface
    // too); and every private one where private egress is not allowed.
    const bad = list.find((a) => isOwnAddress(a.address) || (!privateAllowed() && isPrivateAddress(a.address)));
    if (bad) return cb(new PrivateAddressError(`${hostname} resolves to ${bad.address}, ${isOwnAddress(bad.address) ? "this machine's own address, and the request carries a secret bound to sites" : "a private or internal address"}`));
    if (opts.all) return cb(null, list);
    const first = list[0];
    if (!first) return cb(Object.assign(new Error(`no address for ${hostname}`), { code: "ENOTFOUND" }));
    cb(null, first.address, first.family);
  });
}) as typeof dns.lookup;

/** The lookup and IP-literal check a connection uses: public only, or (private
 *  egress allowed) no loopback when it carries a site-bound secret, or none. */
export function connectGuard(bound: boolean): { lookup?: typeof dns.lookup; refuses: (host: string) => string | null } {
  const inward = (h: string) => (net.isIP(h) && !privateAllowed() && isPrivateAddress(h) ? `${h} is a private or internal address` : null);
  if (bound) {
    // Whatever the policy: never an address of this machine, public or not.
    return { lookup: boundLookup, refuses: (h) => (net.isIP(h) && isOwnAddress(h) ? `${h} is this machine's own address, and the request carries a secret bound to sites` : inward(h)) };
  }
  if (!privateAllowed()) return { lookup: guardedLookup, refuses: inward };
  return { refuses: () => null };
}

let boundAgent: Agent | null = null;
/** The dispatcher for a request carrying a site-bound secret on an install
 *  that allows private egress: anywhere but this machine. */
export function boundDispatcher(): Agent {
  if (boundAgent) return boundAgent;
  const guard = connectGuard(true);
  const base = buildConnector({ lookup: guard.lookup } as buildConnector.BuildOptions);
  const connect: buildConnector.connector = (opts, cb) => {
    const why = guard.refuses(String(opts.hostname ?? "").replace(/^\[|\]$/g, ""));
    return why ? cb(new PrivateAddressError(why), null) : base(opts, cb);
  };
  return (boundAgent = new Agent({ connect }));
}

let agent: Agent | null = null;
/** The dispatcher for a fetch to a tenant-chosen URL. The lookup guards a
 *  name; an IP literal never reaches a lookup (the socket connects to it
 *  straight away), so the connector checks the host itself first. */
export function publicOnlyDispatcher(): Agent {
  if (agent) return agent;
  const base = buildConnector({ lookup: guardedLookup } as buildConnector.BuildOptions);
  const connect: buildConnector.connector = (opts, cb) => {
    const host = String(opts.hostname ?? "");
    if (net.isIP(host.replace(/^\[|\]$/g, "")) && isPrivateAddress(host)) {
      return cb(new PrivateAddressError(`${host} is a private or internal address`), null);
    }
    return base(opts, cb);
  };
  return (agent = new Agent({ connect }));
}

/** A client certificate to present on the TLS connection (mutual TLS).
 *  `pool` names its connection pool: a pool belongs to one certificate
 *  version of one secret, so two never share a socket. `identity` names the
 *  secret across versions, so a rotated certificate retires the old pool. */
export interface ClientCert {
  pool: string;
  identity: string;
  cert: string;
  key: string;
  passphrase?: string;
}

const certAgents = new Map<string, { agent: Agent; usedAt: number; identity: string }>();
const certPoolOf = new Map<string, string>();
/** A certificate pool unused this long is closed and forgotten, and at most
 *  this many are kept: a worker serves many accounts for a long time, and
 *  each pool holds a private key. */
const CERT_POOL_IDLE_MS = 10 * 60 * 1000;
const CERT_POOLS_MAX = 64;

function retire(pool: string): void {
  const had = certAgents.get(pool);
  if (!had) return;
  certAgents.delete(pool);
  if (certPoolOf.get(had.identity) === pool) certPoolOf.delete(had.identity);
  void had.agent.close().catch(() => undefined);
}

/** The guarded dispatcher, presenting a client certificate: the same lookup
 *  guard and IP-literal check as publicOnlyDispatcher, with the certificate
 *  added to the TLS options. Server certificates are still verified. */
export function certDispatcher(c: ClientCert, bound = false): Agent {
  const now = Date.now();
  // A site-bound request has its own pool: its connections are guarded apart.
  // Its identity too, so a bound and an unbound use never retire each other.
  if (bound) c = { ...c, pool: `${c.pool}#bound`, identity: `${c.identity}#bound` };
  for (const [pool, v] of certAgents) if (now - v.usedAt > CERT_POOL_IDLE_MS) retire(pool);
  const have = certAgents.get(c.pool);
  if (have) {
    have.usedAt = now;
    return have.agent;
  }
  const previous = certPoolOf.get(c.identity);
  if (previous && previous !== c.pool) retire(previous);
  // Over the cap: the least recently used goes.
  while (certAgents.size >= CERT_POOLS_MAX) {
    let oldest: [string, number] | null = null;
    for (const [pool, v] of certAgents) if (!oldest || v.usedAt < oldest[1]) oldest = [pool, v.usedAt];
    retire(oldest![0]);
  }
  const tls = { cert: c.cert, key: c.key, ...(c.passphrase ? { passphrase: c.passphrase } : {}) };
  const guard = connectGuard(bound);
  const base = buildConnector({ ...(guard.lookup ? { lookup: guard.lookup } : {}), ...tls } as buildConnector.BuildOptions);
  const connect: buildConnector.connector = (opts, cb) => {
    const why = guard.refuses(String(opts.hostname ?? "").replace(/^\[|\]$/g, ""));
    return why ? cb(new PrivateAddressError(why), null) : base(opts, cb);
  };
  const made = new Agent({ connect });
  certAgents.set(c.pool, { agent: made, usedAt: now, identity: c.identity });
  certPoolOf.set(c.identity, c.pool);
  return made;
}

/** Refuse before connecting when the URL names an internal host outright —
 *  an IP literal skips DNS, so the lookup above would never see it. Null
 *  when the URL may be fetched. */
export function refuseInternalUrl(url: string, publicOnly = false): string | null {
  if (!publicOnly && privateAllowed()) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "not a URL";
  }
  // A name may end in the root dot (localhost., svc.cluster.local.): the same name.
  const bare = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isPrivateAddress(bare)) return `${host} is a private or internal address`;
  if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".internal") || bare.endsWith(".local")) {
    return `${host} is an internal name`;
  }
  // An address that is not private (a public IPv6 literal has no dot) is not a name.
  if (net.isIP(bare)) return null;
  // Cluster DNS: a bare service name, or *.svc / *.cluster.local.
  if (!bare.includes(".") || bare.endsWith(".svc") || bare.includes(".svc.")) return `${host} is an internal name`;
  return null;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
/** Headers that carry a credential for the origin they were written for. */
const CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "cookie"];

/** An HTTP/1.1 upgrade (a WebSocket's opening handshake) to an https:// URL
 *  a tenant chose, held to what fetchPublic holds a request to: a name or IP
 *  literal that is internal refused outright, every address a name resolves
 *  to checked at connect time, a client certificate presented if given. No
 *  redirect is followed — an upgrade answered with anything but 101 is the
 *  answer. The caller sends it (`.end()`) and reads `upgrade` / `response`.
 *  Throws PrivateAddressError before connecting for an inward URL. */
export function upgradePublic(
  url: string,
  init: { headers: http.OutgoingHttpHeaders; clientCert?: Pick<ClientCert, "cert" | "key" | "passphrase">; bound?: boolean },
): http.ClientRequest {
  const why = refuseInternalUrl(url);
  if (why) throw new PrivateAddressError(why);
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error(`an upgrade goes over https only, not ${u.protocol}`);
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const guard = connectGuard(init.bound === true);
  const inward = guard.refuses(hostname);
  if (inward) throw new PrivateAddressError(inward);
  const c = init.clientCert;
  return https.request({
    host: hostname,
    port: Number(u.port) || 443,
    method: "GET",
    path: `${u.pathname}${u.search}`,
    headers: init.headers,
    ...(net.isIP(hostname) ? {} : { servername: hostname }),
    agent: false,
    ...(guard.lookup ? { lookup: guard.lookup as unknown as net.LookupFunction } : {}),
    ...(c ? { cert: c.cert, key: c.key, ...(c.passphrase ? { passphrase: c.passphrase } : {}) } : {}),
  });
}

/** What one exchange moved upstream, as HTTP bytes: told to as they pass. */
export interface WireCount {
  /** Bytes sent to the site: the request head, then its body. */
  tx(n: number): void;
  /** Bytes the site sent back: the response head, then its body as it came
   *  (still compressed — fetch decodes after this point). */
  rx(n: number): void;
}

/** The size of a head as HTTP/1.1 writes it: the first line, each header
 *  line, and the blank line. Headers come as undici hands them: an object
 *  (a value may be a list) or a flat [name, value, …] list. */
export function headBytes(first: string, headers: unknown): number {
  // Octets, as HTTP carries a header: one per character (latin1), whatever
  // the characters are (Codex).
  const octets = (v: unknown) => (Buffer.isBuffer(v) ? v.length : Buffer.byteLength(String(v), "latin1"));
  let n = octets(first) + 2 + 2;
  const line = (k: unknown, v: unknown) => {
    for (const one of Array.isArray(v) ? v : [v]) n += octets(k) + 2 + octets(one) + 2;
  };
  if (Array.isArray(headers)) for (let i = 0; i + 1 < headers.length; i += 2) line(headers[i], headers[i + 1]);
  else if (headers && typeof headers === "object") for (const [k, v] of Object.entries(headers)) if (v !== undefined) line(k, v);
  return n;
}

function bodyBytes(chunk: unknown): number {
  if (typeof chunk === "string") return Buffer.byteLength(chunk);
  if (chunk && typeof (chunk as ArrayBufferView).byteLength === "number") return (chunk as ArrayBufferView).byteLength;
  return 0;
}

/** A request body counted as undici takes it, the same body handed on. */
async function* countedBody(body: AsyncIterable<unknown> | Iterable<unknown>, c: WireCount): AsyncGenerator<unknown> {
  for await (const chunk of body as AsyncIterable<unknown>) {
    c.tx(bodyBytes(chunk));
    yield chunk;
  }
}

/** A status line by its code alone: the reason phrase a site sends (or an
 *  HTTP/2 answer's none) does not change the count (Codex). */
export function statusLine(code: number): string {
  return `HTTP/1.1 ${code} ${http.STATUS_CODES[code] ?? ""}`;
}

/** The handler fetch gave, with the response's head and body counted as
 *  they arrive (raw: before fetch decodes them). Both of undici's handler
 *  shapes are counted; it calls one or the other, never both. `started`
 *  runs as the answer begins. */
function countingHandler(c: WireCount, handler: Dispatcher.DispatchHandler, started: () => void): Dispatcher.DispatchHandler {
  type Fn = (...a: unknown[]) => unknown;
  const h = handler as unknown as Record<string | symbol, unknown>;
  const call = (name: string, args: unknown[]) => (typeof h[name] === "function" ? (h[name] as Fn).apply(handler, args) : undefined);
  return new Proxy(handler, {
    get(target, prop) {
      if (prop === "onResponseStart") {
        return (controller: unknown, statusCode: number, headers: unknown, statusMessage?: string) => {
          started();
          c.rx(headBytes(statusLine(statusCode), headers));
          return call("onResponseStart", [controller, statusCode, headers, statusMessage]);
        };
      }
      if (prop === "onResponseData") {
        return (controller: unknown, chunk: Buffer) => {
          c.rx(chunk.length);
          return call("onResponseData", [controller, chunk]);
        };
      }
      if (prop === "onHeaders" && typeof h.onHeaders === "function") {
        return (statusCode: number, rawHeaders: unknown, resume: unknown, statusText?: string) => {
          started();
          c.rx(headBytes(statusLine(statusCode), rawHeaders));
          return call("onHeaders", [statusCode, rawHeaders, resume, statusText]);
        };
      }
      if (prop === "onData" && typeof h.onData === "function") {
        return (chunk: Buffer) => {
          c.rx(chunk.length);
          return call("onData", [chunk]);
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as Fn).bind(target) : v;
    },
  });
}

/** The headers as sent: the Host undici adds when none is given. */
function withHost(headers: unknown, origin: unknown): unknown {
  let host = "";
  try {
    host = new URL(String(origin)).host;
  } catch {
    return headers;
  }
  if (Array.isArray(headers)) return headers.some((v, i) => i % 2 === 0 && String(v).toLowerCase() === "host") ? headers : [...headers, "host", host];
  if (headers && typeof headers === "object") return Object.keys(headers).some((k) => k.toLowerCase() === "host") ? headers : { ...headers, host };
  return { host };
}

/** The dispatcher, counting each exchange it carries into `c` — the
 *  normalised unit (traffic-exchanges.ts): heads as HTTP/1.1 writes them,
 *  bodies as encoded, no transfer framing. What the request sends is held
 *  until the site starts its answer: a request refused before it (a name
 *  that does not resolve, a refused connection, a failed handshake) sent
 *  nothing that counts (Codex). */
function counted(d: Dispatcher, c: WireCount): Dispatcher {
  return d.compose((dispatch) => (opts, handler) => {
    let pending = 0;
    let begun = false;
    const tx: WireCount = {
      tx: (n) => (begun ? c.tx(n) : (pending += n)),
      rx: (n) => c.rx(n),
    };
    const started = () => {
      if (begun) return;
      begun = true;
      c.tx(pending);
      pending = 0;
    };
    tx.tx(headBytes(`${opts.method} ${opts.path} HTTP/1.1`, withHost(opts.headers, opts.origin)));
    const b = opts.body as unknown;
    let body = opts.body;
    if (b != null) {
      if (typeof b === "string" || (b && typeof (b as ArrayBufferView).byteLength === "number")) tx.tx(bodyBytes(b));
      else if (b && (typeof (b as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function" || typeof (b as Iterable<unknown>)[Symbol.iterator] === "function")) body = countedBody(b as AsyncIterable<unknown>, tx) as never;
    }
    return dispatch({ ...opts, body }, countingHandler(c, handler, started));
  });
}

let plainAgent: Agent | null = null;

/** fetch() for a URL a tenant chose: refused outright when it names an
 *  internal host, and pinned to public addresses at connect time.
 *
 *  Redirects are followed here, one hop at a time, never by undici: a
 *  Location is a URL the far end chose, so every hop is checked the way the
 *  first was (a 302 to http://169.254.169.254/ is a request inward like any
 *  other). A hop to another origin drops the credential headers, and a 307
 *  or 308 that would resend a body to another origin is not followed — the
 *  caller gets the redirect itself. `redirect: "manual"` hands back the first
 *  response untouched; `redirect: "error"` throws on any redirect, for a
 *  request (a token exchange) that must reach the URL it names or nothing.
 *
 *  The answer is read to `maxBytes` (core's MAX_BYTES, 1 MiB, unless the
 *  caller says): past it the body errors with ResponseTooLarge, never ends
 *  short as if whole. Infinity for a caller that streams with its own
 *  limits (the egress proxy). */
export async function fetchPublic(url: string, init: RequestInit = {}, opts: { clientCert?: ClientCert; maxBytes?: number; bound?: boolean; count?: WireCount; publicOnly?: boolean } = {}): Promise<Response> {
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const mode = init.redirect ?? "follow";
  let current = url;
  let cert = opts.clientCert;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);
  for (let hop = 0; ; hop++) {
    const why = refuseInternalUrl(current, opts.publicOnly);
    if (why) throw new PrivateAddressError(hop ? `redirected to ${why}` : why);
    const res = await hop_.fetch(current, { ...init, method, headers, body: body ?? undefined, redirect: "manual" }, cert, opts.bound === true, opts.count, opts.publicOnly);
    const location = res.headers.get("location");
    if (!REDIRECTS.has(res.status) || !location || mode === "manual") return capBody(res, maxBytes, current);
    if (mode === "error") {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${current} redirected (${res.status}) to ${location}; this request does not follow redirects`);
    }
    if (hop >= MAX_REDIRECTS) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${url}: more than ${MAX_REDIRECTS} redirects`);
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return capBody(res, maxBytes, current);
    }
    const crossOrigin = next.origin !== new URL(current).origin;
    // The fetch spec: a 303 (and a 301/302 answering a POST) becomes a GET
    // without its body; a 307/308 resends the same method and body.
    if (res.status === 303 ? method !== "HEAD" : (res.status === 301 || res.status === 302) && method === "POST") {
      method = "GET";
      body = undefined;
      for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(h);
    }
    if (body != null && (crossOrigin || typeof body !== "string")) return capBody(res, maxBytes, current); // a body we will not resend there, or cannot resend
    if (crossOrigin) for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    // A client certificate is for the site it was presented to, never the
    // one a redirect points at.
    if (crossOrigin) cert = undefined;
    await res.body?.cancel().catch(() => {});
    current = next.href;
  }
}

/** One request, no redirects followed. A seam: the redirect tests stand a
 *  "public" first hop in front of a loopback server. */
export const hop_ = { fetch: fetchOnce };

async function fetchOnce(url: string, init: RequestInit, clientCert?: ClientCert, bound = false, count?: WireCount, publicOnly = false): Promise<Response> {
  const via = (d: Dispatcher) => (count ? counted(d, count) : d);
  // A client certificate rides on its own guarded dispatcher (certDispatcher).
  if (clientCert) return (await undiciFetch(url, { ...init, dispatcher: via(certDispatcher(clientCert, bound)) } as never)) as unknown as Response;
  // A site-bound secret never goes to this machine, whatever the policy.
  if (bound) return (await undiciFetch(url, { ...init, dispatcher: via(boundDispatcher()) } as never)) as unknown as Response;
  if (!publicOnly && privateAllowed()) {
    if (!count) return fetch(url, init);
    // Counted: undici's own fetch on a plain agent of this package, so the
    // counting hook and the fetch are the same version.
    return (await undiciFetch(url, { ...init, dispatcher: via((plainAgent ??= new Agent())) } as never)) as unknown as Response;
  }
  // undici's own fetch: a dispatcher from this package handed to Node's
  // bundled fetch is a cross-version pairing that breaks on upgrades.
  return (await undiciFetch(url, { ...init, dispatcher: via(publicOnlyDispatcher()) } as never)) as unknown as Response;
}

// ---- gRPC: a TCP connection and an HTTP/2 session (FOL-680) ----------------

/** A TCP connection to a host and port a tenant chose, held to what
 *  fetchPublic holds a request to: an internal name or IP literal refused
 *  outright, every address a name resolves to checked at connect time (no
 *  loopback when a site-bound secret rides it). Core's openTcpUntrusted
 *  hook (a gRPC tool's Test button, on the web tier). */
export function connectPublic(host: string, port: number, opts: { timeoutMs: number; bound?: boolean; signal?: AbortSignal }): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new Error("the call was given up before it connected"));
    const bare = host.replace(/^\[|\]$/g, "");
    const why = refuseInternalUrl(`https://${net.isIPv6(bare) ? `[${bare}]` : bare}:${port}/`);
    if (why) return reject(new PrivateAddressError(why));
    const guard = connectGuard(opts.bound === true);
    const inward = guard.refuses(bare);
    if (inward) return reject(new PrivateAddressError(inward));
    const socket = net.connect({ host: bare, port, ...(guard.lookup ? { lookup: guard.lookup as unknown as net.LookupFunction } : {}) });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`could not connect to ${host}:${port} within ${opts.timeoutMs < 1000 ? `${Math.round(opts.timeoutMs)} ms` : `${Math.round(opts.timeoutMs / 1000)}s`}`));
      // Held under Node's timer limit, which fires a longer one at once.
    }, Math.min(Math.max(0, opts.timeoutMs), 2_147_483_647));
    // Given up (the caller hung up): the dial in progress is closed now,
    // not left to its timeout (Codex r9).
    const onAbort = () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error("the call was given up before it connected"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(socket);
    });
    socket.once("error", (err) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
  });
}

/** An HTTP/2 session over TLS to an https:// origin a tenant chose: the
 *  guarded connection above, TLS with ALPN h2 and the server's certificate
 *  verified, a client certificate presented if given. For the egress proxy's
 *  HTTP/2 door (egress-h2.ts): one session per relayed call. Throws
 *  PrivateAddressError for an inward origin. */
export async function http2Public(
  origin: string,
  opts: { timeoutMs: number; clientCert?: Pick<ClientCert, "cert" | "key" | "passphrase">; bound?: boolean; signal?: AbortSignal },
): Promise<http2.ClientHttp2Session> {
  const u = new URL(origin);
  if (u.protocol !== "https:") throw new Error(`HTTP/2 goes over https only here, not ${u.protocol}`);
  const hostname = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 443;
  const raw = await connectPublic(hostname, port, { timeoutMs: opts.timeoutMs, bound: opts.bound, ...(opts.signal ? { signal: opts.signal } : {}) });
  const c = opts.clientCert;
  const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
    if (opts.signal?.aborted) {
      raw.destroy();
      return reject(new Error("the call was given up before TLS"));
    }
    // TLS setup can throw at once (a client certificate OpenSSL refuses):
    // the connected socket is closed then, never left open (Codex r9).
    let s: tls.TLSSocket;
    try {
      s = tls.connect({
        socket: raw,
        ALPNProtocols: ["h2"],
        // Checked against the target, never the socket's own host; no SNI
        // for an address.
        host: hostname,
        ...(net.isIP(hostname) ? {} : { servername: hostname }),
        ...(c ? { cert: c.cert, key: c.key, ...(c.passphrase ? { passphrase: c.passphrase } : {}) } : {}),
      });
    } catch (err) {
      raw.destroy();
      return reject(err);
    }
    const onAbort = () => {
      clearTimeout(timer);
      s.destroy();
      raw.destroy();
      reject(new Error("the call was given up during TLS"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error(`TLS with ${hostname}:${port} did not finish within ${Math.round(opts.timeoutMs / 1000)}s`));
    }, opts.timeoutMs);
    s.once("secureConnect", () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (s.alpnProtocol !== "h2") {
        s.destroy();
        return reject(new Error(`${hostname}:${port} does not speak HTTP/2 (ALPN: ${s.alpnProtocol || "none"})`));
      }
      resolve(s);
    });
    s.once("error", (err) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      raw.destroy();
      reject(err);
    });
  });
  return http2.connect(`https://${net.isIPv6(hostname) ? `[${hostname}]` : hostname}:${port}`, { createConnection: () => secure });
}
