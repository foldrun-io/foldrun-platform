import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mediaToText, setMediaToTextForTests, MEDIA_BLOCKS_MAX, MEDIA_TEXT_BYTES, MEDIA_BODY_MAX } from "../src/gateway-media.ts";

afterEach(() => setMediaToTextForTests(null));

const png = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("png-bytes").toString("base64") } };
const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from("pdf-bytes").toString("base64") } };

test("FOL-268: image and PDF blocks, in turns and tool results, become their text", async () => {
  const seen: string[] = [];
  setMediaToTextForTests({ configured: () => true, extract: async (_t, b, o) => (seen.push(`${o.name}:${b.toString()}`), { text: `text of ${b.toString()}` }) });
  const body = Buffer.from(JSON.stringify({ model: "m", messages: [
    { role: "user", content: [{ type: "text", text: "look" }, png] },
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [pdf] }] },
  ] }));
  const out = await mediaToText("acme", body);
  assert.equal(out.read, 2);
  assert.equal(out.left, 0);
  assert.deepEqual(seen.sort(), ["document.pdf:pdf-bytes", "image.png:png-bytes"]);
  const j = JSON.parse(out.body.toString());
  assert.equal(j.messages[0].content[1].type, "text");
  assert.match(j.messages[0].content[1].text, /read by OCR by foldrun[\s\S]*text of png-bytes\n\[end of the image\]/);
  assert.match(j.messages[2].content[0].content[0].text, /attached PDF[\s\S]*text of pdf-bytes/);
});

test("FOL-268: a block that cannot be read goes as it was; no extraction leaves the body alone", async () => {
  setMediaToTextForTests({ configured: () => true, extract: async () => { throw new Error("parser down"); } });
  const body = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [png] }] }));
  const out = await mediaToText("acme", body);
  assert.deepEqual([out.read, out.left], [0, 1]);
  assert.equal(out.body, body);
  setMediaToTextForTests({ configured: () => false, extract: async () => ({ text: "x" }) });
  const off = await mediaToText("acme", body);
  // Nothing it may reach to read them: sent as they were, and counted as left so the header says so (FOL-268).
  assert.deepEqual([off.read, off.left, off.body === body], [0, 1, true]);
  // URL images and non-JSON bodies are not touched.
  setMediaToTextForTests({ configured: () => true, extract: async () => ({ text: "x" }) });
  const url = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x/y.png" } }] }] }));
  assert.equal((await mediaToText("acme", url)).body, url);
  const junk = Buffer.from("not json");
  assert.equal((await mediaToText("acme", junk)).body, junk);
});

test("FOL-268: cache_control stays on the text, long text is cut, a gone caller stops the reading, no free place leaves all", async () => {
  setMediaToTextForTests({ configured: () => true, extract: async () => ({ text: "x".repeat(MEDIA_TEXT_BYTES + 10) }) });
  const cached = { ...png, cache_control: { type: "ephemeral" } };
  const out = await mediaToText("acme", Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [cached] }] })));
  const block = JSON.parse(out.body.toString()).messages[0].content[0];
  assert.deepEqual(block.cache_control, { type: "ephemeral" });
  assert.match(block.text, /the text was cut here/);
  assert.ok(block.text.length < MEDIA_TEXT_BYTES + 400);
  const gone = new AbortController();
  gone.abort();
  const two = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [png, png] }] }));
  assert.deepEqual((await mediaToText("acme", two, { signal: gone.signal })).read, 0);
  setMediaToTextForTests({ configured: () => true, extract: async () => ({ text: "t" }), slot: async () => { throw new Error("429 too_many_running"); } });
  const none = await mediaToText("acme", two);
  assert.deepEqual([none.read, none.left, none.body === two], [0, 2, true]);
});

test("FOL-268: at most MEDIA_BLOCKS_MAX blocks are read; the rest are counted as left", async () => {
  setMediaToTextForTests({ configured: () => true, extract: async () => ({ text: "t" }) });
  const body = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: Array.from({ length: MEDIA_BLOCKS_MAX + 3 }, () => png) }] }));
  const out = await mediaToText("acme", body);
  assert.deepEqual([out.read, out.left], [MEDIA_BLOCKS_MAX, 3]);
});

// D13 (owner, 16 Dec 2026): media: text is charged at the extract tool's prices, to the key's tool payer.
const PAYER = { who: { tenant: "acme", kind: "coding" as const, job: "gateway:k1" }, provider: "anthropic" as const };

test("D13: where extraction is billed, each block is read on the key's payer; where it is not, free; asked for the payer only when there is a block to read", async () => {
  const charges: unknown[] = [];
  let asked = 0;
  const payer = async () => (asked++, PAYER);
  setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async (_t, b, o) => (charges.push(o.charge), { text: `text of ${b.toString()}` }) });
  const two = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [png, pdf] }] }));
  const out = await mediaToText("acme", two, { payer });
  assert.deepEqual([out.read, out.left, out.refused], [2, 0, undefined]);
  assert.deepEqual(charges, [PAYER, PAYER], "every block charged to the payer, at extract's prices (extractFile)");
  assert.equal(asked, 1, "the payer is asked once a call");
  await mediaToText("acme", Buffer.from(JSON.stringify({ messages: [{ role: "user", content: "no media" }] })), { payer });
  assert.equal(asked, 1, "no block: nobody asked");
  // Not billed (no billing, or every unit priced 0): read free, as extract is.
  charges.length = 0;
  setMediaToTextForTests({ configured: () => true, priced: () => false, extract: async (_t, _b, o) => (charges.push(o.charge), { text: "t" }) });
  assert.equal((await mediaToText("acme", two, { payer })).read, 2);
  assert.ok(charges.every((c) => typeof c === "object" && c !== null && "free" in c), JSON.stringify(charges));
});

