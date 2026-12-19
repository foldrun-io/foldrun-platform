// FOL-796: the automatic starts ask the run.before hooks once per new run —
// a schedule's fire and a `once:` (door schedule), a watched page's change
// (door watch), a debounced watch, chained and storage burst (asked once when
// it fires), a chained or storage run (doors flow and storage) and an eval
// case (door eval) through the queue. Nobody is on the line: a refusal (or a
// hook that fails or times out) is in the trigger history and the audit
// history (run.start_refused), with no run and nothing retried; busy hooks
// (the engine full, the tick's budget spent) put the occurrence back and ask
// again next tick, for a while — and never hold up the tick's other flows. A
// resume asks nothing.
//
//   node --test tests/start-hooks-auto.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

for (const k of ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_PASSWORD", "FOLDRUN_TEST_DATABASE_URL", "FOLDRUN_REDIS_URL", "FOLDRUN_BILLING", "FOLDRUN_SCHEDULE_SPREAD_SEC", "FOLDRUN_SCHEDULE_HOLD_CRON"]) delete process.env[k];
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-start-auto-base-"));

const { listRuns, writeRun, parseFlow } = await import("../../foldrun-core/src/store.ts");
type RunRecord = import("../../foldrun-core/src/store.ts").RunRecord;
const { readTriggerEvents } = await import("../../foldrun-core/src/trigger-log.ts");
const { fireChainedFlows, fireStorageTriggers } = await import("../../foldrun-core/src/triggers.ts");
const { runEval } = await import("../../foldrun-core/src/evals.ts");
type EvalInfo = import("../../foldrun-core/src/evals.ts").EvalInfo;
await import("../src/index.ts"); // the platform installed: starts go to its queue
const { tick, resetCatalogue, setAutoHookBudgetForTests, setWatchReadForTests, START_BUSY_RETRY_MS } = await import("../src/scheduler.ts");
const { mergeBurst } = await import("../src/flow-state.ts");
const { doorRevisionNow } = await import("../src/trigger-gate.ts");
const { enqueueResume } = await import("../src/queue.ts");

/** A fresh install holding one project; `gate` is a run.before hook with `code`. */
function project(flows: Record<string, string>, code: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-start-auto-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const ws = path.join(root, "acme/workspaces/desk");
  for (const d of ["flows", "agents/a", "hooks/gate"]) fs.mkdirSync(path.join(ws, d), { recursive: true });
  fs.writeFileSync(path.join(ws, "agents/a/agent.md"), "---\nname: a\nhooks: [gate]\n---\n\nA.\n");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "hooks/gate/hook.md"), "---\non: run.before\n---\n");
  fs.writeFileSync(path.join(ws, "hooks/gate/run.mjs"), code);
  for (const [name, body] of Object.entries(flows)) fs.writeFileSync(path.join(ws, "flows", `${name}.md`), body);
  resetCatalogue();
  return {
    root,
    state: () => JSON.parse(fs.readFileSync(path.join(root, "schedule.json"), "utf8")) as { lastFired: Record<string, string>; watches?: Record<string, { hash: string }> },
    audit: () => {
      const f = path.join(root, "audit", "acme.jsonl");
      return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; detail: Record<string, unknown> }) : [];
    },
    done() {
      setAutoHookBudgetForTests(null);
      setWatchReadForTests(null);
      if (prev === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = prev;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const runsOf = (flow: string) => listRuns("acme", "desk").filter((r) => r.flow === flow);
const said = (flow: string) => readTriggerEvents("acme", "desk").filter((e) => e.flow === flow);
const daily = (name: string, hooks = true) => `---\nname: ${name}\ntrigger: schedule\nschedule: "0 9 * * *"\n${hooks ? "hooks: [gate]\n" : ""}---\n1. [[a]] — go\n`;
const DAY = "2099-03-02";
const at = (hhmmss: string) => new Date(`${DAY}T${hhmmss}Z`);

test("a schedule's fire asks its hooks once (door schedule, unattributed, no task); allowed, one run", async () => {
  const p = project({ daily: daily("daily") }, `export default (s) => s.door === "schedule" && s.caller.kind === "unattributed" && s.task === "" && s.target.name === "daily" && s.test === false ? { allow: true } : { refuse: "wrong start" }`);
  try {
    await tick(at("08:00:05")); // first sighting
    await tick(at("09:00:10"));
    assert.equal(runsOf("daily").length, 1);
    await tick(at("09:01:10"));
    assert.equal(runsOf("daily").length, 1, "one run for one fire");
  } finally {
    p.done();
  }
});

test("a refused fire: no run, in the trigger history and the audit history, consumed (not asked again); a hook that times out refuses as failed", async () => {
  const p = project({ daily: daily("daily"), slow: daily("slow").replace("hooks: [gate]", "hooks: [loop]") }, `export default () => ({ refuse: "no runs before the release" })`);
  try {
    const loop = path.join(p.root, "acme/workspaces/desk/hooks/loop");
    fs.mkdirSync(loop, { recursive: true });
    fs.writeFileSync(path.join(loop, "hook.md"), "---\non: run.before\n---\n");
    fs.writeFileSync(path.join(loop, "run.mjs"), "export default () => { for (;;) {} }");
    await tick(at("08:00:05"));
    await tick(at("09:00:10"));
    assert.equal(runsOf("daily").length, 0, "nothing made");
    assert.equal(runsOf("slow").length, 0);
    assert.match(JSON.stringify(said("daily")), /run\.before hook gate: no runs before the release/);
    assert.equal(said("daily")[0]?.outcome, "failed", "the newest line says it was not started");
    const refused = p.audit().filter((l) => l.action === "run.start_refused");
    assert.ok(refused.some((l) => l.detail.door === "schedule" && l.detail.hook === "gate" && l.detail.failed === false && l.detail.reason === "no runs before the release"), JSON.stringify(refused));
    assert.ok(refused.some((l) => l.detail.door === "schedule" && l.detail.hook === "loop" && l.detail.failed === true), "a timeout is a failed refusal");
    assert.equal(p.state().lastFired["acme/desk/daily"], at("09:00:10").toISOString(), "the fire is consumed");
    const before = said("daily").length;
    await tick(at("09:01:10"));
    assert.equal(said("daily").length, before, "a refusal is not asked again");
    assert.ok(!fs.existsSync(path.join(p.root, "acme/workspaces/desk/issues")) || fs.readdirSync(path.join(p.root, "acme/workspaces/desk/issues")).length === 0, "no issue per fire");
  } finally {
    p.done();
  }
});

test("busy hooks: the fire is put back, nothing written as failed, the tick's other flows still start; asked again next tick, it runs", async () => {
  const p = project({ daily: daily("daily"), plain: daily("plain", false) }, `export default () => ({ allow: true })`);
  try {
    await tick(at("08:00:05"));
    const seen = p.state().lastFired["acme/desk/daily"];
    setAutoHookBudgetForTests(0); // every hook busy this tick
    await tick(at("09:00:10"));
    assert.equal(runsOf("daily").length, 0, "not made while busy");
    assert.equal(runsOf("plain").length, 1, "a flow with no hooks is not held up");
    assert.equal(p.state().lastFired["acme/desk/daily"], seen, "the fire is put back as it was");
    assert.deepEqual(said("daily").filter((e) => e.outcome === "failed"), [], "busy is not a failure");
    await tick(at("09:00:25")); // still busy: asked again, not written down again
    setAutoHookBudgetForTests(null);
    await tick(at("09:00:40"));
    assert.equal(runsOf("daily").length, 1, "the same fire, asked again, runs");
    assert.equal(said("daily").filter((e) => e.outcome === "started").length, 1, "one fire, one admission in its history");
    assert.equal(runsOf("plain").length, 1, "and nothing ran twice");
  } finally {
    p.done();
  }
});

test("a schedule asks the hooks as deployed now, not the catalogue's copy: a hook added since the catalogue was read is asked", async () => {
  const p = project({ daily: daily("daily", false) }, `export default () => ({ refuse: "added by the last deploy" })`);
  try {
    await tick(at("08:58:05")); // the catalogue holds the flow with no hooks (no rescan before 09:00:10)
    // A deploy the catalogue has not heard of (no workspaceChanged): the flow now names gate.
    fs.writeFileSync(path.join(p.root, "acme/workspaces/desk/flows/daily.md"), daily("daily"));
    await tick(at("09:00:10"));
    assert.equal(runsOf("daily").length, 0);
    assert.match(JSON.stringify(said("daily")), /added by the last deploy/);
  } finally {
    p.done();
  }
});

test("an every-minute schedule busy for minutes: the retry clock runs from the first busy answer, so it is given up on, not renewed by each new minute", async () => {
  const every = `---\nname: often\ntrigger: schedule\nschedule: "* * * * *"\nhooks: [gate]\n---\n1. [[a]] — go\n`;
  const p = project({ often: every }, `export default () => ({ allow: true })`);
  try {
    await tick(at("08:59:05"));
    setAutoHookBudgetForTests(0);
    for (let m = 0; m <= 6; m++) await tick(new Date(at("09:00:10").getTime() + m * 60_000));
    assert.equal(runsOf("often").length, 0);
    assert.match(JSON.stringify(said("often")), /too busy to be asked for 5 minutes/);
  } finally {
    p.done();
  }
});

test("busy for longer than the retry window: given up, in the trigger and audit history, never made late", async () => {
  const p = project({ daily: daily("daily") }, `export default () => ({ allow: true })`);
  try {
    await tick(at("08:00:05"));
    setAutoHookBudgetForTests(0);
    await tick(at("09:00:10"));
    await tick(new Date(at("09:00:00").getTime() + START_BUSY_RETRY_MS + 30_000));
    assert.equal(runsOf("daily").length, 0);
    assert.match(JSON.stringify(said("daily")), /too busy to be asked for 5 minutes/);
    assert.ok(p.audit().some((l) => l.action === "run.start_refused" && l.detail.door === "schedule" && l.detail.hook === "(busy)" && l.detail.failed === true));
    setAutoHookBudgetForTests(null);
    await tick(new Date(at("09:00:00").getTime() + START_BUSY_RETRY_MS + 90_000));
    assert.equal(runsOf("daily").length, 0, "given up, not made up");
  } finally {
    p.done();
  }
});

test("a `once:` start asks too; busy, it is unmarked and fires on the next tick", async () => {
  const once = `---\nname: launch\ntrigger: once\nat: ${DAY}T09:00:00Z\nhooks: [gate]\n---\n1. [[a]] — go\n`;
  const p = project({ launch: once }, `export default (s) => s.door === "schedule" ? { allow: true } : { refuse: "no" }`);
  try {
    setAutoHookBudgetForTests(0);
    await tick(at("09:00:10"));
    assert.equal(runsOf("launch").length, 0);
    assert.deepEqual(Object.keys(p.state().lastFired).filter((k) => k.startsWith("acme/desk/launch")), [], "unmarked");
    setAutoHookBudgetForTests(null);
    await tick(at("09:00:40"));
    assert.equal(runsOf("launch").length, 1);
  } finally {
    p.done();
  }
});

test("a watched page's change asks its hooks with the page as the task (door watch); refused, no run; busy, its last reading is put back and asked again", async () => {
  const watch = `---\nname: page\ntrigger: watch\nurl: https://watched.example/\nevery: 60\neffort: high\nhooks: [gate]\n---\n1. [[a]] — read it\n`;
  const p = project({ page: watch }, `export default (s) => s.door === "watch" && s.task.includes("v2") && !s.task.includes("forbidden") ? { allow: true } : { refuse: "not this change" }`);
  try {
    let body = "v1";
    setWatchReadForTests(async () => body);
    await tick(at("08:00:05")); // first reading
    body = "v2 forbidden";
    await tick(at("08:01:10"));
    assert.equal(runsOf("page").length, 0, "refused");
    assert.match(JSON.stringify(said("page")), /not this change/);
    assert.ok(p.audit().some((l) => l.action === "run.start_refused" && l.detail.door === "watch"));
    body = "v2 fine";
    setAutoHookBudgetForTests(0);
    await tick(at("08:02:10"));
    assert.equal(runsOf("page").length, 0, "busy");
    const kept = p.state().watches?.["acme/desk/page"]?.hash;
    setAutoHookBudgetForTests(null);
    await tick(at("08:02:40"));
    assert.deepEqual(runsOf("page").map(run => run.effortOverride), ["high"], "the change starts with the admitted effort");
    assert.notEqual(p.state().watches?.["acme/desk/page"]?.hash, kept, "and the reading moves on");
  } finally {
    p.done();
  }
});

test("debounced watch, chained and storage bursts are asked once when they fire, with the final task and the count", async () => {
  const gated = (name: string, trigger: string) => `---\nname: ${name}\ntrigger: ${trigger}\n${trigger === "watch" ? "url: https://w.example/\n" : trigger === "flow" ? "after: [[flow:up]]\n" : "path: in/\n"}debounce: 1\nhooks: [gate]\n---\n1. [[a]] — go\n`;
  const p = project({ up: "---\nname: up\n---\n1. [[a]] — up\n", w: gated("w", "watch"), c: gated("c", "flow"), s: gated("s", "storage") }, `export default (s) => s.caller.kind === "unattributed" && s.collapsed === 2 && s.task.includes("last") ? { refuse: s.door } : { refuse: "unexpected: " + s.door }`);
  try {
    const now = Date.now();
    for (const [flow, tag] of [["w", "watched_content"], ["c", "previous_run"], ["s", "storage_event"]] as const) {
      // The fingerprint of the checks its events passed, as the gate keeps it.
      const r = await doorRevisionNow("acme", "desk", parseFlow(`${flow}.md`, fs.readFileSync(path.join(p.root, "acme/workspaces/desk/flows", `${flow}.md`), "utf8")), tag);
      assert.ok("revision" in r);
      await mergeBurst("acme", "desk", flow, { firesAt: now - 1_000, arrivedAt: now - 2_000, body: "first", tag, deliveryRevision: r.revision });
      await mergeBurst("acme", "desk", flow, { firesAt: now - 1_000, arrivedAt: now - 1_000, body: "last", tag, deliveryRevision: r.revision });
    }
    await tick(new Date(now + 23 * 60_000));
    for (const [flow, door] of [["w", "watch"], ["c", "flow"], ["s", "storage"]] as const) {
      assert.equal(runsOf(flow).length, 0, flow);
      assert.ok(p.audit().some((l) => l.action === "run.start_refused" && l.detail.door === door && l.detail.reason === door), `${flow}: asked as ${door} — ${JSON.stringify(p.audit())}`);
    }
  } finally {
    p.done();
  }
});

test("a chained run asks once (door flow) through the queue; refused, in the trigger and audit history; a resume asks nothing", async (t) => {
  const p = project({
    up: "---\nname: up\n---\n1. [[a]] — up\n",
    next: "---\nname: next\ntrigger: flow\nafter: [[flow:up]]\noverlap: queue\nhooks: [gate]\n---\n1. [[a]] — next\n",
  }, `export default (s) => s.door === "flow" && s.task.includes("status: completed") ? { allow: true } : { refuse: "failed runs stop here" }`);
  const asked = t.mock.method(console, "log");
  const allowed = () => asked.mock.calls.filter((c) => String(c.arguments[0]).includes("run.start_allowed")).length;
  try {
    const ended = (id: string, status: "completed" | "failed"): RunRecord => ({ id, flow: "up", tags: [], status, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [{ agent: "a", instruction: "x", group: 1, optional: false, status, events: [], result: "done", costUsd: 0 }] } as unknown as RunRecord);
    const [made] = await fireChainedFlows("acme", "desk", ended("run-u1", "completed"));
    assert.ok(made);
    assert.equal(allowed(), 1, "asked once for one chained run");
    // Chained on any ending now, so a failed run's chain reaches the hook, which refuses it.
    fs.writeFileSync(path.join(p.root, "acme/workspaces/desk/flows/next.md"), "---\nname: next\ntrigger: flow\nafter: [[flow:up]]\non: any\noverlap: queue\nhooks: [gate]\n---\n1. [[a]] — next\n");
    assert.deepEqual(await fireChainedFlows("acme", "desk", ended("run-u2", "failed")), []);
    assert.equal(runsOf("next").length, 1);
    assert.match(JSON.stringify(said("next")), /failed runs stop here/);
    assert.ok(p.audit().some((l) => l.action === "run.start_refused" && l.detail.door === "flow" && l.detail.hook === "gate"));
    // An approval or a wait resuming is the same run: no new start, no ask.
    const before = allowed();
    writeRun("acme", "desk", { ...ended("run-parked", "completed"), id: "run-parked", flow: "next", status: "awaiting-approval", finishedAt: undefined } as unknown as RunRecord);
    await enqueueResume("acme", "desk", "run-parked");
    assert.equal(allowed(), before, "a resume asks nothing");
  } finally {
    p.done();
  }
});

test("an eval case through the queue asks (door eval, its test flag): refused, the case is not run, no run, in the audit history", async () => {
  const p = project({}, `export default (s) => ({ refuse: "door " + s.door + " test " + s.test })`);
  try {
    const info = { name: "q", file: "q.md", agent: "a", flow: null, cases: [{ name: "c", task: "say hi", expect: [{ type: "contains", value: "hi" }] }] } as unknown as EvalInfo;
    const r = await runEval("acme", "desk", info);
    assert.equal(r.cases[0]!.runId, null);
    assert.equal(r.cases[0]!.error, "not run — refused by the run.before hook gate: door eval test true — nothing was started");
    const live = await runEval("acme", "desk", { ...info, live: true } as EvalInfo);
    assert.match(live.cases[0]!.error ?? "", /door eval test false/);
    assert.equal(listRuns("acme", "desk").length, 0, "no run made");
    assert.ok(p.audit().some((l) => l.action === "run.start_refused" && l.detail.door === "eval" && (l.detail.target as { kind: string }).kind === "agent"));
  } finally {
    p.done();
  }
});

test("a tick of many due flows: the scheduler reads each one's file once, not the project's every flow for each (Codex)", async (t) => {
  const flows: Record<string, string> = {};
  for (let i = 0; i < 20; i++) flows[`d${String(i).padStart(2, "0")}`] = daily(`d${String(i).padStart(2, "0")}`);
  const p = project(flows, `export default () => ({ allow: true })`);
  try {
    await tick(at("08:00:05"));
    const read = t.mock.method(fs, "readFileSync");
    await tick(at("09:00:10"));
    // The reads of the flow as deployed, for its run.before hooks (the catalogue's and the run's own are apart).
    const flowReads = read.mock.calls.filter((c) => /\/flows\/[^/]+\.md$/.test(String(c.arguments[0])) && /\bdeployedFlow\b/.test(c.stack?.stack ?? "")).length;
    assert.equal(runsOf("d00").length, 1);
    assert.equal(flowReads, 20, `flow files read as deployed ${flowReads} times for 20 due flows`);
  } finally {
    p.done();
  }
});

test("a schedule's fire runs the flow as deployed, steps and hooks from one read: a stale catalogue's removed steps never run, and a flow no longer scheduled does not fire (Codex)", async () => {
  const old = `---\nname: daily\ntrigger: schedule\nschedule: "0 9 * * *"\nhooks: [gate]\n---\n1. [[a]] — the old step\n`;
  const p = project({ daily: old, gone: daily("gone", false) }, `export default () => ({ refuse: "the old step is guarded" })`);
  try {
    await tick(at("08:58:05")); // the catalogue holds the old, guarded flow (no rescan before 09:00:10)
    // A deploy the catalogue has not heard of: new step, no hook; and `gone` is manual now.
    fs.writeFileSync(path.join(p.root, "acme/workspaces/desk/flows/daily.md"), daily("daily", false).replace("— go", "— the new step"));
    fs.writeFileSync(path.join(p.root, "acme/workspaces/desk/flows/gone.md"), "---\nname: gone\n---\n1. [[a]] — go\n");
    await tick(at("09:00:10"));
    const runs = runsOf("daily");
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0]!.steps.map((s) => s.instruction), ["the new step"], "the deployed steps, never the catalogue's");
    assert.equal(runsOf("gone").length, 0, "no longer a schedule: not fired");
  } finally {
    p.done();
  }
});

