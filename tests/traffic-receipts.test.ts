// Traffic receipts (traffic billing slice 2, shadow meter): what a step's
// relays moved through the egress proxy, keyed by the step's meter id,
// applied as cumulative checkpoints so a replay or a reorder adds nothing.
//
//   node --test tests/traffic-receipts.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
process.env.FOLDRUN_SECRET_KEY ??= "traffic-receipts-test-key";
process.env.FOLDRUN_TRAFFIC_CHECKPOINT_BYTES = "1000";
// A short clock, so a test can wait past it (a meter that gave up writes no
// faster than this).
process.env.FOLDRUN_TRAFFIC_CHECKPOINT_MS = "2000";
delete process.env.FOLDRUN_REDIS_URL;

const { checkpoint, readReceipt, receiptKeyOf, RelayMeter, resetReceiptsForTest } = await import("../src/traffic-receipts.ts");
const { egressHooks, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
import type { EgressGrant } from "../../foldrun-core/src/egress.ts";

const key = { tenant: "acme", runId: "run-1", meter: "0f6b3c1e-aaaa-bbbb-cccc-123456789abc" };

test("a checkpoint adds only its advance: a replay, an older one and a smaller one add nothing", async () => {
  resetReceiptsForTest();
  assert.equal(await readReceipt(key), null, "nothing seen: no receipt");
  assert.equal(await checkpoint(key, "w1", 1, 100, 10, "billable"), true);
  assert.equal(await checkpoint(key, "w1", 1, 100, 10, "billable"), false, "the same checkpoint again (a lost acknowledgement)");
  assert.equal(await checkpoint(key, "w1", 3, 300, 30, "billable"), true);
  assert.equal(await checkpoint(key, "w1", 2, 200, 20, "billable"), false, "an older one arriving late");
  assert.deepEqual(await readReceipt(key), { rxBytes: 300, txBytes: 30, exemptRxBytes: 0, exemptTxBytes: 0 });
  assert.equal(await checkpoint(key, "w1", 4, 250, 40, "billable"), true);
  assert.deepEqual(await readReceipt(key), { rxBytes: 300, txBytes: 40, exemptRxBytes: 0, exemptTxBytes: 0 }, "a counter never goes back");
});

test("writers add up, from any lease of the step; exempt bytes are kept apart", async () => {
  resetReceiptsForTest();
  await checkpoint(key, "tunnel-a", 1, 1_000, 100, "billable");
  await checkpoint(key, "tunnel-b", 1, 2_000, 200, "billable"); // a second lease after a driver restart
  await checkpoint(key, "browse", 1, 5_000, 50, "exempt");
  assert.deepEqual(await readReceipt(key), { rxBytes: 3_000, txBytes: 300, exemptRxBytes: 5_000, exemptTxBytes: 50 });
  assert.equal(await readReceipt({ ...key, meter: "another-step-0000" }), null, "another step's receipt is its own");
});

test("a relay meter checkpoints on bytes, and its close sends the rest once", async () => {
  resetReceiptsForTest();
  const { setCheckpointForTest } = await import("../src/traffic-receipts.ts");
  const writes: number[] = [];
  setCheckpointForTest(async (k, w, seq, rx, tx, leg) => {
    writes.push(rx);
    return checkpoint(k, w, seq, rx, tx, leg);
  });
  const m = new RelayMeter(key, "billable");
  m.update({ rx: 400, tx: 0 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(writes, [], "under the byte threshold and the clock: not yet");
  m.update({ rx: 1_200, tx: 10 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(writes, [1_200], "past 1000 bytes: a checkpoint");
  setCheckpointForTest(null);
  m.close({ rx: 1_500, tx: 20 });
  m.close({ rx: 1_500, tx: 20 });
  m.update({ rx: 9_999, tx: 9_999 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await readReceipt(key), { rxBytes: 1_500, txBytes: 20, exemptRxBytes: 0, exemptTxBytes: 0 });
});

test("only a lease with a well-formed meter id has a receipt", () => {
  assert.deepEqual(receiptKeyOf({ tenant: "a", runId: "r", meter: key.meter }), { tenant: "a", runId: "r", meter: key.meter });
  assert.equal(receiptKeyOf({ tenant: "a", runId: "r" }), null, "a purpose lease with no step");
  assert.equal(receiptKeyOf({ tenant: "a", runId: "r", meter: "x:y" }), null, "no separators into the store key");
});

test("a tunnel through the forward door is counted on its step's receipt, wire bytes each way, every lease of the step together", async () => {
  resetReceiptsForTest();
  // The site: reads what it is sent, answers with 5000 bytes.
  const site = net.createServer((s) => {
    s.once("data", () => s.end(Buffer.alloc(5_000, 1)));
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const sitePort = (site.address() as net.AddressInfo).port;
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  const meter = "7d1c2b3a-1111-2222-3333-444455556666";
  const tunnel = async (token: string, send: number) => {
    const sock = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: proxy.port, method: "CONNECT", path: `localhost:${sitePort}`, headers: { "proxy-authorization": `Basic ${Buffer.from(`foldrun:${token}`).toString("base64")}` } });
      req.on("connect", (_res, s) => resolve(s));
      req.on("error", reject);
      req.end();
    });
    let got = 0;
    await new Promise<void>((resolve) => {
      sock.on("data", (d) => (got += d.length));
      sock.on("close", () => resolve());
      sock.write(Buffer.alloc(send, 2));
    });
    return got;
  };
  try {
    const grant = (): EgressGrant => ({ secrets: {}, network: { level: "trusted", hosts: ["localhost"] } });
    const first = (await egressHooks.lease({ tenant: "acme", runId: "run-receipt", grant: grant(), step: 0, meter } as never))!;
    assert.equal(await tunnel(new URL(first.proxy!).password, 300), 5_000);
    // The step's next lease (a new driver after a restart): the same receipt.
    const second = (await egressHooks.lease({ tenant: "acme", runId: "run-receipt", grant: grant(), step: 0, meter } as never))!;
    assert.equal(await tunnel(new URL(second.proxy!).password, 200), 5_000);
    await new Promise((r) => setTimeout(r, 50));
    const r = await first.traffic!();
    assert.deepEqual(r, { rxBytes: 10_000, txBytes: 500, exemptRxBytes: 0, exemptTxBytes: 0 });
    await first.release();
    await second.release();
    assert.deepEqual(await second.traffic!(), r, "the receipt outlives its leases");
    const other = (await egressHooks.lease({ tenant: "acme", runId: "run-receipt", grant: grant() }))!;
    assert.equal(await other.traffic!(), null, "a lease with no meter id writes and reads no receipt");
    await other.release();
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
    site.close();
  }
});

// The same rules through the Lua script, against a real Valkey/Redis when one
// is given: FOLDRUN_TEST_REDIS_URL=redis://127.0.0.1:6379 node --test tests/traffic-receipts.test.ts
const redisUrl = process.env.FOLDRUN_TEST_REDIS_URL;
test("on Redis: advance only, writers add, exempt apart, kept with an expiry", { skip: !redisUrl && "no FOLDRUN_TEST_REDIS_URL" }, async () => {
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
    process.env.FOLDRUN_REDIS_URL = ${JSON.stringify(redisUrl)};
    const { checkpoint, readReceipt } = await import(${JSON.stringify(new URL("../src/traffic-receipts.ts", import.meta.url).href)});
    const { cache } = await import(${JSON.stringify(new URL("../src/cache.ts", import.meta.url).href)});
    if (cache().status !== "ready") await new Promise((r) => cache().once("ready", r));
    const key = { tenant: "acme", runId: "run-redis-" + Date.now(), meter: "0f6b3c1e-aaaa-bbbb-cccc-123456789abc" };
    const out = [];
    out.push(await checkpoint(key, "w1", 1, 100, 10, "billable"));
    out.push(await checkpoint(key, "w1", 1, 100, 10, "billable"));
    out.push(await checkpoint(key, "w1", 3, 3e12, 30, "billable"));
    out.push(await checkpoint(key, "w1", 2, 200, 20, "billable"));
    out.push(await checkpoint(key, "w2", 1, 50, 5, "billable"));
    out.push(await checkpoint(key, "b", 1, 7, 1, "exempt"));
    out.push(await readReceipt(key));
    out.push(await cache().ttl("foldrun:traffic:" + key.tenant + ":" + key.runId + ":" + key.meter));
    console.log(JSON.stringify(out));
    await cache().quit();
  `], { encoding: "utf8", env: { ...process.env }, timeout: 20_000 });
  // The code only: the URL may carry credentials (Codex).
  assert.ok(!run.error, `the Redis check did not finish (is FOLDRUN_TEST_REDIS_URL up?): ${(run.error as NodeJS.ErrnoException | undefined)?.code}`);
  assert.equal(run.status, 0, run.stderr.replaceAll(redisUrl!, "<FOLDRUN_TEST_REDIS_URL>"));
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.slice(0, 6), [true, false, true, false, true, true]);
  assert.deepEqual(out[6], { rxBytes: 3e12 + 50, txBytes: 35, exemptRxBytes: 7, exemptTxBytes: 1 }, "large counters survive the script's number handling");
  assert.ok(out[7] > 13 * 86_400, `kept with an expiry: ${out[7]}`);
});

test("a tunnel still open at release is closed by it, and its bytes are in the read right after", async () => {
  resetReceiptsForTest();
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  const echoPort = (echo.address() as net.AddressInfo).port;
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  try {
    const meter = "aa11bb22-3333-4444-5555-666677778888";
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-open", grant: { secrets: {}, network: { level: "trusted", hosts: ["localhost"] } }, step: 0, meter } as never))!;
    const sock = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: proxy.port, method: "CONNECT", path: `localhost:${echoPort}`, headers: { "proxy-authorization": `Basic ${Buffer.from(`foldrun:${new URL(lease.proxy!).password}`).toString("base64")}` } });
      req.on("connect", (_res, s) => resolve(s));
      req.on("error", reject);
      req.end();
    });
    await new Promise<void>((resolve) => {
      let got = 0;
      sock.on("data", (d) => {
        got += d.length;
        if (got >= 400) resolve();
      });
      sock.write(Buffer.alloc(400, 3));
    });
    await lease.release();
    const r = await lease.traffic!();
    assert.deepEqual([r?.rxBytes, r?.txBytes], [400, 400], "the echo's 400 bytes each way, counted at release, not at the next sweep");
    sock.destroy();
  } finally {
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
    echo.close();
  }
});

test("an outage: one write at a time, the newest counts land once the store answers, and a read waits for them", async () => {
  resetReceiptsForTest();
  const { setCheckpointForTest } = await import("../src/traffic-receipts.ts");
  let fails = 3;
  const calls: number[] = [];
  let inFlight = 0;
  let most = 0;
  setCheckpointForTest(async (k, w, seq, rx, tx, leg) => {
    calls.push(rx);
    most = Math.max(most, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    if (fails-- > 0) throw new Error("store down");
    return checkpoint(k, w, seq, rx, tx, leg);
  });
  const quiet = console.error;
  console.error = () => undefined;
  try {
    const m = new RelayMeter(key, "billable");
    m.update({ rx: 5_000, tx: 0 }); // past the threshold: a write (fails)
    m.update({ rx: 9_000, tx: 0 }); // another crossing while it is in flight: queued, not a second chain
    m.close({ rx: 9_500, tx: 10 });
    const r = await readReceipt(key, 10_000);
    assert.deepEqual(r, { rxBytes: 9_500, txBytes: 10, exemptRxBytes: 0, exemptTxBytes: 0 }, "the read waited through the retries for the close's counts");
    assert.equal(most, 1, "never two writes of one meter at once");
    assert.ok(calls.length <= 5, `a handful of writes, not a chain per crossing: ${calls}`);
    assert.equal(calls.at(-1), 9_500, "the last write carries the newest counts");
  } finally {
    console.error = quiet;
    setCheckpointForTest(null);
  }
});

test("a read of an open meter under the threshold gets what it has counted, at once", async () => {
  resetReceiptsForTest();
  const m = new RelayMeter(key, "billable");
  m.update({ rx: 10, tx: 0 });
  const t0 = Date.now();
  assert.equal((await readReceipt(key, 5_000))?.rxBytes, 10, "the read asks the meter to send now");
  assert.ok(Date.now() - t0 < 500);
  m.close();
});

test("after it gives up, a meter writes no faster than its clock, and its close gets a full set of tries a read waits for", async () => {
  resetReceiptsForTest();
  const { setCheckpointForTest } = await import("../src/traffic-receipts.ts");
  let down = true;
  let calls = 0;
  setCheckpointForTest(async (k, w, seq, rx, tx, leg) => {
    calls += 1;
    if (down) throw new Error("store down");
    return checkpoint(k, w, seq, rx, tx, leg);
  });
  const quiet = console.error;
  console.error = () => undefined;
  try {
    const m = new RelayMeter(key, "billable");
    m.update({ rx: 2_000, tx: 0 });
    // Through its retries (250 + 500 + 1000 + 2000 + 4000 ms) to giving up.
    await new Promise((r) => setTimeout(r, 8_500));
    const atGiveUp = calls;
    assert.equal(atGiveUp, 6, "the first write and five retries");
    for (let i = 1; i <= 10; i++) m.update({ rx: 2_000 + i * 2_000, tx: 0 });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(calls, atGiveUp, "updates past the threshold start no write while it has given up");
    down = false;
    m.close({ rx: 30_000, tx: 5 });
    assert.deepEqual(await readReceipt(key, 5_000), { rxBytes: 30_000, txBytes: 5, exemptRxBytes: 0, exemptTxBytes: 0 }, "the close's bytes land and the read waited for them");
  } finally {
    console.error = quiet;
    setCheckpointForTest(null);
  }
});

test("an expired memory receipt is not revived by a new checkpoint", async () => {
  resetReceiptsForTest();
  const realNow = Date.now;
  try {
    await checkpoint(key, "old", 1, 20, 0, "billable");
    Date.now = () => realNow() + 15 * 86_400_000;
    await checkpoint(key, "new", 1, 1, 0, "billable");
    assert.equal((await readReceipt(key))?.rxBytes, 1, "only the new byte");
  } finally {
    Date.now = realNow;
  }
});

test("a CONNECT that registers after its lease was released here is closed at once", async () => {
  const { closeTunnelsOf, trackTunnel, tunnelsOpen } = await import("../src/egress-tunnels.ts");
  const server = net.createServer(() => undefined);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  try {
    closeTunnelsOf("tok-late");
    const s = await new Promise<net.Socket>((r) => { const c = net.connect(port, "127.0.0.1", () => r(c)); });
    let finished = 0;
    assert.equal(trackTunnel("tok-late", s, () => (finished += 1)), false);
    assert.equal(s.destroyed, true);
    assert.equal(finished, 1, "its meter finished first");
    assert.equal(tunnelsOpen("tok-late"), 0);
  } finally {
    server.close();
  }
});

test("a closed meter stops for good after its tries, and a close mid-backoff starts its tries at once", async () => {
  resetReceiptsForTest();
  const { setCheckpointForTest } = await import("../src/traffic-receipts.ts");
  let calls = 0;
  let down = true;
  const at: number[] = [];
  setCheckpointForTest(async (k, w, seq, rx, tx, leg) => {
    calls += 1;
    at.push(Date.now());
    if (down) throw new Error("store down");
    return checkpoint(k, w, seq, rx, tx, leg);
  });
  const quiet = console.error;
  console.error = () => undefined;
  try {
    const m = new RelayMeter(key, "billable");
    m.update({ rx: 2_000, tx: 0 });
    await new Promise((r) => setTimeout(r, 1_000)); // two retries in, backing off
    const before = calls;
    const t0 = Date.now();
    m.close({ rx: 2_500, tx: 0 });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(calls === before + 1 && at.at(-1)! - t0 < 50, "the close's first try is now, not after the pending backoff");
    // Its five retries: 250 + 500 + 1000 + 2000 + 4000 ms.
    await new Promise((r) => setTimeout(r, 8_500));
    const done = calls;
    assert.equal(done, before + 6, "the close's try and its five retries");
    // Past the clock (2 s here) a meter that is still open would try again;
    // a closed one must not.
    await new Promise((r) => setTimeout(r, 2_500));
    assert.equal(calls, done, "no more tries once a closed meter has used its own");
    down = false;
    assert.equal(await readReceipt(key, 200), null, "a read does not wait on a meter that gave up");
  } finally {
    console.error = quiet;
    setCheckpointForTest(null);
  }
});

test("a client that sends its FIN leaves nothing open behind it, even when the site keeps its half open", async () => {
  resetReceiptsForTest();
  process.env.FOLDRUN_EGRESS_HALF_OPEN_MS = "300";
  const held: net.Socket[] = [];
  // A site that never ends its side.
  const site = net.createServer({ allowHalfOpen: true }, (s) => {
    held.push(s);
    s.on("data", () => undefined);
    // It answers after the client's FIN, and keeps its own half open.
    s.on("end", () => s.write("after-fin"));
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const sitePort = (site.address() as net.AddressInfo).port;
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  const { tunnelsOpen } = await import("../src/egress-tunnels.ts");
  const clients: net.Socket[] = [];
  try {
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-fin", grant: { secrets: {}, network: { level: "trusted", hosts: ["localhost"] } }, step: 0, meter: "ff00ff00-1111-2222-3333-444455556666" } as never))!;
    const auth = Buffer.from(`foldrun:${new URL(lease.proxy!).password}`).toString("base64");
    const token = decodeURIComponent(new URL(lease.proxy!).password);
    // 1. The FIN with the request: at most one dial, then nothing open.
    const early = net.connect({ port: proxy.port, host: "127.0.0.1", allowHalfOpen: true });
    clients.push(early);
    await new Promise<void>((r) => early.once("connect", () => r()));
    early.end(`CONNECT localhost:${sitePort} HTTP/1.1\r\nHost: localhost:${sitePort}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    early.resume();
    // 2. The FIN once the tunnel is up.
    const late = net.connect({ port: proxy.port, host: "127.0.0.1", allowHalfOpen: true });
    clients.push(late);
    await new Promise<void>((r) => late.once("connect", () => r()));
    late.write(`CONNECT localhost:${sitePort} HTTP/1.1\r\nHost: localhost:${sitePort}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    // Read until the whole response head, however TCP splits it.
    const head = await new Promise<string>((resolve, reject) => {
      let got = "";
      const t = setTimeout(() => reject(new Error(`no response head: ${JSON.stringify(got)}`)), 3_000);
      const on = (d: Buffer) => {
        got += String(d);
        if (got.includes("\r\n\r\n")) {
          clearTimeout(t);
          late.off("data", on);
          resolve(got);
        }
      };
      late.on("data", on);
    });
    assert.match(head, /^HTTP\/1\.1 200/, "the tunnel opened");
    assert.ok(tunnelsOpen(token) >= 1, "and is on the books");
    // Fails, not hangs, when the proxy cuts the tunnel at the FIN or it
    // stays open and silent.
    const marker = new Promise<string>((resolve, reject) => {
      let got = "";
      const t = setTimeout(() => reject(new Error("no answer from the site within 3 s of the FIN")), 3_000);
      const cut = () => reject(new Error(`closed before the site's answer: ${JSON.stringify(got)}`));
      late.on("data", (d) => {
        got += String(d);
        if (got.includes("after-fin")) {
          clearTimeout(t);
          late.off("end", cut);
          late.off("close", cut);
          resolve(got);
        }
      });
      late.once("end", cut);
      late.once("close", cut);
      late.once("error", reject);
    });
    late.end();
    // The site's answer after the FIN still reaches the client: the proxy
    // does not cut the tunnel at the FIN itself.
    assert.match(await marker, /after-fin/);
    const t0 = Date.now();
    while (tunnelsOpen(token) > 0 && Date.now() - t0 < 3_000) await new Promise((r) => setTimeout(r, 50));
    assert.equal(tunnelsOpen(token), 0, "the proxy closed the tunnel after the grace period, not at the lease's end");
    assert.ok(held.length <= 2);
    await lease.release();
    early.destroy();
    late.destroy();
  } finally {
    delete process.env.FOLDRUN_EGRESS_HALF_OPEN_MS;
    // Whatever failed, nothing half-open keeps the test process alive.
    for (const c of clients) c.destroy();
    for (const s of held) s.destroy();
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
    site.close();
  }
});

test("after a client's FIN a site still sending finishes its answer; the grace counts idle time", async () => {
  resetReceiptsForTest();
  process.env.FOLDRUN_EGRESS_HALF_OPEN_MS = "300";
  // Sends a chunk every 100 ms for a second after the FIN, then ends.
  const site = net.createServer({ allowHalfOpen: true }, (s) => {
    s.on("data", () => undefined);
    s.on("end", () => {
      let n = 0;
      const iv = setInterval(() => {
        s.write("x".repeat(100));
        if (++n === 10) {
          clearInterval(iv);
          s.end();
        }
      }, 100);
    });
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  const sitePort = (site.address() as net.AddressInfo).port;
  const proxy = await startEgressProxy(0);
  process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
  const c = net.connect({ port: proxy.port, host: "127.0.0.1", allowHalfOpen: true });
  try {
    const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-slow", grant: { secrets: {}, network: { level: "trusted", hosts: ["localhost"] } }, step: 0, meter: "abab1212-1111-2222-3333-444455556666" } as never))!;
    const auth = Buffer.from(`foldrun:${new URL(lease.proxy!).password}`).toString("base64");
    await new Promise<void>((r) => c.once("connect", () => r()));
    let got = "";
    const ended = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no end: ${got.length} bytes`)), 5_000);
      c.on("data", (d) => {
        got += String(d);
        if (got.includes("\r\n\r\n") && !c.writableEnded) c.end();
      });
      c.once("end", () => {
        clearTimeout(t);
        resolve();
      });
    });
    c.write(`CONNECT localhost:${sitePort} HTTP/1.1\r\nHost: localhost:${sitePort}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    await ended;
    const body = got.slice(got.indexOf("\r\n\r\n") + 4);
    assert.equal(body.length, 1_000, "the whole answer, a second long, past a 300 ms grace");
    await lease.release();
  } finally {
    delete process.env.FOLDRUN_EGRESS_HALF_OPEN_MS;
    c.destroy();
    await stopEgressProxy();
    delete process.env.FOLDRUN_EGRESS_URL;
    site.close();
  }
});
