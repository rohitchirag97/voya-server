ALTER TABLE "users" ADD COLUMN "v_tag" text;--> statement-breakpoint
UPDATE "staff_roles" SET "permissions" = "permissions" || '["users.vTag"]'::jsonb WHERE "id" = 'ADMIN';
