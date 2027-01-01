// Deleting an account, and meaning it.
//
// "Delete my data" is easy to claim and hard to honour, because backups exist.
// Fourteen nightly archives and a bucket hold copies nobody can reach into and
// scrub one account out of — and refusing to keep backups is not an answer
// either.
//
// Crypto-shredding is the answer that actually holds. Every secret an account
// had is ciphertext under one key that exists in one place; destroy the key and
// every copy of that ciphertext, everywhere, is permanently unreadable. The
// archives can stay exactly as they are.
//
// Deliberately NOT a dashboard button. This is irreversible in the strongest
// sense — there is no second copy of the key to recover from — so it lives
// behind a script an operator runs on purpose, with the account named twice.

import { lockFileForProcess } from "../../foldrun-core/src/secrets.ts";
import { deletionFile } from "./organization-deletion.ts";
import { closeTenantTracking, deleteTenantTracking } from "./tracked-customers.ts";
import { deleteTenantMediaReads } from "./media-reads.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { withFencedLock, assertFence, type Fence } from "./fenced-lock.ts";
import { orm, ormRequired, databaseEnabled } from "./db.ts";
import { organizationDeletions, auditLog, ledger, queue, serviceAccounts, sessions } from "./schema.ts";
import { deleteOrganizationRepos } from "./organization-repo.ts";
import { deleteModelChoice } from "./model-choice.ts";
import { deleteTenantRepoConnections } from "./repo-connections.ts";
import { deleteTeamBrand } from "./team-brand.ts";
import { deleteFlowState } from "./flow-state.ts";
import { deleteNotices } from "./notices.ts";
import { deleteShares } from "./shares.ts";
import { platformAccount, appendAudit, deleteAdminState } from "./admin.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { destroyTenantKey } from "./tenant-keys.ts";
import { deleteTenantPeopleDb, PEOPLE_LOCK } from "./users-db.ts";
import { revokeTenantKeysDb } from "./api-keys-db.ts";
import { assertSafeName } from "../../foldrun-core/src/store.ts";
import { deleteSearchPod, perAccountSearchEnabled } from "./search-k8s.ts";
import { deleteBrowserPod, perAccountBrowserEnabled } from "./browser-k8s.ts";
import { deleteAccountBrowsePods } from "./browse-service.ts";
import { accountSegment } from "./account-pod.ts";
import { deleteAccountCodePods } from "./code-pods.ts";
import { deleteTenantDeliveries } from "./webhook-deliveries.ts";
import { deleteTenantPreferences } from "./email-preferences.ts";
import { deleteTenantFlags } from "./flags.ts";
import { deleteApiUsageFor } from "./api-usage.ts";
import { deleteGatewayCallsFor } from "./gateway-calls.ts";
import { deletePromptFlagsFor } from "./prompt-flags.ts";
import { deleteGatewayTraceFor } from "./gateway-trace.ts";
import { cancelTenantBatchRequests, deleteTenantBatches } from "./message-batches.ts";
import { deleteTenantInvites } from "./invites.ts";
import { deleteTenantA2aTasks } from "./a2a-tasks.ts";
import { deleteTenantSessionMessages } from "./session-messages.ts";
import { deleteTenantFeedback } from "./feedback.ts";
import { deleteTenantCases } from "./support-cases.ts";
import { deleteTenantRunEvents } from "./run-events.ts";
import { billing } from "./billing.ts";
import { dropTenantRevisions } from "../../foldrun-core/src/workspace-revisions.ts";
import { deleteTenantSnapshots } from "./snapshots.ts";
import { deleteTenantRecords } from "./records-pg.ts";
import { deleteTenantMarks } from "./marks.ts";
import { deleteTenantRuntimeArchives } from "./runtime-archives.ts";
import { deleteTenantExtracts } from "./extract.ts";
import { cleanupRecordOwner, ownedLike, withDataLock, writeFileWhole } from "./data-lock.ts";
import { accountNameRetired, INSTALL_DIRS, retireAccountName } from "./retired-names.ts";
import { collapsePeople, expandPeople, snapshotPeople, type PersonLike, type Stored } from "./people.ts";

