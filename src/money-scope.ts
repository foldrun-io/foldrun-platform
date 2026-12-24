// Whether the request being answered comes from someone who may see the
// organization's money: a member or key of every project, or the key the
// setup makes for Claude Code (GatewayWho.seesBalance). A refusal for want of
// credits is made deep in the platform, far from who asked, and is kept on
// jobs, runs and tool results others read, so it carries figures only where
// the request itself said so. Said nowhere (a run, a schedule, a worker): no.

import { AsyncLocalStorage } from "node:async_hooks";
import { processState } from "../../foldrun-core/src/process-state.ts";

// One per process: the web's entry point and its routes are separate bundles.
const requests = processState("platform.money-scope", () => new AsyncLocalStorage<{ sees?: boolean }>());

/** Answer one request: noteMoneyScope says who asked once it is known. */
export const withMoneyScope = <T>(fn: () => T): T => requests.run({}, fn);
/** Said twice, the narrower caller counts. */
export function noteMoneyScope(sees: boolean): void {
  const r = requests.getStore();
  if (r) r.sees = sees && r.sees !== false;
}
export const seesMoney = (): boolean => requests.getStore()?.sees === true;
