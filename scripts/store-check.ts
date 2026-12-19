// Is every project whole in the store? (FOL-544, 29 Nov 2026)
//
// A project is Postgres heads plus S3 objects since the shared volume went
// (FOL-126, 15 Nov 2026). This walks every head the database holds — each
// account's projects and its shelf ("@library") — loads both manifests and
// HEADs every blob they name. Read-only: it writes nothing anywhere.
//
// It is the restore drill's proof: restore the database to a point in time
// (a new instance), point this at it, and every pointer must still resolve in
// the bucket. It is also the check to run before the blob sweeper deletes for
// real, and after any incident that touched the bucket.
//
//   node --experimental-strip-types foldrun-platform/scripts/store-check.ts [--tenant a,b] [--heads-only] [--json]
//
// Run where the platform runs (a worker pod), with its environment: the
// database (FOLDRUN_DATABASE_URL, or a restored copy's) and the blob store.
// Walks: current heads, every retained revision (--heads-only skips them),
// run_outputs manifests and run_step_state blobs (captured calls, test writes).
// Exit: 0 whole, 1 something is missing or unreadable, 64 usage.

import { fileURLToPath } from "node:url";
import { loadManifest, BlobMissing, type Deps } from "../../foldrun-core/src/publish.ts";
import { verifyProjectMoveRestore } from "../src/project-move-restore.ts";
import { blobObjectKey, EMPTY_MANIFEST_ID, type Manifest } from "../../foldrun-core/src/manifest.ts";
import type { Revision } from "../../foldrun-core/src/revision-store.ts";

/** An archived run's outputs: a manifest the run_outputs table points at. */
export interface OutputRecord {
  tenant: string;
  workspace: string;
  runId: string;
  agent: string;
  manifest: string;
}

/** A blob a record names directly, with no manifest between: a run step's
 *  captured call or test-mode write (run_step_state). */
export interface BlobRef {
  tenant: string;
  workspace: string;
  where: string;
  path?: string;
  sha: string;
  size: number;
}

/** The run_step_state kinds whose rows name a blob: a captured call
 *  (captured-calls.ts, data {sha, size}) and a test-mode write
 *  (test-writes-store.ts, data {path, sha, size, mtimeMs}). Other kinds use
 *  the same field names for other things (handed-in maps file names to
 *  hashes), so rows are chosen by kind, never by field name (Codex review). */
export const STEP_BLOB_KINDS = ["call", "test-writes"] as const;

export interface StepRow {
  tenant: string;
  workspace: string;
  run_id: string;
  kind: string;
  ref: string;
  data: unknown;
}

/** Rows of those kinds → blob references; a row that does not name a blob
 *  cleanly is a problem of its own, not skipped. */
export function stepBlobRefs(rows: StepRow[]): { refs: BlobRef[]; malformed: (Problem & { tenant: string; workspace: string })[] } {
  const refs: BlobRef[] = [];
  const malformed: (Problem & { tenant: string; workspace: string })[] = [];
  for (const r of rows) {
    if (!(STEP_BLOB_KINDS as readonly string[]).includes(r.kind)) continue;
    const where = `run ${r.run_id} ${r.kind} ${r.ref}`;
    const d = (r.data ?? {}) as { sha?: unknown; size?: unknown; path?: unknown };
    if (typeof d.sha !== "string" || !/^[0-9a-f]{64}$/.test(d.sha) || typeof d.size !== "number" || !Number.isSafeInteger(d.size) || d.size < 0) {
      malformed.push({ tenant: r.tenant, workspace: r.workspace, where, what: "malformed record", detail: "no valid sha and size: the blob it should name cannot be checked" });
      continue;
    }
    refs.push({ tenant: r.tenant, workspace: r.workspace, where, path: typeof d.path === "string" ? d.path : undefined, sha: d.sha, size: d.size });
  }
  return { refs, malformed };
}

