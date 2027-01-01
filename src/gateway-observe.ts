// What one gateway model call looked like, as counts and closed words only
// (FOL-581). Never a tool's input, a URL, text or a result: those are the
// account's content and must not reach a log line or a metric.

import { flagCategory } from "./prompt-flags.ts";

const FAMILIES: Array<[string, RegExp]> = [
  ["browser", /(^|__)(tabs_context_mcp|tabs_create_mcp|navigate|computer|read_page|browser_batch|find|form_input|get_page_text|web_browse)$|chrome/i],
  ["bash", /^(bash|shell)$/i],
  ["read", /^(read|glob|grep|symbols)$/i],
  ["edit", /^(edit|write|multiedit|notebookedit)$/i],
  ["search", /^(web_search|search|websearch)$/i],
  ["fetch", /^(web_fetch|fetch|webfetch)$/i],
  ["agent", /^(task|agent)$/i],
];
export const TOOL_FAMILIES = ["browser", "bash", "read", "edit", "search", "fetch", "agent", "other"] as const;
export type ToolFamily = (typeof TOOL_FAMILIES)[number];
const STOPS = new Set(["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal"]);

export function toolFamily(name: unknown): ToolFamily {
  if (typeof name !== "string") return "other";
  for (const [f, re] of FAMILIES) if (re.test(name)) return f as ToolFamily;
  return "other";
}

export interface CallShape {
  toolsOffered: number;
  toolCalls: number;
  parallelCalls: number;
  repeatedCalls: number;
  toolErrors: number;
  families: Partial<Record<ToolFamily, number>>;
  errorFamilies: Partial<Record<ToolFamily, number>>;
  stopReason: string;
  /** The policy category of a refusal, as the provider names it (`stop_details.category`). */
  refusalCategory?: string;
  inputTokens: number;
  /** Input read from or written to the prompt cache: Anthropic's `input_tokens` leaves these out. */
  cachedInputTokens: number;
  outputTokens: number;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);

/** The door keeps a request as the bytes it read; a test or a caller may hand an object. */
function asObject(v: unknown): any {
  if (Buffer.isBuffer(v) || typeof v === "string") {
    try { const o = JSON.parse(Buffer.isBuffer(v) ? v.toString("utf8") : v); return o && typeof o === "object" ? o : {}; } catch { return {}; }
  }
  return v && typeof v === "object" ? v : {};
}

