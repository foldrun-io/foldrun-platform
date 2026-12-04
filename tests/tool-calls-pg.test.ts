// The direct tool routes' claim store (FOL-520, tool_calls) on Postgres: one claim per Idempotency-Key even when
// two arrive at once, the first answer kept apart from the live state, only the owner finishing a running row, the
// sweep ending a dead replica's row unknown with its hold given back and settling a finished row's hold once.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/tool-calls-pg.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

const saved = { url: process.env.FOLDRUN_DATABASE_URL, pw: process.env.FOLDRUN_DATABASE_PASSWORD };
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

test("tool_calls: claim once under a race, replay, conflict, running, owner-only finish, the first answer kept apart, the sweep", opts, async (t) => {
  t.after(() => {
    if (saved.url === undefined) delete process.env.FOLDRUN_DATABASE_URL;
    else process.env.FOLDRUN_DATABASE_URL = saved.url;
    if (saved.pw === undefined) delete process.env.FOLDRUN_DATABASE_PASSWORD;
    else process.env.FOLDRUN_DATABASE_PASSWORD = saved.pw;
  });
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const tc = await import("../src/tool-calls.ts");
  const closed: [string, number][] = [];
  tc.setHoldCloserForTests(async (id, o) => void closed.push([id, "costUsd" in o && o.costUsd !== undefined ? o.costUsd : -1]));
  try {
    const tenant = `acme-${Date.now()}`;
    const t0 = Date.now();
    const call = (idem: string | null, tool: "search" | "fetch" = "search", fingerprint = "f1", keyId = "k1") => ({ id: tc.newToolCallId(tool), tenant, keyId, customer: "", tool, idem, fingerprint, deadlineMs: 60_000 });

    // Two claims of one key at once: one takes it, the other is told it runs.
    const [a, b] = await Promise.all([tc.claimToolCall(call("k-race"), t0), tc.claimToolCall(call("k-race"), t0)]);
    assert.deepEqual([a.kind, b.kind].sort(), ["new", "running"]);
    const won = (a.kind === "new" ? a : b) as { id: string; owner: string };
    assert.equal((await tc.claimToolCall(call("k-race", "search", "f2"), t0)).kind, "conflict", "another input under the key");
    assert.equal((await tc.claimToolCall(call("k-race", "fetch", "f2"), t0)).kind, "new", "the same key on another tool is its own");
    assert.equal((await tc.claimToolCall(call("k-race", "search", "f1", "k2"), t0)).kind, "new", "and on another key");

    // Only the owner finishes; the first answer is written with the outcome when the call ended in its wait.
    assert.equal(await tc.finishToolCall(won.id, "someone-else", { state: "succeeded", result: {}, usage: { requests: 1 } }), false);
    const body = { id: won.id, tool: "search", status: "succeeded" };
    assert.equal(await tc.finishToolCall(won.id, won.owner, { state: "succeeded", result: { results: [] }, usage: { requests: 1 } }, { status: 200, body }), true);
    assert.deepEqual(await tc.claimToolCall(call("k-race"), t0), { kind: "replay", status: 200, body, id: won.id });
    assert.equal(await tc.finishToolCall(won.id, won.owner, { state: "failed", error: { type: "x", message: "y" }, usage: {} }), false, "a finished row is final");

    // A 202 committed once; the row's live state moves on while a replay still answers the 202.
    const slow = call("k-202");
    const s = (await tc.claimToolCall(slow, t0)) as { owner: string };
    await tc.setHold(slow.id, s.owner, { id: "mu_slow", usd: 0.01 });
    assert.equal(await tc.commitFirst(slow.id, s.owner, 202, { status: "running" }), true);
    assert.equal(await tc.commitFirst(slow.id, s.owner, 200, { status: "x" }), false, "written once");
    assert.ok(await tc.finishToolCall(slow.id, s.owner, { state: "succeeded", result: { n: 1 }, usage: { requests: 1 } }, { status: 200, body: { late: true } }));
    const r = (await tc.getToolCall(slow.id))!;
    assert.deepEqual([r.state, r.firstStatus, r.firstBody, r.holdId, r.holdUsd], ["succeeded", 202, { status: "running" }, "mu_slow", 0.01]);
    assert.deepEqual(await tc.claimToolCall(slow, t0), { kind: "replay", status: 202, body: { status: "running" }, id: slow.id });
    assert.deepEqual(tc.envelopeOf(r).result, { n: 1 }, "a poll reads the live state");

    // A plain call's detached row, written with its 202 and its hold.
    const plain = call(null);
    assert.equal(await tc.insertDetached(plain, "own-1", { status: "running" }, { id: "mu_plain", usd: 0.001 }, t0), true);
    assert.deepEqual([(await tc.getToolCall(plain.id))!.holdId, (await tc.getToolCall(plain.id))!.firstStatus], ["mu_plain", 202]);
    // The hosted settle leaves a hold a row still owns; one the row settled, or another, it does not.
    assert.deepEqual([...(await tc.holdsOwnedByToolCalls(["mu_plain", "mu_slow", "mu_other"], t0))].sort(), ["mu_plain", "mu_slow"]);

    // The sweep: the dead (k-race on fetch never finished; plain never finished) end unknown with holds given back;
    // the finished one with its hold open is charged its price; nothing is settled twice.
    const later = t0 + 60_000 + tc.STALE_GRACE_MS + 1_000;
    const first = await tc.sweepToolCalls(later);
    assert.ok(first.ended >= 3, `ended ${first.ended}`);
    assert.ok(first.settled >= 1, `settled ${first.settled}`);
    const mine = closed.filter(([id]) => ["mu_slow", "mu_plain"].includes(id)).sort();
    assert.deepEqual(mine, [["mu_plain", 0], ["mu_slow", 0.01]]);
    assert.deepEqual([...(await tc.holdsOwnedByToolCalls(["mu_plain", "mu_slow"], later))], [], "settled holds are let go");
    const p = (await tc.getToolCall(plain.id))!;
    assert.deepEqual([p.state, p.error?.type, p.holdSettled], ["failed", "outcome_unknown", true]);
    closed.length = 0;
    await tc.sweepToolCalls(later + 1_000);
    assert.deepEqual(closed.filter(([id]) => ["mu_slow", "mu_plain"].includes(id)), [], "settled once");
    // A refused call frees its key: the row goes only while nothing is held.
    const refused = call("k-free");
    const f = (await tc.claimToolCall(refused, later)) as { owner: string };
    await tc.dropRow(refused.id, f.owner);
    assert.equal((await tc.claimToolCall(call("k-free"), later)).kind, "new");
    // Codex r2: an open hold a row owns is left out of the hosted settle's query (before its LIMIT); settled, it is in.
    const usage = await import("../src/model-usage.ts");
    const held = (await usage.reserveCall({ tenant, kind: "coding", job: "gateway:k1", provider: "foldrun", model: "tool:web_search", estimateUsd: 0.01, priceVersion: 0, margin: 1, payerReason: "wallet" }, 1000)) as { ok: true; id: string };
    assert.ok(held.ok);
    const owner = call(null);
    assert.ok(await tc.insertDetached(owner, "own-2", {}, { id: held.id, usd: 0.01 }, later));
    const due = async () => (await usage.unsettledCalls(5000, 0, Date.now() + 60_000)).some((r) => r.id === held.id);
    assert.equal(await due(), false, "owned: the tool sweep's to settle");
    // A setHold on a claim the sweep already ended is refused: nothing may be sent for it.
    assert.equal(await tc.setHold(plain.id, "own-1", { id: "mu_late", usd: 0.01 }), false);
    tc.setHoldCloserForTests(null);
    await tc.finishToolCall(owner.id, "own-2", { state: "succeeded", result: {}, usage: { requests: 1 } });
    await tc.settleFinished({ id: owner.id, tenant, tool: "search", holdId: held.id, holdUsd: 0.01, state: "succeeded" });
    assert.equal(await due(), true, "settled (closed at its price): the hosted settle charges it as usual");
    // Codex r3: a plain call's unsettled hold, written in one insert with its outcome; a claim taken up at dispatch
    // gets its deadline from then.
    const lost = call(null);
    assert.equal(await tc.recordUnsettled(lost, "own-3", { state: "succeeded", result: { a: 1 }, usage: { requests: 1 } }, { id: "mu_lost", usd: 0.01 }, later), true);
    const lr = (await tc.getToolCall(lost.id))!;
    assert.deepEqual([lr.state, lr.holdId, lr.holdUsd, lr.firstStatus, lr.finishedAt !== null], ["succeeded", "mu_lost", 0.01, null, true]);
    const fresh = call("k-start");
    const fc = (await tc.claimToolCall(fresh, later)) as { owner: string };
    assert.equal(await tc.startClaim(fresh.id, fc.owner, 90_000, { id: "mu_fresh", usd: 0.001 }, ), true);
    const fr = (await tc.getToolCall(fresh.id))!;
    assert.ok(fr.deadlineAt > Date.now() + 80_000, "the deadline counts from dispatch");
    assert.equal(fr.holdId, "mu_fresh");
    // After a day every finished row of the account goes.
    await tc.sweepToolCalls(t0 + tc.KEEP_MS + 120_000);
    assert.equal(await tc.getToolCall(slow.id), null);
  } finally {
    tc.setHoldCloserForTests(null);
  }
});
