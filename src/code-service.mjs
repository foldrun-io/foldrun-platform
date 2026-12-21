#!/usr/bin/env node
// The code service (FOL-303, code_run): one call of untrusted code, in a pod
// of its own on the slim runner image, under gVisor, with no network at all.
//
// Many calls, each once (code_execution compatibility, gap 2): the worker
// makes the pod and sends it calls, each with an id of its own. An id the pod
// has already seen is refused (409), so a retry can never run a call twice —
// what D2's "one call per pod" protected, kept per call. A worker that sends
// one call and deletes the pod (today's code_run) works as before.
//
// Who may call: only the worker that made the pod. FOLDRUN_CODE_TOKEN_ID is
// the SHA-256 of a token only that worker holds; a call whose
// x-foldrun-code-token does not hash to it is refused. The pod's network
// policy (code-pods.ts) admits only the worker and lets nothing out — no
// DNS, no cluster service, no metadata address.
//
// The wire, one call:
//   POST /call   x-foldrun-code-token: <token>   body: JSON, one of
//     { id, command: "<bash script>", timeout_s, output?: {count, bytes} }            (op bash, implied)
//     { id, op: "view", path, view_range?: [start, end] }    (end -1: to the end)
//     { id, op: "create", path, file_text }
//     { id, op: "str_replace", path, old_str, new_str }
//   → anything but 200: the call did not start
//   → 200, NDJSON: {t:"start", at} · {t:"out"|"err", d} · optional
//     {t:"output", name, d} (one per file, base64) · {t:"exit", code,
//     signal, timed_out, secs, out_bytes, err_bytes}, or {t:"not_started"}
//     when the process never came to be. A file op answers {t:"start"} ·
//     {t:"file", r} or {t:"file_error", code, message} · {t:"exit"} (code 0,
//     or 1 on its error), so the worker times and reads every call the same way.
//     `secs` is the pod's own count, shown
//     only: what is charged is the WORKER's clock, from this "start" to this
//     "exit" (the command shares the pod and could stop this program, so
//     nothing this program says decides a price). A stream that ends without
//     "exit" was cut off.
//
// A file op's path is the work directory's (relative paths resolve there) or
// /tmp's: nothing else, no `..` out, and no symlink that leads out of them.
// Text files only (UTF-8, no NUL); str_replace follows core's Edit
// (engine-tools.ts applyEdits, strict): the old text must be there exactly
// once, overlaps counted, and differ from the new.
//
// The execution budget starts when the command starts (D4): the pod's own
// start-up never uses it. Output is capped as it is read (D7): past the cap
// it is counted, not kept.
//
// Runs on the runner image's Node, no packages of its own.

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const PORT = Number(process.env.FOLDRUN_CODE_PORT) || 3200;
const TOKEN_ID = (process.env.FOLDRUN_CODE_TOKEN_ID ?? "").trim().toLowerCase();
const WORK = process.env.FOLDRUN_CODE_WORK || "/work";
/** The longest a command may run, whatever a call asks (the worker's own ceiling, plus none). */
const TIMEOUT_MAX_S = Number(process.env.FOLDRUN_CODE_TIMEOUT_MAX_S) || 900;
// A container's pod (code_execution): what a command starts in the background lives on to the next call (owner,
// 16 Dec 2026) and ends with the pod. A one-call pod (code_run) ends the command's whole process group.
const KEEP_PROCS = process.env.FOLDRUN_CODE_KEEP_PROCS === "1";
/** After the shell exits, how long its pipes may still drain before the call ends (a background process holding them). */
const DRAIN_MS = 250;
/** The worst JSON escaping of the gateway's 64 KiB command (6 bytes a byte, "\u0000") with room to spare: the pod
 *  never refuses a script the gateway accepted and held a price for. */
const BODY_MAX = 512 * 1024;
/** Each stream kept up to this; the rest counted, never sent. */
export const STREAM_MAX = Number(process.env.FOLDRUN_CODE_STREAM_MAX) || 100 * 1024;
/** The largest file `view` reads (past it: view_range or bash). */
export const VIEW_FILE_MAX = 10 * 1024 * 1024;
/** Call ids this pod has answered or is answering: each runs once. */
const seen = new Set();
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** One call at a time: an edit never races a command in the same pod (Codex review). The worker sends one at a time. */
let busy = false;

