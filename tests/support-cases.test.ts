// Support cases (support-cases.ts): what a case, a message and a file may be; and, against a real Postgres, the whole
// way of one: opened, read by who may, answered, closed, opened again, the promised time, notes, files, deletion.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun node --test tests/support-cases.test.ts

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cases-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_SUPPORT_ANSWER_HOURS_LOW = "0";
process.env.FOLDRUN_SUPPORT_ANSWER_HOURS_NORMAL = "48";
process.env.FOLDRUN_SUPPORT_ANSWER_HOURS_HIGH = "12";
takeTurnsOnLiveDb(url);
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
} else delete process.env.FOLDRUN_DATABASE_URL;

const { OPEN_SETTINGS } = await import("../src/settings.ts");
const c = await import("../src/support-cases.ts");
const { sql } = await import("drizzle-orm");
const T = `case-${Date.now().toString(36)}`, T2 = `${T}-other`;
const { migrate, ormRequired, db } = await import("../src/db.ts");
if (url) await migrate();
after(async () => {
  if (url) {
    await c.deleteTenantCases(T);
    await c.deleteTenantCases(T2);
    await db()?.end();
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const refused = (fn: () => unknown, words: RegExp) => assert.throws(fn, (e: unknown) => e instanceof c.CaseError && e.status === 400 && words.test(e.message));
const missing = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => e instanceof c.CaseError && e.status === 404);
const b64 = (s: string) => Buffer.from(s).toString("base64");
const good = { subject: "A run  stopped", category: "agents", body: "It stopped at step 2." };

test("what a case may be: subject, category, severity, body", () => {
  assert.deepEqual(c.newCaseInput(good), { subject: "A run stopped", category: "agents", severity: "normal", body: "It stopped at step 2.", files: [] });
  refused(() => c.newCaseInput([]), /JSON object/);
  refused(() => c.newCaseInput({ ...good, subject: "ab" }), /subject: 3 to 200/);
  refused(() => c.newCaseInput({ ...good, category: "toString" }), /category is one of/);
  refused(() => c.newCaseInput({ ...good, severity: "worst" }), /severity is one of/);
  refused(() => c.newCaseInput({ ...good, body: " " }), /body: 1 to 20000/);
  refused(() => c.newCaseInput({ ...good, body: "a\u0000b" }), /NUL/);
  refused(() => c.newCaseInput({ ...good, body: "a\ud800" }), /surrogate/);
  assert.equal(c.newCaseInput({ ...good, body: "س".repeat(20_000) }).body.length, 20_000);
  refused(() => c.solvedInput({ solved: "yes" }), /true or false/);
  assert.equal(c.solvedInput({}), null);
});

test("what a file may be: three, 2 MB each, by type; its name carries no path", () => {
  const f = (over: object = {}) => ({ name: "log.txt", type: "text/plain", data: b64("hi"), ...over });
  assert.deepEqual(c.caseFiles([f({ name: "../../etc/pass\"wd" })]).map((x) => [x.name, x.data.toString()]), [[".._.._etc_pass_wd.txt", "hi"]]);
  assert.equal(c.caseFiles([f({ name: "" })])[0]!.name, "file.txt");
  const named = (name: string, over: object = {}) => c.caseFiles([f({ name, ...over })])[0]!.name;
  assert.equal(named("a\u009b31m\u202egpj.exe"), "a31mgpj.exe.txt", "no hidden mark, and the type's own ending");
  assert.equal(named("گزارش\u200cروز.LOG"), "گزارش\u200cروز.LOG", "a Persian name stays whole");
  assert.equal(named("notes.md"), "notes.md");
  assert.equal([...named(`${"x".repeat(300)}.txt`)].length, c.CASE_LIMITS.fileName);
  const png = Buffer.from("\x89PNG\r\n\x1a\n and more", "latin1").toString("base64");
  assert.equal(named("shot.png", { type: "image/png", data: png }), "shot.png");
  assert.deepEqual(c.caseFiles([f({ name: "photo.jpg", type: "image/jpeg", data: png })]).map((x) => [x.name, x.type]), [["photo.jpg.png", "image/png"]], "a picture is whichever picture it is");
  assert.equal(named("shot.html", { type: "image/png", data: png }), "shot.html.png");
  for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]) refused(() => c.caseFiles([f({ type })]), /is not /);
  refused(() => c.caseFiles([f(), f(), f(), f()]), /at most 3/);
  refused(() => c.caseFiles([f({ type: "text/html" })]), /images, PDF or text only/);
  refused(() => c.caseFiles([f({ type: "constructor" })]), /images, PDF or text only/);
  refused(() => c.caseFiles([f({ data: "%%%" })]), /base64/);
  refused(() => c.caseFiles([f({ data: Buffer.alloc(c.CASE_LIMITS.fileBytes + 1).toString("base64") })]), /over 2 MB/);
  assert.equal(c.caseFiles([f({ data: Buffer.alloc(c.CASE_LIMITS.fileBytes).toString("base64") })])[0]!.data.length, c.CASE_LIMITS.fileBytes);
});

