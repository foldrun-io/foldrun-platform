import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The copy-back asks the sandbox for what changed, and for everything when the
// sandbox cannot say: a step's work is never lost to the shortcut. The stub
// kubectl stands in for the pod and notes what it was asked.
async function run(changed: string, handed: [string, string][], cap = 1e9) {
  const { copyBackChanged } = await import("../src/run-k8s.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-changed-"));
  const dest = path.join(root, "out"), full = path.join(root, "full"), part = path.join(root, "part"), log = path.join(root, "log");
  for (const d of [dest, full, part]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(full, "whole"), "1");
  fs.writeFileSync(path.join(part, "changed"), "1");
  const fake = path.join(root, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh\ncase " $* " in\n*" node "*) echo changed >> '${log}'; cat > '${root}/stdin'; PART='${part}'; ${changed} ;;\n*) echo all >> '${log}'; exec tar -cf - -C '${full}' . ;;\nesac\n`, { mode: 0o755 });
  const prev = process.env.FOLDRUN_KUBECTL;
  process.env.FOLDRUN_KUBECTL = fake;
  try {
    const back = await copyBackChanged("ns", "pod", dest, handed, cap);
    const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
    return { back, files: fs.readdirSync(dest).sort(), asked: read(log).trim().split("\n"), stdin: read(path.join(root, "stdin")) };
  } finally {
    prev === undefined ? delete process.env.FOLDRUN_KUBECTL : (process.env.FOLDRUN_KUBECTL = prev);
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const handed: [string, string][] = [["storage/a.mp4", "abc"]];

test("the sandbox is told the shas and only what changed comes back", async () => {
  const r = await run('exec tar -cf - -C "$PART" .', handed);
  assert.equal(r.back.status, 0);
  assert.deepEqual(r.files, ["changed"]);
  assert.deepEqual(r.asked, ["changed"]);
  assert.deepEqual(JSON.parse(r.stdin), handed);
});

test("nothing large was handed: one plain copy", async () => {
  assert.deepEqual((await run("exit 1", [])).asked, ["all"]);
});

test("the sandbox cannot say, halfway: what came is dropped and all of it is fetched", async () => {
  const r = await run('tar -cf - -C "$PART" .; echo "node: not found" >&2; exit 127', handed);
  assert.equal(r.back.status, 0);
  assert.deepEqual(r.files, ["whole"]);
  assert.deepEqual(r.asked, ["changed", "all"]);
});

test("past the size cap it is not asked again", async () => {
  const r = await run('head -c 3000000 /dev/zero > "$PART/big"; exec tar -cf - -C "$PART" .', handed, 100_000);
  assert.notEqual(r.back.status, 0);
  assert.match(r.back.out, /copy-out stopped/);
  assert.deepEqual(r.asked, ["changed"]);
});

// Last: detaching is for the life of the process.
test("a worker that lets go of its pods does not start the copy again", async () => {
  const { detachFromRunPods } = await import("../src/run-k8s.ts");
  const going = run("exec sleep 30", handed);
  await new Promise((r) => setTimeout(r, 1000));
  detachFromRunPods();
  const r = await going;
  assert.notEqual(r.back.status, 0);
  assert.deepEqual(r.asked, ["changed"]);
});
