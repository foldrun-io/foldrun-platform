// A public link to one file a workspace produced.
//
// Everything else in this platform is reached with a credential. A share is
// the deliberate exception: an unguessable URL that anyone — or anything —
// can fetch without one. That exists because some jobs are not finished until
// something outside can *fetch the bytes*, and no amount of API politeness
// substitutes for a URL.
//
// The case that forced it: Google Business Profile will not accept image bytes
// for a post. `media:startUpload` takes the upload and returns a dataRef, and
// then creating the post with that dataRef is refused —
// `media[0].source_url is required` — so a generated header image could only
// ever reach a profile through a URL Google could GET for itself. Uploading
// worked; referencing what we uploaded did not.
//
// The design rules, and why each one:
//
//   - The token is the whole credential, so it carries the entropy of one:
//     24 random bytes, not a slug, a hash of the path, or anything derived
//     from the file. A guessable share is a public file store.
//   - Only content is shareable — `storage/`, `files/`, `outputs/`. An agent
//     that can be talked into sharing a path is then confined to what it
//     produced, and can never hand out `memory/`, an agent's prompt, or a
//     credential. The allowlist is the security boundary, not a convention.
//   - The path is re-validated on every read, not only at creation. The
//     manifest is a file on disk; if it is ever edited by hand or restored
//     from elsewhere, a bad entry must still fail closed.
//   - Shares expire by default. A link nobody remembers making is the one
//     that leaks, so the default is 7 days and forever has to be asked for.
//   - Revocation is a tombstone, never a deletion, so a revoked token can
//     never be re-issued to a different file by chance.
//
// A share is a row (the `shares` table): web pods mint them from the Share
// button and worker pods mint them after every step that writes to
// storage/public/, and a manifest rewritten whole by both was a lost link
// waiting to happen. Without a database it is data/shares.json, as before.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { and, desc, eq, isNull, lt, ne, or } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired, withNamedLock } from "./db.ts";
import { shares as sharesTable } from "./schema.ts";
import { workspaceDir } from "../../foldrun-core/src/store.ts";
import { publicUrl } from "../../foldrun-core/src/webhook.ts";
import { Readable } from "node:stream";
import { openPlain, readPlain } from "../../foldrun-core/src/safe-open.ts";
import { fileStoreEnabled, getFile, isExpiredApiFile, isReservedPath, readRecordBytes, openRecord, recordSize, holdPublicVersion, releasePublicVersion, readPublicVersion, openPublicVersion, publicVersionSize, saveCopyDir, type FileBody } from "../../foldrun-core/src/storage.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";
import { accountNameRetired } from "./retired-names.ts";

/**
 * The folder file a share names, or null: a regular file whose real path is
 * inside the workspace (30 Oct 2026). existsSync/statSync follow links, so a
 * link at outputs/x — or a linked outputs/ — would have published whatever it
 * pointed at; the same containment readWorkspaceFile applies (FOL-83).
 */
function folderFile(tenant: string, workspace: string, norm: string): string | null {
  const root = workspaceDir(tenant, workspace);
  const abs = path.join(root, norm);
  try {
    if (!fs.statSync(abs).isFile()) return null;
    const real = fs.realpathSync(abs);
    const realRoot = fs.realpathSync(root);
    return real.startsWith(realRoot + path.sep) ? abs : null;
  } catch {
    return null;
  }
}

/** The checked descriptor for a folder share. The share was checked by path
 *  (folderFile), a moment or a request ago; a link that stays inside the
 *  workspace is allowed, so this goes to where the path really lands and opens
 *  THAT without following a link, found still inside the workspace. A file
 *  swapped since for a link (or a pipe) to something else is refused — never
 *  served on a public token (SYMRACE). */
function openShared(tenant: string, workspace: string, file: string) {
  return openPlain(fs.realpathSync(file), { root: workspaceDir(tenant, workspace) });
}

/** A `storage/…` path held by the file store rather than as a file in the
 *  workspace folder — which is where uploads, and what runs harvest into
 *  storage, actually live. The path under storage/, or null. */
/** Why a stored file may not be shared (FOL-808): the run that saved it
 *  found one of its secrets in it. Null for any other file. */
export function secretMarkOf(tenant: string, workspace: string, norm: string): string | null {
  if (!norm.startsWith("storage/") || !fileStoreEnabled()) return null;
  // foldrun's own records (a run's held inputs) are not the project's files.
  if (isReservedPath(norm.slice("storage/".length))) return "it is not one of the project's files";
  try {
    return getFile(tenant, workspace, norm.slice("storage/".length))?.secret ?? null;
  } catch {
    // The index could not be read: not known to be clean, so not shared.
    return "it could not be checked for secrets";
  }
}

/** The store's record for a folder file that really lands in storage/. */
function storedTargetOf(tenant: string, workspace: string, file: string) {
  if (!fileStoreEnabled()) return null;
  try {
    const rel = path.relative(fs.realpathSync(workspaceDir(tenant, workspace)), fs.realpathSync(file)).split(path.sep).join("/");
    if (!rel.startsWith("storage/") || isReservedPath(rel.slice("storage/".length))) return null;
    return getFile(tenant, workspace, rel.slice("storage/".length));
  } catch {
    return null;
  }
}

/** secretMarkOf for a folder file, by where it really lands: a link inside
 *  the workspace to a marked storage file is that file. */
function folderMarkOf(tenant: string, workspace: string, file: string): string | null {
  try {
    const rel = path.relative(fs.realpathSync(workspaceDir(tenant, workspace)), fs.realpathSync(file)).split(path.sep).join("/");
    return secretMarkOf(tenant, workspace, rel);
  } catch {
    return "it could not be checked for secrets";
  }
}

