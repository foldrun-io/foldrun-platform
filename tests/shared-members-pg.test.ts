// Who joined a project's shared session and when each person last looked (FOL-688, shared-agent.ts
// markSharedSeen, sharedOverview), on Postgres: a join is counted once and wakes the project's watchers;
// "since you last looked" counts what others did after the person's last look, never their own; the overview
// lists only the projects the person may read; the rows move with a renamed project and go with a deleted one.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun npm test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

if (!url) {
  test("pg shared members (set FOLDRUN_TEST_DATABASE_URL to run)", { skip: "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, () => {});
} else {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const T = `sm-${Date.now().toString(36)}`;
  const T2 = `${T}b`;
  let n = 0;
  before(async () => {
    const { migrate } = await import("../src/db.ts");
    await migrate();
  });
  after(async () => {
    const { deleteTenantSessionMessages } = await import("../src/session-messages.ts");
    await deleteTenantSessionMessages(T);
    await deleteTenantSessionMessages(T2);
    const { db } = await import("../src/db.ts");
    await db()?.end();
  });
  const sa = () => import("../src/shared-agent.ts");
  const q = async (text: string, values: unknown[] = []) => (await import("../src/db.ts")).db()!.query(text, values);
  const project = (tenant: string, ws: string, revision = 0) => q(`INSERT INTO shared_agents (tenant, workspace, revision) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [tenant, ws, revision]);
  /** A turn by `author`, ended `endedMs` after it started (null: still running), made `agoMs` ago. */
  const turn = (tenant: string, ws: string, author: string, agoMs: number, endedMs: number | null = 1000, kind = "turn") =>
    q(
      `INSERT INTO shared_turns (id, tenant, workspace, kind, author, prompt, status, base_revision, created_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, 'p', $6, 0, now() - make_interval(secs => $7::float / 1000), CASE WHEN $8::float IS NULL THEN NULL ELSE now() - make_interval(secs => ($7::float - $8::float) / 1000) END)`,
      [`t${++n}-${T}`, tenant, ws, kind, author, endedMs === null ? "running" : "done", agoMs, endedMs],
    );

  test("a join is counted once and wakes the project's watchers; a look without join is no join", async () => {
    const { markSharedSeen, readSharedAgent } = await sa();
    const { sharedNotifyKey, SHARED_CHANNEL } = await import("../src/shared-notify.ts");
    const listener = new pg.Client({ connectionString: url });
    await listener.connect();
    const heard: string[] = [];
    listener.on("notification", (m) => heard.push(m.payload ?? ""));
    await listener.query(`LISTEN ${SHARED_CHANNEL}`);
    try {
      await project(T, "desk");
      const looked = await markSharedSeen(T, "desk", "viewer-1");
      assert.equal(looked.joined, false);
      assert.equal(looked.seenBefore, null);
      const first = await markSharedSeen(T, "desk", "bijan", { join: true });
      assert.equal(first.joined, true);
      assert.ok(first.joinedAt);
      const again = await markSharedSeen(T, "desk", "bijan", { join: true });
      assert.equal(again.joined, false, "the second entry is not a join");
      assert.equal(again.joinedAt, first.joinedAt);
      assert.ok(again.seenBefore, "the earlier look is answered");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(heard.filter((h) => h === sharedNotifyKey(T, "desk")).length, 1, "only the join woke the watchers");
      const state = await readSharedAgent(T, "desk");
      assert.deepEqual(state.members.map((m) => m.author), ["bijan"], "a look without a join is not listed");
    } finally {
      await listener.end();
    }
  });

  test("since you last looked: what others did after the person's last look, never their own; only projects they may read", async () => {
    const { markSharedSeen, sharedOverview } = await sa();
    await project(T, "web", 2);
    await project(T, "ops");
    await project(T, "empty");
    await project(T2, "site");
    await turn(T, "web", "ana", 60_000, 1_000);
    // Mehdi joined and last looked 30 s ago; after it: Bijan's turn (sent and ended: one thing), Mehdi's own, Sara's join.
    await q(`INSERT INTO shared_members (tenant, workspace, user_id, joined_at, seen_at) VALUES ($1, 'web', 'mehdi', now() - interval '40 seconds', now() - interval '30 seconds')`, [T]);
    await turn(T, "web", "bijan", 20_000, 1_000);
    await turn(T, "web", "mehdi", 15_000, 1_000);
    await q(`INSERT INTO shared_members (tenant, workspace, user_id, joined_at) VALUES ($1, 'web', 'sara', now() + interval '10 seconds')`, [T]);
    await turn(T, "ops", "ana", 1000, null);
    await q(`UPDATE shared_agents SET busy_turn = $3, busy_run = 'r-ops' WHERE tenant=$1 AND workspace=$2`, [T, "ops", `t${n}-${T}`]);
    await turn(T2, "site", "ana", 1000);

    const rows = await sharedOverview("mehdi", [
      { tenant: T, workspaces: null },
      { tenant: T2, workspaces: ["other"] },
    ]);
    const by = Object.fromEntries(rows.map((r) => [`${r.tenant}/${r.workspace}`, r]));
    assert.ok(!by[`${T}/empty`], "a project with no turn, revision or join is not listed");
    assert.ok(!by[`${T2}/site`], "a project the person may not read is not listed");
    const web = by[`${T}/web`]!;
    assert.equal(web.revision, 2);
    assert.equal(web.unseen, 2, "Bijan's turn (once, sent and ended), Sara's join; never Mehdi's own");
    assert.deepEqual(web.unseenBy, ["sara", "bijan"]);
    assert.ok(web.joinedAt && web.seenAt);
    const ops = by[`${T}/ops`]!;
    assert.equal(ops.busyAuthor, "ana");
    assert.equal(ops.seenAt, null);
    assert.equal(ops.unseen, 1, "never looked: everything others did");

    await markSharedSeen(T, "web", "mehdi");
    // Sara's join is dated ahead; everything else is behind the new look.
    const after = (await sharedOverview("mehdi", [{ tenant: T, workspaces: ["web"] }]))[0]!;
    assert.equal(after.unseen, 1);
    assert.deepEqual(after.unseenBy, ["sara"]);
  });

  test("the rows move with a renamed project and go with a deleted one", async () => {
    const { markSharedSeen, readSharedAgent } = await sa();
    const { renameWorkspaceSessionMessages, deleteWorkspaceSessionMessages } = await import("../src/session-messages.ts");
    await project(T, "old");
    await markSharedSeen(T, "old", "bijan", { join: true });
    await renameWorkspaceSessionMessages(T, "old", "new");
    assert.deepEqual((await readSharedAgent(T, "new")).members.map((m) => m.author), ["bijan"]);
    assert.deepEqual((await readSharedAgent(T, "old")).members, []);
    await deleteWorkspaceSessionMessages(T, "new");
    await project(T, "new");
    assert.deepEqual((await readSharedAgent(T, "new")).members, [], "a project made again under the name has no joins");
  });

  test("a look at a project gone while it waited for the lock writes nothing; two first entries at once are one join", async () => {
    const { markSharedSeen, SharedProjectGone } = await sa();
    await assert.rejects(markSharedSeen(T, "gone", "bijan", { join: true, stillThere: () => false }), SharedProjectGone);
    assert.equal((await q(`SELECT 1 FROM shared_members WHERE tenant=$1 AND workspace='gone'`, [T])).rowCount, 0);
    assert.equal((await q(`SELECT 1 FROM shared_agents WHERE tenant=$1 AND workspace='gone'`, [T])).rowCount, 0);
    await project(T, "race");
    // Four connections open first, so the four entries really run at once (none waits for a connection).
    await Promise.all([1, 2, 3, 4].map(() => q(`SELECT pg_sleep(0.05)`)));
    const both = await Promise.all([1, 2, 3, 4].map(() => markSharedSeen(T, "race", "kim", { join: true })));
    assert.equal(both.filter((r) => r.joined).length, 1, JSON.stringify(both));
    assert.equal(new Set(both.map((r) => r.joinedAt)).size, 1);
    // A join among plain looks at once is still the one join (review r2: it was lost when a look committed first).
    await q(`SELECT pg_sleep(0)`);
    const mixed = await Promise.all([false, false, true, false].map((join) => markSharedSeen(T, "race", "lee", { join })));
    assert.deepEqual(mixed.map((r) => r.joined), [false, false, true, false]);
  });
}
