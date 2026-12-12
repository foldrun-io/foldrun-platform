// The gate between a trigger firing and a run existing, and the schedule's
// answer to a fire it slept through.
//
//   node --test tests/trigger-gate.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseFlow, type FlowInfo, type RunRecord } from "../../foldrun-core/src/store.ts";
import { admitTrigger, dueDebounced, fireBurst, pauseReason, quarantineReason, resetTriggerState, rollbackTrigger, startDelivery, deliveryRequest, noteRunStarted, unwrittenFailure } from "../src/trigger-gate.ts";
import { writeRun, listRunSummaries } from "../../foldrun-core/src/store.ts";
import { findDueFlows, parseCron, lastFireIn } from "../src/scheduler.ts";
import { setPaused } from "../src/admin.ts";

/** A workspace on disk with the flows and runs a case needs. */
function workspace(flows: Record<string, string>, runs: RunRecord[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gate-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const ws = path.join(root, "acme/workspaces/desk");
  fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  for (const [name, body] of Object.entries(flows)) fs.writeFileSync(path.join(ws, "flows", `${name}.md`), body);
  for (const run of runs) fs.writeFileSync(path.join(ws, "runs", `${run.id}.json`), JSON.stringify(run));
  void resetTriggerState();
  return {
    done() {
      if (prev === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = prev;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const flow = (frontmatter: string): FlowInfo =>
  parseFlow("orders.md", `---\nname: orders\ntrigger: webhook\n${frontmatter}\n---\n\n1. [[a]] — go\n`);

const ranAt = (id: string, status: RunRecord["status"], minutesAgo: number, startedBy?: string): RunRecord => ({
  id,
  flow: "orders",
  status,
  startedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  finishedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  ...(startedBy ? { startedBy } : {}),
  steps: [],
});

// ---------------------------------------------------------- idempotency

/** Start an admitted delivery as the doors do: at most one run under its request id. */
async function start(f: FlowInfo, key: string, now?: number, fail?: Error) {
  const gate = await admitTrigger("acme", "desk", f, { deliveryKey: key, ...(now ? { now } : {}) });
  if (!gate.admit) return gate;
  assert.equal(gate.request, deliveryRequest(f.name, key));
  return startDelivery("acme", "desk", f, gate.request!, async (id) => {
    await new Promise((r) => setTimeout(r, 5));
    if (fail) throw fail;
    const run = { ...ranAt(id, "running", 0), flow: f.name, request: gate.request } as RunRecord;
    writeRun("acme", "desk", run);
    await noteRunStarted("acme", "desk", f.name, now ?? Date.now()); // as enqueueFlowRun does once queued
    return run;
  });
}
const runsOf = (f: FlowInfo) => listRunSummaries("acme", "desk").filter((r) => r.flow === f.name).length;

/** Fire every due burst as the scheduler does: each run made under the burst's own request id. */
async function fireDue(now: number, fail?: Error) {
  const out: string[] = [];
  for (const b of await dueDebounced(now)) {
    out.push(
      await fireBurst(b, async (id, request) => {
        if (fail) throw fail;
        const run = { ...ranAt(id, "running", 0), flow: b.flow, request } as RunRecord;
        writeRun("acme", "desk", run);
        return run;
      }, now),
    );
  }
  return out;
}

/** A tick that takes the due burst and makes its run, then dies before letting it go. */
async function tickThatDiesAfterMake(now: number) {
  const { sealBurst } = await import("../src/flow-state.ts");
  const { startOnce } = await import("../src/run-requests.ts");
  const [b] = await dueDebounced(now);
  const taken = b.firing ? b.pending : (await sealBurst("acme", "desk", b.flow, b.pending, now))!;
  const request = `brst.${taken.id}`;
  await startOnce("acme", "desk", request, { flow: b.flow, contextId: null, test: false, customer: null }, async (id) => {
    const run = { ...ranAt(id, "running", 0), flow: b.flow, request } as RunRecord;
    writeRun("acme", "desk", run);
    return run;
  });
}

test("the same delivery id is one run; a different one is another", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    assert.ok("made" in (await start(f, "d-1")));
    const second = await start(f, "d-1");
    assert.ok("replayed" in second, "the same run, found under the delivery's request id");
    assert.ok("made" in (await start(f, "d-2")));
    assert.equal(runsOf(f), 2);
  } finally {
    w.done();
  }
});

test("handledAs: a delivery handled under its older key is a duplicate, and that key is only read, never claimed", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    assert.ok("made" in (await start(f, "older-1")));
    // Without the database admission cannot see runs: the start, under its lock, does.
    const again = await admitTrigger("acme", "desk", f, { deliveryKey: "s2:new-1", handledAs: "older-1" });
    if (again.admit) {
      const r = await startDelivery("acme", "desk", f, again.request!, async () => assert.fail("made again"), "s2:new-1", "older-1");
      assert.ok("replayed" in r, "started under the older key: that run, through its own request");
    } else assert.equal((again as { reason: string }).reason, "duplicate");
    assert.equal(runsOf(f), 1);
    // Not handled under either: admitted; and its older key stays free.
    const fresh = await admitTrigger("acme", "desk", f, { deliveryKey: "s2:new-2", handledAs: "older-2" });
    assert.equal(fresh.admit, true);
    assert.ok("made" in (await start(f, "older-2")), "the older key was not claimed by the read");
  } finally {
    w.done();
  }
});

test("handledSince: only an older run started from that time counts; an older one is another account's history", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    assert.ok("made" in (await start(f, "older-9")));
    const mk = async (id: string, request: string) => {
      const run = { ...ranAt(id, "running", 0), flow: f.name, request } as RunRecord;
      writeRun("acme", "desk", run);
      return run;
    };
    // Since a time after it started: not this delivery's run, a new one is made.
    const later = await admitTrigger("acme", "desk", f, { deliveryKey: "s2:n9", handledAs: "older-9", handledSince: Date.now() + 60_000 });
    assert.equal(later.admit, true);
    const made = await startDelivery("acme", "desk", f, later.request!, mk, "s2:n9", "older-9", Date.now() + 60_000);
    assert.ok("made" in made);
    // Since an hour ago: it is, so nothing more is made.
    const recent = await admitTrigger("acme", "desk", f, { deliveryKey: "s2:n10", handledAs: "older-9", handledSince: Date.now() - 3_600_000 });
    if (recent.admit) assert.ok(!("made" in (await startDelivery("acme", "desk", f, recent.request!, mk, "s2:n10", "older-9", Date.now() - 3_600_000))));
    assert.equal(runsOf(f), 2);
  } finally {
    w.done();
  }
});

