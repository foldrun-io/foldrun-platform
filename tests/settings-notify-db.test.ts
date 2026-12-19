// A setting or an account's operator grant written on another pod is heard
// on NOTIFY, long before the 10 s poll (FOL-476, plan section 3).
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/settings-notify-db.test.ts

import { test } from "node:test";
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
  delete process.env.FOLDRUN_PG_LISTEN;
}

const until = async (ok: () => boolean, ms = 3000) => {
  for (let t = 0; t < ms && !ok(); t += 25) await new Promise((r) => setTimeout(r, 25));
  return ok();
};

test("a setting and a grant written elsewhere are heard at once", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const S = await import("../src/settings.ts");
  const A = await import("../src/admin.ts");
  const { listening, stopListening } = await import("../src/pg-listen.ts");
  const tenant = `sn${Date.now()}`;
  const key = S.settingDefs()[0]?.key;
  assert.ok(key, "the registry has a setting to write");
  try {
    await S.startSettings();
    assert.ok(await until(() => listening(S.SETTINGS_CHANNEL)), "LISTEN is in effect");
    const before = S.settingsVersion();

    // Another pod writes a row and says so (the hosted console does this in its transaction).
    await ormRequired().transaction(async (t) => {
      await t.execute(sql`INSERT INTO platform_settings (key, value, updated_by) VALUES (${key}, NULL, 'other-pod') ON CONFLICT (key) DO UPDATE SET version = nextval('platform_settings_version_seq'), updated_by = 'other-pod'`);
      await S.announceSettings(t, "settings");
    });
    assert.ok(await until(() => S.settingsVersion() > before), "the setting was heard within 3 s, long before a 10 s poll");

    // An operator grant written through the platform's own writer.
    assert.equal(S.platformKeyAccounts().includes(tenant), false);
    await A.updateAdminState(tenant, { platformKey: true }, "test", "platform-key");
    assert.ok(await until(() => S.platformKeyAccounts().includes(tenant)), "the grant was heard");
    await A.updateAdminState(tenant, { platformKey: false }, "test", "platform-key");
    assert.ok(await until(() => !S.platformKeyAccounts().includes(tenant)), "and its withdrawal");
  } finally {
    await A.deleteAdminState(tenant);
    await ormRequired().execute(sql`DELETE FROM platform_settings WHERE updated_by = 'other-pod'`);
    S.stopSettings();
    await stopListening();
  }
});

test("a suspension and a pause are heard at once and held at the door of every pod (FOL-237)", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const S = await import("../src/settings.ts");
  const A = await import("../src/admin.ts");
  const { listening, stopListening } = await import("../src/pg-listen.ts");
  const tenant = `hold${Date.now()}`;
  try {
    await S.startSettings();
    assert.ok(await until(() => listening(S.SETTINGS_CHANNEL)), "LISTEN is in effect");
    assert.equal(await A.accountHalt(tenant), null);
    await A.updateAdminState(tenant, { suspended: { at: new Date().toISOString(), by: "op", reason: "abuse" } }, "op", "suspend");
    assert.ok(await until(() => S.haltedAccount(tenant)?.kind === "suspended"), "the suspension was heard");
    assert.match((await A.accountHalt(tenant))!.message, /suspended: abuse/);
    await A.updateAdminState(tenant, { suspended: undefined }, "op", "restore");
    assert.ok(await until(() => S.haltedAccount(tenant) === null), "and its lifting");
    await A.setPaused(tenant, null, { pause: { by: "owner@x.test" } });
    assert.ok(await until(() => S.haltedAccount(tenant)?.kind === "paused"), "the account's pause was heard");
    await A.setPaused(tenant, null, { resume: { by: "owner@x.test" } });
    assert.ok(await until(() => S.haltedAccount(tenant) === null), "and its resume");
    await A.setPaused(tenant, "desk", { pause: { by: "owner@x.test" } });
    assert.ok(await until(() => S.haltedAccount(tenant, "desk") !== null), "a workspace's pause");
    assert.equal(S.haltedAccount(tenant, "other"), null, "holds only that workspace");
    assert.equal(S.haltedAccount(tenant), null, "and not the account's keys");
  } finally {
    await A.deleteAdminState(tenant);
    S.stopSettings();
    await stopListening();
  }
});