test("a busy fire past the retry window is given up before it is admitted, even when the next tick has room (Codex)", async () => {
  const p = project({ daily: daily("daily") }, `export default () => ({ allow: true })`);
  try {
    await tick(at("08:00:05"));
    setAutoHookBudgetForTests(0);
    await tick(at("09:00:10")); // busy: put back
    setAutoHookBudgetForTests(null); // room again, but only after the window
    await tick(new Date(at("09:00:00").getTime() + START_BUSY_RETRY_MS + 30_000));
    assert.equal(runsOf("daily").length, 0, "never made late");
    assert.match(JSON.stringify(said("daily")), /too busy to be asked for 5 minutes/);
  } finally {
    p.done();
  }
});

test("a watched change busy past the retry window is given up before it is admitted, even when the next tick has room (Codex)", async () => {
  const watch = `---\nname: page\ntrigger: watch\nurl: https://watched.example/\nevery: 60\nhooks: [gate]\n---\n1. [[a]] — read it\n`;
  const p = project({ page: watch }, `export default () => ({ allow: true })`);
  try {
    let body = "A";
    setWatchReadForTests(async () => body);
    await tick(at("08:00:05"));
    body = "B";
    setAutoHookBudgetForTests(0);
    await tick(at("08:01:10")); // busy: the reading put back
    setAutoHookBudgetForTests(null);
    await tick(new Date(at("08:01:10").getTime() + START_BUSY_RETRY_MS + 30_000)); // the same B, room again, past the window
    assert.equal(runsOf("page").length, 0, "never made late");
    assert.match(JSON.stringify(said("page")), /too busy to be asked for 5 minutes/);
  } finally {
    p.done();
  }
});

