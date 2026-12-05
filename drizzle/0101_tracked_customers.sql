CREATE TABLE "customer_import" (
	"attempt" text NOT NULL,
	"tenant" text NOT NULL,
	"unit" text NOT NULL,
	"cursor" text,
	"done_at" timestamp with time zone,
	"problem" text,
	CONSTRAINT "customer_import_attempt_tenant_unit_pk" PRIMARY KEY("attempt","tenant","unit")
);
--> statement-breakpoint
CREATE TABLE "customer_tracking" (
	"key" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracked_customers" (
	"tenant" text NOT NULL,
	"customer" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"via" text NOT NULL,
	"added_by" text,
	"forgotten_at" timestamp with time zone,
	"forgotten_by" text,
	"revived_at" timestamp with time zone,
	CONSTRAINT "tracked_customers_tenant_customer_pk" PRIMARY KEY("tenant","customer"),
	CONSTRAINT "tracked_customers_via_chk" CHECK ("tracked_customers"."via" IN ('run', 'gateway', 'import', 'admin'))
);
--> statement-breakpoint
CREATE INDEX "tracked_customers_live_idx" ON "tracked_customers" USING btree ("tenant") WHERE "tracked_customers"."forgotten_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tracked_customers_list_idx" ON "tracked_customers" USING btree ("tenant","first_seen_at","customer");--> statement-breakpoint
-- Every account deleted before this release, fenced by its delete's audit
-- entry while that entry still exists: the import never reads what such an
-- account left, even after the audit log's own window prunes the entry.
INSERT INTO "customer_tracking" ("key", "data") SELECT 'deleted:' || "tenant", jsonb_build_object('at', max("at"), 'done', true) FROM "audit_log" WHERE "action" = 'tenant.deleted' AND "tenant" IS NOT NULL GROUP BY "tenant" ON CONFLICT ("key") DO NOTHING;