test("a run made under an account's key also claims the older key, so a pod on the version before finds it handled", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    const g = await admitTrigger("acme", "desk", f, { deliveryKey: "s2:fresh", handledAs: "stream:7", handledSince: Date.now() - 86_400_000 });
    assert.equal(g.admit, true);
    const mk = async (id: string, request: string) => {
      const run = { ...ranAt(id, "running", 0), flow: f.name, request } as RunRecord;
      writeRun("acme", "desk", run);
      return run;
    };
    assert.ok("made" in (await startDelivery("acme", "desk", f, g.request!, mk, "s2:fresh", "stream:7", Date.now() - 86_400_000)));
    // The older version's gate: the older key alone, no handledAs.
    const old = await admitTrigger("acme", "desk", f, { deliveryKey: "stream:7" });
    assert.equal(old.admit, false, "handled, under the key that version knows");
  } finally {
    w.done();
  }
});

// FOL-686 (Codex r8): the run is the claim — no separate claim to expire,
// take over, release or settle.
test("copies of one delivery at once make one run: the others are told it was made", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    const all = await Promise.all([start(f, "d-9"), start(f, "d-9"), start(f, "d-9")]);
    assert.equal(all.filter((r) => "made" in r).length, 1);
    assert.equal(all.filter((r) => "replayed" in r).length, 2);
    assert.equal(runsOf(f), 1);
  } finally {
    w.done();
  }
});

test("a start that failed made nothing, so the redelivery starts; one that succeeded is never repeated", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery\nthrottle: 10m");
    const t0 = Date.now();
    await assert.rejects(start(f, "d-3", t0, new Error("queue down")));
    await rollbackTrigger("acme", "desk", f, { deliveryKey: "d-3", reason: "queue down" });
    assert.ok("made" in (await start(f, "d-3", t0 + 1_000)), "nothing was made: the retry starts");
    const again = await start(f, "d-3", t0 + 2_000);
    assert.ok(!("made" in again), "no second run (inside the window it is throttled; after it, replayed)");
    assert.ok("replayed" in (await start(f, "d-3", t0 + 11 * 60_000)));
    assert.equal(runsOf(f), 1);
  } finally {
    w.done();
  }
});

test("a delivery whose first start died after admission is retried, not throttled by itself", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery\nthrottle: 10m");
    const t0 = Date.now();
    // Admitted (the window started), then the process died: no run, no rollback.
    assert.equal((await admitTrigger("acme", "desk", f, { deliveryKey: "d-4", now: t0 })).admit, true);
    assert.ok("made" in (await start(f, "d-4", t0 + 3 * 60_000)), "its own retry is not too soon after itself");
    const other = await admitTrigger("acme", "desk", f, { deliveryKey: "d-5", now: t0 + 4 * 60_000 });
    assert.equal(other.admit === false && other.reason, "throttled", "another delivery still is");
  } finally {
    w.done();
  }
});

test("a flow that dedupes and debounces is refused at the gate: nothing folded, nothing started (config/idempotency-with-debounce)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    for (const f of [flow("idempotency: x-delivery\ndebounce: 2m"), parseFlow("gh.md", "---\nname: gh\ntrigger: webhook\nsignature: github\ndebounce: 2m\n---\n\n1. [[a]] — go\n")]) {
      const g = await admitTrigger("acme", "desk", f, { deliveryKey: "e-1", body: "x" });
      assert.equal(g.admit === false && g.reason, "quarantined", f.name);
      assert.match((g as { detail: string }).detail, /cannot be combined/);
    }
    assert.deepEqual(await dueDebounced(Date.now() + 10 * 60_000), []);
    // idempotency: none debounces as before.
    const off = parseFlow("gh.md", "---\nname: gh\ntrigger: webhook\nsignature: github\nidempotency: none\ndebounce: 2m\n---\n\n1. [[a]] — go\n");
    const held = await admitTrigger("acme", "desk", off, { body: "x" });
    assert.equal(held.admit === false && held.reason, "debounced");
  } finally {
    w.done();
  }
});

test("two keyed deliveries at once under a throttle: one run, the other told it is throttled", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery\nthrottle: 10m");
    const all = await Promise.allSettled([start(f, "t-1"), start(f, "t-2")]);
    assert.equal(all.filter((r) => r.status === "fulfilled" && "made" in r.value).length, 1);
    const refused = all.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    assert.equal(refused?.reason?.reason, "throttled");
    assert.equal(runsOf(f), 1);
  } finally {
    w.done();
  }
});

test("a burst's events at once are all counted; one that grew after it was read is taken whole", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    await Promise.all(["k1", "k2", "k3", "k4"].map((k, i) => admitTrigger("acme", "desk", f, { body: k, now: t0 + i })));
    const { heldBursts, takeBurst } = await import("../src/flow-state.ts");
    const [b] = await heldBursts();
    assert.equal(b.pending.count, 4);
    // Read, then another event folds in before the take: the take is the burst as stored then.
    await admitTrigger("acme", "desk", f, { body: "k5", now: t0 + 10 });
    const { sealBurst } = await import("../src/flow-state.ts");
    const taken = await sealBurst("acme", "desk", "orders", b.pending, t0 + 10 * 60_000);
    assert.equal(taken?.count, 5);
    assert.equal(taken?.body, "k5", "the last event's body");
    assert.equal(await sealBurst("acme", "desk", "orders", b.pending, t0 + 10 * 60_000), null, "taken already");
    const due = await dueDebounced(t0 + 10 * 60_000);
    assert.equal(due.length, 1);
    assert.equal(due[0].firing, true, "the taken burst waits to be started");
    assert.equal(await takeBurst("acme", "desk", "orders", taken!), true);
    assert.deepEqual(await dueDebounced(t0 + 10 * 60_000), []);
  } finally {
    w.done();
  }
});

