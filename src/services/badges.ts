import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db";
import { badges, userBadges, users } from "../db/schema";
import { AppError } from "../lib/errors";
import { roleBadgeIds } from "./roles";

const badgeCols = { id: badges.id, name: badges.name, description: badges.description, svg: badges.svg, svga: badges.svga, kind: badges.kind };

// Badges a user currently holds: their staff role's badge first (shown while they have the role), then their own,
// enabled and not expired, in display order.
export async function activeBadges(userId: string) {
  const own = await db
    .select({ ...badgeCols, expiresAt: userBadges.expiresAt })
    .from(userBadges)
    .innerJoin(badges, eq(badges.id, userBadges.badgeId))
    .where(and(eq(userBadges.userId, userId), eq(badges.enabled, true), or(isNull(userBadges.expiresAt), gt(userBadges.expiresAt, new Date()))))
    .orderBy(asc(badges.sortOrder));
  const roleBadge = (await roleBadgeIds([userId])).get(userId);
  if (!roleBadge || own.some((b) => b.id === roleBadge)) return own;
  const [b] = await db.select(badgeCols).from(badges).where(and(eq(badges.id, roleBadge), eq(badges.enabled, true)));
  return b ? [{ ...b, expiresAt: null }, ...own] : own;
}

export const badgeCatalog = () =>
  db.select({ id: badges.id, name: badges.name, svg: badges.svg, svga: badges.svga, kind: badges.kind }).from(badges).where(eq(badges.enabled, true)).orderBy(asc(badges.sortOrder));

// userId -> active badge and medal ids (display order, at most `max` of each kind) for many users in one query.
export async function activeBadgeIds(userIds: string[], max = 3) {
  const out = new Map<string, string[]>();
  if (!userIds.length) return out;
  const [rows, medals, roleBadges] = await Promise.all([
    db
      .select({ userId: userBadges.userId, badgeId: badges.id, kind: badges.kind })
      .from(userBadges)
      .innerJoin(badges, eq(badges.id, userBadges.badgeId))
      .where(and(inArray(userBadges.userId, userIds), eq(badges.enabled, true), or(isNull(userBadges.expiresAt), gt(userBadges.expiresAt, new Date()))))
      .orderBy(asc(badges.sortOrder)),
    db.select({ id: users.id, hiddenMedals: users.hiddenMedals }).from(users).where(inArray(users.id, userIds)),
    roleBadgeIds(userIds),
  ]);
  const kinds = new Map<string, string>(); // badge id -> BADGE / MEDAL, for the per-kind cap (role badges count as badges)
  const hidden = new Map(medals.map((u) => [u.id, u.hiddenMedals]));
  for (const [userId, badgeId] of roleBadges) out.set(userId, [badgeId]); // the role's badge first
  for (const r of rows) {
    if (r.kind === "MEDAL" && hidden.get(r.userId)?.includes(r.badgeId)) continue; // taken off in Style
    const list = out.get(r.userId) ?? [];
    if (!list.includes(r.badgeId) && list.filter((id) => (kinds.get(id) ?? "BADGE") === r.kind).length < max) list.push(r.badgeId);
    kinds.set(r.badgeId, r.kind);
    out.set(r.userId, list);
  }
  return out;
}

// Give a badge for `days` days (null = forever). Granting again resets the expiry from now.
export async function grantBadge(userId: string, badgeId: string, days: number | null) {
  const [b] = await db.select({ id: badges.id }).from(badges).where(eq(badges.id, badgeId));
  if (!b) throw new AppError("BADGE_NOT_FOUND", 404);
  const expiresAt = days === null ? null : new Date(Date.now() + days * 86_400_000);
  const [row] = await db
    .insert(userBadges)
    .values({ userId, badgeId, expiresAt })
    .onConflictDoUpdate({ target: [userBadges.userId, userBadges.badgeId], set: { expiresAt, grantedAt: new Date() } })
    .returning();
  return row!;
}

export const revokeBadge = (userId: string, badgeId: string) =>
  db.delete(userBadges).where(and(eq(userBadges.userId, userId), eq(userBadges.badgeId, badgeId)));
