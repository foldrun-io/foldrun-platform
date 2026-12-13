// FOL-595 slice 1: work a run causes is paid by the run's payer. A flow
// chained on a run, and a flow started by files a run wrote, inherit the
// payer stored on that run. A debounced burst merges events from any number
// of causes, so it is always unattributed; so are other writers and runs
// with no payer.
//
//   node --test tests/payer-triggers.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The file store only, whatever the caller's shell holds: nothing here may
// reach a database or a Redis someone pointed this process at. Cleared
// BEFORE any platform module is imported.
for (const k of ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_PASSWORD", "FOLDRUN_TEST_DATABASE_URL", "FOLDRUN_REDIS_URL", "FOLDRUN_BILLING"]) delete process.env[k];
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-payer-trig-base-"));

const { listRuns, parseFlow, writeRun } = await import("../../foldrun-core/src/store.ts");
type RunRecord = import("../../foldrun-core/src/store.ts").RunRecord;
const { fireChainedFlows, fireStorageTriggers } = await import("../../foldrun-core/src/triggers.ts");
await import("../src/index.ts"); // the platform installed: triggered flows go to the queue
const { admitTrigger, dueDebounced, doorRevisionNow } = await import("../src/trigger-gate.ts");
/** What the webhook door hands with a delivery: the fingerprint of the checks it ran (here, as deployed now). */
const checked = async (flow: ReturnType<typeof parseFlow>, tag = "webhook_payload") => {
  const r = await doorRevisionNow("acme", "desk", flow, tag);
  if (!("revision" in r)) throw new Error(r.unreadable);
  return { deliveryRevision: r.revision };
};
const { tick } = await import("../src/scheduler.ts");

function workspace(flows: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-payer-trig-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const ws = path.join(root, "acme/workspaces/desk");
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.mkdirSync(path.join(ws, "agents", "a"), { recursive: true });
  fs.writeFileSync(path.join(ws, "agents", "a", "agent.md"), "---\nname: a\n---\n\nA.\n");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  for (const [name, body] of Object.entries(flows)) fs.writeFileSync(path.join(ws, "flows", `${name}.md`), body);
  return {
    done() {
      if (prev === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = prev;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const ran = (id: string, flow: string, payer?: string): RunRecord => ({
  id,
  flow,
  tags: [],
  status: "completed",
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  ...(payer ? { payer } : {}),
  steps: [{ agent: "a", instruction: "x", group: 1, optional: false, status: "completed", events: [], result: "done", costUsd: 0 }],
} as RunRecord);

const runsOf = (flow: string) => listRuns("acme", "desk").filter((r) => r.flow === flow);

test("a flow chained on a run is paid by that run's payer; a run with none chains unattributed work", async () => {
  const w = workspace({
    publish: "---\nname: publish\n---\n1. [[a]] — publish\n",
    notify: "---\nname: notify\ntrigger: flow\nafter: [[flow:publish]]\noverlap: queue\n---\n1. [[a]] — tell\n",
  });
  try {
    const [mine] = await fireChainedFlows("acme", "desk", ran("run-p1", "publish", "u_ana"));
    const [cron] = await fireChainedFlows("acme", "desk", ran("run-p2", "publish"));
    const runs = runsOf("notify");
    assert.equal(runs.find((r) => r.id === mine)?.payer, "u_ana");
    assert.equal(runs.find((r) => r.id === cron)?.payer, undefined);
  } finally {
    w.done();
  }
});

test("files a run wrote start a storage flow its payer pays for; another writer's start none", async () => {
  const w = workspace({ intake: "---\nname: intake\ntrigger: storage\npath: leads/\noverlap: queue\n---\n1. [[a]] — read them\n" });
  try {
    writeRun("acme", "desk", ran("run-w", "export", "u_ana"));
    const [byRun] = await fireStorageTriggers("acme", "desk", ["leads/a.csv"], "run:run-w");
    const [byUpload] = await fireStorageTriggers("acme", "desk", ["leads/b.csv"], "upload:ana@acme.test");
    const runs = runsOf("intake");
    assert.equal(runs.find((r) => r.id === byRun)?.payer, "u_ana");
    assert.equal(runs.find((r) => r.id === byUpload)?.payer, undefined);
  } finally {
    w.done();
  }
});

test("a debounced burst is nobody's to pay for: files a member's run wrote, held by debounce, fire an unattributed run", async () => {
  const w = workspace({ orders: "---\nname: orders\ntrigger: storage\npath: in/\ndebounce: 1\n---\n1. [[a]] — go\n" });
  try {
    writeRun("acme", "desk", ran("run-w1", "export", "u_ana"));
    writeRun("acme", "desk", ran("run-w2", "export", "u_ana"));
    assert.deepEqual(await fireStorageTriggers("acme", "desk", ["in/a.csv"], "run:run-w1"), [], "held, not started");
    await fireStorageTriggers("acme", "desk", ["in/b.csv"], "run:run-w2");
    const f = parseFlow("orders.md", "---\nname: orders\ntrigger: storage\npath: in/\ndebounce: 1\n---\n1. [[a]] — go\n");
    // A direct admission with no payer to give is held the same way.
    await admitTrigger("acme", "desk", f, { body: "c", tag: "storage_event", ...(await checked(f, "storage_event")) });
    const due = await dueDebounced(Date.now() + 60_000);
    assert.equal(due.length, 1);
    assert.equal("payer" in due[0]!, false, "the held burst names no member");
    // Held again, then fired by the scheduler: the run it makes is unattributed.
    await fireStorageTriggers("acme", "desk", ["in/c.csv"], "run:run-w1");
    await tick(new Date(Date.now() + 60_000));
    const fired = runsOf("orders");
    assert.equal(fired.length, 1);
    assert.equal(fired[0]!.payer, undefined);
  } finally {
    w.done();
  }
});

test("a debounced burst of an overlap: skip flow does not start beside a live run (Codex r13)", async () => {
  const body = "---\nname: lone\ntrigger: webhook\ndebounce: 1\noverlap: skip\n---\n1. [[a]] — go\n";
  const w = workspace({ lone: body });
  try {
    writeRun("acme", "desk", { ...ran("run-live-1", "lone"), status: "running" } as RunRecord);
    await admitTrigger("acme", "desk", parseFlow("lone.md", body), { body: "c", tag: "webhook_payload", ...(await checked(parseFlow("lone.md", body))) });
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("lone").length, 1, JSON.stringify(runsOf("lone").map((r) => [r.id, r.status, r.tags])));
    assert.deepEqual(await dueDebounced(Date.now() + 120_000), [], "the burst is dropped, as an immediate start would be");
  } finally {
    w.done();
  }
});

test("a burst held before the upgrade for a flow that now dedupes and debounces is dropped, not fired (FOL-729)", async () => {
  // A GitHub-signed webhook with debounce: — allowed before FOL-686, refused
  // now (config/idempotency-with-debounce) — whose burst was stored then.
  const body = "---\nname: gh\ntrigger: webhook\nidempotency: x-delivery\ndebounce: 1\n---\n1. [[a]] — go\n";
  const w = workspace({ gh: body });
  try {
    const { mergeBurst } = await import("../src/flow-state.ts");
    (await import("../src/scheduler.ts")).resetCatalogue(); // the flow file is new to this process's catalogue
    await mergeBurst("acme", "desk", "gh", { firesAt: Date.now() - 1000, body: "held", tag: "webhook_payload" });
    assert.equal((await dueDebounced(Date.now())).length, 1);
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("gh").length, 0, "nothing started under the refused configuration");
    assert.deepEqual(await dueDebounced(Date.now() + 120_000), [], "the burst is let go");
    const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
    const said = readTriggerEvents("acme", "desk").filter((e) => e.flow === "gh");
    assert.ok(said.some((e) => e.outcome === "failed" && /idempotency:.*debounce:/.test(e.detail ?? "")), JSON.stringify(said));
  } finally {
    w.done();
  }
});

test("In/Out S3: a debounced webhook burst asks the flow's run.before hooks when it fires — refused, nothing made and the burst let go", async () => {
  const body = "---\nname: gated\ntrigger: webhook\ndebounce: 1\nhooks: [gate]\n---\n1. [[a]] — go\n";
  const w = workspace({ gated: body, open: "---\nname: open\ntrigger: webhook\ndebounce: 1\nhooks: [gate]\n---\n1. [[a]] — go\n" });
  try {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "hooks", "gate"), { recursive: true });
    fs.writeFileSync(path.join(ws, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
    // Allowed only from the webhook door, unattributed, with the collapsed count, and no "forbidden" in the task.
    fs.writeFileSync(path.join(ws, "hooks", "gate", "run.mjs"), `export default (s) => s.door === "webhook" && s.caller.kind === "unattributed" && s.collapsed >= 1 && !s.task.includes("forbidden") ? { allow: true } : { refuse: "not this burst" }`);
    (await import("../src/scheduler.ts")).resetCatalogue();
    await admitTrigger("acme", "desk", parseFlow("gated.md", body), { body: "forbidden", tag: "webhook_payload", ...(await checked(parseFlow("gated.md", body))) });
    await admitTrigger("acme", "desk", parseFlow("open.md", body.replace("gated", "open")), { body: "fine", tag: "webhook_payload", ...(await checked(parseFlow("open.md", body.replace("gated", "open")))) });
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("gated").length, 0, "the refused burst made nothing");
    assert.equal(runsOf("open").length, 1, "the allowed burst made its run");
    assert.deepEqual(await dueDebounced(Date.now() + 120_000), [], "the refused burst is let go, not tried again");
    const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
    const said = readTriggerEvents("acme", "desk").filter((e) => e.flow === "gated");
    assert.ok(said.some((e) => /run.before hook gate: not this burst/.test(e.detail ?? "")), JSON.stringify(said));
    // The account's audit history has it, as a refusal at a request door would.
    const lines = fs.readFileSync(path.join(process.env.FOLDRUN_DATA!, "audit", "acme.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.action === "run.start_refused" && l.detail.door === "webhook" && l.detail.hook === "gate"), JSON.stringify(lines));
  } finally {
    w.done();
  }
});

test("In/Out S3: a debounced stream message is asked at fire, as door stream", async () => {
  const body = "---\nname: streamed\ntrigger: websocket\nurl: wss://x.example/\ndebounce: 1\nhooks: [gate]\n---\n1. [[a]] — go\n";
  const w = workspace({ streamed: body });
  try {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "hooks", "gate"), { recursive: true });
    fs.writeFileSync(path.join(ws, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
    fs.writeFileSync(path.join(ws, "hooks", "gate", "run.mjs"), `export default (s) => s.door === "stream" ? { refuse: "streams wait" } : { allow: true }`);
    (await import("../src/scheduler.ts")).resetCatalogue();
    await admitTrigger("acme", "desk", parseFlow("streamed.md", body), { body: "tick", tag: "socket_message", ...(await checked(parseFlow("streamed.md", body), "socket_message")) });
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("streamed").length, 0, "the stream's burst was refused at fire");
    const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
    assert.match(JSON.stringify(readTriggerEvents("acme", "desk").filter((e) => e.flow === "streamed")), /streams wait/, "by the stream's run.before hook, not dropped before it");
  } finally {
    w.done();
  }
});

test("In/Out S3: a debounced webhook burst whose hooks changed kind since it arrived is refused, freeing the slot for the next burst", async () => {
  const body = "---\nname: shifted\ntrigger: webhook\ndebounce: 1\nhooks: [gate]\n---\n1. [[a]] — go\n";
  const w = workspace({ shifted: body });
  try {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "hooks", "gate"), { recursive: true });
    fs.writeFileSync(path.join(ws, "hooks", "gate", "hook.md"), "---\non: run.before\n---\n");
    fs.writeFileSync(path.join(ws, "hooks", "gate", "run.mjs"), "export default () => ({ allow: true })");
    (await import("../src/scheduler.ts")).resetCatalogue();
    // The door took gate as a webhook.before hook (it ran it there): none as a run.before hook.
    await admitTrigger("acme", "desk", parseFlow("shifted.md", body), { body: "x", tag: "webhook_payload", startHooks: [], ...(await checked(parseFlow("shifted.md", body))) });
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("shifted").length, 0, "now a run.before hook: neither stage ran it, so it never runs unchecked");
    assert.equal((await dueDebounced(Date.now() + 120_000)).length, 0, "refused for good, never held in firing");
    // A delivery under the new configuration starts.
    await admitTrigger("acme", "desk", parseFlow("shifted.md", body), { body: "y", tag: "webhook_payload", startHooks: ["gate"], ...(await checked(parseFlow("shifted.md", body))) });
    await tick(new Date(Date.now() + 120_000));
    assert.equal(runsOf("shifted").length, 1, "the next burst is not blocked");
  } finally {
    w.done();
  }
});

