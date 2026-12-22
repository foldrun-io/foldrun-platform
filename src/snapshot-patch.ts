// A snapshot step's patch (Part B3): what the step changed in the folder it
// was sent, as a git patch the person applies (`git apply`).
//
// Made in the still-held pod, after the agent is done, by this script — git
// is in the runner image, not the worker's. Against a FRESH copy of what the
// step was handed (sent in again now, so nothing the agent did can move the
// base), with a controlled git: no system or global config, no external diff
// or textconv, no renames, CRLF as it is. The agent's folder is copied first
// and checked for links and special files on that copy, so a swap after the
// check cannot reach the patch. The patch stays in the pod's job folder
// (root's, not the agent's) and is fetched with `kubectl cp`, byte for byte.
//
// Then, on the worker, placeSnapshotPatch puts it at outputs/snapshot.patch
// in the copied-out tree — over anything the agent wrote by that name — with
// outputs/snapshot.json saying what it holds, or why there is none. A patch
// that could not be made is "unavailable", never an empty patch: an empty
// one means the step changed nothing.

import fs from "node:fs";
import path from "node:path";
import { packSnapshot } from "../../foldrun-core/src/snapshot-archive.ts";
import { snapshotEntries } from "./snapshots.ts";
import { archiveRunOutputs, dropRunAgentOutputs, runOutputsVolumeDir } from "../../foldrun-core/src/run-outputs.ts";
import { allowedBack } from "../../foldrun-core/src/run-container.ts";
import type { RefusedOutput } from "../../foldrun-core/src/store.ts";

type Kc = (args: string[], input?: string, timeoutMs?: number) => Promise<{ status: number | null; out: string }>;

/** The most a patch may be; past it the patch is not kept. */
export const SNAPSHOT_PATCH_MAX = 20 * 1024 * 1024;
const OUT = "/opt/runner/snapout";

/** The script. $1: the agent's folder, $2: the workspace root (/workspace), $3: where the patch goes, $4: "tree" to
 *  also keep the whole tree after the step (a shared-agent turn, FOL-550). Base archive (base64) on stdin. */
export const SNAPSHOT_PATCH_SH = `set -eu
W="$2/$1/snapshot"
D=$(mktemp -d)
O="$3"
rm -rf "$O"; mkdir -p "$O"; chmod 700 "$O"
# Our repository lives OUTSIDE the tree it reads: nothing in the folder — a
# .git/config with hooks or an fsmonitor — can become git's own config.
export HOME="$D" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_DIR="$D/git" GIT_WORK_TREE="$D/r"
g() { git -c core.autocrlf=false -c core.safecrlf=false -c core.quotepath=off -c core.fileMode=true -c core.hooksPath=/dev/null -c user.name=foldrun -c user.email=foldrun@localhost "$@"; }
mkdir "$D/r"
g init -q
# The folder's own .gitattributes may not change a byte: no eol or text
# normalisation, no filters, no encodings (info/attributes outranks the tree's).
printf '* -text !eol -filter -ident !working-tree-encoding !diff !merge\n' > "$D/git/info/attributes"
# What tools leave behind when the agent runs them (pytest, npm install, a
# venv) is not part of the change, even in a folder whose own .gitignore
# does not say so. Only NEW files: one the person already tracks under these
# names is in the base, so its changes still show.
printf '__pycache__/\n*.py[cod]\n.pytest_cache/\n.mypy_cache/\n.ruff_cache/\nnode_modules/\n.venv/\n' > "$D/git/info/exclude"
# Through files, not pipes: sh has no pipefail, so a failed half of a pipe
# would pass as a short archive (Codex). set -e then checks every step.
base64 -d > "$D/base.tgz"
tar xzf "$D/base.tgz" -C "$D/r" --no-same-owner
g add -A -f
g commit -q --no-verify --allow-empty -m base
find "$D/r" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
# The folder itself, never through a link: its real path must be where it is
# (the agent could have put a link to anywhere in the pod in its place).
if [ -e "$W" ] || [ -L "$W" ]; then
  if [ "$(realpath -e "$W" 2>/dev/null)" != "$(realpath -e "$2")/$1/snapshot" ] || [ ! -d "$W" ]; then echo "FOLDRUN_SNAPSHOT_REFUSED snapshot/ is not a plain folder any more (a link, or a file)"; exit 0; fi
  (cd "$W" && tar cf "$D/agent.tar" --exclude=.git .)
  tar xf "$D/agent.tar" -C "$D/r" --no-same-owner --no-same-permissions
fi
L=$(find "$D/r" ! -type f ! -type d -print | sed "s|^$D/r/||" | head -5 | tr '\\n' ' ')
if [ -n "$L" ]; then echo "FOLDRUN_SNAPSHOT_REFUSED links or special files in snapshot/: $L"; exit 0; fi
g add -A
timeout 120 git -c core.quotepath=off diff --cached --binary --no-renames --no-ext-diff --no-textconv > "$O/snapshot.patch"
# What it touches, machine-readable (status NUL path NUL): no quoting to undo.
timeout 60 git diff --cached --name-status -z --no-renames > "$O/names"
# A shared-agent turn keeps the tree it left (FOL-550): what was added to the
# index above, as a plain tar of a TREE (no commit, so no pax header), modes
# 0644/0755 only. Read back on the worker by the strict snapshot reader.
if [ "\${4:-}" = tree ]; then
  T=$(g write-tree)
  timeout 120 git -c tar.umask=022 archive --format=tar "$T" > "$O/after.tar"
fi
echo "FOLDRUN_SNAPSHOT_OK $(wc -c < "$O/snapshot.patch")"
rm -rf "$D"
`;

