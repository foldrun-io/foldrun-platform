// The async records READ pool is sized apart from the direct sync bridge
// (FOL-478 follow-up): FOLDRUN_RECORDS_READ_POOL sizes the pooled read path,
// FOLDRUN_RECORDS_POOL stays the direct sync bridge. One knob sizing both once
// starved the reads to a single connection in production. This pins the
// resolution and its back-compat fallback, no database needed.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { recordsReadPoolSize } from "../src/records-pg.ts";

const saved = {
  read: process.env.FOLDRUN_RECORDS_READ_POOL,
  records: process.env.FOLDRUN_RECORDS_POOL,
};
function set(read?: string, records?: string) {
  if (read === undefined) delete process.env.FOLDRUN_RECORDS_READ_POOL;
  else process.env.FOLDRUN_RECORDS_READ_POOL = read;
  if (records === undefined) delete process.env.FOLDRUN_RECORDS_POOL;
  else process.env.FOLDRUN_RECORDS_POOL = records;
}
afterEach(() => set(saved.read, saved.records));

test("neither set: the code default 4", () => {
  set(undefined, undefined);
  assert.equal(recordsReadPoolSize(), 4);
});

test("only FOLDRUN_RECORDS_POOL set: the read pool falls back to it (unchanged behaviour)", () => {
  set(undefined, "2");
  assert.equal(recordsReadPoolSize(), 2);
});

test("FOLDRUN_RECORDS_READ_POOL set: it sizes the read pool, independent of the sync bridge", () => {
  set("12", "1");
  assert.equal(recordsReadPoolSize(), 12);
});

test("FOLDRUN_RECORDS_READ_POOL wins when both are set", () => {
  set("8", "2");
  assert.equal(recordsReadPoolSize(), 8);
});

test("an empty or non-numeric value falls back, never 0 connections", () => {
  set("", "3");
  assert.equal(recordsReadPoolSize(), 3, "empty read env falls back to the records env");
  set("not-a-number", undefined);
  assert.equal(recordsReadPoolSize(), 4, "garbage falls back to the default");
});
