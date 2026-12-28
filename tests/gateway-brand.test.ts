// The gateway's own words follow the Host (CloudAgent runbook step 0, 7 Dec
// 2026; foldrun-infra docs/cloudagent-koder-plan.md): api.cloudagent.ir sends
// /v1/messages, /v1/models and the other model routes to this door, so a
// refusal a CloudAgent customer reads (a bad key, the supply busy, a plan)
// names CloudAgent and `cloudagent`, never foldrun. On every other host the answer
// is byte-for-byte what it was. Protocol names a program sends or reads stay
// (x-foldrun-customer, error.foldrun, FOLDRUN_*).
//
//   node --test tests/gateway-brand.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gw-brand-"));
delete process.env.FOLDRUN_DATABASE_URL;
process.env.FOLDRUN_CLOUDAGENT_HOSTS = "dash.cloudagent.example, api.cloudagent.example";
process.env.FOLDRUN_CLOUDAGENT_DOCS_URL = "https://docs.cloudagent.example";
process.env.FOLDRUN_CLOUDAGENT_SITE_URL = "https://cloudagent.example";

const door = await import("../src/gateway-door.ts");
const cat = await import("../src/error-catalog.ts");
const words = await import("../src/brand-words.ts");

/** node:http, because fetch cannot set Host (foldrun-infra lessons, 6 Dec 2026). */
function ask(port: number, host: string, p: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method: init.method ?? "GET", headers: { host, ...(init.body ? { "content-type": "application/json" } : {}), ...init.headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
    });
    r.on("error", reject);
    r.end(init.body);
  });
}

/** foldrun as a word a person reads: not inside a protocol name. */
const SAYS_FOLDRUN = /(?<![\w.\-/@$"])foldrun(?![\w\-/@"]|\.\w)/i;

test("sayInBrand: CloudAgent's name and its CLI's commands; protocol names, other hosts' text and foldrun's brand untouched", () => {
  const ca = (t: string) => words.sayInBrand(t, "cloudagent");
  assert.equal(ca("send your foldrun gateway key as x-api-key"), "send your CloudAgent gateway key as x-api-key");
  assert.equal(ca("Sign in again (run `foldrun login`): API key revoked"), "Sign in again (run `cloudagent login`): API key revoked");
  assert.equal(ca("make one with it (`foldrun login`, or `foldrun keys create <label> --model-access --daily <usd>`)"), "make one with it (`cloudagent login`, or `cloudagent keys create <label> --model-access --daily <usd>`)");
  assert.equal(ca("a model from another provider may work (foldrun account model prices, or GET /v1/organization/model)"), "a model from another provider may work (cloudagent account model prices, or GET /v1/organization/model)");
  assert.equal(ca("foldrun's Claude models are at their limit for now"), "CloudAgent's Claude models are at their limit for now");
  assert.equal(ca("this key runs on a foldrun subscription"), "this key runs on a CloudAgent subscription");
  assert.equal(ca("Foldrun says no."), "CloudAgent says no.");
  assert.equal(ca("ends with foldrun."), "ends with CloudAgent.");
  assert.equal(ca("in foldrun code, or `foldrun code`"), "in cloudagent, or `cloudagent`");
  assert.equal(ca("update foldrun (npm i -g foldrun@latest)"), "update cloudagent (curl -fsSL https://cloudagent.example/install.sh | bash)");
  assert.equal(ca("read them at https://docs.foldrun.io/api#errors"), "read them at https://docs.cloudagent.example/api#errors");
  assert.equal(ca("read them at https://docs.foldrun.io"), "read them at https://docs.cloudagent.example");
  // A CloudAgent site whose own address holds the word still gives its installer (Codex r1).
  const site = process.env.FOLDRUN_CLOUDAGENT_SITE_URL;
  process.env.FOLDRUN_CLOUDAGENT_SITE_URL = "https://dash-ir.foldrun.dev";
  try {
    assert.equal(ca("update foldrun (npm i -g foldrun@latest)"), "update cloudagent (curl -fsSL https://dash-ir.foldrun.dev/install.sh | bash)");
  } finally {
    process.env.FOLDRUN_CLOUDAGENT_SITE_URL = site;
  }
  for (const kept of ["send x-foldrun-customer", "the code_review tool", "set FOLDRUN_TOKEN", "foldrun-ignore", "see https://dash.example/foldrun/x", "a@foldrun.io"]) assert.equal(ca(kept), kept, kept);
  assert.equal(words.sayInBrand("foldrun's Claude models", "foldrun"), "foldrun's Claude models");
  // Codex r2: docs_read's library name stays a value; prose with a comma still speaks the brand.
  assert.equal(ca("each a name (foldrun, next.js) or a Context7 id"), "each a name (foldrun, next.js) or a Context7 id");
  assert.equal(ca("on foldrun, use Claude Code"), "on CloudAgent, use Claude Code");
  // A value the message quotes is the caller's, kept as written (Codex web r1).
  assert.equal(ca('no workspace "foldrun"'), 'no workspace "foldrun"');
  // A name after the noun it names is the caller's too (Codex web r2, platform r3).
  for (const kept of ["flow foldrun already exists", "customer foldrun is blocked by this account", "model foldrun is not one this key may use", "no project named foldrun"]) assert.equal(ca(kept), kept, kept);
  assert.equal(ca("Pick a model foldrun offers"), "Pick a model CloudAgent offers");
  assert.equal(ca("no agent `foldrun` here, and foldrun's docs say so"), "no agent `foldrun` here, and CloudAgent's docs say so");
  assert.equal(ca("foldrun's docs are not on this server: read them at https://docs.foldrun.io"), "CloudAgent's docs are not on this server: read them at https://docs.cloudagent.example");
});

