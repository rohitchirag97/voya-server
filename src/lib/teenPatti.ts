import { randomInt } from "node:crypto";

// Cards are 0–51: rank = floor(c / 4) (0 = 2 … 12 = Ace), suit = c % 4. Three hands of three cards.
export const HAND_NAMES = ["High card", "Pair", "Colour", "Sequence", "Pure sequence", "Trail"] as const;

const rank = (c: number) => Math.floor(c / 4) + 2; // 2..14
const suit = (c: number) => c % 4;

// Higher is better. category × 32³ + tie-break ranks. A-K-Q is the top sequence, then A-2-3, then K-Q-J and down.
export function score(hand: number[]) {
  const r = hand.map(rank).sort((a, b) => b - a) as [number, number, number];
  const cat = (c: number, a = 0, b = 0, d = 0) => ((c * 32 + a) * 32 + b) * 32 + d;
  const flush = suit(hand[0]!) === suit(hand[1]!) && suit(hand[1]!) === suit(hand[2]!);
  const a23 = r[0] === 14 && r[1] === 3 && r[2] === 2;
  const seq = a23 || (r[0] - r[1] === 1 && r[1] - r[2] === 1);
  const seqVal = a23 ? 27 : r[0] * 2; // A-2-3 sits between A-K-Q (28) and K-Q-J (26)
  if (r[0] === r[2]) return cat(5, r[0]);
  if (seq && flush) return cat(4, seqVal);
  if (seq) return cat(3, seqVal);
  if (flush) return cat(2, ...r);
  if (r[0] === r[1]) return cat(1, r[0], r[2]);
  if (r[1] === r[2]) return cat(1, r[1], r[0]);
  return cat(0, ...r);
}
export const handName = (hand: number[]) => HAND_NAMES[Math.floor(score(hand) / 32 ** 3)]!;

// The first card of each hand, before betting (Teen Patti shows them; Lion · Leopard · Tiger shows none).
export function dealShown(): number[] {
  const out: number[] = [];
  while (out.length < 3) {
    const c = randomInt(52);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

// Deals the rest of the three hands around the shown cards. An exact tie is dealt again, so there is always one winner
// and, with nothing shown, each hand wins exactly 1 round in 3.
export function dealRound(shown?: number[]): { hands: number[][]; winner: number } {
  for (;;) {
    const used = new Set(shown ?? []);
    const draw = () => {
      let c: number;
      do c = randomInt(52);
      while (used.has(c));
      used.add(c);
      return c;
    };
    const hands = [0, 1, 2].map((i) => [shown?.[i] ?? draw(), draw(), draw()]);
    const s = hands.map(score);
    const best = Math.max(...s);
    if (s.filter((x) => x === best).length === 1) return { hands, winner: s.indexOf(best) };
  }
}

// Shared pot: winners get their stake back plus a share of the losing bets, in proportion to what they bet, after the
// house cut. Nobody backed the winner: every bet comes back. A winning bet never pays less than it cost.
// shortcut: a payout is capped at ×45 of its stake so it fits the int wallet columns; the rest stays with the house.
export const POOL_CUT = 0.05;
export function poolPayouts(bets: { item: number; amount: number }[], winner: number): number[] {
  const won = bets.filter((b) => b.item === winner).reduce((s, b) => s + b.amount, 0);
  if (!won) return bets.map((b) => b.amount);
  const lost = BigInt(bets.filter((b) => b.item !== winner).reduce((s, b) => s + b.amount, 0));
  const keep = BigInt(Math.round((1 - POOL_CUT) * 100));
  return bets.map((b) => {
    if (b.item !== winner) return 0;
    const share = Number((BigInt(b.amount) * lost * keep) / (100n * BigInt(won)));
    return Math.min(b.amount + share, b.amount * 45);
  });
}
