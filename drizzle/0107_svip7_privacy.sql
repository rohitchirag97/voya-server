ALTER TABLE "svip_assets" DROP CONSTRAINT "svip_asset_tier";--> statement-breakpoint
ALTER TABLE "svip_grants" DROP CONSTRAINT "svip_grant_tier";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "hide_rank" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ghost_entry" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "svip_assets" ADD CONSTRAINT "svip_asset_tier" CHECK ("svip_assets"."tier" between 1 and 7);--> statement-breakpoint
ALTER TABLE "svip_grants" ADD CONSTRAINT "svip_grant_tier" CHECK ("svip_grants"."tier" between 1 and 7);