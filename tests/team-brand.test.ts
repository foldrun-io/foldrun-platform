// Each team's home brand (CloudAgent plan, owner LOCK 4 Dec 2026): no record
// is foldrun, which every team made before is; only CloudAgent is written,
// once; a deleted team's record goes. File mode here, Postgres when
// FOLDRUN_TEST_DATABASE_URL is set:
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/team-brand.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-team-brand-"));
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_EMAIL_FROM;
delete process.env.FOLDRUN_CLOUDAGENT_EMAIL_FROM;

const tb = await import("../src/team-brand.ts");
const file = path.join(process.env.FOLDRUN_DATA, ".team-brands.json");

test("file mode: no record is foldrun, and a foldrun team writes nothing", async () => {
  assert.equal(await tb.teamBrand("acme"), "foldrun");
  await tb.setNewTeamBrand("acme", "foldrun");
  assert.equal(fs.existsSync(file), false, "a foldrun team leaves no trace");
  await tb.setNewTeamBrand("pars", "cloudagent");
  assert.equal(await tb.teamBrand("pars"), "cloudagent");
  assert.equal(await tb.teamBrand("acme"), "foldrun");
  assert.equal(await tb.teamBrand("constructor"), "foldrun", "a name Object.prototype holds is not a record");
  await tb.setNewTeamBrand("constructor", "cloudagent");
  assert.equal(await tb.teamBrand("constructor"), "cloudagent");
  await assert.rejects(tb.setNewTeamBrand("x", "other" as never), /not a brand/);
  await tb.setNewTeamBrand("pars", "foldrun");
  assert.equal(await tb.teamBrand("pars"), "foldrun", "a new team of that name replaces a leftover record");
  await tb.setNewTeamBrand("pars", "cloudagent");
  await tb.deleteTeamBrand("pars");
  assert.equal(await tb.teamBrand("pars"), "foldrun", "a deleted team's record goes with it");
  await tb.deleteTeamBrand("constructor");
});

test("file mode: an unreadable record is an error, never a guess of foldrun", async () => {
  fs.writeFileSync(file, "{not json");
  await assert.rejects(tb.teamBrand("pars"));
  fs.writeFileSync(file, "[]");
  await assert.rejects(tb.teamBrand("pars"), /not a map/);
  fs.rmSync(file);
});

test("the sender: foldrun's as always; CloudAgent's setting, else foldrun's address named CloudAgent", () => {
  assert.equal(tb.senderFor("foldrun"), "foldrun <hello@foldrun.io>");
  assert.equal(tb.senderFor("cloudagent"), "CloudAgent <hello@foldrun.io>");
  process.env.FOLDRUN_EMAIL_FROM = "notices@mail.example";
  assert.equal(tb.senderFor("cloudagent"), "CloudAgent <notices@mail.example>", "a bare address too");
  process.env.FOLDRUN_CLOUDAGENT_EMAIL_FROM = "CloudAgent <hello@cloudagent.example>";
  assert.equal(tb.senderFor("cloudagent"), "CloudAgent <hello@cloudagent.example>");
  assert.equal(tb.senderFor("foldrun"), "notices@mail.example");
  delete process.env.FOLDRUN_EMAIL_FROM;
  delete process.env.FOLDRUN_CLOUDAGENT_EMAIL_FROM;
});

test("brandedMail: the install's sender takes the brand; an account's own sender is the account's", () => {
  const was = process.env.FOLDRUN_RESEND_API_KEY;
  process.env.FOLDRUN_RESEND_API_KEY = "re_x";
  const install = { key: "re_x", from: "foldrun <hello@foldrun.io>" };
  const own = { key: "re_own", from: "Acme <ops@acme.example>" };
  // A team's own key sending from the install's address keeps it: the brand's sender may not be on that account.
  const ownKeySameFrom = { key: "re_own", from: "foldrun <hello@foldrun.io>" };
  assert.equal(tb.brandedMail(ownKeySameFrom, "cloudagent"), ownKeySameFrom);
  assert.equal(tb.brandedMail(install, "foldrun"), install);
  assert.deepEqual(tb.brandedMail(install, "cloudagent"), { key: "re_x", from: "CloudAgent <hello@foldrun.io>" });
  assert.equal(tb.brandedMail(own, "cloudagent"), own);
  assert.equal(tb.brandedMail(null, "cloudagent"), null);
  if (was === undefined) delete process.env.FOLDRUN_RESEND_API_KEY;
  else process.env.FOLDRUN_RESEND_API_KEY = was;
});

