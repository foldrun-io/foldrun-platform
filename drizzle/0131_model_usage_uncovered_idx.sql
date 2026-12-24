-- Alone: building it reads the whole table while calls wait to be written, so
-- it must not also hold 0129's lock. On a big table make it first by hand, the
-- same statement with CONCURRENTLY: then this finds it there and does nothing.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_usage_uncovered_idx" ON "model_usage" USING btree ("tenant","settled_at") WHERE "model_usage"."covered" IS NOT TRUE AND ("model_usage"."settled_key" IS NULL OR "model_usage"."settled_at" IS NOT NULL);
