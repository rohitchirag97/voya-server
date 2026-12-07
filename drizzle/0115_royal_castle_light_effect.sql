-- Royal Castle's effect was exported with a layer per frame (1386 layers x 160 frames), too much for phones to load, so it
-- never showed. Same animation rebuilt with 156 layers; a new file name so phones don't keep their saved copy of the old one.
UPDATE gift_catalog SET effect = '/games/fx/gift/royal-castle-v2.svga' WHERE effect = '/games/fx/gift/royal-castle.svga';
