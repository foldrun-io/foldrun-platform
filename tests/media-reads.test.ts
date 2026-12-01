// FOL-268 (owner, 25 Nov 2026: a job for the worker): the gateway queues an image or PDF block, the worker reads it.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";

delete process.env.FOLDRUN_DATABASE_URL;
const { readViaWorker, startMediaReads, resetMediaReadsForTests, sweepMediaReads, MEDIA_READS_PER_ACCOUNT } = await import("../src/media-reads.ts");
const { mediaToText, setMediaToTextForTests } = await import("../src/gateway-media.ts");

afterEach(() => {
  resetMediaReadsForTests();
  setMediaToTextForTests(null);
});

test("a block queued by the gateway is read by the worker and its text comes back", async () => {
  const seen: string[] = [];
  startMediaReads(async (tenant, bytes, o) => (seen.push(`${tenant}:${o.name}:${bytes.toString()}`), { text: `TEXT ${bytes.toString()}` }));
  const r = await readViaWorker("acme", Buffer.from("png-bytes"), { name: "image.png", deadlineMs: 5000 });
  assert.equal(r.text, "TEXT png-bytes");
  assert.deepEqual(seen, ["acme:image.png:png-bytes"]);
});

test("a worker's failure, or no worker at all within the deadline, is thrown — the block then goes as it was", async () => {
  startMediaReads(async () => {
    throw new Error("parser down");
  });
  await assert.rejects(readViaWorker("acme", Buffer.from("x"), { name: "image.png", deadlineMs: 5000 }), /parser down/);
  resetMediaReadsForTests();
  await assert.rejects(readViaWorker("acme", Buffer.from("x"), { name: "image.png", deadlineMs: 300 }), /not read in time/);
});

test("a caller that leaves cancels its block; past the account's limit a block is refused", async () => {
  const gone = new AbortController();
  const p = readViaWorker("acme", Buffer.from("x"), { name: "image.png", deadlineMs: 5000, signal: gone.signal });
  gone.abort();
  await assert.rejects(p, /went away|not read/);
  resetMediaReadsForTests();
  const waits = Array.from({ length: MEDIA_READS_PER_ACCOUNT }, () => readViaWorker("acme", Buffer.from("x"), { name: "image.png", deadlineMs: 400 }).catch(() => "timed out"));
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(readViaWorker("acme", Buffer.from("x"), { name: "image.png", deadlineMs: 400 }), /too many/);
  await Promise.all(waits);
  assert.equal(await sweepMediaReads(Date.now() + 60_000), 0, "the timed-out rows were already cancelled");
});

test("the gateway, which cannot read files itself, has the worker read them when the install says so", async () => {
  setMediaToTextForTests({ configured: () => false, viaWorker: () => true, slot: (_t, _a, fn) => fn() });
  startMediaReads(async (_t, bytes) => ({ text: `worker read ${bytes.toString()}` }));
  const png = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("png-bytes").toString("base64") } };
  const body = Buffer.from(JSON.stringify({ model: "m", messages: [{ role: "user", content: [png, { type: "text", text: "what does it say?" }] }] }));
  const out = await mediaToText("acme", body);
  assert.deepEqual([out.read, out.left], [1, 0]);
  assert.match(out.body.toString(), /worker read png-bytes/);
  assert.doesNotMatch(out.body.toString(), /"type":"image"/);
  // Not told a worker reads: left as it was, and said so.
  setMediaToTextForTests({ configured: () => false, viaWorker: () => false });
  const off = await mediaToText("acme", body);
  assert.deepEqual([off.read, off.left, off.body === body], [0, 1, true]);
});

test("the worker keeps only a block's first 200 KiB of text, and stops reading a block whose caller left", async () => {
  const { MEDIA_READ_TEXT_MAX } = await import("../src/media-reads.ts");
  startMediaReads(async () => ({ text: "x".repeat(MEDIA_READ_TEXT_MAX * 3) }));
  const r = await readViaWorker("acme", Buffer.from("pdf"), { name: "document.pdf", deadlineMs: 5000 });
  assert.equal(Buffer.byteLength(r.text), MEDIA_READ_TEXT_MAX);
  resetMediaReadsForTests();
  let aborted = false;
  startMediaReads((_t, _b, o) => new Promise((_res, no) => o.signal.addEventListener("abort", () => ((aborted = true), no(new Error("stopped"))))));
  const gone = new AbortController();
  const p = readViaWorker("acme", Buffer.from("x"), { name: "image.png", deadlineMs: 10_000, signal: gone.signal });
  await new Promise((r) => setTimeout(r, 100));
  gone.abort();
  await assert.rejects(p);
  await new Promise((r) => setTimeout(r, 2500));
  assert.ok(aborted, "the worker's read was stopped");
});

test("foldrun_extract's rows (FOL-519): lang and ocr reach the worker; the parser's facts, or its refusal's code and status, come back; a gateway block sends none", async () => {
  const { MediaReadFailed, MediaReadTooLarge, MEDIA_READ_RAW_MAX } = await import("../src/media-reads.ts");
  const seen: unknown[] = [];
  startMediaReads(async (_t, _b, o) => (seen.push([o.lang, o.ocr]), { text: "doc", kind: "pdf", format: "pdf", pages: 3, seconds: undefined, truncated: true, warnings: ["w1", 7 as unknown as string] }));
  const r = await readViaWorker("acme", Buffer.from("pdf"), { name: "a.pdf", deadlineMs: 5000, lang: "fa", ocr: "always" });
  assert.deepEqual(r, { text: "doc", kind: "pdf", format: "pdf", pages: 3, truncated: true, warnings: ["w1"] }, "facts back, bounded (a non-text warning dropped)");
  await readViaWorker("acme", Buffer.from("png"), { name: "image.png", deadlineMs: 5000 });
  assert.deepEqual(seen, [["fa", "always"], [undefined, undefined]], "a gateway call's block sends no options");
  resetMediaReadsForTests();
  // A refusal: an error with code and status (an ExtractError) is written back as such.
  startMediaReads(async () => {
    throw Object.assign(new Error("this account already has 3 extractions running"), { status: 429, code: "too_many_running" });
  });
  const e = await readViaWorker("acme", Buffer.from("x"), { name: "a.pdf", deadlineMs: 5000 }).catch((x: unknown) => x);
  assert.ok(e instanceof MediaReadFailed);
  assert.deepEqual([e.message, e.code, e.status], ["this account already has 3 extractions running", "too_many_running", 429]);
  resetMediaReadsForTests();
  // A worker that writes only the text (an older one): no facts.
  startMediaReads(async () => ({ text: "plain" }));
  assert.deepEqual(await readViaWorker("acme", Buffer.from("x"), { name: "a.pdf", deadlineMs: 5000 }), { text: "plain" });
  // Bytes whose base64 would pass the row limit are never queued.
  await assert.rejects(readViaWorker("acme", Buffer.alloc(MEDIA_READ_RAW_MAX + 1), { name: "big.pdf", deadlineMs: 300 }), MediaReadTooLarge);
});
