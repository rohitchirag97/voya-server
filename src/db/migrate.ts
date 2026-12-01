import { eq, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db } from ".";
import { SAMPLE_BADGES } from "./badgesSeed";
import { SAMPLE_COSMETICS } from "./cosmeticsSeed";
import { SVIP_COSMETICS } from "./svipCosmeticsSeed";
import { MORE_GIFTS } from "./giftsMore";
import { ANIMATED_GIFTS } from "./giftsSeed";
import { SVGA_GIFTS } from "./svgaGifts";
import { DEFAULT_THRESHOLDS, loadLevels } from "../lib/levels";
import { rechargeBot } from "../services/dmPush";
import { badges, cosmetics, follows, giftCatalog, levelThresholds } from "./schema";

export async function migrateAndSeed() {
  await migrate(db, { migrationsFolder: `${import.meta.dir}/../../drizzle` });
  await db
    .insert(giftCatalog)
    .values([
      { id: "rose", name: "Rose", assetUrl: "gifts/rose.png", coinPrice: 100, sortOrder: 1 },
      { id: "chai", name: "Chai", assetUrl: "gifts/chai.png", coinPrice: 1000, sortOrder: 2 },
      { id: "star", name: "Star", assetUrl: "gifts/star.png", coinPrice: 5000, sortOrder: 3 },
      { id: "crown", name: "Crown", assetUrl: "gifts/crown.png", coinPrice: 50000, maxQuantity: 10, sortOrder: 4 },
    ])
    .onConflictDoNothing();
  await db.insert(cosmetics).values(SAMPLE_COSMETICS).onConflictDoNothing();
  // SVIP frames and bubbles: added once; from then on their design is edited in the admin panel > SVIP (kept here).
  // SVIP7 is gone, so its items are switched off.
  await db.insert(cosmetics).values(SVIP_COSMETICS).onConflictDoNothing();
  await db.update(cosmetics).set({ enabled: false }).where(inArray(cosmetics.id, ["svip7_frame", "svip7_bubble"]));
  // Profile cards aren't free: only SVIP cards and won/given ones. The old free sample card is switched off.
  await db.update(cosmetics).set({ enabled: false }).where(eq(cosmetics.id, "card_aurora"));
  await db.insert(badges).values(SAMPLE_BADGES).onConflictDoNothing();
  await db.insert(giftCatalog).values(ANIMATED_GIFTS).onConflictDoNothing();
  await db.insert(giftCatalog).values(MORE_GIFTS).onConflictDoNothing();
  await db.insert(giftCatalog).values(SVGA_GIFTS).onConflictDoNothing();
  // Seed level thresholds once; later edits in the table are kept.
  await db
    .insert(levelThresholds)
    .values(DEFAULT_THRESHOLDS.map((xpRequired, i) => ({ level: i + 1, xpRequired })))
    .onConflictDoNothing();
  await loadLevels();
  const bot = await rechargeBot(); // reserves the "Recharge Notification" name before any user can take it
  await db.delete(follows).where(eq(follows.followedId, bot.id)); // it can't be followed (follows from before that rule)
}

if (import.meta.main) {
  await migrateAndSeed();
  console.log("migrated + seeded");
  process.exit(0);
}
