CREATE TABLE "project_moves" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"project" text NOT NULL,
	"target" text,
	"status" text NOT NULL,
	"revision" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"pending" boolean NOT NULL,
	"detail" jsonb NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "project_moves_active" ON "project_moves" USING btree ("source","project") WHERE "project_moves"."status" IN ('requested', 'awaiting_name_confirmation', 'accepted');--> statement-breakpoint
CREATE INDEX "project_moves_outgoing" ON "project_moves" USING btree ("source","id");--> statement-breakpoint
CREATE INDEX "project_moves_incoming" ON "project_moves" USING btree ("target","id");--> statement-breakpoint
CREATE INDEX "project_moves_pending" ON "project_moves" USING btree ("id") WHERE "project_moves"."pending";