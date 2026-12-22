// Who may make an agent run in THIS process.
//
// Without FOLDRUN_RUN_ISOLATION a step runs inside the worker: the agent's
// tools have the worker's filesystem, its vault and everything else the
// process can reach. That is right on one person's machine, where whoever
// writes an agent could run the same code on the host anyway, and wrong the
// moment someone else may write one. assertIsolationSafe (queue.ts) has long
// refused a second account; this closes the rest (integrations plan, 2 Dec
// 2026):
//
//   - refuse when strangers may sign up (the free door, or a paid one where a
//     billing build offers it): the next writer is anyone;
//   - refuse when the account list cannot be read (it used to boot as if it
//     were one account);
//   - on a single account, a writer besides the owner (an editor or admin)
//     needs the operator's explicit acknowledgment, runner.in_process_ack
//     (FOLDRUN_IN_PROCESS_ACK), or isolation;
//   - otherwise boot, with one warning saying what in-process means.
//
// The same rule runs on the way INTO those states, not only at boot: turning
// signup.open on is refused by a settings rule, and a change of people (an
// invite accepted, a role raised) is refused inside the
// write that would make it (peopleChangeRefusal, called from web's
// mutateUsers). Local `foldrun run` never comes here.

import { memberFileContents } from "./data-lock.ts";
import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { singleWorkspace } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled } from "./db.ts";
import { expandPeople, type PersonLike, type Stored } from "./people.ts";
import { roleOf, type RoleMembership } from "./permissions.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";

/**
 * listTenants, strictly: the same test (a safe name holding workspaces/ or
 * projects/), but a folder that cannot be read THROWS instead of reading as
 * "not an account" — listTenants skips it, and a trust rule must not count an
 * unreadable account as absent (Codex r3).
 */
export function accountFolders(root: string = dataRoot()): string[] {
  if (singleWorkspace()) return [];
  const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
  let names: string[];
  try {
    // Read directly: existsSync says false for a root it cannot reach (Codex r4).
    names = fs.readdirSync(root);
  } catch (err) {
    if (missing(err)) return [];
    throw err;
  }
  const out: string[] = [];
  for (const name of names) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) continue;
    const dir = path.join(root, name);
    let isDir: boolean;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch (err) {
      // A dangling link is no account; anything else unreadable is refused.
      if (missing(err)) continue;
      throw err;
    }
    if (!isDir) continue;
    for (const w of ["workspaces", "projects"]) {
      try {
        fs.statSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, w));
        out.push(name);
        break;
      } catch (err) {
        if (!missing(err)) throw err;
      }
    }
  }
  return out;
}

export const IN_PROCESS_ACK_KEY = "runner.in_process_ack";

export const IN_PROCESS_WARNING =
  "Agents run with this worker's filesystem and vault access. Run only code you would execute yourself on this host.";

/** Steps run in their own sandbox: a container or a cluster pod. */
export function runsIsolated(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FOLDRUN_RUN_ISOLATION === "container" || env.FOLDRUN_RUN_ISOLATION === "k8s";
}

export interface TrustFacts {
  isolated: boolean;
  /** FOLDRUN_MULTI_TENANT=1. */
  declared: boolean;
  /** Every account; null when they could not be read. */
  tenants: string[] | null;
  /** Why they could not be read (the read's own error), when tenants is null. */
  tenantsError?: unknown;
  /** Why the sign-up door could not be read, when openSignup is true for that reason. */
  openSignupError?: unknown;
  /** May a stranger open an account now (free door, or an effective paid one)? */
  openSignup: boolean;
  /** People who may write agents (editor, admin) besides the owner, in the one account. */
  extraWriters: number;
  /** runner.in_process_ack. */
  ack: boolean;
}

export type TrustVerdict = { kind: "ok" } | { kind: "warn"; text: string } | { kind: "refuse"; why: string; reason: "unreadable" | "multi_tenant" | "accounts" | "open_signup" | "writers" };

const SET_ISOLATION = "Set FOLDRUN_RUN_ISOLATION=container (one box) or =k8s (a cluster).";

