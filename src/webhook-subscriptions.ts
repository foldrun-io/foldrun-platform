// An account's webhook subscriptions (FOL-683): `POST /v1/webhooks`.
//
// A project's `notify:` names one destination for that project. A
// subscription is the account's own: a URL, the events it wants (core
// webhook-events.ts), optionally the workspaces it wants them from, and a
// signing secret foldrun makes — `whsec_<base64 of 32 random bytes>`, the
// Standard Webhooks form every receiver's library takes as it is. The secret
// is shown once, when it is made or rotated, and kept sealed with the
// account's key (core encryptValue), never in the clear.
//
// This file keeps the subscriptions; webhook-deliveries.ts sends to them on
// the same record, attempt, backoff and switch-off path as notify:.
//
// Records, not files: Postgres when the install has one
// (webhook_subscriptions); otherwise one JSON file per account under
// <data>/.webhook-subscriptions/, written whole through a tmp-then-rename.
// The file holds the subscription deliveries too (webhook-deliveries.ts) —
// never the notify: deliveries file, whose older readers would drop keys
// they do not know on their next write.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { encryptValue, decryptValue } from "../../foldrun-core/src/secrets.ts";
import { isWebhookEventFilter, WEBHOOK_EVENT_NAMES, WEBHOOK_EVENT_FILTERS } from "../../foldrun-core/src/webhook-events.ts";
import { guardsUntrustedUrls, platform } from "../../foldrun-core/src/platform.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { webhookSubscriptionDeliveries, webhookSubscriptions } from "./schema.ts";
import { listWorkspaces } from "../../foldrun-core/src/store.ts";
import { projectLockName } from "./session-messages.ts";

