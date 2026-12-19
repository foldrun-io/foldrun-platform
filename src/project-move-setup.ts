import { createHash } from "node:crypto";
import { configuredNotifications, type NotifyConfig } from "../../foldrun-core/src/notify.ts";
import { sql } from "drizzle-orm";
import { databaseEnabled, type Db } from "./db.ts";
import { pgSyncOne } from "./pg-sync.ts";

type Setup = { moveId: string; confirmed?: boolean; notifyDigest?: string; a2a?: Record<string, string>; skillIds?: Record<string, string> };

export function moveSetup(tenant: string, project: string): Setup | undefined {
  if (!databaseEnabled()) return undefined;
  const { rows } = pgSyncOne(`SELECT data FROM platform_marks WHERE tenant=$1 AND kind='project-move-setup'
    AND key=(SELECT id FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='workspace' ORDER BY seq LIMIT 1)
    LIMIT 1`, [tenant, project]);
  return rows[0]?.data as Setup | undefined;
}

export function moveSetupAllowsOutbound(tenant: string, project: string): boolean {
  const setup = moveSetup(tenant, project);
  return !setup || setup.confirmed === true;
}

const digestNotify = (config: NotifyConfig | null) => createHash("sha256").update(JSON.stringify(config)).digest("hex");

export function moveSetupAllowsNotifications(tenant: string, project: string, config: NotifyConfig | null): boolean {
  const setup = moveSetup(tenant, project);
  return !setup || (setup.confirmed === true && setup.notifyDigest === digestNotify(config));
}

/** The destination admin reviewed inherited settings and outbound destinations before resuming. */
export async function confirmMoveSetup(tx: Db, tenant: string, project: string) {
  const review = JSON.stringify({ confirmed: true, notifyDigest: digestNotify(configuredNotifications(tenant, project)) });
  await tx.execute(sql`
    UPDATE platform_marks SET data=data || ${review}::jsonb, updated_at=now()
    WHERE tenant=${tenant} AND kind='project-move-setup' AND key=(
      SELECT id FROM workspace_revisions WHERE tenant=${tenant} AND workspace=${project} AND scope='workspace' ORDER BY seq LIMIT 1
    )
  `);
}

export function approveMovedA2a(tenant: string, project: string, flow: string, digest: string | null) {
  if (!databaseEnabled()) return;
  pgSyncOne(`UPDATE platform_marks SET data=jsonb_set(data,'{a2a}',
      (coalesce(data->'a2a','{}'::jsonb) - $3::text) || CASE WHEN $4::text IS NULL THEN '{}'::jsonb
        ELSE jsonb_build_object($3::text,$4::text) END), updated_at=now()
    WHERE tenant=$1 AND kind='project-move-setup' AND key=(
      SELECT id FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='workspace' ORDER BY seq LIMIT 1
    )`, [tenant, project, flow, digest]);
}
