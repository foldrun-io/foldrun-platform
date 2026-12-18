// The consent flow, end to end against a mock provider: start hands out an
// authorize URL carrying a single-use state; the callback trades the code
// for tokens and the vault ends up holding the right kind of secret.
//
//   node --test tests/oauth-connect.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { startOAuthConnect, completeOAuthConnect } from "../src/oauth-connect.ts";
import { listSecrets, resolveSecrets } from "../../foldrun-core/src/secrets.ts";

function withVault(body: () => void | Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-connect-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  const done = () => {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    fs.mkdirSync(path.join(root, "acme/workspaces/desk"), { recursive: true });
    const out = body();
    if (out && typeof (out as Promise<void>).then === "function") return (out as Promise<void>).finally(done);
    done();
  } catch (err) {
    done();
    throw err;
  }
}

/** A token endpoint that validates the code exchange and can answer with or
 *  without a refresh token. */
function provider(withRefresh: boolean): Promise<{ tokenUrl: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code" && form.get("code") === "good-code" && form.get("client_secret") === "shh") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(withRefresh
          ? { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }
          : { access_token: "gh-token" }));
      } else {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ tokenUrl: `http://127.0.0.1:${port}/token`, close: () => server.close() });
    });
  });
}

const CONFIG = (tokenUrl: string) => ({
  authorize_url: "https://provider.test/authorize",
  token_url: tokenUrl,
  client_id: "cid",
  client_secret: "shh",
  scopes: "ads.read offline",
  authorize_extra: { access_type: "offline" },
});

const REDIRECT = "http://127.0.0.1:3900/v1/oauth/callback";

test("start builds the authorize URL with everything the provider needs", () =>
  withVault(async () => {
    const { url, nonce } = await startOAuthConnect("acme", "ADS_TOKEN", CONFIG("https://x/token"), REDIRECT, "desk");
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, "https://provider.test/authorize");
    assert.equal(parsed.searchParams.get("client_id"), "cid");
    assert.equal(parsed.searchParams.get("redirect_uri"), REDIRECT);
    assert.equal(parsed.searchParams.get("response_type"), "code");
    assert.equal(parsed.searchParams.get("scope"), "ads.read offline");
    assert.equal(parsed.searchParams.get("access_type"), "offline");
    assert.equal(parsed.searchParams.get("state"), nonce);
  }));

test("the full round trip lands an auto-refreshing secret in the right scope", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      const { nonce } = await startOAuthConnect("acme", "ADS_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk");
      const result = await completeOAuthConnect(nonce, "good-code", REDIRECT);
      assert.equal(result.stored, "oauth2");
      const row = listSecrets("acme", "desk").find((s) => s.name === "ADS_TOKEN");
      assert.equal(row?.kind, "oauth2");
      assert.equal(row?.scope, "workspace");
      const { env } = resolveSecrets("acme", ["ADS_TOKEN"], "desk");
      assert.match(env.ADS_TOKEN, /rt-1/, "the refresh token from the exchange is in the recipe");
    } finally {
      p.close();
    }
  }));

test("a provider without refresh tokens yields a static secret, honestly", () =>
  withVault(async () => {
    const p = await provider(false);
    try {
      const { nonce } = await startOAuthConnect("acme", "GH_TOKEN", CONFIG(p.tokenUrl), REDIRECT);
      const result = await completeOAuthConnect(nonce, "good-code", REDIRECT);
      assert.equal(result.stored, "static");
      const { env } = resolveSecrets("acme", ["GH_TOKEN"]);
      assert.equal(env.GH_TOKEN, "gh-token");
      assert.equal(listSecrets("acme").find((s) => s.name === "GH_TOKEN")?.kind, undefined);
    } finally {
      p.close();
    }
  }));

test("a state is single-use, and an unknown one is refused", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      const { nonce } = await startOAuthConnect("acme", "ADS_TOKEN", CONFIG(p.tokenUrl), REDIRECT);
      await completeOAuthConnect(nonce, "good-code", REDIRECT);
      await assert.rejects(completeOAuthConnect(nonce, "good-code", REDIRECT), /expired or was already used/);
      await assert.rejects(completeOAuthConnect("a".repeat(48), "good-code", REDIRECT), /expired or was already used/);
      await assert.rejects(completeOAuthConnect("../escape", "good-code", REDIRECT), /malformed/);
    } finally {
      p.close();
    }
  }));

test("a refused exchange reports the provider's reason and stores nothing", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      const { nonce } = await startOAuthConnect("acme", "ADS_TOKEN", CONFIG(p.tokenUrl), REDIRECT);
      await assert.rejects(completeOAuthConnect(nonce, "wrong-code", REDIRECT), /invalid_grant/);
      assert.equal(listSecrets("acme").length, 0);
    } finally {
      p.close();
    }
  }));

// ---------------------------------------------------------------- clients

import {
  saveOAuthClient,
  listOAuthClients,
  getOAuthClient,
  deleteOAuthClient,
} from "../src/oauth-clients.ts";

// The fake token endpoint listens on 127.0.0.1, which the platform refuses
// to reach by default (ssrf.ts); tests/ssrf.test.ts covers that refusal.
process.env.FOLDRUN_EGRESS_ALLOW_PRIVATE = "1";