/** The rule, pure. */
export function inProcessVerdict(f: TrustFacts): TrustVerdict {
  if (f.isolated) return { kind: "ok" };
  if (f.tenants === null) {
    return { kind: "refuse", reason: "unreadable", why: `the organization list could not be read, so this worker cannot tell whether steps may run in its own process. ${SET_ISOLATION}` };
  }
  if (f.declared) return { kind: "refuse", reason: "multi_tenant", why: `FOLDRUN_MULTI_TENANT=1 is set, and steps would run in this worker's own process. ${SET_ISOLATION}` };
  if (f.tenants.length > 1) {
    return { kind: "refuse", reason: "accounts", why: `${f.tenants.length} organizations exist, and steps would run in this worker's own process, with every organization's data in reach. ${SET_ISOLATION}` };
  }
  if (f.openSignup) {
    return { kind: "refuse", reason: "open_signup", why: `sign-up is open (signup.open), so anyone could write an agent that runs in this worker's own process. Close sign-up, or ${SET_ISOLATION.charAt(0).toLowerCase()}${SET_ISOLATION.slice(1)}` };
  }
  if (f.extraWriters > 0 && !f.ack) {
    return {
      kind: "refuse",
      reason: "writers",
      why: `${f.extraWriters} ${f.extraWriters === 1 ? "person" : "people"} besides the owner may write agents, and steps run in this worker's own process with its filesystem and vault. ${SET_ISOLATION} Or, if you trust everyone who can write an agent here as you trust yourself on this host, set ${IN_PROCESS_ACK_KEY} (FOLDRUN_IN_PROCESS_ACK=1).`,
    };
  }
  return { kind: "warn", text: IN_PROCESS_WARNING };
}

/** Writers (editor, admin) besides the owner, per account. Pure. */
export function extraWritersOf(people: RoleMembership[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of people) {
    const role = roleOf(people, p.tenant, p.id);
    if (role === "editor" || role === "admin") out.set(p.tenant, (out.get(p.tenant) ?? 0) + 1);
  }
  return out;
}

/**
 * Would this change of people take an in-process install into a state the
 * rule refuses — a second account, or the first writer besides the owner
 * without the acknowledgment? Decided by this process's isolation only (the
 * web and the worker get the same FOLDRUN_RUN_ISOLATION, in the manifests and
 * the Compose file); an edition says nothing about where steps run. A sentence when it would, else null. Only a
 * change INTO it is refused: an install already there (it booted on an older
 * release) keeps working until its next boot says so, and removing people is
 * never refused.
 */
export function peopleChangeRefusal(
  before: RoleMembership[],
  after: RoleMembership[],
  opts: { isolated: boolean; ack: boolean; folders?: string[] },
): string | null {
  if (opts.isolated) return null;
  // A second account first, whatever the acknowledgment says: it covers
  // writers inside one account, never another account's code beside this
  // one's files (a sign-up link can make one with sign-up closed, Codex).
  // Accounts on disk count too: one with a folder and no people yet is still
  // an account (Codex r2).
  const was = new Set([...before.map((p) => p.tenant), ...(opts.folders ?? [])]);
  const now = new Set([...after.map((p) => p.tenant), ...(opts.folders ?? [])]);
  if (now.size > 1 && [...now].some((t) => !was.has(t))) {
    return `steps run in this worker's own process (FOLDRUN_RUN_ISOLATION is not set), so a second organization cannot be made here: its agents would reach the first's files and vault. ${SET_ISOLATION}`;
  }
  if (opts.ack) return null;
  const w0 = extraWritersOf(before);
  const w1 = extraWritersOf(after);
  for (const [tenant, n] of w1) {
    if (n > 0 && !(w0.get(tenant) ?? 0)) {
      return `steps run in this worker's own process (FOLDRUN_RUN_ISOLATION is not set), so a person besides the owner may not write agents here yet: an agent runs with the worker's filesystem and vault. ${SET_ISOLATION} Or, if you trust everyone who can write an agent here as you trust yourself on this host, set ${IN_PROCESS_ACK_KEY} (FOLDRUN_IN_PROCESS_ACK=1). A viewer may still be added.`;
    }
  }
  return null;
}

