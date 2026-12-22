import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GALLERY } from "../src/gallery.ts";

const program = GALLERY.find(t => t.name === "web")!.extra!.find(f => f.file === "web/browse.mjs")!.content;
const bounds = program.slice(program.indexOf("const operationTimeout ="), program.indexOf("const watched ="));
const helpers = program.slice(program.indexOf("function uploadFile("), program.indexOf("function insideWorkspace("));
function uploads(limit?: string, transfer?: unknown) {
  return new Function("fs", "path", "process", "insideWorkspace", "nativeOptions", "DataTransfer",
    "const deadline = Infinity;\n" + bounds + helpers + "\nreturn { uploadFile, setUpload };")(fs, path, { env: { FOLDRUN_BROWSER_UPLOAD_MAX_MIB: limit } },
    (file: string) => file, () => ({ timeout: 10000 }), transfer);
}

test("upload permits the limit and reports both sizes above it", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-limit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "reel.mp4");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 2 ** 30 + 1);
  assert.throws(() => uploads().uploadFile(file, "upload"), /1073741825 bytes.*1024 MiB.*1073741824 bytes/);
  fs.truncateSync(file, 2 ** 20);
  assert.equal(uploads("1").uploadFile(file, "upload").size, 2 ** 20);
  fs.truncateSync(file, 2 ** 20 + 1);
  assert.throws(() => uploads("1").uploadFile(file, "upload"), /1048577 bytes.*1 MiB/);
});

test("small vendor uploads keep the buffer path and Playwright servers receive paths", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-small-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "photo.jpg");
  fs.writeFileSync(file, "small");
  const { uploadFile, setUpload } = uploads();
  const chooser = { setFiles: (arg: unknown) => arg };
  assert.deepEqual(await setUpload(chooser, uploadFile(file, "upload"), true, {}),
    { name: "photo.jpg", mimeType: "", buffer: Buffer.from("small") });
  fs.truncateSync(file, 64 * 2 ** 20);
  assert.equal(await setUpload(chooser, uploadFile(file, "upload"), false, {}), file);
});

test("large CDP uploads stop on a stalled chunk without assigning the file", { timeout: 3000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-timeout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "reel.mp4");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 50 * 2 ** 20);
  const { uploadFile, setUpload } = uploads();
  let chunks = 0, assigned = false, disposed = false;
  const input = {
    async evaluateHandle() {
      return {
        evaluate() { chunks++; return new Promise(() => {}); },
        async dispose() { disposed = true; },
      };
    },
    async evaluate() { assigned = true; },
  };
  await assert.rejects(setUpload({ element: () => input }, uploadFile(file, "upload"), true, { timeout: 200 }),
    { name: "TimeoutError" });
  assert.equal(chunks, 1);
  assert.ok(disposed);
  assert.ok(!assigned);
});

for (const [name, type] of [["reel.mp4", "video/mp4"], ["track.MP3", "audio/mpeg"]])
test("large CDP uploads use bounded chunks and deliver the complete file once for " + name, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-chunks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, name);
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 64 * 2 ** 20 - 4);
  fs.appendFileSync(file, "tail");
  class Transfer {
    files: File[] = [];
    items = { add: (file: File) => this.files.push(file) };
  }
  const { uploadFile, setUpload } = uploads(undefined, Transfer);
  const events: string[] = [];
  const blobs: Blob[] = [];
  let disposed = false;
  const parts = {
    async evaluate(fn: (parts: Blob[], data: string) => void, data: string) {
      assert.ok(data.length <= 4 * Math.ceil(2 ** 20 / 3));
      fn(blobs, data);
    },
    async dispose() { disposed = true; },
  };
  const input = {
    files: [] as File[],
    dispatchEvent(event: Event) { events.push(event.type); },
    async evaluateHandle() { return parts; },
    async evaluate(fn: Function, args: { parts: unknown }) {
      assert.equal(args.parts, parts);
      fn(this, { ...args, parts: blobs });
    },
  };
  // The pieces arriving whole is under test, not speed: a loaded CI machine took 10.1 s (dev deploy 50891523945).
  await setUpload({ element: () => input }, uploadFile(file, "upload"), true, { timeout: 120_000 });
  assert.ok(disposed);
  assert.deepEqual(events, ["input", "change"]);
  const [result] = input.files;
  assert.equal(result.size, 64 * 2 ** 20);
  assert.equal(result.type, type);
  assert.equal(await result.slice(-4).text(), "tail");
});

const pw = process.env.FOLDRUN_TEST_PLAYWRIGHT;
test("CDP chooser receives a small file and a 64 MiB reel across chunk boundaries", {
  skip: !pw && "set FOLDRUN_TEST_PLAYWRIGHT", timeout: 120_000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-cdp-"));
  const { chromium } = createRequire(path.resolve(pw!, "package.json"))("playwright");
  const profile = path.join(root, "profile");
  const context = await chromium.launchPersistentContext(profile, { channel: "chromium", args: ["--remote-debugging-port=0"] });
  t.after(async () => {
    await context.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const port = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  t.after(() => browser.close());
  const page = await browser.newPage();
  const { uploadFile, setUpload } = uploads();
  for (const size of [8, 64 * 2 ** 20]) {
    const file = path.join(root, "reel.mp4");
    fs.writeFileSync(file, "head");
    fs.truncateSync(file, size - 4);
    fs.appendFileSync(file, "tail");
    if (size > 8) {
      const fd = fs.openSync(file, "r+");
      fs.writeSync(fd, "edge", 2 ** 20 - 2);
      fs.closeSync(fd);
    }
    await page.setContent('<input type=file oninput="this.dataset.events=\'input\'" onchange="this.dataset.events+=\',change\'">');
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("input")]);
    await setUpload(chooser, uploadFile(file, "upload"), true, { timeout: 60000 });
    fs.unlinkSync(file);
    assert.deepEqual(await page.locator("input").evaluate(async (input: HTMLInputElement) => {
      const f = input.files![0];
      return [input.dataset.events, f.name, f.type, f.size, await f.slice(0, 4).text(),
        await f.slice(2 ** 20 - 2, 2 ** 20 + 2).text(), await f.slice(-4).text()];
    }), ["input,change", "reel.mp4", "video/mp4", size, "head", size > 8 ? "edge" : "", "tail"]);
  }
});

// Prod, 21 Dec 2026 (run-mxxevn0t-bs0v): a live session's Chrome runs in the
// step, on the same machine as the file, but connecting to it without
// isLocal made Playwright send the bytes and refuse a 64 MB reel ("Cannot
// transfer files larger than 50Mb to a browser not co-located with the
// server"). Proven against Chrome with playwright-core 1.63.0: refused
// without isLocal, all 67,108,864 bytes delivered with it.
test("a live session's Chrome is connected as local, so it reads an upload from its own disk at any size", () => {
  // The attach and the launch of a live session, and an engine started in
  // the step (lightpanda); closeLive's connection only closes, no upload.
  const local = [...program.matchAll(/chromium\.connectOverCDP\((info\.endpoint|endpoint|`http:\/\/127\.0\.0\.1:\$\{port\}`),\s*\{([^}]*)\}/g)]
    .filter(([, , options]) => !/timeout:\s*5_000\s*$/.test(options.trim()) || /isLocal/.test(options));
  assert.equal(local.length, 3, local.map(m => m[0]).join("\n"));
  for (const [, , options] of local) assert.match(options, /isLocal:\s*true/);
  // A vendor's browser is another machine: never local.
  assert.match(program, /chromium\.connectOverCDP\(viaDoorWs\(plan\.ws\),\s*\{\s*timeout/);
});