function storedPath(tenant: string, workspace: string, norm: string): string | null {
  if (!norm.startsWith("storage/") || !fileStoreEnabled()) return null;
  const rel = norm.slice("storage/".length);
  try {
    return getFile(tenant, workspace, rel) ? rel : null;
  } catch {
    return null;
  }
}

export interface Share {
  token: string;
  tenant: string;
  workspace: string;
  /** Workspace-relative, always POSIX-separated. */
  path: string;
  contentType: string;
  createdAt: string;
  /** ISO timestamp, or null for a link that never expires. */
  expiresAt: string | null;
  createdBy: string | null;
  revokedAt: string | null;
  /** The sha256 of the version a storage/public/ link may serve (FOL-782);
   *  absent on a link a person made, and on one minted before the check. */
  checked?: string | null;
}

const sharesFile = () => path.join(dataRoot(), "shares.json");

/** How long a link lives when the caller does not say. */
export const DEFAULT_TTL_DAYS = 7;

/**
 * What may be shared. Content the workspace produced — never its definitions.
 *
 * `agents/`, `tools/`, `skills/`, `memory/`, `knowledge/` and `state/` are all
 * absent on purpose: those are how the workspace *thinks*, and a public URL to
 * an agent's prompt or a memory file is a data leak wearing a feature's
 * clothes. If sharing one of those is ever genuinely wanted, it should be a
 * separate decision with its own name, not a widened regex here.
 */
const SHAREABLE = /^(storage|files|outputs)\//;

export function assertShareablePath(rel: string): string {
  // A caller's JSON may hold anything: a number here threw a TypeError, a 500
  // (FOL-199). Not a string is not a path.
  if (typeof rel !== "string") throw new Error("path must be a string");
  // Backslashes first: normalising `storage\.` left a `storage/.` that a second
  // pass reads as a different (refused) name, and `a\.\b` was kept with its dot.
  const norm = path.normalize(rel.replaceAll("\\", "/"));
  if (path.isAbsolute(norm) || norm.startsWith("..") || norm.split("/").includes("..")) {
    throw new Error(`illegal path: ${rel}`);
  }
  if (!SHAREABLE.test(norm)) {
    throw new Error(
      `not a shareable path: ${rel} — only storage/, files/ and outputs/ can be given a public link`,
    );
  }
  return norm;
}

const TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".zip": "application/zip",
};

/**
 * Markdown and SVG are deliberately not served as their "real" types. An SVG
 * is a script-bearing document and this origin serves other people's files;
 * text/plain and nosniff at the route keep a shared file from becoming a
 * cross-site scripting surface on our own domain.
 */
export function contentTypeFor(rel: string): string {
  const ext = path.extname(rel).toLowerCase();
  if (ext === ".svg") return "text/plain; charset=utf-8";
  return TYPES[ext] ?? "application/octet-stream";
}

function readAll(): Share[] {
  try {
    const raw = JSON.parse(fs.readFileSync(sharesFile(), "utf8"));
    return Array.isArray(raw) ? (raw as Share[]) : [];
  } catch {
    return []; // absent or unreadable is "no shares", never a crash
  }
}

/** Whole, through a temporary file renamed over (a reader never sees half a manifest), 0600 (it holds the
 *  tokens). Only under withDataLock: the account delete rewrites this file from another process (FOL-574). */
