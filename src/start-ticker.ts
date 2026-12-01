// FOL-641: a sandbox that takes a minute to become ready (scheduling, a node added, the image pulled, the sandbox
// booted) said nothing for that minute; a person saw a hang. This says, in plain words, once every few seconds,
// that it is still starting and how long it has been.

export const START_TICK_MS = 10_000;

/** Emits an info line each `everyMs` until the returned stop is called. `now` and `setEvery` are injectable for tests. */
export function startTicker(
  emit: (kind: "info", text: string) => void,
  opts: { everyMs?: number; now?: () => number; setEvery?: (fn: () => void, ms: number) => { stop: () => void } } = {},
): () => void {
  const every = opts.everyMs ?? START_TICK_MS;
  const now = opts.now ?? Date.now;
  const t0 = now();
  const set =
    opts.setEvery ??
    ((fn, ms) => {
      const h = setInterval(fn, ms);
      h.unref?.();
      return { stop: () => clearInterval(h) };
    });
  const h = set(() => emit("info", `sandbox: still starting — scheduling, image and boot, ${Math.round((now() - t0) / 1000)}s so far`), every);
  return () => h.stop();
}
