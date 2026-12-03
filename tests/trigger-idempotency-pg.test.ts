// Idempotency keys with a database and no Redis (FOL-729): every pod answers
// "seen it" the same way, because the claim is a row, not a pod's memory.
//
// DB-gated like the other *-pg tests: FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("idempotency keys on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  // No Redis, whatever the caller's shell holds: the case under test.
  delete process.env.FOLDRUN_REDIS_URL;
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-idem-pg-"));
  const gate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/trigger-gate.ts");
  let tg: typeof import("../src/trigger-gate.ts");

  before(async () => {
    const db = await import("../src/db.ts");
    await db.migrate();
    tg = await import("../src/trigger-gate.ts");
  });
  after(async () => {
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  /** claimRequestKey in another process: another pod, with its own memory. */
  const otherPod = async (tenant: string, key: string, runId: string): Promise<string | null> => {
    const js = `const g = await import(${JSON.stringify(gate)}); const r = await g.claimRequestKey(${JSON.stringify(tenant)}, "desk", "run", ${JSON.stringify(key)}, ${JSON.stringify(runId)}); console.log(JSON.stringify(r)); process.exit(0);`;
    const env = { ...process.env };
    delete env.FOLDRUN_REDIS_URL;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", js], { env });
    return JSON.parse(stdout.trim().split("\n").pop()!) as string | null;
  };

  test("a manual run's Idempotency-Key claimed on one pod is a duplicate on another, without Redis (FOL-729)", async () => {
    const tenant = `id${crypto.randomBytes(4).toString("hex")}`;
    const key = `k-${crypto.randomBytes(4).toString("hex")}`;
    assert.equal(await tg.claimRequestKey(tenant, "desk", "run", key, "run-a"), null, "claimed here");
    await tg.noteRequestRun(tenant, "desk", "run", key, "run-a");
    assert.equal(await otherPod(tenant, key, "run-b"), "run-a", "the other pod is told which run it started");
    // Released (a start refused before it had a run): free again on every pod.
    const key2 = `k-${crypto.randomBytes(4).toString("hex")}`;
    assert.equal(await tg.claimRequestKey(tenant, "desk", "run", key2, ""), null);
    await tg.releaseRequestKey(tenant, "desk", "run", key2);
    assert.equal(await otherPod(tenant, key2, "run-c"), null, "a released key is claimed anew");
    assert.equal(await tg.claimRequestKey(tenant, "desk", "run", key2, "run-d"), "run-c", "and is then the other pod's");
  });
}
