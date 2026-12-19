import { createHash } from "node:crypto";
import { readPlainText } from "../../foldrun-core/src/safe-open.ts";
import { memberFileContents } from "./data-lock.ts";
import { sql as drizzleSql } from "drizzle-orm";
import fs from "node:fs/promises";
import path from "node:path";
import { skillPublicationCounts } from "../../foldrun-core/src/api-skills.ts";
import { SKILL_HISTORY_PREFIX, type RevisionSummary } from "../../foldrun-core/src/history.ts";
import { parseA2aPublish, isA2aPublished } from "../../foldrun-core/src/a2a-publish.ts";
import { moveDeclaration, moveDefinitions, moveFileKind, moveFileStorage, moveJson, moveProjectTree, moveStat, type MoveBlocker, type MoveDisposition, type MoveInventory, type MoveItem } from "../../foldrun-core/src/project-move-inventory.ts";
import { isStoredProjectOAuth, vaultStoreServing, type StoredSecret } from "../../foldrun-core/src/secrets.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { headsOf, loadManifest, manifestsAt } from "../../foldrun-core/src/publish.ts";
import { revisionBackend } from "../../foldrun-core/src/workspace-revisions.ts";
import { readAll } from "../../foldrun-core/src/blob-types.ts";
import { AUTHORED_ROOT_FILES, blobObjectKey, EMPTY_MANIFEST_ID } from "../../foldrun-core/src/manifest.ts";
import { mirrorBaseFile } from "../../foldrun-core/src/mirror-base.ts";
import { configMatter } from "../../foldrun-core/src/matter.ts";
import { parseNotifyConfig } from "../../foldrun-core/src/notify.ts";
import { db, type Db } from "./db.ts";
import { readTriggerFile } from "./flow-state.ts";
import { readSubscriptionsFile } from "./webhook-subscriptions.ts";
import { readLedgerFile } from "./ledger.ts";
import { readInvitesFile } from "./invites.ts";
import { adminState, workspacePause } from "./admin.ts";
import { cache, cacheEnabled } from "./cache.ts";
import { isRepoLink } from "./repo-links.ts";
import { readPlainAsync } from "../../foldrun-core/src/safe-open.ts";
import { LIBRARY_KINDS, listLibrary } from "../../foldrun-core/src/library.ts";
import type { Pool } from "pg";

// Tables scoped directly by tenant + workspace (project on the repository queues). The metadata query below
// detects additions to this list, even when the server is ahead of this code.
const projectTables = {
  a2a_tasks: ["a2a_tasks", "moves", "active_work", "state = 'admitting'"],
  assistant_conversations: ["assistant_history", "moves"],
  assistant_jobs: ["assistant_jobs", "revoked", "active_work"],
  email_preferences: ["notification_preferences", "stays"],
  extract_jobs: ["extract_jobs", "revoked", "active_work", "finished_at IS NULL"],
  flow_state: ["trigger_state", "moves", "pending_deliveries", "pending IS NOT NULL OR firing IS NOT NULL"],
  ledger: ["billing_history", "stays"],
  queue: ["queue", "revoked", "live_runs"],
  records_routing: ["record_routing", "stays", "unsupported_layout", "state NOT IN ('files', 'database')"],
  organization_repo_outbox: ["organization_repo_outbox", "stays", "active_work"],
  repo_push_jobs: ["repo_push_jobs", "stays", "active_work", "status IN ('queued', 'in_progress')"],
  reservations: ["billing_holds", "stays", "unsettled_charges"],
  restore_requests: ["restore_requests", "stays"],
  revision_journal: ["revision_journal", "moves"],
  run_events: ["run_events", "stays"],
  run_executions: ["run_executions", "stays", "unsettled_charges", "closed_at IS NULL"],
  run_records: ["runs", "moves", "live_runs", "live OR status IN ('queued', 'running', 'awaiting-approval')"],
  run_requests: ["start_claims", "stays", "active_work", "NOT made"],
  service_accounts: ["service_accounts", "moves"],
  session_messages: ["session_messages", "moves"],
  session_turns: ["session_turns", "moves"],
  code_sessions: ["sessions", "moves"],
  session_trust: ["session_trust", "revoked"],
  shared_agents: ["shared_session", "moves", "shared_turns", "busy_run IS NOT NULL OR busy_turn IS NOT NULL"],
  shared_members: ["shared_grants", "revoked"],
  shared_turns: ["shared_turns", "moves", "shared_turns", "ended_at IS NULL"],
  shares: ["public_links", "revoked"],
  step_reuse: ["execution_cache", "revoked"],
  trigger_events: ["trigger_history", "moves"],
  webhook_deliveries: ["notify_history", "moves", "pending_deliveries", "status = 'pending'"],
  webhook_endpoints: ["notify_health", "revoked"],
  webhook_subscription_deliveries: ["subscription_history", "stays", "pending_deliveries", "status = 'pending'"],
  workspace_heads: ["revision_heads", "moves"],
  workspace_ops: ["revision_receipts", "stays"],
} as const satisfies Record<string, readonly [string, MoveDisposition, MoveBlocker?, string?]>;

const separatelyClassified = new Set([
  "workspace_files", "workspace_revisions", "workspace_docs", "workspace_logs", "vault_scopes",
  "run_step_state", "run_outputs", "snapshots", "users", "memberships", "invites", "api_keys", "webhook_subscriptions",
  "project_moves", // Offer receipts are retained by the organizations.
]);

const documentKinds: Record<string, [string, MoveDisposition]> = {
  call: ["captured_calls", "moves"],
  deployed: ["deploy_receipt", "stays"],
  "eval-run": ["eval_history", "moves"],
  "eval-runs": ["eval_history", "moves"],
  "eval-compare": ["eval_history", "moves"],
  "eval-result": ["eval_history", "moves"],
  "eval-history": ["eval_history", "moves"],
  "eval-lock": ["execution_cache", "revoked"],
  grader: ["eval_history", "moves"],
  hook: ["inbound_ids", "reconnect"],
  "hook-delivery": ["trigger_history", "moves"],
  "session-name": ["sessions", "moves"],
};

