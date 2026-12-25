// Cloudflare answers an origin's 502 or 504 with a page of its own ("error
// code: 502"), so the caller never saw what we said: a site that does not
// open, a provider that did not answer (26 Dec 2026). A 503 goes through with
// its body, and clients retry it the same way. The error's own type and code
// stay as they are; only the number on the wire changes, and only for a call
// that came through Cloudflare. foldrun-web/server/empty-errors.ts does the
// same for the web's /v1 routes.

import type http from "node:http";

export function keepBodyThroughEdge(req: Pick<http.IncomingMessage, "headers">, res: http.ServerResponse): void {
  if (!req.headers["cf-ray"]) return;
  // Node sends headers it was never told to through writeHead too.
  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => http.ServerResponse;
  res.writeHead = ((status: number, ...rest: unknown[]) => writeHead(status === 502 || status === 504 ? 503 : status, ...rest)) as typeof res.writeHead;
}
