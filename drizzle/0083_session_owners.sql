CREATE TABLE "code_sessions" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"context_key" text NOT NULL,
	"context_id" text NOT NULL,
	"owner" text NOT NULL,
	"owner_name" text NOT NULL,
	"reg" text NOT NULL,
	"client" text,
	"place" text,
	"enforces" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "code_sessions_tenant_workspace_context_key_pk" PRIMARY KEY("tenant","workspace","context_key")
);
--> statement-breakpoint
CREATE TABLE "project_epochs" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"epoch" bigint NOT NULL,
	"closing" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_epochs_tenant_workspace_pk" PRIMARY KEY("tenant","workspace")
);
--> statement-breakpoint
CREATE TABLE "session_legacy" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"context_key" text NOT NULL,
	"context_id" text NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_legacy_tenant_workspace_context_key_pk" PRIMARY KEY("tenant","workspace","context_key")
);
--> statement-breakpoint
CREATE TABLE "session_trust" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"context_key" text NOT NULL,
	"other_key" text NOT NULL,
	"other_id" text NOT NULL,
	"direction" text NOT NULL,
	"granted_by" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "session_trust_tenant_workspace_context_key_other_key_direction_pk" PRIMARY KEY("tenant","workspace","context_key","other_key","direction")
);
--> statement-breakpoint
ALTER TABLE "session_messages" ADD COLUMN "from_place" text;--> statement-breakpoint
ALTER TABLE "session_messages" ADD COLUMN "outside" boolean;--> statement-breakpoint
ALTER TABLE "session_messages" ADD COLUMN "outbound_granted" boolean;--> statement-breakpoint
CREATE INDEX "code_sessions_seen_idx" ON "code_sessions" USING btree ("tenant","workspace","seen_at");--> statement-breakpoint
-- Every id used before sessions had owners is legacy for good (FOL-461, Codex): recorded now, before the 30-day
-- message sweep can take the last trace of it. The key is core's contextKey: sha256 of JSON ["plain","<id>"],
-- its first 32 hex characters (ids are printable ASCII; JSON escapes only \ and " among them).
INSERT INTO "session_legacy" ("tenant", "workspace", "context_key", "context_id")
SELECT "tenant", "workspace", "context_key", "context_id" FROM "session_messages"
UNION
SELECT "tenant", "workspace", left(encode(sha256(convert_to('["plain","' || replace(replace("from_context", '\', '\\'), '"', '\"') || '"]', 'UTF8')), 'hex'), 32), "from_context"
  FROM "session_messages" WHERE "from_context" IS NOT NULL
UNION
SELECT "tenant", "workspace", "summary" -> 'context' ->> 'key', "summary" -> 'context' ->> 'id'
  FROM "run_records" WHERE "summary" -> 'context' ->> 'key' IS NOT NULL AND "summary" -> 'context' ->> 'id' IS NOT NULL
   AND coalesce("summary" -> 'context' ->> 'a2a', 'false') <> 'true'
ON CONFLICT DO NOTHING;
