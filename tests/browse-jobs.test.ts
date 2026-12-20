// Browse jobs (FOL-313): a cloud browser call with no run — the input rules,
// the pod's answer read, and the worker's one-call-never-twice path, on fake
// cluster calls and the in-process store.
//
//   node --test tests/browse-jobs.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "./gvisor-env.ts";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-browse-jobs-"));
delete process.env.FOLDRUN_DATABASE_URL;

const bj = await import("../src/browse-jobs.ts");

const line = (o: object) => JSON.stringify(o);
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const OK_LINES = [line({ t: "start" }), line({ t: "out", d: b64("# Example\n\nHello.") }), line({ t: "exit", code: 0 })];

test("input: a url, up to five flat steps of the fixed list, a mode — nothing that runs code, reaches files or branches", () => {
  const ok = bj.checkBrowseInput({ url: "https://example.com/a", steps: [{ click: "text=More" }, { fill: "#q", text: "x" }, { press: "", key: "Enter" }, { wait: 1500 }], mode: "text", allowed_domains: ["example.com"] });
  assert.ok("input" in ok, JSON.stringify(ok));
  assert.deepEqual(ok.input, { url: "https://example.com/a", mode: "text", steps: [{ click: "text=More" }, { fill: "#q", text: "x" }, { press: "", key: "Enter" }, { wait: 1500 }], allowedDomains: ["example.com"] });
  assert.equal((bj.checkBrowseInput({ url: "https://example.com" }) as { input: { mode: string } }).input.mode, "markdown");
  const refused = [
    {},
    { url: "file:///etc/passwd" },
    { url: "https://example.com:8443/" },
    { url: "https://user:pw@example.com/" },
    { url: "https://example.com", mode: "pdf" },
    { url: "https://example.com", steps: Array(6).fill({ click: "a" }) },
    { url: "https://example.com", steps: [{ eval: "document.cookie" }] },
    { url: "https://example.com", steps: [{ if: { expect: "a" }, then: [] }] },
    { url: "https://example.com", steps: [{ upload: "#f", file: "outputs/x" }] },
    { url: "https://example.com", steps: [{ download: "a", to: "outputs/x" }] },
    { url: "https://example.com", steps: [{ cookie: "s", value: "v" }] },
    { url: "https://example.com", steps: [{ wait: "fn", js: "1" }] },
    { url: "https://example.com", steps: [{ wait: 60_000 }] },
    { url: "https://example.com", steps: [{ goto: "http://169.254.169.254:8080/" }] },
    { url: "https://example.com", steps: [{ click: "a", fill: "b" }] },
    { url: "https://example.com", steps: [{ click: { nested: true } }] },
    { url: "https://example.com", allowed_domains: ["bad domain"] },
  ];
  for (const r of refused) assert.ok("error" in bj.checkBrowseInput(r), JSON.stringify(r));
});

test("argv: built from the typed input alone", () => {
  const { input } = bj.checkBrowseInput({ url: "https://example.com", steps: [{ click: "a" }], blocked_domains: ["ads.example"] }) as { input: import("../src/browse-jobs.ts").BrowseInput };
  assert.deepEqual(bj.programCall(input), {
    argv: ["--url", "https://example.com/", "--mode", "markdown", "--actions", '[{"click":"a"}]'],
    env: { FOLDRUN_BROWSER_HEADLESS: "true" },
  });
  // The domain rules are the lease's, on every connection, never a browser setting.
  assert.deepEqual(bj.leaseGrantOf(input, 5).network, { level: "open", hosts: [], deny: ["*.ads.example"] });
  const { input: only } = bj.checkBrowseInput({ url: "https://a.example", allowed_domains: ["a.example"] }) as { input: import("../src/browse-jobs.ts").BrowseInput };
  assert.deepEqual(bj.leaseGrantOf(only, 5).network, { level: "none", hosts: ["*.a.example"] });
  assert.equal(bj.leaseGrantOf(only, 5).purpose, "browse-job");
});

