// What an account chose to run on, and what the platform answers the runner
// for it (core platform.modelSupply): its own key; foldrun's models for a
// provider; or refused, and why — never quietly something else.
//
//   node --test tests/model-choice.test.ts

import { test } from "node:test";
import { edition } from "../src/ledger.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-model-choice-"));
delete process.env.FOLDRUN_DATABASE_URL;
// These tests are of the choice between an own key and foldrun's models, so
// own keys are allowed here (models.byok); the tests at the end turn it off.
process.env.FOLDRUN_BYOK = "1";
// foldrun's model door, as dev and prod run it (a subscriber's run without it keeps its login route).
process.env.FOLDRUN_MODEL_DOOR = "1";

const mc = await import("../src/model-choice.ts");
const { setSupplyLeversForTest } = await import("../src/settings.ts");
const keys = await import("../src/model-keys.ts");

/** The platform's keys, as an operator sets them in the console. */
async function platformKeys(providers: string[]) {
  keys.resetModelKeysForTests();
  for (const p of providers) await keys.setModelKey(p, `sk-${p}-platform-0123456789`, "operator:test");
}

function env(vars: Record<string, string | undefined>, body: () => void | Promise<void>) {
  return async () => {
    const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await body();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
}

const ON = { FOLDRUN_MODEL_SUPPLY: "1" };

test("no choice, or the own key: the runner is told none", () => {
  mc.resetModelChoicesForTests();
  assert.deepEqual(mc.modelSupplyFor("acme", undefined, "run"), { kind: "none" });
});

test(
  "a choice is written once per change, versioned, validated",
  env(ON, async () => {
    mc.resetModelChoicesForTests();
    const a = await mc.setModelChoice("acme", { source: "foldrun", provider: "anthropic" }, "user:1", 0);
    assert.equal(a.version, 1);
    assert.equal(mc.modelChoiceOf("acme").provider, "anthropic");
    await assert.rejects(mc.setModelChoice("acme", { source: "own" }, "user:1", 0), mc.ChoiceConflict, "a stale version is refused");
    const b = await mc.setModelChoice("acme", { source: "own", provider: "anthropic" }, "user:1", 1);
    assert.equal(b.version, 2);
    assert.equal(b.provider, null, "own carries no provider");
    await assert.rejects(mc.setModelChoice("acme", { source: "foldrun", provider: "mistral" }, "user:1"), /provider is one of/);
  }),
);

test(
  "foldrun's models when they stand; refused with why when they do not",
  env(ON, async () => {
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic", "openai"]);
    setSupplyLeversForTest([]);
    await mc.setModelChoice("acme", { source: "foldrun", provider: "anthropic" }, "user:1");
    assert.deepEqual(mc.modelSupplyFor("acme", undefined, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} });

    setSupplyLeversForTest(["acme"]);
    const denied = mc.modelSupplyFor("acme", undefined, "run");
    assert.equal(denied.kind, "refused");
    setSupplyLeversForTest([]);

    await env({ FOLDRUN_MODEL_SUPPLY: "0" }, () => {
      const off = mc.modelSupplyFor("acme", undefined, "run");
      assert.ok(off.kind === "refused" && /switched off/.test(off.reason));
    })();

    // OpenAI without its tiers set is not offered: the tier words would mean nothing there.
    await mc.setModelChoice("acme", { source: "foldrun", provider: "openai" }, "user:1");
    const noTiers = mc.modelSupplyFor("acme", undefined, "run");
    assert.ok(noTiers.kind === "refused" && /not set up/.test(noTiers.reason));
    await env({ FOLDRUN_MODEL_SUPPLY_OPENAI_TIERS: "fast=gpt-mini,default=gpt-x" }, () => {
      assert.deepEqual(mc.modelSupplyFor("acme", undefined, "run"), { kind: "foldrun", provider: "openai", tiers: { fast: "gpt-mini", default: "gpt-x" } });
      assert.deepEqual(mc.availableProviders().sort(), ["anthropic", "openai"], "gemini, deepseek and moonshot hold no key here");
    })();
    // A Claude family's own id in the map (FOL-753): fable named apart from max's Opus.
    await env({ FOLDRUN_MODEL_SUPPLY_ANTHROPIC_TIERS: "fast=claude-haiku-5-5,default=claude-sonnet-5-5,max=claude-opus-5-5,fable=claude-fable-5-2,bogus=x" }, () => {
      assert.deepEqual(mc.supplyTiers("anthropic"), { fast: "claude-haiku-5-5", default: "claude-sonnet-5-5", max: "claude-opus-5-5", fable: "claude-fable-5-2" }, "a key that is no tier or family is dropped");
    })();

    // The platform's key removed in the console: refused, not run on something else.
    await mc.setModelChoice("acme", { source: "foldrun", provider: "anthropic" }, "user:1");
    await keys.setModelKey("anthropic", null, "operator:test");
    const gone = mc.modelSupplyFor("acme", undefined, "run");
    assert.ok(gone.kind === "refused" && /not available/.test(gone.reason));
    await keys.setModelKey("anthropic", "sk-anthropic-platform-0123456789", "operator:test");
    await env({ FOLDRUN_MODEL_SUPPLY_PROVIDERS: "openai" }, () => {
      const unlisted = mc.modelSupplyFor("acme", undefined, "run");
      assert.ok(unlisted.kind === "refused" && /not offered/.test(unlisted.reason));
    })();
  }),
);

