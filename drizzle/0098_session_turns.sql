CREATE TABLE "session_turns" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"run_id" text NOT NULL,
	"context_key" text NOT NULL,
	"context_id" text NOT NULL,
	"owner" text NOT NULL,
	"owner_name" text NOT NULL,
	"replies" text,
	"start_outside" boolean,
	"sent_to" text[] DEFAULT '{}'::text[] NOT NULL,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_turns_tenant_run_id_pk" PRIMARY KEY("tenant","run_id")
);
--> statement-breakpoint
ALTER TABLE "session_messages" ADD COLUMN "reply_key" text;--> statement-breakpoint
CREATE INDEX "session_turns_context_idx" ON "session_turns" USING btree ("tenant","workspace","context_key");--> statement-breakpoint
CREATE INDEX "session_turns_unanswered_idx" ON "session_turns" USING btree ("created_at") WHERE "session_turns"."answered_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "session_messages_reply_key_idx" ON "session_messages" USING btree ("tenant","reply_key") WHERE "session_messages"."reply_key" IS NOT NULL;