test("the pod's answer: the page, a screenshot within its cap, a refusal, never started, cut off", () => {
  const input = { url: "https://example.com/", mode: "markdown" as const };
  assert.deepEqual(bj.readCallStream(OK_LINES, input), { result: { url: "https://example.com/", text: "# Example\n\nHello." } });
  const shot = { url: "https://example.com/", mode: "screenshot" as const };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual(bj.readCallStream([line({ t: "start" }), line({ t: "file", path: "agents/browse/outputs/page.png", d: b64(png) }), line({ t: "exit", code: 0 })], shot), { result: { url: "https://example.com/", screenshot: { media_type: "image/png", data: b64(png) } } });
  const big = Buffer.alloc(bj.LIMITS.screenshotBytes + 1);
  assert.equal((bj.readCallStream([line({ t: "start" }), line({ t: "file", path: "agents/browse/outputs/page.png", d: b64(big) }), line({ t: "exit", code: 0 })], shot) as { error: string }).error, "screenshot_too_large");
  assert.equal((bj.readCallStream([line({ t: "start" }), line({ t: "err", d: b64("net::ERR_NAME_NOT_RESOLVED\n") }), line({ t: "exit", code: 1 })], input) as { error: string; message: string }).error, "url_not_accessible");
  assert.equal((bj.readCallStream([line({ t: "refused" })], input) as { error: string }).error, "unavailable", "refused by the pod: never started");
  assert.equal((bj.readCallStream([], input) as { error: string }).error, "outcome_unknown", "answer lost after it was sent");
  const stepped = { url: "https://example.com/", mode: "markdown" as const, steps: [{ click: "a" }] };
  const timeout = [line({ t: "start" }), line({ t: "browser", event: { kind: "browse.timeout", phase: "actions" } }), line({ t: "exit", code: 1 })];
  assert.equal((bj.readCallStream(timeout, input) as { error: string }).error, "timeout");
  assert.equal((bj.readCallStream(timeout, stepped) as { error: string }).error, "outcome_unknown");
  assert.equal((bj.readCallStream([line({ t: "start" }), line({ t: "exit", code: 1 })], stepped) as { error: string }).error, "outcome_unknown", "a step failed after others may have acted");
  assert.equal((bj.readCallStream([line({ t: "start" }), line({ t: "out", d: b64("half") })], input) as { error: string }).error, "outcome_unknown", "cut off after it started");
});

function fakeDeps(o: { call?: (body: unknown, signal: AbortSignal) => Promise<string[]>; podError?: boolean } = {}) {
  const seen = { leases: [] as { tenant: string; jobId: string; expiresAt: number }[], released: 0, pods: [] as string[], deleted: [] as string[], calls: [] as unknown[] };
  const deps: import("../src/browse-jobs.ts").BrowseJobDeps = {
    async lease(l) {
      seen.leases.push(l);
      return { token: `tok-${l.jobId}`, release: async () => void seen.released++ };
    },
    async ensurePod(p) {
      if (o.podError) return { error: "no room" };
      seen.pods.push(p.job);
      return { pod: `pod-${p.job}` };
    },
    async deletePod(pod) {
      seen.deleted.push(pod);
      return 3;
    },
    async call({ body, signal }) {
      seen.calls.push(body);
      return o.call ? o.call(body, signal) : OK_LINES;
    },
    programSha: () => "sha-of-browse",
  };
  return { deps, seen };
}

const input = (url = "https://example.com/") => (bj.checkBrowseInput({ url }) as { input: import("../src/browse-jobs.ts").BrowseInput }).input;

test("a job end to end: claimed, one lease ending at its deadline, one pod, one call with the server's argv and sha, the answer; pod and lease gone", async () => {
  bj.resetBrowseJobsForTests();
  const { deps, seen } = fakeDeps();
  const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await bj.drainBrowseJobs(deps);
  const answer = await bj.waitBrowseJob(job.id);
  assert.deepEqual(answer, { ok: true, result: { url: "https://example.com/", text: "# Example\n\nHello." } });
  assert.equal(seen.leases.length, 1);
  assert.equal(seen.leases[0]!.expiresAt, job.deadline, "the lease ends at the job's deadline");
  assert.deepEqual(seen.calls, [{ budgetMs: bj.LIMITS.deadlineMs, argv: ["--url", "https://example.com/", "--mode", "markdown"], env: { FOLDRUN_BROWSER_HEADLESS: "true" }, cwd: "agents/browse", sha: "sha-of-browse", files: [] }]);
  // The answer is written first; the pod and the lease go right after.
  for (let i = 0; i < 20 && seen.released === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen.deleted, [`pod-${job.id}`]);
  assert.equal(seen.released, 1);
});

