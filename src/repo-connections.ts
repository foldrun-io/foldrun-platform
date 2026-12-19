// A team's connections to GitHub and GitLab, for its repositories (FOL-767;
// the ground FOL-56 and FOL-232 build on; foldrun-infra
// docs/sign-in-and-git-plan.md §2, as cloudhost's docs/git-integration.md).
//
// GitHub: the team installs the brand's GitHub App on an account or
// organisation; the row binds that installation's id to the team. One
// installation belongs to one team (a unique index per brand): a second team
// claiming it is refused, never moved. Nothing secret is kept for GitHub:
// tokens are minted from the App's key when a call needs one.
//
// GitLab: the team authorises the brand's GitLab application (scope `api`).
// GitLab's tokens expire and its refresh tokens rotate (each works once), so
// the pair is kept sealed on the row and a refresh happens under that row's
// lock, the new pair written before the lock is let go (cloudhost's lesson):
// two callers at once never both spend the same refresh token.
//
// Rows live in Postgres (repo_connections, repo_deliveries) or, without a
// database, in one file under the data lock. Sealed values are AES-256-GCM
// under the team's own data key where the install has one (so closing the
// team shreds them), else a key derived from the install key; each is bound
// to its team and row.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { installKey } from "../../foldrun-core/src/webhook.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { repoConnections, repoDeliveries, repoPushJobs, gitlabRepoHooks } from "./schema.ts";
import { withDataLock, writeFileWhole } from "./data-lock.ts";
import { tenantKey } from "./tenant-keys.ts";

export type RepoProvider = "github" | "gitlab";
export type RepoBrand = "foldrun" | "cloudagent";

/** What anyone in the team may read about a connection: never a token. */
export interface RepoConnection {
  id: string;
  tenant: string;
  provider: RepoProvider;
  brand: RepoBrand;
  /** github.com, or the GitLab's host. */
  host: string;
  /** GitHub: the installation's id. GitLab: the person's id there. */
  externalId: string;
  /** The account or organisation the App is installed on; the GitLab user's name. */
  account: string | null;
  /** GitHub: User or Organization. GitLab: null. */
  accountType: string | null;
  /** The member who connected it (a user id). */
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** GitHub suspended the installation (its owner did): calls stop until it is lifted. */
  suspendedAt: string | null;
  reconnectNeeded?: boolean;
}

/** GitLab's pair, as kept (sealed) on the row. */
export interface GitlabTokens {
  access: string;
  refresh: string;
  /** Epoch ms the access token stops working. */
  expiresAt: number;
}

interface StoredRow extends RepoConnection {
  sealed: string | null;
}

/** At most this many connections per team: each is one GitHub account or one GitLab sign-in. */
export const MAX_CONNECTIONS = 25;

const ID = /^rc_[A-Za-z0-9_-]{8,40}$/;
const EXTERNAL = /^[0-9]{1,20}$/;
const HOST = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/;
const ACCOUNT = /^[A-Za-z0-9._@\/-]{1,255}$/;

const status = (message: string, code: number) => Object.assign(new Error(message), { status: code });

function checkId(id: string): void {
  if (!ID.test(id)) throw status("no such connection", 404);
}

function cleanAccount(v: string | null | undefined): string | null {
  return v && ACCOUNT.test(v) ? v : null;
}

// ---------- sealing ----------

const SEAL_INFO = "foldrun repo-connections seal v1";

function sealKeyFor(tenant: string, which: "t" | "i"): Buffer {
  if (which === "t") {
    const k = tenantKey(tenant);
    if (!k) throw status("this organization's key is not loaded here yet: try again in a moment", 503);
    return crypto.createHmac("sha256", k).update(SEAL_INFO).digest();
  }
  return crypto.createHmac("sha256", installKey()).update(SEAL_INFO).digest();
}

/** Sealed under the team's key when there is one, else the install's; bound to the team and row. */
export function sealFor(tenant: string, rowId: string, value: unknown): string {
  const which = tenantKey(tenant) ? "t" : "i";
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", sealKeyFor(tenant, which), iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(`${tenant}\u0000${rowId}`));
  const body = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return `${which}1.${[iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".")}`;
}

