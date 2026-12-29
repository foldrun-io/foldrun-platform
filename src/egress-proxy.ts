// The egress proxy: where a step's credentials live while the step runs.
//
// One HTTP server in the worker process. The runner asks it for a lease
// per step — the secrets the step declared, each with the hosts it may go
// to — and hands the pod an address that carries the lease token. Every
// request the pod sends through that address is checked against the lease,
// has its `${NAME}` placeholders replaced for the target host, is forwarded,
// and its reply streamed back. When the step ends the lease is released and
// the values are gone.
//
// What the pod can and cannot do with it:
//   - reach only the hosts the lease names through /e/ (this door is for
//     credentials); everything else goes through the forward door below,
//     held to the step's `network:` list
//   - have a placeholder filled only for a host that secret was granted to
//     — `${STRIPE_API_KEY}` in a request to api.resend.com stays literal
//   - present a token that is random per step and useless after it
//
// An oauth2 or service-account secret is exchanged for a live token HERE,
// per request, cached until near expiry — the recipe (client secret,
// refresh token, private key) never crosses into the pod at all. Before
// the proxy that recipe was materialised into the pod's environment so the
// in-pod tools could exchange it themselves.
//
// Leases live in this process's memory, or in Redis when the install has
// one (FOLDRUN_REDIS_URL): then a pod's request may land on any worker
// behind the Service and still find its lease. In Redis the grant — the
// secret values — is ciphertext under the account's own key, the same
// envelope the vault uses; the log rides beside it as a list.
//
// A v2 lease (FOLDRUN_EGRESS_LEASE_V2=1 on the worker, 29 Oct 2026) needs no
// account key to open: it is kept under the SHA-256 of its token, the grant
// sealed under a key derived from the token (AES-256-GCM, bound to lease,
// account and run), the record signed by the worker (Ed25519, egress-keys.ts).
// Redis then holds nothing that opens a lease or would let anyone write one
// the proxy honours, and an egress pod can run without the install key.
// Every proxy reads both shapes; legacyLeases() counts the v1 ones left.
//
// A refresh token the provider rotates mid-step is kept beside the lease
// (egress:rot:<lease>), so every replica refreshes with the newest one; the
// worker writes it to the vault copy it came from on its heartbeat.
//
// A lease has no clock of its own. The platform's rule is that no limit is
// set on user work except the ones written in markdown, and a step that
// runs for nine hours is not a bug — so the lease's expiry is a SLIDING
// window, refreshed from the worker's claim heartbeat for as long as the
// step is driven (renewEgressLeases). The six hours is what a lease
// outlives its driver by, never how long a step may run.
//
// With Redis configured the store is Redis, full stop. Two workers stand
// behind the foldrun-egress Service, so a lease that quietly fell back to
// one process's memory when Redis was slow to answer was a lease the other
// worker could not honour: half a step's requests answered 401 for no
// reason anyone could see. Now a lease that cannot be written to Redis is
// a clear error on the step, and a request whose lease cannot be read is
// a 503 that says the store is down — not a 401 that says the step is
// over. FOLDRUN_EGRESS_LOCAL_LEASES=1 restores the in-process fallback for
// an install that runs one worker and knows it.
//
//   FOLDRUN_EGRESS_PORT   the port the worker listens on (8090)
//   FOLDRUN_EGRESS_URL    the address pods reach it at — unset means no
//                         proxy, and steps materialise secrets as before
//   FOLDRUN_EGRESS_LOCAL_LEASES=1   one worker: memory when Redis is down
//   FOLDRUN_NETWORK_ENFORCE=1       refuse a site off a step's network: list
//                                   (unset: allow it and name it in the trace)
//   FOLDRUN_EGRESS_FORWARD=0        no forward door; pods go direct

