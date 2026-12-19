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

import { closeTenantTracking, deleteTenantTracking } from "./tracked-customers.ts";
import { deleteTenantMediaReads } from "./media-reads.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { orm, databaseEnabled } from "./db.ts";
import { organizationRepos, organizationRepoOutbox, auditLog, ledger, queue, serviceAccounts, sessions } from "./schema.ts";
import { deleteModelChoice } from "./model-choice.ts";
import { deleteTenantRepoConnections } from "./repo-connections.ts";
import { deleteTeamBrand } from "./team-brand.ts";
import { deleteFlowState } from "./flow-state.ts";
import { deleteNotices } from "./notices.ts";
import { deleteShares } from "./shares.ts";
import { appendAudit, deleteAdminState } from "./admin.ts";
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
import { cancelTenantBatchRequests, deleteTenantBatches } from "./message-batches.ts";
import { deleteTenantInvites } from "./invites.ts";
import { deleteTenantA2aTasks } from "./a2a-tasks.ts";
import { deleteTenantSessionMessages } from "./session-messages.ts";
import { deleteTenantFeedback } from "./feedback.ts";
import { deleteTenantRunEvents } from "./run-events.ts";
import { billing } from "./billing.ts";
import { dropTenantRevisions } from "../../foldrun-core/src/workspace-revisions.ts";
import { deleteTenantSnapshots } from "./snapshots.ts";
import { deleteTenantRecords } from "./records-pg.ts";
import { deleteTenantMarks } from "./marks.ts";
import { deleteTenantRuntimeArchives } from "./runtime-archives.ts";
import { deleteTenantExtracts } from "./extract.ts";
import { ownedLike, withDataLock, writeFileWhole } from "./data-lock.ts";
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
  // Without a database, audited before anything is destroyed (with one, the row below, as before).
  // And its name retired (retired-names.ts), under the lock a sign-up takes, so no new account is given it
  // while this runs, after it stops halfway, or later, when a request authorized for this one lands.
  if (!databaseEnabled()) {
    // Only a name this install has: retiring one it never had would shut a fresh install's setup door
    // (retired-names.ts anyAccountRetired; Codex). A rerun of a delete finds the name retired already.
    await withDataLock(() => {
      if (!accountOnRecord(tenant)) throw Object.assign(new Error(`no organization "${tenant}" on this install`), { status: 404 });
    });
    await appendAudit({ t: new Date().toISOString(), by: opts.by, tenant, action: "tenant.deleted" });
    await withDataLock(() => retireAccountName(tenant, opts.by));
    // Its code_execution containers end (the database's are ended in the deletion's transaction).
    await (await import("./code-containers.ts")).endTenantContainers(tenant);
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

  // Without a database everything from here runs holding the install's people-files lock (FOL-574): the
  // web server writes keys.json, users.json, shares and OAuth codes from its own process, and a sign-up or a
  // key for this name must not land between one cleanup by name and the next (it would find the name free
  // and lose its files to the rest of this delete). Calls inside that take the lock themselves run straight
  // through. A sign-up meanwhile waits, or is told to retry.
  if (databaseEnabled()) return deleteTenantRest(tenant, opts);
  const report = await withDataLock(() => deleteTenantRest(tenant, opts));
  // Its folder, moved aside under the lock, is removed outside it: a large one must not keep every other
  // account's sign-ups and keys waiting (Codex). Aside under its own name, so a delete stopped here is
  // finished by running it again.
  for (const aside of asideFolders(tenant)) {
    fs.rmSync(aside, { recursive: true, force: true });
    report.filesRemoved = true;
  }
  return report;
}

const deletingDir = () => path.join(dataRoot(), ".deleting");
/** Folders of `tenant` moved aside by a delete (this one or one that stopped before removing them). */
function asideFolders(tenant: string): string[] {
  const mine = path.join(deletingDir(), tenant);
  return fs.existsSync(mine) ? [mine] : [];
}

