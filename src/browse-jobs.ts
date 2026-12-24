// A cloud browser call with no run behind it (FOL-313): web_browse on
// /v1/messages, and the laptop's cloud browser (FOL-304). The design and the
// rules Codex added are foldrun-infra docs/web-browse-backend-plan.md; in
// short:
//
//   gateway ──INSERT browse_jobs (queued) + notify──▶ worker
//                                                      claims it (SKIP LOCKED)
//                                                      a browse-job egress lease (no run, no secrets, ends at the deadline)
//                                                      one single-use browse pod
//                                                      state → sent, then ONE POST /call (never sent again)
//   gateway ◀── row done | failed | unknown + notify ──┘ pod deleted, lease released
//
// One deadline from admission to answer. A caller that leaves sets
// cancel_requested; the worker checks it at claim, before the call and every
// two seconds during it (aborting the call kills the pod's process group).
// A row past its deadline is settled by the sweep: a sent one is `unknown`
// (the page may have been acted on), never retried.
//
// The input is typed (BrowseInput) and turned into browse.mjs's argv here:
// no caller argv, env or files. At most five flat steps of a fixed list —
// no `if`, no `eval`, no uploads, downloads, cookies, mocks or captchas.
// Without a database (tests, one process) the rows live in this process.

import { browserLaunch, type BrowserLaunch } from "../../foldrun-core/src/browser-events.ts";
import { captureBeforePrune } from "./tracked-customers.ts";
import crypto from "node:crypto";
import http from "node:http";
import { sql } from "drizzle-orm";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { listen } from "./pg-listen.ts";
import { refusalIn, refusalLine, refusalText, type Refusal } from "./web-refusal.mjs";

export const JOB_CHANNEL = "foldrun_browse_job";
export const DONE_CHANNEL = "foldrun_browse_done";

// ---------------------------------------------------------------- the input

export type BrowseMode = "markdown" | "text" | "screenshot";
export type BrowseStep = Record<string, unknown>;
export interface BrowseInput {
  url: string;
  steps?: BrowseStep[];
  mode?: BrowseMode;
  engine?: "chrome" | "chromium";
  version?: string;
  /** false: the same browser with a window, as an agent's `web.browse.headless`. */
  headless?: false;
  /** The tool's domain rule, held by the job's egress lease on every
   *  connection the browser makes (redirects and subresources too). */
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface BrowseResult {
  browser?: BrowserLaunch;
  url: string;
  /** The page's own HTTP status, when it was an error (400 and up). */
  status?: number;
  /** The page as markdown or text (mode markdown | text). */
  text?: string;
  /** mode screenshot: the page as a PNG, base64. */
  screenshot?: { media_type: "image/png"; data: string };
}

export type BrowseErrorCode = "invalid_tool_input" | "url_not_accessible" | "too_many_requests" | "unavailable" | "timeout" | "outcome_unknown" | "screenshot_too_large" | "duplicate";

/** FOLDRUN_BROWSE_START_S as milliseconds: a whole number of seconds, 10 to
 *  600, else the default (Codex: Infinity passed a "> 0" check and broke the
 *  insert; under 10 s no pod can be made before its own deadline check). */
export function startSetting(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 10 && n <= 600 ? n * 1000 : fallback;
}

export const LIMITS = {
  /** Live jobs across every account at once (Codex: the shared queue is capped). */
  liveJobsTotal: Number(process.env.FOLDRUN_BROWSE_JOBS_MAX) > 0 ? Number(process.env.FOLDRUN_BROWSE_JOBS_MAX) : 20,
  steps: 5,
  stepTextChars: 2000,
  urlChars: 2048,
  screenshotBytes: 1024 * 1024,
  textChars: 200_000,
  /** The call itself, from the moment it is sent to its answer. What a call is
   *  priced on (pricing.ts BROWSE_MINUTES): the wait for a browser is not. */
  deadlineMs: 45_000,
  /** The most a job waits for its browser before the call is sent: the queue,
   *  a runner node the cluster may have to start (~80 s cold, FOL-405/407),
   *  the pod coming up (FOL-718, owner 3 Dec 2026: "wait for the machine").
   *  foldrun's own cost, never charged. A job's deadline is this plus the call. */
  startMs: startSetting(process.env.FOLDRUN_BROWSE_START_S, 120_000),
  /** The start allowance for a caller whose connection carries no byte while it
   *  waits: POST /v1/browse from a client that has not asked for a kept-alive
   *  reply (gateway-door wantsKeepAlive). None: its job keeps the one 45 s
   *  deadline of before FOL-718, start and call together, since Cloudflare
   *  closes a connection quiet for 100 s. A non-streaming /v1/messages is kept
   *  alive (jsonKeepAlive, FOL-719) and has the whole allowance. */
  quietStartMs: 0,
  liveJobsPerKey: 1,
  liveJobsPerAccount: 2,
};

/** The steps a call may take: read and act on the page, nothing that runs
 *  code, reaches the account's files or secrets, or branches. */
const STEP_KINDS = new Set(["click", "dblclick", "hover", "fill", "type", "press", "select", "check", "uncheck", "wait", "scroll", "goto", "back", "forward", "reload", "focus", "clear"]);
/** The keys each kind may carry beside its own. */
const STEP_KEYS = new Set([...STEP_KINDS, "text", "value", "key", "gone", "matches"]);

function httpUrl(u: unknown): string | null {
  if (typeof u !== "string" || !u || u.length > LIMITS.urlChars) return null;
  try {
    const p = new URL(u);
    if (p.protocol !== "http:" && p.protocol !== "https:") return null;
    if (p.username || p.password) return null;
    if (p.port && p.port !== "80" && p.port !== "443") return null;
    return p.toString();
  } catch {
    return null;
  }
}

const domains = (v: unknown): string[] | undefined | null => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 100 || !v.every((d) => typeof d === "string" && /^[a-z0-9.*-]{1,253}$/i.test(d))) return null;
  return v as string[];
};

