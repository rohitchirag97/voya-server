ALTER TABLE "svip_assets" DROP CONSTRAINT "svip_asset_tier";--> statement-breakpoint
ALTER TABLE "svip_grants" DROP CONSTRAINT "svip_grant_tier";--> statement-breakpoint
ALTER TABLE "svip_assets" ADD CONSTRAINT "svip_asset_tier" CHECK ("svip_assets"."tier" between 1 and 9);--> statement-breakpoint
ALTER TABLE "svip_grants" ADD CONSTRAINT "svip_grant_tier" CHECK ("svip_grants"."tier" between 1 and 9);--> statement-breakpoint
-- The SVIP1-9 designs (public/games/fx/svip/v2): replace each tier's banner, seat medal and frame/bubble art, and add
-- full-screen entrances (3-9), speaking waves and name pills. Profile title badges (5, 6) and name shimmers (4-6) stay.
INSERT INTO "svip_assets" ("kind", "tier", "svga")
SELECT k, t, 'games/fx/svip/v2/' || k || '/' || t || CASE WHEN k = 'label' THEN '.png' ELSE '.svga' END
FROM (VALUES ('entry', 1), ('fullEntry', 3), ('seat', 1), ('waves', 1), ('label', 1)) AS f(k, low), generate_series(1, 9) AS t
WHERE t >= low
ON CONFLICT ("kind", "tier") DO UPDATE SET "svga" = excluded."svga", "updated_at" = now();--> statement-breakpoint
UPDATE "cosmetics" SET "svga" = 'games/fx/svip/v2/frame/' || "min_svip" || '.svga' WHERE "id" = 'svip' || "min_svip" || '_frame';--> statement-breakpoint
UPDATE "cosmetics" SET "svga" = 'games/fx/svip/v2/bubble/' || "min_svip" || '.svga' WHERE "id" = 'svip' || "min_svip" || '_bubble';
