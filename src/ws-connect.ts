// The platform's guarded connection for a WebSocket tool (FOL-681): what
// core calls as platform.connectUntrusted when a `transport: websocket` tool
// is opened from this host (its Test button, a step run in-process). Held to
// what fetchPublic and upgradePublic hold a tenant's URL to — an internal
// name or IP literal refused outright, every address a name resolves to
// checked at connect time, and, when the opening request carries a
// site-bound secret, never this machine's own address either.

import net from "node:net";
import { directSocket } from "../../foldrun-core/src/websocket-client.ts";
import { connectGuard, PrivateAddressError, refuseInternalUrl } from "./ssrf.ts";

export async function connectPublic(url: string, opts: { timeoutMs: number; bound: boolean }): Promise<net.Socket> {
  const why = refuseInternalUrl(url);
  if (why) throw new PrivateAddressError(why);
  const u = new URL(url);
  if (u.protocol !== "ws:" && u.protocol !== "wss:") throw new Error(`${u.protocol}// is not a WebSocket address — ws:// or wss://`);
  const guard = connectGuard(opts.bound);
  const inward = guard.refuses(u.hostname.replace(/^\[|\]$/g, ""));
  if (inward) throw new PrivateAddressError(inward);
  return directSocket(u, opts.timeoutMs, guard.lookup as unknown as net.LookupFunction | undefined);
}
