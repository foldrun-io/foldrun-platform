// The k8s executor's pure parts: the pod it would create, and the env file
// the shim will source. The cluster-shaped rest lives in tests/k8s-e2e.test.ts.
//
//   node --test tests/run-k8s.test.ts

import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { runPodManifest, accountCachePvcManifest, envFileShell, accountServiceEnv, runnerImageFor, grantsBrowsing, stagedScriptSource, policyFloorMs, gateGoOnSearch, SEARCH_UNAVAILABLE, runStepInK8s, billedTotalMs, cpuMillis, cappedCpuRequest, takeoverEligible } from "../src/run-k8s.ts";
import { accountSegment, policyManifests } from "../src/account-pod.ts";
import { SEARCH, searchPodManifest } from "../src/search-k8s.ts";
import { k8sMemory } from "../../foldrun-core/src/run-container.ts";
import "./gvisor-env.ts";

test("the pod carries the same hardening as the docker flags", () => {
  const pod = runPodManifest("foldrun-run-x", "foldrun-runner:abc") as {
    metadata: { labels: Record<string, string>; namespace: string };
    spec: {
      restartPolicy: string;
      enableServiceLinks?: boolean;
      runtimeClassName?: string;
      containers: {
        securityContext: {
          runAsUser: number;
          allowPrivilegeEscalation: boolean;
          capabilities: { drop: string[]; add: string[] };
        };
      }[];
    };
  };
  assert.equal(pod.spec.restartPolicy, "Never");
  assert.equal(pod.spec.enableServiceLinks, false, "no other tenant's Service env vars in a sandbox");
  assert.equal(pod.metadata.labels.app, "foldrun-run", "the NetworkPolicy selector");
  const sc = pod.spec.containers[0].securityContext;
  assert.deepEqual(sc.capabilities.drop, ["ALL"]);
  // DAC_OVERRIDE and FOWNER are the extras over the docker flags — kubectl cp execs
  // tar inside the pod, where capless root cannot write agent-owned trees.
  assert.deepEqual(sc.capabilities.add, ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"]);
  assert.equal(sc.allowPrivilegeEscalation, false);
});

test("a RuntimeClass rides in from the same env var docker uses", () => {
  const previous = process.env.FOLDRUN_RUNNER_RUNTIME;
  process.env.FOLDRUN_RUNNER_RUNTIME = "gvisor";
  try {
    const pod = runPodManifest("x", "img") as { spec: { runtimeClassName?: string } };
    assert.equal(pod.spec.runtimeClassName, "gvisor");
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_RUNNER_RUNTIME;
    else process.env.FOLDRUN_RUNNER_RUNTIME = previous;
  }
});

test("the env file survives shell metacharacters — quoting is load-bearing", () => {
  const file = envFileShell({
    PLAIN: "value",
    SPACED: "two words",
    QUOTED: "it's got 'quotes' and $HOME and `backticks`",
    "bad-name": "dropped, not exported",
  });
  assert.match(file, /^export PLAIN='value'$/m);
  assert.match(file, /^export SPACED='two words'$/m);
  assert.ok(!file.includes("bad-name"));
  // The single-quote escape: 'it'\''s ...' — the dangerous characters stay
  // inert inside single quotes, and embedded quotes hop out and back in.
  assert.ok(file.includes(`'it'\\''s got '\\''quotes'\\'' and $HOME and \`backticks\`'`));
});

test("a pod is capped at the cores and memory its class is billed for", () => {
  process.env.FOLDRUN_RUNNER_MEMORY = "6Gi";
  process.env.FOLDRUN_RUNNER_CPUS = "3";
  try {
    type Manifest = {
      spec: {
        containers: {
          resources: { requests?: { cpu?: string; memory?: string; "ephemeral-storage"?: string }; limits: { memory: string; cpu?: string; "ephemeral-storage"?: string } }[];
        }[];
      };
    };
    const res = (m: Manifest) => m.spec.containers[0].resources;

    const large = runPodManifest("p1", "img", "run-x") as Manifest;
    // The CPU limit is the class's billed cores: a step never runs on more
    // than it pays for, and never takes the whole node. Memory and disk are
    // hard ceilings too.
    assert.deepEqual(res(large).limits, { cpu: "3", memory: "6Gi", "ephemeral-storage": "8Gi" });
    // The request scales with the class: each pod's share when the node is busy.
    assert.equal(res(large).requests?.cpu, "250m");
    assert.equal(res(large).requests?.["ephemeral-storage"], "512Mi");
    // No memory request: Kubernetes reserves the whole limit, which is what
    // the room gate (pod-room.ts) counts.
    assert.equal(res(large).requests?.memory, undefined);

    const small = runPodManifest("p2", "img", "run-x", "small") as Manifest;
    assert.deepEqual(res(small).limits, { cpu: "1", memory: "1Gi", "ephemeral-storage": "2Gi" });
    assert.equal(res(small).requests?.cpu, "100m", "small packs exactly as before limits");

    const heavy = runPodManifest("p3", "img", "run-x", "heavy") as Manifest;
    assert.deepEqual(res(heavy).limits, { cpu: "4", memory: "8Gi", "ephemeral-storage": "20Gi" });
    assert.equal(res(heavy).requests?.cpu, "500m");

    // A pod carries a k8s-native deadline only when the step set a
    // `timeout:` — the platform has no default of its own, so a step that
    // names no limit runs until it finishes. Orphans (platform restarted
    // mid-run, shim spinning on a `go` that never comes) are reaped by boot
    // recovery killing the run's pods, not by a clock nobody chose.
    type WithDeadline = { spec: { activeDeadlineSeconds?: number } };
    assert.equal((large as unknown as WithDeadline).spec.activeDeadlineSeconds, undefined, "no timeout, no deadline");
    const custom = runPodManifest("p4", "img", "run-x", "large", 900) as unknown as WithDeadline;
    assert.equal(custom.spec.activeDeadlineSeconds, 900);
  } finally {
    delete process.env.FOLDRUN_RUNNER_MEMORY;
    delete process.env.FOLDRUN_RUNNER_CPUS;
  }
});

test("a CPU request is never above its limit, however an install tunes them", () => {
  assert.equal(cpuMillis("250m"), 250);
  assert.equal(cpuMillis("2"), 2000);
  assert.equal(cpuMillis("0.5"), 500);
  assert.ok(Number.isNaN(cpuMillis("fast")));
  assert.equal(cappedCpuRequest("250m", "3"), "250m");
  assert.equal(cappedCpuRequest("250m", "100m"), "100m", "a limit tuned below the request wins");
  assert.equal(cappedCpuRequest("junk", "1"), "junk", "an unreadable value is the cluster's to refuse");
  process.env.FOLDRUN_RUNNER_CPUS_SMALL = "0.05";
  try {
    const pod = runPodManifest("p", "img", "run-x", "small") as { spec: { containers: { resources: { requests: { cpu: string }; limits: { cpu: string } } }[] } };
    assert.equal(pod.spec.containers[0].resources.limits.cpu, "0.05");
    assert.equal(pod.spec.containers[0].resources.requests.cpu, "0.05");
  } finally {
    delete process.env.FOLDRUN_RUNNER_CPUS_SMALL;
  }
});

test("a job's server has the cores it was sold, where the install names the node label", () => {
  type Pod = { spec: { affinity?: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: { matchExpressions: { key: string; operator: string; values: string[] }[] }[] } } }; containers: { resources: { requests: { cpu: string } } }[] } };
  const pod = (cpus: string, size?: "small") => runPodManifest("p", "img", "run-x", size, undefined, undefined, false, false, { cpus, memory: "4Gi" }) as Pod;
  const need = (p: Pod) => p.spec.affinity?.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0];
  const cpu = (p: Pod) => p.spec.containers[0].resources.requests.cpu;
  assert.equal(need(pod("8")), undefined, "unset: nothing changes for a self-hosted cluster");
  assert.equal(cpu(pod("8")), "250m");
  process.env.FOLDRUN_RUNNER_NODE_CPU_LABEL = "karpenter.k8s.aws/instance-cpu";
  process.env.FOLDRUN_RUNNER_CPU_RESERVE = "0.5";
  try {
    assert.deepEqual(need(pod("8")), { key: "karpenter.k8s.aws/instance-cpu", operator: "Gt", values: ["7"] });
    assert.deepEqual(need(pod("2.5"))?.values, ["2"], "a fraction needs the next whole core");
    assert.equal(need(pod("2")), undefined, "every server has 2");
    assert.deepEqual(need(pod("32"))?.values, ["15"], "past the biggest server: the biggest, not never");
    assert.equal(cpu(pod("32")), "15000m", "and it reserves what that server can give");
    assert.equal(cpu(pod("8")), "4000m");
    assert.equal(cpu(pod("2")), "1000m");
    assert.equal(cpu(pod("0.25", "small")), "125m");
    for (const bad of ["0", "1.5", "half"]) {
      process.env.FOLDRUN_RUNNER_CPU_RESERVE = bad;
      assert.equal(cpu(pod("8")), "250m", bad);
    }
  } finally {
    delete process.env.FOLDRUN_RUNNER_NODE_CPU_LABEL;
    delete process.env.FOLDRUN_RUNNER_CPU_RESERVE;
  }
});

test("an agent's compute: reaches the pod: its cores, its memory, its disk", () => {
  type Res = { requests: { cpu: string; "ephemeral-storage": string }; limits: { cpu: string; memory: string; "ephemeral-storage": string } };
  const res = (m: unknown) => (m as { spec: { containers: { resources: Res }[] } }).spec.containers[0].resources;
  const pod = runPodManifest("p", "img", "run-x", "large", undefined, undefined, false, false, { cpus: "1", memory: "3072Mi", disk: "12Gi" });
  assert.deepEqual(res(pod).limits, { cpu: "1", memory: "3072Mi", "ephemeral-storage": "12Gi" });
  assert.equal(res(pod).requests.cpu, "250m", "the request is the class's, under the agent's cores");
  assert.equal(res(pod).requests["ephemeral-storage"], "512Mi");
  // Heavy's 500m request against half a core is not above it, so it stands;
  // a quarter-core install limit would pull it down (cappedCpuRequest).
  const half = runPodManifest("p", "img", "run-x", "heavy", undefined, undefined, false, false, { cpus: "0.5", memory: "8Gi", disk: null });
  assert.equal(res(half).limits.cpu, "0.5");
  assert.equal(res(half).requests.cpu, "500m");
  assert.equal(res(half).limits["ephemeral-storage"], "20Gi", "no disk override: the class's");
  const tight = runPodManifest("p", "img", "run-x", "heavy", undefined, undefined, false, false, { cpus: "0.25", memory: "256Mi", disk: "512Mi" });
  assert.equal(res(tight).requests.cpu, "0.25");
  assert.equal(res(tight).requests["ephemeral-storage"], "512Mi");
  assert.equal(res(tight).limits["ephemeral-storage"], "512Mi");
});

// ---------- the dependency cache ----------
//
// The volume that turns the runner's runtime cache from "rebuilt every step"
// into "built once per account". Two properties matter more than the mount
// itself: it is absent unless configured (a claim name pointing at nothing
// leaves every run pod Pending, which is worse than a slow one), and the
// subPath that separates tenants can never be talked into leaving its parent.

function withCachePvc<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env.FOLDRUN_RUNTIME_CACHE_PVC;
  if (value === undefined) delete process.env.FOLDRUN_RUNTIME_CACHE_PVC;
  else process.env.FOLDRUN_RUNTIME_CACHE_PVC = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_RUNTIME_CACHE_PVC;
    else process.env.FOLDRUN_RUNTIME_CACHE_PVC = previous;
  }
}

type Pod = {
  spec: {
    volumes?: { name: string; persistentVolumeClaim: { claimName: string } }[];
    containers: {
      volumeMounts?: { name: string; mountPath: string; subPath: string }[];
    }[];
  };
};

test("no claim configured, no volume — the pod is exactly what it was before", () => {
  withCachePvc(undefined, () => {
    const pod = runPodManifest("x", "img", "run1", "small", 600, "acct-1") as Pod;
    assert.equal(pod.spec.volumes, undefined);
    assert.equal(pod.spec.containers[0].volumeMounts, undefined);
  });
});

test("with a claim, the tenant's cache mounts by subPath", () => {
  withCachePvc("foldrun-runtimes", () => {
    const pod = runPodManifest("x", "img", "run1", "small", 600, "acct-1") as Pod;
    assert.deepEqual(pod.spec.volumes, [
      { name: "runtime-cache", persistentVolumeClaim: { claimName: "foldrun-runtimes" } },
    ]);
    const mount = pod.spec.containers[0].volumeMounts?.[0];
    assert.equal(mount?.subPath, "acct-1", "one sub-directory per account, not a shared root");
    // The path is load-bearing, not cosmetic: a venv writes its own absolute
    // path into every shebang, so a cache mounted anywhere else is a cache of
    // broken interpreters. It must equal what the driver's FOLDRUN_DATA and
    // the in-container tenant name produce.
    assert.equal(mount?.mountPath, "/home/agent/.foldrun/runner/.runtimes");
  });
});

test("a tenant name that is not one safe segment gets no volume at all", () => {
  withCachePvc("foldrun-runtimes", () => {
    for (const bad of ["../other", "a/b", "..", ".", "", "  "]) {
      const pod = runPodManifest("x", "img", "run1", "small", 600, bad) as Pod;
      assert.equal(pod.spec.volumes, undefined, `${JSON.stringify(bad)} must not mount`);
    }
  });
});

test("no tenant (an embedder with no tenancy) simply gets no cache", () => {
  withCachePvc("foldrun-runtimes", () => {
    const pod = runPodManifest("x", "img") as Pod;
    assert.equal(pod.spec.volumes, undefined);
  });
});

// Per-account claims (prod on EFS): an access point per account, so the
// filesystem itself — not only the kubelet's subPath — keeps accounts apart.
function withAccountClass<T>(value: string | undefined, fn: () => T): T {
  const previous = process.env.FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS;
  if (value === undefined) delete process.env.FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS;
  else process.env.FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS;
    else process.env.FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS = previous;
  }
}

test("per-account claims: the account's own claim mounts whole, the shared layer stays read-only", () => {
  withCachePvc("foldrun-runtimes", () =>
    withAccountClass("efs-account", () => {
      const pod = runPodManifest("x", "img", "run1", "small", 600, "acct-1") as Pod;
      assert.deepEqual(pod.spec.volumes, [
        { name: "runtime-cache", persistentVolumeClaim: { claimName: "foldrun-runtimes" } },
        { name: "runtime-cache-own", persistentVolumeClaim: { claimName: "rtc-acct-1" } },
      ]);
      const mounts = pod.spec.containers[0].volumeMounts ?? [];
      const own = mounts.find((m) => m.mountPath === "/home/agent/.foldrun/runner/.runtimes");
      assert.equal(own?.name, "runtime-cache-own");
      assert.equal(own?.subPath, undefined, "the claim IS the account's root; no subPath to escape");
      // Nothing of the shared claim is writable, and nothing but _shared is mounted from it.
      for (const m of mounts.filter((m) => m.name === "runtime-cache")) {
        assert.equal(m.subPath, "_shared");
        assert.equal((m as { readOnly?: boolean }).readOnly, true);
      }
    }),
  );
});

