// FOL-668: kept answers on a real Postgres. DB-gated: FOLDRUN_TEST_DATABASE_URL=postgres://… npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import { digestOf, REUSE_MAX_AGE_MS } from "../../foldrun-core/src/step-reuse.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("step_reuse (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  const entry = (key: string, at = new Date().toISOString()) => ({ key, run: "r1", step: 0, attempt: "a1", at, result: "PASS", resultDigest: digestOf("PASS"), conclusion: null, hasData: true, data: { ok: true } as unknown });

  test("a kept answer round-trips, is replaced by key, and is the project's alone", async () => {
    const { pgReuseStore } = await import("../src/step-reuse-pg.ts");
    const s = pgReuseStore();
    const t = `ru${crypto.randomBytes(4).toString("hex")}`;
    const key = crypto.randomBytes(32).toString("hex");
    assert.equal(await s.get(t, "desk", key), null);
    await s.put(t, "desk", entry(key));
    const got = await s.get(t, "desk", key);
    assert.equal(got?.run, "r1");
    assert.deepEqual(got?.data, { ok: true });
    assert.equal(await s.get(t, "other", key), null, "another project never sees it");
    await s.put(t, "desk", { ...entry(key), run: "r2" });
    assert.equal((await s.get(t, "desk", key))?.run, "r2");
    // A JSON null is data, and stays data; no data stays none.
    const k2 = crypto.randomBytes(32).toString("hex");
    await s.put(t, "desk", { ...entry(k2), data: null });
    const n = await s.get(t, "desk", k2);
    assert.equal(n?.hasData, true);
    assert.equal(n?.data, null);
    const k3 = crypto.randomBytes(32).toString("hex");
    await s.put(t, "desk", { ...entry(k3), hasData: false, data: undefined });
    assert.equal((await s.get(t, "desk", k3))?.hasData, false);
    const { deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    await deleteWorkspaceSessionMessages(t, "desk");
    assert.equal(await s.get(t, "desk", key), null, "deleting the project deletes its kept answers");
  });

  test("keeping a new answer takes the project's expired rows with it", async () => {
    const { pgReuseStore } = await import("../src/step-reuse-pg.ts");
    const s = pgReuseStore();
    const t = `ru${crypto.randomBytes(4).toString("hex")}`;
    const old = crypto.randomBytes(32).toString("hex");
    await s.put(t, "desk", entry(old, new Date(Date.now() - REUSE_MAX_AGE_MS - 3600_000).toISOString()));
    await s.put(t, "desk", entry(crypto.randomBytes(32).toString("hex")));
    assert.equal(await s.get(t, "desk", old), null);
  });
}