const ana = { tenant: T, actor: "user:u-ana", userId: "u-ana", person: "ana@example.test", all: true };
const ben = { tenant: T, actor: "user:u-ben", userId: "u-ben", person: "ben@example.test", all: false };
const cat = { tenant: T, actor: "user:u-cat", userId: "u-cat", person: "cat@example.test", all: false };
const other = { tenant: T2, actor: "user:u-ben", userId: "u-ben", person: "ben@example.test", all: true };
const OP = "op@example.test", input = (over: object = {}) => c.newCaseInput({ ...good, ...over });
const near = (t: string | null, hours: number) => assert.ok(t && Math.abs(Date.parse(t) - Date.now() - hours * 3_600_000) < 60_000, `${t} is not ${hours} h from now`);
const late = (id: string) => ormRequired().execute(sql`UPDATE support_cases SET answer_due_at = now() - interval '5 hours' WHERE id = ${id}`);

test("who reads a case: the one who opened it and the organization's admins, nobody else", opts, async () => {
  const k = await c.openCase(ben, input({ files: [{ name: "log.txt", type: "text/plain", data: b64("line 1") }] }));
  assert.deepEqual([k.status, k.severity, k.openedBy, k.solved], ["open", "normal", "ben@example.test", null]);
  assert.ok(k.number > 1000);
  for (const who of [ben, ana]) {
    const got = await c.readCase(who, k.id);
    assert.deepEqual(got.messages.map((m) => [m.from, m.body, m.files.map((f) => [f.name, f.size])]), [["customer", good.body, [["log.txt", 6]]]]);
    assert.equal((await c.caseFile(who, k.id, got.messages[0]!.files[0]!.id)).data.toString(), "line 1");
  }
  const file = (await c.readCase(ben, k.id)).messages[0]!.files[0]!.id;
  for (const who of [cat, other]) {
    await missing(c.readCase(who, k.id));
    await missing(c.caseFile(who, k.id, file));
    await missing(c.addMessage(who, k.id, { body: "mine?", files: [] }));
    await missing(c.closeCase(who, k.id, true));
    await missing(c.reopenCase(who, k.id));
    assert.deepEqual((await c.listCases(who)).cases, []);
  }
  await c.openCase(cat, input());
  assert.equal((await c.listCases(ana)).cases.length, 2);
  assert.equal((await c.listCases(ben)).cases.length, 1);
  const page = await c.listCases(ana, { limit: 1 });
  assert.equal(page.more, true);
  assert.deepEqual((await c.listCases(ana, { limit: 1, before: page.cases[0]!.id })).cases.map((x) => x.id), [k.id]);
});

