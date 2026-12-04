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
      // One of them claimed (by hand: claimNextDb would take any account's row in a shared database).
      await orm().execute(sql`UPDATE queue SET claimed_at = now(), claimed_by = 'w1' WHERE run_id = ${`${T}-r-a`}`);
      const caps = async () => ((await orm().execute(sql`SELECT run_id, account_cap FROM queue WHERE tenant = ${T} ORDER BY run_id`)).rows as { run_id: string; account_cap: number | null }[]).map((r) => r.account_cap);
      assert.deepEqual(await caps(), [1, 1, 1]);
      // The plan moves up to five: the waiting rows take it at the next refresh, the claimed one is left as it is.
      cap = 5;
      queue.resetCapRefreshForTests();
      // (Every account's waiting rows are refreshed; a shared test database has others', so only ours are read.)
      assert.ok((await queue.refreshWaitingCaps()) >= 2);
      assert.deepEqual(await caps(), [1, 5, 5], "both waiting rows take the new cap");
      // The claim's own rule now lets them start: under a cap of 5 with one claimed.
      const eligible = ((await orm().execute(sql`SELECT count(*)::int AS n FROM queue q WHERE q.tenant = ${T} AND q.claimed_at IS NULL
        AND (SELECT count(*) FROM queue c WHERE c.tenant = q.tenant AND c.claimed_at IS NOT NULL) < q.account_cap`)).rows as { n: number }[])[0]!.n;
      assert.equal(eligible, 2);
      // A refresh with nothing changed writes nothing, and the next one waits its turn.
      queue.resetCapRefreshForTests();
      assert.equal(await queue.refreshWaitingCaps(), 0);
      cap = 2;
      assert.equal(await queue.refreshWaitingCaps(), 0, "inside its interval: nothing read");
      assert.deepEqual(await caps(), [1, 5, 5]);
    } finally {
      Object.assign(b, prev);
    }
  });
}