type Add = (kind: string, disposition: MoveDisposition, count: number, details?: Pick<MoveItem, "names" | "bytes">) => void;
type Block = (code: MoveBlocker, count?: number) => void;
type Query = Pick<Pool, "query">;

async function readInventoryRows(pool: Pool, tenant: string, project: string, fileRunIds: string[], add: Add, block: Block) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await inventorySnapshot(client, tenant, project, fileRunIds, add, block);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function inventorySnapshot(query: Query, tenant: string, project: string, fileRunIds: string[], add: Add, block: Block) {
  const observations: string[][] = [];
  const result = await databaseInventory({
    async query(statement: string, args?: unknown[]) {
      const response = await query.query(statement, args);
      observations.push(response.rows.map((row) => JSON.stringify(row)).sort());
      return response;
    },
  } as Query, tenant, project, fileRunIds, add, block);
  return { ...result, databaseBasis: createHash("sha256").update(JSON.stringify(observations)).digest("hex") };
}

export async function lockedMoveInventory(tx: Db, tenant: string, project: string) {
  // Inventory statements are static SQL with positional parameters. Bind the
  // same parameters through Drizzle on the transaction already holding the fence.
  const query = {
    async query(statement: string, args: unknown[] = []) {
      return tx.execute(drizzleSql.join(statement.split(/(\$\d+)/).map((part) =>
        /^\$\d+$/.test(part) ? drizzleSql.param(args[Number(part.slice(1)) - 1]) : drizzleSql.raw(part)
      )));
    },
  } as Query;
  const { databaseBasis } = await inventorySnapshot(query, tenant, project, [], () => {}, () => {});
  const { rows } = await tx.execute<{ revision_id: string }>(drizzleSql`
    SELECT revision_id FROM workspace_heads WHERE tenant=${tenant} AND workspace=${project} AND scope='workspace'
  `);
  return { databaseBasis, head: rows[0]?.revision_id };
}

const terminal = new Set(["completed", "failed"]);
const active = new Set(["queued", "running", "awaiting-approval"]);
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const optionalDir = async (dir: string) => {
  const stat = await moveStat(dir);
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error("unsupported record directory");
  return fs.readdir(dir);
};
const moveText = async (file: string) => (await readPlainAsync(file, { root: dataRoot(), noParentLinks: true })).toString("utf8");
const countLines = async (file: string) => (await moveText(file)).split("\n").filter((line) => line.trim()).length;

