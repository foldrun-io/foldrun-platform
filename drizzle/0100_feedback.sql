CREATE TABLE "feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant" text NOT NULL,
	"user_id" text,
	"person" text,
	"actor" text NOT NULL,
	"kind" text NOT NULL,
	"text" text,
	"client" jsonb NOT NULL,
	"context" jsonb,
	"request_id" text,
	"status" text DEFAULT 'new' NOT NULL,
	"status_at" timestamp with time zone,
	"status_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_kind_chk" CHECK ("feedback"."kind" IN ('feedback', 'bug', 'crash')),
	CONSTRAINT "feedback_status_chk" CHECK ("feedback"."status" IN ('new', 'seen', 'closed'))
);
--> statement-breakpoint
CREATE INDEX "feedback_created_idx" ON "feedback" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "feedback_user_idx" ON "feedback" USING btree ("tenant","user_id","created_at");--> statement-breakpoint
CREATE INDEX "feedback_actor_idx" ON "feedback" USING btree ("tenant","actor","created_at");