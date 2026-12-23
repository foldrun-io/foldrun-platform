ALTER TABLE "queue" ADD COLUMN "collecting" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "queue" ADD COLUMN "collect_deaths" integer DEFAULT 0 NOT NULL;