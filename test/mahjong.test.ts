import { describe, expect, test } from "bun:test";
import { capTo, COLS, drawGrid, findWins, freeSpinsFor, keepFree, LADDER, MAX_WIN, payoutOf, play, ROWS, RTP_TARGET, RTP_TOP, tumble, UNITS_PER_BET, type Grid } from "../src/lib/mahjong";

// A seeded random source, so the simulation is the same on every run.
function seeded(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
const g = (cols: string[][]) => cols as Grid;

describe("mahjong rules", () => {
  test("ways: same tile from column 1 on, wild stands in; product of counts", () => {
    // red in cols 1–3 (col 2 has red + wild), nothing in col 4: 3 columns, ways 1×2×1.
    const grid = g([
      ["red", "dots2", "dots5", "bamboo3"],
      ["wild", "red", "dots5", "wan3"],
      ["red", "white", "green", "wan8"],
      ["dots5", "white", "green", "wan8"],
      ["bamboo6", "white", "green", "wan8"],
    ]);
    const { wins, burst } = findWins(grid);
    const red = wins.find((w) => w.tile === "red")!;
    expect(red).toEqual({ tile: "red", columns: 3, ways: 2, units: 10 * 2 });
    expect(burst).toContainEqual([1, 0]); // the wild bursts too
    // dots5 in col 1? no (col 1 has dots5 at row 2): dots5 cols 1,2 then col 3 has none -> no win
    expect(wins.some((w) => w.tile === "dots5")).toBe(false);
  });

  test("tumble: burst cells go, the rest fall, new tiles on top", () => {
    const grid = drawGrid(seeded(1));
    const kept = grid[0]!.filter((_, r) => r !== 3 && r !== 1);
    const next = tumble(grid, [[0, 1], [0, 3]], seeded(2));
    expect(next[0]!.slice(2)).toEqual(kept);
    expect(next[1]).toEqual(grid[1]!);
    expect(next.every((c) => c.length === ROWS) && next.length === COLS).toBe(true);
  });

  test("the wild never lands in the first or last column", () => {
    const rand = seeded(7);
    for (let i = 0; i < 20000; i++) {
      const grid = drawGrid(rand);
      expect(grid[0]!.includes("wild") || grid[4]!.includes("wild")).toBe(false);
    }
  });

  test("a spin: ladder on each tumble, capped total, coins rounded down", () => {
    const rand = seeded(3);
    for (let i = 0; i < 5000; i++) {
      const r = play(rand, 100);
      r.steps.forEach((s, k) => expect(s.mult).toBe(LADDER[Math.min(k, LADDER.length - 1)]!));
      expect(r.units).toBeLessThanOrEqual(MAX_WIN * UNITS_PER_BET);
      expect(r.steps.at(-1)!.wins.length === 0 || r.capped).toBe(true);
    }
    expect(payoutOf(100, 7)).toBe(35);
    expect(payoutOf(30, 7)).toBe(10); // 10.5 rounds down
  });

  // Small bets get RTP_TARGET back over time, the biggest RTP_TOP (free spins rarer). 1M seeded spins each, ±1%.
  test("payback is about RTP_TARGET on small bets and RTP_TOP on the biggest", () => {
    for (const [bet, want] of [[100, RTP_TARGET], [10_000_000, RTP_TOP]] as const) {
      const rand = seeded(42);
      let units = 0;
      const N = 1_000_000;
      for (let i = 0; i < N; i++) units += play(rand, bet).units;
      const rtp = units / UNITS_PER_BET / N;
      expect(rtp).toBeGreaterThan(want - 0.01);
      expect(rtp).toBeLessThan(want + 0.01);
    }
  }, 300_000);

  test("3 / 4 / 5+ scatters give free spins on the same ladder; free spins never win more; rarer on big bets", () => {
    expect([2, 3, 4, 5, 9].map(freeSpinsFor)).toEqual([0, 10, 12, 15, 15]);
    expect([20, 1000, 1001, 10_000, 100_000, 1_000_000, 10_000_000].map(keepFree)).toEqual([1000, 1000, 500, 500, 250, 120, 60]);
    const rand = seeded(11);
    let seen = 0;
    for (let i = 0; seen < 40; i++) {
      const r = play(rand, 100);
      const scatters = r.steps[0]!.grid.flat().filter((t) => t === "scatter").length;
      expect(r.freeSpins).toBe(freeSpinsFor(scatters));
      if (!r.freeSpins) { expect(r.free).toEqual([]); continue; }
      seen++;
      if (!r.capped) expect(r.free.length).toBe(r.freeSpins);
      for (const f of r.free) {
        expect(f.steps[0]!.grid.flat()).not.toContain("scatter");
        f.steps.forEach((s, k) => expect(s.mult).toBe(LADDER[Math.min(k, LADDER.length - 1)]!));
      }
      const all = [...r.steps, ...r.free.flatMap((f) => f.steps)].reduce((n, s) => n + s.units, 0);
      expect(r.units).toBe(Math.min(all, MAX_WIN * UNITS_PER_BET));
    }
    // the same draws: a 1-crore bet keeps far fewer triggers, and a turned-down one shows at most 2 scatters
    const count = (bet: number) => { const r = seeded(5); let n = 0; for (let i = 0; i < 100_000; i++) if (play(r, bet).freeSpins) n++; return n; };
    const small = count(100), big = count(10_000_000);
    expect(big).toBeLessThan(small / 8);
  }, 120_000);

  test("capTo cuts a spin down to a lower cap at the step that reached it, free spins included", () => {
    const step = (units: number) => ({ grid: [], wins: [], burst: [], mult: 1, units });
    const spin = { steps: [step(4000), step(5000), step(30000), step(0)], freeSpins: 0, free: [], units: 40000, capped: true };
    expect(capTo(spin, 500)).toEqual({ ...spin, steps: spin.steps.slice(0, 3), units: 10000 });
    const small = { steps: [step(100), step(0)], freeSpins: 0, free: [], units: 100, capped: false };
    expect(capTo(small, 500)).toBe(small);
    // 2,000 in the spin, then free spins: the second one reaches 10,000, the third is dropped.
    const free = { steps: [step(2000), step(0)], freeSpins: 10, free: [{ steps: [step(3000), step(0)] }, { steps: [step(6000), step(9000)] }, { steps: [step(500)] }], units: 20500, capped: false };
    expect(capTo(free, 500)).toEqual({ ...free, free: [free.free[0]!, { steps: [step(6000)] }], units: 10000, capped: true });
  });
});
