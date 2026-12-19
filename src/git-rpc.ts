import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { processState } from "../../foldrun-core/src/process-state.ts";
import { setting } from "./settings.ts";

export const gitLimit = (key: "repo_bytes" | "push_bytes" | "request_ms" | "concurrency") => Number(setting("git." + key));
export class GitRefusal extends Error {
  readonly status: number;
  constructor(message: string, status = 422) { super(message); this.status = status; }
}
/** git.enabled: the built-in repository's customer doors (clone, push, land, push deploy, clone URL). */
export const gitEnabled = () => setting("git.enabled") === true;
export function assertGitEnabled() {
  if (!gitEnabled()) throw new GitRefusal("Organization Git is turned off on this install", 404);
}
const pod = processState("organization-git", () => ({ active: 0, scratch: undefined as Promise<string> | undefined }));

export const agentRef = /^refs\/agents\/[a-zA-Z0-9_-]{1,128}$/;

function parseReceive(body: Buffer, expected: string | null) {
  let cursor = 0;
  let next: { old: string; sha: string; ref: string } | undefined;
  while (cursor + 4 <= body.length) {
    const header = body.toString("ascii", cursor, cursor + 4);
    if (!/^[0-9a-f]{4}$/.test(header)) break;
    const length = parseInt(header, 16);
    if (length === 0 && next) return next;
    if (length < 5 || cursor + length > body.length) break;
    const line = body.subarray(cursor + 4, cursor + length).toString("utf8").split("\0")[0].trimEnd();
    const command = /^([a-f0-9]{40}) ([a-f0-9]{40}) (\S+)$/.exec(line);
    if (next || !command || (command[3] !== "refs/heads/main" && !agentRef.test(command[3])) || /^0+$/.test(command[2])) throw new GitRefusal("Push one fast-forward of main or an agent ref");
    if (command[3] === "refs/heads/main" && command[1] !== (expected ?? "0".repeat(40))) throw new GitRefusal("Pull first, then retry", 409);
    next = { old: command[1], sha: command[2], ref: command[3] };
    cursor += length;
  }
  throw new GitRefusal("Invalid Git receive request");
}

export function receiveCommand(body: Buffer, expected: string | null) { return parseReceive(body, expected).sha; }

async function scratchRoot() {
  const temp = os.tmpdir();
  for (const entry of await fs.readdir(temp, { withFileTypes: true })) {
    const match = /^foldrun-org-git-(\d+)-[a-zA-Z0-9]+$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const pid = Number(match[1]);
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      const abandoned = path.join(temp, entry.name);
      const stat = await fs.lstat(abandoned).catch(() => null);
      if (stat?.isDirectory() && stat.uid === process.getuid?.()) await fs.rm(abandoned, { recursive: true, force: true });
    }
  }
  return fs.mkdtemp(path.join(temp, "foldrun-org-git-" + process.pid + "-"));
}

export async function withGit<T>(protocol: string | null, disconnect: AbortSignal, run: (git: PrivateGit) => Promise<T>) {
  if (pod.active >= gitLimit("concurrency")) throw new GitRefusal("Git is busy. Retry shortly.", 503);
  pod.active++;
  let home: string | undefined;
  try {
    const signal = AbortSignal.any([disconnect, AbortSignal.timeout(gitLimit("request_ms"))]);
    pod.scratch ??= scratchRoot().catch(error => { pod.scratch = undefined; throw error; });
    home = await fs.mkdtemp(path.join(await pod.scratch, "request-"));
    const git = new PrivateGit(home, signal, protocol === "version=2");
    await git.init();
    return await run(git);
  } finally {
    try { if (home) await fs.rm(home, { recursive: true, force: true }); }
    finally { pod.active--; }
  }
}

