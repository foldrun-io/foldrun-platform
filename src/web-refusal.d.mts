export type RefusalReason = "bot_check" | "access_denied" | "http_status" | "timeout" | "unreachable" | "site_rate_limit" | "key_limit" | "organization_limit" | "platform_busy";
/** Why a page could not be read. `retry_after`: seconds, for our own limits. */
export interface Refusal { reason: RefusalReason; status?: number; retry_after?: number }
export const REFUSALS: RefusalReason[];
export function refusalOf(page: { status?: number | null; header?: (name: string) => string | null | undefined; title?: string | null; text?: string | null; html?: string | null }): Refusal | null;
export function statusRefusal(status: number): Refusal;
export function thrownRefusal(err: unknown, signal?: AbortSignal): Refusal;
export function refusalText(r: Refusal, browser?: string, windowSetting?: boolean): string;
export function refusalLine(r: Refusal, windowSetting?: boolean): string;
export function refusalIn(text: string | null | undefined): Refusal | null;
export function refusalFields(r: Refusal): { reason: RefusalReason; http_status?: number; retry_after?: number };
export function readRefusal(o: unknown): Refusal | null;
