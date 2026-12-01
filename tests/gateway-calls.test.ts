// Without a database the Diagnostics reads answer empty, never an error (FOL-581).
import test from "node:test";
import assert from "node:assert/strict";
import { gatewaySummary, recentGatewayCalls, recordGatewayCallRow } from "../src/gateway-calls.ts";

test("no database: the summary and the list are empty, and recording is a no-op", async () => {
  recordGatewayCallRow({ tenant: "acme", client: "claude-desktop", model: "m", status: 200, ms: 1 } as never);
  assert.deepEqual(await gatewaySummary("acme", 3), { days: 3, byClient: [], byModel: [] });
  assert.deepEqual(await recentGatewayCalls("acme"), []);
});
