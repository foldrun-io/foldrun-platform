// code_run (FOL-303): one bash command in a cloud sandbox of its own, with
// no run behind it — reached by POST /v1/code_execution (the old code_run
// server tool on /v1/messages was retired 26 Dec 2026; the internal module
// keeps the code_run name). The owner's decisions D1–D12 (1 Dec 2026) are in
// foldrun-infra docs/platform-tools-plan.md; in short:
//
//   gateway: input checked · Idempotency-Key found or claimed · the worst
//   case HELD on the meter (size × the most seconds, at the price in force)
//          ──INSERT code_jobs (queued, hold id, price, size) + notify──▶ worker
//                                                      claims it (SKIP LOCKED)
//                                                      room: the account's pool, under one
//                                                        lock per account shared by every copy
//                                                      one single-use pod (code-pods.ts)
//                                                      state → sent, then ONE POST /call
//   gateway ◀── row done | failed | unknown, charge_usd + notify ──┘ pod deleted
//                                                      hold settled at charge_usd, once
//
// Money (D5, D10): the hold is the most the call can cost. What is charged
// is the command's own seconds (by the pod's clock, start to end, at least
// one) × the size it was given × the compute prices it was admitted under,
// never more than the hold. Charged: a result written down — any exit code,
// a timeout, a memory kill. Free: never started (queue expiry, no room, a
// pod that never came up, a cancel before the command began), and an
// outcome nobody knows (a worker lost after the call went out). The charge
// is written on the job row with its final state, in one statement, and the
// hold is settled from the row: the worker settles it at once, and the sweep
// settles any hold the worker did not (a crash, a lost write) — from the row
// when there is one, at zero when no job ever took it.
//
// Without a database (tests, one process) the rows live in this process.

import { captureBeforePrune } from "./tracked-customers.ts";
import crypto from "node:crypto";
import http from "node:http";
import { sql } from "drizzle-orm";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { sizeLimits, classDisk } from "../../foldrun-core/src/step-limits.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { listen } from "./pg-listen.ts";
import { cpuCores, memGiB, type PodLike } from "./pod-room.ts";
import type { PodSize } from "./pod-sizes.ts";
import { setting } from "./settings.ts";
import { billing } from "./billing.ts";
import { closeUntilLanded, touchCall } from "./model-usage.ts";
import { CONTAINER_IDLE_S, CONTAINER_POD_LIFE_S, closeTailBeforeNext, containersHoldingRoom, containerCallEnded, containerPodDropped, containerCallReleased, busyContainerOf, liveContainerCountMem, teamContainersInUse, endContainer, isTailPending, containerHoldsJobMem, newContainerToken, openContainerToken, readContainer, setContainerPod, takeContainerForJob } from "./code-containers.ts";

export const JOB_CHANNEL = "foldrun_code_job";
export const DONE_CHANNEL = "foldrun_code_done";
export const CODE_MODEL = "tool:code_run";

export type CodeSizeName = "small" | "large" | "heavy";
export interface CodeInput {
  /** A bash script, run as `bash -c`. */
  command: string;
  /** Selected by the gateway, never accepted from tool arguments or sent to the pod. */
  outputProject?: string;
}
/** A file op in the sandbox (code_execution's text_editor sub-tool, code-service.mjs): run in the same pod as bash. */
export type CodeFileOp =
  | { op: "view"; path: string; view_range?: [number, number] }
  | { op: "create"; path: string; file_text: string }
  | { op: "str_replace"; path: string; old_str: string; new_str: string };
/** One call to a pod: a bash script or a file op. */
export type CodeCall = CodeInput | CodeFileOp;
/** A file op's answer, shaped as Anthropic's text_editor_code_execution_*_result less `type`. */
export type CodeFileResult =
  | { file_type: "text"; content: string; num_lines: number; start_line: number; total_lines: number }
  | { is_file_update: boolean }
  | { old_start: number; old_lines: number; new_start: number; new_lines: number; lines: string[] };
export interface CodeOptions {
  size: CodeSizeName;
  /** The most seconds the command may run (the execution budget, D4). */
  timeout_s: number;
}
export interface CodeSize extends PodSize {
  name: CodeSizeName;
}
export interface CodeResult {
  content?: { type: "bash_code_execution_output"; file_id: string }[];
  stdout: string;
  stderr: string;
  /** The command's exit status; null when a signal ended it. */
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  stdout_bytes: number;
  stderr_bytes: number;
  /** The seconds charged (the command's own time, at least one). */
  seconds: number;
  /** In a container (code_execution): the idle seconds AFTER this call (until the next call took the container, or it
   *  ended; at most CONTAINER_IDLE_S), charged with it at the size given (owner, 16 Dec 2026: charged as long as they
   *  hold the resources). Written when that idle is over; absent before, and for a one-call code_run. */
  idle_seconds?: number;
  /** A file op's answer (absent for bash). */
  file?: CodeFileResult;
  /** A file op that was refused or failed: file_not_found, invalid_tool_input or unavailable. */
  file_error?: { code: "file_not_found" | "invalid_tool_input" | "unavailable"; message: string };
  size: { name: CodeSizeName; vcpu: number; memory_gib: number; disk_gib: number };
  cost_usd: number;
  /** The stream ended before the command's exit was seen (the command stopped
   *  the sandbox's program, the pod died, the caller cancelled): charged the
   *  seconds the worker saw it run. */
  cut?: true;
}
export type CodeErrorCode = "invalid_tool_input" | "too_many_requests" | "unavailable" | "timeout" | "outcome_unknown" | "too_large" | "not_enabled" | "cancelled";

export const CODE_LIMITS = {
  /** The script, in bytes, checked before anything is queued (D7). */
  commandMax: 64 * 1024,
  /** A file op's text (file_text, old_str, new_str), each, in bytes: under the pod's 512 KiB body with JSON's worst escaping. */
  fileTextMax: 64 * 1024,
  /** One call's JSON body, under the pod's 512 KiB (code-service.mjs BODY_MAX) with room to spare. */
  callBodyMax: 448 * 1024,
  /** Each stream kept (the pod's own cap, code-service.mjs). */
  streamMax: 100 * 1024,
  /** What of each stream a model is shown (D7): the rest is counted. */
  modelStreamMax: 16 * 1024,
  /** From admission to the command starting (D4): past it, the call never ran and is free. */
  startMs: 120_000,
  /** The longest timeout any call may ask (D4). */
  timeoutMaxS: 900,
  liveJobsPerKey: 1,
  /** Calls one account may start a minute (D8). */
  startsPerMinute: 30,
  /** The most a turn may run when the request raises max_uses (D10). */
  maxUsesCeiling: 10,
} as const;

/** The default and the console's ceiling for the execution budget. */
export function codeTimeouts(): { defaultS: number; maxS: number } {
  const d = Number(setting("pods.code_timeout_s")) || 300;
  return { defaultS: Math.min(d, CODE_LIMITS.timeoutMaxS), maxS: CODE_LIMITS.timeoutMaxS };
}
/** Code sandboxes one team may hold at once (owner, 16 Dec 2026: the plan's "code_run at once"): live one-call
 *  code_run jobs and live code_execution containers together. */
export const codeAtOnce = (): number => Number(setting("limits.code_run_at_once")) || 2;
/** In-process only: a team's live one-call code_run jobs (the database counts them in SQL). */
export function liveOneCallJobs(tenant: string): number {
  return [...mem.values()].filter((j) => j.tenant === tenant && !j.containerId && LIVE.includes(j.state)).length;
}
/** Code jobs live at once, install-wide (the code share of the runner pool, D8). */
export const codeJobsMax = (): number => Number(setting("pods.code_jobs_max")) || 20;

/** The run class's figures for a size (D1). */
export function codeSize(name: CodeSizeName): CodeSize {
  const l = sizeLimits(name);
  return { name, vcpu: cpuCores(l.cpus), memGiB: memGiB(l.memory), diskGiB: memGiB(classDisk(name)) };
}

export function checkCodeInput(rawInput: unknown, rawOptions: unknown = {}): { input: CodeInput; options: CodeOptions; asked: Partial<CodeOptions> } | { error: "invalid_tool_input"; message: string } {
  const bad = (message: string) => ({ error: "invalid_tool_input" as const, message });
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return bad("input is {command}");
  const i = rawInput as Record<string, unknown>;
  for (const k of Object.keys(i)) if (k !== "command") return bad(`${k} is not a field of code_execution's input: it takes command`);
  if (typeof i.command !== "string" || !i.command.trim()) return bad("command is the bash script to run");
  if (i.command.includes("\0")) return bad("command holds a NUL byte");
  if (Buffer.byteLength(i.command, "utf8") > CODE_LIMITS.commandMax) return bad(`command is at most ${CODE_LIMITS.commandMax / 1024} KB`);
  const o = rawOptions ?? {};
  if (typeof o !== "object" || Array.isArray(o)) return bad("options is {size, timeout_s}");
  const opts = o as Record<string, unknown>;
  for (const k of Object.keys(opts)) if (k !== "size" && k !== "timeout_s") return bad(`${k} is not an option of code_execution: it takes size and timeout_s`);
  const size = opts.size ?? "small";
  if (size !== "small" && size !== "large" && size !== "heavy") return bad("size is small, large or heavy");
  const t = codeTimeouts();
  const timeout = opts.timeout_s ?? t.defaultS;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > t.maxS) return bad(`timeout_s is a whole number of seconds from 1 to ${t.maxS}`);
  // `asked`: the options as the caller wrote them, omissions kept — what an Idempotency-Key's fingerprint is taken over,
  // so a retry of the same request matches even after the console's default moved (Codex review).
  const asked: Partial<CodeOptions> = { ...(opts.size !== undefined ? { size } : {}), ...(opts.timeout_s !== undefined ? { timeout_s: timeout } : {}) };
  return { input: { command: i.command }, options: { size, timeout_s: timeout }, asked };
}

/** A file op's input, checked as the pod will check it, before anything is queued or held. The path's containment
 *  (the work directory or /tmp, no link out) is the pod's to check: only it sees the files. */
export function checkFileOp(raw: unknown): { op: CodeFileOp } | { error: "invalid_tool_input"; message: string } {
  const r = fileOpFields(raw);
  // The whole call as the pod will read it, JSON escaping and the longest id included, under its body limit.
  if ("op" in r && Buffer.byteLength(JSON.stringify(codeCallBody("x".repeat(128), r.op, 1)), "utf8") > CODE_LIMITS.callBodyMax) return { error: "invalid_tool_input", message: `the file op is more than ${CODE_LIMITS.callBodyMax / 1024} KB as sent: write the text in smaller parts` };
  return r;
}
function fileOpFields(raw: unknown): { op: CodeFileOp } | { error: "invalid_tool_input"; message: string } {
  const bad = (message: string) => ({ error: "invalid_tool_input" as const, message });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("a file op is {op, path, …}");
  const i = raw as Record<string, unknown>;
  const fields: Record<string, string[]> = { view: ["op", "path", "view_range"], create: ["op", "path", "file_text"], str_replace: ["op", "path", "old_str", "new_str"] };
  const allowed = typeof i.op === "string" && Object.hasOwn(fields, i.op) ? fields[i.op] : undefined;
  if (!allowed) return bad("op is view, create or str_replace");
  for (const k of Object.keys(i)) if (!allowed.includes(k)) return bad(`${k} is not a field of ${i.op}`);
  if (typeof i.path !== "string" || !i.path || i.path.includes("\0") || !wellFormed(i.path) || Buffer.byteLength(i.path, "utf8") > 4000) return bad("path is a non-empty string of well-formed text, at most 4000 bytes (the file system's 4096 holds /work/ too)");
  // The pod's lexical refusals, here before anything is held (code-service.mjs resolveOpPath); containment, which needs
  // the files, stays the pod's.
  if (i.path.split("/").includes("..")) return bad("path may not hold `..`: name the file directly");
  if (i.path.endsWith("/") || i.path === "." || i.path.endsWith("/.")) return bad("path names a file, not a folder: no trailing / or /.");
  if (i.path.split("/").some((c) => Buffer.byteLength(c, "utf8") > 255)) return bad("a name in the path is too long (255 bytes at most)");
  const text = (k: string, empty: boolean): string | null => {
    const v = i[k];
    if (typeof v !== "string" || (!empty && !v) || v.includes("\0") || !wellFormed(v)) return null;
    return Buffer.byteLength(v, "utf8") > CODE_LIMITS.fileTextMax ? null : v;
  };
  if (i.op === "view") {
    if (i.view_range === undefined) return { op: { op: "view", path: i.path } };
    const r = i.view_range;
    if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => Number.isInteger(n)) || r[0] < 1 || (r[1] !== -1 && r[1] < r[0])) return bad("view_range is [start, end], 1-indexed; end -1 reads to the end");
    return { op: { op: "view", path: i.path, view_range: [r[0], r[1]] } };
  }
  if (i.op === "create") {
    const t = text("file_text", true);
    if (t === null) return bad(`file_text is the file's content: a string of well-formed text without NUL, at most ${CODE_LIMITS.fileTextMax / 1024} KB`);
    return { op: { op: "create", path: i.path, file_text: t } };
  }
  const from = text("old_str", false);
  const to = text("new_str", true);
  if (from === null) return bad(`old_str is the exact text to replace: not empty, no NUL, at most ${CODE_LIMITS.fileTextMax / 1024} KB`);
  if (to === null) return bad(`new_str is the text to put in its place: no NUL, at most ${CODE_LIMITS.fileTextMax / 1024} KB`);
  if (from === to) return bad("old_str and new_str are the same");
  return { op: { op: "str_replace", path: i.path, old_str: from, new_str: to } };
}

