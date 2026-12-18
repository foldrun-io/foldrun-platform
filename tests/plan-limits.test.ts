// Plan limits, the open half (FOL-713 step 6): the refusal and its upgrade,
// the cron gap a write is judged by, and the scheduler holding an account
// to its plan (the first N scheduled flows, the shortest gap, an account
// whose plan cannot be read). No figure is in code: every test brings its own.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PLAN_LIMITS, PlanLimitRefused, allowedOf, assertCountRoom, countHasRoom, cronShortestGapMinutes, firstInWindow, largestCount, upgradeFor, type PlanLimitName, type PlanLimitValue, type PlanLimitsAnswer, type PlanTier } from "../src/plan-limits.ts";
import { findDueFlows, lastEligibleFireIn, scheduledAllowed, type WorkspaceFlows } from "../src/scheduler.ts";
import { parseCron } from "../../foldrun-core/src/cron.ts";
import type { ScheduleState } from "../src/flow-state.ts";
import type { FlowInfo } from "../../foldrun-core/src/store.ts";

const LOCKED: Record<PlanTier, Record<PlanLimitName, PlanLimitValue>> = {
  wallet: { teams_owned: 1, members: 1, projects: 1, api_keys: 2, scheduled_flows: 2, schedule_min_minutes: 60, a2a_publish: false, runs_at_once: 1, koder_sessions_at_once: 1, browsers_at_once: 1, compute_vcpu: 2, compute_memory_gib: 4, sandbox_vcpu: 2, sandbox_memory_gib: 4, run_minutes: 30, fast_lane: false, api_rate: 1, storage_gb: 0, fable_models: false },
  starter: { teams_owned: 1, members: 1, projects: 3, api_keys: 5, scheduled_flows: 5, schedule_min_minutes: 60, a2a_publish: false, runs_at_once: 2, koder_sessions_at_once: 1, browsers_at_once: 1, compute_vcpu: 2, compute_memory_gib: 4, sandbox_vcpu: 2, sandbox_memory_gib: 4, run_minutes: 30, fast_lane: false, api_rate: 1, storage_gb: 2, fable_models: false },
  pro: { teams_owned: 3, members: 5, projects: 10, api_keys: 20, scheduled_flows: 50, schedule_min_minutes: 5, a2a_publish: true, runs_at_once: 5, koder_sessions_at_once: 3, browsers_at_once: 3, compute_vcpu: 8, compute_memory_gib: 16, sandbox_vcpu: 4, sandbox_memory_gib: 8, run_minutes: 120, fast_lane: false, api_rate: 3, storage_gb: 5, fable_models: false },
  max: { teams_owned: 10, members: 20, projects: 50, api_keys: 100, scheduled_flows: 500, schedule_min_minutes: 1, a2a_publish: true, runs_at_once: 20, koder_sessions_at_once: 10, browsers_at_once: 10, compute_vcpu: 32, compute_memory_gib: 64, sandbox_vcpu: 8, sandbox_memory_gib: 32, run_minutes: 480, fast_lane: true, api_rate: 10, storage_gb: 25, fable_models: true },
};
const answer = (tier: PlanTier, extra: Partial<PlanLimitsAnswer> = {}): PlanLimitsAnswer => ({ on: true, tier, table: LOCKED, forSale: ["starter", "pro", "max"], planUrl: "https://dash.example/dashboard/billing/plans", ...extra });

test("no figure is written in the open registry: names, kinds and nouns only", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "../src/plan-limits.ts"), "utf8");
  const registry = src.slice(src.indexOf("export const PLAN_LIMITS"), src.indexOf("];", src.indexOf("export const PLAN_LIMITS")));
  assert.doesNotMatch(registry.replace(/a2a/gi, ""), /\d/);
  assert.equal(new Set(PLAN_LIMITS.map((d) => d.name)).size, PLAN_LIMITS.length);
});

test("a count past its figure is refused with plan_limit, the figures and the plan that has room", () => {
  assert.doesNotThrow(() => assertCountRoom(answer("starter"), "api_keys", 4));
  assert.throws(
    () => assertCountRoom(answer("starter"), "api_keys", 5),
    (e: unknown) => {
      const r = e as PlanLimitRefused;
      assert.ok(r instanceof PlanLimitRefused);
      assert.equal(r.status, 402);
      assert.equal(r.code, "plan_limit");
      assert.deepEqual(r.planLimit, { limit: "api_keys", plan: "starter", allowed: 5, current: 5, upgrade: { plan: "pro", allowed: 20, url: "https://dash.example/dashboard/billing/plans" } });
      assert.match(r.message, /the Starter plan includes 5 API keys and the organization has 5 — Pro includes 20/);
      return true;
    },
  );
  // Nothing refused while unset (limits off) or unlimited.
  assert.equal(countHasRoom(null, 99), true);
  assert.equal(countHasRoom("unlimited", 1e6), true);
  assert.doesNotThrow(() => assertCountRoom(null, "api_keys", 1e6));
});