test("a holder that let go writes no debounced burst", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const gone = await admitTrigger("acme", "desk", f, { body: "x", fence: () => false });
    assert.equal(gone.admit === false && gone.reason, "fenced");
    assert.deepEqual(await dueDebounced(Date.now() + 10 * 60_000), []);
    const next = await admitTrigger("acme", "desk", f, { body: "x" });
    assert.equal(next.admit === false && next.reason, "debounced", "the successor handles it");
  } finally {
    w.done();
  }
});

test("a delivery with no id is admitted — a missing header must not become an outage", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    assert.equal((await admitTrigger("acme", "desk", f, { deliveryKey: null })).admit, true);
    assert.equal((await admitTrigger("acme", "desk", f, { deliveryKey: null })).admit, true);
  } finally {
    w.done();
  }
});

test("ids are scoped to the flow — two flows may legitimately see the same delivery", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const a = flow("idempotency: x-delivery");
    const b = parseFlow("other.md", "---\nname: other\ntrigger: webhook\nidempotency: x-delivery\n---\n\n1. [[a]] — go\n");
    assert.ok("made" in (await start(a, "d-1")));
    assert.ok("made" in (await start(b, "d-1")));
    assert.notEqual(deliveryRequest("orders", "d-1"), deliveryRequest("other", "d-1"));
  } finally {
    w.done();
  }
});

test("a burst whose start fails is kept for the next tick, and one made but not let go is not made twice", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "x", now: t0 });
    await assert.rejects(fireDue(t0 + 3 * 60_000, new Error("the queue did not answer")));
    assert.equal((await dueDebounced(t0 + 3 * 60_000)).length, 1, "still held");
    assert.equal(runsOf(f), 0);
    // A tick that made the run and stopped before letting the burst go.
    await tickThatDiesAfterMake(t0 + 3 * 60_000);
    assert.equal(runsOf(f), 1);
    assert.deepEqual(await fireDue(t0 + 3 * 60_000), ["replayed"]);
    assert.equal(runsOf(f), 1);
    assert.deepEqual(await dueDebounced(t0 + 99 * 60_000), [], "let go");
  } finally {
    w.done();
  }
});

// FOL-730, Codex r1: a web pod from before FOL-686 writes back the whole
// cursor it read (noteRunStarted for a person's run), so a burst taken and
// started meanwhile comes back as gathering. Its taken id is the burst's own
// content, so the copy is taken under the same request and never made again.
test("a burst an older pod writes back after it was started is not made a second time", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const { getCursor, setCursor } = await import("../src/flow-state.ts");
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "x", now: t0 });
    const read = await getCursor("acme", "desk", f.name); // the older pod's read
    assert.deepEqual(await fireDue(t0 + 3 * 60_000), ["made"]);
    assert.equal(runsOf(f), 1);
    await setCursor("acme", "desk", f.name, read); // ...and its write
    assert.equal((await dueDebounced(t0 + 3 * 60_000)).length, 1, "back, as the older pod wrote it");
    assert.notDeepEqual(await fireDue(t0 + 3 * 60_000), ["made"]);
    assert.equal(runsOf(f), 1, "never made twice");
  } finally {
    w.done();
  }
});

// Codex r11 (H1), proved by the verifier: an event folded in after a burst's
// run was made, before the tick let it go, is its own burst — never credited
// to a run made without it.
test("an event folded in after a burst's run was made and the tick died gets its own run (no key)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "A", now: t0 });
    await tickThatDiesAfterMake(t0 + 3 * 60_000);
    await admitTrigger("acme", "desk", f, { body: "B", now: t0 + 4 * 60_000 });
    await fireDue(t0 + 10 * 60_000);
    assert.equal(runsOf(f), 2, "B has its own run");
  } finally {
    w.done();
  }
});

// The verifier's own proofs (Codex r11 H1), as written: a run made under the
// gathering burst's id with no take, as the round-10 tick did before it died.
async function verifierTickThatDiesAfterMake(now: number) {
  const { startOnce } = await import("../src/run-requests.ts");
  const [b] = await dueDebounced(now);
  const req = `brst.${b.pending.id}`;
  await startOnce("acme", "desk", req, { flow: "orders", contextId: null, test: false, customer: null }, async (id) => {
    const r = { ...ranAt(id, "running", 0), flow: "orders", request: req } as RunRecord;
    writeRun("acme", "desk", r);
    return r;
  });
}

test("verifier F1 plain: an event folded after the made-then-crash gets a run", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "A", now: t0 });
    await verifierTickThatDiesAfterMake(t0 + 3 * 60_000);
    await admitTrigger("acme", "desk", f, { body: "B", now: t0 + 4 * 60_000 });
    await fireDue(t0 + 10 * 60_000);
    assert.equal(runsOf(f), 2, "B should have its own run");
  } finally {
    w.done();
  }
});

// Codex r12.
test("a burst that grew after the tick read it waits for its new deadline", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "A", now: t0 });
    const [b] = await dueDebounced(t0 + 3 * 60_000);
    await admitTrigger("acme", "desk", f, { body: "B", now: t0 + 3 * 60_000 }); // deadline now t0 + 5m
    assert.equal(await fireBurst(b, async () => assert.fail("fired early"), t0 + 3 * 60_000 + 1), "skipped");
    assert.equal(runsOf(f), 0);
    assert.deepEqual(await fireDue(t0 + 6 * 60_000), ["made"]);
  } finally {
    w.done();
  }
});

