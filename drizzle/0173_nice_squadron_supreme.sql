ALTER TYPE "public"."family_role" ADD VALUE 'CO_OWNER' BEFORE 'ADMIN';--> statement-breakpoint
ALTER TABLE "family_levels" ADD COLUMN "max_co_owners" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "room_admins" ADD COLUMN "co_owner" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Starting co-owner limits: Bronze 1, Silver 2, Gold 3, Platinum 4 (editable in Admin panel > Family levels).
UPDATE "family_levels" SET "max_co_owners" = CASE WHEN "level" <= 5 THEN 1 WHEN "level" <= 10 THEN 2 WHEN "level" <= 15 THEN 3 ELSE 4 END;
