CREATE TABLE "signup_refill" (
	"brand" text PRIMARY KEY NOT NULL,
	"month" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
