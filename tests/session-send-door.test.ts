// session_send over the real egress proxy and a real Postgres: a cloud job's message lands, waiting, in the session that
// started it — and nowhere else. Runs only when a database is offered (as session-messages-pg.test.ts).
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("session_send door (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `ss-${Date.now().toString(36)}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-session-send-"));
  process.env.FOLDRUN_DATA = root;
  before(async () => {
    fs.mkdirSync(path.join(root, T, "workspaces/desk/runs"), { recursive: true });
    fs.writeFileSync(path.join(root, T, "workspaces/desk/AGENTS.md"), "---\nname: desk\n---\n");
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    const { db } = await import("../src/db.ts");
    await db()?.end();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a koder job's message waits in its parent session, stamped as the run; any other run has no target", async () => {
    const { egressHooks, startEgressProxy, stopEgressProxy } = await import("../src/egress-proxy.ts");
    const { resetOperatorMemory } = await import("../src/operator-store.ts");
    const { httpChannel } = await import("../../foldrun-core/src/operator.ts");
    const { writeRun } = await import("../../foldrun-core/src/store.ts");
    const { listSessionMessages } = await import("../src/session-messages.ts");
    const step = { agent: "coder", instruction: "x", group: 1, optional: false, status: "running", events: [], result: null };
    const put = (id: string, context?: { id: string; key: string }, test = false) =>
      writeRun(T, "desk", { id, flow: "adhoc:coder", status: "running", startedAt: new Date().toISOString(), finishedAt: null, steps: [step], ...(context ? { context } : {}), ...(test ? { test: true } : {}) } as never);
    put("run-job", { id: "code-parent1.job1-ab12cd", key: "k1" });
    put("run-plain", { id: "code-parent1", key: "k2" });
    put("run-noctx");
    resetOperatorMemory();
    const proxy = await startEgressProxy(0);
    const prev = process.env.FOLDRUN_EGRESS_URL;
    process.env.FOLDRUN_EGRESS_URL = `http://127.0.0.1:${proxy.port}`;
    try {
      const who = { workspace: "desk", agent: "coder" };
      const peers = [{ agent: "writer", step: 1, instruction: "write" }];
      const lease = (runId: string) => egressHooks.lease({ tenant: T, runId, grant: { secrets: {} }, step: 0, agent: "coder", peers, who });
      const job = (await lease("run-job"))!;
      const plain = (await lease("run-plain"))!;
      const noctx = (await lease("run-noctx"))!;
      assert.deepEqual(await httpChannel(job.url)!.report!("  found the bug in a.ts  "), { to: "code-parent1" });
      const waiting = await listSessionMessages(T, "desk", "code-parent1", { waiting: true });
      assert.equal(waiting.length, 1);
      assert.equal(waiting[0]!.text, "found the bug in a.ts");
      assert.equal(waiting[0]!.fromContext, "code-parent1.job1-ab12cd", "the sender is the job's own conversation");
      assert.match(waiting[0]!.from, /cloud job coder/);
      assert.equal((await listSessionMessages(T, "desk", "code-parent1.job1-ab12cd", { waiting: true })).length, 0, "nothing came back to the job");
      await assert.rejects(httpChannel(plain.url)!.report!("x"), /only a cloud job started by a coding session/);
      await assert.rejects(httpChannel(noctx.url)!.report!("x"), /only a cloud job started by a coding session/);
      assert.equal((await listSessionMessages(T, "desk", "code-parent1", { waiting: true })).length, 1, "the refused ones left nothing");
      await job.release();
      await plain.release();
      await noctx.release();
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_EGRESS_URL;
      else process.env.FOLDRUN_EGRESS_URL = prev;
      await stopEgressProxy();
    }
  });
}