test(
  "a default provider: only for an account with a plan that holds no key and never chose — and only while it can be had",
  env({ ...ON, FOLDRUN_MODEL_SUPPLY_DEFAULT_PROVIDER_PLAN: "deepseek", FOLDRUN_MODEL_SUPPLY_DEEPSEEK_TIERS: "fast=deepseek-flash,default=deepseek-v4-pro" }, async () => {
    const { setSecret, deleteSecret } = await import("../../foldrun-core/src/secrets.ts");
    const { ACCOUNT_MODEL_SECRETS } = await import("../../foldrun-core/src/model-credential.ts");
    mc.resetModelChoicesForTests();
    await platformKeys(["deepseek", "anthropic"]);
    setSupplyLeversForTest([]);
    const tiers = { fast: "deepseek-flash", default: "deepseek-v4-pro" };
    const none = { kind: "none" };

    // Not read yet; no plan; a plan with no bought credit; nothing billed
    // here at all: it runs as before, and is not refused.
    await mc.setSupplyFundsForTests(async () => ({ usd: 5, plan: "pro" }));
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none);
    for (const f of [{ usd: 5, plan: null }, { usd: 0, plan: "pro" }, { usd: null, plan: null }]) {
      await mc.setSupplyFundsForTests(async () => f, "lab");
      assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none);
    }

    // A live plan, credit bought, no key of its own, never chose: the default.
    await mc.setSupplyFundsForTests(async () => ({ usd: 5, plan: "pro" }), "lab");
    assert.equal(mc.defaultSupplyProvider("lab"), "deepseek");
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), { kind: "foldrun", provider: "deepseek", tiers });

    // Its own stored key wins: bring-your-own is not taken over.
    setSecret("lab", ACCOUNT_MODEL_SECRETS.key, "sk-own-key-0123456789");
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none);
    deleteSecret("lab", ACCOUNT_MODEL_SECRETS.key);
    assert.equal(mc.defaultSupplyProvider("lab"), "deepseek");

    // Refused to this account, or the provider's key gone: as before, not refused.
    setSupplyLeversForTest(["lab"]);
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none);
    setSupplyLeversForTest([]);
    await keys.setModelKey("deepseek", null, "operator:test");
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none);
    await keys.setModelKey("deepseek", "sk-deepseek-platform-0123456789", "operator:test");

    // A choice on record is a choice: "own" stays own, another provider stays.
    const own = await mc.setModelChoice("lab", { source: "own" }, "user:1");
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none);
    await mc.setModelChoice("lab", { source: "foldrun", provider: "anthropic" }, "user:1", own.version);
    assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} });

    // The setting empty, or naming nothing we know: nothing changes.
    mc.resetModelChoicesForTests();
    await env({ FOLDRUN_MODEL_SUPPLY_DEFAULT_PROVIDER_PLAN: undefined }, () => assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none))();
    await env({ FOLDRUN_MODEL_SUPPLY_DEFAULT_PROVIDER_PLAN: "mistral" }, () => assert.deepEqual(mc.modelSupplyFor("lab", undefined, "run"), none))();
    await mc.setSupplyFundsForTests(null);
  }),
);