export function openFor<T>(tenant: string, rowId: string, sealed: string): T {
  const m = /^([ti])1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(sealed);
  if (!m) throw status("a connection's sealed value is damaged: connect it again", 409);
  const [iv, tag, body] = [m[2], m[3], m[4]].map((p) => Buffer.from(p, "base64url"));
  if (iv.length !== 12 || tag.length !== 16) throw status("a connection's sealed value is damaged: connect it again", 409);
  const d = crypto.createDecipheriv("aes-256-gcm", sealKeyFor(tenant, m[1] as "t" | "i"), iv, { authTagLength: 16 });
  d.setAAD(Buffer.from(`${tenant}\u0000${rowId}`));
  d.setAuthTag(tag);
  try {
    return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString("utf8")) as T;
  } catch {
    throw status("a connection's sealed value does not open here: connect it again", 409);
  }
}

// ---------- the file, without a database ----------

interface FileShape {
  connections: Record<string, StoredRow>;
  /** delivery key → epoch ms it was first seen */
  deliveries: Record<string, number>;
}

const file = () => path.join(dataRoot(), ".repo-connections.json");

function readFile(): FileShape {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { connections: {}, deliveries: {} };
    throw err;
  }
  const v = JSON.parse(raw) as FileShape;
  if (!v || typeof v !== "object" || typeof v.connections !== "object" || typeof v.deliveries !== "object") throw new Error(`${file()} is not the repo connections file`);
  return v;
}

const writeFile = (v: FileShape) => writeFileWhole(file(), JSON.stringify(v));

// ---------- rows ----------

type Row = typeof repoConnections.$inferSelect;

function fromRow(r: Row): StoredRow {
  return {
    id: r.id,
    tenant: r.tenant,
    provider: r.provider as RepoProvider,
    brand: r.brand as RepoBrand,
    host: r.host,
    externalId: r.externalId,
    account: r.account ?? null,
    accountType: r.accountType ?? null,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    suspendedAt: r.suspendedAt ? r.suspendedAt.toISOString() : null,
    sealed: r.sealed ?? null,
  };
}

function publicOf(r: StoredRow): RepoConnection {
  const { sealed: _sealed, ...rest } = r;
  return { ...rest, ...(refreshAbandoned(r) ? { reconnectNeeded: true } : {}) };
}

const newId = () => `rc_${crypto.randomBytes(12).toString("base64url")}`;

/** A team's connections, oldest first. */
export async function listRepoConnections(tenant: string): Promise<RepoConnection[]> {
  if (!databaseEnabled()) {
    return Object.values(readFile().connections)
      .filter((r) => r.tenant === tenant)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(publicOf);
  }
  const rows = await ormRequired().select().from(repoConnections).where(eq(repoConnections.tenant, tenant)).orderBy(repoConnections.createdAt);
  return rows.map((r) => publicOf(fromRow(r)));
}

/** One of a team's connections, or null (another team's is null too). */
export async function getRepoConnection(tenant: string, id: string): Promise<RepoConnection | null> {
  if (!ID.test(id)) return null;
  if (!databaseEnabled()) {
    const all = readFile().connections;
    const r = Object.hasOwn(all, id) ? all[id] : null;
    return r && r.tenant === tenant ? publicOf(r) : null;
  }
  const [r] = await ormRequired().select().from(repoConnections).where(and(eq(repoConnections.id, id), eq(repoConnections.tenant, tenant))).limit(1);
  return r ? publicOf(fromRow(r)) : null;
}

/** The team a brand's GitHub installation belongs to, if any. */
export async function findGithubInstallation(brand: RepoBrand, installationId: string): Promise<RepoConnection | null> {
  if (!EXTERNAL.test(installationId)) return null;
  if (!databaseEnabled()) {
    const r = Object.values(readFile().connections).find((c) => c.provider === "github" && c.brand === brand && c.externalId === installationId);
    return r ? publicOf(r) : null;
  }
  const [r] = await ormRequired()
    .select()
    .from(repoConnections)
    .where(and(eq(repoConnections.provider, "github"), eq(repoConnections.brand, brand), eq(repoConnections.externalId, installationId)))
    .limit(1);
  return r ? publicOf(fromRow(r)) : null;
}

const taken = () => status("that GitHub installation is already connected to another organization: it can belong to one organization only", 409);
const full = () => status(`an organization holds at most ${MAX_CONNECTIONS} connections: disconnect one first`, 409);