/** The caller's input, checked: the typed input, or why not. */
export function checkBrowseInput(raw: unknown): { input: BrowseInput } | { error: "invalid_tool_input"; message: string } {
  const bad = (message: string) => ({ error: "invalid_tool_input" as const, message });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("the input is an object with url");
  const r = raw as Record<string, unknown>;
  const url = httpUrl(r.url);
  if (!url) return bad("url is an http(s) address on port 80 or 443, without a login in it");
  const engine = r.engine ?? r.browser;
  if (r.browser !== undefined && r.browser !== engine) return bad("browser and engine disagree");
  if (engine !== undefined && engine !== "chrome" && engine !== "chromium") return bad("engine is chrome or chromium");
  const version = r.version;
  if (version !== undefined && (typeof version !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(version) || version.includes(".."))) return bad("version is a build label");
  if (r.headless !== undefined && typeof r.headless !== "boolean") return bad("headless is true or false");
  const mode = r.mode ?? "markdown";
  if (mode !== "markdown" && mode !== "text" && mode !== "screenshot") return bad("mode is markdown, text or screenshot");
  let steps: BrowseStep[] | undefined;
  if (r.steps !== undefined) {
    if (!Array.isArray(r.steps) || r.steps.length > LIMITS.steps) return bad(`steps is a list of at most ${LIMITS.steps}`);
    steps = [];
    for (const s of r.steps) {
      if (!s || typeof s !== "object" || Array.isArray(s)) return bad("each step is an object");
      const keys = Object.keys(s);
      const kinds = keys.filter((k) => STEP_KINDS.has(k));
      if (kinds.length !== 1) return bad(`each step is one of ${[...STEP_KINDS].join(", ")}`);
      if (keys.some((k) => !STEP_KEYS.has(k))) return bad(`a ${kinds[0]} step carries only its own fields`);
      for (const k of keys) {
        const v = (s as Record<string, unknown>)[k];
        if (typeof v === "string" ? v.length > LIMITS.stepTextChars : !(typeof v === "number" || typeof v === "boolean")) return bad(`a step's ${k} is a short string, a number or true/false`);
      }
      const st = s as Record<string, unknown>;
      if (st.wait === "fn") return bad("a wait step cannot run code");
      if (typeof st.wait === "number" && !(st.wait >= 0 && st.wait <= 5000)) return bad("a wait is at most 5000 ms");
      if (st.goto !== undefined && !httpUrl(st.goto)) return bad("goto is an http(s) address on port 80 or 443");
      steps.push({ ...st });
    }
  }
  const allowed = domains(r.allowed_domains ?? r.allowedDomains);
  const blocked = domains(r.blocked_domains ?? r.blockedDomains);
  if (allowed === null || blocked === null) return bad("allowed_domains and blocked_domains are lists of host names");
  return { input: { url, mode, ...(engine ? { engine } : {}), ...(version ? { version } : {}), ...(r.headless === false ? { headless: false as const } : {}), ...(steps?.length ? { steps } : {}), ...(allowed ? { allowedDomains: allowed } : {}), ...(blocked ? { blockedDomains: blocked } : {}) } };
}

/** The browse job's egress grant: the open web, or only the allowed
 *  sites; the blocked ones refused on every connection; nothing else. */
export function leaseGrantOf(input: BrowseInput, expiresAt: number) {
  // A domain covers its sub-domains, as the tool's domain lists do elsewhere.
  const wide = (raw: string) => {
    // The same spelling the proxy compares against (core network.ts normalHost).
    const d = raw.trim().toLowerCase().replace(/\.$/, "");
    return d.startsWith("*.") ? d : `*.${d}`;
  };
  const allowed = input.allowedDomains?.map(wide);
  const blocked = input.blockedDomains?.map(wide);
  return {
    secrets: {},
    network: allowed?.length
      ? { level: "none" as const, hosts: allowed, ...(blocked?.length ? { deny: blocked } : {}) }
      : { level: "open" as const, hosts: [], ...(blocked?.length ? { deny: blocked } : {}) },
    enforce: true,
    purpose: "browse-job" as const,
    expiresAt,
  };
}

/** browse.mjs's argv and settings for a checked input — the only argv a
 *  browse job ever sends. */
export function programCall(input: BrowseInput): { argv: string[]; env: Record<string, string> } {
  const argv = ["--url", input.url, "--mode", input.mode ?? "markdown"];
  if (input.engine) argv.push("--engine", input.engine);
  if (input.steps?.length) argv.push("--actions", JSON.stringify(input.steps));
  // The domain rules are the lease's (leaseGrantOf), never a browser setting.
  return { argv, env: { FOLDRUN_BROWSER_HEADLESS: input.headless === false ? "0" : "true", ...(input.version ? { FOLDRUN_BROWSER_VERSION: input.version } : {}) } };
}

/** The most of the program's last line a failed job keeps. */
const MESSAGE_MAX = 500;

/** The pod's NDJSON answer read into a result: stdout is the page; a
 *  screenshot comes back as the file browse.mjs wrote. */
export function readCallStream(lines: string[], input: BrowseInput): { result: BrowseResult } | { error: BrowseErrorCode; message: string } {
  let started = false;
  let refused = false;
  let timedOut = false;
  // Whether a step had begun, as the program last said; unsaid is yes.
  let acted = true;
  let exit: number | null = null;
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let browser: BrowserLaunch | undefined;
  let png: Buffer | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: { t?: string; d?: string; path?: string; code?: number; event?: { kind?: string; acted?: boolean } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.t === "start") started = true;
    else if (o.t === "browser" && o.event?.kind === "browser.launch") browser ??= browserLaunch(o.event);
    else if (o.t === "refused") refused = true;
    else if (o.t === "browser" && o.event?.kind === "browse.timeout") timedOut = true;
    else if (o.t === "browser" && typeof o.event?.acted === "boolean") acted = o.event.acted;
    else if (o.t === "out" && o.d) out.push(Buffer.from(o.d, "base64"));
    else if (o.t === "err" && o.d) err.push(Buffer.from(o.d, "base64"));
    else if (o.t === "file" && o.d && typeof o.path === "string" && o.path.endsWith("outputs/page.png")) png = Buffer.from(o.d, "base64");
    else if (o.t === "exit") exit = typeof o.code === "number" ? o.code : 1;
  }
  const said = [...Buffer.concat(err).toString("utf8").matchAll(/^status: HTTP ([45]\d\d)$/gm)].pop();
  const status = said ? { status: Number(said[1]) } : {};
  // Only a pod's own refusal (or no connection at all) is known not to have
  // run; a call whose answer was lost before its start may have (Codex).
  if (!started) return refused ? { error: "unavailable", message: "the browser call did not start" } : { error: "outcome_unknown", message: "the browser call's answer was lost; what it did is not known" };
  // Cut off after it started: it may have acted (a form sent), so it is
  // never sent again and never called a success.
  if (exit === null) return { error: "outcome_unknown", message: "the browser call was cut off; what it did is not known" };
  const errLines = Buffer.concat(err).toString("utf8").trim().split("\n").filter(Boolean);
  // The program's own line about a refused page (web-refusal.mjs) wins: a crash prints its stack after it.
  const refusedLine = errLines.findLast((l) => refusalIn(l));
  const lastErr = refusedLine ?? (timedOut ? refusalLine({ reason: "timeout" }) : errLines.pop() ?? "");
  // A failure after steps ran may follow one that acted (a click that sent a
  // form): never an ordinary failure a caller would retry (Codex).
  if (exit !== 0 && input.steps?.length && (acted || !refusedLine)) return { error: "outcome_unknown", message: `${lastErr.slice(0, MESSAGE_MAX) || "a step failed"} — earlier steps may have acted` };
  if (exit !== 0 && timedOut) return { error: "timeout", message: lastErr.slice(0, MESSAGE_MAX) || "the browser call timed out" };
  if (exit !== 0) return { error: "url_not_accessible", message: lastErr.slice(0, MESSAGE_MAX) || "the page could not be read" };
  // After steps ran, any failure may follow an action: unknown, the detail kept.
  const after = (e: BrowseErrorCode, message: string) => (input.steps?.length ? { error: "outcome_unknown" as const, message: `${message} — the steps before it may have acted` } : { error: e, message });
  if (input.mode === "screenshot") {
    if (!png) return after("url_not_accessible", "no screenshot came back");
    if (png.length > LIMITS.screenshotBytes) return after("screenshot_too_large", `the page's screenshot is ${png.length} bytes, over ${LIMITS.screenshotBytes}`);
    return { result: { url: input.url, ...status, ...(browser ? { browser } : {}), screenshot: { media_type: "image/png", data: png.toString("base64") } } };
  }
  let text = Buffer.concat(out).toString("utf8");
  if (text.length > LIMITS.textChars) text = text.slice(0, LIMITS.textChars);
  return { result: { url: input.url, ...status, ...(browser ? { browser } : {}), text } };
}

