ALTER TABLE "family_messages" ADD COLUMN "mentions" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "family_messages" ADD COLUMN "mention_all" boolean DEFAULT false NOT NULL;