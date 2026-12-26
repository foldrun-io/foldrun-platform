// Every live-Postgres test file on a database of its own (`node --import` this, as `npm test` here and in
// foldrun-web does). Sharing one, 130 files took turns on live-db-lock.ts: most of the suite's last half hour was files
// waiting for each other (26 Dec 2026). The run's first such file migrates a template; each one copies it before it
// loads and points FOLDRUN_TEST_DATABASE_URL at the copy, so the lock, which is per URL, is free.
//
// And a file ends when its tests do: a pool's idle connections kept each of those processes, and its place among the
// files running, for 30 more seconds (run-events.test.ts: 34 s, 3 s now).
//
// A file that also uses the shared Redis keeps the shared database and its turn, as does one run without this
// (`node --test tests/x.test.ts`). A copy is dropped by a later file once its own process is gone.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import pg from "pg";

const url = process.env.FOLDRUN_TEST_DATABASE_URL;
// Once per test file: a process the file starts inherits its database, not this.
const first = process.env.NODE_TEST_CONTEXT !== undefined && !process.env.FOLDRUN_TEST_DB_CHOSEN;

// pg-pool's own allowExitOnIdle, for every pool a test file opens: a connection nobody is using holds no process open.
// Not on Node 22: its test runner does not keep the process up while a test waits (the dev build of 26 Dec 2026 lost
// 49 tests that way); from Node 24 it does.
if (process.env.NODE_TEST_CONTEXT !== undefined && Number(process.versions.node.split(".")[0]) >= 24) {
  const connect = pg.Pool.prototype.connect;
  pg.Pool.prototype.connect = function (...args) {
    this.options.allowExitOnIdle = true;
    return connect.apply(this, args);
  };
}

const alive = (/** @type {number} */ pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};
const at = (/** @type {string} */ name) => Object.assign(new URL(url), { pathname: `/${name}` });

/** Drops what runs and files that are gone left: `<base>_own<runner's pid>` and `…_<file's pid>`. */
async function sweep(c, base) {
  const { rows } = await c.query("SELECT datname FROM pg_database WHERE datname LIKE $1", [`${base.replace(/_/g, "\\_")}\\_own%`]);
  for (const { datname } of rows) {
    const pids = datname.slice(`${base}_own`.length).split("_").filter((x) => x !== "new").map(Number);
    if (pids.every((p) => p > 0) && !pids.every(alive)) await c.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`).catch(() => {});
  }
}

/** The run's migrated template. Made under another name and then renamed, so one half made is never copied; migrated
 *  in a process of its own, so nothing of the platform is loaded here before the test file sets its env. */
async function makeTemplate(c, template) {
  if ((await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [template])).rows.length) return;
  await c.query(`DROP DATABASE IF EXISTS "${template}_new" WITH (FORCE)`);
  await c.query(`CREATE DATABASE "${template}_new"`);
  const u = at(`${template}_new`);
  const env = { ...process.env, FOLDRUN_DATABASE_URL: `${u.protocol}//${u.username}@${u.host}${u.pathname}`, FOLDRUN_DATABASE_PASSWORD: decodeURIComponent(u.password) };
  delete env.NODE_TEST_CONTEXT;
  const db = JSON.stringify(new URL("../src/db.ts", import.meta.url).href);
  execFileSync(process.execPath, ["--input-type=module", "-e", `const { migrate } = await import(${db}); await migrate(); process.exit(0);`], { env, stdio: ["ignore", "ignore", "inherit"] });
  await c.query(`ALTER DATABASE "${template}_new" RENAME TO "${template}"`);
}

if (first) {
  process.env.FOLDRUN_TEST_DB_CHOSEN = "1";
  const text = url ? fs.readFileSync(process.argv[1], "utf8") : "";
  if (text.includes("FOLDRUN_TEST_DATABASE_URL") && !text.includes("FOLDRUN_TEST_REDIS_URL")) {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      const base = new URL(url).pathname.slice(1);
      const template = `${base}_own${process.ppid}`;
      await c.query("SELECT pg_advisory_lock(hashtext('live-db-own'))"); // one at a time: the template, and each copy of it
      await sweep(c, base);
      await makeTemplate(c, template);
      await c.query(`CREATE DATABASE "${template}_${process.pid}" TEMPLATE "${template}"`);
      process.env.FOLDRUN_TEST_DATABASE_URL = at(`${template}_${process.pid}`).href;
    } finally {
      await c.end();
    }
  }
}