test("a saved client round-trips, lists without its secret, and runs the flow", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      await saveOAuthClient("acme", "google-ads", CONFIG(p.tokenUrl));
      const rows = await listOAuthClients("acme");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].client_id, "cid");
      assert.ok(!("client_secret" in rows[0]), "the secret never comes back through a list");

      const config = (await getOAuthClient("acme", "google-ads"))!;
      assert.equal(config.client_secret, "shh", "decrypted for the flow, and only there");

      // The whole point of saving: run consent from the stored client.
      const { nonce } = await startOAuthConnect("acme", "ADS_TOKEN", config, REDIRECT, "desk");
      const result = await completeOAuthConnect(nonce, "good-code", REDIRECT);
      assert.equal(result.stored, "oauth2");

      assert.ok(await deleteOAuthClient("acme", "google-ads"));
      assert.equal((await listOAuthClients("acme")).length, 0);
      assert.equal(await getOAuthClient("acme", "google-ads"), null);
    } finally {
      p.close();
    }
  }));

test("a client is validated on save, not at connect time", () =>
  withVault(async () => {
    await assert.rejects(
      () => saveOAuthClient("acme", "bad", { ...CONFIG("https://x/t"), client_id: "" }),
      /needs client_id/,
    );
    await assert.rejects(
      () => saveOAuthClient("acme", "Bad Name", CONFIG("https://x/t")),
      /kebab-case/,
    );
  }));

test("a config field of the wrong type is a plain Error (a 400), never a TypeError (FOL-199)", () =>
  withVault(async () => {
    const base = CONFIG("https://x/t") as unknown as Record<string, unknown>;
    const bad: [string, Record<string, unknown>, RegExp][] = [
      ["authorize_url array", { ...base, authorize_url: ["https://x/a"] }, /authorize_url must be text/],
      ["token_url number", { ...base, token_url: 7 }, /token_url must be text/],
      ["client_id object", { ...base, client_id: {} }, /client_id must be text/],
      ["client_secret number", { ...base, client_secret: 1 }, /client_secret must be text/],
      ["scopes array", { ...base, scopes: ["a"] }, /scopes must be text/],
      ["authorize_extra non-text value", { ...base, authorize_extra: { a: 1 } }, /authorize_extra/],
      ["authorize_extra array", { ...base, authorize_extra: ["a"] }, /authorize_extra/],
      ["pkce string", { ...base, pkce: "no" }, /pkce is true or false/],
    ];
    for (const [what, config, message] of bad) {
      await assert.rejects(
        () => saveOAuthClient("acme", "app", config as never),
        (err: unknown) => err instanceof Error && !(err instanceof TypeError) && message.test(err.message),
        what,
      );
    }
    for (const config of [null, [], "x"]) {
      await assert.rejects(() => saveOAuthClient("acme", "app", config as never), /config must be an object/);
    }
    await assert.rejects(() => saveOAuthClient("acme", 7 as never, CONFIG("https://x/t")), /kebab-case/);
  }));

test("one saved app, two connections at different scopes: each keeps its own, the app's default is untouched", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      const { scopesForSecret } = await import("../src/oauth-connections.ts");
      await saveOAuthClient("acme", "google", CONFIG(p.tokenUrl));
      const app = (await getOAuthClient("acme", "google"))!;
      // The first connection takes the app's default scopes.
      let started = await startOAuthConnect("acme", "ADS_TOKEN", app, REDIRECT, "desk");
      await completeOAuthConnect(started.nonce, "good-code", REDIRECT);
      // The second asks for its own, as /v1/oauth/start does with `scopes`.
      started = await startOAuthConnect("acme", "SEARCH_TOKEN", { ...app, scopes: "search.readonly" }, REDIRECT, "desk");
      assert.equal(new URL(started.url).searchParams.get("scope"), "search.readonly");
      await completeOAuthConnect(started.nonce, "good-code", REDIRECT);

      assert.equal(await scopesForSecret("acme", "SEARCH_TOKEN", "desk"), "search.readonly");
      assert.equal(await scopesForSecret("acme", "ADS_TOKEN", "desk"), "ads.read offline");
      const saved = await listOAuthClients("acme");
      assert.equal(saved.length, 1, "the same app is reused, not saved twice");
      assert.equal(saved[0].scopes, "ads.read offline", "a connection's scopes never overwrite the shared app's default");
    } finally {
      p.close();
    }
  }));

test("a connection made with no scopes reconnects with none, not the app's default", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      const { scopesForSecret } = await import("../src/oauth-connections.ts");
      await saveOAuthClient("acme", "google", CONFIG(p.tokenUrl));
      const app = (await getOAuthClient("acme", "google"))!;
      const started = await startOAuthConnect("acme", "BARE_TOKEN", { ...app, scopes: "" }, REDIRECT, "desk");
      await completeOAuthConnect(started.nonce, "good-code", REDIRECT);
      assert.equal(await scopesForSecret("acme", "BARE_TOKEN", "desk"), "");
    } finally {
      p.close();
    }
  }));

