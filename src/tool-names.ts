// Compatibility lives at the Messages boundary. The catalogue always uses
// current types and call names.
import { EXEC_BASH, EXEC_EDITOR, SERVER_TOOL_TYPES, ServerToolRefusal } from "./server-tools.ts";

type Json = Record<string, unknown>;
const object = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Json[] => Array.isArray(v) ? v.filter(object) : [];
const aliases = new Map([
  ["foldrun_extract", "file_extract"],
  ["foldrun_docs", "docs_read"],
  ["foldrun_code", "code_run"],
  ["foldrun_web_browse", "web_browse"],
]);

const suffix = /(?:_\d{8}|_tool_result(?:_error)?|_result|_requests)$/;
const serverNames = new Set([
  ...Object.keys(SERVER_TOOL_TYPES).map((type) => type.replace(suffix, "")),
  ...aliases.keys(), EXEC_BASH, EXEC_EDITOR,
]);

// Browse was already called web_browse. Only its dated type, result
// discriminators and usage key had a prefix.
function rename(value: string, names: ReadonlyMap<string, string>, record?: Map<string, string>) {
  const base = value.replace(suffix, "");
  const replacement = names.get(base);
  if (!replacement || (base === value && (base === "web_browse" || replacement === "web_browse"))) return value;
  record?.set(replacement, base);
  return replacement + value.slice(base.length);
}

type Rename = (value: string) => string;
function field(obj: Json, key: string, translate: Rename) {
  const value = obj[key];
  if (typeof value !== "string") return;
  const next = translate(value);
  if (next !== value) obj[key] = next;
}

// Visit protocol fields only. Inputs, schemas, free text and the contents
// of a client's tool_result are opaque except for explicit tool references.
function reference(ref: Json, translate: Rename) {
  // References name calls, never dated types or result discriminators.
  for (const key of ["name", "tool_name"]) {
    field(ref, key, (value) => suffix.test(value) ? value : translate(value));
  }
}

function serverBlock(block: Json, translate: Rename) {
  if (block.type === "server_tool_use") field(block, "name", translate);
  if (block.type === "tool_reference") reference(block, translate);
  if (block.type === "tool_result") {
    for (const ref of list(block.content)) if (ref.type === "tool_reference") reference(ref, translate);
  }
  if (typeof block.type !== "string" || !block.type.endsWith("_tool_result")) return;
  field(block, "type", translate);
  const result = block.content;
  if (!object(result)) return;
  if (block.type === "tool_search_tool_result") {
    for (const ref of list(result.tool_references)) if (ref.type === "tool_reference") reference(ref, translate);
  } else field(result, "type", translate);
}

/** Normalize the freshly parsed body in place. Keep the original request
 *  bytes unless a server name changed or the request must be refused. */
export function normalizeToolNames(body: Json) {
  const reverse = new Map<string, string>();
  let collision: string | undefined;
  // Some old names occur in fields we leave intact, including past client calls.
  let legacyName = false;
  function incoming(value: string) {
    if (aliases.has(value)) legacyName = true;
    return rename(value, aliases, reverse);
  }

  function definition(tool: Json) {
    field(tool, "type", incoming);
    if (typeof tool.type === "string" && Object.hasOwn(SERVER_TOOL_TYPES, tool.type)) {
      field(tool, "name", incoming);
    } else if (typeof tool.name === "string") {
      const base = tool.name.replace(suffix, "");
      if (serverNames.has(base)) collision ??= tool.name;
      if (aliases.has(base)) legacyName = true;
    }
  }
  function change(block: Json) {
    if (block.type !== "tool_addition" && block.type !== "tool_removal") return;
    const tool = block.tool;
    if (!object(tool)) return;
    const def = tool.type === "tool_definition" ? tool.definition ?? tool.tool : tool;
    if (!object(def)) return;
    if (block.type === "tool_removal" || def.type === "tool_reference") reference(def, incoming);
    else definition(def);
  }

  for (const tool of list(body.tools)) definition(tool);
  if (object(body.tool_choice)) reference(body.tool_choice, incoming);
  for (const message of list(body.messages)) {
    for (const block of list(message.content)) {
      if (message.role === "assistant" && block.type === "compaction") {
        for (const entry of list(block.tool_changes)) change(entry);
      } else if (block.type === "mid_conv_system") {
        for (const entry of list(block.content)) change(entry);
      } else if (message.role === "system") change(block);
      if (block.type === "tool_use" && typeof block.name === "string" && aliases.has(block.name)) legacyName = true;
      serverBlock(block, incoming);
    }
  }
  // Legacy names and conflicting definitions can appear in either order.
  if (collision && (legacyName || reverse.size)) {
    throw new ServerToolRefusal(`Your tool ${collision} has the same name as a foldrun server tool. Rename it.`);
  }
  if (!reverse.size) return;

  const outgoing = (value: string) => rename(value, reverse);
  function restore(block: Json) {
    serverBlock(block, outgoing);
    // With server tools disabled the model hands its call back to the client.
    if (block.type === "tool_use") reference(block, outgoing);
  }
  function message(value: Json) {
    for (const block of list(value.content)) restore(block);
    const usage = value.usage;
    if (object(usage) && object(usage.server_tool_use)) {
      // Rebuild in order so a legacy response keeps the original wire bytes.
      usage.server_tool_use = Object.fromEntries(Object.entries(usage.server_tool_use).map(([k, v]) => [outgoing(k), v]));
    }
  }
  return {
    message,
    // The loop writes one complete SSE event per call, with one JSON data line.
    event(text: string) {
      return text.replace(/^data: ([^\r\n]+)/m, (_, data) => {
        const event = JSON.parse(data);
        if (object(event.content_block)) restore(event.content_block);
        if (object(event.message)) message(event.message);
        message(event);
        return "data: " + JSON.stringify(event);
      });
    },
  };
}