const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");

export function tokenMatches(token, id = TOKEN_ID) {
  if (!id || typeof token !== "string" || !/^[A-Za-z0-9_-]{16,}$/.test(token)) return false;
  const a = Buffer.from(sha256(token), "hex");
  const b = Buffer.from(id, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The environment the command runs with: a fixed base and nothing from the
 *  call — no proxy, no token, no variable that steers a program. */
export function commandEnv(work = WORK) {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: path.join(work, "home"),
    TMPDIR: path.join(work, "tmp"),
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

/** On every answer to a call: the worker counts an answer as this pod's word only with it (another service at a
 *  reused address never sends it). */
const MARK = { "x-foldrun-code-service": "1" };

function refuse(res, status, message) {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", ...MARK });
  res.end(JSON.stringify({ error: { type: "code", message } }));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > BODY_MAX) throw Object.assign(new Error(`a call is at most ${BODY_MAX} bytes`), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function call(req, res, opts) {
  if (!tokenMatches(String(req.headers["x-foldrun-code-token"] ?? ""), opts.tokenId)) return refuse(res, 403, "code service: this pod serves another job");
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return refuse(res, err.status ?? 400, `code service: ${err.status ? err.message : "the body is JSON {id, op, …}"}`);
  }
  const id = body?.id;
  if (typeof id !== "string" || !ID_RE.test(id)) return refuse(res, 400, "code service: id is 1-128 of A-Z a-z 0-9 _ . : -");
  if (seen.has(id)) return refuse(res, 409, "code service: this call id has been answered");
  if (busy) return refuse(res, 409, "code service: another call is running in this pod");
  const op = body?.op ?? "bash";
  if (op !== "bash" && !FILE_OPS.has(op)) return refuse(res, 400, "code service: op is bash, view, create or str_replace");
  const work = opts.work ?? WORK;
  if (op !== "bash") {
    seen.add(id);
    busy = true;
    try {
      return await fileCall(res, op, body, { work, tmp: opts.tmp ?? "/tmp", streamMax: opts.streamMax ?? STREAM_MAX });
    } finally {
      busy = false;
    }
  }
  const command = body?.command;
  const timeoutS = Number(body?.timeout_s);
  if (typeof command !== "string" || !command || command.includes("\0")) return refuse(res, 400, "code service: command is a non-empty string");
  if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > (opts.timeoutMaxS ?? TIMEOUT_MAX_S)) return refuse(res, 400, "code service: timeout_s is a whole number of seconds within the limit");
  seen.add(id);
  busy = true;
  try {
    return await bashCall(req, res, opts, command, timeoutS, work, id, body.output);
  } finally {
    busy = false;
  }
}

// https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool
// Each bash call publishes only its own fresh directory's top level. Pin the directory
// on Linux so even a background process replacing it cannot redirect the scan.
function sendOutputs(dir, fd, limits, send) {
  const root = process.platform === "linux" ? `/proc/self/fd/${fd}` : dir;
  let left = limits.bytes;
  let slots = limits.count;
  const entries = fs.opendirSync(root);
  try {
    for (let scanned = 0; scanned < 4096 && slots > 0; scanned++) {
      const entry = entries.readSync();
      if (!entry) break;
      if (!entry.isFile()) continue;
      let file;
      try {
        file = fs.openSync(path.join(root, entry.name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > left) continue;
        const bytes = Buffer.alloc(stat.size + 1);
        let n = 0;
        while (n < bytes.length) {
          const got = fs.readSync(file, bytes, n, bytes.length - n, null);
          if (!got) break;
          n += got;
        }
        if (n !== stat.size) continue;
        send({ t: "output", name: entry.name, d: bytes.subarray(0, n).toString("base64") });
        left -= n;
        slots--;
      } catch { /* disappeared or unreadable */ }
      finally { if (file !== undefined) fs.closeSync(file); }
    }
  } finally { entries.closeSync(); }
}

async function bashCall(req, res, opts, command, timeoutS, work, id, output) {
  let dir;
  let fd;
  try {
    scratch(work);
  } catch {
    seen.delete(id); // nothing ran: the same id may be sent again
    return refuse(res, 503, "code service: its scratch space is not writable");
  }
  // A full or read-only work directory must still allow a recovery command.
  if (output) {
    try {
      dir = fs.mkdtempSync(path.join(work, ".output-"));
      fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    } catch { dir = undefined; }
  }
  res.writeHead(200, { "content-type": "application/x-ndjson", ...MARK });
  const send = (o) => { if (!res.destroyed) res.write(JSON.stringify(o) + "\n"); };
  const notStarted = (why) => {
    if (fd !== undefined) fs.closeSync(fd);
    // Never started: said as a start-failure with no time, so the worker charges it nothing, and its id is free again.
    seen.delete(id);
    send({ t: "not_started", why });
    res.end();
  };
  let child;
  try {
    child = spawn("/bin/bash", ["-c", command], { cwd: work, env: { ...commandEnv(work), OUTPUT_DIR: dir }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    return notStarted(err?.code ?? "error");
  }
  // "start" only once the process exists (its spawn event): a spawn that fails
  // reports through `error` first and is a start failure, never a run.
  const spawned = await new Promise((ok) => {
    child.once("spawn", () => ok(true));
    child.once("error", () => ok(false));
  });
  if (!spawned) return notStarted("spawn_failed");
  const t0 = process.hrtime.bigint();
  send({ t: "start", at: Date.now() });
  const bytes = { out: 0, err: 0 };
  const pass = (t) => (d) => {
    const before = bytes[t];
    bytes[t] += d.length;
    if (before >= (opts.streamMax ?? STREAM_MAX)) return;
    const keep = d.subarray(0, Math.max(0, (opts.streamMax ?? STREAM_MAX) - before));
    if (keep.length) send({ t, d: keep.toString("base64") });
  };
  child.stdout.on("data", pass("out"));
  child.stderr.on("data", pass("err"));
  let timedOut = false;
  const keepProcs = opts.keepProcs ?? KEEP_PROCS;
  // The whole process group goes on a timeout or a caller gone, and (one-call pods) at the end: what the command
  // started does not outlive it there.
  const kill = () => {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutS * 1000);
  // The worker gone (a cancel, a lost connection): the command stops.
  res.on("close", () => { if (child.exitCode === null && child.signalCode === null) kill(); });
  const end = await new Promise((ok) => {
    let done = false;
    const fin = (code, signal) => { if (!done) { done = true; ok({ code, signal }); } };
    child.on("error", () => fin(null, null));
    child.on("close", (code, signal) => fin(code, signal));
    // In a container the call ends when the shell does: a background process still holding its pipes is not waited
    // for past a short drain, then its pipes are cut (it should send its output to a file).
    if (keepProcs) child.on("exit", (code, signal) => {
      // The command is over: its timeout no longer applies (it would kill what it left running).
      clearTimeout(timer);
      setTimeout(() => fin(code, signal), DRAIN_MS).unref?.();
    });
  });
  clearTimeout(timer);
  if (!keepProcs || timedOut) kill();
  child.stdout.destroy();
  child.stderr.destroy();
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  try {
    if (fd !== undefined && !timedOut) sendOutputs(dir, fd, output, send);
  } catch { /* a command can remove its output directory */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  send({ t: "exit", code: end.code, signal: end.signal, timed_out: timedOut, secs, out_bytes: bytes.out, err_bytes: bytes.err });
  res.end();
}

// ---------------------------------------------------------------- file ops

const FILE_OPS = new Set(["view", "create", "str_replace"]);
const CUT_MARK = "… [line cut]";
const CUT_MARK_BYTES = Buffer.byteLength(CUT_MARK, "utf8");

class FileOpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const bad = (message) => new FileOpError("invalid_tool_input", message);

/** No lone UTF-16 surrogate: what JSON can carry but a UTF-8 file cannot keep (Codex review). */
const wellFormed = (t) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t);

const inside = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real path of `p`'s nearest existing ancestor (itself included), and
 *  the rest of the path past it. */
function realAncestor(p) {
  let cur = p;
  const rest = [];
  for (;;) {
    try {
      return { real: fs.realpathSync(cur), rest };
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      // There but not resolvable: a link to nothing. Never written over as if it were absent (Codex review).
      let linked = false;
      try { linked = fs.lstatSync(cur).isSymbolicLink(); } catch {}
      if (linked) throw bad("path goes through a link to a missing file");
      const up = path.dirname(cur);
      if (up === cur) throw err;
      rest.unshift(path.basename(cur));
      cur = up;
    }
  }
}

/** A file op's path, held to the work directory or /tmp. Relative paths are
 *  the work directory's. Lexically inside a root, and its real path (every
 *  symlink followed, as far as it exists) inside the same root's real path. */
export function resolveOpPath(raw, roots) {
  if (typeof raw !== "string" || !raw || raw.includes("\0") || !wellFormed(raw)) throw bad("path is a non-empty string of well-formed text");
  // path.resolve folds `..` before links are followed and drops a trailing slash, which is not what the file system
  // (or bash) would do: such paths are refused rather than read another way (Codex review).
  if (raw.split("/").includes("..")) throw bad("path may not hold `..`: name the file directly");
  if (raw.endsWith("/") || raw === "." || raw.endsWith("/.")) throw bad("path names a file, not a folder: no trailing / or /.");
  if (raw.split("/").some((c) => Buffer.byteLength(c, "utf8") > 255)) throw bad("a name in the path is too long (255 bytes at most)");
  const abs = path.resolve(roots.work, raw);
  const root = [roots.work, roots.tmp].find((r) => inside(path.resolve(r), abs));
  if (!root) throw bad(`path must be inside ${roots.work} or ${roots.tmp}`);
  const realRoot = fs.realpathSync(root);
  const { real, rest } = realAncestor(abs);
  const target = path.join(real, ...rest);
  if (!inside(realRoot, target)) throw bad("path leads outside the work directory through a link");
  return target;
}

function readText(file, max) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") throw new FileOpError("file_not_found", "the file does not exist");
    throw err;
  }
  if (st.isDirectory()) throw bad("path is a directory: list it with bash (ls)");
  if (!st.isFile()) throw bad("path is not a regular file");
  if (st.size > max) throw bad(`the file is ${st.size} bytes, more than ${max}: read part of it with bash`);
  const buf = fs.readFileSync(file);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf); // a BOM is kept: an edit changes only what it names
  } catch {
    throw bad("not a UTF-8 text file: read it with bash");
  }
  if (text.includes("\0")) throw bad("not a text file (it holds NUL bytes): read it with bash");
  return text;
}

/** Write through a temporary file in the same directory, then rename: a cut write never leaves half a file. */
function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A short name of its own: a long file name plus a suffix could pass the file system's 255-byte limit.
  const tmp = path.join(path.dirname(file), `.fr-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    let mode = 0o644;
    try { mode = fs.statSync(file).mode & 0o777; } catch {}
    fs.writeFileSync(tmp, text, { mode });
    fs.chmodSync(tmp, mode); // the umask applied at creation: an edit keeps the file's own permissions
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

const splitLines = (t) => {
  if (t === "") return [];
  const l = t.split("\n");
  if (l[l.length - 1] === "") l.pop();
  return l;
};

/** Where `needle` starts in `hay`: none, its one place, or "many" (overlaps counted, core's onceExactly; the search
 *  stops at the second, so a repetitive file never costs more than two finds). */
function onePlace(hay, needle) {
  const at = hay.indexOf(needle);
  if (at < 0) return null;
  return hay.indexOf(needle, at + 1) < 0 ? at : "many";
}

/** One file op, run. Its result is shaped as Anthropic's
 *  text_editor_code_execution_{view,create,str_replace}_result, less `type`. */
export function runFileOp(op, body, roots, streamMax = STREAM_MAX) {
  for (const k of Object.keys(body ?? {})) {
    const allowed = { view: ["id", "op", "path", "view_range"], create: ["id", "op", "path", "file_text"], str_replace: ["id", "op", "path", "old_str", "new_str"] }[op];
    if (!allowed.includes(k)) throw bad(`${k} is not a field of ${op}`);
  }
  const file = resolveOpPath(body.path, roots);
  if (op === "view") {
    const text = readText(file, VIEW_FILE_MAX);
    // Lines are found by scanning, and only the ones shown are kept: a file of ten million empty lines never becomes
    // an array of ten million strings (Codex review).
    let breaks = 0;
    for (let k = text.indexOf("\n"); k >= 0; k = text.indexOf("\n", k + 1)) breaks++;
    const total = text === "" ? 0 : breaks + (text.endsWith("\n") ? 0 : 1);
    let from = 1;
    let to = total;
    if (body.view_range !== undefined) {
      const r = body.view_range;
      if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => Number.isInteger(n))) throw bad("view_range is [start, end], whole numbers, 1-indexed; end -1 reads to the end");
      from = r[0];
      to = r[1] === -1 ? total : r[1];
      if (from < 1 || (total > 0 && from > total) || to < from || to > total) throw bad(`view_range [${r[0]}, ${r[1]}] is outside the file's ${total} lines`);
    }
    // Whole lines up to the stream cap: what is shown is said by start_line and num_lines.
    const shown = [];
    let size = 0;
    let at = 0;
    for (let n = 1; n < from; n++) at = text.indexOf("\n", at) + 1;
    for (let i = from; i <= to; i++) {
      const nl = text.indexOf("\n", at);
      const l = text.slice(at, nl < 0 ? text.length : nl);
      at = nl + 1;
      const add = Buffer.byteLength(l, "utf8") + (shown.length ? 1 : 0);
      if (size + add > streamMax) {
        if (!shown.length) throw bad(`line ${i} is longer than ${streamMax} bytes: read it with bash (head -c, cut)`);
        break;
      }
      shown.push(l);
      size += add;
    }
    return { file_type: "text", content: shown.join("\n"), num_lines: shown.length, start_line: total ? from : 0, total_lines: total };
  }
  if (op === "create") {
    if (typeof body.file_text !== "string") throw bad("file_text is the file's whole content");
    if (body.file_text.includes("\0")) throw bad("file_text holds a NUL byte");
    if (!wellFormed(body.file_text)) throw bad("file_text holds a lone surrogate: it is not well-formed text");
    let existed = false;
    try {
      const st = fs.statSync(file);
      if (st.isDirectory()) throw bad("path is a directory");
      if (!st.isFile()) throw bad("path is not a regular file");
      existed = true;
    } catch (err) {
      if (err instanceof FileOpError) throw err;
      if (err?.code !== "ENOENT") throw err;
    }
    writeText(file, body.file_text);
    return { is_file_update: existed };
  }
  // str_replace
  const { old_str: from, new_str: to } = body;
  if (typeof from !== "string" || !from) throw bad("old_str is the exact text to replace, not empty");
  if (typeof to !== "string") throw bad("new_str is the text to put in its place");
  if (from === to) throw bad("old_str and new_str are the same");
  if (to.includes("\0")) throw bad("new_str holds a NUL byte");
  if (!wellFormed(from) || !wellFormed(to)) throw bad("old_str and new_str are well-formed text: no lone surrogate");
  const text = readText(file, VIEW_FILE_MAX);
  const at = onePlace(text, from);
  if (at === null) throw bad("old_str was not found in the file: view it and copy the text exactly");
  if (at === "many") throw bad("old_str occurs more than once: add surrounding lines so it matches once");
  const after = text.slice(0, at) + to + text.slice(at + from.length);
  // The whole lines the change touches, from the file's own line boundaries: from the start of the match's line to the
  // end of the line it ends in. A match that ends at a line break stays there only when the new text does too (or is
  // empty and the match began its line); otherwise what follows on that line joins the new text and is part of the change.
  // At offset 0 lastIndexOf would clamp its -1 to 0 and find a leading newline: the line start is 0 there.
  const ls = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const end = at + from.length;
  // An empty new text removes whole lines only when the match began a line; mid-line, the next line joins it.
  let le;
  if (end > ls && text[end - 1] === "\n" && (to.endsWith("\n") || (to === "" && at === ls))) le = end;
  else {
    const n = text.indexOf("\n", end);
    le = n < 0 ? text.length : n + 1;
  }
  const oldLines = splitLines(text.slice(ls, le));
  const newLines = splitLines(after.slice(ls, le + to.length - from.length));
  let line = 1;
  for (let k = text.indexOf("\n"); k >= 0 && k < ls; k = text.indexOf("\n", k + 1)) line++;
  // The diff is bounded before the file is touched: whole lines up to the stream cap, a long line cut, the counts exact.
  const lines = [];
  let size = 0;
  for (const l of [...oldLines.map((x) => `-${x}`), ...newLines.map((x) => `+${x}`)]) {
    const left = streamMax - size;
    const whole = Buffer.byteLength(l, "utf8") <= left;
    if (!whole && left < CUT_MARK_BYTES + 2) break;
    const cut = whole ? l : `${Buffer.from(l, "utf8").subarray(0, left - CUT_MARK_BYTES - 1).toString("utf8").replace(/\uFFFD+$/, "")}${CUT_MARK}`;
    lines.push(cut);
    size += Buffer.byteLength(cut, "utf8") + 1;
  }
  writeText(file, after);
  return { old_start: line, old_lines: oldLines.length, new_start: line, new_lines: newLines.length, lines };
}