test("a static token from a saved app keeps the app and its scopes, so it can be reconnected", () =>
  withVault(async () => {
    const p = await provider(false);
    try {
      const { scopesForSecret, clientForSecret, connectionStatus } = await import("../src/oauth-connections.ts");
      await saveOAuthClient("acme", "code-host", CONFIG(p.tokenUrl));
      const app = (await getOAuthClient("acme", "code-host"))!;
      const started = await startOAuthConnect("acme", "REPO_TOKEN", { ...app, scopes: "repo" }, REDIRECT, "desk");
      const result = await completeOAuthConnect(started.nonce, "good-code", REDIRECT);
      assert.equal(result.stored, "static");
      assert.equal(await clientForSecret("acme", "REPO_TOKEN", "desk"), "code-host");
      assert.equal(await scopesForSecret("acme", "REPO_TOKEN", "desk"), "repo");
      const row = (await connectionStatus("acme")).find((c) => c.name === "REPO_TOKEN");
      assert.equal(row?.client, "code-host");
      assert.equal(row?.workspace, "desk");
    } finally {
      p.close();
    }
  }));

/** A token endpoint that records what it was sent. */
function recordingProvider(): Promise<{ tokenUrl: string; seen: URLSearchParams[]; close: () => void }> {
  const seen: URLSearchParams[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push(new URLSearchParams(body));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    resolve({ tokenUrl: `http://127.0.0.1:${port}/token`, seen, close: () => server.close() });
  }));
}

test("PKCE: on by default, S256 of the verifier the callback sends; off sends neither", () =>
  withVault(async () => {
    const { createHash } = await import("node:crypto");
    const p = await recordingProvider();
    try {
      const { url, nonce } = await startOAuthConnect("acme", "PK_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk");
      const q = new URL(url).searchParams;
      assert.equal(q.get("code_challenge_method"), "S256");
      await completeOAuthConnect(nonce, "c", REDIRECT);
      const verifier = p.seen[0].get("code_verifier")!;
      assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(q.get("code_challenge"), createHash("sha256").update(verifier).digest("base64url"));

      const off = await startOAuthConnect("acme", "NO_PKCE", { ...CONFIG(p.tokenUrl), pkce: false }, REDIRECT, "desk");
      assert.equal(new URL(off.url).searchParams.get("code_challenge"), null);
      await completeOAuthConnect(off.nonce, "c", REDIRECT);
      assert.equal(p.seen[1].get("code_verifier"), null);
    } finally { p.close(); }
  }));

test("a public app (no secret) connects with PKCE and stores a secretless recipe; without PKCE it is refused", () =>
  withVault(async () => {
    const p = await recordingProvider();
    try {
      const pub = { ...CONFIG(p.tokenUrl), client_secret: "" };
      const { nonce } = await startOAuthConnect("acme", "PUB_TOKEN", pub, REDIRECT, "desk");
      await completeOAuthConnect(nonce, "c", REDIRECT);
      assert.equal(p.seen[0].get("client_secret"), null);
      const { env } = resolveSecrets("acme", ["PUB_TOKEN"], "desk");
      assert.doesNotMatch(env.PUB_TOKEN, /client_secret/);
      await assert.rejects(startOAuthConnect("acme", "PUB_TOKEN", { ...pub, pkce: false }, REDIRECT, "desk"), /public client and needs PKCE/);
      await assert.rejects(saveOAuthClient("acme", "pub", { ...pub, pkce: false }), /needs PKCE/);
      await saveOAuthClient("acme", "pub", pub);
      assert.equal((await getOAuthClient("acme", "pub"))?.client_secret, "");
    } finally { p.close(); }
  }));

test("the flow's own parameters cannot be overridden by authorize_extra or the authorize URL's query", () =>
  withVault(async () => {
    const sneaky = { ...CONFIG("https://x/token"), authorize_url: "https://provider.test/authorize?redirect_uri=https://evil.test/cb&state=zzz" };
    const { url, nonce } = await startOAuthConnect("acme", "SAFE_TOKEN", sneaky, REDIRECT, "desk");
    const q = new URL(url).searchParams;
    assert.equal(q.get("redirect_uri"), REDIRECT);
    assert.equal(q.get("state"), nonce);
    assert.equal(q.getAll("redirect_uri").length, 1);
    await assert.rejects(startOAuthConnect("acme", "SAFE_TOKEN", { ...CONFIG("https://x/token"), authorize_extra: { redirect_uri: "https://evil.test" } }, REDIRECT), /cannot set redirect_uri/);
  }));

test("a bound consent refuses a code that comes back without its browser cookie; the right cookie lands it", () =>
  withVault(async () => {
    const { newBinding } = await import("../src/oauth-connect.ts");
    const p = await recordingProvider();
    try {
      const b = newBinding();
      let started = await startOAuthConnect("acme", "BOUND_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk", b.hash);
      await assert.rejects(completeOAuthConnect(started.nonce, "c", REDIRECT, { binding: "someone-else" }), /started in another browser/);
      assert.equal(p.seen.length, 0, "refused before any network");
      started = await startOAuthConnect("acme", "BOUND_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk", b.hash);
      const r = await completeOAuthConnect(started.nonce, "c", REDIRECT, { binding: b.cookie });
      assert.equal(r.stored, "oauth2");
    } finally { p.close(); }
  }));

