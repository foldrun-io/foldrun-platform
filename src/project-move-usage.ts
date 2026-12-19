import { sql } from "drizzle-orm";
import type { RunRecord } from "../../foldrun-core/src/store.ts";
import { db, ormRequired } from "./db.ts";

/** Meter inputs retained by the organization that incurred the usage. */
export async function historicalMoveUsage(tenant: string, period?: { from: string; to: string }): Promise<RunRecord[]> {
  if (!db()) return [];
  const { rows } = await ormRequired().execute<{ run: RunRecord }>(sql`
    SELECT data->'run' AS run FROM platform_marks WHERE tenant=${tenant} AND kind='project-move-usage'
    ${period ? sql`AND left(data->'run'->>'startedAt',10) BETWEEN ${period.from} AND ${period.to}` : sql``}
  `);
  return rows.map(({ run }) => run);
}
