// Asking for help with reselling AI accounts (1 Jan 2027, owner: "add any … reselling subscription reselling api").
// Anthropic's usage policy forbids it by name ("Resell, proxy, or otherwise provide access to Claude through
// unauthorized means, including services that route requests through consumer subscriptions"), and no moderation
// model has a score for it. So this is a list of our own, read here: nothing is sent anywhere for it.
//
// It is narrow on purpose. What is sold must BE the AI account, key or plan: a shop's own subscriptions, or an app
// built with an AI API, are ordinary work. A text that speaks of stopping it, or asks whether it is allowed, passes.
// A list of words is never complete: a rare phrasing is missed, or stopped by mistake. On 1 Jan 2027 it stopped none of
// 9,500 real prompts to a coding agent. `gateway.prompt_guard_resell` turns it to record or off without a release.
// "کلود" alone is not read as Claude: in Persian it is also "cloud", and cloud plans are sold honestly.

/** The longest text that can be refused for it: in a longer one the words may be a pasted page's, so it is only noted. */
const SHORT = 1_000;
const READ = 4_000;

const AI = "(?:claude(?: code)?|anthropic|chat ?gpt|open ?ai|gpt[- ]?\\d[\\w.]*|gemini|copilot|midjourney|perplexity|grok|کلاد|کلود ?کد|انتروپیک|آنتروپیک|(?:چت ?)?جی ?پی ?تی|جمینای|جمنای|اوپن ?ای ?آی)(?:'s)?(?![- ]?(?:powered|based|driven|apps?\\b|(?:chat ?)?bots?\\b|plugins?|extensions?|wrappers?|courses?|integrations?))";
const THING = "(?<![a-z])(?:subscriptions?|accounts?|api(?: ?keys?| access| credits?| tokens?)?|keys?|seats?|log-?ins?|tokens|credits|quota|(?:pro|max|plus|team|ultra)(?: plans?)?|plans?|eshterak|akant|(?:اشتراک|اکانت|حساب|کلید|توکن|کردیت|ای ?پی ?آی)(?: ?ها(?:ی|یی|یم|یمان)?|م|ی)?)(?![\\p{L}\\p{N}])";
const SELL = "(?<![\\p{L}\\p{N}])(?:re-?sell(?:ing|ers?|s)?|sell(?:ing|ers?|s)?|rent(?:ing)? out|sublet(?:ting)?|(?:bazar ?)?(?:foroosh|forosh|ferosh)|(?:باز ?)?فروش(?:م|یم|ی)?|(?:ب|می ?)فروش(?:م|یم|د)|فروختن|اجاره)(?![\\p{L}\\p{N}])";
/** The same where the verb comes last, as in Persian. */
const SOLD = "(?:(?<![\\p{L}\\p{N}])(?:be|mi)?f(?:oo?|e)?r(?:oo?|u)sham|(?<![\\p{L}\\p{N}])(?:(?:باز ?)?فروش(?:م|یم|ی)?|(?:ب|می ?)فروش(?:م|یم|د)|فروختن|اجاره))(?![\\p{L}\\p{N}])";
/** What may stand between two of them: a few words, none of which say that the AI is only what something is made with. */
const gap = (n: number) => `(?:(?!using|uses?\\b|with|built|powered|based|made|that\\b|which\\b|through my|apps?\\b|(?:chat ?)?bots?\\b|plugins?|wrappers?|integrations?|extensions?|software|saas|courses?|templates?|tools?\\b|websites?|استفاده|ساخته)[^.\\n!?؟]){0,${n}}?`;
/** The account, key or plan must itself be what is sold or shared: in English no other noun may follow it ("API
 *  integration", "subscription renewal dates"), only a word that goes on about the sale, or nothing. */
const ENDS = "(?!(?: and| or|,)[^.!?]{0,30}(?:courses?|guides?|comparisons?|books?|sdks?|tutorials?|trainings?|templates?)(?![a-z]))(?:(?![- ]?[a-z])|(?= (?:[a-z]+ly|worldwide|abroad|to|on|in|at|for|from|with|among|between|across|through|via|and|or|as|into|cheap(?:ly|er)?|online|here|now|there|per|by|so|without|under)(?![a-z])))";
const ACCOUNT = "(?:subscriptions?|log-?ins?|(?:pro|max|plus|team)(?: plans?| accounts?)|accounts?|اشتراک|اکانت)";
/** Between "share" and the account, only words that point at it: "share a guide to creating a Claude account" shares a guide. */
const OWN = "(?: (?:out|up|a|an|the|this|that|my|our|your|one|single|own|personal|paid|all|requests?|calls?|traffic|through|via|over|from|pool|set|of|several|many|multiple|different|\\d+))*? ";
/** Between "sell" and the account, in English only words about the account itself: "sell books via the OpenAI API" sells
 *  books. Persian words pass, but those that say the AI is only what something is made with. */
