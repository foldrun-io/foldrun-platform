// A flow that has never worked: not started without its secrets, switched
// off after the same failure three times, and its owner mailed when no
// notify: would tell anyone. A flow that completed once is as it was.
//
//   node --test tests/first-runs.test.ts

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-first-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_SECRET_KEY ??= "first-runs-test-key";
process.env.FOLDRUN_RESEND_API_KEY = "re_platform";
process.env.FOLDRUN_PUBLIC_URL = "https://dash.example.test";
delete process.env.FOLDRUN_DATABASE_URL;

await import("../src/index.ts");
const { readFlow, writeRun } = await import("../../foldrun-core/src/store.ts");
const { setSecret } = await import("../../foldrun-core/src/secrets.ts");
const { flowSecretsReader } = await import("../../foldrun-core/src/runner.ts");
const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
const { admitTrigger, quarantineReason, resetTriggerState } = await import("../src/trigger-gate.ts");
const { noteFlowRunEnd, flowMailText } = await import("../src/failure-mail.ts");
const { normalError } = await import("../src/flow-proof.ts");
const { setPreference } = await import("../src/email-preferences.ts");
const { setNewTeamBrand } = await import("../src/team-brand.ts");
type RunRecord = import("../../foldrun-core/src/store.ts").RunRecord;

let T = "";
let n = 0;
let mails: { to: string; subject: string; text: string; from: string }[] = [];
const realFetch = globalThis.fetch;
const dir = () => path.join(root, T, "workspaces/desk");
const put = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir(), rel)), { recursive: true });
  fs.writeFileSync(path.join(dir(), rel), body);
};
const FLOW = "---\nname: digest\ntrigger: schedule\nschedule: \"0 9 * * *\"\nowner: maker@example.test\n---\n\n1. [[reader]] — read\n";
const theFlow = () => readFlow(T, "desk", "digest")!;

beforeEach(async () => {
  T = `first-${++n}`;
  mails = [];
  await resetTriggerState();
  put("AGENTS.md", "---\nname: desk\n---\n");
  put("flows/digest.md", FLOW);
  put("agents/reader/agent.md", "---\nname: reader\n---\nRead.\n");
  globalThis.fetch = (async (_u: string, init?: RequestInit) => {
    mails.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

let clock = Date.now() - 3600_000;
function ran(status: "completed" | "failed", error = "script: exit 1", more: Partial<RunRecord> = {}): RunRecord {
  const at = new Date((clock += 1000)).toISOString();
  const run = {
    id: `run-${clock.toString(36)}-x`, flow: "digest", status, startedAt: at, finishedAt: at,
    steps: [{ agent: "reader", status, events: status === "failed" ? [{ t: at, type: "error", text: error }] : [] }],
    ...more,
  } as unknown as RunRecord;
  writeRun(T, "desk", run);
  return run;
}
const end = async (run: RunRecord) => { await noteFlowRunEnd(T, "desk", run); return run; };
const settled = () => new Promise((r) => setTimeout(r, 60));

// ------------------------------------------------------------ secrets

const needs = () => {
  put("agents/reader/agent.md", "---\nname: reader\nsecrets: [BOT_TOKEN]\ntools: [sheet]\n---\nRead.\n");
  put("tools/sheet/tool.md", "---\nname: sheet\ndescription: reads\nrun: node run.mjs\nsecrets: [SHEET_URL]\n---\n");
  put("tools/sheet/run.mjs", "");
};

test("an unproven flow is not started without its secrets, is told once per set of names, and starts when they are set", async () => {
  needs();
  assert.deepEqual(flowSecretsReader(T, "desk")(theFlow()), { needed: ["BOT_TOKEN", "SHEET_URL"], missing: ["BOT_TOKEN", "SHEET_URL"] });
  for (let i = 0; i < 3; i++) {
    const a = await admitTrigger(T, "desk", theFlow());
    assert.ok(!a.admit);
    assert.equal(a.reason, "missing-secrets");
    assert.doesNotMatch(a.detail, /BOT_TOKEN|SHEET_URL/, "a webhook's sender is not told the names");
  }
  await settled();
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /BOT_TOKEN[\s\S]*SHEET_URL/);
  assert.match(mails[0].text, /https:\/\/dash\.example\.test\/dashboard\/desk\/settings\?tab=secrets/);
  const log = readTriggerEvents(T, "desk").filter((e) => e.outcome === "missing-secrets");
  assert.equal(log.length, 3);
  assert.match(log[0].detail ?? "", /BOT_TOKEN, SHEET_URL/);

  setSecret(T, "BOT_TOKEN", "v-bot", "desk");
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, false);
  await settled();
  assert.equal(mails.length, 2, "a new state is told");
  setSecret(T, "SHEET_URL", "https://sheet.example.test"); // the organization's counts too
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, true);
});

test("a proven flow with a missing secret still starts, also after its good run is gone", async () => {
  needs();
  const good = await end(ran("completed", "", { startedBy: "ana@example.test" }));
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, true);
  fs.rmSync(path.join(dir(), "runs", `${good.id}.json`));
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, true);
});

