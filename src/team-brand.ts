// Each team's home brand (CloudAgent plan, owner LOCK 4 Dec 2026;
// foldrun-infra docs/cloudagent-koder-plan.md, "Teams carry a home brand").
//
// One platform, two faces: foldrun (foldrun.io, English) and CloudAgent
// (cloudagent.ir, Persian and English). A team belongs to the site it signed
// up on, and that decides the brand of what is sent to it when nobody is
// looking at a page: its mail, and where the links in that mail go. A
// CloudAgent team never gets a foldrun email.
//
// Only a team that is not foldrun's is recorded (team_brands, or a file
// without a database): no record is foldrun, which is every team made before
// this, so an install that never names a CloudAgent host keeps no record and
// reads the same answer it always had. The brand is set when the team is
// made, and never moved by a later request.

import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { platform, type MailFace } from "../../foldrun-core/src/platform.ts";
import { foldrunMailBrand } from "../../foldrun-core/src/mail.ts";
import type { MailBrand } from "../../foldrun-core/src/mail-layout.ts";
import { databaseEnabled, ormRequired } from "./db.ts";
import { randomUUID } from "node:crypto";
import { organizationRepos, teamBrands } from "./schema.ts";
import { writeFileWhole } from "./data-lock.ts";
import { BRAND_URL } from "./settings.ts";

export const BRANDS = ["foldrun", "cloudagent"] as const;
export type Brand = (typeof BRANDS)[number];

export const isBrand = (v: unknown): v is Brand => typeof v === "string" && (BRANDS as readonly string[]).includes(v);

/** The name a person reads, in every language (the brand's own spelling). */
export const BRAND_NAMES: Record<Brand, string> = { foldrun: "foldrun", cloudagent: "CloudAgent" };

/** What a brand's words and links are (owner, 6 Dec 2026: "peole in dash,
 *  admin. doc. all shouldnt not see foldrun or any thing related to that";
 *  foldrun-infra docs/cloudagent-koder-plan.md §4, the names table). The
 *  CLI's words are fixed (CloudAgent's command and coding agent are both
 *  `cloudagent`; owner, 28 Dec 2026: "we can retire koder"); every
 *  host is a console setting (settings.ts brand.cloudagent_*), never
 *  written here. foldrun's answer is exactly what its pages and mail said
 *  before; a CloudAgent setting left empty keeps what was said before
 *  (support, API, install, docs), except the status page, which is then
 *  not linked. */
export interface BrandFacts {
  brand: Brand;
  name: string;
  /** The command a person types: `foldrun` / `cloudagent`. */
  cli: string;
  /** The coding agent's command: `foldrun code` / `cloudagent`. */
  coder: string;
  /** The prefix of the environment names a snippet shows: FOLDRUN / CLOUDAGENT. */
  env: string;
  /** Where a person writes for help: an address or a page. */
  support: string;
  /** The API's address the brand names, or null: the install's own. */
  api: string | null;
  /** The brand's site, or null. */
  site: string | null;
  /** The brand's docs, or null. */
  docs: string | null;
  /** The brand's status page, or null: none to link to. */
  status: string | null;
  /** The command that installs the CLI. */
  install: string;
}

const FOLDRUN_SUPPORT = "hello@foldrun.io";
const FOLDRUN_INSTALL = "npm i -g foldrun";

// The console's check (BRAND_URL) on every value, the environment's too: an
// address goes into a copied shell command (the install line) and links.
const setting = (env: string): string | null => {
  const v = platform.setting(env)?.trim().replace(/\/+$/, "");
  if (!v || !BRAND_URL.test(v)) return null;
  try {
    new URL(v); // what the regex lets by and the parser cannot use (https://api.123)
    return v;
  } catch {
    return null;
  }
};