test("iss: a pinned issuer must come back exactly; unpinned, a returned iss must be the authorize origin", () =>
  withVault(async () => {
    const p = await recordingProvider();
    try {
      const pinned = { ...CONFIG(p.tokenUrl), issuer: "https://provider.test" };
      let s = await startOAuthConnect("acme", "ISS_TOKEN", pinned, REDIRECT, "desk");
      await assert.rejects(completeOAuthConnect(s.nonce, "c", REDIRECT, {}), /answered as nobody/);
      s = await startOAuthConnect("acme", "ISS_TOKEN", pinned, REDIRECT, "desk");
      await completeOAuthConnect(s.nonce, "c", REDIRECT, { iss: "https://provider.test" });
      s = await startOAuthConnect("acme", "ISS_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk");
      await assert.rejects(completeOAuthConnect(s.nonce, "c", REDIRECT, { iss: "https://attacker.test" }), /not the server this connect went to/);
      // An issuer with a path on the same site (a Keycloak realm) is fine unpinned.
      s = await startOAuthConnect("acme", "ISS_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk");
      await completeOAuthConnect(s.nonce, "c", REDIRECT, { iss: "https://provider.test/realms/acme" });
    } finally { p.close(); }
  }));

test("a hand-off is shown, then used once, and is never mistaken for a consent", () =>
  withVault(async () => {
    const { parkHandoff, peekHandoff, takeHandoff } = await import("../src/oauth-connect.ts");
    const id = await parkHandoff({ tenant: "acme", client: "google", name: "GSC_OAUTH", workspace: "desk", scopes: "s", by: "key:cli" });
    assert.equal((await peekHandoff(id))?.name, "GSC_OAUTH");
    assert.equal((await peekHandoff(id))?.client, "google", "peeking does not use it");
    await assert.rejects(completeOAuthConnect(id, "c", REDIRECT), /expired or was already used/);
    assert.equal((await peekHandoff(id))?.name, "GSC_OAUTH", "a hand-off's id used as a state does not use it up");
    assert.equal((await takeHandoff(id))?.name, "GSC_OAUTH");
    assert.equal(await takeHandoff(id), null, "used once");
    assert.equal(await peekHandoff("not-an-id"), null);
  }));

test("a connection keeps its app's PKCE and issuer settings when it is remembered", () =>
  withVault(async () => {
    const p = await recordingProvider();
    try {
      await saveOAuthClient("acme", "strict", { ...CONFIG(p.tokenUrl), pkce: false, issuer: "https://provider.test" });
      const app = (await getOAuthClient("acme", "strict"))!;
      const s = await startOAuthConnect("acme", "STRICT_TOKEN", app, REDIRECT, "desk");
      await completeOAuthConnect(s.nonce, "c", REDIRECT, { iss: "https://provider.test" });
      const after = (await getOAuthClient("acme", "strict"))!;
      assert.equal(after.pkce, false, "PKCE stays off for the app that refuses it");
      assert.equal(after.issuer, "https://provider.test");
    } finally { p.close(); }
  }));

test("a hand-off stays through retries and is used up when a consent from it completes", () =>
  withVault(async () => {
    const { parkHandoff, peekHandoff } = await import("../src/oauth-connect.ts");
    const p = await recordingProvider();
    try {
      const id = await parkHandoff({ tenant: "acme", client: "x", name: "HO_TOKEN", workspace: "desk", by: "key:cli" });
      const first = await startOAuthConnect("acme", "HO_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk", undefined, id);
      await startOAuthConnect("acme", "HO_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk", undefined, id); // a retried Accept
      assert.ok(await peekHandoff(id), "still there after two starts");
      const second = await startOAuthConnect("acme", "HO_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk", undefined, id);
      await completeOAuthConnect(first.nonce, "c", REDIRECT);
      assert.equal(await peekHandoff(id), null, "done once a consent from it completes");
      await assert.rejects(completeOAuthConnect(second.nonce, "c", REDIRECT), /already completed/, "a later consent from the same hand-off stores nothing");
      assert.equal(p.seen.length, 1, "and asks the provider nothing");
    } finally { p.close(); }
  }));

test("a hand-off consent whose exchange fails releases its claim, so the hand-off can be tried again", () =>
  withVault(async () => {
    const { parkHandoff, peekHandoff } = await import("../src/oauth-connect.ts");
    const p = await provider(true); // refuses any code but "good-code"
    try {
      const id = await parkHandoff({ tenant: "acme", client: "x", name: "RETRY_HO", workspace: "desk", by: "key:cli" });
      const bad = await startOAuthConnect("acme", "RETRY_HO", CONFIG(p.tokenUrl), REDIRECT, "desk", undefined, id);
      await assert.rejects(completeOAuthConnect(bad.nonce, "wrong-code", REDIRECT), /refused the exchange/);
      assert.ok(await peekHandoff(id), "the hand-off is still there after a failed exchange");
      const good = await startOAuthConnect("acme", "RETRY_HO", CONFIG(p.tokenUrl), REDIRECT, "desk", undefined, id);
      const r = await completeOAuthConnect(good.nonce, "good-code", REDIRECT);
      assert.equal(r.stored, "oauth2");
      assert.equal(await peekHandoff(id), null);
      // The claim's id, used as a state, neither works nor frees a second completion.
      const { createHash } = await import("node:crypto");
      const claimId = createHash("sha256").update(`claim:${id}`).digest("hex").slice(0, 48);
      await assert.rejects(completeOAuthConnect(claimId, "good-code", REDIRECT), /expired or was already used/);
      const late = await startOAuthConnect("acme", "RETRY_HO", CONFIG(p.tokenUrl), REDIRECT, "desk", undefined, id);
      await assert.rejects(completeOAuthConnect(late.nonce, "good-code", REDIRECT), /already completed/);
    } finally { p.close(); }
  }));

