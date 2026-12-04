// Plan limits, slice 2 on a real Postgres (FOL-713 step 6): a job lined up
// carries its account's run cap, and the claim steps over it at that cap; a
// plan bought while runs wait gives the waiting jobs the new cap (Codex r1
// #9), so they start without waiting for one to end.
// DB-gated like the other *-pg tests: FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("plan limits at once on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-at-once-pg-"));
  const T = `cap${crypto.randomBytes(4).toString("hex")}`;
  let orm: () => ReturnType<typeof import("../src/db.ts").ormRequired>;
  let queue: typeof import("../src/queue.ts");
  let qdb: typeof import("../src/queue-db.ts");
  let billing: typeof import("../src/billing.ts").billing;

  before(async () => {
    const db = await import("../src/db.ts");
    await db.migrate();
    orm = db.ormRequired;
    queue = await import("../src/queue.ts");
    qdb = await import("../src/queue-db.ts");
    billing = (await import("../src/billing.ts")).billing;
  });
  after(async () => {
    await orm().execute(sql`DELETE FROM queue WHERE tenant = ${T}`);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  test("a plan bought while runs wait: the waiting jobs take its run cap at the next refresh, and the claim lets them start", async () => {
    const b = billing() as unknown as Record<string, unknown>;
    const prev = { enabled: b.enabled, plan: b.plan };
    let cap = 1;
    Object.assign(b, { enabled: () => true, plan: async () => ({ concurrency: cap }) });
    try {
      for (const id of ["r-a", "r-b", "r-c"]) await qdb.enqueueDb({ runId: `${T}-${id}`, tenant: T, workspace: "desk", accountCap: 1 });
      const first = await qdb.claimNextDb("w1");
      assert.equal(first?.tenant, T);
      // At its cap of one: the claim steps over the other two.
      const mine = async () => ((await orm().execute(sql`SELECT count(*)::int AS n FROM queue WHERE tenant = ${T} AND claimed_at IS NOT NULL`)).rows as { n: number }[])[0]!.n;
      for (let i = 0; i < 3; i++) await qdb.claimNextDb("w1");
      assert.equal(await mine(), 1);
      // The plan moves up to five: nothing changes until the refresh…
      cap = 5;
      queue.resetCapRefreshForTests();
      assert.equal(await queue.refreshWaitingCaps(), 2, "both waiting rows take the new cap");
      for (let i = 0; i < 3; i++) await qdb.claimNextDb("w1");
      assert.equal(await mine(), 3, "…then the waiting runs start");
      // A refresh with nothing changed writes nothing, and the next one waits its turn.
      queue.resetCapRefreshForTests();
      assert.equal(await queue.refreshWaitingCaps(), 0);
      assert.equal(await queue.refreshWaitingCaps(), 0);
    } finally {
      Object.assign(b, prev);
    }
  });
}
