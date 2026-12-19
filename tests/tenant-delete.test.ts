// Deleting an account.
//
// Without a database these prove the file half and the guard; the shred itself
// needs Postgres and is verified on the box.
//
//   node --test tests/tenant-delete.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deleteTenant } from "../src/tenant-delete.ts";

function withAccounts(body: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-del-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  for (const t of ["acme", "other"]) {
    fs.mkdirSync(path.join(root, t, "workspaces", "w"), { recursive: true });
    fs.writeFileSync(path.join(root, t, "secrets.json"), "{}");
  }
  return body(root).finally(() => {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
}

test("the account must be named twice, or nothing happens", async () => {
  await withAccounts(async (root) => {
    await assert.rejects(
      () => deleteTenant("acme", { confirm: "yes", by: "test" }),
      /confirm must be exactly "acme"/,
    );
    assert.ok(fs.existsSync(path.join(root, "acme")), "a refused delete leaves it alone");
  });
});

test("deleting one account leaves the others untouched", async () => {
  await withAccounts(async (root) => {
    const r = await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(r.filesRemoved, true);
    assert.ok(!fs.existsSync(path.join(root, "acme")));
    assert.ok(fs.existsSync(path.join(root, "other")), "the other account survives");
  });
});

test("a path that is not an account name is refused before anything runs", async () => {
  await withAccounts(async () => {
    await assert.rejects(() => deleteTenant("../etc", { confirm: "../etc", by: "test" }));
  });
});

test("an account's invites go with it; another account's stay (no database: invites.json)", async () => {
  await withAccounts(async (root) => {
    const { readInvitesFile, writeInvitesFile } = await import("../src/invites.ts");
    const row = (id: string, tenant: string) => ({
      id, tenant, role: "viewer", workspaces: null, email: null, createdBy: "u", createdByEmail: "u@x.test",
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 864e5).toISOString(),
      usedAt: null, usedBy: null, revokedAt: null, revokedBy: null, revokeReason: null,
    });
    writeInvitesFile([row("a1", "acme"), row("o1", "other"), row("a2", "acme")]);
    const r = await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(r.invitesRemoved, 2);
    assert.deepEqual(readInvitesFile().map((x) => x.id), ["o1"]);
    assert.equal(fs.statSync(path.join(root, "invites.json")).mode & 0o777, 0o600);
  });
});

test("deleting an account removes its revision journal, and only its own", async () => {
  await withAccounts(async (root) => {
    for (const t of ["acme", "other"]) {
      fs.mkdirSync(path.join(root, ".revision-journal", t, "w"), { recursive: true });
      fs.writeFileSync(path.join(root, ".revision-journal", t, "w", "00000000000001-000000-x.json"), "{}");
    }
    await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(fs.existsSync(path.join(root, ".revision-journal", "acme")), false);
    assert.ok(fs.existsSync(path.join(root, ".revision-journal", "other", "w")), "another account's journal stays");
  });
});

// FOL-574: without a database, its keys, people, links and OAuth codes are files at the data root, outside
// the account's folder; before, every one of them outlived the account.
test("no database: its API keys, memberships, links and OAuth codes go with it; another account's stay", async () => {
  await withAccounts(async (root) => {
    const at = (d: number) => new Date(Date.UTC(2026, 10, d)).toISOString();
    const w = (name: string, v: unknown) => fs.writeFileSync(path.join(root, name), JSON.stringify(v, null, 2));
    const r = (name: string) => JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
    w("keys.json", [
      { id: "k1", tenant: "acme", hash: "h1" },
      { id: "k2", tenant: "acme", hash: "h2", revokedAt: at(2) },
      { id: "k3", tenant: "other", hash: "h3" },
    ]);
    w("users.json", [
      // only in acme: goes
      { id: "u1", tenant: "acme", email: "one@x.test", createdAt: at(1), owner: true, role: "owner" },
      // acme first, joined other since: moves to other
      { id: "u2", tenant: "acme", email: "two@x.test", createdAt: at(1), role: "editor", also: [{ id: "m2", tenant: "other", role: "viewer", createdAt: at(3) }] },
      // other first, joined acme since: keeps other, loses acme
      { id: "u3", tenant: "other", email: "three@x.test", createdAt: at(1), owner: true, role: "owner", also: [{ id: "m3", tenant: "acme", role: "admin", createdAt: at(4) }] },
    ]);
    w("shares.json", [
      { token: "s1", tenant: "acme", workspace: "w", path: "storage/a", contentType: "text/plain", createdAt: at(1), expiresAt: null, createdBy: null, revokedAt: null },
      { token: "s2", tenant: "other", workspace: "w", path: "storage/b", contentType: "text/plain", createdAt: at(1), expiresAt: null, createdBy: null, revokedAt: null },
    ]);
    w(".mcp-oauth-clients.json", {
      m1: { client_id: "m1", kind: "machine", tenant: "acme" },
      d1: { client_id: "d1", kind: "dcr" },
    });
    fs.mkdirSync(path.join(root, ".oauth-pending"));
    w(".oauth-pending/p1.json", { tenant: "acme", createdAt: Date.now() });
    w(".oauth-pending/p2.json", { tenant: "other", createdAt: Date.now() });
    fs.mkdirSync(path.join(root, "operator", "accounts"), { recursive: true });
    w("operator/accounts/acme.json", { allowPlatformKey: true });
    w("operator/accounts/other.json", { allowPlatformKey: true });
    w(".mcp-oauth-tokens.json", {
      c1: { kind: "code", tenant: "acme", clientId: "c", pending: { userId: "u1" } },
      a1: { kind: "access", tenant: "acme", clientId: "c", grantId: "g" },
      a2: { kind: "access", tenant: "other", clientId: "c", grantId: "g2" },
      j1: { kind: "jti", clientId: "c" },
    });

    const rep = await deleteTenant("acme", { confirm: "acme", by: "test" });

    assert.deepEqual(r("keys.json").map((k: { id: string }) => k.id), ["k3"], "its keys are gone, revoked or not");
    assert.equal(rep.keysRevoked, 1, "one of them was live");
    const people = r("users.json") as Array<{ id: string; tenant: string; role?: string; also?: Array<{ tenant: string }> }>;
    assert.deepEqual(people.map((p) => p.id).sort(), ["u2", "u3"]);
    const u2 = people.find((p) => p.id === "u2")!;
    assert.equal(u2.tenant, "other", "moved to the account they joined");
    assert.equal(u2.role, "viewer", "with the role they hold there");
    assert.deepEqual(u2.also ?? [], []);
    const u3 = people.find((p) => p.id === "u3")!;
    assert.equal(u3.tenant, "other");
    assert.deepEqual(u3.also ?? [], [], "its membership of acme ended");
    assert.equal(rep.peopleRemoved, 1);
    assert.equal(rep.peopleMoved, 1);
    assert.deepEqual(r("shares.json").map((s: { token: string }) => s.token), ["s2"]);
    assert.equal(rep.sharesRemoved, 1);
    assert.deepEqual(Object.keys(r(".mcp-oauth-tokens.json")).sort(), ["a2", "j1"]);
    assert.deepEqual(Object.keys(r(".mcp-oauth-clients.json")), ["d1"], "its machine client goes, an install-wide one stays");
    assert.equal(rep.oauthRemoved, 3);
    assert.deepEqual(fs.readdirSync(path.join(root, ".oauth-pending")), ["p2.json"]);
    assert.ok(!fs.existsSync(path.join(root, "operator", "accounts", "acme.json")), "what the operator set for it goes");
    assert.ok(fs.existsSync(path.join(root, "operator", "accounts", "other.json")));
    const audit = fs.readFileSync(path.join(root, "operator", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(audit.some((a: { action: string; tenant: string; by: string }) => a.action === "tenant.deleted" && a.tenant === "acme" && a.by === "test"));
    const { accountNameRetired } = await import("../src/retired-names.ts");
    assert.equal(accountNameRetired("acme"), true, "its name is retired");
    assert.equal(accountNameRetired("other"), false);
    for (const f of ["keys.json", "users.json", "shares.json", ".mcp-oauth-tokens.json"]) {
      assert.equal(fs.statSync(path.join(root, f)).mode & 0o777, 0o600, `${f} stays 0600`);
    }
    assert.ok(!fs.existsSync(path.join(root, "acme")), "its folder is gone");
    assert.deepEqual(fs.existsSync(path.join(root, ".deleting")) ? fs.readdirSync(path.join(root, ".deleting")) : [], [], "and nothing of it is left aside");
  });
});

test("no database: the sweep waits for a writer in another process and is not undone by it", async () => {
  await withAccounts(async (root) => {
    const { spawn } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const lockModule = fileURLToPath(new URL("../src/data-lock.ts", import.meta.url));
    fs.writeFileSync(path.join(root, "keys.json"), JSON.stringify([{ id: "k1", tenant: "acme", hash: "h1" }, { id: "k2", tenant: "other", hash: "h2" }]));
    // The web server noting a key's use: reads keys.json under the lock, holds it a moment, writes it back.
    const writer = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      const { withDataLock } = await import(${JSON.stringify(lockModule)});
      const file = process.env.FOLDRUN_DATA + "/keys.json";
      await withDataLock(async () => {
        const keys = JSON.parse(fs.readFileSync(file, "utf8"));
        process.stdout.write("held\\n");
        await new Promise((r) => setTimeout(r, 500));
        for (const k of keys) k.lastUsedAt = "2026-12-04T00:00:00.000Z";
        fs.writeFileSync(file, JSON.stringify(keys));
      });
    `], { env: { ...process.env, FOLDRUN_DATA: root }, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => writer.stdout!.once("data", () => resolve()));
    const del = deleteTenant("acme", { confirm: "acme", by: "test" });
    const exited = new Promise((r) => writer.on("exit", r));
    await del;
    await exited;
    const keys = JSON.parse(fs.readFileSync(path.join(root, "keys.json"), "utf8"));
    assert.deepEqual(keys.map((k: { id: string }) => k.id), ["k2"], "the writer's read from before the delete did not put acme's key back");
  });
});

test("no database: a link asked for while its account is deleted is refused, never left to serve a later account of that name", async () => {
  await withAccounts(async (root) => {
    const { createShare } = await import("../src/shares.ts");
    const { withDataLock } = await import("../src/data-lock.ts");
    fs.mkdirSync(path.join(root, "acme", "workspaces", "w", "storage"), { recursive: true });
    fs.writeFileSync(path.join(root, "acme", "workspaces", "w", "storage", "a.txt"), "x");
    // The share's own checks pass while the folder is there; its write waits for the lock the delete holds.
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const deleting = withDataLock(async () => {
      entered();
      await new Promise((r) => setTimeout(r, 50));
      fs.renameSync(path.join(root, "acme"), path.join(root, ".deleting-test")); // what the delete does under it
    });
    await inside;
    const pending = createShare("acme", "w", "storage/a.txt").catch((e: Error) => e);
    await deleting;
    const got = await pending;
    assert.ok(got instanceof Error && /file not found/.test(got.message), "refused once the folder had gone");
    const shares = fs.existsSync(path.join(root, "shares.json")) ? JSON.parse(fs.readFileSync(path.join(root, "shares.json"), "utf8")) : [];
    assert.equal(shares.length, 0);
  });
});

test("the install's own folders at the data root are refused by name, before anything is touched", async () => {
  await withAccounts(async (root) => {
    fs.mkdirSync(path.join(root, "operator", "accounts"), { recursive: true });
    fs.writeFileSync(path.join(root, "operator", "audit.jsonl"), "");
    await assert.rejects(() => deleteTenant("operator", { confirm: "operator", by: "test" }), /the install's own folder/);
    assert.ok(fs.existsSync(path.join(root, "operator", "accounts")));
    assert.equal(fs.readFileSync(path.join(root, "operator", "audit.jsonl"), "utf8"), "", "not even audited");
  });
});

test("no database: a late upload's file under a deleted account's name is not shared", async () => {
  await withAccounts(async (root) => {
    const { createShare } = await import("../src/shares.ts");
    await deleteTenant("acme", { confirm: "acme", by: "test" });
    // An upload authorized before the delete that finished after it, putting the file back.
    fs.mkdirSync(path.join(root, "acme", "workspaces", "w", "storage"), { recursive: true });
    fs.writeFileSync(path.join(root, "acme", "workspaces", "w", "storage", "a.txt"), "x");
    await assert.rejects(() => createShare("acme", "w", "storage/a.txt"), /file not found/);
  });
});

test("no database: a provider that answers after the account was deleted stores nothing (Codex, FOL-574)", async () => {
  await withAccounts(async (root) => {
    const http = await import("node:http");
    const prevPrivate = process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
    process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1"; // the mock provider is on 127.0.0.1
    const { startOAuthConnect, completeOAuthConnect } = await import("../src/oauth-connect.ts");
    let asked!: () => void;
    const askedP = new Promise<void>((r) => (asked = r));
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", async () => {
        asked();
        await gate; // the provider takes its time; the account is deleted meanwhile
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as { port: number };
    try {
      const REDIRECT = "http://127.0.0.1:3900/v1/oauth/callback";
      const config = { authorize_url: "https://provider.test/authorize", token_url: `http://127.0.0.1:${port}/token`, client_id: "cid", client_secret: "shh", scopes: "a" };
      const { nonce } = await startOAuthConnect("acme", "ADS_TOKEN", config, REDIRECT, "w");
      const completing = completeOAuthConnect(nonce, "code", REDIRECT).then(() => null, (e: Error) => e);
      await askedP;
      await deleteTenant("acme", { confirm: "acme", by: "test" });
      answer();
      const err = await completing;
      assert.ok(err instanceof Error && /no longer exists/.test(err.message), `refused: ${err}`);
      assert.ok(!fs.existsSync(path.join(root, "acme")), "nothing put back under its name");
    } finally {
      if (prevPrivate === undefined) delete process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE;
      else process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = prevPrivate;
      answer();
      server.closeAllConnections();
      server.close();
    }
  });
});

test("no database: a delete that stopped after moving the folder aside is finished by running it again", async () => {
  await withAccounts(async (root) => {
    fs.mkdirSync(path.join(root, ".deleting", "acme", "0123456789ab", "workspaces"), { recursive: true });
    fs.writeFileSync(path.join(root, ".deleting", "acme", "0123456789ab", "secrets.json"), "{}");
    fs.mkdirSync(path.join(root, ".deleting", "other", "0123456789ab"), { recursive: true });
    fs.rmSync(path.join(root, "acme"), { recursive: true });
    const rep = await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(rep.filesRemoved, true);
    assert.deepEqual(fs.readdirSync(path.join(root, ".deleting")), ["other"], "its own leftovers only");
  });
});

test("no database: deleting a name the install never had is refused and retires nothing (Codex, FOL-574)", async () => {
  await withAccounts(async (root) => {
    await assert.rejects(() => deleteTenant("never-was", { confirm: "never-was", by: "test" }), (err: Error & { status?: number }) => err.status === 404);
    assert.ok(!fs.existsSync(path.join(root, ".retired-accounts", "never-was")));
  });
});

test("a failed connection cleanup leaves deletion pending for a retry", () =>
  withAccounts(async root => {
    const connectionFile = path.join(root, ".repo-connections.json");
    fs.mkdirSync(connectionFile);
    await assert.rejects(deleteTenant("acme", { confirm: "acme", by: "test" }));
    const { organizationDeleting } = await import("../src/organization-deletion.ts");
    assert.equal(await organizationDeleting("acme"), true);
    await assert.rejects((await import("../src/admin.ts")).assertAccountActive("acme"), /deletion is in progress/);
    const checkpoint = JSON.parse(fs.readFileSync(path.join(root, ".organization-deletions/acme.json"), "utf8"));
    assert.ok(checkpoint.report.completed.includes("invites"));
    assert.ok(!checkpoint.report.completed.includes("connections"));
    fs.rmdirSync(connectionFile);
    const report = await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.equal(report.filesRemoved, true);
  }));

test("deleting a file-backed account removes its pending and claimed jobs", () =>
  withAccounts(async root => {
    for (const state of ["pending", "claimed"]) {
      const dir = path.join(root, "queue", state);
      fs.mkdirSync(dir, { recursive: true });
      for (const tenant of ["acme", "other"]) {
        fs.writeFileSync(path.join(dir, "000-run-" + tenant + ".json"), JSON.stringify({ tenant, runId: "run-" + tenant, workspace: "w" }));
      }
    }
    const receipts = path.join(root, ".http-receipts");
    fs.mkdirSync(receipts, { recursive: true });
    const receipt = path.join(receipts, "a".repeat(40) + ".json");
    fs.writeFileSync(receipt, "{");
    fs.writeFileSync(path.join(root, "queue/pending/truncated.json"), "{");
    const report = await deleteTenant("acme", { confirm: "acme", by: "test" });
    assert.ok(!fs.existsSync(receipt));
    for (const name of [".http-receipts", "queue/pending"]) {
      const quarantined = path.join(root, ".corrupt-records", name);
      assert.deepEqual(fs.readdirSync(quarantined).map(n => fs.readFileSync(path.join(quarantined, n), "utf8")), ["{"]);
    }
    assert.equal(report.queueJobsRemoved, 2);
    for (const state of ["pending", "claimed"]) assert.deepEqual(fs.readdirSync(path.join(root, "queue", state)), ["000-run-other.json"]);
  }));
