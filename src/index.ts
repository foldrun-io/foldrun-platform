// @foldrun/platform — the engine that runs foldrun on a server.
//
// Source-available (FSL-1.1-ALv2, LICENSE). @foldrun/core is the format, the
// runner and the checks; this package is the queue and its worker, pods on a
// cluster or containers on one machine, per-account keys, branch previews,
// share links, tenancy and roles. foldrun's hosted billing is reached only
// through billing.ts. It imports core by sibling path — the repos sit side
// by side and the layout is the wiring — and plugs into it through core's
// platform.ts. Core never imports this.
//
// registerPlatform() below is the one call a platform process must make at
// boot, before anything runs a step or reads a secret. A process that does
// not is a local install, which is the safe failure.

import { markCollecting } from "./collect-mark.ts";
import { pgReuseStore } from "./step-reuse-pg.ts";
import { localReuseStore } from "../../foldrun-core/src/step-reuse.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { materialiseGallery } from "./gallery.ts";
import { edition } from "./ledger.ts";
import { bedrockCost } from "./bedrock-catalogue.ts";
import { servedRouteOf } from "./model-usage.ts";
import { billing, type OperatorWaive } from "./billing.ts";
import { registerPlatform, hostUrlProblem } from "../../foldrun-core/src/platform.ts";
import { teamMailFace } from "./team-brand.ts";
import { platformExtractHooks } from "./extract.ts";
import { INSTALL_MARKER } from "../../foldrun-core/src/layout.ts";
import { setSecretHealthStore } from "../../foldrun-core/src/secret-health.ts";
import { setVaultStore } from "../../foldrun-core/src/secrets.ts";
import { pgVaultStore } from "./vault-pg.ts";
import { databaseEnabled, db } from "./db.ts";
import { pgRecords, recordsInDatabase } from "./records-pg.ts";
import { enqueueLocalRevision } from "./organization-repo-source.ts";
import { pgRevisionStore } from "./revision-store-pg.ts";
import { pgBlobPins } from "./blob-pins.ts";
import { blobStore } from "../../foldrun-core/src/blob-store.ts";
import { pgJournalStore } from "./journal-pg.ts";
import { pgSweepMarks } from "./sweep-marks-pg.ts";
import { setOutboundNotificationGuard } from "../../foldrun-core/src/notify.ts";
import { setSecretInheritanceGuard } from "../../foldrun-core/src/secrets.ts";
import { setMovedSkillIds } from "../../foldrun-core/src/api-skills.ts";
import { moveSetup, moveSetupAllowsNotifications, moveSetupAllowsOutbound } from "./project-move-setup.ts";
import { setInboundGeneration } from "../../foldrun-core/src/inbound.ts";
import { assertProjectMoveAccess, projectMoveGeneration, ProjectMoving } from "./project-move-fence.ts";
import { projectOperation } from "./project-lifecycle.ts";
import { setFilePublicationGuard } from "../../foldrun-core/src/storage.ts";
import { setSourceWriteGuard } from "../../foldrun-core/src/source-lock.ts";
import { syncFromHeads, setRevisionBackend, flushRevisions } from "../../foldrun-core/src/workspace-revisions.ts";
import { setRunOutputsBackend } from "../../foldrun-core/src/run-outputs.ts";
import { pgRunOutputStore } from "./run-outputs-pg.ts";
import { secretHealthDbStore } from "./secret-health-db.ts";
import { enqueueFlowRun, enqueueResume } from "./queue.ts";
import { sandboxComputeCaps } from "./limits.ts";
import { runStepInK8s, killRunPods, killRunPodsAsync, killRunPod, killOrphanPods, roomCheckK8s } from "./run-k8s.ts";
import { syncPublicShares } from "./shares.ts";
import { tenantKey } from "./tenant-keys.ts";
import { egressHooks } from "./egress-proxy.ts";
import { markScheduleDirty } from "./scheduler.ts";
import { runComputeMeter, runMeter, workspaceDir, type RunRecord } from "../../foldrun-core/src/store.ts";
import { budgetTokenSpend } from "../../foldrun-core/src/run-budget.ts";
import { admitTrigger, rollbackTrigger } from "./trigger-gate.ts";
import { noteOAuthRefresh } from "./oauth-connections.ts";
import { connectPublic as connectTcpPublic, fetchPublic, refuseInternalUrl } from "./ssrf.ts";
import { connectPublic } from "./ws-connect.ts";
import { deliverWebhook, publishSubscriptionEvent } from "./webhook-deliveries.ts";
import { mailAllowed } from "./email-preferences.ts";
import { platformKeyAllowedFor, setting, settingText, walletBedrockEnabled } from "./settings.ts";
import { modelSupplyFor, ownModelKeysOn, supplyTiers } from "./model-choice.ts";
import { supplyFamilyModels } from "../../foldrun-core/src/model-supply.ts";
import { confinesBrowsing, holdsRunHosts, wallsRestrictedSteps } from "./browse-confine.ts";
import { setMirrorGate, setLocalDiskGate, setMirrorIncarnation } from "../../foldrun-core/src/mirror-base.ts";
import { setCallsBackend } from "../../foldrun-core/src/captured-calls.ts";

