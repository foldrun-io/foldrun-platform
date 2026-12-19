// The install's people-files lock without a database (FOL-574): one lock for every process on the data
// folder, so the account delete (an operator's own process) and the web server never write the people files
// from reads taken around each other.
//
//   node --test tests/data-lock.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withDataLock } from "../src/data-lock.ts";

const LOCK_MODULE = fileURLToPath(new URL("../src/data-lock.ts", import.meta.url));

function withRoot(body: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-data-lock-"));
  const prev = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  return body(root).finally(() => {
    if (prev === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
}

// A process that adds 1 to a counter file `times` times, each a read, a pause and a write under the lock:
// without the lock, processes interleave and lose increments.
const counterScript = (times: number) => `
import fs from "node:fs";
import path from "node:path";
const { withDataLock } = await import(${JSON.stringify(LOCK_MODULE)});
const file = path.join(process.env.FOLDRUN_DATA, "counter");
for (let i = 0; i < ${times}; i++) {
  await withDataLock(async () => {
    const n = Number(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "0");
    await new Promise((r) => setTimeout(r, 2));
    fs.writeFileSync(file, String(n + 1));
  });
}
`;

function run(script: string, env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { env, stdio: ["ignore", "inherit", "inherit"] });
    p.on("error", reject);
    p.on("exit", (code) => resolve(code ?? -1));
  });
}

test("processes on the same data folder take turns: no increment is lost", async () => {
  await withRoot(async (root) => {
    const env = { ...process.env, FOLDRUN_DATA: root };
    const codes = await Promise.all([run(counterScript(15), env), run(counterScript(15), env), run(counterScript(15), env)]);
    assert.deepEqual(codes, [0, 0, 0]);
    assert.equal(fs.readFileSync(path.join(root, "counter"), "utf8"), "45");
      });
});

test("a holder that runs past the wait still runs to its end: the deadline bounds only the wait", async () => {
  await withRoot(async () => {
    const prev = process.env.FOLDRUN_DATA_LOCK_WAIT_MS;
    // The first take in a process loads node:sqlite and makes the lock file,
    // which on a busy machine alone outlasts a 100 ms wait (pre-push under
    // load, 11 Dec 2026): taken once before the short wait is set, so the
    // take under test is the holder's, not the module's first.
    await withDataLock(() => undefined);
    process.env.FOLDRUN_DATA_LOCK_WAIT_MS = "100";
    try {
      assert.equal(await withDataLock(() => new Promise((r) => setTimeout(() => r("done"), 300))), "done");
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_DATA_LOCK_WAIT_MS;
      else process.env.FOLDRUN_DATA_LOCK_WAIT_MS = prev;
    }
  });
});

test("a call inside a held lock runs straight through; calls in one process take turns", async () => {
  await withRoot(async () => {
    const order: string[] = [];
    const a = withDataLock(async () => {
      order.push("a");
      await withDataLock(() => order.push("a-nested"));
      await new Promise((r) => setTimeout(r, 20));
      order.push("a-end");
    });
    const b = withDataLock(() => order.push("b"));
    await Promise.all([a, b]);
    assert.deepEqual(order, ["a", "a-nested", "a-end", "b"]);
  });
});

// A process that takes the lock, says so, and holds it until killed, parked on a promise nothing references
// and collecting its garbage over and over: a held lock's handle must not be collected (and closed, letting
// go of the lock) while its holder runs. Node 24 did that in CI.
const holderScript = `
const { withDataLock } = await import(${JSON.stringify(LOCK_MODULE)});
await withDataLock(async () => {
  gc();
  process.stdout.write("held\\n");
  await new Promise(() => setInterval(() => gc(), 20)); // until killed
});
`;

async function holder(root: string) {
  const p = spawn(process.execPath, ["--no-warnings", "--expose-gc", "--input-type=module", "-e", holderScript], { env: { ...process.env, FOLDRUN_DATA: root }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve) => p.stdout!.once("data", () => resolve()));
  return p;
}

test("a holder that dies, however it dies, lets go: no waiting for a timeout", async () => {
  await withRoot(async (root) => {
    const h = await holder(root);
    try {
      let done = false;
      const p = withDataLock(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(done, false, "waits while the holder lives");
      h.kill("SIGKILL");
      const t0 = Date.now();
      await p;
      assert.equal(done, true);
      assert.ok(Date.now() - t0 < 2_000);
    } finally {
      h.kill("SIGKILL"); // a failure above must not leave it holding, or the file never ends
    }
  });
});

test("a live holder is never overtaken: the caller is refused with a retryable error once its wait is up", async () => {
  await withRoot(async (root) => {
    const h = await holder(root);
    const prev = process.env.FOLDRUN_DATA_LOCK_WAIT_MS;
    process.env.FOLDRUN_DATA_LOCK_WAIT_MS = "300";
    try {
      let ran = false;
      await assert.rejects(
        () => withDataLock(() => {
          ran = true;
        }),
        (err: Error & { status?: number }) => err.status === 503,
      );
      assert.equal(ran, false, "never run late");
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_DATA_LOCK_WAIT_MS;
      else process.env.FOLDRUN_DATA_LOCK_WAIT_MS = prev;
      h.kill("SIGKILL");
    }
  });
});

test("a call queued in this process behind a slow one is refused once its wait is up, not run late", async () => {
  await withRoot(async () => {
    const prev = process.env.FOLDRUN_DATA_LOCK_WAIT_MS;
    try {
      let slowDone = false;
      // The slow call holds the lock before the short wait is set: on a busy
      // machine, taking even a free lock can outlast 200 ms, and the call
      // under test is the one queued behind it, not this one.
      let held!: () => void;
      const holding = new Promise<void>((r) => (held = r));
      const slow = withDataLock(() => {
        held();
        return new Promise((r) => setTimeout(r, 800));
      }).then(() => (slowDone = true));
      await holding;
      process.env.FOLDRUN_DATA_LOCK_WAIT_MS = "200";
      let ran = false;
      const late = withDataLock(() => {
        ran = true;
      });
      await assert.rejects(late, (err: Error & { status?: number }) => err.status === 503);
      assert.equal(slowDone, false, "told at its deadline, while the call ahead still holds the lock");
      await slow;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(ran, false, "and never run after it");
    } finally {
      if (prev === undefined) delete process.env.FOLDRUN_DATA_LOCK_WAIT_MS;
      else process.env.FOLDRUN_DATA_LOCK_WAIT_MS = prev;
    }
  });
});

test("unlocked membership lookups see a committed change before file installation", () => withRoot(async root => {
  const person = { id: "first", email: "first@example.test", tenant: "team", createdAt: "2026-01-01", owner: true };
  fs.writeFileSync(path.join(root, ".membership-change.json"), JSON.stringify({ users: JSON.stringify([person]), invites: "[]" }));
  assert.equal((await (await import("../src/in-process-trust.ts")).everyoneNow())[0]?.id, person.id);
  assert.equal(await (await import("../src/webhook-deliveries.ts")).ownerLoginEmail("team"), person.email);
  assert.equal(await (await import("../src/member-payer.ts")).memberIdOf("team", person.email), person.id);
  assert.equal((await (await import("../src/shared-agent.ts")).sharedMember("team", "desk", person.id))?.email, person.email);
}));