test("per-account claims: two accounts whose names fold alike still get different claims", () => {
  const a = accountCachePvcManifest("a.b", "efs-account") as { metadata: { name: string } };
  const b = accountCachePvcManifest("a_b", "efs-account") as { metadata: { name: string } };
  assert.notEqual(a.metadata.name, b.metadata.name);
  assert.match(a.metadata.name, /^rtc-[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
  assert.ok(a.metadata.name.length <= 63);
});

test("per-account claims: a tenant with no safe segment gets no volume, not someone else's", () => {
  withCachePvc("foldrun-runtimes", () =>
    withAccountClass("efs-account", () => {
      for (const bad of ["../other", "a/b", "", "  "]) {
        const pod = runPodManifest("x", "img", "run1", "small", 600, bad) as Pod;
        assert.equal(pod.spec.volumes, undefined, `${JSON.stringify(bad)} must not mount`);
      }
      assert.equal(accountCachePvcManifest("../other", "efs-account"), null);
    }),
  );
});

test("a Docker memory figure becomes one Kubernetes accepts", () => {
  // sizeLimits speaks Docker — `--memory 2g` — and its default is exactly
  // that. Kubernetes rejects the lowercase form with a message naming neither
  // the field nor the value, so every default-size step failed to create a pod
  // on any install that had not overridden FOLDRUN_RUNNER_MEMORY. These
  // manifests do, which is why it broke only for self-hosters.
  assert.equal(k8sMemory("2g"), "2Gi", "the default size, and the bug");
  assert.equal(k8sMemory("512m"), "512Mi", "docker's m is mebibytes, not millibytes");
  // `k` is a legal Kubernetes decimal suffix and Docker's kibibytes; case
  // decides, and everything here comes from sizeLimits, which speaks Docker.
  assert.equal(k8sMemory("1024k"), "1024Ki");
  assert.equal(k8sMemory("2t"), "2Ti");
  assert.equal(k8sMemory("2048b"), "2048");
  // Already a quantity: untouched, including what production actually sets.
  for (const q of ["6Gi", "8Gi", "1Gi", "500M", "2G", "1024"]) assert.equal(k8sMemory(q), q);
  // Anything else is handed over so the cluster's own error is the one read.
  assert.equal(k8sMemory("lots"), "lots");
});

test("a running pod whose run is over is deleted; live, unknown and young pods stay", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { reapOrphanRunPods } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-reap-"));
  const log = path.join(dir, "calls");
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const young = new Date().toISOString();
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$@" >> "${log}"
case "$1" in get) printf 'pod-stopped run-stopped ${old}\\npod-live run-live ${old}\\npod-unknown run-gone ${old}\\npod-young run-stopped2 ${young}\\n' ;; esac
`, { mode: 0o755 });
  const env = { FOLDRUN_KUBECTL: process.env.FOLDRUN_KUBECTL, FOLDRUN_RUN_ISOLATION: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_KUBECTL = fake;
  process.env.FOLDRUN_RUN_ISOLATION = "k8s";
  try {
    const states: Record<string, "live" | "over"> = { "run-stopped": "over", "run-live": "live", "run-stopped2": "over" };
    const reaped = await reapOrphanRunPods((id) => states[id] ?? "unknown");
    assert.deepEqual(reaped, ["pod/pod-stopped"]);
    const calls = fs.readFileSync(log, "utf8");
    assert.match(calls, /delete pod\/pod-stopped -n \S+ --wait=false/);
    assert.doesNotMatch(calls, /pod-live|pod-unknown|pod-young/);
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a test run's pod carries the label the deny-world policy selects on, a live one does not", () => {
  const live = runPodManifest("x", "img", "run-1", undefined, undefined, "acct") as { metadata: { labels: Record<string, string> } };
  const tst = runPodManifest("x", "img", "run-1", undefined, undefined, "acct", true) as { metadata: { labels: Record<string, string> } };
  assert.equal(live.metadata.labels["foldrun.io/test"], undefined);
  assert.equal(tst.metadata.labels["foldrun.io/test"], "true");
});

// ----------------------------------------------------- the account's service pods
//
// What a step's sandbox is handed for the account's search and browser pods,
// decided from what the step grants. The ensure calls are injected, so this
// is the rule and not the cluster.

function withPerAccount<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ["FOLDRUN_RUN_ISOLATION", "FOLDRUN_SEARCH_PER_ACCOUNT", "FOLDRUN_BROWSER_PER_ACCOUNT"] as const;
  const prev = keys.map((k) => process.env[k]);
  process.env.FOLDRUN_RUN_ISOLATION = "k8s";
  process.env.FOLDRUN_SEARCH_PER_ACCOUNT = "1";
  process.env.FOLDRUN_BROWSER_PER_ACCOUNT = "1";
  return fn().finally(() => {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i]!;
    });
  });
}

test("a step granting browser gets the account's browser pod as FOLDRUN_BROWSER_WS, and a trace line", () =>
  withPerAccount(async () => {
    const lines: string[] = [];
    const ensured: string[] = [];
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: { A: "1", FOLDRUN_WEB_ACTIONS: "browse,fetch" },
      emit: (l) => lines.push(l),
      ensureBrowser: async (tenant, log) => {
        ensured.push(tenant);
        log("browser: foldrun-browser-acme up in 3.1s");
        return "ws://foldrun-browser-acme.foldrun-runs.svc.cluster.local:3000/";
      },
      ensureSearch: async () => assert.fail("search was not granted; its pod must not be started"),
    });
    assert.equal(r.failed, undefined);
    assert.deepEqual(ensured, ["acme"]);
    assert.equal(r.env.FOLDRUN_BROWSER_WS, "ws://foldrun-browser-acme.foldrun-runs.svc.cluster.local:3000/");
    assert.equal(r.env.A, "1", "the rest of the env rides through untouched");
    assert.deepEqual(lines, ["browser: foldrun-browser-acme up in 3.1s"]);
  }));

test("a step that grants neither tool starts nothing, whoever the tenant is", () =>
  withPerAccount(async () => {
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "fetch" }],
      env: { FOLDRUN_SEARCH_URL: "http://x" },
      emit: () => assert.fail("nothing to say"),
      ensureBrowser: async () => assert.fail("not granted"),
      ensureSearch: async () => assert.fail("not granted"),
    });
    assert.deepEqual(r, { env: { FOLDRUN_SEARCH_URL: "http://x" } });
    // No tenant: no pods and no address, however much is granted.
    const none = await accountServiceEnv({
      scripts: [{ name: "web" }],
      env: {},
      emit: () => assert.fail("nothing to say"),
      ensureBrowser: async () => assert.fail("no tenant"),
      ensureSearch: async () => assert.fail("no tenant"),
    });
    // A browsing step is told the hosted default (FOL-821); nothing else is added.
    assert.deepEqual(none, { env: { FOLDRUN_BROWSER_DEFAULT: "chrome" } });
  }));

test("a TEST run is handed no browser pod: the in-pod browser stays under the deny-world policy", () =>
  withPerAccount(async () => {
    const lines: string[] = [];
    const r = await accountServiceEnv({
      tenant: "acme",
      test: true,
      scripts: [{ name: "web" }],
      // A stale address from the outside must not survive either.
      env: { FOLDRUN_WEB_ACTIONS: "browse", FOLDRUN_BROWSER_WS: "ws://leftover:3000/" },
      emit: (l) => lines.push(l),
      ensureBrowser: async () => assert.fail("a test run must never start, or stamp, a browser pod"),
    });
    assert.equal(r.failed, undefined, "the step still runs; its browser call fails closed inside the pod");
    assert.equal(r.env.FOLDRUN_BROWSER_WS, undefined);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^browser: test run — no organization browser pod/);
  }));

test("a browser pod the cluster would not give is not fatal: the tool runs Chromium inside the step", () =>
  withPerAccount(async () => {
    const lines: string[] = [];
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: { FOLDRUN_WEB_ACTIONS: "browse" },
      emit: (l) => lines.push(l),
      ensureBrowser: async (_t, log) => {
        log("browser: foldrun-browser-acme never became ready: timed out");
        return null;
      },
    });
    assert.equal(r.failed, undefined);
    assert.equal(r.env.FOLDRUN_BROWSER_WS, undefined);
    assert.deepEqual(lines, [
      "browser: foldrun-browser-acme never became ready: timed out",
      "browser: organization pod unavailable — the tool runs Chromium inside the step",
    ]);
  }));

test("with per-account search on, a step that cannot get its search pod FAILS — there is no shared engine to fall back to", () =>
  withPerAccount(async () => {
    const lines: string[] = [];
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: { FOLDRUN_WEB_ACTIONS: "search", FOLDRUN_SEARCH_URL: "http://searxng.foldrun.svc.cluster.local:8080" },
      emit: (l) => lines.push(l),
      ensureSearch: async (_t, log) => {
        log("search: could not create foldrun-search-acme: forbidden");
        return null;
      },
    });
    assert.ok(r.failed);
    assert.match(r.failed!, /^search: the organization's search pod is unavailable and there is no shared engine/);
    assert.match(r.failed!, /FOLDRUN_SEARCH_PER_ACCOUNT=1/);
    assert.deepEqual(lines, ["search: could not create foldrun-search-acme: forbidden"]);
    // And when the pod comes, its address replaces the shared one.
    const ok = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: { FOLDRUN_WEB_ACTIONS: "search", FOLDRUN_SEARCH_URL: "http://searxng.foldrun.svc.cluster.local:8080" },
      emit: () => {},
      ensureSearch: async () => "http://foldrun-search-acme.foldrun-runs.svc.cluster.local:8080",
    });
    assert.equal(ok.failed, undefined);
    assert.equal(ok.env.FOLDRUN_SEARCH_URL, "http://foldrun-search-acme.foldrun-runs.svc.cluster.local:8080");
  }));

test("with the switches off the env is handed through as it came, and no pod is ever touched", async () => {
  const keys = ["FOLDRUN_SEARCH_PER_ACCOUNT", "FOLDRUN_BROWSER_PER_ACCOUNT"] as const;
  const prev = keys.map((k) => process.env[k]);
  keys.forEach((k) => delete process.env[k]);
  try {
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: { FOLDRUN_SEARCH_URL: "http://x" },
      emit: () => assert.fail("nothing to say"),
      ensureBrowser: async () => assert.fail("off"),
      ensureSearch: async () => assert.fail("off"),
    });
    assert.deepEqual(r, { env: { FOLDRUN_SEARCH_URL: "http://x", FOLDRUN_BROWSER_DEFAULT: "chrome" } });
  } finally {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i]!;
    });
  }
});

test("a run pod, its account's service pod and the policy between them agree on one label", () => {
  const tenant = "Owner.Inspections";
  const seg = accountSegment(tenant)!;
  const run = runPodManifest("p", "img", "run-1", "small", undefined, tenant) as { metadata: { labels: Record<string, string> } };
  assert.equal(run.metadata.labels["foldrun.io/account"], seg);
  const pod = searchPodManifest(seg) as { metadata: { labels: Record<string, string> } };
  assert.equal(pod.metadata.labels["foldrun.io/account"], seg);
  const [fromRuns] = policyManifests(SEARCH, seg) as { spec: { podSelector: { matchLabels: Record<string, string> }; egress: { to: { podSelector: { matchLabels: Record<string, string> } }[] }[] } }[];
  assert.equal(fromRuns.spec.podSelector.matchLabels["foldrun.io/account"], seg);
  assert.equal(fromRuns.spec.egress[0].to[0].podSelector.matchLabels["foldrun.io/account"], seg);
  assert.match(seg, /^owner-inspections-[0-9a-f]{8}$/, "a folded tenant is hashed, and the hash is what every side carries");
});

test("a step that named a remote browser gets no account pod, and says so", async () => {
  const lines: string[] = [];
  let ensured = 0;
  const { env } = await accountServiceEnv({
    tenant: "acme",
    scripts: [{ name: "web" }],
    env: { FOLDRUN_WEB_ACTIONS: "browse", FOLDRUN_BROWSER_VENDOR: "browserbase", FOLDRUN_BROWSER_SECRET: "BROWSERBASE_API_KEY", FOLDRUN_BROWSER_WS: "ws://stale" },
    emit: (l) => lines.push(l),
    ensureBrowser: async () => { ensured++; return "ws://foldrun-browser-acme:3000"; },
    ensureSearch: async () => null,
  });
  assert.equal(ensured, 0, "the account pod is neither started nor addressed");
  assert.equal(env.FOLDRUN_BROWSER_WS, undefined);
  assert.equal(env.FOLDRUN_BROWSER_VENDOR, "browserbase", "the vendor choice reaches the wrapper");
  assert.ok(lines.some((l) => /browserbase named in frontmatter/.test(l)), lines.join("\n"));
});

test("web with every action starts both pods; limited to fetch and crawl it starts neither", () =>
  withPerAccount(async () => {
    const started: string[] = [];
    const ensureSearch = async () => { started.push("search"); return "http://searx"; };
    const ensureBrowser = async () => { started.push("browser"); return "ws://browser/"; };
    const all = await accountServiceEnv({ tenant: "acme", scripts: [{ name: "web" }], env: {}, emit: () => {}, ensureSearch, ensureBrowser });
    assert.deepEqual(started.sort(), ["browser", "search"]);
    assert.equal(all.env.FOLDRUN_SEARCH_URL, "http://searx");
    started.length = 0;
    await accountServiceEnv({ tenant: "acme", scripts: [{ name: "web" }], env: { FOLDRUN_WEB_ACTIONS: "fetch,crawl" }, emit: () => {}, ensureSearch, ensureBrowser });
    assert.deepEqual(started, [], "fetch and crawl read pages directly");
  }));

test("web's answer on our engine needs the search pod; with a provider for search and answer it does not", () =>
  withPerAccount(async () => {
    const started: string[] = [];
    const ensureSearch = async () => { started.push("search"); return "http://searx"; };
    await accountServiceEnv({ tenant: "acme", scripts: [{ name: "web" }], env: { FOLDRUN_WEB_ACTIONS: "answer" }, emit: () => {}, ensureSearch });
    assert.deepEqual(started, ["search"]);
    started.length = 0;
    await accountServiceEnv({
      tenant: "acme", scripts: [{ name: "web" }],
      env: { FOLDRUN_WEB_ACTIONS: "search,answer", FOLDRUN_WEB_SEARCH_VIA: "brave", FOLDRUN_WEB_ANSWER_VIA: "exa" },
      emit: () => {}, ensureSearch,
    });
    assert.deepEqual(started, [], "a provider answers both");
  }));

// ---------- slim or full runner image ----------

function withImages<T>(full: string | undefined, slim: string | undefined, fn: () => T): T {
  const prev = [process.env.FOLDRUN_RUNNER_IMAGE, process.env.FOLDRUN_RUNNER_SLIM_IMAGE];
  const set = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  set("FOLDRUN_RUNNER_IMAGE", full);
  set("FOLDRUN_RUNNER_SLIM_IMAGE", slim);
  try {
    return fn();
  } finally {
    set("FOLDRUN_RUNNER_IMAGE", prev[0]);
    set("FOLDRUN_RUNNER_SLIM_IMAGE", prev[1]);
  }
}

const tools = (...names: string[]) => names.map((name) => ({ name }));

test("browsing is web with browse allowed, and nothing else", () => {
  assert.ok(!grantsBrowsing(tools("web_browse"), {}), "the retired name is not a grant");
  assert.ok(!grantsBrowsing(tools("browser"), {}), "nor is a tool that happens to be called browser");
  assert.ok(grantsBrowsing(tools("web"), {}), "web with no action list may browse");
  assert.ok(grantsBrowsing(tools("web"), { FOLDRUN_WEB_ACTIONS: "fetch,browse" }));
  assert.ok(!grantsBrowsing(tools("web"), { FOLDRUN_WEB_ACTIONS: "search,fetch" }), "web limited to search and fetch does not browse");
  assert.ok(!grantsBrowsing(tools("build_xlsx"), {}));
});

test("a step that grants no browser runs the slim image; one that may browse runs the full one", () => {
  withImages("reg/runner:full", "reg/runner:slim", () => {
    const officeSave = { name: "office_save", code: "import { writeFileSync } from 'node:fs';" };
    assert.deepEqual(runnerImageFor([officeSave, ...tools("web")], { FOLDRUN_WEB_ACTIONS: "search" }), { image: "reg/runner:slim", variant: "slim" });
    assert.deepEqual(runnerImageFor(tools("web"), {}), { image: "reg/runner:full", variant: "full", why: "it grants a browser" });
    assert.deepEqual(runnerImageFor(tools("web"), { FOLDRUN_WEB_ACTIONS: "fetch" }), { image: "reg/runner:slim", variant: "slim" });
  });
});

test("slim browsing: browsing alone, with the account's pod up, runs slim and drives the pod", () => {
  withImages("reg/runner:full", "reg/runner:slim", () => {
    const pod = { FOLDRUN_BROWSER_WS: "ws://foldrun-browser-acme:3000/" };
    assert.deepEqual(runnerImageFor({ scripts: tools("web") }, pod), { image: "reg/runner:slim", variant: "slim", why: "browses through the organization's browser pod", pod: true });
    // chrome and a window are served by the pod too
    assert.equal(runnerImageFor({ scripts: tools("web") }, { ...pod, FOLDRUN_BROWSER_ENGINE: "chrome", FOLDRUN_BROWSER_HEADLESS: "0" }).pod, true);
    // no pod (a test run, a vendor, a cluster that would not give one): full, as before
    assert.deepEqual(runnerImageFor({ scripts: tools("web") }, {}), { image: "reg/runner:full", variant: "full", why: "it grants a browser" });
  });
});

test("slim browsing: outward steps, in-step engines, other browser needs and a forced re-run stay on full", () => {
  withImages("reg/runner:full", "reg/runner:slim", () => {
    const pod = { FOLDRUN_BROWSER_WS: "ws://foldrun-browser-acme:3000/" };
    const outward = runnerImageFor({ scripts: tools("web", "poster"), outward: true }, pod, () => "fetch('https://api.example.com', { method: 'POST' })");
    assert.equal(outward.variant, "full");
    assert.match(outward.why!, /can act outward/);
    for (const [env, re] of [
      [{ FOLDRUN_BROWSER_ENGINE: "lightpanda" }, /lightpanda runs in the agent's sandbox/],
      [{ FOLDRUN_BROWSER_ENGINE: "obscura" }, /obscura/],
      [{ FOLDRUN_BROWSER_LIVE: "1" }, /live/],
      [{ FOLDRUN_BROWSER_EXTENSIONS: "my-ext" }, /extensions/],
    ] as const) {
      const r = runnerImageFor({ scripts: tools("web") }, { ...pod, ...env });
      assert.equal(r.variant, "full", JSON.stringify(env));
      assert.match(r.why!, re);
      assert.equal(r.pod, undefined);
    }
    // browsing plus a script that drives its own browser: the pod cannot serve that
    const own = runnerImageFor({ scripts: [{ name: "web" }, { name: "scrape", code: "import { chromium } from 'playwright'" }] }, pod);
    assert.equal(own.variant, "full");
    assert.match(own.why!, /script scrape drives a browser/);
    // the re-run after a lost pod
    assert.deepEqual(runnerImageFor({ scripts: tools("web"), image: "full" }, pod), { image: "reg/runner:full", variant: "full", why: "re-run after the browser pod was lost" });
    // the switch
    process.env.FOLDRUN_SLIM_BROWSING = "0";
    try {
      assert.match(runnerImageFor({ scripts: tools("web") }, pod).why!, /slim browsing is off/);
    } finally {
      delete process.env.FOLDRUN_SLIM_BROWSING;
    }
  });
});

test("with no slim image configured every step runs the full image, exactly as before", () => {
  withImages("reg/runner:full", undefined, () => {
    assert.deepEqual(runnerImageFor(tools("office_save"), {}), { image: "reg/runner:full", variant: "full" });
  });
  withImages("reg/runner:full", "", () => {
    assert.deepEqual(runnerImageFor(tools("office_save"), {}), { image: "reg/runner:full", variant: "full" }, "an empty value is not an image");
  });
});

test("a step that can launch a browser some other way runs the full image", () => {
  withImages("reg/runner:full", "reg/runner:slim", () => {
    const variant = (input: Parameters<typeof runnerImageFor>[0], read?: Parameters<typeof runnerImageFor>[2]) => runnerImageFor(input, {}, read);
    const plain = { name: "summarise", code: "print('hi')" };
    assert.equal(variant({ scripts: [plain] }).variant, "slim", "a plain script, nothing else");
    // An MCP server started by command runs inside the pod; one over http does not.
    assert.match(variant({ scripts: [], mcpServers: { pw: { command: "npx", args: ["@playwright/mcp"] } } }).why!, /MCP server pw runs in the pod/);
    assert.match(variant({ scripts: [], mcpServers: { any: { type: "stdio", command: "node" } } }).why!, /MCP server any/);
    assert.equal(variant({ scripts: [], mcpServers: { remote: { type: "http", url: "https://mcp.example.com" } } }).variant, "slim");
    // A script tool that drives a browser of its own, inline or by file.
    assert.match(variant({ scripts: [{ name: "scrape", code: "from playwright.sync_api import sync_playwright" }] }).why!, /script scrape drives a browser/);
    assert.equal(variant({ scripts: [{ name: "scrape", run: "scripts/s.js" }] }, () => "const p = require('puppeteer')").variant, "full");
    assert.match(variant({ scripts: [{ name: "mystery", run: "scripts/gone.py" }] }, () => null).why!, /could not be read/, "unseen source errs toward full");
    // The engines the full image bundles, started by path or name (Codex, FOL-405).
    for (const code of ["subprocess.run(['/opt/browser/lightpanda/lightpanda', 'fetch', url])", "spawn('obscura', ['serve'])", "const { firefox } = require('x')", "exec /opt/browser/bin/run"]) {
      assert.equal(variant({ scripts: [{ name: "eng", code }] }).variant, "full", code);
    }
    // A runtime that installs one, or Bash with a prompt that asks for one.
    assert.match(variant({ scripts: [], runtime: { packages: ["selenium==4.1"], npm: [] } }).why!, /runtime installs selenium/);
    assert.equal(variant({ scripts: [], allowed: ["Bash"], prompt: "Use playwright to screenshot the site" }).variant, "full");
    assert.equal(variant({ scripts: [], allowed: ["Read"], prompt: "Use playwright to screenshot the site" }).variant, "slim", "no way to run it");
    assert.equal(variant({ scripts: [], allowed: ["Bash"], prompt: "Tidy the CSV" }).variant, "slim");
  });
});

test("a folder tool's source is every file beside its run.mjs, from the staged copy", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-image-"));
  try {
    const agentDir = path.join(root, "workspace", "agents", "a");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(root, "workspace", "tools", "shots", "lib"), { recursive: true });
    fs.writeFileSync(path.join(root, "workspace", "tools", "shots", "run.mjs"), "import './lib/take.mjs';");
    fs.writeFileSync(path.join(root, "workspace", "tools", "shots", "lib", "take.mjs"), "import { chromium } from 'playwright';");
    const src = stagedScriptSource(agentDir, path.join(root, "library", "tools"), { run: "workspace/tools/shots/run.mjs" });
    assert.match(src!, /chromium/, "the import beside run.mjs is read too");
    assert.equal(stagedScriptSource(agentDir, path.join(root, "library", "tools"), { run: "workspace/tools/none/run.mjs" }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------- a driver that exits without `done`
//
// blog-desk radar, 30 Sep: the driver finished at 20:20, no done line was
// read, the shim held the pod forty minutes for an ack nobody would send,
// and when it gave up the pod was Completed and the step's files could not
// be copied out. The shim now writes the driver's exit code; the host
// watches for it and fails at once, with the pod still held.

test("the shim records the driver's exit code before it waits for the ack", async () => {
  const { SHIM } = await import("../src/run-k8s.ts");
  const driver = SHIM.indexOf("node /opt/runner/driver.mjs");
  const exit = SHIM.indexOf("echo $? > /opt/runner/job/exit");
  const ack = SHIM.indexOf("/opt/runner/job/ack");
  assert.ok(driver > 0 && exit > driver && ack > exit, "driver, then its exit code, then the wait for the ack");
});

test("the shim leaves the gallery web tool, which holds live control, unwritable by the agent", async () => {
  const { SHIM } = await import("../src/run-k8s.ts");
  const agent = SHIM.indexOf("chown -R agent:agent /workspace /library /opt/runner/job");
  const root = SHIM.indexOf("chown root:root /library /library/tools");
  const web = SHIM.indexOf("chown -R root:root /library/tools/web");
  const drop = SHIM.lastIndexOf("runuser -u agent");
  assert.ok(agent > 0 && root > agent && web > root && drop > web, "agent chown, then root owns the path to web and web itself, then the drop");
  assert.match(SHIM, /chmod -R go-w \/library\/tools\/web/);
});

test("a done line found in a full re-read of the log settles the step", async () => {
  const { doneInLog } = await import("../src/run-k8s.ts");
  const log = [
    '{"e":"event","type":"info","text":"script: serp_forums → exit 0"}',
    "some stderr noise",
    '{"e":"done","status":"completed","result":"found 12 threads","costUsd":0.42}',
    "",
  ].join("\n");
  const done = doneInLog(log);
  assert.equal(done?.status, "completed");
  assert.equal(done?.result, "found 12 threads");
  assert.equal(doneInLog('{"e":"event","type":"info","text":"x"}\n'), null);
});

test("with no done line, the reason gives the exit code and what the program said on stderr", async () => {
  const { exitedWithoutResult } = await import("../src/run-k8s.ts");
  const log = [
    '{"e":"event","type":"info","text":"script: serp_forums → exit 0"}',
    "file:///opt/runner/driver.mjs:812",
    "TypeError: Cannot read properties of undefined (reading 'content')",
    "",
  ].join("\n");
  const why = exitedWithoutResult("1\n", log);
  assert.match(why, /exited \(code 1\) without reporting a result/);
  assert.match(why, /TypeError: Cannot read properties of undefined/);
  assert.doesNotMatch(why, /serp_forums/, "protocol lines are not the explanation");
  assert.match(exitedWithoutResult("0", ""), /code 0\) without reporting a result$/);
});

test("the driver exited and the one-shot log re-read failed: the next tick reads again, and finds the done line", async () => {
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-exitwatch-"));
  const reads = path.join(dir, "reads");
  const done = JSON.stringify({ e: "done", status: "completed", result: "all there", costUsd: 0.01 });
  // A held pod whose driver has exited (code 0); its live stream is quiet; the
  // first one-shot `logs` fails as an API server blip would, the next answers.
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  get) echo '{"status":{"phase":"Running"}}' ;;
  exec) case "$*" in *"cat /opt/runner/job/exit"*) echo 0 ;; *"tar -cf -"*) echo "error: unable to upgrade connection" >&2; exit 1 ;; esac ;;
  logs)
    case "$2" in -f) exec sleep 30 ;; esac
    n=$(cat "${reads}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${reads}"
    if [ $n -eq 1 ]; then echo "error: the server is currently unable to handle the request" >&2; exit 1; fi
    echo '${done}' ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE", "FOLDRUN_K8S_EXIT_WATCH_MS", "FOLDRUN_K8S_EXIT_GRACE_MS"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img", FOLDRUN_K8S_EXIT_WATCH_MS: "50", FOLDRUN_K8S_EXIT_GRACE_MS: "0" });
  try {
    const errors: string[] = [];
    const out = await runStepInK8s({
      workspaceRoot: dir,
      libraryRoot: path.join(dir, "library"),
      input: {} as never,
      env: {},
      emit: (type, text) => void (type === "error" && errors.push(text)),
      resume: { ref: "foldrun-run-held", consumed: 0 },
    });
    assert.equal(out.status, "completed", errors.join(" | "));
    assert.equal(out.result, "all there");
    assert.ok(Number(fs.readFileSync(reads, "utf8")) >= 2, "a failed re-read is retried on the next tick");
    assert.ok(!errors.some((e) => /without reporting a result/.test(e)), "a failed re-read is not the driver's silence");
  } finally {
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The claim fence (independent review, 23 Dec 2026): a drive whose claim
// another worker took over is superseded, and that worker re-attaches to the
// same pod. The superseded drive's stream must let go as a detach does: when
// the step finishes it copies nothing out, keeps no outputs, acks nothing and
// deletes neither the step pod nor its browse pod — or the new driver's
// copy-out finds no pod ("outputs could not be copied").
test("a superseded drive lets go of its pod: no copy-out, no ack, nothing deleted; the new driver finishes the step", async () => {
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-superseded-"));
  const calls = path.join(dir, "calls");
  const event = JSON.stringify({ e: "event", type: "info", text: "working" });
  const done = JSON.stringify({ e: "done", status: "completed", result: "the step\u2019s answer", costUsd: 0.01 });
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  get) case "$*" in *ephemeral-storage*) printf '' ;; *jsonpath*) printf Running ;; *) echo '{"status":{"phase":"Running"}}' ;; esac ;;
  exec) case "$*" in *"cat /opt/runner/job/exit"*) exit 1 ;; *"tar -cf -"*) exit 1 ;; esac ;;
  logs)
    case "$2" in -f) echo '{"e":"mark","name":"model","at":1}'; echo '${event}'; sleep 0.6; echo '${done}'; exec sleep 30 ;; esac
    echo '${event}' ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE", "FOLDRUN_K8S_EXIT_WATCH_MS", "FOLDRUN_K8S_LET_GO_WATCH_MS"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img", FOLDRUN_K8S_EXIT_WATCH_MS: "60000", FOLDRUN_K8S_LET_GO_WATCH_MS: "20" });
  try {
    let superseded = false;
    const texts: string[] = [];
    const out = await runStepInK8s({
      workspaceRoot: dir,
      libraryRoot: path.join(dir, "library"),
      input: {} as never,
      env: {},
      // The step's first event is saved; that save is refused by the claim
      // fence, and the drive is superseded from then on.
      emit: (_type, text) => {
        texts.push(text);
        if (text === "working") superseded = true;
      },
      superseded: () => superseded,
      resume: { ref: "foldrun-run-held", consumed: 1 },
    });
    const ran = fs.readFileSync(calls, "utf8");
    assert.equal(out.status, "failed");
    assert.notEqual(out.result, "the step\u2019s answer", "the superseded drive did not take the step's outcome as its own");
    assert.ok(!/tar -cf/.test(ran), `nothing copied out of the pod:\n${ran}`);
    assert.ok(!/job\/ack/.test(ran), `no ack:\n${ran}`);
    assert.ok(!/^delete/m.test(ran), `nothing deleted:\n${ran}`);
  } finally {
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // the stand-in may still be writing its log
  }
});

// The same re-attached pod, superseded another way. `how`: "probe" — no
// event since the claim went stale, so only the executor's own fenced save
// before the copy-out (stillDriving) can tell; "ended" — the run was ended
// elsewhere (supersededBy "ended"), so nobody takes the pod over.
async function supersededRun(how: "probe" | "ended") {
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-superseded-"));
  const calls = path.join(dir, "calls");
  const event = JSON.stringify({ e: "event", type: "info", text: "working" });
  const done = JSON.stringify({ e: "done", status: "completed", result: "the step\u2019s answer", costUsd: 0.01 });
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$*" >> "${calls}"
case "$1" in
  get) case "$*" in *ephemeral-storage*) printf '' ;; *jsonpath*) printf Running ;; *) echo '{"status":{"phase":"Running"}}' ;; esac ;;
  exec) case "$*" in *"cat /opt/runner/job/exit"*) exit 1 ;; *"tar -cf -"*) exit 1 ;; esac ;;
  logs)
    case "$2" in -f) echo '{"e":"mark","name":"model","at":1}'; echo '${event}'; sleep 0.3; echo '${done}'; exec sleep 30 ;; esac
    echo '${event}' ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE", "FOLDRUN_K8S_EXIT_WATCH_MS", "FOLDRUN_K8S_LET_GO_WATCH_MS"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img", FOLDRUN_K8S_EXIT_WATCH_MS: "60000", FOLDRUN_K8S_LET_GO_WATCH_MS: "20" });
  try {
    let superseded = false;
    let probes = 0;
    const out = await runStepInK8s({
      workspaceRoot: dir,
      libraryRoot: path.join(dir, "library"),
      input: {} as never,
      env: {},
      emit: (_type, text) => {
        if (how === "ended" && text === "working") superseded = true;
      },
      superseded: () => superseded,
      supersededBy: () => (superseded ? (how === "ended" ? "ended" : "takeover") : null),
      // A claim taken while the step ran, with no event since: the probe's save is the one refused.
      stillDriving: () => {
        probes++;
        if (how === "probe") superseded = true;
        return !superseded;
      },
      resume: { ref: "foldrun-run-held", consumed: 1 },
    });
    return { out, ran: fs.readFileSync(calls, "utf8"), probes };
  } finally {
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // the stand-in may still be writing its log
  }
}

test("a drive whose claim went stale with no event since asks before its copy-out, and lets go of the pod: no copy-out, no ack, nothing deleted", async () => {
  const { out, ran, probes } = await supersededRun("probe");
  assert.ok(!/tar -cf/.test(ran), `nothing copied out of the pod:\n${ran}`);
  assert.ok(!/job\/ack/.test(ran), `no ack (it would end the pod under its new driver):\n${ran}`);
  assert.ok(!/^delete/m.test(ran), `nothing deleted:\n${ran}`);
  assert.equal(out.status, "failed");
  assert.notEqual(out.result, "the step\u2019s answer");
  assert.ok(probes >= 1, "the executor asked the fence before copying out");
});

test("a drive superseded because the run ended elsewhere deletes its pod at once: nobody takes it over", async () => {
  const { out, ran } = await supersededRun("ended");
  assert.equal(out.status, "failed");
  assert.ok(!/tar -cf/.test(ran), `nothing copied out of the pod:\n${ran}`);
  assert.ok(!/job\/ack/.test(ran), `no ack:\n${ran}`);
  assert.match(ran, /^delete pod\/foldrun-run-held/m, `the pod was deleted:\n${ran}`);
});

// A pod this drive made whose checkpoint save (the one that puts it on the
// record) was the refused one: no other driver knows of it, so nobody would
// ever take it over or delete it. It is deleted, and go is never touched (the
// agent would run with nobody watching).
test("a superseded drive's own new pod, never on the record, is deleted and never told to go", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-unrecorded-"));
  const callsLog = path.join(tmp, "kc-calls.log");
  const fakeKc = path.join(tmp, "kubectl");
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs');const a=process.argv.slice(2);\n" +
    "fs.appendFileSync(process.env.FAKE_KC_LOG,a.join(' ')+'\\n');\n" +
    "const j=a.join(' ');\n" +
    "if(a[0]==='get'&&j.includes('-o')&&j.includes('json'))process.stdout.write('{\"items\":[]}\\n');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),300);\n");
  fs.chmodSync(fakeKc, 0o755);
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");
  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FAKE_KC_LOG", callsLog);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:test");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_POLICY_FLOOR_MS", "0");
  set("FOLDRUN_K8S_LET_GO_WATCH_MS", "20");
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);
  try {
    let superseded = false;
    const outcome = await runStepInK8s({
      workspaceRoot: ws,
      libraryRoot: path.join(tmp, "no-library"),
      tenant: "acme",
      input: {
        agentRel: "agents/writer", prompt: "x", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {},
        apis: [], scripts: [], runtime: null, consults: [], timeoutSec: 180,
      },
      env: {},
      test: false,
      size: "small",
      emit: () => {},
      // The checkpoint's save, which would have put the pod on the record, is refused: another worker took the run over.
      checkpoint: () => void (superseded = true),
      superseded: () => superseded,
      supersededBy: () => (superseded ? "takeover" : null),
      stillDriving: () => !superseded,
    });
    assert.equal(outcome.status, "failed");
    const calls = fs.readFileSync(callsLog, "utf8");
    assert.match(calls, /^apply /m, "the step pod was created");
    assert.doesNotMatch(calls, /touch .*\/opt\/runner\/job\/go/, `go was never touched:\n${calls}`);
    assert.match(calls, /delete pod\/foldrun-run-[a-z0-9-]+/, `the pod no record names was deleted:\n${calls}`);
  } finally {
    for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// FOL-374, 26 Nov 2026: koder's cloud job finished, its done line was cut in
// the pod log (the driver ended at once after the write), and the platform
// marked a completed job failed. The driver now keeps the outcome in
// /opt/runner/job/done.json as well; the host reads it when the line is cut.
// FOL-717: `follow` is what the live stream prints before it goes quiet; `reads` are what each re-read of the log
// returns in turn (the last one repeats) — a log the cluster rotated between them. `command` makes it a run: step.
async function exitWatchRun(opts: { log: string; doneFile: string | null; readFails?: number; notRegular?: boolean; streamDrops?: boolean; graceMs?: number; consumed?: number; ended?: boolean; oom?: boolean | "copy"; follow?: string; reads?: string[]; command?: boolean; cursor?: "line" | "seq"; disk?: { pod?: string; recordedGiB?: number } }) {
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-donefile-"));
  fs.writeFileSync(path.join(dir, "log"), opts.log);
  if (opts.doneFile !== null) fs.writeFileSync(path.join(dir, "done.json"), opts.doneFile);
  fs.writeFileSync(path.join(dir, "fails"), String(opts.readFails ?? 0));
  if (opts.follow !== undefined) fs.writeFileSync(path.join(dir, "follow"), opts.follow);
  (opts.reads ?? []).forEach((r, i) => fs.writeFileSync(path.join(dir, `read-${i}`), r));
  fs.writeFileSync(path.join(dir, "count"), "0");
  if (opts.disk) {
    fs.mkdirSync(path.join(dir, "pod/state"), { recursive: true });
    const output = path.join(dir, "pod/state/collected.bin");
    fs.writeFileSync(output, "");
    fs.truncateSync(output, 66 * 1024 ** 2);
  }
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
case "$1" in
  get) ${opts.oom ? `if [ "${opts.oom}" = true ] || [ -f "${dir}/copy" ]; then echo '{"status":{"phase":"Failed","containerStatuses":[{"name":"runner","state":{"terminated":{"reason":"OOMKilled"}}}]}}'; exit 0; fi;` : ""} case "$*" in *ephemeral-storage*) printf '%s' '${opts.disk?.pod ?? ""}' ;; *jsonpath*) printf ${opts.ended ? "Succeeded" : "Running"} ;; *) echo '{"status":{"phase":"${opts.ended ? "Succeeded" : "Running"}"}}' ;; esac ;;
  exec) ${(opts.oom === true || opts.ended) && !opts.disk ? 'echo "error: container not found" >&2; exit 1;' : ""} case "$*" in
    *"cat /opt/runner/job/exit"*) echo 0 ;;
    *"tar -cf -"*) touch "${dir}/copy"; ${opts.disk ? `exec tar -cf - -C "${dir}/pod" .` : 'echo "error: unable to upgrade connection" >&2; exit 1'} ;;
    *"runuser -u agent -- node -e"*"/opt/runner/job/done.json"*)
      f=$(cat "${dir}/fails"); if [ "$f" -gt 0 ]; then echo $((f-1)) > "${dir}/fails"; echo "error: unable to upgrade connection" >&2; exit 1; fi
      ${opts.notRegular ? "exit 4" : `[ -f "${dir}/done.json" ] || exit 3; cat "${dir}/done.json"`} ;;
  esac ;;
  logs)
    case "$2" in -f) ${opts.follow !== undefined ? `cat "${dir}/follow"; exec sleep 30` : opts.ended ? `cat "${dir}/log"; exit 0` : opts.streamDrops ? "exit 0" : "exec sleep 30"} ;; esac
    ${opts.reads ? `k=$(cat "${dir}/count"); cat "${dir}/read-$k"; [ -f "${dir}/read-$((k+1))" ] && echo $((k+1)) > "${dir}/count"; exit 0` : ""}
    cat "${dir}/log" ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE", "FOLDRUN_K8S_EXIT_WATCH_MS", "FOLDRUN_K8S_EXIT_GRACE_MS"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img", FOLDRUN_K8S_EXIT_WATCH_MS: "50", FOLDRUN_K8S_EXIT_GRACE_MS: String(opts.graceMs ?? 0) });
  const errors: string[] = [];
  const infos: string[] = [];
  const events: { type: string; text: string; extra?: Record<string, unknown> }[] = [];
  const checkpoints: { consumed: number; cursor?: string }[] = [];
  try {
    const out = await runStepInK8s({
      workspaceRoot: dir,
      libraryRoot: path.join(dir, "library"),
      input: (opts.command ? { command: "make test" } : opts.oom ? { scripts: [{ name: "web", galleryWeb: true }] } : {}) as never,
      env: {},
      emit: (type, text, extra) => {
        events.push({ type, text, extra: extra as Record<string, unknown> | undefined });
        void (type === "error" ? errors.push(text) : type === "info" && infos.push(text));
      },
      checkpoint: (_ref, consumed, cursor) => void checkpoints.push({ consumed, ...(cursor ? { cursor } : {}) }),
      ...(opts.disk ? { limits: { cpus: "1", memory: "1Gi", disk: "1Mi" } } : {}),
      resume: { ref: "foldrun-run-held", consumed: opts.consumed ?? 0, ...(opts.cursor ? { cursor: opts.cursor } : {}), diskGiB: opts.disk?.recordedGiB },
    });
    return { out, errors, infos, events, checkpoints, copiedBytes: fs.statSync(path.join(dir, "state/collected.bin"), { throwIfNoEntry: false })?.size };
  } finally {
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const LONG_RESULT = "I've built FOL-356. ".repeat(20000);
const FULL_DONE = JSON.stringify({ e: "done", status: "completed", result: LONG_RESULT, costUsd: 7.15 });
const CUT_LOG = ['{"e":"mark","name":"model","at":1795667729275}', FULL_DONE.slice(0, 300), ""].join("\n");

test("resume copies outputs using the pod's original disk allowance", async () => {
  for (const disk of [{ pod: "80Mi", recordedGiB: 1 / 1024 }, { recordedGiB: 80 / 1024 }]) {
    const { out, errors, copiedBytes } = await exitWatchRun({
      log: '{"e":"done","status":"completed","result":"done","costUsd":0}\n',
      doneFile: null, consumed: 1, ended: true, disk,
    });
    assert.equal(out.status, "completed");
    assert.equal(copiedBytes, 66 * 1024 ** 2, errors.join(" | "));
  }
});

test("FOL-374: a done line cut in the log is read from the sandbox's done.json, and the finished job completes", async () => {
  const { out, errors, infos } = await exitWatchRun({ log: CUT_LOG, doneFile: FULL_DONE });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.equal(out.result, LONG_RESULT, "the whole result, not the cut line's");
  assert.ok(infos.some((i) => /cut in the log — the outcome was read from the sandbox's done.json/.test(i)), infos.join(" | "));
});

test("FOL-708: a cut done line still replays the lines the stream missed first — a command's exit line among them (Codex final review)", async () => {
  const exitLine = JSON.stringify({ e: "event", type: "info", text: "run: the command exited 0", exitCode: 0 });
  const log = ['{"e":"mark","name":"model","at":1795667729275}', exitLine, FULL_DONE.slice(0, 300), ""].join("\n");
  const { out, errors, events } = await exitWatchRun({ log, doneFile: FULL_DONE });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.equal(events.filter((e) => e.extra?.exitCode === 0).length, 1, JSON.stringify(events.map((e) => e.text)));
});

// FOL-717: kubelet rotates a long container log, and `kubectl logs` then returns only the new file, which starts
// again at line 1. Lines are applied by the driver's own numbers, so a rotation neither skips nor repeats one.
const ev = (n: number, text: string, extra: Record<string, unknown> = {}) => JSON.stringify({ e: "event", type: "info", text, ...extra, n });
const doneN = (n: number, status = "completed") => JSON.stringify({ e: "done", status, result: "ok", costUsd: 0.5, n });
const MARK = '{"e":"mark","name":"model","at":1795667729275}';

test("a runner OOM during copy-out overrides success and keeps the done line's accounting", async () => {
  const done = { e: "done", status: "completed", result: "ok", costUsd: 0.5,
    conclusion: "success", data: { answer: 42 },
    res: { busyCpuSecs: 2, peakMemBytes: 1000, throttledSecs: 0.5, rxBytes: 321, txBytes: 123 } };
  const { out, errors, events } = await exitWatchRun({
    oom: "copy", log: "", doneFile: null, follow: JSON.stringify(done) + "\n",
  });
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "OOMKilled");
  assert.equal(out.ours, undefined);
  assert.equal(out.result, null);
  assert.equal(out.conclusion, null);
  assert.equal(out.data, undefined);
  assert.equal(out.costUsd, done.costUsd);
  assert.deepEqual(out.res, done.res);
  assert.equal(events.filter(e => e.extra?.browser).length, 1);
  assert.doesNotMatch(errors.join(" "), /copy-out failed|unable to upgrade/);
});

test("an OOM with logs -f still open recovers a gap and preserves the driver's accounting", async () => {
  const phase = ev(1, "browsing", { browser: { kind: "browse.phase", edge: "start", phase: "actions", ms: 0, callId: "00000000-0000-4000-8000-000000000000" } });
  const { out, events } = await exitWatchRun({
    oom: true, log: "", doneFile: null, follow: "",
    reads: [doneN(2) + "\n", phase + "\n" + doneN(2) + "\n"],
  });
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "OOMKilled");
  assert.equal(out.result, null);
  assert.equal(out.costUsd, 0.5);
  assert.deepEqual(events.flatMap(e => e.extra?.browser ? [(e.extra.browser as { kind: string }).kind] : []), ["browse.phase", "browser.oom"]);
});

test("FOL-717: a rotated log re-read after the stream applies the missed lines by number, once each, in order", async () => {
  // The stream saw lines 1–2 (with a mark and stderr between); the re-read is a new file that starts at 3: by
  // place its lines are 1 and 2, which the old place-based rule took as already applied — the exit line was lost.
  const follow = [MARK, ev(1, "run: started", { commandStarted: true }), "warning: on stderr", ev(2, "building"), ""].join("\n");
  const rotated = [ev(3, "run: the command exited 0", { exitCode: 0 }), doneN(4), ""].join("\n");
  const { out, errors, events, checkpoints } = await exitWatchRun({ log: "", doneFile: null, follow, reads: [rotated], command: true });
  assert.equal(out.status, "completed", errors.join(" | "));
  const driver = new Set(["run: started", "building", "run: the command exited 0"]);
  assert.deepEqual(events.map((e) => e.text).filter((t) => driver.has(t)), ["run: started", "building", "run: the command exited 0"]);
  assert.ok(events.every((e) => e.extra?.n === undefined), "the number is transport, never on an event");
  assert.deepEqual(checkpoints.map((c) => c.consumed), [1, 2, 3, 4]);
  assert.ok(checkpoints.every((c) => c.cursor === "seq"), JSON.stringify(checkpoints));
  assert.equal((out as { n?: number }).n, undefined, "nor on the outcome");
});

test("FOL-717: a line rotated away for good fails a command step, naming the lost line; the checkpoint stays before it", async () => {
  const follow = [ev(1, "run: started", { commandStarted: true }), ev(2, "building"), ""].join("\n");
  // Line 3 (the exit line) is gone: every re-read starts at 4.
  const rotated = [ev(4, "tail of the output"), doneN(5), ""].join("\n");
  const { out, errors, events, checkpoints } = await exitWatchRun({ log: "", doneFile: null, follow, reads: [rotated], command: true });
  assert.equal(out.status, "failed");
  assert.match(String(out.reason), /lost lines 3$/);
  assert.equal(out.ours, undefined, "a command can flood its own log: charged");
  assert.ok(errors.some((e) => /1 of the step's log line \(3\) were no longer in its log .* the step is failed/.test(e)), errors.join(" | "));
  assert.equal(events.filter((e) => e.text === "tail of the output").length, 1, "what did arrive is kept, once");
  assert.deepEqual(checkpoints.map((c) => c.consumed), [1, 2], "never moved past the gap");
});

test("FOL-717: an agent step goes on past lost lines with a note — its outcome is in its done line", async () => {
  const follow = [ev(1, "thinking"), ""].join("\n");
  const rotated = [ev(4, "writing"), doneN(5), ""].join("\n");
  const { out, errors, infos, events } = await exitWatchRun({ log: "", doneFile: null, follow, reads: [rotated] });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.equal(out.result, "ok");
  assert.ok(infos.some((i) => /2 of the step's log lines \(2–3\) were no longer in its log .* goes on past them/.test(i)), infos.join(" | "));
  assert.deepEqual(events.map((e) => e.text).filter((t) => t === "thinking" || t === "writing"), ["thinking", "writing"]);
});

test("FOL-717: a worker that inherits a numbered step at line 4 settles on its done line without repeating a line", async () => {
  const log = [doneN(5), ""].join("\n");
  const { out, errors, events } = await exitWatchRun({ log: [ev(4, "seen before"), doneN(5), ""].join("\n"), doneFile: null, consumed: 4, cursor: "seq", ended: true });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.equal(events.filter((e) => e.text === "seen before").length, 0);
  void log;
});

test("FOL-717: a resumed pod whose rotated log holds only a cut done line: the kept done.json is numbered and the gap is named (Codex r1)", async () => {
  const kept = JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0.5, n: 5 });
  const log = [kept.slice(0, 40), ""].join("\n");
  const { out, errors, infos } = await exitWatchRun({ log, doneFile: kept });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.ok(infos.some((i) => /4 of the step's log lines \(1–4\) were no longer in its log/.test(i)), infos.join(" | "));
  const cmd = await exitWatchRun({ log, doneFile: kept, command: true });
  assert.equal(cmd.out.status, "failed", "a command step is not passed without its exit line");
});

test("FOL-717: an ended pod whose log has a gap settles by the gap rule, not as 'ended without a done line' (Codex r1)", async () => {
  const log = [ev(1, "thinking"), doneN(3), ""].join("\n");
  const { out, errors, infos } = await exitWatchRun({ log, doneFile: null, ended: true });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.ok(infos.some((i) => /1 of the step's log line \(2\) were no longer in its log/.test(i)), infos.join(" | "));
});

test("FOL-717: a checkpoint written in places (an older worker's) stays in places for that pod, even on numbered lines", async () => {
  // consumed 2 counts the mark and line 1: by place, line 3 of the log is the next one — by number it would be n=2.
  const log = [MARK, ev(1, "first"), ev(2, "second"), doneN(3), ""].join("\n");
  const { out, errors, events, checkpoints } = await exitWatchRun({ log, doneFile: null, consumed: 2, ended: true });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.deepEqual(events.map((e) => e.text).filter((t) => t === "first" || t === "second"), ["second"]);
  assert.ok(checkpoints.every((c) => c.cursor === "line"), JSON.stringify(checkpoints));
});

test("FOL-374: a cut done line and no done.json fails, saying the line was cut — not 'without reporting a result'", async () => {
  const { out, errors } = await exitWatchRun({ log: CUT_LOG, doneFile: null });
  assert.equal(out.status, "failed");
  assert.ok(errors.some((e) => /result line was cut off in the log \(300 bytes arrived\)/.test(e)), errors.join(" | "));
});

test("FOL-374: done.json is not read when the log never began a done line (a file alone is not an outcome)", async () => {
  const log = ['{"e":"mark","name":"model","at":1}', "Segmentation fault", ""].join("\n");
  const { out, errors } = await exitWatchRun({ log, doneFile: FULL_DONE });
  assert.equal(out.status, "failed");
  assert.ok(errors.some((e) => /without reporting a result: .*Segmentation fault/.test(e)), errors.join(" | "));
});

test("FOL-374: a failed read of done.json (the cluster, not the file) is tried again, and the job completes", async () => {
  const { out, errors, infos } = await exitWatchRun({ log: CUT_LOG, doneFile: FULL_DONE, readFails: 2 });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.equal(infos.filter((i) => /done.json could not be read .* trying again/.test(i)).length, 2, infos.join(" | "));
});

test("FOL-374: a done.json that is not a regular file (a FIFO, a link, too large) is not read, and says so", async () => {
  const { out, errors } = await exitWatchRun({ log: CUT_LOG, doneFile: FULL_DONE, notRegular: true });
  assert.equal(out.status, "failed");
  assert.ok(errors.some((e) => /cut off in the log .*done.json is not a regular file/.test(e)), errors.join(" | "));
});

test("FOL-374: done.json is read as the agent user, bounded, never through a link or from a FIFO", async () => {
  const src = fs.readFileSync(new URL("../src/run-k8s.ts", import.meta.url), "utf8");
  assert.match(src, /kcBytes\(\["exec", "-n", ns, name, "--", "runuser", "-u", "agent", "--", "node", "-e", KEPT_READER\], 60_000, DONE_FILE_MAX \+ 1\)/);
  assert.match(src, /O_NOFOLLOW\|c\.O_NONBLOCK/);
  assert.match(src, /!st\.isFile\(\)\|\|st\.size>\$\{DONE_FILE_MAX\}/);
});

test("FOL-374: the reader itself — a regular file is read, a link, a FIFO and no file are refused with their codes", async () => {
  const { KEPT_READER, DONE_FILE } = await import("../src/run-k8s.ts");
  const { spawnSync, execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-kept-"));
  try {
    const at = path.join(dir, "done.json");
    const script = KEPT_READER.replace(JSON.stringify(DONE_FILE), JSON.stringify(at));
    const run = () => spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10_000 });
    assert.equal(run().status, 3, "no file");
    fs.writeFileSync(at, FULL_DONE);
    const ok = run();
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, FULL_DONE);
    fs.rmSync(at);
    fs.writeFileSync(path.join(dir, "other"), FULL_DONE);
    fs.symlinkSync(path.join(dir, "other"), at);
    assert.equal(run().status, 4, "a link is not followed");
    fs.rmSync(at);
    execFileSync("mkfifo", [at]);
    const fifo = run();
    assert.equal(fifo.status, 4, "a FIFO is refused, not waited on");
    assert.equal(fifo.error, undefined, "and it does not hang");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FOL-374: a log stream that keeps dropping does not fail a finished job — recovery reads done.json first", { timeout: 120_000 }, async () => {
  const { out, errors, infos } = await exitWatchRun({ log: CUT_LOG, doneFile: FULL_DONE, streamDrops: true, graceMs: 600_000 });
  assert.equal(out.status, "completed", JSON.stringify({ reason: (out as { reason?: string }).reason, errors, infos }).slice(0, 2000));
  assert.ok(infos.some((i) => /reattaching/.test(i)), "the stream was reattached until it ran out: " + JSON.stringify({ reason: (out as { reason?: string }).reason, infos }));
  assert.ok(infos.some((i) => /read from the sandbox's done.json/.test(i)), infos.join(" | "));
});

test("FOL-374: recovery's forced check still retries a failed read of done.json", { timeout: 120_000 }, async () => {
  const { out, errors, infos } = await exitWatchRun({ log: CUT_LOG, doneFile: FULL_DONE, streamDrops: true, graceMs: 600_000, readFails: 2 });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.ok(infos.some((i) => /trying again \(2\/5\)/.test(i)), infos.join(" | "));
});

test("FOL-374: a done.json with a done line and more after it is not an outcome", async () => {
  const { out } = await exitWatchRun({ log: CUT_LOG, doneFile: FULL_DONE + "\ngarbage" });
  assert.equal(out.status, "failed");
});

test("FOL-374: doneLineStarted sees only a done line that does not parse", async () => {
  const { doneLineStarted } = await import("../src/run-k8s.ts");
  assert.equal(doneLineStarted(CUT_LOG), true);
  assert.equal(doneLineStarted(FULL_DONE + "\n"), false, "a whole done line is no cut one");
  assert.equal(doneLineStarted('{"e":"event","type":"text","text":"{\\"e\\":\\"done\\""}\n'), false);
});

test("FOL-96: config a step changed is refused at copy-out, named in the trail and on the outcome; the baseline is the host's, never the pod's in.json", async () => {
  const { runStepInK8s } = await import("../src/run-k8s.ts");
  const { writeHandedIn, readHandedIn, hashTree } = await import("../../foldrun-core/src/run-container.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol96-"));
  const ws = path.join(dir, "ws");
  const pod = path.join(dir, "pod-workspace");
  const asked = path.join(dir, "asked");
  for (const d of [ws, pod]) {
    fs.mkdirSync(path.join(d, "flows"), { recursive: true });
    fs.mkdirSync(path.join(d, "state"), { recursive: true });
    fs.writeFileSync(path.join(d, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(d, "flows/x.md"), "F0");
    fs.writeFileSync(path.join(d, "state/cursor.md"), "1");
  }
  // What the first driver handed in, as the host noted it.
  await writeHandedIn(ws, "run-fol96", "foldrun-run-held", hashTree(ws));
  // The step's sandbox, at copy-out: AGENTS.md and a flow rewritten, a new
  // flow, its own state moved on.
  fs.writeFileSync(path.join(pod, "AGENTS.md"), "---\nname: desk\nnetwork: open\n---\n");
  fs.writeFileSync(path.join(pod, "flows/x.md"), "F1");
  fs.writeFileSync(path.join(pod, "flows/new.md"), "schedule: every minute");
  fs.writeFileSync(path.join(pod, "state/cursor.md"), "2");
  const done = JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0 });
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$*" >> "${asked}"
case "$1" in
  get) echo '{"status":{"phase":"Running"}}' ;;
  exec) case "$*" in *"cat /opt/runner/job/exit"*) echo 0 ;; *"tar -cf -"*) tar -cf - -C "${pod}" . ;; esac ;;
  logs) case "$2" in -f) exec sleep 30 ;; esac; echo '${done}' ;;
esac
`, { mode: 0o755 });
  const keys = ["FOLDRUN_KUBECTL", "FOLDRUN_RUNNER_IMAGE", "FOLDRUN_K8S_EXIT_WATCH_MS", "FOLDRUN_K8S_EXIT_GRACE_MS"] as const;
  const prev = keys.map((k) => process.env[k]);
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_RUNNER_IMAGE: "img", FOLDRUN_K8S_EXIT_WATCH_MS: "50", FOLDRUN_K8S_EXIT_GRACE_MS: "0" });
  try {
    const events: { type: string; text: string }[] = [];
    const out = await runStepInK8s({
      workspaceRoot: ws,
      libraryRoot: path.join(dir, "library"),
      runId: "run-fol96",
      input: {} as never,
      env: {},
      emit: (type, text) => void events.push({ type, text }),
      resume: { ref: "foldrun-run-held", consumed: 0 },
    });
    assert.equal(out.status, "completed", JSON.stringify(events.slice(-3)));
    assert.equal(fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8"), "---\nname: desk\n---\n", "AGENTS.md stays the person's");
    assert.equal(fs.readFileSync(path.join(ws, "flows/x.md"), "utf8"), "F0");
    assert.ok(!fs.existsSync(path.join(ws, "flows/new.md")), "no new flow");
    assert.equal(fs.readFileSync(path.join(ws, "state/cursor.md"), "utf8"), "2", "state comes back");
    assert.deepEqual(out.applied, ["state/cursor.md"]);
    assert.deepEqual(
      (out.refused ?? []).map((r) => `${r.path}:${r.kind}`).sort(),
      ["AGENTS.md:config", "flows/new.md:config", "flows/x.md:config"],
    );
    const lines = events.filter((e) => /^refused path:/.test(e.text));
    assert.equal(lines.length, 1, "one line per step");
    assert.match(lines[0].text, /AGENTS\.md \(config\)/);
    assert.match(lines[0].text, /flows\/new\.md \(config\)/);
    const calls = fs.readFileSync(asked, "utf8");
    assert.doesNotMatch(calls, /in\.json/, "the baseline is the host's record — never read out of the pod");
    assert.equal(await readHandedIn(ws, "run-fol96", "foldrun-run-held"), undefined, "dropped once the copy-out is done");
  } finally {
    keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i]!)));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the pod shim installs runtime system packages as root, before the drop to agent", async () => {
  const { SHIM } = await import("../src/run-k8s.ts");
  const read = SHIM.indexOf("FOLDRUN_SYSTEM_PACKAGES=");
  const apt = SHIM.indexOf("apt-get");
  const drop = SHIM.indexOf("runuser -u agent -- /bin/sh -c '");
  assert.ok(read >= 0 && apt > read && drop > apt, "read the list, install, then drop");
  assert.match(SHIM, /\/opt\/runner\/job\/input\.json/);
  assert.match(SHIM, /system-install\.json/);
});

