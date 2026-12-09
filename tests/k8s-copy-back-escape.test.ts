import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// The copy-back unpacks a tar the SANDBOX wrote, on the worker. Whatever the
// host's tar does, the tree it leaves must hold no link that leads out of the
// folder: judged by where a link really goes, not by its text. `sub/q -> ..`
// reads as inside, and then `p -> sub/q/..` reads as inside too, yet it is the
// folder above the root (C review, 9 Dec 2026). The stub kubectl hands back a
// tar made here, so this needs no GNU tar and no pod.

async function copyBack(tar: string, dest: string): Promise<{ status: number | null; out: string; droppedLinks?: number }> {
  const { copyOutOfPod } = await import("../src/run-k8s.ts");
  const fake = path.join(path.dirname(tar), "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh\nexec cat '${tar}'\n`, { mode: 0o755 });
  const prev = process.env.FOLDRUN_KUBECTL;
  process.env.FOLDRUN_KUBECTL = fake;
  try {
    return await copyOutOfPod(["exec"], dest);
  } finally {
    prev === undefined ? delete process.env.FOLDRUN_KUBECTL : (process.env.FOLDRUN_KUBECTL = prev);
  }
}

/** Every link left under `root`, with where it really leads (null: dangling or a loop). */
function linksUnder(root: string): { rel: string; real: string | null }[] {
  const out: { rel: string; real: string | null }[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        let real: string | null = null;
        try {
          real = fs.realpathSync(abs);
        } catch {
          /* dangling or a loop */
        }
        out.push({ rel: path.relative(root, abs), real });
      } else if (e.isDirectory()) walk(abs);
    }
  };
  walk(root);
  return out;
}

function podWith(make: (pod: string) => void): { dir: string; dest: string; tar: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-escape-"));
  const pod = path.join(dir, "pod");
  const dest = path.join(dir, "outer", "out");
  fs.mkdirSync(pod);
  fs.mkdirSync(dest, { recursive: true });
  make(pod);
  const tar = path.join(dir, "pod.tar");
  const made = spawnSync("tar", ["-cf", tar, "-C", pod, "."]);
  assert.equal(made.status, 0, String(made.stderr));
  return { dir, dest, tar };
}