/** `reply` is the model's JSON reply (a stream is folded into one by the caller). */
export function callShape(request: unknown, reply: unknown): CallShape {
  const rq = asObject(request), rp = asObject(reply);
  const names = new Map<string, ToolFamily>(); // tool_use id -> family
  for (const m of arr(rq.messages)) for (const b of arr(m?.content)) if (b?.type === "tool_use" && typeof b.id === "string") names.set(b.id, toolFamily(b.name));
  const families: CallShape["families"] = {}, errorFamilies: CallShape["errorFamilies"] = {};
  let toolErrors = 0;
  const lastUser = arr(rq.messages).filter((m) => m?.role === "user").pop();
  for (const b of arr(lastUser?.content)) {
    if (b?.type === "tool_result" && b.is_error === true) {
      toolErrors++;
      const f = names.get(b.tool_use_id) ?? "other";
      errorFamilies[f] = (errorFamilies[f] ?? 0) + 1;
    }
  }
  const seen = new Map<string, number>();
  let calls = 0;
  for (const b of arr(rp.content)) {
    if (b?.type !== "tool_use") continue;
    calls++;
    const f = toolFamily(b.name);
    families[f] = (families[f] ?? 0) + 1;
    const key = typeof b.name === "string" ? b.name : "";
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  let repeated = 0;
  for (const n of seen.values()) if (n > 1) repeated += n - 1;
  const stop = typeof rp.stop_reason === "string" && STOPS.has(rp.stop_reason) ? rp.stop_reason : "other";
  return {
    toolsOffered: arr(rq.tools).length, toolCalls: calls, parallelCalls: calls, repeatedCalls: repeated, toolErrors,
    families, errorFamilies, stopReason: stop, ...(stop === "refusal" ? { refusalCategory: flagCategory(rp.stop_details?.category) } : {}), inputTokens: num(rp.usage?.input_tokens), outputTokens: num(rp.usage?.output_tokens),
    cachedInputTokens: num(rp.usage?.cache_creation_input_tokens) + num(rp.usage?.cache_read_input_tokens),
  };
}

// ---- metrics: bounded in memory, closed label sets, no tenant label -------

// The client is the door's own closed list (clientOf), so only its shape is checked here.
const PROVIDERS = new Set(["anthropic", "openai", "bedrock", "vertex", "google"]);
const BUCKETS = [250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 120000];
const calls = new Map<string, number>();
const toolCalls = new Map<string, number>();
const toolErrors = new Map<string, number>();
const tokens = { input: 0, output: 0 };
let parallel = 0;
const hist = new Array(BUCKETS.length + 1).fill(0);
let histSum = 0, histCount = 0;
const MAX_SERIES = 500;

const word = (v: string, ok?: Set<string>) => (ok ? (ok.has(v) ? v : "other") : /^[a-z0-9._-]{1,48}$/i.test(v) ? v : "other");
const bump = (m: Map<string, number>, k: string, by = 1) => {
  if (!m.has(k) && m.size >= MAX_SERIES) k = "overflow";
  m.set(k, (m.get(k) ?? 0) + by);
};

export function recordGatewayCall(o: { provider: string; model: string; client: string; status: number; ms: number; shape?: CallShape | null }): void {
  const status = o.status >= 500 ? "5xx" : o.status >= 400 ? String(o.status === 429 || o.status === 401 || o.status === 402 || o.status === 403 ? o.status : "4xx") : "2xx";
  bump(calls, `${word(o.provider, PROVIDERS)}|${word(o.model)}|${word(o.client)}|${status}`);
  histCount++; histSum += Math.max(0, o.ms);
  hist[BUCKETS.findIndex((b) => o.ms <= b) === -1 ? BUCKETS.length : BUCKETS.findIndex((b) => o.ms <= b)]++;
  const s = o.shape; if (!s) return;
  tokens.input += s.inputTokens; tokens.output += s.outputTokens;
  if (s.parallelCalls > 1) parallel++;
  for (const [f, n] of Object.entries(s.families)) bump(toolCalls, f, n ?? 0);
  for (const [f, n] of Object.entries(s.errorFamilies)) bump(toolErrors, f, n ?? 0);
}

export function gatewayMetricsText(): string[] {
  const out: string[] = [];
  const lab = (k: string) => { const [p, m, c, s] = k.split("|"); return `provider="${p}",model="${m}",client="${c}",status="${s}"`; };
  out.push("# TYPE foldrun_gateway_calls_total counter");
  for (const [k, v] of calls) out.push(`foldrun_gateway_calls_total{${lab(k)}} ${v}`);
  out.push("# TYPE foldrun_gateway_latency_ms histogram");
  let cum = 0;
  BUCKETS.forEach((b, i) => { cum += hist[i]; out.push(`foldrun_gateway_latency_ms_bucket{le="${b}"} ${cum}`); });
  out.push(`foldrun_gateway_latency_ms_bucket{le="+Inf"} ${histCount}`, `foldrun_gateway_latency_ms_sum ${histSum}`, `foldrun_gateway_latency_ms_count ${histCount}`);
  out.push("# TYPE foldrun_gateway_tokens_total counter", `foldrun_gateway_tokens_total{kind="input"} ${tokens.input}`, `foldrun_gateway_tokens_total{kind="output"} ${tokens.output}`);
  out.push("# TYPE foldrun_gateway_tool_calls_total counter");
  for (const [f, v] of toolCalls) out.push(`foldrun_gateway_tool_calls_total{family="${f}"} ${v}`);
  out.push("# TYPE foldrun_gateway_tool_errors_total counter");
  for (const [f, v] of toolErrors) out.push(`foldrun_gateway_tool_errors_total{family="${f}"} ${v}`);
  out.push("# TYPE foldrun_gateway_parallel_tool_calls_total counter", `foldrun_gateway_parallel_tool_calls_total ${parallel}`);
  return out;
}

// ---- reading a reply as it passes, keeping counts only ---------------------

/** Folds an Anthropic reply (SSE or JSON) into the little callShape needs:
 *  tool_use names, stop_reason, usage. Bounded; the text is never kept. */
export class ReplyTap {
  private sse: boolean;
  private rest = "";
  private json = "";
  private blocks: Array<{ type: "tool_use"; name: string }> = [];
  private stop: string | undefined;
  private stopDetails: unknown;
  private usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  static readonly MAX = 4 * 1024 * 1024;
  private seen = 0;
  /** Tool inputs are kept only while the account's trace is on (gateway-trace.ts). */
  private capture: boolean;
  private inputs = new Map<number, { tool: string; json: string }>();
  constructor(contentType: string | null, capture = false) { this.sse = /text\/event-stream/i.test(contentType ?? ""); this.capture = capture; }
  /** What the model asked its tools to do, when the trace is on. */
  toolInputs(): Array<{ tool: string; input: string }> {
    if (!this.capture) return [];
    if (!this.sse) {
      let r: any; try { r = JSON.parse(this.json); } catch { return []; }
      return arr(r?.content).filter((b) => b?.type === "tool_use").map((b) => ({ tool: String(b.name ?? ""), input: JSON.stringify(b.input ?? {}) }));
    }
    return [...this.inputs.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => ({ tool: v.tool, input: v.json || "{}" }));
  }
  feed(chunk: Uint8Array): void {
    this.seen += chunk.byteLength;
    if (this.seen > ReplyTap.MAX && !this.sse) return;
    const s = Buffer.from(chunk).toString("utf8");
    if (!this.sse) { this.json += s; return; }
    this.rest += s;
    let i: number;
    while ((i = this.rest.indexOf("\n")) >= 0) {
      const line = this.rest.slice(0, i).trim();
      this.rest = this.rest.slice(i + 1);
      if (line.startsWith("data:")) this.event(line.slice(5).trim());
    }
    if (this.rest.length > 1_000_000) this.rest = "";
  }
  private event(data: string): void {
    if (data.length > 200_000 && !data.includes('"tool_use"') && !data.includes("stop_reason")) return;
    let e: any; try { e = JSON.parse(data); } catch { return; }
    if (e?.type === "message_start") { this.usage.input_tokens = num(e.message?.usage?.input_tokens); this.usage.output_tokens = num(e.message?.usage?.output_tokens); this.usage.cache_creation_input_tokens = num(e.message?.usage?.cache_creation_input_tokens); this.usage.cache_read_input_tokens = num(e.message?.usage?.cache_read_input_tokens); }
    else if (e?.type === "content_block_start" && e.content_block?.type === "tool_use") { this.blocks.push({ type: "tool_use", name: String(e.content_block.name ?? "") }); if (this.capture) this.inputs.set(num(e.index), { tool: String(e.content_block.name ?? ""), json: "" }); }
    else if (this.capture && e?.type === "content_block_delta" && e.delta?.type === "input_json_delta") { const t = this.inputs.get(num(e.index)); if (t && t.json.length < 8000) t.json += String(e.delta.partial_json ?? ""); }
    else if (e?.type === "message_delta") { if (e.delta?.stop_reason) this.stop = e.delta.stop_reason; if (e.delta?.stop_details) this.stopDetails = { category: e.delta.stop_details.category }; if (e.usage?.output_tokens !== undefined) this.usage.output_tokens = num(e.usage.output_tokens); }
  }
  result(): unknown {
    if (!this.sse) { try { return JSON.parse(this.json); } catch { return null; } }
    return { content: this.blocks, stop_reason: this.stop, stop_details: this.stopDetails, usage: this.usage };
  }
}

/** The request's body and the reply's tap, per response, until the call ends. */
export const observed = new WeakMap<object, { request?: unknown; tap?: ReplyTap; provider?: string; model?: string; upstreamId?: string; /** A translated reply (no tap) that was a refusal. */ refused?: true; /** What watchCall made of the reply. */ shape?: ReturnType<typeof callShape> | null }>();
export function observe(res: object): { request?: unknown; tap?: ReplyTap; provider?: string; model?: string; upstreamId?: string; /** A translated reply (no tap) that was a refusal. */ refused?: true; /** What watchCall made of the reply. */ shape?: ReturnType<typeof callShape> | null } {
  let o = observed.get(res); if (!o) { o = {}; observed.set(res, o); } return o;
}
