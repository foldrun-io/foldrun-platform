// HTTP/2 inside an intercepted CONNECT: gRPC through the egress proxy's
// forward door (FOL-680, step 0).
//
// The forward door ends TLS on a host a secret is granted to (or on any host
// of a run held to its hosts, FOL-695) so it can fill `${NAME}` in what the
// sandbox sends. Until now it offered only HTTP/1.1 there (ALPN), which no
// gRPC client can speak: gRPC is HTTP/2 with trailers. egress-proxy.ts now
// lets a client that offers h2 and not http/1.1 (a gRPC client) choose h2,
// and hands that connection here. Everything that offered http/1.1 before
// still gets it, so nothing that worked changes.
//
// What this door carries is held to exactly what the HTTP/1.1 door holds a
// request to (forward() in egress-proxy.ts), each rule by the same function:
//   - the lease opens at the forward door, and its tunnel's host is the only
//     upstream (interceptedTarget); a path that leaves it is refused;
//   - a run held to its hosts reaches only them (runHostsRefusal);
//   - placeholders are filled by prepareRequest, for this host's grants
//     only, never in the authority; a site-bound secret only over TLS and
//     never to this machine (boundSecretRefusal, before and after the client
//     certificate is chosen);
//   - a client certificate bound to the host is presented (clientCertFor),
//     the one a token is bound to too (senderConstraint); a DPoP-bound token
//     is refused here (its proof is made per HTTP request in forward());
//   - the platform's model keys never ride this door, and a vendor browser's
//     API never does (both have their own rules on the HTTP/1.1 door);
//   - a test run's lease: a gRPC call is a POST the test policy decides on
//     (testModeVerdict), refused in gRPC's own words when it says so;
//   - upstream is a guarded connection (http2Public: no private address,
//     no loopback with a bound secret); an idle upstream is cut off, and a
//     sandbox that hangs up cancels the call upstream;
//   - each call is one line of the step's trace and one credential-health
//     note, as an HTTP/1.1 call is.
// Only gRPC (POST, application/grpc*) is relayed; any other HTTP/2 request
// is answered 501 in words.

import http2 from "node:http2";
import type http from "node:http";
import { http2Public, PrivateAddressError, type ClientCert } from "./ssrf.ts";
import { noteSecretUse } from "../../foldrun-core/src/secret-health.ts";
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";
import { isRecipeValue } from "../../foldrun-core/src/secrets.ts";

/** What a relayed call needs of the lease (egress-proxy.ts's Lease). */
export interface H2Lease {
  token: string;
  key: string;
  tenant: string;
  grant: EgressGrant;
  test?: boolean;
}

/** egress-proxy.ts's own functions, handed in so each rule is the HTTP/1.1
 *  door's very code (and nothing private there had to be exported). */
export interface H2Deps<L extends H2Lease> {
  openLease(token: string): Promise<L | null>;
  interceptedTarget(t: { host: string; port: number }, path: string | undefined): string | null;
  runHostsRefusal(grant: EgressGrant, host: string): string | null;
  vendorHost(host: string): boolean;
  prepareRequest(
    req: Pick<http.IncomingMessage, "method" | "headers">,
    lease: L,
    target: string,
    host: string,
  ): Promise<{ raw: Record<string, string>; live: Record<string, string>; url: { text: string; used: string[] }; headers: Record<string, string>; used: Set<string> } | { status: number; message: string }>;
  boundSecretRefusal(target: string, bound: string[]): string | null;
  clientCertFor(grant: EgressGrant, tenant: string, host: string): { cert?: ClientCert; name?: string } | { error: string };
  senderConstraint(used: string[], raw: Record<string, string>, live: Record<string, string>, authorization?: string): { dpop?: unknown; cert?: ClientCert; certName?: string; conflict?: string };
  testModeVerdict(test: boolean, method: string, host: string, target: string, readBody: () => Promise<Buffer>): Promise<{ kind: "pass" } | { kind: "refuse" | "forward"; text: string; effect: unknown }>;
  append(key: string, line: { kind: "call"; key: string; ms: number; secrets: string[] } | { kind: "line"; text: string } | { kind: "effect"; text: string; effect: unknown }): Promise<void>;
  upstreamIdleMs(): number;
  /** The step's traffic meter for one relayed call (traffic-exchanges.ts),
   *  or null when the lease keeps no receipt. */
  exchange?(lease: L, browse: boolean): { add(rx: number, tx: number): void; begin(): void; end(): void } | null;
  /** A call of the lease starts here: what it returns is called when the
   *  call is over, so a read after the release waits for it. */
  pending?(token: string): () => void;
  /** LeaseStoreUnavailable, to answer 503-like (UNAVAILABLE). */
  isStoreDown(err: unknown): boolean;
  /** secret.before / network.before (platform-hooks.ts): every credential
   *  this call carries, asked before the upstream session is opened. */
  hookVerdict?(lease: L, names: string[], host: string, port: number, target: string): Promise<{ ok: true } | { ok: false; message: string }>;
}