let installed = false;

/**
 * Where this process keeps its copy of the gallery (the built-in tools, made
 * from code on every boot). In Kubernetes each pod keeps its own on local
 * scratch (/tmp): runs get it copied in by the worker (run-k8s.ts), never
 * through a shared disk, so it need not sit on EFS (FOL-126 gap, 12 Nov
 * 2026). Anywhere else — Compose, where run containers mount host paths; a
 * laptop — it stays under the data root.
 */
export function galleryRootFor(env: NodeJS.ProcessEnv = process.env, root = (): string => dataRoot()): string {
  if (env.KUBERNETES_SERVICE_HOST) return path.join(os.tmpdir(), "foldrun-gallery");
  return path.join(root(), "gallery");
}

/** The run with every step that used time read as over: one a loop wound back to pending still spent its seconds. */
const asRan = (run: RunRecord): RunRecord => ({
  ...run,
  steps: run.steps.map((s) => ((s.computeSecs ?? 0) > 0 && s.status !== "completed" && s.status !== "failed" && !s.carriedFrom ? { ...s, status: "completed" as const } : s)),
});

/** What a run has used and is charged when it ends: its compute and traffic. The gateway charges its models apart. */
export function usedSoFarUsd(run: RunRecord, waive: OperatorWaive | null): number {
  const ran = asRan(run);
  return billing().price({ ...runMeter(ran), compute: runComputeMeter(ran) }, waive, run.pricing ?? null).totalUsd;
}

