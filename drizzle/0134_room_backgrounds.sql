ALTER TYPE "public"."cosmetic_kind" ADD VALUE 'ROOM_BACKGROUND';--> statement-breakpoint
ALTER TABLE "cosmetics" ADD COLUMN "min_level" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "cosmetics" ADD COLUMN "is_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "background_item_id" text;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_background_item_id_cosmetics_id_fk" FOREIGN KEY ("background_item_id") REFERENCES "public"."cosmetics"("id") ON DELETE no action ON UPDATE no action;