export interface DeletionReport {
  tenant: string;
  keyDestroyed: boolean;
  queueJobsRemoved: number;
  sessionsRevoked: number;
  /** FOL-490: the account's API keys, revoked with it. */
  keysRevoked?: number;
  filesRemoved: boolean;
  ledgerKept: number;
  /** Its team invites, pending or not — each names an address it was sent to. */
  invitesRemoved: number;
  /** FOL-469: the people the account took with it, and those it did not
   *  (they are in another account, which became their first). */
  peopleRemoved?: number;
  peopleMoved?: number;
  /** FOL-574: its public links, and the OAuth codes and tokens the install's file held for it. */
  sharesRemoved?: number;
  oauthRemoved?: number;
}

/**
 * Remove an account.
 *
 * The ledger is KEPT, on purpose. It is the record of money that moved, it
 * holds no secret — amounts, dates and run ids — and deleting the financial
 * history of a customer who has paid you is the kind of erasure that makes an
 * accountant, and in most places a regulator, unhappy. Everything that could
 * identify them is either shredded with the key or removed with their files.
 */
export async function deleteTenant(
  tenant: string,
  opts: { confirm: string; by: string },
): Promise<DeletionReport> {
  assertSafeName(tenant, "tenant");
  if (opts.confirm !== tenant) {
    // Naming it twice is the whole safety mechanism. A flag can be pasted from
    // a runbook; the account's own name has to be typed while looking at it.
    throw new Error(`refusing to delete: confirm must be exactly "${tenant}"`);
  }
  // Folders at the data root that are the install's own, not an account's (FOL-574, Codex): deleting one by
  // name would take the operator's audit and every account's settings with it.
  if (INSTALL_DIRS.has(tenant)) throw new Error(`refusing to delete: "${tenant}" is the install's own folder, not an organization`);
  const run = (fence?: Fence) => resumeDeletion(tenant, opts, fence);
  if (databaseEnabled()) return withFencedLock("organization-lifecycle:" + tenant, run, 0);
  const file = deletionFile(tenant);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ownedLike(path.dirname(file), dataRoot());
  const unlock = lockFileForProcess(file);
  try { return await run(); } finally { unlock(); }
}

async function retryCleanup(tenant: string, operation: string, work: () => Promise<unknown>) {
  for (let attempt = 0; ; attempt++) {
    try { await work(); return; }
    catch (err) {
      if (attempt === 3) {
        opsError("tenant_delete.cleanup_failed", err, { tenant, operation });
        const { addFeedback } = await import("./feedback.ts");
        await addFeedback({ tenant: platformAccount(), actor: "tenant-delete", userId: null, person: null }, {
          kind: "bug", text: `Deletion of ${tenant} stopped at ${operation} after four attempts. Resume the deletion after correcting the failure.`,
          client: { name: "platform", version: "internal" }, context: null, requestId: null,
        });
        throw err;
      }
      await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
    }
  }
}

type CleanupReport = DeletionReport & { completed?: string[] };
interface DeletionJob { startedAt?: string; phase: string; actor: string; report: CleanupReport | null }

