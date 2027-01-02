// FOL-496: a snapshot step's outputs/ (its patch) are archived for its own
// run, under their own name, by the sandbox step — never through the
// project's shared agents/<agent>/outputs/, which parallel cloud jobs of one
// agent shared (each run then archived another run's patch).
//
//   node --test tests/snapshot-outputs-own.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearSnapshotOutputs, keepSnapshotOutputs, legacyHandedIn, sharedOutputsPath, snapshotKey } from "../src/snapshot-patch.ts";
import { listRunOutputs, localRunOutputStore, setRunOutputsBackend } from "../../foldrun-core/src/run-outputs.ts";
import { fsBlobStore } from "../../foldrun-core/src/blob-store.ts";
import { writeHandedIn } from "../../foldrun-core/src/run-container.ts";
import { setLocalDiskGate } from "../../foldrun-core/src/mirror-base.ts";
import { readRunOutput } from "../../foldrun-core/src/run-outputs.ts";

const walk = (d: string, rel = ""): string[] =>
  fs.readdirSync(path.join(d, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d, path.join(rel, e.name)) : [path.join(rel, e.name)])).sort();

// No outputs store is registered in this process: outputs are kept on the
// volume, at runs/<run>/outputs/<name>/ — the same place the runner's archive
// writes when the store is off.
function tree() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-snapown-"));
  const ws = path.join(base, "ws");
  fs.mkdirSync(path.join(ws, "agents/coder/outputs"), { recursive: true });
  const out = (tag: string) => {
    const o = path.join(base, `out-${tag}`, "out");
    fs.mkdirSync(path.join(o, "agents/coder/outputs/sub"), { recursive: true });
    fs.writeFileSync(path.join(o, "agents/coder/outputs/snapshot.patch"), `patch of ${tag}\n`);
    fs.writeFileSync(path.join(o, "agents/coder/outputs/sub/notes.md"), `notes of ${tag}\n`);
    return o;
  };
  const kept = (run: string, key = "coder") => path.join(ws, "runs", run, "outputs", key);
  return { base, ws, out, kept };
}

test("two runs of one agent: each keeps its own patch under its run, and the shared outputs/ is never written", async () => {
  const { base, ws, out, kept } = tree();
  await keepSnapshotOutputs(out("run-a"), "agents/coder", ws, "acme", "run-a", "coder");
  await keepSnapshotOutputs(out("run-b"), "agents/coder", ws, "acme", "run-b", "coder");
  assert.equal(fs.readFileSync(path.join(kept("run-a"), "snapshot.patch"), "utf8"), "patch of run-a\n");
  assert.equal(fs.readFileSync(path.join(kept("run-b"), "snapshot.patch"), "utf8"), "patch of run-b\n");
  assert.equal(fs.readFileSync(path.join(kept("run-b"), "sub/notes.md"), "utf8"), "notes of run-b\n", "folders come too");
  assert.deepEqual(fs.readdirSync(path.join(ws, "agents/coder/outputs")), [], "the shared folder is untouched");
  fs.rmSync(base, { recursive: true, force: true });
});

test("links are not followed or kept, and what the copy-back refuses (.git, node_modules, secret files) stays out", async () => {
  const { base, ws, out, kept } = tree();
  const o = out("run-a");
  const secret = path.join(base, "outside.txt");
  fs.writeFileSync(secret, "not the run's");
  fs.symlinkSync(secret, path.join(o, "agents/coder/outputs/link.txt"));
  fs.symlinkSync(base, path.join(o, "agents/coder/outputs/linkdir"));
  for (const d of [".git", "node_modules", ".secret-files"]) {
    fs.mkdirSync(path.join(o, "agents/coder/outputs/sub", d), { recursive: true });
    fs.writeFileSync(path.join(o, "agents/coder/outputs/sub", d, "x"), "denied");
  }
  await keepSnapshotOutputs(o, "agents/coder", ws, "acme", "run-a", "coder");
  const got = fs.readdirSync(kept("run-a"), { recursive: true }).map(String).sort();
  assert.deepEqual(got, ["snapshot.patch", "sub", path.join("sub", "notes.md")]);
  fs.rmSync(base, { recursive: true, force: true });
});