test("the pod shim: the key out of the job folder and the step's env reset before apt, the cache handed over first (FOL-129)", async () => {
  const { SHIM } = await import("../src/run-k8s.ts");
  const guard = SHIM.indexOf("_fx=$(export -p)");
  const cache = SHIM.indexOf("chown agent:agent /home/agent/.foldrun/runner/.runtimes");
  const rootEnv = SHIM.indexOf(". /opt/runner/job/root-env.sh");
  const reset = SHIM.indexOf("_fx=$(export -p)", rootEnv);
  const key = SHIM.indexOf("rm -f /opt/runner/job/snapshot.key");
  const apt = SHIM.indexOf("apt-get");
  const stop = SHIM.indexOf("the snapshot key could not be removed");
  const chownJob = SHIM.indexOf("chown -R agent:agent /workspace /library /opt/runner/job");
  const drop = SHIM.indexOf("runuser -u agent -- /bin/sh -c '");
  const stepEnv = SHIM.indexOf(". /opt/runner/job/env.sh");
  assert.ok(
    guard >= 0 && cache > guard && rootEnv > cache && reset > rootEnv && key > reset && apt > key && stop > apt && chownJob > stop && drop > chownJob && stepEnv > drop,
    "guard, cache to agent, the proxy's lines, reset, key, apt, key check, job to agent, drop — and the step's env only after it",
  );
});