test(
  "an account holding a Claude Code plan calls on its Claude subscription at the /v1/messages door — unless it brought a key, chose foldrun's models, or is the operator's; its runs never do (owner, 16 Dec 2026)",
  env({ FOLDRUN_EDITION: "hosted", FOLDRUN_PLATFORM_KEY_ACCOUNTS: "ops" }, async () => {
    const { setSecret, deleteSecret } = await import("../../foldrun-core/src/secrets.ts");
    const { ACCOUNT_MODEL_SECRETS } = await import("../../foldrun-core/src/model-credential.ts");
    mc.resetModelChoicesForTests();
    await mc.loadModelChoices();
    mc.setSubscribedForTests(["planned", "keyed", "chooser", "ops"]);
    try {
      // The public build has no billing (freeBilling), so it is self-hosted
      // whatever FOLDRUN_EDITION says, and nobody runs on a plan there.
      const { billing, freeBilling } = await import("../src/billing.ts");
      if (billing() === freeBilling) {
        assert.equal(mc.onSubscription("planned"), false);
        assert.deepEqual(mc.modelSupplyFor("planned", undefined, "run"), { kind: "none" });
        return;
      }
      assert.deepEqual(mc.modelSupplyFor("planned", undefined, "messages"), { kind: "foldrun", provider: "anthropic", tiers: {}, via: "login" });
      // A run never rides the subscription (owner, 16 Dec 2026): foldrun's models on the wallet.
      const run = mc.modelSupplyFor("planned", undefined, "run");
      assert.ok(!(run.kind === "foldrun" && run.via === "login"), "a run is never on the plan's logins");
      const runClaude = mc.modelSupplyFor("planned", { provider: "anthropic" }, "run");
      assert.ok(!(runClaude.kind === "foldrun" && runClaude.via === "login"), "nor a run's step naming Claude");
      assert.equal(mc.onSubscription("planned"), true);
      // Without a plan: as before.
      assert.deepEqual(mc.modelSupplyFor("someone", undefined, "run"), { kind: "none" });
      // Its own key stands.
      setSecret("keyed", ACCOUNT_MODEL_SECRETS.key, "sk-ant-api03-own-key-0000000000");
      assert.equal(mc.onSubscription("keyed"), false);
      assert.deepEqual(mc.modelSupplyFor("keyed", undefined, "run"), { kind: "none" });
      deleteSecret("keyed", ACCOUNT_MODEL_SECRETS.key);
      // A written choice of foldrun's models stands; a written "own" with no key does not keep it off Claude.
      await platformKeys(["openai"]);
      await mc.setModelChoice("chooser", { source: "foldrun", provider: "openai" }, "test");
      assert.equal(mc.onSubscription("chooser"), false);
      await mc.setModelChoice("chooser", { source: "own" }, "test");
      assert.equal(mc.onSubscription("chooser"), true);
      // The operator's own accounts run on the platform's credential, as before.
      assert.equal(mc.onSubscription("ops"), false);
    } finally {
      mc.setSubscribedForTests(null);
      mc.resetModelChoicesForTests();
    }
  }),
);

// ------------------------------------------------ own keys off (models.byok, 22 Nov 2026)

