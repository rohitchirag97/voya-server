import { randomInt } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "../db";
import { type User } from "../db/schema";
import { capTo, FREE_LADDER, FREE_SPINS, LADDER, LATER_MAX_WIN, MAX_WIN, PAYS, RETRIGGER, play, payoutOf, RTP_TARGET, UNITS_PER_BET } from "../lib/mahjong";
import { rateLimit } from "../lib/rateLimit";
import { assertCanParticipate } from "./auth";
import { announceWin } from "./gameWins";
import { balanceOf, settlePlay } from "./instantGame";

// Mahjong Tiles: each spin, tumbles and all, is decided here with crypto randomness and settled in one transaction
// (rules in lib/mahjong.ts); the page only animates the steps it's sent. Ledger rows MAHJONG_BET / MAHJONG_WIN.
export const CHIPS = [100, 1000, 10000, 100000] as const;
export const MAX_BET = 10_000_000; // × the 2,000x cap = 20 billion: wallet columns are bigint (migration 0116)
export const spinSchema = z.object({ amount: z.number().int().min(20).max(MAX_BET) }); // 20 = one coin per unit

export async function getState(userId: string) {
  return { chips: CHIPS, maxBet: MAX_BET, minBet: 20, pays: PAYS, ladder: LADDER, freeLadder: FREE_LADDER, freeSpins: FREE_SPINS, retrigger: RETRIGGER, unitsPerBet: UNITS_PER_BET, maxWin: MAX_WIN, laterMaxWin: LATER_MAX_WIN, rtp: RTP_TARGET, balance: await balanceOf(userId) };
}

export async function spin(user: User, input: z.infer<typeof spinSchema>) {
  assertCanParticipate(user);
  rateLimit(`mahjong:${user.id}`, 20, 10_000);
  // shortcut: no idempotency key, so the client must never auto-retry a spin.
  let result = play(randomInt);
  if (result.units > LATER_MAX_WIN * UNITS_PER_BET && (await topWinToday())) result = capTo(result, LATER_MAX_WIN);
  const { steps, freeSpins, free, units, capped } = result;
  const payout = payoutOf(input.amount, units);
  const { playId, balance } = await settlePlay(user.id, "MAHJONG", input.amount, payout);
  if (payout) announceWin(user.id, "mahjong", payout);
  return { spinId: playId, steps, freeSpins, free, payout, capped, balance };
}

// Has any spin paid the full MAX_WIN × bet today (India time)? Only asked for spins past LATER_MAX_WIN, so rarely.
// shortcut: two such spins settling at the same instant could both pay 2,000×; add a lock if that ever matters.
async function topWinToday() {
  const dayStart = sql`(date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')`;
  const { rows } = await db.execute(sql`select 1 from wallet_ledger w join wallet_ledger b
    on b.entry_type = 'MAHJONG_BET' and b.reference_id = w.reference_id and b.created_at >= ${dayStart} - interval '1 minute'
    where w.entry_type = 'MAHJONG_WIN' and w.created_at >= ${dayStart} and w.amount >= -b.amount * ${MAX_WIN} limit 1`);
  return rows.length > 0;
}
