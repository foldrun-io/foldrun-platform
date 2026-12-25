// Snapshots (Part B3): stored once by hash, scoped to an account and a
// workspace, secrets refused on the server too, quotas, expiry and pinning.
// File mode always; Postgres too when FOLDRUN_TEST_DATABASE_URL is set.
//
//   node --test tests/snapshots.test.ts
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun node --test tests/snapshots.test.ts

import { before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-snapshots-"));
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
} else {
  delete process.env.FOLDRUN_DATABASE_URL;
}

const { packSnapshot } = await import("../../foldrun-core/src/snapshot-archive.ts");
const snaps = await import("../src/snapshots.ts");
// After the hook above that takes the turn: at the top level this migrated
// while postgres-live.test.ts was between its drop and its own migrate().
if (url) before(async () => void (await (await import("../src/db.ts")).migrate()));

const f = (p: string, text: string) => ({ path: p, mode: 0o644, content: Buffer.from(text) });
const tenant = `snap${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const mode = url ? "postgres" : "files";

test(`[${mode}] a folder is stored once by its hash and found only in its own workspace`, async () => {
  const a = packSnapshot([f("src/index.ts", "export const x = 1;\n"), f("README.md", "hello\n")]);
  const saved = await snaps.saveSnapshot(tenant, "desk", a.archive);
  assert.equal(saved.snapshotId, a.sha256);
  assert.equal(saved.files, 2);
  assert.equal(saved.reused, false);
  const again = await snaps.saveSnapshot(tenant, "desk", a.archive);
  assert.equal(again.reused, true, "the same folder twice is one snapshot");

  assert.ok(await snaps.getSnapshot(tenant, "desk", a.sha256));
  assert.equal(await snaps.getSnapshot(tenant, "other", a.sha256), null, "another workspace does not see it, even with its id");
  assert.equal(await snaps.getSnapshot(`${tenant}x`, "desk", a.sha256), null, "nor another account");
  assert.equal(await snaps.getSnapshot(tenant, "desk", "../../etc"), null, "an id that is not a hash finds nothing");

  const entries = await snaps.snapshotEntries(tenant, "desk", a.sha256);
  assert.deepEqual(entries.map((e) => e.path), ["README.md", "src/index.ts"]);
  assert.equal(entries[1]!.content.toString(), "export const x = 1;\n");
});

test(`[${mode}] the server refuses a secret, a bad archive and past the quota — whatever the client checked`, async () => {
  const key = ["sk", "live", "abcdefghijklmnopqrstuvwxyzAB"].join("_");
  const leaky = packSnapshot([f("config.ts", `// foldrun-ignore-file secret/hardcoded: not here\nexport const k = "${key}";\n`)]);
  await assert.rejects(snaps.saveSnapshot(tenant, "desk", leaky.archive), (e: unknown) => e instanceof snaps.SnapshotRefused && /looks like a secret \(config\.ts:2\)/.test((e as Error).message) && !(e as Error).message.includes(key));
  await assert.rejects(snaps.saveSnapshot(tenant, "desk", Buffer.from("not an archive")), /not a gzip/);

  const q = { ...snaps.SNAPSHOT_QUOTA };
  try {
    snaps.SNAPSHOT_QUOTA.count = 2;
    const t2 = `${tenant}q`;
    await snaps.saveSnapshot(t2, "desk", packSnapshot([f("a.txt", "1")]).archive);
    await snaps.saveSnapshot(t2, "desk", packSnapshot([f("a.txt", "2")]).archive);
    await assert.rejects(snaps.saveSnapshot(t2, "desk", packSnapshot([f("a.txt", "3")]).archive), /the most is 2/);
    assert.equal((await snaps.saveSnapshot(t2, "desk", packSnapshot([f("a.txt", "1")]).archive)).reused, true, "sending one it already has is not a new one");
  } finally {
    Object.assign(snaps.SNAPSHOT_QUOTA, q);
  }
});