test("slice 3: compute is an amount in its unit; more is more, and the next plan with more is offered", () => {
  const vcpu = PLAN_LIMITS.find((d) => d.name === "compute_vcpu")!;
  assert.equal(vcpu.kind, "amount");
  assert.equal(vcpu.unit, "vCPU");
  assert.equal(upgradeFor(answer("starter"), "compute_vcpu")?.plan, "pro");
  assert.equal(upgradeFor(answer("starter"), "sandbox_memory_gib", 16)?.plan, "max", "16 GiB in one sandbox: only Max");
  assert.equal(upgradeFor(answer("max"), "compute_vcpu"), null);
  assert.equal(allowedOf(answer("pro", { overrides: { sandbox_vcpu: 6 } }), "sandbox_vcpu"), 6);
});

test("slice 2: a lever the operator placed holds the account instead of its plan's figure, and offers no upgrade", () => {
  const a = answer("starter", { overrides: { runs_at_once: 7 } });
  assert.equal(allowedOf(a, "runs_at_once"), 7);
  assert.equal(allowedOf(a, "koder_sessions_at_once"), 1, "a limit with no lever placed keeps the plan's");
  assert.equal(upgradeFor(a, "runs_at_once", 8), null);
  assert.equal(upgradeFor(answer("starter"), "runs_at_once", 3)?.plan, "pro");
  assert.deepEqual(PLAN_LIMITS.filter((d) => d.waits).map((d) => d.name), ["runs_at_once", "koder_sessions_at_once", "browsers_at_once", "compute_vcpu", "compute_memory_gib"], "the limits that make work wait");
});

test("the upgrade offered is the smallest plan for sale that allows what was refused", () => {
  // A one-minute cron on Starter: only Max runs it, not Pro (Codex r2 #8).
  assert.equal(upgradeFor(answer("starter"), "schedule_min_minutes", 1)?.plan, "max");
  assert.equal(upgradeFor(answer("starter"), "schedule_min_minutes", 10)?.plan, "pro");
  // Members: Starter gives the wallet nothing more, so Pro is offered.
  assert.equal(upgradeFor(answer("wallet"), "members", 2)?.plan, "pro");
  assert.equal(upgradeFor(answer("wallet"), "a2a_publish")?.plan, "pro");
  // Pro not for sale: Max is.
  assert.equal(upgradeFor(answer("starter", { forSale: ["starter", "max"] }), "api_keys", 6)?.plan, "max");
  // The top plan, and an operator's own project count: nothing to buy.
  assert.equal(upgradeFor(answer("max"), "api_keys", 101), null);
  assert.equal(upgradeFor(answer("starter", { projectsOverride: 4 }), "projects", 5), null);
});

test("an operator's project count over the plan's: a positive figure, or unlimited", () => {
  assert.doesNotThrow(() => assertCountRoom(answer("wallet", { projectsOverride: "unlimited" }), "projects", 40));
  assert.throws(() => assertCountRoom(answer("max", { projectsOverride: 2 }), "projects", 2), PlanLimitRefused);
});

test("a person's accounts owned: the largest of their plans", () => {
  assert.equal(largestCount([1, 3, null]), 3);
  assert.equal(largestCount([10, "unlimited"]), "unlimited");
  assert.equal(largestCount([null, null]), null);
});

test("a cron's shortest gap: within a day and across midnight", () => {
  const gap = (c: string) => cronShortestGapMinutes(parseCron(c)!);
  assert.equal(gap("*/5 * * * *"), 5);
  assert.equal(gap("0 * * * *"), 60);
  assert.equal(gap("0 9 * * 1"), 1440);
  assert.equal(gap("4,5 * 1 * *"), 1); // Codex r2 #4: the 1st of a month is judged by its clock, not by the next week
  assert.equal(gap("55 23 * * *"), 1440);
  assert.equal(gap("0 0,23 * * *"), 60);
  // Two days in a row cannot fire: no step across midnight (Codex code r1 #9).
  assert.equal(gap("0 0,23 * * 1"), 1380);
  assert.equal(gap("0 0,23 * * 1,2"), 60);
  assert.equal(gap("0 0,23 1 * *"), 1380);
  assert.equal(gap("0 0,23 1,31 * *"), 60);
  // 31 January and 1 February: February cannot fire (Codex code r2 #7).
  assert.equal(gap("0,59 0,23 1,31 jan *"), 59);
  assert.equal(gap("0,59 0,23 1,31 jan,feb *"), 1);
  assert.equal(gap("0,59 0,23 1,31 apr,may *"), 59); // April has no 31st (Codex code r3 #5)
  assert.equal(gap("0,59 0,23 1,30 apr,may *"), 1);
});

