// Socket-free egress and provider fixtures for the public and hosted lease tests.

import type { TestContext } from "node:test";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";

const { egressHooks, handleEgressRequestForTests } = await import("../src/egress-proxy.ts");
const gw = await import("../src/model-gateway.ts");
const usage = await import("../src/model-usage.ts");
const door = await import("../src/gateway-door.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
const { addSupplyGrant } = await import("../../foldrun-core/src/egress.ts");
const { SUPPLY_KEY_NAME } = await import("../../foldrun-core/src/model-supply.ts");
const { hop_ } = await import("../src/ssrf.ts");
type LoginPool = import("../src/billing.ts").LoginPool;

export const PH = `\${${SUPPLY_KEY_NAME}}`;
const MODEL = "claude-sonnet-5-5";
const PRICE = { version: 7, inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75, maxOutputTokens: 8000 };

export async function subscriptionRunFixture(t: TestContext, opts: {
  legacy?: boolean;
  gateway?: boolean;
  busy?: boolean;
  key?: boolean;
  loginAllowed?: boolean;
  deps?: Partial<import("../src/model-gateway.ts").GatewayDeps>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-subscription-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  if (opts.legacy) await (await import("./legacy-wallet.ts")).useLegacyWalletRouting();
  else {
    if (opts.gateway) {
      const dir = path.join(root, "operator", "accounts");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "acme.json"), JSON.stringify({ plan: { anthropicViaGateway: true } }));
    }
    await (await import("../src/settings.ts")).loadSettings();
  }
  usage.resetModelUsageForTests();
  setSupplyLeversForTest([], {});
  gw.setGatewayDepsForTests({
    price: () => PRICE, balance: async () => 10,
    key: () => opts.key ? "real-anthropic-key-0000" : null, host: () => "api.example.com",
    ...opts.deps,
  });
  const recorded: Parameters<LoginPool["record"]>[1][] = [];
  const picked: { tenant: string; keyId: string; metered: boolean | undefined }[] = [];
  door.setGatewayLoginAllowedForTests(() => opts.loginAllowed ?? true);
  door.setGatewayLoginPoolForTests(() => ({
    async acquire(who, route, now) {
      return this.pick(who, route.model, now, route.payer === "wallet", true);
    },
    async pick(who, _model, _now, metered) {
      picked.push({ tenant: who.tenant, keyId: who.keyId, metered });
      return opts.busy
        ? { refuse: { status: 503, message: "no login available", supply: true } }
        : { login: "main", token: "sk-ant-oat01-the-login" };
    },
    record: async (_who, call) => { recorded.push(call); },
    shareOf: async () => null,
  }));
  const upstream: { headers: Headers; body: string }[] = [];
  t.mock.method(hop_, "fetch", async (_url: string, init: RequestInit) => {
    upstream.push({ headers: new Headers(init.headers), body: String(init.body) });
    const message = { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } };
    const delta = { type: "message_delta", usage: { output_tokens: 20 } };
    return new Response(`data: ${JSON.stringify(message)}\n\ndata: ${JSON.stringify(delta)}\n\n`,
      { headers: { "content-type": "text/event-stream", "anthropic-ratelimit-unified-status": "allowed" } });
  });
  const grant = { secrets: {} };
  addSupplyGrant(grant, SUPPLY_KEY_NAME, "anthropic", "models.foldrun.internal", "login");
  const lease = (await egressHooks.lease({ tenant: "acme", runId: "run-1", grant, step: 2 }))!;
  t.after(async () => {
    await lease.release();
    gw.setGatewayDepsForTests(null);
    door.setGatewayLoginPoolForTests(null);
    door.setGatewayLoginAllowedForTests(null);
    if (previous === undefined) delete process.env.FOLDRUN_DATA; else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = async (route = "/v1/messages", auth: Record<string, string> = { "x-api-key": PH }) => {
    const body = Buffer.from(JSON.stringify({ model: MODEL, max_tokens: 4000, stream: true, messages: [{ role: "user", content: "hi" }] }));
    const req = Object.assign(Readable.from([body]), {
      method: "POST", url: `${new URL(lease.url).pathname}/https://models.foldrun.internal${route}`, complete: true,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "anthropic-beta": "claude-code-20250219", ...auth },
    });
    const res = new door.GatewayResponseForTests();
    const reply = text(res.out);
    await handleEgressRequestForTests(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse);
    return { ...await res.head, text: await reply };
  };
  return { call, upstream, picked, recorded };
}
