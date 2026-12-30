// POST /v1/schedule ("Run scheduler now") is one account admin's button,
// and it ran the install's whole pass — every account's due flows. tick()
// with `tenant` fires that account's alone, and a later full tick still
// fires everyone else's. 30 Oct 2026.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const flow = (name: string) => `---\nname: ${name}\ntrigger: schedule\nschedule: "* * * * *"\n---\n1. [[writer]] — write\n`;

test("an account's tick fires only its due flows and pins queued effort, including null", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-account-tick-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    for (const tenant of ["acme", "other"]) {
      const ws = path.join(root, `${tenant}/workspaces/desk`);
      fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
      fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
      fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
      fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\nwrite\n");
      fs.writeFileSync(path.join(ws, "flows/nightly.md"), flow("nightly").replace("trigger: schedule", tenant === "acme" ? "trigger: schedule\neffort: high" : "trigger: schedule"));
    }
    const { tick, resetCatalogue } = await import("../src/scheduler.ts");
    const { listRuns } = await import("../../foldrun-core/src/store.ts");
    resetCatalogue();
    const state = () => JSON.parse(fs.readFileSync(path.join(root, "schedule.json"), "utf8")) as { lastFired: Record<string, string> };

    const t0 = new Date("2026-09-08T10:00:05Z");
    await tick(t0); // first sighting of both, nothing fires
    const otherSeen = state().lastFired["other/desk/nightly"];
    assert.ok(otherSeen);

    const mine = await tick(new Date(t0.getTime() + 60_000), { tenant: "acme" });
    assert.deepEqual(mine.map((d) => d.tenant), ["acme"], "only the caller's account fires");
    assert.equal(state().lastFired["other/desk/nightly"], otherSeen, "another account's schedule is not touched");
    assert.deepEqual(listRuns("acme", "desk").map(run => run.effortOverride), ["high"]);

    const { renameWorkspaceFile } = await import("../../foldrun-core/src/source-rename.ts");
    renameWorkspaceFile("acme", "desk", "flows/nightly.md", "flows/morning.md");
    assert.equal(state().lastFired["acme/desk/nightly"], undefined);
    assert.deepEqual(await tick(new Date(t0.getTime() + 60_000), {tenant: "acme"}), []);
    const all = await tick(new Date(t0.getTime() + 120_000));
    assert.deepEqual(all.filter(d => d.tenant === "acme").map(d => d.flow.name), ["morning"]);
    assert.deepEqual(listRuns("acme","desk").map(r => r.flow).sort(), ["morning","nightly"]);
    const marker = (await import("../src/organization-deletion.ts")).deletionFile("acme");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "{}");
    const afterDeletion = await tick(new Date(t0.getTime() + 180_000), { tenant: "acme" });
    assert.deepEqual(afterDeletion, [], "a deleting organization fires nothing");
    assert.ok(all.some((d) => d.tenant === "other"), "the full tick still fires the other account");
    assert.deepEqual(listRuns("other", "desk").map(run => run.effortOverride), [null]);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("nextFire answers a day the calendar never has at once", async () => {
  const { nextFire, parseCron } = await import("../src/scheduler.ts");
  assert.equal(nextFire(parseCron("0 0 30 2 *")!, new Date("2026-01-01T00:00:00Z"), "UTC", 400), null);
  assert.equal(nextFire(parseCron("0 9 * * *")!, new Date("2026-01-01T00:00:00Z"))?.toISOString(), "2026-01-01T09:00:00.000Z");
});