test("D13: billed and nobody to charge, nothing is read (never free); a read refused for its charge leaves it and the rest as they were, and says why", async () => {
  let reads = 0;
  setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async () => (reads++, { text: "t" }) });
  const two = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [png, pdf] }] }));
  for (const payer of [undefined, async () => null, async () => { throw new Error("db down"); }]) {
    const none = await mediaToText("acme", two, payer ? { payer } : {});
    assert.deepEqual([none.read, none.left, none.refused, none.body === two], [0, 2, "no_payer", true]);
  }
  assert.equal(reads, 0);
  const { ExtractError } = await import("../src/extract.ts");
  const { MediaReadFailed } = await import("../src/media-reads.ts");
  for (const [err, code] of [
    [new ExtractError(402, "payment_required", "top up"), "payment_required"],
    [new ExtractError(402, "wallet_only_unfunded", "top up"), "wallet_only_unfunded"],
    [new ExtractError(503, "not_priced", "extract is not priced on this platform yet"), "not_priced"],
    [new MediaReadFailed("no", "payment_required", 402), "payment_required"],
  ] as const) {
    let tried = 0;
    setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async () => { tried++; throw err; } });
    const r = await mediaToText("acme", two, { payer: async () => PAYER });
    assert.deepEqual([r.read, r.left, r.refused, r.body === two, tried], [0, 2, code, true, 1], `${code}: the next block is not tried`);
  }
  // A failure of the file itself is not a charge refusal: free, and the next block is still read.
  let n = 0;
  setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async () => { if (n++ === 0) throw new ExtractError(502, "parser_failed", "bad file"); return { text: "t" }; } });
  const one = await mediaToText("acme", two, { payer: async () => PAYER });
  assert.deepEqual([one.read, one.left, one.refused], [1, 1, undefined]);
});

test("D13: a block whose text could take the body past the door's limit is not read, so never charged for text thrown away (Codex)", async () => {
  let reads = 0;
  setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async () => (reads++, { text: "t" }) });
  const pad = "x".repeat(MEDIA_BODY_MAX - 64 * 1024);
  const big = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: pad }, png] }] }));
  const out = await mediaToText("acme", big, { payer: async () => PAYER });
  assert.deepEqual([out.read, out.left, reads, out.body === big], [0, 1, 0, true]);
  // With room, the same block is read.
  const small = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "x" }, png] }] }));
  assert.equal((await mediaToText("acme", small, { payer: async () => PAYER })).read, 1);
});

test("D13: the size guard starts from the request as it will be written out, not as it came (1e20 is written longer; Codex)", async () => {
  let reads = 0;
  setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async () => (reads++, { text: "t" }) });
  const nums = new Array(1_600_000).fill("1e20").join(",");
  const body = Buffer.from(`{"messages":[{"role":"user","content":[${JSON.stringify(png)}]}],"metadata":{"n":[${nums}]}}`);
  assert.ok(body.length < MEDIA_BODY_MAX && Buffer.byteLength(JSON.stringify(JSON.parse(body.toString()))) > MEDIA_BODY_MAX);
  const out = await mediaToText("acme", body, { payer: async () => PAYER });
  assert.deepEqual([out.read, out.left, reads], [0, 1, 0], "not read, so not charged and thrown away");
});

test("D13: the worker is given what is left of the call's time for each block, never more than a block's", async () => {
  const seen: (number | undefined)[] = [];
  setMediaToTextForTests({ configured: () => false, viaWorker: () => true, priced: () => true, workerRead: async (_t, _b, o) => (seen.push(o.ms), { text: "w" }) });
  await mediaToText("acme", Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [png] }] })), { payer: async () => PAYER });
  assert.equal(seen.length, 1);
  assert.ok(typeof seen[0] === "number" && seen[0] > 0 && seen[0] <= 60_000, String(seen[0]));
});

test("D13: a call the door will refuse whatever is read is not read where reads are charged; free reads go on", async () => {
  let reads = 0;
  setMediaToTextForTests({ configured: () => true, priced: () => true, extract: async () => (reads++, { text: "t" }) });
  const one = Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [png] }] }));
  const r = await mediaToText("acme", one, { payer: async () => PAYER, unservable: "model_unavailable" });
  assert.deepEqual([r.read, r.left, r.refused, reads], [0, 1, "model_unavailable", 0]);
  setMediaToTextForTests({ configured: () => true, priced: () => false, extract: async () => (reads++, { text: "t" }) });
  assert.equal((await mediaToText("acme", one, { unservable: "model_unavailable" })).read, 1, "nothing billed: read as before");
});
