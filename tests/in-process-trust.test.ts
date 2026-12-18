// Who may make an agent run in this process (in-process-trust.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { accountFolders, inProcessVerdict, peopleChangeRefusal, extraWritersOf, trustFactsNow, assertInProcessTrust, inProcessClaimRefusal, resetInProcessGateForTests, IN_PROCESS_WARNING, type TrustFacts } from "../src/in-process-trust.ts";
import { validateSettingChanges } from "../src/settings.ts";

const base: TrustFacts = { isolated: false, declared: false, tenants: ["acme"], openSignup: false, extraWriters: 0, ack: false };
const owner = { id: "u1", tenant: "acme", owner: true, createdAt: "2026-01-01T00:00:00Z" };
const editor = { id: "u2", tenant: "acme", role: "editor" as const, createdAt: "2026-01-02T00:00:00Z" };
const viewer = { id: "u3", tenant: "acme", role: "viewer" as const, createdAt: "2026-01-03T00:00:00Z" };
const other = { id: "u4", tenant: "beta", owner: true, createdAt: "2026-01-04T00:00:00Z" };

test("isolated: nothing refused, whatever else holds", () => {
  assert.deepEqual(inProcessVerdict({ ...base, isolated: true, tenants: null, declared: true, openSignup: true, extraWriters: 3 }), { kind: "ok" });
});

test("one account, owner only, closed sign-up: boots with the one warning", () => {
  assert.deepEqual(inProcessVerdict(base), { kind: "warn", text: IN_PROCESS_WARNING });
});

test("refused: unreadable accounts, declared multi-tenancy, two accounts, open sign-up", () => {
  for (const f of [{ tenants: null }, { declared: true }, { tenants: ["acme", "beta"] }, { openSignup: true }] as Partial<TrustFacts>[]) {
    const v = inProcessVerdict({ ...base, ...f });
    assert.equal(v.kind, "refuse", JSON.stringify(f));
  }
  assert.match((inProcessVerdict({ ...base, openSignup: true }) as { why: string }).why, /sign-up is open/);
  assert.match((inProcessVerdict({ ...base, tenants: null }) as { why: string }).why, /could not be read/);
});

test("a writer besides the owner needs the acknowledgment (or isolation)", () => {
  const v = inProcessVerdict({ ...base, extraWriters: 1 });
  assert.equal(v.kind, "refuse");
  assert.match((v as { why: string }).why, /runner\.in_process_ack/);
  assert.equal(inProcessVerdict({ ...base, extraWriters: 1, ack: true }).kind, "warn");
  // The acknowledgment never covers open sign-up or a second account.
  assert.equal(inProcessVerdict({ ...base, ack: true, openSignup: true }).kind, "refuse");
  assert.equal(inProcessVerdict({ ...base, ack: true, tenants: ["a", "b"] }).kind, "refuse");
});

test("extraWritersOf counts editors and admins (unmarked = admin), never the owner or a viewer", () => {
  const legacy = { id: "u5", tenant: "acme", createdAt: "2026-01-05T00:00:00Z" };
  assert.equal(extraWritersOf([owner, viewer]).get("acme") ?? 0, 0);
  assert.equal(extraWritersOf([owner, editor, viewer, legacy]).get("acme"), 2);
});

test("people change: a second account and the first writer besides the owner are refused in-process; viewers, removals and isolated installs are not", () => {
  const off = { isolated: false, ack: false };
  assert.match(peopleChangeRefusal([owner], [owner, editor], off)!, /besides the owner/);
  assert.equal(peopleChangeRefusal([owner], [owner, viewer], off), null, "a viewer writes nothing");
  assert.equal(peopleChangeRefusal([owner, editor], [owner], off), null, "removing is never refused");
  assert.equal(peopleChangeRefusal([owner, editor], [owner, editor, { ...viewer, role: "admin" as const }], off), null, "already there: the gate and the next boot decide");
  assert.match(peopleChangeRefusal([owner], [owner, other], off)!, /second organization/, "an owner-only second account (a sign-up link)");
  assert.match(peopleChangeRefusal([owner], [owner, other], { ...off, ack: true })!, /second organization/, "the acknowledgment never allows a second account");
  assert.equal(peopleChangeRefusal([owner], [owner, editor], { ...off, ack: true }), null);
  assert.equal(peopleChangeRefusal([owner], [owner, editor, other], { ...off, isolated: true }), null);
  assert.equal(peopleChangeRefusal([], [owner], off), null, "the install's first account");
});

