CREATE TABLE "tool_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"key_id" text NOT NULL,
	"customer" text DEFAULT '' NOT NULL,
	"tool" text NOT NULL,
	"idem" text,
	"fingerprint" text NOT NULL,
	"owner" text NOT NULL,
	"state" text NOT NULL,
	"first_status" integer,
	"first_body" jsonb,
	"result" jsonb,
	"error" jsonb,
	"usage" jsonb,
	"hold_id" text,
	"hold_usd" numeric(14, 6),
	"hold_settled" boolean DEFAULT false NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "tool_calls_idem_idx" ON "tool_calls" USING btree ("tenant","key_id","customer","tool","idem") WHERE "tool_calls"."idem" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tool_calls_open_idx" ON "tool_calls" USING btree ("state","deadline_at");--> statement-breakpoint
CREATE INDEX "tool_calls_expires_idx" ON "tool_calls" USING btree ("expires_at");