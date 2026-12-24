// The News to Telegram starter: what the form accepts, that the files pass
// `foldrun check`, and the two programs run under python3 with the network
// replaced: every kind of Google Sheet link, a private sheet told from a
// missing one, the chat found once, long digests cut, links remembered, and
// the token in no output whatever goes wrong.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { checkFiles } from "../../foldrun-core/src/deploy.ts";
import { parseFlow } from "../../foldrun-core/src/store.ts";
import { newsStarterFiles, newsStarterOptions } from "../src/news-starter.ts";

const FORM = { sites: "example.com\nhttps://news.example.org/fa", keywords: "AI, هوش مصنوعی", times: ["18:00", "08:00"], timezone: "Asia/Tehran" };
const files = newsStarterFiles("news", newsStarterOptions(FORM));
const TOKEN = "123456789:AAfakefakefakefakefakefakefakefakefak";

test("the form: sites, sheet links, times and zone are read, and refusals say what to change", () => {
  const o = newsStarterOptions(FORM);
  assert.deepEqual(o.sites, ["https://example.com/", "https://news.example.org/fa"]);
  assert.deepEqual(o.keywords, ["AI", "هوش مصنوعی"]);
  assert.equal(o.schedule, "0 8,18 * * *");
  const no = (patch: object, re: RegExp) => assert.throws(() => newsStarterOptions({ ...FORM, ...patch }), (e: Error & { status?: number }) => re.test(e.message) && e.status === 400);
  no({ sites: "" }, /at least one site/);
  no({ sites: "not-a-site" }, /item 1 .* not a web address/);
  no({ sites: "file:///etc/passwd" }, /not a web address/);
  no({ sites: "https://docs.google.com/document/d/abc/edit" }, /Google link, but not to a sheet/);
  no({ times: [] }, /one to six times/);
  no({ times: ["08:00", "18:30"] }, /same minutes/);
  no({ timezone: "Tehran" }, /timezone/);
  for (const bad of [null, undefined, "x", 3]) assert.throws(() => newsStarterOptions(bad));
});

test("the files pass foldrun check with no errors, and the token's agent never reads the open web", () => {
  const errors = checkFiles(files).filter((f) => f.level === "error");
  assert.deepEqual(errors, []);
  const flow = files.find((f) => f.path === "flows/news.md")!.content;
  const steps = parseFlow("news.md", flow).steps;
  assert.deepEqual(steps.map((s) => s.agent), ["news-sender", "news-reader", "news-writer", "news-sender"]);
  const holders = files.filter((f) => f.path.startsWith("agents/") && f.content.includes("TELEGRAM_BOT_TOKEN"));
  assert.deepEqual(holders.map((f) => f.path), ["agents/news-sender/agent.md"]);
  assert.match(holders[0].content, /network: \[api\.telegram\.org\]/);
  assert.ok(!files.some((f) => f.content.includes("__NAME__")));
});

