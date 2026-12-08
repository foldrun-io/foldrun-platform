CREATE TABLE "repo_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"provider" text NOT NULL,
	"brand" text NOT NULL,
	"host" text NOT NULL,
	"external_id" text NOT NULL,
	"account" text,
	"account_type" text,
	"created_by" text NOT NULL,
	"sealed" text,
	"suspended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repo_deliveries" (
	"key" text PRIMARY KEY NOT NULL,
	"tenant" text,
	"connection_id" text,
	"event" text NOT NULL,
	"action" text,
	"repo" text,
	"ref" text,
	"sha" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "repo_connections_tenant_idx" ON "repo_connections" USING btree ("tenant");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_connections_github_installation_idx" ON "repo_connections" USING btree ("brand","external_id") WHERE "repo_connections"."provider" = 'github';--> statement-breakpoint
CREATE UNIQUE INDEX "repo_connections_gitlab_user_idx" ON "repo_connections" USING btree ("tenant","brand","host","external_id") WHERE "repo_connections"."provider" = 'gitlab';--> statement-breakpoint
CREATE INDEX "repo_deliveries_received_idx" ON "repo_deliveries" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "repo_deliveries_tenant_idx" ON "repo_deliveries" USING btree ("tenant","received_at");