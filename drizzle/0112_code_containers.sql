CREATE TABLE "code_containers" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"key_id" text,
	"customer" text,
	"size" jsonb NOT NULL,
	"state" text NOT NULL,
	"pod_name" text,
	"pod_ip" text,
	"pod_at" timestamp with time zone,
	"token_sealed" text,
	"busy_job" text,
	"tail_job" text,
	"last_end_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "code_jobs" ADD COLUMN "container_id" text;--> statement-breakpoint
ALTER TABLE "code_jobs" ADD COLUMN "idle_end_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "code_containers_tenant_idx" ON "code_containers" USING btree ("tenant","state");--> statement-breakpoint
CREATE INDEX "code_containers_state_idx" ON "code_containers" USING btree ("state","last_end_at");