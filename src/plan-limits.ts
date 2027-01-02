// Plan limits (FOL-713 step 6; owner LOCK, 3 Dec 2026: "lock the rest of
// the packaging for later to both implement and show on frontend"). What a
// plan lets an account hold: projects, keys, members, scheduled flows…
// Design: foldrun-infra docs/plan-limits-plan.md.
//
// This file is the open half: the NAMES of the limits and how a refusal is
// said. Not one number is here. The figures are console settings the hosted
// build registers (foldrun-admin plan-limits-hosted.ts, plans.limit.<name>.
// <tier>) and answers through billing().planLimits; an install without
// billing has no plans and nothing here limits it.
//
// A limit counts the thing under the lock that makes it, so two requests at
// the last slot cannot both pass; the plan's figure is read before the lock
// (a plan fact, never read on the people lock's own connection).

// billing.ts is imported where it is asked, not here: the hosted billing it
// loads registers its settings from this file's list, so a top-level import
// would read PLAN_LIMITS before it exists.
const billing = async () => (await import("./billing.ts")).billing();

/** The columns of the locked table: wallet only (also an account with no
 *  plan and no money: the floor), then the plans, smallest first (Ultra
 *  since the owner, 23 Dec 2026). */
export const PLAN_TIERS = ["wallet", "starter", "pro", "max", "ultra"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

/** Slice 1, then slice 2 (work at once), 3 (compute), 4 (run length, lane),
 *  5 (API rate), 8 (storage), 7 (Fable), 1b (end customers) and 6
 *  (retention, shown only).
 *  Later slices add names here with their settings. */
export type PlanLimitName =
  | "teams_owned" | "members" | "projects" | "api_keys" | "scheduled_flows" | "schedule_min_minutes" | "a2a_publish"
  | "runs_at_once" | "koder_sessions_at_once" | "browsers_at_once"
  | "compute_vcpu" | "compute_memory_gib" | "sandbox_vcpu" | "sandbox_memory_gib"
  | "run_minutes" | "fast_lane"
  | "api_rate"
  | "storage_gb"
  | "fable_models"
  | "end_customers"
  | "history_days" | "audit_days";

/** count: how many may exist (a whole number or "unlimited"); minutes: the
 *  shortest gap between two scheduled fires; switch: allowed or not;
 *  amount: how much of something measured (`unit`), more is more (slice 3). */
export type PlanLimitKind = "count" | "minutes" | "switch" | "amount";

export interface PlanLimitDef {
  name: PlanLimitName;
  kind: PlanLimitKind;
  /** What a count counts, as a person reads it ("API keys"). */
  noun: string;
  /** Whose it is: a person's (accounts they own) or the account's. */
  per: "person" | "account";
  /** Past it, new work waits for room and nothing is refused (slice 2: a
   *  run, a cloud koder turn or a cloud browser waits for one of the
   *  account's own to finish, as a step waits for compute). */
  waits?: true;
  /** What an amount is measured in (slice 3: "vCPU", "GiB"; slice 4:
   *  "minutes", a whole number of them). */
  unit?: "vCPU" | "GiB" | "minutes" | "×" | "GB" | "days";
  /** Held by a switch of its own as well as `plans.limits_on` (slice 1b:
   *  end customers are enforced only once their readiness marker says so).
   *  Not among the figures the switch needs: an unset one holds that limit
   *  to nothing and never turns the others off (an older console cannot
   *  write a name it does not know). */
  ownSwitch?: true;
  /** Shown only, never enforced (slice 6, owner 5 Dec 2026: what each plan
   *  keeps at least; nothing is deleted by plan). Not among the figures the
   *  switch needs either: a figure that enforces nothing never turns the
   *  others off. */
  display?: true;
}

/** The limits built so far, in the order every surface lists them. */
export const PLAN_LIMITS: readonly PlanLimitDef[] = [
  { name: "teams_owned", kind: "count", noun: "organizations owned", per: "person" },
  { name: "members", kind: "count", noun: "members", per: "account" },
  { name: "projects", kind: "count", noun: "projects", per: "account" },
  { name: "api_keys", kind: "count", noun: "API keys", per: "account" },
  { name: "scheduled_flows", kind: "count", noun: "scheduled flows", per: "account" },
  { name: "schedule_min_minutes", kind: "minutes", noun: "minutes between scheduled runs", per: "account" },
  { name: "a2a_publish", kind: "switch", noun: "flows published over A2A", per: "account" },
  { name: "runs_at_once", kind: "count", noun: "runs at once", per: "account", waits: true },
  { name: "koder_sessions_at_once", kind: "count", noun: "cloud coding sessions at once", per: "account", waits: true },
  { name: "browsers_at_once", kind: "count", noun: "cloud browsers at once", per: "account", waits: true },
  { name: "compute_vcpu", kind: "amount", unit: "vCPU", noun: "vCPU the organization's running steps hold together", per: "account", waits: true },
  { name: "compute_memory_gib", kind: "amount", unit: "GiB", noun: "GiB of memory the organization's running steps hold together", per: "account", waits: true },
  { name: "sandbox_vcpu", kind: "amount", unit: "vCPU", noun: "vCPU in one sandbox", per: "account" },
  { name: "sandbox_memory_gib", kind: "amount", unit: "GiB", noun: "GiB of memory in one sandbox", per: "account" },
  // How long one run may be active (its time parked waiting for a person,
  // a `wait:` or room is not counted); past it the run is stopped as a
  // person's stop would, settled as any stop. Fixed when the run is first
  // driven: a move down never cuts a run already going.
  { name: "run_minutes", kind: "amount", unit: "minutes", noun: "minutes one run may be active", per: "account" },
  // The fast queue lane (the plan's `priority: high`). Nothing is refused.
  { name: "fast_lane", kind: "switch", noun: "the fast queue lane", per: "account" },
  // How many times the base API rate the account's keys and people may call
  // (the per-credential and per-account buckets alike). Past it, a refusal to retry later.
  { name: "api_rate", kind: "amount", unit: "×", noun: "times the base API rate", per: "account" },
  // The stored files the plan includes; past it storage is charged by the
  // GB-month, as before. Nothing is refused.
  { name: "storage_gb", kind: "amount", unit: "GB", noun: "GB of stored files included", per: "account" },
  // Fable models inside the plan: its credit pays for them and the
  // model list offers them. Off, a Fable call is refused, or paid from the
  // wallet, and the list leaves Fable out.
  { name: "fable_models", kind: "switch", noun: "Fable models", per: "account" },
  // End customers (the ids a partner names) the account has named or added and not
  // forgotten (end customers, owner decisions of December): every id is recorded first; once
  // the record-only period is over and the readiness marker is set, only a
  // NEW id past the figure is refused. One already recorded never is.
  { name: "end_customers", kind: "count", noun: "end customers", per: "account", ownSwitch: true },
  // Retention, shown only: what the plan keeps at least.
  { name: "history_days", kind: "amount", unit: "days", noun: "days of run history and backups kept at least", per: "account", display: true },
  { name: "audit_days", kind: "amount", unit: "days", noun: "days of audit log kept at least", per: "account", display: true },
];

/** The figures `plans.limits_on` needs set (and checks complete in every
 *  serving process): every limit but those held by a switch of their own
 *  and those shown only. */
export const SWITCH_FIGURES: readonly PlanLimitDef[] = PLAN_LIMITS.filter((d) => !d.ownSwitch && !d.display);

export const isPlanLimitName = (x: unknown): x is PlanLimitName => PLAN_LIMITS.some((d) => d.name === x);

/** A figure: a whole number, "unlimited" (a count with no ceiling, set so
 *  by the owner), a switch, or null when the console has none (only while
 *  plans.limits_on is off: the switch cannot be on with one missing). */
export type PlanLimitValue = number | "unlimited" | boolean | null;

/** A plan one could move to for more of a limit. */
export interface PlanUpgrade {
  plan: Exclude<PlanTier, "wallet">;
  allowed: PlanLimitValue;
  /** The dashboard's plan page, when the install knows its address. */
  url: string | null;
}

/** What the hosted build answers for one account. */
export interface PlanLimitsAnswer {
  /** plans.limits_on, and every figure there in this process: off, nothing
   *  is enforced and every figure reads "not set". */
  on: boolean;
  /** Nothing limits this account (the platform's own, one the operator
   *  charges nothing; and, for a door asking, limits off). */
  exempt?: true;
  /** The gap between scheduled runs holds although `on` is false (its own
   *  switch, owner, 2 Jan 2027): a view shows that one figure. A door that
   *  asks with `only` is answered `on: true` and that figure alone. */
  gapAlone?: true;
  /** The column this account is held to now. */
  tier: PlanTier;
  /** Every column's figures, for the plan cards and the upgrade offer. */
  table: Record<PlanTier, Record<PlanLimitName, PlanLimitValue>>;
  /** The plans for sale now (a price set in the console), smallest first. */
  forSale: Exclude<PlanTier, "wallet">[];
  /** The dashboard's plan page, when the install knows its address. */
  planUrl: string | null;
  /** The operator's hand levers may set the project count (adminPlan.workspaces). */
  projectsOverride?: number | "unlimited" | null;
  /** The operator's hand levers on the work-at-once limits (adminPlan
   *  concurrency, codeSessions, browsers; slice 4 runMinutes, and priority
   *  as the fast lane): where one is placed it holds the account, whatever
   *  the plan's figure (slice 2). */
  overrides?: Partial<Record<PlanLimitName, number | "unlimited" | boolean>>;
  /** Why limits read off although the switch is on (a figure missing or
   *  malformed in this process's settings): said by the GET route. */
  problem?: string;
}

/** Everything the hosted build says of the account's limits, enforced or
 *  not (for the GET route), or null on an install with no plans. */
export async function planLimitsView(tenant: string): Promise<PlanLimitsAnswer | null> {
  const read = (await billing()).planLimits;
  return read ? read(tenant) : null;
}

/** The figures that hold an account now, or null when nothing does: an
 *  install without plans, an exempt account, or limits off. `fresh`
 *  for a write a limit can refuse (a purchase is seen at once). `only`: the
 *  caller holds the gap between scheduled runs, which may hold by itself; the
 *  answer then has no other figure, so its other checks pass. */
export async function enforcedLimits(tenant: string, opts: { fresh?: boolean; only?: "schedule_min_minutes" } = {}): Promise<PlanLimitsAnswer | null> {
  const read = (await billing()).planLimits;
  if (!read) return null;
  const a = await read(tenant, { ...opts, enforcing: true });
  return a && a.on && !a.exempt ? a : null;
}

/** Whether plan limits hold on this install now (the switch on and every
 *  figure here), whatever one account's standing: the old project cap
 *  stands down then, for exempt accounts too (Codex r2 #2). */
export async function limitsSwitchedOn(tenant: string): Promise<boolean> {
  const read = (await billing()).planLimits;
  if (!read) return false;
  const a = await read(tenant, { enforcing: true });
  return Boolean(a?.on);
}

/** The figure for `name` on the account's own column (the operator's
 *  project count over the plan's). */
export function allowedOf(a: PlanLimitsAnswer, name: PlanLimitName): PlanLimitValue {
  if (name === "projects" && (a.projectsOverride === "unlimited" || (typeof a.projectsOverride === "number" && a.projectsOverride > 0))) return a.projectsOverride;
  const o = a.overrides?.[name];
  if (o === "unlimited" || typeof o === "boolean" || (typeof o === "number" && o > 0)) return o;
  return a.table[a.tier]?.[name] ?? null;
}

/** How long one run of the account may be active (slice 4), asked once when
 *  a run is first driven (core PlatformHooks.runLength): the figure that
 *  holds the account, read fresh (a purchase is seen at once), and whose it
 *  is for the run's trail. Null where nothing holds it (no plans, limits
 *  off, an exempt account). A plan that cannot be read throws. */
export async function planRunLength(tenant: string): Promise<{ minutes: number; by: string } | null> {
  const a = await enforcedLimits(tenant, { fresh: true });
  if (!a) return null;
  const v = allowedOf(a, "run_minutes");
  if (typeof v !== "number" || !(v > 0)) return null;
  const by = a.overrides?.run_minutes !== undefined ? "the figure set for this organization" : a.tier === "wallet" ? "a wallet-only organization" : `the ${PLAN_LABEL[a.tier]} plan`;
  return { minutes: v, by };
}

/** How many times the base API rate holds the account (slice 5), and the
 *  column it comes from (a renewing plan in its grace keeps its own), or
 *  null where nothing does (no plans, limits off, an exempt account, or its
 *  plan could not be read: the rate limiter's own tiers then, as before).
 *  Read through the 10 s plan cache unless `fresh` (a refusal about to be
 *  sent: a purchase is seen at once). */
export async function planApiRate(tenant: string, opts: { fresh?: boolean } = {}): Promise<{ multiple: number; tier: PlanTier } | null> {
  try {
    const a = await enforcedLimits(tenant, opts);
    const v = a ? allowedOf(a, "api_rate") : null;
    return a && typeof v === "number" && v > 0 ? { multiple: v, tier: a.tier } : null;
  } catch {
    return null;
  }
}

/** May a count of `current` grow by `adding`? Unlimited and unset pass. */
export function countHasRoom(allowed: PlanLimitValue, current: number, adding = 1): boolean {
  if (allowed === null || allowed === "unlimited" || typeof allowed === "boolean") return true;
  return current + adding <= allowed;
}

const PLAN_LABEL: Record<PlanTier, string> = { wallet: "wallet only", starter: "Starter", pro: "Pro", max: "Max", ultra: "Ultra" };
export const planTierLabel = (t: PlanTier): string => PLAN_LABEL[t];

/** Is `v` enough for what is asked? count: room for `needed`; minutes: a
 *  gap of `needed` minutes allowed; switch: on. Without `needed`, more than
 *  `than` (the account's own figure). */
function enough(kind: PlanLimitKind, v: PlanLimitValue, needed: number | undefined, than: PlanLimitValue): boolean {
  if (v === null) return false;
  if (kind === "switch") return v === true;
  if (kind === "minutes") return typeof v === "number" && (needed !== undefined ? v <= needed : typeof than !== "number" || v < than);
  // An amount: more is more, as a count (no "unlimited": a size is a number).
  if (v === "unlimited") return true;
  if (typeof v !== "number") return false;
  return needed !== undefined ? v >= needed : typeof than === "number" && v > than;
}

/** The smallest plan above the account's, for sale now, that would let the
 *  very thing refused happen (Codex r2 #8): for a schedule the plan whose
 *  minimum the cron meets, not merely a shorter one. None when the
 *  operator's own project count holds the account whatever it buys. */
export function upgradeFor(a: PlanLimitsAnswer, name: PlanLimitName, needed?: number): PlanUpgrade | null {
  if (name === "projects" && a.projectsOverride !== undefined && a.projectsOverride !== null) return null;
  if (a.overrides?.[name] !== undefined) return null;
  const kind = PLAN_LIMITS.find((d) => d.name === name)!.kind;
  const rank = (t: PlanTier) => PLAN_TIERS.indexOf(t);
  const mine = a.table[a.tier]?.[name] ?? null;
  const up = a.forSale.filter((t) => rank(t) > rank(a.tier)).find((t) => enough(kind, a.table[t]?.[name] ?? null, needed, mine));
  return up ? { plan: up, allowed: a.table[up][name], url: a.planUrl } : null;
}

/** "5 minutes", "1 minute" → "minute": read after "every". */
export const minutesWords = (n: PlanLimitValue): string => (n === 1 ? "minute" : `${n} minutes`);

/** The refusal every door answers a limit with: 402 plan_limit, the figure,
 *  where the account stands, and the plan that would allow it (FOL-354:
 *  never a bare failure). The message says what happened; the catalog's
 *  fix leads it. `needed`: what the refused thing needs (a count with it
 *  added, a cron's shortest gap in minutes). */
export class PlanLimitRefused extends Error {
  get status() { return 402 as const; }
  get code() { return "plan_limit" as const; }
  readonly planLimit: { limit: PlanLimitName; plan: PlanTier | null; trustLevel?: import("./billing.ts").TrustLevel; allowed: PlanLimitValue; current: number | null; upgrade: PlanUpgrade | null };
  constructor(a: PlanLimitsAnswer | import("./billing.ts").TrustLimits, name: PlanLimitName, current: number | null, opts: { what?: string; needed?: number; allowed?: PlanLimitValue } = {}) {
    if ("level" in a) {
      super(`Your organization can track ${a.end_customers} end customers. Forget an unused ID or request a higher limit.`);
      this.planLimit = { limit: name, plan: null, trustLevel: a.level, allowed: a.end_customers, current: null, upgrade: null };
      return;
    }
    const def = PLAN_LIMITS.find((d) => d.name === name)!;
    const allowed = opts.allowed !== undefined ? opts.allowed : allowedOf(a, name);
    const up = upgradeFor(a, name, opts.needed ?? (typeof current === "number" && def.kind === "count" ? current + 1 : undefined));
    const plan = PLAN_LABEL[a.tier];
    const who = a.tier === "wallet" ? "the wallet-only organization" : `the ${plan} plan`;
    const head =
      opts.what ??
      (def.kind === "switch"
        ? `${a.tier === "wallet" ? "an organization with no plan" : `the ${plan} plan`} does not include ${def.noun}`
        : def.kind === "minutes"
          ? `${who} runs a schedule at most every ${minutesWords(allowed)}`
          : `${who} includes ${allowed} ${def.noun}${current === null ? "" : ` and ${def.per === "person" ? "you have" : "the organization has"} ${current}`}`);
    const offer = up ? ` — ${PLAN_LABEL[up.plan]} includes ${up.allowed === true ? "it" : up.allowed === "unlimited" ? "any number" : def.kind === "minutes" ? `every ${minutesWords(up.allowed)}` : up.allowed}${up.url ? `: ${up.url}` : ""}` : "";
    super(`${head}${offer}`);
    this.planLimit = { limit: name, plan: a.tier, allowed, current, upgrade: up };
  }
}

/** Throw the refusal unless a count has room. */
export function assertCountRoom(a: PlanLimitsAnswer | null, name: PlanLimitName, current: number, adding = 1): void {
  if (!a) return;
  if (!countHasRoom(allowedOf(a, name), current, adding)) throw new PlanLimitRefused(a, name, current);
}

/** Throw the refusal unless a switch is on for the account. */
export function assertSwitch(a: PlanLimitsAnswer | null, name: PlanLimitName): void {
  if (!a) return;
  if (allowedOf(a, name) === false) throw new PlanLimitRefused(a, name, null);
}

/** The shortest gap a schedule may have, in minutes, or null for none. */
export function minScheduleMinutes(a: PlanLimitsAnswer | null): number | null {
  if (!a) return null;
  const v = allowedOf(a, "schedule_min_minutes");
  return typeof v === "number" && v > 0 ? v : null;
}

/** The largest of several columns' figures for one count (a person's
 *  accounts owned: their best plan decides). Unset reads as unset. */
export function largestCount(values: PlanLimitValue[]): PlanLimitValue {
  let best: PlanLimitValue = null;
  for (const v of values) {
    if (v === "unlimited") return "unlimited";
    if (typeof v === "number" && (typeof best !== "number" || v > best)) best = v;
  }
  return best;
}

/** The shortest gap between two fires of a cron, in minutes, as a write is
 *  judged against the plan's minimum: the times of day its minute and hour
 *  fields make, and the step from the last of a day to the first of the
 *  next, counted only when two days in a row can fire (Codex code r1 #9: a
 *  Monday-only `0 0,23` is 23 hours apart, not one). Where that cannot be
 *  told simply (a day of the month and a weekday both named, which cron
 *  reads as either), it is counted. Whatever a timezone's clock change does
 *  on the night is the scheduler's to hold. */
export function cronShortestGapMinutes(cron: { minute: Set<number>; hour: Set<number>; dom?: Set<number>; dow?: Set<number>; month?: Set<number>; domRestricted?: boolean; dowRestricted?: boolean }): number {
  const times: number[] = [];
  for (const h of [...cron.hour].sort((a, b) => a - b)) for (const m of [...cron.minute].sort((a, b) => a - b)) times.push(h * 60 + m);
  if (times.length === 0) return Infinity;
  let gap = daysInARow(cron) ? 1440 - times[times.length - 1]! + times[0]! : Infinity;
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, times[i]! - times[i - 1]!);
  return gap === Infinity ? 1440 : gap;
}

