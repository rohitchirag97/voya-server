import { and, count, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { appSettings, chatMessages, walletAccounts, walletLedger, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { levelOf } from "../lib/levels";
import { svipOf } from "./svip";

// Flying messages: a room/live chat message that also flies across everyone's screen. Each one costs `price` coins,
// except a few free ones a day by user level or SVIP tier (admin panel > Flying messages; the best rule that fits wins,
// they don't add up). Free ones are used first; the day starts at midnight India time. Spending adds no level XP.
export const flyingSettings = z.object({
  price: z.number().int().min(0).max(10_000_000),
  freeByLevel: z.array(z.object({ minLevel: z.number().int().min(1).max(200), perDay: z.number().int().min(0).max(1000) })).max(30),
  freeBySvip: z.array(z.object({ minSvip: z.number().int().min(1).max(9), perDay: z.number().int().min(0).max(1000) })).max(9),
});
export type FlyingSettings = z.infer<typeof flyingSettings>;
const DEFAULTS: FlyingSettings = { price: 1000, freeByLevel: [], freeBySvip: [] };
const KEY = "flyingMessage";

export async function getSettings(): Promise<FlyingSettings> {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, KEY));
  return { ...DEFAULTS, ...(row?.value as Partial<FlyingSettings> | undefined) };
}

export async function saveSettings(staff: User, value: FlyingSettings) {
  await db.insert(appSettings).values({ key: KEY, value, updatedBy: staff.id }).onConflictDoUpdate({ target: appSettings.key, set: { value, updatedBy: staff.id, updatedAt: new Date() } });
  return value;
}

export function freePerDay(s: FlyingSettings, level: number, svip: number) {
  const fits = [...s.freeByLevel.filter((r) => level >= r.minLevel), ...s.freeBySvip.filter((r) => svip >= r.minSvip)];
  return Math.max(0, ...fits.map((r) => r.perDay));
}

const todayIst = sql`(date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
const freeUsedToday = async (userId: string) =>
  (await db.select({ n: count() }).from(chatMessages).where(and(eq(chatMessages.senderUserId, userId), sql`${chatMessages.payload}->>'flying' = 'free'`, gte(chatMessages.createdAt, todayIst))))[0]!.n;

// For the app's switch: what the next one costs.
export async function status(user: User) {
  const s = await getSettings();
  const free = freePerDay(s, levelOf(user.xp), await svipOf(user.id));
  return { price: s.price, freePerDay: free, freeLeft: Math.max(0, free - (await freeUsedToday(user.id))) };
}

// Pay for one (free if any are left today). Returns what to put in the message's payload, and undo() for a send that fails.
// shortcut: two flying messages sent at the very same moment can both use the last free one; add a per-day counter row if that matters.
export async function payFor(user: User, messageRef: string) {
  const { price, freeLeft } = await status(user);
  if (freeLeft > 0 || price === 0) return { flying: "free" as const, undo: async () => {} };
  await db.transaction(async (tx) => {
    const [w] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} - ${price}`, version: sql`${walletAccounts.version} + 1` })
      .where(and(eq(walletAccounts.userId, user.id), gte(walletAccounts.balance, price)))
      .returning({ b: walletAccounts.balance });
    if (!w) throw new AppError("INSUFFICIENT_COINS", 402, `A flying message costs ${price.toLocaleString("en-IN")} coins`);
    await tx.insert(walletLedger).values({ userId: user.id, entryType: "FLYING_MESSAGE", amount: -price, referenceType: "CHAT", referenceId: messageRef });
  });
  const undo = () =>
    db.transaction(async (tx) => {
      await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} + ${price}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, user.id));
      await tx.insert(walletLedger).values({ userId: user.id, entryType: "FLYING_MESSAGE_REFUND", amount: price, referenceType: "CHAT", referenceId: messageRef });
    });
  return { flying: "paid" as const, undo };
}