async function deleteTenantRest(tenant: string, opts: { confirm: string; by: string }): Promise<DeletionReport> {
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
    // Then, before its rows: an install that moved to Postgres keeps service-accounts.json (an import pending)
    // or its archives. Their rows for this account go under the data lock the importer holds across read,
    // insert and archive, so an import cannot bring them back; only when there is such a file, so a
    // database-only install never needs the file lock (Codex r6, r7).
    if (serviceAccountFiles().length) await withDataLock(() => scrubImportedServiceAccounts(tenant));


    // The account's queue, its sessions and its people go together or not at
    // all (FOL-469): a person whose first account this was moves on to the
    // one they joined earliest, and one with no other account goes with it. So do its API keys (revoked,
    // the rows kept for the spend and audit that name them).
    await q.transaction(async t => {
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

      const people = await deleteTenantPeopleDb(tenant, t);
      // Its end customers' lifetime ends in the same transaction as its
      // people (plan limits slice 1b): a rollback leaves the account as it
      // was, and everything its people recorded before is fenced from the
      // name's next account (Codex s1b d9 P1 #2).
      await closeTenantTracking(tenant, t);
      report.peopleRemoved = people.removed;
      report.peopleMoved = people.moved;
    });
    await deleteTenantBatches(tenant);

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
  } else {
    // Without a database (FOL-574) the same records are files at the data root, outside its folder: its
    // links, invites and unfinished OAuth connections, and what the operator set for it. Its keys and people
    // go last (below), so a delete stopped halfway leaves the account's own people able to see it, never an
    // empty install whose first-sign-up door opens onto its files.
    report.sharesRemoved = await deleteShares(tenant);
    report.invitesRemoved = await deleteTenantInvites(tenant);
    sweepOAuthPendingFiles(tenant);
    await deleteAdminState(tenant);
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
  // Its GitHub / GitLab connections (repo-connections.ts): a name given again connects afresh.
  if (databaseEnabled()) await orm()!.transaction(async db => {
    await db.delete(organizationRepoOutbox).where(eq(organizationRepoOutbox.tenant, tenant));
    await db.delete(organizationRepos).where(eq(organizationRepos.tenant, tenant));
  });
  await deleteTenantRepoConnections(tenant).catch((err) => opsError("tenant_delete.repo_connections_failed", err, { tenant }));
  // Its home brand (foldrun or CloudAgent): a name given again starts afresh.
  await deleteTeamBrand(tenant).catch(() => {});
  // Its A2A tasks: who called its published flows, and what they sent.
  await deleteTenantA2aTasks(tenant).catch(() => {});
  await deleteTenantSessionMessages(tenant).catch(() => {});
  // The feedback and bug reports its people sent foldrun (feedback.ts): their words, and the person who sent them.
  await deleteTenantFeedback(tenant).catch((err) => opsError("tenant_delete.feedback_failed", err, { tenant }));
  // Its runs' wide events (run-events.ts): ids and figures, but its own.
  await deleteTenantRunEvents(tenant).catch(() => {});
  // Its runs, trigger log and storage index (records-pg.ts), where they are rows.
  // By whether there is a database, not by which backend is selected now:
  // rows written before FOLDRUN_RECORDS=files must not outlive the account.
  if (databaseEnabled()) await deleteTenantRecords(tenant);
  // Its end customers tracked for the plan (tracked-customers.ts), with the
  // import's checkpoints: a name given again starts afresh.
  await deleteTenantTracking(tenant);
  deleteTenantMarks(tenant);
  // Its built runtimes in the object store (runtime-archives.ts).
  if (databaseEnabled()) await deleteTenantRuntimeArchives(tenant);
  // Its team invites: an address each was sent to, and a pending one must
  // not outlive the account it would join.
  report.invitesRemoved += await deleteTenantInvites(tenant).catch((err) => {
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
  try {
    await dropTenantRevisions(tenant);
  } catch (err) {
    opsError("tenant_delete.journal_failed", err, { tenant });
  }
  // And its plan once more (FOL-582): a grant that checked the account while
  // its folder still existed may have written a live plan since the first.
  try {
    if (await billing().accountDeleting?.(tenant)) opsLog("info", "tenant_delete.plan_ended", { tenant });
  } catch (err) {
    opsError("tenant_delete.billing_failed", err, { tenant });
  }
  // Without a database, last: its keys, people and OAuth codes and tokens (see above).
  if (!databaseEnabled()) Object.assign(report, sweepPeopleFiles(tenant));
  return report;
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
