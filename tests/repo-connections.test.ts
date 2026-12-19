// A team's GitHub / GitLab connections (FOL-767): one GitHub installation
// belongs to one team, never moved; GitLab's rotating refresh token is spent
// once even by two callers at once; sealed tokens are bound to their team
// and row; deliveries are taken once; a project's link lives in its folder
// and goes with the connection. Files here, and Postgres when
// FOLDRUN_TEST_DATABASE_URL is set.
//
//     node --test tests/repo-connections.test.ts
import test from "node:test";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);
delete process.env.FOLDRUN_DATABASE_URL;
process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-repo-connections-"));
process.env.FOLDRUN_SECRET_KEY ??= "repo-connections-test-key";

const rc = await import("../src/repo-connections.ts");
const links = await import("../src/repo-links.ts");
const { workspaceDir } = await import("../../foldrun-core/src/store.ts");

const status = (n: number) => (e: { status?: number }) => e.status === n;

async function behaves(tag: string) {
  const a = `${tag}team-a${Date.now()}`;
  const b = `${tag}team-b${Date.now()}`;
  const inst = String(Date.now() % 1_000_000_000);

  // GitHub: bound to A; again by A refreshes the name; B is refused, never moved.
  const first = await rc.bindGithubInstallation({ tenant: a, brand: "cloudagent", installationId: inst, account: "acme", accountType: "Organization", createdBy: "u1" });
  assert.equal(first.created, true);
  const again = await rc.bindGithubInstallation({ tenant: a, brand: "cloudagent", installationId: inst, account: "acme-renamed", accountType: "Organization", createdBy: "u2" });
  assert.equal(again.created, false);
  assert.equal(again.connection.id, first.connection.id);
  assert.equal(again.connection.account, "acme-renamed");
  await assert.rejects(rc.bindGithubInstallation({ tenant: b, brand: "cloudagent", installationId: inst, account: "x", accountType: "User", createdBy: "u3" }), status(409));
  assert.equal((await rc.findGithubInstallation("cloudagent", inst))?.tenant, a);
  // The same number under the other brand's App is another installation.
  assert.equal(await rc.findGithubInstallation("foldrun", inst), null);
  // Two teams at once: exactly one gets it.
  const inst2 = String(Number(inst) + 1);
  const race = await Promise.allSettled([a, b].map((t) => rc.bindGithubInstallation({ tenant: t, brand: "foldrun", installationId: inst2, account: "r", accountType: "User", createdBy: "u" })));
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1, "one team binds it");
  assert.equal(race.filter((r) => r.status === "rejected" && (r.reason as { status?: number }).status === 409).length, 1, "the other is told 409");

  // Another team cannot read or delete A's connection.
  assert.equal(await rc.getRepoConnection(b, first.connection.id), null);
  assert.equal(await rc.deleteRepoConnection(b, first.connection.id), null);
  assert.ok(await rc.getRepoConnection(a, first.connection.id));

  // Suspended, lifted, then GitHub says it is gone: unbound.
  assert.ok((await rc.setGithubInstallationSuspended("cloudagent", inst, true))?.suspendedAt);
  assert.equal((await rc.setGithubInstallationSuspended("cloudagent", inst, false))?.suspendedAt, null);
  assert.equal((await rc.removeGithubInstallation("cloudagent", inst))?.id, first.connection.id);
  assert.equal(await rc.getRepoConnection(a, first.connection.id), null);

  // GitLab: tokens sealed; a near-expired pair is refreshed once, even by two callers at once.
  const gl = await rc.saveGitlabConnection({ tenant: a, brand: "foldrun", host: "gitlab.com", userId: "77", account: "tanuki", tokens: { access: "old-access", refresh: "r1", expiresAt: Date.now() + 10_000 }, createdBy: "u1" });
  assert.equal(gl.created, true);
  assert.ok(!JSON.stringify(await rc.listRepoConnections(a)).includes("old-access"), "no token in what is listed");
  let spent: string[] = [];
  const refresh = async (r: string) => {
    spent.push(r);
    await new Promise((res) => setTimeout(res, 50));
    return { access: `access-after-${r}`, refresh: `${r}+`, expiresAt: Date.now() + 7_200_000 };
  };
  const both = await Promise.all([rc.gitlabAccessToken(a, gl.connection.id, refresh), rc.gitlabAccessToken(a, gl.connection.id, refresh)]);
  assert.deepEqual(spent, ["r1"], "the refresh token is spent once");
  assert.deepEqual(both, ["access-after-r1", "access-after-r1"]);
  spent = [];
  assert.equal(await rc.gitlabAccessToken(a, gl.connection.id, refresh), "access-after-r1");
  assert.deepEqual(spent, [], "a fresh token is not refreshed");
  // A transient provider failure can retry. A rejected grant requires reconnect.
  const again2 = await rc.saveGitlabConnection({ tenant: a, brand: "foldrun", host: "gitlab.com", userId: "77", account: "tanuki", tokens: { access: "x", refresh: "r9", expiresAt: 0 }, createdBy: "u1" });
  assert.equal(again2.connection.id, gl.connection.id, "the same person connecting again replaces the pair");
  assert.equal(again2.replaced?.refresh, "r1+", "and answers the pair it replaced, to give back");
  await assert.rejects(rc.gitlabAccessToken(a, gl.connection.id, async () => { throw new Error("service unavailable"); }));
  assert.ok(!(await rc.getRepoConnection(a, gl.connection.id))?.reconnectNeeded);
  await assert.rejects(rc.gitlabAccessToken(a, gl.connection.id, async (r) => { assert.equal(r, "r9"); throw Object.assign(Error("invalid grant"), { code: "invalid_grant" }); }));
  await assert.rejects(rc.gitlabAccessToken(a, gl.connection.id, refresh), /reconnect/i);
  assert.deepEqual(spent, []);
  assert.equal((await rc.getRepoConnection(a, gl.connection.id))?.reconnectNeeded, true);
  await rc.saveGitlabConnection({ tenant: a, brand: "foldrun", host: "gitlab.com", userId: "77", account: "tanuki", tokens: { access: "x", refresh: "r9", expiresAt: 0 }, createdBy: "u1" });
  assert.equal(await rc.gitlabAccessToken(a, gl.connection.id, async (r) => ({ access: `ok-${r}`, refresh: "r10", expiresAt: Date.now() + 7_200_000 })), "ok-r9");
  await assert.rejects(rc.gitlabAccessToken(b, gl.connection.id, refresh), status(404));

  // A sealed value is bound to its team and row.
  const sealed = rc.sealFor(a, gl.connection.id, { v: 1 });
  assert.deepEqual(rc.openFor(a, gl.connection.id, sealed), { v: 1 });
  assert.throws(() => rc.openFor(b, gl.connection.id, sealed), status(409));
  assert.throws(() => rc.openFor(a, "rc_another_row_x", sealed), status(409));

  // Deliveries: once.
  const key = `github:foldrun:${tag}-${Date.now()}`;
  assert.equal(await rc.recordRepoDelivery({ key, tenant: a, connectionId: null, event: "push", action: null, repo: "acme/app", ref: "refs/heads/main", sha: "abc" }), true);
  assert.equal(await rc.recordRepoDelivery({ key, tenant: a, connectionId: null, event: "push", action: null, repo: "acme/app", ref: "refs/heads/main", sha: "abc" }), false);
  // One whose handling failed is forgotten, and taken again.
  await rc.forgetRepoDelivery(key);
  assert.equal(await rc.recordRepoDelivery({ key, tenant: a, connectionId: null, event: "push", action: null, repo: "acme/app", ref: "refs/heads/main", sha: "abc" }), true);

  // Disconnect answers the tokens to revoke.
  const gone = await rc.deleteRepoConnection(a, gl.connection.id);
  assert.equal(gone?.tokens?.refresh, "r10");
  assert.equal(await rc.getRepoConnection(a, gl.connection.id), null);

  // A team closed: its connections go, another team's stay.
  await rc.saveGitlabConnection({ tenant: a, brand: "foldrun", host: "gitlab.com", userId: "78", account: null, tokens: { access: "a", refresh: "r", expiresAt: Date.now() + 9e6 }, createdBy: "u1" });
  const bInst = String(Number(inst) + 2);
  await rc.bindGithubInstallation({ tenant: b, brand: "foldrun", installationId: bInst, account: "b", accountType: "User", createdBy: "u" });
  assert.ok((await rc.deleteTenantRepoConnections(a)) >= 1);
  assert.deepEqual(await rc.listRepoConnections(a), []);
  assert.equal((await rc.findGithubInstallation("foldrun", bInst))?.tenant, b);
}

