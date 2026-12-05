// FOL-409: staging shares the runner pool with production. Its run, browser,
// search and browse pods name a PriorityClass below production's when one is
// configured; with none configured (production) they carry no class at all.
import "./gvisor-env.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { runnerPriority } from "../src/account-pod.ts";
import { runPodManifest } from "../src/run-k8s.ts";
import { browserPodManifest } from "../src/browser-k8s.ts";
import { searchPodManifest } from "../src/search-k8s.ts";
import { browsePodManifest } from "../src/browse-service.ts";

const TOKEN = "tok_abcdefghijklmnopqrstuvwxyz012345";
const builders: [string, () => { spec: { priorityClassName?: string; runtimeClassName?: string } }][] = [
  ["run pod", () => runPodManifest("x", "img") as never],
  ["browser pod", () => browserPodManifest("acme") as never],
  ["search pod", () => searchPodManifest("acme") as never],
  ["browse pod", () => browsePodManifest({ token: TOKEN, seg: "acme", runPod: "foldrun-run-abc", configMap: "cm" }) as never],
];

function withPriority(v: string | undefined, fn: () => void) {
  const prev = process.env.FOLDRUN_RUNNER_PRIORITY_CLASS;
  const prevImage = process.env.FOLDRUN_RUNNER_IMAGE;
  process.env.FOLDRUN_RUNNER_IMAGE ??= "runner:full";
  v === undefined ? delete process.env.FOLDRUN_RUNNER_PRIORITY_CLASS : (process.env.FOLDRUN_RUNNER_PRIORITY_CLASS = v);
  try {
    fn();
  } finally {
    prev === undefined ? delete process.env.FOLDRUN_RUNNER_PRIORITY_CLASS : (process.env.FOLDRUN_RUNNER_PRIORITY_CLASS = prev);
    prevImage === undefined ? delete process.env.FOLDRUN_RUNNER_IMAGE : (process.env.FOLDRUN_RUNNER_IMAGE = prevImage);
  }
}

test("unset, empty or blank: no pod names a PriorityClass, whichever kind", () => {
  for (const v of [undefined, "", "   "]) {
    withPriority(v, () => {
      for (const [name, build] of builders) {
        const spec = build().spec;
        assert.equal("priorityClassName" in spec, false, `${name} with ${JSON.stringify(v)}`);
        assert.equal(spec.runtimeClassName, "gvisor", `${name} keeps its RuntimeClass`);
      }
    });
  }
});

test("set: every kind asks for it by name, and keeps its RuntimeClass", () => {
  withPriority(" foldrun-staging-runs ", () => {
    for (const [name, build] of builders) {
      const spec = build().spec;
      assert.equal(spec.priorityClassName, "foldrun-staging-runs", name);
      assert.equal(spec.runtimeClassName, "gvisor", name);
    }
  });
  assert.deepEqual(runnerPriority({ FOLDRUN_RUNNER_PRIORITY_CLASS: "low" } as NodeJS.ProcessEnv), { priorityClassName: "low" });
  assert.deepEqual(runnerPriority({} as NodeJS.ProcessEnv), {});
});
