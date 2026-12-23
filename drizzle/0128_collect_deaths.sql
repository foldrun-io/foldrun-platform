ALTER TABLE "queue" ADD COLUMN "collecting" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "queue" ADD COLUMN "collect_deaths" jsonb DEFAULT '{}'::jsonb NOT NULL;