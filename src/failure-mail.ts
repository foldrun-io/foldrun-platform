// Failure mail for a project that set up no notify: (24 Dec 2026).
//
// A person's first flow failed eight times on its schedule and nobody told
// them. When a project's notify: would reach nobody, the flow's owner gets
// one plain mail: at the first automatic failure since the flow last worked,
// when a flow that never worked is switched off, and when it is not started
// because secrets are missing. Never one per run: each is a mark one worker
// claims (flow-proof.ts), and a completed run clears them.

import { tellByText } from "./sms.ts";
import { recordedFlowName } from "../../foldrun-core/src/flow-identity.ts";
import { personStopped, type FailureKind } from "../../foldrun-core/src/failure.ts";
import { sendMail } from "../../foldrun-core/src/mail.ts";
import { isQuietFlow, notifyConfig, notifyMail, webhookTarget } from "../../foldrun-core/src/notify.ts";
import { opsError, opsLog } from "../../foldrun-core/src/ops-log.ts";
import { readFlow, runFailure, type FlowInfo, type RunRecord } from "../../foldrun-core/src/store.ts";
import { automaticRun, claimFlowMark, dropFlowMarks, flowStanding, noteFlowCompleted, sameFailures, type FlowMark } from "./flow-proof.ts";
import { brandedMail, cloudagentPublicUrl, mailFaceOf, teamBrand, type Brand } from "./team-brand.ts";
import { ownerLoginEmail } from "./webhook-deliveries.ts";

export type FlowMail =
  | { about: "failed" | "off"; flow: string; workspace: string; agent: string; kind: FailureKind; link: string }
  | { about: "secrets"; flow: string; workspace: string; missing: string[]; link: string };

// Plain lines by kind, never the error's own text: it may hold what a script printed.
const WHY: Record<"en" | "fa", Record<FailureKind, string>> = {
  en: {
    memory: "It ran out of memory.",
    cpu: "It asked for more processor than it may use.",
    disk: "It ran out of disk space.",
    timeout: "It took longer than it is allowed to.",
    network: "It tried to open a site it is not allowed to reach.",
    security: "A security control stopped it.",
    budget: "It reached its spending limit.",
    check: "Its result did not pass the flow's own check.",
    model: "The model did not answer.",
    credential: "The model's key was refused.",
    stopped: "It was stopped.",
    code: "A script or tool it uses ended with an error.",
    platform: "The problem was on our side.",
    other: "The run's page shows the error.",
  },
  fa: {
    memory: "حافظه کم آورد.",
    cpu: "بیشتر از حد مجاز پردازنده خواست.",
    disk: "فضای دیسک تمام شد.",
    timeout: "بیشتر از زمان مجاز طول کشید.",
    network: "خواست سایتی را باز کند که اجازه‌اش را ندارد.",
    security: "یک کنترل امنیتی آن را متوقف کرد.",
    budget: "به سقف هزینه‌اش رسید.",
    check: "بررسی خود فلو نتیجه را نپذیرفت.",
    model: "مدل پاسخ نداد.",
    credential: "کلید مدل پذیرفته نشد.",
    stopped: "متوقف شد.",
    code: "اسکریپت یا ابزاری که استفاده می‌کند خطا داد.",
    platform: "مشکل از سمت ما بود.",
    other: "متن خطا در صفحه اجرا آمده است.",
  },
};