/** No lone UTF-16 surrogate: JSON carries one, a UTF-8 file cannot keep it (the pod checks the same). */
const wellFormed = (t: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t);

/** The body of one POST /call: the call's id (the pod runs each id once) and the call itself. */
export function codeCallBody(id: string, call: CodeCall, timeoutS: number): Record<string, unknown> {
  if ("op" in call) return { id, ...call };
  return { id, command: call.command, timeout_s: timeoutS, ...(call.outputProject ? { output: codeOutputLimits() } : {}) };
}

// Keep base64 plus stdout/stderr and framing within postCodeCall's 4 MiB backstop.
function codeOutputLimits() {
  return { count: Number(setting("pods.code_output_files")), bytes: Number(setting("pods.code_output_bytes")) };
}

// https://platform.claude.com/docs/en/build-with-claude/files#downloading-a-file
// The pod supplies only names and bytes. The worker owns the destination, ids,
// quota and funding check, as for POST /v1/files. Never persist raw frames.
export async function storeCodeOutputs(job: Pick<CodeJob, "tenant" | "input" | "keyId">, lines: string[], deadline = Infinity): Promise<NonNullable<CodeResult["content"]>> {
  const { tenant, input, keyId } = job;
  if (!("command" in input) || !input.outputProject) return [];
  // One budget for all files. Leave time for the terminal write.
  const budget = Math.min(5_000, deadline - Date.now() - 10_000);
  if (budget <= 0) return [];
  const content: NonNullable<CodeResult["content"]> = [];
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<void>((resolve) => {
    timer = setTimeout(() => { stop.abort(); resolve(); }, budget);
  });
  await Promise.race([persistCodeOutputs(tenant, input.outputProject, keyId, lines, stop.signal, content), expiry])
    .catch((err) => opsError("code_job.output_failed", err, { tenant }))
    .finally(() => clearTimeout(timer));
  return content;
}

async function persistCodeOutputs(tenant: string, project: string, keyId: string | null, lines: string[], signal: AbortSignal, content: NonNullable<CodeResult["content"]>) {
  const limits = codeOutputLimits();
  for (const line of lines) {
    if (!line.startsWith('{"t":"output",')) continue;
    if (signal.aborted || limits.count-- <= 0) break;
    try {
      const { name, d } = JSON.parse(line);
      if (typeof name !== "string" || typeof d !== "string" || d.length > 4 * Math.ceil(limits.bytes / 3)) continue;
      const bytes = Buffer.from(d, "base64");
      if (bytes.length > limits.bytes || bytes.toString("base64") !== d) continue;
      limits.bytes -= bytes.length;
      const { apiFilePath, fileNameOf, newFileId } = await import("../../foldrun-core/src/api-files.ts");
      if (fileNameOf(name, null) !== name) continue;
      const { putFile } = await import("../../foldrun-core/src/storage.ts");
      const { assertStorageFunded } = await import("./entitlement.ts");
      const { assertProjectMoveAccess } = await import("./project-move-fence.ts");
      await assertProjectMoveAccess(tenant, project, true);
      if (signal.aborted) break;
      const id = newFileId();
      await putFile(tenant, project, apiFilePath(id, name), bytes, keyId ? `key:${keyId}` : "code_run", {
        filesApi: true, admit: (n) => assertStorageFunded(tenant, n),
      });
      if (signal.aborted) break;
      content.push({ type: "bash_code_execution_output", file_id: id });
    } catch (err) {
      opsError("code_job.output_failed", err, { tenant });
    }
  }
}

// ---------------------------------------------------------------- money

export interface CodeRates {
  usdPerCoreSec: number;
  usdPerGibSec: number;
  /** Disk held, per GiB-second (0 where the console prices none). */
  usdPerDiskGibSec?: number;
  /** The console's price version, kept with the job (D10). */
  version: number;
}

/** The compute prices in force: null when billing is off (nothing is
 *  charged), "unpriced" when it is on but compute has no price — then
 *  code_run is not for sale (a price not set in the console is not for sale). */
export function codeRates(): CodeRates | null | "unpriced" {
  const b = billing();
  if (!b.enabled()) return null;
  const snap = b.priceSnapshot?.() ?? null;
  const core = Number(snap?.values?.usdPerCoreSec);
  const gib = Number(snap?.values?.usdPerGibSec);
  if (!(core > 0) || !(gib > 0)) return "unpriced";
  const disk = Number(snap?.values?.usdPerDiskGibSec);
  return { usdPerCoreSec: core, usdPerGibSec: gib, usdPerDiskGibSec: disk > 0 ? disk : 0, version: snap?.version ?? 0 };
}

const micro = (n: number) => Math.round(n * 1e6) / 1e6;
/** Whole seconds charged: started seconds, at least one. */
export const chargedSeconds = (secs: number): number => Math.max(1, Math.ceil(Number.isFinite(secs) ? secs - 1e-6 : 1));
/** What `secs` of a size cost at `rates`: the size given × time, never what was used (the locked compute prices) —
 *  cores, memory, and disk where the console prices it. */
export function codeCost(secs: number, size: PodSize, rates: Pick<CodeRates, "usdPerCoreSec" | "usdPerGibSec" | "usdPerDiskGibSec">): number {
  return micro(secs * (size.vcpu * rates.usdPerCoreSec + size.memGiB * rates.usdPerGibSec + size.diskGiB * (rates.usdPerDiskGibSec ?? 0)));
}
/** The hold: the most the call can be charged — its whole timeout, and in a container the idle seconds after it
 *  (at most CONTAINER_IDLE_S: pass `idleS`). */
export const codeHoldUsd = (o: CodeOptions, size: PodSize, rates: CodeRates, idleS = 0): number => codeCost(o.timeout_s + Math.max(0, idleS), size, rates);

// ---------------------------------------------------------------- the rows

/** holding: the row is the call's claim (its Idempotency-Key and its place in the limits) while the gateway holds
 *  its price; only then is it queued for a worker. A holding row nobody moves on is failed by the sweep (free). */
export type JobState = "holding" | "queued" | "running" | "sent" | "done" | "failed" | "unknown" | "cancelled";
const LIVE: JobState[] = ["holding", "queued", "running", "sent"];
export const isFinal = (s: JobState) => !LIVE.includes(s);

export interface CodeJob {
  id: string;
  tenant: string;
  keyId: string | null;
  customer: string | null;
  /** The caller's Idempotency-Key, bound to its key and customer. */
  invocation: string | null;
  /** sha256 of the input and options: a key reused for another call is refused. */
  fingerprint: string;
  input: CodeCall;
  options: CodeOptions;
  size: CodeSize;
  rates: CodeRates | null;
  /** The container it runs in (code_execution, code-containers.ts); null for a one-call code_run. */
  containerId: string | null;
  /** The meter's hold (model_usage id), settled from charge_usd. */
  holdId: string | null;
  /** The wallet's part of a split hold (D10), settled after the plan's; null when one hold carries it all. */
  hold2Id: string | null;
  /** The first hold's amount: what it settles up to when there is a second. */
  holdUsd: number | null;
  state: JobState;
  cancelRequested: boolean;
  worker: string | null;
  podName: string | null;
  result: CodeResult | null;
  error: string | null;
  chargeUsd: number | null;
  notBefore: number;
  startDeadline: number;
  deadline: number;
  createdAt: number;
  finishedAt: number | null;
  settledAt: number | null;
  /** When it went out to its pod (code_jobs.sent_at); null: never sent, or sent and taken back before anything went. */
  sentAt?: number | null;
}
export type CodeAnswer = { ok: true; id: string; result: CodeResult; replayed?: true } | { ok: false; id: string | null; error: CodeErrorCode; message: string; running?: true };

const mem = new Map<string, CodeJob>();
const memWaiters = new Set<() => void>();
const memWake = () => {
  for (const w of [...memWaiters]) w();
};
export function resetCodeJobsForTests(): void {
  mem.clear();
  memWaiters.clear();
}

export const newCodeJobId = () => `cj_${Date.now().toString(36)}${crypto.randomBytes(9).toString("hex")}`;

/** Keys sorted, arrays in order: one input whatever order JSON gave it. */
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v ?? null);
export const codeFingerprint = (input: CodeCall, options: Partial<CodeOptions>) => crypto.createHash("sha256").update(canonical({ input, options })).digest("hex");

type Row = {
  id: string; tenant: string; key_id: string | null; customer: string | null; invocation: string | null; fingerprint: string; input: CodeCall; options: CodeOptions; size: CodeSize; rates: CodeRates | null; container_id?: string | null;
  hold_id: string | null; hold2_id?: string | null; hold_usd?: string | number | null; state: JobState; cancel_requested: boolean; worker: string | null; pod_name: string | null; result: CodeResult | null; error: string | null; charge_usd: string | number | null;
  not_before: Date | string; start_deadline: Date | string; deadline: Date | string; created_at: Date | string; finished_at?: Date | string | null; settled_at: Date | string | null; sent_at?: Date | string | null;
};
const ms = (d: Date | string) => new Date(d).getTime();
const fromRow = (r: Row): CodeJob => ({
  id: r.id, tenant: r.tenant, keyId: r.key_id, customer: r.customer, invocation: r.invocation, fingerprint: r.fingerprint, input: r.input, options: r.options, size: r.size, rates: r.rates, containerId: r.container_id ?? null,
  holdId: r.hold_id, hold2Id: r.hold2_id ?? null, holdUsd: r.hold_usd === null || r.hold_usd === undefined ? null : Number(r.hold_usd), state: r.state, cancelRequested: r.cancel_requested, worker: r.worker, podName: r.pod_name, result: r.result, error: r.error,
  chargeUsd: r.charge_usd === null ? null : Number(r.charge_usd), notBefore: ms(r.not_before), startDeadline: ms(r.start_deadline), deadline: ms(r.deadline), createdAt: ms(r.created_at), finishedAt: r.finished_at ? ms(r.finished_at) : null, sentAt: r.sent_at ? ms(r.sent_at) : null, settledAt: r.settled_at ? ms(r.settled_at) : null,
});

/** In-process only, synchronous: when a job's outcome was written. */
export function memFinishedAt(id: string): number | null {
  return mem.get(id)?.finishedAt ?? null;
}
/** In-process only, synchronous: when a job went out (null: not sent, or taken back). */
/** In-process only: a job as it is this moment, read synchronously (no await between it and what the caller does). */
export function memJob(id: string): CodeJob | null {
  return mem.get(id) ?? null;
}

export function memSentAt(id: string): number | null {
  return mem.get(id)?.sentAt ?? null;
}

export async function getCodeJob(id: string): Promise<CodeJob | null> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    return j ? structuredClone(j) : null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM code_jobs WHERE id = ${id}`);
  const row = (r.rows as Row[])[0];
  return row ? fromRow(row) : null;
}

/** The job a caller's Idempotency-Key already made, if any. */
export async function findCodeJob(tenant: string, invocation: string): Promise<CodeJob | null> {
  if (!databaseEnabled()) {
    const j = [...mem.values()].find((x) => x.tenant === tenant && x.invocation === invocation);
    return j ? structuredClone(j) : null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM code_jobs WHERE tenant = ${tenant} AND invocation = ${invocation}`);
  const row = (r.rows as Row[])[0];
  return row ? fromRow(row) : null;
}