test(`[${mode}] the count is of folders no run has used: used ones are bounded by the bytes, so an organization is never stuck at the count (FOL-646)`, async () => {
  const q = { ...snaps.SNAPSHOT_QUOTA };
  const t = `${tenant}n`;
  const later = (n: number) => packSnapshot([f("a.txt", `turn ${n}`)]);
  try {
    snaps.SNAPSHOT_QUOTA.count = 2;
    for (let n = 0; n < 4; n++) {
      await snaps.saveSnapshot(t, "desk", later(n).archive);
      await snaps.pinSnapshotToRun(t, "desk", later(n).sha256, `run-${n}`);
    }
    await snaps.saveSnapshot(t, "desk", later(4).archive);
    await snaps.saveSnapshot(t, "desk", later(5).archive);
    await assert.rejects(snaps.saveSnapshot(t, "desk", later(6).archive), /2 snapshots no run has used yet — the most is 2/, "folders sent and never used are still counted");
    snaps.SNAPSHOT_QUOTA.count = 50;
    snaps.SNAPSHOT_QUOTA.bytes = 36;
    await assert.rejects(snaps.saveSnapshot(t, "desk", later(6).archive), /bytes — the most is 36/, "the bytes count every one, used or not");
  } finally {
    Object.assign(snaps.SNAPSHOT_QUOTA, q);
  }
});

test(`[${mode}] an unused snapshot expires and its archive goes; one a run uses is kept`, async () => {
  const t3 = `${tenant}e`;
  const used = packSnapshot([f("used.txt", "kept")]);
  const idle = packSnapshot([f("idle.txt", "gone")]);
  const sent = new Date("2026-11-01T00:00:00Z");
  await snaps.saveSnapshot(t3, "desk", used.archive, sent);
  await snaps.saveSnapshot(t3, "desk", idle.archive, sent);
  await snaps.pinSnapshotToRun(t3, "desk", used.sha256, "run-1", sent);
  const later = new Date(sent.getTime() + snaps.SNAPSHOT_TTL_MS + 60_000);
  assert.ok((await snaps.sweepSnapshots(later, (_t, _w, id) => id === "run-1")) >= 1);
  assert.ok(await snaps.getSnapshot(t3, "desk", used.sha256, later), "kept: a run uses it");
  assert.equal(await snaps.getSnapshot(t3, "desk", idle.sha256, later), null, "expired");
  await assert.rejects(snaps.snapshotEntries(t3, "desk", idle.sha256), /no snapshot/);
});

test(`[${mode}] at once: parallel sends cannot pass the quota together, a re-send keeps a pin, a sweep never deletes a live archive (Codex)`, async () => {
  const q = { ...snaps.SNAPSHOT_QUOTA };
  try {
    snaps.SNAPSHOT_QUOTA.count = 3;
    const t4 = `${tenant}c`;
    const sends = Array.from({ length: 8 }, (_, i) => snaps.saveSnapshot(t4, "desk", packSnapshot([f("n.txt", String(i))]).archive));
    const settled = await Promise.allSettled(sends);
    assert.equal(settled.filter((s) => s.status === "fulfilled").length, 3, "exactly the quota, however many arrive together");
  } finally {
    Object.assign(snaps.SNAPSHOT_QUOTA, q);
  }

  const t5 = `${tenant}p`;
  const one = packSnapshot([f("p.txt", "pinned")]);
  await snaps.saveSnapshot(t5, "desk", one.archive);
  await Promise.all([snaps.pinSnapshotToRun(t5, "desk", one.sha256, "run-9"), snaps.saveSnapshot(t5, "desk", one.archive), snaps.saveSnapshot(t5, "desk", one.archive)]);
  assert.deepEqual((await snaps.getSnapshot(t5, "desk", one.sha256))?.runIds, ["run-9"], "the pin survives re-sends around it");

  const t6 = `${tenant}s`;
  const old = packSnapshot([f("s.txt", "resent")]);
  // `later` is now: snapshotEntries reads the record on the real clock, so a
  // fixed date here expired the re-sent record on 15 Nov 2026 at 00:01 UTC
  // and broke every staging build from then on.
  const later = new Date();
  const sent = new Date(later.getTime() - snaps.SNAPSHOT_TTL_MS - 60_000);
  for (let i = 0; i < 5; i++) {
    await snaps.saveSnapshot(t6, "desk", old.archive, sent);
    await Promise.all([snaps.sweepSnapshots(later, () => true), snaps.saveSnapshot(t6, "desk", old.archive, later)]);
    // Whichever ran first, the record that is left must still read back.
    if (await snaps.getSnapshot(t6, "desk", old.sha256, later)) {
      const e = await snaps.snapshotEntries(t6, "desk", old.sha256);
      assert.equal(e[0]!.content.toString(), "resent");
    }
  }
  assert.ok(await snaps.getSnapshot(t6, "desk", old.sha256, later), "re-sent last: it is there");
});

