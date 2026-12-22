// Every Organization has its repository (owner, 22 Dec 2026): boot makes it
// for every Organization with a tenant key, from the database, never from the
// pod's folders (a fresh pod's are still empty at boot), and none for one
// being deleted.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/organization-repo-backfill-db.test.ts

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

test("boot gives every Organization with a key its repository, none to one being deleted, and keeps the ones there", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { inArray } = await import("drizzle-orm");
  const { tenantKeys, organizationRepos, organizationDeletions } = await import("../src/schema.ts");
  const { ensureEveryOrganizationRepo } = await import("../src/organization-repo.ts");
  const db = ormRequired();
  const names = ["bf-old", "bf-has", "bf-going"];
  await db.delete(organizationRepos).where(inArray(organizationRepos.tenant, names));
  await db.delete(organizationDeletions).where(inArray(organizationDeletions.tenant, names));
  await db.delete(tenantKeys).where(inArray(tenantKeys.tenant, names));
  await db.insert(tenantKeys).values(names.map((tenant) => ({ tenant, wrapped: "env:test" })));
  await db.insert(organizationRepos).values({ tenant: "bf-has", id: "bf-has-repo" });
  await db.insert(organizationDeletions).values({ tenant: "bf-going", actor: "test", phase: "started" });

  assert.ok((await ensureEveryOrganizationRepo()) >= 1);
  const rows = await db.select().from(organizationRepos).where(inArray(organizationRepos.tenant, names));
  const by = Object.fromEntries(rows.map((r) => [r.tenant, r]));
  assert.ok(by["bf-old"], "an Organization made before signup made repositories gets one");
  assert.equal(by["bf-has"].id, "bf-has-repo", "an existing repository is kept as it is");
  assert.equal(by["bf-going"], undefined, "an Organization being deleted gets none");
  assert.equal(await ensureEveryOrganizationRepo(), 0, "a second boot makes nothing");

  await db.delete(organizationRepos).where(inArray(organizationRepos.tenant, names));
  await db.delete(organizationDeletions).where(inArray(organizationDeletions.tenant, names));
  await db.delete(tenantKeys).where(inArray(tenantKeys.tenant, names));
});
