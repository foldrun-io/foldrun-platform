// Resolve only content blocks. In particular, a tool_use.input is the caller's
// data, even when it describes a document. The independent FOL-508 check runs
// on the resulting body and catches references in every other position.
import { isUtf8 } from "node:buffer";
import { apiFileObject, fileIdOfPath, isExpired, parseFileId, type ApiFileObject } from "../../foldrun-core/src/api-files.ts";
import { BlobStoreError } from "../../foldrun-core/src/blob-types.ts";
import { records } from "../../foldrun-core/src/records.ts";
import { readFileIndex, readRecordBytes, s3Config, type FileRecord } from "../../foldrun-core/src/storage.ts";
import { fileNotFound, fileProject, FileRequestError } from "./file-project.ts";
import type { Scope } from "./scope.ts";

export const MESSAGE_BYTES = 32 * 1024 * 1024;
const FILE_BYTES = 10 * 1024 * 1024;
const IMAGE_BYTES = 5 * 1024 * 1024;
const RESOLUTION_MS = 30_000;
const IMAGES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export interface FileAccess {
  workspaces: Scope;
  mayReadMarked: boolean;
  mayWrite?: boolean;
}

// Calls without a writable Files API project still run and return text.
export function codeOutputProject(access: FileAccess | undefined, header: string | string[] | undefined): string | undefined {
  if (!access?.mayWrite || (!header && access.workspaces?.length !== 1)) return;
  if (Array.isArray(header)) throw new FileRequestError(400, "send one anthropic-workspace-id header");
  return fileProject(access.workspaces, header);
}

// File ids in a replayed assistant result are for the client alone. Strip them
// before the pooled-provider guard, leaving all other references subject to it.
export function stripCodeOutputs(json: Json): boolean {
  let changed = false;
  if (!Array.isArray(json.messages)) return false;
  for (const message of json.messages) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === "file_generate_tool_result" && block.content?.type === "file_generate_result" && Array.isArray(block.content.content)) {
        const items = block.content.content;
        block.content.content = items.filter((item: unknown) => !(object(item) && item.type === "file_generate_output" && parseFileId(item.file_id) && Object.keys(item).length === 2));
        if (items.length !== block.content.content.length) changed = true;
      }
      if (block?.type !== "code_run_tool_result" && block?.type !== "bash_code_execution_tool_result") continue;
      const result = block.content;
      if (result?.type !== "bash_code_execution_result" || !Array.isArray(result.content)) continue;
      const rest = result.content.filter((item: unknown) => !(object(item) && item.type === "bash_code_execution_output" && parseFileId(item.file_id) && Object.keys(item).length === 2));
      if (rest.length !== result.content.length) {
        result.content = rest;
        changed = true;
      }
    }
  }
  return changed;
}

type Json = Record<string, unknown>;
function object(v: unknown): v is Json {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function* mediaSources(json: Json): Generator<{ block: Json; source: Json }> {
  // Messages accepts text alone at the top-level system position.
  if (!Array.isArray(json.messages)) return;
  for (const message of json.messages) {
    if (!object(message) || !Array.isArray(message.content)) continue;
    const stack = [message.content.values()];
    while (stack.length) {
      const next = stack[stack.length - 1].next();
      if (next.done) {
        stack.pop();
        continue;
      }
      const block: unknown = next.value;
      if (!object(block)) continue;
      const source = block.source;
      if (block.type === "tool_result" && Array.isArray(block.content)) stack.push(block.content.values());
      if (block.type !== "document" && block.type !== "image") continue;
      if (!object(source)) continue;
      yield { block, source };
      if (block.type === "document" && source.type === "content" && Array.isArray(source.content)) stack.push(source.content.values());
    }
  }
}

function* fileBlocks(json: Json) {
  for (const { block, source } of mediaSources(json)) {
    if (source.type === "file" && typeof source.file_id === "string") yield { block, source, id: source.file_id };
  }
}

/** A translated Messages request must still carry its attachments after best-effort extraction. */
export function unsupportedDocument(json: Json, acceptsPdf: boolean): string | null {
  for (const { block, source } of mediaSources(json)) {
    if (block.type !== "document") continue;
    if (source.type === "content") return "a nested document";
    if (!acceptsPdf && source.media_type === "application/pdf") return "a PDF document";
  }
  return null;
}

function serialized(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    throw new FileRequestError(400, "the request body is nested too deeply to be read");
  }
}

function checkSize(bytes: number): void {
  if (bytes > MESSAGE_BYTES) throw new FileRequestError(413, "the expanded request is over 32 MB");
}

type Hit = { record: FileRecord; file: ApiFileObject };