export class CodeRefusal extends Error {
  readonly code: CodeErrorCode | "duplicate" | "revoked";
  constructor(code: CodeErrorCode | "duplicate" | "revoked", message: string) {
    super(message);
    this.code = code;
  }
}

export interface QueueArgs {
  id: string;
  tenant: string;
  keyId: string | null;
  customer: string | null;
  invocation: string | null;
  input: CodeCall;
  options: CodeOptions;
  size: CodeSize;
  rates: CodeRates | null;
  holdId: string | null;
  /** The container to run in (code_execution); absent or null: a one-call code_run in a pod of its own. */
  containerId?: string | null;
  /** The options as asked (omissions kept), for the fingerprint; the resolved ones when absent. */
  asked?: Partial<CodeOptions>;
}

/** Claim one job inside the per-key, per-account and install limits (D8),
 *  under one lock, so two calls at once cannot both take the last place.
 *  With a hold id it is queued at once (the tests'); without, it is HELD
 *  (state holding) until activateCodeJob names its hold: the Idempotency-Key
 *  is taken before any price is held, so a second request under it replays
 *  this call rather than holding a second price. */
export async function queueCodeJob(o: QueueArgs, now = Date.now()): Promise<CodeJob> {
  const job: CodeJob = {
    id: o.id, tenant: o.tenant, keyId: o.keyId, customer: o.customer, invocation: o.invocation, fingerprint: codeFingerprint(o.input, o.asked ?? o.options), input: o.input, options: o.options, size: o.size, rates: o.rates, containerId: o.containerId ?? null,
    holdId: o.holdId, hold2Id: null, holdUsd: null, state: o.holdId ? "queued" : "holding", cancelRequested: false, worker: null, podName: null, result: null, error: null, chargeUsd: null,
    notBefore: now, startDeadline: now + CODE_LIMITS.startMs,
    // Room to start, the command's budget, and time to write the answer down.
    deadline: now + CODE_LIMITS.startMs + o.options.timeout_s * 1000 + 30_000,
    createdAt: now, finishedAt: null, settledAt: null,
  };
  // A call into a container the team already has is never refused by the team's or the key's limit (the container is
  // its sandbox, already counted; its calls run one at a time): only by the install-wide one.
  const inBox = !!job.containerId;
  const tooMany = (account: number, key: number, total: number) =>
    total >= codeJobsMax() || (!inBox && (account >= codeAtOnce() || (o.keyId !== null && key >= CODE_LIMITS.liveJobsPerKey)));
  const dup = () => new CodeRefusal("duplicate", "this Idempotency-Key already made a code call");
  const busy = () => new CodeRefusal("too_many_requests", "a code call is already running for this key or organization, or the code sandboxes are all busy — wait for it");
  if (!databaseEnabled()) {
    if (job.invocation && [...mem.values()].some((j) => j.tenant === o.tenant && j.invocation === job.invocation)) throw dup();
    const all = [...mem.values()].filter((j) => LIVE.includes(j.state));
    const live = all.filter((j) => j.tenant === o.tenant && !j.containerId);
    // Synchronous from the checks to the insert (no await): two calls at once never both pass.
    const boxes = liveContainerCountMem(o.tenant, now);
    if (tooMany(live.length + boxes, live.filter((j) => j.keyId === o.keyId).length, all.length)) throw busy();
    mem.set(job.id, structuredClone(job));
    memWake();
    return job;
  }
  await ormRequired().transaction(async (t) => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('code-jobs'))`);
    await expireLateCodeJobs(t);
    // A key revoked (its account being deleted, or the key itself) takes no new claim: checked under the lock the
    // account deletion's scrub takes, so a claim is either scrubbed by it or refused here.
    if (o.keyId !== null) {
      const k = await t.execute(sql`SELECT 1 FROM api_keys WHERE id = ${o.keyId} AND revoked_at IS NOT NULL`);
      if (k.rows.length) throw new CodeRefusal("revoked", "this key is revoked");
    }
    if (job.invocation) {
      const had = await t.execute(sql`SELECT 1 FROM code_jobs WHERE tenant = ${o.tenant} AND invocation = ${job.invocation}`);
      if (had.rows.length) throw dup();
    }
    // A one-call job counts the team's containers too (never waiting on a row: teamContainersInUse).
    const inUse = inBox ? 0 : await teamContainersInUse(t, o.tenant);
    const c = await t.execute(sql`
      SELECT count(*)::int AS total,
        (count(*) FILTER (WHERE tenant = ${o.tenant} AND container_id IS NULL) + ${inUse}::int)::int AS account,
        count(*) FILTER (WHERE tenant = ${o.tenant} AND container_id IS NULL AND key_id IS NOT DISTINCT FROM ${o.keyId})::int AS key FROM code_jobs
      WHERE state IN ('holding', 'queued', 'running', 'sent')`);
    const row = (c.rows as { account: number; key: number; total: number }[])[0] ?? { account: 0, key: 0, total: 0 };
    if (tooMany(row.account, row.key, row.total)) throw busy();
    // Every time on the row is the database's clock, as every check of it is (a worker's clock may differ).
    const startMs = CODE_LIMITS.startMs;
    const lifeMs = CODE_LIMITS.startMs + o.options.timeout_s * 1000 + 30_000;
    const ins = await t.execute(sql`
      INSERT INTO code_jobs (id, tenant, key_id, customer, invocation, fingerprint, input, options, size, rates, container_id, hold_id, state, not_before, start_deadline, deadline, created_at)
      VALUES (${job.id}, ${job.tenant}, ${job.keyId}, ${job.customer}, ${job.invocation}, ${job.fingerprint}, ${JSON.stringify(job.input)}::jsonb, ${JSON.stringify(job.options)}::jsonb,
        ${JSON.stringify(job.size)}::jsonb, ${job.rates ? JSON.stringify(job.rates) : null}::jsonb, ${job.containerId}, ${job.holdId}, ${job.state},
        now(), now() + make_interval(secs => ${startMs / 1000}), now() + make_interval(secs => ${lifeMs / 1000}), now())
      ON CONFLICT DO NOTHING RETURNING *`);
    if ((ins.rowCount ?? 0) !== 1) throw dup();
    Object.assign(job, fromRow((ins.rows as Row[])[0]!));
    if (job.state === "queued") await t.execute(sql`SELECT pg_notify(${JOB_CHANNEL}, ${job.id})`);
  });
  return job;
}

/** A held job's price is held: name the hold and queue it — only while it is
 *  still holding (the sweep fails one left too long, and then its hold is
 *  closed at zero: this answers false and the caller releases the hold). Its
 *  deadlines start now, so time spent at the meter is not its start time. */
/** A split hold (D10): the plan's hold (holdId, `holdUsd` of it) and the wallet's (hold2Id). */
export interface SplitHold {
  hold2Id: string;
  holdUsd: number;
}

export async function activateCodeJob(id: string, holdId: string | null, split: SplitHold | null = null): Promise<CodeJob | null> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    const now = Date.now();
    if (!j || j.state !== "holding" || j.cancelRequested || j.createdAt < now - 120_000) return null;
    Object.assign(j, { holdId, hold2Id: split?.hold2Id ?? null, holdUsd: split?.holdUsd ?? null, state: "queued", notBefore: now, startDeadline: now + CODE_LIMITS.startMs, deadline: now + CODE_LIMITS.startMs + j.options.timeout_s * 1000 + 30_000 });
    memWake();
    return structuredClone(j);
  }
  const r = await ormRequired().execute(sql`
    WITH up AS (
      UPDATE code_jobs SET hold_id = ${holdId}, hold2_id = ${split?.hold2Id ?? null}, hold_usd = ${split ? String(split.holdUsd) : null}::numeric, state = 'queued', not_before = now(),
        start_deadline = now() + make_interval(secs => ${CODE_LIMITS.startMs / 1000}),
        deadline = now() + make_interval(secs => ${CODE_LIMITS.startMs / 1000} + (options->>'timeout_s')::int + 30)
      WHERE id = ${id} AND state = 'holding' AND NOT cancel_requested AND created_at > now() - interval '2 minutes' RETURNING *)
    SELECT up.*, pg_notify(${JOB_CHANNEL}, up.id) FROM up`);
  const row = (r.rows as Row[])[0];
  return row ? fromRow(row) : null;
}

/** The price could not be held: the claim goes, so the key may be tried again. */
export async function dropHeldCodeJob(id: string): Promise<void> {
  if (!databaseEnabled()) {
    if (mem.get(id)?.state === "holding") mem.delete(id);
    return;
  }
  await ormRequired().execute(sql`DELETE FROM code_jobs WHERE id = ${id} AND state = 'holding'`);
}

/** The server tool's turn was cut off (D5): a call not begun never starts
 *  (free); one running is stopped by its worker and charged the seconds the
 *  worker saw it run. POST and GET /v1/code_execution never cancel: a caller that leaves
 *  only stops waiting, and the answer waits under its id (no cancel route in v1). */
export async function cancelCodeJob(id: string): Promise<void> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    if (!j || isFinal(j.state)) return;
    j.cancelRequested = true;
    if (j.state === "queued" || j.state === "holding") Object.assign(j, { state: "cancelled", chargeUsd: 0, error: "cancelled: the caller left before the command began", input: { command: "" } });
    memWake();
    return;
  }
  await ormRequired().execute(sql`
    WITH up AS (
      UPDATE code_jobs SET cancel_requested = true,
        state = CASE WHEN state IN ('holding', 'queued') THEN 'cancelled' ELSE state END,
        charge_usd = CASE WHEN state IN ('holding', 'queued') THEN 0 ELSE charge_usd END,
        input = CASE WHEN state IN ('holding', 'queued') THEN '{"command":""}'::jsonb ELSE input END,
        error = CASE WHEN state IN ('holding', 'queued') THEN 'cancelled: the caller left before the command began' ELSE error END,
        finished_at = CASE WHEN state IN ('holding', 'queued') THEN now() ELSE finished_at END
      WHERE id = ${id} AND state IN ('holding', 'queued', 'running', 'sent') RETURNING id, state)
    SELECT pg_notify(${DONE_CHANNEL}, id) FROM up WHERE state = 'cancelled'`);
}

const KNOWN: CodeErrorCode[] = ["invalid_tool_input", "too_many_requests", "unavailable", "timeout", "outcome_unknown", "too_large", "not_enabled", "cancelled"];
export function answerOf(j: CodeJob): CodeAnswer {
  if (j.state === "done" && j.result) return { ok: true, id: j.id, result: j.result };
  if (!isFinal(j.state)) return { ok: false, id: j.id, error: "unavailable", message: "the code call is still running", running: true };
  if (j.state === "unknown") return { ok: false, id: j.id, error: "outcome_unknown", message: j.error?.replace(/^outcome_unknown: /, "") ?? "the code call was cut off; what it did is not known" };
  const [code, ...rest] = (j.error ?? "unavailable").split(": ");
  return KNOWN.includes(code as CodeErrorCode) ? { ok: false, id: j.id, error: code as CodeErrorCode, message: rest.join(": ") || code! } : { ok: false, id: j.id, error: "unavailable", message: j.error ?? "the code call failed" };
}

/** Wait for a job's answer up to `waitMs` (then its state as it is: still
 *  running). Woken by the worker's notify, re-read every second. Leaving
 *  never stops a command that began. */
/** Jobs not started by their start deadline (no worker serving, a worker lost before the call went out): failed,
 *  free. Run by the sweep, by each new claim (so a dead job never holds a live slot), and by a reader of a late job
 *  (so it is answered at its start deadline, not at the sweep's next pass). `id`: that job only. */
export async function expireLateCodeJobs(given?: { execute: ReturnType<typeof ormRequired>["execute"] }, id: string | null = null): Promise<void> {
  if (!databaseEnabled()) {
    // In-process: the same rule, on the one reader's ask (the sweep does the rest).
    const now = Date.now();
    for (const j of id === null ? mem.values() : [mem.get(id)].filter((x): x is CodeJob => !!x)) {
      const unsent = j.state === "sent" && !!j.containerId && !j.sentAt;
      if ((j.state === "queued" || j.state === "running" || unsent) && j.startDeadline < now) {
        Object.assign(j, { state: "failed", chargeUsd: 0, input: { command: "" }, error: "timeout: it did not start before its start deadline; nothing ran", finishedAt: now });
        memWake();
      }
    }
    return;
  }
  const q = given ?? ormRequired();
  await q.execute(sql`
    WITH up AS (
      UPDATE code_jobs SET state = 'failed', charge_usd = 0, input = '{"command":""}'::jsonb, error = 'timeout: it did not start before its start deadline; nothing ran', finished_at = now()
      -- Rows a claim holds are skipped by admissions and the sweep (the claim fails a late one itself): an admission
      -- here never waits on a claim that waits on the container rows the admission locked. A reader of one job (no
      -- locks of its own) waits for it, so it always answers an overdue job as over.
      -- A container call marked sent with no send time sent nothing (its time is set at the final check, which refuses
      -- past this deadline anyway): its worker was lost before it, and it expires as unsent.
      WHERE id IN (SELECT id FROM code_jobs WHERE (state IN ('queued', 'running') OR (state = 'sent' AND sent_at IS NULL AND container_id IS NOT NULL))
        AND start_deadline < now() AND (${id}::text IS NULL OR id = ${id}) FOR UPDATE ${sql.raw(id === null ? "SKIP LOCKED" : "")})
      RETURNING id)
    SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
  // A claim whose price was never held, or whose gateway died at the meter: failed, free, after two minutes (when
  // activation refuses it too) — it never keeps a key's slot or its Idempotency-Key past that.
  await q.execute(sql`
    UPDATE code_jobs SET state = 'failed', charge_usd = 0, input = '{"command":""}'::jsonb, error = 'unavailable: its price was never held; nothing ran', finished_at = now()
    WHERE state = 'holding' AND created_at < now() - interval '2 minutes' AND (${id}::text IS NULL OR id = ${id})`);
}

