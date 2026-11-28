// "Last used" is written in batches (FOL-476). A batch that failed must not
// leave the key looking unused for the next minute: the rotate retry reads an
// empty "last used" as "nobody stored this key".
//
//   node --test tests/key-touch.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-keytouch-"));
delete process.env.FOLDRUN_DATABASE_URL;

const kc = await import("../src/key-cache.ts");

test("a failed last-used write is queued again by the next call", async () => {
  const wrote: string[][] = [];
  let fail = true;
  kc.setKeyTouchForTests(async (rows) => {
    if (fail) throw new Error("connection terminated");
    wrote.push(rows.map((r) => r.id));
  });
  const T = Date.now();
  const key = { id: "k1", lastUsedAt: null, lastIp: null };
  kc.noteKeyTouch(key, null, T);
  assert.equal(await kc.flushKeyTouches(), 0, "the write failed");
  fail = false;
  kc.noteKeyTouch(key, null, T + 1_000); // 1 s later, well inside the minute
  assert.equal(await kc.flushKeyTouches(), 1);
  assert.deepEqual(wrote, [["k1"]]);
  kc.noteKeyTouch(key, null, T + 2_000); // written: now it is held for the minute
  assert.equal(await kc.flushKeyTouches(), 0);
  kc.setKeyTouchForTests(null);
});

test("the flush interval is well inside the rotate retry's 30 s", () => {
  assert.ok(kc.TOUCH_FLUSH_MS * 2 <= 30_000);
});
