import { syncDirectory } from "../../foldrun-core/src/sync-directory.ts";
// An account's state beside the account: what the platform knows about a
// customer that does not live in the customer's own files.
//
// An account's own directory is the customer's — it is what a backup holds,
// what tenant-delete removes, what an export would hand them. What the
// OPERATOR records about an account (suspended, on what plan, a note from
// the last support call) is not theirs and does not travel with them, so it
// lives beside the accounts, not inside one:
//
//   operator_accounts   one row per account: the state
//   audit_log           every change, as `operator.<action>`, by whom, forever
//
// (Without a database: <data>/operator/accounts/<tenant>.json and
// <data>/operator/audit.jsonl, as before. `operator/` holds no workspaces/
// directory, so listTenants() never mistakes it for an account.)
//
// Read by the queue (a suspended account starts no runs, a paused one holds
// them), by the scheduler, and by billing through billing(). Written by the
// customer's own switches (pause, API version pin, a close request) and, on
// the hosted platform, by billing and the operator console — both
// foldrun-admin's, which also keeps the operator's own fields on the row
// (notes, a contact) and the operator audit listing (operator-audit.ts).
// The row's JSON keeps whatever fields a writer put there: a merge here
// never drops one this file does not name. On an install without the
// console every read of an absent row is "an ordinary account".

import { assertOrganizationWritable } from "./organization-deletion.ts";
import fs from "node:fs";
import { ownedLike, withDataLock, writeFileWhole } from "./data-lock.ts";
import path from "node:path";
import { eq } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired, tx, type Db } from "./db.ts";
import { announceSettings, forgetAccountDoor, haltedAccount } from "./settings.ts";
import { auditLog, operatorAccounts } from "./schema.ts";
import type { OperatorPlan, OperatorWaive } from "./billing.ts";

const SAFE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface AdminState {
  /** Set while the account may not start runs. Login still works — a
   *  suspended customer must still be able to read the notice and talk to
   *  someone. New runs are refused with the reason, and (FOL-237) so are the
   *  account's gateway keys and the model calls, tools and requests of steps
   *  already running: their leases open nothing until it is restored. */
  suspended?: { at: string; by: string; reason: string };
  /** The operator's plan for this customer (foldrun-admin sets it). */
  plan?: OperatorPlan;
  /** Set while the account may spend below zero. Absent means the
   *  ordinary rule: no credit, no new run. */
  overdraft?: { limitUsd: number | null; by: string; at: string; note?: string };
  /** Charges this account does not pay. Absent means it pays for
   *  everything, which is what every ordinary customer does. */
  waive?: OperatorWaive & { by: string; at: string; note?: string };
  /** The owner asked for the account to be closed. Closing suspends it and
   *  lands here; deleting the data stays a human decision, made after the
   *  last invoice and any refund are settled. */
  closeRequested?: { at: string; by: string; reason?: string };
  /** The HTTP API version this account's requests get when they send no
   *  Foldrun-Version header (YYYY-MM-DD). Absent: the current version.
   *  Set by the owner or an admin in API keys → API; foldrun-web
   *  server/api-version.ts is what reads it. */
  apiVersion?: string;
  /** The operator's per-account lever on the platform's own model
   *  credential (30 Oct 2026; settings.ts platformKeyAllowedFor): true
   *  lets this account's steps run on it, false refuses it whatever the
   *  legacy FOLDRUN_PLATFORM_KEY_ACCOUNTS says. Absent: that list decides
   *  (hosted: names only — never "everyone"). */
  platformKey?: boolean;
  /** foldrun's models (3 Nov 2026; settings.ts supplyStanding): false
   *  refuses this account the platform's model keys even when it chose
   *  them; absent or true leaves it to the platform-wide switch. */
  modelSupply?: boolean;
  /** This account's own cap on foldrun's models per UTC day, in USD at the
   *  price list (0 = no cap). Absent: models.supply.daily_usd. */
  modelSupplyDailyUsd?: number;
  /** The customer's own kill switch: no new run starts in the account, or
   *  in the workspaces named. Not `suspended` — that is the platform's lever
   *  (dunning, a closed account, an admin), and a customer's resume must
   *  never lift it. A mark stays after a resume with `resumedAt`, so the
   *  fires that fell inside the pause are not reported as missed. */
  paused?: { account?: PauseMark; workspaces?: Record<string, PauseMark> };
  updatedAt?: string;
  updatedBy?: string;
}