test("trustFactsNow: a tenant listing or people read that throws is an unreadable account list, refused", async () => {
  const env = {} as NodeJS.ProcessEnv;
  const broken = await trustFactsNow({ env, tenants: () => { throw new Error("EIO"); }, people: async () => [], openSignup: () => false, ack: () => false });
  assert.equal(broken.tenants, null);
  const noPeople = await trustFactsNow({ env, tenants: () => ["acme"], people: async () => { throw new Error("db down"); }, openSignup: () => false, ack: () => false });
  assert.equal(noPeople.tenants, null);
  // An account in the people store with no folder yet still counts.
  const union = await trustFactsNow({ env, tenants: () => ["acme"], people: async () => [owner, other], openSignup: () => false, ack: () => false });
  assert.deepEqual(union.tenants!.sort(), ["acme", "beta"]);
  // Settings or the paid offer that cannot be read: open, so refused.
  const unknown = await trustFactsNow({ env, tenants: () => ["acme"], people: async () => [owner], openSignup: () => { throw new Error("settings down"); }, ack: () => false });
  assert.equal(unknown.openSignup, true);
  await assert.rejects(assertInProcessTrust({ env, tenants: () => { throw new Error("EIO"); }, people: async () => [], openSignup: () => false, ack: () => false }), /refusing to start: the organization list could not be read/);
  // The database or its pooler out for now (11 Dec 2026): thrown with the read's error as its cause, so boot
  // waits it out (transientReason walks causes) instead of exiting; an unreadable list for another reason stays fatal.
  const { transientReason } = await import("../src/boot.ts");
  const pooler = Object.assign(new Error("server login has been failing, cached error: connect failed (server_login_retry)"), { code: "08P01" });
  const out = await assertInProcessTrust({ env, tenants: () => [], people: async () => { throw pooler; }, openSignup: () => false, ack: () => false }).then(() => null, (e: unknown) => e);
  assert.match(String((out as Error).message), /refusing to start yet/);
  assert.equal(transientReason(out), "pooler", "boot's retry recognises it");
  const eio = await assertInProcessTrust({ env, tenants: () => { throw new Error("EIO"); }, people: async () => [], openSignup: () => false, ack: () => false }).then(() => null, (e: unknown) => e);
  assert.equal(transientReason(eio), null, "a disk error is not waited out");
  // The sign-up door unreadable for now (Codex r7): refused, and waited out.
  const door = await assertInProcessTrust({ env, tenants: () => ["acme"], people: async () => [owner], openSignup: () => { throw pooler; }, ack: () => false }).then(() => null, (e: unknown) => e);
  assert.equal(transientReason(door), "pooler");
  // Two accounts read and the door unreadable (Codex r8): refused for the accounts, fatal, not waited out.
  const two = await assertInProcessTrust({ env, tenants: () => ["acme", "beta"], people: async () => [owner], openSignup: () => { throw pooler; }, ack: () => false }).then(() => null, (e: unknown) => e);
  assert.match(String((two as Error).message), /^refusing to start: /);
  assert.equal(transientReason(two), null);
  // The account folders unreadable for a disk error and the door for the pooler (Codex r9): the disk error stays fatal.
  const both = await assertInProcessTrust({ env, tenants: () => { throw new Error("EIO"); }, people: async () => [owner], openSignup: () => { throw pooler; }, ack: () => false }).then(() => null, (e: unknown) => e);
  assert.match(String((both as Error).message), /^refusing to start: /);
  assert.equal(transientReason(both), null);
  const warned: string[] = [];
  await assertInProcessTrust({ env, tenants: () => ["acme"], people: async () => [owner], openSignup: () => false, ack: () => false }, (t) => warned.push(t));
  assert.deepEqual(warned, [IN_PROCESS_WARNING]);
  await assert.rejects(assertInProcessTrust({ env, tenants: () => ["acme"], people: async () => [owner, editor], openSignup: () => false, ack: () => false }), /besides the owner/);
});