test("a delivery whose run was deleted is still a duplicate for its 24 hours without a database", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    const g = await admitTrigger("acme", "desk", f, { deliveryKey: "del-1" });
    const r = await startDelivery("acme", "desk", f, (g as { request: string }).request, async (id) => {
      const run = { ...ranAt(id, "running", 0), flow: "orders", request: (g as { request: string }).request } as RunRecord;
      writeRun("acme", "desk", run);
      return run;
    }, "del-1");
    assert.ok("made" in r);
    const { deleteRun } = await import("../../foldrun-core/src/store.ts");
    deleteRun("acme", "desk", r.made.id);
    const again = await admitTrigger("acme", "desk", f, { deliveryKey: "del-1" });
    assert.equal(again.admit === false && again.reason, "duplicate");
  } finally {
    w.done();
  }
});

// Codex r11 (M4), proved by the verifier.
test("a failed keyed start under a throttle never undoes a newer run's window", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery\nthrottle: 10m");
    let release!: () => void;
    const g = await admitTrigger("acme", "desk", f, { deliveryKey: "k1" });
    const first = startDelivery("acme", "desk", f, (g as { request: string }).request, async () => {
      await new Promise<void>((r) => (release = r));
      throw new Error("queue down");
    });
    await new Promise((r) => setTimeout(r, 30));
    const manual = Date.now() + 1;
    await noteRunStarted("acme", "desk", "orders", manual); // a person's run, queued meanwhile
    release();
    await assert.rejects(first);
    const { getCursor } = await import("../src/flow-state.ts");
    assert.equal((await getCursor("acme", "desk", "orders")).lastRunAt, manual, "the person's run's window stays");
    const next = await admitTrigger("acme", "desk", f, { deliveryKey: "k3" });
    assert.equal(next.admit === false && next.reason, "throttled");
  } finally {
    w.done();
  }
});

test("a keyed start under a throttle that fails gives its window back", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery\nthrottle: 10m");
    await assert.rejects(start(f, "w-1", undefined, new Error("no")));
    const { getCursor } = await import("../src/flow-state.ts");
    assert.equal((await getCursor("acme", "desk", "orders")).lastRunAt, undefined);
    assert.ok("made" in (await start(f, "w-2")));
    assert.ok((await getCursor("acme", "desk", "orders")).lastRunAt, "a made run's window is started before it is made");
  } finally {
    w.done();
  }
});

test("a delivery whose run was written but never queued is lined up by its retry", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    const request = deliveryRequest("orders", "q-1");
    // The record of a start that stopped before its queue.
    const stranded = { ...ranAt("run-strand-1", "queued", 0), flow: "orders", request, steps: [{ agent: "a", task: "go", status: "pending", events: [], result: null }] } as unknown as RunRecord;
    writeRun("acme", "desk", stranded);
    const r = await startDelivery("acme", "desk", f, request, async () => assert.fail("not made again"));
    assert.ok("replayed" in r);
    const pending = path.join(process.env.FOLDRUN_DATA!, "queue", "pending");
    assert.ok(fs.readdirSync(pending).some((n) => n.endsWith("-run-strand-1.json")), "lined up");
    await startDelivery("acme", "desk", f, request, async () => assert.fail("not made again"));
    assert.equal(fs.readdirSync(pending).filter((n) => n.endsWith("-run-strand-1.json")).length, 1, "once");
  } finally {
    w.done();
  }
});

// ------------------------------------------------------------- throttle

test("throttle drops a trigger inside the window and admits one after it", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("throttle: 15m");
    const t0 = Date.now();
    assert.equal((await admitTrigger("acme", "desk", f, { now: t0 })).admit, true);
    const blocked = await admitTrigger("acme", "desk", f, { now: t0 + 60_000 });
    assert.equal(blocked.admit, false);
    assert.equal(blocked.admit === false && blocked.reason, "throttled");
    assert.equal((await admitTrigger("acme", "desk", f, { now: t0 + 16 * 60_000 })).admit, true);
  } finally {
    w.done();
  }
});

// ------------------------------------------------------------- debounce

test("a burst collapses into one run, carrying the last event and the count", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 2m");
    const t0 = Date.now();
    for (const [i, body] of ["first", "second", "third"].entries()) {
      const held = await admitTrigger("acme", "desk", f, { body, tag: "event", now: t0 + i * 30_000 });
      assert.equal(held.admit, false);
      assert.equal(held.admit === false && held.reason, "debounced");
    }
    // Still inside the window from the last event: nothing is due yet.
    assert.deepEqual(await dueDebounced(t0 + 61_000 + 60_000), []);
    const due = await dueDebounced(t0 + 60_000 + 121_000);
    assert.equal(due.length, 1);
    assert.equal(due[0].flow, "orders");
    assert.equal(due[0].body, "third", "the last event is the state the flow reacts to");
    assert.equal(due[0].count, 3);
    assert.deepEqual(await fireDue(t0 + 10 * 60_000), ["made"]);
    assert.deepEqual(await dueDebounced(t0 + 10 * 60_000), [], "firing it takes it");
  } finally {
    w.done();
  }
});

// -------------------------------------------------------- disable_after

test("consecutive failures quarantine a flow, and one success clears it", async () => {
  const failures = [ranAt("r-1", "failed", 10), ranAt("r-2", "failed", 20), ranAt("r-3", "failed", 30)];
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" }, failures);
  try {
    const f = flow("disable_after: 3");
    const blocked = await admitTrigger("acme", "desk", f, {});
    assert.equal(blocked.admit, false);
    assert.equal(blocked.admit === false && blocked.reason, "quarantined");
    assert.equal(quarantineReason("acme", "desk", flow("disable_after: 4")), null, "four failures were not reached");
  } finally {
    w.done();
  }
});

test("a success newer than the failures clears the count", async () => {
  const runs = [ranAt("r-0", "completed", 5), ranAt("r-1", "failed", 10), ranAt("r-2", "failed", 20), ranAt("r-3", "failed", 30)];
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" }, runs);
  try {
    assert.equal(quarantineReason("acme", "desk", flow("disable_after: 3")), null);
    assert.equal((await admitTrigger("acme", "desk", flow("disable_after: 3"), {})).admit, true);
  } finally {
    w.done();
  }
});