/** HTTP/2 headers no hop carries on: connection-specific, and what HTTP/2
 *  forbids (RFC 9113 §8.2.2). `te` is re-added as gRPC needs it. */
const H2_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "host", "http2-settings", "proxy-authorization"]);

/** A grpc-status as gRPC reads it: decimal digits only. */
function statusOf(raw: unknown): number | null {
  const t = String(raw ?? "").trim();
  return /^\d{1,2}$/.test(t) ? Number(t) : null;
}

/** gRPC's status codes this door answers with itself. */
const GRPC = { UNAVAILABLE: 14, PERMISSION_DENIED: 7, UNAUTHENTICATED: 16, INTERNAL: 13, FAILED_PRECONDITION: 9, UNIMPLEMENTED: 12 } as const;

/** A gRPC answer with no body: the status in the headers (trailers-only). */
function grpcRefuse(stream: http2.ServerHttp2Stream, code: number, message: string): void {
  if (stream.destroyed || stream.closed) return;
  try {
    if (stream.headersSent) {
      stream.close(http2.constants.NGHTTP2_CANCEL);
      return;
    }
    // grpc-message is percent-encoded (gRPC over HTTP/2).
    stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": String(code), "grpc-message": encodeURIComponent(message).slice(0, 2000) }, { endStream: true });
  } catch {
    stream.destroy();
  }
}

/** The status a credential-health note records for a gRPC answer: gRPC's
 *  auth codes as HTTP's, so a dead key reads as one whichever way it was used. */
function healthStatus(httpStatus: number, grpcStatus: number | null): number {
  if (grpcStatus === GRPC.UNAUTHENTICATED) return 401;
  if (grpcStatus === GRPC.PERMISSION_DENIED) return 403;
  return httpStatus;
}

/** Lower-case request headers, pseudo-headers left out (prepareRequest reads
 *  them as an HTTP/1.1 request's). */
function requestHeaders(h: http2.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const out: http.IncomingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (k.startsWith(":") || v === undefined) continue;
    out[k.toLowerCase()] = v as string | string[];
  }
  return out;
}

/** Answer headers or trailers as they go back: pseudo-headers and hop
 *  headers out (`:status` is set by the caller). */
