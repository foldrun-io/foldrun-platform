// The gateway door (10 Nov 2026): the platform's Anthropic key for a coding
// agent. Claude Code, and any tool that takes an Anthropic base URL and key,
// sends its calls here with a `gateway` API key; the door checks and meters
// each one exactly as it meters a run's (model-gateway.ts admitCall) and sends
// it on with the platform's key, which only this process opens.
//
//   ANTHROPIC_BASE_URL=https://<gateway host>   ANTHROPIC_API_KEY=fr_gw_…
//
// A listener of its own (FOLDRUN_GATEWAY_PORT, 8091), not the lease-based
// egress port: that one stays inside the cluster, this is the only door
// infra exposes. Batch routes for the foldrun-web OpenAPI:
//   POST /v1/messages/batches, GET /v1/messages/batches
//   GET /v1/messages/batches/{id}, DELETE /v1/messages/batches/{id}
//   POST /v1/messages/batches/{id}/cancel, GET /v1/messages/batches/{id}/results
//   POST /v1/messages              metered
//   POST /v1/messages/count_tokens free
//   GET  /v1/models                free
//   GET  /v1/usage                 free: the key's own spend and limits
//                                  (`?format=line` for Claude Code's status line)
//   POST /v1/transcribe            a recording to text on foldrun's own
//                                  Whisper pods (`/talk`, transcribe.ts)
//   POST /v1/browse                one page in a cloud browser (browse-jobs.ts):
//                                  the laptop's browser=cloud, priced per call
//   POST /v1/review                a code review by another provider's model
//   POST /v1/docs                  a library's current docs, from Context7
//                                  (docs-read.ts), as the docs_read server tool
//   POST /v1/generate              one file (a deck, a page, a table…) made
//                                  and sent back (generate.ts)
//   POST /v1/code_execution, GET /v1/code_execution/{id}  one bash command in a cloud sandbox of
//                                  its own (code-jobs.ts), as code_run
// — Anthropic models only; the key's own limits sit on top of the account's
// balance and daily supply limit. Spend is booked against the job
// `gateway:<key id>`, kind "coding", so a key's usage is its own.

import { keepBodyThroughEdge } from "./edge-status.ts";
import { exactNumbers } from "../../foldrun-core/src/generate-input.ts";
import { cloudPayerMark, toolsMessage, toolRefusalCode, WALLET_ONLY_UNFUNDED, walletOnlyProvider } from "./wallet-only.ts";
import { checkBrowseInput, LIMITS as BROWSE_LIMITS, replayBrowse, runBrowse, type BrowseInput } from "./browse-jobs.ts";
import { answerOf as codeAnswerOf, checkCodeInput, getCodeJob, waitCodeJob, type CodeJob } from "./code-jobs.ts";
import { flagOn } from "./flags.ts";
import { GENERATE_MAX, GenerateError, prepareGenerate } from "./generate.ts";
import { getCodeContainer } from "./code-containers.ts";
import { startCodeCall } from "./code-run.ts";
import { mediaToText } from "./gateway-media.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { databaseEnabled, transientDatabaseError } from "./db.ts";
import { findBatchKey, type ApiKeyRow, meterJobOf, modelGrantOf, type GatewayGrant } from "./api-keys-db.ts";
import { payerOfKey } from "./member-payer.ts";
import { cachedKeyByHash, databaseDown, keyLookupReplaced, noteKeyTouch, resetKeyCacheForTests, setKeyLookupForTests, setKeyTouchForTests } from "./key-cache.ts";
import { MODEL_FAMILY_PROVIDERS, SUPPLY_PROVIDERS, type SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { providerPreset } from "../../foldrun-core/src/providers.ts";
import { ToolCallExtras, toResponses, toChatCompletions, fromResponses, fromChatCompletion, StreamTranslator, ResponsesStreamTranslator, UnfinishedReply } from "../../foldrun-core/src/translator.ts";
import { ConverseStreamTranslator, converseEnded, fromConverseEvents, toConverse } from "../../foldrun-core/src/converse.ts";
import { bedrockCredentials, bedrockReady, bedrockRequest, claudeBedrockRequest, fromEventStream, signBedrock } from "./bedrock.ts";
import { batchMeterAttempt, dayOf, spentByJob } from "./model-usage.ts";
import { jsonObject, accountStands, admitCall, premiumAsk, premiumFields, standardTier, listedRate, listedPrice, messageSpeed, offeredProviders, priceForHold, priceForPrompt, priceProblem, chargeMargin, holdCodeCall, holdToolCall, toolCreditRefusal, docsNotPriced, mediaUrlIn, RUN_HOSTS_MEDIA, provisionalModel, supplyHostOf, supplyKeyOf, supplySchemeOk, UsageReader, type CallWho, type MeteredCall, type ModelPrice, type PricedTool } from "./model-gateway.ts";
import { billing, type ClaudeTerms, type CreditError, type LoginPool, type ProviderLogin, type ProviderLogins } from "./billing.ts";
import { noteMoneyScope, withMoneyScope } from "./money-scope.ts";
import { BILLING_UNREADABLE, BILLING_UNREADABLE_MESSAGE, BILLING_UNREADABLE_RETRY_AFTER, TOP_UP_REQUIRED, TOP_UP_REQUIRED_MESSAGE, creditErrorFor, needsCredits, entitlementOf } from "./entitlement.ts";
import { fetchPublic } from "./ssrf.ts";
import { cache, rateLimit, rateLimitPeek, takeToken, type RateVerdict } from "./cache.ts";
import { customerProblem } from "../../foldrun-core/src/customer.ts";
import { withBrowserRules } from "./gateway-browser.ts";
import { addTools } from "./add-tools.ts";
import { recordGatewayCallRow } from "./gateway-calls.ts";
import { recordTraceSteps, traceActive } from "./gateway-trace.ts";
import { OWN_SYSTEM_PROMPT, fromClaudeCommandLine, ownSystemPrompt } from "./own-system-prompt.ts";
import { ReplyTap, callShape, observe, observed, recordGatewayCall } from "./gateway-observe.ts";
import { collectAnthropicMessage, providerErrorStatus, ProviderStreamError } from "./anthropic-stream.ts";
import { answerHeaders, brokenAnswerWords, errorEventFilter, newRequestId, publicError, retiredCheckError, retryAfterSeconds, traceIdOf, unservedSdkRoute, upstreamIdOf, type PublicError } from "./gateway-boundary.ts";
import { flagsPending, recordPromptFlag } from "./prompt-flags.ts";
import { GUARD_RULE, type GuardVerdict, PROMPT_BLOCKED, newFlag, promptGuardMode, readPrompts, thresholds } from "./prompt-guard.ts";
import { betasFor, droppedBetaNames, logDroppedBetas, logDroppedParts, modelRequestHeaders, modelRequestIdentity, setAnthropicAttemptHeaders, withoutDroppedBetaParts } from "./gateway-identity.ts";
import { codeOutputProject, stripCodeOutputs, inlineFileSources, unsupportedDocument, MESSAGE_BYTES as MAX_BODY, type FileAccess } from "./gateway-files.ts";
import { FileRequestError, PROJECT_HEADER } from "./file-project.ts";
import { webFileSaver } from "./gateway-file-save.ts";
import { allowedQuery, PROVIDER_STATE_CODE, providerStateMessage, providerStateRef } from "./gateway-body-checks.ts";
import { admitCustomerCall, CustomerRefused } from "./customers.ts";
import { AccountGone, TooManyNewCustomers, TrackingUnavailable } from "./tracked-customers.ts";
import { PlanLimitRefused } from "./plan-limits.ts";
import { assertFundedRoute, type FundedRoute } from "./funded-route.ts";
import { bedrockOffer, managedBedrock } from "./bedrock-catalogue.ts";
import { claudeRouteOrder, usesBedrockSupply, walletKeySupply, walletBedrockEnabled, platformKeyAllowedFor, setting, type ClaudeRoute } from "./settings.ts";
import { catalogError } from "./error-catalog.ts";
import { brandOfHost, sayInBrand } from "./brand-words.ts";
import { BRAND_NAMES, teamBrand, type Brand } from "./team-brand.ts";
import { fromIranHeaders, iranFrontUrl, noticeFor, noticeHeaders } from "./network-front.ts";
import { accountRoute, apiCatalogueModels, codeTierModel, newestOpenClaude, onSubscriptionNow, ownModelKeysOn, providerOfModel, resolveCatalogueFamily, supplyCredentialSet, supplyTiers } from "./model-choice.ts";
import { claudeFamily } from "../../foldrun-core/src/model-names.ts";
export { codeTierModel, providerOfModel };
import { edition } from "./ledger.ts";
import { extractCost, extractPrices, holdPricedExtract } from "./extract.ts";
import { MAX_BYTES as TRANSCRIBE_MAX_BYTES, MAX_SECONDS as TRANSCRIBE_MAX_SECONDS, langProblem, transcribe, TranscribeError, validateRecording } from "./transcribe.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { accountHalt } from "./admin.ts";
import { isReadSafeHost } from "../../foldrun-core/src/test-mode.ts";
import { buffer as streamBuffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { BatchError, recordBatchLogin, batchResults, batchView, cancelBatch, createBatch, deleteBatch, getBatch, listBatches, type BatchWork } from "./message-batches.ts";
import { PassThrough, Readable, Writable } from "node:stream";
import { mcpImagesAllowed, mcpPlan, openMcp, McpRequestError, type McpSession } from "./messages-mcp.ts";
import { SECOND_LIMITS, DEBATE_MAX_TOKENS, DEBATE_SYSTEM, debatePrompt, RESULT_TEXT_MAX, reviewText, providerId, lowerMessages, lowerRequest, calledNamesOf, RESULT_TYPES, REVIEW_SYSTEM, reviewOf, reviewPrompt, runServerToolLoop, runServerToolLoopStream, secondModelOf, advertisedServerToolTypes, requestedContainer, SERVER_TOOL_TYPES, InvalidToolDeclaration, ServerToolRefusal, serverToolsOf, validateMessageTools, type ConsultError, type ConsultResult, type ExecContainer, type Ran, type Sent, type ServerToolConfig, type ToolRunners, type WalletRefusal, walletRefusalText } from "./server-tools.ts";
import { platformRunners } from "./server-tool-runners.ts";
import { checkDocsInput, DOCS_RATE_PER_MINUTE, FOLDRUN_DOCS_RATE_PER_MINUTE, isFoldrunLibrary } from "./docs-read.ts";
import { claimReview, finishReview, forgetReview } from "./review-calls.ts";
import { claimToolCall, commitFirst, dropRow, envelopeOf, fingerprintOf, finishToolCall, getToolCall, insertDetached, KEEP_MS, newToolCallId, readForPoll, recordUnsettled, settleFinished, settleHoldOnly, startClaim, zeroUsage, type DirectTool, type NewCall, type ToolCallRow, type ToolOutcome } from "./tool-calls.ts";
import { checkDirectCall, cleanText, messageOf, runFetch, runSearch, TOOL_BODY_MAX, TOOL_DEADLINE_MS, TOOL_RATE_PER_MINUTE, type DebateCall } from "./tool-direct.ts";


const port = () => Number(process.env.FOLDRUN_GATEWAY_PORT) || 8091;
const IDLE_MS = 10 * 60_000;
export const ANTHROPIC_ATTEMPT_TIMEOUT_SECONDS = 600;
let anthropicAttemptMs = ANTHROPIC_ATTEMPT_TIMEOUT_SECONDS * 1000;
/** Tests shrink the attempt deadline; null puts it back. */
export function setAnthropicAttemptMsForTests(ms: number | null): void {
  anthropicAttemptMs = ms ?? ANTHROPIC_ATTEMPT_TIMEOUT_SECONDS * 1000;
}

/** A reply stream that goes quiet this long gets a `ping` event: Cloudflare
 *  closes a connection that carries no byte for 100 s, which a client behind
 *  it sees as ECONNRESET. */
export const KEEPALIVE_MS = 15_000;

/** Anthropic's own keep-alive event, which every client of the Messages
 *  stream already ignores. */
export const SSE_PING = 'event: ping\ndata: {"type": "ping"}\n\n';

/** Writes SSE_PING when no byte has gone out for `everyMs`, and only between
 *  two events (the last bytes written end a blank line), so a ping never
 *  lands inside a half-written event. Call wrote() for every chunk sent and
 *  stop() when the reply ends. */
export function sseKeepAlive(res: http.ServerResponse, everyMs: number = Number(process.env.FOLDRUN_GATEWAY_KEEPALIVE_MS) || KEEPALIVE_MS): { wrote: (chunk: Uint8Array | string) => void; stop: () => void } {
  let tail = "\n\n";
  let last = Date.now();
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    if (!/\r?\n\r?\n$/.test(tail)) return;
    if (Date.now() - last >= everyMs) {
      last = Date.now();
      res.write(SSE_PING);
    }
  }, Math.max(10, Math.floor(everyMs / 3)));
  timer.unref();
  return {
    wrote(chunk) {
      last = Date.now();
      const t = typeof chunk === "string" ? chunk : Buffer.from(chunk.subarray(Math.max(0, chunk.length - 4))).toString("latin1");
      tail = (tail + t).slice(-4);
    },
    stop: () => clearInterval(timer),
  };
}

/** A JSON reply still unsent this long is answered 200 at once and kept
 *  alive with whitespace (FOL-719): Cloudflare closes a connection that
 *  carries no byte for 100 s, and a browse may wait two minutes for a new
 *  machine. JSON allows whitespace before the value, so every client reads
 *  the body as before. Once committed the status is 200 whatever happens: a
 *  failure is the error object in the body (`type: "error"`). */
export const JSON_COMMIT_MS = 60_000;

/** Replies already committed to 200 by jsonKeepAlive: fail() writes its
 *  error object into their body instead of a status. */
const committedJson = new WeakSet<http.ServerResponse>();

/** A committed reply's real outcome, for the call's log and metrics: its wire status is 200 whatever happened. */
const keptStatus = new WeakMap<http.ServerResponse, number>();

/** What a call's log records as its status: a committed reply's real one. */
export function loggedStatus(res: http.ServerResponse): number {
  return keptStatus.get(res) ?? res.statusCode;
}

/** A failure written into a committed 200: Anthropic's error object, whatever
 *  the provider sent (an HTML 502 or an empty 503 would not parse). */
function keptErrorBody(status: number, body: string | Buffer): string | Buffer {
  try {
    const j = JSON.parse(body.toString()) as { type?: unknown; error?: { type?: unknown; message?: unknown } };
    if (j && !Array.isArray(j) && j.type === "error" && j.error && typeof j.error === "object" && typeof j.error.type === "string" && typeof j.error.message === "string") return body;
  } catch {
    /* not JSON */
  }
  return JSON.stringify({ type: "error", error: { type: ERR_TYPES[status] ?? "api_error", message: `the model provider answered ${status}` } });
}

export function jsonKeepAlive(res: http.ServerResponse, o: { afterMs?: number; everyMs?: number; captured?: boolean; canCommit?: () => boolean; headers?: Record<string, string> } = {}): { committed: () => boolean; reply: (status: number, headers: Record<string, string>, body: string | Buffer) => void; stop: () => void } {
  const afterMs = o.afterMs ?? (Number(process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS) || JSON_COMMIT_MS);
  const everyMs = o.everyMs ?? (Number(process.env.FOLDRUN_GATEWAY_KEEPALIVE_MS) || KEEPALIVE_MS);
  const start = Date.now();
  let last = start;
  let committed = false;
  function commit() {
    if (committed || res.destroyed || res.writableEnded || res.headersSent) return;
    res.writeHead(200, { ...o.headers, "content-type": "application/json", "cache-control": "no-store" });
    committed = true;
    committedJson.add(res);
    last = Date.now();
    res.write(" ");
  }
  // Media extraction can take 120 s. Commit within 15 s even if the counts
  // aren't ready. In that case foldrun-media-to-text is absent on the wire.
  const deadline = !o.captured && o.canCommit ? setTimeout(commit, 15_000).unref() : undefined;
  // Already due (a request older than its commit time): commit now, and tick
  // at the heartbeat's pace rather than every 10 ms for the rest of it.
  if (!o.captured && afterMs <= 0 && o.canCommit?.() !== false) commit();
  const timer = o.captured ? undefined : setInterval(() => {
    const now = Date.now();
    if (!committed) {
      if (now - start >= afterMs && o.canCommit?.() !== false) commit();
      return;
    }
    if (res.destroyed || res.writableEnded || res.writableNeedDrain || now - last < everyMs) return;
    last = now;
    res.write(" ");
  }, Math.max(10, Math.floor(Math.min(afterMs > 0 ? afterMs : everyMs, everyMs) / 3)));
  timer?.unref();
  const stop = () => {
    clearTimeout(deadline);
    clearInterval(timer);
  };
  return {
    committed: () => committed,
    reply(status, headers, body) {
      stop();
      if (res.destroyed || res.writableEnded) return;
      if (!committed) {
        res.writeHead(status, headers);
        return void res.end(body);
      }
      // Only a 200 is a message: any other status, a 204 included, is a refusal (server-tools runServerToolLoop).
      keptStatus.set(res, status === 200 ? 200 : status < 400 ? 502 : status);
      res.end(status === 200 ? body : keptErrorBody(status, body));
    },
    stop,
  };
}

const ERR_TYPES: Record<number, string> = { 400: "invalid_request_error", 401: "authentication_error", 402: "billing_error", 403: "permission_error", 404: "not_found_error", 409: "invalid_request_error", 413: "request_too_large", 422: "invalid_request_error", 423: "permission_error", 429: "rate_limit_error", 500: "api_error", 502: "api_error", 503: "overloaded_error" };

/** The 503s that are a real wait for Claude. Claude Code answers any
 *  `overloaded_error` with "Repeated 529 Overloaded errors. The API is at
 *  capacity" and drops the message, whatever the status or x-should-retry
 *  (seen on 2.1.357, 23 Dec 2026), so no other 503 is called that: a fault
 *  of ours is an `api_error`, which clients retry as well. */
const BUSY_REASONS = new Set(["supply_busy"]);

/** Who a response is for, once the gateway key is resolved (or found and
 *  refused): what a refusal is recorded against in the operations log, so
 *  the operator console can show an account's refused calls (D239 phase 1). */
interface Caller {
  tenant?: string;
  key?: string;
  surface: "gateway" | "egress" | "transcribe" | "usage" | "browse" | "review" | "docs" | "generate" | "code" | "search" | "fetch" | "debate";
  /** The model the call names, once serveModelCall has read it (19 Nov
   *  2026): a `login_share` refusal said which key, not which model, and a
   *  plan's share is counted per model. An id, or the line drops it. */
  model?: string;
}
const callers = new WeakMap<http.ServerResponse, Caller>();
/** The brand each answer is said in: its request's Host (CloudAgent's on a
 *  host FOLDRUN_CLOUDAGENT_HOSTS lists; runbook step 0, 7 Dec 2026). */
const answerBrands = new WeakMap<http.ServerResponse, Brand>();
const brandOf = (res: http.ServerResponse): Brand => answerBrands.get(res) ?? "foldrun";
/** On an address both brands use, the Host says foldrun: the front for callers in Iran leads to api.foldrun.io (26 Dec
 *  2026), so a CloudAgent organization read foldrun's name and was offered no plan. Once the key is known, the answer
 *  is in its organization's brand. A brand is set when an organization is made and never moved, so it is kept a while. */
const orgBrands = new Map<string, { brand: Brand; until: number }>();
const ORG_BRAND_MS = 5 * 60_000;
async function inOrgBrand<T extends { who: GatewayWho } | GatewayRefusal>(res: http.ServerResponse, auth: Promise<T>): Promise<T> {
  const got = await auth;
  const tenant = "who" in got ? got.who.tenant : got.tenant;
  if (!tenant || brandOf(res) !== "foldrun" || !process.env.FOLDRUN_CLOUDAGENT_HOSTS) return got;
  await answerInOrgBrand(res, tenant);
  return got;
}
async function answerInOrgBrand(res: http.ServerResponse, tenant: string): Promise<void> {
  let kept = orgBrands.get(tenant);
  if (!kept || kept.until < Date.now()) {
    // Not read: the Host's brand, as before. A name is no reason to refuse a call.
    const brand = await teamBrand(tenant).catch(() => null);
    if (!brand) return;
    if (orgBrands.size >= 5_000) orgBrands.clear();
    orgBrands.set(tenant, (kept = { brand, until: Date.now() + ORG_BRAND_MS }));
  }
  answerBrands.set(res, kept.brand);
}
function noteCaller(res: http.ServerResponse, c: Caller): void {
  callers.set(res, c);
}

/** A refusal's reason, as one word an operator can count. */
const REASONS: Record<number, string> = { 400: "bad_request", 401: "unauthorized", 402: "payment_required", 403: "forbidden", 404: "not_found", 413: "too_large", 429: "rate_limited", 500: "error", 502: "upstream_error", 503: "unavailable" };

/** Each request's id (FOL-402, FOL-506): foldrun's own, on every answer —
 *  a message, a stream, a refusal — in the `request-id` header, in a
 *  refusal's body (`request_id`, Anthropic's shape) and in the log lines, so
 *  the one id a caller quotes finds the call. A provider's id stays in the
 *  operator's log (`upstreamId`). A round of the tool loop answers under its
 *  caller's id. */
const requestIds = new WeakMap<object, string>();
/** When a request came in, before its body: what a flag found after its organization was deleted is told by. */
const beganAt = new WeakMap<http.IncomingMessage, Date>();
function beginOf(req: http.IncomingMessage): Date {
  let at = beganAt.get(req);
  if (!at) beganAt.set(req, (at = new Date()));
  return at;
}

function requestIdOf(res: http.ServerResponse): string {
  let id = requestIds.get(res);
  if (!id) {
    id = newRequestId();
    requestIds.set(res, id);
    if (!res.headersSent) res.setHeader?.("request-id", id);
  }
  return id;
}

/** An error in Anthropic's own shape, which every client already parses.
 *  Every refusal is recorded (`gateway.refused`: status, reason, the account
 *  and key when known) except a 404 from a caller nobody knows — scanners. */
function fail(res: http.ServerResponse, status: number, message: string, extra: Record<string, string> = {}, reason?: string, detail?: string, fields?: Record<string, unknown>, opts: { verbatim?: boolean } = {}): void {
  // A model that is not offered is Anthropic's 404, which a client reads as
  // "pick another model" — not a server fault to wait out.
  if ((status === 503 || status === 402 || status === 400) && reason === "model_unavailable") status = 404;
  const who = callers.get(res);
  if (res instanceof CaptureResponse && res.awaitingBatchDispatch && status === 503 && (reason === "billing_unreadable" || reason === "customer_unrecorded")) {
    extra = { "retry-after": "5", ...extra };
  }
  // A read that failed is worth a retry soon, whichever check it failed in.
  if (status === 503 && reason === BILLING_UNREADABLE) extra = { "retry-after": String(BILLING_UNREADABLE_RETRY_AFTER), ...extra };
  if (res instanceof CaptureResponse) {
    if (extra["x-should-retry"] === "false" || reason === "not_claude_code") res.batchRetryable = false;
    else if (status === 503 && reason === "supply_busy") res.batchRetryable = true;
  }
  // For a caller inside the door alone (callSecondModel): never on the wire.
  if (!(res instanceof CaptureResponse) && extra[PROVIDER_SAID] !== undefined) {
    const { [PROVIDER_SAID]: _said, ...rest } = extra;
    extra = rest;
  }
  const requestId = requestIdOf(res);
  if (status >= 400 && !(status === 404 && !who?.tenant)) {
    // `kind`: the field or tool type a body check refused (FOL-603), a
    // plain identifier the check chose, never the caller's text.
    opsLog(status >= 500 ? "error" : "warn", "gateway.refused", { surface: who?.surface ?? "gateway", status, reason: reason ?? REASONS[status] ?? "refused", ...(detail ? { kind: detail } : {}), tenant: who?.tenant, key: who?.key, model: who?.model, requestId });
  }
  const body = () => reason === "org_rpm" || reason === "org_concurrency"
    ? JSON.stringify({ type: "error", error: { type: "rate_limit_error", code: reason, message }, request_id: requestId })
    : JSON.stringify({ type: "error", error: fields?.type === "credits_empty" || fields?.type === "subscription_credit_used" ? fields : { ...catalogError((status === 503 && !(reason && BUSY_REASONS.has(reason)) ? undefined : ERR_TYPES[status]) ?? "api_error", message, reason, status, brandOf(res), opts), ...(fields ?? {}) }, request_id: requestId });
  // A JSON reply kept alive (jsonKeepAlive) is already 200: the error goes in its body.
  if (res.headersSent) {
    if (!committedJson.has(res) || res.writableEnded) return void res.end();
    keptStatus.set(res, status);
    return void res.end(body());
  }
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "request-id": requestId, ...extra });
  // The reason a program can branch on rides beside Anthropic's own fields
  // (23 Nov 2026): subscription_required, model_not_in_plan, no_supply_key…
  // and, from the catalog (FOL-402), the message leads with what to do and
  // error.foldrun says it again for a program (error-catalog.ts).
  res.end(body());
}

// The billing sentence is ready to show. Do not prefix it with the
// catalog's old plan advice (owner, 16 Dec 2026).
async function paymentFail(res: http.ServerResponse, tenant: string, name: string | undefined,
  refusal: { message: string; code?: string; creditError?: CreditError; fastMode?: true }, headers: Record<string, string> = {}, tool = false, claude = false): Promise<void> {
  try {
    let error = refusal.creditError ?? (needsCredits(refusal.code) ? await creditErrorFor(tenant, name, claude) : undefined);
    if (error) {
      if (refusal.fastMode) {
        // Keep the balances and top-up link from the original refusal.
        error = {
          ...error,
          needs: { ...error.needs, name: "fast mode" },
          message: `Fast mode is paid from ${error.wallet ? "top-up " : ""}credits, and you don't have enough. Top up at ${error.top_up_url}`,
        };
      }
      // A second model's caller can keep the original refusal without
      // trusting a provider's JSON or rereading balances (owner, 16 Dec 2026).
      if (res instanceof CaptureResponse) res.creditError = error;
      return fail(res, 402, error.message, headers, error.type, undefined, error);
    }
  } catch {
    return fail(res, 503, "Credits could not be read. Try again in a moment.", { ...headers, "retry-after": "3" }, "billing_unreadable");
  }
  return fail(res, 402, tool ? toolsMessage(refusal.message) : refusal.message, headers, tool ? toolRefusalCode(refusal.code) : refusal.code);
}

/** Every customer door's refusal (FOL-168; plan limits slice 1b), in one
 *  place: a blocked or busy customer as before; a NEW end customer past the
 *  plan's figure as 402 plan_limit with the `planLimit` object inside
 *  `error` (Anthropic's shape, as refusalFields gives the API's); the
 *  account's first sightings past their minute, 429; a sighting that could
 *  not be recorded or a plan that could not be read, 503; anything else is
 *  the block list unreadable, 503, as before. */
export function customerFail(res: http.ServerResponse, err: unknown, customer: string): void {
  if (err instanceof PlanLimitRefused) return fail(res, 402, err.message, {}, "plan_limit", undefined, { planLimit: err.planLimit });
  if (err instanceof CustomerRefused) return fail(res, err.status, err.message, err.retryAfter ? { "retry-after": String(err.retryAfter) } : {}, err.code);
  if (err instanceof TooManyNewCustomers) return fail(res, 429, err.message, { "retry-after": String(err.retryAfter) }, err.code);
  if (err instanceof TrackingUnavailable) return fail(res, 503, err.message, {}, err.code);
  if (err instanceof AccountGone) return fail(res, 404, err.message, {}, err.code);
  const o = err as { status?: number; code?: string; message?: string };
  if (o?.status === 503 && o.code === "billing_unreadable") return fail(res, 503, o.message ?? "the organization's plan could not be read just now — try again in a few seconds", {}, "billing_unreadable");
  return fail(res, 503, `the block list for customer ${customer} could not be read — try again in a moment`);
}

/** A refusal about what was asked, not about money: said alone, never
 *  behind "the wallet cannot pay" (FOL-591, FOL-603). */
const NOT_THE_WALLET = new Set(["model_unavailable", "plan_window_full", "unpriced_field", "server_tool", "long_cache", "unpriced_part", "unpriced_media"]);
const notTheWallet = (code: string | undefined): boolean => code !== undefined && NOT_THE_WALLET.has(code);
/** A model this install does not offer stays unoffered on the next try: a
 *  503 that says so is marked not to retry. Without it Claude Code read the
 *  503 as overloaded and retried a run's step for minutes on dev (23 Dec
 *  2026: a wallet Claude call with no Bedrock target, 3 min per attempt). */
/** The status line tells "no key set" from a bad key by these words. */
const NO_KEY_SENT = "no API key was sent";
const permanentRefusal = (code: string | undefined): Record<string, string> => code === "model_unavailable" || code === "plan_share_unset" ? { "x-should-retry": "false" } : {};

export interface GatewayWho {
  fileAccess?: FileAccess;
  keyId: string;
  /** When this request's key was read (plan limits slice 1b): an account
   *  deleted after it never has its customers recorded by this request. */
  authenticatedAt?: number;
  /** FOL-168: this key's calls must name an end customer (x-foldrun-customer). */
  requireCustomer?: boolean;
  /** An API key with no project scope: it reads GET /v1/billing's whole
   *  wallet already, so its usage answer may carry the same figures. A
   *  gateway-only key never does: it opens the model door alone, and its
   *  holder (a delegated machine) is not shown the account's money (Codex). */
  wide?: true;
  /** GET /v1/usage may show this key the plan and the balance as it does a `wide` one: the key the setup gives Claude Code
   *  (`keys create --model-access --claude-code`: an API key that opens no project and has no limit of its own). That
   *  one may spend all there is, and a refusal names both balances to it already; without them its `/usage` could
   *  only say percentages. A key made to be held (a cap, a daily or wallet limit, its own customers, some projects)
   *  is not shown them. */
  seesBalance?: true;
  tenant: string;
  grant: GatewayGrant;
  /** FOL-595: the member who pays for this key's calls (a user id): the
   *  person behind a `foldrun login` key, while still a member here
   *  (member-payer.ts). Absent for every other key: unattributed. */
  payer?: string;
}

/** The key a request carries: `x-api-key` (ANTHROPIC_API_KEY) or a Bearer
 *  token (ANTHROPIC_AUTH_TOKEN), nothing else. */
export function presentedKey(headers: http.IncomingHttpHeaders): string | null {
  return presentedKeys(headers)[0] ?? null;
}

/** Every key a request carries, `x-api-key` first. Claude Code sends both
 *  headers when it holds two credentials (a key it stored earlier as
 *  x-api-key, the foldrun setup's ANTHROPIC_AUTH_TOKEN as Bearer): a tester's
 *  setup failed 401 on the stored one (prod 2 Dec 2026 10:44Z, 10:56Z). */
export function presentedKeys(headers: http.IncomingHttpHeaders): string[] {
  const out: string[] = [];
  const x = headers["x-api-key"];
  if (typeof x === "string" && x.trim()) out.push(x.trim());
  const a = headers.authorization;
  if (typeof a === "string" && /^bearer\s+\S/i.test(a)) {
    const b = a.replace(/^bearer\s+/i, "").trim();
    if (!out.includes(b)) out.push(b);
  }
  return out;
}

/** Key lookups and "last used" go through key-cache.ts, the one the
 *  dashboard's funnel uses too (FOL-476): cached per pod for 10 s, dropped at
 *  once by LISTEN/NOTIFY on a revocation, expiry or grant change. */
export { databaseDown };
export function setGatewayTouchForTests(fn: ((id: string, at: Date, ip: string | null) => Promise<void>) | null): void {
  setKeyTouchForTests(fn ? async (rows) => { for (const r of rows) await fn(r.id, r.at, r.ip); } : null);
}
export function resetGatewayKeyCacheForTests(): void {
  resetKeyCacheForTests();
}
let batchKeyLookup = findBatchKey;
export function setGatewayBatchKeyLookupForTests(fn: typeof findBatchKey | null): void {
  batchKeyLookup = fn ?? findBatchKey;
}

export function setGatewayKeyLookupForTests(fn: Parameters<typeof setKeyLookupForTests>[0]): void {
  setKeyLookupForTests(fn);
}

/** The gateway key a request presents, live — or the refusal to send. */
/** A refused key: the status and sentence the caller gets, a reason word for
 *  the operations log, and — when the key was found (revoked, expired, not a
 *  gateway key) — whose it is, so the refusal shows on that account. */
export interface GatewayRefusal { status: number; message: string; reason: string; tenant?: string; keyId?: string }

export async function authenticate(headers: http.IncomingHttpHeaders, now = Date.now()): Promise<{ who: GatewayWho } | GatewayRefusal> {
  const got = await authenticateKeys(headers, now);
  if ("who" in got) noteMoneyScope(got.who.wide === true || got.who.seesBalance === true);
  return got;
}

async function authenticateKeys(headers: http.IncomingHttpHeaders, now: number): Promise<{ who: GatewayWho } | GatewayRefusal> {
  const keys = presentedKeys(headers);
  if (!keys.length) return { status: 401, message: NO_KEY_SENT, reason: "no_key" };
  // Both headers: the first that opens the door wins; else the refusal of
  // the first one foldrun knows (revoked, expired, no model access), else
  // unknown — never an answer that says which header held what.
  let refused: GatewayRefusal | null = null;
  for (const presented of keys) {
    const got = await authenticateOne(presented, now);
    if ("who" in got) return got;
    if (!refused || (refused.reason === "key_unknown" && got.reason !== "key_unknown")) refused = got;
  }
  return refused!;
}

async function authenticateOne(presented: string, now: number): Promise<{ who: GatewayWho } | GatewayRefusal> {
  const record = await cachedKeyByHash(crypto.createHash("sha256").update(presented).digest("hex"), now);
  return authenticateRecord(record, now);
}

/** GatewayWho.seesBalance, from the key as it is stored. */
function seesBalance(record: ApiKeyRow, grant: GatewayGrant): boolean {
  if (record.purpose !== undefined || record.scope || record.workspaces == null) return false;
  // A wallet budget of 0 is "the plan alone" (its answer says so); 100000 is how a key made without one may be stored.
  const budget = grant.walletUsd ?? 0;
  return record.workspaces.length === 0 && !record.requireCustomer && grant.capUsd == null && grant.dailyUsd == null && (budget === 0 || budget >= 100_000);
}

async function authenticateRecord(record: ApiKeyRow | null, now: number): Promise<{ who: GatewayWho } | GatewayRefusal> {
  if (!record) return { status: 401, message: "invalid API key", reason: "key_unknown" };
  if (record.revokedAt) return { status: 401, message: "API key revoked", reason: "key_revoked", tenant: record.tenant, keyId: record.id };
  if (record.expiresAt && Date.parse(record.expiresAt) <= now) return { status: 401, message: `API key expired on ${record.expiresAt.slice(0, 10)} — mint a new one`, reason: "key_expired", tenant: record.tenant, keyId: record.id };
  // A key with a model grant opens this door: a gateway key (which opens
  // nothing else — the web funnel refuses it), or an API key given model
  // access when it was made (one key, 22 Nov 2026: `foldrun login`, or a CI
  // key with { models }). An API key without that grant, and an A2A key,
  // are refused here, not honoured — each keeps exactly its old reach.
  const grant = modelGrantOf(record);
  if (!grant) {
    if (record.purpose === undefined && !record.scope) return { status: 403, message: "this API key has no model access — make one with it on the API keys page or with `foldrun keys create <label> --model-access`", reason: "no_model_grant", tenant: record.tenant, keyId: record.id };
    return { status: 403, message: "this key cannot call models — create an API key with model access", reason: "not_gateway_key", tenant: record.tenant, keyId: record.id };
  }
  // A suspended or paused account's keys are held, not only its new runs
  // (FOL-237): from the pod's snapshot of the operator records, no query.
  const halt = await accountHalt(record.tenant);
  if (halt) return { status: 423, message: `this organization is ${halt.kind === "suspended" ? "suspended" : "paused"}, so its keys do not work. ${halt.kind === "suspended" ? "Contact support" : "An admin can resume it under Settings"}`, reason: halt.kind === "suspended" ? "account_suspended" : "account_paused", tenant: record.tenant, keyId: record.id };
  noteKeyTouch(record, null, now);
  const payer = await payerOfKey(record);
  const fileAccess = record.purpose === undefined ? { workspaces: record.workspaces ?? null, mayReadMarked: record.role !== "viewer", mayWrite: record.role !== "viewer" } : undefined;
  return { who: { authenticatedAt: now, keyId: record.id, tenant: record.tenant, grant, ...(record.requireCustomer ? { requireCustomer: true } : {}), ...(record.purpose === undefined ? { fileAccess } : {}), ...(record.purpose === undefined && !record.scope && record.workspaces == null ? { wide: true as const } : {}), ...(seesBalance(record, grant) ? { seesBalance: true as const } : {}), ...(payer ? { payer } : {}) } };
}

async function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<Buffer | "too-large"> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += (c as Buffer).length;
    if (size > max) { req.resume(); return "too-large"; }
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

/** What a gateway key has spent, as charged: its finished calls, never an
 *  open call's hold (FOL-588), as the API keys page shows. Its limits are
 *  checked in reserveCall, which counts holds too. */
export interface GatewayUsage {
  metered: boolean;
  capUsd: number | null;
  dailyUsd: number | null;
  spentUsd: number;
  todayUsd: number;
  /** The UTC day `todayUsd` and the daily limit count. */
  day: string;
  /** A login key's usage limits, where they are kept (14 Nov 2026): per
   *  window, the part used (null: counted, no limit) and when it starts
   *  again. Percentages only: what stands behind them is the operator's. */
  limits?: { name: string; percent: number | null; resetsAt: string }[];
  /** The account's live plan by name ("Pro"), for a key that sees the whole account. */
  plan?: string;
  /** What the account may still spend, as the wallet shows it: top-ups plus
   *  the plan's credit left. Only for a key that sees the whole account (a
   *  project-scoped one is not shown the account's money, as on the dashboard). */
  leftUsd?: number;
  /** The plan's windows: with a plan credit, only the caps that hold it
   *  (`capped`); without one, the plan's own allowance per window. */
  caps?: { name: string; percent: number; resetsAt: string; capped?: true }[];
  /** False when the plan has no room now. */
  room?: boolean;
  /** With no room: the wallet would pay a call now. */
  extraUsage?: boolean;
  /** This key is set to the plan alone: the wallet does not pay its calls. */
  walletOff?: true;
  /** billing.credits_per_usd: amounts on the line are in credits when set. */
  creditsPerUsd?: number;
  /** The plan's subscription credit (Claude messages only): never part of
   *  `leftUsd`, which pays everything else. Two balances, shown as two. */
  subscriptionCredit?: { leftUsd: number; ofUsd: number; resetsAt: string };
  /** Where this organization tops up. */
  topUpUrl?: string;
  /** One wallet, everything in credits; absent on the old terms (OneWallet).
   *  Only for a key that sees the account's money, as `leftUsd`. */
  wallet?: import("./billing.ts").OneWallet;
}

/** Usage answers are kept this long per key and pod: Claude Code redraws its
 *  status line after every message, and the line needs no fresher number. */
const USAGE_CACHE_MS = 5_000;
const usageCache = new Map<string, { at: number; usage: GatewayUsage }>();
/** For tests: forget every cached answer. */
export function resetGatewayUsageCacheForTests(): void {
  usageCache.clear();
  accountLineCache.clear();
}

/** One key, whatever made it (owner, 2 Dec 2026: "one api key to every
 *  where disregarding where it was generated from"): a key minted in the
 *  dashboard, by `foldrun login` or by the setup script is served the same
 *  way once its account is on its Claude subscription — the login pool,
 *  then the platform's key on the plan, then the wallet — and is paid and
 *  shown as the plan's. A key that serves end customers, or a call that
 *  names one, stays metered on its own. From the route's snapshot (a few
 *  seconds old): for what is shown, and where a fresh read follows. */
function onPlanKey(who: GatewayWho, customer?: string): boolean {
  if (who.grant.credential === "login") return true;
  if (who.requireCustomer || customer || ownModelKeysOn()) return false;
  return accountRouteFn(who.tenant, { provider: "anthropic" }).kind === "login";
}

/** The same with the plan read now: before a key's own limits are set
 *  aside for a call, so a plan that lapsed does not leave a wallet-only
 *  key's call without them (Codex review). Fails closed: a read that fails
 *  keeps the key's limits. (billing's own plan read may be ~10 s old.) */
async function onPlanKeyNow(who: GatewayWho, customer?: string): Promise<boolean> {
  if (who.grant.credential === "login") return true;
  if (!onPlanKey(who, customer)) return false;
  return planNowFn(who.tenant).catch(() => false);
}

/** Whether the account holds a live plan, read now; false when unread. */
let planNowFn: (tenant: string) => Promise<boolean> = async (tenant) => {
  const read = billing().livePlan;
  return read ? Boolean(await read(tenant)) : false;
};
export function setGatewayPlanNowForTests(fn: ((tenant: string) => Promise<boolean>) | null): void {
  planNowFn = fn ?? (async (tenant) => {
    const read = billing().livePlan;
    return read ? Boolean(await read(tenant)) : false;
  });
}

/** Who pays a key's platform-tool call made outside the gateway (FOL-569: POST /v1/extract on the web): the key's
 *  own job and limits, as its tool calls here (keyPayerOf). */
export const toolPayerOfKey = (who: GatewayWho, customer?: string): Promise<CallWho> => keyPayerOf(who, customer);

/** Tests: who pays a key's tool call (keyPayerOf). */
export const keyPayerOfForTests = (who: GatewayWho, customer?: string) => keyPayerOf(who, customer);

/** A key's own limits for the meter, as written on it. */
function writtenLimitsOf(who: GatewayWho): { capUsd: number | null; dailyUsd: number | null; walletUsd?: number } {
  return { capUsd: who.grant.capUsd ?? null, dailyUsd: who.grant.dailyUsd ?? null, ...(who.grant.credential === "account" && typeof who.grant.walletUsd === "number" ? { walletUsd: Math.max(0, who.grant.walletUsd) } : {}) };
}

/** A subscriber's key's limits: none in dollars (subscription LOCK, owner
 *  26 Nov 2026: nothing asks a subscriber for a key with a dollar amount) —
 *  the plan's credit, then the wallet's money and its monthly pay-as-you-go
 *  limit bind every call alike; a dollar cap written on the key before is
 *  not read. A key set to the plan alone (walletUsd 0) keeps that: it is a
 *  choice not to let the wallet pay, not an amount (Codex review). */
function planKeyLimitsOf(who: GatewayWho): { capUsd: null; dailyUsd: null; walletUsd?: number } {
  return { capUsd: null, dailyUsd: null, ...(who.grant.credential === "account" && who.grant.walletUsd === 0 ? { walletUsd: 0 } : {}) };
}

/** Who pays a tool call (browse, docs, code, review) of a key: a
 *  subscriber's key as a login key's tools are (loginTools), with no dollar
 *  limit of its own; any other key on its own job and limits. */
async function keyPayerOf(who: GatewayWho, customer: string | undefined): Promise<CallWho> {
  const base = { tenant: who.tenant, kind: "coding" as const, job: meterJobOf(who.keyId, who.grant), ...(customer ? { customer } : {}), ...(who.payer ? { payer: who.payer } : {}) };
  if (await onPlanKeyNow(who, customer)) return loginTools({ ...base, jobLimits: who.grant.credential === "login" ? writtenLimitsOf(who) : planKeyLimitsOf(who) });
  return { ...base, jobLimits: writtenLimitsOf(who), ...cloudPayerMark(who.tenant) };
}

/** The account's figures for the status line, kept per account this long:
 *  they read the ledger, and the line needs no fresher number. */
const ACCOUNT_LINE_MS = 30_000;
const accountLineCache = new Map<string, { at: number; v: AccountLine | null }>();
type AccountLine = Pick<GatewayUsage, "plan" | "leftUsd" | "caps" | "room" | "extraUsage" | "subscriptionCredit" | "topUpUrl" | "wallet">;

/** The console's credits rate, as every other surface reads it (index.ts creditsPerUsd). */
function creditsRate(): number | undefined {
  const v = setting("billing.credits_per_usd");
  if (typeof v === "number" && v > 0) return v;
  const c = billing().meterRates?.()?.creditUsd;
  return typeof c === "number" && c > 0 ? Math.round((1 / c) * 1e6) / 1e6 : undefined;
}

/** Tests: the rate the line uses here (the hosted build has one, the public none). */
export const usageCreditsRateForTests = (): number | undefined => creditsRate();

/** The plan, the money left and the caps, as the wallet and the plan page
 *  show them; null where billing does not give them or they cannot be read
 *  (the line then says what it said before). */
async function accountLineOf(tenant: string, now: number): Promise<AccountLine | null> {
  const hit = accountLineCache.get(tenant);
  if (hit && now - hit.at < ACCOUNT_LINE_MS) return hit.v;
  const b = billing();
  let v: AccountLine | null = null;
  // The light read made for this (no ledger; Codex): the database's balance
  // sum, the live plan and its allowance.
  if (b.walletLine && b.enabled()) {
    try {
      const w = await b.walletLine(tenant);
      if (w) {
        const caps = w.windows
          .filter((x) => (w.creditSet ? x.capped === true : true) && typeof x.usedPct === "number")
          .map((x) => ({ name: x.name, percent: Math.min(100, x.usedPct as number), resetsAt: x.resetsAt, ...(x.capped ? { capped: true as const } : {}) }));
        v = {
          ...(w.plan ? { plan: w.plan } : {}),
          // One wallet: both kinds of credits are one balance.
          leftUsd: w.wallet ? w.wallet.leftCredits / (creditsRate() ?? 100) : Math.max(0, w.totalUsd),
          ...(caps.length ? { caps } : {}),
          // Room only where billing said it (a subscriber); else nothing claimed (Codex).
          ...(w.room !== null ? { room: w.room, extraUsage: w.payg } : {}),
          ...(w.credit && !w.wallet ? { subscriptionCredit: { leftUsd: w.credit.leftUsd, ofUsd: w.credit.usd, resetsAt: w.credit.endsAt } } : {}),
          ...(w.topUpUrl ? { topUpUrl: w.topUpUrl } : {}),
          ...(w.wallet ? { wallet: w.wallet } : {}),
        };
      }
    } catch (err) {
      opsError("gateway.usage_account_not_read", err);
    }
  }
  if (accountLineCache.size >= 10_000) accountLineCache.clear();
  accountLineCache.set(tenant, { at: now, v });
  return v;
}

export async function usageOf(who: GatewayWho, now = new Date()): Promise<GatewayUsage> {
  const rate = creditsRate();
  const own = { ...(await keyUsageOf(who, now)), ...(rate ? { creditsPerUsd: rate } : {}) };
  if (!who.wide && !who.seesBalance) return own;
  const acct = await accountLineOf(who.tenant, now.getTime());
  if (!acct) return own;
  // A key set to the plan alone (walletUsd 0) is not carried by the wallet:
  // the money is shown, and that this key does not spend it (Codex).
  const planOnly = who.grant.walletUsd === 0;
  return { ...own, ...acct, ...(planOnly ? { extraUsage: false, walletOff: true } : {}) };
}

async function keyUsageOf(who: GatewayWho, now: Date): Promise<GatewayUsage> {
  const day = dayOf(now);
  // A login key runs on the operator's Claude login: nothing is metered.
  // So does any key of an account on its subscription (onPlanKey).
  if (onPlanKey(who)) {
    const share = await loginPoolFn()?.shareOf({ tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan }, now).catch((err) => void opsError("gateway.login_share_not_read", err));
    const limits = share?.windows.map((w) => ({ name: w.name, percent: w.share !== null && w.share > 0 ? Math.min(100, Math.floor((w.used / w.share) * 100)) : null, resetsAt: w.resetsAt }));
    return { metered: false, capUsd: null, dailyUsd: null, spentUsd: 0, todayUsd: 0, day, ...(limits ? { limits } : {}) };
  }
  const hit = usageCache.get(who.keyId);
  if (hit && now.getTime() - hit.at < USAGE_CACHE_MS && hit.usage.day === day) return hit.usage;
  const job = meterJobOf(who.keyId, who.grant);
  const m = chargeMargin();
  // Finished calls only: an open call's hold (its worst case, $1–2 for a
  // Claude Code call) is not spent, and counted it made the line jump down
  // as calls closed (FOL-588). Limits are held in reserveCall, not here.
  const [spentUsd, todayUsd] = await Promise.all([spentByJob(who.tenant, job, undefined, m, { finished: true }), spentByJob(who.tenant, job, day, m, { finished: true })]);
  const usage: GatewayUsage = { metered: true, capUsd: who.grant.capUsd ?? null, dailyUsd: who.grant.dailyUsd ?? null, spentUsd, todayUsd, day };
  if (usageCache.size >= 10_000) usageCache.clear();
  usageCache.set(who.keyId, { at: now.getTime(), usage });
  return usage;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
/** An amount as the line shows it: credits when the console sets a rate, else dollars. */
const amountOf = (n: number, rate: number | undefined, down = false) => {
  if (!rate) return usd(n);
  const c = n * rate;
  return `${(down ? Math.floor(c + 1e-9) : Math.round(c)).toLocaleString("en-US")} credits`;
};
/** "312 of 2,000 credits", or "$3.12 of $20.00" with no rate. */
const amountOfMost = (n: number, most: number, rate: number | undefined) =>
  rate ? `${Math.round(n * rate).toLocaleString("en-US")} of ${amountOf(most, rate)}` : `${usd(n)} of ${usd(most)}`;
const WINDOW_WORD: Record<string, string> = { week: "weekly cap", month: "monthly cap" };

/** One line for Claude Code's status line. A key that sees the whole account:
 *  `foldrun · Pro · 12,400 credits left · weekly cap 40%`; else what the key
 *  itself may spend: `foldrun · 312 credits of 2,000 · today 110 of 500`. */
export function usageLine(u: GatewayUsage, brand: Brand = "foldrun"): string {
  const name = BRAND_NAMES[brand];
  const rate = u.creditsPerUsd;
  if (u.leftUsd !== undefined) {
    const parts = [name];
    if (u.plan) parts.push(u.plan);
    // No room in the plan, said first (a narrow status line cuts the end): a
    // stop, or the wallet carrying on with pay as you go (Codex).
    const planStop = u.room === false && !u.extraUsage;
    if (u.wallet) {
      // One wallet: which limit is full, and that top-up goes on.
      const w = u.wallet;
      if (w.limitReached) parts.push(`${w.limitReached === "week" ? "weekly limit reached" : "this period's credits used"}${w.paidFrom === "top_up" && !u.walletOff ? " · top-ups pay" : ""}`);
      parts.push(`${amountOf(u.leftUsd, rate, true)} left`);
      if (w.week && w.week.ofCredits > 0 && !w.limitReached) parts.push(`weekly limit ${Math.min(100, Math.floor(((w.week.ofCredits - w.week.leftCredits) / w.week.ofCredits) * 100))}%`);
    } else {
      if (u.room === false && u.extraUsage) parts.push("plan used up · pay as you go");
      // The plan's limit (a wallet-only model may still run on top-ups) (Codex).
      if (planStop) parts.push("plan limit reached");
      parts.push(`${amountOf(u.leftUsd, rate, true)} left`);
    }
    if (u.walletOff) parts.push("this key: plan only");
    for (const w of u.wallet ? [] : u.caps ?? []) parts.push(`${w.capped ? WINDOW_WORD[w.name] ?? w.name : w.name} ${w.percent}%`);
    if (u.metered) {
      if (u.capUsd !== null || u.dailyUsd !== null) parts.push(`this key ${u.capUsd !== null ? amountOfMost(u.spentUsd, u.capUsd, rate) : `${amountOf(u.spentUsd, rate)} spent`}`);
      if (u.dailyUsd !== null) parts.push(`today ${amountOfMost(u.todayUsd, u.dailyUsd, rate)}`);
    }
    const keyReached = u.metered && ((u.capUsd !== null && u.spentUsd >= u.capUsd) || (u.dailyUsd !== null && u.todayUsd >= u.dailyUsd));
    // Whether the plan binds is billing's own answer (room, pay as you go),
    // never a rounded percentage, nor the pool's windows: for a bought plan
    // they are the whole account's, which caps already shows (Codex).
    const reached = !planStop && keyReached;
    return `${parts.join(" · ")}${reached ? " · limit reached" : ""}`;
  }
  if (!u.metered) {
    // A share that is kept: each window's part used, `limit reached` at 100%.
    const parts = (u.limits ?? []).filter((w) => w.percent !== null).map((w) => ({ name: w.name, pct: w.percent as number }));
    if (!parts.length) return `${name} · included in your plan`;
    return `${name} · ${parts.map((x) => `${x.name} ${Math.min(x.pct, 100)}%`).join(" · ")}${parts.some((x) => x.pct >= 100) ? " · limit reached" : ""}`;
  }
  const all = u.capUsd === null ? `${amountOf(u.spentUsd, rate)} spent` : amountOfMost(u.spentUsd, u.capUsd, rate);
  const today = u.dailyUsd === null ? `today ${amountOf(u.todayUsd, rate)}` : `today ${amountOfMost(u.todayUsd, u.dailyUsd, rate)}`;
  const reached = (u.capUsd !== null && u.spentUsd >= u.capUsd) || (u.dailyUsd !== null && u.todayUsd >= u.dailyUsd);
  return `${name} · ${all} · ${today}${reached ? " · limit reached" : ""}`;
}

/** A refused key, in a few words for the status line. */
export function refusalLine(status: number, message: string, brand: Brand = "foldrun"): string {
  const name = BRAND_NAMES[brand];
  if (status === 403 && /no model access/.test(message)) return `${name} · key has no model access`;
  if (status === 403) return `${name} · key cannot call models`;
  if (/revoked/.test(message)) return `${name} · key revoked`;
  if (/expired/.test(message)) return `${name} · key expired`;
  if (message === NO_KEY_SENT || /^send your (foldrun|CloudAgent) gateway key/.test(message)) return `${name} · no key set`;
  if (status === 401) return `${name} · key not valid`;
  if (status === 429) return `${name} · usage asked too often`;
  return `${name} · usage not available`;
}

/** The most usage answers one key gets a minute, apart from its call rate:
 *  a status line must never use up the rate its calls need. */
const USAGE_RPM = 120;

/** GET /v1/usage: what the presenting key has spent and may spend. JSON, or
 *  with `?format=line` the one line a status line prints — refusals too, so
 *  a plain curl shows "key revoked" rather than an error body. */
async function usageRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const line = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("format") === "line";
  const refuse = (status: number, message: string, extra: Record<string, string> = {}, reason?: string) => {
    if (!line) return fail(res, status, message, extra, reason);
    const who = callers.get(res);
    opsLog(status >= 500 ? "error" : "warn", "gateway.refused", { surface: "usage", status, reason: reason ?? REASONS[status] ?? "refused", tenant: who?.tenant, key: who?.key });
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra });
    res.end(refusalLine(status, message, brandOf(res)) + "\n");
  };
  if (!keyLookupReplaced() && !databaseEnabled()) return refuse(503, "the service could not answer just now. Try again in a few seconds");
  let u: GatewayUsage;
  try {
    const auth = await inOrgBrand(res, authenticate(req.headers));
    if ("status" in auth) {
      noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "usage" });
      return refuse(auth.status, auth.message, {}, auth.reason);
    }
    noteCaller(res, { tenant: auth.who.tenant, key: auth.who.keyId, surface: "usage" });
    const rate = await rateLimit(`gwu:${auth.who.keyId}`, USAGE_RPM, 60);
    if (!rate.allowed) return refuse(429, `usage is answered ${USAGE_RPM} times a minute per key — ask less often`, { "retry-after": String(rate.retryAfter) });
    u = await usageOf(auth.who);
  } catch (err) {
    // JSON goes to the server's own handler; a status line still gets a line,
    // never an error object (Codex review, 11 Nov 2026).
    if (!line) throw err;
    const down = databaseDown(err);
    if (!down) opsError("gateway.usage_failed", err);
    return refuse(down ? 503 : 500, "usage not available", down ? { "retry-after": "5" } : {});
  }
  if (line) {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    return void res.end(usageLine(u, brandOf(res)) + "\n");
  }
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ ...u, brand: BRAND_NAMES[brandOf(res)] }));
}

/** Recordings one key may send a minute: `/talk` is a person speaking, so
 *  a few a minute is plenty, and each holds a Whisper pod for seconds. */
const TRANSCRIBE_RPM = 30;

/** POST /v1/transcribe?lang=auto|fa|en|…: a WAV (PCM 16-bit, 16 kHz,
 *  mono, at most TRANSCRIBE_MAX_SECONDS) in, `{text, language, model,
 *  seconds}` out. Keys with model access share the same rate, concurrency and extract media price. */
async function transcribeRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let gone = false;
  // A caller gone stops the work it asked for: the Whisper call is aborted
  // and no second (Persian) pass starts.
  const cancel = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      gone = true;
      cancel.abort();
    }
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const lang = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("lang") ?? "auto";
  const bad = langProblem(lang);
  if (bad) return fail(res, 400, bad);
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "transcribe" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "transcribe" });
  // The end customer (FOL-168), checked before the key's buckets as on
  // /v1/messages: a blocked or busy customer never spends the key's
  // allowance, and a block list that cannot be read refuses.
  let customer: string | undefined;
  let customerHeld: { release: () => Promise<void> } | null = null;
  const rawCustomer = req.headers["x-foldrun-customer"];
  // A key that requires one refuses a recording that names none, as a call does.
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  if (rawCustomer !== undefined) {
    const v = Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer;
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    try {
      customerHeld = await admitCustomerCall(who.tenant, v as string, takeSlot, who.authenticatedAt);
      customer = v as string;
    } catch (err) {
      return customerFail(res, err, v as string);
    }
  }
  try {
    if (gone || res.destroyed) return;
    const rate = await rateLimit(`gwt:${who.keyId}`, TRANSCRIBE_RPM, 60);
    if (!rate.allowed) return fail(res, 429, `this key may send ${TRANSCRIBE_RPM} recordings a minute — wait a moment`, { "retry-after": String(rate.retryAfter) });
    const slot = await takeSlot(who.keyId, limits().concurrency);
    if (!slot.ok) return fail(res, 429, `this key already has ${limits().concurrency} calls open at once`, { "retry-after": "2" }, "too_many_open");
    // Held until the transcription settles, not until the caller leaves: a
    // caller that sends and hangs up must not free its slot while Whisper
    // still works on what it sent.
    try {
      if (gone || res.destroyed) return;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > TRANSCRIBE_MAX_BYTES) return fail(res, 413, `a recording is at most ${TRANSCRIBE_MAX_SECONDS} s of 16 kHz mono WAV`);
        chunks.push(c as Buffer);
      }
      const started = Date.now();
      try {
        const wav = Buffer.concat(chunks);
        const { seconds } = validateRecording(wav);
        const prices = extractPrices();
        const usd = prices ? extractCost({ pages: 0, scannedPages: 0, seconds }, prices) : 0;
        if (usd === "unpriced") return fail(res, 503, "audio extraction is not available yet", {}, "not_priced");
        const held = usd > 0
          ? await toolPayerOf(who, customer)
            .then((payer) => holdPricedExtract(payer, null, usd))
            .catch(() => ({ ok: false as const, message: "the meter did not answer", status: 503, code: "unavailable" }))
          : null;
        if (held && !held.ok) {
          if (held.status === 402 || held.status === undefined) return paymentFail(res, who.tenant, "transcribe", held, {}, true);
          return fail(res, held.status, toolsMessage(held.message), {}, held.code);
        }
        let charged = 0;
        const beat = held ? setInterval(() => void held.touch().catch(() => undefined), 60_000) : null;
        beat?.unref();
        let t: Awaited<ReturnType<typeof transcribe>>;
        try {
          if (gone || res.destroyed) return;
          t = await transcribe(wav, lang, process.env, cancel.signal, who.tenant);
          charged = usd;
        } finally {
          if (beat) clearInterval(beat);
          await held?.settle(charged);
        }
        opsLog("info", "gateway.transcribed", { tenant: who.tenant, key: who.keyId, secs: t.seconds, model: t.model, kind: t.language, ms: Date.now() - started });
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(t));
      } catch (err) {
        if (err instanceof TranscribeError) return fail(res, err.status, err.message);
        opsError("gateway.transcribe_failed", err, { tenant: who.tenant });
        return fail(res, 500, "the recording could not be transcribed");
      }
    } finally {
      await slot.release();
    }
  } finally {
    await customerHeld?.release();
  }
}

/** What a browse job's error is as an HTTP status on the laptop route. */
const BROWSE_STATUS: Record<string, number> = { duplicate: 409, invalid_tool_input: 400, too_many_requests: 429, timeout: 504, outcome_unknown: 502, url_not_accessible: 502, screenshot_too_large: 413, unavailable: 503 };

/** POST /v1/browse (FOL-313, FOL-304): `{url, steps?, mode?}` in —
 *  the same typed input as web_browse — `{url, text}` or `{url, screenshot}`
 *  out. One page in a cloud browser (a single-use pod run by the worker),
 *  for the laptop's browser=cloud. Priced by the browser-minute at the
 *  operator's price (pricing.tool_web_browse_minute, one minute at least), paid from
 *  credits as a /v1/messages tool call is, and
 *  charged only when the page came back. */
async function browseRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cancel = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) cancel.abort();
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "browse" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "browse" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 64 * 1024) return fail(res, 413, "a browse request is at most 64 KB");
    chunks.push(c as Buffer);
  }
  // Decoded once, so a character split between chunks stays whole (Codex).
  const raw = Buffer.concat(chunks).toString("utf8");
  let body: unknown;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return fail(res, 400, "the body is JSON: {url, steps?, mode?}");
  }
  const checked = checkBrowseInput(body);
  // A check's message may quote the caller's own names: kept as written (Codex r2).
  if ("error" in checked) return fail(res, 400, checked.message, {}, checked.error, undefined, undefined, { verbatim: true });
  // Idempotency-Key (Codex): a retry of a call already made gets that
  // call's answer, never a second browser and never a second charge.
  const rawIdem = req.headers["idempotency-key"];
  const invocation = typeof rawIdem === "string" ? rawIdem.trim() : undefined;
  if (invocation !== undefined && !/^[\x21-\x7e]{1,255}$/.test(invocation)) return fail(res, 400, "Idempotency-Key is 1–255 visible characters");
  // The end customer (FOL-168), as on /v1/messages: required where the key
  // says so, checked against the block list, held while the call runs.
  const rawCustomer = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  let customer: string | undefined;
  let customerHeld: { release: () => Promise<void> } | null = null;
  if (rawCustomer !== undefined) {
    const v = Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer;
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    try {
      customerHeld = await admitCustomerCall(who.tenant, v as string, takeSlot, who.authenticatedAt);
    } catch (err) {
      return customerFail(res, err, v as string);
    }
    customer = v as string;
  }
  let keep: ReturnType<typeof jsonKeepAlive> | null = null;
  try {
    // Bound to the key and the customer: another key's or customer's call
    // with the same Idempotency-Key is its own, never this one's answer.
    const bound = invocation ? `laptop|${who.keyId}|${customer ?? ""}|${invocation}` : undefined;
    // A retry is answered from the first call before any hold (Codex): an
    // answer already paid for is never refused for budget, nor charged again.
    // FOL-719: kept alive from here, so a retry that waits for the first
    // call's cold start is not silent either.
    keep = wantsKeepAlive(req) ? jsonKeepAlive(res) : null;
    // A caller without a kept-alive reply waits at most LEGACY_WAIT_MS in
    // all, the replay lookup and its own call together: either may join a
    // kept-alive call's long start.
    const short = keep ? null : AbortSignal.timeout(LEGACY_WAIT_MS);
    if (bound) {
      const answer = await replayBrowse(who.tenant, bound, checked.input, short ? AbortSignal.any([cancel.signal, short]) : cancel.signal);
      if (answer) {
        // Only a wait the bound cut off is "still running"; an answer that ended as it fired is the answer (Codex).
        if (!answer.ok && answer.interrupted && short?.aborted && !cancel.signal.aborted) return fail(res, 504, "the first call with this Idempotency-Key is still running — ask again in a minute", {}, "timeout");
        if (!answer.ok) return fail(res, BROWSE_STATUS[answer.error] ?? 502, answer.message, {}, answer.error);
        const headers = { "content-type": "application/json", "cache-control": "no-store", "idempotent-replayed": "true" };
        if (keep) return keep.reply(200, headers, JSON.stringify(answer.result));
        res.writeHead(200, headers);
        return void res.end(JSON.stringify(answer.result));
      }
    }
    await browseCall(res, who, checked.input, customer, bound, cancel.signal, keep, short);
  } finally {
    keep?.stop();
    await customerHeld?.release();
  }
}

/** Who pays a tool route's call (POST /v1/browse, POST /v1/docs): the key's own job and limits, as its model calls;
 *  tools spend credits even on a login key. */
function toolPayerOf(who: Extract<Awaited<ReturnType<typeof authenticate>>, { who: unknown }>["who"], customer: string | undefined): Promise<CallWho> {
  return keyPayerOf(who, customer);
}

/** The caller of POST /v1/browse reads a 200 whose body may be an error
 *  object (FOL-719): `Foldrun-Keepalive: json`. Then its browse may wait the
 *  whole start allowance for a cold machine, the reply kept alive with
 *  whitespace; without it, the one 45 s deadline, so an older client never
 *  reads an error as a page. */
/** The longest a POST /v1/browse without a kept-alive reply waits: its own
 *  job's whole life (45 s, plus the waiter's 5 s grace), under Cloudflare's
 *  100 s quiet cut; never a kept-alive call's two-minute start it joined. */
const LEGACY_WAIT_MS = BROWSE_LIMITS.deadlineMs + 10_000;

export function wantsKeepAlive(req: http.IncomingMessage): boolean {
  const v = req.headers["foldrun-keepalive"];
  return (Array.isArray(v) ? v : [v ?? ""]).some((x) => x.trim().toLowerCase() === "json");
}

async function browseCall(res: http.ServerResponse, who: Extract<Awaited<ReturnType<typeof authenticate>>, { who: unknown }>["who"], input: BrowseInput, customer: string | undefined, invocation: string | undefined, signal: AbortSignal, keep: ReturnType<typeof jsonKeepAlive> | null = null, short: AbortSignal | null = keep ? null : AbortSignal.timeout(LEGACY_WAIT_MS)): Promise<void> {
  const rate = await rateLimit(`gwb:${who.keyId}`, 30, 60);
  if (!rate.allowed) return fail(res, 429, "this key may open 30 pages a minute in the cloud browser — wait a moment", { "retry-after": String(rate.retryAfter) });
  if (signal.aborted) return;
  const reply = (answer: Extract<Awaited<ReturnType<typeof runBrowse>>, { ok: true }>) => {
    opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: "browse", count: 1, provider: "foldrun-browser", streaming: false });
    const headers = { "content-type": "application/json", "cache-control": "no-store", ...(answer.replayed ? { "idempotent-replayed": "true" } : {}) };
    if (keep) keep.reply(200, headers, JSON.stringify(answer.result));
    else {
      res.writeHead(200, headers);
      res.end(JSON.stringify(answer.result));
    }
  };
  // The meter's own answer kept (FOL-784): one that did not answer or could not read the account is a 503 to retry,
  // a key's or account's limit a 429, money a 402 with its code (wallet_only_unfunded where it is the top-ups').
  const held = await holdToolCall(await toolPayerOf(who, customer), "web_browse", "anthropic").catch(() => ({ ok: false as const, message: "the meter did not answer", status: 503 }));
  if (!held.ok) {
    const status = held.status === 503 || held.status === 429 ? held.status : 402;
    if (status === 402) return paymentFail(res, who.tenant, "web_browse", held, {}, true);
    // A limit's 429 says which limit and when it resets in its own words (a key's day, a lifetime budget): no short
    // retry is offered for it (Codex); only a meter that did not answer is a moment's wait.
    if (status === 429) return fail(res, 429, toolsMessage(held.message), {}, "too_many_requests");
    return fail(res, 503, `${toolsMessage(held.message)} — try again in a moment`, { "retry-after": "5" }, "unavailable");
  }
  let ok = false;
  try {
    // A JSON reply sends nothing until the end: unless the caller reads a
    // kept-alive reply (wantsKeepAlive), no start allowance, the one 45 s
    // deadline as before FOL-718, under Cloudflare's 100 s quiet cut.
    // Without one, the wait is bounded (short): a duplicate that lost the
    // queue insert waits on the winner, which may be a kept-alive call's start.
    const answer = await runBrowse({ tenant: who.tenant, keyId: who.keyId, input, ...(invocation ? { invocation } : {}), signal: short ? AbortSignal.any([signal, short]) : signal, ...(keep ? {} : { startMs: BROWSE_LIMITS.quietStartMs }) });
    // A call that may have run stays unknown, never a "try again" (Codex).
    if (!answer.ok && answer.interrupted && answer.error !== "outcome_unknown" && short?.aborted && !signal.aborted) return fail(res, 504, "the browser call did not answer in time — if it had an Idempotency-Key, the same key answers it once it is done", {}, "timeout");
    if (!answer.ok) return fail(res, BROWSE_STATUS[answer.error] ?? 502, answer.message, answer.why?.retry_after ? { "retry-after": String(answer.why.retry_after) } : {}, answer.error);
    // A replay was charged when it first ran.
    ok = !answer.replayed;
    reply(answer);
  } finally {
    await held.close(ok).catch((err) => opsError("gateway.tool_charge_failed", err, { tenant: who.tenant, kind: "web_browse" }));
  }
}

/** What a review's refusal is as an HTTP status on the laptop route. */
const UNSENT_STATUS: Record<string, number> = {
  ...Object.fromEntries(Object.keys(SECOND_LIMITS).map((code) => [code, 402])),
  payment_required: 402, wallet_only_unfunded: 402, too_many_requests: 429, model_not_allowed: 400, prompt_blocked: 400,
};
const REVIEW_STATUS: Record<string, number> = { ...UNSENT_STATUS, invalid_tool_input: 400, input_too_long: 413, unavailable: 503 };
/** A review request may weigh this much: the diff and files are capped at REVIEW_INPUT_MAX characters inside it. */
const REVIEW_BODY_MAX = 1024 * 1024;

/** POST /v1/review (FOL-417): `{diff, files?, instructions?, model?,
 *  against?, max_tokens?}` in — the review a model of another provider makes
 *  of the change — `{model, summary, findings, dropped, usage}` out. The
 *  laptop's door for foldrun code's local review: koder gathers the diff
 *  itself, so its own model never has to write the patch out as tokens. The
 *  same reviewer, prompt, checks and meter as the code_review server tool.
 *  `model` names the reviewer; or `against` names the caller's own provider
 *  and the console's pair answers. An Idempotency-Key replays a finished
 *  review free. */
async function reviewRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cancel = new AbortController();
  let gone = false;
  res.on("close", () => {
    if (!res.writableFinished) {
      gone = true;
      cancel.abort();
    }
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "review" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "review" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > REVIEW_BODY_MAX) return fail(res, 413, `a review request is at most ${REVIEW_BODY_MAX / 1024 / 1024} MB`, {}, "input_too_long");
    chunks.push(c as Buffer);
  }
  let body: Record<string, unknown>;
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    body = v as Record<string, unknown>;
  } catch {
    return fail(res, 400, "the body is JSON: {diff, files?, instructions?, model? | against?, max_tokens?}", {}, "invalid_tool_input");
  }
  // Who reviews: a model named `provider/model`, or the console's pair for the caller's own provider.
  const model = body.model;
  const against = body.against;
  if (model !== undefined && (typeof model !== "string" || !providerOfModel(model) || !model.includes("/"))) return fail(res, 400, "model is written provider/model, e.g. openai/<model>", {}, "invalid_tool_input");
  if (against !== undefined && (typeof against !== "string" || !(against in SUPPLY_PROVIDERS))) return fail(res, 400, `against names the provider of the model that wrote the change: ${Object.keys(SUPPLY_PROVIDERS).join(", ")}`, {}, "invalid_tool_input");
  if (model === undefined && against === undefined) return fail(res, 400, "say who reviews: model (provider/model), or against (your own model's provider) for the platform's choice", {}, "invalid_tool_input");
  const maxTokens = body.max_tokens ?? DEBATE_MAX_TOKENS.default;
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < DEBATE_MAX_TOKENS.min || maxTokens > DEBATE_MAX_TOKENS.max) return fail(res, 400, `max_tokens is a whole number from ${DEBATE_MAX_TOKENS.min} to ${DEBATE_MAX_TOKENS.max}`, {}, "invalid_tool_input");
  const made = reviewPrompt(body);
  if ("error" in made) return fail(res, REVIEW_STATUS[made.error]!, made.error === "input_too_long" ? "the diff and files together are too long for one review: send fewer files, or review in parts" : "diff is a unified diff (as git diff prints it); files, if any, are [{path, content}]; instructions is text", {}, made.error);
  const rawIdem = req.headers["idempotency-key"];
  const invocation = typeof rawIdem === "string" ? rawIdem.trim() : undefined;
  if (invocation !== undefined && !/^[\x21-\x7e]{1,255}$/.test(invocation)) return fail(res, 400, "Idempotency-Key is 1–255 visible characters");
  const rawCustomer = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  let customer: string | null = null;
  let customerHeld: { release: () => Promise<void> } | null = null;
  if (rawCustomer !== undefined) {
    const v = Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer;
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    try {
      customerHeld = await admitCustomerCall(who.tenant, v as string, takeSlot, who.authenticatedAt);
    } catch (err) {
      return customerFail(res, err, v as string);
    }
    customer = v as string;
  }
  // Bound to the key and the customer: another's call with the same key is its own.
  const bound = invocation ? `review|${who.keyId}|${customer ?? ""}|${invocation}` : null;
  // Over the input as given, not the prompt built from it: two requests that
  // make the same prompt can still check findings against different files (Codex).
  const inputHash = crypto.createHash("sha256").update(JSON.stringify([model ?? null, against ?? null, maxTokens, made.parts])).digest("hex");
  // The claim this call holds, freed only while nothing has been paid.
  let claim: string | null = null;
  try {
    if (bound) {
      // A retry is answered from the first call before any hold: an answer
      // already paid for is never refused for budget, nor charged again.
      const c = await claimReview(who.tenant, bound, inputHash);
      if (c.kind === "conflict") return fail(res, 409, "this Idempotency-Key was used for another review", { "x-should-retry": "false" }, "idempotency_conflict");
      if (c.kind === "running") return fail(res, 409, "a review with this Idempotency-Key is still running — ask again in a moment", { "retry-after": "5" }, "in_progress");
      if (c.kind === "lost") return fail(res, 409, "the review under this Idempotency-Key never finished, and may have been charged; it is not run again under the same key — send a new key to run it again", { "x-should-retry": "false" }, "idempotency_lost");
      if (c.kind === "replay") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "idempotent-replayed": "true" });
        return void res.end(JSON.stringify(c.result));
      }
      claim = c.owner;
    }
    const rate = await rateLimit(`gwr:${who.keyId}`, 30, 60);
    if (!rate.allowed) return fail(res, 429, "this key may ask for 30 reviews a minute — wait a moment", { "retry-after": String(rate.retryAfter) }, "too_many_requests");
    // A review spends credits at the second model's price (owner, 16 Dec 2026).
    const payer = await keyPayerOf(who, customer || undefined);
    const got = await callSecondModel({ req, who, customer, isGone: () => gone, requestId: requestIdOf(res) }, payer, (against as SupplyProviderName | undefined) ?? null, { ...(typeof model === "string" ? { model } : {}), maxTokens, system: REVIEW_SYSTEM, prompt: made.prompt }, cancel.signal);
    if ("error" in got && "maybeCharged" in got && got.maybeCharged && bound && claim) {
      // It may have reached the provider and been billed: the key stays taken
      // (in progress, then idempotency_lost), so a retry never buys it twice (Codex).
      claim = null;
    }
    if (!("error" in got) && bound && claim) {
      // Paid for: from here the key keeps it, whatever happens to the answer's way back.
      const owner = claim;
      claim = null;
      await finishReview(who.tenant, bound, owner, reviewOf(got.result, made.sent)).catch((err) => opsError("gateway.review_finish_failed", err, { tenant: who.tenant }));
    }
    if (gone) return;
    if ("creditError" in got && got.creditError) return fail(res, 402, got.creditError.message, {}, got.creditError.type, undefined, got.creditError);
    if ("error" in got && needsCredits(got.error)) return paymentFail(res, who.tenant, "review", { code: got.error, message: "message" in got && got.message || got.error });
    if ("error" in got) return fail(res, REVIEW_STATUS[got.error] ?? 503, got.error === "model_not_allowed" ? "the reviewer must be a model of another provider than yours" : got.error === "unavailable" ? "that reviewer cannot be reached here: it has no key or no price on this platform, or it did not answer" : Object.hasOwn(SECOND_LIMITS, got.error) || got.error === "prompt_blocked" ? messageOf(got.error) : got.error, {}, got.error);
    const review = reviewOf(got.result, made.sent);
    opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: "review", count: 1, provider: got.via, streaming: false });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(review));
  } finally {
    if (claim && bound) await forgetReview(who.tenant, bound, claim).catch((err) => opsError("gateway.review_forget_failed", err, { tenant: who.tenant }));
    await customerHeld?.release();
  }
}

/**
 * A second opinion a cloud step asks for (FOL-444): its `debate` or `review`
 * tool posts to the lease's /second door (egress-proxy.ts), which checks the
 * lease's grant and builds the caller from the lease alone; here is the call
 * itself: the same prompts, checks, reviewer and meter as the server tools
 * and POST /v1/review, on the platform's key, metered to the run's
 * step. `max_usd` is what the step's budget has left: a call whose worst case
 * (its prompt at three characters a token, and all of max_tokens) costs more
 * is refused before anything is sent. Answers what the tool shows the model,
 * with the call's tokens and their list price.
 */
export async function secondOpinionOfRun(
  c: {
    req: http.IncomingMessage;
    who: GatewayWho;
    payer: CallWho;
    customer: string | null;
    testRun: boolean;
    isGone: () => boolean;
    firstProvider: SupplyProviderName;
    model: string;
    tools: readonly ("debate" | "review")[];
    /** Held before the call: one use of `tool` and `worstUsd`, against the lease's own limits and ceiling; false
     *  when either is spent. Settled after it with what the call cost (or released when nothing was sent). */
    reserve: (tool: "debate" | "review", worstUsd: number) => Promise<{ ok: true; settle: (usd: number | null) => Promise<void> } | { ok: false; why: string }>;
  },
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const no = (status: number, error: string, message: string, more: Record<string, unknown> = {}) => ({ status, body: { error, message, ...more } });
  const tool = body.tool;
  if (tool !== "debate" && tool !== "review") return no(400, "invalid_tool_input", "tool is debate or review");
  if (!c.tools.includes(tool)) return no(403, "not_granted", `this step's agent does not hold ${tool} (tools: [${tool}])`);
  const input = body.input && typeof body.input === "object" && !Array.isArray(body.input) ? (body.input as Record<string, unknown>) : null;
  if (!input) return no(400, "invalid_tool_input", "input is the tool's input, an object");
  const maxTokens = body.max_tokens ?? DEBATE_MAX_TOKENS.default;
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < DEBATE_MAX_TOKENS.min || maxTokens > DEBATE_MAX_TOKENS.max) {
    return no(400, "invalid_tool_input", `max_tokens is a whole number from ${DEBATE_MAX_TOKENS.min} to ${DEBATE_MAX_TOKENS.max}`);
  }
  const maxUsd = body.max_usd ?? null;
  if (maxUsd !== null && (typeof maxUsd !== "number" || !Number.isFinite(maxUsd) || maxUsd < 0)) return no(400, "invalid_tool_input", "max_usd is the dollars the step has left, 0 or more");
  const made = tool === "debate" ? debatePrompt(input) : reviewPrompt(input);
  if ("error" in made) {
    const why =
      made.error === "input_too_long"
        ? tool === "review" ? "the diff and files together are too long for one review: send fewer files, or review in parts" : "the topic, position and context together are too long"
        : tool === "review" ? "diff is a unified diff (as git diff prints it); files, if given, are [{path, content}]" : "topic is the question; position and context are text";
    return no(REVIEW_STATUS[made.error] ?? 400, made.error, why);
  }
  const system = tool === "debate" ? DEBATE_SYSTEM : REVIEW_SYSTEM;
  const target = providerOfModel(c.model);
  const rate = target ? listedRate(target.provider, resolveCatalogueFamily(target.provider, target.model) ?? target.model) : null;
  const price = rate?.price ?? null;
  const margin = rate?.margin ?? 1;
  // Input at the dearest input rate there is (a cache write can cost more than plain input; Codex): it can
  // only be over what the meter charged, never under.
  // A model with a longer prompt's rate card (FOL-604) is held on the card its bound falls on, the dearer when
  // over the line, and settled on the card its own prompt fell on.
  const costOf = (inTok: number, outTok: number, card: ModelPrice | null) => {
    if (!price || !card) return null;
    const inRate = Math.max(card.inputPerMTok, card.cacheWritePerMTok ?? 0, card.cacheReadPerMTok ?? 0);
    return ((inTok * inRate + outTok * card.outputPerMTok) / 1e6) * margin;
  };
  // The worst case, bounded from above: never more tokens in than the request's UTF-8 bytes (with room for the
  // message framing), and all of max_tokens out (Codex: characters / 3 undercounts CJK text).
  const bound = Buffer.byteLength(system, "utf8") + Buffer.byteLength(made.prompt, "utf8") + 64;
  const worst = costOf(bound, maxTokens, price ? priceForHold(price, bound) : null);
  if (worst === null) return no(503, "unavailable", `${c.model} has no price on this platform; nothing was sent`);
  if (maxUsd !== null && worst > maxUsd) return no(402, "over_budget", `this ${tool} could cost up to $${worst.toFixed(4)} and the step has $${maxUsd.toFixed(4)} left of its budget; nothing was sent`);
  // Held at the door, whatever the sandbox said: the lease's own limits and ceiling, atomically (Codex).
  const held = await c.reserve(tool, worst);
  if (!held.ok) return no(402, "over_budget", `${held.why}; nothing was sent`);
  let settled = false;
  const settle = async (usd: number | null) => {
    if (settled) return;
    settled = true;
    await held.settle(usd).catch((err) => opsError("gateway.second_settle_failed", err, { tenant: c.who.tenant }));
  };
  try {
    const got = await callSecondModel({ req: c.req, who: c.who, customer: c.customer, isGone: c.isGone, testRun: c.testRun }, c.payer, c.firstProvider, { model: c.model, maxTokens, system, prompt: made.prompt });
    if ("error" in got) {
      // Never sent: the hold is given back. Maybe sent: it stays at the worst case, and is said as that.
      const maybe = "maybeCharged" in got && got.maybeCharged === true;
      await settle(maybe ? worst : null);
      const message =
        got.error === WALLET_ONLY_UNFUNDED
          ? (("message" in got && got.message) || `${c.model} is paid from credits, and you do not have enough — top up under Billing`)
          : got.error === "model_not_allowed"
          ? `${c.model} may not answer: a second opinion comes from another provider than this step's${c.testRun ? ", and a test run reaches read-safe hosts only" : ""}`
          : got.error === "payment_required" || got.error === "prompt_blocked" || Object.hasOwn(SECOND_LIMITS, got.error)
            ? messageOf(got.error)
            : got.error === "too_many_requests"
              ? "too many model calls at once: try again in a moment"
              : `${c.model} cannot be reached here now (no key or no price for it on this platform, or the call failed)`;
      return no(got.error === "model_not_allowed" ? 403 : (REVIEW_STATUS[got.error] ?? 503), got.error, message, maybe ? { maybe_charged: true, cost_usd: worst } : {});
    }
    const usage = got.result.usage;
    // No usage back is not free: it is counted at the worst case, as the meter settles it at its estimate (Codex).
    const costUsd = usage.input_tokens + usage.output_tokens > 0 ? (costOf(usage.input_tokens, usage.output_tokens, price ? priceForPrompt(price, usage.input_tokens) : null) ?? worst) : worst;
    await settle(costUsd);
    opsLog("info", "gateway.server_tools", { tenant: c.who.tenant, key: c.who.keyId, kind: tool, count: 1, provider: got.via, streaming: false });
    if (tool === "debate") {
      const text = got.result.text.trim().slice(0, RESULT_TEXT_MAX);
      // Paid for, but no words: said as that, not as an answer.
      if (!text) return no(503, "unavailable", `${got.result.model} gave no answer`, { maybe_charged: true, model: got.result.model, usage, cost_usd: costUsd });
      return { status: 200, body: { tool, model: got.result.model, text, usage, cost_usd: costUsd } };
    }
    if (!("sent" in made)) return no(500, "unavailable", "review prompt without its file list");
    const review = reviewOf(got.result, made.sent as Sent);
    return { status: 200, body: { tool, model: got.result.model, text: reviewText(review), review, usage, cost_usd: costUsd } };
  } finally {
    // An exception on the way: what may have been sent stays held at the worst case.
    await settle(worst);
  }
}

/** POST /v1/docs: what a body may weigh (a library name, a topic of at most 500 characters). */
const DOCS_BODY_MAX = 16 * 1024;

/** POST /v1/docs (FOL-303): `{input: {library, topic?, tokens?}, options?: {}}`
 *  in — the docs_read server tool's input, in the one envelope of the tool
 *  routes (foldrun-infra docs/api-tool-endpoints-plan.md) — `{id, tool,
 *  status, result | error, usage}` out, always 200 once accepted: a read
 *  takes seconds, so it never answers 202 and there is nothing to poll.
 *  Refused before it runs (auth, a bad body, the key's rate): the API's
 *  error envelope. The same runner as the server tool (the account's caps,
 *  one rate bucket per key), on foldrun's Context7 account; one look-up at
 *  the console's pricing.tool_docs, held and charged as the server tool's
 *  (holdToolCall: credits only), a failed read free, a replay
 *  never charged again. An Idempotency-Key replays the first
 *  answer (bound to the key, the customer and the input; another input under
 *  it is 422, one still running 409), in review's claim store until FOL-520's
 *  tool_calls. Taken by an API key with model access as by a gateway key, as
 *  browse and review are (Codex review asked why not refused, as transcription
 *  is): a docs read is priced per call and held by the key's rate, and the
 *  same key reaches it as docs_read on /v1/messages anyway —
 *  koder's own `foldrun login` key is such a key. */
async function docsRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cancel = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) cancel.abort();
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "docs" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "docs" });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > DOCS_BODY_MAX) return fail(res, 413, `a docs request is at most ${DOCS_BODY_MAX / 1024} KB`, {}, "input_too_long");
    chunks.push(c as Buffer);
  }
  let body: Record<string, unknown>;
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    body = v as Record<string, unknown>;
  } catch {
    return fail(res, 400, 'the body is JSON: {"input": {"library": "next.js", "topic": "…", "tokens": 5000}}', {}, "invalid_tool_input");
  }
  for (const k of Object.keys(body)) if (k !== "input" && k !== "options") return fail(res, 400, `${k} is not a field of a docs request: it takes input and options`, {}, "invalid_tool_input", undefined, undefined, { verbatim: true });
  const options = body.options === undefined ? {} : body.options;
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).length) return fail(res, 400, "options is an empty object: a docs read has none yet", {}, "invalid_tool_input");
  const checked = checkDocsInput(body.input);
  // A check's message may quote the caller's own names: kept as written (Codex r2).
  if ("error" in checked) return fail(res, 400, checked.message, {}, checked.error, undefined, undefined, { verbatim: true });
  const rawIdem = req.headers["idempotency-key"];
  const invocation = typeof rawIdem === "string" ? rawIdem.trim() : undefined;
  if (rawIdem !== undefined && (invocation === undefined || !/^[\x21-\x7e]{1,255}$/.test(invocation))) return fail(res, 400, "Idempotency-Key is 1–255 visible characters");
  // The end customer (FOL-168), as on /v1/messages: required where the key says so, checked, held while it runs.
  const rawCustomer = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  let customerHeld: { release: () => Promise<void> } | null = null;
  let customer = "";
  if (rawCustomer !== undefined) {
    const v = Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer;
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    try {
      customerHeld = await admitCustomerCall(who.tenant, v as string, takeSlot, who.authenticatedAt);
    } catch (err) {
      return customerFail(res, err, v as string);
    }
    customer = v as string;
  }
  // Bound to the key and the customer: another's call with the same Idempotency-Key is its own.
  const bound = invocation ? `docs|${who.keyId}|${customer}|${invocation}` : null;
  let claim: string | null = null;
  try {
    // Every request of the key, replays too, before the claim store is touched (Codex review): a key past it costs
    // the database nothing. Four times the read rate, so replays never eat the reads; the reads have their own bucket.
    // foldrun's own docs (FOL-628) have buckets of their own, so free reads never use up the paid ones.
    const own = isFoldrunLibrary(checked.input.library);
    const admit = await rateLimit(own ? `gwdf:${who.keyId}` : `gwd:${who.keyId}`, (own ? FOLDRUN_DOCS_RATE_PER_MINUTE : DOCS_RATE_PER_MINUTE) * 4, 60).catch(() => ({ allowed: true, retryAfter: 0 }));
    if (!admit.allowed) return fail(res, 429, "too many docs requests for this key — wait a moment", { "retry-after": String(admit.retryAfter > 0 ? admit.retryAfter : 10) }, "too_many_requests");
    if (bound) {
      const inputHash = crypto.createHash("sha256").update(JSON.stringify(["docs", checked.input.library, checked.input.topic ?? null, checked.input.tokens])).digest("hex");
      const c = await claimReview(who.tenant, bound, inputHash);
      if (c.kind === "conflict") return fail(res, 422, "this Idempotency-Key was used for another docs read", { "x-should-retry": "false" }, "idempotency_conflict");
      if (c.kind === "running") return fail(res, 409, "a docs read with this Idempotency-Key is still running — ask again in a moment", { "retry-after": "5" }, "in_progress");
      if (c.kind === "lost") return fail(res, 409, "the docs read under this Idempotency-Key never finished — send a new key to read again", { "x-should-retry": "false" }, "idempotency_lost");
      if (c.kind === "replay") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "idempotent-replayed": "true" });
        return void res.end(JSON.stringify(c.result));
      }
      claim = c.owner;
    }
    const runners = serverToolRunnersFn(who.tenant, who.keyId ?? null);
    if (!runners.docs) return fail(res, 503, "library docs are not offered on this platform", {}, "unavailable");
    // A refusal made before anything ran frees the key first, so a retry that arrives at once is not told it is still
    // running; when it cannot be freed, a 503 to retry (the finally below tries once more), never the refusal.
    const release = async (): Promise<boolean> => {
      if (!claim || !bound) return true;
      const freed = await forgetReview(who.tenant, bound, claim).then(() => true, (err) => (opsError("gateway.docs_forget_failed", err, { tenant: who.tenant }), false));
      if (freed) claim = null;
      return freed;
    };
    // Held before it runs, as a docs_read server tool call is (pricedRunners): pricing.tool_docs from credits,
    // under every limit a model call meets; charged only when the docs came back.
    // A meter that did not answer is a 503 to retry, never a payment refusal (Codex review). foldrun's own docs are
    // free (FOL-628): no hold, no ledger row, the meter never asked.
    // Not for sale without a price (FOL-629): refused before the hold, so Context7 is never asked for free.
    if (!own && docsNotPriced()) {
      if (!(await release())) return fail(res, 503, "the docs read could not be released — try again in a moment", { "retry-after": "5" }, "unavailable");
      return fail(res, 503, "library docs are not available yet", {}, "unavailable");
    }
    const held = own
      ? { ok: true as const, close: async (_charged: boolean) => {} }
      : await holdToolCall(await toolPayerOf(who, customer || undefined), "docs_read", "anthropic").catch(() => ({ ok: false as const, message: "the meter did not answer", unanswered: true as const }));
    if (!held.ok) {
      if (!(await release())) return fail(res, 503, "the docs read could not be released — try again in a moment", { "retry-after": "5" }, "unavailable");
      if ("unanswered" in held) return fail(res, 503, "your credits could not be checked just now, so nothing ran. Try again in a moment", { "retry-after": "5" }, "unavailable");
      // The meter's own status (FOL-784): a billing read that failed is a 503, a limit a 429, money a 402 with its code.
      if (held.status === 429) return fail(res, 429, toolsMessage(held.message), {}, "too_many_requests");
      if (held.status === 503) return fail(res, 503, `${toolsMessage(held.message)} — try again in a moment`, { "retry-after": "5" }, "unavailable");
      return paymentFail(res, who.tenant, "docs_read", held, {}, true);
    }
    let charge = false;
    try {
      const got = await runners.docs(checked.input, { maxChars: RESULT_TEXT_MAX, signal: cancel.signal }).catch(() => ({ error: "unavailable" as const }));
      // The client left while it ran: a read that came back is still charged (FOL-629), the answer just has nobody to go to.
      if (cancel.signal.aborted) {
        charge = !own && !("error" in got);
        return;
      }
      // Refused by foldrun's own limits (the key's rate, the account's caps) before anything was asked: a 429 to retry.
      // Context7's own 429 is a read that was admitted and ran, so it is a failed answer, as any other (Codex review).
      if ("error" in got && got.error === "too_many_requests" && !got.vendor) {
        if (!(await release())) return fail(res, 503, "the docs read could not be released — try again in a moment", { "retry-after": "5" }, "unavailable");
        return fail(res, 429, "too many docs reads at once for this key or organization — wait a moment", { "retry-after": String(got.retryAfter && got.retryAfter > 0 ? got.retryAfter : 10) }, "too_many_requests");
      }
      const id = `docs_${crypto.randomBytes(12).toString("base64url")}`;
      let answer: Record<string, unknown>;
      if ("error" in got) {
        const message = own
          ? got.error === "no_results"
            ? 'foldrun\'s docs have no such page or part, and nothing for that topic: ask with no topic for the list of pages'
            : "foldrun's docs are not on this server: read them at https://docs.foldrun.io"
          : got.error === "library_not_found" ? "no library of that name was found. Try its full name, or read its docs site with web_fetch" : got.error === "no_results" ? "nothing was found for that topic. Try other words" : got.error === "too_many_requests" ? "library docs are busy. Try again in a minute" : "library docs did not answer. Try again in a few minutes";
        answer = { id, tool: "docs", status: "failed", error: { type: got.error, message: sayInBrand(message, brandOf(res)) }, usage: { requests: 0 } };
      } else {
        answer = { id, tool: "docs", status: "succeeded", result: got.result, usage: { requests: 1 } };
      }
      // Every accepted read is logged with its id and outcome, so the id a caller quotes finds it (Codex review).
      opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: "docs", requestId: id, outcome: "error" in got ? got.error : "succeeded", count: "error" in got ? 0 : 1, provider: "error" in got ? (own ? "foldrun" : "context7") : got.via, streaming: false });
      // Charged when the docs came back, whatever happens to the answer next: a failed read is free (and foldrun's own
      // docs always are: their hold above is none).
      charge = !own && !("error" in got);
      if (bound && claim) {
        // The answer under a key is sent only once it is kept, so every retry gets this same answer (Codex review).
        // Not known to be kept (the write failed, or its acknowledgement was lost while the row committed): the read
        // ran and is charged, and the key is NOT freed — a retry under it replays the answer when the save landed, or
        // is told it never finished (409 idempotency_lost once stale): never read twice, never replayed free.
        const kept = await finishReview(who.tenant, bound, claim, answer).catch((err) => (opsError("gateway.docs_finish_failed", err, { tenant: who.tenant }), false));
        claim = null;
        // Retry the same key first: it replays the answer if the save did land; only a later 409 idempotency_lost
        // means a new key, which reads (and is charged) again (Codex review).
        if (!kept) return fail(res, 503, "the docs read may not have been kept under its Idempotency-Key — retry with the same key: it replays the answer if it was kept, else answers 409 idempotency_lost (a new key then reads, and is charged, again)", { "retry-after": "5" }, "idempotency_lost");
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(answer));
    } finally {
      await held.close(charge).catch((err) => opsError("gateway.tool_charge_failed", err, { tenant: who.tenant, kind: "docs_read" }));
    }
  } finally {
    // Refused or cut off before an answer: the key is free again, so a retry reads.
    if (claim && bound) await forgetReview(who.tenant, bound, claim).catch((err) => opsError("gateway.docs_forget_failed", err, { tenant: who.tenant }));
    await customerHeld?.release();
  }
}

/** Files being made or sent back here now, by organization. Each is held whole, three times over in the answer, in the
 *  pod every model call goes through: a few at once, and none kept waiting by a caller that does not read. */
const makingFiles = new Map<string, number>();
const FILES_AT_ONCE = { pod: 6, organization: 3 };
/** Under the 100 s Cloudflare lets a reply be silent, for a caller that did not ask to be kept alive. */
const GENERATE_SILENT_MS = 85_000;

/** POST /v1/generate: `{input: {format, name?, template?, markdown | spec | files}, options?: {quote?, max_usd?}}` in,
 *  one file out as base64 in the tool routes' envelope: the same engine, prices and checks as the file_generate
 *  server tool, for a caller that wants the file on its own disk (Claude Code's /slides, /design), so no project
 *  is named and nothing is kept here. `quote` answers the price and makes nothing. Charged only when the file was
 *  made and the caller was still there. An Idempotency-Key is refused, not ignored: no copy is kept to replay. */
async function generateRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cancel = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) cancel.abort();
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "generate" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "generate" });
  const bad = (message: string, status = 400) => fail(res, status, message, {}, "invalid_tool_input", undefined, undefined, { verbatim: true });
  if (req.headers["idempotency-key"] !== undefined) return bad("this route takes no Idempotency-Key: a call whose file did not come back was not charged, so send it again");
  // Before the body is read: up to 4 MB of it, and the file is made in one place per organization.
  const rate = await rateLimit(`gwg:${who.keyId}`, 40, 60).catch(() => ({ allowed: true, retryAfter: 0 }));
  if (!rate.allowed) return fail(res, 429, "this key may ask 40 times a minute, a price and a file each being one — wait a moment", { "retry-after": String(rate.retryAfter > 0 ? rate.retryAfter : 10) }, "too_many_requests");
  const mine = makingFiles.get(who.tenant) ?? 0;
  if (mine >= FILES_AT_ONCE.organization) return fail(res, 429, `${FILES_AT_ONCE.organization} files are being made for this organization now — wait a moment`, { "retry-after": "5" }, "too_many_requests");
  if ([...makingFiles.values()].reduce((a, b) => a + b, 0) >= FILES_AT_ONCE.pod) return fail(res, 503, "many files are being made just now — wait a moment", { "retry-after": "5" }, "unavailable");
  if (res.destroyed) return;
  makingFiles.set(who.tenant, mine + 1);
  res.once("close", () => {
    const left = (makingFiles.get(who.tenant) ?? 1) - 1;
    if (left > 0) makingFiles.set(who.tenant, left);
    else makingFiles.delete(who.tenant);
  });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > GENERATE_MAX) return fail(res, 413, `a generate request is at most ${GENERATE_MAX / 1024 / 1024} MB: use smaller pictures`, {}, "input_too_long");
    chunks.push(c as Buffer);
  }
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"), exactNumbers);
  } catch {
    body = null;
  }
  chunks.length = 0;
  if (!object(body) || !object(body.input) || (body.options !== undefined && !object(body.options))) return bad('the body is JSON: {"input": {"format": "pptx", "name": "deck.pptx", "spec": {…}}, "options": {}}');
  const options = body.options ?? {};
  const extra = [...Object.keys(body).filter((k) => k !== "input" && k !== "options"), ...Object.keys(options).filter((k) => k !== "quote" && k !== "max_usd"), ...Object.keys(body.input).filter((k) => !["format", "name", "template", "markdown", "spec", "files"].includes(k))];
  if (extra.length) return bad(`a generate request does not take ${extra.slice(0, 5).join(", ")}`);
  if (options.quote !== undefined && typeof options.quote !== "boolean") return bad("quote is true or false");
  const input = { ...body.input, ...(options.max_usd === undefined ? {} : { max_usd: options.max_usd }) };
  let ready: ReturnType<typeof prepareGenerate>;
  try {
    ready = prepareGenerate(input);
  } catch (err) {
    if (!(err instanceof GenerateError)) throw err;
    return err.status >= 500 ? fail(res, err.status, err.message, {}, "unavailable") : bad(err.message, err.status);
  }
  const envelope = (result: Record<string, unknown>, requests: number) => JSON.stringify({ id: `generate_${crypto.randomBytes(12).toString("base64url")}`, tool: "generate", status: "succeeded", result, usage: { requests } });
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (options.quote) {
    res.writeHead(200, headers);
    return void res.end(envelope({ name: ready.name, usd: ready.usd }, 0));
  }
  const rawCustomer = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  let customer: string | undefined;
  let customerHeld: { release: () => Promise<void> } | null = null;
  if (rawCustomer !== undefined) {
    const v = String(Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer);
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    try {
      customerHeld = await admitCustomerCall(who.tenant, v, takeSlot, who.authenticatedAt);
    } catch (err) {
      return customerFail(res, err, v);
    }
    customer = v;
  }
  // The first file after a quiet time waits for the engine to start: longer than Cloudflare lets a reply be silent.
  const keep = wantsKeepAlive(req) ? jsonKeepAlive(res) : null;
  const late = keep ? null : AbortSignal.timeout(GENERATE_SILENT_MS);
  try {
    const run = serverToolRunnersFn(who.tenant, who.keyId ?? null).generate;
    if (!run) return fail(res, 503, "making files is not offered on this platform", {}, "unavailable");
    const got = await run(input, { inline: true, payer: { who: await toolPayerOf(who, customer) }, signal: late ? AbortSignal.any([cancel.signal, late]) : cancel.signal });
    if (cancel.signal.aborted) return;
    if ("error" in got) {
      if (late?.aborted) return fail(res, 503, "making files is starting up — send this again; nothing was charged", { "retry-after": "10" }, "unavailable");
      if (got.error === "payment_required") return await paymentFail(res, who.tenant, "file_generate", got.refusal ?? got, {}, true);
      const status = got.error === "invalid_tool_input" ? 422 : got.error === "too_many_requests" ? 429 : 503;
      return fail(res, status, got.message, status === 422 ? {} : { "retry-after": "10" }, got.error, undefined, undefined, { verbatim: true });
    }
    const bytes = got.bytes ?? Buffer.alloc(0);
    opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: "generate", outcome: "succeeded", count: 1, provider: "foldrun-generate", streaming: false });
    const answer = envelope({ name: got.name, usd: got.usd, size: bytes.length, base64: bytes.toString("base64") }, 1);
    if (keep) return keep.reply(200, headers, answer);
    res.writeHead(200, headers);
    res.end(answer);
  } finally {
    keep?.stop();
    await customerHeld?.release();
  }
}

/** POST /v1/code_execution: what a body may weigh (a 64 KB script, JSON-escaped, and its options). */
const CODE_BODY_MAX = 512 * 1024;

/** `?wait=` in seconds, 0–60 (default 60): how long a request holds for the answer before it is a 202 to poll. */
function waitOf(req: http.IncomingMessage): number | null {
  const raw = new URL(req.url ?? "/", "http://x").searchParams.get("wait");
  if (raw === null) return 60;
  return /^\d{1,2}$/.test(raw) && Number(raw) <= 60 ? Number(raw) : null;
}

/** A code job as the tool routes' one envelope: `{id, tool, status, result | error, usage}`. */
function codeEnvelope(j: CodeJob): Record<string, unknown> {
  const a = codeAnswerOf(j);
  const usage = { seconds: a.ok ? a.result.seconds : 0, cost_usd: j.chargeUsd ?? 0 };
  if (a.ok) return { id: j.id, tool: "code_execution", status: "succeeded", result: a.result, usage };
  if (a.running) return { id: j.id, tool: "code_execution", status: "running", usage: { seconds: 0, cost_usd: 0 } };
  return { id: j.id, tool: "code_execution", status: "failed", error: { type: a.error, message: a.message }, usage };
}

async function answerCode(res: http.ServerResponse, id: string, waitS: number, signal: AbortSignal, replayed: boolean): Promise<void> {
  // Even at wait=0 the read goes through waitCodeJob once: a job past its start deadline is answered failed now.
  await waitCodeJob(id, waitS * 1000, signal);
  if (signal.aborted) return;
  const j = await getCodeJob(id);
  // Its answer is kept a day (D12): after that, as if there were none — whatever billing still keeps of the row.
  if (!j || j.state === "holding" || (j.finishedAt !== null && j.finishedAt < Date.now() - 86_400_000)) return fail(res, 404, "no such code call (results are kept a day)", {}, "not_found");
  const env = codeEnvelope(j);
  const running = env.status === "running";
  res.writeHead(running ? 202 : 200, { "content-type": "application/json", "cache-control": "no-store", ...(running ? { location: `/v1/code_execution/${j.id}`, "retry-after": "2" } : {}), ...(replayed ? { "idempotent-replayed": "true" } : {}) });
  res.end(JSON.stringify(env));
}

/** POST /v1/code_execution (FOL-303; owner, 1 Dec 2026: D1–D12): `{input: {command},
 *  options?: {size?: small|large|heavy, timeout_s?}}` in, the tool routes'
 *  envelope out. Waits up to `?wait=` (0–60 s, default 60) for the answer,
 *  then answers 202 with Location: GET /v1/code_execution/{id} until it ends. Refused
 *  before acceptance (auth, a bad body, the switch off, a size that never
 *  fits, the start rate, busy, the meter): the API's error envelope, nothing
 *  held. Accepted: the worst case is held (code-run.ts), and the call ends
 *  charged at the seconds it ran or free (code-jobs.ts) — a caller that
 *  leaves does not stop a command that began, and its answer waits a day
 *  under its id. An Idempotency-Key (bound to the key and the customer)
 *  returns the same call: another input under it is 422. */
async function codeRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cancel = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) cancel.abort();
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "code" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "code" });
  const waitS = waitOf(req);
  if (waitS === null) return fail(res, 400, "wait is a whole number of seconds from 0 to 60", {}, "invalid_tool_input");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > CODE_BODY_MAX) return fail(res, 413, `a code request is at most ${CODE_BODY_MAX / 1024} KB`, {}, "input_too_long");
    chunks.push(c as Buffer);
  }
  let body: Record<string, unknown>;
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    body = v as Record<string, unknown>;
  } catch {
    return fail(res, 400, 'the body is JSON: {"input": {"command": "python3 -c \'print(2+2)\'"}, "options": {"size": "small", "timeout_s": 60}}', {}, "invalid_tool_input");
  }
  for (const k of Object.keys(body)) if (k !== "input" && k !== "options") return fail(res, 400, `${k} is not a field of a code request: it takes input and options`, {}, "invalid_tool_input", undefined, undefined, { verbatim: true });
  let outputProject;
  try {
    outputProject = codeOutputProject(who.fileAccess, req.headers[PROJECT_HEADER]);
  } catch (err) { return fileReadFailure(res, who.tenant, err); }
  const checked = checkCodeInput(body.input, body.options);
  // A check's message may quote the caller's own names: kept as written (Codex r2).
  if ("error" in checked) return fail(res, 400, checked.message, {}, checked.error, undefined, undefined, { verbatim: true });
  const rawIdem = req.headers["idempotency-key"];
  const idem = typeof rawIdem === "string" ? rawIdem.trim() : undefined;
  if (rawIdem !== undefined && (idem === undefined || !/^[\x21-\x7e]{1,255}$/.test(idem))) return fail(res, 400, "Idempotency-Key is 1–255 visible characters");
  const rawCustomer = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  let customerHeld: { release: () => Promise<void> } | null = null;
  let customer = "";
  if (rawCustomer !== undefined) {
    const v = Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer;
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    try {
      customerHeld = await admitCustomerCall(who.tenant, v as string, takeSlot, who.authenticatedAt);
    } catch (err) {
      return customerFail(res, err, v as string);
    }
    customer = v as string;
  }
  try {
    const started = await startCodeCall({
      tenant: who.tenant,
      keyId: who.keyId ?? null,
      customer: customer || null,
      // Bound to the key and the customer: another's call with the same Idempotency-Key is its own.
      invocation: idem ? `code|${who.keyId}|${customer}|${idem}` : null,
      input: outputProject ? { ...checked.input, outputProject } : checked.input,
      options: checked.options,
      asked: checked.asked,
      payer: { who: await toolPayerOf(who, customer || undefined), provider: "anthropic" },
      hold: holdCodeCall,
    });
    if ("refused" in started && started.status === 402) return paymentFail(res, who.tenant, "code_run", started);
    if ("refused" in started) return fail(res, started.status, started.message, started.retryAfter ? { "retry-after": String(started.retryAfter) } : {}, started.code);
    opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: "code", requestId: started.job.id, outcome: started.replayed ? "replayed" : "accepted", count: 1, provider: "foldrun-code", streaming: false });
    await answerCode(res, started.job.id, waitS, cancel.signal, started.replayed);
  } finally {
    await customerHeld?.release();
  }
}

/** GET /v1/code/{id}: the call's envelope, waiting up to `?wait=` for it to
 *  end. Only the key that started it may read it (another key of the same
 *  account is told there is no such call). */
async function codeGetRoute(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
  const cancel = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) cancel.abort();
  });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) return fail(res, auth.status, auth.message, {}, auth.reason);
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "code" });
  const waitS = waitOf(req);
  if (waitS === null) return fail(res, 400, "wait is a whole number of seconds from 0 to 60", {}, "invalid_tool_input");
  // The end customer as on the POST: a key that requires one names it here too, and a call made for one customer is
  // read only under that customer (a shared key never reads another's output by its id).
  const rawCustomer = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && rawCustomer === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  const customer = rawCustomer === undefined ? null : (Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer) ?? null;
  if (customer !== null) {
    const problem = customerProblem(customer);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
  }
  const j = await getCodeJob(id);
  if (!j || j.state === "holding" || j.tenant !== who.tenant || (j.keyId ?? null) !== (who.keyId ?? null) || (j.customer ?? null) !== customer) return fail(res, 404, "no such code call (results are kept a day)", {}, "not_found");
  await answerCode(res, id, waitS, cancel.signal, false);
}

/** The direct tool calls this process is running, detached from their callers (a 202's work goes on): the drain
 *  on SIGTERM waits for them (drainDirectTools), and a poll on this replica waits on the work itself. */
const directInFlight = new Map<string, Promise<void>>();
/** The meter's hold for a direct search or fetch (holdToolCall); a test's own seam. */
let directHold: typeof holdToolCall = holdToolCall;
export function setDirectToolHoldForTests(fn: typeof holdToolCall | null): void {
  directHold = fn ?? holdToolCall;
}

/** Waits for this process's detached tool calls, at most `ms`: a call cut by the exit is ended unknown by the
 *  sweep on another replica, never run twice. True when none was left. */
export async function drainDirectTools(ms: number): Promise<boolean> {
  if (!directInFlight.size) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((r) => (timer = setTimeout(() => r(false), ms)));
  const all = Promise.allSettled([...directInFlight.values()]).then(() => true as const);
  try {
    return await Promise.race([all, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** `?wait=` of a direct tool call, in seconds, 0–60: how long the request holds for the answer before it is a 202
 *  to poll. The POST's default is 5 (the plan's contract); a poll's is 0. */
function directWaitOf(req: http.IncomingMessage, fallback: number): number | null {
  const raw = new URL(req.url ?? "/", "http://x").searchParams.get("wait");
  if (raw === null) return fallback;
  return /^\d{1,2}$/.test(raw) && Number(raw) <= 60 ? Number(raw) : null;
}

const sleepMs = (ms: number) => new Promise<"slept">((r) => setTimeout(() => r("slept"), ms));
/** `p`, or "slept" once `ms` passed — the timer cleared either way, so a call that ends early holds no timer. */
async function orAfter<T>(p: Promise<T>, ms: number): Promise<T | "slept"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<"slept">((r) => (timer = setTimeout(() => r("slept"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** A refusal of the request itself, as the tool routes' error codes say it (the API's error envelope, no id). */
const DIRECT_REFUSAL: Record<string, number> = { invalid_tool_input: 400, input_too_long: 413 };

/** The end customer of a direct tool call (FOL-168), as on /v1/messages: required where the key says so, checked
 *  against the block list, held while the call runs. Null: refused (already answered). */
async function directCustomer(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho): Promise<{ customer: string; held: { release: () => Promise<void> } | null } | null> {
  const raw = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && raw === undefined) return (fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer"), null);
  if (raw === undefined) return { customer: "", held: null };
  const v = Array.isArray(raw) ? raw[0] : raw;
  const problem = customerProblem(v);
  if (problem) return (fail(res, 400, `x-foldrun-customer: ${problem}`), null);
  try {
    return { customer: v as string, held: await admitCustomerCall(who.tenant, v as string, takeSlot, who.authenticatedAt) };
  } catch (err) {
    return (customerFail(res, err, v as string), null);
  }
}

/** A debate, as model_debate's: one call to a model of another provider, admitted, held and metered at that
 *  model's own price for the key's payer (callSecondModel) — its one meter entry. An answer with no words was still
 *  paid for: failed, with its tokens. `unsent`: refused at the door before anything reached the model (no price or
 *  key here, the plan and wallet, the key's limits) — a refusal to answer as one, not a call that ran. */
async function runDebate(req: http.IncomingMessage, who: GatewayWho, payer: CallWho, customer: string, c: DebateCall, signal: AbortSignal, brand: Brand = "foldrun", requestId?: string): Promise<ToolOutcome & { unsent?: true }> {
  const q = { ...(c.options.model ? { model: c.options.model } : {}), maxTokens: c.options.max_tokens ?? DEBATE_MAX_TOKENS.default, system: DEBATE_SYSTEM, prompt: c.prompt };
  // A test's runners may answer the second model themselves; the platform's never do (callSecondModel).
  const own = serverToolRunnersFn(who.tenant, who.keyId ?? null).consult;
  const got: Awaited<ReturnType<typeof callSecondModel>> = own
    ? await own(q, { signal }).catch(() => ({ error: "unavailable" as const, maybeCharged: true as const }))
    : await callSecondModel({ req, who, customer: customer || null, isGone: () => false, requestId }, payer, (c.options.against as SupplyProviderName | undefined) ?? null, q, signal);
  // A detached debate stores this outcome directly. Keep the same balances
  // and advice as a synchronous refusal (owner, 16 Dec 2026).
  if ("creditError" in got && got.creditError) return { state: "failed", error: got.creditError, usage: zeroUsage("debate"), unsent: true };
  // Only the door's own refusals prove nothing was sent (callSecondModel: 402 and 429 come before the send, another
  // provider is refused before the call). "unavailable" without maybeCharged may be a reset after the request went
  // out (the meter closed at nothing, UNSENT), so it is a failed call kept under its key, never run again (Codex).
  const unsent = "error" in got && !("maybeCharged" in got && got.maybeCharged) && Object.hasOwn(UNSENT_STATUS, got.error);
  if ("error" in got) return { state: "failed", error: { type: got.error, message: got.error === WALLET_ONLY_UNFUNDED && "message" in got && got.message ? sayInBrand(got.message, brand) : messageOf(got.error) }, usage: { input_tokens: 0, output_tokens: 0 }, ...(unsent ? { unsent: true as const } : {}) };
  const usage = { input_tokens: got.result.usage.input_tokens, output_tokens: got.result.usage.output_tokens };
  const text = cleanText(got.result.text.trim().slice(0, RESULT_TEXT_MAX));
  if (!text) return { state: "failed", error: { type: "unavailable", message: `${got.result.model} gave no answer` }, usage };
  return { state: "succeeded", result: { model: got.result.model, text }, usage };
}

/**
 * POST /v1/search, /v1/fetch, /v1/debate (FOL-520): `{input, options}` in, the tool routes' one envelope out —
 * `{id, tool, status, result | error, usage, expires_at}` — 200 when it ended inside `?wait=` (1–60 s, default 5),
 * else 202 with `Location: /v1/<tool>/{id}` (GET it until it ends; kept a day); `wait=0` is the 202 at once. Refused
 * before it is accepted (auth, a bad body, the key's rate, the meter, a debate the door refused before sending): the
 * API's error envelope, no id, nothing held, an Idempotency-Key freed. The call is the server tool's own engine
 * (search, fetch: ToolRunners; debate: the second model), held and metered once per invocation: search and fetch at
 * the console's pricing.tool_web_search / tool_web_fetch (holdToolCall: credits only; charged
 * only when it worked), debate at its model's tokens. A caller that leaves does not stop it, and the end customer's
 * slot is held until it ends. An Idempotency-Key (bound to the key, the end customer and the tool) replays the first
 * answer, refuses another input with 422 and a call still running with 409 (tool-calls.ts).
 */
async function directToolRoute(req: http.IncomingMessage, res: http.ServerResponse, tool: DirectTool): Promise<void> {
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: tool });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: tool });
  const waitS = directWaitOf(req, 5);
  if (waitS === null) return fail(res, 400, "wait is a whole number of seconds from 0 to 60", {}, "invalid_tool_input");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const ch of req) {
    size += (ch as Buffer).length;
    if (size > TOOL_BODY_MAX[tool]) return fail(res, 413, `a ${tool} request is at most ${TOOL_BODY_MAX[tool] / 1024} KB`, {}, "input_too_long");
    chunks.push(ch as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    body = null;
  }
  const checked = checkDirectCall(tool, body, { modelProvider: (m) => providerOfModel(m)?.provider ?? null, known: (p) => p in SUPPLY_PROVIDERS });
  if ("error" in checked) return fail(res, DIRECT_REFUSAL[checked.error] ?? 400, checked.message, {}, checked.error);
  const rawIdem = req.headers["idempotency-key"];
  const idem = typeof rawIdem === "string" ? rawIdem.trim() : undefined;
  if (rawIdem !== undefined && (idem === undefined || !/^[\x21-\x7e]{1,255}$/.test(idem))) return fail(res, 400, "Idempotency-Key is 1–255 visible characters");
  // Every request of the key, replays too, before the claim store is touched: a key past it costs the database nothing.
  const rate = await rateLimit(`gwt:${tool}:${who.keyId}`, TOOL_RATE_PER_MINUTE[tool], 60).catch(() => ({ allowed: true, retryAfter: 0 }));
  if (!rate.allowed) return fail(res, 429, `this key may make ${TOOL_RATE_PER_MINUTE[tool]} ${tool} calls a minute — wait a moment`, { "retry-after": String(rate.retryAfter > 0 ? rate.retryAfter : 10) }, "too_many_requests");
  const cust = await directCustomer(req, res, who);
  if (!cust) return;
  const { customer } = cust;
  const id = newToolCallId(tool);
  const call: NewCall = { id, tenant: who.tenant, keyId: who.keyId, customer, tool, idem: idem ?? null, fingerprint: fingerprintOf(tool, checked.input, checked.options), deadlineMs: TOOL_DEADLINE_MS[tool] };
  // The claim this request holds while nothing is held or sent: freed on a refusal, so a retry runs it.
  let owner: string | null = null;
  let freeKey = false;
  // The customer's slot follows the work: a 202 hands it to the detached call, which lets it go when it ends.
  let slotGoesWithWork = false;
  try {
    if (idem) {
      const c = await claimToolCall(call);
      if (c.kind === "conflict") return fail(res, 422, `this Idempotency-Key was used for another ${tool} call`, { "x-should-retry": "false" }, "idempotency_conflict");
      if (c.kind === "running") return fail(res, 409, `a ${tool} call with this Idempotency-Key is still running — ask again in a moment`, { "retry-after": "5" }, "in_progress");
      if (c.kind === "replay") {
        const pending = c.status === 202;
        res.writeHead(c.status, { "content-type": "application/json", "cache-control": "no-store", "idempotent-replayed": "true", ...(pending ? { location: `/v1/${tool}/${c.id}`, "retry-after": "2" } : {}) });
        return void res.end(JSON.stringify(c.body));
      }
      owner = c.owner;
      freeKey = true;
    } else {
      owner = crypto.randomUUID();
    }
    const theOwner = owner;
    const runners = serverToolRunnersFn(who.tenant, who.keyId ?? null);
    const payer = await toolPayerOf(who, customer || undefined);
    // Held before it runs, as the server tool's call is (pricedRunners): one hold per invocation, its id kept on the
    // row before anything is sent, so whoever ends the row settles it. A meter that did not answer, or could not read
    // the account, is a 503 to retry, never a payment refusal.
    let hold: Extract<Awaited<ReturnType<typeof holdToolCall>>, { ok: true }> = { ok: true, close: async () => {} };
    if (tool === "debate") {
      // A detached call (wait=0) would otherwise answer 202 before the second model's admission.
      const refused = await toolCreditRefusal(payer, tool);
      if (refused?.status === 402) return paymentFail(res, who.tenant, tool, refused);
      if (refused) return fail(res, refused.status, refused.message, {}, refused.code);
    } else {
      const h = await directHold(payer, tool === "search" ? "web_search" : "web_fetch", "anthropic").catch(() => ({ ok: false as const, message: "the meter did not answer", status: 503 }));
      if (!h.ok) {
        const status = h.status === 503 || h.status === 429 ? h.status : 402;
        if (status === 402) return paymentFail(res, who.tenant, tool, h, {}, true);
        return fail(res, status, `${toolsMessage(h.message)} — try again in a moment`, { "retry-after": "5" }, status === 429 ? "too_many_requests" : "unavailable");
      }
      hold = h;
      if (idem && h.hold) {
        // Only on a claim still running: one the sweep ended meanwhile is final, and nothing is sent for it (Codex).
        const kept = await startClaim(id, theOwner, TOOL_DEADLINE_MS[tool], h.hold).catch((err) => (opsError("gateway.tool_call_hold_lost", err, { tenant: who.tenant, kind: tool }), false));
        if (!kept) {
          // Nothing was sent: the hold is given back and the key freed, so a retry runs it.
          await hold.close(false).catch(() => undefined);
          return fail(res, 503, `the ${tool} call could not be recorded — nothing ran; try again in a moment`, { "retry-after": "5" }, "unavailable");
        }
      }
    }
    // A keyed debate takes up its claim at dispatch too (search and fetch did with their hold): one the sweep ended
    // while this request paused is final, and nothing is sent for it (Codex).
    if (tool === "debate" && idem) {
      const live = await startClaim(id, theOwner, TOOL_DEADLINE_MS[tool]).catch((err) => (opsError("gateway.tool_call_hold_lost", err, { tenant: who.tenant, kind: tool }), false));
      if (!live) {
        freeKey = false;
        const r = await getToolCall(id).catch(() => null);
        if (r && r.state !== "running") {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          return void res.end(JSON.stringify(envelopeOf(r)));
        }
        return fail(res, 503, `the ${tool} call could not be started — retry with the same key`, { "retry-after": "5" }, "unavailable");
      }
    }
    // Accepted: the call is dispatched, so the key is never freed (a retry replays, or is told it is running) — save
    // for a debate the door refuses before anything is sent, below.
    freeKey = false;
    opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: tool, requestId: id, outcome: "accepted", count: 1, provider: "foldrun", streaming: false });
    // The call's own deadline, never the caller's socket: a 202's work goes on after the caller leaves.
    const signal = AbortSignal.timeout(TOOL_DEADLINE_MS[tool]);
    const work: Promise<ToolOutcome & { unsent?: true }> = (
      checked.tool === "search" ? runSearch(runners, checked, signal) : checked.tool === "fetch" ? runFetch(runners, checked, signal) : runDebate(req, who, payer, customer, checked, signal, brandOf(res), requestIdOf(res))
    ).catch((err) => (opsError("gateway.tool_call_failed", err, { tenant: who.tenant, kind: tool }), { state: "failed" as const, error: { type: "unavailable", message: messageOf("unavailable") }, usage: zeroUsage(tool) }));
    const held = hold.hold ?? null;
    // In the drain's sight from dispatch, not only once detached: a SIGTERM during the wait still waits for it.
    const dispatched = work.then(() => undefined, () => undefined);
    directInFlight.set(id, dispatched);
    // Ends the call: its row first (the durable outcome), then its hold from that outcome — marked settled only once
    // the close landed, so a lost close is the sweep's to retry. Answers the envelope the row holds: when the sweep
    // ended it first (unknown, its hold given back), that one, never this replica's own result.
    const settle = async (o: ToolOutcome, first: { status: number; body: unknown } | null, rowed: boolean): Promise<{ kept: true; env: Record<string, unknown> | null } | { kept: false }> => {
      if (!rowed) {
        if (!held) return { kept: true, env: null };
        // Closed by its id; a close that did not land is written down as a finished row with its hold, which the
        // tool sweep settles from the outcome — never left open for the hosted settle to zero (Codex).
        const landed = await settleHoldOnly(held, o.state === "succeeded").then(() => true, (err) => (opsError("gateway.tool_charge_failed", err, { tenant: who.tenant, kind: tool }), false));
        if (landed) return { kept: true, env: null };
        const recorded = await recordUnsettled(call, theOwner, o, held).catch((err) => (opsError("gateway.tool_call_hold_lost", err, { tenant: who.tenant, kind: tool }), false));
        // Neither the charge nor its record landed: nothing would ever charge it, so the result is not handed over.
        return recorded ? { kept: true, env: null } : { kept: false };
      }
      const kept = await finishToolCall(id, theOwner, o, first).catch((err) => (opsError("gateway.tool_call_finish_failed", err, { tenant: who.tenant, kind: tool }), null));
      if (kept === null) return { kept: false }; // not known to be kept: the sweep ends it unknown and gives the hold back
      if (!kept) {
        const r = await getToolCall(id).catch(() => null);
        return r ? { kept: true, env: envelopeOf(r) } : { kept: false };
      }
      if (held) await settleFinished({ id, tenant: who.tenant, tool, holdId: held.id, holdUsd: held.usd, state: o.state }).catch((err) => opsError("gateway.tool_charge_failed", err, { tenant: who.tenant, kind: tool }));
      return { kept: true, env: null };
    };
    const envelope = (o: ToolOutcome) => envelopeOf({ id, tool, state: o.state, result: o.state === "succeeded" ? o.result : null, error: o.state === "failed" ? o.error : null, usage: o.usage, expiresAt: Date.now() + KEEP_MS });
    const logEnd = (o: ToolOutcome) => opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind: tool, requestId: id, outcome: o.state === "succeeded" ? "succeeded" : o.error.type, count: o.state === "succeeded" ? 1 : 0, provider: "foldrun", streaming: false });
    // wait=0 asks for the 202 at once: never raced, so a call that ends in a microtask is still pollable.
    const ended = waitS === 0 ? "slept" : await orAfter(work, waitS * 1000);
    if (ended !== "slept") {
      // Refused at the door before anything was sent (a debate's payment, limits, no price or key): a refusal, the
      // key freed, nothing kept.
      if (ended.unsent && ended.state === "failed") {
        if (idem) freeKey = true;
        const status = UNSENT_STATUS[ended.error.type] ?? 503;
        directInFlight.delete(id);
        if (ended.error.type === "credits_empty" || ended.error.type === "subscription_credit_used") return fail(res, 402, ended.error.message, {}, ended.error.type, undefined, ended.error);
        if (status === 402) return paymentFail(res, who.tenant, tool, { code: ended.error.type, message: ended.error.message });
        return fail(res, status, ended.error.message, status === 429 || status === 503 ? { "retry-after": "5" } : {}, ended.error.type);
      }
      const env = envelope(ended);
      // Under a key the answer is sent only once it is kept, so every retry gets this same answer.
      const done = await settle(ended, { status: 200, body: env }, Boolean(idem)).finally(() => directInFlight.delete(id));
      if (!done.kept) return fail(res, 503, idem ? `the ${tool} call may not have been kept under its Idempotency-Key — retry with the same key: it replays the answer once known` : `the ${tool} call's outcome could not be recorded — try again in a moment`, { "retry-after": "5" }, idem ? "idempotency_lost" : "unavailable");
      logEnd(ended);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return void res.end(JSON.stringify(done.env ?? env));
    }
    // Still running: the first answer is a 202, kept before it is sent (a keyed row) or written with it (a plain
    // call's first row, its hold in the same insert); the work is never queued again, and goes on when the caller
    // leaves.
    const pending = envelopeOf({ id, tool, state: "running", result: null, error: null, usage: null, expiresAt: Date.now() + KEEP_MS });
    let rowed = false;
    let unknownFirst = false;
    try {
      rowed = idem ? await commitFirst(id, theOwner, 202, pending) : await insertDetached(call, theOwner, pending, held);
    } catch (err) {
      opsError("gateway.tool_call_detach_failed", err, { tenant: who.tenant, kind: tool });
      // The write may have landed with its acknowledgement lost: what the row says is the first answer. Unreadable,
      // nothing is promised: a keyed call answers a 503 to retry under its key (below).
      const r = await getToolCall(id).then((x) => x, () => undefined);
      rowed = r?.firstStatus === 202 && r.owner === theOwner;
      if (r === undefined && idem) unknownFirst = true;
    }
    slotGoesWithWork = true;
    const detached = work
      .then(async (o) => {
        await settle(o, null, idem ? true : rowed);
        logEnd(o);
      })
      .catch((err) => opsError("gateway.tool_call_finish_failed", err, { tenant: who.tenant, kind: tool }))
      .finally(async () => {
        directInFlight.delete(id);
        await cust.held?.release().catch(() => undefined);
      });
    directInFlight.set(id, detached);
    if (!rowed) {
      // No row to poll (the database refused the write): the caller waits for the end instead, as a plain call does.
      const o = await work;
      await detached;
      if (idem) {
        // Under a key, only what the row says is answered, so a retry under it hears the same.
        const r = unknownFirst ? null : await getToolCall(id).catch(() => null);
        if (!r || r.state === "running" || (r.firstStatus !== null && r.firstStatus !== 200)) {
          return fail(res, 503, `the ${tool} call's answer was not recorded — retry with the same key: it replays the answer once known`, { "retry-after": "5" }, "idempotency_lost");
        }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return void res.end(JSON.stringify(envelopeOf(r)));
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return void res.end(JSON.stringify(envelope(o)));
    }
    res.writeHead(202, { "content-type": "application/json", "cache-control": "no-store", location: `/v1/${tool}/${id}`, "retry-after": "2" });
    res.end(JSON.stringify(pending));
  } finally {
    if (freeKey && owner && idem) await dropRow(id, owner).catch((err) => opsError("gateway.tool_call_forget_failed", err, { tenant: who.tenant, kind: tool }));
    if (!slotGoesWithWork) await cust.held?.release();
  }
}

/** GET /v1/search/{id}, /v1/fetch/{id}, /v1/debate/{id} (FOL-520): a call that answered 202, read until it ends,
 *  waiting up to `?wait=` (0–60 s, default 0). Only the key that started it, under the same end customer, reads it;
 *  any other caller — another account, another key of the same account, another customer — and a call that answered
 *  200 at once are told there is no such call. Free: polling never charges. */
async function directToolGetRoute(req: http.IncomingMessage, res: http.ServerResponse, tool: DirectTool, id: string): Promise<void> {
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");
  const auth = await inOrgBrand(res, authenticate(req.headers));
  if ("status" in auth) return fail(res, auth.status, auth.message, {}, auth.reason);
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: tool });
  const waitS = directWaitOf(req, 0);
  if (waitS === null) return fail(res, 400, "wait is a whole number of seconds from 0 to 60", {}, "invalid_tool_input");
  const raw = req.headers["x-foldrun-customer"];
  if (who.requireCustomer && raw === undefined) return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer");
  const customer = raw === undefined ? "" : ((Array.isArray(raw) ? raw[0] : raw) ?? "");
  if (customer) {
    const problem = customerProblem(customer);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
  }
  const mine = (r: ToolCallRow | null): r is ToolCallRow => !!r && r.tool === tool && r.tenant === who.tenant && r.keyId === who.keyId && r.customer === customer && r.firstStatus === 202;
  // Whose it is, read before anything may end it: a stranger's poll never ends another key's row.
  if (!mine(await getToolCall(id))) return fail(res, 404, `no such ${tool} call (answers are kept a day; only the key that started a call that answered 202 reads it)`, {}, "not_found");
  let r = await readForPoll(id);
  if (!mine(r)) return fail(res, 404, `no such ${tool} call (answers are kept a day; only the key that started a call that answered 202 reads it)`, {}, "not_found");
  const until = Date.now() + waitS * 1000;
  while (r.state === "running" && Date.now() < until) {
    const here = directInFlight.get(id);
    const left = until - Date.now();
    await (here ? orAfter(here, left) : sleepMs(Math.min(1000, left)));
    const next = await readForPoll(id);
    if (!mine(next)) return fail(res, 404, `no such ${tool} call (answers are kept a day; only the key that started a call that answered 202 reads it)`, {}, "not_found");
    r = next;
  }
  const running = r.state === "running";
  res.writeHead(running ? 202 : 200, { "content-type": "application/json", "cache-control": "no-store", ...(running ? { location: `/v1/${tool}/${id}`, "retry-after": "2" } : {}) });
  res.end(JSON.stringify(envelopeOf(r)));
}

/** The direct tool routes (FOL-520): POST /v1/<tool>, GET /v1/<tool>/{id}. */
const DIRECT_TOOLS: readonly DirectTool[] = ["search", "fetch", "debate"];
const DIRECT_ID = /^\/v1\/(search|fetch|debate)\/((?:search|fetch|debate)_[A-Za-z0-9_-]{16})$/;

/** Routes renamed on 29 Nov 2026 (FOL-518): the old path, for the 404 that says where it went. */
const MOVED_ROUTES: Readonly<Record<string, string>> = {
  "/v1/foldrun/transcribe": "POST /v1/transcribe",
  "/v1/foldrun/browse": "POST /v1/browse",
  "/v1/foldrun/review": "POST /v1/review",
};

// Exercise the HTTP routes and their real meter without opening a socket.
export { handle as handleGatewayRequestForTests, CaptureResponse as GatewayResponseForTests };

async function handle(req: http.IncomingMessage, res: http.ServerResponse, queued?: BatchWork, toolCallExtras?: ToolCallExtras): Promise<void> {
  // Watched from the start: a caller gone while the checks below wait on the
  // database must not be sent upstream (Codex review, 10 Nov 2026).
  let gone = false;
  res.on("close", () => {
    if (!res.writableFinished) gone = true;
  });
  requestIdOf(res);
  const method = (req.method ?? "GET").toUpperCase();
  const pathname = (req.url ?? "/").split("?")[0]!;
  // A request that sends `foldrun-server-tools: none` is told so on every answer, whatever the route or error.
  if (noServerTools(req)) res.setHeader("foldrun-server-tools", "none");
  if (pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    return void res.end("ok");
  }
  if (method === "GET" && pathname === "/v1/usage") return usageRoute(req, res);
  if (method === "POST" && pathname === "/v1/transcribe") return transcribeRoute(req, res);
  if (method === "POST" && pathname === "/v1/browse") return browseRoute(req, res);
  if (method === "POST" && pathname === "/v1/review") return reviewRoute(req, res);
  if (method === "POST" && pathname === "/v1/docs") return docsRoute(req, res);
  if (method === "POST" && pathname === "/v1/generate") return generateRoute(req, res);
  if (method === "POST" && pathname === "/v1/code_execution") return codeRoute(req, res);
  if (method === "GET" && /^\/v1\/code_execution\/cj_[A-Za-z0-9]{1,80}$/.test(pathname)) return codeGetRoute(req, res, pathname.slice("/v1/code_execution/".length));
  // The direct tool routes (FOL-520): nginx sends exactly these methods and paths here; any other method or path
  // under /v1/search stays the platform's (its old GET ?q= answers there where it moved).
  if (method === "POST" && DIRECT_TOOLS.some((t) => pathname === `/v1/${t}`)) return directToolRoute(req, res, pathname.slice("/v1/".length) as DirectTool);
  const direct = method === "GET" ? DIRECT_ID.exec(pathname) : null;
  if (direct) return directToolGetRoute(req, res, direct[1] as DirectTool, direct[2]!);
  // The old spellings (owner, 29 Nov 2026: no platform name in an API path,
  // FOL-518) are gone with no alias: a caller still using one is told where
  // the route lives now, and nothing runs.
  if (pathname === "/v1/foldrun" || pathname.startsWith("/v1/foldrun/")) {
    const now = MOVED_ROUTES[pathname];
    return fail(res, 404, `${pathname} was removed${now ? `: it is ${now} now` : ""} — update foldrun (npm i -g foldrun@latest)`, {}, "route_moved");
  }
  const batch = /^\/v1\/messages\/batches(?:\/(msgbatch_[a-zA-Z0-9_-]+)(?:\/(cancel|results))?)?$/.exec(pathname);
  const known = !!batch || (method === "POST" && (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens")) || (method === "GET" && pathname === "/v1/models");
  // Which server tools this gateway runs itself (FOL-313), on every answer of
  // these routes: a client offers a server tool only to a gateway that says
  // it runs it, so none is ever forwarded to a provider by an older one.
  // A request that sends `foldrun-server-tools: none` runs none, and every answer to it says so.
  // code_run is said only to an account it is on for (flag code-run), below once the key is known: koder offers every
  // tool a gateway says it runs, so an account without it is never offered a tool that would only refuse (FOL-303).
  const sayTools = (withCode: boolean) => res.setHeader("foldrun-server-tools", noServerTools(req) ? "none" : advertisedServerToolTypes().filter((t) => withCode || !/^code_(run|execution)_/.test(t)).join(","));
  if (known) sayTools(false);
  // An Anthropic SDK route foldrun does not serve: what to do instead (FOL-510).
  const unserved = known ? null : unservedSdkRoute(pathname, true);
  if (unserved) return fail(res, 404, unserved, { "x-should-retry": "false" }, "route_not_offered");
  if (!known) return fail(res, 404, `${method} ${pathname} is not served here — this gateway offers POST /v1/messages, POST /v1/messages/count_tokens, GET /v1/models, GET /v1/usage, POST /v1/transcribe, POST /v1/browse, POST /v1/review, POST /v1/docs, POST /v1/generate, POST /v1/code_execution, GET /v1/code_execution/{id}, POST /v1/search, POST /v1/fetch, POST /v1/debate and GET /v1/{search,fetch,debate}/{id}`, { "x-should-retry": "false" });
  if (!keyLookupReplaced() && !databaseEnabled()) return fail(res, 503, "the service could not answer just now. Try again in a few seconds");

  const auth = queued ? await authenticateRecord(await batchKeyLookup(queued.tenant, queued.key_id), Date.now()) : await inOrgBrand(res, authenticate(req.headers));
  // A batch's answers are kept, and read later from any host: in its organization's own brand, whatever host sent it.
  if (queued) await answerInOrgBrand(res, queued.tenant);
  if ("status" in auth) {
    noteCaller(res, { tenant: auth.tenant, key: auth.keyId, surface: "gateway" });
    return fail(res, auth.status, auth.message, {}, auth.reason);
  }
  const { who } = auth;
  noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: "gateway" });
  if (!noServerTools(req) && (await flagOn(who.tenant, "code-run").catch(() => false))) sayTools(true);

  // A plan key (a Claude login) answers Claude Code alone: Anthropic refuses a
  // subscription call that is not Claude Code's with a bare 429, so another
  // client — Claude Desktop's chat, above all — met three retries and an
  // unexplained "429" (17 Nov 2026, two testers). Said here, plainly, and the
  // login is not asked at all. Runs on the plan come through serveModelCall
  // from the egress proxy, not this door. Still a 429, the status Anthropic
  // gave: Claude Desktop sends its own connection test this way and, on a
  // 429, shows a card and lets the Code tab work; how it takes another
  // status is not known, so only the words change.
  if (who.grant.credential === "login" && method === "POST" && pathname === "/v1/messages" && !fromClaudeCode(req.headers["user-agent"])) {
    const raw = await readBody(req);
    const probe = queued || raw === "too-large" ? null : connectionTestOf(raw);
    // What the client was, never what it said: enough to tell Desktop's
    // test from its chat when a new version changes either.
    opsLog("info", "gateway.not_claude_code", { tenant: who.tenant, key: who.keyId, ...clientOf(req.headers["user-agent"]), answered: probe !== null, ...(probe ? { model: logModel(probe.model) } : {}), ...(raw === "too-large" ? {} : requestShape(raw)) });
    // Claude Desktop's own connection test (17 Nov 2026, owner: "remove
    // this"): answered here, a short OK, so its "Gateway returned an error"
    // card goes away. Nothing reaches Anthropic and nothing is counted.
    if (probe) return answerConnectionTest(res, probe);
    return fail(res, 429, NOT_CLAUDE_CODE, {}, "not_claude_code");
  }

  // FOL-168: which of the partner's own users this call is for, in
  // `x-foldrun-customer` (Claude Code sends it with ANTHROPIC_CUSTOM_HEADERS).
  // Checked BEFORE the key's buckets, so a blocked or busy customer never
  // spends the key's allowance; a call that names none is held to the key's
  // limits alone, as ever. A block list that cannot be read refuses.
  //
  // Open calls are looked at before any minute is counted: a call turned away
  // for want of a slot costs no minute, the key's or its customer's. A batch's
  // items are held to the whole of each limit and to half of it by themselves
  // (batchShare), and one turned away counts nothing.
  const takeOne = queued ? takeBatchSlot : takeSlot;
  const minute = queued ? batchMinute : (key: string, limit: number) => rateLimit(key, limit, 60);
  const keySlot = async () => {
    const slot = await takeOne(who.keyId, limits().concurrency);
    if (!slot.ok) {
      // Not counted, so said as it stands (FOL-510).
      const now = await rateLimitPeek(`gw:${who.keyId}`, limits().rpm, 60);
      sayRequestLimit(res, limits().rpm, now.remaining, now.retryAfter * 1000);
      throw new CustomerRefused(429, "too_many_open", `this key already has ${limits().concurrency} calls open at once`, 2);
    }
    // Gone while the checks waited: the close event already fired, so the
    // listener never will (Codex review, 10 Nov 2026).
    if (gone || res.destroyed) await slot.release();
    else res.on("close", () => void slot.release());
    if (!queued) return;
    const look = await batchMinuteLook(`gw:${who.keyId}`, limits().rpm);
    if (!look.allowed) throw new CustomerRefused(429, "key_rate", `this key has reached its limit of ${limits().rpm} requests a minute`, look.retryAfter);
  };
  let customer: string | null = null;
  const needsCustomer = method === "POST" && !batch?.[1];
  const rawCustomer = req.headers["x-foldrun-customer"];
  // A key that requires one refuses a call that names none (FOL-168).
  if (who.requireCustomer && needsCustomer && rawCustomer === undefined) {
    return fail(res, 400, "this key requires an end customer on every call: send x-foldrun-customer (Claude Code: ANTHROPIC_CUSTOM_HEADERS)");
  }
  if (rawCustomer !== undefined && needsCustomer) {
    const v = Array.isArray(rawCustomer) ? rawCustomer[0] : rawCustomer;
    const problem = customerProblem(v);
    if (problem) return fail(res, 400, `x-foldrun-customer: ${problem}`);
    customer = v as string;
    try {
      const held = await admitCustomerCall(who.tenant, customer, takeOne, who.authenticatedAt, { minute, keySlot });
      res.on("close", () => void held.release());
      // Gone while the check waited: the close already fired (Codex review).
      if (gone || res.destroyed) return void (await held.release());
    } catch (err) {
      if (queued && transientDatabaseError(err)) res.setHeader("retry-after", "5");
      return customerFail(res, err, customer as string);
    }
  } else {
    try {
      await keySlot();
    } catch (err) {
      return customerFail(res, err, "");
    }
  }
  if (gone || res.destroyed) return;

  // Load limits, per key, on every route and every kind of key (login keys
  // and the free routes included — none of those are held by a dollar
  // limit). A real rate limit is a 429 with Retry-After: waiting does help.
  const rate = await minute(`gw:${who.keyId}`, limits().rpm);
  // The caller's own limit, on every answer from here on (FOL-510): this
  // key's, or its organization's where that one is nearer. Never the
  // provider's: those headers do not pass (gateway-boundary.ts).
  sayRequestLimit(res, limits().rpm, rate.remaining, rate.retryAfter * 1000);
  if (!rate.allowed) return fail(res, 429, `this key has reached its limit of ${limits().rpm} requests a minute`, { "retry-after": String(rate.retryAfter) }, queued ? "key_rate" : undefined);
  if (gone || res.destroyed) return;

  if (batch) return batchRoute(req, res, who, customer, method, batch[1], batch[2]);
  // Debit once at the door, outside provider retries and server tool rounds.
  if (!queued && method === "POST" && pathname === "/v1/messages") {
    let rpm = Number(setting("gateway.org_rpm"));
    let orgOpen = Number(setting("gateway.org_concurrency"));
    try {
      const plan = await billing().gatewayOrgLimits?.(who.tenant);
      rpm = plan?.rpm ?? rpm;
      orgOpen = plan?.concurrency ?? orgOpen;
    } catch (err) {
      opsError("gateway.org_limits_unreadable", err);
    }
    if (gone || res.destroyed) return;
    // Calls open at once across the organization (22 Dec 2026: one
    // customer's servers sent thousands of calls in seconds on many keys,
    // each key's own limit summing past what the logins carry). Taken
    // before the minute's token, so a call refused here spends none.
    if (orgOpen > 0) {
      const held = await takeSlot(`org:${who.tenant}`, orgOpen);
      if (!held.ok) return fail(res, 429, `Your organization has ${orgOpen} model calls open at once already. Wait for one to finish and try again.`, { "retry-after": "2" }, "org_concurrency");
      res.on("close", () => void held.release());
      if (gone || res.destroyed) return void (await held.release());
    }
    if (rpm > 0) {
      const org = await takeToken(who.tenant, rpm);
      if (gone || res.destroyed) return;
      if (org.remaining < rate.remaining || !org.allowed) sayRequestLimit(res, rpm, org.remaining, org.resetMs);
      if (!org.allowed) return fail(res, 429, `Your organization has reached its limit of ${rpm} requests a minute. Wait briefly and try again.`, {
        "retry-after": String(org.retryAfter),
      }, "org_rpm");
    }
  }
  const q = (req.url ?? "").indexOf("?");
  return serveModelCall(req, res, who, { toolCallExtras, method, pathname, search: q >= 0 ? (req.url ?? "").slice(q) : "", customer, isGone: () => gone, batch: queued });
}

/** The requests-a-minute limit nearest to the caller, in Anthropic's header
 *  names, which every SDK and dashboard already reads. */
function sayRequestLimit(res: http.ServerResponse, limit: number, remaining: number, resetMs: number): void {
  res.setHeader("anthropic-ratelimit-requests-limit", String(limit));
  res.setHeader("anthropic-ratelimit-requests-remaining", String(remaining));
  res.setHeader("anthropic-ratelimit-requests-reset", new Date(Date.now() + resetMs).toISOString());
}

// A batch the account cannot pay for is refused at create, as a direct call
// is (B, 19 Dec 2026): the same account check per provider (and fast mode)
// its requests name. An unroutable request is left to the item's own error.
async function batchCreditRefusal(who: GatewayWho, body: unknown, customer: string | null): Promise<(NonNullable<Awaited<ReturnType<typeof accountStands>>> & { name?: string }) | null> {
  const requests = (body as { requests?: unknown } | null)?.requests;
  if (!Array.isArray(requests)) return null;
  const seen = new Set<string>();
  const bedrockEnabled = walletBedrockEnabled();
  for (const r of requests) {
    const params = (r as { params?: unknown } | null)?.params;
    if (!params || typeof params !== "object") continue;
    const route = routeOf("POST", "/v1/messages", mapModel(Buffer.from(JSON.stringify(params)), who.grant.models));
    if ("error" in route) continue;
    // Preflight only. Each queued item re-enters admission with the current grant.
    const asked = namedModel(route.body);
    if (bedrockEnabled && !usesBedrockSupply(route.provider) && !walletKeySupply(route.provider)) return { status: 503, code: "model_unavailable", message: "that model is not available right now", name: asked ?? undefined };
    const funded = bedrockEnabled;
    const metered = funded ? !!customer || !!who.requireCustomer : route.provider === "anthropic" && who.grant.credential !== "login" && !ownModelKeysOn()
      && !(accountRouteFn(who.tenant, { provider: "anthropic", ...(asked ? { model: providerOfModel(asked)?.model ?? asked } : {}) }).kind === "login" && !who.requireCustomer && !customer);
    const seat = `${route.provider}:${route.fastMode ? "fast" : ""}:${metered ? "metered" : ""}`;
    if (seen.has(seat)) continue;
    seen.add(seat);
    const mark = route.fastMode || funded ? { topUpsOnly: true as const } : cloudPayerMark(who.tenant);
    const refused = await accountStands(who.tenant, route.provider, { kind: "coding", ...mark, ...(metered ? { metered } : {}) });
    if (refused) return { ...refused, name: namedModel(route.body) ?? undefined };
  }
  return null;
}

async function batchRoute(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, customer: string | null, method: string, id?: string, action?: string) {
  try {
    const scheme = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
    // A prefix-stripping proxy can publish its mount when the discovery URL is unset.
    const forwarded = req.headers["x-forwarded-prefix"];
    const prefix = typeof forwarded === "string" && /^(?:\/[A-Za-z0-9_-]+)+\/?$/.test(forwarded) ? forwarded.replace(/\/+$/, "") : "";
    const direct = process.env.FOLDRUN_GATEWAY_URL?.trim().replace(/\/+$/, "") || (req.headers.host ? `${scheme}://${req.headers.host}${prefix}` : "");
    const base = direct && brandOf(res) === "foldrun" && fromIranHeaders(req.headers) ? iranFrontUrl() ?? direct : direct;
    let reply: unknown;
    if (!id && method === "POST") {
      const bytes = Number(setting("gateway.batch_max_bytes"));
      const body = await readBody(req, bytes);
      if (body === "too-large") return fail(res, 413, `the batch is over ${Math.floor(bytes / 1048576)} MB. Split it into smaller batches`);
      const kept: Record<string, string> = {};
      for (const name of ["anthropic-beta", "user-agent", "foldrun-server-tools", "host", PROJECT_HEADER]) {
        const v = req.headers[name];
        if (typeof v === "string") kept[name] = v;
      }
      const parsed = jsonObject(body);
      const refused = await batchCreditRefusal(who, parsed, customer);
      if (refused) return refused.status === 402 && needsCredits(refused.code) ? paymentFail(res, who.tenant, refused.name, refused) : fail(res, refused.status, refused.message, {}, refused.code);
      const version = req.headers["anthropic-version"];
      const search = allowedQuery("/v1/messages", new URL(req.url!, "http://localhost").search, "anthropic");
      reply = batchView(await createBatch(who.tenant, who.keyId, customer, typeof version === "string" ? version : null, kept, parsed, search,
        async params => (await historyExtras(who.tenant, params)).entries()), base);
    } else if (!id && method === "GET") reply = await listBatches(who.tenant, new URLSearchParams(req.url?.split("?")[1]), base);
    else if (id && !action && method === "GET") reply = batchView(await getBatch(who.tenant, id), base);
    else if (id && !action && method === "DELETE") reply = await deleteBatch(who.tenant, id);
    else if (id && action === "cancel" && method === "POST") reply = batchView(await cancelBatch(who.tenant, id), base);
    else if (id && action === "results" && method === "GET") {
      const lines = await batchResults(who.tenant, id, entries => saveExtras(who.tenant, entries));
      res.writeHead(200, { "content-type": "application/binary", "cache-control": "no-store", "content-disposition": `attachment; filename="${id}.jsonl"` });
      await pipeline(Readable.from(lines), res);
      return;
    } else return fail(res, 404, "unknown message batch route");
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(reply));
  } catch (e) {
    if (e instanceof BatchError) return fail(res, e.status, e.message);
    if (res.destroyed) return;
    throw e;
  }
}

/** Re-enter the public door with the submitting key's current grant. Its secret never enters the queue. */
export async function runBatchMessage(w: BatchWork, signal: AbortSignal) {
  signal.throwIfAborted();
  const payload = Buffer.from(JSON.stringify(w.params));
  const req = Object.assign(Readable.from([payload]), {
    method: "POST", url: "/v1/messages" + (w.search ?? ""), complete: true,
    headers: { ...w.headers, "content-type": "application/json", "content-length": String(payload.length),
      ...(w.api_version ? { "anthropic-version": w.api_version } : {}), ...(w.customer ? { "x-foldrun-customer": w.customer } : {}) },
  }) as unknown as http.IncomingMessage;
  const cap = new CaptureResponse(true);
  const res = cap as unknown as http.ServerResponse;
  answerBrands.set(res, brandOfHost(req.headers.host));
  const reading = streamBuffer(cap.out);
  const stop = () => cap.destroy();
  signal.addEventListener("abort", stop, { once: true });
  const extras = new ToolCallExtras();
  for (const [id, value] of w.toolExtras ?? []) extras.keep(id, value);
  try { await handle(req, res, w, extras); }
  catch (e) {
    opsError("gateway.batch_door_failed", e, { tenant: w.tenant });
    if (!res.headersSent) {
      const down = transientDatabaseError(e);
      fail(res, down ? 503 : 500, "the gateway could not complete this request", down && cap.awaitingBatchDispatch ? { "retry-after": "5" } : {});
    } else {
      cap.destroy();
      await reading;
      throw e;
    }
  } finally { signal.removeEventListener("abort", stop); }
  const raw = await reading;
  const status = loggedStatus(res);
  const body = jsonObject(raw);
  if (status === 200 && body?.type === "message") return { status, body, toolExtras: extras.size ? extras.entries() : undefined };
  const failure = status >= 400 ? status : 502;
  return { status: failure, body: JSON.parse(keptErrorBody(failure, raw).toString()) as Record<string, unknown>, retryAfter: cap.getHeader("retry-after"), retryable: cap.batchRetryable };
}

/** Who the call is metered as when it is metered (extra usage, or a key on
 *  foldrun's models): a gateway key's own job, or — for a run's call that
 *  came through the egress proxy — the run and its step. */
export interface ModelCallOptions {
  batch?: Pick<BatchWork, "attempt" | "continuation" | "loginRecordPending" | "settleLogin">;
  /** Provider metadata shared across the rounds of one batch tool loop. */
  toolCallExtras?: ToolCallExtras;
  hasProjectFiles?: boolean;
  method: string;
  pathname: string;
  /** The query as it came ("" or "?…"): only the route's allowed parameters
   *  are sent on (FOL-508, gateway-body-checks.ts allowedQuery). */
  search: string;
  /** FOL-168: the end customer, already checked by the caller. */
  customer: string | null;
  isGone: () => boolean;
  /** The admitCall caller for a metered call; default the key's own job. */
  meterAs?: CallWho;
  /** A login call only on a pooled login, never the install's own one
   *  (loginToken): a run on the subscription is counted, or not sent. */
  poolOnly?: boolean;
  /** A run's call on the operator's own credential (the egress proxy's
   *  door, SupplyGrant.via "operator", the account already asked): sent on
   *  that credential, not metered here — the step's own tokens are billed
   *  (store.ts supplyBillsTokens), so metering it too would charge twice. */
  operatorRun?: boolean;
  /** The lease says the door meters it (core OPERATOR_DOOR_TOKEN): the
   *  door is the step's one meter. Absent — a lease from an older worker,
   *  whose step bills its own tokens — sent unmetered, never both. */
  operatorMetered?: boolean;
  /** With operatorRun: the step has sub-agents of their own sandbox to hand
   *  work to (the lease's `delegates`, written by the runner from the agent
   *  file, never by the sandbox), so it may sit waiting on one past five
   *  minutes with its prompt cache still wanted (FOL-456). Read no more since
   *  6 Dec 2026: every cache point is five minutes (see serveModelCall). */
  waitsOnOthers?: boolean;
  /** A run's call from the egress proxy (foldrun's door): the provider its
   *  lease was granted for — a model of another is refused — and whether
   *  the run is a test. The lease already carries the runner's decision on
   *  the credential: the account's route is not asked again here. */
  /** `secondModel`: the tools: [debate, review] grant the runner wrote on the lease (FOL-418); null, none. */
  fromLease?: { provider: SupplyProviderName; test: boolean; secondModel?: { tools: ("debate" | "review")[]; model: string } | null; /** FOL-695: the run was started with its own hosts — the door fetches and searches nothing for it. */ runHeld?: boolean };
  /** The request body, already read (the server-tool loop reads it once and
   *  sends each round's own body). Absent: read from `req`. */
  body?: Buffer;
  /** A call the door makes itself to a second model, for model_debate and
   *  code_review (FOL-416, FOL-417): admitted and metered at the price
   *  list. A Claude second opinion can use the login pool, metered
   *  separately from the requesting round. */
  secondModel?: boolean;
  /** Told who pays each call sent, for a run's trace. */
  paidBy?: (payer: "subscription credits" | "top-up credits" | `top-up credits: ${string}`) => void;
  /** A test run's call made by the door itself (a second model): held to
   *  read-safe hosts, so never sent on a subscription login (FOL-549). */
  testRun?: boolean;
}

/** A login round keeps its limits but its tools spend credits, even
 *  inside the login's share (owner, 16 Dec 2026). On the operator's
 *  credential keep the old cover and finishing rules. */
export const loginTools = (meterAs: CallWho): CallWho => {
  const { planCover: _drop, ...rest } = meterAs;
  return { ...rest, noWalletGrace: true, ...cloudPayerMark(meterAs.tenant) };
};

/** The runners with each call held and charged (FOL-313, holdToolCall):
 *  the payer is the latest round's; none yet (no round reached the meter)
 *  runs free. A call the meter refuses answers `unavailable`, costs nothing. */
export function pricedRunners(inner: ToolRunners, payerOf: () => { who: CallWho; provider: SupplyProviderName } | null, hold: typeof holdToolCall = holdToolCall, outputProject?: string, saveFile?: import("./gateway-file-save.ts").SaveFile): ToolRunners {
  const priced = async <T extends object>(tool: PricedTool, run: () => Promise<T>, refused: T): Promise<T | WalletRefusal> => {
    const p = payerOf();
    if (!p) return run();
    const h = await hold(p.who, tool, p.provider).catch(() => ({ ok: false as const, message: "the meter did not answer" }));
    // Refused for want of top-ups (FOL-784): said as that, with the meter's sentence (how to top up), never as
    // "unavailable"; nothing ran and nothing is charged. Any other refusal answers as before.
    if (!h.ok) {
      if (!("code" in h) || !needsCredits(h.code)) return refused;
      return { error: WALLET_ONLY_UNFUNDED, message: toolsMessage(h.message), ...(h.creditError ? { creditError: h.creditError } : {}) };
    }
    let ok = false;
    try {
      const r = await run();
      // A replay of a call already charged is not charged again.
      ok = !("error" in r) && !("replayed" in r && r.replayed);
      return r;
    } finally {
      await h.close(ok).catch((err) => opsError("gateway.tool_charge_failed", err, { tenant: p.who.tenant, kind: tool }));
    }
  };
  const browse = inner.browse;
  return {
    creditError: async (name) => {
      const p = payerOf();
      return p && await creditErrorFor(p.who.tenant, name);
    },
    search: (q, ctx) => priced("web_search", () => inner.search(q, ctx), { error: "unavailable" as const }),
    fetchPage: (url, opts) => priced("web_fetch", () => inner.fetchPage(url, opts), { error: "unavailable" as const }),
    // Charged only when the page came back (a cut-off or failed browse is free).
    ...(browse ? { browse: (input, ctx) => priced("web_browse", () => browse(input, ctx), { error: "unavailable" as const }) } : {}),
    // file_extract (FOL-569): held and charged inside the extraction (extract.ts extractFile) — the parser's
    // bound held before the work, settled at the pages and minutes it read — on the round's payer, as code_run is.
    ...(inner.generate ? { generate: (input, ctx) => inner.generate!(input, { ...ctx, payer: payerOf(), outputProject, ...(saveFile ? { saveFile } : {}) }) } : {}),
    ...(inner.extract ? { extract: (input, ctx) => inner.extract!(input, { ...ctx, payer: payerOf() }) } : {}),
    // docs_read (FOL-303): one look-up at pricing.tool_docs, charged only when
    // the docs came back (not found, nothing for the topic, Context7 busy or
    // silent: free), as POST /v1/docs is.
    // foldrun's own docs (FOL-628, library "foldrun") are free: no hold, the meter never asked.
    ...(inner.docs ? { docs: (input, ctx) => (isFoldrunLibrary(input.library) ? inner.docs!(input, ctx) : docsNotPriced() ? Promise.resolve({ error: "unavailable" as const }) : priced("docs_read", () => inner.docs!(input, ctx), { error: "unavailable" as const })) } : {}),
    // code_run (FOL-303): held and charged by its job, not per call here — the hold is its worst case (size × the
    // whole timeout) and the worker settles it at the seconds it ran; the payer is the round's.
    ...(inner.code ? { code: (input, ctx) => inner.code!(outputProject ? { ...input, outputProject } : input, { ...ctx, payer: payerOf() }) } : {}),
    ...(inner.liveContainer ? { liveContainer: inner.liveContainer.bind(inner) } : {}),
    ...(inner.exec ? { exec: (input, ctx) => inner.exec!(outputProject && "command" in input ? { ...input, outputProject } : input, { ...ctx, payer: payerOf() }) } : {}),
  };
}

/** The most a second model's reply may weigh as it comes back (16,000 tokens of text is far under it). */
const SECOND_REPLY_MAX = 1024 * 1024;

let serverToolRunnersFn: (tenant: string, keyId: string | null) => ToolRunners = platformRunners;
export function setServerToolRunnersForTests(fn: ((tenant: string, keyId: string | null) => ToolRunners) | null): void {
  serverToolRunnersFn = fn ?? platformRunners;
}

/** A model call's answer, caught in memory instead of sent: one round of the
 *  server-tool loop. serveModelCallOnce writes to it exactly as to a caller;
 *  the loop reads the status, the headers and the body as it streams.
 *  Backpressure carries through: a slow reader holds the provider's stream. */
class CaptureResponse extends Writable {
  statusCode = 200;
  creditError?: CreditError;
  /** Who this round was metered as — the payer of the tool calls it asks
   *  for (FOL-313) — and the provider it went to. */
  meterWho: { who: CallWho; provider: SupplyProviderName } | null = null;
  awaitingBatchDispatch: boolean;
  /** An explicit retry decision for a refusal made by the door. */
  batchRetryable?: boolean;
  headersSent = false;
  readonly out = new PassThrough();
  readonly head: Promise<{ status: number; headers: Record<string, string> }>;
  private headers: Record<string, string> = {};
  private gotHead!: (h: { status: number; headers: Record<string, string> }) => void;
  constructor(batch = false) {
    super();
    this.awaitingBatchDispatch = batch;
    this.head = new Promise((r) => (this.gotHead = r));
    this.on("finish", () => {
      this.flushHead();
      this.out.end();
    });
    this.on("close", () => {
      this.flushHead();
      if (!this.out.writableEnded) this.out.end();
    });
  }
  setHeader(name: string, value: number | string | readonly string[]): this {
    this.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
    return this;
  }
  getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }
  writeHead(status: number, a?: unknown, b?: unknown): this {
    const given = (typeof a === "object" && a ? a : typeof b === "object" && b ? b : {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(given)) if (v !== undefined) this.headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
    this.statusCode = status;
    this.headersSent = true;
    this.gotHead({ status, headers: { ...this.headers } });
    return this;
  }
  private flushHead(): void {
    if (!this.headersSent) this.writeHead(this.statusCode);
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.flushHead();
    if (this.out.destroyed) return cb(new Error("the round is no longer read"));
    if (this.out.write(chunk)) return cb();
    // Waits for the reader, or ends when the reader is gone (destroyed):
    // never a callback left hanging, so the round's meter still settles.
    const go = (err?: Error) => {
      this.out.off("drain", ok);
      this.out.off("close", gone);
      cb(err);
    };
    const ok = () => go();
    const gone = () => go(new Error("the round is no longer read"));
    this.out.once("drain", ok);
    this.out.once("close", gone);
  }
}

/** What a request's earlier turns hold that only Anthropic could read. */
const hasServerBlocks = (json: Record<string, unknown>) =>
  Array.isArray(json.messages) && (json.messages as { content?: unknown }[]).some((m) => Array.isArray(m?.content) && (m.content as { type?: unknown }[]).some((b) => b?.type === "server_tool_use" || b?.type === "mcp_tool_use" || b?.type === "mcp_tool_listing" || RESULT_TYPES.has(String(b?.type))));

/**
 * One model call, after the caller is known — with Anthropic's server tools
 * run here, never by the provider (FOL-313, owner 25 Nov 2026). A request
 * that names none goes straight to serveModelCallOnce, as before. One that
 * names a server tool this door runs is served by the loop in
 * server-tools.ts, each round a full model call of its own (admitted,
 * metered, retried as any other); one naming a server tool it does not run
 * is refused on every key, the login keys included, which used to send it to
 * Anthropic. A count_tokens call is counted on the request the provider
 * would see.
 */
/** How a model call ended, in a word to count (26 Nov 2026): it finished;
 *  the caller's connection closed first; the provider's stream broke off
 *  while the caller was still there; the provider went quiet past IDLE_MS;
 *  or it was refused. */
export type CallEnd = "complete" | "client_closed" | "upstream_cut" | "timeout" | "refused";
/** Where the call stood when it ended: the request was still coming in, it
 *  was waiting for the provider's first byte, or the reply was going out. */
export type CallPhase = "upload" | "wait" | "stream";

/** What a code path saw that the response alone cannot say. The first note
 *  stands. */
const endNotes = new WeakMap<object, CallEnd>();
export function noteEnd(res: object, how: CallEnd): void {
  if (!endNotes.has(res)) endNotes.set(res, how);
}

function providerTimedOut(signal: AbortSignal, error: unknown): boolean {
  // Undici's body timer can fire before the gateway idle timer. Fetch wraps its error as the cause.
  const err = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return signal.reason?.name === "TimeoutError" || err?.code === "UND_ERR_BODY_TIMEOUT" || err?.cause?.code === "UND_ERR_BODY_TIMEOUT";
}

/** The caller's country as the edge names it (Cloudflare's CF-IPCountry):
 *  two lower-case letters, or nothing. "XX" (unknown) and "T1" (Tor) are not
 *  countries. Only a count per country is ever kept, never an address. The
 *  header is only as good as the edge: a caller who reaches the origin
 *  without it can send any country, so this is for statistics, not a gate. */
export function countryOf(headers: http.IncomingHttpHeaders): string | undefined {
  const v = headers["cf-ipcountry"];
  const c = typeof v === "string" ? v.trim().toUpperCase() : "";
  return /^[A-Z]{2}$/.test(c) && c !== "XX" ? c.toLowerCase() : undefined;
}

export function callEnd(o: { finished: boolean; status: number; note?: CallEnd; requestIn: boolean; headersSent: boolean }): { outcome: CallEnd; phase: CallPhase } {
  const phase: CallPhase = !o.requestIn ? "upload" : !o.headersSent ? "wait" : "stream";
  if (!o.finished) return { outcome: "client_closed", phase };
  if (o.note) return { outcome: o.note, phase };
  if (o.status === 504) return { outcome: "timeout", phase };
  return { outcome: o.status >= 400 ? "refused" : "complete", phase };
}

/** One `gateway.call_end` line per call the door serves: the caller's
 *  country, the size its request declared, how long the call lasted, the
 *  bytes sent back (the socket's count, headers included), the status, and
 *  how and where it ended. Counts only (core ops-log FIELDS); no address, no
 *  content. On this line `inputTokens` is every input token the provider
 *  counted, cache reads and writes included (gateway.call's leaves the cached
 *  ones out), so reqBytes / inputTokens is the call's bytes per token (FOL-612). A call a run makes through its lease is not the door's caller and
 *  is not logged here.
 *
 *  Behind nginx the door never sees a slow upload: nginx reads the whole body
 *  (`proxy_request_buffering on`) before it passes the request on, so a
 *  caller that drops while sending never reaches this line — that shows in
 *  nginx's own log (499), not here. */
function watchCall(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, opts: ModelCallOptions): void {
  if (opts.fromLease || opts.method === "GET" || typeof res.once !== "function") return;
  const t0 = Date.now();
  const sock = req.socket;
  const out0 = sock?.bytesWritten ?? 0;
  const requestId = requestIdOf(res);
  const traceId = traceIdOf(req.headers);
  const declared = /^\d{1,12}$/.test(String(req.headers["content-length"] ?? "")) ? Number(req.headers["content-length"]) : undefined;
  res.once("close", () => {
    const { outcome, phase } = callEnd({ finished: res.writableFinished, status: loggedStatus(res), note: endNotes.get(res), requestIn: req.complete, headersSent: res.headersSent });
    const seen = observed.get(res);
    const shape = seen?.request !== undefined ? callShape(seen.request, seen.tap?.result()) : null;
    if (seen) seen.shape = shape; // watchRefusal reads it: a reply is parsed once
    const totalInput = shape ? shape.inputTokens + shape.cachedInputTokens : 0;
    if (seen?.request !== undefined) {
      const ms = Date.now() - t0;
      recordGatewayCall({ provider: seen.provider ?? "other", model: seen.model ?? "other", client: clientOf(req.headers["user-agent"]).client, status: res.headersSent ? loggedStatus(res) : 0, ms, shape });
      const who2 = clientOf(req.headers["user-agent"]);
      const callId = crypto.randomUUID();
      recordGatewayCallRow({ id: callId, tenant: who.tenant, key: who.keyId, client: who2.client, clientVersion: who2.clientVersion ?? null, provider: seen.provider ?? "other", model: seen.model ?? "other", status: res.headersSent ? loggedStatus(res) : 0, ms, requestId, traceId: traceId ?? null, inputTokens: shape?.inputTokens ?? 0, outputTokens: shape?.outputTokens ?? 0, tools: shape?.toolsOffered ?? 0, toolCalls: shape?.toolCalls ?? 0, parallelCalls: shape?.parallelCalls ?? 0, repeatedCalls: shape?.repeatedCalls ?? 0, toolErrors: shape?.toolErrors ?? 0, stopReason: shape?.stopReason ?? null, families: (shape?.families as Record<string, number>) ?? null });
      if (seen.tap) { const st = seen.tap.toolInputs(); if (st.length) void recordTraceSteps(who.tenant, callId, who2.client, st); }
      opsLog("info", "gateway.call", { requestId, traceId, upstreamId: seen.upstreamId, tenant: who.tenant, key: who.keyId, ...clientOf(req.headers["user-agent"]), model: seen.model, provider: seen.provider, status: res.headersSent ? loggedStatus(res) : undefined, ms, tools: shape?.toolsOffered, toolCalls: shape?.toolCalls, parallelCalls: shape?.parallelCalls, toolErrors: shape?.toolErrors, stopReason: shape?.stopReason, inputTokens: shape?.inputTokens, outputTokens: shape?.outputTokens, outcome });
    }
    opsLog(outcome === "complete" || outcome === "refused" ? "info" : "warn", "gateway.call_end", {
      requestId,
      traceId,
      tenant: who.tenant,
      key: who.keyId,
      country: countryOf(req.headers),
      outcome,
      phase,
      status: res.headersSent ? loggedStatus(res) : undefined,
      ms: Date.now() - t0,
      reqBytes: declared,
      bytes: sock ? sock.bytesWritten - out0 : undefined,
      // For the hold's bytes-per-token ratio (FOL-612): with reqBytes, every
      // input token the provider counted (cached ones too), and whose.
      inputTokens: totalInput || undefined,
      provider: seen?.provider,
      model: seen?.model || undefined,
    });
  });
}

/** The prompt check (prompt-guard.ts) on one request: true when it must not be sent.
 *  In record mode nothing waits for it, so recording never slows a call; in block mode the answer is needed before
 *  anything is sent, so the call waits, within the checker's own budget. */
async function promptBlocked(req: http.IncomingMessage, requestId: string, who: GatewayWho, json: Record<string, unknown>): Promise<boolean> {
  const mode = promptGuardMode();
  if (mode === "off") return false;
  const client = clientOf(req.headers?.["user-agent"]).client;
  const model = typeof json.model === "string" ? logModel(json.model) : null;
  const since = beginOf(req);
  const keep = (got: GuardVerdict) => {
    // Unchecked is the checker's trouble, not the person's: it is in the log (gateway.prompt_guard_failed), never a flag.
    if (got.level === "none") return;
    const action = got.level === "block" && mode === "block" ? "blocked" : "recorded";
    const category = got.category ?? "illicit_violent";
    if (!newFlag(got.text ?? category, who.keyId, action)) return;
    recordPromptFlag({
      tenant: who.tenant, key: who.keyId, source: "foldrun", action, category, client, model, requestId, since,
      detail: {
        rule: GUARD_RULE, mode, limits: thresholds(),
        ...(got.scores ? Object.fromEntries(Object.entries(got.scores).map(([k, v]) => [k, Number(v.toFixed(4))])) : {}),
        ...(got.score !== undefined ? { score: Number(got.score.toFixed(4)) } : {}),
        ...(got.model ? { checker: got.model } : {}),
        ...(got.converted ? { converted: true } : {}),
        ...(got.truncated ? { truncated: true } : {}),
      },
    });
  };
  if (mode === "record") {
    // Fire and forget: its own failure must not fail the call either.
    flagsPending(readPrompts(who.tenant, json, mode).then((all) => all.forEach(keep)).catch((err) => opsError("gateway.prompt_guard_failed", err, { tenant: who.tenant })));
    return false;
  }
  const all = await readPrompts(who.tenant, json, mode);
  all.forEach(keep);
  return all.some((v) => v.level === "block");
}

/** A model's refusal is kept with its category, whoever asked: a key at the
 *  door or a run (watchCall leaves runs out). */
function watchRefusal(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, requestId?: string): void {
  if (typeof res.once !== "function") return;
  const since = beginOf(req);
  res.once("close", () => {
    const seen = observed.get(res);
    const shape = seen?.shape !== undefined ? seen.shape : seen?.tap ? callShape({}, seen.tap.result()) : null; // the reply alone: a run's request can be 32 MB
    if (!seen || (shape?.stopReason !== "refusal" && !seen.refused)) return;
    recordPromptFlag({ tenant: who.tenant, key: who.keyId, source: "provider", action: "refused", category: shape?.refusalCategory ?? "unnamed", client: clientOf(req.headers?.["user-agent"]).client, model: seen.model, requestId: requestId ?? requestIdOf(res), upstreamId: seen.upstreamId, since });
  });
}

/** A refusal in a reply put into Anthropic's format here, which has no tap: these providers name no category. */
function noteRefused(res: http.ServerResponse, who: RefusedCall): void {
  const o = observe(res);
  o.refused = true;
  o.model ??= String(who.model ?? "");
}

export async function serveModelCall(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, opts: ModelCallOptions): Promise<void> {
  // A run's call through the egress proxy comes here without the door's own
  // authentication, so nothing had named its caller: its refusals logged
  // `gateway.refused` with no account (21 Dec 2026, supply_busy alarm, the
  // runs could only be found by time). Name it here when the door has not.
  if (!callers.has(res)) noteCaller(res, { tenant: who.tenant, key: who.keyId, surface: opts.fromLease ? "egress" : "gateway" });
  // A run's call has no brand's Host either, and what it is told ends up in the step's result.
  if (opts.fromLease) await answerInOrgBrand(res, who.tenant);
  requestIdOf(res);
  watchCall(req, res, who, opts);
  watchRefusal(req, res, who);
  return serveModelCallRouted(req, res, who, opts);
}

export function fileReadFailure(res: http.ServerResponse, tenant: string, err: unknown): void {
  if (err instanceof FileRequestError) return fail(res, err.status, err.message, { "x-should-retry": String(err.status >= 500) }, undefined, undefined, undefined, { verbatim: true });
  opsError("gateway.file_read_failed", err, { tenant });
  return fail(res, 503, "project storage could not be read — try again");
}

async function serveModelCallRouted(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, opts: ModelCallOptions): Promise<void> {
  if (opts.method !== "POST" || (opts.pathname !== "/v1/messages" && opts.pathname !== "/v1/messages/count_tokens")) return serveModelCallOnce(req, res, who, opts);
  let raw = opts.body ?? await readBody(req);
  if (raw === "too-large" || raw.length > MAX_BODY) return fail(res, 413, `the request is over ${MAX_BODY / 1024 / 1024} MB`);
  let parsed = jsonObject(raw);
  // Claude Code's own system prompt only, for a person's command line (own-system-prompt.ts); a run's step is ours.
  if (parsed && !opts.body && !opts.fromLease && !opts.operatorRun && setting("gateway.claude_default_prompt_only") === true && fromClaudeCommandLine(req.headers["user-agent"])) {
    const own = ownSystemPrompt(parsed);
    if (own) opsLog("info", "gateway.own_system_prompt", { tenant: who.tenant, key: who.keyId, requestId: requestIdOf(res), kind: own.kind });
    if (own?.kind === "replaced") return fail(res, 400, OWN_SYSTEM_PROMPT, { "x-should-retry": "false" }, "system_prompt_not_accepted");
    if (own) {
      parsed = own.json;
      raw = Buffer.from(JSON.stringify(parsed));
      if (!res.headersSent) res.setHeader?.("foldrun-system-prompt", "default");
    }
  }
  // FOL-695: a run held to its hosts hands the provider no URL to fetch.
  if (opts.fromLease?.runHeld && mediaUrlIn(raw)) return fail(res, 403, RUN_HOSTS_MEDIA, { "x-should-retry": "false" });
  if (parsed && opts.pathname === "/v1/messages" && !opts.batch) {
    try {
      validateMessageTools(parsed, req.headers["anthropic-beta"]);
    } catch (err) {
      if (err instanceof ServerToolRefusal) return fail(res, 400, err.message, { "x-should-retry": "false" }, err instanceof InvalidToolDeclaration ? undefined : "server_tool_not_offered");
      throw err;
    }
  }
  // Before anything of it reaches a model, count_tokens too. Not for a round of a tool loop (opts.body): the
  // person's words were read on the first.
  if (parsed && (!opts.body || opts.batch)) {
    const blocked = await promptBlocked(req, requestIdOf(res), who, parsed);
    if (res.destroyed || opts.isGone()) return;
    if (blocked) return fail(res, 400, PROMPT_BLOCKED, { "x-should-retry": "false" }, "prompt_blocked");
  }
  // Messages keeps fast speed for pricing and the advisor for local execution.
  const kept = withoutDroppedBetaParts(req.headers, raw, opts.pathname === "/v1/messages");
  logDroppedParts(kept.dropped, who.tenant, "gateway");
  const droppedBetas = droppedBetaNames(req.headers);
  if (droppedBetas.length && !res.headersSent) res.setHeader?.("foldrun-dropped-betas", droppedBetas.join(","));
  let body = kept.body ?? raw;
  const json = body === raw ? parsed : jsonObject(body);
  if (!json) return serveModelCallOnce(req, res, who, { ...opts, body });
  let plan: ReturnType<typeof mcpPlan>;
  if (opts.pathname === "/v1/messages" && !opts.body && !opts.batch) {
    try {
      plan = mcpPlan(json, req.headers["anthropic-beta"]);
      if (plan) {
        if (opts.fromLease?.runHeld) return fail(res, 403, RUN_HOSTS_MEDIA, { "x-should-retry": "false" });
        // Keep credentials entirely outside the provider request and tool loop.
        delete json.mcp_servers;
        body = Buffer.from(JSON.stringify(json));
      }
    } catch (err) {
      if (err instanceof McpRequestError) return fail(res, 400, err.message, { "x-should-retry": "false" });
      throw err;
    }
  }
  if (stripCodeOutputs(json)) body = Buffer.from(JSON.stringify(json));
  const reading = new AbortController();
  const stop = () => reading.abort();
  res.once("close", stop);
  try {
    if (res.destroyed || opts.isGone()) return;
    const expanded = await inlineFileSources(json, who.tenant, who.fileAccess, req.headers[PROJECT_HEADER], reading.signal);
    if (reading.signal.aborted) return;
    if (expanded) {
      body = expanded;
      opts = { ...opts, hasProjectFiles: true };
    }
  } catch (err) {
    if (reading.signal.aborted) return;
    return fileReadFailure(res, who.tenant, err);
  } finally {
    res.off("close", stop);
  }
  // FOL-508: nothing kept on the provider's side (a container, a file id, MCP
  // servers, an earlier message's id), before a hold, a tool or a send. Every
  // credential this door sends on is pooled — the platform's key, a login of
  // the pool or the install, the operator's — so every call here is checked;
  // a caller's own key never comes through the door (see gateway-body-checks.ts).
  // Only the server-tool path below resolves a foldrun container and removes it before sending.
  // An already-read body goes straight to serveModelCallOnce and needs the full provider-state check.
  const handlesContainer = !opts.body && namesCodeExecution(json);
  const stateRef = providerStateRef(handlesContainer ? { ...json, container: undefined } : json, "pooled");
  if (stateRef) return fail(res, 400, providerStateMessage(stateRef), { "x-should-retry": "false" }, PROVIDER_STATE_CODE, stateRef.slice(0, 80));
  if (opts.body) return serveModelCallOnce(req, res, who, { ...opts, body });
  if (!plan) return serveResolvedTools(req, res, who, opts, json, body);
  const controller = new AbortController();
  const cancel = () => { if (!res.writableFinished) controller.abort(); };
  res.once("close", cancel);
  let mcp: McpSession | undefined;
  try {
    if (res.destroyed || opts.isGone()) return;
    const route = resolvedListModel(typeof json.model === "string" ? json.model : "", who.grant.models, opts.fromLease?.provider);
    mcp = await openMcp(json, plan, controller.signal, { model: route?.model, noServerTools: noServerTools(req) });
    if (!controller.signal.aborted) await serveResolvedTools(req, res, who, opts, json, Buffer.from(JSON.stringify(json)), mcp);
  } catch (err) {
    if (err instanceof McpRequestError) return fail(res, 400, err.message, { "x-should-retry": "false" });
    throw err;
  } finally {
    res.off("close", cancel);
    try { await mcp?.close(); } finally { controller.abort(); }
  }
}

async function serveResolvedTools(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, opts: ModelCallOptions,
  json: Record<string, unknown>, body: Buffer, mcp?: McpSession): Promise<void> {
  const optIn = opts.pathname === "/v1/messages" && json.stream === true && !opts.fromLease &&
    req.headers["foldrun-add-tools"] === "deferred" && !noServerTools(req);
  const mcpReplay = mcp ?? { canImage: hasServerBlocks(json) && mcpImagesAllowed(json, req.headers["anthropic-beta"],
    resolvedListModel(typeof json.model === "string" ? json.model : "", who.grant.models, opts.fromLease?.provider)?.model) };
  let configs: ServerToolConfig[] | null;
  let container: ExecContainer | null = null;
  let prepareRound: ReturnType<typeof addTools>["prepareRound"] | undefined;
  try {
    if (optIn || mcp) {
      // MCP directives apply independently of the opt-in for Foldrun defaults.
      const offered = optIn ? String(res.getHeader("foldrun-server-tools") ?? "").split(",").filter(Boolean) : undefined;
      const route = routeOf("POST", opts.pathname, mapModel(Buffer.from(JSON.stringify({ model: json.model })), who.grant.models));
      const ruled = optIn && withBrowserRules(body);
      const resolved = addTools(ruled && ruled !== body ? { ...json, system: jsonObject(ruled)!.system } : json, offered,
        "provider" in route && route.provider === "anthropic", mcp?.calls);
      if (mcp) for (const name of mcp.calls.keys()) if (!resolved.serverOwned(name)) mcp.calls.delete(name);
      json = resolved.request;
      configs = resolved.configs;
      prepareRound = resolved.prepareRound;
    } else configs = serverToolsOf(json);
    const id = optIn ? null : requestedContainer(json, configs);
    if (id && !opts.batch?.continuation) {
      const box = await getCodeContainer(who.tenant, id);
      if (!box) return fail(res, 400, `Container ${id} was not found.`, { "x-should-retry": "false" });
      if (box.state === "ended") return fail(res, 400, `Container ${id} has expired. Send the request again without the container parameter to get a new container.`, { "x-should-retry": "false" });
      container = { id, expires_at: new Date(box.expiresAt).toISOString() };
    }
    // Read the earlier turns now (a changed encrypted_content is refused),
    // so a bad one is the caller's 400, not a 500 later.
    if (configs || hasServerBlocks(json)) lowerMessages(json.messages as Parameters<typeof lowerMessages>[0], mcpReplay);
  } catch (err) {
    if (err instanceof ServerToolRefusal) return fail(res, 400, err.message, { "x-should-retry": "false" }, err instanceof InvalidToolDeclaration ? undefined : "server_tool_not_offered");
    throw err;
  }
  if (!configs) {
    // Earlier server blocks with the tools since dropped: the provider is
    // given them as the plain turns they were.
    if (!hasServerBlocks(json)) return serveModelCallOnce(req, res, who, { ...opts, body });
    const lowered = { ...json, messages: lowerMessages(json.messages as Parameters<typeof lowerMessages>[0], mcpReplay) };
    return serveModelCallOnce(req, res, who, { ...opts, body: Buffer.from(JSON.stringify(lowered)) });
  }
  // A run's call through its lease (FOL-418): debate and review only as the
  // agent file granted them — that tool, that one model, written on the
  // lease by the runner. Anything else a request names (another model, a
  // tool not granted, a lease from a runner that wrote none) is refused
  // before a round is spent: a request is what the sandbox wrote.
  if (opts.fromLease) {
    const g = opts.fromLease.secondModel ?? null;
    const bad = configs.find((c) => (c.kind === "debate" || c.kind === "review") && (!g || !g.tools.includes(c.kind) || c.model !== g.model));
    // The advisor (another model the door calls) has no grant in an agent file yet: never through a lease.
    const advisor = configs.find((c) => c.kind === "advisor");
    if (advisor) return fail(res, 400, "advisor is not offered to a run's step: an agent file has no field that grants it", { "x-should-retry": "false" }, "server_tool_not_offered");
    if (bad) return fail(res, 400, `${bad.name} is not granted to this step${g ? ` as asked: its agent file grants ${g.tools.join(", ")} answered by ${g.model}` : ": its agent file has no tools: [debate, review] with second_model:"}`, { "x-should-retry": "false" }, "server_tool_not_offered");
  }
  if (opts.pathname === "/v1/messages/count_tokens") {
    try { configureCodeOutputs(req, who, configs); }
    catch (err) { return fileReadFailure(res, who.tenant, err); }
    return serveModelCallOnce(req, res, who, { ...opts, body: Buffer.from(JSON.stringify(lowerRequest(json, configs, mcpReplay))) });
  }
  return serveServerTools(req, res, who, opts, json, configs, container, prepareRound, mcp, mcpReplay);
}

/** The request names Anthropic's code_execution among its tools. */
function namesCodeExecution(json: Record<string, unknown>): boolean {
  return Array.isArray(json.tools) && json.tools.some((t) => SERVER_TOOL_TYPES[String((t as { type?: unknown })?.type ?? "")] === "exec");
}

/**
 * One call to a second model, for model_debate and code_review
 * (FOL-416, FOL-417): through serveModelCallOnce like any round — admitted,
 * held and metered at the model's list price for `payer` — with nothing of
 * the caller's request but `q` (no headers, no betas, no conversation), no
 * tools, and on a Claude login only as the account's Claude calls go
 * (`secondModel`). The model is `q.model`
 * or the console's pair for `firstProvider`; it is never `firstProvider`
 * itself, and nothing falls back. Answers its text, or a typed refusal.
 *
 * A second opinion is a tool even when Claude answers (owner, 16 Dec
 *  2026). Mark it before choosing a login so it cannot use the plan's share.
 */
export async function callSecondModel(
  c: { req: http.IncomingMessage; who: GatewayWho; customer: string | null; isGone: () => boolean; track?: (cap: CaptureResponse) => void; testRun?: boolean; batch?: ModelCallOptions["batch"]; /** The caller's own request id, for the flag record. */ requestId?: string },
  payer: CallWho,
  firstProvider: SupplyProviderName | null,
  q: { model?: string; maxTokens: number; system: string; prompt: string; sameProvider?: true; cacheTtl?: "5m" | "1h"; promptParts?: string[] },
  signal?: AbortSignal,
): Promise<{ result: ConsultResult; via: string } | { error: ConsultError; maybeCharged?: true } | import("./server-tools.ts").ConsultCreditRefusal | WalletRefusal> {
  const refused = (error: ConsultError, maybeCharged = false) => (maybeCharged ? { error, maybeCharged: true as const } : { error });
  if (c.isGone() || signal?.aborted) return refused("unavailable");
  payer = { ...payer, ...cloudPayerMark(payer.tenant) };
  const model = q.model ?? (firstProvider ? secondModelOf(setting("models.second") as string | null, firstProvider) : null);
  if (!model) return refused("unavailable");
  // Another provider, always: a second opinion from the same one is not what
  // was asked for, and nothing falls back to it. The advisor (sameProvider) is the exception: a stronger model of
  // any provider, the executor's own included (Anthropic's advisor is Claude advising Claude).
  const target = providerOfModel(model);
  if (!target || (target.provider === firstProvider && !q.sameProvider)) return refused("model_not_allowed");
  const resolved = resolveCatalogueFamily(target.provider, target.model);
  // A model with no price on the console's list is not for sale: said as
  // that, before anything is asked of the meter or sent.
  if (!listedPrice(target.provider, resolved ?? target.model)) return refused("unavailable");
  // Nor one with no key or login here: said before the call, so it is known
  // to cost nothing and leaves an idempotency key free (Codex, FOL-417).
  // Claude with no key goes on the login pool where the install has one
  // (owner, 2 Dec 2026: no foldrun API key, everything through the pool).
  if (!(usesBedrockSupply(target.provider) && walletBedrockEnabled()) && !supplyKeyOf(target.provider, resolved ?? target.model) && providerLoginsFn()?.has(target.provider) !== true && !(target.provider === "bedrock" && bedrockReady() && supplyCredentialSet("bedrock")) && !(target.provider === "anthropic" && loginPoolFn() && (accountRouteFn(c.who.tenant, { provider: "anthropic" }).kind === "login" || payer.topUpsOnly === true))) return refused("unavailable");
  // A test run reaches only read-safe hosts, as its own calls do (core
  // test-mode.ts): another provider's host that is not one is refused.
  if (c.testRun && !isReadSafeHost(supplyHostOf(target.provider))) return refused("model_not_allowed");
  // A debate's and a review's words come from the caller. The advisor's are the conversation, read when it was sent.
  if (!q.sameProvider) {
    if (await promptBlocked(c.req, c.requestId ?? newRequestId(), c.who, { model, messages: [{ role: "user", content: q.prompt }] })) return refused("prompt_blocked");
    if (c.isGone() || signal?.aborted) return refused("unavailable");
  }
  const cap = new CaptureResponse();
  c.track?.(cap);
  watchRefusal(c.req, cap as unknown as http.ServerResponse, c.who, c.requestId);
  const stop = () => {
    cap.out.destroy();
    cap.destroy();
  };
  signal?.addEventListener("abort", stop, { once: true });
  // Nothing of the caller's request goes with it: not its headers (a beta can
  // switch on something billed), not its conversation.
  const asReq = Object.create(c.req, { headers: { value: { "content-type": "application/json", accept: "application/json" } } }) as http.IncomingMessage;
  // A login key's grant is Claude's alone; this call is the account's, on the platform's key. The model is the one
  // named and checked here: a key's tier mapping (grant.models, Claude Code's opus/sonnet/haiku) never moves it to
  // another model, which would send the conversation somewhere the checks above never looked (Codex).
  const pinned = { ...c.who.grant, models: undefined };
  const asWho: GatewayWho = c.who.grant.credential === "login" ? { ...c.who, grant: { ...pinned, credential: "account" } } : { ...c.who, grant: pinned };
  // The advisor's caching (Anthropic's `caching` on the tool): its prompt marked for the cache, so the next call in the
  // conversation, whose prompt starts the same, reads it. The 1-hour write is priced as the door prices it.
  // In parts (the head, one per turn, the closing line), the cache point on the last turn: the next call's prompt
  // starts with these same blocks and reads them back (Codex: one block that ends in a changing line never would).
  const mark = { type: "ephemeral", ...(q.cacheTtl === "1h" ? { ttl: "1h" } : {}) };
  const parts = q.promptParts?.length ? q.promptParts : [q.prompt];
  const content = q.cacheTtl ? parts.map((text, i) => ({ type: "text", text, ...(i === Math.max(0, parts.length - 2) ? { cache_control: mark } : {}) })) : q.prompt;
  const body = Buffer.from(JSON.stringify({ model: resolved ? `${target.provider}/${resolved}` : model, max_tokens: q.maxTokens, system: q.system, messages: [{ role: "user", content }] }));
  try {
    const served = serveModelCallOnce(asReq, cap as unknown as http.ServerResponse, asWho, { method: "POST", pathname: "/v1/messages", search: "", customer: c.customer, isGone: c.isGone, meterAs: payer, body, secondModel: true, batch: c.batch, testRun: c.testRun === true }).catch((err) => {
      opsError("gateway.server_tools_round_failed", err, { tenant: c.who.tenant, key: c.who.keyId });
      if (!cap.headersSent) cap.writeHead(502, { "content-type": "application/json" });
      cap.end();
    });
    const head = await cap.head;
    // Drain every response so the call settles. Keep answers and refusals whose bodies distinguish billing or advisor errors.
    const keepBody = [200, 400, 402, 404, 502, 503, 529].includes(head.status);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const ch of cap.out as AsyncIterable<Buffer>) {
      size += ch.length;
      if (keepBody && size <= SECOND_REPLY_MAX) chunks.push(ch);
    }
    // Its hold is closed before anything else asks for one: an open estimate
    // would count against the key's limit (Codex review, FOL-416).
    await served;
    if (q.sameProvider && endNotes.get(cap) === "timeout") return refused("execution_time_exceeded", head.headers[UNSENT] !== "1");
    // 402 and 429 are the door's own refusals, made before anything is sent;
    // any other answer may have been billed at the call's estimate.
    // So is a door that had nowhere to send it (no key, no login with room:
    // FOL-549, Codex review) — it says so in UNSENT.
    // With not enough topped up, keep the top-up refusal (FOL-784).
    if (head.status === 402) {
      // A run's model gets only the amount-free explanation below (owner, 16 Dec 2026).
      if (cap.creditError && payer.kind !== "run") return { error: cap.creditError.type, creditError: cap.creditError };
      const e = (() => {
        try {
          return (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { type?: unknown; code?: unknown; message?: unknown } }).error;
        } catch {
          return undefined;
        }
      })();
      // An amount-free sentence of its own, never the answer's message: that one has been through the catalog
      // already (Codex r1), and the meter's may carry the account's balance and holds, which a delegated key and a
      // run's model must not be shown (Codex r4).
      if (e?.type === "credits_empty" || e?.type === "subscription_credit_used" || e?.code === WALLET_ONLY_UNFUNDED) return { error: WALLET_ONLY_UNFUNDED, message: walletRefusalText(`${target.provider}/${target.model}`) };
      const code = typeof e?.code === "string" ? e.code : undefined;
      if (needsCredits(code)) return refused("payment_required");
      return refused(code && Object.hasOwn(SECOND_LIMITS, code) ? code as keyof typeof SECOND_LIMITS : "billing_error");
    }
    // The door's own "not offered" (fail makes it a 404): picking another
    // model is the way on, so it is never said as a passing fault. Told from
    // a provider's 404 by the door's code and catalog fields.
    if (head.status === 404) {
      const e = (() => {
        try {
          return (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { code?: unknown; foldrun?: unknown } }).error;
        } catch {
          return undefined;
        }
      })();
      if (e?.code === "model_unavailable" && e.foldrun !== undefined && head.headers[PROVIDER_SAID] === undefined) return refused("model_unavailable");
    }
    // The advisor says which failure it was, as Anthropic's does (Codex): too long for the model, the model busy, too
    // slow. A debate's and a review's answers stay as they were.
    // Read with the door's own classifier (upstreamReason), so only the provider's own "overloaded" is overloaded: a
    // 503 the door made itself (billing unreadable, no supply) stays unavailable (Codex r3).
    if (q.sameProvider && head.status !== 200) {
      const e = (() => {
        try {
          return (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { type?: unknown; message?: unknown; code?: unknown; foldrun?: unknown } }).error;
        } catch {
          return undefined;
        }
      })();
      // A translated provider's refusal says its reason in a header; an Anthropic one is relayed as Anthropic wrote it,
      // with no foldrun fields; the door's own carries foldrun's catalog fields (Codex r4, r5).
      const said = head.headers[PROVIDER_SAID];
      const doorMade = typeof said !== "string" && (typeof e?.code === "string" || e?.foldrun !== undefined);
      const why = said ?? providerReason(head.status, !doorMade && typeof e?.type === "string" ? e.type : null, typeof e?.code === "string" ? e.code : "", typeof e?.message === "string" ? e.message : "");
      if (head.status === 400 && why === "prompt_too_long") return refused("input_too_long");
      if (head.status === 404 && why === "unknown_model") return refused("model_not_found", head.headers[UNSENT] !== "1");
      if (why === "overloaded" && !doorMade) return refused("overloaded", head.headers[UNSENT] !== "1");
      if (head.status === 504 || (head.status === 502 && e?.code === "provider_idle_timeout")) return refused("execution_time_exceeded", head.headers[UNSENT] !== "1");
    }
    if (head.status !== 200) return head.status === 429 ? refused("too_many_requests") : refused("unavailable", head.headers[UNSENT] !== "1");
    if (size > SECOND_REPLY_MAX) return refused("unavailable", true);
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { content?: { type?: string; text?: unknown }[]; stop_reason?: string | null; usage?: { cache_creation?: unknown; input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
    const text = (Array.isArray(msg.content) ? msg.content : []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
    return { result: { model, text, usage: { input_tokens: (msg.usage?.input_tokens ?? 0) + (msg.usage?.cache_read_input_tokens ?? 0) + (msg.usage?.cache_creation_input_tokens ?? 0), output_tokens: msg.usage?.output_tokens ?? 0 }, stop_reason: msg.stop_reason ?? null, raw_usage: { input_tokens: msg.usage?.input_tokens ?? 0, output_tokens: msg.usage?.output_tokens ?? 0, cache_read_input_tokens: msg.usage?.cache_read_input_tokens ?? 0, cache_creation_input_tokens: msg.usage?.cache_creation_input_tokens ?? 0, ...(msg.usage?.cache_creation ? { cache_creation: msg.usage.cache_creation } : {}) } }, via: target.provider };
    // Cached input (read or written) is counted as input, priced at the dearest input rate by the caller.
  } catch {
    return refused("unavailable", true);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** The request asked that no server tool run (`foldrun-server-tools: none`): an idle
 *  compaction of a client's own conversation must never spend on a search. */
function noServerTools(req: http.IncomingMessage): boolean {
  const h = req.headers["foldrun-server-tools"];
  return (Array.isArray(h) ? h.join(",") : h ?? "").trim().toLowerCase() === "none";
}

let forcedToolCreditCheck = toolCreditRefusal;
export function setForcedToolCreditCheckForTests(check: typeof toolCreditRefusal | null): void {
  forcedToolCreditCheck = check ?? toolCreditRefusal;
}

/** The paid server tool forced by this choice, if any. */
export function forcedPaidTool(json: Record<string, unknown>, configs: ServerToolConfig[]): ServerToolConfig | undefined {
  const choice = json.tool_choice as { type?: string; name?: string } | undefined;
  if (choice?.type !== "tool" && choice?.type !== "any") return;
  // Cached extracts and foldrun's own docs are free. Leave those to the per-call check.
  const paid = configs.filter((c) => c.kind === "docs"
    ? c.allowed_libraries?.every((library) => !isFoldrunLibrary(library))
    : ["search", "fetch", "browse", "code", "exec", "generate", "debate", "review", "advisor"].includes(c.kind));
  if (choice.type === "tool") return paid.find((c) => c.name === choice.name || calledNamesOf(c).some((name) => name === choice.name));
  // "any" can also choose a client tool, which isn't in configs.
  return Array.isArray(json.tools) && paid.length === json.tools.length ? paid[0] : undefined;
}

function configureCodeOutputs(req: http.IncomingMessage, who: GatewayWho, configs: ServerToolConfig[]) {
  const bash = configs.filter(c => c.kind === "code" || c.kind === "exec" || c.kind === "generate");
  if (!bash.length) return;
  const project = codeOutputProject(who.fileAccess, req.headers[PROJECT_HEADER]);
  for (const c of bash) c.captureOutputs = !!project;
  return project;
}

async function serveServerTools(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, opts: ModelCallOptions, json: Record<string, unknown>, configs: ServerToolConfig[], container: ExecContainer | null,
  prepareRound?: ReturnType<typeof addTools>["prepareRound"], mcp?: McpSession, mcpReplay?: Pick<McpSession, "canImage">): Promise<void> {
  let gone = false;
  const none = noServerTools(req);
  if (none) res.setHeader("foldrun-server-tools", "none");
  // Claude can answer on subscription credit unless a paid tool is forced
  // (owner, 16 Dec 2026). Optional calls check credits when the model asks.
  const forced = none || opts.batch?.continuation ? undefined : forcedPaidTool(json, configs);
  if (forced) {
    const refused = await forcedToolCreditCheck(opts.meterAs ?? { tenant: who.tenant, kind: "coding" }, forced.name);
    if (refused?.status === 402) return paymentFail(res, who.tenant, forced.name, refused);
    if (refused) return fail(res, refused.status, refused.message, {}, refused.code);
  }
  const rounds = new Set<CaptureResponse>();
  // Ends a search or fetch in flight, and the ones not started, when the
  // caller leaves (Codex review, 25 Nov 2026).
  const abort = new AbortController();
  res.on("close", () => {
    if (res.writableFinished) return;
    gone = true;
    abort.abort();
    // The caller left: every round still open stops, so its provider call does.
    for (const r of rounds) r.destroy();
  });
  const isGone = () => gone || opts.isGone();
  const round = async (b: Record<string, unknown>, toolCallExtras?: ToolCallExtras, mediaReady?: (header?: string) => void) => {
    if (prepareRound) b = prepareRound(b);
    const cap = new CaptureResponse(!!opts.batch);
    // Each round answers in the caller's brand: a refusal it makes is relayed as is (Codex r1).
    answerBrands.set(cap as unknown as http.ServerResponse, brandOf(res));
    requestIds.set(cap, requestIdOf(res));
    rounds.add(cap);
    cap.on("close", () => rounds.delete(cap));
    const served = serveModelCallOnce(req, cap as unknown as http.ServerResponse, who, { ...opts, toolCallExtras, body: Buffer.from(JSON.stringify(b)), isGone }, mediaReady).catch((err) => {
      opsError("gateway.server_tools_round_failed", err, { tenant: who.tenant, key: who.keyId });
      if (opts.batch && cap.writableEnded) return err;
      if (cap.awaitingBatchDispatch && !cap.headersSent && transientDatabaseError(err)) {
        return fail(cap as unknown as http.ServerResponse, 503, "the gateway could not complete this request", { "retry-after": "5" });
      }
      if (!cap.headersSent) cap.writeHead(502, { "content-type": "application/json" });
      cap.end(JSON.stringify({ type: "error", error: { type: "api_error", message: sayInBrand("this step of the turn failed on foldrun's side", brandOf(res)) } }));
    });
    const head = await cap.head;
    if (res instanceof CaptureResponse) {
      if (!cap.awaitingBatchDispatch) res.awaitingBatchDispatch = false;
      res.batchRetryable = cap.batchRetryable;
    }
    // Copy the round's limits and attribution, never change how its tokens are paid.
    if (cap.meterWho) payer = { ...cap.meterWho, who: { ...cap.meterWho.who, ...cloudPayerMark(who.tenant) } };
    const cancel = () => {
      cap.out.destroy();
      cap.destroy();
    };
    // The round is over for the loop only once its hold is closed: a tool
    // it asked for (a search at its price, a second model's call) is then
    // admitted against what the round really cost, not its open estimate
    // (Codex review, FOL-416).
    const chunks = (async function* () {
      yield* cap.out as AsyncIterable<Buffer>;
      const failure = await served;
      if (failure) throw failure;
      // What the door saw of this round is on the capture, not on the caller's response that watchCall reads
      // (FOL-581): the caller's request is the first round's; the last round's reply is what the caller got.
      const seen = observed.get(cap);
      if (seen) { const o = observe(res); if (o.request === undefined) o.request = seen.request; o.tap = seen.tap; o.provider = seen.provider; o.model = seen.model; o.upstreamId = seen.upstreamId; o.refused = seen.refused; }
    })();
    return { status: head.status, headers: head.headers, chunks, cancel };
  };
  // The caller's account: its own search engine is the first rung. Each
  // call is held at the operator's price before it runs and charged only
  // if it worked (holdToolCall); one it cannot hold answers `unavailable`.
  const resumedProvider = opts.batch?.continuation?.pendingTools?.provider;
  let payer: { who: CallWho; provider: SupplyProviderName } | null = resumedProvider
    ? { who: await keyPayerOf(who, opts.customer ?? undefined), provider: resumedProvider } : null;
  // web_browse is a no-run job with its own grant, so a step's own model
  // calls (through its lease, network-held) never get it (Codex): only the
  // step's own tools reach the web for it, under its network: list. Nor
  // file_extract: a step reads files with its own extract tool (the
  // egress proxy's /text door, its lease's place and network: list). Nor
  // docs_read: a step has the gallery docs tool, under its network: list.
  const base = serverToolRunnersFn(who.tenant, who.keyId ?? null);
  // FOL-695: a run held to its hosts — its model's web_search and
  // web_fetch would reach the web from here, past the list: unavailable.
  const leaseRunners: ToolRunners = opts.fromLease?.runHeld
    ? { search: async () => ({ error: "unavailable" as const }), fetchPage: async () => ({ error: "unavailable" as const }) }
    : { search: base.search, fetchPage: base.fetchPage };
  let outputProject;
  try {
    outputProject = configureCodeOutputs(req, who, configs);
  } catch (err) { return fileReadFailure(res, who.tenant, err); }
  const runners = pricedRunners(opts.fromLease ? leaseRunners : base, () => payer, holdToolCall, outputProject, webFileSaver(presentedKeys(req.headers)));
  // Credits are said to a person, never to a customer's own app or its end
  // customers, a run, or a batch nobody is watching (owner, 22 Dec 2026).
  if (fromPersonsClaudeCode(req.headers["user-agent"]) && !opts.fromLease && !opts.customer && !who.requireCustomer && !opts.batch) {
    runners.person = true;
    runners.lowCredits = async () => (await billing().lowCreditsNotice?.(who.tenant, who.wide === true)) ?? null;
  }
  // model_debate and code_review (FOL-416, FOL-417): one call to a
  // model of another provider, made through this same door — admitted, held
  // and metered to the same key at the second model's own price, paid
  // from credits with no fee beside its tokens. A run's call through
  // its lease may ask it too (FOL-418): the
  // lease grants its OWN calls one provider; the second model's call is the
  // door's, on the platform's key, metered to the run's step — and held to
  // test mode's read-safe hosts like everything a test run sends.
  runners.consult = async (q, ctx) => {
    const p = payer;
    if (!p) return { error: "unavailable" as const };
    return callSecondModel({ req, who, customer: opts.customer, isGone, requestId: requestIdOf(res), batch: opts.batch, testRun: opts.fromLease?.test === true, track: (cap) => {
      rounds.add(cap);
      cap.on("close", () => rounds.delete(cap));
    } }, p.who, p.provider, q, ctx.signal);
  };
  const passBack = (h: Record<string, string>) => {
    const out: Record<string, string> = {};
    // The media header too (FOL-268, D13): what was read for the model, and why a block was not (Codex).
    // How long a refusal says to wait, and whether to: the door's own words (gateway-boundary.ts).
    for (const k of ["retry-after", "x-should-retry", "foldrun-media-to-text", "foldrun-paid-from", "x-foldrun-notice", "x-foldrun-notice-id"]) if (h[k] && !(k.startsWith("x-foldrun-notice") && res.hasHeader("x-foldrun-notice"))) out[k] = h[k]!;
    return out;
  };
  const log = (ran: Ran, vias: string[], stream: boolean) => {
    // One line per kind, in the fields the ops log keeps (core ops-log FIELDS).
    for (const kind of Object.keys(ran) as (keyof Ran)[]) {
      if (ran[kind]) opsLog("info", "gateway.server_tools", { tenant: who.tenant, key: who.keyId, kind, count: ran[kind], provider: vias.join("-") || undefined, streaming: stream });
    }
  };

  if (json.stream === true) {
    let keep: ReturnType<typeof sseKeepAlive> | null = null;
    const done = await runServerToolLoopStream(json, configs, round, runners, {
      start(status, headers, refusal) {
        if (status !== 200) {
          res.writeHead(status, { "content-type": headers["content-type"] ?? "application/json", "cache-control": "no-store", ...passBack(headers) });
          res.end(refusal ?? "");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", ...passBack(headers) });
        keep = sseKeepAlive(res);
      },
      write(text) {
        if (res.destroyed || res.writableEnded) return;
        const ok = res.write(text);
        keep?.wrote(text);
        // The caller's socket is full: the loop waits, and so the round's
        // provider stream waits behind it, instead of piling up here.
        if (!ok) return new Promise<void>((r) => {
          const go = () => {
            res.off("drain", go);
            res.off("close", go);
            r();
          };
          res.once("drain", go);
          res.once("close", go);
        });
      },
      isGone,
    }, { signal: abort.signal, container, mcp, mcpReplay, ...(none ? { noServerTools: true } : {}) });
    (keep as ReturnType<typeof sseKeepAlive> | null)?.stop();
    if (!res.writableEnded) res.end();
    return log(done.ran, done.vias, true);
  }

  // Media counts are known before the provider answers. A keepalive can
  // commit during that wait, so publish the counts as soon as they are ready.
  let mediaPending = who.grant.mediaToText === true;
  // The keepalive can commit before any round starts spending credits.
  // Remember the change even if another round follows (owner, 16 Dec 2026).
  let creditsInBody = false;
  const call = async (b: Record<string, unknown>, extras?: ToolCallExtras) => {
    const r = await round(b, extras, (header) => {
      if (header && !res.headersSent) res.setHeader("foldrun-media-to-text", header);
      mediaPending = false;
    });
    if (r.headers["foldrun-paid-from"] === "credits") {
      if (!res.headersSent) res.setHeader("foldrun-paid-from", "credits");
      else if (!res.getHeader("foldrun-paid-from")) creditsInBody = true;
    }
    const chunks: Buffer[] = [];
    for await (const c of r.chunks) chunks.push(c);
    return { status: r.status, headers: r.headers, body: Buffer.concat(chunks), provider: payer?.provider };
  };
  // FOL-719: past JSON_COMMIT_MS the reply is 200 and kept alive, so a
  // browse waiting for a cold machine outlasts Cloudflare's quiet cut.
  const keep = jsonKeepAlive(res, { captured: !!opts.batch, canCommit: mediaPending ? () => !mediaPending : undefined });
  let done: Awaited<ReturnType<typeof runServerToolLoop>>;
  try {
    done = await runServerToolLoop(json, configs, call, runners, { isGone, toolCallExtras: opts.toolCallExtras, batch: opts.batch, signal: abort.signal, container, mcp, mcpReplay, ...(none ? { noServerTools: true } : {}) });
  } catch (err) {
    // Already 200: the error object goes in the body here, whoever called
    // (the egress proxy's catch would end it with spaces only).
    if (!keep.committed()) throw err;
    opsError("gateway.server_tools_failed", err, { tenant: who.tenant });
    return fail(res, 502, "the request failed after its answer had started");
  } finally {
    keep.stop();
  }
  log(done.ran, done.vias, false);
  if (res.destroyed || res.writableEnded) return;
  // Once the keepalive has sent the headers, carry Retry-After verbatim in the error.
  const retryAfter = json.speed === "fast" && done.status === 429 && keep.committed() ? done.headers["retry-after"] : undefined;
  if (creditsInBody || retryAfter) {
    const body = Buffer.isBuffer(done.body) ? JSON.parse(keptErrorBody(done.status, done.body).toString()) : done.body;
    if (retryAfter) body.error.retry_after = retryAfter;
    if (creditsInBody) body.paid_from = "credits";
    return keep.reply(done.status, {}, JSON.stringify(body));
  }
  if (Buffer.isBuffer(done.body)) return keep.reply(done.status, { "content-type": done.headers["content-type"] ?? "application/json", "cache-control": "no-store", ...passBack(done.headers) }, done.body);
  keep.reply(200, { "content-type": "application/json", "cache-control": "no-store", ...passBack(done.headers) }, JSON.stringify(done.body));
}

/**
 * One model call, after the caller is known: the provider by the model name,
 * the credential (a Claude login from the pool, or a platform key, metered),
 * the retries, and the reply streamed back. The gateway door calls it for a
 * gateway key; the egress proxy calls it for a run's call on the account's
 * Claude subscription (16 Nov 2026, SupplyGrant.via "login") with a `who`
 * it made from the lease — never from anything the sandbox sent — so a
 * run's Claude calls go through exactly this login path, counted in the
 * same windows as the account's Claude Code calls.
 */
async function serveModelCallOnce(req: http.IncomingMessage, res: http.ServerResponse, who: GatewayWho, opts: ModelCallOptions, mediaReady?: (header?: string) => void): Promise<void> {
  // When the call came in: a kept-alive reply commits by the request's age, not by its last stage (FOL-719).
  const callStarted = Date.now();
  // A refused follow-up lets the batch tool loop save the completed turns for replay.
  if (opts.batch?.loginRecordPending) return fail(res, 503, "waiting for login usage");
  const { method, pathname, customer } = opts;
  // The key's own limits as written; a subscriber's key has none in dollars,
  // taken off below once the route says so (planKeyLimitsOf, onPlanKey).
  let meterAs: CallWho = opts.meterAs ?? { tenant: who.tenant, kind: "coding", job: meterJobOf(who.keyId, who.grant), jobLimits: { capUsd: who.grant.capUsd ?? null, dailyUsd: who.grant.dailyUsd ?? null, ...(who.grant.credential === "account" && typeof who.grant.walletUsd === "number" ? { walletUsd: Math.max(0, who.grant.walletUsd) } : {}) }, ...(customer ? { customer } : {}), ...(who.payer ? { payer: who.payer } : {}) };
  let poolOnly = opts.poolOnly === true;
  // An account key put on the subscription's login by the account's route.
  let routedLogin = false;
  // A call the wallet pays in full that still goes on a login (owner, 2 Dec
  // 2026: no foldrun API key, everything through the pool): one naming an
  // end customer, or a second model. Metered every call — the key's own and
  // the customer's limits count every dollar — and never on the plan's share.
  let meteredOnLogin = false;
  // Watched from here as well: a caller gone before the listener above fired.
  let left = false;
  res.on("close", () => {
    if (!res.writableFinished) left = true;
  });
  const isGone = () => left || opts.isGone();

  const body = opts.body ?? (method === "POST" ? await readBody(req) : null);
  if (body === "too-large") return fail(res, 413, `the request is over ${MAX_BODY / 1024 / 1024} MB`);

  // Which provider serves this call (Part A1, 10 Nov 2026): by the model
  // name — `provider/model`, or a bare name with a known prefix — on the
  // provider's own Anthropic-format path. Anthropic when nothing says else.
  // The key's own model mapping (Part A5): the /model picker's tier, as this
  // key says it runs.
  // A key that reads images and PDFs into text first (FOL-268): each round's body, before it is mapped and sent.
  let mediaBody: Buffer | null = body;
  // count_tokens too, so a context check counts what the call will send (Codex).
  if (who.grant.mediaToText === true && (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens") && body) {
    // A request the door will refuse for its model or route is refused before anything is read and charged (D13,
    // Codex): reading leaves the model's name as it was, so the route of the body as sent is the route after.
    const asSentRoute = routeOf(method, pathname, mapModel(body, who.grant.models), opts.fromLease?.provider);
    if ("error" in asSentRoute) return fail(res, asSentRoute.status, asSentRoute.error, {}, asSentRoute.code);
    if (opts.hasProjectFiles && SUPPLY_PROVIDERS[asSentRoute.provider].format !== "anthropic") {
      // A PDF may become text. A content-source document survives extraction.
      const unsupported = unsupportedDocument(JSON.parse(body.toString("utf8")), true);
      if (unsupported) return fileReadFailure(res, who.tenant, new FileRequestError(400, `${asSentRoute.provider}'s model endpoint cannot take ${unsupported}`));
    }
    // Stopped when the caller leaves: no reading goes on for nobody (Codex).
    const gone = new AbortController();
    const stop = () => gone.abort();
    res.once("close", stop);
    if (isGone()) gone.abort();
    // Charged at extract's prices (D13, owner 16 Dec 2026), to whoever pays the key's tool calls (the payer the
    // door was handed, as a round's tools are paid; else the key's own, as /v1/browse and /v1/docs are paid).
    // On the call's own provider, as a server-tool round's tools are held (Codex): an install that does not offer
    // Anthropic still holds a read.
    const payer = async () => {
      const toolWho = opts.meterAs
        ? (who.grant.credential === "login" ? loginTools(opts.meterAs) : opts.meterAs)
        : await keyPayerOf(who, customer || undefined);
      const mark = asSentRoute.fastMode ? { topUpsOnly: true as const } : cloudPayerMark(who.tenant);
      return { who: { ...toolWho, ...mark }, provider: asSentRoute.provider };
    };
    // Nor read, where reads are charged, for a call the door will refuse whatever it reads (Codex): a model with no
    // price (not for sale, model_unavailable), or another provider's on a Claude login key (its 403).
    const modelId = namedModel(asSentRoute.body) ?? asSentRoute.estimatedModel;
    const unservable = who.grant.credential === "login" && asSentRoute.provider !== "anthropic" ? "login_claude_only" : !modelId || !listedPrice(asSentRoute.provider, modelId) ? "model_unavailable" : undefined;
    const m = await mediaToText(who.tenant, body, { signal: gone.signal, actor: `gateway:${who.keyId}`, payer, ...(unservable ? { unservable } : {}) }).finally(() => res.off("close", stop));
    if (isGone()) return;
    mediaBody = m.body;
    const header = m.read || m.left ? `read=${m.read}; left=${m.left}${m.refused ? `; refused=${m.refused}` : ""}` : undefined;
    if (header) res.setHeader("foldrun-media-to-text", header);
    mediaReady?.(header);
  }
  const mapped = mapModel(mediaBody, who.grant.models);
  const route = routeOf(method, pathname, mapped, opts.fromLease?.provider);
  if ("error" in route) return fail(res, route.status, route.error, {}, route.code);
  const provider = route.provider;
  // The platform's key for this call: none for a model whose price is borrowed.
  const routedModel = namedModel(route.body) ?? route.estimatedModel;
  const platformKey = () => supplyKeyOf(provider, routedModel);
  if (route.fastMode) meterAs = { ...meterAs, topUpsOnly: true };
  // On a login key, what reaches the platform's API keys is extra usage the
  // wallet pays: never the plan's allowance (Codex review, 20 Nov 2026).
  // Fast mode draws on bought top-ups even when the call stays on a pooled login.
  let meterPaid: CallWho = who.grant.credential === "login" ? { ...meterAs, planCover: false } : meterAs;
  // The round supplies the key and limits for its tools (serveServerTools).
  if (res instanceof CaptureResponse) res.meterWho = { who: who.grant.credential === "login" ? loginTools(meterAs) : meterPaid, provider };
  // Free routes keep their existing standing checks. Only genuinely
  // operator-funded work may use the operator credential outside admission.
  // A managed install has no paid fallback to another provider's key.
  // Other families on Bedrock are named by their approved bedrock/ IDs.
  const walletRouting = walletBedrockEnabled();
  const managedWallet = walletRouting && managedBedrock();
  if (walletRouting && pathname === "/v1/messages" && !usesBedrockSupply(provider) && !walletKeySupply(provider) && !(opts.operatorRun && !opts.operatorMetered)) {
    return fail(res, 503, "that model is not available right now", { [UNSENT]: "1", "x-should-retry": "false" }, "model_unavailable");
  }
  // One wallet's rules hold with wallet inference on Bedrock off as well, and
  // a step that bills its own tokens has no payer here.
  const unmetered = opts.operatorRun === true && !opts.operatorMetered;
  let sold = false;
  if (pathname === "/v1/messages" && provider === "anthropic" && (!walletRouting || unmetered) && billing().enabled()) {
    try {
      sold = ((await billing().claudeTerms?.(who.tenant)) ?? "old") !== "old";
    } catch {
      return fail(res, 503, BILLING_UNREADABLE_MESSAGE, { "retry-after": "5", [UNSENT]: "1" }, BILLING_UNREADABLE);
    }
    if (sold && unmetered) {
      opsLog("error", "gateway.claude_payer_unknown", { tenant: who.tenant, key: who.keyId });
      return fail(res, 503, "this call could not be started. Nothing was charged; try again in a moment", { [UNSENT]: "1" }, "unavailable");
    }
  }
  const enforce = pathname === "/v1/messages" && usesBedrockSupply(provider) && (walletRouting || sold);
  const funded = enforce && !(opts.operatorRun && !opts.operatorMetered);
  const cloudLease = billing().enabled() && opts.fromLease !== undefined && !opts.operatorRun;
  if (cloudLease || (billing().enabled() && opts.secondModel && !opts.operatorRun) || (funded && (opts.fromLease || opts.secondModel || opts.batch))) {
    meterAs = { ...meterAs, topUpsOnly: true };
    meterPaid = { ...meterPaid, topUpsOnly: true };
    if (who.grant.credential === "login") meteredOnLogin = true;
  }
  const sp = SUPPLY_PROVIDERS[provider];
  if (opts.hasProjectFiles && sp.format !== "anthropic" && mediaBody) {
    const acceptsPdf = sp.format !== "openai" || providerPreset(sp.preset)?.media?.pdf === true;
    const unsupported = unsupportedDocument(JSON.parse(mediaBody.toString("utf8")), acceptsPdf);
    if (unsupported) return fileReadFailure(res, who.tenant, new FileRequestError(400, `${provider}'s model endpoint cannot take ${unsupported}`));
  }
  if (opts.fromLease) {
    if (provider !== opts.fromLease.provider) return fail(res, 403, `this step's calls are on ${opts.fromLease.provider} — ${provider} is not granted to it`, { "x-should-retry": "false" });
    // Test mode, as the proxy decides it for any host: a model call only to
    // a provider whose host is read-safe (core test-mode.ts).
    if (opts.fromLease.test && !isReadSafeHost(supplyHostOf(provider))) return fail(res, 403, `test mode: a call to ${provider} (${supplyHostOf(provider)}) is refused — it is not a read-safe host`, { "x-should-retry": "false" });
  }
  // The stored inventory also serves a wallet with no Anthropic key or
  // login. Counting and listing remain free and require account standing.
  if (managedWallet && !opts.operatorRun && who.grant.credential !== "login" &&
      (pathname === "/v1/messages/count_tokens" || (pathname === "/v1/models" && !opts.fromLease))) {
    const refused = await accountStands(who.tenant, pathname === "/v1/models" ? null : provider, meterAs);
    if (refused?.status === 402 && needsCredits(refused.code)) return paymentFail(res, who.tenant, namedModel(mapped) ?? undefined, refused);
    if (refused) return fail(res, refused.status, refused.message, {}, refused.code, refused.detail);
    const headers = { "content-type": "application/json", "cache-control": "no-store" };
    if (pathname === "/v1/messages/count_tokens") {
      res.writeHead(200, { ...headers, "x-foldrun-estimate": "1" });
      return void res.end(JSON.stringify({ input_tokens: route.estimate ?? Math.ceil((mapped?.length ?? 0) / 4) }));
    }
    const planOnly = who.grant.walletUsd === 0;
    const hide = await fableListing(who.tenant, planOnly, false) === "hidden";
    const rows = activeListed(opts.search) ? await catalogueModelsFn(who.tenant) : [];
    const allowed = rows.filter(m => {
      const actual = resolvedListModel(m.id.replace(/^anthropic\//, ""), who.grant.models);
      return actual && m.id === actual.provider + "/" + actual.model && callablePrice(m)
        && (!planOnly || m.covered === true) && !(hide && FABLE_ID.test(actual.model));
    });
    // Keep the native Claude IDs used by Anthropic clients and pagination.
    const publicRows = allowed.map(m => {
      if (!m.id.startsWith("anthropic/")) return m;
      const id = m.id.slice("anthropic/".length);
      const family = claudeFamily(id);
      return { ...m, id, ...(family ? { family } : {}) };
    });
    const page = pricedModels('{"data":[]}', opts.search, () => true, publicRows);
    if (typeof page !== "string") return fail(res, 400, page.error);
    res.writeHead(200, headers);
    return void res.end(page);
  }
  // One door (owner, 23 Nov 2026): every call of an account goes through
  // here, from a computer or from foldrun's cloud, and is served the way the
  // account's cloud step is. An account the operator runs on its own model
  // credential (accountRoute "operator", the runner's decision: the console's
  // lever, no foldrun's-models choice) has its Claude calls sent on that
  // credential, as its steps are — admitted, held and metered exactly as a
  // call on foldrun's models is: the account's standing, the key's limits,
  // the plan, the wallet (its steps' tokens are billed too: store.ts
  // supplyBillsTokens). Every other account, and every other provider, is
  // served as before. A login key keeps its own path. Not where own keys
  // are on (models.byok): this pod cannot read an account's own key, so it
  // cannot tell an account that brought one (Codex review, 23 Nov 2026).
  let operator: OperatorCredential | null = null;
  if (funded) {
    if (opts.operatorRun && provider !== "anthropic") return fail(res, 403, "the operator's model credential is for Claude models only");
    // The account's live entitlement in admitCall decides eligibility.
    // An older login lease is a cloud call regardless of the grant it carries.
    meterPaid = meterAs;
  } else if (opts.operatorRun) {
    if (provider !== "anthropic") return fail(res, 403, `the operator's model credential is for Claude models only — ${provider} is not served on it`, { "x-should-retry": "false" });
    operator = operatorOrPool();
    if (!operator) return fail(res, 503, "this model is not available right now, and trying again will not help", { "x-should-retry": "false" }, "no_operator_credential");
  } else if (!opts.fromLease && who.grant.credential !== "login" && provider === "anthropic" && !ownModelKeysOn()) {
    const askedName = namedModel(mapped);
    const want = { provider, ...(askedName ? { model: providerOfModel(askedName)?.model ?? askedName } : {}) };
    let ar = accountRouteFn(who.tenant, want);
    // Who holds a plan is looked at every 10 s: a plan bought since, with no
    // platform key to serve the call meanwhile, was refused as "no usable
    // key … retrying will not help" (prod, 28 Nov 2026). Ask the plan now
    // before that refusal — only on this path, which would fail anyway. The
    // route says "refused" there too, as no key is usable (Codex).
    if ((ar.kind === "supply" || ar.kind === "refused") && !platformKey() && (await subscribedNowFn(who.tenant).catch(() => false))) ar = accountRouteFn(who.tenant, want);
    if (ar.kind === "operator") operator = operatorOrPool();
    else if (ar.kind === "login" && !opts.secondModel && !who.requireCustomer && !customer) {
      // The account's Claude subscription, as its cloud steps run on it (the
      // egress proxy's door, SupplyGrant.via "login"): a login from the pool,
      // never the install's own. Usage on a paid key draws credits
      // and is metered against the key's
      // own wallet limit. Not a key with a lifetime or daily cap, or one that
      // serves end customers: a login call is not counted against those, so
      // they stay on foldrun's models, metered, every dollar against the
      // limit (Codex review, 23 Nov 2026). Since 2 Dec 2026 a subscriber's
      // key has no dollar limit of its own (planKeyLimitsOf): one key, whatever
      // made it, so a key from the dashboard goes here too.
      if (!opts.meterAs) meterAs = { ...meterAs, jobLimits: planKeyLimitsOf(who) };
      who = { ...who, grant: { ...who.grant, credential: "login" } };
      meterPaid = { ...meterAs, planCover: false };
      poolOnly = true;
      routedLogin = true;
      if (res instanceof CaptureResponse) res.meterWho = { who: loginTools(meterAs), provider };
    } else if (ar.kind === "login" && (opts.secondModel || who.requireCustomer || customer) && !platformKey() && !(opts.secondModel && meterAs.topUpsOnly === true)) {
      // Not on the plan (those calls are counted against limits a login call
      // is not), but with no foldrun API key the pool still carries them:
      // metered on a login, the wallet pays the list price, the key's and
      // the customer's limits hold as on a key (owner, 2 Dec 2026).
      who = { ...who, grant: { ...who.grant, credential: "login" } };
      meterPaid = { ...meterAs, planCover: false };
      poolOnly = true;
      routedLogin = true;
      meteredOnLogin = true;
      if (res instanceof CaptureResponse) res.meterWho = { who: meterPaid, provider };
    }
  }
  // A cloud call on Claude with no Anthropic key here (dev and prod hold
  // none: owner, 2 Dec 2026, everything through the pool): the login pool
  // carries it, metered every call and paid from the wallet's top-ups alone
  // (owner, 16 Dec 2026: "every thing in cloud pays from cloud"). Not the
  // plan's share and not asked for a plan: the payer is the cloud's
  // (topUpsOnly), admitted as a wallet-only call below.
  let cloudOnPool = false;
  // A cloud run's second opinion on Claude goes the same way (Codex).
  if (!funded && (opts.fromLease || opts.secondModel) && !opts.operatorRun && !routedLogin && !meteredOnLogin && who.grant.credential !== "login" && provider === "anthropic" && meterAs.topUpsOnly === true && !platformKey() && loginPoolFn()) {
    who = { ...who, grant: { ...who.grant, credential: "login" } };
    meterPaid = { ...meterAs, planCover: false };
    poolOnly = true;
    meteredOnLogin = true;
    cloudOnPool = true;
    if (res instanceof CaptureResponse) res.meterWho = { who: meterPaid, provider };
  }
  // A count costs nothing, but it goes where the message would: top-up never
  // reaches a login, so its counts are the estimate.
  if (pathname === "/v1/messages/count_tokens" && provider === "anthropic" && who.grant.credential === "login" && billing().enabled() && !opts.operatorRun) {
    let terms: ClaudeTerms;
    try {
      terms = (await billing().claudeTerms?.(who.tenant)) ?? "old";
    } catch {
      return fail(res, 503, BILLING_UNREADABLE_MESSAGE, { [UNSENT]: "1" }, BILLING_UNREADABLE);
    }
    if (terms === "top-up" || (terms === "credits" && (who.requireCustomer || customer))) {
      const refused = await accountStands(who.tenant, provider, meterPaid);
      if (refused?.status === 402 && needsCredits(refused.code)) return paymentFail(res, who.tenant, namedModel(mapped) ?? undefined, refused);
      if (refused) return fail(res, refused.status, refused.message, {}, refused.code, refused.detail);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-foldrun-estimate": "1" });
      return void res.end(JSON.stringify({ input_tokens: route.estimate ?? Math.ceil((mapped?.length ?? 0) / 4) }));
    }
  }
  // Another provider's call from a subscriber's key (one key, owner 2 Dec
  // 2026): metered on the plan, then the wallet, with no dollar limit of
  // the key's own, as its Claude calls are — the plan read now (Codex).
  if (!funded && !opts.meterAs && !routedLogin && !opts.fromLease && !opts.operatorRun && !opts.secondModel && provider !== "anthropic" && who.grant.credential !== "login" && (await onPlanKeyNow(who, customer ?? undefined))) {
    meterAs = { ...meterAs, jobLimits: planKeyLimitsOf(who) };
    meterPaid = meterAs;
    if (res instanceof CaptureResponse) res.meterWho = { who: meterPaid, provider };
  }
  // A second opinion uses paid supply or a metered pool login.
  if (opts.secondModel && operator?.kind === "login") operator = null;
  // The operator's credential, when it is a Claude login, is the pool's to
  // pick (FOL-638, 1 Dec 2026): it was the login file alone (`main`), so when
  // that login's week was used up every koder call and every run was refused
  // while another login had room. Admitted and metered below exactly as
  // before; only the token changes. A pool that holds no login leaves the
  // login file in place.
  let opLogin: string | null = null;
  const triedOpLogins = new Set<string>();
  if (operator?.kind === "login") {
    const pool = loginPoolFn();
    if (pool?.operatorPick) {
      const got = await pool.operatorPick(who.keyId, new Date()).catch((e) => (opsError("gateway.login_pick_failed", e), null));
      if (got && "refuse" in got) return fail(res, 503, supplyBusy(got.refuse.when), { "retry-after": retryAfterOf(got.refuse.freeAt), [UNSENT]: "1" }, "supply_busy");
      if (got) {
        operator = { kind: "login", value: got.token };
        opLogin = got.login;
      }
    }
    // Still no token: the pool had no login to give and there is no login
    // file either. A run's step has nothing else to go on; a direct call goes
    // on as it did before the placeholder, to the supply key (Codex, 8 Dec).
    if (!operator.value) {
      if (opts.operatorRun) return fail(res, 503, "this model is not available right now, and trying again will not help", { "x-should-retry": "false" }, "no_operator_credential");
      operator = null;
    }
  }
  // Strip SDK fingerprints and account/customer identifiers before translation
  // or login selection. Customer limits and accounting stay internal.
  // A request that offers Claude in Chrome's tab tools also gets its browser
  // rules (one window per task): the Anthropic skill that says so does not
  // come with a foldrun key (gateway-browser.ts).
  const namedBody = pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens"
    ? withBrowserRules(modelRequestIdentity(route.body)) : route.body;
  if (pathname === "/v1/messages") observe(res).request = namedBody;
  // A login key's call from Claude Code opens with Claude Code's identity
  // line, as it does when Claude Code is signed in itself (see
  // withClaudeCodeIdentity). On the customer's body, not only the plan's:
  // extra usage on a login is sent with the same subscription credential and
  // is refused without the line just the same (Codex review, 17 Nov 2026).
  // A call the account's route puts on the operator's Claude login gets it
  // from any caller: what is behind the door is the door's
  // business (owner, 23 Nov 2026), and Anthropic refuses a login call
  // without it — the account's cloud step, Claude Code itself, sends it.
  const onLoginCredential = !funded && (who.grant.credential === "login" || operator?.kind === "login");
  const asSent = onLoginCredential && pathname === "/v1/messages" && (fromClaudeCode(req.headers["user-agent"]) || operator !== null || routedLogin || cloudOnPool) ? withClaudeCodeIdentity(namedBody) : namedBody;
  // Every cache point leaves the door five minutes long, on every key and every call (owner, 6 Dec 2026: "we have
  // unified door every where … it should be 5 mins every where"). An hour asked for by the caller (Claude Code and
  // Claude Desktop ask for it) is made five minutes; a point with no ttl is five minutes already. Replaces the hour
  // a login key's calls had (14 Nov 2026) and the hour a run's step that waits on sub-agents had (FOL-456).
  const shortens = sp.format === "anthropic" && (pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens");
  let meteredBody: Buffer | null | undefined;
  const customerBody = (): Buffer | null => (meteredBody === undefined ? (meteredBody = shortens ? shortCache(asSent) : asSent) : meteredBody);
  const routedBody = customerBody();
  // The model is known from here: every refusal below (a plan's share used,
  // the wallet, the provider's own answer) says which model it was for. Only
  // a caller the door noted gets it — the egress proxy's run calls have none,
  // and are left as they were.
  // For an estimated count, routeOf returns the resolved model without a body.
  let loggedModel = logModel(namedModel(routedBody) ?? route.estimatedModel ?? null);
  const caller = callers.get(res);
  const nowOn = (model: string) => {
    loggedModel = logModel(model);
    if (caller && loggedModel) caller.model = loggedModel;
  };
  if (caller && loggedModel) caller.model = loggedModel;

  let metered: MeteredCall | null = null;
  let sendBody: Buffer | null = routedBody;
  let outBody: Buffer | null = routedBody;
  let xlate: Translated | null = null;
  let credential: Record<string, string> = {};
  let betaExtra: string | null = null;
  let pooled: { pool: LoginPool; login: string; model: string | null } | null = null;
  // A call nobody pays for (a token count): a wait for it never names the wallet.
  const freeCall = route.estimate !== undefined || pathname === "/v1/messages/count_tokens" || pathname === "/v1/models";
  // One of the operator's subscription logins for this provider in place of
  // its key (FOL-549): admitted, priced and metered as on the key, sent to
  // the login's own address. Its id is told what each try got.
  let onLogin: ProviderLogin | null = null;
  // The provider models this call was picked for (what the login must serve).
  let loginModel: string | null = null;
  // A login key past its plan's share
  // goes on as a metered call, paid from the wallet (LoginPool.pick).
  let onWallet: { message: string } | null = null;
  // A Bedrock call: its address (the model in the path) and the body sent,
  // signed with the gateway's AWS role on every try (bedrock.ts).
  let bedrockCall: { url: string; body: Buffer; model: string } | null = null;
  // Past the share while a login has room (owner,
  // 15 Nov 2026): still on the login, metered — the wallet pays Anthropic's
  // API price for it. The limit it is past, for a refusal.
  let extraOnLogin: string | null = null;
  // A platform key costs money even if the subscription still has room.
  let onPlatform = false;
  // The pool can refuse before the meter sees the body, including on
  // retry. Only direct Claude messages can use subscription credit.
  const poolPaymentFail = (refusal: { message: string; code?: string; creditError?: CreditError }) => {
    // Without entitlement, standard speed would be refused too.
    if (route.fastMode && refusal.code === WALLET_ONLY_UNFUNDED) {
      return paymentFail(res, who.tenant, "fast mode", { ...refusal, fastMode: true }, { [UNSENT]: "1" });
    }
    if (refusal.creditError) return paymentFail(res, who.tenant, undefined, refusal, { [UNSENT]: "1" });
    return paymentFail(res, who.tenant, namedModel(routedBody) ?? undefined, refusal, { [UNSENT]: "1" }, false,
      pathname === "/v1/messages" && !meteredOnLogin && !opts.fromLease && !opts.secondModel);
  };
  // A login key's call naming an end customer is the wallet's in full too,
  // never inside the plan's share: its customer's limits count every dollar
  // (Codex, 2 Dec 2026).
  // Fast mode also needs a wallet hold when the login key names no customer.
  if (who.grant.credential === "login" && !meteredOnLogin && (route.fastMode || customer || who.requireCustomer)) {
    meteredOnLogin = true;
    meterPaid = { ...meterAs, planCover: false };
  }
  if (who.grant.credential === "login" && provider !== "anthropic") return fail(res, 403, `this key is for Claude models only — ${provider} needs an API key with model access`);
  if (who.grant.credential === "login" && (!funded || !opts.fromLease)) {
    if (route.estimate !== undefined) return fail(res, 400, "a login gateway key counts tokens on Anthropic's models only");
    // The operator's own Claude login (owner, 10 Nov 2026: "subscription, my
    // own use only"): for an account the operator allows its credential —
    // asked on every call, so taking that away closes the key at once. Not
    // metered or billed (the subscription is flat-rate) and no limits; the
    // token is read fresh each call, as the runner reads it, so a refresh
    // reaches the next call with no restart.
    // A cloud call on the pool is the wallet's: no plan is asked (above).
    const standing = cloudLease || cloudOnPool ? "yes" : await loginStandingOf(who.tenant);
    if (standing === "unreadable") return fail(res, 503, LOGIN_STANDING_UNREADABLE, { "retry-after": "5", [UNSENT]: "1" }, "billing_unreadable");
    if (standing === "no") {
      const e = await entitlementOf(who.tenant, { door: "model" });
      // A brand that sells no plan (owner, 15 Dec 2026): a top-up, never a plan.
      // This older login key runs on a subscription only; a new key (the one
      // kind since 2 Dec 2026) pays as it goes from the wallet (Codex).
      // An account key routed onto the pool (routedLogin) is not an older
      // key: its route was read before the plan ended and is retried as the
      // wallet's next time (Codex), so it is told to try again.
      if (routedLogin && e.kind === "active" && e.source === "wallet" && e.plansSold === false) return fail(res, 503, "this organization's plan has just ended and it now pays as it goes from the wallet — try again in a moment", { "retry-after": "60", [UNSENT]: "1" }, "unavailable");
      if (e.kind === "none" && (routedLogin || opts.fromLease)) return paymentFail(res, who.tenant, namedModel(routedBody) ?? undefined, { code: TOP_UP_REQUIRED, message: TOP_UP_REQUIRED_MESSAGE }, { [UNSENT]: "1" });
      if (e.kind === "none" && e.plansSold === false) return fail(res, 403, `this older key no longer works, and this organization has no credits yet`, { [UNSENT]: "1" }, "login_key_unfunded");
      if (e.kind === "active" && e.source === "wallet" && e.plansSold === false) return fail(res, 403, "this older key no longer works. A new one is paid from your credits", { [UNSENT]: "1" }, "login_key_retired");
      return fail(res, 403, "this key runs on a foldrun subscription and this organization has no active one — choose Pro or Max under Billing → Plans; it opens nothing until then", { [UNSENT]: "1" }, "subscription_required");
    }
  }
  if (!funded && who.grant.credential === "login") {
    // Where the install keeps several logins (billing().loginPool), the pool
    // says which one this call goes on — or that the key's share is used.
    const pool = loginPoolFn();
    let token: string | null;
    if (pool) {
      const model = namedModel(routedBody);
      let picked: Awaited<ReturnType<LoginPool["pick"]>>;
      try {
        picked = await pool.pick({ tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan }, model, new Date(), meteredOnLogin || freeCall);
      } catch (err) {
        opsError("gateway.login_pick_failed", err);
        return fail(res, 503, "this key's usage could not be read — try again in a moment", { "retry-after": "5", [UNSENT]: "1" });
      }
      // No login has room and there is no foldrun API key to fall back on
      // (owner, 2 Dec 2026: "there is no foldrun own api key, everything goes
      // via llmproxy and via pool"): extra usage on the wallet and a run on
      // the plan both wait for a login, said with when — never a refusal
      // that blames a missing key, and nothing held or charged.
      // A full pool is a wait for a direct login key too, key or none (Codex).
      if ("refuse" in picked && ((picked.refuse.supply && !poolOnly) || ((picked.refuse.wallet || (poolOnly && picked.refuse.supply)) && !platformKey()))) {
        return fail(res, 503, busyMessage(picked.refuse, freeCall), { "retry-after": retryAfterOf(busyAt(picked.refuse.freeAt)), [UNSENT]: "1" }, "supply_busy");
      }
      if ("refuse" in picked && picked.refuse.status === 402 && needsCredits(picked.refuse.code)) return poolPaymentFail(picked.refuse);
      if ("refuse" in picked && poolOnly && picked.refuse.supply) {
        opsLog("warn", "gateway.run_on_platform_key", { tenant: who.tenant, status: picked.refuse.status });
        onPlatform = true;
        token = null;
      } else if ("refuse" in picked && !picked.refuse.wallet) return fail(res, picked.refuse.status, picked.refuse.message, { [UNSENT]: "1", ...permanentRefusal(picked.refuse.code) }, picked.refuse.code ?? "login_share"); // nothing sent: a second model frees what it held (D12, Codex)
      else if ("refuse" in picked) {
        onWallet = { message: picked.refuse.message };
        token = null;
      } else {
        token = picked.token;
        pooled = { pool, login: picked.login, model };
        if (picked.extra) extraOnLogin = picked.extra;
        if (picked.creditUsed) meterPaid = { ...meterPaid, pooledCreditUsed: true };
      }
    } else if (poolOnly) return fail(res, 503, "Claude is not available here right now", { "x-should-retry": "false" });
    else token = loginToken();
    if (!onWallet && !onPlatform) {
      if (!token) return fail(res, 503, supplyBusy(), {}, "supply_busy", "no_login_configured"); // the caller reads busy, no Retry-After (nothing resets); only the operator log says what is missing (Codex)
      credential = { authorization: `Bearer ${token}` };
      betaExtra = OAUTH_BETA;
    }
  }
  if (onWallet || extraOnLogin || onPlatform || meteredOnLogin) {
    // Metered from here on: the body as the customer sent it (the hour-long
    // cache points are the subscription's; on the API they cost double, and
    // extra usage is priced as the API would price it).
    sendBody = customerBody();
    outBody = customerBody();
  }
  // Bind admission to the actual upstream, including a key selected after
  // an exhausted pool. A paid key cannot reuse the pool's allowance check.
  const payerFor = (source: "paid" | "login-pool"): CallWho => ({
    ...meterPaid, funding: undefined, credentialSource: source,
    ...(source === "paid" && { pooledCreditUsed: undefined }),
    ...(source === "paid" && who.grant.credential === "login" && { noWalletGrace: true as const }),
  });
  const direct = !opts.batch && !opts.fromLease && !opts.secondModel && !customer && !who.requireCustomer && !opts.operatorRun;
  const meterHere: CallWho = funded
    ? { ...meterPaid, funding: direct ? "direct" : "wallet", ...(direct && !opts.meterAs && who.grant.credential !== "login" ? { subscriptionLimits: planKeyLimitsOf(who) } : {}) }
    : payerFor(pooled ? "login-pool" : "paid");
  let admission: FundedRoute | undefined;
  // Held on the subscription's credits: past the logins it goes on from top-up.
  let onCredits = false;
  // Snapshot the clean admitted body before adding the login-only identity.
  let walletClaude: ReturnType<typeof bedrockRequest> | null = null;
  const acquire = async (pool: LoginPool | null): Promise<Awaited<ReturnType<LoginPool["pick"]>> | null> => {
    if (!pool?.acquire || !admission || admission.supply === "bedrock") return null;
    return pool.acquire({ tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan }, admission, new Date())
      .catch((e) => (opsError("gateway.login_pick_failed", e), null));
  };
  // A wallet Claude call in the operator's route order (models.claude_route,
  // 22 Dec 2026): the routes left to try, whether this try is on the
  // platform's Anthropic API key, and the admitted body each route starts from.
  let claudeOrdered = false;
  let claudeRoutes: ClaudeRoute[] = [];
  let onApi = false;
  let admittedBody: Buffer | null = null;
  // Takes the next route that can carry the call now, and sets the call's
  // credential and body for it; or says none could (with the pool's free time).
  const takeClaudeRoute = async (): Promise<{ took: ClaudeRoute } | { freeAt?: number | null }> => {
    let freeAt: number | null | undefined;
    while (claudeRoutes.length) {
      const route = claudeRoutes.shift()!;
      if (route === "api") {
        const key = supplyKeyOf("anthropic", admission!.model);
        if (!key) continue;
        pooled = null;
        bedrockCall = null;
        betaExtra = null;
        onApi = true;
        credential = { "x-api-key": key };
        sendBody = admittedBody;
        return { took: route };
      }
      if (route === "pool") {
        const pool = loginPoolFn();
        const got = await acquire(pool);
        if (pool && got && !("refuse" in got) && got.token) {
          onApi = false;
          bedrockCall = null;
          pooled = { pool, login: got.login, model: admission!.model };
          credential = { authorization: `Bearer ${got.token}` };
          betaExtra = OAUTH_BETA;
          sendBody = withClaudeCodeIdentity(admittedBody);
          return { took: route };
        }
        if (got && "refuse" in got) freeAt = got.refuse.freeAt as number | null | undefined;
        continue;
      }
      if (walletClaude) {
        onApi = false;
        pooled = null;
        betaExtra = null;
        bedrockCall = walletClaude;
        sendBody = walletClaude.body;
        return { took: route };
      }
    }
    return { freeAt };
  };
  const paidOrder = (a: FundedRoute): readonly ClaudeRoute[] | null => ("routes" in a && a.routes) || claudeRouteOrder(who.tenant);
  const openRoutes = (a: FundedRoute, order: readonly ClaudeRoute[], approved: boolean) => {
    const bedrockOk = !!walletClaude && (!managedWallet || approved);
    claudeOrdered = true;
    claudeRoutes = order.filter((r) => r === "api" ? a.payer === "wallet" && a.api === true
      : r === "pool" ? a.supply === "login-pool-then-bedrock" && !!loginPoolFn() : bedrockOk);
    admittedBody = sendBody;
  };
  // The logins could not take a call the subscription's credits pay. A hold
  // at the discount goes nowhere else: it is closed at nothing, and only then
  // the call is held again on top-up, at the real price, for the operator's
  // paid routes. False: no top-up, no route, or a close not known to have
  // landed (it could settle beside the new hold), so the call waits.
  const toTopUp = async (): Promise<boolean> => {
    if (!onCredits || !metered || res.headersSent || res.destroyed || isGone()) return false;
    const freed = await metered.finish(0, false).then((r) => r.landed !== false, (e) => (opsError("gateway.close_failed", e), false));
    if (!freed) return false;
    const again = await admitCall({ ...meterHere, loginsBusy: true }, provider, method, route.path, outBody);
    if ("refuse" in again) {
      opsLog("info", "gateway.subscription_waits", { tenant: who.tenant, key: who.keyId, code: again.refuse.code ?? null });
      return false;
    }
    if (!("metered" in again) || again.route?.payer !== "wallet") {
      if ("metered" in again) await again.call.finish(0, false);
      return false;
    }
    onCredits = false;
    metered = again.call;
    admission = again.route;
    nowOn(admission.model); // a family word goes back to its priced model
    sendBody = again.body;
    walletClaude = null;
    if (sendBody && bedrockReady() && (again.target || !provisionalModel(provider, admission.model))) {
      const native = claudeBedrockRequest(sendBody, admission.model, again.target ? [again.target] : Object.values(supplyTiers("bedrock")), supplyHostOf("bedrock"), betasFor(req.headers).kept);
      if (native !== "invalid-stream") walletClaude = native;
    }
    // The logins have just refused this call: only the routes past them.
    openRoutes(admission, (paidOrder(admission) ?? []).filter((r) => r !== "pool"), !!again.target);
    pooled = null;
    if (!("took" in (await takeClaudeRoute()))) {
      await metered.finish(0, false);
      return false;
    }
    if (res instanceof CaptureResponse) res.meterWho = { who: meterHere, provider };
    opsLog("warn", "gateway.subscription_to_topup", { tenant: who.tenant, key: who.keyId, to: onApi ? "api" : "bedrock" });
    return true;
  };
  // A run's call on the operator's credential (operatorRun) is metered here
  // like every other call through the door: the door is the one meter, so a
  // call the runtime does not report — another process in the sandbox — is
  // counted too, and the step's own tokens are not billed again (core
  // store.ts billedTokenCost, meteredAtDoor).
  if (opts.operatorRun && operator && !opts.operatorMetered) {
    credential = operator.kind === "key" ? { "x-api-key": operator.value } : { authorization: `Bearer ${operator.value}` };
    if (operator.kind === "login") betaExtra = OAUTH_BETA;
  } else if (funded || who.grant.credential !== "login" || onWallet || extraOnLogin || onPlatform || meteredOnLogin) {
    // The key's limits are held in reserveCall alone, with the call's
    // estimate (the pre-check that summed the key's spend twice more is gone:
    // Codex review, 10 Nov 2026). A spent limit is a 402, not a 429: Claude
    // Code retries a 429 for about three minutes, and no retry makes room
    // under a limit. A 429 the provider sends still comes back as it was.
    if (route.estimate !== undefined) {
      // count_tokens on a provider with no such route: an estimate, said so —
      // after the same account checks every call gets (Codex review).
      const refused = await accountStands(who.tenant, provider, meterHere);
      if (refused?.status === 402 && needsCredits(refused.code)) return paymentFail(res, who.tenant, namedModel(routedBody) ?? undefined, refused);
      if (refused) return fail(res, refused.status, refused.message, {}, refused.code, refused.detail);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", "x-foldrun-estimate": "1" });
      return void res.end(JSON.stringify({ input_tokens: route.estimate }));
    }
    // OpenAI and Gemini speak another format: the request is translated
    // here, and admitted (checked, priced, held) as the provider will see it.
    if (sp.format !== "anthropic" && routedBody) {
      // Auto mode's classifier request has no counterpart in another
      // provider's format: the translator would leave it behind and the
      // answer would come back as if checked (Codex review, FOL-603).
      if (jsonObject(routedBody)?.safeguards !== undefined) {
        return fail(res, 400, `Claude Code's auto mode does not work with ${provider} models. Turn auto mode off, or pick a Claude model`, {}, "unpriced_field", "safeguards");
      }
      xlate = await translateRequest(who.tenant, provider, routedBody, opts.toolCallExtras);
      outBody = xlate.body;
    }
    // A bare family word (`opus`) on a subscription, from a computer: its
    // newest model, one still at a borrowed price too. When the subscription
    // cannot pay it now, the call is the priced model's, which has every route.
    const newest = funded && direct && route.family && !route.fastMode ? newestOpenClaude(route.family) : undefined;
    const onNewest = newest && outBody && (await billing().coveredModel?.(who.tenant, provider, newest, "api").catch(() => false))
      ? await admitCall(meterHere, provider, method, route.path, Buffer.from(JSON.stringify({ ...jsonObject(outBody), model: newest }))) : null;
    const taken = onNewest && "metered" in onNewest && onNewest.route?.payer === "subscription" ? onNewest : null;
    if (onNewest && !taken && "metered" in onNewest) await onNewest.call.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
    if (taken) nowOn(newest!);
    const admitted = taken ?? await admitCall(
      meterHere,
      provider,
      method,
      route.path,
      outBody,
    );
    if ("refuse" in admitted) {
      if (admitted.refuse.creditError) return poolPaymentFail(admitted.refuse);
      // The wallet cannot pay either: both, in one line.
      const limit = onWallet?.message ?? extraOnLogin;
      // A model not for sale is not the wallet's fault: said alone (FOL-591).
      const message = limit && !notTheWallet(admitted.refuse.code) ? `${limit}. Credits can't pay for it either: ${admitted.refuse.message}` : admitted.refuse.message;
      // Refused before any hold or send: said so, so a caller inside the
      // door (review, debate) keeps nothing claimed (Codex).
      return fail(res, admitted.refuse.status === 429 ? 402 : admitted.refuse.status, message, { [UNSENT]: "1", ...permanentRefusal(admitted.refuse.code) }, admitted.refuse.code ?? (admitted.refuse.status === 429 ? "key_limit" : undefined), admitted.refuse.detail);
    }
    metered = "metered" in admitted ? admitted.call : null;
    sendBody = "metered" in admitted ? admitted.body : outBody;
    if (res instanceof CaptureResponse) res.meterWho = { who: meterHere, provider };
    admission = "metered" in admitted ? admitted.route : undefined;
    onCredits = "metered" in admitted && admitted.credits === true;
    const approvedTarget = "metered" in admitted ? admitted.target : undefined;
    if (funded && !admission) {
      await metered?.finish(0, false);
      return fail(res, 503, "this call could not be started. Nothing was charged; try again in a moment", { [UNSENT]: "1" }, "unavailable");
    }
    // A managed pool-first call without an offer cannot fall back to a legacy tier.
    const poolOnly = managedWallet && admission?.supply === "login-pool-then-bedrock" && !approvedTarget;
    if (admission?.payer === "wallet" && provider === "anthropic" && sendBody && !poolOnly && bedrockReady() && (approvedTarget || !provisionalModel(provider, admission.model))) {
      const native = claudeBedrockRequest(sendBody, admission.model, approvedTarget ? [approvedTarget] : Object.values(supplyTiers("bedrock")), supplyHostOf("bedrock"), betasFor(req.headers).kept);
      if (native === "invalid-stream") {
        await metered?.finish(0, false);
        return fail(res, 400, "stream must be a boolean", { [UNSENT]: "1", "x-should-retry": "false" });
      }
      walletClaude = native;
    }
    const order = admission?.payer === "wallet" && provider === "anthropic" ? paidOrder(admission) : null;
    if (admission && order) {
      // Each route only where this call may use it: the API key where the
      // admission allowed it, the pool for an organization on it, Bedrock
      // on an approved target (never a legacy tier on a managed install).
      openRoutes(admission, order, !!approvedTarget);
      const noRoute = !claudeRoutes.length; // before the tries, which use the list up
      const got = await takeClaudeRoute();
      if (!("took" in got)) {
        await metered?.finish(0, false);
        if (got.freeAt !== undefined) return fail(res, 503, supplyBusy(), { "retry-after": retryAfterOf(busyAt(got.freeAt ?? undefined)), [UNSENT]: "1" }, "supply_busy");
        // No route this call may use (models.claude_route names none it has):
        // waiting never changes that, so it is not called busy.
        if (noRoute) return fail(res, 503, "this model is not available right now", { [UNSENT]: "1", ...permanentRefusal("model_unavailable") }, "model_unavailable");
        return fail(res, 503, supplyBusy(), { "retry-after": "60", [UNSENT]: "1" }, "supply_busy");
      }
    } else if (admission && provider === "anthropic") {
      const pool = admission.supply === "bedrock" ? null : loginPoolFn();
      const got = await acquire(pool);
      if (pool && got && !("refuse" in got) && got.token) {
        sendBody = withClaudeCodeIdentity(sendBody);
        pooled = { pool, login: got.login, model: admission.model };
        credential = { authorization: `Bearer ${got.token}` };
        betaExtra = OAUTH_BETA;
        if (direct && admission.payer === "subscription" && res instanceof CaptureResponse) res.meterWho = { who: loginTools(meterHere), provider };
      } else if (walletClaude) {
        bedrockCall = walletClaude;
        sendBody = walletClaude.body;
      } else if (admission.payer === "wallet" && !poolOnly) {
        await metered?.finish(0, false);
        return fail(res, 503, "this model is not available right now", { "x-should-retry": "false", [UNSENT]: "1" }, "model_unavailable");
      } else if (!(await toTopUp())) {
        await metered?.finish(0, false);
        const when = got && "refuse" in got ? got.refuse.freeAt : undefined;
        return fail(res, 503, supplyBusy(), { "retry-after": retryAfterOf(busyAt(when)), [UNSENT]: "1" }, "supply_busy");
      }
    } else if (admission && (provider !== "bedrock" || /(?:^|[.])(?:anthropic[.])?claude[-.]/i.test(admission.model) ||
        (!approvedTarget && !Object.values(supplyTiers("bedrock")).includes(admission.model)))) {
      // No guessed mapping, pinned-version substitution or Claude via Converse.
      await metered?.finish(0, false);
      return fail(res, 503, `${provider === "anthropic" ? "this model" : admission.model} is not available right now`, { "x-should-retry": "false", [UNSENT]: "1" }, "model_unavailable");
    } else if (operator) {
      // Admitted and metered above; sent on the operator's credential.
      credential = operator.kind === "key" ? { "x-api-key": operator.value } : { authorization: `Bearer ${operator.value}` };
      if (operator.kind === "login") betaExtra = OAUTH_BETA;
    } else if (admission || (!extraOnLogin && !(meteredOnLogin && !onWallet && !onPlatform))) {
      const key = admission ? null : platformKey();
      // A subscription login for this provider first, where the operator has
      // one with room for the model; the key when none has (FOL-549).
      // Not for a test run: a login's address is not a read-safe host, and
      // the run was cleared for the provider's own (Codex review).
      if (provider === "bedrock") {
        // No key and no login: the gateway's own AWS role signs each try
        // (bedrock.ts). Without one here, Bedrock cannot be served.
        // The same rule the catalogue offers it by (its tier map), and this pod's role.
        if (!bedrockReady() || !supplyCredentialSet("bedrock") || !xlate || !sendBody) {
          await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
          return fail(res, 503, "foldrun's models: this model is not available right now, and trying again will not help", { "x-should-retry": "false", [UNSENT]: "1" }, "no_supply_key");
        }
        try {
          const bh = supplyHostOf(provider);
          bedrockCall = bedrockRequest(sendBody, `${supplySchemeOk(`http://${bh}`) ? "http" : "https"}://${bh}`, approvedTarget);
        } catch {
          await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
          return fail(res, 400, `foldrun's models: ${xlate.model} is not a model id this provider takes`, { [UNSENT]: "1" }, "model_unavailable");
        }
        sendBody = bedrockCall.body;
      } else if (xlate && sendBody && opts.fromLease?.test !== true && opts.testRun !== true) {
        loginModel = xlate.model;
        onLogin = await pickProviderLogin(provider, loginModel, who.keyId);
      }
      if (bedrockCall) {
        // signed per try, below
      } else if (onLogin) {
        credential = onLogin.headers;
        sendBody = forLogin(sendBody!, onLogin.streamOnly && !xlate!.stream);
        if (onLogin.streamOnly && !xlate!.stream) xlate!.collect = true;
      } else if (!key) {
        await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
        // Past a plan's limit with nowhere metered to go: the limit, said as it is.
        if (onWallet) return fail(res, 402, `${onWallet.message.split(". To keep going now")[0]!.replace(/\.$/, "")}. Credits can't pay for this model yet.`, {}, "login_share");
        // The platform can carry this provider, but nothing has room for the
        // call this minute: a passing state, said with a time to come back
        // (FOL-549, Codex) — not the "no key" below.
        if (loginModel !== null && (await loginCouldServe(provider, loginModel))) return fail(res, 503, `foldrun's models: ${provider} cannot take this call right now — try again in a minute`, { "retry-after": "60", [UNSENT]: "1" }, "unavailable");
        // Not a passing outage: no usable key for the provider here (none
        // added, or one the pod cannot open — Codex), and a retry changes
        // nothing. It said "for a
        // moment" and sent people to retry (dev, 20 Nov 2026). Still 503 — the
        // service, not the caller — with its own reason for the ops log.
        return fail(res, 503, `foldrun's models: ${provider}'s models are not available right now, and trying again will not help`, { "x-should-retry": "false", [UNSENT]: "1" }, "no_supply_key");
      }
      // Each provider's key in its own header, in its exact shape.
      else credential = sp.auth === "bearer" ? { authorization: `Bearer ${key}` } : { "x-api-key": key };
    }
  }

  const host = supplyHostOf(provider);
  // https always; plain http only where a test allows it (supplySchemeOk).
  // The route was checked on the path alone; its query goes on kept to the
  // route's allowed parameters (Codex review: /v1/models?after_id=… pages).
  // The model list kept to what can be called (below) is asked for whole, so
  // no page of it comes back empty to a paging SDK, which stops there (Codex).
  const listPriced = method === "GET" && pathname === "/v1/models" && provider === "anthropic" && (who.grant.credential !== "login" || meteredOnLogin) && !(opts.operatorRun && operator && !opts.operatorMetered);
  const planOnlyKey = who.grant.walletUsd === 0;
  const subscriptionList = who.grant.credential === "login" && !meteredOnLogin;
  const fable = method === "GET" && pathname === "/v1/models" && provider === "anthropic"
    ? await fableListing(who.tenant, planOnlyKey, subscriptionList) : "credits";
  const hideFable = fable === "hidden";
  // Every model foldrun serves is listed, not Claude's alone (owner, 16 Dec
  // 2026: "ever where we have models it should list them"): the catalogue's
  // other models this key can call now, by `provider/model`, after the
  // provider's own list (catalogueModelsFn). A lease's own provider list is
  // left as it is.
  // Left out: a key made as a Claude login key (it is refused every other
  // provider), and a list asked by lifecycle for anything but active models.
  // Each one must pass the price check a call does (Codex review).
  const listActiveModels = method === "GET" && pathname === "/v1/models" && provider === "anthropic" && !opts.fromLease && activeListed(opts.search);
  const listsAll = listActiveModels && (who.grant.credential !== "login" || routedLogin);
  const extras = listsAll
    ? (await catalogueModelsFn(who.tenant).catch(() => [])).filter(
        (m) => callablePrice(m) && !(planOnlyKey && walletOnlyProvider(m.id.slice(0, m.id.indexOf("/")))) && !(hideFable && FABLE_ID.test(m.id.slice(m.id.indexOf("/") + 1))),
      )
    : [];
  const listedRoute = (id: string) => resolvedListModel(id, who.grant.models, opts.fromLease?.provider);
  const describeClaude = listActiveModels ? (id: string) => {
    const listedProvider = (listPriced ? listedRoute(id)?.provider : undefined) ?? "anthropic";
    const onSubscription = subscriptionList && (!(FABLE_ID.test(id) || FABLE_ID.test(listedRoute(id)?.model ?? id)) || fable === "included");
    const payer = walletOnlyProvider(listedProvider) ? "wallet top-ups"
      : onSubscription ? "plan credit, then credits" : "credits";
    const family = claudeFamily(id);
    return { provider: listedProvider, payer, ...(managedWallet && onSubscription ? { supply: "login-pool" } : {}), ...(family ? { family } : {}),
      ...(provisionalModel(listedProvider, listedRoute(id)?.model ?? id) ? { price_provisional: true } : {}) };
  } : undefined;
  const pageLocally = listPriced || hideFable || extras.length > 0;
  // FOL-508: only the route's documented parameters go on; the rest are dropped.
  const search = allowedQuery(route.path, opts.search, sp.format === "anthropic" ? "anthropic" : "other");
  const keyTarget = `${supplySchemeOk(`http://${host}`) ? "http" : "https"}://${host}${route.path}${pageLocally ? wholeListQuery(search) : search}`;
  let target = onLogin ? onLogin.url : bedrockCall ? bedrockCall.url : keyTarget;
  if (!supplySchemeOk(target)) {
    await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
    return fail(res, 503, "foldrun's models are unavailable for a moment");
  }

  if (isGone() || res.destroyed) {
    // Nothing was sent: the hold is closed at nothing.
    await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
    return;
  }

  const headers = xlate
    // The content type is the request's, not a credential: given as one, it
    // was dropped, and every translated call (OpenAI, Gemini) went out with
    // none (since FOL-337; found in FOL-416's review).
    ? modelRequestHeaders({ "content-type": "application/json" }, credential, "other")
    : modelRequestHeaders(req.headers, credential, SUPPLY_PROVIDERS[provider].format === "anthropic" ? "anthropic" : "other", metered?.fastMode);
  if (!xlate && SUPPLY_PROVIDERS[provider].format === "anthropic") logDroppedBetas(req.headers, who.tenant, "gateway", metered?.fastMode);
  if (betaExtra) {
    const have = (headers["anthropic-beta"] ?? "").split(",").map((b) => b.trim()).filter(Boolean);
    if (!have.includes(betaExtra)) headers["anthropic-beta"] = [...have, betaExtra].join(",");
  }

  const abort = new AbortController();
  const onIdle = () => abort.abort(new DOMException("no reply from the model provider", "TimeoutError"));
  let idle = setTimeout(onIdle, IDLE_MS);
  const quiet = () => {
    clearTimeout(idle);
    idle = setTimeout(onIdle, IDLE_MS);
  };
  res.on("close", () => {
    clearTimeout(idle);
    if (!res.writableFinished) abort.abort(new Error("the client went away"));
  });

  // A call the provider did not take is sent again (15 Nov 2026): one that
  // never connected, a 5xx or 529, or a 429 that asks for a short wait.
  // None of those were billed, and nothing has gone back to the caller yet,
  // so the same hold and the same body serve every try. A pooled login is
  // told what each try got and asked again, so a login the pool has just
  // set aside is not tried twice.
  // A retry's pick may say the plan's limit is reached
  // (a login cooled under this call, or the share ran out): the call goes on
  // metered, as on the first pick — admitted and held once, the body as the
  // customer sent it — on a login with room (`extra`) or else on the
  // platform's key. A refusal to answer with, or null when it goes on.
  let admittedExtra = Boolean(onWallet || onPlatform || extraOnLogin || meteredOnLogin);
  let admittedSource = meterHere.credentialSource;
  type Refused = { creditError?: CreditError; status: number; message: string; code?: string; detail?: string; headers?: Record<string, string> };
  const meterExtra = async (limit: string, source: "paid" | "login-pool"): Promise<Refused | null> => {
    if (admittedExtra && admittedSource === source) return null;
    if (admittedExtra) {
      // A login hold may have been covered after a concurrent upgrade.
      // Close the unsuccessful try before reserving on a paid key.
      try {
        await metered?.finish(0, false);
      } catch (e) {
        opsError("gateway.close_failed", e);
        return { status: 503, message: "foldrun's models: this call could not be retried just now — try again in a moment", headers: { "retry-after": "5" } };
      }
      metered = null;
      admittedExtra = false;
      sendBody = customerBody();
    }
    const admitted = await admitCall(
      payerFor(source),
      provider,
      method,
      route.path,
      customerBody(),
    );
    if ("refuse" in admitted && admitted.refuse.creditError) return admitted.refuse;
    if ("refuse" in admitted) return { status: admitted.refuse.status === 429 ? 402 : admitted.refuse.status, message: source === "paid" || notTheWallet(admitted.refuse.code) ? admitted.refuse.message : `${limit}. Credits can't pay for it either: ${admitted.refuse.message}`, ...(admitted.refuse.code ? { code: admitted.refuse.code } : {}), ...(admitted.refuse.detail ? { detail: admitted.refuse.detail } : {}), headers: permanentRefusal(admitted.refuse.code) };
    admittedExtra = true;
    admittedSource = source;
    metered = "metered" in admitted ? admitted.call : null;
    sendBody = "metered" in admitted ? admitted.body : customerBody();
    if (res instanceof CaptureResponse) res.meterWho = { who: payerFor(source), provider };
    return null;
  };
  const toWallet = async (limit: string, fromBusy: boolean): Promise<Refused | null> => {
    if (admission) return { status: 503, message: supplyBusy(), code: "supply_busy" };
    const key = platformKey();
    if (!key) {
      // Nowhere metered to go: a hold already taken closes at nothing.
      await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
      metered = null;
      return fromBusy
        ? { status: 503, message: `foldrun's models: ${provider}'s models are not available right now, and trying again will not help`, code: "no_supply_key", headers: { "x-should-retry": "false" } }
        : { status: 402, message: `${limit.split(". To keep going now")[0]!.replace(/\.$/, "")}. Credits can't pay for this model yet.` };
    }
    const no = await meterExtra(limit, "paid");
    if (no) return no;
    delete headers.authorization;
    headers["x-api-key"] = key;
    const betas = (headers["anthropic-beta"] ?? "").split(",").map((b) => b.trim()).filter((b) => b && b !== OAUTH_BETA);
    if (betas.length) headers["anthropic-beta"] = betas.join(",");
    else delete headers["anthropic-beta"];
    pooled = null;
    return null;
  };

  const loginAttribution = () => admission?.payer === "subscription" ? { extra: false, reservedShare: true as const } : { extra: metered !== null };
  const rotateLogin = (current: NonNullable<typeof pooled>, caller: Parameters<LoginPool["pick"]>[0]) =>
    admission ? acquire(current.pool) : current.pool.pick(caller, current.model, new Date(), meteredOnLogin || freeCall, metered !== null)
      .catch((e) => (opsError("gateway.login_pick_failed", e), null));

  // The wallet reservation and its meter survive a change of supplier.
  // Clear all login state before the next attempt is signed for Bedrock.
  const fallBackToBedrock = () => {
    if (claudeOrdered || admission?.supply !== "login-pool-then-bedrock" || !pooled || !walletClaude ||
        res.headersSent || res.writableEnded || res.destroyed || isGone() || abort.signal.aborted) return false;
    pooled = null;
    betaExtra = null;
    bedrockCall = walletClaude;
    target = walletClaude.url;
    sendBody = walletClaude.body;
    quiet();
    return true;
  };

  // In the route order: the next route after a refusal before any output,
  // with this call's headers made over for it. Never away from Bedrock (its
  // signature replaced the request's own headers).
  const moveClaudeRoute = async (status: number): Promise<boolean> => {
    if (!claudeOrdered || bedrockCall || !claudeRoutes.length ||
        res.headersSent || res.writableEnded || res.destroyed || isGone() || abort.signal.aborted) return false;
    const from: ClaudeRoute = onApi ? "api" : "pool";
    const got = await takeClaudeRoute();
    if (!("took" in got)) return false;
    dressRoute();
    opsLog(from === "api" && (status === 400 || status === 401 || status === 403) ? "error" : "warn", "gateway.claude_route_moved", { from, to: got.took, status, tenant: who.tenant, key: who.keyId });
    quiet();
    return true;
  };
  // The address and headers of the route taken.
  const dressRoute = () => {
    if (bedrockCall) target = (bedrockCall as { url: string }).url;
    else {
      target = keyTarget;
      delete headers.authorization;
      delete headers["x-api-key"];
      Object.assign(headers, credential);
      const betas = (headers["anthropic-beta"] ?? "").split(",").map((b) => b.trim()).filter((b) => b && b !== OAUTH_BETA);
      if (betaExtra) betas.push(betaExtra);
      if (betas.length) headers["anthropic-beta"] = betas.join(",");
      else delete headers["anthropic-beta"];
    }
  };
  // Before any output only, as every other move between suppliers.
  const moveToTopUp = async (): Promise<boolean> => {
    if (abort.signal.aborted || !(await toTopUp())) return false;
    dressRoute();
    quiet();
    return true;
  };
  const fallBack = async (status: number) => fallBackToBedrock() || (await moveClaudeRoute(status)) || (await moveToTopUp());

  const directAnthropic = provider === "anthropic" && !xlate;
  const streamMessages = directAnthropic && method === "POST" && pathname === "/v1/messages";
  // A direct Messages call always goes up as a stream, so the provider sees
  // the same request shape whatever the caller asked (owner, 20 Dec 2026); a
  // caller that asked for one JSON reply gets the stream rebuilt into it.
  // Only a plainly non-streaming call is rewritten: stream left out or
  // false. A zero-token cache pre-warm stays as it is (Anthropic refuses
  // max_tokens: 0 on a stream), and any other stream value goes up untouched
  // for the provider's own validator, never turned into a billable stream.
  const askedMessage = streamMessages ? jsonObject(namedBody) : null;
  const wantsWholeMessage = !!askedMessage && (askedMessage.stream === undefined || askedMessage.stream === false) && askedMessage.max_tokens !== 0;
  let attemptsSent = 0;
  const policy = retryPolicy();
  let upstream: Response;
  const triedLogins = new Set<string>();
  const triedPoolLogins = new Set<string>();
  // A step that waits on others, on the operator's login: the hour (FOL-456).
  for (let tries = 0; ; tries++) {
    // The physical supplier can change after a login refusal.
    if (bedrockCall && (opts.fromLease?.test || opts.testRun) && !isReadSafeHost(new URL(target).hostname)) {
      clearTimeout(idle);
      await metered?.finish(0, false);
      return fail(res, 403, `test mode: a call to bedrock (${new URL(target).hostname}) is refused — it is not a read-safe host`, { "x-should-retry": "false" });
    }
    let reply: Response | null = null;
    let threw: unknown = null;
    // A call no meter priced (a Claude login, the operator's unmetered
    // credential) may not ask for a premium price either: fast mode, a
    // priority tier or a US-only region would be billed to foldrun's login or
    // key (FOL-340). Checked on every attempt, so a switch back from extra
    // usage to the login's share is checked too; on the operator's API key an
    // omitted tier is made standard_only.
    if (!metered && !xlate && pathname === "/v1/messages") {
      const premium = premiumAsk(sendBody);
      if (premium) {
        clearTimeout(idle);
        return fail(res, 400, `foldrun's models: ${premium} is not offered on this key — send the request without it`, {}, "premium_not_offered");
      }
      if (headers["x-api-key"]) sendBody = standardTier(sendBody);
    }
    // The last look before a send, whatever route or retry led here, the
    // operator's own key too: a model at a borrowed price is never paid by the call.
    if (headers["x-api-key"] && pathname !== "/v1/models" && provisionalModel(provider, admission?.model ?? routedModel)) {
      clearTimeout(idle);
      await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
      return fail(res, 503, "this model is not available right now", { [UNSENT]: "1", ...permanentRefusal("model_unavailable") }, "model_unavailable");
    }
    try {
      if (admission) {
        assertFundedRoute(admission, bedrockCall ? "bedrock" : onApi ? "api" : "login-pool", !!(pooled || onLogin || opLogin || betaExtra));
        if (bedrockCall ? target !== bedrockCall.url
          : onApi ? pooled || target !== keyTarget || !headers["x-api-key"] || headers.authorization
          : !pooled || target !== keyTarget || !headers.authorization || headers["x-api-key"]) throw new Error("Invalid funded dispatch");
      }
      if (bedrockCall) {
        // Signed now: a signature is good for minutes, and a retry waits.
        const signed = signBedrock(target, sendBody ?? Buffer.alloc(0), await bedrockCredentials());
        for (const h of Object.keys(headers)) delete headers[h];
        Object.assign(headers, signed);
      }
      if (streamMessages && !bedrockCall) {
        const message = wantsWholeMessage ? jsonObject(sendBody) : null;
        if (message) sendBody = Buffer.from(JSON.stringify({ ...message, stream: true }));
        // Accept follows what goes up, never the caller's own header: every
        // streamed Messages call asks for text/event-stream alike.
        if (message || askedMessage?.stream === true) headers.accept = "text/event-stream";
      }
      if (directAnthropic && !bedrockCall) {
        clearTimeout(idle);
        idle = setTimeout(() => abort.abort(new DOMException("model provider attempt exceeded its deadline", "TimeoutError")), anthropicAttemptMs);
        setAnthropicAttemptHeaders(headers, ANTHROPIC_ATTEMPT_TIMEOUT_SECONDS, attemptsSent);
        attemptsSent++;
      }
      if (res instanceof CaptureResponse) res.awaitingBatchDispatch = false;
      reply = await fetchPublic(target, { method, headers, ...(sendBody ? { body: sendBody, duplex: "half" } : {}), redirect: "manual", signal: abort.signal } as RequestInit, { maxBytes: Infinity });
      if (bedrockCall && reply) reply = await fromEventStream(reply, provider === "anthropic", admission?.model);
    } catch (err) {
      threw = err;
    }
    const code = threw ? ((threw as { cause?: { code?: string } })?.cause?.code ?? "") : "";
    // Once the response is
    // handed to the stream reader, even an in-stream error cannot replay it.
    // One wallet with no route past the logins: an overloaded answer has the
    // ordinary retries below, as a subscriber's does.
    const oneWallet = admission?.payer === "wallet" && admission.routes !== undefined;
    if (admission?.supply === "login-pool-then-bedrock" && pooled && reply &&
        ((reply.status === 529 && !(oneWallet && !claudeRoutes.length)) || (reply.status === 429 && usedUpReply(reply)))) {
      if (res.headersSent || res.writableEnded || isGone() || res.destroyed || abort.signal.aborted) {
        upstream = reply;
        break;
      }
      await pooled.pool.record({ tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan },
        { login: pooled.login, model: pooled.model, usage: null, status: reply.status, headers: limitHeaders(reply), extra: true },
        new Date()).catch(e => opsError("gateway.login_record_failed", e));
      await reply.body?.cancel().catch(() => {});
      // One login used up is not the pool used up: each is tried once.
      triedPoolLogins.add(pooled.login);
      const next = oneWallet && reply.status === 429 ? await rotateLogin(pooled, { tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan }) : null;
      if (next && !("refuse" in next) && next.token && !triedPoolLogins.has(next.login) && !isGone() && !res.destroyed && !abort.signal.aborted) {
        pooled = { ...pooled, login: next.login };
        headers.authorization = `Bearer ${next.token}`;
        tries--;
        continue;
      }
      // Bedrock, or with a route order the next route in it (the API key):
      // a busy pool never ends the call while a route is left (review, 22 Dec 2026).
      if (!(await fallBack(reply.status))) {
        clearTimeout(idle);
        await metered?.finish(0, false);
        return fail(res, 503, supplyBusy(), { ...(next && "refuse" in next ? { "retry-after": retryAfterOf(busyAt(next.refuse.freeAt)) } : {}), [UNSENT]: "1" }, "supply_busy");
      }
      tries--;
      continue;
    }
    // Fast has its own rate limit. Relay it before login rotation, retries
    // or a pool-busy rewrite. The normal refusal path releases the hold.
    if (route.fastMode && reply?.status === 429) {
      upstream = reply;
      break;
    }
    // A login that said no (used up, or its credential refused) is told, and
    // the call goes at once on another login with room, else on the key —
    // none of those answers was billed (FOL-549). Bounded: each login is
    // tried once in a call, the key last.
    if (onLogin && reply && LOGIN_REFUSED.has(reply.status) && !isGone() && !res.destroyed) {
      const was = onLogin;
      triedLogins.add(was.id);
      await recordProviderLogin(provider, was.id, reply);
      const next = await pickProviderLogin(provider, loginModel!, who.keyId);
      // The caller left while the pool was asked: nothing more is sent and
      // the hold closes at nothing — no try was billed (Codex review).
      if (isGone() || res.destroyed || abort.signal.aborted) {
        await reply.body?.cancel().catch(() => {});
        await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
        clearTimeout(idle);
        if (isGone() || res.destroyed) return;
        return fail(res, 504, "no reply from the model provider", { [UNSENT]: "1" });
      }
      const key = next && !triedLogins.has(next.id) ? null : platformKey();
      // Nowhere else to go: the last login's own refusal is the answer — the
      // ordinary retry would only send it back to a login just set aside.
      if (!(next && !triedLogins.has(next.id)) && !key) {
        upstream = reply;
        break;
      }
      {
        await reply.body?.cancel().catch(() => {});
        for (const h of Object.keys(was.headers)) delete headers[h.toLowerCase()];
        if (next && !triedLogins.has(next.id)) {
          onLogin = next;
          Object.assign(headers, lowerKeys(next.headers));
          target = next.url;
        } else {
          onLogin = null;
          Object.assign(headers, lowerKeys(sp.auth === "bearer" ? { authorization: `Bearer ${key}` } : { "x-api-key": key! }));
          target = keyTarget;
        }
        // The logins' own ids stay out of the log (the pool logs its own).
        const moved = { provider, status: reply.status, count: triedLogins.size, tenant: who.tenant, key: who.keyId };
        if (onLogin) opsLog("warn", "gateway.provider_login_moved", moved);
        else opsLog("warn", "gateway.provider_login_to_key", moved);
        tries--;
        continue;
      }
    }
    // The operator's credential on a pooled login (FOL-638): a 429 tells the
    // pool (a used-up one cools that login until its reset) and the call goes
    // at once on another login with room — no try was billed, the same hold
    // and body serve it. Bounded: each login once per call. When none is
    // left and Anthropic said the login is used up, the caller is told it is
    // foldrun's supply, with the time it comes back, never Anthropic's "your
    // account's rate limit" (which read as the person's own).
    // A 401/403 is a login Anthropic refused outright (revoked, disabled,
    // banned: 22 Dec 2026): moved off at once the same way, and never sent
    // back as it came, since the run would read it as its own key gone bad.
    if (opLogin && reply && (reply.status === 429 || await loginRefusedOutright(reply)) && !isGone() && !res.destroyed) {
      const pool = loginPoolFn();
      triedOpLogins.add(opLogin);
      const refused = reply.status !== 429;
      if (refused) opsLog("error", "gateway.pool_login_refused", { provider, status: reply.status, count: triedOpLogins.size, tenant: who.tenant, key: who.keyId, operator: true });
      await pool?.operatorRecord?.({ login: opLogin, model: loggedModel, usage: null, status: reply.status, headers: limitHeaders(reply), keyId: who.keyId, tenant: who.tenant }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
      const next = (await pool?.operatorPick?.(who.keyId, new Date(), triedOpLogins).catch((e) => (opsError("gateway.login_pick_failed", e), null))) ?? null;
      if (next && !("refuse" in next) && !abort.signal.aborted) {
        await reply.body?.cancel().catch(() => {});
        headers.authorization = `Bearer ${next.token}`;
        opsLog("warn", "gateway.operator_login_moved", { provider, status: reply.status, count: triedOpLogins.size, tenant: who.tenant, key: who.keyId });
        opLogin = next.login;
        tries--;
        continue;
      }
      if (refused || usedUpReply(reply)) {
        await reply.body?.cancel().catch(() => {});
        // "Nothing was charged" and UNSENT only once the close landed (Codex).
        const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
        clearTimeout(idle);
        const freeAt = next && "refuse" in next ? next.refuse : null;
        return fail(res, 503, supplyBusy(freeAt?.when ?? null, free), { "retry-after": retryAfterOf(freeAt?.freeAt ?? null), ...(free ? { [UNSENT]: "1" } : {}) }, "supply_busy");
      }
    }
    // The platform's API key refused or busy before any output (its own
    // rate limit, an overload, a key revoked): the next route in the order
    // carries the call; nothing was billed. With none left, the provider's
    // answer goes back as it came.
    if (onApi && reply && !isGone() && !res.destroyed) {
      const accountStopped = reply.status === 400 && (await apiAccountStopped(reply));
      if ((API_MOVES.has(reply.status) || accountStopped) && (await moveClaudeRoute(reply.status))) {
        await reply.body?.cancel().catch(() => {});
        tries--;
        continue;
      }
      // The last route left, and foldrun's own key or account said no (its
      // key revoked or refused, its credit or spend limit used up): that is
      // foldrun's supply, never the caller's own key or credit, so it is told
      // busy, as a pool login refused is (review, 22 Dec 2026). Nothing billed.
      if (reply.status === 401 || reply.status === 403 || accountStopped) {
        opsLog("error", "gateway.claude_route_refused", { from: "api", status: reply.status, tenant: who.tenant, key: who.keyId });
        await reply.body?.cancel().catch(() => {});
        const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
        clearTimeout(idle);
        if (isGone() || res.destroyed) return;
        return fail(res, 503, supplyBusy(null, free), free ? { [UNSENT]: "1" } : {}, "supply_busy");
      }
    }
    // A pooled login Anthropic refused outright (401/403: a token revoked, an
    // account disabled or banned; two were, 22 Dec 2026) is never the
    // caller's answer: Claude Code reads a 401 as its own key gone bad. The
    // pool hears of it (it sets that login aside), and an admitted call goes
    // at once on another login, else on Bedrock where its route allows,
    // else it is told busy. No try was billed. Bounded: each login once.
    if (pooled && reply && (await loginRefusedOutright(reply)) && !isGone() && !res.destroyed) {
      const caller = { tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan };
      triedPoolLogins.add(pooled.login);
      opsLog("error", "gateway.pool_login_refused", { provider, status: reply.status, count: triedPoolLogins.size, tenant: who.tenant, key: who.keyId });
      await reply.body?.cancel().catch(() => {});
      await pooled.pool.record(caller, { login: pooled.login, model: pooled.model, usage: null, status: reply.status, headers: limitHeaders(reply), ...loginAttribution() }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
      const next = admission && !abort.signal.aborted ? await rotateLogin(pooled, caller) : null;
      if (next && !("refuse" in next) && next.token && !triedPoolLogins.has(next.login)) {
        pooled = { ...pooled, login: next.login };
        headers.authorization = `Bearer ${next.token}`;
        tries--;
        continue;
      }
      if (await fallBack(reply.status)) {
        tries--;
        continue;
      }
      const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
      clearTimeout(idle);
      if (isGone() || res.destroyed) return;
      const busy = next && "refuse" in next ? next.refuse : null;
      return fail(res, 503, supplyBusy(null, free), { "retry-after": retryAfterOf(busyAt(busy?.freeAt)), ...(free ? { [UNSENT]: "1" } : {}) }, "supply_busy");
    }
    // Our own empty account at the provider: no retry pays it.
    const unpaid = reply?.status === 429 && provider === "zai" && OUR_ACCOUNT_EMPTY.test((await readCapped(reply.clone(), REFUSAL_MAX).catch(() => null)) ?? "");
    const wait = !unpaid && tries < policy.retries && !isGone() && !res.destroyed && !abort.signal.aborted ? retryWaitMs(reply ? reply.status : null, code, reply?.headers.get("retry-after") ?? null, tries, policy) : null;
    if (wait === null) {
      // A login Anthropic says is used up, with no retry left (a long
      // Retry-After, or the budget spent): the pool hears of it, and if no
      // login has room and there is no foldrun API key, a wait said with
      // when — not Anthropic's own 429 (Codex, 2 Dec 2026).
      if (reply && reply.status === 429 && pooled && usedUpReply(reply) && (admission || !poolOnly || !platformKey())) {
        const caller = { tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan };
        await pooled.pool.record(caller, { login: pooled.login, model: pooled.model, usage: null, status: reply.status, headers: limitHeaders(reply), ...loginAttribution() }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
        triedPoolLogins.add(pooled.login);
        const next = await rotateLogin(pooled, caller);
        // On the subscription's credits: another login, else top-up.
        const other = onCredits && next && !("refuse" in next) && next.token && !triedPoolLogins.has(next.login) ? next : null;
        if (!isGone() && !res.destroyed && (other || (onCredits && (await moveToTopUp())))) {
          await reply.body?.cancel().catch(() => {});
          if (other) {
            pooled = { ...pooled, login: other.login };
            headers.authorization = `Bearer ${other.token}`;
          }
          tries--;
          continue;
        }
        if (next && "refuse" in next && (admission || (next.refuse.supply && !poolOnly) || ((next.refuse.wallet || next.refuse.supply) && !platformKey()))) {
          await reply.body?.cancel().catch(() => {});
          const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
          clearTimeout(idle);
          return fail(res, 503, busyMessage(next.refuse, freeCall, free), { "retry-after": retryAfterOf(busyAt(next.refuse.freeAt)), ...(free ? { [UNSENT]: "1" } : {}) }, "supply_busy");
        }
        // Another login has room: the 429 goes back as it came, and the
        // pool, told above, is not told of the same try again.
        pooled = null;
      }
      if (reply) {
        upstream = reply;
        break;
      }
      // No reply came (never connected, reset, timed out, or the caller left
      // while it waited): a failed call is free (owner rule; FOL-589, as the
      // egress proxy does). The caller was sent nothing, so nothing is had
      // for free by hanging up; a provider that went on to bill the platform
      // for a reply nobody received is the operator's cost, not the account's.
      // Closed at nothing, it says so (UNSENT), so a caller inside the door
      // (debate, review) gives back what it held; a close that did not land
      // may still be settled at its estimate, so it does not.
      const reason = providerTimedOut(abort.signal, threw) ? "provider_idle_timeout" : undefined;
      const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
      clearTimeout(idle);
      if (bedrockCall) return fail(res, 503, "The model is temporarily unavailable.", { "retry-after": "5" }, "unavailable");
      return fail(res, 502, "the model could not be reached. Try again in a moment", free ? { [UNSENT]: "1" } : {}, reason);
    }
    opsLog("warn", "gateway.upstream_retry", { requestId: requestIdOf(res), upstreamId: reply ? upstreamIdOf(reply.headers) : undefined, provider, status: reply ? reply.status : 0, ...(code ? { code } : {}), tenant: who.tenant, key: who.keyId });
    if (reply) {
      await reply.body?.cancel().catch(() => {});
      if (pooled) {
        // The pool hears of this try, and says which login the next goes on.
        const caller = { tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan };
        await pooled.pool.record(caller, { login: pooled.login, model: pooled.model, usage: null, status: reply.status, headers: limitHeaders(reply), ...loginAttribution() }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
        const next = await rotateLogin(pooled, caller);
        if ((!next || "refuse" in next) && (await fallBack(reply.status))) {
          tries--;
          continue;
        }
        // No login to go on: the pool's own refusal, as on the first pick
        // (a used-up share is not mended by coming back in a moment).
        // Each way out here closes an extra-usage hold at nothing: the tries
        // so far were not billed (Codex review, 15 Nov 2026).
        if (!next) {
          const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
          clearTimeout(idle);
          return fail(res, 503, "this key's usage could not be read — try again in a moment", { "retry-after": "5", ...(free ? { [UNSENT]: "1" } : {}) });
        }
        if ("refuse" in next) {
          // A retry on a paid key must have a credit hold of its own.
          const onKey = poolOnly && next.refuse.supply === true;
          // No foldrun API key to go on: the logins are busy, said with when.
          const isBusy = !!admission || (next.refuse.supply === true && !poolOnly) || ((onKey || next.refuse.wallet === true) && !platformKey());
          const no: Refused | null = isBusy ? null : onKey || next.refuse.wallet ? await toWallet(next.refuse.message, onKey) : next.refuse;
          if (isBusy || no) {
            // UNSENT, and "nothing was charged", only once the hold's close
            // at nothing has landed: one that did not may still settle at
            // its estimate (Codex).
            const free = metered ? await metered.finish(0, false).then(() => true, (e) => (opsError("gateway.close_failed", e), false)) : true;
            clearTimeout(idle);
            if (isBusy) return fail(res, 503, busyMessage(next.refuse, freeCall, free), { "retry-after": retryAfterOf(busyAt(next.refuse.freeAt)), ...(free ? { [UNSENT]: "1" } : {}) }, "supply_busy");
            if (no?.status === 402 && (no.creditError || needsCredits(no.code))) return poolPaymentFail(no);
            return fail(res, no!.status, no!.message, no!.headers ?? {}, no!.code ?? "login_share", no!.detail);
          }
        } else if (admission) {
          pooled = { ...pooled, login: next.login };
          headers.authorization = `Bearer ${next.token}`;
        } else {
          meterPaid = { ...meterPaid, pooledCreditUsed: next.creditUsed };
          const no = next.extra ? await meterExtra(next.extra, "login-pool") : null;
          if (no) {
            clearTimeout(idle);
            if (no.creditError) return paymentFail(res, who.tenant, undefined, no, { [UNSENT]: "1" });
            return fail(res, no.status, no.message, no.headers ?? {}, no.code ?? "login_share", no.detail);
          }
          if (!next.extra && metered && !meteredOnLogin) {
            // Inside the share again (its window turned over while this
            // waited): the plan covers it — the hold closes at nothing and the
            // subscription's body goes (Codex review, 15 Nov 2026).
            await metered.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
            metered = null;
            admittedExtra = false;
            sendBody = routedBody;
            // Refresh the key limits for its tools along with the login.
            if (res instanceof CaptureResponse) res.meterWho = { who: loginTools(meterAs), provider };
          }
          pooled = { ...pooled, login: next.login };
          headers.authorization = `Bearer ${next.token}`;
        }
      }
    }
    // The wait ends early when the caller leaves; the listener goes with it.
    if (!abort.signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          abort.signal.removeEventListener("abort", done);
          resolve();
        };
        const t = setTimeout(done, wait);
        abort.signal.addEventListener("abort", done);
      });
    }
    if (isGone() || res.destroyed || abort.signal.aborted) {
      // Stopped while this waited: no try was billed. A caller still there
      // (the idle timer, not a hang-up) is answered, so its slot is freed.
      await metered?.finish(0, false).catch((e) => opsError("gateway.close_failed", e));
      clearTimeout(idle);
      if (isGone() || res.destroyed) return;
      return fail(res, 504, "no reply from the model provider");
    }
    quiet();
  }

  const upstreamId = upstreamIdOf(upstream.headers);
  observe(res).upstreamId = upstreamId;
  // A round of the tool loop is one of several calls under one request id.
  if (res instanceof CaptureResponse) opsLog("info", "gateway.upstream_round", { requestId: requestIdOf(res), upstreamId, provider, status: upstream.status, tenant: who.tenant });
  // The login that carried it hears what came back (its limits ride on
  // every reply), without holding the reply up.
  if (onLogin) void recordProviderLogin(provider, onLogin.id, upstream);
  if (upstream.ok && provider === "anthropic") metered?.servedBy(bedrockCall ? "bedrock" : onApi ? "api" : pooled || credential?.authorization ? "login" : "api");
  if (!upstream.ok) { /* nothing is charged */ }
  else if (onCredits) opts.paidBy?.("subscription credits");
  else if (admission && "routes" in admission && admission.routes) opts.paidBy?.(metered?.paidNotice ? `top-up credits: ${metered.paidNotice.why}` : "top-up credits");
  const settlement = metered && !upstream.ok
    ? await metered.finish(upstream.status, true).catch((e) => { opsError("gateway.close_failed", e); })
    : undefined;
  if (bedrockCall && !upstream.ok) {
    // Never pass AWS account IDs, ARNs or IAM errors to the caller.
    clearTimeout(idle);
    await upstream.body?.cancel().catch(() => {});
    const invalid = upstream.status === 400;
    const retry = upstream.status === 429 || upstream.status >= 500;
    opsLog("warn", "gateway.bedrock_refused", { status: upstream.status, model: admission?.model, tenant: who.tenant });
    return fail(res, invalid ? 400 : 503, invalid ? "This model can't take this request. It may be too long, or use something the model does not have. Shorten it, or pick another model." : "The model is temporarily unavailable.",
      { ...refusalHeaders(metered != null, settlement), ...(retry ? { "retry-after": "5" } : { "x-should-retry": "false" }) }, invalid ? "invalid_request" : "unavailable");
  }
  if (xlate) {
    try {
      await relayTranslated(res, upstream, xlate, metered, { provider, model: loggedModel, tenant: who.tenant, key: who.keyId, requestId: requestIdOf(res), upstreamId }, quiet, abort.signal);
    } finally {
      clearTimeout(idle);
    }
    return;
  }
  const out: Record<string, string> = answerHeaders(upstream.status, upstream.headers);
  if (metered?.paidFromCredits && upstream.ok) {
    out["foldrun-paid-from"] = "credits";
    // The operator's own notice stays; this one is on the next answer again.
    const n = metered.paidNotice;
    if (n && !res.hasHeader?.("x-foldrun-notice")) Object.assign(out, { "x-foldrun-notice": encodeURIComponent(n.text), "x-foldrun-notice-id": n.id });
  }
  // The model list: Anthropic's own, so it named models foldrun has no price
  // for, and a call to one was refused (claude-haiku-4-5, claude-sonnet-4-6
  // on dev, 25 Nov 2026). On foldrun's price list only, the list is what can
  // be called. A run on the operator's own unmetered credential is not
  // priced: its list stays whole (Codex). A login key's list stays whole too:
  // its calls go by the plan's share, and only past it (extra usage, the
  // wallet) by the price list — a list cannot know which a later call will
  // be, and hiding a model the plan covers is the worse mistake. "Can be
  // called" is admitCall's test on what the call would really be: the key's
  // model map and routeOf as a message takes them, then a price with nothing
  // missing (priceProblem), not just a row (Codex).
  if (listPriced && upstream.status === 200) {
    // Read whole to filter it, so read to a bound (Codex): a list is a few KB.
    const got = await readCapped(upstream, MODEL_LIST_MAX_BYTES);
    clearTimeout(idle);
    if (got === null) return fail(res, 502, "the model provider's model list was too large to read");
    const offered = offeredProviders();
    const listed = pricedModels(got, search, (id) => {
      if (extras.some((x) => x.id === id)) return true;
      const routed = listedRoute(id);
      if (!routed) return false;
      // A model mapped to a provider taken off the list is refused too (Codex).
      if (routed.provider !== "anthropic" && !offered.includes(routed.provider)) return false;
      if (hideFable && (FABLE_ID.test(id) || FABLE_ID.test(routed.model))) return false;
      // Read for a caller the platform's key serves: a borrowed price is the logins' alone.
      if (!meteredOnLogin && provisionalModel(routed.provider, routed.model)) return false;
      const price = listedPrice(routed.provider, routed.model);
      return price !== null && priceProblem(SUPPLY_PROVIDERS[routed.provider], price) === null;
    }, extras, describeClaude);
    if (typeof listed !== "string") return fail(res, 400, listed.error);
    const shown = listed;
    out["content-type"] = "application/json";
    res.writeHead(200, out);
    res.end(shown);
    return;
  }
  if ((hideFable || listActiveModels) && upstream.status === 200) {
    // Keep the upstream page when only adding metadata. For a merge or
    // Fable filter, page the combined rows after filtering, including any
    // model the key maps onto Fable.
    const got = await readCapped(upstream, MODEL_LIST_MAX_BYTES);
    clearTimeout(idle);
    if (opLogin) await loginPoolFn()?.operatorRecord?.({ login: opLogin, model: loggedModel, usage: null, status: upstream.status, headers: limitHeaders(upstream), keyId: who.keyId, tenant: who.tenant }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
    if (pooled) await pooled.pool.record({ tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan }, { login: pooled.login, model: pooled.model, usage: null, status: upstream.status, headers: limitHeaders(upstream), ...loginAttribution() }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
    if (got === null) return fail(res, 502, "the model provider's model list was too large to read");
    const listed = pricedModels(got, pageLocally ? search : null, (id) => extras.some((x) => x.id === id) || !hideFable || (!FABLE_ID.test(id) && !FABLE_ID.test(listedRoute(id)?.model ?? id)), extras, describeClaude);
    if (typeof listed !== "string") return fail(res, 400, listed.error);
    out["content-type"] = "application/json";
    res.writeHead(200, out);
    res.end(listed);
    return;
  }
  // The call's own row (6 Dec 2026): a client reads what it was charged, as the platform metered it, from
  // GET /v1/organization/usage/calls?ids=… once the reply has ended. A random id, of this caller's call only.
  if (metered) out["foldrun-call-id"] = metered.id;
  // Asked as a stream: an answer with no content type is taken as one too,
  // never handed to a caller that wanted JSON as raw frames.
  const upstreamType = upstream.headers.get("content-type") ?? "";
  const collect = wantsWholeMessage && upstream.ok && (upstreamType === "" || /text\/event-stream/i.test(upstreamType));
  // The format the reply is read as, the same for the client, the meter,
  // the trace and the pool: a collected stream is a stream, labelled or not.
  const replyType = collect && upstreamType === "" ? "text/event-stream" : upstream.headers.get("content-type");
  if (!collect && upstream.ok) res.writeHead(upstream.status, out);
  metered?.start(replyType);
  const tap = pathname === "/v1/messages" ? new ReplyTap(replyType, traceActive(who.tenant)) : null;
  if (tap) { const o = observe(res); o.tap = tap; o.provider = String(provider); o.model = String(loggedModel ?? ""); }
  // A pooled login's reply is read for its usage (a message only), and the
  // pool is told what came back — once, whatever happens to the stream.
  const ok = upstream.status >= 200 && upstream.status < 300;
  const reader = (pooled || opLogin) && ok && pathname === "/v1/messages" ? new UsageReader("anthropic", replyType) : null;
  // Read to its end; a cut one tells the pool what it used so far (FOL-589).
  let complete = false;
  // `status`: what the call came to, when the provider refused it inside a
  // 200 stream (a rate_limit_error is the login's 429, for its cooldown).
  const tell = async (status = upstream.status) => {
    const usage = reader?.billable(complete, () => sentMaxTokens(sendBody)) ?? null;
    // billable() also reads the speed from a buffered JSON reply.
    const speed: "fast" | "standard" = metered?.fastMode && reader?.fast !== false ? "fast" : "standard";
    // The operator's call on a pooled login (FOL-638): its tokens count on
    // that login's own windows; the call itself was metered above.
    // A 429 was already told to the pool in the loop: not twice.
    if (opLogin && !(upstream.status === 429 && triedOpLogins.has(opLogin))) {
      const pool = loginPoolFn();
      await pool?.operatorRecord?.({ login: opLogin, model: loggedModel, usage, speed, status, headers: limitHeaders(upstream), keyId: who.keyId, tenant: who.tenant }, new Date()).catch((e) => opsError("gateway.login_record_failed", e));
    }
    if (!pooled) return;
    const caller = { tenant: who.tenant, keyId: who.keyId, plan: who.grant.plan };
    const call = { login: pooled.login, model: pooled.model, usage, speed, status, headers: limitHeaders(upstream), ...loginAttribution(), streamed: /text\/event-stream/i.test(replyType ?? "") };
    const now = new Date();
    const batchAttempt = batchMeterAttempt.getStore();
    if (batchAttempt && !metered && call.usage) {
      const recorded = await recordBatchLogin(pooled.pool, batchAttempt, { who: caller, call, at: now.toISOString() }, opts.batch);
      if (recorded === false && opts.batch) opts.batch.loginRecordPending = true;
    } else {
      await pooled.pool.record(caller, call, now).catch((e) => opsError("gateway.login_record_failed", e));
    }
  };
  if (collect) {
    let json: string | undefined;
    // What the caller is told when the collection fails: nothing reached it,
    // so the call is settled as failed (free), while the provider's real
    // usage still counts on the login (tell). A caller that hung up
    // mid-collection is charged what it used, as a streaming caller would be.
    let failure: { status: number; message: string; extra: Record<string, string>; type?: string; provider: boolean; upstreamStatus?: number } | undefined;
    // Nothing reaches the caller until the whole message is in, so a long
    // reply is kept alive as every other JSON reply of the door is (FOL-719):
    // past JSON_COMMIT_MS it is answered 200 and fed whitespace, under
    // Cloudflare's 100 s quiet cut; a failure after that is Anthropic's
    // error object in the body. A caller inside the door (the advisor, a
    // batch) is never committed: it reads the real status.
    // Its first byte is due by the request's age (the provider's first
    // answer and any retries count), and a committed reply still carries
    // the call's own headers (foldrun-call-id, foldrun-paid-from).
    const commitMs = Number(process.env.FOLDRUN_GATEWAY_JSON_COMMIT_MS) || JSON_COMMIT_MS;
    const keep = jsonKeepAlive(res, {
      captured: res instanceof CaptureResponse,
      afterMs: Math.max(0, commitMs - (Date.now() - callStarted)),
      headers: Object.fromEntries(Object.entries(out).filter(([k]) => k.startsWith("foldrun-"))),
    });
    try {
      if (!upstream.body) throw new Error("empty provider stream");
      const message = await collectAnthropicMessage(upstream.body, (chunk) => {
        quiet();
        metered?.feed(chunk);
        reader?.feed(chunk);
        tap?.feed(chunk);
      });
      json = JSON.stringify(message);
      complete = true;
    } catch (err) {
      if (!isGone() && !res.destroyed) {
        if (err instanceof ProviderStreamError) {
          // The provider's own refusal, said as any refusal of its is, marked as
          // the provider's (PROVIDER_SAID) as a translated provider's is, so
          // a caller inside the door (the advisor) reads its overload as one.
          const reason = providerReason(err.status, err.type, "", err.message);
          const told = publicError({ status: err.status, type: err.type, message: err.message, reason, claude: provider === "anthropic" });
          logStreamError(reason, { provider, model: loggedModel, tenant: who.tenant, key: who.keyId, requestId: requestIdOf(res), upstreamId });
          failure = { status: told.status, message: told.message, type: told.type, provider: true, upstreamStatus: err.status,
            extra: { [PROVIDER_SAID]: reason, ...(told.noRetry ? { "x-should-retry": "false" } : {}) } };
        } else {
          const timeout = providerTimedOut(abort.signal, err);
          failure = { status: timeout ? 504 : 502, message: timeout ? "the model provider timed out" : "the model provider did not return a complete message", provider: false, extra: {} };
        }
      }
    } finally {
      clearTimeout(idle);
    }
    // A whole reply goes to the caller first; its charge and the login's
    // record follow, as on the relay below, never holding the answer back.
    if (json !== undefined) keep.reply(upstream.status, { ...out, "content-type": "application/json" }, json);
    else if (!failure) keep.stop();
    const settled = await metered?.finish(failure?.upstreamStatus ?? failure?.status ?? upstream.status, complete).catch((e) => (opsError("gateway.close_failed", e), undefined));
    if (failure && !res.destroyed) {
      // UNSENT only once the meter's close at nothing is written: an
      // unmetered call charged nothing; a close still retrying is left unsaid.
      if (!metered || (settled?.costUsd === 0 && settled.landed === true)) failure.extra[UNSENT] = "1";
      // The call's row stays findable (GET /v1/organization/usage/calls?ids=…),
      // above all when its close is still being retried.
      if (out["foldrun-call-id"]) failure.extra["foldrun-call-id"] = out["foldrun-call-id"];
      keep.stop();
      if (failure.provider) fail(res, failure.status, failure.message, failure.extra, undefined, undefined, { type: failure.type }, { verbatim: true });
      else fail(res, failure.status, failure.message, failure.extra);
    } else keep.stop();
    await tell(failure?.upstreamStatus ?? upstream.status);
    return;
  }
  if (!upstream.ok) {
    // A provider's refusal is read whole and written again as foldrun's
    // (FOL-506): the caller's own mistake in the provider's words, anything
    // about foldrun's account or load in foldrun's.
    const text = await readCapped(upstream, REFUSAL_MAX).catch((err) => {
      if (providerTimedOut(abort.signal, err)) noteEnd(res, "timeout");
      return null;
    }) ?? "";
    clearTimeout(idle);
    await metered?.finish(upstream.status, true).catch((e) => opsError("gateway.close_failed", e));
    logUpstreamRefusal(upstream.status, text, { provider, model: loggedModel, tenant: who.tenant, key: who.keyId, requestId: requestIdOf(res), upstreamId });
    if (!isGone() && !res.destroyed) {
      const said = upstreamError(text);
      const reason = upstreamReason(upstream.status, said.type, said.message);
      const told = publicError({ status: upstream.status, ...said, reason, claude: provider === "anthropic" });
      if (told.noRetry) out["x-should-retry"] = "false";
      delete out["content-type"];
      res.writeHead(told.status, { ...out, "content-type": "application/json", ...(res instanceof CaptureResponse ? { [PROVIDER_SAID]: reason } : {}) });
      const asItCame = provider === "anthropic" ? retiredCheckError(upstream.status, text) : null;
      res.end(JSON.stringify({ type: "error", error: asItCame ?? { type: told.type, message: told.message }, request_id: requestIdOf(res) }));
    }
    return void (await tell());
  }
  if (!upstream.body) {
    complete = true;
    await metered?.finish(upstream.status, true).catch((e) => opsError("gateway.close_failed", e));
    await tell();
    clearTimeout(idle);
    return void res.end();
  }
  const beat = (upstream.headers.get("content-type") ?? "").includes("text/event-stream") ? sseKeepAlive(res) : null;
  // An error the provider puts inside its stream is said in foldrun's words
  // too (FOL-506); every other event passes byte for byte.
  const events = beat ? errorEventFilter((e) => streamError(res, e, { provider, model: loggedModel, tenant: who.tenant, key: who.keyId, upstreamId })) : null;
  const send = async (bytes: Uint8Array) => {
    if (!bytes.length) return;
    if (!res.write(bytes)) await drained(res);
    beat?.wrote(bytes);
  };
  try {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      // Each chunk restarts the idle timer, a direct Anthropic call's too: its
      // attempt deadline bounds the wait for the reply to start, as the SDK's
      // own timeout does, never an answer still coming (it cut every one
      // still streaming at 10 minutes, charged as delivered).
      quiet();
      metered?.feed(chunk);
      reader?.feed(chunk);
      tap?.feed(chunk);
      await send(events ? events.feed(chunk) : chunk);
    }
    if (events) await send(events.end());
    complete = true;
  } catch (err) {
    // The caller left or the provider cut off: charged what it used so far
    // (Anthropic's stream), else at the estimate (FOL-589, in finish).
    if (!isGone() && !res.destroyed) noteEnd(res, providerTimedOut(abort.signal, err) ? "timeout" : "upstream_cut");
  } finally {
    beat?.stop();
    clearTimeout(idle);
    await metered?.finish(upstream.status, complete).catch((e) => opsError("gateway.close_failed", e));
    res.end();
    await tell();
  }
}

/** The output limit a message call was sent with (Infinity when it cannot
 *  be read): what a cut reply's guessed output is held under (FOL-589). */
function sentMaxTokens(body: Buffer | null): number {
  try {
    const m = (JSON.parse(body?.toString("utf8") ?? "") as { max_tokens?: unknown }).max_tokens;
    return typeof m === "number" && Number.isFinite(m) && m >= 0 ? m : Infinity;
  } catch {
    return Infinity;
  }
}

/** The most of a refusal's body that is read: Anthropic's error is a few
 *  hundred bytes. A longer one is answered by its status alone. */
const REFUSAL_MAX = 256 * 1024;

type RefusedCall = { provider: string; model: string | null; tenant: string; key: string; requestId?: string; upstreamId?: string };

/** `gateway.stream_error`: why a provider ended an answer it had begun, as
 *  one of our words — its own are not sent on, and not logged. */
function logStreamError(reason: UpstreamReason, who: RefusedCall): void {
  const key = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(who.key) ? who.key : undefined;
  opsLog("warn", "gateway.stream_error", { ...who, reason, key });
}

/** An error event as the caller is told it. */
function streamError(res: http.ServerResponse, e: { type: string | null; message: string | null }, who: Omit<RefusedCall, "requestId">): { type: string; message: string; request_id: string } {
  const status = providerErrorStatus(e.type);
  const reason = upstreamReason(status, e.type, e.message);
  const request_id = requestIdOf(res);
  logStreamError(reason, { ...who, requestId: request_id });
  const told: PublicError = publicError({ status, ...e, reason, claude: who.provider === "anthropic" });
  return { type: told.type, message: told.message, request_id };
}

/** The error types Anthropic's API answers with (its errors page), the only
 *  ones a log line names as they are: anything else — another provider's
 *  own word, a proxy's — is "other". */
const UPSTREAM_ERROR_TYPES = new Set(["invalid_request_error", "authentication_error", "billing_error", "permission_error", "not_found_error", "request_too_large", "rate_limit_error", "api_error", "overloaded_error", "timeout_error"]);

/** Why a provider refused a call, as one of OUR words (a closed set) — read
 *  from its error's type, status and message, and the message never leaves
 *  this function (FOL-121: an error's words may quote the account's own
 *  request: a tool's name, a field, a file). The patterns are Anthropic's
 *  wording as its API answers; anything not matched is "other", so a word
 *  here is only ever a claim the text supports. */
export const UPSTREAM_REASONS = ["prompt_too_long", "max_tokens", "cache_control", "bad_image", "bad_document", "tool_blocks", "thinking", "unknown_model", "system_prompt", "billing", "beta_header", "sampling", "unknown_field", "auth", "rate_limit", "overloaded", "not_claude_code", "other"] as const;
export type UpstreamReason = (typeof UPSTREAM_REASONS)[number];
/** A provider's refusal, its structured code first (OpenAI's context_length_exceeded, rate_limit_exceeded), then its
 *  type, status and words: a long or field-path message never hides the code (Codex r6). */
export function providerReason(status: number, type: string | null, code: string, message: string): UpstreamReason {
  // Case as the provider wrote it, either way. string_above_max_length is one field too long (a tool's name), not the
  // context: left to the words (Codex r7).
  const c = code.toLowerCase();
  if (status === 404 && (c === "model_not_found" || c === "unknown_model")) return "unknown_model";
  if (c === "context_length_exceeded") return "prompt_too_long";
  if (c === "rate_limit_exceeded" || c === "insufficient_quota") return "rate_limit";
  if (c === "server_overloaded" || c === "overloaded" || c === "engine_overloaded") return "overloaded";
  return upstreamReason(status, type, message);
}

const OUR_ACCOUNT_EMPTY = /insufficient balance or no resource package/i;
export function upstreamReason(status: number, type: string | null | undefined, message: string | null | undefined): UpstreamReason {
  const m = (typeof message === "string" ? message : "").slice(0, 4000);
  const t = typeof type === "string" ? type : "";
  // A subscription credential used outside Claude Code: its own words, whatever
  // status it came with.
  if (/only authori[sz]ed for use with Claude Code/i.test(m)) return "not_claude_code";
  // Z.ai's empty account is a 429 rate_limit_error, "[1113][Insufficient
  // balance or no resource package. Please recharge.]": foldrun's bill, which no retry pays.
  if (OUR_ACCOUNT_EMPTY.test(m)) return "billing";
  // The provider's own type and status come before any word in the message
  // (Codex review, 19 Nov 2026): a rate limit that names "image" is a rate
  // limit.
  if (t === "rate_limit_error" || status === 429) return "rate_limit";
  if (t === "overloaded_error" || status === 529) return "overloaded";
  if (t === "authentication_error" || t === "permission_error" || status === 401 || status === 403) return "auth";
  if (t === "billing_error" || status === 402) return "billing";
  // Then where in the request it points, when the message opens with a field
  // path ("tools.3.custom.name: …", "messages.1.content.0.image.source…"):
  // the path is the API's, and says more than any word after it, which may
  // quote the account's own names.
  const path = /^([a-z_]+(?:\.[A-Za-z0-9_]+)*)\s*:/.exec(m)?.[1] ?? "";
  if (path) {
    if (/^tools\b/.test(path) || /^tool_choice\b/.test(path)) return "tool_blocks";
    if (/^system\b/.test(path)) return "system_prompt";
    if (/^thinking\b/.test(path) || /\.(thinking|redacted_thinking)\b/.test(path)) return "thinking";
    if (/^max_tokens$/.test(path)) return "max_tokens";
    if (/^(temperature|top_p|top_k)$/.test(path)) return "sampling";
    if (/\.cache_control\b/.test(path)) return "cache_control";
    if (/\.image\b/.test(path)) return "bad_image";
    if (/\.document\b/.test(path)) return "bad_document";
    if (/\.(tool_use|tool_result|tool_use_id)\b/.test(path)) return "tool_blocks";
    if (path === "model" && t === "not_found_error") return "unknown_model";
  }
  if (/\b(?:unknown|no such) model\b/i.test(m)) return "unknown_model";
  // The context window: "prompt is too long: 215000 tokens >
  // 200000 maximum", "input length and `max_tokens` exceed context limit: …".
  // Other providers say it their way: "maximum context length is 8192 tokens", context_length_exceeded.
  if (/\bprompt is too long\b|exceed(s|ed)? (the )?context (limit|window)|maximum context length|context_length_exceeded|input is too long for the model/i.test(m)) return "prompt_too_long";
  // Extended thinking: "Expected `thinking` or `redacted_thinking`…",
  // "`max_tokens` must be greater than `thinking.budget_tokens`" — before
  // max_tokens, which some of them also name.
  if (/\bthinking\b|budget_tokens/i.test(m)) return "thinking";
  // "max_tokens: 128000 > 64000, which is the maximum allowed number of
  // output tokens for …".
  if (/\bmax_tokens\b/i.test(m)) return "max_tokens";
  // "A maximum of 4 blocks with cache_control may be provided. Found 5."
  if (/\bcache_control\b/i.test(m)) return "cache_control";
  // "`tool_use` ids were found without `tool_result` blocks immediately
  // after", "unexpected `tool_use_id` found in `tool_result` blocks" —
  // before image and document, which a quoted tool name might be.
  if (/\btool_use(_id)?\b|\btool_result\b/i.test(m)) return "tool_blocks";
  // "Unexpected value(s) `x` for the `anthropic-beta` header".
  if (/anthropic-beta|\bbeta (header|flag)/i.test(m)) return "beta_header";
  // "Could not process image", "image exceeds 5 MB maximum", "image
  // dimensions exceed max allowed size".
  if (/\bimage\b/i.test(m)) return "bad_image";
  // "The PDF specified was not valid.", "A maximum of 100 PDF pages may be
  // provided."
  if (/\bpdf\b|\bdocument\b/i.test(m)) return "bad_document";
  // "`temperature` and `top_p` cannot both be specified for this model".
  if (/\b(temperature|top_p|top_k)\b/i.test(m)) return "sampling";
  // "… model … not found / does not exist / deprecated / is not supported".
  if (/\bmodel\b.{0,80}\b(not found|does not exist|not available|not supported|deprecated|retired)\b/i.test(m)) return "unknown_model";
  // "foo: Extra inputs are not permitted".
  if (/extra inputs are not permitted|unknown (field|parameter)|unexpected (field|parameter)/i.test(m)) return "unknown_field";
  // "Your credit balance is too low to access the Anthropic API", "You have
  // reached your specified API usage limits" (both a 400).
  if (/credit balance|usage limits/i.test(m)) return "billing";
  if (/invalid x-api-key|oauth token/i.test(m)) return "auth";
  return "other";
}

/** The type and message of an error body in Anthropic's shape
 *  ({"type":"error","error":{"type","message"}}), or nulls. */
export function upstreamError(text: string): { type: string | null; message: string | null } {
  try {
    const j = JSON.parse(text) as { error?: { type?: unknown; message?: unknown } };
    const e = j && typeof j === "object" ? j.error : undefined;
    return { type: e && typeof e.type === "string" ? e.type : null, message: e && typeof e.message === "string" ? e.message : null };
  } catch {
    return { type: null, message: null };
  }
}

/** `gateway.upstream_refused`: the provider's status, its error type (when it
 *  is one of Anthropic's), and our word for why — never the message. */
function logUpstreamRefusal(status: number, body: string, who: RefusedCall, said?: UpstreamReason): void {
  const e = upstreamError(body);
  const kind = e.type && UPSTREAM_ERROR_TYPES.has(e.type) ? e.type : e.type ? "other" : undefined;
  // A run's call through the egress proxy has no key of its own (its `who`
  // says `runs:<tenant>`, which is not an id): left out, not counted dropped.
  const key = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(who.key) ? who.key : undefined;
  opsLog(status >= 500 ? "error" : "warn", "gateway.upstream_refused", { provider: who.provider, status, kind, reason: said ?? upstreamReason(status, e.type, e.message), model: who.model, tenant: who.tenant, key, requestId: who.requestId, upstreamId: who.upstreamId });
}

interface Translated {
  wire: "responses" | "chat" | "converse";
  body: Buffer;
  stream: boolean;
  /** Sent as a stream though the caller asked for a whole reply (a login
   *  that answers only streams, FOL-549): collected, then answered whole. */
  collect?: boolean;
  model: string;
  stops: unknown;
  extras: ToolCallExtras;
}

/** Gemini's thought signatures, kept between this account's calls (core's
 *  translator keeps them per step; the gateway serves separate calls). In
 *  Redis under the account, never across accounts: one key per tool call,
 *  each living 2 h on its own (Codex review: one shared hash renewed on every
 *  call never let old ones go). */
const EXTRAS_TTL_S = 2 * 3600;
const extrasKey = (tenant: string, id: string) => `gwx:{${tenant}}:${id}`;

/** Keep this turn's extras for the next one. Awaited BEFORE the reply's last
 *  events go out (Codex review): a client that answers a tool call at once
 *  must find them. */
export async function saveExtras(tenant: string, kept: ReturnType<ToolCallExtras["entries"]>): Promise<void> {
  if (!kept.length) return;
  const c = cache();
  if (c) {
    try {
      const m = c.multi();
      for (const [id, x] of kept) m.set(extrasKey(tenant, id), JSON.stringify(x), "EX", EXTRAS_TTL_S);
      await m.exec();
      return;
    } catch {
      // Redis did not answer: this pod's own memory, below
    }
  }
  // No Redis (a single-process install, or an outage): kept in this process,
  // bounded, so a Gemini tool loop still continues on this pod (Codex review).
  const until = Date.now() + EXTRAS_TTL_S * 1000;
  for (const [id, x] of kept) {
    localExtras.delete(extrasKey(tenant, id));
    localExtras.set(extrasKey(tenant, id), { x: JSON.stringify(x), until });
  }
  while (localExtras.size > LOCAL_EXTRAS_MAX) localExtras.delete(localExtras.keys().next().value as string);
}
const LOCAL_EXTRAS_MAX = 10_000;
const localExtras = new Map<string, { x: string; until: number }>();
async function loadExtras(tenant: string, ids: string[]): Promise<(string | null)[]> {
  const c = cache();
  if (c) {
    try {
      return await c.mget(...ids.map((id) => extrasKey(tenant, id)));
    } catch {
      // Redis did not answer: this pod's own memory
    }
  }
  const now = Date.now();
  return ids.map((id) => {
    const e = localExtras.get(extrasKey(tenant, id));
    return e && e.until > now ? e.x : null;
  });
}

/** What a login's refusal looks like: used up or rate limited (429), its
 *  credential no longer taken (401, 403). Another login or the key may serve. */
const LOGIN_REFUSED = new Set([401, 403, 429]);
/** What the platform's API key answers that another route may not: refused, limited, busy. */
const API_MOVES = new Set([401, 403, 429, 500, 502, 503, 504, 529]);
/** The platform's Anthropic account itself stopped (a 400, not the request's
 *  fault): its credit ran out, or the workspace's spend limit was reached. */
const API_ACCOUNT_STOPPED = /credit balance is too low|reached your specified API usage limits/i;
async function apiAccountStopped(reply: Response): Promise<boolean> {
  const text = await reply.clone().text().catch(() => "");
  return API_ACCOUNT_STOPPED.test(text.slice(0, 4096));
}

/** Did Anthropic refuse the LOGIN itself (its token revoked, its account
 *  disabled, suspended or banned), not this request? A 401 always is. A 403
 *  is only when its error says so: a 403 about the request (a model or beta
 *  the plan cannot use) would otherwise set every login aside in turn, and
 *  the pool would be empty for ten minutes from one request (review, 22 Dec
 *  2026). "OAuth authentication is currently not allowed for this organization"
 *  and "Request not allowed" are said of the login too. The body is read from a copy, so a passed-through reply is intact. */
async function loginRefusedOutright(reply: Response): Promise<boolean> {
  if (reply.status === 401) return true;
  if (reply.status !== 403) return false;
  const text = await reply.clone().text().catch(() => "");
  return /\b(revoked|disabled|suspended|banned|terminated|deactivated)\b|OAuth authentication is currently not (?:allowed|supported)|\bRequest not allowed\b/i.test(text);
}

/** The operator's subscription logins for other providers (FOL-549). */
let providerLoginsFn: () => ProviderLogins | null = () => billing().providerLogins?.() ?? null;
export function setGatewayProviderLoginsForTests(fn: (() => ProviderLogins | null) | null): void {
  providerLoginsFn = fn ?? (() => billing().providerLogins?.() ?? null);
}

/** A login for this provider's call, or null (none, or the pick failed: the
 *  key then goes, as it did before logins). Only an https address is taken. */
async function pickProviderLogin(provider: string, model: string, keyId: string): Promise<ProviderLogin | null> {
  const logins = providerLoginsFn();
  if (!logins) return null;
  try {
    const got = await logins.pick(provider, model, keyId, new Date());
    if (!got) return null;
    if (!supplySchemeOk(got.url)) {
      opsError("gateway.provider_login_url", new Error(`login ${got.id}: not an https address`));
      return null;
    }
    return got;
  } catch (err) {
    opsError("gateway.provider_login_pick_failed", err);
    return null;
  }
}

async function recordProviderLogin(provider: string, login: string, reply: Response): Promise<void> {
  const h: Record<string, string> = {};
  reply.headers.forEach((v, k) => {
    h[k.toLowerCase()] = v;
  });
  await providerLoginsFn()
    ?.record(provider, login, reply.status, h, new Date())
    .catch((e) => opsError("gateway.provider_login_record_failed", e));
}

const lowerKeys = (h: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

/** Whether waiting could help a call no login took: a login was asked
 *  (not a test run) and one that is not set aside serves the model. */
async function loginCouldServe(provider: string, model: string): Promise<boolean> {
  const logins = providerLoginsFn();
  if (!logins?.has(provider)) return false;
  try {
    return logins.serves ? await logins.serves(provider, model) : true;
  } catch {
    return false;
  }
}

/** A header the door's own refusal carries when nothing was sent (no
 *  key, no login), or nothing was charged (no reply came: FOL-589): a
 *  caller inside the door may free what it held. */
const UNSENT = "x-foldrun-unsent";

export function refusalHeaders(metered: boolean, settlement: { landed?: boolean; costUsd: number } | void): Record<string, string> {
  return !metered || (settlement?.landed && settlement.costUsd === 0) ? { [UNSENT]: "1" } : {};
}
/** On a translated provider's refusal: its reason (upstreamReason), so it is never mistaken for the door's own. */
const PROVIDER_SAID = "x-foldrun-provider-said";

/** The Responses request as a login's address takes it: asked as a stream
 *  where it answers only those, and always with `instructions` (a request
 *  with no system prompt has none, and such an address has refused that). */
export function forLogin(body: Buffer, stream: boolean): Buffer {
  const j = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
  return Buffer.from(JSON.stringify({ ...j, ...(stream ? { stream: true } : {}), instructions: typeof j.instructions === "string" ? j.instructions : "" }));
}

/** A Responses stream read whole: the response its last event carries, its
 *  output filled from the items the stream finished where that event left
 *  them out, or why there is none (FOL-549). `cut`: it only stopped. */
export function collectResponse(text: string): { response: Record<string, unknown> } | { error: string; cut: boolean } {
  // Kept by their place in the answer, not the order they finished in:
  // parallel tool calls finish out of order (Codex).
  const items: { at: number; seq: number; item: unknown }[] = [];
  let last: Record<string, unknown> | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.type === "response.output_item.done" && ev.item) items.push({ at: typeof ev.output_index === "number" ? ev.output_index : Number.MAX_SAFE_INTEGER, seq: items.length, item: ev.item });
    else if (ev.type === "response.completed" || ev.type === "response.incomplete") last = (ev.response as Record<string, unknown>) ?? null;
    else if (ev.type === "response.failed" || ev.type === "error") {
      const r = ev.response as { error?: { message?: string } } | undefined;
      const m = r?.error?.message ?? (ev as { message?: string }).message ?? (ev.error as { message?: string } | undefined)?.message;
      return { error: `the provider could not answer: ${m ?? "it failed"}`, cut: false };
    }
  }
  if (!last) return { error: "the provider's reply broke off before it ended — retry", cut: true };
  const out = Array.isArray(last.output) && last.output.length ? last.output : items.sort((a, b) => a.at - b.at || a.seq - b.seq).map((x) => x.item);
  return { response: { ...last, output: out } };
}

async function historyExtras(tenant: string, json: Record<string, unknown>, extras = new ToolCallExtras()) {
  const ids = new Set<string>();
  for (const m of Array.isArray(json.messages) ? json.messages : []) {
    for (const b of Array.isArray(m?.content) ? m.content : []) {
      const id = b?.type === "tool_use" ? b.id : b?.type === "server_tool_use" || b?.type === "mcp_tool_use" ? providerId(b.id) : null;
      if (typeof id === "string" && !extras.get(id)) ids.add(id);
    }
  }
  if (ids.size) {
    const keys = [...ids];
    const got = await loadExtras(tenant, keys);
    keys.forEach((id, i) => {
      if (got[i]) {
        try { extras.keep(id, JSON.parse(got[i]!)); } catch { /* Ignore an unreadable cache entry. */ }
      }
    });
  }
  return extras;
}

/** Claude Code's Anthropic request in the provider's format. */
async function translateRequest(tenant: string, provider: SupplyProviderName, body: Buffer, extras = new ToolCallExtras()): Promise<Translated> {
  const json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
  const preset = providerPreset(SUPPLY_PROVIDERS[provider].preset);
  const stream = json.stream === true;
  // Bedrock: Converse, always asked as a stream (one shape for the meter);
  // a caller that did not ask for one is answered whole (collect).
  if (SUPPLY_PROVIDERS[provider].format === "converse") {
    const model = String(json.model ?? "");
    const foundation = bedrockOffer(provider, model)?.foundationId ?? model;
    const converse = toConverse({ ...json, model: foundation });
    converse.model = model; // Admission and the response use the public name.
    return { wire: "converse", body: Buffer.from(JSON.stringify(converse)), stream, collect: !stream, model, stops: json.stop_sequences, extras };
  }
  const wire = SUPPLY_PROVIDERS[provider].format === "responses" ? "responses" : "chat";
  if (wire === "chat") await historyExtras(tenant, json, extras);
  const out =
    wire === "responses"
      ? toResponses(json, { reasoningEffort: preset?.reasoningEffort, stream })
      : toChatCompletions(json, { maxTokensParam: preset?.maxTokensParam, reasoningEffort: preset?.reasoningEffort, media: preset?.media, stream, extras });
  return { wire, body: Buffer.from(JSON.stringify(out)), stream, model: String(json.model ?? ""), stops: json.stop_sequences, extras };
}

/** The provider's reply in Anthropic's format: its error as Anthropic's
 *  error, a stream through core's stream translator, a whole reply through
 *  its converter. Metered on the provider's own bytes, before translation. */
async function relayTranslated(res: http.ServerResponse, upstream: Response, t: Translated, metered: MeteredCall | null, who: RefusedCall, quiet: () => void, signal: AbortSignal): Promise<void> {
  const { tenant } = who;
  // A reply that failed after it began: the provider's sentence, read for its reason and said as ours.
  const broken = (message: string) => {
    const reason = upstreamReason(400, null, message);
    logStreamError(reason, who);
    return brokenAnswerWords(message, reason);
  };
  const events = errorEventFilter((e) => ({ type: "api_error", message: broken(e.message ?? ""), request_id: requestIdOf(res) }));
  // A stream that names no content type (a subscription login's address
  // sends none) is still read as the stream that was asked for, or its usage
  // would go unread and the call stand at its estimate.
  const ct = upstream.headers.get("content-type");
  metered?.start(ct ?? (t.stream || t.collect ? "text/event-stream" : null));
  if (upstream.status < 200 || upstream.status >= 300) {
    const text = await upstream.text().catch((err) => {
      if (providerTimedOut(signal, err)) noteEnd(res, "timeout");
      return "";
    });
    let message = `the provider answered ${upstream.status}`;
    let saidType: string | null = null;
    let saidCode = "";
    try {
      const j = JSON.parse(text) as { error?: { message?: string; type?: unknown; code?: unknown } | string; message?: string };
      message = typeof j.error === "string" ? j.error : j.error?.message ?? j.message ?? message;
      if (j.error && typeof j.error === "object") {
        saidType = typeof j.error.type === "string" ? j.error.type : null;
        saidCode = typeof j.error.code === "string" ? j.error.code : "";
      }
    } catch {
      // not JSON: the status says it
    }
    // The provider refused: the meter closed this call at nothing (the
    // caller of the door sees it marked, so a second model's claim and
    // budget are freed: FOL-549, Codex).
    // Which failure the provider said it was (its structured code too, as OpenAI's context_length_exceeded): a
    // caller inside the door (the advisor) tells the provider's overload from the door's own refusal by it.
    const reason = providerReason(upstream.status, saidType, saidCode, message);
    const extra: Record<string, string> = { [UNSENT]: "1", [PROVIDER_SAID]: reason };
    const wait = retryAfterSeconds(upstream.headers.get("retry-after"));
    if (wait) extra["retry-after"] = wait;
    logUpstreamRefusal(upstream.status, text, who, reason);
    const told = publicError({ status: upstream.status, type: null, message, reason, claude: false });
    if (told.noRetry) extra["x-should-retry"] = "false";
    // May quote the caller's own request, so it is never rebranded.
    return fail(res, told.status, told.message, extra, undefined, undefined, undefined, { verbatim: true });
  }
  let complete = false;
  let beat: ReturnType<typeof sseKeepAlive> | null = null;
  try {
    if (!t.stream) {
      const chunks: Buffer[] = [];
      for await (const chunk of (upstream.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
        quiet();
        metered?.feed(chunk);
        chunks.push(Buffer.from(chunk));
      }
      complete = true;
      let parsed: Record<string, unknown>;
      if (t.wire === "converse") {
        // Bedrock's events, collected: a whole message (core converse.ts).
        const events: Record<string, unknown>[] = [];
        for (const raw of Buffer.concat(chunks).toString("utf8").split("\n")) {
          const line = raw.trim();
          if (!line.startsWith("data:")) continue;
          try {
            events.push(JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
          } catch {
            // not an event
          }
        }
        const got = fromConverseEvents(events, t.model);
        if ("error" in got) {
          if (got.cut) complete = false;
          return fail(res, 502, broken(got.error), {}, undefined, undefined, undefined, { verbatim: true });
        }
        if (got.message.stop_reason === "refusal") noteRefused(res, who);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...(metered ? { "foldrun-call-id": metered.id } : {}) });
        return void res.end(JSON.stringify(got.message));
      }
      if (t.collect) {
        const got = collectResponse(Buffer.concat(chunks).toString("utf8"));
        if ("error" in got) {
          if (got.cut) complete = false;
          return fail(res, 502, broken(got.error), {}, undefined, undefined, undefined, { verbatim: true });
        }
        parsed = got.response;
      } else parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      let msg: Record<string, unknown>;
      try {
        msg = t.wire === "responses" ? fromResponses(parsed, t.model) : fromChatCompletion(parsed, t.model, t.stops, t.extras);
      } catch (err) {
        // The provider did not finish the reply in a way Anthropic's format
        // can say (FOL-211): its own reason, as an error, never a 200. The
        // tokens it did produce are charged as for any reply.
        if (err instanceof UnfinishedReply) return fail(res, 502, broken(err.message), {}, undefined, undefined, undefined, { verbatim: true });
        throw err;
      }
      await saveExtras(tenant, t.extras.entries());
      if (msg.stop_reason === "refusal") noteRefused(res, who);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", ...(metered ? { "foldrun-call-id": metered.id } : {}) });
      res.end(JSON.stringify(msg));
    } else {
      // The call's own id, as on a reply in Anthropic's format (6 Dec 2026).
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...(metered ? { "foldrun-call-id": metered.id } : {}) });
      beat = sseKeepAlive(res);
      const machine = t.wire === "converse" ? new ConverseStreamTranslator(t.model) : t.wire === "responses" ? new ResponsesStreamTranslator(t.model) : new StreamTranslator(t.model, t.stops, t.extras);
      // A text that says these words has its quotes escaped.
      const refusedIn = (said: string) => { if (said.includes('"stop_reason":"refusal"')) noteRefused(res, who); };
      const decoder = new TextDecoder();
      let buffer = "";
      // Whether the provider said it was done — `[DONE]`, a finish reason,
      // or a Responses end event. A stream that only stopped was cut off:
      // finishStream would dress it as a finished answer (Codex review,
      // 21 Nov 2026).
      let ended = false;
      for await (const chunk of (upstream.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
        quiet();
        metered?.feed(chunk);
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") ended = true;
          if (!data || data === "[DONE]") continue;
          let ev: Record<string, unknown>;
          try {
            ev = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (upstreamEnded(t.wire, ev)) ended = true;
          for (const said of machine.feed(ev)) {
            refusedIn(said);
            const e = events.feed(Buffer.from(said));
            if (e.length && !res.write(e)) await drained(res);
            beat?.wrote(e);
          }
        }
      }
      if (!ended) {
        // Charged at the estimate, as any reply cut off on the way.
        res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: "the provider's reply broke off before it ended" }, request_id: requestIdOf(res) })}\n\n`);
        noteEnd(res, "upstream_cut");
        return void res.end();
      }
      complete = true;
      await saveExtras(tenant, t.extras.entries());
      for (const e of machine.finishStream()) {
        refusedIn(e);
        res.write(events.feed(Buffer.from(e)));
      }
      res.write(events.end());
      res.end();
    }
  } catch (err) {
    // The caller left or the provider cut off: charged at the estimate.
    if (providerTimedOut(signal, err)) noteEnd(res, "timeout");
    if (!res.headersSent) fail(res, 502, "the provider's reply could not be read");
    else {
      if (!res.destroyed) noteEnd(res, "upstream_cut");
      res.end();
    }
  } finally {
    beat?.stop();
    await metered?.finish(upstream.status, complete).catch((e) => opsError("gateway.close_failed", e));
  }
}

/** Whether one event of a provider's stream says the reply is over: a
 *  chat chunk with a finish reason, or a Responses end event (an `error`
 *  event too: the translator holds the provider's words and says them). */
export function upstreamEnded(wire: string, ev: Record<string, unknown>): boolean {
  if (wire === "converse") return converseEnded(ev);
  if (wire === "responses") return ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed" || ev.type === "error";
  const choices = ev.choices;
  return Array.isArray(choices) && choices.some((c) => !!c && typeof c === "object" && (c as { finish_reason?: unknown }).finish_reason != null);
}

/** The reply drained, or the caller went away (Codex review, 10 Nov 2026:
 *  a caller gone while the write was full emitted no drain, and the handler
 *  waited forever with its call open at its estimate). */
function drained(res: http.ServerResponse): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => {
      res.off("drain", ok);
      res.off("close", gone);
      res.off("error", gone);
      if (err) reject(err);
      else resolve();
    };
    const ok = () => done();
    const gone = () => done(new Error("the client went away"));
    if (res.destroyed || res.writableEnded) return done(new Error("the client went away"));
    res.on("drain", ok);
    res.on("close", gone);
    res.on("error", gone);
  });
}

/** What a reply says about the provider's limits: the headers a login pool
 *  reads (login-pool usedUpUntil). */
/** The refusal when every Claude login foldrun runs on is set aside
 *  (FOL-638): a plain "busy", nothing more (owner, 16 Dec 2026: "Claude is
 *  busy right now. Please try again thats it … they should not know"): no
 *  limit, no time, no side, no login, subscription or supply. When it comes
 *  back stays in Retry-After only. `_when` and `_free` are kept so callers
 *  need not change. */
export function supplyBusy(_when?: string | null, _free = true): string {
  return "Claude is busy right now. Please try again.";
}
/** Whether Anthropic's reply says the login is used up: any of the plan's
 *  own ("unified") limits, not its overage, rejected — the pool's own rule
 *  (login-pool.ts usedUpUntil), so the two never disagree. */
export function usedUpReply(reply: Response): boolean {
  let out = false;
  reply.headers.forEach((v, k) => {
    if (/^anthropic-ratelimit-unified-(.+-)?status$/i.test(k) && !/overage/i.test(k) && /rejected/i.test(v)) out = true;
  });
  return out;
}
/** Seconds until `freeAt` (at least 60, at most a day), for Retry-After. */
/** Past the plan's share, while every Claude login is
 *  busy: the limit, then that the wallet will pay once a login is free. */
export function walletBusy(_limit?: string, _when?: string | null): string {
  return supplyBusy();
}
/** What a wait says: past the share (and a call the
 *  wallet would pay), the limit and the wallet; else foldrun's own supply. */
function busyMessage(_r: { message: string; wallet?: boolean; supply?: boolean; freeAt?: number }, _freeCall: boolean, _free = true): string {
  return supplyBusy();
}
/** A pool refusal's `freeAt` (ms) as the ISO time retryAfterOf reads. */
function busyAt(freeAt: number | undefined): string | null {
  return typeof freeAt === "number" && Number.isFinite(freeAt) ? new Date(freeAt).toISOString() : null;
}
/** …and as supplyBusy says it (UTC): HH:MM today, else the date too, so a
 *  reset days away does not read as the next midnight (Codex). */
export function busyWhen(freeAt: number | undefined, now = Date.now()): string | null {
  const iso = busyAt(freeAt);
  if (!iso) return null;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? iso.slice(11, 16) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}
export function retryAfterOf(freeAt: string | null, now = Date.now()): string {
  const at = freeAt ? Date.parse(freeAt) : NaN;
  const s = Number.isFinite(at) ? Math.ceil((at - now) / 1000) : 300;
  return String(Math.min(86_400, Math.max(60, s)));
}

export function limitHeaders(reply: Response): Record<string, string> {
  const out: Record<string, string> = {};
  reply.headers.forEach((v, k) => {
    if (/^(anthropic-ratelimit-|retry-after)/i.test(k)) out[k.toLowerCase()] = v;
  });
  return out;
}

export interface RetryPolicy {
  retries: number;
  baseMs: number;
  maxWaitMs: number;
}

/** How a call the provider did not take is sent again:
 *  FOLDRUN_GATEWAY_RETRIES (more tries after the first, 2; 0 turns it off),
 *  FOLDRUN_GATEWAY_RETRY_BASE_MS (the first wait, 500, doubled each try) and
 *  FOLDRUN_GATEWAY_RETRY_MAX_WAIT_MS (the longest one wait, 5000). Small on
 *  purpose: Claude Code retries for minutes by itself, and a caller's open
 *  call holds one of its key's slots while it waits here. */
export function retryPolicy(env: NodeJS.ProcessEnv = process.env): RetryPolicy {
  const n = (v: string | undefined, d: number, min: number) => {
    const x = Number(v);
    return v !== undefined && v !== "" && Number.isInteger(x) && x >= min ? x : d;
  };
  return { retries: Math.min(n(env.FOLDRUN_GATEWAY_RETRIES, 2, 0), 5), baseMs: n(env.FOLDRUN_GATEWAY_RETRY_BASE_MS, 500, 1), maxWaitMs: n(env.FOLDRUN_GATEWAY_RETRY_MAX_WAIT_MS, 5000, 1) };
}

/** A connection that was never made: nothing reached the provider. A
 *  certificate fault is not here — waiting does not mend one. */
const NEVER_CONNECTED = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT)$/;
/** Replies that say "not now" and bill nothing. */
const BUSY = new Set([500, 502, 503, 504, 529]);

/**
 * How long to wait before sending a call again, or null when it is not
 * sent again. `status` is the provider's, null when the call threw (then
 * `code` is the socket's). A Retry-After the provider names is kept when it
 * is within the longest wait; a longer one goes back to the caller as it
 * came, because the caller can wait that long and this door should not.
 */
export function retryWaitMs(status: number | null, code: string, retryAfter: string | null, attempt: number, policy: RetryPolicy, random: () => number = Math.random): number | null {
  if (status === null) {
    if (!NEVER_CONNECTED.test(code)) return null;
  } else if (status !== 429 && !BUSY.has(status)) return null;
  if (retryAfter !== null && retryAfter.trim() !== "") {
    const s = Number(retryAfter);
    const ms = Number.isFinite(s) ? s * 1000 : Date.parse(retryAfter) - Date.now();
    if (!Number.isFinite(ms)) return null;
    return ms > policy.maxWaitMs ? null : Math.max(0, Math.round(ms));
  }
  const backoff = Math.min(policy.maxWaitMs, policy.baseMs * 2 ** attempt);
  return Math.round(backoff * (0.75 + random() * 0.5));
}

/** The per-key load limits: FOLDRUN_GATEWAY_RPM (requests a minute, 300)
 *  and FOLDRUN_GATEWAY_CONCURRENCY (calls open at once, 32). A Claude Code
 *  session sends a call every few seconds, more with subagents. */
export function limits(env: NodeJS.ProcessEnv = process.env): { rpm: number; concurrency: number } {
  const n = (v: string | undefined, d: number) => {
    const x = Number(v);
    return Number.isInteger(x) && x > 0 ? x : d;
  };
  return { rpm: n(env.FOLDRUN_GATEWAY_RPM, 300), concurrency: n(env.FOLDRUN_GATEWAY_CONCURRENCY, 32) };
}

/** How long a slot stands after its last beat: a process that died mid-call
 *  never releases its slots, so each is counted out this long after. The
 *  process holding one renews it every SLOT_BEAT_MS for as long as the call
 *  is open, however long that is. */
const SLOT_TTL_MS = 90_000;
const SLOT_BEAT_MS = 20_000;
/** How long the whole set stands. Longer than one slot: during a release, an older gateway's slots in the same set
 *  have no beat and count for up to 15 minutes. */
const SLOT_SET_TTL_MS = 16 * 60_000;
const localSlots = new Map<string, Set<string>>();

/**
 * What a batch's items may fill of a key's or customer's limit, counted apart from everything else it does: half, at
 * least one. The whole limit holds for them too. So the batch takes room that is free, whoever left it, and the other
 * half is never its own to fill.
 */
const batchShare = (limit: number): number => Math.max(1, Math.floor(limit / 2));

/** A batch item's open call: one of the batch's own places and one of the whole limit's, or neither. */
async function takeBatchSlot(key: string, limit: number): Promise<{ ok: boolean; release: () => Promise<void> }> {
  const own = await takeSlot(`batch:${key}`, batchShare(limit));
  if (!own.ok) return own;
  const all = await takeSlot(key, limit);
  if (!all.ok) await own.release();
  return { ok: all.ok, release: async () => void (await Promise.all([own.release(), all.release()])) };
}

/** Whether a batch item has room in a minute, its own half and the whole limit, counting nothing. */
async function batchMinuteLook(key: string, limit: number): Promise<RateVerdict> {
  const own = await rateLimitPeek(`batch:${key}`, batchShare(limit), 60);
  return own.allowed ? rateLimitPeek(key, limit, 60) : own;
}
/** Counts a batch item in both, or in neither when either is full. */
async function batchMinute(key: string, limit: number): Promise<RateVerdict> {
  const look = await batchMinuteLook(key, limit);
  if (!look.allowed) return look;
  const own = await rateLimit(`batch:${key}`, batchShare(limit), 60);
  const all = await rateLimit(key, limit, 60);
  return own.allowed ? all : own;
}

/**
 * One of a key's open-call slots, across every gateway pod: a Redis sorted
 * set of open call ids scored by when each expires, trimmed, counted and
 * added in one script, and renewed until it is released. Without Redis, a per-pod count (load control, not
 * money: an outage must not stop every coding agent).
 */
export async function takeSlot(keyId: string, limit: number, now = Date.now()): Promise<{ ok: boolean; release: () => Promise<void> }> {
  const id = crypto.randomBytes(8).toString("hex");
  const k = `gwc:{${keyId}}`;
  const c = cache();
  if (c) {
    try {
      const got = (await c.eval(
        "redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1]) if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4]) redis.call('PEXPIRE', KEYS[1], ARGV[5]) return 1",
        1,
        k,
        String(now),
        String(now + SLOT_TTL_MS),
        String(limit),
        id,
        String(SLOT_SET_TTL_MS),
      )) as number;
      let done = false;
      // Written whole, not only pushed on: one that lapsed while Redis was out of reach is counted again.
      const beat = got !== 1 ? undefined : setInterval(() => {
        void c.multi().zadd(k, Date.now() + SLOT_TTL_MS, id).pexpire(k, SLOT_SET_TTL_MS).exec().catch(() => {});
      }, SLOT_BEAT_MS);
      beat?.unref();
      return {
        ok: got === 1,
        release: async () => {
          if (done || got !== 1) return;
          done = true;
          clearInterval(beat);
          await c.zrem(k, id).catch(() => {});
        },
      };
    } catch {
      // Redis did not answer: the per-pod count below.
    }
  }
  const open = localSlots.get(keyId) ?? new Set<string>();
  if (open.size >= limit) return { ok: false, release: async () => {} };
  open.add(id);
  localSlots.set(keyId, open);
  let done = false;
  return {
    ok: true,
    release: async () => {
      if (done) return;
      done = true;
      open.delete(id);
      if (!open.size) localSlots.delete(keyId);
    },
  };
}

/** Claude Code names a tier in the model (claude-opus-…, claude-sonnet-…,
 *  claude-haiku-…). A key that maps that tier gets its mapped model
 *  instead; anything else is left as it came. */
export function mapModel(body: Buffer | null, models: GatewayGrant["models"]): Buffer | null {
  if (!body || !models) return body;
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
    json = parsed as Record<string, unknown>;
  } catch {
    return body;
  }
  const named = typeof json.model === "string" ? json.model.toLowerCase() : "";
  if (!named.startsWith("claude-")) return body;
  const tier = (["opus", "sonnet", "haiku"] as const).find((t) => named.includes(`-${t}`));
  const to = tier ? models[tier] : undefined;
  return to ? Buffer.from(JSON.stringify({ ...json, model: to })) : body;
}

/** The body with every hour-long cache point made five minutes. A metered
 *  call is priced at the price list's cache-write figure, which is the
 *  five-minute one, and an hour asked for is refused there as unpriced
 *  (model-gateway.ts paidExtra). Claude Code and Claude Desktop ask for the
 *  hour on every conversation, so a metered call from them (a key not on a
 *  login, extra usage, the platform's key past the pool) was refused with
 *  "a one-hour prompt cache … use your own key" (prod, 1 Dec 2026: a Pro
 *  subscriber on Claude Desktop with a key from the dashboard). The cache
 *  still works, it lives five minutes, and the call is charged what the
 *  provider charges for it. */
export function shortCache(body: Buffer | null): Buffer | null {
  return cacheTtl(body, "5m");
}

function cacheTtl(body: Buffer | null, ttl: "5m"): Buffer | null {
  if (!body) return body;
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
    json = parsed as Record<string, unknown>;
  } catch {
    return body;
  }
  let changed = false;
  const mark = (o: unknown) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return;
    const cc = (o as Record<string, unknown>).cache_control;
    if (!cc || typeof cc !== "object" || Array.isArray(cc)) return;
    const c = cc as Record<string, unknown>;
    if (c.type !== "ephemeral" || c.ttl === ttl) return;
    // Made five minutes: only an hour, the one other life there is; a ttl
    // that is neither is left for the price check to name.
    if (ttl === "5m" && c.ttl !== "1h") return;
    (o as Record<string, unknown>).cache_control = { ...c, ttl };
    changed = true;
  };
  const each = (list: unknown, also?: (o: Record<string, unknown>) => void) => {
    if (!Array.isArray(list)) return;
    for (const o of list) {
      mark(o);
      if (also && o && typeof o === "object") also(o as Record<string, unknown>);
    }
  };
  mark(json);
  each(json.tools);
  each(json.system);
  each(json.messages, (m) => each(m.content, (b) => b.type === "tool_result" && each(b.content)));
  return changed ? Buffer.from(JSON.stringify(json)) : body;
}

/** A Messages body that is a client's connection test, not a conversation:
 *  one short user turn, no tools, no system prompt of any size, and a reply
 *  capped at a few tokens. A chat asks for thousands of tokens; a test asks
 *  for one. Null for anything else, and for a body that does not read. */
export function connectionTestOf(body: Buffer | null): { model: string; stream: boolean; maxTokens: number } | null {
  if (!body) return null;
  let j: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    j = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const max = j.max_tokens;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > CONNECTION_TEST_MAX_TOKENS) return null;
  if (Array.isArray(j.tools) && j.tools.length) return null;
  const msgs = j.messages;
  if (!Array.isArray(msgs) || msgs.length !== 1) return null;
  const m = msgs[0] as Record<string, unknown> | null;
  if (!m || m.role !== "user") return null;
  const text = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? (m.content as Record<string, unknown>[]).map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "\u0000")).join("") : "\u0000";
  if (text.includes("\u0000") || text.length > 200) return null;
  const sys = j.system;
  const sysLen = typeof sys === "string" ? sys.length : Array.isArray(sys) ? JSON.stringify(sys).length : 0;
  if (sysLen > 2000) return null;
  return { model: modelName(j.model) ?? "claude", stream: j.stream === true, maxTokens: max };
}

/** The largest reply cap a connection test asks for. */
const CONNECTION_TEST_MAX_TOKENS = 16;

/** The shape of a refused call, for the log: never its words. */
function requestShape(body: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    // JSON, but not an object (`null`, a number): nothing more to say.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { bytes: body.length, json: true };
    const j = parsed as Record<string, unknown>;
    return {
      // A known model family, or "other" (logModel): a provider-prefixed
      // name (`anthropic/claude-…`) does not fit the field at all.
      model: logModel(typeof j.model === "string" ? j.model : null),
      maxTokens: typeof j.max_tokens === "number" ? j.max_tokens : null,
      messages: Array.isArray(j.messages) ? j.messages.length : null,
      tools: Array.isArray(j.tools) ? j.tools.length : 0,
      // The request's stream flag: `streaming`, a bool (`stream` is a word
      // field — stdout/stderr — and a bool there was dropped).
      streaming: j.stream === true,
      json: true,
      bytes: body.length,
    };
  } catch {
    return { bytes: body.length, json: false };
  }
}

/** A model name as it may go in a log: an identifier, or "other" — a
 *  caller can put anything in the field (Codex review). */
function modelName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  return /^[A-Za-z0-9][A-Za-z0-9._:@\/-]{0,79}$/.test(v) ? v : "other";
}

/** The clients a log line names, by their User-Agent's first product token
 *  (compared without case): Claude Desktop, Claude Code, Anthropic's SDKs,
 *  the common HTTP libraries and coding tools. Any other is "other" — the
 *  header is the caller's own text, and a product token can be an internal
 *  name (Codex review, 19 Nov 2026), so only a word on this list is logged. */
const KNOWN_CLIENTS = ["Claude", "claude-cli", "claude-code", "Anthropic", "anthropic-sdk-python", "anthropic-sdk-typescript", "curl", "Wget", "python-requests", "python-httpx", "aiohttp", "node", "node-fetch", "undici", "axios", "Go-http-client", "okhttp", "Java", "Mozilla", "OpenAI", "litellm", "Cursor", "Zed", "opencode", "aider", "Cline", "Roo-Code", "Kilo-Code", "Continue", "Dart", "PostmanRuntime", "insomnia", "HTTPie"];
const KNOWN_CLIENT = new Map(KNOWN_CLIENTS.map((c) => [c.toLowerCase(), c]));

/** The client's first product token (`Claude/1.3.0`), for a log, as two
 *  ids — the product (`Claude`, from KNOWN_CLIENTS, else "other") and its
 *  version number (`1.3.0`) — since `/` does not fit an id and the whole
 *  token was dropped (19 Nov 2026). The version is its digits and dots
 *  alone (`1.3.0-payroll` gives `1.3.0`). Never the rest of the header; no
 *  header at all is "none". */
export function clientOf(ua: string | string[] | undefined): { client: string; clientVersion?: string } {
  const v = (Array.isArray(ua) ? ua[0] : ua) ?? "";
  if (!v.trim()) return { client: "none" };
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]{0,39})(?:\/(\S{1,40}))?/.exec(v);
  const client = (m && KNOWN_CLIENT.get(m[1].toLowerCase())) || "other";
  // A known client's version only, and at most three numbers: an unknown
  // product's "version" is the caller's text as much as its name, and four
  // dotted numbers can be an address (Codex review, 19 Nov 2026).
  const version = client !== "other" && m?.[2] ? /^\d{1,6}(\.\d{1,6}){0,2}/.exec(m[2])?.[0] : undefined;
  return version ? { client, clientVersion: version } : { client };
}

/** The words a model name is made of across the families the gateway
 *  routes; with digits and short letter-digit tokens (`v4`, `k3`, `4o`,
 *  `30b`, `a3b`) they spell every real model name. */
const MODEL_WORDS = new Set(["claude", "gpt", "gemini", "deepseek", "kimi", "moonshot", "glm", "qwen", "minimax", "mimo", "opus", "sonnet", "haiku", "fable", "instant", "mini", "nano", "pro", "flash", "lite", "turbo", "preview", "latest", "chat", "coder", "reasoner", "instruct", "thinking", "max", "plus", "codex", "exp", "high", "low", "medium", "fast", "vl", "oss", "air", "ultra", "long", "small", "large", "base", "beta", "alpha", "rc", "omni", "vision", "audio", "realtime", "search", "embedding", "next", "experimental"]);

/** A model name as the log's `model` field holds it, or "other": the field
 *  is the caller's string, and a refused call's model was never checked
 *  against anything, so a free-form name (`anthropic/my-secret-project`,
 *  `claude-private-project` — Codex review, 19 Nov 2026) is not copied into
 *  the log. A name is kept when it is in the id shape, opens with a family
 *  the gateway routes, and every part between `-`, `.` and `_` is a known
 *  model word, a number, or a short letter-digit token. Null when no name
 *  was given. */
export function logModel(v: string | null | undefined): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const name = v.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) return "other";
  const parts = name.toLowerCase().split(/[-._]/);
  if (!/^(claude|gpt|o\d|gemini|deepseek|kimi|moonshot|glm|qwen\d*|minimax|mimo)$/.test(parts[0]!)) return "other";
  const fits = (p: string) => p === "" || MODEL_WORDS.has(p) || /^\d{1,8}$/.test(p) || /^[a-z]{1,2}\d{1,3}[a-z]?$/.test(p) || /^\d{1,3}[a-z]{1,2}$/.test(p) || /^qwen\d{0,2}$/.test(p);
  // At most three numbers (`claude-sonnet-4-5-20250929` has three): four can
  // spell an address (`claude-10.24.8.17`, Codex review).
  return parts.every(fits) && parts.filter((p) => /^\d+$/.test(p)).length <= 3 ? name : "other";
}

/** What a connection test is told: OK, and, should a short chat land here,
 *  where a plan works. */
export const CONNECTION_TEST_REPLY = "OK. On a foldrun plan, use Claude Code: the terminal, or the Code tab in Claude Desktop.";

/** A connection test's answer, in the shape the client asked for. */
function answerConnectionTest(res: http.ServerResponse, probe: { model: string; stream: boolean }): void {
  const id = `msg_foldrun_${Date.now().toString(36)}`;
  const usage = { input_tokens: 0, output_tokens: 1 };
  const reply = sayInBrand(CONNECTION_TEST_REPLY, brandOf(res));
  const message = { id, type: "message", role: "assistant", model: probe.model, content: [{ type: "text", text: reply }], stop_reason: "end_turn", stop_sequence: null, usage };
  if (!probe.stream) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return void res.end(JSON.stringify(message));
  }
  const ev = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  res.end(
    ev("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } }) +
      ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } }) +
      ev("content_block_stop", { type: "content_block_stop", index: 0 }) +
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }) +
      ev("message_stop", { type: "message_stop" }),
  );
}

/** What a plan key's call from any other client than Claude Code is told. */
export const NOT_CLAUDE_CODE =
  "this Claude Code key works in Claude Code only: the terminal (claude), or the Code tab in Claude Desktop. Claude Desktop's chat is not supported on it — open the Code tab. For any other tool, use a foldrun API key (`foldrun keys create`); its calls count against the same subscription.";

/** The line Claude Code opens every request's system prompt with when it is
 *  signed in to a Claude subscription. */
export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

/** Whether a request's User-Agent is Claude Code's (`claude-cli/2.1.3
 *  (external, cli)`; the Agent SDK and the desktop app's Code tab send the
 *  same client). */
export function fromClaudeCode(userAgent: string | string[] | undefined): boolean {
  const ua = Array.isArray(userAgent) ? userAgent[0] : userAgent;
  return typeof ua === "string" && /^claude-(cli|code)\//i.test(ua.trim());
}

/** Claude Code with a person at it: the terminal, the editor extension or
 *  the desktop app, by the entry point it names (`claude-cli/2.1.3
 *  (external, cli)`). An app on the Agent SDK, `claude -p`, a GitHub action
 *  and a scheduled workload name another: their answers may go to somebody
 *  else, so an entry point not known here is no person. */
export function fromPersonsClaudeCode(userAgent: string | string[] | undefined): boolean {
  const ua = Array.isArray(userAgent) ? userAgent[0] : userAgent;
  return fromClaudeCode(ua) && /^\S+ \([a-z]+, (cli|claude-vscode|claude-desktop)[,)]/i.test(ua!.trim()) && !/\bworkload\/|, cli,.*\bagent-sdk\//i.test(ua!);
}

/** A Messages body whose system prompt opens with Claude Code's identity
 *  line (17 Nov 2026). Anthropic answers a subscription login only to calls
 *  that open with it: proven on staging, where the same call got a bare 429
 *  without the line and 200 with it, on Haiku and on Sonnet. Signed in
 *  itself, Claude Code sends the line on every call; through the gateway it
 *  only ever sees a key, so its background calls (a session's title, a quick
 *  check) leave it out and were all refused — on prod every such call of a
 *  plan account came back 429 three times over. Only Claude Code's own
 *  requests get it (fromClaudeCode): the gateway restores what that client
 *  would have sent, it does not dress other traffic as Claude Code. A body
 *  that already carries the line in any block is returned as it came, so the
 *  cached prefix stays byte-stable; one that lacks it gets it where Claude
 *  Code puts it — after its billing-header block, else first. A body that is
 *  not a JSON object, or whose system prompt is not text, goes as it came. */
export function withClaudeCodeIdentity(body: Buffer | null): Buffer | null {
  if (!body) return body;
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
    json = parsed as Record<string, unknown>;
  } catch {
    return body;
  }
  const line = { type: "text", text: CLAUDE_CODE_IDENTITY };
  const system = json.system;
  let next: unknown[];
  if (system === undefined || system === null || system === "") next = [line];
  else if (typeof system === "string") {
    if (system.includes(CLAUDE_CODE_IDENTITY)) return body;
    next = [line, { type: "text", text: system }];
  } else if (Array.isArray(system)) {
    // A text block's words; any other block (an image, a document, a
    // malformed one) has none here, whatever fields it carries (Codex).
    const textOf = (b: unknown) => {
      const r = b && typeof b === "object" ? (b as Record<string, unknown>) : null;
      return r && r.type === "text" && typeof r.text === "string" ? r.text : "";
    };
    // Claude Code's main calls already carry the line, as their SECOND block:
    // the first is its billing header (`x-anthropic-billing-header: …`),
    // seen 17 Nov 2026 on claude-cli 2.1.326. Anywhere in the prompt counts.
    if (system.some((b) => textOf(b).trimStart().startsWith(CLAUDE_CODE_IDENTITY))) return body;
    // Where Claude Code puts it itself: after the billing header, else first.
    const at = textOf(system[0]).startsWith("x-anthropic-billing-header:") ? 1 : 0;
    next = [...system.slice(0, at), line, ...system.slice(at)];
  } else return body;
  return Buffer.from(JSON.stringify({ ...json, system: next }));
}

/** Providers the gateway serves: Anthropic-format ones as they are, OpenAI
 *  (Responses) and Gemini (Chat Completions) through core's translator
 *  (Part A2, 10 Nov 2026); Z.ai, Qwen, MiniMax and MiMo on their own
 *  Anthropic-format endpoints (10 Nov 2026). */
const SERVED = new Set<SupplyProviderName>(["anthropic", "deepseek", "moonshot", "openai", "gemini", "zai", "qwen", "minimax", "mimo", "bedrock"]);

type Route =
  | { provider: SupplyProviderName; path: string; body: Buffer | null; estimate?: number; estimatedModel?: string; fastMode?: true; /** The bare Claude family word the model was asked by. */ family?: string }
  | { error: string; status: number; code?: string };

/** Where a call goes: the provider, its path, and the body with the model
 *  name as that provider knows it. */
export const MODEL_LIST_MAX_BYTES = 2 * 1024 * 1024;

/** The caller's query for the whole list: its own settings kept (the SDK's
 *  `beta=true` — Codex), its paging replaced by one page of 1000. */
export function wholeListQuery(search: string): string {
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  q.delete("after_id");
  q.delete("before_id");
  q.set("limit", "1000");
  return `?${q.toString()}`;
}

/** A reply's body as text, or null past `max` bytes (the rest not read). */
export async function readCapped(r: Response, max: number): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of (r.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    n += chunk.byteLength;
    if (n > max) {
      await r.body?.cancel().catch(() => {});
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** An Anthropic model list, asked for whole (newest first), kept to the
 *  models `priced` says yes to, then paged as the caller asked — limit
 *  (default 20, 1–1000), after_id, before_id — as Anthropic pages it (Codex).
 *  A body that is not a list goes back as it came. Past 1000 models the
 *  provider's later pages are not read: Anthropic lists a few dozen. */
export const FABLE_ID = /fable/i;

/** The model a call naming `id` is sent as: the key's own model map, then
 *  the route (a tier name resolved), as the priced list reads it (Codex). */
function resolvedListModel(id: string, models: GatewayWho["grant"]["models"], leased?: Parameters<typeof routeOf>[3]): { provider: SupplyProviderName; model: string } | null {
  const routed = routeOf("POST", "/v1/messages", mapModel(Buffer.from(JSON.stringify({ model: id })), models), leased);
  if ("error" in routed || !routed.body) return null;
  const model = namedModel(routed.body);
  return model ? { provider: routed.provider, model } : null;
}

/** Subscription coverage affects visibility only on a key restricted to that subscription. */
export async function fableListing(tenant: string, planOnlyKey: boolean, subscriptionList: boolean) {
  if (!planOnlyKey && !subscriptionList) return "credits";
  const read = billing().fableIncluded;
  try {
    if (read ? await read(tenant) : !billing().livePlan) return "included";
  } catch {
    // Without a coverage answer, only offer a way to pay the key actually has.
  }
  return planOnlyKey ? "hidden" : "credits";
}

/** One model of foldrun's own catalogue in the list's shape (Anthropic's
 *  model object), named `provider/model` as a call names it. */
export interface ListedModel {
  covered?: boolean;
  type: "model";
  id: string;
  display_name: string;
  created_at: string;
  provider?: string;
  payer?: string;
  aliases?: string[];
}

/** Whether a model list asked for these lifecycles takes active models: no
 *  lifecycle asked, or `active` among them. */
export function activeListed(search: string): boolean {
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const asked = [...q.getAll("lifecycle"), ...q.getAll("lifecycle[]")].flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  return asked.length === 0 || asked.includes("active");
}

/** A catalogue row a call to it would be priced for, by the same test the
 *  provider's own rows pass: a price row with nothing missing. */
function callablePrice(m: ListedModel): boolean {
  const slash = m.id.indexOf("/");
  const p = m.id.slice(0, slash);
  if (slash <= 0 || !(p in SUPPLY_PROVIDERS)) return false;
  const sp = SUPPLY_PROVIDERS[p as SupplyProviderName];
  const price = listedPrice(p as SupplyProviderName, m.id.slice(slash + 1));
  return price !== null && priceProblem(sp, price) === null;
}

let catalogueModelsFn: (tenant: string) => Promise<ListedModel[]> = async (tenant) => apiCatalogueModels(tenant);
export function setGatewayCatalogueModelsForTests(fn: ((tenant: string) => Promise<ListedModel[]>) | null): void {
  catalogueModelsFn = fn ?? (async (tenant) => apiCatalogueModels(tenant));
}

/** `extra` goes after the provider's own rows, before paging, so a cursor
 *  walks both (owner, 16 Dec 2026: every model is listed). A row already in
 *  the provider's list is not added twice. A null search preserves the
 *  upstream page and only adds metadata. */
export function pricedModels(body: string, search: string | null, priced: (id: string) => boolean, extra: ListedModel[] = [], describeOwn?: (id: string) => object): string | { error: string } {
  let j: { data?: unknown; first_id?: unknown; last_id?: unknown };
  try {
    j = JSON.parse(body);
  } catch {
    return body;
  }
  if (!j || typeof j !== "object" || !Array.isArray(j.data)) return body;
  // An upstream page keeps its cursors and has_more when only adding metadata.
  if (search === null) {
    if (!describeOwn) return body;
    return JSON.stringify({ ...j, data: j.data.map((m) => m && typeof m.id === "string" ? { ...m, ...describeOwn(m.id) } : m) });
  }
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const raw = q.get("limit");
  // As Anthropic answers it: a limit that is not a whole number 1–1000 is the
  // caller's mistake, not a default (Codex).
  if (raw !== null && !(/^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 1000)) return { error: "limit: a whole number from 1 to 1000" };
  const limit = raw === null ? 20 : Number(raw);
  const after = q.get("after_id");
  const before = q.get("before_id");
  // The cursor is found in the provider's own order, then what is priced on
  // its side is paged: a cursor model that lost its price since the last
  // page still marks the place (Codex).
  const own = (j.data as { id?: unknown }[]).filter((m) => m && typeof m.id === "string") as { id: string }[];
  const rows = [
    ...own.map((m) => describeOwn ? { ...m, ...describeOwn(m.id) } : m),
    ...extra.filter((x) => !own.some((m) => m.id === x.id)),
  ];
  const keep = (xs: { id: string }[]) => xs.filter((m) => priced(m.id));
  let data: { id: string }[];
  let hasMore: boolean;
  if (before) {
    const at = rows.findIndex((m) => m.id === before);
    const side = keep(rows.slice(0, at < 0 ? 0 : at));
    data = side.slice(Math.max(0, side.length - limit));
    hasMore = side.length > limit;
  } else {
    const at = after ? rows.findIndex((m) => m.id === after) : -1;
    const side = keep(rows.slice(after ? (at < 0 ? rows.length : at + 1) : 0));
    data = side.slice(0, limit);
    hasMore = side.length > limit;
  }
  return JSON.stringify({ ...j, data, has_more: hasMore, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
}

export function routeOf(method: string, pathname: string, body: Buffer | null, leaseProvider?: SupplyProviderName): Route {
  // A run's call on a lease (foldrun's door): a GET has no model to say
  // whose it is, and a bare model id with no `provider/` is the lease
  // provider's own — a runtime strips the prefix for a subagent of the
  // same provider (Codex review, 23 Nov 2026).
  if (method === "GET") {
    if (leaseProvider && leaseProvider !== "anthropic") {
      const free = SUPPLY_PROVIDERS[leaseProvider].free?.find((f) => f.method === "GET");
      if (!free) return { error: `${leaseProvider} has no model list`, status: 404 };
      return { provider: leaseProvider, path: free.path, body: null };
    }
    return { provider: "anthropic", path: pathname, body: null };
  }
  let json: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse((body ?? Buffer.alloc(0)).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    json = parsed as Record<string, unknown>;
  } catch {
    return { error: "the request body is not a JSON object", status: 400 };
  }
  const named = typeof json.model === "string" ? json.model.trim() : "";
  if (!named) return { error: "the request names no model", status: 400 };
  const tier = codeTierModel(named);
  if (tier === "") return { error: `${named}: foldrun's tiers are fast, default and max`, status: 400 };
  const leaseNamed = leaseProvider && tier == null && !named.includes("/") ? `${leaseProvider}/${named}` : null;
  const r = providerOfModel(tier ?? leaseNamed ?? named);
  if (!r) return { code: "model_unavailable", error: `there is no model named ${named}. Write it as provider/model, for example anthropic/claude-opus-5-6`, status: 400 };
  if (!SERVED.has(r.provider)) return { code: "model_unavailable", error: `${r.provider}'s models are not offered here`, status: 400 };
  const resolved = resolveCatalogueFamily(r.provider, r.model);
  if (!resolved && r.provider !== "anthropic" && MODEL_FAMILY_PROVIDERS.get(r.model.toLowerCase()) === r.provider) {
    return { code: "model_unavailable", error: `there is no ${named} model available right now`, status: 400 };
  }
  const model = resolved ?? r.model;
  const sp = SUPPLY_PROVIDERS[r.provider];
  const { fast, refuse } = messageSpeed(r.provider, model, pathname === "/v1/messages" ? json.speed : undefined);
  if (refuse) return { error: refuse.message, status: refuse.status, code: refuse.code };
  if (fast) {
    const premium = premiumFields(json, true);
    if (premium) return { error: `foldrun's models: ${premium} is not offered on this key — send the request without it`, status: 400, code: "premium_not_offered" };
  }
  if (pathname === "/v1/messages/count_tokens") {
    if (r.provider === "anthropic") return { provider: "anthropic", path: pathname, body: rewrite(json, named, model, body) };
    // No count route there: about four bytes a token, marked as an estimate.
    return { provider: r.provider, path: pathname, body: null, estimate: Math.ceil((body?.byteLength ?? 0) / 4), estimatedModel: model };
  }
  const path = r.provider === "anthropic" ? pathname : sp.metered[0]!;
  return { provider: r.provider, path, body: rewrite(json, named, model, body), ...(fast ? { fastMode: true } : {}), ...(resolved && r.provider === "anthropic" ? { family: r.model } : {}) };
}

function rewrite(json: Record<string, unknown>, named: string, model: string, body: Buffer | null): Buffer | null {
  if (named === model) return body;
  return Buffer.from(JSON.stringify({ ...json, model }));
}

/** The beta a Claude login token is sent with: the Messages API takes such a
 *  token as a Bearer only under it. */
export const OAUTH_BETA = "oauth-2025-04-20";

/** The operator's Claude login token: FOLDRUN_GATEWAY_LOGIN_FILE (the
 *  mounted secret the refresher rewrites), read fresh every call; else
 *  CLAUDE_CODE_OAUTH_TOKEN. Null when neither holds one. */
export function loginToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = env.FOLDRUN_GATEWAY_LOGIN_FILE;
  if (file) {
    try {
      const v = fs.readFileSync(file, "utf8").trim();
      if (v) return v;
    } catch {
      // unreadable: the environment's, below
    }
  }
  return env.CLAUDE_CODE_OAUTH_TOKEN?.trim() || null;
}

/** The operator's Claude logins as a pool, where the install has one
 *  (billing().loginPool); null: the single login above. */
let loginPoolFn: () => LoginPool | null = () => billing().loginPool?.() ?? null;
export function setGatewayLoginPoolForTests(fn: (() => LoginPool | null) | null): void {
  loginPoolFn = fn ?? (() => billing().loginPool?.() ?? null);
}

/** How an account's call is served (model-choice.ts accountRoute). */
let accountRouteFn: typeof accountRoute = accountRoute;
/** The account's plan read now (model-choice.ts onSubscriptionNow). */
let subscribedNowFn: (tenant: string) => Promise<boolean> = onSubscriptionNow;
export function setGatewaySubscribedNowForTests(fn: ((tenant: string) => Promise<boolean>) | null): void {
  subscribedNowFn = fn ?? onSubscriptionNow;
}
export function setGatewayAccountRouteForTests(fn: typeof accountRoute | null): void {
  accountRouteFn = fn ?? accountRoute;
}

/** The operator's own model credential, read fresh on every call as the
 *  runner reads it (runner.ts platformModelEnv): ANTHROPIC_API_KEY, else the
 *  Claude login (FOLDRUN_GATEWAY_LOGIN_FILE, the same mounted secret the
 *  worker's FOLDRUN_MODEL_KEY_FILE names). */
export type OperatorCredential = { kind: "key" | "bearer" | "login"; value: string };
export function operatorCredential(env: NodeJS.ProcessEnv = process.env): OperatorCredential | null {
  // A credential for another endpoint (ANTHROPIC_BASE_URL elsewhere) is
  // never sent to Anthropic: none here, and the call goes as any other
  // (Codex review, 23 Nov 2026).
  if (!operatorEndpointOk(env)) return null;
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (key) return { kind: "key", value: key };
  const bearer = env.ANTHROPIC_AUTH_TOKEN?.trim();
  if (bearer) return { kind: "bearer", value: bearer };
  // The worker's name for the operator's login file (the egress pods carry
  // it under this name, so their login pool is not changed), then the
  // gateway's own login file and the environment's token.
  const file = env.FOLDRUN_MODEL_KEY_FILE;
  if (file) {
    try {
      const v = fs.readFileSync(file, "utf8").trim();
      if (v) return { kind: "login", value: v };
    } catch {
      // unreadable: the next
    }
  }
  const login = loginToken(env);
  return login ? { kind: "login", value: login } : null;
}
let operatorCredentialFn: () => OperatorCredential | null = () => operatorCredential();
/** True unless ANTHROPIC_BASE_URL names another endpoint: an operator
 *  credential is never sent anywhere but Anthropic (Codex, 23 Nov 2026). */
export function operatorEndpointOk(env: NodeJS.ProcessEnv = process.env): boolean {
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (!base) return true;
  try {
    return new URL(base).origin === "https://api.anthropic.com";
  } catch {
    return false;
  }
}
/** The operator's credential; with none on this proxy (the login file empty
 *  or being rotated) but a pool that picks for the operator, a placeholder
 *  login the pool's one chooser fills before anything is sent (FOL-776, Codex
 *  review 8 Dec 2026). Never past the endpoint check above. */
function operatorOrPool(): OperatorCredential | null {
  const own = operatorCredentialFn();
  if (own) return own;
  return operatorEndpointOk() && loginPoolFn()?.operatorPick ? { kind: "login", value: "" } : null;
}
/** Whether the gateway has an operator credential or an operator-capable pool. */
export function operatorSupplyReady(): boolean {
  return operatorOrPool() !== null;
}

export function setGatewayOperatorCredentialForTests(fn: (() => OperatorCredential | null) | null): void {
  operatorCredentialFn = fn ?? (() => operatorCredential());
}

/** The model a request body names, or null. */
function namedModel(body: Buffer | null): string | null {
  if (!body) return null;
  try {
    const m = (JSON.parse(body.toString("utf8")) as { model?: unknown }).model;
    return typeof m === "string" && m.trim() ? m.trim() : null;
  } catch {
    return null;
  }
}

/** Whether an account may use the operator's Claude login: the accounts the
 *  operator allows its own model credential (the console's grant, or
 *  FOLDRUN_PLATFORM_KEY_ACCOUNTS) — the same rule its desks' runs follow. */
let loginAllowedFn = (tenant: string) => platformKeyAllowedFor(tenant, edition() === "hosted");
export const loginAllowed = (tenant: string) => loginAllowedFn(tenant);
/** The same, and — where the install keeps a pool of logins — the accounts
 *  the subscription decision lets in (23 Nov 2026: one decision, the same
 *  entitlementOf every other door asks): an active Pro or Max subscription,
 *  or an account the operator charges nothing (the platform's own, an
 *  unlimited one). A legacy platform plan is not a subscription to the pool.
 *  What minting, every call and a run on the subscription ask. A billing
 *  state that cannot be read allows nobody more; with no pool (a
 *  self-hosted install) only the operator's own grant counts, so "no
 *  billing" never opens the operator's login to every account. */
export async function loginAllowedFor(tenant: string): Promise<boolean> {
  return (await loginStandingOf(tenant)) === "yes";
}
/** The same, with a billing read that failed said as that (Codex review,
 *  23 Nov 2026): a paying run told to subscribe during an outage is worse
 *  than a 503 it retries. */
export async function loginStandingOf(tenant: string): Promise<"yes" | "no" | "unreadable"> {
  if (loginAllowedFn(tenant)) return "yes";
  if (!loginPoolFn()) return "no";
  const e = await entitlementOf(tenant, { door: "model", renew: true });
  if (e.kind === "unreadable") {
    opsError("gateway.login_allowed_not_read", new Error(`the subscription of ${tenant} could not be read`));
    return "unreadable";
  }
  if (e.kind === "active") return e.source === "subscription" ? "yes" : "no";
  return e.kind === "exempt" && e.reason !== "self-hosted" ? "yes" : "no";
}
export const LOGIN_STANDING_UNREADABLE = "your plan and balance could not be read just now. Nothing was sent or charged; try again in a moment";
export function setGatewayLoginAllowedForTests(fn: ((tenant: string) => boolean) | null): void {
  loginAllowedFn = fn ?? ((tenant) => platformKeyAllowedFor(tenant, edition() === "hosted"));
}

let server: http.Server | null = null;
let announceTimer: ReturnType<typeof setInterval> | null = null;
const ANNOUNCE_MS = 60 * 60 * 1000;
let lastDbDownLog = 0;
let doorDraining = false;
const openSockets = new Set<import("node:net").Socket>();
/** How long a drain waits for nginx to retire its pooled connections before
 *  closing what is left: past nginx's upstream keepalive_timeout (60 s). */
const IDLE_RETIRE_MS = 70_000;

/** Start the door. Idempotent. A no-op unless FOLDRUN_GATEWAY_PORT is set or
 *  `force` — the egress role starts it only where infra exposes it. */
export function startGatewayDoor(listenPort = port()): Promise<{ port: number; close: (graceMs?: number) => Promise<boolean> }> {
  return new Promise((resolve, reject) => {
    if (server) {
      const a = server.address();
      return resolve({ port: typeof a === "object" && a ? a.port : listenPort, close: stopGatewayDoor });
    }
    const s = http.createServer((req, res) => {
      beginOf(req);
      keepBodyThroughEdge(req, res);
      // Draining: this response is the connection's last, said so, and the
      // CLIENT (nginx) retires the connection after it — no race (below).
      if (doorDraining) res.setHeader("connection", "close");
      // The brand this answer speaks (runbook step 0): its Host's. nginx
      // passes the Host on every route it sends here (api., llm., /gateway/).
      answerBrands.set(res, brandOfHost(req.headers.host));
      // The operator's notice for callers in Iran (FOL-402), on every answer
      // to one: set here so a refusal, a stream and a usage line all carry it.
      // A bad notice never stops a model call (Codex, FOL-402).
      try {
        for (const [k, v] of Object.entries(noticeHeaders(noticeFor(req.headers)))) res.setHeader(k, v);
      } catch {
        /* no notice on this answer */
      }
      withMoneyScope(() => handle(req, res)).catch((err) => {
        // The database not answering is an outage to wait out, said as one:
        // a 503 with Retry-After, which Claude Code retries, and nothing was
        // sent to the provider (admission comes first). Anything else is ours.
        if (databaseDown(err)) {
          // Once, then at most every 30 s: an outage under load is thousands
          // of these a second.
          if (Date.now() - lastDbDownLog > 30_000) {
            lastDbDownLog = Date.now();
            opsError("gateway.database_unavailable", err);
          }
          return fail(res, 503, "the call was not made and nothing was charged. Try again in a few seconds", { "retry-after": "5" });
        }
        opsError("gateway.door_failed", err);
        fail(res, 500, "something went wrong on our side. Try again in a moment");
      });
    });
    s.requestTimeout = 0; // a model call streams for minutes
    // Idle kept-alive connections stay open longer than nginx keeps them
    // (its upstream keepalive_timeout, 60 s), so nginx is always the side
    // that closes an idle one — never this server while nginx sends on it.
    s.keepAliveTimeout = 75_000;
    s.headersTimeout = 76_000;
    s.on("connection", (sock) => {
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
    });
    s.on("error", reject);
    s.listen(listenPort, "0.0.0.0", () => {
      server = s;
      // The logins this gateway holds, said now and every hour (the pool's
      // `announce`): the operator's capacity view counts them, and an idle
      // gateway must not make them all read as gone (FOL-173, Codex review).
      const announce = () => void loginPoolFn()?.announce?.(new Date()).catch((err) => opsError("gateway.login_announce_failed", err));
      announce();
      announceTimer = setInterval(announce, ANNOUNCE_MS);
      announceTimer.unref();
      const a = s.address();
      resolve({ port: typeof a === "object" && a ? a.port : listenPort, close: stopGatewayDoor });
    });
  });
}

/** Stop taking new calls, let the open ones finish — a coding agent's reply
 *  streams for minutes — and close what is still open at `graceMs` (Codex
 *  review, 10 Nov 2026: closing at once cut every call in flight on a
 *  deploy, each charged at its hold). The egress role's SIGTERM drains this
 *  and the proxy together. Resolves true when everything finished on its own. */
export function stopGatewayDoor(graceMs = 0): Promise<boolean> {
  return new Promise((resolve) => {
    const s = server;
    server = null;
    if (announceTimer) clearInterval(announceTimer);
    announceTimer = null;
    if (!s) return resolve(true);
    let forced = false;
    const timer = setTimeout(() => {
      forced = true;
      s.closeAllConnections?.();
    }, graceMs);
    const finish = () => {
      // Stop listening and close what is idle; open streams finish (graceMs).
      s.close(() => {
        clearTimeout(timer);
        doorDraining = false;
        resolve(!forced);
      });
      s.closeIdleConnections?.();
    };
    if (graceMs <= 0) return finish();
    // A drain (SIGTERM, 10 Nov 2026). Closing nginx's pooled keep-alive
    // connections the moment the drain began raced with nginx sending on
    // them: a few 502s each time a pod stopped (dev: 3, then 1, ~5 s after a
    // kill). Instead every response now says Connection: close, so nginx
    // retires each connection itself after its next response; the rest go
    // when nginx's own idle timeout closes them. Then, at most
    // IDLE_RETIRE_MS (or half the deadline) later, the server closes.
    doorDraining = true;
    const started = Date.now();
    const wait = setInterval(() => {
      // At most half the deadline, so a stream still open has the rest.
      if (openSockets.size === 0 || Date.now() - started >= Math.min(IDLE_RETIRE_MS, graceMs / 2)) {
        clearInterval(wait);
        finish();
      }
    }, 250);
  });
}