/** Run a program with urlopen replaced by the harness's `answer(url, body)`. */
function run(which: "read" | "send", harness: string, opts: { files?: Record<string, string>; input?: string; token?: string; dir?: string; call?: string } = {}) {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-news-"));
  const all = opts.dir ? {} : Object.fromEntries(files.map((f) => [f.path, f.content]));
  for (const [p, content] of Object.entries({ ...all, ...opts.files })) {
    const full = path.join(dir, "workspace", p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const prelude = `
import importlib.util, io, json, sys
from email.message import Message
from urllib.error import HTTPError, URLError
spec = importlib.util.spec_from_file_location("prog", "workspace/tools/news-${which}/run.py")
prog = importlib.util.module_from_spec(spec); spec.loader.exec_module(prog)
CALLS = []
class Res(io.BytesIO):
    def __init__(self, url, kind, body):
        super().__init__(body if isinstance(body, bytes) else body.encode()); self.url = url
        self.headers = Message(); self.headers["Content-Type"] = kind
    def geturl(self): return self.url
def http(url, code, body="{}"): return HTTPError(url, code, "x", Message(), io.BytesIO(body.encode()))
def urlopen(req, timeout=None):
    body = json.loads(req.data) if req.data else None
    CALLS.append((req.full_url, body)); got = answer(req.full_url, body)
    if isinstance(got, Exception): raise got
    return got
prog.urlopen = urlopen; prog.time = type("T", (), {"sleep": staticmethod(lambda s: CALLS.append(("sleep", s)))}) if hasattr(prog, "time") else None
sys.argv = ["run.py"]
`;
  const r = spawnSync("python3", ["-c", `${prelude}\n${harness}\n${opts.call ?? "prog.main()"}`], {
    cwd: dir,
    input: opts.input ?? "",
    encoding: "utf8",
    env: { PATH: process.env.PATH, PYTHONIOENCODING: "utf-8", ...(opts.token === undefined ? {} : { TELEGRAM_BOT_TOKEN: opts.token }) } as unknown as NodeJS.ProcessEnv,
  });
  return { dir, code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
}

test("every kind of Google Sheet link becomes the address of its rows, tab included", () => {
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  const pub = "2PACX-1vAbCdEfGh";
  const want: Record<string, string> = {
    [`https://docs.google.com/spreadsheets/d/${id}/edit#gid=42`]: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=42`,
    [`https://docs.google.com/spreadsheets/d/${id}/edit?gid=7#gid=7`]: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=7`,
    [`https://docs.google.com/spreadsheets/d/${id}/edit?usp=sharing#gid=9&range=A1`]: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=9`,
    [`https://docs.google.com/spreadsheets/d/${id}/edit?usp=sharing`]: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`,
    [`https://docs.google.com/spreadsheets/u/0/d/${id}/edit`]: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`,
    [`https://docs.google.com/spreadsheets/d/e/${pub}/pubhtml`]: `https://docs.google.com/spreadsheets/d/e/${pub}/pub?output=csv`,
    [`https://docs.google.com/spreadsheets/d/e/${pub}/pubhtml?gid=5&single=true`]: `https://docs.google.com/spreadsheets/d/e/${pub}/pub?output=csv&single=true&gid=5`,
    [`https://docs.google.com/spreadsheets/d/e/${pub}/pub?output=csv`]: `https://docs.google.com/spreadsheets/d/e/${pub}/pub?output=csv`,
  };
  const r = run("read", "", { call: `print(json.dumps([prog.sheet_csv(u) for u in ${JSON.stringify(Object.keys(want))}]))` });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), Object.values(want));
});

const SHEET = `- https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0`;
const sheet = (answer: string, link = SHEET) => run("read", `def answer(url, body):\n    ${answer}`, { files: { "knowledge/news-sites.md": link } });

test("a private sheet, a missing one, a deleted tab and a wrong link each say their own cause", () => {
  const PRIVATE = /sheet is private/i;
  for (const a of ['return Res("https://accounts.google.com/ServiceLogin", "text/html", "<html>")', "return http(url, 401)", "return http(url, 403)"]) {
    const r = sheet(a);
    assert.equal(r.code, 1);
    assert.match(r.err, PRIVATE, a);
  }
  const others: [string, RegExp, string?][] = [
    ["return http(url, 404)", /no Google Sheet at that link/],
    ["return http(url, 400)", /tab \(gid\)/],
    ["return http(url, 503)", /error 503/],
    ['return URLError("Tunnel connection failed: 403 Forbidden")', /could not be reached/],
    ['return Res(url, "text/html", "<html>gone</html>")', /web page and not the sheet's rows/],
    ['return Res(url, "text/csv", "name\\nno address")', /hold no site address/],
    ["return http(url, 500)", /cut short/, "- https://docs.google.com/spreadsheets/d/short/edit"],
  ];
  for (const [a, re, link] of others) {
    const r = sheet(a, link);
    assert.equal(r.code, 1);
    assert.match(r.err, re, a);
    assert.doesNotMatch(r.err, /private|shared/i, `${a} is not called private`);
  }
});

const WEB = `
def answer(url, body):
    if "docs.google.com" in url: return Res(url, "text/csv", "site,keyword\\nhttps://a.test,هوش مصنوعي\\nb.test,\\nhttps://down.test,")
    if url.rstrip("/") == "https://a.test": return Res(url, "text/html", '<link rel="alternate" type="application/rss+xml" href="/feed"><a href="/x">menu</a>')
    if url == "https://a.test/feed": return Res(url, "application/rss+xml", '<?xml version="1.0"?><rss><channel><item><title>خبر هوش مصنوعی امروز</title><link>https://a.test/1?utm_source=rss</link></item><item><title>He said nothing at all</title><link>https://a.test/2</link></item></channel></rss>')
    if "b.test" in url: return Res(url, "text/html", '<a href="/ai">A new AI model was released this morning</a><a href="/w">The weather is said to be fine today</a><a href="https://other.test/z">Another AI story on a different site</a>')
    return http(url, 500)
`;

test("the reader takes sites and keywords from the sheet, matches them, and leaves out what was sent", () => {
  const opts = { files: { "knowledge/news-sites.md": SHEET, "knowledge/news-keywords.md": "- AI\n" } };
  const first = run("read", WEB, opts);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /Read 2 of 3 sites\. 2 new stories/);
  assert.match(first.out, /https:\/\/a\.test\/1/);
  assert.match(first.out, /https:\/\/b\.test\/ai/);
  assert.doesNotMatch(first.out, /a\.test\/2|b\.test\/w|other\.test/, "'AI' is not found inside 'said'");
  assert.match(first.out, /https:\/\/down\.test: the site answered with error 500/);
  const evening = run("read", WEB, { files: { ...opts.files, "state/news-sent.json": JSON.stringify(["//a.test/1"]) } });
  assert.match(evening.out, /1 new stories/);
  assert.doesNotMatch(evening.out, /a\.test\/1/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first.dir, "workspace/state/news-offered.json"), "utf8")).sort(), ["//a.test/1", "//b.test/ai"]);
  const none = run("read", "def answer(url, body): return http(url, 500)");
  assert.equal(none.code, 1);
  assert.match(none.err, /None of the 2 sites could be read/);
});

