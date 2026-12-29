import { setTimeout as sleep } from "node:timers/promises";
import { GENERATE_FORMATS } from "../../foldrun-core/src/frontmatter-fields.ts";
import { GENERATE_ARCHIVES, GENERATE_TEMPLATES, generateName, withFormat } from "../../foldrun-core/src/generate-input.ts";
import { apiFilePath, newFileId } from "../../foldrun-core/src/api-files.ts";
import { putFile } from "../../foldrun-core/src/storage.ts";
import type { SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { billing, type CreditError } from "./billing.ts";
import { rateLimit } from "./cache.ts";
import { GENERATE, generateOnDemandFor, holdToolLease, waitForTool, whenNamed } from "./tool-pod.ts";
import { holdFileCall, type CallWho } from "./model-gateway.ts";
import { assertProjectMoveAccess } from "./project-move-fence.ts";
import { assertStorageFunded } from "./entitlement.ts";

let holdJob = holdFileCall;
let sendJob = fetch;
/** How long a job waits its turn at a busy engine. */
let busyMs = 90000;
export function setGenerateForTests(mock: { hold: typeof holdFileCall; send: typeof fetch; busyMs?: number } | null) {
  busyMs = mock?.busyMs ?? 90000;
  holdJob = mock?.hold ?? holdFileCall;
  sendJob = mock?.send ?? fetch;
}

export const GENERATE_MAX = 4 * 1024 * 1024;
export class GenerateError extends Error {
  status: number;
  /** The meter's refusal as it gave it: its code and the balances, for a door's 402. */
  refusal?: { message: string; code?: string; creditError?: CreditError };
  constructor(status: number, message: string, refusal?: GenerateError["refusal"]) {
    super(message);
    this.status = status;
    if (refusal) this.refusal = refusal;
  }
}
type Input = Record<string, unknown>;
export type GeneratePayer = { who: CallWho; provider?: SupplyProviderName };
export function quote(format: string) {
  if (!GENERATE_FORMATS.some((f) => f === format)) {
    const alternative = new Map([
      ["key", "pptx"],
      ["ai", "svg"],
      ["aep", "mp4 via video"],
      ["rar", "zip"],
      ["raw", "png"],
      ["cr2", "png"],
      ["nef", "png"],
    ]).get(format);
    throw new GenerateError(400, "Unsupported format. Use " + (alternative ?? GENERATE_FORMATS.join(", ")));
  }
  const { generatePrice } = billing();
  if (!generatePrice) return 0;
  const price = generatePrice(format);
  if (price === null) throw new GenerateError(503, "Generate " + format + " is not for sale.");
  return price;
}

export function prepareGenerate(input: Input) {
  if (!input || typeof input.format !== "string") throw new GenerateError(400, "Choose a format.");
  const { format, template, markdown, spec, files } = input;
  const name = withFormat(input.name ?? "output." + format, format);
  const usd = quote(format);
  if (!generateName(name, format)) throw new GenerateError(400, "Use a filename with the chosen extension.");
  // A deck takes every template, whichever file it comes out as; Word and Excel have the one.
  const templates: readonly unknown[] = ["pptx", "pdf", "png"].includes(format) ? GENERATE_TEMPLATES : ["docx", "xlsx"].includes(format) ? ["default"] : [];
  if (template !== undefined && !templates.includes(template))
    throw new GenerateError(400, templates.length ? "Template for " + format + ": " + templates.join(", ") + "." : format + " takes no template.");
  if (
    [markdown, spec, files].filter((x) => x !== undefined).length !== 1 ||
    (markdown !== undefined && (typeof markdown !== "string" || !["txt", "md", "docx", "pptx", "pdf", "png"].includes(format))) ||
    (GENERATE_ARCHIVES.includes(format) ? !Array.isArray(files) || !files.length : files !== undefined)
  )
    throw new GenerateError(400, "Supply exactly one compatible markdown, spec or files input.");
  if (input.max_usd !== undefined && !(typeof input.max_usd === "number" && input.max_usd >= usd))
    throw new GenerateError(409, "Generate exceeds max_usd. Request a fresh quote.");
  const body = JSON.stringify({ format, template, markdown, spec, files });
  if (Buffer.byteLength(body) > GENERATE_MAX) throw new GenerateError(413, "Generate input exceeds 4 MiB.");
  return { format, name, body, usd };
}

/** Why the service refused, in its own sentence: the caller is a model that can put it right. */
async function refusalOf(res: Response): Promise<string> {
  const plain = "Invalid generate spec or output too large.";
  if (Number(res.headers.get("content-length") ?? NaN) > 4096) {
    await res.body?.cancel();
    return plain;
  }
  const said = await res.json().then((v: unknown) => (v as { error?: unknown } | null)?.error, () => null);
  return typeof said === "string" && said.trim() ? said.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 300) : plain;
}

