ALTER TABLE "users" ADD COLUMN "hide_identity" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "ghost_entry";