export interface Subscription {
  id: string;
  tenant: string;
  url: string;
  events: string[];
  /** null: every workspace. */
  workspaces: string[] | null;
  description: string | null;
  /** The secret's first characters (`whsec_AbCd…`), to tell two apart. */
  secretHint: string;
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

type Envelope = { iv: string; tag: string; data: string; k?: "tenant" };
interface Stored extends Subscription {
  secret: Envelope;
}

/** Subscriptions one account may have. */
export const MAX_SUBSCRIPTIONS = 25;
const MAX_URL = 2048;
const MAX_DESCRIPTION = 200;
const MAX_WORKSPACES = 100;

/** `whs_` + the time in ms (12 hex) + 12 random hex: ids sort in the order made. */
let lastIdMs = 0;
export const newSubscriptionId = () => {
  // Never the same ms twice in one process, so two made at once keep their order.
  lastIdMs = Math.max(Date.now(), lastIdMs + 1);
  return `whs_${lastIdMs.toString(16).padStart(12, "0")}${crypto.randomBytes(6).toString("hex")}`;
};
/** A signing secret in the Standard Webhooks form: `whsec_` + base64 of 32 random bytes. */
export const newSigningSecret = () => `whsec_${crypto.randomBytes(32).toString("base64")}`;
const hintOf = (secret: string) => `${secret.slice(0, 10)}…`;

// ------------------------------------------------------------------ input

export interface SubscriptionInput {
  url?: unknown;
  events?: unknown;
  workspaces?: unknown;
  description?: unknown;
  enabled?: unknown;
}

/**
 * What is wrong with a create (every field it needs) or a patch (only what
 * it names), in words a caller can act on; null when nothing is. The URL's
 * host is checked against the platform's address guard separately
 * (urlProblem), since that may resolve a name.
 */
export function subscriptionProblem(input: unknown, opts: { partial: boolean }): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "send a JSON object with url and events. Add workspaces to limit it to specified projects.";
  const b = input as Record<string, unknown>;
  const known = new Set(["url", "events", "workspaces", "description", "enabled", "rotateSecret"]);
  const unknown = Object.keys(b).filter((k) => !known.has(k));
  if (unknown.length) return `unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`;
  if (!opts.partial || b.url !== undefined) {
    if (typeof b.url !== "string" || !b.url.trim()) return "url is the address to POST each event to";
    if (b.url.length > MAX_URL) return `url is at most ${MAX_URL} characters`;
    let u: URL;
    try {
      u = new URL(b.url);
    } catch {
      return "url is not a URL";
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return "url is http(s)";
    if (u.username || u.password) return "url may not carry a user or password — the signature proves the sender";
  }
  if (!opts.partial || b.events !== undefined) {
    if (!Array.isArray(b.events) || b.events.length === 0) return `events is a list: any of ${WEBHOOK_EVENT_NAMES.filter((e) => e !== "test").join(", ")}, or ${WEBHOOK_EVENT_FILTERS.map((f) => `"${f}"`).join(" or ")}`;
    if (b.events.length > 32) return "events lists at most 32";
    const bad = b.events.filter((e) => typeof e !== "string" || !isWebhookEventFilter(e) || e === "test");
    if (bad.length) return `unknown event${bad.length === 1 ? "" : "s"}: ${bad.map(String).join(", ")} — events are ${WEBHOOK_EVENT_NAMES.filter((e) => e !== "test").join(", ")}, asking, or *`;
  }
  if (b.workspaces !== undefined && b.workspaces !== null) {
    if (!Array.isArray(b.workspaces) || b.workspaces.length === 0) return "send project names in workspaces, or null for every project";
    if (b.workspaces.length > MAX_WORKSPACES) return `a subscription can name at most ${MAX_WORKSPACES} projects`;
    // Workspace names as they are made (kebab-case): one that could never
    // match is refused, not saved to miss every event (Codex review).
    if (b.workspaces.some((w) => typeof w !== "string" || w.length > 200 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(w))) return "use lowercase kebab-case project names";
  }
  if (b.description !== undefined && b.description !== null) {
    if (typeof b.description !== "string" || b.description.length > MAX_DESCRIPTION) return `description is text, at most ${MAX_DESCRIPTION} characters`;
  }
  if (b.enabled !== undefined && typeof b.enabled !== "boolean") return "enabled is true or false";
  if (b.rotateSecret !== undefined && typeof b.rotateSecret !== "boolean") return "rotateSecret is true or false";
  return null;
}

/**
 * May the platform POST here? https on an install that guards the URLs
 * tenants choose (a laptop, or FOLDRUN_EGRESS_ALLOW_PRIVATE, takes http
 * too), and never a private or cluster address — the platform's own guard,
 * the one every delivery goes through again at connect time.
 */
export async function urlProblem(url: string): Promise<string | null> {
  return plainHttpProblem(url) ?? platform.checkUntrustedUrl(url);
}

/** Why this url may not be sent to now for want of https, or null. Checked
 *  when it is saved and again at every send: one saved while an install
 *  allowed plain http stops once it no longer does (Codex review). */
export function plainHttpProblem(url: string): string | null {
  if (guardsUntrustedUrls() && process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE !== "1" && new URL(url).protocol !== "https:") {
    return "url is https: events carry run summaries, and the signature proves the sender, not the path";
  }
  return null;
}

// ------------------------------------------------------------------ files

interface TenantFile {
  subscriptions: Record<string, Stored>;
  /** webhook-deliveries.ts's rows for these subscriptions. */
  deliveries: Record<string, unknown>;
  endpoints: Record<string, unknown>;
}

export const subscriptionsDir = () => path.join(dataRoot(), ".webhook-subscriptions");
const fileOf = (tenant: string) => path.join(subscriptionsDir(), `${tenant.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);

/** A map with no prototype: an id taken from a URL ("__proto__",
 *  "constructor") is then only ever a key that is not there, never a shared
 *  object to read or write through. */
const bare = <T>(o: Record<string, T> | undefined): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, o ?? {});

/** One account's file. Only a missing file is an empty account: a file that
 *  cannot be read or parsed throws, so the next change never writes "empty"
 *  over every subscription it holds (Codex review). */
export function readSubscriptionsFile(tenant: string): TenantFile {
  let text: string;
  try {
    text = fs.readFileSync(fileOf(tenant), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { subscriptions: bare<Stored>(undefined), deliveries: bare(undefined), endpoints: bare(undefined) };
    throw err;
  }
  const f = JSON.parse(text) as Partial<TenantFile>;
  return { subscriptions: bare(f.subscriptions), deliveries: bare(f.deliveries), endpoints: bare(f.endpoints) };
}

function writeFile(tenant: string, f: TenantFile): void {
  fs.mkdirSync(subscriptionsDir(), { recursive: true });
  const tmp = `${fileOf(tenant)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 });
  fs.renameSync(tmp, fileOf(tenant));
}