test("In/Out S3: a webhook burst runs the flow as deployed on disk, not a stale catalogue copy; a flow gone from disk is dropped", async () => {
  const v1 = "---\nname: moved\ntrigger: webhook\ndebounce: 1\n---\n1. [[a]] — the old step\n";
  const w = workspace({ moved: v1, gone: v1.replace("moved", "gone"), manual: v1.replace("moved", "manual") });
  try {
    const { resetCatalogue } = await import("../src/scheduler.ts");
    const { readRun } = await import("../../foldrun-core/src/store.ts");
    resetCatalogue();
    await tick(new Date()); // the catalogue now holds v1 of both
    const flows = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    await admitTrigger("acme", "desk", parseFlow("moved.md", v1), { body: "x", tag: "webhook_payload", startHooks: [], ...(await checked(parseFlow("moved.md", v1))) });
    await admitTrigger("acme", "desk", parseFlow("gone.md", v1), { body: "x", tag: "webhook_payload", startHooks: [], ...(await checked(parseFlow("gone.md", v1))) });
    await admitTrigger("acme", "desk", parseFlow("manual.md", v1.replace("moved", "manual")), { body: "x", tag: "webhook_payload", startHooks: [], ...(await checked(parseFlow("manual.md", v1.replace("moved", "manual")))) });
    // A deploy the catalogue has not heard of: new steps for one, the other removed.
    fs.writeFileSync(path.join(flows, "moved.md"), v1.replace("the old step", "the new step"));
    fs.rmSync(path.join(flows, "gone.md"));
    fs.writeFileSync(path.join(flows, "manual.md"), v1.replace("moved", "manual").replace("trigger: webhook", "trigger: manual"));
    await tick(new Date(Date.now() + 60_000));
    const [run] = runsOf("moved");
    assert.ok(run, "the burst ran");
    assert.match(JSON.stringify(readRun("acme", "desk", run!.id)?.steps ?? []), /the new step/);
    assert.equal(runsOf("gone").length, 0, "never the cached steps of a flow no longer deployed");
    assert.equal(runsOf("manual").length, 0, "a flow redeployed without a webhook is not started by one");
    assert.equal((await dueDebounced(Date.now() + 120_000)).length, 0, "both are dropped, not held");
  } finally {
    w.done();
  }
});

