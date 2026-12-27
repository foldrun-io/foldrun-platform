// No test reaches a real cluster: src/kubectl.ts, and every spawn goes through it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { kc } from "../src/account-pod.ts";

const srcDir = path.join(import.meta.dirname, "../src");

test("under the test runner the kubectl on the PATH is never started without a stub", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kubectl-none-"));
  const was = { path: process.env.PATH, stub: process.env.FOLDRUN_KUBECTL };
  t.after(() => {
    process.env.PATH = was.path;
    if (was.stub === undefined) delete process.env.FOLDRUN_KUBECTL;
    else process.env.FOLDRUN_KUBECTL = was.stub;
  });
  const ran = path.join(dir, "ran");
  fs.writeFileSync(path.join(dir, "kubectl"), `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${was.path}`;
  delete process.env.FOLDRUN_KUBECTL;
  assert.notEqual((await kc(["get", "pods"])).status, 0);
  assert.equal(fs.existsSync(ran), false);
  process.env.FOLDRUN_KUBECTL = path.join(dir, "kubectl");
  assert.equal((await kc(["get", "pods"])).status, 0, "a stub is used");
  assert.equal(fs.existsSync(ran), true);
});

test("nothing in src picks its own kubectl", () => {
  const own = fs.readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && f !== "kubectl.ts")
    .filter((f) => /process\.env\.FOLDRUN_KUBECTL|(?:spawn|spawnSync|exec|execSync|execFile|execFileSync)\((?:\/\*.*?\*\/\s*)?["'`]kubectl/.test(fs.readFileSync(path.join(srcDir, f), "utf8")));
  assert.deepEqual(own, [], "use kubectl() from src/kubectl.ts: it keeps tests off real clusters");
});