import { opsLog, opsError } from "../../foldrun-core/src/ops-log.ts";
import { accountHalt } from "./admin.ts";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { decryptValue, encryptValue, getSecret, isOAuth2Value, materializeSecrets, replaceOAuth2RefreshToken } from "../../foldrun-core/src/secrets.ts";
import { SUPPLY_DOOR_HOST, SUPPLY_PROVIDERS, isSupplyProvider, type SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { allowedQuery } from "./gateway-body-checks.ts";
import { mediaUrlIn, RUN_HOSTS_MEDIA } from "./model-gateway.ts";
import { jsonObject, admitCall, bodyStateRefusal, placementProblem, provisionalModel, supplyHostOf, supplyKeyOf, supplySchemeOk, type MeteredCall } from "./model-gateway.ts";

import { inlineFileSources, MESSAGE_BYTES as GATEWAY_BODY_MAX, type FileAccess } from "./gateway-files.ts";
import { PROJECT_HEADER } from "./file-project.ts";

import { egressCaPrk, hkdfExpand, leaseId, openForLease, sealForLease, signLeaseRecord, signRecoveryRecord, unwrapTokenForWorker, verifyLeaseRecord, verifyRecoveryRecord, wrapTokenForWorker } from "./egress-keys.ts";
import { noteSecretUse } from "../../foldrun-core/src/secret-health.ts";
import { cache, cacheEnabled, rateLimit } from "./cache.ts";
import { readReceipt, receiptKeyOf, RelayMeter, type Leg } from "./traffic-receipts.ts";
import { closeAllExchanges, closeExchangesOf, exchangeMeter, exchangePending, exchangesSettled, flushAllExchanges } from "./traffic-exchanges.ts";
import { fetchPublic, guardedLookup, headBytes, statusLine, isPrivateAddress, privateAllowed, PrivateAddressError, upgradePublic, type ClientCert } from "./ssrf.ts";
import { isClientCertValue, clientCertOf } from "../../foldrun-core/src/secrets.ts";
import { dpopProof, dpopAth, dpopNonceFor, noteDpopNonce, wantsDpopNonce } from "../../foldrun-core/src/oauth-dpop.ts";
import { mintIdentityToken } from "./oidc-issuer.ts";
import { leafFor, egressCaPem } from "./egress-ca.ts";
import { peekClientHello, relayH2Stream, type H2Deps } from "./egress-h2.ts";
import { networkAllows, normalHost, refusalText, runHostAllows, siteCovers } from "../../foldrun-core/src/network.ts";
import {
  HOP_BY_HOP,
  hostOf,
  isModelKeyName,
  placeholderNames,
  substitutePlaceholders,
  type EgressGrant,
  type LeaseWho,
  type EgressHooks,
  type EgressLease,
  type EgressLogLine,
} from "../../foldrun-core/src/egress.ts";
import { TEST_SINK_EMAIL, bodySummary, isReadSafeHost, refusalBody, rewriteResendEmail, testPolicy, type TestEffect } from "../../foldrun-core/src/test-mode.ts";
import { captureRefusalHeaders, isRefusalStatus, refusalLine } from "../../foldrun-core/src/refusal.ts";
import { browserLaunch } from "../../foldrun-core/src/browser-events.ts";
import { LIVE_MAX_FRAME, liveGeometry, updateLiveSession, liveSources, liveMeta, endLiveFrame, parseLivePath, putLiveFrame } from "./live-view.ts";
import { liveId, storeUnavailable } from "./live-control.ts";
import { controlDoor } from "./live-control-door.ts";
import { closeAllTunnels, closeEndedTunnels, closeTunnelsOf, connectOpening, trackTunnel, tunnelSweepMs } from "./egress-tunnels.ts";
import { answerSearchDoor, parseSearchDoorPath } from "./search-door.ts";
import { ExtractError, extractFile, extractMaxBytes, withExtractSlot } from "./extract.ts";
import { browseServiceSwitch, browseTarget, parseBrowsePath } from "./browse-door.ts";
import { enforceVendorRequest, steelSocket, vendorForHost, type MintedCredential } from "./vendor-session-policy.ts";
import { readRun } from "../../foldrun-core/src/store.ts";
import { runPlatformHooks, type LeaseHooks, type PlatformHookResult } from "../../foldrun-core/src/platform-hooks.ts";
import { cloudJobParent } from "../../foldrun-core/src/conversation.ts";
import { sendSessionMessage, SessionMessagesUnavailable, TooManyWaiting } from "./session-messages.ts";
import { NoRecipient } from "./code-sessions.ts";
import { NoGrant, sendFromTurn, sessionTurnOf, takeForTurn } from "./session-turns.ts";
import { mintVendorCredential, revokeVendorCredentialsForLease, saveVendorCredential, vendorCredentialStore, type VendorCredential } from "./vendor-egress-credentials.ts";
import {
  JOB_MAX as DELEGATE_JOB_MAX,
  cancelDelegation,
  claimDelegation,
  attemptClosed,
  claimQuestionSlot, QuestionLimitError,
  hookLineStore,
  QUESTIONS_PER_STEP,
  closeAttempt,
  closeQuestion,
  drainInbox,
  endedSteps,
  getDelegation,
  getQuestion,
  markStepEnded,
  openQuestions,
  postDelegation,
  postMessage,
  postQuestion,
  clearRunning,
  runningDelegations,
  settleDelegation,
} from "./operator-store.ts";
import { browserOpening, BrowserAskError } from "./browser-ask.ts";
import { PEER_BY_PREFIX, PEER_TEXT_MAX, peerAddress, peerMatches, type PeerInfo } from "../../foldrun-core/src/operator.ts";
import { logDroppedBetas, logDroppedParts, modelRequestHeaders, modelRequestIdentity, withoutDroppedBetaParts } from "./gateway-identity.ts";
import { isBlocked } from "./customers.ts";
import { limits as gatewayLimits, loggedStatus, fileReadFailure, loginTools, secondOpinionOfRun, serveModelCall, takeSlot, type GatewayWho } from "./gateway-door.ts";
import { sayToTeamOrAsIs } from "./brand-words.ts";
import { BillingRefusal, creditErrorFor, needsCredits } from "./entitlement.ts";
import type { CallWho } from "./model-gateway.ts";
import { walletBedrockEnabled, platformKeyAllowedFor } from "./settings.ts";
import { edition } from "./ledger.ts";
import { billing } from "./billing.ts";
import { cloudPayerMark } from "./wallet-only.ts";

function leaseFileAccess(lease: Lease): FileAccess | undefined {
  return lease.who?.workspace ? { workspaces: [lease.who.workspace], mayReadMarked: false } : undefined;
}

interface Lease {
  token: string;
  /** Where the store keeps it: the token for a v1 lease; for a v2 lease its
   *  SHA-256 (leaseId), so the store never holds a token that opens it. */
  key: string;
  /** A v2 lease: signed by the worker, its grant sealed under the token. */
  v2?: boolean;
  tenant: string;
  runId: string;
  /** Shared by reference with the runner in the memory store, which keeps
   *  adding grants after the lease exists — the model key's host needs the
   *  lease URL to be known first. The allowlist is read from here per
   *  request, never snapshotted; with Redis the runner's commit() is what
   *  publishes the additions. */
  grant: EgressGrant;
  createdAt: number;
  /** Last refreshed by the driver's heartbeat; what the expiry counts from. */
  renewedAt: number;
  /** A test run's lease: every request is held to the outward-write policy
   *  in test-mode.ts. On the lease, which the runner wrote, and never on
   *  the request, which the pod wrote. */
  test?: boolean;
  /** Which step of the run holds this lease — its index in run.steps. Keys
   *  the step's own inbox, so parallel steps of one group do not read each
   *  other's messages. Absent on a lease from a runner that does not say. */
  step?: number;
  /** The step's traffic receipt id (traffic-receipts.ts); not secret. */
  meter?: string;
  /** tools: [peers] — this step's agent, and the other steps of its
   *  parallel group: the roster `/peers/<lease>` serves, and the only
   *  inboxes a message through `/peers/<lease>/message` may land in. */
  agent?: string;
  peers?: PeerInfo[];
  /** The workload this lease is for (the runner wrote it): what an identity
   *  token's subject is built from. */
  who?: LeaseWho;
  /** `sandbox: own` sub-agents this step may hand a job to through
   *  `/delegate/<lease>` — the only names that door takes. */
  delegates?: string[];
  /** tools: [text] — the step's agent may send files to the extraction
   *  service through `/text/<lease>`; every other lease is refused there. */
  text?: boolean;
  generate?: { limits: Record<string, number>; maxUsd: number | null };
  /** tools: [debate, review] (FOL-418) — the only second-model tools, and
   *  the one model, the gateway serves through this lease. The runner wrote
   *  it from the agent file; a call through the lease asking for anything
   *  else is refused. Absent: none. */
  secondModel?: SecondModelGrant;
  /** A host-side model call's lease (a judge, a grader, a draft, the
   *  assistant), not a step's: what the model gateway records it as. */
  job?: HostJob;
}

type HostJob = { kind: "grade" | "judge" | "draft" | "assistant"; name?: string };
const HOST_JOB_KINDS = new Set(["grade", "judge", "draft", "assistant"]);
/** The lease's job, when it is a well-formed one. */
const jobFields = (l: { job?: unknown }): { job?: HostJob } => {
  const j = l.job as Record<string, unknown> | undefined;
  if (!j || typeof j !== "object" || typeof j.kind !== "string" || !HOST_JOB_KINDS.has(j.kind)) return {};
  return { job: { kind: j.kind as HostJob["kind"], ...(typeof j.name === "string" ? { name: j.name.slice(0, 200) } : {}) } };
};

type SecondModelGrant = {
  tools: ("debate" | "review")[];
  model: string;
  /** The provider the step's own model is on, as the runner resolved it for the model it sends (FOL-444). */
  firstProvider?: string;
  /** The step's ceiling, held at the /second door; null: none. */
  maxUsd?: number | null;
  /** `limits:` for each tool, held at the door. */
  uses?: Partial<Record<"debate" | "review", number>>;
};
/** The lease's second-model grant, when it is a well-formed one. */
const secondModelFields = (l: { secondModel?: unknown }): { secondModel?: SecondModelGrant } => {
  const g = l.secondModel as { tools?: unknown; model?: unknown; firstProvider?: unknown; maxUsd?: unknown; uses?: unknown } | undefined;
  if (!g || typeof g !== "object" || typeof g.model !== "string" || !Array.isArray(g.tools)) return {};
  const tools = g.tools.filter((t): t is "debate" | "review" => t === "debate" || t === "review");
  if (!tools.length) return {};
  const uses: Partial<Record<"debate" | "review", number>> = {};
  if (g.uses && typeof g.uses === "object") {
    for (const t of tools) {
      const n = (g.uses as Record<string, unknown>)[t];
      if (typeof n === "number" && Number.isInteger(n) && n >= 0) uses[t] = n;
    }
  }
  return {
    secondModel: {
      tools,
      model: g.model.slice(0, 200),
      ...(typeof g.firstProvider === "string" && g.firstProvider ? { firstProvider: g.firstProvider.slice(0, 64) } : {}),
      maxUsd: typeof g.maxUsd === "number" && Number.isFinite(g.maxUsd) && g.maxUsd > 0 ? g.maxUsd : null,
      uses,
    },
  };
};

/** The lease's delegate list, when it has one. */
const delegateFields = (l: { delegates?: unknown }) =>
  Array.isArray(l.delegates) && l.delegates.length ? { delegates: l.delegates.filter((d): d is string => typeof d === "string") } : {};

/** The lease's colleague fields, when it has them — one spelling for the
 *  memory store, the Redis record and the hooks. */
const peerFields = (l: { agent?: string; peers?: PeerInfo[] }) =>
  typeof l.agent === "string" && Array.isArray(l.peers) ? { agent: l.agent, peers: l.peers } : {};

/** A request that went through, for the trace. Grouped at drain time: a
 *  step makes dozens of model calls to one path, and the trace wants one
 *  line saying so, not dozens. An `effect` line is what test mode did to a
 *  request; it carries the structured fact beside the text. */
type CallLine =
  | { kind: "call"; key: string; ms: number; secrets: string[] }
  /** `hook`: what a secret.before / network.before hook did, for the run
   *  page. A line, not a kind of its own, so a worker from before it drains
   *  the text and nothing else (an unknown kind would read as a call). */
  | { kind: "line"; text: string; hook?: HookLineRecord }
  | { kind: "effect"; text: string; effect: TestEffect };

type HookLineRecord = { hook: string; event: string; did: string; reason?: string; ms: number };

/** How long a lease outlives its last heartbeat — a worker that restarted
 *  mid-step and never released, say. Not a ceiling on a step: the driver
 *  renews for as long as it drives. */
const LEASE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const LEASE_TTL_SEC = LEASE_MAX_AGE_MS / 1000;

/** The lease store could not be reached. Distinct from "no such lease", so
 *  the proxy can answer 503 instead of 401 — a step must never be told its
 *  lease is over because Redis blinked. */
export class LeaseStoreUnavailable extends Error {
  constructor(what: string) {
    super(`egress: lease store unavailable — ${what}`);
  }
}

/**
 * A rotated OAuth refresh token, kept beside the lease (`egress:rot:<lease>`)
 * so every proxy replica refreshes with the newest one, not the one the
 * grant was written with — which the provider has just revoked. `base` is
 * the grant's own value it stands in for: an entry whose base the runner has
 * since re-granted is stale and ignored. `next` is the stored value with the
 * new refresh token. The worker writes it to the vault (mergeRotations).
 */
export interface Rotation {
  base: string;
  next: string;
  /** A worker's checkpoint for this chain, kept beside it so a worker
   *  taking the run over knows what the vault holds. */
  saved?: Saved;
}

/** A worker's write of `value` over `prev` to the vault copy of a chain
 *  that started at `base`. Checkpointed with done: false BEFORE the write
 *  and done: true after, so a worker that died between the two is finished
 *  by the next one (a compare-and-set from `prev`, harmless if it was done). */
export interface Saved {
  base: string;
  value: string;
  prev: string;
  done: boolean;
}

/** May a rotation from `used` to `r.next` replace the recorded `cur`? Over
 *  nothing, another chain's record, or the very record it started from:
 *  yes. Over a record already past it: no — that one is newer. */
export function rotationAdvances(cur: Rotation | null, r: Rotation, used: string): "write" | "same" | "stale" {
  if (!cur || cur.base !== r.base) return "write";
  if (cur.next === r.next) return "same";
  return cur.next === used ? "write" : "stale";
}

/**
 * Where leases live. Memory unless the install has Redis; both shapes
 * behind one interface so the proxy and the hooks never know which.
 * Everything but get() is addressed by the lease's store key (Lease.key):
 * the token for a v1 lease, its SHA-256 for a v2 one.
 */
interface LeaseStore {
  put(lease: Lease, existingOnly?: boolean): Promise<void>;
  get(token: string): Promise<Lease | null>;
  /** `keepRotations`: the lease goes, its rotation record stays (the worker
   *  has not saved it to the vault yet). */
  del(key: string, runId?: string, keepRotations?: boolean): Promise<void>;
  append(key: string, entry: CallLine): Promise<void>;
  drain(key: string): Promise<CallLine[]>;
  size(): Promise<number>;
  /** v1 leases on the store: keyed by their token, sealed under the account
   *  key. A proxy without the account keys cannot open them. */
  legacy(): Promise<number>;
  /** Push every lease of this run's expiry out by the full window. */
  touchRun(runId: string, now: number): Promise<number>;
  /** When this run's driver last checked in, where the store keeps that
   *  apart from the leases (Redis); null where the lease itself says. */
  beatOf(runId: string): Promise<number | null>;
  /** The rotated refresh tokens recorded for this lease, by secret name. */
  rotations(lease: Lease): Promise<Record<string, Rotation>>;
  /** Record `r` — only over the record this refresh started from (its
   *  `next` is `used`), compared and set atomically: a delayed callback
   *  never writes an older refresh token over a newer one. False: a newer
   *  rotation is recorded, and this one is dropped. */
  rotate(lease: Lease, name: string, r: Rotation, used: string, at?: number): Promise<boolean>;
  /** Does `to` descend from `from` through rotations recorded for this
   *  credential (any lease holding it)? Each records the value it was made
   *  from, so this follows the provider's own chain, not anyone's clock. A
   *  value no rotation made — a person's reconnect — descends from nothing
   *  and nothing descends from it unless a rotation started there. */
  descends(lease: Lease, name: string, from: string, to: string): Promise<boolean>;
  /** The value a recorded rotation made from `value` (any lease holding
   *  this credential), or null. */
  successor(lease: Lease, name: string, value: string): Promise<string | null>;
  /** The rotation record's version: read before a settling merge. */
  rotationVersion(lease: Lease): Promise<string>;
  /** A released lease's records go — only if the rotation record is still
   *  at `version` (nothing was written since the merge read it). */
  settle(lease: Lease, version: string): Promise<boolean>;
  /** Release a v2 lease, keeping its rotation record: in ONE transaction,
   *  the lease goes and its recovery record (what a worker needs to finish
   *  the job after a restart — no grant, no authority) comes. Never one
   *  without the other: on failure nothing changed, and it is tried again. */
  releaseKeeping(lease: Lease, releasedAt: number): Promise<void>;
  /** The worker wrote `saved` to the vault for this secret's chain. */
  markSaved(lease: Lease, name: string, saved: Saved): Promise<void>;
}

const memoryLeases = new Map<string, Lease>();
const memoryLog = new Map<string, CallLine[]>();
const memoryRot = new Map<string, Map<string, Rotation>>();
/** Released leases whose rotation record is kept (the grace): no longer
 *  honoured, but a refresh in flight still finds its grant. */
const memoryKept = new Map<string, Lease>();
const memoryRotated = new Map<string, Map<string, { prev: string; at: number }>>();
/** cred → sha(from) → { next, at } (one process: no sealing needed). */
const memorySucc = new Map<string, Map<string, { next: string; at: number }>>();
/** Per lease, bumped by every rotation written: what a settle compares. */
const memoryRotVersion = new Map<string, number>();
/** The memory store's rotation history, kept as long as Redis keeps it:
 *  the lease window. */
function pruneMemoryRotated(now: number): void {
  for (const [cred, links] of memoryRotated) {
    for (const [v, link] of links) if (now - link.at > LEASE_MAX_AGE_MS) links.delete(v);
    if (!links.size) memoryRotated.delete(cred);
  }
  for (const [cred, succ] of memorySucc) {
    for (const [v, s] of succ) if (now - s.at > LEASE_MAX_AGE_MS) succ.delete(v);
    if (!succ.size) memorySucc.delete(cred);
  }
}
const memoryStore: LeaseStore = {
  async put(l, existingOnly = false) {
    if (!existingOnly || memoryLeases.has(l.key)) memoryLeases.set(l.key, l);
  },
  async get(token) {
    // Held under its store key; the token must be the one it was issued
    // with — a v2 lease's id presented as a token is not its token.
    const l = memoryLeases.get(token) ?? (memoryLeases.size ? memoryLeases.get(leaseId(token)) : undefined);
    return l && l.token === token ? l : null;
  },
  async del(key, _runId, keepRotations) {
    const l = memoryLeases.get(key) ?? memoryKept.get(key);
    memoryLeases.delete(key);
    memoryLog.delete(key);
    memorySearches.delete(key);
    if (keepRotations) {
      if (l) memoryKept.set(key, l);
      return;
    }
    memoryKept.delete(key);
    memoryRot.delete(key);
    memoryRotVersion.delete(key);
    // Drop the values, not just the map entry: nothing should keep a
    // reference to a step's secrets after the step.
    if (l) for (const k of Object.keys(l.grant.secrets)) delete l.grant.secrets[k];
  },
  async append(key, entry) {
    const list = memoryLog.get(key) ?? [];
    list.push(entry);
    memoryLog.set(key, list);
  },
  async drain(key) {
    const list = memoryLog.get(key) ?? [];
    memoryLog.set(key, []);
    return list;
  },
  async size() {
    return memoryLeases.size;
  },
  async legacy() {
    return 0; // one process's memory: nothing for another process to open
  },
  async touchRun(runId, now) {
    let n = 0;
    for (const l of memoryLeases.values()) {
      if (l.runId !== runId) continue;
      l.renewedAt = now;
      n++;
      // The credentials it holds keep their rotation history while it lives.
      for (const c of oauthCreds(l)) {
        for (const link of memoryRotated.get(c)?.values() ?? []) link.at = now;
        for (const succ of memorySucc.get(c)?.values() ?? []) succ.at = now;
      }
    }
    return n;
  },
  async beatOf() {
    return null; // a memory lease's renewedAt is the beat
  },
  async rotations(l) {
    return Object.fromEntries(memoryRot.get(l.key) ?? []);
  },
  async rotate(l, name, r, used, at = Date.now()) {
    const m = memoryRot.get(l.key) ?? new Map<string, Rotation>();
    const cur = m.get(name) ?? null;
    let d = rotationAdvances(cur, r, used);
    // Past the record by way of another lease's rotations: still forward.
    if (d === "stale" && cur && (await memoryStore.descends(l, name, cur.next, used))) d = "write";
    if (d === "stale") return false;
    if (d === "write") {
      m.set(name, { base: r.base, next: r.next, ...(cur?.saved && cur.base === r.base ? { saved: cur.saved } : {}) });
      memoryRotVersion.set(l.key, (memoryRotVersion.get(l.key) ?? 0) + 1);
      const links = memoryRotated.get(credOf(l, name)) ?? new Map<string, { prev: string; at: number }>();
      // A value is made once, from one predecessor: the first record stands.
      if (!links.has(sha(r.next))) links.set(sha(r.next), { prev: sha(used), at });
      memoryRotated.set(credOf(l, name), links);
      const succ = memorySucc.get(credOf(l, name)) ?? new Map<string, { next: string; at: number }>();
      if (!succ.has(sha(used))) succ.set(sha(used), { next: r.next, at });
      memorySucc.set(credOf(l, name), succ);
      pruneMemoryRotated(Date.now());
    }
    memoryRot.set(l.key, m);
    return true;
  },
  async successor(l, name, value) {
    return memorySucc.get(credOf(l, name))?.get(sha(value))?.next ?? null;
  },
  async descends(l, name, from, to) {
    const links = memoryRotated.get(credOf(l, name));
    return chainReaches(sha(from), sha(to), (v) => links?.get(v)?.prev ?? null);
  },
  async rotationVersion(l) {
    return String(memoryRotVersion.get(l.key) ?? 0);
  },
  async settle(l, version) {
    // A rotation recorded while the merge awaited: not settled yet.
    if (String(memoryRotVersion.get(l.key) ?? 0) !== version) return false;
    memoryRotVersion.delete(l.key);
    await memoryStore.del(l.key, l.runId);
    return true;
  },
  async releaseKeeping(l) {
    // One process's memory: a restart loses it either way.
    await memoryStore.del(l.key, l.runId, true);
  },
  async markSaved(l, name, saved) {
    const r = memoryRot.get(l.key)?.get(name);
    if (r) r.saved = { ...saved };
  },
};

const rkey = (key: string) => `egress:lease:${key}`;
const rlog = (key: string) => `egress:log:${key}`;
const rrot = (key: string) => `egress:rot:${key}`;
/** The run's leases, so a heartbeat can find them without a SCAN. */
const rrun = (runId: string) => `egress:run:${runId}`;
const rbeat = (runId: string) => `egress:beat:${runId}`;
/** A released v2 lease's recovery record, and the set of them. */
const rrecover = (key: string) => `egress:recover:${key}`;
const RECOVERING = "egress:recovering";
/** Per credential (account, vault scope, name — every lease holding it
 *  shares it): sha256 of each value a rotation produced → sha256 of the
 *  value it was produced from. The provider's chain, as recorded. */
const rrotated = (cred: string) => `egress:rotated:${cred}`;
const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
/** Per credential: sha256 of a value → the value a rotation made from it,
 *  sealed under a key derived from the value it was made FROM. Whoever
 *  holds an older value of the credential (a later lease's grant, before
 *  the worker has saved the rotation) can follow it to the newest; Redis
 *  alone opens none of it. */
const rsucc = (cred: string) => `egress:succ:${cred}`;
/** The credentials a lease's grant carries (oauth2 only), by credOf. */
const rcreds = (key: string) => `egress:creds:${key}`;
const oauthCreds = (l: Lease): string[] => [...new Set(Object.entries(l.grant.secrets).filter(([, g]) => isOAuth2Value(g.value)).map(([n]) => credOf(l, n)))];
const successorKey = (from: string) => Buffer.from(crypto.hkdfSync("sha256", from, Buffer.alloc(0), "foldrun egress successor v1", 32));
function sealSuccessor(cred: string, from: string, next: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", successorKey(from), iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(`${cred}|${sha(from)}`));
  const enc = Buffer.concat([c.update(next, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}
function openSuccessor(cred: string, from: string, sealed: string): string | null {
  try {
    const raw = Buffer.from(sealed, "base64");
    if (raw.length < 28) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", successorKey(from), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(`${cred}|${sha(from)}`));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
/** Walk back from `to` along recorded predecessors: true when `from` is on
 *  the way, however long the chain. A value seen twice is a loop someone
 *  wrote, and ends the walk. */
export function chainReaches(from: string, to: string, prevOf: (v: string) => string | null): boolean {
  const seen = new Set<string>([to]);
  let v: string | null = to;
  while (v) {
    v = prevOf(v);
    if (v === from) return true;
    if (v === null || seen.has(v)) return false;
    seen.add(v);
  }
  return false;
}
const credOf = (l: Lease, name: string) => sha(JSON.stringify([l.tenant, secretWorkspace(l.grant, l.who, name) ?? "", name]));
/** Compare-and-set on one rotation field, by its stored (sealed) value: the
 *  caller opened and judged the current one; this writes only if nobody
 *  changed it since. "" stands for "no field". In the same step, when the
 *  rotation was made (KEYS[2], the credential's record): the two are never
 *  apart. And a rotation that lands after its lease was released and
 *  settled (a proxy's late retry) puts the lease back among those a worker
 *  recovers, while its signed recovery record (KEYS[4]) is still there. */
const HASH_CAS = `local cur = redis.call('HGET', KEYS[1], ARGV[1])
if (cur == false and ARGV[2] == '') or cur == ARGV[2] then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  redis.call('HINCRBY', KEYS[1], '@v', 1)
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
  redis.call('HSETNX', KEYS[2], ARGV[5], ARGV[6])
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
  redis.call('HSETNX', KEYS[6], ARGV[6], ARGV[8])
  redis.call('EXPIRE', KEYS[6], tonumber(ARGV[4]))
  if redis.call('EXISTS', KEYS[3]) == 0 and redis.call('EXISTS', KEYS[4]) == 1 then
    redis.call('SADD', KEYS[5], ARGV[7])
  end
  return 1
end
return 0`;
/** Settle a released lease: its records go only if no rotation was written
 *  since the merge read them (`@v`, bumped by every write above). */
const SETTLE = `local cur = redis.call('HGET', KEYS[1], '@v')
if (cur == false and ARGV[1] == '') or cur == ARGV[1] then
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
  redis.call('SREM', KEYS[4], ARGV[2])
  redis.call('SREM', KEYS[5], ARGV[2])
  return 1
end
return 0`;
/** A v2 lease's store key: 64 hex. A v1 key is the 32-character token. */
const V2_KEY = /^egress:lease:[0-9a-f]{64}$/;
/** Called once when a grant will not decrypt, before the lease is treated as
 *  absent. The egress role sets it to reload the account keys: a proxy in its
 *  own pod learns a key minted by the worker only on its five-minute refresh,
 *  so a brand-new account's first step would otherwise be refused there. */
let reloadKeys: (() => Promise<unknown>) | null = null;
export function setGrantKeyReload(fn: (() => Promise<unknown>) | null): void {
  reloadKeys = fn;
}

/** Whether this process may open v1 leases at all. An egress pod running
 *  without the install key turns it off (egress.ts): a v1 grant is sealed
 *  under the account key, and asking for one would reach for the install
 *  key — which, absent, core would otherwise create as a file. */
let v1Readable = true;
export function setLegacyLeasesReadable(on: boolean): void {
  v1Readable = on;
}

/** Whether the worker writes v2 leases (FOLDRUN_EGRESS_LEASE_V2=1). Every
 *  proxy reads both, so the switch is flipped on the worker once a release
 *  that reads v2 is on every egress pod. */
export const leaseV2 = () => process.env.FOLDRUN_EGRESS_LEASE_V2 === "1";

/** What a v2 grant's seal is bound to: moved to another lease, tenant or
 *  run, it will not open. */
const grantAad = (id: string, tenant: string, runId: string) => `${id}|${tenant}|${runId}`;

/** The lease fields beside the grant, one spelling for both record shapes. */
type LeaseRecord = { tenant: string; runId: string; createdAt: number; renewedAt?: number; test?: boolean; step?: number; meter?: string; agent?: string; peers?: PeerInfo[]; who?: LeaseWho; delegates?: string[]; text?: boolean; generate?: { limits: Record<string, number>; maxUsd: number | null }; secondModel?: SecondModelGrant; job?: HostJob };
const recordOf = (l: Lease): LeaseRecord => ({
  tenant: l.tenant,
  runId: l.runId,
  createdAt: l.createdAt,
  renewedAt: l.renewedAt,
  test: l.test === true,
  ...(typeof l.step === "number" ? { step: l.step } : {}),
  ...(l.meter ? { meter: l.meter } : {}),
  ...peerFields(l),
  ...delegateFields(l),
  ...(l.generate ? { generate: l.generate } : {}),
  ...(l.text === true ? { text: true } : {}),
  ...secondModelFields(l),
  ...jobFields(l),
  ...(l.who ? { who: l.who } : {}),
});
const leaseOf = (token: string, key: string, rec: LeaseRecord, grant: EgressGrant, v2: boolean): Lease => ({
  token,
  key,
  ...(v2 ? { v2: true } : {}),
  tenant: rec.tenant,
  runId: rec.runId,
  createdAt: rec.createdAt,
  renewedAt: rec.renewedAt ?? rec.createdAt,
  grant,
  test: rec.test === true,
  ...(typeof rec.step === "number" ? { step: rec.step } : {}),
  ...(typeof rec.meter === "string" ? { meter: rec.meter } : {}),
  ...peerFields(rec),
  ...delegateFields(rec),
  ...(rec.generate ? { generate: rec.generate } : {}),
  ...(rec.text === true ? { text: true } : {}),
  ...secondModelFields(rec),
  ...jobFields(rec),
  ...(rec.who ? { who: rec.who } : {}),
});

/** Refused v2 records, said once each in the log: a forged or unsigned
 *  record is someone writing to Redis who should not be. The sentence is for
 *  the reader of this file; the log carries the reason's word (FOL-121). */
const refusedV2 = new Set<string>();
function refuseV2(id: string, _why: string, reason: string): null {
  if (!refusedV2.has(id)) {
    if (refusedV2.size > 1000) refusedV2.clear();
    refusedV2.add(id);
    opsLog("error", "egress.lease_refused", { lease: id.slice(0, 12), reason });
  }
  return null;
}

/** A v2 lease by its token: the record at sha256(token), signed by the
 *  worker, its grant sealed under the token's own key. undefined: there is
 *  none (the caller tries v1); null: there is one and it is refused. */
async function getV2(token: string): Promise<Lease | null | undefined> {
  const id = leaseId(token);
  const raw = await cache()!.get(rkey(id));
  if (!raw) return undefined;
  let w: { v?: unknown; rec?: unknown; sig?: unknown };
  try {
    w = JSON.parse(raw);
  } catch {
    return refuseV2(id, "not a lease record", "not_a_lease");
  }
  if (w.v !== 2 || typeof w.rec !== "string" || typeof w.sig !== "string") return refuseV2(id, "not a signed v2 record", "unsigned");
  if (!verifyLeaseRecord(w.rec, w.sig)) return refuseV2(id, "its signature does not verify under the worker's lease key", "bad_signature");
  const rec = JSON.parse(w.rec) as LeaseRecord & { v?: number; id?: string; grant?: string };
  if (rec.v !== 2 || rec.id !== id || typeof rec.grant !== "string") return refuseV2(id, "the signed record names another lease", "other_lease");
  const plain = openForLease(token, grantAad(id, rec.tenant, rec.runId), rec.grant);
  if (plain === null) return refuseV2(id, "its grant will not open with this token", "grant_will_not_open");
  return leaseOf(token, id, rec, JSON.parse(plain) as EgressGrant, true);
}

/** Open a rotation field as stored (`what` is "rot" or "saved"). null: it
 *  will not open; skipped. */
function openRotationField(l: Lease, what: "rot" | "saved", name: string, stored: string): Record<string, unknown> | null {
  let plain: string | null = null;
  if (l.v2) plain = openForLease(l.token, `${l.key}|${what}|${name}`, stored);
  else if (v1Readable) {
    try {
      plain = decryptValue(l.tenant, JSON.parse(stored));
    } catch {
      plain = null;
    }
  }
  if (plain === null) return null;
  try {
    return JSON.parse(plain) as Record<string, unknown>;
  } catch {
    return null;
  }
}
const sealRotationField = (l: Lease, what: "rot" | "saved", name: string, plain: string) =>
  l.v2 ? sealForLease(l.token, `${l.key}|${what}|${name}`, plain) : JSON.stringify(encryptValue(l.tenant, plain));
/** The hash field a worker's saved value for `name` lives in. Secret names
 *  are UPPER_SNAKE, so this never collides with one. */
const SAVED = "@saved";

const redisStore: LeaseStore = {
  async put(l, existingOnly = false) {
    const r = cache()!;
    let stored: string;
    if (l.v2) {
      // Nothing here opens the grant without the token, and the record is
      // signed: a lease only the worker could have written.
      // `wrap`: the token under a key only a worker can derive, so a worker
      // taking the run over can open the rotation record (recoverIssued).
      const rec = JSON.stringify({ v: 2, id: l.key, ...recordOf(l), grant: sealForLease(l.token, grantAad(l.key, l.tenant, l.runId), JSON.stringify(l.grant)), wrap: wrapTokenForWorker(l.token, l.key) });
      stored = JSON.stringify({ v: 2, rec, sig: signLeaseRecord(rec) });
    } else {
      stored = JSON.stringify({ ...recordOf(l), grant: encryptValue(l.tenant, JSON.stringify(l.grant)) });
    }
    if (existingOnly) {
      // Binding an attempt must never reissue a cancelled lease or extend
      // its lifetime. Membership and credential indexes are unchanged.
      await r.set(rkey(l.key), stored, "KEEPTTL", "XX");
      return;
    }
    // Which credentials this lease's grant carries (hashes only): its
    // heartbeat keeps their rotation history alive as long as it lives.
    const creds = oauthCreds(l);
    const m = r
      .multi()
      .set(rkey(l.key), stored, "EX", LEASE_TTL_SEC)
      .sadd(rrun(l.runId), l.key)
      .expire(rrun(l.runId), LEASE_TTL_SEC)
      .del(rcreds(l.key));
    if (creds.length) m.sadd(rcreds(l.key), ...creds).expire(rcreds(l.key), LEASE_TTL_SEC);
    await m.exec();
  },
  async get(token) {
    const v2 = await getV2(token);
    if (v2 !== undefined) return v2;
    if (!v1Readable) return null;
    const raw = await cache()!.get(rkey(token));
    if (!raw) return null;
    const rec = JSON.parse(raw) as LeaseRecord & { v?: number; grant: ReturnType<typeof encryptValue> };
    // A v2 record read through its id as if the id were a token: refused.
    if (rec.v === 2) return null;
    // A grant that will not decrypt (the account's key rotated mid-step,
    // say) is a lease that cannot be honoured: treat it as absent.
    let plain = decryptValue(rec.tenant, rec.grant);
    if (plain === null && reloadKeys) {
      await reloadKeys().catch(() => undefined);
      plain = decryptValue(rec.tenant, rec.grant);
    }
    if (plain === null) return null;
    return leaseOf(token, token, rec, JSON.parse(plain) as EgressGrant, false);
  },
  async del(key, runId, keepRotations) {
    const r = cache()!;
    if (!runId) {
      const raw = await r.get(rkey(key));
      if (raw) {
        const w = JSON.parse(raw) as { v?: number; rec?: string; runId?: string };
        runId = w.v === 2 && typeof w.rec === "string" ? (JSON.parse(w.rec) as { runId?: string }).runId : w.runId;
      }
    }
    // Settled: the recovery record stays until it expires (the lease's
    // window), off the list — a proxy's late write puts it back on.
    const m = keepRotations ? r.multi().del(rkey(key), rlog(key), rcreds(key)) : r.multi().del(rkey(key), rlog(key), rrot(key), rcreds(key)).srem(RECOVERING, key);
    if (runId) m.srem(rrun(runId), key);
    await m.exec();
  },
  async touchRun(runId, now) {
    const r = cache()!;
    const keys = await r.smembers(rrun(runId));
    if (!keys.length) return 0;
    // A credential's rotation history (successors, chain links) lives as
    // long as the longest-lived lease holding it: a lease that has been
    // quiet for hours while another rotated its credential must still find
    // the newest token on its next refresh.
    const creds = new Set((await Promise.all(keys.map((k) => r.smembers(rcreds(k))))).flat());
    const m = r.multi();
    for (const k of keys) m.expire(rkey(k), LEASE_TTL_SEC).expire(rlog(k), LEASE_TTL_SEC).expire(rrot(k), LEASE_TTL_SEC).expire(rcreds(k), LEASE_TTL_SEC);
    for (const c of creds) m.expire(rsucc(c), LEASE_TTL_SEC).expire(rrotated(c), LEASE_TTL_SEC);
    m.expire(rrun(runId), LEASE_TTL_SEC);
    // The heartbeat's time, kept apart: the lease blobs only have their
    // expiry pushed out, and the identity door asks when the driver last
    // checked in.
    m.set(rbeat(runId), String(now), "EX", LEASE_TTL_SEC);
    await m.exec();
    return keys.length;
  },
  async beatOf(runId) {
    const v = await cache()!.get(rbeat(runId));
    return v ? Number(v) : null;
  },
  async append(key, entry) {
    const r = cache()!;
    await r.rpush(rlog(key), JSON.stringify(entry));
    await r.expire(rlog(key), LEASE_TTL_SEC);
  },
  async drain(key) {
    const r = cache()!;
    const items = await r.lrange(rlog(key), 0, -1);
    if (items.length) await r.ltrim(rlog(key), items.length, -1);
    return items.map((i) => JSON.parse(i) as CallLine);
  },
  async size() {
    return (await scanLeaseKeys()).length;
  },
  async legacy() {
    return (await scanLeaseKeys()).filter((k) => !V2_KEY.test(k)).length;
  },
  async rotations(l) {
    const all = await cache()!.hgetall(rrot(l.key));
    const out: Record<string, Rotation> = {};
    for (const [name, stored] of Object.entries(all ?? {})) {
      if (name.startsWith("@") || name.endsWith(SAVED)) continue;
      const r = openRotationField(l, "rot", name, stored);
      if (r && typeof r.base === "string" && typeof r.next === "string") out[name] = { base: r.base, next: r.next };
    }
    for (const [field, stored] of Object.entries(all ?? {})) {
      if (!field.endsWith(SAVED)) continue;
      const name = field.slice(0, -SAVED.length);
      const v = out[name] && openRotationField(l, "saved", name, stored);
      if (v && typeof v.base === "string" && typeof v.value === "string" && typeof v.prev === "string") out[name]!.saved = { base: v.base, value: v.value, prev: v.prev, done: v.done === true };
    }
    // Kept as long as it is used: a worker from before rotation records
    // renews the lease but not this, and a lease outliving its record would
    // go back to the revoked refresh token in its grant.
    if (Object.keys(out).length) await cache()!.expire(rrot(l.key), LEASE_TTL_SEC).catch(() => undefined);
    return out;
  },
  // No `at`: Redis keeps these links by TTL, not by the time they were made.
  async rotate(l, name, rot, used) {
    const r = cache()!;
    for (let attempt = 0; attempt < 5; attempt++) {
      const raw = await r.hget(rrot(l.key), name);
      const opened = raw ? openRotationField(l, "rot", name, raw) : null;
      const cur = opened && typeof opened.base === "string" && typeof opened.next === "string" ? { base: opened.base, next: opened.next } : null;
      let d = rotationAdvances(cur, rot, used);
      // Past the record by way of another lease's rotations (this request
      // followed the credential's chain): still forward, not stale.
      if (d === "stale" && cur && (await redisStore.descends(l, name, cur.next, used))) d = "write";
      if (d === "stale") return false;
      const cred = rrotated(credOf(l, name));
      if (d === "same") {
        // Recorded already; its link too, unless an earlier write lost it.
        // HSETNX: a value is made once, from one predecessor.
        const succ = rsucc(credOf(l, name));
        await r
          .multi()
          .hsetnx(cred, sha(rot.next), sha(used))
          .expire(cred, LEASE_TTL_SEC)
          .hsetnx(succ, sha(used), sealSuccessor(credOf(l, name), used, rot.next))
          .expire(succ, LEASE_TTL_SEC)
          .exec();
        return true;
      }
      // v2: under the lease token's key, which this proxy and the worker
      // alone can derive. v1: under the account key, as the grant is.
      const stored = sealRotationField(l, "rot", name, JSON.stringify({ base: rot.base, next: rot.next }));
      if (Number(await r.eval(HASH_CAS, 6, rrot(l.key), cred, rkey(l.key), rrecover(l.key), RECOVERING, rsucc(credOf(l, name)), name, raw ?? "", stored, String(LEASE_TTL_SEC), sha(rot.next), sha(used), l.key, sealSuccessor(credOf(l, name), used, rot.next))) === 1) return true;
      // Changed between the read and the write: read it again.
    }
    throw new Error("the rotation record kept changing under this write");
  },
  async successor(l, name, value) {
    const cred = credOf(l, name);
    const sealed = await cache()!.hget(rsucc(cred), sha(value));
    return sealed ? openSuccessor(cred, value, sealed) : null;
  },
  async descends(l, name, from, to) {
    const links = await cache()!.hgetall(rrotated(credOf(l, name)));
    return chainReaches(sha(from), sha(to), (v) => links?.[v] ?? null);
  },
  async rotationVersion(l) {
    return (await cache()!.hget(rrot(l.key), "@v")) ?? "";
  },
  async settle(l, version) {
    // The recovery record stays until it expires (the lease's window), off
    // the list — a proxy's late write puts it back on.
    const settled = Number(await cache()!.eval(SETTLE, 5, rrot(l.key), rkey(l.key), rlog(l.key), RECOVERING, rrun(l.runId), version, l.key)) === 1;
    if (settled) await cache()!.del(rcreds(l.key)).catch(() => undefined);
    return settled;
  },
  async releaseKeeping(l, releasedAt) {
    // Signed by the worker; the token in it wrapped under a key only a
    // worker derives. Nothing here opens a lease or is honoured as one.
    const rec = JSON.stringify({
      kind: "recover",
      v: 1,
      id: l.key,
      runId: l.runId,
      tenant: l.tenant,
      releasedAt,
      wrap: wrapTokenForWorker(l.token, l.key),
      healthKeys: l.grant.healthKeys ?? {},
      ...(l.who ? { who: l.who } : {}),
    });
    const results = await cache()!
      .multi()
      .set(rrecover(l.key), JSON.stringify({ rec, sig: signRecoveryRecord(rec) }), "EX", LEASE_TTL_SEC)
      .sadd(RECOVERING, l.key)
      .del(rkey(l.key), rlog(l.key), rcreds(l.key))
      .srem(rrun(l.runId), l.key)
      .exec();
    const failed = results?.find(([err]) => err);
    if (!results || failed) throw new Error(`could not release the lease: ${failed?.[0]?.message ?? "the transaction was not run"}`);
  },
  async markSaved(l, name, saved) {
    await cache()!.hset(rrot(l.key), `${name}${SAVED}`, sealRotationField(l, "saved", name, JSON.stringify(saved)));
  },
};

async function scanLeaseKeys(): Promise<string[]> {
  const out: string[] = [];
  let cursor = "0";
  do {
    const [next, keys] = await cache()!.scan(cursor, "MATCH", "egress:lease:*", "COUNT", 100);
    cursor = next;
    out.push(...keys);
  } while (cursor !== "0");
  return out;
}

/**
 * Redis, ready. The shared client has its offline queue off (right for
 * rate limits, which should fail fast), so the first lease after a worker
 * restart used to throw before the socket was up; a short wait for `ready`
 * covers that. A Redis that is down, not slow, is `false` — and what
 * happens then is decided by the caller, never by quietly using memory.
 */
async function redisReady(): Promise<boolean> {
  if (!cacheEnabled()) return false;
  const r = cache();
  if (!r) return false;
  if (r.status === "ready") return true;
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 1500);
    r.once("ready", () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

/** One worker, by the operator's word: memory is an acceptable home for a
 *  lease when Redis is down, because every request lands here anyway. */
const localLeasesAllowed = () => process.env.FOLDRUN_EGRESS_LOCAL_LEASES === "1";

/** Leases this process put in memory because Redis was down and the
 *  operator allowed it, by store key. Read from memory first for exactly
 *  these. */
const inMemory = new Set<string>();
const heldHere = (token: string) => inMemory.size > 0 && (inMemory.has(token) || inMemory.has(leaseId(token)));
const guardedStore: LeaseStore = {
  async put(l, existingOnly = false) {
    if (inMemory.has(l.key)) return memoryStore.put(l, existingOnly);
    if (await redisReady()) {
      try {
        return await redisStore.put(l, existingOnly);
      } catch (err) {
        if (existingOnly || !localLeasesAllowed()) throw new LeaseStoreUnavailable(`could not write the lease: ${err instanceof Error ? err.message : err}`);
      }
    } else if (existingOnly || !localLeasesAllowed()) {
      throw new LeaseStoreUnavailable("Redis is not answering, and FOLDRUN_EGRESS_LOCAL_LEASES is not set — a lease held in one worker's memory would be a 401 on every other worker behind the Service");
    }
    opsLog("error", "egress.lease_held_locally", { runId: l.runId, reason: "redis_down" });
    inMemory.add(l.key);
    return memoryStore.put(l);
  },
  async get(token) {
    if (heldHere(token)) return memoryStore.get(token);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    try {
      return await redisStore.get(token);
    } catch (err) {
      throw new LeaseStoreUnavailable(err instanceof Error ? err.message : String(err));
    }
  },
  async del(key, runId, keepRotations) {
    if (inMemory.has(key)) {
      if (!keepRotations) inMemory.delete(key);
      return memoryStore.del(key, runId, keepRotations);
    }
    if (await redisReady()) return redisStore.del(key, runId, keepRotations);
    // Unreachable: it expires on its own after the window. That is what
    // the TTL is for.
  },
  async append(key, entry) {
    if (inMemory.has(key) || !(await redisReady())) return memoryStore.append(key, entry);
    return redisStore.append(key, entry);
  },
  async drain(key) {
    if (inMemory.has(key)) return memoryStore.drain(key);
    return (await redisReady()) ? redisStore.drain(key) : memoryStore.drain(key);
  },
  async size() {
    return (await memoryStore.size()) + ((await redisReady()) ? await redisStore.size() : 0);
  },
  async legacy() {
    return (await redisReady()) ? redisStore.legacy() : 0;
  },
  async touchRun(runId, now) {
    const local = await memoryStore.touchRun(runId, now);
    if (!(await redisReady())) return local;
    try {
      return local + (await redisStore.touchRun(runId, now));
    } catch {
      return local; // the next heartbeat tries again; the window is hours
    }
  },
  async beatOf(runId) {
    if (!(await redisReady())) return null;
    try {
      return await redisStore.beatOf(runId);
    } catch (err) {
      throw new LeaseStoreUnavailable(`could not read the heartbeat: ${err instanceof Error ? err.message : err}`);
    }
  },
  async rotations(l) {
    if (inMemory.has(l.key)) return memoryStore.rotations(l);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.rotations(l);
  },
  async rotate(l, name, r, used, at) {
    if (inMemory.has(l.key)) return memoryStore.rotate(l, name, r, used, at);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.rotate(l, name, r, used, at);
  },
  async rotationVersion(l) {
    if (inMemory.has(l.key)) return memoryStore.rotationVersion(l);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.rotationVersion(l);
  },
  async settle(l, version) {
    if (inMemory.has(l.key)) {
      // The routing goes only once it is settled: a rotation still held
      // here must be found here by the next try.
      const settled = await memoryStore.settle(l, version);
      if (settled) inMemory.delete(l.key);
      return settled;
    }
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.settle(l, version);
  },
  async successor(l, name, value) {
    if (inMemory.has(l.key)) return memoryStore.successor(l, name, value);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.successor(l, name, value);
  },
  async descends(l, name, from, to) {
    if (inMemory.has(l.key)) return memoryStore.descends(l, name, from, to);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.descends(l, name, from, to);
  },
  async releaseKeeping(l, releasedAt) {
    if (inMemory.has(l.key)) return memoryStore.releaseKeeping(l, releasedAt);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.releaseKeeping(l, releasedAt);
  },
  async markSaved(l, name, saved) {
    if (inMemory.has(l.key)) return memoryStore.markSaved(l, name, saved);
    if (!(await redisReady())) throw new LeaseStoreUnavailable("Redis is not answering");
    return redisStore.markSaved(l, name, saved);
  },
};
const store = (): LeaseStore => (cacheEnabled() ? guardedStore : memoryStore);

/** The doors a lease is opened at (openLease). */
type LeaseDoor = "forward" | "e" | "live" | "identity" | "operator" | "browse" | "search" | "text" | "generate" | "second";

/**
 * A lease, as one door may use it. A lease with a `purpose` (one job with no
 * run behind it: a cloud browser call, FOL-313, foldrun-infra
 * docs/web-browse-backend-plan.md) opens on the forward door alone, only
 * before its `expiresAt`, never on a copy that may reach private addresses
 * (so every connection made under it goes through the guarded paths:
 * fetchPublic, guardedLookup), only as a v2 lease (signed record, grant
 * sealed to its id, tenant and run, so Redis alone cannot swap or strip it),
 * and only with the narrow grant the issuer must build: no secrets, vendor
 * door, identities, search door or test mode. A purpose this proxy does not
 * know opens nothing. Every door reads its lease through here; the time is
 * read after the store answers, so a slow read cannot admit a lease that
 * expired while it waited. The connections it opens are cut at the expiry
 * too (holdToDeadline), whatever the store says by then.
 */
export async function openLease(token: string, door: LeaseDoor, now?: number): Promise<Lease | null> {
  const lease = await store().get(token);
  if (!lease || !leaseOpensAt(lease, door, now ?? Date.now())) return null;
  // A suspended account's live steps are held too (FOL-237): the lease stays
  // until the step ends, but nothing opens under it — no model call, no tool,
  // no outbound request — until the account is restored. A customer's own
  // pause is not this: without --stop a run already under way finishes (the
  // docs promise it), so only the account's keys are held by a pause.
  const halt = await accountHalt(lease.tenant);
  if (halt?.kind === "suspended") {
    haltLogged(lease.tenant);
    return null;
  }
  return lease;
}

/** The refusal is said once a minute per account, not once per request. */
const haltedAt = new Map<string, number>();
function haltLogged(tenant: string): void {
  const at = Date.now();
  if (at - (haltedAt.get(tenant) ?? 0) < 60_000) return;
  if (haltedAt.size > 1_000) haltedAt.clear();
  haltedAt.set(tenant, at);
  opsLog("warn", "egress.lease_held", { tenant, reason: "account_halted" });
}

/** Whether a lease opens at a door at `now` (openLease's rule; reads the
 *  install's private-address setting, nothing else). */
export function leaseOpensAt(lease: { grant: EgressGrant; v2?: boolean; test?: boolean }, door: LeaseDoor, now = Date.now()): boolean {
  const g = lease.grant;
  if (g.purpose === undefined) return true;
  // FOL-695: a held run's step — every door, as any step's lease, but only
  // with its list; the purpose is there so an older proxy opens nothing.
  if (g.purpose === "run-hosts") return Array.isArray(g.runAllow);
  // A step whose secret.before / network.before hooks this proxy asks
  // (leaseHooks); with a run's hosts beside them, held to those too.
  if (g.purpose === "guarded") return (g.runAllow === undefined || Array.isArray(g.runAllow)) && leaseHooksOk(g.hooks);
  if (g.purpose !== "browse-job") return false;
  if (door !== "forward") return false;
  if (typeof g.expiresAt !== "number" || !Number.isFinite(g.expiresAt) || !(now < g.expiresAt)) return false;
  if (!lease.v2 || lease.test) return false;
  if (Object.keys(g.secrets ?? {}).length || g.vendorDoor || (g.identities && Object.keys(g.identities).length) || g.search) return false;
  return !privateAllowed();
}

/** A plain-HTTP request under a purpose lease: false when its expiry has
 *  passed or the client is already gone (nothing is sent); otherwise its
 *  response is destroyed at the expiry, the timer cleared when it ends. */
export function requestDeadline(lease: Lease, res: http.ServerResponse): boolean {
  const at = lease.grant.purpose === "browse-job" ? lease.grant.expiresAt : undefined;
  if (typeof at !== "number") return true;
  const left = at - Date.now();
  if (left <= 0 || res.destroyed || res.writableEnded) return false;
  const t = setTimeout(() => res.destroy(), left);
  t.unref?.();
  const clear = () => clearTimeout(t);
  res.once("finish", clear);
  res.once("close", clear);
  return true;
}

/** A connection opened under a purpose lease is cut at its expiry, here and
 *  now, not at the next sweep (which a store outage would skip). Ordinary
 *  leases: nothing changes. */
export function holdToDeadline(lease: Lease, ...sockets: (net.Socket | undefined | null)[]): void {
  const at = lease.grant.purpose === "browse-job" ? lease.grant.expiresAt : undefined;
  if (typeof at !== "number") return;
  const cut = () => {
    for (const s of sockets) s?.destroy();
  };
  const t = setTimeout(cut, Math.max(0, at - Date.now()));
  t.unref?.();
  sockets[0]?.once("close", () => clearTimeout(t));
}

/** The trace's lines for one lease: refusals as they happened, then the
 *  calls that went through, grouped by method, host, path and status. */
export function formatDrain(entries: CallLine[]): EgressLogLine[] {
  const lines: EgressLogLine[] = [];
  const calls = new Map<string, { count: number; ms: number; secrets: Set<string> }>();
  for (const e of entries) {
    if (e.kind === "line") lines.push(e.hook ? { text: e.text, hook: e.hook } : e.text);
    else if (e.kind === "effect") lines.push({ text: e.text, effect: e.effect });
    else {
      const c = calls.get(e.key) ?? { count: 0, ms: 0, secrets: new Set<string>() };
      c.count++;
      c.ms += e.ms;
      for (const s of e.secrets) c.secrets.add(s);
      calls.set(e.key, c);
    }
  }
  for (const [key, c] of calls) {
    const secrets = c.secrets.size ? ` [${[...c.secrets].join(", ")}]` : "";
    lines.push(`egress: ${key}${c.count > 1 ? ` × ${c.count}` : ""} (${Math.round(c.ms)}ms${c.count > 1 ? " total" : ""})${secrets}`);
  }
  return lines;
}

const port = () => Number(process.env.FOLDRUN_EGRESS_PORT) || 8090;
/** How long an upstream may say nothing — no headers yet, or no next chunk
 *  of the body — before the proxy gives up on it. Generous: a model call
 *  thinks for minutes before its first byte. */
const upstreamIdleMs = () => Number(process.env.FOLDRUN_EGRESS_UPSTREAM_IDLE_MS) || 10 * 60 * 1000;
/** How long a sandbox may stop reading an answer it asked for before the
 *  proxy hangs up on it. While it is not reading, the proxy reads no more
 *  from upstream either, so nothing piles up here; this only frees the
 *  upstream connection a stuck reader would hold open. */
const clientStallMs = () => Number(process.env.FOLDRUN_EGRESS_CLIENT_STALL_MS) || 10 * 60 * 1000;

/** Resolves when `res` can take more, or has closed. A reader stalled past
 *  clientStallMs is hung up on, which closes it. */
function drained(res: http.ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    // Already gone: no drain or close is coming.
    if (res.destroyed) return resolve();
    const stall = setTimeout(() => res.destroy(new Error(`the client read nothing for ${Math.round(clientStallMs() / 1000)}s`)), clientStallMs());
    stall.unref();
    const done = () => {
      clearTimeout(stall);
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}
export const egressUrl = () => process.env.FOLDRUN_EGRESS_URL?.replace(/\/+$/, "") || null;

/** FOLDRUN_NETWORK_ENFORCE=1 refuses a site off a step's `network:` list;
 *  unset, the proxy allows it and names it in the trace (report only), so
 *  an install learns what its agents reach before it starts refusing. An
 *  account or workspace can refuse sooner with `network_enforce: true`. */
export const networkEnforced = () => process.env.FOLDRUN_NETWORK_ENFORCE === "1";

/** The forward-proxy URL a pod's HTTP(S)_PROXY gets: the egress address
 *  with the lease token as the password. FOLDRUN_EGRESS_FORWARD=0 turns the
 *  door off — programs then go direct, as before it existed. */
export function forwardDoorUrl(base: string, token: string): string | null {
  if (process.env.FOLDRUN_EGRESS_FORWARD === "0") return null;
  try {
    const u = new URL(base);
    return `${u.protocol}//foldrun:${token}@${u.host}`;
  } catch {
    return null;
  }
}

/** How often the worker driving a step looks for a job its pod posted. */
export const DELEGATE_POLL_MS = Number(process.env.FOLDRUN_DELEGATE_POLL_MS) || 1_000;
/** Waits between tries at settling a finished job: about a minute in all. */
const SETTLE_RETRIES = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

/**
 * The worker's side of the delegate door, for one step while it runs: claim
 * each job the step's pod posted, run it (the runner makes it a step of its
 * own), settle it so the door can answer the pod. `close()` — the step's
 * attempt is over — stops claiming, skips what never started, tells what is
 * running that nobody waits for it, and waits for it to end: a job is part
 * of the step that asked for it, so the step is not over before its jobs.
 */
export function serveDelegations(
  args: { tenant: string; runId: string; step: number; resuming?: boolean },
  run: Parameters<NonNullable<EgressHooks["delegations"]>>[1],
): { close(): Promise<void> } {
  let closed = false;
  const startedAt = new Date().toISOString();
  const inFlight = new Map<string, { done: Promise<void>; stop: boolean }>();
  // A settle that fails (the cache blinked) is retried, not dropped: the
  // parent's pod is long-polling the record and would otherwise wait out
  // its whole timeout for a job that already finished.
  const settle = async (id: string, out: Parameters<typeof settleDelegation>[3]) => {
    for (let attempt = 0; ; attempt++) {
      try {
        await settleDelegation(args.tenant, args.runId, id, out);
        return;
      } catch (err) {
        if (attempt >= SETTLE_RETRIES.length) {
          opsError("delegate.settle_failed", err, { jobId: id, runId: args.runId });
          return;
        }
        await new Promise((r) => setTimeout(r, SETTLE_RETRIES[attempt]));
      }
    }
  };
  /** Settle every job still queued for this step as skipped. Throws when the
   *  cache cannot be read: an empty queue and an unreadable one differ. */
  const skipQueued = async (why: string, postedBefore?: string) => {
    for (;;) {
      const left = await claimDelegation(args.tenant, args.runId, args.step, (id) => inFlight.has(id));
      if (!left) return;
      // At start-up, only what was posted before serving began is an earlier
      // attempt's; this attempt's pod may already be posting.
      if (postedBefore && left.postedAt >= postedBefore && !closed) start(left.id, left.agent, left.job);
      else await settle(left.id, { status: "skipped", result: why });
    }
  };
  const start = (id: string, agent: string, job: string, resume = false) => {
    const entry = { stop: false, done: Promise.resolve() };
    let lastCheck = 0;
    let cancelled = false;
    const isCancelled = () => {
      // The pod's DELETE lands in the store; read it at most every few seconds.
      if (entry.stop || cancelled) return true;
      if (Date.now() - lastCheck > 5_000) {
        lastCheck = Date.now();
        void getDelegation(args.tenant, args.runId, id).then((r) => void (cancelled = r?.cancelled === true)).catch(() => undefined);
      }
      return false;
    };
    entry.done = run({ id, agent, job, cancelled: isCancelled, ...(resume ? { resume: true } : {}) })
      .then((r) => settle(id, r))
      .catch((err) => settle(id, { status: "failed", result: err instanceof Error ? err.message : String(err) }))
      .finally(() => void inFlight.delete(id));
    inFlight.set(id, entry);
  };
  const loop = (async () => {
    // A worker taking this step over (the last one restarted mid-step): the
    // jobs that one started died with it. Settle them as failed so the
    // parent's model, still polling, hears so and can hand them over again.
    // The runner fails their records the same way when it resumes the run.
    // An unreadable running set is not an empty one: tried again until it
    // reads, before any new claim.
    // Anything already queued was posted by an earlier attempt of this step
    // (serving starts before this attempt's sandbox exists): its pod is gone.
    while (!closed) {
      try {
        for (const id of await runningDelegations(args.tenant, args.runId, args.step)) {
          if (inFlight.has(id)) continue;
          const rec = await getDelegation(args.tenant, args.runId, id);
          // Settled already (the last worker died before it could say so on
          // the running set): its result stands — only the membership goes.
          if (rec && rec.status !== "running" && rec.status !== "queued") await clearRunning(args.tenant, args.runId, args.step, id);
          // The step is re-attaching to its sandbox, and the job's own may
          // have outlived the worker too (FOL-457): the runner picks the
          // job's step up again, or says it cannot, and then the job fails
          // exactly as it did before (the same words, below).
          else if (args.resuming && rec) start(id, rec.agent, rec.job, true);
          else await settle(id, { status: "failed", result: "the worker running this job restarted before it finished — hand it over again if it is still needed" });
        }
        // Re-attaching to a sandbox that outlived its worker: what it queued
        // is still waited for, and is served like anything it posts now.
        if (!args.resuming) await skipQueued("posted by an earlier attempt of this step, which is over", startedAt);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, DELEGATE_POLL_MS));
      }
    }
    while (!closed) {
      let rec: Awaited<ReturnType<typeof claimDelegation>> = null;
      try {
        rec = await claimDelegation(args.tenant, args.runId, args.step, (id) => inFlight.has(id));
      } catch {
        /* the cache blinked; try again on the next tick */
      }
      if (rec) {
        // close() may have begun while the claim was waiting on the cache:
        // the step that asked is done, so the job never starts.
        if (closed) await settle(rec.id, { status: "skipped", result: "the step that asked for it ended before it started" });
        else start(rec.id, rec.agent, rec.job);
        continue;
      }
      await new Promise((r) => setTimeout(r, DELEGATE_POLL_MS));
    }
  })();
  return {
    async close() {
      closed = true;
      for (const e of inFlight.values()) e.stop = true;
      await loop;
      // Anything still queued never starts: the step that asked is done. A
      // failed read is not an empty queue — tried again for about a minute,
      // and the next attempt's start skips whatever is left anyway.
      for (let tries = 0; tries < 60; tries++) {
        try {
          await skipQueued("the step that asked for it ended before it started");
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 1_000));
        }
      }
      for (const e of inFlight.values()) e.stop = true;
      await Promise.all([...inFlight.values()].map((e) => e.done));
    },
  };
}

function newToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/** The runner's side of the seam: a lease for one step. */
export const egressHooks: EgressHooks = {
  renew: (runId) => renewEgressLeases(runId),
  // `step` — the step's index in run.steps, when the runner says (it keys
  // the step's own operator inbox). Not in core's EgressHooks yet, so read
  // as an optional extra.
  async stepEnded({ tenant, runId, step }) {
    await markStepEnded(tenant, runId, step);
  },
  // FOL-655: the attempt that asked these is over; off the open list, and a
  // late answer is refused (closeQuestion keeps one that was answered). With
  // the step's index, every question still open under it goes too: one the
  // store took whose reply never reached the pod is in no trace.
  async closeQuestions({ tenant, runId, ids, step, attempt }) {
    if (attempt) await closeAttempt(tenant, runId, attempt);
    const all = new Set(ids);
    if (typeof step === "number") {
      for (const q of await openQuestions(tenant)) if (q.runId === runId && q.step === step) all.add(q.id);
    }
    for (const id of all) await closeQuestion(tenant, runId, id);
  },
  delegations: serveDelegations,
  async lease({ tenant, runId, grant, test, step, meter, agent, peers, who, delegates, text, generate, secondModel, job }: Parameters<EgressHooks["lease"]>[0] & { step?: number; meter?: string }) {
    const base = egressUrl();
    if (!base) return null;
    const token = newToken();
    const now = Date.now();
    // The proxy decides, not the pod: a site off the list is refused, or
    // only named in the trace while an install is still learning its
    // agents' sites. On the grant, so it travels to every proxy replica.
    // The install's switch, or the account's or workspace's
    // network_enforce: true, which the runner put on the grant. Only ever
    // tightens: a grant saying false cannot loosen the install's true.
    grant.enforce = networkEnforced() || grant.enforce === true;
    // v2 (FOLDRUN_EGRESS_LEASE_V2=1): kept at the token's hash, signed, its
    // grant sealed under the token — a proxy opens it with no account key.
    const v2 = leaseV2();
    const key = v2 ? leaseId(token) : token;
    const lease: Lease = {
      token,
      key,
      ...(v2 ? { v2: true } : {}),
      tenant,
      runId,
      grant,
      createdAt: now,
      renewedAt: now,
      ...(test ? { test: true } : {}),
      ...(Number.isInteger(step) && step! >= 0 ? { step } : {}),
      // The step's traffic receipt (traffic-receipts.ts): not secret.
      ...(typeof meter === "string" && meter ? { meter } : {}),
      ...peerFields({ agent, peers }),
      ...delegateFields({ delegates }),
      ...(generate ? { generate } : {}),
      ...(text === true ? { text: true } : {}),
      ...secondModelFields({ secondModel }),
      ...jobFields({ job }),
      ...(who ? { who } : {}),
    };
    await store().put(lease);
    const mine: Issued = { lease, merged: {} };
    issued.set(key, mine);
    const door = forwardDoorUrl(base, token);
    let releasedHere = false;
    const self: EgressLease = {
      url: `${base}/e/${token}`,
      // The search door (search-door.ts): only a grant with `search` is
      // answered there, so naming it to every lease opens nothing.
      search: `${base}/s/${token}`,
      ...(door ? { proxy: door, ca: egressCaPem(), enforce: grant.enforce } : {}),
      // The memory store shares the grant by reference, so a commit there
      // is a no-op; Redis needs the additions written.
      commit: () => store().put(lease),
      liveAttempt: async (id) => {
        if (!lease.who || releasedHere) return;
        const { workspace: project, attempt } = lease.who;
        lease.who = { ...lease.who, attempt: id ?? undefined };
        await store().put(lease, true);
        if (!id && attempt) {
          const sources = await liveSources(tenant, runId, { project, attempt });
          for (const { key, session } of Object.values(sources)) if (session) {
            const meta = await liveMeta(tenant, key, session);
            if (meta && !meta.ended && meta.step !== undefined && meta.generation)
              await updateLiveSession(tenant, runId, { ...meta, project, session, attempt, step: meta.step, generation: meta.generation }, "end", Buffer.alloc(0));
          }
        }
      },
      drainLog: async () => formatDrain(await store().drain(key)),
      // What the step's relays moved through the proxy, every lease of the
      // step together (traffic-receipts.ts). Kept after release.
      traffic: async () => {
        const k = receiptKeyOf(lease);
        if (!k) return null;
        // After the release: the exchanges it left in flight here end first
        // (a sandbox that is gone closes them at once), at most 10 s. Before
        // it, a read is a reading of what has landed so far, and changes
        // nothing about the meters (Codex: a read must not start a release).
        if (releasedHere) await exchangesSettled(token, 10_000);
        return readReceipt(k);
      },
      release: async () => {
        releasedHere = true;
        reported.delete(token);
        forgetHookAnswers(token);
        // Tunnels this process holds under the lease close now, so their last
        // checkpoints are sent before the runner reads the receipt. A proxy
        // replica elsewhere closes its own at its next sweep: settlement
        // (traffic plan, step 2) covers that.
        closeTunnelsOf(token);
        // Its exchanges' meters too (traffic-exchanges.ts).
        closeExchangesOf(token);
        await forgetSecond(lease.key);
        // FOL-145: the step is over, so is every vendor door credential minted
        // under it — the door closes their tunnels within a second.
        if (lease.grant.vendorDoor) {
          await revokeVendorCredentialsForLease(lease.key).catch((err) => opsError("egress.vendor_door_not_revoked", err, { runId }));
        }
        if (!lease.v2) {
          // v1: the proxy wrote the vault itself on each rotation; a write
          // that failed is made here, from the rotation record, before the
          // record goes. This worker holds the account keys that open it.
          await mergeRotations(mine).catch((err) => opsError("egress.rotations_not_saved", err, { runId }));
          issued.delete(key);
          return store().del(key, runId);
        }
        // A refresh token the provider rotated during the step goes to the
        // vault now. The lease goes too — no new request is honoured — but
        // its rotation record stays a little longer: a refresh already in
        // flight may still record one. It is merged again after that grace
        // (settleReleased), and on every heartbeat until it is saved.
        await mergeRotations(mine).catch((err) => opsError("egress.rotations_not_saved", err, { runId, retrying: true }));
        mine.released = Date.now();
        mine.lease.renewedAt = mine.released;
        // The lease goes and what a worker after a restart needs to finish
        // this comes, in one transaction. If it fails, the lease is still
        // there (and recoverable as a live one); every settle tries again
        // before anything else.
        mine.recoveryKept = await store().releaseKeeping(lease, mine.released).then(
          () => true,
          (err) => {
            opsError("egress.lease_not_released", err, { runId, retrying: true });
            return false;
          },
        );
        // Retried until it settles (a store that is down now may not be in a
        // minute), not left to the next run's heartbeat: an idle worker has
        // none. Backs off to ten minutes, gives up after about ten hours.
        const settle = (attempt: number) =>
          setTimeout(async () => {
            if (!(await settleReleased(key, mine).catch(() => false)) && attempt < 60) settle(attempt + 1);
          }, attempt === 0 ? rotationGraceMs() : Math.min(30_000 * 2 ** Math.min(attempt, 5), 600_000)).unref();
        settle(0);
      },
    };
    return self;
  },
};

/** For tests only: record a rotation on a live lease exactly as the proxy
 *  does after a refresh (compare-and-set against `used`). */
export async function recordRotationForTest(
  token: string,
  name: string,
  r: Rotation,
  used: string,
  /** A released lease: what a proxy still holding it would know. */
  gone?: { tenant: string; runId: string; healthKeys?: Record<string, string> },
): Promise<boolean> {
  const lease: Lease | null = (await store().get(token)) ??
    (gone ? { token, key: leaseId(token), v2: true, tenant: gone.tenant, runId: gone.runId, grant: { secrets: {}, healthKeys: gone.healthKeys ?? {} }, createdAt: Date.now(), renewedAt: Date.now() } : null);
  if (!lease) throw new Error("no such lease");
  return store().rotate(lease, name, r, used);
}

/** For tests and the status line: how many leases are live. */
export function liveLeases(): Promise<number> {
  return store().size();
}

/** How many live leases are v1 (keyed by token, sealed under the account
 *  key). Zero is when an egress pod may drop the install key. */
export function legacyLeases(): Promise<number> {
  return store().legacy();
}

/** The leases this worker process wrote, by store key, while they live:
 *  only the writer of a v2 lease knows its token, which opens the rotation
 *  record the proxy keeps beside it (a v1 one's opens with the account key,
 *  and is merged too, for a vault write the proxy could not make). `merged` is, per secret, the value
 *  this worker last wrote to the vault. */
interface Issued {
  lease: Lease;
  /** Per secret: the grant value a rotation chain started from, and the
   *  value this worker last wrote to the vault for it. A re-grant starts a
   *  new chain. */
  merged: Record<string, Saved & { synced?: boolean }>;
  /** When the step released it: the lease is gone, its rotation record kept
   *  until a merge after the grace has saved everything (settleReleased). */
  released?: number;
  /** The merge in progress, so the next waits for it. */
  merging?: Promise<unknown>;
  /** Taken on from a worker that stopped while the lease was live: merged
   *  by the recovery loop until the lease is gone. */
  orphan?: boolean;
  /** False: the release transaction (lease out, recovery record in) has
   *  not gone through yet — the lease is still live; settling retries it. */
  recoveryKept?: boolean;
}
const issued = new Map<string, Issued>();

/** Which vault scope a granted secret came from: the workspace named in its
 *  health key, the account for "account:NAME", and — for a grant from a
 *  runner that did not say — the lease's workspace, then the account. */
export function secretWorkspace(grant: EgressGrant, who: LeaseWho | undefined, name: string): string | undefined {
  const key = grant.healthKeys?.[name];
  if (key) return /^workspace:(.+):[^:]+$/.exec(key)?.[1];
  return who?.workspace;
}

/** Rotations this proxy could not record (the store failed after the
 *  provider had rotated), by lease key: used here, written again on the
 *  lease's next request, and retried in the background (retryUnsaved) so a
 *  step's last request is not the end of it. */
/** One refresh this proxy could not record: from `used` to `next`. */
interface HeldStep {
  used: string;
  next: string;
  at: number;
}
const unsaved = new Map<string, { lease: Lease; held: Map<string, { base: string; steps: HeldStep[] }> }>();

/** Write what this proxy holds for one lease, each refresh in the order it
 *  happened — never collapsed, so a store that already has an intermediate
 *  value still takes the rest. `current` is the lease as a request found it
 *  now (a re-grant since drops what it held), or null for the background
 *  retry, which goes by the lease it was held with. */
const flushing = new Map<string, Promise<void>>();
function flushUnsaved(key: string, current: Lease | null): Promise<void> {
  // One flush per lease at a time: the background retry and a request must
  // not both write (and remove) the same chain's steps.
  const run = (flushing.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => flushOnce(key, current));
  flushing.set(key, run);
  void run.finally(() => {
    if (flushing.get(key) === run) flushing.delete(key);
  }).catch(() => undefined);
  return run;
}

async function flushOnce(key: string, current: Lease | null): Promise<void> {
  const entry = unsaved.get(key);
  if (!entry) return;
  const lease = current ?? entry.lease;
  for (const [name, chain] of entry.held) {
    // A re-grant since made it another chain's: dropped, never written over
    // the new one's record.
    if (current && current.grant.secrets[name]?.value !== chain.base) {
      entry.held.delete(name);
      continue;
    }
    try {
      while (chain.steps.length) {
        const step = chain.steps[0]!;
        // Kept no longer than the lease could live. Otherwise compared and
        // set like the first try: written, already there, or superseded by
        // a newer one (another replica) — the step is done with either way.
        if (Date.now() - step.at <= LEASE_MAX_AGE_MS) await store().rotate(lease, name, { base: chain.base, next: step.next }, step.used, step.at);
        // That step, and only that one, is done with.
        const i = chain.steps.indexOf(step);
        if (i >= 0) chain.steps.splice(i, 1);
      }
      if (entry.held.get(name) === chain && !chain.steps.length) entry.held.delete(name);
    } catch {
      break; // the store is still refusing; the next try goes on from here
    }
  }
  if (!entry.held.size) unsaved.delete(key);
}

/** The background retry: every held rotation, until the store takes it or
 *  the lease's window is over. Backs off to a minute. */
let unsavedTimer: NodeJS.Timeout | null = null;
function retryUnsaved(attempt = 0): void {
  if (unsavedTimer) return;
  unsavedTimer = setTimeout(async () => {
    unsavedTimer = null;
    for (const key of [...unsaved.keys()]) await flushUnsaved(key, null).catch(() => undefined);
    if (unsaved.size) retryUnsaved(attempt + 1);
  }, Math.min(1_000 * 2 ** attempt, 60_000));
  unsavedTimer.unref();
}

/** This lease's rotations: the store's, with any this proxy still holds
 *  unwritten over them — written now if the store takes them. */
async function rotationsOf(lease: Lease): Promise<Record<string, Rotation>> {
  if (unsaved.has(lease.key)) await flushUnsaved(lease.key, lease);
  const held = unsaved.get(lease.key)?.held;
  const mine = held
    ? Object.fromEntries([...held].filter(([, c]) => c.steps.length).map(([n, c]) => [n, { base: c.base, next: c.steps[c.steps.length - 1]!.next }]))
    : {};
  return { ...(await store().rotations(lease)), ...mine };
}

/**
 * Write a rotated refresh token to the vault copy the grant came from,
 * compare-and-set against `from`. When the grant names its origin
 * (healthKeys), only that copy: core's replaceOAuth2RefreshToken falls back
 * to the account's copy when the workspace's does not match, and an account
 * secret holding the same value must never take a workspace's rotation. A
 * grant that does not say keeps that fallback, as before.
 */
function writeRefreshToken(lease: Lease, name: string, from: string, refresh: string): boolean {
  const named = lease.grant.healthKeys?.[name];
  const workspace = secretWorkspace(lease.grant, lease.who, name);
  if (named && workspace) {
    const cur = getSecret(lease.tenant, name, workspace);
    if (!cur || cur.scope !== "workspace" || cur.value !== from) return false;
  }
  return replaceOAuth2RefreshToken(lease.tenant, name, workspace, from, refresh);
}

/** The refresh token inside a stored oauth2 value, or null. */
function refreshTokenOf(value: string): string | null {
  if (!isOAuth2Value(value)) return null;
  try {
    const config = JSON.parse(value.slice(value.indexOf("{"))) as { refresh_token?: unknown };
    return typeof config.refresh_token === "string" ? config.refresh_token : null;
  } catch {
    return null;
  }
}

/**
 * The worker's half of a v2 lease's OAuth rotation: every refresh token the
 * proxy recorded as rotated is written to the vault copy it came from —
 * compare-and-set against what this lease started from (or last wrote), so
 * a credential a person reconnected meanwhile is never overwritten. Run on
 * every heartbeat and at release. Returns how many copies were written.
 */
function mergeRotations(entry: Issued): Promise<{ written: number; ok: boolean }> {
  // One at a time per lease: a heartbeat and the release merging at once
  // could both write over the same value and settle the older rotation.
  // And one worker at a time across workers: one that took an orphaned or
  // released lease on may be merging it while its first worker still is.
  const run = (entry.merging ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const unlock = await lockFor("merge", entry.lease.key);
    if (!unlock) return { written: 0, ok: false };
    try {
      return await mergeOnce(entry);
    } finally {
      await unlock();
    }
  });
  entry.merging = run;
  return run;
}

async function mergeOnce(entry: Issued): Promise<{ written: number; ok: boolean }> {
  const { lease } = entry;
  const rotations = await store().rotations(lease);
  let written = 0;
  let ok = true;
  for (const [name, r] of Object.entries(rotations)) {
    // Stale: the runner has re-granted this name since. (A released lease's
    // grant was emptied with it; its record is what is left to go by.)
    if (!entry.released && lease.grant.secrets[name]?.value !== r.base) continue;
    const workspace = secretWorkspace(lease.grant, lease.who, name);
    const write = (from: string, value: string): boolean => {
      const refresh = refreshTokenOf(value);
      return refresh ? writeRefreshToken(lease, name, from, refresh) : false;
    };
    // The vault moved off what this lease used: another lease holding the
    // same credential saved its own rotation (the two shared one exchange,
    // then went on separately). Written over only when ours descends from
    // the vault's value along the recorded chain — the provider made ours
    // from it, through however many refreshes. A person's reconnect is on
    // no chain of ours, and is never overwritten.
    const catchUp = async (next: string): Promise<boolean> => {
      const cur = getSecret(lease.tenant, name, workspace)?.value;
      if (!cur || cur === next) return false;
      return (await store().descends(lease, name, cur, next)) ? write(cur, next) : false;
    };
    const checkpoint = async (c: Saved & { synced?: boolean }): Promise<boolean> => {
      try {
        await store().markSaved(lease, name, { base: c.base, value: c.value, prev: c.prev, done: c.done });
        c.synced = true;
        return true;
      } catch {
        c.synced = false;
        ok = false;
        return false;
      }
    };
    try {
      // What the vault holds for this chain: what this worker (or, after a
      // restart, the one before it) last wrote, else the chain's start.
      const seen = entry.merged[name] ?? r.saved;
      let chain = seen && seen.base === r.base ? { ...seen } : undefined;
      if (chain && !chain.done) {
        // Checkpointed, maybe not written (a worker died between the two, or
        // the write threw). Finished the same way: over what it was written
        // over, or over an older rotation another lease saved meanwhile.
        if (write(chain.prev, chain.value) || (await catchUp(chain.value))) written++;
        chain.done = true;
        entry.merged[name] = chain;
        if (!(await checkpoint(chain))) continue;
      } else if (chain && entry.merged[name]?.synced === false && !(await checkpoint(entry.merged[name]!))) {
        continue;
      }
      const used = chain ? chain.value : r.base;
      if (used === r.next) continue;
      // The intent first: without it a worker after this one could not tell
      // which value the vault holds. No checkpoint, no write.
      chain = { base: r.base, value: r.next, prev: used, done: false };
      if (!(await checkpoint(chain))) continue;
      entry.merged[name] = chain;
      if (write(used, r.next) || (await catchUp(r.next))) written++;
      // Written, or the vault holds something newer than this rotation, or
      // what a person put there (a reconnect): either way it is settled.
      chain.done = true;
      await checkpoint(chain);
    } catch (err) {
      opsError("egress.rotation_not_saved", err, { runId: lease.runId });
      ok = false; // the next heartbeat tries again
    }
  }
  return { written, ok };
}

/** How long a released lease's rotation record outlives it: longer than a
 *  token refresh already in flight can take (three tries, 15 s each). */
function rotationGraceMs(): number {
  const v = process.env.FOLDRUN_EGRESS_ROTATION_GRACE_MS;
  return v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : 120_000;
}

/** A released lease, once its grace is over: merge what is left, and when
 *  everything is saved, the record goes. True when it is settled. */
async function settleReleased(key: string, entry: Issued, now = Date.now()): Promise<boolean> {
  if (issued.get(key) !== entry || entry.released === undefined) return true;
  if (now - entry.released < rotationGraceMs()) return false;
  // One worker at a time: the one that released it and one that recovered
  // it after a restart elsewhere may both be trying.
  const unlock = await lockFor("settle", key);
  if (!unlock) return false;
  try {
    // The recovery record first, if the release could not write it: until
    // it is there, a restart of this worker would lose what is left.
    if (entry.recoveryKept === false) {
      entry.recoveryKept = await store().releaseKeeping(entry.lease, entry.released).then(() => true, () => false);
      if (!entry.recoveryKept) return false;
    }
    // Read before the merge: if a proxy writes a rotation after the merge
    // read the record, the records stay and this settles again later.
    const version = await store().rotationVersion(entry.lease).catch(() => null);
    if (version === null) return false;
    const m = await mergeRotations(entry).catch(() => null);
    if (!m?.ok || issued.get(key) !== entry) return false;
    if (!(await store().settle(entry.lease, version).catch(() => false))) return false;
    issued.delete(key);
    return true;
  } finally {
    await unlock();
  }
}

/** This process, to the settle lock. */
const instance = crypto.randomUUID();
const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** A worker-wide lock on one lease (settling it, or merging it), or null
 *  when another worker holds it. No Redis: this process is the only one. */
async function lockFor(kind: "settle" | "merge", key: string): Promise<(() => Promise<void>) | null> {
  if (!cacheEnabled() || inMemory.has(key)) return async () => undefined;
  const r = cache()!;
  const lock = `egress:${kind}:${key}`;
  const got = await r.set(lock, instance, "PX", 120_000, "NX").catch(() => null);
  if (got !== "OK") return null;
  return async () => {
    await r.eval(UNLOCK, 1, lock, instance).catch(() => undefined);
  };
}

/**
 * Released v2 leases whose rotations nobody has saved — the worker that
 * released them stopped during the grace, or before a failed merge could be
 * retried. Their recovery record (releaseKeeping) carries what it takes:
 * the run, the account, which vault copy each secret came from, and the
 * token wrapped for a worker. Taken on as released, so the next settle
 * saves them; the grace still counts from the original release.
 */
async function recoverReleased(now: number): Promise<void> {
  if (!cacheEnabled() || !(await redisReady())) return;
  const r = cache()!;
  for (const id of await r.smembers(RECOVERING)) {
    if (issued.has(id)) continue;
    const raw = await r.get(rrecover(id));
    if (!raw) {
      await r.srem(RECOVERING, id); // expired with nothing left to do
      continue;
    }
    try {
      const w = JSON.parse(raw) as { rec?: string; sig?: string };
      if (typeof w.rec !== "string" || typeof w.sig !== "string" || !verifyRecoveryRecord(w.rec, w.sig)) continue;
      const rec = JSON.parse(w.rec) as { kind?: string; id?: string; runId?: string; tenant?: string; releasedAt?: number; wrap?: string; healthKeys?: Record<string, string>; who?: LeaseWho };
      if (rec.kind !== "recover" || rec.id !== id || typeof rec.runId !== "string" || typeof rec.tenant !== "string" || typeof rec.wrap !== "string") continue;
      const token = unwrapTokenForWorker(rec.wrap, id);
      if (!token) continue;
      const lease: Lease = {
        token,
        key: id,
        v2: true,
        tenant: rec.tenant,
        runId: rec.runId,
        grant: { secrets: {}, healthKeys: rec.healthKeys ?? {} },
        createdAt: now,
        renewedAt: now,
        ...(rec.who ? { who: rec.who } : {}),
      };
      issued.set(id, { lease, merged: {}, released: typeof rec.releasedAt === "number" ? rec.releasedAt : 0 });
    } catch {
      continue;
    }
  }
}

/**
 * A worker that took a run over from one that stopped: the v2 leases still
 * live for the run, which the stopped worker wrote. Their record carries the
 * token wrapped under a key only a worker derives; with it, this worker can
 * open the rotation record and save what the proxy rotated meanwhile.
 */
async function recoverIssued(runId: string, now: number): Promise<void> {
  if (!cacheEnabled() || !(await redisReady())) return;
  for (const id of await cache()!.smembers(rrun(runId))) {
    if (!/^[0-9a-f]{64}$/.test(id) || issued.has(id)) continue;
    const lease = await liveLeaseOf(id);
    if (!lease) continue;
    lease.renewedAt = now;
    // This worker never holds its release: the recovery loop keeps merging
    // it after the run's heartbeats stop, until the lease is gone.
    issued.set(id, { lease, merged: {}, orphan: true });
  }
}

/** A live v2 lease by its id, opened through the token its record wraps for
 *  a worker; null when there is none, or it is not the worker's. */
async function liveLeaseOf(id: string): Promise<Lease | null> {
  const raw = await cache()!.get(rkey(id));
  if (!raw) return null;
  let token: string | null = null;
  try {
    const w = JSON.parse(raw) as { v?: number; rec?: string; sig?: string };
    if (w.v !== 2 || typeof w.rec !== "string" || typeof w.sig !== "string" || !verifyLeaseRecord(w.rec, w.sig)) return null;
    const rec = JSON.parse(w.rec) as { wrap?: unknown };
    if (typeof rec.wrap === "string") token = unwrapTokenForWorker(rec.wrap, id);
  } catch {
    return null;
  }
  return token ? ((await getV2(token)) ?? null) : null;
}

/** How long a run's driver may be silent before a live lease of it with
 *  rotations is taken on by whichever worker's recovery loop finds it. */
const orphanMs = () => {
  const v = process.env.FOLDRUN_EGRESS_ORPHAN_MS;
  return v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : 5 * 60_000;
};

/**
 * Live v2 leases whose worker stopped before releasing them, with rotations
 * nobody has saved: no heartbeat of their run for orphanMs. Found by their
 * rotation records; taken on so the recovery loop merges them until the
 * lease is gone. (A worker that resumes the run takes them on too; the merge
 * lock keeps the two apart.)
 */
async function recoverOrphans(now: number): Promise<void> {
  if (!cacheEnabled() || !(await redisReady())) return;
  const r = cache()!;
  let cursor = "0";
  do {
    const [next, keys] = await r.scan(cursor, "MATCH", "egress:rot:*", "COUNT", 200);
    cursor = next;
    for (const k of keys) {
      const id = k.slice("egress:rot:".length);
      if (!/^[0-9a-f]{64}$/.test(id) || issued.has(id)) continue;
      const lease = await liveLeaseOf(id);
      if (!lease) continue; // released (RECOVERING has it) or gone
      const beat = Number((await r.get(rbeat(lease.runId))) ?? 0);
      if (now - Math.max(beat, lease.createdAt) < orphanMs()) continue;
      lease.renewedAt = now;
      issued.set(id, { lease, merged: {}, orphan: true });
    }
  } while (cursor !== "0");
}

/**
 * The proxy's half: a refresh during `forward` came back with a new refresh
 * token. Recorded beside the lease, so every replica uses it from the next
 * request on. A v1 lease's proxy holds the account keys and also writes the
 * vault itself, as before v2 — to the scope the secret came from.
 */
async function keepRotation(lease: Lease, name: string, base: string | undefined, used: string, next: string): Promise<void> {
  // When the provider answered: what orders this rotation against another
  // lease's of the same credential, however late it is written.
  const at = Date.now();
  if (!lease.v2) {
    // v1: this proxy holds the account keys and writes the vault itself —
    // over what this refresh used, or, when an earlier write failed and the
    // vault still holds the chain's start, over that.
    const refresh = refreshTokenOf(next);
    try {
      if (refresh && !writeRefreshToken(lease, name, used, refresh) && base && base !== used) {
        writeRefreshToken(lease, name, base, refresh);
      }
    } catch (err) {
      opsError("egress.rotation_not_saved", err);
    }
  }
  // `base` is the grant's value when the refresh began, never as it is now:
  // a re-grant meanwhile (a person reconnected) starts a chain this refresh
  // is not part of.
  if (!base) return;
  // And a refresh that finished after such a re-grant must not overwrite
  // the new chain's record: the lease as it is now decides.
  const now = await store().get(lease.token).catch(() => lease);
  if (now && now.grant.secrets[name]?.value !== base) return;
  try {
    // Only over the record this refresh started from: two requests sharing
    // one exchange both land here, and the later callback must not put its
    // (older) token over one a refresh after it recorded.
    await store().rotate(lease, name, { base, next }, used, at);
  } catch (err) {
    // The provider has already revoked the old one: hold the new one here,
    // use it, and write it as soon as the store takes it — on the lease's
    // next request through this proxy, or by the background retry.
    opsError("egress.rotation_not_recorded", err, { retrying: true });
    const entry = unsaved.get(lease.key) ?? { lease, held: new Map<string, { base: string; steps: HeldStep[] }>() };
    const prev = entry.held.get(name);
    if (prev && prev.base === base) {
      const last = prev.steps[prev.steps.length - 1];
      // Held already, or a delayed callback from a value the held chain has
      // already moved past (A→B arriving after B→C was held): left out.
      const known = prev.steps.some((st) => st.next === next) || (last && used !== last.next && prev.steps.some((st) => st.used === used || st.next === used));
      if (!known) prev.steps.push({ used, next, at });
    } else {
      entry.held.set(name, { base, steps: [{ used, next, at }] });
    }
    unsaved.set(lease.key, entry);
    if (unsaved.size > 1000) unsaved.delete(unsaved.keys().next().value!);
    retryUnsaved();
  }
}

/**
 * Released leases settle without anyone's heartbeat: every minute (and at
 * once) this worker takes on those a stopped worker left (recoverReleased)
 * and settles every released one whose grace is over. A worker with no run
 * to drive still does it. Returns a stop function.
 */
export function startEgressRotationRecovery(everyMs = 60_000): () => void {
  let busy = false;
  const tick = async () => {
    // Not gated on FOLDRUN_EGRESS_LEASE_V2: that switch decides what NEW
    // leases look like. v2 leases and recovery records already in Redis are
    // still settled after it is turned off, or their rotated refresh tokens
    // would expire there without reaching the vault.
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      await recoverReleased(now).catch(() => undefined);
      await recoverOrphans(now).catch(() => undefined);
      for (const [key, entry] of issued) {
        if (entry.released !== undefined) await settleReleased(key, entry, now).catch(() => false);
        else if (entry.orphan) {
          // Merged while it lives; once the lease is gone (released by a
          // worker that resumed the run, or expired), so is this.
          if (!(await cache()?.exists(rkey(key)).catch(() => 1))) {
            issued.delete(key);
            continue;
          }
          entry.lease.renewedAt = now;
          await mergeRotations(entry).catch(() => undefined);
        }
      }
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The driver's heartbeat, for the leases of one run: every lease the run
 * holds gets the full window again. Called by the worker beside the claim
 * heartbeat (queue.ts), so a lease lives exactly as long as its driver
 * does, however long the step runs. Returns how many were renewed.
 */
export async function renewEgressLeases(runId: string, now = Date.now()): Promise<number> {
  const n = await store().touchRun(runId, now);
  // Whatever the switch says now (see startEgressRotationRecovery).
  await recoverIssued(runId, now).catch(() => undefined);
  await recoverReleased(now).catch(() => undefined);
  // And the refresh tokens the proxy rotated since the last beat go to the
  // vault, so a step that runs for hours does not leave the next run with
  // one the provider revoked hours ago.
  for (const [key, entry] of issued) {
    // One this worker never released (its step died mid-flight) is forgotten
    // after the lease's own window; Redis has expired the lease by then.
    if (now - entry.lease.renewedAt > LEASE_MAX_AGE_MS) {
      issued.delete(key);
      continue;
    }
    if (entry.released !== undefined) {
      // Released: once the grace is over and everything is saved, the
      // record goes too; until then each heartbeat tries again.
      await settleReleased(key, entry, now);
      continue;
    }
    if (entry.lease.runId !== runId) continue;
    entry.lease.renewedAt = now;
    await mergeRotations(entry).catch((err) => opsError("egress.rotations_not_saved", err, { runId, retrying: true }));
  }
  return n;
}

/** Memory-store leases whose driver stopped renewing. Redis expires its
 *  own; only the memory store needs a broom. Exported for the test. */
export function sweepLeases(now = Date.now()): number {
  let swept = 0;
  pruneMemoryRotated(now);
  for (const [key, l] of memoryLeases) {
    if (now - l.renewedAt > LEASE_MAX_AGE_MS) {
      void memoryStore.del(key);
      inMemory.delete(key);
      swept++;
    }
  }
  // A worker's own record of a lease it never released (it was swept, or
  // expired in Redis) goes with it after the same window.
  for (const [key, e] of issued) if (now - e.lease.renewedAt > LEASE_MAX_AGE_MS && !memoryLeases.has(key)) issued.delete(key);
  return swept;
}

/**
 * `/e/<token>/<absolute url>` → the lease and the target. The target is
 * the raw remainder of the request path, so `https://` survives (a URL
 * parser would collapse the double slash) and the query rides along.
 */
export function parseEgressPath(rawUrl: string): { token: string; target: string } | null {
  const m = rawUrl.match(/^\/e\/([A-Za-z0-9_-]{16,})\/(https?:\/\/.+)$/);
  if (!m) return null;
  return { token: m[1], target: m[2] };
}

/**
 * The substitution for one request: placeholders in `text` are filled
 * only for secrets granted to `host`. Pure, so the rule is testable
 * without a server. Returns the filled text and which names were used.
 */
export function fillForHost(
  text: string,
  host: string,
  secrets: Record<string, string>,
  grant: EgressGrant,
): { text: string; used: string[] } {
  const allowed: Record<string, string> = {};
  const used: string[] = [];
  for (const name of placeholderNames(text)) {
    const g = grant.secrets[name];
    if (!g || !g.hosts.some((h) => grantCovers(h, host))) continue;
    if (name in secrets) {
      allowed[name] = secrets[name];
      used.push(name);
    }
  }
  return { text: substitutePlaceholders(text, allowed), used };
}

/**
 * A URL's placeholders as clients actually send them. Python's `requests`
 * percent-encodes `${K}` in a query to `$%7BK%7D` (or `%24%7BK%7D`), and
 * curl's URL globbing turns `${K}` into `$K`; each goes back to `${K}` so
 * fillForHost sees it. Only names granted to this host are touched, so a
 * `$WORD` that is not a secret of this step stays exactly as sent.
 */
export function placeholdersInUrl(url: string, host: string, grant: EgressGrant): string {
  const names = Object.entries(grant.secrets).filter(([, g]) => g.hosts.some((h) => grantCovers(h, host))).map(([n]) => n);
  if (!names.length) return url;
  let out = url.replace(/(?:\$|%24)%7B([A-Z][A-Z0-9_]*)%7D/gi, (whole, name: string) => (names.includes(name) ? `\${${name}}` : whole));
  out = out.replace(/\$([A-Z][A-Z0-9_]*)(?![A-Z0-9_{])/g, (whole, name: string) => (names.includes(name) ? `\${${name}}` : whole));
  return out;
}

/** FOL-695: the sentence refusing `host` to a lease whose run was started
 *  with its own hosts, or null when the run named none or names this one. */
export function runHostsRefusal(grant: EgressGrant, host: string): string | null {
  if (!grant.runAllow) return null;
  if (runHostAllows(grant.runAllow, host)) return null;
  return `egress: ${normalHost(host)} is not among the hosts this run was started with (allowedHosts). Refused.`;
}

/** A host the step's own model supply is granted for (foldrun's models):
 *  reached by a held run only for the model call itself (forward()). */
function supplyHost(grant: EgressGrant, host: string): boolean {
  return Object.values(grant.secrets).some((g) => !!g.supply && g.hosts.some((h) => grantCovers(h, host)));
}

/** Is `host` one a secret on this grant may be sent to? A grant's hosts may
 *  be sites (`*.example.com`) since secrets can be bound to them. */
export function grantedHost(grant: EgressGrant, host: string): boolean {
  return Object.values(grant.secrets).some((g) => g.hosts.some((h) => grantCovers(h, host)));
}

/** One granted host against a request's: the exact host (a port is part of
 *  it, as hostOf writes it), or a bound site, which covers every port. */
function grantCovers(granted: string, host: string): boolean {
  return granted.toLowerCase() === host.toLowerCase() || (!granted.includes(":") && siteCovers(granted, host));
}

/**
 * An Authorization header, filled. `Basic` carries `user:password` in
 * base64, where a `${NAME}` cannot be seen — `curl -u "$USER:$KEY"` in a
 * sandbox holding placeholders sends exactly that — so it is decoded,
 * filled for the host, and encoded again. Anything else is filled as text.
 */
export function fillBasicAuth(value: string, host: string, secrets: Record<string, string>, grant: EgressGrant): { text: string; used: string[] } {
  const m = value.match(/^(Basic\s+)([A-Za-z0-9+/=]+)\s*$/i);
  if (m) {
    const decoded = Buffer.from(m[2], "base64").toString("utf8");
    if (placeholderNames(decoded).length) {
      const inner = fillForHost(decoded, host, secrets, grant);
      return { text: `${m[1]}${Buffer.from(inner.text, "utf8").toString("base64")}`, used: inner.used };
    }
  }
  return fillForHost(value, host, secrets, grant);
}

/**
 * What test mode does with one request, given the lease's word on whether
 * the run is a test. Pure apart from reading the body, which it does only
 * when the policy needs it: a write to a host that is not read-safe is
 * refused with a body naming what would have gone; a Resend send is
 * pointed at the sink and marked; reads pass; a live lease passes
 * everything. Exported so the rule is a test and not a network call.
 */
/** The most of a body a test run's held request is read for (Codex, 3 Dec
 *  2026): past it the request is refused unread, never buffered whole. */
export const TEST_BODY_MAX = 1024 * 1024;
class TestBodyTooLarge extends Error {}
async function readTestBody(req: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > TEST_BODY_MAX) throw new TestBodyTooLarge();
    parts.push(c);
  }
  return Buffer.concat(parts);
}

export async function testModeVerdict(
  test: boolean,
  method: string,
  host: string,
  target: string,
  readBody: () => Promise<Buffer>,
): Promise<
  | { kind: "pass" }
  | { kind: "refuse"; status: number; body: string; text: string; effect: TestEffect }
  | { kind: "forward"; body: Buffer; text: string; effect: TestEffect }
> {
  if (!test) return { kind: "pass" };
  const targetPath = (() => {
    try {
      return new URL(target).pathname;
    } catch {
      return "";
    }
  })();
  const verdict = testPolicy(method, host, targetPath);
  if (verdict.action === "allow") return { kind: "pass" };
  let raw: string;
  try {
    raw = ["GET", "HEAD"].includes(method.toUpperCase()) ? "" : (await readBody()).toString("utf8");
  } catch (err) {
    if (!(err instanceof TestBodyTooLarge)) throw err;
    const summary = `a body over ${TEST_BODY_MAX} bytes, not read`;
    return { kind: "refuse", status: 413, body: refusalBody(method, host, targetPath, ""), text: `test: ${method} ${host}${targetPath} refused — ${summary}`, effect: { kind: "refused", host, method, path: targetPath, summary } };
  }
  // Never a value: what the pod sent carried placeholders, and the summary
  // is cut before any substitution — so the trace can quote it.
  const summary = bodySummary(raw);
  if (verdict.action === "rewrite") {
    const rewritten = rewriteResendEmail(raw);
    if (rewritten) {
      const to = rewritten.to.join(", ") || "(nobody)";
      return {
        kind: "forward",
        body: Buffer.from(rewritten.body, "utf8"),
        text: `test: ${method} ${host}${targetPath} redirected to ${TEST_SINK_EMAIL} — would have gone to ${to}`,
        effect: { kind: "redirected", host, method, path: targetPath, summary: `would have gone to ${to}` },
      };
    }
    return {
      kind: "refuse",
      status: 403,
      body: refusalBody(method, host, targetPath, raw),
      text: `test: ${method} ${host}${targetPath} refused — a send whose body could not be redirected: ${summary}`,
      effect: { kind: "refused", host, method, path: targetPath, summary },
    };
  }
  return {
    kind: "refuse",
    status: 403,
    body: refusalBody(method, host, targetPath, raw),
    text: `test: ${method} ${host}${targetPath} refused — would have sent ${summary || "(empty body)"}`,
    effect: { kind: "refused", host, method, path: targetPath, summary: summary || "(empty body)" },
  };
}

/**
 * A frame of what a step's browser shows, for the run page's live view
 * (live-view.ts). The lease is the credential: it names the account and the
 * run, so a step can only ever paint its own run, and a finished step's
 * token is refused like any other request of a step that is over. Nothing
 * is forwarded anywhere; the frame is held for the dashboard and expires.
 */
async function handleLive(req: http.IncomingMessage, res: http.ServerResponse, token: string, deny: (s: number, m: string) => void): Promise<void> {
  if (req.method !== "POST") return deny(405, "live: POST a JPEG frame");
  let lease: Lease | null;
  try {
    lease = await openLease(token, "live");
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return deny(503, err.message);
    throw err;
  }
  if (!lease) return deny(401, "live: no such lease — the step it belonged to is over");
  const header = (name: string) => {
    const v = req.headers[name];
    return (Array.isArray(v) ? v[0] : v ?? "").toString();
  };
  const agent = header("x-foldrun-agent").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64) || "agent";
  const sessionId = header("x-foldrun-session-id"), generation = header("x-foldrun-generation");
  if ((sessionId || generation) && (!liveId(sessionId) || !/^\d+$/.test(generation) || !Number.isSafeInteger(Number(generation))))
    return deny(400, "live: supply a sessionId and nonnegative generation together");
  const session = header("x-foldrun-session") || (header("x-foldrun-attempt") && sessionId);
  const kind = header("x-foldrun-live") || "frame";
  if (!session && kind === "end") {
    await endLiveFrame(lease.tenant, lease.runId, agent);
    res.writeHead(204).end();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > LIVE_MAX_FRAME) return deny(413, `live: a frame is at most ${LIVE_MAX_FRAME} bytes`);
    chunks.push(c as Buffer);
  }
  const jpeg = Buffer.concat(chunks);
  // A JPEG starts FF D8; anything else is not a frame and is not kept.
  if ((!session || kind === "frame") && (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)) return deny(415, "live: a frame is a JPEG");
  let page = header("x-foldrun-page");
  try { page = decodeURIComponent(page); } catch { /* as sent */ }
  let browser;
  try { browser = browserLaunch(JSON.parse(header("x-foldrun-browser"))); } catch { /* older gallery */ }
  const launch = {
    ...(browser ? { browser } : {}),
    engine: browser?.engine ?? header("x-foldrun-engine").replace(/[^a-z]/g, "").slice(0, 16),
  };
  if (session) {
    const generation = Number(header("x-foldrun-generation"));
    if (!/^[0-9a-f-]{36}$/.test(session) || !Number.isSafeInteger(generation) || generation < 1) return deny(400, "invalid live session");
    // A slow upload may have crossed the end of an attempt.
    const current = await openLease(token, "live");
    const who = current?.who;
    if (!who?.attempt || who.attempt !== header("x-foldrun-attempt") || current?.step === undefined) return deny(401, "live attempt ended");
    const frame = liveGeometry(header("x-foldrun-frame"), session, generation, jpeg);
    const ok = await updateLiveSession(current.tenant, current.runId, {
      project: who.workspace, step: current.step, attempt: who.attempt, agent: who.agent, session, generation, ...frame,
      url: page.slice(0, 500), ...launch,
    }, kind, jpeg);
    if (!ok) return deny(409, "live session changed");
    res.writeHead(204).end();
    return;
  }
  await putLiveFrame(lease.tenant, lease.runId, {
    ...(sessionId && { sessionId, generation: Number(generation) }),
    agent,
    url: page.slice(0, 500),
    ...launch,
    at: new Date().toISOString(),
    ended: false,
  }, jpeg);
  res.writeHead(204).end();
}

/** `/ask/<lease>`, `/ask/<lease>/<id>` (GET waits for the answer, DELETE
 *  closes the question) and `/inbox/<lease>` — a step's line to a person;
 *  `/peers/<lease>` (GET the roster) and `/peers/<lease>/message` (POST
 *  {to, text}) — its line to the colleagues of its parallel group
 *  (foldrun-core operator.ts); `/delegate/<lease>` (POST {agent, job}) and
 *  `/delegate/<lease>/<id>` (GET waits for the reply, DELETE cancels) —
 *  its `sandbox: own` sub-agents (foldrun-core delegate-tools.ts). */
export function parseOperatorPath(rawUrl: string): { kind: "ask" | "answer" | "inbox" | "peers" | "tell" | "session" | "delegate" | "delegation"; token: string; id?: string; wait?: number } | null {
  const [p, q] = rawUrl.split("?");
  const wait = Number(new URLSearchParams(q ?? "").get("wait"));
  let m = p.match(/^\/ask\/([A-Za-z0-9_-]{16,})\/?$/);
  if (m) return { kind: "ask", token: m[1] };
  m = p.match(/^\/ask\/([A-Za-z0-9_-]{16,})\/([A-Za-z0-9_-]{1,64})\/?$/);
  if (m) return { kind: "answer", token: m[1], id: m[2], wait: Number.isFinite(wait) ? wait : 0 };
  m = p.match(/^\/inbox\/([A-Za-z0-9_-]{16,})\/?$/);
  if (m) return { kind: "inbox", token: m[1] };
  m = p.match(/^\/peers\/([A-Za-z0-9_-]{16,})\/?$/);
  if (m) return { kind: "peers", token: m[1] };
  m = p.match(/^\/peers\/([A-Za-z0-9_-]{16,})\/message\/?$/);
  if (m) return { kind: "tell", token: m[1] };
  m = p.match(/^\/session\/([A-Za-z0-9_-]{16,})\/message\/?$/);
  if (m) return { kind: "session", token: m[1] };
  m = p.match(/^\/delegate\/([A-Za-z0-9_-]{16,})\/?$/);
  if (m) return { kind: "delegate", token: m[1] };
  m = p.match(/^\/delegate\/([A-Za-z0-9_-]{16,})\/([A-Za-z0-9_-]{1,64})\/?$/);
  if (m) return { kind: "delegation", token: m[1], id: m[2], wait: Number.isFinite(wait) ? wait : 0 };
  return null;
}

/** `/identity/<lease>/<NAME>`: a fresh token for an identity granted to the
 *  step that holds the lease (oidc-issuer.ts). */
export function parseIdentityPath(rawUrl: string): { token: string; name: string } | null {
  const m = (rawUrl.split("?")[0] ?? "").match(/^\/identity\/([A-Za-z0-9_-]{16,})\/([A-Z][A-Z0-9_]{1,63})\/?$/);
  return m ? { token: m[1]!, name: m[2]! } : null;
}

/** A lease must have been renewed this recently to be issued a token: the
 *  driver's heartbeat (queue.ts, every third of the claim window — ten
 *  minutes by default) plus room for one late beat. Far tighter than the
 *  lease's own six hours, which only says a step may still be finishing. */
export const IDENTITY_LIVENESS_MS = Number(process.env.FOLDRUN_IDENTITY_LIVENESS_MS) || 15 * 60_000;

/**
 * The identity door. The lease is the credential, and it only ever yields a
 * token for an identity the runner granted this step, for the workload the
 * runner named on the lease — nothing the request says chooses the subject,
 * the audience or the lifetime. Refused when the lease is gone (the step
 * stopped or ended, on any replica: the store is shared), when its driver
 * has gone quiet, and when the store cannot be read (fail closed).
 */
async function handleIdentity(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  id: { token: string; name: string },
  deny: (s: number, m: string) => void,
): Promise<void> {
  if (req.method !== "GET") return deny(405, "identity: GET a token");
  let lease: Lease | null;
  try {
    lease = await openLease(id.token, "identity");
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return deny(503, err.message);
    throw err;
  }
  if (!lease) return deny(401, "identity: no such lease — the step it belonged to is over");
  const granted = lease.grant.identities?.[id.name];
  if (!granted) return deny(403, `identity: ${id.name} is not granted to this step`);
  if (!lease.who) return deny(403, "identity: this lease names no workload");
  let beat = lease.renewedAt;
  try {
    beat = Math.max(beat, (await store().beatOf(lease.runId)) ?? 0);
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return deny(503, err.message); // fail closed
    throw err;
  }
  if (Date.now() - beat > IDENTITY_LIVENESS_MS) {
    return deny(401, "identity: this step's driver has not checked in lately — no new token");
  }
  let minted: { token: string; expiresAt: number };
  try {
    minted = await mintIdentityToken(
      { tenant: lease.tenant, workspace: lease.who.workspace, agent: lease.who.agent, runId: lease.runId, ...(lease.who.flow ? { flow: lease.who.flow } : {}) },
      granted.audience,
    );
  } catch (err) {
    return deny(503, `identity: ${err instanceof Error ? err.message : String(err)}`);
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(minted));
  await store().append(lease.key, { kind: "line", text: `identity: ${id.name} — a token for ${granted.audience}, valid until ${new Date(minted.expiresAt).toISOString()}` }).catch(() => undefined);
}

/** How long one long-poll for an answer may hold the connection. */
export const ANSWER_POLL_MAX_MS = 25_000;

/**
 * The person-in-the-loop line. The lease is the credential, exactly as for a
 * live frame: it names the account and the run, so a step can only ask in,
 * wait on, or read the inbox of its own run. Nothing is forwarded anywhere.
 */
async function handleOperator(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  op: NonNullable<ReturnType<typeof parseOperatorPath>>,
  deny: (s: number, m: string) => void,
): Promise<void> {
  let lease: Lease | null;
  try {
    lease = await openLease(op.token, "operator");
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return deny(503, err.message);
    throw err;
  }
  if (!lease) return deny(401, "operator: no such lease — the step it belonged to is over");
  const send = (body: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (op.kind === "ask") {
    if (req.method !== "POST") return deny(405, "operator: POST a question");
    let raw = "";
    for await (const c of req) {
      raw += c;
      if (raw.length > 16_000) return deny(413, "operator: a question is at most 16 KB");
    }
    let body: { question?: unknown; options?: unknown; kind?: unknown; approval?: unknown; timeoutSec?: unknown; deadlineAt?: unknown };
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return deny(400, "operator: the body is JSON {question, options?}");
    }
    const question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) return deny(400, "operator: expected {question}");
    const options = Array.isArray(body.options)
      ? body.options.map((o) => String(o).trim().slice(0, 200)).filter(Boolean).slice(0, 10)
      : undefined;
    // FOL-167: a tool.before hook's ask — one call waiting for a person to
    // approve it. Decided only on the approve route, by its id. What it says
    // about the call (tool, hooks) is the sandbox's word, kept as written.
    let approval: { tool: string; hooks: string[] } | undefined;
    if (body.kind !== undefined && body.kind !== "browser") {
      const a = body.approval as { tool?: unknown; hooks?: unknown } | undefined;
      const tool = typeof a?.tool === "string" ? a.tool.trim() : "";
      // Every name valid, or the post is refused: never a quietly shorter list.
      const raw = Array.isArray(a?.hooks) ? (a!.hooks as unknown[]) : [];
      const hooks = raw.every((h): h is string => typeof h === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(h)) ? (raw as string[]) : [];
      if (body.kind !== "approval" || !tool || tool.length > 200 || hooks.length === 0 || hooks.length > 20) {
        return deny(400, "operator: an approval is {kind: \"approval\", question, approval: {tool, hooks}}");
      }
      approval = { tool, hooks };
    }
    // FOL-796: how long the call will wait, said by the sandbox that waits. It
    // only ever shortens what a decision may take (a late one reads "expired");
    // absent from an older sandbox, the gate has no deadline of its own.
    const wait = typeof body.timeoutSec === "number" && Number.isFinite(body.timeoutSec) && body.timeoutSec > 0 ? Math.min(Math.ceil(body.timeoutSec), 24 * 3600) : undefined;
    const deadlineAt = approval && wait ? new Date(Date.now() + wait * 1000).toISOString() : undefined;
    // The sandbox attempt that asks (its FOLDRUN_STEP_ATTEMPT_ID), when it
    // says: the worker closes an ended attempt by it (FOL-655). Untrusted,
    // but a pod can only name attempts under its own lease's run.
    const rawAttempt = req.headers["x-foldrun-attempt"];
    const attempt = typeof rawAttempt === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(rawAttempt) ? rawAttempt : undefined;
    // An approval must say its attempt, so the attempt's end closes it and a
    // decision after that end is refused (decideApprovalQuestion).
    if (approval && !attempt) return deny(400, "operator: an approval names the attempt asking (x-foldrun-attempt)");
    // Only a step can be waited on: the approve route decides by the step.
    if (approval && typeof lease.step !== "number") return deny(400, "operator: an approval comes from a step's own lease");
    let opening: Awaited<ReturnType<typeof browserOpening>> | undefined;
    if (body.kind === "browser") {
      if (body.approval || !attempt || !lease.who || lease.step === undefined || lease.test || !lease.grant.browserAskSec)
        return deny(403, "Browser help requires ask and web browse on a live step.");
      if (lease.who.attempt !== attempt) return deny(409, "The live browser attempt has ended.");
      const deadline = Math.min(typeof body.deadlineAt === "string" ? Date.parse(body.deadlineAt) : NaN,
        Date.now() + lease.grant.browserAskSec * 1000, lease.renewedAt + LEASE_MAX_AGE_MS);
      if (!(deadline > Date.now())) return deny(409, "The paid browser wait has expired.");
      try {
        opening = await browserOpening({ tenant: lease.tenant, runId: lease.runId, project: lease.who.workspace }, lease.step, attempt, op.token, deadline);
      } catch (err) { return deny(409, err instanceof BrowserAskError ? err.message : "Live browser control is unavailable."); }
    }
    if (!opening && !(await claimQuestionSlot(lease.tenant, lease.runId, typeof lease.step === "number" ? lease.step : `lease-${crypto.createHash("sha256").update(op.token).digest("hex").slice(0, 16)}`))) {
      return deny(429, `operator: this step has put ${QUESTIONS_PER_STEP} questions to people, the most one step may`);
    }
    const q = await postQuestion(lease.tenant, lease.runId, { question, options, step: lease.step, attempt, approval, deadlineAt, opening })
      .catch(err => { if (!opening) throw err; return err instanceof QuestionLimitError ? false : null; });
    if (q === false) return deny(429, "This step has used its question allowance.");
    if (!q) return deny(409, "The live browser changed while asking. Check the session and try again.");
    // The attempt, or the whole step, may have ended while the body was read:
    // the worker marks the attempt closed (and releases the lease) before it
    // sweeps, so either mark seen now means the sweep may have missed this
    // one. Close it; nobody will read it. A store that cannot say either way
    // is told apart: the question is handed back, so a live sandbox polls it
    // (refusing it would leave it answerable with no one reading), and an
    // ended attempt's answer is refused by the answer route, which takes none
    // for a step that is not running.
    const over = async () => {
      if (attempt && (await attemptClosed(lease.tenant, lease.runId, attempt))) return true;
      return !(await openLease(op.token, "operator"));
    };
    let ended: boolean | null = null;
    for (let i = 0; i < 3 && ended === null; i++) {
      ended = await over().catch(() => null);
      if (ended === null && i < 2) await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
    if (ended === true || (opening && ended === null)) {
      await closeQuestion(lease.tenant, lease.runId, q.id).catch(() => undefined);
      return deny(409, "operator: the attempt that asked is over");
    }
    // The kind said back: a sandbox's approver runs a call only when the
    // platform took it as an approval, never on an older proxy's plain question.
    return send({ id: q.id, ...(q.browser ? { browser: q.browser } : {}), ...(q.kind === "approval" ? { kind: "approval" } : {}) });
  }
  // A question is its own step's: another step of the run (a sibling lease)
  // neither waits on it nor closes it, even knowing its id (FOL-167, Codex).
  // A numbered step's question is that step's alone: an unscoped lease does
  // not reach it. An old question with no step stays reachable as before.
  const ownStep = (q: { step?: number }) => typeof q.step !== "number" || q.step === lease.step;
  if (op.kind === "answer" && req.method === "DELETE") {
    // The step stopped waiting (its ask timed out): nobody will read an
    // answer now, so the dashboard must stop offering the box.
    const mine = await getQuestion(lease.tenant, lease.runId, op.id!);
    if (!mine || !ownStep(mine)) return deny(404, "operator: no such question on this run");
    await closeQuestion(lease.tenant, lease.runId, op.id!);
    return send({ closed: true });
  }
  if (op.kind === "delegate" || op.kind === "delegation") return handleDelegate(req, op, lease, send, deny);
  if (op.kind === "tell") {
    // A colleague's message: only to a step the lease names as a sibling,
    // only into that step's own inbox, signed with the sender's agent name
    // so the reader knows a colleague from a person. The lease decides who
    // the siblings are, not the pod.
    if (req.method !== "POST") return deny(405, "operator: POST {to, text}");
    if (!lease.agent || !lease.peers) return deny(403, "operator: this step was not granted tools: [peers]");
    let raw = "";
    for await (const c of req) {
      raw += c;
      if (raw.length > 16_000) return deny(413, "operator: a message is at most 16 KB");
    }
    let body: { to?: unknown; text?: unknown };
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return deny(400, "operator: the body is JSON {to, text}");
    }
    const to = typeof body.to === "string" ? body.to.trim() : "";
    const text = typeof body.text === "string" ? body.text.trim().slice(0, PEER_TEXT_MAX) : "";
    if (!to || !text) return deny(400, "operator: expected {to, text}");
    // A sibling the runner said is over would never read it: it reaches
    // nobody and the sender is told. One still starting, waiting for a slot
    // or between retries holds no lease yet is not over — its inbox keeps
    // the message until it reads.
    const ended = await endedSteps(lease.tenant, lease.runId);
    const targets = lease.peers.filter((p) => !ended.has(p.step) && peerMatches(p, to));
    if (!targets.length && to !== "all" && !lease.peers.some((p) => peerMatches(p, to))) return deny(404, `operator: no colleague named "${to}" runs beside this step`);
    const from = PEER_BY_PREFIX + (typeof lease.step === "number" ? peerAddress({ agent: lease.agent, step: lease.step }) : lease.agent);
    for (const t of targets) await postMessage(lease.tenant, lease.runId, text, from, t.step);
    return send({ to: targets.map(peerAddress) });
  }
  if (op.kind === "session") {
    // session_send. A cloud job's line to the koder session that started it: one target, fixed by the run's own
    // conversation id (`<session>.job<n>-<request>`); the job names no recipient and cannot widen it. Or a koder
    // session's admitted cloud turn (FOL-466): it names `to`, and is sent as the session only with its owner's outbound
    // grant. The sender is stamped here, never read from the body. A test run sends nothing.
    if (req.method !== "POST") return deny(405, "operator: POST {text}");
    if (!lease.agent || !lease.peers) return deny(403, "operator: this step was not granted tools: [peers]");
    if (lease.test) return deny(403, "operator: a test run sends no session message");
    const workspace = lease.who?.workspace;
    if (!workspace) return deny(403, "operator: this step has no project to send in");
    let raw = "";
    for await (const c of req) {
      raw += c;
      if (raw.length > 16_000) return deny(413, "operator: a message is at most 16 KB");
    }
    let body: { text?: unknown; to?: unknown };
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return deny(400, "operator: the body is JSON {text, to?}");
    }
    const text = typeof body.text === "string" ? body.text.trim().slice(0, PEER_TEXT_MAX) : "";
    if (!text) return deny(400, "operator: expected {text}");
    if (body.to !== undefined && body.to !== null) {
      if (typeof body.to !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(body.to)) return deny(400, "operator: to: the other session's id");
      let turn: Awaited<ReturnType<typeof sessionTurnOf>>;
      try {
        turn = await sessionTurnOf(lease.tenant, lease.runId);
      } catch {
        return deny(503, "operator: session messages are unavailable");
      }
      // Only the turn the platform admitted as the session's, in its own project, and only its first step (the turn).
      if (!turn || turn.workspace !== workspace || lease.step !== 0) return deny(403, "operator: only a coding session's own cloud turn can message another session — this run is not one");
      try {
        await sendFromTurn(turn, body.to, text);
      } catch (err) {
        if (err instanceof NoGrant) return deny(403, `operator: ${err.message}`);
        if (err instanceof NoRecipient) return deny(err.status, `operator: ${err.message}`);
        if (err instanceof TooManyWaiting) return deny(409, "operator: that session already has too many messages waiting");
        if (err instanceof SessionMessagesUnavailable) return deny(503, "operator: session messages are unavailable");
        if ((err as { status?: number }).status === 404) return deny(404, "operator: this project is no longer there");
        throw err;
      }
      return send({ to: body.to });
    }
    let run: ReturnType<typeof readRun> | null = null;
    try {
      run = readRun(lease.tenant, workspace, lease.runId);
    } catch {
      run = null;
    }
    const own = run?.context?.id;
    const parent = typeof own === "string" ? cloudJobParent(own) : null;
    if (!run || run.test === true || !own || !parent) return deny(403, "operator: only a cloud job started by a coding session can message it");
    try {
      await sendSessionMessage({ tenant: lease.tenant, workspace, context: parent, sender: `run:${lease.runId}`, senderName: `cloud job ${lease.agent}`, fromContext: own, text, fromPlace: "cloud" });
    } catch (err) {
      if (err instanceof TooManyWaiting) return deny(409, "operator: that session already has too many messages waiting");
      if (err instanceof SessionMessagesUnavailable) return deny(503, "operator: session messages are unavailable");
      throw err;
    }
    return send({ to: parent });
  }
  if (req.method !== "GET") return deny(405, "operator: GET");
  if (op.kind === "peers") {
    const ended = await endedSteps(lease.tenant, lease.runId);
    return send({ peers: (lease.peers ?? []).filter((p) => !ended.has(p.step)) });
  }
  if (op.kind === "inbox") {
    const messages: unknown[] = await drainInbox(lease.tenant, lease.runId, lease.step);
    // A koder session's admitted cloud turn (FOL-466) also takes its session's messages that may be shown unasked
    // (both grants, nothing outside), claimed for this run as they are read: typed, so the sandbox shows them as that
    // session's data, never as the person's. Only the turn's own step, never a test, never another run.
    // Only to a reader that says it shows them as sessions' data (`x-foldrun-inbox: session`): an older runner image
    // would read any inbox line without a peer's mark as the person's own word, so it is handed none (they wait).
    const typed = String(req.headers["x-foldrun-inbox"] ?? "").split(/\s*,\s*/).includes("session");
    if (typed && !lease.test && lease.step === 0 && lease.who?.workspace) {
      try {
        const turn = await sessionTurnOf(lease.tenant, lease.runId);
        if (turn && turn.workspace === lease.who.workspace) messages.push(...(await takeForTurn(turn)));
      } catch (err) {
        // The person's own messages still go through; the session's wait for the next read.
        opsError("egress.session_take_failed", err, { tenant: lease.tenant, runId: lease.runId });
      }
    }
    return send({ messages });
  }
  // op.kind === "answer": wait for it, up to the long-poll cap.
  const until = Date.now() + Math.max(0, Math.min(op.wait ?? 0, ANSWER_POLL_MAX_MS));
  for (;;) {
    const q = await getQuestion(lease.tenant, lease.runId, op.id!);
    if (!q || !ownStep(q)) return deny(404, "operator: no such question on this run");
    // An approval comes back as its decision, never as text (FOL-167).
    if (q.kind === "approval") {
      if (q.decision) {
        await layQuestionHookLines(lease, q);
        return send({ decision: q.decision, by: q.by ?? null, answeredAt: q.answeredAt, ...(q.reason ? { reason: q.reason } : {}) });
      }
      // Closed, or settled by text from an older web copy mid-deploy: no
      // decision will come, and text never approves.
      if (q.closed || q.answer !== undefined) return send({ closed: true });
    } else if (q.answer !== undefined) {
      await layQuestionHookLines(lease, q);
      return send({ answer: q.answer, by: q.by ?? null, answeredAt: q.answeredAt });
    }
    // A closed plain question keeps the long poll: ask_person's poll reads
    // {closed} as "nothing yet" and would ask again at once (Codex).
    if (Date.now() >= until || req.destroyed) return send({ pending: true });
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/**
 * The delegate door. The lease decides everything: which step posts (its
 * own queue, served by the worker driving that step), and which agents it
 * may hand a job to (`delegates`, from its agent's `subagents:` marked
 * `sandbox: own`). The body names only one of those and the job's text.
 */
async function handleDelegate(
  req: http.IncomingMessage,
  op: NonNullable<ReturnType<typeof parseOperatorPath>>,
  lease: Lease,
  send: (body: unknown) => void,
  deny: (s: number, m: string) => void,
): Promise<void> {
  if (!lease.delegates?.length || typeof lease.step !== "number") return deny(403, "delegate: this step has no sub-agents of its own sandbox");
  if (op.kind === "delegate") {
    if (req.method !== "POST") return deny(405, "delegate: POST {agent, job}");
    // Decoded as one stream: a character split across two chunks survives.
    req.setEncoding("utf8");
    let raw = "";
    for await (const c of req) {
      raw += c;
      // Room for JSON escaping (a quote or newline is two characters on the
      // wire, a control character six); the job's own limit is checked
      // decoded, below.
      if (raw.length > DELEGATE_JOB_MAX * 6 + 2_000) return deny(413, `delegate: a job is at most ${DELEGATE_JOB_MAX} characters`);
    }
    let body: { agent?: unknown; job?: unknown };
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      return deny(400, "delegate: the body is JSON {agent, job}");
    }
    const agent = typeof body.agent === "string" ? body.agent.trim() : "";
    const job = typeof body.job === "string" ? body.job.trim() : "";
    if (!agent || !job) return deny(400, "delegate: expected {agent, job}");
    if (job.length > DELEGATE_JOB_MAX) return deny(413, `delegate: a job is at most ${DELEGATE_JOB_MAX} characters`);
    if (!lease.delegates.includes(agent)) return deny(403, `delegate: "${agent}" is not a sub-agent this step may hand a job to`);
    const d = await postDelegation(lease.tenant, lease.runId, { step: lease.step, agent, job });
    await store().append(lease.key, { kind: "line", text: `delegate: a job for ${agent} (${d.id})` }).catch(() => undefined);
    return send({ id: d.id });
  }
  const rec = await getDelegation(lease.tenant, lease.runId, op.id!);
  if (!rec || rec.step !== lease.step) return deny(404, "delegate: no such job on this step");
  if (req.method === "DELETE") {
    await cancelDelegation(lease.tenant, lease.runId, rec.id);
    return send({ cancelled: true });
  }
  if (req.method !== "GET") return deny(405, "delegate: GET or DELETE");
  const until = Date.now() + Math.max(0, Math.min(op.wait ?? 0, ANSWER_POLL_MAX_MS));
  for (;;) {
    const now = await getDelegation(lease.tenant, lease.runId, rec.id);
    if (!now) return deny(404, "delegate: no such job on this step");
    if (now.status === "completed" || now.status === "failed" || now.status === "skipped") {
      return send({ status: now.status, result: now.result ?? "", wrote: now.wrote ?? [], files: now.files ?? [], filesOmitted: now.filesOmitted ?? [] });
    }
    if (Date.now() >= until || req.destroyed) return send({ status: now.status, pending: true });
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/** The largest browse call the door passes on: the call's files (64 MB)
 *  in base64, and its arguments. */
export const BROWSE_BODY_MAX = 96 * 1024 * 1024;
/** Calls one lease may have in flight at the door; the service runs one at
 *  a time and queues a few. */
const BROWSE_PER_LEASE = 2;
const browseInFlight = new Map<string, number>();

/**
 * Is this lease one whose browser must stay inside its own walled pod
 * (FOL-110 phase 3)? A restricted list the proxy refuses on, on an install
 * that holds browsing. Such a step is never given the door; this is the
 * proxy's own check that it does not use one anyway.
 */
export function browseHeld(lease: Pick<Lease, "grant">): boolean {
  const level = lease.grant.network?.level ?? "none";
  return process.env.FOLDRUN_BROWSE_ENFORCE === "1" && lease.grant.enforce === true && level !== "open";
}

/**
 * `/browse/<lease>` — a browsing step's line to its browse service (FOL-128
 * phase 2, browse-door.ts). The lease is the credential and decides the
 * pod: the call goes to that lease's own pod, whose name is the lease's
 * hash, and nowhere the request could name. The body and the answer stream
 * through unread; the pod answers only this lease. A held step, a test run
 * and a host job are refused; so is everything while the switch is off.
 */
async function handleBrowse(req: http.IncomingMessage, res: http.ServerResponse, token: string, deny: (s: number, m: string) => void): Promise<void> {
  if (!browseServiceSwitch()) return deny(404, "browse: the browse service is off on this install");
  if (req.method !== "POST") return deny(405, "browse: POST a call");
  // The forward door on a cluster must not reach private space; a proxy
  // told it may (a laptop's override) is no boundary for a browser.
  if (privateAllowed() && process.env.FOLDRUN_RUN_ISOLATION === "k8s") return deny(503, "browse: refused — this proxy may reach private addresses (FOLDRUN_EGRESS_ALLOW_PRIVATE), so it cannot hold a browser");
  let lease: Lease | null;
  try {
    lease = await openLease(token, "browse");
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return deny(503, err.message);
    throw err;
  }
  if (!lease) return deny(401, "browse: no such lease — the step it belonged to is over");
  if (lease.test) return deny(403, "browse: a test run browses in its own sandbox");
  if (lease.job) return deny(403, "browse: not a step's lease");
  if (browseHeld(lease)) return deny(403, "browse: this step is held to its network: list — its browser runs inside its own walled sandbox");
  if (lease.grant.runAllow) return deny(403, "browse: this run was started with its own hosts — its browser runs inside its own walled sandbox");
  // Its browser's signed login (C4) or no call: without it the service would
  // browse with the plain one and the pages would be billed (Codex). 502, so
  // the step's tool neither repeats it nor browses in its own sandbox.
  const browseUser = browseProxyUser(token);
  if (!browseUser) return deny(502, "browse: this proxy has no key to sign the browse service's login — the call did not run");
  const n = browseInFlight.get(lease.key) ?? 0;
  if (n >= BROWSE_PER_LEASE) return deny(429, "browse: this step already has calls in flight");
  browseInFlight.set(lease.key, n + 1);
  const started = Date.now();
  try {
    await new Promise<void>((done) => {
      const target = browseTarget(token);
      let ca = "";
      try { ca = Buffer.from(egressCaPem()).toString("base64"); } catch { /* no CA: no bound sites to trust */ }
      const up = http.request({
        host: target.host,
        port: target.port,
        method: "POST",
        // The signed call's own path: a pod still on an older service (it
        // keeps the program it started with) answers 404 here instead of
        // browsing with the plain login, billable (Codex). See below.
        path: "/call/signed",
        headers: {
          "content-type": "application/json",
          "x-foldrun-lease": token,
          ...(ca ? { "x-foldrun-egress-ca": ca } : {}),
          // Its browser's proxy login (C4): its pages are inside the browse
          // price. Only this pod gets it, never the step.
          "x-foldrun-browse-user": browseUser,
        },
      });
      let size = 0;
      let answered = false;
      // Did the connection to the pod open? Before it did, the call cannot
      // have started there and the step may browse itself (503); after, a
      // failure is ambiguous — the call may be running — and is a 502 the
      // step's tool never repeats.
      let connected = false;
      up.on("socket", (s) => (s.connecting ? s.once("connect", () => { connected = true; }) : (connected = true)));
      up.on("response", (r) => {
        answered = true;
        if (r.statusCode === 404) {
          // An older browse service, mid-rollout: nothing ran. 502, which the
          // step's tool neither repeats nor browses itself after.
          r.resume();
          deny(502, "browse: this step's browse service is an older version that cannot take a signed call — the call did not run; try it again");
          return done();
        }
        res.writeHead(r.statusCode ?? 502, { "content-type": String(r.headers["content-type"] ?? "application/json") });
        r.pipe(res);
        r.on("end", () => done());
        r.on("error", () => { res.destroy(); done(); });
      });
      up.on("error", (err) => {
        const code = (err as NodeJS.ErrnoException).code ?? err.message;
        if (!answered && !connected) deny(503, `browse: the browse service for this step is not reachable (${code})`);
        else if (!answered) deny(502, `browse: the connection to this step's browse service failed after it opened (${code}) — the call may have started there`);
        else res.destroy();
        done();
      });
      // The caller gone: the call goes too (the service kills it).
      res.on("close", () => { if (!res.writableEnded) up.destroy(); done(); });
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > BROWSE_BODY_MAX) {
          up.destroy();
          if (!answered) deny(413, `browse: a call is at most ${BROWSE_BODY_MAX} bytes`);
          return;
        }
        if (!up.write(c)) { req.pause(); up.once("drain", () => req.resume()); }
      });
      req.on("end", () => up.end());
      req.on("error", () => up.destroy());
    });
  } finally {
    const left = (browseInFlight.get(lease.key) ?? 1) - 1;
    if (left > 0) browseInFlight.set(lease.key, left);
    else browseInFlight.delete(lease.key);
    await store().append(lease.key, { kind: "call", key: "browse service", ms: Date.now() - started, secrets: [] }).catch(() => undefined);
  }
}