export function brandFacts(brand: Brand): BrandFacts {
  if (brand !== "cloudagent") {
    return {
      brand: "foldrun", name: BRAND_NAMES.foldrun, cli: "foldrun", coder: "foldrun code", env: "FOLDRUN", support: FOLDRUN_SUPPORT,
      api: null, site: "https://foldrun.io", docs: "https://docs.foldrun.io", status: null, install: FOLDRUN_INSTALL,
    };
  }
  const site = setting("FOLDRUN_CLOUDAGENT_SITE_URL");
  return {
    brand: "cloudagent",
    name: BRAND_NAMES.cloudagent,
    cli: "cloudagent",
    coder: "cloudagent",
    env: "CLOUDAGENT",
    support: setting("FOLDRUN_CLOUDAGENT_SUPPORT_URL") ?? FOLDRUN_SUPPORT,
    api: setting("FOLDRUN_CLOUDAGENT_API_URL"),
    site,
    docs: setting("FOLDRUN_CLOUDAGENT_DOCS_URL"),
    status: setting("FOLDRUN_CLOUDAGENT_STATUS_URL"),
    install: site ? `curl -fsSL ${site}/install.sh | bash` : FOLDRUN_INSTALL,
  };
}

/** A link to foldrun's docs, as a brand's mail names it: foldrun's as it
 *  is; CloudAgent's docs (its setting) at the same page, or null when
 *  CloudAgent names no docs site (the mail then leaves the link out). */
export function brandDocsLink(url: string, brand: Brand): string | null {
  if (brand !== "cloudagent" || !url.startsWith("https://docs.foldrun.io/")) return url;
  const docs = brandFacts(brand).docs;
  return docs ? `${docs}/${url.slice("https://docs.foldrun.io/".length)}` : null;
}

/** The install's own From for a brand. foldrun: mail.from, as always.
 *  CloudAgent: mail.from_cloudagent (FOLDRUN_CLOUDAGENT_EMAIL_FROM), else
 *  foldrun's address under the name CloudAgent: cloudagent.ir has no mail
 *  domain yet, and a sender the provider has not verified is refused. */
export function senderFor(brand: Brand): string {
  const foldrun = platform.setting("FOLDRUN_EMAIL_FROM") || "foldrun <hello@foldrun.io>";
  if (brand !== "cloudagent") return foldrun;
  const own = platform.setting("FOLDRUN_CLOUDAGENT_EMAIL_FROM")?.trim();
  if (own) return own;
  const address = /<([^<>]+)>\s*$/.exec(foldrun)?.[1]?.trim() ?? foldrun.trim();
  return `${BRAND_NAMES.cloudagent} <${address}>`;
}

/** CloudAgent's own mail account (owner, 8 Dec 2026: CloudAgent has a
 *  Resend account of its own). The key is a secret, read from the
 *  environment only (FOLDRUN_CLOUDAGENT_RESEND_API_KEY), never a console
 *  setting; it is used only together with CloudAgent's own sender
 *  (mail.from_cloudagent), the address verified on that account. Either
 *  missing: null, and CloudAgent's mail goes through the install's key as
 *  before. */
function cloudagentOwnMail(): { key: string; from: string } | null {
  const key = process.env.FOLDRUN_CLOUDAGENT_RESEND_API_KEY?.trim();
  const from = platform.setting("FOLDRUN_CLOUDAGENT_EMAIL_FROM")?.trim();
  return key && from ? { key, from } : null;
}

/** The install's own mail for a brand (its key and its From): sign-in,
 *  recovery and notices the platform itself sends. CloudAgent's goes
 *  through CloudAgent's own account when its key and sender are both set;
 *  otherwise, and for foldrun, the install's key (FOLDRUN_RESEND_API_KEY)
 *  with the brand's sender. Null: the install sends no mail of its own. */
export function installMailFor(brand: Brand): { key: string; from: string } | null {
  if (brand === "cloudagent") {
    const own = cloudagentOwnMail();
    if (own) return own;
  }
  const key = process.env.FOLDRUN_RESEND_API_KEY?.trim();
  return key ? { key, from: senderFor(brand) } : null;
}

