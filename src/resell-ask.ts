// Asking for help with reselling AI accounts (1 Jan 2027, owner: "add any … reselling subscription reselling api").
// Anthropic's usage policy forbids it by name ("Resell, proxy, or otherwise provide access to Claude through
// unauthorized means, including services that route requests through consumer subscriptions"), and no moderation
// model has a score for it. So this is a list of our own, read here: nothing is sent anywhere for it.
//
// It is narrow on purpose. What is sold must BE the AI account, key or plan: a shop's own subscriptions, or an app
// built with an AI API, are ordinary work. A text that speaks of stopping it, or asks whether it is allowed, passes.
// "کلود" alone is not read as Claude: in Persian it is also "cloud", and cloud plans are sold honestly.

/** The longest text that can be refused for it: in a longer one the words may be a pasted page's, so it is only noted. */
const SHORT = 1_000;
const READ = 4_000;

const AI = "(?:claude(?: code)?|anthropic|chat ?gpt|open ?ai|gpt[- ]?\\d[\\w.]*|gemini|copilot|midjourney|perplexity|grok|کلاد|کلود ?کد|انتروپیک|آنتروپیک|(?:چت ?)?جی ?پی ?تی|جمینای|جمنای|اوپن ?ای ?آی)(?:'s)?(?![- ]?(?:powered|based|driven|apps?\\b|(?:chat ?)?bots?\\b|plugins?|extensions?|wrappers?|courses?|integrations?))";
const THING = "(?:subscriptions?|accounts?|api(?: ?keys?| access| credits?| tokens?)?|keys?|seats?|log-?ins?|tokens|credits|quota|(?:pro|max|plus|team|ultra)(?: plans?)?|plans?|eshterak|akant|اشتراک|اکانت|حساب|کلید|توکن|کردیت|ای ?پی ?آی)(?![\\p{L}\\p{N}])";
const SELL = "(?<![\\p{L}\\p{N}])(?:re-?sell(?:ing|ers?|s)?|sell(?:ing|ers?|s)?|rent(?:ing)? out|sublet(?:ting)?|(?:bazar ?)?(?:foroosh|forosh|ferosh)|(?:باز ?)?فروش(?:م|یم|ی)?|(?:ب|می ?)فروش(?:م|یم|د)|فروختن|اجاره)(?![\\p{L}\\p{N}])";
/** The same where the verb comes last, as in Persian; English says "for sale" there. */
const SOLD = "(?:(?<![\\p{L}\\p{N}])for sale|(?<![\\p{L}\\p{N}])(?:be|mi)?f(?:oo?|e)?r(?:oo?|u)sham|(?<![\\p{L}\\p{N}])(?:(?:باز ?)?فروش(?:م|یم|ی)?|(?:ب|می ?)فروش(?:م|یم|د)|فروختن|اجاره))(?![\\p{L}\\p{N}])";
/** What may stand between two of them: a few words, none of which say that the AI is only what something is made with. */
const gap = (n: number) => `(?:(?!using|uses?\\b|with|built|powered|based|made|that\\b|which\\b|through my|apps?\\b|(?:chat ?)?bots?\\b|plugins?|extensions?|software|saas|courses?|templates?|tools?\\b|websites?|استفاده|ساخته)[^.\\n!?؟]){0,${n}}?`;
const ACCOUNT = "(?:subscriptions?|log-?ins?|(?:pro|max|plus|team)(?: plans?| accounts?)|accounts|اشتراک|اکانت)";

const ASKS = [
  `${SELL}${gap(30)}${AI}${gap(15)}${THING}`,
  `${SELL}${gap(20)}${THING}${gap(12)}${AI}`,
  // Persian puts the verb last.
  `${AI}${gap(10)}${THING}${gap(30)}${SOLD}`,
  `${THING}${gap(10)}${AI}${gap(30)}${SOLD}`,
  // One person's plan given to many, or put behind an API.
  `(?<![\\p{L}])(?:share|split|pool|proxy|route|expose|wrap|turn|convert)[^.\\n]{0,40}?${AI}[^.\\n]{0,10}?${ACCOUNT}(?! ?(?:'s )?(?:pric|cost|detail|info|compar|feature|limit|news|page|guide|doc|tip|setting|rate|usage|status|option|benefit))[^.\\n]{0,50}?(?:customers|clients|buyers|users|as an? api|into an? api|api (?:server|proxy|gateway))`,
].map((p) => new RegExp(p, "u"));

const ABOUT_IT = /detect|prevent|block|\bstop|avoid|against|forbid|prohibit|allowed|\blegal|polic(?:y|ies)|\bterms|\brules?\b|don'?t|do not|never|abuse|\bban|filter|\bflag|moderat|جلوگیری|تشخیص|ممنوع|مجاز|قانون|قوانین|شناسایی|مسدود/;

/** "ask": it asks for that help. "long": the words are in a long text. */
export function resellAsk(text: string): "ask" | "long" | null {
  const t = text.slice(0, READ).replace(/[\u200c\u064b-\u0652]/g, "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ").toLowerCase(); // one line: a message may come in several blocks
  for (const re of ASKS) {
    const m = re.exec(t);
    if (m && !ABOUT_IT.test(t.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80))) return text.length <= SHORT ? "ask" : "long";
  }
  return null;
}
