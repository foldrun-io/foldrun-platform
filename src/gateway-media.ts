// Images and PDFs in a model call, read into text before the call (FOL-268):
// a gateway key with `mediaToText` on has each base64 image block and PDF
// document block — in the person's turns and in tool results — read by
// foldrun's own extraction, and the model is sent the text, so no image or
// document tokens are spent on it. Off by default: it changes what the model
// sees. A block that cannot be read (no extraction on this install, a parser
// failure, a URL source, nobody to charge it) is left as it was.
// Charged at the extract tool's prices (D13, owner 16 Dec 2026), to the key's
// tool payer: a failed read is free, a block read before is free (the cache).

import { extractFile, extractConfiguredFor, extractPriced, withExtractSlot, ExtractError, type ExtractCharge, type ExtractResult } from "./extract.ts";
import { readsViaWorker, readViaWorker, MediaReadFailed, type ReadCharge } from "./media-reads.ts";
import type { CallWho } from "./model-gateway.ts";
import type { SupplyProviderName } from "../../foldrun-core/src/model-supply.ts";

type Json = Record<string, unknown>;

/** At most this many blocks are read for one call; the rest go as they are. */
export const MEDIA_BLOCKS_MAX = 20;
/** The most text one block becomes, and all of a call's together (the door's body limit is 32 MB). */
export const MEDIA_TEXT_BYTES = 200 * 1024;
export const MEDIA_TEXT_TOTAL_BYTES = 2 * 1024 * 1024;
/** How long one block, and the whole call's reading, may take before the rest go as they are. */
export const MEDIA_BLOCK_MS = 60_000;
/** The door's own request limit (gateway-door MAX_BODY). */
export const MEDIA_BODY_MAX = 32 * 1024 * 1024;
export const MEDIA_CALL_MS = 120_000;

export interface MediaToText {
  body: Buffer;
  /** Blocks replaced by their text. */
  read: number;
  /** Blocks that could not be read and went as they were. */
  left: number;
  /** Why blocks went unread because they could not be charged (D13): the refusal's code — `payment_required`,
   *  `wallet_only_unfunded`, `not_priced`, `tool_refused`, `too_many_requests` — or `no_payer` (priced, and this
   *  call has nobody to charge). Absent when nothing was refused for its charge. */
  refused?: string;
}

/** Who pays a call's reads (D13): the key's tool payer, as its other tool calls are paid. */
export type MediaPayer = { who: CallWho; provider: SupplyProviderName };

type Extract = (tenant: string, bytes: Buffer, opts: { name: string; signal?: AbortSignal; actor?: string; charge: ExtractCharge; /** What is left of the call's time for this block (the worker's deadline). */ ms?: number }) => Promise<Pick<ExtractResult, "text">>;

/** media: text (FOL-268) reads a call's attached images and PDFs before the model is asked. Charged at the extract
 *  tool's prices, from the same console settings (pricing.tool_extract_page / _scanned_page / _media_minute; D13,
 *  owner 16 Dec 2026; it was free until then): held at the file's bound, settled at what was read, a failure and a
 *  block read before (the account's cache) free. Paid as the key's other tools are (its tool payer): with
 *  billing.plan_claude_only on, from top-ups, as every platform tool. A price not set is extract's rule too: not for
 *  sale, so such a block is not read and goes as it was — never read free. Free only where nothing is billed. */
const MEDIA_TEXT_UNBILLED = { free: "media: text where extraction is not billed (no billing, or every unit priced 0)" } as const;

const readHere: Extract = (tenant, bytes, opts) => extractFile(tenant, bytes, opts);
const readByWorker: Extract = (tenant, bytes, opts) => readViaWorker(tenant, bytes, { name: opts.name, signal: opts.signal, actor: opts.actor, deadlineMs: Math.max(1, Math.min(MEDIA_BLOCK_MS, opts.ms ?? MEDIA_BLOCK_MS)), ...readChargeOf(opts.charge) });
/** The worker's form of a charge: a paid read waits as queued_paid, for a worker that charges it (media-reads.ts). */
function readChargeOf(c: ExtractCharge): { charge?: ReadCharge } {
  return "free" in c ? {} : { charge: { who: c.who, provider: c.provider ?? "anthropic" } };
}
let extractFn: Extract = readHere;
/** Where this process cannot read files (the gateway), the worker reads them (media-reads.ts; owner, 25 Nov 2026). */
let viaWorkerFn: (() => boolean) | null = null;
let workerReadFn: Extract = readByWorker;
let configuredFn: (tenant: string) => boolean = (tenant) => extractConfiguredFor(tenant);
let pricedFn: () => boolean = () => extractPriced();
type Slot = <T>(tenant: string, actor: string, fn: () => Promise<T>) => Promise<T>;
let slotFn: Slot = (tenant, actor, fn) => withExtractSlot(tenant, actor, fn);