test("a note stays with the operators; an answer waits on the customer, and a customer reads no operator's name", opts, async () => {
  const k = await c.openCase(ben, input({ severity: "high" }));
  near(k.answerDueAt, 12);
  const noted = await c.operatorReply(OP, k.id, { body: "ours", internal: true, files: c.caseFiles([{ name: "n.txt", type: "text/plain", data: b64("n") }]) });
  assert.deepEqual([noted.status, noted.assignee, noted.answeredAt], ["open", null, null]);
  assert.equal((await c.readCase(ben, k.id)).messages.length, 1);
  await missing(c.caseFile(ben, k.id, (await c.operatorCase(k.id)).messages[1]!.files[0]!.id));
  const answered = await c.operatorReply(OP, k.id, { body: "Try this", internal: false, files: [] });
  assert.deepEqual([answered.status, answered.assignee, answered.answerDueAt], ["pending", OP, null]);
  const seen = await c.readCase(ben, k.id);
  assert.deepEqual(seen.messages.map((m) => [m.from, m.author]), [["customer", "ben@example.test"], ["support", null]]);
  assert.ok(!JSON.stringify(seen).includes(OP), "no operator's address reaches a customer");
  assert.deepEqual((await c.operatorCase(k.id)).messages.map((m) => m.internal), [false, true, false]);
});

test("only an answer meets the promise; a new wait is promised anew; solved is forgotten when it opens again", opts, async () => {
  const k = await c.openCase(ben, input());
  near(k.answerDueAt, 48);
  await late(k.id);
  for (const status of ["pending", "open"] as const) await c.updateCase(k.id, { status });
  near((await c.addMessage(ben, k.id, { body: "Hello?", files: [] })).answerDueAt, -5);
  assert.ok((await c.listAllCases({ tenant: T, late: true })).cases.some((x) => x.id === k.id && x.late));
  assert.equal((await c.listAllCases({ tenant: T })).cases[0]!.id, k.id, "the latest promise first");
  await c.operatorReply(OP, k.id, { body: "Done", internal: false, files: [], status: "closed" });
  assert.equal((await c.closeCase(ben, k.id, true)).solved, true);
  assert.deepEqual((await c.listAllCases({ tenant: T, solved: true })).cases.map((x) => x.id), [k.id]);
  const again = await c.reopenCase(ben, k.id);
  assert.deepEqual([again.changed, again.case.status, again.case.solved, again.case.closedAt], [true, "open", null, null]);
  near(again.case.answerDueAt, 48);
  assert.equal((await c.reopenCase(ben, k.id)).changed, false);
  await c.closeCase(ben, k.id, false);
  const replied = await c.operatorReply(OP, k.id, { body: "One more thing", internal: false, files: [], status: "pending" });
  assert.deepEqual([replied.status, replied.solved, replied.closedAt], ["pending", null, null]);
  near((await c.addMessage(ben, k.id, { body: "Still", files: [] })).answerDueAt, 48);
});

test("a severity changed in a later wait is promised from when that wait began", opts, async () => {
  const k = await c.openCase(ben, input());
  await ormRequired().execute(sql`UPDATE support_cases SET created_at = now() - interval '10 days', waiting_since = now() - interval '10 days' WHERE id = ${k.id}`);
  near((await c.updateCase(k.id, { severity: "high" })).answerDueAt, 12 - 240);
  await c.operatorReply(OP, k.id, { body: "Done", internal: false, files: [] });
  await c.addMessage(ben, k.id, { body: "Again", files: [] });
  near((await c.updateCase(k.id, { severity: "normal" })).answerDueAt, 48);
  await c.operatorReply(OP, k.id, { body: "Done", internal: false, files: [] });
  await c.updateCase(k.id, { status: "open" });
  near((await c.updateCase(k.id, { severity: "high" })).answerDueAt, 12);
});

