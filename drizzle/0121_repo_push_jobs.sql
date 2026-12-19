CREATE TABLE "gitlab_repo_hooks" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"connection_id" text NOT NULL,
	"repo_id" text NOT NULL,
	"hook_id" text NOT NULL,
	"sealed" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repo_push_jobs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"project" text NOT NULL,
	"connection_id" text NOT NULL,
	"provider" text NOT NULL,
	"repo_id" text NOT NULL,
	"repo" text NOT NULL,
	"branch" text NOT NULL,
	"folder" text NOT NULL,
	"linked_at" text NOT NULL,
	"sha" text NOT NULL,
	"pusher" text NOT NULL,
	"delivery" text NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"provider_check_id" text,
	"confirmed_removed" jsonb,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "repo_deliveries" ADD COLUMN "fingerprint" text;--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_repo_hooks_repo" ON "gitlab_repo_hooks" USING btree ("connection_id","repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_push_delivery_project" ON "repo_push_jobs" USING btree ("delivery","tenant","project") WHERE NOT "repo_push_jobs"."manual";--> statement-breakpoint
CREATE INDEX "repo_push_queue" ON "repo_push_jobs" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "repo_push_project" ON "repo_push_jobs" USING btree ("tenant","project","id");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_deliveries_fingerprint_idx" ON "repo_deliveries" USING btree ("fingerprint") WHERE "repo_deliveries"."fingerprint" IS NOT NULL;