test("the volume copy is put in place whole: nothing half-copied, and nothing else in the run's outputs/", async () => {
  const { base, ws, out, kept } = tree();
  await keepSnapshotOutputs(out("one"), "agents/coder", ws, "acme", "run-a", "coder");
  assert.deepEqual(fs.readdirSync(path.join(ws, "runs/run-a/outputs")), ["coder"], "no temporary folder beside it");
  assert.deepEqual(fs.readdirSync(path.join(ws, "runs/run-a")).sort(), ["outputs"], "and none left in the run's folder");
  fs.rmSync(base, { recursive: true, force: true });
});

test("with the outputs store on: kept there, under the run, never on the volume", async () => {
  const { base, ws, out, kept } = tree();
  setRunOutputsBackend({ blobs: fsBlobStore(path.join(base, "objects")), store: localRunOutputStore(path.join(base, "records")), enabled: () => true, fileMaxBytes: () => 0, runMaxBytes: () => 0 });
  try {
    const r = await keepSnapshotOutputs(out("run-a"), "agents/coder", ws, "acme", "run-a", "coder");
    assert.deepEqual(r.refused, []);
    assert.deepEqual((await listRunOutputs("acme", "ws", "run-a")).map((f) => `${f.agent}/${f.path}`).sort(), ["coder/snapshot.patch", "coder/sub/notes.md"]);
    assert.equal(fs.existsSync(kept("run-a")), false);
  } finally {
    setRunOutputsBackend(null);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("FOL-552: on a pod-local worker with the store on, an agent named as its folder may be (_reviewer, a space, non-ASCII) keeps its patch; a fresh attempt clears it", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-snapown-"));
  const ws = path.join(base, "ws");
  fs.mkdirSync(ws, { recursive: true });
  setRunOutputsBackend({ blobs: fsBlobStore(path.join(base, "objects")), store: localRunOutputStore(path.join(base, "records")), enabled: () => true, fileMaxBytes: () => 0, runMaxBytes: () => 0 });
  setLocalDiskGate(() => true);
  try {
    for (const agent of ["_reviewer", "code reviewer", "résumé", "_review..v2", "node_modules", ".git"]) {
      const o = path.join(base, `out-${agent}`);
      fs.mkdirSync(path.join(o, "agents", agent, "outputs"), { recursive: true });
      fs.writeFileSync(path.join(o, "agents", agent, "outputs", "snapshot.patch"), `patch of ${agent}\n`);
      const key = snapshotKey({ snapshot: { id: "s" }, runId: "run-a", tenant: "acme", input: { agentRel: `agents/${agent}` } })!;
      assert.equal(key, agent);
      fs.writeFileSync(path.join(o, "agents", agent, "outputs", "snapshot.json"), "{}");
      fs.mkdirSync(path.join(o, "agents", agent, "outputs", "node_modules"));
      fs.writeFileSync(path.join(o, "agents", agent, "outputs", "node_modules", "x.js"), "not an output");
      const r = await keepSnapshotOutputs(o, `agents/${agent}`, ws, "acme", "run-a", key);
      assert.deepEqual(r.refused, []);
      assert.deepEqual(r.missing, [], agent);
      assert.equal(await readRunOutput("acme", "ws", "run-a", agent, "node_modules/x.js"), null, "the copy-back's rules still hold inside outputs/");
      assert.equal((await readRunOutput("acme", "ws", "run-a", agent, "snapshot.patch"))?.toString(), `patch of ${agent}\n`, agent);
    }
    assert.equal(fs.existsSync(path.join(ws, "runs")), false, "nothing on the pod's own disk");
    await clearSnapshotOutputs(ws, "acme", "run-a", "_reviewer");
    assert.equal(await readRunOutput("acme", "ws", "run-a", "_reviewer", "snapshot.patch"), null, "a fresh attempt starts from none");
    assert.deepEqual([...new Set((await listRunOutputs("acme", "ws", "run-a")).map((f) => f.agent))].sort(), [".git", "_review..v2", "code reviewer", "node_modules", "résumé"]);
  } finally {
    setLocalDiskGate(null);
    setRunOutputsBackend(null);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("a re-run replaces the earlier attempt's outputs, and a fresh attempt's clear leaves none", async () => {
  const { base, ws, out, kept } = tree();
  await keepSnapshotOutputs(out("one"), "agents/coder", ws, "acme", "run-a", "coder");
  fs.writeFileSync(path.join(kept("run-a"), "stale.txt"), "from an earlier attempt");
  await keepSnapshotOutputs(out("two"), "agents/coder", ws, "acme", "run-a", "coder");
  assert.equal(fs.existsSync(path.join(kept("run-a"), "stale.txt")), false);
  assert.equal(fs.readFileSync(path.join(kept("run-a"), "snapshot.patch"), "utf8"), "patch of two\n");
  await keepSnapshotOutputs(out("other"), "agents/coder", ws, "acme", "run-b", "coder");
  await clearSnapshotOutputs(ws, "acme", "run-a", "coder");
  assert.equal(fs.existsSync(kept("run-a")), false, "cleared");
  assert.ok(fs.existsSync(kept("run-b")), "another run's are not");
  fs.rmSync(base, { recursive: true, force: true });
});

test("outputs/ that is a link, or missing, keeps nothing — never what it points at", async () => {
  const { base, ws, kept } = tree();
  const o = path.join(base, "x", "out");
  fs.mkdirSync(path.join(o, "agents/coder"), { recursive: true });
  fs.symlinkSync(base, path.join(o, "agents/coder/outputs"));
  await keepSnapshotOutputs(o, "agents/coder", ws, "acme", "run-x", "coder");
  assert.equal(fs.existsSync(kept("run-x")), false);
  const none = path.join(base, "y", "out");
  fs.mkdirSync(none, { recursive: true });
  await keepSnapshotOutputs(none, "agents/coder", ws, "acme", "run-y", "coder");
  assert.equal(fs.existsSync(kept("run-y")), false);
  fs.rmSync(base, { recursive: true, force: true });
});

test("snapshotKey and sharedOutputsPath", () => {
  const input = { agentRel: "agents/coder" };
  assert.equal(snapshotKey({ input }), null, "not a snapshot step");
  assert.equal(snapshotKey({ input, snapshot: { id: "a" }, tenant: "acme" }), null, "no run");
  assert.equal(snapshotKey({ input, snapshot: { id: "a" }, runId: "r", tenant: "acme" }), "coder", "the agent's name: a snapshot run is one step");
  for (const p of ["agents/coder/outputs", "agents/coder/outputs/x.md", "agents/other/outputs/a/b"]) assert.equal(sharedOutputsPath(p), true, p);
  for (const p of ["agents/coder", "agents/coder/agent.md", "agents/coder/outputsx", "knowledge/agents/coder/outputs/x", "agents/coder/memory/outputs/x"]) assert.equal(sharedOutputsPath(p), false, p);
});

test("the k8s step stages no shared outputs/ for a snapshot step, and clears its name on a fresh attempt", () => {
  const src = fs.readFileSync(new URL("../src/run-k8s.ts", import.meta.url), "utf8");
  assert.match(src, /const skipStaged = \(rel: string\) => isPlatformPath\(rel\) \|\| retiredScriptPath\(rel\) \|\| Boolean\(args\.snapshot && sharedOutputsPath\(rel\)\) \|\| leftOut\.paths\.has\(rel\);/);
  assert.match(src, /stageFromHead\(args\.tenant, .*, wsIn, skipStaged\)/);
  assert.match(src, /copyForStep\(args\.workspaceRoot, wsIn, skipStaged\)/);
  assert.match(src, /if \(!resuming\) \{[\s\S]{0,300}?if \(clearKey\) await clearSnapshotOutputs\(/);
});

async function k8sStep(opts: { cp: "ok" | "fail"; fileCap?: number; handedIn?: Record<string, string> | null; ackFails?: boolean; podExtra?: Record<string, string> }) {
  // The real runStepInK8s, resuming a held pod, against a STUB kubectl (as
  // run-k8s.test.ts's FOL-374 tests): the pod's /workspace holds the agent's
  // outputs/ and a file elsewhere.
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-snapk8s-"));
  const ws = path.join(dir, "ws");
  fs.mkdirSync(path.join(ws, "agents/coder/outputs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "agents/coder/outputs/theirs.md"), "another run's\n");
  const pod = path.join(dir, "podws");
  fs.mkdirSync(path.join(pod, "agents/coder/outputs"), { recursive: true });
  fs.writeFileSync(path.join(pod, "agents/coder/outputs/notes.md"), "this run's notes\n");
  for (const [f, body] of Object.entries(opts.podExtra ?? {})) fs.writeFileSync(path.join(pod, f), body);
  fs.mkdirSync(path.join(pod, "state"), { recursive: true });
  fs.writeFileSync(path.join(pod, "state/elsewhere.txt"), "not given back\n");
  // What the first driver noted the held pod was handed: nothing (a pod
  // staged after FOL-496), unless the test says otherwise.
  const handed = opts.handedIn === undefined ? {} : opts.handedIn;
  if (handed) await writeHandedIn(ws, "run-snap-1", "foldrun-run-held", handed);
  fs.writeFileSync(path.join(dir, "log"), JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0 }) + "\n");
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  get) case "$*" in *jsonpath*) printf Running ;; *) echo '{"status":{"phase":"Running"}}' ;; esac ;;
  exec) case "$*" in *"cat /opt/runner/job/exit"*) echo 0 ;; *"tar -cf -"*) ${opts.cp === "ok" ? `tar -cf - -C "${pod}" .` : `echo "error: unable to upgrade connection" >&2; exit 1`} ;; *"/opt/runner/job/ack"*) ${opts.ackFails ? "exit 1;" : ""} if [ -f "${ws}/runs/run-snap-1/sandbox/foldrun-run-held.json" ]; then echo held > "${dir}/ack-saw"; fi ;; esac ;;
  logs) case "$2" in -f) exec sleep 30 ;; esac; cat "${dir}/log" ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE", "FOLDRUN_K8S_EXIT_WATCH_MS", "FOLDRUN_K8S_EXIT_GRACE_MS"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img", FOLDRUN_K8S_EXIT_WATCH_MS: "50", FOLDRUN_K8S_EXIT_GRACE_MS: "0" });
  const said: string[] = [];
  if (opts.fileCap !== undefined) setRunOutputsBackend({ blobs: fsBlobStore(path.join(dir, "objects")), store: localRunOutputStore(path.join(dir, "records")), enabled: () => true, fileMaxBytes: () => opts.fileCap!, runMaxBytes: () => 0 });
  try {
    const out = await runStepInK8s({
      workspaceRoot: ws,
      libraryRoot: path.join(dir, "library"),
      tenant: "acme",
      runId: "run-snap-1",
      snapshot: { id: "a".repeat(64) },
      input: { agentRel: "agents/coder" } as never,
      env: {},
      emit: (type, text) => void said.push(`${type}: ${text}`),
      resume: { ref: "foldrun-run-held", consumed: 0 },
    });
    const kept = path.join(ws, "runs/run-snap-1/outputs/coder");
    const files = fs.existsSync(kept) ? fs.readdirSync(kept).sort() : null;
    const ackSawRecord = fs.existsSync(path.join(dir, "ack-saw"));
    const recordAfter = fs.existsSync(path.join(ws, "runs/run-snap-1/sandbox/foldrun-run-held.json"));
    return { out, said, files, ackSawRecord, recordAfter, notes: files?.includes("notes.md") ? fs.readFileSync(path.join(kept, "notes.md"), "utf8") : null, shared: fs.readdirSync(path.join(ws, "agents/coder/outputs")).sort(), elsewhere: fs.existsSync(path.join(ws, "state/elsewhere.txt")) };
  } finally {
    if (opts.fileCap !== undefined) setRunOutputsBackend(null);
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the k8s step: a snapshot step's outputs are archived for its run under its name, before the pod goes; nothing reaches the project", async () => {
  const r = await k8sStep({ cp: "ok" });
  assert.equal(r.out.status, "completed", r.said.join(" | "));
  assert.ok(r.files?.includes("notes.md") && r.files.includes("snapshot.json"), `its own outputs, with the patch's summary (or why there is none): ${r.files}`);
  assert.ok(!r.files?.includes("theirs.md"), "never the shared folder's");
  assert.equal(r.notes, "this run's notes\n");
  assert.deepEqual(r.shared, ["theirs.md"], "the shared outputs/ is never written");
  assert.equal(r.elsewhere, false, "nothing else comes back");
});

