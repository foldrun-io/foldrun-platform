CREATE TABLE "settings_heartbeat" (
	"singleton" boolean PRIMARY KEY NOT NULL,
	"revision" bigint NOT NULL
);

--> statement-breakpoint
INSERT INTO settings_heartbeat (singleton, revision) VALUES (true, 0);
--> statement-breakpoint
-- Both old and new writers advance the same committed revision. A rollback
-- also rolls back the increment; overlapping writers serialize on this row.
CREATE FUNCTION bump_settings_heartbeat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE settings_heartbeat SET revision = revision + 1 WHERE singleton;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER settings_changed AFTER INSERT OR UPDATE OR DELETE ON platform_settings
FOR EACH ROW EXECUTE FUNCTION bump_settings_heartbeat();
--> statement-breakpoint
CREATE TRIGGER grants_changed AFTER INSERT OR UPDATE OR DELETE ON operator_accounts
FOR EACH ROW EXECUTE FUNCTION bump_settings_heartbeat();
--> statement-breakpoint
CREATE TRIGGER settings_truncated AFTER TRUNCATE ON platform_settings
FOR EACH STATEMENT EXECUTE FUNCTION bump_settings_heartbeat();
--> statement-breakpoint
CREATE TRIGGER grants_truncated AFTER TRUNCATE ON operator_accounts
FOR EACH STATEMENT EXECUTE FUNCTION bump_settings_heartbeat();
