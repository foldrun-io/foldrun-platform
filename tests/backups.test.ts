// The backup index an account's Backups page reads, and the restore asks.
//
//   node --test tests/backups.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  backupPolicy,
  createRestoreRequest,
  listBackups,
  listRestoreRequests,
  markRestoreRequestNotified,
  recordBackup,
} from "../src/backups.ts";

async function inTempData<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const previous = process.env.FOLDRUN_DATA;
  const db = process.env.FOLDRUN_DATABASE_URL;
  delete process.env.FOLDRUN_DATABASE_URL;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-backups-test-"));
  process.env.FOLDRUN_DATA = root;
  try {
    return await fn(root);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    if (db !== undefined) process.env.FOLDRUN_DATABASE_URL = db;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("an account sees only the archives it is in, newest first", async () => {
  await inTempData(async () => {
    await recordBackup({ at: "2026-09-29T17:30:00Z", archive: "foldrun-data-20260930-0330.tar.gz", accounts: ["acme", "other"], kinds: ["files", "database", "keys"], verified: true, offsite: "r2" });
    await recordBackup({ at: "2026-09-30T17:30:00Z", archive: "foldrun-data-20261001-0330.tar.gz", accounts: ["acme"], kinds: ["files", "database"], verified: true, offsite: null });
    await recordBackup({ at: "2026-09-30T17:30:00Z", archive: "foldrun-data-x.tar.gz", accounts: ["other"] });
    const acme = await listBackups("acme");
    assert.deepEqual(acme.map((b) => b.archive), ["foldrun-data-20261001-0330.tar.gz", "foldrun-data-20260930-0330.tar.gz"]);
    assert.equal(acme[1].offsite, "r2");
    assert.deepEqual(acme[1].kinds, ["files", "database", "keys"]);
    assert.deepEqual(acme[1].accounts, ["acme"], "an archive holding other accounts does not name them to this one");
    assert.equal((await listBackups("nobody")).length, 0);
  });
});

test("a line backup.sh appended by hand reads back, and a torn line is skipped", async () => {
  await inTempData(async (root) => {
    fs.writeFileSync(
      path.join(root, "backups.jsonl"),
      `{"id":"a","at":"2026-10-01T03:30:00+10:00","archive":"a.tar.gz","bytes":123,"accounts":["acme"],"kinds":["files"],"verified":true,"offsite":"r2","keepDays":15}\n{"torn`,
    );
    const [b] = await listBackups("acme");
    assert.equal(b.at, "2026-09-30T17:30:00.000Z");
    // The whole archive's size is the install's, not this account's (30 Oct 2026).
    assert.equal(b.bytes, null);
    assert.equal(b.keepDays, 15);
  });
});

test("each archive says whether it was sealed, and to which key; older rows read as not encrypted", async () => {
  await inTempData(async (root) => {
    await recordBackup({ at: "2026-10-01T17:30:00Z", archive: "foldrun-data-20261002-0330.tar.gz.age", accounts: ["acme"], verified: true, encrypted: true, recipient: "sha256:0123456789abcdef" });
    fs.appendFileSync(path.join(root, "backups.jsonl"), `{"id":"old","at":"2026-09-30T17:30:00Z","archive":"old.tar.gz","accounts":["acme"],"verified":true}\n`);
    const [sealed, old] = await listBackups("acme");
    assert.equal(sealed.encrypted, true);
    assert.equal(sealed.recipient, "sha256:0123456789abcdef");
    assert.equal(old.encrypted, false);
    assert.equal(old.recipient, null);
    assert.equal(backupPolicy().encrypted, true);
  });
});

test("a restore request is recorded for its account and can be marked notified", async () => {
  await inTempData(async () => {
    const r = await createRestoreRequest({ tenant: "acme", workspace: "sales", target: "2026-09-30T00:00:00Z", what: "runs", by: "a@b.c" });
    await createRestoreRequest({ tenant: "other", target: "yesterday", what: "everything", by: "x@y.z" });
    await markRestoreRequestNotified(r.id, true);
    const mine = await listRestoreRequests("acme");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].notified, true);
    assert.equal(mine[0].status, "requested");
  });
});

