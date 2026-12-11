// The trigger gates' memory of a flow on Postgres (flow-state.ts): what the
// file path does, the SQL path must do too (FOL-729).
//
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
  test("flow state on Postgres (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-flow-state-pg-"));
  const made: string[] = [];
  const tenant = () => {
    const t = `fs${crypto.randomBytes(4).toString("hex")}`;
    made.push(t);
    return t;
  };
  let fsx: typeof import("../src/flow-state.ts");
  let orm: () => ReturnType<typeof import("../src/db.ts").ormRequired>;

  before(async () => {
    const db = await import("../src/db.ts");
    await db.migrate();
    orm = db.ormRequired;
    fsx = await import("../src/flow-state.ts");
  });
  after(async () => {
    for (const t of made) await orm().execute(sql`DELETE FROM flow_state WHERE tenant = ${t}`);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  test("an older delivery folded in late never shortens the burst's deadline or replaces the newer body (FOL-729)", async () => {
    const t = tenant();
    const t0 = Date.now();
    await fsx.mergeBurst(t, "desk", "orders", { firesAt: t0 + 70_000, body: "B (newer)", tag: "event" });
    const { pending } = (await fsx.mergeBurst(t, "desk", "orders", { firesAt: t0 + 60_000, body: "A (older)", tag: "older" }))!;
    assert.equal(pending.count, 2);
    assert.equal(Number(pending.firesAt), t0 + 70_000, "the later deadline stands");
    assert.equal(pending.body, "B (newer)");
    assert.equal(pending.tag, "event");
    // A newer one still moves it on.
    const again = (await fsx.mergeBurst(t, "desk", "orders", { firesAt: t0 + 80_000, body: "C", tag: "event" }))!;
    assert.equal(Number(again.pending.firesAt), t0 + 80_000);
    assert.equal(again.pending.body, "C");
    assert.equal(again.pending.count, 3);
    assert.equal(again.pending.id, pending.id, "one burst");
  });

  test("In/Out S3: a burst keeps the newest event's start-hook classification on Postgres, and none when it had none", async () => {
    const t = tenant();
    const t0 = Date.now();
    const a = (await fsx.mergeBurst(t, "desk", "orders", { firesAt: t0 + 60_000, body: "A", tag: "webhook_payload", startHooks: ["gate"], deliveryRevision: "rev-new" }))!;
    assert.deepEqual(a.pending.startHooks, ["gate"]);
    assert.equal(a.pending.deliveryRevision, "rev-new");
    const older = (await fsx.mergeBurst(t, "desk", "orders", { firesAt: t0 + 50_000, body: "old", tag: "webhook_payload", startHooks: [], deliveryRevision: "rev-old" }))!;
    assert.deepEqual(older.pending.startHooks, ["gate"], "an older event folded in late keeps the newer one's");
    assert.equal(older.pending.deliveryRevision, "rev-new", "and its door fingerprint");
    const newer = (await fsx.mergeBurst(t, "desk", "orders", { firesAt: t0 + 70_000, body: "B", tag: "webhook_payload" }))!;
    assert.equal(newer.pending.startHooks, undefined, "an event that named none carries none");
    assert.equal(newer.pending.deliveryRevision, undefined);
    const s = tenant();
    const t1 = Date.now();
    // Held under a 10-minute debounce, then a deploy shortened it to one: the
    // newer event has the earlier deadline, and still is the one that stands.
    await fsx.mergeBurst(s, "desk", "orders", { firesAt: t1 + 600_000, arrivedAt: t1, body: "old", tag: "webhook_payload", deliveryRevision: "rev-old" });
    const later = (await fsx.mergeBurst(s, "desk", "orders", { firesAt: t1 + 1_000 + 60_000, arrivedAt: t1 + 1_000, body: "new", tag: "webhook_payload", deliveryRevision: "rev-new" }))!;
    assert.equal(later.pending.body, "new", "by arrival, not by deadline");
    assert.equal(later.pending.deliveryRevision, "rev-new");
    assert.equal(Number(later.pending.firesAt), t1 + 600_000, "fires at the later deadline");
    const late = (await fsx.mergeBurst(s, "desk", "orders", { firesAt: t1 + 900_000, arrivedAt: t1 + 500, body: "stale", tag: "webhook_payload", deliveryRevision: "rev-old" }))!;
    assert.equal(late.pending.body, "new", "an event that arrived earlier, written late, is counted only");
    assert.equal(late.pending.count, 3);

    // A held payload from before fingerprints does not stand over a checked one, even with the later deadline.
    const u = `${s}-legacy`;
    await fsx.mergeBurst(u, "desk", "orders", { firesAt: t1 + 600_000, body: "unchecked", tag: "webhook_payload" });
    const checkedIn = (await fsx.mergeBurst(u, "desk", "orders", { firesAt: t1 + 60_000, arrivedAt: t1, body: "checked", tag: "webhook_payload", deliveryRevision: "rev" }))!;
    assert.equal(checkedIn.pending.body, "checked");
    assert.equal(checkedIn.pending.deliveryRevision, "rev");
    assert.equal(Number(checkedIn.pending.firesAt), t1 + 600_000);
  });

  test("two plain triggers at once under a throttle on Postgres: one admitted; a failed start gives back only its own window (FOL-729)", async () => {
    const t = tenant();
    const { parseFlow } = await import("../../foldrun-core/src/store.ts");
    const { admitTrigger, rollbackTrigger, noteRunStarted } = await import("../src/trigger-gate.ts");
    const f = parseFlow("orders.md", "---\nname: orders\ntrigger: webhook\nthrottle: 10m\n---\n\n1. [[a]] — go\n");
    const gates = await Promise.all(["a", "b", "c"].map((body) => admitTrigger(t, "desk", f, { body })));
    assert.deepEqual(gates.map((g) => (g.admit ? "admit" : g.reason)).sort(), ["admit", "throttled", "throttled"]);
    const won = gates.find((g) => g.admit);
    const manual = Date.now() + 5;
    await noteRunStarted(t, "desk", "orders", manual);
    await rollbackTrigger(t, "desk", f, { reason: "queue down", ...(won?.admit && won.window ? { window: won.window } : {}) });
    assert.equal((await fsx.getCursor(t, "desk", "orders")).lastRunAt, manual, "a newer run's window stays");
  });

  test("a holder that let go folds nothing in on Postgres (FOL-729)", async () => {
    const t = tenant();
    assert.equal(await fsx.mergeBurst(t, "desk", "orders", { firesAt: Date.now(), body: "x", tag: "event" }, () => false), null);
    assert.deepEqual((await fsx.heldBursts()).filter((b) => b.tenant === t), []);
  });
}
