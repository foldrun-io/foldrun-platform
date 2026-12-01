CREATE TABLE "code_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"key_id" text,
	"customer" text,
	"invocation" text,
	"fingerprint" text NOT NULL,
	"input" jsonb NOT NULL,
	"options" jsonb NOT NULL,
	"size" jsonb NOT NULL,
	"rates" jsonb,
	"hold_id" text,
	"state" text NOT NULL,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"worker" text,
	"pod_name" text,
	"result" jsonb,
	"error" text,
	"charge_usd" numeric(14, 6),
	"not_before" timestamp with time zone DEFAULT now() NOT NULL,
	"start_deadline" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "code_jobs_state_idx" ON "code_jobs" USING btree ("state","not_before","created_at");--> statement-breakpoint
CREATE INDEX "code_jobs_tenant_idx" ON "code_jobs" USING btree ("tenant","state");--> statement-breakpoint
CREATE INDEX "code_jobs_hold_idx" ON "code_jobs" USING btree ("hold_id");--> statement-breakpoint
CREATE UNIQUE INDEX "code_jobs_invocation_idx" ON "code_jobs" USING btree ("tenant","invocation");