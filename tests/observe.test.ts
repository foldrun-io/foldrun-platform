// The observability report, and the honesty rules it must not lose:
// percentiles only over enough samples, latency only where it was measured,
// counts a reader can check against the run they came from.
//
//   node --test tests/observe.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { observeWorkspace, parseToolLog, sampled } from "../src/observe.ts";

function withRuns(runs: object[], run: (tenant: string, ws: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-observe-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const dir = path.join(root, "acme/workspaces/desk/runs");
    fs.mkdirSync(dir, { recursive: true });
    // Named by id, as writeRun names them: observe reads each run by its id.
    runs.forEach((r) => fs.writeFileSync(path.join(dir, `${(r as { id: string }).id}.json`), JSON.stringify(r)));
    run("acme", "desk");
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const NOW = new Date("2026-08-30T12:00:00Z");
const at = (daysAgo: number, extraMs = 0) =>
  new Date(NOW.getTime() - daysAgo * 86_400_000 + extraMs).toISOString();

const step = (agent: string, over: object = {}) => ({
  agent,
  instruction: "work",
  group: 1,
  optional: false,
  status: "completed",
  attempts: 1,
  costUsd: 0.01,
  tokens: { input: 100, output: 20 },
  computeSecs: 3,
  events: [],
  result: "done",
  ...over,
});

const run = (id: string, daysAgo: number, steps: object[], over: object = {}) => ({
  id,
  flow: "publish",
  status: "completed",
  startedAt: at(daysAgo),
  finishedAt: at(daysAgo, 20_000),
  steps,
  ...over,
});

// --------------------------------------------------------------- sampling

test("a percentile over a handful of runs is not reported as one", () => {
  const few = sampled([1, 2, 3]);
  assert.equal(few.n, 3);
  assert.equal(few.p50, null, "three samples do not make a median worth printing");
  assert.equal(few.max, 3, "the worst one is still a fact");

  const enough = sampled([1, 2, 3, 4, 100]);
  assert.equal(enough.n, 5);
  assert.equal(enough.p50, 3);
  assert.equal(enough.max, 100);
});

// ---------------------------------------------------------- tool log lines

test("script and API outcome lines parse; prose does not", () => {
  assert.deepEqual(parseToolLog("script: ads_summary(customer_id=123) → exit 0 (412ms, sandbox)"), {
    kind: "script",
    name: "ads_summary",
    ok: true,
    ms: 412,
  });
  assert.deepEqual(parseToolLog("script: wordcount() → exit 1 (90ms, docker)"), {
    kind: "script",
    name: "wordcount",
    ok: false,
    ms: 90,
  });
  assert.deepEqual(parseToolLog("api: GET /v18/customers?… → 200 (91ms)"), {
    kind: "api",
    name: "GET /v18/customers?…",
    ok: true,
    ms: 91,
  });
  assert.equal(parseToolLog("api: POST /emails → 401 (55ms)")!.ok, false);
  assert.equal(parseToolLog("secret GSC_IMPERSONATE ← workspace scope"), null);
  assert.equal(parseToolLog("isolation: k8s"), null);
});

// ------------------------------------------------------------- the report

test("agents roll up: failures, retries, skips, cost — and failures carry their own words", () =>
  withRuns(
    [
      run("r1", 1, [
        step("writer"),
        step("writer", { attempts: 3 }),
        step("checker", {
          status: "failed",
          attempts: 2,
          events: [{ t: at(1, 9000), type: "error", text: "verify: exit 1 — count was 3" }],
        }),
      ]),
      run("r2", 2, [step("writer"), step("checker", { status: "skipped", skipReason: "when: no BUG marker" })], {
        status: "failed",
      }),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      assert.equal(o.runs, 2);
      assert.equal(o.failedRuns, 1);
      assert.equal(o.steps, 5);

      const writer = o.agents.find((a) => a.agent === "writer")!;
      assert.equal(writer.steps, 3);
      assert.equal(writer.retried, 1, "attempts > 1 is a retry");
      assert.equal(writer.failed, 0);

      const checker = o.agents.find((a) => a.agent === "checker")!;
      assert.equal(checker.failed, 1);
      assert.equal(checker.skipped, 1);

      // The failure list quotes the step's own error, newest first.
      assert.equal(o.failures.length, 1);
      assert.equal(o.failures[0].agent, "checker");
      assert.match(o.failures[0].text, /verify: exit 1/);
      assert.equal(o.failures[0].attempts, 2);
    },
  ));

test("tool latency is reported only where the tool measured it", () =>
  withRuns(
    [
      run("r1", 1, [
        step("writer", {
          events: [
            // A built-in: counted, never timed — the gap to the next event
            // includes the model thinking, and is not this tool's latency.
            { t: at(1, 1000), type: "tool", text: "Read" },
            // A script tool: the tool event counts it, its own log line times it.
            { t: at(1, 2000), type: "tool", text: "mcp__foldrun_scripts__wordcount" },
            { t: at(1, 3000), type: "info", text: "script: wordcount(text=hi) → exit 0 (52ms, sandbox)" },
            { t: at(1, 4000), type: "tool", text: "mcp__foldrun_scripts__wordcount" },
            { t: at(1, 5000), type: "info", text: "script: wordcount(text=ho) → exit 1 (61ms, sandbox)" },
          ],
        }),
      ]),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);

      const read = o.tools.find((t) => t.name === "Read")!;
      assert.equal(read.calls, 1);
      assert.equal(read.measured, 0, "built-ins have no measured duration");
      assert.equal(read.ms.max, null);

      const wc = o.tools.find((t) => t.name === "wordcount")!;
      assert.equal(wc.calls, 2, "counted by tool events, not double-counted from log lines");
      assert.equal(wc.measured, 2);
      assert.equal(wc.errors, 1, "exit 1 is an error");
      assert.equal(wc.ms.max, 61);
      assert.deepEqual(wc.agents, ["writer"], "blast radius: who calls it");
    },
  ));

test("a call is counted once from its pair; result sizes, turns and prompt size roll up", () =>
  withRuns(
    [
      run("r1", 1, [
        step("reader", {
          turns: 9,
          systemPromptChars: 4000,
          events: [
            // The pair a call leaves since 1 Oct: the call, then its completion with `ms` and the result size.
            { t: at(1, 1000), type: "tool", text: "Read", call: "c1" },
            { t: at(1, 1500), type: "tool", text: "Read", call: "c1", ms: 500, bytes: 52_000 },
            { t: at(1, 2000), type: "tool", text: "Read", call: "c2" },
            { t: at(1, 2100), type: "tool", text: "Read", call: "c2", ms: 100, bytes: 800 },
          ],
        }),
        step("reader", { turns: 3, systemPromptChars: 4000 }),
      ]),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      const read = o.tools.find((t) => t.name === "Read")!;
      assert.equal(read.calls, 2, "two calls, not four events");
      assert.equal(read.resultChars, 52_800);
      assert.equal(read.heavyCalls, 1, "one result over 10k characters");
      assert.equal(read.resultSize.max, 52_000);
      const reader = o.agents.find((a) => a.agent === "reader")!;
      assert.equal(reader.turns.n, 2);
      assert.equal(reader.turns.max, 9);
      assert.equal(reader.systemPromptChars.max, 4000);
    },
  ));

test("the window is a window: older runs do not leak in", () =>
  withRuns(
    [run("recent", 2, [step("writer")]), run("ancient", 40, [step("writer"), step("writer")])],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      assert.equal(o.runs, 1);
      assert.equal(o.steps, 1);
      const wide = observeWorkspace(tenant, ws, 90, NOW);
      assert.equal(wide.runs, 2);
      assert.equal(wide.steps, 3);
    },
  ));