async function resumeDeletion(tenant: string, opts: { confirm: string; by: string }, fence?: Fence): Promise<DeletionReport> {
  const file = deletionFile(tenant);
  const db = orm();
  const match = eq(organizationDeletions.tenant, tenant);
  let job: DeletionJob = { phase: "prepare", actor: opts.by, report: null };
  if (db) {
    await db.transaction(async t => {
      if (fence) await assertFence(t, fence);
      await t.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"org-delete:" + tenant}, 0))`);
      await t.insert(organizationDeletions).values({ tenant, ...job }).onConflictDoNothing();
    });
    const [saved] = await db.select().from(organizationDeletions).where(match);
    job = saved as DeletionJob;
  } else await withDataLock(() => {
    if (!accountOnRecord(tenant)) throw Object.assign(new Error(`no organization "${tenant}" on this install`), { status: 404 });
    if (fs.existsSync(file)) job = JSON.parse(fs.readFileSync(file, "utf8"));
    else {
      job.startedAt = new Date().toISOString();
      writeFileWhole(file, JSON.stringify(job));
    }
    retireAccountName(tenant, job.actor);
  });
  const checkpoint = async (phase: string, report: DeletionReport | null = null) => {
    job = { ...job, phase, report };
    if (db) await db.transaction(async t => {
      if (fence) await assertFence(t, fence);
      await t.update(organizationDeletions).set({ phase, report }).where(match);
    });
    else writeFileWhole(file, JSON.stringify(job));
  };
  if (job.phase === "prepare") {
    if (!db) await (await import("./code-containers.ts")).endTenantContainers(tenant);
    // Remove live pods before cleanup. An exhausted retry leaves the prepare
    // checkpoint in place and creates a report for the operator.
    // Pods exist only where runs are Kubernetes pods: anywhere else (a laptop,
    // a test) kubectl would reach whatever cluster its context names.
    const onK8s = process.env.FOLDRUN_RUN_ISOLATION === "k8s";
    if (onK8s && perAccountSearchEnabled()) await retryCleanup(tenant, "search pods", () => deleteSearchPod(tenant));
    if (onK8s && perAccountBrowserEnabled()) await retryCleanup(tenant, "browser pods", () => deleteBrowserPod(tenant));
    if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") await retryCleanup(tenant, "browse pods", () => deleteAccountBrowsePods(tenant));
    if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") {
      const seg = accountSegment(tenant);
      if (seg) await retryCleanup(tenant, "code pods", () => deleteAccountCodePods(seg));
    }

    // Its plan ends before anything else goes (FOL-582): no renewal, no card
    // charge, no accrual for an account being deleted. No catch: if billing
    // cannot do it (or a card charge for it still waits for Stripe's answer),
    // the delete stops here before any of its data goes, and is run again.
    const plan = await billing().accountDeleting?.(tenant);
    if (plan) opsLog("info", "tenant_delete.plan_ended", { tenant });

    // The folders it sent for agents to work on (snapshots.ts): outside its
    // `t/` prefix and not sealed with its key, so removed by name — and FIRST,
    // with no catch: if one cannot go, the delete stops before anything else is
    // destroyed, with the records still there to find them by, and is run again
    // (the folder removed below holds the file-mode index; Codex).
    await deleteTenantSnapshots(tenant);

    await checkpoint("cleanup");
  }
  // Without a database everything from here runs holding the install's people-files lock (FOL-574): the
  // web server writes keys.json, users.json, shares and OAuth codes from its own process, and a sign-up or a
  // key for this name must not land between one cleanup by name and the next (it would find the name free
  // and lose its files to the rest of this delete). Calls inside that take the lock themselves run straight
  // through. A sign-up meanwhile waits, or is told to retry.
  if (job.phase === "cleanup") {
    const cleanup = () => deleteTenantRest(tenant, job.report, report => checkpoint("cleanup", report), fence);
    const report = db ? await cleanup() : await withDataLock(cleanup);
    await checkpoint("finish", report);
  }
  if (!job.report) throw new Error("Deletion checkpoint is missing its report");
  const report = job.report;
  for (const aside of asideFolders(tenant)) {
    fs.rmSync(aside, { recursive: true, force: true });
    report.filesRemoved = true;
  }
  if (fs.existsSync(path.join(dataRoot(), tenant))) throw new Error("Organization folder still exists");
  if (db) await db.transaction(async t => {
    if (fence) await assertFence(t, fence);
    await t.insert(auditLog).values({ tenant, actor: job.actor, action: "tenant.deleted", subject: tenant, detail: {} });
    await t.delete(organizationDeletions).where(match);
  });
  else {
    await appendAudit({ t: job.startedAt ?? fs.statSync(file).mtime.toISOString(), by: job.actor, tenant, action: "tenant.deleted" }, true);
    fs.unlinkSync(file);
  }
  return report;
}

const deletingDir = () => path.join(dataRoot(), ".deleting");
/** Folders of `tenant` moved aside by a delete (this one or one that stopped before removing them). */
function asideFolders(tenant: string): string[] {
  const mine = path.join(deletingDir(), tenant);
  return fs.existsSync(mine) ? [mine] : [];
}

async function deleteTenantRest(tenant: string, saved: CleanupReport | null, persist: (report: CleanupReport) => Promise<void>, fence?: Fence): Promise<DeletionReport> {
  const report: CleanupReport = saved ?? {
    tenant,
    keyDestroyed: false,
    queueJobsRemoved: 0,
    sessionsRevoked: 0,
    filesRemoved: false,
    ledgerKept: 0,
    invitesRemoved: 0,
  };

  const completed = new Set(report.completed ?? []);
  async function step(name: string, work: () => unknown | Promise<unknown>) {
    if (completed.has(name)) return;
    if (fence && q) await assertFence(q, fence);
    await work();
    completed.add(name);
    report.completed = [...completed];
    await persist(report);
  }

  const q = orm();
  if (databaseEnabled() && q) {
    // Then, before its rows: an install that moved to Postgres keeps service-accounts.json (an import pending)
    // or its archives. Their rows for this account go under the data lock the importer holds across read,
    // insert and archive, so an import cannot bring them back; only when there is such a file, so a
    // database-only install never needs the file lock (Codex r6, r7).
    if (serviceAccountFiles().length) await withDataLock(() => scrubImportedServiceAccounts(tenant));


    // The account's queue, its sessions and its people go together or not at
    // all (FOL-469): a person whose first account this was moves on to the
    // one they joined earliest, and one with no other account goes with it. So do its API keys (revoked,
    // the rows kept for the spend and audit that name them).
    if (!completed.has("people")) await q.transaction(async t => {
      if (fence) await assertFence(t, fence);
      // Under the people lock (FOL-572), as key minting is: a mint already under way commits before the
      // key sweep below and is swept; one after it finds no person on the team and is refused.
      await t.execute(sql`select pg_advisory_xact_lock(${PEOPLE_LOCK})`);
      report.queueJobsRemoved = (await t.delete(queue).where(eq(queue.tenant, tenant)).returning({ id: queue.id })).length;

      report.sessionsRevoked = (
        await t
          .update(sessions)
          .set({ revokedAt: sql`now()` })
          .where(and(eq(sessions.tenant, tenant), isNull(sessions.revokedAt)))
          .returning({ id: sessions.id })
      ).length;

      // Its API keys too: the funnel finds a key by its hash and never asks
      // whether the account is still there (FOL-490).
      // Its service accounts (In/Out S2) hold their makers' addresses and partners' descriptions: they go,
      // tombstones included — before the keys, the order a disable takes its locks in (account row, then
      // keys), so the two never deadlock (Codex). Their keys are revoked just below.
      await t.delete(serviceAccounts).where(eq(serviceAccounts.tenant, tenant));
      report.keysRevoked = await revokeTenantKeysDb(tenant, t);
      await cancelTenantBatchRequests(t, tenant);

      // code_run (FOL-303), under the queue's own lock and after the keys are revoked: a claim before this is
      // cancelled here (free before its start; one running is stopped, charged its seconds as any cut call), and one
      // after it finds its key revoked and is refused (queueCodeJob). What it ran and printed goes; the rows stay for
      // their holds' settlement, as the ledger does.
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('code-jobs'))`);
      await t.execute(sql`
        UPDATE code_jobs SET cancel_requested = true,
          state = CASE WHEN state IN ('holding', 'queued') THEN 'cancelled' ELSE state END,
          charge_usd = CASE WHEN state IN ('holding', 'queued') THEN 0 ELSE charge_usd END,
          error = CASE WHEN state IN ('holding', 'queued') THEN 'cancelled: the organization was deleted before the command began' ELSE error END,
          finished_at = CASE WHEN state IN ('holding', 'queued') THEN now() ELSE finished_at END,
          input = '{"command":""}'::jsonb, result = NULL
        WHERE tenant = ${tenant}`);
      // Its code_execution containers end with it (their pods go with the account's code pods).
      await (await import("./code-containers.ts")).endTenantContainers(tenant, t);

      await t.execute(sql`delete from cli_logins where "grant"->>'tenant' = ${tenant}`);
      const people = await deleteTenantPeopleDb(tenant, t);
      // Its end customers' lifetime ends in the same transaction as its
      // people (plan limits slice 1b): a rollback leaves the account as it
      // was, and everything its people recorded before is fenced from the
      // name's next account (Codex s1b d9 P1 #2).
      await closeTenantTracking(tenant, t);
      report.peopleRemoved = people.removed;
      report.peopleMoved = people.moved;
      completed.add("people");
      report.completed = [...completed];
      await t.update(organizationDeletions).set({ report }).where(eq(organizationDeletions.tenant, tenant));
    });
    await step("batches", () => deleteTenantBatches(tenant));

    if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") {
      const seg = accountSegment(tenant);
      if (seg) await retryCleanup(tenant, "code pods", () => deleteAccountCodePods(seg));
    }

    // The platform's records about the account: its flows' cursors, the
    // notices sent, the links it minted, what the operator set. The audit
    // of the operator's actions stays, as every audit does.
    await step("notices", () => deleteNotices(tenant));
    await step("shares", () => deleteShares(tenant));
    await step("operator", () => deleteAdminState(tenant));

    const [l] = await q.select({ c: sql<string>`count(*)::text` }).from(ledger).where(eq(ledger.tenant, tenant));
    report.ledgerKept = Number(l.c);

    // The shred, last of the database work: once this is gone, anything of
    // theirs that survives anywhere is noise.
    await step("tenant-key", async () => { report.keyDestroyed = await destroyTenantKey(tenant); });
  } else {
    // Without a database (FOL-574) the same records are files at the data root, outside its folder: its
    // links, invites and unfinished OAuth connections, and what the operator set for it. Its keys and people
    // go last (below), so a delete stopped halfway leaves the account's own people able to see it, never an
    // empty install whose first-sign-up door opens onto its files.
    await step("queue", async () => { report.queueJobsRemoved = (await import("./queue.ts")).deleteTenantQueueFiles(tenant); });
    await step("shares", async () => { report.sharesRemoved = await deleteShares(tenant); });
    await step("invites", async () => { report.invitesRemoved = await deleteTenantInvites(tenant); });
    sweepOAuthPendingFiles(tenant);
    await step("receipts", () => {
      const dir = path.join(dataRoot(), ".http-receipts");
      if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
        if (!/^[a-f0-9]{40}\.json$/.test(name)) continue;
        const file = path.join(dir, name);
        if (cleanupRecordOwner(file) === tenant) fs.unlinkSync(file);
      }
      const notices = readRoot<Array<{ tenant: string }>>(".restore-mail.json", []);
      const kept = notices.filter(n => n.tenant !== tenant);
      if (kept.length !== notices.length) writeRoot(".restore-mail.json", kept);
      const grants = readRoot<Array<{ grant?: { tenant: string } }>>("cli-logins.json", []);
      const remaining = grants.filter(row => row.grant?.tenant !== tenant);
      if (remaining.length !== grants.length) writeRoot("cli-logins.json", remaining);
    });
    await step("operator", () => deleteAdminState(tenant));
  }

  await step("flows", () => deleteFlowState(tenant));

  // Its outbound webhook log, the mail choices made in it and the feature
  // flags set for it alone — rows with a database, files without one.
  await step("webhooks", () => deleteTenantDeliveries(tenant));
  await step("preferences", () => deleteTenantPreferences(tenant));
  await step("flags", () => deleteTenantFlags(tenant));
  await step("api-usage", () => deleteApiUsageFor(tenant));
  await step("gateway-calls", () => deleteGatewayCallsFor(tenant));
  await step("prompt-flags", () => deletePromptFlagsFor(tenant));
  await step("gateway-trace", () => deleteGatewayTraceFor(tenant));
  // The text extracted from its files, and its extraction jobs (extract.ts).
  await step("extracts", () => deleteTenantExtracts(tenant));
  // Its images and PDFs from gateway calls, waiting or read (media-reads.ts).
  await step("media", () => deleteTenantMediaReads(tenant));
  // What it chose to run its models on (foldrun's models or its own key).
  await step("model", () => deleteModelChoice(tenant));
  // Its GitHub / GitLab connections (repo-connections.ts): a name given again connects afresh.
  if (databaseEnabled()) await deleteOrganizationRepos(tenant);
  await step("connections", () => deleteTenantRepoConnections(tenant));
  // Its home brand (foldrun or CloudAgent): a name given again starts afresh.
  await step("brand", () => deleteTeamBrand(tenant));
  // Its A2A tasks: who called its published flows, and what they sent.
  await step("a2a", () => deleteTenantA2aTasks(tenant));
  await step("session-messages", () => deleteTenantSessionMessages(tenant));
  // The feedback and bug reports its people sent foldrun (feedback.ts): their words, and the person who sent them.
  await step("feedback", () => deleteTenantFeedback(tenant));
  // Its support cases, with what both sides wrote and the files they sent (support-cases.ts).
  await step("support-cases", () => deleteTenantCases(tenant));
  // Its runs' wide events (run-events.ts): ids and figures, but its own.
  await step("run-events", () => deleteTenantRunEvents(tenant));
  // Its runs, trigger log and storage index (records-pg.ts), where they are rows.
  // By whether there is a database, not by which backend is selected now:
  // rows written before FOLDRUN_RECORDS=files must not outlive the account.
  if (databaseEnabled()) await step("records", () => deleteTenantRecords(tenant));
  // Rows with no module of their own to sweep them (security review, 26 Dec 2026).
  if (databaseEnabled()) await step("leftovers", () => deleteTenantLeftovers(tenant));
  // Its end customers tracked for the plan (tracked-customers.ts), with the
  // import's checkpoints: a name given again starts afresh.
  await step("tracking", () => deleteTenantTracking(tenant));
  await step("marks", () => deleteTenantMarks(tenant));
  // Its built runtimes in the object store (runtime-archives.ts).
  if (databaseEnabled()) await step("runtime-archives", () => deleteTenantRuntimeArchives(tenant));
  // Its team invites: an address each was sent to, and a pending one must
  // not outlive the account it would join.
  await step("invites", async () => { report.invitesRemoved = await deleteTenantInvites(tenant); });
  // What billing keeps that names a person (kept Stripe events, hosted).
  await step("billing-deleted", () => retryCleanup(tenant, "billing", () => billing().accountDeleted(tenant)));

  // Its revision journal (queued changes and the files they were written to:
  // workspace text, outside the folder removed below), its history (heads,
  // revisions, operations, the pins on their manifests) and its blobs. A name
  // given to a new account later must not find any of it (8 Nov 2026).
  await dropTenantRevisions(tenant);

  const dir = path.join(dataRoot(), tenant);
  if (fs.existsSync(dir)) {
    if (databaseEnabled()) fs.rmSync(dir, { recursive: true, force: true });
    else {
      // Without a database, moved aside (one rename, under the lock) and removed after it (deleteTenant).
      // `.deleting/<tenant>/<n>`: no name grows longer than the account's own (Codex).
      if (!fs.existsSync(deletingDir())) {
        fs.mkdirSync(deletingDir(), { recursive: true });
        ownedLike(deletingDir(), dataRoot()); // a later delete run as the data's owner can still use it (Codex)
      }
      const aside = path.join(deletingDir(), tenant);
      if (!fs.existsSync(aside)) {
        fs.mkdirSync(aside);
        ownedLike(aside, dataRoot()); // the data's owner can finish a delete root began (Codex)
      }
      fs.renameSync(dir, path.join(aside, crypto.randomBytes(6).toString("hex")));
    }
    report.filesRemoved = true;
  }

  // Again, now that the folder is gone: a commit from another pod that passed
  // its guard while the account's folder still existed has left rows behind.
  await dropTenantRevisions(tenant);
  // And its plan once more (FOL-582): a grant that checked the account while
  // its folder still existed may have written a live plan since the first.
  try {
    if (await billing().accountDeleting?.(tenant)) opsLog("info", "tenant_delete.plan_ended", { tenant });
  } catch (err) {
    opsError("tenant_delete.billing_failed", err, { tenant });
  }
  // Without a database, last: its keys, people and OAuth codes and tokens (see above).
  if (!databaseEnabled()) await step("people-files", () => Object.assign(report, sweepPeopleFiles(tenant)));
  delete report.completed;
  return report;
}

