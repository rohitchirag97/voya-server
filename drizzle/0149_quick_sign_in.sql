ALTER TABLE "user_sessions" ADD COLUMN "quick_token_hash" text;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_quick_token_hash_unique" UNIQUE("quick_token_hash");