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

import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { listTenants } from "../../foldrun-core/src/store.ts";
import { databaseEnabled } from "./db.ts";
import { expandPeople, type PersonLike, type Stored } from "./people.ts";
import { roleOf, type RoleMembership } from "./permissions.ts";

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
  /** May a stranger open an account now (free door, or an effective paid one)? */
  openSignup: boolean;
  /** People who may write agents (editor, admin) besides the owner, in the one account. */
  extraWriters: number;
  /** runner.in_process_ack. */
  ack: boolean;
}

export type TrustVerdict = { kind: "ok" } | { kind: "warn"; text: string } | { kind: "refuse"; why: string };

const SET_ISOLATION = "Set FOLDRUN_RUN_ISOLATION=container (one box) or =k8s (a cluster).";

/** The rule, pure. */
export function inProcessVerdict(f: TrustFacts): TrustVerdict {
  if (f.isolated) return { kind: "ok" };
  if (f.tenants === null) {
    return { kind: "refuse", why: `the account list could not be read, so this worker cannot tell whether steps may run in its own process. ${SET_ISOLATION}` };
  }
  if (f.declared) return { kind: "refuse", why: `FOLDRUN_MULTI_TENANT=1 is set, and steps would run in this worker's own process. ${SET_ISOLATION}` };
  if (f.tenants.length > 1) {
    return { kind: "refuse", why: `${f.tenants.length} accounts exist, and steps would run in this worker's own process, with every account's data in reach. ${SET_ISOLATION}` };
  }
  if (f.openSignup) {
    return { kind: "refuse", why: `sign-up is open (signup.open), so anyone could write an agent that runs in this worker's own process. Close sign-up, or ${SET_ISOLATION.charAt(0).toLowerCase()}${SET_ISOLATION.slice(1)}` };
  }
  if (f.extraWriters > 0 && !f.ack) {
    return {
      kind: "refuse",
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
 * rule refuses — the first writer besides the owner without the
 * acknowledgment? (A second account needs open sign-up, refused by its own
 * settings rule, or the hosted edition, which is isolated; boot refuses one
 * either way.) A sentence when it would, else null. Only a
 * change INTO it is refused: an install already there (it booted on an older
 * release) keeps working until its next boot says so, and removing people is
 * never refused.
 */
export function peopleChangeRefusal(
  before: RoleMembership[],
  after: RoleMembership[],
  opts: { isolated: boolean; hosted: boolean; ack: boolean },
): string | null {
  if (opts.isolated || opts.hosted) return null;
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
  const file = path.join(dataRoot(), "users.json");
  if (!fs.existsSync(file)) return [];
  return expandPeople(JSON.parse(fs.readFileSync(file, "utf8")) as Stored<PersonLike>[]) as RoleMembership[];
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
  let tenants: string[] | null;
  try {
    tenants = (i.tenants ?? listTenants)();
  } catch {
    tenants = null;
  }
  let extraWriters = 0;
  if (tenants !== null && tenants.length <= 1) {
    try {
      const counts = extraWritersOf(await (i.people ?? everyoneNow)());
      extraWriters = [...counts.values()].reduce((a, b) => a + b, 0);
    } catch {
      // People that cannot be read are an account list that cannot be read.
      tenants = null;
    }
  }
  return {
    isolated: runsIsolated(env),
    declared: env.FOLDRUN_MULTI_TENANT === "1",
    tenants,
    openSignup: Boolean(await (i.openSignup ?? openSignupNow)()),
    extraWriters,
    ack: (i.ack ?? ackNow)(),
  };
}

/** signup.open, or a paid door a billing build makes effective. */
export async function openSignupNow(): Promise<boolean> {
  const { setting } = await import("./settings.ts");
  if (setting("signup.open") === true) return true;
  try {
    const { billing } = await import("./billing.ts");
    const offer = await (billing() as { signupOffer?: () => unknown }).signupOffer?.();
    const o = offer as { paidConfigured?: boolean; paidBlocked?: string | null } | null | undefined;
    return Boolean(o?.paidConfigured && !o.paidBlocked);
  } catch {
    return false;
  }
}

export function ackNow(): boolean {
  return settingsValue?.(IN_PROCESS_ACK_KEY) === true;
}

/** settings.ts hands its reader over at load, so this module needs no
 *  import of it (settings.ts imports this one for its rule). */
let settingsValue: ((key: string) => unknown) | null = null;
export function bindSettingsReader(read: (key: string) => unknown): void {
  settingsValue = read;
}

/** At boot: throw the refusal, or log the one warning. */
export async function assertInProcessTrust(i: TrustInputs = {}, warn: (text: string) => void = (t) => console.warn(`[foldrun] ${t}`)): Promise<void> {
  const v = inProcessVerdict(await trustFactsNow(i));
  if (v.kind === "refuse") throw new Error(`refusing to start: ${v.why}`);
  if (v.kind === "warn") warn(v.text);
}

/** A change of people refused because steps run in-process: 409. */
export class InProcessRefused extends Error {
  readonly status = 409;
  readonly code = "needs_isolation";
}

/** Throw when this change of people is refused (peopleChangeRefusal), with
 *  the environment and the acknowledgment as they stand now. */
export function assertPeopleChange(before: RoleMembership[], after: RoleMembership[], hosted: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const why = peopleChangeRefusal(before, after, { isolated: runsIsolated(env), hosted, ack: ackNow() });
  if (why) throw new InProcessRefused(why);
}
