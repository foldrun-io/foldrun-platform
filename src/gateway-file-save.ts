// A file made for a /v1/messages caller (file_generate), kept in the project
// the request names. The gateway faces the internet and may only READ a
// project's files: it has no project folder on its disk and no permission to
// write to the store. So the file goes in by the customers' own door, the web
// tier's POST /v1/files, with the caller's own key: who may write there, the
// quota, the storage funding and the record are that route's, as for any upload.
import { parseFileId } from "../../foldrun-core/src/api-files.ts";
import { GenerateError } from "./generate.ts";
import { PROJECT_HEADER } from "./file-project.ts";

export type SaveFile = (project: string, name: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;

/** Where the web tier answers inside the cluster. Unset (one process holds everything): the file is saved here. */
export const webFilesUrl = (env: NodeJS.ProcessEnv = process.env): string | null => env.FOLDRUN_WEB_INTERNAL_URL?.replace(/\/+$/, "") || null;

/** `keys`: every key the request carries (gateway-door.ts presentedKeys); the first may be a stale one. */
export function webFileSaver(keys: string[], send: typeof fetch = fetch): SaveFile | undefined {
  const base = webFilesUrl();
  if (!base) return undefined;
  return async (project, name, bytes, signal) => {
    if (!keys.length) throw new GenerateError(503, "The file was made but could not be saved: this call carries no key to save it with.");
    const limit = AbortSignal.timeout(60_000);
    const put = (key: string) => {
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(bytes)]), name);
      return send(`${base}/v1/files`, {
        method: "POST", body: form, redirect: "error",
        headers: { authorization: `Bearer ${key}`, [PROJECT_HEADER]: project },
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
    };
    let res = await put(keys[0]);
    for (const next of keys.slice(1)) {
      if (res.status !== 401) break;
      await res.body?.cancel();
      res = await put(next);
    }
    const answer = (await res.json().catch(() => null)) as { id?: unknown; error?: { message?: unknown } } | null;
    if (res.ok && typeof answer?.id === "string" && parseFileId(answer.id)) return answer.id;
    const why = typeof answer?.error?.message === "string" ? answer.error.message.slice(0, 300) : "try again in a moment";
    // A refusal is the caller's to fix (the project, the quota, the credits) and is passed on; a failure is ours.
    throw new GenerateError(res.status >= 400 && res.status < 500 ? res.status : 503, `The file was made but could not be saved: ${why}`);
  };
}