/** The assistant's chats and waiting turns, its rules for end customers, its saved apps and connections, the AI
 *  apps its people let in, its secrets' checks and its restore requests. A table with a tenant that no step
 *  deletes fails tests/tenant-delete-every-table-db.test.ts. */
const LEFTOVERS = [
  "assistant_conversations", "assistant_jobs", "customer_blocks", "customer_limits", "secret_health", "restore_requests",
  "oauth_clients", "oauth_connections", "oauth_pending", "mcp_oauth_grants",
];
async function deleteTenantLeftovers(tenant: string): Promise<void> {
  await ormRequired().transaction(async (t) => {
    for (const table of LEFTOVERS) await t.execute(sql`DELETE FROM ${sql.raw(table)} WHERE tenant = ${tenant}`);
    // Codes and tokens are the install's rows: the organization is inside the record.
    await t.execute(sql`DELETE FROM mcp_oauth_tokens WHERE record->>'tenant' = ${tenant}`);
  });
}

const serviceAccountFiles = () => (fs.existsSync(dataRoot()) ? fs.readdirSync(dataRoot()).filter((n) => /^service-accounts\.json(\.imported-.*)?$/.test(n)) : []);

/** service-accounts.json (an import not done yet) and its .imported-<date> archives, without this account's
 *  rows (they name makers and partners): a later import must not bring them back (Codex r5). */