test("the k8s step: a snapshot step whose outputs could not be copied out fails, and says so", async () => {
  const r = await k8sStep({ cp: "fail" });
  assert.equal(r.out.status, "failed");
  assert.match(r.out.reason ?? "", /outputs \(its patch\) could not be copied out/);
  assert.equal(r.files, null);
});

test("the k8s step: a patch the store will not keep fails the step, and every refusal rides back to be noted on the run", async () => {
  // A cap smaller than snapshot.json: the patch's summary is refused.
  const r = await k8sStep({ cp: "ok", fileCap: 10 });
  assert.equal(r.out.status, "failed", r.said.join(" | "));
  assert.match(r.out.reason ?? "", /the step's patch could not be kept: .*snapshot\.json/);
  assert.ok(r.out.outputsRefused?.some((x) => x.path === "snapshot.json" && x.reason === "file-cap"), JSON.stringify(r.out.outputsRefused));
  assert.ok(r.out.outputsRefused?.some((x) => x.path === "notes.md"), "the others too, for the run's record");
});

test("a re-attached pod (handed the shared outputs/ before FOL-496): what is still as handed is left out; with no record, only the patch and its summary", async () => {
  const { base, ws, out, kept } = tree();
  const from = out("run-a");
  const o = path.join(from, "agents/coder/outputs");
  fs.writeFileSync(path.join(o, "old.md"), "another run's\n");
  fs.writeFileSync(path.join(o, "snapshot.json"), "{}\n");
  const hash = (f: string) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
  const handed = { "agents/coder/outputs/old.md": hash(path.join(o, "old.md")), "agents/coder/outputs/sub/notes.md": "changed-since" };
  await keepSnapshotOutputs(from, "agents/coder", ws, "acme", "run-a", "coder", handed);
  assert.deepEqual(walk(kept("run-a")), ["snapshot.json", "snapshot.patch"], "what it was handed is left out, changed or not; the patch kept");
  fs.writeFileSync(path.join(o, "new.md"), "this run's\n");
  await keepSnapshotOutputs(from, "agents/coder", ws, "acme", "run-a", "coder", handed);
  assert.deepEqual(walk(kept("run-a")), ["new.md", "snapshot.json", "snapshot.patch"], "what it was not handed is this run's");
  await keepSnapshotOutputs(from, "agents/coder", ws, "acme", "run-a", "coder", null);
  assert.deepEqual(walk(kept("run-a")), ["snapshot.json", "snapshot.patch"]);
  fs.rmSync(base, { recursive: true, force: true });
});

test("a re-run starts with no refusals from the run it copies", () => {
  const src = fs.readFileSync(new URL("../src/queue.ts", import.meta.url), "utf8");
  assert.match(src, /delegations: undefined,[\s\S]{0,200}?outputsRefused: undefined,\s+outputsRefusedCount: undefined,/);
});

test("the filter is for older pods only: fresh → none; re-attach with no record → null; a record naming outputs/ → it; one naming none (staged since FOL-496) → none", () => {
  const src = fs.readFileSync(new URL("../src/run-k8s.ts", import.meta.url), "utf8");
  assert.match(src, /keepSnapshotOutputs\([^)]*ownKey, legacyHandedIn\(resuming, baseline, args\.input\.agentRel\)\)/);
  const old = { "agents/coder/outputs/x.md": "h", "agents/coder/agent.md": "h" };
  assert.equal(legacyHandedIn(undefined, old, "agents/coder"), undefined);
  assert.equal(legacyHandedIn({}, undefined, "agents/coder"), null);
  assert.equal(legacyHandedIn({}, old, "agents/coder"), old);
  assert.equal(legacyHandedIn({}, { "agents/coder/agent.md": "h", "agents/other/outputs/y.md": "h" }, "agents/coder"), undefined);
});

