// 9 Dec 2026, the customer burst test on prod: run pods sat Pending up to
// 191 s ("all available instance types exceed limits for nodepool") and the
// step said nothing about it for the first 180 s, because the reason was only
// looked for once `kubectl wait --for=condition=Ready --timeout=180s` gave
// up. The pod is now watched from the moment it is created (one list, then a
// watch from its resourceVersion, never a poll), and the step says why it
// waits as soon as the cluster does.
//
//   node ../foldrun-core/scripts/ts-test.mjs tests/placement-watch.test.ts

import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import type { PlacementKind } from "../../foldrun-core/src/store.ts";
import "./gvisor-env.ts";

const POD = "uid-1";

/** A stub kubectl. Its watches write rows as the real one does, through a
 *  tab writer (tabs become spaces: seen on prod, Codex r4). `wait` blocks until the test writes `release` (or 4 s pass:
 *  the readiness window ending, shortened). The pod watch prints `podLines`
 *  then stays open; the events watch prints `eventLines` then stays open. */
function stub(o: { podLines: string[]; eventLines?: string[]; podExits?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-placement-"));
  fs.writeFileSync(path.join(dir, "pod"), o.podLines.map((l) => `${l}\n`).join(""));
  fs.writeFileSync(path.join(dir, "events"), (o.eventLines ?? []).map((l) => `${l}\n`).join(""));
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$*" >> "${dir}/calls"
case "$1" in
  create) exit 0 ;;
  apply) cat > /dev/null; echo "pod/x created" ;;
  delete) exit 0 ;;
  wait) i=0; while [ ! -f "${dir}/release" ] && [ $i -lt 80 ]; do sleep 0.05; i=$((i+1)); done
        [ -f "${dir}/release" ] || touch "${dir}/timedout"
        echo "error: timed out waiting for the condition" >&2; exit 1 ;;
  get) case "$*" in
    *events*--watch*) tr '\\t' ' ' < "${dir}/events"; exec sleep 30 ;;
    *--watch*) tr '\\t' ' ' < "${dir}/pod"; ${o.podExits ? "exit 0" : "exec sleep 30"} ;;
    *events*) echo '{"items":[]}' ;;
    *"pods -n"*) echo '{"items":[]}' ;;
    *) echo '{"metadata":{"uid":"${POD}"},"status":{"phase":"Running","conditions":[]}}' ;;
  esac ;;
esac
`, { mode: 0o755 });
  const prev = { k: process.env.FOLDRUN_KUBECTL, i: process.env.FOLDRUN_RUNNER_IMAGE };
  process.env.FOLDRUN_KUBECTL = fake;
  process.env.FOLDRUN_RUNNER_IMAGE = "img";
  return {
    dir,
    release: () => fs.writeFileSync(path.join(dir, "release"), ""),
    calls: () => (fs.existsSync(path.join(dir, "calls")) ? fs.readFileSync(path.join(dir, "calls"), "utf8") : ""),
    done: () => {
      for (const [k, v] of [["FOLDRUN_KUBECTL", prev.k], ["FOLDRUN_RUNNER_IMAGE", prev.i]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a fresh sandbox that cannot be placed says so at once, not when the 180 s readiness window ends", async () => {
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const s = stub({ podLines: [`${POD}|#|Pending|#|False/Unschedulable`] });
  const said: { kind: PlacementKind | null; whileWaiting: boolean }[] = [];
  let waitReturned = false;
  try {
    const out = await runStepInK8s({
      workspaceRoot: s.dir,
      libraryRoot: path.join(s.dir, "library"),
      input: { scripts: [] } as never,
      env: {},
      emit: () => {},
      room: {
        since: null,
        waiting: () => {},
        mayDefer: () => false,
        placing: (kind) => {
          // Said while the stub's readiness wait still blocks: it has neither been released nor timed out.
          said.push({ kind, whileWaiting: !waitReturned && !fs.existsSync(path.join(s.dir, "release")) && !fs.existsSync(path.join(s.dir, "timedout")) });
          s.release();
        },
      },
    }).catch((err: Error) => ({ status: "failed", reason: err.message }));
    waitReturned = true;
    assert.equal(out.status, "failed", "the stub pod never becomes Ready");
    assert.deepEqual(said[0], { kind: "placement", whileWaiting: true }, `said during the readiness wait, not after it: ${JSON.stringify(said)}`);
    assert.ok(!fs.existsSync(path.join(s.dir, "timedout")), "the readiness wait was ended by the word, not by its own timeout");
    assert.match(s.calls(), /get pod \S+ -n \S+ --watch/, "a watch, not a poll");
  } finally {
    s.done();
  }
});