test("catalogError on CloudAgent: the fix, the command and the docs are CloudAgent's; error.foldrun keeps its name", () => {
  const e = cat.catalogError("authentication_error", "API key revoked", "key_revoked", 401, "cloudagent");
  assert.equal(e.message, "Sign in again, or use a current key (run `cloudagent login`): API key revoked");
  assert.deepEqual(e.foldrun, { code: "key_revoked", fix: "Sign in again, or use a current key", command: "cloudagent login", command_kind: "repair", docs: "https://docs.cloudagent.example/api#errors" });
  const plain = cat.catalogError("authentication_error", "API key revoked", "key_revoked", 401);
  assert.equal((plain.foldrun as { command: string }).command, "foldrun login", "foldrun's: as it was");
  for (const [code] of Object.entries(cat.ERROR_CATALOG)) {
    const b = JSON.stringify(cat.catalogError("api_error", "x", code, 400, "cloudagent")).replace(/"foldrun":/g, "");
    assert.doesNotMatch(b, SAYS_FOLDRUN, code);
  }
});

test("a message the platform did not write keeps its words: the fix in front is CloudAgent's (Codex r1)", () => {
  const e = cat.catalogError("invalid_request_error", "foldrun is not a field of a docs request", "invalid_tool_input", 400, "cloudagent", { verbatim: true });
  assert.match(e.message as string, /(^|: )foldrun is not a field of a docs request$/);
  const relayed = cat.catalogError("api_error", "upstream says foldrun", undefined, 502, "cloudagent", { verbatim: true });
  assert.equal(relayed.message, "upstream says foldrun");
  assert.equal(cat.catalogError("api_error", "upstream says foldrun", undefined, 502, "cloudagent").message, "upstream says CloudAgent");
});

test("CloudAgent's docs unset: the docs link is left out, never foldrun's", () => {
  const was = process.env.FOLDRUN_CLOUDAGENT_DOCS_URL;
  delete process.env.FOLDRUN_CLOUDAGENT_DOCS_URL;
  try {
    const e = cat.catalogError("authentication_error", "API key revoked", "key_revoked", 401, "cloudagent");
    assert.equal((e.foldrun as { docs?: string }).docs, undefined);
    assert.equal(words.sayInBrand("foldrun's docs are not on this server: read them at https://docs.foldrun.io", "cloudagent"), "CloudAgent's docs are not on this server");
  } finally {
    process.env.FOLDRUN_CLOUDAGENT_DOCS_URL = was;
  }
});

test("the busy supply and the status line in CloudAgent's name on its host", () => {
  assert.doesNotMatch(words.sayInBrand(door.supplyBusy("12:00"), "cloudagent"), SAYS_FOLDRUN);
  assert.equal(door.usageLine({ metered: false, limits: [] } as never, "cloudagent"), "CloudAgent · included in your plan");
  assert.equal(words.sayInBrand(door.CONNECTION_TEST_REPLY, "cloudagent"), "OK. On a CloudAgent plan, use Claude Code: the terminal, or the Code tab in Claude Desktop.");
  assert.equal(door.usageLine({ metered: false, limits: [] } as never), "foldrun · included in your plan");
  assert.equal(door.refusalLine(401, "API key revoked", "cloudagent"), "CloudAgent · key revoked");
  assert.equal(door.refusalLine(401, "send your foldrun gateway key as x-api-key"), "foldrun · no key set");
  assert.equal(door.refusalLine(401, "send your CloudAgent gateway key as x-api-key", "cloudagent"), "CloudAgent · no key set");
});