/** Everyone, once per account they belong to. Database or users.json. */
export async function everyoneNow(): Promise<RoleMembership[]> {
  if (databaseEnabled()) {
    const { allUsersDb } = await import("./users-db.ts");
    return expandPeople((await allUsersDb()) as unknown as Stored<PersonLike>[]) as RoleMembership[];
  }
  return expandPeople(JSON.parse(memberFileContents("users")) as Stored<PersonLike>[]) as RoleMembership[];
}

export interface TrustInputs {
  env?: NodeJS.ProcessEnv;
  tenants?: () => string[];
  people?: () => Promise<RoleMembership[]>;
  openSignup?: () => boolean | Promise<boolean>;
  ack?: () => boolean;
}

/** The facts as they stand now. */
export async function trustFactsNow(i: TrustInputs = {}): Promise<TrustFacts> {
  const env = i.env ?? process.env;
  const isolated = runsIsolated(env);
  if (isolated) return { isolated, declared: false, tenants: [], openSignup: false, extraWriters: 0, ack: false };
  let tenants: string[] | null;
  let tenantsError: unknown;
  let extraWriters = 0;
  try {
    // Accounts on disk AND accounts in the people store: an account's owner
    // is written before its folder, so either alone can miss one (Codex).
    const people = await (i.people ?? everyoneNow)();
    tenants = [...new Set([...(i.tenants ?? accountFolders)(), ...people.map((p) => p.tenant)])];
    extraWriters = [...extraWritersOf(people).values()].reduce((a, b) => a + b, 0);
  } catch (err) {
    tenants = null;
    tenantsError = err;
  }
  let openSignup: boolean;
  let openSignupError: unknown;
  try {
    openSignup = Boolean(await (i.openSignup ?? openSignupNow)());
  } catch (err) {
    // Unknown is not closed: the settings or the offer could not be read.
    openSignup = true;
    openSignupError = err;
  }
  return { isolated, declared: env.FOLDRUN_MULTI_TENANT === "1", tenants, ...(tenants === null ? { tenantsError } : {}), openSignup, ...(openSignupError !== undefined ? { openSignupError } : {}), extraWriters, ack: (i.ack ?? ackNow)() };
}

/** signup.open, or a paid door a billing build makes effective. */
/** signup.open, or a paid door a billing build makes effective. Throws when
 *  either cannot be read (the caller treats that as open). */
export async function openSignupNow(): Promise<boolean> {
  const { setting, settingsUnavailable, settingsLoadedAt, settingsLeaseNow, PLATFORM_KEY_MAX_AGE_MS } = await import("./settings.ts");
  if (settingsUnavailable()) throw new Error("the operator settings could not be read");
  // A snapshot the store has stopped confirming may hold a revoked
  // acknowledgment or a closed door that has since opened (Codex r2).
  const at = settingsLoadedAt();
  // As the platform key's lease reads it: a database's poll renews it.
  if (at !== null && databaseEnabled() && settingsLeaseNow() - at > PLATFORM_KEY_MAX_AGE_MS) throw new Error("the operator settings are stale");
  if (setting("signup.open") === true) return true;
  // The paid door admits anyone only on the hosted edition (web's signup.ts).
  const { edition } = await import("./ledger.ts");
  if (edition() !== "hosted") return false;
  const { billing } = await import("./billing.ts");
  const offer = (await (billing() as { signupOffer?: () => unknown }).signupOffer?.()) as { paidConfigured?: boolean; paidBlocked?: string | null } | null | undefined;
  return Boolean(offer?.paidConfigured && !offer.paidBlocked);
}

export function ackNow(): boolean {
  // A snapshot a database poll has stopped confirming may hold a revoked
  // acknowledgment: it counts as off (Codex r3).
  if (settingsStale?.()) return false;
  return settingsValue?.(IN_PROCESS_ACK_KEY) === true;
}

/** settings.ts hands its reader over at load, so this module needs no
 *  import of it (settings.ts imports this one for its rule). */
let settingsValue: ((key: string) => unknown) | null = null;
let settingsStale: (() => boolean) | null = null;
export function bindSettingsReader(read: (key: string) => unknown, stale?: () => boolean): void {
  settingsValue = read;
  settingsStale = stale ?? null;
}

