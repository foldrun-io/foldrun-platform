// A claim that throws gives its slot back (Codex review, 11 Dec 2026): the
// worker now rides out a database outage instead of being restarted, and a
// slot kept by every refused claim left it, after the outage, with all its
// slots taken and claiming nothing.
//
//   node --test tests/queue-claim-slot.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { claimInSlot, claimsWithLiveOwner } from "../src/queue.ts";

test("a refused claim gives its slot back; the same worker claims once the database answers", async () => {
  let inFlight = 0;
  const slot = { take: () => void (inFlight += 1), give: () => void (inFlight -= 1) };
  const refused = Object.assign(new Error("server login has been failing, cached error: connect failed (server_login_retry)"), { code: "08P01" });
  for (let i = 0; i < 10; i++) await assert.rejects(claimInSlot(slot, async () => { throw refused; }), /server login/);
  assert.equal(inFlight, 0, "ten refused claims, no slot kept");
  assert.equal(await claimInSlot(slot, async () => null), null);
  assert.equal(inFlight, 0, "nothing to claim, no slot kept");
  assert.deepEqual(await claimInSlot(slot, async () => ({ runId: "r1" })), { runId: "r1" });
  assert.equal(inFlight, 1, "a claim keeps its slot until its run ends");
});

test("the slot is taken before the claim is awaited, so two ticks cannot claim past the cap", async () => {
  let inFlight = 0;
  const slot = { take: () => void (inFlight += 1), give: () => void (inFlight -= 1) };
  let seen = -1;
  await claimInSlot(slot, async () => { seen = inFlight; return null; });
  assert.equal(seen, 1);
});

test("the stale pass keeps a claim whose driver still holds its lease, however old (Codex r9)", async () => {
  // A worker that rode out a database outage past the stale window could not renew its claims, and still drives them.
  const rows = [
    { claimedBy: "pod-a:7-abc/3" }, // pod-a's lease holder is this very worker: alive
    { claimedBy: "pod-b:9-old/1" }, // pod-b's lease is held by a newer process: the old driver is dead
    { claimedBy: "pod-c:4-xyz/2" }, // nobody holds pod-c's lease
    { claimedBy: null },
    { claimedBy: "legacy-no-host" },
  ];
  const holders: Record<string, string | null> = { "pod-a": "pod-a:7-abc", "pod-b": "pod-b:12-new", "pod-c": null };
  assert.deepEqual(await claimsWithLiveOwner(rows, async (h) => holders[h] ?? null), { keep: ["pod-a:7-abc/3"], unknown: false });
  // Redis unreadable: decide nothing.
  assert.deepEqual(await claimsWithLiveOwner(rows, async () => undefined), { keep: [], unknown: true });
});
