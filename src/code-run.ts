// Starting a code_run call (FOL-303): what POST /v1/code and the code_run
// server tool share, in the order the owner's decisions put it (1 Dec 2026):
//
//   1. an earlier call under the same Idempotency-Key: replayed (another
//      input under it is a 422; one still being admitted, a 409 to retry);
//   2. the account's switch (flag code-run, D10);
//   3. a size that can never fit this account: 400, before anything (D8);
//   4. a price set in the console (else not for sale), the start rate (429),
//      someone to charge when billing is on;
//   5. the CLAIM (state holding): the key and the queue's limits taken under
//      one lock, before any price is held, so two requests hold one price;
//   6. the hold: the size × the whole timeout at the compute prices in force,
//      under every rule a model call meets (holdCodeCall, D10); refused, the
//      claim is dropped;
//   7. activation (holding → queued, refused once stale or cancelled; the
//      hold is then released). From here the call is accepted: charged or
//      free by what the worker writes down (code-jobs.ts), never refused.

import { toolsMessage, toolRefusalCode } from "./wallet-only.ts";
import { opsError } from "../../foldrun-core/src/ops-log.ts";
import { rateLimit } from "./cache.ts";
import { activateCodeJob, cancelCodeJob, dropHeldCodeJob, codeTimeouts, waitCodeJob, codeHoldUsd, codeRates, codeSize, CODE_LIMITS, CodeRefusal, findCodeJob, codeFingerprint, newCodeJobId, queueCodeJob, getCodeJob, type CodeCall, type CodeSize, type CodeErrorCode, type CodeInput, type CodeJob, type CodeOptions } from "./code-jobs.ts";
import { CONTAINER_IDLE_S } from "./code-containers.ts";
import { codeNeverFits } from "./code-room.ts";
import { flagOn } from "./flags.ts";
import type { CallWho } from "./model-gateway.ts";
import type { SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";

export type HoldCode = (who: CallWho, provider: SupplyProviderName, usd: number, priceVersion?: number) => Promise<import("./model-gateway.ts").CodeHold>;

export type StartRefusal = { refused: true; creditError?: import("./billing.ts").CreditError; status: number; code: CodeErrorCode | "tool_refused" | "wallet_only_unfunded" | "top_up_required" | "idempotency_conflict"; message: string; retryAfter?: number };
export type Started = { job: CodeJob; replayed: boolean };

export interface StartArgs {
  tenant: string;
  keyId: string | null;
  customer: string | null;
  /** The caller's Idempotency-Key, already bound to its key and customer; null for a keyless call. */
  invocation: string | null;
  /** A bash command, or (in a container) a file op. */
  input: CodeCall;
  /** The container to run in (code_execution; code-containers.ts): the caller has checked it is this team's and live,
   *  and passes its size as options.size. Absent: a one-call code_run in a pod of its own. */
  containerId?: string | null;
  /** The container's stored size: its calls run and are charged on the size it was given, whatever the console's
   *  size classes say now. */
  containerSize?: CodeSize;
  options: CodeOptions;
  /** The options as the caller wrote them (omissions kept): the Idempotency-Key's fingerprint. */
  asked?: Partial<CodeOptions>;
  /** The server tool's turn: cut off while the call is admitted, it never starts. */
  signal?: AbortSignal;
  /** Who pays (toolPayerOf / the round's payer); null where nothing is metered. */
  payer: { who: CallWho; provider: SupplyProviderName } | null;
  hold: HoldCode;
  /** For the tests: the cluster check. */
  available?: () => string | null;
}

export async function startCodeCall(a: StartArgs): Promise<Started | StartRefusal> {
  // The claim's cancel-on-abort listener lives only while admitting; the caller watches an accepted job itself.
  const off: (() => void)[] = [];
  try {
    return await startInner(a, off);
  } finally {
    for (const f of off) f();
  }
}

async function startInner(a: StartArgs, off: (() => void)[]): Promise<Started | StartRefusal> {
  // A key's earlier call under this Idempotency-Key is found before anything is counted or held: replayed, never
  // refused as busy, never held twice. Another input under it is a 422.
  if (a.invocation) {
    const had = await findCodeJob(a.tenant, a.invocation);
    if (had) {
      if (had.fingerprint !== codeFingerprint(a.input, a.asked ?? a.options)) return { refused: true, status: 422, code: "idempotency_conflict", message: "this Idempotency-Key was used for another code call" };
      // Still being admitted (its price at the meter): not accepted yet, so no id to poll — ask again.
      if (had.state === "holding") return { refused: true, status: 409, code: "unavailable", message: "a code call under this Idempotency-Key is being admitted — ask again in a moment", retryAfter: 2 };
      return { job: had, replayed: true };
    }
  }
  if (!(await flagOn(a.tenant, "code-run").catch(() => false))) return { refused: true, status: 403, code: "not_enabled", message: "code_run is not on for this account" };
  // Where no worker can make code pods (code-pods.ts codePodsUnavailable, checked by the worker at boot), a queued job
  // fails free at its start deadline: the gateway cannot see the runner's setup, so it does not guess at it.
  const why = a.available?.() ?? null;
  if (why) return { refused: true, status: 503, code: "unavailable", message: "code_run is not offered on this platform" };
  const size = a.containerSize ?? codeSize(a.options.size);
  // The account's limits unreadable: refused before any hold (never a 202 the worker would then refuse).
  const never = await codeNeverFits(a.tenant, size).catch(() => "unreadable" as const);
  if (never === "unreadable") return { refused: true, status: 503, code: "unavailable", message: "this account's sandbox limits could not be read — try again in a moment", retryAfter: 5 };
  if (never) return { refused: true, status: 400, code: "too_large", message: `size ${size.name}: ${never}` };
  const rates = codeRates();
  if (rates === "unpriced") return { refused: true, status: 503, code: "unavailable", message: "code_run is not priced on this platform yet" };
  const rate = await rateLimit(`gwc:${a.tenant}`, CODE_LIMITS.startsPerMinute, 60).catch(() => ({ allowed: true, retryAfter: 0 }));
  if (!rate.allowed) return { refused: true, status: 429, code: "too_many_requests", message: `this account may start ${CODE_LIMITS.startsPerMinute} code calls a minute — wait a moment`, retryAfter: rate.retryAfter > 0 ? rate.retryAfter : 10 };
  // Billing on and nobody to charge: refused, never run free.
  if (rates && !a.payer) return { refused: true, status: 503, code: "unavailable", message: "code_run cannot be charged on this request" };
  // In a container the call may also be charged the idle seconds before it (at most CONTAINER_IDLE_S): held too.
  const usd = rates ? codeHoldUsd(a.options, size, rates, a.containerId ? CONTAINER_IDLE_S : 0) : 0;
  // The claim first (state holding): its Idempotency-Key and its place in the limits are taken before any price is
  // held, so two requests under one key hold one price, and the second replays the first (Codex review).
  const id = newCodeJobId();
  let claimed: CodeJob;
  try {
    claimed = await queueCodeJob({ id, tenant: a.tenant, keyId: a.keyId, customer: a.customer, invocation: a.invocation, input: a.input, options: a.options, ...(a.asked ? { asked: a.asked } : {}), size, rates, holdId: null, containerId: a.containerId ?? null });
  } catch (err) {
    if (err instanceof CodeRefusal && err.code === "duplicate" && a.invocation) {
      const had = await findCodeJob(a.tenant, a.invocation).catch(() => null);
      if (had && had.state !== "holding" && had.fingerprint === codeFingerprint(a.input, a.asked ?? a.options)) return { job: had, replayed: true };
      if (had && had.fingerprint !== codeFingerprint(a.input, a.asked ?? a.options)) return { refused: true, status: 422, code: "idempotency_conflict", message: "this Idempotency-Key was used for another code call" };
      return { refused: true, status: 409, code: "unavailable", message: "a code call under this Idempotency-Key is being made — ask again in a moment", retryAfter: 2 };
    }
    if (err instanceof CodeRefusal && err.code === "revoked") return { refused: true, status: 401, code: "not_enabled", message: err.message };
    if (err instanceof CodeRefusal) return { refused: true, status: 429, code: "too_many_requests", message: err.message, retryAfter: 5 };
    opsError("code_run.claim_failed", err, { tenant: a.tenant });
    // A claim whose COMMIT was lost is failed by the sweep, free: nothing was held for it.
    return { refused: true, status: 503, code: "unavailable", message: "the code call could not be queued — try again in a moment", retryAfter: 5 };
  }
  // The turn cut off from here on cancels the claim (activation refuses a cancelled one).
  const onAbort = () => void cancelCodeJob(claimed.id).catch(() => undefined);
  a.signal?.addEventListener("abort", onAbort, { once: true });
  off.push(() => a.signal?.removeEventListener("abort", onAbort));
  if (a.signal?.aborted) onAbort();
  const held = rates && a.payer ? await a.hold(a.payer.who, a.payer.provider, usd, rates.version).catch(() => ({ ok: false as const, message: "the meter did not answer", unanswered: true as const })) : { ok: true as const, holdId: null, release: async () => {} };
  if (!held.ok) {
    await dropHeldCodeJob(claimed.id).catch((e) => opsError("code_run.drop_failed", e, { tenant: a.tenant }));
    if ("unanswered" in held) return { refused: true, status: 503, code: "unavailable", message: "foldrun's tools: the meter did not answer — try again in a moment", retryAfter: 5 };
    const status = held.status && held.status >= 400 && held.status < 600 ? held.status : 402;
    return { refused: true, status, ...(held.creditError ? { creditError: held.creditError } : {}), code: toolRefusalCode(held.code) as StartRefusal["code"], message: toolsMessage(held.message), ...(status === 429 || status === 503 ? { retryAfter: 5 } : {}) };
  }
  try {
    const job = await activateCodeJob(claimed.id, held.holdId, "split" in held && held.split ? held.split : null);
    if (job) return { job, replayed: false };
    // Too late: the sweep failed the claim (free). Its hold is released here; nothing will run against it.
    await held.release().catch((e) => opsError("code_run.release_failed", e, { tenant: a.tenant }));
    return { refused: true, status: 503, code: "unavailable", message: "the code call took too long to admit — try again", retryAfter: 2 };
  } catch (err) {
    // Not known whether it was queued: a queued job settles its hold; a claim left holding is failed by the sweep, and
    // its hold — named by no job — is closed at zero once five minutes old. Never a job run free, never charged twice.
    opsError("code_run.activate_failed", err, { tenant: a.tenant });
    const now = await getCodeJob(claimed.id).catch(() => null);
    if (now && now.state !== "holding") return { job: now, replayed: false };
    return { refused: true, status: 503, code: "unavailable", message: "whether the code call was queued is not known — read GET /v1/code/" + claimed.id, retryAfter: 5 };
  }
}

/** The code_run server tool's call: small, the console's default timeout, no
 *  key (a model turn's calls are its own). Waits for the answer; a caller
 *  that leaves cancels only a call not yet begun. */
export async function runCodeTool(o: { tenant: string; keyId: string | null; input: CodeInput; payer: StartArgs["payer"]; signal?: AbortSignal; hold?: HoldCode }): Promise<{ result: import("./code-jobs.ts").CodeResult; via: string } | { error: CodeErrorCode } | import("./server-tools.ts").WalletRefusal> {
  const hold = o.hold ?? (await import("./model-gateway.ts")).holdCodeCall;
  const options: CodeOptions = { size: "small", timeout_s: codeTimeouts().defaultS };
  const got = await startCodeCall({ tenant: o.tenant, keyId: o.keyId, customer: o.payer?.who.customer ?? null, invocation: null, input: o.input, options, payer: o.payer, hold, ...(o.signal ? { signal: o.signal } : {}) });
  // Refused for want of top-ups (FOL-784): its own code and the meter's sentence, never "unavailable".
  if ("refused" in got && (got.creditError || got.code === "wallet_only_unfunded" || got.code === "top_up_required")) return { error: "wallet_only_unfunded", message: got.message, ...(got.creditError ? { creditError: got.creditError } : {}) };
  if ("refused" in got) return { error: got.code === "tool_refused" || got.code === "top_up_required" || got.code === "idempotency_conflict" ? "unavailable" : got.code };
  const onAbort = () => void cancelCodeJob(got.job.id).catch(() => undefined);
  o.signal?.addEventListener("abort", onAbort, { once: true });
  if (o.signal?.aborted) onAbort();
  try {
    const answer = await waitCodeJob(got.job.id, got.job.deadline + 15_000 - Date.now(), o.signal);
    if (answer.ok) return { result: answer.result, via: "foldrun-code" };
    return { error: answer.running ? "outcome_unknown" : answer.error };
  } finally {
    o.signal?.removeEventListener("abort", onAbort);
  }
}

/** Anthropic's code_execution call (bash or a file op) in a container the caller has checked is this team's and live
 *  (getCodeContainer; pass its stored `size`): run in the container's pod, one call at a time — a call while another runs waits in the queue
 *  (up to its start deadline). Charged its command's seconds and the idle seconds before it, at the container's size;
 *  held for its timeout plus CONTAINER_IDLE_S. */
export async function runExecTool(o: { tenant: string; keyId: string | null; call: CodeCall; containerId: string; size: CodeSize; payer: StartArgs["payer"]; signal?: AbortSignal; hold?: HoldCode }): Promise<{ result: import("./code-jobs.ts").CodeResult; via: string } | { error: CodeErrorCode } | import("./server-tools.ts").WalletRefusal> {
  const hold = o.hold ?? (await import("./model-gateway.ts")).holdCodeCall;
  const options: CodeOptions = { size: o.size.name, timeout_s: codeTimeouts().defaultS };
  const got = await startCodeCall({ tenant: o.tenant, keyId: o.keyId, customer: o.payer?.who.customer ?? null, invocation: null, input: o.call, containerId: o.containerId, containerSize: o.size, options, payer: o.payer, hold, ...(o.signal ? { signal: o.signal } : {}) });
  if ("refused" in got && got.code === "wallet_only_unfunded") return { error: "wallet_only_unfunded", message: got.message };
  if ("refused" in got) return { error: got.code === "tool_refused" || got.code === "top_up_required" || got.code === "idempotency_conflict" ? "unavailable" : got.code };
  const onAbort = () => void cancelCodeJob(got.job.id).catch(() => undefined);
  o.signal?.addEventListener("abort", onAbort, { once: true });
  if (o.signal?.aborted) onAbort();
  try {
    const answer = await waitCodeJob(got.job.id, got.job.deadline + 15_000 - Date.now(), o.signal);
    if (answer.ok) return { result: answer.result, via: "foldrun-code" };
    return { error: answer.running ? "outcome_unknown" : answer.error };
  } finally {
    o.signal?.removeEventListener("abort", onAbort);
  }
}