test("the call goes to the pod's own address when its start knew it — no DNS name to race (dev, 25 Nov 2026)", async () => {
  bj.resetBrowseJobsForTests();
  const { deps } = fakeDeps();
  const ips: (string | undefined)[] = [];
  const withIp: typeof deps = { ...deps, ensurePod: async (p) => ({ pod: `pod-${p.job}`, ip: "10.40.1.7" }), call: async (c) => (ips.push(c.ip), deps.call(c)) };
  const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await bj.drainBrowseJobs(withIp);
  assert.equal((await bj.waitBrowseJob(job.id)).ok, true);
  assert.deepEqual(ips, ["10.40.1.7"]);
  // Without one: no address passed, the name is used (browseJobDeps).
  bj.resetBrowseJobsForTests();
  const plain: (string | undefined)[] = [];
  const job2 = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await bj.drainBrowseJobs({ ...deps, call: async (c) => (plain.push(c.ip), deps.call(c)) });
  assert.equal((await bj.waitBrowseJob(job2.id)).ok, true);
  assert.deepEqual(plain, [undefined]);
});

test("limits: one live job per key, two per account", async () => {
  bj.resetBrowseJobsForTests();
  await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await assert.rejects(bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() }), (e: unknown) => (e as { code?: string }).code === "too_many_requests");
  await bj.queueBrowseJob({ tenant: "acme", keyId: "k2", input: input() });
  await assert.rejects(bj.queueBrowseJob({ tenant: "acme", keyId: "k3", input: input() }), (e: unknown) => (e as { code?: string }).code === "too_many_requests");
  await bj.queueBrowseJob({ tenant: "other", keyId: "k9", input: input() });
  const refused = await bj.runBrowse({ tenant: "acme", keyId: "k4", input: input() });
  assert.deepEqual(refused.ok ? null : refused.error, "too_many_requests");
});

test("plan limits, slice 2: past the plan's browsers at once a call waits for one of the account's own, never refused; two more may wait", async () => {
  bj.resetBrowseJobsForTests();
  bj.setBrowserCapForTests(async (t) => (t === "acme" ? 1 : null));
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { deps, seen } = fakeDeps({ call: async () => (await gate, OK_LINES) });
    const a = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    const b = await bj.queueBrowseJob({ tenant: "acme", keyId: "k2", input: input() });
    const c = await bj.queueBrowseJob({ tenant: "acme", keyId: "k3", input: input() });
    // 1 running + 2 waiting: the fourth is refused, as the line is full.
    await assert.rejects(bj.queueBrowseJob({ tenant: "acme", keyId: "k4", input: input() }), (e: unknown) => (e as { code?: string }).code === "too_many_requests");
    const other = await bj.queueBrowseJob({ tenant: "other", keyId: "k9", input: input() });
    void bj.drainBrowseJobs(deps);
    for (let i = 0; i < 50 && seen.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await bj.getBrowseJob(a.id))!.state, "sent", "the first takes the account's one browser");
    assert.equal((await bj.getBrowseJob(b.id))!.state, "queued", "the second waits");
    assert.equal((await bj.getBrowseJob(c.id))!.state, "queued");
    assert.equal((await bj.getBrowseJob(other.id))!.state, "sent", "another account is not held behind it");
    assert.equal(await bj.runningBrowseCount("acme"), 1);
    release();
    assert.equal((await bj.waitBrowseJob(a.id)).ok, true);
    assert.equal((await bj.waitBrowseJob(b.id)).ok, true, "the waiting one ran when the first ended");
    assert.equal((await bj.waitBrowseJob(c.id)).ok, true);
  } finally {
    bj.setBrowserCapForTests(null);
  }
});