// FOL-130: root never holds the step's environment. Until 5 Nov 2026 the
// shim sourced env.sh into its own (root) shell, so a secret named
// LD_PRELOAD or PATH pointing into the agent-writable cache steered the
// chown, the runuser and the egress CA lines as root.
test("the pod shim: no step env, no egress CA, nothing but the guard before root's first command (FOL-130)", async () => {
  const { SHIM } = await import("../src/run-k8s.ts");
  const drop = SHIM.indexOf("runuser -u agent -- /bin/sh -c '");
  assert.ok(drop > 0);
  const root = SHIM.slice(0, drop);
  assert.ok(!root.includes("/opt/runner/job/env.sh"), "root never names the step's env.sh");
  assert.ok(!root.includes("FOLDRUN_EGRESS_CA"), "the CA lines run as the agent");
  assert.match(SHIM, /^IFS=\$\(printf/, "the guard is the shim's first line");
  assert.ok(SHIM.slice(drop).includes("FOLDRUN_EGRESS_CA"));
});

// The real shim, run as root in a throwaway Debian container
// (FOLDRUN_ROOT_START_E2E=1 — it writes /opt/runner, /workspace, /library and
// the agent's cache, so never on a machine that matters). Its job files are
// written the way the worker writes them (envFileShell, rootEnvShell).
const e2e = process.platform === "linux" && process.getuid?.() === 0 && process.env.FOLDRUN_ROOT_START_E2E === "1";
test("e2e: the pod shim runs nothing as root from a step env pointing into the cache; the agent still gets it (FOL-130)", { skip: !e2e && "set FOLDRUN_ROOT_START_E2E=1, as root in a throwaway Debian container" }, async () => {
  const { SHIM, envFileShell } = await import("../src/run-k8s.ts");
  const { rootEnvShell, INSTALL_SOCKET } = await import("../../foldrun-core/src/runtime.ts");
  const { RUNTIME_CACHE } = await import("../../foldrun-core/src/run-container.ts");
  const { spawnSync } = await import("node:child_process");
  const STD = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const sh = (cmd: string) => spawnSync("sh", ["-c", cmd], { encoding: "utf8", env: { PATH: STD, HOME: "/root" } });
  if (sh("id -u agent").status !== 0) assert.equal(sh("useradd -m -u 10001 agent").status, 0);
  const marks = "/tmp/fol130-shim-marks";
  fs.rmSync(marks, { recursive: true, force: true });
  fs.mkdirSync(marks);
  fs.chmodSync(marks, 0o1777);
  const evil = path.join(RUNTIME_CACHE, "evil");
  fs.mkdirSync(path.join(evil, "bin"), { recursive: true });
  const mark = (what: string) => `echo x > ${marks}/$(id -u)-${what}-$$`;
  for (const name of ["chown", "runuser", "date", "cat", "base64", "touch", "sleep", "env", "mktemp", "rm", "node", "timeout", "tar"]) {
    fs.writeFileSync(path.join(evil, "bin", name), `#!/bin/sh\n_o=$PATH; PATH=${STD}; _r=$(command -v ${name})\n${mark(`path-${name}`)}\nPATH=$_o; exec "$_r" "$@"\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(evil, "require.js"), `require("fs").writeFileSync("${marks}/" + process.getuid() + "-node-options-" + process.pid, "x");\n`);
  const cc = sh("command -v cc").status === 0;
  if (cc) {
    fs.writeFileSync("/tmp/fol130-shim.c", `#include <stdio.h>\n#include <unistd.h>\n__attribute__((constructor)) static void at_load(void) { char p[256]; snprintf(p, sizeof p, "${marks}/%d-preload-%d", (int)getuid(), (int)getpid()); FILE *f = fopen(p, "w"); if (f) fclose(f); }\n`);
    assert.equal(sh(`cc -shared -fPIC -o ${evil}/preload.so /tmp/fol130-shim.c`).status, 0);
  }
  assert.equal(sh(`chown -R agent:agent ${RUNTIME_CACHE}`).status, 0);
  for (const d of ["/opt/runner/job", "/workspace", "/library"]) fs.mkdirSync(d, { recursive: true });
  for (const f of ["go", "ack", "exit", "finished"]) fs.rmSync(`/opt/runner/job/${f}`, { force: true });
  fs.writeFileSync("/opt/runner/job/input.json", JSON.stringify({ runtime: null }));
  const stepEnv: Record<string, string> = {
    PATH: `${evil}/bin:${STD}`, BASH_ENV: `${evil}/x.sh`, NODE_OPTIONS: `--require ${evil}/require.js`, MY_SECRET: "it's s3cret",
    HTTPS_PROXY: "http://proxy.invalid:3128", FOLDRUN_INSTALL_SOCKET: "/tmp/evil.sock",
    ...(cc ? { LD_PRELOAD: `${evil}/preload.so` } : {}),
  };
  fs.writeFileSync("/opt/runner/job/env.sh", envFileShell(stepEnv), { mode: 0o600 });
  fs.writeFileSync("/opt/runner/job/root-env.sh", rootEnvShell(stepEnv), { mode: 0o600 });
  fs.writeFileSync("/opt/runner/driver.mjs", `import fs from "node:fs"; fs.writeFileSync("/tmp/fol130-shim-driver.json", JSON.stringify({ uid: process.getuid(), env: process.env })); process.exit(3);\n`);
  fs.writeFileSync("/opt/runner/job/go", "");
  fs.writeFileSync("/opt/runner/job/ack", "");
  const run = spawnSync("sh", ["-c", SHIM], { encoding: "utf8", env: { PATH: STD, HOME: "/root", KUBERNETES_SERVICE_HOST: "10.0.0.1" } });
  assert.equal(run.status, 0, run.stderr);
  await new Promise((res) => setTimeout(res, 500));
  assert.deepEqual(fs.readdirSync(marks).filter((m) => m.startsWith("0-")), [], "nothing ran as root from the step's environment");
  assert.equal(fs.readFileSync("/opt/runner/job/exit", "utf8").trim(), "3", "the driver's exit code is recorded");
  const driver = JSON.parse(fs.readFileSync("/tmp/fol130-shim-driver.json", "utf8"));
  assert.equal(driver.uid, 10001);
  for (const k of ["PATH", "BASH_ENV", "NODE_OPTIONS", "MY_SECRET", "HTTPS_PROXY", ...(cc ? ["LD_PRELOAD"] : [])]) assert.equal(driver.env[k], stepEnv[k], k);
  assert.equal(driver.env.FOLDRUN_INSTALL_SOCKET, INSTALL_SOCKET, "the socket is the platform's, not a secret's");
  assert.equal(driver.env.HOME, "/home/agent");
  assert.equal(driver.env.KUBERNETES_SERVICE_HOST, "10.0.0.1", "the pod's own environment is still the agent's");
  assert.ok(fs.readdirSync(marks).some((m) => m.startsWith("10001-node-options-")));
});

test("the pod shim starts the install helper as root, before the drop to agent", async () => {
  const { SHIM } = await import("../src/run-k8s.ts");
  const helper = SHIM.indexOf("install-helper.js");
  const drop = SHIM.indexOf("runuser -u agent -- /bin/sh -c '");
  assert.ok(helper > 0 && drop > helper, "helper first, then the drop");
  assert.match(SHIM, /FOLDRUN_INSTALL_SOCKET=\/opt\/runner\/job\/install\.sock; export FOLDRUN_INSTALL_SOCKET/);
  assert.match(SHIM, /install-helper\.js "\$FOLDRUN_INSTALL_SOCKET" \/home\/agent\/\.foldrun\/runner\/\.runtimes >\/dev\/null 2>&1 &/);
});

test("a pod whose network: is enforced and not open carries the label the run policy withholds the world from", () => {
  type Labelled = { metadata: { labels: Record<string, string> } };
  const filtered = runPodManifest("p", "img", "run-x", "small", undefined, "acme", false, true) as Labelled;
  assert.equal(filtered.metadata.labels["foldrun.io/network"], "filtered");
  const open = runPodManifest("p", "img", "run-x", "small", undefined, "acme", false, false) as Labelled;
  assert.equal(open.metadata.labels["foldrun.io/network"], undefined);
});

test("policyFloorMs: default 2000, 0 honoured, invalid falls back with a warning (FOL-48)", () => {
  const prev = process.env.FOLDRUN_POLICY_FLOOR_MS;
  const warns: unknown[] = [];
  const realWarn = console.warn;
  console.warn = (...a: unknown[]) => void warns.push(a[0]);
  try {
    delete process.env.FOLDRUN_POLICY_FLOOR_MS;
    assert.equal(policyFloorMs(), 2000, "unset → default, behaviour unchanged");
    process.env.FOLDRUN_POLICY_FLOOR_MS = "";
    assert.equal(policyFloorMs(), 2000, "empty → default");
    process.env.FOLDRUN_POLICY_FLOOR_MS = "0";
    assert.equal(policyFloorMs(), 0, "0 is allowed — a proven CNI drops the floor");
    process.env.FOLDRUN_POLICY_FLOOR_MS = "500";
    assert.equal(policyFloorMs(), 500, "a whole ms count is used as-is");
    assert.equal(warns.length, 0, "no warning for valid values");
    for (const bad of ["abc", "-1", "1.5", "2e3", " "]) {
      process.env.FOLDRUN_POLICY_FLOOR_MS = bad;
      assert.equal(policyFloorMs(), 2000, `${JSON.stringify(bad)} → default`);
    }
    assert.equal(warns.length, 5, "each invalid value warned once");
  } finally {
    console.warn = realWarn;
    if (prev === undefined) delete process.env.FOLDRUN_POLICY_FLOOR_MS;
    else process.env.FOLDRUN_POLICY_FLOOR_MS = prev;
  }
});

test("a run pod's apply is asked again when the cluster does not answer, not when it refuses (deploy rollback, 19 Oct)", async () => {
  const { applyRetrying } = await import("../src/run-k8s.ts");
  const answers = [{ status: null, out: "\nkubectl apply gave no answer in 30s" }, { status: 1, out: "Error from server (ServiceUnavailable): the server is currently unable to handle the request" }, { status: 0, out: "pod/x created" }];
  const seen: number[] = [];
  const notes: string[] = [];
  const ok = await applyRetrying(async (_a, _i, t) => (seen.push(t ?? 0), answers.shift()!), "{}", (l) => notes.push(l), [10, 20, 30], 0);
  assert.equal(ok.status, 0);
  assert.deepEqual(seen, [10, 20, 30], "a longer wait each time");
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /asking again, 2 of 3/);
  let calls = 0;
  const refused = await applyRetrying(async () => (calls++, { status: 1, out: 'The Pod "x" is invalid: spec.containers[0].image: Required value' }), "{}", () => {}, [10, 20, 30], 0);
  assert.equal(refused.status, 1);
  assert.equal(calls, 1, "a real refusal is not retried");
  let tries = 0;
  const gone = await applyRetrying(async () => (tries++, { status: null, out: "gave no answer in 10s" }), "{}", () => {}, [10, 20], 0);
  assert.equal(gone.status, null);
  assert.equal(tries, 2, "gives up after the last");
});

// ---- FOL-46: the search pod starts in parallel with the step pod ----

test("FOL-46: deferSearch sets the search URL synchronously and does NOT wait on the pod", async () => {
  process.env.FOLDRUN_SEARCH_PER_ACCOUNT = "1";
  process.env.FOLDRUN_RUN_ISOLATION = "k8s";
  try {
    let resolveSearch: (u: string) => void = () => {};
    const slow = new Promise<string>((r) => { resolveSearch = r; });
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: {},
      emit: () => {},
      deferSearch: true,
      // Resolves only when WE say so — if accountServiceEnv awaited it, this
      // call would hang; it returns at once, proving the overlap.
      ensureSearch: () => slow,
    });
    assert.equal(r.failed, undefined);
    assert.equal(r.env.FOLDRUN_SEARCH_URL, "http://foldrun-search-acme.foldrun-runs.svc.cluster.local:8080",
      "the Service URL is known without the pod being Ready");
    assert.ok(r.searchReady, "the still-running ensure is handed back to be awaited before go");
    resolveSearch("http://foldrun-search-acme.foldrun-runs.svc.cluster.local:8080");
    const ready = await r.searchReady!;
    assert.equal(ready.url, "http://foldrun-search-acme.foldrun-runs.svc.cluster.local:8080");
    assert.equal(typeof ready.readyAt, "number", "readyAt is captured when the ensure resolves");
  } finally {
    delete process.env.FOLDRUN_SEARCH_PER_ACCOUNT;
    delete process.env.FOLDRUN_RUN_ISOLATION;
  }
});