const denier = (res: http.ServerResponse) => (status: number, message: string) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { type: "egress", message } }));
};

/** `/s/<lease>/search` and `/s/<lease>/config` — the search door
 *  (search-door.ts), for a step held to its list whose grant says search. */
async function handleSearchDoor(req: http.IncomingMessage, res: http.ServerResponse, door: NonNullable<ReturnType<typeof parseSearchDoorPath>>): Promise<void> {
  // Nothing of the request reaches the engine but what the door rebuilds
  // from its query string; a body is not read.
  req.resume();
  let out: { status: number; body: unknown };
  try {
    out = await answerSearchDoor(req.method, door, {
      lease: async (token) => {
        const l = await openLease(token, "search");
        // FOL-695: a run held to its hosts has no search door, whatever
        // its grant says — the query's words would leave to the engine.
        return l ? { key: l.key, token: l.token, tenant: l.tenant, grant: l.grant.runAllow ? { ...l.grant, search: undefined } : l.grant } : null;
      },
      // Fail-closed: a lease kept in Redis has its line written there or the
      // search is not sent — never to this replica's memory alone, which the
      // worker draining Redis would not see.
      line: (l, text) => strictAppend(l.key, { kind: "line", text }),
      count: (l, ttlSec) => searchCount(l.key, ttlSec),
    });
  } catch (err) {
    out = err instanceof LeaseStoreUnavailable ? { status: 503, body: { error: err.message } } : { status: 500, body: { error: "search: the door failed" } };
    if (!(err instanceof LeaseStoreUnavailable)) opsError("egress.search_door_failed", err);
  }
  res.writeHead(out.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(out.body));
}