async function databaseInventory(sql: Query, tenant: string, project: string, fileRunIds: string[], add: Add, block: Block) {
  const scope = [tenant, project];
  const query = <R extends Record<string, unknown>>(statement: string) => sql.query<R>(statement, scope);
  const catalog = await sql.query<{ table_name: string }>(`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name IN ('workspace', 'project', 'workspace_id', 'project_id', 'workspaces', 'projects')
  `);
  const tables = new Set(catalog.rows.map((r) => r.table_name));
  block("unclassified_records", [...tables].filter((name) => !Object.hasOwn(projectTables, name) && !separatelyClassified.has(name)).length);
  const { rows: routes } = await query<{ state: string }>(`
    SELECT state FROM records_routing WHERE (tenant=$1 AND workspace=$2) OR (tenant='*' AND workspace='*')
    ORDER BY (tenant=$1) DESC LIMIT 1
  `);
  const routing = routes[0]?.state ?? "files";
  const databaseRecords = routing === "database";
  const counts = Object.entries(projectTables).filter(([table]) =>
    (table !== "run_executions" || tables.has(table))
    && (databaseRecords || (table !== "run_records" && table !== "trigger_events"))
  ).map(([table, rule]) => {
    const [, , blocker, condition = "true"] = rule as readonly [string, MoveDisposition, MoveBlocker?, string?];
    return `SELECT '${table}' AS name, count(*)::int AS count,
      ${blocker ? `(count(*) FILTER (WHERE ${condition}))::int` : "0"} AS blocked
      FROM ${table} WHERE tenant = $1 AND ${(table === "repo_push_jobs" || table === "organization_repo_outbox") ? "project" : "workspace"} = $2`;
  });
  const { rows } = await query<{ name: keyof typeof projectTables; count: number; blocked: number }>(counts.join(" UNION ALL "));
  for (const { name, count, blocked } of rows) {
    const [kind, disposition, blocker] = projectTables[name] as readonly [string, MoveDisposition, MoveBlocker?];
    add(kind, disposition, count);
    if (blocker) block(blocker, blocked);
  }

  const { rows: runSecrets } = databaseRecords ? await query<{ name: string }>(`
    SELECT DISTINCT substring(event->>'text' FROM '^secret ([A-Za-z_][A-Za-z0-9_]*) ← account scope$') AS name
    FROM run_records r
    CROSS JOIN LATERAL jsonb_array_elements(r.record->'steps') AS step
    CROSS JOIN LATERAL jsonb_array_elements(step->'events') AS event
    WHERE r.tenant=$1 AND r.workspace=$2 AND event->>'text' ~ '^secret [A-Za-z_][A-Za-z0-9_]* ← account scope$'
  `) : { rows: [] };
  const result = await query<{ kind: string; count: number }>(`
    SELECT kind, count(*)::int FROM workspace_docs
      WHERE tenant=$1 AND workspace=$2 AND (kind <> 'deployed' OR key='commit') GROUP BY kind
    UNION ALL SELECT kind, count(*)::int FROM workspace_logs WHERE tenant=$1 AND workspace=$2 GROUP BY kind
  `);
  for (const { kind, count } of result.rows) {
    if (kind === "storage-uploads") continue;
    const rule = Object.hasOwn(documentKinds, kind) ? documentKinds[kind] : kind.startsWith("grades:") ? documentKinds.grader : undefined;
    if (rule) add(...rule, count);
    else block("unclassified_records", count);
  }

  const { rows: details } = await query<{ name: string; count: number; bytes: number }>(`
    SELECT 'source_revisions' AS name, count(*)::int, 0 AS bytes FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='workspace'
    UNION ALL SELECT 'state_checkpoints', count(*)::int, 0 FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='state'
    UNION ALL SELECT 'unknown_revision', count(*)::int, 0 FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope NOT IN ('workspace','state')
    UNION ALL SELECT 'run_checkpoints', count(*)::int, 0 FROM run_step_state WHERE tenant=$1 AND workspace=$2
      AND kind IN ('handed-in','base','storage','test-writes','gate-answer','budget-answer')
    UNION ALL SELECT 'captured_calls', count(*)::int, coalesce(sum((data->>'size')::bigint),0)::float8
      FROM run_step_state WHERE tenant=$1 AND workspace=$2 AND kind='call'
    UNION ALL SELECT 'unknown_step_record', count(*)::int, 0 FROM run_step_state WHERE tenant=$1 AND workspace=$2
      AND kind NOT IN ('handed-in','base','storage','test-writes','call','gate-answer','budget-answer')
    UNION ALL SELECT 'unknown_run_status', count(*)::int, 0 FROM run_records WHERE tenant=$1 AND workspace=$2
      AND ${databaseRecords} AND status NOT IN ('queued','running','awaiting-approval','completed','failed')
    UNION ALL SELECT 'run_artifacts', coalesce(sum(files),0)::int, coalesce(sum(bytes),0)::float8 FROM run_outputs WHERE tenant=$1 AND workspace=$2
    UNION ALL SELECT 'held_run_inputs', count(*)::int, coalesce(sum(size),0)::float8
      FROM workspace_files WHERE tenant=$1 AND workspace=$2 AND starts_with(path,'.foldrun/run-inputs/')
    UNION ALL SELECT 'snapshots', count(*)::int, coalesce(sum(compressed_bytes),0)::float8 FROM snapshots WHERE tenant=$1 AND workspace=$2
    UNION ALL SELECT 'session_bindings', count(*)::int, 0 FROM code_sessions WHERE tenant=$1 AND workspace=$2 AND client IS NOT NULL
    UNION ALL SELECT 'message_claims', count(*)::int, 0 FROM session_messages WHERE tenant=$1 AND workspace=$2 AND claim_token IS NOT NULL
    UNION ALL SELECT 'organization_keys', count(*)::int, 0 FROM api_keys WHERE tenant=$1 AND workspaces IS NULL AND a2a IS NULL AND scope IS NULL
      AND revoked_at IS NULL AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AND $2<>''
    UNION ALL SELECT 'organization_connections', count(*)::int, 0 FROM oauth_connections WHERE tenant=$1 AND split_part(key,'/',1)='@account' AND $2<>''
    UNION ALL SELECT 'organization_repos', count(*)::int, 0 FROM organization_repos WHERE tenant=$1 AND $2<>''
    UNION ALL SELECT 'org_repo_connections', count(*)::int, 0 FROM repo_connections WHERE tenant=$1 AND $2<>''
    UNION ALL SELECT 'gitlab_repo_hooks', count(*)::int, 0 FROM gitlab_repo_hooks WHERE tenant=$1 AND $2<>''
    UNION ALL SELECT 'org_repo_deliveries', count(*)::int, 0 FROM repo_deliveries WHERE tenant=$1 AND $2<>''
    UNION ALL SELECT 'login_sessions', count(*)::int, 0 FROM sessions WHERE tenant=$1 AND revoked_at IS NULL AND expires_at>now() AND $2<>''
    UNION ALL SELECT 'organization_backups', count(*)::int, 0 FROM backups WHERE accounts ? $1 AND $2<>''
    UNION ALL SELECT 'upload_tickets', count(*)::int, 0 FROM workspace_docs d
      CROSS JOIN LATERAL jsonb_each(d.data) AS ticket WHERE tenant=$1 AND workspace=$2 AND ${databaseRecords} AND kind='storage-uploads'
      AND ticket.value->>'consumed' IS DISTINCT FROM 'true' AND (ticket.value->>'expiresAt')::float8 > extract(epoch from now())*1000
    UNION ALL SELECT 'oauth_connections', count(*)::int, 0 FROM oauth_connections WHERE tenant=$1 AND split_part(key,'/',1)=$2
    UNION ALL SELECT 'member_grants', count(*)::int, 0 FROM (
      SELECT 1 FROM users WHERE tenant=$1 AND workspaces ? $2
      UNION ALL SELECT 1 FROM memberships WHERE tenant=$1 AND workspaces ? $2
    ) grants
    UNION ALL SELECT 'scoped_invites', count(*)::int, 0 FROM invites WHERE tenant=$1 AND workspaces ? $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now()
    UNION ALL SELECT 'subscription_filters', count(*)::int, 0 FROM webhook_subscriptions WHERE tenant=$1 AND workspaces ? $2
    UNION ALL SELECT 'avatar', count(*)::int, 0 FROM platform_marks WHERE tenant=$1 AND kind='avatar' AND key='workspace-' || $2 AND data->>'deleted' IS DISTINCT FROM 'true'
    UNION ALL SELECT 'unsettled_marks', count(*)::int, 0 FROM platform_marks WHERE tenant=$1 AND kind='unsettled' AND data->>'workspace'=$2
    UNION ALL SELECT 'audit_history', count(*)::int, 0 FROM audit_log WHERE tenant=$1 AND (detail->>'workspace'=$2 OR detail->>'project'=$2)
  `);
  for (const { name, count, bytes } of details) {
    if (name.startsWith("unknown_")) block("unclassified_records", count);
    else if (name.startsWith("unsettled_")) block("unsettled_charges", count);
    else if (name === "oauth_connections") add(name, "reconnect", count);
    else if (["upload_tickets", "member_grants", "scoped_invites", "subscription_filters", "session_bindings", "message_claims"].includes(name)) add(name, "revoked", count);
    else if (["audit_history", "login_sessions", "organization_backups", "organization_keys", "organization_connections", "organization_repos", "org_repo_connections", "org_repo_deliveries", "gitlab_repo_hooks"].includes(name)) add(name, "stays", count);
    else add(name, "moves", count, bytes ? { bytes } : undefined);
  }

  const usage = databaseRecords ? await query<{ count: number; unsettled: number }>(`
    SELECT count(*)::int AS count, count(*) FILTER (WHERE m.settled_key IS NULL)::int AS unsettled
    FROM model_usage m WHERE m.tenant=$1 AND EXISTS (
      SELECT 1 FROM run_records r WHERE r.tenant=m.tenant AND r.workspace=$2 AND r.run_id=m.run_id)
  `) : await sql.query<{ count: number; unsettled: number }>(`
    SELECT count(*)::int AS count, count(*) FILTER (WHERE settled_key IS NULL)::int AS unsettled
    FROM model_usage WHERE tenant=$1 AND run_id=ANY($2::text[])
  `, [tenant, fileRunIds]);
  add("model_usage", "stays", usage.rows[0]!.count);
  block("unsettled_charges", usage.rows[0]!.unsettled);

  const keys = await query<{ label: string; prefix: string; a2a: boolean; shared: boolean }>(`
    SELECT label, prefix, a2a->>'workspace'=$2 AS a2a, jsonb_array_length(workspaces)>1 AS shared
    FROM api_keys WHERE tenant=$1 AND revoked_at IS NULL AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at>now())
      AND (workspaces ? $2 OR a2a->>'workspace'=$2 OR scope->>'workspace'=$2)
    ORDER BY prefix
  `);
  for (const k of keys.rows) {
    add(k.a2a ? "a2a_keys" : k.shared ? "api_key_grants" : "api_keys", "revoked", 1,
      { names: [k.label ? `${k.label} (${k.prefix})` : k.prefix] });
  }

  const { rows: skillRows } = await sql.query<Pick<RevisionSummary, "id" | "message" | "restoredFrom">>(`
    SELECT id, CASE WHEN starts_with(message,$3) THEN message ELSE '' END AS message, restored_from AS "restoredFrom"
    FROM workspace_revisions WHERE tenant=$1 AND workspace=$2 AND scope='workspace' ORDER BY seq DESC
  `, [tenant, project, SKILL_HISTORY_PREFIX]);
  const skills = skillPublicationCounts(skillRows);
  add("skill_publications", "moves", skills.skills);
  add("skill_versions", "moves", skills.versions);

  const { rows: manifests } = await query<{ ref: string }>(`
    SELECT authored AS ref FROM workspace_revisions WHERE tenant=$1 AND workspace=$2
    UNION SELECT state FROM workspace_revisions WHERE tenant=$1 AND workspace=$2
    UNION SELECT manifest FROM run_outputs WHERE tenant=$1 AND workspace=$2
    UNION SELECT ref FROM blob_pins p WHERE tenant=$1 AND kind='manifest' AND (expires_at IS NULL OR expires_at>now()) AND
      ((holder_kind='revision' AND EXISTS (SELECT 1 FROM workspace_revisions r WHERE r.tenant=$1 AND r.workspace=$2 AND r.id=p.holder_id))
       OR (holder_kind='run' AND EXISTS (SELECT 1 FROM run_records r WHERE r.tenant=$1 AND r.workspace=$2
          AND (p.holder_id=r.run_id OR split_part(p.holder_id,':',2)=r.run_id))))
  `);
  const { rows: vault } = await query<{ name: string | null; project: boolean; stored: StoredSecret | null; connected: boolean; granted: boolean }>(`
    SELECT v.key AS name, s.workspace=$2 AS project, CASE WHEN s.workspace=$2 THEN v.value END AS stored,
      EXISTS (SELECT 1 FROM oauth_connections c WHERE c.tenant=$1 AND c.key=$2 || '/' || v.key) AS connected,
      v.value->'workspaces' ? $2 AS granted
    FROM vault_scopes s LEFT JOIN LATERAL jsonb_each(s.records) v
      ON s.workspace=$2 OR v.value->'workspaces' IS NULL
      OR (jsonb_typeof(v.value->'workspaces')='array' AND v.value->'workspaces' ? $2)
    WHERE s.tenant=$1 AND s.workspace IN ('', $2)
  `);
  const storage = await query<{ count: number; objects: number; bytes: number; logical_bytes: number }>(`
    SELECT coalesce(sum(paths),0)::int AS count, count(*)::int AS objects, coalesce(sum(size),0)::float8 AS bytes,
      coalesce(sum(logical_size),0)::float8 AS logical_bytes
    FROM (SELECT sha, max(size) size, count(*) paths, sum(size) logical_size FROM workspace_files WHERE tenant=$1 AND workspace=$2 GROUP BY sha) blobs
  `);
  return { vault, runSecrets: runSecrets.map(({ name }) => name), artifactBytes: details.filter(({ name }) => name === "run_artifacts" || name === "captured_calls").reduce((n, row) => n + row.bytes, 0), manifests: manifests.map(({ ref }) => ref), storage: storage.rows[0]!, routing };
}