export interface PatchSummary {
  added: string[];
  modified: string[];
  deleted: string[];
}
export type PatchResult = { ok: true; file: string; bytes: number; summary: PatchSummary; tree?: string } | { ok: false; reason: string };

export async function makeSnapshotPatch(kc: Kc, ns: string, pod: string, staging: string, tenant: string, workspace: string, id: string, agentRel: string, keepTree = false): Promise<PatchResult> {
  try {
    const entries = await snapshotEntries(tenant, workspace, id);
    const base = packSnapshot(entries).archive.toString("base64");
    const ran = await kc(["exec", "-i", "-n", ns, pod, "--", "sh", "-c", SNAPSHOT_PATCH_SH, "sh", agentRel, "/workspace", OUT, ...(keepTree ? ["tree"] : [])], base, 180_000);
    const refused = /FOLDRUN_SNAPSHOT_REFUSED (.*)/.exec(ran.out);
    if (refused) return { ok: false, reason: refused[1]!.trim() };
    const made = /FOLDRUN_SNAPSHOT_OK (\d+)/.exec(ran.out);
    if (ran.status !== 0 || !made) return { ok: false, reason: `the patch could not be made: ${ran.out.trim().split("\n").slice(-3).join(" ").slice(0, 300) || `exit ${ran.status}`}` };
    const bytes = Number(made[1]);
    if (bytes > SNAPSHOT_PATCH_MAX) return { ok: false, reason: `the patch is ${bytes} bytes — the most kept is ${SNAPSHOT_PATCH_MAX}` };
    const local = path.join(staging, "snapshot.patch");
    const got = await kc(["cp", `${ns}/${pod}:${OUT}/snapshot.patch`, local], undefined, 120_000);
    if (got.status !== 0 || !fs.existsSync(local)) return { ok: false, reason: `the patch could not be fetched: ${got.out.trim().slice(0, 200)}` };
    const size = fs.statSync(local).size;
    if (size !== bytes) return { ok: false, reason: `the patch came back ${size} bytes, not ${bytes}` };
    const names = path.join(staging, "snapshot.names");
    const gotNames = await kc(["cp", `${ns}/${pod}:${OUT}/names`, names], undefined, 60_000);
    if (gotNames.status !== 0 || !fs.existsSync(names)) return { ok: false, reason: "the patch's file list could not be fetched" };
    // The tree a shared-agent turn left: fetched beside the patch; not having it costs only the next revision.
    let tree: string | undefined;
    if (keepTree) {
      const t = path.join(staging, "snapshot.after.tar");
      const gotTree = await kc(["cp", `${ns}/${pod}:${OUT}/after.tar`, t], undefined, 180_000);
      if (gotTree.status === 0 && fs.existsSync(t)) tree = t;
    }
    return { ok: true, file: local, bytes, summary: parseNameStatus(fs.readFileSync(names)), ...(tree ? { tree } : {}) };
  } catch (err) {
    return { ok: false, reason: `the patch could not be made: ${(err as Error).message.slice(0, 300)}` };
  }
}

