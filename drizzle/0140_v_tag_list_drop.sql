-- Several V tags per person now: carry over the one each person had.
UPDATE "users" SET "v_tags" = ARRAY["v_tag"] WHERE "v_tag" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_v_tag_v_tags_id_fk";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "v_tag";