test("an organization's files in a day are bounded, whoever sends them; a message without one still goes", opts, async () => {
  const k = await c.openCase(ben, input({ files: [{ name: "a.txt", type: "text/plain", data: b64("a") }] }));
  const size = (n: number) => ormRequired().execute(sql`UPDATE support_files SET size = ${n} WHERE message_id IN (SELECT id FROM support_messages WHERE case_id = ${k.id})`);
  await size(c.CASE_LIMITS.fileBytesPerDay);
  const files = c.caseFiles([{ name: "b.txt", type: "text/plain", data: b64("b") }]), full = (e: unknown) => e instanceof c.CaseError && e.status === 429;
  await assert.rejects(c.addMessage(ben, k.id, { body: "x", files }), full);
  await assert.rejects(c.openCase(cat, input({ files: [{ name: "b.txt", type: "text/plain", data: b64("b") }] })), full);
  await c.addMessage(ben, k.id, { body: "x", files: [] });
  await size(1);
  await c.addMessage(ben, k.id, { body: "x", files });
});

test("the hours promised unless the operator sets their own are the cloud family's", () => {
  const first = (k: string) => OPEN_SETTINGS.find((d) => d.key === `support.answer_hours_${k}`)?.default;
  assert.deepEqual(["low", "normal", "high", "urgent"].map(first), [48, 48, 24, 24]);
});

test("severity and whose it is; no hours, no promise", opts, async () => {
  const k = await c.openCase(ben, input({ severity: "low" }));
  assert.equal(k.answerDueAt, null);
  near((await c.updateCase(k.id, { severity: "high" })).answerDueAt, 12);
  assert.equal((await c.updateCase(k.id, { assignee: OP })).assignee, OP);
  assert.deepEqual((await c.listAllCases({ tenant: T, assignee: OP, severity: "high" })).cases.map((x) => x.id).includes(k.id), true);
  assert.equal((await c.updateCase(k.id, { assignee: null })).assignee, null);
  assert.ok((await c.listAllCases({ tenant: T, assignee: "none" })).cases.some((x) => x.id === k.id));
  await missing(c.updateCase("sc_none", { status: "closed" }));
});

test("the operators told: whose case it is while they may sign in, else every one who may", opts, async () => {
  const q = ormRequired(), id = (n: string) => `op_case_${n}_${T}`, at = (n: string) => `${n}-${T}@example.test`;
  try {
    for (const n of ["one", "two", "gone"]) await q.execute(sql`INSERT INTO console_operators (id, email, role, created_by, disabled_at) VALUES (${id(n)}, ${at(n)}, 'operator', 'test', ${n === "gone" ? new Date() : null})`);
    assert.deepEqual(await c.operatorsToTell(at("one")), [at("one")]);
    for (const who of [null, at("gone")]) {
      const told = await c.operatorsToTell(who);
      assert.ok(told.includes(at("one")) && told.includes(at("two")) && !told.includes(at("gone")));
    }
  } finally {
    await q.execute(sql`DELETE FROM console_operators WHERE created_by = 'test' AND id LIKE ${`op_case_%_${T}`}`);
  }
});

test("twenty cases a day for an organization, at once too; a deleted organization's cases go, with messages and files", opts, async () => {
  const got = await Promise.allSettled(Array.from({ length: 24 }, () => c.openCase(other, input({ files: [{ name: "a.txt", type: "text/plain", data: b64("a") }] }))));
  assert.equal(got.filter((x) => x.status === "fulfilled").length, 20);
  assert.ok(got.every((x) => x.status === "fulfilled" || (x.reason instanceof c.CaseError && x.reason.status === 429)));
  const files = async () => Number(((await ormRequired().execute(sql`SELECT count(*) AS n FROM support_files f JOIN support_messages m ON m.id = f.message_id JOIN support_cases k ON k.id = m.case_id WHERE k.tenant = ${T2}`)).rows[0] as { n: string }).n);
  assert.equal(await files(), 20);
  const orphans = async () => Number(((await ormRequired().execute(sql`SELECT count(*) AS n FROM support_files`)).rows[0] as { n: string }).n);
  const before = await orphans();
  assert.equal(await c.deleteTenantCases(T2), 20);
  assert.equal(before - (await orphans()), 20);
  assert.ok((await c.listCases(ana)).cases.length > 0, "another organization's stay");
});
