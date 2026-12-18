import { and, eq, gt, gte, sql } from "drizzle-orm";
import { db } from "../db";
import { poolCuesOwned, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { BASIC, CUE_DAYS, CUES, cueById, stats, type CueStats } from "../lib/poolCues";
import { rateLimit } from "../lib/rateLimit";

// The 8 Ball Pool cue shop: buy a cue for CUE_DAYS days (buying again adds the days on), pick the one to play with.

const live = (userId: string) => and(eq(poolCuesOwned.userId, userId), gt(poolCuesOwned.expiresAt, sql`now()`));

export async function listCues(userId: string) {
  const [owned, [w]] = await Promise.all([
    db.select().from(poolCuesOwned).where(live(userId)),
    db.select({ balance: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)),
  ]);
  const equipped = owned.find((o) => o.equipped && cueById(o.cueId))?.cueId ?? BASIC.id;
  return {
    balance: w?.balance ?? 0,
    days: CUE_DAYS,
    equipped,
    cues: CUES.map((c) => ({ ...c, ownedUntil: c.price === 0 ? "forever" : (owned.find((o) => o.cueId === c.id)?.expiresAt.toISOString() ?? null) })),
  };
}

// The cue someone plays with right now.
export async function cueFor(userId: string): Promise<CueStats> {
  const [o] = await db.select({ cueId: poolCuesOwned.cueId }).from(poolCuesOwned).where(and(live(userId), eq(poolCuesOwned.equipped, true)));
  return stats((o && cueById(o.cueId)) || BASIC);
}

export async function buyCue(user: User, cueId: string) {
  rateLimit(`poolcue:${user.id}`, 10, 60_000);
  const cue = cueById(cueId);
  if (!cue || cue.price === 0) throw new AppError("NOT_FOR_SALE", 404, "This cue isn't for sale");
  await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for("update"); // one purchase at a time per person
    const [wallet] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} - ${cue.price}`, version: sql`${walletAccounts.version} + 1` })
      .where(and(eq(walletAccounts.userId, user.id), gte(walletAccounts.balance, cue.price)))
      .returning();
    if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402, "Not enough coins");
    await tx.insert(walletLedger).values({ userId: user.id, entryType: "POOL_CUE_PURCHASE", amount: -cue.price, referenceType: "POOL_CUE", referenceId: cue.id });
    const [had] = await tx.select({ expiresAt: poolCuesOwned.expiresAt }).from(poolCuesOwned).where(and(eq(poolCuesOwned.userId, user.id), eq(poolCuesOwned.cueId, cue.id)));
    const from = had && had.expiresAt > new Date() ? had.expiresAt : new Date(); // days add on to time still left
    const expiresAt = new Date(from.getTime() + CUE_DAYS * 86_400_000);
    await tx.update(poolCuesOwned).set({ equipped: false }).where(eq(poolCuesOwned.userId, user.id)); // a new cue goes straight into play
    await tx
      .insert(poolCuesOwned)
      .values({ userId: user.id, cueId: cue.id, expiresAt, equipped: true })
      .onConflictDoUpdate({ target: [poolCuesOwned.userId, poolCuesOwned.cueId], set: { expiresAt, equipped: true } });
  });
  return listCues(user.id);
}

export async function useCue(user: User, cueId: string) {
  const cue = cueById(cueId);
  if (!cue) throw new AppError("NOT_FOUND", 404, "No such cue");
  await db.transaction(async (tx) => {
    if (cue.price > 0) {
      const [o] = await tx.select({ cueId: poolCuesOwned.cueId }).from(poolCuesOwned).where(and(live(user.id), eq(poolCuesOwned.cueId, cue.id)));
      if (!o) throw new AppError("NOT_OWNED", 403, "Buy this cue first");
    }
    await tx.update(poolCuesOwned).set({ equipped: false }).where(eq(poolCuesOwned.userId, user.id));
    if (cue.price > 0) await tx.update(poolCuesOwned).set({ equipped: true }).where(and(eq(poolCuesOwned.userId, user.id), eq(poolCuesOwned.cueId, cue.id)));
  });
  return listCues(user.id);
}
