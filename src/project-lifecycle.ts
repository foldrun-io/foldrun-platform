// A project operation owns its names until its last cleanup step completes.
// Callers publish and retire the intent while holding both source locks.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { assertSafeName } from "../../foldrun-core/src/store.ts";
import { markPut, markList, markDelete, marksInDatabase } from "./marks.ts";

export interface ProjectOperation {
  id: string;
  tenant: string;
  project: string;
  to: string | null;
  actor: string;
  webhookFlows: string[];
  phase: string;
}

const directory = (tenant: string) => {
  assertSafeName(tenant, "tenant");
  return path.join(dataRoot(), ".project-operations", tenant);
};
function sync(dir: string) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function projectOperations(tenant: string): ProjectOperation[] {
  if (marksInDatabase()) return markList<ProjectOperation>(tenant, "project-lifecycle").map(r => r.data);
  const dir = directory(tenant);
  let files: string[];
  try { files = fs.readdirSync(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  return files.filter(f => f.endsWith(".json")).map(f => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
}

export function projectOperation(tenant: string, name: string) {
  return projectOperations(tenant).find(op => op.project === name || op.to === name);
}

export function saveProjectOperation(op: ProjectOperation) {
  assertSafeName(op.project, "project");
  if (marksInDatabase()) return markPut(op.tenant, "project-lifecycle", op.project, op);
  const dir = directory(op.tenant);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  sync(path.dirname(dir));
  sync(dataRoot());
  const temp = path.join(dir, randomUUID() + ".tmp");
  fs.writeFileSync(temp, JSON.stringify(op), { mode: 0o600, flag: "wx", flush: true });
  fs.renameSync(temp, path.join(dir, op.project + ".json"));
  sync(dir);
}

export function finishProjectOperation(op: ProjectOperation) {
  if (marksInDatabase()) return markDelete(op.tenant, "project-lifecycle", op.project);
  const dir = directory(op.tenant);
  fs.unlinkSync(path.join(dir, op.project + ".json"));
  sync(dir);
}
