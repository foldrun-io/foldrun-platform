// A warm the organization's balance or billing refused is logged as a
// refusal, not an error: it filled dev's error lines on every deploy for test
// organizations with no credits (22 Dec 2026).
//
//   node --test tests/warm-outcome.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-warm-outcome-"));
const { warmOutcome } = await import("../src/runtime-warm.ts");

test("a warm refused for want of credits is a refusal, not a failure", () => {
  assert.equal(warmOutcome("not warmed: cloud runs' compute is paid from wallet top-ups … top up with `foldrun billing top-up <usd>`"), "refused");
  assert.equal(warmOutcome("not warmed: new paid work waits on this organization"), "refused");
});

test("a build that broke is still a failure, and a built one is ready", () => {
  assert.equal(warmOutcome("pip install exited 1"), "failed");
  assert.equal(warmOutcome("the built environment could not be stored"), "failed");
  assert.equal(warmOutcome(null), "ready");
});

test("a package its registry does not have is the project's line to fix, not an operator's error", () => {
  assert.equal(warmOutcome("  × No solution found when resolving dependencies:\n  ╰─▶ Because better-sqlite3 was not found in the package registry and you require better-sqlite3, …"), "no_such_package");
  assert.equal(warmOutcome("npm error code ETARGET\nnpm error notarget No matching version found for lodash@^99."), "no_such_package");
  assert.equal(warmOutcome("E: Unable to locate package ffmpegg"), "no_such_package");
  assert.equal(warmOutcome("npm error code ECONNRESET"), "failed");
});