test("In/Out S3: a held burst whose delivery never passed the deployed flow's door checks is dropped, with the reason; an unchanged one runs", async () => {
  const hook = "---\nname: NAME\ntrigger: TRIG\ndebounce: 1\n---\n1. [[a]] — go\n";
  const v = (name: string, trig: string, extra = "") => hook.replace("NAME", name).replace("TRIG", trig).replace("debounce: 1\n", `debounce: 1\n${extra}`);
  const w = workspace({ same: v("same", "webhook"), filtered: v("filtered", "webhook"), mail: v("mail", "email") });
  try {
    const { resetCatalogue } = await import("../src/scheduler.ts");
    const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
    resetCatalogue();
    await tick(new Date());
    const flows = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows");
    await admitTrigger("acme", "desk", parseFlow("same.md", v("same", "webhook")), { body: "x", tag: "webhook_payload", ...(await checked(parseFlow("same.md", v("same", "webhook")))) });
    await admitTrigger("acme", "desk", parseFlow("filtered.md", v("filtered", "webhook")), { body: "x", tag: "webhook_payload", ...(await checked(parseFlow("filtered.md", v("filtered", "webhook")))) });
    await admitTrigger("acme", "desk", parseFlow("mail.md", v("mail", "email")), { body: "x", tag: "email", fields: { from: "a@b.c" }, ...(await checked(parseFlow("mail.md", v("mail", "email")), "email")) });
    // A deploy while they were held: a filter on two of them, which these deliveries never met.
    fs.writeFileSync(path.join(flows, "filtered.md"), v("filtered", "webhook", "filter: {action: [opened]}\n"));
    fs.writeFileSync(path.join(flows, "mail.md"), v("mail", "email", "filter: {from: [boss@x.y]}\n"));
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("same").length, 1, "nothing changed: it runs");
    assert.equal(runsOf("filtered").length, 0);
    assert.equal(runsOf("mail").length, 0);
    assert.equal((await dueDebounced(Date.now() + 120_000)).length, 0, "dropped, not held");
    const said = JSON.stringify(readTriggerEvents("acme", "desk"));
    assert.match(said, /door checks changed since this delivery arrived/);
  } finally {
    w.done();
  }
});

