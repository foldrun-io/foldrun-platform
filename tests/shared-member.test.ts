// Who may take a shared-agent turn, as the worker reads it (shared-agent.ts sharedMember, FOL-690): the same rules as
// the web's editorOf (roleOfUser + allowedWorkspaces) — an editor or above whose project scope includes the project;
// the owner is never scoped. File-backed people (no database).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("sharedMember: editors in scope are editors, viewers and out-of-scope members are not, a stranger is nobody", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-member-"));
  const prev = { data: process.env.FOLDRUN_DATA, db: process.env.FOLDRUN_DATABASE_URL };
  process.env.FOLDRUN_DATA = dir;
  delete process.env.FOLDRUN_DATABASE_URL;
  try {
    const at = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
    const people = [
      { id: "own", tenant: "acme", email: "own@example.com", createdAt: at(1), owner: true, workspaces: ["other"] },
      { id: "ed", tenant: "acme", email: "ed@example.com", createdAt: at(2), role: "editor", workspaces: ["app"] },
      { id: "far", tenant: "acme", email: "far@example.com", createdAt: at(3), role: "editor", workspaces: ["other"] },
      { id: "vw", tenant: "acme", email: "vw@example.com", createdAt: at(4), role: "viewer" },
      { id: "out", tenant: "else", email: "out@example.com", createdAt: at(5), role: "admin" },
    ];
    fs.writeFileSync(path.join(dir, "users.json"), JSON.stringify(people));
    const { sharedMember } = await import("../src/shared-agent.ts");
    assert.deepEqual(await sharedMember("acme", "app", "own"), { editor: true, email: "own@example.com" });
    assert.deepEqual(await sharedMember("acme", "app", "ed"), { editor: true, email: "ed@example.com" });
    assert.deepEqual(await sharedMember("acme", "app", "far"), { editor: false, email: "far@example.com" });
    assert.deepEqual(await sharedMember("acme", "app", "vw"), { editor: false, email: "vw@example.com" });
    assert.equal(await sharedMember("acme", "app", "out"), null);
  } finally {
    if (prev.data === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev.data;
    if (prev.db !== undefined) process.env.FOLDRUN_DATABASE_URL = prev.db;
  }
});
