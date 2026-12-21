// Run on an install with Organization Git in object storage, after every pod
// writes immutable bundle objects (platform#307) and the old pods are gone,
// and before applying the bucket's retention rule (foldrun-infra
// modules/organization-git-storage). Safe to run again.
// Dry run: node scripts/migrate-git-bundle-pins.ts
// Apply:   node scripts/migrate-git-bundle-pins.ts --apply
import { and, asc, isNotNull, notLike } from "drizzle-orm";
import { databaseEnabled, ormRequired, resetPool } from "../src/db.ts";
import { organizationRepos } from "../src/schema.ts";
import { repinLegacyBundle } from "../src/organization-repo.ts";

export async function migrateGitBundlePins(apply: boolean) {
  if (!databaseEnabled()) throw new Error("Organization Git pins live in Postgres: set FOLDRUN_DATABASE_URL");
  if (process.env.FOLDRUN_STORAGE_DRIVER !== "s3") return [];
  const rows = await ormRequired().select().from(organizationRepos)
    .where(and(isNotNull(organizationRepos.bundleVersion), notLike(organizationRepos.bundleVersion, "object:%")))
    .orderBy(asc(organizationRepos.tenant));
  // One unreadable bundle does not stop the rest; it is reported and the run fails.
  const report: { tenant: string; outcome: "legacy" | "repinned" | "moved" | "failed"; error?: string }[] = [];
  for (const repo of rows) {
    if (!apply) { report.push({ tenant: repo.tenant, outcome: "legacy" }); continue; }
    try {
      report.push({ tenant: repo.tenant, outcome: await repinLegacyBundle(repo) });
    } catch (err) {
      report.push({ tenant: repo.tenant, outcome: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  }
  return report;
}

if (import.meta.main) try {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== "--apply")) throw new Error("usage: migrate-git-bundle-pins.ts [--apply]");
  const apply = args.includes("--apply");
  if (process.env.FOLDRUN_STORAGE_DRIVER !== "s3") console.log("Organization Git is on disk here: nothing to migrate");
  const report = await migrateGitBundlePins(apply);
  for (const { tenant, outcome, error } of report) console.log(`${tenant}: ${outcome}${error ? ` (${error})` : ""}`);
  const count = (outcome: string) => report.filter(r => r.outcome === outcome).length;
  console.log(`${report.length} legacy ${report.length === 1 ? "pin" : "pins"}${apply ? `, ${count("repinned")} repinned, ${count("moved")} published anew by a writer meanwhile, ${count("failed")} failed` : " (dry run: --apply to copy)"}`);
  if (count("failed")) process.exitCode = 1;
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await resetPool();
}