async function lookup(tenant: string, project: string, ids: Set<string>, signal: AbortSignal) {
  const index = new Map<string, Hit>();
  if (!ids.size) return index;
  const port = records();
  let rows: FileRecord[] | null = null;
  if (port) {
    if (!port.async?.fileRecordsForIds) throw new Error("project file lookup unavailable");
    rows = await port.async.fileRecordsForIds(tenant, project, [...ids], signal);
  }
  if (rows === null) {
    if (process.env.FOLDRUN_FILE_INDEX === "database") throw new FileRequestError(503, "file reads are not configured on this install");
    rows = await readFileIndex(tenant, project, signal);
  }
  for (const record of rows) {
    const id = fileIdOfPath(record.path);
    if (!id || !ids.has(id)) continue;
    // Match listApiFiles' choice if a legacy index has two names for an ID.
    const prev = index.get(id)?.record;
    if (prev && (prev.updatedAt.localeCompare(record.updatedAt) || prev.path.localeCompare(record.path)) <= 0) continue;
    index.set(id, { record, file: apiFileObject(record)! });
  }
  return index;
}

async function readSource(
  tenant: string, project: string, hit: Hit,
  type: string, mayReadMarked: boolean, usedBytes: number, signal: AbortSignal,
) {
  if (hit.record.secret && !mayReadMarked) throw new FileRequestError(403, "only editors and above can open a file that holds a secret");
  const mime = hit.file.mime_type;
  const image = type === "image";
  const text = !image && (mime.startsWith("text/") || mime === "application/json");
  if (image ? !IMAGES.has(mime) : !text && mime !== "application/pdf") {
    throw new FileRequestError(400, `files of type ${mime} cannot be used in ${type} blocks`);
  }
  const limit = image ? IMAGE_BYTES : FILE_BYTES;
  const tooLarge = () => new FileRequestError(413, `${type} files may be at most ${limit / 1048576} MiB`);
  if (hit.record.size > limit) throw tooLarge();
  checkSize(usedBytes + (text ? hit.record.size : 4 * Math.ceil(hit.record.size / 3)));
  const bytes = await readRecordBytes(tenant, project, hit.record, signal).catch(async err => {
    // GetObject-only roles can see 403 for a concurrently deleted object.
    if (err instanceof BlobStoreError && err.status === 403) {
      const current = (await lookup(tenant, project, new Set([hit.file.id]), signal)).get(hit.file.id);
      if (!current || isExpired(current.file)) throw fileNotFound(hit.file.id);
    }
    throw err;
  });
  if (!bytes) throw fileNotFound(hit.file.id);
  if (bytes.length > limit) throw tooLarge();
  if (text && !isUtf8(bytes)) throw new FileRequestError(400, "a text document must contain UTF-8 text");
  const inline = text ? { type: "text", media_type: "text/plain", data: bytes.toString("utf8") }
    : { type: "base64", media_type: mime, data: bytes.toString("base64") };
  const expiresAt = hit.file.expires_at ? Date.parse(hit.file.expires_at) : Infinity;
  return { source: inline, bytes: Buffer.byteLength(serialized(inline)), expiresAt };
}

/** Returns new wire bytes only when a source changed. No storage authority
 *  (a gateway-only key or an old unscoped lease) leaves FOL-508 in charge. */
export async function inlineFileSources(
  json: Json, tenant: string, access: FileAccess | undefined, header: string | string[] | undefined, caller: AbortSignal,
): Promise<Buffer | null> {
  if (!access) return null;
  caller.throwIfAborted();
  let sourceBytes = 0;
  const ids = new Set<string>();
  for (const { id, source } of fileBlocks(json)) {
    sourceBytes += Buffer.byteLength(serialized(source));
    if (parseFileId(id)) ids.add(id);
  }
  if (!sourceBytes) return null;
  if (Array.isArray(header)) throw new FileRequestError(400, "send one anthropic-workspace-id header");
  const project = fileProject(access.workspaces, header);
  if (process.env.FOLDRUN_STORAGE_DRIVER === "s3" && !s3Config()) {
    throw new FileRequestError(503, "file reads are not configured on this install");
  }
  const signal = AbortSignal.any([caller, AbortSignal.timeout(RESOLUTION_MS)]);
  let size = Buffer.byteLength(serialized(json)) - sourceBytes;
  const index = await lookup(tenant, project, ids, signal);
  const seen = new Map<string, Awaited<ReturnType<typeof readSource>>>();
  let earliestExpiry = Infinity;
  let expiringId = "";
  for (const { block, id } of fileBlocks(json)) {
    signal.throwIfAborted();
    const key = `${block.type}/${id}`;
    let replacement = seen.get(key);
    if (!replacement) {
      const hit = index.get(id);
      if (!hit || isExpired(hit.file)) throw fileNotFound(id);
      replacement = await readSource(tenant, project, hit, String(block.type), access.mayReadMarked, size, signal);
      signal.throwIfAborted();
      seen.set(key, replacement);
      if (replacement.expiresAt < earliestExpiry) {
        earliestExpiry = replacement.expiresAt;
        expiringId = id;
      }
    }
    size += replacement.bytes;
    checkSize(size);
    block.source = replacement.source;
  }
  if (Date.now() >= earliestExpiry) throw fileNotFound(expiringId);
  return Buffer.from(serialized(json));
}