test("plan limits, slice 2: an account whose plan cannot be read is let in at the install's figure and held at the claim; the others go on (Codex r1 #11)", async () => {
  bj.resetBrowseJobsForTests();
  bj.setBrowserCapForTests(async (t) => {
    if (t === "acme") throw new Error("operator state unreadable");
    return null;
  });
  try {
    const { deps } = fakeDeps();
    const a = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    const o = await bj.queueBrowseJob({ tenant: "other", keyId: "k9", input: input() });
    await bj.drainBrowseJobs(deps);
    assert.equal((await bj.waitBrowseJob(o.id)).ok, true);
    assert.equal((await bj.getBrowseJob(a.id))!.state, "queued", "held until its figure reads");
    bj.setBrowserCapForTests(async () => 1);
    await bj.drainBrowseJobs(deps);
    assert.equal((await bj.waitBrowseJob(a.id)).ok, true);
  } finally {
    bj.setBrowserCapForTests(null);
  }
});

test("plan limits, slice 2: a figure that is slow to read still lets the call start, from the last one read (Codex r4)", async () => {
  bj.resetBrowseJobsForTests();
  let reads = 0;
  bj.setBrowserCapForTests(async () => {
    reads++;
    await new Promise((r) => setTimeout(r, 3_500));
    return 1;
  });
  try {
    const { deps } = fakeDeps();
    const a = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() }); // admission waits out the first read: cached
    assert.equal(reads, 1);
    await bj.drainBrowseJobs(deps); // the claim's fresh read is late: the figure read at admission holds
    assert.equal((await bj.waitBrowseJob(a.id)).ok, true);
  } finally {
    bj.setBrowserCapForTests(null);
  }
});

test("plan limits, slice 2: unlimited browsers is none of the account's own, only the shared queue's bound (Codex r2 #3)", async () => {
  bj.resetBrowseJobsForTests();
  bj.setBrowserCapForTests(async () => "unlimited");
  try {
    for (let i = 0; i < 4; i++) await bj.queueBrowseJob({ tenant: "acme", keyId: `k${i}`, input: input() });
    assert.equal(await bj.runningBrowseCount("acme"), 0);
  } finally {
    bj.setBrowserCapForTests(null);
  }
});

test("a caller that leaves before the claim: cancelled, no pod made, no call sent", async () => {
  bj.resetBrowseJobsForTests();
  const { deps, seen } = fakeDeps();
  const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await bj.cancelBrowseJob(job.id);
  await bj.drainBrowseJobs(deps);
  assert.equal((await bj.getBrowseJob(job.id))!.state, "cancelled");
  assert.equal(seen.pods.length + seen.calls.length + seen.leases.length, 0);
});

test("a caller that leaves during the call: the call is aborted and the job is unknown — never sent again", async () => {
  bj.resetBrowseJobsForTests();
  let aborted = false;
  const { deps, seen } = fakeDeps({
    call: (_b, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve([line({ t: "start" })]);
        });
      }),
  });
  const ac = new AbortController();
  const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  const waiting = bj.waitBrowseJob(job.id, ac.signal);
  await bj.drainBrowseJobs(deps);
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  const answer = await waiting;
  assert.equal(answer.ok, false);
  // The worker notices within its two-second watch, aborts, and settles it.
  for (let i = 0; i < 40 && (await bj.getBrowseJob(job.id))!.state !== "unknown"; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(aborted, "the call was aborted");
  assert.equal((await bj.getBrowseJob(job.id))!.state, "unknown");
  assert.equal(seen.calls.length, 1);
  assert.equal(seen.deleted.length, 1);
});

test("a call the pod never started is a failure that cost nothing; a pod that cannot be made fails before any call", async () => {
  bj.resetBrowseJobsForTests();
  const a = fakeDeps({ call: async () => [line({ t: "refused" })] });
  const j1 = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await bj.drainBrowseJobs(a.deps);
  assert.deepEqual(await bj.waitBrowseJob(j1.id), { ok: false, error: "unavailable", message: "the browser call did not start" });
  const b = fakeDeps({ podError: true });
  const j2 = await bj.queueBrowseJob({ tenant: "acme", keyId: "k2", input: input() });
  await bj.drainBrowseJobs(b.deps);
  const answer = await bj.waitBrowseJob(j2.id);
  assert.equal(answer.ok ? "" : answer.error, "unavailable");
  assert.equal(b.seen.calls.length, 0);
  for (let i = 0; i < 20 && b.seen.released === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(b.seen.released, 1, "the lease is released");
});

test("a worker lost after the call was sent: the sweep makes it unknown, and nothing sends it again", async () => {
  bj.resetBrowseJobsForTests();
  const { deps, seen } = fakeDeps({ call: () => new Promise(() => {}) });
  const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() }, Date.now() - bj.LIMITS.startMs + 200);
  void bj.drainBrowseJobs(deps);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await bj.getBrowseJob(job.id))!.state, "sent");
  assert.equal(await bj.sweepBrowseJobs(Date.now() + 60_000), 1);
  assert.equal((await bj.getBrowseJob(job.id))!.state, "unknown");
  await bj.drainBrowseJobs(deps);
  assert.equal(seen.calls.length, 1, "sent once");
  assert.equal(bj.answerOf((await bj.getBrowseJob(job.id))!).ok, false);
});

