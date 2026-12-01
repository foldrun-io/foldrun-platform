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
let wrongServer: net.Server;
let port = 0;
let wrongPort = 0;
// What the stub says once the startup message has come over TLS: a connection that reached it got this exact
// error, so "TLS held" is proven by it, not by the absence of a certificate error (Codex, FOL-478).
const REACHED = "XX999";
const stub = (key: Buffer, cert: Buffer) => net.createServer((raw) => {
  raw.on("error", () => {});
  raw.once("data", () => {
    raw.write("S"); // the SSLRequest answer; the TLS handshake follows
    const t = new tls.TLSSocket(raw, { isServer: true, key, cert });
    t.on("error", () => {});
    t.once("data", () => {
      const body = Buffer.from(`SFATAL\0C${REACHED}\0Mtls stub reached\0\0`);
      const head = Buffer.alloc(5);
      head.write("E", 0);
      head.writeInt32BE(body.length + 4, 1);
      t.end(Buffer.concat([head, body]));
    });
  });
});
const listen = async (srv: net.Server) => { await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r)); return (srv.address() as net.AddressInfo).port; };
let db: typeof import("../src/db.ts");

before(async () => {
  // A CA, and a server certificate for "localhost" signed by it.
  sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=test-ca");
  sh("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost");
  fs.writeFileSync(path.join(dir, "ext.cnf"), "subjectAltName=DNS:localhost\n");
  sh("x509", "-req", "-in", "srv.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.pem", "-days", "2", "-extfile", "ext.cnf");
  // And a second CA that signed nothing here.
  sh("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "other.key", "-out", "other.pem", "-days", "2", "-subj", "/CN=other-ca");
  // A certificate the right CA signed, for another DNS name.
  sh("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "wrong.key", "-out", "wrong.csr", "-subj", "/CN=wrong.example");
  fs.writeFileSync(path.join(dir, "wrong.cnf"), "subjectAltName=DNS:wrong.example\n");
  sh("x509", "-req", "-in", "wrong.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "wrong.pem", "-days", "2", "-extfile", "wrong.cnf");
  server = stub(fs.readFileSync(path.join(dir, "srv.key")), fs.readFileSync(path.join(dir, "srv.pem")));
  port = await listen(server);
  wrongServer = stub(fs.readFileSync(path.join(dir, "wrong.key")), fs.readFileSync(path.join(dir, "wrong.pem")));
  wrongPort = await listen(wrongServer);
  db = await import("../src/db.ts");
});
after(() => {
  server.close();
  wrongServer.close();
  delete process.env.FOLDRUN_DATABASE_CA_FILE;
  delete process.env.FOLDRUN_DATABASE_URL;
  fs.rmSync(dir, { recursive: true, force: true });
});

const urlFor = (host: string, mode = "verify-full", p = port) => `postgres://foldrun@${host}:${p}/foldrun?sslmode=${mode}`;
const tryConnect = async (host: string, p = port): Promise<string> => {
  process.env.FOLDRUN_DATABASE_URL = urlFor(host, "verify-full", p);
  const c = new Client({ ...db.connectionConfig(), connectionTimeoutMillis: 3000 });
  c.on("error", () => {});
  try {
    await c.connect();
    return "connected";
  } catch (err) {
    return `${(err as { code?: string }).code ?? ""} ${(err as Error).message}`;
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
  assert.ok(r.startsWith(REACHED), `the startup message reached the server over verified TLS: ${r}`);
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
  const r = await c.connect().then(() => "connected", (e: Error & { code?: string }) => `${e.code ?? ""} ${e.message}`).finally(() => c.end().catch(() => {}));
  assert.ok(r.startsWith(REACHED), `verified against the URL's CA, not the env's: ${r}`);
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost")}&sslrootcert=${encodeURIComponent(path.join(dir, "missing.pem"))}`;
  assert.throws(() => db.connectionConfig(), /cannot be read/, "a named file that is not there refuses; no fallback to the env's");
});

test("sslrootcert= without verify-full is refused, not silently unchecked", () => {
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost", "require")}&sslrootcert=${encodeURIComponent(path.join(dir, "ca.pem"))}`;
  assert.throws(() => db.connectionConfig(), /only with sslmode=verify-full/);
});

test("a certificate the right CA signed for another DNS name is refused", async () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "ca.pem");
  const r = await tryConnect("localhost", wrongPort);
  assert.match(r, /ERR_TLS_CERT_ALTNAME_INVALID/, r);
});

test("an empty sslrootcert= is refused in any mode, never read as 'use the env's CA'", () => {
  process.env.FOLDRUN_DATABASE_CA_FILE = path.join(dir, "ca.pem");
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost")}&sslrootcert=`;
  assert.throws(() => db.connectionConfig(), /sslrootcert= is empty/);
  process.env.FOLDRUN_DATABASE_URL = `${urlFor("localhost", "require")}&sslrootcert=`;
  assert.throws(() => db.connectionConfig(), /sslrootcert= is empty/);
});