test("turning sign-up on is refused while steps run in-process; allowed when isolated", () => {
  const prev = process.env.FOLDRUN_RUN_ISOLATION;
  try {
    delete process.env.FOLDRUN_RUN_ISOLATION;
    const refused = validateSettingChanges({ "signup.open": true });
    assert.equal(refused.ok, false);
    assert.ok(refused.errors.some((e) => e.rule === "signup.needs-isolation"));
    assert.equal(validateSettingChanges({ "signup.open": false }).ok, true);
    process.env.FOLDRUN_RUN_ISOLATION = "container";
    assert.equal(validateSettingChanges({ "signup.open": true }).ok, true);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
    else process.env.FOLDRUN_RUN_ISOLATION = prev;
  }
});

test("the worker's gate decides fresh every time: no allow outlives the change, and nothing is read when isolated", async () => {
  resetInProcessGateForTests();
  let people = [owner];
  let ack = false;
  const i = { env: {} as NodeJS.ProcessEnv, tenants: () => ["acme"], people: async () => people, openSignup: () => false, ack: () => ack };
  assert.equal(await inProcessClaimRefusal(i), null);
  people = [owner, editor]; // an import adds an editor: the very next look refuses
  assert.match((await inProcessClaimRefusal(i))!, /besides the owner/);
  ack = true;
  assert.equal(await inProcessClaimRefusal(i), null);
  ack = false; // revoked while running
  assert.ok(await inProcessClaimRefusal(i));
  let read = false;
  assert.equal(await inProcessClaimRefusal({ ...i, env: { FOLDRUN_RUN_ISOLATION: "container" } as NodeJS.ProcessEnv, people: async () => { read = true; return [owner, editor, other]; } }), null);
  assert.equal(read, false);
  resetInProcessGateForTests();
});

test("a people change counts account folders: a bootstrap sign-up beside a folder-only account is a second account", () => {
  assert.match(peopleChangeRefusal([], [other], { isolated: false, ack: true, folders: ["acme"] })!, /second organization/);
  assert.equal(peopleChangeRefusal([], [owner], { isolated: false, ack: false, folders: ["acme"] }), null, "the same account: its first person");
});

test("accountFolders: an account folder that cannot be read throws, it never reads as no account (Codex r3)", { skip: process.getuid?.() === 0 ? "root reads everything" : false }, async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-folders-"));
  try {
    fs.mkdirSync(path.join(root, "acme", "workspaces"), { recursive: true });
    fs.mkdirSync(path.join(root, ".runtimes"));
    fs.mkdirSync(path.join(root, "notyet"));
    fs.symlinkSync(path.join(root, "gone"), path.join(root, "retired"));
    assert.deepEqual(accountFolders(root), ["acme"], "a dangling link is no account");
    assert.deepEqual(accountFolders(path.join(root, "absent")), [], "no data root yet");
    fs.chmodSync(path.join(root, "acme"), 0o000);
    assert.throws(() => accountFolders(root), /EACCES/);
    fs.chmodSync(path.join(root, "acme"), 0o755);
    const inner = path.join(root, "acme", "workspaces");
    fs.chmodSync(path.join(root, "acme"), 0o000);
    assert.throws(() => accountFolders(inner), /EACCES/, "a root behind an unreadable parent is refused, not empty");
  } finally {
    fs.chmodSync(path.join(root, "acme"), 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
