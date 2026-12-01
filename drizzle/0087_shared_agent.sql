CREATE TABLE "shared_agents" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"snapshot" text,
	"busy_run" text,
	"busy_turn" text,
	"busy_since" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shared_agents_tenant_workspace_pk" PRIMARY KEY("tenant","workspace")
);
--> statement-breakpoint
CREATE TABLE "shared_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"kind" text NOT NULL,
	"author" text NOT NULL,
	"prompt" text,
	"status" text NOT NULL,
	"run_id" text,
	"answer" text,
	"base_revision" integer NOT NULL,
	"revision" integer,
	"after_snapshot" text,
	"note" text,
	"request" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "shared_turns_kind" CHECK ("shared_turns"."kind" in ('turn','publish'))
);
--> statement-breakpoint
CREATE INDEX "shared_turns_project_idx" ON "shared_turns" USING btree ("tenant","workspace","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shared_turns_request_idx" ON "shared_turns" USING btree ("tenant","workspace","request") WHERE "shared_turns"."request" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "shared_turns_run_idx" ON "shared_turns" USING btree ("tenant","workspace","run_id");