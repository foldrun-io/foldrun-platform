// The flag record on a real Postgres:
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun@localhost:55432/foldrun FOLDRUN_DATABASE_PASSWORD=test \
//     node --test tests/prompt-flags-db.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
if (url) {
  const u = new URL(url);
  if (u.password) process.env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
  u.password = "";
  process.env.FOLDRUN_DATABASE_URL = u.href;
}

test("a flag keeps the time, the person behind the key and the category; old and deleted ones go", { skip: !url }, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  const { apiKeys, auditLog } = await import("../src/schema.ts");
  const { eq } = await import("drizzle-orm");
  const f = await import("../src/prompt-flags.ts");
  await migrate();
  await ormRequired().insert(apiKeys).values({ id: "pfk1", hash: "pf-hash", prefix: "fr_x", label: "l", tenant: "pf1", createdBy: "person@example.com" } as typeof apiKeys.$inferInsert).onConflictDoNothing();
  try {
    const at = new Date();
    f.recordPromptFlag({ tenant: "pf1", key: "pfk1", source: "provider", action: "refused", category: "cyber", client: "claude-cli", model: "opus", requestId: "r", upstreamId: "u" }, at);
    f.recordPromptFlag({ tenant: "pf2", key: "pfk1", source: "foldrun", action: "blocked", category: "Not A Word", client: "curl" }, new Date(at.getTime() - 100 * 86_400_000));
    const [row] = await f.recentPromptFlags({ tenant: "pf1" });
    assert.equal(row!.person, "person@example.com");
    assert.equal(row!.category, "cyber");
    assert.equal(row!.at.getTime(), at.getTime());
    const [old] = await f.recentPromptFlags({ tenant: "pf2", days: 365 });
    assert.equal(old!.person, null, "another organization's key names nobody");
    assert.equal(old!.category, "unnamed");
    assert.ok((await f.prunePromptFlags()) >= 1);
    await f.deletePromptFlagsFor("pf1");
    // A call that came in before the organization was deleted, its flag found after (another pod): not written.
    await ormRequired().insert(auditLog).values({ tenant: "pf1", actor: "t", action: "tenant.deleted", subject: "pf1", detail: {} });
    f.recordPromptFlag({ tenant: "pf1", key: null, source: "foldrun", action: "recorded", category: "illicit_violent", client: "curl", since: new Date(at.getTime() - 5_000) });
    assert.equal((await f.recentPromptFlags({ tenant: "pf1" })).length + (await f.recentPromptFlags({ tenant: "pf2", days: 365 })).length, 0);
    // The name given again later starts afresh.
    f.recordPromptFlag({ tenant: "pf1", key: null, source: "foldrun", action: "recorded", category: "illicit_violent", client: "curl", detail: { violent: 0.2 }, since: new Date(Date.now() + 60_000) });
    assert.deepEqual((await f.recentPromptFlags({ tenant: "pf1" })).map((r) => r.detail), [{ violent: 0.2 }]);
    await f.deletePromptFlagsFor("pf1");
  } finally {
    await ormRequired().delete(apiKeys).where(eq(apiKeys.id, "pfk1"));
  }
});