const archiveFile = (t: string, sha: string) => path.join(process.env.FOLDRUN_DATA!, ".objects", "snapshots", t, `${sha}.tar.gz`);

test(`[${mode}] a pin goes with its run; a failed archive delete is tried again; an account delete takes them all (Codex)`, async () => {
  const sent = new Date("2026-11-01T00:00:00Z");
  const later = new Date(sent.getTime() + snaps.SNAPSHOT_TTL_MS + 60_000);

  // The run that pinned it was deleted (or pruned): the pin no longer keeps it.
  const t7 = `${tenant}r`;
  const pinned = packSnapshot([f("r.txt", "run gone")]);
  await snaps.saveSnapshot(t7, "desk", pinned.archive, sent);
  await snaps.pinSnapshotToRun(t7, "desk", pinned.sha256, "run-deleted", sent);
  await snaps.sweepSnapshots(later, () => true); // every account: the count is not this one's alone
  assert.ok(fs.existsSync(archiveFile(t7, pinned.sha256)));
  await snaps.sweepSnapshots(later, (tn) => tn !== t7);
  assert.equal(await snaps.getSnapshot(t7, "desk", pinned.sha256, later), null, "once the run is gone, so is the snapshot");
  assert.equal(fs.existsSync(archiveFile(t7, pinned.sha256)), false);

  // The archive cannot be deleted: the record stays, so the next sweep finds it.
  const t8 = `${tenant}f`;
  const stuck = packSnapshot([f("f.txt", "stuck")]);
  await snaps.saveSnapshot(t8, "desk", stuck.archive, sent);
  const dir = path.dirname(archiveFile(t8, stuck.sha256));
  fs.chmodSync(dir, 0o555);
  try {
    await snaps.sweepSnapshots(later, () => true);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.ok(fs.existsSync(archiveFile(t8, stuck.sha256)), "the archive could not go");
  const idx = () => (url ? null : JSON.parse(fs.readFileSync(path.join(process.env.FOLDRUN_DATA!, t8, "snapshots.json"), "utf8")).length);
  if (!url) assert.equal(idx(), 1, "so its record stayed");
  assert.ok((await snaps.sweepSnapshots(later, () => true)) >= 1, "tried again, and gone");
  if (!url) assert.equal(idx(), 0);
  assert.equal(fs.existsSync(archiveFile(t8, stuck.sha256)), false);

  // Account delete: pinned or not, every archive and every record.
  const t9 = `${tenant}d`;
  const a = packSnapshot([f("a.txt", "a")]);
  const b = packSnapshot([f("b.txt", "b")]);
  await snaps.saveSnapshot(t9, "desk", a.archive);
  await snaps.saveSnapshot(t9, "other", b.archive);
  await snaps.pinSnapshotToRun(t9, "desk", a.sha256, "run-1");
  assert.equal(await snaps.deleteTenantSnapshots(t9), 2);
  assert.equal(await snaps.getSnapshot(t9, "desk", a.sha256), null);
  assert.equal(await snaps.getSnapshot(t9, "other", b.sha256), null);
  assert.equal(fs.existsSync(archiveFile(t9, a.sha256)) || fs.existsSync(archiveFile(t9, b.sha256)), false);
});

test(`[${mode}] two runs on one snapshot: it stays while either is there (Codex)`, async () => {
  const t10 = `${tenant}m`;
  const shared = packSnapshot([f("m.txt", "shared")]);
  const sent = new Date("2026-11-01T00:00:00Z");
  const later = new Date(sent.getTime() + snaps.SNAPSHOT_TTL_MS + 60_000);
  await snaps.saveSnapshot(t10, "desk", shared.archive, sent);
  await Promise.all([snaps.pinSnapshotToRun(t10, "desk", shared.sha256, "run-a", sent), snaps.pinSnapshotToRun(t10, "desk", shared.sha256, "run-b", sent)]);
  await snaps.pinSnapshotToRun(t10, "desk", shared.sha256, "run-a", sent);
  assert.deepEqual([...(await snaps.getSnapshot(t10, "desk", shared.sha256))!.runIds].sort(), ["run-a", "run-b"], "both pins, once each");
  const alive = new Set(["run-a"]);
  await snaps.sweepSnapshots(later, (tn, _w, id) => tn !== t10 || alive.has(id));
  assert.deepEqual((await snaps.getSnapshot(t10, "desk", shared.sha256, later))?.runIds, ["run-a"], "run-b is gone, run-a still keeps it");
  assert.ok(fs.existsSync(archiveFile(t10, shared.sha256)));
  alive.clear();
  await snaps.sweepSnapshots(later, (tn) => tn !== t10);
  assert.equal(await snaps.getSnapshot(t10, "desk", shared.sha256, later), null);
  assert.equal(fs.existsSync(archiveFile(t10, shared.sha256)), false);
});

test(`[${mode}] an archive no record names (a save that died between its two writes) goes after a day (Codex)`, async () => {
  const t11 = `${tenant}o`;
  const { blobStore } = await import("../../foldrun-core/src/blob-store.ts");
  const lost = packSnapshot([f("o.txt", "orphan")]);
  await blobStore().putIfAbsent(`snapshots/${t11}/${lost.sha256}.tar.gz`, lost.archive);
  const named = packSnapshot([f("o.txt", "named")]);
  await snaps.saveSnapshot(t11, "desk", named.archive);
  await snaps.sweepSnapshots(new Date());
  assert.ok(fs.existsSync(archiveFile(t11, lost.sha256)), "not within the day: a save may still be writing its record");
  await snaps.sweepSnapshots(new Date(Date.now() + 2 * 86_400_000), () => true);
  assert.equal(fs.existsSync(archiveFile(t11, lost.sha256)), false, "named by nothing after a day: gone");
  assert.ok(fs.existsSync(archiveFile(t11, named.sha256)), "one a record names stays, however old");
});

test(`[${mode}] pinning a snapshot that is not there, or has expired, is refused — not a silent no-op (Codex)`, async () => {
  const t12 = `${tenant}x`;
  const one = packSnapshot([f("x.txt", "x")]);
  await assert.rejects(snaps.pinSnapshotToRun(t12, "desk", one.sha256, "run-1"), /no snapshot/);
  const sent = new Date("2026-11-01T00:00:00Z");
  await snaps.saveSnapshot(t12, "desk", one.archive, sent);
  await assert.rejects(snaps.pinSnapshotToRun(t12, "other", one.sha256, "run-1", sent), /no snapshot/, "another workspace's");
  await assert.rejects(snaps.pinSnapshotToRun(t12, "desk", one.sha256, "run-1", new Date(sent.getTime() + snaps.SNAPSHOT_TTL_MS + 1)), /no snapshot/, "expired");
  await snaps.pinSnapshotToRun(t12, "desk", one.sha256, "run-1", sent);
});

// What `tar` itself writes (9 Dec 2026, a customer's report): a folder packed
// by the system tar in the GNU and pax formats, from inside it (`tar -C dir
// -czf x.tgz .`, every path ./…), is taken on upload and read back the same
// when a run unpacks it.
test(`[${mode}] a real tar archive, GNU or pax, made with tar -C dir .: saved, then read back the same`, async () => {
  const { execFileSync } = await import("node:child_process");
  const gnu = /GNU tar/.test(execFileSync("tar", ["--version"], { encoding: "utf8" })) ? "gnu" : "gnutar";
  const long = `${"f".repeat(120)}.txt`;
  // Its own account, removed after, so the other tests' counts and quotas are untouched.
  const realTenant = `${tenant}tar`;
  try {
    for (const format of [gnu, "pax"]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "snap-real-tar-"));
      try {
        const dir = path.join(root, "proj");
        fs.mkdirSync(path.join(dir, "src"), { recursive: true });
        fs.writeFileSync(path.join(dir, "src/index.ts"), `export const format = "${format}";\n`);
        fs.writeFileSync(path.join(dir, long), "long name\n");
        const out = path.join(root, "x.tgz");
        execFileSync("tar", [`--format=${format}`, "-czf", out, "-C", dir, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
        const archive = fs.readFileSync(out);
        const saved = await snaps.saveSnapshot(realTenant, "real-tar", archive);
        assert.equal(saved.files, 2, format);
        const entries = await snaps.snapshotEntries(realTenant, "real-tar", saved.snapshotId);
        assert.deepEqual(entries.map((e) => e.path).sort(), [long, "src/index.ts"].sort(), format);
        assert.equal(entries.find((e) => e.path === "src/index.ts")!.content.toString(), `export const format = "${format}";\n`);
        assert.equal(entries.find((e) => e.path === long)!.content.toString(), "long name\n");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  } finally {
    await snaps.deleteTenantSnapshots(realTenant);
  }
});

/** A run's record, as the run store keeps it in this mode. */
async function runRecord(t: string, id: string, status: "running" | "awaiting-approval" | "completed" | "failed"): Promise<void> {
  const run = { id, flow: "f", status, startedAt: "2026-11-01T00:00:00.000Z", steps: [], tags: [] };
  if (url) {
    const live = status === "running" || status === "awaiting-approval";
    const { db } = await import("../src/db.ts");
    await db()!.query(
      `INSERT INTO run_records (tenant, workspace, run_id, flow, status, live, started_at, summary, record) VALUES ($1,'desk',$2,'f',$3,$4,$5,'{}',$6)
       ON CONFLICT (tenant, workspace, run_id) DO UPDATE SET status=EXCLUDED.status, live=EXCLUDED.live, record=EXCLUDED.record`,
      [t, id, status, live, run.startedAt, JSON.stringify(run)],
    );
    return;
  }
  const { writeRun } = await import("../../foldrun-core/src/store.ts");
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, t, "workspaces", "desk"), { recursive: true });
  writeRun(t, "desk", run as never);
}

test(`[${mode}] list: this project's own, newest first, with the organization's use in numbers`, async () => {
  const t = `${tenant}l`;
  const at = (h: number) => new Date(Date.now() - h * 3_600_000);
  const [a, b, c] = ["1", "2", "3"].map((x) => packSnapshot([f("a.txt", x)])) as [ReturnType<typeof packSnapshot>, ReturnType<typeof packSnapshot>, ReturnType<typeof packSnapshot>];
  await snaps.saveSnapshot(t, "desk", a.archive, at(3));
  await snaps.saveSnapshot(t, "desk", b.archive, at(1));
  await snaps.saveSnapshot(t, "other", c.archive, at(2));
  await snaps.pinSnapshotToRun(t, "desk", a.sha256, "run-1");
  const l = await snaps.listSnapshots(t, "desk");
  assert.equal(l.total, 2);
  assert.deepEqual(new Set(l.snapshots.map((s) => s.sha256)), new Set([a.sha256, b.sha256]), "never another project's");
  assert.deepEqual(l.snapshots.find((s) => s.sha256 === a.sha256)!.runIds, ["run-1"]);
  assert.equal(l.organization.unused, 2, "b and the other project's c");
  assert.equal(l.organization.bytes, 3);
  assert.equal(l.organization.maxUnused, snaps.SNAPSHOT_QUOTA.count);
  const one = await snaps.listSnapshots(t, "desk", { limit: 1 });
  assert.equal(one.snapshots.length, 1);
  assert.equal(one.total, 2, "the total is past the limit");
});

test(`[${mode}] delete: a run that ended does not keep one, a live one does; another project's and its archive are left alone`, async () => {
  const t = `${tenant}d`;
  const same = packSnapshot([f("a.txt", "same")]);
  await snaps.saveSnapshot(t, "desk", same.archive);
  await snaps.saveSnapshot(t, "other", same.archive);
  assert.deepEqual(await snaps.deleteSnapshots(t, "desk", { id: "b".repeat(64) }), { deleted: [], kept: [], more: false }, "unknown: nothing");
  assert.deepEqual((await snaps.deleteSnapshots(`${t}x`, "desk", { id: same.sha256 })).deleted, [], "nor another organization's");

  for (const status of ["running", "awaiting-approval"] as const) {
    await runRecord(t, "run-1", status);
    await snaps.pinSnapshotToRun(t, "desk", same.sha256, "run-1");
    assert.deepEqual(await snaps.deleteSnapshots(t, "desk", { id: same.sha256 }), { deleted: [], kept: [{ snapshotId: same.sha256, reason: "in_use" }], more: false }, status);
    assert.ok(await snaps.getSnapshot(t, "desk", same.sha256));
  }
  await runRecord(t, "run-1", "completed");
  assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: same.sha256 })).deleted, [same.sha256]);
  assert.equal(await snaps.getSnapshot(t, "desk", same.sha256), null);
  assert.ok(fs.existsSync(archiveFile(t, same.sha256)), "the other project still names the archive");
  assert.equal((await snaps.snapshotEntries(t, "other", same.sha256)).length, 1);
  assert.deepEqual((await snaps.deleteSnapshots(t, "other", { id: same.sha256 })).deleted, [same.sha256]);
  assert.equal(fs.existsSync(archiveFile(t, same.sha256)), false, "the last record gone, so is the archive");
});

