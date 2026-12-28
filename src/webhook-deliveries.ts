// Outbound webhooks that arrive, or say why they did not.
//
// A notify: webhook used to be one POST with a timeout. A receiver that was
// redeploying the minute a run failed never heard about it, and nothing
// anywhere said so — the failure the notification existed to report was
// lost by the notification. Now every send is a DELIVERY:
//
//   · recorded before it is attempted, with an id (X-Foldrun-Delivery) that
//     stays the same across every attempt and redelivery, so a receiver
//     dedupes on it;
//   · attempted at once, then again from the worker's scheduler tick at 1m,
//     5m, 30m, 2h and 6h (core's WEBHOOK_BACKOFF_MS), and given up after the
//     sixth — still in the log, one press from a redelivery;
//   · every attempt written down: the status code, how long it took, the
//     first 500 characters of the answer, the error.
//
// An endpoint that has failed every attempt for FOLDRUN_WEBHOOK_DISABLE_DAYS
// (3) days running is switched off — by the next delivery to give up, never
// by a first attempt or a retry with more to come — and the account's owner
// is emailed once:
// six attempts an event into a URL that has been gone for a week is noise in
// the log and load on somebody else's server. A test or a redelivery that is
// accepted switches it back on; so does changing the URL.
//
//   await deliverWebhook(tenant, ws, { event, body, retry: true });  // core's hook
//   await sweepWebhookDeliveries();                                    // each tick
//   await listDeliveries(tenant, ws, { status, event, limit, offset });
//   await redeliver(tenant, ws, id);
//
// An account's webhook subscriptions (FOL-683, webhook-subscriptions.ts) go
// down the same path: publishSubscriptionEvent records one delivery per
// subscription that takes the event, attempts it now, and the same sweep
// retries it on the same backoff; the same switch-off watches its URL (kept
// under `@sub/<id>` beside the workspaces' endpoints), and a test send or a
// redelivery switches it back on.
//
//   await publishSubscriptionEvent(tenant, ws, { event, body });   // core's publishEvent
//   await testSubscription(tenant, id);
//   await listSubscriptionDeliveries(tenant, id, { status, event, limit, offset });
//   await redeliverSubscription(tenant, id, deliveryId);
//
// Records, not files: Postgres when the install has one (webhook_deliveries,
// webhook_endpoints; webhook_subscription_deliveries for subscriptions, a
// table of its own so a release from before them never retries one through
// a notify: url); otherwise one JSON file per account under
// <data>/.webhook-deliveries/ (and .webhook-subscriptions/), written whole
// through a tmp-then-rename.

import { tellByText } from "./sms.ts";
import { faNum, oneLine } from "../../foldrun-core/src/mail-layout.ts";
import { memberFileContents } from "./data-lock.ts";
import { teamBrand, brandedMail, brandFacts, cloudagentPublicUrl, mailFaceOf, BRAND_NAMES, type Brand } from "./team-brand.ts";
import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import { workspaceDir } from "../../foldrun-core/src/store.ts";
import { projectLockName } from "./session-messages.ts";
import { holdingProjectsForSubscriptions } from "./webhook-subscriptions.ts";
import path from "node:path";
import { and, count, desc, eq, inArray, lt, lte, notInArray, sql } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { moveSetupAllowsOutbound } from "./project-move-setup.ts";
import { attemptSubscriptionWebhook, attemptWebhook, newDeliveryId, nextAttemptAt, notifyConfig, platformMail, webhookTarget, type WebhookAttempt } from "../../foldrun-core/src/notify.ts";
import { webhookEventMatches } from "../../foldrun-core/src/webhook-events.ts";
import type { WebhookDeliveryOutcome } from "../../foldrun-core/src/platform.ts";
import { sendMail } from "../../foldrun-core/src/mail.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { webhookDeliveries, webhookEndpoints, webhookSubscriptionDeliveries, webhookSubscriptions } from "./schema.ts";
import {
  coversWorkspace,
  enabledSubscriptions,
  plainHttpProblem,
  getSubscription,
  lockedSubscriptionsFile,
  readSubscriptionsFile,
  removeSubscriptionsFile,
  subscriptionFileTenants,
  subscriptionWithSecret,
  type Subscription,
} from "./webhook-subscriptions.ts";
import { settingText } from "./settings.ts";

export type DeliveryStatus = "pending" | "delivered" | "failed" | "skipped";

export interface DeliveryRow {
  id: string;
  tenant: string;
  /** The workspace the event came from; '' for a subscription's test send. */
  workspace: string;
  /** The account subscription it is for (FOL-683); absent: the workspace's notify:. */
  subscription?: string;
  event: string;
  status: DeliveryStatus;
  body: string;
  destination: string | null;
  attempts: number;
  attemptLog: WebhookAttempt[];
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EndpointRow {
  urlHash: string;
  failingSince: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  disabledAt: string | null;
  disabledReason: string | null;
}

/** How long an attempt may hold a delivery before another tick may take it:
 *  past the attempt's own timeout (core notify.ts, FOLDRUN_WEBHOOK_TIMEOUT_MS,
 *  8s by default), so a slow receiver is not hit twice. */
const claimMs = () => Math.max(2 * 60_000, 2 * (Number(process.env.FOLDRUN_WEBHOOK_TIMEOUT_MS) || 8000));
/** Attempts kept on a row: the six of the schedule and a few redeliveries. */
const LOG_CAP = 12;
export const disableAfterDays = () => {
  const n = Number(settingText("FOLDRUN_WEBHOOK_DISABLE_DAYS"));
  return Number.isFinite(n) && n > 0 ? n : 3;
};
const keepDays = () => Number(process.env.FOLDRUN_WEBHOOK_LOG_DAYS) || 30;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/** The key an endpoint's state is kept under: a hash of its url as written. */
export const urlHash = (raw: string) => crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);

// ------------------------------------------------------------------ files

interface TenantFile {
  deliveries: Record<string, DeliveryRow>;
  endpoints: Record<string, EndpointRow>;
}

const dir = () => path.join(dataRoot(), ".webhook-deliveries");
const fileOf = (tenant: string) => path.join(dir(), `${tenant.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);

function readFile(tenant: string): TenantFile {
  try {
    const f = JSON.parse(fs.readFileSync(fileOf(tenant), "utf8")) as Partial<TenantFile>;
    return { deliveries: f.deliveries ?? {}, endpoints: f.endpoints ?? {} };
  } catch {
    return { deliveries: {}, endpoints: {} };
  }
}

function writeFile(tenant: string, f: TenantFile): void {
  fs.mkdirSync(dir(), { recursive: true });
  const tmp = `${fileOf(tenant)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 });
  fs.renameSync(tmp, fileOf(tenant));
}