test("CloudAgent's own mail account: its key and its sender together, else the install's as before", () => {
  const saved = ["FOLDRUN_RESEND_API_KEY", "FOLDRUN_CLOUDAGENT_RESEND_API_KEY", "FOLDRUN_CLOUDAGENT_EMAIL_FROM", "FOLDRUN_EMAIL_FROM"].map((k) => [k, process.env[k]] as const);
  try {
    delete process.env.FOLDRUN_EMAIL_FROM;
    process.env.FOLDRUN_RESEND_API_KEY = "re_x";
    const install = { key: "re_x", from: "foldrun <hello@foldrun.io>" };
    const own = { key: "re_own", from: "Acme <ops@acme.example>" };

    // The key alone (no CloudAgent sender): today's behaviour exactly.
    process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY = "re_ca";
    delete process.env.FOLDRUN_CLOUDAGENT_EMAIL_FROM;
    assert.deepEqual(tb.brandedMail(install, "cloudagent"), { key: "re_x", from: "CloudAgent <hello@foldrun.io>" });
    assert.deepEqual(tb.installMailFor("cloudagent"), { key: "re_x", from: "CloudAgent <hello@foldrun.io>" });

    // The sender alone (no CloudAgent key): the install's key with CloudAgent's sender, as before.
    delete process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY;
    process.env.FOLDRUN_CLOUDAGENT_EMAIL_FROM = "CloudAgent <hello@cloudagent.example>";
    assert.deepEqual(tb.brandedMail(install, "cloudagent"), { key: "re_x", from: "CloudAgent <hello@cloudagent.example>" });
    assert.deepEqual(tb.installMailFor("cloudagent"), { key: "re_x", from: "CloudAgent <hello@cloudagent.example>" });

    // Both: CloudAgent's own account sends, from its own address.
    process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY = " re_ca ";
    assert.deepEqual(tb.brandedMail(install, "cloudagent"), { key: "re_ca", from: "CloudAgent <hello@cloudagent.example>" });
    assert.deepEqual(tb.installMailFor("cloudagent"), { key: "re_ca", from: "CloudAgent <hello@cloudagent.example>" });
    // foldrun's mail never takes CloudAgent's key, and a team's own sender stays the team's.
    assert.equal(tb.brandedMail(install, "foldrun"), install);
    assert.deepEqual(tb.installMailFor("foldrun"), install);
    assert.equal(tb.brandedMail(own, "cloudagent"), own);

    // An install with no key of its own still sends CloudAgent's through CloudAgent's, and foldrun's not at all.
    delete process.env.FOLDRUN_RESEND_API_KEY;
    assert.deepEqual(tb.installMailFor("cloudagent"), { key: "re_ca", from: "CloudAgent <hello@cloudagent.example>" });
    assert.equal(tb.installMailFor("foldrun"), null);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("Postgres: the table answers the same, and the migration made it", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
  try {
    const { migrate } = await import("../src/db.ts");
    await migrate();
    const t = `brand-${Date.now()}`;
    assert.equal(await tb.teamBrand(t), "foldrun");
    await tb.setNewTeamBrand(t, "foldrun");
    await tb.setNewTeamBrand(t, "cloudagent");
    await tb.setNewTeamBrand(t, "cloudagent");
    assert.equal(await tb.teamBrand(t), "cloudagent");
    await tb.setNewTeamBrand(t, "foldrun");
    assert.equal(await tb.teamBrand(t), "foldrun", "a leftover is cleared for a new foldrun team");
    await tb.setNewTeamBrand(t, "cloudagent");
    await tb.deleteTeamBrand(t);
    assert.equal(await tb.teamBrand(t), "foldrun");
    // A move from files to Postgres takes the file's records along, once, never over a row.
    await tb.setNewTeamBrand(`${t}-h`, "cloudagent");
    fs.writeFileSync(file, JSON.stringify({ [`${t}-f`]: "cloudagent", [`${t}-g`]: "foldrun", [`${t}-h`]: "cloudagent" }));
    const { ormRequired } = await import("../src/db.ts");
    assert.equal(await tb.importTeamBrandsFile(ormRequired()), 2, "the file's two CloudAgent records (one already a row, kept)");
    assert.equal(await tb.teamBrand(`${t}-f`), "cloudagent");
    assert.equal(await tb.teamBrand(`${t}-g`), "foldrun");
    assert.ok(fs.existsSync(file), "the file is left as it is");
    fs.writeFileSync(file, "{not json");
    await assert.rejects(tb.importTeamBrandsFile(ormRequired()), "an unreadable file fails the import, as an unreadable users.json does");
    fs.rmSync(file);
  } finally {
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});

test("CloudAgent's public address, for links made outside a request: only on one of its listed hosts", () => {
  delete process.env.FOLDRUN_CLOUDAGENT_HOSTS;
  process.env.FOLDRUN_CLOUDAGENT_PUBLIC_URL = "https://dash.cloudagent.test/";
  assert.equal(tb.cloudagentPublicUrl(), null, "no CloudAgent hosts: none");
  process.env.FOLDRUN_CLOUDAGENT_HOSTS = "dash.cloudagent.test";
  assert.equal(tb.cloudagentPublicUrl(), "https://dash.cloudagent.test");
  process.env.FOLDRUN_CLOUDAGENT_PUBLIC_URL = "https://other.test";
  assert.equal(tb.cloudagentPublicUrl(), null);
  delete process.env.FOLDRUN_CLOUDAGENT_HOSTS;
  delete process.env.FOLDRUN_CLOUDAGENT_PUBLIC_URL;
});
