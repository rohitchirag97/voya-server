import { randomInt } from "node:crypto";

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
// Share of a lucky send's cost that counts as the sender's contribution (profile and Top senders). The receiver gets nothing.
export const LUCKY_CONTRIBUTION = 0.03;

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
