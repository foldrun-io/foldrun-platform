// Speech to text through the gateway (11 Nov 2026): POST /v1/transcribe
// takes a gateway key and a 16 kHz mono WAV, and asks foldrun's own Whisper
// pods — the Persian model for Persian — for the words.
//
//   node --test tests/transcribe.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-transcribe-"));
delete process.env.FOLDRUN_DATABASE_URL;

const t = await import("../src/transcribe.ts");
const door = await import("../src/gateway-door.ts");
// These tests are about foldrun's models: every account is served on them
// here (the account's own route has its own tests below).
door.setGatewayAccountRouteForTests((_t, want) => (want ? { kind: "supply", provider: want.provider } : { kind: "operator" }));
type ApiKeyRow = NonNullable<Awaited<ReturnType<typeof import("../src/api-keys-db.ts").findApiKeyByHashDb>>>;

/** A WAV header and `seconds` of a 440 Hz tone (or silence), in the shape asked. */
function wav(seconds: number, o: { rate?: number; channels?: number; bits?: number; format?: number; silent?: boolean } = {}): Buffer {
  const rate = o.rate ?? 16_000, channels = o.channels ?? 1, bits = o.bits ?? 16, format = o.format ?? 1;
  const data = Math.round(seconds * rate) * channels * (bits / 8);
  const b = Buffer.alloc(44 + data);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + data, 4);
  b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(format, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * channels * (bits / 8), 28);
  b.writeUInt16LE(channels * (bits / 8), 32);
  b.writeUInt16LE(bits, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(data, 40);
  if (!o.silent && bits === 16) for (let i = 0; i + 1 < data; i += 2) b.writeInt16LE(Math.round(Math.sin((i / 2) * 2 * Math.PI * 440 / rate) * 9000), 44 + i);
  return b;
}

test("only a 16 kHz mono 16-bit PCM WAV is read, and its length comes from the data chunk", () => {
  assert.equal((t.readWav(wav(2.5)) as { seconds: number }).seconds, 2.5);
  assert.ok(Math.abs((t.readWav(wav(2.5)) as { peak: number }).peak - 9000 / 32768) < 0.001, "the loudest sample, as a share of full scale");
  assert.equal((t.readWav(wav(1, { silent: true })) as { peak: number }).peak, 0);
  assert.match((t.readWav(Buffer.from("not a wav at all, no header here........................")) as { error: string }).error, /not a WAV/);
  assert.match((t.readWav(wav(1, { rate: 44_100 })) as { error: string }).error, /44100 Hz/);
  assert.match((t.readWav(wav(1, { channels: 2 })) as { error: string }).error, /2 channel/);
  assert.match((t.readWav(wav(1, { format: 3, bits: 32 })) as { error: string }).error, /PCM 16-bit/);
  // A streamed WAV says 0xFFFFFFFF: what is there counts, never the claim.
  const streamed = wav(1);
  streamed.writeUInt32LE(0xffffffff, 40);
  assert.equal((t.readWav(streamed) as { seconds: number }).seconds, 1);
  // A claim longer than the bytes is cut to the bytes.
  const lying = wav(1);
  lying.writeUInt32LE(10_000_000, 40);
  assert.equal((t.readWav(lying) as { seconds: number }).seconds, 1);
  assert.equal(t.langCode("Persian"), "fa");
  assert.equal(t.langCode("english"), "en");
  assert.equal(t.langCode("klingon"), "klingon");
  assert.equal(t.langProblem("fa"), null);
  assert.equal(t.langProblem("auto"), null);
  assert.ok(t.langProblem("fa;rm -rf"));
});

/** A fake whisper-server: records what each base URL was asked, answers
 *  with `answer(base, language)`. */
function fakeWhisper(answer: (base: string, language: string) => { text: string; language: string } | { status: number }) {
  const seen: { base: string; language: string; format: string; file: number; detect: string | null }[] = [];
  t.setTranscribeFetchForTests(async (input, init) => {
    const url = String(input);
    const form = init!.body as FormData;
    const base = url.replace(/\/inference$/, "");
    const language = String(form.get("language"));
    seen.push({ base, language, format: String(form.get("response_format")), file: ((form.get("file") as Blob) ?? new Blob()).size, detect: form.get("detect_language") as string | null });
    const a = answer(base, language);
    if ("status" in a) return new Response("nope", { status: a.status });
    return new Response(JSON.stringify(a), { status: 200, headers: { "content-type": "application/json" } });
  });
  return seen;
}

const ENV = { FOLDRUN_TRANSCRIBE_URL: "http://general:8080", FOLDRUN_TRANSCRIBE_FA_URL: "http://fa:8080/" };

