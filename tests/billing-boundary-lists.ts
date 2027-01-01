// What counts as foldrun's billing, for the boundary tests here and in
// foldrun-web (tests/billing-boundary.test.ts in each). One list, so the two
// repos cannot disagree about where the line is.

/** Billing's own modules: the money, the operator's levers, Stripe — and,
 *  since 30 Oct 2026, the operator console's own (its tables, its flag and
 *  incident writes, its audit listing). Only billing-hosted.ts and
 *  foldrun-admin's web code reach them; no engine file imports one. */
export const PRIVATE = new Set([
  "billing-hosted",
  "credit-units",
  "credit-words",
  "stripe-api",
  "stripe-events",
  "stripe-log",
  "billing-details",
  "top-up",
  "wallet-db",
  "wallet-facts",
  "wallet-mail",
  "support-views",
  "credits",
  "operator-levers",
  "wallet",
  "pricing",
  "run-price",
  "stripe-sync",
  "schema-console",
  "schema-billing",
  "flags-admin",
  "status-admin",
  "operator-audit",
  "settings-admin",
  "settings-hosted",
  "model-settle",
  "partner-topups",
  "settings-partner",
  "ir-rate",
  "login-pool",
  "coding-plans",
  "plan-allowance",
  "plan-shares",
  "subscription-draw",
  "plan-limits-hosted",
  "settings-login-pool",
  "extra-usage",
  "codex-logins",
  "claude-discovery",
  "new-claude",
]);

/** foldrun-admin's shared modules (30 Oct 2026, stage 4): what the hosted
 *  app and the operator console's own application both use — the signed
 *  protocol, the Access check, the admin API contract, the console's
 *  tables — laid into src/admin-shared/ by overlay.sh. Private like
 *  PRIVATE: only foldrun-admin's code reaches them. */
export const PRIVATE_DIR = "admin-shared/";

/** foldrun-admin's paths at this repository's root (30 Oct 2026): its own
 *  migrations, applied after the public chain (src/db.ts migrate()), and the
 *  drizzle-kit config that writes them. Laid by overlay.sh, never tracked
 *  here (billing-guard.mjs). */
export const PRIVATE_ROOT = ["drizzle-hosted/", "drizzle-hosted.config.ts"];

/** A module (path under src/, no .ts) that is foldrun-admin's. */
export const isPrivate = (name: string): boolean => PRIVATE.has(name) || name.startsWith(PRIVATE_DIR);

/** Billing's tests in tests/ (foldrun-admin's platform/tests). */
export const BILLING_TESTS = new Set([
  "admin-billing.test.ts",
  "partner-topups.test.ts",
  "ir-rate.test.ts",
  "login-pool.test.ts",
  "new-claude.test.ts",
  "codex-logins.test.ts",
  "coding-plans.test.ts",
  "dated-topups-file.test.ts",
  "dated-topups-suite.ts",
  "dated-topups.test.ts",
  "ultra-plan.test.ts",
  "one-wallet-terms.test.ts",
  "one-wallet-room.test.ts",
  "one-wallet-claude.test.ts",
  "one-wallet-supply.test.ts",
  "more-credits-simulation.test.ts",
  "one-wallet-draw.test.ts",
  "one-wallet-facts.test.ts",
  "one-wallet-load.test.ts",
  "plan-allowance.test.ts",
  "plan-limits-hosted.test.ts",
  "tracked-customers-hosted.test.ts",
  "billing-details.test.ts",
  "billing-hosted.test.ts",
  "billing-money.test.ts",
  "ledger-billing.test.ts",
  "model-settle-billing.test.ts",
  "plans.test.ts",
  "pod-session-billing.test.ts",
  "postgres-live-billing.test.ts",
  "reservations-billing.test.ts",
  "settle-billing.test.ts",
  "settle-load.test.ts",
  "socket-session-billing.test.ts",
  "stripe-events.test.ts",
  "stripe-sync.test.ts",
  "subscription-billing.test.ts",
  "subscription-runs-credits.test.ts",
  "tool-prices.test.ts",
  "wallet.test.ts",
  "flags-admin.test.ts",
  "status-admin.test.ts",
  "operator-audit.test.ts",
  "payer-billing.test.ts",
  "payg-plan-brands.test.ts",
  "renewal-mail-fa.test.ts",
  "settings-admin.test.ts",
  "schema-hosted.test.ts",
  "admission-burst-billing.test.ts",
  "admission-load.test.ts",
  "admission-load.test.ts",
  "plan-caps.test.ts",
  "plan-claude-only.test.ts",
  "wallet-only-models.test.ts",
  "zai-wallet.test.ts",
  "cloud-pays-from-wallet.test.ts",
  "finish-the-step.test.ts",
  "tools-pay-from-credits.test.ts",
]);

/** src/billing-hosted.ts as the public repository has it: no billing. The
 *  hosted build lays foldrun-admin's wiring over it (overlay.sh). */
export const HOSTED_STUB = `// foldrun's billing is not part of this checkout: the engine runs free.
// The hosted image replaces this file with the real wiring (foldrun-admin).

import type { Billing } from "./billing.ts";

export const hosted: Billing | null = null;
`;

/** Every module a file names, with the names it takes from each. */
export function importsOf(text: string): { module: string; names: string[] | "*" }[] {
  const found: { module: string; names: string[] | "*" }[] = [];
  const named = /(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
  for (const m of text.matchAll(named)) {
    const names = m[1].split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]).filter(Boolean);
    found.push({ module: m[2], names });
  }
  const whole = /(?:import|export)\s+(?:type\s+)?(?:\*\s+as\s+\w+|\*|\w+)\s+from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
  for (const m of text.matchAll(whole)) found.push({ module: m[1] ?? m[2] ?? m[3], names: "*" });
  return found;
}

