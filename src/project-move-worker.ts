import { setting } from "./settings.ts";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { BlobNotFound, bufferSource, readAll, type BlobStore, type BlobSweeper } from "../../foldrun-core/src/blob-types.ts";
import { blobStore } from "../../foldrun-core/src/blob-store.ts";
import { blobObjectKey, EMPTY_MANIFEST_ID, manifestObjectKey, parseManifest, sha256Hex } from "../../foldrun-core/src/manifest.ts";
import { mirrorOn, readMirrorBase } from "../../foldrun-core/src/mirror-base.ts";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { readPlainAsync } from "../../foldrun-core/src/safe-open.ts";
import path from "node:path";
import { readAvatar, sniffImage } from "./avatars.ts";
import { moveFileKind, moveProjectTree, type MoveInventory } from "../../foldrun-core/src/project-move-inventory.ts";
import { retargetSecretWorkspaces, rewrapProjectVault, vaultStoreServing, type StoredSecret } from "../../foldrun-core/src/secrets.ts";
import { moveSkillIds } from "../../foldrun-core/src/api-skills.ts";
import { blobKey } from "../../foldrun-core/src/storage.ts";
import { flushRevisions, revisionBackend, syncFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";
import { retargetKeyWorkspacesDb, revokeApiKeyDb } from "./api-keys-db.ts";
import { setPaused } from "./admin.ts";
import { pgBlobPins } from "./blob-pins.ts";
import { db, ormRequired, withNamedLock, type Db } from "./db.ts";
import { lockMoveEndpoints } from "./project-move-fence.ts";
import { readMove, saveMove, type MoveExecution, type MoveOffer } from "./project-move-offers.ts";
import { rememberMoveCutover } from "./project-move-restore.ts";
import { auditLog, projectMoves } from "./schema.ts";

type Manifest = NonNullable<MoveExecution["manifest"]>;
type ObjectRef = Manifest["objects"][number];
const RETENTION = 7 * 86_400_000;
const MAX_OBJECT_BYTES = 128 * 2 ** 20;
const MAX_OBJECTS = 10_000;

const moveTables = [
  "workspace_heads", "workspace_revisions", "workspace_files", "service_accounts", "flow_state",
  "run_records", "run_events", "run_step_state", "run_outputs", "snapshots", "trigger_events",
  "code_sessions", "session_messages", "session_turns", "shared_agents", "shared_turns",
  "a2a_tasks", "webhook_deliveries", "assistant_conversations", "workspace_logs",
] as const;
const discardTables = [
  "workspace_ops", "step_reuse", "webhook_endpoints", "shares", "session_trust", "shared_members",
  "assistant_jobs", "extract_jobs", "run_requests",
] as const;
const checkedTables = [...moveTables, ...discardTables, "vault_scopes", "workspace_docs", "workspace_logs"] as const;
const allowedImpact = new Set([
  "source", "state", "memory", "assets", "revision_heads", "source_revisions", "state_checkpoints",
  "revision_manifests", "revision_blobs", "revision_receipts", "record_routing", "storage_paths", "storage_objects",
  "vault_secrets", "unresolved_secrets", "inherited_secrets", "api_keys", "api_key_grants", "a2a_keys",
  "schedules", "trigger_state", "service_accounts", "public_links", "member_grants", "scoped_invites", "execution_cache", "notify_health",
  "subscription_filters", "pause_state", "deploy_receipt", "billing_history", "subscription_history",
  "organization_memory", "organization_keys", "organization_connections", "login_sessions", "organization_backups",
  "organization_skill_publications", "skills", "skill_publications", "skill_versions",
  "runs", "run_events", "run_checkpoints", "run_artifacts", "captured_calls", "held_run_inputs", "snapshots",
  "sessions", "session_messages", "session_turns", "shared_session", "shared_turns", "session_bindings",
  "message_claims", "shared_grants", "session_trust", "start_claims", "run_executions", "model_usage",
  "secret_grants", "dynamic_secret_references", "inherited_library", "oauth_connections", "repo_link",
  "a2a_publications", "a2a_tasks", "inbound_endpoints", "email_callbacks", "trigger_definitions",
  "trigger_history", "inbound_ids", "notify_config", "notify_history", "org_repo_connections", "org_repo_deliveries", "repo_push_jobs", "organization_repo_outbox", "organization_repos", "gitlab_repo_hooks",
  "audit_history", "upload_tickets", "avatar", "assistant_history", "extract_jobs", "eval_history", "socket_clients",
  "notification_preferences", "restore_requests",
]);

type Failure = NonNullable<MoveExecution["failure"]>;
export class MoveExecutionError extends Error {
  readonly code: string;
  readonly failure: Failure;
  readonly status: number;
  constructor(failure: Failure, message: string, status = 422) {
    super(message);
    this.failure = failure;
    this.status = status;
    this.code = failure === "unsupported" ? "unsupported_project_data" : `move_${failure}`;
  }
}

export const moveObjectStoreAvailable = () => !!db() && mirrorOn() && blobStore().kind === "s3";

export async function assertMoveLayout(move: MoveOffer, inventory: MoveInventory) {
  if (!moveObjectStoreAvailable() || !vaultStoreServing(move.source, move.project)
      || !vaultStoreServing(move.target!, targetName(move))) {
    throw new MoveExecutionError("unsupported", "Project move execution requires hosted Postgres records, revision mirrors, the database vault and object storage.");
  }
  if (inventory.impact.some((item) => item.count && !allowedImpact.has(item.kind))) {
    throw new MoveExecutionError("unsupported", "The project contains records or integrations that this move worker cannot transfer safely.");
  }
  for (const [tenant, project] of endpoints(move)) {
    const { rows } = await db()!.query<{ state: string }>(`
      SELECT state FROM records_routing WHERE (tenant=$1 AND workspace=$2) OR (tenant='*' AND workspace='*')
      ORDER BY (tenant=$1) DESC LIMIT 1
    `, [tenant, project]);
    if (rows[0]?.state !== "database") throw new MoveExecutionError("unsupported", "Project move execution requires database records at both endpoints.");
  }
  const tree = await moveProjectTree(move.source, move.project);
  const base = readMirrorBase(move.source, move.project);
  const disposable = (file: string) => [".repo.json", "hooks.json", "secrets.json", "storage/public-urls.json"].includes(file)
    || moveFileKind(file) === "execution_cache";
  const durable = [...tree.files].filter(([file]) => !disposable(file));
  if (tree.files.has("secrets.json")) {
    const { rows } = await db()!.query("SELECT 1 FROM vault_scopes WHERE tenant=$1 AND workspace=$2", [move.source, move.project]);
    if (!rows.length) throw new MoveExecutionError("unsupported", "The project has file-backed secrets. Import the vault before moving it.");
  }
  if (tree.unsupported || (tree.found && (!base || durable.length !== Object.keys(base.files).length
      || durable.some(([file, size]) => !Object.hasOwn(base.files, file) || size > MAX_OBJECT_BYTES)))) {
    throw new MoveExecutionError("unsupported", "The source has local files outside its durable revision mirror.");
  }
  if (tree.dir && base) {
    for (const [file] of durable) {
      const bytes = await readPlainAsync(path.join(tree.dir, file), { root: dataRoot(), noParentLinks: true });
      if (sha256Hex(bytes) !== base.files[file]?.sha) {
        throw new MoveExecutionError("source_changed", "The source revision mirror has unpublished changes.", 409);
      }
    }
  }
}

const targetName = (move: MoveOffer) => move.targetProject ?? move.project;
export const endpoints = (move: MoveOffer) => [[move.source, move.project], [move.target!, targetName(move)]] as const;
const holderFor = (move: MoveOffer) => ({ kind: "move", id: move.id }) as const;
const objectKey = (kind: ObjectRef["kind"], tenant: string, project: string, ref: string) =>
  kind === "manifest" ? manifestObjectKey(tenant, ref) : kind === "blob" ? blobObjectKey(tenant, ref)
    : kind === "snapshot" ? `snapshots/${tenant}/${ref}.tar.gz` : blobKey(tenant, project, ref);

function checksum() {
  return new MoveExecutionError("checksum", "A project object failed checksum verification.");
}

async function readChecked(store: BlobStore, key: string, sha: string, size?: number) {
  const head = await store.head(key);
  if (!head) throw new BlobNotFound(key);
  if (head.size > MAX_OBJECT_BYTES) throw new MoveExecutionError("unsupported", "A project object exceeds the move worker's size limit.");
  if (size !== undefined && head.size !== size) throw checksum();
  const body = await readAll(store, key);
  if (body.length !== head.size || sha256Hex(body) !== sha) throw checksum();
  return body;
}

export async function copyMoveObject(store: BlobStore, source: string, target: string, sha: string, size: number) {
  const body = await readChecked(store, source, sha, size);
  await store.putSourceIfAbsent(target, bufferSource(body), { sha256: sha });
  await readChecked(store, target, sha, size);
}

async function digestRows(tx: Db, tenant: string, project: string) {
  const sums: Manifest["rows"] = {};
  for (const table of checkedTables) {
    const hash = createHash("sha256");
    const { rows } = await tx.execute<{ value: string }>(sql`
      SELECT to_jsonb(r)::text AS value FROM ${sql.identifier(table)} r
      WHERE tenant=${tenant} AND workspace=${project} ORDER BY to_jsonb(r)::text COLLATE "C" LIMIT 10001
    `);
    if (rows.length > 10_000) throw new MoveExecutionError("unsupported", "The project exceeds the move worker's row limit.");
    for (const { value } of rows) hash.update(value).update("\n");
    sums[table] = hash.digest("hex");
  }
  return sums;
}

async function buildManifest(move: MoveOffer, store: BlobStore): Promise<Manifest> {
  const { source, project } = move;
  const scope = [source, project];
  const pool = db()!;
  const rows = await digestRows(ormRequired(), source, project);
  const revisions = await pool.query<{ ref: string }>(`
    SELECT authored AS ref FROM workspace_revisions WHERE tenant=$1 AND workspace=$2
    UNION SELECT state AS ref FROM workspace_revisions WHERE tenant=$1 AND workspace=$2
    UNION SELECT manifest FROM run_outputs WHERE tenant=$1 AND workspace=$2
    UNION SELECT ref FROM blob_pins p WHERE p.tenant=$1 AND p.kind='manifest' AND p.holder_kind='run'
      AND EXISTS (SELECT 1 FROM run_records r WHERE r.tenant=$1 AND r.workspace=$2
        AND (r.run_id=p.holder_id OR r.run_id=split_part(p.holder_id,':',2)))
    ORDER BY 1
  `, scope);
  const objects = new Map<string, ObjectRef>();
  const add = (kind: ObjectRef["kind"], sha: string, size: number) => {
    if (!/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(size) || size < 0) throw checksum();
    const key = `${kind}:${sha}`;
    const old = objects.get(key);
    if (old && old.size !== size) throw checksum();
    objects.set(key, { ref: sha, kind, sha, size });
    if (objects.size > MAX_OBJECTS || size > MAX_OBJECT_BYTES) {
      throw new MoveExecutionError("unsupported", "The project exceeds the move worker's object limit.");
    }
  };
  const pins = pgBlobPins();
  const manifests = revisions.rows.map(({ ref }) => ref).filter((ref) => ref !== EMPTY_MANIFEST_ID);
  await pins.pinManifests(source, manifests, holderFor(move));
  for (const ref of manifests) {
    const raw = await readChecked(store, manifestObjectKey(source, ref), ref);
    add("manifest", ref, raw.length);
    for (const entry of Object.values(parseManifest(raw.toString("utf8")).files)) add("blob", entry.sha, entry.size);
  }
  const stepBlobs = await pool.query<{ sha: string; size: number }>(`
    SELECT data->>'sha' AS sha, (data->>'size')::float8 AS size FROM run_step_state
    WHERE tenant=$1 AND workspace=$2 AND kind IN ('call','test-writes')
    UNION SELECT ref, NULL FROM blob_pins p WHERE p.tenant=$1 AND p.kind='blob' AND p.holder_kind='run'
      AND EXISTS (SELECT 1 FROM run_records r WHERE r.tenant=$1 AND r.workspace=$2
        AND (r.run_id=p.holder_id OR r.run_id=split_part(p.holder_id,':',2)))
  `, scope);
  for (const { sha, size } of stepBlobs.rows) {
    if (!/^[a-f0-9]{64}$/.test(sha)) throw checksum();
    const bytes = size ?? (await store.head(blobObjectKey(source, sha)))?.size;
    if (bytes === undefined) throw new BlobNotFound(blobObjectKey(source, sha));
    add("blob", sha, bytes);
  }
  await pins.pinBlobs(source, [...objects.values()].filter((o) => o.kind === "blob").map((o) => o.ref), holderFor(move));
  const files = await pool.query<{ sha: string; size: string }>(`
    SELECT DISTINCT sha, size FROM workspace_files WHERE tenant=$1 AND workspace=$2 ORDER BY sha, size
  `, scope);
  for (const file of files.rows) add("storage", file.sha, Number(file.size));
  const archives = await pool.query<{ sha256: string; compressed_bytes: number }>(`
    SELECT sha256, compressed_bytes FROM snapshots WHERE tenant=$1 AND workspace=$2
  `, scope);
  for (const row of archives.rows) add("snapshot", row.sha256, row.compressed_bytes);
  const skills = revisions.rows.length && revisionBackend()
    ? await moveSkillIds(source, project, move.target!, targetName(move), move.id) : undefined;
  const avatar = readAvatar(source, "workspace", project);
  const ext = avatar && sniffImage(avatar.bytes);
  return { rows, objects: [...objects.values()], copied: 0, skills,
    ...(avatar && ext ? { avatar: { ext, b64: avatar.bytes.toString("base64"), at: avatar.mtimeMs } } : {}) };
}

function sameCheckpoint(current: MoveOffer | undefined, previous: MoveOffer): current is MoveOffer {
  return !!current && current.status === previous.status && current.execution?.phase === previous.execution?.phase
    && current.execution?.manifest?.copied === previous.execution?.manifest?.copied;
}

async function checkpoint(move: MoveOffer, execution: MoveExecution | ((current: MoveExecution) => MoveExecution)) {
  const current = await readMove(move.id);
  if (!sameCheckpoint(current, move)) return;
  return saveMove(current, { execution: typeof execution === "function" ? execution(current.execution!) : execution });
}

async function copyBatch(move: MoveOffer, store: BlobStore, manifest: Manifest) {
  let current = move;
  const created = new Set(manifest.createdStorage);
  const pins = pgBlobPins();
  const target = move.target!;
  const batch = manifest.objects.slice(manifest.copied, manifest.copied + 8);
  for (const object of batch) {
    if (object.kind === "manifest") await pins.pinManifests(target, [object.ref], holderFor(move));
    if (object.kind === "blob") await pins.pinBlobs(target, [object.ref], holderFor(move));
    const destination = objectKey(object.kind, target, targetName(move), object.ref);
    if (object.kind === "storage" && !created.has(object.ref) && !await store.head(destination)) {
      // This name is reserved. Record the absent key before PUT so cleanup
      // also sees a copy interrupted after the object store accepted it.
      created.add(object.ref);
      const saved = await checkpoint(current, { ...current.execution!, manifest: { ...manifest, createdStorage: [...created] } });
      if (!saved) throw new Error("The project move checkpoint changed.");
      current = saved;
    }
    await copyMoveObject(store, objectKey(object.kind, move.source, move.project, object.ref),
      destination, object.sha, object.size);
  }
  const copied = manifest.copied + batch.length;
  await checkpoint(current, {
    ...current.execution!, manifest: { ...manifest, copied, createdStorage: [...created] },
    phase: copied === manifest.objects.length ? "verified" : "copying",
  });
}

async function transferProjectHistory(tx: Db, move: MoveOffer) {
  const { source, project } = move;
  const target = move.target!;
  // Keep only accounting inputs under the original payer, separate from the
  // run record. Source usage must survive target-side retention and deletion.
  await tx.execute(sql`
    INSERT INTO platform_marks (tenant, kind, key, data)
    SELECT tenant, 'project-move-usage', run_id, jsonb_build_object(
      'workspace', workspace, 'run', jsonb_build_object(
        'id', run_id, 'startedAt', started_at, 'steps', coalesce((
          SELECT jsonb_agg(s.value - ARRAY(
            SELECT k FROM jsonb_object_keys(s.value) AS k WHERE k NOT IN (
              'executionId','executionRun','executionsHere','status','agent','traffic','carriedFrom','reusedFrom','computeSecs','reserved','actual',
              'size','supply','supplyProvider','credential','model','models','retryModels','tokens','costUsd','costEstimated','meteredAtDoor','tries'
            )
          ) || jsonb_build_object('tries', (
            SELECT jsonb_agg(t.value - ARRAY(
              SELECT k FROM jsonb_object_keys(t.value) AS k WHERE k NOT IN ('execution','computeSecs','rxBytes','txBytes','n','attempt','model','provider','supply','meteredAtDoor','tokens','costUsd','costEstimated')
            ))
            FROM jsonb_array_elements(coalesce(nullif(s.value->'tries','null'::jsonb),'[]'::jsonb)) t
          )))
          FROM jsonb_array_elements(record->'steps') s
        ),'[]'::jsonb)
      )
    )
    FROM run_records WHERE tenant=${source} AND workspace=${project} AND NOT (record ? 'billingOrigin')
    ON CONFLICT (tenant,kind,key) DO NOTHING
  `);
  await tx.execute(sql`
    UPDATE run_records SET record = record || jsonb_build_object('billingOrigin', ${source}::text),
      summary = summary || jsonb_build_object('billingOrigin', ${source}::text)
    WHERE tenant=${source} AND workspace=${project} AND NOT (record ? 'billingOrigin')
  `);
  await tx.execute(sql`
    UPDATE run_events SET trace_state=CASE WHEN trace_state='pending' THEN 'abandoned' ELSE trace_state END, trace_claim=NULL, trace_claimed_at=NULL
    WHERE tenant=${source} AND workspace=${project}
  `);
  const eligible = (move.execution?.roster ?? []).map(([id]) => id);
  await tx.execute(sql`
    UPDATE code_sessions SET client=NULL, archived=archived OR NOT (owner IN (
      SELECT jsonb_array_elements_text(${JSON.stringify(eligible)}::jsonb)
    )) WHERE tenant=${source} AND workspace=${project}
  `);
  await tx.execute(sql`
    UPDATE session_messages SET claim_token=NULL, claimed_run=NULL, claimed_at=NULL
    WHERE tenant=${source} AND workspace=${project}
  `);
  await tx.execute(sql`DELETE FROM platform_marks WHERE tenant=${source} AND kind='session-read' AND starts_with(key, ${project + "/"})`);
  await tx.execute(sql`
    UPDATE session_turns SET answered_at=coalesce(answered_at,now()) WHERE tenant=${source} AND workspace=${project}
  `);
  await tx.execute(sql`
    UPDATE webhook_deliveries SET body='{}', destination=NULL, last_error=NULL, next_attempt_at=NULL,
      attempt_log=coalesce((SELECT jsonb_agg(value - ARRAY['body','snippet','error','response','url','detail'])
        FROM jsonb_array_elements(attempt_log)), '[]'::jsonb)
    WHERE tenant=${source} AND workspace=${project}
  `);
  // Start with no reviewed destination publication or notification settings.
  await tx.execute(sql`
    WITH instance AS (
      SELECT id FROM workspace_revisions
      WHERE tenant=${source} AND workspace=${project} AND scope='workspace' ORDER BY seq LIMIT 1
    ), remove_source_setup AS (
      DELETE FROM platform_marks WHERE tenant=${source} AND kind='project-move-setup'
        AND key=(SELECT id FROM instance)
    )
    INSERT INTO platform_marks (tenant, kind, key, data)
    SELECT ${target}, 'project-move-setup', id,
      ${JSON.stringify({ moveId: move.id, a2a: {}, skillIds: move.execution?.manifest?.skills?.ids })}::jsonb
    FROM instance
    ON CONFLICT (tenant,kind,key) DO UPDATE SET data=EXCLUDED.data, updated_at=now()
  `);
}

/** The caller holds the people and both project-cap locks as it validates
 * current consent and capacity. All scoped record writers share the fence
 * locks taken here. The receipt, audit and outbox commit with ownership. */
export async function switchMove(tx: Db, move: MoveOffer) {
  await lockMoveEndpoints(tx, endpoints(move));
  const live = await readMove(move.id, tx, true);
  if (live?.status !== "moving" || live.execution?.phase !== "verified") return;
  const { source, project } = live;
  const target = live.target!;
  const name = targetName(live);
  const operatorState = await tx.execute<{ suspended: boolean }>(sql`
    SELECT nullif(state->'suspended', 'null'::jsonb) IS NOT NULL AS suspended
    FROM operator_accounts WHERE tenant=${target} FOR UPDATE
  `);
  if (operatorState.rows[0]?.suspended) {
    throw new MoveExecutionError("target_changed", "The destination organization was suspended.", 403);
  }
  const manifest = live.execution.manifest!;
  const sums = await digestRows(tx, source, project);
  if (Object.entries(sums).some(([table, digest]) => manifest.rows[table] !== digest)) {
    throw new MoveExecutionError("source_changed", "Project records changed while staging.", 409);
  }
  for (const table of checkedTables) {
    const { rows } = await tx.execute(sql`
      SELECT 1 FROM ${sql.identifier(table)} WHERE tenant=${target} AND workspace=${name} LIMIT 1
    `);
    if (rows.length) throw new MoveExecutionError("target_changed", "The destination contains existing project records.", 409);
  }
  await tx.execute(sql`SELECT set_config('foldrun.project_move', ${live.id}, true)`);
  const { rows: vault } = await tx.execute<{ records: Record<string, StoredSecret> }>(sql`
    DELETE FROM vault_scopes WHERE tenant=${source} AND workspace=${project} RETURNING records
  `);
  const connections = await tx.execute<{ name: string }>(sql`SELECT split_part(key,'/',2) AS name FROM oauth_connections
    WHERE tenant=${source} AND split_part(key,'/',1)=${project}`);
  const connected = new Set(connections.rows.map(({ name }) => name));
  const ownSecrets = Object.fromEntries(Object.entries(vault[0]?.records ?? {}).filter(([name]) => !connected.has(name)));
  const records = rewrapProjectVault({ tenant: source, project }, { tenant: target, project: name }, ownSecrets);
  await tx.execute(sql`
    UPDATE blob_pins SET tenant=${target}
    WHERE tenant=${source} AND holder_kind='revision' AND holder_id IN (
      SELECT id FROM workspace_revisions WHERE tenant=${source} AND workspace=${project}
    )
  `);
  await tx.execute(sql`
    UPDATE blob_pins SET tenant=${target} WHERE tenant=${source} AND holder_kind='run' AND EXISTS (
      SELECT 1 FROM run_records r WHERE r.tenant=${source} AND r.workspace=${project}
      AND (r.run_id=blob_pins.holder_id OR r.run_id=split_part(blob_pins.holder_id,':',2))
    )
  `);
  await transferProjectHistory(tx, live);
  for (const table of moveTables) {
    await tx.execute(sql`
      UPDATE ${sql.identifier(table)} SET tenant=${target}, workspace=${name}
      WHERE tenant=${source} AND workspace=${project}
    `);
  }
  await tx.execute(sql`INSERT INTO vault_scopes (tenant, workspace, records) VALUES (${target}, ${name}, ${JSON.stringify(records)}::jsonb)`);
  for (const table of discardTables) {
    await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE tenant=${source} AND workspace=${project}`);
  }
  await tx.execute(sql`DELETE FROM workspace_docs WHERE tenant=${source} AND workspace=${project}
    AND kind IN ('storage-uploads', 'hook', 'eval-lock', 'deployed')`);
  await tx.execute(sql`UPDATE workspace_docs SET tenant=${target}, workspace=${name} WHERE tenant=${source} AND workspace=${project}`);
  await tx.execute(sql`DELETE FROM oauth_connections WHERE tenant=${source} AND split_part(key,'/',1)=${project}`);
  await tx.execute(sql`DELETE FROM oauth_pending WHERE tenant=${source} AND payload->>'workspace'=${project}`);
  await tx.execute(sql`
    INSERT INTO platform_marks (tenant, kind, key, data) VALUES
      (${target},'avatar',${"workspace-" + name},${JSON.stringify(manifest.avatar ?? { deleted: true })}::jsonb),
      (${source},'avatar',${"workspace-" + project},'{"deleted":true}'::jsonb)
    ON CONFLICT (tenant, kind, key) DO UPDATE SET data=EXCLUDED.data, updated_at=now()
  `);
  const projectKeys = await tx.execute<{ id: string }>(sql`
    SELECT id FROM api_keys WHERE tenant=${source} AND revoked_at IS NULL AND (
      scope->>'workspace'=${project} OR a2a->>'workspace'=${project} OR workspaces = jsonb_build_array(${project}::text)
    )
  `);
  await retargetKeyWorkspacesDb(source, project, null, tx);
  for (const { id } of projectKeys.rows) await revokeApiKeyDb(source, id, tx);
  for (const table of ["users", "memberships", "webhook_subscriptions"]) {
    await tx.execute(sql`
      UPDATE ${sql.identifier(table)} SET workspaces=workspaces - ${project}
      WHERE tenant=${source} AND workspaces ? ${project}
    `);
  }
  await tx.execute(sql`
    UPDATE invites SET revoked_at=now()
    WHERE tenant=${source} AND workspaces ? ${project} AND used_at IS NULL AND revoked_at IS NULL
  `);
  await tx.execute(sql`
    UPDATE flow_state SET last_fired_at=greatest(last_fired_at, now())
    WHERE tenant=${target} AND workspace=${name} AND last_fired_at IS NOT NULL
  `);
  await setPaused(source, project, { resume: { by: "Project move" } }, tx);
  const actor = live.acceptedBy!;
  // Revision ownership and the Git work naming that revision switch together.
  for (const tenant of [source, target].sort()) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"organization-source:" + tenant}, 0))`);
  await tx.execute(sql`DELETE FROM organization_repo_outbox WHERE tenant=${source} AND project=${project}`);
  if (setting("git.enabled")) {
    await tx.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
      SELECT ${target}, ${name}, revision_id, ${actor} FROM workspace_heads
      WHERE tenant=${target} AND workspace=${name} AND scope='workspace'`);
    await tx.execute(sql`INSERT INTO organization_repo_outbox (tenant, project, revision, author)
      VALUES (${source}, ${project}, ${"move-away:" + live.id}, ${actor})`);
  } else {
    // Git off: the source's folder leaves main in its place, the target's
    // folder is brought up to date (revision-store-pg.ts GIT_GONE_SQL).
    await tx.execute(sql`INSERT INTO platform_marks (tenant, kind, key, data)
      SELECT ${source}, 'organization-git-behind', 'move-away:' || gen_random_uuid()::text,
        jsonb_build_object('id', nextval('organization_repo_outbox_id_seq'), 'project', ${project}::text, 'author', ${actor}::text)
      WHERE EXISTS (SELECT 1 FROM organization_repos WHERE tenant=${source})`);
    await tx.execute(sql`INSERT INTO platform_marks (tenant, kind, key, data)
      SELECT ${target}, 'organization-git-behind', ${"scope:" + name}, 'true'
      WHERE EXISTS (SELECT 1 FROM organization_repos WHERE tenant=${target}) ON CONFLICT DO NOTHING`);
  }
  await setPaused(target, name, { pause: {
    by: actor, reason: "Project move setup", since: new Date(live.execution.startedAt).toISOString(),
  } }, tx);
  await tx.insert(auditLog).values([
    { tenant: source, actor, action: "project_move.moved", subject: project, detail: { moveId: live.id } },
    { tenant: target, actor, action: "project_move.moved", subject: name, detail: { moveId: live.id } },
  ]);
  const now = Date.now();
  await saveMove(live, {
    status: "moved",
    execution: { ...live.execution, phase: "cleanup", committedAt: now, retryAt: now, skillMapping: manifest.skills?.links, checklist: ["secrets", "schedules", "notifications", "connections"] },
    notices: [...live.notices, { action: "moved", actor, event: live.revision + 1, at: now }],
  }, tx);
}

async function cleanMove(move: MoveOffer, store: BlobStore & Pick<BlobSweeper, "delete">) {
  const execution = move.execution!;
  if (move.status === "moved") {
    const grants = retargetSecretWorkspaces(move.source, move.project, null);
    if (grants.failed.length) throw new Error("Source project secret grants could not be removed.");
    await syncFromHeads(move.source, move.project);
    await syncFromHeads(move.target!, targetName(move));
    const deleteAt = execution.committedAt! + RETENTION;
    if (Date.now() < deleteAt) {
      await checkpoint(move, { ...execution, retryAt: deleteAt });
      return;
    }
    if (store.kind !== "s3") throw new Error("The project move object store is unavailable.");
    for (const object of execution.manifest?.objects ?? []) {
      if (object.kind === "storage") await store.delete(objectKey(object.kind, move.source, move.project, object.ref));
    }
    // Source snapshot archives are shared by hash inside the organization.
    // The snapshot sweeper removes them only when no remaining project names them.
    await ormRequired().execute(sql`DELETE FROM platform_marks
      WHERE tenant=${move.source} AND key=${move.project} AND kind IN ('runtime-status', 'pause-notice')`);
  }
  if (move.status === "failed" && execution.manifest?.createdStorage?.length) {
    if (store.kind !== "s3") throw new Error("The project move object store is unavailable.");
    const target = move.target!;
    const name = targetName(move);
    await ormRequired().transaction(async (tx) => {
      await lockMoveEndpoints(tx, [[target, name]]);
      for (const sha of execution.manifest!.createdStorage!) {
        const { rows } = await tx.execute(sql`SELECT 1 FROM workspace_files
          WHERE tenant=${target} AND workspace=${name} AND sha=${sha} LIMIT 1`);
        if (!rows.length) await store.delete(blobKey(target, name, sha));
      }
    });
  }
  const pins = pgBlobPins();
  await pins.release(move.source, holderFor(move));
  await pins.release(move.target!, holderFor(move));
  await checkpoint(move, { ...execution, phase: "done", manifest: undefined, retryAt: undefined });
}

async function failMove(move: MoveOffer, failure: Failure) {
  await ormRequired().transaction(async (tx) => {
    await lockMoveEndpoints(tx, endpoints(move));
    const live = await readMove(move.id, tx, true);
    if (!sameCheckpoint(live, move) || live.status !== "moving") return;
    const actor = live.acceptedBy!;
    const at = Date.now();
    await tx.insert(auditLog).values(endpoints(live).map(([tenant, subject]) => ({
      tenant, subject, actor, action: "project_move.failed", detail: { moveId: live.id, failure },
    })));
    await saveMove(live, {
      status: "failed",
      execution: { ...live.execution!, phase: "cleanup", failure, retryAt: at },
      notices: [...live.notices, { action: "failed", actor, event: live.revision + 1, at }],
    }, tx);
  });
}

export async function advanceProjectMove(
  id: string,
  hooks: { verify: (move: MoveOffer) => Promise<void>; cutover: (move: MoveOffer) => Promise<void>; retireGrants?: (move: MoveOffer) => Promise<void> },
  store: BlobStore & Pick<BlobSweeper, "delete"> = blobStore(),
) {
  await withNamedLock(`project-move-worker:${id}`, async () => {
    const move = await readMove(id);
    if (!move?.execution || (move.execution.retryAt ?? 0) > Date.now()) return;
    const execution = move.execution;
    if (execution.phase === "cleanup") {
      try {
        if (move.status === "moved") await hooks.retireGrants?.(move);
        await cleanMove(move, store);
      } catch (err) {
        await checkpoint(move, { ...execution, retryAt: Date.now() + 60_000 });
        throw err;
      }
      return;
    }
    if (move.status !== "moving") return;
    try {
      if (store.kind !== "s3") throw new Error("The project move object store is unavailable.");
      if (execution.phase === "reserved") {
        const { pending } = await flushRevisions({ tenant: move.source, workspace: move.project });
        if (pending) throw new MoveExecutionError("source_changed", "The source has unpublished changes.", 409);
        await syncFromHeads(move.source, move.project);
        await hooks.verify(move);
        await checkpoint(move, { ...execution, phase: "copying", manifest: await buildManifest(move, store) });
      } else if (execution.phase === "copying") {
        await copyBatch(move, store, execution.manifest!);
      } else if (execution.phase === "verified") {
        await rememberMoveCutover(store, move);
        await hooks.cutover(move);
      }
    } catch (err) {
      if (err instanceof MoveExecutionError || Date.now() - execution.startedAt > 3_600_000) {
        await failMove(move, err instanceof MoveExecutionError ? err.failure : "unavailable");
        return;
      }
      await checkpoint(move, (latest) => ({ ...latest, retryAt: Date.now() + 30_000 }));
      throw err;
    }
  }, 200);
}

export async function projectMoveJobs() {
  if (!db()) return [];
  const { rows } = await ormRequired().execute<{ id: string }>(sql`
    SELECT id FROM ${projectMoves}
    WHERE status IN ('moving','moved','failed') AND detail->'execution'->>'phase' <> 'done'
      AND coalesce((detail->'execution'->>'retryAt')::bigint, 0) <= ${Date.now()}
    ORDER BY coalesce((detail->'execution'->>'retryAt')::bigint, 0), expires_at LIMIT 5
  `);
  return rows.map(({ id }) => id);
}