export interface PauseMark {
  at: string;
  by: string;
  reason?: string;
  /** Set by a resume; a mark with it is history, not a pause. */
  resumedAt?: string;
  /** Pauses before this one, kept for a week and a day: the missed-fire
   *  check looks back a week, and a pause–resume–pause must not turn the
   *  first window's held fires into "missed" (Codex review). */
  earlier?: { from: string; to: string }[];
}

/** A workspace's own mark — own keys only: a workspace may be called
 *  `constructor` (Codex review). */
export function workspacePause(state: AdminState, workspace: string): PauseMark | undefined {
  const all = state.paused?.workspaces;
  return all && Object.hasOwn(all, workspace) ? all[workspace] : undefined;
}

/** How long a finished pause window is kept — the missed-fire lookback and a day. */
const PAUSE_HISTORY_MS = 8 * 86_400_000;

export interface AuditEntry {
  t: string;
  /** The platform operator's email. */
  by: string;
  tenant: string;
  action: string;
  detail?: Record<string, unknown>;
}

/** The state lives under <data>/operator/ — the directory's name is what
 *  it was when the box first wrote it, and renaming a directory on a live
 *  volume is a migration, not a word change. */
function adminDir() {
  return path.join(dataRoot(), "operator");
}
function stateFile(tenant: string) {
  if (!SAFE.test(tenant)) throw new Error(`invalid organization name: ${tenant}`);
  return path.join(adminDir(), "accounts", `${tenant}.json`);
}
function auditFile() {
  return path.join(adminDir(), "audit.jsonl");
}

interface OperatorChange {
  state?: AdminState;
  entry: AuditEntry;
  offset: number;
}

const operatorIntent = () => path.join(adminDir(), ".pending-change.json");

function recoverOperator() {
  let change: OperatorChange;
  try {
    change = JSON.parse(fs.readFileSync(operatorIntent(), "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const audit = auditFile();
  // Every append holds the same lock and replays this intent first. Only
  // this entry can occupy bytes at or after its saved offset.
  const line = JSON.stringify(change.entry) + "\n";
  const length = fs.statSync(audit, { throwIfNoEntry: false })?.size ?? 0;
  if (length !== change.offset + Buffer.byteLength(line)) {
    if (length < change.offset) throw new Error("Operator audit shortened during change");
    if (length > change.offset) fs.truncateSync(audit, change.offset);
    fs.appendFileSync(audit, line, { flush: true, mode: 0o600 });
    ownedLike(audit, dataRoot());
  }
  if (change.state) writeFileWhole(stateFile(change.entry.tenant), JSON.stringify(change.state, null, 2) + "\n");
  fs.unlinkSync(operatorIntent());
  syncDirectory(adminDir());
}

function operatorWrite<T>(fn: () => T) {
  return withDataLock(() => {
    recoverOperator();
    return fn();
  });
}

/**
 * The platform's own account: the install's, not a customer's. Its owner is
 * who a customer's requests that need a person (closing an account, a
 * restore from a backup) are mailed to, and what an install-wide record is
 * filed under. `foldrun` on the hosted platform, which is what the
 * bootstrap creates; FOLDRUN_PLATFORM_ACCOUNT names another. (Who may use
 * the hosted operator console is not decided here: that is foldrun-admin's.)
 */
export function platformAccount(): string {
  return (process.env.FOLDRUN_PLATFORM_ACCOUNT ?? "foldrun").trim();
}

function readStateFile(tenant: string): AdminState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(tenant), "utf8")) as AdminState;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return {};
  }
}

/** The account's state. `S` widens it for a writer that keeps fields of
 *  its own on the row (the hosted console's notes and contact). */
export async function adminState<S extends AdminState = AdminState>(tenant: string): Promise<S> {
  if (!databaseEnabled()) {
    if (fs.existsSync(operatorIntent())) return operatorWrite(() => readStateFile(tenant) as S);
    return readStateFile(tenant) as S;
  }
  const [r] = await ormRequired().select({ state: operatorAccounts.state }).from(operatorAccounts).where(eq(operatorAccounts.tenant, tenant));
  return ((r?.state as S | undefined) ?? {}) as S;
}

/** How an operator action is named on the audit: `operator.<action>`,
 *  words joined by `_` — the names the dashboard's own audit uses, so one
 *  query over audit_log reads both. An action already dotted (the plan
 *  cycle's `plan.cycle`) keeps its family under the prefix. */
const auditAction = (action: string) => `operator.${action.replaceAll("-", "_")}`;

