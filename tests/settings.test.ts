// Operator settings (settings.ts): the registry, the reader's precedence
// (row → environment → default), resets, the poll, the cross-key rules and
// the platform-key lever's fail-closed rule. On the file store; the
// Postgres half is in tests/settings-db.test.ts.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-settings-"));
delete process.env.FOLDRUN_DATABASE_URL;

const s = await import("../src/settings.ts");

const row = (key: string, value: unknown, version: number) => ({ key, value, version, updatedBy: "op@example.com", updatedAt: new Date().toISOString() }) as never;

beforeEach(() => {
  s.writeSettingsFile([]);
  s.resetSettingsSnapshot();
  for (const k of ["FOLDRUN_PLAN_WORKSPACES", "FOLDRUN_OPEN_SIGNUP", "FOLDRUN_RUNNER_MEMORY", "FOLDRUN_RUNNER_MEMORY_HEAVY", "FOLDRUN_RUN_MEMORY_GIB", "FOLDRUN_PLATFORM_KEY_ACCOUNTS", "FOLDRUN_NODE_MAX_MEMORY_GIB", "FOLDRUN_RETENTION_DAYS"]) delete process.env[k];
});

test("every open key is dotted, has a legacy variable, and keys and variables are unique", () => {
  const defs = s.settingDefs();
  assert.ok(defs.length >= 30, "the open registry");
  assert.equal(new Set(defs.map((d) => d.key)).size, defs.length);
  assert.equal(new Set(defs.map((d) => d.env)).size, defs.length);
  for (const d of defs) {
    assert.match(d.key, /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/);
    assert.match(d.env, /^[A-Z][A-Z0-9_]+$/);
    assert.ok(s.SETTING_GROUPS.some((g) => g.id === d.group), `${d.key}: a known group`);
    assert.ok(d.help.length > 10, `${d.key}: says what it does`);
  }
});

test("a key registered twice under another variable is refused", () => {
  assert.throws(() => s.registerSettings([{ ...s.settingDef("plan.workspaces")!, env: "FOLDRUN_SOMETHING_ELSE" }]), /collides/);
});

test("precedence: the row, else the environment, else the default — and a reset falls back", async () => {
  assert.equal(s.settingText("FOLDRUN_PLAN_WORKSPACES"), undefined);
  assert.deepEqual([s.setting("plan.workspaces"), s.effectiveSettings().find((e) => e.def.key === "plan.workspaces")!.source], [null, "default"]);

  process.env.FOLDRUN_PLAN_WORKSPACES = "3";
  assert.equal(s.settingText("FOLDRUN_PLAN_WORKSPACES"), "3", "no row: the variable, as before");
  assert.equal(s.setting("plan.workspaces"), 3);

  s.writeSettingsFile([row("plan.workspaces", 5, 1)]);
  await s.loadSettings();
  assert.equal(s.settingText("FOLDRUN_PLAN_WORKSPACES"), "5", "the row over the variable");
  assert.equal(s.effectiveSettings().find((e) => e.def.key === "plan.workspaces")!.source, "row");

  s.writeSettingsFile([row("plan.workspaces", null, 2)]);
  await s.loadSettings();
  assert.equal(s.settingText("FOLDRUN_PLAN_WORKSPACES"), "3", "a reset (tombstone): the variable again");
  const e = s.effectiveSettings().find((x) => x.def.key === "plan.workspaces")!;
  assert.equal(e.version, 2, "the tombstone's version is what the next write names");
});

test("booleans are spelled as the variable was: 1 and 0", async () => {
  s.writeSettingsFile([row("signup.open", true, 1)]);
  await s.loadSettings();
  assert.equal(s.settingText("FOLDRUN_OPEN_SIGNUP"), "1");
  s.writeSettingsFile([row("signup.open", false, 2)]);
  await s.loadSettings();
  assert.equal(s.settingText("FOLDRUN_OPEN_SIGNUP"), "0");
  process.env.FOLDRUN_OPEN_SIGNUP = "1";
  assert.equal(s.settingText("FOLDRUN_OPEN_SIGNUP"), "0", "the operator closed it, whatever the variable says");
});

