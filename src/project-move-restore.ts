// Keep the cutover witness in the object store, outside the database's
// point-in-time restore. Write it before switching so even a crash between
// commit and cleanup leaves evidence a restored database must agree with.
import { bufferSource, readAll, type BlobStore, type BlobSweeper } from "../../foldrun-core/src/blob-types.ts";
import { readMove, type MoveOffer } from "./project-move-offers.ts";

const PREFIX = "project-move-cutovers/";
const witness = (move: MoveOffer) => JSON.stringify([
  move.source, move.project, move.sourceInstance, move.target, move.targetProject ?? move.project, move.execution?.startedAt,
]);

export async function rememberMoveCutover(store: BlobStore, move: MoveOffer) {
  const body = Buffer.from(witness(move));
  const key = PREFIX + move.id;
  await store.putSourceIfAbsent(key, bufferSource(body));
  if (!(await readAll(store, key)).equals(body)) throw new Error("The project move restore witness does not match the move.");
}

/** Whether a booting pod checks the moves' witnesses: only one that serves
 *  projects (web, worker, the one-process shape), and only while project
 *  moves can run. Off, no move writes a witness; the egress, gateway and
 *  assistant pods serve no project and their roles may not list the store
 *  (prod, 22 Dec 2026: every egress pod exited at boot on that listing). */
export function moveRestoreCheckApplies(role: string, moveExecutionOn: boolean): boolean {
  return moveExecutionOn && (role === "web" || role === "worker" || role === "all");
}

export async function verifyProjectMoveRestore(store: BlobStore & Pick<BlobSweeper, "list">, lookup = readMove) {
  if (store.kind !== "s3") return;
  if (!store.list) throw new Error("Project move restore verification requires object listing.");
  for await (const { key } of store.list(PREFIX)) {
    const move = await lookup(key.slice(PREFIX.length));
    // A worker writes the witness at the verified checkpoint, before the
    // transaction. That same reservation can safely resume on boot.
    if (!move?.execution || (move.status !== "moved" && move.status !== "failed" &&
      !(move.status === "moving" && move.execution.phase === "verified"))) {
      throw new Error("Project move cutover witnesses disagree with this database. Verify the restored database before serving projects.");
    }
    if ((await readAll(store, key)).toString() !== witness(move)) {
      throw new Error("Project move cutover identity disagrees with this database.");
    }
  }
}