const locks = new Map<string, Promise<unknown>>();
/** Read, change and write one account's file, one change at a time. */
export function lockedSubscriptionsFile<T>(tenant: string, fn: (f: TenantFile) => T): Promise<T> {
  const run = (locks.get(tenant) ?? Promise.resolve()).then(() => {
    const f = readSubscriptionsFile(tenant);
    const out = fn(f);
    writeFile(tenant, f);
    return out;
  });
  locks.set(tenant, run.catch(() => undefined));
  return run;
}

export function subscriptionFileTenants(): string[] {
  try {
    return fs.readdirSync(subscriptionsDir()).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
  } catch {
    return [];
  }
}

export function removeSubscriptionsFile(tenant: string): void {
  fs.rmSync(fileOf(tenant), { force: true });
}

// ------------------------------------------------------------------ rows

type DbRow = typeof webhookSubscriptions.$inferSelect;
const fromDb = (r: DbRow): Stored => ({
  id: r.id,
  tenant: r.tenant,
  url: r.url,
  events: (r.events as string[]) ?? [],
  workspaces: (r.workspaces as string[] | null) ?? null,
  description: r.description,
  secretHint: r.secretHint,
  enabled: r.enabled,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
  secret: r.secret as Envelope,
});

/** A row as the API shows it: never the secret. */
const shown = ({ secret: _secret, ...s }: Stored): Subscription => s;

async function allStored(tenant: string): Promise<Stored[]> {
  if (!databaseEnabled()) {
    return Object.values(readSubscriptionsFile(tenant).subscriptions).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  const rows = await ormRequired().select().from(webhookSubscriptions).where(eq(webhookSubscriptions.tenant, tenant)).orderBy(asc(webhookSubscriptions.createdAt), asc(webhookSubscriptions.id));
  return rows.map(fromDb);
}

async function oneStored(tenant: string, id: string): Promise<Stored | null> {
  if (!databaseEnabled()) return readSubscriptionsFile(tenant).subscriptions[id] ?? null;
  const [r] = await ormRequired().select().from(webhookSubscriptions).where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, id))).limit(1);
  return r ? fromDb(r) : null;
}

export async function listSubscriptions(tenant: string): Promise<Subscription[]> {
  return (await allStored(tenant)).map(shown);
}

export async function getSubscription(tenant: string, id: string): Promise<Subscription | null> {
  const s = await oneStored(tenant, id);
  return s ? shown(s) : null;
}

/** The subscription and its secret, opened — for an attempt, never for an answer. */
export async function subscriptionWithSecret(tenant: string, id: string): Promise<{ sub: Subscription; secret: string | null } | null> {
  const s = await oneStored(tenant, id);
  return s ? { sub: shown(s), secret: decryptValue(tenant, s.secret) } : null;
}

/** The enabled subscriptions that take an event from this workspace. */
export async function enabledSubscriptions(tenant: string): Promise<Subscription[]> {
  return (await listSubscriptions(tenant)).filter((s) => s.enabled);
}

export class SubscriptionLimit extends Error {}

/** A filter naming a project the account does not have (now, under its lock). */
export class UnknownWorkspaces extends Error {
  status = 400;
}

// ---- a project's name, held while a filter names it (FOL-683)
//
// A create or PATCH naming projects, and a project's rename or delete, are
// one at a time per project: otherwise a write that checked the name before
// the rename moved the filters, and saved after, keeps the old name — heard
// by whatever project is made under it later (Codex review). On Postgres it
// is the project's own lock (session-messages.ts `projectLockName`), which
// the rename and delete already hold across the folder's move: a filter
// write takes it shared, before any row lock, then checks the names. In the
// file store (one process), an in-process lock per project.

const held = new Map<string, Promise<void>>();

async function holdLocally<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const releases: (() => void)[] = [];
  try {
    for (const k of [...new Set(keys)].sort()) {
      while (held.has(k)) await held.get(k);
      let release!: () => void;
      held.set(k, new Promise<void>((r) => (release = r)));
      releases.push(() => {
        held.delete(k);
        release();
      });
    }
    return await fn();
  } finally {
    for (const r of releases.reverse()) r();
  }
}