test("In/Out S3: a delivery checked against a door a deploy has since changed is refused at the gate (503, send again), and does not replace the held one", async () => {
  const v = (extra = "") => `---\nname: gated\ntrigger: webhook\ndebounce: 1\n${extra}---\n1. [[a]] — go\n`;
  const w = workspace({ gated: v() });
  try {
    const old = await checked(parseFlow("gated.md", v()));
    fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows/gated.md"), v("filter: {action: [opened]}\n"));
    const now = await checked(parseFlow("gated.md", v("filter: {action: [opened]}\n")));
    await admitTrigger("acme", "desk", parseFlow("gated.md", v("filter: {action: [opened]}\n")), { body: "new", tag: "webhook_payload", ...now });
    await assert.rejects(admitTrigger("acme", "desk", parseFlow("gated.md", v()), { body: "stale", tag: "webhook_payload", ...old }), (e: { status?: number; code?: string }) => e.status === 503 && e.code === "door_changed");
    const due = await dueDebounced(Date.now() + 120_000);
    assert.equal(due.length, 1);
    assert.equal(due[0]!.body, "new", "the held delivery is the one that passed the door as it is");
    await assert.rejects(admitTrigger("acme", "desk", parseFlow("gated.md", v("filter: {action: [opened]}\n")), { body: "unrecorded", tag: "webhook_payload" }), (e: { code?: string }) => e.code === "door_changed", "no record of its checks: asked again, not held");
    // Received before "new" (a slower hook), admitted after it: counted, not the newest.
    await admitTrigger("acme", "desk", parseFlow("gated.md", v("filter: {action: [opened]}\n")), { body: "slow", tag: "webhook_payload", arrivedAt: Date.now() - 60_000, ...now });
    const after = await dueDebounced(Date.now() + 120_000);
    assert.equal(after[0]!.body, "new", "by when the door received it");
    assert.equal(after[0]!.count, 2);
  } finally {
    w.done();
  }
});