test("an account is not told the whole archive's size, entries or run count — they are every account's (30 Oct 2026)", async () => {
  await inTempData(async () => {
    await recordBackup({ at: "2026-10-29T17:30:00Z", archive: "all.tar.gz", bytes: 9_000_000_000, files: 412_345, runs: 88_001, sha256: "ab".repeat(32), accounts: ["acme", "other"], verified: true });
    const [b] = await listBackups("acme");
    assert.equal(b.bytes, null);
    assert.equal(b.files, null);
    assert.equal(b.runs, null);
    assert.equal(b.sha256, "ab".repeat(32), "the archive's own identity stays");
    assert.ok("bytes" in b && "files" in b && "runs" in b, "the fields stay in the shape, as null");
  });
});

test("the policy says storage bytes are not in the archive when they live in S3", () => {
  const prev = process.env.FOLDRUN_STORAGE_DRIVER;
  process.env.FOLDRUN_STORAGE_DRIVER = "s3";
  try {
    const p = backupPolicy();
    assert.equal(p.keepLocal, 14);
    assert.ok(p.excludes.some((e) => /object storage/.test(e)));
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_STORAGE_DRIVER;
    else process.env.FOLDRUN_STORAGE_DRIVER = prev;
  }
});

test("the policy: nightly archives unless the install says it is backed up continuously", () => {
  const prev = { mode: process.env.FOLDRUN_BACKUP_MODE, driver: process.env.FOLDRUN_STORAGE_DRIVER };
  try {
    process.env.FOLDRUN_STORAGE_DRIVER = "s3";
    for (const v of [undefined, "", "nightly", "yes"]) {
      if (v === undefined) delete process.env.FOLDRUN_BACKUP_MODE;
      else process.env.FOLDRUN_BACKUP_MODE = v;
      const p = backupPolicy();
      assert.deepEqual([p.mode, p.keepLocal, p.keepOffsiteDays, p.restoreDays, p.objectDays], ["nightly", 14, 15, null, null], String(v));
      assert.match(p.schedule, /^nightly at 03:30/);
    }
    process.env.FOLDRUN_BACKUP_MODE = "continuous";
    const p = backupPolicy();
    assert.deepEqual([p.mode, p.keepLocal, p.keepOffsiteDays, p.restoreDays, p.objectDays, p.encrypted], ["continuous", 0, null, 14, 30, true]);
    const said = JSON.stringify(p);
    assert.doesNotMatch(said, /night|server|region/i, "no archive, no server, no second place");
    assert.ok(p.covers.includes("storage/ files"), "the bytes are kept too, so they are covered");
    assert.ok(!p.excludes.some((e) => /storage/.test(e)));
  } finally {
    for (const [k, v] of [["FOLDRUN_BACKUP_MODE", prev.mode], ["FOLDRUN_STORAGE_DRIVER", prev.driver]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a restore request created during notification remains on the list", async (t) => {
  await inTempData(async (root) => {
    const input = { tenant: "acme", target: "yesterday", what: "runs", by: "a@b.c" };
    const first = await createRestoreRequest(input);
    const read = fs.readFileSync;
    let concurrent: Promise<unknown> | undefined;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
      const snapshot = read(...args);
      if (args[0] === path.join(root, "restore-requests.jsonl") && !concurrent) {
        concurrent = createRestoreRequest(input);
      }
      return snapshot;
    });
    const marking = markRestoreRequestNotified(first.id, true);
    concurrent ??= createRestoreRequest(input);
    await Promise.all([marking, concurrent]);
    assert.equal((await listRestoreRequests("acme")).length, 2);
  });
});
