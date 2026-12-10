// An account's own door at admission (11 Dec 2026, owner: "cloudhost is a
// special customer, we can remove any limits it has"): the operator's plan
// may set `door` — a number of run starts at once, or "off" for no
// per-account door — and the install's cap still holds for it. The override
// comes from the snapshot of operator records (settings.ts accountDoor), and
// a snapshot the store has not confirmed lately is no override.
//
// Run with no Valkey, on this process's own count; given FOLDRUN_TEST_REDIS_URL,
// through the script every web pod shares:
//   FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 node --test tests/admission-door.test.ts

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { cache, cacheClient } from "../src/cache.ts";
import { admit, accountLimit, resetLocalAdmission, Busy, type Permit } from "../src/admission.ts";
import { accountDoor, ageSnapshotForTest, loadSettings, parseAccountDoor, PLATFORM_KEY_MAX_AGE_MS, resetSettingsSnapshot, setAccountDoorsForTest } from "../src/settings.ts";
import { deleteAdminState, updateAdminState } from "../src/admin.ts";

const REDIS = process.env.FOLDRUN_TEST_REDIS_URL;
// A database of its own on that Valkey, so this file's install permits never
// count against another admission file's install cap when they run at once.
if (REDIS) process.env.FOLDRUN_REDIS_URL = Object.assign(new URL(REDIS), { pathname: "/2" }).href;
else delete process.env.FOLDRUN_REDIS_URL;
const MODE = REDIS ? "in Valkey" : "in this process";

function limits(over: Record<string, string>) {
  for (const k of Object.keys(process.env)) if (k.startsWith("FOLDRUN_ADMISSION")) delete process.env[k];
  // The door itself, not the start line (admission-line.test.ts).
  Object.assign(process.env, { FOLDRUN_ADMISSION_WAIT_SECONDS: "0" }, over);
  resetLocalAdmission();
}

// "in Valkey" must mean it (Codex): a client still connecting answers
// nothing, and the door then counts locally, so connect first and say so.
before(async () => {
  if (!REDIS) return;
  const c = await cacheClient();
  assert.equal(c?.status, "ready", "Valkey answers");
});
beforeEach(() => resetSettingsSnapshot());
after(() => {
  resetSettingsSnapshot();
  cache()?.disconnect();
});

const who = () => `acct-${Math.random().toString(36).slice(2)}`;
const take = async (n: number, door: "run_start" | "deploy" | "upload", a: string): Promise<Permit[]> => {
  const got: Permit[] = [];
  for (let i = 0; i < n; i++) got.push(await admit(door, a));
  return got;
};
const giveBack = async (ps: Permit[]) => {
  for (const p of ps) await p.release();
};

test(`${MODE}: door off gets past the account's limit at every door, and still hits the install's cap`, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "2", FOLDRUN_ADMISSION_DEPLOY: "2", FOLDRUN_ADMISSION_UPLOAD: "2", FOLDRUN_ADMISSION_INSTALL_CAP: "11" });
  const special = who();
  const other = who();
  setAccountDoorsForTest({ [special]: "off" });
  // Five starts at once, past the setting's 2: no 429.
  const starts = await take(5, "run_start", special);
  // Past the deploy and upload settings too, with room left at the install (Codex).
  const deploys = await take(3, "deploy", special);
  const uploads = await take(3, "upload", special);
  // Eleven held: the install's cap. The next is a 503 for this account too.
  await assert.rejects(admit("run_start", special), (e: Busy) => e instanceof Busy && e.status === 503 && e.code === "busy_install");
  await assert.rejects(admit("upload", special), (e: Busy) => e.status === 503);
  // And for everyone else.
  await assert.rejects(admit("run_start", other), (e: Busy) => e.status === 503);
  await giveBack([...starts, ...deploys, ...uploads]);
});

test(`${MODE}: door off with no install cap admits the burst`, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "2" });
  const special = who();
  setAccountDoorsForTest({ [special]: "off" });
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => admit("run_start", special)));
  const got = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  assert.equal(got.length, 20, "no busy_account for a door that is off");
  await giveBack(got);
});

