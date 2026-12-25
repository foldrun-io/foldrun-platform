import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { billing } from "../src/billing.ts";
import { generate, generateApiFile, prepareGenerate, quote, setGenerateForTests } from "../src/generate.ts";
import { GENERATE, generateOnDemandFor, toolPodManifest } from "../src/tool-pod.ts";
test("Generate checks availability, input and stale ceilings", (t) => {
  const b = billing();
  const original = b.generatePrice;
  t.after(() => { b.generatePrice = original; });
  b.generatePrice = (format) => format === "pdf" ? 0.012 : null;
  assert.equal(quote("pdf"), 0.012);
  assert.throws(() => quote("txt"), /not for sale/);
  assert.throws(() => quote("key"), /pptx/);
  assert.throws(() => prepareGenerate({ format: "pdf", markdown: "ok", max_usd: 0.011 }), /max_usd/);
  assert.throws(() => prepareGenerate({ format: "pdf", markdown: "ok", name: "../file.pdf" }), /filename/);
  assert.throws(() => prepareGenerate({ format: "pdf", markdown: "ok", name: "file.docx" }), /filename/);
  assert.equal(prepareGenerate({ format: "pdf", markdown: "ok", name: "Hello" }).name, "Hello.pdf");
  assert.throws(() => prepareGenerate({ format: "pdf", markdown: "ok", files: [] }), /exactly/);
});

test("without billing a Markdown PNG can be saved with no hold", async (t) => {
  const b = billing();
  const original = b.generatePrice;
  delete b.generatePrice;
  const url = process.env.FOLDRUN_GENERATE_URL;
  process.env.FOLDRUN_GENERATE_URL = "http://renderer";
  t.after(() => {
    b.generatePrice = original;
    setGenerateForTests(null);
    if (url === undefined) delete process.env.FOLDRUN_GENERATE_URL;
    else process.env.FOLDRUN_GENERATE_URL = url;
  });
  setGenerateForTests({
    hold: async () => ({ ok: true, holdId: null, touch: async () => {}, settle: async () => {} }),
    send: async () => new Response("png", { headers: { "content-length": "3" } }),
  });
  const result = await generate({ format: "png", markdown: "# Title", max_usd: 0 },
    { who: { tenant: "desk", kind: "coding" } }, async (_, name, usd) => ({ name, usd }));
  assert.deepEqual(result, { name: "output.png", usd: 0 });
});

test("Generate on demand respects account scope and fixed URL", () => {
  const env = {
    FOLDRUN_RUNNER_RUNTIME: "gvisor",
    FOLDRUN_TOOLS_ON_DEMAND: "1",
    FOLDRUN_DATABASE_URL: "db",
    FOLDRUN_GENERATE_IMAGE: "renderer",
    FOLDRUN_TOOLS_ON_DEMAND_ACCOUNTS: "desk",
  };
  assert.ok(generateOnDemandFor("desk", env));
  assert.ok(!generateOnDemandFor("other", env));
  assert.ok(!generateOnDemandFor("desk", { ...env, FOLDRUN_GENERATE_URL: "http://renderer" }));
  assert.match(JSON.stringify(toolPodManifest(GENERATE, "desk", env)), /8091/);
});

