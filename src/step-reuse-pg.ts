// Kept answers of reuse: steps on Postgres (FOL-668): core step-reuse.ts's store over `step_reuse`. One row per
// (account, project, key); keeping again replaces it. A row is only a pointer the runner checks again (its source
// run's evidence, the reply's digest, 7 days), so a stale row costs a model call, never a wrong answer.

import type { Pool } from "pg";
import type { ReuseEntry } from "../../foldrun-core/src/step-reuse.ts";
import { REUSE_MAX_AGE_MS } from "../../foldrun-core/src/step-reuse.ts";
import { db } from "./db.ts";

type Row = { key: string; run_id: string; step: number; attempt: string; result: string; result_digest: string; conclusion: string | null; data: unknown; kept_at: Date };

export function pgReuseStore(pool: () => Pool | null = db) {
  const p = (): Pool => {
    const x = pool();
    if (!x) throw new Error("kept answers need FOLDRUN_DATABASE_URL");
    return x;
  };
  return {
    async get(tenant: string, workspace: string, key: string): Promise<ReuseEntry | null> {
      const r = (await p().query<Row>(`SELECT * FROM step_reuse WHERE tenant=$1 AND workspace=$2 AND key=$3`, [tenant, workspace, key])).rows[0];
      if (!r) return null;
      return {
        key: r.key,
        run: r.run_id,
        step: Number(r.step),
        attempt: r.attempt,
        at: new Date(r.kept_at).toISOString(),
        result: r.result,
        resultDigest: r.result_digest,
        conclusion: r.conclusion,
        // Stored as {"v": value}: a JSON null the step returned stays data, never "no data" (Codex r1, B12).
        ...(r.data && typeof r.data === "object" && "v" in (r.data as object) ? { hasData: true, data: (r.data as { v: unknown }).v } : { hasData: false }),
      };
    },
    async put(tenant: string, workspace: string, e: ReuseEntry): Promise<void> {
      await p().query(
        `INSERT INTO step_reuse (tenant, workspace, key, run_id, step, attempt, result, result_digest, conclusion, data, kept_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
         ON CONFLICT (tenant, workspace, key) DO UPDATE SET run_id = EXCLUDED.run_id, step = EXCLUDED.step, attempt = EXCLUDED.attempt,
           result = EXCLUDED.result, result_digest = EXCLUDED.result_digest, conclusion = EXCLUDED.conclusion, data = EXCLUDED.data, kept_at = EXCLUDED.kept_at`,
        [tenant, workspace, e.key, e.run, e.step, e.attempt, e.result, e.resultDigest, e.conclusion ?? null, (e.hasData ?? e.data !== undefined) ? JSON.stringify({ v: e.data ?? null }) : null, e.at],
      );
      // The project's rows no hit can use any more go as it keeps a new one: no sweeper, and the table holds at
      // most a week of each project's keys.
      await p().query(`DELETE FROM step_reuse WHERE tenant=$1 AND workspace=$2 AND kept_at < now() - make_interval(secs => $3)`, [tenant, workspace, REUSE_MAX_AGE_MS / 1000]);
    },
  };
}