function writeAll(shares: Share[]) {
  writeFileWhole(sharesFile(), JSON.stringify(shares, null, 2));
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const rowToShare = (r: typeof sharesTable.$inferSelect): Share => ({
  token: r.token,
  tenant: r.tenant,
  workspace: r.workspace,
  path: r.path,
  contentType: r.contentType,
  createdAt: r.createdAt.toISOString(),
  expiresAt: iso(r.expiresAt),
  createdBy: r.createdBy,
  revokedAt: iso(r.revokedAt),
  checked: r.checked ?? null,
});
const shareToRow = (s: Share) => ({
  token: s.token,
  tenant: s.tenant,
  workspace: s.workspace,
  path: s.path,
  contentType: s.contentType,
  createdAt: new Date(s.createdAt),
  expiresAt: s.expiresAt ? new Date(s.expiresAt) : null,
  createdBy: s.createdBy,
  revokedAt: s.revokedAt ? new Date(s.revokedAt) : null,
  checked: s.checked ?? null,
});

async function findByToken(token: string): Promise<Share | undefined> {
  if (!databaseEnabled()) return readAll().find((s) => s.token === token);
  const [r] = await ormRequired().select().from(sharesTable).where(eq(sharesTable.token, token));
  return r ? rowToShare(r) : undefined;
}

export interface CreateShareOptions {
  /** Days until the link stops working. `null` means never. */
  ttlDays?: number | null;
  createdBy?: string;
  /** The sha256 of the checked version (FOL-782, storage/public/ only). */
  checked?: string;
}

/** A share refused because the file holds a secret (FOL-808): a 409. */
export class SecretFileError extends Error {
  readonly status = 409;
}

export async function createShare(
  tenant: string,
  workspace: string,
  rel: string,
  opts: CreateShareOptions = {},
): Promise<Share> {
  const norm = assertShareablePath(rel);
  const folder = folderFile(tenant, workspace, norm);
  const onDisk = folder !== null;
  if (!onDisk && !storedPath(tenant, workspace, norm)) {
    throw new Error(`file not found: ${rel}`);
  }
  const marked = secretMarkOf(tenant, workspace, norm) ?? (folder ? folderMarkOf(tenant, workspace, folder) : null);
  if (marked) throw new SecretFileError(`${rel} cannot be shared: ${marked}. Take the secret out and save the file again`);

  const ttl = opts.ttlDays === undefined ? DEFAULT_TTL_DAYS : opts.ttlDays;
  // A date past what a Date holds (or a ttl that is not a number) threw a
  // RangeError from toISOString, a 500 (FOL-199): refused, with the reason.
  if (ttl !== null && (typeof ttl !== "number" || !Number.isFinite(ttl) || !Number.isFinite(new Date(Date.now() + ttl * 86_400_000).getTime()))) {
    throw new Error("ttlDays is a number of days, or null for a link that does not expire");
  }
  const share: Share = {
    token: crypto.randomBytes(24).toString("base64url"),
    tenant,
    workspace,
    path: norm,
    contentType: contentTypeFor(norm),
    createdAt: new Date().toISOString(),
    expiresAt: ttl === null ? null : new Date(Date.now() + ttl * 86_400_000).toISOString(),
    createdBy: opts.createdBy ?? null,
    revokedAt: null,
    ...(opts.checked ? { checked: opts.checked } : {}),
  };

  // Re-sharing the same file mints a new token rather than reusing the old
  // one: the previous link may already be somewhere it cannot be recalled
  // from, and its expiry is its own.
  if (databaseEnabled()) await ormRequired().insert(sharesTable).values(shareToRow(share));
  // Without a database, looked at again under the lock the account delete takes (FOL-574): a link asked for
  // while the account was being deleted finds its file gone and is refused, not left to serve a later
  // account given the same name.
  else
    await withDataLock(() => {
      // A file put back after its account was deleted (an upload that finished late) is not shared either.
      if (accountNameRetired(tenant) || (folderFile(tenant, workspace, norm) === null && !storedPath(tenant, workspace, norm))) throw new Error(`file not found: ${rel}`);
      writeAll([...readAll(), share]);
    });
  return share;
}

export function isLive(share: Share, now = Date.now()): boolean {
  if (share.revokedAt) return false;
  if (share.expiresAt && Date.parse(share.expiresAt) <= now) return false;
  return true;
}

/**
 * A name for a link that is not the link (30 Oct 2026). The token is the
 * credential, so a list shown to someone who may not hold it masks it — and
 * they still need a handle to revoke by. A hash of the token: stable, unique
 * as the token is, and useless for fetching the file.
 */
export function shareId(token: string): string {
  return `sh_${crypto.createHash("sha256").update(token).digest("base64url").slice(0, 22)}`;
}

/** What a list shows in place of a token its reader may not hold: enough to
 *  tell two links apart, nowhere near enough to fetch either. */
export function maskToken(token: string): string {
  return `${token.slice(0, 4)}…`;
}

/** Who reads a list of links: an admin, or the person (or their key) who made
 *  a link, sees its token; everyone else sees that it exists. */
export interface ShareReader {
  admin: boolean;
  /** What createdBy records for this reader — their email; null when unknown. */
  name: string | null;
}

export function readerSeesToken(share: Pick<Share, "createdBy">, reader: ShareReader): boolean {
  if (reader.admin) return true;
  return !!reader.name && !!share.createdBy && share.createdBy.toLowerCase() === reader.name.toLowerCase();
}

/** The token behind an id, among one workspace's links — for a revoke by id. */
export async function tokenForShareId(tenant: string, workspace: string, id: string): Promise<string | null> {
  if (!/^sh_[A-Za-z0-9_-]{22}$/.test(id)) return null;
  return (await listShares(tenant, workspace)).find((s) => shareId(s.token) === id)?.token ?? null;
}

/**
 * Turn a token into bytes on disk, or null. Null covers every reason equally —
 * unknown, expired, revoked, since-deleted, or a manifest entry that no longer
 * passes the path rule — because the caller is an unauthenticated request and
 * telling it *which* is telling it something it has not earned.
 */
export interface ResolvedShare {
  share: Share;
  file: string;
  /** The whole file in memory. Kept for callers that want a Buffer; the
   *  public route uses size() and open() instead. */
  read: () => Promise<Buffer | null>;
  /** Its length, by stat or HEAD — never by reading it (30 Oct 2026). */
  size: () => Promise<number | null>;
  /** The bytes as a stream with their length, so serving a 1 GB file costs a
   *  buffer's worth of memory, not a gigabyte per request (30 Oct 2026). */
  open: () => Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
}

export async function resolveShare(token: string): Promise<ResolvedShare | null> {
  if (!token) return null;
  const share = await findByToken(token);
  if (!share || !isLive(share)) return null;

  let norm: string;
  try {
    norm = assertShareablePath(share.path); // defence in depth: the manifest is just a file
  } catch {
    return null;
  }
  // A file a run saved holding one of its secrets is served by no link,
  // whenever the link was made (FOL-808).
  if (secretMarkOf(share.tenant, share.workspace, norm)) return null;
  // Nor a Files API object past its expiry (core storage.ts), whichever
  // way the link names it (a share's path may start storage/).
  if (isExpiredApiFile(norm.replace(/^storage\//, ""))) return null;
  // A storage/public/ link serves the version the secret check passed and
  // no other (FOL-782): that version's own bytes, kept in the object store
  // by its sha256, which nothing can change under the link. One with no
  // checked version (minted before the check) serves nothing until a check
  // passes its file. Without a file store (one workspace on one machine) the
  // file is read whole, hashed, and those very bytes are served.
  if (share.createdBy === AUTO_BY) {
    const want = share.checked;
    if (!want) return null;
    // Bytes recorded as holding a secret are never served, even by a link a
    // pass did not get to revoke.
    if ((await listShares(share.tenant, share.workspace, { withheld: true })).some((x) => x.createdBy === WITHHELD_BY && x.checked === want)) return null;
    if (fileStoreEnabled()) {
      if ((await publicVersionSize(share.tenant, share.workspace, want)) === null) return null;
      return {
        share,
        file: `${share.workspace}/${norm}`,
        read: () => readPublicVersion(share.tenant, share.workspace, want),
        size: () => publicVersionSize(share.tenant, share.workspace, want),
        open: () => openPublicVersion(share.tenant, share.workspace, want),
      };
    }
    const file = folderFile(share.tenant, share.workspace, norm);
    if (!file) return null;
    const snap = (): Buffer | null => {
      try {
        const bytes = readWhole(share.tenant, share.workspace, file);
        return sha256Cached(file, bytes) === want ? bytes : null;
      } catch {
        return null;
      }
    };
    if (!snap()) return null;
    return {
      share,
      file,
      read: async () => snap(),
      size: async () => snap()?.length ?? null,
      open: async () => {
        const bytes = snap();
        return bytes ? { body: Readable.toWeb(Readable.from([bytes])) as unknown as ReadableStream<Uint8Array>, size: bytes.length } : null;
      },
    };
  }
  // A file the store holds: exactly the version whose mark was checked, by
  // its hash — never the workspace folder's copy, which a run may have
  // rewritten since (FOL-808).
  const stored = storedPath(share.tenant, share.workspace, norm);
  if (stored) {
    const record = (() => {
      try {
        return getFile(share.tenant, share.workspace, stored);
      } catch {
        return null;
      }
    })();
    if (!record || record.secret) return null;
    return {
      share,
      file: `${share.workspace}/${norm}`,
      read: () => readRecordBytes(share.tenant, share.workspace, record),
      size: () => recordSize(share.tenant, share.workspace, record).catch(() => null),
      open: () => openRecord(share.tenant, share.workspace, record).catch(() => null),
    };
  }
  const file = folderFile(share.tenant, share.workspace, norm);
  if (file) {
    // Where the path really lands: a link to a marked storage file is that
    // file, and is served by no link either; one to a stored file serves the
    // store's checked version, never the workspace mirror.
    if (folderMarkOf(share.tenant, share.workspace, file)) return null;
    const target = storedTargetOf(share.tenant, share.workspace, file);
    if (target) {
      return {
        share,
        file: `${share.workspace}/storage/${target.path}`,
        read: () => readRecordBytes(share.tenant, share.workspace, target),
        size: () => recordSize(share.tenant, share.workspace, target).catch(() => null),
        open: () => openRecord(share.tenant, share.workspace, target).catch(() => null),
      };
    }
    const size = async () => { try { const { fd, st } = openShared(share.tenant, share.workspace, file); fs.closeSync(fd); return st.size; } catch { return null; } };
    return {
      share,
      file,
      read: async () => { if (folderMarkOf(share.tenant, share.workspace, file)) return null; try { return readPlain(fs.realpathSync(file), { root: workspaceDir(share.tenant, share.workspace) }); } catch { return null; } },
      size,
      open: async () => {
        // Opened before answering, so a file deleted since resolve is a 404,
        // not a 200 that dies mid-body.
        if (folderMarkOf(share.tenant, share.workspace, file)) return null;
        try {
          const { fd, st } = openShared(share.tenant, share.workspace, file);
          return { body: Readable.toWeb(fs.createReadStream(file, { fd, autoClose: true })) as unknown as ReadableStream<Uint8Array>, size: st.size };
        } catch {
          return null;
        }
      },
    };
  }
  return null;
}

/** The links, newest first. The record of a version withheld for a secret
 *  (FOL-782) is not a link and is left out, unless `withheld` asks for it. */
export async function listShares(tenant: string, workspace?: string, opts: { withheld?: boolean } = {}): Promise<Share[]> {
  const keep = (s: Share) => opts.withheld || s.createdBy !== WITHHELD_BY;
  if (!databaseEnabled()) {
    return readAll()
      .filter((s) => s.tenant === tenant && (!workspace || s.workspace === workspace) && keep(s))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  const where = workspace ? and(eq(sharesTable.tenant, tenant), eq(sharesTable.workspace, workspace)) : eq(sharesTable.tenant, tenant);
  const rows = await ormRequired().select().from(sharesTable).where(where).orderBy(desc(sharesTable.createdAt));
  return rows.map(rowToShare).filter(keep);
}

/** True if this call revoked it; false if it was already revoked or not
 *  theirs. With `workspace`, only a link minted in that workspace — the
 *  route is `/workspaces/<ws>/shares`, and the name in the URL means it. */
export async function revokeShare(tenant: string, token: string, workspace?: string, opts: { keepCopy?: boolean } = {}): Promise<boolean> {
  let gone: Share | null = null;
  if (!databaseEnabled()) {
    gone = await withDataLock(() => {
      const shares = readAll();
      const hit = shares.find((s) => s.token === token && s.tenant === tenant && (!workspace || s.workspace === workspace));
      if (!hit || hit.revokedAt) return null;
      hit.revokedAt = new Date().toISOString();
      writeAll(shares);
      return { ...hit };
    });
  } else {
    const got = await ormRequired()
      .update(sharesTable)
      .set({ revokedAt: new Date() })
      .where(and(eq(sharesTable.token, token), eq(sharesTable.tenant, tenant), isNull(sharesTable.revokedAt), ...(workspace ? [eq(sharesTable.workspace, workspace)] : [])))
      .returning();
    gone = got.length === 1 ? rowToShare(got[0]!) : null;
  }
  // An automatic link's checked copy goes once no live link serves it,
  // decided under the project's publishing lock so a pass about to point a
  // new link at the same copy is not left with nothing (keepCopy: that pass
  // itself, which holds the lock and releases what it no longer uses).
  if (!opts.keepCopy && gone?.createdBy === AUTO_BY && gone.checked) {
    const { tenant: t, workspace: w, checked } = gone;
    await withPublishLock(t, w, () => releaseVersionIfUnused(t, w, checked)).catch(() => {});
  }
  return !!gone;
}

/** Let a published version go once no live automatic link serves it. */
async function releaseVersionIfUnused(tenant: string, workspace: string, sha: string): Promise<void> {
  if (!fileStoreEnabled()) return;
  const still = (await listShares(tenant, workspace)).some((x) => isLive(x) && x.createdBy === AUTO_BY && x.checked === sha);
  if (!still) await releasePublicVersion(tenant, workspace, sha);
}

/**
 * Drop entries that expired long enough ago to be beyond argument. Kept well
 * past expiry so that "why did this link stop working" stays answerable.
 */
export async function pruneShares(olderThanDays = 30): Promise<number> {
  const cutoff = Date.now() - olderThanDays * 86_400_000;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const shares = readAll();
      const keep = shares.filter((s) => {
        if (s.createdBy === WITHHELD_BY) return true; // a version found holding a secret is remembered for good (FOL-782)
        const dead = s.revokedAt ?? s.expiresAt;
        return !dead || Date.parse(dead) > cutoff;
      });
      if (keep.length !== shares.length) writeAll(keep);
      return shares.length - keep.length;
    });
  }
  const at = new Date(cutoff);
  // The file rule, as SQL: dead is revokedAt if set, else expiresAt.
  const gone = await ormRequired()
    .delete(sharesTable)
    .where(and(or(isNull(sharesTable.createdBy), ne(sharesTable.createdBy, WITHHELD_BY)), or(lt(sharesTable.revokedAt, at), and(isNull(sharesTable.revokedAt), lt(sharesTable.expiresAt, at)))))
    .returning({ token: sharesTable.token });
  return gone.length;
}

/** shares.json into rows, once. A token already there is kept. */
export async function importSharesFile(): Promise<number> {
  if (!databaseEnabled() || !fs.existsSync(sharesFile())) return 0;
  const all = readAll();
  let n = 0;
  for (const s of all) {
    const got = await ormRequired().insert(sharesTable).values(shareToRow(s)).onConflictDoNothing().returning({ token: sharesTable.token });
    n += got.length;
  }
  fs.renameSync(sharesFile(), `${sharesFile()}.imported-${new Date().toISOString().slice(0, 10)}`);
  return n;
}

/**
 * A workspace deleted: every live link to it stops (30 Oct 2026). Revoked, not
 * deleted, as revokeShare does — "why did this link stop working" stays
 * answerable until pruneShares. Until then a deleted workspace's links kept
 * serving from the store it left behind, and came back to life for the next
 * workspace given its name.
 */
export async function revokeWorkspaceShares(tenant: string, workspace: string): Promise<number> {
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const shares = readAll();
      const now = new Date().toISOString();
      let n = 0;
      for (const s of shares) {
        if (s.tenant === tenant && s.workspace === workspace && !s.revokedAt) {
          s.revokedAt = now;
          n++;
        }
      }
      if (n) writeAll(shares);
      return n;
    });
  }
  const got = await ormRequired()
    .update(sharesTable)
    .set({ revokedAt: new Date() })
    .where(and(eq(sharesTable.tenant, tenant), eq(sharesTable.workspace, workspace), isNull(sharesTable.revokedAt)))
    .returning({ token: sharesTable.token });
  return got.length;
}

