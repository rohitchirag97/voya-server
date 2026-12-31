import { randomInt } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";

// Lucky gift odds: every gift sent (each piece, to each person) rolls once. [multiplier, chance per 1,000,000].
// Payback = sum(mult × chance) / 1,000,000 = 90%. Wins something about 1 roll in 3.5; ×1000 is 1 in 20,000.
// Re-run the lucky gift test after changing this (it checks 90% exactly and simulates).
export const LUCKY_TABLE: readonly (readonly [number, number])[] = [
  [1000, 50],
  [500, 100],
  [100, 1_000],
  [50, 2_000],
  [10, 10_000],
  [5, 20_000],
  [2, 150_000],
  [1, 100_000],
];
export const LUCKY_TOP = 1000;
// Share of a lucky send's cost that counts like a normal gift (2026-12-23; 3% for the sender only before): the sender's
// contribution, and, split evenly between the receivers, their charisma and diamonds (salary). PK, CP, family points,
// light-ups and room levels still skip lucky gifts.
export const LUCKY_CONTRIBUTION = 0.1;
// Each receiver's part of every lucky send: one row per (send, receiver), coins = their share of LUCKY_CONTRIBUTION.
const receipts = (where: SQL) => sql`(select unnest(recipient_ids) as recipient_id, sender_id, room_id, created_at,
  floor(cost * ${LUCKY_CONTRIBUTION}::numeric / cardinality(recipient_ids))::float8 as coins from lucky_gift_sends ${where})`;
export const luckyReceipts = receipts(sql``);
// Only the sends this person is among the receivers of, found by index (the whole table is far too slow to read per
// profile). The other receivers of those sends are still in it: filter on recipient_id too.
export const luckyReceiptsOf = (userId: string) => receipts(sql`where recipient_ids @> array[${userId}]::uuid[]`);
export const luckyShare = (cost: number, receivers: number) => Math.floor((cost * LUCKY_CONTRIBUTION) / receivers);

export function rollLucky(rolls: number, rand: (max: number) => number = randomInt) {
  let sum = 0;
  let best = 0;
  for (let i = 0; i < rolls; i++) {
    let r = rand(1_000_000);
    for (const [mult, chance] of LUCKY_TABLE) {
      if (r < chance) {
        sum += mult;
        best = Math.max(best, mult);
        break;
      }
      r -= chance;
    }
  }
  return { sum, best };
}