test("copy-back: a link that climbs out THROUGH another link is dropped, though its text stays inside", async () => {
  const { dir, dest, tar } = podWith((pod) => {
    fs.mkdirSync(path.join(pod, "s1/s2"), { recursive: true });
    fs.symlinkSync("../..", path.join(pod, "s1/s2/q")); // the root itself: inside
    fs.symlinkSync("s1/s2/q/../..", path.join(pod, "p")); // reads as s1, really two folders above the root
    fs.symlinkSync("s1/s2/q/..", path.join(pod, "p1")); // really the folder above the root
    fs.symlinkSync("s1/s2/q", path.join(pod, "ok")); // the root: kept
  });
  try {
    const r = await copyBack(tar, dest);
    assert.equal(r.status, 0, r.out);
    const root = fs.realpathSync(dest);
    for (const l of linksUnder(dest)) {
      assert.ok(l.real === null || l.real === root || l.real.startsWith(root + path.sep), `${l.rel} leads to ${l.real}, outside the folder`);
    }
    assert.throws(() => fs.lstatSync(path.join(dest, "p")), "p is gone");
    assert.throws(() => fs.lstatSync(path.join(dest, "p1")), "p1 is gone");
    assert.equal(fs.readlinkSync(path.join(dest, "ok")), "s1/s2/q", "a link that stays inside is kept");
    assert.equal(r.droppedLinks, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("copy-back: a link out of the folder, an absolute link and a loop are dropped; a dangling link inside is kept", async () => {
  const { dir, dest, tar } = podWith((pod) => {
    fs.mkdirSync(path.join(pod, "d"));
    fs.symlinkSync("../../..", path.join(pod, "d/up")); // out
    fs.symlinkSync("d/up", path.join(pod, "hop")); // through an escaping link
    fs.symlinkSync("/", path.join(pod, "root")); // absolute
    fs.symlinkSync("loop2", path.join(pod, "loop1"));
    fs.symlinkSync("loop1", path.join(pod, "loop2")); // a loop leads nowhere to judge
    fs.symlinkSync("not-yet.txt", path.join(pod, "later")); // dangling, inside
  });
  try {
    const r = await copyBack(tar, dest);
    assert.equal(r.status, 0, r.out);
    // Links are judged one after another, so one whose target went with an
    // escaping link before it is left dangling, which leads nowhere: what must
    // hold is that none of what is left leads out, and none is a loop.
    const root = fs.realpathSync(dest);
    const left = linksUnder(dest);
    for (const l of left) assert.ok(l.real === null || l.real.startsWith(root + path.sep) || l.real === root, `${l.rel} leads to ${l.real}`);
    const names = left.map((l) => l.rel);
    assert.ok(names.includes("later"), "a dangling link inside is kept");
    for (const gone of ["d/up", "root", "loop1"]) assert.ok(!names.includes(gone), `${gone} is dropped`);
    assert.ok(!(names.includes("loop1") && names.includes("loop2")), "a loop does not survive whole");
    assert.ok((r.droppedLinks ?? 0) >= 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// What the host's own tar does with a stream the sandbox wrote by hand: the
// worker runs GNU tar (node:22-slim, 1.34), a laptop runs bsdtar. Neither may
// write outside the folder, whatever order the entries come in.

function member(name: string, o: { type?: string; content?: string; link?: string } = {}): Buffer {
  const content = Buffer.from(o.content ?? "");
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, 8, "ascii");
  h.write("0000000\0", 108, 8, "ascii");
  h.write("0000000\0", 116, 8, "ascii");
  h.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  h.write("00000000000\0", 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write(o.type ?? "0", 156, 1, "ascii");
  if (o.link) h.write(o.link, 157, 100, "utf8");
  h.write("ustar\u000000", 257, 8, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return Buffer.concat([h, content, Buffer.alloc((512 - (content.length % 512)) % 512, 0)]);
}

test("copy-back: a stream with a link then a file through it, ../ and absolute names, and hard links to outside writes nothing outside", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-escape-"));
  try {
    const outside = path.join(dir, "outside");
    const dest = path.join(dir, "outer", "out");
    fs.mkdirSync(outside);
    fs.mkdirSync(dest, { recursive: true });
    const canary = path.join(outside, "canary.txt");
    fs.writeFileSync(canary, "untouched");
    const abs = path.join(outside, "abs.txt");
    const stream = Buffer.concat([
      member("a", { type: "2", link: outside }), // a -> outside
      member("a/pwn.txt", { content: "PWNED" }), // written through it
      member("../escape.txt", { content: "PWNED" }),
      member("x/../../escape2.txt", { content: "PWNED" }),
      member(abs, { content: "PWNED" }),
      member("h", { type: "1", link: canary }), // a hard link to a file outside
      member("h", { content: "PWNED" }), // then written over
      member("h2", { type: "1", link: "../../outside/canary.txt" }),
      member("h2", { content: "PWNED" }),
      member("ok.txt", { content: "fine" }),
      Buffer.alloc(1024, 0),
    ]);
    const tar = path.join(dir, "stream.tar");
    fs.writeFileSync(tar, stream);
    // A refusing tar makes the copy-out a failure, and the caller keeps nothing of a failed one: the point is what was written.
    const r = await copyBack(tar, dest);
    assert.equal(fs.readFileSync(canary, "utf8"), "untouched", "a hard link did not let a write reach the file outside");
    assert.deepEqual(fs.readdirSync(outside).sort(), ["canary.txt"], "nothing was made in the folder a link or an absolute name pointed at");
    assert.deepEqual(fs.readdirSync(path.join(dir, "outer")), ["out"], "nothing beside the folder");
    assert.equal(fs.existsSync(path.join(dir, "escape.txt")) || fs.existsSync(path.join(dir, "escape2.txt")), false);
    if (r.status === 0) for (const l of linksUnder(dest)) assert.ok(l.real === null || l.real.startsWith(fs.realpathSync(dest)), `${l.rel} leads out`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
