CREATE TABLE "webhook_subscription_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"subscription" text NOT NULL,
	"event" text NOT NULL,
	"status" text NOT NULL,
	"body" text NOT NULL,
	"destination" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"attempt_log" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_status_code" integer,
	"last_error" text,
	"next_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"url" text NOT NULL,
	"events" jsonb NOT NULL,
	"workspaces" jsonb,
	"description" text,
	"secret" jsonb NOT NULL,
	"secret_hint" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "webhook_sub_deliveries_sub_idx" ON "webhook_subscription_deliveries" USING btree ("tenant","subscription","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "webhook_sub_deliveries_due_idx" ON "webhook_subscription_deliveries" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "webhook_subscriptions_tenant_idx" ON "webhook_subscriptions" USING btree ("tenant","created_at");