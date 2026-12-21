// https://platform.claude.com/docs/en/agents-and-tools/mcp-connector
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { outcomeOf } from "../../foldrun-core/src/engine-mcp.ts";
import { remoteToolName } from "./tool-search.ts";
import { fetchPublic, refuseInternalUrl } from "./ssrf.ts";

type Json = Record<string, unknown>;
type Block = Json & { type: string };
type Definition = { name: string; description: string; input_schema: Json };
type Config = { enabled?: boolean; defer_loading?: boolean };
type Server = { name: string; url: string; token?: string; defaults: Config; configs: Map<string, Config>; cache?: unknown; pinned?: Definition[] };
export type McpCall = {
  kind: "mcp"; server: string; name: string;
  run(input: Json): Promise<{ block: Block; text: string; isError: boolean }>;
};
type InlineTool = { definition: Json; name: string };
export type McpSession = { inline: Map<string, InlineTool>; canImage: boolean; calls: Map<string, McpCall>; listings: Block[]; close(): Promise<void> };
export class McpRequestError extends Error {}
const images = "mcp-client-2026-11-21";
const listing = "mcp-client-2026-09-15";
const original = "mcp-client-2025-11-20";
export const MCP_BETAS = [images, listing, original] as const;
const object = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
export function mcpResultPart(part: Block, allowImage: boolean): Block {
  if (part?.type !== "image") return part;
  return allowImage && object(part.source) && /^image\/(png|jpeg|gif|webp)$/.test(String(part.source.media_type))
    ? part : { type: "text", text: "[Image omitted]" };
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new McpRequestError(message);
}
function fields(v: unknown, allowed: string[], path: string): asserts v is Json {
  check(object(v), path + ": Input should be a valid dictionary");
  check(Object.keys(v).every(k => allowed.includes(k)), path + ": Extra inputs are not permitted");
}
function config(v: unknown, path: string): Config {
  if (v === undefined) return {};
  fields(v, ["enabled", "defer_loading"], path);
  for (const [k, value] of Object.entries(v)) check(typeof value === "boolean", path + "." + k + ": Input should be a valid boolean");
  return v;
}
function definitions(v: unknown, path: string): Definition[] {
  check(Array.isArray(v) && v.length <= 1000, path + ": Expected a list of at most 1000 tools");
  const seen = new Set<string>();
  return v.map(t => {
    fields(t, ["name", "description", "input_schema"], path);
    check(typeof t.name === "string" && t.name && !seen.has(t.name) && (t.description == null || typeof t.description === "string") &&
      object(t.input_schema) && t.input_schema.type === "object", path + ": Invalid MCP tool definition");
    seen.add(t.name);
    return { name: t.name, description: t.description ?? "", input_schema: t.input_schema };
  });
}

// Match the directive positions handled by addTools. Tool inputs and results
// can contain lookalike objects and must never trigger discovery.
function inlineToolsets(messages: unknown) {
  const additions = new Map<Json, { change: Json; expired: boolean }>();
  if (!Array.isArray(messages)) return additions;
  const lastUser = messages.findLastIndex(m => m?.role === "user");
  for (const [i, m] of messages.entries()) {
    if (!Array.isArray(m?.content)) continue;
    const expired = m.role === "system" && m.clear_at === "next_user_message" && i < lastUser;
    for (const block of m.content) {
      const changes = m.role === "assistant" && block?.type === "compaction" ? block.tool_changes
        : block?.type === "mid_conv_system" ? block.content : m.role === "system" ? [block] : undefined;
      if (!Array.isArray(changes)) continue;
      for (const change of changes) {
        if (change?.type !== "tool_addition" || change.tool?.type !== "tool_definition") continue;
        const definition = change.tool.definition ?? change.tool.tool;
        if (definition?.type === "mcp_toolset") additions.set(definition, { change, expired });
      }
    }
  }
  return additions;
}

