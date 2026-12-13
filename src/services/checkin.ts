import { asc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { checkinClaims, checkinDays, walletAccounts, walletLedger, type RewardItem, type User } from "../db/schema";
import { AppError } from "../lib/errors";
import { grantItem, itemLabels } from "./items";

// New-user check-in (schema: checkin_days). Accounts younger than WINDOW_DAYS claim day 1..7 in order, one per India
// day; skipping a day just waits. Coins go to the wallet with the claim, in one transaction; items are granted after.
export const WINDOW_DAYS = 14;
const indiaDay = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const inWindow = (u: Pick<User, "createdAt">) => Date.now() - u.createdAt.getTime() < WINDOW_DAYS * 86_400_000;

export const allDays = () => db.select().from(checkinDays).orderBy(asc(checkinDays.day));

// Every day's rewards with the names and art of its badges and items, for the app and the panel.
export async function daysWithLabels() {
  const days = await allDays();
  const all = days.flatMap((d) => d.rewards);
  const labels = await itemLabels({
    badges: all.flatMap((i) => (i.type === "BADGE" ? [i.id] : [])),
    items: all.flatMap((i) => (i.type === "ITEM" ? [i.id] : [])),
  });
  return { days, labels };
}

// show: the check-in is still open to this account (new, not finished). claimable: today's reward is waiting.
export async function status(user: User) {
  const [{ days, labels }, claims] = await Promise.all([
    daysWithLabels(),
    db.select({ day: checkinClaims.day, claimedOn: checkinClaims.claimedOn }).from(checkinClaims).where(eq(checkinClaims.userId, user.id)),
  ]);
  const next = claims.length + 1; // claims are always 1..n
  const show = inWindow(user) && next <= days.length;
  const endsAt = new Date(user.createdAt.getTime() + WINDOW_DAYS * 86_400_000);
  return {
    show,
    claimable: show && !claims.some((c) => c.claimedOn === indiaDay()),
    next: Math.min(next, days.length),
    endsAt,
    days: days.map((d) => ({ ...d, claimed: d.day < next })),
    labels,
  };
}

const coinsOf = (items: RewardItem[]) => items.reduce((n, i) => n + (i.type === "COINS" ? i.amount : 0), 0);

export async function claim(user: User) {
  if (!inWindow(user)) throw new AppError("CHECKIN_CLOSED", 409, "The check-in is for new accounts only");
  const days = await allDays();
  const today = indiaDay();
  const got = await db.transaction(async (tx) => {
    const [r] = (await tx.execute<{ n: number }>(sql`select count(*)::int as n from checkin_claims where user_id = ${user.id}`)).rows;
    const d = days[r?.n ?? 0];
    if (!d) throw new AppError("CHECKIN_DONE", 409, "You've claimed all 7 days");
    // The primary key (user, day) and the unique (user, date) stop double claims, even from two taps at once.
    const [row] = await tx.insert(checkinClaims).values({ userId: user.id, day: d.day, claimedOn: today }).onConflictDoNothing().returning();
    if (!row) throw new AppError("CHECKIN_TODAY", 409, "Come back tomorrow for the next day");
    const coins = coinsOf(d.rewards);
    if (coins > 0) {
      await tx.insert(walletAccounts).values({ userId: user.id, balance: 0 }).onConflictDoNothing();
      await tx
        .update(walletAccounts)
        .set({ balance: sql`${walletAccounts.balance} + ${coins}`, version: sql`${walletAccounts.version} + 1` })
        .where(eq(walletAccounts.userId, user.id));
      await tx.insert(walletLedger).values({ userId: user.id, entryType: "CHECKIN_REWARD", amount: coins, referenceType: "CHECKIN", referenceId: `day-${d.day}` });
    }
    return d;
  });
  for (const item of got.rewards) if (item.type !== "COINS") await grantItem(user.id, item, `checkin:${got.day}`).catch(() => {});
  return { day: got.day, rewards: got.rewards };
}
