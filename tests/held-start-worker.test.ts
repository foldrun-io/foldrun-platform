// FOL-794: an agent held at a hook's question waits while its run still works
// (a sibling is running) or waits for room (a sibling was put back). The
// worker took "a step is awaiting approval" to mean the run was parked and
// dropped its only job: after a restart the sibling was never picked up and
// reconcile failed the run; one waiting for room stayed queued for ever.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://… node --test tests/held-start-worker.test.ts
// runs the same two against the Postgres queue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
const fixture = fileURLToPath(new URL("./held-start-worker.fixture.ts", import.meta.url));

async function drive(kind: "restart" | "room", database: string | null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-held-start-"));
  const env: NodeJS.ProcessEnv = { ...process.env, FOLDRUN_DATA: root, FOLDRUN_RUN_ISOLATION: "fake", FOLDRUN_SECRET_KEY: "test-install-key" };
  for (const k of ["NODE_TEST_CONTEXT", "FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_PASSWORD", "FOLDRUN_DATABASE_DIRECT_URL", "FOLDRUN_REDIS_URL", "FOLDRUN_DISABLE_WORKER"]) delete env[k];
  if (database) {
    const u = new URL(database);
    env.FOLDRUN_DATABASE_PASSWORD = decodeURIComponent(u.password);
    u.password = "";
    env.FOLDRUN_DATABASE_URL = u.toString();
  }
  try {
    const out = await new Promise<string>((resolve, reject) =>
      execFile(process.execPath, [fixture, kind], { env, timeout: 90_000 }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stdout}${stderr}`)) : resolve(stdout))),
    );
    const line = out.split("\n").find((l) => l.startsWith("RESULT "));
    assert.ok(line, out);
    return JSON.parse(line.slice(7));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const cases = [
  ["restart", "a worker that restarts picks up the sibling of an agent held at a hook's question"],
  ["room", "a sibling waiting for room keeps its place beside an agent held at a hook's question"],
] as const;
for (const door of ["file", "Postgres"] as const) {
  const skip = door === "Postgres" && !url ? "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" : false;
  for (const [kind, title] of cases) {
    test(`${title} (${door} queue)`, { skip }, async () => {
      const { parked, answered } = await drive(kind, door === "Postgres" ? url! : null);
      assert.deepEqual(parked, { run: "awaiting-approval", steps: ["awaiting-approval", "completed"], ran: ["b"] });
      assert.deepEqual(answered, { run: "completed", steps: ["completed", "completed"], ran: ["b", "a"] });
    });
  }
}
