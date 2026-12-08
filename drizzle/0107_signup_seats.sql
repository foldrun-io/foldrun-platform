CREATE TABLE "signup_seats" (
	"brand" text PRIMARY KEY NOT NULL,
	"seats_left" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text
);
--> statement-breakpoint
CREATE TABLE "signup_waitlist" (
	"id" text PRIMARY KEY NOT NULL,
	"brand" text NOT NULL,
	"email" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"invited_at" timestamp with time zone,
	"joined_at" timestamp with time zone,
	"locale" text DEFAULT 'en' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "signup_waitlist_brand_email_idx" ON "signup_waitlist" USING btree ("brand","email");--> statement-breakpoint
CREATE INDEX "signup_waitlist_brand_created_idx" ON "signup_waitlist" USING btree ("brand","created_at");