// An MCP server that signs in with OAuth, connected from its URL alone
// (FOL-677), end to end against one local server playing the MCP server, its
// authorization server, dynamic registration and the token endpoint:
// discover → register → save the app → consent with PKCE and `resource` →
// the secret stored with `resource` for every refresh, bound to the server's
// host.
//
//   node --test tests/oauth-mcp-connect.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1"; // the fake servers are on loopback

const { saveMcpClient, mcpClientName } = await import("../src/oauth-mcp-connect.ts");
const { getOAuthClient, listOAuthClients } = await import("../src/oauth-clients.ts");
const { startOAuthConnect, completeOAuthConnect } = await import("../src/oauth-connect.ts");
const { resolveSecrets, secretSites, setSecret, setSecretSites } = await import("../../foldrun-core/src/secrets.ts");

async function withVault(body: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-mcp-connect-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    await body();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

interface Seen { registered?: Record<string, unknown>; token?: URLSearchParams }

/** One server, every role. `cimd`: the authorization server takes client ID
 *  metadata documents; `dcr`: it has a registration endpoint. */
function servers(opts: { cimd?: boolean; dcr?: boolean } = { dcr: true }): Promise<{ base: string; seen: Seen; close: () => void }> {
  const seen: Seen = {};
  let base = "";
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (status: number, doc: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(doc));
      };
      const url = new URL(req.url!, base);
      if (req.method === "POST" && url.pathname === "/mcp") {
        if (req.headers.authorization === "Bearer at-1") return send(200, { jsonrpc: "2.0", id: 1, result: {} });
        return send(401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="issues:read"` });
      }
      if (url.pathname === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${base}/mcp`, authorization_servers: [`${base}/auth`], resource_name: "Tracker" });
      if (url.pathname === "/.well-known/oauth-authorization-server/auth") {
        return send(200, {
          issuer: `${base}/auth`,
          authorization_endpoint: `${base}/auth/authorize`,
          token_endpoint: `${base}/auth/token`,
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
          ...(opts.dcr ? { registration_endpoint: `${base}/auth/register` } : {}),
          ...(opts.cimd ? { client_id_metadata_document_supported: true } : {}),
        });
      }
      if (req.method === "POST" && url.pathname === "/auth/register") {
        seen.registered = JSON.parse(body);
        return send(201, { client_id: "dyn-client-1" });
      }
      if (req.method === "POST" && url.pathname === "/auth/token") {
        seen.token = new URLSearchParams(body);
        if (seen.token.get("grant_type") === "authorization_code" && seen.token.get("code") === "good-code" && seen.token.get("client_id") === "dyn-client-1" && seen.token.get("code_verifier")) {
          return send(200, { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, token_type: "Bearer" });
        }
        return send(400, { error: "invalid_grant" });
      }
      send(404, { error: "not found" });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve({ base, seen, close: () => server.close() });
    });
  });
}

const REDIRECT = "https://dash.example.com/v1/oauth/callback";

test("a saved app's name comes from the server's host", () => {
  assert.equal(mcpClientName("https://mcp.linear.app/mcp"), "mcp-linear-app");
  assert.equal(mcpClientName("https://api.example.com/v1/mcp"), "mcp-api-example-com-v1");
  assert.equal(mcpClientName("https://example.com/mcp"), "mcp-example-com");
});