test("an Idempotency-Key makes one job: a second queue with it is refused as duplicate and finds the first", async () => {
  bj.resetBrowseJobsForTests();
  const j = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input(), invocation: "idem-1" });
  await assert.rejects(bj.queueBrowseJob({ tenant: "acme", keyId: "k2", input: input(), invocation: "idem-1" }), (e: unknown) => (e as { code?: string }).code === "duplicate");
  assert.equal((await bj.findBrowseJob("acme", "idem-1"))!.id, j.id);
  assert.equal(await bj.findBrowseJob("other", "idem-1"), null);
});

test("a caller already gone queues nothing; one gone right after queueing cancels the job before any pod", async () => {
  bj.resetBrowseJobsForTests();
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(await bj.runBrowse({ tenant: "acme", keyId: "k1", input: input(), signal: ac.signal }), { ok: false, error: "unavailable", message: "the caller went away" });
  assert.equal((await bj.liveBrowseJobIds()).size, 0);
  const j = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
  await bj.waitBrowseJob(j.id, ac.signal);
  assert.equal((await bj.getBrowseJob(j.id))!.state, "cancelled");
});

test("a waiter past the deadline of a sent call is told outcome_unknown, never timeout", async () => {
  bj.resetBrowseJobsForTests();
  const { deps } = fakeDeps({ call: () => new Promise(() => {}) });
  // Queued so its start deadline is now and its call has 300 ms left.
  const was = bj.LIMITS.deadlineMs;
  bj.LIMITS.deadlineMs = 300;
  try {
    const live = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() }, Date.now() - bj.LIMITS.startMs + 100);
    void bj.drainBrowseJobs(deps);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await bj.getBrowseJob(live.id))!.state, "sent");
    const answer = await bj.waitBrowseJob(live.id);
    assert.equal(answer.ok ? "" : answer.error, "outcome_unknown");
  } finally {
    bj.LIMITS.deadlineMs = was;
  }
});

test("the shared queue is capped across accounts", async () => {
  bj.resetBrowseJobsForTests();
  for (let i = 0; i < bj.LIMITS.liveJobsTotal; i++) await bj.queueBrowseJob({ tenant: `t${i}`, keyId: `k${i}`, input: input() });
  await assert.rejects(bj.queueBrowseJob({ tenant: "fresh", keyId: "kf", input: input() }), (e: unknown) => (e as { code?: string }).code === "too_many_requests");
});

test("runBrowse with an invocation: a retry replays the first answer (marked replayed); another input under the same key is refused; a waiter that leaves a replay does not cancel the job", async () => {
  bj.resetBrowseJobsForTests();
  const { deps, seen } = fakeDeps();
  const first = bj.runBrowse({ tenant: "acme", keyId: "k1", input: input(), invocation: "k1||r1" });
  await new Promise((r) => setTimeout(r, 20));
  const ac = new AbortController();
  const replayLeaving = bj.runBrowse({ tenant: "acme", keyId: "k1", input: input(), invocation: "k1||r1", signal: ac.signal });
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await replayLeaving;
  await bj.drainBrowseJobs(deps);
  const a = await first;
  assert.equal(a.ok, true, JSON.stringify(a));
  const again = await bj.runBrowse({ tenant: "acme", keyId: "k1", input: input(), invocation: "k1||r1" });
  assert.deepEqual(again.ok && again.replayed, true);
  const other = await bj.runBrowse({ tenant: "acme", keyId: "k1", input: input("https://other.example/"), invocation: "k1||r1" });
  assert.equal(other.ok ? "" : other.error, "invalid_tool_input");
  assert.equal(seen.calls.length, 1);
});

