// A real worker over a run whose first agent is held at a hook's question
// while the run itself is not parked. Run by held-start-worker.test.ts as its
// own process: a worker, once started, runs until its process ends.
//   node held-start-worker.fixture.ts restart|room
import fs from "node:fs";
import path from "node:path";

const root = process.env.FOLDRUN_DATA!;
const tenant = "held-start", workspace = "desk";
const ws = path.join(root, tenant, "workspaces", workspace);
for (const d of ["runs", "flows", "agents/a", "agents/b"]) fs.mkdirSync(path.join(ws, d), { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
fs.writeFileSync(path.join(ws, "flows/f.md"), "---\ntrigger: manual\n---\n\n1. [[a]] — x\n1. [[b]] — y\n");
for (const a of ["a", "b"]) fs.writeFileSync(path.join(ws, "agents", a, "agent.md"), `---\nname: ${a}\ndescription: d\n---\n\nWork.\n`);

const { registerPlatform } = await import("../../foldrun-core/src/platform.ts");
const { createFlowRun } = await import("../../foldrun-core/src/runner.ts");
const { decideApproval } = await import("../../foldrun-core/src/approvals.ts");
const { readRun, writeRun } = await import("../../foldrun-core/src/store.ts");
const { databaseEnabled, migrate, orm } = await import("../src/db.ts");
const { installPlatform } = await import("../src/index.ts");
const { enqueueResume, startWorker } = await import("../src/queue.ts");
if (databaseEnabled()) {
  await migrate();
  await orm()!.execute("TRUNCATE queue");
}
installPlatform();
const ran: string[] = [];
registerPlatform({
  isolation: {
    fake: async (x: any) => {
      ran.push(String(x.input.agentRel).split("/").pop()!);
      return { status: "completed", result: "ok", costUsd: 0 } as any;
    },
  } as any,
  sandboxResumable: () => false,
});

const step = (agent: string) => ({ agent, instruction: "x", group: 1, optional: false });
const run = createFlowRun(tenant, workspace, [step("a"), step("b")] as any, "f", "queued", [], null);
const now = new Date().toISOString();
const [a, b] = run.steps;
a.status = "awaiting-approval";
a.gate = { id: "hg-0123456789abcdef", kind: "hook", openedAt: now, asks: [{ hook: "gate", reason: "r", digest: "d" }] } as any;
run.drivenAt = now;
if (process.argv[2] === "room") {
  // b was put back for room: the run is queued, its job looks again later.
  run.status = "queued";
  run.parkedAt = now;
  b.status = "pending";
  b.roomWait = { since: now, cpus: 1, memGiB: 1, why: "full" } as any;
} else {
  // The worker driving b went away.
  run.status = "running";
  b.status = "running";
}
writeRun(tenant, workspace, run);
await enqueueResume(tenant, workspace, run.id);

const until = async (done: () => boolean) => {
  for (const end = Date.now() + 30_000; Date.now() < end && !done(); ) await new Promise((r) => setTimeout(r, 100));
};
const look = () => {
  const r = readRun(tenant, workspace, run.id)!;
  return { run: r.status, steps: r.steps.map((s) => s.status), ran: [...ran] };
};
startWorker();
await until(() => look().run === "awaiting-approval");
const parked = look();
let answered: ReturnType<typeof look> | null = null;
if (parked.run === "awaiting-approval") {
  await decideApproval(tenant, workspace, run.id, { decision: "approve", gate: a.gate!.id, by: "Ana", actor: { email: "ana@example.com", role: "editor" } } as any);
  await until(() => ["completed", "failed"].includes(look().run));
  answered = look();
}
if (databaseEnabled()) await orm()!.execute("TRUNCATE queue");
console.log("RESULT " + JSON.stringify({ parked, answered }));
process.exit(0);
