import { databaseEnabled, withNamedLock } from "./db.ts";

// This process's queue per flow: the advisory lock serialises pods, but two
// requests in one pod would otherwise each open a connection to wait on it.
const local = new Map<string, Promise<unknown>>();

/** Run `fn` alone for `key`: a Postgres advisory lock across every pod when
 *  the install has a database, a queue in this process always. What A2A
 *  holds its claim and its open-task count under (server/a2a-service.ts). */
export function withAdmissionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return serialised(key, fn);
}

async function serialised<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = local.get(key) ?? Promise.resolve();
  const turn = prev.catch(() => undefined).then(() => (databaseEnabled() ? withNamedLock(key, fn, 15_000) : fn()));
  local.set(key, turn);
  try {
    return await turn;
  } finally {
    if (local.get(key) === turn) local.delete(key);
  }
}
