import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import { users, walletAccounts, walletLedger } from "../db/schema";
import { AppError } from "../lib/errors";
import { maskHidden } from "./svip";

// Settles one play of a single-player game (slots, roulette) in one transaction: takes the stake, pays the win.
// The wallet ledger is the record: a <GAME>_BET row and, when it pays, a <GAME>_WIN row, both referencing the play id.
export async function settlePlay(userId: string, game: "SLOT" | "ROULETTE" | "MAHJONG", stake: number, payout: number) {
  const playId = randomUUID();
  const balance = await db.transaction(async (tx) => {
    const [wallet] = await tx
      .update(walletAccounts)
      .set({ balance: sql`${walletAccounts.balance} - ${stake} + ${payout}`, version: sql`${walletAccounts.version} + 1` })
      .where(and(eq(walletAccounts.userId, userId), sql`${walletAccounts.balance} >= ${stake}`))
      .returning({ balance: walletAccounts.balance });
    if (!wallet) throw new AppError("INSUFFICIENT_COINS", 402);
    await tx.insert(walletLedger).values({ userId, entryType: `${game}_BET`, amount: -stake, referenceType: `${game}_SPIN`, referenceId: playId });
    if (payout) await tx.insert(walletLedger).values({ userId, entryType: `${game}_WIN`, amount: payout, referenceType: `${game}_SPIN`, referenceId: playId });
    return wallet.balance;
  });
  return { playId, balance };
}

export const balanceOf = async (userId: string) =>
  (await db.select({ b: walletAccounts.balance }).from(walletAccounts).where(eq(walletAccounts.userId, userId)))[0]?.b ?? 0;

// ---------- winners board (slots, roulette, mahjong) ----------

// Everyone who played this game today (or this month), India time, ranked by what they won: the top 100, plus the
// viewer's own row wherever they stand. Read from the ledger, so it needs no table of its own.
export const winnersSchema = z.object({ game: z.enum(["SLOT", "ROULETTE", "MAHJONG", "GOAT"]), period: z.enum(["day", "month"]).default("day") });
const WINNERS_SIZE = 100;
export async function winners(userId: string, { game, period }: z.infer<typeof winnersSchema>) {
  const unit = period === "month" ? "month" : "day";
  const from = sql`(date_trunc(${unit}, now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
  const [bet, win] = [`${game}_BET`, `${game}_WIN`];
  const { rows } = await db.execute<{ userId: string; displayName: string | null; avatarUrl: string | null; won: number; bet: number; rank: number; players: number }>(sql`
    with totals as (
      select l.user_id, (-coalesce(sum(l.amount) filter (where l.entry_type = ${bet}), 0))::float8 as bet,
        coalesce(sum(l.amount) filter (where l.entry_type = ${win}), 0)::float8 as won
      from ${walletLedger} l where l.entry_type in (${bet}, ${win}) and l.created_at >= ${from}
      group by l.user_id
    ), ranked as (select *, rank() over (order by won desc)::int as rank, count(*) over ()::int as players from totals)
    select r.user_id as "userId", u.display_name as "displayName", u.avatar_url as "avatarUrl", r.won, r.bet, r.rank, r.players
    from ranked r join ${users} u on u.id = r.user_id
    where r.rank <= ${WINNERS_SIZE} or r.user_id = ${userId}
    order by r.rank, r.user_id`);
  const strip = ({ players: _p, ...row }: (typeof rows)[number]) => row;
  const top = rows.filter((r) => r.rank <= WINNERS_SIZE).slice(0, WINNERS_SIZE).map(strip);
  const mine = rows.find((r) => r.userId === userId);
  const [{ resetsAt }] = (await db.execute<{ resetsAt: Date }>(sql`select (${from} + ${sql.raw(`interval '1 ${unit}'`)}) as "resetsAt"`)).rows as [{ resetsAt: Date }];
  return { players: rows[0]?.players ?? 0, resetsAt, rows: await maskHidden(top, userId), me: mine ? strip(mine) : null };
}
