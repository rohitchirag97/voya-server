import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { giftTransactions, roomRewards, rooms, walletAccounts, walletLedger } from "../db/schema";

// Room owners get 15% of the gift coins sent in their room each India week (Monday to Sunday), as coins, on Monday.
export const ROOM_REWARD_SHARE = 0.15;
const IST = sql.raw(`'Asia/Kolkata'`);

// Pays last week's rewards for rooms not paid yet. Each (week, room) row is written once with its credit, so running
// again (every hour, after restarts) never pays twice.
// shortcut: only the week just ended is checked; a server down for a whole week skips that week's rewards.
export async function payRoomRewards() {
  const { rows } = await db.execute<{ room_id: string; owner_id: string; week: string; coins: string }>(sql`
    with w as (select (date_trunc('week', now() at time zone ${IST}) - interval '1 week') as s)
    select g.room_id, r.host_user_id as owner_id, w.s::date::text as week, sum(g.coins_debited)::bigint as coins
    from ${giftTransactions} g join ${rooms} r on r.id = g.room_id cross join w
    where g.status = 'SETTLED' and g.created_at >= w.s at time zone ${IST} and g.created_at < (w.s + interval '1 week') at time zone ${IST}
      and not exists (select 1 from ${roomRewards} x where x.room_id = g.room_id and x.week = w.s::date)
    group by g.room_id, r.host_user_id, w.s`);
  let paid = 0;
  for (const r of rows) {
    const giftCoins = Number(r.coins);
    const reward = Math.floor(giftCoins * ROOM_REWARD_SHARE);
    if (reward < 1) continue;
    await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(roomRewards)
        .values({ week: r.week, roomId: r.room_id, ownerId: r.owner_id, giftCoins, rewardCoins: reward })
        .onConflictDoNothing()
        .returning();
      if (!row) return; // another run paid it
      await tx.update(walletAccounts).set({ balance: sql`${walletAccounts.balance} + ${reward}`, version: sql`${walletAccounts.version} + 1` }).where(eq(walletAccounts.userId, r.owner_id));
      await tx.insert(walletLedger).values({ userId: r.owner_id, entryType: "ROOM_REWARD", amount: reward, referenceType: "ROOM", referenceId: r.room_id });
      paid++;
    });
  }
  return paid;
}

export function runRoomRewardLoop(ms = 3600_000) {
  const tick = () => payRoomRewards().catch((e) => console.error(JSON.stringify({ level: "error", msg: "room-reward-failed", err: String(e) })));
  void tick();
  return setInterval(tick, ms);
}
