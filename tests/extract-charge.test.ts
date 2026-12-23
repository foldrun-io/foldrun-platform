// FOL-569: extract charged per page, per scanned page and per minute of audio or video, at the console's prices,
// from what the parser reports (never a guess): /probe's bound held before the work, /extract's `billed` settled
// after it; a failure, a cached hit and a free read cost nothing; a unit with no price is not for sale. The parser
// and the hold are faked through extract.ts's seams, so this runs the same in the public and the hosted edition.
//
//   node --test tests/extract-charge.test.ts

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-extract-charge-"));
process.env.FOLDRUN_DATA = DATA;
delete process.env.FOLDRUN_DATABASE_URL;
delete process.env.FOLDRUN_REDIS_URL;
process.env.FOLDRUN_EXTRACT_URL = "http://extract:8090";

const x = await import("../src/extract.ts");
const runnersMod = await import("../src/server-tool-runners.ts");
const mr = await import("../src/media-reads.ts");
const door = await import("../src/gateway-door.ts");

/** The owner's prices (3 Dec 2026): 0.1 / 0.3 / 0.6 credits. */
const LOCKED = { pageUsd: 0.001, scannedPageUsd: 0.003, mediaMinuteUsd: 0.006 };
const WHO = { tenant: "acme", kind: "coding" as const, job: "gateway:k1" };
const unique = (label: string) => Buffer.from(`${label}-${crypto.randomBytes(8).toString("hex")}`);

type Hold = { usd: number; who: unknown; provider: string; settled: number[]; touched: number };
function fakeHold(refuse?: { message: string; status?: number; code?: string }) {
  const holds: Hold[] = [];
  x.setExtractHoldForTests(async (who, provider, usd) => {
    if (refuse) return { ok: false, ...refuse };
    const h: Hold = { usd, who, provider, settled: [], touched: 0 };
    holds.push(h);
    return { ok: true, holdId: `h${holds.length}`, touch: async () => void h.touched++, settle: async (n) => void h.settled.push(Math.min(n, usd)) };
  });
  return holds;
}