test("watchPlacement: unschedulable is 'placement'; a node nominated refines it to 'machine', a pool at its limit to 'capacity'; placed clears it and stops", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [
      `${POD}|#|Nominated|#|2026-12-09T02:09:05Z|#||#||#||#|Pod should schedule on: nodeclaim/runners-abc`,
      `other-uid|#|FailedScheduling|#|2026-12-09T02:09:09Z|#||#||#||#|Failed to schedule pod, all available instance types exceed limits for nodepool: "runners"`,
    ],
  });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "foldrun-runs", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("machine"));
    assert.deepEqual(seen, ["placement", "machine"], "an event of an earlier pod of the same name is not this one's");
    w.stop();
  } finally {
    s.done();
  }
  const t = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [
      `${POD}|#|Nominated|#|2026-12-09T02:09:05Z|#||#||#||#|Pod should schedule on: nodeclaim/runners-abc`,
      `${POD}|#|FailedScheduling|#|2026-12-09T02:09:09Z|#||#||#||#|Failed to schedule pod, all available instance types exceed limits for nodepool: "runners"`,
    ],
  });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "foldrun-runs", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("capacity"));
    assert.equal(seen.at(-1), "capacity", "the newest of the cluster's words decides");
    w.stop();
  } finally {
    t.done();
  }
});

test("watchPlacement: a pod placed at once says nothing; one placed after waiting says null once, and its watches end", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({ podLines: [`${POD}|#|Pending|#|`, `${POD}|#|Pending|#|True/`] });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await w.settled;
    assert.deepEqual(seen, [], "placed without a wait: no word at all");
    assert.doesNotMatch(s.calls(), /events/, "the events watch starts only once it is unschedulable");
  } finally {
    s.done();
  }
  const t = stub({ podLines: [`${POD}|#|Pending|#|False/Unschedulable`, `${POD}|#|Pending|#|True/`] });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await w.settled;
    assert.deepEqual(seen, ["placement", null]);
  } finally {
    t.done();
  }
});

test("watchPlacement: a watch refused at once (no permission to watch events) is not started again and again", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({ podLines: [`${POD}|#|Pending|#|False/Unschedulable`] });
  // Events refused: replace the stub's events branch with a refusal.
  const fake = path.join(s.dir, "kubectl");
  fs.writeFileSync(fake, fs.readFileSync(fake, "utf8").replace(`*events*--watch*) tr '\\t' ' ' < "${s.dir}/events"; exec sleep 30 ;;`, `*events*--watch*) echo 'Error from server (Forbidden): events is forbidden' >&2; exit 1 ;;`));
  assert.match(fs.readFileSync(fake, "utf8"), /Forbidden/, "the stub now refuses the events watch");
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("placement"));
    await new Promise((r) => setTimeout(r, 1500));
    const tries = s.calls().split("\n").filter((l) => /events/.test(l) && /--watch/.test(l)).length;
    assert.equal(tries, 1, "asked once");
    assert.deepEqual(seen, ["placement"], "the pod's own word still stands");
    w.stop();
  } finally {
    s.done();
  }
});

