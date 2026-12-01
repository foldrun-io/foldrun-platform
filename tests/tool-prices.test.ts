// The platform tools' prices (owner LOCK, 27 Nov 2026: "yes but it should be
// adjustable in admin"): each a console setting, pricing.tool_*; browse by
// the browser-minute with one minute at least; extract and docs listed at
// their prices and not charged until they are metered.
//
//   node --test tests/tool-prices.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FOLDRUN_BILLING = "1";

const ENV = ["FOLDRUN_TOOL_USD_WEB_SEARCH", "FOLDRUN_TOOL_USD_WEB_FETCH", "FOLDRUN_TOOL_USD_WEB_BROWSE_MINUTE", "FOLDRUN_TOOL_USD_EXTRACT_PAGE", "FOLDRUN_TOOL_USD_EXTRACT_SCANNED_PAGE", "FOLDRUN_TOOL_USD_EXTRACT_MEDIA_MINUTE", "FOLDRUN_TOOL_USD_DOCS"];
function withEnv(values: Record<string, string>, fn: () => void | Promise<void>) {
  const prev = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  Object.assign(process.env, values);
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test("the defaults are the locked list: search $0.01, fetch free, browse $0.002 a minute, extract and docs priced", async () => {
  const { settingDefs } = await import("../src/settings.ts");
  await import("../src/settings-hosted.ts");
  const def = (k: string) => settingDefs().find((d) => d.key === k);
  assert.equal(def("pricing.tool_web_search")?.default, 0.01);
  assert.equal(def("pricing.tool_web_fetch")?.default, 0);
  assert.equal(def("pricing.tool_web_browse_minute")?.default, 0.002);
  assert.equal(def("pricing.tool_extract_page")?.default, 0.001);
  assert.equal(def("pricing.tool_extract_scanned_page")?.default, 0.003);
  assert.equal(def("pricing.tool_extract_media_minute")?.default, 0.006);
  assert.equal(def("pricing.tool_docs")?.default, 0.002);
  assert.equal(def("pricing.tool_web_browse"), undefined, "the per-call browse price is gone");
  assert.equal(def("plans.auto_cost_cap_usd.pro"), undefined, "no provider-cost cap");
  assert.equal(def("plans.auto_cost_cap_usd.max"), undefined);
  for (const k of ["pricing.tool_web_search", "pricing.tool_web_browse_minute", "pricing.tool_docs"]) {
    assert.equal(def(k)?.group, "pricing", `${k}: in the console's pricing group`);
    assert.equal(def(k)?.snapshot, undefined, `${k}: read at the call, not snapshot at run start`);
  }
});

test("a console setting changes what a tool call is held at; browse is one minute at least", async () => {
  const { toolCallPrice, BROWSE_MINUTES } = await import("../src/pricing.ts");
  const { hosted } = await import("../src/billing-hosted.ts");
  assert.equal(BROWSE_MINUTES, 1, "a browse is cut off at 45 s, so it is one minute");
  await withEnv({}, () => {
    assert.equal(toolCallPrice("web_search"), 0.01);
    assert.equal(toolCallPrice("web_fetch"), 0);
    assert.equal(toolCallPrice("web_browse"), 0.002);
    assert.equal(hosted!.toolPrice!("web_browse"), 0.002, "the gateway reads the same");
  });
  await withEnv({ FOLDRUN_TOOL_USD_WEB_SEARCH: "0.02", FOLDRUN_TOOL_USD_WEB_BROWSE_MINUTE: "0.01", FOLDRUN_TOOL_USD_WEB_FETCH: "0.005" }, () => {
    assert.equal(hosted!.toolPrice!("web_search"), 0.02);
    assert.equal(hosted!.toolPrice!("web_fetch"), 0.005);
    assert.equal(hosted!.toolPrice!("web_browse"), 0.01);
  });
  await withEnv({ FOLDRUN_TOOL_USD_WEB_SEARCH: "0" }, () => assert.equal(hosted!.toolPrice!("web_search"), 0, "0: free"));
});

test("the public catalogue lists the tools at the console's prices; extract and docs are marked not charged yet", async () => {
  const { catalogue } = await import("../src/pricing.ts");
  await withEnv({ FOLDRUN_TOOL_USD_WEB_SEARCH: "0.015" }, () => {
    const tools = catalogue().tools!;
    assert.deepEqual(tools.map((t) => [t.tool, t.unit, t.usd, t.charged ?? true]), [
      ["web_search", "call", 0.015, true],
      ["web_fetch", "call", 0, true],
      ["web_browse", "browser-minute", 0.002, true],
      ["extract", "page", 0.001, false],
      ["extract", "scanned page", 0.003, false],
      ["extract", "minute of audio or video", 0.006, false],
      ["docs", "call", 0.002, false],
    ]);
    assert.equal(tools.find((t) => t.tool === "web_browse")!.minimum, "1 minute");
  });
});