/** `git diff --name-status -z`: status NUL path NUL, repeated. */
export function parseNameStatus(raw: Buffer): PatchSummary {
  const out: PatchSummary = { added: [], modified: [], deleted: [] };
  const parts = raw.toString("utf8").split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i]!;
    const file = parts[i + 1]!;
    if (status.startsWith("A")) out.added.push(file);
    else if (status.startsWith("D")) out.deleted.push(file);
    else out.modified.push(file);
  }
  return out;
}

/** The name a snapshot step's outputs are archived under in its run — the
 *  agent's (a snapshot run is one step) — or null when the step has none to
 *  keep for itself (not a snapshot step, or no run or account). */
export function snapshotKey(args: { snapshot?: { id: string }; runId?: string; tenant?: string; input: { agentRel: string } }): string | null {
  if (!args.snapshot || !args.runId || !args.tenant) return null;
  return path.basename(args.input.agentRel);
}

/**
 * What keepSnapshotOutputs should filter a step's outputs by: nothing for a
 * fresh pod, or one staged since FOL-496 (it was handed no outputs/, so its
 * record names none there — and everything in it is this run's); on a
 * re-attach to an older pod, its record, or null when there is none.
 */
export function legacyHandedIn(resuming: unknown, baseline: string | Record<string, string> | undefined, agentRel: string): Record<string, string> | null | undefined {
  if (!resuming) return undefined;
  if (typeof baseline !== "object") return null;
  const under = `${agentRel.replaceAll("\\", "/").replace(/\/$/, "")}/outputs/`;
  return Object.keys(baseline).some((k) => k.startsWith(under)) ? baseline : undefined;
}

/** What a snapshot run cannot do without: the patch, and what it says about it. */
export const SNAPSHOT_REQUIRED = ["snapshot.patch", "snapshot.json"] as const;

/** A snapshot step's fresh attempt starts from no outputs for its name
 *  (FOL-496): an earlier attempt's patch is never what the run returns when
 *  this one's is lost. */
export async function clearSnapshotOutputs(workspaceRoot: string, tenant: string, runId: string, key: string): Promise<void> {
  await dropRunAgentOutputs(tenant, path.basename(workspaceRoot), workspaceRoot, runId, key);
}

/** A snapshot step is staged without any agent's outputs/ from the project
 *  (FOL-496): those are other runs' work, and one left there would ride back
 *  in this run's outputs as if this step had made it. */
export function sharedOutputsPath(rel: string): boolean {
  return /^agents\/[^/]+\/outputs(\/|$)/.test(rel.replaceAll("\\", "/"));
}

/**
 * A snapshot step's outputs/ (patch included), copied out of the still-held
 * pod, archived for its own run under its own name (FOL-496) before the pod
 * is let go — the store when it is on, else runs/<run>/outputs/<name>/ on the
 * volume. Never into the project's shared agents/<agent>/outputs/, which every
 * parallel run of the agent shares (each run then archived another's patch).
 * What comes back is what the step's copy-back lets back (allowedBack: no
 * .git, node_modules, secret files, platform paths), regular files and
 * folders only: a link the agent left is not followed or kept.
 *
 * `handedIn`, for a re-attached pod: what it was handed (path → sha256), or
 * null when that is not known. A pod staged before FOL-496 was handed the
 * shared outputs/ — another run's files: only what it was not handed is
 * kept, and with no record only the patch and its summary.
 */