test("watchPlacement: a repeated event is as new as its last sighting, not its first (Codex r1)", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  // The pool at its cap, first seen before the nomination and seen again after it (series.lastObservedTime).
  const s = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [
      `${POD}|#|Nominated|#|2026-12-09T02:09:05Z|#||#||#||#|Pod should schedule on: nodeclaim/runners-abc`,
      `${POD}|#|FailedScheduling|#||#|2026-12-09T02:09:01.000000Z|#|2026-12-09T02:09:30.000000Z|#||#|Failed to schedule pod, all available instance types exceed limits for nodepool: "runners"`,
    ],
  });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("machine"));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(seen.at(-1), "capacity", JSON.stringify(seen));
    w.stop();
  } finally {
    s.done();
  }
});

test("watchPlacement: a watch that fails at once for a reason asking again can cure is asked again (Codex r1)", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [`${POD}|#|Nominated|#|2026-12-09T02:09:05Z|#||#||#||#|Pod should schedule on: nodeclaim/runners-abc`],
  });
  const fake = path.join(s.dir, "kubectl");
  const flaky = `*events*--watch*) if [ ! -f "${s.dir}/once" ]; then touch "${s.dir}/once"; echo 'Unable to connect to the server: read: connection reset by peer' >&2; exit 1; fi; tr '\\t' ' ' < "${s.dir}/events"; exec sleep 30 ;;`;
  fs.writeFileSync(fake, fs.readFileSync(fake, "utf8").replace(`*events*--watch*) tr '\\t' ' ' < "${s.dir}/events"; exec sleep 30 ;;`, flaky));
  assert.match(fs.readFileSync(fake, "utf8"), /connection reset/, "the stub now fails the first events watch");
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("machine"));
    assert.deepEqual(seen, ["placement", "machine"]);
    w.stop();
  } finally {
    s.done();
  }
});

test("watchPlacement: a pod nominated onto a machine already running is not 'starting a machine' (Codex r2)", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [`${POD}|#|Nominated|#|2026-12-09T02:09:05Z|#||#||#||#|Pod should schedule on: node/ip-10-0-1-2.us-east-2.compute.internal`],
  });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.length > 0);
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(seen, ["placement"]);
    w.stop();
  } finally {
    s.done();
  }
});

test("watchPlacement: two of the cluster's words in one millisecond are ordered by their microseconds, whatever order they arrive in (Codex r2)", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [
      `${POD}|#|FailedScheduling|#||#|2026-12-09T02:09:05.000900Z|#||#||#|Failed to schedule pod, all available instance types exceed limits for nodepool: "runners"`,
      `${POD}|#|Nominated|#||#|2026-12-09T02:09:05.000100Z|#||#||#|Pod should schedule on: nodeclaim/runners-abc`,
    ],
  });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("capacity"));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(seen.at(-1), "capacity", JSON.stringify(seen));
    w.stop();
  } finally {
    s.done();
  }
});

test("watchPlacement: an event dated only by firstTimestamp is ordered by it (Codex r5)", async () => {
  const { watchPlacement } = await import("../src/placement-watch.ts");
  const s = stub({
    podLines: [`${POD}|#|Pending|#|False/Unschedulable`],
    eventLines: [
      `${POD}|#|Nominated|#|2026-12-09T02:09:05Z|#||#||#||#|Pod should schedule on: nodeclaim/runners-abc`,
      `${POD}|#|FailedScheduling|#||#||#||#|2026-12-09T02:09:09Z|#|Failed to schedule pod, all available instance types exceed limits for nodepool: "runners"`,
    ],
  });
  try {
    const seen: (PlacementKind | null)[] = [];
    const w = watchPlacement({ ns: "ns", name: "foldrun-run-x", on: (k) => seen.push(k) });
    await until(() => seen.includes("capacity"));
    assert.equal(seen.at(-1), "capacity");
    w.stop();
  } finally {
    s.done();
  }
});

async function until(ok: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