test("In/Out S3: a burst's newest event is the one that arrived last, not the one with the later deadline (a shortened debounce:)", async () => {
  const w = workspace({});
  try {
    const fsx = await import("../src/flow-state.ts");
    const s = "acme";
    const t1 = Date.now();
    // Held under a 10-minute debounce, then a deploy shortened it to one: the
    // newer event has the earlier deadline, and still is the one that stands.
    await fsx.mergeBurst(s, "desk", "arrivals", { firesAt: t1 + 600_000, arrivedAt: t1, body: "old", tag: "webhook_payload", deliveryRevision: "rev-old" });
    const later = (await fsx.mergeBurst(s, "desk", "arrivals", { firesAt: t1 + 1_000 + 60_000, arrivedAt: t1 + 1_000, body: "new", tag: "webhook_payload", deliveryRevision: "rev-new" }))!;
    assert.equal(later.pending.body, "new", "by arrival, not by deadline");
    assert.equal(later.pending.deliveryRevision, "rev-new");
    assert.equal(Number(later.pending.firesAt), t1 + 600_000, "fires at the later deadline");
    const late = (await fsx.mergeBurst(s, "desk", "arrivals", { firesAt: t1 + 900_000, arrivedAt: t1 + 500, body: "stale", tag: "webhook_payload", deliveryRevision: "rev-old" }))!;
    assert.equal(late.pending.body, "new", "an event that arrived earlier, written late, is counted only");
    assert.equal(late.pending.count, 3);
    // A drop made from what a tick read lets a burst that gained an event since alone.
    const read = { ...late.pending };
    await fsx.mergeBurst(s, "desk", "arrivals", { firesAt: t1 + 2_000 + 60_000, arrivedAt: t1 + 2_000, body: "newest", tag: "storage_event", deliveryRevision: "rev-storage" });
    assert.equal(await fsx.takeBurst(s, "desk", "arrivals", read), false, "it gained an event: left for the next tick");

    // A held payload from before fingerprints does not stand over a checked one, even with the later deadline.
    const u = "acme";
    await fsx.mergeBurst(u, "desk", "legacy", { firesAt: t1 + 600_000, body: "unchecked", tag: "webhook_payload" });
    const checkedIn = (await fsx.mergeBurst(u, "desk", "legacy", { firesAt: t1 + 60_000, arrivedAt: t1, body: "checked", tag: "webhook_payload", deliveryRevision: "rev" }))!;
    assert.equal(checkedIn.pending.body, "checked");
    assert.equal(checkedIn.pending.deliveryRevision, "rev");
    assert.equal(Number(checkedIn.pending.firesAt), t1 + 600_000);

    // And the whole drop path: a burst read due, then grown (and due again by the drop), is not dropped.
    const { dropBurst } = await import("../src/trigger-gate.ts");
    const t2 = Date.now();
    await fsx.mergeBurst("acme", "desk", "grown", { firesAt: t2 - 5_000, arrivedAt: t2 - 70_000, body: "first", tag: "email", deliveryRevision: "r1" });
    const seen = (await dueDebounced(t2)).find((d) => d.flow === "grown")!;
    await fsx.mergeBurst("acme", "desk", "grown", { firesAt: t2 - 1_000, arrivedAt: t2 - 61_000, body: "second", tag: "storage_event", deliveryRevision: "r2" });
    assert.equal(await dropBurst(seen), false, "not let go, so the scheduler does not say it was dropped");
    const still = (await dueDebounced(t2)).find((d) => d.flow === "grown");
    assert.equal(still?.body, "second", "the event that joined after the read is still held");
  } finally {
    w.done();
  }
});

