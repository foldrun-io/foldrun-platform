// The News to Telegram starter through the real runner: its commands run as
// the sandbox would run them (cwd, stdin, env), the network replaced by a
// site and a Telegram that write down what they are asked, and the model step
// by a stand-in. Proves the steps fit together: nothing is read before somebody pressed
// Start, the digest and nothing else reaches Telegram, a quiet day ends well
// and sends nothing, only the sender holds the token, and a refused message fails the run with Telegram's words.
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
    if "down.test" in url:
        raise HTTPError(url, 503, "x", Message(), None)
    if "api.telegram.org" not in url:
        return res("application/rss+xml", '<rss><channel><item><title>AI wins a prize</title><link>https://a.test/1</link></item><item><title>AI story the writer leaves out</title><link>https://a.test/2</link></item></channel></rss>')
    method = url.rsplit("/", 1)[1]
    if method == "sendMessage":
        if os.path.exists("${path.join(root, "blocked")}"):
            raise HTTPError(url, 403, "x", Message(), io.BytesIO(json.dumps({"ok": False, "description": "Forbidden: bot was blocked by the user"}).encode()))
        open("${path.join(root, "sent.txt")}", "a").write(body["text"] + "\\n")
    out = {"getMe": {"username": "b"}, "getUpdates": [] if os.path.exists("${path.join(root, "nobody")}") else [{"message": {"chat": {"id": 7, "type": "private"}}}]}.get(method, {})
    return res("application/json", json.dumps({"ok": True, "result": out}))
urllib.request.urlopen = urlopen
`;

const envs: Record<string, string[]> = {};
const lists: string[] = [];
let story = "AI wins a prize\nhttps://a.test/1";
/** What the last command was handed: its stdin, and every earlier step's output. */
let handed = { stdin: "", previous: "" };
const fake: Fake = async (args) => {
  const { input, env, emit } = args;
  const done = (o: object) => ({ status: "completed", costUsd: 0, usage: null, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 1 }, ...o }) as never;
  const name = input.command ? path.basename(path.dirname(input.command.split(" ")[1])) : "writer";
  envs[name] = Object.keys(env).filter((k) => env[k] === TOKEN);
  if (!input.command) {
    lists.push(input.prompt);
    const text = input.prompt.includes("https://a.test/1") ? story : "Nothing new.";
    return done({ result: JSON.stringify({ text }), data: { text } });
  }
  emit("info", `run: ${input.command}`, { commandStarted: true });
  handed = { stdin: input.commandStdin ?? "", previous: input.commandFiles?.previous ?? "" };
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
  assert.deepEqual(preview.steps[2].data, { text: "AI wins a prize\nhttps://a.test/1" });
  assert.match(preview.steps[3].result ?? "", /^Sent nothing: this is a test run/);
  assert.ok(!fs.existsSync(path.join(root, "sent.txt")), "nothing reached Telegram");
  fs.rmSync(path.join(ws, "state"), { recursive: true }); // a real sandbox's test run never writes it (divert)

  setSecret("acme", "TELEGRAM_BOT_TOKEN", TOKEN, "desk");
  lists.length = 0;
  for (const k of Object.keys(envs)) delete envs[k];

  // Nobody has pressed Start: it ends before a site is read or a model is called.
  fs.writeFileSync(path.join(root, "nobody"), "");
  const early = await go();
  assert.equal(early.status, "failed", why(early));
  assert.match(why(early), /Nobody has pressed Start in the bot/);
  assert.deepEqual([envs["news-read"], envs.writer, lists.length], [undefined, undefined, 0]);
  fs.rmSync(path.join(root, "nobody"));

  const morning = await go();
  assert.equal(morning.status, "completed", why(morning));
  assert.equal(fs.readFileSync(path.join(root, "sent.txt"), "utf8"), "AI wins a prize\nhttps://a.test/1\n");
  assert.match(handed.previous, /Telegram is ready[\s\S]*2 new stories/, "the earlier steps' words are there to be mixed up");
  assert.deepEqual(JSON.parse(handed.stdin), { text: story }, "the sender gets the writer's text alone");
  assert.deepEqual([envs["news-read"], envs.writer, envs["news-send"]], [[], [], ["TELEGRAM_BOT_TOKEN"]], "only the sender is given the token");

  const evening = await go();
  assert.equal(evening.status, "completed", why(evening));
  assert.match(lists[0], /2 new stories/);
  assert.match(lists[1], /0 new stories/);
  assert.match(evening.steps.at(-1)!.result ?? "", /^Sent nothing: there is no new story/);
  assert.equal(fs.readFileSync(path.join(root, "sent.txt"), "utf8"), "AI wins a prize\nhttps://a.test/1\n", "a quiet day sends no message");

  // A long digest: every message ends at a story's end, and the stories arrive whole.
  fs.rmSync(path.join(ws, "state/news-sent.json"));
  fs.rmSync(path.join(root, "sent.txt"));
  const stories = Array.from({ length: 30 }, (_, i) => `Story ${i} ${"x".repeat(300)}\nhttps://a.test/s${i}`);
  story = stories.join("\n\n");
  const long = await go();
  assert.equal(long.status, "completed", why(long));
  assert.match(long.steps.at(-1)!.result ?? "", /^Sent 3 messages/);
  const lines = fs.readFileSync(path.join(root, "sent.txt"), "utf8").trimEnd().split("\n").filter(Boolean);
  assert.deepEqual(lines, stories.flatMap((s) => s.split("\n")));

  // A site that cannot be read reaches the writer by its name.
  fs.writeFileSync(path.join(ws, "knowledge/news-sites.md"), "- https://a.test\n- https://www.down.test/news\n");
  const partly = await go();
  assert.equal(partly.status, "completed", why(partly));
  assert.match(lists.at(-1)!, /Name these sites at the end: down\.test\n/);
  // Nothing new, and a site down: no message, but the run's own result says so.
  assert.equal(partly.steps.at(-1)!.result?.trim(), "Sent nothing: there is no new story. These sites could not be read: down.test.");
  assert.equal(fs.readFileSync(path.join(root, "sent.txt"), "utf8").includes("down.test"), false);

  // Stories, and a writer that gave no text: a failure, and said.
  fs.rmSync(path.join(ws, "state/news-sent.json"));
  story = "";
  const lost = await go();
  assert.equal(lost.status, "failed", why(lost));
  assert.match(why(lost), /There is no digest to send: it is empty/);
  story = "AI wins a prize\nhttps://a.test/1";

  fs.writeFileSync(path.join(root, "blocked"), "");
  const refused = await go();
  assert.equal(refused.status, "failed", why(refused));
  assert.match(why(refused), /Telegram refused message 1 of 1: Forbidden: bot was blocked by the user/);
  assert.ok(!why(refused).includes(TOKEN));
});