test("from the URL alone: registered, saved with the resource, consented with PKCE and resource, stored bound to the server's host", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      const saved = await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT, metadataDocument: "https://dash.example.com/v1/oauth/client-metadata" });
      assert.deepEqual({ ...saved, issuer: undefined }, { name: "tracker", resource: `${s.base}/mcp`, issuer: undefined, scopes: "issues:read", registration: "dynamic", resource_name: "Tracker" });
      assert.deepEqual(s.seen.registered!.redirect_uris, [REDIRECT], "registered with the platform's callback");
      assert.equal(s.seen.registered!.token_endpoint_auth_method, "none");
      const listed = (await listOAuthClients("acme")).find((c) => c.name === "tracker")!;
      assert.equal(listed.resource, `${s.base}/mcp`, "the list shows which server an app is for");

      const config = (await getOAuthClient("acme", "tracker"))!;
      const { url, nonce } = await startOAuthConnect("acme", "TRACKER", config, REDIRECT, "desk");
      const auth = new URL(url);
      assert.equal(auth.searchParams.get("resource"), `${s.base}/mcp`, "RFC 8707 on the authorize request");
      assert.equal(auth.searchParams.get("client_id"), "dyn-client-1");
      assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
      assert.equal(auth.searchParams.get("scope"), "issues:read");

      const done = await completeOAuthConnect(nonce, "good-code", REDIRECT, { iss: `${s.base}/auth` });
      assert.equal(done.stored, "oauth2");
      assert.equal(s.seen.token!.get("resource"), `${s.base}/mcp`, "RFC 8707 on the token request");
      const recipe = JSON.parse(resolveSecrets("acme", ["TRACKER"], "desk").env.TRACKER!.slice("@oauth2 ".length));
      assert.deepEqual(recipe.extra, { resource: `${s.base}/mcp` }, "every refresh asks for the same resource");
      assert.equal(recipe.client_id, "dyn-client-1");
      assert.deepEqual(secretSites("acme", ["TRACKER"], "desk").TRACKER, ["127.0.0.1"], "bound to the server's host: the sandbox never holds the token");
    } finally {
      s.close();
    }
  }));

test("a name bound to another host before: the new token is bound to the server's host alone, in the same write (Codex, FOL-677)", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT });
      setSecret("acme", "TRACKER", "placeholder-before-connect", "desk");
      setSecretSites("acme", "TRACKER", ["proxy.example.com"], "desk");
      const { nonce } = await startOAuthConnect("acme", "TRACKER", (await getOAuthClient("acme", "tracker"))!, REDIRECT, "desk");
      await completeOAuthConnect(nonce, "good-code", REDIRECT, { iss: `${s.base}/auth` });
      assert.deepEqual(secretSites("acme", ["TRACKER"], "desk").TRACKER, ["127.0.0.1"]);
    } finally {
      s.close();
    }
  }));

test("after a consent the saved app keeps its resource, and a reconnect asks for it again; two servers on one authorization server stay two apps (Codex, FOL-677)", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT });
      // A second app with the same client id and token URL, another resource.
      const { saveOAuthClient } = await import("../src/oauth-clients.ts");
      const first = (await getOAuthClient("acme", "tracker"))!;
      await saveOAuthClient("acme", "wiki", { ...first, resource: "https://wiki.example.com/mcp" });
      for (const round of [1, 2]) {
        const { url, nonce } = await startOAuthConnect("acme", "TRACKER", (await getOAuthClient("acme", "tracker"))!, REDIRECT, "desk");
        assert.equal(new URL(url).searchParams.get("resource"), `${s.base}/mcp`, `round ${round}: authorize`);
        await completeOAuthConnect(nonce, "good-code", REDIRECT, { iss: `${s.base}/auth` });
        assert.equal(s.seen.token!.get("resource"), `${s.base}/mcp`, `round ${round}: token`);
        assert.equal((await getOAuthClient("acme", "tracker"))!.resource, `${s.base}/mcp`, `round ${round}: the saved app keeps its resource`);
        assert.equal((await getOAuthClient("acme", "wiki"))!.resource, "https://wiki.example.com/mcp", `round ${round}: the other server's app is untouched`);
      }
    } finally {
      s.close();
    }
  }));

test("a saved app for another server is not replaced; the default name tells paths apart; registration asks for the scopes the consent will", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      assert.notEqual(mcpClientName("https://api.example.com/team-a/mcp"), mcpClientName("https://api.example.com/team-b/mcp"));
      const { saveOAuthClient } = await import("../src/oauth-clients.ts");
      await saveOAuthClient("acme", "taken", { authorize_url: "https://a.example.com/authorize", token_url: "https://a.example.com/token", client_id: "c", client_secret: "", scopes: "", resource: "https://other.example.com/mcp" });
      await assert.rejects(saveMcpClient("acme", `${s.base}/mcp`, { name: "taken", redirectUri: REDIRECT }), /saved app named taken is for https:\/\/other\.example\.com\/mcp/);
      await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT, scopes: "issues:write" });
      assert.equal(s.seen.registered!.scope, "issues:write", "registered for the scopes asked for, not the server's default");
      assert.equal((await getOAuthClient("acme", "tracker"))!.scopes, "issues:write");
    } finally {
      s.close();
    }
  }));

