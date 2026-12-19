import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertProjectMoveAccess } from "../src/project-move-fence.ts";
import { saveProjectOperation, finishProjectOperation } from "../src/project-lifecycle.ts";

test("repeated access checks avoid enumerating intents until a different process publishes one", async t => {
  process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "move-access-"));
  t.after(() => fs.rmSync(process.env.FOLDRUN_DATA!, { recursive: true, force: true }));
  const op = { id: "one", project: "desk", to: "new", tenant: "org", actor: "me", phase: "prepare", webhookFlows: [] };
  saveProjectOperation(op);
  await assertProjectMoveAccess("org", "other", false);
  const reads = t.mock.method(fs, "readdirSync");
  await assertProjectMoveAccess("org", "other", false);
  assert.equal(reads.mock.callCount(), 0);
  const dir = path.join(process.env.FOLDRUN_DATA!, ".project-operations/org");
  fs.writeFileSync(path.join(dir, "other.json"), JSON.stringify({ ...op, project: "other", to: null }));
  await assert.rejects(assertProjectMoveAccess("org", "other", true), { status: 409 });
  finishProjectOperation(op);
  await assertProjectMoveAccess("org", "new", true);
});