test("the encoder window follows the clip: 512 at least, the full window (0) at 30 s or more or when switched off, sent with each call", async () => {
  assert.equal(t.audioCtx(0.5), 512, "the floor: a shorter window made the model repeat itself");
  assert.equal(t.audioCtx(4), 512);
  assert.equal(t.audioCtx(12), 664, "50 frames a second, plus a margin");
  assert.equal(t.audioCtx(29.9), 1500);
  assert.equal(t.audioCtx(30), 0, "30 s and over: the full window, said outright");
  assert.equal(t.audioCtx(60), 0);
  assert.equal(t.audioCtx(4, { FOLDRUN_TRANSCRIBE_FULL_CONTEXT: "1" }), 0, "the switch: full window for every clip");
  const sent: Array<string | null> = [];
  t.setTranscribeFetchForTests(async (_input, init) => {
    sent.push((init!.body as FormData).get("audio_ctx") as string | null);
    return Response.json({ text: "ok", language: "english" });
  });
  try {
    const env = { FOLDRUN_TRANSCRIBE_URL: "http://general:8082" };
    await t.transcribe(wav(4), "en", env);
    await t.transcribe(wav(45), "en", env);
    await t.transcribe(wav(4), "en", { ...env, FOLDRUN_TRANSCRIBE_FULL_CONTEXT: "1" });
    assert.deepEqual(sent, ["512", "0", "0"]);
  } finally {
    t.setTranscribeFetchForTests(null);
  }
});

test("fa goes to the Persian model; auto asks the general one and hands Persian to the Persian model", async () => {
  const seen = fakeWhisper((base, language) => (base === "http://fa:8080" ? { text: " سلام دنیا ", language: "fa" } : { text: language === "en" || language === "auto" ? "hello world" : "x", language: language === "auto" ? "en" : language }));
  try {
    const fa = await t.transcribe(wav(2), "fa", ENV);
    assert.deepEqual(fa, { text: "سلام دنیا", language: "fa", model: "whisper-large-fa-v1", seconds: 2 });
    assert.deepEqual(seen.map((s) => [s.base, s.language, s.format]), [["http://fa:8080", "fa", "verbose_json"]], "trailing slash dropped; verbose_json so the language comes back");
    assert.equal(seen[0]!.file, wav(2).length, "the recording is sent whole");

    seen.length = 0;
    const en = await t.transcribe(wav(1), "auto", ENV);
    assert.equal(en.model, "whisper-large-v3-turbo");
    assert.equal(en.text, "hello world");
    assert.equal(en.language, "en");
    assert.deepEqual(seen.map((s) => [s.base, s.language, s.detect]), [["http://general:8080", "auto", "true"], ["http://general:8080", "en", null]], "English heard: a detection pass, then the words in English");
  } finally {
    t.setTranscribeFetchForTests(null);
  }
  const seen2 = fakeWhisper((base) => (base === "http://fa:8080" ? { text: "سلام", language: "persian" } : { text: "salam", language: "persian" }));
  try {
    const auto = await t.transcribe(wav(1), "auto", ENV);
    assert.deepEqual([auto.text, auto.model], ["سلام", "whisper-large-fa-v1"]);
    assert.deepEqual(seen2.map((s) => [s.base, s.detect]), [["http://general:8080", "true"], ["http://fa:8080", null]], "Persian heard: detection on the general model, the words from the Persian model — two passes, not three");
    // No Persian model set up: the general model's words stand.
    seen2.length = 0;
    const noFa = await t.transcribe(wav(1), "fa", { FOLDRUN_TRANSCRIBE_URL: "http://general:8080" });
    assert.deepEqual([noFa.text, noFa.model], ["salam", "whisper-large-v3-turbo"]);
  } finally {
    t.setTranscribeFetchForTests(null);
  }
});

test("an all-but-silent recording is refused before Whisper is asked (it would make words up); quiet speech is not", async () => {
  let asked = 0;
  t.setTranscribeFetchForTests(async () => { asked++; return Response.json({ text: "you", language: "english" }); });
  try {
    await assert.rejects(t.transcribe(wav(3, { silent: true }), "auto", ENV), (e: { status: number; message: string }) => e.status === 422 && /level is too low/.test(e.message));
    const hiss = wav(3);
    for (let i = 44; i + 1 < hiss.length; i += 2) hiss.writeInt16LE(Math.round(hiss.readInt16LE(i) / 400), i); // peak ~22 counts, -63 dBFS
    await assert.rejects(t.transcribe(hiss, "auto", ENV), (e: { status: number }) => e.status === 422);
    assert.equal(asked, 0);
    // Quiet speech well below the old -40 dBFS gate (peak ~150 counts, -47 dBFS) still goes through.
    const quiet = wav(2);
    for (let i = 44; i + 1 < quiet.length; i += 2) quiet.writeInt16LE(Math.round(quiet.readInt16LE(i) / 60), i);
    assert.equal((await t.transcribe(quiet, "en", ENV)).text, "you");
  } finally {
    t.setTranscribeFetchForTests(null);
  }
});