test("after steps, a missing or oversized screenshot is unknown; a blocked domain with a trailing dot is still refused at the lease", () => {
  const shot = { url: "https://example.com/", mode: "screenshot" as const, steps: [{ click: "a" }] };
  assert.equal((bj.readCallStream([line({ t: "start" }), line({ t: "exit", code: 0 })], shot) as { error: string }).error, "outcome_unknown");
  const { input: dotted } = bj.checkBrowseInput({ url: "https://a.example", blocked_domains: ["Ads.Example."] }) as { input: import("../src/browse-jobs.ts").BrowseInput };
  assert.deepEqual(bj.leaseGrantOf(dotted, 5).network.deny, ["*.ads.example"]);
});

test("a replay matches the same input whatever order its members came back in", async () => {
  bj.resetBrowseJobsForTests();
  const a = (bj.checkBrowseInput({ url: "https://example.com/", steps: [{ fill: "#q", text: "x" }] }) as { input: import("../src/browse-jobs.ts").BrowseInput }).input;
  await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: a, invocation: "inv-order" });
  const reordered = { ...a, steps: [{ text: "x", fill: "#q" }] };
  const ac = new AbortController();
  const p = bj.replayBrowse("acme", "inv-order", reordered, ac.signal);
  ac.abort();
  const r = await p;
  assert.notEqual(r && !r.ok ? r.error : "", "invalid_tool_input");
  assert.equal(await bj.replayBrowse("acme", "none-such", a), null);
});

test("a job pod's deadline is a whole number of seconds (Kubernetes refuses a fraction)", async () => {
  const { browsePodManifest } = await import("../src/browse-service.ts");
  const m = browsePodManifest({ token: "t".repeat(40), seg: "acme", job: "bj-1", configMap: "cm", deadlineSec: 43.725 }) as { spec: { activeDeadlineSeconds: number } };
  assert.equal(m.spec.activeDeadlineSeconds, 43);
});

// FOL-718 (owner, 3 Dec 2026: "wait for the machine"): a cold runner node takes
// ~80 s, more than the call's 45 s; the start has its own allowance.
async function withLimits<T>(l: { startMs: number; deadlineMs: number }, fn: () => Promise<T>): Promise<T> {
  const was = { startMs: bj.LIMITS.startMs, deadlineMs: bj.LIMITS.deadlineMs };
  Object.assign(bj.LIMITS, l);
  try {
    return await fn();
  } finally {
    Object.assign(bj.LIMITS, was);
  }
}

test("a browser that takes longer to start than the call's own time still answers (a cold machine, FOL-718)", async () => {
  bj.resetBrowseJobsForTests();
  await withLimits({ startMs: 900, deadlineMs: 200 }, async () => {
    const { deps } = fakeDeps();
    const slow: typeof deps = { ...deps, ensurePod: async (p) => (await new Promise((r) => setTimeout(r, 450)), deps.ensurePod(p)) };
    const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    await bj.drainBrowseJobs(slow);
    const answer = await bj.waitBrowseJob(job.id);
    assert.deepEqual(answer, { ok: true, result: { url: "https://example.com/", text: "# Example\n\nHello." } }, "a 450 ms start is past the 200 ms call time, inside the 900 ms start allowance");
  });
});

