// Code texts, through the provider of the host's brand (FOL-531, owner
// 8 Dec 2026: "integrate it with what cloudhost is integrated in but this is
// only for cloudagent.ir not foldrun.io foldrun gets integrated with
// tiwillio").
//
//   CloudAgent → Melipayamak, the family's provider in Iran (owner, 25 Dec
//     2026; it was Kavenegar), with an approved template on its shared service
//     line, which also reaches numbers that refuse advertising: the template
//     holds the words and the site's address, {0} is the code. FOLDRUN_CLOUDAGENT_MELIPAYAMAK_KEY
//     (env) is "username:API key", the username without its leading 0; the template's number is
//     sms.melipayamak_template_cloudagent (console).
//   foldrun → Twilio Programmable Messaging: our own text, from a Messaging
//     Service (MG…) or a number. FOLDRUN_TWILIO_ACCOUNT_SID and
//     FOLDRUN_TWILIO_AUTH_TOKEN (env); sms.twilio_sender (console).
//
// Why Messaging and not Twilio Verify: the code is ours on both brands, made,
// kept as an HMAC, expired, counted and spent by the one module the emailed
// code uses (login-codes.ts, contact-codes.ts), so the six digits, five
// minutes, three tries, one browser and the locks are the same whichever
// channel carried it. Verify would make and check its own code (its own
// lifetime and tries, no browser binding) and split that logic in two. The
// provider here is only a carrier.
//
// A brand is never sent through the other's provider: the provider is picked
// from the brand alone, and a brand whose provider is not fully configured
// has none (smsProvider → null), which every page and route reads as "no
// mobile number here". Nothing here logs a number, a code or a key; a
// failure logs the provider and the status.

import { settingText } from "./settings.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { BRAND_NAMES, teamBrand, type Brand } from "./team-brand.ts";
import { opsLog } from "../../foldrun-core/src/ops-log.ts";
import { faNum } from "../../foldrun-core/src/mail-layout.ts";
import { mailWanted } from "../../foldrun-core/src/mail.ts";
import { sql, desc, asc } from "drizzle-orm";
import { users, memberships, platformMarks } from "./schema.ts";
import crypto from "node:crypto";

// The approved words without their last line, the site's address: a site is
// never a value (Melipayamak refuses it, 29 Dec 2026), and one value too many
// is refused as well.
export const TEXTS = {
  code: {"text": "کد ورود شما {0} است.", "vars": ["code"]},
  changed: {"text": "{0} شما تغییر کرد. اگر کار شما نبوده، به پشتیبانی پیام دهید.", "vars": ["what"]},
  answered: {"text": "به درخواست شماره {0} شما پاسخ داده شد.", "vars": ["number"]},
  paid: {"text": "پرداخت {0} تومان با شماره پیگیری {1} انجام شد.", "vars": ["amount", "reference"]},
  ends: {"text": "مهلت «{0}» در تاریخ {1} تمام می‌شود.", "vars": ["what", "date"]},
  low: {"text": "موجودی شما به {0} رسیده و رو به پایان است.", "vars": ["left"]},
  stopped: {"text": "«{0}» متوقف شد. برای ادامه وارد حساب خود شوید.", "vars": ["what"]},
  renewed: {"text": "«{0}» تمدید شد و تا {1} فعال است.", "vars": ["what", "until"]},
  renew_failed: {"text": "تمدید «{0}» انجام نشد. تا {1} اعتبار خود را افزایش دهید.", "vars": ["what", "until"]},
} as const;