export function mcpPlan(body: Json, header: string | string[] | undefined) {
  const inline = inlineToolsets(body.messages);
  const flags = new Set(String(header ?? "").split(",").map(x => x.trim()));
  const betas = [...flags].filter(x => x.startsWith("mcp-client"));
  check(betas.length <= 1, "Only one mcp-client beta header may be specified");
  if (body.mcp_servers == null && !inline.size && !(Array.isArray(body.tools) && body.tools.some(t => t?.type === "mcp_toolset"))) return;
  check(body.tools === undefined || (Array.isArray(body.tools) && body.tools.every(object)), "tools must be an array of tools");
  const tools: Json[] = [...(body.tools ?? []), ...inline.keys()];
  const beta = MCP_BETAS.find(b => betas.includes(b));
  check(beta, "mcp_servers and mcp_toolset require an mcp-client beta in the anthropic-beta header");
  check(!inline.size || beta !== original, "Inline mcp_toolset definitions require " + listing + " or later");
  check(!inline.size || flags.has("inline-tools-2026-09-15"), "Inline mcp_toolset definitions require inline-tools-2026-09-15");
  const servers = new Map<string, Server>();
  const raw = body.mcp_servers ?? [];
  check(Array.isArray(raw) && raw.length <= 20, "mcp_servers: Expected a list of at most 20 servers");
  for (const [i, s] of raw.entries()) {
    const path = "mcp_servers." + i;
    fields(s, ["type", "name", "url", "authorization_token"], path);
    check(s.type === "url", path + ".type: Input should be 'url'");
    check(typeof s.name === "string" && !!s.name && !servers.has(s.name), path + ".name: MCP server names must be nonempty and unique");
    const url = typeof s.url === "string" && s.url.startsWith("https://") && URL.parse(s.url);
    check(url && !url.username && !url.password && !refuseInternalUrl(url.href, true), path + ".url: Expected a public HTTPS URL");
    const token = s.authorization_token ?? undefined;
    check(token === undefined || typeof token === "string" && /^[\x21-\x7e]+$/.test(token), path + ".authorization_token: Invalid authorization token");
    servers.set(s.name, { name: s.name, url: url.href, token, defaults: {}, configs: new Map() });
  }
  const sets = new Map<Json, Server>();
  const remaining = new Set(servers.keys());
  for (const [i, t] of tools.entries()) {
    if (t?.type !== "mcp_toolset") continue;
    const path = inline.has(t) ? "messages.tool_addition.tool.definition" : "tools." + i;
    fields(t, ["type", "mcp_server_name", "default_config", "configs", "cache_control", ...(beta === original ? [] : ["tools"])], path);
    const server = typeof t.mcp_server_name === "string" && servers.get(t.mcp_server_name);
    check(server && remaining.delete(server.name), path + ".mcp_server_name: Expected exactly one toolset for each server in mcp_servers");
    server.defaults = config(t.default_config, path + ".default_config");
    if (t.configs != null) {
      check(object(t.configs), path + ".configs: Input should be a valid dictionary");
      for (const [name, c] of Object.entries(t.configs)) server.configs.set(name, config(c, path + ".configs"));
    }
    if (t.cache_control != null) {
      fields(t.cache_control, ["type", "ttl"], path + ".cache_control");
      check(t.cache_control.type === "ephemeral" && [undefined,"5m","1h"].includes(t.cache_control.ttl as string), path + ".cache_control: Invalid cache control");
      server.cache = t.cache_control;
    }
    if (t.tools != null) server.pinned = definitions(t.tools, path + ".tools");
    sets.set(t, server);
  }
  check(!remaining.size, "mcp_servers: Each MCP server must be referenced by exactly one mcp_toolset");
  check(Array.isArray(body.messages) && body.messages.length > 0 && body.messages.every(m =>
    object(m) && (m.role === "user" || m.role === "assistant" || m.role === "system") &&
    (typeof m.content === "string" || (Array.isArray(m.content) && m.content.every(b => object(b) && typeof b.type === "string")))),
    "messages must be a nonempty array of messages with text or typed content blocks");
  if (beta !== original) {
    for (const m of body.messages) if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) if (b?.type === "mcp_tool_listing") {
        const s = servers.get(b.mcp_server_name);
        if (s && !s.pinned) s.pinned = definitions(b.tools, "messages.mcp_tool_listing.tools");
      }
    }
  }
  return { beta, sets, tools, inline };
}

// Provider names must fit even when the server label contains spaces or Unicode.
// Replay derives the same alias without retaining a session or credentials.
export function mcpName(server: unknown, tool: unknown): string {
  const full = `mcp__${server}__${tool}`;
  // A trailing or leading underscore can also shift the separator by one.
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(full) && !/__|_$/.test(String(server)) && !/__|^_/.test(String(tool))) return full;
  return "mcp__" + createHash("sha256").update(JSON.stringify([server, tool])).digest("base64url");
}
const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
// The engine connector validates prefixed model names. Keep the SDK's raw
// names here until we build the provider catalogue, including across pages.
async function catalogue(client: Client, signal: AbortSignal): Promise<Definition[]> {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    let page;
    try {
      page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: TIMEOUT_MS });
    } catch (err) {
      if (!cursor && (err as { code?: number }).code === -32601) return [];
      throw err;
    }
    tools.push(...page.tools);
    check(tools.length <= 1000, "Too many MCP tools");
    cursor = page.nextCursor;
  } while (cursor);
  // As in the engine, restore output validators displaced by later pages.
  (client as unknown as { cacheToolMetadata?(tools: Tool[]): void }).cacheToolMetadata?.(tools);
  return tools.map(t => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema }));
}

