// No bare fetch() to a URL a tenant chose (FOL-85). This code runs on the web
// and worker tiers, which reach the cluster's services and their own loopback,
// so a tenant's URL goes through fetchPublic (ssrf.ts) — or core's
// fetchUntrusted, which is fetchPublic here — and is refused inward, checked
// at every redirect hop, and read to a limit. A bare fetch() skips all of it.
//
// So every raw request in src/ is counted, per file, against the list below.
// A new one fails here until it goes through fetchPublic or is added with the
// reason its URL is not the tenant's. A count that drops fails too, so the
// list never outlives what it excuses.
//
//   node --test tests/raw-fetch-scan.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { isPrivate } from "./billing-boundary-lists.ts";

const SRC = path.join(import.meta.dirname, "..", "src");

/** A call, not a method of something else (`hop_.fetch(`), nor a longer
 *  name (`fetchPublic(`). Raw sockets count too (net/tls/http2 connect, a
 *  WebSocket): a tenant's host:port that skips fetch still has to meet the
 *  guard (C-3 audit, 9 Dec). */
const RAW = /(^|[^.\w$])(fetch|undiciFetch)\(|\bhttps?\.(request|get)\(|\b(net|tls)\.connect\(|\bhttp2\.connect\(|new WebSocket\(/g;

const ALLOWED: Record<string, { count: number; why: string }> = {
  "prompt-guard.ts": { count: 1, why: "the prompt checker, FOLDRUN_PROMPT_GUARD_URL: operator env, an in-cluster service (1 Jan 2027); nothing of the caller's names it" },
  "sms.ts": { count: 2, why: "Melipayamak and Twilio, fixed hosts (the account's own credentials, not an address it chose)" },
  "code-jobs.ts": { count: 1, why: "postCodeCall: the one call to a code job's own pod, at the address the worker's kubectl wait gave it (FOL-303), never a tenant's URL" },
  "browse-service.mjs": { count: 2, why: "the browse relay (C4): plain HTTP, and the CONNECT tunnel's socket, to the egress proxy only, FOLDRUN_BROWSE_EGRESS from the pod spec; the tenant's URL is the proxy's request line, which the forward door holds to the lease" },
  "vendor-egress.ts": { count: 1, why: "the vendor door's default connect: net.connect to an address the same file resolved and checked with isPrivateAddress (every answer) — never to a name; the vendor host itself is on the vendor's list" },
  "ssrf.ts": { count: 9, why: "the guard itself: one hop on its public-only (or client-certificate) dispatcher, plain fetch only when FOLDRUN_EGRESS_ALLOW_PRIVATE=1 (or, counted for a traffic receipt, undici's fetch on a plain agent, under that same setting) — or, for a request carrying a site-bound secret, on the bound dispatcher that refuses this machine (fix-secret-binding-3) — and upgradePublic — a WebSocket handshake on the same lookup guard; the raw sockets (connectPublic's net.connect, http2Public's tls.connect and http2.connect) take the same lookup guard and IP-literal check" },
  "gallery.ts": { count: 29, why: "the gallery's web tools, as text: scripts written into a workspace and run inside a step's sandbox (the 23rd is browse-remote.mjs's call to its own door on the egress proxy); the 24th is the docs tool's call to Context7, also in the sandbox; the 25th is prose in the cloudhost-deploy skill (`fetch(request, env, ctx)` handlers); the 26th is browse.mjs's live session reading its own Chrome's tab list (/json/list on 127.0.0.1, the DevTools address it wrote into live.json itself); the 27th is live-controller.mjs posting to the step's egress live endpoint; the 28th is live-input.mjs calling the step’s own live-control door; the 29th reads Playwright /json at the assigned browser pod with redirects disabled" },
  "search-door.ts": { count: 1, why: "the account's own search pod, an in-cluster address the door computes from the lease's tenant (search-k8s.ts searchUrl) — nothing of the caller's names it; no redirect is followed" },
  "egress-proxy.ts": { count: 2, why: "the /browse door (FOL-128 phase 2): to the step's own browse pod, whose host is a function of the lease (browse-door.ts browseTarget), never of the request; and the CONNECT tunnel's net.connect, behind an IP-literal check and guardedLookup unless the install allows private egress (tests/ssrf-matrix.test.ts holds every spelling to it)" },
  "status.ts": { count: 2, why: "FOLDRUN_STATUS_WEB_URL and FOLDRUN_PUBLIC_URL, operator env" },
  "stripe-api.ts": { count: 1, why: "Stripe, a fixed host (api.stripe.com)" },
  "bedrock.ts": { count: 2, why: "fixed Ohio Bedrock control plane without redirects and the pod identity agent's credentials for the gateway's own AWS role (Bedrock, 10 Dec 2026): a link-local or loopback agent address only (podIdentity checks it), redirects refused" },
  "codex-logins.ts": { count: 1, why: "the operator's Codex logins (FOL-549, hosted only): fixed hosts (auth.openai.com's token refresh, chatgpt.com's models list), redirects refused — the default of the test seam CodexDeps.fetch" },
  "run-events.ts": { count: 1, why: "the ops trace to OUR collector: FOLDRUN_OPS_OTLP_URL, operator env (the cluster's Alloy), redirects refused — never an account's telemetry: endpoint, which goes through fetchPublic (otel-export.ts)" },
  "browse-jobs.ts": { count: 1, why: "postCall: the one POST /call to a browse job's own pod, at the in-cluster address browseTarget computes from the job's lease (browse-door.ts) — nothing of the caller's names it, no redirect is followed" },
  "transcribe.ts": { count: 2, why: "the /talk Whisper pods: FOLDRUN_TRANSCRIBE_URL and FOLDRUN_TRANSCRIBE_FA_URL, operator env (in-cluster services only the gateway reaches), redirects refused; the second is the same default in the test seam setFetch()" },
  "tool-pod.ts": { count: 2, why: "the /health check of an account's own parser pod: a URL built from the account's DNS label and the run namespace (extractPodUrl), never a tenant's, redirects refused; the second is the same default in the test seam setToolFetchForTests()" },
  "extract.ts": { count: 2, why: "the text extraction parser pod: FOLDRUN_EXTRACT_URL, operator env (an in-cluster service that holds no credentials), redirects refused; the second is the same default in the test seam setExtractFetchForTests()" },
  "admin-shared/access-jwt.ts": { count: 1, why: "Cloudflare Access's signing keys: https://<FOLDRUN_CONSOLE_ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs, operator env (hosted only)" },
};

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|mjs|js)$/.test(e.name) ? [p] : [];
  });
}

function rawCalls(file: string): number {
  let n = 0;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue; // prose about fetch(), not a call
    n += [...line.matchAll(RAW)].length;
  }
  return n;
}

