// "This project's shared agent changed" across every copy of the platform
// (FOL-690). Every write to a project's shared_agents / shared_turns rows
// (shared-agent.ts) announces it on SHARED_CHANNEL in the same transaction, so
// the notification is sent only when the write commits. The shared-agent
// stream (foldrun-web server/shared-live.ts) registers a wake function here
// instead of reading Postgres on a timer per viewer. One LISTEN per process
// (pg-listen.ts), fanned out here by project.
//
// The payload is md5(tenant/workspace): fixed length, so no name can push a
// notification past Postgres's payload limit and fail the write.
//
// While the listener is down (sharedNotifyLive() false), callers poll. Every
// watcher is woken when the listener comes up or goes down, as run-notify.ts.

import crypto from "node:crypto";
import { listen, listening } from "./pg-listen.ts";

export const SHARED_CHANNEL = "foldrun_shared";

export const sharedNotifyKey = (tenant: string, workspace: string) => crypto.createHash("md5").update(`${tenant}/${workspace}`).digest("hex");

const watchers = new Map<string, Set<() => void>>();
let started = false;

function wakeSet(set: Set<() => void> | undefined): void {
  if (!set) return;
  for (const fn of set) {
    try {
      fn();
    } catch {}
  }
}
const wakeEveryone = () => {
  for (const set of watchers.values()) wakeSet(set);
};

function start(): void {
  if (started) return;
  started = true;
  listen(SHARED_CHANNEL, (payload) => wakeSet(watchers.get(payload)), { up: wakeEveryone, down: wakeEveryone });
}

/** Call `wake` whenever this project's shared agent is written by any copy of the platform. Returns the function that stops watching. */
export function watchShared(tenant: string, workspace: string, wake: () => void): () => void {
  start();
  const k = sharedNotifyKey(tenant, workspace);
  let set = watchers.get(k);
  if (!set) watchers.set(k, (set = new Set()));
  set.add(wake);
  return () => {
    const s = watchers.get(k);
    if (!s) return;
    s.delete(wake);
    if (s.size === 0) watchers.delete(k);
  };
}

/** Are notifications arriving for shared agents? False: poll as if they did not exist. */
export function sharedNotifyLive(): boolean {
  return listening(SHARED_CHANNEL);
}