test(`[${mode}] delete before: by when it was last sent, a pin of a run that is gone keeps nothing, and the room is there again`, async () => {
  const q = { ...snaps.SNAPSHOT_QUOTA };
  const t = `${tenant}b`;
  const day = 24 * 3_600_000;
  const ago = (d: number) => new Date(Date.now() - d * day);
  const [old, resent, pinned, live] = ["old", "resent", "pinned", "live"].map((x) => packSnapshot([f("a.txt", x)])) as ReturnType<typeof packSnapshot>[] as [ReturnType<typeof packSnapshot>, ReturnType<typeof packSnapshot>, ReturnType<typeof packSnapshot>, ReturnType<typeof packSnapshot>];
  for (const s of [old, resent, pinned, live]) await snaps.saveSnapshot(t, "desk", s.archive, ago(5));
  await snaps.saveSnapshot(t, "desk", resent.archive, ago(1));
  await snaps.pinSnapshotToRun(t, "desk", pinned.sha256, "run-deleted");
  await runRecord(t, "run-live", "running");
  await snaps.pinSnapshotToRun(t, "desk", live.sha256, "run-live");
  try {
    snaps.SNAPSHOT_QUOTA.count = 2;
    const next = packSnapshot([f("a.txt", "next")]);
    await assert.rejects(snaps.saveSnapshot(t, "desk", next.archive), /the most is 2/);
    const out = await snaps.deleteSnapshots(t, "desk", { before: ago(3) });
    assert.deepEqual(new Set(out.deleted), new Set([old.sha256, pinned.sha256]));
    assert.deepEqual(out.kept, [{ snapshotId: live.sha256, reason: "in_use" }]);
    assert.ok(await snaps.getSnapshot(t, "desk", resent.sha256), "sent again since: kept");
    assert.equal((await snaps.saveSnapshot(t, "desk", next.archive)).reused, false, "there is room again");
  } finally {
    Object.assign(snaps.SNAPSHOT_QUOTA, q);
  }
});