/**
 * Bind a brand's GitHub installation to a team. The caller has checked, with
 * the person's own GitHub token, that they can see the installation. Again by
 * the same team: the account's name is refreshed, nothing else changes. By
 * another team: 409, never moved.
 */
export async function bindGithubInstallation(o: { tenant: string; brand: RepoBrand; installationId: string; account: string | null; accountType: string | null; createdBy: string }): Promise<{ connection: RepoConnection; created: boolean }> {
  if (!EXTERNAL.test(o.installationId)) throw status("not a GitHub installation id", 400);
  const account = cleanAccount(o.account);
  const accountType = o.accountType === "User" || o.accountType === "Organization" ? o.accountType : null;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const had = Object.values(all.connections).find((c) => c.provider === "github" && c.brand === o.brand && c.externalId === o.installationId);
      if (had && had.tenant !== o.tenant) throw taken();
      const now = new Date().toISOString();
      if (had) {
        Object.assign(had, { account, accountType, updatedAt: now });
        writeFile(all);
        return { connection: publicOf(had), created: false };
      }
      if (Object.values(all.connections).filter((c) => c.tenant === o.tenant).length >= MAX_CONNECTIONS) throw full();
      const row: StoredRow = { id: newId(), tenant: o.tenant, provider: "github", brand: o.brand, host: "github.com", externalId: o.installationId, account, accountType, createdBy: o.createdBy, createdAt: now, updatedAt: now, suspendedAt: null, sealed: null };
      all.connections[row.id] = row;
      writeFile(all);
      return { connection: publicOf(row), created: true };
    });
  }
  return ormRequired().transaction(async (t) => {
    // One count-then-insert per team at a time (a row lock does not serialise inserts: lessons, FOL-683).
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`repo-connections:${o.tenant}`}))`);
    const [had] = await t
      .select()
      .from(repoConnections)
      .where(and(eq(repoConnections.provider, "github"), eq(repoConnections.brand, o.brand), eq(repoConnections.externalId, o.installationId)))
      .limit(1);
    if (had && had.tenant !== o.tenant) throw taken();
    if (had) {
      const [r] = await t.update(repoConnections).set({ account, accountType, updatedAt: new Date() }).where(eq(repoConnections.id, had.id)).returning();
      return { connection: publicOf(fromRow(r)), created: false };
    }
    const [{ n }] = await t.select({ n: sql<number>`count(*)::int` }).from(repoConnections).where(eq(repoConnections.tenant, o.tenant));
    if (n >= MAX_CONNECTIONS) throw full();
    // Another team binding the same installation at this moment holds its own
    // team's lock, not this one: the unique index decides, and the loser is told 409.
    const made = await t
      .insert(repoConnections)
      .values({ id: newId(), tenant: o.tenant, provider: "github", brand: o.brand, host: "github.com", externalId: o.installationId, account, accountType, createdBy: o.createdBy })
      .onConflictDoNothing()
      .returning();
    if (!made.length) throw taken();
    return { connection: publicOf(fromRow(made[0])), created: true };
  });
}

/**
 * Keep a team's GitLab connection: one per GitLab user per team, its tokens
 * replaced when the same person connects again.
 */
export async function saveGitlabConnection(o: { tenant: string; brand: RepoBrand; host: string; userId: string; account: string | null; tokens: GitlabTokens; createdBy: string }): Promise<{ connection: RepoConnection; created: boolean; replaced: GitlabTokens | null }> {
  if (!EXTERNAL.test(o.userId)) throw status("not a GitLab user id", 400);
  if (!HOST.test(o.host)) throw status("not a GitLab host", 400);
  const account = cleanAccount(o.account);
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const had = Object.values(all.connections).find((c) => c.tenant === o.tenant && c.provider === "gitlab" && c.brand === o.brand && c.host === o.host && c.externalId === o.userId);
      const now = new Date().toISOString();
      if (had) {
        const replaced = gitlabTokensOf(had);
        Object.assign(had, { account, updatedAt: now, sealed: sealFor(o.tenant, had.id, o.tokens) });
        writeFile(all);
        return { connection: publicOf(had), created: false, replaced };
      }
      if (Object.values(all.connections).filter((c) => c.tenant === o.tenant).length >= MAX_CONNECTIONS) throw full();
      const id = newId();
      const row: StoredRow = { id, tenant: o.tenant, provider: "gitlab", brand: o.brand, host: o.host, externalId: o.userId, account, accountType: null, createdBy: o.createdBy, createdAt: now, updatedAt: now, suspendedAt: null, sealed: sealFor(o.tenant, id, o.tokens) };
      all.connections[id] = row;
      writeFile(all);
      return { connection: publicOf(row), created: true, replaced: null };
    });
  }
  return ormRequired().transaction(async (t) => {
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`repo-connections:${o.tenant}`}))`);
    const [had] = await t
      .select()
      .from(repoConnections)
      .where(and(eq(repoConnections.tenant, o.tenant), eq(repoConnections.provider, "gitlab"), eq(repoConnections.brand, o.brand), eq(repoConnections.host, o.host), eq(repoConnections.externalId, o.userId)))
      .for("update")
      .limit(1);
    if (had) {
      const replaced = gitlabTokensOf(fromRow(had));
      const [r] = await t.update(repoConnections).set({ account, updatedAt: new Date(), sealed: sealFor(o.tenant, had.id, o.tokens) }).where(eq(repoConnections.id, had.id)).returning();
      return { connection: publicOf(fromRow(r)), created: false, replaced };
    }
    const [{ n }] = await t.select({ n: sql<number>`count(*)::int` }).from(repoConnections).where(eq(repoConnections.tenant, o.tenant));
    if (n >= MAX_CONNECTIONS) throw full();
    const id = newId();
    const [r] = await t
      .insert(repoConnections)
      .values({ id, tenant: o.tenant, provider: "gitlab", brand: o.brand, host: o.host, externalId: o.userId, account, createdBy: o.createdBy, sealed: sealFor(o.tenant, id, o.tokens) })
      .returning();
    return { connection: publicOf(fromRow(r)), created: true, replaced: null };
  });
}

