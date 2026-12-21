type Reservation = Readonly<{ model: string; reservationId: string; login?: never; token?: never; credential?: never }>;
export type FundedRoute = Reservation & (
  | Readonly<{ payer: "subscription"; supply: "login-pool" }>
  | Readonly<{ payer: "wallet"; supply: "bedrock" }>
  | Readonly<{ payer: "wallet"; supply: "login-pool-then-bedrock" }>
);

export type PoolRoute = Exclude<FundedRoute, { supply: "bedrock" }>;

export function fundedRoute(covered: boolean, model: string, reservationId: string, poolFirst = false): FundedRoute {
  return Object.freeze(covered
    ? { payer: "subscription", supply: "login-pool", model, reservationId } as const
    : { payer: "wallet", supply: poolFirst ? "login-pool-then-bedrock" : "bedrock", model, reservationId } as const);
}

/** Validate each physical attempt against the original immutable reservation. */
export function assertFundedRoute(route: FundedRoute, supply: "bedrock" | "login-pool", hasLogin: boolean): void {
  const allowed = route.payer === "subscription"
    ? route.supply === "login-pool" && supply === "login-pool"
    : route.payer === "wallet" && (route.supply === "login-pool-then-bedrock" || (route.supply === "bedrock" && supply === "bedrock"));
  if (!allowed || hasLogin !== (supply === "login-pool") || "login" in route || "credential" in route || "token" in route) {
    throw new Error("Invalid funded route");
  }
}
