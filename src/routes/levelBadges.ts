import { Hono } from "hono";
import { asc, eq } from "drizzle-orm";
import { db } from "../db";
import { levelBadges } from "../db/schema";
import { requireAuth, type Env } from "../http";
import { AppError } from "../lib/errors";
import { artSize, fileType, saveItemFile } from "../services/items";
import { requirePerm } from "../services/roles";

// Level badge art: one SVGA or picture per level (or per range: each is used from its level up to the next one). The app
// reads the list, so new art needs no app update. Admin panel > Level badges (the Items permission).
export const levelBadgeRoutes = new Hono<Env>();
levelBadgeRoutes.use("/admin/level-badges", requireAuth, requirePerm("items.manage"));
levelBadgeRoutes.use("/admin/level-badges/*", requireAuth, requirePerm("items.manage"));

const levelOf = (raw: string | null | undefined) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new AppError("VALIDATION_ERROR", 400, "Level 1 to 1000");
  return n;
};

// For the app (no sign-in: it's only design): { badges: { "1": { art, w, h }, ... } }.
levelBadgeRoutes.get("/levels/badges", async (c) => {
  const rows = await db.select().from(levelBadges);
  return c.json({ badges: Object.fromEntries(rows.map((r) => [String(r.level), { art: r.art, w: r.w, h: r.h }])) });
});

levelBadgeRoutes.get("/admin/level-badges", async (c) => c.json({ badges: await db.select().from(levelBadges).orderBy(asc(levelBadges.level)) }));

// Add or replace art. One file with `level`, or several files at once, each going to the level number in its name
// (Lv12.svga, level_12.png, 12.svga). A fresh file name each time, so phones fetch the new art.
levelBadgeRoutes.post("/admin/level-badges", async (c) => {
  const form = await c.req.formData().catch(() => null);
  const files = (form?.getAll("art") ?? []).filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) throw new AppError("FILE_REQUIRED", 400, "Choose an SVGA, PNG or WebP file");
  const one = form?.get("level");
  const plan = files.map((f) => ({ file: f, level: levelOf(typeof one === "string" && one && files.length === 1 ? one : /\d+/.exec(f.name)?.[0]) }));
  const saved: number[] = [];
  for (const { file, level } of plan) {
    const svga = (await fileType(file)) === "svga";
    const art = await saveItemFile(file, svga ? "svga" : "image");
    const size = (await artSize(file)) ?? { w: 100, h: 40 };
    await db
      .insert(levelBadges)
      .values({ level, art, w: size.w, h: size.h })
      .onConflictDoUpdate({ target: levelBadges.level, set: { art, w: size.w, h: size.h, updatedAt: new Date() } });
    saved.push(level);
  }
  return c.json({ saved });
});

levelBadgeRoutes.delete("/admin/level-badges/:level", async (c) => {
  await db.delete(levelBadges).where(eq(levelBadges.level, levelOf(c.req.param("level"))));
  return c.json({ ok: true });
});
