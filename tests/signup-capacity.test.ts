// Monthly sign-up capacity on top of the seats and waiting list (FOL-770):
// the first request of a month tops the seats up to the operator's number and
// offers the list first, once however many ask at the same moment; a place on
// the list has an estimated entry range from that number; and two claims for
// the last seat give exactly one the seat and the other place 1. File mode
// here, then the same on Postgres when FOLDRUN_TEST_DATABASE_URL is set:
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/signup-capacity.test.ts

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-signup-capacity-"));
delete process.env.FOLDRUN_DATABASE_URL;

const ss = await import("../src/signup-seats.ts");
const sc = await import("../src/signup-capacity.ts");
const { withDataLock } = await import("../src/data-lock.ts");

const CAP = "FOLDRUN_SIGNUP_MONTHLY_CAPACITY_FOLDRUN";
const brand = "foldrun" as const;

async function reset(pg: boolean) {
  delete process.env[CAP];
  if (pg) {
    const { db } = await import("../src/db.ts");
    await db()!.query("DELETE FROM signup_waitlist; DELETE FROM signup_seats; DELETE FROM signup_refill");
    return;
  }
  for (const f of [".signup-seats.json", ".signup-refill.json"]) fs.rmSync(path.join(process.env.FOLDRUN_DATA!, f), { force: true });
}

test("the estimate: place p is offered a seat on the 1st of the ceil(p / capacity)-th month from now, as a range", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  // 50 a month: places 1-50 wait for 1 Jan (17 days minus half a day: 17), 51-100 for 1 Feb.
  const first = sc.estimateEntry(1, 50, now)!;
  assert.deepEqual([first.months, first.fromDays, first.toDays, first.fromWeeks, first.toWeeks], [1, 17, 24, 2, 3]);
  assert.equal(sc.estimateEntry(50, 50, now)!.months, 1);
  const second = sc.estimateEntry(51, 50, now)!;
  assert.deepEqual([second.months, second.fromDays], [2, 48]);
  assert.equal(sc.estimateEntry(5, 50, new Date("2026-12-31T23:59:00Z"))!.fromDays, 1, "never 0 days");
  assert.equal(sc.estimateEntry(1, 50, new Date("2026-12-31T23:00:00Z"))!.months, 1, "across the year's end");
  for (const bad of [[0, 50], [1, 0], [1.5, 50], [-1, 50], [1, NaN]] as const) assert.equal(sc.estimateEntry(bad[0], bad[1], now), null, String(bad));
  assert.equal(sc.monthOf(new Date("2026-01-31T23:59:59Z")), "2026-01");
});


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Hold the brand's seats lock from outside the code under test (another holder: a raise, a sign-up), until released. */
async function holdSeatsLock(pg: boolean): Promise<{ release: () => Promise<void>; client?: import("pg").Client }> {
  if (!pg) {
    let let_go!: () => void;
    let got!: () => void;
    const taken = new Promise<void>((r) => (got = r));
    const held = withDataLock(() => {
      got();
      return new Promise<void>((r) => (let_go = r));
    });
    await taken;
    return { release: async () => (let_go(), await held) }; // idempotent: a resolved promise resolves again
  }
  const { default: pgmod } = await import("pg");
  const client = new pgmod.Client({ connectionString: url });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext($1))", [`signup-seats:${brand}`]);
  let ended: Promise<void> | null = null;
  return { client, release: () => (ended ??= client.end()) };
}

/** The backend pid of the first session waiting for this brand's seats lock in this database, waiting until there is one. */
async function waiterPid(client: import("pg").Client): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const r = await client.query(
      "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND objid = (hashtext($1)::bigint & 4294967295)::oid LIMIT 1",
      [`signup-seats:${brand}`],
    );
    if (r.rows.length) return r.rows[0].pid as number;
    await sleep(25);
  }
  throw new Error("nobody came to wait for the seats lock");
}

