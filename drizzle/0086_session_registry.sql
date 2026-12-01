CREATE TABLE "code_sessions" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"context_key" text NOT NULL,
	"context_id" text NOT NULL,
	"owner" text NOT NULL,
	"client" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_sessions_tenant_workspace_context_key_pk" PRIMARY KEY("tenant","workspace","context_key")
);
--> statement-breakpoint
CREATE TABLE "session_trust" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"direction" text NOT NULL,
	"receiver_key" text NOT NULL,
	"receiver_id" text NOT NULL,
	"sender_key" text NOT NULL,
	"sender_id" text NOT NULL,
	"granted_by" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "session_trust_direction" CHECK ("session_trust"."direction" in ('in','out'))
);
--> statement-breakpoint
ALTER TABLE "session_messages" ADD COLUMN "from_place" text;--> statement-breakpoint
ALTER TABLE "session_messages" ADD COLUMN "outside" boolean;--> statement-breakpoint
CREATE INDEX "session_trust_pair_idx" ON "session_trust" USING btree ("tenant","workspace","direction","receiver_key","sender_key");