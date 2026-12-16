CREATE TABLE "message_batch_login_settlements" (
	"attempt" text PRIMARY KEY NOT NULL,
	"uses" jsonb NOT NULL,
	"billable" boolean NOT NULL,
	"retry_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_batches" ADD COLUMN "search" text;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "batch_last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "model_usage" ADD COLUMN "batch_settle_after" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "message_batch_login_due_idx" ON "message_batch_login_settlements" USING btree ("retry_at");
--> statement-breakpoint
-- Both legacy settlement sweepers age an open hold from last_seen_at. Keep
-- their clock fenced even across a rollback. Preserve real touches for the
-- batch sweeper and restore the normal clock when the hold is released.
CREATE FUNCTION message_batch_hold_clock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.batch_attempt IS NOT NULL THEN
    IF NEW.last_seen_at IS DISTINCT FROM TIMESTAMPTZ '9999-12-31 00:00:00+00' THEN
      NEW.batch_last_seen_at := NEW.last_seen_at;
    END IF;
    NEW.last_seen_at := TIMESTAMPTZ '9999-12-31 00:00:00+00';
  ELSIF TG_OP = 'UPDATE' AND OLD.batch_attempt IS NOT NULL THEN
    NEW.last_seen_at := OLD.batch_last_seen_at;
    NEW.batch_last_seen_at := NULL;
    NEW.batch_settle_after := NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER message_batch_hold_clock BEFORE INSERT OR UPDATE OF batch_attempt, last_seen_at
  ON model_usage FOR EACH ROW EXECUTE FUNCTION message_batch_hold_clock();
--> statement-breakpoint
UPDATE model_usage SET last_seen_at = last_seen_at
  WHERE batch_attempt IS NOT NULL AND status = 'open' AND settled_key IS NULL;
