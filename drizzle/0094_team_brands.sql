CREATE TABLE "team_brands" (
	"tenant" text PRIMARY KEY NOT NULL,
	"brand" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
