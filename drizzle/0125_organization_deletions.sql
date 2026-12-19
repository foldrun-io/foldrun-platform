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
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON memberships
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON queue
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON tenant_keys
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON repo_connections
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON invites
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON flow_state
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON restore_requests
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON service_accounts
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON team_brands
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON operator_accounts
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON runtime_archives
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON notices
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON shares
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON email_preferences
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON feature_flags
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON a2a_tasks
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON account_model_choice
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON extract_artifacts
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON extract_jobs
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON media_reads
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON feedback
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON organization_repo_outbox
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON organization_repos
  FOR EACH ROW EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON api_keys
  FOR EACH ROW WHEN (NEW.revoked_at IS NULL) EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON sessions
  FOR EACH ROW WHEN (NEW.revoked_at IS NULL) EXECUTE FUNCTION foldrun_check_organization_write();
--> statement-breakpoint
CREATE TRIGGER organization_writable BEFORE INSERT OR UPDATE ON platform_marks
  FOR EACH ROW WHEN (NEW.kind IN ('signup-provision','restore-mail','http-receipt','schedule-occurrence'))
  EXECUTE FUNCTION foldrun_check_organization_write();
