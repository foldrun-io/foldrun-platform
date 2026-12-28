// What the platform writes itself, in the brand of the host it is said on
// (CloudAgent runbook step 0, 7 Dec 2026; foldrun-infra
// docs/cloudagent-koder-plan.md section 4).
//
// api.cloudagent.ir sends the model routes to the gateway door, whose
// refusals were written in foldrun's words ("send your foldrun gateway key",
// "foldrun's Claude models are at their limit", "run `foldrun login`"). A
// person reading one on CloudAgent's host must read CloudAgent and `cloudagent`.
// This rewrites only text the platform wrote, and only for CloudAgent: the
// brand's name for the word, `cloudagent` for a command, CloudAgent's docs for a
// link to foldrun's. Protocol names a program sends or reads keep their
// spelling (x-foldrun-customer, FOLDRUN_TOKEN, code_review, foldrun-ignore,
// error.foldrun), as does anything inside an address or a path. foldrun's
// text is returned as it is, byte for byte.

import { brandFacts, BRAND_NAMES, teamBrand, type Brand } from "./team-brand.ts";

const hostName = (host: string) => host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");

/** The brand of a request's Host: CloudAgent on a host the install lists in
 *  FOLDRUN_CLOUDAGENT_HOSTS (comma-separated), foldrun everywhere else. The
 *  same rule as foldrun-web server/locale-host.ts brandForHost. */
export function brandOfHost(host: string | null | undefined, setting = process.env.FOLDRUN_CLOUDAGENT_HOSTS): Brand {
  if (!host) return "foldrun";
  const listed = (setting ?? "").split(",").map(hostName).filter(Boolean);
  return listed.includes(hostName(host)) ? "cloudagent" : "foldrun";
}

// A word that stands alone: not inside an identifier, a header or env name,
// an address, a path or a package (x-foldrun-customer, FOLDRUN_TOKEN,
// docs.foldrun.io, @foldrun/core); a full stop after it ends a sentence.
const BEFORE = String.raw`(?<![\w.\-/@$])`;
const AFTER = String.raw`(?![\w\-/@]|\.\w)`;
/** The CLI's verbs a message names as a command without backticks. */
const VERBS = "login|logout|keys|billing|organization|profiles|project|projects|doctor|secrets|deploy|init|approve";
/** A noun the platform puts before a name the caller chose ("flow foldrun
 *  already exists", "customer foldrun is blocked"): what follows is that
 *  name, kept as written. Not after an article: "a model foldrun offers"
 *  is the platform's sentence. */
const NAMED = "flow|flows|project|agent|organization|profile|customer|model|key|secret|tool|skill|eval|hook|file|library|script|session|run|step|named|called";

/** `text` as the brand says it: foldrun's unchanged; CloudAgent's with its
 *  name, its CLI's commands and its own docs. */
export function sayInBrand(text: string, brand: Brand): string {
  if (brand !== "cloudagent" || !/foldrun/i.test(text)) return text;
  const f = brandFacts(brand);
  return (
    text
      // foldrun's docs: CloudAgent's at the same page, else no address of foldrun's.
      // With no docs site of CloudAgent's, "read them at <foldrun's>" points nowhere: dropped (Codex r3).
      .replace(/[:,;]? read (?:them|it) at https:\/\/docs\.foldrun\.io[^\s)`'"]*/g, (m) => (f.docs ? m : ""))
      .replace(/https:\/\/docs\.foldrun\.io(\/[^\s)`'"]*)?/g, (_url, rest: string | undefined) => (f.docs ? `${f.docs}${rest && rest !== "/" ? rest : ""}` : "the docs"))
      // The installer: CloudAgent's own (its site), never npm's foldrun package.
      .replace(/npm i(?:nstall)? -g foldrun(?:@[\w.-]+)?/g, f.site ? f.install : `the latest ${f.cli}`)
      // The coding agent, then a command: in backticks or a parenthesis, or a known verb.
      .replace(new RegExp(`${BEFORE}foldrun code${AFTER}`, "g"), f.coder)
      .replace(new RegExp(String.raw`(?<=[\x60(])foldrun(?= [a-z])`, "g"), f.cli)
      .replace(new RegExp(`${BEFORE}foldrun(?= (?:${VERBS})(?![\\w-]))`, "g"), f.cli)
      // "update foldrun": the program a person updates is `cloudagent`.
      .replace(new RegExp(`(?<=\\bupdate )foldrun${AFTER}`, "g"), f.cli)
      // Every other foldrun a person reads: the brand's name. Not a value
      // listed as an example, "(foldrun, next.js)": docs_read's library name;
      // nor one the message quotes ("foldrun", `foldrun`) or names after its
      // noun (flow foldrun): the caller's value.
      .replace(new RegExp(String.raw`${BEFORE}(?<!(?<!\b(?:a|an|the|any|every) )\b(?:${NAMED}) )(?!(?<=\()foldrun,|(?<=")foldrun"|(?<=')foldrun'|(?<=\x60)foldrun\x60)foldrun${AFTER}`, "gi"), BRAND_NAMES[brand])
  );
}

/** `text` in the organization's own brand, for words that are kept (a run's
 *  record, a trigger's history, a step's trail) and so meet no request whose
 *  host could say the brand later. Throws when the brand cannot be read. */
export async function sayToTeam(text: string, tenant: string): Promise<string> {
  return /foldrun/i.test(text) ? sayInBrand(text, await teamBrand(tenant)) : text;
}
/** The same where the words matter more than the name: said as written when
 *  the brand cannot be read. */
export const sayToTeamOrAsIs = (text: string, tenant: string): Promise<string> => sayToTeam(text, tenant).catch(() => text);