/**
 * A workspace renamed: its links follow it (30 Oct 2026), as its files do —
 * a link already in a Google post or an email keeps working. Live links left
 * under the new name by a workspace that no longer exists are revoked first,
 * so none of them starts serving this workspace's files.
 */
export async function moveWorkspaceShares(tenant: string, from: string, to: string, prepared = false): Promise<number> {
  if (from === to) return 0;
  if (!prepared) await revokeWorkspaceShares(tenant, to);
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const shares = readAll();
      let n = 0;
      for (const s of shares) {
        if (s.tenant === tenant && s.workspace === from) {
          s.workspace = to;
          n++;
        }
      }
      if (n) writeAll(shares);
      return n;
    });
  }
  const got = await ormRequired()
    .update(sharesTable)
    .set({ workspace: to })
    .where(and(eq(sharesTable.tenant, tenant), eq(sharesTable.workspace, from)))
    .returning({ token: sharesTable.token });
  return got.length;
}

/** Every link an account ever minted — with the account. */
export async function deleteShares(tenant: string): Promise<number> {
  // Without a database too (FOL-574): its links left in shares.json would serve a later account given its name.
  if (!databaseEnabled()) {
    return withDataLock(() => {
      // Read strictly: a file that cannot be read is an error here, never "no links" (the delete stops).
      const shares = fs.existsSync(sharesFile()) ? (JSON.parse(fs.readFileSync(sharesFile(), "utf8")) as Share[]) : [];
      const keep = shares.filter((s) => s.tenant !== tenant);
      if (keep.length !== shares.length) writeAll(keep);
      return shares.length - keep.length;
    });
  }
  return (await ormRequired().delete(sharesTable).where(eq(sharesTable.tenant, tenant)).returning({ token: sharesTable.token })).length;
}