async function suite(t: TestContext, label: string, pg: boolean) {
  await t.test(`${label}: no capacity set: nothing is refilled and nothing is claimed`, async () => {
    await reset(pg);
    assert.equal(sc.monthlyCapacity(brand), 0);
    assert.equal(await sc.refillIfDue(brand), null);
    assert.equal(await ss.seatsLeft(brand), null, "no limit appears out of nothing");
    assert.equal(await sc.refillIfDue("cloudagent"), null);
    if (pg) {
      const { db } = await import("../src/db.ts");
      for (const t of ["signup_refill", "signup_seats", "signup_waitlist"]) assert.equal((await db()!.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, 0, `${t} stays empty`);
    } else assert.equal(fs.existsSync(path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json")), false, "no seats file, so no refill mark, is written");
  });

  await t.test(`${label}: a month refills once to the capacity, however many ask at once; a new month refills again, no more than capacity`, async () => {
    await reset(pg);
    process.env[CAP] = "5";
    const dec = new Date("2026-12-02T10:00:00Z");
    const got = await Promise.all(Array.from({ length: 20 }, () => sc.refillIfDue(brand, dec)));
    const won = got.filter((r) => r !== null);
    assert.equal(won.length, 1, "exactly one request refills");
    assert.equal(won[0]!.seatsLeft, 5);
    assert.equal(await ss.seatsLeft(brand), 5);
    assert.equal(await sc.refillIfDue(brand, new Date("2026-12-30T10:00:00Z")), null, "the same month again: nothing");
    // 3 taken in December; January tops up to 5, not to 8.
    for (let i = 0; i < 3; i++) assert.equal(await ss.takeSeat(brand), true);
    const jan = await sc.refillIfDue(brand, new Date("2027-01-01T00:00:01Z"));
    assert.deepEqual([jan!.opened, jan!.seatsLeft], [3, 5]);
    // The capacity lowered under what is left: nothing is added.
    process.env[CAP] = "2";
    const feb = await sc.refillIfDue(brand, new Date("2027-02-01T00:00:01Z"));
    assert.deepEqual([feb!.opened, feb!.seatsLeft], [0, 5]);
  });

  await t.test(`${label}: the refill offers the waiting list first, oldest first; what is left opens`, async () => {
    await reset(pg);
    await ss.setSeats(brand, 0, "op");
    for (const e of ["a", "b", "c"]) {
      await ss.joinWaitlist(brand, `${e}-${label}@example.com`);
      await new Promise((r) => setTimeout(r, 5));
    }
    process.env[CAP] = "2";
    const r1 = await sc.refillIfDue(brand, new Date("2026-12-01T00:00:00Z"));
    assert.deepEqual(r1!.invited.map((e) => e.email.split("-")[0]), ["a", "b"], "the caller mails these two");
    assert.deepEqual([r1!.opened, r1!.seatsLeft], [0, 0], "the public sees nothing: every seat went to the list");
    // January: a and b never answered, so their two seats come back (FOL-534's rule) on top of January's two:
    // c is offered one, the other three open.
    const r2 = await sc.refillIfDue(brand, new Date("2027-01-01T00:00:00Z"));
    assert.deepEqual(r2!.invited.map((e) => e.email.split("-")[0]), ["c"]);
    assert.deepEqual([r2!.expired, r2!.opened, r2!.seatsLeft], [2, 3, 3]);
  });

  await t.test(`${label}: a refill that fails gives the month back, so the next request tries again`, async () => {
    await reset(pg);
    process.env[CAP] = "4";
    if (!pg) fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json"), "not json");
    else {
      const { db } = await import("../src/db.ts");
      await db()!.query("ALTER TABLE signup_seats RENAME TO signup_seats_off");
    }
    try {
      await assert.rejects(sc.refillIfDue(brand, new Date("2026-12-03T00:00:00Z")));
    } finally {
      if (!pg) fs.rmSync(path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json"));
      else {
        const { db } = await import("../src/db.ts");
        await db()!.query("ALTER TABLE signup_seats_off RENAME TO signup_seats");
      }
    }
    const again = await sc.refillIfDue(brand, new Date("2026-12-03T00:00:05Z"));
    assert.equal(again!.seatsLeft, 4, "the month was not lost");
  });

  if (!pg) {
    await t.test(`${label}: a month the first release marked in its own file is not refilled again (Codex r1, FOL-770)`, async () => {
      await reset(pg);
      process.env[CAP] = "5";
      await ss.setSeats(brand, 0, "op");
      fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, ".signup-refill.json"), JSON.stringify({ [brand]: "2026-12" }));
      assert.equal(await sc.refillIfDue(brand, new Date("2026-12-20T00:00:00Z")), null, "December was refilled before the upgrade");
      assert.equal(await ss.seatsLeft(brand), 0);
      assert.equal((await sc.refillIfDue(brand, new Date("2027-01-01T00:00:00Z")))?.seatsLeft, 5, "January refills");
    });
  }

  if (!pg) {
    await t.test(`${label}: a process of an earlier release rewriting the seats file does not undo the month's mark (Codex r3, FOL-770)`, async () => {
      await reset(pg);
      process.env[CAP] = "5";
      await ss.setSeats(brand, 0, "op");
      assert.equal((await sc.refillIfDue(brand, new Date("2026-12-01T00:00:00Z")))?.seatsLeft, 5);
      // An earlier release admits one: it writes the seats file as it knows it, without the marks.
      const f = path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json");
      const was = JSON.parse(fs.readFileSync(f, "utf8"));
      fs.writeFileSync(f, JSON.stringify({ seats: { ...was.seats, [brand]: 4 }, waitlist: was.waitlist }));
      assert.equal(await sc.refillIfDue(brand, new Date("2026-12-02T00:00:00Z")), null, "December stays done");
      assert.equal(await ss.seatsLeft(brand), 4);
    });
  }

  await t.test(`${label}: a seat count set while the refill waits for the lock is not added on top of (Codex FOL-770 #5)`, async (st) => {
    await reset(pg);
    process.env[CAP] = "5";
    await ss.setSeats(brand, 0, "op");
    const lock = await holdSeatsLock(pg);
    st.after(() => lock.release()); // a failed step never leaves the lock held for the tests after it
    const refill = sc.refillIfDue(brand, new Date("2026-12-01T00:00:00Z"));
    if (lock.client) await waiterPid(lock.client);
    else await sleep(100);
    // The operator sets 5 meanwhile (the console's set); either order alone ends at 5.
    const set = ss.setSeats(brand, 5, "op");
    await sleep(100);
    await lock.release();
    await Promise.all([refill, set]);
    assert.equal(await ss.seatsLeft(brand), 5, "never the refill's 5 on top of the operator's 5");
  });

  if (pg) {
    await t.test(`${label}: a process that dies mid-refill does not use up the month (Codex FOL-770 #3)`, async (st) => {
      await reset(pg);
      process.env[CAP] = "5";
      await ss.setSeats(brand, 0, "op");
      const lock = await holdSeatsLock(pg);
      st.after(() => lock.release()); // a failed step never leaves the lock held for the tests after it
      // Another process starts the month's refill and is killed (a restart, a crash) while it waits for the lock.
      const code = `const sc = await import(${JSON.stringify(new URL("../src/signup-capacity.ts", import.meta.url).href)}); await sc.refillIfDue("foldrun", new Date("2026-12-01T00:00:00Z"));`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, [CAP]: "5" }, stdio: "ignore" });
      const pid = await waiterPid(lock.client!);
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
      for (let i = 0; i < 200 && (await lock.client!.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).rows.length; i++) await sleep(25);
      await lock.release();
      const again = await sc.refillIfDue(brand, new Date("2026-12-01T00:05:00Z"));
      assert.equal(again?.seatsLeft, 5, "the next request still refills the month");
      assert.equal(await ss.seatsLeft(brand), 5);
    });

    await t.test(`${label}: a late refill that fails never rewinds a later month's (Codex FOL-770 #4)`, async (st) => {
      await reset(pg);
      process.env[CAP] = "5";
      await ss.setSeats(brand, 0, "op");
      const lock = await holdSeatsLock(pg);
      st.after(() => lock.release()); // a failed step never leaves the lock held for the tests after it
      const dec = sc.refillIfDue(brand, new Date("2026-12-31T23:59:59Z"));
      const pid = await waiterPid(lock.client!);
      const rejected = assert.rejects(dec); // listening before the kill, so its rejection is never unhandled (Codex r3)
      // January's refill is done meanwhile (its month written, its seats given), then December's fails.
      await lock.client!.query("INSERT INTO signup_refill (brand, month) VALUES ($1, '2027-01') ON CONFLICT (brand) DO UPDATE SET month = '2027-01'", [brand]);
      await lock.client!.query("UPDATE signup_seats SET seats_left = 5 WHERE brand = $1", [brand]);
      await lock.client!.query("SELECT pg_terminate_backend($1)", [pid]);
      await rejected;
      await lock.release();
      const { db } = await import("../src/db.ts");
      assert.deepEqual((await db()!.query("SELECT month FROM signup_refill WHERE brand = $1", [brand])).rows, [{ month: "2027-01" }], "January stays done");
      for (let i = 0; i < 5; i++) assert.equal(await ss.takeSeat(brand), true);
      assert.equal(await sc.refillIfDue(brand, new Date("2027-01-20T00:00:00Z")), null, "no second January");
      assert.equal(await ss.seatsLeft(brand), 0);
    });
  }

  await t.test(`${label}: two claims for the last seat: exactly one gets it, the other is place 1 on the list (50 rounds)`, async () => {
    await reset(pg);
    for (let round = 0; round < 50; round++) {
      if (pg) {
        const { db } = await import("../src/db.ts");
        await db()!.query("DELETE FROM signup_waitlist");
      } else fs.rmSync(path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json"), { force: true });
      await ss.setSeats(brand, 1, "op");
      const [x, y] = await Promise.all([sc.claimSeatOrWait(brand, `x${round}@example.com`), sc.claimSeatOrWait(brand, `y${round}@example.com`)]);
      const winners = [x, y].filter((c) => c.claimed);
      const losers = [x, y].filter((c): c is { claimed: false; place: number; added: boolean } => !c.claimed);
      assert.equal(winners.length, 1, `round ${round}: one seat, one winner`);
      assert.equal(losers.length, 1);
      assert.deepEqual([losers[0].place, losers[0].added], [1, true], `round ${round}: the loser is next in line`);
      assert.equal(await ss.seatsLeft(brand), 0);
      assert.equal(await ss.waitingCount(brand), 1);
    }
  });

  await t.test(`${label}: with no limit a claim takes nothing and nobody waits`, async () => {
    await reset(pg);
    assert.deepEqual(await sc.claimSeatOrWait(brand, "free@example.com"), { claimed: true });
    assert.equal(await ss.waitingCount(brand), 0);
  });
}

test("file mode", async (t) => {
  await suite(t, "file", false);
});

test("postgres", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const { migrate, db } = await import("../src/db.ts");
  await migrate();
  try {
    await suite(t, "pg", true);
  } finally {
    await db()!.query("DELETE FROM signup_waitlist; DELETE FROM signup_seats; DELETE FROM signup_refill");
    await db()?.end();
    delete process.env.FOLDRUN_DATABASE_URL;
    delete process.env[CAP];
  }
});