export async function inventoryProjectMove(tenant: string, project: string): Promise<(MoveInventory & { storageBytes: number | null; meteredBytes: number | null; databaseBasis?: string }) | null> {
  const items = new Map<string, MoveItem>();
  const blockers = new Map<MoveBlocker, number>();
  const add: Add = (kind, disposition, count, details) => {
    if (!count) return;
    const key = `${kind}/${disposition}`;
    const item = items.get(key) ?? { kind, disposition, count: 0 };
    item.count = (item.count ?? 0) + count;
    if (details?.bytes !== undefined) item.bytes = (item.bytes ?? 0) + details.bytes;
    if (details?.names) item.names = [...new Set([...(item.names ?? []), ...details.names])].slice(0, 40);
    items.set(key, item);
  };
  // A run can occur in both the queue and run records, or a shared turn can
  // also own the busy pointer. Counts are observations, not distinct jobs.
  const block: Block = (code, count = 1) => {
    if (count) blockers.set(code, Math.max(count, blockers.get(code) ?? 0));
  };
  const tree = await moveProjectTree(tenant, project);
  if (tree.unsupported) block("unsupported_layout");
  const pool = db();
  const backend = revisionBackend();
  const heads = backend ? await headsOf(backend, { tenant, workspace: project }) : null;
  const hasHead = !!heads?.workspace;
  if (!tree.found && !tree.unsupported && !hasHead) return null;
  const fileRunIds = !tree.unsupported ? [...tree.files.keys()]
    .filter((file) => moveFileKind(file) === "runs").map((file) => path.basename(file, ".json")) : [];
  const pg = pool ? await readInventoryRows(pool, tenant, project, fileRunIds, add, block) : null;
  if (pg && pg.routing !== "files" && pg.routing !== "database") block("unsupported_layout");
  const databaseRuns = pg?.routing === "database";
  let bytes = pg?.artifactBytes ?? 0;
  const referenced = new Set(pg?.runSecrets ?? []);
  const references = new Set<string>();
  let dynamicSecrets = 0;

  // Durable heads can be ahead of or absent from this pod's mirror. Use
  // their metadata for authored files and state and inspect other disk roots.
  const manifests = backend && heads && hasHead ? await manifestsAt(backend, tenant, heads) : null;
  const manifestRefs = pg?.manifests.filter((id) => id !== EMPTY_MANIFEST_ID) ?? [];
  if (manifestRefs.length) {
    add("revision_manifests", "moves", manifestRefs.length);
    if (!backend) block("inventory_unavailable");
    else {
      const objects = new Map<string, number>();
      for (let i = 0; i < manifestRefs.length; i += 8) {
        const batch = await Promise.all(manifestRefs.slice(i, i + 8).map((id) => loadManifest(backend, tenant, id)));
        for (const manifest of batch) {
          for (const entry of Object.values(manifest.files)) objects.set(entry.sha, entry.size);
        }
      }
      add("revision_blobs", "moves", objects.size, { bytes: [...objects.values()].reduce((sum, size) => sum + size, 0) });
    }
  }
  const source = manifests ? new Map(
    [...Object.entries(manifests.authored.files), ...Object.entries(manifests.state.files)]
      .map(([file, entry]) => [file, entry.size])
  ) : tree.files;
  if (manifests) {
    const baseFile = mirrorBaseFile(tenant, project);
    const mirroredFiles = object(baseFile ? object(await moveJson(baseFile)).files : null);
    for (const [file, size] of tree.files) {
      if (["source", "state", "memory", "assets"].includes(moveFileKind(file) ?? "")
          && !source.has(file) && !Object.hasOwn(mirroredFiles, file)) {
        // A mirror path absent from the head was deleted. Local additions can
        // still be waiting for the revision journal to publish them.
        source.set(file, size);
      }
    }
  }
  const authoredKinds = new Set(["source", "state", "memory", "assets"]);
  for (const [file, size] of source) {
    const kind = moveFileKind(file);
    if (kind && authoredKinds.has(kind)) {
      add(kind, "moves", 1, { bytes: size });
      bytes += size;
      if (/(?:^|\/)skills\/(?:[^/]+\/SKILL\.md|[^/]+\.md)$/.test(file)) add("skills", "moves", 1);
    }
  }

  if (tree.dir && !tree.unsupported) {
    if (!items.has("deploy_receipt/stays")) {
      const receipt = await moveJson(path.join(path.dirname(tree.dir), `.${project}.deployed`)).catch((err) => {
        if (err instanceof SyntaxError) return null;
        throw err;
      });
      if (typeof object(receipt).commit === "string") add("deploy_receipt", "stays", 1);
    }
    for (const [file, size] of tree.files) {
      const kind = moveFileKind(file);
      if (!kind) { block("unclassified_records"); continue; }
      if (authoredKinds.has(kind) || kind === "vault" || kind === "storage_mirror") continue;
      const full = path.join(tree.dir, file);
      if (kind === "runs") {
        if (!databaseRuns) {
          const run = object(await moveJson(full));
          const steps = Array.isArray(run.steps) ? run.steps : [];
          for (const step of steps.map(object)) {
            for (const event of Array.isArray(step.events) ? step.events.map(object) : []) {
              const match = typeof event.text === "string" ? /^secret ([A-Za-z_][A-Za-z0-9_]*) ← account scope$/.exec(event.text) : null;
              if (match) referenced.add(match[1]!);
            }
          }
          const status = typeof run.status === "string" ? run.status : "";
          if (active.has(status)) block("live_runs", (blockers.get("live_runs") ?? 0) + 1);
          else if (!terminal.has(status)) block("unclassified_records");
          add(kind, "moves", 1, { bytes: size });
          bytes += size;
        }
      } else if (kind === "trigger_history") {
        if (!databaseRuns || file !== "trigger-log.jsonl") add(kind, "moves", await countLines(full));
      } else if (kind === "inbound_ids") {
        add(kind, "reconnect", Object.keys(object(await moveJson(full))).length);
      } else if (kind === "repo_link") {
        const link = await moveJson(full);
        if (isRepoLink(link)) add(kind, "reconnect", 1, { names: [`${link.provider}: ${link.repo} (${link.branch})`] });
        else block("unclassified_records");
      } else {
        const disposition = kind === "imported_record_archives" ? "stays"
          : kind === "execution_cache" ? "revoked" : "moves";
        add(kind, disposition, 1, { bytes: size });
        if (disposition === "moves") bytes += size;
      }
    }
  }

  const projectConfigFile = AUTHORED_ROOT_FILES.find((file) => source.has(file));
  let notify: unknown;
  for (const file of moveDefinitions(source.keys())) {
    const entry = manifests?.authored.files[file];
    const text = entry && backend
      ? (await readAll(backend.blobs, blobObjectKey(tenant, entry.sha))).toString("utf8")
      : tree.dir ? await moveText(path.join(tree.dir, file)) : "";
    const declaration = moveDeclaration(text);
    for (const name of declaration.secrets) referenced.add(name);
    for (const name of declaration.references) references.add(name);
    dynamicSecrets += declaration.dynamicSecrets;
    if (file === projectConfigFile) notify = declaration.data.notify;
    if (!file.startsWith("flows/")) continue;
    const { data } = declaration;
    if (data.schedule || data.trigger === "schedule" || data.trigger === "once") add("schedules", "moves", 1);
    if (["webhook", "email", "event", "websocket"].includes(String(data.trigger))) {
      add("trigger_definitions", "moves", 1);
      add(data.trigger === "email" ? "email_callbacks" : "inbound_endpoints", "reconnect", 1);
    }
    if (isA2aPublished(parseA2aPublish(data.a2a))) add("a2a_publications", "revoked", 1);
  }
  if (notify == null && !tree.unsupported) {
    for (const file of AUTHORED_ROOT_FILES) {
      const full = path.join(tree.root, file);
      const stat = await moveStat(full);
      if (!stat) continue;
      if (stat.isFile()) {
        const text = await moveText(full);
        try {
          notify = configMatter(text).data.notify;
        } catch {
          // Like readAgentsMd, an invalid configuration supplies no settings.
        }
      }
      break;
    }
  }
  if (parseNotifyConfig(notify)) add("notify_config", "reconnect", 1);

  add("dynamic_secret_references", "reconnect", dynamicSecrets);
  if (!tree.unsupported) {
    const library = path.join(tree.root, "library");
    const shelf = await moveStat(library);
    if (shelf && !shelf.isDirectory()) block("unsupported_layout");
    else if (shelf) {
      for (const kind of LIBRARY_KINDS) {
        const folder = await moveStat(path.join(library, kind));
        if (!folder) continue;
        if (!folder.isDirectory()) { block("unsupported_layout"); continue; }
        const entries = listLibrary(tenant, kind);
        for (const entry of entries) {
          if (references.has(entry.name)) add("inherited_library", "reconnect", 1, { names: [entry.name] });
        }
        if (kind === "memory") add("organization_memory", "stays", entries.length);
        if (kind === "skills") add("organization_skill_publications", "stays", entries.length);
      }
    }
  }

  const stored = new Map<string, number>();
  let fileStorage: Awaited<ReturnType<typeof moveFileStorage>> = { files: [], tickets: 0 };
  if (!databaseRuns && !tree.unsupported) {
    try {
      fileStorage = await moveFileStorage(tenant, project);
    } catch {
      block("inventory_unavailable");
    }
  }
  for (const file of fileStorage.files) stored.set(file.sha, file.size);
  const held = fileStorage.files.filter((file) => file.path.startsWith(".foldrun/run-inputs/"));
  add("held_run_inputs", "moves", held.length, { bytes: held.reduce((n, file) => n + file.size, 0) });
  const storageBytes = pg && databaseRuns ? pg.storage.bytes : [...stored.values()].reduce((a, b) => a + b, 0);
  add("storage_paths", "moves", databaseRuns ? pg!.storage.count : fileStorage.files.length);
  add("storage_objects", "moves", databaseRuns ? pg!.storage.objects : stored.size, { bytes: storageBytes });
  add("upload_tickets", "revoked", fileStorage.tickets);
  bytes += databaseRuns ? pg!.storage.logical_bytes : fileStorage.files.reduce((sum, file) => sum + file.size, 0);

  const own = new Map<string, boolean>();
  const inherited = new Map<string, boolean>();
  // The left join preserves a row for an empty scope. With no row yet,
  // the vault would import its file on first use.
  const projectRows = pg && vaultStoreServing(tenant, project) ? pg.vault.filter((row) => row.project) : [];
  const accountRows = pg && vaultStoreServing(tenant) ? pg.vault.filter((row) => !row.project) : [];
  const projectVault = !projectRows.length && !tree.unsupported && tree.dir && tree.files.has("secrets.json") ? object(await moveJson(path.join(tree.dir, "secrets.json"))) : {};
  const accountVault = accountRows.length || tree.unsupported ? {} : object(await moveJson(path.join(tree.root, "secrets.json")));
  for (const [name, record] of Object.entries(projectVault)) {
    if (!record || typeof record !== "object") continue;
    own.set(name, isStoredProjectOAuth(tenant, project, name, record as StoredSecret));
  }
  for (const [name, record] of Object.entries(accountVault)) {
    const scope = object(record).workspaces;
    if (scope === undefined || (Array.isArray(scope) && scope.includes(project))) inherited.set(name, Array.isArray(scope));
  }
  for (const row of projectRows) if (row.name !== null && row.stored) own.set(row.name, row.connected || isStoredProjectOAuth(tenant, project, row.name, row.stored));
  for (const row of accountRows) if (row.name !== null) inherited.set(row.name, row.granted);
  for (const [name, reconnect] of own) add("vault_secrets", reconnect ? "reconnect" : "moves", 1, { names: [name] });
  for (const [name, granted] of inherited) {
    if (granted) add("secret_grants", "revoked", 1, { names: [name] });
    if (referenced.has(name) && !own.has(name)) add("inherited_secrets", "stays", 1, { names: [name] });
  }
  for (const name of referenced) {
    if (!own.has(name) && !inherited.has(name)) add("unresolved_secrets", "reconnect", 1, { names: [name] });
  }

  if (!tree.unsupported) {
    await filePlatformInventory(tenant, project, tree.root, add, block, !pool);
    const pause = workspacePause(await adminState(tenant), project);
    add("pause_state", "moves", pause ? 1 : 0);
    const socket = cacheEnabled() ? cache() : null;
    const clients = socket ? await socket.hkeys(`socket-trigger:state:${tenant}`)
      : Object.keys(object(await moveJson(path.join(dataRoot(), "socket-triggers", `${encodeURIComponent(tenant)}.json`))));
    add("socket_clients", "reconnect", clients.filter((key) => key.startsWith(project + "\t")).length);
  }
  for (const rule of [
    ["organization_memory", "stays"], ["organization_keys", "stays"], ["organization_connections", "stays"],
    ["login_sessions", "stays"], ["organization_backups", "stays"], ["organization_skill_publications", "stays"],
  ] as const) {
    const key = rule.join("/");
    if (!items.has(key)) items.set(key, { kind: rule[0], disposition: rule[1], count: null });
  }

  const complete = !blockers.has("unsupported_layout") && !blockers.has("unclassified_records") && !blockers.has("inventory_unavailable");
  return {
    databaseBasis: pg?.databaseBasis,
    impact: [...items.values()].sort((a, b) => a.kind.localeCompare(b.kind)),
    blockers: [...blockers].map(([code, count]) => ({ code, count })),
    meteredBytes: complete ? bytes : null,
    storageBytes: complete ? bytes + (items.get("snapshots/moves")?.bytes ?? 0) : null,
  };
}