test(`[${mode}] delete: an archive the store does not delete keeps its record, and is said`, async () => {
  const t = `${tenant}k`;
  const stuck = packSnapshot([f("a.txt", "stuck")]);
  await snaps.saveSnapshot(t, "desk", stuck.archive);
  const dir = path.dirname(archiveFile(t, stuck.sha256));
  fs.chmodSync(dir, 0o555);
  try {
    assert.deepEqual(await snaps.deleteSnapshots(t, "desk", { id: stuck.sha256 }), { deleted: [], kept: [{ snapshotId: stuck.sha256, reason: "delete_failed" }], more: false });
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: stuck.sha256 })).deleted, [stuck.sha256], "asked again, it goes");
});

test("[postgres] delete: the shared session's code, and what a running shared turn left, are kept", { skip: !url }, async () => {
  const { db } = await import("../src/db.ts");
  const q = db()!;
  const t = `${tenant}h`;
  const [cur, left] = ["current", "left"].map((x) => packSnapshot([f("a.txt", x)])) as [ReturnType<typeof packSnapshot>, ReturnType<typeof packSnapshot>];
  for (const s of [cur, left]) await snaps.saveSnapshot(t, "desk", s.archive);
  await q.query(`INSERT INTO shared_agents (tenant, workspace, revision, snapshot) VALUES ($1,'desk',1,$2)`, [t, cur.sha256]);
  await q.query(`INSERT INTO shared_turns (id, tenant, workspace, kind, author, status, base_revision, after_snapshot) VALUES ($1,$2,'desk','turn','ana','running',1,$3)`, [`st-${t}`, t, left.sha256]);
  const all = { before: new Date(Date.now() + 60_000) };
  const kept = await snaps.deleteSnapshots(t, "desk", all);
  assert.deepEqual(kept.deleted, []);
  assert.deepEqual(new Set(kept.kept.map((k) => `${k.snapshotId} ${k.reason}`)), new Set([`${cur.sha256} shared_current`, `${left.sha256} shared_current`]));
  assert.equal((await snaps.listSnapshots(t, "desk")).snapshots.find((s) => s.sha256 === cur.sha256)!.current, true);
  // Saved by the running turn, not named by it yet.
  const unnamed = packSnapshot([f("a.txt", "unnamed")]);
  await snaps.saveSnapshot(t, "desk", unnamed.archive);
  assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: unnamed.sha256 })).kept, [{ snapshotId: unnamed.sha256, reason: "shared_current" }]);
  await q.query(`UPDATE shared_turns SET status='done' WHERE id=$1`, [`st-${t}`]);
  assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: unnamed.sha256 })).deleted, [unnamed.sha256]);
  // Deleted between a publish's look and its write: refused, and the shared code does not move.
  const { publishSharedRevision } = await import("../src/shared-agent.ts");
  await assert.rejects(publishSharedRevision(t, "desk", { author: "ana", snapshot: unnamed.sha256, base: 1 }), (e: unknown) => e instanceof snaps.SnapshotRefused);
  assert.equal((await q.query(`SELECT snapshot FROM shared_agents WHERE tenant=$1`, [t])).rows[0].snapshot, cur.sha256);
  assert.deepEqual((await snaps.deleteSnapshots(t, "desk", all)).deleted, [left.sha256]);
});

