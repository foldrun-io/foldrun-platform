// Which kubectl to run, for everything here that drives a cluster.
//
// A test must never reach a real one. Run by `node --test` on a computer whose
// default cluster is production, a test with no stub asked for production's
// pods (27 Dec 2026), and the same code deletes them. So under the test runner
// the real kubectl is never started: `false` stands in for it and fails at
// once, as an unreachable cluster does. A test points FOLDRUN_KUBECTL at a
// stub; the end-to-end suite (`npm run k8s`) says it wants a cluster with
// FOLDRUN_K8S_E2E=1.

export function kubectl(): string {
  const inTest = process.env.NODE_TEST_CONTEXT && process.env.FOLDRUN_K8S_E2E !== "1";
  return process.env.FOLDRUN_KUBECTL ?? (inTest ? "false" : "kubectl");
}
