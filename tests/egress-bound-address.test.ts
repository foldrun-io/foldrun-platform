// fix-secret-binding-3 (Codex, P1-c/d): a request carrying a secret bound to
// sites never reaches this machine, even on an install that allows private
// egress — checked on the address the connection uses, not the name, and on
// every way out (a request, a client certificate's, a WebSocket upgrade).
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { isLoopbackAddress, isOwnAddress, boundLookup, fetchPublic, upgradePublic, PrivateAddressError } from "../src/ssrf.ts";

function withPrivate<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
  return fn().finally(() => {
    if (prev === undefined) delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
    else process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = prev;
  });
}

test("isLoopbackAddress: v4, v6, v4-mapped and unspecified; private ranges are not loopback", () => {
  for (const a of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "::1", "::", "::ffff:127.0.0.1", "[::1]", "::ffff:7f00:1"]) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of ["10.0.0.1", "192.168.1.1", "8.8.8.8", "2001:db8::1"]) assert.equal(isLoopbackAddress(a), false, a);
});

test("boundLookup refuses a name that resolves to this machine", async () => {
  const err = await new Promise<Error | null>((resolve) => boundLookup("localhost", {}, (e: Error | null) => resolve(e)));
  assert.ok(err instanceof PrivateAddressError, String(err));
  assert.match(err!.message, /this machine's own address/);
});

test("private egress allowed: a bound request to a name resolving to loopback is refused at connect; an unbound one is not refused by the guard", () =>
  withPrivate(async () => {
    await assert.rejects(fetchPublic("https://localhost:47123/", { method: "GET" }, { bound: true, maxBytes: 10 }), (e: Error) => /own address/.test(`${e.message} ${(e as { cause?: Error }).cause?.message ?? ""}`));
    // Unbound: the guard lets it try, so the failure is the closed port, not a refusal.
    await assert.rejects(fetchPublic("https://localhost:47123/", { method: "GET" }, { maxBytes: 10 }), (e: Error) => !/own address/.test(`${e.message} ${(e as { cause?: Error }).cause?.message ?? ""}`));
  }));

test("private egress allowed: a bound WebSocket upgrade to a loopback literal is refused before connecting", () =>
  withPrivate(async () => {
    assert.throws(() => upgradePublic("https://127.0.0.1:47123/ws", { headers: {}, bound: true }), PrivateAddressError);
    const req = upgradePublic("https://127.0.0.1:47123/ws", { headers: {} });
    assert.equal(typeof req.end, "function", "unbound: allowed to try");
    req.on("error", () => {});
    req.destroy();
  }));

test("isOwnAddress: this machine's own interface addresses count, not only loopback (Codex, fix-secret-binding-3)", () => {
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4");
  if (lan) assert.equal(isOwnAddress(lan.address), true, lan.address);
  assert.equal(isOwnAddress("127.0.0.1"), true);
  assert.equal(isOwnAddress("8.8.8.8"), false);
});

test("default policy (no private egress): a bound request to this machine's own address is refused too, a public one on its interface included (Codex, fix-secret-binding-3)", async () => {
  const prev = process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  try {
    const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4");
    if (lan) assert.throws(() => upgradePublic(`https://${lan.address}:47123/ws`, { headers: {}, bound: true }), PrivateAddressError);
    const err = await new Promise<Error | null>((resolve) => boundLookup("localhost", {}, (e: Error | null) => resolve(e)));
    assert.ok(err instanceof PrivateAddressError);
  } finally {
    if (prev !== undefined) process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = prev;
  }
});

test("a public address on this machine's interface is refused for a bound request, never for an unbound one's guard choice (Codex r3)", () => {
  const real = os.networkInterfaces;
  (os as { networkInterfaces: typeof os.networkInterfaces }).networkInterfaces = () => ({ eth9: [{ address: "8.8.4.4", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "8.8.4.4/24" }] });
  const prev = process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
  try {
    assert.equal(isOwnAddress("8.8.4.4"), true);
    assert.throws(() => upgradePublic("https://8.8.4.4:47123/ws", { headers: {}, bound: true }), PrivateAddressError);
  } finally {
    (os as { networkInterfaces: typeof os.networkInterfaces }).networkInterfaces = real;
    if (prev !== undefined) process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = prev;
  }
});