export function flowMailText(brand: Brand, m: FlowMail): { subject: string; text: string } {
  const fa = brand === "cloudagent";
  const link = (label: string) => (m.link ? `\n\n${label}\n${m.link}\n` : "\n");
  if (m.about === "secrets") {
    const names = m.missing.map((n) => `  ${n}`).join("\n");
    return fa
      ? {
          subject: `فلو «${m.flow}» هنوز اجرا نمی‌شود`,
          text: `فلو «${m.flow}» در پروژه «${m.workspace}» به این سکرت‌ها نیاز دارد و هنوز ثبت نشده‌اند:\n\n${names}\n\nتا آن‌ها را ثبت نکنید، این فلو خودکار اجرا نمی‌شود. بعد از ثبت، در نوبت بعدی اجرا می‌شود.${link("سکرت‌ها را اینجا ثبت کنید:")}`,
        }
      : {
          subject: `${m.flow} is not starting yet`,
          text: `The flow "${m.flow}" in the project "${m.workspace}" needs these secrets, and they are not set:\n\n${names}\n\nUntil they are, it does not start by itself. Once they are set, it starts at its next trigger.${link("Add them here:")}`,
        };
  }
  const why = WHY[fa ? "fa" : "en"][m.kind];
  if (m.about === "off") {
    return fa
      ? {
          subject: `فلو «${m.flow}» خاموش شد`,
          text: `فلو «${m.flow}» در پروژه «${m.workspace}» هنوز یک بار هم کامل اجرا نشده و سه بار پشت سر هم با یک خطا متوقف شد. برای همین دیگر خودکار اجرا نمی‌شود.\n\nمرحله: ${m.agent}\nعلت: ${why}\n\nمشکل را برطرف کنید و فلو را یک بار خودتان اجرا کنید. اگر کامل شود، دوباره خودکار اجرا می‌شود.${link("آخرین اجرا را اینجا ببینید:")}`,
        }
      : {
          subject: `${m.flow} has been switched off`,
          text: `The flow "${m.flow}" in the project "${m.workspace}" has never completed, and it failed three times in a row with the same error. It no longer starts by itself.\n\nStep: ${m.agent}\nWhy: ${why}\n\nFix the problem and run the flow once yourself. When that run completes, it starts by itself again.${link("See the last run:")}`,
        };
  }
  return fa
    ? {
        subject: `اجرای فلو «${m.flow}» ناموفق بود`,
        text: `فلو «${m.flow}» در پروژه «${m.workspace}» خودکار اجرا شد و به پایان نرسید.\n\nمرحله: ${m.agent}\nعلت: ${why}\n\nتا وقتی این فلو دوباره کامل اجرا نشود، برای هر خطا ایمیل جدا نمی‌فرستیم.${link("این اجرا را اینجا ببینید:")}`,
      }
    : {
        subject: `${m.flow} failed`,
        text: `The flow "${m.flow}" in the project "${m.workspace}" started by itself and did not finish.\n\nStep: ${m.agent}\nWhy: ${why}\n\nWe will not mail you about each failure. The next mail about a failure comes only after the flow has worked again.${link("See the run:")}`,
      };
}

/** Would this project's notify: tell anyone about a failure? */
function notifyReaches(tenant: string, workspace: string): boolean {
  const config = notifyConfig(tenant, workspace);
  if (!config?.events.includes("failed")) return false;
  if (config.email && notifyMail(tenant, workspace)) return true;
  return Boolean(config.url && webhookTarget(tenant, workspace, config).url);
}

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Mail the flow's owner, once per `mark` when given (else the caller
 *  claimed it). `page` is the dashboard page it links to. Never throws. */
