// The start check's decision (In/Out S3), shared by every door: the web
// routes (server/start-hooks.ts, which turns it into an answer and an audit
// line) and the scheduler's debounced burst (scheduler.ts). Resolves the
// account's, the project's and the target's run.before hooks and asks them in the
// sandboxed engine; none named, nothing runs.

import { hookNames } from "../../foldrun-core/src/hooks.ts";
import { resolveStartHooks, runStartHooks, startTask, type AutoStart, type StartCaller, type StartDoor, type StartInput } from "../../foldrun-core/src/start-hooks.ts";
import fs from "node:fs";
import path from "node:path";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { auditLog, orm } from "./orm.ts";

export interface StartCheck {
  tenant: string;
  workspace: string;
  door: StartDoor;
  target: { kind: "flow" | "agent"; name: string };
  /** The flow's or agent's own `hooks:` as written. */
  targetHooks?: unknown;
  /** Who is starting it, or how to find out: looked up only when a run.before hook will run. */
  caller: StartCaller | (() => Promise<StartCaller>);
  task?: string;
  inputs?: string[];
  test?: boolean;
  customer?: string;
  rerunOf?: string;
  from?: number;
  collapsed?: number;
  /** The target's own hooks the caller already treated as run.before hooks (the
   *  webhook door, which ran the others as webhook.before hooks): if they resolve
   *  differently now (a deploy mid-request), the start is asked again later
   *  (busy) rather than run past a hook neither side ran (Codex S3 r2). */
  expectTargetStart?: string[];
  /** What a changed classification answers: `busy` (default; a live request
   *  the sender retries) or `refuse` (a stored burst, which a deploy changed
   *  for good: busy would hold its firing slot for ever, Codex S3 r5). */
  onTargetChange?: "busy" | "refuse";
  /** Asked only when a run.before hook will run: false answers busy without running it (the scheduler's per-tick budget). */
  mayRun?: () => boolean;
}

export type StartVerdict =
  | { allow: true }
  | { allow: false; busy: true }
  | { allow: false; busy?: false; hook: string; reason: string; failed: boolean };

/** Ask the run.before hooks that apply to this start. Never throws for a hook's
 *  own fault: a hook that is missing, does not parse, throws, answers
 *  wrongly or runs out of time refuses (`failed`). */
export async function startVerdict(c: StartCheck): Promise<StartVerdict> {
  const where = { tenant: c.tenant, workspace: c.workspace, door: c.door, target: `${c.target.kind}:${c.target.name}` };
  const { hooks, problems } = resolveStartHooks({ tenant: c.tenant, workspace: c.workspace, targetHooks: c.targetHooks });
  if (problems.length) {
    opsLog("warn", "run.start_refused", { ...where, reason: "hooks_unreadable" });
    return { allow: false, hook: "(unreadable)", reason: `hooks: ${problems.join("; ")}`, failed: true };
  }
  if (c.expectTargetStart) {
    const own = new Set(hookNames(c.targetHooks));
    const now = hooks.filter((h) => own.has(h.name)).map((h) => h.name).sort();
    const was = [...new Set(c.expectTargetStart)].sort();
    if (now.join("\n") !== was.join("\n")) {
      if (c.onTargetChange === "refuse") {
        opsLog("warn", "run.start_refused", { ...where, reason: "hooks_changed" });
        return { allow: false, hook: "(changed)", reason: "the flow's hooks changed kind since these deliveries arrived: none of its run.before hooks ran for them", failed: true };
      }
      opsLog("warn", "run.start_hooks_busy", { ...where, reason: "hooks_changed" });
      return { allow: false, busy: true };
    }
  }
  if (!hooks.length) return { allow: true };
  if (c.mayRun && !c.mayRun()) {
    opsLog("info", "run.start_hooks_busy", { ...where, reason: "tick_budget" });
    return { allow: false, busy: true };
  }
  const { task, taskTruncated } = startTask(c.task ?? "");
  let caller: StartCaller;
  try {
    caller = typeof c.caller === "function" ? await c.caller() : c.caller;
  } catch (err) {
    // Who is asking could not be read (a store that did not answer): asked again later, never as someone else.
    opsLog("warn", "run.start_hooks_busy", { ...where, reason: "caller_unread", error: err instanceof Error ? err.message : String(err) });
    return { allow: false, busy: true };
  }
  const input: StartInput = {
    door: c.door,
    account: c.tenant,
    project: c.workspace,
    target: c.target,
    caller,
    task,
    taskTruncated,
    inputs: c.inputs ?? [],
    test: c.test === true,
    ...(c.customer ? { customer: c.customer } : {}),
    ...(c.rerunOf ? { rerunOf: c.rerunOf } : {}),
    // A re-run says where it starts, step 1 included; a first start only when it skips ahead.
    ...(c.from !== undefined && (c.rerunOf || c.from > 1) ? { from: c.from } : {}),
    ...(c.collapsed !== undefined ? { collapsed: c.collapsed } : {}),
  };
  const a = await runStartHooks(hooks, input, { key: c.tenant });
  if (a.allow) {
    opsLog("info", "run.start_allowed", { ...where, hooks: hooks.length, ms: a.ms });
    return { allow: true };
  }
  if (a.busy) {
    opsLog("warn", "run.start_hooks_busy", { ...where, ms: a.ms });
    return { allow: false, busy: true };
  }
  const hook = a.refuse?.hook ?? a.hook ?? "(start)";
  opsLog("info", "run.start_refused", { ...where, hook, ms: a.ms, failed: !a.refuse });
  return { allow: false, hook, reason: a.refuse?.reason ?? `it failed (${a.failure ?? "no answer"}), so the start is refused`, failed: !a.refuse };
}