/** `/text/<lease>` — tools: [text], an agent's extract_text (core
 *  text-tool.ts): `POST /text/<lease>?name=&lang=&ocr=` with the file. */
/** `POST /second/<lease>` (FOL-444): a cloud step's debate or review. */
export function parseSecondDoorPath(rawUrl: string): { token: string } | null {
  const m = ((rawUrl ?? "").split("?")[0] ?? "").match(/^\/second\/([A-Za-z0-9_-]{16,})\/?$/);
  return m ? { token: m[1]! } : null;
}

/** The largest request the second door reads: a review's diff and files (server-tools REVIEW_INPUT_MAX characters) as JSON. */
export const SECOND_DOOR_MAX_BYTES = 2 * 1024 * 1024;
/** Calls a minute one step may make through it. */
export const SECOND_DOOR_PER_MINUTE = 20;

/** A run's three proxy doors share retry semantics. The sandbox's
 *  second-tool client also reads a top-level message (owner, 16 Dec 2026). */
export async function answerCreditRefusal(res: http.ServerResponse, tenant: string, name: string, second = false): Promise<boolean> {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  try {
    const error = await creditErrorFor(tenant, name);
    if (!error) return false;
    if (res.headersSent || res.destroyed) return true;
    res.writeHead(402, { ...headers, "x-should-retry": "false" });
    res.end(JSON.stringify({ type: "error", error, ...(second ? { message: error.message } : {}) }));
  } catch (err) {
    if (!(err instanceof BillingRefusal) || err.status !== 503) throw err;
    if (res.headersSent || res.destroyed) return true;
    res.writeHead(err.status, { ...headers, "retry-after": String(err.retryAfter) });
    res.end(JSON.stringify({ type: "error", error: { type: "api_error", code: err.code, message: err.message }, message: err.message }));
  }
  return true;
}