export function scrubImportedServiceAccounts(tenant: string): void {
  for (const name of serviceAccountFiles()) {
    const rows = readRoot<Array<{ tenant: string }>>(name, []);
    const kept = rows.filter((s) => s.tenant !== tenant);
    if (kept.length !== rows.length) writeRoot(name, kept);
  }
}

/** The install's people files, read whole and written back only when they changed. Absent is empty. */
function readRoot<T>(name: string, empty: T): T {
  const file = path.join(dataRoot(), name);
  if (!fs.existsSync(file)) return empty;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}
const writeRoot = (name: string, value: unknown) => writeFileWhole(path.join(dataRoot(), name), JSON.stringify(value, null, 2));

/**
 * An account's people, API keys and OAuth codes and tokens, out of the install's files (FOL-574), as the
 * database branch does with rows. Run under withDataLock.
 *
 * - keys.json: its keys go (web's file-mode delete drops a record too); nothing of them stays for a later
 *   account given the same name.
 * - users.json: its memberships end as deleteTenantPeopleDb ends them — a person who joined another account
 *   moves to the one joined earliest, one in no other account goes (people.ts collapsePeople).
 * - .mcp-oauth-tokens.json: its codes (with the grant one would have become), access and refresh tokens;
 *   .mcp-oauth-clients.json: machine clients registered for it.
 */
