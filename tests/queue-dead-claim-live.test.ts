// A worker pod that dies holding a claim: its run goes back to the queue and
// another worker takes it (the two-platform-node plan, 9 Dec 2026: "kill
// either host under a burst; nothing accepted is lost").
//
// The unit test of claimOwnerDead (queue.test.ts) checks the rule; this one
// runs the pass a surviving worker runs every 30 s (recoverDeadClaims)
// against a real Postgres queue and a real Redis lease. A pod "dies" by
// what a killed pod does: it stops renewing, and its worker lease lapses.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//   FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 \
//   node --test tests/queue-dead-claim-live.test.ts
//
// Skipped, and says so, without both.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const redis = process.env.FOLDRUN_TEST_REDIS_URL;
const opts = { skip: url && redis ? false : "set FOLDRUN_TEST_DATABASE_URL and FOLDRUN_TEST_REDIS_URL to run against Postgres and Redis" };
takeTurnsOnLiveDb(url && redis ? url : undefined);

if (url && redis) {
  // The password apart (db.ts passes it verbatim, so decoded), the URL's
  // query (sslmode, sslrootcert) kept, and no inherited direct URL: migrate()
  // would apply through it to some other database (Codex).
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.toString();
  delete process.env.FOLDRUN_DATABASE_DIRECT_URL;
  process.env.FOLDRUN_REDIS_URL = redis;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

before(async () => {
  if (!url || !redis) return;
  const { migrate } = await import("../src/db.ts");
  await migrate();
});

after(async () => {
  if (!url || !redis) return;
  const { resetPool } = await import("../src/db.ts");
  const { cache } = await import("../src/cache.ts");
  await resetPool().catch(() => {});
  // quit() is refused while disconnected (no offline queue), and the client would go on reconnecting (Codex r2).
  cache()?.disconnect();
});

test("a dead worker's claim is handed back and another worker takes it; a live worker's is kept", opts, async (t) => {
  const q = await import("../src/queue-db.ts");
  const { orm } = await import("../src/db.ts");
  const { takeLease, cache, cacheConnected } = await import("../src/cache.ts");
  const { recoverDeadClaims } = await import("../src/queue.ts");
  await orm()!.execute("TRUNCATE queue");
  // Emptied after, pass or fail, so no fake job is left in the shared test database (Codex r5).
  t.after(async () => {
    await orm()!.execute("TRUNCATE queue").catch(() => {});
  });
  const tag = Math.random().toString(36).slice(2, 8);
  const dying = `dying-${tag}`;
  const alive = `alive-${tag}`;
  assert.equal(await cacheConnected(5_000), true, "Redis answers");
  const c = cache()!;
  const survivor = `survivor-${tag}`;
  const survivorOwner = `${survivor}:33-ccc/1`;
  const leases = [`lease:worker:${dying}`, `lease:worker:${alive}`, `lease:worker:${survivor}`];
  await c.del(...leases);
  // Gone after, pass or fail: a status check reads any worker: lease as a live worker (Codex r4).
  t.after(async () => {
    await c.del(...leases).catch(() => {});
  });
  assert.equal((await takeLease(`worker:${survivor}`, `${survivor}:33-ccc`, 60_000)).held, true);

  // Two pods, each holding its worker lease (what startWorker takes) and one claim.
  const dyingOwner = `${dying}:11-aaa`;
  const aliveOwner = `${alive}:22-bbb`;
  assert.equal((await takeLease(`worker:${dying}`, dyingOwner, 60_000)).held, true);
  assert.equal((await takeLease(`worker:${alive}`, aliveOwner, 60_000)).held, true);
  await q.enqueueDb({ tenant: "a", workspace: "w", runId: `r-dying-${tag}` });
  await q.enqueueDb({ tenant: "b", workspace: "w", runId: `r-alive-${tag}` });
  const first = await q.claimNextDb(`${dyingOwner}/1`);
  const second = await q.claimNextDb(`${aliveOwner}/1`);
  assert.equal(first?.runId, `r-dying-${tag}`);
  assert.equal(second?.runId, `r-alive-${tag}`);

  // Both alive: nothing is handed back, and a third worker finds nothing to take.
  assert.deepEqual(await recoverDeadClaims(), []);
  assert.equal(await q.claimNextDb(survivorOwner), null);

  // The dying pod is killed: no more renewals, so its lease lapses (made to
  // lapse now, only after both were seen alive, so a slow machine cannot
  // expire it early).
  await c.pexpire(`lease:worker:${dying}`, 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await recoverDeadClaims(), [`r-dying-${tag}`], "only the dead pod's claim goes back");
  assert.deepEqual(await recoverDeadClaims(), [], "and only once");

  // The surviving worker takes it; the live pod's run stays with it.
  const taken = await q.claimNextDb(survivorOwner);
  assert.equal(taken?.runId, `r-dying-${tag}`, "the dead pod's run is driven again, not lost");
  assert.equal(await q.claimNextDb(survivorOwner), null, "the live pod's run was never offered");
  assert.equal((await q.statsDb()).pending, 0);
  assert.deepEqual(await recoverDeadClaims(), [], "the survivor holds its lease: its new claim is not handed back again");
  assert.equal(await q.hasJobDb(`r-alive-${tag}`), true);

  // The dead pod, had it come back, cannot let go of a run that is no longer its claim.
  await q.releaseDb(`r-dying-${tag}`, `${dyingOwner}/1`);
  assert.equal(await q.hasJobDb(`r-dying-${tag}`), true, "a late release by the dead owner leaves the survivor's job");
  assert.deepEqual(
    (await q.claimedRowsDb()).filter((r) => r.runId === `r-dying-${tag}`),
    [{ runId: `r-dying-${tag}`, claimedBy: survivorOwner }],
    "still claimed by the survivor, so no third worker can take it",
  );
});

test("no Redis: the live pass judges no claim dead (the stale window at boot still applies)", opts, async (t) => {
  const q = await import("../src/queue-db.ts");
  const { orm } = await import("../src/db.ts");
  const { recoverDeadClaims } = await import("../src/queue.ts");
  await orm()!.execute("TRUNCATE queue");
  // Emptied after, pass or fail, so no fake job is left in the shared test database (Codex r5).
  t.after(async () => {
    await orm()!.execute("TRUNCATE queue").catch(() => {});
  });
  await q.enqueueDb({ tenant: "a", workspace: "w", runId: "r-x" });
  assert.equal((await q.claimNextDb("nolease:44-ddd/1"))?.runId, "r-x");
  const saved = process.env.FOLDRUN_REDIS_URL;
  // cacheEnabled() reads the variable on each call: with none set the pass decides nothing,
  // because without a lease to ask, a live worker could not be told from a dead one.
  delete process.env.FOLDRUN_REDIS_URL;
  try {
    assert.deepEqual(await recoverDeadClaims(), []);
  } finally {
    process.env.FOLDRUN_REDIS_URL = saved;
  }
  assert.deepEqual((await q.claimedRowsDb()).filter((r) => r.runId === "r-x"), [{ runId: "r-x", claimedBy: "nolease:44-ddd/1" }], "still claimed by its owner, not dropped");
});