/**
 * The workspace route's rename and delete, around their subscription steps
 * and the folder's move: in the file store, no filter write naming these
 * projects runs meanwhile. On Postgres the caller already holds each
 * project's lock (renameWorkspaceSessionMessages, deleteWorkspaceSessionMessages).
 */
export function holdingProjectsForSubscriptions<T>(tenant: string, names: string[], fn: () => Promise<T>): Promise<T> {
  if (databaseEnabled()) return fn();
  return holdLocally(names.map((w) => `${tenant}\n${w}`), fn);
}

function refuseMissing(tenant: string, names: readonly string[] | null | undefined): void {
  if (!names?.length) return;
  const have = new Set(listWorkspaces(tenant).map((w) => w.name));
  const missing = names.filter((w) => !have.has(w));
  if (missing.length) throw new UnknownWorkspaces(`no project named ${missing.join(", ")} in this organization`);
}

type Tx = Parameters<Parameters<ReturnType<typeof ormRequired>["transaction"]>[0]>[0];

/** Inside a filter write's transaction, first: each named project's lock, shared, then the names checked. */
async function lockNamesInTx(tx: Tx, tenant: string, names: readonly string[] | null | undefined): Promise<void> {
  // A bounded wait: a rename or delete holds the lock while it needs pooled
  // connections itself, so waiters must give theirs back rather than fill
  // the pool (Codex review). The caller retries.
  if (names?.length) await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
  for (const w of [...new Set(names ?? [])].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${projectLockName(tenant, w)}, 0))`);
  }
  refuseMissing(tenant, names);
}

/** Make one. The secret comes back here and nowhere else. */
export async function createSubscription(
  tenant: string,
  input: { url: string; events: string[]; workspaces?: string[] | null; description?: string | null },
  by: string | null,
): Promise<{ subscription: Subscription; secret: string }> {
  const secret = newSigningSecret();
  const at = new Date();
  const row: Stored = {
    id: newSubscriptionId(),
    tenant,
    url: input.url.trim(),
    events: [...new Set(input.events)],
    workspaces: input.workspaces?.length ? [...new Set(input.workspaces)] : null,
    description: input.description?.trim() || null,
    secretHint: hintOf(secret),
    enabled: true,
    createdBy: by,
    createdAt: at.toISOString(),
    updatedAt: at.toISOString(),
    secret: encryptValue(tenant, secret),
  };
  if (!databaseEnabled()) {
    await holdLocally((row.workspaces ?? []).map((w) => `${tenant}\n${w}`), async () => {
      refuseMissing(tenant, row.workspaces);
      await lockedSubscriptionsFile(tenant, (f) => {
        if (Object.keys(f.subscriptions).length >= MAX_SUBSCRIPTIONS) throw new SubscriptionLimit(`an organization has at most ${MAX_SUBSCRIPTIONS} webhook subscriptions`);
        f.subscriptions[row.id] = row;
      });
    });
  } else {
    // The count and the insert in one transaction under the account's own
    // lock, so two creates at once cannot both pass the limit (row locks
    // would not do: neither sees the other's new row).
    await ormRequired().transaction(async (tx) => {
      await lockNamesInTx(tx, tenant, row.workspaces);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`webhook-subscriptions:${tenant}`}))`);
      const have = await tx.select({ id: webhookSubscriptions.id }).from(webhookSubscriptions).where(eq(webhookSubscriptions.tenant, tenant));
      if (have.length >= MAX_SUBSCRIPTIONS) throw new SubscriptionLimit(`an organization has at most ${MAX_SUBSCRIPTIONS} webhook subscriptions`);
      await tx.insert(webhookSubscriptions).values({ ...row, createdAt: at, updatedAt: at });
    });
  }
  return { subscription: shown(row), secret };
}