/**
 * The second door (FOL-444). A cloud step runs on the Agent SDK, which cannot
 * declare foldrun's server tools, so its `debate` and `review` are tools in
 * the sandbox (core second-tool.ts) that post here. The lease is the
 * credential: only one the runner granted `secondModel` is answered, only for
 * the tools and the model it names, so a consult, a judge or a sub-agent that
 * was not given the tool has nothing to call. Who pays is built from the
 * lease alone, as for the step's own model calls (forwardToDoor): the run's
 * step on the account's credits meter. Each call is a trace
 * line, written before it is sent (fail closed) and again with its cost.
 */
async function handleSecondDoor(req: http.IncomingMessage, res: http.ServerResponse, door: { token: string }): Promise<void> {
  let gone = false;
  res.on("close", () => {
    if (!res.writableFinished) gone = true;
  });
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };
  const refuse = (status: number, message: string, headers: Record<string, string> = {}) => {
    req.resume();
    answer(status, { error: status === 429 ? "too_many_requests" : "refused", message }, headers);
  };
  if (req.method !== "POST") return refuse(405, "second: POST {tool, input}");
  let lease: Lease | null;
  try {
    lease = await openLease(door.token, "second");
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return refuse(503, err.message);
    throw err;
  }
  if (!lease) return refuse(401, "second: no such lease; the step it belonged to is over");
  const grant = lease.secondModel;
  if (!grant) return refuse(403, "second: this step's agent holds neither debate nor review (tools: [debate, review] with second_model:)");
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (Number.isFinite(declared) && declared > SECOND_DOOR_MAX_BYTES) return refuse(413, `second: a request is at most ${SECOND_DOOR_MAX_BYTES / 1024 / 1024} MB`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const ch of req) {
    size += (ch as Buffer).length;
    if (size > SECOND_DOOR_MAX_BYTES) return answer(413, { error: "input_too_long", message: `second: a request is at most ${SECOND_DOOR_MAX_BYTES / 1024 / 1024} MB` });
    chunks.push(ch as Buffer);
  }
  let body: Record<string, unknown>;
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    body = v as Record<string, unknown>;
  } catch {
    return answer(400, { error: "invalid_tool_input", message: "second: the body is JSON {tool, input, max_tokens?, max_usd?}" });
  }
  // Read again after the body: a lease released while it was uploading opens nothing (Codex).
  try {
    const again = await openLease(door.token, "second");
    if (!again || again.key !== lease.key) return answer(401, { error: "refused", message: "second: the step this lease belonged to is over" });
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return answer(503, { error: "unavailable", message: err.message });
    throw err;
  }
  const tool = body.tool === "debate" || body.tool === "review" ? body.tool : null;
  if (!tool || !grant.tools.includes(tool)) return answer(403, { error: "not_granted", message: `second: this step's agent does not hold ${String(body.tool)}` });
  const rate = await rateLimit(`second:door:${lease.key}`, SECOND_DOOR_PER_MINUTE, 60);
  if (!rate.allowed) return answer(429, { error: "too_many_requests", message: `second: at most ${SECOND_DOOR_PER_MINUTE} a minute per step; try again in ${rate.retryAfter} s` }, { "retry-after": String(rate.retryAfter) });
  const customer = lease.grant.customer ?? null;
  if (customer) {
    let blocked: boolean;
    try {
      blocked = await isBlocked(lease.tenant, customer);
    } catch {
      return answer(503, { error: "unavailable", message: `the block list for customer ${customer} could not be read; try again in a moment` });
    }
    if (blocked) return answer(403, { error: "refused", message: `customer ${customer} is blocked by this organization` });
  }
  // The step's own model: its provider (never asked of the second model) and how it is paid.
  const supply = Object.values(lease.grant.secrets ?? {}).find((s) => s?.supply)?.supply;
  // The step's own provider: its model key's, else what the runner resolved for the model it sends. Not known
  // (a custom endpoint): refused, never assumed to differ (Codex).
  const named = supply?.provider ?? grant.firstProvider ?? null;
  const firstProvider = named && isSupplyProvider(named) ? named : null;
  if (!firstProvider) return answer(403, { error: "model_not_allowed", message: "second: the provider this step's model is on is not known, so a second opinion from another one cannot be checked; nothing was sent" });
  const via = supply?.via ?? null;
  const who: GatewayWho = { tenant: lease.tenant, keyId: `runs:${lease.tenant}`, grant: { capUsd: null, dailyUsd: null, credential: via === "login" ? "login" : "account" } };
  const payer = leaseToolPayer(lease);
  const gw = await rateLimit(`gw:${who.keyId}`, gatewayLimits().rpm, 60);
  if (!gw.allowed) return answer(429, { error: "too_many_requests", message: `this organization's runs send ${gatewayLimits().rpm} model calls a minute at most; slowing down` }, { "retry-after": String(gw.retryAfter) });
  const slot = await takeSlot(who.keyId, gatewayLimits().concurrency);
  if (!slot.ok) return answer(429, { error: "too_many_requests", message: `this organization's runs have ${gatewayLimits().concurrency} model calls open at once already; waiting for one to finish` }, { "retry-after": "2" });
  const started = Date.now();
  try {
    // Said before it is sent, or not sent (fail closed).
    try {
      await strictAppend(lease.key, { kind: "line", text: `second opinion: ${tool} asked of ${grant.model}` });
    } catch {
      return answer(503, { error: "unavailable", message: "second: the step's trail could not be written; nothing was sent" });
    }
    const leaseKey = lease.key;
    const reserve = (t: "debate" | "review", worstUsd: number) => reservePaidTool(leaseKey, t, grant.uses?.[t] ?? null, grant.maxUsd ?? null, worstUsd);
    const out = await secondOpinionOfRun({ req, who, payer, customer, testRun: lease.test === true, isGone: () => gone, firstProvider, model: grant.model, tools: grant.tools, reserve }, body);
    const cost = typeof out.body.cost_usd === "number" ? ` ($${out.body.cost_usd.toFixed(6)})` : "";
    // What the step spent, as the door counted it: the runner adds these up at the step's end, so a reply lost
    // on the way back to the sandbox still counts against the next step's budget (Codex).
    if (typeof out.body.cost_usd === "number" && out.body.cost_usd > 0) {
      await strictAppend(lease.key, { kind: "line", text: `${SECOND_SPENT_LINE} ${tool} $${out.body.cost_usd.toFixed(6)}` }).catch((err) => opsError("egress.second_spend_line_failed", err, { runId: lease.runId }));
    }
    await store()
      .append(lease.key, { kind: "call", key: `POST second/${tool} → ${out.status} (${grant.model})${cost}`, ms: Date.now() - started, secrets: [] })
      .catch(() => {});
    if (out.status === 402 && typeof out.body.error === "string" && needsCredits(out.body.error)) {
      if (await answerCreditRefusal(res, lease.tenant, tool, true)) return;
    }
    answer(out.status, out.body);
  } finally {
    await slot.release();
  }
}

/** The line a /second call's cost is recorded under, read back by core's runner (secondSpentOf). */
const SECOND_SPENT_LINE = "second opinion spent:";

/** Micro-dollars: the reservation's unit, so Redis adds whole numbers. */
const MICRO = 1_000_000;
/** How long a lease's counts are kept after its last call (a step's longest life). */
const SECOND_COUNT_TTL_SEC = 24 * 3600;
const memorySeconds = new Map<string, { uses: Partial<Record<string, number>>; micro: number; busy: boolean; closed?: boolean }>();
/** How long a released lease's counts are kept closed before they go: past any admission still in flight. */
const SECOND_TOMBSTONE_MS = 10 * 60 * 1000;
/** The lease is over: its counts are closed at once (a call still on its way is refused, never given fresh
 *  counts), then dropped (Codex: kept for ever otherwise). Redis expires its own. */
async function forgetSecond(key: string): Promise<void> {
  // Redis: closed in the counts themselves, which the reservation reads in the same atomic step (Codex: a
  // call that passed openLease could otherwise reserve after another worker released the lease).
  if (!inMemory.has(key) && cacheEnabled()) {
    const k = `egress:second:${key}`;
    await cache()!.multi().hset(k, "closed", 1).expire(k, SECOND_COUNT_TTL_SEC).exec().catch((err) => opsError("egress.second_close_failed", err, { key: key.slice(0, 8) }));
  }
  memorySeconds.set(key, { uses: {}, micro: 0, busy: false, closed: true });
  setTimeout(() => {
    if (memorySeconds.get(key)?.closed) memorySeconds.delete(key);
  }, SECOND_TOMBSTONE_MS).unref();
}

/**
 * One use of `tool` and `worstUsd` held against the lease's own limits and ceiling, atomically across every
 * proxy replica when the lease lives in Redis (FOL-444, Codex): two calls in parallel cannot both spend the
 * same dollar. Settled afterwards to what the call cost; null gives the hold back (nothing was sent). A
 * store that cannot answer refuses: nothing is sent unheld.
 */
async function reservePaidTool(key: string, tool: "debate" | "review" | `generate.${string}`, usesCap: number | null, maxUsd: number | null, worstUsd: number, generateCap?: number): Promise<{ ok: true; settle: (usd: number | null) => Promise<void> } | { ok: false; why: string }> {
  // Recover exact whole micros only when they round-trip to the quoted dollars.
  const micros = (usd: number, round: (n: number) => number) => {
    const nearest = Math.round(usd * MICRO);
    return nearest / MICRO === usd ? nearest : round(usd * MICRO);
  };
  const worst = micros(worstUsd, Math.ceil);
  const capMicro = maxUsd === null ? -1 : micros(maxUsd, Math.floor);
  const field = `uses:${tool}`;
  const said = (code: number) =>
    code === -5 ? "Generate limit reached" : code === -1
      ? `limits: ${tool} ${usesCap} — this step has used every ${tool} it may`
      : code === -3
        ? (tool.startsWith("generate.") ? "one paid tool call at a time in a step" : "one debate or review at a time in a step — ask again when the last one has answered")
        : code === -4
          ? "the step this lease belonged to is over"
        : `this ${tool} could cost up to $${worstUsd.toFixed(4)}, past what the step's budget has left`;
  if (!inMemory.has(key) && cacheEnabled()) {
    if (!(await redisReady())) throw new LeaseStoreUnavailable("the second door's counts are kept in Redis, which is not answering");
    const k = `egress:second:${key}`;
    // EXPIRE first: a refused first call leaves no key behind for ever (Codex). busy: one call at a time, so
    // the next one's max_usd is read after this one is counted in the step's spend (Codex: two in parallel
    // each passed the same balance).
    const script = `redis.call('HSETNX', KEYS[1], 'busy', 0)
redis.call('EXPIRE', KEYS[1], ARGV[5])
if redis.call('HGET', KEYS[1], 'closed') == '1' then return -4 end
if tonumber(redis.call('HGET', KEYS[1], 'busy') or '0') > 0 then return -3 end
if tonumber(ARGV[6]) >= 0 and tonumber(redis.call('HGET', KEYS[1], 'generated') or '0') >= tonumber(ARGV[6]) then return -5 end
local u = redis.call('HINCRBY', KEYS[1], ARGV[1], 1)
if tonumber(ARGV[2]) >= 0 and u > tonumber(ARGV[2]) then redis.call('HINCRBY', KEYS[1], ARGV[1], -1) return -1 end
local m = redis.call('HINCRBY', KEYS[1], 'micro', ARGV[3])
if tonumber(ARGV[4]) >= 0 and m > tonumber(ARGV[4]) then redis.call('HINCRBY', KEYS[1], 'micro', -tonumber(ARGV[3])) redis.call('HINCRBY', KEYS[1], ARGV[1], -1) return -2 end
if tonumber(ARGV[6]) >= 0 then redis.call('HINCRBY', KEYS[1], 'generated', 1) end
redis.call('HINCRBY', KEYS[1], 'busy', 1)
return 1`;
    const code = Number(await cache()!.eval(script, 1, k, field, String(usesCap ?? -1), String(worst), String(capMicro), String(SECOND_COUNT_TTL_SEC), String(generateCap ?? -1)));
    if (code < 0) return { ok: false, why: said(code) };
    return {
      ok: true,
      settle: async (usd) => {
        const m = cache()!.multi().hincrby(k, "busy", -1);
        if (usd === null && generateCap !== undefined) m.hincrby(k, "generated", -1);
        if (usd === null) m.hincrby(k, "micro", -worst).hincrby(k, field, -1);
        else m.hincrby(k, "micro", micros(usd, Math.ceil) - worst);
        await m.exec();
      },
    };
  }
  const st = memorySeconds.get(key) ?? { uses: {}, micro: 0, busy: false };
  if (st.closed) return { ok: false, why: "the step this lease belonged to is over" };
  if (st.busy) return { ok: false, why: said(-3) };
  if (usesCap !== null && (st.uses[field] ?? 0) + 1 > usesCap) return { ok: false, why: said(-1) };
  if (capMicro >= 0 && st.micro + worst > capMicro) return { ok: false, why: said(-2) };
  if (generateCap !== undefined) {
    if ((st.uses.generated ?? 0) >= generateCap) return {ok:false, why:said(-5)};
    st.uses.generated = (st.uses.generated ?? 0) + 1;
  }
  memorySeconds.set(key, st);
  st.uses[field] = (st.uses[field] ?? 0) + 1;
  st.micro += worst;
  st.busy = true;
  return {
    ok: true,
    settle: async (usd) => {
      st.busy = false;
      if (usd === null) {
        if (generateCap !== undefined) st.uses.generated = (st.uses.generated ?? 1) - 1;
        st.micro -= worst;
        st.uses[field] = (st.uses[field] ?? 1) - 1;
      } else st.micro += micros(usd, Math.ceil) - worst;
    },
  };
}

export function parseTextDoorPath(rawUrl: string): { token: string; query: URLSearchParams } | null {
  const [p, q] = (rawUrl ?? "").split("?");
  const m = (p ?? "").match(/^\/text\/([A-Za-z0-9_-]{16,})\/?$/);
  return m ? { token: m[1]!, query: new URLSearchParams(q ?? "") } : null;
}

/** The largest file the door reads: the tool's own limit (core
 *  TEXT_MAX_FILE_BYTES), and never more than extraction takes. */
export const TEXT_DOOR_MAX_BYTES = 200 * 1024 * 1024;
export const textDoorMaxBytes = () => Math.min(TEXT_DOOR_MAX_BYTES, extractMaxBytes());
/** Files one step may send a minute (FOLDRUN_EXTRACT_DOOR_RATE_PER_MIN, default 30). */
export const textDoorRatePerMinute = () => {
  const n = Number(process.env.FOLDRUN_EXTRACT_DOOR_RATE_PER_MIN);
  return Number.isFinite(n) && n > 0 ? n : 30;
};
/** Bytes of files this proxy process may hold at once, across every account
 *  (FOLDRUN_EXTRACT_DOOR_MEMORY_MB, default 256): the proxy carries every
 *  run's traffic, and its pod's memory limit (1 GiB in infra) must not be
 *  spent on files — past it a call is told to retry, never queued in memory. */
export const textDoorMemoryBytes = () => {
  const n = Number(process.env.FOLDRUN_EXTRACT_DOOR_MEMORY_MB);
  return (Number.isFinite(n) && n > 0 ? n : 256) * 1024 * 1024;
};
let textDoorHeld = 0;
/** How long the upload itself may take (FOLDRUN_EXTRACT_DOOR_UPLOAD_SECONDS,
 *  default 300): a caller that stalls mid-body is cut off and its memory
 *  reservation let go, not held for the whole call's 15 minutes. */
export const textDoorUploadMs = () => {
  const n = Number(process.env.FOLDRUN_EXTRACT_DOOR_UPLOAD_SECONDS);
  return (Number.isFinite(n) && n > 0 ? n : 300) * 1000;
};
/** The longest one call is given — the tool's own wait (core TEXT_TIMEOUT_MS). */
export const TEXT_DOOR_TIMEOUT_MS = 15 * 60_000;

/** Who a lease's call is metered as: the run's step, or the host job.
 *  Work in the cloud pays from the wallet's top-ups alone (owner, 16 Dec
 *  2026: "every thing in cloud pays from cloud"; a plan's credit is the
 *  /v1/messages door's). Older login-backed leases keep their supply route
 *  and use credits for every paid call. */
export function leaseMeterAs(lease: Lease, customer: string | null, via: "login" | "operator" | null): CallWho {
  // On the operator's credential (the console's platform-key lever) the
  // account pays as it always did until it moves to the waiver (S8 step 3).
  // The lever is read itself (cloudPayerMark), not only the lease: a lease
  // marks "operator" only where the model door is on.
  // Work in the cloud, said to the meter: who pays decides where Claude goes.
  const funding = "wallet" as const;
  const cloud = via === "login" && edition() === "hosted" ? { topUpsOnly: true as const } : via === null ? cloudPayerMark(lease.tenant) : {};
  return lease.job
    ? { tenant: lease.tenant, kind: lease.job.kind, funding, job: lease.job.name ?? null, ...(customer ? { customer } : {}), ...cloud }
    : { tenant: lease.tenant, kind: "run", funding, runId: lease.runId, step: lease.step ?? null, ...(lease.meter ? { meter: lease.meter } : {}), ...(customer ? { customer } : {}), ...(lease.grant.payer ? { payer: lease.grant.payer } : {}), ...cloud };
}

/** Platform tools spend credits even on a laptop or an older login lease
 *  (owner, 16 Dec 2026). The model itself keeps its original route. */
export function leaseToolPayer(lease: Lease): CallWho {
  const customer = lease.grant.customer ?? null;
  const via = Object.values(lease.grant.secrets ?? {}).find((x) => x?.supply)?.supply?.via ?? null;
  const meterAs: CallWho = leaseMeterAs(lease, customer, via);
  return via === "login" ? loginTools(meterAs) : { ...meterAs, ...cloudPayerMark(lease.tenant) };
}

const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * The text door. The lease is the credential and names the account; only a
 * lease the runner granted `text` (its agent holds tools: [text]) is
 * answered. The file is read whole, to a cap, then handed to extractFile on
 * the platform's side — the parser and Whisper pods are never in the
 * sandbox's reach. Held to the step's rate (textDoorRatePerMinute, per
 * lease, every replica) and the account's extractions in flight
 * (withExtractSlot, the same accountCap() the API's jobs count against).
 * Each call is a trace line — the file's name, kind, size and time, never
 * its text — written before the file is sent (fail closed, like the search
 * door) and once more with the outcome.
 */
async function handleTextDoor(req: http.IncomingMessage, res: http.ServerResponse, door: { token: string; query: URLSearchParams }): Promise<void> {
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };
  // Refused before the body is read: drain it, then answer.
  const refuse = (status: number, message: string, headers: Record<string, string> = {}) => {
    req.resume();
    answer(status, { error: message }, headers);
  };
  if (req.method !== "POST") return refuse(405, "text: POST the file");
  let lease: Lease | null;
  try {
    lease = await openLease(door.token, "text");
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return refuse(503, err.message);
    throw err;
  }
  if (!lease) return refuse(401, "text: no such lease — the step it belonged to is over");
  if (lease.text !== true) return refuse(403, "text: this step's agent does not hold the text tool (tools: [text])");
  const max = textDoorMaxBytes();
  const declared = Number(req.headers["content-length"]);
  if (req.headers["content-length"] === undefined || !Number.isFinite(declared) || declared < 0) return refuse(411, "text: send the file with its content-length");
  if (declared === 0) return refuse(400, "text: the file is empty");
  if (declared > max) return refuse(413, `text: the file is ${sizeText(declared)}; text is extracted from files of at most ${sizeText(max)}`);
  const name = (door.query.get("name") ?? "").split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, "").slice(-200) || "file";
  const rate = await rateLimit(`extract:door:${lease.key}`, textDoorRatePerMinute(), 60);
  if (!rate.allowed) return refuse(429, `text: at most ${textDoorRatePerMinute()} files a minute per step — try again in ${rate.retryAfter} s`, { "retry-after": String(rate.retryAfter) });

  if (textDoorHeld + declared > textDoorMemoryBytes()) {
    return refuse(429, "text: this proxy is holding as many files as it may — try again in 15 s", { "retry-after": "15" });
  }
  textDoorHeld += declared;
  res.on("close", () => {
    textDoorHeld -= declared;
  });

  // The caller gone or the time up: the read and the extraction stop.
  const stop = new AbortController();
  const gone = () => {
    if (!res.writableEnded) stop.abort();
  };
  res.on("close", gone);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(TEXT_DOOR_TIMEOUT_MS)]);
  const started = Date.now();
  try {
    let bytes: Buffer;
    // The read stops on the upload deadline or the call's end: the body's
    // iterator only sees either if the request itself is destroyed.
    let uploadTimedOut = false;
    const cut = () => {
      if (!req.destroyed) req.destroy(new Error("text: upload stopped"));
    };
    const uploadTimer = setTimeout(() => {
      uploadTimedOut = true;
      answer(408, { error: `text: the upload took longer than ${Math.round(textDoorUploadMs() / 1000)} s` });
      cut();
    }, textDoorUploadMs());
    signal.addEventListener("abort", cut, { once: true });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        // More than it said, or more than the cap: stop reading.
        if (size > declared || size > max) {
          // The answer first, then the connection: leaving the loop ends the read.
          answer(413, { error: `text: the file is more than ${sizeText(Math.min(declared, max))}` });
          return;
        }
        chunks.push(c as Buffer);
      }
      bytes = Buffer.concat(chunks);
    } catch {
      if (uploadTimedOut) return;
      return answer(400, { error: "text: the file was not received whole" });
    } finally {
      clearTimeout(uploadTimer);
      signal.removeEventListener("abort", cut);
    }
    if (signal.aborted) return;
    if (bytes.length !== declared) return answer(400, { error: "text: the file was not received whole" });
    try {
      await strictAppend(lease.key, { kind: "line", text: `text: ${name} (${sizeText(bytes.length)}) sent to the extraction service` });
    } catch (err) {
      if (err instanceof LeaseStoreUnavailable) return answer(503, { error: err.message });
      throw err;
    }
    const l = lease;
    try {
      const r = await withExtractSlot(l.tenant, `lease:${l.runId}`, () =>
        extractFile(l.tenant, bytes, {
          name,
          lang: door.query.get("lang") ?? undefined,
          ocr: (door.query.get("ocr") ?? undefined) as "auto" | "always" | "never" | undefined,
          signal,
          charge: { who: leaseToolPayer(l) },
        }),
      );
      const ms = Date.now() - started;
      await store()
        .append(l.key, { kind: "line", text: `text: ${name} → ${r.kind} (${r.format}), ${r.text.length.toLocaleString("en")} chars in ${(ms / 1000).toFixed(1)} s${r.cached ? ", cached" : ""}${r.truncated ? ", cut short" : ""}` })
        .catch(() => undefined);
      return answer(200, r);
    } catch (err) {
      if (err instanceof ExtractError) {
        await store()
          .append(l.key, { kind: "line", text: `text: ${name} → refused ${err.status} (${err.code}) after ${((Date.now() - started) / 1000).toFixed(1)} s` })
          .catch(() => undefined);
        if (err.status === 402 && needsCredits(err.code)) {
          if (await answerCreditRefusal(res, l.tenant, "extract")) return;
        }
        return answer(err.status, { error: await sayToTeamOrAsIs(err.message, l.tenant), code: err.code }, err.retryAfter !== undefined ? { "retry-after": String(err.retryAfter) } : {});
      }
      opsError("egress.text_door_failed", err, { tenant: l.tenant });
      await store().append(l.key, { kind: "line", text: `text: ${name} → failed on our side` }).catch(() => undefined);
      return answer(502, { error: "text: the extraction failed on our side" });
    }
  } finally {
    res.off("close", gone);
  }
}

/** A trace line written where the worker will drain it, or a rejection. */
async function strictAppend(key: string, entry: CallLine): Promise<void> {
  if (inMemory.has(key) || !cacheEnabled()) return memoryStore.append(key, entry);
  if (!(await redisReady())) throw new LeaseStoreUnavailable("the run's trace is kept in Redis, which is not answering");
  return redisStore.append(key, entry);
}

/** How many searches this lease has sent through the door, this one
 *  included — shared by every proxy replica when the lease lives in Redis,
 *  kept COUNT_TTL_SEC after its last search. A store that cannot answer
 *  rejects, and the door then sends nothing. */
async function searchCount(key: string, ttlSec: number): Promise<number> {
  if (!inMemory.has(key) && cacheEnabled()) {
    if (!(await redisReady())) throw new LeaseStoreUnavailable("the search count is kept in Redis, which is not answering");
    const k = `egress:search:${key}`;
    const [[e1, n], [e2]] = (await cache()!.multi().incr(k).expire(k, ttlSec).exec()) as [[Error | null, number], [Error | null, unknown]];
    if (e1 || e2) throw new LeaseStoreUnavailable("the search count could not be kept");
    return n;
  }
  const n = (memorySearches.get(key) ?? 0) + 1;
  memorySearches.set(key, n);
  return n;
}
const memorySearches = new Map<string, number>();

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const started = Date.now();
  const deny = denier(res);
  // The forward door's plain-HTTP half: an absolute-form request line,
  // `GET http://host/path`, from a client that HTTP_PROXY points here.
  if (/^http:\/\//i.test(req.url ?? "")) return handleForwardHttp(req, res, started);
  // Internal egress only, alongside /live/<lease>. /live-control/* also
  // requires a one-shot bootstrap or the controller bearer (live-control-door.ts).
  if (["/live-control/exchange", "/live-control/next", "/live-control/ack"].includes(req.url ?? "")) {
    await controlDoor(req, res, async token => {
      const l = await openLease(token, "live").catch(err => {
        if (err instanceof LeaseStoreUnavailable) storeUnavailable();
        throw err;
      });
      if (!l?.who || l.step === undefined) return l;
      // The lease predates the sandbox go. Bind it to the worker's current
      // attempt and pod, never an attempt supplied by the controller.
      const step = readRun(l.tenant, l.who.workspace, l.runId)?.steps[l.step];
      if (!l.who.attempt || l.who.attempt !== step?.attemptId) return null;
      return { ...l, who: { ...l.who, pod: step.sandbox?.ref } };
    });
    return;
  }
  const liveFrame = parseLivePath(req.url ?? "");
  if (liveFrame) return handleLive(req, res, liveFrame.token, deny);
  const operator = parseOperatorPath(req.url ?? "");
  if (operator) return handleOperator(req, res, operator, deny);
  const identity = parseIdentityPath(req.url ?? "");
  if (identity) return handleIdentity(req, res, identity, deny);
  const searchDoor = parseSearchDoorPath(req.url ?? "");
  if (searchDoor) return handleSearchDoor(req, res, searchDoor);
  const generateDoor = /^\/generate\/([A-Za-z0-9_-]{16,})$/.exec(req.url ?? "");
  if (generateDoor) return handleGenerateDoor(req, res, generateDoor[1]);
  const textDoor = parseTextDoorPath(req.url ?? "");
  if (textDoor) return handleTextDoor(req, res, textDoor);
  const secondDoor = parseSecondDoorPath(req.url ?? "");
  if (secondDoor) return handleSecondDoor(req, res, secondDoor);
  const browse = parseBrowsePath(req.url ?? "");
  if (browse) return handleBrowse(req, res, browse.token, deny);
  const parsed = parseEgressPath(req.url ?? "");
  if (!parsed) return deny(404, "egress: expected /e/<lease>/<https://target>");
  let lease: Lease | null;
  try {
    lease = await openLease(parsed.token, "e");
  } catch (err) {
    // The store, not the step: say so, with a status a client retries.
    if (err instanceof LeaseStoreUnavailable) return deny(503, err.message);
    throw err;
  }
  if (!lease) return deny(401, "egress: no such lease — the step it belonged to is over");
  heldForRelease(lease.token, res);
  const host = hostOf(parsed.target);
  if (!host) return deny(400, "egress: target is not a URL");
  // A host no secret was granted to (FOL-751: a keyless HTTP or GraphQL tool
  // has none) goes out under the same site list as the forward door: nothing
  // is filled for it (fillForHost is per host), and `network:` still refuses
  // it. A held vendor's API stays only for the host its key is granted to.
  if (!grantedHost(lease.grant, host)) {
    if (lease.grant.vendorDoor && vendorForHost(host)) {
      await store().append(lease.key, { kind: "line", text: `egress: ${req.method} ${host} refused — a vendor's API is reached with foldrun's own key, through the vendor rules` });
      return deny(403, "egress: a vendor's API is reached with foldrun's own key, through the vendor rules");
    }
    const verdict = await siteVerdict(lease, host, forwardPort(parsed.target));
    if (!verdict.ok) return deny(403, verdict.message);
  } else {
    // A secret's own site is still a site the agent reaches: network.before.
    const verdict = await networkHookVerdict(lease, host, forwardPort(parsed.target));
    if (!verdict.ok) return deny(403, verdict.message);
  }
  // FOL-145: a held vendor browser's calls to its vendor — the session
  // rules first (vendor-session-policy.ts): the call that starts a browser
  // gets foldrun's vendor door as its only proxy; reads and releases pass;
  // anything else is refused.
  const gate = await vendorGate(req, lease, parsed.target, host);
  if (gate && "refuse" in gate) return deny(gate.status, `egress: ${gate.refuse}`);
  return forward(req, res, lease, parsed.target, host, started, gate?.override);
}

/** FOL-145: a held vendor browser's call to its own vendor, on ANY door the
 *  call arrives by (the /e/ door, or a CONNECT the proxy opened because the
 *  vendor's key is bound there): the session rules first. Null when they do
 *  not apply. A body is read (≤1 MiB) only for a method that has one. */
async function vendorGate(
  req: http.IncomingMessage,
  lease: Lease,
  target: string,
  host: string,
): Promise<null | { refuse: string; status: number } | { override: { target?: string; body?: Buffer } }> {
  if (!lease.grant.vendorDoor || !vendorForHost(host)) return null;
  const method = (req.method ?? "GET").toUpperCase();
  const hasBody = !["GET", "HEAD"].includes(method);
  let body = Buffer.alloc(0);
  if (hasBody) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 1024 * 1024) return { refuse: "a vendor API request is at most 1 MiB", status: 413 };
      chunks.push(c as Buffer);
    }
    body = Buffer.concat(chunks);
  }
  const v = await vendorDecision(lease, method, target, body, false);
  if ("refuse" in v) return { refuse: v.refuse, status: 403 };
  // A session start: the id in the vendor's answer is recorded under this
  // lease — only a session started here may be connected to (Codex review).
  const onAnswer = v.started
    ? async (status: number, answer: Buffer) => {
        if (status < 200 || status >= 300) return;
        let reply: { id?: unknown; websocketUrl?: unknown };
        try { reply = JSON.parse(answer.toString("utf8")); } catch { return; }
        if (typeof reply?.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(reply.id)) return;
        const vendor = lease.grant.vendorDoor!.vendor;
        let id = reply.id;
        if (vendor === "steel") {
          // Pin the whole address without storing Steel's bearer token.
          const socket = steelSocket(reply.websocketUrl);
          if (!socket || new URL(target).origin !== "https://api.steel.dev") return;
          id = sha(socket);
        }
        await vendorCredentialStore().addSession(lease.key, vendor, id, Math.ceil(LEASE_MAX_AGE_MS / 1000));
      }
    : undefined;
  return { override: { ...(v.target ? { target: v.target } : {}), ...(hasBody ? { body: v.body ?? body } : {}), ...(onAnswer ? { onAnswer } : {}) } };
}

/** The same rules for a WebSocket upgrade: refused, or the target to use. */
async function vendorUpgradeGate(lease: Lease, target: string, host: string): Promise<null | { refuse: string } | { target: string }> {
  if (!lease.grant.vendorDoor || !vendorForHost(host)) return null;
  const v = await vendorDecision(lease, "GET", target, Buffer.alloc(0), true);
  if ("refuse" in v) return v;
  return { target: v.target ?? target };
}

/** The vendor session rules for one call, with the credential minted (and
 *  stored) only for a call that starts a browser. Said in the trace. */
