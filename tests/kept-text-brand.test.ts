// Text the platform keeps, in the organization's own brand (28 Dec 2026). An
// answer at an API door is said in its host's brand; a run's record, a
// trigger's history, a connection's last error and a step's trail are written
// with no request to ask, and were kept in foldrun's words: a CloudAgent
// customer read `foldrun billing plan pro` on the run's page.
//
//   node --test tests/kept-text-brand.test.ts

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-kept-text-"));
process.env.FOLDRUN_DATA = ROOT;
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_CLOUDAGENT_HOSTS;
process.env.FOLDRUN_SECRET_KEY ??= "kept-text-test-key";
process.env.FOLDRUN_RUN_ISOLATION = "container";
process.env.FOLDRUN_WORKER_CONCURRENCY = "1";
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const { setNewTeamBrand } = await import("../src/team-brand.ts");
const { billing } = await import("../src/billing.ts");
const { SUBSCRIPTION_REQUIRED_MESSAGE, setEntitlementForTests } = await import("../src/entitlement.ts");
const { readRun } = await import("../../foldrun-core/src/store.ts");

/** foldrun as a word a person reads: not inside a protocol name. */
const SAYS_FOLDRUN = /(?<![\w.\-/@$"])foldrun(?![\w\-/@"]|\.\w)/i;
const TEAMS = { "iran-co": /active CloudAgent subscription.*`cloudagent billing plan pro`/, "world-co": /active foldrun subscription.*`foldrun billing plan pro`/ };
await setNewTeamBrand("iran-co", "cloudagent");
for (const t of Object.keys(TEAMS)) {
  const dir = path.join(ROOT, t, "workspaces/desk");
  fs.mkdirSync(path.join(dir, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(dir, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");
}

test("a run refused when its turn comes: its result names the organization's brand", async () => {
  const { enqueueFlowRun, startWorker, stopWorkerForTests } = await import("../src/queue.ts");
  const step = { agent: "writer", instruction: "draft it", group: 1, optional: false };
  const runs: [string, string][] = [];
  for (const t of Object.keys(TEAMS)) runs.push([t, (await enqueueFlowRun(t, "desk", [step], "nightly")).id]);
  // The subscription ends while they wait.
  const b = billing();
  const enabled = b.enabled;
  b.enabled = () => true;
  setEntitlementForTests(() => ({ kind: "none" }));
  startWorker();
  try {
    for (const [t, id] of runs) {
      let rec = readRun(t, "desk", id);
      for (let i = 0; i < 100 && rec?.status === "queued"; i++) {
        await new Promise((r) => setTimeout(r, 100));
        rec = readRun(t, "desk", id);
      }
      assert.equal(rec?.status, "failed", t);
      assert.match(String(rec?.steps[0]?.result), /^not started: /);
      assert.match(String(rec?.steps[0]?.result), TEAMS[t as keyof typeof TEAMS]);
      if (t === "iran-co") assert.doesNotMatch(String(rec?.steps[0]?.result), SAYS_FOLDRUN);
    }
  } finally {
    stopWorkerForTests();
    setEntitlementForTests(null);
    b.enabled = enabled;
  }
});

test("a run refused as it is made: what asked keeps the refusal (an eval's case does), so it is in the organization's brand", async () => {
  const { enqueueFlowRun } = await import("../src/queue.ts");
  const { runEval, listEvals } = await import("../../foldrun-core/src/evals.ts");
  await import("../src/index.ts").then((m) => (m as { ensurePlatform?: () => void }).ensurePlatform?.());
  const b = billing();
  const enabled = b.enabled;
  b.enabled = () => true;
  setEntitlementForTests(() => ({ kind: "none" }));
  try {
    for (const [t, said] of Object.entries(TEAMS)) {
      await assert.rejects(enqueueFlowRun(t, "desk", [{ agent: "writer", instruction: "x", group: 1, optional: false }], "nightly"), said);
      const dir = path.join(ROOT, t, "workspaces/desk/evals");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "voice.md"), "---\nagent: writer\n---\n\n## a case\n\nWrite a line.\n\n- contains: a\n");
      const info = listEvals(t, "desk").find((e) => e.name === "voice")!;
      assert.match(String((await runEval(t, "desk", info)).cases[0]?.error), said);
    }
  } finally {
    setEntitlementForTests(null);
    b.enabled = enabled;
  }
});

test("a start that failed: the trigger's history says it in the organization's brand; a hook's reason keeps the customer's words", async () => {
  const { rollbackTrigger } = await import("../src/trigger-gate.ts");
  const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
  const flow = { name: "nightly", trigger: "schedule", steps: [] } as never;
  for (const [t, said] of Object.entries(TEAMS)) {
    await rollbackTrigger(t, "desk", flow, { reason: SUBSCRIPTION_REQUIRED_MESSAGE, code: "subscription_required" });
    assert.match(String(readTriggerEvents(t, "desk")[0]?.detail), said);
  }
  const own = "refused by the run.before hook gate: not on the foldrun list — nothing was started";
  await rollbackTrigger("iran-co", "desk", flow, { reason: own, code: "start_refused" });
  assert.ok(readTriggerEvents("iran-co", "desk").some((e) => e.detail === own));
});

test("a kept connection closed for want of money: its last error is in the organization's brand", async () => {
  const { socketFundsForTests } = await import("../src/socket-triggers.ts");
  const b = billing();
  const was = b.assertFunds;
  b.assertFunds = async () => {
    throw new Error("out of credits — top up with `foldrun billing top-up <usd>`");
  };
  try {
    assert.equal(await socketFundsForTests("iran-co"), "out of credits — top up with `cloudagent billing top-up <usd>`");
    assert.equal(await socketFundsForTests("world-co"), "out of credits — top up with `foldrun billing top-up <usd>`");
  } finally {
    b.assertFunds = was;
  }
});

test("a model call the proxy refuses a step: the answer, and the step's trail, in the organization's brand", async () => {
  const { egressHooks, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  try {
    for (const [tenant, name] of [["iran-co", "CloudAgent"], ["world-co", "foldrun"]] as const) {
      const lease = (await egressHooks.lease({ tenant, runId: `run-${tenant}`, grant: { secrets: { MODEL: { value: "", hosts: ["api.anthropic.com"], supply: { provider: "anthropic", via: "login" } } }, network: { level: "none", hosts: [] } } }))!;
      const token = decodeURIComponent(new URL(lease.proxy!).password);
      const text = await new Promise<string>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: proxy.port, method: "GET", path: `/e/${token}/https://api.anthropic.com/v1/other`, headers: { "x-api-key": "${MODEL}" } }, (res) => {
          let out = "";
          res.on("data", (d) => (out += d));
          res.on("end", () => resolve(out));
        });
        req.on("error", reject);
        req.end();
      });
      assert.match(text, new RegExp(`egress: ${name}'s models serve POST /v1/messages`));
      const trail = JSON.stringify(await lease.drainLog!());
      assert.ok(trail.includes(`refused: ${name}'s models serve`), trail);
      await lease.release();
    }
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
  }
});

