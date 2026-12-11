CREATE TABLE "service_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"created_by_email" text,
	"disabled_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "service_accounts_name_idx" ON "service_accounts" USING btree ("tenant","workspace","name") WHERE "service_accounts"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "service_accounts_ws_idx" ON "service_accounts" USING btree ("tenant","workspace");