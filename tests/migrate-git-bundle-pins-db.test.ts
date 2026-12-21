// A pin written before immutable bundle objects names a version of
// organization-repos/<id>/main.bundle. Once a later write made that version
// noncurrent, the bucket's retention rule would expire the live history.
// The migration copies the pinned version to its own object, repins the row
// and retires main.bundle; it changes nothing without --apply and is safe to
// run again. A row that moved meanwhile keeps its pin; the copy is retired.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/migrate-git-bundle-pins-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

test("legacy bundle pins are copied to immutable objects, once, and only with --apply", opts, async t => {
  const env = {
    FOLDRUN_STORAGE_DRIVER: "s3", FOLDRUN_S3_ENDPOINT: "https://storage.invalid",
    FOLDRUN_S3_BUCKET: "test", FOLDRUN_S3_ACCESS_KEY_ID: "fixture", FOLDRUN_S3_SECRET_ACCESS_KEY: "fixture",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { and, eq } = await import("drizzle-orm");
  const { platformMarks, organizationRepos } = await import("../src/schema.ts");
  const { migrateGitBundlePins } = await import("../scripts/migrate-git-bundle-pins.ts");

  // A versioned bucket: main.bundle holds the old live version as noncurrent.
  const objects = new Map<string, Map<string, string>>();
  let versions = 0;
  const writes: string[] = [];
  let beforeRepin = async (_key: string) => {};
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const target = new URL(input);
    const key = target.pathname.replace("/test-git/", "");
    if (init.method === "PUT") {
      await beforeRepin(key);
      const version = "v" + ++versions;
      if (!objects.has(key)) objects.set(key, new Map());
      objects.get(key)!.set(version, Buffer.from(init.body as Uint8Array).toString());
      writes.push(key);
      return new Response(null, { headers: { "x-amz-version-id": version } });
    }
    const version = target.searchParams.get("versionId")!;
    const body = objects.get(key)?.get(version);
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body, { headers: { "x-amz-version-id": version } });
  });
  const n = Date.now();
  const legacy = { id: randomUUID(), tenant: `pins-a-${n}` };
  const raced = { id: randomUUID(), tenant: `pins-b-${n}` };
  const current = { id: randomUUID(), tenant: `pins-c-${n}` };
  const lost = { id: randomUUID(), tenant: `pins-d-${n}` };
  objects.set(`organization-repos/${legacy.id}/main.bundle`, new Map([["old-a", "history a"], ["newer-a", "stale write"]]));
  objects.set(`organization-repos/${raced.id}/main.bundle`, new Map([["old-b", "history b"]]));
  await ormRequired().insert(organizationRepos).values([
    { ...legacy, generation: 3, mainSha: "a".repeat(40), bundleVersion: "old-a", bytes: 9 },
    { ...raced, generation: 1, mainSha: "b".repeat(40), bundleVersion: "old-b", bytes: 9 },
    { ...current, generation: 1, mainSha: "c".repeat(40), bundleVersion: `object:${randomUUID()}:v0`, bytes: 1 },
    { ...lost, generation: 1, mainSha: "d".repeat(40), bundleVersion: "missing", bytes: 1 },
  ]);
  t.after(async () => {
    const { inArray } = await import("drizzle-orm");
    const tenants = [legacy.tenant, raced.tenant, current.tenant, lost.tenant];
    await ormRequired().delete(platformMarks).where(inArray(platformMarks.tenant, tenants));
    await ormRequired().delete(organizationRepos).where(inArray(organizationRepos.tenant, tenants));
  });
  const row = async (id: string) => (await ormRequired().select().from(organizationRepos).where(eq(organizationRepos.id, id)))[0];
  const retiring = async (tenant: string) => (await ormRequired().select().from(platformMarks)
    .where(and(eq(platformMarks.tenant, tenant), eq(platformMarks.kind, "organization-git-retire")))).map(r => r.key).sort();
  const ours = (report: { tenant: string }[]) => report.filter(r => r.tenant.endsWith(String(n))).map(r => r.tenant).sort();

  const dry = await migrateGitBundlePins(false);
  assert.deepEqual(ours(dry), [legacy.tenant, raced.tenant, lost.tenant], "dry run lists only legacy pins");
  assert.deepEqual(writes, [], "dry run writes nothing");
  assert.equal((await row(legacy.id)).bundleVersion, "old-a");

  // The second repo is published by a new writer between copy and repin.
  const moved = `object:${randomUUID()}:v9`;
  beforeRepin = async key => {
    if (key.includes(legacy.id)) {
      const available = await ormRequired().select().from(platformMarks).where(eq(platformMarks.key, key))
        .for("update", { skipLocked: true });
      assert.deepEqual(available, [], "the retirement worker cannot claim the copy during upload");
    }
    if (!key.includes(raced.id)) return;
    await ormRequired().update(organizationRepos).set({ generation: 2, bundleVersion: moved }).where(eq(organizationRepos.id, raced.id));
  };
  const applied = await migrateGitBundlePins(true);
  const outcome = Object.fromEntries(applied.filter(r => r.tenant.endsWith(String(n))).map(r => [r.tenant, r.outcome]));
  assert.deepEqual(outcome, { [legacy.tenant]: "repinned", [raced.tenant]: "moved", [lost.tenant]: "failed" }, "an unreadable bundle fails alone");
  assert.equal((await row(lost.id)).bundleVersion, "missing");

  const pinned = await row(legacy.id);
  const split = /^object:([a-f0-9-]{36}):(v\d+)$/.exec(pinned.bundleVersion!);
  assert.ok(split, "the row is pinned to an immutable object");
  assert.equal(objects.get(`organization-repos/${legacy.id}/${split[1]}.bundle`)!.get(split[2]), "history a", "the pinned version is copied, not the current one");
  assert.equal(pinned.generation, 3);
  assert.equal(pinned.mainSha, "a".repeat(40));
  assert.deepEqual(await retiring(legacy.tenant), [`organization-repos/${legacy.id}/main.bundle`]);

  assert.equal((await row(raced.id)).bundleVersion, moved, "a moved row keeps its new pin");
  const [copy] = await retiring(raced.tenant);
  assert.match(copy, new RegExp(`^organization-repos/${raced.id}/[a-f0-9-]{36}\\.bundle$`), "the unused copy is retired");

  writes.length = 0;
  beforeRepin = async () => {};
  const again = await migrateGitBundlePins(true);
  assert.deepEqual(ours(again), [lost.tenant], "a second run retries only what failed");
  assert.deepEqual(writes.filter(key => key.includes(legacy.id)), [], "a repinned row is never copied again");
});
