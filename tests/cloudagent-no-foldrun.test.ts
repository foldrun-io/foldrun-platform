// Nothing a CloudAgent team is sent says foldrun (owner, 6 Dec 2026: "peole
// in dash, admin. doc. all shouldnt not see foldrun or any thing related to
// that"; foldrun-infra docs/cloudagent-koder-plan.md §4). The brand's words
// and hosts come from brandFacts (console settings, never written in code);
// foldrun's own answer is exactly what it was.
//
//   node --test tests/cloudagent-no-foldrun.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-ca-mail-"));
delete process.env.FOLDRUN_DATABASE_URL;
const CA = {
  FOLDRUN_CLOUDAGENT_HOSTS: "dash.cloudagent.example",
  FOLDRUN_CLOUDAGENT_PUBLIC_URL: "https://dash.cloudagent.example",
  FOLDRUN_CLOUDAGENT_API_URL: "https://api.cloudagent.example",
  FOLDRUN_CLOUDAGENT_SITE_URL: "https://cloudagent.example",
  FOLDRUN_CLOUDAGENT_DOCS_URL: "https://docs.cloudagent.example",
  FOLDRUN_CLOUDAGENT_SUPPORT_URL: "https://cloudagent.example/contact",
  FOLDRUN_CLOUDAGENT_STATUS_URL: "https://cloudagent.example/status",
  FOLDRUN_CLOUDAGENT_EMAIL_FROM: "CloudAgent <hi@mail.cloudagent.example>",
};
Object.assign(process.env, CA);
process.env.FOLDRUN_RESEND_API_KEY = "re_install";

const tb = await import("../src/team-brand.ts");
const { switchedOffMail } = await import("../src/webhook-deliveries.ts");

/** Every "foldrun" a person could read, case-insensitive. */
const leaks = (s: string) => [...s.matchAll(/.{0,30}foldrun.{0,30}/gi)].map((m) => m[0]);

test("brandFacts: CloudAgent's words and hosts are its own; foldrun's as they were", () => {
  const ca = tb.brandFacts("cloudagent");
  assert.deepEqual(leaks(JSON.stringify(ca)), []);
  assert.equal(ca.cli, "cloudagent");
  assert.equal(ca.coder, "cloudagent");
  assert.equal(ca.env, "CLOUDAGENT");
  assert.equal(ca.api, "https://api.cloudagent.example");
  assert.equal(ca.install, "curl -fsSL https://cloudagent.example/install.sh | bash");
  assert.equal(ca.support, "https://cloudagent.example/contact");
  const f = tb.brandFacts("foldrun");
  assert.equal(f.cli, "foldrun");
  assert.equal(f.coder, "foldrun code");
  assert.equal(f.support, "hello@foldrun.io");
  assert.equal(f.install, "npm i -g foldrun");
});

test("brandFacts: a CloudAgent setting left empty keeps what was said before, and links no status page", () => {
  const was = { ...process.env };
  for (const k of ["FOLDRUN_CLOUDAGENT_API_URL", "FOLDRUN_CLOUDAGENT_SITE_URL", "FOLDRUN_CLOUDAGENT_SUPPORT_URL", "FOLDRUN_CLOUDAGENT_STATUS_URL", "FOLDRUN_CLOUDAGENT_DOCS_URL"]) delete process.env[k];
  try {
    const ca = tb.brandFacts("cloudagent");
    assert.equal(ca.api, null);
    assert.equal(ca.support, "hello@foldrun.io");
    assert.equal(ca.install, "npm i -g foldrun");
    assert.equal(ca.status, null);
    assert.equal(ca.docs, null);
    assert.equal(ca.cli, "cloudagent", "the CLI's word is the plan's, never a setting");
  } finally {
    Object.assign(process.env, was);
  }
});

test("a CloudAgent team's mail face: CloudAgent's sender, its address, cloudagent", async () => {
  await tb.setNewTeamBrand("pars", "cloudagent");
  const face = await tb.teamMailFace("pars");
  assert.ok(face);
  assert.equal(face.origin, "https://dash.cloudagent.example");
  assert.equal(face.cli, "cloudagent");
  assert.deepEqual(face.sender({ key: "re_install", from: "foldrun <hello@foldrun.io>" }), { key: "re_install", from: "CloudAgent <hi@mail.cloudagent.example>" });
  assert.equal(await tb.teamMailFace("acme"), null, "a foldrun team's mail is core's as always");
});

