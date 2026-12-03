CREATE TABLE "step_reuse" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"key" text NOT NULL,
	"run_id" text NOT NULL,
	"step" integer NOT NULL,
	"attempt" text NOT NULL,
	"result" text NOT NULL,
	"result_digest" text NOT NULL,
	"conclusion" text,
	"data" jsonb,
	"kept_at" timestamp with time zone NOT NULL,
	CONSTRAINT "step_reuse_tenant_workspace_key_pk" PRIMARY KEY("tenant","workspace","key")
);
--> statement-breakpoint
CREATE INDEX "step_reuse_kept_idx" ON "step_reuse" USING btree ("kept_at");