import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, inArray, lt, lte, ne, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";
import { databaseEnabled, ormRequired, type Db } from "./db.ts";
import { projectMoves } from "./schema.ts";

export type MoveStatus = "requested" | "awaiting_name_confirmation" | "accepted" | "declined" | "cancelled" | "expired" | "moving" | "moved" | "failed";
export type MoveDirection = "incoming" | "outgoing";
export type MoveDestination = { organizationId: string } | { ownerEmail: string };
export type MoveAction = "accept" | "decline" | "cancel" | "propose_name" | "confirm_name";
export type MoveNotice = { action: "requested" | "offer" | "ambiguous" | "moved" | "failed" | MoveAction; email?: string; actor: string; event: number; at: number; retryAt?: number };
export type MoveChecklistItem = "secrets" | "schedules" | "notifications" | "connections";
export interface MoveExecution {
  phase: "reserved" | "copying" | "verified" | "cleanup" | "done";
  startedAt: number;
  reviewBasis?: string;
  roster?: string[][];
  retryAt?: number;
  manifest?: {
    rows: Record<string, string>;
    objects: { kind: "manifest" | "blob" | "storage" | "snapshot"; ref: string; sha: string; size: number }[];
    copied: number;
    createdStorage?: string[];
    skills?: { ids: Record<string, string>; links: { from: string; to: string }[] };
    avatar?: { ext: string; b64: string; at: number };
  };
  checklist?: MoveChecklistItem[];
  skillMapping?: { from: string; to: string }[];
  failure?: "source_changed" | "target_changed" | "checksum" | "unsupported" | "unavailable";
  committedAt?: number;
}
export interface MoveOffer {
  id: string;
  source: string;
  project: string;
  sourceActor: string;
  sourceStay: string | null;
  sourceInstance: string;
  to?: MoveDestination;
  target?: string;
  targetProject?: string;
  status: MoveStatus;
  expiresAt: string;
  revision: number;
  /** Decision generation, independent of mail and destination lookup bookkeeping. */
  consentRevision?: number;
  proposedBy?: string;
  proposedStay?: string | null;
  proposedReview?: string;
  confirmedReview?: string;
  confirmedBy?: string;
  confirmedStay?: string | null;
  acceptedBy?: string;
  acceptedAt?: string;
  acceptedStay?: string | null;
  acceptedReview?: string;
  execution?: MoveExecution;
  notices: MoveNotice[];
  sendFingerprint: string;
  decisions: Record<string, { fingerprint: string; status: MoveStatus }>;
}

const undecided = ["requested", "awaiting_name_confirmation"];
const active = [...undecided, "accepted", "moving"];
export const moveStatus = (move: MoveOffer, now = Date.now()): MoveStatus =>
  undecided.includes(move.status) && Date.parse(move.expiresAt) <= now ? "expired" : move.status;

const file = () => path.join(dataRoot(), ".project-moves.json");
function readFile(): MoveOffer[] {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}
const write = (offers: MoveOffer[]) => writeFileWhole(file(), JSON.stringify(offers));
const record = (move: MoveOffer) => ({
  id: move.id, source: move.source, project: move.project, target: move.target ?? null, status: move.status,
  reservedName: move.execution ? move.targetProject ?? move.project : null,
  revision: move.revision, expiresAt: new Date(move.expiresAt), pending: !!move.to || move.notices.length > 0, detail: move,
});
const unpack = (row: typeof projectMoves.$inferSelect): MoveOffer => ({ ...(row.detail as MoveOffer), status: row.status as MoveStatus, revision: row.revision });

export async function readMove(id: string, on?: Db, lock = false): Promise<MoveOffer | undefined> {
  if (!databaseEnabled()) return readFile().find((m) => m.id === id);
  const query = (on ?? ormRequired()).select().from(projectMoves).where(eq(projectMoves.id, id));
  const [row] = lock ? await query.for("update") : await query;
  return row && unpack(row);
}

export async function listMoves(tenant: string, direction: MoveDirection, cursor?: string, project?: string): Promise<MoveOffer[]> {
  const size = 31;
  if (!databaseEnabled()) {
    return readFile().filter((m) => (direction === "incoming" ? m.target : m.source) === tenant
      && (!project || m.project === project) && (!cursor || m.id < cursor))
      .sort((a, b) => a.id < b.id ? 1 : -1).slice(0, size);
  }
  return (await ormRequired().select().from(projectMoves).where(and(
    eq(direction === "incoming" ? projectMoves.target : projectMoves.source, tenant),
    cursor ? lt(projectMoves.id, cursor) : undefined,
    project ? eq(projectMoves.project, project) : undefined,
  )).orderBy(desc(projectMoves.id)).limit(size)).map(unpack);
}

export async function createMove(move: MoveOffer, on?: Db): Promise<MoveOffer | undefined> {
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const offers = readFile();
      const prior = offers.find((m) => m.id === move.id);
      if (prior) return prior;
      if (offers.some((m) => m.source === move.source && m.project === move.project && active.includes(moveStatus(m)))) return;
      write([...offers, move]);
      return move;
    });
  }
  const insert = async (tx: Db) => {
    const prior = await readMove(move.id, tx);
    if (prior) return prior;
    await tx.update(projectMoves).set({ status: "expired", revision: sql`${projectMoves.revision} + 1` }).where(and(
      eq(projectMoves.source, move.source), eq(projectMoves.project, move.project),
      lte(projectMoves.expiresAt, sql`now()`), inArray(projectMoves.status, undecided),
    ));
    const [won] = await tx.insert(projectMoves).values(record(move)).onConflictDoNothing().returning();
    return won ? unpack(won) : readMove(move.id, tx);
  };
  return on ? insert(on) : ormRequired().transaction(insert);
}

export async function saveMove(move: MoveOffer, patch: Partial<MoveOffer>, on?: Db): Promise<MoveOffer | undefined> {
  const next = { ...move, ...patch, revision: move.revision + 1 };
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const offers = readFile();
      const i = offers.findIndex((m) => m.id === move.id && m.revision === move.revision);
      if (i < 0) return;
      offers[i] = next;
      write(offers);
      return next;
    });
  }
  const [row] = await (on ?? ormRequired()).update(projectMoves).set(record(next)).where(and(
    eq(projectMoves.id, move.id), eq(projectMoves.revision, move.revision),
  )).returning();
  return row && unpack(row);
}

export async function pendingMoves(limit = 30, executionOnly = false): Promise<MoveOffer[]> {
  const now = Date.now();
  if (!databaseEnabled()) return readFile().filter((m) => (!executionOnly || m.execution) && (m.to || (m.notices.length && (m.notices[0].retryAt ?? 0) <= now))).slice(0, limit);
  return (await ormRequired().select().from(projectMoves).where(and(eq(projectMoves.pending, true), executionOnly ? sql`${projectMoves.detail} ? 'execution'` : undefined, sql`(
    ${projectMoves.detail} ? 'to' OR COALESCE((${projectMoves.detail}->'notices'->0->>'retryAt')::bigint, 0) <= ${now}
  )`)).orderBy(projectMoves.expiresAt).limit(limit)).map(unpack);
}

export async function projectMoveForSettings(tenant: string, project: string) {
  if (!databaseEnabled()) {
    return readFile().filter((m) => m.source === tenant && m.project === project && m.status !== "moved")
      .sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt))[0];
  }
  const [row] = await ormRequired().select().from(projectMoves)
    .where(and(eq(projectMoves.source, tenant), eq(projectMoves.project, project), ne(projectMoves.status, "moved")))
    .orderBy(desc(projectMoves.expiresAt)).limit(1);
  return row && unpack(row);
}