test("settingsEnv lays rows over process.env for env-shaped readers, and passes other variables through", async () => {
  s.writeSettingsFile([row("room.run_memory_gib", 22, 1)]);
  await s.loadSettings();
  const env = s.settingsEnv();
  assert.equal(env.FOLDRUN_RUN_MEMORY_GIB, "22");
  process.env.FOLDRUN_SOME_OTHER = "x";
  assert.equal(env.FOLDRUN_SOME_OTHER, "x");
  delete process.env.FOLDRUN_SOME_OTHER;
  const { roomLimits } = await import("../src/pod-room.ts");
  assert.equal(roomLimits().budgetGiB, 22, "the room gate reads the setting");
});

test("a variable no setting owns, or a row for a key nobody registered, changes nothing", async () => {
  s.writeSettingsFile([row("no.such_key", 9, 1)]);
  await s.loadSettings();
  assert.equal(s.settingText("FOLDRUN_DATABASE_URL"), undefined);
  assert.equal(s.effectiveSettings().some((e) => e.def.key === "no.such_key"), false);
});

test("the poll notices a write another pod made, even one numbered lower than the last", async () => {
  s.writeSettingsFile([row("plan.workspaces", 5, 11)]);
  await s.loadSettings();
  // A write that took version 10 but committed after 11: max() would miss
  // it. The file-store poll must pick it up.
  s.writeSettingsFile([row("plan.workspaces", 5, 11), row("plan.concurrency", 2, 10)]);
  await s.pollSettings();
  assert.equal(s.settingText("FOLDRUN_PLAN_CONCURRENCY"), "2");
});

test("a store that will not answer keeps the last snapshot", async () => {
  s.writeSettingsFile([row("plan.workspaces", 7, 1)]);
  await s.loadSettings();
  const file = path.join(process.env.FOLDRUN_DATA!, ".platform-settings.json");
  fs.writeFileSync(file, "{ not json");
  await s.pollSettings();
  assert.equal(s.settingText("FOLDRUN_PLAN_WORKSPACES"), "7");
});

test("values are checked against their key", () => {
  const def = (k: string) => s.settingDef(k)!;
  assert.deepEqual(s.parseSettingValue(def("plan.workspaces"), "4"), { value: 4 });
  assert.ok("error" in s.parseSettingValue(def("plan.workspaces"), 1.5));
  assert.ok("error" in s.parseSettingValue(def("plan.workspaces"), -1));
  assert.ok("error" in s.parseSettingValue(def("signup.open"), "1"), "a boolean is true or false");
  assert.ok("error" in s.parseSettingValue(def("runner.memory"), "lots"));
  assert.deepEqual(s.parseSettingValue(def("runner.memory"), "6Gi"), { value: "6Gi" });
  assert.deepEqual(s.parseSettingValue(def("runner.memory_small"), "0.5Gi"), { value: "0.5Gi" });
  for (const zero of ["0Gi", "0.0g", "00Mi"]) assert.ok("error" in s.parseSettingValue(def("runner.memory_small"), zero), `${zero}: Docker reads 0 as no limit`);
  assert.ok("error" in s.parseSettingValue(def("mail.from"), "x\r\nBcc: a@b.c <a@b.c>"));
  assert.deepEqual(s.parseSettingValue(def("mail.from"), "foldrun <hello@foldrun.io>"), { value: "foldrun <hello@foldrun.io>" });
});

