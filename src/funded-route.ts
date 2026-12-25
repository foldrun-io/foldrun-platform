type Reservation = Readonly<{ model: string; reservationId: string; login?: never; token?: never; credential?: never }>;
/** `api`: this wallet call may also go on the platform's Anthropic API key
 *  (models.claude_route, 22 Dec 2026); absent, never. */
/** Where top-up Claude goes on one wallet, at the real price. "pool": a Claude
 *  login, only for an organization the operator switched to them. */
export type PaidClaudeRoute = "pool" | "api" | "bedrock";
type WalletApi = Readonly<{ api?: true }>;
export type FundedRoute = Reservation & (
  | Readonly<{ payer: "subscription"; supply: "login-pool" }>
  | (Readonly<{ payer: "wallet"; supply: "bedrock"; routes?: readonly PaidClaudeRoute[] }> & WalletApi)
  | (Readonly<{ payer: "wallet"; supply: "login-pool-then-bedrock"; routes?: readonly PaidClaudeRoute[] }> & WalletApi)
);

export type PoolRoute = Exclude<FundedRoute, { supply: "bedrock" }>;

/** `routes`: one wallet. The hold's payer alone decides the supply:
 *  subscription credits a login, top-up these routes in this order. */
export function fundedRoute(covered: boolean, model: string, reservationId: string, poolFirst = false, api = false, routes?: readonly PaidClaudeRoute[]): FundedRoute {
  if (!covered && routes) return Object.freeze({ payer: "wallet", supply: routes.includes("pool") ? "login-pool-then-bedrock" : "bedrock", model, reservationId, routes: Object.freeze([...routes]), ...(api ? { api: true } as const : {}) } as const);
  return Object.freeze(covered
    ? { payer: "subscription", supply: "login-pool", model, reservationId } as const
    : { payer: "wallet", supply: poolFirst ? "login-pool-then-bedrock" : "bedrock", model, reservationId, ...(api ? { api: true } as const : {}) } as const);
}

/** Validate each physical attempt against the original immutable reservation. */
export function assertFundedRoute(route: FundedRoute, supply: "bedrock" | "login-pool" | "api", hasLogin: boolean): void {
  const allowed = route.payer === "subscription"
    ? route.supply === "login-pool" && supply === "login-pool"
    : route.routes ? route.routes.includes(supply === "login-pool" ? "pool" : supply)
    : route.payer === "wallet" && (supply === "api" ? route.api === true
      : route.supply === "login-pool-then-bedrock" || (route.supply === "bedrock" && supply === "bedrock"));
  if (!allowed || hasLogin !== (supply === "login-pool") || "login" in route || "credential" in route || "token" in route) {
    throw new Error("Invalid funded route");
  }
}