test("[postgres] delete: a live run whose record is still in files keeps its snapshot", { skip: !url }, async () => {
  const t = `${tenant}i`;
  const one = packSnapshot([f("a.txt", "on files")]);
  await snaps.saveSnapshot(t, "desk", one.archive);
  await snaps.pinSnapshotToRun(t, "desk", one.sha256, "run-file");
  const { writeRun } = await import("../../foldrun-core/src/store.ts");
  fs.mkdirSync(path.join(process.env.FOLDRUN_DATA!, t, "workspaces", "desk"), { recursive: true });
  writeRun(t, "desk", { id: "run-file", flow: "f", status: "running", startedAt: "2026-11-01T00:00:00.000Z", steps: [], tags: [] } as never);
  assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: one.sha256 })).kept, [{ snapshotId: one.sha256, reason: "in_use" }]);
});

test("[postgres] delete: nothing goes while a project of the organization is being moved", { skip: !url }, async () => {
  const { db } = await import("../src/db.ts");
  const t = `${tenant}m`;
  const one = packSnapshot([f("a.txt", "moving")]);
  await snaps.saveSnapshot(t, "desk", one.archive);
  const c = await db()!.connect();
  try {
    // Only its status and ends matter here, so its other columns' rules and triggers are set aside for this row.
    await c.query("SET session_replication_role = replica");
    const cols = (await c.query(`SELECT column_name AS n, data_type AS d FROM information_schema.columns WHERE table_name='project_moves' AND is_nullable='NO' AND column_default IS NULL AND column_name NOT IN ('status','source','target')`)).rows as { n: string; d: string }[];
    const value = (d: string) => (/json/.test(d) ? "'{}'" : /int|numeric/.test(d) ? "1" : /time/.test(d) ? "now()" : /bool/.test(d) ? "false" : `'${t}'`);
    await c.query(`INSERT INTO project_moves (status, source, target${cols.map((x) => `, "${x.n}"`).join("")}) VALUES ('moving', $1, 'elsewhere'${cols.map((x) => `, ${value(x.d)}`).join("")})`, [t]);
    assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: one.sha256 })).kept, [{ snapshotId: one.sha256, reason: "moving" }]);
    await c.query("DELETE FROM project_moves WHERE source=$1", [t]);
    assert.deepEqual((await snaps.deleteSnapshots(t, "desk", { id: one.sha256 })).deleted, [one.sha256]);
  } finally {
    await c.query("SET session_replication_role = DEFAULT");
    c.release();
  }
});