test("the old API paths' sunset is a day on the calendar, or empty", () => {
  const def = s.settingDef("api.legacy_sunset")!;
  assert.deepEqual(s.parseSettingValue(def, "2027-01-19"), { value: "2027-01-19" });
  assert.deepEqual(s.parseSettingValue(def, "2028-02-29"), { value: "2028-02-29" });
  assert.deepEqual(s.parseSettingValue(def, ""), { value: "" });
  for (const bad of ["2027-02-30", "2026-13-01", "19/01/2027", "2027-01-19T00:00:00Z", "soon"]) assert.ok("error" in s.parseSettingValue(def, bad), bad);
  assert.equal(def.default, null, "unset: the aliases answer with no Sunset header");
});

test("the environment is read the way the code reads it", () => {
  const def = (k: string) => s.settingDef(k)!;
  assert.equal(s.parseEnvValue(def("signup.open"), "1"), true);
  assert.equal(s.parseEnvValue(def("signup.open"), "yes"), false, "only 1 is on");
  assert.equal(s.parseEnvValue(def("signup.open"), ""), null);
  assert.equal(s.parseEnvValue(def("plan.workspaces"), "abc"), null);
});

test("cross-key rules: sizes in order, a heavy step fits the namespace and the node", () => {
  let v = s.validateSettingChanges({ "runner.memory": "16Gi" });
  assert.equal(v.ok, false, "default bigger than heavy (8Gi)");
  assert.match(v.errors[0]!.message, /memory must not shrink/);
  v = s.validateSettingChanges({ "room.run_memory_gib": 4 });
  assert.equal(v.ok, false, "a namespace smaller than one heavy step");
  process.env.FOLDRUN_NODE_MAX_MEMORY_GIB = "6";
  v = s.validateSettingChanges({ "runner.memory_heavy": "7Gi" });
  assert.ok(v.errors.some((e) => e.rule === "runner.fits-node"));
  v = s.validateSettingChanges({ "step.max_vcpu": 8, "account.vcpu": 4 });
  assert.ok(v.errors.some((e) => e.rule === "step.within-account"));
  v = s.validateSettingChanges({ "plan.workspaces": 3 });
  assert.deepEqual(v, { ok: true, errors: [], values: { "plan.workspaces": 3 } });
});

test("secrets.mirror: off only while secrets.store is on; the files are stale once it is off", () => {
  let v = s.validateSettingChanges({ "secrets.mirror": false });
  assert.equal(v.ok, false, "mirror off with the store not on");
  assert.equal(v.errors[0]!.rule, "secrets.mirror-needs-store");
  assert.match(v.errors[0]!.message, /vault-fleet\.ts export/);
  v = s.validateSettingChanges({ "secrets.mirror": false, "secrets.store": true });
  assert.equal(v.ok, true, "both in one change: the store is on");
  v = s.validateSettingChanges({ "secrets.store": false }, [row("secrets.store", true, 1), row("secrets.mirror", false, 1)]);
  assert.equal(v.ok, false, "turning the store off while the mirror is off");
  assert.equal(v.errors[0]!.rule, "secrets.mirror-needs-store");
  v = s.validateSettingChanges({ "secrets.mirror": true, "secrets.store": false }, [row("secrets.store", true, 1), row("secrets.mirror", false, 1)]);
  assert.equal(v.ok, true, "mirror back on in the same change: the way back");
  assert.equal(s.settingDef("secrets.mirror")!.default, true);
  assert.equal(s.needsConfirm(s.settingDef("secrets.mirror")!, true, false), true, "turning it off asks for a reason");
  assert.equal(s.needsConfirm(s.settingDef("secrets.mirror")!, false, true), false);
});

