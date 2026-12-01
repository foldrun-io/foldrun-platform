// Does the console's price list name every model Anthropic serves? (FOL-604)
//
// A model with no row on billing.model_prices is not offered: the gateway
// answers model_unavailable and a login's pick refuses it, so a model
// Anthropic adds (or one Claude Code starts asking for) is refused until
// someone adds its row. This asks Anthropic's own list, GET /v1/models, with
// the platform's Anthropic key (or the operator's, as the gateway calls with), and names every id the price list does not
// price (a dated id is priced at its alias's row, as the gateway reads it).
// Claude Mythos is left out: it is offered only to verified organisations,
// and foldrun does not sell it. Read-only: it writes nothing anywhere.
//
//   node --experimental-strip-types --no-warnings scripts/model-prices-check.ts [--json]
//
// Run where the gateway runs (a gateway pod, as the dev pipeline does), with
// its environment: the database (settings and the sealed key) and its egress.
// Exit: 0 every model priced, 1 one or more not, 2 it could not check (no
// price list, Anthropic did not answer), 3 no Anthropic API key here to ask
// with (dev and prod call Anthropic through Claude logins only, 30 Nov 2026:
// the pipeline says so and skips), 64 usage.

import { fileURLToPath } from "node:url";

/** Ids Anthropic lists that the price list does not, Mythos left out. */
export function unpricedModels(ids: readonly string[], priced: (id: string) => boolean): string[] {
  return [...new Set(ids)].filter((id) => !/mythos/i.test(id) && !priced(id)).sort();
}

/** The key the list is asked with: the platform's sealed Anthropic key, else
 *  the operator's own API key the gateway itself calls with
 *  (operatorCredential: ANTHROPIC_API_KEY, never one meant for another
 *  ANTHROPIC_BASE_URL). Dev holds no sealed key and calls with the operator's
 *  (found 30 Nov 2026: the check could not run on dev). A Claude login is not
 *  used: the list is asked with an API key only. */
export function modelListKey(supply: string | null, operator: { kind: string; value: string } | null): string | null {
  return supply || (operator?.kind === "key" ? operator.value : null);
}

/** Every id on Anthropic's model list, page by page (at most 50 pages). */
export async function anthropicModelIds(key: string, fetchFn: typeof fetch = fetch, host = "https://api.anthropic.com"): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < 50; page++) {
    const url = new URL("/v1/models", host);
    url.searchParams.set("limit", "1000");
    if (after) url.searchParams.set("after_id", after);
    const res = await fetchFn(url, { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(30_000), redirect: "error" });
    if (!res.ok) throw new Error(`Anthropic's model list answered ${res.status}`);
    const body = (await res.json()) as { data?: unknown; has_more?: unknown; last_id?: unknown };
    // A page that is not a list, or says there is more without saying from
    // where, is not "no models": the check could not finish (Codex).
    if (!Array.isArray(body.data)) throw new Error("Anthropic's model list answered without a data list");
    for (const m of body.data as { id?: unknown }[]) {
      if (typeof m?.id !== "string" || !m.id) throw new Error("Anthropic's model list has an entry with no id");
      ids.push(m.id);
    }
    if (typeof body.has_more !== "boolean") throw new Error("Anthropic's model list does not say whether it has more");
    if (body.has_more === false) {
      if (!ids.length) throw new Error("Anthropic's model list is empty");
      return ids;
    }
    if (typeof body.last_id !== "string" || !body.last_id || body.last_id === after) throw new Error("Anthropic's model list says it has more but gives no next page");
    after = body.last_id;
  }
  throw new Error("Anthropic's model list ran past 50 pages");
}

async function main(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  if (argv.some((a) => a !== "--json")) {
    console.error("usage: model-prices-check.ts [--json]");
    return 64;
  }
  const { loadSettings, settingText } = await import("../src/settings.ts");
  const { loadModelKeys, supplyKey, supplyKeySet } = await import("../src/model-keys.ts");
  const { billing } = await import("../src/billing.ts");
  const { operatorCredential } = await import("../src/gateway-door.ts");
  await loadSettings();
  await loadModelKeys();
  const price = billing().modelPrice;
  if (!price || !settingText("FOLDRUN_MODEL_PRICES")) {
    console.error("model-prices-check: no price list here (billing.model_prices is unset, or this is not a hosted build)");
    return 2;
  }
  const sealed = supplyKey("anthropic");
  // "No key" must be a key store that answered and holds none: a stored key
  // that will not open, or a store that could not be read (loadModelKeys
  // keeps going on a failed read), is "could not check" (Codex).
  if (!sealed && supplyKeySet("anthropic")) {
    console.error("model-prices-check: the platform's Anthropic key will not open here");
    return 2;
  }
  if (!sealed) {
    const { databaseEnabled, ormRequired } = await import("../src/db.ts");
    if (databaseEnabled()) {
      const { sql } = await import("drizzle-orm");
      // Asked again here, not taken from the load above: that load keeps
      // going on a failed read, so an empty snapshot is not proof (Codex).
      try {
        const held = await ormRequired().execute(sql`SELECT 1 FROM platform_model_keys WHERE provider = 'anthropic' AND sealed IS NOT NULL AND sealed <> '' LIMIT 1`);
        if (held.rows.length) {
          console.error("model-prices-check: the platform's Anthropic key is stored but was not loaded here");
          return 2;
        }
      } catch (err) {
        console.error(`model-prices-check: the platform's model keys could not be read: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
      }
    }
  }
  const key = modelListKey(sealed, operatorCredential());
  if (!key) {
    console.error("model-prices-check: no Anthropic API key on this platform (no sealed key, no operator ANTHROPIC_API_KEY)");
    return 3;
  }
  let ids: string[];
  try {
    ids = await anthropicModelIds(key);
  } catch (err) {
    console.error(`model-prices-check: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const missing = unpricedModels(ids, (id) => price("anthropic", id) !== null);
  if (json) console.log(JSON.stringify({ listed: ids.length, missing }));
  else if (missing.length) console.log(`${missing.length} of ${ids.length} Anthropic models have no row on billing.model_prices (Mythos left out):\n${missing.map((m) => `  anthropic/${m}`).join("\n")}\nAdd each at Anthropic's list price (Claude API reference) in the console, or say here why not.`);
  else console.log(`every one of Anthropic's ${ids.length} models is priced (Mythos left out)`);
  return missing.length ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // Exit once the last line is written (a pipe takes it in pieces: FOL-374).
  main(process.argv.slice(2)).then(
    (code) => void process.stdout.write("", () => process.exit(code)),
    (err) => {
      console.error(`model-prices-check: ${err instanceof Error ? err.stack : String(err)}`);
      process.exit(2);
    },
  );
}