async function mailOwner(tenant: string, workspace: string, flow: FlowInfo, mark: FlowMark | null, page: string, write: (link: string) => FlowMail, id: { key: string; at: number }, claimed: FlowMark | null = mark): Promise<void> {
  try {
    if (notifyReaches(tenant, workspace)) return;
    // readFlow resolved owner: already: the flow's, the project's, the organization's.
    const to = flow.owner && ADDRESS.test(flow.owner) ? flow.owner : await ownerLoginEmail(tenant);
    const brand = await teamBrand(tenant);
    const mail = brandedMail(notifyMail(tenant, workspace), brand);
    if (!to || !mail) {
      opsLog("warn", "flow_mail.not_sent", { tenant, workspace, flow: flow.name, reason: to ? "no_mail_credential" : "no_owner_address" });
      return;
    }
    if (mark && !(await claimFlowMark(tenant, workspace, flow.name, mark, { told: true }))) return;
    const base = ((brand === "cloudagent" ? cloudagentPublicUrl() : "") || process.env.FOLDRUN_PUBLIC_URL || "").replace(/\/+$/, "");
    const text = flowMailText(brand, write(base ? `${base}/dashboard/${encodeURIComponent(workspace)}/${page}` : ""));
    if (mark === "flow-off") void tellByText({ tenant, brand, email: to, category: "run-alerts", workspace,
      id: "stopped", values: { what: "فلوی " + flow.name }, key: `flow-mail:${workspace}:${id.key}` });
    const r = await sendMail({
      tenant, mail, face: mailFaceOf(brand), to, category: "run-alerts", workspace, ...text,
      // Sent because the project's notify: reaches nobody: the reader is the flow's owner.
      reason: brand === "cloudagent" ? `این ایمیل را گرفتید چون مسئول فلوی «${flow.name}» هستید.` : `You got this email because you are the owner of the flow "${flow.name}".`,
      idempotency: { key: `flow-mail:${tenant}:${workspace}:${id.key}`, createdAt: id.at },
    });
    // A clear refusal: the next failure may try again. An unclear end (no
    // answer) may have been delivered, and one mail lost beats two sent.
    if (!r.ok) {
      opsLog("error", "flow_mail.refused", { tenant, workspace, flow: flow.name, status: r.status ?? null });
      if (claimed && r.status && r.status >= 400 && r.status < 500) await dropFlowMarks(tenant, workspace, flow.name, [claimed]);
    }
  } catch (err) {
    opsError("flow_mail.failed", err, { tenant, workspace, flow: flow.name });
  }
}

function mailRun(tenant: string, workspace: string, flow: FlowInfo, run: RunRecord, about: "failed" | "off"): Promise<void> {
  const f = runFailure(run);
  return mailOwner(tenant, workspace, flow, about === "off" ? "flow-off" : "flow-failing", `runs/${encodeURIComponent(run.id)}`,
    (link) => ({ about, flow: flow.name, workspace, agent: f?.agent ?? "", kind: f?.kind ?? "other", link }),
    { key: `${about}:${run.id}`, at: Date.parse(run.finishedAt ?? run.startedAt) });
}

/** The owner is told that the flow was switched off by itself, from the gate that found it so. */
export function mailFlowOff(tenant: string, workspace: string, flow: FlowInfo, run: RunRecord): Promise<void> {
  return mailRun(tenant, workspace, flow, run, "off");
}

/** The owner is told which secrets keep the flow from starting. The caller claimed the notice. */
export function mailMissingSecrets(tenant: string, workspace: string, flow: FlowInfo, missing: string[], now: number): Promise<void> {
  return mailOwner(tenant, workspace, flow, null, "settings?tab=secrets#secrets", (link) => ({ about: "secrets", flow: flow.name, workspace, missing, link }), { key: `secrets:${flow.name}:${now}`, at: now }, "flow-secrets");
}

/**
 * A run ended, on whichever worker: a completed one proves its flow and
 * forgets what was told; an automatic failure tells the owner when notify:
 * would not. Never throws.
 */
export async function noteFlowRunEnd(tenant: string, workspace: string, run: RunRecord): Promise<void> {
  try {
    if (run.status !== "completed" && run.status !== "failed" || isQuietFlow(run.flow)) return;
    const name = recordedFlowName(tenant, workspace, run);
    if (name === null) return;
    if (run.status === "completed") {
      await noteFlowCompleted(tenant, workspace, name);
      return;
    }
    if (!automaticRun(run) || personStopped(run) || run.context?.session || run.context?.shared) return;
    const flow = readFlow(tenant, workspace, name);
    if (!flow || flow.trigger === "manual") return;
    const off = !flow.disableAfter && flow.trigger !== "once" && (await sameFailures(tenant, workspace, await flowStanding(tenant, workspace, name))) !== null;
    await mailRun(tenant, workspace, flow, run, off ? "off" : "failed");
  } catch (err) {
    opsError("flow_mail.failed", err, { tenant, workspace, runId: run.id });
  }
}
