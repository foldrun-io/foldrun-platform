// FOL-575: a peer that closes a socket mid-write fails that one call, never
// the process. The hosted entry points exit on any uncaught exception
// (core ops-log installOpsBoundary exitOnUncaught), so an 'error' event with no
// listener is an outage of the whole role: a pool client checked out with
// pool.connect() has no listener (pg-pool drops its own at checkout), and a
// child's stdin has none until one is added.
//
// Each case records any uncaught exception instead of letting the runner die
// on it, and asserts there was none.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const uncaught: Error[] = [];
const onUncaught = (err: Error) => void uncaught.push(err);
const settle = () => new Promise((r) => setTimeout(r, 150));

// A Postgres that finishes the startup handshake (AuthenticationOk,
// ReadyForQuery) and resets the connection when the first query arrives: the
// client sees ECONNRESET while its statement is in flight.
let stub: net.Server;
let port = 0;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-socket-errors-"));

before(async () => {
  process.on("uncaughtException", onUncaught);
  stub = net.createServer((sock) => {
    sock.on("error", () => {});
    let started = false;
    sock.on("data", () => {
      if (!started) {
        started = true;
        const ok = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
        const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
        sock.write(Buffer.concat([ok, ready]));
        return;
      }
      sock.resetAndDestroy();
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  port = (stub.address() as net.AddressInfo).port;
  process.env.FOLDRUN_DATABASE_URL = `postgres://foldrun@127.0.0.1:${port}/foldrun`;
  delete process.env.FOLDRUN_DATABASE_DIRECT_URL;
});

after(() => {
  process.off("uncaughtException", onUncaught);
  stub.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the shared pool: a client checked out with connect() whose socket is reset fails its statement, not the process", async () => {
  const { db } = await import("../src/db.ts");
  const pool = db()!;
  const c = await pool.connect();
  await assert.rejects(c.query("select 1"), /ECONNRESET|terminated|reset/i);
  c.release(true);
  await settle();
  assert.deepEqual(uncaught.map((e) => e.message), []);
  await pool.end().catch(() => {});
});

test("the async reads' pool: a read whose socket is reset fails that read, not the process", async () => {
  const { readWithDeadline, closeRecordsReads } = await import("../src/records-pg.ts");
  await assert.rejects(readWithDeadline("select 1", []), /ECONNRESET|terminated|reset/i);
  await settle();
  assert.deepEqual(uncaught.map((e) => e.message), []);
  await closeRecordsReads();
});

// A kubectl that exits at once without reading its stdin; the input is far
// larger than a pipe holds, so the write is still going when the reader is gone.
const BIG = "x".repeat(8 * 1024 * 1024);
const quitting = () => {
  const bin = path.join(dir, "kubectl-quits");
  fs.writeFileSync(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return bin;
};

test("run-k8s kc: kubectl gone before its input is read is a failed call, not an EPIPE that ends the process", async () => {
  process.env.FOLDRUN_KUBECTL = quitting();
  const { kc } = await import("../src/run-k8s.ts");
  const r = await kc(["apply", "-f", "-"], BIG);
  assert.equal(r.status, 1);
  await settle();
  assert.deepEqual(uncaught.map((e) => e.message), []);
});

test("account-pod kc: kubectl gone before its input is read is a failed call, not an EPIPE that ends the process", async () => {
  process.env.FOLDRUN_KUBECTL = quitting();
  const { kc } = await import("../src/account-pod.ts");
  const r = await kc(["apply", "-f", "-"], BIG);
  assert.equal(r.status, 1);
  await settle();
  assert.deepEqual(uncaught.map((e) => e.message), []);
});
