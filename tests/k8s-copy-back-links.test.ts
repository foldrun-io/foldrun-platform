import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// FOL-577: kubectl cp ignored a tar hard-link entry, so every extra name of an
// inode came back as an EMPTY file. The copy-back now streams
// `tar -cf - --hard-dereference` through kubectl exec and unpacks it here.
// The stub kubectl runs the pod's command on this host, so the tar that packs
// is the host's: GNU tar (CI, the worker image) has --hard-dereference, bsdtar
// does not — the test then has nothing to prove and says so.
const gnuTar = spawnSync("tar", ["--hard-dereference", "--version"]).status === 0;

function stubKubectl(dir: string, pod: string): string {
  const fake = path.join(dir, "kubectl");
  // `kubectl exec -n NS POD -- CMD…`: run CMD from the pod's folder, as if /workspace were it.
  fs.writeFileSync(
    fake,
    `#!/bin/sh
[ "$1" = exec ] || exit 1
shift; while [ "$1" != "--" ]; do shift; done; shift
args=""
for a in "$@"; do [ "$a" = /workspace ] && a="${pod}"; args="$args '$a'"; done
eval "exec $args"
`,
    { mode: 0o755 },
  );
  return fake;
}

async function copyBack(pod: string, dest: string): Promise<{ status: number | null; out: string }> {
  const { copyOutOfPod, packArgs } = await import("../src/run-k8s.ts");
  const prev = process.env.FOLDRUN_KUBECTL;
  process.env.FOLDRUN_KUBECTL = stubKubectl(path.dirname(pod), pod);
  try {
    return await copyOutOfPod(packArgs("ns", "pod"), dest);
  } finally {
    prev === undefined ? delete process.env.FOLDRUN_KUBECTL : (process.env.FOLDRUN_KUBECTL = prev);
  }
}

test("the copy-back asks the pod's tar to write every name of a hard link whole", async () => {
  const { packArgs } = await import("../src/run-k8s.ts");
  const args = packArgs("ns", "pod");
  assert.deepEqual(args.slice(0, 4), ["exec", "-n", "ns", "pod"]);
  assert.ok(args.includes("--hard-dereference"));
  assert.ok(!args.includes("cp"), "never kubectl cp");
});

test("FOL-577: a file published by link comes back with both names whole", { skip: !gnuTar && "this host's tar has no --hard-dereference" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol577-"));
  try {
    const pod = path.join(dir, "pod");
    const dest = path.join(dir, "out");
    fs.mkdirSync(path.join(pod, "storage/records"), { recursive: true });
    fs.mkdirSync(dest);
    const body = '{"a":1}\n';
    fs.writeFileSync(path.join(pod, "storage/records/.x.tmp"), body);
    fs.linkSync(path.join(pod, "storage/records/.x.tmp"), path.join(pod, "storage/records/x.json"));
    fs.linkSync(path.join(pod, "storage/records/.x.tmp"), path.join(pod, "third.json"));
    fs.writeFileSync(path.join(pod, "plain.txt"), "plain");
    assert.equal(fs.statSync(path.join(pod, "third.json")).nlink, 3, "the fixture really is one inode");
    const r = await copyBack(pod, dest);
    assert.equal(r.status, 0, r.out);
    for (const f of ["storage/records/.x.tmp", "storage/records/x.json", "third.json"]) {
      assert.equal(fs.readFileSync(path.join(dest, f), "utf8"), body, `${f} whole`);
    }
    assert.equal(fs.readFileSync(path.join(dest, "plain.txt"), "utf8"), "plain");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// kubectl cp's unpack is what drops a hard-link entry, and host tar would restore one:
// so the archive itself must hold none — every name a regular file with its bytes.
test("FOL-577: the stream out of the pod holds no hard-link entry, every name has its size", { skip: !gnuTar && "this host's tar has no --hard-dereference" }, async () => {
  const { packArgs } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol577-"));
  try {
    const pod = path.join(dir, "pod");
    fs.mkdirSync(pod);
    fs.writeFileSync(path.join(pod, ".x.tmp"), "12345678");
    fs.linkSync(path.join(pod, ".x.tmp"), path.join(pod, "x.json"));
    const kubectl = stubKubectl(dir, pod);
    const packed = spawnSync(kubectl, packArgs("ns", "pod"), { maxBuffer: 1 << 20 });
    assert.equal(packed.status, 0, String(packed.stderr));
    const listed = spawnSync("tar", ["-tvf", "-"], { input: packed.stdout, encoding: "utf8" }).stdout;
    assert.doesNotMatch(listed, /link to|^h/m, listed);
    const sizes = listed.split("\n").filter((l) => /x\.json|\.x\.tmp/.test(l)).map((l) => l.trim().split(/\s+/)[2]);
    assert.deepEqual(sizes, ["8", "8"], listed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("copy-back keeps kubectl cp's symlink rule: a link out of the folder is dropped, one inside is kept", { skip: !gnuTar && "this host's tar has no --hard-dereference" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol577-"));
  try {
    const pod = path.join(dir, "pod");
    const dest = path.join(dir, "out");
    fs.mkdirSync(path.join(pod, "d"), { recursive: true });
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(pod, "real.txt"), "r");
    fs.symlinkSync("../real.txt", path.join(pod, "d/inside"));
    fs.symlinkSync("../../../../etc/passwd", path.join(pod, "d/outside"));
    fs.symlinkSync("/etc/passwd", path.join(pod, "abs"));
    const r = await copyBack(pod, dest);
    assert.equal(r.status, 0, r.out);
    assert.equal(fs.readlinkSync(path.join(dest, "d/inside")), "../real.txt");
    assert.throws(() => fs.lstatSync(path.join(dest, "d/outside")));
    assert.throws(() => fs.lstatSync(path.join(dest, "abs")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a pod whose tar fails is a failed copy-out, not an empty one", async () => {
  const { copyOutOfPod } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol577-"));
  try {
    const fake = path.join(dir, "kubectl");
    fs.writeFileSync(fake, `#!/bin/sh\necho "error: unable to upgrade connection" >&2\nexit 1\n`, { mode: 0o755 });
    const prev = process.env.FOLDRUN_KUBECTL;
    process.env.FOLDRUN_KUBECTL = fake;
    try {
      const dest = path.join(dir, "out");
      fs.mkdirSync(dest);
      const r = await copyOutOfPod(["exec"], dest);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /unable to upgrade connection/);
    } finally {
      prev === undefined ? delete process.env.FOLDRUN_KUBECTL : (process.env.FOLDRUN_KUBECTL = prev);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