/** Anything here is published. The directory name is the whole contract. */
export const PUBLIC_DIR = "storage/public";

/**
 * Where the URLs are written back, deliberately OUTSIDE `storage/public/` so
 * the index of what is public is not itself public.
 */
export const PUBLIC_URLS_FILE = "storage/public-urls.json";

/** Who made a storage/public/ link, and the record of a version withheld. */
const AUTO_BY = "storage/public";
const WITHHELD_BY = "storage/public:withheld";

/** One machine, no file store: a link's file is read and hashed per request.
 *  The hash of bytes already seen is remembered by path, size and content
 *  head, so a busy link does not hash the same file every time. */
const hashCache = new Map<string, { bytes: Buffer; sha: string }>();
let hashCacheBytes = 0;
const HASH_CACHE_MAX = 64 * 1024 * 1024;
function sha256Cached(file: string, bytes: Buffer): string {
  const hit = hashCache.get(file);
  if (hit && hit.bytes.equals(bytes)) return hit.sha;
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  if (hit) {
    hashCache.delete(file);
    hashCacheBytes -= hit.bytes.length;
  }
  if (bytes.length <= 8 * 1024 * 1024) {
    if (hashCacheBytes + bytes.length > HASH_CACHE_MAX) {
      hashCache.clear();
      hashCacheBytes = 0;
    }
    hashCache.set(file, { bytes, sha });
    hashCacheBytes += bytes.length;
  }
  return sha;
}