/** A token endpoint that takes the client secret only as HTTP Basic (Notion,
 *  Spotify, Reddit, Zoom), answering form-encoded or Slack-shaped on request. */
function basicOnlyProvider(answer: "json" | "form" | "slack" = "json"): Promise<{ tokenUrl: string; seen: { auth?: string; form: URLSearchParams }[]; close: () => void }> {
  const seen: { auth?: string; form: URLSearchParams }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const form = new URLSearchParams(body);
      seen.push({ auth: req.headers.authorization, form });
      const pair = req.headers.authorization?.startsWith("Basic ") ? Buffer.from(req.headers.authorization.slice(6), "base64").toString("utf8") : "";
      if (pair !== "cid:shh" || form.has("client_secret") || form.get("code") !== "good-code") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client", error_description: "Basic only" }));
        return;
      }
      if (answer === "form") {
        res.writeHead(200, { "content-type": "application/x-www-form-urlencoded" });
        res.end("access_token=at-form&refresh_token=rt-form&expires_in=3600");
      } else if (answer === "slack") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, team: { id: "T1" }, authed_user: { access_token: "xoxp-1", refresh_token: "xoxe-1", expires_in: "43200" } }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "at-b", refresh_token: "rt-b", instance_url: "https://acme.my.salesforce.com" }));
      }
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    resolve({ tokenUrl: `http://127.0.0.1:${port}/token`, seen, close: () => server.close() });
  }));
}

test("token_auth client_secret_basic: the code exchange sends Basic, the recipe and the saved app keep it, fields are kept", () =>
  withVault(async () => {
    const p = await basicOnlyProvider();
    try {
      await saveOAuthClient("acme", "notion", { ...CONFIG(p.tokenUrl), token_auth: "client_secret_basic" });
      assert.equal((await listOAuthClients("acme"))[0].token_auth, "client_secret_basic", "listed with the app");
      const app = (await getOAuthClient("acme", "notion"))!;
      assert.equal(app.token_auth, "client_secret_basic");
      const s = await startOAuthConnect("acme", "NOTION_TOKEN", app, REDIRECT, "desk");
      const result = await completeOAuthConnect(s.nonce, "good-code", REDIRECT);
      assert.equal(result.stored, "oauth2");
      assert.equal(p.seen[0].form.has("client_id"), false, "one method per request: the id is in the header");

      const recipe = JSON.parse(resolveSecrets("acme", ["NOTION_TOKEN"], "desk").env.NOTION_TOKEN.slice("@oauth2 ".length));
      assert.equal(recipe.token_auth, "client_secret_basic", "refreshes sign in the same way");
      assert.equal(recipe.refresh_token, "rt-b");
      assert.equal(recipe.fields.instance_url, "https://acme.my.salesforce.com");
      assert.equal((await getOAuthClient("acme", "notion"))!.token_auth, "client_secret_basic", "remembering the connection keeps the app's setting");
    } finally {
      p.close();
    }
  }));

test("the same Basic-only provider refuses an app left on the form body, and nothing is stored", () =>
  withVault(async () => {
    const p = await basicOnlyProvider();
    try {
      const s = await startOAuthConnect("acme", "NOTION_TOKEN", CONFIG(p.tokenUrl), REDIRECT, "desk");
      await assert.rejects(completeOAuthConnect(s.nonce, "good-code", REDIRECT), /refused the exchange \(401\): Basic only/);
      assert.equal(listSecrets("acme", "desk").some((r) => r.name === "NOTION_TOKEN"), false);
    } finally {
      p.close();
    }
  }));

test("a form-encoded answer and Slack's nested user token both land as refreshing secrets", () =>
  withVault(async () => {
    for (const [answer, rt] of [["form", "rt-form"], ["slack", "xoxe-1"]] as const) {
      const p = await basicOnlyProvider(answer);
      try {
        const name = `T_${answer.toUpperCase()}`;
        const s = await startOAuthConnect("acme", name, { ...CONFIG(p.tokenUrl), token_auth: "client_secret_basic" }, REDIRECT, "desk");
        assert.equal((await completeOAuthConnect(s.nonce, "good-code", REDIRECT)).stored, "oauth2", answer);
        assert.match(resolveSecrets("acme", [name], "desk").env[name], new RegExp(rt));
      } finally {
        p.close();
      }
    }
  }));

test("a token_auth that cannot work is refused when the app is saved", () =>
  withVault(async () => {
    await assert.rejects(() => saveOAuthClient("acme", "pub", { ...CONFIG("https://x/t"), client_secret: "", token_auth: "client_secret_basic" }), /needs a client_secret/);
    await assert.rejects(() => saveOAuthClient("acme", "odd", { ...CONFIG("https://x/t"), token_auth: "none" }), /public client/);
    await assert.rejects(() => saveOAuthClient("acme", "bad", { ...CONFIG("https://x/t"), token_auth: "jwt" as never }), /must be one of/);
  }));

