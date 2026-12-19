import assert from "node:assert/strict";
import { mock, test } from "node:test";

// Exercise worker selection and failure isolation with two ready database rows.
const jobs = [{ id: 1, project: "a", tenant: "org", status: "queued" }, { id: 2, project: "b", tenant: "org", status: "queued" }];
let current = 0;
const select = () => ({
  from() { return this; }, where() { return this; }, orderBy() { return this; },
  as() { return {}; }, limit(n: number) { return Promise.resolve(n === 1 ? [jobs[current++]] : jobs); },
});
const database = await import("../src/db.ts");
mock.module("../src/db.ts", { namedExports: { ...database, databaseEnabled: () => true, db: () => ({ query: async () => ({ rows: [] }) }),
  ormRequired: () => ({ selectDistinctOn: select, select }), tryNamedLock: async (_: string, fn: Function) => fn({ query: async () => {} }) } });
const lifecycle = await import("../src/project-lifecycle.ts");
mock.module("../src/project-lifecycle.ts", { namedExports: { ...lifecycle, projectOperations: () => [{ project: "a", to: "b" }] } });

test("one throwing deploy does not starve a ready job from another project", async () => {
  const { workPush } = await import("../src/repo-push.ts");
  const seen: number[] = [];
  await workPush(async job => {
    seen.push(job.id);
    if (job.id === 1) throw Error("lost response");
    return { status: "success" };
  });
  assert.deepEqual(seen, [1, 2]);
});

test("the database cleaning set includes both names of local lifecycle operations", async () => {
  const { projectMoveNames } = await import("../src/project-move-fence.ts");
  assert.deepEqual((await projectMoveNames("org")).cleaning, new Set(["a", "b"]));
});

test("replaying the records transfer merges late old-name rows without deleting destination data", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  const tables: Record<string, string[]> = { run_records: ["run_id"], run_step_state: ["run_id", "kind", "ref"],
    trigger_events: ["id"], vault_scopes: [], workspace_docs: ["kind", "key"], workspace_logs: ["id"], run_requests: ["request"] };
  try {
    for (const [table, keys] of Object.entries(tables)) {
      const columns = ["tenant", "workspace", ...keys];
      sqlite.exec(`CREATE TABLE ${table} (${columns.join(",")}, data, PRIMARY KEY (${columns.join(",")}))`);
    }
    const sync = await import("../src/pg-sync.ts");
    mock.module("../src/pg-sync.ts", { namedExports: { ...sync, pgSync: (stmts: import("../src/pg-sync.ts").Stmt[]) => {
      for (const { text, values } of stmts) {
        sqlite.prepare(text).run(Object.fromEntries((values ?? []).map((v, i) => ["$" + (i + 1), v])));
      }
    } } });
    const { pgRecords } = await import("../src/records-pg.ts");
    const port = pgRecords({ routed: false });
    sqlite.exec("INSERT INTO run_records VALUES ('org','old','r1','first')");
    port.workspaceMove("org", "old", "new", true);
    sqlite.exec("INSERT INTO run_records VALUES ('org','old','r2','late'), ('org','old','r1','stale')");
    port.workspaceMove("org", "old", "new", true);
    assert.deepEqual(sqlite.prepare("SELECT data FROM run_records WHERE workspace='new' ORDER BY run_id").all().map(r => r.data), ["first", "late"]);
  } finally { sqlite.close(); }
});
