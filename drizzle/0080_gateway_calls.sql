CREATE TABLE "gateway_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"key" text,
	"client" text NOT NULL,
	"client_version" text,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"status" integer NOT NULL,
	"ms" integer NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"tools" integer DEFAULT 0 NOT NULL,
	"tool_calls" integer DEFAULT 0 NOT NULL,
	"parallel_calls" integer DEFAULT 0 NOT NULL,
	"repeated_calls" integer DEFAULT 0 NOT NULL,
	"tool_errors" integer DEFAULT 0 NOT NULL,
	"stop_reason" text,
	"families" jsonb
);
--> statement-breakpoint
CREATE INDEX "gateway_calls_tenant_at_idx" ON "gateway_calls" USING btree ("tenant","at");--> statement-breakpoint
CREATE INDEX "gateway_calls_at_idx" ON "gateway_calls" USING btree ("at");