export async function keepSnapshotOutputs(
  wsOut: string,
  agentRel: string,
  workspaceRoot: string,
  tenant: string,
  runId: string,
  key: string,
  handedIn?: Record<string, string> | null,
): Promise<{ refused: RefusedOutput[]; missing: string[] }> {
  const tmp = fs.mkdtempSync(path.join(path.dirname(wsOut), "kept-outputs-"));
  try {
    const base = `${agentRel.replaceAll("\\", "/").replace(/\/$/, "")}/outputs`;
    // The copy-back's rules are asked of the path INSIDE outputs/, under a
    // stand-in agent: the agent's own name (`_review..v2`, `node_modules`)
    // is any name its folder may have, and must not decide what is kept
    // (FOL-552, Codex: `..` anywhere refused every file, silently).
    const asked = (r: string) => `agents/a/outputs${r.slice(base.length)}`;
    const copy = (from: string, dst: string, rel: string) => {
      for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        const r = `${rel}/${e.name}`;
        // A folder is asked as a folder too (".git/", ".secret-files/"): what
        // it holds would be refused, so it is not made at all.
        if (!allowedBack(asked(r)) || (e.isDirectory() && !allowedBack(`${asked(r)}/`))) continue;
        const s = path.join(from, e.name);
        const d = path.join(dst, e.name);
        if (e.isDirectory()) {
          fs.mkdirSync(d);
          copy(s, d, r);
        } else if (e.isFile()) {
          const vital = rel === base && (SNAPSHOT_REQUIRED as readonly string[]).includes(e.name);
          // On a re-attach only what the pod was not handed is this run's:
          // a file it was handed (changed or not) may be another run's, and
          // the record writes / for a backslash (hashTree), so a path with
          // one cannot be told apart there: both are left out.
          if (handedIn !== undefined && !vital && (handedIn === null || r.includes("\\") || Object.hasOwn(handedIn, r))) continue;
          // A copy, never a read into memory: the store's limits judge the size.
          fs.copyFileSync(s, d, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(d, 0o644);
        }
      }
    };
    const from = path.join(wsOut, agentRel, "outputs");
    if (!base.split("/").includes("..") && fs.existsSync(from) && fs.lstatSync(from).isDirectory()) copy(from, tmp, base);
    // What a snapshot run cannot do without, said when it is not in what is
    // archived (never "kept" because nothing was refused).
    const missing = SNAPSHOT_REQUIRED.filter((n) => !fs.existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ tmp, n)));
    const done = await archiveRunOutputs(tenant, path.basename(workspaceRoot), runId, key, tmp);
    if (done.where === "store") return { refused: done.refused, missing };
    // On the volume: copied beside the archive, then put in its place, so a
    // copy that stops half way is never what a reader sees.
    const to = runOutputsVolumeDir(workspaceRoot, runId, key);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // In the run's folder, not outputs/ (where it would read as an agent's).
    const next = fs.mkdtempSync(path.join(path.dirname(path.dirname(to)), ".outputs-next-"));
    try {
      // tmp holds only the plain files and folders written above.
      fs.cpSync(tmp, next, { recursive: true });
      fs.rmSync(to, { recursive: true, force: true });
      if (fs.readdirSync(next).length) fs.renameSync(next, to);
    } finally {
      fs.rmSync(next, { recursive: true, force: true });
    }
    return { refused: [], missing };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Put the patch (or why there is none) in the copied-out tree's
 * <agent>/outputs/, over whatever the agent left there by those names. The
 * trail's line comes back.
 */
export function placeSnapshotPatch(wsOut: string, agentRel: string, result: PatchResult): { ok: boolean; text: string } {
  const outputs = path.join(wsOut, agentRel, "outputs");
  // outputs/ itself must be a folder: a file or link the agent put in its
  // place goes (it would have thrown here and lost the whole copy-back — Codex).
  try {
    if (!fs.lstatSync(outputs).isDirectory()) fs.rmSync(outputs, { force: true });
  } catch {
    /* not there: made below */
  }
  // A link or folder the agent planted by these names is removed, not followed.
  fs.mkdirSync(outputs, { recursive: true });
  for (const n of ["snapshot.patch", "snapshot.json"]) fs.rmSync(path.join(outputs, n), { recursive: true, force: true });
  if (!result.ok) {
    // A marker in the patch's place, through the same copy-back (and so the
    // same revision) as a real one: an earlier run's patch — a re-run does not
    // clear outputs/ — must not read as this one's, and copy-back never
    // deletes. `git apply` refuses the marker; it never applies a stale change (Codex).
    fs.writeFileSync(path.join(outputs, "snapshot.patch"), `# foldrun: no patch for this run — ${result.reason.replace(/\n/g, " ")}\n`);
    fs.writeFileSync(path.join(outputs, "snapshot.json"), JSON.stringify({ status: "unavailable", reason: result.reason }, null, 2) + "\n");
    return { ok: false, text: `snapshot: no patch — ${result.reason}` };
  }
  const bytes = fs.readFileSync(result.file);
  const summary = result.summary;
  fs.writeFileSync(path.join(outputs, "snapshot.patch"), bytes);
  const changed = summary.added.length + summary.modified.length + summary.deleted.length;
  fs.writeFileSync(path.join(outputs, "snapshot.json"), JSON.stringify({ status: changed ? "changed" : "unchanged", bytes: result.bytes, ...summary }, null, 2) + "\n");
  return {
    ok: true,
    text: changed
      ? `snapshot: patch ready — ${summary.modified.length} changed, ${summary.added.length} added, ${summary.deleted.length} deleted (outputs/snapshot.patch)`
      : "snapshot: the step changed nothing in snapshot/",
  };
}
