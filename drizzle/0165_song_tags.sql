ALTER TABLE "songs" ADD COLUMN "genres" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "songs" ADD COLUMN "voice" text;