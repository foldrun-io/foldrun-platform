CREATE TABLE "shared_members" (
	"tenant" text NOT NULL,
	"workspace" text NOT NULL,
	"user_id" text NOT NULL,
	"joined_at" timestamp with time zone,
	"seen_at" timestamp with time zone,
	CONSTRAINT "shared_members_tenant_workspace_user_id_pk" PRIMARY KEY("tenant","workspace","user_id")
);
--> statement-breakpoint
CREATE INDEX "shared_members_user_idx" ON "shared_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "shared_members_joined_idx" ON "shared_members" USING btree ("tenant","workspace","joined_at");--> statement-breakpoint
CREATE INDEX "shared_turns_ended_idx" ON "shared_turns" USING btree ("tenant","workspace","ended_at");