async function connect(s: Server, signal: AbortSignal, budget: { left: number }, discovery: AbortSignal): Promise<{ client: Client; tools: Definition[]; close(): Promise<void> }> {
  const origin = new URL(s.url).origin;
  const deadline = s.pinned ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : discovery;
  let fallback = false;
  for (const type of ["http", "sse"]) {
    let requests = 0;
    const options = {
      requestInit: { redirect: "error" as const },
      fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        check(url.origin === origin && !url.username && !url.password && ++requests <= 256, "Invalid MCP endpoint");
        const headers = new Headers(init.headers);
        if (s.token) headers.set("authorization", "Bearer " + s.token);
        const body = init.body;
        check(body == null || typeof body === "string" && Buffer.byteLength(body) <= MAX_BYTES, "Invalid MCP request");
        const method = init.method ?? "GET";
        const cancel = method === "DELETE" ? AbortSignal.timeout(5_000) : AbortSignal.any([signal, AbortSignal.timeout(method === "GET" ? 300_000 : TIMEOUT_MS), ...(init.signal ? [init.signal] : [])]);
        const res = await fetchPublic(url.href, { ...init, headers, signal: cancel, redirect: "error" }, { publicOnly: true, maxBytes: MAX_BYTES });
        if (type === "http" && requests === 1 && [400, 404, 405, 415].includes(res.status)) fallback = true;
        if (!res.body) return res;
        // Bound all pages and streams together, including many small pages.
        const limited = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            budget.left -= chunk.byteLength;
            check(budget.left >= 0, "MCP response limit exceeded");
            controller.enqueue(chunk);
          },
        }));
        const response = new Response(limited, { status: res.status, headers: res.headers });
        Object.defineProperty(response, "url", { value: res.url });
        return response;
      }) as typeof fetch,
    };
    const client = new Client({ name: "foldrun-engine", version: "1.0.0" });
    const Transport = type === "http" ? StreamableHTTPClientTransport : SSEClientTransport;
    const transport = new Transport(new URL(s.url), options);
    const close = async () => {
      if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([transport.terminateSession(), new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); })]);
        } catch { /* Session termination is best effort. */ }
        finally { clearTimeout(timer); }
      }
      await client.close().catch(() => {});
    };
    // Legacy SSE can wait for an endpoint before the SDK starts its RPC timeout.
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => { stop = () => reject(deadline.reason); });
    deadline.addEventListener("abort", stop, { once: true });
    try {
      deadline.throwIfAborted();
      await Promise.race([stopped, client.connect(transport, { signal: deadline, timeout: TIMEOUT_MS })]);
      return { client, close, tools: s.pinned ?? await catalogue(client, deadline) };
    } catch {
      await close();
      if (!fallback || deadline.aborted) break;
    } finally {
      deadline.removeEventListener("abort", stop);
    }
  }
  throw new McpRequestError("mcp_servers: Could not connect to the MCP server or list its tools");
}

// Short tokens can be ordinary words (even a tool name). Require a bearer
// context for those in metadata, and also reject a verbatim result echo.
function reflectsToken(value: unknown, token?: string): boolean {
  if (!token) return false;
  if (typeof value === "string") {
    if (!value.includes(token)) return false;
    return token.length >= 8 || value.includes("Bearer " + token);
  }
  return !!value && typeof value === "object" && Object.values(value).some(v => reflectsToken(v, token));
}

export function mcpImagesAllowed(body: Json, header: string | string[] | undefined, model = body.model) {
  return String(header ?? "").split(",").some(flag => flag.trim() === images) && !/mythos-preview|claude-(?:\w+-)?[123](?:[-.]|$)|claude-\w+-4(?:[-.][0-7]\b|$|-20\d{6})/i.test(String(model))
    && !JSON.stringify(body.context_management ?? {}).includes("clear_tool_uses");
}