// ---------------------------------------------------------------- the rows

export type JobState = "queued" | "running" | "sent" | "done" | "failed" | "unknown" | "cancelled";
const LIVE: JobState[] = ["queued", "running", "sent"];
export const isFinal = (s: JobState) => !LIVE.includes(s);

export interface BrowseJob {
  id: string;
  tenant: string;
  keyId: string | null;
  /** The caller's Idempotency-Key, when it sent one. */
  invocation: string | null;
  input: BrowseInput;
  state: JobState;
  cancelRequested: boolean;
  worker: string | null;
  podName: string | null;
  result: BrowseResult | null;
  error: string | null;
  deadline: number;
  createdAt: number;
}

/** What a finished job answers: its result, or an error code and message. */
/** interrupted: the wait was cut off by its signal before the job ended (FOL-719): the job's own outcome is not this. */
export type JobAnswer = { ok: true; result: BrowseResult; replayed?: true } | { ok: false; error: BrowseErrorCode; message: string; /** Why, when it is known (web-refusal.mjs). */ why?: Refusal; interrupted?: true };

const mem = new Map<string, BrowseJob>();
const memWaiters = new Set<() => void>();
const memWake = () => {
  for (const w of [...memWaiters]) w();
};
export function resetBrowseJobsForTests(): void {
  mem.clear();
  memWaiters.clear();
}
/** A queued job as a worker would hold it (no database): for the slot tests. */
export function markRunningForTests(id: string): void {
  const j = mem.get(id);
  if (j) Object.assign(j, { state: "running", worker: "test" });
}

const newJobId = () => `bj-${Date.now().toString(36)}${crypto.randomBytes(8).toString("hex")}`;

type Row = { id: string; tenant: string; key_id: string | null; invocation: string | null; input: BrowseInput; state: JobState; cancel_requested: boolean; worker: string | null; pod_name: string | null; result: BrowseResult | null; error: string | null; deadline: Date | string; created_at: Date | string };
const fromRow = (r: Row): BrowseJob => ({
  id: r.id, tenant: r.tenant, keyId: r.key_id, invocation: r.invocation ?? null, input: r.input, state: r.state, cancelRequested: r.cancel_requested, worker: r.worker, podName: r.pod_name,
  result: r.result, error: r.error, deadline: new Date(r.deadline).getTime(), createdAt: new Date(r.created_at).getTime(),
});

export async function getBrowseJob(id: string): Promise<BrowseJob | null> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    return j ? { ...j } : null;
  }
  const r = await ormRequired().execute(sql`SELECT * FROM browse_jobs WHERE id = ${id}`);
  const row = (r.rows as Row[])[0];
  return row ? fromRow(row) : null;
}

/** The job a caller's Idempotency-Key already made, if any. */
export async function findBrowseJob(tenant: string, invocation: string): Promise<BrowseJob | null> {
  if (!databaseEnabled()) return [...mem.values()].find((j) => j.tenant === tenant && j.invocation === invocation) ?? null;
  const r = await ormRequired().execute(sql`SELECT * FROM browse_jobs WHERE tenant = ${tenant} AND invocation = ${invocation}`);
  const row = (r.rows as Row[])[0];
  return row ? fromRow(row) : null;
}

export class BrowseRefusal extends Error {
  readonly code: BrowseErrorCode;
  readonly why?: Refusal;
  constructor(code: BrowseErrorCode, message: string, why?: Refusal) {
    super(message);
    this.code = code;
    if (why) this.why = why;
  }
}

/** The plan's cloud browsers at once for an account (FOL-713 step 6, slice
 *  2; limits.ts accountBrowsers), or null for no figure of the plan's. Read
 *  through a short cache: a claim asks it for every account in line. */
type BrowserCap = number | "unlimited" | null;
const capCache = new Map<string, { at: number; cap: BrowserCap }>();
const CAP_TTL_MS = 10_000;
let capReader: ((tenant: string) => Promise<BrowserCap>) | null = null;
/** Tests: answer the plan's figure without billing. null puts the real reader back. */
export function setBrowserCapForTests(read: ((tenant: string) => Promise<BrowserCap>) | null): void {
  capReader = read;
  capCache.clear();
  capReading.clear();
}
/** The figure, or "unreadable" when the account's plan cannot be read now
 *  (not cached: asked again next time). */
const capReading = new Map<string, Promise<BrowserCap | "unreadable">>();
async function browserCap(tenant: string, now = Date.now(), opts: { fresh?: boolean } = {}): Promise<BrowserCap | "unreadable"> {
  const hit = capCache.get(tenant);
  if (!opts.fresh && hit && now - hit.at < CAP_TTL_MS) return hit.cap;
  // One read of an account's figure at a time: a slow read is shared, never stacked (Codex r4).
  const reading = capReading.get(tenant);
  if (reading) return reading;
  const p = readBrowserCap(tenant, now).finally(() => capReading.delete(tenant));
  capReading.set(tenant, p);
  return p;
}
async function readBrowserCap(tenant: string, now: number): Promise<BrowserCap | "unreadable"> {
  // Imported where asked: limits.ts reaches billing, which this file's
  // tests and the browse service do not load.
  const read = capReader ?? (await import("./limits.ts")).accountBrowsers;
  let cap: BrowserCap;
  try {
    cap = await read(tenant);
  } catch (err) {
    opsError("browse_job.cap_unreadable", err, { tenant }, "warn");
    return "unreadable";
  }
  if (capCache.size > 5_000) capCache.clear();
  capCache.set(tenant, { at: now, cap });
  return cap;
}

