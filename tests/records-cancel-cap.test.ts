// A storm of timed-out sync-bridge calls opens at most CANCEL_MAX cancel connections per process (FOL-478):
// a second cancel, for the same backend or another, is skipped while one runs — the statement_timeout
// backstop still ends the statement — and the permit comes back when the cancel thread ends. The records
// thread's own deadline cancels take the same permit (a shared word, src/pg-sync.ts takeCancel).
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FOLDRUN_DATABASE_URL ??= "postgres://foldrun@127.0.0.1:1/foldrun"; // nothing listens: each cancel fails fast
const { cancelBackendForTest, cancellingForTest, CANCEL_MAX } = await import("../src/pg-sync.ts");


test("one cancel thread at a time, per process; the slot comes back when it ends", async () => {
  assert.equal(CANCEL_MAX, 1);
  cancelBackendForTest(101, 1);
  cancelBackendForTest(101, 1); // the same backend again
  cancelBackendForTest(202, 2); // another backend while one runs
  assert.equal(cancellingForTest(), 1);
  for (let i = 0; i < 200 && cancellingForTest() > 0; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(cancellingForTest(), 0, "the thread ended and gave its slot back");
  cancelBackendForTest(303, 3);
  assert.equal(cancellingForTest(), 1, "a new cancel can run again");
});
