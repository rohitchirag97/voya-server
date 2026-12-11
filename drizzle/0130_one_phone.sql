ALTER TABLE "user_sessions" ADD COLUMN "client" text DEFAULT 'app' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD COLUMN "replaced_at" timestamp with time zone;