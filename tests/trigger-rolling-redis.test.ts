// A rolling deploy with Redis (FOL-729): a pod still on the gate before
// FOL-686 claims a delivery with `SET NX idem:<h>` and starts its run. A new
// pod that has checked that key and is making its run must already hold it,
// or the old pod's copy of the same delivery starts a second run.
//
//   FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 node --test tests/trigger-rolling-redis.test.ts

import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REDIS = process.env.FOLDRUN_TEST_REDIS_URL;
if (REDIS) process.env.FOLDRUN_REDIS_URL = REDIS;
delete process.env.FOLDRUN_DATABASE_URL;
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-rolling-"));
const opts = { skip: REDIS ? false : "set FOLDRUN_TEST_REDIS_URL to run against a Valkey" };
after(async () => {
  const { cache } = await import("../src/cache.ts");
  cache()?.disconnect();
});

/** The `idem:` key the gate before FOL-686 claims for this delivery. */
const legacyKey = (tenant: string, flow: string, deliveryKey: string) =>
  `idem:${crypto.createHash("sha256").update(`${tenant}/desk/${flow}/${deliveryKey}`).digest("hex").slice(0, 32)}`;

test("an old pod's claim made while a new pod makes the run is refused; a start that fails lets it go (FOL-729)", opts, async () => {
  const { cache, cacheConnected } = await import("../src/cache.ts");
  const { parseFlow, writeRun } = await import("../../foldrun-core/src/store.ts");
  const { admitTrigger, startDelivery } = await import("../src/trigger-gate.ts");
  try {
    assert.equal(await cacheConnected(5_000), true, "Redis connected");
    const c = cache()!;
    const tenant = `roll${crypto.randomBytes(4).toString("hex")}`;
    const f = parseFlow("orders.md", "---\nname: orders\ntrigger: webhook\nidempotency: x-delivery\n---\n\n1. [[a]] — go\n");
    const oldPod = (key: string) => c.set(legacyKey(tenant, "orders", key), "", "PX", 24 * 3600_000, "NX");

    // Made: the old pod, mid-make, is told it is taken.
    const gate = await admitTrigger(tenant, "desk", f, { deliveryKey: "d-1" });
    assert.ok(gate.admit);
    let old: string | null = "unasked";
    const r = await startDelivery(tenant, "desk", f, gate.request!, async (id) => {
      old = await oldPod("d-1");
      const run = { id, flow: "orders", status: "running", startedAt: new Date().toISOString(), steps: [], request: gate.request } as never;
      writeRun(tenant, "desk", run);
      return run;
    }, "d-1");
    assert.ok("made" in r);
    assert.equal(old, null, "the old pod's SET NX lost: one run");
    assert.equal(await c.get(legacyKey(tenant, "orders", "d-1")), r.made.id, "the key names the run once made");

    // Failed with nothing made: the hold stays (an old pod starts nothing),
    // and the sender's retry on a new pod takes it as its own and starts it.
    // Deleting it raced a retry under the same mark (Codex r1).
    const gate2 = await admitTrigger(tenant, "desk", f, { deliveryKey: "d-2" });
    assert.ok(gate2.admit);
    await assert.rejects(startDelivery(tenant, "desk", f, gate2.request!, async () => {
      throw new Error("queue down");
    }, "d-2"));
    assert.equal(await oldPod("d-2"), null, "an old pod still starts nothing");
    const retry = await startDelivery(tenant, "desk", f, gate2.request!, async (id) => {
      const run = { id, flow: "orders", status: "running", startedAt: new Date().toISOString(), steps: [], request: gate2.request } as never;
      writeRun(tenant, "desk", run);
      return run;
    }, "d-2");
    assert.ok("made" in retry, "a new pod's retry starts it");
    assert.equal(await c.get(legacyKey(tenant, "orders", "d-2")), retry.made.id);

    // Failed but its run was left for the reconciler: the key names that run (Codex r1).
    const gate3 = await admitTrigger(tenant, "desk", f, { deliveryKey: "d-3" });
    assert.ok(gate3.admit);
    await assert.rejects(startDelivery(tenant, "desk", f, gate3.request!, async (id) => {
      throw Object.assign(new Error("enqueue answer lost"), { runLeft: id });
    }, "d-3"));
    const left = await c.get(legacyKey(tenant, "orders", "d-3"));
    assert.match(left ?? "", /^run-/, `the key names the run left behind: ${left}`);
  } finally {
    /* disconnected after the last test */
  }
});

test("a key claimed in Redis that the database or file already holds (a pod that fell back) is a duplicate, not a second start (FOL-729, Codex r1)", opts, async () => {
  const { cache, cacheConnected } = await import("../src/cache.ts");
  const { claimRequestKey } = await import("../src/trigger-gate.ts");
  try {
    assert.equal(await cacheConnected(5_000), true, "Redis connected");
    const tenant = `fb${crypto.randomBytes(4).toString("hex")}`;
    const key = `k-${crypto.randomBytes(4).toString("hex")}`;
    const h = crypto.createHash("sha256").update(`${tenant}/desk/run:screen/${key}`).digest("hex").slice(0, 32);
    // The other pod, without Redis, claimed it in the file just after this pod looked there.
    const file = path.join(process.env.FOLDRUN_DATA!, "triggers.json");
    fs.writeFileSync(file, JSON.stringify({ seen: [{ h, at: Date.now(), t: tenant, runId: "run-other" }] }));
    const read = fs.readFileSync;
    let first = true;
    (fs as { readFileSync: unknown }).readFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (first && String(p) === file) {
        first = false;
        return "{}";
      }
      return (read as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync;
    let got: string | null;
    try {
      got = await claimRequestKey(tenant, "desk", "run:screen", key, "");
    } finally {
      (fs as { readFileSync: unknown }).readFileSync = read;
    }
    assert.equal(first, false, "the first look saw nothing");
    assert.equal(got, "run-other", "the other pod's start answers");
  } finally {
    /* disconnected after the last test */
  }
});
