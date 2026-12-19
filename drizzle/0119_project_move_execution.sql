-- migration-guard: contract replace the previous allowed-kind check with a strict superset in the same transaction
ALTER TABLE "blob_pins" DROP CONSTRAINT "blob_pins_holder_chk";--> statement-breakpoint
ALTER TABLE "project_moves" ADD COLUMN "reserved_name" text;--> statement-breakpoint
CREATE UNIQUE INDEX "project_moves_reservation" ON "project_moves" USING btree ("target","reserved_name") WHERE "project_moves"."status" = 'moving';--> statement-breakpoint
CREATE UNIQUE INDEX "project_moves_active_execution" ON "project_moves" USING btree ("source","project") WHERE "project_moves"."status" IN ('requested', 'awaiting_name_confirmation', 'accepted', 'moving');--> statement-breakpoint
ALTER TABLE "blob_pins" ADD CONSTRAINT "blob_pins_holder_chk" CHECK ("blob_pins"."holder_kind" IN ('publish', 'revision', 'run', 'move'));
--> statement-breakpoint
CREATE FUNCTION foldrun_project_move_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_tenant text;
  old_project text;
  new_tenant text;
  new_project text;
  endpoint record;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_tenant := OLD.tenant;
    old_project := OLD.workspace;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_tenant := NEW.tenant;
    new_project := NEW.workspace;
  END IF;
  FOR endpoint IN
    SELECT DISTINCT tenant, project
    FROM (VALUES (old_tenant, old_project), (new_tenant, new_project)) AS e(tenant, project)
    WHERE tenant IS NOT NULL AND project <> '' AND project <> '*' AND tenant <> '*'
    ORDER BY tenant, project
  LOOP
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('project-move:' || endpoint.tenant || ':' || endpoint.project, 0));
    IF EXISTS (
      SELECT 1 FROM project_moves m
      WHERE ((m.source = endpoint.tenant AND m.project = endpoint.project AND (m.status = 'moving' OR (m.status = 'moved' AND TG_OP <> 'DELETE'
          AND NOT EXISTS (SELECT 1 FROM workspace_heads h WHERE h.tenant=endpoint.tenant
            AND h.workspace=endpoint.project AND h.scope='workspace')
          AND (m.detail->'execution'->>'phase' <> 'done'
            OR TG_TABLE_NAME NOT IN ('workspace_heads', 'workspace_revisions', 'revision_journal')))))
        OR (m.target = endpoint.tenant AND m.reserved_name = endpoint.project AND (m.status = 'moving'
          OR (m.status = 'failed' AND m.detail->'execution'->>'phase' = 'cleanup'))))
        AND (m.status = 'moved' OR m.id IS DISTINCT FROM current_setting('foldrun.project_move', true))
    ) THEN
      RAISE EXCEPTION 'project is moving' USING ERRCODE = 'FR409';
    END IF;
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "a2a_tasks"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "assistant_conversations"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "assistant_jobs"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "code_sessions"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "extract_jobs"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "flow_state"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "queue"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "records_routing"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "reservations"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "revision_journal"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "run_events"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "run_outputs"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "run_records"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "run_requests"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "run_step_state"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "service_accounts"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "session_messages"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "session_trust"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "session_turns"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "shared_agents"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "shared_members"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "shared_turns"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "shares"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "snapshots"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "step_reuse"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "trigger_events"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "vault_scopes"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "webhook_deliveries"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "webhook_endpoints"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "webhook_subscription_deliveries"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "workspace_docs"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "workspace_files"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "workspace_heads"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "workspace_logs"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "workspace_ops"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE TRIGGER project_move_guard BEFORE INSERT OR UPDATE OR DELETE ON "workspace_revisions"
FOR EACH ROW EXECUTE FUNCTION foldrun_project_move_guard();--> statement-breakpoint
CREATE INDEX "project_moves_tombstone" ON "project_moves" USING btree ("source","project") WHERE "project_moves"."status" = 'moved';