test("a workspace with no runs reports zeros, not an error", () =>
  withRuns([], (tenant, ws) => {
    const o = observeWorkspace(tenant, ws, 30, NOW);
    assert.equal(o.runs, 0);
    assert.deepEqual(o.agents, []);
    assert.deepEqual(o.failures, []);
  }));

test("an API tool's untimed error lines still count as calls", () =>
  withRuns(
    [
      run("r1", 1, [
        step("emailer", {
          events: [
            // Found on a real box: two error lines and no timed success made
            // the report say calls=1, errors=2 — errors exceeding calls.
            { t: at(1, 1000), type: "info", text: "api: POST /emails → error: fetch failed" },
            { t: at(1, 2000), type: "info", text: "api: POST /emails → error: fetch failed" },
            { t: at(1, 3000), type: "info", text: "api: POST /emails → 200 (140ms)" },
          ],
        }),
      ]),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      const t = o.tools.find((x) => x.name === "POST /emails")!;
      assert.equal(t.calls, 3, "every log line is a call — an API tool has no other record");
      assert.equal(t.errors, 2);
      assert.equal(t.measured, 1);
      assert.ok(t.errors <= t.calls, "errors can never exceed calls");
    },
  ));

test("start-up rolls up phase by phase: each phase's own share, and when it ended", () =>
  withRuns(
    [
      run("r1", 1, [1, 2, 3, 4, 5].map((k) =>
        step("writer", { startup: { services: 0.1 * k, ready: 1 + 0.1 * k, go: 3 + 0.1 * k, model: 6 + k } }),
      )),
      // a step from before the marks, and an in-process one, count nowhere
      run("r2", 1, [step("writer"), step("writer", { startup: null })]),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      assert.deepEqual(o.startup.map((p) => p.phase), ["services", "ready", "go", "model"]);
      const ready = o.startup.find((p) => p.phase === "ready")!;
      assert.equal(ready.took.n, 5);
      assert.equal(ready.took.p50, 1); // ready - services is 1 on every step
      const model = o.startup.find((p) => p.phase === "model")!;
      assert.equal(model.at.p50, 9);
      assert.equal(model.at.max, 11);
      // took is the gap since go: 6+k − (3+0.1k)
      assert.ok(Math.abs(model.took.p50! - (9 - 3.3)) < 1e-9);
    },
  ));

