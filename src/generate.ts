import { GENERATE_FORMATS } from "../../foldrun-core/src/frontmatter-fields.ts";
import { generateName } from "../../foldrun-core/src/generate-input.ts";
import { apiFilePath, newFileId } from "../../foldrun-core/src/api-files.ts";
import { putFile } from "../../foldrun-core/src/storage.ts";
import type { SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";
import { billing } from "./billing.ts";
import { rateLimit } from "./cache.ts";
import { GENERATE, generateOnDemandFor, holdToolLease, waitForTool } from "./tool-pod.ts";
import { holdFileCall, type CallWho } from "./model-gateway.ts";
import { assertProjectMoveAccess } from "./project-move-fence.ts";
import { assertStorageFunded } from "./entitlement.ts";

let holdJob = holdFileCall;
let sendJob = fetch;
export function setGenerateForTests(mock: { hold: typeof holdFileCall; send: typeof fetch } | null) {
  holdJob = mock?.hold ?? holdFileCall;
  sendJob = mock?.send ?? fetch;
}

export const GENERATE_MAX = 4 * 1024 * 1024;
export class GenerateError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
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
  const { format, name = "output." + format, template, markdown, spec, files } = input;
  const usd = quote(format);
  if (!generateName(name, format)) throw new GenerateError(400, "Use a filename with the chosen extension.");
  if (template !== undefined && (template !== "default" || !["pptx", "xlsx", "docx"].includes(format)))
    throw new GenerateError(400, "Only Office files take template default.");
  if (
    [markdown, spec, files].filter((x) => x !== undefined).length !== 1 ||
    (markdown !== undefined && (typeof markdown !== "string" || !["txt", "md", "docx", "pptx", "pdf", "png"].includes(format))) ||
    (format === "zip" ? !Array.isArray(files) || !files.length : files !== undefined)
  )
    throw new GenerateError(400, "Supply exactly one compatible markdown, spec or files input.");
  if (input.max_usd !== undefined && !(typeof input.max_usd === "number" && input.max_usd >= usd))
    throw new GenerateError(409, "Generate exceeds max_usd. Request a fresh quote.");
  const body = JSON.stringify({ format, template, markdown, spec, files });
  if (Buffer.byteLength(body) > GENERATE_MAX) throw new GenerateError(413, "Generate input exceeds 4 MiB.");
  return { format, name, body, usd };
}

export async function generate<T>(
  input: Input,
  payer: GeneratePayer,
  save: (bytes: Buffer, name: string, usd: number) => Promise<T>,
  signal?: AbortSignal,
) {
  const { format, name, body, usd } = prepareGenerate(input);
  const { tenant } = payer.who;
  let base = process.env.FOLDRUN_GENERATE_URL;
  if (!base && !generateOnDemandFor(tenant)) throw new GenerateError(503, "Generate is not configured.");
  if (!(await rateLimit("generate:" + tenant, 20, 60)).allowed) throw new GenerateError(429, "Generate rate limit reached.");
  const hold = await holdJob(payer.who, payer.provider ?? null, usd, `tool:generate.${format}`);
  if (!hold.ok) throw new GenerateError(hold.status ?? 402, hold.message);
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
    const res = await sendJob(base + "/generate", {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([stop, AbortSignal.timeout(35000)]),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new GenerateError(
        res.status === 422 ? 422 : 503,
        res.status === 422 ? "Invalid generate spec or output too large." : "Generate service unavailable.",
      );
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
) {
  const { tenant } = payer.who;
  await assertProjectMoveAccess(tenant, project, true);
  return generate(
    input,
    payer,
    async (bytes, name, usd) => {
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
