// foldrun_extract's rows in media_reads (FOL-519), on Postgres: the options the worker reads a file with, and what
// it found — the parser's facts, or its refusal's code and status — written and read back through the real queue;
// a gateway call's block (no options, text only) as before; the insert's settlement handed to the caller.
//
//   FOLDRUN_TEST_DATABASE_URL=postgres://foldrun:test@localhost:55432/foldrun \
//     node --test tests/media-reads-db.test.ts

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
const opts = { skip: url ? false : "set FOLDRUN_TEST_DATABASE_URL to run against Postgres" };
takeTurnsOnLiveDb(url);

if (url) {
  const u = new URL(url);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  process.env.FOLDRUN_SECRET_KEY ??= "test-install-key";
}

after(async () => {
  if (!url) return;
  const mr = await import("../src/media-reads.ts");
  mr.resetMediaReadsForTests();
});

test("media_reads on Postgres: lang/ocr reach the worker, facts and refusals come back, a gateway block is as before", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  const { sql } = await import("drizzle-orm");
  await migrate();
  const mr = await import("../src/media-reads.ts");
  const tenant = `acme-${Date.now()}`;
  mr.resetMediaReadsForTests();
  const seen: unknown[] = [];
  let mode: "facts" | "refuse" | "plain" = "facts";
  mr.startMediaReads(async (_t, b, o) => {
    seen.push([o.lang, o.ocr, b.toString()]);
    if (mode === "refuse") throw Object.assign(new Error("this account already has 3 extractions running"), { status: 429, code: "too_many_running" });
    if (mode === "plain") return { text: "plain" };
    return { text: "doc text", kind: "pdf", format: "pdf", pages: 4, seconds: 12.5, truncated: true, warnings: ["page 3 read by OCR"] };
  });

  const told: Promise<void>[] = [];
  const r = await mr.readViaWorker(tenant, Buffer.from("pdf-bytes"), { name: "a.pdf", deadlineMs: 15_000, lang: "fa", ocr: "always", onQueued: (p) => told.push(p) });
  assert.deepEqual(r, { text: "doc text", kind: "pdf", format: "pdf", pages: 4, seconds: 12.5, truncated: true, warnings: ["page 3 read by OCR"] });
  assert.equal(told.length, 1);
  assert.equal(await told[0], undefined, "the insert's settlement is handed over and resolves");
  const row = (await ormRequired().execute(sql`SELECT lang, ocr, data, kind, format, pages, seconds, truncated, warnings, error_code, error_status FROM media_reads WHERE tenant = ${tenant}`)).rows[0] as Record<string, unknown>;
  assert.deepEqual(row, { lang: "fa", ocr: "always", data: null, kind: "pdf", format: "pdf", pages: 4, seconds: 12.5, truncated: true, warnings: ["page 3 read by OCR"], error_code: null, error_status: null });

  mode = "refuse";
  const e = await mr.readViaWorker(tenant, Buffer.from("x"), { name: "b.pdf", deadlineMs: 15_000 }).catch((x: unknown) => x);
  assert.ok(e instanceof mr.MediaReadFailed);
  assert.deepEqual([e.message, e.code, e.status], ["this account already has 3 extractions running", "too_many_running", 429]);

  // A gateway call's block: no options, text only — as before these columns.
  mode = "plain";
  assert.deepEqual(await mr.readViaWorker(tenant, Buffer.from("png"), { name: "image.png", deadlineMs: 15_000 }), { text: "plain" });
  assert.deepEqual(seen, [["fa", "always", "pdf-bytes"], [undefined, undefined, "x"], [undefined, undefined, "png"]]);
  const plain = (await ormRequired().execute(sql`SELECT lang, ocr, kind, warnings, error_code FROM media_reads WHERE tenant = ${tenant} AND name = 'image.png'`)).rows[0];
  assert.deepEqual(plain, { lang: null, ocr: null, kind: null, warnings: null, error_code: null });
  await mr.deleteTenantMediaReads(tenant);
  mr.resetMediaReadsForTests();
});

test("FOL-569 on Postgres: a paid read waits as queued_paid with its payer, an older worker's claim (state = 'queued') never takes it, the worker that does gets the payer; a payer that is not this account's fails the row", opts, async () => {
  const { migrate, ormRequired } = await import("../src/db.ts");
  const { sql } = await import("drizzle-orm");
  await migrate();
  const mr = await import("../src/media-reads.ts");
  const tenant = `paid-${Date.now()}`;
  mr.resetMediaReadsForTests();
  const payer = { who: { tenant, kind: "coding" as const, job: "gateway:k1" }, provider: "anthropic" as const };
  // Queued with nobody reading: the row as written, and what a pre-FOL-569 worker's claim would pick.
  const waiting = mr.readViaWorker(tenant, Buffer.from("pdf"), { name: "a.pdf", deadlineMs: 15_000, charge: payer }).catch((e: unknown) => e);
  let row: Record<string, unknown> | undefined;
  for (let i = 0; i < 50 && !row; i++) {
    row = (await ormRequired().execute(sql`SELECT state, charge FROM media_reads WHERE tenant = ${tenant}`)).rows[0] as Record<string, unknown> | undefined;
    if (!row) await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual(row, { state: "queued_paid", charge: payer });
  const old = (await ormRequired().execute(sql`SELECT id FROM media_reads WHERE tenant = ${tenant} AND state = 'queued'`)).rows;
  assert.equal(old.length, 0, "an older worker's claim finds nothing");
  const seen: unknown[] = [];
  mr.startMediaReads(async (_t, _b, o) => (seen.push(o.charge), { text: "read" }));
  const r = await waiting;
  assert.deepEqual(r, { text: "read" });
  assert.deepEqual(seen, [payer]);
  // A row whose payer names another account is failed, never read free.
  mr.resetMediaReadsForTests();
  const id = `mr-bad${Date.now()}`;
  await ormRequired().execute(sql`INSERT INTO media_reads (id, tenant, actor, name, data, state, deadline, created_at, charge)
    VALUES (${id}, ${tenant}, 'gateway', 'b.pdf', ${Buffer.from("x").toString("base64")}, 'queued_paid', now() + interval '15 seconds', now(), ${JSON.stringify({ ...payer, who: { ...payer.who, tenant: "someone-else" } })}::jsonb)`);
  const read: unknown[] = [];
  mr.startMediaReads(async (_t, _b, o) => (read.push(o.charge), { text: "should not" }));
  let state = "";
  for (let i = 0; i < 100 && state !== "failed"; i++) {
    state = String(((await ormRequired().execute(sql`SELECT state FROM media_reads WHERE id = ${id}`)).rows[0] as { state: string }).state);
    if (state !== "failed") await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(state, "failed");
  assert.equal(read.length, 0);
  mr.resetMediaReadsForTests();
});
