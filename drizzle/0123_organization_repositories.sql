CREATE TABLE "organization_repo_outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"project" text NOT NULL,
	"revision" text NOT NULL,
	"author" text NOT NULL,
	CONSTRAINT "organization_repo_outbox_revision_unique" UNIQUE("revision")
);
--> statement-breakpoint
CREATE TABLE "organization_repos" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	"main_sha" text,
	"bundle_version" text,
	"bytes" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "organization_repos_tenant_unique" UNIQUE("tenant")
);
--> statement-breakpoint
CREATE INDEX "organization_repo_outbox_tenant" ON "organization_repo_outbox" USING btree ("tenant","id");