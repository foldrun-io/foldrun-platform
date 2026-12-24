SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "gateway_calls" ADD COLUMN "request_id" text;--> statement-breakpoint
ALTER TABLE "gateway_calls" ADD COLUMN "trace_id" text;