test("FOL-74: an overlapped cold start gives each phase its own share — services a parallel lane, go after it", () =>
  withRuns(
    [
      // five cold steps: the search pod booted beside the step pod and was up
      // at 8s, after ready and files; go was held for it
      run("r1", 1, [1, 2, 3, 4, 5].map(() =>
        step("writer", { startup: { services: 8, room: 0.1, applied: 0.5, ready: 3, files: 4, go: 8.1, model: 11 } }),
      )),
      // and one warm one, services first, in line
      run("r2", 1, [step("writer", { startup: { services: 0.2, room: 0.3, applied: 0.7, ready: 3, files: 4, go: 4.1, model: 7 } })]),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      const by = (phase: string) => o.startup.find((p) => p.phase === phase)!;
      assert.deepEqual(o.startup.map((p) => p.phase), ["services", "room", "applied", "ready", "files", "go", "model"]);
      assert.equal(by("services").parallel, 5, "the five cold steps ran it alongside the pod");
      assert.equal(by("services").took.p50, 8);
      assert.equal(by("services").from.max, 0);
      // the phases it overlapped are their own gaps, not +0.00s
      assert.equal(by("room").took.p50, 0.1);
      assert.equal(by("room").from.p50, 0);
      assert.equal(by("ready").took.p50, 2.5);
      assert.equal(by("files").took.p50, 1);
      // go starts once services is up: held 4s, then its own 0.1s
      const go = by("go");
      assert.ok(Math.abs(go.took.p50! - 0.1) < 1e-9);
      assert.equal(go.from.p50, 8);
      assert.equal(go.waited.p50, 4);
      assert.equal(go.waited.n, 6);
      assert.equal(by("room").parallel, 0);
      // totals and "done by" are the marks, as before
      assert.equal(by("model").at.p50, 11);
      assert.ok(Math.abs(by("model").took.p50! - 2.9) < 1e-9);
    },
  ));

test("a window with no marked steps has no start-up rows", () =>
  withRuns([run("r1", 1, [step("writer")])], (tenant, ws) => {
    assert.deepEqual(observeWorkspace(tenant, ws, 30, NOW).startup, []);
  }));

test("FOL-54: money is what was charged — the ledger's line and its agent split; list price only for a run not settled", () =>
  withRuns(
    [
      run("settled", 1, [step("writer"), step("editor")]),
      run("fresh", 1, [step("writer")]),
      run("stopped", 1, [step("writer")], { status: "stopped" }),
    ],
    (tenant, ws) => {
      const charges = { usd: new Map([["settled", 2], ["stopped", 0.5]]), agents: new Map([["settled", { writer: 1.5, editor: 0.5 }], ["stopped", { writer: 0.5 }]]) };
      const o = observeWorkspace(tenant, ws, 30, NOW, charges);
      const writer = o.agents.find((a) => a.agent === "writer")!;
      const editor = o.agents.find((a) => a.agent === "editor")!;
      assert.equal(editor.chargedUsd, 0.5, "the ledger's split, not a share of token cost");
      // The one unsettled run, at list price: what is left of the total.
      const freshList = o.chargedUsd - 2.5;
      assert.ok(freshList > 0, "an unsettled run is estimated, not free");
      assert.ok(Math.abs(writer.chargedUsd - (1.5 + 0.5 + freshList)) < 1e-9, "the unsettled run is the writer's at list price");
      assert.ok(Math.abs(o.flows[0]!.chargedUsd - o.chargedUsd) < 1e-9);
      assert.ok(Math.abs(o.days.reduce((n, d) => n + d.chargedUsd, 0) - o.chargedUsd) < 1e-9, "the days add up to the total");
      assert.equal(o.tally.stopped, 1);
      assert.equal(o.failedRuns, 0, "a person's stop is not a failure");
    },
  ));

