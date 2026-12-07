CREATE TABLE "emote_rules" (
	"emote" text PRIMARY KEY NOT NULL,
	"min_level" integer DEFAULT 0 NOT NULL,
	"min_svip" integer DEFAULT 0 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "gift_catalog" ADD COLUMN "min_level" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "emote_rules" ADD CONSTRAINT "emote_rules_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;