/** At boot: throw the refusal, or log the one warning. */
export async function assertInProcessTrust(
  i: TrustInputs = {},
  warn: (text: string) => void = () => console.warn("[foldrun] Agents run with this worker's filesystem and vault access. Run only code you would execute yourself on this host."),
): Promise<void> {
  const facts = await trustFactsNow(i);
  const v = inProcessVerdict(facts);
  if (v.kind === "refuse") {
    // The account list unreadable because the database or its pooler is out
    // for now: thrown with the read's error as its cause, so boot waits it out
    // (boot.ts transientReason walks causes) instead of exiting (Codex review,
    // 11 Dec 2026). A refusal on facts that were read stays fatal.
    // boot.ts imports this module: its classifier is fetched when needed, not at load.
    const { transientReason } = await import("./boot.ts");
    // Either read (the accounts, the sign-up door) failing for now: refused
    // until it reads, but waited out rather than fatal (Codex r6, r7).
    // Only when the unread fact is what stops a decision (Codex r8): read as
    // the most permissive answer (no accounts, the door closed), a refusal
    // that still stands is a real one and stays fatal.
    // Only facts whose own failure is transient are read permissively; one
    // unreadable for another reason (a disk error) stays in the verdict (Codex r9).
    const tenantsTransient = facts.tenantsError !== undefined && transientReason(facts.tenantsError) !== null;
    const signupTransient = facts.openSignupError !== undefined && transientReason(facts.openSignupError) !== null;
    const unread = tenantsTransient ? facts.tenantsError : signupTransient ? facts.openSignupError : undefined;
    const standsAnyway = inProcessVerdict({ ...facts, tenants: tenantsTransient ? [] : facts.tenants, openSignup: signupTransient ? false : facts.openSignup }).kind === "refuse";
    if (unread !== undefined && !standsAnyway) {
      opsLog("warn", "isolation.in_process_facts_unreadable", { reason: transientReason(unread) });
      throw new Error(`refusing to start yet: ${v.why}`, { cause: unread });
    }
    // The reason as a word the log keeps (worker.boot_failed carries no message): an operator, or a
    // test that spawns a worker, sees why it stopped instead of a worker that never became ready.
    opsLog("error", "isolation.in_process_refused", { reason: v.reason });
    throw new Error(`refusing to start: ${v.why}`);
  }
  if (v.kind === "warn") warn(v.text);
}

/**
 * While running: may this in-process worker start code now? The state can
 * move after boot without passing a guarded write — a settings row the
 * first read missed, a users import, the acknowledgment turned off, a paid
 * door opening — so every claim, resumed run and in-process hook asks again,
 * fresh: an allow is never cached (Codex r2: a cached allow let a run start
 * after the boundary moved). Says why once per new reason.
 */
let lastReason: string | null = null;
export async function inProcessClaimRefusal(i: TrustInputs = {}): Promise<string | null> {
  if (runsIsolated(i.env ?? process.env)) return null;
  const v = inProcessVerdict(await trustFactsNow(i));
  const reason = v.kind === "refuse" ? v.reason : null;
  if (reason && reason !== lastReason) opsLog("error", "isolation.in_process_refused", { reason });
  lastReason = reason;
  return v.kind === "refuse" ? v.why : null;
}
export function resetInProcessGateForTests(): void {
  lastReason = null;
}

/** A change of people refused because steps run in-process: 409. */
export class InProcessRefused extends Error {
  readonly status = 409;
  readonly code = "needs_isolation";
}

/** Throw when this change of people is refused (peopleChangeRefusal), with
 *  the environment and the acknowledgment as they stand now. */
export function assertPeopleChange(before: RoleMembership[], after: RoleMembership[], env: NodeJS.ProcessEnv = process.env): void {
  if (runsIsolated(env)) return;
  let folders: string[];
  try {
    folders = accountFolders();
  } catch {
    throw new InProcessRefused(`the organization list could not be read, and steps run in this worker's own process. ${SET_ISOLATION}`);
  }
  const why = peopleChangeRefusal(before, after, { isolated: false, ack: ackNow(), folders });
  if (why) throw new InProcessRefused(why);
}