test(
  "own keys off: an account that chose none, or chose its own key, runs on foldrun's models — the default provider, else the first offered",
  env({ ...ON, FOLDRUN_BYOK: undefined }, async () => {
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic"]);
    setSupplyLeversForTest([]);
    assert.equal(mc.ownModelKeysOn(), false, "off unless a platform admin turns it on");
    assert.deepEqual(mc.modelSupplyFor("acme", undefined, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} }, "no choice: the first provider offered");
    await mc.setModelChoice("acme", { source: "own" }, "user:1");
    assert.deepEqual(mc.modelSupplyFor("acme", undefined, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} }, "a written own is no choice while own keys are off");
    await env({ FOLDRUN_MODEL_SUPPLY_OPENAI_TIERS: "default=gpt-x" }, async () => {
      await platformKeys(["anthropic", "openai"]);
      await mc.setModelChoice("acme", { source: "foldrun", provider: "openai" }, "user:1");
      assert.deepEqual(mc.modelSupplyFor("acme", undefined, "run"), { kind: "foldrun", provider: "openai", tiers: { default: "gpt-x" } }, "a provider it chose stands");
    })();
    // Nothing to run on: refused with why, never "none" (which would reach for a stored key).
    await mc.setModelChoice("acme", { source: "own" }, "user:1");
    await platformKeys([]);
    const none = mc.modelSupplyFor("acme", undefined, "run");
    assert.ok(none.kind === "refused" && /no model provider is available/.test(none.reason), JSON.stringify(none));
  }),
);

test(
  "a model named outright (23 Nov 2026, /model): the answer for its provider, on the same terms — and only for an account on foldrun's models",
  env({ ...ON, FOLDRUN_MODEL_SUPPLY_DEEPSEEK_TIERS: "default=deepseek-chat" }, async () => {
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic", "deepseek"]);
    setSupplyLeversForTest([]);
    // On its own key: never moved, whatever the step names.
    assert.deepEqual(mc.modelSupplyFor("acme", { provider: "deepseek" }, "run"), { kind: "none" });
    await mc.setModelChoice("acme", { source: "foldrun", provider: "anthropic" }, "user:1");
    assert.deepEqual(mc.modelSupplyFor("acme", { provider: "deepseek", model: "deepseek-chat" }, "run"), { kind: "foldrun", provider: "deepseek", tiers: { default: "deepseek-chat" } });
    assert.deepEqual(mc.modelSupplyFor("acme", { provider: "anthropic" }, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} }, "the account's own provider: as it is");
    // A provider with no key here: refused with why, not run elsewhere.
    const gone = mc.modelSupplyFor("acme", { provider: "moonshot" }, "run");
    assert.ok(gone.kind === "refused" && /not available|not offered|not set up/.test(gone.reason), JSON.stringify(gone));
    // The account refused foldrun's models: refused for the named one too.
    setSupplyLeversForTest(["acme"]);
    assert.equal(mc.modelSupplyFor("acme", { provider: "deepseek" }, "run").kind, "refused");
    setSupplyLeversForTest([]);
    // On the Claude subscription: a deepseek step goes on DeepSeek's key,
    // a Claude one stays on the login.
    // (An account with no provider of its own chosen: a choice stands over
    // the subscription.)
    mc.setSubscribedForTests(["subbed"]);
    try {
      await env({ FOLDRUN_EDITION: "hosted" }, () => {
        // Only the hosted build (billing overlaid) has subscriptions.
        if (edition() !== "hosted") return;
        const base = mc.modelSupplyFor("subbed", undefined, "messages");
        assert.equal(base.kind === "foldrun" ? base.via : base.kind, "login");
        assert.deepEqual(mc.modelSupplyFor("subbed", { provider: "deepseek", model: "deepseek-chat" }, "messages"), { kind: "foldrun", provider: "deepseek", tiers: { default: "deepseek-chat" } });
        assert.deepEqual(mc.modelSupplyFor("subbed", { provider: "anthropic" }, "messages"), { kind: "foldrun", provider: "anthropic", tiers: {}, via: "login" });
      })();
    } finally {
      mc.setSubscribedForTests(null);
    }
  }),
);