/** The most one account's figure may take to read at a claim, and how old
 *  a figure read before may be when a fresh one is that slow. */
const CAP_READ_MS = 3_000;
const CAP_STALE_MS = 60_000;
/** A promise's answer, or `late` once `ms` has passed. */
function withinMs<T, L>(p: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<L>((r) => (timer = setTimeout(() => r(late), ms)))]).finally(() => clearTimeout(timer));
}

/** An account's figure as a claim reads it: fresh, within CAP_READ_MS; a
 *  read that is slow but lands still counts, so past that the claim takes
 *  the last figure read for the account (cached when that read lands), and
 *  only with none at all does the account wait for the next claim (Codex r4). */
async function claimCap(tenant: string, now: number): Promise<BrowserCap | "unreadable"> {
  const got = await withinMs(browserCap(tenant, now, { fresh: true }), CAP_READ_MS, "late" as const);
  if (got !== "late") return got;
  const last = capCache.get(tenant);
  return last && Date.now() - last.at < CAP_STALE_MS ? last.cap : "unreadable";
}

/** How many of an account's jobs may be live (queued, running or sent) at
 *  once: the install's per-account figure, or with a plan's browsers at
 *  once, that many running and the install's figure more waiting behind
 *  them for a browser of the account's own. */
const accountLiveCap = (cap: BrowserCap) => (cap === null ? LIMITS.liveJobsPerAccount : cap === "unlimited" ? LIMITS.liveJobsTotal : cap + LIMITS.liveJobsPerAccount);

/** How soon a call over a limit is told to come back: a usual browser call's length. */
const BUSY_RETRY_S = 10;

/** Queue one job, inside the per-key and per-account limits. */
export async function queueBrowseJob(o: { tenant: string; keyId: string | null; input: BrowseInput; invocation?: string; id?: string; startMs?: number }, now = Date.now()): Promise<BrowseJob> {
  // The plan's figure, read before the queue's lock (a plan fact). One that
  // cannot be read now admits as the install's figure does (Codex r1 #11):
  // the claim holds the job until the figure reads.
  const read = await browserCap(o.tenant, now);
  const liveCap = accountLiveCap(read === "unreadable" ? null : read);
  const job: BrowseJob = { id: o.id ?? newJobId(), tenant: o.tenant, keyId: o.keyId, invocation: o.invocation ?? null, input: o.input, state: "queued", cancelRequested: false, worker: null, podName: null, result: null, error: null, deadline: now + Math.max(0, Math.min(o.startMs ?? LIMITS.startMs, LIMITS.startMs)) + LIMITS.deadlineMs, createdAt: now };
  const tooMany = (account: number, key: number, total: number): BrowseRefusal | null => {
    const reason = o.keyId !== null && key >= LIMITS.liveJobsPerKey ? "key_limit" : account >= liveCap ? "organization_limit" : total >= LIMITS.liveJobsTotal ? "platform_busy" : null;
    if (!reason) return null;
    const why: Refusal = { reason, retry_after: BUSY_RETRY_S };
    return new BrowseRefusal("too_many_requests", refusalText(why), why);
  };
  const dup = () => new BrowseRefusal("duplicate", "this Idempotency-Key already made a browser call");
  if (!databaseEnabled()) {
    if (job.invocation && [...mem.values()].some((j) => j.tenant === o.tenant && j.invocation === job.invocation)) throw dup();
    // A queued job that can no longer start ends before its slot is reused (Codex).
    for (const j of mem.values()) if (j.state === "queued" && sendBy(j) <= now) Object.assign(j, { state: "failed", error: "timeout: its browser was not started in time" });
    const all = [...mem.values()].filter((j) => LIVE.includes(j.state) && j.deadline > now);
    const live = all.filter((j) => j.tenant === o.tenant);
    const full = tooMany(live.length, live.filter((j) => j.keyId === o.keyId).length, all.length);
    if (full) throw full;
    mem.set(job.id, { ...job });
    memWake();
    return job;
  }
  // The counts and the insert under one lock for the whole queue (short
  // transactions), so two calls at once cannot both fit the last slot.
  await ormRequired().transaction(async (t) => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('browse-jobs'))`);
    // A retry's job is found before any capacity is counted (Codex): it is
    // replayed, never refused as busy.
    if (job.invocation) {
      const had = await t.execute(sql`SELECT 1 FROM browse_jobs WHERE tenant = ${o.tenant} AND invocation = ${job.invocation}`);
      if (had.rows.length) throw dup();
    }
    // A queued job that can no longer start is ended first, under the row lock
    // a claim takes (Codex): no worker, of any version, sends it once its slot
    // is someone else's. Then every live row counts until its deadline.
    await t.execute(sql`
      WITH up AS (
        UPDATE browse_jobs SET state = 'failed', error = 'timeout: its browser was not started in time', finished_at = now()
        WHERE state = 'queued' AND ${sendBySql()} <= now() RETURNING id)
      SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
    const c = await t.execute(sql`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE tenant = ${o.tenant})::int AS account,
        count(*) FILTER (WHERE tenant = ${o.tenant} AND key_id IS NOT DISTINCT FROM ${o.keyId})::int AS key FROM browse_jobs
      WHERE state IN ('queued', 'running', 'sent') AND deadline > now()`);
    const row = (c.rows as { account: number; key: number; total: number }[])[0] ?? { account: 0, key: 0, total: 0 };
    const full = tooMany(row.account, row.key, row.total);
    if (full) throw full;
    const ins = await t.execute(sql`
      INSERT INTO browse_jobs (id, tenant, key_id, invocation, input, state, deadline, created_at)
      VALUES (${job.id}, ${job.tenant}, ${job.keyId}, ${job.invocation}, ${JSON.stringify(job.input)}::jsonb, 'queued', ${new Date(job.deadline).toISOString()}, ${new Date(now).toISOString()})
      ON CONFLICT DO NOTHING`);
    if ((ins.rowCount ?? 0) !== 1) throw dup();
    await t.execute(sql`SELECT pg_notify(${JOB_CHANNEL}, ${job.id})`);
  });
  return job;
}

/** The caller left: stop the job wherever it is (a sent call is aborted by
 *  its worker; one not claimed yet never starts). */
export async function cancelBrowseJob(id: string): Promise<void> {
  if (!databaseEnabled()) {
    const j = mem.get(id);
    if (!j) return;
    j.cancelRequested = true;
    if (j.state === "queued") j.state = "cancelled";
    memWake();
    return;
  }
  await ormRequired().execute(sql`
    UPDATE browse_jobs SET cancel_requested = true,
      state = CASE WHEN state = 'queued' THEN 'cancelled' ELSE state END,
      finished_at = CASE WHEN state = 'queued' THEN now() ELSE finished_at END
    WHERE id = ${id} AND state IN ('queued', 'running', 'sent')`);
}

