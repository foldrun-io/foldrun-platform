SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "sub_period" timestamp with time zone;