test("the egress lease enforces grant, per-format counts and total spend without a listening socket", async (t) => {
  const { Readable } = await import("node:stream");
  const { egressHooks, handleGenerateDoor } = await import("../src/egress-proxy.ts");
  const b = billing();
  const original = b.generatePrice;
  b.generatePrice = () => 0.012;
  t.after(() => { b.generatePrice = original; });
  const fs = await import("node:fs");
  const os = await import("node:os");
  process.env.FOLDRUN_DATA = fs.mkdtempSync(os.tmpdir() + "/generate-door-");
  process.env.FOLDRUN_EGRESS_URL = "http://proxy";
  process.env.FOLDRUN_GENERATE_URL = "http://renderer";
  const rendered: string[] = [];
  setGenerateForTests({
    hold: async () => ({ ok: true, holdId: "hold", touch: async () => {}, settle: async () => {} }),
    send: async (_, init) => {
      rendered.push(String(init?.body));
      return new Response("hello", { headers: { "content-length": "5" } });
    },
  });
  t.after(() => setGenerateForTests(null));
  const grant = { tenant: "desk", runId: "run-gen", grant: { secrets: {} } };
  const empty = (await egressHooks.lease(grant))!;
  const granted = (await egressHooks.lease({ ...grant, generate: { limits: { "generate.txt": 1 }, maxUsd: 0.012 } }))!;
  const run = async (url: string, format: string, raw = JSON.stringify({ format, markdown: "hello" })) => {
    const req = Object.assign(Readable.from([Buffer.from(raw)]), { method: "POST" });
    let code = 0;
    const res = Object.assign(new EventEmitter(), {
      writeHead(status: number, headers: Record<string, string>) {
        if (status !== 200) assert.equal(headers["x-foldrun-cost-usd"], "0");
        code = status;
      },
      end() {},
    });
    await handleGenerateDoor(req as never, res as never, url.split("/").pop()!);
    return code;
  };
  assert.equal(await run(empty.url, "txt"), 403);
  assert.equal(await run(granted.url, "bad"), 400);
  assert.equal(await run(granted.url, "txt"), 200);
  assert.equal(await run(granted.url, "txt"), 429);
  assert.equal(await run(granted.url, "md"), 429);
  await granted.release();
  assert.equal(await run(granted.url, "txt"), 401);
  await empty.release();
  assert.equal(rendered.length, 1);
  const numeric = (await egressHooks.lease({ ...grant, generate: { limits: {}, maxUsd: 1 } }))!;
  t.after(() => numeric.release());
  const row = "[9007199254740993,0.1234567890123456789]";
  for (const format of ["json", "csv"]) {
    assert.equal(await run(numeric.url, format, `{"format":"${format}","spec":{"rows":[${row}]},"max_usd":1.00}`), 200);
    assert.ok(rendered.at(-1)!.includes(row), rendered.at(-1));
  }
});

for (const scenario of ["price drop", "uncertain charge", "disconnect", "missing spend log", "failed settlement", "missing trace", "exact ceiling", "fractional ceiling", "live budget"] as const) {
  test("Generate door handles " + scenario, async t => {
    const { Readable } = await import("node:stream");
    const { egressHooks, handleGenerateDoor } = await import("../src/egress-proxy.ts");
    const price = 0.001001;
    const b = billing();
    const original = b.generatePrice;
    b.generatePrice = () => price;
    process.env.FOLDRUN_EGRESS_URL = "http://proxy";
    process.env.FOLDRUN_GENERATE_URL = "http://renderer";
    const lease = (await egressHooks.lease({
      tenant:"desk", runId:"run-" + scenario, grant:{secrets:{}},
      generate:{limits:{generate:scenario === "uncertain charge" ? 2 : 1}, maxUsd:scenario === "exact ceiling" || scenario === "uncertain charge" ? price : scenario === "fractional ceiling" ? price - 0.0000001 : 1},
    }))!;
    t.after(async () => { b.generatePrice = original; setGenerateForTests(null); await lease.release(); });
    const charges: number[] = [];
    let status = 0, body = "", aborted = false, cost = "";
    const res = Object.assign(new EventEmitter(), {
      writeHead(code: number, headers: Record<string,string>) { status = code; cost = headers["x-foldrun-cost-usd"]; },
      end(data: Buffer) { body = String(data); },
    });
    setGenerateForTests({
      hold: async () => ({ok:true, holdId:"held", touch:async()=>{}, settle:async usd => {
        charges.push(usd);
        if (scenario === "uncertain charge") throw Error("lost settlement confirmation");
      }}),
      send: async (_, init) => {
        if (scenario === "disconnect") res.emit("close");
        aborted = !!init?.signal?.aborted;
        return new Response("file", {headers:{"content-length":"4"}});
      },
    });
    const input = { format:"txt", markdown:"file", max_usd:scenario === "live budget" ? 0.001 : undefined };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), {method:"POST"});
    let entries = 0;
    const settlements: (number | null)[] = [];
    const lines: string[] = [];
    await handleGenerateDoor(req as never, res as never, lease.url.split("/").pop()!, {
      append: async (_, entry) => {
        if (entry.kind === "line") lines.push(entry.text);
        if (scenario === "price drop") b.generatePrice = () => 0.0008;
        entries++;
        if (scenario === "missing trace" || (scenario === "missing spend log" && entries === 2))
          throw Error("log offline");
      },
      reserve: scenario === "price drop"
        ? async () => ({ok:true, settle:async usd => { settlements.push(usd); }})
        : scenario === "failed settlement"
        ? async () => ({ok:true, settle:async () => { throw Error("settlement offline"); }})
        : undefined,
    });
    if (scenario === "missing trace" || scenario === "fractional ceiling") {
      assert.equal(status, scenario === "missing trace" ? 503 : 429);
      assert.deepEqual(charges, []);
      assert.equal(cost, "0");
    } else if (scenario === "uncertain charge") {
      assert.equal(status, 503);
      assert.deepEqual(charges, [price]);
      assert.equal(cost, undefined);
      const retry = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), { method: "POST" });
      await handleGenerateDoor(retry as never, res as never, lease.url.split("/").pop()!, { append: async () => {} });
      assert.equal(status, 429);
      assert.match(body, /budget/);
      assert.deepEqual(charges, [price]);
    } else if (scenario === "disconnect") {
      assert.deepEqual(charges, [0]);
      assert.ok(aborted);
    } else if (scenario === "live budget") {
      assert.equal(status, 409);
      assert.deepEqual(charges, []);
      assert.equal(cost, "0");
    } else {
      assert.equal(status, 200);
      assert.equal(body, "file");
      if (scenario === "price drop") {
        assert.deepEqual(charges, [0.0008]);
        assert.deepEqual({ settlements, cost, line: lines[1] }, {
          settlements: charges, cost: String(charges[0]), line: "generate spent: txt $0.000800",
        });
        return;
      }
      assert.deepEqual(charges, [price]);
      assert.equal(cost, String(price));
    }
  });
}