test("a server that takes metadata documents: foldrun's document URL is the client id, nothing is registered", () =>
  withVault(async () => {
    const s = await servers({ cimd: true, dcr: true });
    try {
      const saved = await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT, metadataDocument: "https://dash.example.com/v1/oauth/client-metadata" });
      assert.equal(saved.registration, "metadata-document");
      assert.equal(s.seen.registered, undefined);
      assert.equal((await getOAuthClient("acme", "tracker"))!.client_id, "https://dash.example.com/v1/oauth/client-metadata");
      // A platform with no https address (a laptop) registers instead.
      const local = await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker-local", redirectUri: REDIRECT, metadataDocument: "http://127.0.0.1:3900/v1/oauth/client-metadata" });
      assert.equal(local.registration, "dynamic");
    } finally {
      s.close();
    }
  }));

test("no way to register: the person is told to register an app by hand, with the redirect URL; a client id they give is used", () =>
  withVault(async () => {
    const s = await servers({});
    try {
      await assert.rejects(saveMcpClient("acme", `${s.base}/mcp`, { redirectUri: REDIRECT }), new RegExp(`register one there by hand \\(redirect URL ${REDIRECT.replace(/[/.]/g, "\\$&")}\\)`));
      const saved = await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT, client_id: "by-hand" });
      assert.equal(saved.registration, "manual");
      assert.equal((await getOAuthClient("acme", "tracker"))!.client_id, "by-hand");
    } finally {
      s.close();
    }
  }));

test("a resource that is not https is refused when an app is saved", () =>
  withVault(async () => {
    const { saveOAuthClient } = await import("../src/oauth-clients.ts");
    await assert.rejects(
      saveOAuthClient("acme", "bad", { authorize_url: "https://a.example.com/authorize", token_url: "https://a.example.com/token", client_id: "c", client_secret: "", scopes: "", resource: "http://mcp.example.com/mcp" }),
      /resource must be an https URL/,
    );
  }));

test("a consent answered without iss is refused for an MCP app (mix-up)", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT });
      const { nonce } = await startOAuthConnect("acme", "TRACKER", (await getOAuthClient("acme", "tracker"))!, REDIRECT, "desk");
      await assert.rejects(completeOAuthConnect(nonce, "good-code", REDIRECT, { iss: null }), /answered as nobody/);
    } finally {
      s.close();
    }
  }));

test("an empty scope given on purpose stays empty at registration and on the app", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT, scopes: "" });
      assert.equal(s.seen.registered!.scope, undefined);
      assert.equal((await getOAuthClient("acme", "tracker"))!.scopes, "");
    } finally {
      s.close();
    }
  }));

test("a recipe written straight (PUT /v1/secrets) links to the app for its resource; a URN audience is a refresh extra, not an app; a third resource gets its own name", () =>
  withVault(async () => {
    const { rememberConnection } = await import("../src/oauth-connections.ts");
    const { saveOAuthClient } = await import("../src/oauth-clients.ts");
    const app = { authorize_url: "https://auth.example.com/authorize", token_url: "https://auth.example.com/token", client_id: "shared", client_secret: "", scopes: "" };
    await saveOAuthClient("acme", "mcp-a", { ...app, resource: "https://a.example.com/mcp" });
    await saveOAuthClient("acme", "mcp-b", { ...app, resource: "https://b.example.com/mcp" });
    const recipe = (resource: string) => ({ token_url: app.token_url, client_id: "shared", refresh_token: "r", authorize_url: app.authorize_url, extra: { resource } }) as never;
    assert.equal(await rememberConnection("acme", "B", "desk", recipe("https://b.example.com/mcp")), "mcp-b");
    const urn = await rememberConnection("acme", "U", "desk", recipe("urn:example:api"));
    assert.equal((await getOAuthClient("acme", urn!))!.resource, undefined, "a URN is not an MCP resource");
    const names = new Set<string>();
    for (const host of ["c", "d", "e"]) {
      const n = (await rememberConnection("acme", host.toUpperCase(), "desk", recipe(`https://${host}.example.com/mcp`)))!;
      assert.equal((await getOAuthClient("acme", n))!.resource, `https://${host}.example.com/mcp`, `${host}: its own app`);
      names.add(n);
    }
    assert.equal(names.size, 3, "no app overwrote another");
    assert.equal((await getOAuthClient("acme", "mcp-a"))!.resource, "https://a.example.com/mcp");
  }));

