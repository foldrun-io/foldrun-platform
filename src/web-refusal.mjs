// Why a page could not be read: the one place that recognises a refusal (a
// bot check, a block page) and puts it in words.
//
// This file is the source. The gateway imports it, and the gallery's web tool
// ships it as web/refusal.mjs (tests/web-refusal.test.ts holds the two equal;
// after an edit: node scripts/gallery-file.mjs web/refusal.mjs inject src/web-refusal.mjs).
// So: plain JavaScript, no imports.
//
// It only says what happened. foldrun does not try to get round a site's
// check, and the words never suggest it.

export const REFUSALS = ["bot_check", "access_denied", "http_status", "timeout", "unreachable", "site_rate_limit", "key_limit", "organization_limit", "platform_busy"];

/** A refusal page is short. A longer page is content, whatever it mentions. */
const SHORT = 1500;
/** Whole titles or opening lines, never words inside a sentence. */
const HUMAN = /^(?:please |let's )?(?:verify|verifying|confirm)(?: that)? you(?:'re| are)(?: a)? human(?: by completing the action below)?(?:\. this may take a few seconds)?$/;
const CHECK = [
  /^just a moment$/,
  /^performing security verification$/,
  /^vercel security checkpoint$/,
  /^we're verifying your browser$/,
  /^checking your browser before accessing\b.{0,100}$/,
  HUMAN,
];
const DENIED = [/^access denied$/, /^attention required! \| cloudflare$/, /^sorry, you have been blocked$/];
/** What only the vendors' own pages carry: Cloudflare's Ray ID, Akamai's
 *  reference, and the script of a challenge page (never of an ordinary page
 *  behind the same vendor). Words alone, or a status alone, prove nothing:
 *  one's own error page has those too. */
const RAY = /\bray id:?\s*[\da-f]{16}\b/i;
const REFERENCE = /\breference #\s*[\da-f]+(?:\.[\da-f]+){2,}/i;
const CHALLENGE_SCRIPT = /\b_cf_chl_opt\b|\/cdn-cgi\/challenge-platform\/h\/|\/\.well-known\/vercel\/security\//;
const HOST = /^[\w-]+(?:\.[\w-]+)+$/;