async function fileCall(res, op, body, o) {
  try {
    scratch(o.work);
  } catch {
    seen.delete(body.id); // nothing ran: the same id may be sent again
    return refuse(res, 503, "code service: its scratch space is not writable");
  }
  res.writeHead(200, { "content-type": "application/x-ndjson", ...MARK });
  const send = (m) => { if (!res.destroyed) res.write(JSON.stringify(m) + "\n"); };
  const t0 = process.hrtime.bigint();
  send({ t: "start", at: Date.now() });
  // The op runs synchronously: let the start frame go out first, so the worker's clock covers the work.
  await new Promise((ok) => setImmediate(ok));
  let code = 0;
  try {
    send({ t: "file", r: runFileOp(op, body, { work: o.work, tmp: o.tmp }, o.streamMax) });
  } catch (err) {
    code = 1;
    if (err instanceof FileOpError) send({ t: "file_error", code: err.code, message: err.message });
    else send(fsError(err));
  }
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  send({ t: "exit", code, signal: null, timed_out: false, secs, out_bytes: 0, err_bytes: 0 });
  res.end();
}

/** A file system error, as the caller can act on it: a path that cannot be written as given is its input's fault,
 *  never an outage a retry would get past (Codex review). */
function fsError(err) {
  const input = {
    ENOTDIR: "a part of the path is a file, not a folder",
    EISDIR: "path is a directory",
    ENAMETOOLONG: "a name in the path is too long (255 bytes at most)",
    EACCES: "permission denied",
    EPERM: "permission denied",
    EROFS: "that place is read-only: use the work directory or /tmp",
    ELOOP: "the path loops through links",
  }[err?.code];
  if (input) return { t: "file_error", code: "invalid_tool_input", message: input };
  if (err?.code === "ENOSPC" || err?.code === "EDQUOT") return { t: "file_error", code: "unavailable", message: "the sandbox's disk is full" };
  return { t: "file_error", code: "unavailable", message: "the file operation failed" };
}

