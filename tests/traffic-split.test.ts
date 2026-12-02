// Compute traffic by direction (3 Dec 2026): a pod's and a warm build's
// bytes are read received and sent apart, each priced on its own.
import test from "node:test";
import assert from "node:assert/strict";
import { netOf, parseNetDev } from "../src/account-pod.ts";
import { parseWarmOutput } from "../src/runtime-warm.ts";

const NET_DEV = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999     100    0    0    0     0          0         0  9999999     100    0    0    0     0       0          0
  eth0: 3000000    2000    0    0    0     0          0         0   500000    1000    0    0    0     0       0          0
  eth1:    1000      10    0    0    0     0          0         0     2000      20    0    0    0     0       0          0
`;

test("/proc/net/dev: bytes received and sent apart, every interface but the loopback", () => {
  assert.deepEqual(parseNetDev(NET_DEV), { rx: 3_001_000, tx: 502_000 });
  assert.deepEqual(parseNetDev(""), { rx: 0, tx: 0 });
});

test("a pod session's bytes: the sum and each way; a pod that could not answer names no direction", () => {
  assert.deepEqual(netOf({ rx: 30, tx: 5 }), { netBytes: 35, netInBytes: 30, netOutBytes: 5 });
  assert.deepEqual(netOf(null), { netBytes: 0 }, "unread: no direction, never a measured zero");
});

test("a warm build's line carries received and sent; an older line its total alone", () => {
  const now = parseWarmOutput(JSON.stringify({ log: ["ok"], error: null, netBytes: 35, netInBytes: 30, netOutBytes: 5 }));
  assert.deepEqual([now.netBytes, now.netInBytes, now.netOutBytes], [35, 30, 5]);
  const old = parseWarmOutput(JSON.stringify({ log: ["ok"], error: null, netBytes: 35 }));
  assert.deepEqual([old.netBytes, old.netInBytes, old.netOutBytes], [35, undefined, undefined]);
  const junk = parseWarmOutput(JSON.stringify({ log: [], error: null, netInBytes: "x", netOutBytes: -4 }));
  assert.deepEqual([junk.netInBytes, junk.netOutBytes], [undefined, undefined]);
});