test("a watch's busy retry belongs to its reading: a newer change is a new start, and a page that went back clears it (Codex)", async () => {
  const watch = `---\nname: page\ntrigger: watch\nurl: https://watched.example/\nevery: 60\nhooks: [gate]\n---\n1. [[a]] — read it\n`;
  const p = project({ page: watch }, `export default () => ({ allow: true })`);
  try {
    let body = "A";
    setWatchReadForTests(async () => body);
    await tick(at("08:00:05"));
    body = "B";
    setAutoHookBudgetForTests(0);
    await tick(at("08:01:10")); // B busy
    const startedB = said("page").filter((e) => e.outcome === "started").length;
    body = "C";
    setAutoHookBudgetForTests(null);
    await tick(at("08:02:10")); // C, a new change, starts
    assert.equal(runsOf("page").length, 1);
    assert.equal(said("page").filter((e) => e.outcome === "started").length, startedB + 1, "C's start is in its history");
    // B busy again, then the page goes back to what it was before B; much later B comes again, busy.
    body = "B";
    setAutoHookBudgetForTests(0);
    await tick(at("08:03:10"));
    body = "C";
    setAutoHookBudgetForTests(null);
    await tick(at("08:04:10")); // back to C: no change, nothing to retry
    body = "B";
    setAutoHookBudgetForTests(0);
    await tick(at("08:30:10"));
    assert.doesNotMatch(JSON.stringify(said("page")), /too busy to be asked/, "a fresh busy, not the stale clock of an earlier B");
  } finally {
    p.done();
  }
});