test("the window rule: a cron as far apart as the minimum never loses a fire", () => {
  const t = (iso: string) => Date.parse(iso);
  assert.equal(firstInWindow(t("2026-12-04T10:00:00Z"), t("2026-12-04T09:00:00Z"), 60), true);
  assert.equal(firstInWindow(t("2026-12-04T10:05:00Z"), t("2026-12-04T10:00:00Z"), 60), false);
  assert.equal(firstInWindow(t("2026-12-04T10:00:00Z"), null, 60), true);
});

test("a late tick picks the window's first fire, not the held one after it (Codex r2 #5)", () => {
  const cron = parseCron("*/5 * * * *")!;
  const r = lastEligibleFireIn(cron, new Date("2026-12-04T09:59:00Z"), new Date("2026-12-04T10:06:00Z"), "UTC", 60);
  assert.equal(r.fire?.toISOString(), "2026-12-04T10:00:00.000Z");
  assert.equal(r.raw, true);
  // Only held fires in the span: nothing fires, and the span had fires.
  const h = lastEligibleFireIn(cron, new Date("2026-12-04T10:00:00Z"), new Date("2026-12-04T10:16:00Z"), "UTC", 60);
  assert.equal(h.fire, null);
  assert.equal(h.raw, true);
});

const flow = (name: string, schedule: string): FlowInfo => ({ name, trigger: "schedule", schedule, steps: [{ group: 1, agent: "a", instruction: "x" }] }) as unknown as FlowInfo;

test("past the count the first in project, then flow, order fire; the rest are consumed, never made up", () => {
  const flows: WorkspaceFlows[] = [
    { workspace: "b", flows: [flow("one", "* * * * *")] },
    { workspace: "a", flows: [flow("two", "* * * * *"), flow("one", "* * * * *")] },
  ];
  assert.deepEqual([...scheduledAllowed(flows, 2)!], ["a/one", "a/two"]);
  // Project then flow, each whole: "a" before "a-b" (Codex code r1 #13).
  assert.deepEqual([...scheduledAllowed([{ workspace: "a-b", flows: [flow("job", "* * * * *")] }, { workspace: "a", flows: [flow("job", "* * * * *")] }], 1)!], ["a/job"]);
  const now = new Date("2026-12-04T10:00:00Z");
  const last = new Date(now.getTime() - 60_000).toISOString();
  const state: ScheduleState = { lastFired: { "t/a/one": last, "t/a/two": last, "t/b/one": last } };
  const due = findDueFlows(now, state, ["t"], undefined, () => flows, () => false, false, true, () => ({ maxFlows: 2, minMinutes: null }));
  assert.deepEqual(due.map((d) => `${d.workspace}/${d.flow.name}`).sort(), ["a/one", "a/two"]);
  assert.equal(state.lastFired["t/b/one"], now.toISOString()); // consumed
});

test("a fire closer than the minimum is consumed; the next window's first fires", () => {
  const flows: WorkspaceFlows[] = [{ workspace: "w", flows: [flow("f", "*/5 * * * *")] }];
  const plan = () => ({ maxFlows: null, minMinutes: 60 });
  const state: ScheduleState = { lastFired: { "t/w/f": "2026-12-04T10:00:30.000Z" } };
  const at = new Date("2026-12-04T10:05:00Z");
  assert.equal(findDueFlows(at, state, ["t"], undefined, () => flows, () => false, false, true, plan).length, 0);
  assert.equal(state.lastFired["t/w/f"], at.toISOString());
  const next = new Date("2026-12-04T11:00:00Z");
  state.lastFired["t/w/f"] = "2026-12-04T10:55:30.000Z";
  assert.equal(findDueFlows(next, state, ["t"], undefined, () => flows, () => false, false, true, plan).length, 1);
});

test("an account whose plan cannot be read: nothing consumed, others go on (Codex r1 #9)", () => {
  const flows = (t: string): WorkspaceFlows[] => [{ workspace: "w", flows: [flow(`f-${t}`, "* * * * *")] }];
  const now = new Date("2026-12-04T10:00:00Z");
  const last = new Date(now.getTime() - 60_000).toISOString();
  const state: ScheduleState = { lastFired: { "bad/w/f-bad": last, "good/w/f-good": last } };
  const due = findDueFlows(now, state, ["bad", "good"], undefined, flows, () => false, false, true, (t) => (t === "bad" ? "unreadable" : null));
  assert.deepEqual(due.map((d) => d.tenant), ["good"]);
  assert.equal(state.lastFired["bad/w/f-bad"], last);
});
