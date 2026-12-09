import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// The copy-back carries whatever the sandbox's tar says. The pod's disk limit
// counts blocks used, so a sparse file is nothing to it and its whole size on
// the stream: the worker would write it into /tmp. The stream is counted, and
// past the cap both processes stop and the step's copy-out fails cleanly
// (C review, 9 Dec 2026). The stub kubectl stands in for the pod.

async function copyBack(script: string, dest: string, cap?: number): Promise<{ status: number | null; out: string; droppedLinks?: number }> {
  const { copyOutOfPod } = await import("../src/run-k8s.ts");
  const fake = path.join(path.dirname(dest), "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const prev = process.env.FOLDRUN_KUBECTL;
  process.env.FOLDRUN_KUBECTL = fake;
  try {
    return await copyOutOfPod(["exec"], dest, 60_000, cap);
  } finally {
    prev === undefined ? delete process.env.FOLDRUN_KUBECTL : (process.env.FOLDRUN_KUBECTL = prev);
  }
}

function scratch(): { root: string; dest: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cap-"));
  const dest = path.join(root, "out");
  fs.mkdirSync(dest);
  return { root, dest };
}

test("a stream past the cap is stopped, removed and reported, not written whole", async () => {
  const { root, dest } = scratch();
  try {
    // never ends by itself: only the cap can stop it
    const t = Date.now();
    const r = await copyBack("exec yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", dest, 1_000_000);
    assert.notEqual(r.status, 0, "the copy-out failed");
    assert.match(r.out, /copy-out stopped: .*1000000 bytes/);
    assert.deepEqual(fs.readdirSync(dest), [], "nothing of it is left on the worker");
    assert.ok(Date.now() - t < 30_000, "it stopped, it did not wait for the timer");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a file of zeros, as a sparse file streams, counts: 3 MB for a cap of 1 MB fails", async () => {
  const { root, dest } = scratch();
  try {
    const src = path.join(root, "src");
    fs.mkdirSync(src);
    // what a sparse file looks like on the stream (GNU tar without --sparse
    // writes the holes out): real zeros
    fs.writeFileSync(path.join(src, "big"), Buffer.alloc(3_000_000));
    const tar = path.join(root, "pod.tar");
    assert.equal(spawnSync("tar", ["-cf", tar, "-C", src, "."]).status, 0);
    const r = await copyBack(`exec cat '${tar}'`, dest, 1_000_000);
    assert.notEqual(r.status, 0);
    assert.match(r.out, /copy-out stopped/);
    assert.deepEqual(fs.readdirSync(dest), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a stream under the cap is copied as before", async () => {
  const { root, dest } = scratch();
  try {
    const src = path.join(root, "src");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "a.txt"), "hello");
    const tar = path.join(root, "pod.tar");
    assert.equal(spawnSync("tar", ["-cf", tar, "-C", src, "."]).status, 0);
    const r = await copyBack(`exec cat '${tar}'`, dest, 1_000_000);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "hello");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("no cap given keeps the old behaviour", async () => {
  const { root, dest } = scratch();
  try {
    const src = path.join(root, "src");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "a.txt"), "x".repeat(200_000));
    const tar = path.join(root, "pod.tar");
    assert.equal(spawnSync("tar", ["-cf", tar, "-C", src, "."]).status, 0);
    const r = await copyBack(`exec cat '${tar}'`, dest);
    assert.equal(r.status, 0, r.out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the cap follows the pod's disk limit, with a margin, and never falls to no cap", async () => {
  const { copyBackCap } = await import("../src/run-k8s.ts");
  const GiB = 1024 ** 3;
  const two = copyBackCap("2Gi");
  assert.ok(two > 2 * GiB && two < 2.5 * GiB, `2Gi -> ${two}`);
  assert.ok(copyBackCap("10Gi") > two, "a bigger disk allows more");
  for (const bad of ["", "lots", "0", "-1Gi"]) {
    const c = copyBackCap(bad);
    assert.ok(Number.isFinite(c) && c > 0 && c < 30 * GiB, `"${bad}" -> ${c}`);
  }
});