test("revisions and the sweep: a switch that needs another is refused while that one is off, and the order on works", () => {
  const rule = (v: ReturnType<typeof s.validateSettingChanges>) => v.errors.map((e) => e.rule);
  // a default install (everything unset) touching neither: nothing to refuse
  assert.equal(s.validateSettingChanges({ "plan.workspaces": 3 }).ok, true);
  assert.equal(s.validateSettingChanges({ "revisions.journal": false, "revisions.read": false, "revisions.mirror": false }).ok, true, "all off is the default");
  // read needs the journal
  let v = s.validateSettingChanges({ "revisions.read": true });
  assert.deepEqual(rule(v), ["revisions.read-needs-journal"]);
  assert.match(v.errors[0]!.message, /revisions\.read needs revisions\.journal/);
  assert.equal(s.validateSettingChanges({ "revisions.read": true, "revisions.journal": true }).ok, true, "both in one change");
  assert.equal(s.validateSettingChanges({ "revisions.journal": false }, [row("revisions.journal", true, 1), row("revisions.read", true, 1)]).ok, false, "journal off under reads");
  // mirror needs journal and read
  assert.deepEqual(rule(s.validateSettingChanges({ "revisions.mirror": true })), ["revisions.mirror-needs-journal-and-read"]);
  assert.deepEqual(rule(s.validateSettingChanges({ "revisions.mirror": true }, [row("revisions.journal", true, 1)])), ["revisions.mirror-needs-journal-and-read"], "read still off");
  assert.equal(s.validateSettingChanges({ "revisions.mirror": true }, [row("revisions.journal", true, 1), row("revisions.read", true, 1)]).ok, true);
  assert.equal(s.validateSettingChanges({ "revisions.read": false }, [row("revisions.journal", true, 1), row("revisions.read", true, 1), row("revisions.mirror", true, 1)]).ok, false, "read off under the mirror");
  // the order journal -> read -> mirror, one change at a time, every step valid
  const rows = [] as ReturnType<typeof row>[];
  for (const k of ["revisions.journal", "revisions.read", "revisions.mirror"]) {
    assert.equal(s.validateSettingChanges({ [k]: true }, rows).ok, true, `${k} on in order`);
    rows.push(row(k, true, 1));
  }
  // turning them off in the reverse order is valid too
  for (const k of ["revisions.mirror", "revisions.read", "revisions.journal"]) {
    assert.equal(s.validateSettingChanges({ [k]: false }, rows).ok, true, `${k} off in reverse order`);
    rows.splice(rows.findIndex((r) => r.key === k), 1);
  }
  // the real run: dry run off only once the sweep is on
  v = s.validateSettingChanges({ "blobs.sweep_dry_run": false });
  assert.deepEqual(rule(v), ["blobs.sweep-dry-run-needs-sweep"]);
  assert.equal(s.validateSettingChanges({ "blobs.sweep_dry_run": false }, [row("blobs.sweep", true, 1)]).ok, true);
  assert.equal(s.validateSettingChanges({ "blobs.sweep_dry_run": false, "blobs.sweep": true }).ok, true);
  assert.equal(s.validateSettingChanges({ "blobs.sweep": false }, [row("blobs.sweep", true, 1), row("blobs.sweep_dry_run", false, 1)]).ok, false, "sweep off while dry run is off");
  assert.equal(s.validateSettingChanges({ "blobs.sweep": true }).ok, true, "sweep on, dry run still on");
  // the staging set, all on
  const staging = ["revisions.journal", "revisions.read", "revisions.mirror", "blobs.sweep", "blobs.sweep_dry_run", "secrets.store", "secrets.mirror"];
  const all = Object.fromEntries(staging.map((k) => [k, k === "blobs.sweep_dry_run" ? false : true]));
  assert.equal(s.validateSettingChanges(all).ok, true, "everything on, dry run off");
});

