// The News to Telegram starter through the real runner: its commands run as
// the sandbox would run them (cwd, stdin, env), the network replaced by a
// site and a Telegram that write down what they are asked, and the model step
// by a stand-in. Proves the three steps fit together: the digest reaches
// Telegram, the second run has nothing left to send twice, only the sender
// holds the token, and a refused message fails the run with Telegram's words.
//
//   node --test tests/news-starter-flow.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-news-flow-"));
process.env.FOLDRUN_DATA = root;
process.env.FOLDRUN_RUN_ISOLATION = "fake";
delete process.env.FOLDRUN_DATABASE_URL;

const { startFlowRun, waitForRun } = await import("../../foldrun-core/src/runner.ts");
const { registerPlatform } = await import("../../foldrun-core/src/platform.ts");
const { parseFlow } = await import("../../foldrun-core/src/store.ts");
const { setSecret } = await import("../../foldrun-core/src/secrets.ts");
const { newsStarterFiles, newsStarterOptions } = await import("../src/news-starter.ts");
type Fake = (args: import("../../foldrun-core/src/run-container.ts").RunInContainerArgs) => Promise<import("../../foldrun-core/src/run-container.ts").ContainerStepOutcome>;

const TOKEN = "123456789:AAfakefakefakefakefakefakefakefakefak";
const ws = path.join(root, "acme/workspaces/desk");
const box = path.join(root, "box");
// Python loads sitecustomize by itself: urlopen answers from here.
const STUB = `
import io, json, os, urllib.request
from email.message import Message
from urllib.error import HTTPError
def urlopen(req, timeout=None):
    url, body = req.full_url, json.loads(req.data) if req.data else None
    def res(kind, text):
        r = io.BytesIO(text.encode()); r.headers = Message(); r.headers["Content-Type"] = kind; r.geturl = lambda: url; return r
    if "api.telegram.org" not in url:
        return res("application/rss+xml", '<rss><channel><item><title>AI wins a prize</title><link>https://a.test/1</link></item><item><title>AI story the writer leaves out</title><link>https://a.test/2</link></item></channel></rss>')
    method = url.rsplit("/", 1)[1]
    if method == "sendMessage":
        if os.path.exists("${path.join(root, "blocked")}"):
            raise HTTPError(url, 403, "x", Message(), io.BytesIO(json.dumps({"ok": False, "description": "Forbidden: bot was blocked by the user"}).encode()))
        open("${path.join(root, "sent.txt")}", "a").write(body["text"] + "\\n")
    out = {"getMe": {"username": "b"}, "getUpdates": [{"message": {"chat": {"id": 7, "type": "private"}}}]}.get(method, {})
    return res("application/json", json.dumps({"ok": True, "result": out}))
urllib.request.urlopen = urlopen
`;

const envs: Record<string, string[]> = {};
const lists: string[] = [];
const fake: Fake = async (args) => {
  const { input, env, emit } = args;
  const done = (o: object) => ({ status: "completed", costUsd: 0, usage: null, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 1 }, ...o }) as never;
  const name = input.command ? path.basename(path.dirname(input.command.split(" ")[1])) : "writer";
  envs[name] = Object.keys(env).filter((k) => env[k] === TOKEN);
  if (!input.command) {
    lists.push(input.prompt);
    const text = input.prompt.includes("https://a.test/1") ? "AI wins a prize\nhttps://a.test/1" : "Nothing new.";
    return done({ result: JSON.stringify({ text }), data: { text } });
  }
  emit("info", `run: ${input.command}`, { commandStarted: true });
  const r = spawnSync("/bin/sh", ["-c", input.command], { cwd: box, input: input.commandStdin ?? "", encoding: "utf8", env: { PATH: process.env.PATH, PYTHONPATH: box, ...env } as unknown as NodeJS.ProcessEnv });
  if (r.status !== 0) emit("error", r.stderr);
  emit("info", `run: the command exited ${r.status}`, { exitCode: r.status ?? 1 });
  return done({ status: r.status === 0 ? "completed" : "failed", result: r.stdout });
};

test("the starter's flow runs end to end, twice, and says why when Telegram refuses", async () => {
  registerPlatform({ isolation: { fake }, runsCommands: (k: string) => k === "fake" } as never);
  const files = newsStarterFiles("news", newsStarterOptions({ sites: "https://a.test", keywords: "AI", times: ["08:00", "18:00"], timezone: "UTC" }));
  for (const f of [...files, { path: "AGENTS.md", content: "---\nname: desk\n---\n" }]) {
    fs.mkdirSync(path.dirname(path.join(ws, f.path)), { recursive: true });
    fs.writeFileSync(path.join(ws, f.path), f.content);
  }
  fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
  fs.mkdirSync(box);
  fs.symlinkSync(ws, path.join(box, "workspace"));
  fs.writeFileSync(path.join(box, "sitecustomize.py"), STUB);
  const { steps } = parseFlow("news.md", files[0].content);
  const go = async (test = false) => (await waitForRun("acme", "desk", startFlowRun("acme", "desk", steps, "news", null, [], null, null, { test }).id, 60_000)).run!;
  const why = (run: Awaited<ReturnType<typeof go>>) => JSON.stringify(run.steps.map((s) => [s.agent, s.status, s.result, s.events]));

  // The dashboard's Preview: a test run before Telegram is set up at all. It
  // completes with the digest on it and sends nothing.
  const preview = await go(true);
  assert.equal(preview.status, "completed", why(preview));
  assert.deepEqual(preview.steps[1].data, { text: "AI wins a prize\nhttps://a.test/1" });
  assert.match(preview.steps[2].result ?? "", /^Sent nothing: this is a test run/);
  assert.ok(!fs.existsSync(path.join(root, "sent.txt")), "nothing reached Telegram");
  fs.rmSync(path.join(ws, "state"), { recursive: true }); // a real sandbox's test run never writes it (divert)

  setSecret("acme", "TELEGRAM_BOT_TOKEN", TOKEN, "desk");
  lists.length = 0;

  const morning = await go();
  assert.equal(morning.status, "completed", why(morning));
  assert.equal(fs.readFileSync(path.join(root, "sent.txt"), "utf8"), "AI wins a prize\nhttps://a.test/1\n");
  assert.deepEqual([envs["news-read"], envs.writer, envs["news-send"]], [[], [], ["TELEGRAM_BOT_TOKEN"]], "only the sender is given the token");

  const evening = await go();
  assert.equal(evening.status, "completed", why(evening));
  assert.match(lists[0], /2 new stories/);
  assert.match(lists[1], /0 new stories/);
  assert.match(fs.readFileSync(path.join(root, "sent.txt"), "utf8"), /Nothing new\.\n$/);

  fs.writeFileSync(path.join(root, "blocked"), "");
  const refused = await go();
  assert.equal(refused.status, "failed", why(refused));
  assert.match(why(refused), /Telegram refused message 1 of 1: Forbidden: bot was blocked by the user/);
  assert.ok(!why(refused).includes(TOKEN));
});