test("the k8s step: a pod staged since FOL-496 archives the same files re-attached as not (a\\\\b.md included)", async () => {
  const r = await k8sStep({ cp: "ok", podExtra: { "agents/coder/outputs/a\\b.md": "mine\n" } });
  assert.equal(r.out.status, "completed", r.said.join(" | "));
  assert.deepEqual(r.files?.filter((f) => !f.startsWith("snapshot.")), ["a\\b.md", "notes.md"]);
});

test("the k8s step: a re-attach with no record of what the pod was handed keeps only the patch and its summary", async () => {
  const r = await k8sStep({ cp: "ok", handedIn: null });
  assert.equal(r.out.status, "completed", r.said.join(" | "));
  assert.equal(r.notes, null, "notes.md may be another run's: not kept");
  assert.ok(r.files?.includes("snapshot.patch"), JSON.stringify(r.files));
});

test("the k8s step forgets what the pod was handed only after the ack: a driver that dies before it re-attaches knowing", async () => {
  const r = await k8sStep({ cp: "ok" });
  assert.equal(r.out.status, "completed", r.said.join(" | "));
  assert.equal(r.ackSawRecord, true, "still there when the pod was let go");
  assert.equal(r.recordAfter, false, "gone after");
});

test("a re-attach leaves out a name with a backslash, which the record cannot tell from another", async () => {
  const { base, ws, out, kept } = tree();
  const from = out("run-a");
  const o = path.join(from, "agents/coder/outputs");
  fs.writeFileSync(path.join(o, "a\\b.md"), "another run's\n");
  await keepSnapshotOutputs(from, "agents/coder", ws, "acme", "run-a", "coder", { "agents/coder/outputs/a/b.md": "x" });
  assert.deepEqual(walk(kept("run-a")), ["snapshot.patch", "sub/notes.md"]);
  fs.rmSync(base, { recursive: true, force: true });
});