/** A sender core picked (platformMail: the account's own, else the
 *  install's), speaking for a brand: the install's own mail becomes the
 *  brand's (its From, and CloudAgent's own key when that is set); an
 *  account's own sender is the account's and stays as it is. */
export function brandedMail<M extends { key: string; from: string }>(mail: M | null, brand: Brand): M | null {
  if (!mail || brand === "foldrun") return mail;
  // Only the install's own mail (its key and its sender): a team whose own key sends from the same address keeps it,
  // since the brand's sender may not be verified on that team's mail account (Codex).
  const installKey = process.env.FOLDRUN_RESEND_API_KEY;
  if (!(installKey && mail.key === installKey && mail.from === senderFor("foldrun"))) return mail;
  const own = brand === "cloudagent" ? cloudagentOwnMail() : null;
  return own ? { ...mail, key: own.key, from: own.from } : { ...mail, from: senderFor(brand) };
}

/** CloudAgent's public address (FOLDRUN_CLOUDAGENT_PUBLIC_URL) as an origin,
 *  for links made outside a request; only when its host is one of
 *  CloudAgent's (FOLDRUN_CLOUDAGENT_HOSTS), as foldrun-web's cloudagentOrigin
 *  reads it. Null otherwise. */
export function cloudagentPublicUrl(): string | null {
  const v = process.env.FOLDRUN_CLOUDAGENT_PUBLIC_URL?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const listed = (process.env.FOLDRUN_CLOUDAGENT_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "")).filter(Boolean);
    return listed.includes(u.hostname.toLowerCase().replace(/\.$/, "")) ? u.origin : null;
  } catch {
    return null;
  }
}

/** core's platform.mailFace: a CloudAgent team's mail goes from CloudAgent's
 *  sender, its links to CloudAgent's address, its commands say `cloudagent`. A
 *  foldrun team's: null, so core sends what it always did. Throws when the
 *  team's brand cannot be read (core then sends nothing). */
export async function teamMailFace(tenant: string): Promise<MailFace | null> {
  return mailFaceOf(await teamBrand(tenant));
}

/** A brand as the shared mail layout wears it (core mail-layout.ts). The mark
 *  is a picture that brand's own dashboard serves; with no address for it,
 *  the name stands alone. */
export function mailBrandOf(brand: Brand): MailBrand {
  if (brand === "foldrun") return foldrunMailBrand();
  const facts = brandFacts(brand);
  const base = cloudagentPublicUrl();
  const logoUrl = base ? `${base}/mail/cloudagent.png` : "";
  const site = facts.site ?? "https://cloudagent.ir";
  return {
    name: facts.name, domain: new URL(site).hostname, ink: "#0A0A0A", paper: "#FAFAFA", accent: "#0A0A0A",
    logoUrl, ...(logoUrl ? {} : { nameOnly: true }), fontUrl: "", dashboard: base ?? site, console: "",
    // Never foldrun's address in CloudAgent's mail: with no support page set, its public contact (owner, 16 Dec 2026).
    support: facts.support === FOLDRUN_SUPPORT ? "cloudagent.ir@gmail.com" : facts.support,
  };
}

/** The mail face of a brand already read: a caller that wrote its mail for
 *  the team's brand hands this to sendMail, so it is not read twice. */
export function mailFaceOf(brand: Brand): MailFace | null {
  if (brand === "foldrun") return null;
  return { origin: cloudagentPublicUrl(), cli: brandFacts(brand).cli, sender: (m) => brandedMail(m, brand) ?? m, brand: mailBrandOf(brand), lang: "fa" };
}

const file = () => path.join(dataRoot(), ".team-brands.json");

