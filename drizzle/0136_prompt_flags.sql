CREATE TABLE "prompt_flags" (
	"id" text PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"tenant" text NOT NULL,
	"key" text,
	"person" text,
	"source" text NOT NULL,
	"action" text NOT NULL,
	"category" text NOT NULL,
	"client" text NOT NULL,
	"model" text,
	"request_id" text,
	"upstream_id" text,
	"detail" jsonb
);
--> statement-breakpoint
CREATE INDEX "prompt_flags_tenant_at_idx" ON "prompt_flags" USING btree ("tenant","at");--> statement-breakpoint
CREATE INDEX "prompt_flags_at_idx" ON "prompt_flags" USING btree ("at");