test("one list of provider names for the gateway and a step's model: (core model-supply.ts)", () => {
  assert.deepEqual(mc.providerOfModel("kimi/kimi-k2"), { provider: "moonshot", model: "kimi-k2" });
  assert.deepEqual(mc.providerOfModel("gpt-5"), { provider: "openai", model: "gpt-5" });
  assert.deepEqual(mc.providerOfModel("claude-opus-5-5"), { provider: "anthropic", model: "claude-opus-5-5" });
  assert.deepEqual(mc.providerOfModel("ergo"), { provider: "bedrock", model: "ergo" });
  assert.equal(mc.providerOfModel("mistral/large"), null);
});

test(
  "operator-backed Claude steps can name non-Claude supply on the model door",
  env({ ...ON, FOLDRUN_EDITION: "hosted", FOLDRUN_BYOK: "0", FOLDRUN_PLATFORM_KEY_ACCOUNTS: "operator", FOLDRUN_MODEL_SUPPLY_OPENAI_TIERS: "default=gpt-6-luna", FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS: "default=us.amazon.ergo-1.0", FOLDRUN_BEDROCK_INVOKE: "enabled" }, async () => {
    // Only the hosted build (billing overlaid) serves foldrun's supply to an operator account.
    if (edition() !== "hosted") return;
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic", "openai"]);
    setSupplyLeversForTest([]);
    assert.deepEqual(mc.modelSupplyFor("operator", undefined, "run"), { kind: "none" });
    assert.deepEqual(mc.modelSupplyFor("operator", mc.providerOfModel("anthropic/claude-sonnet-5-5")!, "run"), { kind: "none" });
    for (const id of ["ergo", "bedrock/us.amazon.ergo-1.0", "openai/gpt-6-luna"]) {
      const want = mc.providerOfModel(id)!;
      const answer = mc.modelSupplyFor("operator", want, "run");
      assert.equal(answer.kind === "foldrun" && answer.provider, want.provider, JSON.stringify(answer));
      assert.deepEqual(mc.accountRoute("operator", want), { kind: "supply", provider: want.provider });
    }
    process.env.FOLDRUN_BYOK = "1";
    const { setSecret } = await import("../../foldrun-core/src/secrets.ts");
    setSecret("operator", "FOLDRUN_MODEL_API_KEY", "fixture-key");
    assert.deepEqual(mc.modelSupplyFor("operator", mc.providerOfModel("ergo")!, "run"), { kind: "none" });
    assert.deepEqual(mc.accountRoute("operator", mc.providerOfModel("ergo")!), { kind: "own" });
  }),
);