test("refusals: not set up, too long, empty, a broken server — each a status a client can act on", async () => {
  const fail = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e as InstanceType<typeof t.TranscribeError>;
    }
    assert.fail("expected a refusal");
  };
  assert.equal((await fail(t.transcribe(wav(1), "fa", {})))!.status, 503);
  assert.equal((await fail(t.transcribe(wav(t.MAX_SECONDS + 1), "fa", ENV)))!.status, 413);
  assert.equal((await fail(t.transcribe(wav(0.1), "fa", ENV)))!.status, 400);
  assert.equal((await fail(t.transcribe(wav(1, { rate: 8000 }), "fa", ENV)))!.status, 400);
  assert.equal((await fail(t.transcribe(wav(1), "en", { FOLDRUN_TRANSCRIBE_FA_URL: "http://fa:8080" })))!.status, 503, "only Persian set up: another language is refused, not misheard");
  t.setTranscribeFetchForTests(async () => new Response(new ReadableStream({ start(c) { c.error(new Error("socket hang up")); } })));
  try {
    assert.equal((await fail(t.transcribe(wav(1), "fa", ENV)))!.status, 503, "a body that breaks mid-read is the service failing");
  } finally {
    t.setTranscribeFetchForTests(null);
  }
  fakeWhisper(() => ({ status: 500 }));
  try {
    assert.equal((await fail(t.transcribe(wav(1), "fa", ENV)))!.status, 502);
  } finally {
    t.setTranscribeFetchForTests(null);
  }
});

// ------------------------------------------------------- through the door

const sha = (k: string) => crypto.createHash("sha256").update(k).digest("hex");
const row = (secret: string, over: Partial<ApiKeyRow> = {}): ApiKeyRow => ({
  id: "k1",
  hash: sha(secret),
  prefix: "mda_abcdef12",
  label: "claude code",
  tenant: "acme",
  createdAt: new Date().toISOString(),
  revokedAt: null,
  role: "viewer",
  workspaces: null,
  purpose: "gateway",
  gateway: { capUsd: 5, dailyUsd: null },
  ...over,
});

