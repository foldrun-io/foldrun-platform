import { AnthropicError } from "@anthropic-ai/sdk/core/error";
import { Stream } from "@anthropic-ai/sdk/core/streaming";
import { BetaMessageStream } from "@anthropic-ai/sdk/lib/BetaMessageStream";

/** Anthropic's error types and the HTTP status each comes with. */
const ERROR_STATUS: Record<string, number> = {
  invalid_request_error: 400, authentication_error: 401, billing_error: 402, permission_error: 403,
  not_found_error: 404, request_too_large: 413, rate_limit_error: 429, api_error: 500,
  timeout_error: 504, overloaded_error: 529,
};

/** The status an error type comes with; api_error's for one it does not have. */
export function providerErrorStatus(type: string | null): number {
  return type !== null && Object.hasOwn(ERROR_STATUS, type) ? ERROR_STATUS[type]! : 500;
}

/** An `error` event the provider sent inside the stream: its own type and
 *  message, so a non-streaming caller gets the same refusal it would have
 *  got as a JSON reply, not a generic broken-stream error. */
export class ProviderStreamError extends Error {
  readonly type: string;
  readonly status: number;
  constructor(error: unknown) {
    const e = (error && typeof error === "object" ? error : {}) as { type?: unknown; message?: unknown };
    const type = typeof e.type === "string" && Object.hasOwn(ERROR_STATUS, e.type) ? e.type : "api_error";
    super(typeof e.message === "string" && e.message ? e.message : "the model provider returned an error");
    this.type = type;
    this.status = ERROR_STATUS[type]!;
  }
}

/** Collect the provider's events into the same Messages JSON a non-streaming
 * client expects. Account for the original bytes even if the stream breaks. */
export async function collectAnthropicMessage(body: ReadableStream<Uint8Array>, feed: (chunk: Uint8Array) => void) {
  let size = 0;
  const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      feed(chunk);
      size += chunk.byteLength;
      if (size > 64 * 1024 * 1024) throw new Error("provider response exceeded the collection limit");
      controller.enqueue(chunk);
    },
  }));
  // Auto mode's verdict on the reply's actions: in the last message_delta, and
  // at the top level of a whole message. The SDK does not carry it over; a
  // caller without it denies the action.
  let verdict: unknown;
  const events = new Stream(async function* () {
    for await (const frame of Stream.rawEvents(new Response(counted))) {
      if (!frame.data || frame.event === "ping") continue;
      const data = JSON.parse(frame.data);
      if (data.type === "ping") continue;
      if (data.type === "error") throw new ProviderStreamError(data.error);
      if (data.type === "message_delta") verdict = data.safeguard_results ?? data.delta?.safeguard_results ?? verdict;
      yield data;
    }
  }, new AbortController());
  const stream = BetaMessageStream.fromReadableStream(events.toReadableStream());
  try {
    const { parsed_output: _sdkField, ...message } = await stream.finalMessage();
    return verdict === undefined ? message : { ...message, safeguard_results: verdict };
  } catch (err) {
    // The SDK wraps what the event source threw (AnthropicError, cause =
    // the original): hand the original back, so the caller still sees the
    // provider's own error, or the line's (a body timeout is a timeout).
    for (let e: unknown = err; e instanceof Error; e = e.cause) if (e instanceof ProviderStreamError) throw e;
    if (err instanceof AnthropicError && !(err as { status?: unknown }).status && err.cause instanceof Error) throw err.cause;
    throw err;
  }
}
