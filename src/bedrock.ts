// Amazon Bedrock behind foldrun's door (owner, 10 Dec 2026).
//
// No key is ever stored for Bedrock: the gateway's pod runs under an IAM
// role (EKS Pod Identity, foldrun-infra terraform), whose short-lived
// credentials the pod's identity agent hands out at
// AWS_CONTAINER_CREDENTIALS_FULL_URI. Each call is signed with them (SigV4,
// service "bedrock") and sent to ConverseStream or native Claude Messages.
// The reply — AWS's binary
// event stream — is turned into server-sent events of Converse events
// (core converse.ts), which the meter (model-gateway.ts UsageReader) and the
// door's translator read like any other provider's stream.
//
// Without that identity (a laptop, a self-hosted install) Bedrock is simply
// not available: there is no static-key fallback, and the node's own role
// (the instance metadata service) is never asked.

import crypto from "node:crypto";
import fs from "node:fs";
import { REVIEW_BETA } from "./gateway-identity.ts";
import { EventStreamDecoder, converseEventOf, converseSseLine } from "../../foldrun-core/src/converse.ts";
import { SUPPLY_PROVIDERS } from "../../foldrun-core/src/model-supply.ts";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** When they stop working, ms since the epoch. */
  expiresAt: number;
}

const REGION = "us-east-2";
const SERVICE = "bedrock";
/** Credentials are fetched again this long before they expire. */
const REFRESH_EARLY_MS = 5 * 60_000;

type CredentialSource = () => Promise<AwsCredentials>;
let sourceForTests: CredentialSource | null | undefined;
let cached: AwsCredentials | null = null;
let inflight: Promise<AwsCredentials> | null = null;

/** The pod identity agent's address and its token, or null outside a pod
 *  that has one. Only a link-local or loopback agent is trusted. */
function podIdentity(): { url: string; tokenFile: string } | null {
  const url = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  const tokenFile = process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE;
  if (!url || !tokenFile) return null;
  try {
    const u = new URL(url);
    const local = u.hostname === "169.254.170.23" || u.hostname === "[fd00:ec2::23]" || u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (!local || (u.protocol !== "http:" && u.protocol !== "https:")) return null;
  } catch {
    return null;
  }
  return { url, tokenFile };
}

async function fromPodIdentity(): Promise<AwsCredentials> {
  const p = podIdentity();
  if (!p) throw new Error("no pod identity");
  const token = fs.readFileSync(p.tokenFile, "utf8").trim();
  const r = await fetch(p.url, { headers: { authorization: token }, signal: AbortSignal.timeout(5_000), redirect: "error" });
  if (!r.ok) throw new Error(`the pod identity agent answered ${r.status}`);
  const j = (await r.json()) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
  if (!j.AccessKeyId || !j.SecretAccessKey) throw new Error("the pod identity agent sent no credentials");
  const exp = j.Expiration ? Date.parse(j.Expiration) : NaN;
  return { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, ...(j.Token ? { sessionToken: j.Token } : {}), expiresAt: Number.isFinite(exp) ? exp : Date.now() + 15 * 60_000 };
}

/** Older manifests leave this unset and use tiers plus the door's identity. */
export function bedrockInvokeEnabled(): boolean {
  const capability = process.env.FOLDRUN_BEDROCK_INVOKE;
  return capability === undefined || capability === "enabled";
}

export function bedrockReady(): boolean {
  return bedrockInvokeEnabled() && (sourceForTests !== undefined ? sourceForTests !== null : podIdentity() !== null);
}

/** Fresh credentials, shared by the calls at once. */
export async function bedrockCredentials(now = Date.now()): Promise<AwsCredentials> {
  if (cached && cached.expiresAt - REFRESH_EARLY_MS > now) return cached;
  if (!inflight) {
    const src = sourceForTests ?? (sourceForTests === null ? null : fromPodIdentity);
    if (!src) throw new Error("Amazon Bedrock is not available on this platform");
    inflight = src()
      .then((c) => (cached = c))
      .finally(() => (inflight = null));
  }
  return inflight;
}

/** Tests: where credentials come from (null: none at all; undefined: the pod's). */
export function setBedrockCredentialsForTests(src: CredentialSource | null | undefined): void {
  sourceForTests = src;
  cached = null;
  inflight = null;
}

// ------------------------------------------------------------ SigV4

