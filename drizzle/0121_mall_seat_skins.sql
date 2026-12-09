ALTER TYPE "public"."cosmetic_kind" ADD VALUE 'SEAT_SKIN';--> statement-breakpoint
ALTER TABLE "cosmetics" ADD COLUMN "mall_price" integer;--> statement-breakpoint
ALTER TABLE "cosmetics" ADD COLUMN "mall_days" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "seat_skin_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_seat_skin_id_cosmetics_id_fk" FOREIGN KEY ("seat_skin_id") REFERENCES "public"."cosmetics"("id") ON DELETE no action ON UPDATE no action;