/** The most a published file may be: the file store's own limit. */
const publishMax = () => Number(process.env.FOLDRUN_STORAGE_MAX_MB ?? 512) * 1024 * 1024;

/** A file of the workspace, read whole through one descriptor opened without
 *  following a link and without blocking on a pipe (openPlain, inside the
 *  workspace): the bytes that are checked are the bytes that are kept. */
function readWhole(tenant: string, workspace: string, abs: string): Buffer {
  const { fd, st } = openPlain(abs, { root: workspaceDir(tenant, workspace) });
  try {
    if (!st.isFile()) throw new Error("not a plain file");
    if (st.size > publishMax()) throw new Error("too large");
    const buf = Buffer.alloc(st.size);
    let at = 0;
    while (at < buf.length) {
      const n = fs.readSync(fd, buf, at, buf.length - at, at);
      if (n <= 0) break;
      at += n;
    }
    return buf.subarray(0, at);
  } finally {
    fs.closeSync(fd);
  }
}

/** From this size a file is checked and kept a piece at a time. */
const PIECEWISE_BYTES = 8 * 1024 * 1024;

type Candidate = { sha: string; body: Buffer | FileBody; done: () => void };

/** The bytes of a file as they are now, to be checked and kept, with their
 *  hash: whole when small (or when the caller can only check whole bytes),
 *  else a copy of our own, made from the one descriptor `readWhole` would
 *  read, so memory does not grow with the file. `done` drops the copy. */
async function takeCandidate(tenant: string, workspace: string, abs: string, inPieces: boolean): Promise<Candidate> {
  const whole = (): Candidate => {
    const bytes = readWhole(tenant, workspace, abs);
    return { sha: crypto.createHash("sha256").update(bytes).digest("hex"), body: bytes, done: () => {} };
  };
  if (!inPieces) return whole();
  // A file that cannot be opened is refused here, as readWhole refuses it.
  const { fd, st } = openPlain(abs, { root: workspaceDir(tenant, workspace) });
  try {
    if (st.size > publishMax()) throw new Error("too large");
    if (st.size < PIECEWISE_BYTES) return whole();
    // No room for a copy says nothing of the file: its links must not go for
    // that. It is read whole then, as is one that never holds still.
    return (await copyCandidate(fd).catch(() => null)) ?? whole();
  } finally {
    fs.closeSync(fd);
  }
}

/** A steady private copy of an open file, hashed on its way; null when it
 *  changed under every try. */
async function copyCandidate(fd: number): Promise<Candidate | null> {
  const dir = saveCopyDir();
  const drop = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* swept later (saveCopyDir): one file's leftover never stops the pass */ }
  };
  const read = (buf: Buffer, at: number) => new Promise<number>((resolve, reject) => fs.read(fd, buf, 0, buf.length, at, (err, got) => (err ? reject(err) : resolve(got))));
  try {
    const file = path.join(dir, "body"), buf = Buffer.allocUnsafe(1024 * 1024);
    for (let tries = 0; tries < 3; tries++) {
      const before = fs.fstatSync(fd);
      if (before.size > publishMax()) throw new Error("too large");
      const hash = crypto.createHash("sha256");
      const out = await fs.promises.open(file, "w", 0o600);
      let at = 0;
      try {
        for (;;) {
          const n = await read(buf, at);
          if (n <= 0 || at + n > publishMax()) break;
          hash.update(buf.subarray(0, n));
          await out.writeFile(buf.subarray(0, n));
          at += n;
        }
      } finally {
        await out.close();
      }
      const after = fs.fstatSync(fd);
      if (at !== after.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) continue;
      const sha = hash.digest("hex");
      return { sha, body: { file, length: at, sha256: sha }, done: drop };
    }
  } catch (err) {
    drop();
    throw err;
  }
  drop();
  return null;
}

/** Record the version a storage/public/ link may serve. */
async function setChecked(token: string, checked: string): Promise<void> {
  if (databaseEnabled()) {
    await ormRequired().update(sharesTable).set({ checked }).where(eq(sharesTable.token, token));
    return;
  }
  await withDataLock(() => {
    const all = readAll();
    const hit = all.find((x) => x.token === token);
    if (hit) {
      hit.checked = checked;
      writeAll(all);
    }
  });
}

