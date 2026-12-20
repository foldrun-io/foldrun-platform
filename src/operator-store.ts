// Questions an agent asked a person mid-step, and messages a person sent
// into a running step (foldrun-core operator.ts). The pod reaches them only
// through the egress proxy with its step's lease, so every key is under the
// lease's own account and run; the web routes reach them as the person
// answering. Redis when the install has one — a question posted to one
// worker is answered from the web process and read by any worker — memory
// otherwise (a laptop, a single process).
//
// Nothing here is authoritative for history: the step's trace carries every
// question, answer and delivered message, and the runner writes them onto
// the run record. These live for OPERATOR_TTL_SEC and are the live line.

import { browserAnswer, type browserOpening, type BrowserReply } from "./browser-ask.ts";
import type { BrowserAsk } from "../../foldrun-core/src/store.ts";
import crypto from "node:crypto";
import { cacheClient } from "./cache.ts";

export const OPERATOR_TTL_SEC = 3 * 24 * 3600;
export const QUESTION_MAX = 2_000;
export const ANSWER_MAX = 4_000;
export const MESSAGE_MAX = 4_000;
export const INBOX_MAX = 50;

export interface OpenQuestion {
  browser?: BrowserAsk;
  project?: string;
  controlKey?: string;
  id: string;
  tenant: string;
  runId: string;
  /** The asking step's index in run.steps, when its lease said. */
  step?: number;
  /** The sandbox's attempt id (FOLDRUN_STEP_ATTEMPT_ID) that asked, when it
   *  said: what closeAttempt closes it by (FOL-655). */
  attempt?: string;
  question: string;
  options?: string[];
  askedAt: string;
  /** The step stopped waiting (its ask timed out): no answer is taken. */
  closed?: boolean;
  answer?: string;
  answeredAt?: string;
  by?: string | null;
  /** FOL-167: a tool.before hook asked a person to approve one call. Settled
   *  only by decideApprovalQuestion (POST …/approve with gate: <id>), never
   *  by a typed answer. `approval` is what the sandbox said about the call
   *  (the tool and the hooks that asked) — its word, shown as such. */
  kind?: "approval";
  approval?: { tool: string; hooks: string[] };
  /** FOL-796: when the call stops waiting (ISO), from the wait the sandbox
   *  said it would make. A decision after it is "expired": it reaches no call. */
  deadlineAt?: string;
  decision?: "approve" | "reject";
  /** A rejection's reason, handed back to the model. */
  reason?: string;
  /** What the approval.before / approval.after hooks said about the answer
   *  or decision (core platform-hooks.ts): laid on the asking agent's trail
   *  by the proxy when it hands the answer over — the run's record belongs
   *  to the runner driving it, so the web side never writes there. */
  hookLines?: QuestionHookLine[];
}

export interface QuestionHookLine {
  text: string;
  hook: { hook: string; event: string; did: string; reason?: string; ms: number };
}

/** At most this many hook lines ride one question. */
const HOOK_LINES_MAX = 20;
const cutLines = (l: QuestionHookLine[] | undefined) => (l?.length ? { hookLines: l.slice(0, HOOK_LINES_MAX).map((x) => ({ text: x.text.slice(0, 600), hook: x.hook })) } : {});

/** The most questions (and approvals) one step may post, its retries
 *  included: well past what an agent asks (ask_person stops at 3 a try, a
 *  step retries at most 5 times), short of a flood. Counted on the lease's
 *  step, which the sandbox cannot choose (an attempt id it could). */
export const QUESTIONS_PER_STEP = 50;

