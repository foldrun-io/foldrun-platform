// The ledger lock (FOL-713, rollover B): one writer at a time per account,
// lines ordered as decided, the edition's draw worked out on the lines
// before they land, and a pots snapshot trusted only when it is the newest.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/ledger-lock-db.test.ts

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

before(async () => {
  if (!url) return;
  const { migrate } = await import("../src/db.ts");
  await migrate();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("two writers on one account take turns: the second decides from the first's line", opts, async () => {
  const L = await import("../src/ledger.ts");
  const tenant = `lk${Date.now()}`;
  const seen: number[] = [];
  const write = (n: number, slow: number) =>
    L.appendLocked(tenant, async (tail) => {
      const book = await tail.book();
      seen.push(book.length);
      await sleep(slow);
      return [{ t: new Date().toISOString(), kind: "topup", usd: 1, key: `lk:${n}` }];
    });
  const a = write(1, 300);
  await sleep(50);
  const b = write(2, 0);
  const [ra, rb] = await Promise.all([a, b]);
  assert.ok(ra && rb, "both landed");
  assert.deepEqual(seen, [0, 1], "the second writer saw the first's line");
});

test("a line keeps the instant its writer gave it, even one before the last line", opts, async () => {
  const L = await import("../src/ledger.ts");
  const tenant = `lo${Date.now()}`;
  const now = new Date().toISOString();
  assert.ok(await L.append(tenant, { t: now, kind: "topup", usd: 5, key: "lo:1" }));
  const early = "2020-01-01T00:00:00.000Z";
  assert.ok(await L.append(tenant, { t: early, kind: "run", usd: -1, key: "lo:2" }));
  const book = await L.readLedger(tenant);
  assert.deepEqual(book.map((e) => [e.key, e.t]), [["lo:2", early], ["lo:1", now]]);
});

/** Put a fake drawLines on the billing the ledger actually calls: billing(),
 *  the hosted one when foldrun-admin is laid over, else freeBilling. Faking
 *  freeBilling alone was never called in the hosted build, so both tests
 *  below failed there (6 Dec 2026). Gives back what restores it. */
function fakeDraw(B: typeof import("../src/billing.ts"), fn: NonNullable<ReturnType<typeof B.billing>["drawLines"]>): () => void {
  const b = B.billing() as { drawLines?: typeof fn };
  const had = Object.prototype.hasOwnProperty.call(b, "drawLines");
  const before = b.drawLines;
  b.drawLines = fn;
  return () => {
    if (had) b.drawLines = before;
    else delete b.drawLines;
  };
}

test("the edition's draw is stored on the line, from the last line's pots", opts, async () => {
  const L = await import("../src/ledger.ts");
  const B = await import("../src/billing.ts");
  const tenant = `ld${Date.now()}`;
  const tails: (Record<string, unknown> | null)[] = [];
  const restore = fakeDraw(B, async (_t, lines, tail) => {
    tails.push(tail.pots);
    let bought = Number((tail.pots as { bought?: number } | null)?.bought ?? 0);
    for (const e of lines) {
      bought += e.usd;
      e.draw = { plan: 0, bought: e.usd < 0 ? -e.usd : 0 };
      e.pots = { bought };
    }
  });
  try {
    assert.ok(await L.append(tenant, { t: new Date().toISOString(), kind: "topup", usd: 10, key: "ld:1" }));
    assert.ok(await L.append(tenant, { t: new Date().toISOString(), kind: "run", usd: -3, key: "ld:2" }));
    assert.deepEqual(tails, [null, { bought: 10 }]);
    const book = await L.readLedger(tenant);
    assert.deepEqual(book[1].draw, { plan: 0, bought: 3 });
    assert.deepEqual(book[1].pots, { bought: 7 });
  } finally {
    restore();
  }
});

test("a snapshot behind a line imported later is not trusted", opts, async () => {
  const L = await import("../src/ledger.ts");
  const D = await import("../src/ledger-db.ts");
  const B = await import("../src/billing.ts");
  const tenant = `ls${Date.now()}`;
  const tails: (Record<string, unknown> | null)[] = [];
  const restore = fakeDraw(B, async (_t, lines, tail) => {
    tails.push(tail.pots);
    for (const e of lines) e.pots = { n: 1 };
  });
  try {
    assert.ok(await L.append(tenant, { t: new Date().toISOString(), kind: "topup", usd: 1, key: "ls:1" }));
    // The boot backfill inserts an old line as written: it sorts first but
    // has the higher id, so the snapshot on ls:1 did not include it.
    assert.ok(await D.appendDb(tenant, { t: new Date(Date.now() - 86_400_000).toISOString(), kind: "topup", usd: 2, key: "ls:old" }, undefined, true));
    assert.ok(await L.append(tenant, { t: new Date().toISOString(), kind: "topup", usd: 1, key: "ls:2" }));
    assert.deepEqual(tails, [null, null], "the second write replays");
    assert.ok(await L.append(tenant, { t: new Date().toISOString(), kind: "topup", usd: 1, key: "ls:3" }));
    assert.deepEqual(tails[2], { n: 1 }, "then the snapshot is the newest again");
  } finally {
    restore();
  }
});

test("a refused key refuses the whole set; a single refused line is false", opts, async () => {
  const L = await import("../src/ledger.ts");
  const tenant = `lr${Date.now()}`;
  const t = () => new Date().toISOString();
  assert.ok(await L.append(tenant, { t: t(), kind: "topup", usd: 1, key: "lr:1" }));
  assert.equal(await L.append(tenant, { t: t(), kind: "topup", usd: 1, key: "lr:1" }), false);
  assert.equal(await L.appendAll(tenant, [{ t: t(), kind: "topup", usd: 1, key: "lr:2" }, { t: t(), kind: "topup", usd: 1, key: "lr:1" }]), false);
  const book = await L.readLedger(tenant);
  assert.deepEqual(book.map((e) => e.key), ["lr:1"]);
});

test("a builder's own rows commit with its lines, or not at all", opts, async () => {
  const L = await import("../src/ledger.ts");
  const { sql } = await import("drizzle-orm");
  const tenant = `lt${Date.now()}`;
  await L.appendLocked(tenant, async (tail) => {
    await tail.on!.execute(sql`CREATE TABLE IF NOT EXISTS b1_side (tenant text primary key)`);
    await tail.on!.execute(sql`INSERT INTO b1_side VALUES (${tenant})`);
    return [{ t: new Date().toISOString(), kind: "topup", usd: 1, key: "lt:1" }];
  });
  const bad = `${tenant}x`;
  assert.equal(await L.appendLocked(bad, async (tail) => {
    await tail.on!.execute(sql`INSERT INTO b1_side VALUES (${bad})`);
    return [{ t: new Date().toISOString(), kind: "topup", usd: 1, key: "lt:1" }, { t: new Date().toISOString(), kind: "topup", usd: 1, key: "lt:1" }];
  }), null);
  const { orm } = await import("../src/db.ts");
  const rows = (await orm()!.execute(sql`SELECT tenant FROM b1_side WHERE tenant IN (${tenant}, ${bad})`)) as unknown as { rows: { tenant: string }[] };
  assert.deepEqual(rows.rows.map((r) => r.tenant), [tenant], "the refused set took its side row with it");
});

test("the backfill copies all of a file or none of it", opts, async () => {
  const D = await import("../src/ledger-db.ts");
  const L = await import("../src/ledger.ts");
  const at = new Date(Date.now() - 3_600_000).toISOString();
  // Two keyless top-ups with one handle: they cannot both land, so nothing is copied.
  const t1 = `bf${Date.now()}`;
  const r1 = await D.backfillLedger(t1, [
    { t: at, kind: "topup", usd: 10 },
    { t: at, kind: "topup", usd: 10 },
    { t: at, kind: "topup", usd: 1, key: "bf:1" },
  ]);
  assert.deepEqual(r1, { inserted: 0, missing: 1 }, "an ambiguous file is not copied at all");
  assert.equal((await L.readLedger(t1)).length, 0);
  // A file with pot snapshots is not this code's history.
  const t2 = `bf2${Date.now()}`;
  const r2 = await D.backfillLedger(t2, [{ t: at, kind: "topup", usd: 1, key: "bf:2", pots: { plan: 0, bought: 1 } }]);
  assert.equal(r2.inserted, 0);
  assert.ok(r2.missing);
  // A line that clashes with a row already there rolls back the whole copy:
  // the file's other lines are not spendable meanwhile.
  const t4 = `bf4${Date.now()}`;
  assert.ok(await D.appendDb(t4, { t: at, kind: "topup", usd: 10, key: "bf:A" }, undefined, true));
  assert.deepEqual(await D.backfillLedger(t4, [{ t: at, kind: "topup", usd: 20, key: "bf:A" }, { t: at, kind: "topup", usd: 30, key: "bf:B" }]), { inserted: 0, missing: 1 });
  assert.deepEqual((await L.readLedger(t4)).map((e) => e.key), ["bf:A"], "a copy with a gap is rolled back whole");
  // A file already there, line for line, is done.
  assert.deepEqual(await D.backfillLedger(t4, [{ t: at, kind: "topup", usd: 10, key: "bf:A" }]), { inserted: 0 });
  // Two runs under one explicit key: only one can land, so nothing does.
  const t5 = `bf5${Date.now()}`;
  assert.deepEqual(await D.backfillLedger(t5, [{ t: at, kind: "run", usd: -5, runId: "r1", key: "K" }, { t: at, kind: "run", usd: -5, runId: "r2", key: "K" }]), { inserted: 0, missing: 1 });
  // A negative half-micro is stored and checked the same way.
  const t3 = `bf3${Date.now()}`;
  assert.deepEqual(await D.backfillLedger(t3, [{ t: at, kind: "adjustment", usd: -0.0000005, key: "bf:3" }]), { inserted: 1 });
  assert.equal(D.microDb(-1000000.000001), -1000000.000001);
});

test("appendLockedOn writes on the caller's transaction: it commits and rolls back with the caller's own row, a refused set leaves the caller's transaction going, and the lock is held to the caller's commit (FOL-713 B3a)", opts, async () => {
  const L = await import("../src/ledger.ts");
  const { tx } = await import("../src/db.ts");
  const tenant = `lo2${Date.now()}`;
  // Rolled back with the caller.
  await assert.rejects(
    tx(async (t) => {
      assert.ok(await L.appendLockedOn(t, tenant, () => [{ t: new Date().toISOString(), kind: "topup", usd: 1, key: "on:1" }]));
      throw new Error("the caller fails");
    }),
    /the caller fails/,
  );
  assert.equal((await L.readLedger(tenant)).length, 0, "nothing landed");
  // A refused set (its key is there) answers null; the caller's next write lands.
  assert.ok(await L.append(tenant, { t: new Date().toISOString(), kind: "topup", usd: 2, key: "on:2" }));
  await tx(async (t) => {
    assert.equal(await L.appendLockedOn(t, tenant, () => [{ t: new Date().toISOString(), kind: "topup", usd: 2, key: "on:2" }]), null);
    assert.ok(await L.appendLockedOn(t, tenant, () => [{ t: new Date().toISOString(), kind: "topup", usd: 3, key: "on:3" }]));
  });
  assert.deepEqual((await L.readLedger(tenant)).map((e) => e.key), ["on:2", "on:3"]);
  // A single refused line (all = false) takes the builder's own row with it.
  const { sql } = await import("drizzle-orm");
  const { orm } = await import("../src/db.ts");
  await orm()!.execute(sql`CREATE TABLE IF NOT EXISTS b3_side (tenant text primary key)`);
  await tx(async (t) => {
    const r = await L.appendLockedOn(
      t,
      tenant,
      async (tail) => {
        await tail.on!.execute(sql`INSERT INTO b3_side VALUES (${tenant})`);
        return [{ t: new Date().toISOString(), kind: "topup", usd: 2, key: "on:2" }];
      },
      false,
    );
    assert.equal(r, null);
  });
  const side = (await orm()!.execute(sql`SELECT tenant FROM b3_side WHERE tenant = ${tenant}`)) as unknown as { rows: unknown[] };
  assert.equal(side.rows.length, 0, "the refused line's side row rolled back");
  // Held to the commit: a writer outside waits for it.
  const order: string[] = [];
  const inside = tx(async (t) => {
    await L.appendLockedOn(t, tenant, () => [{ t: new Date().toISOString(), kind: "topup", usd: 1, key: "on:4" }]);
    await sleep(300);
    order.push("caller commits");
  });
  await sleep(50);
  const outside = L.appendLocked(tenant, async () => {
    order.push("outside writes");
    return [{ t: new Date().toISOString(), kind: "topup", usd: 1, key: "on:5" }];
  });
  await Promise.all([inside, outside]);
  assert.deepEqual(order, ["caller commits", "outside writes"]);
});
