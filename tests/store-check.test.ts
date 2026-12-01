// scripts/store-check.ts (FOL-544): every head's files are in the store, or it says which are not.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fsBlobStore, bounded } from "../../foldrun-core/src/blob-store.ts";
import { localRevisionStore } from "../../foldrun-core/src/revision-store.ts";
import { publish, type Deps } from "../../foldrun-core/src/publish.ts";
import { blobObjectKey, entryId, sha256Hex } from "../../foldrun-core/src/manifest.ts";
import { checkStore, renderStoreCheck, stepBlobRefs } from "../scripts/store-check.ts";

async function seeded() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-storecheck-"));
  const deps: Deps = { blobs: bounded(fsBlobStore(path.join(root, "objects")), { backoffMs: 1 }), revisions: localRevisionStore(path.join(root, "revs")) };
  const put = async (tenant: string, workspace: string, files: Record<string, string>) => {
    const changes = Object.fromEntries(Object.entries(files).map(([p, body]) => [p, { op: "put" as const, base: null, sha: sha256Hex(body), size: Buffer.byteLength(body), mode: 0o644 }]));
    const bodies = new Map(Object.values(files).map((b) => [sha256Hex(b), Buffer.from(b)]));
    await publish(deps, { ws: { tenant, workspace }, opId: `seed-${tenant}-${workspace}`, by: "test", message: "seed", changes, bytesOf: async (sha) => bodies.get(sha)! });
  };
  await put("acme", "desk", { "AGENTS.md": "desk\n", "agents/w/agent.md": "w\n", "state/cursor.json": "{}\n" });
  await put("acme", "@library", { "AGENTS.md": "house rules\n", "library/skills/s/SKILL.md": "s\n" });
  await put("beta", "old", { "flows/f.md": "f\n" });
  return { root, deps, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("a whole store: every head checked, the account shelf included, nothing missing", async () => {
  const s = await seeded();
  try {
    const r = await checkStore(s.deps);
    assert.equal(r.ok, true, renderStoreCheck(r));
    assert.deepEqual(r.projects.map((p) => `${p.tenant}/${p.workspace}:${p.files}`), ["acme/@library:2", "acme/desk:3", "beta/old:1"]);
    assert.ok(r.revisions >= 3, "retained revisions are walked too");
    assert.match(renderStoreCheck(r), /WHOLE/);
  } finally {
    s.cleanup();
  }
});

test("a blob gone from the bucket is named, by project and path, and the check fails", async () => {
  const s = await seeded();
  try {
    await (s.deps.blobs as unknown as { delete(k: string): Promise<void> }).delete(blobObjectKey("acme", sha256Hex("house rules\n")));
    const r = await checkStore(s.deps);
    assert.equal(r.ok, false);
    assert.deepEqual(r.projects.find((p) => p.workspace === "@library")!.problems.map((m) => `${m.what} ${m.path}`), ["missing AGENTS.md"]);
    assert.equal(r.projects.find((p) => p.workspace === "desk")!.problems.length, 0);
    assert.match(renderStoreCheck(r), /PROBLEM acme\/@library[\s\S]*missing AGENTS\.md[\s\S]*NOT WHOLE: 1 problem/);
  } finally {
    s.cleanup();
  }
});

test("a manifest gone from the bucket is reported unreadable, not taken for an empty project", async () => {
  const s = await seeded();
  try {
    const head = (await s.deps.revisions.head({ tenant: "beta", workspace: "old" }))!;
    const objects = path.join(s.root, "objects");
    const victims: string[] = [];
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.includes(path.join("t", "beta")) && p.includes(String(head.authored).slice(0, 12))) victims.push(p); } };
    walk(objects);
    assert.ok(victims.length >= 1, "found the manifest object");
    for (const v of victims) fs.rmSync(v);
    const r = await checkStore(s.deps, { tenants: ["beta"] });
    assert.equal(r.ok, false);
    assert.ok(r.projects[0].problems.some((x) => x.what === "unreadable manifest"), renderStoreCheck(r));
  } finally {
    s.cleanup();
  }
});

test("--tenant narrows the check", async () => {
  const s = await seeded();
  try {
    const r = await checkStore(s.deps, { tenants: ["beta"] });
    assert.deepEqual(r.projects.map((p) => p.tenant), ["beta"]);
  } finally {
    s.cleanup();
  }
});

// ---- Codex review (FOL-544): what a restore needs beyond the current heads

const del = (deps: Deps, tenant: string, body: string) => (deps.blobs as unknown as { delete(k: string): Promise<void> }).delete(blobObjectKey(tenant, sha256Hex(body)));

