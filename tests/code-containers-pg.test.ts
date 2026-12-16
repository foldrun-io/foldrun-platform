// code_execution's containers on a real Postgres (plan S1): the claim takes a container under its row's lock, one call
// at a time; the pod and its sealed token written once; idle seconds read on the database's clock; the sweep's SQL.
// DB-gated like the other *-pg tests: FOLDRUN_TEST_DATABASE_URL=postgres://… npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { sql } from "drizzle-orm";

import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
// Room for the many containers these tests make; the cap has its own test.
process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1000";
takeTurnsOnLiveDb(url);

if (!url) {
  test("code containers on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const RATES = { usdPerCoreSec: 0.06 / 3600, usdPerGibSec: 0.02 / 3600, version: 1 };
  const SMALL = { name: "small" as const, vcpu: 1, memGiB: 1, diskGiB: 2 };
  const made: string[] = [];
  const tenant = () => {
    const t = `cc${crypto.randomBytes(4).toString("hex")}`;
    made.push(t);
    return t;
  };
  let cj: typeof import("../src/code-jobs.ts");
  let boxes: typeof import("../src/code-containers.ts");
  let orm: () => ReturnType<typeof import("../src/db.ts").ormRequired>;

  before(async () => {
    const db = await import("../src/db.ts");
    await db.migrate();
    orm = db.ormRequired;
    cj = await import("../src/code-jobs.ts");
    boxes = await import("../src/code-containers.ts");
  });
  after(async () => {
    for (const t of made) {
      await orm().execute(sql`UPDATE code_jobs SET state = 'cancelled', finished_at = now() WHERE tenant = ${t} AND state IN ('holding', 'queued', 'running', 'sent')`);
      await orm().execute(sql`DELETE FROM code_containers WHERE tenant = ${t}`);
    }
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  const line = (o: object) => JSON.stringify(o);
  const ok = { lines: [line({ t: "start" }), line({ t: "exit", code: 0, signal: null, timed_out: false, secs: 1, out_bytes: 0, err_bytes: 0 })], startAt: 1000, endAt: 2000 };
  function deps(over: Partial<import("../src/code-jobs.ts").CodeJobDeps> = {}) {
    const madePods: string[] = [];
    const tokens: string[] = [];
    const deleted: string[] = [];
    const d: import("../src/code-jobs.ts").CodeJobDeps = {
      room: async () => ({ ok: true }),
      ensurePod: async (o) => {
        madePods.push(o.container ?? o.job.id);
        return { pod: `pod-${madePods.length}`, ip: "10.0.0.9" };
      },
      deletePod: async (p) => void deleted.push(p),
      call: async (o) => {
        tokens.push(o.token);
        o.onStart?.();
        return ok;
      },
      settle: async () => {},
      touch: async () => {},
      ...over,
    };
    return { d, madePods, tokens, deleted };
  }
  const created = <T,>(r: T): Exclude<T, { refused: unknown }> => {
    if (r && typeof r === "object" && "refused" in r) throw new Error(JSON.stringify(r));
    return r as Exclude<T, { refused: unknown }>;
  };
  const queue = (t: string, id: string, containerId: string, keyId = `k-${id}`) =>
    cj.queueCodeJob({ id, tenant: t, keyId, customer: null, invocation: null, input: { command: "echo" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: `hold-${id}`, containerId });
  const run = async (f: ReturnType<typeof deps>, t: string) => {
    const j = await cj.claimForTests(f.d, t);
    assert.ok(j && j.state === "running", JSON.stringify(j?.state));
    await cj.runCodeJob(j!, f.d);
    return j!;
  };

  test("the migration made the table; a container is created live and read back; another team's is not found", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: "k1", customer: null, size: SMALL }));
    const got = await boxes.getCodeContainer(t, c.id);
    assert.equal(got?.state, "live");
    assert.deepEqual(got?.size, SMALL);
    assert.ok(Math.abs(c.expiresAt - (Date.now() + 30 * 86_400_000)) < 60_000);
    assert.equal(await boxes.getCodeContainer(`${t}x`, c.id), null);
  });

  test("two calls: the pod made once, its token sealed on the row and opened for the second; the idle clock on the database's", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const f = deps();
    await queue(t, `cj_${t}_1`, c.id);
    await run(f, t);
    const row = await boxes.readContainer(c.id);
    assert.equal(row?.podName, "pod-1");
    assert.ok(row?.tokenSealed && !row.tokenSealed.includes(f.tokens[0]!), "sealed, never the token itself");
    assert.equal(row?.busyJob, null);
    assert.ok(row?.lastEndAt);
    assert.ok(row?.podAt && Math.abs(row.podAt - Date.now()) < 60_000, "its pod's start is kept");
    assert.equal(row?.tailJob, `cj_${t}_1`, "its idle after it is being counted");
    const pending = (await orm().execute(sql`SELECT settled_at FROM code_jobs WHERE id = ${`cj_${t}_1`}`)).rows as { settled_at: unknown }[];
    assert.equal(pending[0]!.settled_at, null, "not settled while its idle is counted");
    // 40 s of idle, as the database sees it, then the next call takes the container: charged to the first.
    const lastEnd = ((await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '40 seconds' WHERE id = ${c.id} RETURNING last_end_at::text AS at`)).rows[0] as { at: string }).at;
    await queue(t, `cj_${t}_2`, c.id);
    await run(f, t);
    assert.deepEqual(f.madePods, [c.id], "made once, labelled with the container");
    assert.equal(f.tokens[1], f.tokens[0], "the second call opened the sealed token");
    const one = await cj.getCodeJob(`cj_${t}_1`);
    // To the second call's send, as stored: 40 s, plus whatever a loaded machine took to send it.
    const gap = Number(((await orm().execute(sql`SELECT extract(epoch FROM (j.sent_at - ${lastEnd}::timestamptz))::float8 AS s FROM code_jobs j WHERE id = ${`cj_${t}_2`}`)).rows[0] as { s: number }).s);
    assert.ok(gap >= 40, String(gap));
    assert.ok(Math.abs(one!.result!.idle_seconds! - gap) <= 1, `${one?.result?.idle_seconds} vs ${gap}`);
    assert.equal(one?.chargeUsd, cj.codeCost(1 + one!.result!.idle_seconds!, SMALL, RATES));
    const secs = (await orm().execute(sql`SELECT charged_secs FROM code_jobs WHERE id = ${`cj_${t}_1`}`)).rows as { charged_secs: number }[];
    assert.equal(Number(secs[0]!.charged_secs), 1 + one!.result!.idle_seconds!, "the Usage meter counts the idle seconds too");
    const settled: [string, number][] = [];
    await cj.settleContainerJobs(async (id, usd) => void settled.push([id, usd]));
    assert.ok(settled.some(([id, usd]) => id === `hold-cj_${t}_1` && usd === one!.chargeUsd), JSON.stringify(settled));
    assert.ok(!settled.some(([id]) => id === `hold-cj_${t}_2`), "the second's idle is still being counted");
    // The container ends (idle past five minutes): the last call is charged its 300 s.
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '1 hour' WHERE id = ${c.id}`);
    await boxes.sweepCodeContainers(async () => {}, () => true);
    const two = await cj.getCodeJob(`cj_${t}_2`);
    assert.equal(two?.result?.idle_seconds, 300);
    assert.equal(two?.chargeUsd, cj.codeCost(301, SMALL, RATES));
  });

  test("one call at a time: while one holds the container, a second claim leaves its job queued; a failed claim lets it go", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const f = deps();
    await queue(t, `cj_${t}_a`, c.id);
    const a = await cj.claimForTests(f.d, t);
    assert.equal(a?.state, "running");
    assert.equal((await boxes.readContainer(c.id))?.busyJob, `cj_${t}_a`);
    await queue(t, `cj_${t}_b`, c.id);
    const b = await cj.claimForTests(f.d, t);
    assert.equal(b?.state, "queued", "it waits for the container");
    assert.equal((await cj.getCodeJob(`cj_${t}_b`))?.state, "queued");
    await cj.runCodeJob(a!, f.d);
    assert.equal((await boxes.readContainer(c.id))?.busyJob, null);
    // A room wait gives the container back in the same transaction.
    await orm().execute(sql`UPDATE code_jobs SET not_before = now() WHERE id = ${`cj_${t}_b`}`);
    const waiting = deps({ room: async () => ({ wait: "full" }) });
    await orm().execute(sql`UPDATE code_containers SET pod_name = NULL WHERE id = ${c.id}`);
    const w = await cj.claimForTests(waiting.d, t);
    assert.equal(w?.state, "queued");
    assert.equal((await boxes.readContainer(c.id))?.busyJob, null, "a room wait leaves the container free");
  });

  test("an expired container fails its call free and is let go; the sweep ends it", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await orm().execute(sql`UPDATE code_containers SET expires_at = now() - interval '1 second', pod_name = 'pod-old' WHERE id = ${c.id}`);
    const f = deps();
    await queue(t, `cj_${t}_x`, c.id);
    const j = await cj.claimForTests(f.d, t);
    assert.equal(j?.state, "failed");
    assert.match((await cj.getCodeJob(`cj_${t}_x`))?.error ?? "", /^invalid_tool_input: the container has ended or expired/);
    assert.equal((await boxes.getCodeContainer(t, c.id))?.state, "ended", "past its expiry it reads ended at once");
    const deleted: string[] = [];
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => false);
    assert.ok(deleted.includes("pod-old"));
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  });

  test("the sweep: idle past five minutes ends and deletes its pod; idle less stays; busy with a lost job ends", async () => {
    const t = tenant();
    const idle = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const fresh = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const lost = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-idle', last_end_at = now() - interval '301 seconds' WHERE id = ${idle.id}`);
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-fresh', last_end_at = now() - interval '30 seconds' WHERE id = ${fresh.id}`);
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-lost', busy_job = 'cj_dead' WHERE id = ${lost.id}`);
    const deleted: string[] = [];
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), (j) => j !== "cj_dead");
    assert.ok(deleted.includes("pod-idle") && deleted.includes("pod-lost") && !deleted.includes("pod-fresh"), deleted.join(","));
    assert.equal((await boxes.readContainer(fresh.id))?.state, "live");
    const live = await boxes.liveCodeContainerIds();
    assert.ok(live.has(fresh.id) && !live.has(idle.id) && !live.has(lost.id));
  });

  test("the sweep decides on the row as it is: a container idle in the past but taken by a live call now is never ended", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_l`, c.id);
    await orm().execute(sql`UPDATE code_jobs SET state = 'running' WHERE id = ${`cj_${t}_l`}`);
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-taken', busy_job = ${`cj_${t}_l`}, last_end_at = now() - interval '1 hour' WHERE id = ${c.id}`);
    // jobLive says nothing is live: on Postgres the sweep reads code_jobs itself, under the row's lock.
    const deleted: string[] = [];
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => false);
    assert.ok(!deleted.includes("pod-taken"));
    assert.equal((await boxes.readContainer(c.id))?.state, "live");
  });

  test("a container whose job finished a moment ago is not lost: the worker frees it next; past the grace it is", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_d`, c.id);
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', finished_at = now() WHERE id = ${`cj_${t}_d`}`);
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-done', busy_job = ${`cj_${t}_d`}, last_end_at = now() WHERE id = ${c.id}`);
    const deleted: string[] = [];
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => false);
    assert.equal((await boxes.readContainer(c.id))?.state, "live", "between the outcome's write and the release");
    await orm().execute(sql`UPDATE code_jobs SET finished_at = now() - make_interval(secs => ${boxes.LOST_GRACE_S + 5}) WHERE id = ${`cj_${t}_d`}`);
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => false);
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    assert.ok(deleted.includes("pod-done"));
  });

  test("a worker lost after writing a call's outcome: the sweep charges that call the idle since it finished", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_lw`, c.id);
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', charged_secs = 1, charge_usd = ${cj.codeCost(1, SMALL, RATES)}, result = ${JSON.stringify({ exit_code: 0, stdout: "", stderr: "", seconds: 1, cost_usd: cj.codeCost(1, SMALL, RATES) })}::jsonb, finished_at = now() - make_interval(secs => ${boxes.LOST_GRACE_S + 30}) WHERE id = ${`cj_${t}_lw`}`);
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-lw', busy_job = ${`cj_${t}_lw`} WHERE id = ${c.id}`);
    await boxes.sweepCodeContainers(async () => {}, () => false);
    const j = (await orm().execute(sql`SELECT charged_secs FROM code_jobs WHERE id = ${`cj_${t}_lw`}`)).rows as { charged_secs: number }[];
    const idle = Number(j[0]!.charged_secs) - 1;
    assert.ok(idle >= boxes.LOST_GRACE_S + 30 - 1 && idle <= boxes.LOST_GRACE_S + 32, String(idle));
    assert.equal((await boxes.readContainer(c.id))?.tailJob, null);
  });

  test("a call after five minutes idle runs nothing; the sweep ends the container and deletes its pod", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-i', pod_ip = '10.0.0.9', pod_at = now(), last_end_at = now() - interval '301 seconds' WHERE id = ${c.id}`);
    await queue(t, `cj_${t}_i`, c.id);
    const j = await cj.claimForTests(deps().d, t);
    assert.equal(j?.state, "failed");
    const deleted: string[] = [];
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => true);
    assert.ok(deleted.includes("pod-i"), "the next sweep ends it and deletes its pod by name");
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  });

  test("a pod near its life: its container takes no call, and once free the sweep ends it", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'pod-aged', pod_ip = '10.0.0.9', last_end_at = now(), pod_at = now() - make_interval(secs => ${boxes.CONTAINER_POD_LIFE_S - boxes.CONTAINER_POD_RETIRE_S + 5}) WHERE id = ${c.id}`);
    await queue(t, `cj_${t}_g`, c.id);
    const j = await cj.claimForTests(deps().d, t);
    assert.equal(j?.state, "failed");
    const deleted: string[] = [];
    await boxes.sweepCodeContainers(async (p) => void deleted.push(p), () => true);
    assert.ok(deleted.includes("pod-aged"));
  });

  test("a broken pod ends the container in the database, and its pod is deleted", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const f = deps({ call: async (o) => (o.onStart?.(), { lines: [line({ t: "start" })], startAt: 1000, endAt: 3000 }) });
    await queue(t, `cj_${t}_c`, c.id);
    await run(f, t);
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    assert.deepEqual(f.deleted, ["pod-1"]);
  });

  test("a team deleted ends its containers; reservations skip a job whose container's pod is listed", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_r`, c.id);
    await orm().execute(sql`UPDATE code_jobs SET state = 'running' WHERE id = ${`cj_${t}_r`}`);
    await orm().execute(sql`UPDATE code_containers SET pod_name = 'p', busy_job = ${`cj_${t}_r`} WHERE id = ${c.id}`);
    const listed = [{ metadata: { name: "p", labels: { "foldrun.io/code-job": c.id } } }] as never;
    assert.equal((await cj.codeReservations(t, listed)).count, 0, "counted from the pod's listing, not twice");
    assert.equal((await cj.codeReservations(t, [])).count, 1);
    await boxes.endTenantContainers(t);
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  });

  test("code_run at once on Postgres: two creations at once never both take the last place", async () => {
    const t = tenant();
    const was = process.env.FOLDRUN_CODE_RUN_AT_ONCE;
    process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1";
    try {
      const both = await Promise.all([1, 2].map(() => boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL })));
      assert.equal(both.filter((r) => "refused" in r).length, 1, JSON.stringify(both));
      await assert.rejects(cj.queueCodeJob({ id: `cj_${t}_one`, tenant: t, keyId: "k9", customer: null, invocation: null, input: { command: "x" }, options: { size: "small", timeout_s: 60 }, size: SMALL, rates: RATES, holdId: "h" }), /already running/);
      const got = both.find((r) => !("refused" in r)) as { id: string };
      await queue(t, `cj_${t}_in`, got.id);
    } finally {
      process.env.FOLDRUN_CODE_RUN_AT_ONCE = was;
    }
  });

  // Codex on S1 (16 Dec 2026): the tail stays named until the next call went out, measured to its send; a send taken
  // back never moves it; a pod that died between calls ends its container when it stopped.
  const tailAndNext = async (t: string, tag: string) => {
    const f = deps();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_${tag}t`, c.id);
    await run(f, t);
    await queue(t, `cj_${t}_${tag}n`, c.id);
    const tailId = `cj_${t}_${tag}t`, next = `cj_${t}_${tag}n`;
    assert.equal((await boxes.readContainer(c.id))?.tailJob, tailId);
    await orm().execute(sql`UPDATE code_containers SET busy_job = ${next}, last_end_at = now() - interval '100 seconds' WHERE id = ${c.id}`);
    return { c, tailId, next, f };
  };
  const idleOf = async (id: string) => (await cj.getCodeJob(id))?.result?.idle_seconds;
  const settledAt = async (id: string) => ((await orm().execute(sql`SELECT settled_at FROM code_jobs WHERE id = ${id}`)).rows[0] as { settled_at: Date | null }).settled_at;

  test("on Postgres: the tail is closed, measured to the next call's send, only once that call is over; then settled", async () => {
    const t = tenant();
    const { c, tailId, next, f } = await tailAndNext(t, "a");
    assert.equal(await boxes.closeSentTails(), 0, "not sent: stays named");
    await cj.settleContainerJobs(f.d.settle);
    assert.equal(await settledAt(tailId), null);
    // Sent, still running (its send could still be taken back if its worker stalls): stays named.
    await orm().execute(sql`UPDATE code_jobs SET state = 'sent', sent_at = now() - interval '40 seconds' WHERE id = ${next}`);
    assert.equal(await boxes.closeSentTails(), 0, "a running call keeps it named");
    await cj.settleContainerJobs(f.d.settle);
    assert.equal(await settledAt(tailId), null);
    // Over (its worker lost before the release): closed, to the send.
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', finished_at = now() WHERE id = ${next}`);
    assert.ok((await boxes.closeSentTails()) >= 1);
    assert.ok([59, 60, 61].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
    assert.equal((await boxes.readContainer(c.id))?.tailJob, null);
    await cj.settleContainerJobs(f.d.settle);
    assert.notEqual(await settledAt(tailId), null);
  });

  test("on Postgres: a send taken back leaves the idle clock where it began; the idle sweep charges 300 s once", async () => {
    const t = tenant();
    const { c, tailId, next, f } = await tailAndNext(t, "b");
    const before = (await boxes.readContainer(c.id))?.lastEndAt;
    await orm().execute(sql`UPDATE code_jobs SET sent_at = NULL WHERE id = ${next}`);
    await boxes.containerCallReleased(c.id, next);
    assert.equal((await boxes.readContainer(c.id))?.lastEndAt, before);
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '301 seconds' WHERE id = ${c.id}`);
    await boxes.sweepCodeContainers(f.d.deletePod, () => true);
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    assert.equal(await idleOf(tailId), 300);
  });

  test("on Postgres: the sweep never ends a container over a tail still open behind a sent call (it closes it first)", async () => {
    const t = tenant();
    const { c, tailId, next, f } = await tailAndNext(t, "c");
    await orm().execute(sql`UPDATE code_jobs SET sent_at = now() - interval '70 seconds', state = 'done', finished_at = now() - interval '10 minutes' WHERE id = ${next}`);
    await boxes.sweepCodeContainers(f.d.deletePod, () => true);
    assert.ok([29, 30, 31].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
    // The lost call itself then becomes the tail and is charged to the container's end.
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
  });

  test("on Postgres: a pod that died between calls ends its container at its stop; a missing one charges no idle; a running one stays", async () => {
    const t = tenant();
    const f = deps();
    const mk = async (pod: string) => {
      const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
      const id = `cj_${t}_${pod}`;
      await queue(t, id, c.id);
      await run(f, t);
      await orm().execute(sql`UPDATE code_containers SET pod_name = ${pod}, pod_at = now() - interval '2 minutes', last_end_at = now() - interval '100 seconds' WHERE id = ${c.id}`);
      return { c, id };
    };
    const oom = await mk(`${t}-oom`), miss = await mk(`${t}-miss`), alive = await mk(`${t}-alive`);
    const oomEnd = (await boxes.readContainer(oom.c.id))!.lastEndAt!;
    const pods = new Map([[`${t}-oom`, { phase: "Failed", stoppedAt: oomEnd + 30_000 }], [`${t}-alive`, { phase: "Running", stoppedAt: null }]]);
    const n = await boxes.sweepCodeContainers(f.d.deletePod, () => true, Date.now(), async () => pods);
    assert.ok(n >= 2);
    assert.ok([29, 30, 31].includes(Number(await idleOf(oom.id))), String(await idleOf(oom.id)));
    assert.equal(await idleOf(miss.id), 0);
    assert.equal((await boxes.readContainer(alive.c.id))?.state, "live");
    assert.ok(f.deleted.includes(`${t}-oom`));
  });

  test("on Postgres: a team deleted, or a container ended, while a call runs charges the last idle only to that send", async () => {
    const t = tenant();
    const { c, tailId, next } = await tailAndNext(t, "d");
    await orm().execute(sql`UPDATE code_jobs SET state = 'sent', sent_at = now() - interval '55 seconds' WHERE id = ${next}`);
    await boxes.endTenantContainers(t);
    await boxes.closeEndedTails();
    assert.ok([44, 45, 46].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
    const t2 = tenant();
    const e = await tailAndNext(t2, "e");
    await orm().execute(sql`UPDATE code_jobs SET state = 'sent', sent_at = now() - interval '80 seconds' WHERE id = ${e.next}`);
    await boxes.endContainer(e.c.id);
    await boxes.closeEndedTails();
    assert.ok([19, 20, 21].includes(Number(await idleOf(e.tailId))), String(await idleOf(e.tailId)));
    void c;
  });

  // Bounded: a regression that waits fails here instead of hanging the suite.
  const within = <T,>(p: Promise<T>, ms: number, what: string) =>
    Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`${what}: still waiting after ${ms} ms`)), ms))]);
  /** A transaction holding the container row (as a claim in its room check does, or an admission counting), until released. */
  const hold = async (id: string, mode: "update" | "share") => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const tx = orm().transaction(async (t) => {
      await t.execute(mode === "update" ? sql`SELECT 1 FROM code_containers WHERE id = ${id} FOR UPDATE` : sql`SELECT 1 FROM code_containers WHERE id = ${id} FOR SHARE`);
      locked();
      await held;
    });
    await isLocked;
    return { release: async () => (release(), await tx) };
  };

  test("on Postgres: a claim skips a container row someone holds (comes back a moment later), never waiting on it", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const id = `cj_${t}_lk`;
    await queue(t, id, c.id);
    const h = await hold(c.id, "share");
    try {
      const j = await within(cj.claimForTests(deps().d, t), 3_000, "the claim");
      assert.equal(j?.state, "queued");
    } finally {
      await h.release();
    }
    await new Promise((r) => setTimeout(r, 1_100));
    await run(deps(), t);
    assert.equal((await cj.getCodeJob(id))?.state, "done");
  });

  test("on Postgres: an admission counts a container a claim is taking as in use, never waiting on it", async () => {
    const t = tenant();
    const was = process.env.FOLDRUN_CODE_RUN_AT_ONCE;
    process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1";
    // Idle past its five minutes: by itself it holds no place.
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await orm().execute(sql`UPDATE code_containers SET created_at = now() - interval '301 seconds' WHERE id = ${c.id}`);
    const h = await hold(c.id, "update");
    try {
      const r = await within(boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }), 3_000, "the admission");
      assert.ok("refused" in r, "held by a claim: counted in use");
    } finally {
      await h.release();
      process.env.FOLDRUN_CODE_RUN_AT_ONCE = was;
    }
    process.env.FOLDRUN_CODE_RUN_AT_ONCE = "1";
    try {
      assert.ok(!("refused" in (await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }))), "released: not in use");
    } finally {
      process.env.FOLDRUN_CODE_RUN_AT_ONCE = was;
    }
  });

  test("on Postgres: a lost worker's container whose pod died ends at the pod's stop; its call's idle only to there", async () => {
    const t = tenant();
    const f = deps();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const id = `cj_${t}_lp`;
    await queue(t, id, c.id);
    await run(f, t);
    await orm().execute(sql`UPDATE code_jobs SET finished_at = now() - interval '200 seconds' WHERE id = ${id}`);
    await orm().execute(sql`UPDATE code_containers SET busy_job = ${id}, tail_job = NULL, pod_name = ${`${t}-lp`}, pod_at = now() - interval '400 seconds' WHERE id = ${c.id}`);
    const fin = new Date(((await orm().execute(sql`SELECT finished_at FROM code_jobs WHERE id = ${id}`)).rows[0] as { finished_at: Date | string }).finished_at).getTime();
    await boxes.sweepCodeContainers(f.d.deletePod, () => true, Date.now(), async () => new Map([[`${t}-lp`, { phase: "Failed", stoppedAt: fin + 40_000 }]]));
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    assert.ok([39, 40, 41].includes(Number(await idleOf(id))), String(await idleOf(id)));
  });

  test("on Postgres: a worker lost before it sent: the idle still named ends at the pod's stop, from where it began", async () => {
    const t = tenant();
    const { c, tailId, next, f } = await tailAndNext(t, "u");
    await orm().execute(sql`UPDATE code_jobs SET state = 'failed', finished_at = now() - interval '150 seconds', sent_at = NULL WHERE id = ${next}`);
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = ${`${t}-u`}, pod_at = now() - interval '600 seconds' WHERE id = ${c.id}`);
    const lastEnd = (await boxes.readContainer(c.id))!.lastEndAt!;
    // The pod stopped 20 s after the last call ended; the unsent call was failed much later.
    await boxes.sweepCodeContainers(f.d.deletePod, () => true, Date.now(), async () => new Map([[`${t}-u`, { phase: "Failed", stoppedAt: lastEnd + 20_000 }]]));
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    assert.ok([19, 20, 21].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
  });

  test("on Postgres: a lost call's last idle closes at its pod's stop when that came before the send; at the send otherwise", async () => {
    const t = tenant();
    const { c, tailId, next, f } = await tailAndNext(t, "s");
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = ${`${t}-s`}, pod_at = now() - interval '600 seconds' WHERE id = ${c.id}`);
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', sent_at = now() - interval '220 seconds', finished_at = now() - interval '210 seconds' WHERE id = ${next}`);
    const lastEnd = (await boxes.readContainer(c.id))!.lastEndAt!;
    await boxes.sweepCodeContainers(f.d.deletePod, () => true, Date.now(), async () => new Map([[`${t}-s`, { phase: "Failed", stoppedAt: lastEnd + 20_000 }]]));
    assert.ok([19, 20, 21].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
    // Running pod: to the send.
    const t2 = tenant();
    const e = await tailAndNext(t2, "s2");
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = ${`${t2}-s`}, pod_at = now() - interval '600 seconds' WHERE id = ${e.c.id}`);
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', sent_at = now() - interval '220 seconds', finished_at = now() - interval '210 seconds' WHERE id = ${e.next}`);
    await boxes.sweepCodeContainers(e.f.d.deletePod, () => true, Date.now(), async () => new Map([[`${t2}-s`, { phase: "Running", stoppedAt: null }]]));
    assert.ok([79, 80, 81].includes(Number(await idleOf(e.tailId))), String(await idleOf(e.tailId)));
  });

  test("on Postgres: a container ended with its pod's stop (a broken call found it dead) charges the last idle only to that stop", async () => {
    const t = tenant();
    const { c, tailId, next } = await tailAndNext(t, "k");
    await orm().execute(sql`UPDATE code_jobs SET state = 'sent', sent_at = now() - interval '5 seconds' WHERE id = ${next}`);
    const lastEnd = (await boxes.readContainer(c.id))!.lastEndAt!;
    await boxes.endContainer(c.id, lastEnd + 20_000);
    await boxes.closeEndedTails();
    assert.ok([19, 20, 21].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
  });

  test("on Postgres: a container call marked sent has no send time until its final check (a worker lost between them sent nothing)", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_ms`, c.id);
    const job = await cj.claimForTests(deps().d, t);
    assert.ok(job && job.containerId === c.id);
    assert.equal(await cj.markSentForTests(job, "pod-x"), true);
    const row = (await orm().execute(sql`SELECT state, sent_at FROM code_jobs WHERE id = ${job.id}`)).rows[0] as { state: string; sent_at: unknown };
    assert.equal(row.state, "sent");
    assert.equal(row.sent_at, null);
    // Its worker lost there: past its start deadline it expires as unsent, never left for the long unknown.
    await orm().execute(sql`UPDATE code_jobs SET start_deadline = now() - interval '1 second' WHERE id = ${job.id}`);
    await cj.expireLateCodeJobs();
    const late = (await orm().execute(sql`SELECT state, error FROM code_jobs WHERE id = ${job.id}`)).rows[0] as { state: string; error: string };
    assert.equal(late.state, "failed");
    assert.match(late.error, /nothing ran/);
  });

  test("on Postgres: an unsent container call (marked sent, no send time) first swept past its whole deadline is failed, not 'outcome unknown'", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    await queue(t, `cj_${t}_us`, c.id);
    const job = await cj.claimForTests(deps().d, t);
    assert.ok(job && (await cj.markSentForTests(job, "pod-x")));
    await orm().execute(sql`UPDATE code_jobs SET start_deadline = now() - interval '1 hour', deadline = now() - interval '30 minutes' WHERE id = ${job.id}`);
    await cj.sweepCodeJobs(async () => {});
    const row = (await orm().execute(sql`SELECT state, error FROM code_jobs WHERE id = ${job.id}`)).rows[0] as { state: string; error: string };
    assert.equal(row.state, "failed");
    assert.match(row.error, /nothing ran/);
  });

  test("on Postgres: a lost call that ran and was cancelled (output not kept, seconds charged) keeps the idle before it when its pod is gone", async () => {
    const t = tenant();
    const { c, tailId, next } = await tailAndNext(t, "cx");
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = 'pod-cx', pod_at = now() - interval '600 seconds' WHERE id = ${c.id}`);
    await orm().execute(sql`UPDATE code_jobs SET state = 'cancelled', result = NULL, charged_secs = 3, sent_at = now() - interval '240 seconds', finished_at = now() - interval '230 seconds' WHERE id = ${next}`);
    await boxes.sweepCodeContainers(async () => {}, () => false, Date.now(), async () => new Map());
    assert.ok([59, 60, 61].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
  });

  test("on Postgres: a pod's stop never cuts the idle before a call that ran (its stop in whole seconds, on another clock)", async () => {
    const t = tenant();
    const { c, tailId, next } = await tailAndNext(t, "st");
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = 'pod-st' WHERE id = ${c.id}`);
    await orm().execute(sql`UPDATE code_jobs SET state = 'done', charged_secs = 2, sent_at = now() - interval '240 seconds', finished_at = now() - interval '230 seconds' WHERE id = ${next}`);
    // The cluster says the pod stopped 20 s after the last call: before the send, which the call that ran disproves.
    const stop = Date.now() - 280_000;
    await boxes.closeSentTails({ "pod-st": stop }, null);
    assert.ok([59, 60, 61].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
  });

  test("on Postgres: ending a container with a lock wait fails fast on a held row (the worker retries), never waits unbounded", async () => {
    const t = tenant();
    const c = created(await boxes.createCodeContainer({ tenant: t, keyId: null, customer: null, size: SMALL }));
    const { default: pg } = await import("pg");
    const holder = new pg.Client({ connectionString: process.env.FOLDRUN_TEST_DATABASE_URL });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM code_containers WHERE id = $1 FOR UPDATE", [c.id]);
      const at = Date.now();
      await assert.rejects(boxes.endContainer(c.id, null, 300));
      assert.ok(Date.now() - at < 5_000, String(Date.now() - at));
      await holder.query("ROLLBACK");
      await boxes.endContainer(c.id, null, 300);
      assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    } finally {
      await holder.end();
    }
  });

  test("on Postgres: the boundary a lost call kept with its outcome (its send, the pod having answered) beats a missing pod's guess", async () => {
    const t = tenant();
    const { c, tailId, next } = await tailAndNext(t, "ie");
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = 'pod-ie', pod_at = now() - interval '600 seconds' WHERE id = ${c.id}`);
    // Refused by its pod (no result, nothing charged), its worker lost before the container's end was written.
    await orm().execute(sql`UPDATE code_jobs SET state = 'failed', result = NULL, charged_secs = 0, sent_at = now() - interval '250 seconds',
      idle_end_at = now() - interval '250 seconds', finished_at = now() - interval '249 seconds' WHERE id = ${next}`);
    await boxes.closeSentTails({}, Date.now());
    assert.ok([49, 50, 51].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
  });

  test("on Postgres: a lost call that never sent but kept its pod's stop ends its container there, not at the sweep", async () => {
    const t = tenant();
    const { c, tailId, next } = await tailAndNext(t, "ku");
    await orm().execute(sql`UPDATE code_containers SET last_end_at = now() - interval '300 seconds', pod_name = 'pod-ku', pod_at = now() - interval '600 seconds' WHERE id = ${c.id}`);
    // Its token could not be opened (never sent), the cluster said the pod stopped 30 s after the last call, and every
    // try to end the container failed before its worker was lost.
    await orm().execute(sql`UPDATE code_jobs SET state = 'failed', sent_at = NULL, result = NULL, charged_secs = 0,
      idle_end_at = now() - interval '270 seconds', finished_at = now() - interval '200 seconds' WHERE id = ${next}`);
    // The cluster still lists the pod as running: only the kept boundary says otherwise.
    await boxes.sweepCodeContainers(async () => {}, () => false, Date.now(), async () => new Map([["pod-ku", { phase: "Running", stoppedAt: null }]]));
    assert.equal((await boxes.readContainer(c.id))?.state, "ended");
    await boxes.closeEndedTails();
    assert.ok([29, 30, 31].includes(Number(await idleOf(tailId))), String(await idleOf(tailId)));
  });
}
