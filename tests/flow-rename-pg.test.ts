import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

test("Postgres hook and pending occurrence follow a journal rename after a lost COMMIT answer", { skip: !url }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flow-rename-pg-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const tenant = "rename-" + Date.now().toString(36);
  const workspace = "desk";
  const { migrate, db } = await import("../src/db.ts");
  const { pgSyncOne, closePgSync } = await import("../src/pg-sync.ts");
  const { pgRecords } = await import("../src/records-pg.ts");
  const { registerPlatform, resetPlatform } = await import("../../foldrun-core/src/platform.ts");
  const { rotateWebhook, webhookPath } = await import("../../foldrun-core/src/webhook.ts");
  const { planWorkspaceRename } = await import("../../foldrun-core/src/source-rename.ts");
  const { recoverDeploy } = await import("../../foldrun-core/src/deploy-journal.ts");
  const dir = path.join(root, tenant, "workspaces", workspace);
  const params = [tenant, workspace];
  try {
    await migrate();
    const port = pgRecords({ routed: false, docsOn: () => true });
    const move = port.moveFlowState!;
    let interrupt = true;
    registerPlatform({
      records: {
        ...port,
        moveFlowState(...args) {
          move(...args);
          if (interrupt) throw new Error("lost COMMIT answer");
        },
      },
    });
    fs.mkdirSync(path.join(dir, "flows"), { recursive: true });
    fs.writeFileSync(path.join(dir, "flows/start.md"), "---\ntrigger: webhook\n---\n");
    const address = rotateWebhook(tenant, workspace, "start");
    pgSyncOne(
      `INSERT INTO flow_state (tenant,workspace,flow,last_fired_at,watch_hash,pending,firing)
      VALUES ($1,$2,'start',now(),'hash','{"id":"waiting"}','{"id":"taken"}'),($1,$2,'start@at',now(),null,null,null)`,
      params,
    );
    // Fail the second UPDATE: the first one must roll back with it.
    port.docs!.put(tenant, workspace, "hook", "occupied", { gen: 5 });
    assert.throws(() => move(tenant, workspace, [{ from: "start", to: "occupied", oldDigest: "a", newDigest: "b" }]));
    assert.equal(port.hasFlowCursor!(tenant, workspace, "start"), true);
    assert.equal(port.hasFlowCursor!(tenant, workspace, "occupied"), false);
    const change = planWorkspaceRename(tenant, workspace, "flows/start.md", "flows/end.md");
    assert.throws(() => change.commit(), /lost COMMIT answer/);
    interrupt = false;
    recoverDeploy(dir);
    recoverDeploy(dir);
    assert.equal(webhookPath(tenant, workspace, "end"), address);
    assert.equal(port.docs!.get(tenant, workspace, "hook", "start"), undefined);
    assert.deepEqual(
      pgSyncOne("SELECT flow,watch_hash,pending,firing FROM flow_state WHERE tenant=$1 AND workspace=$2 ORDER BY flow", params)
        .rows,
      [
        { flow: "end", watch_hash: "hash", pending: { id: "waiting" }, firing: { id: "taken" } },
        { flow: "end@at", watch_hash: null, pending: null, firing: null },
      ],
    );
    const { loadScheduleState, saveScheduleState } = await import("../src/flow-state.ts");
    const { findDueFlows } = await import("../src/scheduler.ts");
    const { listFlows } = await import("../../foldrun-core/src/store.ts");
    const schedule = async (time: string) => {
      const state = await loadScheduleState();
      const before = structuredClone(state);
      const due = findDueFlows(
        new Date(time),
        state,
        [tenant],
        undefined,
        () => [{ workspace, flows: listFlows(tenant, workspace) }],
        undefined,
        false,
      );
      await saveScheduleState(before, state);
      return due.map((d) => d.flow.name);
    };
    fs.writeFileSync(path.join(dir, "flows/clock.md"), '---\ntrigger: schedule\nschedule: "* * * * *"\n---\n1. [[agent]]\n');
    assert.deepEqual(await schedule("2026-09-08T10:00:05Z"), []);
    planWorkspaceRename(tenant, workspace, "flows/clock.md", "flows/alarm.md").commit();
    assert.deepEqual(await schedule("2026-09-08T10:01:05Z"), ["alarm"]);
    assert.deepEqual(await schedule("2026-09-08T10:01:05Z"), []);
  } finally {
    resetPlatform();
    try {
      for (const table of ["flow_state", "workspace_docs"])
        pgSyncOne(`DELETE FROM ${table} WHERE tenant=$1 AND workspace=$2`, params);
    } finally {
      await closePgSync();
      await db()?.end();
      fs.rmSync(root, { recursive: true, force: true });
      if (previous === undefined) delete process.env.FOLDRUN_DATA;
      else process.env.FOLDRUN_DATA = previous;
    }
  }
});