test("a run a person started is not evidence — testing a fix must not count against it", () => {
  const runs = [ranAt("r-1", "failed", 10, "matt@example.com"), ranAt("r-2", "failed", 20), ranAt("r-3", "failed", 30)];
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" }, runs);
  try {
    assert.equal(quarantineReason("acme", "desk", flow("disable_after: 3")), null, "only two automatic failures");
  } finally {
    w.done();
  }
});

test("a busy neighbour's runs do not push a flow's own verdict out of the window", async () => {
  const other = (i: number): RunRecord => ({ ...ranAt(`run-z${String(i).padStart(3, "0")}`, "completed", 5), flow: "neighbour" });
  const w = workspace({}, [
    ranAt("run-a1", "failed", 30),
    ranAt("run-a2", "failed", 20),
    ranAt("run-a3", "failed", 10),
    saidRun("run-b1", "DONE", 8, { flow: "tidy" }),
    // Newer than all of the above, and far more of them than the window.
    ...Array.from({ length: 150 }, (_, i) => other(i)),
  ]);
  try {
    assert.match(quarantineReason("acme", "desk", flow("disable_after: 3")) ?? "", /last 3 runs of this flow failed/);
    const tidy = parseFlow("tidy.md", "---\nname: tidy\ntrigger: schedule\npause_when: DONE\n---\n\n1. [[a]] — go\n");
    assert.equal(pauseReason("acme", "desk", tidy)?.runId, "run-b1");
    // Asked again — the answer from what it learnt, still the same.
    assert.match(quarantineReason("acme", "desk", flow("disable_after: 3")) ?? "", /last 3 runs/);
  } finally {
    w.done();
  }
});

test("no disable_after means never quarantined, however bad the week was", () => {
  const runs = [1, 2, 3, 4, 5, 6].map((n) => ranAt(`r-${n}`, "failed", n * 10));
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" }, runs);
  try {
    assert.equal(quarantineReason("acme", "desk", flow("description: plain")), null);
  } finally {
    w.done();
  }
});

// --------------------------------------------------------------- catchup

test("lastFireIn reports the most recent match, which is what tells late from missed", () => {
  const cron = parseCron("0 5 * * *")!;
  const from = new Date("2026-09-05T04:00:00Z");
  const now = new Date("2026-09-07T12:00:00Z");
  assert.equal(lastFireIn(cron, from, now, "UTC")?.toISOString(), "2026-09-07T05:00:00.000Z");
  assert.equal(lastFireIn(cron, new Date("2026-09-07T06:00:00Z"), now, "UTC"), null);
});

test("catchup: none skips a fire the platform slept through; last still makes it up", () => {
  const w = workspace({
    missed: '---\nname: missed\ntrigger: schedule\nschedule: "0 5 * * *"\ncatchup: none\n---\n1. [[a]] — x\n',
    madeup: '---\nname: madeup\ntrigger: schedule\nschedule: "0 5 * * *"\n---\n1. [[a]] — x\n',
  });
  try {
    // Last seen before this morning's 05:00; noticed at 11:00.
    const lastFired = {
      "acme/desk/missed": "2026-09-06T12:00:00Z",
      "acme/desk/madeup": "2026-09-06T12:00:00Z",
    };
    const due = findDueFlows(new Date("2026-09-07T11:00:00Z"), { lastFired }, ["acme"]);
    assert.deepEqual(
      due.map((d) => d.flow.name),
      ["madeup"],
      "the default still makes one make-up run; catchup: none waits for the next real occurrence",
    );
  } finally {
    w.done();
  }
});

test("a fire a few seconds late is not a make-up run", () => {
  const w = workspace({
    missed: '---\nname: missed\ntrigger: schedule\nschedule: "0 5 * * *"\ncatchup: none\n---\n1. [[a]] — x\n',
  });
  try {
    const lastFired = { "acme/desk/missed": "2026-09-07T04:59:00Z" };
    const due = findDueFlows(new Date("2026-09-07T05:00:20Z"), { lastFired }, ["acme"]);
    assert.deepEqual(due.map((d) => d.flow.name), ["missed"], "a tick running slightly behind is still on time");
  } finally {
    w.done();
  }
});

test("a person's success clears a quarantine; a person's failure does not extend one", () => {
  const w = workspace(
    { orders: "---\nname: orders\n---\n1. [[a]] — go\n" },
    [
      ranAt("r-0", "completed", 5, "matt@example.com"),
      ranAt("r-1", "failed", 10),
      ranAt("r-2", "failed", 20),
      ranAt("r-3", "failed", 30),
    ],
  );
  try {
    // The owner fixed the flow and clicked Run: that success is exactly the
    // evidence that should switch the flow back on.
    assert.equal(quarantineReason("acme", "desk", flow("disable_after: 3")), null);
  } finally {
    w.done();
  }
});

test("a stopped run is not a failure of the flow", () => {
  const stopped = (id: string, m: number) => ({ ...ranAt(id, "failed", m), stopRequested: true });
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" }, [stopped("r-1", 10), stopped("r-2", 20), stopped("r-3", 30)]);
  try {
    assert.equal(quarantineReason("acme", "desk", flow("disable_after: 3")), null, "bulk-stopping runs must not switch flows off");
  } finally {
    w.done();
  }
});

test("shares sum to the charge exactly, whatever the rounding", async () => {
  const { attributeToAgents } = await import("../src/ledger.ts");
  const shares = attributeToAgents(
    [
      { agent: "a", costUsd: 1, status: "completed" },
      { agent: "b", costUsd: 1, status: "completed" },
      { agent: "c", costUsd: 1, status: "completed" },
    ],
    1,
  );
  const sum = Object.values(shares).reduce((n, v) => n + v, 0);
  assert.equal(Math.round(sum * 1e6) / 1e6, 1);
});