/** Change what a patch names; `rotateSecret` makes a new secret and returns it once. */
export async function updateSubscription(
  tenant: string,
  id: string,
  patch: { url?: string; events?: string[]; workspaces?: string[] | null; description?: string | null; enabled?: boolean; rotateSecret?: boolean },
): Promise<{ subscription: Subscription; secret?: string } | null> {
  const secret = patch.rotateSecret ? newSigningSecret() : undefined;
  const at = new Date();
  const change: Partial<Omit<Stored, "createdAt">> = {
    ...(patch.url !== undefined ? { url: patch.url.trim() } : {}),
    ...(patch.events !== undefined ? { events: [...new Set(patch.events)] } : {}),
    ...(patch.workspaces !== undefined ? { workspaces: patch.workspaces?.length ? [...new Set(patch.workspaces)] : null } : {}),
    ...(patch.description !== undefined ? { description: patch.description?.trim() || null } : {}),
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(secret ? { secret: encryptValue(tenant, secret), secretHint: hintOf(secret) } : {}),
    updatedAt: at.toISOString(),
  };
  let after: Stored | null = null;
  // Turning one on with its projects as they are: those names are held and
  // checked too, so a subscription switched off because its one project was
  // deleted is not switched back on to hear a later project of the name.
  const enabling = patch.enabled === true && patch.workspaces === undefined;
  const current = enabling ? ((await oneStored(tenant, id))?.workspaces ?? null) : null;
  const names = change.workspaces ?? current;
  const unchanged = (now: string[] | null | undefined) => !enabling || JSON.stringify(now ?? null) === JSON.stringify(current);
  const moved = () => new Error("this subscription's projects changed meanwhile (a project renamed or deleted) — try again");
  if (!databaseEnabled()) {
    after = await holdLocally((names ?? []).map((w) => `${tenant}\n${w}`), async () => {
      refuseMissing(tenant, names);
      return lockedSubscriptionsFile(tenant, (f) => {
        const s = f.subscriptions[id];
        if (!s) return null;
        if (!unchanged(s.workspaces)) throw moved();
        Object.assign(s, change);
        return { ...s };
      });
    });
  } else {
    const { updatedAt: _u, ...cols } = change;
    after = await ormRequired().transaction(async (tx) => {
      await lockNamesInTx(tx, tenant, names);
      if (enabling) {
        const [now] = await tx.select({ workspaces: webhookSubscriptions.workspaces }).from(webhookSubscriptions).where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, id))).for("update");
        if (now && !unchanged(now.workspaces as string[] | null)) throw moved();
      }
      const [r] = await tx
        .update(webhookSubscriptions)
        .set({ ...cols, updatedAt: at })
        .where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, id)))
        .returning();
      return r ? fromDb(r) : null;
    });
  }
  if (!after) return null;
  return { subscription: shown(after), ...(secret ? { secret } : {}) };
}

/** Does this subscription take events from this workspace? */
/** What a retarget changed, to put back exactly that and nothing else. */
export type RetargetUndo = {
  subs: { id: string; url: string; workspaces: string[] | null; enabled: boolean; set: { workspaces: string[] | null; enabled: boolean } }[];
  deliveries: string[];
};

/**
 * A project renamed (`to`) or deleted (`to` null): the filters that name it
 * follow. Renamed, the new name takes the old one's place, and its
 * deliveries follow it (a waiting retry, a redelivery, all checked against
 * the scope as it is then); deleted, the name goes — and a subscription left
 * naming no project is turned off rather than widened to every project, nor
 * left to match a project made later under the old name (Codex review).
 * Each list is read and written in one step (the file lock, or the rows
 * locked FOR UPDATE): a PATCH meanwhile is never undone by a stale copy.
 * Returns what changed, for `restoreSubscriptionWorkspaces`.
 */