test("In/Out S3: a held storage burst whose path: moved, or a chained one whose on: changed, is dropped; one unchanged runs", async () => {
  const st = (p: string) => `---\nname: files\ntrigger: storage\npath: ${p}\ndebounce: 1\n---\n1. [[a]] — go\n`;
  const keep = "---\nname: kept\ntrigger: storage\npath: in/\ndebounce: 1\n---\n1. [[a]] — go\n";
  const w = workspace({ files: st("incoming/"), kept: keep });
  try {
    const { resetCatalogue } = await import("../src/scheduler.ts");
    resetCatalogue();
    await tick(new Date());
    writeRun("acme", "desk", ran("run-s1", "export", "u_ana"));
    assert.deepEqual(await fireStorageTriggers("acme", "desk", ["incoming/a.csv", "in/a.csv"], "run:run-s1"), [], "both held");
    // Deployed while held: files now watches approved/, which incoming/a.csv never was in.
    fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows/files.md"), st("approved/"));
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("files").length, 0, "the event came from a prefix the flow no longer watches");
    assert.equal(runsOf("kept").length, 1, "unchanged: it runs");
    assert.equal((await dueDebounced(Date.now() + 120_000)).length, 0);
  } finally {
    w.done();
  }
});

test("In/Out S3: a webhook burst held with no record of its door checks is refused; one whose webhook.before hook cannot be read waits, then is refused well past due", async () => {
  const body = (n: string) => `---\nname: ${n}\ntrigger: webhook\ndebounce: 1\nhooks: [shape]\n---\n1. [[a]] — go\n`;
  const w = workspace({ bare: body("bare"), broken: body("broken"), late: body("late") });
  try {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "hooks", "shape"), { recursive: true });
    fs.writeFileSync(path.join(ws, "hooks", "shape", "hook.md"), "---\non: webhook.before\n---\n");
    fs.writeFileSync(path.join(ws, "hooks", "shape", "run.mjs"), "export default () => ({ start: true })");
    const { mergeBurst } = await import("../src/flow-state.ts");
    const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
    (await import("../src/scheduler.ts")).resetCatalogue();
    const rev = (await checked(parseFlow("broken.md", body("broken")))).deliveryRevision;
    await mergeBurst("acme", "desk", "bare", { firesAt: Date.now() - 1000, body: "x", tag: "webhook_payload" });
    await mergeBurst("acme", "desk", "broken", { firesAt: Date.now() - 1000, body: "x", tag: "webhook_payload", deliveryRevision: rev });
    await mergeBurst("acme", "desk", "late", { firesAt: Date.now() - 11 * 60_000, body: "x", tag: "webhook_payload", deliveryRevision: rev });
    fs.rmSync(path.join(ws, "hooks", "shape", "run.mjs")); // unreadable now
    await tick(new Date());
    assert.equal(runsOf("bare").length + runsOf("broken").length + runsOf("late").length, 0);
    const held = (await dueDebounced(Date.now() + 60_000)).map((b) => b.flow);
    assert.deepEqual(held, ["broken"], "only the one not yet well past due waits");
    const said = JSON.stringify(readTriggerEvents("acme", "desk"));
    assert.match(said, /held without a record of the checks its delivery passed/);
    assert.match(said, /webhook.before hooks could not be read for 10 minutes/);
  } finally {
    w.done();
  }
});