test("files: one installation one team, refresh spent once, sealed per team, deliveries once", async () => {
  await behaves("f");
});

test("Postgres: the same, with the migration's tables and indexes", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  try {
    const { migrate, ormRequired } = await import("../src/db.ts");
    await migrate();
    const { sql } = await import("drizzle-orm");
    // A warm pool, so the races really overlap (lessons, FOL-688).
    await Promise.all([1, 2, 3, 4].map(() => ormRequired().execute(sql`SELECT pg_sleep(0.05)`)));
    await behaves("p");
  } finally {
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});

test("a project's link lives in its folder, is checked, and goes with its connection", async () => {
  const tenant = "link-co";
  fs.mkdirSync(workspaceDir(tenant, "site"), { recursive: true });
  fs.mkdirSync(workspaceDir(tenant, "ops"), { recursive: true });
  const link = { connectionId: "rc_aaaaaaaaaaaa", provider: "github" as const, repo: "acme/site", repoId: "42", branch: "main", linkedBy: "a@b.test", linkedAt: new Date().toISOString() };
  links.writeRepoLink(tenant, "site", link);
  links.writeRepoLink(tenant, "ops", { ...link, connectionId: "rc_bbbbbbbbbbbb", repo: "acme/ops" });
  assert.deepEqual(links.readRepoLink(tenant, "site"), link);
  assert.throws(() => links.writeRepoLink(tenant, "nope", link), status(404));
  assert.throws(() => links.writeRepoLink(tenant, "site", { ...link, branch: "../x" }), status(400));
  assert.throws(() => links.writeRepoLink(tenant, "site", { ...link, repo: "noslash" }), status(400));
  for (const bad of ["../foo", "acme/..", "acme/./x", "./x"]) assert.equal(links.REPO_NAME.test(bad), false, bad);
  assert.equal(links.REPO_NAME.test("grp/sub/app.js"), true);
  assert.equal(links.branchProblem("feature/x-1"), null);
  for (const bad of ["", "a..b", "-x", "x.lock", "a//b", ".hidden", "a b", "x/"]) assert.ok(links.branchProblem(bad), bad);
  assert.deepEqual(await links.clearLinksOfConnection(tenant, "rc_aaaaaaaaaaaa"), ["site"]);
  assert.equal(links.readRepoLink(tenant, "site"), null);
  assert.equal(links.readRepoLink(tenant, "ops")?.repo, "acme/ops");
  assert.equal(links.clearRepoLink(tenant, "ops"), true);
  assert.equal(links.clearRepoLink(tenant, "ops"), false);
});