test("a blob only an older revision names is checked: a restore to that version needs it", async () => {
  const s = await seeded();
  try {
    const { headsOf, manifestsAt, publish: pub } = await import("../../foldrun-core/src/publish.ts");
    const h = await headsOf(s.deps, { tenant: "beta", workspace: "old" });
    const body = "f v2\n";
    const m = await manifestsAt(s.deps, "beta", h);
    const base = entryId(m.authored.files["flows/f.md"]);
    const r1 = await pub(s.deps, { ws: { tenant: "beta", workspace: "old" }, opId: "seed-beta-old-v2", by: "test", message: "v2", changes: { "flows/f.md": { op: "put", base, sha: sha256Hex(body), size: Buffer.byteLength(body), mode: 0o644 } }, bytesOf: async () => Buffer.from(body) });
    assert.notEqual(r1.status, "conflict", JSON.stringify(r1));
    assert.equal((await checkStore(s.deps, { tenants: ["beta"] })).ok, true);
    await del(s.deps, "beta", "f\n"); // only revision 1 names it now
    const heads = await checkStore(s.deps, { tenants: ["beta"], history: false });
    assert.equal(heads.ok, true, "the heads alone look whole: " + renderStoreCheck(heads));
    const full = await checkStore(s.deps, { tenants: ["beta"] });
    assert.equal(full.ok, false);
    assert.match(full.projects[0].problems[0].where, /revision 1/);
  } finally {
    s.cleanup();
  }
});

test("an archived run's outputs are checked", async () => {
  const s = await seeded();
  try {
    const body = "run output\n";
    const sha = sha256Hex(body);
    await s.deps.blobs.putIfAbsent(blobObjectKey("acme", sha), Buffer.from(body));
    const mf = Buffer.from(JSON.stringify({ v: 1, kind: "run-output", files: { "out.txt": { sha, size: Buffer.byteLength(body), mode: 0o644 } } }));
    const mid = sha256Hex(mf.toString());
    const { manifestObjectKey } = await import("../../foldrun-core/src/manifest.ts");
    await s.deps.blobs.putIfAbsent(manifestObjectKey("acme", mid), mf);
    const outputs = [{ tenant: "acme", workspace: "desk", runId: "r1", agent: "w", manifest: mid }];
    const ok = await checkStore(s.deps, { outputs });
    assert.equal(ok.ok, true, renderStoreCheck(ok));
    assert.equal(ok.outputs, 1);
    await del(s.deps, "acme", body);
    const bad = await checkStore(s.deps, { outputs });
    assert.equal(bad.ok, false);
    assert.deepEqual(bad.projects.find((p) => p.workspace === "desk")!.problems.map((x) => `${x.what} ${x.path} ${x.where}`), ["missing out.txt run r1/w"]);
  } finally {
    s.cleanup();
  }
});

test("a head that names a revision the store cannot find is a dangling head, not an empty project", async () => {
  const s = await seeded();
  try {
    const real = s.deps.revisions;
    const deps: Deps = { ...s.deps, revisions: { ...real, kind: real.kind, allHeads: () => real.allHeads!(), revision: async () => null, revisions: (w, o) => real.revisions(w, o), head: (w) => real.head(w) } as typeof real };
    const r = await checkStore(deps, { tenants: ["beta"], history: false });
    assert.equal(r.ok, false);
    assert.equal(r.projects[0].problems[0].what, "dangling head");
  } finally {
    s.cleanup();
  }
});

test("a truncated blob is the wrong size; a 403 is unverifiable and the check goes on", async () => {
  const s = await seeded();
  try {
    const inner = s.deps.blobs;
    const deps: Deps = {
      ...s.deps,
      blobs: {
        ...inner, kind: inner.kind, get: (k, o) => inner.get(k, o),
        head: async (k, o) => {
          if (k === blobObjectKey("acme", sha256Hex("desk\n"))) return { size: 0 } as never;
          if (k === blobObjectKey("acme", sha256Hex("w\n"))) throw new Error("s3 head: 403 Forbidden");
          return inner.head(k, o);
        },
      },
    };
    const r = await checkStore(deps, { tenants: ["acme"] });
    assert.equal(r.ok, false);
    const got = r.projects.find((p) => p.workspace === "desk")!.problems.map((x) => `${x.what} ${x.path}`).sort();
    assert.deepEqual(got, ["unverifiable agents/w/agent.md", "wrong size AGENTS.md"]);
    assert.equal(r.projects.find((p) => p.workspace === "@library")!.problems.length, 0, "the rest was still checked");
  } finally {
    s.cleanup();
  }
});

