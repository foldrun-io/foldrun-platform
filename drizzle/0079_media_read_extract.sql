ALTER TABLE "media_reads" ADD COLUMN "lang" text;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "ocr" text;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "error_code" text;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "error_status" integer;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "format" text;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "pages" integer;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "seconds" double precision;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "truncated" boolean;--> statement-breakpoint
ALTER TABLE "media_reads" ADD COLUMN "warnings" jsonb;