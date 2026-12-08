import { randomInt } from "node:crypto";
import { z } from "zod";
import { type User } from "../db/schema";
import { LADDER, MAX_WIN, PAYS, play, payoutOf, RTP_TARGET, UNITS_PER_BET } from "../lib/mahjong";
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
  return { chips: CHIPS, maxBet: MAX_BET, minBet: 20, pays: PAYS, ladder: LADDER, unitsPerBet: UNITS_PER_BET, maxWin: MAX_WIN, rtp: RTP_TARGET, balance: await balanceOf(userId) };
}

export async function spin(user: User, input: z.infer<typeof spinSchema>) {
  assertCanParticipate(user);
  rateLimit(`mahjong:${user.id}`, 20, 10_000);
  // shortcut: no idempotency key, so the client must never auto-retry a spin.
  const { steps, units, capped } = play(randomInt);
  const payout = payoutOf(input.amount, units);
  const { playId, balance } = await settlePlay(user.id, "MAHJONG", input.amount, payout);
  if (payout) announceWin(user.id, "mahjong", payout);
  return { spinId: playId, steps, payout, capped, balance };
}