const line = (s) => String(s ?? "").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim().replace(/^#+ /, "").replace(/(?:\s*(?:\.|\u2026))+$/, "").toLowerCase();

/**
 * The refusal a page is, or null when it is a page to read: null too for a
 * check in words or a language not known here.
 * `header` reads one response header; `text` is the page's visible text;
 * `html` its source, or its scripts, when there is one.
 */
export function refusalOf({ status = null, header = () => null, title = "", text = "", html = "" }) {
  const body = String(text ?? "").trim();
  if (body.length > SHORT) return null;
  const said = (reason) => ({ reason, ...(status >= 400 ? { status } : {}) });
  const vercel = header("x-vercel-mitigated");
  if (header("cf-mitigated") === "challenge" || vercel === "challenge") return said("bot_check");
  if (vercel === "deny") return said("access_denied");
  const lines = body.split("\n").map(line).filter(Boolean);
  // Cloudflare's page opens with the site's own host name.
  const heads = [line(title), HOST.test(lines[0] ?? "") ? lines[1] : lines[0]].filter(Boolean);
  const is = (list, h) => list.some((re) => re.test(h));
  const vendor = RAY.test(body) || REFERENCE.test(body);
  if (heads.some((h) => is(CHECK, h))) {
    const nothingElse = is(CHECK, line(title)) && lines.every((l) => is(CHECK, l) || HOST.test(l) || l === "website owner? click here to fix");
    // A human check behind a refusing status: some sites write their own.
    const human = (status === 403 || status === 429) && heads.some((h) => HUMAN.test(h));
    if (vendor || nothingElse || human || CHALLENGE_SCRIPT.test(html ?? "")) return said("bot_check");
  }
  return vendor && heads.some((h) => is(DENIED, h)) ? said("access_denied") : null;
}

/** Why a plain request that failed with a status gave no page, when nothing shows who refused it. */
export function statusRefusal(status) {
  return { reason: status === 429 ? "site_rate_limit" : "http_status", status };
}

/** A request that threw: out of time, or no answer at all. */
export function thrownRefusal(err, signal) {
  const all = [err, err?.cause, signal?.aborted ? signal.reason : null].filter(Boolean);
  return { reason: all.some((e) => e.name === "TimeoutError" || /TIMEOUT|TIMEDOUT/.test(String(e.code ?? "")) || /\bTimeout \d+ms exceeded|ERR_(?:CONNECTION_)?TIMED_OUT/.test(String(e.message ?? ""))) ? "timeout" : "unreachable" };
}

const ELSEWHERE = "Do not repeat this call. Try the site's public RSS or Atom feed, or another source.";

/** The refusal in words a model can act on. `browser`: what to call the
 *  browser tool when this was a plain fetch; absent when it was the browser.
 *  `windowSetting`: an agent's browser that ran without a window. */
export function refusalText({ reason, status, retry_after }, browser, windowSetting = false) {
  const http = status ? ` (HTTP ${status})` : "";
  const open = browser ? ` If you have ${browser}, open the page there once.` : "";
  const again = ` Try again in ${retry_after ?? 10} seconds.`;
  switch (reason) {
    case "bot_check": return `The site answered with a bot check${http}, not the page. ${browser ? `Some checks finish by themselves in a browser.${open}` : "It refuses automated readers."} ${ELSEWHERE}${windowSetting ? " Some sites only render in a browser with a window: the agent's file has a setting for that, `headless: false` under `web.browse`." : ""}`;
    case "access_denied": return `The site refused access${http}. It does not allow this reader. ${ELSEWHERE}`;
    case "http_status":
      if (status === 404 || status === 410) return `The site has no page at this address${http}. Do not repeat this call. Check the address, or search for the page.`;
      if (status === 401) return `The page needs a sign-in${http}. ${ELSEWHERE}`;
      if (status === 403) return `The site refused this request${http}.${open} ${ELSEWHERE}`;
      return `The site answered with an error${http}, not the page.${open} ${ELSEWHERE}`;
    case "timeout": return `The page did not answer in time.${open} ${ELSEWHERE}`;
    case "unreachable": return "The page could not be reached: the address did not answer, sent too many redirects, or is not public. Do not repeat this call. Check the address, or use another source.";
    case "site_rate_limit": return `The site itself limits how often it is read${http}. This is the site's limit, not ours. ${ELSEWHERE}`;
    case "key_limit": return `This API key already has a browser call running. This is our limit, not the site's.${again}`;
    case "organization_limit": return `This organization already has as many of these calls running as it may. This is our limit, not the site's.${again}`;
    case "platform_busy": return `Our service is busy. This is our limit, not the site's.${again}`;
    default: return "";
  }
}

/** One line for a program's stderr, read back by refusalIn (from a job's error too, after its code). */
export const refusalLine = (r, windowSetting) => `refused: ${r.reason}${r.status ? `, HTTP ${r.status}` : ""}. ${refusalText(r, undefined, windowSetting)}`;
export function refusalIn(text) {
  const m = [...String(text ?? "").matchAll(/(?:^|\n)(?:[a-z_]+: )?refused: ([a-z_]+)(?:, HTTP (\d{3}))?\. /g)].pop();
  return m ? readRefusal({ reason: m[1], http_status: m[2] ? Number(m[2]) : undefined }) : null;
}

/** A refusal as the optional fields of an error block, and back. Only the
 *  closed list and plain numbers are read, so a replayed conversation cannot
 *  put its own words in the model's tool result. */
export const refusalFields = (r) => ({ reason: r.reason, ...(r.status ? { http_status: r.status } : {}), ...(r.retry_after ? { retry_after: r.retry_after } : {}) });
export function readRefusal(o) {
  if (!REFUSALS.includes(o?.reason)) return null;
  const whole = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : undefined);
  const status = whole(o.http_status, 100, 599);
  const retry = whole(o.retry_after, 1, 3600);
  return { reason: o.reason, ...(status ? { status } : {}), ...(retry ? { retry_after: retry } : {}) };
}
