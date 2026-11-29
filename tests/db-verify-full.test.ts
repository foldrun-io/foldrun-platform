// FOL-489: the platform's connection to RDS verifies the server
// (sslmode=verify-full + FOLDRUN_DATABASE_CA_FILE) instead of trusting
// whatever answers. The handshake half uses a throwaway CA made with openssl
// and a stand-in server that speaks only Postgres's SSLRequest and TLS.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { Client } from "pg";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-verify-full-"));
const sh = (...a: string[]) => execFileSync("openssl", a, { cwd: dir, stdio: "pipe" });
let server: net.Server;
let port = 0;
let db: typeof import("../src/db.ts");

before(async () => {
  // A CA, and a server certificate for "localhost" signed by it.
  sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=test-ca");
  sh("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost");
  fs.writeFileSync(path.join(dir, "ext.cnf"), "subjectAltName=DNS:localhost\n");
  sh("x509", "-req", "-in", "srv.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.pem", "-days", "2", "-extfile", "ext.cnf");
  // And a second CA that signed nothing here.
  sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "other.key", "-out", "other.pem", "-days", "2", "-subj", "/CN=other-ca");
  const key = fs.readFileSync(path.join(dir, "srv.key"));
  const cert = fs.readFileSync(path.join(dir, "srv.pem"));
  server = net.createServer((raw) => {
    raw.on("error", () => {});
    raw.once("data", () => {
      raw.write("S"); // the SSLRequest answer; the TLS handshake follows
      const t = new tls.TLSSocket(raw, { isServer: true, key, cert });
      t.on("error", () => {});
      t.once("data", () => t.destroy()); // the startup message: TLS held, enough
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as net.AddressInfo).port;
  db = await import("../src/db.ts");
});
after(() => {
  server.close();
  delete process.env.FOLDRUN_DATABASE_CA_FILE;
  delete process.env.FOLDRUN_DATABASE_URL;
  fs.rmSync(dir, { recursive: true, force: true });
});

const urlFor = (host: string, mode = "verify-full") => `postgres://foldrun@${host}:${port}/foldrun?sslmode=${mode}`;
const tryConnect = async (host: string): Promise<string> => {
  process.env.FOLDRUN_DATABASE_URL = urlFor(host);
  const c = new Client({ ...db.connectionConfig(), connectionTimeoutMillis: 3000 });
  c.on("error", () => {});
  try {
    await c.connect();
    return "connected";
  } catch (err) {
    return String((err as Error).message);
  } finally {
    c.end().catch(() => {});
  }
};

test("verify-full without a CA file, or with one that cannot be read or holds no certificate, refuses", () => {
  process.env.FOLDRUN_DATABASE_URL = urlFor("localhost");
  delete process.env.FOLDRUN_DATABASE_CA_FILE;
  assert.throws(() => db.connectionConfig(), /needs FOLDRUN_DATABASE_CA_FILE/);
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "missing.pem");
  assert.throws(() => db.connectionConfig(), /cannot be read/);
  fs.writeFileSync(path.join(dir, "empty.pem"), "nothing here\n");
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "empty.pem");
  assert.throws(() => db.connectionConfig(), /holds no certificate/);
});

test("verify-full with a CA turns on verification; require is what it was", () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "ca.pem");
  process.env.FOLDRUN_DATABASE_URL = urlFor("localhost");
  const ssl = db.connectionConfig().ssl as { ca: string; rejectUnauthorized: boolean };
  assert.equal(ssl.rejectUnauthorized, true);
  assert.match(ssl.ca, /BEGIN CERTIFICATE/);
  process.env.FOLDRUN_DATABASE_URL = urlFor("localhost", "require");
  assert.deepEqual(db.connectionConfig().ssl, { rejectUnauthorized: false });
  process.env.FOLDRUN_DATABASE_URL = urlFor("localhost", "disable");
  assert.equal(db.connectionConfig().ssl, undefined);
});

test("a server whose certificate the CA signed, for the host asked, is accepted (TLS up)", async () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "ca.pem");
  const r = await tryConnect("localhost");
  assert.doesNotMatch(r, /certificate|self.signed|unable to verify|hostname|altnames/i, r);
});

test("a certificate from another CA is refused", async () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "other.pem");
  const r = await tryConnect("localhost");
  assert.match(r, /certificate|self.signed|unable to verify/i, r);
});

test("a certificate for another host name is refused", async () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "ca.pem");
  const r = await tryConnect("127.0.0.1");
  assert.match(r, /altnames|hostname|IP/i, r);
});

// FOL-478: the pooled URL names its own CA (the pooler's), the direct one keeps FOLDRUN_DATABASE_CA_FILE (RDS's).
test("sslrootcert= in the URL is the CA for that URL alone, over FOLDRUN_DATABASE_CA_FILE", async () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "other.pem"); // would refuse this server
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost")}&sslrootcert=${encodeURIComponent(path.join(dir, "ca.pem"))}`;
  const ssl = db.connectionConfig().ssl as { ca: string };
  assert.equal(ssl.ca, fs.readFileSync(path.join(dir, "ca.pem"), "utf8"));
  const c = new Client({ ...db.connectionConfig(), connectionTimeoutMillis: 3000 });
  c.on("error", () => {});
  const r = await c.connect().then(() => "connected", (e: Error) => e.message).finally(() => c.end().catch(() => {}));
  assert.doesNotMatch(r, /certificate|self.signed|unable to verify|hostname|altnames/i, r);
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost")}&sslrootcert=${encodeURIComponent(path.join(dir, "missing.pem"))}`;
  assert.throws(() => db.connectionConfig(), /cannot be read/, "a named file that is not there refuses; no fallback to the env's");
});

test("sslrootcert= without verify-full is refused, not silently unchecked", () => {
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost", "require")}&sslrootcert=${encodeURIComponent(path.join(dir, "ca.pem"))}`;
  assert.throws(() => db.connectionConfig(), /only with sslmode=verify-full/);
});