test("no shared volume: a storage switch may be turned on, never off or reset to off (Kousha's review)", () => {
  const was = { local: process.env.FOLDRUN_DATA_LOCAL, fleet: process.env.FOLDRUN_FLEET_DATA_LOCAL };
  try {
    delete process.env.FOLDRUN_DATA_LOCAL;
    delete process.env.FOLDRUN_FLEET_DATA_LOCAL;
    assert.equal(s.validateSettingChanges({ "revisions.mirror": false }).ok, true, "a shared volume: as before");
    assert.deepEqual(s.localDiskGaps(() => false), [], "nothing to say off a local disk");
    for (const env of ["FOLDRUN_DATA_LOCAL", "FOLDRUN_FLEET_DATA_LOCAL"]) {
      process.env[env] = "1";
      for (const k of s.NO_VOLUME_SWITCHES) {
        const off = s.validateSettingChanges({ [k]: false });
        assert.equal(off.ok, false, `${env}: ${k} off`);
        assert.equal(off.errors[0]!.rule, `no-volume.${k}`);
        assert.equal(s.validateSettingChanges({ [k]: null }).ok, false, `${env}: ${k} reset to its default (off)`);
        // one switch on while the others are still off: allowed
        const on = s.validateSettingChanges({ [k]: true });
        assert.ok(!on.errors.some((e) => e.rule?.startsWith("no-volume.")), `${env}: ${k} on`);
      }
      delete process.env[env];
    }
    process.env.FOLDRUN_DATA_LOCAL = "1";
    const all = new Set<string>(s.NO_VOLUME_SWITCHES);
    assert.deepEqual(s.localDiskGaps((k) => (k === "runs.calls_store" ? false : all.has(k))), ["runs.calls_store"]);
    assert.deepEqual(s.localDiskGaps(() => true), []);
  } finally {
    for (const [env, v] of [["FOLDRUN_DATA_LOCAL", was.local], ["FOLDRUN_FLEET_DATA_LOCAL", was.fleet]] as const) {
      if (v === undefined) delete process.env[env];
      else process.env[env] = v;
    }
  }
});

test("a reset is validated as what it falls back to", () => {
  process.env.FOLDRUN_RUNNER_MEMORY = "16Gi";
  const v = s.validateSettingChanges({ "runner.memory": null }, [row("runner.memory", "2Gi", 1)]);
  assert.equal(v.values["runner.memory"], "16Gi");
  assert.equal(v.ok, false, "falling back to a variable that breaks a rule is refused like a change");
});

test("which changes want a typed reason", () => {
  const def = (k: string) => s.settingDef(k)!;
  assert.equal(s.needsConfirm(def("signup.open"), false, true), true, "opening sign-up");
  assert.equal(s.needsConfirm(def("signup.open"), true, false), false, "closing it");
  assert.equal(s.needsConfirm(def("runs.retention_days"), null, 30), true, "kept for ever → 30 days is lower");
  assert.equal(s.needsConfirm(def("runs.retention_days"), 30, 90), false);
  assert.equal(s.needsConfirm(def("runs.retention_days"), 90, 0), false, "0 is kept for ever");
  assert.equal(s.needsConfirm(def("plan.workspaces"), 1, 9), false);
});

test("platform key, hosted: fail-closed — the lever, else named accounts only; refusal wins; a stale grant lapses", () => {
  const env = { FOLDRUN_PLATFORM_KEY_ACCOUNTS: "ops,smoke" };
  assert.equal(s.platformKeyAllowedFor("anyone", true, {}), false, "unset is nobody, hosted");
  assert.equal(s.platformKeyAllowedFor("anyone", true, { FOLDRUN_PLATFORM_KEY_ACCOUNTS: "*" }), false, "* is nobody, hosted");
  assert.equal(s.platformKeyAllowedFor("ops", true, env), true, "named, for the release the variable is still stated");
  s.setPlatformKeyAccountsForTest(["acme"], ["ops"]);
  assert.equal(s.platformKeyAllowedFor("acme", true, {}), true, "granted by the lever");
  assert.equal(s.platformKeyAllowedFor("other", true, {}), false);
  assert.equal(s.platformKeyAllowedFor("ops", true, env), false, "a refusal beats the legacy list");
  s.ageSnapshotForTest(s.PLATFORM_KEY_MAX_AGE_MS + 1000);
  assert.equal(s.platformKeyAllowedFor("acme", true, {}), false, "a grant the store has not confirmed lately lapses");
  assert.equal(s.platformKeyAllowedFor("ops", true, env), false, "a refusal does not lapse with an outage");
});