async function vendorDecision(
  lease: Lease,
  method: string,
  target: string,
  body: Buffer,
  upgrade: boolean,
): Promise<{ refuse: string } | { target?: string; body?: Buffer; started?: boolean }> {
  const door = lease.grant.vendorDoor!;
  // A connection to a session (Steel's connect address): known only if this
  // lease started it — looked up before the rules, which ask synchronously.
  const policyUrl = upgrade && vendorForHost(new URL(target).host) === "steel" ? target.replace(/^https:/, "wss:") : target;
  const socket = upgrade && door.vendor === "steel" ? steelSocket(policyUrl) : null;
  const known = socket && await vendorCredentialStore().hasSession(lease.key, "steel", sha(socket));
  let minted: VendorCredential | null = null;
  const mint = (): MintedCredential => {
    minted ??= mintVendorCredential({
      tenant: lease.tenant,
      runId: lease.runId,
      ...(lease.step !== undefined ? { step: String(lease.step) } : {}),
      vendor: door.vendor,
      leaseKey: lease.key,
      leaseExpiresAt: lease.renewedAt + LEASE_MAX_AGE_MS,
      policy: { level: lease.grant.network?.level ?? "none", hosts: lease.grant.network?.hosts ?? [] },
      boundHosts: Object.values(lease.grant.secrets).flatMap((g) => g.hosts),
    });
    return { username: minted.username, password: minted.password };
  };
  const host = hostOf(target) ?? "?";
  let r: ReturnType<typeof enforceVendorRequest>;
  try {
    // A test run never starts a vendor browser: nothing is minted for it,
    // so no credential can show up in a test-mode refusal (Codex review).
    r = enforceVendorRequest({ method, url: policyUrl, body, upgrade }, { server: door.server }, lease.test ? () => { throw new Error("test run"); } : mint, (_vendor, address) => !!known && address === socket);
  } catch {
    r = { action: "refuse", reason: "vendor browser held to network: — a test run does not start a vendor browser" };
  }
  if (r.action === "refuse") {
    await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} refused — ${r.reason}` });
    return { refuse: r.reason };
  }
  if (minted) {
    try {
      await saveVendorCredential(minted);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} refused — the vendor door's credential could not be stored (${why})` });
      return { refuse: "the vendor door's credential could not be stored" };
    }
    await store().append(lease.key, { kind: "line", text: `egress: ${door.vendor} session started with foldrun's vendor door as its only proxy — held to this step's network: list` });
  }
  return r.action === "rewrite" ? { target: r.url, ...(r.body ? { body: r.body } : {}), ...(minted ? { started: true } : {}) } : {};
}

/**
 * The client certificate to present to `host`: the one granted secret of that
 * kind bound to exactly this host (never a wildcard), with its pool named by
 * account, vault entry and certificate version. Two is an error, not a guess.
 */
/**
 * What a request's oauth2 connections bind their tokens to: a DPoP key (the
 * first connection used that has one, with its live token) and a client
 * certificate (RFC 8705, from a recipe that authenticates with one).
 */
export function senderConstraint(used: string[], raw: Record<string, string>, live: Record<string, string>, authorization?: string): {
  dpop?: { key: string; token: string };
  cert?: { pool: string; identity: string; cert: string; key: string; passphrase?: string };
  certName?: string;
  /** Two connections bound to different certificates in one call. */
  conflict?: string;
} {
  const out: ReturnType<typeof senderConstraint> = {};
  for (const name of used) {
    const value = raw[name];
    if (!value || !isOAuth2Value(value)) continue;
    let config: { dpop_key?: string; tls_client_cert?: string; tls_client_key?: string; tls_client_passphrase?: string };
    try {
      config = JSON.parse(value.slice("@oauth2 ".length));
    } catch {
      continue;
    }
    // The DPoP key of the connection whose token is in Authorization — not
    // just the first one used anywhere in the request (Codex review).
    if (!out.dpop && config.dpop_key && live[name] && (authorization === undefined || authorization.includes(live[name]))) out.dpop = { key: config.dpop_key, token: live[name] };
    if (config.tls_client_cert && config.tls_client_key) {
      const fp = crypto.createHash("sha256").update(`${config.tls_client_cert}\n${config.tls_client_key}`).digest("hex");
      if (out.cert && out.cert.identity !== fp) out.conflict = `${out.certName} and ${name} are bound to different client certificates — one call can present only one`;
      else if (!out.cert) {
        out.cert = { pool: `oauth-mtls:${fp}`, identity: fp, cert: config.tls_client_cert, key: config.tls_client_key, ...(config.tls_client_passphrase ? { passphrase: config.tls_client_passphrase } : {}) };
        out.certName = name;
      }
    }
  }
  return out;
}

export function clientCertFor(
  grant: EgressGrant,
  tenant: string,
  host: string,
): { cert?: ClientCert; name?: string } | { error: string } {
  // Bindings name a host, never a port: api.bank.test:8443 is api.bank.test.
  const bare = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/(?<!:):\d+$/, "");
  const certs = Object.entries(grant.secrets).filter(
    ([, g]) => isClientCertValue(g.value) && g.hosts.some((h) => !h.startsWith("*.") && h.toLowerCase() === bare),
  );
  if (certs.length > 1) return { error: `${certs.map(([n]) => n).join(" and ")} are client certificates bound to ${host} — bind one` };
  if (!certs.length) return {};
  const [name, g] = certs[0]!;
  const c = clientCertOf(g.value);
  const identity = `${tenant}:${grant.healthKeys?.[name] ?? name}`;
  return {
    name,
    cert: {
      identity,
      pool: crypto.createHash("sha256").update(`${identity}\0${g.value}`).digest("hex"),
      cert: c.cert,
      key: c.key,
      ...(c.passphrase ? { passphrase: c.passphrase } : {}),
    },
  };
}

/** What one request through the proxy becomes before it is sent: the
 *  live values of the lease's secrets (an oauth2 recipe made a fresh access
 *  token here), its URL and headers with the target host's placeholders
 *  filled, and the names it used. A refusal comes back as a status and a
 *  sentence. Shared by forward() and a WebSocket upgrade (forwardUpgrade),
 *  so a secret is filled by the same rules whichever way a request came. */
async function prepareRequest(
  req: http.IncomingMessage,
  lease: Lease,
  target: string,
  host: string,
  bedrockEnabled = walletBedrockEnabled(),
): Promise<
  | { raw: Record<string, string>; live: Record<string, string>; url: { text: string; used: string[] }; headers: Record<string, string>; used: Set<string> }
  | { status: number; message: string }
> {
  // Live values, per request: an oauth2 recipe becomes a fresh access
  // token here, on the worker, never in the pod.
  const raw: Record<string, string> = {};
  // A supply grant (foldrun's models) carries no value: the platform's key
  // for its provider is read from this process's environment, here, per
  // request — never from the lease, so Redis never holds it.
  for (const [name, g] of Object.entries(lease.grant.secrets)) raw[name] = g.supply ? (bedrockEnabled ? "" : supplyKeyOf(g.supply.provider) ?? "") : g.value;
  // Each secret's grant value as this request found it: what a rotation
  // during its refresh belongs to, whatever the grant says by then.
  const bases: Record<string, string> = { ...raw };
  // secret.before, before any secret is made live (Codex r2, 13 Dec 2026):
  // making an oauth2 secret live may send its refresh token to its issuer
  // and rotate it, which is a use of it. The names this request would fill
  // are found from its placeholders alone (no value is needed for that);
  // the hooks are asked about them first, and on a guarded lease only those
  // are made live. The full set (a client certificate, a token's bound
  // key) is asked again once chosen; each answer is kept, so nothing runs twice.
  let wanted: Set<string> | null = null;
  if (lease.grant.hooks) {
    wanted = new Set(fillForHost(placeholdersInUrl(target, host, lease.grant), host, raw, lease.grant).used);
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      if (HOP_BY_HOP.has(key) || key.startsWith("x-forwarded")) continue;
      const value = Array.isArray(v) ? v.join(", ") : v;
      if (value === undefined) continue;
      for (const n of (key === "authorization" ? fillBasicAuth(value, host, raw, lease.grant) : fillForHost(value, host, raw, lease.grant)).used) wanted.add(n);
    }
    const asked = await secretHookVerdict(lease, [...wanted], host, req.method ?? "GET", target);
    if (!asked.ok) return { status: 403, message: asked.message };
  }
  // A refresh token rotated on any replica since the grant was written:
  // the newest one, which is the only one the provider still honours.
  if (Object.values(raw).some(isOAuth2Value)) {
    try {
      for (const [name, r] of Object.entries(await rotationsOf(lease))) {
        if (raw[name] === r.base && isOAuth2Value(r.next)) raw[name] = r.next;
      }
      // And one another lease of the same credential rotated, which the
      // worker has not saved yet (this lease's grant was read from the vault
      // before it did): followed to the newest.
      for (const name of Object.keys(raw)) {
        if (!isOAuth2Value(raw[name]!)) continue;
        // To the end of the chain, however long: stopping short would send a
        // token the provider has revoked. A value seen twice is a loop
        // someone wrote, and ends it.
        const seen = new Set<string>([raw[name]!]);
        for (;;) {
          const next = await store().successor(lease, name, raw[name]!);
          if (!next || !isOAuth2Value(next) || seen.has(next)) break;
          seen.add(next);
          raw[name] = next;
        }
      }
    } catch (err) {
      if (err instanceof LeaseStoreUnavailable) return { status: 503, message: err.message };
      throw err;
    }
  }
  const live: Record<string, string> = {};
  try {
    // One secret at a time, each with the vault scope it came from: a
    // workspace's oauth2 secret's health and rotated refresh token belong
    // to that workspace's copy, not the account's.
    for (const [name, value] of Object.entries(raw)) {
      // Guarded: only what this request fills, each already asked about.
      if (wanted && !wanted.has(name)) continue;
      const ctx = {
        tenant: lease.tenant,
        workspace: secretWorkspace(lease.grant, lease.who, name),
        onRotate: (n: string, used: string, next: string) => keepRotation(lease, n, bases[n], used, next),
      };
      Object.assign(live, await materializeSecrets({ [name]: value }, ctx));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await store().append(lease.key, { kind: "line", text: `egress: ${req.method} ${host} — ${message}` });
    return { status: 502, message: `egress: ${message}` };
  }

  const used = new Set<string>();
  const url = fillForHost(placeholdersInUrl(target, host, lease.grant), host, live, lease.grant);
  // The host was checked before the fill. A placeholder in the authority
  // (`https://${KEY}.example.com/` under a `*.example.com` binding) puts the
  // secret in DNS and SNI, and a value holding `/ ? # @ :` would change
  // which host is contacted. The filled URL must name the host that was
  // checked, and a secret never rides in the authority.
  if (url.used.length) {
    // Compared with the target as it was sent, not `host`: an intercepted
    // tunnel names a bare host while the URL carries its port.
    let filledHost: string | null = null;
    let sentHost: string | null = null;
    try {
      filledHost = hostOf(url.text);
      sentHost = hostOf(target);
    } catch {
      filledHost = null;
    }
    const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.text)?.[1] ?? "";
    const rawAuthority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(target)?.[1] ?? "";
    if (filledHost === null || filledHost !== sentHost || authority !== rawAuthority) {
      await store().append(lease.key, { kind: "line", text: `egress: ${req.method} ${host} — refused: a secret may not be placed in the host part of a URL` });
      return { status: 403, message: "egress: a secret may not be placed in the host part of a URL" };
    }
  }
  for (const n of url.used) used.add(n);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || key.startsWith("x-forwarded")) continue;
    const value = Array.isArray(v) ? v.join(", ") : v;
    if (value === undefined) continue;
    const filled = key === "authorization" ? fillBasicAuth(value, host, live, lease.grant) : fillForHost(value, host, live, lease.grant);
    for (const n of filled.used) used.add(n);
    headers[k] = filled.text;
  }

  return { raw, live, url, headers, used };
}

/**
 * One request on its way out, for a lease that may make it: placeholders
 * filled for the target host's granted secrets, the test policy applied,
 * the answer streamed back. Both doors end here — `/e/<lease>/<url>` and
 * the forward door (an intercepted TLS request to a bound site, or a plain
 * `http://` one) — so the rules are the same whichever way a request came.
 */
/** Why a request may not carry these site-bound secrets, or null. Filled
 *  over TLS only — a plain http:// request would carry them on the wire in
 *  the clear — and never to a loopback address, which here is the proxy's
 *  own host: the platform's own services (FOL-677, Codex; no exemption). */
export function boundSecretRefusal(target: string, bound: string[]): string | null {
  if (!bound.length) return null;
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    return `${bound.join(", ")}: not a URL`;
  }
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // An address, parsed — a public name that merely begins "127." is a name.
  // (URL writes an IPv4-mapped address in hex: ::ffff:7f00:1.)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  const v4 = net.isIPv4(h)
    ? h
    : mapped
      ? [parseInt(mapped[1]!, 16) >> 8, parseInt(mapped[1]!, 16) & 255, parseInt(mapped[2]!, 16) >> 8, parseInt(mapped[2]!, 16) & 255].join(".")
      : /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h)?.[1];
  if (h === "localhost" || h.endsWith(".localhost") || (v4 !== undefined && (v4.startsWith("127.") || v4 === "0.0.0.0")) || h === "::1" || h === "::") {
    return `${bound.join(", ")} is bound to sites and never filled for this machine's own address`;
  }
  if (u.protocol !== "https:") return `${bound.join(", ")} is filled over https only`;
  return null;
}

/** A request under a lease, known to the lease's release from the moment
 *  its lease was accepted until its response or socket closes: a read
 *  after the release waits for it, whatever it was still waiting on (a
 *  vendor gate reading its body, a site check) (Codex). */
function heldForRelease(token: string, closer: { once(event: "close", fn: () => void): unknown; destroyed?: boolean }): void {
  const done = exchangePending(token);
  if (closer.destroyed) return done();
  closer.once("close", done);
}

/** forward(), its exchange known to the lease's release from the start: a
 *  read after the release waits for a request still being prepared (Codex). */
async function forward(...args: Parameters<typeof forwardExchange>): Promise<void> {
  const done = exchangePending(args[2].token);
  try {
    return await forwardExchange(...args);
  } finally {
    done();
  }
}

async function forwardExchange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  lease: Lease,
  target: string,
  host: string,
  started: number,
  /** FOL-145: a vendor call rewritten by its session rules — the URL to
   *  send instead, the body already read (and perhaps rewritten), and, for a
   *  call that starts a session, what to do with the vendor's answer BEFORE
   *  the sandbox sees it (the answer is then read whole, ≤1 MiB). */
  override?: { target?: string; body?: Buffer; onAnswer?: (status: number, body: Buffer) => Promise<void> },
  /** The request came from the lease's browse service (C4). */
  browse = false,
): Promise<void> {
  const deny = denier(res);
  if (override?.target) target = override.target;
  const parsed = { target };
  // FOL-695 (Codex r1): off a held run's list, nothing is filled — no secret
  // is made live for a request that will not go — unless it is the model
  // supply's own host, whose call is checked below.
  const earlyRunRefused = runHostsRefusal(lease.grant, host);
  if (earlyRunRefused && !supplyHost(lease.grant, host)) {
    await store().append(lease.key, { kind: "line", text: earlyRunRefused });
    return deny(403, earlyRunRefused);
  }
  const bedrockEnabled = walletBedrockEnabled();
  const prepared = await prepareRequest(req, lease, target, host, bedrockEnabled);
  if ("status" in prepared) return deny(prepared.status, prepared.message);
  const { raw, live, url, headers, used } = prepared;
  const held = boundSecretRefusal(target, [...used].filter((n) => lease.grant.secrets[n]?.https));
  if (held) {
    await store().append(lease.key, { kind: "line", text: `egress: ${req.method} ${host} refused — ${held}` });
    return deny(403, `egress: ${held}`);
  }

  const method = req.method ?? "GET";
  const hasBody = !["GET", "HEAD"].includes(method);

  // foldrun's models: a request that filled one of the platform's model keys
  // goes through the model gateway (model-gateway.ts) — its route, where the
  // key was put, the account's standing, the model's price, the day's cap —
  // and its reply is metered. The bill is what passes here.
  let metered: MeteredCall | null = null;
  let gatewayBody: Buffer | null = null;
  // Admitted (and its estimate held) only just before it is sent, after
  // every other check here, so no refusal in between leaves a held call.
  let supplyCall: { provider: SupplyProviderName; pathname: string; refuse: (status: number, message: string, transient?: boolean) => Promise<void>; via: "login" | "operator" | null } | null = null;
  const supplyUsed = [...used].filter((n) => lease.grant.secrets[n]?.supply);
  // FOL-695: a run held to its hosts reaches another host only with the
  // model call itself, checked below as every supply call is.
  const runRefused = runHostsRefusal(lease.grant, host);
  if (runRefused && !supplyUsed.length) {
    await store().append(lease.key, { kind: "line", text: runRefused });
    return deny(403, runRefused);
  }
  if (supplyUsed.length) {
    // The platform's decision on a call: said in the shape the Anthropic
    // and OpenAI SDKs read, and marked not to retry — a cap or a missing
    // price does not change in a second (e2e check, 3 Nov 2026: the SDK
    // retried a cap refusal for minutes). A 503 that only could not read
    // something just now (the plan, a block list) is the exception: it says
    // to try again, so the SDK and foldrun's engine may (Codex, 23 Nov 2026).
    const refuse = async (status: number, words: string, transient = false) => {
      // The step's trail and result keep it: in the organization's brand.
      const message = await sayToTeamOrAsIs(words, lease.tenant);
      await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} — refused: ${message}` });
      res.writeHead(status, { "content-type": "application/json", "x-should-retry": transient ? "true" : "false", ...(transient ? { "retry-after": "5" } : {}) });
      res.end(JSON.stringify({ type: "error", error: { type: "egress", message: `egress: ${message}` } }));
    };
    const providers = new Set(supplyUsed.map((n) => lease.grant.secrets[n]!.supply!.provider));
    if (supplyUsed.length > 1 || providers.size > 1) return refuse(403, "one request may carry one of the platform's model keys");
    const name = supplyUsed[0]!;
    const providerName = lease.grant.secrets[name]!.supply!.provider;
    if (!isSupplyProvider(providerName)) return refuse(403, `no such model provider: ${providerName}`);
    const provider = SUPPLY_PROVIDERS[providerName];
    if (url.used.includes(name)) return refuse(403, "the platform's model key may not be placed in a URL");
    if (!supplySchemeOk(parsed.target)) return refuse(403, "the platform's model key is only sent over https");
    const via = lease.grant.secrets[name]!.supply!.via ?? null;
    // foldrun's door (one door, 23 Nov 2026): answered here, in-process, by
    // the API door's own code — the provider by the model's name, the
    // credential, the translation, the metering — exactly as a call from a
    // computer is served at api.foldrun.*. Who it is comes from the lease.
    if (host === SUPPLY_DOOR_HOST) {
      const placedDoor = placementProblem(SUPPLY_PROVIDERS.anthropic, name, req.headers);
      if (placedDoor) return refuse(403, placedDoor);
      return forwardToDoor(req, res, lease, parsed.target, name, providerName, via, started, refuse, lease.grant.secrets[name]!.supply!.metered === true);
    }
    // The operator's credential is the door's to hold and send.
    if (via === "operator") return refuse(403, "the operator's model credential is served at foldrun's door only");
    if (host !== supplyHostOf(providerName)) return refuse(403, `the platform's ${providerName} key is for ${supplyHostOf(providerName)} only`);
    // The account's Claude subscription (16 Nov 2026): not the platform's
    // API key at all — the call goes on a Claude login, by the gateway's
    // own login path (serveModelCall), counted in the plan's windows.
    // A lease from before the door (the provider's own host): served as it
    // was until such leases have drained.
    // Once one wallet applies, every Claude call goes by the door, which
    // knows who pays; the platform's key is never sent from here for it.
    let sold = false;
    if (providerName === "anthropic" && via !== "login" && !bedrockEnabled) {
      try {
        sold = ((await billing().claudeTerms?.(lease.tenant)) ?? "old") !== "old";
      } catch {
        return refuse(503, "this organization's plan could not be read just now — try again in a moment", true);
      }
    }
    if (via === "login" || bedrockEnabled || sold) {
      const placedLogin = placementProblem(provider, name, req.headers);
      if (placedLogin) return refuse(403, placedLogin);
      return forwardToDoor(req, res, lease, parsed.target, name, providerName, via, started, refuse);
    }
    if (!raw[name]) return refuse(503, `foldrun's models: ${providerName} is not available on this platform right now`);
    const placed = placementProblem(provider, name, req.headers);
    if (placed) return refuse(403, placed);
    let pathname = "";
    try {
      pathname = new URL(parsed.target).pathname;
    } catch {}
    if (hasBody) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).byteLength;
        if (size > GATEWAY_BODY_MAX) return refuse(413, `a model request may be at most ${GATEWAY_BODY_MAX / 1024 / 1024} MB`);
        chunks.push(c as Buffer);
      }
      gatewayBody = Buffer.concat(chunks);
      // FOL-603: a run's Claude Code asks for the same betas; their parts go with them.
      // On Messages, keep fast speed for admission and forward its beta only on an admitted fast call.
      if (SUPPLY_PROVIDERS[providerName].format === "anthropic") {
        const kept = withoutDroppedBetaParts(req.headers, gatewayBody, pathname.endsWith("/v1/messages"));
        logDroppedParts(kept.dropped, lease.tenant, "egress");
        gatewayBody = kept.body ?? gatewayBody;
      }
    }
    if (lease.grant.runAllow && gatewayBody && mediaUrlIn(gatewayBody)) return refuse(403, RUN_HOSTS_MEDIA);
    supplyCall = { provider: providerName, pathname, refuse, via };
    // The body is sent as bytes now: its length is fetch's to set.
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "content-length") delete headers[k];
  }

  // FOL-695 (Codex r3): a held run's model call on its own key (the step's
  // FOLDRUN_MODEL_KEY, any provider) is held to the same rule as foldrun's
  // models: the provider is handed no URL to fetch.
  if (lease.grant.runAllow && hasBody && !supplyUsed.length && !gatewayBody && [...used].some((n) => isModelKeyName(n))) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).byteLength;
      if (size > GATEWAY_BODY_MAX) return deny(413, `egress: a model request may be at most ${GATEWAY_BODY_MAX / 1024 / 1024} MB`);
      chunks.push(c as Buffer);
    }
    gatewayBody = Buffer.concat(chunks);
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "content-length") delete headers[k];
    if (mediaUrlIn(gatewayBody)) {
      await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} — refused: ${RUN_HOSTS_MEDIA}` });
      return deny(403, `egress: ${RUN_HOSTS_MEDIA}`);
    }
  }

  // Test mode, decided here and nowhere the pod can reach — see
  // testModeVerdict. The request body has to be read to say what was
  // refused (and to rewrite a send), so on a test lease it is buffered,
  // not streamed; a live lease streams as before.
  if (override?.body) {
    gatewayBody = override.body;
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "content-length") delete headers[k];
  }
  let body: ReadableStream | Buffer | undefined = gatewayBody ?? (hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined);
  const verdict = await testModeVerdict(lease.test === true, method, host, parsed.target, async () => gatewayBody ?? (await readTestBody(req)));
  if (verdict.kind !== "pass") {
    await store().append(lease.key, { kind: "effect", text: verdict.text, effect: verdict.effect });
    if (verdict.kind === "refuse") {
      // A body refused unread (413) leaves bytes on the wire: the connection
      // closes after the answer, never kept alive with reads paused (Codex).
      const sock = req.socket;
      res.writeHead(verdict.status, { "content-type": "application/json", ...(verdict.status === 413 ? { connection: "close" } : {}) });
      res.end(verdict.body);
      if (verdict.status === 413) res.once("finish", () => sock?.end());
      return;
    }
    // A model call on the platform's key is metered on what is sent: test
    // mode may refuse one, never rewrite it.
    if (supplyCall) return supplyCall.refuse(403, "test mode cannot rewrite a call on the platform's model key");
    body = verdict.body;
    headers["content-type"] = "application/json";
  }
  // The upstream request ends with the client's: a pod that hung up (or a
  // step that timed out) stops the transfer instead of leaving it running
  // on the worker, and an upstream that goes quiet is cut off.
  const abort = new AbortController();
  let idle: NodeJS.Timeout | undefined;
  const quiet = () => {
    clearTimeout(idle);
    idle = setTimeout(() => abort.abort(new Error(`no reply from ${host} for ${Math.round(upstreamIdleMs() / 1000)}s`)), upstreamIdleMs());
    idle.unref();
  };
  res.on("close", () => {
    clearTimeout(idle);
    if (!res.writableFinished) abort.abort(new Error("the client went away"));
  });
  quiet();
  // A client certificate bound to exactly this host is presented on the
  // upstream connection (mutual TLS); the sandbox never held its key. Two
  // bound to one host is ambiguous, and refused rather than guessed.
  const picked = clientCertFor(lease.grant, lease.tenant, host);
  if ("error" in picked) return deny(409, `egress: ${picked.error}`);
  // Sender-constrained tokens (RFC 9449, RFC 8705): an oauth2 connection this
  // request used that holds a DPoP key, or a client certificate its token is
  // bound to. The sandbox has only the token's placeholder; the key and the
  // certificate stay here.
  const authHeader = Object.entries(headers).find(([k]) => k.toLowerCase() === "authorization")?.[1];
  const bound = senderConstraint([...used], raw, live, authHeader);
  if (bound.conflict) return deny(409, `egress: ${bound.conflict}`);
  // A certificate bound to this site and a different one the token is bound
  // to cannot both be presented: refused, not guessed (Codex review).
  if (picked.cert && bound.cert && picked.cert.cert !== bound.cert.cert) return deny(409, `egress: ${picked.name} and ${bound.certName} name different client certificates for ${host} — the token is bound to ${bound.certName}'s`);
  let clientCert = picked.cert;
  if (!clientCert && bound.cert) {
    clientCert = bound.cert;
    await store().append(lease.key, { kind: "line", text: `egress: ${host} — the certificate ${bound.certName} is bound to is presented` });
  }
  if (bound.dpop) {
    // The token is sent as a DPoP token with a proof made for this one call:
    // its method, its URL, the token's hash, and the server's nonce if it gave one.
    const auth = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
    if (auth) headers[auth] = headers[auth].replace(/^Bearer(\s)/i, "DPoP$1");
    const nonce = dpopNonceFor(url.text, bound.dpop.key);
    // The proxy's proof is the only one: any DPoP header the sandbox sent goes.
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "dpop") delete headers[k];
    headers.DPoP = dpopProof(bound.dpop.key, { htm: method, htu: url.text, ath: dpopAth(bound.dpop.token), ...(nonce ? { nonce } : {}) });
  }
  if (picked.cert) {
    // A certificate-authenticated call is a use of that secret, like a filled one.
    used.add(picked.name!);
    await store().append(lease.key, { kind: "line", text: `egress: ${host} — client certificate ${picked.name} presented` });
  }
  // Once every credential is chosen (a client certificate is one): the
  // site-bound ones hold the request to https off this machine, and its
  // connection to an address that is not this machine's (Codex, fsb3).
  const boundUsed = [...used, ...(bound.certName ? [bound.certName] : [])].filter((n) => lease.grant.secrets[n]?.https);
  const heldLate = boundSecretRefusal(url.text, boundUsed);
  if (heldLate) {
    await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} refused — ${heldLate}` });
    return deny(403, `egress: ${heldLate}`);
  }
  // network.before on the model supply's host: a request that is not a
  // supply call is the agent's own, and its site is asked (the door only
  // deferred it, networkHookVerdict).
  if (!supplyCall && supplyHost(lease.grant, host)) {
    const net = await networkHookVerdict(lease, host, forwardPort(target), { request: true });
    if (!net.ok) return deny(403, net.message);
  }
  // secret.before: every credential this request carries is chosen; the
  // project's own code may refuse it (once per secret, site and method).
  const secretHooks = await secretHookVerdict(lease, [...used, ...(bound.certName ? [bound.certName] : [])], host, method, target);
  if (!secretHooks.ok) return deny(403, secretHooks.message);
  if (supplyCall) {
    // FOL-168: the run's end customer — on the lease, which the worker
    // wrote from the run record. A blocked one's run stops at its next model
    // call. Attribution stays internal; no customer id goes upstream.
    // A block list that cannot be read refuses, never admits.
    const customer = lease.grant.customer;
    if (customer) {
      let blocked: boolean;
      try {
        blocked = await isBlocked(lease.tenant, customer);
      } catch {
        return supplyCall.refuse(503, `the block list for customer ${customer} could not be read — try again in a moment`, true);
      }
      if (blocked) return supplyCall.refuse(403, `customer ${customer} is blocked by this organization`);
    }
    // Before the body is written out again for its identity (on Node 22 a
    // deeply nested one overflows the stack there): a call that names provider
    // state gets its field-named refusal first (FOL-508).
    if (gatewayBody && method === "POST" && SUPPLY_PROVIDERS[supplyCall.provider].format === "anthropic"
      && /\/v1\/messages(?:\/count_tokens)?$/.test(supplyCall.pathname) && lease.who?.workspace) {
      const json = jsonObject(gatewayBody);
      if (json) {
        try {
          if (res.destroyed) return;
          const files = await inlineFileSources(json, lease.tenant, leaseFileAccess(lease), req.headers[PROJECT_HEADER], abort.signal);
          if (files) gatewayBody = files;
        } catch (err) {
          if (res.destroyed) return;
          return fileReadFailure(res, lease.tenant, err);
        }
      }
    }
    const stateRefusal = method === "POST" ? bodyStateRefusal(supplyCall.provider, supplyCall.pathname, gatewayBody ?? null) : null;
    if (stateRefusal) return supplyCall.refuse(stateRefusal.status, stateRefusal.message);
    if (gatewayBody) {
      try {
        gatewayBody = modelRequestIdentity(gatewayBody);
      } catch {
        return supplyCall.refuse(400, "the request body is nested too deeply to be read");
      }
    }
    // Only the platform model supply uses this policy. Ordinary API calls
    // retain their own headers and credentials.
    // The one header the provider takes its key in (placementProblem checked
    // the platform's key is in it), and nothing else a caller set: a second
    // Authorization, a DPoP proof or a Google key of the caller's never goes
    // on beside the platform's key (FOL-337, Codex).
    const supplyProvider = SUPPLY_PROVIDERS[supplyCall.provider];
    const authName = supplyProvider.auth === "x-api-key" ? "x-api-key" : "authorization";
    const authValue = Object.entries(headers).find(([name]) => name.toLowerCase() === authName)?.[1];
    const credentials: Record<string, string> = typeof authValue === "string" ? { [authName]: authValue } : {};
    // This address is reached on the platform's key alone.
    if (provisionalModel(supplyCall.provider, jsonObject(gatewayBody ?? null)?.model)) {
      return supplyCall.refuse(503, "this model is not available here yet: use the newest model with a price of its own");
    }
    const admitted = await admitCall(
      // The run's or the job's, as at foldrun's door: the cloud on top-ups (owner, 16 Dec 2026; Codex). A job's customer
      // was never on this path's payer; kept so.
      // No payer is said here: a Claude call one wallet applies to is refused, never sent on this key.
      { ...leaseMeterAs(lease, lease.job ? null : lease.grant.customer ?? null, supplyCall.via), funding: undefined },
      supplyCall.provider,
      method,
      supplyCall.pathname,
      gatewayBody,
    );
    // Every 503 admission gives is a read that failed just now (model-gateway.ts).
    // A 503 is "try again" (the plan or the balance could not be read just
    // now) unless it says the model is not offered: that does not change on
    // the next try (23 Dec 2026, a step retried for minutes on dev).
    if ("refuse" in admitted) return supplyCall.refuse(admitted.refuse.status, admitted.refuse.message, admitted.refuse.status === 503 && admitted.refuse.code !== "model_unavailable" && admitted.refuse.code !== "plan_share_unset");
    const fastMode = "metered" in admitted && admitted.call.fastMode;
    const upstreamHeaders = modelRequestHeaders(headers, credentials, supplyProvider.format === "anthropic" ? "anthropic" : "other", fastMode);
    if (supplyProvider.format === "anthropic") logDroppedBetas(headers, lease.tenant, "egress", fastMode);
    for (const name of Object.keys(headers)) delete headers[name];
    Object.assign(headers, upstreamHeaders);
    // FOL-508: only the route's documented query parameters go on.
    {
      const cut = url.text.search(/[?#]/);
      let query = "";
      try {
        query = new URL(url.text).search;
      } catch {
        // an address that does not parse keeps no query
      }
      url.text = (cut < 0 ? url.text : url.text.slice(0, cut)) + allowedQuery(supplyCall.pathname, query, supplyProvider.format === "anthropic" ? "anthropic" : "other");
    }
    if ("metered" in admitted) {
      metered = admitted.call;
      body = admitted.body;
    } else if (gatewayBody) body = gatewayBody;
  }
  // The client gone while the request was prepared: nothing is sent, and a
  // model call already admitted is closed free (Codex).
  if (res.destroyed || (res as unknown as { closed?: boolean }).closed || req.socket.destroyed) {
    clearTimeout(idle);
    if (metered) await metered.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
    return;
  }
  // What this exchange moves upstream, for the step's traffic receipt
  // (traffic-exchanges.ts). Exempt: foldrun's model calls (C3 — the
  // platform's key only; a customer's own key is traffic), and browsing (C4:
  // the lease's browse service, and a held vendor browser's own vendor).
  const leg: Leg = browse || supplyUsed.length > 0 || (lease.grant.vendorDoor && vendorForHost(host)) ? "exempt" : "billable";
  const exchange = exchangeMeter(lease, leg);
  const wire = exchange ? { rx: (n: number) => exchange.add(n, 0), tx: (n: number) => exchange.add(0, n) } : undefined;
  if (exchange) {
    exchange.begin();
    // The response's close is every way this exchange ends.
    res.once("close", () => exchange.end());
  }
  let upstream: Response;
  try {
    // Never inward: the worker can reach what a sandbox cannot, and a host
    // the tenant granted a secret to is still a host the tenant chose.
    upstream = await fetchPublic(url.text, {
      method,
      headers,
      ...(body !== undefined ? { body, duplex: "half" } : {}),
      redirect: "manual",
      signal: abort.signal,
      // A step's own traffic — a page, a download — streamed straight back to
      // the sandbox, never held here, so no read limit on the platform's side.
    } as RequestInit, { ...(clientCert ? { clientCert } : {}), maxBytes: Infinity, bound: boundUsed.length > 0, ...(wire ? { count: wire } : {}) });
    if (bound.dpop) {
      noteDpopNonce(url.text, upstream, bound.dpop.key);
      // The resource wants its nonce in the proof (RFC 9449 §9): once more, at
      // once — only for a request with no body, which can be sent again.
      if (body === undefined && wantsDpopNonce(upstream)) {
        await upstream.body?.cancel().catch(() => {});
        headers.DPoP = dpopProof(bound.dpop.key, { htm: method, htu: url.text, ath: dpopAth(bound.dpop.token), nonce: dpopNonceFor(url.text, bound.dpop.key)! });
        upstream = await fetchPublic(url.text, { method, headers, redirect: "manual", signal: abort.signal } as RequestInit, { ...(clientCert ? { clientCert } : {}), maxBytes: Infinity, bound: boundUsed.length > 0, ...(wire ? { count: wire } : {}) });
        noteDpopNonce(url.text, upstream, bound.dpop.key);
      }
    }
  } catch (err) {
    // No reply came (never connected, a timeout, a reset after sending, the
    // sandbox hung up while it waited): a failed call is free (owner rule;
    // FOL-589, as the API door does). The step was sent nothing of it.
    if (metered) await metered.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
    const inward = err instanceof PrivateAddressError || (err as { cause?: unknown })?.cause instanceof PrivateAddressError;
    if (inward) {
      const message = (err instanceof PrivateAddressError ? err : ((err as { cause: PrivateAddressError }).cause)).message;
      await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} refused — ${message}` });
      return deny(403, `egress: ${message}`);
    }
    // undici says "fetch failed" and puts the reason in `cause` (a refused
    // connection, a TLS alert, a bad client key): the trace names it.
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    const why = cause ? [cause.code, cause.message].filter(Boolean).join(" ") : "";
    const message = `${err instanceof Error ? err.message : String(err)}${why ? ` (${why})` : ""}`;
    await store().append(lease.key, { kind: "line", text: `egress: ${method} ${host} → unreachable: ${message}` });
    return deny(502, `egress: could not reach ${host}: ${message}`);
  }

  // A provider that refused the call (not 2xx) billed nothing: closed at
  // once, before anything below that could fail leaves it open at its
  // estimate. finish() is once-only, so the stream's own close is a no-op.
  if (metered && (upstream.status < 200 || upstream.status >= 300)) {
    await metered.finish(upstream.status, true).catch((e) => opsError("gateway.close_failed", e));
  }
  quiet();
  const outHeaders: Record<string, string | string[]> = {};
  upstream.headers.forEach((v, k) => {
    if (!HOP_BY_HOP.has(k.toLowerCase()) && k.toLowerCase() !== "content-encoding") outHeaders[k] = v;
  });
  // Headers.forEach joins repeated headers with ", " — which for cookies
  // (whose Expires has a comma of its own) is one broken cookie. Each
  // Set-Cookie goes back on its own line.
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length) outHeaders["set-cookie"] = cookies;
  res.writeHead(upstream.status, outHeaders);
  const path = (() => {
    try {
      return new URL(parsed.target).pathname;
    } catch {
      return "";
    }
  })();
  await store().append(lease.key, { kind: "call", key: `${method} ${host}${path} → ${upstream.status}`, ms: Date.now() - started, secrets: [...used] });
  // A refusal, said in words while the evidence still exists. The proxy is
  // the only party that ever sees this response's headers — the pod gets a
  // status and a sentence written by the SDK, and the hour this cost once
  // was spent guessing between a dead key and a spent window. Nothing but
  // core's allow-list is read, and no clause about a second supply is added
  // here: the proxy sees a response, not a flow, and the runner appends
  // that part when it finalises the step (including "no second supply is
  // configured", which is now the ordinary state).
  if (isRefusalStatus(upstream.status)) {
    await store().append(lease.key, {
      kind: "line",
      text: refusalLine({
        status: upstream.status,
        headers: captureRefusalHeaders(upstream.headers),
        // The grant carries the step's zone; a lease from a runner that
        // does not send one yet reads in UTC rather than failing.
        timezone: lease.grant.timezone || "UTC",
        provider: host,
      }),
    });
  }
  // The proxy is the one place that knows both which credential was used and
  // what the far end said about it. Recording it here means credential health
  // costs nothing and instruments nothing: it is a fact already in hand.
  for (const name of used) {
    const key = lease.grant.healthKeys?.[name];
    // No key means the runner did not know which vault entry this was
    // (an older lease, a materialised value). Better unrecorded than
    // recorded against the wrong credential.
    if (key) noteSecretUse(lease.tenant, key, { host, status: upstream.status });
  }
  metered?.start(upstream.headers.get("content-type"));
  if (!upstream.body) {
    await metered?.finish(upstream.status, true);
    if (override?.onAnswer) await override.onAnswer(upstream.status, Buffer.alloc(0)).catch(() => {});
    res.end();
    return;
  }
  if (override?.onAnswer) {
    // A vendor's answer to a session start: whole, recorded, then sent —
    // so the session is known before the sandbox can connect to it.
    const all: Buffer[] = [];
    let size = 0;
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > 1024 * 1024) break;
      all.push(Buffer.from(chunk));
    }
    clearTimeout(idle);
    const body = Buffer.concat(all);
    await override.onAnswer(upstream.status, body).catch(() => {});
    res.end(body);
    return;
  }
  const reader = upstream.body.getReader();
  let complete = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      quiet();
      metered?.feed(value);
      if (res.write(value)) continue;
      // The sandbox reads slower than upstream sends: read no more until it
      // catches up, so a download streams through and is never held here.
      // Waiting on the sandbox is not upstream going quiet, so the idle
      // clock stops until it drains.
      clearTimeout(idle);
      await drained(res);
      if (res.destroyed) break;
      quiet();
    }
  } finally {
    clearTimeout(idle);
    // A metered call is closed whatever happened: read to its end, its usage;
    // cut short, what it used so far (Anthropic's stream), else its estimate. Before the reader is cancelled or the reply
    // ended, so a failure there cannot skip it.
    if (metered) {
      const outcome = await metered.finish(upstream.status, complete).catch((e) => {
        opsError("gateway.close_failed", e);
        return null;
      });
      if (outcome) {
        await store()
          .append(lease.key, { kind: "line", text: `foldrun's models: ${metered.provider} ${metered.model} — $${outcome.costUsd.toFixed(6)}${outcome.estimated ? " (estimated: no usage came back)" : ""}` })
          .catch(() => {});
      }
    }
    // Hung up on: free upstream. An upstream that failed meanwhile still
    // rejects here, as its read would have.
    if (res.destroyed) await reader.cancel();
    else res.end();
  }
}