test("the pod is told to be ready by the start deadline and to live to the job's deadline; the call keeps its own time after", async () => {
  bj.resetBrowseJobsForTests();
  await withLimits({ startMs: 600, deadlineMs: 250 }, async () => {
    const seen: { untilMs?: number; deadlineSec: number }[] = [];
    let aborted = 0;
    const { deps } = fakeDeps({ call: (_b, signal) => new Promise((resolve) => signal.addEventListener("abort", () => ((aborted = Date.now()), resolve([])), { once: true })) });
    const watched: typeof deps = { ...deps, ensurePod: async (p) => (seen.push({ untilMs: p.untilMs, deadlineSec: p.deadlineSec }), deps.ensurePod(p)) };
    const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    const sentAt = Date.now();
    await bj.drainBrowseJobs(watched);
    for (let i = 0; i < 60 && !aborted; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(seen[0]!.untilMs, job.deadline - 250, "ready by the deadline less the call's time");
    assert.ok(seen[0]!.deadlineSec > 0.6, `the pod lives to the job's deadline (${seen[0]!.deadlineSec} s)`);
    const callMs = aborted - sentAt;
    assert.ok(callMs >= 200 && callMs < 600, `a sent call is cut at its own 250 ms, not the job's 850 ms (${callMs} ms)`);
    assert.equal((await bj.getBrowseJob(job.id))!.state, "unknown");
  });
});

test("a start that runs past the start deadline fails free, before anything is sent", async () => {
  bj.resetBrowseJobsForTests();
  await withLimits({ startMs: 200, deadlineMs: 5_000 }, async () => {
    const { deps, seen } = fakeDeps();
    const stuck: typeof deps = { ...deps, ensurePod: (p) => new Promise((resolve) => p.signal!.addEventListener("abort", () => resolve({ error: "never ready", reason: "never_ready" }), { once: true })) };
    const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    const t0 = Date.now();
    await bj.drainBrowseJobs(stuck);
    for (let i = 0; i < 50 && !["failed", "unknown", "done"].includes((await bj.getBrowseJob(job.id))!.state); i++) await new Promise((r) => setTimeout(r, 20));
    const j = (await bj.getBrowseJob(job.id))!;
    assert.equal(j.state, "failed");
    assert.ok(Date.now() - t0 < 2_000, "cut at the start deadline, not at the job's");
    assert.equal(seen.calls.length, 0, "nothing sent");
  });
});

test("sendBy: a row with the one 45 s deadline of before FOL-718 keeps it whole; a new row's start ends a call's time before its deadline", () => {
  const now = 1_000_000;
  assert.equal(bj.sendBy({ createdAt: now, deadline: now + 45_000 }), now + 45_000);
  assert.equal(bj.sendBy({ createdAt: now, deadline: now + bj.LIMITS.startMs + bj.LIMITS.deadlineMs }), now + bj.LIMITS.startMs);
});

test("a caller that waits in silence keeps the one 45 s deadline of before; no caller asks past the setting (FOL-718)", async () => {
  await withLimits({ startMs: 120_000, deadlineMs: 45_000 }, async () => {
    bj.resetBrowseJobsForTests();
    const now = Date.now();
    const quiet = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input(), startMs: bj.LIMITS.quietStartMs }, now);
    assert.equal(quiet.deadline - now, 45_000, "start and call share 45 s, as before");
    assert.equal(bj.sendBy(quiet), quiet.deadline, "a quiet job may be sent until its deadline, as before");
    bj.resetBrowseJobsForTests();
    const asked = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input(), startMs: 10 * 60_000 }, now);
    assert.equal(asked.deadline - now, 165_000, "a caller cannot ask past the setting");
  });
});

test("FOLDRUN_BROWSE_START_S: whole seconds 1 to 600, anything else the default", () => {
  assert.equal(bj.startSetting("90", 120_000), 90_000);
  assert.equal(bj.startSetting("10", 120_000), 10_000);
  for (const bad of ["Infinity", "0", "1", "9", "-5", "1.5", "601", "abc", undefined]) assert.equal(bj.startSetting(bad, 120_000), 120_000, String(bad));
});

test("a pod made ready after the start deadline is never called: the job fails free (Codex, FOL-718)", async () => {
  bj.resetBrowseJobsForTests();
  await withLimits({ startMs: 150, deadlineMs: 5_000 }, async () => {
    const { deps, seen } = fakeDeps();
    // Ready late and deaf to the abort: the worker must still not send.
    const late: typeof deps = { ...deps, ensurePod: async (p) => (await new Promise((r) => setTimeout(r, 300)), deps.ensurePod(p)) };
    const job = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    await bj.drainBrowseJobs(late);
    for (let i = 0; i < 50 && !["failed", "unknown", "done"].includes((await bj.getBrowseJob(job.id))!.state); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await bj.getBrowseJob(job.id))!.state, "failed");
    assert.equal(seen.calls.length, 0, "nothing sent");
  });
});