test(
  "a family routes to the newest enabled catalogue entry, which carries its alias",
  env({ ...ON, FOLDRUN_EDITION: "hosted", FOLDRUN_MODEL_SUPPLY_BEDROCK_TIERS: "default=us.amazon.ergo-1.9", FOLDRUN_BEDROCK_INVOKE: "enabled" }, async () => {
    const { billing } = await import("../src/billing.ts");
    const { routeOf } = await import("../src/gateway-door.ts");
    const hooks = billing();
    const priceList = hooks.modelPriceList;
    const older = "us.amazon.ergo-1.9";
    const newer = "us.amazon.ergo-1.10";
    const rates = { inputPerMTok: 1, outputPerMTok: 2, cacheReadPerMTok: null, cacheWritePerMTok: null };
    const rows = [
      { provider: "bedrock", model: newer, ...rates },
      { provider: "bedrock", model: older, ...rates },
      { provider: "bedrock", model: "us.amazon.superergo-9.0", ...rates },
      { provider: "anthropic", model: "claude-sonnet-5-4", ...rates },
      { provider: "anthropic", model: "claude-sonnet-5-5", ...rates },
    ];
    hooks.modelPriceList = () => rows;
    const routed = (model: string, lease?: "bedrock") => {
      const route = routeOf("POST", "/v1/messages", Buffer.from(JSON.stringify({ model })), lease);
      assert.ok("provider" in route && route.body);
      return { provider: route.provider, model: JSON.parse(route.body.toString()).model };
    };
    const ergoAliases = async () => (await mc.foldrunModelsView("operator")).catalog
      .filter((row) => row.aliases?.includes("ergo"))
      .map((row) => row.model);
    try {
      assert.deepEqual(routed("ergo"), { provider: "bedrock", model: newer });
      assert.deepEqual(routed("bedrock/ergo", "bedrock"), { provider: "bedrock", model: newer });
      assert.deepEqual(routed(`bedrock/${older}`), { provider: "bedrock", model: older });
      assert.deepEqual(routed("sonnet"), { provider: "anthropic", model: "claude-sonnet-5-5" });
      if (edition() === "hosted") assert.deepEqual(await ergoAliases(), [newer]);
      rows.shift(); // The operator removes the newer entry from the enabled catalogue.
      assert.deepEqual(routed("ergo"), { provider: "bedrock", model: older });
      if (edition() === "hosted") assert.deepEqual(await ergoAliases(), [older]);
      rows.shift();
      const missing = routeOf("POST", "/v1/messages", Buffer.from(JSON.stringify({ model: "ergo" })));
      assert.ok("error" in missing && missing.code === "model_unavailable");
      if (edition() === "hosted") assert.deepEqual(await ergoAliases(), []);
    } finally {
      hooks.modelPriceList = priceList;
    }
  }),
);

test("core and platform source contain no fixed Ergo model ID", () => {
  for (const root of [new URL("../../foldrun-core/src/", import.meta.url), new URL("../src/", import.meta.url)]) {
    for (const file of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!file.isFile()) continue;
      const source = path.join(file.parentPath, file.name);
      assert.ok(!fs.readFileSync(source, "utf8").includes("us.amazon.ergo"), source);
    }
  }
});

test(
  "operator Claude catalogue rows require a credential or an operator-capable pool",
  env({ ...ON, FOLDRUN_EDITION: "hosted", FOLDRUN_BYOK: "0", FOLDRUN_PLATFORM_KEY_ACCOUNTS: "operator", ANTHROPIC_BASE_URL: undefined }, async () => {
    if (edition() !== "hosted") return;
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic"]);
    setSupplyLeversForTest([]);
    const { billing } = await import("../src/billing.ts");
    const { setGatewayLoginPoolForTests, setGatewayOperatorCredentialForTests } = await import("../src/gateway-door.ts");
    const hooks = billing();
    const priceList = hooks.modelPriceList;
    hooks.modelPriceList = () => [{ provider: "anthropic", model: "claude-sonnet-5-5", inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: null, cacheWritePerMTok: null }];
    const catalogueRow = async () => (await mc.foldrunModelsView("operator")).catalog[0];
    try {
      setGatewayOperatorCredentialForTests(() => null);
      setGatewayLoginPoolForTests(() => null);
      assert.equal((await catalogueRow()).available, false, "a platform supply key does not serve the operator route");
      assert.equal((await catalogueRow()).api.available, true, "the separate API supply still has a key");
      setGatewayOperatorCredentialForTests(() => ({ kind: "key", value: "operator-fixture-key" }));
      assert.equal((await catalogueRow()).available, true);
      setGatewayOperatorCredentialForTests(() => null);
      setGatewayLoginPoolForTests(() => ({
        async pick() { return { login: "plan", token: "plan-token" }; },
        async record() {},
        async shareOf() { return null; },
        async operatorPick() { return { login: "operator", token: "operator-token" }; },
      }));
      assert.equal((await catalogueRow()).available, true);
    } finally {
      hooks.modelPriceList = priceList;
      setGatewayOperatorCredentialForTests(null);
      setGatewayLoginPoolForTests(null);
    }
  }),
);