test("debounced runs pin admitted effort with and without overlap protection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-burst-effort-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\nWrite.\n");
    const { tick, resetCatalogue } = await import("../src/scheduler.ts");
    const { admitTrigger } = await import("../src/trigger-gate.ts");
    const { listRuns, parseFlow } = await import("../../foldrun-core/src/store.ts");
    resetCatalogue();
    const now = new Date("2026-09-08T10:00:05Z");
    for (const overlap of ["skip", "queue"]) {
      const raw = `---\nname: ${overlap}\ntrigger: webhook\ndebounce: 2s\noverlap: ${overlap}\neffort: xhigh\n---\n1. [[writer]] — write\n`;
      fs.writeFileSync(path.join(ws, "flows", `${overlap}.md`), raw);
      const flow = parseFlow(`${overlap}.md`, raw);
      const gate = await admitTrigger("acme", "desk", flow, { tag: "event", body: "Draft.", now: now.getTime() });
      assert.equal(gate.admit, false);
      assert.equal(!gate.admit && gate.reason, "debounced");
    }
    await tick(new Date(now.getTime() + 5_000));
    assert.deepEqual(listRuns("acme", "desk").map(r => [r.flow, r.effortOverride]).sort(), [["queue", "xhigh"], ["skip", "xhigh"]]);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a scheduler interrupted just after saving its cursor still dispatches the fire", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scheduler-cursor-"));
  const old = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  t.after(() => {
    if (old === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ws = path.join(root, "acme/workspaces/desk");
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\nWrite.\n");
  fs.writeFileSync(path.join(ws, "flows/nightly.md"), flow("nightly"));
  const { tick, resetCatalogue } = await import("../src/scheduler.ts");
  const { listRuns } = await import("../../foldrun-core/src/store.ts");
  resetCatalogue();
  const start = new Date("2026-09-08T10:00:05Z");
  const fire = new Date(start.getTime() + 60_000);
  await tick(start, { tenant: "acme" });
  const stop = (file: unknown) => {
    if (file === path.join(root, "schedule.json")) throw new Error("cursor committed");
  };
  const write = fs.writeFileSync, rename = fs.renameSync;
  const a = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => { write(...args); stop(args[0]); });
  const b = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => { rename(...args); stop(args[1]); });
  await assert.rejects(tick(fire, { tenant: "acme" }), /cursor committed/);
  a.mock.restore(); b.mock.restore();
  await tick(fire, { tenant: "acme" });
  await tick(fire, { tenant: "acme" });
  assert.equal(listRuns("acme", "desk").length, 1);
  const file = path.join(root, "schedule.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const { parseFlow } = await import("../../foldrun-core/src/store.ts");
  const flowKey = ["acme", "desk", "nightly"].join("/");
  const item = { key: flowKey, tenant: "acme", workspace: "desk", flow: parseFlow("nightly.md", flow("nightly")), fire: start.toISOString() };
  saved.occurrences = { stale: { id: "stale", kind: "schedule", item } };
  saved.occurrences.watch = { id: "watch", createdAt: start.getTime(), kind: "watch", item: { ...item, body: "content" } };
  saved.lastFired[item.key] = new Date(fire.getTime() + 600_000).toISOString();
  fs.writeFileSync(file, JSON.stringify(saved));
  await tick(new Date(fire.getTime() + 600_000), { tenant: "acme" });
  assert.equal(listRuns("acme", "desk").length, 1, "an expired pending start is retired before dispatch");
  assert.ok(!JSON.parse(fs.readFileSync(file, "utf8")).occurrences.stale);
  assert.deepEqual((await (await import("../src/flow-state.ts")).missedStarts("acme")).map(issue => issue.id).sort(), ["stale", "watch"]);
});

test("Postgres atomically records a schedule cursor and one pending occurrence under contention", { skip: !process.env.FOLDRUN_TEST_DATABASE_URL && "set FOLDRUN_TEST_DATABASE_URL" }, async () => {
  const release = await (await import("./live-db-lock.ts")).holdLiveDb(process.env.FOLDRUN_TEST_DATABASE_URL);
  const u = new URL(process.env.FOLDRUN_TEST_DATABASE_URL!);
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.toString();
  try {
    await (await import("../src/db.ts")).migrate();
    const { saveScheduleState, pendingOccurrences, finishOccurrence, loadScheduleState, deleteFlowState } = await import("../src/flow-state.ts");
    const { parseFlow } = await import("../../foldrun-core/src/store.ts");
    const tenant = "schedule-" + Date.now();
    const key = tenant + "/desk/nightly";
    const before = { lastFired: {} };
    const fire = new Date().toISOString();
    const item = { key, tenant, workspace: "desk", flow: parseFlow("nightly.md", flow("nightly")), fire };
    const occurrence = { kind: "schedule" as const, id: tenant, item };
    const after = { lastFired: { [key]: fire } };
    const results = await Promise.all([1, 2].map(() => saveScheduleState(before, after, [occurrence])));
    assert.equal(results.filter(r => r.has(key)).length, 1);
    assert.equal((await loadScheduleState()).lastFired[key], fire);
    assert.deepEqual((await pendingOccurrences(tenant)).map(o => o.id), [occurrence.id]);
    await finishOccurrence(occurrence);
    assert.deepEqual(await pendingOccurrences(tenant), []);
    await deleteFlowState(tenant);
  } finally {
    delete process.env.FOLDRUN_DATABASE_URL;
    release();
  }
});

test("quarantine an unreadable JSON schedule before the next tick", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-corrupt-"));
  const old = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  t.after(() => { if (old === undefined) delete process.env.FOLDRUN_DATA; else process.env.FOLDRUN_DATA = old; fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, "schedule.json"), "{");
  const { loadScheduleState } = await import("../src/flow-state.ts");
  assert.deepEqual(await loadScheduleState(), { lastFired: {} });
  const saved = fs.readdirSync(root).filter(n => n.startsWith("schedule.json.corrupt-"));
  assert.equal(saved.length, 1);
  assert.equal(fs.readFileSync(path.join(root, saved[0]), "utf8"), "{");
  const at = new Date().toISOString();
  const state = { lastFired: { "other/desk/flow": at } };
  await (await import("../src/flow-state.ts")).saveScheduleState({ lastFired: {} }, state);
  fs.writeFileSync(path.join(root, "schedule.json"), "{");
  assert.equal((await loadScheduleState()).lastFired["other/desk/flow"], at, "a malformed shared file preserves other organizations' committed cursors");
});