/** Remember a version found holding a secret: a revoked record, never a
 *  link, so a later run that does not know that secret cannot publish the
 *  same bytes (FOL-782). */
async function recordWithheld(tenant: string, workspace: string, rel: string, sha: string): Promise<void> {
  const now = new Date().toISOString();
  const rec: Share = {
    token: crypto.randomBytes(24).toString("base64url"),
    tenant,
    workspace,
    path: rel,
    contentType: contentTypeFor(rel),
    createdAt: now,
    expiresAt: null,
    createdBy: WITHHELD_BY,
    revokedAt: now,
    checked: sha,
  };
  if (databaseEnabled()) await ormRequired().insert(sharesTable).values(shareToRow(rec));
  else await withDataLock(() => writeAll([...readAll(), rec]));
}

/**
 * Give every file under `storage/public/` a link, and write the map where the
 * next step can read it.
 *
 * This exists because the agent cannot mint its own. A run's sandbox is denied
 * every private network range on purpose — it may reach the internet, never
 * this platform's API — so an agent that needed a public URL had no way to ask
 * for one, and handing sandboxes an API key to fix that would give every step
 * editor rights over the whole account.
 *
 * So the platform does it, at the one moment it can: after a step's files have
 * been copied back to the host, before the next step's sandbox is filled from
 * them. A step writes an image to `storage/public/`, the step ends, and the
 * step after it reads the URL out of a plain JSON file with no network at all.
 *
 * Auto-shares do not expire. A directory called `public` is a deliberate
 * publish, and an asset URL that dies in a week — inside a live Google post,
 * an email, a client's browser tab — is a silent breakage nobody connects back
 * to this. Revocation stays available and is the intended way to take one
 * down.
 *
 * Checked versions (FOL-782, owner 15 Dec 2026). Each file is first given to
 * `withhold` (the run's secret check). A file that holds a secret gets no
 * link, every live link to it is revoked, and that exact version is
 * remembered so no later run passes it. A file that passes is kept as it is,
 * by its sha256, in the object store, and its link serves that copy only
 * (resolveShare): a later edit reaches the link only once a check passes it.
 * A path that is no longer a plain file (swapped for a link) loses its
 * automatic link. Without a public origin nothing is minted and no manifest
 * is written, but the check, the revocation and the approval still happen.
 */
export async function syncPublicShares(
  tenant: string,
  workspace: string,
  opts: {
    /** Why these bytes must not be public (they hold a secret of the run),
     *  or null. Given the very bytes that would be served. A throw withholds
     *  the file this time (unread is never published) but is not remembered.
     *  Without a check nothing is published. */
    withhold?: (rel: string, bytes: Buffer) => Promise<string | null> | string | null;
  } = {},
): Promise<SyncResult> {
  // One pass at a time for a project, on every worker: a version one pass
  // finds holding a secret is never minted by another that read the links
  // a moment before (the decision and the mint are one step).
  return withPublishLock(tenant, workspace, () => syncPublicSharesNow(tenant, workspace, opts));
}

/** The project's publishing lock: one pass, or one release, at a time, on
 *  every worker (Postgres), or in this process (no database: publishing
 *  runs only in the runner). */
function withPublishLock<T>(tenant: string, workspace: string, fn: () => Promise<T>): Promise<T> {
  const name = `public-shares:${tenant}/${workspace}`;
  return databaseEnabled() ? withNamedLock(name, fn, 10 * 60_000) : inProcessLock(name, fn);
}

type SyncResult = { added: string[]; urls: Record<string, string>; withheld?: { path: string; why: string; revoked: number }[] };
type SyncOpts = {
  withhold?: (rel: string, bytes: Buffer) => Promise<string | null> | string | null;
  /** The same answer for a large file, from a private copy and its sha256. */
  withholdFile?: (rel: string, file: string, sha: string) => Promise<string | null>;
};

const lockTails = new Map<string, Promise<unknown>>();
async function inProcessLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const before = lockTails.get(name) ?? Promise.resolve();
  const run = before.then(fn);
  const tail = run.catch(() => {});
  lockTails.set(name, tail);
  try {
    return await run;
  } finally {
    if (lockTails.get(name) === tail) lockTails.delete(name);
  }
}

