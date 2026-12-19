CREATE TABLE "organization_deletions" (
	"tenant" text PRIMARY KEY NOT NULL,
	"actor" text NOT NULL,
	"phase" text NOT NULL,
	"report" jsonb
);
--> statement-breakpoint
CREATE FUNCTION foldrun_check_organization_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('org-delete:' || NEW.tenant, 0));
  IF EXISTS (SELECT 1 FROM organization_deletions WHERE tenant = NEW.tenant) THEN
    RAISE EXCEPTION 'Organization deletion is in progress' USING ERRCODE = 'FR410';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['users','memberships','queue','tenant_keys','repo_connections','invites','flow_state','restore_requests',
    'service_accounts','team_brands','operator_accounts','runtime_archives','notices','shares',
    'email_preferences','feature_flags','webhook_deliveries','a2a_tasks','account_model_choice',
    'extract_artifacts','extract_jobs','media_reads','feedback','organization_repo_outbox','organization_repos'] LOOP
    EXECUTE format('CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write()', table_name);
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['api_keys','sessions'] LOOP
    EXECUTE format('CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON %I FOR EACH ROW WHEN (NEW.revoked_at IS NULL) EXECUTE FUNCTION foldrun_check_organization_write()', table_name);
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON platform_marks
  FOR EACH ROW WHEN (NEW.kind IN ('signup-provision','restore-mail','http-receipt','schedule-occurrence'))
  EXECUTE FUNCTION foldrun_check_organization_write();