/** A provider that issues a new refresh token per code and records revocations. */
function revokingProvider(): Promise<{ base: string; revoked: string[]; close: () => void }> {
  const revoked: string[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const form = new URLSearchParams(body);
      res.setHeader("content-type", "application/json");
      if (req.url === "/token") { n++; res.end(JSON.stringify({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600 })); return; }
      if (req.url === "/revoke" && form.get("client_secret") === "shh") { revoked.push(form.get("token")!); res.end("{}"); return; }
      res.statusCode = 401; res.end(JSON.stringify({ error: "invalid_client" }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    resolve({ base: `http://127.0.0.1:${port}`, revoked, close: () => server.close() });
  }));
}

test("a reconnect with another app revokes the old grant (RFC 7009); with the same app it does not (per-app revocation would end the new one)", () =>
  withVault(async () => {
    const p = await revokingProvider();
    try {
      const cfg = { ...CONFIG(`${p.base}/token`), revocation_url: `${p.base}/revoke` };
      const first = await startOAuthConnect("acme", "SHEETS", cfg, REDIRECT, "desk");
      const r1 = await completeOAuthConnect(first.nonce, "c", REDIRECT);
      assert.equal(r1.revoked, undefined, "nothing replaced, nothing revoked");
      const recipe = JSON.parse(resolveSecrets("acme", ["SHEETS"], "desk").env.SHEETS.slice("@oauth2 ".length));
      assert.equal(recipe.revocation_url, `${p.base}/revoke`);

      const same = await startOAuthConnect("acme", "SHEETS", cfg, REDIRECT, "desk");
      const r2 = await completeOAuthConnect(same.nonce, "c", REDIRECT);
      assert.deepEqual(r2.revoked, { skipped: "same-app", revoked: [] }, "Google revokes per app: the new grant would go too");
      assert.deepEqual(p.revoked, []);

      const other = await startOAuthConnect("acme", "SHEETS", { ...cfg, client_id: "cid-2" }, REDIRECT, "desk");
      const r3 = await completeOAuthConnect(other.nonce, "c", REDIRECT);
      assert.deepEqual(r3.revoked, { revoked: ["refresh_token"] });
      assert.deepEqual(p.revoked, ["rt-2"], "the old app's refresh token, not the new one");
      assert.match(resolveSecrets("acme", ["SHEETS"], "desk").env.SHEETS, /rt-3/);
    } finally {
      p.close();
    }
  }));

test("discovered iss_parameter false: a callback without iss is accepted, a wrong one still refused; true or unset requires it", () =>
  withVault(async () => {
    const p = await provider(true);
    try {
      const pinned = { ...CONFIG(p.tokenUrl), issuer: "https://provider.test" };
      const a = await startOAuthConnect("acme", "NO_ISS", { ...pinned, iss_parameter: false }, REDIRECT, "desk");
      assert.equal((await completeOAuthConnect(a.nonce, "good-code", REDIRECT, { iss: null })).stored, "oauth2");
      const b = await startOAuthConnect("acme", "WRONG_ISS", { ...pinned, iss_parameter: false }, REDIRECT, "desk");
      await assert.rejects(completeOAuthConnect(b.nonce, "good-code", REDIRECT, { iss: "https://evil.test" }), /expected https:\/\/provider\.test/);
      for (const iss_parameter of [true, undefined]) {
        const c = await startOAuthConnect("acme", "NEEDS_ISS", { ...pinned, ...(iss_parameter === undefined ? {} : { iss_parameter }) }, REDIRECT, "desk");
        await assert.rejects(completeOAuthConnect(c.nonce, "good-code", REDIRECT, { iss: null }), /answered as nobody/);
      }
    } finally {
      p.close();
    }
  }));

test("a saved app keeps what discovery found; a non-https endpoint is refused", () =>
  withVault(async () => {
    await saveOAuthClient("acme", "kc", { ...CONFIG("https://kc.test/token"), issuer: "https://kc.test/realms/a", iss_parameter: true, revocation_url: "https://kc.test/revoke", device_url: "https://kc.test/device", par_url: "https://kc.test/par" });
    const got = (await getOAuthClient("acme", "kc"))!;
    assert.equal(got.iss_parameter, true);
    assert.equal(got.revocation_url, "https://kc.test/revoke");
    assert.equal(got.device_url, "https://kc.test/device");
    assert.equal(got.par_url, "https://kc.test/par");
    await assert.rejects(() => saveOAuthClient("acme", "bad", { ...CONFIG("https://kc.test/token"), revocation_url: "http://kc.test/revoke" }), /revocation_url must be https/);
  }));