/** Refresh within this long of the end, so a token handed out still has time to be used. */
const REFRESH_MARGIN_MS = 60_000;

// Reserving the pair replaces its sealed value before the provider call. The
// random attempt id is also the condition for completion: a reconnect wins
// over every late reply. No other caller can retrieve the spent pair.
const REFRESH_WAIT_MS = 60_000;
function refreshAbandoned(r: StoredRow): boolean {
  return r.sealed === "reconnect" || (!!r.sealed?.startsWith("refresh:") && Date.now() - Date.parse(r.updatedAt) >= REFRESH_WAIT_MS);
}

async function replacePair(tenant: string, id: string, expected: string, sealed: string): Promise<boolean> {
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const row = all.connections[id];
      if (!row || row.tenant !== tenant || row.sealed !== expected) return false;
      Object.assign(row, { sealed, updatedAt: new Date().toISOString() });
      writeFile(all);
      return true;
    });
  }
  const changed = await ormRequired().update(repoConnections).set({ sealed, updatedAt: new Date() })
    .where(and(eq(repoConnections.id, id), eq(repoConnections.tenant, tenant), eq(repoConnections.sealed, expected)))
    .returning({ id: repoConnections.id });
  return changed.length === 1;
}

export async function gitlabAccessToken(tenant: string, id: string, refresh: (refreshToken: string) => Promise<GitlabTokens>): Promise<string> {
  checkId(id);
  for (;;) {
    let row: StoredRow | undefined;
    if (databaseEnabled()) {
      const [found] = await ormRequired().select().from(repoConnections)
        .where(and(eq(repoConnections.id, id), eq(repoConnections.tenant, tenant))).limit(1);
      if (found) row = fromRow(found);
    } else {
      row = readFile().connections[id];
    }
    if (!row || row.tenant !== tenant || row.provider !== "gitlab" || !row.sealed) throw status("no such GitLab connection", 404);
    if (refreshAbandoned(row)) throw status("Reconnect this GitLab account to continue", 409);
    if (row.sealed.startsWith("refresh:")) {
      await new Promise(resolve => setTimeout(resolve, 250));
      continue;
    }
    const pair = openFor<GitlabTokens>(tenant, id, row.sealed);
    if (pair.expiresAt - Date.now() > REFRESH_MARGIN_MS) return pair.access;
    const attempt = "refresh:" + crypto.randomUUID();
    if (!await replacePair(tenant, id, row.sealed, attempt)) continue;
    let next: GitlabTokens;
    try {
      next = await refresh(pair.refresh);
    } catch (err) {
      const rejected = (err as { code?: string } | null)?.code === "invalid_grant";
      await replacePair(tenant, id, attempt, rejected ? "reconnect" : row.sealed);
      throw err;
    }
    try {
      if (await replacePair(tenant, id, attempt, sealFor(tenant, id, next))) return next.access;
      throw status("GitLab connection changed during refresh", 409);
    } catch (err) {
      await replacePair(tenant, id, attempt, "reconnect");
      throw err;
    }
  }
}