// FOL-54 guarded a per-run fee priced once per agent. There is no per-run fee
// or least charge any more (owner LOCK, 3 Dec 2026), so a run's price is
// linear in what its steps used and the agents' shares sum to it.
test("FOL-54: an unsettled run's estimate is split across its agents and sums to the run's", () =>
  withRuns([run("fresh", 1, [step("writer"), step("editor"), step("writer")])], (tenant, ws) => {
    const o = observeWorkspace(tenant, ws, 30, NOW);
    const shares = o.agents.reduce((n, a) => n + a.chargedUsd, 0);
    assert.ok(o.chargedUsd > 0);
    assert.ok(Math.abs(shares - o.chargedUsd) < 1e-6, `agents ${shares} vs run ${o.chargedUsd}`);
    // Each agent its own part, in whole micro-dollars: the writer ran two of
    // the three like steps, the editor one (sub-cent splits:
    // health-and-spend.test.ts).
    const of = (name: string) => Math.round((o.agents.find((a) => a.agent === name)?.chargedUsd ?? 0) * 1e6);
    const run = Math.round(o.chargedUsd * 1e6);
    assert.equal(of("writer") + of("editor"), run);
    assert.ok(Math.abs(of("writer") - 2 * of("editor")) <= 1, `writer ${of("writer")} editor ${of("editor")}`);
    // An unsettled charge of five micro-dollars: the run's figure split
    // (3.33 → 3, 1.67 → 2), never each agent priced on its own (Codex r3).
    const tiny = observeWorkspace(tenant, ws, 30, NOW, { usd: new Map(), agents: new Map(), chargeOf: () => ({ usd: 0.000005, settled: false }) });
    const ofTiny = (name: string) => Math.round((tiny.agents.find((a) => a.agent === name)?.chargedUsd ?? 0) * 1e6);
    assert.equal(Math.round(tiny.chargedUsd * 1e6), 5);
    assert.equal(ofTiny("writer"), 3);
    assert.equal(ofTiny("editor"), 2);
  }));

test("FOL-608: a customer's script and a built-in with the same name are two rows, each with its own qualified tool", () =>
  withRuns(
    [
      run("r1", 1, [
        step("writer", {
          events: [
            { t: at(1, 1000), type: "tool", text: "mcp__foldrun_ask__ask_person" },
            { t: at(1, 2000), type: "tool", text: "mcp__foldrun_scripts__ask_person" },
            { t: at(1, 3000), type: "info", text: "script: ask_person(q=hi) → exit 1 (40ms, sandbox)" },
          ],
        }),
      ]),
    ],
    (tenant, ws) => {
      const o = observeWorkspace(tenant, ws, 30, NOW);
      const script = o.tools.find((t) => t.tool === "mcp__foldrun_scripts__ask_person")!;
      const builtin = o.tools.find((t) => t.tool === "mcp__foldrun_ask__ask_person")!;
      assert.ok(script && builtin, "two rows");
      assert.equal(script.name, "ask_person", "name is as before, without foldrun's scripts prefix");
      assert.equal(script.calls, 1);
      assert.equal(script.errors, 1, "the script's outcome line joins its own row");
      assert.equal(script.measured, 1);
      assert.equal(builtin.errors, 0, "never the built-in's");
      assert.equal(builtin.calls, 1);
    },
  ));

test("a step a rerun kept, or a kept answer, counts once: in the run that did it", () =>
  withRuns(
    [
      run("first", 3, [step("writer", { costUsd: 0.02, tokens: { input: 4000, output: 784 }, executionId: "e1", executionRun: "first", executionsHere: ["e1"], tries: [{ attempt: 1, execution: "e1", costUsd: 0.02, tokens: { input: 4000, output: 784 }, computeSecs: 3 }] })]),
      run("again", 2, [step("writer", { costUsd: 0.02, tokens: { input: 4000, output: 784 }, carriedFrom: "first", executionId: "e1", executionRun: "first" }), step("editor")]),
      run("answered", 1, [step("writer", { costUsd: 0.02, tokens: { input: 4000, output: 784 }, reusedFrom: "first" })]),
    ],
    (t, w) => {
      const o = observeWorkspace(t, w, 30, NOW);
      const writer = o.agents.find((a) => a.agent === "writer")!;
      assert.equal(writer.steps, 1);
      assert.equal(writer.inputTokens + writer.outputTokens, 4784);
      assert.equal(Math.round(writer.costUsd * 1000), 20);
      assert.equal(o.agents.find((a) => a.agent === "editor")!.steps, 1);
      assert.equal(o.runs, 3);
    },
  ));