export async function retargetSubscriptionWorkspaces(tenant: string, from: string, to: string | null): Promise<RetargetUndo> {
  const retarget = (workspaces: string[]): { workspaces: string[] } | { enabled: false } => {
    const rest = workspaces.filter((w) => w !== from);
    const next = to ? [...new Set([...rest, to])] : rest;
    return next.length ? { workspaces: next } : { enabled: false };
  };
  const undo: RetargetUndo = { subs: [], deliveries: [] };
  const at = new Date();
  if (!databaseEnabled()) {
    return lockedSubscriptionsFile(tenant, (f) => {
      for (const s of Object.values(f.subscriptions)) {
        if (!s.workspaces?.includes(from)) continue;
        const before = { workspaces: [...s.workspaces], enabled: s.enabled };
        Object.assign(s, retarget(s.workspaces), { updatedAt: at.toISOString() });
        undo.subs.push({ id: s.id, url: s.url, ...before, set: { workspaces: s.workspaces ?? null, enabled: s.enabled } });
      }
      if (to) {
        for (const [id, r] of Object.entries(f.deliveries) as [string, { workspace?: string }][]) {
          if (r.workspace !== from) continue;
          r.workspace = to;
          undo.deliveries.push(id);
        }
      }
      return undo;
    });
  }
  return ormRequired().transaction(async (tx) => {
    const rows = await tx
      .select({ id: webhookSubscriptions.id, url: webhookSubscriptions.url, workspaces: webhookSubscriptions.workspaces, enabled: webhookSubscriptions.enabled })
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.tenant, tenant))
      .for("update");
    for (const r of rows) {
      const list = (r.workspaces as string[] | null) ?? null;
      if (!list?.includes(from)) continue;
      const change = retarget(list);
      undo.subs.push({
        id: r.id,
        url: r.url,
        workspaces: [...list],
        enabled: r.enabled,
        set: { workspaces: "workspaces" in change ? change.workspaces : list, enabled: "enabled" in change ? false : r.enabled },
      });
      await tx
        .update(webhookSubscriptions)
        .set({ ...change, updatedAt: at })
        .where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, r.id)));
    }
    if (to) {
      const moved = await tx
        .update(webhookSubscriptionDeliveries)
        .set({ workspace: to })
        .where(and(eq(webhookSubscriptionDeliveries.tenant, tenant), eq(webhookSubscriptionDeliveries.workspace, from)))
        .returning({ id: webhookSubscriptionDeliveries.id });
      undo.deliveries = moved.map((m) => m.id);
    }
    return undo;
  });
}

/** Put back what one retarget changed (a rename or delete that failed
 *  after it): those subscriptions' lists and switches, those deliveries'
 *  project — nothing another subscription or a later PATCH holds. */
/** Still as the retarget left it (same receiver, list and switch): a
 *  subscription a person changed since is theirs, never put back over. */
function untouched(s: { url: string; workspaces?: string[] | null; enabled: boolean }, u: RetargetUndo["subs"][number]): boolean {
  return s.url === u.url && s.enabled === u.set.enabled && JSON.stringify(s.workspaces ?? null) === JSON.stringify(u.set.workspaces);
}

export async function restoreSubscriptionWorkspaces(tenant: string, from: string, undo: RetargetUndo): Promise<void> {
  const at = new Date();
  if (!databaseEnabled()) {
    await lockedSubscriptionsFile(tenant, (f) => {
      for (const u of undo.subs) {
        const s = f.subscriptions[u.id];
        if (s && untouched(s, u)) Object.assign(s, { workspaces: u.workspaces, enabled: u.enabled, updatedAt: at.toISOString() });
      }
      for (const id of undo.deliveries) {
        const r = f.deliveries[id] as { workspace?: string } | undefined;
        if (r) r.workspace = from;
      }
    });
    return;
  }
  await ormRequired().transaction(async (tx) => {
    for (const u of undo.subs) {
      const [s] = await tx
        .select({ url: webhookSubscriptions.url, workspaces: webhookSubscriptions.workspaces, enabled: webhookSubscriptions.enabled })
        .from(webhookSubscriptions)
        .where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, u.id)))
        .for("update");
      if (!s || !untouched({ url: s.url, workspaces: (s.workspaces as string[] | null) ?? null, enabled: s.enabled }, u)) continue;
      await tx
        .update(webhookSubscriptions)
        .set({ workspaces: u.workspaces, enabled: u.enabled, updatedAt: at })
        .where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, u.id)));
    }
    // In slices: a busy project's ids in one IN would pass Postgres's bind limit (Codex review).
    for (let i = 0; i < undo.deliveries.length; i += 5000) {
      await tx
        .update(webhookSubscriptionDeliveries)
        .set({ workspace: from })
        .where(and(eq(webhookSubscriptionDeliveries.tenant, tenant), inArray(webhookSubscriptionDeliveries.id, undo.deliveries.slice(i, i + 5000))));
    }
  });
}

export function coversWorkspace(s: Pick<Subscription, "workspaces">, workspace: string): boolean {
  return s.workspaces === null || s.workspaces.includes(workspace);
}