test("a queued job that can no longer start holds no slot and the sweep ends it; a running one keeps its slot to its deadline (Codex, FOL-718)", async () => {
  await withLimits({ startMs: 120_000, deadlineMs: 45_000 }, async () => {
    bj.resetBrowseJobsForTests();
    // Queued so its start deadline passed a moment ago; its job deadline is still ahead.
    const stale = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() }, Date.now() - 120_000 - 50);
    const fresh = await bj.queueBrowseJob({ tenant: "acme", keyId: "k1", input: input() });
    assert.notEqual(fresh.id, stale.id, "the key's one slot is free again");
    assert.equal((await bj.getBrowseJob(stale.id))!.state, "failed", "ended before its slot was reused: no worker can claim it now");
    assert.equal(await bj.sweepBrowseJobs(Date.now() + 11_000), 0, "nothing left for the sweep");
    assert.equal((await bj.getBrowseJob(fresh.id))!.state, "queued");
    // A running row past its start deadline may still be sent by an older worker (a rollout): it keeps its slot.
    bj.resetBrowseJobsForTests();
    const run = await bj.queueBrowseJob({ tenant: "acme", keyId: "k2", input: input() }, Date.now() - 120_000 - 50);
    bj.markRunningForTests(run.id);
    await assert.rejects(bj.queueBrowseJob({ tenant: "acme", keyId: "k2", input: input() }), (e: unknown) => (e as { code?: string }).code === "too_many_requests");
  });
});

test("a browse job's pod carries the call's time as its own cap", async () => {
  const { browsePodManifest } = await import("../src/browse-service.ts");
  const env = (m: object) => ((m as { spec: { containers: { env: { name: string; value: string }[] }[] } }).spec.containers[0]!.env);
  const job = browsePodManifest({ token: "t".repeat(40), seg: "acme", job: "bj-1", configMap: "cm", deadlineSec: 165, callMs: 50_000 });
  assert.equal(env(job).find((e) => e.name === "FOLDRUN_BROWSE_CALL_MS")?.value, "50000");
  const step = browsePodManifest({ token: "t".repeat(40), seg: "acme", runPod: "run-1", configMap: "cm", deadlineSec: 165, callMs: 50_000 });
  assert.equal(env(step).find((e) => e.name === "FOLDRUN_BROWSE_CALL_MS"), undefined, "a step's browse pod keeps its own timer");
});

test("wantsKeepAlive: only Foldrun-Keepalive: json asks for a kept-alive JSON reply (FOL-719)", async () => {
  const { wantsKeepAlive } = await import("../src/gateway-door.ts");
  const req = (h: Record<string, string | string[]>) => ({ headers: h }) as unknown as import("node:http").IncomingMessage;
  assert.equal(wantsKeepAlive(req({ "foldrun-keepalive": "json" })), true);
  assert.equal(wantsKeepAlive(req({ "foldrun-keepalive": " JSON " })), true);
  assert.equal(wantsKeepAlive(req({ "foldrun-keepalive": ["x", "json"] })), true);
  assert.equal(wantsKeepAlive(req({ "foldrun-keepalive": "1" })), false);
  assert.equal(wantsKeepAlive(req({})), false);
});

test("direct jobs keep their engine choice and return a validated launch beside unchanged output", () => {
  const url = "https://example.com/";
  const checked = bj.checkBrowseInput({ url, browser: "chrome", version: "stable" });
  assert.ok("input" in checked);
  const call = bj.programCall(checked.input);
  assert.deepEqual(call.argv.slice(-2), ["--engine", "chrome"]);
  assert.equal(call.env.FOLDRUN_BROWSER_VERSION, "stable");
  assert.ok("error" in bj.checkBrowseInput({ url, engine: "chrome", browser: "chromium" }));
  const browser = { kind: "browser.launch", requestedEngine: "chrome", engine: "chromium", version: "153.0", fallbackReason: "architecture" };
  const record = line({ t: "browser", event: { ...browser, private: "discard" } });
  assert.deepEqual(bj.readCallStream([record, ...OK_LINES], { url }), { result: { url, text: "# Example\n\nHello.", browser } });
  const screenshot = { media_type: "image/png", data: b64("PNG") };
  assert.deepEqual(bj.readCallStream([record, line({ t: "file", path: "outputs/page.png", d: screenshot.data }), ...OK_LINES], { url, mode: "screenshot" }), { result: { url, screenshot, browser } });
});
