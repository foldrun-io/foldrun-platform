import test from "node:test";
import assert from "node:assert/strict";
import { webFileSaver } from "../src/gateway-file-save.ts";

const ID = "file_c7qk3typgq46lli6mottlqi6";
const withUrl = (t: { after(f: () => void): void }) => {
  const was = process.env.FOLDRUN_WEB_INTERNAL_URL;
  process.env.FOLDRUN_WEB_INTERNAL_URL = "http://web:3900/";
  t.after(() => { if (was === undefined) delete process.env.FOLDRUN_WEB_INTERNAL_URL; else process.env.FOLDRUN_WEB_INTERNAL_URL = was; });
};

test("a process with no web tier beside it saves the file itself", () => {
  assert.equal(process.env.FOLDRUN_WEB_INTERNAL_URL, undefined);
  assert.equal(webFileSaver(["k"]), undefined);
});

test("a made file goes in by the Files door, with the caller's key and project; a stale first key gives way to the next", async (t) => {
  withUrl(t);
  const seen: { url: string; key: string | null; project: string | null; name: string; text: string }[] = [];
  const save = webFileSaver(["old", "live"], (async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers), f = (init.body as FormData).get("file") as File;
    seen.push({ url, key: h.get("authorization"), project: h.get("anthropic-workspace-id"), name: f.name, text: await f.text() });
    return h.get("authorization") === "Bearer live" ? Response.json({ id: ID }) : Response.json({ error: { message: "bad key" } }, { status: 401 });
  }) as typeof fetch)!;
  assert.equal(await save("desk", "سلام.pdf", Buffer.from("hello")), ID);
  assert.deepEqual(seen.map((s) => s.key), ["Bearer old", "Bearer live"]);
  assert.deepEqual({ ...seen[1], key: undefined }, { url: "http://web:3900/v1/files", key: undefined, project: "desk", name: "سلام.pdf", text: "hello" });
});

test("a refusal keeps its reason and status; a failure and an answer with no file id are ours", async (t) => {
  withUrl(t);
  const answers = [Response.json({ error: { message: "your role cannot do this" } }, { status: 403 }), new Response("down", { status: 502 }), Response.json({ ok: true })];
  const save = webFileSaver(["k"], (async () => answers.shift()!) as typeof fetch)!;
  await assert.rejects(save("desk", "a.txt", Buffer.from("x")), { status: 403, message: "The file was made but could not be saved: your role cannot do this" });
  await assert.rejects(save("desk", "a.txt", Buffer.from("x")), { status: 503 });
  await assert.rejects(save("desk", "a.txt", Buffer.from("x")), { status: 503 });
  await assert.rejects(webFileSaver([])!("desk", "a.txt", Buffer.from("x")), /no key/);
});