export async function waitCodeJob(id: string, waitMs: number, signal?: AbortSignal): Promise<CodeAnswer> {
  const first = await getCodeJob(id);
  if (!first) return { ok: false, id, error: "unavailable", message: "the code call was lost" };
  const until = Math.min(Date.now() + waitMs, first.deadline + 15_000);
  let wake: () => void = () => {};
  const memWaiter = () => wake();
  const stop = databaseEnabled() ? listen(DONE_CHANNEL, (p) => p === id && wake()) : (memWaiters.add(memWaiter), () => void memWaiters.delete(memWaiter));
  const onAbort = () => wake();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      let j = await getCodeJob(id);
      // Asked of the database on its own clock (markSent's check is the same, so no worker is raced): a job past its
      // start deadline is answered failed now.
      if (j && (j.state === "queued" || j.state === "running" || j.state === "holding" || (j.state === "sent" && j.containerId && !j.sentAt))) {
        await expireLateCodeJobs(undefined, id).catch(() => undefined);
        j = await getCodeJob(id);
      }
      if (!j) return { ok: false, id, error: "unavailable", message: "the code call was lost" };
      if (isFinal(j.state) || signal?.aborted || Date.now() >= until) return answerOf(j);
      await new Promise<void>((r) => {
        const t = setTimeout(r, Math.max(1, Math.min(1000, until - Date.now())));
        wake = () => {
          clearTimeout(t);
          r();
        };
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stop();
  }
}

// ---------------------------------------------------------------- the room

/** What one account's code jobs hold that the cluster may not show yet: a
 *  job the worker admitted (running, sent) whose pod is not in `pods`. A
 *  flow's step adds it to what it sees (run-k8s.ts admitPod `reserved`), so
 *  the two never both take the account's last room (step 0). */
export async function codeReservations(tenant: string, pods: PodLike[] | null, q?: { execute: ReturnType<typeof ormRequired>["execute"] }, exceptContainer?: string | null): Promise<{ gib: number; cpu: number; disk: number; count: number }> {
  const seen = new Set((pods ?? []).map((p) => p.metadata?.labels?.["foldrun.io/code-job"]).filter((x): x is string => !!x));
  const jobs = !databaseEnabled()
    ? [...mem.values()].filter((j) => j.tenant === tenant && (j.state === "running" || j.state === "sent"))
    : ((await (q ?? ormRequired()).execute(sql`SELECT * FROM code_jobs WHERE tenant = ${tenant} AND state IN ('running', 'sent')`)).rows as Row[]).map(fromRow);
  const t = { gib: 0, cpu: 0, disk: 0, count: 0 };
  for (const j of jobs) {
    // A container's call is counted by its container, below, once.
    if (seen.has(j.id) || j.containerId) continue;
    t.gib += j.size.memGiB;
    t.cpu += j.size.vcpu;
    t.disk += j.size.diskGiB;
    t.count += 1;
  }
  // code_execution's containers holding a pod, or making one (busy), between calls too: the pod keeps its room while
  // it waits. Counted from the listing once listed (its pod carries the container's id as its code-job label).
  const listedNames = new Set((pods ?? []).map((p) => (p as { metadata?: { name?: string } }).metadata?.name).filter((x): x is string => !!x));
  for (const c of await containersHoldingRoom(tenant, q)) {
    // The container a claim is admitting: its size is what the claim asks for, not counted twice.
    if (c.id === exceptContainer) continue;
    // Listed: its own pod, by name. One being made (no pod named yet) is counted until its row names it — a pod
    // under its label may be a stray from a failed try, so it is never taken for it (at worst counted twice briefly).
    if (c.pod && listedNames.has(c.pod)) continue;
    // A named pod not listed is still counted, even if it may be gone (evicted): the listing may be older than the pod,
    // and counting too much for a few minutes (its next call or the idle sweep ends it) beats admitting past the room.
    t.gib += c.size.memGiB;
    t.cpu += c.size.vcpu;
    t.disk += c.size.diskGiB;
    t.count += 1;
  }
  // Steps' pods admitted on any worker and not listed yet (pod_reservations, reserveFlowPod).
  if (databaseEnabled()) {
    const listed = new Set((pods ?? []).map((p) => (p as { metadata?: { name?: string } }).metadata?.name).filter((x): x is string => !!x));
    const rows = (await (q ?? ormRequired()).execute(sql`SELECT pod, vcpu, mem_gib, disk_gib FROM pod_reservations WHERE tenant = ${tenant} AND expires_at > now()`)).rows as { pod: string; vcpu: number; mem_gib: number; disk_gib: number }[];
    for (const r of rows) {
      if (listed.has(r.pod)) continue;
      t.gib += Number(r.mem_gib);
      t.cpu += Number(r.vcpu);
      t.disk += Number(r.disk_gib);
      t.count += 1;
    }
  }
  return t;
}

/** The seconds code_run charged an account over UTC days [from, to], and how many calls: the Usage page's code
 *  meter (kept on the row after its answer is dropped). Zero without a database. */
export async function codeSecondsInDays(tenant: string, from: string, to: string): Promise<{ secs: number; calls: number }> {
  if (!databaseEnabled()) {
    let secs = 0, calls = 0;
    for (const j of mem.values()) {
      const day = j.finishedAt ? new Date(j.finishedAt).toISOString().slice(0, 10) : null;
      if (j.tenant !== tenant || !day || day < from || day > to || !(j.chargeUsd && j.chargeUsd > 0)) continue;
      secs += (j.result?.seconds ?? 0) + (j.result?.idle_seconds ?? 0);
      calls += 1;
    }
    return { secs, calls };
  }
  const r = await ormRequired().execute(sql`
    SELECT coalesce(sum(charged_secs), 0)::int AS secs, count(*)::int AS calls FROM code_jobs
    WHERE tenant = ${tenant} AND charged_secs > 0 AND (finished_at AT TIME ZONE 'UTC')::date BETWEEN ${from}::date AND ${to}::date`);
  const row = (r.rows as { secs: number; calls: number }[])[0];
  return { secs: Number(row?.secs ?? 0), calls: Number(row?.calls ?? 0) };
}

/** How long a step's reservation is counted when its pod never shows (a create that failed and whose delete was
 *  lost): far longer than a create takes, short enough not to hold room. */
const FLOW_RESERVATION_S = 120;

/** A step's room, decided under the account's room lock that code claims take too (D8 option (a), owner 1 Dec 2026):
 *  every reservation read again on this lock's connection — code jobs admitted, other steps' pods admitted on any
 *  worker — and, if `blocked` still finds room, a row written for this pod before it is made. `pods` is the list the
 *  caller's check read. A wait answers why; room answers a release that drops the row when the create FAILED (on
 *  success the row stays until the step's pod is deleted, dropFlowReservation, or it expires). */
export async function reserveFlowPod(o: { tenant: string; pod: string; vcpu: number; memGiB: number; diskGiB: number; pods: PodLike[]; blocked: (reserved: { gib: number; cpu: number; disk: number; count: number }) => string | null }): Promise<{ wait: string } | { release: (created: boolean) => Promise<void> }> {
  if (!databaseEnabled()) return { release: async () => {} };
  const out = await ormRequired().transaction(async (t) => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pod-room:${o.tenant}`}))`);
    const why = o.blocked(await codeReservations(o.tenant, o.pods, t));
    if (why) return { wait: why };
    await t.execute(sql`
      INSERT INTO pod_reservations (pod, tenant, vcpu, mem_gib, disk_gib, created_at, expires_at)
      VALUES (${o.pod}, ${o.tenant}, ${o.vcpu}, ${o.memGiB}, ${o.diskGiB}, now(), now() + make_interval(secs => ${FLOW_RESERVATION_S}))
      ON CONFLICT (pod) DO UPDATE SET expires_at = EXCLUDED.expires_at, vcpu = EXCLUDED.vcpu, mem_gib = EXCLUDED.mem_gib, disk_gib = EXCLUDED.disk_gib`);
    return null;
  });
  if (out) return out;
  return {
    release: async (created) => {
      if (created) return;
      await ormRequired().execute(sql`DELETE FROM pod_reservations WHERE pod = ${o.pod}`).catch(() => undefined);
    },
  };
}

/** A step's pod is deleted: its row goes with it. Kept to its expiry instead, a step of five seconds held its
 *  account's room for two minutes, and the next steps waited for nobody (dev, 25 Dec 2026). */
export async function dropFlowReservation(pod: string): Promise<void> {
  if (!databaseEnabled()) return;
  await ormRequired().execute(sql`DELETE FROM pod_reservations WHERE pod = ${pod}`);
}

// ---------------------------------------------------------------- the worker

export interface CodeJobDeps {
  /** Whether the account has room for `size` now: the pods it has (runs and
   *  code), the code jobs admitted but not yet listed, against its pool.
   *  Called under the account's room lock. null: no room yet; a string: never. */
  room(job: CodeJob, q?: { execute: ReturnType<typeof ormRequired>["execute"] }): Promise<{ ok: true } | { wait: string } | { never: string }>;
  /** Make a job's pod. `container`: the pod is the container's (labelled with its id, living `deadlineSec`, taking any
   *  command up to the longest timeout), not this one job's. */
  ensurePod(o: { token: string; job: CodeJob; untilMs: number; deadlineSec: number; signal: AbortSignal; container?: string }): Promise<{ pod: string; ip: string } | { error: string; reason: string }>;
  deletePod(pod: string): Promise<void>;
  /** The one POST /call; its NDJSON lines (empty: lost after it went out; [{t:"refused"}]: never started). */
  call(o: { token: string; ip: string; body: unknown; signal: AbortSignal; onStart?: () => void }): Promise<CallLines>;
  /** Settle a hold (closeUntilLanded); injected for the tests. */
  settle(holdId: string, costUsd: number): Promise<void>;
  /** A sign of life on a hold (touchCall), so the meter's sweep never charges it whole. */
  touch(holdId: string): Promise<void>;
  /** When a pod's program stopped, if it has (the cluster's word); 0 when the cluster has no such pod (gone: no idle
   *  is charged past the last call's end, as the sweep does); null when it runs or cannot be told. Asked of a
   *  container's pod found broken, before it is deleted: the last idle ends there if earlier. */
  podStop?(pod: string): Promise<number | null>;
}

const WORKER = `${process.env.HOSTNAME ?? "worker"}-${process.pid}`;

/** Claim the oldest queued job and admit it to the account's room, under
 *  the account's lock (every copy takes the same one): the room check and
 *  the move to running — which makes the job a reservation every other
 *  check counts — are one step. No room: back in the queue a little later,
 *  until its start deadline. */
