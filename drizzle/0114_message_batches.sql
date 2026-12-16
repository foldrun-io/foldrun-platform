CREATE TABLE "message_batch_requests" (
	"batch_id" text NOT NULL,
	"custom_id" text NOT NULL,
	"params" jsonb NOT NULL,
	"state" text NOT NULL,
	"result" jsonb,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"retry_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"attempt" text,
	"heartbeat" timestamp with time zone,
	"continuation" jsonb,
	"login_usage" jsonb,
	CONSTRAINT "message_batch_requests_batch_id_custom_id_pk" PRIMARY KEY("batch_id","custom_id")
);
--> statement-breakpoint
CREATE TABLE "message_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"key_id" text NOT NULL,
	"customer" text,
	"api_version" text,
	"headers" jsonb NOT NULL,
	"status" text NOT NULL,
	"counts" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '24 hours' NOT NULL,
	"ended_at" timestamp with time zone,
	"cancel_initiated_at" timestamp with time zone,
	"purged" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "batch_attempt" text;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "batch_billable" boolean;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "batch_outcome" jsonb;--> statement-breakpoint
ALTER TABLE "message_batch_requests" ADD CONSTRAINT "message_batch_requests_batch_id_message_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."message_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_batch_pending_idx" ON "message_batch_requests" USING btree ("batch_id","custom_id","retry_at") WHERE "message_batch_requests"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "message_batch_running_idx" ON "message_batch_requests" USING btree ("attempt","heartbeat") WHERE "message_batch_requests"."state" = 'running';--> statement-breakpoint
CREATE INDEX "message_batches_list_idx" ON "message_batches" USING btree ("tenant","created_at","id");--> statement-breakpoint
CREATE INDEX "message_batches_active_idx" ON "message_batches" USING btree ("tenant","expires_at") WHERE "message_batches"."status" <> 'ended';--> statement-breakpoint
CREATE INDEX "message_batches_retention_idx" ON "message_batches" USING btree ("created_at") WHERE NOT "message_batches"."purged";--> statement-breakpoint
CREATE INDEX "model_usage_batch_attempt_idx" ON "model_usage" USING btree ("batch_attempt") WHERE "model_usage"."batch_attempt" IS NOT NULL;