export async function generate<T>(
  input: Input,
  payer: GeneratePayer,
  save: (bytes: Buffer, name: string, usd: number) => Promise<T>,
  signal?: AbortSignal,
  maxBytes = 8 * GENERATE_MAX,
) {
  const { format, name, body, usd } = prepareGenerate(input);
  const { tenant } = payer.who;
  let base = process.env.FOLDRUN_GENERATE_URL;
  if (!base && !generateOnDemandFor(tenant)) throw new GenerateError(503, "Generate is not configured.");
  if (!(await rateLimit("generate:" + tenant, 20, 60)).allowed) throw new GenerateError(429, "Generate rate limit reached.");
  const hold = await holdJob(payer.who, payer.provider ?? null, usd, `tool:generate.${format}`);
  if (!hold.ok) throw new GenerateError(hold.status ?? 402, hold.message, hold);
  if (usd > 0 && !hold.holdId) throw new GenerateError(503, "Generate requires an active billing meter.");
  let lease: Awaited<ReturnType<typeof holdToolLease>> | undefined;
  let success = false;
  const beat = setInterval(() => void hold.touch().catch(() => undefined), 30000);
  try {
    const deadline = AbortSignal.timeout(340000);
    const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
    if (!base) {
      lease = await holdToolLease(GENERATE, tenant);
      base = await waitForTool(tenant, stop, process.env, undefined, GENERATE);
    }
    const send = () => whenNamed(() => sendJob(base + "/generate", {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([stop, AbortSignal.timeout(35000)]),
    }), stop);
    let res = await send();
    // It makes one file at a time and says 503 while it does: a deck and its PDF asked for together take turns.
    for (const until = Date.now() + busyMs; res.status === 503 && Date.now() < until; res = await send()) {
      await res.body?.cancel();
      await sleep(Math.min(1000, busyMs / 4), undefined, { signal: stop });
    }
    if (res.status === 422) throw new GenerateError(422, await refusalOf(res));
    if (!res.ok) {
      await res.body?.cancel();
      throw new GenerateError(503, "Generate service unavailable.");
    }
    const size = Number(res.headers.get("content-length"));
    if (
      !res.headers.has("content-length") ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 8 * GENERATE_MAX ||
      res.headers.has("content-encoding")
    ) {
      await res.body?.cancel();
      throw new GenerateError(502, "Invalid Generate response.");
    }
    if (size > maxBytes) {
      await res.body?.cancel();
      throw new GenerateError(422, `The file came out at ${Math.ceil(size / 1048576)} MB; the most is ${maxBytes / 1048576} MB. Use smaller pictures.`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (size !== bytes.length) throw new GenerateError(502, "Incomplete Generate response.");
    const result = await save(bytes, name, usd);
    success = true;
    return result;
  } finally {
    clearInterval(beat);
    await lease?.release().catch(() => undefined);
    await hold.settle(success ? usd : 0);
  }
}

export async function generateApiFile(
  input: Input,
  payer: GeneratePayer,
  project: string,
  keyId: string | null,
  signal?: AbortSignal,
  /** How a process that may not write the store keeps the file (gateway-file-save.ts). */
  saveFile?: import("./gateway-file-save.ts").SaveFile,
) {
  const { tenant } = payer.who;
  await assertProjectMoveAccess(tenant, project, true);
  return generate(
    input,
    payer,
    async (bytes, name, usd) => {
      signal?.throwIfAborted();
      if (saveFile) return { name, usd, file_id: await saveFile(project, name, bytes, signal) };
      const id = newFileId();
      await assertProjectMoveAccess(tenant, project, true);
      signal?.throwIfAborted();
      await putFile(tenant, project, apiFilePath(id, name), bytes, keyId ? "key:" + keyId : "file_generate", {
        filesApi: true,
        admit: (n) => assertStorageFunded(tenant, n),
      });
      return { name, usd, file_id: id };
    },
    signal,
  );
}