export interface InboxMessage {
  text: string;
  by: string | null;
  at: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
const qKey = (t: string, r: string, id: string) => `op:q:${safe(t)}:${safe(r)}:${safe(id)}`;
const openKey = (t: string) => `op:open:${safe(t)}`;
/** The questions one sandbox attempt asked, and whether that attempt is over
 *  (FOL-655): the worker closes an ended attempt by its id, so a question is
 *  found without the pod's log or the account's list, and one that lands
 *  after the close is refused. */
const attemptKey = (t: string, r: string, a: string) => `op:aq:${safe(t)}:${safe(r)}:${safe(a)}`;
const attemptClosedKey = (t: string, r: string, a: string) => `op:aqx:${safe(t)}:${safe(r)}:${safe(a)}`;
/** One inbox per step (`step` = its index in run.steps), so parallel steps
 *  of one group never read each other's messages. Without a step: the
 *  run-level inbox, which any step of the run reads — the shape from before
 *  steps were told apart, still read so nothing already queued is lost. */
const inboxKey = (t: string, r: string, step?: number) =>
  `op:inbox:${safe(t)}:${safe(r)}${typeof step === "number" ? `:s${step}` : ""}`;

/** The steps of a run that are over (tools: [peers]): a colleague's message
 *  to one would never be read. */
const endedKey = (t: string, r: string) => `op:ended:${safe(t)}:${safe(r)}`;

// Memory: the same shapes, with expiry checked on read.
const mem = new Map<string, { value: unknown; expires: number }>();
function memGet<T>(key: string): T | null {
  const v = mem.get(key);
  if (!v) return null;
  if (v.expires < Date.now()) {
    mem.delete(key);
    return null;
  }
  return v.value as T;
}
function memSet(key: string, value: unknown) {
  mem.set(key, { value, expires: Date.now() + OPERATOR_TTL_SEC * 1000 });
}

/** A step of this run is over, every attempt: off its siblings' rosters. */
export async function markStepEnded(tenant: string, runId: string, step: number): Promise<void> {
  const key = endedKey(tenant, runId);
  const r = await cacheClient();
  if (r) await r.multi().sadd(key, String(step)).expire(key, OPERATOR_TTL_SEC).exec();
  else memSet(key, [...new Set([...(memGet<number[]>(key) ?? []), step])]);
}

/** The steps of this run that are over. */
export async function endedSteps(tenant: string, runId: string): Promise<Set<number>> {
  const r = await cacheClient();
  const raw: (string | number)[] = r ? await r.smembers(endedKey(tenant, runId)) : (memGet<number[]>(endedKey(tenant, runId)) ?? []);
  return new Set(raw.map(Number).filter(Number.isInteger));
}

/** For tests: forget everything held in memory. */
export function resetOperatorMemory(): void {
  mem.clear();
}

export async function postQuestion(
  tenant: string,
  runId: string,
  q: { opening?: Awaited<ReturnType<typeof browserOpening>>; question: string; options?: string[]; step?: number; attempt?: string; approval?: { tool: string; hooks: string[] }; deadlineAt?: string },
): Promise<OpenQuestion> {
  const b = q.opening;
  const rec: OpenQuestion = {
    ...(b ? { browser: b.browser, deadlineAt: b.browser.deadlineAt, project: b.project, controlKey: b.key } : {}),
    id: `q_${crypto.randomBytes(6).toString("hex")}`,
    tenant,
    runId,
    ...(typeof q.step === "number" ? { step: q.step } : {}),
    ...(q.attempt ? { attempt: q.attempt } : {}),
    question: q.question.slice(0, QUESTION_MAX),
    ...(q.options?.length && !q.approval ? { options: q.options } : {}),
    ...(q.approval ? { kind: "approval" as const, approval: { tool: q.approval.tool, hooks: [...q.approval.hooks] }, ...(q.deadlineAt ? { deadlineAt: q.deadlineAt } : {}) } : {}),
    askedAt: new Date().toISOString(),
  };
  const r = await cacheClient();
  if (b) {
    if (!r || !q.attempt || q.step === undefined || q.approval) throw new Error("Invalid live browser question");
    const opened = await r.eval(`
      local t = redis.call('TIME')
      if redis.call('GET',KEYS[1]) ~= ARGV[1] or redis.call('EXISTS',KEYS[2]) == 1
         or tonumber(ARGV[3]) <= t[1]*1000 + t[2]/1000 then return 0 end
      if tonumber(redis.call('GET',KEYS[6]) or '0') >= tonumber(ARGV[9]) then return -1 end
      redis.call('INCR',KEYS[6])
      redis.call('EXPIRE',KEYS[6],ARGV[5])
      redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL')
      redis.call('SET',KEYS[3],ARGV[4],'EX',ARGV[5])
      redis.call('HSET',KEYS[4],ARGV[6],ARGV[7])
      redis.call('SADD',KEYS[5],ARGV[8])
      redis.call('EXPIRE',KEYS[4],ARGV[5])
      redis.call('EXPIRE',KEYS[5],ARGV[5])
      return 1`, 6, b.key, attemptClosedKey(tenant, runId, q.attempt), qKey(tenant, runId, rec.id),
      openKey(tenant), attemptKey(tenant, runId, q.attempt), slotKey(tenant, runId, q.step), b.old, b.next(rec.id), Date.parse(b.browser.deadlineAt),
      JSON.stringify(rec), OPERATOR_TTL_SEC, `${runId}|${rec.id}`, rec.askedAt, rec.id, QUESTIONS_PER_STEP);
    if (opened === -1) throw new QuestionLimitError();
    if (!opened) throw new Error("Live browser changed while asking");
  } else if (r) {
    const m = r
      .multi()
      .set(qKey(tenant, runId, rec.id), JSON.stringify(rec), "EX", OPERATOR_TTL_SEC)
      .hset(openKey(tenant), `${runId}|${rec.id}`, rec.askedAt)
      .expire(openKey(tenant), OPERATOR_TTL_SEC);
    if (q.attempt) m.sadd(attemptKey(tenant, runId, q.attempt), rec.id).expire(attemptKey(tenant, runId, q.attempt), OPERATOR_TTL_SEC);
    await m.exec();
  } else {
    memSet(qKey(tenant, runId, rec.id), rec);
    const open = memGet<Record<string, string>>(openKey(tenant)) ?? {};
    open[`${runId}|${rec.id}`] = rec.askedAt;
    memSet(openKey(tenant), open);
    if (q.attempt) memSet(attemptKey(tenant, runId, q.attempt), [...(memGet<string[]>(attemptKey(tenant, runId, q.attempt)) ?? []), rec.id]);
  }
  return rec;
}

/** That sandbox attempt is over (FOL-655): marked so, then every question it
 *  asked is closed. Marked first, so a question stored meanwhile is either
 *  in the set read here or sees the mark (attemptClosed) and is closed by
 *  its own request. */
export async function closeAttempt(tenant: string, runId: string, attempt: string): Promise<void> {
  const r = await cacheClient();
  let ids: string[];
  if (r) {
    await r.set(attemptClosedKey(tenant, runId, attempt), "1", "EX", OPERATOR_TTL_SEC);
    ids = await r.smembers(attemptKey(tenant, runId, attempt));
  } else {
    memSet(attemptClosedKey(tenant, runId, attempt), true);
    ids = memGet<string[]>(attemptKey(tenant, runId, attempt)) ?? [];
  }
  for (const id of ids) await closeQuestion(tenant, runId, id);
}

const slotKey = (t: string, r: string, step: number | string) => `op:qslot:${safe(t)}:${safe(r)}:${safe(String(step))}`;

/** Takes one of the step's QUESTIONS_PER_STEP, atomically (one INCR, so two
 *  posts at the limit on two proxy copies cannot both pass). False: none left. */
/** `step`: the lease's step; a lease with none counts on its own (a lease-<hash> name), so unrelated ad-hoc executions never share one count. */
export class QuestionLimitError extends Error {}
export async function claimQuestionSlot(tenant: string, runId: string, step: number | string): Promise<boolean> {
  const key = slotKey(tenant, runId, step);
  const r = await cacheClient();
  if (r) {
    const [[, n]] = (await r.multi().incr(key).expire(key, OPERATOR_TTL_SEC).exec()) as [[unknown, number]];
    return n <= QUESTIONS_PER_STEP;
  }
  const n = (memGet<number>(key) ?? 0) + 1;
  memSet(key, n);
  return n <= QUESTIONS_PER_STEP;
}

const linesLaidKey = (t: string, r: string, id: string, line: number) => `op:qlines:${safe(t)}:${safe(r)}:${safe(id)}:${line}`;
/** How long a poll holds one line while it lays it: a proxy that stops
 *  mid-way lets the next poll lay it after this. */
export const HOOK_LINE_HOLD_SEC = 30;

/**
 * One hook line of a settled question, laid on the trail by one poll at a
 * time and until it is laid (Codex r1, r2, 13 Dec 2026): `claim` holds it
 * for HOOK_LINE_HOLD_SEC (SET NX, so two polls on two proxy copies cannot
 * both pass) unless it is laid already; `settle` marks it laid, or lets it
 * go for a later poll when appending it failed. A proxy that stops between
 * the append and the mark leaves it to be laid again: at least once, never
 * lost.
 */
export const hookLineStore = {
  async claim(tenant: string, runId: string, id: string, line: number): Promise<boolean> {
    const key = linesLaidKey(tenant, runId, id, line);
    const r = await cacheClient();
    if (r) return (await r.set(key, "held", "EX", HOOK_LINE_HOLD_SEC, "NX")) === "OK";
    const v = mem.get(key);
    if (v && v.expires >= Date.now()) return false;
    mem.set(key, { value: "held", expires: Date.now() + HOOK_LINE_HOLD_SEC * 1000 });
    return true;
  },
  async settle(tenant: string, runId: string, id: string, line: number, laid: boolean): Promise<void> {
    const key = linesLaidKey(tenant, runId, id, line);
    const r = await cacheClient();
    if (r) {
      if (laid) await r.set(key, "laid", "EX", OPERATOR_TTL_SEC);
      else await r.del(key);
      return;
    }
    if (laid) memSet(key, "laid");
    else mem.delete(key);
  },
};

/** Is that sandbox attempt over? */
export async function attemptClosed(tenant: string, runId: string, attempt: string): Promise<boolean> {
  const r = await cacheClient();
  return r ? (await r.get(attemptClosedKey(tenant, runId, attempt))) !== null : memGet(attemptClosedKey(tenant, runId, attempt)) !== null;
}

export async function getQuestion(tenant: string, runId: string, id: string): Promise<OpenQuestion | null> {
  const r = await cacheClient();
  if (r) {
    const raw = await r.get(qKey(tenant, runId, id));
    return raw ? (JSON.parse(raw) as OpenQuestion) : null;
  }
  return memGet<OpenQuestion>(qKey(tenant, runId, id));
}

/** Answer an open question. `null` when there is no such question of this
 *  run; `already` when someone answered first (their answer stands);
 *  `closed` when the step stopped waiting for one. */
export async function answerQuestion(
  tenant: string,
  runId: string,
  id: string,
  answer: string,
  by: string | null,
  hookLines?: QuestionHookLine[],
  reply?: BrowserReply,
): Promise<{ question: OpenQuestion; already: boolean; conflict?: boolean; closed?: boolean; approval?: boolean } | null> {
  const q = await getQuestion(tenant, runId, id);
  if (!q) return null;
  // An approval (FOL-167) is never settled by text: whatever was typed, it is
  // not a decision the approval rules looked at.
  if (q.kind === "approval") return { question: q, already: false, approval: true };
  if (q.answer !== undefined) return { question: q, already: true };
  if (q.closed) return { question: q, already: false, closed: true };
  const fence = q.browser && reply ? await browserAnswer(q, reply) : undefined;
  if (q.browser && !fence) return { question: q, already: false, conflict: true };
  const done: OpenQuestion = { ...q, answer: answer.slice(0, ANSWER_MAX), answeredAt: new Date().toISOString(), by, ...cutLines(hookLines) };
  const r = await cacheClient();
  if (r) {
    // First answer wins, atomically: one script reads, checks, writes. The
    // process shares one connection, so WATCH/MULTI would interleave with
    // everyone else's commands.
    const res = (await r.eval(
      `local cur = redis.call('GET', KEYS[1])
       if not cur then return 'GONE' end
       local rec = cjson.decode(cur)
       if rec.answer ~= nil or rec.closed or rec.kind == 'approval' then return cur end
       if rec.browser then
         local t = redis.call('TIME')
         if rec.id ~= ARGV[4] or redis.call('EXISTS',KEYS[3]) == 1 or redis.call('GET',KEYS[4]) ~= ARGV[5]
            or tonumber(ARGV[7]) <= t[1]*1000 + t[2]/1000 then return 'CONFLICT' end
         redis.call('SET',KEYS[4],ARGV[6],'KEEPTTL')
       end
       redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
       redis.call('HDEL', KEYS[2], ARGV[3])
       return 'OK'`,
      4, qKey(tenant, runId, id), openKey(tenant),
      q.attempt ? attemptClosedKey(tenant, runId, q.attempt) : "", fence?.key ?? "",
      JSON.stringify(done), String(OPERATOR_TTL_SEC), `${runId}|${id}`, id, fence?.old ?? "", fence?.next ?? "",
      q.browser ? Date.parse(q.browser.deadlineAt) : 0,
    )) as string;
    if (res === "CONFLICT") return { question: q, already: false, conflict: true };
    if (res === "GONE") return null;
    if (res !== "OK") {
      const cur = JSON.parse(res) as OpenQuestion;
      if (cur.kind === "approval") return { question: cur, already: false, approval: true };
      return cur.answer === undefined && cur.closed ? { question: cur, already: false, closed: true } : { question: cur, already: true };
    }
  } else {
    if (q.browser) return { question: q, already: false, conflict: true };
    memSet(qKey(tenant, runId, id), done);
    const open = memGet<Record<string, string>>(openKey(tenant)) ?? {};
    delete open[`${runId}|${id}`];
    memSet(openKey(tenant), open);
  }
  return { question: done, already: false };
}

/**
 * Decide a tool.before hook's approval (FOL-167): first decision wins, in one
 * atomic step that also refuses a gate that was closed (the wait timed out)
 * or whose sandbox attempt is over — closeAttempt marks the attempt before it
 * sweeps its questions, so a decision landing in between is refused here,
 * not taken for a call nobody is waiting to run. The caller has already
 * checked who may decide (core assertMayDecideApproval).
 */
export async function decideApprovalQuestion(
  tenant: string,
  runId: string,
  id: string,
  d: { decision: "approve" | "reject"; by: string; reason?: string; hookLines?: QuestionHookLine[] },
): Promise<
  | { ok: true; question: OpenQuestion }
  | { ok: false; why: "gone" | "not-approval" | "already" | "closed" | "expired"; question?: OpenQuestion }
> {
  const q = await getQuestion(tenant, runId, id);
  if (!q) return { ok: false, why: "gone" };
  if (q.kind !== "approval") return { ok: false, why: "not-approval", question: q };
  // FOL-796: past the deadline the call has stopped waiting (or is about to):
  // the decision is refused and the gate reads "expired", never "approved".
  if (q.answer === undefined && !q.closed && q.deadlineAt && Date.now() > Date.parse(q.deadlineAt)) {
    await expireApproval(tenant, runId, q);
    return { ok: false, why: "expired", question: { ...q, answer: "expired", closed: true } };
  }
  const done: OpenQuestion = {
    ...q,
    decision: d.decision,
    answer: d.decision === "approve" ? "approved" : "rejected",
    answeredAt: new Date().toISOString(),
    by: d.by,
    ...(d.decision === "reject" && d.reason ? { reason: d.reason.slice(0, ANSWER_MAX) } : {}),
    ...cutLines(d.hookLines),
  };
  const r = await cacheClient();
  if (r) {
    const res = (await r.eval(
      `local cur = redis.call('GET', KEYS[1])
       if not cur then return 'GONE' end
       local rec = cjson.decode(cur)
       if rec.kind ~= 'approval' then return 'KIND' end
       if rec.answer ~= nil then return 'ALREADY' end
       if rec.closed then return 'CLOSED' end
       if KEYS[3] ~= '' and redis.call('EXISTS', KEYS[3]) == 1 then
         rec.closed = true
         redis.call('SET', KEYS[1], cjson.encode(rec), 'KEEPTTL')
         redis.call('HDEL', KEYS[2], ARGV[3])
         return 'CLOSED'
       end
       redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
       redis.call('HDEL', KEYS[2], ARGV[3])
       return 'OK'`,
      3,
      qKey(tenant, runId, id),
      openKey(tenant),
      q.attempt ? attemptClosedKey(tenant, runId, q.attempt) : "",
      JSON.stringify(done),
      String(OPERATOR_TTL_SEC),
      `${runId}|${id}`,
    )) as string;
    if (res === "OK") return { ok: true, question: done };
    if (res === "GONE") return { ok: false, why: "gone" };
    if (res === "KIND") return { ok: false, why: "not-approval" };
    return { ok: false, why: res === "ALREADY" ? "already" : "closed", question: (await getQuestion(tenant, runId, id)) ?? q };
  }
  // Memory: one process, no await between the checks and the write.
  const cur = memGet<OpenQuestion>(qKey(tenant, runId, id));
  if (!cur) return { ok: false, why: "gone" };
  if (cur.answer !== undefined) return { ok: false, why: "already", question: cur };
  if (cur.closed) return { ok: false, why: "closed", question: cur };
  if (cur.attempt && memGet(attemptClosedKey(tenant, runId, cur.attempt)) !== null) {
    memSet(qKey(tenant, runId, id), { ...cur, closed: true });
    const open0 = memGet<Record<string, string>>(openKey(tenant)) ?? {};
    delete open0[`${runId}|${id}`];
    memSet(openKey(tenant), open0);
    return { ok: false, why: "closed", question: { ...cur, closed: true } };
  }
  memSet(qKey(tenant, runId, id), done);
  const open = memGet<Record<string, string>>(openKey(tenant)) ?? {};
  delete open[`${runId}|${id}`];
  memSet(openKey(tenant), open);
  return { ok: true, question: done };
}

/** An approval nobody decided in time: it reads "expired" and no decision can
 *  follow (the answer is set, so the first-decision-wins check refuses it). */
async function expireApproval(tenant: string, runId: string, q: OpenQuestion): Promise<void> {
  const rec: OpenQuestion = { ...q, answer: "expired", closed: true };
  const r = await cacheClient();
  if (r) {
    await r.eval(
      `local cur = redis.call('GET', KEYS[1])
       if not cur then return 'GONE' end
       local rec = cjson.decode(cur)
       if rec.answer ~= nil or rec.closed then return 'DONE' end
       redis.call('SET', KEYS[1], ARGV[1], 'KEEPTTL')
       redis.call('HDEL', KEYS[2], ARGV[2])
       return 'OK'`,
      2,
      qKey(tenant, runId, q.id),
      openKey(tenant),
      JSON.stringify(rec),
      `${runId}|${q.id}`,
    );
    return;
  }
  if (memGet<OpenQuestion>(qKey(tenant, runId, q.id))) memSet(qKey(tenant, runId, q.id), rec);
  const open = memGet<Record<string, string>>(openKey(tenant)) ?? {};
  delete open[`${runId}|${q.id}`];
  memSet(openKey(tenant), open);
}

/** Close a question nobody will answer now (its step stopped waiting):
 *  off the open list, and marked so a late answer is refused. An answered
 *  question keeps its answer. */
export async function closeQuestion(tenant: string, runId: string, id: string): Promise<void> {
  const r = await cacheClient();
  if (r) {
    await r.eval(
      `local cur = redis.call('GET', KEYS[1])
       if cur then
         local rec = cjson.decode(cur)
         if rec.answer == nil and not rec.closed then
           if rec.controlKey then
             local raw = redis.call('GET', rec.controlKey)
             local page = raw and cjson.decode(raw)
             if page and page.ask and page.ask.id == rec.id then
               -- Keep the binding fenced against a retry of the bootstrap exchange.
               page.state = 'closed'
               page.epoch = page.epoch + 1
               page.ask, page.holder, page.batch = nil, nil, nil
               redis.call('SET', rec.controlKey, cjson.encode(page), 'KEEPTTL')
               redis.call('DEL', rec.controlKey .. ':batch')
             end
           end
           rec.closed = true
           redis.call('SET', KEYS[1], cjson.encode(rec), 'KEEPTTL')
         end
       end
       redis.call('HDEL', KEYS[2], ARGV[1])
       return 'OK'`,
      2,
      qKey(tenant, runId, id),
      openKey(tenant),
      `${runId}|${id}`,
    );
  } else {
    const q = memGet<OpenQuestion>(qKey(tenant, runId, id));
    if (q && q.answer === undefined && !q.closed) memSet(qKey(tenant, runId, id), { ...q, closed: true });
    const open = memGet<Record<string, string>>(openKey(tenant)) ?? {};
    delete open[`${runId}|${id}`];
    memSet(openKey(tenant), open);
  }
}

async function dropOpen(tenant: string, runId: string, id: string): Promise<void> {
  const r = await cacheClient();
  if (r) await r.hdel(openKey(tenant), `${runId}|${id}`);
  else {
    const open = memGet<Record<string, string>>(openKey(tenant)) ?? {};
    delete open[`${runId}|${id}`];
    memSet(openKey(tenant), open);
  }
}

/** Every unanswered question in the account, oldest first. */
export async function openQuestions(tenant: string): Promise<OpenQuestion[]> {
  const r = await cacheClient();
  const entries = r ? await r.hgetall(openKey(tenant)) : (memGet<Record<string, string>>(openKey(tenant)) ?? {});
  const out: OpenQuestion[] = [];
  for (const field of Object.keys(entries)) {
    const [runId, id] = field.split("|");
    const q = await getQuestion(tenant, runId, id);
    if (q?.browser && Date.parse(q.browser.deadlineAt) <= Date.now()) await closeQuestion(tenant, runId, id);
    else if (q && q.answer === undefined && !q.closed) out.push(q);
    else await dropOpen(tenant, runId, id);
  }
  return out.sort((a, b) => a.askedAt.localeCompare(b.askedAt));
}

/** Leave a message for a step (`step` = its index in run.steps), or, with
 *  no step, for whichever step of the run reads first. */
export async function postMessage(tenant: string, runId: string, text: string, by: string | null, step?: number): Promise<InboxMessage> {
  const msg: InboxMessage = { text: text.slice(0, MESSAGE_MAX), by, at: new Date().toISOString() };
  const key = inboxKey(tenant, runId, step);
  const r = await cacheClient();
  if (r) {
    await r.multi().rpush(key, JSON.stringify(msg)).ltrim(key, -INBOX_MAX, -1).expire(key, OPERATOR_TTL_SEC).exec();
  } else {
    const list = memGet<InboxMessage[]>(key) ?? [];
    list.push(msg);
    memSet(key, list.slice(-INBOX_MAX));
  }
  return msg;
}

/** Take every waiting message for this step, once: the reader owns them.
 *  A step's own inbox and the run-level one, oldest first. A lease that
 *  names no step reads only the run-level inbox. */
export async function drainInbox(tenant: string, runId: string, step?: number): Promise<InboxMessage[]> {
  const keys = typeof step === "number" ? [inboxKey(tenant, runId), inboxKey(tenant, runId, step)] : [inboxKey(tenant, runId)];
  const r = await cacheClient();
  const out: InboxMessage[] = [];
  for (const key of keys) {
    if (r) {
      const res = await r.multi().lrange(key, 0, -1).del(key).exec();
      const raw = (res?.[0]?.[1] as string[] | undefined) ?? [];
      out.push(...raw.map((x) => JSON.parse(x) as InboxMessage));
    } else {
      out.push(...(memGet<InboxMessage[]>(key) ?? []));
      mem.delete(key);
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** Messages sent to this step (or, with no step, to the run) but not yet read. */
export async function pendingMessages(tenant: string, runId: string, step?: number): Promise<InboxMessage[]> {
  const r = await cacheClient();
  const key = inboxKey(tenant, runId, step);
  if (r) return ((await r.lrange(key, 0, -1)) ?? []).map((x) => JSON.parse(x) as InboxMessage);
  return memGet<InboxMessage[]>(key) ?? [];
}

// ---------------------------------------------------------------- delegate
//
// `sandbox: own` sub-agents (foldrun-core delegate-tools.ts). A step's pod
// posts a job through the proxy's delegate door; the worker driving that
// step claims it from the step's own queue, runs it as a step of its own
// and settles it here; the door answers the pod's long-poll from the
// record. Keyed under the lease's own account, run and step, like an
// inbox: a pod can only post to, or wait on, its own step's jobs.

export const JOB_MAX = 20_000;
export const REPLY_MAX = 40_000;
/** A job's files on its record: core's COPY_BACK_MAX_BYTES (4 MiB) of
 *  decoded bytes — counted decoded, as the runner counts them, since each
 *  file's base64 pads on its own (Codex review). */
const COPY_BACK_MAX_BYTES = 4 * 1024 * 1024;
const COPY_BACK_MAX_FILES = 100;

export type DelegationStatus = "queued" | "running" | "completed" | "failed" | "skipped";

export interface DelegationRec {
  id: string;
  tenant: string;
  runId: string;
  step: number;
  agent: string;
  job: string;
  postedAt: string;
  status: DelegationStatus;
  /** The delegating step stopped waiting: a queued job is not started. */
  cancelled?: boolean;
  result?: string;
  wrote?: string[];
  /** Its files, for the delegating step's sandbox (core delegate-tools.ts
   *  copyBackFiles); capped there at COPY_BACK_MAX_BYTES before base64. */
  files?: { path: string; base64: string }[];
  filesOmitted?: string[];
  endedAt?: string;
}

const dgKey = (t: string, r: string, id: string) => `op:dg:${safe(t)}:${safe(r)}:${safe(id)}`;
const dgQueueKey = (t: string, r: string, step: number) => `op:dgq:${safe(t)}:${safe(r)}:s${step}`;
/** A cancel is its own key, never a rewrite of the record: the record is
 *  written only by the worker serving the step — queued, running, settled,
 *  in that order — so a cancel cannot race a settle and undo it. */
const dgCancelKey = (t: string, r: string, id: string) => `op:dgc:${safe(t)}:${safe(r)}:${safe(id)}`;

async function putDelegation(rec: DelegationRec): Promise<void> {
  const r = await cacheClient();
  if (r) await r.set(dgKey(rec.tenant, rec.runId, rec.id), JSON.stringify(rec), "EX", OPERATOR_TTL_SEC);
  else memSet(dgKey(rec.tenant, rec.runId, rec.id), rec);
}

export async function postDelegation(tenant: string, runId: string, d: { step: number; agent: string; job: string }): Promise<DelegationRec> {
  const rec: DelegationRec = {
    id: `d_${crypto.randomBytes(6).toString("hex")}`,
    tenant,
    runId,
    step: d.step,
    agent: d.agent,
    job: d.job.slice(0, JOB_MAX),
    postedAt: new Date().toISOString(),
    status: "queued",
  };
  await putDelegation(rec);
  const q = dgQueueKey(tenant, runId, d.step);
  const r = await cacheClient();
  if (r) await r.multi().rpush(q, rec.id).expire(q, OPERATOR_TTL_SEC).exec();
  else memSet(q, [...(memGet<string[]>(q) ?? []), rec.id]);
  return rec;
}

export async function getDelegation(tenant: string, runId: string, id: string): Promise<DelegationRec | null> {
  const r = await cacheClient();
  let rec: DelegationRec | null;
  if (r) {
    const [raw, cancelled] = await Promise.all([r.get(dgKey(tenant, runId, id)), r.get(dgCancelKey(tenant, runId, id))]);
    rec = raw ? (JSON.parse(raw) as DelegationRec) : null;
    if (rec && cancelled) rec.cancelled = true;
  } else {
    const m = memGet<DelegationRec>(dgKey(tenant, runId, id));
    rec = m ? { ...m, ...(memGet<boolean>(dgCancelKey(tenant, runId, id)) ? { cancelled: true } : {}) } : null;
  }
  return rec;
}

/** Jobs popped off a step's queue but not yet marked running: where a claim
 *  that the cache failed half-way through is found again. */
const dgClaimingKey = (t: string, r: string, step: number) => `op:dgp:${safe(t)}:${safe(r)}:s${step}`;
/** Jobs of a step that a worker has started and not settled: what a worker
 *  taking the step over must settle, since the one that started them is gone. */
const dgRunningKey = (t: string, r: string, step: number) => `op:dgr:${safe(t)}:${safe(r)}:s${step}`;

async function markRunning(tenant: string, runId: string, step: number, id: string, on: boolean): Promise<void> {
  const key = dgRunningKey(tenant, runId, step);
  const r = await cacheClient();
  if (r) {
    if (on) await r.multi().sadd(key, id).expire(key, OPERATOR_TTL_SEC).exec();
    else await r.srem(key, id);
  } else {
    const set = new Set(memGet<string[]>(key) ?? []);
    if (on) set.add(id);
    else set.delete(id);
    memSet(key, [...set]);
  }
}

/** Take a settled job off the running set — what a settle that died half-way
 *  through left behind. */
export async function clearRunning(tenant: string, runId: string, step: number, id: string): Promise<void> {
  await markRunning(tenant, runId, step, id, false);
}

/** The ids of this step's jobs some worker started and nobody settled. */
export async function runningDelegations(tenant: string, runId: string, step: number): Promise<string[]> {
  const key = dgRunningKey(tenant, runId, step);
  const r = await cacheClient();
  return r ? await r.smembers(key) : (memGet<string[]>(key) ?? []);
}

/** The next queued job of this step, marked running — or null.
 *
 *  A job moves queue → claiming list (one atomic LMOVE), is marked running,
 *  then leaves the claiming list. A cache failure between those leaves its
 *  id on the claiming list with the record still queued, and the next claim
 *  takes it from there: nothing popped is lost. Only the worker serving this
 *  step claims from it, so whatever is there is its own. No blocking pop:
 *  the cache connection is shared. */
export async function claimDelegation(
  tenant: string,
  runId: string,
  step: number,
  /** Has the calling worker already started this job? A record on the
   *  claiming list already marked running, that it has NOT started, is a
   *  claim whose write landed but whose answer was lost: its own, unstarted. */
  started: (id: string) => boolean = () => false,
): Promise<DelegationRec | null> {
  const q = dgQueueKey(tenant, runId, step);
  const claiming = dgClaimingKey(tenant, runId, step);
  const r = await cacheClient();
  const take = async (id: string): Promise<DelegationRec | null> => {
    const rec = await getDelegation(tenant, runId, id);
    if (rec?.status === "running" && !started(id)) {
      if (r) await r.lrem(claiming, 0, id).catch(() => undefined);
      return rec;
    }
    if (rec?.status === "queued") {
      if (rec.cancelled) {
        await settleDelegation(tenant, runId, id, { status: "skipped", result: "cancelled before it started" });
      } else {
        rec.status = "running";
        const { cancelled: _, ...stored } = rec;
        await markRunning(tenant, runId, rec.step, id, true);
        await putDelegation(stored);
        if (r) await r.lrem(claiming, 0, id).catch(() => undefined);
        return rec;
      }
    }
    if (r) await r.lrem(claiming, 0, id).catch(() => undefined);
    return null;
  };
  if (!r) {
    for (;;) {
      const list = memGet<string[]>(q) ?? [];
      const id = list.shift();
      memSet(q, list);
      if (!id) return null;
      const rec = await take(id);
      if (rec) return rec;
    }
  }
  // Left over from a claim the cache cut short.
  for (const id of await r.lrange(claiming, 0, -1)) {
    const rec = await take(id);
    if (rec) return rec;
  }
  for (;;) {
    const id = await r.lmove(q, claiming, "LEFT", "RIGHT");
    if (!id) return null;
    await r.expire(claiming, OPERATOR_TTL_SEC).catch(() => undefined);
    const rec = await take(id);
    if (rec) return rec;
  }
}

export async function settleDelegation(
  tenant: string,
  runId: string,
  id: string,
  out: {
    status: "completed" | "failed" | "skipped";
    result: string;
    wrote?: string[];
    files?: { path: string; base64: string }[];
    filesOmitted?: string[];
  },
): Promise<void> {
  const rec = await getDelegation(tenant, runId, id);
  if (!rec) return;
  rec.status = out.status;
  rec.result = out.result.slice(0, REPLY_MAX);
  rec.wrote = (out.wrote ?? []).slice(0, 500);
  // The runner already capped them; held to the same bound here, so a
  // record never grows past what one job may send back.
  const files: { path: string; base64: string }[] = [];
  const omitted = [...(out.filesOmitted ?? [])];
  let size = 0;
  for (const f of out.files ?? []) {
    const bytes = Buffer.byteLength(f.base64, "base64");
    if (files.length < COPY_BACK_MAX_FILES && size + bytes <= COPY_BACK_MAX_BYTES) {
      files.push(f);
      size += bytes;
    } else omitted.push(f.path);
  }
  rec.files = files;
  rec.filesOmitted = omitted.slice(0, 500);
  rec.endedAt = new Date().toISOString();
  const { cancelled: _, ...stored } = rec;
  await putDelegation(stored);
  await markRunning(tenant, runId, rec.step, id, false);
}

/** The delegating step stopped waiting for this job. */
export async function cancelDelegation(tenant: string, runId: string, id: string): Promise<boolean> {
  const rec = await getDelegation(tenant, runId, id);
  if (!rec) return false;
  const r = await cacheClient();
  if (r) await r.set(dgCancelKey(tenant, runId, id), "1", "EX", OPERATOR_TTL_SEC);
  else memSet(dgCancelKey(tenant, runId, id), true);
  return true;
}