/** The tokens a GitLab connection holds, to revoke them at disconnect. Null when it has none. */
function gitlabTokensOf(r: StoredRow): GitlabTokens | null {
  if (r.provider !== "gitlab" || !r.sealed) return null;
  try {
    return openFor<GitlabTokens>(r.tenant, r.id, r.sealed);
  } catch {
    return null;
  }
}

/** Forget one of a team's connections. Answers what it was (and, for GitLab, its tokens to revoke), or null. */
export async function deleteRepoConnection(tenant: string, id: string): Promise<{ connection: RepoConnection; tokens: GitlabTokens | null } | null> {
  if (!ID.test(id)) return null;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const r = Object.hasOwn(all.connections, id) ? all.connections[id] : null;
      if (!r || r.tenant !== tenant) return null;
      delete all.connections[id];
      writeFile(all);
      return { connection: publicOf(r), tokens: gitlabTokensOf(r) };
    });
  }
  const [r] = await ormRequired().delete(repoConnections).where(and(eq(repoConnections.id, id), eq(repoConnections.tenant, tenant))).returning();
  return r ? { connection: publicOf(fromRow(r)), tokens: gitlabTokensOf(fromRow(r)) } : null;
}

/** GitHub says the installation is gone (its owner uninstalled the App): unbind it. */
export async function removeGithubInstallation(brand: RepoBrand, installationId: string): Promise<RepoConnection | null> {
  if (!EXTERNAL.test(installationId)) return null;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const r = Object.values(all.connections).find((c) => c.provider === "github" && c.brand === brand && c.externalId === installationId);
      if (!r) return null;
      delete all.connections[r.id];
      writeFile(all);
      return publicOf(r);
    });
  }
  const [r] = await ormRequired()
    .delete(repoConnections)
    .where(and(eq(repoConnections.provider, "github"), eq(repoConnections.brand, brand), eq(repoConnections.externalId, installationId)))
    .returning();
  return r ? publicOf(fromRow(r)) : null;
}

/** GitHub suspended (or lifted the suspension of) an installation. */
export async function setGithubInstallationSuspended(brand: RepoBrand, installationId: string, suspended: boolean): Promise<RepoConnection | null> {
  if (!EXTERNAL.test(installationId)) return null;
  const at = suspended ? new Date() : null;
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const r = Object.values(all.connections).find((c) => c.provider === "github" && c.brand === brand && c.externalId === installationId);
      if (!r) return null;
      r.suspendedAt = at ? at.toISOString() : null;
      r.updatedAt = new Date().toISOString();
      writeFile(all);
      return publicOf(r);
    });
  }
  const [r] = await ormRequired()
    .update(repoConnections)
    .set({ suspendedAt: at, updatedAt: new Date() })
    .where(and(eq(repoConnections.provider, "github"), eq(repoConnections.brand, brand), eq(repoConnections.externalId, installationId)))
    .returning();
  return r ? publicOf(fromRow(r)) : null;
}

// ---------- webhook deliveries ----------

/** A delivery is remembered this long: GitHub redelivers within days, never weeks. */
export const DELIVERY_KEEP_MS = 14 * 86_400_000;
const FILE_DELIVERIES = 5_000;

export interface RepoDelivery {
  /** "<provider>:<brand>:<the provider's delivery id>". */
  key: string;
  tenant: string | null;
  connectionId: string | null;
  event: string;
  action: string | null;
  /** owner/name */
  repo: string | null;
  ref: string | null;
  sha: string | null;
}