test("a vault or an agent that cannot be read starts the flow", async () => {
  needs();
  fs.writeFileSync(path.join(dir(), "secrets.json"), "{ not json");
  assert.equal(flowSecretsReader(T, "desk")(theFlow()), null);
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, true);
  fs.rmSync(path.join(dir(), "secrets.json"));
  fs.rmSync(path.join(dir(), "agents/reader/agent.md"));
  fs.mkdirSync(path.join(dir(), "agents/reader/agent.md")); // EISDIR
  assert.equal(flowSecretsReader(T, "desk")(theFlow()), null);
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, true);
});

test("keys the platform supplies never count: a web provider's, a gallery tool's, the model's", () => {
  put("agents/reader/agent.md", "---\nname: reader\nsecrets: [BRAVE_SEARCH_API_KEY, ANTHROPIC_API_KEY]\ntools: [web, docs]\n---\nRead.\n");
  assert.deepEqual(flowSecretsReader(T, "desk")(theFlow()), { needed: [], missing: [] });
});

test("a subflow's agents and a rescue agent are asked too; an agent that is not there is not", () => {
  put("flows/inner.md", "---\nname: inner\ntrigger: manual\n---\n\n1. [[deep]] — go\n2. [[flow:digest]] — loop\n");
  put("flows/digest.md", FLOW.replace("1. [[reader]] — read\n", "1. [[reader]] — read\n   on-fail: [[fixer]]\n2. [[flow:inner]] — go\n3. [[ghost]] — boo\n"));
  put("agents/deep/agent.md", "---\nname: deep\nsecrets: [DEEP_KEY]\n---\nx\n");
  put("agents/fixer/agent.md", "---\nname: fixer\nsecrets: [FIX_KEY]\n---\nx\n");
  assert.deepEqual(flowSecretsReader(T, "desk")(theFlow())?.missing, ["DEEP_KEY", "FIX_KEY"]);
});

// ------------------------------------------------------------ switched off

test("three same automatic failures in a row switch an unproven flow off; a completed run brings it back", async () => {
  ran("failed", "ENOENT: open '/tmp/a81/x.json' at 10:01, run-abc1-x");
  ran("failed", "ENOENT: open '/tmp/b72/y.json' at 11:02, run-abd2-y");
  assert.equal(quarantineReason(T, "desk", theFlow()), null);
  ran("failed", "a person tried", { startedBy: "ana@example.test" });
  ran("failed", "ENOENT: open '/tmp/c63/z.json' at 12:03, run-abe3-z");
  assert.match(quarantineReason(T, "desk", theFlow()) ?? "", /never completed/);
  assert.equal(((await admitTrigger(T, "desk", theFlow())) as { reason?: string }).reason, "quarantined");
  await end(ran("completed", "", { startedBy: "ana@example.test" }));
  assert.equal((await admitTrigger(T, "desk", theFlow())).admit, true);
});