async function filePlatformInventory(tenant: string, project: string, root: string, add: Add, block: Block, filesOnly: boolean) {
  const unsettled = path.join(root, "unsettled");
  let marks = 0;
  for (const name of await optionalDir(unsettled)) {
    if (name.endsWith(".json") && object(await moveJson(path.join(unsettled, name))).workspace === project) marks++;
  }
  block("unsettled_charges", marks);

  if (!filesOnly) return;
  const fileDeliveries = object(await moveJson(path.join(dataRoot(), ".webhook-deliveries", tenant + ".json")));
  const deliveries = Object.values(object(fileDeliveries.deliveries)).map(object).filter((row) => row.workspace === project);
  block("pending_deliveries", deliveries.filter((row) => row.status === "pending").length);
  add("notify_history", "moves", deliveries.length);

  const subscriptions = readSubscriptionsFile(tenant);
  const subscriptionDeliveries = Object.values(subscriptions.deliveries).map(object).filter((row) => row.workspace === project);
  block("pending_deliveries", subscriptionDeliveries.filter((row) => row.status === "pending").length);

  const prefix = `${tenant}/${project}/`;
  const triggers = readTriggerFile();
  const pending = Object.keys(triggers.pending ?? {}).filter((key) => key.startsWith(prefix));
  block("pending_deliveries", pending.length);
  const schedule = object(await moveJson(path.join(dataRoot(), "schedule.json")));
  const cursors = new Set([schedule.lastFired, schedule.watches, triggers.pending, triggers.lastRun, triggers.quarantined]
    .flatMap((state) => Object.keys(object(state))).filter((key) => key.startsWith(prefix)));
  add("trigger_state", "moves", cursors.size);

  // These file stores exist on installs that have no corresponding table.
  const readArray = (data: unknown) => {
    if (data === null) return [];
    if (!Array.isArray(data)) { block("unclassified_records"); return []; }
    return data.map(object);
  };
  const taskFile = await moveJson(path.join(dataRoot(), ".a2a-tasks", tenant + ".json"));
  const [keys, shares, snapshots, users, serviceAccounts, holds] = (await Promise.all([
    moveJson(path.join(dataRoot(), "keys.json")),
    moveJson(path.join(dataRoot(), "shares.json")),
    moveJson(path.join(root, "snapshots.json")),
    JSON.parse(memberFileContents("users", file => readPlainText(file, { root: dataRoot(), noParentLinks: true }))),
    moveJson(path.join(dataRoot(), "service-accounts.json")),
    moveJson(path.join(root, "reservations.json")),
  ])).map(readArray);
  const projectHolds = holds.filter((row) => row.workspace === project).length;
  add("billing_holds", "stays", projectHolds);
  block("unsettled_charges", projectHolds);

  const tasks = readArray(taskFile === null ? null : object(taskFile).tasks).filter((row) => row.workspace === project);
  add("a2a_tasks", "moves", tasks.length);
  block("active_work", tasks.filter((row) => row.state === "admitting").length);
  const extracts = await projectJobFiles(path.join(root, "extract", "jobs"), tenant, project);
  add("extract_jobs", "revoked", extracts.length);
  block("active_work", extracts.filter((row) => row.finishedAt == null).length);
  const assistants = await Promise.all(["pending", "claimed"].map((state) =>
    projectJobFiles(path.join(dataRoot(), ".assistant-queue", state), tenant, project)));
  const assistantCount = assistants.flat().length;
  add("assistant_jobs", "revoked", assistantCount);
  block("active_work", assistantCount);
  const hasProject = (scope: unknown) => Array.isArray(scope) && scope.includes(project);
  for (const key of keys) {
    if (key.tenant !== tenant || key.revokedAt || key.deletedAt || (typeof key.expiresAt === "string" && Date.parse(key.expiresAt) <= Date.now())) continue;
    const a2a = object(key.a2a).workspace === project;
    if (a2a || object(key.scope).workspace === project || hasProject(key.workspaces)) {
      const prefix = typeof key.prefix === "string" ? key.prefix : "";
      const label = typeof key.label === "string" && key.label ? `${key.label} (${prefix})` : prefix;
      add(a2a ? "a2a_keys" : Array.isArray(key.workspaces) && key.workspaces.length > 1 ? "api_key_grants" : "api_keys",
        "revoked", 1, label ? { names: [label] } : undefined);
    } else if (!key.workspaces && !key.a2a && !key.scope) add("organization_keys", "stays", 1);
  }
  add("service_accounts", "moves", serviceAccounts.filter((row) => row.tenant === tenant && row.workspace === project).length);
  add("public_links", "revoked", shares.filter((row) => row.tenant === tenant && row.workspace === project).length);
  const projectSnapshots = snapshots.filter((row) => row.workspace === project);
  add("snapshots", "moves", projectSnapshots.length, {
    bytes: projectSnapshots.reduce((sum, row) => sum + (typeof row.compressedBytes === "number" ? row.compressedBytes : 0), 0),
  });
  const memberships = users.flatMap((user) => [user, ...(Array.isArray(user.also) ? user.also.map(object) : [])]);
  add("member_grants", "revoked", memberships.filter((m) => m.tenant === tenant && hasProject(m.workspaces)).length);
  add("scoped_invites", "revoked", readInvitesFile().filter((row) => row.tenant === tenant && hasProject(row.workspaces)
    && !row.usedAt && !row.revokedAt && Date.parse(row.expiresAt) > Date.now()).length);
  add("billing_history", "stays", readLedgerFile(tenant).filter((entry) => entry.workspace === project).length);
  add("subscription_history", "stays", subscriptionDeliveries.length);
  add("subscription_filters", "revoked", Object.values(subscriptions.subscriptions).filter((row) => hasProject(row.workspaces)).length);
  const queue = (await Promise.all(["pending", "claimed"].map((state) =>
    projectJobFiles(path.join(dataRoot(), "queue", state), tenant, project)))).flat().length;
  add("queue", "revoked", queue);
  block("live_runs", queue);

  const local = path.join(dataRoot(), ".revisions", tenant, project);
  for (const [dir, kind] of [[local, "source_revisions"], [path.join(local, "state-head"), "state_checkpoints"]] as const) {
    add(kind, "moves", (await optionalDir(path.join(dir, "revs"))).filter((file) => /^\d{10}\.json$/.test(file)).length);
    add("revision_receipts", "stays", (await optionalDir(path.join(dir, "ops"))).filter((file) => file.endsWith(".json")).length);
  }
  add("revision_journal", "moves", (await optionalDir(path.join(dataRoot(), ".revision-journal", tenant, project)))
    .filter((file) => file.endsWith(".json")).length);
  const revisions = path.join(root, ".history", project);
  const historyFiles = (await optionalDir(revisions)).filter((file) => file.endsWith(".json") && !file.startsWith("."));
  add("source_revisions", "moves", historyFiles.length);
  const versions = historyFiles.sort().reverse();
  const history = [];
  for (const file of versions) {
    const record = object(await moveJson(path.join(revisions, file)));
    if (typeof record.id !== "string" || typeof record.message !== "string") {
      block("unclassified_records");
      continue;
    }
    history.push({
      id: record.id, message: record.message,
      ...(typeof record.restoredFrom === "string" ? { restoredFrom: record.restoredFrom } : {}),
    });
  }
  const skills = skillPublicationCounts(history);
  add("skill_publications", "moves", skills.skills);
  add("skill_versions", "moves", skills.versions);
  add("revision_manifests", "moves", (await optionalDir(path.join(revisions, "trees"))).filter((file) => file.endsWith(".json")).length);
  const connections = object(await moveJson(path.join(root, "oauth-connections.json")));
  add("oauth_connections", "reconnect", Object.keys(connections).filter((key) => key.startsWith(project + "/")).length);
  add("organization_connections", "stays", Object.keys(connections).filter((key) => key.startsWith("@account/")).length);
  const avatars = await optionalDir(path.join(root, "avatars"));
  add("avatar", "moves", avatars.some((file) => path.parse(file).name === "workspace-" + project) ? 1 : 0);
}

