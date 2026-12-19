// Deleting an account ends what would bill it before anything of it goes
// (FOL-582): billing().accountDeleting runs first, and a refusal there stops
// the delete with nothing destroyed, so it can be run again.
//
//   node --test tests/tenant-delete-billing.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Files only, no pods: the delete must never reach a real database or
// cluster from here, whatever the shell running it has set (Codex).
for (const k of ["FOLDRUN_DATABASE_URL", "FOLDRUN_DATABASE_DIRECT_URL", "FOLDRUN_RUN_ISOLATION", "FOLDRUN_SEARCH_PER_ACCOUNT", "FOLDRUN_BROWSER_PER_ACCOUNT", "KUBERNETES_SERVICE_HOST"]) delete process.env[k];
const { deleteTenant } = await import("../src/tenant-delete.ts");
import { billing } from "../src/billing.ts";

async function withAccount(body: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-del-billing-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  fs.mkdirSync(path.join(root, "acme", "workspaces", "w"), { recursive: true });
  const b = billing();
  const had = Object.hasOwn(b, "accountDeleting");
  const was = b.accountDeleting;
  try {
    await body(root);
  } finally {
    if (had) b.accountDeleting = was;
    else delete b.accountDeleting;
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("billing is told first, while the account is still all there", async () => {
  await withAccount(async (root) => {
    const seen: { tenant: string; folder: boolean }[] = [];
    billing().accountDeleting = async (tenant) => {
      seen.push({ tenant, folder: fs.existsSync(path.join(root, tenant, "workspaces", "w")) });
      return "the pro plan ended";
    };
    const r = await deleteTenant("acme", { confirm: "acme", by: "test" });
    // First while it is all there; once more after the folder is gone, for
    // a plan granted meanwhile.
    assert.deepEqual(seen, [{ tenant: "acme", folder: true }, { tenant: "acme", folder: false }]);
    assert.equal(r.filesRemoved, true);
  });
});

test("billing that cannot end the plan stops the delete before anything is destroyed", async () => {
  await withAccount(async (root) => {
    billing().accountDeleting = async () => {
      throw new Error("the plan could not be ended");
    };
    await assert.rejects(() => deleteTenant("acme", { confirm: "acme", by: "test" }), /could not be ended/);
    assert.ok(fs.existsSync(path.join(root, "acme", "workspaces", "w")), "nothing of it is gone");
  });
});

test("the second ending, after the folder is gone, does not undo a finished delete when it fails", async () => {
  await withAccount(async (root) => {
    let n = 0;
    billing().accountDeleting = async () => {
      if (++n === 2) throw new Error("the database went away");
      return null;
    };
    const r = await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(n, 2);
    assert.equal(r.filesRemoved, true);
    assert.ok(!fs.existsSync(path.join(root, "acme")));
  });
});

test("an account named wrong is refused before billing is asked", async () => {
  await withAccount(async () => {
    let asked = false;
    billing().accountDeleting = async () => {
      asked = true;
      return null;
    };
    await assert.rejects(() => deleteTenant("acme", { confirm: "nope", by: "test" }));
    assert.equal(asked, false);
  });
});

test("deletion retries a transient accountDeleted failure before completing", async t => {
  await withAccount(async () => {
    let calls = 0;
    t.mock.method(billing(), "accountDeleted", async () => { if (++calls === 1) throw Error("retry deletion"); });
    await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(calls, 2);
  });
});

test("a failed browse pod deletion is reported", async t => {
  const previous = process.env.FOLDRUN_KUBECTL;
  process.env.FOLDRUN_KUBECTL = "/usr/bin/false";
  t.after(() => { if (previous === undefined) delete process.env.FOLDRUN_KUBECTL; else process.env.FOLDRUN_KUBECTL = previous; });
  await assert.rejects((await import("../src/browse-service.ts")).deleteAccountBrowsePods("acme"), /delet/i);
});

test("a persistent cleanup failure leaves the checkpoint and an operator report", async t => {
  await withAccount(async () => {
    let calls = 0;
    t.mock.method(billing(), "accountDeleted", async () => { calls++; throw Error("billing offline"); });
    await assert.rejects(deleteTenant("acme", { confirm: "acme", by: "test" }), /billing offline/);
    assert.equal(calls, 4);
    assert.equal(await (await import("../src/organization-deletion.ts")).organizationDeleting("acme"), true);
    const reports = await (await import("../src/feedback.ts")).listFeedback();
    assert.ok(reports.rows.some(r => r.actor === "tenant-delete" && r.text?.includes("acme")));
  });
});
