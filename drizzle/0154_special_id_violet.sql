ALTER TABLE "users" ALTER COLUMN "special_id_style" SET DEFAULT 'violet';--> statement-breakpoint
UPDATE "users" SET "special_id_style" = 'violet' WHERE "special_id_style" NOT IN ('fire', 'ice', 'violet');
