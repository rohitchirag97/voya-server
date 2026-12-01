ALTER TABLE "users" ADD COLUMN "show_follows" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "show_last_seen" boolean DEFAULT true NOT NULL;