/**
 * A run's call at foldrun's door (one door, 23 Nov 2026): served by the API
 * door's own code (serveModelCall), in-process, with a caller made from the
 * lease alone — never from anything the sandbox sent:
 * - foldrun's models (no `via`): the account's call, admitted, held and
 *   metered as the run's own, the provider by the model's name;
 * - "login": an older lease routed to the Claude login pool, metered from
 *   credits like other cloud model calls;
 * - "operator", the operator's own credential: only for an account the
 *   platform lets use it, asked again here (the marker grants nothing); not
 *   metered — the step's own tokens are billed (store.ts supplyBillsTokens).
 * The account's runs together share one rate and one open-call limit.
 */
async function forwardToDoor(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  lease: Lease,
  target: string,
  name: string,
  provider: SupplyProviderName,
  via: "login" | "operator" | null,
  started: number,
  refuse: (status: number, message: string) => Promise<void>,
  metered = false,
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return refuse(400, "not a URL");
  }
  const known = (method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/v1/messages/count_tokens")) || (method === "GET" && url.pathname === "/v1/models");
  if (!known) return refuse(403, `foldrun's models serve POST /v1/messages, POST /v1/messages/count_tokens and GET /v1/models only — not ${method} ${url.pathname}`);
  if (via === "operator" && !platformKeyAllowedFor(lease.tenant, edition() === "hosted")) {
    return refuse(403, "this organization may not use the operator's model credential");
  }
  const customer = lease.grant.customer ?? null;
  if (customer) {
    let blocked: boolean;
    try {
      blocked = await isBlocked(lease.tenant, customer);
    } catch {
      return refuse(503, `the block list for customer ${customer} could not be read — try again in a moment`);
    }
    if (blocked) return refuse(403, `customer ${customer} is blocked by this organization`);
  }
  // One caller per account: every run of it prefers the same login (the
  // pool's rendezvous pick), so the prompt cache a run writes is there for
  // the next. A plan account is counted under acct:<tenant> whatever this is.
  const who: GatewayWho = { tenant: lease.tenant, fileAccess: leaseFileAccess(lease), keyId: `runs:${lease.tenant}`, grant: { capUsd: null, dailyUsd: null, credential: via === "login" ? "login" : "account" } };
  // Metered as the run's own call (its row carries the run), or the job's.
  const meterAs: CallWho = leaseMeterAs(lease, customer, via);
  // The same load limits as a gateway key, for the account's runs together
  // (Codex review): the pool reads usage before a call and records it after,
  // so many calls at once could all pass one allowance check. A 429 here is
  // a real "wait": the runtime retries it.
  const rate = await rateLimit(`gw:${who.keyId}`, gatewayLimits().rpm, 60);
  if (!rate.allowed) {
    res.writeHead(429, { "content-type": "application/json", "retry-after": String(rate.retryAfter) });
    return void res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: `this organization's runs send ${gatewayLimits().rpm} model calls a minute at most — slowing down` } }));
  }
  const slot = await takeSlot(who.keyId, gatewayLimits().concurrency);
  if (!slot.ok) {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
    return void res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: `this organization's runs have ${gatewayLimits().concurrency} model calls open at once already — waiting for one to finish` } }));
  }
  const paid = new Set<string>();
  try {
    // The lease's own decision goes with the call: its provider (a model of
    // another is refused), its credential (never re-decided at the door),
    // and whether it is a test.
    await serveModelCall(req, res, who, { paidBy: (payer) => paid.add(payer), method, pathname: url.pathname, search: url.search, customer, isGone: () => res.destroyed || req.aborted, meterAs, fromLease: { provider, test: lease.test === true, secondModel: null, ...(lease.grant.runAllow ? { runHeld: true } : {}) }, ...(via === "login" ? { poolOnly: true } : {}), ...(via === "operator" ? { operatorRun: true, operatorMetered: metered, ...(lease.delegates?.length ? { waitsOnOthers: true } : {}) } : {}) });
  } finally {
    await slot.release();
  }
  const label = via === "login" && !walletBedrockEnabled() ? "Claude login pool" : via === "operator" ? "the operator's credential" : "foldrun's models";
  await store()
    .append(lease.key, { kind: "call", key: `${method} ${url.host}${url.pathname} → ${loggedStatus(res)} (${[label, ...paid].join(", ")})`, ms: Date.now() - started, secrets: [name] })
    .catch(() => {});
}

/** Is this an HTTP/1.1 WebSocket opening handshake (RFC 6455 §4.1)? */
export function isWebSocketUpgrade(req: Pick<http.IncomingMessage, "method" | "headers">): boolean {
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  return req.method === "GET" && upgrade.split(",").some((p) => p.trim() === "websocket");
}

/** An HTTP answer written straight to a socket that is no longer an HTTP
 *  server's (a CONNECT, an upgrade), then closed. */
function answerSocket(socket: net.Socket, status: number, message: string, extra = ""): void {
  const body = JSON.stringify({ error: { type: "egress", message } });
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? "Error"}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n` +
      `${extra}connection: close\r\n\r\n${body}`,
  );
}

/** A Headers of what Node parsed, for the refusal reader. */
function headersOf(h: http.IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) out.append(k, String(x));
  }
  return out;
}

/**
 * A WebSocket opened inside an intercepted connection to a bound site
 * (FOL-128): `wss://` to a host a secret is granted to. Its upgrade request
 * is filled like any request — prepareRequest: the same placeholders in the
 * URL, headers and Basic auth, the same refusal of a secret in the
 * authority — with the same client certificate and sender-constraint rules
 * as forward(), sent to the site over TLS on a public address. Once the
 * site answers 101 the frames are piped both ways, unread, as a tunnel's
 * bytes are, until either side closes or the lease ends (the intercepted
 * connection is tracked under it). Anything but a 101 is passed back as
 * the answer and the connection closed.
 *
 * Refused: a request filling one of the platform's model keys (a gateway
 * call is metered per request, and a WebSocket has none), and, on a test
 * run, a host test mode does not hold read-safe — the frames go both ways
 * and are not read, so a write they carry could not be refused.
 */
/** forwardUpgrade(), known to the lease's release while it prepares. */
export async function forwardUpgrade(...args: Parameters<typeof upgradeExchange>): Promise<void> {
  const done = exchangePending(args[3].token);
  try {
    return await upgradeExchange(...args);
  } finally {
    done();
  }
}

async function upgradeExchange(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  lease: Lease,
  target: string,
  host: string,
  started: number,
  /** The upgrade came from the lease's browse service (C4). */
  browse = false,
): Promise<void> {
  const refuse = async (status: number, message: string) => {
    await store().append(lease.key, { kind: "line", text: `egress: WebSocket ${host} — refused: ${message}` }).catch(() => {});
    answerSocket(socket, status, `egress: ${message}`);
  };
  // FOL-695: every WebSocket of a held run, through either door.
  const runRefused = runHostsRefusal(lease.grant, host);
  if (runRefused) return refuse(403, runRefused.replace(/^egress: /, ""));
  // network.before on the model supply's host, deferred at its door: a
  // WebSocket is never a supply call, so its site is asked here, through
  // either door, before anything is prepared (Codex r2, 13 Dec 2026).
  if (supplyHost(lease.grant, host)) {
    const net = await networkHookVerdict(lease, host, forwardPort(target.replace(/^ws/i, "http")), { request: true });
    if (!net.ok) return answerSocket(socket, 403, net.message);
  }
  const prepared = await prepareRequest(req, lease, target, host);
  if ("status" in prepared) return answerSocket(socket, prepared.status, prepared.message);
  const { raw, live, url, headers, used } = prepared;
  if ([...used].some((n) => lease.grant.secrets[n]?.supply)) return refuse(403, "the platform's model keys are not sent over a WebSocket");
  let u: URL;
  try {
    u = new URL(url.text);
  } catch {
    return refuse(400, "not a URL");
  }
  // What the trace names: the path as the sandbox sent it — placeholders,
  // never the values filled into it.
  const shown = (() => {
    try {
      return new URL(target).pathname;
    } catch {
      return "";
    }
  })();
  if (lease.test && !isReadSafeHost(host)) {
    const effect: TestEffect = { kind: "refused", host, method: "GET", path: shown, summary: "a WebSocket — its frames go both ways and are not read" };
    await store().append(lease.key, { kind: "effect", text: `test: WebSocket ${host}${shown} refused — a test run may not open a WebSocket to a site it could write to`, effect }).catch(() => {});
    return answerSocket(socket, 403, `test: a WebSocket to ${host} is refused in a test run — its frames are not read, so a write could not be held back`);
  }
  // The certificate and sender-constraint rules of forward().
  const picked = clientCertFor(lease.grant, lease.tenant, host);
  if ("error" in picked) return answerSocket(socket, 409, `egress: ${picked.error}`);
  const authKey = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
  const bound = senderConstraint([...used], raw, live, authKey ? headers[authKey] : undefined);
  if (bound.conflict) return answerSocket(socket, 409, `egress: ${bound.conflict}`);
  if (picked.cert && bound.cert && picked.cert.cert !== bound.cert.cert) {
    return answerSocket(socket, 409, `egress: ${picked.name} and ${bound.certName} name different client certificates for ${host} — the token is bound to ${bound.certName}'s`);
  }
  const clientCert = picked.cert ?? bound.cert;
  if (bound.dpop && authKey) headers[authKey] = headers[authKey]!.replace(/^Bearer(\s)/i, "DPoP$1");
  // The proxy's proof is the only one: any DPoP header the sandbox sent goes.
  if (bound.dpop) for (const k of Object.keys(headers)) if (k.toLowerCase() === "dpop") delete headers[k];
  if (picked.cert) used.add(picked.name!);
  // The same bound check as forward(), once the certificate is chosen.
  const wsBound = [...used, ...(bound.certName ? [bound.certName] : [])].filter((n) => lease.grant.secrets[n]?.https);
  const wsHeld = boundSecretRefusal(url.text, wsBound);
  if (wsHeld) {
    await store().append(lease.key, { kind: "line", text: `egress: WebSocket ${host} refused — ${wsHeld}` }).catch(() => {});
    return answerSocket(socket, 403, `egress: ${wsHeld}`);
  }
  const wsSecretHooks = await secretHookVerdict(lease, [...used, ...(bound.certName ? [bound.certName] : [])], host, "GET", target);
  if (!wsSecretHooks.ok) return answerSocket(socket, 403, wsSecretHooks.message);

  // What the upgrade moves upstream, for the step's traffic receipt: each
  // attempt's own connection (upgradePublic pools nothing), its handshake,
  // an answer that refused it, and every frame after a 101 — the HTTP bytes
  // above TLS, as forward() counts them. Browsing is exempt (C4).
  // The client gone while the handshake was prepared — closed, or a clean
  // FIN that leaves it half-open: nothing is opened, nothing metered (Codex).
  if (socket.destroyed || (socket as unknown as { _readableState?: { ended?: boolean } })._readableState?.ended === true) {
    socket.destroy();
    return;
  }
  const exchange = exchangeMeter(lease, browse || (lease.grant.vendorDoor && vendorForHost(host)) ? "exempt" : "billable");
  if (exchange) {
    exchange.begin();
    socket.once("close", () => exchange.end());
  }
  // The handshake and an answer that refused it count by the normalised
  // rules forward() uses (traffic-exchanges.ts): the request head as sent,
  // once the site answers; the status line by its code; the answer's body
  // as it came. Only the frames after a 101 count from the socket.
  const handshakeBytes = (sent: http.OutgoingHttpHeaders) => headBytes(`GET ${u.pathname}${u.search} HTTP/1.1`, sent);
  const answerHead = (status: number, rawHeaders: string[]) => headBytes(statusLine(status), rawHeaders);
  /** Frames after a 101, from the upgraded socket's own counters. */
  const meterFrames = (s: net.Socket, upHead: Buffer): (() => void) => {
    if (!exchange) return () => undefined;
    // From here: what the socket moved before (the handshake) is counted
    // already; the bytes that came with the 101 are the first frames.
    let last = { rx: s.bytesRead - upHead.length, tx: s.bytesWritten - s.writableLength };
    // Sent: what left, not what waits in the buffer; sampled only while the
    // socket lives (a destroyed one reads its buffer as empty). Received
    // stays true after the close.
    const sample = () => {
      const rx = s.bytesRead;
      const tx = s.destroyed ? last.tx : Math.max(last.tx, s.bytesWritten - s.writableLength);
      exchange.add(Math.max(0, rx - last.rx), Math.max(0, tx - last.tx));
      last = { rx: Math.max(rx, last.rx), tx: Math.max(tx, last.tx) };
    };
    const clock = setInterval(sample, 5_000);
    clock.unref?.();
    s.on("data", sample);
    s.on("drain", sample);
    s.once("end", sample);
    s.once("finish", sample);
    s.once("close", () => {
      clearInterval(clock);
      sample();
    });
    return sample;
  };
  const record = async (status: number) => {
    await store().append(lease.key, { kind: "call", key: `GET ${host}${shown} → ${status}${status === 101 ? " (WebSocket)" : ""}`, ms: Date.now() - started, secrets: [...used] }).catch(() => {});
    for (const name of used) {
      const key = lease.grant.healthKeys?.[name];
      if (key) noteSecretUse(lease.tenant, key, { host, status });
    }
  };
  // Sent once, and once more when a DPoP resource asks for its nonce
  // (RFC 9449 §9) — a handshake has no body, so it can be: the sandbox
  // cannot make the new proof, the key is here.
  const send = (attempt: number): void => {
    if (bound.dpop) {
      const nonce = dpopNonceFor(url.text, bound.dpop.key);
      // RFC 9449: a proof for the handshake's GET at its https:// URI.
      headers.DPoP = dpopProof(bound.dpop.key, { htm: "GET", htu: url.text, ath: dpopAth(bound.dpop.token), ...(nonce ? { nonce } : {}) });
    }
    // Never inward, as fetchPublic (upgradePublic, ssrf.ts): a name refused
    // outright, an IP literal checked, every address a name resolves to
    // checked at connect time.
    let out: http.ClientRequest;
    try {
      out = upgradePublic(url.text, {
        headers: { ...headers, host: u.host, connection: "Upgrade", upgrade: String(req.headers.upgrade) },
        ...(clientCert ? { clientCert } : {}),
        bound: wsBound.length > 0,
      });
    } catch (err) {
      void refuse(err instanceof PrivateAddressError ? 403 : 400, err instanceof Error ? err.message : String(err));
      return;
    }
    const sentHeaders = out.getHeaders();
    let settled = false;
    // An attempt given up for a retry: what it does as it closes is not the
    // client's business.
    let retired = false;
    // Upstream must keep answering until the handshake is over (and while a
    // refusal's body streams back); the frames after a 101 may be quiet for
    // as long as the step lives — the lease's end closes them.
    let idle: NodeJS.Timeout | undefined;
    const quiet = () => {
      clearTimeout(idle);
      idle = setTimeout(() => out.destroy(new Error(`no reply from ${host} for ${Math.round(upstreamIdleMs() / 1000)}s`)), upstreamIdleMs());
      idle.unref();
    };
    quiet();
    // The client gone (or the lease over, which closes it): upstream goes
    // too. An end counts — the intercepted socket is half-open, so a client
    // that hangs up is an end here, and a close only once this side ends.
    const clientGone = () => out.destroy();
    socket.once("end", clientGone);
    socket.once("close", clientGone);
    const unwatch = () => {
      socket.off("end", clientGone);
      socket.off("close", clientGone);
    };
    const settle = () => {
      settled = true;
      clearTimeout(idle);
      unwatch();
    };
    out.on("upgrade", (res, upstream, upHead) => {
      settle();
      if (socket.destroyed) return void upstream.destroy();
      const lines = [`HTTP/1.1 101 ${res.statusMessage || "Switching Protocols"}`];
      for (let k = 0; k + 1 < res.rawHeaders.length; k += 2) lines.push(`${res.rawHeaders[k]}: ${res.rawHeaders[k + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upHead.length) socket.write(upHead);
      exchange?.add(answerHead(101, res.rawHeaders), handshakeBytes(sentHeaders));
      const sample = meterFrames(upstream, upHead);
      if (head.length) upstream.write(head);
      // What the client sends is written upstream by the pipe after its data
      // event: sampled on the next turn, so a frame sent just before a reset
      // counts while the socket still lives. Listened to only now, with the
      // pipe attached: earlier it would put the client socket in flowing
      // mode and lose bytes before the 101 (Codex).
      if (exchange) {
        setImmediate(sample);
        const onClient = () => setImmediate(sample);
        socket.on("data", onClient);
        upstream.once("close", () => socket.off("data", onClient));
      }
      upstream.on("error", () => socket.destroy());
      socket.on("close", () => upstream.destroy());
      upstream.on("close", () => socket.destroy());
      upstream.pipe(socket);
      socket.pipe(upstream);
      void record(101);
    });
    out.on("response", (res) => {
      const status = res.statusCode ?? 502;
      // An answer that is not a 101: counted as forward() counts one.
      exchange?.add(answerHead(status, res.rawHeaders), handshakeBytes(sentHeaders));
      res.on("data", (d: Buffer) => exchange?.add(d.length, 0));
      if (bound.dpop) {
        const seen = headersOf(res.headers);
        noteDpopNonce(url.text, { headers: seen }, bound.dpop.key);
        if (attempt === 0 && wantsDpopNonce({ status, headers: seen })) {
          // This answer is spent: its connection closes now, whatever its
          // body was going to do, and the next attempt has its own watch.
          settle();
          retired = true;
          res.destroy();
          out.destroy();
          return send(1);
        }
      }
      // The site said no (or anything but 101): its answer goes back as it
      // is, and the connection ends with it. The idle clock and the client
      // watch stay on until the body is through.
      settled = true;
      const lines = [`HTTP/1.1 ${status} ${res.statusMessage || http.STATUS_CODES[status] || ""}`.trimEnd()];
      for (let k = 0; k + 1 < res.rawHeaders.length; k += 2) {
        if (HOP_BY_HOP.has(res.rawHeaders[k]!.toLowerCase())) continue;
        lines.push(`${res.rawHeaders[k]}: ${res.rawHeaders[k + 1]}`);
      }
      lines.push("connection: close");
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      res.on("data", quiet);
      res.on("error", () => socket.destroy());
      res.on("close", () => {
        clearTimeout(idle);
        unwatch();
      });
      res.pipe(socket);
      void record(status);
      if (isRefusalStatus(status)) {
        const text = refusalLine({ status, headers: captureRefusalHeaders(headersOf(res.headers)), timezone: lease.grant.timezone || "UTC", provider: host });
        void store().append(lease.key, { kind: "line", text }).catch(() => {});
      }
    });
    out.on("error", (err) => {
      if (retired) return;
      const was = settled;
      settle();
      if (was || socket.destroyed) return void socket.destroy();
      const inward = err instanceof PrivateAddressError || (err as { cause?: unknown }).cause instanceof PrivateAddressError;
      void (async () => {
        await store().append(lease.key, { kind: "line", text: `egress: WebSocket ${host} ${inward ? "refused" : "unreachable"} — ${err.message}` }).catch(() => {});
        answerSocket(socket, inward ? 403 : 502, `egress: ${inward ? "" : "could not reach "}${host} — ${err.message}`);
      })();
    });
    out.end();
  };
  send(0);
}

// ------------------------------------------------------------ forward door
//
// The pod's programs reach the world through here: HTTPS_PROXY and
// HTTP_PROXY name this server with the step's lease token as the proxy
// password (`http://foldrun:<token>@egress:8090`). Three things happen per
// connection, in order:
//
//   1. the lease is looked up from Proxy-Authorization — no lease, no door
//   2. the site is held to the step's `network:` list (network.ts): open
//      reaches any public host, trusted and none their lists, and a host a
//      secret is granted to is always allowed. Off the list is a 403 — or,
//      on an install that only reports (FOLDRUN_NETWORK_ENFORCE unset),
//      allowed and named in the trace once per site
//   3. a host a secret is granted to is INTERCEPTED: TLS ends here with a
//      leaf the egress CA signs (egress-ca.ts; the sandbox trusts it), and
//      each request inside goes through forward() exactly as an /e/ request
//      does — placeholders filled for that host, the test policy applied.
//      Every other host is a TUNNEL: bytes both ways, never read.
//
// Private addresses are refused whatever the list says (ssrf.ts): the
// worker can reach what a sandbox must not.

// The browse service's own proxy login (traffic plan C4: browsing is inside
// the browse price, on every leg). The proxy's /browse door hands the
// step's browse service a user name signed for the lease, beside the lease
// token it already holds; the browser it starts sends that name to the
// forward door, and its bytes are counted as exempt. The step never sees
// the name (the door's answer does not carry it), and without the proxy's
// key it cannot make one: a name that does not verify is simply the step's
// own traffic. The key is derived from the egress CA key, which every proxy
// holds and no sandbox does.
const BROWSE_USER_INFO = "foldrun browse proxy user v1";
let browseKeyMemo: { prk: Buffer; key: Buffer } | null = null;
function browseUserKey(): Buffer | null {
  try {
    const prk = egressCaPrk();
    if (!browseKeyMemo || !browseKeyMemo.prk.equals(prk)) browseKeyMemo = { prk, key: hkdfExpand(prk, BROWSE_USER_INFO, 32) };
    return browseKeyMemo.key;
  } catch {
    return null;
  }
}

/** The proxy user name the browse service's browser sends for a lease;
 *  null when this proxy has no key to sign with. */
export function browseProxyUser(token: string): string | null {
  const key = browseUserKey();
  if (!key) return null;
  return `browse.${crypto.createHmac("sha256", key).update(`browse\0${token}`).digest("base64url")}`;
}

/** The signed forward credential's password, `<token>.<signature>`: a
 *  proxy older than C4 refuses it (its token rule has no dot), so a
 *  mixed-version rollout can never count the service's pages as the
 *  step's (Codex). The signature is browseProxyUser's, without its prefix. */
const SIGNED_PASSWORD = /^([A-Za-z0-9_-]{16,})\.([A-Za-z0-9_-]{43})$/;

/** Did this Proxy-Authorization come from the lease's browse service? */
export function isBrowseCredential(header: string | string[] | undefined, token: string): boolean {
  const v = Array.isArray(header) ? header[0] : header;
  const m = v?.match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return false;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const i = decoded.indexOf(":");
  const signed = i >= 0 ? decoded.slice(i + 1).match(SIGNED_PASSWORD) : null;
  if (!signed || signed[1] !== token) return false;
  const want = browseProxyUser(token);
  if (!want) return false;
  const got = Buffer.from(signed[2]);
  const exp = Buffer.from(want.slice("browse.".length));
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

/** The lease token a forward-door request carries: the password of
 *  Proxy-Authorization's Basic credential. */
export function proxyToken(header: string | string[] | undefined): string | null {
  const v = Array.isArray(header) ? header[0] : header;
  const m = v?.match(/^Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return null;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const i = decoded.indexOf(":");
  const token = i >= 0 ? decoded.slice(i + 1) : decoded;
  // The browse service's signed form carries the token before its dot, and
  // counts only with a signature this proxy can check: a replica that cannot
  // (no key, another key mid-rotation) refuses it, never takes it as the
  // step's own billable traffic (Codex).
  const signed = token.match(SIGNED_PASSWORD);
  if (signed) return isBrowseCredential(Array.isArray(header) ? header[0] : header, signed[1]) ? signed[1] : null;
  return /^[A-Za-z0-9_-]{16,}$/.test(token) ? token : null;
}

/** `host:port` of a CONNECT, the brackets of an IPv6 literal dropped. */
export function connectTarget(raw: string | undefined): { host: string; port: number } | null {
  const m = (raw ?? "").match(/^\[?([^\]\s]+?)\]?:(\d{1,5})$/);
  if (!m) return null;
  const port = Number(m[2]);
  if (!(port > 0 && port < 65536)) return null;
  const host = m[1].toLowerCase();
  // A colon belongs to an IPv6 address only: `listed.example:80:443` is no
  // host (normalHost would read it as `listed.example` and a held run's list
  // would take it, while the connect looks up the whole string).
  if (host.includes(":") && !net.isIPv6(host)) return null;
  return { host, port };
}

/** Sites already named in a lease's trace as "would be refused", so a
 *  report-only install says each once, not once per request. */
const reported = new Map<string, Set<string>>();

/**
 * May this lease reach `host` through the forward door? `refuse` carries
 * the sentence for the client and the trace.
 */
export async function siteVerdict(lease: Lease, host: string, port?: number): Promise<{ ok: true } | { ok: false; message: string }> {
  // A grant from a runner that predates network: has no list; the door is
  // then as narrow as the secrets — never wider than what the step declared.
  const policy = lease.grant.network ?? { level: "none" as const, hosts: [] };
  // A browse job (FOL-313): the web on 80 and 443 only, and its blocked
  // sites refused on every connection — whatever enforce says (Codex).
  if (lease.grant.purpose === "browse-job") {
    if (port !== undefined && port !== 80 && port !== 443) {
      const message = `egress: a browser call reaches ports 80 and 443 only (${host}:${port} refused)`;
      await store().append(lease.key, { kind: "line", text: message });
      return { ok: false, message };
    }
  }
  // FOL-695: the run's own hosts, before anything that could let it out — a
  // secret's hosts and the step's list alike. The model supply's host passes
  // here only to reach forward(), which sends nothing there but the call.
  const runRefused = runHostsRefusal(lease.grant, host);
  if (runRefused && !supplyHost(lease.grant, host)) {
    await store().append(lease.key, { kind: "line", text: runRefused });
    return { ok: false, message: runRefused };
  }
  if (policy.deny?.some((d) => siteCovers(d, host))) {
    const message = `egress: ${host} is blocked for this call. Refused.`;
    await store().append(lease.key, { kind: "line", text: message });
    return { ok: false, message };
  }
  if (grantedHost(lease.grant, host) || networkAllows(policy, host)) return networkHookVerdict(lease, host, port);
  const message = refusalText(policy, host);
  // FOL-695 (Codex r1): a run held to its hosts is the intersection with the
  // step's network:, so that list refuses too — never report-only for it.
  if (lease.grant.enforce || lease.grant.runAllow) {
    await store().append(lease.key, { kind: "line", text: `${message} Refused.` });
    return { ok: false, message };
  }
  const seen = reported.get(lease.token) ?? new Set<string>();
  if (!seen.has(host)) {
    seen.add(host);
    reported.set(lease.token, seen);
    await store().append(lease.key, { kind: "line", text: `network: ${host} would be refused (network: ${policy.level}) — allowed, because nothing here asks to refuse yet. Add it to the agent's network: list to keep it reachable; network_enforce: true in AGENTS.md refuses it.` });
  }
  return networkHookVerdict(lease, host, port);
}

// ---- secret.before / network.before (platform-hooks.ts)
//
// The project's own code, carried on the lease by the runner (grant.hooks)
// and asked here in core's engine (QuickJS in a worker thread: no
// filesystem, network, process or secrets; 1 to 3 s). Asked ONCE per lease
// (one agent's attempt) per question, never per request, so a step making a
// thousand calls to one API pays for one hook run (~10 ms) and the engine's
// per-account cap is not a queue every request waits in:
//
//   network.before   once per site (host) this lease first reaches, on any
//                    door that checks a site (the forward door, CONNECT, an
//                    intercepted request). The platform's own model supply
//                    host is not asked: it is not the agent's site.
//   secret.before    once per (secret, site, method): handed the secret's
//                    name, the site, the method and the first such request's
//                    path (no query) — never the value. Its answer holds for
//                    every later request with that secret, site and method
//                    on this lease. foldrun's own model keys are not asked.
//
// A refusal or a hook that fails (fail closed, as every gate) refuses the
// request with the hook's words, and the answer is kept: the same question
// on the same lease is refused again without asking. Each answer is a line
// on the agent's trail with its hook record. Answers live in this replica's
// memory: another replica asks once more for itself.

/** A lease's hooks as the runner wrote them: code and a context, or a problem. */
function leaseHooksOk(h: unknown): h is LeaseHooks {
  if (!h || typeof h !== "object") return false;
  const x = h as Record<string, unknown>;
  const list = (l: unknown) => l === undefined || (Array.isArray(l) && l.every((d) => d && typeof d === "object" && typeof (d as Record<string, unknown>).name === "string" && typeof (d as Record<string, unknown>).code === "string" && typeof (d as Record<string, unknown>).timeoutSec === "number"));
  // A guarded lease carries a hook to ask or the reason it has none: the
  // runner sends no bundle when nothing applies, so one with neither is
  // incomplete, and opens nothing (Codex r2, 13 Dec 2026).
  const some = (l: unknown) => Array.isArray(l) && l.length > 0;
  const asks = some(x.secret) || some(x.network) || (typeof x.broken === "string" && x.broken.trim().length > 0);
  return !!x.context && typeof x.context === "object" && list(x.secret) && list(x.network) && (x.broken === undefined || typeof x.broken === "string") && asks;
}

/** Answers kept per lease token: question → the verdict (a promise, so two
 *  requests that race on the same first question ask once). */
const hookAnswers = new Map<string, { at: number; answers: Map<string, Promise<{ ok: true } | { ok: false; message: string }>> }>();
/** The most questions one lease keeps answers for; past it the oldest go (and would be asked again). */
const HOOK_ANSWERS_PER_LEASE = 512;
/** The most leases one replica keeps answers for, and how long it keeps a
 *  lease's after its last use: a replica that did not issue a lease never
 *  hears its release, and a worker that stopped never sends one (Codex, 13
 *  Dec 2026). Past either, the oldest go; a lease still in use asks again. */
const HOOK_ANSWER_LEASES = 4096;
const HOOK_ANSWER_IDLE_MS = 30 * 60 * 1000;

function forgetHookAnswers(token: string): void {
  hookAnswers.delete(token);
}

/** This lease's answers, kept fresh; stale and surplus leases' dropped. */
function answersOf(token: string, now = Date.now()): Map<string, Promise<{ ok: true } | { ok: false; message: string }>> {
  const had = hookAnswers.get(token);
  if (had && now - had.at <= HOOK_ANSWER_IDLE_MS) {
    // Most recently used last, so the first in the map is the oldest.
    hookAnswers.delete(token);
    hookAnswers.set(token, { at: now, answers: had.answers });
    return had.answers;
  }
  for (const [t, v] of hookAnswers) {
    if (hookAnswers.size < HOOK_ANSWER_LEASES && now - v.at <= HOOK_ANSWER_IDLE_MS) break;
    hookAnswers.delete(t);
  }
  const fresh = { at: now, answers: new Map<string, Promise<{ ok: true } | { ok: false; message: string }>>() };
  hookAnswers.set(token, fresh);
  return fresh.answers;
}

/** For tests: how many leases this replica keeps hook answers for, and a lease's answers as of `now`. */
export function hookAnswerLeases(): number {
  return hookAnswers.size;
}
export const hookAnswersAt = (token: string, now: number) => answersOf(token, now);

async function askLeaseHooks(
  lease: Lease,
  on: "secret.before" | "network.before",
  question: string,
  input: Record<string, unknown>,
  what: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const hooks = lease.grant.hooks;
  const defs = on === "secret.before" ? hooks?.secret : hooks?.network;
  if (!hooks || (!defs?.length && !hooks.broken)) return { ok: true };
  const mine = answersOf(lease.token);
  const had = mine.get(question);
  if (had) return had;
  if (mine.size >= HOOK_ANSWERS_PER_LEASE) mine.delete(mine.keys().next().value!);
  const asked = (async (): Promise<{ ok: true } | { ok: false; message: string }> => {
    if (hooks.broken) {
      const message = `egress: ${what} refused — the ${on} hooks could not be read (${hooks.broken})`;
      await store().append(lease.key, { kind: "line", text: message }).catch(() => {});
      return { ok: false, message };
    }
    const v = await runPlatformHooks(defs!, on, { ...hooks.context, ...input }, { key: lease.tenant, failClosed: true });
    for (const r of v.results) {
      const line = hookLine(r, on, what);
      if (line) await store().append(lease.key, line).catch(() => {});
    }
    if (v.allow) return { ok: true };
    const message = v.refuse?.failed
      ? `egress: ${what} refused — the ${on} hook ${v.refuse.hook} failed (${v.refuse.reason}), so it was not let through`
      : `egress: ${what} refused by hook ${v.refuse?.hook}: ${v.refuse?.reason ?? ""}`;
    return { ok: false, message };
  })();
  mine.set(question, asked);
  return asked;
}

/** The approval hooks' lines a person's answer or decision carried
 *  (operator-store.ts hookLines): onto the asking agent's trail, as the
 *  answer is handed over. Each a line with a hook record the runner checks. */
async function layQuestionHookLines(lease: Lease, q: { id: string; hookLines?: { text: string; hook: HookLineRecord }[] }): Promise<void> {
  if (!q.hookLines?.length) return;
  // Line by line, each laid once by whichever poll holds it, and left for
  // the next poll when its append fails (operator-store.ts hookLineStore).
  for (const [i, l] of q.hookLines.entries()) {
    if (typeof l?.text !== "string" || !l.hook || typeof l.hook !== "object") continue;
    if (!(await hookLineStore.claim(lease.tenant, lease.runId, q.id, i).catch(() => false))) continue;
    let laid = false;
    try {
      await store().append(lease.key, { kind: "line", text: l.text, hook: l.hook });
      laid = true;
    } catch {
      laid = false;
    }
    await hookLineStore.settle(lease.tenant, lease.runId, q.id, i, laid).catch(() => {});
  }
}

function hookLine(r: PlatformHookResult, on: string, what: string): CallLine | null {
  const rec = (did: string): HookLineRecord => ({ hook: r.hook, event: on, did, ...(r.text ? { reason: r.text.slice(0, 500) } : {}), ms: r.ms });
  if (r.did === "note") return { kind: "line", text: `hook ${r.hook} (${on}) on ${what}: ${r.text}`, hook: rec("note") };
  if (r.did === "refuse") return { kind: "line", text: `hook ${r.hook} refused ${what}: ${r.text}`, hook: rec("deny") };
  if (r.did === "error") return { kind: "line", text: `hook ${r.hook} failed on ${on} (${what}): ${r.text} — refused`, hook: rec("error") };
  return null;
}

/**
 * network.before, once per site and port per lease, after the step's own
 * rules let it through. The host of the platform's own model supply is
 * asked request by request instead (`request`): a call that proves to be a
 * supply call (forwardExchange) is not the agent's site and asks nothing,
 * and any other request to that host is asked as any site is (Codex, 13 Dec
 * 2026: the exemption is for the call, never for the host).
 */
export async function networkHookVerdict(lease: Lease, host: string, port?: number, opts: { request?: boolean } = {}): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!lease.grant.hooks) return { ok: true };
  if (!opts.request && supplyHost(lease.grant, host)) return { ok: true };
  const site = normalHost(host);
  const at = port ?? null;
  return askLeaseHooks(lease, "network.before", `net ${site}:${at ?? "-"}`, { host: site, port: at }, at === null ? site : `${site}:${at}`);
}

/** secret.before, once per (secret, site, method) per lease, for the
 *  customer's own secrets this request fills (never foldrun's model keys). */
export async function secretHookVerdict(lease: Lease, names: string[], host: string, method: string, target: string): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!lease.grant.hooks) return { ok: true };
  const site = normalHost(host);
  let pathOnly = "";
  try {
    pathOnly = new URL(target).pathname;
  } catch {
    pathOnly = "";
  }
  for (const name of [...new Set(names)].sort()) {
    if (lease.grant.secrets[name]?.supply) continue;
    const v = await askLeaseHooks(lease, "secret.before", `secret ${name} ${site} ${method.toUpperCase()}`, { secret: name, host: site, method: method.toUpperCase(), path: pathOnly.slice(0, 2_000) }, `${name} for ${method.toUpperCase()} ${site}`);
    if (!v.ok) return v;
  }
  return { ok: true };
}

async function leaseFor(header: string | string[] | undefined): Promise<{ lease: Lease } | { status: number; message: string }> {
  const token = proxyToken(header);
  if (!token) return { status: 407, message: "egress: the forward door needs the step's lease as the proxy password" };
  try {
    const lease = await openLease(token, "forward");
    return lease ? { lease } : { status: 407, message: "egress: no such lease — the step it belonged to is over" };
  } catch (err) {
    if (err instanceof LeaseStoreUnavailable) return { status: 503, message: err.message };
    throw err;
  }
}

/** `GET http://host/path` through HTTP_PROXY. */
/** The port of a plain-HTTP absolute URL (80 when none is written). */
function forwardPort(target: string): number | undefined {
  try {
    const u = new URL(target);
    return u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  } catch {
    return undefined;
  }
}

async function handleForwardHttp(req: http.IncomingMessage, res: http.ServerResponse, started: number): Promise<void> {
  const deny = denier(res);
  const got = await leaseFor(req.headers["proxy-authorization"]);
  if ("status" in got) {
    if (got.status === 407) res.setHeader("proxy-authenticate", 'Basic realm="foldrun"');
    return deny(got.status, got.message);
  }
  heldForRelease(got.lease.token, res);
  const target = req.url ?? "";
  const host = hostOf(target);
  if (!host) return deny(400, "egress: not an absolute http:// URL");
  const verdict = await siteVerdict(got.lease, host, forwardPort(target));
  if (!verdict.ok) return deny(403, verdict.message);
  // FOL-145: a vendor's API over plain HTTP would skip the session rules;
  // the vendors speak https (Codex review).
  if (got.lease.grant.vendorDoor && vendorForHost(host)) {
    await store().append(got.lease.key, { kind: "line", text: `egress: ${req.method} http://${host} refused — a vendor's API is https only, through the vendor rules` });
    return deny(403, "egress: a vendor's API is https only, through the vendor rules");
  }
  // A purpose lease's request ends at its expiry: this request's response
  // is destroyed (forward() cancels the upstream on its close). Scoped to
  // the request, not the socket, which keep-alive reuses for the next one.
  if (!requestDeadline(got.lease, res)) return deny(407, "egress: no such lease — the step it belonged to is over");
  return forward(req, res, got.lease, target, host, started, undefined, isBrowseCredential(req.headers["proxy-authorization"], got.lease.token));
}

/** The URL an intercepted request goes to: the tunnel's own host and port,
 *  and the request's path — origin-form only, so nothing the client writes
 *  (an absolute URL, `@other.host`, a backslash) changes where it goes. Null:
 *  refused. FOL-695 (Codex r1): the authority is checked after parsing. */
export function interceptedTarget(t: { host: string; port: number }, raw: string | undefined): string | null {
  const p = raw ?? "/";
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\")) return null;
  const bare = t.host.replace(/^\[|\]$/g, "");
  const target = `https://${bare.includes(":") ? `[${bare}]` : bare}${t.port === 443 ? "" : `:${t.port}`}${p}`;
  try {
    const u = new URL(target);
    // An IPv6 literal compared in the URL parser's own spelling (Codex):
    // 2001:0db8::1 and ::ffff:192.0.2.1 are the hosts they name.
    const want = bare.includes(":") ? new URL(`https://[${bare}]/`).hostname : bare;
    if (u.hostname.replace(/^\[|\]$/g, "").toLowerCase() !== want.replace(/^\[|\]$/g, "").toLowerCase() || u.username || u.password) return null;
    if ((u.port ? Number(u.port) : 443) !== t.port) return null;
  } catch {
    return null;
  }
  return target;
}

/** The socket property an intercepted connection carries its lease on. */
const TUNNEL = Symbol("foldrun.tunnel");
type Tunneled = { token: string; host: string; port: number; browse?: boolean };

/** Requests inside an intercepted TLS connection: never listening, fed one
 *  socket per bound-site CONNECT. */
const intercepted = http.createServer((req, res) => {
  const t = (req.socket as unknown as { [TUNNEL]?: Tunneled })[TUNNEL];
  const started = Date.now();
  const deny = denier(res);
  void (async () => {
    if (!t) return deny(500, "egress: an intercepted request without its tunnel");
    let lease: Lease | null;
    try {
      lease = await openLease(t.token, "forward");
    } catch (err) {
      if (err instanceof LeaseStoreUnavailable) return deny(503, err.message);
      throw err;
    }
    if (!lease) return deny(401, "egress: no such lease — the step it belonged to is over");
    heldForRelease(lease.token, res);
    const target = interceptedTarget(t, req.url);
    if (!target) return deny(400, "egress: a request inside a tunnel names a path on its own host only");
    // FOL-145: the vendor rules hold on this door too (Codex review).
    const gate = await vendorGate(req, lease, target, t.host);
    if (gate && "refuse" in gate) return deny(gate.status, `egress: ${gate.refuse}`);
    return forward(req, res, lease, target, t.host, started, gate?.override, t.browse === true);
  })().catch((err) => {
    if (!res.headersSent) deny(500, String(err));
    else res.end();
  });
});

// A WebSocket inside an intercepted connection (FOL-128). With a listener
// here, Node hands every request carrying an Upgrade header to it instead
// of the request handler above; one that is not a WebSocket handshake is
// answered in words, never passed on — nothing speaks another upgrade to an
// HTTP/1.1 API inside TLS (h2c is never spoken over TLS).
intercepted.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
  const t = (socket as unknown as { [TUNNEL]?: Tunneled })[TUNNEL];
  const started = Date.now();
  void (async () => {
    if (!t) return answerSocket(socket, 500, "egress: an intercepted request without its tunnel");
    if (!isWebSocketUpgrade(req)) {
      return answerSocket(socket, 501, `egress: only a WebSocket upgrade is passed through to ${t.host} (asked for: ${String(req.headers.upgrade ?? "").slice(0, 40)})`);
    }
    let lease: Lease | null;
    try {
      lease = await openLease(t.token, "forward");
    } catch (err) {
      if (err instanceof LeaseStoreUnavailable) return answerSocket(socket, 503, err.message);
      throw err;
    }
    if (!lease) return answerSocket(socket, 401, "egress: no such lease — the step it belonged to is over");
    heldForRelease(lease.token, socket);
    const target = interceptedTarget(t, req.url);
    if (!target) return answerSocket(socket, 400, "egress: a request inside a tunnel names a path on its own host only");
    // FOL-145: the vendor rules hold on this door too (Codex review).
    const g = await vendorUpgradeGate(lease, target, t.host);
    if (g && "refuse" in g) return answerSocket(socket, 403, `egress: ${g.refuse}`);
    return forwardUpgrade(req, socket, head, lease, g?.target ?? target, t.host, started, t.browse === true);
  })().catch((err) => {
    if (!socket.destroyed) answerSocket(socket, 500, `egress: ${err instanceof Error ? err.message : String(err)}`);
  });
});

