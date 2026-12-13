// secret.before and network.before at the egress proxy (five-parts plan,
// 13 Dec 2026): the runner puts the agent's hooks on its lease as code; the
// proxy asks them in core's engine — network.before once per site a lease
// reaches, secret.before once per (secret, site, method), handed the
// secret's name and never its value — and refuses with the hook's words.
//
//   node --test tests/egress-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { egressHooks, leaseOpensAt, startEgressProxy, stopEgressProxy } from "../src/egress-proxy.ts";
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";
import type { LeaseHooks } from "../../foldrun-core/src/platform-hooks.ts";

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";

function fakeUpstream() {
  const seen: { method: string; path: string; auth: string | null }[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization ?? null });
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    });
  });
  return new Promise<{ host: string; port: number; seen: typeof seen; close: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ host: `127.0.0.1:${port}`, port, seen, close: () => server.close() });
    });
  });
}

const context: LeaseHooks["context"] = { account: "acme", project: "desk", run_id: "run-h", agent: "writer", target: { kind: "flow", name: "publish" }, test: false };
const lines = (l: Awaited<ReturnType<NonNullable<Awaited<ReturnType<typeof egressHooks.lease>>>["drainLog"]>>) =>
  l.flatMap((x) => (typeof x !== "string" && "hook" in x ? [`${x.hook.hook} ${x.hook.event} ${x.hook.did}${x.hook.reason ? ` ${x.hook.reason}` : ""}`] : []));

async function withProxy(body: () => Promise<void>) {
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  try {
    await body();
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
  }
}

test("a guarded lease opens only with hooks the proxy can read; an older purpose is untouched", () => {
  const hooks: LeaseHooks = { context, network: [{ name: "n", code: "export default () => ({})", timeoutSec: 1 }] };
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "guarded", hooks } }, "e"), true);
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "guarded", hooks, runAllow: ["a.example.com"] } }, "forward"), true);
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "guarded" } }, "e"), false, "guarded with nothing to ask is a lease someone tampered with");
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "guarded", hooks: { context, network: [{ name: "n" }] } as unknown as LeaseHooks } }, "e"), false);
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "guarded", hooks, runAllow: "x" as unknown as string[] } }, "e"), false);
  assert.equal(leaseOpensAt({ grant: { secrets: {}, purpose: "run-hosts", runAllow: [] } }, "e"), true);
});

test("secret.before: asked once per secret, site and method with the name, never the value; a refusal is the hook's words", async () => {
  const up = await fakeUpstream();
  try {
    await withProxy(async () => {
      const hooks: LeaseHooks = {
        context,
        secret: [{ name: "read-only", timeoutSec: 1, code: "export default (s) => s.method === 'GET' ? { note: 'read of ' + s.secret + ' on ' + s.host + s.path + ' by ' + s.agent + (JSON.stringify(s).includes('sk_live') ? ' SAW THE VALUE' : '') } : { refuse: s.secret + ' is read-only here' }" }],
      };
      const grant: EgressGrant = { secrets: { CRM_KEY: { value: "sk_live_999", hosts: [up.host] } }, purpose: "guarded", hooks };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-h", grant }))!;
      const get1 = await fetch(`${lease.url}/http://${up.host}/contacts?key=1`, { headers: { authorization: "Bearer ${CRM_KEY}" } });
      assert.equal(get1.status, 200);
      const get2 = await fetch(`${lease.url}/http://${up.host}/contacts/2`, { headers: { authorization: "Bearer ${CRM_KEY}" } });
      assert.equal(get2.status, 200);
      const post = await fetch(`${lease.url}/http://${up.host}/contacts`, { method: "POST", body: "{}", headers: { authorization: "Bearer ${CRM_KEY}" } });
      assert.equal(post.status, 403);
      assert.match(await post.text(), /refused by hook read-only: CRM_KEY is read-only here/);
      const post2 = await fetch(`${lease.url}/http://${up.host}/other`, { method: "POST", body: "{}", headers: { authorization: "Bearer ${CRM_KEY}" } });
      assert.equal(post2.status, 403, "the answer holds for the lease");
      assert.deepEqual(up.seen.map((x) => [x.method, x.auth]), [["GET", "Bearer sk_live_999"], ["GET", "Bearer sk_live_999"]], "the refused POSTs never left");
      const plain = await fetch(`${lease.url}/http://${up.host}/public`, { method: "POST", body: "{}" });
      assert.equal(plain.status, 200, "a request that fills no secret is not secret.before's");
      assert.deepEqual(lines(await lease.drainLog()), [
        "read-only secret.before note read of CRM_KEY on 127.0.0.1/contacts by writer",
        "read-only secret.before deny CRM_KEY is read-only here",
      ], "once per question, the first request's path without its query");
      await lease.release();
    });
  } finally {
    up.close();
  }
});

test("network.before: once per site, on the secret's own site too; a failing hook refuses (fail closed)", async () => {
  const up = await fakeUpstream();
  try {
    await withProxy(async () => {
      const hooks: LeaseHooks = {
        context,
        network: [{ name: "sites", timeoutSec: 1, code: "export default (n) => n.host.startsWith('127.0.0.1') ? { note: 'ok ' + n.host + ' ' + n.port } : { refuse: 'only the local test site' }" }],
      };
      const grant: EgressGrant = { secrets: {}, network: { level: "open", hosts: [] }, purpose: "guarded", hooks };
      const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-n", grant }))!;
      assert.equal((await fetch(`${lease.url}/http://${up.host}/a`)).status, 200);
      assert.equal((await fetch(`${lease.url}/http://${up.host}/b`)).status, 200);
      const off = await fetch(`${lease.url}/http://localhost:${up.port}/c`);
      assert.equal(off.status, 403);
      assert.match(await off.text(), /refused by hook sites: only the local test site/);
      assert.deepEqual(lines(await lease.drainLog()), [`sites network.before note ok 127.0.0.1 ${up.port}`, "sites network.before deny only the local test site"]);
      await lease.release();

      const broken: LeaseHooks = { context, network: [{ name: "bug", timeoutSec: 1, code: "export default () => { throw new Error('oops') }" }] };
      const l2 = (await egressHooks.lease({ tenant: "acme", runId: "run-n2", grant: { secrets: {}, network: { level: "open", hosts: [] }, purpose: "guarded", hooks: broken } }))!;
      const r = await fetch(`${l2.url}/http://${up.host}/a`);
      assert.equal(r.status, 403);
      assert.match(await r.text(), /the network\.before hook bug failed .*oops/);
      await l2.release();

      const unread: LeaseHooks = { context, broken: "no hook named gone in hooks/ or the library" };
      const l3 = (await egressHooks.lease({ tenant: "acme", runId: "run-n3", grant: { secrets: {}, network: { level: "open", hosts: [] }, purpose: "guarded", hooks: unread } }))!;
      const r3 = await fetch(`${l3.url}/http://${up.host}/a`);
      assert.equal(r3.status, 403);
      assert.match(await r3.text(), /hooks could not be read \(no hook named gone/);
      await l3.release();
      assert.equal(up.seen.length, 2, "nothing refused reached the site");
    });
  } finally {
    up.close();
  }
});
