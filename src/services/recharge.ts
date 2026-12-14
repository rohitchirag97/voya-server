import { and, eq, sql } from "drizzle-orm";
import { config } from "../config";
import { db, isUniqueViolation } from "../db";
import { recharges, users, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError, toSafeError } from "../lib/errors";
import { levelInfo, levelOf } from "../lib/levels";
import { rateLimit } from "../lib/rateLimit";
import { notifyCoins } from "./dmPush";
import * as googlePlay from "./googlePlay";
import { giveSvipId } from "./items";
import { announceToAllRooms, monthCoinsOf, SVIP_PERKS, tierFor } from "./svip";

// A coin's value is ₹0.01 (₹1 = 100 coins): what coin sellers sell at, and what salaries and diamonds are worth.
export const PAISE_PER_COIN = 1;
// Sellers pay VoyaLive upfront for the coins staff mint them, at 15% off: ₹8.50 per 1,000. That payment is our revenue;
// what they later sell for is theirs.
export const SELLER_DISCOUNT = 0.15;
export const sellerCostPaise = (coins: number) => Math.round(coins * PAISE_PER_COIN * (1 - SELLER_DISCOUNT));
// Buying in the app (Google Play, UPI, cards) costs more, so sellers have a margin: ₹1 = 80 coins (₹10 = 800), no bonus coins.
export const APP_COINS_PER_RUPEE = 80;
// Coin packages (price in paise). Each coin bought also earns 1 level point (XP). Each way to pay has its own amounts:
// UPI and cards (Cashfree): add any amount here. Google Play: only amounts that exist as products in Play Console.
// Package IDs keep their old ₹1 = 100 coins names (Play product IDs can't be renamed): ₹10 = coins_1000 = 800 coins.
// Plans from 2026-12-14 (largest ₹1,000). coins_1000 (₹10) stays in Play Console but is no longer sold.
const UPI_CARD_RUPEES = [20, 50, 120, 250, 700, 1000];
const PLAY_RUPEES = [20, 50, 120, 250, 700, 1000];
export const PACKAGES = [...new Set([...UPI_CARD_RUPEES, ...PLAY_RUPEES])]
  .sort((a, b) => a - b)
  .map((rupees) => ({ id: `coins_${rupees * 100}`, coins: rupees * APP_COINS_PER_RUPEE, pricePaise: rupees * 100, upi: UPI_CARD_RUPEES.includes(rupees), play: PLAY_RUPEES.includes(rupees) }));

// Coins bought from a seller count as a recharge at the user's price: same level points and SVIP.
export const sellerPricePaise = (coins: number) => coins * PAISE_PER_COIN;

const balanceOf = async (userId: string) =>
  (await db.select({ b: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)))[0]?.b ?? 0;

async function replay(userId: string, key: string, packageId: string) {
  const [prior] = await db.select().from(recharges).where(and(eq(recharges.userId, userId), eq(recharges.idempotencyKey, key)));
  if (!prior) return null;
  if (prior.packageId !== packageId) throw new AppError("IDEMPOTENCY_CONFLICT", 409, "Idempotency key reused with a different request");
  const [u] = await db.select({ xp: users.xp }).from(users).where(eq(users.id, userId));
  return { recharge: prior, balance: await balanceOf(userId), level: levelInfo(u!.xp), leveledUp: false, replayed: true };
}

// shortcut: test purchases only (provider "DEV", no money moves). Real money goes through rechargeGoogle.
export async function recharge(user: User, packageId: string, key: string | undefined) {
  // Never on by accident: a missing or wrong NODE_ENV once let these through in production.
  if (!config.allowTestRecharge || config.env === "production")
    throw new AppError("PAYMENTS_NOT_CONFIGURED", 503, "In-app recharge isn't available yet. Buy coins from an authorised coin seller.");
  // "seller:" and "gp:" keys are reserved for seller sales and Google Play purchases.
  if (!key || key.length > 128 || key.startsWith("seller:") || key.startsWith("gp:")) throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400);
  const pkg = PACKAGES.find((p) => p.id === packageId);
  if (!pkg) throw new AppError("INVALID_PACKAGE", 400);
  const prior = await replay(user.id, key, packageId);
  if (prior) return prior;
  rateLimit(`recharge:${user.id}`, 10, 60_000);
  return credit(user, pkg, "DEV", key);
}