test("file installations refuse an actionable push and retain no delivery claim", async () => {
  const { receivePush } = await import("../src/repo-push.ts");
  const tenant = "file-push";
  const { connection } = await rc.bindGithubInstallation({ tenant, brand: "foldrun", installationId: "118287", account: "org", accountType: "Organization", createdBy: "creator" });
  fs.mkdirSync(workspaceDir(tenant, "app"), { recursive: true });
  const link = { connectionId: connection.id, provider: "github" as const, repo: "org/site", repoId: "1", branch: "main", linkedBy: "editor", linkedAt: "now" };
  links.writeRepoLink(tenant, "app", link);
  const push = { delivery: "github:foldrun:file-push", fingerprint: "123", repo: link.repo, repoId: link.repoId, ref: "refs/heads/main", pusher: "ci", sha: "b".repeat(40) };
  await assert.rejects(receivePush(connection, push), /Postgres/);
  links.writeRepoLink(tenant, "app", { ...link, deployOnPush: false, path: "deploy/desk" });
  assert.deepEqual(await receivePush(connection, push), { duplicate: false, queued: 0 });
  assert.deepEqual(await receivePush(connection, push), { duplicate: true, queued: 0 });
  for (const path of ["../outside", "/abs", "nested//app", "a/./b", "a\\b", ".git/config", "C:/app"]) {
    assert.throws(() => links.writeRepoLink(tenant, "app", { ...link, path }), status(400), path);
  }
});