// ---------------------------------------------------------- pause_when

/** A finished run whose one step replied `reply`. */
const saidRun = (id: string, reply: string, minutesAgo: number, extra: Partial<RunRecord> = {}): RunRecord => ({
  ...ranAt(id, "completed", minutesAgo),
  steps: [{ agent: "planner", instruction: "plan", group: 1, optional: false, status: "completed", result: reply } as unknown as RunRecord["steps"][number]],
  ...extra,
});

test("a flow whose latest run said its pause_when marker is not fired again, and says why", async () => {
  const w = workspace({}, [
    saidRun("run-a", "RESEARCH north-shore\nqueued: 20", 120),
    saidRun("run-b", "DONE\nnothing more to do", 60),
  ]);
  try {
    const f = flow("pause_when: DONE");
    const gate = await admitTrigger("acme", "desk", f);
    assert.equal(gate.admit, false);
    assert.equal(gate.admit === false && gate.reason, "paused");
    assert.match(gate.admit === false ? gate.detail : "", /run-b reported DONE/);
  } finally {
    w.done();
  }
});

test("a run that finds work again lifts the pause by itself", () => {
  const w = workspace({}, [
    saidRun("run-a", "DONE", 120),
    saidRun("run-b", "RESEARCH melbourne-inner", 30, { startedBy: "matt@example.com" }),
  ]);
  try {
    assert.equal(pauseReason("acme", "desk", flow("pause_when: DONE")), null);
  } finally {
    w.done();
  }
});

test("a test run, a stopped run and a run still going are not the flow's verdict", () => {
  const w = workspace({}, [
    saidRun("run-a", "DONE", 120),
    saidRun("run-b", "RESEARCH x", 50, { test: true }),
    saidRun("run-c", "RESEARCH x", 40, { stopRequested: true, status: "failed" }),
    { ...saidRun("run-d", "RESEARCH x", 1), status: "running", finishedAt: null },
  ]);
  try {
    assert.equal(pauseReason("acme", "desk", flow("pause_when: DONE"))?.runId, "run-a");
  } finally {
    w.done();
  }
});

test("the marker must lead a line: saying there is nothing DONE yet is not DONE", () => {
  const w = workspace({}, [saidRun("run-a", "RESEARCH x — none of it is DONE yet\nDONEISH", 10)]);
  try {
    assert.equal(pauseReason("acme", "desk", flow("pause_when: DONE")), null);
    assert.equal(pauseReason("acme", "desk", flow("description: none")), null, "no pause_when, never paused");
  } finally {
    w.done();
  }
});

test("a paused workspace refuses a fire as halted, before the delivery is remembered", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("idempotency: x-delivery");
    await setPaused("acme", "desk", { pause: { by: "ana@acme.io", reason: "incident" } });
    const held = await admitTrigger("acme", "desk", f, { deliveryKey: "d-1" });
    assert.equal(held.admit === false && held.reason, "halted");
    assert.match(held.admit === false ? held.detail : "", /this workspace is paused by ana@acme\.io — incident/);
    await setPaused("acme", "desk", { resume: { by: "ana@acme.io" } });
    assert.equal((await admitTrigger("acme", "desk", f, { deliveryKey: "d-1" })).admit, true, "the held delivery is not a duplicate");
  } finally {
    w.done();
  }
});

test("a fire inside a pause window is consumed as halted — not made up after the resume, not called missed", () => {
  const w = workspace({
    madeup: '---\nname: madeup\ntrigger: schedule\nschedule: "0 5 * * *"\n---\n1. [[a]] — x\n',
  });
  try {
    const lastFired = { "acme/desk/madeup": "2026-09-06T12:00:00Z" };
    const pausedAt = (t: string, ws: string, at: number) =>
      t === "acme" && ws === "desk" && at >= Date.parse("2026-09-07T04:00:00Z") && at <= Date.parse("2026-09-07T06:00:00Z");
    const state = { lastFired };
    assert.deepEqual(findDueFlows(new Date("2026-09-07T11:00:00Z"), state, ["acme"], undefined, undefined, pausedAt), []);
    assert.equal(state.lastFired["acme/desk/madeup"], "2026-09-07T11:00:00.000Z", "the tick is consumed");
  } finally {
    w.done();
  }
});

test("a trigger: once whose moment fell inside a pause is recorded, not run", () => {
  const w = workspace({
    launch: '---\nname: launch\ntrigger: once\nat: "2026-09-07T05:00:00Z"\n---\n1. [[a]] — x\n',
  });
  try {
    const pausedAt = (_t: string, _ws: string, at: number) => at >= Date.parse("2026-09-07T04:00:00Z") && at <= Date.parse("2026-09-07T06:00:00Z");
    const state = { lastFired: {} as Record<string, string> };
    assert.deepEqual(findDueFlows(new Date("2026-09-07T07:00:00Z"), state, ["acme"], undefined, undefined, pausedAt), []);
    assert.deepEqual(findDueFlows(new Date("2026-09-07T07:01:00Z"), state, ["acme"], undefined, undefined, () => false), [], "and never later");
  } finally {
    w.done();
  }
});

// ------------------------------------------------------------ FOL-729

// Codex on FOL-686 (pre-existing): a delivery that stalled after reading the
// clock folds in after a newer one, and its earlier deadline and body win.
test("an older delivery folded in late never shortens the burst's deadline or replaces the newer body (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("debounce: 1m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "B (newer)", now: t0 + 10_000 });
    const late = await admitTrigger("acme", "desk", f, { body: "A (older)", now: t0 });
    assert.equal(late.admit === false && late.reason === "debounced" && late.firesAt, t0 + 70_000, "the later deadline stands");
    assert.deepEqual(await dueDebounced(t0 + 60_000), [], "not due at the older deadline");
    const [b] = await dueDebounced(t0 + 70_000);
    assert.equal(b.count, 2);
    assert.equal(b.body, "B (newer)", "the last event's body is the newest event's");
  } finally {
    w.done();
  }
});

