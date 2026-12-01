// FOLDRUN_DATABASE_REQUIRE_VERIFIED (FOL-478): with the flag, a database URL that is not sslmode=verify-full is
// refused, at boot and at connection; without it nothing changes. No database needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-require-verified-"));
const KEYS = ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_DIRECT_URL", "FOLDRUN_DATABASE_REQUIRE_VERIFIED", "FOLDRUN_DATABASE_CA_FILE"] as const;
const keep: Record<string, string | undefined> = {};
let db: typeof import("../src/db.ts");
let ca = "";

before(async () => {
  for (const k of KEYS) keep[k] = process.env[k];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=test-ca"], { cwd: dir, stdio: "pipe" });
  ca = path.join(dir, "ca.pem");
  db = await import("../src/db.ts");
});
after(() => {
  for (const k of KEYS) {
    if (keep[k] === undefined) delete process.env[k];
    else process.env[k] = keep[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const set = (pooled: string, direct?: string, flag?: string) => {
  process.env.FOLDRUN_DATABASE_URL = pooled;
  if (direct === undefined) delete process.env.FOLDRUN_DATABASE_DIRECT_URL;
  else process.env.FOLDRUN_DATABASE_DIRECT_URL = direct;
  if (flag === undefined) delete process.env.FOLDRUN_DATABASE_REQUIRE_VERIFIED;
  else process.env.FOLDRUN_DATABASE_REQUIRE_VERIFIED = flag;
  process.env.FOLDRUN_DATABASE_CA_FILE = ca;
};
const good = "postgres://foldrun@db.example:5432/foldrun?sslmode=verify-full";

test("without the flag every mode still works, as before", () => {
  for (const q of ["", "?sslmode=disable", "?sslmode=require", "?sslmode=verify-full"]) {
    set(`postgres://foldrun@db.example:5432/foldrun${q}`);
    db.assertDatabaseTlsVerified();
    db.connectionConfig();
    db.directConnectionConfig();
  }
});

test("with the flag, anything but verify-full is refused, naming the host and the mode, not the URL", () => {
  for (const [q, said] of [["", "nothing"], ["?sslmode=disable", "disable"], ["?sslmode=require", "require"], ["?sslmode=prefer", "prefer"]] as const) {
    set(`postgres://foldrun:hunter2@db.example:5432/foldrun${q}`, undefined, "1");
    assert.throws(() => db.connectionConfig(), (e: Error) => e.message.includes("db.example") && e.message.includes(`it says ${said}`) && !e.message.includes("hunter2"));
    assert.throws(() => db.assertDatabaseTlsVerified(), /sslmode=verify-full/);
  }
});

test("with the flag, verify-full passes, and both URLs are checked: a good pooled URL does not excuse a bad direct one", () => {
  set(good, undefined, "1");
  db.assertDatabaseTlsVerified();
  set(good, "postgres://foldrun@rds.example:5432/foldrun?sslmode=require", "true");
  db.connectionConfig();
  assert.throws(() => db.assertDatabaseTlsVerified(), /rds\.example.*it says require/);
  assert.throws(() => db.directConnectionConfig(), /rds\.example/);
  set(good, good.replace("db.example", "rds.example"), "yes");
  db.assertDatabaseTlsVerified();
});

test("the flag is off for anything but 1/true/yes, and without a database it checks nothing", () => {
  set("postgres://foldrun@db.example:5432/foldrun?sslmode=require", undefined, "0");
  db.assertDatabaseTlsVerified();
  set("postgres://foldrun@db.example:5432/foldrun?sslmode=require", undefined, "1");
  delete process.env.FOLDRUN_DATABASE_URL;
  db.assertDatabaseTlsVerified();
});
