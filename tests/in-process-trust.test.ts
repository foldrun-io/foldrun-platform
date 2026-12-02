// Who may make an agent run in this process (in-process-trust.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { inProcessVerdict, peopleChangeRefusal, extraWritersOf, trustFactsNow, assertInProcessTrust, inProcessClaimRefusal, resetInProcessGateForTests, IN_PROCESS_WARNING, type TrustFacts } from "../src/in-process-trust.ts";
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
  assert.match(peopleChangeRefusal([owner], [owner, other], off)!, /second account/, "an owner-only second account (a sign-up link)");
  assert.match(peopleChangeRefusal([owner], [owner, other], { ...off, ack: true })!, /second account/, "the acknowledgment never allows a second account");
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
  await assert.rejects(assertInProcessTrust({ env, tenants: () => { throw new Error("EIO"); }, people: async () => [], openSignup: () => false, ack: () => false }), /refusing to start: the account list could not be read/);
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

test("the worker's claim gate: refuses while the rule would, re-asks after its interval, and is nothing when isolated", async () => {
  resetInProcessGateForTests();
  let people = [owner, editor];
  let ack = false;
  const i = { env: {} as NodeJS.ProcessEnv, tenants: () => ["acme"], people: async () => people, openSignup: () => false, ack: () => ack };
  assert.match((await inProcessClaimRefusal(1_000, 30_000, i))!, /besides the owner/);
  ack = true; // turned on: cached until the interval passes
  assert.ok(await inProcessClaimRefusal(2_000, 30_000, i));
  assert.equal(await inProcessClaimRefusal(40_000, 30_000, i), null);
  ack = false; // turned off while running: the next look refuses again
  assert.ok(await inProcessClaimRefusal(80_000, 30_000, i));
  people = [owner];
  assert.equal(await inProcessClaimRefusal(120_000, 30_000, i), null);
  assert.equal(await inProcessClaimRefusal(120_001, 30_000, { ...i, env: { FOLDRUN_RUN_ISOLATION: "container" } as NodeJS.ProcessEnv, people: async () => [owner, editor, other] }), null);
  resetInProcessGateForTests();
});
