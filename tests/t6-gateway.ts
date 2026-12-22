// In-process gateway fixture for the streamed tests and scripts/t6-claude-code-probe.mjs.
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const root = mkdtempSync(join(tmpdir(), "foldrun-t6-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_MODEL_SUPPLY = "1";
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_REDIS_URL;
delete process.env.REDIS_URL;

export const door = await import("../src/gateway-door.ts");
const { setGatewayDepsForTests } = await import("../src/model-gateway.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
await (await import("./legacy-wallet.ts")).useLegacyWalletRouting();
const { hop_ } = await import("../src/ssrf.ts");
const { publicId, seal } = await import("../src/server-tools.ts");

export const key = "mda_" + randomUUID();
const hash = createHash("sha256").update(key).digest("hex");
door.setGatewayKeyLookupForTests(async (h) => h === hash ? {
  id: "k1", tenant: "t6", hash, prefix: key.slice(0, 12), label: "probe", createdAt: new Date().toISOString(),
  role: "viewer", revokedAt: null, workspaces: null, purpose: "gateway", gateway: { capUsd: 10, dailyUsd: null },
} : null);
door.setGatewayTouchForTests(async () => {});
door.setGatewayAccountRouteForTests((_, want) => ({ kind: "supply", provider: want?.provider ?? "anthropic" }));
setSupplyLeversForTest([]);
setGatewayDepsForTests({
  price: () => ({ version: 1, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 128000 }),
  key: () => "fake", host: () => "provider.example.com", balance: async () => 100,
});

export const queries: string[] = [], reads: string[] = [], sent: Buffer[] = [];
door.setServerToolRunnersForTests(() => ({
  async search({ query }) {
    queries.push(query);
    return { results: [{ url: "https://example.com/x", title: "X", snippet: "Search hit X" }], via: "stub" };
  },
  async docs({ library }) {
    reads.push(library);
    return { result: { library, text: "Docs hit X", truncated: false }, via: "stub" };
  },
  async fetchPage() { throw new Error("unexpected fetch"); },
}));

type Json = Record<string, unknown>;
export const prompt = "Look up X on the web and in the foldrun docs.";
export const followUp = "Which sources did you just use to look up X?";
export const answer = "I found X on example.com and in the foldrun docs.";
export const replayAnswer = "I used example.com and the foldrun docs.";
export const isProbeTurn = (messages: unknown) => JSON.stringify(messages)?.includes(prompt);
export const isFollowUp = (messages: unknown) => JSON.stringify(messages)?.includes(followUp);
const steps = [
  ["tool_search_tool_regex", { pattern: "^(web_search|docs_read)$" }, "tool_search_tool_result", "web_search, docs_read"],
  ["web_search", { query: "X" }, "web_search_tool_result", "Search hit X"],
  ["docs_read", { library: "foldrun" }, "docs_read_tool_result", "Docs hit X"],
] as const;
const id = (i: number) => "toolu_probe_" + i;

export function retainedTools(blocks: Json[]) {
  const pairs = blocks.filter((b) => b.type === "server_tool_use" || String(b.type).endsWith("_tool_result"));
  return pairs.length === 6 && steps.every(([name, input, type], i) => {
    const call = pairs[2 * i], result = pairs[2 * i + 1];
    if (call.type !== "server_tool_use" || call.name !== name || call.id !== publicId(id(i)) ||
        JSON.stringify(call.input) !== JSON.stringify(input) || result.type !== type || result.tool_use_id !== call.id) return false;
    const data = result.content as Json;
    if (i === 0) return Array.isArray(data?.tool_references) && data.tool_references.map((r) => r.tool_name).join() === "web_search,docs_read";
    if (i === 1) return Array.isArray(data) && data[0]?.encrypted_content === seal("Search hit X");
    return data?.type === "document" && (data.source as Json)?.data === "Docs hit X";
  });
}
export const replayedTools = (messages: Json[]) => retainedTools(messages.flatMap((m) =>
  m.role === "assistant" && Array.isArray(m.content) ? m.content : []));

export function modelReply(model: string, block: Json, stream = true) {
  const tool = block.type === "tool_use";
  const message = { id: "msg_probe", type: "message", role: "assistant", model, usage: { input_tokens: 10, output_tokens: 5 } };
  const delta = { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null };
  if (!stream) return Response.json({ ...message, ...delta, content: [block] });
  const event = (type: string, data = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return new Response([
    event("message_start", { message: { ...message, content: [], stop_reason: null, stop_sequence: null } }),
    event("content_block_start", { index: 0, content_block: tool ? { ...block, input: {} } : { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } }),
    event("content_block_stop", { index: 0 }), event("message_delta", { delta, usage: message.usage }), event("message_stop"),
  ].join(""), { headers: { "content-type": "text/event-stream" } });
}

// Advance only when the previous result and the next declaration reached the provider.
hop_.fetch = async (url, init) => {
  const raw = init.body as Buffer;
  sent.push(raw);
  if (new URL(url).pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 10 });
  const { model, messages, tools = [], stream } = JSON.parse(raw.toString());
  const blocks: Json[] = messages.flatMap((m: Json) => Array.isArray(m.content) ? m.content : []);
  const has = (name: string) => tools.some((t: Json) => t.name === name);
  const next = steps.findIndex(([name, , , hit], i) => !has(name) ||
    !blocks.some((b) => b.type === "tool_use" && b.name === name && b.id === id(i)) ||
    !blocks.some((b) => b.type === "tool_result" && b.tool_use_id === id(i) && String(b.content).includes(hit)));
  if (isProbeTurn(messages) && next >= 0 && !isFollowUp(messages) && has(steps[next][0])) {
    const [name, input] = steps[next];
    return modelReply(model, { type: "tool_use", name, input, id: id(next) }, stream === true);
  }
  return modelReply(model, { type: "text", text: next === -1 ? isFollowUp(messages) ? replayAnswer : answer : "No match" }, stream === true);
};
