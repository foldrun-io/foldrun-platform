// Account names retired by a delete, without a database (FOL-574).
//
// Without a database an account is its name: its folder, its rows in the install's files, the links and
// codes that name it. A request authorized for an account before it was deleted (a share, an OAuth
// connection waiting on its provider, a key minted by a key) can still land after the delete, and if the
// name had been given to a new account meanwhile it would land in that one (Codex, FOL-574). So a delete
// retires the name, before it destroys anything, and the name is never given to an account again on this
// install: sign-up and every way an account is made refuse it. A finished delete does not prove that every
// request authorized before it has drained, so the name is not offered back (Codex).
//
// With a database, names are reused: its rows are removed in one transaction under the people lock, and
// nothing here applies. What billing keeps on purpose (the ledger, the wallet) stays under the name, so one
// that has any of it is not given out: its next owner would read it (billing().nameKeepsRecords).

import fs from "node:fs";
import path from "node:path";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled } from "./db.ts";
import { ownedLike, withDataLock } from "./data-lock.ts";

const dir = () => path.join(dataRoot(), ".retired-accounts");

/** Retire `tenant`'s name (file mode). Idempotent: a retried delete finds it already retired. */
export function retireAccountName(tenant: string, by: string): void {
  if (!fs.existsSync(dir())) {
    // Readable by the server whoever runs the delete (root's umask may be 077; Codex): its owner's, 0755.
    fs.mkdirSync(dir(), { recursive: true, mode: 0o755 });
    fs.chmodSync(dir(), 0o755);
    ownedLike(dir(), dataRoot());
  }
  const file = path.join(dir(), tenant);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify({ tenant, by, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    ownedLike(file, dataRoot());
  }
}

/** Was this name retired by a delete? Always false with a database. */
export function accountNameRetired(tenant: string): boolean {
  if (databaseEnabled()) return false;
  try {
    fs.statSync(path.join(dir(), tenant));
    return true;
  } catch (err) {
    // Only "not there" means free: a folder this process cannot read must not make a retired name usable (Codex).
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Folders the install keeps at the data root beside the accounts' (admin.ts, the file queue, audit,
 *  status): never an account's name, in either mode, and never deleted as one. */
export const INSTALL_DIRS: ReadonlySet<string> = new Set(["operator", "queue", "audit", "status"]);
export const installDirError = (tenant: string) =>
  Object.assign(new Error(`"${tenant}" is a folder the install keeps for itself, not an organization name`), { status: 409 });

export const retiredNameError = (tenant: string) =>
  Object.assign(new Error(`the organization name "${tenant}" belonged to an organization deleted on this install and is not given again`), { status: 409 });

/**
 * Without a database, run `write` under the people-files lock and only while the account is there and its
 * name not retired; else a 404 and nothing is written. For a write authorized before a delete that may land
 * after it (an OAuth exchange, a sign-in code, a connection): it never puts the account's records back.
 * With a database, `write` runs as before.
 */
export async function whileAccountLive<T>(tenant: string, write: () => T | Promise<T>): Promise<T> {
  if (databaseEnabled()) return write();
  return withDataLock(async () => {
    // Retired under this lock before a delete removes anything, so retirement alone is the test: an account
    // whose folder its first write makes (a setup key's) is not refused (Codex).
    if (accountNameRetired(tenant)) {
      throw Object.assign(new Error("this organization no longer exists — nothing was stored"), { status: 404 });
    }
    return write();
  });
}

/**
 * Has an account ever been deleted on this install (no database)? Then it was set up: its first-sign-up door
 * and setup key mint stay shut even once no person is left (FOL-574, Codex), or a stranger could take an
 * admin key for an account that is still there. A fresh install is a fresh data folder.
 */
export function anyAccountRetired(): boolean {
  if (databaseEnabled()) return false;
  try {
    return fs.readdirSync(dir()).length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}