test(
  "the account's own provider cannot be had now: a step naming another, available one still gets it — standing asked again",
  env({ ...ON, FOLDRUN_MODEL_SUPPLY_DEEPSEEK_TIERS: "default=deepseek-chat", FOLDRUN_MODEL_SUPPLY_OPENAI_TIERS: "default=gpt-x" }, async () => {
    mc.resetModelChoicesForTests();
    await platformKeys(["deepseek"]);
    setSupplyLeversForTest([]);
    await mc.setModelChoice("acme", { source: "foldrun", provider: "openai" }, "user:1");
    assert.equal(mc.modelSupplyFor("acme", undefined, "run").kind, "refused", "OpenAI holds no key here");
    assert.deepEqual(mc.modelSupplyFor("acme", { provider: "deepseek", model: "deepseek-chat" }, "run"), { kind: "foldrun", provider: "deepseek", tiers: { default: "deepseek-chat" } });
    setSupplyLeversForTest(["acme"]);
    assert.equal(mc.modelSupplyFor("acme", { provider: "deepseek" }, "run").kind, "refused", "a refused account stays refused");
    setSupplyLeversForTest([]);
  }),
);

test(
  "accountRoute (one door, 23 Nov 2026): the runner's decision, for the API door — foldrun's models, an own key, the operator's credential, or refused with the step's reason",
  env({ ...ON, FOLDRUN_PLATFORM_KEY_ACCOUNTS: undefined }, async () => {
    const { setSecret, deleteSecret } = await import("../../foldrun-core/src/secrets.ts");
    const { ACCOUNT_MODEL_SECRETS } = await import("../../foldrun-core/src/model-credential.ts");
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic", "deepseek"]);
    setSupplyLeversForTest([]);
    // Nothing chosen, no key of its own, the operator's credential allowed
    // (a self-hosted install, unset): its steps run on that, so does the door.
    assert.deepEqual(mc.accountRoute("route-op", { provider: "anthropic" }), { kind: "operator" });
    // The operator allows other accounts only: no key, refused as a step is.
    await env({ FOLDRUN_PLATFORM_KEY_ACCOUNTS: "someone-else" }, () => {
      const r = mc.accountRoute("route-op", { provider: "anthropic" });
      assert.ok(r.kind === "refused" && /no model key/.test(r.reason));
    })();
    // Its own key, where own keys are on.
    setSecret("route-op", ACCOUNT_MODEL_SECRETS.key, "sk-own-key-0123456789");
    assert.deepEqual(mc.accountRoute("route-op", { provider: "anthropic" }), { kind: "own" });
    deleteSecret("route-op", ACCOUNT_MODEL_SECRETS.key);
    // foldrun's models chosen: on them, for the provider the model names too.
    await mc.setModelChoice("route-sup", { source: "foldrun", provider: "anthropic" }, "user:1");
    assert.deepEqual(mc.accountRoute("route-sup", { provider: "anthropic" }), { kind: "supply", provider: "anthropic" });
    await env({ FOLDRUN_MODEL_SUPPLY_DEEPSEEK_TIERS: "fast=deepseek-flash,default=deepseek-v4" }, () => {
      assert.deepEqual(mc.accountRoute("route-sup", { provider: "deepseek", model: "deepseek-v4" }), { kind: "supply", provider: "deepseek" });
    })();
    // Refused there: the same reason the runner fails a step with.
    setSupplyLeversForTest(["route-sup"]);
    const denied = mc.accountRoute("route-sup", { provider: "anthropic" });
    const step = mc.modelSupplyFor("route-sup", { provider: "anthropic" }, "run");
    assert.ok(denied.kind === "refused" && step.kind === "refused" && denied.reason === step.reason);
    setSupplyLeversForTest([]);
    // On the Claude subscription: the login pool.
    mc.setSubscribedForTests(["route-plan"]);
    await env({ FOLDRUN_EDITION: "hosted", FOLDRUN_PLATFORM_KEY_ACCOUNTS: "someone-else" }, () => {
      // A subscription exists only in the hosted build (billing overlaid):
      // the public edition is self-hosted whatever FOLDRUN_EDITION says.
      if (edition() === "hosted") assert.deepEqual(mc.accountRoute("route-plan", { provider: "anthropic" }), { kind: "login" });
    })();
    mc.setSubscribedForTests(null);
  }),
);

