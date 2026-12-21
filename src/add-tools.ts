// Resolve MCP directives and optional streamed Messages defaults before
// the ordinary server-tool loop decides what can be searched, run and charged.
import { SERVER_TOOL_TYPES, ServerToolRefusal, serverToolsOf, toolSet } from "./server-tools.ts";
import type { McpCall } from "./messages-mcp.ts";
import { loadedInConversation } from "./tool-search.ts";

type Json = Record<string, unknown>;
const object = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

export function addTools(body: Json, offered: string[] | undefined, native: boolean, mcp?: ReadonlyMap<string, McpCall>) {
  if (!Array.isArray(body.messages) || body.messages.some((m) => typeof m?.content !== "string" &&
    (!Array.isArray(m?.content) || !m.content.every(object)))) {
    throw new ServerToolRefusal("messages must be an array of messages with text or content blocks");
  }
  if (body.tools !== undefined && (!Array.isArray(body.tools) || !body.tools.every(object))) {
    throw new ServerToolRefusal("tools must be an array of tools");
  }

  // Only system directives (including those recorded in a compaction)
  // change ownership. A tool's input or output is data, even if it looks like one.
  const changes: Json[] = [];
  const inline = new Map<string, Json>();
  const removed = new Set<string>();
  const loaded = new Set<string>();
  const expiredRefs = new Set<string>();
  const load = (name: string) => {
    removed.delete(name);
    loaded.add(name);
  };
  function change(block: Json, expired: boolean): Json | Json[] {
    if (block?.type !== "tool_addition" && block?.type !== "tool_removal") return block;
    const ref = block.tool;
    if (!object(ref)) throw new ServerToolRefusal("a tool change needs a tool");
    if (ref.type === "mcp_tool_reference" || ref.type === "mcp_toolset_reference") {
      const whole = ref.type === "mcp_toolset_reference";
      if (typeof ref.server_name !== "string" || (!whole && typeof ref.name !== "string"))
        throw new ServerToolRefusal("an MCP tool change needs a server and tool reference");
      const matches = [...(mcp ?? [])].filter(([, call]) =>
        call.server === ref.server_name && (whole || call.name === ref.name));
      const { cache_control, ...uncached } = block;
      return matches.flatMap<Json>(([name], i) =>
        change({ ...(i === matches.length - 1 ? block : uncached), tool: { type: "tool_reference", name } }, expired));
    }
    changes.push(block);
    const tool = ref.type === "tool_definition" ? ref.definition ?? ref.tool : ref;
    if (!object(tool) || typeof tool.name !== "string") throw new ServerToolRefusal("a tool change needs a named tool");
    const name = tool.name;
    const remove = block.type === "tool_removal";
    if (expired) {
      if (ref.type === "tool_reference") expiredRefs.add(name);
      return block;
    }
    if (remove) {
      loaded.delete(name);
      removed.add(name);
    } else {
      if (ref.type !== "tool_reference") inline.set(name, tool);
      load(name);
    }
    return native ? block : { type: "text", text: `Tool ${name} is ${remove ? "removed" : "loaded"}.`, cache_control: block.cache_control };
  }

  const history = body.messages as Json[];
  const lastUser = history.findLastIndex((m) => m.role === "user");
  const messages: Json[] = [];
  for (const [i, m] of history.entries()) {
    const temporary = m.role === "system" && m.clear_at === "next_user_message";
    const expired = temporary && i < lastUser;
    const content = Array.isArray(m.content) ? m.content.flatMap<Json>((block: Json) => {
      if (m.role === "assistant" && block.type === "compaction" && Array.isArray(block.tool_changes)) {
        const tool_changes = block.tool_changes.flatMap<Json>(entry => change(entry, false));
        if (native) return { ...block, tool_changes };
      } else if (block.type === "mid_conv_system" && Array.isArray(block.content)) {
        if (!block.content.every(object)) throw new ServerToolRefusal("mid_conv_system content must contain only content blocks");
        const parts = block.content.flatMap<Json>((part: Json) => change(part, expired));
        if (native) return { ...block, content: parts };
        if (block.cache_control && parts.length) parts[parts.length - 1] = { ...parts.at(-1), cache_control: block.cache_control };
        return parts;
      } else if (m.role === "system") return change(block, expired);
      else if (block.type === "tool_result" || block.type === "tool_search_tool_result") {
        for (const name of loadedInConversation([{ role: m.role, content: [block] }])) load(name);
      }
      return block;
    }) : m.content;
    // Internal results become user messages. They must not clear this turn's controls.
    if (native) messages.push({ ...m, content, ...(temporary && !expired && { clear_at: "never" }) });
    else if (!expired) messages.push({ ...m, content });
  }

  // Resolve implicit names, versions and the advertised defaults through the
  // same validator as explicit requests. Keep caller-provided limits intact.
  const tools = [...((body.tools ?? []) as Json[])];
  const replay: Json[] = [];
  const explicit = serverToolsOf({ ...body, messages: changes }) ?? [];
  const names = new Set([...tools.map((t) => t.name), ...inline.keys(), ...explicit.map((c) => c.name)]);
  if (offered && !explicit.some((c) => c.kind === "tool_search" && !removed.has(c.name) && !inline.has(c.name))) {
    const name = ["tool_search_tool_regex", "tool_search_tool_bm25"].find((n) => !names.has(n) && !removed.has(n));
    if (!name) throw new ServerToolRefusal("foldrun-add-tools needs an available tool search name");
    const previous = explicit.find((c) => c.kind === "tool_search");
    if (previous) {
      const replaced = tools.splice(tools.findIndex((t) => t.type === previous.type), 1);
      if (native && !inline.has(previous.name)) replay.push(...toolSet({ tools: replaced }, explicit).tools);
    }
    tools.push({ type: name, name });
  }
  // The advisor needs the caller's choice of model and is never deferred: it is
  // not one foldrun can add on its own.
  // The header lists all versions. Add only the newest per kind, leaving the
  // caller's explicit versions alone. Search itself is selected above.
  const latest = new Map<string, string>();
  for (const type of offered ?? []) {
    if (type === "mcp_toolset") continue; // Only the caller can supply an MCP server.
    const kind = SERVER_TOOL_TYPES[type];
    if (kind === "advisor" || kind === "tool_search") continue;
    if (type > (latest.get(kind) ?? "")) latest.set(kind, type);
  }
  const addable = Array.from(latest.values(), (type) => ({ type }));
  for (const { type, name } of serverToolsOf({ tools: addable }) ?? []) {
    if (!names.has(name)) tools.push({ type, name, defer_loading: true });
  }
  const configs = serverToolsOf({ tools }) ?? [];
  const byType = new Map(configs.map((c) => [c.type, c.name]));
  const serverOwned = (name: string) => !removed.has(name) && !inline.has(name);
  const activeConfigs = configs.filter((c) => serverOwned(c.name));
  const search = activeConfigs.some((c) => c.kind === "tool_search");
  const active: Json[] = [];
  for (const t of tools) {
    const name = byType.get(String(t.type)) ?? t.name;
    if (typeof name !== "string") { active.push(t); continue; }
    if (inline.has(name)) continue;
    if (removed.has(name)) {
      // Native history may still refer to a removed declaration. Keep its
      // plain schema out of both search and execution, even on a guessed call.
      if (native) replay.push(...toolSet({ tools: [{ ...t, defer_loading: false }] }, configs).tools);
    } else if (!search && t.defer_loading === true && mcp?.has(name) && loaded.has(name)) {
      // Without search there is no deferred catalogue to promote from below.
      const { defer_loading, ...definition } = t;
      active.push(definition);
    } else {
      active.push(t);
      if (native && expiredRefs.has(name) && t.defer_loading === true) {
        const schema = toolSet({ tools: [t] }, configs).deferred.get(name);
        if (schema) replay.push({ ...schema, defer_loading: true });
      }
    }
  }
  if (changes.length && loaded.size) {
    // Leave the deferred catalogue intact. The loop already shows references
    // and forced choices, so only supply additional schemas for system loads.
    const { tools: shown, deferred } = toolSet({ tools: active, messages, tool_choice: body.tool_choice }, activeConfigs);
    const visible = new Set(shown.map((t) => t.name));
    for (const name of loaded) {
      const t = inline.get(name) ?? deferred.get(name);
      if (!t || visible.has(name) || (native && inline.has(name))) continue;
      const { defer_loading, ...definition } = t;
      active.push(definition);
    }
  }

  const request: Json = { ...body, tools: active, messages };
  const choice = body.tool_choice;
  if (object(choice) && choice.type === "tool" && removed.has(String(choice.name))) {
    if (choice.disable_parallel_tool_use === undefined) delete request.tool_choice;
    else request.tool_choice = { type: "auto", disable_parallel_tool_use: choice.disable_parallel_tool_use };
  }
  const systems = messages.filter((m) => m.role === "system");
  function prepareRound(round: Json) {
    // lowerMessages keeps system content but drops the message-level controls.
    let index = 0;
    if (systems.length) round.messages = (round.messages as Json[]).map((m) =>
      m.role === "system" ? { ...systems[index++], ...m } : m);
    if (replay.length) {
      const tools = round.tools as Json[];
      const shown = new Set(tools.map((t) => t.name));
      round.tools = [...tools, ...replay.filter((t) => !shown.has(t.name))];
    }
    return round;
  }
  return { request, configs: activeConfigs, prepareRound, serverOwned };
}