const locks = new Map<string, Promise<unknown>>();
function locked<T>(tenant: string, fn: (f: TenantFile) => T): Promise<T> {
  const run = (locks.get(tenant) ?? Promise.resolve()).then(() => {
    const f = readFile(tenant);
    const out = fn(f);
    writeFile(tenant, f);
    return out;
  });
  locks.set(tenant, run.catch(() => undefined));
  return run;
}

function fileTenants(): string[] {
  try {
    return fs.readdirSync(dir()).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5));
  } catch {
    return [];
  }
}

/** The file a delivery lives in: the notify: deliveries file, or (`sub`)
 *  the account's subscriptions file. */
function lockedStore<T>(tenant: string, sub: boolean, fn: (f: TenantFile) => T): Promise<T> {
  if (!sub) return locked(tenant, fn);
  return lockedSubscriptionsFile(tenant, (f) => fn(f as unknown as TenantFile));
}
const readStore = (tenant: string, sub: boolean): TenantFile => (sub ? (readSubscriptionsFile(tenant) as unknown as TenantFile) : readFile(tenant));
const storeTenants = (sub: boolean) => (sub ? subscriptionFileTenants() : fileTenants());

/** The table a delivery lives in. The two have the same columns (the
 *  subscriptions' one adds `subscription`), so every query but the insert
 *  is written once against either. */
const tbl = (sub: boolean) => (sub ? webhookSubscriptionDeliveries : webhookDeliveries) as unknown as typeof webhookDeliveries;

// ---------------------------------------------------------------- the rows

