// FOL-595 slice 1: every charge names its member. The member who pays (a
// user id) is fixed when work is admitted and written on the run, its hold,
// its model calls and its ledger line — and changes nothing about how much
// anyone pays or what is refused. Null is "unattributed".
//
// The file store here; the database's columns in payer-db.test.ts, the
// charges billing writes in foldrun-admin's payer-billing.test.ts.
//
//   node --test tests/payer.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The file store only: no database or Redis the caller's shell names, cleared
// before any platform module is imported.
for (const k of ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_PASSWORD", "FOLDRUN_TEST_DATABASE_URL", "FOLDRUN_REDIS_URL"]) delete process.env[k];
const VARS = ["FOLDRUN_DATA", "FOLDRUN_BILLING", "FOLDRUN_DATABASE_URL", "FOLDRUN_REDIS_URL"] as const;

async function withData(body: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-payer-"));
  const prev = Object.fromEntries(VARS.map((k) => [k, process.env[k]]));
  for (const k of VARS) delete process.env[k];
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    // A budget, so the open edition holds a reservation for every run.
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\nbudget: 50\n---\n");
    fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\n---\nWrite.\n");
    fs.writeFileSync(path.join(ws, "flows/nightly.md"), "---\nname: nightly\n---\n\n1. [[writer]] — draft it\n2. [[writer]] — tidy it\n");
    await body(root);
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v as string);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const { enqueueFlowRun, rerunFrom, startFlowFromStep } = await import("../src/queue.ts");
const { listReservations } = await import("../src/reservations.ts");
const { readRun, writeRun, listRunSummaries } = await import("../../foldrun-core/src/store.ts");
const usage = await import("../src/model-usage.ts");
const { memberIdOf, payerOfKey, resetPayerCacheForTests } = await import("../src/member-payer.ts");

const STEP = { agent: "writer", instruction: "draft it", group: 1, optional: false };

test("a model call held with a payer keeps it on its row; one without names none", async () => {
  await withData(async () => {
    usage.resetModelUsageForTests();
    const base = { tenant: "acme", kind: "run" as const, runId: "run-p", step: 0, provider: "anthropic", model: "claude-x", estimateUsd: 0.01, priceVersion: 1 };
    const a = await usage.reserveCall({ ...base, payer: "u_ana" }, 0);
    const b = await usage.reserveCall(base, 0);
    assert.ok(a.ok && b.ok);
    const rows = await usage.callsOfRun("acme", "run-p");
    assert.equal(rows.find((r) => r.id === (a.ok ? a.id : ""))?.payer, "u_ana");
    assert.equal(rows.find((r) => r.id === (b.ok ? b.id : ""))?.payer ?? null, null, "unattributed");
  });
});

test("a run started for a member names them on the record — never its summary, nor the file store's hold; automation names nobody", async () => {
  await withData(async (root) => {
    const mine = await enqueueFlowRun("acme", "desk", [STEP], "nightly", undefined, [], "ana@acme.test", { payer: "u_ana" });
    const cron = await enqueueFlowRun("acme", "desk", [STEP], "nightly");
    assert.equal(readRun("acme", "desk", mine.id)?.payer, "u_ana");
    assert.equal(readRun("acme", "desk", cron.id)?.payer, undefined);
    assert.equal("payer" in (listRunSummaries("acme", "desk").find((s) => s.id === mine.id) ?? {}), false, "a summary never shows a member's id (any viewer reads it)");
    // The file store's holds never name a member: reservations.json is a
    // file the Library shows (the database's column keeps it: payer-db).
    const holds = await listReservations("acme");
    assert.ok(holds.find((h) => h.runId === mine.id) && holds.find((h) => h.runId === cron.id), "held as ever");
    assert.equal(holds.some((h) => "payer" in h), false);
    const files = (fs.readdirSync(root, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith("reservations.json"));
    assert.ok(files.length > 0);
    for (const f of files) assert.equal(fs.readFileSync(path.join(root, f), "utf8").includes("u_ana"), false);
    const fromTwo = await startFlowFromStep("acme", "desk", "nightly", 2, "ana@acme.test", { payer: "u_ana" });
    assert.equal(readRun("acme", "desk", fromTwo.id)?.payer, "u_ana", "started from a later step: the same rule");
  });
});

test("a re-run is paid by whoever asked for it, never the source run's payer", async () => {
  await withData(async () => {
    const source = await enqueueFlowRun("acme", "desk", [STEP], "nightly", undefined, [], null, { payer: "u_ana" });
    const done = readRun("acme", "desk", source.id)!;
    done.status = "failed";
    done.finishedAt = new Date().toISOString();
    done.steps[0]!.status = "failed";
    writeRun("acme", "desk", done);
    const byBo = await rerunFrom("acme", "desk", source.id, { step: 1 }, "bo@acme.test", { payer: "u_bo" });
    assert.equal(readRun("acme", "desk", byBo.id)?.payer, "u_bo");
    const byKey = await rerunFrom("acme", "desk", source.id, { step: 1 });
    assert.equal(readRun("acme", "desk", byKey.id)?.payer, undefined, "asked by no person: unattributed, not Ana");
  });
});

test("a key's payer: a member's own foldrun login key names them; any other key, a non-member or an older key names nobody", async () => {
  await withData(async (root) => {
    resetPayerCacheForTests();
    fs.writeFileSync(
      path.join(root, "users.json"),
      JSON.stringify([
        { id: "u_ana", email: "ana@acme.test", tenant: "acme", createdAt: "2026-11-01T00:00:00.000Z", salt: "s", hash: "h", owner: true },
        // Bo signed up elsewhere and joined acme on 10 Nov.
        { id: "u_bo", email: "bo@else.test", tenant: "else", createdAt: "2026-10-01T00:00:00.000Z", salt: "s", hash: "h", also: [{ id: "m1", tenant: "acme", role: "editor", createdAt: "2026-11-10T00:00:00.000Z" }] },
      ]),
    );
    const key = (id: string, createdBy: string | undefined, origin: "cli-login" | undefined, createdAt = "2026-11-20T00:00:00.000Z") => ({ id, tenant: "acme", createdAt, ...(createdBy ? { createdBy } : {}), ...(origin ? { origin } : {}) });
    assert.equal(await payerOfKey(key("k1", "Ana@Acme.test", "cli-login")), "u_ana");
    assert.equal(await payerOfKey(key("k2", "bo@else.test", "cli-login")), "u_bo", "a member who joined");
    assert.equal(await payerOfKey(key("k3", "ana@acme.test", undefined)), null, "a key made by hand is nobody's");
    assert.equal(await payerOfKey(key("k4", "eve@acme.test", "cli-login")), null, "not a member");
    assert.equal(await payerOfKey(key("k5", "bo@else.test", "cli-login", "2026-11-05T00:00:00.000Z")), null, "older than Bo's stay in acme");
    assert.equal(await memberIdOf("else", "bo@else.test"), "u_bo");
    assert.equal(await memberIdOf("nope", "bo@else.test"), null);
  });
});

test("a key's payer is read once for calls that miss together, and a failed read answers null for a few seconds, then is asked again", async () => {
  const { setPayerLookupForTests, setPayerClockForTests } = await import("../src/member-payer.ts");
  resetPayerCacheForTests();
  let t = 1_000_000;
  setPayerClockForTests(() => t);
  let reads = 0;
  let fail = false;
  setPayerLookupForTests(async () => {
    reads++;
    await new Promise((r) => setTimeout(r, 5));
    if (fail) throw new Error("people store down");
    return "u_ana";
  });
  try {
    const key = { id: "k-sf", tenant: "acme", createdAt: "2026-11-20T00:00:00.000Z", createdBy: "ana@acme.test", origin: "cli-login" as const };
    assert.deepEqual(await Promise.all([payerOfKey(key), payerOfKey(key), payerOfKey(key)]), ["u_ana", "u_ana", "u_ana"]);
    assert.equal(reads, 1, "one read for three calls at once");
    t += 9_000;
    assert.equal(await payerOfKey(key), "u_ana");
    assert.equal(reads, 1, "cached for 10 s");
    t += 2_000;
    fail = true;
    assert.equal(await payerOfKey(key), null, "a failure answers null, never throws");
    assert.equal(reads, 2);
    t += 4_000;
    assert.equal(await payerOfKey(key), null);
    assert.equal(reads, 2, "and is cached as null for a while: no read per call in an outage");
    t += 2_000;
    fail = false;
    assert.equal(await payerOfKey(key), "u_ana", "asked again after it");
    assert.equal(reads, 3);
  } finally {
    setPayerLookupForTests(null);
    setPayerClockForTests(null);
    resetPayerCacheForTests();
  }
});

test("a slow key read is cached from when it settles (a second request does not read again), and never holds a call past 300 ms", async () => {
  const { setPayerLookupForTests, setPayerClockForTests } = await import("../src/member-payer.ts");
  resetPayerCacheForTests();
  let t = 2_000_000;
  setPayerClockForTests(() => t);
  let reads = 0;
  let took = 9_000; // the read's length on the clock
  let delay = 5; // and in real time
  let fail = false;
  setPayerLookupForTests(async () => {
    reads++;
    await new Promise((r) => setTimeout(r, delay));
    t += took;
    if (fail) throw new Error("people store down");
    return "u_ana";
  });
  try {
    const key = { id: "k-ttl", tenant: "acme", createdAt: "2026-11-20T00:00:00.000Z", createdBy: "ana@acme.test", origin: "cli-login" as const };
    assert.equal(await payerOfKey(key), "u_ana"); // asked at 0, settled at 9 s
    t += 9_000; // 18 s after the ask, 9 s after it settled
    assert.equal(await payerOfKey(key), "u_ana");
    assert.equal(reads, 1, "the second request does not read again");
    t += 2_000; // 11 s after it settled
    fail = true;
    took = 4_000;
    assert.equal(await payerOfKey(key), null); // settled 4 s after its ask
    t += 4_000; // 8 s after the ask, 4 s after it settled
    assert.equal(await payerOfKey(key), null);
    assert.equal(reads, 2, "the failure's 5 s also count from its settling");
    // Slow in real time: the call goes on with none after 300 ms; the answer lands later.
    resetPayerCacheForTests();
    fail = false;
    took = 0;
    delay = 700;
    const started = Date.now();
    assert.equal(await payerOfKey(key), null);
    assert.ok(Date.now() - started < 600, `waited ${Date.now() - started} ms`);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(await payerOfKey(key), "u_ana", "filled in the background");
    assert.equal(reads, 3);
  } finally {
    setPayerLookupForTests(null);
    setPayerClockForTests(null);
    resetPayerCacheForTests();
  }
});

test("the gateway door names a foldrun login key's payer, and a slow first read is not repeated by the next request", async () => {
  const { setPayerLookupForTests, setPayerClockForTests } = await import("../src/member-payer.ts");
  const door = await import("../src/gateway-door.ts");
  const crypto = await import("node:crypto");
  resetPayerCacheForTests();
  let t = 3_000_000;
  setPayerClockForTests(() => t);
  let reads = 0;
  setPayerLookupForTests(async () => {
    reads++;
    await new Promise((r) => setTimeout(r, 5));
    t += 9_000;
    return "u_ana";
  });
  const presented = "fr_payer_door_key";
  const hash = crypto.createHash("sha256").update(presented).digest("hex");
  door.setGatewayKeyLookupForTests(async (h) => (h === hash ? ({ id: "k-door", hash: h, prefix: "fr_x", label: "login", tenant: "acme", createdAt: "2026-11-20T00:00:00.000Z", createdBy: "ana@acme.test", origin: "cli-login", role: "editor", workspaces: null, gateway: { capUsd: null, dailyUsd: null, credential: "account" } } as never) : null));
  try {
    const first = await door.authenticate({ "x-api-key": presented });
    assert.ok("who" in first, JSON.stringify(first));
    assert.equal(first.who.payer, "u_ana");
    t += 9_000;
    const second = await door.authenticate({ "x-api-key": presented });
    assert.ok("who" in second && second.who.payer === "u_ana");
    assert.equal(reads, 1, "cached from when the slow read settled");
  } finally {
    door.setGatewayKeyLookupForTests(null);
    setPayerLookupForTests(null);
    setPayerClockForTests(null);
    resetPayerCacheForTests();
  }
});