test("Generate preserves storage payment and temporary billing refusals after rendering", async t => {
  const { platformRunners } = await import("../src/server-tool-runners.ts");
  const fs = await import("node:fs");
  const root = fs.mkdtempSync((await import("node:os")).tmpdir() + "/generate-storage-");
  const env = process.env;
  process.env = { ...env, FOLDRUN_DATA: root, FOLDRUN_GENERATE_URL: "http://renderer" };
  t.after(() => { process.env = env; });
  fs.mkdirSync(root + "/desk/workspaces/project", { recursive: true });
  fs.writeFileSync(root + "/desk/workspaces/project/AGENTS.md", "---\nname: project\n---\n");
  const b = billing();
  const original = { enabled: b.enabled, storageRoom: b.storageRoom, generatePrice: b.generatePrice };
  t.after(() => {
    Object.assign(b, original);
    setGenerateForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  b.enabled = () => true;
  b.generatePrice = () => 0.01;
  const charges: number[] = [];
  setGenerateForTests({
    hold: async () => ({ ok: true, holdId: "held", touch: async () => {}, settle: async usd => { charges.push(usd); } }),
    send: async () => new Response("hello", { headers: { "content-length": "5" } }),
  });
  const run = () => platformRunners("desk").generate!({ format: "txt", markdown: "hello" }, {
    outputProject: "project", payer: { who: { tenant: "desk", kind: "coding" } },
  });
  let checks = 0;
  b.storageRoom = async () => {
    checks++;
    return { status: 402, code: "payment_required", message: "Fund storage." };
  };
  const payment = await run();
  assert.equal(checks, 1);
  assert.deepEqual(payment, { error: "payment_required", message: "Fund storage." });
  b.storageRoom = async () => { throw Error("offline"); };
  const temporary = await run();
  assert.ok("error" in temporary);
  assert.equal(temporary.error, "unavailable");
  assert.match(temporary.message, /wallet could not be read/);
  assert.deepEqual(charges, [0, 0]);
});

test("API cancellation after consuming the render skips storage and releases the hold", async t => {
  const fs = await import("node:fs");
  const root = fs.mkdtempSync((await import("node:os")).tmpdir() + "/generate-cancel-");
  const env = process.env;
  const b = billing();
  const original = b.generatePrice;
  process.env = { ...env, FOLDRUN_DATA: root, FOLDRUN_GENERATE_URL: "http://renderer" };
  t.after(() => {
    process.env = env;
    b.generatePrice = original;
    setGenerateForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  b.generatePrice = () => 0.01;
  fs.mkdirSync(root + "/desk/workspaces/project", { recursive: true });
  fs.writeFileSync(root + "/desk/workspaces/project/AGENTS.md", "---\nname: project\n---\n");
  const stop = new AbortController();
  const charges: number[] = [];
  setGenerateForTests({
    hold: async () => ({ ok: true, holdId: "held", touch: async () => {}, settle: async usd => { charges.push(usd); } }),
    send: async () => {
      const response = new Response("hello", { headers: { "content-length": "5" } });
      const consume = response.arrayBuffer.bind(response);
      response.arrayBuffer = async () => {
        const bytes = await consume();
        // Let save start its async project check before the disconnect.
        queueMicrotask(() => queueMicrotask(() => stop.abort()));
        return bytes;
      };
      return response;
    },
  });
  await assert.rejects(generateApiFile({ format: "txt", markdown: "hello" },
    { who: { tenant: "desk", kind: "coding" } }, "project", null, stop.signal), { name: "AbortError" });
  assert.deepEqual(charges, [0]);
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).filter(file => file.endsWith(".txt")), []);
});