test("Postgres push fan-out deduplicates concurrent deliveries and fences stale commits", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL" }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const tenant = "push-" + Date.now();
  try {
    const { migrate, ormRequired } = await import("../src/db.ts");
    const { sql, eq } = await import("drizzle-orm");
    const { repoPushJobs } = await import("../src/schema.ts");
    const { receivePush, projectPushes, applyCurrentPush, retryPush } = await import("../src/repo-push.ts");
    await migrate();
    const db = ormRequired();
    await Promise.all([1,2,3,4].map(() => db.execute(sql`SELECT pg_sleep(0.05)`)));
    const { connection } = await rc.bindGithubInstallation({ tenant, brand: "foldrun", installationId: String(Date.now()), account: "org", accountType: "Organization", createdBy: "gone" });
    for (const [name, branch, deployOnPush] of [["one", "main", true], ["two", "main", true], ["third", "main", false], ["four", "other", true]] as const) {
      fs.mkdirSync(workspaceDir(tenant, name), { recursive: true });
      links.writeRepoLink(tenant, name, { connectionId: connection.id, provider: "github", repo: "org/app", repoId: "42", branch, deployOnPush, linkedBy: "gone", linkedAt: "now" });
    }
    const push = { delivery: "github:foldrun:" + tenant, fingerprint: "body1", repo: "org/app", repoId: "42", ref: "refs/heads/main", pusher: "external", sha: "a".repeat(40) };
    // Force a real insert failure after the receipt insert. The same delivery
    // must still be actionable, with neither a receipt nor partial fan-out.
    await assert.rejects(receivePush(connection, { ...push, pusher: null as unknown as string }));
    const received = await Promise.all([1,2,3,4].map(() => receivePush(connection, push)));
    assert.equal(received.filter(r => r.queued === 2).length, 1);
    assert.equal(received.filter(r => r.duplicate).length, 3);
    assert.equal((await receivePush(connection, { ...push, delivery: push.delivery + "-copy" })).queued, 0);
    assert.equal((await projectPushes(tenant, "two")).length, 1);
    assert.equal((await projectPushes(tenant, "third")).length, 0);
    assert.equal((await projectPushes(tenant, "four")).length, 0);
    const [old] = await projectPushes(tenant, "one");
    await db.update(repoPushJobs).set({ status: "in_progress" }).where(eq(repoPushJobs.id, old.id));
    assert.equal(await applyCurrentPush(old, Error("stale job"), () => "applied"), "applied");
    await receivePush(connection, { ...push, delivery: push.delivery + "-next", fingerprint: "body2", sha: "b".repeat(40) });
    await assert.rejects(applyCurrentPush(old, Error("stale job"), () => assert.fail("stale swap")), /stale job/);
    await assert.rejects(retryPush(tenant, "two", old.id, false), status(404));
    assert.equal((await retryPush(tenant, "one", old.id, false)).manual, true);
    const deletion = await receivePush(connection, { ...push, delivery: push.delivery + "-delete", fingerprint: "deleted", sha: "0".repeat(40) });
    assert.equal(deletion.queued, 0);
    const [ignored] = await projectPushes(tenant, "one");
    assert.equal(ignored.status, "ignored");
    await assert.rejects(retryPush(tenant, "one", ignored.id, false), status(404));
    assert.equal((await receivePush(connection, { ...push, delivery: push.delivery + "-tag", fingerprint: "tag", ref: "refs/tags/v1" })).queued, 0);
  } finally {
    try { await rc.deleteTenantRepoConnections(tenant); } finally { delete process.env.FOLDRUN_DATABASE_URL; }
  }
});

test("Postgres: a built-in push deploy is retried only while git.enabled is on", { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL" }, async () => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const prior = process.env.FOLDRUN_GIT_ENABLED;
  const tenant = "builtin-" + Date.now();
  try {
    const { migrate, ormRequired } = await import("../src/db.ts");
    const { repoPushJobs } = await import("../src/schema.ts");
    const { retryPush } = await import("../src/repo-push.ts");
    await migrate();
    fs.mkdirSync(workspaceDir(tenant, "app"), { recursive: true });
    const [job] = await ormRequired().insert(repoPushJobs).values({
      tenant, project: "app", connectionId: "foldrun", provider: "foldrun", repoId: "repo", repo: tenant + ".git", branch: "main",
      folder: "projects/app", linkedAt: "now", sha: "a".repeat(40), pusher: "key", delivery: "foldrun-push:" + tenant, status: "failed",
    }).returning();
    delete process.env.FOLDRUN_GIT_ENABLED;
    await assert.rejects(retryPush(tenant, "app", job.id, false), (e: Error & { status?: number }) => e.status === 404 && /turned off/.test(e.message));
    process.env.FOLDRUN_GIT_ENABLED = "1";
    assert.equal((await retryPush(tenant, "app", job.id, false)).manual, true);
  } finally {
    const { ormRequired } = await import("../src/db.ts");
    const { repoPushJobs } = await import("../src/schema.ts");
    const { eq } = await import("drizzle-orm");
    await ormRequired().delete(repoPushJobs).where(eq(repoPushJobs.tenant, tenant));
    if (prior === undefined) delete process.env.FOLDRUN_GIT_ENABLED; else process.env.FOLDRUN_GIT_ENABLED = prior;
    delete process.env.FOLDRUN_DATABASE_URL;
  }
});