export interface Problem {
  /** What names it: "head", "revision <seq>", "run <id>/<agent>". */
  where: string;
  path?: string;
  sha?: string;
  what: "missing" | "wrong size" | "unverifiable" | "unreadable manifest" | "dangling head" | "malformed record";
  detail?: string;
}
export interface ProjectCheck {
  tenant: string;
  workspace: string;
  /** Files at the current heads. */
  files: number;
  bytes: number;
  revisions: number;
  outputs: number;
  problems: Problem[];
}
export interface StoreCheck {
  at: string;
  projects: ProjectCheck[];
  heads: number;
  /** What was walked: false when --heads-only skipped the retained history. */
  history: boolean;
  revisions: number;
  blobRefs: number;
  outputs: number;
  manifests: number;
  blobs: number;
  files: number;
  bytes: number;
  problems: number;
  ok: boolean;
  ms: number;
}

/**
 * Every pointer the database holds, resolved in the store: each project's
 * current heads (by the exact ids allHeads lists — a head whose revision
 * cannot be found is a failure, never "no side"), every retained revision
 * (what a restore to an earlier version, or a run pinned to one, needs), and
 * every archived run's outputs. Each manifest is loaded once and each blob
 * HEADed once per account; a blob must exist at the size its manifest says.
 * A HEAD that fails other than "not found" (a 403) is "unverifiable": the
 * check goes on and fails, it does not stop.
 */