async function projectJobFiles(dir: string, tenant: string, project: string) {
  const jobs = [];
  for (const name of await optionalDir(dir)) {
    if (!name.endsWith(".json")) continue;
    const row = object(await moveJson(path.join(dir, name)));
    if (row.tenant === tenant && row.workspace === project) jobs.push(row);
  }
  return jobs;
}

/** Storage input for the existing metering seam, without a usage report or
 * a run-index rebuild. The file index includes held inputs and expired files
 * which still occupy the store. */
export async function moveTargetStorage(tenant: string, projects: Iterable<string>) {
  const pool = db();
  let indexed = new Map<string, number>();
  let outputs = 0;
  let routes = new Map<string, string>();
  let defaultRoute = "files";
  if (pool) {
    const { rows } = await pool.query<{ workspace: string; bytes: number }>(
      "SELECT workspace, sum(size)::float8 bytes FROM workspace_files WHERE tenant=$1 GROUP BY workspace", [tenant]);
    indexed = new Map(rows.map((row) => [row.workspace, row.bytes]));
    const routing = await pool.query<{ tenant: string; workspace: string; state: string }>(`
      SELECT tenant, workspace, state FROM records_routing WHERE tenant=$1 OR (tenant='*' AND workspace='*')
    `, [tenant]);
    routes = new Map(routing.rows.filter((row) => row.tenant === tenant).map((row) => [row.workspace, row.state]));
    defaultRoute = routing.rows.find((row) => row.tenant === "*" && row.workspace === "*")?.state ?? "files";
    outputs = (await pool.query<{ bytes: number }>(
      "SELECT coalesce(sum(bytes),0)::float8 bytes FROM run_outputs WHERE tenant=$1", [tenant])).rows[0]!.bytes;
  }
  let total = outputs;
  const backend = revisionBackend();
  for (const project of projects) {
    const tree = await moveProjectTree(tenant, project);
    if (tree.unsupported) return null;
    const files = tree.files;
    if (backend) {
      try {
        const heads = await headsOf(backend, { tenant, workspace: project });
        if (heads.workspace || heads.state) {
          const manifests = await manifestsAt(backend, tenant, heads);
          for (const [file, entry] of Object.entries({ ...manifests.authored.files, ...manifests.state.files })) files.set(file, entry.size);
        }
      } catch {
        return null;
      }
    }
    for (const [file, size] of files) if (moveFileKind(file) !== "storage_mirror") total += size;
    const route = routes.get(project) ?? defaultRoute;
    if (route === "database") total += indexed.get(project) ?? 0;
    else if (route === "files") {
      try {
        const storage = await moveFileStorage(tenant, project);
        total += storage.files.reduce((sum, file) => sum + file.size, 0);
      } catch {
        return null;
      }
    } else return null;
  }
  return total;
}

