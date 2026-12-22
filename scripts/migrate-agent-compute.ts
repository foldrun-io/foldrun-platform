// Run against the platform data and revision store before deploying row 12.
// It also names the model of an agent still on a retired tier word
// (model: fast/default/max → haiku/sonnet/opus; 74 prod agents, 22 Dec 2026),
// which every release reads, and does the same for an eval's `model:` (3 prod
// evals, 22 Dec 2026: check refuses the word, so the project could not deploy).
// The last line sums it up for the deploy, which runs it after each rollout
// (foldrun-infra scripts/deploy.sh): `migrate-agent-compute: N … in P projects, F failed`.
// Dry run: node scripts/migrate-agent-compute.ts
// Apply:   node scripts/migrate-agent-compute.ts --apply
// Back:    node scripts/migrate-agent-compute.ts --revert [--apply] — before a
//          rollback to a release older than row 12, which reads compute: on
//          flows only: resources: {cpu, memory, disk} again, the same sandbox.
import fs from "node:fs";
import path from "node:path";
import { databaseEnabled, resetPool } from "../src/db.ts";
import { loadSettings, setting, settingText } from "../src/settings.ts";
import { pgRevisionStore } from "../src/revision-store-pg.ts";
import { blobStore } from "../../foldrun-core/src/blob-store.ts";
import { readAll } from "../../foldrun-core/src/blob-types.ts";
import { blobObjectKey, entryId, sha256Hex } from "../../foldrun-core/src/manifest.ts";
import { loadManifest, type Deps } from "../../foldrun-core/src/publish.ts";
import { registerPlatform } from "../../foldrun-core/src/platform.ts";
import { migrateAgentModel, migrateAgentSource, revertAgentCompute } from "../../foldrun-core/src/agent-compute-migration.ts";
import { revisionFile } from "../../foldrun-core/src/history.ts";
import { headsSeen, localDisk, mirrorOn } from "../../foldrun-core/src/mirror-base.ts";
import { withSourceLock } from "../../foldrun-core/src/source-lock.ts";
import { accountDir, listTenants, projectAgentNames, workspaceDir, writeSourceFiles } from "../../foldrun-core/src/store.ts";
import { flushRevisions, revisionBackend, revisionJournalOn, syncFromHeads } from "../../foldrun-core/src/workspace-revisions.ts";
import { readPlain } from "../../foldrun-core/src/safe-open.ts";
import { singleWorkspace } from "../../foldrun-core/src/paths.ts";

const agentPath = /^agents\/[^/]+\/agent\.md$/;
const evalPath = /^evals\/[^/]+\.md$/;
const migratedPath = (rel: string) => agentPath.test(rel) || evalPath.test(rel);

async function headManifest(backend: Deps | null, tenant: string, workspace: string) {
  const head = await backend?.revisions.head({ tenant, workspace, scope: "workspace" });
  return backend && head ? loadManifest(backend, tenant, head.authored) : null;
}

function localAgentPaths(root: string) {
  const agents = path.join(root, "agents");
  const agentFiles = projectAgentNames(root).map(name => {
    const dir = path.join(agents, name);
    const rel = `agents/${name}/agent.md`;
    const file = path.join(root, rel);
    if ([agents, dir, file].some(p => fs.lstatSync(p).isSymbolicLink())) {
      throw new Error(`${rel}: migration skipped a symlinked agent; move its definition to a regular file before migrating`);
    }
    return rel;
  });
  return [...agentFiles, ...localEvalPaths(root)];
}

function localEvalPaths(root: string) {
  const evals = path.join(root, "evals");
  if (!fs.existsSync(evals)) return [];
  if (fs.lstatSync(evals).isSymbolicLink()) throw new Error("evals: migration skipped a symlinked folder; make it a regular folder before migrating");
  return fs.readdirSync(evals, { withFileTypes: true })
    .filter(item => item.isFile() && item.name.endsWith(".md"))
    .map(item => `evals/${item.name}`)
    .sort();
}

function* localAgents(root: string) {
  if (!fs.existsSync(root)) throw new Error("project source is unavailable");
  for (const rel of localAgentPaths(root)) {
    yield [rel, readPlain(path.join(root, rel), { root, noParentLinks: true })] as const;
  }
}