async function claim(deps: CodeJobDeps, now = Date.now(), onlyTenant: string | null = null): Promise<CodeJob | null> {
  if (!databaseEnabled()) {
    for (const j of [...mem.values()].filter((x) => x.state === "queued" && x.notBefore <= now).sort((a, b) => a.createdAt - b.createdAt)) {
      if (j.startDeadline <= now) {
        Object.assign(j, { state: "failed", chargeUsd: 0, error: "timeout: no room to start it before its start deadline", input: { command: "" } });
        memWake();
        continue;
      }
      let hasPod = false;
      if (j.containerId) {
        const took = await takeContainerForJob({ id: j.id, tenant: j.tenant, containerId: j.containerId }, undefined, now);
        if ("gone" in took) {
          Object.assign(j, { state: "failed", chargeUsd: 0, error: `invalid_tool_input: ${took.gone}`, input: { command: "" } });
          memWake();
          continue;
        }
        if ("wait" in took) {
          j.notBefore = now + 1000;
          continue;
        }
        hasPod = took.hasPod;
      }
      // A container whose pod is up already holds its room: its next call takes none more.
      const room = hasPod ? ({ ok: true } as const) : await deps.room(structuredClone(j));
      // Changed during that wait (expired on a read, cancelled): not this claim's any more; its container let go.
      if (j.state !== "queued" || j.cancelRequested || j.startDeadline <= Date.now()) {
        if (j.containerId) await containerCallReleased(j.containerId, j.id);
        continue;
      }
      if ("never" in room) {
        if (j.containerId) await containerCallReleased(j.containerId, j.id);
        Object.assign(j, { state: "failed", chargeUsd: 0, error: `too_large: ${room.never}`, input: { command: "" } });
        memWake();
        continue;
      }
      if ("wait" in room) {
        if (j.containerId) await containerCallReleased(j.containerId, j.id);
        j.notBefore = now + 2000;
        continue;
      }
      Object.assign(j, { state: "running", worker: WORKER });
      return structuredClone(j);
    }
    return null;
  }
  // The oldest due job, taken for this transaction (other copies skip it).
  return ormRequired().transaction(async (t) => {
    const r = await t.execute(sql`
      SELECT *, start_deadline <= now() AS late FROM code_jobs WHERE state = 'queued' AND NOT cancel_requested AND not_before <= now()
        AND (${onlyTenant}::text IS NULL OR tenant = ${onlyTenant})
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1`);
    const row = (r.rows as (Row & { late: boolean })[])[0];
    if (!row) return null;
    const job = fromRow(row);
    const fail = async (error: string) => {
      await t.execute(sql`
        WITH up AS (UPDATE code_jobs SET state = 'failed', charge_usd = 0, error = ${error}, input = '{"command":""}'::jsonb, finished_at = now() WHERE id = ${job.id} RETURNING id)
        SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
      // A container taken in this transaction is let go again: nothing ran in it.
      if (job.containerId) await t.execute(sql`UPDATE code_containers SET busy_job = NULL WHERE id = ${job.containerId} AND busy_job = ${job.id}`);
      return { ...job, state: "failed" as const, error, chargeUsd: 0, worker: null };
    };
    if (row.late) return fail("timeout: no room to start it before its start deadline");
    // In a container: taken under its row's lock, one call at a time (busy_job), in this same transaction — so a
    // room wait or a failure below rolls the take back with it.
    let hasPod = false;
    if (job.containerId) {
      // Taking a container changes whether it counts toward the team's "code_run at once" (busy counts; free past its
      // idle does not). No global lock here (the room check below may wait on the cluster): an admission counts a row
      // this holds as in use (teamContainersInUse), a take skips a row an admission holds, and the take judges
      // idleness on the clock after its row lock (clock_timestamp), so it never takes one an admission counted out.
      const took = await takeContainerForJob({ id: job.id, tenant: job.tenant, containerId: job.containerId }, t);
      if ("gone" in took) return fail(`invalid_tool_input: ${took.gone}`);
      if ("wait" in took) {
        await t.execute(sql`UPDATE code_jobs SET not_before = now() + interval '1 second' WHERE id = ${job.id}`);
        return { ...job, state: "queued" as const, worker: null };
      }
      hasPod = took.hasPod;
    }
    // One lock per account, the same name every copy and the flows' side
    // read: admitted jobs are counted by codeReservations until their pod shows.
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pod-room:${job.tenant}`}))`);
    // The reservations read on this transaction's own connection: a claim never waits on a second one. A container
    // whose pod is up already holds its room: its next call takes none more.
    const room = hasPod ? ({ ok: true } as const) : await deps.room(job, t);
    if ("never" in room) return fail(`too_large: ${room.never}`);
    if ("wait" in room) {
      await t.execute(sql`UPDATE code_jobs SET not_before = now() + interval '2 seconds' WHERE id = ${job.id}`);
      if (job.containerId) await t.execute(sql`UPDATE code_containers SET busy_job = NULL WHERE id = ${job.containerId} AND busy_job = ${job.id}`);
      return { ...job, state: "queued" as const, worker: null };
    }
    await t.execute(sql`UPDATE code_jobs SET state = 'running', worker = ${WORKER}, started_at = now() WHERE id = ${job.id}`);
    return { ...job, state: "running" as const, worker: WORKER };
  });
}

/** One claim, of one account's jobs only: the Postgres tests' way in. */
export const claimForTests = (deps: CodeJobDeps, tenant: string) => claim(deps, Date.now(), tenant);
export const markSentForTests = (job: CodeJob, pod: string) => markSent(job, pod);
/** For tests: change an in-process job's row as time would. */
export function patchJobForTests(id: string, patch: Partial<CodeJob>): void {
  const j = mem.get(id);
  if (j) Object.assign(j, patch);
}

/** running → sent, only for a job still ours, not cancelled, before its
 *  start deadline: the conditional write before the one call. */
async function markSent(job: CodeJob, pod: string): Promise<boolean> {
  // A container call goes out with room before its start deadline: the send then ends its container's last idle.
  const margin = job.containerId ? 2 : 0;
  if (!databaseEnabled()) {
    const j = mem.get(job.id);
    if (!j || j.state !== "running" || j.worker !== WORKER || j.cancelRequested || j.startDeadline <= Date.now() + margin * 1000) return false;
    // A container call's send time is set at the final check (mayStillSend), never here: a worker lost between the two
    // sent nothing, and its container's idle goes on.
    Object.assign(j, { state: "sent", podName: pod, sentAt: j.containerId ? null : Date.now() });
    return true;
  }
  const r = await ormRequired().execute(sql`
    UPDATE code_jobs SET state = 'sent', pod_name = ${pod}, sent_at = CASE WHEN container_id IS NULL THEN now() END
    WHERE id = ${job.id} AND state = 'running' AND worker = ${WORKER} AND NOT cancel_requested AND start_deadline > now() + make_interval(secs => ${margin})`);
  return (r.rowCount ?? 0) === 1;
}

/** A call marked sent that was stopped before anything went out: not a send (its container's last call's idle runs
 *  on past it). */
async function unmarkSent(id: string): Promise<void> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    if (j) j.sentAt = null;
    return;
  }
  await ormRequired().execute(sql`UPDATE code_jobs SET sent_at = NULL WHERE id = ${id}`);
}

/** The final state with what it is charged, in one write: the charge is
 *  never known apart from the answer (D5). Only a live row moves. The input
 *  is dropped here (D12): the result is all that is kept. */
/** finish, retried with the SAME outcome until it lands (a minute at most; false: it never did, or the row was
 *  already over — moved by the sweep): a
 *  failed write never turns a confirmed, charged result into a free unknown.
 *  Still not written: the row stays live and the sweep ends it at its
 *  deadline (Codex review). */
async function finishSure(job: CodeJob, state: "done" | "failed" | "unknown" | "cancelled", out: { result?: CodeResult; error?: string; chargeUsd: number; unsent?: true; idleEnd?: number | "send" }): Promise<boolean> {
  for (let i = 0, delay = 250; ; i++, delay = Math.min(delay * 2, 8_000)) {
    try {
      return await finish(job, state, out);
    } catch (err) {
      if (i >= 10) {
        opsError("code_job.finish_lost", err, { tenant: job.tenant });
        return false;
      }
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

let failFinishes = 0;
/** For the tests: the next `n` terminal writes throw, as a database blip would. */
export function failNextFinishForTests(n: number): void {
  failFinishes = n;
}

async function finish(job: CodeJob, state: "done" | "failed" | "unknown" | "cancelled", out: { result?: CodeResult; error?: string; chargeUsd: number; unsent?: true; idleEnd?: number | "send" }): Promise<boolean> {
  if (failFinishes > 0) {
    failFinishes--;
    throw new Error("test: the terminal write failed");
  }
  if (!databaseEnabled()) {
    const j = mem.get(job.id);
    if (!j || isFinal(j.state)) return false;
    Object.assign(j, { state, result: out.result ?? null, error: out.error ?? null, chargeUsd: out.chargeUsd, input: { command: "" }, finishedAt: Date.now() }, out.unsent ? { sentAt: null } : {});
    memWake();
    return true;
  }
  const r = await ormRequired().execute(sql`
    WITH up AS (
      -- A cancelled job's output is not kept: its turn ended, or its organization was deleted; only its charge is.
      UPDATE code_jobs SET state = ${state}, result = CASE WHEN cancel_requested THEN NULL ELSE ${out.result ? JSON.stringify(out.result) : null}::jsonb END, error = ${out.error ?? null},
        charged_secs = ${out.result ? out.result.seconds + (out.result.idle_seconds ?? 0) : 0},
        charge_usd = ${out.chargeUsd}, input = '{"command":""}'::jsonb, finished_at = now(),
        -- Marked sent, then taken back before anything went: not a send, in the same write as its outcome.
        sent_at = CASE WHEN ${!!out.unsent} THEN NULL ELSE sent_at END,
        -- Where the previous call's idle ended, as this call learned it (its send, the pod having answered; or the
        -- pod's stop): kept with the outcome, so a sweep never guesses past it (closeSentTails reads it first).
        idle_end_at = CASE WHEN ${out.idleEnd === "send"} THEN sent_at ELSE ${typeof out.idleEnd === "number" ? new Date(out.idleEnd) : null}::timestamptz END
      WHERE id = ${job.id} AND state IN ('queued', 'running', 'sent') RETURNING id)
    SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
  return (r.rowCount ?? 0) === 1;
}

/** How a charge is shared by a split hold (D10): the plan's hold first, up to what it held; the rest the wallet's.
 *  One hold: all of it. */
export function splitCharge(chargeUsd: number, job: Pick<CodeJob, "hold2Id" | "holdUsd">): { first: number; second: number } {
  const c = Math.max(0, chargeUsd);
  if (!job.hold2Id) return { first: c, second: 0 };
  const first = micro(Math.min(c, Math.max(0, job.holdUsd ?? 0)));
  return { first, second: micro(c - first) };
}

/** Settle a final job's hold(s) at what the row says, once: a split hold plan first, then the wallet. A settle that
 *  lands twice is the meter's no-op (closeUntilLanded), so a retry after a crash between the two never charges twice. */
export async function settleCodeJob(job: Pick<CodeJob, "id" | "holdId" | "hold2Id" | "holdUsd" | "chargeUsd">, settle: CodeJobDeps["settle"]): Promise<void> {
  const { first, second } = splitCharge(job.chargeUsd ?? 0, job);
  if (job.holdId) await settle(job.holdId, first);
  if (job.hold2Id) await settle(job.hold2Id, second);
  await markSettled(job.id);
}
async function markSettled(id: string): Promise<void> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    if (j) j.settledAt = Date.now();
    return;
  }
  await ormRequired().execute(sql`UPDATE code_jobs SET settled_at = now() WHERE id = ${id} AND settled_at IS NULL`);
}

/** A container call's idle after it is over (`idleS`, the seconds from its end to the next call's take or the
 *  container's end): added to its charge, never past its hold (the timeout plus CONTAINER_IDLE_S). `q`: the caller's
 *  transaction. Its hold is settled afterwards (settleContainerJobs, or the sweep). */
