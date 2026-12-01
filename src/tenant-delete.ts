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

import { deleteTenantMediaReads } from "./media-reads.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { orm, databaseEnabled } from "./db.ts";
import { auditLog, ledger, queue, sessions } from "./schema.ts";
import { deleteModelChoice } from "./model-choice.ts";
import { deleteFlowState } from "./flow-state.ts";
import { deleteNotices } from "./notices.ts";
import { deleteShares } from "./shares.ts";
import { deleteAdminState } from "./admin.ts";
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
import { deleteGatewayTraceFor } from "./gateway-trace.ts";
import { deleteTenantInvites } from "./invites.ts";
import { deleteTenantA2aTasks } from "./a2a-tasks.ts";
import { deleteTenantSessionMessages } from "./session-messages.ts";
import { deleteTenantRunEvents } from "./run-events.ts";
import { billing } from "./billing.ts";
import { dropTenantRevisions } from "../../foldrun-core/src/workspace-revisions.ts";
import { deleteTenantSnapshots } from "./snapshots.ts";
import { deleteTenantRecords } from "./records-pg.ts";
import { deleteTenantMarks } from "./marks.ts";
import { deleteTenantRuntimeArchives } from "./runtime-archives.ts";
import { deleteTenantExtracts } from "./extract.ts";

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

  // The account's search and browser pods, if it has them right now. Best
  // effort and first: they hold nothing of theirs, but they are running
  // processes with their name on them, and the reaper would otherwise bill
  // a deleted account.
  if (perAccountSearchEnabled()) await deleteSearchPod(tenant).catch(() => {});
  if (perAccountBrowserEnabled()) await deleteBrowserPod(tenant).catch(() => {});
  if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") await deleteAccountBrowsePods(tenant).catch(() => {});
  if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") {
    const seg = accountSegment(tenant);
    if (seg) await deleteAccountCodePods(seg).catch((err) => opsError("tenant_delete.code_pods_failed", err, { tenant }));
  }

  // The folders it sent for agents to work on (snapshots.ts): outside its
  // `t/` prefix and not sealed with its key, so removed by name — and FIRST,
  // with no catch: if one cannot go, the delete stops before anything else is
  // destroyed, with the records still there to find them by, and is run again
  // (the folder removed below holds the file-mode index; Codex).
  await deleteTenantSnapshots(tenant);

  const report: DeletionReport = {
    tenant,
    keyDestroyed: false,
    queueJobsRemoved: 0,
    sessionsRevoked: 0,
    filesRemoved: false,
    ledgerKept: 0,
    invitesRemoved: 0,
  };

  const q = orm();
  if (databaseEnabled() && q) {
    // Audited BEFORE anything is destroyed, so the record of who did this
    // survives even if a later step fails halfway.
    await q.insert(auditLog).values({ tenant, actor: opts.by, action: "tenant.deleted", subject: tenant, detail: {} });

    // The account's queue, its sessions and its people go together or not at
    // all (FOL-469): a person whose first account this was moves on to the
    // one they joined earliest, and one with no other account goes with it. So do its API keys (revoked,
    // the rows kept for the spend and audit that name them).
    await q.transaction(async (t) => {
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
      report.keysRevoked = await revokeTenantKeysDb(tenant, t);

      // code_run (FOL-303), under the queue's own lock and after the keys are revoked: a claim before this is
      // cancelled here (free before its start; one running is stopped, charged its seconds as any cut call), and one
      // after it finds its key revoked and is refused (queueCodeJob). What it ran and printed goes; the rows stay for
      // their holds' settlement, as the ledger does.
      await t.execute(sql`SELECT pg_advisory_xact_lock(hashtext('code-jobs'))`);
      await t.execute(sql`
        UPDATE code_jobs SET cancel_requested = true,
          state = CASE WHEN state IN ('holding', 'queued') THEN 'cancelled' ELSE state END,
          charge_usd = CASE WHEN state IN ('holding', 'queued') THEN 0 ELSE charge_usd END,
          error = CASE WHEN state IN ('holding', 'queued') THEN 'cancelled: the account was deleted before the command began' ELSE error END,
          finished_at = CASE WHEN state IN ('holding', 'queued') THEN now() ELSE finished_at END,
          input = '{"command":""}'::jsonb, result = NULL
        WHERE tenant = ${tenant}`);

      const people = await deleteTenantPeopleDb(tenant, t);
      report.peopleRemoved = people.removed;
      report.peopleMoved = people.moved;
    });

    if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") {
      const seg = accountSegment(tenant);
      if (seg) await deleteAccountCodePods(seg).catch((err) => opsError("tenant_delete.code_pods_failed", err, { tenant }));
    }

    // The platform's records about the account: its flows' cursors, the
    // notices sent, the links it minted, what the operator set. The audit
    // of the operator's actions stays, as every audit does.
    await deleteFlowState(tenant);
    await deleteNotices(tenant);
    await deleteShares(tenant);
    await deleteAdminState(tenant);

    const [l] = await q.select({ c: sql<string>`count(*)::text` }).from(ledger).where(eq(ledger.tenant, tenant));
    report.ledgerKept = Number(l.c);

    // The shred, last of the database work: once this is gone, anything of
    // theirs that survives anywhere is noise.
    report.keyDestroyed = await destroyTenantKey(tenant);
  }

  // Its outbound webhook log, the mail choices made in it and the feature
  // flags set for it alone — rows with a database, files without one.
  await deleteTenantDeliveries(tenant).catch(() => {});
  await deleteTenantPreferences(tenant).catch(() => {});
  await deleteTenantFlags(tenant).catch(() => {});
  await deleteApiUsageFor(tenant).catch(() => {});
  await deleteGatewayCallsFor(tenant).catch(() => {});
  await deleteGatewayTraceFor(tenant).catch(() => {});
  // The text extracted from its files, and its extraction jobs (extract.ts).
  await deleteTenantExtracts(tenant).catch(() => {});
  // Its images and PDFs from gateway calls, waiting or read (media-reads.ts).
  await deleteTenantMediaReads(tenant).catch(() => {});
  // What it chose to run its models on (foldrun's models or its own key).
  await deleteModelChoice(tenant).catch(() => {});
  // Its A2A tasks: who called its published flows, and what they sent.
  await deleteTenantA2aTasks(tenant).catch(() => {});
  await deleteTenantSessionMessages(tenant).catch(() => {});
  // Its runs' wide events (run-events.ts): ids and figures, but its own.
  await deleteTenantRunEvents(tenant).catch(() => {});
  // Its runs, trigger log and storage index (records-pg.ts), where they are rows.
  // By whether there is a database, not by which backend is selected now:
  // rows written before FOLDRUN_RECORDS=files must not outlive the account.
  if (databaseEnabled()) await deleteTenantRecords(tenant);
  deleteTenantMarks(tenant);
  // Its built runtimes in the object store (runtime-archives.ts).
  if (databaseEnabled()) await deleteTenantRuntimeArchives(tenant);
  // Its team invites: an address each was sent to, and a pending one must
  // not outlive the account it would join.
  report.invitesRemoved = await deleteTenantInvites(tenant).catch((err) => {
    opsError("tenant_delete.invites_failed", err, { tenant });
    return 0;
  });
  // What billing keeps that names a person (kept Stripe events, hosted).
  await billing().accountDeleted(tenant).catch((err) => opsError("tenant_delete.billing_failed", err, { tenant }));

  // Its revision journal (queued changes and the files they were written to:
  // workspace text, outside the folder removed below), its history (heads,
  // revisions, operations, the pins on their manifests) and its blobs. A name
  // given to a new account later must not find any of it (8 Nov 2026).
  try {
    await dropTenantRevisions(tenant);
  } catch (err) {
    opsError("tenant_delete.journal_failed", err, { tenant });
  }

  const dir = path.join(dataRoot(), tenant);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    report.filesRemoved = true;
  }
  // Again, now that the folder is gone: a commit from another pod that passed
  // its guard while the account's folder still existed has left rows behind.
  try {
    await dropTenantRevisions(tenant);
  } catch (err) {
    opsError("tenant_delete.journal_failed", err, { tenant });
  }
  return report;
}