test("a step's call at foldrun's door: the refusal its result keeps names the organization's brand, with no brand's host to ask", async () => {
  const door = await import("../src/gateway-door.ts");
  const srv = http.createServer((req, res) => {
    const tenant = String(req.headers["x-team"]);
    void door.serveModelCall(req, res, { tenant, keyId: `runs:${tenant}`, grant: { capUsd: null, dailyUsd: null, credential: "account" } }, {
      method: "POST", pathname: "/v1/messages", search: "", customer: null, isGone: () => false,
      meterAs: { tenant, kind: "run", runId: "r1", step: 0 }, fromLease: { provider: "anthropic", test: false, secondModel: null },
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const said = async (tenant: string) => {
      const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-team": tenant }, body: JSON.stringify({ model: "claude-nobody-sells", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) });
      return ((await res.json()) as { error: { message: string } }).error.message;
    };
    assert.match(await said("world-co"), SAYS_FOLDRUN);
    const ca = await said("iran-co");
    assert.match(ca, /CloudAgent/);
    assert.doesNotMatch(ca, SAYS_FOLDRUN);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("a batch's stored answer names its organization's brand, whatever host sent it and with no CloudAgent host set", async () => {
  const door = await import("../src/gateway-door.ts");
  const revoked = (tenant: string, id: string) => ({ id, hash: id, prefix: "mda_x", label: "x", tenant, createdAt: new Date().toISOString(), revokedAt: new Date().toISOString(), role: "viewer", workspaces: null, purpose: "gateway", gateway: { capUsd: 5, dailyUsd: null } }) as never;
  door.setGatewayKeyLookupForTests(async () => null);
  door.setGatewayBatchKeyLookupForTests(async (tenant, id) => revoked(tenant, id));
  const said = async (tenant: string, host: string) => {
    const r = await door.runBatchMessage({
      tenant, key_id: `key-${tenant}`, params: { model: "claude-x", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }, headers: { host }, customer: null, search: null,
      batch_id: "batch", custom_id: "item", attempt: "attempt", attempts: 1, busyRetries: 0, continuation: null, api_version: null,
    } as never, new AbortController().signal);
    assert.equal(r.status, 401);
    return (r.body as { error: { message: string } }).error.message;
  };
  try {
    for (const hosts of [undefined, "api.cloudagent.example"]) {
      if (hosts) process.env.FOLDRUN_CLOUDAGENT_HOSTS = hosts;
      else delete process.env.FOLDRUN_CLOUDAGENT_HOSTS;
      for (const host of ["api.foldrun.example", "api.cloudagent.example"]) {
        const where = `hosts ${hosts ?? "unset"}, sent to ${host}`;
        assert.match(await said("iran-co", host), /`cloudagent login`/, where);
        assert.match(await said("world-co", host), /`foldrun login`/, where);
      }
    }
  } finally {
    delete process.env.FOLDRUN_CLOUDAGENT_HOSTS;
    door.setGatewayBatchKeyLookupForTests(null);
    door.setGatewayKeyLookupForTests(null);
  }
});