/** The work directory, and the command's HOME and TMPDIR in it, made before every call of either kind: a file op can
 *  never leave a file where bash needs these folders (Codex review). */
function scratch(work) {
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  // HOME and TMPDIR are made when they can be; if a command put a file there, later calls still run (and can remove it)
  // rather than the pod refusing every call from then on (Codex review).
  for (const d of [path.join(work, "home"), path.join(work, "tmp")]) {
    try {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    } catch (err) {
      // Only something a command left in the way is passed over; a full disk or a permission failure still refuses.
      if (err?.code !== "EEXIST" && err?.code !== "ENOTDIR") throw err;
    }
  }
}

export function startCodeService(port = PORT, opts = {}) {
  const server = http.createServer((req, res) => {
    const url = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && url === "/healthz") { res.writeHead(200).end("ok"); return; }
    if (req.method !== "POST" || url !== "/call") return refuse(res, 404, "code service: POST /call");
    call(req, res, opts).catch((err) => {
      if (!res.headersSent) refuse(res, 500, `code service: ${err?.message ?? err}`);
      else res.end();
    });
  });
  return new Promise((ok) => server.listen(port, opts.host ?? "0.0.0.0", () => ok(server)));
}

/** For tests: a fresh service with its own one-call mark. */
export function resetCodeServiceForTests() {
  seen.clear();
  busy = false;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  if (!TOKEN_ID) {
    console.error("code service: FOLDRUN_CODE_TOKEN_ID is required");
    process.exit(1);
  }
  const s = await startCodeService();
  console.error("code service: listening");
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => s.close(() => process.exit(0)));
}