test("a debounced watch burst runs only on content from the address the flow watches now; one held from before fingerprints still fires", async () => {
  const at = (url: string) => `---\nname: page\ntrigger: watch\nurl: ${url}\ndebounce: 1\n---\n1. [[a]] — read it\n`;
  const w = workspace({ page: at("https://a.example/") });
  try {
    const f = parseFlow("page.md", at("https://a.example/"));
    await admitTrigger("acme", "desk", f, { body: "from a", tag: "watched_content", ...(await checked(f, "watched_content")) });
    // Moved to another address before it fired: never run on a's content.
    fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows/page.md"), at("https://b.example/"));
    await tick(new Date(Date.now() + 60_000));
    assert.equal(runsOf("page").length, 0, "a's content is not b's");
  } finally {
    w.done();
  }
});

test("a watch burst held by a version before fingerprints is the platform's own fetch: fired as it was, never lost", async () => {
  const w = workspace({ seen: "---\nname: seen\ntrigger: watch\nurl: https://a.example/\ndebounce: 1\n---\n1. [[a]] — read it\n" });
  try {
    const fsx = await import("../src/flow-state.ts");
    await fsx.mergeBurst("acme", "desk", "seen", { firesAt: Date.now() - 1_000, arrivedAt: Date.now() - 1_000, body: "old", tag: "watched_content" });
    // (A minute no other test ticks: a tick runs once per minute.)
    await tick(new Date(Date.now() + 17 * 60_000));
    assert.equal(runsOf("seen").length, 1);
  } finally {
    w.done();
  }
});