async function syncPublicSharesNow(tenant: string, workspace: string, opts: SyncOpts): Promise<SyncResult> {
  const root = workspaceDir(tenant, workspace);
  const dir = path.join(root, PUBLIC_DIR);
  if (!fs.existsSync(dir) || !opts.withhold) return { added: [], urls: {} };
  const origin = !!publicUrl();
  const store = fileStoreEnabled();

  const files: string[] = [];
  const odd: string[] = []; // in the folder, but not a plain file (a link, a pipe)
  const walk = (abs: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, entry.name);
      const rel = path.relative(root, child).replaceAll("\\", "/");
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.push(rel);
      else odd.push(rel); // a link (to a file or a folder), a pipe
    }
  };
  walk(dir);

  const all = await listShares(tenant, workspace, { withheld: true });
  const byPath = new Map<string, Share[]>();
  for (const s of all.filter((x) => isLive(x))) byPath.set(s.path, [...(byPath.get(s.path) ?? []), s]);
  // By content alone: a rename or a copy of withheld bytes stays withheld.
  const withheldBefore = new Set(all.filter((s) => s.createdBy === WITHHELD_BY && s.checked).map((s) => s.checked!));
  const added: string[] = [];
  const urls: Record<string, string> = {};
  const withheld: { path: string; why: string; revoked: number }[] = [];

  const releaseIfUnused = async (sha: string | null | undefined) => {
    if (sha) await releaseVersionIfUnused(tenant, workspace, sha);
  };
  /** Revoke this path's live links — freshly listed, so a link another sync
   *  minted a moment ago is revoked too. */
  const revokedNow = new Set<string>();
  const revokePath = async (rel: string, onlyAuto: boolean) => {
    let n = 0;
    for (const x of (await listShares(tenant, workspace)).filter((y) => isLive(y) && y.path === rel && (!onlyAuto || y.createdBy === AUTO_BY))) {
      if (await revokeShare(tenant, x.token, workspace, { keepCopy: true })) {
        revokedNow.add(x.token);
        n++;
        if (x.createdBy === AUTO_BY) await releaseIfUnused(x.checked);
      }
    }
    return n;
  };

  for (const rel of odd) {
    // The path and everything beneath it (a folder swapped for a link): a
    // person's link would follow it too.
    let n = await revokePath(rel, false);
    for (const below of new Set((await listShares(tenant, workspace)).filter((y) => isLive(y) && y.path.startsWith(`${rel}/`)).map((y) => y.path))) n += await revokePath(below, false);
    if (n) withheld.push({ path: rel, why: "it is no longer a plain file", revoked: n });
  }

  for (const rel of files.sort()) {
    let taken: Candidate;
    try {
      taken = await takeCandidate(tenant, workspace, path.join(root, rel), !!opts.withholdFile);
    } catch (err) {
      const why = err instanceof Error && err.message === "too large" ? "it is too large to check" : "it could not be read";
      // Unchecked bytes: no link serves them, a person's included.
      withheld.push({ path: rel, why, revoked: await revokePath(rel, false) });
      continue;
    }
    try {
      const { sha, body } = taken;
      let why: string | null = withheldBefore.has(sha) ? "an earlier run found a secret in this exact file" : null;
      let found = false;
      if (!why) {
        try {
          why = Buffer.isBuffer(body) ? await opts.withhold(rel, body) : await opts.withholdFile!(rel, body.file, sha);
          found = !!why;
        } catch {
          why = "it could not be checked for secrets"; // withheld now, not remembered
        }
      }
      if (why) {
        // Remembered first, so a sync running beside this one that reads the
        // shares after this point cannot mint for these bytes; then every live
        // link to the path, a person's included, is revoked.
        if (found) {
          await recordWithheld(tenant, workspace, rel, sha);
          withheldBefore.add(sha);
          // The same bytes under another name: their links go too.
          for (const x of (await listShares(tenant, workspace)).filter((y) => isLive(y) && y.createdBy === AUTO_BY && y.checked === sha && y.path !== rel)) {
            if (await revokeShare(tenant, x.token, workspace, { keepCopy: true })) {
              revokedNow.add(x.token);
              withheld.push({ path: x.path, why, revoked: 1 });
            }
          }
          await releaseIfUnused(sha);
        }
        withheld.push({ path: rel, why, revoked: await revokePath(rel, false) });
        continue;
      }
      // Passed: keep this version where nothing can change it, then point the
      // automatic link at it. Kept only when a link serves it (one exists, or
      // there is an origin to mint one).
      // A link revoked earlier in this pass (the same bytes under another
      // name) is not reused.
      let mine = (byPath.get(rel) ?? []).find((x) => x.createdBy === AUTO_BY && !revokedNow.has(x.token));
      if (!mine && !origin) continue;
      if (store) {
        try {
          await holdPublicVersion(tenant, workspace, body, contentTypeFor(rel));
        } catch {
          withheld.push({ path: rel, why: "its checked copy could not be kept", revoked: 0 });
          continue;
        }
      }
      if (mine && mine.checked !== sha) {
        await setChecked(mine.token, sha);
        await releaseIfUnused(mine.checked);
        mine = { ...mine, checked: sha };
      }
      if (!origin) continue;
      if (!mine) {
        // A version another sync found holding a secret since this one listed
        // the shares is not minted.
        if ((await listShares(tenant, workspace, { withheld: true })).some((x) => x.createdBy === WITHHELD_BY && x.checked === sha)) {
          withheld.push({ path: rel, why: "an earlier run found a secret in this exact file", revoked: 0 });
          continue;
        }
        try {
          mine = await createShare(tenant, workspace, rel, { ttlDays: null, createdBy: AUTO_BY, checked: sha });
          added.push(rel);
        } catch {
          await releaseIfUnused(sha);
          continue; // a name the path rule refuses is skipped, never fatal
        }
      }
      urls[rel] = shareUrl(mine.token);
    } finally {
      taken.done();
    }
  }

  if (origin) {
    const manifest = path.join(root, PUBLIC_URLS_FILE);
    const next = JSON.stringify(urls, null, 2) + "\n";
    const before = fs.existsSync(manifest) ? fs.readFileSync(manifest, "utf8") : "";
    if (before !== next) {
      fs.mkdirSync(path.dirname(manifest), { recursive: true });
      fs.writeFileSync(manifest, next);
    }
  }
  return withheld.length ? { added, urls, withheld } : { added, urls };
}

/**
 * The absolute URL for a token. `FOLDRUN_PUBLIC_URL` is the origin the outside
 * world reaches this install on — and if it is unset there is no honest answer,
 * so this throws rather than handing back a localhost URL that will be pasted
 * somewhere and quietly fail for everyone but us.
 */
export function shareUrl(token: string): string {
  const base = publicUrl();
  if (!base) {
    throw new Error(
      "FOLDRUN_PUBLIC_URL is not set — a share link needs the origin this install is reachable at from outside",
    );
  }
  return `${base}/s/${token}`;
}
