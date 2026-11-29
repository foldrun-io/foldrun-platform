// FOL-489 / FOL-478: LISTEN never goes through the pooler. PgBouncer in
// transaction mode lends a connection per transaction and never delivers a
// notification to a client, so a listener that dialled the pooled URL would
// connect, "subscribe" and then hear nothing, with no error. This test needs
// no Postgres: two TCP listeners stand in for the pooler and the database,
// and the listener's connection must arrive at the database one.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

function endpoint(): Promise<{ port: number; hits: () => number; close: () => void }> {
  return new Promise((resolve) => {
    let n = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((s) => {
      n++;
      sockets.add(s);
      s.on("error", () => {});
      s.on("close", () => sockets.delete(s));
      // Not Postgres: the client waits for a reply that never comes.
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        hits: () => n,
        close: () => {
          for (const s of sockets) s.destroy();
          server.close();
        },
      });
    });
  });
}

const until = async (ok: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
};

test("the listener dials FOLDRUN_DATABASE_DIRECT_URL, never the pooled FOLDRUN_DATABASE_URL", async () => {
  const pooler = await endpoint();
  const direct = await endpoint();
  process.env.FOLDRUN_DATABASE_URL = `postgres://u:p@127.0.0.1:${pooler.port}/d`;
  process.env.FOLDRUN_DATABASE_DIRECT_URL = `postgres://u:p@127.0.0.1:${direct.port}/d`;
  delete process.env.FOLDRUN_PG_LISTEN;
  const { listen } = await import("../src/pg-listen.ts");
  const stop = listen("fol489_probe", () => {});
  try {
    await until(() => direct.hits() > 0);
    assert.ok(direct.hits() > 0, "the listener reached the direct endpoint");
    assert.equal(pooler.hits(), 0, "the listener never touched the pooler");
  } finally {
    stop();
    pooler.close();
    direct.close();
  }
});
