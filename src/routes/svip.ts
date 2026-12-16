import { Hono } from "hono";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { db } from "../db";
import { cosmetics, cpBackdrops, cpEntryEffects, svipAssets, type SvipFxKind } from "../db/schema";
import { CP_MAX_LEVEL } from "../lib/cpLevels";
import { requireAuth, type Env } from "../http";
import { AppError } from "../lib/errors";
import { createItem, fileType, saveItemFile, updateItem, type ItemKind } from "../services/items";
import { requirePerm } from "../services/roles";
import { itemForm } from "./items";
import { TOP_TIER } from "../services/svip";

// SVIP designs: the animations each tier plays (entry banner, seat medal, name shimmer, profile title badge) and the
// tier-only frames, chat bubbles and profile cards. The app reads them from here, so changing a design needs no app
// update. Admin panel > SVIP (switch "SVIP designs").
export const svipRoutes = new Hono<Env>();
svipRoutes.use("/admin/svip", requireAuth, requirePerm("svip.manage"));
svipRoutes.use("/admin/svip/*", requireAuth, requirePerm("svip.manage"));

const KINDS: SvipFxKind[] = ["entry", "fullEntry", "seat", "name", "badge", "waves", "label"];
const tierOf = (raw: string) => {
  const t = Number(raw);
  if (!Number.isInteger(t) || t < 1 || t > TOP_TIER) throw new AppError("VALIDATION_ERROR", 400, `Tier 1 to ${TOP_TIER}`);
  return t;
};
const kindOf = (raw: string) => {
  if (!KINDS.includes(raw as SvipFxKind)) throw new AppError("VALIDATION_ERROR", 400, "Unknown SVIP animation");
  return raw as SvipFxKind;
};

// For the app (no sign-in needed: it's only design): { entry: { "1": "games/...svga", ... }, fullEntry, seat, name, badge }.
svipRoutes.get("/svip/assets", async (c) => {
  const rows = await db.select().from(svipAssets);
  const out: Record<string, Record<string, string>> = Object.fromEntries(KINDS.map((k) => [k, {}]));
  for (const r of rows) out[r.kind]![String(r.tier)] = r.svga;
  return c.json({ assets: out });
});

// For the panel: every tier animation, and every SVIP-only frame, bubble and profile card.
svipRoutes.get("/admin/svip", async (c) =>
  c.json({
    assets: await db.select().from(svipAssets).orderBy(asc(svipAssets.kind), asc(svipAssets.tier)),
    items: await db.select().from(cosmetics).where(and(gt(cosmetics.minSvip, 0), ne(cosmetics.kind, "ROOM_BACKGROUND"))).orderBy(asc(cosmetics.minSvip), asc(cosmetics.kind)), // SVIP backgrounds live in Items
    cpEntry: await db.select().from(cpEntryEffects).orderBy(asc(cpEntryEffects.level)),
    cpBackdrops: await db.select().from(cpBackdrops).orderBy(asc(cpBackdrops.fromLevel)),
    cpMaxLevel: CP_MAX_LEVEL,
  }),
);

// Love CP entrances, one per CP level (empty levels have none): an SVGA or a picture, played full screen.
const cpLevelOf = (raw: string) => {
  const l = Number(raw);
  if (!Number.isInteger(l) || l < 1 || l > CP_MAX_LEVEL) throw new AppError("VALIDATION_ERROR", 400, `CP level 1 to ${CP_MAX_LEVEL}`);
  return l;
};
svipRoutes.post("/admin/svip/cp-entry/:level", async (c) => {
  const level = cpLevelOf(c.req.param("level"));
  const file = (await c.req.formData().catch(() => null))?.get("svga");
  if (!(file instanceof File) || !file.size) throw new AppError("FILE_REQUIRED", 400, "Choose an SVGA, PNG or WebP file");
  const svga = await saveItemFile(file, (await fileType(file)) === "svga" ? "svga" : "image");
  await db.insert(cpEntryEffects).values({ level, svga }).onConflictDoUpdate({ target: cpEntryEffects.level, set: { svga, updatedAt: new Date() } });
  return c.json({ level, svga });
});
svipRoutes.delete("/admin/svip/cp-entry/:level", async (c) => {
  await db.delete(cpEntryEffects).where(eq(cpEntryEffects.level, cpLevelOf(c.req.param("level"))));
  return c.json({ ok: true });
});

