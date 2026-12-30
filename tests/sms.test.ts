import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { TEXTS, sendSmsCode, sendText, tellByText } from "../src/sms.ts";
import { settingDefs } from "../src/settings.ts";

test("the approved CloudAgent words, argument order and owner-only settings", () => {
  assert.deepEqual(TEXTS, JSON.parse(fs.readFileSync(new URL("cloudagent-texts.json", import.meta.url), "utf8")));
  for (const id of Object.keys(TEXTS)) {
    const key = id === "code" ? "template" : "text_" + id;
    const d = settingDefs().find(d => d.key === `sms.melipayamak_${key}_cloudagent`)!;
    assert.equal(d.env, "FOLDRUN_CLOUDAGENT_MELIPAYAMAK_" + key.toUpperCase());
    assert.equal(d.default, null);
    assert.equal(d.owner, true);
    assert.equal(d.confirm, "always");
  }
});

test("a code goes alone (the site is fixed words in the template), notices use only their own template and clean each argument", async t => {
  process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_KEY = "example:test-api-key";
  process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEMPLATE = "4321";
  delete process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_PAID;
  const sent: URLSearchParams[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(new URLSearchParams(String(init.body)));
    return Response.json({ RetStatus: 1, Value: "1234567891234" });
  });
  const phone = "+989121234567";
  assert.ok(await sendSmsCode("cloudagent", phone, "123456", "5 minutes"));
  assert.equal(sent[0]!.get("text"), "123456");
  assert.equal(sent[0]!.get("to"), "09121234567");
  const values = { reference: "ح".repeat(61), amount: "۱;۲\n\r\u0085\u202e\u200e\u2066\u2028\u0000۳" };
  await sendText("cloudagent", phone, "paid", values);
  process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_PAID = "987";
  delete process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEMPLATE;
  await sendText("foldrun", phone, "paid", values);
  await sendText("cloudagent", "+14155550101", "paid", values);
  assert.ok(await sendText("cloudagent", phone, "paid", values));
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.get("bodyId"), "987");
  assert.equal(sent[1]!.get("text"), "۱۲۳;" + "ح".repeat(60));
  await tellByText({ tenant: "acme", email: "a@example.test", brand: "foldrun", id: "paid", values, category: "billing", key: "no" });
  assert.equal(sent.length, 2);
});

test("optional preferences, retry claims, daily limit and old-number delivery with a stand-in store", async t => {
  const { db } = await import("../src/db.ts");
  const { platform } = await import("../../foldrun-core/src/platform.ts");
  process.env.FOLDRUN_DATABASE_URL = "postgres://test@localhost/not-connected";
  process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_KEY = "example:test-api-key";
  for (const id of ["STOPPED", "CHANGED", "LOW"]) process.env["FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_" + id] = "1234";
  const pool = db()!;
  const claims = new Set<string>();
  const sent: string[] = [];
  let count = 0, proved = true;
  let reply = "ok";
  const email = "member@example.test";
  // Drizzle still builds the real SQL. No connection or external call.
  const query = async (q: { text: string } | string, args: unknown[] = []) => {
    const sql = typeof q === "string" ? q : q.text;
    if (sql.includes('from "users"')) return { rows: [[email, "+989121234567", proved ? new Date().toISOString() : null]] };
    if (sql.includes('delete from "platform_marks"')) claims.delete(String(args[1]));
    if (sql.includes('update "platform_marks"') && sql.includes("text-day") && args.includes("window")) count--;
    if (sql.includes('insert into "platform_marks"')) {
      if (args.includes("text-day")) return { rows: [[++count, "window"]] };
      const key = String(args[2]);
      if (claims.has(key)) return { rows: [] };
      claims.add(key);
      return { rows: [["won"]] };
    }
    return { rows: [] };
  };
  t.mock.method(pool, "query", query);
  t.mock.method(pool, "connect", async () => ({ query, release() {} }));
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(new URLSearchParams(String(init.body)).get("to")!);
    if (reply === "refused") return Response.json({ RetStatus: 1, Value: "-5" });
    if (reply === "rejected") return new Response(null, { status: 403 });
    if (reply === "timeout") throw new DOMException("timeout", "AbortError");
    if (reply === "unknown") return Response.json({});
    return Response.json({ RetStatus: 1, Value: "1234567891234" });
  });
  const off = new Set(["texts"]);
  t.mock.method(platform, "mailPreference", async (_tenant: string, _email: string, kind: string, workspace: string) =>
    !off.has(kind) && workspace !== "quiet");
  const n = { tenant: "team", email, brand: "cloudagent", category: "account", id: "stopped", values: { what: "سرویس" } } as const;
  await tellByText({ ...n, key: "account" });
  await tellByText({ ...n, key: "low", category: "low-balance", id: "low", values: { left: "۱۰ اعتبار" } });
  assert.equal(sent.length, 0);
  await tellByText({ ...n, email: "billing@example.test,accounts@example.test", key: "billing", category: "billing" });
  assert.deepEqual(sent, ["09121234567"]);
  const security = { ...n, category: "security", id: "changed" } as const;
  proved = false;
  await tellByText({ ...security, key: "unverified" });
  await tellByText({ ...security, key: "removed", previousPhone: "+989123456789" });
  assert.deepEqual(sent, ["09121234567", "09123456789"]);
  proved = true;
  off.clear();
  await tellByText({ ...n, key: "flow", category: "run-alerts", workspace: "quiet" });
  await Promise.all([1, 2, 3].map(() => tellByText({ ...n, key: "answer" })));
  assert.equal(sent.length, 3);
  count = 19;
  await tellByText({ ...security, key: "last" });
  await tellByText({ ...n, key: "over" });
  await tellByText({ ...security, key: "required" });
  assert.equal(sent.length, 5);
  assert.equal(count, 22);
  for (const key of ["refused", "rejected", "timeout", "unknown"]) {
    const before = sent.length, used = count;
    reply = key;
    await tellByText({ ...security, key });
    reply = "ok";
    await tellByText({ ...security, key });
    await tellByText({ ...security, key });
    assert.equal(count, used + 1, key);
    assert.equal(sent.length - before, key === "refused" || key === "rejected" ? 2 : 1, key);
  }
});
