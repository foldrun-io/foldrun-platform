// A project's linked repository (FOL-767): which of its team's connections,
// which repository there, and which branch is the project's.
//
// Kept in the project's own folder as `.repo.json`, a platform file
// (core store.ts PLATFORM_FILES): a deploy never touches it, an export
// leaves it out, a rename carries it with the folder and a delete takes it
// away, so a new project given an old name never inherits a link. Nothing
// secret is in it: the connection's id, the repository's name and id, the
// branch, source folder, deployment preference, who linked it and when.

import { randomBytes } from "node:crypto";
import { replaceSource } from "../../foldrun-core/src/deploy-journal.ts";
import { newRevisionId } from "../../foldrun-core/src/history.ts";
import { withSourceLock } from "../../foldrun-core/src/source-lock.ts";
import fs from "node:fs";
import path from "node:path";
import { workspaceDir, listWorkspaces } from "../../foldrun-core/src/store.ts";
import { snapshotPathProblem } from "../../foldrun-core/src/snapshot-archive.ts";
import { writeFileWhole } from "./data-lock.ts";

export interface RepoLink {
  connectionId: string;
  provider: "github" | "gitlab";
  /** owner/name (GitHub), group/…/name (GitLab). */
  repo: string;
  /** The provider's id for it, so a rename there still finds it. */
  repoId: string;
  branch: string;
  path?: string;
  deployOnPush?: boolean;
  /** Who linked it (an address) and when. */
  linkedBy: string;
  linkedAt: string;
}

export const REPO_LINK_FILE = ".repo.json";

/** A repository's full name: owner/name, or GitLab's group/subgroup/name. */
const NAME_SHAPE = /^[A-Za-z0-9_.-]{1,100}(\/[A-Za-z0-9_.-]{1,100}){1,20}$/;
/** …and never a `.` or `..` part, which a URL would resolve away (to another API path). */
export const REPO_NAME = { test: (v: string) => NAME_SHAPE.test(v) && v.split("/").every((p) => p !== "." && p !== "..") };
/** A git branch name a person can type (git check-ref-format, held tighter). */
export function branchProblem(b: string): string | null {
  if (!b || b.length > 255) return "a branch name is 1 to 255 characters";
  if (!/^[A-Za-z0-9._\/-]+$/.test(b)) return "a branch name is letters, digits, dots, dashes, underscores and slashes";
  if (b.startsWith("/") || b.endsWith("/") || b.endsWith(".") || b.endsWith(".lock") || b.includes("..") || b.includes("//") || b.startsWith("-") || b.split("/").some((p) => p.startsWith("."))) return "not a valid git branch name";
  return null;
}

/** An empty path selects the repository root. */
export function validRepoFolder(value: unknown): value is string {
  return typeof value === "string" && (value === "" || (!value.includes(":") && snapshotPathProblem(value) === null));
}

const file = (tenant: string, workspace: string) => path.join(workspaceDir(tenant, workspace), REPO_LINK_FILE);

export function isRepoLink(v: unknown): v is RepoLink {
  const r = v as RepoLink;
  return !!r && typeof r === "object" && typeof r.connectionId === "string" && (r.provider === "github" || r.provider === "gitlab") && typeof r.repo === "string" && REPO_NAME.test(r.repo) && typeof r.repoId === "string" && typeof r.branch === "string" && branchProblem(r.branch) === null && (r.path === undefined || validRepoFolder(r.path)) && (r.deployOnPush === undefined || typeof r.deployOnPush === "boolean") && typeof r.linkedBy === "string" && typeof r.linkedAt === "string";
}

/** The project's link, or null (none, or a file that does not read as one). */
export function readRepoLink(tenant: string, workspace: string, strict = false): RepoLink | null {
  try {
    const v = JSON.parse(fs.readFileSync(file(tenant, workspace), "utf8")) as unknown;
    if (isRepoLink(v)) return v;
    if (strict) throw new Error("Project repository link is unreadable");
    return null;
  } catch (error) {
    if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

/** Link the project (replacing any link it had). Into a project that exists, never making one. */
export function writeRepoLink(tenant: string, workspace: string, link: RepoLink): void {
  if (!isRepoLink(link)) throw Object.assign(new Error("not a repository link"), { status: 400 });
  const dir = workspaceDir(tenant, workspace);
  if (!fs.existsSync(dir)) throw Object.assign(new Error(`project ${workspace} not found`), { status: 404 });
  writeFileWhole(file(tenant, workspace), JSON.stringify(link, null, 2));
}

/** Unlink the project. Answers whether it had a link. */
export function clearRepoLink(tenant: string, workspace: string, by = "system"): boolean {
  if (!fs.existsSync(file(tenant, workspace))) return false;
  replaceSource(workspaceDir(tenant, workspace), [REPO_LINK_FILE], [], new Map(), {
    tenant, scope: workspace, files: [], meta: {
      id: newRevisionId(), operationId: randomBytes(12).toString("hex"), commit: null,
      by, message: "Return Project source to the Organization repository", forceRevision: true,
    },
  });
  return true;
}

/** A connection went: every project of the team linked through it is unlinked. Answers which. */
export async function clearLinksOfConnection(tenant: string, connectionId: string, by = "system"): Promise<string[]> {
  const gone: string[] = [];
  for (const w of listWorkspaces(tenant)) {
    await withSourceLock(tenant, w.name, async () => {
      const link = readRepoLink(tenant, w.name, true);
      if (link?.connectionId === connectionId && clearRepoLink(tenant, w.name, by)) gone.push(w.name);
    });
  }
  return gone;
}