function relayable(h: http2.IncomingHttpHeaders): http2.OutgoingHttpHeaders {
  const out: http2.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (k.startsWith(":") || v === undefined || H2_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * One HTTP/2 stream from an intercepted tunnel. Never throws: a refusal is a
 * gRPC status (or, for what is not gRPC, a 501 in words), and the call line
 * says what happened.
 */
export async function relayH2Stream<L extends H2Lease>(
  stream: http2.ServerHttp2Stream,
  headers: http2.IncomingHttpHeaders,
  t: { token: string; host: string; port: number; browse?: boolean },
  deps: H2Deps<L>,
): Promise<void> {
  const started = Date.now();
  stream.on("error", () => undefined);
  // Known to the lease's release from the start (as forward() is), until
  // the sandbox's stream closes.
  const settled = deps.pending?.(t.token);
  if (settled) {
    if (stream.closed || stream.destroyed) settled();
    else stream.once("close", settled);
  }
  // The sandbox may hang up while the lease is read or the upstream opened:
  // known from the start, so no call is opened for a caller that has gone.
  let gone = stream.closed || stream.destroyed;
  let onGone: (() => void) | null = null;
  stream.once("close", () => {
    gone = true;
    onGone?.();
  });
  const method = String(headers[":method"] ?? "");
  const path = typeof headers[":path"] === "string" ? headers[":path"] : undefined;
  // What a trace may show of it: the path alone, never its query (a signed
  // URL's or a token's), and a fixed word for one that is not a path (Codex r9).
  const shownPath = path === undefined ? "" : /^\/[^?#\s]*/.exec(path)?.[0] ?? " (a path that is not one)";
  const type = String(headers["content-type"] ?? "");
  if (method !== "POST" || !/^application\/grpc(\+[a-z0-9.-]+)?(;|$)/i.test(type)) {
    if (!stream.headersSent && !stream.destroyed) {
      stream.respond({ ":status": 501, "content-type": "text/plain; charset=utf-8" });
      stream.end(`egress: over HTTP/2 only gRPC is relayed to ${t.host} (POST, application/grpc) — this client offered no HTTP/1.1, which every other request goes over\n`);
    }
    return;
  }
  let lease: L | null;
  try {
    lease = await deps.openLease(t.token);
  } catch (err) {
    if (deps.isStoreDown(err)) return grpcRefuse(stream, GRPC.UNAVAILABLE, err instanceof Error ? err.message : String(err));
    return grpcRefuse(stream, GRPC.INTERNAL, `egress: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!lease) return grpcRefuse(stream, GRPC.UNAUTHENTICATED, "egress: no such lease — the step it belonged to is over");
  const host = t.host;
  const refuse = async (code: number, message: string) => {
    await deps.append(lease!.key, { kind: "line", text: `egress: gRPC ${host}${shownPath} refused — ${message.replace(/^egress: /, "")}` }).catch(() => undefined);
    grpcRefuse(stream, code, message.startsWith("egress: ") ? message : `egress: ${message}`);
  };
  const target = deps.interceptedTarget(t, path);
  if (!target) return refuse(GRPC.PERMISSION_DENIED, "a request inside a tunnel names a path on its own host only");
  const runRefused = deps.runHostsRefusal(lease.grant, host);
  if (runRefused) return refuse(GRPC.PERMISSION_DENIED, runRefused);
  if (deps.vendorHost(host)) return refuse(GRPC.PERMISSION_DENIED, "a vendor's API is reached over HTTP/1.1, through the vendor rules");

  const prepared = await deps.prepareRequest({ method: "POST", headers: requestHeaders(headers) }, lease, target, host);
  if ("status" in prepared) return refuse(prepared.status === 503 ? GRPC.UNAVAILABLE : GRPC.PERMISSION_DENIED, prepared.message);
  const { raw, live, url, used } = prepared;
  // A stored recipe (a client certificate with its key, a token config) is
  // never text in a request: it is presented, or made live, by the door.
  const recipe = [...used].find((n) => typeof live[n] === "string" && isRecipeValue(live[n]!));
  if (recipe) return refuse(GRPC.FAILED_PRECONDITION, `${recipe} is a stored recipe (a client certificate or token config), not a value to send in metadata`);
  if ([...used].some((n) => lease!.grant.secrets[n]?.supply)) return refuse(GRPC.PERMISSION_DENIED, "the platform's model keys are not sent over gRPC");
  const held = deps.boundSecretRefusal(target, [...used].filter((n) => lease!.grant.secrets[n]?.https));
  if (held) return refuse(GRPC.PERMISSION_DENIED, held);

  // Test mode, decided here as on the HTTP/1.1 door: a gRPC call is a POST,
  // which the policy refuses unless it is one it lets through.
  const verdict = await deps.testModeVerdict(lease.test === true, "POST", host, target, async () => Buffer.alloc(0));
  if (verdict.kind !== "pass") {
    await deps.append(lease.key, { kind: "effect", text: verdict.text, effect: verdict.effect }).catch(() => undefined);
    return grpcRefuse(stream, GRPC.PERMISSION_DENIED, `egress: ${verdict.text}`);
  }

  const picked = deps.clientCertFor(lease.grant, lease.tenant, host);
  if ("error" in picked) return refuse(GRPC.FAILED_PRECONDITION, picked.error);
  const authHeader = Object.entries(prepared.headers).find(([k]) => k.toLowerCase() === "authorization")?.[1];
  const sender = deps.senderConstraint([...used], raw, live, authHeader);
  if (sender.conflict) return refuse(GRPC.FAILED_PRECONDITION, sender.conflict);
  if (sender.dpop) return refuse(GRPC.FAILED_PRECONDITION, "a DPoP-bound token is sent over HTTP/1.1 only — its proof is made per HTTP request");
  if (picked.cert && sender.cert && picked.cert.cert !== sender.cert.cert) return refuse(GRPC.FAILED_PRECONDITION, `${picked.name} and ${sender.certName} name different client certificates for ${host}`);
  const clientCert = picked.cert ?? sender.cert;
  if (picked.cert) used.add(picked.name!);
  const boundUsed = [...used, ...(sender.certName ? [sender.certName] : [])].filter((n) => lease!.grant.secrets[n]?.https);
  const heldLate = deps.boundSecretRefusal(url.text, boundUsed);
  if (heldLate) return refuse(GRPC.PERMISSION_DENIED, heldLate);
  // The project's secret.before / network.before hooks, once every
  // credential is chosen and before anything leaves.
  if (deps.hookVerdict) {
    const hooked = await deps.hookVerdict(lease, [...used, ...(sender.certName ? [sender.certName] : [])], host, t.port, target);
    if (!hooked.ok) return refuse(GRPC.PERMISSION_DENIED, hooked.message);
  }

  // The request as it goes: the filled headers, minus what no hop carries,
  // with gRPC's own `te: trailers` (prepareRequest drops `te` as hop-by-hop).
  const u = new URL(url.text);
  const sentPath = new URL(target).pathname;
  const out: http2.OutgoingHttpHeaders = {
    ":method": "POST",
    ":scheme": "https",
    ":authority": u.host,
    ":path": `${u.pathname}${u.search}`,
  };
  for (const [k, v] of Object.entries(prepared.headers)) if (!H2_HOP.has(k.toLowerCase())) out[k.toLowerCase()] = v;
  out.te = "trailers";

  if (gone) return;
  // The sandbox hanging up while the upstream is dialled gives the dial up
  // at once: no socket outlives the stream it was opened for (Codex r9).
  const dial = new AbortController();
  onGone = () => dial.abort();
  let session: http2.ClientHttp2Session;
  try {
    session = await http2Public(`${u.protocol}//${u.host}`, { timeoutMs: 30_000, ...(clientCert ? { clientCert } : {}), bound: boundUsed.length > 0, signal: dial.signal });
  } catch (err) {
    if (gone) return;
    const inward = err instanceof PrivateAddressError || (err as { cause?: unknown })?.cause instanceof PrivateAddressError;
    const message = err instanceof Error ? err.message : String(err);
    await deps.append(lease.key, { kind: "line", text: `egress: gRPC ${host} ${inward ? "refused" : "→ unreachable"}: ${message}` }).catch(() => undefined);
    return grpcRefuse(stream, inward ? GRPC.PERMISSION_DENIED : GRPC.UNAVAILABLE, `egress: ${inward ? "" : `could not reach ${host}: `}${message}`);
  }
  // From here the session is ours to close on every way out: an error while
  // the trace is written below must not reach the process as unhandled.
  let setupError: Error | null = null;
  const onSetupError = (err: Error) => {
    setupError = err;
  };
  session.on("error", onSetupError);
  if (picked.cert) await deps.append(lease.key, { kind: "line", text: `egress: ${host} — client certificate ${picked.name} presented` }).catch(() => undefined);
  if (gone || setupError || session.destroyed) {
    session.destroy();
    if (!gone) grpcRefuse(stream, GRPC.UNAVAILABLE, `egress: the connection to ${host} failed: ${(setupError as Error | null)?.message ?? "closed"}`);
    return;
  }

  let up: http2.ClientHttp2Stream;
  try {
    up = session.request(out, { endStream: false });
  } catch (err) {
    session.destroy();
    return grpcRefuse(stream, GRPC.INTERNAL, `egress: the call could not be made: ${err instanceof Error ? err.message : String(err)}`);
  }
  session.off("error", onSetupError);
  // The step's traffic receipt (traffic-exchanges.ts), counted as the
  // HTTP/1.1 door counts an exchange: each head as HTTP/1.1 would write it,
  // each body as it went, the request's bytes once the site starts its
  // answer (Codex r9: the h2 relay counted nothing).
  const meter = deps.exchange?.(lease, t.browse === true) ?? null;
  meter?.begin();
  const headBytes = (first: string, h: Record<string, unknown>) =>
    Buffer.byteLength(first) + Object.entries(h).reduce((n, [k, v]) => (k.startsWith(":") || v === undefined ? n : n + Buffer.byteLength(`${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}\r\n`)), 0) + 2;
  let txWaiting = headBytes(`POST ${out[":path"]} HTTP/1.1\r\nhost: ${out[":authority"]}\r\n`, out);
  let answered = false;
  let metered = false;
  const meterEnd = () => {
    if (metered) return;
    metered = true;
    meter?.end();
  };
  let httpStatus = 0;
  let grpcStatus: number | null = null;
  // The status in the first headers: the call's only when no data follows
  // (a trailers-only answer, as the client reads it).
  let headerStatus: { code: number | null; message: unknown } | null = null;
  let sawData = false;
  let grpcAnswer = false;
  let trailers: http2.OutgoingHttpHeaders | null = null;
  // The call's status as the client reads it (grpc-wire.ts): only from an
  // HTTP 200 application/grpc answer — the trailers', or the first headers'
  // when no data came — so the trace and credential health say what the
  // sandbox was told.
  // It is the status sent downstream: the trailers' (a missing or
  // malformed one reads as INTERNAL), else the first headers' when no data
  // came, else the INTERNAL this door sends for "no trailers" (Codex r5).
  const effective = (): number | null => {
    if (!grpcAnswer) return null;
    if (trailers) return grpcStatus ?? GRPC.INTERNAL;
    if (!sawData && headerStatus) return headerStatus.code ?? GRPC.INTERNAL;
    return GRPC.INTERNAL;
  };
  let finished = false;
  let idle: NodeJS.Timeout | undefined;
  const done = (why?: string, cancelled = false) => {
    if (finished) return;
    finished = true;
    clearTimeout(idle);
    meterEnd();
    if (why) {
      up.close(http2.constants.NGHTTP2_CANCEL);
      if (stream.headersSent && !stream.destroyed && !stream.closed) {
        // Headers are out: end the call with UNAVAILABLE in its trailers
        // (wantTrailers sends them), not a reset a client reads as
        // CANCELLED (Codex r6).
        trailers = { "grpc-status": String(GRPC.UNAVAILABLE), "grpc-message": encodeURIComponent(`egress: ${why}`).slice(0, 2000) };
        grpcStatus = GRPC.UNAVAILABLE;
        try {
          stream.end();
        } catch {
          stream.destroy();
        }
      } else grpcRefuse(stream, GRPC.UNAVAILABLE, `egress: ${why}`);
    }
    session.close();
    setTimeout(() => session.destroy(), 1000).unref();
    // The sandbox's own hang-up (a stream stopped at max_messages) is its
    // own outcome: neither side sent a status (Codex r6).
    const code = cancelled ? null : why ? GRPC.UNAVAILABLE : effective();
    const status = cancelled ? "cancelled by the sandbox" : code === null ? `HTTP ${httpStatus || "—"}` : `grpc ${code}`;
    // The path as the sandbox sent it, never the filled one: a placeholder
    // in it would put its value in the trace (Codex r1).
    void deps.append(lease!.key, { kind: "call", key: `gRPC ${host}${sentPath} → ${status}`, ms: Date.now() - started, secrets: [...used] }).catch(() => undefined);
    for (const name of used) {
      const key = lease!.grant.healthKeys?.[name];
      if (key && httpStatus && !cancelled) noteSecretUse(lease!.tenant, key, { host, status: healthStatus(httpStatus, code) });
    }
  };
  const quiet = () => {
    clearTimeout(idle);
    // Held under Node's timer limit (2^31-1 ms), said as it is (Codex r8).
    const idleMs = Math.min(Math.max(1, deps.upstreamIdleMs()), 2_147_483_647);
    idle = setTimeout(() => done(`no reply from ${host} for ${idleMs < 1000 ? `${idleMs} ms` : `${Math.round(idleMs / 1000)}s`}`), idleMs);
    idle.unref();
  };
  quiet();
  // The sandbox hung up (or its step ended): the call stops upstream too.
  onGone = () => {
    if (!finished) {
      up.close(http2.constants.NGHTTP2_CANCEL);
      done(undefined, true);
    }
  };
  session.on("error", (err) => done(`the connection to ${host} failed: ${err.message}`));
  up.on("error", (err) => done(`the call to ${host} failed: ${err.message}`));
  up.on("response", (h, flags) => {
    quiet();
    httpStatus = Number(h[":status"] ?? 0);
    if (!answered) {
      answered = true;
      meter?.add(headBytes(`HTTP/1.1 ${httpStatus}\r\n`, h), txWaiting);
      txWaiting = 0;
    }
    const endsHere = (flags & http2.constants.NGHTTP2_FLAG_END_STREAM) !== 0;
    grpcAnswer = httpStatus === 200 && /^application\/grpc(\+[a-z0-9.-]+)?\s*(;|$)/i.test(String(h["content-type"] ?? ""));
    if (h["grpc-status"] !== undefined) headerStatus = { code: statusOf(h["grpc-status"]), message: h["grpc-message"] };
    if (stream.destroyed || stream.closed) return;
    // No content-length downstream: the relay may end the body early with
    // UNAVAILABLE trailers, which a length would turn into a protocol
    // error that loses them (Codex r8).
    const { "content-length": _len, ...answer } = relayable(h);
    stream.respond({ ":status": httpStatus || 502, ...answer }, endsHere ? { endStream: true } : { waitForTrailers: true });
    if (endsHere) done();
  });
  up.on("trailers", (h) => {
    if (h["grpc-status"] !== undefined) grpcStatus = statusOf(h["grpc-status"]);
    trailers = relayable(h);
    meter?.add(headBytes("", h), 0);
  });
  stream.on("wantTrailers", () => {
    // No trailers: a header status with no data after it stands (as the
    // client reads it); otherwise the server ended without a status.
    // Trailers with no status, or one that is not a number, end as INTERNAL:
    // a client must not fall back to the first headers' status (Codex r6).
    if (trailers && statusOf(trailers["grpc-status"]) === null) {
      trailers = { ...trailers, "grpc-status": String(GRPC.INTERNAL), "grpc-message": "egress: the server's trailers carried no status" };
      grpcStatus = GRPC.INTERNAL;
    }
    const last = trailers ?? (!sawData && headerStatus && headerStatus.code !== null
      ? { "grpc-status": String(headerStatus.code), ...(headerStatus.message !== undefined ? { "grpc-message": String(headerStatus.message) } : {}) }
      : { "grpc-status": String(GRPC.INTERNAL), "grpc-message": "egress: the server sent no trailers" });
    try {
      stream.sendTrailers(last);
    } catch {
      stream.destroy();
    }
  });
  // Both ways with back-pressure: neither side's bytes pile up here.
  up.on("data", (chunk: Buffer) => {
    quiet();
    if (chunk.length) sawData = true;
    meter?.add(chunk.length, 0);
    if (!stream.write(chunk)) {
      up.pause();
      stream.once("drain", () => up.resume());
    }
  });
  up.on("end", () => {
    // A reset (RST_STREAM) can end the stream with no error event: it is a
    // failed upstream, not a finished call (Codex r7).
    if (up.rstCode) return done(`${host} reset the call (HTTP/2 code ${up.rstCode})`);
    // Ended before any answer (a NO_ERROR reset among them): a failed
    // upstream too, said now rather than at the caller's deadline (Codex r8).
    if (!httpStatus) return done(`${host} ended the call before it answered`);
    if (!stream.destroyed && !stream.closed && stream.headersSent) stream.end();
    done();
  });
  // A close with no end before it (a reset over unread data; CANCEL raises
  // no error): the call failed, said now, not at the idle timeout (Codex r9).
  up.on("close", () => {
    if (!finished) done(`the call to ${host} closed before it finished${up.rstCode ? ` (HTTP/2 code ${up.rstCode})` : ""}`);
  });
  stream.on("data", (chunk: Buffer) => {
    quiet();
    if (answered) meter?.add(0, chunk.length);
    else txWaiting += chunk.length;
    if (!up.write(chunk)) {
      stream.pause();
      up.once("drain", () => stream.resume());
    }
  });
  stream.on("end", () => up.end());
}

/**
 * The protocols a TLS ClientHello offers by ALPN, read from the first record
 * a client sends; [] when it offers none, null when the bytes are not a
 * whole ClientHello (the caller then treats the connection as it always did).
 */
export function offeredAlpn(buf: Buffer): string[] | null {
  try {
    if (buf.length < 5 || buf[0] !== 0x16) return null;
    const recLen = buf.readUInt16BE(3);
    if (buf.length < 5 + recLen) return null;
    let i = 5;
    if (buf[i] !== 0x01) return null; // ClientHello
    const hsLen = buf.readUIntBE(i + 1, 3);
    const end = Math.min(5 + recLen, i + 4 + hsLen);
    i += 4 + 2 + 32; // type+len, version, random
    i += 1 + buf[i]!; // session id
    i += 2 + buf.readUInt16BE(i); // cipher suites
    i += 1 + buf[i]!; // compression methods
    if (i + 2 > end) return [];
    const extEnd = Math.min(end, i + 2 + buf.readUInt16BE(i));
    i += 2;
    while (i + 4 <= extEnd) {
      const type = buf.readUInt16BE(i);
      const len = buf.readUInt16BE(i + 2);
      i += 4;
      if (type === 0x0010) {
        const out: string[] = [];
        let j = i + 2;
        const listEnd = Math.min(i + len, i + 2 + buf.readUInt16BE(i));
        while (j < listEnd) {
          const n = buf[j]!;
          out.push(buf.subarray(j + 1, j + 1 + n).toString("latin1"));
          j += 1 + n;
        }
        return out;
      }
      i += len;
    }
    return [];
  } catch {
    return null;
  }
}

/** The first TLS record of a connection, read and put back: what the
 *  client's ClientHello offers, or null when it did not come whole in time. */
export function peekClientHello(socket: import("node:net").Socket, timeoutMs = 10_000): Promise<string[] | null> {
  return new Promise((resolve) => {
    // A ClientHello may span several handshake records: read record by
    // record as bytes come, each byte copied a bounded number of times
    // (Codex r9: rescanning from byte zero on every read was quadratic),
    // and every byte received put back for TLS at the end.
    const MAX_HELLO = 64 * 1024;
    const MAX_RECORDS = 32;
    const received: Buffer[] = [];
    let total = 0;
    // The bytes not yet read as a whole record.
    let rest: Buffer[] = [];
    let restLen = 0;
    const frags: Buffer[] = [];
    let have = 0;
    let need = -1;
    let records = 0;
    let version: [number, number] | null = null;
    const take = (n: number): Buffer => {
      const all = rest.length === 1 ? rest[0]! : Buffer.concat(rest, restLen);
      rest = all.length > n ? [all.subarray(n)] : [];
      restLen = all.length - n;
      return all.subarray(0, n);
    };
    const peekHead = (): Buffer => {
      if (rest[0]!.length >= 5) return rest[0]!.subarray(0, 5);
      const all = Buffer.concat(rest, restLen);
      rest = [all];
      return all.subarray(0, 5);
    };
    /** null: not a ClientHello; "more": wait; else the hello as one record. */
    const step = (): Buffer | null | "more" => {
      while (restLen >= 5) {
        const h = peekHead();
        if (h[0] !== 0x16) return null;
        version ??= [h[1]!, h[2]!];
        const len = h.readUInt16BE(3);
        if (restLen < 5 + len) return "more";
        if (++records > MAX_RECORDS) return null;
        const frag = Buffer.from(take(5 + len).subarray(5));
        frags.push(frag);
        have += frag.length;
        if (need < 0 && have >= 4) {
          const first = frags.length === 1 ? frags[0]! : Buffer.concat(frags, have);
          need = 4 + first.readUIntBE(1, 3);
        }
        if (need >= 0 && have >= need) {
          if (need > 0xffff) return null;
          const body = Buffer.concat(frags, have).subarray(0, need);
          const head = Buffer.from([0x16, version[0], version[1], 0, 0]);
          head.writeUInt16BE(body.length, 3);
          return Buffer.concat([head, body]);
        }
      }
      return "more";
    };
    const finish = (v: string[] | null) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.pause();
      if (total) socket.unshift(received.length === 1 ? received[0]! : Buffer.concat(received, total));
      resolve(v);
    };
    const onData = (chunk: Buffer) => {
      received.push(chunk);
      total += chunk.length;
      if (received[0]![0] !== 0x16) return finish(null);
      if (total > MAX_HELLO) return finish(null);
      rest.push(chunk);
      restLen += chunk.length;
      // Wait for every record of the ClientHello (a split header too).
      const got = step();
      if (got === "more") return;
      return finish(got ? offeredAlpn(got) : null);
    };
    const onEnd = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref();
    socket.on("data", onData);
    socket.once("end", onEnd);
  });
}
