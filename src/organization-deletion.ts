import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { dataRoot } from "../../foldrun-core/src/paths.ts";
import { databaseEnabled, ormRequired, type Db } from "./db.ts";
import { organizationDeletions } from "./schema.ts";

export const deletionFile = (tenant: string) => path.join(dataRoot(), ".organization-deletions", encodeURIComponent(tenant) + ".json");

export async function organizationDeleting(tenant: string, on?: Db): Promise<boolean> {
  if (!databaseEnabled()) return fs.existsSync(deletionFile(tenant));
  const [r] = await (on ?? ormRequired()).select({ tenant: organizationDeletions.tenant }).from(organizationDeletions)
    .where(eq(organizationDeletions.tenant, tenant));
  return Boolean(r);
}

export async function assertOrganizationWritable(tenant: string, on?: Db) {
  if (await organizationDeleting(tenant, on)) throw Object.assign(new Error("Organization deletion is in progress"), { status: 409 });
}

export async function deletingOrganizations(): Promise<Set<string>> {
  if (databaseEnabled()) {
    const rows = await ormRequired().select({ tenant: organizationDeletions.tenant }).from(organizationDeletions);
    return new Set(rows.map(r => r.tenant));
  }
  const dir = path.join(dataRoot(), ".organization-deletions");
  try { return new Set(fs.readdirSync(dir).filter(n => n.endsWith(".json")).map(n => decodeURIComponent(n.slice(0, -5)))); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw err;
  }
}

export function isDeletionFence(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  return e?.code === "FR410" || e?.cause?.code === "FR410";
}
