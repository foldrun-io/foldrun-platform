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