export function sweepPeopleFiles(tenant: string): { keysRevoked: number; peopleRemoved: number; peopleMoved: number; oauthRemoved: number } {
  const keys = readRoot<Array<{ tenant: string; revokedAt?: string | null }>>("keys.json", []);
  const keptKeys = keys.filter((k) => k.tenant !== tenant);
  if (keptKeys.length !== keys.length) writeRoot("keys.json", keptKeys);
  // Its service accounts (In/Out S2), tombstones included: they name their makers and partners.
  // The file and any .imported-<date> archives of an install that once ran on Postgres (Codex r8).
  scrubImportedServiceAccounts(tenant);

  const tokens = readRoot<Record<string, { tenant?: string }>>(".mcp-oauth-tokens.json", {});
  let oauthRemoved = 0;
  for (const [k, r] of Object.entries(tokens)) {
    if (r && r.tenant === tenant) {
      delete tokens[k];
      oauthRemoved++;
    }
  }
  if (oauthRemoved) writeRoot(".mcp-oauth-tokens.json", tokens);
  // Machine clients registered for it (an install-wide registration has no account and stays).
  const clients = readRoot<Record<string, { tenant?: string }>>(".mcp-oauth-clients.json", {});
  let clientsRemoved = 0;
  for (const [k, c] of Object.entries(clients)) {
    if (c && c.tenant === tenant) {
      delete clients[k];
      clientsRemoved++;
    }
  }
  if (clientsRemoved) writeRoot(".mcp-oauth-clients.json", clients);
  oauthRemoved += clientsRemoved;

  const stored = readRoot<Stored<PersonLike>[]>("users.json", []);
  const views = expandPeople(stored);
  const handed = snapshotPeople(views);
  const members = new Set(views.filter((v) => v.tenant === tenant).map((v) => v.id));
  const after = collapsePeople(views.filter((v) => v.tenant !== tenant), handed);
  const left = new Set(after.map((p) => p.id));
  let peopleRemoved = 0;
  for (const id of members) if (!left.has(id)) peopleRemoved++;
  const peopleMoved = stored.filter((p) => p.tenant === tenant && left.has(p.id)).length;
  // People last: the one write that frees the name for a sign-up is the last that can fail.
  if (members.size) writeRoot("users.json", after);

  return { keysRevoked: keys.filter((k) => k.tenant === tenant && !k.revokedAt).length, peopleRemoved, peopleMoved, oauthRemoved };
}

