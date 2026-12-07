// A list of address ranges (ip-ranges.ts), as the operator setting
// network.arvan_ranges holds it: who may tell the platform a CloudAgent
// visitor's address (foldrun-infra docs/cloudagent-koder-plan.md, step 8b).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-ip-ranges-"));
delete process.env.FOLDRUN_DATABASE_URL;

const r = await import("../src/ip-ranges.ts");
const s = await import("../src/settings.ts");

test("a list holds IPv4 and IPv6 ranges and lone addresses; an address inside one is in it", () => {
  const list = r.ipRanges("185.143.232.0/22, 2a0b:4040::/32,193.24.119.0/29 ,94.101.182.5");
  assert.deepEqual(list.entries, ["185.143.232.0/22", "2a0b:4040::/32", "193.24.119.0/29", "94.101.182.5"]);
  assert.equal(list.has("185.143.233.7"), true);
  assert.equal(list.has("185.143.235.255"), true);
  assert.equal(list.has("185.143.236.0"), false, "just past the /22");
  assert.equal(list.has("185.143.231.255"), false, "just before it");
  assert.equal(list.has("2a0b:4040:12::1"), true);
  assert.equal(list.has("2a0b:4041::1"), false);
  assert.equal(list.has("94.101.182.5"), true, "a lone address is its own range");
  assert.equal(list.has("94.101.182.6"), false);
  assert.equal(list.has("::ffff:185.143.233.7"), true, "an IPv4-mapped peer is its IPv4 address");
});

test("anything not an address is in no list", () => {
  const list = r.ipRanges("185.143.232.0/22");
  for (const bad of ["", " ", "185.143.233.7 ", "185.143.233.7, 1.1.1.1", "185.143.233", "185.143.233.7/32", "not an ip", "fe80::1%eth0", "0185.143.233.7"]) {
    assert.equal(list.has(bad), false, JSON.stringify(bad));
  }
});

test("a malformed or too wide entry: the whole list trusts nobody, and says why", () => {
  for (const bad of ["185.143.232.0/", "185.143.232.0/x", "185.143.232.0/22/1", "/0", "185.143.232.0/33", "::/", "2a0b::/129", "0.0.0.0/0", "10.0.0.0/7", "::/0", "2a00::/15", "185.143.232.0/022", "1.2.3", "fe80::1%eth0/64", "185.143.232.0/22,,1.2.3.4", "abc", "::ffff:0:0/96", "::/16", "::ffff:185.143.232.0/118", "0:0:0:0:0:ffff::/96"]) {
    const list = r.ipRanges(`1.2.3.0/24,${bad}`);
    assert.equal(list.has("1.2.3.4"), false, `${bad}: the good entry beside it is not believed either`);
    assert.deepEqual(list.entries, [], bad);
    assert.match(r.rangeListError(`1.2.3.0/24,${bad}`) ?? "", /./, `${bad} is refused at the write`);
  }
  assert.equal(r.rangeListError("185.143.232.0/22,2a0b:4040::/32"), null);
  assert.equal(r.rangeListError(""), null, "empty: a list of none");
  assert.deepEqual(r.ipRanges("").entries, []);
  assert.deepEqual(r.ipRanges(null).entries, []);
  assert.match(r.rangeListError(Array.from({ length: 65 }, (_, i) => `10.0.${i}.0/24`).join(",")) ?? "", /64/, "at most 64 entries");
});

test("network.arvan_ranges: seeded with Arvan's published list, checked as a list of ranges at the write", () => {
  const def = s.settingDef("network.arvan_ranges");
  assert.ok(def, "registered");
  assert.equal(def.env, "FOLDRUN_ARVAN_RANGES");
  assert.equal(def.owner, true);
  assert.equal(def.confirm, "always");
  // https://www.arvancloud.ir/fa/ips.txt (the same as /en/ips.txt), read 7 Dec 2026, plus
  // 104.167.26.0/23 (AS216067), where Arvan's Iranian servers reach Cloudflare from (owner, 7 Dec 2026).
  assert.equal(def.default, "185.143.232.0/22,188.229.116.16/30,94.101.182.0/27,2.144.3.128/28,37.32.16.0/27,37.32.17.0/27,37.32.18.0/27,37.32.19.0/27,185.215.232.0/22,178.131.120.48/28,94.101.183.0/28,78.157.36.112/28,95.38.61.80/28,193.24.119.0/29,104.167.26.0/23");
  assert.equal(r.rangeListError(String(def.default)), null, "the seed is a valid list");
  assert.deepEqual(s.parseSettingValue(def, "185.143.232.0/22, 2a0b:4040::/32"), { value: "185.143.232.0/22, 2a0b:4040::/32" });
  assert.deepEqual(s.parseSettingValue(def, ""), { value: "" }, "empty: nobody is believed");
  for (const bad of ["185.143.232.0/33", "0.0.0.0/0", "185.143.232.0/22;rm -rf", "1.2.3.4/24/1"]) {
    assert.ok("error" in s.parseSettingValue(def, bad), bad);
  }
  assert.equal(s.validateSettingChanges({ "network.arvan_ranges": "0.0.0.0/0" }).ok, false);
  assert.equal(s.validateSettingChanges({ "network.arvan_ranges": "185.143.232.0/22" }).ok, true);
});