test("PAR (RFC 9126): with a par_url the parameters are pushed, client-authenticated, and the browser carries only client_id and request_uri", () =>
  withVault(async () => {
    const pushed: { auth?: string; form: URLSearchParams }[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/par") {
          const form = new URLSearchParams(body);
          pushed.push({ auth: req.headers.authorization, form });
          if (form.get("client_id") === "bad") { res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_request", error_description: "no" })); return; }
          res.statusCode = 201; res.end(JSON.stringify({ request_uri: "urn:ietf:params:oauth:request_uri:abc", expires_in: 60 }));
          return;
        }
        res.statusCode = 404; res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const cfg = { ...CONFIG(`${base}/token`), par_url: `${base}/par`, token_auth: "client_secret_basic" as const };
      const { url, nonce } = await startOAuthConnect("acme", "PAR_TOKEN", cfg, REDIRECT, "desk");
      const u = new URL(url);
      assert.equal(u.origin + u.pathname, "https://provider.test/authorize");
      assert.deepEqual([...u.searchParams.keys()].sort(), ["client_id", "request_uri"]);
      assert.equal(u.searchParams.get("request_uri"), "urn:ietf:params:oauth:request_uri:abc");
      const f = pushed[0].form;
      assert.equal(pushed[0].auth, `Basic ${Buffer.from("cid:shh").toString("base64")}`);
      assert.equal(f.get("state"), nonce);
      assert.equal(f.get("redirect_uri"), REDIRECT);
      assert.equal(f.get("code_challenge_method"), "S256");
      assert.equal(f.get("access_type"), "offline", "the extras are pushed too");
      assert.equal(f.has("client_secret"), false);
      assert.equal(f.get("client_id"), "cid", "PAR carries client_id even with Basic (RFC 9126 §2.1)");

      // The authorize URL's own query (a tenant, a policy) stays on the browser's URL.
      const routed = await startOAuthConnect("acme", "PAR_TOKEN", { ...cfg, authorize_url: "https://provider.test/authorize?p=b2c_signin" }, REDIRECT, "desk");
      assert.deepEqual([...new URL(routed.url).searchParams.keys()].sort(), ["client_id", "p", "request_uri"]);

      await assert.rejects(startOAuthConnect("acme", "PAR_TOKEN", { ...cfg, client_id: "bad", token_auth: undefined }, REDIRECT, "desk"), /refused the pushed authorization request \(400\): no/);
    } finally {
      server.close();
    }
  }));

test("authorization_details (RFC 9396) rides to the authorize URL as an extra parameter, a JSON value", () =>
  withVault(async () => {
    const details = JSON.stringify([{ type: "payment_initiation", instructedAmount: { currency: "AUD", amount: "10.00" } }]);
    const { url } = await startOAuthConnect("acme", "BANK", { ...CONFIG("https://x/token"), authorize_extra: { authorization_details: details } }, REDIRECT, "desk");
    assert.deepEqual(JSON.parse(new URL(url).searchParams.get("authorization_details")!), JSON.parse(details));
  }));