export async function moveSourceExists(tenant: string, project: string) {
  const tree = await moveProjectTree(tenant, project, true);
  if (tree.found || tree.unsupported) return true;
  const backend = revisionBackend();
  if (backend) return !!(await headsOf(backend, { tenant, workspace: project })).workspace;
  return false;
}


// Prefer the authored history when making an offer. An offer made before the
// first publish can still identify the project by its original directory.
export async function projectMoveIdentity(tenant: string, project: string, offeredInstance?: string) {
  const tree = await moveProjectTree(tenant, project, true);
  if (tree.unsupported) return { instance: "unsupported", head: null };
  const stat = tree.dir && await moveStat(tree.dir);
  const directoryInstance = stat ? JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs]) : null;
  const pool = db();
  if (pool) {
    const { rows } = await pool.query<{ id: string; revision_id: string }>(
      `SELECT r.id, h.revision_id FROM workspace_heads h
       JOIN LATERAL (SELECT id FROM workspace_revisions WHERE tenant = h.tenant AND workspace = h.workspace
         AND scope = h.scope ORDER BY seq LIMIT 1) r ON true
       WHERE h.tenant = $1 AND h.workspace = $2 AND h.scope = 'workspace'`, [tenant, project],
    );
    if (rows[0]) {
      const instance = directoryInstance && directoryInstance === offeredInstance ? directoryInstance : rows[0].id;
      return { instance, head: rows[0].revision_id };
    }
  }
  return directoryInstance ? { instance: directoryInstance, head: null } : null;
}