function readFile(): Record<string, string> {
  let raw: string;
  try {
    raw = fs.readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  // A file that cannot be read as a map is an error, never "no team is
  // CloudAgent's": that would send a CloudAgent team foldrun mail.
  const all = JSON.parse(raw) as unknown;
  if (!all || typeof all !== "object" || Array.isArray(all)) throw new Error(`${file()} is not a map of organizations to brands`);
  return all as Record<string, string>;
}

function writeFile(all: Record<string, string>): void {
  // Whole, and owned like the data folder: a delete run by another user (an
  // operator's shell) must not leave a file the web process cannot read (Codex).
  writeFileWhole(file(), JSON.stringify(all));
}

/** The team's home brand. No record: foldrun. Throws when the record cannot
 *  be read, so a caller never guesses foldrun for a CloudAgent team. */
export async function teamBrand(tenant: string): Promise<Brand> {
  if (!databaseEnabled()) {
    const all = readFile();
    const b = Object.hasOwn(all, tenant) ? all[tenant] : undefined;
    return isBrand(b) ? b : "foldrun";
  }
  const [row] = await ormRequired().select({ brand: teamBrands.brand }).from(teamBrands).where(eq(teamBrands.tenant, tenant)).limit(1);
  return isBrand(row?.brand) ? row.brand : "foldrun";
}

type Db = Pick<ReturnType<typeof ormRequired>, "insert" | "delete">;

/**
 * A NEW team's home brand, written where the team is made: inside the
 * people write that makes its owner (the users transaction, `db`, or the
 * people-files lock without a database), so the team never exists without
 * it. The team is new, so whatever is there for its name is a leftover (a
 * deleted team whose record outlived it) and is replaced: foldrun clears
 * it (no record is foldrun), CloudAgent writes its own. Nothing else calls
 * this; a later request never moves a team's brand.
 */
export async function setNewTeamBrand(tenant: string, brand: Brand, db?: Db): Promise<void> {
  if (!isBrand(brand)) throw new Error(`not a brand: ${String(brand)}`);
  if (!databaseEnabled()) {
    const all = readFile();
    const had = Object.hasOwn(all, tenant);
    if (brand === "foldrun") {
      if (!had) return;
      delete all[tenant];
    } else {
      if (had && all[tenant] === brand) return;
      all[tenant] = brand;
    }
    writeFile(all);
    return;
  }
  const q = db ?? ormRequired();
  await q.insert(organizationRepos).values({ id: randomUUID(), tenant }).onConflictDoNothing();
  if (brand === "foldrun") {
    await q.delete(teamBrands).where(eq(teamBrands.tenant, tenant));
    return;
  }
  await q.insert(teamBrands).values({ tenant, brand }).onConflictDoUpdate({ target: teamBrands.tenant, set: { brand, createdAt: new Date() } });
}

/** A deleted team's record goes with it, so a name given again starts as
 *  the site its new owner signed up on. */
export async function deleteTeamBrand(tenant: string): Promise<void> {
  if (!databaseEnabled()) {
    const all = readFile();
    if (!Object.hasOwn(all, tenant)) return;
    delete all[tenant];
    writeFile(all);
    return;
  }
  await ormRequired().delete(teamBrands).where(eq(teamBrands.tenant, tenant));
}

/** Without a database the records are a file; a move to Postgres takes them
 *  along inside the people's own import (users-db.ts importUsersToDatabase):
 *  the same transaction and marker, so it is all or nothing with the people
 *  and runs once. The file is left as it is. An unreadable file fails that
 *  import as an unreadable users.json does: the two are written under the
 *  same lock. Returns the rows offered. */
export async function importTeamBrandsFile(db: Pick<ReturnType<typeof ormRequired>, "insert">): Promise<number> {
  const all = readFile();
  const rows = Object.entries(all).filter(([, b]) => isBrand(b) && b !== "foldrun").map(([tenant, brand]) => ({ tenant, brand }));
  if (rows.length) await db.insert(teamBrands).values(rows).onConflictDoNothing({ target: teamBrands.tenant });
  return rows.length;
}