test("the k8s step keeps what the pod was handed when the ack fails: the pod may still be re-attached to", async () => {
  const r = await k8sStep({ cp: "ok", ackFails: true });
  assert.equal(r.notes, "this run's notes\n", "the copy-out and the archive happened: " + r.said.join(" | "));
  assert.equal(r.recordAfter, true);
});

test("a re-attach leaves out both sides of a name the record cannot tell apart (a\\b.md and a/b.md)", async () => {
  const { base, ws, out, kept } = tree();
  const from = out("run-a");
  const o = path.join(from, "agents/coder/outputs");
  fs.writeFileSync(path.join(o, "a\\b.md"), "literal\n");
  fs.mkdirSync(path.join(o, "a"));
  fs.writeFileSync(path.join(o, "a/b.md"), "nested, another run's\n");
  const lit = crypto.createHash("sha256").update("literal\n").digest("hex");
  await keepSnapshotOutputs(from, "agents/coder", ws, "acme", "run-a", "coder", { "agents/coder/outputs/a/b.md": lit });
  assert.deepEqual(walk(kept("run-a")), ["snapshot.patch", "sub/notes.md"]);
  fs.rmSync(base, { recursive: true, force: true });
});

test("a re-attach: a handed file whose literal-backslash twin was deleted, and a file under a folder with a backslash, are left out", async () => {
  const { base, ws, out, kept } = tree();
  const from = out("run-a");
  const o = path.join(from, "agents/coder/outputs");
  fs.mkdirSync(path.join(o, "a"));
  fs.writeFileSync(path.join(o, "a/b.md"), "nested, another run's\n");
  fs.mkdirSync(path.join(o, "x\\y"));
  fs.writeFileSync(path.join(o, "x\\y/z.md"), "under a backslash folder\n");
  await keepSnapshotOutputs(from, "agents/coder", ws, "acme", "run-a", "coder", { "agents/coder/outputs/a/b.md": "the deleted literal's hash" });
  assert.deepEqual(walk(kept("run-a")), ["snapshot.patch", "sub/notes.md"]);
  fs.rmSync(base, { recursive: true, force: true });
});

test("FOL-552: what a snapshot run cannot do without and did not reach its outputs is named (the k8s step fails on it)", async () => {
  const { base, ws, out } = tree();
  try {
    const r = await keepSnapshotOutputs(out("run-a"), "agents/coder", ws, "acme", "run-a", "coder");
    assert.deepEqual(r.missing, ["snapshot.json"], "the tree writes only the patch");
    const none = await keepSnapshotOutputs(path.join(base, "nowhere"), "agents/coder", ws, "acme", "run-b", "coder");
    assert.deepEqual(none.missing, ["snapshot.patch", "snapshot.json"]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