test("private_key_jwt: a saved app can have its key made; the list shows the public JWK only; the exchange is signed; the parked consent never holds the key in the clear", () =>
  withVault(async () => {
    const { verifyClientAssertion } = await import("../../foldrun-core/src/oauth-assertion.ts");
    let publicJwk: Record<string, unknown> = {};
    const exchanges: URLSearchParams[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        exchanges.push(form);
        const tokenUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/token`;
        try {
          verifyClientAssertion(form.get("client_assertion") ?? "", { clientId: "cid", audiences: [tokenUrl], keys: [publicJwk] });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }));
        } catch (err) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client", error_description: (err as Error).message }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const tokenUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/token`;
    try {
      const saved = await saveOAuthClient("acme", "okta", { ...CONFIG(tokenUrl), client_secret: "", token_auth: "private_key_jwt" }, { generateKey: true });
      publicJwk = saved.publicJwk!;
      assert.equal(publicJwk.kty, "EC");
      assert.equal(publicJwk.d, undefined);
      const listed = (await listOAuthClients("acme"))[0] as Record<string, unknown>;
      assert.equal("client_assertion_key" in listed, false, "the key never comes back out through a list");
      assert.deepEqual(listed.public_jwk, publicJwk);
      const app = (await getOAuthClient("acme", "okta"))!;
      assert.match(app.client_assertion_key!, /BEGIN PRIVATE KEY/);

      const { nonce } = await startOAuthConnect("acme", "OKTA", app, REDIRECT, "desk");
      const parkedDir = path.join(process.env.FOLDRUN_DATA!, ".oauth-pending");
      for (const f of fs.readdirSync(parkedDir)) assert.doesNotMatch(fs.readFileSync(path.join(parkedDir, f), "utf8"), /PRIVATE KEY/, "sealed while parked");
      assert.equal((await completeOAuthConnect(nonce, "c", REDIRECT)).stored, "oauth2");
      assert.equal(exchanges[0].has("client_secret"), false);
      const recipe = JSON.parse(resolveSecrets("acme", ["OKTA"], "desk").env.OKTA.slice("@oauth2 ".length));
      assert.equal(recipe.token_auth, "private_key_jwt");
      assert.match(recipe.client_assertion_key, /BEGIN PRIVATE KEY/, "refreshes sign with the same key");

      await assert.rejects(() => saveOAuthClient("acme", "nokey", { ...CONFIG(tokenUrl), client_secret: "", token_auth: "private_key_jwt" }), /needs a client_assertion_key/);
    } finally {
      server.close();
    }
  }));

test("device authorization (RFC 8628): started for a saved app, pending until approved, then stored like a consent; denied is said; another account cannot poll it", () =>
  withVault(async () => {
    const { startDeviceConnect, pollDeviceConnect } = await import("../src/oauth-connect.ts");
    let answer = "authorization_pending";
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/device") { res.end(JSON.stringify({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "https://provider.test/device", expires_in: 1800, interval: 5 })); return; }
        if (answer === "ok") { res.end(JSON.stringify({ access_token: "at", refresh_token: "rt-device", expires_in: 3600 })); return; }
        res.statusCode = 400; res.end(JSON.stringify({ error: answer }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const cfg = { ...CONFIG(`${base}/token`), device_url: `${base}/device` };
      const started = await startDeviceConnect("acme", "TV_TOKEN", cfg, "desk");
      assert.equal(started.user_code, "ABCD-EFGH");
      assert.equal(started.expires_in, 600, "capped at the ten minutes a parked consent lives");
      const parkedDir = path.join(process.env.FOLDRUN_DATA!, ".oauth-pending");
      for (const f of fs.readdirSync(parkedDir)) assert.doesNotMatch(fs.readFileSync(path.join(parkedDir, f), "utf8"), /"dc"|shh/, "the device code and secret are sealed");
      assert.deepEqual(await pollDeviceConnect("acme", started.id), { status: "pending" });
      await assert.rejects(pollDeviceConnect("other", started.id), /another organization's/);
      await assert.rejects(completeOAuthConnect(started.id, "c", REDIRECT), /expired or was already used/, "a device id is never a consent's state");
      answer = "ok";
      const done = await pollDeviceConnect("acme", started.id);
      assert.equal(done.status, "connected");
      assert.match(resolveSecrets("acme", ["TV_TOKEN"], "desk").env.TV_TOKEN, /rt-device/);
      await assert.rejects(pollDeviceConnect("acme", started.id), /no such device authorization/, "used up");

      answer = "access_denied";
      const again = await startDeviceConnect("acme", "TV_TOKEN_2", cfg, "desk");
      assert.deepEqual(await pollDeviceConnect("acme", again.id), { status: "denied", reason: "the person said no" });
      await assert.rejects(startDeviceConnect("acme", "X_TOKEN", CONFIG(`${base}/token`), "desk"), /no device authorization endpoint/);
    } finally {
      server.close();
    }
  }));

test("a device poll's lease left by a dead process is taken over after 30 seconds; a live one makes others wait", () =>
  withVault(async () => {
    const { startDeviceConnect, pollDeviceConnect } = await import("../src/oauth-connect.ts");
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/device") { res.end(JSON.stringify({ device_code: "dc", user_code: "U", verification_uri: "https://p.test/d", expires_in: 600, interval: 5 })); return; }
      res.end(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const started = await startDeviceConnect("acme", "LEASE_TOKEN", { ...CONFIG(`${base}/token`), device_url: `${base}/device` }, "desk");
      const crypto = await import("node:crypto");
      const lock = crypto.createHash("sha256").update(`device-lock:${started.id}`).digest("hex").slice(0, 48);
      const dir = path.join(process.env.FOLDRUN_DATA!, ".oauth-pending");
      fs.writeFileSync(path.join(dir, `${lock}.json`), JSON.stringify({ kind: "claim", owner: "live", createdAt: Date.now() }));
      assert.deepEqual(await pollDeviceConnect("acme", started.id), { status: "pending" }, "a live lease: wait");
      fs.writeFileSync(path.join(dir, `${lock}.json`), JSON.stringify({ kind: "claim", owner: "dead", createdAt: Date.now() - 60_000 }));
      assert.equal((await pollDeviceConnect("acme", started.id)).status, "connected", "a dead lease is taken over");
      assert.equal(fs.existsSync(path.join(dir, `${lock}.json`)), false, "and released by its new owner");
    } finally {
      server.close();
    }
  }));

test("create-only saved apps can claim constructor once on the file store", () =>
  withVault(async () => {
    const config = CONFIG("https://provider.test/token");
    await saveOAuthClient("acme", "constructor", config, { only: "absent" });
    await assert.rejects(saveOAuthClient("acme", "constructor", { ...config, client_id: "replacement" }, { only: "absent" }), { status: 409 });
    assert.equal((await getOAuthClient("acme", "constructor"))?.client_id, config.client_id);
  }));

test("a successful form consent keeps its encoding when a JSON app has the same endpoints and client ID", (t) =>
  withVault(async () => {
    const config = CONFIG("https://provider.test/token");
    const { hop_ } = await import("../src/ssrf.ts");
    const { clientForSecret } = await import("../src/oauth-connections.ts");
    t.mock.method(hop_, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, config.token_url);
      assert.match(new Headers(init.headers).get("content-type") ?? "", /^application\/x-www-form-urlencoded/);
      assert.equal(new URLSearchParams(String(init.body)).get("code"), "good-code");
      return Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 });
    });
    await saveOAuthClient("acme", "json-app", { ...config, token_format: "json" });
    const { nonce } = await startOAuthConnect("acme", "FORM_TOKEN", config, REDIRECT, "desk");
    await completeOAuthConnect(nonce, "good-code", REDIRECT);
    const client = await clientForSecret("acme", "FORM_TOKEN", "desk");
    assert.ok(client);
    assert.notEqual(client, "json-app");
    const form = await getOAuthClient("acme", client);
    assert.ok(form);
    assert.equal(form.token_format, undefined);
    assert.equal((await getOAuthClient("acme", "json-app"))?.token_format, "json");
  }));