test("platform key, self-hosted: the variable as it always was", () => {
  assert.equal(s.platformKeyAllowedFor("anyone", false, {}), true);
  assert.equal(s.platformKeyAllowedFor("anyone", false, { FOLDRUN_PLATFORM_KEY_ACCOUNTS: "*" }), true);
  assert.equal(s.platformKeyAllowedFor("b", false, { FOLDRUN_PLATFORM_KEY_ACCOUNTS: "a" }), false);
});

test("every open key's variable is read through the settings, not process.env, in the code", () => {
  // The fallback is settings.ts's to do: a call site still reading
  // process.env.X would ignore the operator's row.
  const roots = ["../src", "../../foldrun-core/src", "../../foldrun-web/server", "../../foldrun-web/app"].map((r) => path.join(import.meta.dirname, r));
  const files: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name) && !p.endsWith("settings.ts")) files.push(p);
    }
  };
  roots.forEach(walk);
  const offenders: string[] = [];
  for (const d of s.OPEN_SETTINGS) {
    const re = new RegExp(`process\\.env(\\.${d.env}\\b|\\[["'\`]${d.env}["'\`]\\])`);
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*)/.test(l)).join("\n");
      if (re.test(src)) offenders.push(`${path.relative(path.join(import.meta.dirname, "../.."), f)}: ${d.env}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("foldrun-infra's list of setting variables is the registry's (when infra is beside this repo)", async (t) => {
  const list = path.join(import.meta.dirname, "../../foldrun-infra/dev/ci/settings-env.txt");
  if (!fs.existsSync(list)) return t.skip("no ../foldrun-infra/dev/ci/settings-env.txt here");
  const hosted = fs.existsSync(path.join(import.meta.dirname, "../src/settings-hosted.ts"));
  // Hosted pricing loads both the price settings and the plan-limit settings.
  if (hosted) await import("../src/pricing.ts" as string);
  const listed = new Set(fs.readFileSync(list, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")));
  const registered = new Set(s.settingDefs().map((d) => d.env));
  const envBacked = s.settingDefs().filter(d => !d.consoleOnly).map(d => d.env);
  assert.deepEqual(envBacked.filter(e => !listed.has(e)), [], "a setting whose variable infra does not know");
  if (hosted) {
    const extra = [...listed].filter((e) => !registered.has(e) && e !== "FOLDRUN_PLATFORM_KEY_ACCOUNTS" && e !== "FOLDRUN_SETTINGS_SEED");
    assert.deepEqual(extra, [], "a listed variable no setting reads");
  }
});

test("the poll is every tick without LISTEN and a safety net with it (FOL-476)", () => {
  const ticks = (listening: boolean) => Array.from({ length: 90 }, (_, i) => i + 1).filter((t) => s.pollDue(listening, t));
  assert.equal(ticks(false).length, 90, "without LISTEN, as before: every 10 s");
  assert.equal(s.RECONCILE_EVERY_TICKS, 4, "a third of the 2-minute lease at 10 s ticks");
  assert.deepEqual(ticks(true), Array.from({ length: 22 }, (_, i) => (i + 1) * 4), "with LISTEN, one look in 4 ticks: every 40 s");
});

test("the slowest poll confirms the snapshot well before it goes stale", () => {
  // A snapshot older than PLATFORM_KEY_MAX_AGE_MS refuses foldrun's models to
  // everyone; the poll is what keeps it fresh, with or without LISTEN.
  assert.ok(s.RECONCILE_EVERY_TICKS * s.SETTINGS_POLL_MS * 3 <= s.PLATFORM_KEY_MAX_AGE_MS, "three renewals fit inside the lease");
});

test("a grant holds through the longest gap between polls, and ends past the age limit", () => {
  // platformKeyAllowedFor applies the age gate with no database, so this is
  // the real boundary (supplyStanding skips it when the database is off).
  const env = { FOLDRUN_PLATFORM_KEY_ACCOUNTS: "" } as NodeJS.ProcessEnv;
  s.setPlatformKeyAccountsForTest(["acme"]);
  s.ageSnapshotForTest(s.RECONCILE_EVERY_TICKS * s.SETTINGS_POLL_MS + 5_000);
  assert.equal(s.platformKeyAllowedFor("acme", true, env), true, "one poll late plus a slow query: still granted");
  s.ageSnapshotForTest(s.PLATFORM_KEY_MAX_AGE_MS - 1_000);
  assert.equal(s.platformKeyAllowedFor("acme", true, env), true, "just inside the limit: granted");
  s.ageSnapshotForTest(s.PLATFORM_KEY_MAX_AGE_MS + 1);
  assert.equal(s.platformKeyAllowedFor("acme", true, env), false, "past the limit: nothing granted");
});

test("a provider's tier map takes a Claude family's own id; foldrun code's tiers do not (FOL-753)", () => {
  assert.equal(s.validateSettingChanges({ "models.supply.anthropic.tiers": "fast=claude-haiku-5-5,default=claude-sonnet-5-5,max=claude-opus-5-5,fable=claude-fable-5-2" }).ok, true);
  assert.equal(s.validateSettingChanges({ "models.supply.anthropic.tiers": "max=claude-opus-5-5,huge=x" }).ok, false, "only tier words and family names");
  assert.equal(s.validateSettingChanges({ "models.code.tiers": "fable=claude-fable-5-2" }).ok, false, "code tiers stay fast/default/max");
});

test("a wall-clock correction cannot revive an expired grant", (t) => {
  s.setPlatformKeyAccountsForTest(["acme"]);
  s.ageSnapshotForTest(s.PLATFORM_KEY_MAX_AGE_MS + 1000);
  t.mock.method(Date, "now", () => 0);
  assert.equal(s.platformKeyAllowedFor("acme", true, {}), false);
});

test("browse memory uses the runner quantity, node and namespace checks", () => {
  const def = s.settingDef("runner.memory_browse")!;
  assert.equal(def.default, "2Gi");
  assert.equal(def.env, "FOLDRUN_RUNNER_MEMORY_BROWSE");
  assert.deepEqual(s.parseSettingValue(def, "3072Mi"), { value: "3072Mi" });
  for (const invalid of ["0Gi", "3", "lots"]) assert.ok("error" in s.parseSettingValue(def, invalid));
  assert.equal(s.validateSettingChanges({ "room.run_memory_gib": 10, "runner.memory_browse": "12Gi" }).ok, false);
  process.env.FOLDRUN_NODE_MAX_MEMORY_GIB = "10";
  assert.ok(s.validateSettingChanges({ "runner.memory_browse": "12Gi" }).errors.some(e => e.rule === "runner.fits-node"));
});

test("organization calls open at once: 24 by default, blank and zero switch it off", () => {
  const key = "gateway.org_concurrency";
  assert.equal(s.setting(key), 24);
  for (const value of ["", 0]) assert.equal(s.validateSettingChanges({ [key]: value }).values[key], 0);
  assert.equal(s.validateSettingChanges({ [key]: null }).values[key], 24);
  for (const value of [-1, 1.5]) assert.equal(s.validateSettingChanges({ [key]: value }).ok, false);
});

test("organization RPM distinguishes blank and zero from reset", () => {
  const key = "gateway.org_rpm";
  assert.equal(s.setting(key), 120);
  for (const value of ["", " ", 0]) assert.equal(s.validateSettingChanges({ [key]: value }).values[key], 0);
  assert.equal(s.validateSettingChanges({ [key]: null }).values[key], 120);
  for (const value of [-1, 1.5]) assert.equal(s.validateSettingChanges({ [key]: value }).ok, false);
});