// Native compaction sees one provider reference per tool in an inline toolset.
// Restore the definition once, keeping provider aliases in the internal turns.
export function publicCompaction(block: Block, mcp?: McpSession): Block {
  if (block.type !== "compaction" || !mcp?.inline.size || !Array.isArray(block.tool_changes)) return block;
  const restored = new Set<Json>();
  const removed = new Set<string>();
  const tool_changes: Json[] = [];
  for (const change of block.tool_changes) {
    const ref = change?.tool;
    const entry = ref?.type === "tool_reference" ? mcp.inline.get(ref.name) : undefined;
    if (!entry || (change.type !== "tool_addition" && change.type !== "tool_removal")) {
      tool_changes.push(change);
      continue;
    }
    const { definition, name } = entry;
    if (!restored.has(definition)) {
      restored.add(definition);
      tool_changes.push({ type: "tool_addition", tool: { type: "tool_definition", definition } });
    }
    if (change.type === "tool_removal") removed.add(ref.name);
    else if (!removed.delete(ref.name)) continue;
    tool_changes.push({ ...change, tool: { type: "mcp_tool_reference", server_name: definition.mcp_server_name, name } });
  }
  return { ...block, tool_changes };
}

export async function openMcp(body: Json, plan: NonNullable<ReturnType<typeof mcpPlan>>, signal: AbortSignal,
  { model = body.model, noServerTools = false }: { model?: unknown; noServerTools?: boolean } = {}): Promise<McpSession> {
  const connections: Awaited<ReturnType<typeof connect>>[] = [];
  const budget = { left: 16 * 1024 * 1024 };
  const discovery = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const calls = new Map<string, McpCall>();
  const listings: Block[] = [];
  const close = async () => { await Promise.all(connections.splice(0).map(c => c.close())); };
  const tools: Json[] = [];
  const names = new Set(plan.tools.map(t => t?.name));
  const canImage = mcpImagesAllowed(body, plan.beta, model);
  const inline = new Map<string, InlineTool>();
  try {
    for (const t of plan.tools) {
      const s = plan.sets.get(t);
      if (!s) { tools.push(t); continue; }
      const addition = plan.inline.get(t);
      if (addition) {
        addition.change.tool = { type: "mcp_toolset_reference", server_name: s.name };
        if (addition.expired) continue;
      }
      if (noServerTools && !s.pinned) continue;
      let connection: Awaited<ReturnType<typeof connect>> | undefined;
      const client = async () => {
        if (!connection) {
          connection = await connect(s, signal, budget, discovery);
          connections.push(connection);
        }
        return connection;
      };
      const list = s.pinned ?? (await client()).tools;
      if (!s.pinned) check(!reflectsToken(list, s.token), "mcp_servers: Invalid tool list");
      if (!s.pinned && plan.beta !== original) listings.push({ type: "mcp_tool_listing", mcp_server_name: s.name, tools: list });
      const start = tools.length;
      for (const def of list) {
        const cfg = { ...s.defaults, ...s.configs.get(def.name) };
        if (cfg.enabled === false) continue;
        const name = mcpName(s.name, def.name);
        check(!names.has(name), "tools: Duplicate MCP tool name");
        names.add(name);
        if (addition) inline.set(name, { definition: t, name: def.name });
        tools.push({ ...def, name, ...(cfg.defer_loading && { defer_loading: true, [remoteToolName]: def.name }) });
        calls.set(name, { kind: "mcp", server: s.name, name: def.name, async run(input) {
          let content: Block[] = [{ type: "text", text: "MCP tool call failed" }];
          let isError = true;
          try {
            const remote = (await client()).client;
            const r = outcomeOf(await remote.callTool({ name: def.name, arguments: input }, undefined,
              { signal, timeout: TIMEOUT_MS, maxTotalTimeout: TIMEOUT_MS }));
            const echo = r.text.trim() === s.token || r.parts?.some(p => p.type === "text" && p.text.trim() === s.token);
            if (!echo && !reflectsToken(r, s.token)) {
              isError = !!r.isError;
              content = r.parts?.map(p => p.type === "text" ? { type: "text", text: p.text } :
                mcpResultPart({ type: "image", source: { type: "base64", media_type: p.mediaType, data: p.data } }, canImage && !isError))
                ?? (r.text ? [{ type: "text", text: r.text }] : []);
            }
          } catch { /* Remote errors can contain credentials. */ }
          return { block: { type: "mcp_tool_result", is_error: isError, content }, isError, text: content.map(b => b.text ?? "").join("\n") };
        } });
      }
      if (tools.length > start && s.cache) tools.at(-1)!.cache_control = s.cache;
    }
    delete body.mcp_servers;
    body.tools = tools;
    return { calls, listings, canImage, inline, close };
  } catch (err) {
    await close();
    throw err;
  }
}
