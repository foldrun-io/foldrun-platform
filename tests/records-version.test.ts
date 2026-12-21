import { test } from "node:test";
import assert from "node:assert/strict";
import { runRewriteOn } from "../src/records-pg.ts";
import { summarizeRun, type RunRecord } from "../../foldrun-core/src/store.ts";
import { StaleRunWrite } from "../../foldrun-core/src/records.ts";

test("a deleted legacy snapshot cannot be inserted by its first versioned write", async () => {
  const run: RunRecord = { id: "legacy", recordVersionId: "legacy", recordVersion: 0,
    flow: "f", status: "running", startedAt: new Date().toISOString(), finishedAt: null, steps: [] };
  // With the row gone, INSERT succeeds without a conflict and UPDATE matches nothing.
  const deleted = { query: async (sql: string) => ({ rows: /INSERT INTO run_records/i.test(sql) ? [{}] : [] }) };
  await assert.rejects(runRewriteOn(deleted, "acme", "desk", run, summarizeRun(run), true), StaleRunWrite);
  assert.equal(run.recordVersion, 0);
});