/** Merge `patch` into the account's admin state and write the audit
 *  line for it — one transaction, so a change without its audit cannot exist.
 *  `patch` may be a function of the state as it stands under the row's lock,
 *  for a change that keeps part of what is there (a plan write that keeps a
 *  field its caller did not name) without a read another write can overtake. */
export async function updateAdminState<S extends AdminState = AdminState>(
  tenant: string,
  patchOrFn: Partial<S> | ((current: S) => Partial<S>),
  by: string,
  action: string,
  detail?: Record<string, unknown>,
): Promise<S> {
  if (!SAFE.test(tenant)) throw new Error(`invalid organization name: ${tenant}`);
  const at = new Date().toISOString();
  if (!databaseEnabled()) return operatorWrite(() => {
    const current = readStateFile(tenant) as S;
    const patch = typeof patchOrFn === "function" ? patchOrFn(current) : patchOrFn;
    const next = { ...current, ...patch, updatedAt: at, updatedBy: by } as S;
    const entry = { t: at, by, tenant, action, detail };
    const offset = fs.statSync(auditFile(), { throwIfNoEntry: false })?.size ?? 0;
    fs.mkdirSync(adminDir(), { recursive: true });
    ownedLike(adminDir(), dataRoot());
    writeFileWhole(operatorIntent(), JSON.stringify({ state: next, entry, offset }));
    recoverOperator();
    return next;
  });
  return tx(async (t) => {
    await t.insert(operatorAccounts).values({ tenant, state: {} }).onConflictDoNothing({ target: operatorAccounts.tenant });
    const [row] = await t.select({ state: operatorAccounts.state }).from(operatorAccounts).where(eq(operatorAccounts.tenant, tenant)).for("update");
    const current = ((row?.state as S | undefined) ?? {}) as S;
    const patch = typeof patchOrFn === "function" ? patchOrFn(current) : patchOrFn;
    const next = { ...current, ...patch, updatedAt: at, updatedBy: by } as S;
    // JSON drops undefined keys; a jsonb write must drop them the same way,
    // or `{ suspended: undefined }` would not lift a suspension.
    const stored = JSON.parse(JSON.stringify(next)) as S;
    await t.update(operatorAccounts).set({ state: stored, updatedAt: new Date(at) }).where(eq(operatorAccounts.tenant, tenant));
    await t.insert(auditLog).values({ tenant, actor: by, action: auditAction(action), subject: null, detail: detail ?? {} });
    // What settings.ts reads of an account (the platform's model key, the
    // supply levers) changed: every pod re-reads it on commit (FOL-476).
    if (GRANT_KEYS.some((k) => k in patch)) await announceSettings(t, "grants");
    return stored;
  });
}

/** The state keys settings.ts reads for every account (`plan` for its
 *  admission door, OperatorPlan.door). */
const GRANT_KEYS = ["platformKey", "modelSupply", "modelSupplyDailyUsd", "suspended", "paused", "plan"];

/** Pause or resume runs in the account (`workspace` absent) or one
 *  workspace — the customer's own switch. Read-merge-write in one
 *  transaction like updateAdminState, but NOT audited as an operator
 *  action: the caller (a person or a key) writes its own audit line. */