/** The parser: /probe answers `bound` (or nothing: an older parser), /extract answers `body` with `billed`. */
function fakeParser(o: { bound?: unknown; extract?: () => { status?: number; body: unknown } }) {
  const calls: { route: string; query: URLSearchParams }[] = [];
  x.setExtractFetchForTests(async (input) => {
    const url = new URL(String(input));
    calls.push({ route: url.pathname.slice(1), query: url.searchParams });
    if (url.pathname === "/probe") return Response.json({ kind: "pdf", format: "pdf", pages: 12, ...(o.bound === undefined ? {} : { bound: o.bound }) });
    const a = o.extract?.() ?? { body: {} };
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return calls;
}
const pdfAnswer = (billed: unknown) => ({ body: { kind: "pdf", format: "pdf", text: "page text", pages: 12, ocr_pages: [3, 4], engine: "poppler", needs_speech: false, truncated: false, warnings: [], ...(billed === undefined ? {} : { billed }) } });

afterEach(() => {
  x.setExtractFetchForTests(null);
  x.setExtractHoldForTests(null);
  x.setExtractPricesForTests(null);
});

test("the cost: plain pages at the page price, scanned at the scanned price, seconds by the minute — exact, no rounding up; a needed unit unset is not for sale", () => {
  assert.equal(x.extractCost({ pages: 10, scannedPages: 2, seconds: 0 }, LOCKED), 0.014, "8 × $0.001 + 2 × $0.003");
  assert.equal(x.extractCost({ pages: 0, scannedPages: 0, seconds: 90 }, LOCKED), 0.009, "a minute and a half at $0.006");
  assert.equal(x.extractCost({ pages: 1, scannedPages: 0, seconds: 0 }, LOCKED), 0.001, "one page, no least charge on top");
  assert.equal(x.extractCost({ pages: 0, scannedPages: 0, seconds: 1 }, LOCKED), 0.0001, "one second is a sixtieth of a minute, not a whole one");
  assert.equal(x.extractCost({ pages: 3, scannedPages: 0, seconds: 0 }, { ...LOCKED, scannedPageUsd: null }), 0.003, "a unit unset that the file does not need");
  assert.equal(x.extractCost({ pages: 3, scannedPages: 1, seconds: 0 }, { ...LOCKED, scannedPageUsd: null }), "unpriced");
  assert.equal(x.extractCost({ pages: 0, scannedPages: 0, seconds: 5 }, { ...LOCKED, mediaMinuteUsd: null }), "unpriced");
  // The hold: a page held as scanned may come back plain, so it is held at the dearer price, and the page price must be set.
  assert.equal(x.extractHoldUsd({ pages: 10, scannedPages: 10, seconds: 0 }, LOCKED), 0.03);
  assert.equal(x.extractHoldUsd({ pages: 10, scannedPages: 10, seconds: 0 }, { pageUsd: 0.005, scannedPageUsd: 0.003, mediaMinuteUsd: 0 }), 0.05, "a scanned page cheaper than a plain one: held at the plain price");
  assert.equal(x.extractHoldUsd({ pages: 1, scannedPages: 1, seconds: 0 }, { ...LOCKED, pageUsd: null }), "unpriced");
  // The parser's counts, believed only in their shape.
  assert.deepEqual(x.countsOf({ pages: 3, scanned_pages: 1, seconds: 0 }), { pages: 3, scannedPages: 1, seconds: 0 });
  for (const bad of [null, [], { pages: 1, scanned_pages: 2, seconds: 0 }, { pages: -1, scanned_pages: 0, seconds: 0 }, { pages: 1.5, scanned_pages: 0, seconds: 0 }, { pages: 1, scanned_pages: 0 }, { pages: 1, scanned_pages: 0, seconds: "9" }]) assert.equal(x.countsOf(bad), null, JSON.stringify(bad));
});

test("a charged read: /probe asked with the same ocr and engine, its bound held, the work done, settled at what /extract read; the charge on the answer; the same file again is free", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  const calls = fakeParser({ bound: { pages: 12, scanned_pages: 12, seconds: 0 }, extract: () => pdfAnswer({ pages: 12, scanned_pages: 2, seconds: 0 }) });
  const bytes = unique("report");
  const r = await x.extractFile("acme", bytes, { name: "report.pdf", ocr: "always", engine: "docling", charge: { who: WHO, provider: "openai" } });
  assert.deepEqual(calls.map((c) => c.route), ["probe", "extract"], "the bound first, then the work");
  assert.equal(calls[0]!.query.get("ocr"), "always");
  assert.equal(calls[0]!.query.get("engine"), "docling");
  assert.equal(calls[0]!.query.get("name"), "report.pdf");
  assert.equal(holds.length, 1);
  assert.equal(holds[0]!.usd, 0.036, "12 pages that may all be scanned, at $0.003");
  assert.deepEqual(holds[0]!.who, WHO);
  assert.equal(holds[0]!.provider, "openai");
  assert.deepEqual(holds[0]!.settled, [0.016], "10 plain + 2 scanned");
  assert.deepEqual(r.charge, { pages: 12, scannedPages: 2, seconds: 0, usd: 0.016 });
  assert.equal((r as { billed?: unknown }).billed, undefined, "the parser's raw counts are not part of the answer");
  // The artifact keeps no charge: a hit is free, held at nothing, the parser not asked.
  const again = await x.extractFile("acme", bytes, { name: "report.pdf", ocr: "always", engine: "docling", charge: { who: WHO } });
  assert.equal(again.cached, true);
  assert.equal(again.charge, undefined);
  assert.equal(holds.length, 1);
  assert.equal(calls.length, 2);
});

test("a recording is charged by its seconds; the hold defaults to the platform's own door", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  fakeParser({ bound: { pages: 0, scanned_pages: 0, seconds: 120 }, extract: () => ({ body: { kind: "video", format: "mp4", text: "[0:00 · on-screen text]\nslide", seconds: 95, engine: "ffmpeg", needs_speech: false, truncated: false, warnings: [], billed: { pages: 0, scanned_pages: 0, seconds: 95 } } }) });
  const r = await x.extractFile("acme", unique("clip"), { name: "clip.mp4", charge: { who: WHO } });
  assert.equal(holds[0]!.usd, 0.012);
  assert.equal(holds[0]!.provider, "anthropic");
  assert.deepEqual(holds[0]!.settled, [0.0095]);
  assert.equal(r.charge!.usd, 0.0095);
});