test("a busy fire is put back only while the schedule still holds what this tick wrote: a newer holder's fire stays (Codex)", async (t) => {
  const p = project({ daily: daily("daily") }, `export default () => ({ allow: true })`);
  try {
    await tick(at("08:00:05"));
    setAutoHookBudgetForTests(0);
    const newer = at("09:00:20").toISOString();
    const file = path.join(p.root, "schedule.json");
    // Another scheduler (this tick outlived its lease) consumes the fire meanwhile.
    const log = console.log;
    t.mock.method(console, "log", (...a: unknown[]) => {
      if (String(a[0]).includes("scheduler.start_hooks_busy")) {
        const s = JSON.parse(fs.readFileSync(file, "utf8"));
        s.lastFired["acme/desk/daily"] = newer;
        fs.writeFileSync(file, JSON.stringify(s));
      }
      log(...a);
    });
    await tick(at("09:00:10"));
    assert.equal(p.state().lastFired["acme/desk/daily"], newer, "the newer holder's cursor is kept");
  } finally {
    p.done();
  }
});

test("immediate chain and storage triggers pin deployed effort, including an unset default", async () => {
  const p = project({
    up: "---\nname: up\n---\n1. [[a]] — up\n",
    next: "---\nname: next\ntrigger: flow\nafter: [[flow:up]]\neffort: high\n---\n1. [[a]] — next\n",
    upload: "---\nname: upload\ntrigger: storage\npath: incoming/\n---\n1. [[a]] — read it\n",
  }, "export default () => ({ allow: true })");
  try {
    const finished = {
      id: "run-up", flow: "up", tags: [], status: "completed",
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [],
    } as unknown as RunRecord;
    assert.equal((await fireChainedFlows("acme", "desk", finished)).length, 1);
    assert.equal((await fireStorageTriggers("acme", "desk", ["incoming/file.txt"], "api")).length, 1);
    assert.deepEqual(runsOf("next").map(run => run.effortOverride), ["high"]);
    assert.deepEqual(runsOf("upload").map(run => run.effortOverride), [null]);
  } finally {
    p.done();
  }
});

