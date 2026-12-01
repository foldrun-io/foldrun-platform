// The opt-in trace on a real Postgres (FOL-581):
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun@localhost:55432/foldrun FOLDRUN_DATABASE_PASSWORD=test \
//     node --test tests/gateway-trace-db.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url); // postgres-live.test.ts drops every table of this database
// The password goes in FOLDRUN_DATABASE_PASSWORD, as db.ts reads it: a URL
// with the password in it (CI's) otherwise left the driver none.
if (url) {
  const u = new URL(url);
  if (u.password) process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = ""; // the rest (sslmode, …) stays as given
  process.env.FOLDRUN_DATABASE_URL = u.href;
}

test("trace: off by default, on for minutes, masked and cut, forgotten on off and with the account", { skip: !url }, async () => {
  const { migrate } = await import("../src/db.ts");
  const t = await import("../src/gateway-trace.ts");
  await migrate();
  assert.equal(t.traceActive("tr1"), false);
  assert.deepEqual((await t.traceView("tr1")).steps, []);
  const on = await t.startTrace("tr1", 9999, "admin@x");
  assert.ok(new Date(on.until).getTime() - Date.now() <= t.TRACE_MAX_MINUTES * 60_000 + 1000, "capped");
  assert.equal(t.traceActive("tr1"), true);
  assert.equal(t.traceActive("tr2"), false, "another account is not traced");
  await t.recordTraceSteps("tr1", "c1", "Claude", [
    { tool: "navigate", input: JSON.stringify({ url: "https://example.com", key: "sk-ant-api03-Zk3mQ9vX2LpR7tNb4YcW8hGd6JfS1aUe5VoP0iHxCrTq" }) },
    { tool: "bad name!", input: "x".repeat(5000) },
  ]);
  const v = await t.traceView("tr1");
  assert.equal(v.on, true);
  assert.equal(v.steps.length, 2);
  const all = JSON.stringify(v.steps);
  assert.doesNotMatch(all, /Zk3mQ9vX2LpR7/, "a key is masked");
  assert.ok((v.steps as any[]).every((s) => s.input.length <= 2000));
  assert.ok((v.steps as any[]).some((s) => s.tool === "other"));
  assert.equal((await t.traceView("tr2")).steps.length, 0);
  await t.stopTrace("tr1");
  assert.equal(t.traceActive("tr1"), false);
  assert.equal((await t.traceView("tr1")).steps.length, 2, "off keeps what was seen, for reading");
  await t.stopTrace("tr1", true);
  assert.equal((await t.traceView("tr1")).steps.length, 0, "forget removes it");
  await t.startTrace("tr3", 5, null);
  await t.recordTraceSteps("tr3", "c", "x", [{ tool: "a", input: "{}" }]);
  await t.deleteGatewayTraceFor("tr3");
  assert.equal((await t.traceView("tr3")).steps.length, 0);
  assert.equal(t.traceActive("tr3"), false);
});