export async function checkStore(
  deps: Deps,
  opts: { tenants?: string[]; parallel?: number; history?: boolean; outputs?: OutputRecord[]; blobRefs?: BlobRef[]; malformed?: (Problem & { tenant: string; workspace: string })[] } = {},
): Promise<StoreCheck> {
  const t0 = Date.now();
  if (!deps.revisions.allHeads) throw new Error("this revision store cannot list its heads");
  const parallel = opts.parallel ?? 16;
  // Zero workers would check nothing and call it whole (Codex review).
  if (!Number.isInteger(parallel) || parallel < 1) throw new Error("parallel must be a whole number of at least 1");
  const want = (t: string) => !opts.tenants?.length || opts.tenants.includes(t);
  const heads = (await deps.revisions.allHeads()).filter((h) => want(h.tenant));
  const outputs = (opts.outputs ?? []).filter((o) => want(o.tenant));
  const projects = new Map<string, ProjectCheck>();
  const project = (tenant: string, workspace: string) => {
    const k = `${tenant}\0${workspace}`;
    let p = projects.get(k);
    if (!p) projects.set(k, (p = { tenant, workspace, files: 0, bytes: 0, revisions: 0, outputs: 0, problems: [] }));
    return p;
  };
  const manifests = new Map<string, Promise<Manifest | { error: string }>>(); // tenant\0id → loaded once
  const blobs = new Map<string, Promise<Problem["what"] | "ok">>(); // tenant\0sha\0size → checked once
  let blobCount = 0;

  // The outcome is cached, and a failure is reported against EVERY project
  // that names the manifest, not only the first to read it (Codex review).
  const manifestOf = async (tenant: string, id: string, p: ProjectCheck, where: string): Promise<Manifest | null> => {
    const k = `${tenant}\0${id}`;
    let m = manifests.get(k);
    if (!m) {
      m = loadManifest(deps, tenant, id as never).catch((err) => ({ error: `${id.slice(0, 16)}… ${err instanceof BlobMissing ? "missing" : (err as Error).message}` }));
      manifests.set(k, m);
    }
    const got = await m;
    if ("error" in got && typeof got.error === "string" && !("files" in got)) {
      p.problems.push({ where, what: "unreadable manifest", detail: got.error });
      return null;
    }
    return got as Manifest;
  };
  const blobState = (tenant: string, sha: string, size: number): Promise<Problem["what"] | "ok"> => {
    const k = `${tenant}\0${sha}\0${size}`;
    let b = blobs.get(k);
    if (!b) {
      blobCount++;
      b = deps.blobs.head(blobObjectKey(tenant, sha)).then(
        (h) => (h === null ? "missing" : h.size !== size ? "wrong size" : "ok"),
        () => "unverifiable" as const,
      );
      blobs.set(k, b);
    }
    return b;
  };
  // Work items: (project, where, manifest id, count as head files?)
  const work: { p: ProjectCheck; where: string; id: string; head: boolean }[] = [];
  const add = (p: ProjectCheck, where: string, id: string | null | undefined, head = false) => {
    if (id && id !== EMPTY_MANIFEST_ID) work.push({ p, where, id, head });
  };

  const walkHistory = async (tenant: string, workspace: string) => {
    const p = project(tenant, workspace);
    for (const scope of ["workspace", "state"] as const) {
      let before: number | undefined;
      for (;;) {
        const page = await deps.revisions.revisions({ tenant, workspace, scope }, { limit: 500, ...(before !== undefined ? { before } : {}) });
        for (const r of page) {
          p.revisions++;
          add(p, `${scope} revision ${r.seq}`, r.authored);
          add(p, `${scope} revision ${r.seq}`, r.state);
        }
        if (page.length < 500) break;
        before = Math.min(...page.map((r) => r.seq));
      }
    }
  };
  for (const h of heads) {
    const p = project(h.tenant, h.workspace);
    const resolve = async (scope: "workspace" | "state", id: string | null): Promise<Revision | null> => {
      if (!id) return null;
      const rev = await deps.revisions.revision({ tenant: h.tenant, workspace: h.workspace, scope }, id);
      if (!rev) p.problems.push({ where: `${scope} head`, what: "dangling head", detail: `revision ${id} is listed as the head but cannot be found` });
      return rev;
    };
    const [w, s] = await Promise.all([resolve("workspace", h.workspaceHead), resolve("state", h.stateHead)]);
    add(p, "head", w?.authored, true);
    add(p, "state head", s?.state, true);
  }
  if (opts.history !== false) {
    // Every project with revisions, head row or not: a retained revision of a
    // project whose head row is gone is still a version someone can restore
    // (Codex review). Stores that cannot say fall back to the head list.
    const all = deps.revisions.workspaces ? await deps.revisions.workspaces() : heads.map((h) => ({ tenant: h.tenant, workspace: h.workspace }));
    for (const w of all.filter((x) => want(x.tenant))) await walkHistory(w.tenant, w.workspace);
  }
  for (const o of outputs) {
    const p = project(o.tenant, o.workspace);
    p.outputs++;
    add(p, `run ${o.runId}/${o.agent}`, o.manifest);
  }
  for (const m of (opts.malformed ?? []).filter((x) => want(x.tenant))) {
    const { tenant, workspace, ...problem } = m;
    project(tenant, workspace).problems.push(problem);
  }
  const refs = (opts.blobRefs ?? []).filter((b) => want(b.tenant));
  await Promise.all(
    refs.map(async (b) => {
      const st = await blobState(b.tenant, b.sha, b.size);
      if (st !== "ok") project(b.tenant, b.workspace).problems.push({ where: b.where, path: b.path, sha: b.sha, what: st });
    }),
  );

  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(parallel, work.length) }, async () => {
      while (next < work.length) {
        const item = work[next++];
        const m = await manifestOf(item.p.tenant, item.id, item.p, item.where);
        if (!m) continue;
        for (const [path, e] of Object.entries(m.files)) {
          if (item.head) {
            item.p.files++;
            item.p.bytes += e.size;
          }
          const st = await blobState(item.p.tenant, e.sha, e.size);
          if (st !== "ok") item.p.problems.push({ where: item.where, path, sha: e.sha, what: st });
        }
      }
    }),
  );

  const list = [...projects.values()].sort((a, b) => (a.tenant + "\0" + a.workspace).localeCompare(b.tenant + "\0" + b.workspace));
  for (const p of list) {
    // One line per (what, path, sha): the same missing blob named by forty revisions is one problem with its first place.
    const seen = new Set<string>();
    p.problems = p.problems.filter((x) => {
      const k = `${x.what}\0${x.path ?? x.where}\0${x.sha ?? x.detail ?? ""}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }
  const sum = (f: (p: ProjectCheck) => number) => list.reduce((n, p) => n + f(p), 0);
  const problems = sum((p) => p.problems.length);
  return {
    at: new Date().toISOString(), projects: list, heads: heads.length, history: opts.history !== false, revisions: sum((p) => p.revisions), blobRefs: refs.length, outputs: outputs.length,
    manifests: manifests.size, blobs: blobCount, files: sum((p) => p.files), bytes: sum((p) => p.bytes), problems, ok: problems === 0, ms: Date.now() - t0,
  };
}

export function renderStoreCheck(r: StoreCheck): string {
  const lines = [
    `Store check ${r.at}: ${r.heads} head(s), ${r.history ? `${r.revisions} revision(s)` : "history NOT checked (--heads-only)"}, ${r.outputs} run output(s), ${r.blobRefs} step blob(s); ${r.manifests} manifest(s), ${r.blobs} blob(s) checked; ${r.files} file(s) at the heads, ${(r.bytes / 1048576).toFixed(1)} MiB; ${(r.ms / 1000).toFixed(1)} s`,
  ];
  for (const p of r.projects) {
    lines.push(`  ${p.problems.length ? "PROBLEM" : "ok     "} ${p.tenant}/${p.workspace}: ${p.files} file(s), ${p.revisions} revision(s), ${p.outputs} run output(s)${p.problems.length ? `, ${p.problems.length} problem(s)` : ""}`);
    for (const x of p.problems.slice(0, 20)) lines.push(`      ${x.what}${x.path ? ` ${x.path}` : ""}${x.sha ? ` (${x.sha.slice(0, 12)}…)` : ""} — ${x.where}${x.detail ? `: ${x.detail}` : ""}`);
    if (p.problems.length > 20) lines.push(`      … and ${p.problems.length - 20} more`);
  }
  lines.push(
    !r.ok ? `NOT WHOLE: ${r.problems} problem(s).`
      : r.history ? "WHOLE: every head, retained revision, run output and step blob resolves in the store."
      : "HEADS WHOLE: every current head, run output and step blob resolves; retained history was not checked.",
  );
  return lines.join("\n") + "\n";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const value = (n: string) => {
    const i = argv.indexOf(`--${n}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (!process.env.FOLDRUN_DATABASE_URL) {
    console.error("this needs the database: FOLDRUN_DATABASE_URL is not set");
    process.exit(64);
  }
  const { blobStore } = await import("../../foldrun-core/src/blob-store.ts");
  const { pgRevisionStore } = await import("../src/revision-store-pg.ts");
  const { db } = await import("../src/db.ts");
  const pool = db();
  if (!pool) {
    console.error("no database pool");
    process.exit(64);
  }
  await verifyProjectMoveRestore(blobStore());
  const rows = (await pool.query<{ tenant: string; workspace: string; run_id: string; agent: string; manifest: string }>("SELECT tenant, workspace, run_id, agent, manifest FROM run_outputs")).rows;
  // A run step's blobs named straight from its rows (captured calls, test-mode writes), chosen by kind.
  const steps = (await pool.query<StepRow>(
    "SELECT tenant, workspace, run_id, kind, ref, data FROM run_step_state WHERE kind = ANY($1::text[])",
    [[...STEP_BLOB_KINDS]],
  )).rows;
  const { refs: stepRefs, malformed } = stepBlobRefs(steps);
  const r = await checkStore(
    { blobs: blobStore(), revisions: pgRevisionStore() },
    {
      blobRefs: stepRefs,
      malformed,
      tenants: value("tenant")?.split(",").map((s) => s.trim()).filter(Boolean),
      history: !argv.includes("--heads-only"),
      outputs: rows.map((o) => ({ tenant: o.tenant, workspace: o.workspace, runId: o.run_id, agent: o.agent, manifest: o.manifest })),
    },
  );
  const text = argv.includes("--json") ? JSON.stringify(r, null, 2) + "\n" : renderStoreCheck(r);
  // Exit only once stdout has taken it all: a piped report is evidence (Codex review).
  await new Promise<void>((done) => process.stdout.write(text, () => done()));
  process.exit(r.ok ? 0 : 1);
}
