CREATE TABLE "v_tags" (
	"id" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"color" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sort_order" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "v_tags" ("id", "label", "color", "description", "sort_order") VALUES
  ('VERIFIED', 'Verified', '#2F9BFF', 'VoyaLive has verified this account.', 10),
  ('SINGER', 'Verified Singer', '#FF3D8B', 'VoyaLive has verified this account as a singer.', 20),
  ('HOST', 'Verified Host', '#8B5CF6', 'VoyaLive has verified this account as a host.', 30),
  ('CREATOR', 'Verified Creator', '#14B8A6', 'VoyaLive has verified this account as a creator.', 40),
  ('STAR', 'Verified Star', '#F5A623', 'VoyaLive has verified this account as a star.', 50);--> statement-breakpoint
UPDATE "users" SET "v_tag" = NULL WHERE "v_tag" IS NOT NULL AND "v_tag" NOT IN (SELECT "id" FROM "v_tags");--> statement-breakpoint
UPDATE "staff_roles" SET "permissions" = "permissions" || '["vTags.manage"]'::jsonb WHERE "id" = 'ADMIN';
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_v_tag_v_tags_id_fk" FOREIGN KEY ("v_tag") REFERENCES "public"."v_tags"("id") ON DELETE set null ON UPDATE no action;