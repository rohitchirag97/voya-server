import { expect, test } from "bun:test";
import { dealRound, handName, poolPayouts, score } from "../src/lib/teenPatti";

// card = (rank - 2) * 4 + suit
const c = (rank: number, suit: number) => (rank - 2) * 4 + suit;

test("hand ranking follows Teen Patti order", () => {
  const trail = [c(2, 0), c(2, 1), c(2, 2)];
  const pureSeq = [c(14, 0), c(13, 0), c(12, 0)];
  const a23 = [c(14, 1), c(2, 2), c(3, 3)];
  const akq = [c(14, 1), c(13, 2), c(12, 3)];
  const kqj = [c(13, 1), c(12, 2), c(11, 3)];
  const colour = [c(14, 2), c(9, 2), c(4, 2)];
  const pair = [c(14, 0), c(14, 3), c(5, 1)];
  const high = [c(14, 0), c(10, 1), c(5, 2)];
  expect(handName(trail)).toBe("Trail");
  expect(handName(a23)).toBe("Sequence");
  const order = [trail, pureSeq, akq, a23, kqj, colour, pair, high].map(score);
  for (let i = 1; i < order.length; i++) expect(order[i - 1]!).toBeGreaterThan(order[i]!);
  expect(score([c(9, 0), c(9, 1), c(13, 2)])).toBeGreaterThan(score([c(9, 2), c(9, 3), c(12, 0)])); // kicker decides
});

test("hidden deal: one winner, each hand about 1 in 3", () => {
  const wins = [0, 0, 0];
  for (let i = 0; i < 30_000; i++) {
    const { hands, winner } = dealRound();
    expect(new Set(hands.flat()).size).toBe(9);
    wins[winner]!++;
  }
  for (const w of wins) expect(Math.abs(w / 30_000 - 1 / 3)).toBeLessThan(0.015);
});

test("shown cards stay in their hands", () => {
  const { hands } = dealRound([0, 1, 2]);
  expect(hands.map((h) => h[0])).toEqual([0, 1, 2]);
});

test("shared pot: stake back plus share of losing bets after 5%", () => {
  const bets = [
    { item: 0, amount: 1000 },
    { item: 0, amount: 3000 },
    { item: 1, amount: 2000 },
    { item: 2, amount: 2000 },
  ];
  expect(poolPayouts(bets, 0)).toEqual([1950, 5850, 0, 0]); // 4000 lost × 0.95 = 3800, split 1:3
  expect(poolPayouts(bets.slice(2), 0)).toEqual([2000, 2000]); // nobody on the winner: all back
  expect(poolPayouts([{ item: 1, amount: 500 }], 1)).toEqual([500]); // winning alone never loses
});
