// Migration 0134 and the sign-up / sign-in origin, against a real Postgres
// (owner/Codex, 26 Dec 2026). Proves the operator-only columns exist, the
// setters behave (signup set once; last-login monotonic, so an out-of-order
// older write never replaces a newer sign-in; an unknown origin still moves
// the time and clears the old location), usersOriginDb reads them, and the
// daily cleanup forgets a joined or aged entry's origin while keeping the row.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/foldrun_test \
//     npm test   (or node --import ... --test tests/signup-origin-db.test.ts)
import test from "node:test";
import assert from "node:assert/strict";
import * as ss from "../src/signup-seats.ts";
import { setSignupOriginDb, setLoginOriginDb, usersOriginDb } from "../src/users-db.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;

test("origin (0134): columns, setters, reads and the waiting-list cleanup", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async (t) => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_WAITLIST_ORIGIN_RETENTION_DAYS = "90";
  const { migrate, db } = await import("../src/db.ts");
  await migrate();
  const d = db()!;
  await d.query("DELETE FROM users; DELETE FROM signup_waitlist; DELETE FROM signup_seats");
  const id = "u_origin_test";
  try {
    await d.query("INSERT INTO users (id, email, tenant, salt, hash, created_at) VALUES ($1, $2, $3, 's', 'h', now())", [id, "o@example.com", "t_origin"]);

    await t.test("signup origin is written, read back by usersOriginDb", async () => {
      await setSignupOriginDb(id, { ip: "203.0.113.5", country: "IR" });
      const got = (await usersOriginDb([id])).get(id)!;
      assert.equal(got.signupIp, "203.0.113.5");
      assert.equal(got.signupCountry, "IR");
      assert.equal(got.lastLoginAt, null);
    });

    await t.test("last-login is monotonic: an older write landing late does not replace a newer sign-in", async () => {
      const t2 = new Date("2026-12-26T12:00:00.000Z");
      const t1 = new Date("2026-12-26T11:00:00.000Z");
      await setLoginOriginDb(id, { ip: "198.51.100.9", country: "AU" }, t2);
      await setLoginOriginDb(id, { ip: "198.51.100.1", country: "US" }, t1); // out of order
      const got = (await usersOriginDb([id])).get(id)!;
      assert.equal(got.lastLoginIp, "198.51.100.9");
      assert.equal(got.lastLoginCountry, "AU");
      assert.equal(got.lastLoginAt, t2.toISOString());
    });

    await t.test("a later sign-in with unknown origin clears the location but moves the time; signup pair untouched", async () => {
      const t3 = new Date("2026-12-26T13:00:00.000Z");
      await setLoginOriginDb(id, { ip: null, country: null }, t3);
      const got = (await usersOriginDb([id])).get(id)!;
      assert.equal(got.lastLoginIp, null);
      assert.equal(got.lastLoginCountry, null);
      assert.equal(got.lastLoginAt, t3.toISOString());
      assert.equal(got.signupIp, "203.0.113.5"); // signup is set once, never touched by a login write
      assert.equal(got.signupCountry, "IR");
    });

    await t.test("the daily cleanup forgets a joined or aged entry's origin, keeps the row and a fresh waiting one", async () => {
      const b = "foldrun" as const;
      await ss.joinWaitlist(b, "fresh@example.com", "en", { ip: "1.1.1.1", country: "US" });
      await ss.joinWaitlist(b, "joined@example.com", "en", { ip: "2.2.2.2", country: "GB" });
      await ss.joinWaitlist(b, "old@example.com", "en", { ip: "3.3.3.3", country: "DE" });
      await ss.markJoined(b, "joined@example.com");
      await d.query("UPDATE signup_waitlist SET created_at = now() - interval '120 days' WHERE email = 'old@example.com'");

      const cleared = await ss.forgetStaleWaitlistOrigins();
      assert.equal(cleared, 2, "the joined one and the aged one");

      const rows = await ss.listWaitlist(b, { limit: 100 });
      assert.equal(rows.length, 3, "every row kept — only the location is dropped");
      const by = (e: string) => rows.find((r) => r.email === e)!;
      assert.equal(by("fresh@example.com").ip, "1.1.1.1"); // still waiting, within the window: kept
      assert.equal(by("joined@example.com").ip, null);
      assert.equal(by("joined@example.com").country, null);
      assert.equal(by("joined@example.com").status, "joined");
      assert.equal(by("old@example.com").ip, null);
      assert.equal(by("old@example.com").country, null);

      // Idempotent: a second pass finds nothing left to clear.
      assert.equal(await ss.forgetStaleWaitlistOrigins(), 0);
    });
  } finally {
    await d.query("DELETE FROM users; DELETE FROM signup_waitlist; DELETE FROM signup_seats");
    await db()?.end();
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});