test("an account's door set on its plan is heard at once, and lifted with the plan (11 Dec 2026)", opts, async () => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const S = await import("../src/settings.ts");
  const A = await import("../src/admin.ts");
  const { accountLimit } = await import("../src/admission.ts");
  const { listening, stopListening } = await import("../src/pg-listen.ts");
  const tenant = `door${Date.now()}`;
  const before = process.env.FOLDRUN_ADMISSION_RUN_START;
  process.env.FOLDRUN_ADMISSION_RUN_START = "2";
  try {
    await S.startSettings();
    assert.ok(await until(() => listening(S.SETTINGS_CHANNEL)), "LISTEN is in effect");
    assert.equal(accountLimit("run_start", tenant), 2, "no plan: the setting");
    // The console's plan write: the whole plan, the door with it.
    await A.updateAdminState(tenant, { plan: { name: "unlimited", concurrency: 1000, door: "off" } }, "op", "plan");
    assert.ok(await until(() => S.accountDoor(tenant) === "off"), "the door was heard");
    assert.equal(accountLimit("run_start", tenant), 0);
    assert.equal(accountLimit("deploy", tenant), 0);
    await A.updateAdminState(tenant, { plan: { name: "unlimited", concurrency: 1000, door: 6 } }, "op", "plan");
    assert.ok(await until(() => S.accountDoor(tenant) === 6), "a number");
    assert.equal(accountLimit("run_start", tenant), 6);
    // A write given as a function of the locked row keeps what it does not name.
    await A.updateAdminState(tenant, (cur) => ({ plan: { ...cur.plan, concurrency: 7 } }), "op", "plan");
    assert.deepEqual((await A.adminState(tenant)).plan, { name: "unlimited", concurrency: 7, door: 6 });
    // A plan without a door (or a door that is not one) is the setting again.
    await A.updateAdminState(tenant, { plan: { name: "unlimited", concurrency: 1000 } }, "op", "plan");
    assert.ok(await until(() => S.accountDoor(tenant) === null), "and its removal");
    await A.updateAdminState(tenant, { plan: { door: "wide" } } as never, "op", "plan");
    await S.pollSettings();
    assert.equal(accountLimit("run_start", tenant), 2, "a door that does not parse is no override");
  } finally {
    if (before === undefined) delete process.env.FOLDRUN_ADMISSION_RUN_START;
    else process.env.FOLDRUN_ADMISSION_RUN_START = before;
    await A.deleteAdminState(tenant);
    S.stopSettings();
    await stopListening();
  }
});

test("a grants notice checks the joint revision and recovers a missed settings change", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const S = await import("../src/settings.ts");
  const A = await import("../src/admin.ts");
  const { listening, stopListening } = await import("../src/pg-listen.ts");
  const tenant = `sl${Date.now()}`;
  const env = { FOLDRUN_PLATFORM_KEY_ACCOUNTS: "" } as NodeJS.ProcessEnv;
  try {
    await S.startSettings();
    assert.ok(await until(() => listening(S.SETTINGS_CHANNEL)), "LISTEN is in effect");
    await A.updateAdminState(tenant, { platformKey: true }, "test", "platform-key");
    assert.ok(await until(() => S.platformKeyAccounts().includes(tenant)), "the grant was heard");

    const before = S.settingsVersion();
    // Another writer commits a setting without sending a notice.
    await ormRequired().execute(sql`INSERT INTO platform_settings (key, value, updated_by) VALUES ('test.heartbeat', NULL, 'heartbeat') ON CONFLICT (key) DO UPDATE SET version = nextval('platform_settings_version_seq')`);
    S.ageSnapshotForTest(S.PLATFORM_KEY_MAX_AGE_MS + 2_000);
    const other = `${tenant}x`;
    await A.updateAdminState(other, { platformKey: true }, "test", "platform-key");
    assert.ok(await until(() => S.platformKeyAccounts().includes(other)), "the notice applied the new grant");
    assert.ok(S.settingsVersion() > before, "the missed setting was reconciled too");
    assert.equal(S.platformKeyAllowedFor(tenant, true, env), true, "the joint check renewed the expired lease");
    S.ageSnapshotForTest(S.PLATFORM_KEY_MAX_AGE_MS + 2_000);
    assert.equal(S.platformKeyAllowedFor(tenant, true, env), false);
    await S.announceSettings(ormRequired(), "grants");
    assert.ok(await until(() => S.platformKeyAllowedFor(tenant, true, env)), "an unchanged joint revision confirms the lease");
    await A.deleteAdminState(other);
  } finally {
    await A.deleteAdminState(tenant);
    await ormRequired().execute(sql`DELETE FROM platform_settings WHERE key = 'test.heartbeat'`);
    await ormRequired().execute(sql`DELETE FROM operator_accounts WHERE tenant LIKE ${tenant + "%"}`).catch(() => {});
    S.stopSettings();
    await stopListening();
  }
});