export async function chargeTail(jobId: string, idleS: number, q?: { execute: ReturnType<typeof ormRequired>["execute"] }): Promise<void> {
  const idle = Math.max(0, Math.min(CONTAINER_IDLE_S, Math.floor(Number.isFinite(idleS) ? idleS : 0)));
  if (!databaseEnabled()) {
    const j = mem.get(jobId);
    if (!j || j.state !== "done" || !j.result) return;
    j.result = withIdle(j.result, idle, j);
    j.chargeUsd = j.result.cost_usd;
    return;
  }
  const db = q ?? ormRequired();
  const r = await db.execute(sql`SELECT charged_secs, options, size, rates FROM code_jobs WHERE id = ${jobId} AND state = 'done' AND settled_at IS NULL FOR UPDATE`);
  const row = (r.rows as { charged_secs: number; options: CodeOptions; size: CodeSize; rates: CodeRates | null }[])[0];
  if (!row) return;
  const secs = Number(row.charged_secs) || 0;
  const total = Math.min(secs + idle, row.options.timeout_s + CONTAINER_IDLE_S);
  const usd = row.rates ? codeCost(total, row.size, row.rates) : 0;
  await db.execute(sql`
    UPDATE code_jobs SET charge_usd = ${usd}, charged_secs = ${secs + idle},
      result = CASE WHEN result IS NULL THEN NULL ELSE jsonb_set(jsonb_set(result, '{idle_seconds}', to_jsonb(${idle}::int)), '{cost_usd}', to_jsonb(${usd}::float8)) END
    WHERE id = ${jobId}`);
}

/** Container calls that are over and whose idle after them is over too: settled now (each tick), not at the
 *  five-minute sweep. */
export async function settleContainerJobs(settle: CodeJobDeps["settle"], budgetMs = 20_000): Promise<number> {
  let n = 0;
  if (!databaseEnabled()) {
    for (const j of mem.values()) {
      if (!j.containerId || !isFinal(j.state) || j.settledAt !== null || (await containerHoldsJob(j.id))) continue;
      await settleCodeJob(j, settle).then(() => n++, (err) => opsError("code_job.settle_failed", err, { tenant: j.tenant }));
    }
    return n;
  }
  // Batches until none are left or the budget is spent; a row that fails is skipped for the rest of this pass.
  const until = Date.now() + budgetMs;
  const failed: string[] = [];
  for (;;) {
    // One read: its charge, and that no container still counts it (running in one, or its idle after it).
    const rows = (await ormRequired().execute(sql`
      SELECT * FROM code_jobs j WHERE container_id IS NOT NULL AND state NOT IN ('holding', 'queued', 'running', 'sent') AND settled_at IS NULL
        AND NOT (${JSON.stringify(failed)}::jsonb ? id)
        AND NOT EXISTS (SELECT 1 FROM code_containers c WHERE c.id = j.container_id AND (c.tail_job = j.id OR c.busy_job = j.id))
      ORDER BY finished_at LIMIT 200`)).rows as Row[];
    for (const row of rows) {
      if (Date.now() > until) return n;
      await settleCodeJob(fromRow(row), settle).then(() => n++, (err) => (failed.push(row.id), opsError("code_job.settle_failed", err, { tenant: row.tenant })));
    }
    if (rows.length < 200) return n;
  }
}

/** Whether a container still counts this finished call: running in it (not freed yet), or its idle after it. */
async function containerHoldsJob(jobId: string): Promise<boolean> {
  // In-process: both read at one moment (a release between two awaits moves the job from busy to tail).
  if (!databaseEnabled()) return containerHoldsJobMem(jobId);
  return (await isTailPending(jobId)) || (await busyContainerOf(jobId));
}

/** What one call to a pod gave back: its NDJSON lines, and when — by the
 *  WORKER's clock — the "start" line arrived and the stream ended. */
export interface CallLines {
  lines: string[];
  startAt: number | null;
  endAt: number | null;
  /** An answer came from this call's pod: code-service's mark on it, past its token check (200, 400, 409, 413). Not
   *  when the connection failed (a `refused` line made here), nor any answer without the mark (another service at a
   *  reused address, an older pod image: then the pod's stop is asked, the safe way). */
  answered?: boolean;
}

/** jsonb holds no NUL: a program's NUL bytes are kept as U+FFFD. */
const noNul = (t: string) => t.replace(/\u0000/g, "\uFFFD");

/** The pod's NDJSON, read into a result — or why there is none. Seconds are
 *  the worker's (start line to end of stream), never the pod's own count: the
 *  command shares the pod and could stop or bend its program. A stream cut
 *  after the start (the command stopped the program, the pod died, a caller's
 *  cancel) is charged its confirmed seconds as a `cut` result; one with no
 *  start never ran and is free. Seconds never pass the timeout. */
export function readCodeStream(call: CallLines, job: Pick<CodeJob, "size" | "rates" | "options">): { result: CodeResult; started: true; cut: boolean } | { error: CodeErrorCode; message: string; started: false } {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let started = false;
  let exit: Record<string, unknown> | null = null;
  let file: CodeFileResult | undefined;
  let fileError: CodeResult["file_error"];
  for (const line of call.lines) {
    if (!line.trim()) continue;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (m.t === "refused") return { error: "unavailable", message: "the sandbox refused the call; nothing ran", started: false };
    if (m.t === "not_started") return { error: "unavailable", message: "the command could not start; nothing ran", started: false };
    if (m.t === "start") started = true;
    else if ((m.t === "out" || m.t === "err") && typeof m.d === "string") (m.t === "out" ? out : err).push(Buffer.from(m.d, "base64"));
    else if (m.t === "exit") exit = m;
    else if (m.t === "file" && m.r && typeof m.r === "object") file = m.r as CodeFileResult;
    else if (m.t === "file_error" && typeof m.code === "string") fileError = { code: (["file_not_found", "invalid_tool_input"].includes(m.code) ? m.code : "unavailable") as NonNullable<CodeResult["file_error"]>["code"], message: typeof m.message === "string" ? m.message : "the file operation failed" };
  }
  if (!started || call.startAt === null) {
    // Only an explicit refusal or not_started (above) says nothing ran; anything else — an empty answer, a partial
    // frame — is not known, and free (D5) all the same.
    return { error: "outcome_unknown", message: "the call to the sandbox was lost before the command was seen to start", started: false };
  }
  const ran = Math.max(0, ((call.endAt ?? call.startAt) - call.startAt) / 1000);
  const secs = Math.min(chargedSeconds(ran), job.options.timeout_s);
  const outB = exit ? Number(exit.out_bytes) || 0 : Buffer.concat(out).length;
  const errB = exit ? Number(exit.err_bytes) || 0 : Buffer.concat(err).length;
  const s = job.size;
  return {
    started: true,
    cut: !exit,
    result: {
      stdout: noNul(Buffer.concat(out).toString("utf8")),
      stderr: noNul(Buffer.concat(err).toString("utf8")),
      exit_code: exit && typeof exit.code === "number" ? exit.code : null,
      signal: exit && typeof exit.signal === "string" ? exit.signal : null,
      timed_out: exit ? exit.timed_out === true : ran >= job.options.timeout_s,
      stdout_truncated: outB > CODE_LIMITS.streamMax,
      stderr_truncated: errB > CODE_LIMITS.streamMax,
      stdout_bytes: outB,
      stderr_bytes: errB,
      seconds: secs,
      ...(file ? { file } : {}),
      ...(fileError ? { file_error: fileError } : {}),
      size: { name: s.name, vcpu: s.vcpu, memory_gib: s.memGiB, disk_gib: s.diskGiB },
      cost_usd: job.rates ? codeCost(secs, s, job.rates) : 0,
      ...(exit ? {} : { cut: true }),
    },
  };
}

const cancelled = async (id: string) => (await getCodeJob(id))?.cancelRequested === true;
/** The last word before a container call goes out, on the database's clock: still sent, not cancelled, 2 s or more
 *  before its start deadline (as markSent asked; read again, as its answer may have come late). */
async function mayStillSend(id: string): Promise<boolean> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    if (!j || j.state !== "sent" || j.cancelRequested || j.startDeadline <= Date.now() + 2000) return false;
    j.sentAt = Date.now();
    return true;
  }
  // Its send time is set here, at the final decision (markSent's was its transaction's start, before any wait).
  const r = await ormRequired().execute(sql`
    UPDATE code_jobs SET sent_at = clock_timestamp()
    WHERE id = ${id} AND state = 'sent' AND NOT cancel_requested AND start_deadline > clock_timestamp() + interval '2 seconds' RETURNING id`);
  return r.rows.length > 0;
}

/** Run one claimed job to its end. Never throws; never sends a call twice. */
export async function runCodeJob(job: CodeJob, deps: CodeJobDeps): Promise<void> {
  let beat: NodeJS.Timeout | null = null;
  const holds = [job.holdId, job.hold2Id].filter((x): x is string => !!x);
  if (holds.length) {
    const touch = () => holds.forEach((id) => void deps.touch(id).catch(() => undefined));
    touch();
    beat = setInterval(touch, 30_000);
    beat.unref?.();
  }
  try {
    await runCodeJobInner(job, deps);
  } catch (err) {
    opsError("code_job.finish_failed", err, { tenant: job.tenant });
  } finally {
    if (beat) clearInterval(beat);
  }
  // Settled from the row, whatever happened above: a row this worker did not
  // finish is left to the sweep.
  try {
    const now = await getCodeJob(job.id);
    // A container's call is settled by the scheduler (settleContainerJobs), in one read with whether its idle is
    // still counted: never at a charge read before that idle closed.
    if (now && isFinal(now.state) && now.settledAt === null && !now.containerId) await settleCodeJob(now, deps.settle);
  } catch (err) {
    opsError("code_job.settle_failed", err, { tenant: job.tenant });
  }
}

