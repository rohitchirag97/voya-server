-- The SVIP frames re-packed from the originals with WebP pictures (no 256-colour grain). The new address makes every
-- phone download them again: the app keeps downloaded files by address forever. Frames an admin replaced are left alone.
UPDATE "cosmetics" SET "svga" = "svga" || '?v=2' WHERE "svga" ~ '^games/fx/svip/v2/frame/[1-9]\.svga$';