/** Can a cron fire on two days in a row? */
function daysInARow(cron: { dom?: Set<number>; dow?: Set<number>; month?: Set<number>; domRestricted?: boolean; dowRestricted?: boolean }): boolean {
  const domR = cron.domRestricted === true && cron.dom !== undefined;
  const dowR = cron.dowRestricted === true && cron.dow !== undefined;
  if (domR === dowR) return true;
  if (dowR) {
    const d = new Set([...cron.dow!].map((x) => x % 7));
    return [...d].some((x) => d.has((x + 1) % 7));
  }
  const m = cron.dom!;
  if ([...m].some((x) => m.has(x + 1))) return true;
  // The last of a month and the 1st of the next: only when two months in a
  // row can fire (Codex code r2 #7: `1,31 jan` never reaches 1 February).
  // The month's own last day must be named (Codex code r3 #5: April has no 31st).
  if (!m.has(1)) return false;
  const LAST: Record<number, number[]> = { 1: [31], 2: [28, 29], 3: [31], 4: [30], 5: [31], 6: [30], 7: [31], 8: [31], 9: [30], 10: [31], 11: [30], 12: [31] };
  const months = cron.month && cron.month.size < 12 ? cron.month : new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  return [...months].some((x) => months.has((x % 12) + 1) && (LAST[x] ?? []).some((d) => m.has(d)));
}

/** Of a cron's fires, which one a plan's minimum lets through (FOL-713 step
 *  6, the scheduler's half): the first fire in each window of `minMinutes`
 *  counted from the epoch, in UTC. A cron whose fires are already that far
 *  apart never has two in one window, so nothing it has is held back; a
 *  closer one (an account that moved down past the cron it wrote) fires at
 *  most once a window. `previousFire` is the fire before this one, or null
 *  when there is none to compare. */
export function firstInWindow(fireMs: number, previousFireMs: number | null, minMinutes: number): boolean {
  const w = minMinutes * 60_000;
  return previousFireMs === null || Math.floor(previousFireMs / w) !== Math.floor(fireMs / w);
}
