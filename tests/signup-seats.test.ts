// Sign-up seats and the waiting list (FOL-534; owner, 8 Dec 2026): at 0 seats
// the stranger's doors shut before anything about the address; a seat is
// taken once and never below 0; raising the seats offers them to the list
// first, oldest first, and passes on an offer that ran out; joining twice
// keeps the first place. File mode here, then the same on Postgres when
// FOLDRUN_TEST_DATABASE_URL is set, with 50 seat takes at once:
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/signup-seats.test.ts

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import { assertSignupAllowed, signupModes } from "../src/signup.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-signup-seats-"));
delete process.env.FOLDRUN_DATABASE_URL;

const ss = await import("../src/signup-seats.ts");
const HOLD = ss.INVITE_HOLD_MS;

test("full shuts the free and paid doors, not the first account's, before the address is asked", () => {
  const base = { hosted: true, usersExist: true, freeSetting: true, offer: { paidConfigured: true, paidBlocked: null, plans: [] } };
  const open = signupModes({ ...base, seatsLeft: 3 });
  assert.deepEqual([open.free, open.paid, open.full, open.seatsLeft], [true, true, false, 3]);
  assert.deepEqual([signupModes(base).free, signupModes(base).seatsLeft], [true, null], "no seats record: no limit");
  const full = signupModes({ ...base, seatsLeft: 0 });
  assert.deepEqual([full.free, full.paid, full.full], [false, false, true]);
  assert.equal(full.paidReason, "the sign-up seats are used up");
  assert.equal(signupModes({ ...base, usersExist: false, seatsLeft: 0 }).bootstrap, true, "the install's first account is not held back");
  // A full install answers a registered and an unknown address the same.
  const ask = (emailTaken: boolean) => {
    try {
      return assertSignupAllowed({ joining: false, request: "free", modes: full, accountExists: false, emailTaken, nameTaken: false });
    } catch (e) {
      return (e as Error).message;
    }
  };
  assert.equal(ask(true), ask(false));
  // An invite still comes in.
  assert.equal(assertSignupAllowed({ joining: true, modes: full, accountExists: true, emailTaken: false, nameTaken: false }), "invite");
});

