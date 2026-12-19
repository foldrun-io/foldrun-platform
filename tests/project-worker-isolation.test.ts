import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("project workers and rename SQL against isolated database doubles", () => {
  const fixture = fileURLToPath(new URL("./project-worker-isolation.fixture.ts", import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--test", fixture], { encoding: "utf8", env });
  assert.equal(child.status, 0, child.stdout + child.stderr);
});