test(`${MODE}: door off with the start line on: ten at once, none waits for its own account and none is refused`, async () => {
  // An install cap above the burst, so every start goes through the line's script (Codex).
  limits({ FOLDRUN_ADMISSION_RUN_START: "2", FOLDRUN_ADMISSION_RUN_START_WAITING: "3", FOLDRUN_ADMISSION_WAIT_SECONDS: "1", FOLDRUN_ADMISSION_INSTALL_CAP: "50" });
  const special = who();
  setAccountDoorsForTest({ [special]: "off" });
  const t0 = Date.now();
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => admit("run_start", special)));
  const got = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  assert.equal(got.length, 10);
  assert.ok(Date.now() - t0 < 500, "admitted at once, not after a wait in the line");
  await giveBack(got);
});

test(`${MODE}: a numeric door is that account's run starts at once; its other doors keep the settings`, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "2", FOLDRUN_ADMISSION_DEPLOY: "1" });
  const a = who();
  const plain = who();
  setAccountDoorsForTest({ [a]: 5 });
  const held = await take(5, "run_start", a);
  await assert.rejects(admit("run_start", a), (e: Busy) => e instanceof Busy && e.status === 429 && e.code === "busy_account" && e.limit === 5);
  // A door below the setting holds too.
  setAccountDoorsForTest({ [a]: 1, [plain]: 1 });
  const one = await admit("run_start", plain);
  await assert.rejects(admit("run_start", plain), (e: Busy) => e.status === 429 && e.limit === 1);
  // Deploys are not run starts: the setting's 1.
  const d = await admit("deploy", a);
  await assert.rejects(admit("deploy", a), (e: Busy) => e.status === 429 && e.limit === 1);
  await giveBack([...held, one, d]);
});

test(`${MODE}: no override uses the settings`, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "2" });
  const a = who();
  setAccountDoorsForTest({ [who()]: "off" }); // someone else's door
  assert.equal(accountDoor(a), null);
  assert.equal(accountLimit("run_start", a), 2);
  const held = await take(2, "run_start", a);
  await assert.rejects(admit("run_start", a), (e: Busy) => e.status === 429 && e.limit === 2);
  await giveBack(held);
});

test(`${MODE}: a snapshot the store has not confirmed, or none at all, falls back to the settings, never to no door`, async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "2", FOLDRUN_ADMISSION_UPLOAD: "3" });
  const a = who();
  setAccountDoorsForTest({ [a]: "off" });
  assert.equal(accountLimit("run_start", a), 0, "fresh: the door is off");
  // The grants read has failed for longer than the lease: what the store
  // last said no longer counts.
  ageSnapshotForTest(PLATFORM_KEY_MAX_AGE_MS + 1_000);
  assert.equal(accountDoor(a), null);
  assert.equal(accountLimit("run_start", a), 2);
  assert.equal(accountLimit("upload", a), 3);
  const held = await take(2, "run_start", a);
  await assert.rejects(admit("run_start", a), (e: Busy) => e.status === 429 && e.code === "busy_account" && e.limit === 2);
  await giveBack(held);
  // No snapshot at all (the first read has not come back): the settings.
  resetSettingsSnapshot();
  assert.equal(accountDoor(a), null);
  assert.equal(accountLimit("run_start", a), 2);
});

test("a door is a whole number from 1 or \"off\"; anything else is no override", () => {
  assert.equal(parseAccountDoor("off"), "off");
  assert.equal(parseAccountDoor(7), 7);
  assert.equal(parseAccountDoor("7"), 7);
  for (const bad of [0, -1, 1.5, "on", "", null, undefined, true, {}, 100_001, "OFF"]) assert.equal(parseAccountDoor(bad), null, String(bad));
});

test("without a database, the door set in the account's state file is read with the settings (Codex)", async () => {
  limits({ FOLDRUN_ADMISSION_RUN_START: "2" });
  const a = `door-file-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await updateAdminState(a, { plan: { name: "unlimited", door: "off" } }, "op", "plan");
    await loadSettings();
    assert.equal(accountDoor(a), "off");
    assert.equal(accountLimit("run_start", a), 0);
    await updateAdminState(a, { plan: { name: "unlimited", door: 4 } }, "op", "plan");
    await loadSettings();
    assert.equal(accountLimit("run_start", a), 4);
    await updateAdminState(a, { plan: { name: "unlimited" } }, "op", "plan");
    await loadSettings();
    assert.equal(accountLimit("run_start", a), 2);
  } finally {
    await deleteAdminState(a);
  }
});