test("a failure costs nothing: the parser's refusal, a cut-off read, and a parser that did the work but said nothing of what it read (fail closed, no text given)", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  fakeParser({ bound: { pages: 3, scanned_pages: 0, seconds: 0 }, extract: () => ({ status: 422, body: { error: { code: "unreadable", message: "broken" } } }) });
  await assert.rejects(x.extractFile("acme", unique("bad"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 422);
  assert.deepEqual(holds.at(-1)!.settled, [0]);
  fakeParser({ bound: { pages: 3, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer(undefined) });
  await assert.rejects(x.extractFile("acme", unique("nobilled"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 502 && e.code === "parser_bad_answer" && /did not say what it read/.test(e.message));
  assert.deepEqual(holds.at(-1)!.settled, [0]);
  fakeParser({ bound: { pages: 3, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer({ pages: 2, scanned_pages: 3, seconds: 0 }) });
  await assert.rejects(x.extractFile("acme", unique("badbilled"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 502 && /billed/.test(e.message));
  assert.deepEqual(holds.at(-1)!.settled, [0]);
  // Nothing was kept for any of them: the next ask reads again.
  assert.equal(holds.length, 3);
});

test("more read than the bound said: charged the hold, never more", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  fakeParser({ bound: { pages: 2, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer({ pages: 9, scanned_pages: 0, seconds: 0 }) });
  const r = await x.extractFile("acme", unique("over"), { charge: { who: WHO } });
  assert.equal(holds[0]!.usd, 0.002);
  assert.deepEqual(holds[0]!.settled, [0.002]);
  assert.equal(r.charge!.usd, 0.002);
});

test("refused before any work: no price for a unit the file needs (not for sale), a parser too old to give a bound, and the meter's own refusal with its status", async () => {
  // Nothing priced: refused before the parser is asked at all.
  x.setExtractPricesForTests(() => ({ pageUsd: null, scannedPageUsd: null, mediaMinuteUsd: null }));
  let holds = fakeHold();
  let calls = fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 } });
  await assert.rejects(x.extractFile("acme", unique("unpriced"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 503 && e.code === "not_priced" && e.message === "extract is not available yet");
  assert.equal(calls.length, 0);
  assert.equal(holds.length, 0);
  // Pages priced, minutes not: a document reads, a recording is refused after /probe and before /extract.
  x.setExtractPricesForTests(() => ({ ...LOCKED, mediaMinuteUsd: null }));
  calls = fakeParser({ bound: { pages: 0, scanned_pages: 0, seconds: 30 } });
  await assert.rejects(x.extractFile("acme", unique("voice"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.code === "not_priced");
  assert.deepEqual(calls.map((c) => c.route), ["probe"]);
  // A parser older than FOL-569: its /probe has no bound, so nothing is read that could not be charged.
  x.setExtractPricesForTests(() => LOCKED);
  calls = fakeParser({});
  await assert.rejects(x.extractFile("acme", unique("oldparser"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 503 && /older than this server/.test(e.message));
  assert.deepEqual(calls.map((c) => c.route), ["probe"]);
  assert.equal(holds.length, 0);
  // The meter refuses: its status and words, and the work is never asked for.
  for (const [refusal, status, code] of [[{ message: "out of credit" }, 402, "payment_required"], [{ message: "the key's day", status: 429 }, 429, "too_many_requests"], [{ message: "billing unread", status: 503 }, 503, "tool_refused"], [{ message: "paid from wallet top-ups — top up under Billing", status: 402, code: "wallet_only_unfunded" }, 402, "wallet_only_unfunded"]] as const) {
    holds = fakeHold(refusal);
    calls = fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 } });
    await assert.rejects(x.extractFile("acme", unique("refused"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === status && e.code === code && e.message === `foldrun's tools: ${refusal.message}`);
    assert.deepEqual(calls.map((c) => c.route), ["probe"]);
  }
  x.setExtractHoldForTests(async () => {
    throw new Error("db down");
  });
  calls = fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 } });
  await assert.rejects(x.extractFile("acme", unique("meterdown"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 503 && /credits could not be checked just now/.test(e.message));
});

test("nothing is held where nothing is charged: a free read, an install without billing, every price 0", async () => {
  for (const [label, prices, charge] of [
    ["free", LOCKED, { free: "test" }],
    ["no billing", null, { who: WHO }],
    ["all zero", { pageUsd: 0, scannedPageUsd: 0, mediaMinuteUsd: 0 }, { who: WHO }],
  ] as const) {
    x.setExtractPricesForTests(() => prices);
    const holds = fakeHold();
    const calls = fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer({ pages: 1, scanned_pages: 0, seconds: 0 }) });
    const r = await x.extractFile("acme", unique(label), { charge });
    assert.deepEqual(calls.map((c) => c.route), ["extract"], `${label}: the parser asked once`);
    assert.equal(holds.length, 0, label);
    assert.equal(r.charge, undefined, label);
  }
  x.setExtractPricesForTests(() => ({ pageUsd: 0, scannedPageUsd: 0, mediaMinuteUsd: 0 }));
  assert.equal(x.extractPriced(), false, "every price 0: free, no payer needed");
  x.setExtractPricesForTests(() => LOCKED);
  assert.equal(x.extractPriced(), true);
  x.setExtractPricesForTests(() => null);
  assert.equal(x.extractPriced(), false);
});

test("billing on with an adapter that knows no extract prices is not for sale, never free (Codex review)", async () => {
  const { billing } = await import("../src/billing.ts");
  const b = billing() as { enabled: () => boolean; extractPrices?: unknown };
  const had = { enabled: b.enabled, prices: b.extractPrices };
  try {
    b.enabled = () => true;
    delete b.extractPrices;
    x.setExtractPricesForTests(null);
    assert.equal(x.extractPriced(), true);
    const calls = fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 } });
    await assert.rejects(x.extractFile("acme", unique("noadapter"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.code === "not_priced");
    assert.equal(calls.length, 0);
    b.enabled = () => false;
    assert.equal(x.extractPriced(), false, "billing off: nothing charged");
  } finally {
    b.enabled = had.enabled;
    if (had.prices) b.extractPrices = had.prices;
  }
});

test("jobs (/v1/extract, storage/extract) carry who pays into the work, and keep it out of the job's record", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  fakeParser({ bound: { pages: 2, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer({ pages: 2, scanned_pages: 0, seconds: 0 }) });
  const job = await x.startExtractJob({ tenant: "acme", actor: "key:k1", bytes: unique("job"), charge: { who: { tenant: "acme", kind: "coding", job: "api:key:k1" } } });
  const done = await x.waitForJob("acme", job.id, 10);
  assert.equal(done!.status, "done", JSON.stringify(done!.error));
  assert.deepEqual(holds[0]!.who, { tenant: "acme", kind: "coding", job: "api:key:k1" });
  assert.equal(done!.result!.charge!.usd, 0.002);
  assert.doesNotMatch(JSON.stringify(done), /"who"/, "the payer is not written into the job");
});

test("run inputs are charged to their run, under its end customer, on its payer; a run that cannot be read is refused", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  x.setExtractRunReaderForTests(async () => ({ customer: "cust-9", payer: "u-2" }) as never);
  const holds = fakeHold();
  fakeParser({ bound: { pages: 1, scanned_pages: 1, seconds: 0 }, extract: () => ({ body: { kind: "image", format: "png", text: "hi", engine: "tesseract", ocr_pages: [1], needs_speech: false, truncated: false, warnings: [], billed: { pages: 1, scanned_pages: 1, seconds: 0 } } }) });
  await x.extractRunInput({ tenant: "acme", workspace: "ops", runId: "run-7", name: "scan.png", bytes: unique("input"), signal: AbortSignal.timeout(10_000) });
  assert.deepEqual(holds[0]!.who, { tenant: "acme", kind: "run", runId: "run-7", customer: "cust-9", payer: "u-2" });
  assert.deepEqual(holds[0]!.settled, [0.003]);
  x.setExtractRunReaderForTests(async () => {
    throw new Error("db down");
  });
  await assert.rejects(x.extractRunInput({ tenant: "acme", workspace: "ops", runId: "run-8", name: "scan.png", bytes: unique("input2"), signal: AbortSignal.timeout(10_000) }), (e: InstanceType<typeof x.ExtractError>) => e.status === 503);
  assert.equal(holds.length, 1, "nothing held for it");
  x.setExtractRunReaderForTests(async () => null);
  await assert.rejects(x.extractRunInput({ tenant: "acme", workspace: "ops", runId: "run-9", name: "scan.png", bytes: unique("input3"), signal: AbortSignal.timeout(10_000) }), (e: InstanceType<typeof x.ExtractError>) => e.status === 404);
  assert.equal(holds.length, 1, "no run: nothing held");
  x.setExtractRunReaderForTests(null);
});

test("Codex review: an older parser behind the one that probed is refused before any speech is transcribed; a half micro-dollar rounds up", async () => {
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  const calls = fakeParser({ bound: { pages: 0, scanned_pages: 0, seconds: 30 }, extract: () => ({ body: { kind: "audio", format: "mp3", text: "", seconds: 30, engine: "ffmpeg", needs_speech: true, truncated: false, warnings: [] } }) });
  await assert.rejects(x.extractFile("acme", unique("oldextract"), { charge: { who: WHO } }), (e: InstanceType<typeof x.ExtractError>) => e.status === 502 && /did not say what it read/.test(e.message));
  assert.deepEqual(calls.map((c) => c.route), ["probe", "extract"], "no /audio segment was cut, no Whisper asked");
  assert.deepEqual(holds[0]!.settled, [0]);
  assert.equal(x.extractCost({ pages: 0, scannedPages: 0, seconds: 0.425 }, LOCKED), 0.000043, "42.5 micro-dollars is 43, not 42");
  assert.equal(x.extractCost({ pages: 1, scannedPages: 0, seconds: 0 }, { ...LOCKED, pageUsd: 0.0010004999995 }), 0.001, "just under a half stays down");
  assert.equal(x.extractCost({ pages: 0, scannedPages: 0, seconds: 480.155 }, { ...LOCKED, mediaMinuteUsd: 0.75 }), 6.001938, "an exact half at another price rounds up too");
  assert.equal(x.extractCost({ pages: 0, scannedPages: 0, seconds: 1050.001 }, { ...LOCKED, mediaMinuteUsd: 0.599999 }), 10.499992, "…and a fraction under the half, however large the sum, stays down");
});

test("foldrun_extract: the round's payer reaches the read (pricedRunners); where extraction is charged a call with no payer is refused before anything is fetched", async () => {
  // pricedRunners hands the round's payer to extract, as it does to code_run.
  const seen: unknown[] = [];
  const inner = { search: async () => ({ error: "unavailable" as const }), fetchPage: async () => ({ error: "unavailable" as const }), extract: async (_i: unknown, ctx: { payer?: unknown }) => (seen.push(ctx.payer), { error: "unavailable" as const }) };
  const payer = { who: WHO, provider: "anthropic" as const };
  await door.pricedRunners(inner as never, () => payer).extract!({ url: "https://a.example/x.pdf", lang: "auto", ocr: "auto" }, { allow: () => true });
  await door.pricedRunners(inner as never, () => null).extract!({ url: "https://a.example/x.pdf", lang: "auto", ocr: "auto" }, { allow: () => true });
  assert.deepEqual(seen, [payer, null]);

  let fetched = 0;
  const fp = (async () => (fetched++, new Response("%PDF", { headers: { "content-type": "application/pdf" } }))) as never;
  const charges: unknown[] = [];
  const deps = { configured: () => true, viaWorker: () => false, inflightMaxBytes: 1 << 30, rate: async () => ({ allowed: true }), slot: async <T,>(_t: string, _a: string, fn: () => Promise<T>) => fn(), fetchPublic: fp, extract: async (_t: string, _b: Buffer, o: { charge: unknown }) => (charges.push(o.charge), { sha256: "h", kind: "pdf" as const, format: "pdf", text: "t", engine: { parser: "p" }, truncated: false, warnings: [], cached: false, ms: 1 }) };
  const input = { url: "https://a.example/x.pdf", lang: "auto" as const, ocr: "auto" as const };
  assert.deepEqual(await runnersMod.extractUrl("acme", "key:k1", input, { allow: () => true }, { ...deps, priced: () => true }), { error: "unavailable" });
  assert.equal(fetched, 0, "nothing fetched for a read nobody would pay for");
  const ok = await runnersMod.extractUrl("acme", "key:k1", input, { allow: () => true, payer }, { ...deps, priced: () => true });
  assert.ok("result" in ok);
  assert.deepEqual(charges, [{ who: WHO, provider: "anthropic" }]);
  // An install that does not charge: read as before, free.
  await runnersMod.extractUrl("acme", "key:k1", input, { allow: () => true }, { ...deps, priced: () => false });
  assert.deepEqual(charges.at(-1), { free: "extraction is not charged on this install" });
});

test("the worker's path: a paid read waits as queued_paid and its payer reaches the worker's read; a row's payer for another account is never believed", async () => {
  mr.resetMediaReadsForTests();
  const seen: unknown[] = [];
  mr.startMediaReads(async (_t, _b, o) => (seen.push(o.charge), { text: "read", kind: "pdf", format: "pdf", pages: 1 }));
  const payer = { who: WHO, provider: "anthropic" as const };
  const r = await mr.readViaWorker("acme", Buffer.from("x"), { name: "a.pdf", deadlineMs: 5000, charge: payer });
  assert.equal(r.text, "read");
  const free = await mr.readViaWorker("acme", Buffer.from("y"), { name: "a.png", deadlineMs: 5000 });
  assert.equal(free.text, "read");
  assert.deepEqual(seen, [payer, null], "a read with no payer: one where nothing is billed");
  assert.deepEqual(mr.chargeOf(payer, "acme"), payer);
  assert.equal(mr.chargeOf(payer, "globex"), null, "another account's payer");
  assert.equal(mr.chargeOf({ who: { ...WHO, kind: "anything" }, provider: "anthropic" }, "acme"), null);
  assert.equal(mr.chargeOf({ who: WHO, provider: "nobody" }, "acme"), null);
  mr.resetMediaReadsForTests();
  // The worker charges what the extraction charges: through extractFile with the row's payer (boot.ts).
  x.setExtractPricesForTests(() => LOCKED);
  const holds = fakeHold();
  fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer({ pages: 1, scanned_pages: 0, seconds: 0 }) });
  mr.startMediaReads((tenant, bytes, o) => x.withExtractSlot(tenant, o.actor, () => x.extractFile(tenant, bytes, { name: o.name, signal: o.signal, charge: o.charge ?? { free: "test" } })));
  await mr.readViaWorker("acme", unique("worker"), { name: "w.pdf", deadlineMs: 5000, charge: payer });
  assert.deepEqual(holds[0]!.who, WHO);
  assert.deepEqual(holds[0]!.settled, [0.001]);
  mr.resetMediaReadsForTests();
});

test("D13 (owner, 16 Dec 2026): media: text on a gateway call is charged as extract — held at the bound, settled at what was read, a block read before free, a failed read free, a price unset not for sale (the block goes as it was)", async () => {
  const media = await import("../src/gateway-media.ts");
  const block = (bytes: Buffer) => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") } });
  const call = (bytes: Buffer) => Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [block(bytes)] }] }));
  const payer = async () => ({ who: WHO, provider: "anthropic" as const });
  try {
    // The real reading (extractFile), priced as the console prices it.
    media.setMediaToTextForTests({ priced: () => x.extractPriced() });
    x.setExtractPricesForTests(() => LOCKED);
    const holds = fakeHold();
    fakeParser({ bound: { pages: 12, scanned_pages: 12, seconds: 0 }, extract: () => pdfAnswer({ pages: 12, scanned_pages: 2, seconds: 0 }) });
    const bytes = unique("attached");
    const r = await media.mediaToText("acme", call(bytes), { payer });
    assert.deepEqual([r.read, r.left], [1, 0]);
    assert.equal(holds.length, 1);
    assert.deepEqual(holds[0]!.who, WHO, "on the key's payer");
    assert.equal(holds[0]!.usd, 0.036, "held at the bound: 12 pages that may all need OCR");
    assert.deepEqual(holds[0]!.settled, [0.016], "settled at what was read: 10 × $0.001 + 2 × $0.003");
    // The same block on the next turn: from the cache, no hold.
    assert.equal((await media.mediaToText("acme", call(bytes), { payer })).read, 1);
    assert.equal(holds.length, 1, "a block read before is free");
    // A read that fails: released at nothing, the block goes as it was.
    fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 }, extract: () => ({ status: 500, body: { error: "boom" } }) });
    const failed = await media.mediaToText("acme", call(unique("broken")), { payer });
    assert.deepEqual([failed.read, failed.left, failed.refused], [0, 1, undefined]);
    assert.deepEqual(holds[1]!.settled, [0], "a failed read is free");
    // A price the operator has not set: not for sale, as extract — never read free.
    x.setExtractPricesForTests(() => ({ pageUsd: null, scannedPageUsd: null, mediaMinuteUsd: null }));
    const before = holds.length;
    const unpriced = await media.mediaToText("acme", call(unique("unpriced")), { payer });
    assert.deepEqual([unpriced.read, unpriced.left, unpriced.refused], [0, 1, "not_priced"]);
    assert.equal(holds.length, before, "nothing held");
    // The wallet's refusal: the block goes as it was, and says so.
    x.setExtractPricesForTests(() => LOCKED);
    fakeHold({ message: "top up", status: 402, code: "wallet_only_unfunded" });
    fakeParser({ bound: { pages: 1, scanned_pages: 0, seconds: 0 }, extract: () => pdfAnswer({ pages: 1, scanned_pages: 0, seconds: 0 }) });
    const broke = await media.mediaToText("acme", call(unique("broke")), { payer });
    assert.deepEqual([broke.read, broke.left, broke.refused], [0, 1, "wallet_only_unfunded"]);
    // No billing: read free, nothing held.
    x.setExtractPricesForTests(() => null);
    const free = fakeHold();
    assert.equal((await media.mediaToText("acme", call(unique("free")), { payer })).read, 1);
    assert.equal(free.length, 0);
  } finally {
    media.setMediaToTextForTests(null);
  }
});

test("D13: on the worker's path a gateway call's attached file waits as a paid read and the worker charges its payer; unbilled, it carries none", async () => {
  const media = await import("../src/gateway-media.ts");
  const call = (bytes: Buffer) => Buffer.from(JSON.stringify({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } }] }] }));
  const payer = { who: WHO, provider: "anthropic" as const };
  mr.resetMediaReadsForTests();
  const seen: unknown[] = [];
  mr.startMediaReads(async (_t, _b, o) => (seen.push(o.charge), { text: "read", kind: "image", format: "png", pages: 1 }));
  try {
    media.setMediaToTextForTests({ configured: () => false, viaWorker: () => true, priced: () => true });
    assert.equal((await media.mediaToText("acme", call(unique("w1")), { payer: async () => payer })).read, 1);
    media.setMediaToTextForTests({ configured: () => false, viaWorker: () => true, priced: () => false });
    assert.equal((await media.mediaToText("acme", call(unique("w2")), { payer: async () => payer })).read, 1);
    assert.deepEqual(seen, [payer, null], "paid with the key's payer; unbilled, read free");
  } finally {
    media.setMediaToTextForTests(null);
    mr.resetMediaReadsForTests();
  }
});