test("the webhook switched-off mails: nothing of foldrun for a CloudAgent team", () => {
  const common = { workspace: "desk", description: "crm", origin: "https://hooks.example", shown: "https://hooks.example/…", reason: "every delivery failed for 3 days running", base: "https://dash.cloudagent.example" };
  for (const subId of ["sub_1", null]) {
    const m = switchedOffMail({ brand: "cloudagent", subId, ...common });
    assert.deepEqual(leaks(m.subject + m.text), [], `${subId ?? "notify"}: ${m.text}`);
    assert.match(m.text, /^  cloudagent /m);
    const f = switchedOffMail({ brand: "foldrun", subId, ...common, base: "https://dash.foldrun.io" });
    assert.match(f.text, /`foldrun /, "foldrun's mail still names its own CLI");
  }
});

test("the dashboard assistant on a CloudAgent team calls itself CloudAgent and its CLI cloudagent", async () => {
  const { assistantSystem } = await import("../src/assistant/engine.ts");
  const f = assistantSystem("desk");
  const c = assistantSystem("desk", "cloudagent");
  assert.match(f, /^You are the foldrun assistant/, "foldrun's prompt as it was");
  assert.equal(f, assistantSystem("desk", "foldrun"));
  assert.match(c, /^You are the CloudAgent assistant, inside the CloudAgent dashboard/);
  assert.match(c, /`cloudagent`/);
  // foldrun appears only where the prompt tells the model what the docs call it.
  // The docs outline is read_doc's lookup keys, kept as written: only the fixed prose is branded.
  const outside = c.replace(/# The docs: every page and its sections[\s\S]*$/, "");
  assert.doesNotMatch(outside, /foldrun/i);
});

test("an environment address is held to the console's check: no query, space or shell character (Codex)", () => {
  const was = process.env.FOLDRUN_CLOUDAGENT_SITE_URL;
  try {
    for (const bad of ["https://cloudagent.example/?x=1", "https://cloudagent.example/a b", "https://cloudagent.example/$(id)", "https://cloudagent.example/#f", "http://cloudagent.example", "https://api.123"]) {
      process.env.FOLDRUN_CLOUDAGENT_SITE_URL = bad;
      assert.equal(tb.brandFacts("cloudagent").site, null, bad);
      assert.doesNotMatch(tb.brandFacts("cloudagent").install, /cloudagent\.example/, bad);
    }
  } finally {
    process.env.FOLDRUN_CLOUDAGENT_SITE_URL = was;
  }
});

test("the assistant: the page's brand wins; names and doc headings put in as they are; findings and headings branded (Codex)", async () => {
  const { assistantSystem, brandText } = await import("../src/assistant/engine.ts");
  const c = assistantSystem("foldrun-demo", "cloudagent");
  assert.match(c, /project "foldrun-demo"/, "the workspace's own name is kept");
  assert.equal(brandText("name it in secrets: (Settings → Secrets, or foldrun secrets set)", "cloudagent"), "name it in secrets: (Settings → Secrets, or cloudagent secrets set)");
  assert.equal(brandText("appears nowhere in the foldrun docs — foldrun does not read it", "cloudagent"), "appears nowhere in the CloudAgent docs — CloudAgent does not read it");
  assert.equal(brandText("foldrun's models", "foldrun"), "foldrun's models");
  assert.equal(brandText("run: foldrun-helper.ts is missing; see foldrun.io and @foldrun/core", "cloudagent"), "run: foldrun-helper.ts is missing; see foldrun.io and @foldrun/core");
  assert.equal(brandText("In `foldrun code`, on this computer", "cloudagent"), "In `cloudagent`, on this computer");
  assert.equal(brandText("what foldrun reads.", "cloudagent"), "what CloudAgent reads.");
  assert.equal(brandText("no active foldrun subscription (or `foldrun billing plan pro`)", "cloudagent"), "no active CloudAgent subscription (or `cloudagent billing plan pro`)");
  assert.equal(brandText("foldrun notify test", "cloudagent"), "cloudagent notify test");
  assert.equal(brandText("foldrun status · foldrun pull", "cloudagent"), "cloudagent status · cloudagent pull");
});

test("cited headings on CloudAgent drop foldrun's hosts; the check's own sentences are branded, file values kept (Codex r3)", async () => {
  const { brandHeading, checkProposals } = await import("../src/assistant/engine.ts");
  assert.equal(brandHeading("Paying in Toman (foldrun.ir)", "cloudagent"), "Paying in Toman");
  assert.equal(brandHeading("Paying in Toman (foldrun.ir)", "foldrun"), "Paying in Toman (foldrun.ir)");
  // A docs set that documents `name:` only, so the unknown-field finding is made.
  const { registerDocsSource } = await import("../src/assistant/docs.ts");
  registerDocsSource(() => ({ "agents.md": "# Agents\n\n`name: researcher` names the agent.\n" }));
  const issues = checkProposals("catest", "desk", [{ path: "agents/foldrun/agent.md", content: "---\nname: foldrun\nfoldrun_only_key: 1\n---\nkey sk-ant-api03-" + "a".repeat(90) + "\n" }], "cloudagent");
  const text = issues.map((i) => `${i.where} ${i.message}`).join("\n");
  assert.match(text, /agents\/foldrun\/agent\.md/, "the file's own path as it is");
  assert.match(text, /cloudagent secrets set/);
  assert.match(text, /`foldrun_only_key:` appears nowhere in the CloudAgent docs — CloudAgent does not read it/, "the key as written, the sentence branded");
  registerDocsSource(null);
  assert.doesNotMatch(text.replace(/agents\/foldrun\/agent\.md/g, "").replace(/foldrun_only_key/g, ""), /\bfoldrun secrets|the foldrun docs|foldrun does not/);
});

test("the switched-off webhook mail's face is the brand already read (Codex r3)", () => {
  assert.equal(tb.mailFaceOf("foldrun"), null);
  const f = tb.mailFaceOf("cloudagent");
  assert.equal(f?.cli, "cloudagent");
  assert.equal(f?.origin, "https://dash.cloudagent.example");
});

test("the console refuses a brand address the runtime could not use (Codex r6)", async () => {
  const { BRAND_URL } = await import("../src/settings.ts");
  assert.equal(BRAND_URL.test("https://api.123"), false);
  assert.equal(BRAND_URL.test("https://dash-ir.foldrun.dev"), true);
  assert.equal(BRAND_URL.test("https://cloudagent.ir/contact"), true);
  assert.equal(BRAND_URL.test(""), true, "empty clears it");
});