export class PrivateGit {
  readonly repo: string;
  readonly home: string;
  readonly signal: AbortSignal;
  readonly v2: boolean;
  constructor(home: string, signal: AbortSignal, v2: boolean) {
    this.home = home; this.signal = signal; this.v2 = v2;
    this.repo = path.join(home, "repo");
  }
  async init() {
    const empty = path.join(this.home, "empty");
    await fs.mkdir(empty, { mode: 0o500 });
    await fs.mkdir(this.repo);
    await this.command(["init", "--bare", "--initial-branch=main", "--template=" + empty, "."]);
    for (const [key, value] of Object.entries({
      "core.hooksPath": empty, "receive.fsckObjects": "true", "transfer.fsckObjects": "true",
      "receive.fsck.gitmodulesUrl": "error", "receive.fsck.gitmodulesPath": "error", "receive.fsck.gitmodulesSymlink": "error",
      "receive.advertisePushOptions": "false", "receive.denyDeletes": "true", "receive.denyNonFastForwards": "true",
      "receive.maxInputSize": String(gitLimit("push_bytes")), "uploadpack.allowRefInWant": "false",
      "gc.auto": "0", "maintenance.auto": "false", "user.name": "Foldrun", "user.email": "git@localhost",
    })) await this.command(["config", "--local", key, value]);
  }
  command(args: string[], input?: Buffer, maxOutput = gitLimit("repo_bytes") * 2, onConflict?: () => void): Promise<Buffer> {
    this.signal.throwIfAborted();
    const child = spawn("git", args, {
      cwd: this.repo, detached: process.platform !== "win32",
      env: { NODE_ENV: "production", PATH: "/usr/bin:/bin", HOME: this.home, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_ATTR_NOSYSTEM: "1",
        ...(this.v2 && { GIT_PROTOCOL: "version=2" }) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let error: Error | undefined;
      const kill = () => {
        if (!child.pid) return;
        try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL"); } catch { /* already exited */ }
      };
      this.signal.addEventListener("abort", kill, { once: true });
      if (this.signal.aborted) kill();
      child.stdout.on("data", (part: Buffer) => {
        total += part.length;
        if (total <= maxOutput) chunks.push(part);
        else { error = new GitRefusal("Repository exceeds size limit", 413); kill(); }
      });
      child.stderr.resume();
      child.stdin.on("error", (err: NodeJS.ErrnoException) => { if (err.code !== "EPIPE") { error = err; kill(); } });
      child.on("error", err => { error = err; });
      child.once("close", code => {
        this.signal.removeEventListener("abort", kill);
        if (code === 1) onConflict?.();
        if (error || this.signal.aborted || (code !== 0 && !(onConflict && code === 1))) reject(error ?? new Error("Git " + args[0] + " failed"));
        else resolve(Buffer.concat(chunks));
      });
      child.stdin.end(input);
    });
  }
  async restore(bytes: Buffer, sha: string) {
    const file = path.join(this.home, "pinned.bundle");
    await fs.writeFile(file, bytes);
    await this.command(["bundle", "unbundle", file]);
    const refs = (await this.command(["bundle", "list-heads", file])).toString().trim();
    const commands = (await this.command(["for-each-ref", "--format=delete %(refname)", "refs/agents/"])).toString().trim();
    if (commands) await this.command(["update-ref", "--stdin"], Buffer.from(commands + "\n"));
    const entries = refs.split("\n").map(line => line.split(" "));
    if (!entries.some(([oid, ref]) => ref === "refs/heads/main" && oid === sha) ||
        entries.some(([oid, ref]) => !/^[a-f0-9]{40}$/.test(oid) || (ref !== "refs/heads/main" && !agentRef.test(ref)))) throw new Error("Invalid pinned bundle");
    await this.command(["update-ref", "--stdin"], Buffer.from(entries.map(([oid, ref]) => "update " + ref + " " + oid + "\n").join("")));
  }
  async bundle() {
    const file = path.join(this.home, "publish.bundle");
    await this.command(["bundle", "create", file, "refs/heads/main", "--glob=refs/agents/*"]);
    if ((await fs.stat(file)).size > gitLimit("repo_bytes")) throw new GitRefusal("Organization repository exceeds size limit", 413);
    return fs.readFile(file);
  }
  // receive.maxInputSize bounds the pack as sent, not what its objects inflate
  // to: a few KiB of zeros can be a blob of gigabytes, which a later land's
  // merge-tree or a deploy reads whole. Nothing is published before this passes.
  private async inflatedWithin(sha: string, old: string, ref: string) {
    const limit = gitLimit("repo_bytes");
    const objects = await this.command(["rev-list", "--objects", "--no-object-names", sha, "--not",
      ...(/^0+$/.test(old) ? [] : [old]), ...(ref === "refs/heads/main" ? [] : ["--branches"]), "--exclude=" + ref, "--glob=refs/agents/*"]);
    if (!objects.length) return;
    const sizes = (await this.command(["cat-file", "--batch-check=%(objectsize)"], objects)).toString().trim().split("\n");
    let total = 0;
    for (const line of sizes) {
      const size = Number(line);
      total += size;
      if (!Number.isFinite(size) || size > limit || total > limit * 2) throw new GitRefusal("Push exceeds the repository size limit once unpacked", 413);
    }
  }
  async receive(body: Buffer, base: string) {
    const update = parseReceive(body, base);
    const { sha, ref } = update;
    if (ref !== "refs/heads/main") {
      const existing = (await this.command(["for-each-ref", "--format=%(objectname)", ref])).toString().trim();
      if ((existing || "0".repeat(40)) !== update.old) throw new GitRefusal("Agent ref changed. Refresh the ref and retry.", 409);
    }
    const report = await this.command(["receive-pack", "--stateless-rpc", "."], body, 1 << 20);
    const actual = (await this.command(["for-each-ref", "--format=%(objecttype) %(objectname)", ref])).toString().trim();
    if (actual !== "commit " + sha) throw new GitRefusal("Push refused. Pull first and check the files in the commit.", 409);
    await this.inflatedWithin(sha, update.old, ref);
    if (!/^0+$/.test(update.old)) {
      let divergent = false;
      await this.command(["merge-base", "--is-ancestor", update.old, sha], undefined, undefined, () => { divergent = true; });
      if (divergent) throw new GitRefusal("Push must extend the previous commit on this ref", 409);
    }
    return { ...update, report };
  }
}
