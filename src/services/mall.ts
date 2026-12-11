import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../db";
import { cosmetics, userCosmetics, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { rateLimit } from "../lib/rateLimit";

// The Mall: frames, profile cards, chat bubbles, mounts (entry effects) and seat skins made in the admin panel (Items) with "Mall
// item" ticked and a price. One price buys `mallDays` days (null = forever); buying again while you own it adds the
// days on. Bought items are owned like prizes (user_cosmetics), so they show in Menu > Style to wear.

export const MALL_KINDS = ["AVATAR_FRAME", "CARD_DECOR", "CHAT_BUBBLE", "ENTRY_EFFECT", "SEAT_SKIN", "ROOM_BACKGROUND"] as const;
const forSale = and(
  eq(cosmetics.enabled, true),
  eq(cosmetics.forMall, true),
  eq(cosmetics.internal, false),
  eq(cosmetics.exclusive, true),
  isNotNull(cosmetics.mallPrice),
  inArray(cosmetics.kind, [...MALL_KINDS]),
);

// Everything on sale, with what you own of it (ownedUntil: an ISO date, "forever", or null) and your coins.
export async function listMall(userId: string) {
  const [rows, [w]] = await Promise.all([
    db
      .select({ id: cosmetics.id, kind: cosmetics.kind, name: cosmetics.name, svg: cosmetics.svg, svga: cosmetics.svga, style: cosmetics.style, price: cosmetics.mallPrice, days: cosmetics.mallDays, expiresAt: userCosmetics.expiresAt, owned: userCosmetics.cosmeticId })
      .from(cosmetics)
      .leftJoin(userCosmetics, and(eq(userCosmetics.cosmeticId, cosmetics.id), eq(userCosmetics.userId, userId), or(isNull(userCosmetics.expiresAt), gt(userCosmetics.expiresAt, sql`now()`))))
      .where(forSale)
      .orderBy(asc(cosmetics.kind), asc(cosmetics.sortOrder), asc(cosmetics.createdAt)),
    db.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)),
  ]);
  return {
    balance: w?.balance ?? 0,
    items: rows.map(({ owned, expiresAt, ...r }) => ({ ...r, price: r.price!, ownedUntil: owned ? (expiresAt ? expiresAt.toISOString() : "forever") : null })),
  };
}

export async function buy(user: User, cosmeticId: string) {
  rateLimit(`mall:${user.id}`, 10, 60_000);
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for("update"); // one purchase at a time per person
    const [item] = await tx.select().from(cosmetics).where(and(eq(cosmetics.id, cosmeticId), forSale));
    if (!item) throw new AppError("NOT_FOR_SALE", 404, "This item isn't for sale any more");
    const price = item.mallPrice!;
    const [had] = await tx
      .select({ expiresAt: userCosmetics.expiresAt })
      .from(userCosmetics)
      .where(and(eq(userCosmetics.userId, user.id), eq(userCosmetics.cosmeticId, cosmeticId)));
    if (had && had.expiresAt === null) throw new AppError("ALREADY_OWNED", 409, "You already own this for good");

    const [wallet] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} - ${price}`, version: sql`${walletAccounts.version} + 1` })
      .where(and(eq(walletAccounts.userId, user.id), gte(walletAccounts.balance, price)))
      .returning();
    if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402, "Not enough coins");
    await tx.insert(walletLedger).values({ userId: user.id, entryType: "MALL_PURCHASE", amount: -price, referenceType: "COSMETIC", referenceId: cosmeticId });

    // Days add on to time still left; an expired or new one starts now.
    const from = had?.expiresAt && had.expiresAt > new Date() ? had.expiresAt : new Date();
    const expiresAt = item.mallDays === null ? null : new Date(from.getTime() + item.mallDays * 86_400_000);
    await tx
      .insert(userCosmetics)
      .values({ userId: user.id, cosmeticId, expiresAt })
      .onConflictDoUpdate({ target: [userCosmetics.userId, userCosmetics.cosmeticId], set: { grantedAt: new Date(), expiresAt, fromRole: null } });
    return { balance: wallet.balance, ownedUntil: expiresAt ? expiresAt.toISOString() : "forever" };
  });
}