async function runCodeJobInner(job: CodeJob, deps: CodeJobDeps): Promise<void> {
  let token = crypto.randomBytes(24).toString("base64url");
  let pod: string | null = null;
  /** The pod is a container's: never deleted at the call's end unless the container ends (it is broken or lost). */
  let kept = false;
  let sent = false;
  let outcome: Parameters<typeof finishSure>[1] | null = null;
  const abort = new AbortController();
  // Until the worker sees the command start: its START deadline (making the pod,
  // sending the call, the start line). From the start: its timeout, enforced here —
  // abort, then the pod deleted — not only by the pod's own timer.
  let kill = setTimeout(() => abort.abort(), Math.max(0, job.startDeadline - Date.now()));
  // A cancel is watched the whole time: before the start it frees the job; after
  // it (the server tool's turn cut off) it stops the command, charged its seconds.
  const watch = setInterval(() => {
    void cancelled(job.id).then((c) => c && abort.abort(), () => undefined);
  }, 2000);
  kill.unref?.();
  watch.unref?.();
  // A container's call ends one of three ways: the pod is still good (free again, its idle clock started), nothing
  // ran (free again, its idle clock where it was), or the pod cannot be trusted any more (the container ends).
  let containerEnd: "good" | "untouched" | "broken" = "untouched";
  /** The pod was made for this call (the container's first, or after its pod went): if the call is never sent, the
   *  pod is no use to anyone and goes, the container kept with none. */
  let fresh = false;
  let madePod: string | null = null;
  /** A broken container pod's stop, as the cluster told it before the pod was deleted. */
  let podStoppedAt: number | null = null;
  /** The last call's idle being closed to this send (the pod answered): awaited, bounded, before the outcome. */
  let tailClosing: Promise<void> | null = null;
  // One close for this call (its start and its answer share it); a held row is skipped, never waited on (no
  // connection kept), and the release or the sweep closes that idle instead.
  const closeTail = () => closeTailBeforeNext(job.containerId!, false, job.id, null, true).then(() => undefined, (err) => opsError("code_container.tail_failed", err, { tenant: job.tenant }));
  /** The pod answered the call (a start, or a refusal: alive at the send): no stop is asked then. */
  let started = false;
  /** The last check before the send could not be read: refused as unavailable (not a deadline). */
  let checkUnread = false;
  const end = async (state: Parameters<typeof finishSure>[1], out: Parameters<typeof finishSure>[2], outputs?: string[]) => {
    outcome = state;
    // The pod goes first: a slow database never keeps a sandbox running.
    // A pod made for this call that never ran it: deleted, its container's row cleared of it (below).
    if (fresh && !sent && containerEnd === "untouched") kept = false;
    if (pod && (!kept || containerEnd === "broken")) {
      const p = pod;
      pod = null;
      // A container's pod found broken may have died long before this call reached it: its stop, asked before it goes,
      // bounds the last call's idle (bounded wait; unknown leaves the send as the bound).
      // Only for a call never seen to start: one that started proves the pod alive at its send.
      // A pod made for this call has no earlier idle to bound: it goes at once.
      if (job.containerId && containerEnd === "broken" && !started && !fresh && deps.podStop) podStoppedAt = await deps.podStop(p).catch(() => null);
      // The pod goes at once, whatever the database is doing. Not deleted: logged, and the pod sweep deletes it (its
      // job is no longer live) on its next pass.
      const deleting = deps.deletePod(p).catch((err) => opsError("code_job.pod_delete_failed", err, { tenant: job.tenant }));
      // Ended now, with that bound, before the outcome is written (retried, as the release is): a sweep that sees the
      // outcome finds the container already ended at the pod's stop, never closing the last idle at the send instead.
      // Not for a call with a result (it started): that outcome is written first, never held behind this.
      // Also for a call the pod answered with no result (not_started, a refusal): its end is bounded at the send,
      // recorded before the failed outcome (the answer's own tail close may have skipped a held row).
      if (job.containerId && containerEnd === "broken" && state !== "done") {
        for (let i = 0; ; i++) {
          try {
            // Each try waits at most 2 s on a held row (five tries, then the outcome goes on regardless).
            await endContainer(job.containerId, podStoppedAt, 2_000);
            break;
          } catch (err) {
            if (i >= 4) {
              opsError("code_job.container_end_failed", err, { tenant: job.tenant });
              break;
            }
            await new Promise((r) => setTimeout(r, 250 * 2 ** i));
          }
        }
      }
      await deleting;
    }
    // A broken call with no result keeps the boundary it learned on its own row too (the container's end above may
    // not have been written).
    if (job.containerId && containerEnd === "broken" && state !== "done") {
      if (started) out = { ...out, idleEnd: "send" };
      else if (podStoppedAt !== null) out = { ...out, idleEnd: podStoppedAt };
    }
    // The last idle's close (started when the pod answered) lands before the outcome a sweep could act on; bounded,
    // so a held row never keeps this call's result from being written.
    if (tailClosing) {
      let t: NodeJS.Timeout | undefined;
      await Promise.race([tailClosing, new Promise<void>((r) => { t = setTimeout(r, 10_000); t.unref?.(); })]).finally(() => clearTimeout(t));
    }
    if (outputs && out.result) out.result.content = await storeCodeOutputs(job, outputs, job.deadline);
    // The outcome is written first: a container is never free again before its call's result and charge are kept.
    // Not kept (lost, or the row already over): it stays busy with a finished job, and the sweep ends it.
    let landed = await finishSure(job, state, out);
    // Not moved: either another writer ended it, or this write landed and its answer was lost. Read: the row with
    // this very outcome is this call's, landed.
    if (!landed && job.containerId) {
      const now = await getCodeJob(job.id).catch(() => null);
      landed = !!now && now.state === state && (now.chargeUsd ?? 0) === out.chargeUsd;
    }
    // A call the pod ran is released only once its outcome is kept; one never sent (nothing ran) or a broken pod is
    // settled whatever the row says (another writer may have ended the job first).
    if (job.containerId && (landed || containerEnd !== "good")) {
      const how = fresh && !sent && containerEnd === "untouched" ? "unmade" : containerEnd;
      // Retried: one failed update must not leave a good container busy until the sweep ends it (and its files).
      for (let i = 0; ; i++) {
        try {
          await settleContainer(job, how, madePod, podStoppedAt);
          break;
        } catch (err) {
          if (i >= 4) {
            opsError("code_job.container_release_failed", err, { tenant: job.tenant });
            break;
          }
          await new Promise((r) => setTimeout(r, 250 * 2 ** i));
        }
      }
    }
  };
  const free = (state: "failed" | "cancelled", error: string, unsent?: true) => end(state, { error, chargeUsd: 0, ...(unsent ? { unsent } : {}) });
  try {
    let made: { pod: string; ip: string } | { error: string; reason: string };
    const box = job.containerId ? await readContainer(job.containerId) : null;
    if (job.containerId && (!box || box.state !== "live" || box.busyJob !== job.id)) {
      return void (await free("failed", "invalid_tool_input: the container has ended or expired; nothing ran"));
    }
    const opened = box?.podName ? openContainerToken(box) : null;
    if (opened && "retry" in opened) {
      // This worker has not loaded the team's key yet: nothing is wrong with the pod. The container is free again.
      return void (await free("failed", "unavailable: the container's sandbox could not be reached from here yet — try again in a moment; nothing ran"));
    }
    const boxToken = opened?.token ?? null;
    if (box?.podName && box.podIp && boxToken) {
      // The container's pod is up: this call goes to it, with its token.
      token = boxToken;
      made = { pod: box.podName, ip: box.podIp };
      kept = true;
    } else if (box?.podName) {
      // A pod written down whose token does not open here: it cannot be called, so the container ends.
      containerEnd = "broken";
      pod = box.podName;
      kept = true;
      return void (await free("failed", "unavailable: the container's sandbox cannot be reached; nothing ran"));
    } else {
      let sealed: string | null = null;
      if (job.containerId) ({ token, sealed } = newContainerToken(job.tenant, job.containerId));
      made = await deps.ensurePod({
        token, job, untilMs: job.startDeadline, signal: abort.signal,
        ...(job.containerId ? { container: job.containerId, deadlineSec: CONTAINER_POD_LIFE_S } : { deadlineSec: Math.ceil((job.deadline - Date.now()) / 1000) }),
      });
      if (!("error" in made) && job.containerId) {
        // Made for this call: if the call is never sent it goes, and the row is cleared of it if it names it.
        fresh = true;
        madePod = made.pod;
        // Not kept until its row names it: a write that fails or throws leaves a pod no one's, deleted at the end
        // (a write that landed unseen names a pod gone: the next call finds it unreachable and ends the container).
        pod = made.pod;
        if (!(await setContainerPod(job.containerId, job.id, { name: made.pod, ip: made.ip, sealed: sealed! }))) {
          return void (await free("failed", "unavailable: the container changed while its sandbox was made; nothing ran"));
        }
        kept = true;
      }
    }
    if ("error" in made) {
      opsLog("warn", "code_job.pod_failed", { tenant: job.tenant, reason: made.reason });
      const c = await cancelled(job.id).catch(() => false);
      return void (await free(c ? "cancelled" : "failed", c ? "cancelled: the caller left before the command began" : "unavailable: the sandbox could not be started; nothing ran"));
    }
    pod = made.pod;
    if (!(await markSent(job, made.pod))) {
      const c = await cancelled(job.id).catch(() => false);
      return void (await free(c ? "cancelled" : "failed", c ? "cancelled: the caller left before the command began" : "timeout: the sandbox started past its start deadline; nothing ran"));
    }
    // A container call is the persistent sandbox's: a cancel (or the deadline) that came while it was being marked
    // sent is read again now, not left to the watcher's next poll, so a cancelled command never runs in it.
    // Unreadable: taken as cancelled (fails closed: nothing goes out unchecked; the call is freed, its send taken back).
    if (job.containerId && !abort.signal.aborted && !(await mayStillSend(job.id).catch(() => ((checkUnread = true), false)))) abort.abort();
    // The start deadline passed (or a cancel came) while it was being marked sent: nothing has gone out yet. Its
    // send time is taken back, so the container's last call's idle (still named on the container, its charge not
    // settled) runs on past it, from where it began.
    if (abort.signal.aborted) {
      // At once (a sweep before the outcome is written never takes it for a send), and again in the retried terminal
      // write itself, so a failure here never leaves it standing.
      if (job.containerId) await unmarkSent(job.id).catch((err) => opsError("code_job.unmark_failed", err, { tenant: job.tenant }));
      const c = await cancelled(job.id).catch(() => false);
      return void (await free(c ? "cancelled" : "failed", c ? "cancelled: the caller left before the command began" : checkUnread ? "unavailable: the sandbox could not confirm the call before sending it; nothing ran" : "timeout: the sandbox started past its start deadline; nothing ran", true));
    }
    sent = true;
    let got: CallLines;
    try {
      got = await deps.call({
        token, ip: made.ip, body: codeCallBody(job.id, job.input, job.options.timeout_s), signal: abort.signal,
        onStart: () => {
          clearTimeout(kill);
          kill = setTimeout(() => abort.abort(), job.options.timeout_s * 1000 + 1_000);
          kill.unref?.();
          // Seen to start: its pod was alive at the send, so the last call's idle closes now, to that send (kept even
          // if this worker is lost before its outcome is written). Not closed here: its release closes it.
          if (job.containerId) tailClosing ??= closeTail();
        },
      });
    } catch {
      got = { lines: [], startAt: null, endAt: null };
    }
    // An answer from the pod (a start, or a refusal such as not_started) proves it alive at the send: the last call's
    // idle closes now, to that send, before anything else can delete its pod (a start closed it already).
    if (got.answered || got.startAt !== null) {
      started = true;
      // Beside the pod's deletion, never before it (end() waits for it, bounded, before writing the outcome).
      if (job.containerId) tailClosing ??= closeTail();
    }
    const read = readCodeStream(got, job);
    if ("result" in read) {
      started = true;
      // A stream cut mid-way (the pod died, the command stopped its program, a cancel) leaves a pod no one can vouch
      // for: the container ends. A whole answer, any exit code or a timeout included, leaves it good.
      containerEnd = read.cut ? "broken" : "good";
      const result = read.result;
      const outputs = "command" in job.input && !read.cut && !result.timed_out ? got.lines : undefined;
      // The seconds are capped at the timeout once (readCodeStream), so the result's price and the charge are one number.
      await end("done", { result, chargeUsd: result.cost_usd }, outputs);
      return;
    }
    // Never seen to start: free (D5) — refused, not started, or lost before its start line. A container's pod that
    // refused or lost the call is not trusted again.
    containerEnd = "broken";
    await end(read.error === "outcome_unknown" ? "unknown" : "failed", { error: `${read.error}: ${read.message}`, chargeUsd: 0 });
  } catch (err) {
    opsError("code_job.failed", err, { tenant: job.tenant });
    if (sent) containerEnd = "broken";
    // Only when no outcome was decided: one that was is retried as it is (finishSure), never replaced by a free one.
    // Not sent (markSent's write may have landed unseen): its send time is cleared in the same write.
    if (outcome === null) await end(sent ? "unknown" : "failed", { error: sent ? "outcome_unknown: the worker lost the call" : "unavailable: the code call failed; nothing ran", chargeUsd: 0, ...(sent ? {} : { unsent: true as const }) }).catch(() => undefined);
  } finally {
    clearTimeout(kill);
    clearInterval(watch);
    if (pod && !kept) await deps.deletePod(pod).catch(() => undefined);
  }
}

/** A container's call is over: free again (its idle clock started when the pod ran it), or ended when its pod can no
 *  longer be trusted — then its pod is deleted by whoever ends it (here, or the container sweep). */
async function settleContainer(job: CodeJob, how: "good" | "untouched" | "broken" | "unmade", podMade: string | null = null, stoppedAt: number | null = null): Promise<void> {
  if (!job.containerId) return;
  if (how === "unmade") return containerPodDropped(job.containerId, job.id, podMade);
  if (how === "good") return containerCallEnded(job.containerId, job.id);
  if (how === "untouched") return containerCallReleased(job.containerId, job.id);
  await endContainer(job.containerId, stoppedAt);
}

/** A container call's result with the idle seconds after it: charged at the size given, with its command's seconds,
 *  never past what its hold covers (the timeout plus CONTAINER_IDLE_S). */
export function withIdle(r: CodeResult, idleS: number, job: Pick<CodeJob, "size" | "rates" | "options">): CodeResult {
  const idle = Math.max(0, Math.min(CONTAINER_IDLE_S, Math.floor(idleS)));
  const total = Math.min(r.seconds + idle, job.options.timeout_s + CONTAINER_IDLE_S);
  return { ...r, idle_seconds: idle, cost_usd: job.rates ? codeCost(total, job.size, job.rates) : 0 };
}

/** Rows past their deadline (a worker that died, a notify lost) end: a sent
 *  one `unknown`, any other `failed`, both free. Then every hold not settled
 *  is settled: a final job's at its charge, a hold no job took (a gateway
 *  that died between the hold and the insert) at zero. Rows are kept a day
 *  (D12: the result 24 h), then deleted. */
