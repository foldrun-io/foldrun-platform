// Next bundles the boot file and the routes apart, each with its own copy of
// every module here. What boot reads or runs must serve every copy (24 Dec
// 2026: found one module at a time, in the choices, the provider keys, the
// account keys and the records routing). DB-gated.
//
//   FOLDRUN_TEST_DATABASE_URL=… node --test tests/boot-state-copies-pg.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("boot state across copies (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY = "boot-state-copies-test-install-key";
  process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-copies-"));

  // A stand-in KMS that holds every Decrypt until told: a reload has read its
  // rows and is stopped before it stores a key. Its address and made-up
  // credentials are set before anything can make the KMS client (the client is
  // kept, and would otherwise be this machine's own AWS account's).
  let release = () => {};
  let asked = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const reading = new Promise<void>((r) => (asked = r));
  const kms = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const b = JSON.parse(body);
    const decrypt = String(req.headers["x-amz-target"]).endsWith("Decrypt");
    if (decrypt) {
      asked();
      await gate;
    }
    res.setHeader("content-type", "application/x-amz-json-1.1");
    res.end(JSON.stringify(decrypt ? { KeyId: "k", Plaintext: b.CiphertextBlob } : { KeyId: "k", CiphertextBlob: b.Plaintext }));
  });
  const forget = async () => {
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    pgSyncOne("DELETE FROM tenant_keys WHERE tenant LIKE 'copies%'"); // also what a failed run left
  };

  before(async () => {
    await new Promise<void>((r) => kms.listen(0, "127.0.0.1", r));
    delete process.env.AWS_PROFILE;
    Object.assign(process.env, {
      AWS_ENDPOINT_URL_KMS: `http://127.0.0.1:${(kms.address() as AddressInfo).port}`,
      AWS_REGION: "us-east-2", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
      FOLDRUN_KMS_KEY_ID: "k",
    });
    delete process.env.AWS_SESSION_TOKEN;
    const { migrate } = await import("../src/db.ts");
    await migrate();
    await forget();
  });
  after(async () => {
    const { stopRoutingWatch } = await import("../src/records-routing.ts");
    await stopRoutingWatch();
    const { closePgSync, pgSyncOne } = await import("../src/pg-sync.ts");
    pgSyncOne("DELETE FROM records_routing");
    await forget();
    kms.closeAllConnections();
    kms.close();
    await closePgSync();
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });

  test("an account key boot loaded opens in a route's copy at once, and a destroyed one is gone from it", async () => {
    const boot = await import("../src/tenant-keys.ts");
    const route = (await import(`../src/tenant-keys.ts?${"route"}`)) as typeof boot;
    assert.notEqual(route.tenantKey, boot.tenantKey, "another copy of the module");
    await boot.ensureTenantKey("copies1");
    const own = boot.tenantKey("copies1");
    assert.ok(own);
    assert.deepEqual(route.tenantKey("copies1"), own, "no first miss, so nothing read or written under the install key");
    await boot.destroyTenantKey("copies1");
    assert.equal(route.tenantKey("copies1"), null, "destroyed in every copy");
  });

  test("a key destroyed on another pod is dropped at the next reload, and a reload under way never brings one back", async () => {
    const keys = await import("../src/tenant-keys.ts");
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    await keys.ensureTenantKey("copies2");
    await keys.ensureTenantKey("copies3");
    pgSyncOne("DELETE FROM tenant_keys WHERE tenant = $1", ["copies2"]); // another pod's destroy
    await keys.loadTenantKeys();
    assert.equal(keys.tenantKey("copies2"), null);
    assert.ok(keys.tenantKey("copies3"), "an account still there keeps its key");
    await keys.destroyTenantKey("copies3");
  });

  test("a key destroyed or minted here while a reload is opening keys stays as it is now", async () => {
    const keys = await import("../src/tenant-keys.ts");
    process.env.FOLDRUN_ROOT_KEY = "kms";
    try {
      await keys.ensureTenantKey("copies5");
      const reload = keys.loadTenantKeys();
      await reading;
      await keys.destroyTenantKey("copies5");
      await keys.ensureTenantKey("copies6"); // the read under way never saw its row
      release();
      await reload;
      assert.equal(keys.tenantKey("copies5"), null, "not brought back");
      assert.ok(keys.tenantKey("copies6"), "not dropped");
      await keys.destroyTenantKey("copies6");
    } finally {
      release();
      delete process.env.FOLDRUN_ROOT_KEY;
    }
  });

  test("a route's copy answers on the routing boot follows, and acknowledges what it reads itself", async () => {
    const boot = await import("../src/records-routing.ts");
    const route = (await import(`../src/records-routing.ts?${"route"}`)) as typeof boot;
    const { pgSyncOne } = await import("../src/pg-sync.ts");
    assert.notEqual(route.routeOf, boot.routeOf, "another copy of the module");
    pgSyncOne("DELETE FROM records_routing");
    pgSyncOne("DELETE FROM records_routing_pods");
    boot.resetRoutingForTest();
    process.env.FOLDRUN_RECORDS_ROUTING_BEAT_MS = "600000"; // only the first beat: what follows is the route's own read
    boot.startRoutingWatch();
    for (let i = 0; i < 100 && !boot.routingLeaseFreshForTest(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(route.routingPod(), boot.routingPod(), "one process, one name in the barrier");
    assert.equal(route.routingLeaseFreshForTest(), true, "boot's read serves the route");

    pgSyncOne(boot.BUMP_GEN);
    route.loadRoutingSync();
    const acked = pgSyncOne("SELECT p.gen::int AS acked, r.gen::int AS current FROM records_routing_pods p, records_routing r WHERE p.pod = $1 AND r.tenant = '*'", [boot.routingPod()]).rows[0]!;
    assert.equal(acked.acked, acked.current, "a lease the route renews is acknowledged");
  });
}