test("the door: a refusal on CloudAgent's API host says CloudAgent; the same on foldrun's host is unchanged", async () => {
  const sha = (k: string) => crypto.createHash("sha256").update(k).digest("hex");
  door.setGatewayKeyLookupForTests(async (h) => (h === sha("mda_revoked") ? ({ id: "k9", hash: h, prefix: "mda_x", label: "x", tenant: "acme", createdAt: new Date().toISOString(), revokedAt: new Date().toISOString(), role: "viewer", workspaces: null, purpose: "gateway", gateway: { capUsd: 5, dailyUsd: null } } as never) : null));
  const d = await door.startGatewayDoor(0);
  try {
    const body = JSON.stringify({ model: "claude-x", max_tokens: 1, messages: [] });
    for (const headers of [{}, { "x-api-key": "mda_revoked" }, { "x-api-key": "mda_unknown" }]) {
      const ca = await ask(d.port, "api.cloudagent.example", "/v1/messages", { method: "POST", headers, body });
      const fr = await ask(d.port, "api.foldrun.example", "/v1/messages", { method: "POST", headers, body });
      assert.equal(ca.status, fr.status);
      assert.equal(ca.status, 401);
      const said = JSON.parse(ca.text) as { error: { message: string; foldrun?: { command?: string } } };
      assert.doesNotMatch(said.error.message, SAYS_FOLDRUN, said.error.message);
      assert.doesNotMatch(JSON.stringify(said.error.foldrun ?? {}), SAYS_FOLDRUN);
      assert.match(fr.text, /foldrun/, "foldrun's host: as it was");
      // Through dash's /gateway prefix, nginx keeps the Host too.
      const viaDash = await ask(d.port, "dash.cloudagent.example:443", "/v1/messages", { method: "POST", headers, body });
      assert.doesNotMatch(JSON.parse(viaDash.text).error.message, SAYS_FOLDRUN);
    }
    const line = await ask(d.port, "api.cloudagent.example", "/v1/usage?format=line", { headers: { "x-api-key": "mda_revoked" } });
    assert.equal(line.text, "CloudAgent · key revoked\n");
    const lineFr = await ask(d.port, "api.foldrun.example", "/v1/usage?format=line", { headers: { "x-api-key": "mda_revoked" } });
    assert.equal(lineFr.text, "foldrun · key revoked\n");
  } finally {
    door.setGatewayKeyLookupForTests(null);
    await d.close();
  }
});

test("an address both brands use: a known key's answer is in its organization's brand, an unknown key's in the Host's", async () => {
  const { setNewTeamBrand } = await import("../src/team-brand.ts");
  await setNewTeamBrand("iran-co", "cloudagent");
  const sha = (k: string) => crypto.createHash("sha256").update(k).digest("hex");
  const tenants: Record<string, string> = { [sha("mda_ca")]: "iran-co", [sha("mda_fr")]: "world-co" };
  door.setGatewayKeyLookupForTests(async (h) => (tenants[h] ? ({ id: h.slice(0, 6), hash: h, prefix: "mda_x", label: "x", tenant: tenants[h], createdAt: new Date().toISOString(), revokedAt: new Date().toISOString(), role: "viewer", workspaces: null, purpose: "gateway", gateway: { capUsd: 5, dailyUsd: null } } as never) : null));
  const d = await door.startGatewayDoor(0);
  try {
    const line = async (host: string, key: string) => (await ask(d.port, host, "/v1/usage?format=line", { headers: { "x-api-key": key } })).text;
    assert.equal(await line("api.foldrun.example", "mda_ca"), "CloudAgent · key revoked\n");
    assert.equal(await line("api.foldrun.example", "mda_fr"), "foldrun · key revoked\n");
    assert.match(await line("api.foldrun.example", "mda_unknown"), /^foldrun · /);
    const said = JSON.parse((await ask(d.port, "api.foldrun.example", "/v1/messages", { method: "POST", headers: { "x-api-key": "mda_ca" }, body: "{}" })).text) as { error: { message: string } };
    assert.match(said.error.message, /cloudagent login/);
    assert.doesNotMatch(said.error.message, SAYS_FOLDRUN);
  } finally {
    door.setGatewayKeyLookupForTests(null);
    await d.close();
  }
});

test("FOLDRUN_CLOUDAGENT_HOSTS unset: every host is foldrun's", async () => {
  const was = process.env.FOLDRUN_CLOUDAGENT_HOSTS;
  delete process.env.FOLDRUN_CLOUDAGENT_HOSTS;
  try {
    assert.equal(words.brandOfHost("api.cloudagent.example"), "foldrun");
  } finally {
    process.env.FOLDRUN_CLOUDAGENT_HOSTS = was;
  }
  assert.equal(words.brandOfHost("API.cloudagent.example:443"), "cloudagent");
  assert.equal(words.brandOfHost("api.cloudagent.example."), "cloudagent");
  assert.equal(words.brandOfHost(undefined), "foldrun");
});