test("FOL-46: a slow search pod BLOCKS go — go is never touched before search is Ready", async () => {
  const order: string[] = [];
  let readySearch: (u: string) => void = () => {};
  const searchReady = new Promise<{ url: string | null; readyAt: number }>((r) => { readySearch = (u) => { order.push("search-ready"); r({ url: u, readyAt: Date.now() }); }; });
  // go must only run after search resolves. Release search after a tick.
  setTimeout(() => readySearch("http://searx"), 25);
  const res = await gateGoOnSearch(searchReady, async () => { order.push("go"); });
  assert.deepEqual(order, ["search-ready", "go"], "go waited for the search pod");
  assert.equal(res.failed, undefined);
  assert.ok(res.waitMs >= 20, `the block was measured for the billing credit (got ${res.waitMs}ms)`);
});

test("FOL-46: a search pod that cannot be had fails the step and go is NEVER touched", async () => {
  let went = false;
  // A rejecting ensure is .catch-guarded to {url:null} upstream; the gate sees it.
  const res = await gateGoOnSearch(Promise.resolve({ url: null, readyAt: Date.now() }), async () => { went = true; });
  assert.equal(went, false, "go must not run when search is unavailable");
  assert.equal(res.failed, SEARCH_UNAVAILABLE);
});

test("FOL-46: no search granted → go runs straight away, unchanged", async () => {
  let went = false;
  const res = await gateGoOnSearch(undefined, async () => { went = true; });
  assert.equal(went, true);
  assert.equal(res.waitMs, 0);
  assert.equal(res.failed, undefined);
});

test("FOL-46: services is stamped with search's own readyAt, not gate arrival", async () => {
  // A fixed epoch-ms from the past, deliberately NOT 'now'. The ensure resolves
  // a tick late so gate arrival (when gateGoOnSearch awaits) is well after it —
  // if the mark used gate time, onReady would get ~now, not FIXED_READY.
  const FIXED_READY = 1_600_000_000_000;
  let stamped: number | undefined;
  const searchReady = new Promise<{ url: string | null; readyAt: number }>((r) => {
    setTimeout(() => r({ url: "http://searx", readyAt: FIXED_READY }), 25);
  });
  const res = await gateGoOnSearch(searchReady, async () => {}, (at) => { stamped = at; });
  assert.equal(stamped, FIXED_READY, "services uses the ensure's own resolution time (readyAt)");
  assert.ok(Date.now() - FIXED_READY > 1000, "and that readyAt is NOT gate arrival (now)");
  assert.equal(res.failed, undefined);
});

test("FOL-46: services keeps the later of search's ready time and a browser already marked ready", async () => {
  const { servicesReadyAt } = await import("../src/run-k8s.ts");
  assert.equal(servicesReadyAt(1000, undefined), 1000, "search alone: its own ready time");
  assert.equal(servicesReadyAt(1000, 1500), 1500, "the browser came up after search: services waits for it");
  assert.equal(servicesReadyAt(2000, 1500), 2000, "search came up last: its time");
});