async function suite(t: TestContext, label: string) {
  const brand = "foldrun" as const;
  await t.test(`${label}: no record is no limit; a seat is taken once each and never below 0`, async () => {
    await ss.setSeats(brand, null, "op");
    assert.equal(await ss.seatsLeft(brand), null);
    assert.equal(await ss.takeSeat(brand), true, "no limit takes nothing");
    assert.equal(await ss.seatsLeft(brand), null);
    await ss.setSeats(brand, 2, "op");
    assert.equal(await ss.takeSeat(brand), true);
    assert.equal(await ss.takeSeat(brand), true);
    assert.equal(await ss.takeSeat(brand), false);
    assert.equal(await ss.seatsLeft(brand), 0);
    assert.equal(await ss.seatsLeft("cloudagent"), null, "each brand has its own seats");
    await assert.rejects(ss.setSeats(brand, -1, "op"), /whole number/);
    await assert.rejects(ss.setSeats(brand, 1.5, "op"), /whole number/);
  });

  await t.test(`${label}: 50 takes at once against 5 seats: exactly 5`, async () => {
    await ss.setSeats(brand, 5, "op");
    const got = await Promise.all(Array.from({ length: 50 }, () => ss.takeSeat(brand)));
    assert.equal(got.filter(Boolean).length, 5);
    assert.equal(await ss.seatsLeft(brand), 0);
  });

  await t.test(`${label}: joining twice keeps the first place; bad addresses refused`, async () => {
    const b = "cloudagent" as const;
    const a = await ss.joinWaitlist(b, "Ana@Example.com ");
    const c = await ss.joinWaitlist(b, "cy@example.com");
    const again = await ss.joinWaitlist(b, "ana@example.com");
    assert.deepEqual([a.added, a.place, c.added, c.place], [true, 1, true, 2]);
    assert.deepEqual([again.added, again.place, again.entry.id], [false, 1, a.entry.id]);
    await assert.rejects(ss.joinWaitlist(b, "not an address"), /not an email/);
    await assert.rejects(ss.joinWaitlist(b, "key:abc@x.io"), /not an email/);
    assert.equal(await ss.waitingCount(b), 2);
    assert.equal(await ss.waitingCount("foldrun"), 0, "lists are per brand");
  });

  await t.test(`${label}: raising offers the list first, oldest first; the rest opens; an unused offer passes on`, async () => {
    const b = "foldrun" as const;
    await ss.setSeats(b, 0, "op");
    const t0 = Date.now();
    for (const e of ["w1", "w2", "w3", "w4", "w5"]) {
      await ss.joinWaitlist(b, `${e}-${label}@example.com`);
      await new Promise((r) => setTimeout(r, 5));
    }
    const r1 = await ss.raiseSeats(b, 3, "op", { now: new Date(t0) });
    assert.deepEqual(r1.invited.map((e) => e.email.split("-")[0]), ["w1", "w2", "w3"]);
    assert.deepEqual([r1.opened, r1.seatsLeft, r1.expired], [0, 0, 0], "every new seat went to the list");
    // A week later: w1..w3 never used theirs; w2 joined. Add 0: the two unused pass to w4, w5.
    await ss.markJoined(b, `w2-${label}@example.com`, undefined, { usedOffer: true });
    const r2 = await ss.raiseSeats(b, 0, "op", { now: new Date(t0 + HOLD + 1000) });
    assert.equal(r2.expired, 2);
    assert.deepEqual(r2.invited.map((e) => e.email.split("-")[0]), ["w4", "w5"]);
    assert.deepEqual([r2.opened, r2.seatsLeft], [0, 0]);
    // Raise 10 with nobody waiting: all ten open.
    const r3 = await ss.raiseSeats(b, 10, "op", { now: new Date(t0 + HOLD + 2000) });
    assert.deepEqual([r3.invited.length, r3.opened, r3.seatsLeft], [0, 10, 10]);
    // Skipping the list: the seats open to anyone and the list keeps its order.
    await ss.joinWaitlist(b, `w6-${label}@example.com`);
    const r4 = await ss.raiseSeats(b, 2, "op", { waitlistFirst: false });
    assert.deepEqual([r4.invited.length, r4.opened, r4.seatsLeft], [0, 2, 12]);
    const list = await ss.listWaitlist(b);
    const status = Object.fromEntries(list.filter((e) => e.email.endsWith(`-${label}@example.com`)).map((e) => [e.email.split("-")[0], e.status]));
    assert.deepEqual(status, { w1: "expired", w2: "joined", w3: "expired", w4: "invited", w5: "invited", w6: "waiting" });
    // By hand: an expired one invited again; a removed one is not offered.
    const w1 = list.find((e) => e.email.startsWith("w1-"))!;
    const w6 = list.find((e) => e.email.startsWith("w6-"))!;
    assert.deepEqual((await ss.inviteEntries(b, [w1.id])).map((e) => e.id), [w1.id]);
    assert.equal(await ss.removeEntries(b, [w6.id]), 1);
    assert.equal(await ss.removeEntries(b, [w6.id]), 0);
    assert.deepEqual(await ss.inviteEntries(b, [w6.id]), []);
    assert.deepEqual(await ss.inviteEntries("cloudagent", [w1.id]), [], "an id of another brand's list does nothing");
    // A live offer: invited, within its hold, on its brand. w4's began at t0 + HOLD + 1000.
    const w4 = `w4-${label}@example.com`;
    assert.equal(await ss.liveOffer(b, w4, undefined, new Date(t0 + HOLD + 5000)), true);
    assert.equal(await ss.liveOffer(b, w4, undefined, new Date(t0 + 2 * HOLD + 2000)), false, "past its hold, even before a raise marks it");
    assert.equal(await ss.liveOffer("cloudagent", w4, undefined, new Date(t0 + HOLD + 5000)), false);
    assert.equal(await ss.liveOffer(b, `w2-${label}@example.com`), false, "joined");
    // An invited entry is mailed again as it is: its hold keeps its start.
    const w4e = (await ss.listWaitlist(b)).find((e) => e.email === w4)!;
    const again = await ss.inviteEntries(b, [w4e.id]);
    assert.deepEqual(again.map((e) => [e.id, e.invitedAt]), [[w4e.id, w4e.invitedAt]]);
    assert.deepEqual(await ss.inviteEntries(b, [w4e.id], new Date(t0 + 2 * HOLD + 2000)), [], "past its hold: not again");
    // Joined without using its offer (another door, an invite): the held seat comes back, once.
    const left = (await ss.seatsLeft(b))!;
    await ss.markJoined(b, w4);
    assert.equal(await ss.seatsLeft(b), left + 1);
    await ss.markJoined(b, w4);
    assert.equal(await ss.seatsLeft(b), left + 1, "once");
    // A language kept with the entry for its mail.
    const { entry } = await ss.joinWaitlist(b, `fa-${label}@example.com`, "fa");
    assert.equal(entry.locale, "fa");
    assert.equal((await ss.listWaitlist(b)).find((e) => e.id === entry.id)!.locale, "fa");
  });  await t.test(`${label}: a raise asked only under a limit refuses a brand with none, changing nothing`, async () => {
    const b = "cloudagent" as const;
    await ss.setSeats(b, null, "op");
    const { entry } = await ss.joinWaitlist(b, "nolimit@example.com");
    await assert.rejects(ss.raiseSeats(b, 0, "op", { requireLimit: true }), ss.NoSeatLimitError);
    assert.equal(await ss.seatsLeft(b), null, "still no limit: adding 0 never closes sign-up");
    assert.equal((await ss.listWaitlist(b)).find((e) => e.id === entry.id)!.status, "waiting", "nobody offered");
    await ss.setSeats(b, 1, "op");
    const r = await ss.raiseSeats(b, 1, "op", { requireLimit: true });
    assert.deepEqual([r.invited.length, r.seatsLeft], [1, 1]);
    await ss.setSeats(b, null, "op");
  });  await t.test(`${label}: a resend reads only live offers: never an expired, waiting or another brand's entry`, async () => {
    const b = "cloudagent" as const;
    const { entry: live } = await ss.joinWaitlist(b, "live@example.com");
    const { entry: waiting } = await ss.joinWaitlist(b, "wait2@example.com");
    const { entry: old } = await ss.joinWaitlist(b, "old@example.com");
    await ss.inviteEntries(b, [live.id]);
    await ss.inviteEntries(b, [old.id], new Date(Date.now() - ss.INVITE_HOLD_MS - 1000));
    const got = await ss.liveOffersByIds(b, [live.id, waiting.id, old.id]);
    assert.deepEqual(got.map((e) => e.id), [live.id]);
    assert.deepEqual(await ss.liveOffersByIds("foldrun", [live.id]), []);
  });
}

