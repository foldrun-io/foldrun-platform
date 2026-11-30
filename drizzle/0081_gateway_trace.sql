CREATE TABLE "gateway_trace" (
	"tenant" text PRIMARY KEY NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"started_by" text
);
--> statement-breakpoint
CREATE TABLE "gateway_trace_steps" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"call_id" text NOT NULL,
	"client" text NOT NULL,
	"tool" text NOT NULL,
	"input" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "gateway_trace_steps_tenant_at_idx" ON "gateway_trace_steps" USING btree ("tenant","at");