function prepare(rel: string, before: Buffer, revert = false) {
  try {
    // An eval has no sandbox: only its model word moves, and a family is read
    // by every release, so the way back leaves it.
    const run = evalPath.test(rel) ? (revert ? () => null : migrateAgentModel) : revert ? revertAgentCompute : migrateAgentSource;
    const after = run(before.toString("utf8"));
    return after === null ? null : revisionFile(rel, before, Buffer.from(after));
  } catch (err) {
    throw new Error(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function migrateProject(tenant: string, workspace: string, apply: boolean, backend: Deps | null, journal = revisionJournalOn(), revert = false) {
  if (journal && !backend) throw new Error("revision journal is enabled but its store is unavailable");
  const store = journal ? backend : null;
  const root = workspaceDir(tenant, workspace);
  if (!apply) {
    const head = await headManifest(store, tenant, workspace);
    let count = 0;
    if (store && head) {
      localAgentPaths(root);
      for (const [rel, entry] of Object.entries(head.files)) {
        if (migratedPath(rel) && prepare(rel, await readAll(store.blobs, blobObjectKey(tenant, entry.sha)), revert)) count++;
      }
    } else {
      for (const [rel, before] of localAgents(root)) if (prepare(rel, before, revert)) count++;
    }
    return { count, conflicts: [] };
  }

  return withSourceLock(tenant, workspace, async () => {
    if (store) {
      localAgentPaths(root);
      await syncFromHeads(tenant, workspace);
    }
    const source = await headManifest(store, tenant, workspace);
    if (store && !source && (localDisk() || mirrorOn()) && headsSeen(tenant, workspace)) {
      throw new Error("the source head is missing; this folder was previously a copy of a revision");
    }
    const sourceEntries = new Map<string, string | null>();
    const conflicts = new Set<string>();
    const files = [...localAgents(root)].flatMap(([rel, before]) => {
      const file = prepare(rel, before, revert);
      if (!file) return [];
      const entry = source?.files[rel];
      if (source && (!entry || entry.sha !== sha256Hex(before))) {
        conflicts.add(rel);
        return [];
      }
      if (store) sourceEntries.set(rel, entry ? entryId(entry) : null);
      return [file];
    });
    if (files.length) {
      writeSourceFiles(tenant, workspace, root, files, { by: "system", message: revert ? "Revert agent sandbox settings to resources (rollback)" : "Migrate agent sandbox settings to compute and model names to families", sourceEntries });
      if (store) {
        const { pending } = await flushRevisions({ tenant, workspace });
        if (pending) throw new Error("source revision is still pending");
      }
    }
    if (!store) return { count: files.length, conflicts: [] };

    const head = await headManifest(store, tenant, workspace);
    for (const file of files) {
      if (head?.files[file.path]?.sha !== sha256Hex(Buffer.from(file.after!, file.enc))) conflicts.add(file.path);
    }
    for (const [rel, entry] of Object.entries(head?.files ?? {})) {
      if (!conflicts.has(rel) && migratedPath(rel) && prepare(rel, await readAll(store.blobs, blobObjectKey(tenant, entry.sha)), revert)) {
        conflicts.add(rel);
      }
    }
    return { count: files.filter(file => !conflicts.has(file.path)).length, conflicts: [...conflicts] };
  });
}

async function migrate(apply: boolean, revert = false) {
  if (!await loadSettings()) throw new Error("could not read the install’s sandbox settings");
  if (apply) await import("../src/index.ts");
  else registerPlatform({ setting: settingText });
  const journal = databaseEnabled() && setting("revisions.journal") === true;
  const backend = !journal ? null : apply ? revisionBackend() : { blobs: blobStore(), revisions: pgRevisionStore() };
  const heads = await backend?.revisions.allHeads?.() ?? [];
  const projects = new Map<string, Set<string>>();
  if (singleWorkspace()) projects.set("default", new Set(["default"]));
  for (const tenant of listTenants()) {
    const names = new Set<string>();
    for (const folder of ["workspaces", "projects"]) {
      const dir = path.join(accountDir(tenant), folder);
      if (!fs.existsSync(dir)) continue;
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        if (item.isDirectory()) names.add(item.name);
      }
    }
    projects.set(tenant, names);
  }
  for (const { tenant, workspace } of heads) {
    if (workspace.startsWith("@")) continue;
    if (!projects.has(tenant)) projects.set(tenant, new Set());
    projects.get(tenant)!.add(workspace);
  }

  let failures = 0;
  let total = 0;
  let touched = 0;
  for (const [tenant, names] of projects) {
    let count = 0;
    for (const workspace of names) {
      try {
        const result = await migrateProject(tenant, workspace, apply, backend, journal, revert);
        count += result.count;
        if (result.count) touched++;
        if (result.conflicts.length) throw new Error(`migration did not reach the canonical head for ${result.conflicts.join(", ")}`);
      } catch (err) {
        failures++;
        console.error(`${tenant}/${workspace}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    console.log(`${tenant}: ${count} ${apply ? "rewritten" : "to rewrite"}`);
    total += count;
  }
  console.log(`migrate-agent-compute: ${total} files ${apply ? "rewritten" : "to rewrite"} in ${touched} projects, ${failures} failed`);
  if (failures) throw new Error(`${failures} projects could not be migrated`);
}

if (import.meta.main) try {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply" && arg !== "--revert")) throw new Error("usage: migrate-agent-compute.ts [--revert] [--apply]");
  await migrate(args.includes("--apply"), args.includes("--revert"));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await resetPool();
}