test("old stories are left out, and a site with many does not crowd the others out", () => {
  const item = (n: string, date: string) => `<item><title>Story ${n}</title><link>https://x.test/${n}</link><pubDate>${date}</pubDate></item>`;
  const now = new Date().toUTCString();
  const feeds = {
    "https://many.test/": Array.from({ length: 30 }, (_, i) => item(`many${i}`, now)).join(""),
    "https://few.test/": item("few", new Date().toISOString()) + item("stale", "Mon, 06 Jan 2020 08:00:00 GMT") + item("odd", "yesterday"),
  };
  const r = run("read", `FEEDS = ${JSON.stringify(feeds)}\ndef answer(url, body): return Res(url, "application/rss+xml", "<rss><channel>" + FEEDS[url] + "</channel></rss>")`, {
    files: { "knowledge/news-sites.md": "- https://many.test/\n- https://few.test/\n", "knowledge/news-keywords.md": "" },
  });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([...r.out.matchAll(/^Story (\w+)$/gm)].slice(0, 4).map((m) => m[1]), ["many0", "few", "many1", "odd"]);
  assert.match(r.out, /10 new stories/, "8 at most from one site, and none from 2020");
});

const BOT = (extra = "") => `
def answer(url, body):
    ok = lambda v: Res(url, "application/json", json.dumps({"ok": True, "result": v}))
    no = lambda code, words, **p: http(url, code, json.dumps({"ok": False, "description": words, "parameters": p}))
    method = url.rsplit("/", 1)[1]
${extra}
    if method == "getMe": return ok({"username": "my_news_bot"})
    if method == "getUpdates": return ok([{"message": {"chat": {"id": -5, "type": "group"}}}, {"message": {"chat": {"id": 77, "type": "private"}}}, {"message": {"chat": {"id": 88, "type": "private"}}}])
    return ok({})
`;
const SHOW = "\ntry:\n    prog.main()\nfinally:\n    print(json.dumps([(u.rsplit('/', 1)[-1], b) for u, b in CALLS]))";
const send = (extra: string, text: string, more: Parameters<typeof run>[2] = {}) => run("send", BOT(extra), { token: TOKEN, input: JSON.stringify({ text }), call: SHOW, ...more });
const calls = (r: { out: string }) => JSON.parse(r.out.trim().split("\n").at(-1)!) as [string, { chat_id?: number; text?: string }][];