// Google Play coin purchase. The product ID is the package ID. The app finishes (consumes) the purchase only after
// this returns, and resends unfinished ones on start, so a crash between payment and credit is retried.
export async function rechargeGoogle(user: User, productId: string, purchaseToken: string) {
  const pkg = PACKAGES.find((p) => p.id === productId && p.play);
  if (!pkg) throw new AppError("INVALID_PACKAGE", 400);
  const key = `gp:${new Bun.CryptoHasher("sha256").update(purchaseToken).digest("hex")}`;
  const prior = await replay(user.id, key, productId);
  if (prior) return prior;
  rateLimit(`recharge:${user.id}`, 30, 60_000);
  const p = await googlePlay.getPurchase(productId, purchaseToken);
  if (!p) throw new AppError("PURCHASE_INVALID", 400, "This purchase couldn't be verified.");
  if (p.purchaseState === 2) throw new AppError("PURCHASE_PENDING", 409, "Payment is still pending. Coins arrive once it completes.");
  if (p.purchaseState !== 0) throw new AppError("PURCHASE_INVALID", 400, "This purchase was cancelled.");
  // The app tags every purchase with the buyer's user ID, so a token can't be redeemed on another account.
  if (p.obfuscatedExternalAccountId !== user.id) throw new AppError("PURCHASE_INVALID", 400, "This purchase belongs to another account.");
  // Already consumed but not credited to this user = someone replaying an old token.
  if (p.consumptionState === 1) throw new AppError("PURCHASE_INVALID", 400, "This purchase was already used.");
  return credit(user, pkg, p.purchaseType === 0 ? "GOOGLE_TEST" : "GOOGLE", key, p.orderId ?? null);
}

export async function credit(user: User, pkg: (typeof PACKAGES)[number], provider: string, key: string, orderId: string | null = null) {
  try {
    const result = await db.transaction(async (tx) => {
      const [r] = await tx
        .insert(recharges)
        .values({ userId: user.id, packageId: pkg.id, coins: pkg.coins, pricePaise: pkg.pricePaise, provider, orderId, idempotencyKey: key })
        .returning();
      const [w] = await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} + ${pkg.coins}`, version: sql`${walletAccounts.version} + 1` })
        .where(eq(walletAccounts.userId, user.id))
        .returning();
      const [entry] = await tx
        .insert(walletLedger)
        .values({ userId: user.id, entryType: "RECHARGE", amount: pkg.coins, referenceType: "RECHARGE", referenceId: r!.id })
        .returning({ id: walletLedger.id });
      const earned = pkg.coins; // 1 XP per coin
      const [u] = await tx
        .update(users)
        .set({ xp: sql`${users.xp} + ${earned}` })
        .where(eq(users.id, user.id))
        .returning({ xp: users.xp });
      const level = levelInfo(u!.xp);
      return { recharge: r!, balance: w!.balance, level, leveledUp: level.level > levelOf(u!.xp - earned), replayed: false, txnId: `TXN${entry!.id}` };
    });
    announceRecharge(user, pkg.coins, result.level.level, result.leveledUp).catch(toSafeError);
    const paidRupees = Math.floor(pkg.pricePaise / 100);
    notifyCoins(user.id, { kind: "RECHARGE", status: "SUCCESS", coins: pkg.coins, balance: result.balance, txnId: result.txnId, paidRupees }).catch(toSafeError);
    return result;
  } catch (e) {
    // Same key sent twice at once: the loser returns the winner's result.
    if (isUniqueViolation(e)) {
      const won = await replay(user.id, key, pkg.id);
      if (won) return won;
    }
    throw e;
  }
}

// Tell every open room about this recharge (app or seller) and any SVIP tier-up it caused.
export async function announceRecharge(user: User, coins: number, level: number, leveledUp: boolean) {
  announceToAllRooms(user, { kind: "RECHARGE", level, leveledUp });
  const { month, last } = await monthCoinsOf(user.id);
  const tier = tierFor(month);
  if (tier > Math.max(tierFor(month - coins), tierFor(last))) announceToAllRooms(user, { kind: "SVIP_UP", tier });
  if (tier >= SVIP_PERKS.specialId) await giveSvipId(user.id);
}
