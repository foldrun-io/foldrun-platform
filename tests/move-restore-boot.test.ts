// Prod, 22 Dec 2026: the release's egress pods exited at boot listing the
// project moves' witnesses, which the egress role may not do (and web's and
// the worker's roles are denied too). Moves are off; the check belongs only
// to pods that serve projects, and only while moves can run.
//
//   node --test tests/move-restore-boot.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { moveRestoreCheckApplies } from "../src/project-move-restore.ts";

test("no pod lists the witnesses while project moves are off", () => {
  for (const role of ["web", "worker", "all", "egress", "gateway", "assistant"]) assert.equal(moveRestoreCheckApplies(role, false), false, role);
});

test("with moves on, only the pods that serve projects check", () => {
  for (const role of ["web", "worker", "all"]) assert.equal(moveRestoreCheckApplies(role, true), true, role);
  for (const role of ["egress", "gateway", "assistant"]) assert.equal(moveRestoreCheckApplies(role, true), false, role);
});