type DbRow = typeof webhookDeliveries.$inferSelect & { subscription?: string };
const fromDb = (r: DbRow): DeliveryRow => ({
  id: r.id,
  tenant: r.tenant,
  workspace: r.workspace,
  ...(r.subscription ? { subscription: r.subscription } : {}),
  event: r.event,
  status: r.status as DeliveryStatus,
  body: r.body,
  destination: r.destination,
  attempts: r.attempts,
  attemptLog: ((r.attemptLog as WebhookAttempt[]) ?? []).slice(-LOG_CAP),
  lastStatusCode: r.lastStatusCode,
  lastError: r.lastError,
  nextAttemptAt: iso(r.nextAttemptAt),
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

/** Record a new delivery. False when it is a subscription's and the
 *  subscription is gone: one deleted while this event was on its way gets
 *  no orphan row (Codex review). */
async function insertDelivery(row: DeliveryRow): Promise<boolean> {
  // A subscription's delivery from a project is recorded only while that
  // project is there, under its lock: a project's delete purges its rows and
  // removes its folder holding it, so no row lands after the purge to be
  // heard by a later project of the name (FOL-683, Codex review). "" is an
  // account-wide notice or a test.
  const project = row.subscription && row.workspace ? row.workspace : null;
  const projectThere = () => !project || fs.existsSync(workspaceDir(row.tenant, project));
  if (!databaseEnabled()) {
    const write = () =>
      lockedStore(row.tenant, Boolean(row.subscription), (f) => {
        if (row.subscription && !Object.hasOwn((f as unknown as { subscriptions: object }).subscriptions, row.subscription)) return false;
        if (!projectThere()) return false;
        f.deliveries[row.id] = row;
        return true;
      });
    return project ? holdingProjectsForSubscriptions(row.tenant, [project], write) : write();
  }
  const values = {
    id: row.id,
    tenant: row.tenant,
    workspace: row.workspace,
    event: row.event,
    status: row.status,
    body: row.body,
    destination: row.destination,
    attempts: row.attempts,
    attemptLog: row.attemptLog,
    lastStatusCode: row.lastStatusCode,
    lastError: row.lastError,
    nextAttemptAt: row.nextAttemptAt ? new Date(row.nextAttemptAt) : null,
  };
  if (!row.subscription) {
    await ormRequired().insert(webhookDeliveries).values(values);
    return true;
  }
  const subscription = row.subscription;
  // The subscription's row held FOR SHARE until the insert commits: a
  // delete waits for it (and then takes the new row too), or went first and
  // there is nothing to insert under.
  return ormRequired().transaction(async (tx) => {
    // The project's lock first (shared, before any row lock), then its folder.
    if (project) {
      // Bounded, so waiters never fill the pool a rename or delete needs; a
      // timeout is an unrecorded delivery, which the caller counts as missed.
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${projectLockName(row.tenant, project)}, 0))`);
      if (!projectThere()) return false;
    }
    const [there] = await tx
      .select({ id: webhookSubscriptions.id })
      .from(webhookSubscriptions)
      .where(and(eq(webhookSubscriptions.tenant, row.tenant), eq(webhookSubscriptions.id, subscription)))
      .for("share");
    if (!there) return false;
    await tx.insert(webhookSubscriptionDeliveries).values({ ...values, subscription });
    return true;
  });
}

/** One attempt's outcome onto its row. */
async function recordAttempt(
  tenant: string,
  id: string,
  a: WebhookAttempt,
  /** `keep`: append the attempt only — a person's redelivery that failed
   *  leaves the row's state and schedule as they are NOW, not as they were
   *  read before it was sent (Codex review). */
  next: { status: DeliveryStatus; nextAttemptAt: number | null } | "keep",
  sub = false,
): Promise<void> {
  const at = new Date();
  if (!databaseEnabled()) {
    await lockedStore(tenant, sub, (f) => {
      const r = f.deliveries[id];
      if (!r) return;
      r.attempts = Math.max(r.attempts, a.n);
      r.attemptLog = [...r.attemptLog, a].slice(-LOG_CAP);
      // Delivered stays delivered: a manual redelivery that fails after a
      // scheduled retry landed meanwhile must not line it up again (Codex review).
      if (next !== "keep" && r.status !== "delivered") {
        r.status = next.status;
        r.nextAttemptAt = next.nextAttemptAt ? new Date(next.nextAttemptAt).toISOString() : null;
      }
      r.lastStatusCode = a.statusCode;
      r.lastError = a.error;
      r.updatedAt = at.toISOString();
    });
    return;
  }
  const T = tbl(sub);
  await ormRequired()
    .update(T)
    .set({
      attempts: sql`greatest(${T.attempts}, ${a.n})`,
      // Appended in SQL and capped there too: the last LOG_CAP kept, as the
      // file store keeps them.
      attemptLog: sql`(
        select coalesce(jsonb_agg(t.e order by t.i), '[]'::jsonb)
        from jsonb_array_elements(coalesce(${T.attemptLog}, '[]'::jsonb) || ${JSON.stringify([a])}::jsonb) with ordinality as t(e, i)
        where t.i > jsonb_array_length(coalesce(${T.attemptLog}, '[]'::jsonb)) + 1 - ${LOG_CAP}
      )`,
      // Delivered stays delivered, as in the file store above.
      ...(next === "keep"
        ? {}
        : {
            status: sql`case when ${T.status} = 'delivered' then 'delivered' else ${next.status} end`,
            nextAttemptAt: sql`case when ${T.status} = 'delivered' then null else ${next.nextAttemptAt ? new Date(next.nextAttemptAt).toISOString() : null}::timestamptz end`,
          }),
      lastStatusCode: a.statusCode,
      lastError: a.error,
      updatedAt: at,
    })
    .where(eq(T.id, id));
}

export async function getDelivery(tenant: string, workspace: string, id: string): Promise<DeliveryRow | null> {
  if (!databaseEnabled()) {
    const r = readFile(tenant).deliveries[id];
    return r && r.workspace === workspace ? r : null;
  }
  const [r] = await ormRequired()
    .select()
    .from(webhookDeliveries)
    .where(and(eq(webhookDeliveries.id, id), eq(webhookDeliveries.tenant, tenant), eq(webhookDeliveries.workspace, workspace)))
    .limit(1);
  return r ? fromDb(r) : null;
}

/**
 * A row as a reader sees it: the body with every approve/reject link
 * replaced. A gate's webhook carries links that decide without a login
 * (core's approvalLinks — the receiver is the reader, like a mail's); the
 * log is readable by every role, viewers and read-only keys included, and
 * handing them those links handed them the gate. The receiver still gets
 * the links, on the first send and on a redelivery; only the log is blank.
 */
export function redactDelivery(r: DeliveryRow): DeliveryRow {
  let body: unknown;
  try {
    body = JSON.parse(r.body);
  } catch {
    return { ...r, body: r.body.replace(/(\/v1\/approve\/[^\s"']*?[?&]token=)[^\s"'&]+/g, "$1[redacted]") };
  }
  const scrub = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(scrub);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /^(approve|reject)Url$/.test(k) && typeof x === "string" ? "[redacted]" : scrub(x)]));
  };
  return { ...r, body: JSON.stringify(scrub(body)) };
}

/** Newest first, narrowed by status and event; `total` is the count the
 *  filter matches, for paging. */
export async function listDeliveries(
  tenant: string,
  workspace: string,
  opts: { status?: string; event?: string; limit?: number; offset?: number } = {},
): Promise<{ deliveries: DeliveryRow[]; total: number }> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  if (!databaseEnabled()) {
    const all = Object.values(readFile(tenant).deliveries)
      .filter((r) => r.workspace === workspace && (!opts.status || r.status === opts.status) && (!opts.event || r.event === opts.event))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return { deliveries: all.slice(offset, offset + limit).map(redactDelivery), total: all.length };
  }
  const where = and(
    eq(webhookDeliveries.tenant, tenant),
    eq(webhookDeliveries.workspace, workspace),
    opts.status ? eq(webhookDeliveries.status, opts.status) : undefined,
    opts.event ? eq(webhookDeliveries.event, opts.event) : undefined,
  );
  const q = ormRequired();
  const [rows, [{ n }]] = await Promise.all([
    q.select().from(webhookDeliveries).where(where).orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id)).limit(limit).offset(offset),
    q.select({ n: count() }).from(webhookDeliveries).where(where),
  ]);
  return { deliveries: rows.map((r) => redactDelivery(fromDb(r))), total: Number(n) };
}

/** One delivery to an account subscription. */
export async function getSubscriptionDelivery(tenant: string, subscription: string, id: string): Promise<DeliveryRow | null> {
  if (!databaseEnabled()) {
    const r = readStore(tenant, true).deliveries[id];
    return r && r.subscription === subscription ? r : null;
  }
  const T = webhookSubscriptionDeliveries;
  const [r] = await ormRequired()
    .select()
    .from(T)
    .where(and(eq(T.id, id), eq(T.tenant, tenant), eq(T.subscription, subscription)))
    .limit(1);
  return r ? fromDb(r) : null;
}

/** A subscription's deliveries, newest first, as listDeliveries pages a
 *  workspace's. Gate links are not in these bodies to begin with; redacted
 *  all the same, one rule for every log. */
export async function listSubscriptionDeliveries(
  tenant: string,
  subscription: string,
  opts: { status?: string; event?: string; limit?: number; offset?: number } = {},
): Promise<{ deliveries: DeliveryRow[]; total: number }> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  if (!databaseEnabled()) {
    const all = Object.values(readStore(tenant, true).deliveries)
      .filter((r) => r.subscription === subscription && (!opts.status || r.status === opts.status) && (!opts.event || r.event === opts.event))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return { deliveries: all.slice(offset, offset + limit).map(redactDelivery), total: all.length };
  }
  const T = webhookSubscriptionDeliveries;
  const where = and(
    eq(T.tenant, tenant),
    eq(T.subscription, subscription),
    opts.status ? eq(T.status, opts.status) : undefined,
    opts.event ? eq(T.event, opts.event) : undefined,
  );
  const q = ormRequired();
  const [rows, [{ n }]] = await Promise.all([
    q.select().from(T).where(where).orderBy(desc(T.createdAt), desc(T.id)).limit(limit).offset(offset),
    q.select({ n: count() }).from(T).where(where),
  ]);
  return { deliveries: rows.map((r) => redactDelivery(fromDb(r))), total: Number(n) };
}

// --------------------------------------------------------------- endpoints

/** The endpoint key of an account subscription, beside the workspaces' names
 *  (no workspace name starts with `@`). */
export const subscriptionKey = (id: string) => `@sub/${id}`;
const subOfKey = (key: string): string | null => (key.startsWith("@sub/") ? key.slice(5) : null);

/** An endpoint's state: a workspace's notify: url (key = its name) or an
 *  account subscription's (subscriptionKey). */
export async function endpointState(tenant: string, workspace: string): Promise<EndpointRow | null> {
  if (!databaseEnabled()) return readStore(tenant, subOfKey(workspace) !== null).endpoints[workspace] ?? null;
  const [r] = await ormRequired()
    .select()
    .from(webhookEndpoints)
    .where(and(eq(webhookEndpoints.tenant, tenant), eq(webhookEndpoints.workspace, workspace)))
    .limit(1);
  return r
    ? {
        urlHash: r.urlHash,
        failingSince: iso(r.failingSince),
        lastSuccessAt: iso(r.lastSuccessAt),
        lastFailureAt: iso(r.lastFailureAt),
        disabledAt: iso(r.disabledAt),
        disabledReason: r.disabledReason,
      }
    : null;
}

async function saveEndpoint(tenant: string, workspace: string, e: EndpointRow): Promise<void> {
  if (!databaseEnabled()) {
    await lockedStore(tenant, subOfKey(workspace) !== null, (f) => {
      f.endpoints[workspace] = e;
    });
    return;
  }
  const values = {
    urlHash: e.urlHash,
    failingSince: e.failingSince ? new Date(e.failingSince) : null,
    lastSuccessAt: e.lastSuccessAt ? new Date(e.lastSuccessAt) : null,
    lastFailureAt: e.lastFailureAt ? new Date(e.lastFailureAt) : null,
    disabledAt: e.disabledAt ? new Date(e.disabledAt) : null,
    disabledReason: e.disabledReason,
    updatedAt: new Date(),
  };
  await ormRequired()
    .insert(webhookEndpoints)
    .values({ tenant, workspace, ...values })
    .onConflictDoUpdate({ target: [webhookEndpoints.tenant, webhookEndpoints.workspace], set: values });
}

/** The endpoint as it stands for the URL notify: names now — a state kept
 *  for a different URL is a fresh start. */
async function currentEndpoint(tenant: string, workspace: string): Promise<EndpointRow> {
  const sub = subOfKey(workspace);
  const hash = urlHash(sub ? ((await getSubscription(tenant, sub))?.url ?? "") : (notifyConfig(tenant, workspace)?.url ?? ""));
  const e = await endpointState(tenant, workspace);
  if (e && e.urlHash === hash) return e;
  return { urlHash: hash, failingSince: null, lastSuccessAt: null, lastFailureAt: null, disabledAt: null, disabledReason: null };
}

/** Is this workspace's webhook switched off? The reason when it is. */
export async function endpointDisabled(tenant: string, workspace: string): Promise<string | null> {
  const e = await currentEndpoint(tenant, workspace);
  return e.disabledAt ? e.disabledReason ?? `switched off ${e.disabledAt}` : null;
}

/**
 * An attempt's verdict onto the endpoint. A success ends the failing run
 * and switches a disabled endpoint back on (only a manual attempt reaches
 * a disabled one). A scheduled failure starts or extends the run; past the
 * limit, the failure of a delivery that has GIVEN UP (`gaveUp`: its last
 * scheduled attempt) switches the endpoint off and mails the owner. A first
 * attempt or a retry with more to come does not: on a quiet workspace the
 * last failure may be days old, and one blip on the next event switched
 * the endpoint off before its own retry a minute later could land. A
 * manual failure is not counted — a person pressing redeliver on a dead
 * URL is not evidence it has been dead longer.
 */
export async function noteEndpointResult(
  tenant: string,
  workspace: string,
  ok: boolean,
  at: number,
  manual = false,
  gaveUp = true,
  /** The URL the attempt went to, where known: a result for a URL the
   *  subscription no longer names (changed while it was in flight) is not
   *  the new one's health (Codex review). */
  attempted?: string,
): Promise<"disabled" | "enabled" | null> {
  const e = await currentEndpoint(tenant, workspace);
  if (attempted !== undefined && urlHash(attempted) !== e.urlHash) return null;
  const when = new Date(at).toISOString();
  let change: "disabled" | "enabled" | null = null;
  if (ok) {
    if (e.disabledAt) change = "enabled";
    Object.assign(e, { failingSince: null, lastSuccessAt: when, disabledAt: null, disabledReason: null });
  } else {
    e.lastFailureAt = when;
    if (!manual) {
      e.failingSince ??= when;
      const days = disableAfterDays();
      if (!e.disabledAt && gaveUp && at - Date.parse(e.failingSince) >= days * 86400_000) {
        e.disabledAt = when;
        e.disabledReason = `every delivery failed for ${days} day${days === 1 ? "" : "s"} running (since ${e.failingSince.slice(0, 16).replace("T", " ")} UTC)`;
        change = "disabled";
      }
    }
  }
  await saveEndpoint(tenant, workspace, e);
  if (change === "disabled") {
    await mailDisabled(tenant, workspace, e).catch((err) =>
      opsError("webhooks.switched_off_mail_failed", err, { tenant, workspace }),
    );
  }
  return change;
}

/** The owner's address: the account's owner by login, else its billing
 *  address. Read from wherever people are kept on this install. */
export async function ownerEmail(tenant: string): Promise<string | null> {
  const owner = await ownerLoginEmail(tenant);
  if (owner) return owner;
  const { billing } = await import("./billing.ts");
  return billing().contactEmail(tenant);
}

/** The account owner's login address alone — no billing contact behind it.
 *  For a caller that IS the billing contact (the hosted wallet's warning
 *  address), where falling back to billing().contactEmail would ask itself. */
export async function ownerLoginEmail(tenant: string, strict = false): Promise<string | null> {
  try {
    const { ownerOf } = await import("./ownership.ts");
    let people: { id: string; email: string; tenant: string; createdAt: string; owner?: boolean }[];
    if (databaseEnabled()) {
      const { allUsersDb } = await import("./users-db.ts");
      people = await allUsersDb();
    } else {
      people = JSON.parse(memberFileContents("users"));
    }
    // One record per account each person is in: an owner whose first account
    // is another one is found here too (FOL-464).
    const { expandPeople } = await import("./people.ts");
    const owner = ownerOf(expandPeople(people), tenant);
    if (owner?.email) return owner.email;
  } catch (err) {
    if (strict) throw err;
    // no people file on this install
  }
  return null;
}

async function mailDisabled(tenant: string, workspace: string, e: EndpointRow): Promise<void> {
  const to = await ownerEmail(tenant);
  // The team's home brand (CloudAgent plan, 4 Dec 2026): its sender, name and address.
  const brand = await teamBrand(tenant);
  const mail = brandedMail(platformMail(tenant), brand);
  if (!to || !mail) {
    opsLog("error", "webhooks.switched_off_untold", { tenant, workspace, reason: to ? "no_mail_credential" : "no_owner_address" });
    return;
  }
  const base = ((brand === "cloudagent" ? cloudagentPublicUrl() : "") || process.env.FOLDRUN_PUBLIC_URL || "").replace(/\/+$/, "");
  const subId = subOfKey(workspace);
  const sub = subId ? await getSubscription(tenant, subId) : null;
  const m = switchedOffMail({ brand, workspace, subId, description: sub?.description ?? null, origin: originOf(sub?.url ?? ""), shown: subId ? "" : webhookTarget(tenant, workspace).shown, reason: String(e.disabledReason), base });
  if (subId) void tellByText({ tenant, brand, email: to, category: "account", id: "stopped",
    values: { what: "اشتراک وب‌هوک" }, key: `webhook:${subId}:${e.disabledAt}` });
  await sendMail({ tenant, mail, face: mailFaceOf(brand), to, category: "account", ...(subId ? {} : { workspace }), subject: m.subject, text: m.text });
}

/** The mail that says a webhook was switched off, in the team's brand's
 *  words: its name, its CLI's command (`cloudagent` on CloudAgent), its address. */
export function switchedOffMail(d: { brand: Brand; workspace: string; subId: string | null; description: string | null; origin: string; shown: string; reason: string; base: string }): { subject: string; text: string } {
  const name = BRAND_NAMES[d.brand];
  // The CLI's own word for the brand (`cloudagent` on CloudAgent).
  const cli = brandFacts(d.brand).cli;
  const { workspace, subId, base } = d;
  const description = oneLine(d.description ?? "");   // typed by a customer: never a line of its own
  if (d.brand === "cloudagent") {
    // The stored reason is English; the one the platform writes is said in Persian.
    const days = /^every delivery failed for (\d+) days?/.exec(d.reason)?.[1];
    const why = days ? `${faNum(days)} روز پشت سر هم هیچ ارسالی به آن موفق نبود` : d.reason;
    const again = (cmd: string, where: string) => `برای روشن کردن دوباره، ابتدا گیرنده را درست کنید. بعد یکی از ارسال‌ها را دوباره بفرستید یا از ${where} یک پیام آزمایشی بفرستید. با اولین ارسال موفق، وب‌هوک دوباره روشن می‌شود. در ترمینال:\n\n  ${cli} ${cmd}\n`;
    return subId
      ? {
          subject: `یک وب‌هوک سازمان در ${name} خاموش شد`,
          text: `وب‌هوک ${subId}${description ? ` («${description}»)` : ""} خاموش شد: ${why}. پیام‌ها به نشانی ${d.origin} فرستاده می‌شد.\n\nتا روشن شدن دوباره، رویدادهای آن ثبت می‌شوند اما فرستاده نمی‌شوند.\n\n` +
            again(`webhooks subscriptions test ${subId}`, "صفحهٔ وب‌هوک‌ها") + (base ? `\nدیدن ارسال‌ها:\n${base}/dashboard/settings?tab=subscriptions#webhook-subscriptions\n` : ""),
        }
      : {
          subject: `وب‌هوک اعلان‌های پروژهٔ «${workspace}» در ${name} خاموش شد`,
          text: `وب‌هوک اعلان‌های پروژهٔ «${workspace}» خاموش شد: ${why}. پیام‌ها به نشانی ${d.shown} فرستاده می‌شد.\n\nتا روشن شدن دوباره، خبر خطاها و درخواست‌های تأیید این پروژه ثبت می‌شوند اما به آنجا فرستاده نمی‌شوند.\n\n` +
            again(`notify test --to ${workspace}`, "بخش اعلان‌ها در تنظیمات پروژه") + (base ? `\nدیدن ارسال‌ها:\n${base}/dashboard/${workspace}/notifications#deliveries\n` : ""),
        };
  }
  if (subId) {
    return {
      subject: `${name} switched off a webhook subscription (${subId})`,
      text:
        `The organization's webhook subscription ${subId}${description ? ` ("${description}")` : ""} to ${d.origin} has been switched off: ${d.reason}.\n\n` +
        `Until it is back on, the events it subscribes to are recorded but not sent there.\n\n` +
        `To turn it back on, fix the receiver and then either redeliver any of its deliveries or send a test ` +
        `(Webhooks (Out), or \`${cli} webhooks subscriptions test ${subId}\`). An accepted delivery switches it on again. ` +
        `Changing its URL starts it fresh.\n` +
        (base ? `\nSee its deliveries:\n${base}/dashboard/settings?tab=subscriptions#webhook-subscriptions\n` : ""),
    };
  }
  return {
    subject: `${name} switched off ${workspace}'s notification webhook`,
    text:
      `The notify: webhook for the project "${workspace}" (${d.shown}) has been switched off: ${d.reason}.\n\n` +
      `Until it is back on, run failures and approval requests from ${workspace} are recorded but not sent there.\n\n` +
      `To turn it back on, fix the receiver and then either press Redeliver on any delivery, or send a test notification ` +
      `(Project settings → Notifications, or \`${cli} notify test --to ${workspace}\`). An accepted delivery switches it on again. ` +
      `Changing the URL in notify: starts it fresh.\n` +
      (base ? `\nSee the deliveries:\n${base}/dashboard/${workspace}/notifications#deliveries\n` : ""),
  };
}

// ---------------------------------------------------------------- delivery

/** The hook core calls: record it, try it now, line up the rest. */
export async function deliverWebhook(
  tenant: string,
  workspace: string,
  d: { event: string; body: string; retry: boolean },
  now = Date.now(),
): Promise<WebhookDeliveryOutcome> {
  const id = newDeliveryId();
  const manual = !d.retry;
  const destination = webhookTarget(tenant, workspace).shown;
  const disabled = manual ? null : await endpointDisabled(tenant, workspace);
  const row: DeliveryRow = {
    id,
    tenant,
    workspace,
    event: d.event,
    status: disabled ? "skipped" : "pending",
    body: d.body,
    destination,
    attempts: 0,
    attemptLog: [],
    lastStatusCode: null,
    lastError: disabled ? `not attempted: the endpoint is switched off — ${disabled}` : null,
    // Claimed by this attempt: if the process dies inside it, a tick takes
    // it over when the claim runs out.
    nextAttemptAt: disabled ? null : new Date(now + claimMs()).toISOString(),
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  await insertDelivery(row);
  if (disabled) return { ok: false, deliveryId: id, statusCode: null, detail: row.lastError! };
  const a = await attemptWebhook(tenant, workspace, { id, event: d.event, body: d.body, attempt: 1, manual });
  const next = a.ok || !d.retry ? null : nextAttemptAt(1, Date.now());
  await recordAttempt(tenant, id, a, { status: a.ok ? "delivered" : next ? "pending" : "failed", nextAttemptAt: next });
  await noteEndpointResult(tenant, workspace, a.ok, Date.now(), manual, next === null);
  return { ok: a.ok, deliveryId: id, statusCode: a.statusCode, detail: a.error ?? a.response ?? "", retrying: next !== null };
}

/** The destination as a log shows it: the first 40 characters. */
/** The host alone, for mail: a path or query may hold the receiver's own
 *  token, and the mail may go to a billing contact (Codex review). */
function originOf(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return "its url";
  }
}

function shownUrl(raw: string): string {
  return raw ? `${raw.slice(0, 40)}${raw.length > 40 ? "…" : ""}` : "none";
}

/**
 * One attempt at a subscription delivery, against the subscription as it
 * reads NOW — a URL fixed between attempts is the one the retry goes to,
 * and a rotated secret signs it. A deleted subscription, or one whose
 * secret this process cannot open, is an attempt that failed with the
 * reason, never a send.
 */
async function attemptForSubscription(
  tenant: string,
  subId: string,
  workspace: string,
  d: { id: string; event: string; body: string; attempt: number; manual?: boolean },
): Promise<WebhookAttempt & { ok: boolean; skip?: boolean }> {
  const got = await subscriptionWithSecret(tenant, subId);
  const base = { n: d.attempt, at: new Date().toISOString(), ...(d.manual ? { manual: true } : {}), statusCode: null, durationMs: 0, response: null };
  if (!got) return { ...base, ok: false, error: "this webhook subscription was deleted" };
  // It goes to the URL as it is now, so only while the subscription still
  // covers the project it came from: one moved from project A to B (and to
  // B's receiver) never sends A's queued events there (Codex review).
  // "" is an account-wide notice (for a subscription to every project) or a
  // person's test (sent whatever the scope).
  if ((workspace || d.event !== "test") && !coversWorkspace(got.sub, workspace)) {
    return { ...base, ok: false, skip: true, error: `not attempted: the subscription no longer covers ${workspace || "the whole organization"}` };
  }
  // Turned off after this event was handed out: no POST. A person's test
  // or redelivery still goes — it is how they check it before turning it on.
  if (!d.manual && !got.sub.enabled) return { ...base, ok: false, skip: true, error: "not attempted: the subscription is turned off" };
  // Nor once it stops listing the event: a PATCH changing the URL and the
  // events together never sends the old events' queue to the new receiver
  // (Codex review). An approval may have been held for "asking".
  if (!d.manual && d.event !== "test" && !webhookEventMatches(got.sub.events, d.event, { asking: isQuestion(d.body) })) {
    return { ...base, ok: false, skip: true, error: `not attempted: the subscription no longer lists ${d.event}` };
  }
  if (!got.secret) return { ...base, ok: false, error: "this webhook subscription's signing secret cannot be opened — rotate it" };
  const insecure = plainHttpProblem(got.sub.url);
  if (insecure) return { ...base, ok: false, error: `not sent: ${insecure}` };
  const a = await attemptSubscriptionWebhook({ id: subId, url: got.sub.url, secret: got.secret }, d);
  sentTo.set(a, got.sub.url);
  return a;
}

/** An agent's question: published with `asking: true` in its body. */
function isQuestion(body: string): boolean {
  try {
    return (JSON.parse(body) as { asking?: unknown })?.asking === true;
  } catch {
    return false;
  }
}

/** The URL each subscription attempt went to, beside the attempt (which is
 *  stored as it is, so it carries no extra field). */
const sentTo = new WeakMap<object, string>();

/** One delivery to one subscription: recorded, attempted now (`retry`: and
 *  lined up on the backoff), the endpoint told. A person's test or the
 *  first attempt of an event, alike. */
async function deliverToSubscription(
  tenant: string,
  sub: Subscription,
  workspace: string,
  d: { event: string; body: string; retry: boolean },
  now = Date.now(),
): Promise<WebhookDeliveryOutcome> {
  const id = newDeliveryId();
  const manual = !d.retry;
  const key = subscriptionKey(sub.id);
  const disabled = manual ? null : await endpointDisabled(tenant, key);
  const row: DeliveryRow = {
    id,
    tenant,
    workspace,
    subscription: sub.id,
    event: d.event,
    // A test starts as failed, "not finished", until its one attempt says
    // otherwise: one cut off by a restart is never left "retrying" forever.
    status: disabled ? "skipped" : manual ? "failed" : "pending",
    body: d.body,
    destination: shownUrl(sub.url),
    attempts: 0,
    attemptLog: [],
    lastStatusCode: null,
    lastError: disabled ? `not attempted: the endpoint is switched off — ${disabled}` : manual ? "not finished: the attempt was cut off" : null,
    // A person's test is attempted once: never claimable by the sweep, even
    // if this process dies mid-attempt (Codex review).
    nextAttemptAt: disabled || manual ? null : new Date(now + claimMs()).toISOString(),
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  if (!(await insertDelivery(row))) return { ok: false, deliveryId: id, statusCode: null, detail: "this webhook subscription was deleted" };
  if (disabled) return { ok: false, deliveryId: id, statusCode: null, detail: row.lastError! };
  const a = await attemptForSubscription(tenant, sub.id, workspace, { id, event: d.event, body: d.body, attempt: 1, manual });
  if ("skip" in a && a.skip) {
    await recordAttempt(tenant, id, a, { status: "skipped", nextAttemptAt: null }, true);
    return { ok: false, deliveryId: id, statusCode: null, detail: a.error ?? "" };
  }
  const next = a.ok || !d.retry ? null : nextAttemptAt(1, Date.now());
  await recordAttempt(tenant, id, a, { status: a.ok ? "delivered" : next ? "pending" : "failed", nextAttemptAt: next }, true);
  // The delivery is recorded: endpoint health failing to save must not
  // make it look unrecorded, and so published again under a new id.
  await noteEndpointResult(tenant, key, a.ok, Date.now(), manual, next === null, sentTo.get(a)).catch((err) =>
    opsError("webhooks.endpoint_state_failed", err, { tenant, subscription: sub.id }),
  );
  return { ok: a.ok, deliveryId: id, statusCode: a.statusCode, detail: a.error ?? a.response ?? "", retrying: next !== null };
}

/**
 * core's publishEvent: the event to every enabled subscription that takes
 * it from this workspace, each its own delivery, all at once. Never throws:
 * one subscription that cannot be reached or recorded must not stop the
 * others, the run, or the notify: send beside it.
 */
export async function publishSubscriptionEvent(
  tenant: string,
  workspace: string,
  e: { event: string; body: string; asking?: boolean },
): Promise<number> {
  if (workspace && !moveSetupAllowsOutbound(tenant, workspace)) return 0;
  let subs: Subscription[];
  try {
    subs = (await enabledSubscriptions(tenant)).filter((s) => coversWorkspace(s, workspace) && webhookEventMatches(s.events, e.event, { asking: e.asking }));
  } catch (err) {
    opsError("webhooks.subscriptions_unreadable", err, { tenant, workspace });
    return -1;
  }
  const outcomes = await Promise.all(
    subs.map((s) =>
      deliverToSubscription(tenant, s, workspace, { event: e.event, body: e.body, retry: true }).catch((err) => {
        opsError("webhooks.subscription_delivery_failed", err, { tenant, workspace, jobId: s.id });
        return null;
      }),
    ),
  );
  // Held: delivered, lined up for the log's retries, or recorded as not
  // attempted (its endpoint switched off, the subscription turned off) — in
  // the log either way, for a redelivery, so the caller must not publish it
  // again under a new id. -1 when one that should have it could not even be
  // recorded: the caller must not count the event as told (Codex review).
  if (outcomes.some((o) => o === null)) return -1;
  return outcomes.filter((o) => o && (o.ok || o.retrying || o.detail.startsWith("not attempted"))).length;
}

/**
 * Prove a subscription works, now: one `test` delivery, recorded in its log,
 * attempted once (a test is a person watching, not a schedule). An accepted
 * test switches a switched-off subscription back on. A subscription a
 * person turned off (`enabled: false`) is tested all the same: testing is
 * how they check it before turning it on.
 */
export async function testSubscription(tenant: string, id: string): Promise<(WebhookDeliveryOutcome & { delivery: DeliveryRow | null }) | null> {
  const sub = await getSubscription(tenant, id);
  if (!sub) return null;
  const sent = new Date().toISOString();
  const detail = `Sent to webhook subscription ${id} at ${sent}. If you are reading this, the events it subscribes to will reach you here too.`;
  const body = JSON.stringify({ text: `✓ test notification — ${detail}`, workspace: null, status: "test", summary: detail, subscription: id });
  const out = await deliverToSubscription(tenant, sub, "", { event: "test", body, retry: false });
  const row = await getSubscriptionDelivery(tenant, id, out.deliveryId);
  return { ...out, delivery: row ? redactDelivery(row) : null };
}

/** Deliveries whose next attempt is due, claimed for this caller: no other
 *  tick will take them until the claim runs out. `sub`: the subscriptions'
 *  deliveries rather than notify:'s. */
async function claimDue(now: number, limit: number, exclude: ReadonlySet<string> = new Set(), sub = false): Promise<DeliveryRow[]> {
  if (!databaseEnabled()) {
    const out: DeliveryRow[] = [];
    for (const tenant of storeTenants(sub)) {
      if (out.length >= limit) break;
      // One account's unreadable file holds up only that account (Codex review).
      const claimed = await lockedStore(tenant, sub, (f) => {
        const due = Object.values(f.deliveries)
          .filter((r) => r.status === "pending" && r.nextAttemptAt && Date.parse(r.nextAttemptAt) <= now && !exclude.has(r.id))
          .slice(0, limit - out.length);
        for (const r of due) r.nextAttemptAt = new Date(now + claimMs()).toISOString();
        return due.map((r) => ({ ...r }));
      }).catch((err) => {
        opsError("webhooks.store_unreadable", err, { tenant });
        return [] as DeliveryRow[];
      });
      out.push(...claimed);
    }
    return out;
  }
  const T = tbl(sub);
  const q = ormRequired();
  const due = q
    .select({ id: T.id })
    .from(T)
    .where(
      and(
        eq(T.status, "pending"),
        lte(T.nextAttemptAt, new Date(now)),
        exclude.size ? notInArray(T.id, [...exclude]) : undefined,
      ),
    )
    .orderBy(T.nextAttemptAt)
    .limit(limit)
    .for("update", { skipLocked: true });
  const rows = await q
    .update(T)
    .set({ nextAttemptAt: new Date(now + claimMs()) })
    .where(inArray(T.id, due))
    .returning();
  return rows.map(fromDb);
}

let lastPrune = 0;

/**
 * One pass: every delivery whose next attempt is due, attempted — the
 * workspaces' notify: deliveries first, then the subscriptions'. From the
 * scheduler's tick, on the pod holding the scheduler lease; the claim makes
 * a second pod (a handover) harmless. Returns how many were attempted.
 */
export async function sweepWebhookDeliveries(now = Date.now(), limit = 50): Promise<number> {
  // One claim per attempt, taken just before it: a claim of the whole
  // batch at the start ran out two minutes in, while fifty attempts of up
  // to eight seconds each were still going, and a pod taking over the
  // scheduler sent the rest a second time.
  // Each delivery at most once a sweep, however far ahead `now` is.
  const started = Date.now();
  const done = new Set<string>();
  // Each kind has its own `limit`: a backlog of notify: retries must not
  // starve the subscriptions' ones, nor the reverse (Codex review).
  for (const sub of [false, true]) {
    for (let taken = 0; taken < limit; taken++) {
      const [r] = await claimDue(now + (Date.now() - started), 1, done, sub);
      if (!r) break;
      done.add(r.id);
      const key = r.subscription ? subscriptionKey(r.subscription) : r.workspace;
      try {
        const disabled = await endpointDisabled(r.tenant, key);
        if (disabled) {
          await recordAttempt(
            r.tenant,
            r.id,
            { n: r.attempts, at: new Date().toISOString(), statusCode: null, durationMs: 0, response: null, error: `not attempted: the endpoint is switched off — ${disabled}` },
            { status: "skipped", nextAttemptAt: null },
            sub,
          );
          continue;
        }
        // A subscription a person switched off is not attempted, as an
        // endpoint the platform switched off is not.
        if (r.subscription && (await getSubscription(r.tenant, r.subscription))?.enabled === false) {
          await recordAttempt(
            r.tenant,
            r.id,
            { n: r.attempts, at: new Date().toISOString(), statusCode: null, durationMs: 0, response: null, error: "not attempted: the subscription is turned off" },
            { status: "skipped", nextAttemptAt: null },
            sub,
          );
          continue;
        }
        const n = r.attempts + 1;
        const a = r.subscription
          ? await attemptForSubscription(r.tenant, r.subscription, r.workspace, { id: r.id, event: r.event, body: r.body, attempt: n })
          : await attemptWebhook(r.tenant, r.workspace, { id: r.id, event: r.event, body: r.body, attempt: n });
        // The schedule counts scheduled attempts only: a redelivery is
        // `manual`, not part of the backoff, and counting it skipped a retry.
        const scheduled = n - r.attemptLog.filter((x) => x.manual).length;
        if ("skip" in a && a.skip) {
          // Renamed while this was claimed: the row (and the filter) carry
          // the new name now; it stays pending, tried again under it when
          // the claim runs out (Codex review).
          const fresh = r.subscription ? await getSubscriptionDelivery(r.tenant, r.subscription, r.id) : null;
          if (fresh && fresh.workspace !== r.workspace) continue;
          await recordAttempt(r.tenant, r.id, a, { status: "skipped", nextAttemptAt: null }, sub);
          continue;
        }
        const next = a.ok ? null : nextAttemptAt(scheduled, Date.now());
        await recordAttempt(r.tenant, r.id, a, { status: a.ok ? "delivered" : next ? "pending" : "failed", nextAttemptAt: next }, sub);
        await noteEndpointResult(r.tenant, key, a.ok, Date.now(), false, next === null, sentTo.get(a));
      } catch (err) {
        opsError("webhooks.retry_failed", err, { tenant: r.tenant, workspace: r.workspace, jobId: r.id });
      }
    }
  }
  if (now - lastPrune > 3600_000) {
    lastPrune = now;
    await pruneDeliveries(now).catch((err) => opsError("webhooks.prune_failed", err));
  }
  return done.size;
}

/** Finished deliveries older than the keep window (30 days) go, from both logs. */
export async function pruneDeliveries(now = Date.now()): Promise<number> {
  const cutoff = now - keepDays() * 86400_000;
  let gone = 0;
  for (const sub of [false, true]) {
    if (!databaseEnabled()) {
      for (const tenant of storeTenants(sub)) {
        // One account's unreadable file holds up only that account (Codex review).
        gone += await lockedStore(tenant, sub, (f) => {
          let n = 0;
          for (const [id, r] of Object.entries(f.deliveries)) {
            if (r.status !== "pending" && Date.parse(r.createdAt) < cutoff) {
              delete f.deliveries[id];
              n++;
            }
          }
          return n;
        }).catch((err) => {
          opsError("webhooks.store_unreadable", err, { tenant });
          return 0;
        });
      }
      continue;
    }
    const T = tbl(sub);
    const rows = await ormRequired()
      .delete(T)
      .where(and(lt(T.createdAt, new Date(cutoff)), inArray(T.status, ["delivered", "failed", "skipped"])))
      .returning({ id: T.id });
    gone += rows.length;
  }
  return gone;
}

/**
 * Send one delivery again, now, by a person: the same id and the same body,
 * signed afresh. It does not rejoin the backoff — a pending delivery keeps
 * its schedule unless this attempt lands. An accepted redelivery switches a
 * disabled endpoint back on.
 */
export async function redeliver(tenant: string, workspace: string, id: string): Promise<DeliveryRow | null> {
  const r = await getDelivery(tenant, workspace, id);
  if (!r || r.destination === null || !moveSetupAllowsOutbound(tenant, workspace)) return null;
  return (await redeliverRow(r, () => getDelivery(tenant, workspace, id))).delivery;
}

/** The same, for one of an account subscription's deliveries — with this
 *  call's own attempt beside the row: the log's last entry may be another
 *  attempt that finished meanwhile (Codex review). */
export async function redeliverSubscription(
  tenant: string,
  subscription: string,
  id: string,
): Promise<{ delivery: DeliveryRow | null; attempt: WebhookAttempt & { ok: boolean } } | null> {
  const r = await getSubscriptionDelivery(tenant, subscription, id);
  if (!r) return null;
  return redeliverRow(r, () => getSubscriptionDelivery(tenant, subscription, id));
}

async function redeliverRow(
  r: DeliveryRow,
  reread: () => Promise<DeliveryRow | null>,
): Promise<{ delivery: DeliveryRow | null; attempt: WebhookAttempt & { ok: boolean } }> {
  const { tenant, id } = r;
  const n = r.attempts + 1;
  const a = r.subscription
    ? await attemptForSubscription(tenant, r.subscription, r.workspace, { id: r.id, event: r.event, body: r.body, attempt: n, manual: true })
    : await attemptWebhook(tenant, r.workspace, { id: r.id, event: r.event, body: r.body, attempt: n, manual: true });
  if ("skip" in a && a.skip) {
    // Refused now (scope narrowed); its own schedule stands, in case the
    // scope comes back before the retry is due (Codex review).
    await recordAttempt(tenant, id, a, "keep", true);
    const after = await reread();
    return { delivery: after ? redactDelivery(after) : null, attempt: a };
  }
  await recordAttempt(tenant, id, a, a.ok ? { status: "delivered", nextAttemptAt: null } : "keep", Boolean(r.subscription));
  await noteEndpointResult(tenant, r.subscription ? subscriptionKey(r.subscription) : r.workspace, a.ok, Date.now(), true, true, sentTo.get(a));
  const after = await reread();
  return { delivery: after ? redactDelivery(after) : null, attempt: a };
}

/** Delete a subscription, its deliveries and its endpoint's state. */
export async function deleteSubscription(tenant: string, id: string): Promise<boolean> {
  const key = subscriptionKey(id);
  // The subscription, its deliveries and its endpoint go in one write: a
  // failure part-way must not leave event bodies behind a 404 (Codex review).
  if (!databaseEnabled()) {
    return lockedStore(tenant, true, (f) => {
      const file = f as unknown as { subscriptions: Record<string, unknown> };
      if (!Object.hasOwn(file.subscriptions, id)) return false;
      delete file.subscriptions[id];
      for (const [k, r] of Object.entries(f.deliveries)) if (r.subscription === id) delete f.deliveries[k];
      delete f.endpoints[key];
      return true;
    });
  }
  const T = webhookSubscriptionDeliveries;
  return ormRequired().transaction(async (tx) => {
    const gone = await tx
      .delete(webhookSubscriptions)
      .where(and(eq(webhookSubscriptions.tenant, tenant), eq(webhookSubscriptions.id, id)))
      .returning({ id: webhookSubscriptions.id });
    if (!gone.length) return false;
    await tx.delete(T).where(and(eq(T.tenant, tenant), eq(T.subscription, id)));
    await tx.delete(webhookEndpoints).where(and(eq(webhookEndpoints.tenant, tenant), eq(webhookEndpoints.workspace, key)));
    return true;
  });
}

/** An account's rows, for tenant-delete: notify: deliveries and endpoints,
 *  and its subscriptions with theirs. */
/** A deleted project's subscription deliveries, every state: its history
 *  goes with it, and none is left to match a later project of its name. */
export async function deleteWorkspaceSubscriptionDeliveries(tenant: string, workspace: string): Promise<number> {
  if (!databaseEnabled()) {
    return lockedStore(tenant, true, (f) => {
      let n = 0;
      for (const [id, r] of Object.entries(f.deliveries)) {
        if (r.workspace !== workspace) continue;
        delete f.deliveries[id];
        n++;
      }
      return n;
    });
  }
  const T = webhookSubscriptionDeliveries;
  const gone = await ormRequired()
    .delete(T)
    .where(and(eq(T.tenant, tenant), eq(T.workspace, workspace)))
    .returning({ id: T.id });
  return gone.length;
}

export async function deleteTenantDeliveries(tenant: string): Promise<void> {
  if (!databaseEnabled()) {
    fs.rmSync(fileOf(tenant), { force: true });
    removeSubscriptionsFile(tenant);
    return;
  }
  await ormRequired().delete(webhookDeliveries).where(eq(webhookDeliveries.tenant, tenant));
  // Subscriptions first, in one transaction with their deliveries: an insert
  // in flight holds its subscription FOR SHARE, so it lands before this and
  // is taken, or finds no subscription and inserts nothing (Codex review).
  await ormRequired().transaction(async (tx) => {
    await tx.delete(webhookSubscriptions).where(eq(webhookSubscriptions.tenant, tenant));
    await tx.delete(webhookSubscriptionDeliveries).where(eq(webhookSubscriptionDeliveries.tenant, tenant));
    await tx.delete(webhookEndpoints).where(eq(webhookEndpoints.tenant, tenant));
  });
}