/** Plug the platform into core. Idempotent. */
export function installPlatform(): void {
  if (installed) return;
  installed = true;
  // The built-in tools, on disk where every account's runs can read them.
  // Written every boot so a gallery change ships with the deploy; an
  // account's own library copies shadow these by name.
  // The installation's marker at the data root, so the CLI run against this
  // data directory knows it is an installation (layout.ts). keys.json used
  // to be that marker; keys now live in the database.
  try {
    const marker = path.join(dataRoot(), INSTALL_MARKER);
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, "");
  } catch (err) {
    opsError("platform.install_marker_not_written", err, {}, "warn");
  }
  const galleryRoot = galleryRootFor();
  try {
    materialiseGallery(galleryRoot);
  } catch (err) {
    opsError("platform.gallery_not_materialised", err, {}, "warn");
  }
  // Credential health: one atomic upsert per use in Postgres, where a file
  // shared by several pods lost updates. Without a database, the file.
  if (databaseEnabled()) setSecretHealthStore(secretHealthDbStore);
  // The vault's scopes as rows (FOL-126 phase 6), when `secrets.store` is on.
  if (databaseEnabled()) setVaultStore(pgVaultStore(() => setting("secrets.store") === true, () => setting("secrets.mirror") !== false));
  setFilePublicationGuard((tenant, project) => { if (projectOperation(tenant, project)) throw new ProjectMoving(); });
  setSourceWriteGuard(async (tenant, scope) => {
    if (scope !== "@library" && await assertProjectMoveAccess(tenant, scope, true) === "moved_target") await syncFromHeads(tenant, scope);
  });
  // Workspace revisions (FOL-126 phase 3b): with a database the store is
  // wired, but nothing happens until the operator turns `revisions.journal`
  // on (settings.ts; FOLDRUN_REVISIONS=1 is the same switch from the
  // environment). Then every write is also committed as a revision — written
  // to the journal on disk first, committed in the background, replayed at
  // boot — and `revisions.read` additionally serves reads from heads. Both
  // are read per call, so a change takes effect within a settings poll.
  if (databaseEnabled()) {
    // Folders as a copy of the heads (revisions.mirror), on the roles that
    // hold workspace folders at all; read per call.
    // Only a pod whose data root is its own disk (FOLDRUN_DATA_LOCAL=1, set
    // with the emptyDir): on the shared volume every pod would write the same
    // files at once.
    // Whether this pod's data root is its own disk at all, mirror or not: a
    // folder missing or stale there says nothing, so the reconcile, the
    // orphan sweep and the journal recovery do not act on one (Kousha's
    // review, 14 Nov 2026).
    setInboundGeneration(projectMoveGeneration);
    setMirrorIncarnation(projectMoveGeneration);
    setMovedSkillIds((tenant, scope) => moveSetup(tenant, scope)?.skillIds);
    setOutboundNotificationGuard(moveSetupAllowsNotifications);
    setSecretInheritanceGuard(moveSetupAllowsOutbound);
    setLocalDiskGate(() => process.env.FOLDRUN_DATA_LOCAL === "1");
    setMirrorGate(() => process.env.FOLDRUN_DATA_LOCAL === "1" && ["web", "worker", "assistant", "all"].includes(process.env.FOLDRUN_ROLE ?? "all") && setting("revisions.journal") === true && setting("revisions.read") === true && setting("revisions.mirror") === true);
    setRevisionBackend(
      { blobs: blobStore(), revisions: pgRevisionStore(), pins: pgBlobPins() },
      {
        localRevision: enqueueLocalRevision,
        journal: () => setting("revisions.journal") === true,
        read: () => setting("revisions.read") === true,
        // How many state/ checkpoints stay (state-retention.ts); read per call.
        // Where "first seen without a folder" is kept, so the boot reconcile can
        // remove the history of workspaces deleted before the delete took it.
        sweepMarks: pgSweepMarks(),
        stateRetention: () => ({ keep: Number(setting("revisions.state_keep") ?? 100), days: Number(setting("revisions.state_days") ?? 30) }),
        // The journal's entries are rows, not files on the shared volume
        // (FOL-126 phase 4); what the volume still holds from before is
        // replayed at boot. With FOLDRUN_RECORDS=files there is no sync
        // bridge to ask, so the files stay.
        ...(recordsInDatabase() ? { journalStore: pgJournalStore() } : {}),
      },
    );
    // Run outputs (FOL-126 phase 5): published to the object store when a run
    // ends, behind `runs.outputs_store` (off = copied to the volume, as before).
    // Read per call, so a change takes effect for the next run to finish.
    // Captured tool calls (FOL-126 phase 7, step 2): one blob each, indexed by
    // a step-state row, behind `runs.calls_store` (the records port's
    // callsStoreOn). Until 13 Nov 2026 nothing registered it, so the switch
    // fell back to the run folder on every call.
    setCallsBackend({ blobs: blobStore(), revisions: pgRevisionStore(), pins: pgBlobPins() });
    setRunOutputsBackend({
      blobs: blobStore(),
      pins: pgBlobPins(),
      store: pgRunOutputStore(),
      enabled: () => setting("runs.outputs_store") === true,
      fileMaxBytes: () => Number(setting("runs.output_file_mb") ?? 64) * 1048576,
      runMaxBytes: () => Number(setting("runs.output_run_mb") ?? 512) * 1048576,
    });
    process.once("beforeExit", () => void flushRevisions());
  }
  registerPlatform({
    sandboxComputeCaps,
    // Runs, the run index, the trigger log and the storage file index are
    // rows where there is a database (FOL-126 phase 2) — per workspace, as
    // the routing every process shares says (records-routing.ts, FOL-152).
    // Registered in BOTH modes: with FOLDRUN_RECORDS=files this process never
    // starts a move, but a workspace another process moved is rows here too.
    ...(databaseEnabled() ? { records: pgRecords({ stepStateOn: () => setting("runs.step_state_store") === true, callsStoreOn: () => setting("runs.calls_store") === true, docsOn: () => setting("records.docs_store") === true }) } : {}),
    galleryDir: () => galleryRoot,
    // A CloudAgent team's mail wears CloudAgent's face (owner, 6 Dec 2026):
    // its sender, links on CloudAgent's address, `cloudagent` in a command. A
    // foldrun team's: none, so core sends exactly what it always did.
    mailFace: teamMailFace,
    // FOL-713 step 6, slice 4: how long one run may be active, fixed when it
    // is first driven (core RunRecord.runLength). Nothing where no plan
    // limits hold (self-hosting, limits off, an exempt account).
    runLength: async (tenant) => (await import("./plan-limits.ts")).planRunLength(tenant),
    // Hosted or self-hosted — the one predicate the dashboard's commercial
    // surfaces ask. Decided by configuration, never by which build this is.
    edition,
    enqueueFlowRun,
    // FOL-796: its enqueueFlowRun asks an automatic start's run.before hooks inside admission.
    asksStartHooks: true,
    enqueueResume,
    // `budget:` against the whole bill. runMeter counts only steps that
    // finished, which is exactly the granularity the cap is checked at —
    // between groups, where every earlier step has its seconds recorded.
    // A step's second model (tools: [debate, review], FOL-444) is metered where it was called, so not in the
    // bill above; it is spent all the same, so the budget counts it (carried steps spent theirs elsewhere).
    // Credits gone: the step under way finishes, no new one starts (owner, 30 Dec 2026; FOL-445).
    stepMayStart: async ({ tenant, run }) => {
      const b = billing();
      if (!b.enabled() || !b.stepRefusal) return null;
      try {
        return await b.stepRefusal(tenant, usedSoFarUsd(run, await b.waive(tenant, run.pricing ?? null)), run.startedAt);
      } catch (err) {
        // Money that cannot be read just now ends nobody's run.
        opsError("run.step_credit_check_failed", err, { tenant, runId: run.id });
        return null;
      }
    },
    runSpend: (run) =>
      billing().price(runMeter(run), null, run.pricing ?? null).totalUsd +
      run.steps.reduce((sum, s) => sum + (s.carriedFrom ? 0 : (s.sideCostUsd ?? 0)), 0),
    // FOL-669: what a run's budget gate reads — payer-independent. The bill
    // above leaves out tokens foldrun's gateway meters itself and an
    // account's own key; a budget over "AI per build" counts every step's
    // tokens at the list price whoever pays, and its second model
    // (budgetTokenSpend), plus compute and traffic as the bill prices them,
    // with the bill's token part zeroed so nothing is counted twice. A step a
    // loop wound back to pending still spent its seconds.
    // The console's credits rate (billing.credits_per_usd), for every surface
    // that shows an amount; unset shows dollars.
    // Unset, the hosted build's own credit (its meter rates' creditUsd), so
    // the balance, the budget and the Usage page never show two rates
    // (Codex FOL-669 r4); a build without billing shows dollars.
    creditsPerUsd: () => {
      const v = setting("billing.credits_per_usd");
      if (typeof v === "number" && v > 0) return v;
      const c = billing().meterRates?.()?.creditUsd;
      return typeof c === "number" && c > 0 ? Math.round((1 / c) * 1e6) / 1e6 : null;
    },
    budgetSpend: (run) => {
      const ran = asRan(run);
      // The compute meter too, as settlement prices it (reserved cores, GiB, disk).
      return billing().price({ ...runMeter(ran), compute: runComputeMeter(ran), tokenCostUsd: 0 }, null, run.pricing ?? null).totalUsd + budgetTokenSpend(run);
    },
    // What a token costs on the console's price list, for a step on the
    // platform's credential to count its spend against its ceiling: without
    // it the runner guessed from the model's name, and priced a model the
    // guess did not know at a fallback rate (FOL-460). Per token; the list is
    // per million.
    modelPrice: (provider, model, route) => {
      // Before the margin: what is charged from it adds the margin once. An offer's
      // `price` is its selling rate, so its cost. Claude's where Bedrock served it or,
      // not known, while the door would use it: Anthropic's own API costs the list price.
      const onBedrock = provider !== "anthropic" || (route ? route === "bedrock" : walletBedrockEnabled());
      const p = (onBedrock ? bedrockCost(provider, model) : null) ?? billing().modelPrice?.(provider, model);
      if (!p) return null;
      return {
        input: p.inputPerMTok / 1e6,
        output: p.outputPerMTok / 1e6,
        // A cache price the list leaves null is charged at the input price
        // at the door (model-gateway.ts costOf); counted the same here.
        cacheRead: (p.cacheReadPerMTok ?? p.inputPerMTok) / 1e6,
        cacheWrite: (p.cacheWritePerMTok ?? p.inputPerMTok) / 1e6,
        // A longer prompt's card (FOL-604), so a step's ceiling counts a
        // long Haiku 5.5 call at what the door charges for it.
        ...(p.over
          ? { over: { overPromptTokens: p.over.overPromptTokens, input: p.over.inputPerMTok / 1e6, output: p.over.outputPerMTok / 1e6, cacheRead: (p.over.cacheReadPerMTok ?? p.over.inputPerMTok) / 1e6, cacheWrite: (p.over.cacheWritePerMTok ?? p.over.inputPerMTok) / 1e6 } }
          : {}),
      };
    },
    servedRoute: (tenant, runId, meter) => servedRouteOf(tenant, runId, meter),
    // idempotency:, throttle:, debounce:, disable_after: — all four need
    // state that outlives one delivery, which is a platform thing to hold.
    admitTrigger: (tenant, workspace, flow, opts) => admitTrigger(tenant, workspace, flow, opts),
    rollbackTrigger: (tenant, workspace, flow, opts) => rollbackTrigger(tenant, workspace, flow, opts),
    isolation: { k8s: runStepInK8s },
    // k8s can hold a snapshot step (Part B3: staging, patch, outputs-only copy-back).
    holdsSnapshot: (isolation) => isolation === "k8s",
    // A run's inputs (FOL-163): staged into the pod, never copied back.
    holdsInputs: (isolation) => isolation === "k8s",
    // FOL-668: run-k8s stages a reuse: step's pinned files alone.
    holdsPinned: (isolation) => isolation === "k8s",
    // FOL-668: kept answers in the database when there is one; beside the runs when not (core's default).
    reuse: {
      get: (tenant, workspace, key) => (db() ? pgReuseStore().get(tenant, workspace, key) : localReuseStore(workspaceDir(tenant, workspace)).get(key)),
      put: (tenant, workspace, entry) => (db() ? pgReuseStore().put(tenant, workspace, entry) : localReuseStore(workspaceDir(tenant, workspace)).put(entry)),
    },
    // run: command steps (FOL-667): the pod runs core's own driver, which runs input.command and reports its exit.
    runsCommands: (isolation) => isolation === "k8s",
    // ...with `<file>.txt` beside the media ones, when this install has the
    // extraction pods (FOLDRUN_EXTRACT_URL); without them, no hook, no .txt,
    // and nothing promised in the step's prompt.
    ...platformExtractHooks(),
    killRunSandboxes: (runId) => {
      if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") killRunPods(runId);
    },
    // The same, off the thread, for a stop made on a timer (run length).
    killRunSandboxesAsync: async (runId) => {
      if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") await killRunPodsAsync(runId);
    },
    killOrphanSandboxes: (runId, keep) => {
      if (process.env.FOLDRUN_RUN_ISOLATION === "k8s") killOrphanPods(runId, keep);
    },
    roomCheck: async (ask) => (process.env.FOLDRUN_RUN_ISOLATION === "k8s" ? roomCheckK8s(ask) : null),
    killSandbox: (sandbox) => {
      if (process.env.FOLDRUN_RUN_ISOLATION === "k8s" && sandbox.kind === "k8s") killRunPod(sandbox.ref);
    },
    syncPublicShares,
    tenantKey,
    // Per-step leases on the egress proxy. Hands out null until
    // FOLDRUN_EGRESS_URL names the address pods reach the worker at — and
    // then the runner keeps credentials out of the sandbox.
    egress: egressHooks,
    // The scheduler keeps every flow in memory and re-reads a workspace only
    // when told; this is how it is told, from whichever pod took the write.
    workspaceChanged: (tenant, workspace) => markScheduleDirty(tenant, workspace),
    // A k8s step pod keeps its log and files until a driver acks: a driver
    // that inherits the run re-attaches instead of running the step again.
    sandboxResumable: (kind) => kind === "k8s",
    savingFiles: (runId, what, on) => markCollecting(runId, what, on),
    // FOL-110 phase 3: a browsing step held to its list where the k8s tier
    // walls its pod and FOLDRUN_BROWSE_ENFORCE=1 (browse-confine.ts).
    confinesBrowsing,
    // FOL-128: a restricted, enforced step is walled on the k8s tier, and
    // searches through the proxy's search door (search-door.ts).
    wallsRestricted: wallsRestrictedSteps,
    // FOL-695: a run started with its own hosts — walled pod, walled DNS.
    holdsRunHosts,
    // The platform's own model credential (the operator's key or Claude
    // login) is for the operator's accounts; every other account brings an
    // API key (Settings → Models). Hosted: the operator's per-account lever,
    // fail-closed (settings.ts platformKeyAllowedFor). Self-hosted:
    // FOLDRUN_PLATFORM_KEY_ACCOUNTS, unset meaning every account, as before.
    platformKeyAllowed: (tenant) => platformKeyAllowed(tenant),
    // One door (owner, 23 Nov 2026): on the hosted build, once the egress
    // proxy answers foldrun's door (FOLDRUN_MODEL_DOOR=1, set on the pods
    // that start steps after every egress pod runs a build that knows it),
    // a step's calls on foldrun's models and on the operator's credential go
    // there — served by gateway-door.ts serveModelCall, which holds the
    // credential; the lease never does.
    operatorDoor: () => modelDoorOn(),
    // What `sonnet` and the other families run as on the operator's credential:
    // the console's map (models.supply.anthropic.tiers), the same one customer
    // runs use, never the SDK binary's own newest (22 Dec 2026).
    // Fable only when the map names it (fable=…): its tier fallback is max,
    // Opus, which would run and bill Opus for `fable` (the 6 Dec 2026 bug).
    operatorFamilyModels: () => {
      const tiers = supplyTiers("anthropic");
      const { fable, ...families } = supplyFamilyModels(tiers);
      return tiers.fable ? { ...families, fable } : families;
    },
    // foldrun's models: what the account chose, and whether it can have it
    // now (model-choice.ts). Hosted only — an install that bills nothing
    // offers nothing, and every call is refused at the gateway anyway.
    modelSupply: (tenant, want) => {
      if (edition() !== "hosted") return { kind: "none" };
      // A run: never on the team's subscription (owner, 16 Dec 2026).
      const answer = modelSupplyFor(tenant, want, "run");
      return answer.kind === "foldrun" && modelDoorOn() ? { ...answer, door: true } : answer;
    },
    // Own model keys (BYOK) as a platform admin set them (models.byok, off
    // by default): off, no stored key is read and a step naming its own
    // provider: is refused. Self-hosted then runs on the install's own
    // credential (platformKeyAllowed above), hosted on foldrun's models.
    ownModelKeys: () => ownModelKeysOn(),
    // trigger: websocket (FOL-686): for sale only once the operator priced a
    // held connection (console pricing.trigger_socket_hour); an install that
    // bills nothing holds it free.
    socketTriggerPriced: () => {
      const price = billing().socketHourPrice;
      return !price || price() !== null;
    },
    // Operator settings core reads (mail sender and caps, step sizes): the
    // operator's row over the environment variable (settings.ts).
    setting: (env) => env === "FOLDRUN_RUNNER_BROWSER_TAKEOVER" ? (setting("runner.browser_takeover") ? "1" : "0") : settingText(env),
    // OAuth health: a dead grant is emailed once with a one-click reconnect,
    // and the step that hit it quotes the same link.
    noteOAuthRefresh,
    // Webhooks, OAuth token endpoints, provider base URLs, OpenAPI sources:
    // URLs a tenant chose, fetched from a tier that can reach inward.
    fetchUntrusted: fetchPublic,
    connectUntrusted: connectPublic,
    // A gRPC tool's target, called from this tier (its Test button): the
    // same guard, as a TCP connection (FOL-680).
    openTcpUntrusted: (host: string, port: number, opts: { timeoutMs: number; bound: boolean }) => connectTcpPublic(host, port, opts),
    // The early refusal for those URLs — a remotes: card, a provider base URL
    // — before anything is sent: an internal or private address named
    // outright, then core's https rule. fetchPublic still checks every hop.
    checkUntrustedUrl: async (url) => refuseInternalUrl(url) ?? hostUrlProblem(url),
    // notify: webhooks as recorded deliveries, retried on a backoff from
    // the scheduler's tick, each attempt in the log.
    deliverWebhook: (tenant, workspace, d) => deliverWebhook(tenant, workspace, d),
    // The account's webhook subscriptions hear every event notify: would (FOL-683).
    publishEvent: (tenant, workspace, e) => publishSubscriptionEvent(tenant, workspace, e),
    // Profile → Notifications and the unsubscribe links, asked at send time.
    mailPreference: mailAllowed,
  });
}

// Importing this module is opting in: every platform entry point (the web
// server's instrumentation, the worker, a test that drives the queue) does.
installPlatform();

/** Is this account one of the operator's, allowed the platform's own model
 *  credential? Read on every call, from the settings snapshot (polled), so
 *  a change takes effect within a poll without a restart. */
export function platformKeyAllowed(tenant: string, env: NodeJS.ProcessEnv = process.env, hosted: boolean = edition() === "hosted"): boolean {
  return platformKeyAllowedFor(tenant, hosted, env);
}

/** Do steps send their model calls to foldrun's door (one door, 23 Nov
 *  2026)? The hosted build, and FOLDRUN_MODEL_DOOR=1 — off by default, so a
 *  worker never hands out a door its egress proxy does not answer yet. */
export function modelDoorOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return edition() === "hosted" && env.FOLDRUN_MODEL_DOOR === "1";
}