// Codex on FOL-686: triggers.json read as {} on any error, so a passing EIO
// under the burst's lock read as "not ours any more" and the burst was let go.
test("a triggers.json that could not be read keeps the burst for the next tick, never drops it (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  const real = fs.readFileSync;
  try {
    const f = flow("debounce: 1m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "x", now: t0 });
    const { sealBurst } = await import("../src/flow-state.ts");
    const [live] = await dueDebounced(t0 + 2 * 60_000);
    assert.ok(await sealBurst("acme", "desk", "orders", live.pending, t0 + 2 * 60_000));
    const [b] = await dueDebounced(t0 + 2 * 60_000);
    assert.equal(b.firing, true);
    // The next read of triggers.json fails once, as a disk that hiccups does.
    let failed = 0;
    (fs as { readFileSync: unknown }).readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (!failed && typeof p === "string" && p.endsWith("triggers.json")) {
        failed++;
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      }
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync;
    await assert.rejects(fireBurst(b, async () => assert.fail("nothing is made on a read that failed"), t0 + 2 * 60_000));
    assert.equal(failed, 1);
    (fs as { readFileSync: unknown }).readFileSync = real;
    assert.equal((await dueDebounced(t0 + 2 * 60_000)).length, 1, "still held");
    assert.deepEqual(await fireDue(t0 + 2 * 60_000), ["made"]);
    assert.equal(runsOf(f), 1);
  } finally {
    (fs as { readFileSync: unknown }).readFileSync = real;
    w.done();
  }
});

// Codex on FOL-686: on a file install the run records are the only answer to
// "was this burst's run made?", so one a person deleted was made again.
test("a file install never makes a burst's run again after it was made and deleted (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const { deleteRun } = await import("../../foldrun-core/src/store.ts");
    const f = flow("debounce: 1m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "x", now: t0 });
    await tickThatDiesAfterMake(t0 + 2 * 60_000);
    const [made] = listRunSummaries("acme", "desk").filter((r) => r.flow === "orders");
    assert.ok(made);
    assert.equal(deleteRun("acme", "desk", made.id), true, "finished, then deleted by a person");
    assert.deepEqual(await fireDue(t0 + 3 * 60_000), ["gone"]);
    assert.equal(runsOf(f), 0, "not made a second time");
    assert.deepEqual(await dueDebounced(t0 + 99 * 60_000), [], "let go");
  } finally {
    w.done();
  }
});

test("a run the queue took back (undone) frees its request id on a file install (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const { deleteRun } = await import("../../foldrun-core/src/store.ts");
    const f = flow("debounce: 1m");
    const t0 = Date.now();
    await admitTrigger("acme", "desk", f, { body: "x", now: t0 });
    await tickThatDiesAfterMake(t0 + 2 * 60_000);
    const [made] = listRunSummaries("acme", "desk").filter((r) => r.flow === "orders");
    deleteRun("acme", "desk", made.id, { pruned: true, undone: true });
    assert.deepEqual(await fireDue(t0 + 3 * 60_000), ["made"], "never started, so started now");
    assert.equal(runsOf(f), 1);
  } finally {
    w.done();
  }
});

// Codex on FOL-686 (r12 #7): a plain trigger's failed start cleared the
// throttle floor whatever wrote it last.
test("a plain trigger's failed start gives back only its own window, never a newer run's (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("throttle: 10m");
    const { getCursor } = await import("../src/flow-state.ts");
    const old = Date.now() - 60 * 60_000;
    await noteRunStarted("acme", "desk", "orders", old); // an hour ago: outside the window
    const t0 = Date.now();
    const ga = await admitTrigger("acme", "desk", f, { body: "a", now: t0 });
    assert.equal(ga.admit, true);
    // A person's run is queued while this start is still being made, then the start fails.
    const manual = t0 + 5;
    await noteRunStarted("acme", "desk", "orders", manual);
    await rollbackTrigger("acme", "desk", f, { reason: "queue down", ...(ga.admit && ga.window ? { window: ga.window } : {}) });
    assert.equal((await getCursor("acme", "desk", "orders")).lastRunAt, manual, "the person's run's window stays");
    // And alone, a failed start puts back the floor that was there before it.
    await noteRunStarted("acme", "desk", "orders", old);
    const t1 = Date.now() + 10;
    const gb = await admitTrigger("acme", "desk", f, { body: "b", now: t1 });
    assert.equal(gb.admit, true);
    await rollbackTrigger("acme", "desk", f, { reason: "queue down", ...(gb.admit && gb.window ? { window: gb.window } : {}) });
    assert.equal((await getCursor("acme", "desk", "orders")).lastRunAt, old, "the earlier floor, not none");
  } finally {
    w.done();
  }
});

test("two plain triggers at once under a throttle: one admitted, the other throttled (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("throttle: 10m");
    const gates = await Promise.all(["a", "b", "c"].map((body) => admitTrigger("acme", "desk", f, { body })));
    assert.deepEqual(gates.map((g) => (g.admit ? "admit" : g.reason)).sort(), ["admit", "throttled", "throttled"]);
  } finally {
    w.done();
  }
});

// Codex on FOL-686 (H2): the window started at admission, before the run
// existed, so a delivery arriving while that start was in flight was told
// "throttled" — and lost, when the start then failed.
test("a delivery that arrives while a throttled start is in flight waits for it: admitted when it fails, throttled when it made its run (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  try {
    const f = flow("throttle: 10m");
    const deliver = async (body: string, make: (id: string, request: string) => Promise<RunRecord>) => {
      const g = await admitTrigger("acme", "desk", f, { body, startsThroughGate: true });
      if (!g.admit) return g.reason;
      assert.ok(g.request, "a throttled start is made through the gate");
      const r = await startDelivery("acme", "desk", f, g.request!, (id) => make(id, g.request!));
      return "made" in r ? "made" : "other";
    };
    const makeRun = async (id: string, request: string) => {
      const run = { ...ranAt(id, "running", 0), flow: "orders", request } as RunRecord;
      writeRun("acme", "desk", run);
      await noteRunStarted("acme", "desk", "orders"); // as enqueueFlowRun does once queued
      return run;
    };
    let release!: () => void;
    let started!: () => void;
    const inFlight = new Promise<void>((r) => (started = r));
    const a = deliver("a", async () => {
      started();
      await new Promise<void>((r) => (release = r));
      throw new Error("the queue did not answer");
    });
    await inFlight;
    const b = deliver("b", makeRun);
    await new Promise((r) => setTimeout(r, 30));
    release();
    await assert.rejects(a);
    assert.equal(await b, "made", "b was not lost to a's window");
    assert.equal(runsOf(f), 1);
    // Now a run exists inside the window: the next is throttled.
    assert.equal(await deliver("c", async () => assert.fail("inside the window")), "throttled");
  } finally {
    w.done();
  }
});