test("not switched off: another error between, a proven flow, disable_after:, the platform's own fault", async () => {
  ran("failed", "one thing"); ran("failed", "one thing"); ran("failed", "another"); ran("failed", "one thing");
  assert.equal(quarantineReason(T, "desk", theFlow()), null);
  ran("failed", "one thing");
  put("flows/digest.md", FLOW.replace("owner:", "disable_after: 5\nowner:"));
  ran("failed", "one thing");
  assert.match(quarantineReason(T, "desk", theFlow()) ?? "", /^disable_after: 5/, "its own rule, at its own count");
  put("flows/digest.md", FLOW.replace("owner:", "disable_after: 9\nowner:"));
  assert.equal(quarantineReason(T, "desk", theFlow()), null);

  T = `${T}-proven`;
  put("flows/digest.md", FLOW);
  await end(ran("completed"));
  for (let i = 0; i < 5; i++) ran("failed", "one thing");
  assert.equal(quarantineReason(T, "desk", theFlow()), null);

  T = `${T}-ours`;
  put("flows/digest.md", FLOW);
  for (let i = 0; i < 4; i++) ran("failed", "sandbox ended: pod gone");
  assert.equal(quarantineReason(T, "desk", theFlow()), null);
});

test("an error is compared without its ids, temp paths and numbers", () => {
  assert.equal(normalError("Run-9f8a at /private/var/folders/zz/T/x1 took 31s 0a1b2c3d4e"), normalError("run-77bc at /tmp/other took 9s ffee00112233"));
  assert.notEqual(normalError("no such column Word"), normalError("no such column Website"));
});

// ------------------------------------------------------------ mail

test("the owner is mailed at the first automatic failure, once, then when it is switched off, and again after it worked", async () => {
  const first = await end(ran("failed", "token xoxb-SECRET refused"));
  await end(first); // a second worker, or reconcile
  await end(ran("failed", "token xoxb-SECRET refused"));
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "maker@example.test");
  assert.match(mails[0].text, /Step: reader/);
  assert.match(mails[0].text, new RegExp(`https://dash\\.example\\.test/dashboard/desk/runs/${first.id}`));
  assert.doesNotMatch(mails[0].text + mails[0].subject, /xoxb/);
  await end(ran("failed", "token xoxb-SECRET refused"));
  assert.equal(mails.length, 2);
  assert.match(mails[1].subject, /switched off/);
  await admitTrigger(T, "desk", theFlow());
  await settled();
  assert.equal(mails.length, 2, "the gate does not say it again");
  await end(ran("completed"));
  await end(ran("failed"));
  await end(ran("failed"));
  await end(ran("failed"));
  assert.equal(mails.length, 3, "a proven flow: one mail for the new outage, never switched off");
});

test("no mail: notify: tells someone, a person's run, a test, a stopped run, an unsubscribed owner", async () => {
  await end(ran("failed", "x", { startedBy: "ana@example.test" }));
  await end(ran("failed", "x", { test: true }));
  await end(ran("failed", "x", { stopRequested: true, stoppedBy: "ana@example.test" } as Partial<RunRecord>));
  put("AGENTS.md", "---\nname: desk\nnotify:\n  email: desk@example.test\n---\n");
  await end(ran("failed", "y"));
  assert.equal(mails.length, 0);
  put("AGENTS.md", "---\nname: desk\n---\n");
  await setPreference(T, "maker@example.test", "run-alerts", false, { workspace: "desk" });
  await end(ran("failed", "z"));
  assert.equal(mails.length, 0);
});

test("a notify: that would reach nobody does not count", async () => {
  put("AGENTS.md", "---\nname: desk\nnotify:\n  url: ${NOT_SET_URL}\n---\n");
  await end(ran("failed"));
  assert.equal(mails.length, 1);
});

test("a refused mail is tried at the next failure; an unclear one is not", async () => {
  const ok = globalThis.fetch;
  globalThis.fetch = (async () => new Response("no", { status: 422 })) as typeof fetch;
  await end(ran("failed", "a"));
  globalThis.fetch = (async () => { throw new Error("timeout"); }) as typeof fetch;
  await end(ran("failed", "b"));
  globalThis.fetch = ok;
  await end(ran("failed", "c"));
  assert.equal(mails.length, 0);
});

test("a CloudAgent organization's mail is Persian and says no other brand", async () => {
  await setNewTeamBrand(T, "cloudagent");
  await end(ran("failed"));
  assert.match(mails[0].subject, /ناموفق/);
  assert.match(mails[0].from, /^CloudAgent/);
  for (const about of ["failed", "off"] as const) {
    const m = flowMailText("cloudagent", { about, flow: "digest", workspace: "desk", agent: "reader", kind: "code", link: "" });
    assert.doesNotMatch(m.subject + m.text, /foldrun|—/i);
  }
});
