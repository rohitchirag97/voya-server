import { and, asc, desc, eq, gt, isNull, or } from "drizzle-orm";
import { db } from "../db";
import { cosmetics, userCosmetics, users } from "../db/schema";
import { AppError } from "../lib/errors";
import { levelOf } from "../lib/levels";
import { svipSql } from "./svip";

// Room backgrounds: the app's colour presets, pictures added in the admin panel (Items > Room backgrounds) and a
// custom photo. What a room may use is decided by its owner (also when an admin picks): their level, SVIP tier and
// owned items. A custom photo needs SVIP. The item sweep (rooms.sweepBackgrounds) puts a room back on the default
// once its owner loses what the background needs.

export const CUSTOM_BACKGROUND_SVIP = 1; // any SVIP tier may upload their own photo
export const DEFAULT_BACKGROUND = "night";

type Access = { level: number; svip: number; owned: Set<string> };
type Rule = { id: string; enabled: boolean; exclusive: boolean; minLevel: number; minSvip: number; forMall: boolean; isDefault: boolean };

export async function accessOf(userId: string): Promise<Access> {
  const [[u], owned] = await Promise.all([
    db.select({ xp: users.xp, svip: svipSql }).from(users).where(eq(users.id, userId)),
    db
      .select({ id: userCosmetics.cosmeticId })
      .from(userCosmetics)
      .where(and(eq(userCosmetics.userId, userId), or(isNull(userCosmetics.expiresAt), gt(userCosmetics.expiresAt, new Date())))),
  ]);
  return { level: levelOf(u?.xp ?? 0), svip: u?.svip ?? 0, owned: new Set(owned.map((o) => o.id)) };
}

// Why a background is locked for this owner, or null when they may use it.
export function lockReason(b: Rule, a: Access): string | null {
  if (!b.enabled) return "Not available";
  if (b.isDefault) return null; // the default is everyone's
  if (b.exclusive) return a.owned.has(b.id) ? null : b.forMall ? "In the Mall" : "Event prize";
  if (a.level < b.minLevel) return `Level ${b.minLevel}`;
  if (a.svip < b.minSvip) return `SVIP${b.minSvip}`;
  return null;
}

const rule = { id: cosmetics.id, enabled: cosmetics.enabled, exclusive: cosmetics.exclusive, minLevel: cosmetics.minLevel, minSvip: cosmetics.minSvip, forMall: cosmetics.forMall, isDefault: cosmetics.isDefault };

// For the room's settings: the background pictures this owner may use (the default, plus what their level, SVIP or
// owned items open), and whether a custom photo is allowed. Locked ones aren't listed (owner 2026-12-23).
export async function backgroundsFor(ownerId: string) {
  const [a, list] = await Promise.all([
    accessOf(ownerId),
    db
      .select({ ...rule, name: cosmetics.name, art: cosmetics.svga })
      .from(cosmetics)
      .where(and(eq(cosmetics.kind, "ROOM_BACKGROUND"), eq(cosmetics.enabled, true)))
      .orderBy(desc(cosmetics.isDefault), asc(cosmetics.sortOrder), asc(cosmetics.createdAt)), // the default first
  ]);
  return {
    custom: a.svip >= CUSTOM_BACKGROUND_SVIP,
    items: list.filter((b) => !lockReason(b, a)).map((b) => ({ id: b.id, name: b.name, url: `/${b.art}`, isDefault: b.isDefault, locked: null })),
  };
}

export async function assertBackgroundAllowed(ownerId: string, itemId: string) {
  const [b] = await db.select(rule).from(cosmetics).where(and(eq(cosmetics.id, itemId), eq(cosmetics.kind, "ROOM_BACKGROUND")));
  if (!b) throw new AppError("NOT_FOUND", 404, "No such background");
  const why = lockReason(b, await accessOf(ownerId));
  if (why) throw new AppError("BACKGROUND_LOCKED", 403, `This background needs: ${why}`);
}

export async function assertCustomAllowed(ownerId: string) {
  if ((await accessOf(ownerId)).svip < CUSTOM_BACKGROUND_SVIP) throw new AppError("SVIP_REQUIRED", 403, "Only SVIP room owners can use their own photo");
}