// Codex on FOL-686: the holder's fence was asked before the gate's last
// writes awaited, so one that let go meanwhile still folded its message in.
test("a socket holder that lets go while the gate is writing folds nothing into the burst (FOL-729)", async () => {
  const w = workspace({ orders: "---\nname: orders\n---\n1. [[a]] — go\n" });
  const real = fs.renameSync;
  try {
    const f = flow("debounce: 2m");
    const { patchCursor } = await import("../src/flow-state.ts");
    // Switched off once: this admission clears that note first (a write that awaits).
    await patchCursor("acme", "desk", "orders", { quarantinedAt: Date.now() - 1000 });
    let held = true;
    (fs as { renameSync: unknown }).renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
      real(a, b);
      if (String(b).endsWith("triggers.json")) held = false; // the lease is handed on during that write
    }) as typeof fs.renameSync;
    const gone = await admitTrigger("acme", "desk", f, { body: "x", fence: () => held });
    (fs as { renameSync: unknown }).renameSync = real;
    assert.equal(gone.admit === false && gone.reason, "fenced");
    assert.deepEqual(await dueDebounced(Date.now() + 10 * 60_000), [], "nothing folded in");
  } finally {
    (fs as { renameSync: unknown }).renameSync = real;
    w.done();
  }
});

test("a throttle window that cannot be read under its lock is a failure that wrote nothing, so an event stream reads the event again (FOL-729, Codex r1)", async () => {
  const w = workspace({});
  const read = fs.readFileSync;
  try {
    const f = flow("throttle: 10m");
    let reads = 0;
    (fs as { readFileSync: unknown }).readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(p).endsWith("triggers.json") && ++reads === 2) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO", syscall: "read" });
      return (read as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync;
    const err = await admitTrigger("acme", "desk", f, { body: "x", startsThroughGate: true }).then(() => null, (e: unknown) => e);
    assert.ok(err, "the second read failed the admission");
    assert.equal(reads >= 2, true);
    assert.equal(unwrittenFailure(err), true, "nothing was written: the caller may read it again");
  } finally {
    (fs as { readFileSync: unknown }).readFileSync = read;
    w.done();
  }
});

test("a failed start gives back its own admission's window, not a later admission's (FOL-729, Codex r1)", async () => {
  const w = workspace({});
  try {
    const { getCursor } = await import("../src/flow-state.ts");
    const f = flow("throttle: 1s");
    const t0 = Date.now() - 10_000;
    const a = await admitTrigger("acme", "desk", f, { body: "a", now: t0 });
    assert.ok(a.admit);
    // A's start is still going past its interval when B is admitted.
    const b = await admitTrigger("acme", "desk", f, { body: "b", now: t0 + 2_000 });
    assert.ok(b.admit);
    await rollbackTrigger("acme", "desk", f, { reason: "queue down", ...(a.admit && a.window ? { window: a.window } : {}) });
    assert.equal((await getCursor("acme", "desk", "orders")).lastRunAt, t0 + 2_000, "B's window stands");
    await rollbackTrigger("acme", "desk", f, { reason: "queue down", ...(b.admit && b.window ? { window: b.window } : {}) });
    assert.equal((await getCursor("acme", "desk", "orders")).lastRunAt, t0, "B's own failure puts A's back");
  } finally {
    w.done();
  }
});

test("a throttled delivery whose start left its run keeps the window, so the sender's retry is throttled, not a second run (FOL-729, Codex r1)", async () => {
  const w = workspace({});
  try {
    const { getCursor } = await import("../src/flow-state.ts");
    const f = flow("throttle: 10m");
    const g = await admitTrigger("acme", "desk", f, { body: "a", startsThroughGate: true });
    assert.ok(g.admit && g.request);
    await assert.rejects(startDelivery("acme", "desk", f, g.request!, async (id) => {
      writeRun("acme", "desk", { ...ranAt(id, "queued", 0), flow: f.name } as RunRecord);
      throw Object.assign(new Error("enqueue answer lost"), { runLeft: id });
    }));
    assert.ok(((await getCursor("acme", "desk", "orders")).lastRunAt ?? 0) > Date.now() - 60_000, "the window stands for the run left");
    const again = await admitTrigger("acme", "desk", f, { body: "a", startsThroughGate: true });
    assert.equal(again.admit ? "admitted" : again.reason, "throttled", "the retry is throttled");
  } finally {
    w.done();
  }
});

test("a throttled delivery with no key is not held up by the workspace's run history (FOL-729, Codex r1)", async () => {
  const w = workspace({});
  try {
    const f = flow("throttle: 10m");
    // A run file that cannot be read: nothing to do with this delivery.
    fs.writeFileSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/runs/run-broken.json"), "{ not json");
    const g = await admitTrigger("acme", "desk", f, { body: "a", startsThroughGate: true });
    assert.ok(g.admit && g.request);
    const r = await startDelivery("acme", "desk", f, g.request!, async (id) => {
      const run = { ...ranAt(id, "queued", 0), flow: f.name } as RunRecord;
      writeRun("acme", "desk", run);
      return run;
    });
    assert.ok("made" in r);
  } finally {
    w.done();
  }
});
