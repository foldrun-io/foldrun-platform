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

test("receive-pack accepts a real client pack and publishes its fast-forward in the private repo", async () => {
  const signal = new AbortController().signal;
  await withGit(null, signal, async server => {
    const tree = (await server.command(["mktree"], Buffer.alloc(0))).toString().trim();
    const base = (await server.command(["commit-tree", tree, "-m", "First"])).toString().trim();
    await server.command(["update-ref", "refs/heads/main", base]);
    await withGit(null, signal, async client => {
      await client.restore(await server.bundle(), base);
      const blob = (await client.command(["hash-object", "-w", "--stdin"], Buffer.from("Instructions\n"))).toString().trim();
      const nextTree = (await client.command(["mktree"], Buffer.from("100644 blob " + blob + "\tAGENTS.md\n"))).toString().trim();
      const sha = (await client.command(["commit-tree", nextTree, "-p", base, "-m", "Add instructions"])).toString().trim();
      const pack = await client.command(["pack-objects", "--stdout", "--revs"], Buffer.from(sha + "\n^" + base + "\n"));
      const cmd = base + " " + sha + " refs/heads/main\0report-status\n";
      const request = Buffer.concat([Buffer.from((4 + cmd.length).toString(16).padStart(4, "0") + cmd + "0000"), pack]);
      const result = await server.receive(request, base);
      assert.equal(result.sha, sha);
      assert.match(result.report.toString(), /ok refs\/heads\/main/);
      assert.equal((await server.command(["show", "HEAD:AGENTS.md"])).toString(), "Instructions\n");
    });
  });
});

test("receive refuses a small pack whose objects inflate past the repository limit", async () => {
  const signal = new AbortController().signal;
  const prior = process.env.FOLDRUN_GIT_REPO_BYTES;
  process.env.FOLDRUN_GIT_REPO_BYTES = String(1 << 20);
  try {
    await withGit(null, signal, async server => {
      const tree = (await server.command(["mktree"], Buffer.alloc(0))).toString().trim();
      const base = (await server.command(["commit-tree", tree, "-m", "First"])).toString().trim();
      await server.command(["update-ref", "refs/heads/main", base]);
      await withGit(null, signal, async client => {
        await client.restore(await server.bundle(), base);
        // 3 MiB of zeros packs to a few KiB: under push_bytes, past repo_bytes once inflated.
        const blob = (await client.command(["hash-object", "-w", "--stdin"], Buffer.alloc(3 << 20))).toString().trim();
        const nextTree = (await client.command(["mktree"], Buffer.from("100644 blob " + blob + "\tbig.bin\n"))).toString().trim();
        const sha = (await client.command(["commit-tree", nextTree, "-p", base, "-m", "Big"])).toString().trim();
        const pack = await client.command(["pack-objects", "--stdout", "--revs"], Buffer.from(sha + "\n^" + base + "\n"));
        assert.ok(pack.length < 64 << 10);
        for (const [old, ref] of [[base, "refs/heads/main"], ["0".repeat(40), "refs/agents/bomb"]]) {
          const cmd = old + " " + sha + " " + ref + "\0report-status\n";
          const request = Buffer.concat([Buffer.from((4 + cmd.length).toString(16).padStart(4, "0") + cmd + "0000"), pack]);
          await assert.rejects(server.receive(request, base), (err: Error & { status?: number }) => err.status === 413 && /size limit/.test(err.message), ref);
          // A refused request's private repository is thrown away; this one is reused.
          await server.command(["update-ref", "refs/heads/main", base]);
        }
      });
    });
  } finally {
    if (prior === undefined) delete process.env.FOLDRUN_GIT_REPO_BYTES; else process.env.FOLDRUN_GIT_REPO_BYTES = prior;
  }
});

test("organization Git is off unless git.enabled says on", async () => {
  const { gitEnabled, assertGitEnabled } = await import("../src/git-rpc.ts");
  const prior = process.env.FOLDRUN_GIT_ENABLED;
  try {
    delete process.env.FOLDRUN_GIT_ENABLED;
    assert.equal(gitEnabled(), false);
    assert.throws(() => assertGitEnabled(), (err: Error & { status?: number }) => err.status === 404 && /turned off/.test(err.message));
    process.env.FOLDRUN_GIT_ENABLED = "1";
    assert.equal(gitEnabled(), true);
    assert.doesNotThrow(() => assertGitEnabled());
  } finally {
    if (prior === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = prior;
  }
});
