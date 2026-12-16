// FOL-508: what a Messages call may point at on the provider's side, and
// which query parameters go on with it.
//
// A call on pooled supply — foldrun's own provider accounts and logins (the
// platform's API key, the login pool, the install's login, the operator's
// credential) — runs in an organisation many accounts share. Anything in the
// body that names state kept in that organisation would reach another
// account's files, containers or messages:
//   - `container` (an id, or an object naming one),
//   - a file id in a content block (`source: { type: "file", file_id }` in a
//     document or image, a `container_upload` block), at any depth — a tool
//     result's own content, a document's content source,
//   - `mcp_servers` (servers the provider connects to for the call),
//   - `diagnostics.previous_message_id` (the cache-diagnosis beta compares the
//     call with an earlier message by its id).
// Each is refused with a 400 naming the field, on every supply path, before
// a hold, a tool or a send. A caller on its OWN provider key is in its own
// organisation and may use all of them: the gateway door never holds such a
// key (it cannot read one: gateway-door.ts, "Not where own keys are on"), and
// a run's own key goes out through the egress proxy's plain secret fill,
// which does not call this.
//
// The query string: only the parameters Anthropic's API documents for these
// routes go on (the SDK's `beta=true`; a model list's paging); anything else
// is dropped, never forwarded.

/** Who answers the call: foldrun's shared supply, or the caller's own key. */
export type Supply = "pooled" | "own";

/** The refusal's code (error.code), for a program and the ops log. */
export const PROVIDER_STATE_CODE = "provider_state_not_offered";

/** Block types whose `input` is the model's tool arguments: whatever they say,
 *  the provider does not resolve it, so a `file_id` there is only text. */
const TOOL_CALL_BLOCKS = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

/** The first reference in `json` (a Messages or count_tokens body) to state
 *  kept on the provider's side, as a field path (`messages.0.content.1.source.file_id`),
 *  or null. Always null for a caller's own key. */
export function providerStateRef(json: Record<string, unknown>, supply: Supply): string | null {
  if (supply === "own") return null;
  if (json.container !== undefined && json.container !== null) return "container";
  if (json.mcp_servers !== undefined && json.mcp_servers !== null) return "mcp_servers";
  // Server-held conversation state: `thread` either asks the provider to hold
  // this conversation or resumes one by its id; a fallback credit token
  // redeems credit from an earlier request of the same organisation.
  if (json.thread !== undefined && json.thread !== null) return "thread";
  if (json.fallback_credit_token !== undefined && json.fallback_credit_token !== null) return "fallback_credit_token";
  const diag = json.diagnostics;
  if (diag && typeof diag === "object" && !Array.isArray(diag)) {
    const prev = (diag as Record<string, unknown>).previous_message_id;
    if (prev !== undefined && prev !== null) return "diagnostics.previous_message_id";
  }
  return fileRefIn(json.system, "system") ?? fileRefIn(json.messages, "messages");
}

/** Keys whose name may appear in the reported path; any other key is shown as
 *  `*`, so what a caller chose to call a property never comes back in the
 *  error or the run record. */
const PATH_KEYS = new Set(["system", "messages", "content", "source", "input", "citations", "document", "image", "file_id", "tool_use_id"]);

interface Frame {
  list: unknown[] | null;
  obj: Record<string, unknown> | null;
  keys: string[];
  i: number;
  seg: string;
  /** The model's tool arguments are text to the provider, not references. */
  skipInput: boolean;
}

/** A file reference anywhere under `root`. Walked without recursion (a deeply
 *  nested body cannot overflow the stack) and one sibling at a time, so what it
 *  holds grows with the nesting, never with how many siblings a level has. */
function fileRefIn(root: unknown, rootPath: string): string | null {
  const frames: Frame[] = [];
  const pathTo = (seg: string): string => rootPath + frames.map((f) => (f.seg ? `.${f.seg}` : "")).join("") + (seg ? `.${seg}` : "");
  const see = (node: unknown, seg: string, key: string | null): string | null => {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      frames.push({ list: node, obj: null, keys: [], i: 0, seg, skipInput: false });
      return null;
    }
    const o = node as Record<string, unknown>;
    if (o.type === "container_upload") return `${pathTo(seg)} (a container_upload block)`;
    // `file_id: null` is what a citation of an inline document carries.
    if (o.file_id !== undefined && o.file_id !== null) return `${pathTo(seg)}.file_id`;
    if (key === "source" && o.type === "file") return `${pathTo(seg)} (a file source)`;
    frames.push({ list: null, obj: o, keys: Object.keys(o), i: 0, seg, skipInput: typeof o.type === "string" && TOOL_CALL_BLOCKS.has(o.type) });
    return null;
  };
  const first = see(root, "", null);
  if (first) return first;
  while (frames.length) {
    const f = frames[frames.length - 1]!;
    if (f.list) {
      if (f.i >= f.list.length) {
        frames.pop();
        continue;
      }
      const at = f.i++;
      const hit = see(f.list[at], String(at), null);
      if (hit) return hit;
      continue;
    }
    if (f.i >= f.keys.length) {
      frames.pop();
      continue;
    }
    const k = f.keys[f.i++]!;
    if (k === "input" && f.skipInput) continue;
    const v = f.obj![k];
    const seg = PATH_KEYS.has(k) ? k : "*";
    const hit = see(v, seg, k);
    if (hit) return hit;
  }
  return null;
}

/** The refusal's message: names the field, never the caller's value. */
export function providerStateMessage(field: string): string {
  if (field.endsWith("(a container_upload block)")) return `${field} requires a code execution environment. Use foldrun’s code_run tool to run code.`;
  return `foldrun's models: ${field} refers to files, containers, MCP servers or earlier messages kept on the provider's side — foldrun's shared provider accounts do not offer them; send the content inline, or use your own provider key`;
}

/** The query parameters each Anthropic route takes (Anthropic API reference:
 *  Messages and Count tokens take `beta` from the SDK's beta client; List
 *  models pages with `limit`, `after_id`, `before_id` and filters with
 *  `lifecycle`, which the SDK writes as `lifecycle[]` for a list). */
const QUERY_ALLOWED: Readonly<Record<string, ReadonlySet<string>>> = {
  "/v1/messages": new Set(["beta"]),
  "/v1/messages/count_tokens": new Set(["beta"]),
  "/v1/models": new Set(["beta", "limit", "after_id", "before_id", "lifecycle", "lifecycle[]"]),
};

/** The caller's query ("" or "?…") kept to what the DESTINATION route takes,
 *  in its order; "" when none is left. `path` is the route on the provider's
 *  host (a call translated for OpenAI or Gemini has none of Anthropic's
 *  parameters), `format` the provider's. A route not listed keeps none. */
export function allowedQuery(path: string, search: string, format: "anthropic" | "other"): string {
  const allowed = format === "anthropic" ? QUERY_ALLOWED[path] : undefined;
  if (!allowed || !search || search === "?") return "";
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const kept = new URLSearchParams();
  for (const [k, v] of q) if (allowed.has(k)) kept.append(k, v);
  const s = kept.toString();
  return s ? `?${s}` : "";
}