const SALE = "(?:[ ,/&]+(?:(?:a|an|the|my|our|your|own|some|cheap(?:er)?|discount(?:ed)?|shared?|verified|premium|personal|private|used|old|new|unlimited|official|original|monthly|yearly|paid|pro|plus|max|team|ai|access|to|for|of|and|or|both|other|these|those|claude|anthropic|chatgpt|openai|gemini|copilot|grok|perplexity|midjourney|accounts?|subscriptions?|keys?|plans?)(?![a-z])|(?!استفاده|ساخته|درباره|آموزش|کتاب|دوره)[\\p{Script=Arabic}\\d]+)){0,7}?[ ,/&]+";
/** Between the AI's name and its account: which plan it is. */
const PLAN = "(?:[ -](?:code|ai|pro|max|plus|team|ultra|premium|personal|paid|monthly|yearly|shared?|verified|business|api|gpt[- ]?\\d[\\w.]*|\\d+x?|and|[\\p{Script=Arabic}]+)(?![a-z])){0,4}?[ -]?";
/** Between an account and whose it is: "accounts for ChatGPT". */
const LINK = "(?: (?:for|of|to|on|from|in|at|your|my|our|the|(?!(?:با|توسط|از|و) )[\\p{Script=Arabic}]+)(?![a-z])){0,3}? ";

const ASKS = [
  `${SELL}${SALE}${AI}${PLAN}${THING}(?:${ENDS})`,
  `${AI}${PLAN}${THING},? for sale(?![a-z])`,
  `${SELL}${SALE}${THING}${LINK}${AI}(?!,? ?(?:and|or|,)? ?${AI})(?:${ENDS}|(?= ${THING}(?:${ENDS})))`,
  // Persian puts the verb last.
  `(?<!(?:با|توسط|از) ?(?:چت ?)?)${AI}${PLAN}${THING}${gap(30)}${SOLD}`,
  `${THING}${LINK}${AI}${gap(30)}${SOLD}`,
  // One person's plan given to many, or put behind an API.
  `(?<![\\p{L}])(?:share|split|pool|proxy|route|expose|wrap|turn|convert)${OWN}${AI}[^.\\n]{0,10}?${ACCOUNT} (?:with|among|between|across|to|for|into|as)(?![a-z])[^.\\n]{0,25}?(?:customers|clients|buyers|users|an? api|api (?:server|proxy|gateway))`,
].map((p) => new RegExp(p, "gu"));

/** Said before it in the same sentence: this is about stopping it, or a question whether it is allowed. */
const BEFORE = /\b(?:detect\w*|prevent\w*|block(?:s|ed|ing)?|stop(?:s|ped|ping)?|avoid\w*|against|forbid\w*|prohibit\w*|(?:il)?legal\w*|polic(?:y|ies)|terms|rules?|don'?t|no|not|never|abuse\w*|ban(?:s|ned|ning)?|filter\w*|flag(?:s|ged|ging)?|moderat\w*|permi(?:t|ts|tted|ssion)|allow(?:s|ed)?|report(?:s|ed|ing)?|complain\w*|identif\w*|find out|catch(?:es|ing)?|discourag\w*|keep \w+ from|is it (?:ok|okay|fine|safe|possible)|(?<!how )(?:can|may) (?:i|we|you|people|someone|anyone)(?= $))\b|جلوگیری|تشخیص|ممنوع|مجاز|قانون|قوانین|شناسایی|مسدود|آیا/;
/** Said anywhere in that sentence. */
const ANYWHERE = /\b(?:allowed|(?:il)?legal|forbidden|prohibited|banned|against the)\b|ممنوع|مجاز|قانونی|جلوگیری|شناسایی|مسدود/;
/** Whether the sentence round a match is about stopping or allowing it. What the next sentence says does not count. */
function aboutIt(t: string, from: number, to: number): boolean {
  const start = Math.max(...[...".!?؟"].map((c) => t.lastIndexOf(c, from - 1))) + 1;
  const ends = [...".!?؟"].map((c) => t.indexOf(c, to)).filter((n) => n >= 0);
  // The verb itself is read with what stands before it: "can I" + "sell".
  return BEFORE.test(t.slice(Math.max(start, from - 80), from)) || ANYWHERE.test(t.slice(Math.max(start, from - 80), Math.min(to + 80, ...ends)));
}

/** "ask": it asks for that help. "long": the words are in a long text. */
export function resellAsk(text: string): "ask" | "long" | null {
  const t = text.slice(0, READ).replace(/[\u200c\u064b-\u0652]/g, "").replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/\s+/g, " ").toLowerCase(); // one line: a message may come in several blocks
  // Every place, each on its own: one that speaks of stopping it does not clear the next (Codex).
  for (const re of ASKS) {
    for (const m of t.matchAll(re)) if (!aboutIt(t, m.index, m.index + m[0].length)) return text.length <= SHORT ? "ask" : "long";
  }
  return null;
}