type Notice = Exclude<keyof typeof TEXTS, "code">;
type Values = Record<string, string | number>;
const mobile = /^\+989\d{9}$/;
const clean = (value: string | number) => Array.from(String(value).replace(/[;\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, "")).slice(0, 60).join("");

function noticeProvider(id: Notice) {
  return melipayamak(`FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEXT_${id.toUpperCase()}`);
}

function melipayamak(env: string) {
  const template = settingText(env)?.trim() ?? "";
  const key = MELIPAYAMAK_KEY.exec(process.env.FOLDRUN_CLOUDAGENT_MELIPAYAMAK_KEY?.trim() ?? "");
  return key && TEMPLATE.test(template) ? { kind: "melipayamak" as const, user: key[1]!, key: key[2]!, template } : null;
}

export async function sendText(brand: Brand, phone: string, id: Notice, values: Values): Promise<boolean> {
  return (await deliverNotice(brand, phone, id, values)) === true;
}

async function deliverNotice(brand: Brand, phone: string, id: Notice, values: Values) {
  if (brand !== "cloudagent" || !mobile.test(phone)) return false;
  const provider = noticeProvider(id);
  if (!provider) return false;
  const args = TEXTS[id].vars.map(v => values[v]);
  if (args.some(v => v == null)) return false;
  return deliver(provider, phone, args.map(v => clean(faNum(v!))).join(";"));
}

export type SmsProvider =
  | { kind: "melipayamak"; user: string; key: string; template: string }
  | { kind: "twilio"; sid: string; token: string; sender: string };

const MELIPAYAMAK_KEY = /^([^\s:]{3,100}):([\x21-\x7e]{8,200})$/;
const TWILIO_SID = /^AC[0-9a-f]{32}$/;
const TWILIO_TOKEN = /^[0-9a-f]{32}$/;
const TEMPLATE = /^\d{1,12}$/;
const SENDER = /^(MG[0-9a-f]{32}|\+[1-9][0-9]{6,14})$/;

/** The brand's own provider, fully configured, or null. */
export function smsProvider(brand: Brand): SmsProvider | null {
  if (brand === "cloudagent") return melipayamak("FOLDRUN_CLOUDAGENT_MELIPAYAMAK_TEMPLATE");
  const sid = process.env.FOLDRUN_TWILIO_ACCOUNT_SID?.trim() ?? "";
  const token = process.env.FOLDRUN_TWILIO_AUTH_TOKEN?.trim() ?? "";
  const sender = settingText("FOLDRUN_TWILIO_SENDER")?.trim() ?? "";
  return TWILIO_SID.test(sid) && TWILIO_TOKEN.test(token) && SENDER.test(sender) ? { kind: "twilio", sid, token, sender } : null;
}

/** Does this brand's host offer a mobile number (sign-in, sign-up, profile)?
 *  The codes live in the database, as emailed ones do. */
export function smsAvailable(brand: Brand): boolean {
  return databaseEnabled() && smsProvider(brand) !== null;
}

const SEND_TIMEOUT_MS = 10_000;

/** Melipayamak wants an Iranian number as it is dialled at home: 09… */
const melipayamakReceptor = (e164: string) => (e164.startsWith("+98") ? `0${e164.slice(3)}` : e164);

/** Text a code. True once the provider accepted it; false for any refusal,
 *  error or timeout (the caller then empties the code, as for a mail that
 *  did not go). Never throws. */
export async function sendSmsCode(brand: Brand, phone: string, code: string, lifetime: string): Promise<boolean> {
  const p = smsProvider(brand);
  if (!p || (p.kind === "melipayamak" && !mobile.test(phone)) || !/^\+\d{8,15}$/.test(phone) || !/^\d{6}$/.test(code)) return false;
  const body = p.kind === "melipayamak" ? code : `Your ${BRAND_NAMES[brand]} code is ${code}. It works for ${lifetime}. Do not share it.`;
  return (await deliver(p, phone, body)) === true;
}

async function deliver(p: SmsProvider, phone: string, message: string): Promise<boolean | "refused"> {
  const ac = new AbortController();
  // A plain timer, not AbortSignal.timeout: it must hold the event loop (lessons).
  const timer = setTimeout(() => ac.abort(), SEND_TIMEOUT_MS);
  try {
    if (p.kind === "melipayamak") {
      // The call its own Node client makes (npm melipayamak, sendByBaseNumber); everything in the body, never the query.
      const res = await fetch("https://rest.payamak-panel.com/api/SendSMS/BaseServiceNumber", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username: p.user, password: p.key, to: melipayamakReceptor(phone), text: message, bodyId: p.template }),
        signal: ac.signal,
        redirect: "error",
      });
      const body = (await res.json().catch(() => null)) as { Value?: unknown; RetStatus?: unknown } | null;
      // Taken: status 1 with a long message id. A refusal is a short number, some of them inside an ordinary 200.
      const value = String(body?.Value ?? "");
      if (res.ok && body?.RetStatus === 1 && /^\d{12,}$/.test(value)) return true;
      // Its own 0 means a wrong user name or key, so an answer that is not its JSON must never be logged as one.
      const status = !res.ok ? res.status : /^-?\d{1,4}$/.test(value) ? Number(value) : typeof body?.RetStatus === "number" ? body.RetStatus : null;
      opsLog("warn", "auth.sms_not_sent", { provider: "melipayamak", ...(status === null ? { reason: "unreadable" } : { status }) });
      // A proxy error or an unreadable acknowledgement can follow acceptance.
      const rejected = res.status >= 400 && res.status < 500 && res.status !== 408;
      const refused = /^-?\d{1,4}$/.test(value) || (typeof body?.RetStatus === "number" && body.RetStatus !== 1);
      if (!ac.signal.aborted && (rejected || (res.ok && refused))) return "refused";
      return false;
    }
    const params = new URLSearchParams({ To: phone, Body: message });
    if (p.sender.startsWith("MG")) params.set("MessagingServiceSid", p.sender);
    else params.set("From", p.sender);
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${p.sid}/Messages.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${p.sid}:${p.token}`).toString("base64")}` },
      body: params,
      signal: ac.signal,
      redirect: "error",
    });
    if (res.status === 201 || res.status === 200) return true;
    opsLog("warn", "auth.sms_not_sent", { provider: "twilio", status: res.status });
    return false;
  } catch {
    opsLog("warn", "auth.sms_not_sent", { provider: p.kind, reason: ac.signal.aborted ? "timeout" : "unreachable" });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

interface TextNotice {
  tenant: string;
  email: string;
  id: Notice;
  values: Values;
  category: "security" | "account" | "billing" | "low-balance" | "run-alerts";
  workspace?: string;
  key: string;
  brand?: Brand;
  /** A phone change has already committed. Use the proved number from before it. */
  previousPhone?: string;
}

const digest = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

async function recipient({ tenant, email, category, previousPhone }: TextNotice) {
  const match = sql`lower(${users.email}) = ${email.trim().toLowerCase()}`;
  // The original stay is on users, subsequent ones on memberships. An
  // unverified member's phone must never redirect their security notice.
  const [person] = await ormRequired().select({
    email: users.email, phone: users.phone, proved: users.phoneVerifiedAt,
  }).from(users).leftJoin(memberships, sql`${memberships.userId} = ${users.id} and ${memberships.tenant} = ${tenant}`)
    .where(sql`${users.tenant} = ${tenant} or ${memberships.userId} is not null`)
    .orderBy(desc(match), desc(sql`coalesce(${memberships.owner}, ${users.owner})`),
      asc(sql`coalesce(${memberships.createdAt}, ${users.createdAt})`)).limit(1);
  if (!person) return;
  if (category === "security" && person.email.toLowerCase() !== email.trim().toLowerCase()) return;
  const phone = category === "security" && previousPhone ? previousPhone : person.proved && person.phone;
  if (phone && mobile.test(phone)) return { phone, email: person.email };
}

// A durable event claim and a 24-hour counter shared by every tenant
// and replica. Keep one counter per number, even across many days.
async function claim(tenant: string, key: string, phone: string) {
  return ormRequired().transaction(async db => {
    const [won] = await db.insert(platformMarks).values({ tenant, kind: "text", key: digest(key), data: true })
      .onConflictDoNothing().returning({ key: platformMarks.key });
    if (!won) return false;
    const m = platformMarks;
    const fresh = sql`${m.updatedAt} <= now() - interval '24 hours'`;
    const [row] = await db.insert(m).values({ tenant: "", kind: "text-day", key: digest(phone), data: 1 })
      .onConflictDoUpdate({ target: [m.tenant, m.kind, m.key], set: {
        data: sql`to_jsonb(case when ${fresh} then 1 else ${m.data}::int + 1 end)`,
        updatedAt: sql`case when ${fresh} then now() else ${m.updatedAt} end`,
      } }).returning({ count: m.data, window: sql<string>`${m.updatedAt}::text` });
    return row && { count: Number(row.count), window: row.window };
  });
}

/** Call with void beside the mail. No provider or store failure escapes. */
export async function tellByText(n: TextNotice): Promise<void> {
  try {
    if (!databaseEnabled() || !noticeProvider(n.id) || (n.brand ?? await teamBrand(n.tenant)) !== "cloudagent") return;
    const addresses = n.email.split(",").map(email => email.trim()).filter(Boolean);
    await Promise.all(addresses.map(async email => {
      const to = await recipient({ ...n, email });
      if (!to || !await mailWanted(n.tenant, email, n.category, n.workspace)) return;
      if (n.category !== "security" && n.category !== "billing" && !await mailWanted(n.tenant, to.email, "texts")) return;
      // Several billing aliases may all resolve to the same owner.
      const key = addresses.length === 1 ? n.key : JSON.stringify([n.key, to.email]);
      const claimed = await claim(n.tenant, key, to.phone);
      if (!claimed || (claimed.count > 20 && n.category !== "security")) return;
      if (await deliverNotice("cloudagent", to.phone, n.id, n.values) === "refused") {
        const m = platformMarks;
        await ormRequired().transaction(async db => {
          await db.delete(m).where(sql`${m.tenant} = ${n.tenant} and ${m.kind} = 'text' and ${m.key} = ${digest(key)}`);
          // A new 24-hour window may have begun during the provider call.
          await db.update(m).set({ data: sql`to_jsonb(${m.data}::int - 1)` })
            .where(sql`${m.tenant} = '' and ${m.kind} = 'text-day' and ${m.key} = ${digest(to.phone)} and ${m.updatedAt} = ${claimed.window}::timestamptz`);
        });
      }
    }));
  } catch {
    opsLog("warn", "sms.notice_failed", { reason: "unavailable" });
  }
}