test("a watch recovers the changed page after its cursor was saved", async t => {
  const watch = "---\nname: page\ntrigger: watch\nurl: https://watched.example/\nevery: 60\n---\n1. [[a]] — read it\n";
  const p = project({ page: watch }, "");
  try {
    let body = "first page";
    setWatchReadForTests(async () => body);
    await tick(at("08:00:05"));
    body = "changed page";
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      rename(...args);
      if (args[1] === path.join(p.root, "schedule.json")) throw Error("interrupted watch");
    });
    await assert.rejects(tick(at("08:01:10")), /interrupted watch/);
    hook.mock.restore();
    await tick(at("08:01:10"));
    await tick(at("08:01:10"));
    assert.equal(runsOf("page").length, 1);
  } finally {
    p.done();
  }
});

test("replaying a watch after its debounce write counts the change once", async t => {
  const file = "---\nname: page\ntrigger: watch\nurl: https://watched.example/\nevery: 60\ndebounce: 300\n---\n1. [[a]] — go\n";
  const p = project({ page: file }, "");
  try {
    let body = "v1";
    setWatchReadForTests(async () => body);
    await tick(at("08:00:05"), { tenant: "acme" });
    body = "v2";
    const rename = fs.renameSync;
    const hook = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      rename(...args);
      if (args[1] === path.join(p.root, "triggers.json")) throw Error("interrupted after debounce");
    });
    await tick(at("08:01:10"), { tenant: "acme" });
    hook.mock.restore();
    await tick(at("08:01:10"), { tenant: "acme" });
    const { getCursor } = await import("../src/flow-state.ts");
    assert.equal((await getCursor("acme", "desk", "page")).pending?.count, 1);
  } finally {
    p.done();
  }
});