// ---- Codex review round 2 (FOL-544)

test("a step's blob named straight from its row is checked", async () => {
  const s = await seeded();
  try {
    const body = "{\"call\":1}";
    await s.deps.blobs.putIfAbsent(blobObjectKey("acme", sha256Hex(body)), Buffer.from(body));
    const blobRefs = [{ tenant: "acme", workspace: "desk", where: "run r1 calls c1", sha: sha256Hex(body), size: body.length }];
    assert.equal((await checkStore(s.deps, { blobRefs })).ok, true);
    await del(s.deps, "acme", body);
    const r = await checkStore(s.deps, { blobRefs });
    assert.equal(r.ok, false);
    assert.equal(r.blobRefs, 1);
    assert.match(renderStoreCheck(r), /missing \([0-9a-f]{12}…\) — run r1 calls c1/);
  } finally {
    s.cleanup();
  }
});

test("history is walked for every project with revisions, head row or not", async () => {
  const s = await seeded();
  try {
    const real = s.deps.revisions;
    // allHeads forgets beta/old (its head row is gone); its revisions remain.
    const deps: Deps = { ...s.deps, revisions: { ...real, kind: real.kind, allHeads: async () => (await real.allHeads!()).filter((h) => h.tenant !== "beta"), revision: (w, i) => real.revision(w, i), revisions: (w, o) => real.revisions(w, o), head: (w) => real.head(w), workspaces: () => real.workspaces() } as typeof real };
    await del(s.deps, "beta", "f\n");
    const r = await checkStore(deps);
    assert.equal(r.ok, false, renderStoreCheck(r));
    assert.ok(r.projects.find((p) => p.tenant === "beta")!.problems.length >= 1);
  } finally {
    s.cleanup();
  }
});

test("two projects naming one unreadable manifest are both marked", async () => {
  const s = await seeded();
  try {
    const real = s.deps.revisions;
    const shared = "0".repeat(64);
    const fake = (ws: { workspace: string }) => ({ id: `rev-${ws.workspace}`, scope: "workspace", seq: 1, parent: null, authored: shared, state: shared, by: "t", message: "", at: "" });
    const deps: Deps = { ...s.deps, revisions: { ...real, kind: real.kind,
      allHeads: async () => [{ tenant: "acme", workspace: "a", workspaceHead: "rev-a", stateHead: null }, { tenant: "acme", workspace: "b", workspaceHead: "rev-b", stateHead: null }],
      revision: async (ws: { workspace: string }) => fake(ws), revisions: async () => [], head: async () => null, workspaces: async () => [] } as unknown as typeof real };
    const r = await checkStore(deps);
    assert.deepEqual(r.projects.map((p) => `${p.workspace}:${p.problems[0]?.what}`), ["a:unreadable manifest", "b:unreadable manifest"]);
  } finally {
    s.cleanup();
  }
});

test("parallel must be at least 1; --heads-only says the history was not checked", async () => {
  const s = await seeded();
  try {
    await assert.rejects(checkStore(s.deps, { parallel: 0 }), /at least 1/);
    const r = await checkStore(s.deps, { history: false });
    assert.equal(r.history, false);
    assert.match(renderStoreCheck(r), /history NOT checked[\s\S]*HEADS WHOLE: .*retained history was not checked/);
  } finally {
    s.cleanup();
  }
});

test("step rows are chosen by kind; a malformed one is a problem, a handed-in map is not a blob", () => {
  const sha = "a".repeat(64);
  const { refs, malformed } = stepBlobRefs([
    { tenant: "acme", workspace: "desk", run_id: "r1", kind: "call", ref: "c1", data: { sha, size: 12 } },
    { tenant: "acme", workspace: "desk", run_id: "r1", kind: "test-writes", ref: "w1", data: { path: "out.txt", sha, size: 3, mtimeMs: 1 } },
    { tenant: "acme", workspace: "desk", run_id: "r1", kind: "call", ref: "c2", data: { sha } }, // no size: still names a blob
    { tenant: "acme", workspace: "desk", run_id: "r1", kind: "handed-in", ref: "h", data: { sha: "b".repeat(64), size: "c".repeat(64) } },
  ]);
  assert.deepEqual(refs.map((r) => r.where), ["run r1 call c1", "run r1 test-writes w1"]);
  assert.equal(refs[1].path, "out.txt");
  assert.deepEqual(malformed.map((m) => `${m.where}:${m.what}`), ["run r1 call c2:malformed record"]);
});
