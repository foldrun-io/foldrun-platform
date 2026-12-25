// code_run jobs on a real Postgres (FOL-303 step 0): the shared room
// reservation across worker copies, the queue's limits under one lock, and
// hold-then-settle against real meter rows. DB-gated like the other *-pg tests:
// FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { sql } from "drizzle-orm";

import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("code jobs on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const RATES = { usdPerCoreSec: 0.06 / 3600, usdPerGibSec: 0.02 / 3600, version: 1 };
  const SMALL = { name: "small" as const, vcpu: 1, memGiB: 1, diskGiB: 2 };
  const made: string[] = [];
  const tenant = () => {
    const t = `cj${crypto.randomBytes(4).toString("hex")}`;
    made.push(t);
    return t;
  };
  let cj: typeof import("../src/code-jobs.ts");
  let usage: typeof import("../src/model-usage.ts");
  let orm: () => ReturnType<typeof import("../src/db.ts").ormRequired>;

  before(async () => {
    const db = await import("../src/db.ts");
    await db.migrate();
    orm = db.ormRequired;
    cj = await import("../src/code-jobs.ts");
    usage = await import("../src/model-usage.ts");
  });
  after(async () => {
    // Nothing left live for the next run's install-wide limit.
    // Only this suite's own tenants.
    for (const t of made) await orm().execute(sql`UPDATE code_jobs SET state = 'cancelled', finished_at = now() WHERE tenant = ${t} AND state IN ('holding', 'queued', 'running', 'sent')`);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  const hold = async (t: string, usd: number) => {
    const r = await usage.reserveCall({ tenant: t, kind: "coding", job: "gateway:k1", provider: "foldrun", model: cj.CODE_MODEL, estimateUsd: usd, priceVersion: 0, margin: 1, payerReason: "wallet" }, 1000);
    assert.ok(r.ok);
    return r.id;
  };
  const realSettle = async (id: string, usd: number) => void (await usage.closeUntilLanded(id, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: usd }));
  const row = async (id: string) => ((await orm().execute(sql`SELECT status, cost_usd::float AS cost FROM model_usage WHERE id = ${id}`)).rows as { status: string; cost: number }[])[0];
  const queue = (t: string, id: string, holdId: string | null, keyId = "k1") =>
    cj.queueCodeJob({ id, tenant: t, keyId, customer: null, invocation: null, input: { command: "echo" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId });

  test("two worker copies claiming at once share one room: the second sees the first's reservation and waits", async () => {
    const t = tenant();
    await queue(t, `cj_${t}a`, "hold-a", "k1");
    await queue(t, `cj_${t}b`, "hold-b", "k2");
    // The account holds 1 vCPU; the cluster lists nothing yet (no pod made).
    const roomOf = async (job: import("../src/code-jobs.ts").CodeJob) => {
      const r = await cj.codeReservations(job.tenant, []);
      await new Promise((ok) => setTimeout(ok, 50)); // both copies read at once, if they could
      return r.cpu + job.size.vcpu > 1 ? { wait: "full" } : { ok: true as const };
    };
    const deps = { room: roomOf } as unknown as import("../src/code-jobs.ts").CodeJobDeps;
    // Two claims in parallel, as two copies would.
    const claimed = await Promise.all([claimFor(deps, t), claimFor(deps, t)]);
    const running = claimed.filter((x) => x === "running").length;
    assert.equal(running, 1, JSON.stringify(claimed));
  });

  // One claim of the account's oldest due job, as the worker's claim does (exported for this test).
  async function claimFor(deps: import("../src/code-jobs.ts").CodeJobDeps, t: string): Promise<string> {
    const j = await cj.claimForTests(deps, t);
    return j?.state ?? "none";
  }

  test("a claim is taken before any price is held: it is not a worker's until activated, and the sweep fails one left holding (free)", async () => {
    const t = tenant();
    const j = await queue(t, `cj_${t}h`, null);
    assert.equal(j.state, "holding");
    assert.equal(await cj.claimForTests({ room: async () => ({ ok: true }) } as never, t), null, "a holding claim is no worker's");
    await orm().execute(sql`UPDATE code_jobs SET created_at = now() - interval '3 minutes' WHERE id = ${j.id}`);
    await cj.sweepCodeJobs(realSettle);
    assert.equal((await cj.getCodeJob(j.id))?.state, "failed");
    assert.equal(await cj.activateCodeJob(j.id, "late-hold"), null, "a late activation finds it failed: its caller releases the hold");
    const k = await queue(t, `cj_${t}k`, null, "k9");
    const on = await cj.activateCodeJob(k.id, "hold-k");
    assert.equal(on?.state, "queued");
    assert.equal(on?.holdId, "hold-k");
  });

  test("the queue's limits hold under one lock: two calls at once on one key, one is refused", async () => {
    const t = tenant();
    const got = await Promise.allSettled([queue(t, `cj_${t}x`, null), queue(t, `cj_${t}y`, null)]);
    assert.equal(got.filter((g) => g.status === "fulfilled").length, 1);
  });

  test("hold then settle on real meter rows: a finished job's hold closes at its charge; a hold no job took closes at zero; a live job's hold is kept alive", async () => {
    const t = tenant();
    const held = await hold(t, 0.02);
    await queue(t, `cj_${t}s`, held);
    // Finished by a worker that died before settling: the sweep settles it from the row.
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', charge_usd = 0.000044, finished_at = now() - interval '2 minutes' WHERE id = ${`cj_${t}s`}`);
    const settle = async (id: string, usd: number) => {
      const r = await usage.closeUntilLanded(id, { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: usd });
      assert.ok(r.landed);
    };
    // An orphan hold, six minutes old, no job names it.
    const orphan = await hold(t, 0.5);
    await orm().execute(sql`UPDATE model_usage SET created_at = now() - interval '6 minutes' WHERE id = ${orphan}`);
    // A live job's hold, last heard of twenty minutes ago.
    const t2 = tenant();
    const liveHold = await hold(t2, 0.3);
    await queue(t2, `cj_${t2}l`, liveHold);
    await orm().execute(sql`UPDATE model_usage SET created_at = now() - interval '20 minutes', last_seen_at = now() - interval '20 minutes' WHERE id = ${liveHold}`);
    await cj.sweepCodeJobs(settle);
    assert.deepEqual(await row(held), { status: "closed", cost: 0.000044 });
    assert.deepEqual(await row(orphan), { status: "closed", cost: 0 });
    assert.equal((await row(liveHold)).status, "open");
    const stale = await usage.unsettledCalls(500, 15 * 60_000);
    assert.ok(!stale.some((r) => r.id === liveHold), "a live job's hold is not swept at its whole estimate");
    assert.ok((await cj.getCodeJob(`cj_${t}s`))?.settledAt, "settled once, marked");
  });

  test("an orphan hold is never closed while its account has a claim being admitted, whatever the hold's clock says", async () => {
    const t = tenant();
    const claim = await queue(t, `cj_${t}o`, null, "k1");
    const h = await hold(t, 0.4);
    // The gateway's clock five minutes behind: the hold looks old already.
    await orm().execute(sql`UPDATE model_usage SET created_at = now() - interval '10 minutes' WHERE id = ${h}`);
    await cj.sweepCodeJobs(realSettle);
    assert.equal((await row(h)).status, "open", "its claim may still name it");
    assert.equal((await cj.activateCodeJob(claim.id, h))?.state, "queued");
    await cj.sweepCodeJobs(realSettle);
    assert.equal((await row(h)).status, "open", "a hold its job names is never an orphan");
  });

  test("a step's pod reserved on one worker is counted by a code claim on another before the pod is listed (D8 (a)); once listed, counted once; a failed create drops it", async () => {
    const t = tenant();
    const blocked = (cap: number) => (r: { cpu: number }) => (r.cpu + 1 > cap ? "full" : null);
    const pod = `foldrun-run-${t}`;
    const got = await cj.reserveFlowPod({ tenant: t, pod, vcpu: 1, memGiB: 1, diskGiB: 2, pods: [], blocked: blocked(1) });
    assert.ok("release" in got);
    // A code claim's read (or a second step's): the step's vCPU counted while its pod is not listed.
    assert.equal((await cj.codeReservations(t, [])).cpu, 1);
    const second = await cj.reserveFlowPod({ tenant: t, pod: `${pod}-b`, vcpu: 1, memGiB: 1, diskGiB: 2, pods: [], blocked: blocked(1) });
    assert.deepEqual(second, { wait: "full" }, "a second step on another worker sees the first's reservation");
    // Listed: its pod counts it, the row does not count it again.
    assert.equal((await cj.codeReservations(t, [{ metadata: { name: pod, labels: {} } } as never])).cpu, 0);
    await (got as { release: (c: boolean) => Promise<void> }).release(true);
    assert.equal((await cj.codeReservations(t, [])).cpu, 1, "a created pod's row stays until it expires");
    const third = await cj.reserveFlowPod({ tenant: t, pod: `${pod}-c`, vcpu: 1, memGiB: 1, diskGiB: 2, pods: [], blocked: blocked(5) });
    await (third as { release: (c: boolean) => Promise<void> }).release(false);
    assert.equal((await cj.codeReservations(t, [])).cpu, 1, "a failed create's row is dropped");
    await cj.dropFlowReservation(pod);
    assert.equal((await cj.codeReservations(t, [])).cpu, 0, "a deleted pod's room is free at once, not when its row expires");
    await orm().execute(sql`DELETE FROM pod_reservations WHERE tenant = ${t}`);
  });
}
