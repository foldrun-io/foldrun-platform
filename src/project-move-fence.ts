import { listTenants } from "../../foldrun-core/src/store.ts";
import { projectOperation, projectOperations } from "./project-lifecycle.ts";
import { sql } from "drizzle-orm";
import { pgSyncOne } from "./pg-sync.ts";
import { databaseEnabled, db, type Db } from "./db.ts";

export const projectMoveLockKey = (tenant: string, project: string) => `project-move:${tenant}:${project}`;

export async function lockMoveEndpoints(tx: Db, endpoints: readonly (readonly [string, string])[]) {
  for (const key of [...new Set(endpoints.map(([tenant, project]) => projectMoveLockKey(tenant, project)))].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

/** Match the snapshot sweeper's account locks before taking the endpoint
 * fence. A sweep that already chose an archive finishes before reservation. */
export async function lockMoveSnapshots(tx: Db, source: string, target: string) {
  for (const tenant of [source, target].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"snapshots:" + tenant}))`);
  }
}

export class ProjectMoving extends Error {
  readonly status = 409;
  readonly code = "project_moving";
  readonly retryAfter = 5;
  constructor() {
    super("project is moving");
  }
}

export function projectMoveGeneration(tenant: string, project: string): string {
  if (!databaseEnabled()) return "";
  const { rows } = pgSyncOne(`WITH instance AS (
    SELECT r.id FROM workspace_heads h
    JOIN LATERAL (SELECT id FROM workspace_revisions
      WHERE tenant=$1 AND workspace=$2 AND scope='workspace' ORDER BY seq LIMIT 1) r ON true
    WHERE h.tenant=$1 AND h.workspace=$2 AND h.scope='workspace'
  )
  SELECT (SELECT id FROM instance) AS instance, coalesce(
    (SELECT data->>'moveId' FROM platform_marks
      WHERE tenant=$1 AND kind='project-move-setup' AND key=(SELECT id FROM instance)),
    (SELECT id FROM project_moves WHERE status='moved'
      AND ((source=$1 AND project=$2) OR (target=$1 AND reserved_name=$2))
      ORDER BY (detail->'execution'->>'committedAt')::bigint DESC, id DESC LIMIT 1)
  ) AS move_id`, [tenant, project]);
  const row = rows[0];
  return row?.move_id ? `${row.move_id}:${row.instance ?? "retired"}` : "";
}

export async function assertProjectMoveAccess(tenant: string, project: string, write: boolean, create = false, resumeId?: string) {
  const pool = db();
  if (!pool) {
    const operation = projectOperation(tenant, project);
    if (!operation || operation.id === resumeId) return;
    if (write) throw new ProjectMoving();
    throw Object.assign(new Error("Project not found."), { status: 404 });
  }
  const { rows } = await pool.query<{ status: string; source_side: boolean; head: boolean; cleaned: boolean }>(`
    SELECT status, source = $1 AS source_side, detail->'execution'->>'phase'='done' AS cleaned,
      EXISTS (SELECT 1 FROM workspace_heads WHERE tenant=$1 AND workspace=$2 AND scope='workspace') AS head
    FROM project_moves
    WHERE (source = $1 AND project = $2 AND status IN ('moving', 'moved'))
      OR (target = $1 AND reserved_name = $2 AND (status IN ('moving', 'moved')
        OR (status='failed' AND detail->'execution'->>'phase'='cleanup')))
    UNION ALL SELECT 'moved', false, true, true FROM platform_marks
    WHERE tenant=$1 AND kind='project-move-setup' AND key=(
      SELECT id FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='workspace' ORDER BY seq LIMIT 1
    )
    UNION ALL SELECT 'operation', false, false, false FROM platform_marks
    WHERE tenant=$1 AND kind='project-lifecycle' AND (key=$2 OR data->>'to'=$2)
      AND data->>'id' IS DISTINCT FROM $3
  `, [tenant, project, resumeId ?? null]);
  if (rows.some(r => r.status === "operation")) {
    if (write) throw new ProjectMoving();
    throw Object.assign(new Error("Project not found."), { status: 404 });
  }
  if (rows.some((r) => (r.status === "moved" && r.source_side && !r.head && !(create && r.cleaned)) || (!write && !r.source_side && (r.status === "moving" || r.status === "failed")))) {
    throw Object.assign(new Error("Project not found."), { status: 404, code: "project_not_found" });
  }
  if (write && rows.some((r) => r.status === "moving" || r.status === "failed")) throw new ProjectMoving();
  if (rows.some((r) => r.head && r.status === "moved")) return "moved_target";
  if (create && rows.some((r) => r.source_side && r.status === "moved" && !r.head)) return "recreate_source";
  return undefined;
}

export async function schedulerMoveFences() {
  const pool = db();
  if (!pool) return new Set(listTenants().flatMap(tenant => projectOperations(tenant).flatMap(op =>
    (op.to ? [op.project, op.to] : [op.project]).map(project => tenant + "/" + project))));
  const { rows } = await pool.query<{ key: string }>(`
    SELECT source || '/' || project AS key FROM project_moves m WHERE status='moving' OR (status='moved'
      AND NOT EXISTS (SELECT 1 FROM workspace_heads h WHERE h.tenant=m.source AND h.workspace=m.project AND h.scope='workspace'))
    UNION SELECT target || '/' || reserved_name FROM project_moves
      WHERE status='moving' OR (status='failed' AND detail->'execution'->>'phase'='cleanup')
    UNION SELECT tenant || '/' || key FROM platform_marks WHERE kind='project-lifecycle'
    UNION SELECT tenant || '/' || (data->>'to') FROM platform_marks WHERE kind='project-lifecycle' AND data->>'to' IS NOT NULL
    UNION SELECT r.tenant || '/' || r.workspace FROM platform_marks m
      JOIN workspace_revisions r ON r.tenant=m.tenant AND r.id=m.key AND r.scope='workspace'
      JOIN workspace_heads h ON h.tenant=r.tenant AND h.workspace=r.workspace AND h.scope=r.scope
      WHERE m.kind='project-move-setup' AND m.data->'confirmed' IS DISTINCT FROM 'true'::jsonb
  `);
  return new Set(rows.map(({ key }) => key));
}

export async function projectMoveNames(tenant: string, ignoring?: string) {
  const pool = db();
  const local = projectOperations(tenant).flatMap(op => op.to ? [op.project, op.to] : [op.project]);
  if (!pool) return { reserved: new Set(local), retired: new Set(local), cleaning: new Set(local) };
  const { rows } = await pool.query<{ status: string; name: string; cleaning: boolean }>(`
    SELECT 'moving' AS status, reserved_name AS name, false AS cleaning FROM project_moves
    WHERE target=$1 AND id IS DISTINCT FROM $2 AND (status='moving' OR (status='failed' AND detail->'execution'->>'phase'='cleanup'))
    UNION ALL SELECT status, project AS name, detail->'execution'->>'phase' IS DISTINCT FROM 'done' FROM project_moves m WHERE status='moved' AND source=$1
      AND NOT EXISTS (SELECT 1 FROM workspace_heads h WHERE h.tenant=m.source AND h.workspace=m.project AND h.scope='workspace')
  `, [tenant, ignoring ?? null]);
  return {
    reserved: new Set([...local, ...rows.filter((r) => r.status === "moving").map((r) => r.name)]),
    retired: new Set([...local, ...rows.filter((r) => r.status === "moved").map((r) => r.name)]),
    cleaning: new Set([...local, ...rows.filter((r) => r.cleaning).map((r) => r.name)]),
  };
}
