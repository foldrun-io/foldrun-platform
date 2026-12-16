ALTER TABLE "message_batch_requests" ADD COLUMN "tool_extras" jsonb;--> statement-breakpoint
ALTER TABLE "message_batch_requests" ADD COLUMN "busy_retries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "batch_artifact_saved" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- Existing claims without login usage could only have deferred for a busy reply.
-- A running claim has not yet decided whether it needs another retry.
UPDATE message_batch_requests
SET busy_retries = attempts - CASE WHEN state = 'running' THEN 1 ELSE 0 END
WHERE state IN ('pending', 'running') AND attempts > 0
  AND coalesce(login_usage, '[]'::jsonb) = '[]'::jsonb;
