// The guarded connection a WebSocket tool opens from the platform (FOL-681):
// an internal name, a private IP literal, or a name that resolves inward is
// refused before anything is sent; a public one connects; core's tool test
// goes through it when the platform guards tenant URLs.
//
//   node --test tests/ws-connect.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { connectPublic } from "../src/ws-connect.ts";
import { PrivateAddressError } from "../src/ssrf.ts";

test("connectPublic: internal names, private literals and metadata addresses are refused before connecting", async () => {
  delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  for (const url of ["ws://127.0.0.1:9/s", "wss://[::1]/s", "ws://169.254.169.254/latest", "wss://10.0.0.5/s", "ws://localhost:8080/", "wss://api.svc/x", "ws://redis/", "wss://db.internal/"]) {
    await assert.rejects(connectPublic(url, { timeoutMs: 2000, bound: false }), (err: unknown) => {
      assert.ok(err instanceof PrivateAddressError, `${url}: ${String(err)}`);
      return true;
    });
  }
  await assert.rejects(connectPublic("https://example.com/", { timeoutMs: 2000, bound: false }), /not a WebSocket address/);
});

test("connectPublic: where private egress is allowed, loopback is reached — but never with a bound secret", async () => {
  const server = net.createServer((s) => s.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  try {
    const sock = await connectPublic(`ws://127.0.0.1:${port}/s`, { timeoutMs: 2000, bound: false });
    assert.ok(sock instanceof net.Socket);
    sock.destroy();
    await assert.rejects(connectPublic(`ws://127.0.0.1:${port}/s`, { timeoutMs: 2000, bound: true }), /this machine's own address, and the request carries a secret bound to sites/);
    await assert.rejects(connectPublic(`ws://localhost:${port}/s`, { timeoutMs: 2000, bound: true }), /this machine's own address/);
  } finally {
    delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
    server.close();
  }
});