export async function sweepCodeJobs(settle: CodeJobDeps["settle"], now = Date.now()): Promise<number> {
  let n = 0;
  if (!databaseEnabled()) {
    for (const j of mem.values()) {
      // A container call marked sent with no send time sent nothing (its time is set at the final check).
      const unsent = j.state === "sent" && !!j.containerId && !j.sentAt;
      if ((j.state === "queued" || j.state === "running" || unsent) && j.startDeadline < now) Object.assign(j, { state: "failed", chargeUsd: 0, input: { command: "" }, error: "timeout: it did not start before its start deadline; nothing ran", finishedAt: now });
      if (!isFinal(j.state) && j.deadline + 10_000 < now) {
        const sent = j.state === "sent" && !(j.containerId && !j.sentAt);
        Object.assign(j, { state: sent ? "unknown" : "failed", chargeUsd: 0, error: sent ? "outcome_unknown: its worker was lost after the call went out" : "timeout: its worker was lost; nothing ran" });
        n++;
      }
      if (isFinal(j.state) && j.settledAt === null && !(j.containerId && (await containerHoldsJob(j.id)))) await settleCodeJob(j, settle).catch((err) => opsError("code_job.settle_failed", err, { tenant: j.tenant }));
      if (j.state === "holding" && j.createdAt + 120_000 < now) Object.assign(j, { state: "failed", chargeUsd: 0, input: { command: "" }, error: "unavailable: its price was never held; nothing ran" });
      if (isFinal(j.state) && j.settledAt !== null && j.createdAt + 86_400_000 < now) mem.delete(j.id);
    }
    if (n) memWake();
    return n;
  }
  const db = ormRequired();
  const r = await db.execute(sql`
    WITH up AS (
      UPDATE code_jobs SET
        -- A container call marked sent with no send time sent nothing (its time is set at the final check).
        state = CASE WHEN state = 'sent' AND (container_id IS NULL OR sent_at IS NOT NULL) THEN 'unknown' ELSE 'failed' END,
        error = CASE WHEN state = 'sent' AND (container_id IS NULL OR sent_at IS NOT NULL) THEN 'outcome_unknown: its worker was lost after the call went out' ELSE 'timeout: its worker was lost; nothing ran' END,
        charge_usd = 0, input = '{"command":""}'::jsonb, finished_at = now()
      WHERE state IN ('queued', 'running', 'sent') AND deadline < now() - interval '10 seconds' RETURNING id)
    SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
  n = r.rowCount ?? 0;
  // Not started by its start deadline (no worker serving, a worker lost before the call went out): failed, free, at
  // once — not held until the whole job's deadline.
  await expireLateCodeJobs(db);
  await db.execute(sql`DELETE FROM pod_reservations WHERE expires_at < now() - interval '1 minute'`);
  // (Claims left holding past two minutes are failed by expireLateCodeJobs above — before any hold they made is five
  // minutes old, and the orphan close below also waits while the account has a claim holding.)
  // A live job's hold is kept alive here too, not only by its worker: the
  // meter settles an open row it has not heard from in fifteen minutes at its
  // whole estimate, and a job may live longer than that (a worker lost early
  // in a long command is only swept at the job's deadline).
  const live = (await db.execute(sql`SELECT hold_id, hold2_id FROM code_jobs j WHERE hold_id IS NOT NULL AND (state IN ('holding', 'queued', 'running', 'sent')
    OR EXISTS (SELECT 1 FROM code_containers c WHERE c.id = j.container_id AND c.tail_job = j.id))`)).rows as { hold_id: string; hold2_id: string | null }[];
  for (const h of live) for (const id of [h.hold_id, h.hold2_id]) if (id) await touchCall(id).catch(() => undefined);
  // A worker settles its own job at once; one that has not after a minute is the sweep's.
  // (A container's call whose idle after it is still being counted waits for that idle to be over.)
  const due = (await db.execute(sql`SELECT * FROM code_jobs j WHERE state NOT IN ('queued', 'running', 'sent') AND settled_at IS NULL AND finished_at < now() - interval '1 minute'
    AND NOT EXISTS (SELECT 1 FROM code_containers c WHERE c.id = j.container_id AND (c.tail_job = j.id OR c.busy_job = j.id)) LIMIT 200`)).rows as Row[];
  for (const row of due) await settleCodeJob(fromRow(row), settle).catch((err) => opsError("code_job.settle_failed", err, { tenant: row.tenant }));
  // Holds no job took: open code_run rows on the meter older than five
  // minutes with no code job naming them. Closed at zero — nothing ran.
  const orphans = (await db.execute(sql`
    SELECT u.id FROM model_usage u WHERE u.provider = 'foldrun' AND u.model = ${CODE_MODEL} AND u.status = 'open' AND u.settled_key IS NULL
      AND u.created_at < now() - interval '5 minutes' AND NOT EXISTS (SELECT 1 FROM code_jobs j WHERE j.hold_id = u.id OR j.hold2_id = u.id)
      -- Never while the organization has a claim being admitted: a hold is made after its claim commits, so a hold whose
      -- claim could still be activated is seen with that claim here, whatever the gateway's clock wrote on the hold
      -- (Codex review). A claim failed or activated cannot then name this hold.
      AND NOT EXISTS (SELECT 1 FROM code_jobs c WHERE c.tenant = u.tenant AND c.state = 'holding') LIMIT 200`)).rows as { id: string }[];
  for (const o of orphans) await settle(o.id, 0).catch((err) => opsError("code_job.orphan_settle_failed", err));
  // The answer is kept a day (D12), whatever billing's state: its output goes then; the row stays for its hold's
  // settlement and goes once settled.
  await db.execute(sql`UPDATE code_jobs SET result = NULL WHERE result IS NOT NULL AND finished_at < now() - interval '1 day'`);
  // Kept a day from its answer (D12), then gone.
  // Each job's end customer recorded before the job goes (plan limits slice 1b).
  await db.transaction(async (t) => {
    const gone = await t.execute(sql`DELETE FROM code_jobs WHERE finished_at < now() - interval '1 day' AND state NOT IN ('holding', 'queued', 'running', 'sent') AND settled_at IS NOT NULL RETURNING tenant, customer, created_at`);
    await captureBeforePrune(t, (gone.rows as { tenant: string; customer: string | null; created_at: Date }[]).map((r) => ({ tenant: r.tenant, customer: r.customer, at: r.created_at })));
  });
  return n;
}

/** The ids of live jobs, for the pod sweep. */
export async function liveCodeJobIds(): Promise<Set<string>> {
  if (!databaseEnabled()) return new Set([...mem.values()].filter((j) => !isFinal(j.state)).map((j) => j.id));
  const r = await ormRequired().execute(sql`SELECT id FROM code_jobs WHERE state IN ('holding', 'queued', 'running', 'sent')`);
  return new Set((r.rows as { id: string }[]).map((x) => x.id));
}

let workerTimer: NodeJS.Timeout | null = null;
let draining: Promise<void> | null = null;
let again = false;
let inFlight = 0;
/** At most this many jobs at once per worker copy. */
const PER_WORKER = 4;

export function drainCodeJobs(deps: CodeJobDeps): Promise<void> {
  if (draining) {
    again = true;
    return draining;
  }
  draining = (async () => {
    // Each pass looks at most this many rows, so jobs waiting for room never spin it.
    for (let looked = 0; inFlight < PER_WORKER && looked < 20; looked++) {
      const job = await claim(deps);
      if (!job) break;
      if (job.state !== "running") continue;
      inFlight++;
      void runCodeJob(job, deps).finally(() => {
        inFlight--;
        void drainCodeJobs(deps);
      });
    }
  })()
    .catch((err) => opsError("code_job.claim_failed", err))
    .finally(() => {
      draining = null;
      if (again) {
        again = false;
        void drainCodeJobs(deps);
      }
    });
  return draining;
}

export function startCodeJobs(deps: CodeJobDeps): void {
  if (workerTimer) return;
  const kick = () => void drainCodeJobs(deps);
  if (databaseEnabled()) listen(JOB_CHANNEL, kick, { up: kick, down: kick });
  else memWaiters.add(kick);
  workerTimer = setInterval(kick, 2000);
  workerTimer.unref?.();
  kick();
  opsLog("info", "code_job.started", {});
}

export function stopCodeJobsForTests(): void {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

// ---------------------------------------------------------------- the real deps

/** POST the one call. Refused or no connection: a refused line (nothing
 *  ran). Lost once it may have gone out: the lines so far. The worker's clock
 *  marks when the "start" line arrived and when the stream ended. */
export function postCodeCall(target: { host: string; port: number }, token: string, body: unknown, signal: AbortSignal, onStart?: () => void): Promise<CallLines> {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    let buf = "";
    let answered = false;
    /** The answer carries code-service's mark (see code-service.mjs): this pod's program, not another service. */
    let ours = false;
    let settled = false;
    // A monotonic clock (a wall-clock step never moves a price); the end is the exit frame's arrival, or the cut.
    const clock = () => performance.now();
    let startAt: number | null = null;
    let exitAt: number | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      // Complete frames only: the tail after the last newline is a frame cut mid-way, never read as one.
      const lines = answered ? buf.split("\n").slice(0, -1) : [];
      resolve({ lines, startAt, endAt: startAt === null ? null : exitAt ?? clock(), answered: answered && ours });
    };
    const refused = (byPod: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ lines: [JSON.stringify({ t: "refused" })], startAt: null, endAt: null, answered: byPod });
    };
    const req = http.request({ host: target.host, port: target.port, method: "POST", path: "/call", headers: { "content-type": "application/json", "content-length": data.length, "x-foldrun-code-token": token }, signal }, (res) => {
      ours = res.headers["x-foldrun-code-service"] === "1";
      // Unmarked: not code-service (another service at a reused address). No frame of it is read: never a start,
      // never a result; the call is refused, free.
      if (!ours) {
        // Not drained: an unknown service's body is never read, however long it streams.
        res.destroy();
        return refused(false);
      }
      if (res.statusCode !== 200) {
        res.resume();
        // Proof of this container's pod only from code-service's own refusals past its token check (400, 409, 413):
        // anything else (another pod's 403, a 404, a redirect, a 5xx) may be someone else at a reused address.
        const s = res.statusCode ?? 0;
        return refused(s === 400 || s === 409 || s === 413);
      }
      answered = true;
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        buf += c;
        // The start line is the program's first; seen once, the clock runs.
        // Complete frames only (their newline arrived), timed as they arrive.
        if (startAt === null && /(^|\n)\{"t":"start"[^\n]*\n/.test(buf)) {
          startAt = clock();
          onStart?.();
        }
        if (startAt !== null && exitAt === null && /(^|\n)\{"t":"exit"[^\n]*\n/.test(buf)) exitAt = clock();
        // The pod caps each stream; this is the backstop (base64 and framing included).
        if (buf.length > 4 * 1024 * 1024) req.destroy(new Error("the sandbox's answer is too large"));
      });
      res.on("end", done);
      res.on("error", done);
      res.on("close", done);
    });
    req.on("error", (err: NodeJS.ErrnoException) => (!answered && (err.code === "ECONNREFUSED" || err.code === "EHOSTUNREACH") ? refused(false) : done()));
    req.end(data);
  });
}

/** The real cluster, for the worker (boot.ts). */
export async function codeJobDeps(): Promise<CodeJobDeps> {
  const { ensureCodePod, deleteCodePod, CODE_PORT } = await import("./code-pods.ts");
  const { accountSegment } = await import("./account-pod.ts");
  const { codeRoom } = await import("./code-room.ts");
  return {
    room: (job, q) => codeRoom(job, q),
    ensurePod: ({ token, job, untilMs, deadlineSec, signal, container }) => {
      const seg = accountSegment(job.tenant);
      if (!seg) return Promise.resolve({ error: "the organization has no pod name", reason: "no_segment" });
      // A container's pod serves every later call too: its label is the container's id (the pod sweep keeps it while
      // the container is live) and it takes any command up to the longest timeout.
      return ensureCodePod({ token, seg, job: container ?? job.id, size: job.size, untilMs, deadlineSec, timeoutMaxS: container ? CODE_LIMITS.timeoutMaxS : job.options.timeout_s, ...(container ? { keepProcs: true } : {}), signal });
    },
    deletePod: (pod) => deleteCodePod(pod),
    call: ({ token, ip, body, signal, onStart }) => postCodeCall({ host: ip, port: CODE_PORT }, token, body, signal, onStart),
    settle: async (holdId, costUsd) => {
      const r = await closeUntilLanded(holdId, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd });
      if (!r.landed) throw new Error("the hold's close has not landed yet");
    },
    touch: (holdId) => touchCall(holdId),
    podStop: async (pod) => (await import("./code-pods.ts")).codePodStop(pod),
  };
}
