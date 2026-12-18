import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { takeTurnsOnLiveDb } from "./live-db-lock.ts";
import type { MoveOffer } from "../src/project-move-offers.ts";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
takeTurnsOnLiveDb(url);

test("Postgres serializes active offers and compare-and-set decisions", { skip: !url && "set FOLDRUN_TEST_DATABASE_URL" }, async (t) => {
  const u = new URL(url!);
  process.env.FOLDRUN_DATABASE_URL = `${u.protocol}//${u.username}@${u.host}${u.pathname}`;
  process.env.FOLDRUN_DATABASE_PASSWORD = u.password;
  const { db, migrate } = await import("../src/db.ts");
  const { createMove, listMoves, saveMove } = await import("../src/project-move-offers.ts");
  await migrate();
  const source = `move-${randomUUID()}`;
  const target = `move-${randomUUID()}`;
  t.after(async () => {
    await db()!.query("DELETE FROM project_moves WHERE source = $1", [source]);
    await db()!.end();
  });
  const make = (): MoveOffer => ({
    id: `pm_${randomUUID().replaceAll("-", "")}`, source, target, project: "desk",
    status: "requested", sourceActor: "sender", sourceInstance: "first-revision", sourceStay: null,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), revision: 0,
    notices: [], sendFingerprint: "fingerprint", decisions: {},
  });
  const wins = (await Promise.all([createMove(make()), createMove(make())])).filter((row) => !!row);
  assert.equal(wins.length, 1);
  const [offer] = wins;
  assert.deepEqual((await listMoves(target, "incoming")).map((row) => row.id), [offer.id]);
  const outcomes = await Promise.all([saveMove(offer, { status: "accepted" }), saveMove(offer, { status: "declined" })]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const [saved] = await listMoves(source, "outgoing");
  assert.equal(saved.revision, 1);
  assert.ok(["accepted", "declined"].includes(saved.status));
});
