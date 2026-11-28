CREATE TABLE "run_requests" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"request" text NOT NULL,
	"run_id" text NOT NULL,
	"flow" text NOT NULL,
	"context_id" text,
	"test" boolean DEFAULT false NOT NULL,
	"customer" text,
	"made" boolean DEFAULT false NOT NULL,
	"left_ids" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_requests_tenant_workspace_request_pk" PRIMARY KEY("tenant","workspace","request")
);
--> statement-breakpoint
CREATE INDEX "run_requests_created_idx" ON "run_requests" USING btree ("created_at");