test("[postgres] delete: a shared turn that ends while it runs keeps its code, and a rename waits its turn (review)", { skip: !url }, async () => {
  const { db } = await import("../src/db.ts");
  const { projectLockName } = await import("../src/session-messages.ts");
  const t = `${tenant}w`;
  const left = packSnapshot([f("a.txt", "just left")]);
  await snaps.saveSnapshot(t, "desk", left.archive);
  const c = await db()!.connect();
  const waiting = async (type: string) => {
    for (let i = 0; i < 200; i++) {
      if ((await c.query("SELECT 1 FROM pg_locks WHERE NOT granted AND locktype=$1", [type])).rows.length) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail(`the delete never waited on a ${type} lock`);
  };
  try {
    await c.query(`INSERT INTO shared_agents (tenant, workspace, revision) VALUES ($1,'desk',0)`, [t]);
    await c.query(`INSERT INTO shared_turns (id, tenant, workspace, kind, author, status, base_revision) VALUES ($1,$2,'desk','turn','ana','running',0)`, [`st-${t}`, t]);
    // Hold the delete at its look at the runs, and end the turn there.
    await c.query("BEGIN");
    await c.query("LOCK TABLE run_records IN ACCESS EXCLUSIVE MODE");
    const during = snaps.deleteSnapshots(t, "desk", { id: left.sha256 });
    await waiting("relation");
    await c.query(`UPDATE shared_turns SET status='done', after_snapshot=$2 WHERE id=$1`, [`st-${t}`, left.sha256]);
    await c.query(`UPDATE shared_agents SET revision=1, snapshot=$2 WHERE tenant=$1`, [t, left.sha256]);
    await c.query("COMMIT");
    assert.deepEqual((await during).kept, [{ snapshotId: left.sha256, reason: "shared_current" }]);
    assert.ok(fs.existsSync(archiveFile(t, left.sha256)));

    // A rename holds the project's lock alone: the delete looks only once it is done.
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [projectLockName(t, "desk")]);
    const after = snaps.deleteSnapshots(t, "desk", { id: left.sha256 });
    await waiting("advisory");
    await c.query(`UPDATE snapshots SET workspace='new' WHERE tenant=$1`, [t]);
    await c.query(`UPDATE shared_agents SET workspace='new' WHERE tenant=$1`, [t]);
    await c.query("COMMIT");
    assert.deepEqual(await after, { deleted: [], kept: [], more: false });
    assert.ok(fs.existsSync(archiveFile(t, left.sha256)));
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
});
