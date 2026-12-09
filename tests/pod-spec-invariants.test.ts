// FOL-237 regression: every pod builder that runs or serves model-directed
// content keeps the same walls. One table, so a new builder or a dropped line
// fails here and not in review: gVisor named, no API token, no Service-link
// env of other tenants, no host access, no privilege, no secret volume or
// envFrom, and every container drops all capabilities.
import test from "node:test";
import assert from "node:assert/strict";
import { runPodManifest } from "../src/run-k8s.ts";
import { browserPodManifest } from "../src/browser-k8s.ts";
import { searchPodManifest } from "../src/search-k8s.ts";
import { browsePodManifest } from "../src/browse-service.ts";
import { codePodManifest } from "../src/code-pods.ts";
import { KINDS, toolPodManifest } from "../src/tool-pod.ts";

type Spec = {
  runtimeClassName?: string;
  automountServiceAccountToken?: boolean;
  enableServiceLinks?: boolean;
  hostNetwork?: boolean;
  hostPID?: boolean;
  hostIPC?: boolean;
  serviceAccountName?: string;
  volumes?: Record<string, unknown>[];
  containers: { name: string; env?: { name: string; valueFrom?: unknown }[]; envFrom?: unknown; securityContext?: Record<string, any>; resources?: { limits?: Record<string, string> } }[];
  initContainers?: Spec["containers"];
};

const TOKEN = "tok_abcdefghijklmnopqrstuvwxyz012345";
const ENV = { FOLDRUN_RUNNER_RUNTIME: "gvisor", FOLDRUN_RUNNER_IMAGE: "runner:full" } as NodeJS.ProcessEnv;
const SMALL = { vcpu: 1, memGiB: 1, diskGiB: 2 } as any;

const builders: [string, () => Spec][] = [
  ["run", () => runPodManifest("x", "img") as any],
  ["browser", () => browserPodManifest("acme") as any],
  ["search", () => searchPodManifest("acme") as any],
  ["browse", () => browsePodManifest({ token: TOKEN, seg: "acme", runPod: "foldrun-run-abc", configMap: "cm" }) as any],
  ["code", () => codePodManifest({ token: TOKEN, seg: "acme", job: "cj_x", size: SMALL, configMap: "cm", deadlineSec: 100, timeoutMaxS: 60 }) as any],
  ...KINDS.map((k): [string, () => Spec] => [`tool ${k.tool}`, () => toolPodManifest(k, "acme", ENV) as any]),
];

test("every sandbox pod builder: same walls", () => {
  const prev = { ...process.env };
  Object.assign(process.env, ENV);
  try {
    for (const [name, build] of builders) {
      const manifest = build() as unknown as { spec: Spec };
      const spec = manifest.spec ?? (manifest as unknown as Spec);
      assert.equal(spec.runtimeClassName, "gvisor", `${name}: gVisor`);
      assert.equal(spec.automountServiceAccountToken, false, `${name}: no API token`);
      assert.equal(spec.enableServiceLinks, false, `${name}: no other tenant's Service env`);
      assert.ok(!spec.hostNetwork && !spec.hostPID && !spec.hostIPC, `${name}: no host namespaces`);
      assert.equal(spec.serviceAccountName, undefined, `${name}: no service account`);
      for (const v of spec.volumes ?? []) {
        assert.ok(!("hostPath" in v), `${name}: no hostPath`);
        assert.ok(!("secret" in v), `${name}: no Secret volume`);
        assert.ok(!("projected" in v), `${name}: no projected volume`);
      }
      for (const c of [...(spec.initContainers ?? []), ...spec.containers]) {
        assert.equal(c.envFrom, undefined, `${name}/${c.name}: no envFrom`);
        for (const e of c.env ?? []) assert.ok(!(e.valueFrom as any)?.secretKeyRef, `${name}/${c.name}: ${e.name} not from a Secret`);
        assert.notEqual(c.securityContext?.privileged, true, `${name}/${c.name}: not privileged`);
        assert.equal(c.securityContext?.allowPrivilegeEscalation, false, `${name}/${c.name}: no privilege escalation`);
        assert.deepEqual(c.securityContext?.capabilities?.drop, ["ALL"], `${name}/${c.name}: drops all capabilities`);
      }
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  }
});

test("tool pods fail closed without a RuntimeClass, as the others do", () => {
  for (const k of KINDS) {
    assert.throws(() => toolPodManifest(k, "acme", {} as NodeJS.ProcessEnv), /FOLDRUN_RUNNER_RUNTIME is not set/, k.tool);
  }
});
