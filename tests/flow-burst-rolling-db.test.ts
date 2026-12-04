// FOL-730 (FOL-729 item 14b): during a rolling deploy a web pod from before
// FOL-686 folds an event in by rewriting `flow_state.pending` whole. A taken
// burst kept inside `pending` (`pending.firing`) was lost with that write:
// its events never ran. The taken burst now lives in its own `firing`
// column, which no older pod knows.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/flow-burst-rolling-db.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

test("a taken burst survives an older pod rewriting `pending` whole, and is let go alone", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const fs = await import("../src/flow-state.ts");
  const { dueDebounced } = await import("../src/trigger-gate.ts");
  const flow = `roll-${Date.now()}`;
  const t0 = Date.now() - 60_000;

  await fs.mergeBurst("acme", "desk", flow, { firesAt: t0, body: "first", tag: "event" });
  const held = (await fs.getCursor("acme", "desk", flow)).pending!;
  const taken = await fs.sealBurst("acme", "desk", flow, held, Date.now());
  assert.ok(taken?.id, "taken");

  // A pre-FOL-686 pod folds an event in: it read `pending` before the take
  // and writes it back whole, as it always did.
  const old = { firesAt: Date.now() + 30_000, body: "second", tag: "event", count: 2 };
  await ormRequired().execute(sql`UPDATE flow_state SET pending = ${JSON.stringify(old)}::jsonb WHERE tenant = 'acme' AND workspace = 'desk' AND flow = ${flow}`);

  const cur = (await fs.getCursor("acme", "desk", flow)).pending!;
  assert.equal(cur.firing?.id, taken.id, "the taken burst is still there");
  assert.equal(cur.firing?.body, "first");
  assert.equal(cur.body, "second", "the older pod's gathering burst is kept beside it");

  const due = (await dueDebounced(Date.now())).filter((b) => b.flow === flow);
  assert.deepEqual(due.map((b) => [b.firing ?? false, b.body]), [[true, "first"]], "the tick finds the taken burst; the gathering one is not due yet");

  assert.equal(await fs.takeBurst("acme", "desk", flow, taken), true);
  const after = (await fs.getCursor("acme", "desk", flow)).pending!;
  assert.equal(after.firing, undefined, "let go");
  assert.equal(after.body, "second", "the gathering burst is untouched");
});

test("a taken burst stored inside `pending` by an earlier copy is still read and let go", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const fs = await import("../src/flow-state.ts");
  const flow = `legacy-${Date.now()}`;
  const firing = { firesAt: Date.now() - 1000, body: "kept", tag: "event", count: 3, id: "legacyid0001" };
  await ormRequired().execute(sql`
    INSERT INTO flow_state (tenant, workspace, flow, pending) VALUES ('acme', 'desk', ${flow}, ${JSON.stringify({ firing })}::jsonb)`);
  const cur = (await fs.getCursor("acme", "desk", flow)).pending!;
  assert.equal(cur.firing?.id, "legacyid0001");
  assert.equal(cur.count, undefined, "nothing gathering");
  assert.equal(await fs.takeBurst("acme", "desk", flow, cur.firing!), true);
  assert.equal((await fs.getCursor("acme", "desk", flow)).pending, undefined, "let go, from the old place too");
});

test("an import of the trigger file retried after a burst was taken keeps the taken burst", opts, async (t) => {
  const { migrate } = await import("../src/db.ts");
  await migrate();
  const fs = await import("../src/flow-state.ts");
  const nodeFs = await import("node:fs");
  const path = await import("node:path");
  const flow = `import-${Date.now()}`;
  await fs.mergeBurst("acme", "desk", flow, { firesAt: Date.now() - 1000, body: "first", tag: "event" });
  const taken = await fs.sealBurst("acme", "desk", flow, (await fs.getCursor("acme", "desk", flow)).pending!, Date.now());
  assert.ok(taken?.id);
  // The file a first import wrote in but did not rename: no burst of its own.
  // Its own data folder: the importer reads, and renames, what is there.
  const os = await import("node:os");
  const prev = process.env.FOLDRUN_DATA;
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), "foldrun-import-"));
  process.env.FOLDRUN_DATA = root;
  t.after(() => {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    nodeFs.rmSync(root, { recursive: true, force: true });
  });
  nodeFs.writeFileSync(path.join(root, "triggers.json"), JSON.stringify({ lastRun: { [`acme/desk/${flow}`]: Date.now() - 5000 } }));
  await fs.importFlowStateFiles();
  assert.equal((await fs.getCursor("acme", "desk", flow)).pending?.firing?.id, taken.id, "still taken");
});

test("two flows' bursts holding the same events at the same deadline are taken under different ids", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  await migrate();
  const { sql } = await import("drizzle-orm");
  const fs = await import("../src/flow-state.ts");
  const at = Date.now() - 1000;
  // As pods from before FOL-686 write them: no id of their own.
  const burst = { firesAt: at, body: "same", tag: "event", count: 1 };
  const ids: string[] = [];
  for (const flow of [`twin-a-${at}`, `twin-b-${at}`]) {
    await ormRequired().execute(sql`
      INSERT INTO flow_state (tenant, workspace, flow, pending) VALUES ('acme', 'desk', ${flow}, ${JSON.stringify(burst)}::jsonb)`);
    const read = (await fs.getCursor("acme", "desk", flow)).pending!; // as the tick reads it
    assert.equal(read.id, undefined);
    ids.push((await fs.sealBurst("acme", "desk", flow, read, Date.now()))!.id!);
  }
  assert.notEqual(ids[0], ids[1]);
});