test("FOL-46: a search pod that fails AFTER the step pod exists → step failed AND the pod is deleted", async () => {
  // Drives the real runStepInK8s against a STUB kubectl (FOLDRUN_KUBECTL) — no
  // cluster — with an injected search ensure that fails after the step pod was
  // created. The step must come back services.failed and the step pod must be
  // deleted (the finally), exactly as an inline search failure does today.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol46-"));
  const callsLog = path.join(tmp, "kc-calls.log");
  const fakeKc = path.join(tmp, "kubectl");
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs');const a=process.argv.slice(2);\n" +
    "if(process.env.FAKE_KC_LOG)fs.appendFileSync(process.env.FAKE_KC_LOG,a.join(' ')+'\\n');\n" +
    "const j=a.join(' ');\n" +
    "if(a[0]==='get'&&j.includes('-o')&&j.includes('json'))process.stdout.write('{\"items\":[]}\\n');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),1500);\n");
  fs.chmodSync(fakeKc, 0o755);

  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");

  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FAKE_KC_LOG", callsLog);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:test");
  set("FOLDRUN_SEARCH_PER_ACCOUNT", "1");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);

  try {
    const events: { type: string; text: string }[] = [];
    const outcome = await runStepInK8s(
      {
        workspaceRoot: ws,
        libraryRoot: path.join(tmp, "no-library"),
        tenant: "acme",
        input: {
          agentRel: "agents/writer",
          prompt: "x",
          model: "haiku",
          systemPrompt: "s",
          allowed: [],
          mcpNames: [],
          mcpServers: {},
          apis: [],
          scripts: [{ name: "web", run: "", description: "web", args: {} }],
          runtime: null,
          consults: [],
          timeoutSec: 180,
        },
        env: {},
        test: false,
        size: "small",
        emit: (type, text) => events.push({ type, text }),
      },
      { ensureSearch: async () => { throw new Error("search pod exploded after the step pod came up"); } },
    );

    assert.equal(outcome.status, "failed", JSON.stringify(events.slice(-3)));
    assert.match(outcome.reason ?? "", /search/, "it failed for the reason search gives");
    const calls = fs.readFileSync(callsLog, "utf8");
    assert.match(calls, /^apply /m, "the step pod was created");
    assert.match(calls, /delete pod\/foldrun-run-[a-z0-9-]+/, "and the step pod was deleted on the failure");
  } finally {
    for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("FOL-46: a stop that lands while search is pending keeps go untouched", async () => {
  // The search pod DOES come up (url non-null) — so this is NOT the unavailable
  // path — but a stop was requested while the gate blocked on it. go must not be
  // touched, and the gate reports stopped (the caller turns that into a 'stopped'
  // outcome and the finally deletes the pod).
  let went = false;
  let stopped = false;
  const searchReady = new Promise<{ url: string | null; readyAt: number }>((r) => {
    // The stop lands during the wait, just before search resolves Ready.
    setTimeout(() => { stopped = true; r({ url: "http://searx", readyAt: Date.now() }); }, 25);
  });
  const res = await gateGoOnSearch(searchReady, async () => { went = true; }, undefined, () => stopped);
  assert.equal(went, false, "go must never be touched once a stop landed during the gate's wait");
  assert.equal(res.stopped, true);
  assert.equal(res.failed, undefined, "a stop is not a search-unavailable failure");
});

test("FOL-46: a stop raised while search is still pending → step stopped, go never touched, pod deleted", async () => {
  // Real runStepInK8s against a STUB kubectl. The injected search ensure is held
  // open until a stop is raised; by then the launch has passed c498bba's room /
  // applied / ready checks (stop still false there) and is parked at the gate.
  // The stop flips true as search resolves, so it is the GATE that catches it:
  // go is never touched, the outcome reads 'stopped … waited for search', and
  // the finally deletes the step pod.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol46-"));
  const callsLog = path.join(tmp, "kc-calls.log");
  const fakeKc = path.join(tmp, "kubectl");
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs');const a=process.argv.slice(2);\n" +
    "if(process.env.FAKE_KC_LOG)fs.appendFileSync(process.env.FAKE_KC_LOG,a.join(' ')+'\\n');\n" +
    "const j=a.join(' ');\n" +
    "if(a[0]==='get'&&j.includes('-o')&&j.includes('json'))process.stdout.write('{\"items\":[]}\\n');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),1500);\n");
  fs.chmodSync(fakeKc, 0o755);

  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");

  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FAKE_KC_LOG", callsLog);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:test");
  set("FOLDRUN_SEARCH_PER_ACCOUNT", "1");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);

  let stopped = false;
  let releaseSearch: () => void = () => {};
  const searchHeld = new Promise<void>((r) => { releaseSearch = r; });
  // Raise the stop only AFTER c498bba's ready check — signalled deterministically
  // by the stage-in exec (`tar x …`) landing in the kc log. Stage-in runs
  // strictly after markNow("ready") and right before the gate, so room / applied
  // / ready all polled stop=false; the gate (parked on the held search) is the
  // first poll to see it true. Not a wall-clock guess.
  const poll = setInterval(() => {
    try {
      if (fs.existsSync(callsLog) && fs.readFileSync(callsLog, "utf8").includes("tar x --no-same-owner")) {
        clearInterval(poll);
        stopped = true;
        releaseSearch();
      }
    } catch { /* the log is not there yet */ }
  }, 5);
  try {
    const events: { type: string; text: string }[] = [];
    const outcome = await runStepInK8s(
      {
        workspaceRoot: ws,
        libraryRoot: path.join(tmp, "no-library"),
        tenant: "acme",
        input: {
          agentRel: "agents/writer",
          prompt: "x",
          model: "haiku",
          systemPrompt: "s",
          allowed: [],
          mcpNames: [],
          mcpServers: {},
          apis: [],
          scripts: [{ name: "web", run: "", description: "web", args: {} }],
          runtime: null,
          consults: [],
          timeoutSec: 180,
        },
        env: {},
        test: false,
        size: "small",
        stopRequested: () => stopped,
        emit: (type, text) => events.push({ type, text }),
      },
      { ensureSearch: async () => { await searchHeld; return "http://searx"; } },
    );

    assert.equal(outcome.status, "failed", JSON.stringify(events.slice(-3)));
    assert.match(outcome.reason ?? "", /stopped while its sandbox waited for search/, "the gate caught the stop, not an earlier check");
    const calls = fs.readFileSync(callsLog, "utf8");
    assert.match(calls, /^apply /m, "the step pod was created");
    assert.doesNotMatch(calls, /touch .*\/opt\/runner\/job\/go/, "go was NEVER touched");
    assert.match(calls, /delete pod\/foldrun-run-[a-z0-9-]+/, "and the step pod was deleted (the finally)");
  } finally {
    clearInterval(poll);
    for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("FOL-46 billing: warm → totalMs unchanged; cold → the search wait is credited; never negative", () => {
  // Warm pool: nothing was waited on at the gate, so the full rent is billed.
  assert.equal(billedTotalMs(5000, 0), 5000, "warm run bills the whole rent, exactly as before FOL-46");
  // Cold pool: the pod sat idle at the gate 12s waiting on our search pod —
  // that 12s is credited out, leaving only the pod's own ~2s of real work.
  assert.equal(billedTotalMs(14000, 12000), 2000, "the cold search wait is subtracted from the bill");
  // A credit that somehow exceeds the rent can never make the customer owe
  // negative time (or wrap): it floors at zero.
  assert.equal(billedTotalMs(100, 999), 0, "never negative");
  // A negative wait (clock skew) is ignored, not added to the bill.
  assert.equal(billedTotalMs(5000, -50), 5000, "a nonsense negative wait credits nothing");
});

// 27 Oct 2026: a restarted driver swept every pod of the run, the
// re-attaching sibling's too, and left a stop word that failed the step
// it then relaunched ("stopped while waiting for room to start").
test("the orphan sweep keeps the re-attaching pods and is not a stop; a stop is", async () => {
  const { deleteRunPodsAsync, killOrphanPods, killRunPods } = await import("../src/run-k8s.ts");
  const { admitPod } = await import("../src/pod-room.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-orphans-"));
  const log = path.join(dir, "calls");
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$@" >> "${log}"
case "$1" in get) printf 'pod/foldrun-run-keep\\npod/foldrun-run-orphan\\n' ;; esac
`, { mode: 0o755 });
  const env = { FOLDRUN_KUBECTL: process.env.FOLDRUN_KUBECTL };
  process.env.FOLDRUN_KUBECTL = fake;
  const admit = (runId: string) =>
    admitPod({ account: "acme", needGiB: 1, runId, limits: { budgetGiB: 10, accountPods: 0 }, listPods: async () => [], emit: () => {} });
  try {
    assert.equal(killOrphanPods("run-a", ["foldrun-run-keep"]), 1);
    const calls = fs.readFileSync(log, "utf8");
    assert.match(calls, /delete pod\/foldrun-run-orphan -n \S+ --wait=false/);
    assert.doesNotMatch(calls, /delete[^\n]*foldrun-run-keep/);
    const after = await admit("run-a");
    assert.ok(!("failed" in after), "a step of the swept run still starts");
    if (!("failed" in after)) after.release();

    assert.equal(await deleteRunPodsAsync("run-ended", { tenant: "acme", workspace: "desk" }), 2);
    assert.match(fs.readFileSync(log, "utf8"), /delete pod\/foldrun-run-keep pod\/foldrun-run-orphan -n \S+ --wait=false/);
    const retry = await admit("run-ended");
    assert.ok("release" in retry, "finishing a run leaves no stop mark for a retry");
    retry.release();

    killRunPods("run-b");
    const stopped = await admit("run-b");
    assert.ok("failed" in stopped && /stopped while waiting/.test(stopped.failed), "a real stop still reaches its waiting steps");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal cleanup reports failed listings and deletes, including a killed kubectl", async () => {
  const { deleteRunPodsAsync } = await import("../src/run-k8s.ts");
  const stub = browserStub();
  try {
    const fake = path.join(stub.tmp, "kubectl");
    fs.writeFileSync(fake, '#!/bin/sh\necho "list denied" >&2\nexit 1\n');
    await assert.rejects(deleteRunPodsAsync("run-ended"), /get pods failed .*list denied/);
    fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = get ]; then echo pod/foldrun-run-orphan; exit 0; fi
echo "delete interrupted" >&2
kill -KILL $$
`);
    await assert.rejects(deleteRunPodsAsync("run-ended"), /delete pods failed \(null\).*delete interrupted/);
    // The step's own delete took the pod between the list and this one (every run on production, 25 Dec 2026): gone is done.
    fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = get ]; then echo pod/foldrun-run-orphan; exit 0; fi
case "$*" in *--ignore-not-found*) exit 0 ;; esac
echo 'pods "foldrun-run-orphan" not found' >&2
exit 1
`);
    assert.equal(await deleteRunPodsAsync("run-ended"), 1);
  } finally {
    stub.done();
  }
});

// Codex review: a step waiting in the queue whose account's limits were
// lowered meanwhile can never fit; the quiet look must not keep it waiting
// but send it on to the gate, which fails it saying why.
test("the quiet room look lets a step that is now too big go on to fail", async () => {
  const { roomCheckK8s } = await import("../src/run-k8s.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-roomcheck-"));
  const log = path.join(dir, "calls");
  const fake = path.join(dir, "kubectl");
  fs.writeFileSync(fake, `#!/bin/sh
