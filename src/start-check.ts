// The start check's decision (In/Out S3), shared by every door: the web
// routes (server/start-hooks.ts, which turns it into an answer and an audit
// line) and the scheduler's debounced burst (scheduler.ts). Resolves the
// account's, the project's and the target's start hooks and asks them in the
// sandboxed engine; none named, nothing runs.

import { resolveStartHooks, runStartHooks, startTask, type StartCaller, type StartDoor, type StartInput } from "../../foldrun-core/src/start-hooks.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";

export interface StartCheck {
  tenant: string;
  workspace: string;
  door: StartDoor;
  target: { kind: "flow" | "agent"; name: string };
  /** The flow's or agent's own `hooks:` as written. */
  targetHooks?: unknown;
  caller: StartCaller;
  task?: string;
  inputs?: string[];
  test?: boolean;
  customer?: string;
  rerunOf?: string;
  from?: number;
  collapsed?: number;
}

export type StartVerdict =
  | { allow: true }
  | { allow: false; busy: true }
  | { allow: false; busy?: false; hook: string; reason: string; failed: boolean };

/** Ask the start hooks that apply to this start. Never throws for a hook's
 *  own fault: a hook that is missing, does not parse, throws, answers
 *  wrongly or runs out of time refuses (`failed`). */
export async function startVerdict(c: StartCheck): Promise<StartVerdict> {
  const where = { tenant: c.tenant, workspace: c.workspace, door: c.door, target: `${c.target.kind}:${c.target.name}` };
  const { hooks, problems } = resolveStartHooks({ tenant: c.tenant, workspace: c.workspace, targetHooks: c.targetHooks });
  if (problems.length) {
    opsLog("warn", "run.start_refused", { ...where, reason: "hooks_unreadable" });
    return { allow: false, hook: "(unreadable)", reason: `hooks: ${problems.join("; ")}`, failed: true };
  }
  if (!hooks.length) return { allow: true };
  const { task, taskTruncated } = startTask(c.task ?? "");
  const input: StartInput = {
    door: c.door,
    account: c.tenant,
    project: c.workspace,
    target: c.target,
    caller: c.caller,
    task,
    taskTruncated,
    inputs: c.inputs ?? [],
    test: c.test === true,
    ...(c.customer ? { customer: c.customer } : {}),
    ...(c.rerunOf ? { rerunOf: c.rerunOf } : {}),
    ...(c.from && c.from > 1 ? { from: c.from } : {}),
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
  if (v.busy) return Object.assign(new Error("too many start hooks are running at once — nothing was started"), { status: 503, code: "start_hooks_busy" });
  return Object.assign(new Error(`refused by the start hook ${v.hook}: ${v.reason} — nothing was started`), { status: 403, code: "start_refused" });
}