// ---- HTTP/2 inside an intercepted connection (FOL-680) ----------------------

/** An intercepted tunnel that speaks HTTP/2: TLS by an HTTP/2 server made
 *  for it (h2 only), each stream relayed by egress-h2.ts under the HTTP/1.1
 *  door's own rules, handed in here. */
function interceptH2(socket: net.Socket, t: Tunneled, cert: string, key: string): void {
  const server = http2.createSecureServer({ cert, key, ALPNProtocols: ["h2"], maxSessionMemory: 16, settings: { maxConcurrentStreams: 100 } });
  server.on("sessionError", () => undefined);
  server.on("tlsClientError", () => socket.destroy());
  server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
    void relayH2Stream(stream, headers, t, h2Deps).catch(() => {
      if (!stream.destroyed) stream.destroy();
    });
  });
  server.emit("connection", socket);
}

const h2Deps: H2Deps<Lease> = {
  openLease: (token) => openLease(token, "forward"),
  interceptedTarget,
  runHostsRefusal,
  vendorHost: (host) => !!vendorForHost(host),
  prepareRequest: (req, lease, target, host) => prepareRequest(req as http.IncomingMessage, lease, target, host),
  boundSecretRefusal,
  clientCertFor,
  senderConstraint,
  testModeVerdict: (test, method, host, target, readBody) => testModeVerdict(test, method, host, target, readBody),
  append: (key, line) => store().append(key, line as CallLine),
  upstreamIdleMs,
  // A relayed gRPC call is metered as forward() meters an exchange (Codex r9).
  exchange: (lease, browse) => exchangeMeter(lease, browse ? "exempt" : "billable"),
  pending: (token) => exchangePending(token),
  isStoreDown: (err) => err instanceof LeaseStoreUnavailable,
  // secret.before / network.before on a gRPC call, as on the HTTP/1.1 door
  // (Codex, 13 Dec 2026). No supply key goes over gRPC, so a call to the
  // supply's host is the agent's own and its site is asked.
  hookVerdict: async (lease, names, host, port, target) => {
    if (supplyHost(lease.grant, host)) {
      const net = await networkHookVerdict(lease, host, port, { request: true });
      if (!net.ok) return net;
    }
    return secretHookVerdict(lease, names, host, "POST", target);
  },
};

function refuseConnect(socket: net.Socket, status: number, message: string): void {
  answerSocket(socket, status, message, status === 407 ? 'proxy-authenticate: Basic realm="foldrun"\r\n' : "");
}

/** HTTPS (and any other TCP a client tunnels) through HTTPS_PROXY. */
async function handleConnect(req: http.IncomingMessage, socket: net.Socket, head: Buffer): Promise<void> {
  const started = Date.now();
  socket.on("error", () => undefined); // a pod that hung up is not the proxy's error
  const target = connectTarget(req.url);
  if (!target) return refuseConnect(socket, 400, "egress: CONNECT host:port");
  const got = await leaseFor(req.headers["proxy-authorization"]);
  if ("status" in got) return refuseConnect(socket, got.status, got.message);
  const { lease } = got;
  // The lease's browse service (C4): what it moves is inside the browse price.
  const browse = isBrowseCredential(req.headers["proxy-authorization"], lease.token);
  // Past its lease check and opening: a release meanwhile is remembered
  // until this connection is registered or gone (egress-tunnels.ts).
  const opened_ = connectOpening(lease.token);
  socket.once("close", opened_);
  // Gone already while its lease was looked up — closed, or a clean FIN that
  // leaves it half-open (destroyed stays false): nothing more is done for it
  // (Codex).
  const gone = () => socket.destroyed || (socket as unknown as { _readableState?: { ended?: boolean } })._readableState?.ended === true;
  if (gone()) {
    socket.destroy();
    return opened_();
  }
  const verdict = await siteVerdict(lease, target.host, target.port);
  // The client may have gone during the check.
  if (gone()) {
    socket.destroy();
    return opened_();
  }
  if (!verdict.ok) return refuseConnect(socket, 403, verdict.message);
  // FOL-145, a held vendor browser's step (Codex review): a vendor's API is
  // reached only where the proxy opens the connection (its key is bound
  // there, and the session rules apply) — never as an unread tunnel an agent
  // could carry its own key through; and no tunnel to a bare address, which
  // could be a vendor's under another name.
  if (lease.grant.vendorDoor) {
    if (net.isIP(target.host.replace(/^\[|\]$/g, ""))) {
      await store().append(lease.key, { kind: "line", text: `egress: CONNECT ${target.host}:${target.port} refused — a step whose vendor browser is held does not tunnel to a bare address` });
      return refuseConnect(socket, 403, "egress: a step whose vendor browser is held does not tunnel to a bare address");
    }
    if (vendorForHost(target.host) && !grantedHost(lease.grant, target.host)) {
      await store().append(lease.key, { kind: "line", text: `egress: CONNECT ${target.host}:${target.port} refused — a vendor's API is reached with foldrun's own key, through the vendor rules` });
      return refuseConnect(socket, 403, "egress: a vendor's API is reached with foldrun's own key, through the vendor rules");
    }
  }

  // A bound site — or any host of a run held to its hosts (FOL-695): TLS
  // ends here, so each request inside goes upstream to this tunnel's host
  // alone, whatever name the client put in its Host header or SNI (a shared
  // ingress routes by those: a sibling's preview stays out of reach).
  // A test run's tunnel too (Codex, 3 Dec 2026): piped unread, a POST inside
  // it would reach the site with no test rule seen. Read, each request meets
  // testModeVerdict in forward(); a client that cannot speak TLS to the
  // proxy (no egress CA, a pinned certificate, not TLS at all) fails closed.
  if (grantedHost(lease.grant, target.host) || lease.grant.runAllow || lease.test === true) {
    // A bound site: TLS ends here, so its requests can be filled.
    let leaf: { cert: string; key: string };
    try {
      leaf = leafFor(target.host);
    } catch (err) {
      return refuseConnect(socket, 502, `egress: could not sign for ${target.host}: ${err instanceof Error ? err.message : err}`);
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    // Closed when the lease ends, as a tunnel is (egress-tunnels.ts).
    const keptHere = trackTunnel(lease.token, socket);
    opened_();
    if (!keptHere) return;
    holdToDeadline(lease, socket);
    const tunneled: Tunneled = { token: lease.token, host: target.host, port: target.port, browse };
    // The chain is the leaf and the egress CA: a client that trusts the CA
    // needs only the leaf, and a browser told to accept the CA by its key
    // (Chromium's --ignore-certificate-errors-spki-list, FOL-110 phase 3)
    // matches a key in the chain it is sent — never the leaf's own.
    const chain = `${leaf.cert.trimEnd()}\n${egressCaPem().trimEnd()}\n`;
    // HTTP/2 (FOL-680): a client whose ClientHello offers h2 and not
    // http/1.1 (a gRPC client, which gRPC needs and which failed here before)
    // is handed to an HTTP/2 server for this tunnel alone (egress-h2.ts).
    // Every other client is handled exactly as before.
    if (await peekClientHello(socket).then((offered) => !!offered && offered.includes("h2") && !offered.includes("http/1.1"))) {
      interceptH2(socket, tunneled, chain, leaf.key);
      return;
    }
    const secure = new tls.TLSSocket(socket, { isServer: true, cert: chain, key: leaf.key, ALPNProtocols: ["http/1.1"] });
    secure.on("error", () => undefined);
    (secure as unknown as { [TUNNEL]: Tunneled })[TUNNEL] = tunneled;
    intercepted.emit("connection", secure);
    return;
  }

  // Every other site: a tunnel, never read. The lookup refuses private
  // addresses at connect time, after DNS, so a name that rebinds inward
  // is refused too.
  // An IP literal never reaches a lookup, so it is checked here.
  const guarded = !privateAllowed();
  if (guarded && net.isIP(target.host) && isPrivateAddress(target.host)) {
    await store().append(lease.key, { kind: "line", text: `egress: CONNECT ${target.host}:${target.port} refused — a private or internal address` });
    return refuseConnect(socket, 403, `egress: ${target.host} is a private or internal address`);
  }
  if (gone()) {
    socket.destroy();
    return opened_();
  }
  const upstream = net.connect({ host: target.host, port: target.port, ...(guarded ? { lookup: guardedLookup as unknown as net.LookupFunction } : {}) });
  upstream.once("close", opened_);
  let opened = false;
  holdToDeadline(lease, socket, upstream);
  // What it moves, as the NAT carries it: the upstream socket's bytes, TLS
  // and all (traffic plan C1 — wire bytes). Received is what the site sent
  // back, sent is what went to it. A shadow meter: nothing is priced from it.
  const receipt = receiptKeyOf(lease);
  let meter: RelayMeter | null = null;
  let sent = { rx: 0, tx: 0 };
  let counts = () => sent;
  upstream.on("connect", () => {
    opened = true;
    // Sent: what left for the site, not what waits in the socket's buffer
    // (Codex: a tunnel reset before it drains would count bytes never sent).
    // Sampled only while the socket lives: once it is destroyed Node drops
    // its buffer and writableLength reads 0, so a reset would count a write
    // that never left (Codex). The close takes the last live sample then.
    counts = () => (upstream.destroyed ? sent : (sent = { rx: upstream.bytesRead, tx: Math.max(sent.tx, upstream.bytesWritten - upstream.writableLength) }));
    if (receipt) {
      const m = (meter = new RelayMeter(receipt, browse ? "exempt" : "billable", counts));
      // On bytes too, not only the clock: a fast transfer checkpoints every
      // CHECKPOINT_BYTES, so a proxy that dies loses at most that (Codex).
      // An upload's chunk is written upstream by the pipe after this
      // listener runs: sample on the next turn, and when the buffer drains.
      upstream.on("data", () => m.update(counts()));
      socket.on("data", () => setImmediate(() => m.update(counts())));
      upstream.on("drain", () => m.update(counts()));
      // Everything written has left (our end finished) or the site ended:
      // the live counters are whole here.
      upstream.on("finish", () => m.update(counts()));
      upstream.on("end", () => m.update(counts()));
    }
    // Held under its lease: a tunnel is checked when it opens, and must not
    // outlive the step it was opened for (egress-tunnels.ts).
    const kept = trackTunnel(lease.token, socket, () => meter?.close(counts()));
    opened_();
    if (!kept) {
      upstream.destroy();
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) {
      upstream.write(head);
      // The head bypasses the client's data listener (Codex).
      const m = meter;
      if (m) setImmediate(() => m.update(counts()));
    }
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", (err) => {
    if (opened) {
      socket.destroy();
      return;
    }
    const inward = err instanceof PrivateAddressError || (err as { cause?: unknown }).cause instanceof PrivateAddressError || /private|internal/i.test(err.message);
    void store().append(lease.key, { kind: "line", text: `egress: CONNECT ${target.host}:${target.port} ${inward ? "refused" : "unreachable"} — ${err.message}` });
    refuseConnect(socket, inward ? 403 : 502, `egress: ${inward ? "" : "could not reach "}${target.host}:${target.port} — ${err.message}`);
  });
  socket.on("close", () => {
    // What had left before we cut it: sampled while the socket still lives.
    counts();
    upstream.destroy();
  });
  // The client sent its FIN: the site gets a short while to answer, then
  // both sides close — a site that keeps its half open must not hold the
  // tunnel (and its meter) until the lease ends (Codex).
  socket.once("end", () => {
    // Idle time, not a fixed deadline: a site still sending finishes its
    // answer; one gone quiet is closed (Codex).
    const ms = Number(process.env.FOLDRUN_EGRESS_HALF_OPEN_MS) || 30_000;
    let t: NodeJS.Timeout;
    // Bytes that have reached the client: progress, unlike a buffer that
    // only waits on a client that stopped reading (Codex).
    const delivered = () => socket.bytesWritten - socket.writableLength;
    let seen = delivered();
    const arm = () => {
      clearTimeout(t);
      seen = delivered();
      t = setTimeout(() => {
        // Still handing bytes to a slow client that is taking them (the
        // pipe has paused the site meanwhile): not idle. Stalled: closed.
        // Known limit (Codex round 15, accepted): Node shows no progress
        // inside one pending write, so a client that after its FIN needs
        // longer than the grace (30 s) to drain one pipe chunk (≤ 64 KB,
        // i.e. under ~2 KB/s) is cut. Raise FOLDRUN_EGRESS_HALF_OPEN_MS if
        // that ever matters.
        if (socket.writableLength > 0 && delivered() > seen) return arm();
        counts();
        upstream.destroy();
        socket.destroy();
      }, ms);
      t.unref?.();
    };
    arm();
    upstream.on("data", arm);
    socket.on("drain", arm);
    socket.once("close", () => {
      clearTimeout(t);
      upstream.off("data", arm);
      socket.off("drain", arm);
    });
  });
  upstream.on("close", () => {
    socket.destroy();
    // Sent: only what a live sample saw leave (a destroy, by either side or
    // the deadline, drops the buffer and its bytes were never sent; a clean
    // end was sampled on finish). Received is counted either way (Codex).
    meter?.close({ rx: upstream.bytesRead, tx: sent.tx });
    if (opened) void store().append(lease.key, { kind: "call", key: `CONNECT ${target.host}:${target.port}`, ms: Date.now() - started, secrets: [] });
  });
}

export { handle as handleEgressRequestForTests };

let server: http.Server | null = null;
let tunnelSweep: NodeJS.Timeout | null = null;

/** Does the lease behind `token` still exist? Throws when the store cannot
 *  say, and then its connections are left open (egress-tunnels.ts). */
async function leaseAlive(token: string): Promise<boolean> {
  return (await openLease(token, "forward")) !== null;
}

/** Start listening. Idempotent; a no-op when FOLDRUN_EGRESS_URL is unset,
 *  because then no step will ever be told to send here. */
export function startEgressProxy(listenPort = port()): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    if (server) {
      const a = server.address();
      return resolve({ port: typeof a === "object" && a ? a.port : listenPort, close: stopEgressProxy });
    }
    const s = http.createServer((req, res) => {
      handle(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { type: "egress", message: String(err) } }));
        } else res.end();
      });
    });
    // FOL-145: a held vendor browser's remote-control WebSocket, through the
    // /e/ door (Playwright's connectOverCDP ignores HTTPS_PROXY, so a walled
    // sandbox cannot reach the vendor any other way). Only for a lease with
    // a vendor door, to that vendor's hosts, after its session rules.
    s.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      void (async () => {
        socket.on("error", () => {});
        const parsed = parseEgressPath(req.url ?? "");
        if (!parsed) return answerSocket(socket, 404, "egress: expected /e/<lease>/<wss://target>");
        let lease: Lease | null;
        try {
          lease = await openLease(parsed.token, "e");
        } catch (err) {
          return answerSocket(socket, 503, err instanceof Error ? err.message : "egress: the lease store did not answer");
        }
        if (!lease) return answerSocket(socket, 401, "egress: no such lease — the step it belonged to is over");
        heldForRelease(lease.token, socket);
        const host = hostOf(parsed.target);
        if (!host || !grantedHost(lease.grant, host)) return answerSocket(socket, 403, "egress: a WebSocket through this door is for a held vendor browser's own vendor only");
        const g = await vendorUpgradeGate(lease, parsed.target, host);
        if (!g) return answerSocket(socket, 403, "egress: a WebSocket through this door is for a held vendor browser's own vendor only");
        if ("refuse" in g) return answerSocket(socket, 403, `egress: ${g.refuse}`);
        // network.before: the vendor's site is a site the agent reaches,
        // on this door as on every other (Codex, 13 Dec 2026).
        const net = await networkHookVerdict(lease, host, forwardPort(parsed.target.replace(/^ws/, "http")));
        if (!net.ok) return answerSocket(socket, 403, net.message);
        // Closed when the lease ends, as every tunnel is (egress-tunnels.ts).
        if (!trackTunnel(lease.token, socket)) return;
        return forwardUpgrade(req, socket, head, lease, g.target, host, Date.now());
      })().catch((err) => answerSocket(socket, 502, `egress: ${err instanceof Error ? err.message : err}`));
    });
    // The forward door's HTTPS half (see handleConnect).
    s.on("connect", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
      handleConnect(req, socket, head).catch((err) => refuseConnect(socket, 502, `egress: ${err instanceof Error ? err.message : err}`));
    });
    s.on("error", reject);
    s.listen(listenPort, "0.0.0.0", () => {
      server = s;
      const sweep = setInterval(sweepLeases, 10 * 60 * 1000);
      sweep.unref();
      // Tunnels whose lease has ended are closed (FOL-110 phase 3).
      tunnelSweep = setInterval(() => void closeEndedTunnels(leaseAlive).catch(() => undefined), tunnelSweepMs());
      tunnelSweep.unref();
      const a = s.address();
      resolve({ port: typeof a === "object" && a ? a.port : listenPort, close: stopEgressProxy });
    });
  });
}

/** Stop taking new connections and let the ones open finish — a model call
 *  streams for minutes — closing what is still open at `graceMs`. For the
 *  egress role's SIGTERM, so a rolling update of the proxy does not cut a
 *  step's call the way a worker restart did (6 Oct 2026). Resolves true
 *  when everything finished on its own. */
export function drainEgressProxy(graceMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = server;
    server = null;
    // The tunnel sweep goes on while the open connections finish: a lease
    // that ends during the drain still closes its tunnels.
    const stopSweep = () => {
      if (tunnelSweep) clearInterval(tunnelSweep);
      tunnelSweep = null;
    };
    if (!s) {
      stopSweep();
      return resolve(true);
    }
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      s.closeAllConnections?.();
      // …and the tunnels, which closeAllConnections does not reach.
      closeAllTunnels();
      stopSweep();
      // The exchanges' last checkpoints land before the process exits (Codex).
      void flushAllExchanges(5_000).then(() => resolve(false));
    }, graceMs);
    timer.unref();
    s.close(() => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopSweep();
      void flushAllExchanges(5_000).then(() => resolve(true));
    });
    // Keep-alive sockets with nothing in flight would hold close() open.
    s.closeIdleConnections?.();
  });
}

export function stopEgressProxy(): Promise<void> {
  return new Promise((resolve) => {
    const s = server;
    server = null;
    if (tunnelSweep) clearInterval(tunnelSweep);
    tunnelSweep = null;
    if (!s) return resolve();
    s.closeAllConnections?.();
    closeAllTunnels();
    closeAllExchanges();
    s.close(() => resolve());
  });
}

export async function handleGenerateDoor(
  req: http.IncomingMessage, res: http.ServerResponse, token: string,
  { append = strictAppend, reserve = reservePaidTool } = {},
) {
  let cost: number | undefined = 0;
  const fail = (status: number, error: string) => {
    req.resume();
    res.writeHead(status, {
      "content-type": "application/json",
      ...(cost === undefined ? {} : { "x-foldrun-cost-usd": String(cost) }),
    });
    res.end(JSON.stringify({error}));
  };
  if (req.method !== "POST") return fail(405, "POST a generate request.");
  const stop = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) stop.abort();
  });
  const { generate, GenerateError, GENERATE_MAX, prepareGenerate } = await import("./generate.ts");
  try {
    const lease = await openLease(token, "generate");
    if (!lease) return fail(401,"Expired lease.");
    if (!lease.generate) return fail(403,"This agent needs tools: [generate].");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > GENERATE_MAX) return fail(413,"Generate input exceeds 4 MiB.");
      chunks.push(chunk);
    }
    if ((await openLease(token,"generate"))?.key !== lease.key) return fail(401,"Expired lease.");
    let input;
    try {
      // Keep numeric tokens intact through prepareGenerate's JSON.stringify.
      // Only the top-level budget is consumed as a number by the proxy.
      // Node 22 supports raw JSON, ahead of the project's ES2023 typings.
      const json = JSON as JSON & {
        rawJSON(source: string): object;
        isRawJSON(value: unknown): boolean;
      };
      input = JSON.parse(Buffer.concat(chunks).toString(), (_key, value, context?: { source?: string }) => {
        if (typeof value !== "number") return value;
        if (!context?.source) throw new Error("Missing numeric source");
        return String(value) === context.source ? value : json.rawJSON(context.source);
      });
      if (json.isRawJSON(input?.max_usd)) input.max_usd = Number(input.max_usd.rawJSON);
    } catch { return fail(400,"Send JSON."); }
    const {format, usd} = prepareGenerate(input);
    const key = `generate.${format}` as const;
    const {limits, maxUsd} = lease.generate;
    const reserved = await reserve(lease.key, key, limits[key] ?? null, maxUsd, usd, limits.generate);
    if (!reserved.ok) return fail(429,reserved.why);
    let result: { bytes: Buffer; usd: number } | undefined;
    try {
      await append(lease.key, {kind:"line", text:key + " quote USD " + usd});
      stop.signal.throwIfAborted();
      result = await generate({...input,max_usd:usd}, {who:leaseToolPayer(lease)}, async (bytes, _name, usd) => {
        stop.signal.throwIfAborted();
        // Returning from save starts paid settlement, which may lose its acknowledgement.
        if (usd > 0) cost = undefined;
        return { bytes, usd };
      }, stop.signal);
      cost = result.usd;
      await append(lease.key, {kind:"line", text:`generate spent: ${format} $${result.usd.toFixed(6)}`})
        .catch(err => opsError("egress.generate_spend_line_failed", err, {runId:lease.runId}));
    } finally {
      // An unacknowledged paid settlement still consumes the step reservation.
      await reserved.settle(cost === undefined ? usd : result?.usd ?? null)
        .catch(err => opsError("egress.generate_settle_failed", err, {runId:lease.runId}));
    }
    res.writeHead(200, {"content-type":"application/octet-stream","cache-control":"no-store","x-foldrun-cost-usd":String(result.usd)});
    res.end(result.bytes);
  } catch (e) {
    if (stop.signal.aborted) return;
    if (e instanceof GenerateError) return fail(e.status,e.message);
    return fail(503,"Generate unavailable.");
  }
}
