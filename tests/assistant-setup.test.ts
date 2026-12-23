// ask_value: the assistant names a value the person has to give, and the
// value itself is never in the tools' answers, the prompt or the reply. What
// it asked for rides the conversation, is stored with the reply, and comes
// back when the conversation is opened again.
//
//   node --test tests/assistant-setup.test.ts

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.FOLDRUN_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-assistant-setup-"));
delete process.env.FOLDRUN_DATABASE_URL;

const { workspaceDir } = await import("../../foldrun-core/src/store.ts");
const { setSecret, setApiSecret, setSecretSites } = await import("../../foldrun-core/src/secrets.ts");
const engine = await import("../src/assistant/engine.ts");
const conversations = await import("../src/assistant/conversations.ts");
const docs = await import("../src/assistant/docs.ts");
docs.registerDocsSource(() => ({ "assistant.md": "# Assistant\n\n## Setup\n\nAsks for values.\n" }));

const VALUE = "123456789:AAfakefakefakefakefakefakefakefakefak";
const ITEM = { name: "TELEGRAM_BOT_TOKEN", label: "توکن ربات تلگرام", how: "۱. در تلگرام BotFather@ را باز کنید." };
const project = (ws: string) => {
  fs.mkdirSync(path.join(workspaceDir("acme", ws), "flows"), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir("acme", ws), "AGENTS.md"), `---\nname: ${ws}\n---\n`);
};
type Tools = Awaited<ReturnType<typeof engine.assistantTools>>;
/** One reply, its model replaced by a script that drives the real tools. */
async function reply(ws: string, req: Record<string, unknown>, act: (call: (name: string, args: Record<string, unknown>) => Promise<string>) => Promise<void> = async () => {}) {
  const seen: string[] = [];
  engine.setAssistantRunner(async (r) => {
    seen.push(r.system, r.prompt);
    await act(async (name, args) => {
      const out = String(await (r.tools as Tools).find((t) => t.name === name)!.run(args as never));
      seen.push(out);
      return out;
    });
    return { text: "Done.", costUsd: 0, supply: "mock" as const };
  });
  const parsed = engine.parseAssistantRequest({ messages: [{ role: "user", content: "send me news" }], ...req });
  const result = await engine.askAssistant("acme", ws, parsed, () => {});
  return { result, seen: seen.join("\n") };
}
after(() => engine.setAssistantRunner(null));

test("a value is asked for by name, its state is said, and the value itself reaches nothing", async () => {
  project("news");
  const outs: string[] = [];
  const first = await reply("news", {}, async (call) => {
    outs.push(await call("ask_value", { ...ITEM, kind: "secret" }));
    await call("propose_file", { path: "flows/digest.md", content: "---\nname: digest\n---\n\n1. [[writer]] — Write.\n" });
  });
  assert.match(outs[0], /It is not set/);
  assert.deepEqual(first.result.setup, [ITEM]);
  assert.equal(first.result.flow, "digest");

  setSecret("acme", "TELEGRAM_BOT_TOKEN", VALUE, "news");
  const second = await reply("news", { setup: first.result.setup, flow: first.result.flow }, async (call) => void outs.push(await call("ask_value", ITEM)));
  assert.match(second.seen, /<setup>[\s\S]*- TELEGRAM_BOT_TOKEN: set\n<\/setup>/);
  assert.match(outs[1], /It is set/);
  assert.equal(second.result.flow, "digest", "the flow rides along when this reply writes none");
  for (const all of [second.seen, JSON.stringify(second.result)]) assert.ok(!all.includes(VALUE), "the saved value is in no prompt, tool answer or reply");
});

test("a value sent along by mistake is dropped, and bad items are refused", () => {
  const messages = [{ role: "user", content: "hi" }];
  const parsed = engine.parseAssistantRequest({ messages, setup: [{ ...ITEM, value: VALUE }] });
  assert.ok(!JSON.stringify(parsed).includes(VALUE));
  assert.deepEqual(parsed.setup, [ITEM]);
  for (const setup of ["x", [{ ...ITEM, name: "../etc" }], [{ name: "KEY" }], [{ ...ITEM, how: "x".repeat(5000) }], Array(11).fill(ITEM)]) {
    assert.throws(() => engine.parseAssistantRequest({ messages, setup }));
  }
  assert.equal(engine.parseAssistantRequest({ messages, flow: "../../secrets" }).flow, null);
});

test("the tool refuses a real key in its texts, an odd name and another kind, and drop_value withdraws", async () => {
  project("rules");
  const { result } = await reply("rules", {}, async (call) => {
    assert.match(await call("ask_value", { ...ITEM, how: `Paste ${VALUE}` }), /refused.*real key/);
    assert.match(await call("ask_value", { ...ITEM, name: "bot token" }), /refused/);
    assert.match(await call("ask_value", { ...ITEM, kind: "file" }), /refused/);
    await call("ask_value", ITEM);
    await call("ask_value", { ...ITEM, name: "OTHER_KEY" });
    assert.match(await call("drop_value", { name: "OTHER_KEY" }), /withdrawn/);
  });
  assert.deepEqual(result.setup.map((s) => s.name), ["TELEGRAM_BOT_TOKEN"]);
});

test("a name taken by another type of secret is refused, by name and type alone; a site-bound one is not called set", async () => {
  project("taken");
  setApiSecret("acme", "CRM", { base_url: "https://crm.example.com", headers: { authorization: "Bearer hidden-value" } } as never, "taken");
  setApiSecret("acme", "SHARED_CRM", { base_url: "https://crm.example.com", headers: { authorization: "Bearer hidden-value" } } as never);
  setSecret("acme", "BOUND", "bound-value", "taken");
  setSecretSites("acme", "BOUND", ["api.telegram.org"], "taken");
  const { result, seen } = await reply("taken", {}, async (call) => {
    for (const name of ["CRM", "SHARED_CRM"]) assert.match(await call("ask_value", { ...ITEM, name }), /refused.*another type \(api\).*Pick another name/);
    assert.match(await call("ask_value", { ...ITEM, name: "BOUND" }), /limited to certain sites/);
  });
  assert.deepEqual(result.setup.map((s) => s.name), ["BOUND"]);
  assert.doesNotMatch(seen, /hidden-value|bound-value|crm\.example\.com/);
});

test("a stored conversation opens with what it asks for, and an older one with nothing", async () => {
  const at = new Date().toISOString();
  const message = (role: "user" | "assistant", content: string, meta?: Record<string, unknown>) => ({ role, content, at, ...(meta ? { meta } : {}) });
  const save = (messages: ReturnType<typeof message>[]) => conversations.saveConversation("acme", { workspace: "news", owner: "ana@example.com", messages, files: [] } as never);
  const id = await save([message("user", "news please"), message("assistant", "Done.", { setup: [ITEM], flow: "digest" })]);
  const back = await conversations.getConversation("acme", "ana@example.com", id);
  assert.deepEqual([back?.setup, back?.flow], [[ITEM], "digest"]);
  const old = await conversations.getConversation("acme", "ana@example.com", await save([message("user", "hi"), message("assistant", "Hello.")]));
  assert.deepEqual([old?.setup, old?.flow], [[], null]);
});

test("the prompt keeps values out of the chat and sends nobody to Settings for one", () => {
  const system = engine.assistantSystem("news");
  assert.match(system, /Never ask for such a value in the chat/);
  assert.match(system, /BotFather/);
  assert.match(system, /at most one question at a time/);
  assert.doesNotMatch(system, /Settings → Secrets/);
});