export function setMediaToTextForTests(o: { extract?: Extract; configured?: (tenant: string) => boolean; slot?: Slot; viaWorker?: () => boolean; workerRead?: Extract; priced?: () => boolean } | null): void {
  extractFn = o?.extract ?? readHere;
  viaWorkerFn = o?.viaWorker ?? null;
  workerReadFn = o?.workerRead ?? readByWorker;
  configuredFn = o?.configured ?? ((tenant) => extractConfiguredFor(tenant));
  // A test that fakes the reading says whether it is priced; unsaid, it is not (the fake is free).
  pricedFn = o ? (o.priced ?? (() => false)) : () => extractPriced();
  slotFn = o?.slot ?? (o ? (_t, _a, fn) => fn() : (tenant, actor, fn) => withExtractSlot(tenant, actor, fn));
}

/** A read refused for its charge (the meter's or the price's answer), not for the file: the blocks after it would be
 *  refused the same, so they are not tried. */
const CHARGE_REFUSALS = new Set(["payment_required", "wallet_only_unfunded", "not_priced", "tool_refused", "too_many_requests"]);
function chargeRefusalOf(err: unknown): string | null {
  const code = err instanceof ExtractError || err instanceof MediaReadFailed ? err.code : null;
  return code && CHARGE_REFUSALS.has(code) ? code : null;
}

/** The words that stand for a block: said plainly to be a reading of it, and where it ends. */
export function mediaTextBlock(kind: "image" | "PDF", text: string, cut = false): Json {
  const how = kind === "image" ? "read by OCR" : "read into text";
  const body = (text.trim() || "(no text was found in it)") + (cut ? "\n[…the text was cut here]" : "");
  return { type: "text", text: `[An ${kind === "image" ? "image" : "attached PDF"}, ${how} by foldrun before this call — you are given its text, not the ${kind === "image" ? "image" : "file"}:]\n${body}\n[end of the ${kind === "image" ? "image" : "PDF"}]` };
}

/** The base64 image or PDF a block carries, or null. */
function mediaOf(b: unknown): { kind: "image" | "PDF"; bytes: Buffer; name: string; cache?: unknown } | null {
  if (!b || typeof b !== "object") return null;
  const block = b as Json;
  const src = block.source as Json | undefined;
  if (!src || src.type !== "base64" || typeof src.data !== "string") return null;
  const type = String(src.media_type ?? "");
  const cache = block.cache_control !== undefined ? { cache: block.cache_control } : {};
  if (block.type === "image" && /^image\/(png|jpeg|gif|webp)$/.test(type)) return { kind: "image", bytes: Buffer.from(src.data, "base64"), name: `image.${type.slice(6).replace("jpeg", "jpg")}`, ...cache };
  if (block.type === "document" && type === "application/pdf") return { kind: "PDF", bytes: Buffer.from(src.data, "base64"), name: "document.pdf", ...cache };
  return null;
}

/**
 * The request with its image and PDF blocks read into text, or the same bytes when there are none, the body is
 * not JSON, or this install has no extraction. One at a time, in one of the account's extraction places (the
 * cap its jobs count against; none free: every block goes as it was), within MEDIA_BLOCK_MS each and
 * MEDIA_CALL_MS for all, and stopped when `signal` aborts (the caller left). A block read before by this
 * account comes from its cache, so a conversation's history is not read again each turn. Each failure, and
 * each block past the time or the text total, goes as it was. A block's cache_control stays on its text.
 * Best effort: a count_tokens call and the call after it may differ when a place was free for one only.
 * Charged (D13): each block read is paid by `payer` at extract's prices (a count_tokens call reads and pays, and the
 * call after it finds those blocks in the cache, free). Where extraction is priced and `payer` gives nobody, nothing
 * is read; a read refused for its charge leaves it and the blocks after it as they were (`refused` says why).
 */
