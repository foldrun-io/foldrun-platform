// Superseded Git bundles are deleted by key (S3 keeps them as noncurrent
// versions for the bucket's retention), only after a minute, never the live
// pin, and the intent survives a failed DELETE and a losing publish.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/organization-git-retire-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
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

test("superseded and losing bundles are retired by key, the live pin never", opts, async t => {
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
  const { platformMarks } = await import("../src/schema.ts");
  const { organizationRepo, publishBundle, retireGitBundles, RepoRace } = await import("../src/organization-repo.ts");

  let versions = 0;
  let deleteStatus = 204;
  const deletes: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const target = new URL(input);
    if (init.method === "DELETE") {
      assert.equal(target.searchParams.get("versionId"), null);
      deletes.push(target.pathname.replace("/test-git/", ""));
      return new Response(null, { status: deleteStatus });
    }
    return new Response(null, { headers: { "x-amz-version-id": "v" + ++versions } });
  });
  const tenant = `retire-${Date.now()}`;
  const marks = async () => (await ormRequired().select().from(platformMarks)
    .where(and(eq(platformMarks.tenant, tenant), eq(platformMarks.kind, "organization-git-retire")))).map(row => row.key);
  const age = () => ormRequired().update(platformMarks).set({ updatedAt: new Date(Date.now() - 120_000) })
    .where(eq(platformMarks.tenant, tenant));
  const keyOf = (repo: { id: string; bundleVersion: string | null }) =>
    `organization-repos/${repo.id}/${/^object:([a-f0-9-]{36}):/.exec(repo.bundleVersion!)![1]}.bundle`;

  const first = await publishBundle(await organizationRepo(tenant), "a".repeat(40), Buffer.from("one"), { actor: "test", projects: [] });
  assert.deepEqual(await marks(), []);
  const second = await publishBundle(first, "b".repeat(40), Buffer.from("two"), { actor: "test", projects: [] });
  assert.deepEqual(await marks(), [keyOf(first)]);

  await retireGitBundles();
  assert.deepEqual(deletes, [], "a fresh intent waits a minute");

  await age();
  deleteStatus = 500;
  await assert.rejects(retireGitBundles(), /Could not retire Git bundle/);
  assert.deepEqual(await marks(), [keyOf(first)], "a failed DELETE keeps the intent");

  deleteStatus = 204;
  deletes.length = 0;
  await retireGitBundles();
  assert.deepEqual(deletes, [keyOf(first)]);
  assert.deepEqual(await marks(), []);

  // A publish from a stale head loses after its upload: its object is retired.
  await assert.rejects(publishBundle(first, "c".repeat(40), Buffer.from("loser"), { actor: "test", projects: [] }), RepoRace);
  const [losing] = await marks();
  assert.ok(losing && losing !== keyOf(second) && losing !== keyOf(first));
  await age();
  deletes.length = 0;
  await retireGitBundles();
  assert.deepEqual(deletes, [losing]);
  assert.ok(!deletes.includes(keyOf(second)), "the live pin is never deleted");
});

test("deleting an organization retires its live, superseded and losing bundles", opts, async t => {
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
  const { eq } = await import("drizzle-orm");
  const { platformMarks, organizationRepos } = await import("../src/schema.ts");
  const { organizationRepo, publishBundle, retireGitBundles, RepoRace } = await import("../src/organization-repo.ts");
  const { deleteTenant } = await import("../src/tenant-delete.ts");

  let versions = 0;
  const deletes: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const target = new URL(input);
    if (init.method === "DELETE" && target.pathname.startsWith("/test-git/")) deletes.push(target.pathname.replace("/test-git/", ""));
    return new Response(null, { status: init.method === "DELETE" ? 204 : 200, headers: { "x-amz-version-id": "v" + ++versions } });
  });
  const tenant = `retiredel${Date.now()}`;
  const keyOf = (repo: { id: string; bundleVersion: string | null }) =>
    `organization-repos/${repo.id}/${/^object:([a-f0-9-]{36}):/.exec(repo.bundleVersion!)![1]}.bundle`;
  const first = await publishBundle(await organizationRepo(tenant), "a".repeat(40), Buffer.from("one"), { actor: "test", projects: [] });
  const second = await publishBundle(first, "b".repeat(40), Buffer.from("two"), { actor: "test", projects: [] });
  await assert.rejects(publishBundle(first, "c".repeat(40), Buffer.from("loser"), { actor: "test", projects: [] }), RepoRace);

  await deleteTenant(tenant, { confirm: tenant, by: "test" });
  assert.deepEqual(await ormRequired().select().from(organizationRepos).where(eq(organizationRepos.tenant, tenant)), []);
  await ormRequired().update(platformMarks).set({ updatedAt: new Date(Date.now() - 120_000) }).where(eq(platformMarks.tenant, tenant));
  deletes.length = 0;
  await retireGitBundles();
  assert.ok(deletes.includes(keyOf(second)), "the live pin is retired with the organization");
  assert.ok(deletes.includes(keyOf(first)), "a superseded bundle is still retired");
  assert.equal(deletes.length, 3, "and the losing upload too");
  assert.deepEqual(await ormRequired().select().from(platformMarks).where(eq(platformMarks.tenant, tenant)), []);
});

test("deleting an organization removes its bundles on disk", opts, async t => {
  delete process.env.FOLDRUN_STORAGE_DRIVER;
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { dataRoot } = await import("../../foldrun-core/src/paths.ts");
  const { organizationRepo, publishBundle, deleteOrganizationRepos, RepoRace } = await import("../src/organization-repo.ts");
  const { deleteTenant } = await import("../src/tenant-delete.ts");
  const tenant = `retiredisk${Date.now()}`;
  const repo = await publishBundle(await organizationRepo(tenant), "a".repeat(40), Buffer.from("one"), { actor: "test", projects: [] });
  const dir = path.join(dataRoot(), ".organization-repos", repo.id);
  assert.ok(fs.existsSync(dir));
  const removal = t.mock.method(fs.promises, "rm", async () => { throw new Error("disk busy"); });
  await assert.rejects(deleteOrganizationRepos(tenant), /disk busy/);
  removal.mock.restore();
  assert.ok(fs.existsSync(dir));
  await deleteTenant(tenant, { confirm: tenant, by: "test" });
  assert.ok(!fs.existsSync(dir), "retry still knows which directory to remove");
  await assert.rejects(publishBundle(repo, "b".repeat(40), Buffer.from("late"), { actor: "test", projects: [] }), RepoRace);
  assert.ok(!fs.existsSync(dir), "a stale publisher cannot recreate deleted history");
});