export async function setPaused(
  tenant: string,
  workspace: string | null,
  change: { pause: { by: string; reason?: string; since?: string } } | { resume: { by: string } },
  on?: Db,
): Promise<AdminState> {
  if (!SAFE.test(tenant)) throw new Error(`invalid organization name: ${tenant}`);
  const at = new Date().toISOString();
  const apply = (prev: AdminState): AdminState => {
    const paused = { ...(prev.paused ?? {}), workspaces: { ...(prev.paused?.workspaces ?? {}) } };
    const current = workspace ? workspacePause(prev, workspace) : paused.account;
    let mark: PauseMark | undefined;
    if ("pause" in change) {
      // Pausing what is already paused keeps the first mark: when it began
      // is what the missed-fire window and the banner both need.
      if (current && !current.resumedAt) mark = current;
      else {
        const keep = Date.parse(at) - PAUSE_HISTORY_MS;
        const earlier = [
          ...(current?.earlier ?? []),
          ...(current?.resumedAt ? [{ from: current.at, to: current.resumedAt }] : []),
        ].filter((w) => Date.parse(w.to) >= keep);
        mark = { at: change.pause.since ?? at, by: change.pause.by, ...(change.pause.reason ? { reason: change.pause.reason } : {}), ...(earlier.length ? { earlier } : {}) };
      }
    } else {
      mark = current && !current.resumedAt ? { ...current, resumedAt: at } : current;
    }
    if (workspace) {
      // fromEntries, not `[workspace] =`: an own property whatever the name.
      if (mark) paused.workspaces = Object.fromEntries([...Object.entries(paused.workspaces).filter(([k]) => k !== workspace), [workspace, mark]]);
    } else if (mark) paused.account = mark;
    return { ...prev, paused, updatedAt: at, updatedBy: "pause" in change ? change.pause.by : change.resume.by };
  };
  if (!databaseEnabled()) return operatorWrite(() => {
    const next = apply(readStateFile(tenant));
    writeFileWhole(stateFile(tenant), JSON.stringify(next, null, 2) + "\n");
    return next;
  });
  const store = async (t: Db) => {
    await t.insert(operatorAccounts).values({ tenant, state: {} }).onConflictDoNothing({ target: operatorAccounts.tenant });
    const [row] = await t.select({ state: operatorAccounts.state }).from(operatorAccounts).where(eq(operatorAccounts.tenant, tenant)).for("update");
    const stored = JSON.parse(JSON.stringify(apply((row?.state as AdminState) ?? {}))) as AdminState;
    await t.update(operatorAccounts).set({ state: stored, updatedAt: new Date(at) }).where(eq(operatorAccounts.tenant, tenant));
    // A pause or a resume holds or frees the account's gateway keys and run
    // leases: every pod learns it on commit, not at its next poll (FOL-237).
    await announceSettings(t, "grants");
    return stored;
  };
  if (on) return store(on);
  const stored = await tx(store);
  // Resumed: shared-agent turns refused while paused wait with no run to start them; try them now (Codex r3).
  if ("resume" in change) {
    const { kickWaitingShared } = await import("./shared-agent.ts");
    await kickWaitingShared({ tenant });
  }
  return stored;
}

/** What holds runs in this workspace now — the account's pause first, as
 *  the wider one — or null. */
export function pauseOf(state: AdminState, workspace: string | null): (PauseMark & { scope: "account" | "workspace" }) | null {
  const a = state.paused?.account;
  if (a && !a.resumedAt) return { ...a, scope: "account" };
  const w = workspace ? workspacePause(state, workspace) : undefined;
  if (w && !w.resumedAt) return { ...w, scope: "workspace" };
  return null;
}

/** Every pause window, past or present, that covers this workspace — for
 *  the missed-fire check, which must not call a paused hour "missed". */
export function pauseWindows(state: AdminState, workspace: string): { from: number; to: number | null }[] {
  return [state.paused?.account, workspacePause(state, workspace)]
    .filter((m): m is PauseMark => !!m)
    .flatMap((m) => [
      ...(m.earlier ?? []).map((w) => ({ from: Date.parse(w.from), to: Date.parse(w.to) })),
      { from: Date.parse(m.at), to: m.resumedAt ? Date.parse(m.resumedAt) : null },
    ]);
}

/** Thrown where a run would start in a paused account or workspace. 423,
 *  like a suspension, and the message says who paused it and how to undo. */
export class RunsPaused extends Error {
  status = 423;
  constructor(workspace: string, mark: PauseMark & { scope: "account" | "workspace" }) {
    super(
      `${mark.scope === "account" ? "this organization" : `project ${workspace}`} is paused — no new runs (by ${mark.by} at ${mark.at.slice(0, 16).replace("T", " ")}Z${mark.reason ? `: ${mark.reason}` : ""}). Resume it in Settings or \`foldrun ${mark.scope === "account" ? "organization resume" : `project resume --to ${workspace}`}\`.`,
    );
  }
}

export async function assertNotPaused(tenant: string, workspace: string): Promise<void> {
  const mark = pauseOf(await adminState(tenant), workspace);
  if (mark) throw new RunsPaused(workspace, mark);
}

/** For actions that change something OTHER than the state — a ledger
 *  adjustment, a member removed — and still belong on the record. */