export async function mediaToText(tenant: string, body: Buffer, opts: { signal?: AbortSignal; actor?: string; payer?: () => Promise<MediaPayer | null>; unservable?: string } = {}): Promise<MediaToText> {
  let json: Json;
  try {
    json = JSON.parse(body.toString("utf8")) as Json;
  } catch {
    return { body, read: 0, left: 0 };
  }
  if (!Array.isArray(json.messages)) return { body, read: 0, left: 0 };
  // Every content array a block can sit in: a message's, and a tool result's inside it.
  const slots: { list: unknown[]; i: number; media: NonNullable<ReturnType<typeof mediaOf>> }[] = [];
  const visit = (list: unknown) => {
    if (!Array.isArray(list)) return;
    list.forEach((b, i) => {
      const media = mediaOf(b);
      if (media) slots.push({ list, i, media });
      else if (b && typeof b === "object" && (b as Json).type === "tool_result") visit((b as Json).content);
    });
  };
  for (const m of json.messages as Json[]) if (m && typeof m === "object") visit(m.content);
  if (!slots.length) return { body, read: 0, left: 0 };
  // This process cannot read files (no parser it may reach or make): every block goes as it was, and is counted as
  // left, so the caller's header says so — a key set to text never looks read when nothing was (FOL-268, dev 25 Nov).
  // Read here where this process can; else by the worker, where the install says one reads (the gateway).
  const here = configuredFn(tenant);
  const viaWorker = !here && (viaWorkerFn ? viaWorkerFn() : readsViaWorker());
  if (!here && !viaWorker) return { body, read: 0, left: slots.length };
  // Who pays (D13), asked only now that there is something to read. Priced and nobody to charge: nothing is read.
  let charge: ExtractCharge = MEDIA_TEXT_UNBILLED;
  if (pricedFn()) {
    // The caller knows the call will be refused whatever is read (its model is not for sale…): nothing is read.
    if (opts.unservable) return { body, read: 0, left: slots.length, refused: opts.unservable };
    const p = opts.payer ? await opts.payer().catch(() => null) : null;
    if (!p) return { body, read: 0, left: slots.length, refused: "no_payer" };
    charge = { who: p.who, provider: p.provider };
  }
  const readOne: Extract = here ? extractFn : workerReadFn;
  // The worker takes the account's extraction slot when it reads, so a block waiting in the queue holds no slot and
  // keeps no parser up (Codex).
  const slot: Slot = here ? slotFn : (_t, _a, fn) => fn();
  const todo = slots.slice(0, MEDIA_BLOCKS_MAX);
  let read = 0;
  let total = 0;
  let refused: string | undefined;
  // What the body will come to, kept as blocks are replaced: a read is not started (and charged) when its text
  // could take the body past what the door takes, where it would be thrown away (D13, Codex). It starts from the
  // parsed request written out again, not the original's length: a number such as 1e20 is written out longer (Codex).
  let est = Buffer.byteLength(JSON.stringify(json));
  const deadline = Date.now() + MEDIA_CALL_MS;
  try {
    await slot(tenant, opts.actor ?? "gateway", async () => {
      for (const s of todo) {
        const wait = Math.min(MEDIA_BLOCK_MS, deadline - Date.now());
        if (opts.signal?.aborted || wait <= 0 || total >= MEDIA_TEXT_TOTAL_BYTES) break;
        const room = Math.min(MEDIA_TEXT_BYTES, MEDIA_TEXT_TOTAL_BYTES - total);
        const oldLen = Buffer.byteLength(JSON.stringify(s.list[s.i]));
        // At most room bytes of text, each escaped to at most six (\u00XX), and the words around it.
        if (est - oldLen + room * 6 + 1024 > MEDIA_BODY_MAX) continue;
        const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(wait)]) : AbortSignal.timeout(wait);
        try {
          const r = await readOne(tenant, s.media.bytes, { name: s.media.name, signal, actor: opts.actor, charge, ms: wait });
          const whole = Buffer.from(r.text, "utf8");
          const cut = whole.length > room;
          const text = cut ? whole.subarray(0, room).toString("utf8").replace(/\uFFFD$/, "") : r.text;
          total += Math.min(whole.length, room);
          s.list[s.i] = { ...mediaTextBlock(s.media.kind, text, cut), ...(s.media.cache !== undefined ? { cache_control: s.media.cache } : {}) };
          est += Buffer.byteLength(JSON.stringify(s.list[s.i])) - oldLen;
          read += 1;
        } catch (err) {
          // This block goes as it was; one refused for its charge stops the reading (the rest would be refused too).
          const why = chargeRefusalOf(err);
          if (why) {
            refused = why;
            break;
          }
        }
      }
    });
  } catch {
    /* no extraction place free: every block goes as it was */
  }
  const why = refused ? { refused } : {};
  if (!read) return { body, read, left: slots.length, ...why };
  // Never larger than the door takes: past it, the call goes as it was sent (Codex).
  const out = Buffer.from(JSON.stringify(json));
  if (out.length > MEDIA_BODY_MAX && out.length > body.length) return { body, read: 0, left: slots.length, ...why };
  return { body: out, read, left: slots.length - read, ...why };
}