/** A finished job's answer, read once its row is final. */
export function answerOf(j: BrowseJob): JobAnswer {
  if (j.state === "done" && j.result) return { ok: true, result: j.result };
  const why = refusalIn(j.error);
  if (j.state === "unknown") return { ok: false, error: "outcome_unknown", message: why ? `${refusalText(why)} The steps before it may have acted.` : j.error ?? "the browser call was cut off; what it did is not known", ...(why ? { why } : {}) };
  if (j.state === "cancelled") return { ok: false, error: "unavailable", message: "the call was cancelled" };
  const [code, ...rest] = (j.error ?? "unavailable").split(": ");
  const known: BrowseErrorCode[] = ["invalid_tool_input", "url_not_accessible", "too_many_requests", "unavailable", "timeout", "outcome_unknown", "screenshot_too_large", "duplicate"];
  return known.includes(code as BrowseErrorCode) ? { ok: false, error: code as BrowseErrorCode, message: why ? refusalText(why) : rest.join(": ") || code!, ...(why ? { why } : {}) } : { ok: false, error: "unavailable", message: j.error ?? "the browser call failed" };
}

/** Wait for a job's answer: woken by the worker's notify, re-read every
 *  second as the backstop (a notify may come before we listen), until a
 *  little past its deadline. The signal cancels it. */
