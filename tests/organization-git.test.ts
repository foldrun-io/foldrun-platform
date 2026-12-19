import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withGit, receiveCommand } from "../src/git-rpc.ts";
import { writeBundle, readBundle } from "../src/organization-repo.ts";

test("real Git advertises main, restores exactly the pinned version, and removes its private repository", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "foldrun-bundle-test-"));
  const prior = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const repo = { id: "test-id", tenant: "org", mainSha: null, bundleVersion: null, generation: 0, bytes: 0 };
  let temp = "";
  try {
    await withGit("version=2", new AbortController().signal, async git => {
      temp = git.home;
      const tree = (await git.command(["mktree"], Buffer.alloc(0))).toString().trim();
      const sha = (await git.command(["commit-tree", tree, "-m", "seed"])).toString().trim();
      await git.command(["update-ref", "refs/heads/main", sha]);
      assert.equal((await git.command(["symbolic-ref", "HEAD"])).toString().trim(), "refs/heads/main");
      const version = await writeBundle(repo, await git.bundle());
      await writeBundle(repo, Buffer.from("different version"));
      const pinned = await readBundle({ ...repo, mainSha: sha, bundleVersion: version });
      await withGit("version=2", new AbortController().signal, async restored => {
        await restored.restore(pinned, sha);
        assert.equal((await restored.command(["rev-parse", "HEAD"])).toString().trim(), sha);
        assert.match((await restored.command(["upload-pack", "--stateless-rpc", "--advertise-refs", "."])).toString(), /version 2/);
      });
    });
    await assert.rejects(fs.stat(temp), { code: "ENOENT" });
  } finally {
    if (prior === undefined) delete process.env.FOLDRUN_DATA; else process.env.FOLDRUN_DATA = prior;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("receive accepts one update of main and checks the old SHA", () => {
  const old = "a".repeat(40), next = "b".repeat(40);
  const cmd = (ref: string, sha = next) => {
    const line = old + " " + sha + " " + ref + "\0report-status\n";
    return (4 + line.length).toString(16).padStart(4, "0") + line;
  };
  assert.equal(receiveCommand(Buffer.from(cmd("refs/heads/main") + "0000"), old), next);
  for (const body of [cmd("refs/tags/main"), cmd("refs/heads/main", "0".repeat(40)), cmd("refs/heads/main") + cmd("refs/heads/topic")]) {
    assert.throws(() => receiveCommand(Buffer.from(body + "0000"), old), /fast-forward/);
  }
  assert.throws(() => receiveCommand(Buffer.from(cmd("refs/heads/main") + "0000"), next), /Pull first/);
});
