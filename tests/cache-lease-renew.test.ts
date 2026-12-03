// takeLease's renewal is one compare-and-extend (FOL-686, Codex): it never
// writes over a lease another owner took, and says false when it is gone.
// Needs a Valkey/Redis; skipped without one:
//
//   FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 node --test tests/cache-lease-renew.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const REDIS = process.env.FOLDRUN_TEST_REDIS_URL;
if (REDIS) process.env.FOLDRUN_REDIS_URL = REDIS;
const opts = { skip: REDIS ? false : "set FOLDRUN_TEST_REDIS_URL to run against a Valkey" };

test("renewal extends only our own lease, and a lapsed one is not renewed but taken again", opts, async () => {
  const { takeLease, releaseLease, cache, cacheConnected } = await import("../src/cache.ts");
  try {
    // The client never queues a command while it connects (enableOfflineQueue:
    // false), so the first one made right after import is refused and a lease
    // reads "not held" — the loops that use leases ask again next tick. Wait
    // for the connection first, as a one-shot caller does (gallery sync).
    assert.equal(await cacheConnected(5_000), true, "Redis connected");
    const key = `test-renew-${crypto.randomBytes(4).toString("hex")}`;
    assert.equal((await takeLease(key, "a", 5_000)).held, true);
    assert.equal((await takeLease(key, "a", 5_000)).held, true, "ours: renewed");
    assert.equal((await takeLease(key, "b", 5_000)).held, false, "someone else's: not taken");
    // a's lease lapses and b takes it: a's renewal must not write over b.
    await cache()!.del(`lease:${key}`);
    assert.equal((await takeLease(key, "b", 5_000)).held, true);
    assert.equal((await takeLease(key, "a", 5_000)).held, false);
    assert.equal(await cache()!.get(`lease:${key}`), "b");
    await releaseLease(key, "b");
  } finally {
    // Even on a failed assertion: an open client keeps the file from ending.
    cache()?.disconnect();
  }
});
