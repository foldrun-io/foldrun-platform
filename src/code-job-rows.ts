// The code jobs' own rows: their states, the in-process copy where there is
// no database, and what a container writes on them (a late start failed, the
// idle after a call charged). Apart from code-jobs.ts, which runs the jobs
// and needs the containers, so code-containers.ts can read and charge a job
// without needing the runner back.

import { sql } from "drizzle-orm";
import { databaseEnabled, ormRequired } from "./db.ts";
import { micro } from "./meter.ts";
import type { PodSize } from "./pod-sizes.ts";
import { setting } from "./settings.ts";
import type { CodeJob, CodeOptions, CodeRates, CodeResult, CodeSize } from "./code-jobs.ts";

export const DONE_CHANNEL = "foldrun_code_done";
/** Seconds with no call before a container's pod is deleted (Anthropic: "about 5 minutes"). */
export const CONTAINER_IDLE_S = 300;

/** holding: the row is the call's claim (its Idempotency-Key and its place in the limits) while the gateway holds
 *  its price; only then is it queued for a worker. A holding row nobody moves on is failed by the sweep (free). */
export type JobState = "holding" | "queued" | "running" | "sent" | "done" | "failed" | "unknown" | "cancelled";
export const LIVE: JobState[] = ["holding", "queued", "running", "sent"];
export const isFinal = (s: JobState) => !LIVE.includes(s);

export const mem = new Map<string, CodeJob>();
export const memWaiters = new Set<() => void>();
export const memWake = () => {
  for (const w of [...memWaiters]) w();
};
export function resetCodeJobsForTests(): void {
  mem.clear();
  memWaiters.clear();
}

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

/** Code sandboxes one team may hold at once (owner, 16 Dec 2026: the plan's "code_run at once"): live one-call
 *  code_run jobs and live code_execution containers together. */
export const codeAtOnce = (): number => Number(setting("limits.code_run_at_once")) || 2;
/** In-process only: a team's live one-call code_run jobs (the database counts them in SQL). */
export function liveOneCallJobs(tenant: string): number {
  return [...mem.values()].filter((j) => j.tenant === tenant && !j.containerId && LIVE.includes(j.state)).length;
}

/** What `secs` of a size cost at `rates`: the size given × time, never what was used (the locked compute prices) —
 *  cores, memory, and disk where the console prices it. */
export function codeCost(secs: number, size: PodSize, rates: Pick<CodeRates, "usdPerCoreSec" | "usdPerGibSec" | "usdPerDiskGibSec">): number {
  return micro(secs * (size.vcpu * rates.usdPerCoreSec + size.memGiB * rates.usdPerGibSec + size.diskGiB * (rates.usdPerDiskGibSec ?? 0)));
}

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

/** A container call's result with the idle seconds after it: charged at the size given, with its command's seconds,
 *  never past what its hold covers (the timeout plus CONTAINER_IDLE_S). */
export function withIdle(r: CodeResult, idleS: number, job: Pick<CodeJob, "size" | "rates" | "options">): CodeResult {
  const idle = Math.max(0, Math.min(CONTAINER_IDLE_S, Math.floor(idleS)));
  const total = Math.min(r.seconds + idle, job.options.timeout_s + CONTAINER_IDLE_S);
  return { ...r, idle_seconds: idle, cost_usd: job.rates ? codeCost(total, job.size, job.rates) : 0 };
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