export async function appendAudit(entry: AuditEntry, deduplicate = false): Promise<void> {
  if (!databaseEnabled()) return operatorWrite(() => {
    const file = auditFile();
    if (!fs.existsSync(path.dirname(file))) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      ownedLike(path.dirname(file), dataRoot());
    }
    if (deduplicate) {
      const line = JSON.stringify(entry);
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8").split("\n").includes(line)) return;
      const offset = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
      writeFileWhole(operatorIntent(), JSON.stringify({ entry, offset }));
      recoverOperator();
      return;
    }
    const fresh = !fs.existsSync(file);
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", { flush: true });
    if (fresh) ownedLike(file, dataRoot());
  });
  await ormRequired().insert(auditLog).values({
    tenant: entry.tenant,
    actor: entry.by,
    action: auditAction(entry.action),
    subject: null,
    detail: entry.detail ?? {},
    ...(entry.t ? { at: new Date(entry.t) } : {}),
  });
}

/** The files into rows, once: each account's state (a row already there is
 *  kept — it is newer) and every audit line. The directory is then renamed
 *  so the import cannot run twice. */
export async function importOperatorFiles(): Promise<{ accounts: number; audit: number }> {
  const out = { accounts: 0, audit: 0 };
  if (!databaseEnabled() || !fs.existsSync(adminDir())) return out;
  await operatorWrite(() => {});
  const accounts = path.join(adminDir(), "accounts");
  if (fs.existsSync(accounts)) {
    for (const name of fs.readdirSync(accounts)) {
      if (!name.endsWith(".json")) continue;
      const tenant = name.slice(0, -5);
      if (!SAFE.test(tenant)) continue;
      const state = readStateFile(tenant);
      const got = await ormRequired()
        .insert(operatorAccounts)
        .values({ tenant, state, updatedAt: state.updatedAt ? new Date(state.updatedAt) : new Date() })
        .onConflictDoNothing()
        .returning({ tenant: operatorAccounts.tenant });
      out.accounts += got.length;
    }
  }
  if (fs.existsSync(auditFile())) {
    for (const line of fs.readFileSync(auditFile(), "utf8").split("\n").filter(Boolean)) {
      try {
        await appendAudit(JSON.parse(line) as AuditEntry);
        out.audit++;
      } catch {
        // a torn line is skipped, as it was on read
      }
    }
  }
  fs.renameSync(adminDir(), `${adminDir()}.imported-${new Date().toISOString().slice(0, 10)}`);
  return out;
}

/** The operator's state about a deleted account goes; its audit stays. */
export async function deleteAdminState(tenant: string): Promise<boolean> {
  // Once it is gone, its admission door leaves this pod's snapshot at once;
  // other pods re-read on the notice (or their next poll).
  if (!databaseEnabled()) return operatorWrite(() => {
    // Its file too (FOL-574): a new account given its name must not inherit its plan or model-key lever.
    const file = stateFile(tenant);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    forgetAccountDoor(tenant);
    return true;
  });
  return tx(async (t) => {
    const gone = (await t.delete(operatorAccounts).where(eq(operatorAccounts.tenant, tenant)).returning({ tenant: operatorAccounts.tenant })).length === 1;
    if (gone) await announceSettings(t, "grants");
    return gone;
  }).then((gone) => {
    if (gone) forgetAccountDoor(tenant);
    return gone;
  });
}

/** Thrown where a run would start. 423 Locked: the account exists and
 *  the caller is who they say they are; the account is simply not allowed
 *  to do this right now, and the message says why. */
export class AccountSuspended extends Error {
  status = 423;
  constructor(tenant: string, reason: string) {
    super(`organization ${tenant} is suspended: ${reason}`);
  }
}

/** What holds this account's gateway keys and run leases right now (FOL-237):
 *  its suspension, its own pause, or the workspace's. From the snapshot every
 *  pod keeps of the operator records (settings.ts, refreshed on a notice) —
 *  no statement per call; an install without a database reads its state file. */
export async function accountHalt(tenant: string, workspace?: string): Promise<{ kind: "suspended" | "paused"; message: string } | null> {
  if (databaseEnabled()) return haltedAccount(tenant, workspace);
  const state = await adminState(tenant);
  if (state.suspended) return { kind: "suspended", message: `organization ${tenant} is suspended: ${state.suspended.reason}` };
  const mark = pauseOf(state, workspace ?? null);
  return mark ? { kind: "paused", message: `${mark.scope === "account" ? `organization ${tenant}` : `project ${workspace}`} is paused by ${mark.by}${mark.reason ? `: ${mark.reason}` : ""}` } : null;
}

export async function assertAccountActive(tenant: string): Promise<void> {
  await assertOrganizationWritable(tenant);
  const s = (await adminState(tenant)).suspended;
  if (s) throw new AccountSuspended(tenant, s.reason);
}