test("two connects racing for one name: the second is refused inside the write, not written over the first", () =>
  withVault(async () => {
    const { saveOAuthClient } = await import("../src/oauth-clients.ts");
    const app = { authorize_url: "https://auth.example.com/authorize", token_url: "https://auth.example.com/token", client_id: "c", client_secret: "", scopes: "" };
    const results = await Promise.allSettled([
      saveOAuthClient("acme", "same", { ...app, resource: "https://a.example.com/mcp" }, { only: "resource" }),
      saveOAuthClient("acme", "same", { ...app, resource: "https://b.example.com/mcp" }, { only: "resource" }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    await assert.rejects(saveOAuthClient("acme", "same", { ...app, resource: "https://*.example.com/mcp" }), /one domain name/);
  }));

test("a reconnect goes through the app the connection record names, and that app keeps the resource — loopback resources included (Codex r3)", () =>
  withVault(async () => {
    const s = await servers({ dcr: true });
    try {
      const { clientForSecret } = await import("../src/oauth-connections.ts");
      await saveMcpClient("acme", `${s.base}/mcp`, { name: "tracker", redirectUri: REDIRECT });
      let app = (await getOAuthClient("acme", "tracker"))!;
      for (const round of [1, 2, 3]) {
        const { url, nonce } = await startOAuthConnect("acme", "TRACKER", app, REDIRECT, "desk");
        assert.equal(new URL(url).searchParams.get("resource"), `${s.base}/mcp`, `round ${round}: authorize`);
        await completeOAuthConnect(nonce, "good-code", REDIRECT, { iss: `${s.base}/auth` });
        assert.equal(s.seen.token!.get("resource"), `${s.base}/mcp`, `round ${round}: token`);
        // The next round starts where a person's Reconnect does: the app the
        // connection record links to.
        const linked = await clientForSecret("acme", "TRACKER", "desk");
        assert.equal(linked, "tracker", `round ${round}: linked to the MCP app, not an unscoped copy`);
        app = (await getOAuthClient("acme", linked!))!;
        assert.equal(app.resource, `${s.base}/mcp`);
      }
    } finally {
      s.close();
    }
  }));

test("generated names: every taken one is skipped, none is written over", () =>
  withVault(async () => {
    const { rememberConnection } = await import("../src/oauth-connections.ts");
    const { saveOAuthClient } = await import("../src/oauth-clients.ts");
    const other = { authorize_url: "https://other.example.com/a", token_url: "https://other.example.com/t", client_id: "zzz", client_secret: "", scopes: "" };
    // Occupy the base and the client-id names with unrelated apps.
    await saveOAuthClient("acme", "example", other);
    await saveOAuthClient("acme", "example-shared", other);
    const recipe = { token_url: "https://auth.example.com/token", client_id: "shared", refresh_token: "r", authorize_url: "https://auth.example.com/authorize", extra: { resource: "https://c.example.com/mcp" } } as never;
    const n = (await rememberConnection("acme", "C", "desk", recipe))!;
    assert.ok(n !== "example" && n !== "example-shared", n);
    assert.equal((await getOAuthClient("acme", "example"))!.token_url, other.token_url, "the base name's app is untouched");
    assert.equal((await getOAuthClient("acme", "example-shared"))!.token_url, other.token_url);
    assert.equal((await getOAuthClient("acme", n))!.resource, "https://c.example.com/mcp");
  }));
