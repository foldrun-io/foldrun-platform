ALTER TABLE "repo_push_jobs" ADD COLUMN "waiting_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "repo_push_jobs" ADD COLUMN "retry_at" timestamp with time zone;