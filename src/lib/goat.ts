// Goat Dash odds (plan: goat-dash.md at the repo root). A run crosses a street lane by lane; reaching lane n pays
// mult(n) × the bet, and every cash-out point returns RTP on average: lane 1 pays FIRST (1.05x) and is survived
// RTP / FIRST of the time; each later lane is survived (1 - hit) of the time and its multiplier grows by 1 / (1 - hit).
// Multipliers are hundredths, floored, so the real return sits a hair under RTP. Re-simulate after any change here.
export const RTP = 0.9;
// Since 2026-12-15 (user): the goat is hit 1 jump in 7 on every lane and level, lane 1 included (RTP / FIRST = 6/7);
// levels differ only in how many lanes they have.
const HIT = 1 / 7;
export const FIRST = 1.05;
export const LEVELS = {
  EASY: { lanes: 24, hit: HIT },
  MEDIUM: { lanes: 22, hit: HIT },
  HARD: { lanes: 22, hit: HIT },
  EXTREME: { lanes: 18, hit: HIT },
} as const;
export type Level = keyof typeof LEVELS;
const SCALE = 1_000_000; // survival chances in millionths, for an integer draw

// The multiplier for standing on `lane` (1-based), in hundredths: 102 = 1.02x.
export const mult100 = (level: Level, lane: number) => Math.floor((FIRST * 100) / (1 - LEVELS[level].hit) ** (lane - 1) + 1e-9);
export const ladder = (level: Level) => Array.from({ length: LEVELS[level].lanes }, (_, i) => mult100(level, i + 1));
// Chance (millionths) of getting through `lane` from the one before it.
export const survive = (level: Level, lane: number) => Math.round(SCALE * (lane === 1 ? RTP / FIRST : 1 - LEVELS[level].hit));
// One step into `lane`: true = made it. `rand(n)` is a uniform integer in [0, n) (crypto.randomInt in the service).
export const stepSafe = (level: Level, lane: number, rand: (n: number) => number) => rand(SCALE) < survive(level, lane);
export const payoutOf = (amount: number, mult: number) => Math.floor((amount * mult) / 100);