test("the sender finds the chat once, keeps it, and remembers the links it sent", () => {
  const r = send("", "خبر\nhttps://a.test/1?utm_source=rss\n");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(calls(r).map(([m]) => m), ["getMe", "getUpdates", "sendMessage"]);
  assert.equal(calls(r)[2][1].chat_id, 77, "the first private chat, never the group");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, "workspace/state/news-sent.json"), "utf8")), ["//a.test/1"]);
  const again = send("", "again", { dir: r.dir });
  assert.deepEqual(calls(again).map(([m]) => m), ["getMe", "sendMessage"], "the kept chat is used");
});

test("a kept chat that refuses is never swapped for the next person who wrote to the bot", () => {
  const kept = { files: { "state/telegram-chat.json": '{"chat_id": 55}' } };
  const cases: [number, string, RegExp][] = [
    [403, "Forbidden: bot was blocked by the user", /blocked by the user\. Open https:\/\/t\.me\/my_news_bot in Telegram, unblock the bot, press Start/],
    [400, "Bad Request: chat not found", /chat not found\. Open https:\/\/t\.me\/my_news_bot in Telegram, press Start/],
    [400, "Bad Request: message text is empty", /message text is empty\.\s*$/m],
  ];
  for (const [code, words, re] of cases) {
    const r = send(`    if method == "sendMessage": return no(${code}, "${words}")`, "digest", kept);
    assert.equal(r.code, 1, words);
    assert.match(r.err, re);
    assert.doesNotMatch(r.err, /Nobody has pressed/);
    assert.deepEqual(calls(r).map(([m, b]) => [m, b?.chat_id]), [["getMe", undefined], ["sendMessage", 55]], "one try, to the owner alone");
    assert.equal(fs.readFileSync(path.join(r.dir, "workspace/state/telegram-chat.json"), "utf8"), '{"chat_id": 55}');
  }
  const broken = send("", "digest", { files: { "state/telegram-chat.json": "{" } });
  assert.equal(broken.code, 1);
  assert.match(broken.err, /cannot be read, so nothing was sent/);
  assert.deepEqual(calls(broken).map(([m]) => m), ["getMe"]);
});

test("a long digest is cut at 4096 units between lines, and nothing is lost", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `خبر شماره ${i} 📰 ${"ا".repeat(30)}`);
  const long = [...lines, "ب".repeat(9000)].join("\n");
  const r = send("", long);
  assert.equal(r.code, 0, r.err);
  const texts = calls(r).filter(([m]) => m === "sendMessage").map(([, b]) => b.text!);
  assert.ok(texts.length > 3);
  for (const t of texts) assert.ok(t.length <= 4096, `${t.length}`);
  assert.equal(texts.join("").replace(/\n/g, ""), long.replace(/\n/g, ""));
});

test("Telegram's own words are reported, and the token never is", () => {
  const cases: [string, RegExp][] = [
    ['    if method == "getMe": return no(401, "Unauthorized")', /does not know this bot token: Unauthorized/],
    ['    if method == "getUpdates": return ok([])', /press Start.*|t\.me\/my_news_bot/],
    ['    if method == "getUpdates": return no(409, "Conflict: can\'t use getUpdates method while webhook is active")', /webhook is active/],
    ['    if method == "sendMessage": return no(403, "Forbidden: bot was blocked by the user")', /blocked by the user/],
    [`    return URLError("no route to " + url)`, /Could not reach Telegram: .*\[token\]/],
  ];
  for (const [extra, re] of cases) {
    const r = send(extra, "hi", { call: "prog.main()" });
    assert.equal(r.code, 1, extra);
    assert.match(r.err, re);
    assert.ok(!r.all.includes(TOKEN), `${extra}: the token is in the output`);
  }
  const slow = send('    if method == "sendMessage" and len(CALLS) == 3: return no(429, "Too Many Requests", retry_after=3)', "hi", { call: "prog.main(); print(CALLS[3])" });
  assert.equal(slow.code, 0, slow.err);
  assert.match(slow.out, /'sleep', 3/);
});