/** Outbound OAuth connections it had started and not finished (oauth-connect.ts parks each in a file). */
function sweepOAuthPendingFiles(tenant: string): void {
  const dir = path.join(dataRoot(), ".oauth-pending");
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const file = path.join(dir, f);
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // consumed meanwhile
      throw err; // one this process cannot read could be its own: the delete stops (Codex)
    }
    let owner: string | undefined;
    try {
      owner = (JSON.parse(text) as { tenant?: string }).tenant;
    } catch {
      continue; // not a record: oauth-connect's own sweep removes it
    }
    if (owner === tenant) fs.rmSync(file, { force: true }); // a failure to remove one is the delete's failure
  }
}

/** Without a database: is there anything of `tenant` on this install (its folder, a delete of it under way,
 *  its name retired, a person or a key of it)? */
function accountOnRecord(tenant: string): boolean {
  if (fs.existsSync(path.join(dataRoot(), tenant)) || fs.existsSync(path.join(deletingDir(), tenant)) || accountNameRetired(tenant)) return true;
  const rows = (file: string): Array<{ tenant?: unknown }> => {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dataRoot(), file), "utf8"));
      return Array.isArray(v) ? v : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  };
  const named = (r: { tenant?: unknown }) => r.tenant === tenant;
  return rows("keys.json").some(named) || expandPeople(readRoot<Stored<PersonLike>[]>("users.json", [])).some((v) => v.tenant === tenant);
}