test(
  "accountRoute with own keys off tells an account with no way to run to get a plan, never to add a key",
  env({ ...ON, FOLDRUN_BYOK: undefined, FOLDRUN_PLATFORM_KEY_ACCOUNTS: "someone-else" }, async () => {
    const { setPlatformKeyAccountsForTest } = await import("../src/settings.ts");
    mc.resetModelChoicesForTests();
    // The store grants it the platform's key (so the runner's answer is "none"), the install's own list does not:
    // refused, and the reason is not "add a key" where no key may be added.
    setPlatformKeyAccountsForTest(["route-nokey"]);
    try {
      const r = mc.accountRoute("route-nokey", { provider: "anthropic" });
      assert.ok(r.kind === "refused", JSON.stringify(r));
      assert.match(r.reason, /no plan.*Billing → Plans/);
      assert.doesNotMatch(r.reason, /model key|Settings → Models/);
    } finally {
      setPlatformKeyAccountsForTest([]);
    }
  }),
);

test(
  "a subscriber's run with no key and no choice goes on foldrun's models (the wallet's), own keys on or off — never on the plan's logins, never nothing (owner, 16 Dec 2026; Codex review)",
  env({ ...ON, FOLDRUN_EDITION: "hosted", FOLDRUN_PLATFORM_KEY_ACCOUNTS: undefined }, async () => {
    const { billing, freeBilling } = await import("../src/billing.ts");
    if (billing() === freeBilling) return; // subscriptions are the hosted build's
    mc.resetModelChoicesForTests();
    await mc.loadModelChoices();
    await platformKeys(["anthropic"]);
    setSupplyLeversForTest([]);
    mc.setSubscribedForTests(["subbed"]);
    try {
      assert.equal(mc.ownModelKeysOn(), true);
      assert.deepEqual(mc.modelSupplyFor("subbed", undefined, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} }, "own keys on");
      assert.deepEqual(mc.modelSupplyFor("subbed", { provider: "anthropic" }, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} }, "a step naming Claude");
      await env({ FOLDRUN_BYOK: undefined }, async () => {
        assert.deepEqual(mc.modelSupplyFor("subbed", undefined, "run"), { kind: "foldrun", provider: "anthropic", tiers: {} }, "own keys off");
      })();
      // The /v1/messages door still rides the plan.
      assert.equal(mc.accountRoute("subbed", { provider: "anthropic" }).kind, "login");
    } finally {
      mc.setSubscribedForTests(null);
      mc.resetModelChoicesForTests();
    }
  }),
);

// Next bundles the boot file and each route apart, and the hooks installed
// last win: on dev /readyz's copy answered for web with choices nothing had
// read into it, and an organization with credits was told it had none.
test(
  "a second copy of the module answers from the choices boot read (24 Dec 2026)",
  env({ ...ON, FOLDRUN_BYOK: "0", FOLDRUN_EDITION: "hosted" }, async () => {
    mc.resetModelChoicesForTests();
    await platformKeys(["anthropic"]);
    setSupplyLeversForTest([]);
    await mc.loadModelChoices();
    const copy = (await import(`../src/model-choice.ts?${"copy"}`)) as typeof mc;
    assert.notEqual(copy.modelSupplyFor, mc.modelSupplyFor, "another copy of the module");
    // With a database, choices never read are refused, not guessed.
    process.env.FOLDRUN_DATABASE_URL = "postgres://nobody@127.0.0.1:1/none";
    try {
      const booted = mc.modelSupplyFor("acme", undefined, "run");
      assert.doesNotMatch(JSON.stringify(booted), /could not read/);
      assert.deepEqual(copy.modelSupplyFor("acme", undefined, "run"), booted);
    } finally {
      delete process.env.FOLDRUN_DATABASE_URL;
    }
  }),
);