const sha256 = (data: string | Buffer) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => crypto.createHmac("sha256", key).update(data).digest();
/** RFC 3986: encodeURIComponent leaves !'()* alone, SigV4 does not. */
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The ConverseStream address for a model id, its path segment encoded.
 *  `base`: the provider's (tests: a local fake's). */
export function converseStreamUrl(model: string, base = `https://${SUPPLY_PROVIDERS.bedrock.host}`): string {
  return `${base}/model/${rfc3986(model)}/converse-stream`;
}

/**
 * The headers of one signed request (AWS Signature Version 4). The canonical
 * path encodes each segment of the request's (already encoded) path once
 * more, as every service but S3 requires.
 */
export function signBedrock(url: string, body: Buffer, creds: AwsCredentials, now = new Date(), method: "POST" | "GET" = "POST"): Record<string, string> {
  const u = new URL(url);
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(body);
  const headers: Record<string, string> = {
    accept: method === "GET" || u.pathname.endsWith("/invoke") ? "application/json" : "application/vnd.amazon.eventstream",
    "content-type": "application/json",
    host: u.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(creds.sessionToken ? { "x-amz-security-token": creds.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonicalPath = u.pathname.split("/").map((seg) => rfc3986(seg)).join("/");
  const query = [...u.searchParams].map(([k, v]) => rfc3986(k) + "=" + rfc3986(v)).sort().join("&");
  const canonical = [method, canonicalPath, query, names.map((n) => `${n}:${headers[n].trim()}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${REGION}/${SERVICE}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, day), REGION), SERVICE), "aws4_request");
  const signature = crypto.createHmac("sha256", key).update(toSign).digest("hex");
  const out: Record<string, string> = { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
  delete out.host; // fetch sets it, from the URL signed
  return out;
}

/**
 * A translated Converse request (core toConverse: `model` in the body) as
 * what is sent: the model moved to the address, the body without it.
 */
export function bedrockRequest(body: Buffer, base?: string, approvedTarget?: string): { url: string; body: Buffer; model: string } {
  const json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
  const model = approvedTarget ?? String(json.model ?? "");
  if (!/^[A-Za-z0-9][\w.:-]{0,199}$/.test(model)) throw new Error("not a Bedrock model id");
  delete json.model;
  return { url: converseStreamUrl(model, base), body: Buffer.from(JSON.stringify(json)), model };
}

/** The HTTP status an exception that opens a stream stands for. */
function exceptionStatus(type: string): number {
  if (/throttl|toomany/i.test(type)) return 429;
  if (/validation/i.test(type)) return 400;
  if (/accessdenied/i.test(type)) return 403;
  if (/unavailable|overload/i.test(type)) return 503;
  return 502;
}

/** Native Claude keeps the Messages wire format inside Bedrock chunk frames. */
export function claudeBedrockRequest(body: Buffer, model: string, targets: readonly string[], host: string, betas: readonly string[] = []) {
  const target = targets.find(id => /^(?:[a-z0-9-]+\.)?anthropic\.claude-[\w.:-]+$/.test(id) &&
    id.replace(/^(?:[a-z0-9-]+\.)?anthropic\./, "").replace(/-v\d+(?::\d+)?$/, "") === model);
  if (!target) return null;
  const json = JSON.parse(body.toString("utf8"));
  delete json.model;
  if (json.stream !== undefined && typeof json.stream !== "boolean") return "invalid-stream" as const;
  const operation = json.max_tokens === 0 && !json.stream ? "invoke" : "invoke-with-response-stream";
  delete json.stream;
  delete json.service_tier;
  // Neither an OAuth beta nor an arbitrary body field can opt into AWS features.
  delete json.anthropic_beta;
  const supported = betas.filter(b => b === "interleaved-thinking-2025-05-14" || b === "fine-grained-tool-streaming-2025-05-14" || REVIEW_BETA.test(b));
  if (supported.length) json.anthropic_beta = supported;
  json.anthropic_version = "bedrock-2023-05-31";
  return { url: `https://${host}/model/${rfc3986(target)}/${operation}`, model: target, body: Buffer.from(JSON.stringify(json)) };
}

function nativeEvent(ev: Record<string, unknown>) {
  if (ev.error) return { type: "error", error: ev.error };
  const chunk = ev.chunk as { bytes?: string };
  if (!chunk?.bytes) throw new Error("Missing Bedrock Messages chunk");
  return JSON.parse(Buffer.from(chunk.bytes, "base64").toString("utf8"));
}

/**
 * Bedrock's reply as one the door reads: a 2xx event stream becomes
 * server-sent events, one `data:` line per Converse or Claude event (an exception
 * frame as `{ error }`). An exception before any event (throttled, the
 * model unavailable) is answered as the HTTP refusal it is — nothing was
 * produced, so the meter charges nothing and the door may retry (Codex
 * review). Any other reply is passed as it came (Bedrock's errors are JSON
 * with a `message`).
 */
export async function fromEventStream(reply: Response, native = false, publicModel?: string): Promise<Response> {
  const ct = reply.headers.get("content-type") ?? "";
  if (reply.status < 200 || reply.status >= 300 || !/vnd\.amazon\.eventstream/i.test(ct) || !reply.body) return reply;
  const line = (ev: Record<string, unknown>) => {
    if (!native) return converseSseLine(ev);
    const message = nativeEvent(ev);
    if (publicModel && message.type === "message_start" && message.message) message.message.model = publicModel;
    if (message.type === "error") message.error = { type: "api_error", message: "The model stream was interrupted" };
    return `event: ${message.type}\ndata: ${JSON.stringify(message)}\n\n`;
  };
  const decoder = new EventStreamDecoder();
  const enc = new TextEncoder();
  const reader = reply.body.getReader();
  // The first events, read now: an exception first is a refusal.
  let first = "";
  try {
    while (!first) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const f of decoder.feed(value)) {
        const ev = converseEventOf(f);
        if (!ev) continue;
        if (!first && ev.error) {
          await reader.cancel().catch(() => {});
          const e = ev.error as { type?: string; message?: string };
          return new Response(JSON.stringify({ message: e.message ?? "the provider refused the call" }), { status: exceptionStatus(String(e.type ?? "")), headers: { "content-type": "application/json" } });
        }
        first += line(ev);
      }
    }
    // Ended before any event: nothing was produced, a failed call (Codex review).
    if (!first) return new Response(JSON.stringify({ message: "the provider's reply ended before it began — retry" }), { status: 502, headers: { "content-type": "application/json" } });
  } catch (err) {
    await reader.cancel().catch(() => {});
    return new Response(JSON.stringify({ message: err instanceof Error ? err.message : "the reply could not be read" }), { status: 502, headers: { "content-type": "application/json" } });
  }
  let sentFirst = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        if (first) {
          controller.enqueue(enc.encode(first));
          return;
        }
      }
      try {
        // Read until a whole event is out (a chunk may hold part of a frame
        // only), the reply ends, or it fails: a pull that enqueues nothing
        // is never asked again (Codex review).
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          let text = "";
          for (const f of decoder.feed(value)) {
            const ev = converseEventOf(f);
            if (ev) text += line(ev);
          }
          if (text) {
            controller.enqueue(enc.encode(text));
            return;
          }
        }
      } catch (err) {
        // A frame that cannot be trusted ends the stream as an error the
        // translator says (and the meter reads as no final usage).
        controller.enqueue(enc.encode(line({ error: { type: "streamError", message: err instanceof Error ? err.message : "the reply could not be read" } })));
        controller.close();
        await reader.cancel().catch(() => {});
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: reply.status, headers: { "content-type": "text/event-stream" } });
}

/** Only the two inventory endpoints. Tokens are opaque, including +, / and =. */
export async function bedrockPages(path: "foundation-models" | "inference-profiles", field: string) {
  const records: unknown[] = [];
  const seen = new Set<string>();
  const url = new URL(`https://bedrock.${REGION}.amazonaws.com/${path}`);
  for (;;) {
    const headers = signBedrock(url.href, Buffer.alloc(0), await bedrockCredentials(), new Date(), "GET");
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Bedrock ${path}: HTTP ${response.status}`);
    const page = await response.json();
    if (!Array.isArray(page?.[field])) throw new Error("Invalid Bedrock inventory response");
    records.push(...page[field]);
    const token = page.nextToken;
    if (token == null || token === "") return records;
    if (typeof token !== "string" || seen.has(token)) throw new Error("Invalid Bedrock page token");
    seen.add(token);
    url.searchParams.set("nextToken", token);
  }
}