export async function waitBrowseJob(id: string, signal?: AbortSignal, opts: { detach?: boolean } = {}): Promise<JobAnswer> {
  const first = await getBrowseJob(id);
  if (!first) return { ok: false, error: "unavailable", message: "the browser call was lost" };
  const until = first.deadline + 5_000;
  let wake: () => void = () => {};
  const memWaiter = () => wake();
  const stop = databaseEnabled() ? listen(DONE_CHANNEL, (p) => p === id && wake()) : (memWaiters.add(memWaiter), () => void memWaiters.delete(memWaiter));
  // A replay's waiter leaves without cancelling the job another caller owns.
  const onAbort = () => {
    if (!opts.detach) void cancelBrowseJob(id).catch((err) => opsError("browse_job.cancel_failed", err, { tenant: first.tenant }));
    wake();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // Gone before the listener was in place: cancelled all the same (Codex).
  if (signal?.aborted) onAbort();
  try {
    for (;;) {
      const j = await getBrowseJob(id);
      if (j && isFinal(j.state)) return answerOf(j);
      // A caller gone after the call was sent is told what it is: unknown.
      // A replay's waiter does not own the job: cut off, it is still running there (FOL-719).
      if (signal?.aborted && opts.detach) return { ok: false, error: "timeout", message: "the first call with this idempotency key is still running", interrupted: true };
      if (signal?.aborted) return j?.state === "sent" ? { ok: false, error: "outcome_unknown", message: "the caller went away while the browser was working", interrupted: true } : { ok: false, error: "unavailable", message: "the caller went away", interrupted: true };
      if (Date.now() > until) {
        if (!opts.detach) void cancelBrowseJob(id).catch(() => undefined);
        return j?.state === "sent" ? { ok: false, error: "outcome_unknown", message: "the browser call ran past its deadline after it was sent; what it did is not known" } : { ok: false, error: "timeout", message: "the browser call ran past its deadline" };
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 1000);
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

/** Queue and wait: what the server tool and the laptop route call. With an
 *  invocation (the caller's idempotency key, bound to its key and customer
 *  by the caller), a retry gets the first call's answer, marked replayed —
 *  never a second browser, and never charged twice. */
export async function runBrowse(o: { tenant: string; keyId: string | null; input: BrowseInput; invocation?: string; signal?: AbortSignal; startMs?: number }): Promise<JobAnswer> {
  if (o.signal?.aborted) return { ok: false, error: "unavailable", message: "the caller went away" };
  // The id is chosen here, so a commit whose answer was lost can be looked
  // up rather than guessed at (Codex).
  const id = newJobId();
  let job: BrowseJob;
  try {
    job = await queueBrowseJob({ ...o, id });
  } catch (err) {
    if (err instanceof BrowseRefusal && err.code === "duplicate" && o.invocation) return (await replayBrowse(o.tenant, o.invocation, o.input, o.signal)) ?? { ok: false, error: "outcome_unknown", message: "this idempotency key's call could not be found" };
    if (err instanceof BrowseRefusal) return { ok: false, error: err.code, message: err.message, ...(err.why ? { why: err.why } : {}) };
    opsError("browse_job.queue_failed", err, { tenant: o.tenant });
    // A row seen: wait on it. None seen proves nothing — a COMMIT may still
    // land after another connection looked (Codex) — so unknown, never a
    // failure a caller would retry.
    const had = await getBrowseJob(id).catch(() => null);
    if (!had) return { ok: false, error: "outcome_unknown", message: "whether the browser call was queued is not known" };
    job = had;
  }
  // Queued: from here the worker may act, so a failure to read the answer
  // is unknown, never a failure a caller would retry (Codex).
  try {
    return await waitBrowseJob(job.id, o.signal);
  } catch (err) {
    opsError("browse_job.wait_failed", err, { tenant: o.tenant });
    return { ok: false, error: "outcome_unknown", message: "the browser call's answer could not be read; what it did is not known" };
  }
}

/** Keys sorted, arrays in order: the same input whatever order a JSONB
 *  round trip gave its members. */
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v ?? null);

/** The first call's answer for an invocation, or null when there is none
 *  (the caller then makes the call). Marked replayed, never charged again. */
export async function replayBrowse(tenant: string, invocation: string, input: BrowseInput, signal?: AbortSignal): Promise<JobAnswer | null> {
  try {
    const had = await findBrowseJob(tenant, invocation);
    if (!had) return null;
    if (canonical(had.input) !== canonical(input)) return { ok: false, error: "invalid_tool_input", message: "this idempotency key was used for another browser call" };
    const answer = await waitBrowseJob(had.id, signal, { detach: true });
    return answer.ok ? { ...answer, replayed: true } : answer;
  } catch (err) {
    opsError("browse_job.wait_failed", err, { tenant });
    return { ok: false, error: "outcome_unknown", message: "the browser call's answer could not be read; what it did is not known" };
  }
}

// ---------------------------------------------------------------- the worker

/** What a worker needs from the cluster and the egress proxy (the real ones
 *  in browseJobDeps(); fakes in the tests). */
export interface BrowseJobDeps {
  /** A browse-job lease: its token, and how to end it. */
  lease(o: { tenant: string; jobId: string; expiresAt: number; input: BrowseInput }): Promise<{ token: string; release: () => Promise<void> } | null>;
  /** deadlineSec: how long the pod may live (the whole job); untilMs: by when
   *  it must be ready (the start deadline), every cluster call held to it. */
  ensurePod(o: { token: string; tenant: string; job: string; deadlineSec: number; untilMs?: number; callMs?: number; signal?: AbortSignal }): Promise<{ pod: string; ip?: string } | { error: string; reason?: string }>;
  deletePod(pod: string): Promise<number>;
  /** The one POST /call; its NDJSON lines. Aborting it kills the call. */
  call(o: { token: string; body: unknown; signal: AbortSignal; ip?: string }): Promise<string[]>;
  /** sha256 of the platform's browse.mjs (the pod refuses another). */
  programSha(): string;
}

const WORKER = `${process.env.HOSTNAME ?? "worker"}-${process.pid}`;

async function claim(now = Date.now()): Promise<BrowseJob | null> {
  if (!databaseEnabled()) {
    for (const j of [...mem.values()].filter((x) => x.state === "queued").sort((a, b) => a.createdAt - b.createdAt)) {
      if (sendBy(j) <= now || j.cancelRequested) {
        j.state = j.cancelRequested ? "cancelled" : "failed";
        j.error = "timeout: it waited past its deadline";
        memWake();
        continue;
      }
      // The plan's browsers at once: one past it waits in line, inside its start allowance.
      const cap = await claimCap(j.tenant, now);
      if (cap === "unreadable") continue;
      if (typeof cap === "number" && [...mem.values()].filter((x) => x.tenant === j.tenant && (x.state === "running" || x.state === "sent") && x.deadline > now).length >= cap) continue;
      if (j.state !== "queued") continue;
      j.state = "running";
      j.worker = WORKER;
      return { ...j };
    }
    return null;
  }
  // The oldest queued job whose account has a browser free (the plan's
  // browsers at once, slice 2). One claim at a time across every worker
  // (a short transaction-scoped lock), so two claims cannot both take an
  // account's last browser; the plan's figures are read before it.
  // Every account in line (queued jobs are few: LIMITS.liveJobsTotal bounds them).
  const head = await ormRequired().execute(sql`
    SELECT DISTINCT tenant FROM browse_jobs WHERE state = 'queued' AND NOT cancel_requested AND ${sendBySql()} > now()`);
  const caps = new Map<string, number>();
  const seen: string[] = [];
  // Fresh at the claim (Codex r2 #1): a pod's cached figure from before a
  // move down never takes a browser the account no longer has. All at once,
  // each within a short time (Codex r3 #4): one slow account's read never
  // holds another's call past its start allowance.
  const tenants = (head.rows as { tenant: string }[]).map((x) => x.tenant);
  const read = await Promise.all(tenants.map((t) => claimCap(t, now)));
  tenants.forEach((tenant, i) => {
    const cap = read[i]!;
    // An account whose plan cannot be read now waits for the next claim; the
    // others go on (Codex r1 #11).
    if (cap === "unreadable") return;
    seen.push(tenant);
    if (typeof cap === "number") caps.set(tenant, cap);
  });
  if (!seen.length) return null;
  const capOf = JSON.stringify(Object.fromEntries(caps));
  // Only accounts whose figure was read: one that joined the line since waits for the next claim.
  const known = JSON.stringify(seen);
  return ormRequired().transaction(async (t) => {
    // Every claim takes it, with figures or none: a worker whose figures say
    // no cap still must not claim beside one that counts (Codex r1 #7).
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('browse-jobs:claim'))`);
    const r = await t.execute(sql`
      UPDATE browse_jobs SET state = 'running', worker = ${WORKER}, started_at = now()
      WHERE id = (
        SELECT j.id FROM browse_jobs j WHERE j.state = 'queued' AND NOT j.cancel_requested AND ${sendBySql()} > now()
          AND ${known}::jsonb ? j.tenant
          AND ((${capOf}::jsonb ->> j.tenant) IS NULL OR (
            SELECT count(*) FROM browse_jobs b WHERE b.tenant = j.tenant AND b.state IN ('running', 'sent') AND b.deadline > now()
          ) < (${capOf}::jsonb ->> j.tenant)::int)
        ORDER BY j.created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`);
    const row = (r.rows as Row[])[0];
    return row ? fromRow(row) : null;
  });
}

/** Tests: one claim, as a worker makes it (two at once race for a slot). */
export const claimBrowseJobForTests = (now?: number): Promise<BrowseJob | null> => claim(now);

/** How many of an account's cloud browsers are running now (the plan
 *  limits' "in use"). */
export async function runningBrowseCount(tenant: string, now = Date.now()): Promise<number> {
  if (!databaseEnabled()) return [...mem.values()].filter((j) => j.tenant === tenant && (j.state === "running" || j.state === "sent") && j.deadline > now).length;
  const r = await ormRequired().execute(sql`SELECT count(*)::int AS n FROM browse_jobs WHERE tenant = ${tenant} AND state IN ('running', 'sent') AND deadline > now()`);
  return (r.rows as { n: number }[])[0]?.n ?? 0;
}

/** running → sent, only for the job still ours, not cancelled, in time:
 *  the conditional write before the one call. */
async function markSent(job: BrowseJob, pod: string): Promise<boolean> {
  if (!databaseEnabled()) {
    const j = mem.get(job.id);
    if (!j || j.state !== "running" || j.worker !== WORKER || j.cancelRequested || sendBy(j) <= Date.now()) return false;
    j.state = "sent";
    j.podName = pod;
    return true;
  }
  const r = await ormRequired().execute(sql`
    UPDATE browse_jobs SET state = 'sent', pod_name = ${pod}
    WHERE id = ${job.id} AND state = 'running' AND worker = ${WORKER} AND NOT cancel_requested AND ${sendBySql()} > now()`);
  return (r.rowCount ?? 0) === 1;
}

async function finish(job: BrowseJob, state: "done" | "failed" | "unknown" | "cancelled", out: { result?: BrowseResult; error?: string }): Promise<void> {
  if (!databaseEnabled()) {
    const j = mem.get(job.id);
    if (j && !isFinal(j.state)) {
      j.state = state;
      j.result = out.result ?? null;
      j.error = out.error ?? null;
    }
    memWake();
    return;
  }
  await ormRequired().execute(sql`
    WITH up AS (
      UPDATE browse_jobs SET state = ${state}, result = ${out.result ? JSON.stringify(out.result) : null}::jsonb, error = ${out.error ?? null}, finished_at = now()
      WHERE id = ${job.id} AND state IN ('queued', 'running', 'sent') RETURNING id)
    SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
}

const cancelled = async (id: string) => (await getBrowseJob(id))?.cancelRequested === true;

/** Run one claimed job to its end. Never throws; never sends a call twice. */
export async function runBrowseJob(job: BrowseJob, deps: BrowseJobDeps): Promise<void> {
  try {
    await runBrowseJobInner(job, deps);
  } catch (err) {
    // A database write that failed outside the inner try: logged, never an
    // unhandled rejection that takes the worker's other jobs down (Codex).
    opsError("browse_job.finish_failed", err, { tenant: job.tenant });
  }
}

/** The last moment a job's call may be sent: its deadline less the call's own
 *  time, so a call sent at the last moment still has all of it. A row queued
 *  with the one 45 s deadline of before FOL-718 (an older gateway during a
 *  rollout) keeps that deadline whole, as it was worked then. */
export function sendBy(job: Pick<BrowseJob, "deadline" | "createdAt">): number {
  return job.deadline - job.createdAt > LIMITS.deadlineMs ? job.deadline - LIMITS.deadlineMs : job.deadline;
}

/** sendBy() in SQL, for the claim, the conditional send, the counts and the
 *  sweep: one rule in both places. */
const sendBySql = () => {
  const call = Math.floor(LIMITS.deadlineMs);
  return sql.raw(`(CASE WHEN deadline - created_at > interval '${call} milliseconds' THEN deadline - interval '${call} milliseconds' ELSE deadline END)`);
};

async function runBrowseJobInner(job: BrowseJob, deps: BrowseJobDeps): Promise<void> {
  const left = () => job.deadline - Date.now();
  const startBy = sendBy(job);
  if (left() <= 0 || startBy <= Date.now()) return finish(job, "failed", { error: "timeout: it waited past its deadline" });
  const lease = await deps.lease({ tenant: job.tenant, jobId: job.id, expiresAt: job.deadline, input: job.input }).catch(() => null);
  if (!lease) return finish(job, "failed", { error: "unavailable: no browser network for this call" });
  let pod: string | null = null;
  let sent = false;
  // Watched from the claim, not from the call (Codex): a caller gone while
  // the pod starts ends the job at the next step.
  const abort = new AbortController();
  // Until the call is sent: its start deadline (the browser's machine and pod).
  // From the send: the call's own time, never more than what is left (FOL-718).
  let deadline = setTimeout(() => abort.abort(), Math.max(0, startBy - Date.now()));
  const watch = setInterval(() => {
    void cancelled(job.id).then((c) => c && abort.abort(), () => undefined);
  }, 2000);
  deadline.unref?.();
  watch.unref?.();
  try {
    // The pod lives to the job's deadline; it must be ready by the start deadline.
    const made = await deps.ensurePod({ token: lease.token, tenant: job.tenant, job: job.id, deadlineSec: Math.max(0, left() / 1000), untilMs: startBy, callMs: LIMITS.deadlineMs + 5_000, signal: abort.signal });
    if ("error" in made) {
      // The reason as a short code: the sentence never fit the ops log and was dropped (dev, 25 Nov 2026).
      opsLog("warn", "browse_job.pod_failed", { tenant: job.tenant, reason: made.reason ?? "unknown" });
      return await finish(job, "failed", { error: "unavailable: the browser could not be started" });
    }
    pod = made.pod;
    if (abort.signal.aborted || (await cancelled(job.id))) return await finish(job, (await cancelled(job.id)) ? "cancelled" : "failed", { error: "timeout: the browser started too late" });
    if (!(await markSent(job, pod))) return await finish(job, (await cancelled(job.id)) ? "cancelled" : "failed", { error: "timeout: the browser started too late" });
    clearTimeout(deadline);
    // The start deadline or a cancel landed while the row was being marked
    // (Codex): nothing has gone to the pod, so it ended, not unknown.
    if (abort.signal.aborted || Date.now() >= startBy) return await finish(job, (await cancelled(job.id)) ? "cancelled" : "failed", { error: "timeout: the browser started too late" });
    sent = true;
    deadline = setTimeout(() => abort.abort(), Math.max(0, Math.min(left(), LIMITS.deadlineMs)));
    deadline.unref?.();
    const { argv, env } = programCall(job.input);
    let lines: string[];
    try {
      lines = await deps.call({ token: lease.token, body: { argv, env, budgetMs: Math.min(left(), LIMITS.deadlineMs), cwd: "agents/browse", sha: deps.programSha(), files: [] }, signal: abort.signal, ...(made.ip ? { ip: made.ip } : {}) });
    } catch {
      // Thrown after the request went out: what it did is not known.
      lines = [];
    }
    if (abort.signal.aborted && (await cancelled(job.id))) return await finish(job, "unknown", { error: "outcome_unknown: the caller left while the browser was working" });
    const read = readCallStream(lines, job.input);
    if ("result" in read) return await finish(job, "done", { result: read.result });
    // A call that never started did nothing; one cut off after it did, may have.
    return await finish(job, read.error === "outcome_unknown" ? "unknown" : "failed", { error: `${read.error}: ${read.message}` });
  } catch (err) {
    opsError("browse_job.failed", err, { tenant: job.tenant });
    await finish(job, sent ? "unknown" : "failed", { error: sent ? "outcome_unknown: the worker lost the call" : "unavailable: the browser call failed" }).catch(() => undefined);
  } finally {
    clearTimeout(deadline);
    clearInterval(watch);
    // The lease ends at once, apart from the pod's delete (Codex): a slow
    // cluster never keeps the network open.
    const released = lease.release().catch(() => undefined);
    if (pod) {
      const secs = await deps.deletePod(pod).catch(() => 0);
      // foldrun's own cost, never the account's compute: the call is priced per call.
      opsLog("info", "browse_job.pod_time", { tenant: job.tenant, count: Math.round(secs) });
    }
    await released;
  }
}

/** Rows past their deadline (a worker that died, a notify lost): a sent
 *  one is `unknown`, any other `failed`. The job pods of rows that are not
 *  live go too (browse-service.ts sweepBrowseJobPods). */
export async function sweepBrowseJobs(now = Date.now()): Promise<number> {
  if (!databaseEnabled()) {
    let n = 0;
    for (const j of mem.values()) {
      if ((j.state === "queued" || j.state === "running") && sendBy(j) + 10_000 < now) {
        j.state = "failed";
        j.error = "timeout: its browser was not started in time";
        n++;
      } else if (!isFinal(j.state) && j.deadline + 10_000 < now) {
        j.state = j.state === "sent" ? "unknown" : "failed";
        j.error = j.state === "unknown" ? "outcome_unknown: its worker was lost after the call was sent" : "timeout: its worker was lost";
        n++;
      }
      if (isFinal(j.state) && j.createdAt + 3600_000 < now) mem.delete(j.id);
    }
    if (n) memWake();
    return n;
  }
  const r = await ormRequired().execute(sql`
    WITH up AS (
      UPDATE browse_jobs SET
        state = CASE WHEN state = 'sent' THEN 'unknown' ELSE 'failed' END,
        error = CASE WHEN state = 'sent' THEN 'outcome_unknown: its worker was lost after the call was sent' ELSE 'timeout: its worker was lost' END,
        finished_at = now()
      WHERE (state IN ('queued', 'running', 'sent') AND deadline < now() - interval '10 seconds')
        OR (state IN ('queued', 'running') AND ${sendBySql()} < now() - interval '10 seconds') RETURNING id)
    SELECT pg_notify(${DONE_CHANNEL}, id) FROM up`);
  // Each job's end customer is recorded before the job goes, while the plan's
  // import may still need it (plan limits slice 1b, tracked-customers.ts).
  await ormRequired().transaction(async (t) => {
    const gone = await t.execute(sql`DELETE FROM browse_jobs WHERE created_at < now() - interval '1 hour' AND state NOT IN ('queued', 'running', 'sent') RETURNING tenant, split_part(invocation, '|', 3) AS customer, created_at`);
    await captureBeforePrune(t, (gone.rows as { tenant: string; customer: string | null; created_at: Date }[]).map((r) => ({ tenant: r.tenant, customer: r.customer || null, at: r.created_at })));
  });
  return r.rowCount ?? 0;
}

/** The ids of live jobs, for the pod sweep. */
export async function liveBrowseJobIds(): Promise<Set<string>> {
  if (!databaseEnabled()) return new Set([...mem.values()].filter((j) => !isFinal(j.state)).map((j) => j.id));
  const r = await ormRequired().execute(sql`SELECT id FROM browse_jobs WHERE state IN ('queued', 'running', 'sent')`);
  return new Set((r.rows as { id: string }[]).map((x) => x.id));
}

let workerTimer: NodeJS.Timeout | null = null;
let draining: Promise<void> | null = null;
let again = false;
let inFlight = 0;
/** At most this many jobs at once per worker copy. */
const PER_WORKER = 4;

/** Claim and run what is queued, single-flight. */
export function drainBrowseJobs(deps: BrowseJobDeps): Promise<void> {
  if (draining) {
    again = true;
    return draining;
  }
  draining = (async () => {
    while (inFlight < PER_WORKER) {
      const job = await claim();
      if (!job) break;
      inFlight++;
      void runBrowseJob(job, deps).finally(() => {
        inFlight--;
        void drainBrowseJobs(deps);
      });
    }
  })()
    .catch((err) => opsError("browse_job.claim_failed", err))
    .finally(() => {
      draining = null;
      if (again) {
        again = false;
        void drainBrowseJobs(deps);
      }
    });
  return draining;
}

/** Started with the worker's loops (boot.ts) where it can make pods: on a
 *  notify, and every two seconds as the safety net. */
export function startBrowseJobs(deps: BrowseJobDeps): void {
  if (workerTimer) return;
  const kick = () => void drainBrowseJobs(deps);
  if (databaseEnabled()) listen(JOB_CHANNEL, kick, { up: kick, down: kick });
  else memWaiters.add(kick);
  workerTimer = setInterval(kick, 2000);
  workerTimer.unref?.();
  kick();
  opsLog("info", "browse_job.started", {});
}

export function stopBrowseJobsForTests(): void {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

// ---------------------------------------------------------------- the real deps

/** POST one call to a job's pod and read every NDJSON line. Cut off once
 *  the pod answered (an abort, a reset): the lines so far — a start with no
 *  exit reads as outcome_unknown. Refused by the pod or no connection: a
 *  refused line, the call never started; lost after it was sent: no lines,
 *  outcome_unknown. */
export function postCall(target: { host: string; port: number }, token: string, body: unknown, signal: AbortSignal): Promise<string[]> {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    let buf = "";
    let answered = false;
    const done = () => resolve(answered ? buf.split("\n") : []);
    const refused = JSON.stringify({ t: "refused" });
    const req = http.request({ host: target.host, port: target.port, method: "POST", path: "/call", headers: { "content-type": "application/json", "content-length": data.length, "x-foldrun-lease": token }, signal }, (res) => {
      // The pod's own refusal: it ran nothing.
      if (res.statusCode !== 200) {
        res.resume();
        return resolve([refused]);
      }
      answered = true;
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        buf += c;
        // Bounded: the pod caps its own output; this is the backstop.
        if (buf.length > 32 * 1024 * 1024) req.destroy(new Error("the browser's answer is too large"));
      });
      res.on("end", done);
      res.on("error", done);
      res.on("close", done);
    });
    // No connection at all: nothing was sent. Any other error once the
    // request may have gone out: no lines, read as outcome_unknown.
    req.on("error", (err: NodeJS.ErrnoException) => (!answered && (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND" || err.code === "EHOSTUNREACH") ? resolve([refused]) : done()));
    req.end(data);
  });
}

/** The real cluster and proxy, for the worker (boot.ts). */
export async function browseJobDeps(): Promise<BrowseJobDeps> {
  const { egressHooks } = await import("./egress-proxy.ts");
  const { ensureBrowseJobPod, deleteBrowseJobPod, galleryBrowseProgram } = await import("./browse-service.ts");
  const { browseTarget, leaseTokenOf, BROWSE_PORT } = await import("./browse-door.ts");
  const sha = crypto.createHash("sha256").update(galleryBrowseProgram()).digest("hex");
  return {
    async lease({ tenant, jobId, expiresAt, input }) {
      // A browse-job lease (egress-proxy.ts leaseOpensAt): no secrets, the
      // forward door only, ended at the deadline, never renewed; its sites
      // the input's (leaseGrantOf), on ports 80 and 443.
      const l = await egressHooks.lease({ tenant, runId: `browse:${jobId}`, grant: leaseGrantOf(input, expiresAt) });
      const token = l?.proxy ? decodeURIComponent(new URL(l.proxy).password) : l ? leaseTokenOf(l.url) : null;
      return l && token ? { token, release: () => l.release() } : null;
    },
    ensurePod: (o) => ensureBrowseJobPod(o),
    deletePod: (pod) => deleteBrowseJobPod(pod),
    // The pod's own address when known (ensureBrowseJobPod): no DNS lookup to race its record.
    // FOLDRUN_BROWSE_SERVICE_ADDR, when set, wins whole (Codex).
    call: ({ token, body, signal, ip }) => postCall(ip && !process.env.FOLDRUN_BROWSE_SERVICE_ADDR ? { host: ip, port: BROWSE_PORT } : browseTarget(token), token, body, signal),
    programSha: () => sha,
  };
}
