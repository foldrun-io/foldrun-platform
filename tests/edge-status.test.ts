import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { keepBodyThroughEdge } from "../src/edge-status.ts";

test("through Cloudflare a 502 or 504 goes out as 503 with its body; any other caller and status is untouched", async (t) => {
  const server = http.createServer((req, res) => {
    keepBodyThroughEdge(req, res);
    const [, how, status] = req.url!.split("/");
    const body = JSON.stringify({ type: "error", error: { type: "timeout_error", code: "timeout" } });
    if (how === "head") return void res.writeHead(Number(status), { "content-type": "application/json", "x-kept": "1" }).end(body);
    res.statusCode = Number(status);
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const how of ["head", "implicit"]) {
    for (const [sent, got] of [[502, 503], [504, 503], [500, 500], [503, 503], [404, 404], [200, 200]]) {
      const edge = await fetch(`${at}/${how}/${sent}`, { headers: { "cf-ray": "8f-SYD" } });
      assert.equal(edge.status, got, `${how} ${sent}`);
      assert.equal(((await edge.json()) as { error: { code: string } }).error.code, "timeout");
      const direct = await fetch(`${at}/${how}/${sent}`);
      assert.equal(direct.status, sent, `${how} ${sent} direct`);
      await direct.text();
    }
  }
  assert.equal((await fetch(`${at}/head/502`, { headers: { "cf-ray": "x" } })).headers.get("x-kept"), "1");
});
