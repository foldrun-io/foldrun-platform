// FOL-237: a pod that runs model-directed code is never built without the
// gVisor RuntimeClass. Unset, it used to be plain runc on the node's kernel.
import test from "node:test";
import assert from "node:assert/strict";
import { runnerRuntime } from "../src/account-pod.ts";
import { runPodManifest } from "../src/run-k8s.ts";
import { browserPodManifest } from "../src/browser-k8s.ts";
import { searchPodManifest } from "../src/search-k8s.ts";
import { browsePodManifest } from "../src/browse-service.ts";

const TOKEN = "tok_abcdefghijklmnopqrstuvwxyz012345";
const builders: [string, () => unknown][] = [
  ["run pod", () => runPodManifest("x", "img")],
  ["browser pod", () => browserPodManifest("acme")],
  ["search pod", () => searchPodManifest("acme")],
  ["browse pod", () => browsePodManifest({ token: TOKEN, seg: "acme", runPod: "foldrun-run-abc", configMap: "cm" })],
];

function withRuntime(v: string | undefined, fn: () => void) {
  const prev = process.env.FOLDRUN_RUNNER_RUNTIME;
  const prevImage = process.env.FOLDRUN_RUNNER_IMAGE;
  process.env.FOLDRUN_RUNNER_IMAGE ??= "runner:full";
  v === undefined ? delete process.env.FOLDRUN_RUNNER_RUNTIME : (process.env.FOLDRUN_RUNNER_RUNTIME = v);
  try {
    fn();
  } finally {
    prev === undefined ? delete process.env.FOLDRUN_RUNNER_RUNTIME : (process.env.FOLDRUN_RUNNER_RUNTIME = prev);
    prevImage === undefined ? delete process.env.FOLDRUN_RUNNER_IMAGE : (process.env.FOLDRUN_RUNNER_IMAGE = prevImage);
  }
}

test("no RuntimeClass: no pod is built, whichever kind", () => {
  for (const v of [undefined, "", "   "]) {
    withRuntime(v, () => {
      for (const [name, build] of builders) assert.throws(build, /FOLDRUN_RUNNER_RUNTIME is not set/, `${name} with ${JSON.stringify(v)}`);
    });
  }
});

test("with one, every kind asks for it by name", () => {
  withRuntime("gvisor", () => {
    for (const [name, build] of builders) assert.equal((build() as { spec: { runtimeClassName?: string } }).spec.runtimeClassName, "gvisor", name);
  });
  assert.equal(runnerRuntime({ FOLDRUN_RUNNER_RUNTIME: " runsc " } as NodeJS.ProcessEnv), "runsc");
});