test("every raw fetch in src/ is one the list explains — a tenant's URL goes through fetchPublic", () => {
  const found: Record<string, number> = {};
  for (const file of sources(SRC)) {
    const n = rawCalls(file);
    if (n) found[path.relative(SRC, file)] = n;
  }
  for (const [file, n] of Object.entries(found)) {
    assert.ok(ALLOWED[file], `${file}: ${n} raw fetch() — use fetchPublic (ssrf.ts), or add it to ALLOWED with why its URL is not a tenant's`);
    assert.equal(n, ALLOWED[file].count, `${file}: ${n} raw fetch() where ${ALLOWED[file].count} are explained — ${ALLOWED[file].why}`);
  }
  for (const file of Object.keys(ALLOWED)) {
    // A billing module is absent from a checkout without billing; its entry
    // still holds where it is present (billing-boundary-lists.ts).
    if (!fs.existsSync(path.join(SRC, file)) && isPrivate(file.replace(/\.ts$/, ""))) continue;
    assert.ok(found[file], `${file} is in ALLOWED but has no raw fetch() any more — take it out`);
  }
});

test("the scan sees a call and ignores a method or a longer name", () => {
  const count = (s: string) => [...s.matchAll(RAW)].length;
  assert.equal(count("const r = await fetch(url)"), 1);
  assert.equal(count("return (await undiciFetch(url, init))"), 1);
  assert.equal(count("http.get(u)"), 1);
  assert.equal(count("net.connect(p, h); tls.connect(o); http2.connect(u); new WebSocket(u)"), 4);
  assert.equal(count("hop_.fetch(u); await fetchPublic(u); platform.fetchUntrusted(u)"), 0);
});