test("a token of the wrong shape is described, never shown, and Telegram is not called", () => {
  const cases: [string | undefined, RegExp][] = [
    [undefined, /is not set/],
    ["/run/secrets/telegram-wrapper.json", /holds a file path .* another type of secret/],
    ["https://api.telegram.org/bot-secret-part", /holds a web address/],
    ["@my_secret_bot", /bot's name/],
    ["123456789: AAfakefakefakefakefakefakefakefakefak", /spaces or line breaks/],
    ["AAfakefakefakefakefakefakefakefakefak", /no colon/],
    ["123456789:AAfake", /cut short/],
    ["${TELEGRAM_BOT_TOKEN}", /limited to certain sites.*Enter it again in the Finish setup card/],
  ];
  for (const [token, re] of cases) {
    const r = send("", "hi", { token, call: "try:\n    prog.main()\nfinally:\n    print(len(CALLS), 'calls')" });
    assert.equal(r.code, 1);
    assert.match(r.err, re);
    assert.match(r.out, /^0 calls/m);
    if (token && !token.startsWith("$")) assert.ok(!r.all.includes(token), `${token} shown`);
  }
});

test("a story that fits is never cut: messages end at empty lines, and a headline keeps its link", () => {
  const story = (i: number) => `خبر ${i} ${"ا".repeat(300 + (i % 7) * 40)}\nhttps://a.test/${i}`;
  const stories = Array.from({ length: 40 }, (_, i) => story(i));
  const texts = (text: string) => calls(send("", text)).filter(([m]) => m === "sendMessage").map(([, b]) => b.text!);
  const sent = texts(stories.join("\n\n"));
  assert.ok(sent.length > 3 && sent.every((t) => t.length <= 4096));
  assert.deepEqual(sent.flatMap((t) => t.split("\n\n")), stories, "every story is whole");
  // A writer that left no empty lines: still no link without its headline.
  for (const t of texts(stories.join("\n"))) assert.doesNotMatch(t, /^https:/);
});

test("--check finds the chat before anything is read, sends nothing, and says who has not pressed Start", () => {
  const check = `\nsys.argv.append("--check")${SHOW}`;
  const ok = send("", "", { call: check });
  assert.equal(ok.code, 0, ok.err);
  assert.deepEqual(calls(ok).map(([m]) => m), ["getMe", "getUpdates"]);
  const nobody = send('    if method == "getUpdates": return ok([])', "", { call: check });
  assert.equal(nobody.code, 1);
  assert.match(nobody.err, /Nobody has pressed Start/);
});

test("sites that could not be read are handed to the writer by domain, six at most, and it is told to name them", () => {
  const list = (n: number) => ["https://ok.test/", ...Array.from({ length: n }, (_, i) => `https://www.down${i}.test/news`)].map((s) => `- ${s}`).join("\n");
  const read = (n: number) => run("read", `def answer(url, body): return Res(url, "application/rss+xml", "<rss><channel><item><title>x</title><link>https://ok.test/1</link></item></channel></rss>") if "ok.test" in url else http(url, 503)`, { files: { "knowledge/news-sites.md": list(n), "knowledge/news-keywords.md": "" } });
  assert.match(read(2).out, /^Name these sites at the end: down0\.test, down1\.test$/m);
  assert.match(read(8).out, /^Name these sites at the end: down0\.test, down1\.test, down2\.test, down3\.test, down4\.test, down5\.test and 2 more$/m);
  assert.doesNotMatch(read(0).out, /Name these sites/);
  assert.match(files.find((f) => f.path === "agents/news-writer/agent.md")!.content, /Name each site given there/);
});
