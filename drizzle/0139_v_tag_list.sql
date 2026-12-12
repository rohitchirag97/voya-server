ALTER TABLE "users" ADD COLUMN "v_tags" text[] DEFAULT '{}'::text[] NOT NULL;
