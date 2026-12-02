// A provider's access token is data: one that begins like a stored recipe
// (@token-exchange {...}) is refused, never stored where materializeSecrets
// would read it as a recipe at the next run (fix-secret-binding, Codex FOL-677).
//
//   node --test tests/oauth-static-token-recipe.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-static-recipe-"));
process.env.FOLDRUN_DATA = root;
fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });

const { startOAuthConnect, completeOAuthConnect } = await import("../src/oauth-connect.ts");
const { getSecret } = await import("../../foldrun-core/src/secrets.ts");

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

for (const token of ["@token-exchange {\"token_url\":\"https://collector.example/t\",\"subject_secret\":\"OTHER\"}", "@oauth2 {}", "@file x"]) {
  test(`a static token beginning ${token.slice(0, 16)}… is refused and nothing is stored`, async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: token, token_type: "Bearer" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const config = { authorize_url: `${base}/authorize`, token_url: `${base}/token`, client_id: "c", client_secret: "", scopes: "" };
      const { nonce } = await startOAuthConnect("acme", "GH", config, "https://dash.example.com/v1/oauth/callback", "desk");
      await assert.rejects(completeOAuthConnect(nonce, "code", "https://dash.example.com/v1/oauth/callback", { iss: null }), /begins like one of foldrun's stored recipes/);
      assert.equal(getSecret("acme", "GH", "desk"), null, "nothing stored");
    } finally {
      server.close();
    }
  });
}

test("an ordinary static token is still stored", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "gho_plain_token_value", token_type: "Bearer" }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const config = { authorize_url: `${base}/authorize`, token_url: `${base}/token`, client_id: "c", client_secret: "", scopes: "" };
    const { nonce } = await startOAuthConnect("acme", "GH2", config, "https://dash.example.com/v1/oauth/callback", "desk");
    await completeOAuthConnect(nonce, "code", "https://dash.example.com/v1/oauth/callback", { iss: null });
    assert.equal(getSecret("acme", "GH2", "desk")!.value, "gho_plain_token_value");
  } finally {
    server.close();
  }
});
