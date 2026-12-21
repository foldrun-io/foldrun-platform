CREATE TABLE "bedrock_inventory" (
	"singleton" boolean PRIMARY KEY NOT NULL,
	"snapshot" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER bedrock_changed AFTER INSERT OR UPDATE OR DELETE ON bedrock_inventory
FOR EACH ROW EXECUTE FUNCTION bump_settings_heartbeat();
