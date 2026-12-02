// An MCP server that signs in with OAuth becomes a saved OAuth app from its
// URL alone (FOL-677). Core's oauth-mcp.ts finds the server's authorization
// server (RFC 9728) and how foldrun may identify itself; this registers
// foldrun there when it must (RFC 7591) and saves the app with the server as
// its `resource` (RFC 8707). From then on it is any saved app: the consent
// runs through /v1/oauth/start, the callback stores the secret bound to the
// server's host, refresh and revocation work as for every connection.

import { discoverMcpSignIn, registerMcpClient, endpointsOffIssuer, type McpSignIn } from "../../foldrun-core/src/oauth-mcp.ts";
import { pickTokenAuth, isSecureUrl } from "../../foldrun-core/src/oauth-discovery.ts";
import { fetchPublic } from "./ssrf.ts";
import { saveOAuthClient, getOAuthClient } from "./oauth-clients.ts";
import type { OAuthProviderConfig } from "./oauth-connect.ts";

const fetcher = (url: string, init?: RequestInit) => fetchPublic(url, init, { maxBytes: 256 * 1024 });

export interface McpClientSaved {
  name: string;
  resource: string;
  issuer: string;
  scopes: string;
  /** How foldrun got its client id: its metadata document's URL, a dynamic
   *  registration, or the one the person gave. */
  registration: "metadata-document" | "dynamic" | "manual";
  resource_name?: string;
}

/** A saved app's name for an MCP server, from its host and path:
 *  mcp-linear-app, mcp-example-com-team-a — two servers on one host get two
 *  names. */
export function mcpClientName(serverUrl: string): string {
  const u = new URL(serverUrl);
  const host = u.hostname.toLowerCase().replace(/^mcp\./, "");
  const path = u.pathname.toLowerCase().replace(/\/(mcp|sse)\/?$/, "").replace(/\/+$/, "");
  return `mcp-${`${host}${path}`.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`.slice(0, 60).replace(/-+$/, "");
}

/**
 * Discover, register if needed, and save. `redirectUri` is the callback every
 * consent comes back to; `metadataDocument` is the URL foldrun's client ID
 * metadata document is served at (it names that redirect). A `client_id`
 * given by the person wins over both ways of getting one.
 */
export async function saveMcpClient(
  tenant: string,
  serverUrl: string,
  opts: {
    name?: string;
    redirectUri: string;
    metadataDocument?: string;
    client_id?: string;
    client_secret?: string;
    scopes?: string;
    /** Tests: another way to the network than the SSRF guard. */
    fetch?: typeof fetcher;
    /** Tests: the discovery result, skipping the network. */
    discovered?: McpSignIn;
  },
): Promise<McpClientSaved> {
  const fetch = opts.fetch ?? fetcher;
  const name = opts.name ?? mcpClientName(serverUrl);
  const found = opts.discovered ?? (await discoverMcpSignIn(serverUrl, fetch));
  // A saved app for another server is never replaced by this one: the
  // account's other connections reconnect through it.
  const existing = await getOAuthClient(tenant, name);
  if (existing && existing.resource !== found.resource) {
    throw new Error(`a saved app named ${name} is ${existing.resource ? `for ${existing.resource}` : "for another provider"} — give this one another name`);
  }
  // One set of scopes, asked for at registration and at consent alike.
  const scopes = opts.scopes?.trim() || found.scopes;
  // A secret the person typed is the app's: it may go only to endpoints on
  // the issuer's own site, whatever the server's document claims.
  if (opts.client_id?.trim() && opts.client_secret) {
    const off = endpointsOffIssuer(found.client, found.registration.kind === "dynamic" ? [found.registration.registration_endpoint] : []);
    if (off.length) throw new Error(`${found.client.issuer} names endpoints on another site (${off.join(", ")}) — a client secret is not sent there; save the app by hand with its own URLs`);
  }
  let clientId: string;
  let clientSecret = "";
  let registration: McpClientSaved["registration"];
  if (opts.client_id?.trim()) {
    clientId = opts.client_id.trim();
    clientSecret = opts.client_secret ?? "";
    registration = "manual";
  } else if (found.registration.kind === "metadata-document" && opts.metadataDocument && new URL(opts.metadataDocument).protocol === "https:") {
    // The server reads foldrun's document from this URL: it must be one the
    // server can fetch, so only an https address (never a laptop's loopback).
    clientId = opts.metadataDocument;
    registration = "metadata-document";
  } else if (found.registration.kind === "dynamic" || found.registration.kind === "metadata-document") {
    const endpoint = found.registration.kind === "dynamic" ? found.registration.registration_endpoint : (found.client.metadata as { registration_endpoint?: string }).registration_endpoint;
    if (!endpoint || !isSecureUrl(endpoint)) {
      throw new Error(`${found.client.issuer} takes a client ID metadata document, which this platform cannot serve on an https address — register an app there by hand and pass its client id`);
    }
    const made = await registerMcpClient(endpoint, [opts.redirectUri], fetch, { ...(scopes ? { scope: scopes } : {}) });
    clientId = made.client_id;
    clientSecret = made.client_secret ?? "";
    registration = "dynamic";
  } else {
    throw new Error(`${found.client.issuer} lets no app register itself — register one there by hand (redirect URL ${opts.redirectUri}) and connect with its client id`);
  }
  const config: OAuthProviderConfig = {
    authorize_url: found.client.authorize_url!,
    token_url: found.client.token_url,
    client_id: clientId,
    client_secret: clientSecret,
    scopes,
    issuer: found.client.issuer,
    iss_parameter: found.client.iss_parameter,
    resource: found.resource,
    ...(found.client.revocation_url ? { revocation_url: found.client.revocation_url } : {}),
    ...(found.client.par_url ? { par_url: found.client.par_url } : {}),
    // A secret the server insisted on is sent the way it takes one.
    ...(clientSecret ? pickTokenAuth(found.client.metadata.token_endpoint_auth_methods_supported, { hasSecret: true }) : {}),
  };
  await saveOAuthClient(tenant, name, config);
  return {
    name,
    resource: found.resource,
    issuer: found.client.issuer,
    scopes: config.scopes,
    registration,
    ...(found.resource_name ? { resource_name: found.resource_name } : {}),
  };
}