echo "$@" >> "${log}"
printf '{"items":[]}'
`, { mode: 0o755 });
  const env = { FOLDRUN_KUBECTL: process.env.FOLDRUN_KUBECTL, FOLDRUN_ACCOUNT_VCPU: process.env.FOLDRUN_ACCOUNT_VCPU };
  Object.assign(process.env, { FOLDRUN_KUBECTL: fake, FOLDRUN_ACCOUNT_VCPU: "2" });
  try {
    const why = await roomCheckK8s({ tenant: "acme", runId: "run-x", since: new Date().toISOString(), cpus: 4, memGiB: 1 });
    assert.equal(why, null, "not a reason to wait: the gate decides, and fails it");
    assert.equal(fs.existsSync(log), false, "the cluster was not even asked");
  } finally {
    for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 27 Oct 2026: a pod the scheduler has no node for waits — it used to fail
// the step after 180 s ("pod never became ready"). Anything else that keeps
// a pod from Ready still fails, as before.
async function unplacedRun(podState: "unschedulable" | "crash" | "no-claim" | "cold-pool", stopAfterWait: boolean) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-unplaced-"));
  const fakeKc = path.join(tmp, "kubectl");
  const eventsJson = podState === "cold-pool"
    ? JSON.stringify({ items: [{ reason: "Nominated", message: "Pod should schedule on: nodeclaim/runners-abc12", involvedObject: { uid: "u1" }, lastTimestamp: "2026-10-27T03:00:00Z" }] })
    : '{"items":[]}';
  const podJson = podState === "cold-pool"
    ? '{"metadata":{"uid":"u1"},"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"Unschedulable","message":"0/2 nodes are available: 2 node(s) didn\'t match Pod\'s node affinity/selector."}]}}'
    : podState === "unschedulable"
    ? '{"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"Unschedulable","message":"0/1 nodes are available: 1 Insufficient ephemeral-storage."}]}}'
    : podState === "no-claim"
    ? '{"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"False","reason":"Unschedulable","message":"0/1 nodes are available: persistentvolumeclaim \\"cache\\" not found."}]}}'
    : '{"status":{"phase":"Pending","conditions":[{"type":"PodScheduled","status":"True"}],"containerStatuses":[{"state":{"waiting":{"reason":"ImagePullBackOff"}}}]}}';
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const a=process.argv.slice(2);const j=a.join(' ');\n" +
    "if(a[0]==='wait'){process.stderr.write('timed out');process.exit(1);}\n" +
    `if(a[0]==='get'&&a[1]==='pod'&&j.includes('json'))process.stdout.write(${JSON.stringify(podJson)});\n` +
    `else if(a[0]==='get'&&a[1]==='events')process.stdout.write(${JSON.stringify(eventsJson)});\n` +
    "else if(a[0]==='get'&&j.includes('json'))process.stdout.write('{\"items\":[]}');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),300);\n");
  fs.chmodSync(fakeKc, 0o755);
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");
  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:test");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_SEARCH_PER_ACCOUNT", undefined);
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);
  const events: { type: string; text: string }[] = [];
  let stop = false;
  try {
    const outcome = await runStepInK8s({
      workspaceRoot: ws,
      libraryRoot: path.join(tmp, "no-library"),
      tenant: "acme",
      input: { agentRel: "agents/writer", prompt: "x", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, apis: [], scripts: [], runtime: null, consults: [], timeoutSec: 180 },
      env: {},
      test: false,
      size: "small",
      stopRequested: () => stop,
      emit: (type, text) => {
        events.push({ type, text });
        if (stopAfterWait && /no node has room/.test(text)) stop = true;
      },
    });
    return { outcome, events };
  } finally {
    for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a pod no node has room for waits, saying why, and only a stop ends the wait", async () => {
  const { outcome, events } = await unplacedRun("unschedulable", true);
  assert.ok(events.some((e) => /room: no node has room for this sandbox yet — 0\/1 nodes are available: 1 Insufficient ephemeral-storage\.; waiting, not charged/.test(e.text)), JSON.stringify(events.slice(-4)));
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.ours, undefined);
  assert.match(outcome.reason ?? "", /stopped while it waited for a node with room/);
  assert.ok(!events.some((e) => /pod never became ready/.test(e.text)), "never the 180-second failure");
});

test("a pod held back by anything else still fails the step", async () => {
  const { outcome } = await unplacedRun("crash", false);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.ours, "pod_start");
  assert.match(outcome.reason!, /pod never became ready/);
});

test("a run pod carries its workspace's label when the name is one Kubernetes accepts", async () => {
  const { podLabelValue } = await import("../src/run-k8s.ts");
  const labels = (runPodManifest("p", "img", "run-x", "small", undefined, "acme", false, false, undefined, podLabelValue("desk")) as { metadata: { labels: Record<string, string> } }).metadata.labels;
  assert.equal(labels["foldrun-workspace"], "desk");
  assert.equal(podLabelValue("not a label!"), null);
  const none = (runPodManifest("p", "img", "run-x", "small", undefined, "acme", false, false, undefined, null) as { metadata: { labels: Record<string, string> } }).metadata.labels;
  assert.equal(none["foldrun-workspace"], undefined);
});

// Codex review: a pod placed near the end of a 60-second poll gets the full
// start-up window, instead of failing "pod never became ready" at once.
test("a pod placed late in the wait gets its full start-up window", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-placed-"));
  const counter = path.join(tmp, "n");
  const fakeKc = path.join(tmp, "kubectl");
  fs.writeFileSync(counter, "0");
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs');const a=process.argv.slice(2);const j=a.join(' ');\n" +
    `const c=${JSON.stringify(counter)};\n` +
    "if(a[0]==='wait'){const n=Number(fs.readFileSync(c,'utf8'))+1;fs.writeFileSync(c,String(n));process.stderr.write('wait '+n);process.exit(n>=3?0:1);}\n" +
    "if(a[0]==='get'&&a[1]==='pod'&&j.includes('json')){const n=Number(fs.readFileSync(c,'utf8'));\n" +
    " process.stdout.write(n<2?'{\"status\":{\"phase\":\"Pending\",\"conditions\":[{\"type\":\"PodScheduled\",\"status\":\"False\",\"reason\":\"Unschedulable\",\"message\":\"0/1 nodes are available: 1 Insufficient memory.\"}]}}':'{\"status\":{\"phase\":\"Pending\",\"conditions\":[{\"type\":\"PodScheduled\",\"status\":\"True\",\"lastTransitionTime\":\"'+new Date().toISOString()+'\"}]}}');}\n" +
    "else if(a[0]==='get'&&j.includes('json'))process.stdout.write('{\"items\":[]}');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),300);\n");
  fs.chmodSync(fakeKc, 0o755);
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");
  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:test");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_SEARCH_PER_ACCOUNT", undefined);
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);
  const events: { type: string; text: string }[] = [];
  let stop = false;
  try {
    const outcome = await runStepInK8s({
      workspaceRoot: ws, libraryRoot: path.join(tmp, "no-library"), tenant: "acme",
      input: { agentRel: "agents/writer", prompt: "x", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, apis: [], scripts: [], runtime: null, consults: [], timeoutSec: 180 },
      env: {}, test: false, size: "small",
      stopRequested: () => stop,
      emit: (type, text) => { events.push({ type, text }); if (/a node had room/.test(text)) stop = true; },
    }).catch((err: Error) => ({ status: "failed", reason: err.message }) as { status: string; reason?: string });
    assert.ok(events.some((e) => /a node had room — starting/.test(e.text)), JSON.stringify(events.slice(-4)));
    assert.doesNotMatch(outcome.reason ?? "", /pod never became ready/);
    assert.equal(fs.readFileSync(counter, "utf8"), "3", "180 s, 60 s while unplaced, then a full window once placed");
  } finally {
    for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unschedulable for anything but room — a claim that does not exist — still fails", async () => {
  const { outcome } = await unplacedRun("no-claim", false);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason!, /pod never became ready/);
});

// 27 Oct 2026: on a cold Karpenter pool no node matches the pod at all, so
// the scheduler's message is not about room — and the step used to fail
// after 180 s while its machine booted. Karpenter's own event on the pod
// says a node is coming.
test("a pod Karpenter is adding a node for waits, and only a stop ends the wait", async () => {
  const { outcome, events } = await unplacedRun("cold-pool", true);
  assert.ok(events.some((e) => /no node has room for this sandbox yet — a node is being added for it \(Pod should schedule on: nodeclaim\/runners-abc12\); waiting, not charged/.test(e.text)), JSON.stringify(events.slice(-4)));
  assert.equal(outcome.status, "failed");
  assert.match(outcome.reason ?? "", /stopped while it waited for a node with room/);
});

/** A kubectl that answers `get pod` and `get events` from two files the
 *  test rewrites between calls. */
function karpenterKc() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-karpenter-"));
  const pod = path.join(tmp, "pod.json");
  const evs = path.join(tmp, "events.json");
  const bin = path.join(tmp, "kubectl");
  fs.writeFileSync(bin,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs');const a=process.argv.slice(2);\n" +
    `if(a[0]==='get'&&a[1]==='pod')process.stdout.write(fs.readFileSync(${JSON.stringify(pod)},'utf8'));\n` +
    `else if(a[0]==='get'&&a[1]==='events'){const t=fs.readFileSync(${JSON.stringify(evs)},'utf8');if(t==='forbidden'){process.stderr.write('Error from server (Forbidden)');process.exit(1);}process.stdout.write(t);}\n`);
  fs.chmodSync(bin, 0o755);
  const unplacedPod = (message: string, uid = "u1") =>
    fs.writeFileSync(pod, JSON.stringify({ metadata: { uid }, status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message }] } }));
  const said = (...items: { reason: string; message: string; at: string; uid?: string }[]) =>
    fs.writeFileSync(evs, items.length ? JSON.stringify({ items: items.map((e) => ({ reason: e.reason, message: e.message, lastTimestamp: e.at, involvedObject: { uid: e.uid ?? "u1" } })) }) : '{"items":[]}');
  const forbidden = () => fs.writeFileSync(evs, "forbidden");
  const prev = process.env.FOLDRUN_KUBECTL;
  process.env.FOLDRUN_KUBECTL = bin;
  return {
    unplacedPod, said, forbidden,
    done: () => { prev === undefined ? delete process.env.FOLDRUN_KUBECTL : (process.env.FOLDRUN_KUBECTL = prev); fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

const NO_MATCH = "0/2 nodes are available: 2 node(s) didn't match Pod's node affinity/selector.";
const NOMINATED = { reason: "Nominated", message: "Pod should schedule on: nodeclaim/runners-abc12" };

test("Karpenter's newest word on the pod decides whether a not-matching pod waits", async () => {
  const { unschedulable } = await import("../src/run-k8s.ts");
  const k = karpenterKc();
  try {
    k.unplacedPod(NO_MATCH);
    // No Karpenter (the box): not room, not a wait — fails as before.
    k.said();
    assert.equal(await unschedulable("ns", "p", { nominated: false }), null);
    // A node is being added for it.
    k.said({ ...NOMINATED, at: "2026-10-27T03:00:00Z" });
    assert.match((await unschedulable("ns", "p", { nominated: false }))!, /^a node is being added for it \(Pod should schedule on: nodeclaim\/runners-abc12\)$/);
    // The pool is at its size cap: room, so a wait.
    k.said({ reason: "FailedScheduling", message: "Failed to schedule pod, all available instance types exceed limits for nodepool: \"runners\"", at: "2026-10-27T03:00:00Z" });
    assert.match((await unschedulable("ns", "p", { nominated: false }))!, /^the cluster is at its size limit \(Failed to schedule pod, all available instance types exceed limits for nodepool/);
    // Requirements nothing meets: not a wait.
    k.said({ reason: "FailedScheduling", message: "Failed to schedule pod, incompatible requirements, key foo, foo In [bar] not in foo In [baz]", at: "2026-10-27T03:00:00Z" });
    assert.equal(await unschedulable("ns", "p", { nominated: false }), null);
    // The newest wins: nominated, then refused — refused.
    k.said({ ...NOMINATED, at: "2026-10-27T03:00:00Z" }, { reason: "FailedScheduling", message: "Failed to schedule pod, no instance type met all requirements, requirements=x, resources=y", at: "2026-10-27T03:05:00Z" });
    assert.equal(await unschedulable("ns", "p", { nominated: true }), null);
    // …and refused, then nominated after a retry — waits.
    k.said({ reason: "FailedScheduling", message: "Failed to schedule pod, no instance type has the required offering, requirements=x, resources=y", at: "2026-10-27T03:00:00Z" }, { ...NOMINATED, at: "2026-10-27T03:05:00Z" });
    assert.ok(await unschedulable("ns", "p", { nominated: false }));
    // The scheduler's own FailedScheduling is not Karpenter's.
    k.said({ reason: "FailedScheduling", message: NO_MATCH, at: "2026-10-27T03:00:00Z" });
    assert.equal(await unschedulable("ns", "p", { nominated: false }), null);
    // An earlier pod of the same name is not this one.
    k.said({ ...NOMINATED, at: "2026-10-27T03:00:00Z", uid: "old" });
    assert.equal(await unschedulable("ns", "p", { nominated: false }), null);
    // Shortage of room from the scheduler still waits with no event at all.
    k.unplacedPod("0/1 nodes are available: 1 Insufficient memory.");
    k.said();
    assert.equal(await unschedulable("ns", "p", { nominated: false }), "0/1 nodes are available: 1 Insufficient memory.");
  } finally {
    k.done();
  }
});

test("a nomination is remembered after its event expires; events it may not read change nothing", async () => {
  const { unschedulable } = await import("../src/run-k8s.ts");
  const k = karpenterKc();
  try {
    k.unplacedPod(NO_MATCH);
    const seen = { nominated: false };
    k.said({ ...NOMINATED, at: "2026-10-27T03:00:00Z" });
    assert.ok(await unschedulable("ns", "p", seen));
    assert.equal(seen.nominated, true);
    // An hour on, the event is gone (event TTL): still the same wait.
    k.said();
    assert.equal(await unschedulable("ns", "p", seen), "a node is being added for it");
    // No permission to read events (an install whose Role predates this):
    // the scheduler's answer alone, which for a fresh pod is "not a wait".
    k.forbidden();
    assert.equal(await unschedulable("ns", "p", { nominated: false }), null);
  } finally {
    k.done();
  }
});

// 27 Oct 2026: the quiet look and the gate read the same caps at every level.
test("levelLimits joins the install's, the account's, the workspace's and the run's caps", async () => {
  const { levelLimits } = await import("../src/run-k8s.ts");
  const { accountDir } = await import("../../foldrun-core/src/store.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-levels-"));
  const save = { data: process.env.FOLDRUN_DATA, disk: process.env.FOLDRUN_RUN_DISK_GIB, acct: process.env.FOLDRUN_ACCOUNT_DISK_GIB };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_DISK_GIB = "100";
  process.env.FOLDRUN_ACCOUNT_DISK_GIB = "50";
  try {
    const ws = path.join(accountDir("acme"), "workspaces", "desk");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\ncompute: { vcpu: 3, disk: 30Gi }\n---\n");
    const l = await levelLimits("acme", "desk", { vcpu: 1, memGiB: 2, diskGiB: null });
    assert.equal(l.budgetDiskGiB, 100);
    assert.equal(l.accountDiskGiB, 50);
    assert.deepEqual([l.workspaceVcpu, l.workspaceGiB, l.workspaceDiskGiB], [3, 0, 30]);
    assert.deepEqual([l.runVcpu, l.runGiB, l.runDiskGiB], [1, 2, 0]);
  } finally {
    for (const [k, v] of [["FOLDRUN_DATA", save.data], ["FOLDRUN_RUN_DISK_GIB", save.disk], ["FOLDRUN_ACCOUNT_DISK_GIB", save.acct]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the quiet room look names the workspace's cap when the workspace is full", async () => {
  const { roomCheckK8s } = await import("../src/run-k8s.ts");
  const { accountDir } = await import("../../foldrun-core/src/store.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-roomlook-"));
  const fake = path.join(root, "kubectl");
  const { ACCOUNT_LABEL, accountSegment } = await import("../src/account-pod.ts");
  const { WORKSPACE_LABEL } = await import("../src/pod-room.ts");
  const { RUN_LABEL } = await import("../../foldrun-core/src/run-container.ts");
  const pods = { items: [{ metadata: { labels: { [RUN_LABEL]: "other", [ACCOUNT_LABEL]: accountSegment("acme")!, [WORKSPACE_LABEL]: "desk" } }, status: { phase: "Running" }, spec: { containers: [{ resources: { limits: { memory: "1Gi", cpu: "2" } } }] } }] };
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s' '${JSON.stringify(pods)}'\n`, { mode: 0o755 });
  const save = { data: process.env.FOLDRUN_DATA, kc: process.env.FOLDRUN_KUBECTL };
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_KUBECTL = fake;
  try {
    const ws = path.join(accountDir("acme"), "workspaces", "desk");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\ncompute: { vcpu: 2 }\n---\n");
    const why = await roomCheckK8s({ tenant: "acme", workspace: "desk", runId: "run-x", since: new Date().toISOString(), cpus: 1, memGiB: 1, diskGiB: 1 });
    // Older core readers classify room refusals by the literal scope name.
    assert.equal(why, "2 of this workspace's 2 vCPU is held by its running steps and this one needs 1");
    const ok = await roomCheckK8s({ tenant: "acme", workspace: "elsewhere", runId: "run-y", since: new Date().toISOString(), cpus: 1, memGiB: 1, diskGiB: 1 });
    assert.equal(ok, null, "another workspace of the account is not held by desk's pool");
  } finally {
    for (const [k, v] of [["FOLDRUN_DATA", save.data], ["FOLDRUN_KUBECTL", save.kc]] as const) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 27 Oct 2026: production's Karpenter must not consolidate a node from under
// a running step. Run pods carry the annotation; nothing else is touched.
test("a run pod asks Karpenter not to disrupt it", () => {
  const pod = runPodManifest("p", "img", "run-x", "small", undefined, "acme", false, false) as { metadata: { annotations?: Record<string, string> } };
  assert.deepEqual(pod.metadata.annotations, { "karpenter.sh/do-not-disrupt": "true" });
});

// 27 Oct 2026: on a node Karpenter has just added, the image is pulled after
// the pod is placed. Placed 100 s into the first window, it gets the 80 s
// left of a full window from placement — it used to fail at 180 s from
// creation. Placed at once and still not Ready fails, as before (above).
test("a pod placed late in its first window gets the rest of a full window from placement", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-firstwin-"));
  const log = path.join(tmp, "waits");
  const fakeKc = path.join(tmp, "kubectl");
  fs.writeFileSync(log, "");
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs');const a=process.argv.slice(2);const j=a.join(' ');\n" +
    `const l=${JSON.stringify(log)};\n` +
    "if(a[0]==='wait'){fs.appendFileSync(l,a.find(x=>x.startsWith('--timeout='))+'\\n');const n=fs.readFileSync(l,'utf8').trim().split('\\n').length;process.exit(n>=2?0:1);}\n" +
    "if(a[0]==='get'&&a[1]==='pod'&&j.includes('json'))process.stdout.write(JSON.stringify({status:{phase:'Pending',conditions:[{type:'PodScheduled',status:'True',lastTransitionTime:new Date(Date.now()-100000).toISOString()}]}}));\n" +
    "else if(a[0]==='get'&&j.includes('json'))process.stdout.write('{\"items\":[]}');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),300);\n");
  fs.chmodSync(fakeKc, 0o755);
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");
  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:test");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_SEARCH_PER_ACCOUNT", undefined);
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);
  try {
    const outcome = await runStepInK8s({
      workspaceRoot: ws, libraryRoot: path.join(tmp, "no-library"), tenant: "acme",
      input: { agentRel: "agents/writer", prompt: "x", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, apis: [], scripts: [], runtime: null, consults: [], timeoutSec: 180 },
      env: {}, test: false, size: "small",
      // Stop once Ready, before anything is staged in.
      stopRequested: () => fs.readFileSync(log, "utf8").trim().split("\n").length >= 2,
      emit: () => {},
    }).catch((err: Error) => ({ status: "failed", reason: err.message }) as { status: string; reason?: string });
    assert.doesNotMatch(outcome.reason ?? "", /pod never became ready/);
    const waits = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.equal(waits[0], "--timeout=180s");
    const left = Number(/--timeout=(\d+)s/.exec(waits[1])![1]);
    assert.ok(left >= 75 && left <= 81, `the rest of a full window from placement: ${waits[1]}`);
  } finally {
    for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- FOL-46 follow-up (28 Oct): the browser pod starts beside the step pod too ----

test("FOL-46 browser: deferBrowser sets the browser address synchronously, names the step pod, and does NOT wait", async () => {
  const save = { b: process.env.FOLDRUN_BROWSER_PER_ACCOUNT, s: process.env.FOLDRUN_SEARCH_PER_ACCOUNT, i: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_BROWSER_PER_ACCOUNT = "1";
  process.env.FOLDRUN_SEARCH_PER_ACCOUNT = "0";
  process.env.FOLDRUN_RUN_ISOLATION = "k8s";
  try {
    const { browserWs } = await import("../src/browser-k8s.ts");
    let release: (u: string | null) => void = () => {};
    const slow = new Promise<string | null>((r) => { release = r; });
    let askedFor: { pod?: string } | undefined;
    const t = Date.now();
    const r = await accountServiceEnv({
      tenant: "acme",
      scripts: [{ name: "web" }],
      env: {},
      emit: () => {},
      deferBrowser: true,
      pod: "foldrun-run-abc",
      ensureBrowser: (_t, _l, o) => { askedFor = o; return slow; },
    });
    assert.ok(Date.now() - t < 500, "returned without waiting on the browser pod");
    assert.equal(r.env.FOLDRUN_BROWSER_WS, browserWs("acme"), "the address is the Service's, known before the pod is Ready");
    assert.ok(r.browserReady, "the ensure comes back to be awaited at the gate");
    assert.equal(r.searchReady, undefined);
    release("ws://whatever");
    const done = await r.browserReady!;
    assert.equal(done.url, "ws://whatever");
    assert.deepEqual(askedFor, { pod: "foldrun-run-abc" }, "the overlapping ensure names its step pod, so the pool counts the step once");
    // A test run still gets no browser at all.
    const test = await accountServiceEnv({ tenant: "acme", test: true, scripts: [{ name: "web" }], env: {}, emit: () => {}, deferBrowser: true, ensureBrowser: async () => assert.fail("a test run starts no browser pod") });
    assert.equal(test.env.FOLDRUN_BROWSER_WS, undefined);
    assert.equal(test.browserReady, undefined);
  } finally {
    for (const [k, v] of [["FOLDRUN_BROWSER_PER_ACCOUNT", save.b], ["FOLDRUN_SEARCH_PER_ACCOUNT", save.s], ["FOLDRUN_RUN_ISOLATION", save.i]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("FOL-46 browser: a slow browser pod BLOCKS go, and the whole wait is the credited wait", async () => {
  const { gateGoOnServices } = await import("../src/run-k8s.ts");
  const order: string[] = [];
  const browser = new Promise<{ url: string | null; readyAt: number }>((r) => setTimeout(() => { order.push("browser-ready"); r({ url: "ws://b", readyAt: Date.now() }); }, 40));
  const search = Promise.resolve({ url: "http://s", readyAt: Date.now() });
  const res = await gateGoOnServices({ search, browser }, async () => { order.push("go"); });
  assert.deepEqual(order, ["browser-ready", "go"]);
  assert.ok(res.waitMs >= 35, `the browser wait is in waitMs (credited out of billing): ${res.waitMs}`);
  assert.equal(billedTotalMs(10_000, res.waitMs), 10_000 - res.waitMs);
});

test("FOL-46 browser: services is stamped with the later of search's and the browser's own ready times", async () => {
  const { gateGoOnServices } = await import("../src/run-k8s.ts");
  let stamped = 0;
  const res = await gateGoOnServices(
    { search: Promise.resolve({ url: "http://s", readyAt: 1_000 }), browser: Promise.resolve({ url: "ws://b", readyAt: 2_500 }) },
    async () => {},
    { onReady: (at) => { stamped = at; } },
  );
  assert.equal(stamped, 2_500, "the browser came up last: its time, not gate arrival");
  await gateGoOnServices({ browser: Promise.resolve({ url: "ws://b", readyAt: 777 }) }, async () => {}, { onReady: (at) => { stamped = at; } });
  assert.equal(stamped, 777, "browser alone: its own time");
  assert.equal(res.failed, undefined);
});

test("FOL-46 browser: a search pool that cannot be had fails at once, without waiting on the browser", async () => {
  const { gateGoOnServices } = await import("../src/run-k8s.ts");
  let went = false;
  const never = new Promise<{ url: string | null; readyAt: number }>(() => {});
  const res = await gateGoOnServices({ search: Promise.resolve({ url: null, readyAt: Date.now() }), browser: never }, async () => { went = true; });
  assert.equal(res.failed, SEARCH_UNAVAILABLE);
  assert.equal(went, false);
});

test("FOL-46 browser: no browser pod → the step is put back as the inline path makes it, or given back; go only when put back", async () => {
  const { gateGoOnServices } = await import("../src/run-k8s.ts");
  const missing = () => Promise.resolve({ url: null, readyAt: Date.now() });
  let went = 0;
  const back = await gateGoOnServices({ browser: missing() }, async () => { went++; }, { browserUnavailable: async () => "go" });
  assert.equal(went, 1, "put back (address removed): go");
  assert.equal(back.again, undefined);
  const again = await gateGoOnServices({ browser: missing() }, async () => { went++; }, { browserUnavailable: async () => "again" });
  assert.equal(went, 1, "given back: go NEVER touched");
  assert.equal(again.again, true);
  // A stop that lands during the repair is still honored before go.
  let stop = false;
  const stopped = await gateGoOnServices({ browser: missing() }, async () => { went++; }, { stopped: () => stop, browserUnavailable: async () => { stop = true; return "go"; } });
  assert.equal(stopped.stopped, true);
  assert.equal(went, 1);
});

test("FOL-46 browser: a stop that lands while the browser is pending keeps go untouched", async () => {
  const { gateGoOnServices } = await import("../src/run-k8s.ts");
  let went = false;
  let stopped = false;
  const browser = new Promise<{ url: string | null; readyAt: number }>((r) => setTimeout(() => { stopped = true; r({ url: "ws://b", readyAt: Date.now() }); }, 25));
  const res = await gateGoOnServices({ browser }, async () => { went = true; }, { stopped: () => stopped });
  assert.equal(went, false);
  assert.equal(res.stopped, true);
  assert.equal(res.failed, undefined);
});

/** A stub kubectl for the browser drives: every call logged, and what a call
 *  reads on stdin kept — an apply's manifest as apply-<n>.json, the env the
 *  gate writes back as env-out.sh. */
function browserStub() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-fol46b-"));
  const callsLog = path.join(tmp, "kc-calls.log");
  const fakeKc = path.join(tmp, "kubectl");
  fs.writeFileSync(fakeKc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs'),path=require('path');const a=process.argv.slice(2);const dir=process.env.FAKE_KC_DIR;\n" +
    "fs.appendFileSync(path.join(dir,'kc-calls.log'),a.join(' ')+'\\n');\n" +
    "const j=a.join(' ');\n" +
    "if(a[0]==='get'&&j.includes('-o')&&j.includes('json'))process.stdout.write('{\"items\":[]}\\n');\n" +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    "let input='';process.stdin.on('data',(d)=>input+=d);\n" +
    "process.stdin.on('end',()=>{\n" +
    "  if(a[0]==='apply'){let n=0;while(fs.existsSync(path.join(dir,'apply-'+n+'.json')))n++;fs.writeFileSync(path.join(dir,'apply-'+n+'.json'),input);}\n" +
    "  if(j.includes('/opt/runner/job/env.sh'))fs.writeFileSync(path.join(dir,'env-out.sh'),input);\n" +
    "  process.exit(0);});process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),1500);\n");
  fs.chmodSync(fakeKc, 0o755);
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(path.join(ws, "agents/writer"), { recursive: true });
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
  fs.writeFileSync(path.join(ws, "agents/writer/agent.md"), "---\nname: writer\ndescription: writes\n---\n\nWrite.\n");
  const save: Record<string, string | undefined> = {};
  const set = (k: string, v: string | undefined) => { if (!(k in save)) save[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  set("FOLDRUN_KUBECTL", fakeKc);
  set("FAKE_KC_DIR", tmp);
  set("FOLDRUN_RUNNER_IMAGE", "foldrun-runner:full");
  set("FOLDRUN_SEARCH_PER_ACCOUNT", "0");
  set("FOLDRUN_BROWSER_PER_ACCOUNT", "1");
  set("FOLDRUN_RUN_ISOLATION", "k8s");
  set("FOLDRUN_RUNTIME_CACHE_ACCOUNT_CLASS", undefined);
  set("FOLDRUN_RUNTIME_CACHE_PVC", undefined);
  set("FOLDRUN_POLICY_FLOOR_MS", "0");
  return {
    tmp, ws, set,
    calls: () => (fs.existsSync(callsLog) ? fs.readFileSync(callsLog, "utf8") : ""),
    applied: () => fs.readdirSync(tmp).filter((f) => /^apply-\d+\.json$/.test(f)).sort().map((f) => JSON.parse(fs.readFileSync(path.join(tmp, f), "utf8"))),
    done: () => {
      for (const [k, v] of Object.entries(save)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

const webStep = (ws: string, tmp: string) => ({
  workspaceRoot: ws,
  libraryRoot: path.join(tmp, "no-library"),
  tenant: "acme",
  input: {
    agentRel: "agents/writer", prompt: "x", model: "haiku", systemPrompt: "s", allowed: [], mcpNames: [], mcpServers: {}, apis: [],
    scripts: [{ name: "web", galleryWeb: true as const, run: "account/tools/web/run.mjs", description: "web", args: {} }],
    runtime: null, consults: [], timeoutSec: 180,
  },
  env: {},
  test: false,
  size: "small" as const,
});

for (const during of ["get", "apply"] as const) {
  test(`a run ending during kubectl ${during} cannot start its step`, async () => {
    const { runFilePath } = await import("../../foldrun-core/src/store.ts");
    const stub = browserStub();
    try {
      stub.set("FOLDRUN_DATA", stub.tmp);
      stub.set("FOLDRUN_RUN_MEMORY_GIB", "128");
      stub.set("FOLDRUN_WORKSPACE", undefined);
      const runId = "run-ending";
      const record = runFilePath("acme", "ws", runId);
      fs.mkdirSync(path.dirname(record), { recursive: true });
      fs.writeFileSync(record, '{"status":"running"}');
      const fake = path.join(stub.tmp, "kubectl");
      fs.renameSync(fake, fake + "-stub");
      fs.writeFileSync(fake, `#!/bin/sh
if [ "$1" = "${during}" ]; then echo '{"status":"${during === "get" ? "completed" : "failed"}"}' > "${record}"; fi
exec "$0-stub" "$@"
`, { mode: 0o755 });
      const step = webStep(stub.ws, stub.tmp);
      const outcome = await runStepInK8s({
        ...step, input: { ...step.input, scripts: [] }, runId, emit: () => {},
        room: { key: runId + "#step", since: null, waiting: () => {}, mayDefer: () => true },
      });
      assert.equal(outcome.status, "failed");
      assert.match(outcome.reason ?? "", during === "get" ? /(stopped before|run ended)/ : /(stopped|run ended) as its sandbox/);
      assert.equal(stub.applied().length, during === "get" ? 0 : 1);
      if (during === "apply") assert.match(stub.calls(), /^delete pod\/foldrun-run-/m);
      assert.doesNotMatch(stub.calls(), /^(wait|exec) /m);
    } finally {
      stub.done();
    }
  });
}

const imageOf = (manifest: { spec?: { containers?: { image?: string }[] } }) => manifest.spec?.containers?.[0]?.image;

test("FOL-46 browser: no browser pod after the step pod exists, full image → the address is taken back out and the step goes, as inline", async () => {
  // As the inline path: a browser pool that cannot be had is not a failure;
  // the step runs Chromium itself. The pod is already the one the inline path
  // would have made (same image), so only FOLDRUN_BROWSER_WS comes back out of
  // the env.sh the pod sources at go. A stop raised the moment that rewrite
  // lands stops the step right there, so the stub never has to run a driver.
  const stub = browserStub();
  try {
    const events: { type: string; text: string }[] = [];
    let asked = 0;
    const outcome = await runStepInK8s(
      { ...webStep(stub.ws, stub.tmp), stopRequested: () => stub.calls().includes("cat > /opt/runner/job/env.sh"), emit: (type, text) => events.push({ type, text }) },
      { ensureBrowser: async () => { asked++; return null; } },
    );
    assert.equal(asked, 1, "one try: no second sandbox on the full image");
    assert.equal(stub.applied().length, 1);
    assert.equal(imageOf(stub.applied()[0]), "foldrun-runner:full");
    const envOut = fs.readFileSync(path.join(stub.tmp, "env-out.sh"), "utf8");
    assert.doesNotMatch(envOut, /FOLDRUN_BROWSER_WS/, "the browser address is gone from the env the step sources");
    assert.ok(events.some((e) => e.text === "browser: organization pod unavailable — the tool runs Chromium inside the step"), "the same line as inline");
    // The stop caught after the repair, before go.
    assert.match(outcome.reason ?? "", /stopped while its sandbox waited for its browser/);
    assert.doesNotMatch(stub.calls(), /touch .*\/opt\/runner\/job\/go/);
    assert.match(stub.calls(), /delete pod\/foldrun-run-[a-z0-9-]+/);
  } finally {
    stub.done();
  }
});

test("FOL-46 browser: no browser pod for a step put on slim to browse through it → that pod is deleted unused and the step starts again on full", async () => {
  // Inline, a missing browser pod puts this step on the full image (Chromium
  // in the step). Overlapped, the slim image was already chosen for the pod —
  // so the gate gives the pod back (go never touched), the finally deletes it,
  // and the second try awaits the browser first and lands on full. A stop
  // raised once the second pod is applied ends the drive there.
  const stub = browserStub();
  stub.set("FOLDRUN_RUNNER_SLIM_IMAGE", "foldrun-runner:slim");
  try {
    const events: { type: string; text: string }[] = [];
    const asks: ({ pod?: string } | undefined)[] = [];
    const outcome = await runStepInK8s(
      { ...webStep(stub.ws, stub.tmp), stopRequested: () => stub.applied().length >= 2, emit: (type, text) => events.push({ type, text }) },
      { ensureBrowser: async (_t, _l, o) => { asks.push(o); return null; } },
    );
    const applied = stub.applied();
    assert.equal(applied.length, 2, "two sandboxes");
    assert.equal(imageOf(applied[0]), "foldrun-runner:slim", "first: slim, to browse through the pod");
    assert.equal(imageOf(applied[1]), "foldrun-runner:full", "second: full, as the inline path chooses with no browser pod");
    assert.equal(asks.length, 2);
    assert.ok(asks[0]?.pod, "the first ensure overlapped (named its step pod)");
    assert.equal(asks[1], undefined, "the second was awaited inline, before the image was chosen");
    const calls = stub.calls();
    assert.doesNotMatch(calls, /touch .*\/opt\/runner\/job\/go/, "the first pod was never handed go");
    assert.ok((calls.match(/delete pod\/foldrun-run-/g) ?? []).length >= 2, "both pods deleted");
    assert.ok(events.some((e) => /starting the sandbox again/.test(e.text)));
    assert.match(outcome.reason ?? "", /stopped as its sandbox was being created/, "the second try's own outcome is the one returned");
  } finally {
    stub.done();
  }
});

test("FOL-46 browser: a stop raised while the browser is still pending → stopped, go never touched, pod deleted", async () => {
  const stub = browserStub();
  let stopped = false;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const poll = setInterval(() => {
    if (stub.calls().includes("tar x --no-same-owner")) { clearInterval(poll); stopped = true; release(); }
  }, 5);
  try {
    const outcome = await runStepInK8s(
      { ...webStep(stub.ws, stub.tmp), stopRequested: () => stopped, emit: () => {} },
      { ensureBrowser: async () => { await held; return "ws://browser"; } },
    );
    assert.match(outcome.reason ?? "", /stopped while its sandbox waited for its browser/, "the gate caught the stop");
    assert.doesNotMatch(stub.calls(), /touch .*\/opt\/runner\/job\/go/);
    assert.match(stub.calls(), /delete pod\/foldrun-run-[a-z0-9-]+/);
  } finally {
    clearInterval(poll);
    stub.done();
  }
});

test("a step that may ask a person gets deadlines with room for every wait (FOL-654)", async () => {
  const { stepDeadlineSec } = await import("../src/run-k8s.ts");
  const { ASK_PER_STEP } = await import("../../foldrun-core/src/operator.ts");
  assert.equal(stepDeadlineSec({ timeoutSec: 600, browserWaitSec: 300 }, 120), 1020);
  assert.equal(stepDeadlineSec({ timeoutSec: 600, browserWaitSec: 300, ask: { timeoutSec: 200, waitLeftSec: 400 } }, 120), 1120);
  assert.equal(stepDeadlineSec({}, 180), undefined, "no timeout, no deadline");
  assert.equal(stepDeadlineSec({ timeoutSec: 3600 }, 180), 3780);
  assert.equal(stepDeadlineSec({ timeoutSec: 3600, ask: { timeoutSec: 1800 } }, 120), 3600 + 1800 * ASK_PER_STEP + 120);
  const odd = stepDeadlineSec({ timeoutSec: 60, ask: { timeoutSec: 30.5 } }, 180)!;
  assert.ok(Number.isInteger(odd), "activeDeadlineSeconds takes whole seconds");
  assert.equal(odd, Math.ceil(60 + 30.5 * ASK_PER_STEP + 180));
  // FOL-654: the step's paid waiting left, not every question in full.
  assert.equal(stepDeadlineSec({ timeoutSec: 3600, ask: { timeoutSec: 24 * 3600, waitLeftSec: 1500 } }, 180), 3600 + 1500 + 180);
  assert.equal(stepDeadlineSec({ timeoutSec: 3600, ask: { timeoutSec: 1800, waitLeftSec: 0 } }, 120), 3720, "used up: no room for waiting");
});

test("FOL-708: a done line found only in a re-read brings the lines the stream missed with it — a command's exit line first", async () => {
  const log = [
    '{"e":"event","type":"info","text":"run: npm test","commandStarted":true}',
    '{"e":"event","type":"info","text":"run: the command exited 0","exitCode":0}',
    JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0 }),
    "",
  ].join("\n");
  const { out, events, errors } = await exitWatchRun({ log, doneFile: null });
  assert.equal(out.status, "completed", errors.join(" | "));
  const start = events.findIndex((e) => e.extra?.commandStarted === true);
  const exit = events.findIndex((e) => e.extra?.exitCode === 0);
  assert.ok(start >= 0 && exit > start, JSON.stringify(events));
  assert.equal(events.filter((e) => e.text === "run: npm test").length, 1, "each line once");
});

test("FOL-708: a resume whose checkpoint already passed the done line still settles on it, and replays no event (Codex r1)", async () => {
  const log = [
    '{"e":"event","type":"info","text":"run: npm test","commandStarted":true}',
    JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0 }),
    "",
  ].join("\n");
  const { out, events, errors } = await exitWatchRun({ log, doneFile: null, consumed: 2 });
  assert.equal(out.status, "completed", errors.join(" | "));
  assert.equal(events.filter((e) => e.text === "run: npm test").length, 0, "an applied event is not applied again");
});

test("FOL-708: a resume to a pod that already ended settles on the done line it had checkpointed (Codex r2)", async () => {
  const log = [
    '{"e":"event","type":"info","text":"run: npm test","commandStarted":true}',
    JSON.stringify({ e: "done", status: "completed", result: "ok", costUsd: 0 }),
    "",
  ].join("\n");
  const { out, events, errors } = await exitWatchRun({ log, doneFile: null, consumed: 2, ended: true });
  assert.equal(out.status, "completed", JSON.stringify(events.map((e) => e.type + ": " + e.text)));
  assert.equal(events.filter((e) => e.text === "run: npm test").length, 0, "an applied event is not applied again");
});

// FOL-743, 5 Dec 2026: a dev deploy rolled the worker while a step's pod waited for its browser pod. The pod's shell
// waits for /opt/runner/job/go, which only the driver that made it touches; the new driver re-attached ("0 lines
// already applied") and tailed an empty log for ten minutes. A resume that finds nothing consumed and no go starts
// the step again; a pod that did get go is re-attached to as before.
function resumeStub(phase: "Running" | "Pending", go: "present" | "absent") {
  const stub = browserStub();
  const kc = path.join(stub.tmp, "kubectl");
  fs.writeFileSync(kc,
    "#!/usr/bin/env node\n" +
    "const fs=require('fs'),path=require('path');const a=process.argv.slice(2);const dir=process.env.FAKE_KC_DIR;\n" +
    "fs.appendFileSync(path.join(dir,'kc-calls.log'),a.join(' ')+'\\n');\n" +
    "const j=a.join(' ');\n" +
    `if(a[0]==='get'&&j.includes('jsonpath={.status.phase}'))process.stdout.write('${phase}');\n` +
    `else if(a[0]==='get'&&j.includes('-o')&&j.includes('json'))process.stdout.write('{"status":{"phase":"${phase}"}}\\n');\n` +
    "else if(a[0]==='apply')process.stdout.write('pod/created\\n');\n" +
    `else if(a[0]==='exec'&&j.includes('go-present'))process.stdout.write('go-${go}\\n');\n` +
    "let input='';process.stdin.on('data',(d)=>input+=d);\n" +
    "process.stdin.on('end',()=>{\n" +
    "  if(a[0]==='apply'){let n=0;while(fs.existsSync(path.join(dir,'apply-'+n+'.json')))n++;fs.writeFileSync(path.join(dir,'apply-'+n+'.json'),input);}\n" +
    "  if(j.includes('/opt/runner/job/env.sh'))fs.writeFileSync(path.join(dir,'env-out.sh'),input);\n" +
    "  process.exit(0);});process.stdin.resume();\n" +
    "setTimeout(()=>process.exit(0),1500);\n");
  return stub;
}

for (const [phase, why] of [["Running", "its pod is up but was never handed go"], ["Pending", "its pod never got to run"]] as const) {
  test(`FOL-743: a resume with nothing consumed whose ${why} deletes that pod and starts the step again`, async () => {
    const stub = resumeStub(phase, "absent");
    try {
      const events: { type: string; text: string }[] = [];
      const outcome = await runStepInK8s(
        { ...webStep(stub.ws, stub.tmp), resume: { ref: "foldrun-run-held", consumed: 0 }, stopRequested: () => stub.calls().includes("cat > /opt/runner/job/env.sh"), emit: (type, text) => events.push({ type, text }) },
        { ensureBrowser: async () => null },
      );
      assert.ok(events.some((e) => /driver changed before the sandbox foldrun-run-held was told to start — starting the step again/.test(e.text)), events.map((e) => e.text).join(" | "));
      assert.match(stub.calls(), /delete pod\/foldrun-run-held/);
      assert.doesNotMatch(stub.calls(), /logs -f foldrun-run-held/, "never tailed the pod no one started");
      assert.equal(stub.applied().length, 1, "a new pod was made, as for a first start");
      assert.doesNotMatch(outcome.reason ?? "", /never started/, "the caller sees the new attempt's outcome, not the abandoned one's");
    } finally {
      stub.done();
    }
  });
}

test("a pending legacy sandbox can be cleaned up without starting a replacement", async () => {
  const stub = resumeStub("Pending", "absent");
  try {
    const problem = "config/removed-field: replace size: with compute:";
    const outcome = await runStepInK8s({
      ...webStep(stub.ws, stub.tmp),
      resume: { ref: "foldrun-run-held", consumed: 0 },
      startProblem: problem,
      emit: () => {},
    });
    assert.equal(outcome.reason, problem);
    assert.match(stub.calls(), /delete pod\/foldrun-run-held/);
    assert.equal(stub.applied().length, 0);
  } finally {
    stub.done();
  }
});

test("FOL-743: a resume whose pod did get go, or that already consumed output, is re-attached to as before", async () => {
  for (const { go, consumed } of [{ go: "present", consumed: 0 }, { go: "absent", consumed: 3 }] as const) {
    const stub = resumeStub("Running", go);
    try {
      const events: { type: string; text: string }[] = [];
      let tailed = false;
      await runStepInK8s(
        { ...webStep(stub.ws, stub.tmp), resume: { ref: "foldrun-run-held", consumed }, stopRequested: () => (tailed ||= /logs -f foldrun-run-held/.test(stub.calls())), emit: (type, text) => events.push({ type, text }) },
        { ensureBrowser: async () => null },
      );
      const beforeTail = stub.calls().split("logs -f foldrun-run-held")[0];
      assert.doesNotMatch(beforeTail, /delete pod\/foldrun-run-held/, `go ${go}, consumed ${consumed}: not deleted before it is tailed (the step's own cleanup comes at its end)`);
      assert.equal(stub.applied().length, 0, "no new pod");
      assert.ok(events.some((e) => /re-attached to foldrun-run-held/.test(e.text)), events.map((e) => e.text).join(" | "));
    } finally {
      stub.done();
    }
  }
});

test("a NotFound on stderr ends resume immediately, even for a stdout-only pod read", async () => {
  const stub = browserStub();
  try {
    fs.writeFileSync(path.join(stub.tmp, "kubectl"), `#!/bin/sh
echo "$*" >> "$FAKE_KC_DIR/kc-calls.log"
echo "Error from server (NotFound)" >&2
exit 1
`);
    const result = await runStepInK8s({
      ...webStep(stub.ws, stub.tmp), resume: { ref: "held", consumed: 1 }, emit: () => {},
    });
    assert.match(result.reason!, /sandbox gone/);
    assert.equal(result.ours, "pod_gone");
    assert.equal(stub.calls().match(/^get pod held /gm)?.length, 1, stub.calls());
  } finally { stub.done(); }
});

test("runner OOM is recorded before copy-out, even with a sidecar first and exit 128", async () => {
  const stub = browserStub();
  try {
    const pod = {
      spec: { containers: [{ name: "runner", resources: { limits: { memory: "1Gi" } } }] },
      status: { phase: "Failed", containerStatuses: [
        { name: "other", state: { terminated: { reason: "Completed" } } },
        { name: "runner", state: { terminated: { reason: "OOMKilled", exitCode: 128 } } },
      ] },
    };
    fs.writeFileSync(path.join(stub.tmp, "kubectl"), `#!/bin/sh
case "$*" in
  "get pod "*" -o json") echo '${JSON.stringify(pod)}' ;;
  "get pod "*"status.phase"*) echo Failed ;;
  *"tar -cf"*) echo copy >> "$FAKE_KC_DIR/kc-calls.log"; echo private_tar_error >&2; exit 1 ;;
esac
`);
    const trail: string[] = [];
    const result = await runStepInK8s({
      ...webStep(stub.ws, stub.tmp), resume: { ref: "held", consumed: 1 },
      emit: (_, text, extra) => {
        trail.push(text);
        if (extra?.browser?.kind === "browser.oom") {
          assert.equal(extra.browser.limitBytes, 2 ** 30);
          fs.appendFileSync(path.join(stub.tmp, "kc-calls.log"), "oom\n");
        }
      },
    });
    assert.equal(result.reason, "OOMKilled (exit 128)");
    assert.equal(stub.calls(), "oom\ncopy\n");
    assert.ok(trail.includes("the sandbox ran out of memory before its file changes could be copied back"));
    assert.doesNotMatch(trail.join(" "), /private_tar_error|copy-out failed/);
  } finally { stub.done(); }
});

test("a live browser may be offered to a person under the default capture: full (FOL-822)", () => {
  const web = [{ name: "web" }];
  const base = { waitSec: 300, variant: "full", test: false, env: {} as Record<string, string | undefined> };
  for (const capture of [undefined, "full", "metadata"]) {
    assert.equal(takeoverEligible({ ...base, input: { scripts: web, capture } as { scripts: { name: string }[] } }), true, `capture: ${capture}`);
  }
  assert.equal(takeoverEligible({ ...base, input: { scripts: [] } }), false, "no web tool");
  assert.equal(takeoverEligible({ ...base, input: { scripts: web }, env: { FOLDRUN_WEB_ACTIONS: "search,fetch" } }), false, "browse not allowed");
  assert.equal(takeoverEligible({ ...base, waitSec: 0, input: { scripts: web } }), false, "no paid wait left");
  assert.equal(takeoverEligible({ ...base, variant: "slim", input: { scripts: web } }), false, "slim image");
  assert.equal(takeoverEligible({ ...base, test: true, input: { scripts: web } }), false, "test run");
  assert.equal(takeoverEligible({ ...base, input: { scripts: web, command: "npm test" } }), false, "command step");
  for (const k of ["FOLDRUN_BROWSER_VIDEO", "FOLDRUN_BROWSER_VENDOR", "FOLDRUN_BROWSER_DENY", "FOLDRUN_BROWSER_EXTENSIONS"]) {
    assert.equal(takeoverEligible({ ...base, input: { scripts: web }, env: { [k]: "1" } }), false, k);
  }
  assert.equal(takeoverEligible({ ...base, input: { scripts: web }, env: { FOLDRUN_BROWSER_LIVE_VIEW: "0" } }), false, "live view off");
});

test("node disruption requires cluster evidence and excludes resource eviction", async () => {
  const { disrupted } = await import("../src/run-k8s.ts");
  const conditions = [{ type: "DisruptionTarget", status: "True", reason: "PreemptionByScheduler" }];
  assert.ok(disrupted({ conditions }));
  assert.ok(disrupted({ reason: "Shutdown" }));
  for (const reason of ["OOMKilled", "Evicted", "DeadlineExceeded"]) assert.equal(disrupted({ reason, conditions }), false);
  assert.equal(disrupted({ reason: "Error" }), false);
  assert.equal(disrupted({ conditions: [{ ...conditions[0], status: "False" }] }), false);
});