test("file mode", async (t) => {
  await suite(t, "file");
  await t.test("an unreadable seats file is an error, never no limit", async () => {
    fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json"), "[]");
    await assert.rejects(ss.seatsLeft("foldrun"), /not the sign-up seats file/);
    fs.rmSync(path.join(process.env.FOLDRUN_DATA!, ".signup-seats.json"));
  });
});

test("postgres", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const { migrate, db } = await import("../src/db.ts");
  await migrate();
  await db()!.query("DELETE FROM signup_waitlist; DELETE FROM signup_seats");
  try {
    await suite(t, "pg");
    await t.test("pg: an offer is used up once, by its own link: a removal racing it, or a later offer, wins", async () => {
      const { tx } = await import("../src/db.ts");
      const b = "foldrun" as const;
      const { entry } = await ss.joinWaitlist(b, "race@example.com");
      const [first] = await ss.inviteEntries(b, [entry.id]);
      const ref = { id: first.id, at: Date.parse(first.invitedAt!) };
      // Removed between the link's check and the users write: the redeem finds nothing.
      assert.equal(await ss.liveOffer(b, "race@example.com", undefined, new Date(), ref), true);
      await ss.removeEntries(b, [entry.id]);
      assert.equal(await tx((d) => ss.redeemOffer(b, "race@example.com", ref, d)), false);
      // Offered again later (a new offer, the same entry): the first link does not redeem it; its own does, once.
      await ss.joinWaitlist(b, "gen@example.com");
      const e2 = (await ss.listWaitlist(b)).find((e) => e.email === "gen@example.com")!;
      const old = await ss.inviteEntries(b, [e2.id], new Date(Date.now() - HOLD - 60_000));
      await ss.raiseSeats(b, 0, "op"); // passes the lapsed offer on
      const [fresh] = await ss.inviteEntries(b, [e2.id]);
      const oldRef = { id: e2.id, at: Date.parse(old[0].invitedAt!) };
      const newRef = { id: e2.id, at: Date.parse(fresh.invitedAt!) };
      assert.notEqual(oldRef.at, newRef.at);
      assert.equal(await tx((d) => ss.redeemOffer(b, "gen@example.com", oldRef, d)), false);
      assert.equal(await tx((d) => ss.redeemOffer(b, "gen@example.com", newRef, d)), true);
      assert.equal(await tx((d) => ss.redeemOffer(b, "gen@example.com", newRef, d)), false, "once");
    });
  } finally {
    await db()!.query("DELETE FROM signup_waitlist; DELETE FROM signup_seats");
    await db()?.end();
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});
