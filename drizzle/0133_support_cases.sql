CREATE TABLE "support_cases" (
	"id" text PRIMARY KEY NOT NULL,
	"number" bigint GENERATED ALWAYS AS IDENTITY (sequence name "support_cases_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1001 CACHE 1),
	"tenant" text NOT NULL,
	"user_id" text,
	"person" text,
	"actor" text NOT NULL,
	"subject" text NOT NULL,
	"category" text NOT NULL,
	"severity" text DEFAULT 'normal' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"last_from" text DEFAULT 'customer' NOT NULL,
	"assignee" text,
	"waiting_since" timestamp with time zone DEFAULT now() NOT NULL,
	"answer_due_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"solved" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "support_cases_number_unique" UNIQUE("number"),
	CONSTRAINT "support_cases_severity_chk" CHECK ("support_cases"."severity" IN ('low', 'normal', 'high', 'urgent')),
	CONSTRAINT "support_cases_status_chk" CHECK ("support_cases"."status" IN ('open', 'pending', 'closed')),
	CONSTRAINT "support_cases_from_chk" CHECK ("support_cases"."last_from" IN ('customer', 'support'))
);
--> statement-breakpoint
CREATE TABLE "support_files" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"size" integer NOT NULL,
	"data" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"case_id" text NOT NULL,
	"position" bigint GENERATED ALWAYS AS IDENTITY (sequence name "support_messages_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"from_kind" text NOT NULL,
	"author" text,
	"internal" boolean DEFAULT false NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "support_messages_from_chk" CHECK ("support_messages"."from_kind" IN ('customer', 'support')),
	CONSTRAINT "support_messages_internal_chk" CHECK (NOT "support_messages"."internal" OR "support_messages"."from_kind" = 'support')
);
--> statement-breakpoint
ALTER TABLE "support_files" ADD CONSTRAINT "support_files_message_id_support_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."support_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_case_id_support_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."support_cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "support_cases_tenant_idx" ON "support_cases" USING btree ("tenant","updated_at");--> statement-breakpoint
CREATE INDEX "support_cases_status_idx" ON "support_cases" USING btree ("status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "support_files_message_idx" ON "support_files" USING btree ("message_id","position");--> statement-breakpoint
CREATE INDEX "support_messages_case_idx" ON "support_messages" USING btree ("case_id","position");