test("the door meters both model-enabled API keys and older Claude Code keys at the extract audio price", async (test) => {
  const { setExtractPricesForTests, setExtractHoldForTests } = await import("../src/extract.ts");
  const { offeredProviders, setGatewayDepsForTests } = await import("../src/model-gateway.ts");
  const { setSupplyLeversForTest } = await import("../src/settings.ts");
  let priced = true;
  setExtractPricesForTests(() => ({ pageUsd: null, scannedPageUsd: null, mediaMinuteUsd: priced ? 0.006 : null }));
  const holds: { job: string; usd: number; charged?: number }[] = [];
  let overBudget = false;
  let duringHold: (() => Promise<void>) | undefined;
  setExtractHoldForTests(async (who, provider, usd) => {
    assert.equal(provider, null);
    if (overBudget) return { ok: false, status: 429, message: "daily limit reached" };
    const entry = { job: who.job, usd, charged: undefined as number | undefined };
    holds.push(entry);
    await duringHold?.();
    return { ok: true, holdId: "held", touch: async () => {}, settle: async (charged) => { entry.charged = charged; } };
  });
  const rows = [
    row("mda_good"),
    row("mda_account", { id: "k2", purpose: undefined, gateway: undefined }),
    row("mda_unified", { id: "k3", purpose: undefined, gateway: { capUsd: null, dailyUsd: 5, credential: "account", walletUsd: 5, principal: "k3" } }),
    row("mda_cust", { id: "k4", requireCustomer: true }),
    row("mda_plan_only", { id: "k5", purpose: undefined, gateway: { capUsd: null, dailyUsd: null, credential: "account", walletUsd: 0 } }),
  ];
  door.setGatewayKeyLookupForTests(async (h) => rows.find((r) => r.hash === h) ?? null);
  door.setGatewayTouchForTests(async () => {});
  let failWhisper = false;
  const seen = fakeWhisper(() => failWhisper ? { status: 500 } : { text: "سلام", language: "fa" });
  Object.assign(process.env, ENV);
  const post = async (query: string, headers: Record<string, string>, body: Buffer, onHold?: boolean) => {
    const req = Object.assign(Readable.from([body]), {
      url: `/v1/transcribe${query}`, method: "POST", headers: { "content-type": "audio/wav", ...headers },
    });
    const res = new door.GatewayResponseForTests();
    duringHold = onHold ? async () => {
      const closed = once(res, "close");
      res.destroy();
      await closed;
    } : undefined;
    const reply = text(res.out);
    await door.handleGatewayRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    return { status: res.statusCode, body: await reply };
  };
  try {
    const ok = await post("?lang=fa", { authorization: "Bearer mda_good" }, wav(1.5));
    assert.equal(ok.status, 200, ok.body);
    assert.deepEqual(JSON.parse(ok.body), { text: "سلام", language: "fa", model: "whisper-large-fa-v1", seconds: 1.5 });

    assert.equal((await post("?lang=fa", {}, wav(1))).status, 401, "no key");
    assert.equal((await post("?lang=fa", { "x-api-key": "mda_account" }, wav(1))).status, 403, "an account key is not a gateway key");
    const unified = await post("?lang=fa", { "x-api-key": "mda_unified" }, wav(1));
    assert.equal(unified.status, 200, unified.body);
    assert.deepEqual(holds, [
      { job: "gateway:k1", usd: 0.00015, charged: 0.00015 },
      { job: "gateway:k3", usd: 0.0001, charged: 0.0001 },
    ]);
    overBudget = true;
    assert.equal((await post("?lang=fa", { "x-api-key": "mda_unified" }, wav(1))).status, 429);
    overBudget = false;
    priced = false;
    const unpriced = await post("?lang=fa", { "x-api-key": "mda_unified" }, wav(1));
    assert.equal(unpriced.status, 503);
    assert.match(unpriced.body, /not_priced/);
    priced = true;
    assert.equal((await post("?lang=fa", { "x-api-key": "mda_cust" }, wav(1))).status, 400, "a key that requires a customer refuses a recording that names none");
    assert.equal((await post("?lang=f%3Bx", { "x-api-key": "mda_good" }, wav(1))).status, 400, "a language that is not a code");
    const big = await post("?lang=fa", { "x-api-key": "mda_good" }, Buffer.alloc(t.MAX_BYTES + 10));
    assert.equal(big.status, 413);
    const notWav = await post("", { "x-api-key": "mda_good" }, Buffer.alloc(2000, 7));
    assert.equal(notWav.status, 400);
    assert.match(JSON.parse(notWav.body).error.message, /not a WAV/);
    assert.equal(seen.length, 2, "only the admitted recordings reached Whisper");
    failWhisper = true;
    assert.ok((await post("?lang=fa", { "x-api-key": "mda_unified" }, wav(1))).status >= 400);
    assert.deepEqual(holds.at(-1), { job: "gateway:k3", usd: 0.0001, charged: 0 });
    failWhisper = false;
    const callsBeforeDisconnect = seen.length;
    const disconnected = await post("?lang=fa", { "x-api-key": "mda_unified" }, wav(1), true);
    assert.equal(disconnected.body, "");
    assert.equal(seen.length, callsBeforeDisconnect, "a disconnect during admission skips Whisper");
    assert.deepEqual(holds.at(-1), { job: "gateway:k3", usd: 0.0001, charged: 0 });

    const previousSupply = process.env.FOLDRUN_MODEL_SUPPLY;
    const previousProviders = process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS;
    test.after(() => {
      if (previousSupply === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY;
      else process.env.FOLDRUN_MODEL_SUPPLY = previousSupply;
      if (previousProviders === undefined) delete process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS;
      else process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS = previousProviders;
    });
    process.env.FOLDRUN_MODEL_SUPPLY = "1";
    process.env.FOLDRUN_MODEL_SUPPLY_PROVIDERS = "openai";
    setSupplyLeversForTest([]);
    assert.deepEqual(offeredProviders(), ["openai"]);
    setGatewayDepsForTests({ balance: async () => 10 });
    setExtractHoldForTests(null);
    const funded = await post("?lang=fa", { "x-api-key": "mda_unified" }, wav(1));
    assert.equal(funded.status, 200, funded.body);
    const planOnly = await post("?lang=fa", { "x-api-key": "mda_plan_only" }, wav(1));
    assert.equal(planOnly.status, 429, planOnly.body);
    assert.match(planOnly.body, /may not spend credits/);
    assert.doesNotMatch(planOnly.body, /Slow down/, "a limit on the key, not a rate");
    assert.equal(seen.length, callsBeforeDisconnect + 1, "only the wallet-enabled key reaches Whisper");
  } finally {
    setGatewayDepsForTests(null);
    setExtractPricesForTests(null);
    setExtractHoldForTests(null);
    t.setTranscribeFetchForTests(null);
    door.setGatewayKeyLookupForTests(null);
    door.setGatewayTouchForTests(null);
    delete process.env.FOLDRUN_TRANSCRIBE_URL;
    delete process.env.FOLDRUN_TRANSCRIBE_FA_URL;
  }
});

test("the door: an end customer is checked first — a blocked one is refused before Whisper or the key's buckets", async () => {
  const customers = await import("../src/customers.ts");
  const rows = [row("mda_good")];
  door.setGatewayKeyLookupForTests(async (h) => rows.find((r) => r.hash === h) ?? null);
  door.setGatewayTouchForTests(async () => {});
  const seen = fakeWhisper(() => ({ text: "hi", language: "english" }));
  Object.assign(process.env, ENV);
  const d = await door.startGatewayDoor(0);
  const post = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${d.port}/v1/transcribe?lang=en`, { method: "POST", headers: { "content-type": "audio/wav", "x-api-key": "mda_good", ...headers }, body: new Uint8Array(wav(1)) });
  try {
    await customers.blockCustomer("acme", "c-bad", "ana@acme.test", "abuse");
    const blocked = await post({ "x-foldrun-customer": "c-bad" });
    assert.equal(blocked.status, 403);
    assert.match(await blocked.text(), /c-bad is blocked by this organization/);
    assert.equal((await post({ "x-foldrun-customer": "has space" })).status, 400);
    assert.equal(seen.length, 0, "neither reached Whisper");
    const ok = await post({ "x-foldrun-customer": "c-good" });
    assert.equal(ok.status, 200, await ok.text());
    assert.equal(seen.length, 1);
  } finally {
    await customers.unblockCustomer("acme", "c-bad");
    await d.close();
    t.setTranscribeFetchForTests(null);
    door.setGatewayKeyLookupForTests(null);
    door.setGatewayTouchForTests(null);
    delete process.env.FOLDRUN_TRANSCRIBE_URL;
    delete process.env.FOLDRUN_TRANSCRIBE_FA_URL;
  }
});

test("a caller gone stops the work: the Whisper call is aborted and no Persian second pass starts", async () => {
  const cancel = new AbortController();
  const bases: string[] = [];
  t.setTranscribeFetchForTests(async (input, init) => {
    bases.push(String(input));
    cancel.abort(); // the caller leaves while the first pass runs
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return new Response(JSON.stringify({ text: "salam", language: "persian" }));
  });
  try {
    await assert.rejects(t.transcribe(wav(1), "auto", ENV, cancel.signal), (e: { status: number }) => e.status === 504);
    assert.equal(bases.length, 1, "no second pass after the caller left");
  } finally {
    t.setTranscribeFetchForTests(null);
  }
});

test("the old /v1/foldrun/* spellings are gone (FOL-518): a 404 that names the new route, before any key is read", async () => {
  let looked = 0;
  door.setGatewayKeyLookupForTests(async () => { looked++; return null; });
  const seen = fakeWhisper(() => ({ text: "hi", language: "english" }));
  Object.assign(process.env, ENV);
  const d = await door.startGatewayDoor(0);
  try {
    for (const [old, now] of [["/v1/foldrun/transcribe", "POST /v1/transcribe"], ["/v1/foldrun/browse", "POST /v1/browse"], ["/v1/foldrun/review", "POST /v1/review"]]) {
      const r = await fetch(`http://127.0.0.1:${d.port}${old}`, { method: "POST", headers: { "content-type": "audio/wav", "x-api-key": "mda_good" }, body: new Uint8Array(wav(1)) });
      assert.equal(r.status, 404);
      const body = await r.text();
      assert.ok(body.includes(`it is ${now} now`), body);
      assert.match(body, /update foldrun/);
    }
    const other = await fetch(`http://127.0.0.1:${d.port}/v1/foldrun/anything`, { method: "POST" });
    assert.equal(other.status, 404);
    assert.equal(looked, 0, "no key was looked up");
    assert.equal(seen.length, 0, "nothing reached Whisper");
  } finally {
    await d.close();
    t.setTranscribeFetchForTests(null);
    door.setGatewayKeyLookupForTests(null);
    delete process.env.FOLDRUN_TRANSCRIBE_URL;
    delete process.env.FOLDRUN_TRANSCRIBE_FA_URL;
  }
});