/** A refused start as an error with a status (403; 503 when busy): what the
 *  scheduler throws, so a refusal is final for the burst and busy is retried. */
export function startError(v: Exclude<StartVerdict, { allow: true }>): Error & { status: number; code: string } {
  if (v.busy) return Object.assign(new Error("too many run.before hooks are running at once — nothing was started"), { status: 503, code: "start_hooks_busy" });
  return Object.assign(new Error(`refused by the run.before hook ${v.hook}: ${v.reason} — nothing was started`), { status: 403, code: "start_refused" });
}

/** A refused start in the account's audit history (`run.start_refused`),
 *  for the starts no request waits on: a held stream's message and a
 *  debounced burst (Codex S3 r1). The web routes write theirs through the
 *  dashboard's audit(); this writes the same row (or, with no database, the
 *  same file line) beside it. Never throws: a start already refused stays
 *  refused whether or not its line is written. */
export async function auditStartRefused(c: Pick<StartCheck, "tenant" | "workspace" | "door" | "target">, v: Exclude<StartVerdict, { allow: true }>): Promise<void> {
  if (v.busy) return;
  const row = { actor: "unattributed", action: "run.start_refused", subject: `${c.workspace}/${c.target.kind}:${c.target.name}`, detail: { door: c.door, workspace: c.workspace, project: c.workspace, target: c.target, hook: v.hook, reason: v.reason, failed: v.failed } };
  try {
    const q = orm();
    if (q) {
      await q.insert(auditLog).values({ tenant: c.tenant, ...row });
      return;
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(c.tenant)) return;
    const file = path.join(dataRoot(), "audit", `${c.tenant}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...row }) + "\n", { mode: 0o600 });
  } catch (err) {
    opsError("audit.not_recorded", err, { op: "run_start_refused" });
  }
}

/** FOL-796: an automatic start's run.before hooks, as the queue's beforeAdmit
 *  (after foldrun's own refusals, before the run's money is held or its
 *  record written). Nobody is on the line: a refusal is written to the
 *  account's audit history (`run.start_refused`) and thrown (403); busy is
 *  thrown (503) for the caller to ask again. `mayRun` and `spent` hold a
 *  caller's own budget (the scheduler's tick). */
export function autoStartCheck(
  tenant: string,
  workspace: string,
  start: AutoStart,
  test: boolean,
  budget: { mayRun?: () => boolean; spent?: (ms: number) => void } = {},
): () => Promise<void> {
  return async () => {
    const t0 = Date.now();
    try {
      const where = { tenant, workspace, door: start.door, target: start.target };
      const v = await startVerdict({
        ...where,
        targetHooks: start.targetHooks,
        caller: { kind: "unattributed" },
        task: start.task ?? "",
        test,
        ...(start.collapsed !== undefined ? { collapsed: start.collapsed } : {}),
        ...(budget.mayRun ? { mayRun: budget.mayRun } : {}),
      });
      if (!v.allow) {
        await auditStartRefused(where, v);
        throw startError(v);
      }
    } finally {
      budget.spent?.(Date.now() - t0);
    }
  };
}