const clip = (v: string | null | undefined, n: number) => (typeof v === "string" && v ? v.slice(0, n) : null);

/**
 * Note a delivery once. Answers true the first time its key is seen, false
 * for a replay (GitHub's redelivery, or someone sending a captured one
 * again): the caller acts only on true. What it says (event, repo, ref,
 * commit) is kept for the work that will act on pushes (FOL-56).
 */
export async function recordRepoDelivery(d: RepoDelivery): Promise<boolean> {
  if (!/^[a-z]+:[a-z]+:[A-Za-z0-9-]{1,100}$/.test(d.key)) throw status("not a delivery id", 400);
  const row = { key: d.key, tenant: clip(d.tenant, 100), connectionId: clip(d.connectionId, 64), event: clip(d.event, 64) ?? "unknown", action: clip(d.action, 64), repo: clip(d.repo, 255), ref: clip(d.ref, 255), sha: clip(d.sha, 64) };
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      if (Object.hasOwn(all.deliveries, d.key)) return false;
      const cut = Date.now() - DELIVERY_KEEP_MS;
      for (const [k, at] of Object.entries(all.deliveries)) if (at < cut) delete all.deliveries[k];
      const keys = Object.keys(all.deliveries);
      if (keys.length >= FILE_DELIVERIES) for (const k of keys.sort((a, b) => all.deliveries[a] - all.deliveries[b]).slice(0, keys.length - FILE_DELIVERIES + 1)) delete all.deliveries[k];
      all.deliveries[d.key] = Date.now();
      writeFile(all);
      return true;
    });
  }
  const db = ormRequired();
  const made = await db.insert(repoDeliveries).values(row).onConflictDoNothing().returning({ key: repoDeliveries.key });
  // Now and then, the old ones go (one statement, indexed by time).
  if (made.length && Math.random() < 0.02) await db.delete(repoDeliveries).where(lt(repoDeliveries.receivedAt, new Date(Date.now() - DELIVERY_KEEP_MS))).catch(() => undefined);
  return made.length > 0;
}

/** A delivery that was noted but not acted on (its handling failed): forgotten, so a redelivery acts. */
export async function forgetRepoDelivery(key: string): Promise<void> {
  if (!databaseEnabled()) {
    await withDataLock(() => {
      const all = readFile();
      if (!Object.hasOwn(all.deliveries, key)) return;
      delete all.deliveries[key];
      writeFile(all);
    });
    return;
  }
  await ormRequired().delete(repoDeliveries).where(eq(repoDeliveries.key, key));
}

/** A team's latest deliveries, newest first (what FOL-56 will act on; shown nowhere yet). */
export async function recentRepoDeliveries(tenant: string, limit = 20): Promise<(Omit<RepoDelivery, "key"> & { receivedAt: string })[]> {
  if (!databaseEnabled()) return [];
  const rows = await ormRequired().select().from(repoDeliveries).where(eq(repoDeliveries.tenant, tenant)).orderBy(desc(repoDeliveries.receivedAt)).limit(Math.min(100, Math.max(1, limit)));
  return rows.map((r) => ({ tenant: r.tenant, connectionId: r.connectionId, event: r.event, action: r.action, repo: r.repo, ref: r.ref, sha: r.sha, receivedAt: r.receivedAt.toISOString() }));
}

/** A team closed (tenant-delete.ts): its connections and the deliveries noted for it go. */
export async function deleteTenantRepoConnections(tenant: string): Promise<number> {
  if (!databaseEnabled()) {
    return withDataLock(() => {
      const all = readFile();
      const mine = Object.values(all.connections).filter((c) => c.tenant === tenant);
      if (!mine.length) return 0;
      for (const c of mine) delete all.connections[c.id];
      writeFile(all);
      return mine.length;
    });
  }
  const db = ormRequired();
  await db.delete(repoPushJobs).where(eq(repoPushJobs.tenant, tenant));
  await db.delete(gitlabRepoHooks).where(eq(gitlabRepoHooks.tenant, tenant));
  await db.delete(repoDeliveries).where(eq(repoDeliveries.tenant, tenant));
  const gone = await db.delete(repoConnections).where(eq(repoConnections.tenant, tenant)).returning({ id: repoConnections.id });
  return gone.length;
}
