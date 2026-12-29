// POST /v1/generate: one file made and sent back, with no project (24 Dec 2026).
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { door, key } from "./t6-gateway.ts";

const { billing } = await import("../src/billing.ts");
const { setGenerateForTests } = await import("../src/generate.ts");
// The harness stands in for every runner; these tests want the real one.
door.setServerToolRunnersForTests(null);
type Json = Record<string, unknown>;

async function post(body: unknown, headers: Json = {}) {
  const req = Object.assign(Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]), {
    url: "/v1/generate", method: "POST", complete: true, headers: { "x-api-key": key, ...headers },
  });
  const res = new door.GatewayResponseForTests();
  const output = text(res.out);
  await door.handleGatewayRequestForTests(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  return { status: res.statusCode, body: JSON.parse(await output) };
}

/** The engine and the meter stood in for: what was sent, and what was charged. */
function engine(t: TestContext, reply: () => Response, refuse?: Json, busyMs = 40) {
  const b = billing();
  const price = b.generatePrice;
  const url = process.env.FOLDRUN_GENERATE_URL;
  b.generatePrice = (format) => (format === "zip" ? null : 0.0264);
  process.env.FOLDRUN_GENERATE_URL = "http://renderer";
  const seen = { jobs: [] as Json[], charged: [] as number[], labels: [] as string[] };
  setGenerateForTests({
    busyMs,
    hold: (async (_who: unknown, _provider: unknown, _usd: number, label: string) => {
      seen.labels.push(label);
      return refuse ?? { ok: true, holdId: "h", touch: async () => {}, settle: async (usd: number) => void seen.charged.push(usd) };
    }) as never,
    send: async (_url, init) => {
      seen.jobs.push(JSON.parse(String(init?.body)));
      return reply();
    },
  });
  t.after(() => {
    b.generatePrice = price;
    setGenerateForTests(null);
    if (url === undefined) delete process.env.FOLDRUN_GENERATE_URL;
    else process.env.FOLDRUN_GENERATE_URL = url;
  });
  return seen;
}
const file = () => new Response("deck!", { headers: { "content-length": "5" } });
const deck = { format: "pptx", name: "talk.pptx", template: "default", spec: { slides: [{ title: "سلام", body: "یک" }] } };

test("the file comes back as base64 and is charged once", async (t) => {
  const seen = engine(t, file);
  const { status, body } = await post({ input: deck, options: { max_usd: 0.03 } });
  assert.equal(status, 200);
  assert.deepEqual(body.result, { name: "talk.pptx", usd: 0.0264, size: 5, base64: Buffer.from("deck!").toString("base64") });
  assert.equal(body.tool, "generate");
  assert.deepEqual(seen.charged, [0.0264]);
  assert.deepEqual(seen.labels, ["tool:generate.pptx"]);
  assert.deepEqual(seen.jobs[0]!.spec, deck.spec);
});

test("a quote makes nothing and costs nothing", async (t) => {
  const seen = engine(t, file);
  const { status, body } = await post({ input: deck, options: { quote: true } });
  assert.equal(status, 200);
  assert.deepEqual(body.result, { name: "talk.pptx", usd: 0.0264 });
  assert.deepEqual([seen.jobs, seen.labels], [[], []]);
});

test("the engine's own sentence reaches the caller, and nothing is charged", async (t) => {
  const seen = engine(t, () => Response.json({ error: "Slide 3: the title is\u0000 too long" }, { status: 422 }));
  const { status, body } = await post({ input: deck });
  assert.equal(status, 422);
  assert.equal(body.error.message, "Slide 3: the title is too long");
  assert.deepEqual(seen.charged, [0]);
});

test("an engine that says nothing useful is a plain refusal", async (t) => {
  for (const reply of [() => new Response("<html>", { status: 422 }), () => Response.json({ error: 7 }, { status: 422 })]) {
    engine(t, reply);
    assert.match((await post({ input: deck })).body.error.message, /^Invalid generate spec/);
  }
});

test("no credits is a 402, and the engine is not asked", async (t) => {
  const seen = engine(t, file, { ok: false, status: 402, message: "You're out of credits.", code: "x" });
  const { status, body } = await post({ input: deck });
  assert.equal(status, 402);
  assert.match(body.error.message, /credits/);
  assert.deepEqual(seen.jobs, []);
});

test("a busy engine is waited for; a file too big to send back is refused; neither is charged twice", async (t) => {
  let n = 0;
  const seen = engine(t, () => (n++ < 2 ? new Response(null, { status: 503 }) : file()), undefined, 400);
  assert.equal((await post({ input: deck })).status, 200);
  assert.deepEqual([n, seen.charged], [3, [0.0264]]);
  const always = engine(t, () => new Response(null, { status: 503 }), undefined, 40);
  assert.equal((await post({ input: deck })).status, 503);
  assert.deepEqual(always.charged, [0]);
  const big = engine(t, () => new Response("x", { headers: { "content-length": String(13 * 1024 * 1024) } }));
  const { status, body } = await post({ input: deck });
  assert.equal(status, 422);
  assert.match(body.error.message, /13 MB; the most is 12 MB/);
  assert.deepEqual(big.charged, [0]);
});

test("three files at once for one organization, and its places come back", async (t) => {
  let open!: () => void;
  const gate = new Promise<void>((ok) => (open = ok));
  engine(t, (() => gate.then(file)) as never);
  const four = [1, 2, 3, 4].map(() => post({ input: deck }));
  assert.equal((await Promise.race(four)).status, 429);
  open();
  assert.deepEqual((await Promise.all(four)).map((r) => r.status).sort(), [200, 200, 200, 429]);
  assert.equal((await post({ input: deck })).status, 200);
});

test("a long number keeps its digits", async (t) => {
  const b = engine(t, file);
  let raw = "";
  setGenerateForTests({ hold: (async () => ({ ok: true, holdId: "h", touch: async () => {}, settle: async () => {} })) as never, send: async (_u, init) => ((raw = String(init?.body)), file()) });
  await post('{"input":{"format":"xlsx","name":"a.xlsx","spec":{"rows":[[6037991234567890123]]}},"options":{"max_usd":0.0264}}');
  assert.match(raw, /\[\[6037991234567890123\]\]/);
  assert.deepEqual(b.jobs, []);
});

test("a bad request is refused before anything is held", async (t) => {
  const seen = engine(t, file);
  for (const [body, headers, status] of [
    ["{", {}, 400],
    [{ format: "pptx" }, {}, 400],
    [{ input: { ...deck, project: "x" } }, {}, 400],
    [{ input: deck, options: { quote: "yes" } }, {}, 400],
    [{ input: { ...deck, name: "../talk.pptx" } }, {}, 400],
    [{ input: { format: "zip", files: [{ name: "a", base64: "" }] } }, {}, 503],
    [{ input: { format: "tar", spec: {} } }, {}, 400],
    [{ input: { format: "gz", files: [] } }, {}, 400],
    [{ input: { format: "yaml", files: [{ name: "a", base64: "" }] } }, {}, 400],
    [{ input: deck, options: { max_usd: 0.01 } }, {}, 409],
    [{ input: deck }, { "idempotency-key": "a" }, 400],
    [{ input: deck }, { "x-api-key": "fr_gw_no" }, 401],
  ] as const) assert.equal((await post(body, headers)).status, status, JSON.stringify(body).slice(0, 80));
  assert.deepEqual([seen.jobs, seen.labels], [[], []]);
});
