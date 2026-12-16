#!/usr/bin/env node
// From foldrun-platform with dependencies installed, foldrun-core alongside,
// Node 22.18+ and claude on PATH, outside the sandbox:
//
//   node scripts/t6-claude-code-probe.mjs
//
// Uses a temporary home, fake key, loopback gateway, scripted provider and
// fake web and docs runners. --tools Read leaves all three tools undeclared.
// Exit 0 requires two clean streamed turns in the same session. The first
// must retain all three call/result pairs and the second must replay them.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { answer, door, followUp, isFollowUp, isProbeTurn, key, prompt, queries, reads, replayAnswer, replayedTools, retainedTools, root, sent } from "../tests/t6-gateway.ts";

const attempts = [];
const server = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  if (req.method !== "POST" || !["/v1/messages", "/v1/messages/count_tokens"].includes(path)) {
    res.writeHead(404).end();
    return;
  }
  // Observe what Claude Code actually declared. Leave the request paused
  // for the gateway's async iterator until authentication has finished.
  const chunks = [];
  req.pause();
  req.on("data", (chunk) => chunks.push(chunk));
  try {
    await door.handleGatewayRequestForTests(req, res);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (path === "/v1/messages" && (isProbeTurn(body.messages) || isFollowUp(body.messages))) {
      const declared = (body.tools ?? []).filter((t) => /^(web_search|docs_read|tool_search_tool_)/.test(t.name ?? "") || /^(web_search_|docs_read_|tool_search_tool_)/.test(t.type ?? ""));
      attempts.push({
        status: res.statusCode, stream: body.stream, optIn: req.headers["foldrun-add-tools"],
        declared: declared.map((t) => t.name ?? t.type),
        replayed: isFollowUp(body.messages) && isProbeTurn(body.messages) && replayedTools(body.messages),
      });
    }
  } catch (err) {
    console.error(err);
    res.destroy();
  }
});

async function runTurn(input, sessionId) {
  const before = attempts.length, sentBefore = sent.length;
  const child = spawn("claude", ["-p", input, "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--bare", "--strict-mcp-config", "--tools", "Read", ...(sessionId ? ["--resume", sessionId] : [])], {
    cwd: root, stdio: ["ignore", "pipe", "inherit"], timeout: 90_000,
    env: {
      PATH: process.env.PATH, HOME: root, CLAUDE_CONFIG_DIR: root,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ANTHROPIC_API_KEY: key,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ANTHROPIC_CUSTOM_HEADERS: "foldrun-add-tools: deferred",
    },
  });
  const shown = { stream_event: [], assistant: [] };
  let result, stopReason;
  let sawError = false;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let row;
    try { row = JSON.parse(line); } catch { return console.error(line); }
    if (row.type === "result") result = row;
    if (row.type === "assistant") shown.assistant.push(...(row.message?.content ?? []));
    if (row.type === "stream_event" && row.event?.content_block) shown.stream_event.push(row.event.content_block);
    if (row.type === "stream_event" && row.event?.delta?.stop_reason) stopReason = row.event.delta.stop_reason;
    if (row.type === "error" || row.error || row.event?.type === "error") {
      sawError = true;
      console.error(line);
    }
  });
  const [code, signal] = await once(child, "close");
  for (const raw of sent.slice(sentBefore)) {
    const { messages, tools } = JSON.parse(raw.toString());
    console.log("Stub provider request", raw.toString());
    console.log("Stub match", {
      promptInMessages: isProbeTurn(messages), promptInLastContent: isProbeTurn(messages?.at(-1)?.content),
      tools: tools?.map((t) => t.name ?? t.type),
    });
  }
  for (const [source, blocks] of Object.entries(shown)) {
    const tools = blocks.filter((b) => b.type !== "text" && b.type !== "thinking");
    console.log(`Claude Code ${source} tool blocks`, JSON.stringify(tools, null, 2));
  }
  stopReason ??= result?.stop_reason;
  const clean = code === 0 && !signal && !sawError && result?.subtype === "success" && !result.is_error
    && !result.errors?.length && stopReason === "end_turn";
  // An SDK retry that falls back to JSON can mask a rejected SSE block.
  const requests = attempts.slice(before);
  const [turn] = requests;
  const exercised = requests.length === 1 && turn.status === 200 && turn.stream === true && turn.optIn === "deferred" && !turn.declared.length;
  const history = sessionId
    ? { sameSession: result?.session_id === sessionId, replayed: turn?.replayed }
    : { retained: retainedTools(shown.assistant) };
  const passed = clean && exercised && queries.length === 1 && queries[0] === "X"
    && reads.length === 1 && reads[0] === "foldrun"
    && (sessionId ? history.sameSession && history.replayed && result.result === replayAnswer
                  : history.retained && result.result === answer);
  console.log("Gateway requests", JSON.stringify(requests));
  console.log({ code, signal, stopReason, clean, exercised, ...history, queries, reads, result: result?.result, errors: result?.errors });
  return { passed, sessionId: result?.session_id };
}

server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const first = await runTurn(prompt);
  const passed = first.passed && first.sessionId && (await runTurn(followUp, first.sessionId)).passed;
  console.log(passed ? "PASS — Claude Code retained and replayed the tool search, web search and docs read." : "FAIL — compatibility not established.");
  if (!passed) process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
}
