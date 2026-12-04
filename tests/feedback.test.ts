// Feedback and bug reports (feedback.ts): the shape a report must have, and the store — in memory here, and against a
// real Postgres when FOLDRUN_TEST_DATABASE_URL is set (the same tests, both ways).
//
//   node --test tests/feedback.test.ts
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun node --test tests/feedback.test.ts

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-feedback-"));
process.env.FOLDRUN_DATA = root;
takeTurnsOnLiveDb(url);
if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
} else {
  delete process.env.FOLDRUN_DATABASE_URL;
}

const fb = await import("../src/feedback.ts");
const { FeedbackError, feedbackInput, FEEDBACK_LIMITS } = fb;

const T = `fb-${Date.now().toString(36)}`;
const T2 = `${T}-other`;
if (url) {
  const { migrate } = await import("../src/db.ts");
  await migrate();
}
after(async () => {
  await fb.deleteTenantFeedback(T);
  await fb.deleteTenantFeedback(T2);
  if (url) {
    const { db } = await import("../src/db.ts");
    await db()?.end();
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const client = { name: "koder", version: "41.6.0", os: "darwin 25.5.0", runtime: "node 26.1.0" };
const refused = (raw: unknown, status: number, words: RegExp) =>
  assert.throws(() => feedbackInput(raw), (e: unknown) => e instanceof FeedbackError && e.status === status && words.test(e.message));

test("a report's shape: kind, text by kind, client, context and requestId", () => {
  assert.deepEqual(feedbackInput({ kind: "bug", text: " the diff was lost ", client }), { kind: "bug", text: "the diff was lost", client, context: null, requestId: null });
  // A crash may come with no words; feedback and bug may not.
  assert.equal(feedbackInput({ kind: "crash", client: { name: "koder", version: "1" } }).text, null);
  refused({ kind: "feedback", client }, 400, /text is required/);
  refused({ kind: "bug", text: "   ", client }, 400, /text is required/);
  refused({ kind: "praise", text: "x", client }, 400, /kind is one of feedback, bug, crash/);
  refused(null, 400, /JSON object/);
  refused([], 400, /JSON object/);
  refused({ kind: "bug", text: 5, client }, 400, /text must be a string/);
  refused({ kind: "bug", text: "x" }, 400, /client is required/);
  refused({ kind: "bug", text: "x", client: { name: "koder" } }, 400, /client.version is required/);
  refused({ kind: "bug", text: "x", client: { name: "k".repeat(41), version: "1" } }, 400, /client.name is at most 40/);
  refused({ kind: "bug", text: "x", client: { ...client, os: "o".repeat(81) } }, 400, /client.os is at most 80/);
  refused({ kind: "bug", text: "x", client: { ...client, runtime: "r".repeat(81) } }, 400, /client.runtime is at most 80/);
  refused({ kind: "bug", text: "x".repeat(4001), client }, 400, /text is at most 4000/);
  // Counted in characters: 4,000 Persian letters are 8,000 bytes and still fit.
  assert.equal([...feedbackInput({ kind: "feedback", text: "س".repeat(4000), client }).text!].length, 4000);
  refused({ kind: "bug", text: "x", client, requestId: "r".repeat(129) }, 400, /requestId is at most 128/);
  refused({ kind: "bug", text: "x", client, context: "a stack" }, 400, /context must be a JSON object/);
  refused({ kind: "bug", text: "x", client, context: [1, 2] }, 400, /context must be a JSON object/);
  // context: 16 KiB serialized is the limit, and past it the answer is 413, not 400.
  const fits = { stack: "s".repeat(FEEDBACK_LIMITS.contextBytes - '{"stack":""}'.length) };
  assert.equal(Buffer.byteLength(JSON.stringify(fits)), FEEDBACK_LIMITS.contextBytes);
  assert.deepEqual(feedbackInput({ kind: "crash", client, context: fits }).context, fits);
  refused({ kind: "crash", client, context: { stack: fits.stack + "s" } }, 413, /context is 16385 bytes as JSON; at most 16384/);
  // What Postgres cannot hold is a 400 here, never a 500 at the insert: a NUL, a lone surrogate, in a field or the context.
  refused({ kind: "bug", text: "a\u0000b", client }, 400, /text holds a NUL/);
  refused({ kind: "bug", text: "x", client: { name: "k\ud800", version: "1" } }, 400, /client.name holds a NUL or a broken surrogate/);
  refused({ kind: "crash", client, context: { stack: ["ok", "a\u0000"] } }, 400, /context holds a NUL/);
  refused({ kind: "crash", client, context: { ["k\udc00"]: 1 } }, 400, /context holds/);
  // An escaped "\u0000" written as text (a backslash, then u0000) is ordinary text.
  assert.deepEqual(feedbackInput({ kind: "crash", client, context: { s: "\\u0000" } }).context, { s: "\\u0000" });
  // A field a newer client sends is not a refusal.
  assert.equal(feedbackInput({ kind: "bug", text: "x", client, later: true }).kind, "bug");
});

test("stored with the team, person and credential; a credential lists only what it sent, newest first, without context", async () => {
  const ana = { tenant: T, userId: "u-ana", person: "ana@example.com", actor: "user:u-ana" };
  const anaKey = { tenant: T, userId: "u-ana", person: "ana@example.com", actor: "key:k-ana" };
  const ben = { tenant: T, userId: "u-ben", person: "ben@example.com", actor: "user:u-ben" };
  const bare = { tenant: T, userId: null, person: null, actor: "key:k-bare" };
  const otherBare = { tenant: T, userId: null, person: null, actor: "key:k-bare-2" };
  // The same person id in another account is another person's list.
  const elsewhere = { tenant: T2, userId: "u-ana", person: "ana@example.com", actor: "user:u-ana" };
  const t0 = Date.parse("2026-12-04T10:00:00Z");
  const at = (n: number) => new Date(t0 + n * 1000);
  const a1 = await fb.addFeedback(ana, feedbackInput({ kind: "feedback", text: "first", client, context: { secret: "trace" } }), at(1));
  const a2 = await fb.addFeedback(anaKey, feedbackInput({ kind: "crash", client, requestId: "req_1" }), at(2));
  await fb.addFeedback(ben, feedbackInput({ kind: "bug", text: "ben's", client }), at(3));
  const k1 = await fb.addFeedback(bare, feedbackInput({ kind: "bug", text: "a key's", client }), at(4));
  await fb.addFeedback(otherBare, feedbackInput({ kind: "bug", text: "another key's", client }), at(5));
  await fb.addFeedback(elsewhere, feedbackInput({ kind: "bug", text: "other account", client }), at(6));
  assert.match(a1.id, /^fb_[0-9a-f]{24}$/);
  assert.equal(a1.status, "new");
  assert.equal(a1.receivedAt, "2026-12-04T10:00:01.000Z");

  // A credential lists what it sent, newest first, no context, no one else's: Ana's session its one, her key its one.
  assert.deepEqual((await fb.listOwnFeedback({ tenant: T, actor: "user:u-ana" })).map((r) => r.id), [a1.id]);
  const mine = await fb.listOwnFeedback({ tenant: T, actor: "key:k-ana" });
  assert.deepEqual(mine.map((r) => r.id), [a2.id]);
  assert.deepEqual(Object.keys(mine[0]).sort(), ["client", "id", "kind", "receivedAt", "status", "text"]);
  assert.deepEqual((await fb.listOwnFeedback({ tenant: T, actor: "user:u-ana" }))[0].client, client);
  assert.deepEqual((await fb.listOwnFeedback({ tenant: T, actor: "key:k-bare" })).map((r) => r.id), [k1.id]);
  // The same credential id in another account is another account's list.
  assert.equal((await fb.listOwnFeedback({ tenant: T2, actor: "user:u-ana" })).length, 1);
  assert.equal((await fb.listOwnFeedback({ tenant: T, actor: "key:k-bare" }, 1)).length, 1);

  // The console: everything, newest first, filtered, paged by id; context only on one report.
  const all = await fb.listFeedback({ tenant: T });
  assert.equal(all.rows.length, 5);
  assert.ok(all.rows.every((r) => !("context" in r) || (r as { context?: unknown }).context == null));
  assert.deepEqual((await fb.listFeedback({ tenant: T, kind: "crash" })).rows.map((r) => r.id), [a2.id]);
  const page1 = await fb.listFeedback({ tenant: T, limit: 2 });
  assert.equal(page1.more, true);
  const page2 = await fb.listFeedback({ tenant: T, limit: 2, before: page1.rows[1].id });
  const page3 = await fb.listFeedback({ tenant: T, limit: 2, before: page2.rows[1].id });
  assert.equal(page3.more, false);
  assert.deepEqual([...page1.rows, ...page2.rows, ...page3.rows].map((r) => r.id), all.rows.map((r) => r.id));
  assert.deepEqual((await fb.getFeedback(a1.id))?.context, { secret: "trace" });
  assert.equal((await fb.getFeedback(a2.id))?.requestId, "req_1");
  assert.equal((await fb.getFeedback(a2.id))?.person, "ana@example.com");
  assert.equal(await fb.getFeedback("fb_nope"), null);

  // Status: an operator's mark, with who and when; filtered by it; a bad status or id refused.
  const seen = await fb.setFeedbackStatus(a1.id, "seen", "op@foldrun.io", new Date("2026-12-04T11:00:00Z"));
  assert.equal(seen.status, "seen");
  assert.equal(seen.statusBy, "op@foldrun.io");
  assert.equal(seen.statusAt, "2026-12-04T11:00:00.000Z");
  assert.deepEqual((await fb.listFeedback({ tenant: T, status: "seen" })).rows.map((r) => r.id), [a1.id]);
  assert.equal((await fb.listOwnFeedback({ tenant: T, actor: "user:u-ana" })).find((r) => r.id === a1.id)?.status, "seen");
  await assert.rejects(fb.setFeedbackStatus(a1.id, "done" as never, "op"), (e: unknown) => e instanceof FeedbackError && e.status === 400);
  await assert.rejects(fb.setFeedbackStatus("fb_nope", "closed", "op"), (e: unknown) => e instanceof FeedbackError && e.status === 404);

  // Conditional (the console's triage key, 5 Dec 2026): only from the status named, decided in the write; a report
  // already moved on is answered as it stands, never reopened; a missing one is still a 404.
  const a3 = (await fb.listFeedback({ tenant: T, status: "new" })).rows[0];
  const first = await fb.setFeedbackStatus(a3.id, "seen", "machine:mk_test", new Date("2026-12-05T01:00:00Z"), { from: "new" });
  assert.deepEqual([first.changed, first.feedback.status, first.feedback.statusBy], [true, "seen", "machine:mk_test"]);
  const again = await fb.setFeedbackStatus(a3.id, "seen", "machine:mk_other", new Date("2026-12-05T02:00:00Z"), { from: "new" });
  assert.deepEqual([again.changed, again.feedback.status, again.feedback.statusBy, again.feedback.statusAt], [false, "seen", "machine:mk_test", "2026-12-05T01:00:00.000Z"]);
  await fb.setFeedbackStatus(a3.id, "closed", "op@foldrun.io");
  const closed = await fb.setFeedbackStatus(a3.id, "seen", "machine:mk_test", undefined, { from: "new" });
  assert.deepEqual([closed.changed, closed.feedback.status, closed.feedback.statusBy], [false, "closed", "op@foldrun.io"], "a closed report is never reopened");
  await assert.rejects(fb.setFeedbackStatus("fb_nope", "seen", "machine:mk_test", undefined, { from: "new" }), (e: unknown) => e instanceof FeedbackError && e.status === 404);
  await assert.rejects(fb.setFeedbackStatus(a3.id, "seen", "m", undefined, { from: "open" as never }), (e: unknown) => e instanceof FeedbackError && e.status === 400);

  // Without a database they are a file in the data folder, kept across restarts.
  if (!url) assert.equal((JSON.parse(fs.readFileSync(path.join(root, ".feedback.json"), "utf8")) as unknown[]).length, 6);

  // An account deleted takes its reports with it, and only its own.
  assert.equal(await fb.deleteTenantFeedback(T), 5);
  assert.equal((await fb.listFeedback({ tenant: T })).rows.length, 0);
  assert.equal((await fb.listFeedback({ tenant: T2 })).rows.length, 1);
});

test("a file kept from before a database is scrubbed on delete too; a damaged file is the platform's error, never the caller's", async () => {
  const f = path.join(root, ".feedback.json");
  const left = { id: "fb_left", tenant: T, actor: "user:u", kind: "bug", text: "old", client, status: "new", receivedAt: "2026-01-01T00:00:00.000Z" };
  const other = { ...left, id: "fb_other", tenant: T2 };
  fs.writeFileSync(f, JSON.stringify([left, other]));
  await fb.deleteTenantFeedback(T);
  assert.deepEqual((JSON.parse(fs.readFileSync(f, "utf8")) as { id: string }[]).map((r) => r.id), ["fb_other"]);
  const isDamaged = (e: unknown) => e instanceof Error && !(e instanceof SyntaxError) && e.message === "the feedback file is damaged" && (e as { status?: number }).status === 500;
  if (!url) {
    fs.writeFileSync(f, "{not json");
    await assert.rejects(fb.listFeedback({}), isDamaged);
    fs.writeFileSync(f, "{}");
    await assert.rejects(fb.getFeedback("x"), isDamaged);
  } else {
    // A damaged leftover file does not stop the table's rows from going.
    await fb.addFeedback({ tenant: T, userId: null, person: null, actor: "key:k" }, feedbackInput({ kind: "bug", text: "row", client }));
    fs.writeFileSync(f, "{not json");
    await assert.rejects(fb.deleteTenantFeedback(T), isDamaged);
    assert.equal((await fb.listFeedback({ tenant: T })).rows.length, 0);
  }
  fs.rmSync(f);
});
