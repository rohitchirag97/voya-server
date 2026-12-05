ALTER TABLE "special_id_vouchers" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "special_id_vouchers" ADD COLUMN "decided_by" uuid;--> statement-breakpoint
ALTER TABLE "special_id_vouchers" ADD CONSTRAINT "special_id_vouchers_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Picks made before approvals existed were applied right away: they count as approved.
UPDATE "special_id_vouchers" SET "approved_at" = "used_at" WHERE "used_at" IS NOT NULL;