// Love CP card backdrops: each plays from its starting level until the next one starts. Add or replace the animation
// at a level, move a backdrop to another starting level, or remove it.
svipRoutes.post("/admin/svip/cp-backdrop/:level", async (c) => {
  const fromLevel = cpLevelOf(c.req.param("level"));
  const file = (await c.req.formData().catch(() => null))?.get("svga");
  if (!(file instanceof File) || !file.size) throw new AppError("FILE_REQUIRED", 400, "Choose an SVGA, PNG or WebP file");
  const svga = await saveItemFile(file, (await fileType(file)) === "svga" ? "svga" : "image");
  await db.insert(cpBackdrops).values({ fromLevel, svga }).onConflictDoUpdate({ target: cpBackdrops.fromLevel, set: { svga, updatedAt: new Date() } });
  return c.json({ fromLevel, svga });
});
svipRoutes.post("/admin/svip/cp-backdrop/:level/move", async (c) => {
  const from = cpLevelOf(c.req.param("level"));
  const to = cpLevelOf(String((await c.req.json().catch(() => ({}))).to));
  if (from === to) return c.json({ fromLevel: to });
  if ((await db.select().from(cpBackdrops).where(eq(cpBackdrops.fromLevel, to))).length) throw new AppError("LEVEL_TAKEN", 409, `Level ${to} already has a backdrop. Remove or move that one first.`);
  const [row] = await db.update(cpBackdrops).set({ fromLevel: to, updatedAt: new Date() }).where(eq(cpBackdrops.fromLevel, from)).returning();
  if (!row) throw new AppError("NOT_FOUND", 404, "No backdrop starts at that level");
  return c.json({ fromLevel: to });
});
svipRoutes.delete("/admin/svip/cp-backdrop/:level", async (c) => {
  await db.delete(cpBackdrops).where(eq(cpBackdrops.fromLevel, cpLevelOf(c.req.param("level"))));
  return c.json({ ok: true });
});

// Replace (or add) a tier's design: an SVGA, or a PNG/WebP/JPEG picture (shown still). A fresh file name, so phones
// fetch the new design.
svipRoutes.post("/admin/svip/fx/:kind/:tier", async (c) => {
  const kind = kindOf(c.req.param("kind"));
  const tier = tierOf(c.req.param("tier"));
  const file = (await c.req.formData().catch(() => null))?.get("svga");
  if (!(file instanceof File) || !file.size) throw new AppError("FILE_REQUIRED", 400, "Choose an SVGA, PNG or WebP file");
  const svga = await saveItemFile(file, (await fileType(file)) === "svga" ? "svga" : "image");
  await db.insert(svipAssets).values({ kind, tier, svga }).onConflictDoUpdate({ target: [svipAssets.kind, svipAssets.tier], set: { svga, updatedAt: new Date() } });
  return c.json({ kind, tier, svga });
});

// That tier stops having this animation.
svipRoutes.delete("/admin/svip/fx/:kind/:tier", async (c) => {
  await db.delete(svipAssets).where(and(eq(svipAssets.kind, kindOf(c.req.param("kind"))), eq(svipAssets.tier, tierOf(c.req.param("tier")))));
  return c.json({ ok: true });
});

// A new SVIP-only frame, chat bubble or profile card for a tier (and every tier above it).
svipRoutes.post("/admin/svip/items/:kind{AVATAR_FRAME|CHAT_BUBBLE|CARD_DECOR}/:tier", async (c) => {
  const id = await createItem({ kind: c.req.param("kind") as ItemKind, ...(await itemForm(c)), minSvip: tierOf(c.req.param("tier")) });
  return c.json({ id }, 201);
});

// Change one: name, picture, animation, bubble colours, shown or hidden.
svipRoutes.patch("/admin/svip/items/:kind{AVATAR_FRAME|CHAT_BUBBLE|CARD_DECOR}/:id", async (c) => {
  const id = c.req.param("id").slice(0, 64);
  const [row] = await db.select({ minSvip: cosmetics.minSvip }).from(cosmetics).where(eq(cosmetics.id, id));
  if (!row || row.minSvip < 1) throw new AppError("NOT_FOUND", 404, "No such SVIP item");
  await updateItem(c.req.param("kind") as ItemKind, id, await itemForm(c));
  return c.json({ ok: true });
});
