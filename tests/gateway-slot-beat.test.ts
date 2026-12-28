// A slot is held by a beat, not by a long expiry (28 Dec 2026): a killed
// worker kept a customer's two batch places for up to 15 minutes. In its own
// file: the test closes the process's one Redis client.
//
//   FOLDRUN_TEST_REDIS_URL=redis://… node --test tests/gateway-slot-beat.test.ts

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-slot-beat-"));
const door = await import("../src/gateway-door.ts");

test("an open call keeps its slot however long it runs; a dead process's comes back within two minutes", async (t) => {
  const url = process.env.FOLDRUN_TEST_REDIS_URL;
  if (!url) return t.skip("set FOLDRUN_TEST_REDIS_URL to run against Redis");
  const prev = process.env.FOLDRUN_REDIS_URL;
  process.env.FOLDRUN_REDIS_URL = url;
  try {
    const { cacheConnected, cache } = await import("../src/cache.ts");
    assert.equal(await cacheConnected(), true, "Redis answers");
    const key = `kb${Date.now()}`;
    // Only the beat and the clock are mocked: the client's own timers run.
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    const live = await door.takeSlot(key, 1);
    assert.equal(live.ok, true);
    for (let i = 0; i < 60; i++) {
      t.mock.timers.tick(20_000);
      await cache()!.ping(); // the beat's write went before this on the same connection
    }
    assert.equal((await door.takeSlot(key, 1)).ok, false, "twenty minutes on, the call still holds its slot");
    assert.ok((await cache()!.pttl(`gwc:{${key}}`)) > 15 * 60_000, "the set outlives an older gateway's 15-minute slots");
    // Its process dies: no beat, no release.
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 20 * 60_000 + 120_000 });
    const next = await door.takeSlot(key, 1);
    assert.equal(next.ok, true, "a slot nobody renews is free two minutes later");
    await live.release();
    await next.release();
    assert.equal(await cache()!.zcard(`gwc:{${key}}`), 0);
  } finally {
    t.mock.timers.reset();
    const { cache } = await import("../src/cache.ts");
    cache()?.disconnect();
    if (prev === undefined) delete process.env.FOLDRUN_REDIS_URL;
    else process.env.FOLDRUN_REDIS_URL = prev;
  }
});
